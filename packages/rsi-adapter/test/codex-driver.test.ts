/**
 * The Codex driver.
 *
 * - Capabilities are what the wiring performs: traces always, hooks only when a manager was
 *   given, eval only with a probed backend.
 * - `traces.list` discovers the session from `sessions/YYYY/MM/DD`, and `traces.pull` reads it,
 *   normalizes it, captures a revision and returns the snapshot; a second pull is unchanged.
 * - An unknown session is `session_not_found`; the Skills root is `<codexHome>/skills`.
 */
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { createHarnessDriver } from "../src/drivers/registry.js";
import { createCodexStack } from "../src/drivers/codex/setup.js";
import { createCodexHooks } from "../src/drivers/codex/hooks.js";
import { createEvalRunner } from "../src/drivers/codex/eval-runner.js";
import { createAdapterApp } from "../src/http/app.js";
import { controlCredential } from "../src/http/gate.js";
import { createSkillEngine } from "../src/skills/engine.js";

const dirs: string[] = [];
const dbs: AdapterDatabase[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A Windows handle may linger; the directory is disposable.
    }
  }
});

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function setup(options: { hooks?: boolean; evalRunner?: boolean } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rsi-codex-driver-"));
  dirs.push(root);
  const codexHome = path.join(root, "codex");
  const day = path.join(codexHome, "sessions", "2026", "12", "02");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    path.join(day, "rollout-s1.jsonl"),
    jsonLine({
      timestamp: "2026-12-02T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "sess-1",
        cwd: "/proj/a",
        timestamp: "2026-12-02T00:00:00.000Z",
        cli_version: "0.173.0",
      },
    }) +
      jsonLine({
        timestamp: "2026-12-02T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "hello" },
      }) +
      jsonLine({
        timestamp: "2026-12-02T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "hi" },
      }),
  );
  const config = resolveConfig({
    driver: "codex",
    codexHome,
    stateDir: path.join(root, "state"),
    sourceId: "src-codex",
  });
  const db = openAdapterDatabase(config.stateDir);
  dbs.push(db);
  const hooks = options.hooks
    ? createCodexHooks({
        db,
        sourceId: config.sourceId,
        stateDir: config.stateDir,
        codexHome,
        buildHandler: () => ({ command: "node shim", commandWindows: "node shim" }),
      })
    : undefined;
  const evalRunner = options.evalRunner
    ? createEvalRunner({
        db,
        sourceId: config.sourceId,
        stateDir: config.stateDir,
        backend: null,
      })
    : undefined;
  const driver = new CodexDriver({
    config,
    db,
    ...(hooks !== undefined ? { hooks } : {}),
    ...(evalRunner !== undefined ? { evalRunner } : {}),
    evalAvailable: false,
  });
  return { driver, config, db };
}

describe("codex driver", () => {
  it("discovers the bound CLI once and preserves explicit versions when discovery fails", () => {
    const { config, db } = setup();
    const start = (harnessVersion?: string) => createCodexStack({ ...config, harnessVersion }, db, {
      isolation: { docker: false, bubblewrap: false, backend: null },
    }).driver;
    const win = process.platform === "win32";
    const bin = path.join(config.codexHome, win ? "codex.cmd" : "codex");
    const script = win ? path.join(config.codexHome, "node_modules/@openai/codex/bin/codex.js") : bin;
    mkdirSync(path.dirname(script), { recursive: true });
    if (win) writeFileSync(bin, "@exit /b 1\r\n");
    writeFileSync(script, [
      "#!/usr/bin/env node",
      'if (process.argv.slice(2).join(" ") !== "--version") process.exit(1);',
      'if (process.env.CODEX_HOME !== ' + JSON.stringify(config.codexHome) + ') process.exit(1);',
      'console.log("codex-cli 0.180.0");',
    ].join("\n"), { mode: 0o700 });
    vi.stubEnv("CODEX_BIN", bin);
    const driver = start();
    expect(driver.harnessVersion).toBe("0.180.0");
    expect(start("0.179.0").harnessVersion).toBe("0.179.0");
    const project = createHarnessDriver("codex", { config:{ ...config, projectRoot:config.codexHome }, db });
    expect(project.driver.harnessVersion).toBe("0.180.0");
    writeFileSync(script, '#!/usr/bin/env node\nconsole.log("other-cli 0.180.0");');
    expect(driver.harnessVersion).toBe("0.180.0");
    expect(start().harnessVersion).toBeUndefined();
    vi.stubEnv("CODEX_BIN", bin + ".missing");
    expect(start().harnessVersion).toBeUndefined();
  });

  it("reports only explicit Student defaults of this binding to authenticated discovery", async () => {
    const { driver, config, db } = setup();
    const { sourceId, stateDir } = config;
    const app = createAdapterApp({
      driver,
      db,
      sourceId,
      engine: createSkillEngine({ db, stateDir, sourceId, harnessType: "codex" }),
      connectionModes: ["pull"],
      accessLevel: "white_box",
      defaultVisibility: FULL_VISIBILITY,
      tokens: [controlCredential("token-read", ["control:read"])],
    });
    const info = async () => {
      const res = await app.request("/v1/info", { headers: { authorization: "Bearer token-read" } });
      expect(res.status).toBe(200);
      return res.json();
    };
    const initial = await info() as { harness_version?: string };
    expect(initial).not.toHaveProperty("extensions.student_runtime");
    if (initial.harness_version !== undefined) {
      expect(initial.harness_version).toMatch(/^\d+\.\d+\.\d+/);
    }
    const file = path.join(config.codexHome, "config.toml");
    writeFileSync(file, [
      'model = "deepseek-flash" # local default',
      "model_provider = 'penguin-go'",
      'model_reasoning_effort = "medium"',
      'api_key = "private-marker"',
      "[profiles.other]",
      'model = "different-model"',
    ].join("\r\n"));
    expect((await app.request("/v1/info")).status).toBe(401);
    const updated = await info();
    expect(updated).toHaveProperty("extensions.student_runtime", {
      model_id: "deepseek-flash", provider: "penguin-go", thinking: "medium",
    });
    expect(JSON.stringify(updated)).not.toMatch(/private-marker|different-model/);
    writeFileSync(file, 'model = "another-model"');
    expect(await info()).toHaveProperty("extensions.student_runtime", { model_id: "another-model" });
    const cell = new CodexDriver({
      db,
      config: { ...config, harnessVersion: "0.180.0" },
      codexCell: { version: "0.180.0", model: "cell-model" },
      evalAvailable: false,
    });
    expect(cell.harnessVersion).toBe("0.180.0");
    expect(await cell.studentRuntime()).toEqual({ model_id: "another-model" });
  });

  it("leaves ambiguous, indirect or placeholder Student configuration unresolved", async () => {
    const { driver, config } = setup();
    const file = path.join(config.codexHome, "config.toml");
    for (const text of [
      'model = "external"',
      'model = "sk-private"',
      'model = "one"\nmodel = "two"',
      'model = "one"\nprofile = "other"',
      '[profiles.other]\nmodel = "other"',
      'note = """\nmodel = "comment"\n"""',
      'model = "one"\nmodel_reasoning_effort = "$ENV"',
      'model = "one"\n#' + "a".repeat(64 * 1024),
    ]) {
      writeFileSync(file, text);
      expect(await driver.studentRuntime()).toBeUndefined();
    }
    writeFileSync(file, 'model = "one"');
    linkSync(file, path.join(config.codexHome, "other.toml"));
    expect(await driver.studentRuntime()).toBeUndefined();
  });

  it("reports only the capabilities it wires", () => {
    const plain = setup().driver.capabilities();
    expect(plain.traces).toEqual({ list: true, pull: true, push: true, source_replay: true });
    expect(plain.hooks).toEqual({ install: false, events: [] });
    expect(plain.eval.run).toBe(false);

    const wired = setup({ hooks: true, evalRunner: true }).driver.capabilities();
    expect(wired.hooks).toEqual({ install: true, events: ["Stop", "SessionEnd"] });
    // The runner exists but no isolation backend was probed.
    expect(wired.eval.run).toBe(false);
  });

  it.each([true, false])("advertises mixed Codex preview only without background capture (capture=%s)", async (backgroundCapture) => {
    const { config, db } = setup();
    const { sourceId, stateDir, projectId, connectionModes } = config;
    const driver = new CodexDriver({ db, config: { ...config, backgroundCapture }, evalAvailable: false });
    const app = createAdapterApp({
      driver, db, sourceId, projectId, connectionModes,
      engine: createSkillEngine({ db, stateDir, sourceId, harnessType: "codex" }),
      accessLevel: "white_box", defaultVisibility: FULL_VISIBILITY,
      tokens: [controlCredential("token-read", ["control:read"])],
    });
    const get = async (route: string) =>
      (await app.request(route, { headers: { authorization: "Bearer token-read" } })).json();
    const info = await get("/v1/info");
    expect(info).toMatchObject({ connection_modes: ["push", "pull"], extensions: { binding: { project_id: projectId } } });
    if (backgroundCapture) {
      expect(info).not.toHaveProperty("extensions.workbench_preview");
      return;
    }
    expect(info).toHaveProperty("extensions.workbench_preview", true);
    expect((await app.request("/v1/traces")).status).toBe(401);
    const list = await get("/v1/traces");
    expect(list).toMatchObject({ sessions: [{ source_id: sourceId, session_id: "sess-1" }] });
    expect(JSON.stringify(list)).not.toContain("hello");
    expect(await get("/v1/traces/sess-1?preview=1")).toHaveProperty("snapshot.records");
    expect(db.queue.getSession(sourceId, "sess-1")).toBeNull();
  });

  it("does not list linked transcripts or follow a sessions directory into another Codex home", async () => {
    const { driver, config } = setup();
    const sessions = path.join(config.codexHome, "sessions");
    const other = path.join(setup().config.codexHome, "sessions");
    linkSync(path.join(sessions, "2026/12/02/rollout-s1.jsonl"), path.join(config.codexHome, "copy"));
    expect((await driver.listTraces({})).sessions).toEqual([]);
    renameSync(sessions, sessions + "-saved");
    symlinkSync(other, sessions, "junction");
    expect((await driver.listTraces({})).sessions).toEqual([]);
  });

  it("lists and pulls a session from its rollout", async () => {
    const { driver } = setup();
    const listed = await driver.listTraces({});
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).toMatchObject({
      session_id: "sess-1",
      source_id: "src-codex",
      harness_type: "codex",
      workspace: "/proj/a",
    });

    const first = await driver.pullTrace({ session_id: "sess-1" }, () => 1);
    expect(first.snapshot.session_id).toBe("sess-1");
    expect(first.snapshot.harness_type).toBe("codex");
    expect(first.snapshot.records.length).toBeGreaterThan(0);
    expect(first.snapshot.revision).toBe(1);
    expect(first.snapshot.content_sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = await driver.pullTrace({ session_id: "sess-1" }, () => 1);
    expect(second.snapshot.revision).toBe(1);
    expect(second.snapshot.content_sha256).toBe(first.snapshot.content_sha256);
  });

  it("refuses an unknown session", async () => {
    const { driver } = setup();
    await expect(driver.pullTrace({ session_id: "nope" }, () => 1)).rejects.toMatchObject({
      code: "session_not_found",
      status: 404,
    });
  });

  it("rechecks persisted evidence under a new visibility policy without touching the rollout", async () => {
    const { driver, config, db } = setup();
    writeFileSync(path.join(config.codexHome, "session_index.jsonl"),
      jsonLine({ id: "sess-1", thread_name: "private title" }));
    const request = { session_id: "sess-1" };
    const original = (await driver.pullTrace(request, () => 1)).snapshot;
    expect(original.title).toBe("private title");
    expect(JSON.stringify(original)).toContain("hello");
    const visibility = { ...FULL_VISIBILITY, messages: "unavailable", raw_log: "unknown" } as const;
    const limited = new CodexDriver({ config: { ...config, visibility }, db, evalAvailable: false });
    const list = (await limited.listTraces({})).sessions[0]!;
    const hidden = (await limited.pullTrace(request, () => 1)).snapshot;
    expect(hidden.revision).toBeGreaterThan(original.revision);
    expect((await limited.pullTrace(request, () => 1)).snapshot).toEqual(hidden);
    for (const item of [list, hidden]) {
      expect(item).not.toHaveProperty("workspace");
      expect(item).not.toHaveProperty("title");
      expect(JSON.stringify(item)).not.toMatch(/private title|hello|\/proj\/a/);
    }
  });

  it("uses the same user events for project excerpts and previews and rechecks every workspace header", async () => {
    const { db, config } = setup();
    const workspace = realpathSync.native(path.dirname(config.codexHome));
    const d = new CodexDriver({ db, config: { ...config, projectRoot: workspace, managed: true }, evalAvailable: false });
    const file = path.join(config.codexHome, "sessions/2026/12/02/rollout-s1.jsonl");
    const rows = [
      { type: "session_meta", payload: { id: "sess-1", cwd: workspace } },
      { type: "event_msg", payload: {
        type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "only event token=hidden" }] },
      } },
      { type: "event_msg", payload: { type: "agent_message", message: "never a user excerpt" } },
    ];
    const query = { cwd: ".", range: "tree", session_id: "sess-1" };
    writeFileSync(file, rows.map(jsonLine).join(""));
    expect(await d.project!.excerpts(query)).toMatchObject([{ text: "only event token=[redacted]" }]);
    const preview = () => d.pullTrace({ session_id: "sess-1", preview: true }, () => 1);
    expect(JSON.stringify((await preview()).snapshot.records)).toContain("only event");
    writeFileSync(file, rows.map(jsonLine).join("") +
      jsonLine({ type: "session_meta", payload: { id: "sess-1", cwd: path.dirname(workspace) } }));
    await expect(d.project!.excerpts(query)).rejects.toMatchObject({ code: "session_not_found" });
    await expect(preview()).rejects.toMatchObject({ code: "session_not_found" });
    expect(db.queue.getSession(config.sourceId, "sess-1")).toBeNull();
  });

  it("refreshes a same-length edit after a large unchanged rollout prefix", async () => {
    const { driver, config } = setup();
    const file = path.join(config.codexHome, "sessions/2026/12/02/rollout-s1.jsonl");
    const save = (message: string) => writeFileSync(file,
      jsonLine({ type: "session_meta", payload: { id: "sess-1", cwd: "/proj/a", padding: "x".repeat(8192) } }) +
      jsonLine({ type: "event_msg", payload: { type: "user_message", message } }));
    const pull = async () => (await driver.pullTrace({ session_id: "sess-1" }, () => 1)).snapshot;
    save("before");
    utimesSync(file, 100, 100);
    const first = await pull();
    save("edited");
    utimesSync(file, 200, 200);
    const next = await pull();
    expect(next.revision).toBeGreaterThan(first.revision);
    expect(JSON.stringify(next.records)).toContain("edited");
    expect(JSON.stringify(next.records)).not.toContain("before");
  });

  it("resolves the Skills root under CODEX_HOME", async () => {
    const { driver, config } = setup();
    await expect(driver.resolveSkillsDir("codex", "skills")).resolves.toBe(
      path.join(config.codexHome, "skills"),
    );
  });

  it("forwards skill evidence through pullTrace visibility filtering", async () => {
    const { driver, config } = setup();
    const day = path.join(config.codexHome, "sessions", "2026", "12", "02");
    writeFileSync(
      path.join(day, "rollout-skill-ev.jsonl"),
      jsonLine({
        timestamp: "2026-12-02T00:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "sess-skill-ev",
          cwd: "/proj/skill",
          timestamp: "2026-12-02T00:00:00.000Z",
        },
      }) +
        jsonLine({
          timestamp: "2026-12-02T00:00:01.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Use $driver-skill please." },
        }),
    );
    const pulled = await driver.pullTrace({ session_id: "sess-skill-ev" }, () => 1);
    expect(pulled.snapshot.visibility.skill_usage).toBe("partial");
    expect(pulled.snapshot.active_skills).toEqual(["driver-skill"]);
    expect(pulled.snapshot.skill_evidence).toEqual([
      {
        name: "driver-skill",
        layer: "used",
        method: "explicit_invocation",
        confidence: "heuristic",
      },
    ]);
    expect(pulled.snapshot.gaps).toEqual(
      expect.arrayContaining([{ domain: "skill_usage", reason: "heuristic_only" }]),
    );
  });
});
