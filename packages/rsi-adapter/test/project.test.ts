import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { computeSkillBundleSha256, type ProjectCatalog, type SkillBundle, type TargetAsset } from "@prismshadow/rsi-protocol";
import { createAdapterApp, createSkillEngine, createTargetEngine, controlCredential, CONTROL_SCOPES, locateProject, openAdapterDatabase, resolveConfig } from "../src/index.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";

const clean: Array<() => void> = [];
afterEach(() => { for (const remove of clean.splice(0)) remove(); });

const markdown = (text: string) => `---\nname: demo\ndescription: Example\n---\n${text}\n`;
function fixture() {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "uep-project-")));
  const root = path.join(base, "app");
  const sub = path.join(root, "src");
  const other = root + "-two";
  const home = path.join(base, "home");
  const inner = path.join(sub, "other");
  for (const dir of [root, other, inner]) mkdirSync(path.join(dir, ".git"), { recursive: true });
  function skill(dir: string, label: string) {
    const folder = path.join(dir, ".agents", "skills", "demo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), markdown(label));
    writeFileSync(path.join(folder, "script.txt"), "unchanged");
  }
  skill(root, "root");
  skill(sub, "sub");
  skill(other, "outside");
  mkdirSync(path.join(home, "sessions"), { recursive: true });
  function add(id: string, cwd?: string) {
    const lines = [
      { type: "session_meta", payload: { id, cwd } },
      { type: "response_item", payload: { role: "user", type: "message", content: [
        { type: "input_text", text: "change report API_KEY=unwanted" },
      ] } },
      { type: "response_item", payload: { role: "assistant", type: "message", content: [
        { type: "output_text", text: "tool output" },
      ] } },
    ];
    writeFileSync(path.join(home, "sessions", id + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  }
  add("root", root); add("child", sub); add("sibling", other); add("nested", inner); add("unknown");
  const config = resolveConfig({ driver: "codex", projectRoot: root, codexHome: home, stateDir: path.join(base, "state") }, {});
  const db = openAdapterDatabase(config.stateDir);
  clean.push(() => { db.close(); rmSync(base, { recursive: true, force: true }); });
  const driver = new CodexDriver({ config, db, evalAvailable: false });
  const common = { db, driver, stateDir: config.stateDir, sourceId: config.sourceId };
  const app = createAdapterApp({
    ...common, engine: createSkillEngine({ ...common, harnessType: "codex" }),
    targets: createTargetEngine(common), connectionModes: config.connectionModes,
    accessLevel: "white_box", defaultVisibility: config.visibility,
    tokens: [controlCredential("all", CONTROL_SCOPES), controlCredential("read", ["control:read"])],
  });
  const get = (api: string, body: Record<string, string> = {}, token = "all") =>
    app.request("/v1/" + api + "?" + new URLSearchParams(body), {
      headers: { authorization: "Bearer " + token },
    });
  return { root, sub, other, get, add, db, config, project: driver.project! };
}
const here = { cwd: "src", range: "directory" };

it("discovers metadata and separate local targets without capturing a trace", async () => {
  const { root, sub, get, db, config } = fixture();
  expect(locateProject(sub)).toMatchObject({ root, cwd: "src" });
  const res = await get("project/catalog", here, "read");
  const catalog = await res.json() as ProjectCatalog;
  expect(catalog.sessions.map(s => s.session_id)).toEqual(["child"]);
  expect(JSON.stringify(catalog)).not.toContain("change report");
  expect(catalog.targets.map(t => t.path)).toEqual(["src/.agents/skills/demo/SKILL.md", ".agents/skills/demo/SKILL.md"]);
  expect(catalog.targets[0]!.scope).not.toBe(catalog.targets[1]!.scope);
  expect(catalog.targets[0]!.version.digest).not.toBe(catalog.targets[1]!.version.digest);
  const tree = await (await get("project/catalog", { ...here, range: "tree" })).json() as ProjectCatalog;
  expect(tree.sessions.map(s => s.session_id).sort()).toEqual(["child", "root"]);
  for (const op of ["skills", "traces", "traces/child", "evaluations/job", "hooks", "targets/skill%3Ademo"]) {
    expect((await get(op)).ok).toBe(false);
  }
  expect((await get("project/catalog", { ...here, unknown: "x" })).status).toBe(400);
  expect(db.queue.getSession(config.sourceId, "child")).toBeNull();
});

it("requires separate permission, rechecks the selected session and never stores a preview", async () => {
  const { get, add, other, config, db } = fixture();
  const query = { ...here, session_id: "child" };
  expect((await get("project/excerpts", query, "read")).status).toBe(403);
  expect((await get("project/excerpts", here)).status).toBe(400);
  const text = await (await get("project/excerpts", query)).text();
  expect(text).toContain("change report");
  expect(text).not.toMatch(/unwanted|tool output/);
  expect(db.queue.getSession(config.sourceId, "child")).toBeNull();
  appendFileSync(path.join(config.codexHome, "sessions/child.jsonl"),
    JSON.stringify({ type: "turn_context", payload: { cwd: other } }) + "\n");
  expect((await get("project/excerpts", query)).status).toBe(404);
  add("child", other);
  for (const session_id of ["child", "sibling", "unknown", "root", "nested"]) {
    expect((await get("project/excerpts", { ...query, session_id })).status).toBe(404);
  }
  for (const cwd of ["../app-two", "src/other", "src/..", "/"]) {
    expect((await get("project/catalog", { ...here, cwd })).ok).toBe(false);
  }
});

it("excludes multiply linked transcripts from both discovery and preview", async () => {
  const { config, project } = fixture();
  linkSync(path.join(config.codexHome, "sessions/child.jsonl"), path.join(config.codexHome, "copy"));
  expect((await project.catalog(here)).sessions).toEqual([]);
  await expect(project.excerpts({ ...here, session_id: "child" })).rejects.toMatchObject({ code: "session_not_found" });
});

it("never packages nested repositories or non-Skill folders, including through targets.pull", async () => {
  const { project, sub, get } = fixture();
  const t = (await project.catalog(here)).targets[0]!;
  const skills = path.join(sub, ".agents/skills");
  mkdirSync(path.join(skills, "empty"));
  writeFileSync(path.join(skills, "demo/.git"), "gitdir: ../private");
  expect((await project.catalog(here)).targets).toHaveLength(1);
  expect((await get("targets/" + encodeURIComponent(t.target_id), { scope: t.scope })).ok).toBe(false);
});

it("rejects junctions and revalidates a registered root after discovery", async () => {
  const { project, sub, other } = fixture();
  const target = (await project.catalog(here)).targets[0]!;
  const folder = path.join(sub, ".agents");
  rmSync(folder, { recursive: true });
  symlinkSync(path.join(other, ".agents"), folder, "junction");
  expect(() => project.skillsDir(target.scope)).toThrow();
  expect((await project.catalog(here)).targets).toHaveLength(1);
});

it("replaces only the chosen SKILL.md and refuses changed baselines and sibling files", async () => {
  const { project, sub, root } = fixture();
  const t = (await project.catalog(here)).targets[0]!;
  const asset = (content: string): TargetAsset => {
    const files: SkillBundle["files"] = [
      { rel_path: "SKILL.md", content: markdown("new"), encoding: "utf8" },
      { rel_path: "script.txt", content, encoding: "utf8" },
    ];
    const digest = computeSkillBundleSha256(files.map(f => ({ rel_path: f.rel_path, bytes: Buffer.from(f.content) })));
    return { kind: "skill", format: "skill-bundle/1", digest, body: { kind: "skill", name: "demo", files, content_sha256: digest } };
  };
  const replace = (value: string) => project.replace(t.scope, "demo", t.version.digest, asset(value), "push");
  await expect(replace("different")).rejects.toMatchObject({ code: "target_write_denied" });
  await replace("unchanged");
  expect(readFileSync(path.join(root, t.path), "utf8")).toBe(markdown("new"));
  expect(readFileSync(path.join(root, ".agents/skills/demo/SKILL.md"), "utf8")).toBe(markdown("root"));
  expect(readFileSync(path.join(sub, ".agents/skills/demo/script.txt"), "utf8")).toBe("unchanged");
  await expect(replace("unchanged")).rejects.toMatchObject({ code: "binding_conflict" });
});
