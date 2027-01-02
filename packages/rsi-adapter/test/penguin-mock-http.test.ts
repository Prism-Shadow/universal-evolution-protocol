/**
 * Penguin adapter over a temporary on-disk data root. The harness process is not mocked
 * and Docker is not required: list, pull, and skills pull read the files directly.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_SCOPES } from "../src/config.js";
import { startRsiAdapter } from "../src/server.js";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const PROJECT = "mock_project";
const AGENT = "mock_agent";
const SESSION = "ses-mock-hello";
const OTHER = "ses-mock-other";
const TOKEN = "mock-token";
const DATE = "2026-12-15";

describe("Penguin mock HTTP pull", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("returns the mock session, the known string, and the mock skill", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-penguin-http-"));
    dirs.push(root);
    const dataDir = path.join(root, "data");
    const stateDir = path.join(root, "state");
    const agentState = path.join(
      dataDir,
      "projects",
      PROJECT,
      "agents",
      AGENT,
      "agent_state",
    );
    const skillDir = path.join(agentState, "skills", "mock-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(agentState, "system_config.yaml"), "name: mock_agent\n");
    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: mock-skill\ndescription: mock skill\n---\n\nmock-skill-marker\n",
    );

    const web = new sqlite.DatabaseSync(path.join(dataDir, "web.db"));
    web.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_active_at TEXT
      );
      CREATE TABLE trace_files (
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        file_index INTEGER NOT NULL,
        date TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        PRIMARY KEY (project_id, agent_id, session_id, file_index)
      );
    `);
    web
      .prepare(
        `INSERT INTO sessions
           (session_id, project_id, agent_id, workspace, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(SESSION, PROJECT, AGENT, "/tmp/mock", "2026-12-15T01:00:00.000Z", "2026-12-15T02:00:00.000Z");
    web
      .prepare(
        `INSERT INTO sessions
           (session_id, project_id, agent_id, workspace, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(OTHER, PROJECT, AGENT, "/tmp/mock", "2026-12-15T00:00:00.000Z", "2026-12-15T00:30:00.000Z");
    const insertShard = web.prepare(
      `INSERT INTO trace_files
         (project_id, agent_id, session_id, file_index, date, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertShard.run(PROJECT, AGENT, SESSION, 0, DATE, 10);
    insertShard.run(PROJECT, AGENT, OTHER, 0, DATE, 10);
    web.close();

    const traceDir = path.join(dataDir, "projects", PROJECT, "agents", AGENT, "traces", DATE);
    await mkdir(traceDir, { recursive: true });
    const line = (text: string) =>
      `${JSON.stringify({
        timestamp: "2026-12-15T01:00:00.000Z",
        type: "model_msg",
        payload: { type: "text", role: "assistant", text },
      })}\n`;
    await writeFile(path.join(traceDir, `${SESSION}_000.jsonl`), line("mock-target-hello"));
    await writeFile(path.join(traceDir, `${OTHER}_000.jsonl`), line("other-session"));

    const started = await startRsiAdapter({
      driver: "penguin",
      host: "127.0.0.1",
      port: 0,
      stateDir,
      penguinDataDir: dataDir,
      projectId: PROJECT,
      agentId: AGENT,
      sourceId: "src-mock",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
      statusOverlay: false,
      isolation: { docker: false, bubblewrap: false, backend: null },
    });
    try {
      const headers = {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      };
      const info = await fetch(`${started.url}/v1/info`, { headers });
      expect(info.status).toBe(200);
      const infoBody = (await info.json()) as {
        harness_type: string;
        capabilities: { eval: { run: boolean }; hooks: { install: boolean } };
      };
      expect(infoBody.harness_type).toBe("penguin");
      expect(infoBody.capabilities.hooks.install).toBe(false);
      expect(infoBody.capabilities.eval.run).toBe(false);

      const listed = await fetch(`${started.url}/v1/traces?page=1&page_size=50`, { headers });
      expect(listed.status).toBe(200);
      const listBody = (await listed.json()) as { sessions: { session_id: string }[] };
      expect(listBody.sessions.map((item) => item.session_id)).toEqual([SESSION, OTHER]);

      const pulled = await fetch(`${started.url}/v1/traces/${encodeURIComponent(SESSION)}`, { headers });
      expect(pulled.status).toBe(200);
      const pullBody = (await pulled.json()) as {
        snapshot: { session_id: string; records: { payload?: { text?: string } }[] };
      };
      expect(pullBody.snapshot.session_id).toBe(SESSION);
      expect(pullBody.snapshot.records.map((record) => record.payload?.text)).toContain(
        "mock-target-hello",
      );

      const skills = await fetch(`${started.url}/v1/skills?names=mock-skill`, { headers });
      expect(skills.status).toBe(200);
      const skillsBody = (await skills.json()) as {
        skills: { name: string; files: { rel_path: string; content: string }[] }[];
      };
      expect(skillsBody.skills.map((skill) => skill.name)).toEqual(["mock-skill"]);
      expect(skillsBody.skills[0]?.files.find((file) => file.rel_path === "SKILL.md")?.content).toContain(
        "mock-skill-marker",
      );

      const empty = await fetch(`${started.url}/v1/skills?names=`, { headers });
      expect(await empty.json()).toMatchObject({ skills: [] });
      const evalRun = await fetch(`${started.url}/v1/evaluations`, {
        method: "POST",
        headers,
        body: JSON.stringify({ case_id: "case-1", prompt: "hi" }),
      });
      expect(evalRun.status).toBe(501);
      const evalBody = (await evalRun.json()) as { error: { code: string; message: string } };
      expect(evalBody.error.code).toBe("unsupported_capability");
      expect(evalBody.error.message).toBe("Remote evaluation is not supported.");
    } finally {
      await started.close();
    }
  });

  it("discovers a non-default Agent when standalone mode omits --agent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-penguin-unbound-"));
    dirs.push(root);
    const dataDir = path.join(root, "data");
    const stateDir = path.join(root, "state");
    const agentState = path.join(dataDir, "projects", PROJECT, "agents", AGENT, "agent_state");
    await mkdir(path.join(agentState, "skills", "mock-skill"), { recursive: true });
    await writeFile(path.join(agentState, "system_config.yaml"), "name: mock_agent\n");
    await writeFile(
      path.join(agentState, "skills", "mock-skill", "SKILL.md"),
      "---\nname: mock-skill\ndescription: mock skill\n---\n\nmock-skill-marker\n",
    );
    const web = new sqlite.DatabaseSync(path.join(dataDir, "web.db"));
    web.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        workspace TEXT NOT NULL, created_at TEXT NOT NULL, last_active_at TEXT
      );
      CREATE TABLE trace_files (
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
        file_index INTEGER NOT NULL, date TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        PRIMARY KEY (project_id, agent_id, session_id, file_index)
      );
    `);
    web.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run(
      SESSION, PROJECT, AGENT, "/tmp/work", "2026-12-15T01:00:00.000Z", "2026-12-15T01:00:00.000Z",
    );
    web.prepare("INSERT INTO trace_files VALUES (?, ?, ?, ?, ?, ?)").run(PROJECT, AGENT, SESSION, 0, DATE, 10);
    web.close();
    const traceDir = path.join(dataDir, "projects", PROJECT, "agents", AGENT, "traces", DATE);
    await mkdir(traceDir, { recursive: true });
    await writeFile(path.join(traceDir, `${SESSION}_000.jsonl`), `${JSON.stringify({
      timestamp: "2026-12-15T01:00:00.000Z", type: "model_msg",
      payload: { type: "text", role: "assistant", text: "unbound-hello" },
    })}\n`);
    const started = await startRsiAdapter({
      driver: "penguin", host: "127.0.0.1", port: 0, stateDir, penguinDataDir: dataDir,
      projectId: PROJECT, sourceId: "src-unbound",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
      statusOverlay: false, isolation: { docker: false, bubblewrap: false, backend: null },
    });
    try {
      const headers = { authorization: `Bearer ${TOKEN}` };
      const listed = await fetch(`${started.url}/v1/traces?page=1&page_size=50`, { headers });
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as { sessions: { session_id: string }[] }).sessions.map((item) => item.session_id))
        .toEqual([SESSION]);
      const pulled = await fetch(`${started.url}/v1/traces/${SESSION}?agent_id=${AGENT}`, { headers });
      expect(pulled.status).toBe(200);
      const skills = await fetch(`${started.url}/v1/skills?agent_id=${AGENT}`, { headers });
      expect(skills.status).toBe(200);
    } finally {
      await started.close();
    }
  });
});
