/**
 * OpenCode adapter over a temporary on-disk data root. No harness process and no Docker:
 * list, pull, and skills pull read `opencode.db` and `<config>/skills` directly.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_SCOPES } from "../src/config.js";
import { startRsiAdapter } from "../src/server.js";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const SESSION = "ses_mock_hello";
const OTHER = "ses_mock_other";
const TOKEN = "mock-token";
const HELLO_UPDATED = Date.parse("2026-12-15T02:00:00.000Z");
const OTHER_UPDATED = Date.parse("2026-12-15T00:30:00.000Z");
const CREATED = Date.parse("2026-12-15T01:00:00.000Z");

describe("OpenCode mock HTTP pull", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("returns the mock session, the known string, and the mock skill", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-opencode-http-"));
    dirs.push(root);
    const dataDir = path.join(root, "data");
    const configDir = path.join(root, "config");
    const stateDir = path.join(root, "state");
    const dbPath = path.join(dataDir, "opencode.db");
    const skillDir = path.join(configDir, "skills", "mock-skill");
    await mkdir(skillDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: mock-skill\ndescription: mock skill\n---\n\nmock-skill-marker\n",
    );

    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        fork_session_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        version TEXT NOT NULL,
        model TEXT,
        tokens_input INTEGER NOT NULL DEFAULT 0,
        tokens_output INTEGER NOT NULL DEFAULT 0,
        tokens_reasoning INTEGER NOT NULL DEFAULT 0,
        tokens_cache_read INTEGER NOT NULL DEFAULT 0,
        tokens_cache_write INTEGER NOT NULL DEFAULT 0,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_busy INTEGER,
        time_idle INTEGER,
        time_archived INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal)
      );
    `);
    const insertSession = db.prepare(
      `INSERT INTO session_v2
         (id, project_id, directory, title, version, model,
          tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated, time_idle)
       VALUES (?, 'proj_mock', '/tmp/mock', ?, '2.5.1', ?, 3, 2, 0, 1, 0, ?, ?, ?)`,
    );
    insertSession.run(
      SESSION,
      "mock hello",
      JSON.stringify({ id: "mock-model", providerID: "mock" }),
      CREATED,
      HELLO_UPDATED,
      HELLO_UPDATED,
    );
    insertSession.run(OTHER, "other", null, 9e15, OTHER_UPDATED, OTHER_UPDATED);
    const insertMessage = db.prepare(
      `INSERT INTO session_message
         (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMessage.run(
      "msg_user",
      SESSION,
      "user",
      0,
      CREATED,
      CREATED,
      JSON.stringify({ text: "please say the marker" }),
    );
    insertMessage.run(
      "msg_assistant",
      SESSION,
      "assistant",
      1,
      HELLO_UPDATED,
      HELLO_UPDATED,
      JSON.stringify({
        content: [],
        finish: "stop",
        tokens: { input: 3, output: 2, reasoning: 0, cache: { read: 1, write: 0 } },
      }),
    );
    insertMessage.run(
      "msg_other",
      OTHER,
      "assistant",
      0,
      OTHER_UPDATED,
      OTHER_UPDATED,
      JSON.stringify({
        content: [{ type: "text", text: "other-session" }],
        finish: "stop",
      }),
    );
    const insertPart = db.prepare(
      `INSERT INTO session_part
         (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
       VALUES ('msg_assistant', ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPart.run(
      SESSION,
      0,
      "text",
      null,
      HELLO_UPDATED,
      HELLO_UPDATED,
      JSON.stringify({ type: "text", text: "mock-target-hello" }),
    );
    insertPart.run(
      SESSION,
      1,
      "tool",
      "call_mock",
      HELLO_UPDATED,
      HELLO_UPDATED,
      JSON.stringify({
        type: "tool",
        id: "call_mock",
        name: "read",
        state: {
          status: "completed",
          input: { path: "hello.txt" },
          content: [{ type: "text", text: "tool-body" }],
        },
        time: { created: HELLO_UPDATED },
      }),
    );
    insertPart.run(
      SESSION,
      2,
      "widget",
      null,
      HELLO_UPDATED,
      HELLO_UPDATED,
      JSON.stringify({ type: "widget", note: "kept-widget" }),
    );
    db.close();

    const started = await startRsiAdapter({
      driver: "opencode",
      host: "127.0.0.1",
      port: 0,
      stateDir,
      opencodeDataDir: dataDir,
      opencodeConfigDir: configDir,
      opencodeDbPath: dbPath,
      agentId: "mock_agent",
      sourceId: "src-mock",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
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
      expect(infoBody.harness_type).toBe("opencode");
      expect(infoBody.capabilities.hooks.install).toBe(false);
      expect(infoBody.capabilities.eval.run).toBe(false);

      const listed = await fetch(`${started.url}/v1/traces?page=1&page_size=50`, { headers });
      expect(listed.status).toBe(200);
      const listBody = (await listed.json()) as { sessions: { session_id: string }[] };
      expect(listBody.sessions.map((item) => item.session_id)).toEqual([SESSION, OTHER]);

      const page = await fetch(`${started.url}/v1/traces?page=2&page_size=1`, { headers });
      expect(await page.json()).toMatchObject({ sessions: [{ session_id: OTHER, started_at: new Date(0).toISOString() }], has_more: false });

      const pulled = await fetch(`${started.url}/v1/traces/${encodeURIComponent(SESSION)}`, { headers });
      expect(pulled.status).toBe(200);
      const pullBody = (await pulled.json()) as {
        snapshot: {
          session_id: string;
          records: { type?: string; payload?: { type?: string; text?: string; name?: string; note?: string } }[];
        };
      };
      expect(pullBody.snapshot.session_id).toBe(SESSION);
      expect(pullBody.snapshot.records.map((record) => record.payload?.text)).toContain(
        "mock-target-hello",
      );
      expect(pullBody.snapshot.records.map((record) => record.payload?.name)).toContain("read");
      expect(pullBody.snapshot.records.map((record) => record.payload?.note)).toContain("kept-widget");

      const empty = await fetch(`${started.url}/v1/skills?names=`, { headers });
      expect(await empty.json()).toMatchObject({ skills: [] });

      const skills = await fetch(`${started.url}/v1/skills?names=mock-skill`, { headers });
      expect(skills.status).toBe(200);
      const skillsBody = (await skills.json()) as {
        skills: { name: string; files: { rel_path: string; content: string }[] }[];
      };
      expect(skillsBody.skills.map((skill) => skill.name)).toEqual(["mock-skill"]);
      expect(
        skillsBody.skills[0]?.files.find((file) => file.rel_path === "SKILL.md")?.content,
      ).toContain("mock-skill-marker");
    } finally {
      await started.close();
    }
  });
});
