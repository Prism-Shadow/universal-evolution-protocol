import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase } from "../src/db.js";
import { ClaudeCodeDriver } from "../src/drivers/claude-code/driver.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { PiDriver } from "../src/drivers/pi/driver.js";

const timestamp = "2026-12-20T12:00:00.000Z";
const session_id = "sample";
const prompt = "Test request";
const output = "Test answer";
const call = { id: "c1", name: "read" };
const input = { path: "skills/review/SKILL.md" };

function fixtures(cwd: string) {
  const claude = { sessionId: session_id, cwd, timestamp };
  return {
    codex: {
      path: "sessions/2026/12/20/rollout-sample.jsonl",
      rows: [
        { timestamp, type: "session_meta", payload: { id: session_id, cwd } },
        { timestamp, type: "event_msg", payload: { type: "user_message", message: prompt } },
        { timestamp, type: "response_item", payload: { type: "function_call", ...call, arguments: JSON.stringify(input) } },
        { timestamp, type: "response_item", payload: {
          type: "function_call_output", call_id: call.id, status: "completed", output,
        } },
      ],
    },
    claude_code: {
      path: "projects/example/sample.jsonl",
      rows: [
        { ...claude, type: "user", message: { role: "user", content: prompt } },
        { ...claude, type: "assistant", attributionSkill: "review", message: {
          role: "assistant", id: "a", content: [{ type: "tool_use", ...call, input }],
          usage: { input_tokens: 1, output_tokens: 2 },
        } },
        { ...claude, type: "user", message: {
          role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: output }],
        } },
      ],
    },
    pi: {
      path: "sessions/example/sample.jsonl",
      rows: [
        { timestamp, type: "session", version: 3, id: session_id, cwd },
        { timestamp, type: "message", id: "a", parentId: null, message: { role: "user", content: prompt } },
        { timestamp, type: "message", id: "b", parentId: "a", message: {
          role: "assistant", content: [{ type: "toolCall", ...call, arguments: input }], usage: { input: 1, output: 2 },
        } },
        { timestamp, type: "message", id: "c", parentId: "b", message: {
          role: "toolResult", toolCallId: call.id, content: output,
        } },
      ],
    },
  };
}

describe.each(["codex", "claude_code", "pi"] as const)("%s JSONL integrity", (driver) => {
  it.each([true, false])("keeps complete records while reporting damage, preview=%s", async (preview) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "uep-jsonl-"));
    const config = resolveConfig({
      driver, codexHome: home, claudeConfigDir: home, piAgentDir: home, stateDir: path.join(home, "state"),
      sourceId: "src-sample", harnessVersion: "1.0.0",
    });
    const db = openAdapterDatabase(config.stateDir);
    const create = (visibility = FULL_VISIBILITY) => {
      const options = { db, config: { ...config, visibility }, evalAvailable: false };
      return driver === "pi" ? new PiDriver(options) : driver === "claude_code"
        ? new ClaudeCodeDriver(options) : new CodexDriver(options);
    };
    const reader = create();
    const pull = async (source = reader) => (await source.pullTrace({ session_id, preview }, () => 1)).snapshot;
    try {
      const fixture = fixtures(home)[driver];
      const file = path.join(home, fixture.path);
      mkdirSync(path.dirname(file), { recursive: true });
      const lines = fixture.rows.map((row) => JSON.stringify(row) + "\n");
      writeFileSync(file, lines.join(""));
      const healthy = await pull();
      expect(healthy.visibility).toMatchObject({ messages: "available", tool_calls: "available", raw_log: "available" });
      expect(healthy.active_skills).toEqual(["review"]);
      expect(JSON.stringify(healthy.records)).toContain(prompt);
      expect(JSON.stringify(healthy.records)).toContain(output);
      for (const [dropped_lines, torn_tail] of [[1, false], [0, true], [1, true]] as const) {
        const damaged = lines.slice();
        if (dropped_lines) damaged.splice(1, 0, "bad line\n");
        if (torn_tail) damaged.push('{"type":');
        writeFileSync(file, damaged.join(""));
        const snapshot = await pull();
        expect(snapshot.integrity).toEqual({ dropped_lines, torn_tail });
        expect(snapshot.records).toEqual(healthy.records);
        expect(snapshot.active_skills).toEqual(healthy.active_skills);
        for (const domain of Object.keys(FULL_VISIBILITY) as (keyof typeof FULL_VISIBILITY)[]) {
          if (healthy.visibility[domain] === "unknown") {
            expect(snapshot.visibility[domain]).toBe("unknown");
            continue;
          }
          expect(snapshot.visibility[domain]).toBe("partial");
          const reasons = snapshot.gaps?.filter((item) => item.domain === domain).map((item) => item.reason);
          if (dropped_lines) expect(reasons).toContain("unreported");
          if (torn_tail) expect(reasons).toContain("truncated");
        }
      }
      const restricted = await pull(create({
        messages: "unavailable", tool_calls: "unknown", skill_usage: "unavailable",
        subagents: "unknown", raw_log: "unavailable",
      }));
      expect(restricted.visibility).toMatchObject({
        messages: "unavailable", tool_calls: "unknown", skill_usage: "unavailable",
        subagents: "unknown", raw_log: "unavailable",
      });
      expect(JSON.stringify(restricted)).not.toMatch(/Test request|Test answer|SKILL.md|dropped_lines=/);
      expect(restricted.active_skills).toBeUndefined();
      writeFileSync(file, lines.slice(0, driver === "claude_code" ? 1 : 2).join("") + '{"type":');
      const noSkills = await pull(create({ ...FULL_VISIBILITY, skill_usage: "partial", tool_calls: "partial" }));
      expect(noSkills.visibility.skill_usage).toBe("unknown");
      expect(noSkills.skill_evidence).toBeUndefined();
      if (driver === "pi") expect(noSkills.visibility.tool_calls).toBe("unknown");
      writeFileSync(file, lines.join(""));
      const restored = await pull();
      expect(restored.visibility).toEqual(healthy.visibility);
      expect(restored.records).toEqual(healthy.records);
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
