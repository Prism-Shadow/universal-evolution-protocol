import { describe, expect, it, vi } from "vitest";
import type { ProjectPlan } from "../src/project/evaluation.js";
import { usageTotals } from "../src/experiments/usage.js";
import { trialCounts, trialRecorder } from "../src/project/trial-ledger.js";

describe("project trial ledger", () => {
  const scope = { case_id: "one", version: "abc", attempt: 0, side: "baseline", split: "diagnostic" } as const;

  it("retains only validated fields and deduplicates a repeated observation after reloading", () => {
    const plan = { completed: 0 } as ProjectPlan;
    const emit = vi.fn();
    const record = trialRecorder(plan, scope, emit);
    const row = {
      trial_id: "one", session_id: "session", case_id: "unrelated", score: 0,
      tokens: { input: 40, output: 3, cached_input: 10, provider_body: "private" },
      grader_tokens: { input: 7, output: 0, cached_input: 100 }, raw: "private", evidence_digest: "private",
    };
    record(row);
    record(row);
    const resumed: ProjectPlan = JSON.parse(JSON.stringify(plan));
    trialRecorder(resumed, scope, emit)(row);
    expect(resumed.trials).toHaveLength(1);
    expect(resumed.trials![0]).toMatchObject({
      ...scope, score: 0, status: "scored", tokens: { cached_input: 10, uncached_input: 30 },
    });
    expect(resumed.trials![0]!.grader_tokens).toEqual({ input: 7, output: 0 });
    expect(JSON.stringify(resumed)).not.toMatch(/private|unrelated/);
    expect(emit).toHaveBeenCalledOnce();
    expect(resumed.completed).toBe(0);
  });

  it("keeps invalid scores and unknown costs out of the measured totals", () => {
    const plan = { completed: 0 } as ProjectPlan;
    const record = trialRecorder(plan, scope, vi.fn());
    record({ trial_id: "1", score: Number.NaN, tokens: { input: -1, output: 3 } });
    record({ trial_id: "2", score: null, failure: "evaluation_unconfirmed" });
    record({ trial_id: "3", score: 33, tokens: { input: 20, output: 8 } });
    expect(trialCounts(plan.trials!)).toEqual({ recorded: 3, invalid: 1, unconfirmed: 1, interrupted: 0, scored: 1 });
    expect(plan.trials![0]).toMatchObject({ score: null, failure: "incomplete_result" });
    expect(usageTotals(plan.trials!)).toEqual({ count: 3, missing_usage: 2, missing_cache_split: 1,
      input: 20, output: 8, cached_input: null, uncached_input: null });
  });
});
