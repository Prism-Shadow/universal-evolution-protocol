import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY } from "../src/config.js";
import { canonicalizeTurnItem } from "../src/drivers/codex/turn-item.js";
import { applyClaudeSubagentScan, normalizeClaudeTranscript } from "../src/drivers/claude-code/normalize.js";
import { claudeStudentRuntime } from "../src/drivers/claude-code/student-runtime.js";
import { discoverClaudeSessions } from "../src/drivers/claude-code/transcript.js";
import {
  PENGUIN_HARNESS_VERSION_TIMEOUT_MS,
  penguinHarnessVersion,
  penguinStudentRuntime,
} from "../src/drivers/penguin/student-runtime.js";
import { OpenCodeDriver } from "../src/drivers/opencode/driver.js";
import { listLegacyJsonSessions } from "../src/drivers/opencode/json-store.js";
import { opencodeStudentRuntime, parseJsonc } from "../src/drivers/opencode/student-runtime.js";
import {
  detectOpenCodeSchema,
  listOpenCodeMessages,
  listOpenCodeParts,
  listOpenCodeSessions,
  openOpenCodeDb,
} from "../src/drivers/opencode/reader.js";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-runtime-"));
  dirs.push(dir);
  return dir;
}

function writeFakePenguin(dir: string, delayMs: number): string {
  if (process.platform === "win32") {
    const bin = path.join(dir, "penguin.cmd");
    writeFileSync(
      bin,
      `@echo off\r\nnode -e "setTimeout(() => console.log('penguin 0.2.23'), ${delayMs})"\r\n`,
    );
    return bin;
  }
  const bin = path.join(dir, "penguin");
  writeFileSync(bin, `#!/usr/bin/env node\nsetTimeout(() => console.log("penguin 0.2.23"), ${delayMs});\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("shared adapter runtime helpers", () => {
  it("canonicalizes PascalCase Codex turn items", () => {
    const item = canonicalizeTurnItem({
      type: "CommandExecution",
      exit_code: 1,
      aggregated_output: "boom",
    });
    expect(item.type).toBe("commandExecution");
    expect(item.exitCode).toBe(1);
    expect(item.aggregatedOutput).toBe("boom");
    const message = canonicalizeTurnItem({
      type: "AgentMessage",
      content: [{ type: "Text", text: "hello" }],
    });
    expect(message.text).toBe("hello");
  });

  it("reads Claude, Penguin and OpenCode student defaults without secrets", async () => {
    const root = scratch();
    const claudeDir = path.join(root, "claude");
    mkdirSync(claudeDir);
    writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ model: "claude-opus-4", effortLevel: "high" }));
    expect(await claudeStudentRuntime({ configDir: claudeDir, env: {} })).toEqual({
      model_id: "claude-opus-4",
      thinking: "high",
    });

    const penguin = path.join(root, "penguin");
    const project = path.join(penguin, "projects", "default_project");
    mkdirSync(path.join(project, "agents", "default_agent", "agent_state"), { recursive: true });
    writeFileSync(path.join(project, ".project_config.toml"), `
default_model = { provider = "acme", model_id = "penguin-1" }
api_key = "sk-secret"
[[models]]
provider = "acme"
model_id = "penguin-1"
`);
    writeFileSync(path.join(project, "agents", "default_agent", "agent_state", "system_config.yaml"), "model:\n  thinking_level: medium\n");
    const penguinRuntime = await penguinStudentRuntime({
      penguinDataDir: penguin,
      projectId: "default_project",
      agentId: "default_agent",
    });
    expect(penguinRuntime).toEqual({ model_id: "penguin-1", provider: "acme", thinking: "medium" });
    expect(JSON.stringify(penguinRuntime)).not.toMatch(/sk-secret/);

    const oc = path.join(root, "opencode");
    mkdirSync(oc);
    writeFileSync(path.join(oc, "opencode.jsonc"), '{\n  // comment\n  "model": "opencode/deepseek-v4.1-flash-free#low",\n}\n');
    expect(parseJsonc('{/*x*/"a":1,}')).toEqual({ a: 1 });
    expect(await opencodeStudentRuntime({ configDir: oc, env: {} })).toEqual({
      model_id: "deepseek-v4.1-flash-free",
      provider: "opencode",
      thinking: "low",
    });
  });

  it("reads OpenCode 1.x session tables", () => {
    const root = scratch();
    const dbPath = path.join(root, "opencode.db");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, version TEXT, title TEXT, parent_id TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      INSERT INTO session VALUES ('ses_v1', '/tmp', '1.19.6', 'v1', NULL, NULL, 1, 2);
    `);
    db.close();
    const opened = openOpenCodeDb(dbPath)!;
    expect(detectOpenCodeSchema(opened)).toBe("v1");
    expect(listOpenCodeSessions(opened).map((row) => row.id)).toEqual(["ses_v1"]);
    opened.close();
  });

  it("lets managed Claude settings override user settings and ANTHROPIC_MODEL win", async () => {
    const root = scratch();
    const claudeDir = path.join(root, "claude");
    mkdirSync(claudeDir);
    writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ model: "user-model", effortLevel: "low" }));
    expect(await claudeStudentRuntime({
      configDir: claudeDir,
      env: { ANTHROPIC_MODEL: "env-model" },
      platform: "linux",
    })).toEqual({ model_id: "env-model", thinking: "low" });
  });

  it("discovers Claude subagent transcripts and marks missing children unreadable", async () => {
    const root = scratch();
    const project = path.join(root, "projects", "work");
    mkdirSync(path.join(project, "sess-main", "subagents"), { recursive: true });
    writeFileSync(path.join(project, "sess-main.jsonl"), `${JSON.stringify({
      type: "user",
      sessionId: "sess-main",
      timestamp: "2026-12-30T00:00:00.000Z",
      toolUseResult: { agentId: "abc" },
    })}\n`);
    writeFileSync(path.join(project, "sess-main", "subagents", "agent-abc.jsonl"), `${JSON.stringify({
      type: "user",
      sessionId: "sess-main",
      timestamp: "2026-12-30T00:00:01.000Z",
      message: { role: "user", content: "child" },
    })}\n`);
    const found = await discoverClaudeSessions(root);
    expect(found.map((item) => item.sessionId).sort()).toEqual(["agent-abc", "sess-main"]);
    const normalized = applyClaudeSubagentScan(
      normalizeClaudeTranscript([{ type: "user", toolUseResult: { agentId: "abc" } }, { type: "user", toolUseResult: { agentId: "missing" } }], "sess-main"),
      { files: [{ sessionId: "agent-abc" }], scanned: true, truncated: false },
    );
    expect(normalized.visibility.subagents).toBe("partial");
    expect(normalized.childSessions).toEqual([
      { session_id: "agent-abc", relation: "subagent", readable: true },
      { session_id: "agent-missing", relation: "subagent", readable: false, reason: "unreported" },
    ]);
  });

  it("merges OpenCode 1.x and 2.x rows and pulls a failed 1.x tool", async () => {
    const root = scratch();
    const dbPath = path.join(root, "opencode.db");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, version TEXT, title TEXT, parent_id TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, version TEXT, title TEXT, parent_id TEXT, fork_session_id TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, time_archived INTEGER);
      INSERT INTO session VALUES ('ses_v1', '/tmp/work', '1.19.6', 'v1', NULL, NULL, 1, 2);
      INSERT INTO session_v2 VALUES ('ses_v2', '/tmp/work', '2.7.0', 'v2', NULL, NULL, NULL, 0, 0, 0, 0, 0, 3, 4, NULL, NULL, NULL);
      INSERT INTO message VALUES ('msg_1', 'ses_v1', 1, '{"role":"assistant"}');
      INSERT INTO part VALUES ('prt_1', 'msg_1', 'ses_v1', 1, '{"type":"tool","tool":"bash","callID":"call_1","state":{"status":"error","input":{"cmd":"false"},"error":"boom"}}');
    `);
    db.close();
    const opened = openOpenCodeDb(dbPath)!;
    expect(detectOpenCodeSchema(opened)).toBe("mixed");
    expect(listOpenCodeSessions(opened).map((row) => row.id).sort()).toEqual(["ses_v1", "ses_v2"]);
    expect(listOpenCodeMessages(opened, "ses_v1")).toHaveLength(1);
    expect(listOpenCodeParts(opened, "ses_v1")[0]?.callId).toBe("call_1");
    opened.close();

    const driver = new OpenCodeDriver({
      dbPath,
      dataDir: root,
      skillsDir: path.join(root, "skills"),
      sourceId: "opencode-local",
      visibility: FULL_VISIBILITY,
      harnessVersion: "1.19.6",
    });
    try {
      const pulled = await driver.pullTrace({ session_id: "ses_v1", preview: true }, () => 1);
      const output = pulled.snapshot.records.find((record) => record.type === "model_msg" && (record.payload as { type?: string }).type === "tool_call_output");
      expect((output?.payload as { status?: string }).status).toBe("fatal");
    } finally {
      driver.close();
    }
  });

  it("reads leftover OpenCode JSON sessions when SQLite is absent", () => {
    const root = scratch();
    mkdirSync(path.join(root, "storage", "session", "proj"), { recursive: true });
    writeFileSync(path.join(root, "storage", "session", "proj", "ses_json.json"), JSON.stringify({
      id: "ses_json",
      directory: "/tmp/work",
      title: "legacy",
    }));
    expect(listLegacyJsonSessions(root).map((row) => row.id)).toEqual(["ses_json"]);
  });

  it("probes Penguin harness_version with a 3000ms default timeout", async () => {
    expect(PENGUIN_HARNESS_VERSION_TIMEOUT_MS).toBe(3000);
    const root = scratch();
    const fast = writeFakePenguin(root, 0);
    expect(await penguinHarnessVersion({ penguinDataDir: root, penguinBin: fast })).toBe("0.2.23");

    const slowRoot = scratch();
    const slow = writeFakePenguin(slowRoot, 1100);
    expect(await penguinHarnessVersion({ penguinDataDir: slowRoot, penguinBin: slow })).toBe("0.2.23");
    expect(await penguinHarnessVersion({
      penguinDataDir: slowRoot,
      penguinBin: slow,
      timeoutMs: 200,
    })).toBeUndefined();
    expect(await penguinHarnessVersion({
      penguinDataDir: root,
      penguinBin: path.join(root, "missing-penguin"),
    })).toBeUndefined();
  });
});
