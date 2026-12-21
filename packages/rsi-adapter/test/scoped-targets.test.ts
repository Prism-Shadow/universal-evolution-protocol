import { createHash } from "node:crypto";
import {
  linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { TARGETS_EXTENSION_LIMITS, type TargetsPullResponse } from "@prismshadow/rsi-protocol";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import {
  controlCredential, createAdapterApp, createSkillEngine, createTargetEngine,
  FULL_VISIBILITY, openAdapterDatabase, resolveConfig,
} from "../src/index.js";
import { AGENTS_ID, readAgentsFile } from "../src/targets/context-memory.js";

const { operations } = createRequire(import.meta.url)("@prismshadow/rsi-protocol/http-v1.json");
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function scratch() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "rsi-target-root-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function setup() {
  const root = scratch();
  const codexHome = path.join(root, "codex");
  const repo = path.join(root, "demo");
  mkdirSync(codexHome);
  mkdirSync(repo);
  const stateDir = path.join(root, "state");
  const sourceId = "scoped-codex";
  const agentId = "agent";
  const config = resolveConfig({ driver: "codex", codexHome, sourceId, agentId, stateDir }, {
    RSI_ADAPTER_CODEX_REPOS: JSON.stringify({ demo: { root: repo } }),
  });
  const db = openAdapterDatabase(stateDir);
  cleanup.push(() => db.close());
  const driver = new CodexDriver({ config, db, evalAvailable: false });
  const targets = createTargetEngine({ db, driver, stateDir, sourceId, defaultAgentId: agentId });
  const app = createAdapterApp({
    driver, db, sourceId, agentId, targets,
    engine: createSkillEngine({ db, sourceId, stateDir, harnessType: "codex" }),
    connectionModes: ["pull"], accessLevel: "white_box", defaultVisibility: FULL_VISIBILITY,
    tokens: [controlCredential("read", ["targets:read"]), controlCredential("write", ["targets:write"])],
  });
  function read(scope: string, detail: boolean, token = "read") {
    const { method, path: route } = operations[detail ? "targets.pull" : "targets.list"];
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    if (method === "GET") {
      const search = new URLSearchParams({ scope });
      if (!detail) search.set("kind", "context_memory");
      return app.request(route.replace("{target_id}", encodeURIComponent(AGENTS_ID)) + "?" + search,
        { headers, method });
    }
    return app.request(route, { headers, method, body: JSON.stringify(
      detail ? { scope, target_id: AGENTS_ID } : { scope, kind: "context_memory" },
    ) });
  }
  return { codexHome, repo, targets, read, db, config, driver };
}

it("registers the same physical paths used by the asynchronous reader and lock manager", async () => {
  const { driver, repo, codexHome } = setup();
  for (const [scope, root] of [["global", codexHome], ["repo:demo", repo]] as const) {
    const roots = await driver.resolveTargetRoots("agent", scope, "skills");
    expect(roots.agentsRoot).toBe(await realpath(root));
    expect(roots.agentsRoot).toBe(realpathSync.native(root));
  }
});

it("lists and reads independent instruction files through the adapter's HTTP catalog", async () => {
  const { codexHome, repo, targets, read } = setup();
  const raw = "\uFEFF规则\r\n下一行\r\n";
  writeFileSync(path.join(codexHome, "AGENTS.md"), "Global\n");
  writeFileSync(path.join(repo, "AGENTS.md"), raw);
  const skillsDir = path.join(repo, ".agents", "skills", "demo");
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(path.join(skillsDir, "SKILL.md"), "---\nname: demo\n---\n\nNot opted in.\n");
  expect((await targets.list({ scope: "repo:demo" })).targets.map(t => t.target_id)).toEqual([AGENTS_ID]);
  expect((await read("repo:demo", true, "write")).status).toBe(403);
  expect((await read("repo:missing", true)).status).toBe(400);
  expect((await read("default", true)).status).toBe(404);
  for (const [scope, body] of [["global", "Global\n"], ["repo:demo", raw]] as const) {
    const digest = createHash("sha256").update("rsi-agents-md-v1\0").update(body).digest("hex");
    const list = await read(scope, false);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ targets: [{
      target_id: AGENTS_ID, kind: "context_memory", scope,
      operations: [], current_version: { digest, generation: 1 },
    }] });
    const result = await read(scope, true);
    expect(result.status).toBe(200);
    const pulled = await result.json() as TargetsPullResponse;
    expect(pulled).toMatchObject({
      target: { scope, target_id: AGENTS_ID, capabilities: { observe: true, experiment: false, publish: false, rollback: false } },
      binding_version: { generation: 1, digest }, target_value: body,
      asset: { format: "agents-md/1", digest, body },
    });
    expect(JSON.stringify(pulled)).not.toContain(repo);
  }
  writeFileSync(path.join(repo, "AGENTS.md"), "New local instructions");
  for (const [scope, generation] of [["repo:demo", 2], ["global", 1]] as const) {
    expect((await targets.pull({ scope, target_id: AGENTS_ID })).binding_version.generation).toBe(generation);
  }
  expect(targets.extensionInfo().kinds).not.toContain("tool_policy");
  expect((await targets.list({ scope: "repo:demo", kind: "tool_policy" })).targets).toEqual([]);
});

it("never walks parent or nested directories, reads invalid UTF-8, hard links, or oversized files", async () => {
  const root = await realpath(scratch());
  const dir = path.join(root, "repo");
  const inner = path.join(dir, "inner");
  mkdirSync(inner, { recursive: true });
  const parent = path.join(root, "AGENTS.md");
  const filename = path.join(dir, "AGENTS.md");
  writeFileSync(parent, "outside");
  writeFileSync(path.join(inner, "AGENTS.md"), "inside");
  const read = () => readAgentsFile(dir, "repo:demo");
  expect(await read()).toEqual([]);
  linkSync(parent, filename);
  expect(await read()).toEqual([]);
  unlinkSync(filename);
  writeFileSync(filename, "local");
  expect((await read())[0]?.asset.body).toBe("local");
  writeFileSync(filename, Buffer.from([0xff, 0xfe]));
  expect(await read()).toEqual([]);
  truncateSync(filename, TARGETS_EXTENSION_LIMITS.max_inline_asset_bytes + 1);
  expect(await read()).toEqual([]);
});

it("rejects invalid root registrations and never maps an unresolvable scope to default", async () => {
  const { config, db, repo, driver, targets } = setup();
  const invalidRoots: NonNullable<typeof config.codexRepos>[] = [
    { "../demo": { root: repo } }, { demo: { root: "./relative" } },
    { a: { root: repo }, b: { root: repo } }, { demo: { root: config.codexHome } },
  ];
  for (const codexRepos of invalidRoots) {
    expect(() => new CodexDriver({ config: { ...config, codexRepos }, db, evalAvailable: false })).toThrow();
  }
  Object.defineProperty(driver, "resolveTargetRoots", { value: undefined });
  expect(targets.extensionInfo().scopes).toEqual(["default"]);
  expect(targets.extensionInfo().kinds).not.toContain("context_memory");
  await expect(targets.list({ scope: "repo:demo" })).rejects.toMatchObject({ code: "invalid_request" });
});
