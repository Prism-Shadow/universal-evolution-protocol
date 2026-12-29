import { describe, expect, it } from "vitest";
import { diagnosticCase, repeatStatistics, selectActions, trialFeedback } from "../src/experiments/diagnostic-feedback.js";
import type { SideEvalOutput } from "../src/experiments/engine.js";

type Case = SideEvalOutput["case_scores"][number];

function sample(scores: number[]): Case {
  return {
    case_id: "A", score: repeatStatistics(scores).mean!, duration_ms: 1, cost: null,
    runs: scores.map((score, i) => ({ session_id: "s" + i, duration_ms: 1, cost: null, score })),
  };
}

describe("repeated diagnostic evidence", () => {
  it("uses sample variance, keeping missing, stable failure and stable success distinct", () => {
    expect(repeatStatistics([])).toMatchObject({ count: 0, mean: null, sample_variance: null });
    expect(repeatStatistics([100]).sample_stddev).toBeNull();
    expect(repeatStatistics([0, 0, 0])).toMatchObject({ mean: 0, sample_stddev: 0 });
    expect(repeatStatistics([100, 100, 100])).toMatchObject({ mean: 100, sample_stddev: 0 });
    const mixed = repeatStatistics([0, 100, 0]);
    expect(mixed.sample_variance).toBeCloseTo(3333.3333);
    expect(mixed.sample_stddev).toBeCloseTo(57.735);
  });

  it("keeps an early error and the final operation in a long trajectory", () => {
    const calls = ["first error", ...Array.from({ length: 94 }, () => "probe"), "verified final"];
    expect(selectActions(calls, 20)).toHaveLength(20);
    expect(selectActions(calls, 20)).toEqual(expect.arrayContaining(["first error", "verified final"]));
  });

  it("refuses conflicting session joins without changing authoritative scores", () => {
    const c = sample([0, 100]);
    const first = { session_id: "s0", score: 0, verifier_tail: "untrusted", tool_calls: [] };
    c.harbor_evidence = [first, { ...first, score: 100 }, { ...first, session_id: "s1" }];
    const { trials } = diagnosticCase(c, "baseline");
    expect(trials).toMatchObject([
      { score: 0, feedback: { quality: "conflict", issues: ["duplicate_session"] } },
      { score: 100, feedback: { quality: "conflict", issues: ["score_mismatch"] } },
    ]);
    expect(JSON.stringify(trials)).not.toContain("untrusted");
  });

  it("preserves conflicting feedback as a data-quality issue", () => {
    expect(trialFeedback(0, "ok", [{ source: "ctrf", id: "test_1", status: "passed" }]))
      .toMatchObject({ quality: "conflict" });
  });
});
