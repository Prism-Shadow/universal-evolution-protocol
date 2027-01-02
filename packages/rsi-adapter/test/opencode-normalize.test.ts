/**
 * OpenCode row normalization: messages, tool calls, tool results, usage, and an unknown type.
 */
import { describe, expect, it } from "vitest";
import { normalizeOpenCodeSession } from "../src/drivers/opencode/normalize.js";
import type { OpenCodeSessionRow } from "../src/drivers/opencode/reader.js";

const CREATED = Date.parse("2026-12-15T01:00:00.000Z");

function session(over: Partial<OpenCodeSessionRow> = {}): OpenCodeSessionRow {
  return {
    id: "ses_norm",
    directory: "/tmp/mock",
    version: "2.5.1",
    title: "norm",
    parentId: null,
    forkSessionId: null,
    model: { id: "mock-model", providerID: "mock" },
    tokensInput: 0,
    tokensOutput: 0,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    timeCreated: CREATED,
    timeUpdated: CREATED,
    timeBusy: null,
    timeIdle: CREATED,
    timeArchived: null,
    ...over,
  };
}

describe("OpenCode normalizer", () => {
  it("does not invent an empty result when a completed native tool has lost its output", () => {
    const normalized = normalizeOpenCodeSession({
      session: session(),
      messages: [
        { id: "q", seq: 0, type: "user", timeCreated: CREATED, data: { role: "user" }, dropped: false },
        { id: "a", seq: 1, type: "assistant", timeCreated: CREATED, data: {}, dropped: false },
      ],
      parts: [
        { messageId: "a", ordinal: 0, type: "tool", callId: "c", timeCreated: CREATED, dropped: false,
          data: { type: "tool", tool: "read", state: { status: "completed", input: {} } } },
      ],
      childIds: [],
    });
    expect(normalized.visibility).toMatchObject({ messages: "partial", tool_calls: "partial" });
    expect(normalized.gaps.map((gap) => gap.domain)).toEqual(["messages", "tool_calls"]);
    expect(normalized.records.filter((r) => r.type === "model_msg").map((r) => r.payload))
      .toMatchObject([{ type: "tool_call", tool_call_id: "c" }]);
  });

  it("preserves an explicitly empty native output and gives inline 2.x text priority", () => {
    const normalized = normalizeOpenCodeSession({
      session: session(),
      messages: [
        { id: "q", seq: 0, type: "user", timeCreated: CREATED, data: { text: "inline" }, dropped: false },
        { id: "a", seq: 1, type: "assistant", timeCreated: CREATED, data: {}, dropped: false },
      ],
      parts: [
        { messageId: "q", ordinal: 0, type: "text", callId: null, timeCreated: CREATED, dropped: false,
          data: { type: "text", text: "discarded parallel copy" } },
        { messageId: "a", ordinal: 1, type: "tool", callId: "c", timeCreated: CREATED, dropped: false,
          data: { type: "tool", tool: "read", state: { status: "completed", output: "" } } },
      ],
      childIds: [],
    });
    expect(normalized.visibility).toMatchObject({ messages: "available", tool_calls: "available" });
    expect(normalized.records.filter((r) => r.type === "model_msg").map((r) => r.payload)).toMatchObject([
      { type: "text", text: "inline" },
      { type: "tool_call", tool_call_id: "c" },
      { type: "tool_call_output", tool_call_id: "c", output: "", status: "completed" },
    ]);
  });

  it("reports unreadable parts and never attributes ignored or harness text to the human", () => {
    const normalized = normalizeOpenCodeSession({
      session: session(),
      messages: [{ id: "q", seq: 0, type: "user", timeCreated: CREATED, data: {}, dropped: false }],
      parts: [
        { messageId: "q", ordinal: 0, type: "text", callId: null, timeCreated: CREATED, dropped: false,
          data: { text: "ignored content", ignored: true } },
        { messageId: "q", ordinal: 1, type: "text", callId: null, timeCreated: CREATED, dropped: false,
          data: { text: "Please run $hidden-skill", synthetic: true } },
        { messageId: "q", ordinal: 2, type: "text", callId: null, timeCreated: CREATED, data: null, dropped: true },
      ],
      childIds: [],
    });
    expect(normalized.dropped).toBe(1);
    expect(normalized.visibility).toMatchObject({ messages: "partial", raw_log: "partial" });
    expect(JSON.stringify(normalized.records)).not.toContain("ignored content");
    expect(normalized.skillEvidence).toEqual([]);
  });

  it("keeps text, a completed tool, usage, and an unknown part", () => {
    const normalized = normalizeOpenCodeSession({
      session: session(),
      messages: [
        {
          id: "msg_a",
          type: "assistant",
          seq: 0,
          timeCreated: CREATED,
          data: {
            content: [],
            finish: "stop",
            tokens: { input: 4, output: 5, reasoning: 1, cache: { read: 2, write: 3 } },
          },
          dropped: false,
        },
      ],
      parts: [
        {
          messageId: "msg_a",
          ordinal: 0,
          type: "text",
          callId: null,
          timeCreated: CREATED,
          data: { type: "text", text: "mock-target-hello" },
          dropped: false,
        },
        {
          messageId: "msg_a",
          ordinal: 1,
          type: "tool",
          callId: "call_1",
          timeCreated: CREATED,
          data: {
            type: "tool",
            id: "call_1",
            name: "read",
            state: {
              status: "completed",
              input: { path: "a.txt" },
              content: [{ type: "text", text: "tool-body" }],
            },
          },
          dropped: false,
        },
        {
          messageId: "msg_a",
          ordinal: 2,
          type: "widget",
          callId: null,
          timeCreated: CREATED,
          data: { note: "kept-widget" },
          dropped: false,
        },
      ],
      childIds: [],
    });
    const payloads = normalized.records.map(
      (record) =>
        record.payload as {
          type?: string;
          text?: string;
          name?: string;
          note?: string;
          output?: string | number;
        },
    );
    expect(payloads.map((payload) => payload.text)).toContain("mock-target-hello");
    expect(payloads).toContainEqual(expect.objectContaining({ type: "tool_call", name: "read" }));
    const toolOut = payloads.find((payload) => payload.type === "tool_call_output");
    expect(toolOut?.output).toBe("tool-body");
    expect(payloads).toContainEqual(expect.objectContaining({ type: "widget", note: "kept-widget" }));
    const usage = payloads.find((payload) => payload.type === "token_usage") as
      | { session?: { output?: number; total?: number } }
      | undefined;
    expect(usage?.session?.output).toBe(5);
    expect(usage?.session?.total).toBe(4 + 5 + 1 + 2 + 3);
  });

  it("uses the session_v2 token columns when no message stored usage", () => {
    const normalized = normalizeOpenCodeSession({
      session: session({ tokensInput: 8, tokensOutput: 9 }),
      messages: [
        {
          id: "msg_u",
          type: "user",
          seq: 0,
          timeCreated: CREATED,
          data: { text: "hi" },
          dropped: false,
        },
      ],
      parts: [],
      childIds: ["ses_child"],
    });
    const usage = normalized.records.find(
      (record) => (record.payload as { type?: string }).type === "token_usage",
    );
    expect((usage?.payload as { session?: { output?: number } }).session?.output).toBe(9);
    expect(normalized.childSessions).toEqual([
      { session_id: "ses_child", relation: "subagent", readable: true },
    ]);
  });
});
