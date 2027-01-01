import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase } from "../src/db.js";
import { PiDriver } from "../src/drivers/pi/driver.js";
import { normalizePiTranscript } from "../src/drivers/pi/normalize.js";
import { resolvePiTree } from "../src/drivers/pi/tree.js";
import { piStudentRuntime } from "../src/drivers/pi/settings.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-pi-"));
  dirs.push(dir);
  return dir;
}

describe("pi driver", () => {
  it("resolves the active branch and maps tool errors to fatal", () => {
    const entries = [
      { type: "session", id: "sess-1", cwd: "/tmp/work", timestamp: "2026-12-30T00:00:00.000Z" },
      { type: "message", id: "a", parentId: "sess-1", timestamp: "2026-12-30T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      { type: "message", id: "b", parentId: "a", timestamp: "2026-12-30T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { cmd: "false" } }] } },
      { type: "message", id: "c", parentId: "b", timestamp: "2026-12-30T00:00:03.000Z", message: { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "fail" }] } },
      { type: "message", id: "d", parentId: "a", timestamp: "2026-12-30T00:00:01.500Z", message: { role: "assistant", content: [{ type: "text", text: "inactive" }] } },
    ];
    const tree = resolvePiTree(entries);
    expect(tree.active.map((node) => node.id)).toEqual(["a", "b", "c"]);
    const normalized = normalizePiTranscript(entries, "sess-1", { droppedLines: 0, tornTail: false });
    const output = normalized.records.find((record) => record.type === "model_msg" && (record.payload as { type?: string }).type === "tool_call_output");
    expect((output?.payload as { status?: string }).status).toBe("fatal");
    expect(normalized.visibility.messages).toBe("partial");
  });

  it("reads settings without leaking secrets and lists/pulls a session", async () => {
    const root = scratch();
    const agentDir = path.join(root, "agent");
    mkdirSync(path.join(agentDir, "skills", "demo"), { recursive: true });
    mkdirSync(path.join(agentDir, "sessions", "--tmp-work--"), { recursive: true });
    writeFileSync(path.join(agentDir, "skills", "demo", "SKILL.md"), "---\nname: demo\n---\nDemo\n");
    writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
      defaultModel: "deepseek/deepseek-v4.1-flash",
      defaultProvider: "zenmux",
      defaultThinkingLevel: "low",
      apiKey: "sk-secret",
    }));
    const sessionId = "11111111-1111-4111-8111-111111111111";
    writeFileSync(
      path.join(agentDir, "sessions", "--tmp-work--", `2026-12-30T00-00-00-000Z_${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", id: sessionId, cwd: "/tmp/work", timestamp: "2026-12-30T00:00:00.000Z" }),
        JSON.stringify({ type: "message", id: "u1", parentId: sessionId, timestamp: "2026-12-30T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "ping" }] } }),
        JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-30T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "pong" }], usage: { input: 3, output: 1 } } }),
      ].join("\n") + "\n",
    );
    expect(await piStudentRuntime(agentDir)).toEqual({
      model_id: "deepseek/deepseek-v4.1-flash",
      provider: "zenmux",
      thinking: "low",
    });
    const stateDir = path.join(root, "state");
    const db = openAdapterDatabase(stateDir);
    const config = resolveConfig({ driver: "pi", piAgentDir: agentDir, stateDir, sourceId: "pi-local" });
    const driver = new PiDriver({ config, db });
    const listed = await driver.listTraces({});
    expect(listed.sessions.map((item) => item.session_id)).toEqual([sessionId]);
    const pulled = await driver.pullTrace({ session_id: sessionId, preview: true }, () => 1);
    expect(pulled.snapshot.records.some((record) => record.type === "model_msg")).toBe(true);
    expect(JSON.stringify(await driver.studentRuntime())).not.toMatch(/sk-secret/);
    db.close();
    void FULL_VISIBILITY;
  });
});
