import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(new URL("../workbenches/rsi-experiment/ui/" + name, import.meta.url), "utf8");

function model() {
  return runInNewContext([
    read("conversation.js"),
    read("app.js"),
    `({ extractConversationTurns, starterRubricFromTurn, sessionConversation, deriveReadiness,
        sessionRowKey, traceTurnIndex, selectedTraceTurns, pickedSessions, selectedSessionKeys,
        setSessions(sessions, filter) {
          state = { recent_sessions: sessions };
          sessionsSkillFilter = filter;
        } })`,
  ].join("\n"));
}

describe("UEP Workbench conversation review", () => {
  it("keeps every turn, excludes private reasoning and tool output, and escapes untrusted text", () => {
    const { extractConversationTurns, starterRubricFromTurn, sessionConversation } = model();
    const text = "long".repeat(500) + "<script>test</script>";
    const detail = extractConversationTurns([
      { type: "model_msg", payload: { role: "user", text: "first" } },
      { type: "model_msg", payload: { type: "tool_call", name: "<first>", arguments: "private" } },
      { type: "model_msg", payload: { type: "tool_call_output", text: "private" } },
      { role: "assistant", content: "answer 1" },
      { body: { role: "user", content: "second" } },
      { type: "model_msg", payload: { type: "thinking", role: "assistant", text: "private" } },
      { type: "model_msg", payload: { type: "partial_text", role: "assistant", text: "partial" } },
      { role: "assistant", text },
      { role: "assistant", text: "answer 2" },
    ]);
    expect(detail.turns).toHaveLength(2);
    expect(detail.toolCount).toBe(1);
    expect(detail.turns[1].assistantText).toBe(text + "\nanswer 2");
    const render = (index: number) => sessionConversation({ ...detail, index, evidence: [], count: 9 });
    expect(render(0)).toContain("&lt;first&gt;");
    expect(render(0)).not.toContain("private");
    expect(render(1)).toContain("&lt;script&gt;test&lt;/script&gt;");
    expect(render(1)).toContain("answer 1");
    expect(render(1)).not.toContain("partial");
    expect(starterRubricFromTurn(detail.turns[1])).not.toContain("工具调用");
    expect(starterRubricFromTurn(detail.turns[0])).toContain("answer 1");
  });

  it("limits extraction to visible selections and distinguishes valid IDs containing colons", () => {
    const m = model();
    const a = { source_id: "s::a", session_id: "b", active_skills: ["one"] };
    const b = { source_id: "s", session_id: "a::b", active_skills: ["two"] };
    const keys = [a, b].map(m.sessionRowKey);
    expect(keys[0]).not.toBe(keys[1]);
    keys.forEach((key) => m.selectedSessionKeys.add(key));
    m.setSessions([a, b], "two");
    expect(m.pickedSessions()).toEqual([b]);
    m.setSessions([a, b], "");
    expect(m.pickedSessions()).toEqual([a, b]);
  });

  it("keeps the order of visible messages and tool calls, even before the first question", () => {
    const m = model();
    const trace = m.extractConversationTurns([
      { role: "assistant", text: "welcome" },
      { role: "user", text: "request" },
      { role: "assistant", text: "checking" },
      { type: "tool_call", name: "lookup", arguments: "secret" },
      { type: "tool_call_output", payload: { role: "assistant", text: "secret" } },
      { role: "assistant", text: "result" },
      { type: "tool_call", name: "verify" },
    ]);
    const html = m.sessionConversation({ ...trace, index: 0, evidence: [] });
    expect(html).toMatch(/welcome[\s\S]+request[\s\S]+checking[\s\S]+lookup[\s\S]+result[\s\S]+verify/);
    expect(html).not.toContain("secret");
  });

  it("starts at the first question and remembers explicit extraction choices only for the same revision", () => {
    const m = model();
    const sess = { source_id: "dev", session_id: "example", stored_revision: "r1" };
    const turns = ["# AGENTS.md instructions", "<environment_context>test</environment_context>", "First", "Second"]
      .map((userText) => ({ userText }));
    expect(m.traceTurnIndex(sess, turns)).toBe(2);
    m.selectedTraceTurns.set(m.sessionRowKey(sess), { revision: "r1", index: 3 });
    expect(m.traceTurnIndex(sess, turns)).toBe(3);
    expect(m.traceTurnIndex({ ...sess, stored_revision: "r2" }, turns)).toBe(2);
    expect(m.traceTurnIndex(sess, [])).toBe(0);
  });

  it("keeps single-case or incomplete imports out of the experiment picker", () => {
    const { deriveReadiness } = model();
    const base = { configured: true, session: {}, sources: [{}] };
    expect(deriveReadiness({ ...base, benchmarks: [{}, { case_ids: ["1"] }] }).readyForExperiment)
      .toBe(false);
    expect(deriveReadiness({ ...base, benchmarks: [{ case_ids: ["1", "2"] }] }).readyForExperiment)
      .toBe(true);
  });
});
