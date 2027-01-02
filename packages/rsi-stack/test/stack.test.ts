/**
 * @prismshadow/rsi-stack orchestration: idempotent up, status, down with injectable effects.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { projectServiceProof } from "@prismshadow/rsi-adapter";
import { assertOwnerOnly } from "@prismshadow/rsi-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { registerRsiStackCommands } from "../src/cli.js";
import { runProjectCommand } from "../src/project.js";
import {
  discoverLocalSources,
  realEffects,
  resolveRsiBinary,
  rsiDown,
  rsiStatus,
  rsiUp,
  writeOwnerOnlyAtomic,
  type RsiStackEffects,
  type RsiUpOptions,
} from "../src/stack.js";

function healthzBodyForUrl(
  url: string,
  harnessType: "codex" | "claude_code" | "penguin" = "codex",
): Record<string, unknown> | null {
  try {
    const port = Number(new URL(url).port || "80");
    if (port % 2 === 0) {
      return {
        ok: true,
        service: "rsi-adapter",
        harness_type: harnessType,
        protocol_version: "v1",
      };
    }
    return { ok: true, service: "rsi-server", protocol_version: "v1" };
  } catch {
    return null;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("no ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const readOnlySession = {
  project_id: "default_project",
  agent_id: null,
  scopes: ["experiment:read"],
  proof_keys: [{ kid: "k1", public_key: "abc" }],
};
const savedHandoff = JSON.stringify({
  version: 1,
  l3_url: "http://127.0.0.1:7373",
  console_token: "existing-console",
  project_id: "default_project",
  agent_id: null,
  source_id: "codex-local",
  driver: "codex",
  updated_at: "2026-01-01T00:00:00.000Z",
});

function baseEffects(
  root: string,
  over: Partial<RsiStackEffects> & {
    fetchImpl?: RsiStackEffects["fetch"];
    files?: Record<string, string>;
  },
): RsiStackEffects {
  const files = new Map(Object.entries(over.files ?? {}));
  const l3Dir = path.join(root, "l3");
  const l2Dir = path.join(root, "l2");
  files.set(path.join(l3Dir, "admin-token"), "admin-secret\n");

  const driver =
    over.isCodexAvailable?.() === false
      ? over.isClaudeAvailable?.()
        ? "claude_code"
        : "penguin"
      : "codex";
  const credentials = path.join(l2Dir, "local-credentials.json");
  if (!files.has(credentials)) {
    files.set(credentials, JSON.stringify({
      version: 1, source_id: driver + "-local",
      ingest_token: "ingest-secret", control_token: "control-secret",
    }));
  }

  const defaultFetch: RsiStackEffects["fetch"] = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/healthz") && method === "GET") {
      const body = healthzBodyForUrl(url);
      if (body === null) return new Response("bad url", { status: 500 });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/info")) {
      return Response.json({
        protocol_version: "v1", source_id: driver + "-local", harness_type: driver,
        extensions: { binding: { project_id: "default_project", agent_id: "default_agent" } },
      });
    }
    if (url.endsWith("/v1/hooks") && method === "POST") {
      return new Response(JSON.stringify({ installed: true }), { status: 200 });
    }
    if (url.endsWith("/admin/v1/sources") && method === "POST") {
      return new Response(JSON.stringify({ source: { source_id: "codex-local" } }), {
        status: 200,
      });
    }
    if (url.endsWith("/tokens") && method === "GET") {
      return Response.json({
        tokens: ["ingest", "control"].map((role) => ({ role, prefix: role + "-secret" })),
      });
    }
    if (url.includes("/admin/v1/sources/") && url.endsWith("/tokens") && method === "POST") {
      const role = String(init?.body ?? "").includes('"ingest"') ? "ingest" : "control";
      return new Response(JSON.stringify({ secret: `${role}-secret` }), { status: 201 });
    }
    if (url.endsWith("/admin/v1/console-tokens") && method === "POST") {
      return new Response(JSON.stringify({ secret: "console-secret" }), { status: 201 });
    }
    if (url.endsWith("/console/v1/session") && method === "GET") {
      return Response.json(readOnlySession);
    }
    if (url.includes("/console/v1/sources/") && url.endsWith("/health") && method === "GET") {
      return new Response(JSON.stringify({ active_skills: [{ name: "a" }] }), { status: 200 });
    }
    if (url.includes("/console/v1/sessions") && method === "GET") {
      return new Response(JSON.stringify({ total: 3, sessions: [] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  let nowMs = 0;
  const spawns: unknown[] = [];
  const killed: unknown[] = [];
  let nextPid = 9000;

  const fx: RsiStackEffects = {
    fetch: over.fetchImpl ?? over.fetch ?? defaultFetch,
    isCodexAvailable: over.isCodexAvailable ?? (() => true),
    isClaudeAvailable: over.isClaudeAvailable ?? (() => false),
    spawnDetached:
      over.spawnDetached ??
      (async (req) => {
        spawns.push(req);
        return { ok: true };
      }),
    killPid: (pid, signal) => {
      killed.push([pid, signal]);
    },
    isPidAlive: over.isPidAlive ?? (() => false),
    sleep: async (ms) => {
      nowMs += ms;
    },
    now: () => new Date(nowMs),
    resolveBinary: () => ({ command: "node", prefixArgs: ["/fake/bin.js"] }),
    env: { ...process.env },
    homedir: () => root,
    platform: over.platform ?? "linux",
    readTextFile: async (filePath) => {
      if (files.has(filePath)) return files.get(filePath)!;
      try {
        return await fs.promises.readFile(filePath, "utf8");
      } catch {
        return null;
      }
    },
    writeFileAtomic: async (filePath, content) => {
      files.set(filePath, content);
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, content, { mode: 0o600 });
    },
    mkdir: async (dir) => {
      await fs.promises.mkdir(dir, { recursive: true });
    },
    ...over,
  };

  Object.assign(fx, {
    __spawns: spawns,
    __killed: killed,
    __setPidAlive: (pid: number, alive: boolean) => {
      fx.isPidAlive = (p) => (p === pid ? alive : false);
    },
    __nextPid: () => nextPid++,
  });

  return fx;
}

function handoffFixture(root: string, handoff: string | null = savedHandoff) {
  const l3DataDir = path.join(root, "l3");
  const handoffFile = path.join(l3DataDir, "workbench-handoff.json");
  const opts = { driver: "codex" as const, l3DataDir, l2StateDir: path.join(root, "l2"), handoffFile, installHooks: false };
  const inner = baseEffects(root, { files: handoff === null ? {} : { [handoffFile]: handoff } });
  return { opts, inner };
}

describe("resolveRsiBinary", () => {
  const priorServer = process.env.PENGUIN_RSI_SERVER_BIN;
  afterEach(() => {
    if (priorServer === undefined) delete process.env.PENGUIN_RSI_SERVER_BIN;
    else process.env.PENGUIN_RSI_SERVER_BIN = priorServer;
  });

  it("uses PENGUIN_RSI_SERVER_BIN when set", () => {
    process.env.PENGUIN_RSI_SERVER_BIN = "/custom/penguin-rsi-server";
    expect(resolveRsiBinary("server")).toEqual({
      command: "/custom/penguin-rsi-server",
      prefixArgs: [],
    });
  });
});

describe("rsiUp", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("penguin-rsi-up-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("registers the source with harness_type, pull+push modes, and L2 endpoint_url", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const sourceBodies: Record<string, unknown>[] = [];
    const inner = baseEffects(root, {});
    const fx: RsiStackEffects = {
      ...inner,
      fetch: async (input, init) => {
        if (String(input).endsWith("/admin/v1/sources") && init?.method === "POST") {
          sourceBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return inner.fetch(input, init);
      },
    };
    const result = await rsiUp(
      {
        driver: "codex",
        l3Port: 17373,
        l2Port: 17374,
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(true);
    expect(sourceBodies.length).toBeGreaterThanOrEqual(2);
    expect(sourceBodies.at(-1)).toMatchObject({
      source_id: "codex-local",
      project_id: "default_project",
      harness_type: "codex",
      access_level: "black_box",
      connection_modes: ["push", "pull"],
      endpoint_url: "http://127.0.0.1:17374",
      control_token: "control-secret",
    });
  });

  it("rejects an old adapter without binding metadata before mutating local or L3 state", async () => {
    const inner = baseEffects(root, {});
    const writeFileAtomic = vi.fn(inner.writeFileAtomic);
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) => {
      if (String(input).endsWith("/v1/info")) {
        return Response.json({ protocol_version: "v1", source_id: "codex-local", harness_type: "codex" });
      }
      return inner.fetch(input, init);
    });
    const result = await rsiUp(
      { driver: "codex" as const, l2StateDir: path.join(root, "l2"), l3DataDir: path.join(root, "l3") },
      { ...inner, fetch, writeFileAtomic },
    );
    expect(result.ok).toBe(false);
    expect(writeFileAtomic).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("checks explicit Student and policy metadata without consulting executor profiles", async () => {
    const inner = baseEffects(root, {});
    const fetch = vi.fn(inner.fetch);
    const opts = { driver: "codex" as const, l3DataDir: path.join(root, "l3"), l2StateDir: path.join(root, "l2") };
    const fx = { ...inner, env: { RSI_OPTIMIZER_ENV_FILE: "missing-teacher.env" }, fetch };
    expect((await rsiStatus(opts, fx)).l3.healthy).toBe(true);
    expect((await rsiStatus(opts, {
      ...fx, env: { ...fx.env, RSI_EXPERIMENT_ENV_FILE: "missing-student.env" },
    })).l3.healthy).toBe(true);
    expect((await rsiStatus(opts, {
      ...fx, env: { RSI_EXPERIMENT_MODEL_DRIVER: "codex-cli", RSI_EXPERIMENT_MODEL: "other" },
    })).l3.healthy).toBe(false);
    expect((await rsiUp(opts, {
      ...fx, env: { RSI_DIAGNOSTIC_POLICY: "require_improvement" },
    })).ok).toBe(false);
    expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("keeps the demo Student available to the panel's Connect command without forwarding model secrets", async () => {
    const { opts, inner } = handoffFixture(root);
    const spawnDetached = vi.fn<RsiStackEffects["spawnDetached"]>(async () => ({ ok: false, error: "mock" }));
    await rsiUp({ ...opts, driver: "codex", managed: true, panelOnly: true, codexHome: path.join(root, "demo") }, {
      ...inner, spawnDetached, fetch: async () => new Response(null, { status: 503 }),
      env: { RSI_CODEX_DEMO: "1", RSI_EXPERIMENT_MODEL_DRIVER: "codex-cli", RSI_EXPERIMENT_MODEL: "deepseek-flash",
        RSI_ALLOW_HOST_CODEX_EVAL: "false", RSI_EXPERIMENT_MODEL_API_KEY: "mock" },
    });
    const env = spawnDetached.mock.calls[0]![0].env;
    expect(env).toMatchObject({ RSI_PANEL_LAUNCH: expect.any(String), RSI_EXPERIMENT_MODEL_DRIVER: "codex-cli",
      RSI_EXPERIMENT_MODEL: "deepseek-flash", RSI_ALLOW_HOST_CODEX_EVAL: "false" });
    expect(JSON.parse(env.RSI_PANEL_LAUNCH!)).toEqual({ cli: expect.stringMatching(/bin\.js$/), dir: opts.l3DataDir });
    expect(env).not.toHaveProperty("RSI_PANEL_CODEX");
    expect(env).not.toHaveProperty("RSI_EXPERIMENT_MODEL_API_KEY");
  });

  it("does not discover Penguin project model credentials when starting a stack", async () => {
    const inner = baseEffects(root, {});
    const readTextFile = vi.fn(inner.readTextFile);
    const result = await rsiUp({
      driver: "codex",
      l3DataDir: path.join(root, "l3"),
      l2StateDir: path.join(root, "l2"),
      handoffFile: path.join(root, "l3", "workbench-handoff.json"),
    }, { ...inner, env: { PENGUIN_HOME: path.join(root, "penguin-home") }, readTextFile });
    expect(result.ok).toBe(true);
    expect(readTextFile.mock.calls.some(([file]) => file.endsWith(".project_config.toml"))).toBe(false);
  });

  it("passes the plugin's sibling uep-rsi.js to the server without consulting PATH or HOME", async () => {
    const { opts, inner } = handoffFixture(root);
    const dir = path.join(root, "Workbench bundle", "dist");
    fs.mkdirSync(dir, { recursive: true });
    for (const bin of ["rsi-server-bin.js", "rsi-adapter-bin.js", "uep-rsi.js"]) {
      fs.writeFileSync(path.join(dir, bin), "");
    }
    const spawnDetached = vi.fn<RsiStackEffects["spawnDetached"]>(async () => ({ ok: false, error: "mock" }));
    await rsiUp({
      ...opts, managed: true, serverBin: path.join(dir, "rsi-server-bin.js"),
      adapterBin: path.join(dir, "rsi-adapter-bin.js"),
    }, {
      ...inner, spawnDetached, fetch: async () => new Response(null, { status: 503 }),
      env: { PATH: root, HOME: root, RSI_PANEL_LAUNCH: "stale" },
    });
    const launch = JSON.parse(spawnDetached.mock.calls[0]![0].env.RSI_PANEL_LAUNCH!);
    expect(launch).toEqual({ cli: path.join(dir, "uep-rsi.js"), dir: path.resolve(opts.l3DataDir) });
  });

  it("converges when L3 and L2 are already healthy", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const fx = baseEffects(root, {});
    const result = await rsiUp(
      {
        driver: "codex",
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: true,
      },
      fx,
    );
    expect(result.ok).toBe(true);
    expect(result.l3.status).toBe("already_running");
    expect(result.l2.status).toBe("already_running");
    expect(result.hooks?.status).toBe("installed");
    expect(result.active_skills).toBe(1);
    const handoffRaw = await fx.readTextFile(path.join(l3Dir, "workbench-handoff.json"));
    expect(handoffRaw).toContain("console-secret");
    expect(handoffRaw).not.toContain("admin-secret");
    expect(handoffRaw).not.toContain("ingest-secret");
    const creds = await fx.readTextFile(path.join(l2Dir, "local-credentials.json"));
    expect(creds).toContain("ingest-secret");
    expect(creds).toContain("control-secret");
  });

  it("reuses a read-only handoff and gets proof keys from the same session without redirects", async () => {
    const { opts, inner } = handoffFixture(root);
    const fetch = vi.fn(inner.fetch);
    const result = await rsiUp(opts, { ...inner, fetch });
    expect(result.ok).toBe(true);
    const requests = fetch.mock.calls.map(([url]) => String(url));
    expect(requests.some((url) => url.endsWith("/admin/v1/console-tokens"))).toBe(false);
    expect(requests.filter((url) => url.endsWith("/console/v1/session"))).toHaveLength(1);
    expect(fetch.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(await inner.readTextFile(opts.handoffFile)).toContain("existing-console");
    expect(await inner.readTextFile(path.join(opts.l2StateDir, "trusted-proof-keys.json"))).toContain("abc");
    expect(JSON.stringify(result)).not.toContain("existing-console");
  });

  it("mints a project-scoped Console session when reopening a panel with a worktree", async () => {
    const l3DataDir = path.join(root, "l3");
    const handoffFile = path.join(l3DataDir, "workbench-handoff.json");
    const cwd = path.join(root, "project");
    fs.mkdirSync(cwd);
    const scopes = ["experiment:read", "experiment:run", "sources:manage", "skills:deploy_approved", "skills:override", "skills:rollback"];
    const inner = baseEffects(root, {
      isPidAlive: (pid) => pid === 42,
      files: {
        [path.join(l3DataDir, "server.lock")]: JSON.stringify({
          pid: 42, port: 17373, host: "127.0.0.1", startedAt: "2026-01-01T00:00:00.000Z",
        }),
        [handoffFile]: JSON.stringify({
          version: 1, l3_url: "http://127.0.0.1:17373", console_token: "plain-console",
          project_id: "default_project", agent_id: "default_agent", source_id: "codex-local",
          driver: "codex", updated_at: "2026-01-01T00:00:00.000Z",
        }),
      },
    });
    const minted: unknown[] = [];
    const fetch: RsiStackEffects["fetch"] = async (input, init) => {
      const url = String(input);
      const nonce = new Headers(init?.headers).get("x-uep-nonce");
      if (url.endsWith("/healthz") && nonce) {
        return Response.json({
          ok: true, service: "rsi-server",
          workbench_instance: projectServiceProof("admin-secret", "rsi-server", nonce),
        });
      }
      if (url.endsWith("/console/v1/session")) {
        const token = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json({
          project_id: "default_project", agent_id: "default_agent", proof_keys: [],
          scopes: token.includes("project-console") ? [...scopes, "project:preview", "project:run"] : scopes,
        });
      }
      if (url.endsWith("/admin/v1/console-tokens") && init?.method === "POST") {
        minted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ secret: "project-console" }), { status: 201 });
      }
      return inner.fetch(input, init);
    };
    const result = await rsiUp({
      driver: "codex", panelOnly: true, cwd,
      l3Port: 17373, l2Port: 17374, l3DataDir, l2StateDir: path.join(root, "l2"), handoffFile, installHooks: false,
    }, { ...inner, fetch });
    expect(result.ok, result.detail).toBe(true);
    expect(minted).toEqual([expect.objectContaining({
      scopes: expect.arrayContaining(["project:preview", "project:run"]),
    })]);
    expect(await inner.readTextFile(handoffFile)).toContain("project-console");
  });

  it.each([
    ["network failure", () => { throw new Error("existing-console"); }],
    ["temporary HTTP failure", () => new Response(null, { status: 503 })],
    ["revoked token", () => new Response(null, { status: 401 })],
    ["invalid JSON", () => new Response("existing-console")],
    ["another project", () => Response.json({ ...readOnlySession, project_id: "other" })],
    ["another agent", () => Response.json({ ...readOnlySession, agent_id: "other" })],
    ["missing read scope", () => Response.json({ ...readOnlySession, scopes: ["experiment:run"] })],
  ] as const)("preserves scoped credentials on %s and reports an invalid handoff", async (_, reply) => {
    const { opts, inner } = handoffFixture(root);
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) =>
      String(input).endsWith("/console/v1/session") ? reply() : inner.fetch(input, init),
    );
    const fx = { ...inner, fetch, writeFileAtomic: vi.fn(inner.writeFileAtomic) };
    const result = await rsiUp(opts, fx);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("Console handoff");
    expect(JSON.stringify(result)).not.toContain("existing-console");
    const status = await rsiStatus(opts, fx);
    expect(status.handoff).toEqual({ present: true, valid: false });
    expect(status.session_count).toBeUndefined();
    expect(status.active_skills).toBeUndefined();
    expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
    expect(fx.writeFileAtomic).not.toHaveBeenCalled();
  });

  it("does not save a new handoff until the issued token's binding is verified", async () => {
    const { opts, inner } = handoffFixture(root, null);
    const result = await rsiUp(opts, {
      ...inner,
      fetch: async (input, init) => String(input).endsWith("/console/v1/session")
        ? Response.json({ ...readOnlySession, agent_id: "other" })
        : inner.fetch(input, init),
    });
    expect(result.ok).toBe(false);
    expect(await inner.readTextFile(opts.handoffFile)).toBeNull();
    expect(await inner.readTextFile(path.join(opts.l2StateDir, "trusted-proof-keys.json"))).toBeNull();
  });

  it.each([
    { source_id: "" }, { driver: "unrecognized" }, { l3_url: "" },
    { l3_url: "http://127.0.0.1:7733" }, { source_id: "other" }, { project_id: "other" },
  ])("does not replace an invalid or mismatched handoff %j", async (patch) => {
    const text = JSON.stringify({ ...JSON.parse(savedHandoff), ...patch });
    const { opts, inner } = handoffFixture(root, text);
    const fetch = vi.fn(inner.fetch);
    const fx = { ...inner, fetch };
    expect((await rsiUp(opts, fx)).ok).toBe(false);
    expect((await rsiStatus(opts, fx)).handoff.valid).toBe(false);
    expect(await inner.readTextFile(opts.handoffFile)).toBe(text);
    expect(fetch.mock.calls.some(([url]) => /\/console\/|\/console-tokens/.test(String(url)))).toBe(false);
  });

  it("omits token response contents from errors", async () => {
    const { opts, inner } = handoffFixture(root, null);
    const result = await rsiUp(opts, {
      ...inner,
      fetch: async (input, init) => String(input).endsWith("/console-tokens")
        ? new Response("sensitive-token-fragment") : inner.fetch(input, init),
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("mint console");
    expect(result.detail).not.toContain("sensitive");
  });

  it("keeps retries read-only if a running L2 belongs to a previous L3", async () => {
    const inner = baseEffects(root, {});
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) =>
      String(input).endsWith("/tokens")
        ? new Response(null, { status: 404 })
        : inner.fetch(input, init),
    );
    const opts = { driver: "codex" as const, l2StateDir: path.join(root, "l2"), l3DataDir: path.join(root, "l3") };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await rsiUp(opts, { ...inner, fetch });
      expect(result.ok).toBe(false);
      expect(result.detail).toContain("Stop the active L2");
    }
    expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("mints new credentials after a fresh L3 creates a previously cached source", async () => {
    const inner = baseEffects(root, {});
    const opts = { driver: "codex" as const, l2StateDir: path.join(root, "l2"), l3DataDir: path.join(root, "l3") };
    expect((await rsiUp(opts, inner)).ok).toBe(true);
    expect((await rsiUp({ ...opts, codexHome: path.join(root, "other") }, inner)).ok).toBe(false);
    const minted: string[] = [];
    let started = false;
    const result = await rsiUp(
      opts,
      {
        ...inner,
        spawnDetached: async () => { started = true; return { ok: true }; },
        fetch: async (input, init) => {
          const url = String(input);
          if (!started && url.endsWith(":7374/healthz")) return new Response(null, { status: 503 });
          if (url.endsWith("/admin/v1/sources")) return Response.json({}, { status: 201 });
          if (url.endsWith("/tokens") && init?.method === "GET") return new Response(null, { status: 404 });
          if (url.endsWith("/tokens")) minted.push(JSON.parse(String(init?.body)).role);
          return inner.fetch(input, init);
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(minted).toEqual(["ingest", "control"]);
  });

  it("spawns L3 and L2 with serve args and L2 token env when stack is down", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    let l3Healthy = false;
    let l2Healthy = false;
    const inner = baseEffects(root, {});
    const executorEnv = {
      RSI_EXPERIMENT_ENV_FILE: "missing-student.env",
      RSI_OPTIMIZER_ENV_FILE: "missing-teacher.env",
      RSI_EXPERIMENT_MODEL_API_KEY: "unused",
      RSI_EXPERIMENT_DRIVERS_MODULE: "missing-driver.mjs",
    };
    const fx: RsiStackEffects = {
      ...inner,
      env: executorEnv,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/healthz") && (init?.method ?? "GET") === "GET") {
          const port = Number(new URL(url).port);
          if (port === 18373) {
            return new Response(
              JSON.stringify({ ok: true, service: "rsi-server", protocol_version: "v1" }),
              {
                status: l3Healthy ? 200 : 503,
                headers: { "content-type": "application/json" },
              },
            );
          }
          if (port === 18374) {
            return new Response(
              JSON.stringify({
                ok: true,
                service: "rsi-adapter",
                harness_type: "codex",
                protocol_version: "v1",
              }),
              { status: l2Healthy ? 200 : 503, headers: { "content-type": "application/json" } },
            );
          }
        }
        return inner.fetch(input, init);
      },
      spawnDetached: async (req) => {
        (inner as unknown as { __spawns: unknown[] }).__spawns.push(req);
        if (req.args.includes(l3Dir)) l3Healthy = true;
        if (req.args.includes(l2Dir)) l2Healthy = true;
        return { ok: true };
      },
    };
    const result = await rsiUp(
      {
        driver: "codex",
        l3Port: 18373,
        l2Port: 18374,
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(true);
    const spawns = (fx as unknown as { __spawns: { args: string[]; env: NodeJS.ProcessEnv }[] })
      .__spawns;
    expect(spawns.length).toBe(2);
    expect(spawns[0]?.args).toEqual(
      expect.arrayContaining(["serve", "--port", "18373", "--data-dir", l3Dir]),
    );
    for (const key of Object.keys(executorEnv)) expect(spawns[0]?.env).not.toHaveProperty(key);
    const l2Spawn = spawns[1]!;
    expect(l2Spawn.args).toEqual(
      expect.arrayContaining([
        "serve",
        "--driver",
        "codex",
        "--port",
        "18374",
        "--state-dir",
        l2Dir,
        "--server-url",
        "http://127.0.0.1:18373",
      ]),
    );
    expect(l2Spawn.env.RSI_INGEST_TOKEN).toBe("ingest-secret");
    expect(l2Spawn.env.RSI_CONTROL_TOKEN).toBe("control-secret");
  });

  it("leaves healthy standalone daemons running when a caller requests parent watching", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const killed: unknown[] = [];
    const alive = new Set([301, 302]);
    const inner = baseEffects(root, {
      files: {
        [path.join(l3Dir, "admin-token")]: "admin-secret\n",
        [path.join(l3Dir, "server.lock")]: JSON.stringify({
          pid: 301,
          port: 18373,
          host: "127.0.0.1",
          startedAt: "",
        }),
        [path.join(l2Dir, "adapter.lock")]: "302\n",
      },
      isPidAlive: (pid) => alive.has(pid),
      killPid: (pid, signal) => {
        killed.push([pid, signal]);
        alive.delete(Math.abs(pid));
      },
    });
    const spawns: { args: string[] }[] = [];
    const fx: RsiStackEffects = {
      ...inner,
      spawnDetached: async (req) => {
        spawns.push(req);
        return { ok: true };
      },
    };
    const result = await rsiUp(
      {
        driver: "codex",
        l3Port: 18373,
        l2Port: 18374,
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: false,
        watchParentPid: 7777,
      },
      fx,
    );
    expect(result.ok).toBe(true);
    expect(result.l3.status).toBe("already_running");
    expect(result.l2.status).toBe("already_running");
    expect(killed).toEqual([]);
    expect(spawns).toEqual([]);
  });

  it("uses RSI_ADMIN_TOKEN when admin-token file is absent", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const inner = baseEffects(root, {});
    const readWithoutAdmin = async (filePath: string) => {
      if (filePath.endsWith("admin-token")) return null;
      return inner.readTextFile(filePath);
    };
    const fx: RsiStackEffects = {
      ...inner,
      env: { ...process.env, RSI_ADMIN_TOKEN: "env-admin" },
      readTextFile: readWithoutAdmin,
    };
    const result = await rsiUp(
      {
        driver: "codex",
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(true);
  });

  it("returns l2 not_started when admin token is missing", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const inner = baseEffects(root, {});
    const fx: RsiStackEffects = {
      ...inner,
      env: { ...process.env },
      readTextFile: async (filePath) => {
        if (filePath.endsWith("admin-token")) return null;
        return inner.readTextFile(filePath);
      },
    };
    delete fx.env.RSI_ADMIN_TOKEN;
    const result = await rsiUp(
      {
        driver: "codex",
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "workbench-handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(false);
    expect(result.l2.status).toBe("not_started");
  });

  it("fails fast when spawn returns ENOENT without waiting on health", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    let slept = 0;
    const fx = baseEffects(root, {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/healthz")) {
          return new Response("down", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      },
      spawnDetached: async () => ({ ok: false, error: "spawn ENOENT" }),
      sleep: async (ms) => {
        slept += ms;
      },
    });
    const result = await rsiUp(
      {
        driver: "codex",
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("ENOENT");
    expect(slept).toBe(0);
  });

  it("rejects a non-rsi-server process on the L3 port", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const fx = baseEffects(root, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/healthz") && (init?.method ?? "GET") === "GET") {
          if (url.includes(":19374/")) return new Response("down", { status: 503 });
          return new Response(
            JSON.stringify({ ok: true, service: "other-app", protocol_version: "v1" }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const result = await rsiUp(
      {
        driver: "codex",
        l3Port: 19373,
        l2Port: 19374,
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "handoff.json"),
        installHooks: false,
      },
      fx,
    );
    expect(result.ok).toBe(false);
    expect(result.l2.status).toBe("not_started");
    expect(result.detail).toContain("expected rsi-server");
  });
});

describe("managed source confirmation", () => {
  let root: string;
  let fx: RsiStackEffects;
  beforeEach(() => {
    root = tempDir("rsi-local-confirm-");
    fx = { ...realEffects, env: { HOME: root, PATH: "" }, homedir: () => root };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("checks installed executables without running them and never infers Penguin from stack state", () => {
    fs.mkdirSync(path.join(root, ".penguin", "rsi-server"), { recursive: true });
    expect(discoverLocalSources({}, fx).sources).toEqual([]);
    fx.env.PATH = root;
    for (const name of ["codex", "claude", "opencode", "pi", "penguin"]) {
      fs.writeFileSync(path.join(root, name + (fx.platform === "win32" ? ".CMD" : "")),
        '#!/bin/sh\ntouch "$HOME/probe-ran"\n', { mode: 0o700 });
    }
    expect(discoverLocalSources({}, fx).sources.map(item => item.driver))
      .toEqual(["codex", "claude_code", "opencode", "pi", "penguin"]);
    expect(fs.existsSync(path.join(root, "probe-ran"))).toBe(false);
  });

  it("discovers worktree-only drivers without turning their local folders into global grants", () => {
    const cwd = path.join(root, "project");
    for (const name of [".git", ".agents", ".penguin", "src"]) fs.mkdirSync(path.join(cwd, name), { recursive: true });
    expect(discoverLocalSources({ cwd }, fx).sources).toEqual([]);
    for (const name of [".claude", ".opencode", ".pi"]) fs.mkdirSync(path.join(cwd, name));
    const local = discoverLocalSources({ cwd }, fx);
    expect(local.sources.map(source => [source.driver, source.scope])).toEqual([
      ["claude_code", "project"], ["opencode", "project"], ["pi", "project"],
    ]);
    expect(discoverLocalSources({}, fx).sources).toEqual([]);
    expect(discoverLocalSources({ cwd: path.join(cwd, "src") }, fx)).toEqual(local);
    fs.mkdirSync(path.join(cwd, "src", ".codex"));
    expect(discoverLocalSources({ cwd: path.join(cwd, "src"), driver: "codex" }, fx).sources)
      .toEqual([expect.objectContaining({ driver: "codex", scope: "project" })]);
  });

  it.each([undefined, ":memory:", "alternate.db"])("migrates only a default legacy OpenCode binding (%s)", async override => {
    const l3DataDir = path.join(root, "l3");
    const l2StateDir = path.join(root, "l2");
    const file = path.join(l3DataDir, "adapter-bindings.json");
    const data = path.join(root, "opencode-data");
    const config = path.join(root, "opencode-config");
    const opts: RsiUpOptions = {
      managed: true, l3DataDir, l2StateDir, opencodeDataDir: data, opencodeConfigDir: config, opencodeDbPath: override,
    };
    const old = {
      driver: "opencode", source_id: "opencode-local", config_identity: JSON.stringify([data, config]),
      project_id: "default_project", agent_id: "default_agent", control_scopes: ["control:read"],
      control_token: "control-secret-legacy", connection_modes: ["pull"],
    };
    const inner = baseEffects(root, {
      isOpenCodeAvailable: () => true, env: {}, isPidAlive: pid => pid === 42,
      files: {
        [file]: JSON.stringify({ version: 1, bindings: [old] }),
        [path.join(l3DataDir, "server.lock")]: JSON.stringify({ pid: 42, port: 7373, host: "127.0.0.1", startedAt: "2026-01-01" }),
      },
    });
    const request = inner.fetch;
    inner.fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith(":7373/healthz")) return Response.json({
        ok: true, service: "rsi-server", protocol_version: "v1",
        workbench_instance: projectServiceProof("admin-secret", "rsi-server", headers.get("x-uep-nonce") ?? undefined),
      });
      if (url.endsWith("/v1/info") && headers.get("authorization") === "Bearer control-secret-legacy") return Response.json({
        protocol_version: "v1", source_id: "opencode-local", harness_type: "opencode",
        extensions: { binding: { project_id: "default_project", agent_id: "default_agent" } },
      });
      return request(input, init);
    };
    const result = await rsiUp({ ...opts, confirmedDiscovery: discoverLocalSources(opts, inner).revision }, inner);
    const persisted = JSON.parse((await inner.readTextFile(file))!).bindings;
    if (override) {
      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(/binding collision/);
      expect(persisted).toEqual([old]);
    } else {
      expect(result.ok, result.detail).toBe(true);
      expect(persisted.find((item: typeof old) => item.driver === "opencode")).toMatchObject({
        config_identity: JSON.stringify([data, config, path.join(data, "opencode.db")]),
        control_scopes: old.control_scopes, control_token: old.control_token,
      });
    }
  });

  it("presents five globals and only four project bindings with canonical, private configuration identities", () => {
    const project = path.join(root, "工作区");
    const locations = {
      CODEX_HOME: path.join(root, "codex-custom"),
      CLAUDE_CONFIG_DIR: path.join(root, "claude-custom"),
      OPENCODE_CONFIG_DIR: path.join(root, "open-custom"),
      PI_CODING_AGENT_DIR: path.join(root, "pi-custom"),
      PENGUIN_HOME: path.join(root, "penguin-custom"),
    };
    Object.assign(fx.env, locations);
    for (const dir of [project, ...Object.values(locations)]) fs.mkdirSync(dir);
    fs.mkdirSync(path.join(project, ".git"));
    const list = discoverLocalSources({ cwd: project }, fx);
    expect(list.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(list.sources).toHaveLength(9);
    expect(new Set(list.sources.map(source => source.source_id))).toHaveLength(9);
    expect(list.sources.filter(source => source.scope === "project").map(source => source.workspace))
      .toEqual(Array(4).fill("工作区"));
    expect(JSON.stringify(list)).not.toContain(root);
    expect(JSON.stringify(list)).not.toContain("custom");
    expect(discoverLocalSources({ cwd: project, driver: "pi" }, fx).sources.map(source => source.driver)).toEqual(["pi", "pi"]);
    expect(discoverLocalSources({ cwd: project, codexHome: locations.CODEX_HOME }, fx).sources.map(source => source.driver)).toEqual(["codex", "codex"]);
    expect(discoverLocalSources({ cwd: project, driver: "penguin" }, fx).sources).toEqual([
      { source_id: "penguin-local", driver: "penguin", name: "Penguin", scope: "global" },
    ]);
    expect(discoverLocalSources({ cwd: project, piAgentDir: locations.PI_CODING_AGENT_DIR + "/." }, fx)).toEqual(list);
    expect(discoverLocalSources({ cwd: root }, fx).revision).not.toBe(list.revision);
    expect(discoverLocalSources({ cwd: project, agentId: "another" }, fx).revision).not.toBe(list.revision);
    expect(discoverLocalSources({ cwd: project, opencodeDbPath: ":memory:" }, fx).revision).not.toBe(list.revision);
    fx.env.PI_CODING_AGENT_DIR = locations.CODEX_HOME;
    expect(discoverLocalSources({ cwd: project }, fx).revision).not.toBe(list.revision);
  });

  it("checks empty, malformed and stale confirmations inside the launcher lock before starting services", async () => {
    const opts = { managed: true, l3DataDir: path.join(root, "l3") };
    fx.fetch = vi.fn();
    fx.spawnDetached = vi.fn();
    const empty = discoverLocalSources(opts, fx);
    expect(await rsiUp({ ...opts, confirmedDiscovery: empty.revision }, fx)).toMatchObject({ ok: false, code: "no_sources" });
    fs.mkdirSync(path.join(root, ".codex"));
    for (const revision of [empty.revision, "", "invalid"]) {
      expect(await rsiUp({ ...opts, confirmedDiscovery: revision }, fx)).toMatchObject({ ok: false, code: "discovery_changed" });
    }
    const current = discoverLocalSources(opts, fx);
    const mkdir = fx.mkdir;
    fx.mkdir = async dir => {
      await mkdir(dir);
      fs.mkdirSync(path.join(root, ".claude"));
    };
    const changed = await rsiUp({ ...opts, confirmedDiscovery: current.revision }, fx);
    expect(changed).toMatchObject({ ok: false, code: "discovery_changed" });
    expect(changed.discovery?.sources).toHaveLength(2);
    expect(fx.fetch).not.toHaveBeenCalled();
    expect(fx.spawnDetached).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(opts.l3DataDir, "adapter-bindings.json"))).toBe(false);
  });
});

describe("driver auto resolution", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("rsi-auto-driver-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    [true, false, ["codex"]],
    [false, false, []],
    [false, true, ["claude_code"]],
  ] as const)("discovers installed sources only (Codex %s, Claude %s)", (codex, claude, expected) => {
    const fx = baseEffects(root, {
      env: {}, isCodexAvailable: () => codex, isClaudeAvailable: () => claude,
    });
    expect(discoverLocalSources({ driver: "auto" }, fx).sources.map(source => source.driver)).toEqual(expected);
  });

  it.each([
    [{}, 200, true],
    [{ workbench_instance: "invalid" }, 200, false],
    [{ project_instance: "dedicated" }, 200, false],
    [{}, 503, false],
  ] as const)("only identifies an existing server that omits managed identity (%j, HTTP %i)", async (identity, status, expected) => {
    const l3DataDir = path.join(root, "l3");
    const fx = baseEffects(root, {
      isPidAlive: pid => pid === 42,
      files: { [path.join(l3DataDir, "server.lock")]: JSON.stringify({
        pid: 42, port: 7373, host: "127.0.0.1", startedAt: "2026-01-01T00:00:00.000Z",
      }) },
    });
    const request = fx.fetch;
    fx.fetch = async (input, init) => new Headers(init?.headers).has("x-uep-nonce")
      ? Response.json({ ok: true, service: "rsi-server", ...identity }, { status })
      : request(input, init);
    const result = await rsiUp({ l3DataDir, l2StateDir: path.join(root, "l2"), managed: true, installHooks: false }, fx);
    expect(result.ok).toBe(false);
    expect(result.code).toBe(expected ? "managed_server_required" : undefined);
    if (!expected) expect(result.detail).toContain("Cannot verify the managed server");
  });

  it.each([{}, { driver: "auto" }, { managed: true }] as const)(
    "requires confirmation before connecting available drivers with API options %j", async (opts: RsiUpOptions) => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, ".penguin", "rsi-adapter", "codex-local");
    const upsertedSources: Record<string, unknown>[] = [];
    const inner = baseEffects(root, {
      env: { RSI_SERVER_HOME: l3Dir },
      isCodexAvailable: () => true,
      isClaudeAvailable: () => true,
      isPidAlive: (pid) => pid === 42,
      files: {
        [path.join(l2Dir, "local-credentials.json")]: JSON.stringify({
          version: 1, source_id: "codex-local", ingest_token: "ingest-secret", control_token: "control-secret",
        }),
        [path.join(l3Dir, "server.lock")]: JSON.stringify({
          pid: 42,
          port: 7373,
          host: "127.0.0.1",
          startedAt: "2026-01-01T00:00:00.000Z",
        }),
      },
    });
    const fx: RsiStackEffects = {
      ...inner,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith(":7373/healthz") && (init?.method ?? "GET") === "GET") {
          const nonce = new Headers(init?.headers).get("x-uep-nonce") ?? undefined;
          return Response.json({
            ok: true,
            service: "rsi-server",
            protocol_version: "v1",
            workbench_instance: projectServiceProof("admin-secret", "rsi-server", nonce),
          });
        }
        if (url.endsWith("/admin/v1/sources") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          upsertedSources.push(body);
          return Response.json({ source: { source_id: body.source_id } });
        }
        if (url.endsWith("/v1/info")) {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          if (auth === "Bearer claude-control-secret") {
            return Response.json({
              protocol_version: "v1",
              source_id: "claude_code-local",
              harness_type: "claude_code",
              access_level: "white_box",
              connection_modes: ["pull"],
              extensions: { binding: { project_id: "default_project", agent_id: "default_agent" } },
            });
          }
        }
        if (url.includes("/admin/v1/sources/claude_code-local/tokens") && init?.method === "POST") {
          return new Response(JSON.stringify({ secret: "claude-control-secret" }), { status: 201 });
        }
        return inner.fetch(input, init);
      },
    };
    const panel = await rsiUp(opts, fx);
    expect(panel.ok).toBe(true);
    expect(panel.l2.status).toBe("not_started");
    expect(panel.discovery?.sources.map(source => source.source_id)).toEqual(["codex-local", "claude_code-local"]);
    expect(upsertedSources).toHaveLength(0);
    expect(await fx.readTextFile(path.join(l3Dir, "adapter-bindings.json"))).toBeNull();
    const result = await rsiUp({ ...opts, confirmedDiscovery: panel.discovery!.revision }, fx);
    expect(result.connected_sources).toEqual(["codex-local", "claude_code-local"]);
    expect(result.unavailable_sources).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.driver).toBe("codex");
    expect(result.source_id).toBe("codex-local");

    const bindingsRaw = await fx.readTextFile(path.join(l3Dir, "adapter-bindings.json"));
    expect(bindingsRaw).not.toBeNull();
    const bindings = JSON.parse(bindingsRaw!) as { bindings: Array<Record<string, unknown>> };
    expect(bindings.bindings).toHaveLength(2);
    const claude = bindings.bindings.find(item => item.driver === "claude_code");
    expect(claude).toMatchObject({
      source_id: "claude_code-local",
      driver: "claude_code",
      project_id: "default_project",
      connection_modes: ["pull"],
      control_token: "claude-control-secret",
    });
    expect(claude?.project_root).toBeUndefined();
    expect(new Set(upsertedSources.map((s) => s.source_id))).toEqual(
      new Set(["codex-local", "claude_code-local"]),
    );
    const original = fx.fetch;
    fx.fetch = async (input, init) => new Headers(init?.headers).get("authorization") === "Bearer claude-control-secret"
      ? Response.json({ protocol_version: "v1", source_id: "mismatched" }) : original(input, init);
    const partial = await rsiUp({ ...opts, confirmedDiscovery: panel.discovery!.revision }, fx);
    expect(partial.connected_sources).toEqual(["codex-local"]);
    expect(partial.unavailable_sources).toEqual(["claude_code-local"]);
  });
});

describe("resolveRsiBinary explicit overrides", () => {
  it("uses serverBin and adapterBin passed via rsiUp options", async () => {
    const root = tempDir("rsi-bin-override-");
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    let l3Healthy = false;
    let l2Healthy = false;
    const inner = baseEffects(root, {});
    const spawns: { command: string; args: string[] }[] = [];
    const fx: RsiStackEffects = {
      ...inner,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/healthz") && (init?.method ?? "GET") === "GET") {
          const port = Number(new URL(url).port);
          if (port === 21373) {
            return new Response(
              JSON.stringify({ ok: true, service: "rsi-server", protocol_version: "v1" }),
              { status: l3Healthy ? 200 : 503, headers: { "content-type": "application/json" } },
            );
          }
          if (port === 21374) {
            return new Response(
              JSON.stringify({
                ok: true,
                service: "rsi-adapter",
                harness_type: "codex",
                protocol_version: "v1",
              }),
              { status: l2Healthy ? 200 : 503, headers: { "content-type": "application/json" } },
            );
          }
        }
        return inner.fetch(input, init);
      },
      spawnDetached: async (req) => {
        spawns.push(req);
        if (req.args.includes(l3Dir)) l3Healthy = true;
        if (req.args.includes(l2Dir)) l2Healthy = true;
        return { ok: true };
      },
    };
    await rsiUp(
      {
        driver: "codex",
        l3Port: 21373,
        l2Port: 21374,
        l3DataDir: l3Dir,
        l2StateDir: l2Dir,
        handoffFile: path.join(l3Dir, "handoff.json"),
        installHooks: false,
        serverBin: "/bundled/rsi-server-bin.js",
        adapterBin: "/bundled/rsi-adapter-bin.js",
      },
      fx,
    );
    fs.rmSync(root, { recursive: true, force: true });
    expect(spawns.length).toBe(2);
    expect(spawns[0]).toMatchObject({
      command: process.execPath,
      args: expect.arrayContaining(["/bundled/rsi-server-bin.js", "serve"]),
    });
    expect(spawns[1]).toMatchObject({
      command: process.execPath,
      args: expect.arrayContaining(["/bundled/rsi-adapter-bin.js", "serve"]),
    });
  });
});

describe("writeOwnerOnlyAtomic", () => {
  it("writes a file that passes assertOwnerOnly", () => {
    const dir = tempDir("rsi-owner-only-");
    const file = path.join(dir, "secret.json");
    writeOwnerOnlyAtomic(file, "{\"token\":\"x\"}\n");
    expect(() => assertOwnerOnly(file)).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("registerRsiStackCommands", () => {
  it("parses --no-install-hooks for rsi up", async () => {
    const rsiStack = await import("../src/stack.js");
    const spy = vi.spyOn(rsiStack, "rsiUp").mockResolvedValue({
      ok: true,
      l3_url: "http://127.0.0.1:7373",
      l2_url: "http://127.0.0.1:7374",
      project_id: "default_project",
      source_id: "codex-local",
      agent_id: null,
      driver: "codex",
      handoff_file: "/tmp/handoff.json",
      l3: { status: "already_running", healthy: true },
      l2: { status: "already_running", healthy: true },
    });
    const rsi = new Command("uep-rsi");
    registerRsiStackCommands(rsi);
    await rsi.parseAsync(["up", "--no-install-hooks", "--json"], { from: "user" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ installHooks: false } satisfies Partial<RsiUpOptions>),
      rsiStack.realEffects,
    );
    spy.mockRestore();
  });
});

describe("rsiStatus", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("penguin-rsi-status-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not fetch sessions or skill health for a panel status request", async () => {
    const { opts, inner } = handoffFixture(root);
    const request = vi.fn(inner.fetch);
    const result = await rsiStatus({ ...opts, panelOnly: true }, { ...inner, fetch: request });
    expect(result.handoff.valid).toBe(true);
    expect(request.mock.calls.some(([url]) => /\/sessions|\/sources\//.test(String(url)))).toBe(false);
  });

  it.each(["missing", "dead", "replayed"])("withholds project credentials for %s ownership evidence", async kind => {
    const { opts, inner } = handoffFixture(root);
    const instance = "189cc67f-7266-4602-89a2-8c39c8961dca";
    if (kind !== "missing") {
      await inner.writeFileAtomic(path.join(opts.l3DataDir, "server.lock"),
        JSON.stringify({ pid: 42, host: "127.0.0.1", port: 7373 }));
      await inner.writeFileAtomic(path.join(opts.l2StateDir, "adapter.lock"), "43\n42\n");
    }
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) => {
      const body = healthzBodyForUrl(String(input))!;
      const challenge = new Headers(init?.headers).get("x-uep-nonce") ?? "";
      const nonce = kind === "replayed" ? "0".repeat(32) : challenge;
      return Response.json({ ...body, project_instance: projectServiceProof(instance,
        body.service as "rsi-server" | "rsi-adapter", nonce) });
    });
    const status = await rsiStatus(opts, { ...inner, fetch, isPidAlive: () => kind === "replayed",
      env: { RSI_LOCAL_PROJECT_INSTANCE: instance, RSI_LOCAL_PROJECT_ID: "default_project" } });
    expect(status.l3.healthy || status.l2.healthy || status.handoff.valid).toBe(false);
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).toMatch(/\/healthz$/);
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(new Headers(init?.headers).get("x-uep-nonce")).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("reports health and session count when handoff is valid", async () => {
    const { opts, inner } = handoffFixture(root);
    const status = await rsiStatus(opts, inner);
    expect(status.l3.healthy).toBe(true);
    expect(status.l2.healthy).toBe(true);
    expect(status.handoff.valid).toBe(true);
    expect(status.active_skills).toBe(1);
    expect(status.session_count).toBe(3);
    expect(status.l3).not.toHaveProperty("version");
    expect(status.l2).not.toHaveProperty("version");
  });

  it.each([[null, "default_agent"], ["default_agent", undefined]] as const)(
    "recognizes the adapter's default agent for status, up, and down (saved %s, requested %s)", async (saved, requested) => {
      const { opts, inner } = handoffFixture(root, JSON.stringify({ ...JSON.parse(savedHandoff), agent_id: saved }));
      await inner.writeFileAtomic(path.join(opts.l2StateDir, "local-credentials.json"), JSON.stringify({
        version: 1, source_id: "codex-local", driver: "codex", project_id: "default_project", agent_id: saved,
        l2_url: "http://127.0.0.1:7374", l3_url: "http://127.0.0.1:7373",
        ingest_token: "ingest-secret", control_token: "control-secret",
      }));
      const query = { ...opts, agentId: requested };
      const fetch = vi.fn(inner.fetch);
      const fx = { ...inner, fetch };
      const status = await rsiStatus(query, fx);
      expect(status.l2.healthy).toBe(true);
      expect(status.handoff.valid).toBe(true);
      expect((await rsiStatus({ ...opts, agentId: "other" }, fx)).l2.healthy).toBe(false);
      expect((await rsiUp(query, fx)).ok).toBe(true);
      expect((await rsiDown(query, fx)).ok).toBe(false);
    },
  );

  it("reads the running builds from the existing probes without trusting malformed versions", async () => {
    const { opts, inner } = handoffFixture(root);
    const fetch = vi.fn<typeof inner.fetch>(async (url, init) => {
      const response = await inner.fetch(url, init);
      if (String(url).endsWith("/healthz")) {
        response.headers.set("X-UEP-Service-Version", String(url).includes(":7373/") ? "0.4.2" : "0.4.1");
      }
      return response;
    });
    const status = await rsiStatus(opts, { ...inner, fetch });
    expect(status.l3.version).toBe("0.4.2");
    expect(status.l2.version).toBe("0.4.1");
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/healthz"))).toHaveLength(2);
    const invalid = await rsiStatus(opts, { ...inner, fetch: async (input, init) => {
      const response = await inner.fetch(input, init);
      response.headers.set("X-UEP-Service-Version", "unexpected response");
      return response;
    } });
    expect(invalid.l3).not.toHaveProperty("version");
    expect(invalid.l2).not.toHaveProperty("version");
  });

  it.each([
    { service: "other-app", protocol_version: "v1" },
    { service: "rsi-server", protocol_version: "v2" },
  ])("does not send Console credentials to $service $protocol_version", async (health) => {
    const { opts, inner } = handoffFixture(root);
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) =>
      String(input).endsWith(":7373/healthz") ? Response.json({ ok: true, ...health }) : inner.fetch(input, init),
    );
    const status = await rsiStatus(opts, { ...inner, fetch });
    expect(status.l3.healthy).toBe(false);
    expect(status.handoff).toEqual({ present: true, valid: false });
    const requests = fetch.mock.calls.filter(([url]) => String(url).includes(":7373/"));
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]?.[1]?.headers).has("authorization")).toBe(false);
  });

  it("skips both direct and server-mediated probes of an unrelated L2 listener", async () => {
    const { opts, inner } = handoffFixture(root);
    const fetch = vi.fn<typeof inner.fetch>(async (input, init) =>
      String(input).endsWith(":7374/healthz")
        ? Response.json({ ok: true, service: "other-app", protocol_version: "v1" })
        : inner.fetch(input, init),
    );
    const status = await rsiStatus(opts, { ...inner, fetch });
    expect(status.l2.healthy).toBe(false);
    expect(status.handoff.valid).toBe(true);
    expect(status.session_count).toBe(3);
    expect(fetch.mock.calls.some(([url]) => /\/(info|health)$/.test(String(url)))).toBe(false);
  });

  it("withholds credentials when a live server lock points to another port", async () => {
    const { opts, inner } = handoffFixture(root);
    await inner.writeFileAtomic(path.join(opts.l3DataDir, "server.lock"),
      JSON.stringify({ pid: 42, host: "127.0.0.1", port: 7245 }));
    const fetch = vi.fn(inner.fetch);
    const status = await rsiStatus(opts, { ...inner, fetch, isPidAlive: (pid) => pid === 42 });
    expect(status.handoff.valid).toBe(false);
    expect(status.l3.healthy).toBe(false);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/console/"))).toBe(false);
  });

  it("does not report a dead lock PID as the running pid", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const fx = baseEffects(root, {
      files: {
        [path.join(l3Dir, "server.lock")]: JSON.stringify({
          pid: 999,
          port: 7373,
          host: "127.0.0.1",
          startedAt: "",
        }),
        [path.join(l2Dir, "adapter.lock")]: "1001\n",
      },
      isPidAlive: () => false,
    });
    const status = await rsiStatus(
      { l3DataDir: l3Dir, l2StateDir: l2Dir, handoffFile: path.join(l3Dir, "h.json") },
      fx,
    );
    expect(status.l3.pid).toBeNull();
    expect(status.l2.pid).toBeNull();
    expect(status.l3.healthy).toBe(true);
  });
});

describe("rsiDown", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("penguin-rsi-down-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is idempotent when nothing is running", async () => {
    const fx = baseEffects(root, {
      isPidAlive: () => false,
      fetchImpl: async (input) => {
        if (String(input).endsWith("/healthz")) {
          return new Response("down", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(
      await rsiDown({ l3DataDir: path.join(root, "l3"), l2StateDir: path.join(root, "l2") }, fx),
    ).toEqual({
      ok: true,
      l2_stopped: true,
      l3_stopped: true,
    });
  });

  it("never stops a live adapter with only legacy credentials on an idle port", async () => {
    const l2StateDir = path.join(root, "l2");
    const killPid = vi.fn();
    const fx = baseEffects(root, {
      files: { [path.join(l2StateDir, "adapter.lock")]: "84\n" },
      isPidAlive: (pid) => pid === 84,
      fetchImpl: async () => new Response(null, { status: 503 }),
      killPid,
    });
    expect((await rsiDown({ l2StateDir }, fx)).ok).toBe(false);
    expect(killPid).not.toHaveBeenCalled();
  });

  it("signals live pids from lock files", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    await fs.promises.mkdir(l3Dir, { recursive: true });
    await fs.promises.mkdir(l2Dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(l3Dir, "server.lock"),
      JSON.stringify({ pid: 42, port: 7373, host: "127.0.0.1", startedAt: "" }),
    );
    await fs.promises.writeFile(path.join(l2Dir, "adapter.lock"), "84\n");
    const killed: unknown[] = [];
    let alive = new Set([42, 84]);
    const fx = baseEffects(root, {
      files: {
        [path.join(l2Dir, "local-credentials.json")]: JSON.stringify({
          version: 1, driver: "codex", source_id: "codex-local", project_id: "default_project",
          agent_id: null, l2_url: "http://127.0.0.1:7374", l3_url: "http://127.0.0.1:7373",
          ingest_token: "ingest-secret", control_token: "control-secret",
        }),
      },
      killPid: (pid, signal) => {
        killed.push([pid, signal]);
        if (pid < 0) alive.delete(-pid);
        else alive.delete(pid);
      },
      isPidAlive: (pid) => alive.has(pid),
      fetchImpl: async (input) => {
        if (String(input).endsWith("/healthz")) {
          return new Response("down", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const result = await rsiDown({ l3DataDir: l3Dir, l2StateDir: l2Dir }, fx);
    expect(result.ok).toBe(true);
    expect(killed.length).toBe(2);
  });

  it("returns ok false when L3 stays healthy without a lock file", async () => {
    const l3Dir = path.join(root, "l3");
    const l2Dir = path.join(root, "l2");
    const fx = baseEffects(root, { isPidAlive: () => false });
    const result = await rsiDown({ l3DataDir: l3Dir, l2StateDir: l2Dir }, fx);
    expect(result.ok).toBe(false);
    expect(result.l3_stopped).toBe(false);
    expect(result.detail).toContain("rsi-server still healthy");
  });

  it("signals the process group on posix", async () => {
    const l3Dir = path.join(root, "l3");
    const killed: unknown[] = [];
    let l3Alive = true;
    const fx = baseEffects(root, {
      platform: "linux",
      files: {
        [path.join(l3Dir, "server.lock")]: JSON.stringify({
          pid: 55,
          port: 7373,
          host: "127.0.0.1",
          startedAt: "",
        }),
      },
      isPidAlive: (pid) => pid === 55 && l3Alive,
      killPid: (pid, signal) => {
        killed.push([pid, signal]);
        if (pid === 55 || pid === -55) l3Alive = false;
      },
      fetchImpl: async (input) => {
        if (String(input).endsWith("/healthz")) {
          return new Response("gone", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    await rsiDown({ l3DataDir: l3Dir, l2StateDir: path.join(root, "l2") }, fx);
    expect(killed).toContainEqual([-55, "SIGTERM"]);
  });
});

const builtServer = resolveRsiBinary("server");
const builtAdapter = resolveRsiBinary("adapter");
const hasBuiltBins =
  builtServer.prefixArgs.length === 1 &&
  builtAdapter.prefixArgs.length === 1 &&
  fs.existsSync(builtServer.prefixArgs[0]!) &&
  fs.existsSync(builtAdapter.prefixArgs[0]!);

describe.skipIf(!hasBuiltBins)("rsiUp / rsiStatus / rsiDown real-process roundtrip", () => {
  it("opens L3 without L2 and connects only the five globals and four project sources reviewed", async () => {
    const home = tempDir("rsi-managed-confirm-");
    const cwd = path.join(home, "demo");
    const settings = {
      CODEX_HOME: path.join(home, "codex"),
      CLAUDE_CONFIG_DIR: path.join(home, "claude"),
      OPENCODE_CONFIG_DIR: path.join(home, "oc"),
      PI_CODING_AGENT_DIR: path.join(home, "pi"),
      PENGUIN_HOME: path.join(home, "penguin"),
    };
    for (const dir of [...Object.values(settings), path.join(cwd, ".git")]) fs.mkdirSync(dir, { recursive: true });
    const fx: RsiStackEffects = {
      ...realEffects, homedir: () => home, fetch: vi.fn(realEffects.fetch),
      env: { HOME: home, PATH: process.env.PATH, ...settings, OPENCODE_DB: ":memory:",
        RSI_ADAPTER_BINDINGS: "must not be loaded", RSI_ADAPTER_BACKGROUND_CAPTURE: "true" },
    };
    const opts = { managed: true, cwd, installHooks: true, l3DataDir: path.join(home, "l3"),
      l3Port: await freePort(), l2Port: await freePort() };
    const registry = path.join(opts.l3DataDir, "adapter-bindings.json");
    try {
      const review = await rsiUp(opts, fx);
      expect(review.ok, review.detail).toBe(true);
      expect(review.discovery?.sources).toHaveLength(9);
      expect(review.l2.status).toBe("not_started");
      expect(fs.existsSync(registry)).toBe(false);
      expect(fs.existsSync(path.join(home, ".penguin", "rsi-adapter"))).toBe(false);
      const connected = await rsiUp({ ...opts, confirmedDiscovery: review.discovery!.revision }, fx);
      expect(connected.ok, connected.detail).toBe(true);
      expect(connected.connected_sources).toEqual(review.discovery!.sources.map(item => item.source_id));
      expect(connected.unavailable_sources).toEqual([]);
      expect(connected.bound_sources).toHaveLength(4);
      expect(connected.hooks?.status).toBe("skipped");
      expect(fs.existsSync(path.join(settings.CODEX_HOME, "hooks.json"))).toBe(false);
      expect(vi.mocked(fx.fetch).mock.calls.some(([url]) => /\/(sessions|hooks|skills|traces|health)(?:\?|$)/.test(String(url)))).toBe(false);
      const bindings = JSON.parse(fs.readFileSync(registry, "utf8")).bindings;
      expect(bindings).toHaveLength(9);
      for (const binding of bindings) {
        if (binding.driver === "pi") expect(binding.pi_agent_dir).toBe(fs.realpathSync.native(settings.PI_CODING_AGENT_DIR));
        if (binding.driver === "opencode") expect(binding.opencode_db_path).toBe(":memory:");
      }
    } finally {
      const down = await rsiDown(opts, fx);
      expect(down.ok, down.detail).toBe(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("runs only a selected project, reuses its process across project drivers and shuts down the verified primary", async () => {
    const dir = tempDir("rsi-managed-project-");
    const cwd = path.join(dir, "demo");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(cwd, ".git"));
    const fx: RsiStackEffects = { ...realEffects, homedir: () => dir, env: { HOME: dir, PATH: process.env.PATH } };
    const opts = { l3DataDir: path.join(dir, "l3"), l3Port: await freePort(), l2Port: await freePort() };
    Object.assign(fx.env, {
      RSI_SERVER_HOME: opts.l3DataDir, RSI_SERVER_PORT: String(opts.l3Port), RSI_ADAPTER_PORT: String(opts.l2Port),
    });
    const registry = () => JSON.parse(fs.readFileSync(path.join(opts.l3DataDir, "adapter-bindings.json"), "utf8")).bindings;
    try {
      const first = await rsiUp({ ...opts, cwd, projectDriver: "pi" }, fx);
      expect(first.ok, first.detail).toBe(true);
      expect(first.connected_sources).toEqual(first.bound_sources);
      expect(first.bound_sources).toEqual([expect.stringMatching(/^pi:demo:/)]);
      expect(registry()).toHaveLength(1);
      const panel = await rsiUp({ ...opts, managed: true, driver: "codex", panelOnly: true }, fx);
      expect(panel.ok, panel.detail).toBe(true);
      expect(panel.source_id).toBe(first.source_id);
      expect(panel.discovery?.sources.every(item => item.driver === "codex")).toBe(true);
      expect(registry()).toHaveLength(1);
      const second = await rsiUp({ ...opts, cwd, projectDriver: "pi" }, fx);
      expect(second.ok, second.detail).toBe(true);
      expect(second.bound_sources).toEqual(first.bound_sources);
      expect(second.l2.status).toBe("already_running");
      const catalog = (driver: "pi" | "opencode") => runProjectCommand({ action: "catalog", driver, cwd }, fx);
      expect(await catalog("pi")).toMatchObject({ sessions: [] });
      expect(await catalog("pi")).toMatchObject({ sessions: [] });
      const switched = await rsiUp({ ...opts, cwd, projectDriver: "opencode" }, fx);
      expect(switched.ok, switched.detail).toBe(true);
      expect(switched.l2.status).toBe("already_running");
      expect(switched.connected_sources).toEqual([expect.stringMatching(/^opencode:demo:/)]);
      expect(await catalog("opencode")).toMatchObject({ sessions: [] });
      expect(registry().map((item: { source_id: string }) => item.source_id))
        .toEqual([...first.bound_sources!, ...switched.bound_sources!]);
      expect((await rsiStatus(opts, fx)).l2.healthy).toBe(true);
      const stopped = await rsiDown(opts, fx);
      expect(stopped.ok, stopped.detail).toBe(true);
      // A fresh process can use a different primary without remounting every
      // historical entry, including project bindings of the same driver.
      const opencodeConfigDir = path.join(dir, "opencode");
      fs.mkdirSync(opencodeConfigDir);
      const launch: RsiUpOptions = { ...opts, managed: true, driver: "opencode", opencodeConfigDir };
      const cold = await rsiUp({ ...launch, confirmedDiscovery: discoverLocalSources(launch, fx).revision }, fx);
      expect(cold.ok, cold.detail).toBe(true);
      expect(cold.connected_sources).toEqual(["opencode-local"]);
      expect(registry()).toHaveLength(3);
      const active = path.join(dir, ".penguin", "rsi-adapter", "opencode-local", "managed-bindings.json");
      expect(JSON.parse(fs.readFileSync(active, "utf8")).bindings).toEqual([expect.objectContaining({ source_id: "opencode-local" })]);
    } finally {
      const down = await rsiDown(opts, fx);
      expect(down.ok, down.detail).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("starts real L3 + L2 processes, writes valid handoff, reports installed Codex skills, is idempotent, and stops cleanly", async () => {
    const dir = tempDir("penguin-rsi-real-");
    const l3DataDir = path.join(dir, "l3");
    const l2StateDir = path.join(dir, "l2");
    const codexHome = path.join(dir, "codex-home");
    const handoffFile = path.join(l3DataDir, "workbench-handoff.json");
    const skillDir = path.join(codexHome, "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n",
      "utf8",
    );

    const l3Port = await freePort();
    const l2Port = await freePort();
    const opts = {
      driver: "codex" as const,
      projectId: "default_project",
      sourceId: "codex-real-test",
      l3Port,
      l2Port,
      l3DataDir,
      l2StateDir,
      codexHome,
      handoffFile,
      installHooks: true,
    };

    try {
      const first = await rsiUp(opts, realEffects);
      expect(first.ok).toBe(true);
      expect(["started", "already_running"]).toContain(first.l3.status);
      expect(["started", "already_running"]).toContain(first.l2.status);
      expect(first.hooks?.status).toBe("installed");
      expect(first.active_skills).toBe(1);
      expect(fs.existsSync(handoffFile)).toBe(true);
      expect(fs.existsSync(path.join(codexHome, "hooks.json"))).toBe(true);

      const handoff = JSON.parse(fs.readFileSync(handoffFile, "utf8")) as {
        l3_url: string;
        console_token: string;
      };
      expect(handoff.l3_url).toBe(`http://127.0.0.1:${l3Port}`);
      expect(handoff.console_token).toMatch(/^rsi_con_/);

      const original = fs.readFileSync(handoffFile, "utf8");
      for (const change of [
        { sourceId: "other" },
        { projectId: "other" },
        { agentId: "other" },
        { l3Port: await freePort() },
        { l2Port: await freePort() },
        { codexHome: path.join(dir, "other-home") },
      ]) {
        const conflict = await rsiUp({ ...opts, ...change }, realEffects);
        expect(conflict.ok).toBe(false);
        expect(fs.readFileSync(handoffFile, "utf8")).toBe(original);
        const status = await rsiStatus({ ...opts, ...change }, realEffects);
        expect(status.l2.healthy).toBe(false);
        expect((await rsiDown({ ...opts, ...change }, realEffects)).ok).toBe(false);
        if (!("l2Port" in change || "codexHome" in change)) expect(status.handoff.valid).toBe(false);
      }

      // Idempotent second run reuses both running processes and existing console token.
      const second = await rsiUp(opts, realEffects);
      expect(second.ok).toBe(true);
      expect(second.l3.status).toBe("already_running");
      expect(second.l2.status).toBe("already_running");
      const handoffAfter = JSON.parse(fs.readFileSync(handoffFile, "utf8")) as {
        console_token: string;
      };
      expect(handoffAfter.console_token).toBe(handoff.console_token);

      const status = await rsiStatus(opts, realEffects);
      expect(status.l3.healthy).toBe(true);
      expect(status.l2.healthy).toBe(true);
      expect(status.l3.version).toBe(pkg.version);
      expect(status.l2.version).toBe(pkg.version);
      expect(status.handoff.valid).toBe(true);
      expect(status.active_skills).toBe(1);

      // Verify L3 registered the adapter's real capabilities (not all-false defaults)
      // and that hooks.json uses valid PowerShell syntax on Windows.
      const hooksDoc = JSON.parse(
        fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8"),
      ) as { hooks: { Stop: Array<{ hooks: Array<{ commandWindows: string }> }> } };
      expect(hooksDoc.hooks.Stop[0]!.hooks[0]!.commandWindows.startsWith("& ")).toBe(true);

      const sourcesRes = await fetch(`http://127.0.0.1:${l3Port}/console/v1/sources`, {
        headers: { Authorization: `Bearer ${handoff.console_token}` },
      });
      expect(sourcesRes.ok).toBe(true);
      const sourcesBody = (await sourcesRes.json()) as {
        sources: Array<{
          source_id: string;
          capabilities: {
            traces: { list: boolean; pull: boolean; push: boolean };
            skills: { pull: boolean; push: boolean; writable: boolean };
            hooks: { install: boolean };
          };
        }>;
      };
      const registered = sourcesBody.sources.find((s) => s.source_id === "codex-real-test");
      expect(registered?.capabilities.traces).toMatchObject({
        list: true,
        pull: true,
        push: true,
      });
      expect(registered?.capabilities.skills).toMatchObject({
        pull: true,
        push: true,
        writable: true,
      });
      expect(registered?.capabilities.hooks.install).toBe(true);
    } finally {
      const stopped = await rsiDown(opts, realEffects);
      expect(stopped.ok).toBe(true);
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }, 90_000);
});
