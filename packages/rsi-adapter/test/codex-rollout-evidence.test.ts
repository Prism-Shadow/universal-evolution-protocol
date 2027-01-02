import { describe, expect, it } from "vitest";
import { FULL_VISIBILITY } from "../src/config.js";
import { normalizeRolloutEntries } from "../src/drivers/codex/normalize.js";
import { rolloutEvents } from "../src/drivers/codex/rollout-messages.js";
import type { RolloutRawEntry } from "../src/drivers/codex/rollout.js";

const entry = (type: string, payload: Record<string, unknown>): RolloutRawEntry =>
  ({ type, timestamp: "2026-12-29T08:15:00Z", payload });
const event = (type: string, extra: Record<string, unknown> = {}) => entry("event_msg", { type, ...extra });
const completed = (item: Record<string, unknown>, turn_id = "t1") => event("item_completed", { turn_id, item });
const message = (role: string, text: string) => entry("response_item", {
  type: "message", id: "msg-" + role, role, content: [{ type: role === "user" ? "input_text" : "output_text", text }],
});
const user = (text: string) => ({ type: "UserMessage", id: "other-id", content: [{ type: "text", text }] });
const command = completed({
  type: "CommandExecution", id: "call", command: "exit 7", status: "failed", exit_code: 7, aggregated_output: "",
});
const call = entry("response_item", { type: "function_call", name: "exec_command", call_id: "call", arguments: "{}" });
const result = entry("response_item", { type: "function_call_output", call_id: "call", output: "process exited with code 7" });
const list = (rows: RolloutRawEntry[]) => normalizeRolloutEntries(rows, "session").records
  .filter((r) => r.type === "model_msg").map((r) => r.payload);

describe("Codex mirrored event streams", () => {
  it("derives invoked skills only from visible messages", () => {
    const rows = [message("user", "Use $private-skill")];
    const normalize = (policy = FULL_VISIBILITY) => normalizeRolloutEntries(rows, "session", {policy});
    expect(normalize().activeSkills).toEqual(["private-skill"]);
    expect(normalize({...FULL_VISIBILITY, messages:"partial"}).activeSkills).toEqual(["private-skill"]);
    expect(normalize({...FULL_VISIBILITY, messages:"unknown"}).skillEvidence).toBeUndefined();
    expect(normalize({...FULL_VISIBILITY, skill_usage:"unavailable"}).skillEvidence).toBeUndefined();
  });

  it.each([false, true])("pairs native and completed items in one turn, including late failure metadata (%s)", (late) => {
    const events = [
      event("task_started", { turn_id: "t1" }),
      message("user", "please run"), completed(user("please run")),
      call, ...(late ? [result, command] : [command, result]),
      completed({ type: "AgentMessage", id: "msg-assistant", content: [{ type: "Text", text: "done" }] }),
      message("assistant", "done"), event("task_complete"),
    ];
    expect(list(events)).toMatchObject([
      { role: "user", type: "text", text: "please run" },
      { type: "tool_call", name: "exec_command", tool_call_id: "call" },
      { type: "tool_call_output", tool_call_id: "call", output: "process exited with code 7", status: "fatal" },
      { role: "assistant", type: "text", text: "done" },
    ]);
    expect(rolloutEvents(events).map((r) => r.prompt).filter(Boolean)).toEqual(["please run"]);
  });

  it("only removes matching occurrences across streams, not repeated questions, replies or turns", () => {
    const rows = [
      event("task_started", { turn_id: "t1" }), event("user_message", { message: "again" }),
      message("user", "again"), completed(user("again")), message("user", "again"),
      entry("thread_item", { type: "agentMessage", text: "again" }), event("agent_message", { message: "again" }),
      event("task_complete"),
      event("task_started", { turn_id: "t2" }), event("user_message", { message: "again" }),
      entry("turn_context", { turn_id: "t3" }), completed(user("again"), "t3"),
    ];
    expect(list(rows)).toMatchObject(["user", "user", "assistant", "user", "user"].map((role) => ({ role, text: "again" })));
    expect(rolloutEvents(rows).map((r) => r.prompt).filter(Boolean)).toEqual(["again", "again", "again", "again"]);
  });

  it("preserves attachments in the richer user message", () => {
    const rows = [
      message("user", "image"),
      completed({ type: "UserMessage", content: [
        { type: "text", text: "image" }, { type: "image", url: "https://example.org/a.png" },
      ] }),
    ];
    expect(list(rows)).toMatchObject([{ type: "text", text: "image" }, { type: "image_url" }]);
  });

  it("reuses native arguments and keeps separate operations with identical arguments", () => {
    const rows = [command, call, result, entry("response_item", { ...call.payload, call_id: "other" })];
    expect(list(rows)).toMatchObject([
      { type: "tool_call", tool_call_id: "call", name: "exec_command" },
      { type: "tool_call_output", status: "fatal" },
      { type: "tool_call", tool_call_id: "other" },
    ]);
    expect(normalizeRolloutEntries(rows, "session").visibility.tool_calls).toBe("partial");
  });

  it("does not borrow an output from another turn when an ID is reused", () => {
    const rows = [call, event("task_complete"), event("task_started"), call, result];
    expect(list(rows)).toMatchObject([{ type: "tool_call" }, { type: "tool_call" }, { type: "tool_call_output" }]);
    expect(normalizeRolloutEntries(rows, "session").visibility.tool_calls).toBe("partial");
  });

  it("credits only the successful Skill read for reused call IDs", () => {
    const read = (name: string) => entry("response_item", {
      type: "function_call", name: "read_file", call_id: "call",
      arguments: JSON.stringify({ path: "skills/" + name + "/SKILL.md" }),
    });
    const rows = [
      read("failed"), entry("response_item", { ...result.payload, exit_code: 7 }), event("task_complete"),
      event("task_started"), read("unfinished"), event("task_complete"),
      event("task_started"), read("done"), result,
    ];
    expect(normalizeRolloutEntries(rows, "session").activeSkills).toEqual(["done"]);
  });
});
