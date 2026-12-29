import { describe, expect, it } from "vitest";
import type { ExperimentRoundState, SideEvalOutput } from "../src/experiments/engine.js";
import { runtimeEvidenceIssue, type ProjectPlan } from "../src/project/evaluation.js";
import { evaluationStatistics, projectStatistics } from "../src/project/statistics.js";
import { trialRecorder } from "../src/project/trial-ledger.js";

/** Score vectors only. No benchmark prompts or proposed Skill content. */
function paired(v0: number[][], v1: number[][]) {
  const ids = v0.map((_, i) => String(i));
  const plan = { target: { version: { digest: "base" } }, split: { diagnostic: ids, holdout: ["unseen"] },
    trials: [], completed: 0 } as unknown as ProjectPlan;
  const side = (all: number[][], version: string, attempt: number) => ({
    agent_state_version: version,
    case_scores: all.map((scores, i) => {
      const case_id = ids[i]!;
      const record = trialRecorder(plan, {
        split: "diagnostic", side: attempt ? "candidate" : "baseline", case_id, attempt, version,
      }, () => {});
      const runs = scores.map((raw, j) => {
        const session_id = [version, i, j].join("-");
        const score = Math.round(raw * 100) / 100;
        record({ trial_id: session_id, session_id, score, unrounded_score: raw });
        return { session_id, score, cost: null, duration_ms: 1 };
      });
      return { case_id, score: runs.reduce((n, r) => n + r.score, 0) / runs.length, runs, cost: null, duration_ms: 1 };
    }),
  } as SideEvalOutput);
  const round = { base_hash: "base", candidate_hash: "next",
    diagnostic_baseline: side(v0, "base", 0), diagnostic_candidate: side(v1, "next", 1),
  } as ExperimentRoundState;
  const report = () => projectStatistics(plan, round, undefined, v0[0]!.length, true).diagnostic;
  return { plan, round, report };
}

describe("RFC-0002 evaluation statistics", () => {
  it("counts each task at most once for pass@k and only when supplied by the evaluator", () => {
    const scores = [[100, 80, 0, 0], [100, 0, 80, 0]];
    expect(evaluationStatistics(scores)).not.toHaveProperty("pass@k");
    expect(evaluationStatistics(scores, [[true, true, false, false], [true, false, true, false]]))
      .toEqual({ n_attempt: 2, score_by_attempt: [45, 45], score_mean: 45, score_std: 0, pass_rate: 50, "pass@k": 75 });
  });

  it("retains valid zeros without inventing a sample deviation for one repetition", () => {
    expect(evaluationStatistics([[0, 0]], [[false, false]]))
      .toEqual({ n_attempt: 1, score_by_attempt: [0], score_mean: 0, score_std: null, pass_rate: 0, "pass@k": 0 });
  });

  it("withholds results for empty, incomplete, or invalid repetitions", () => {
    for (const invalid of [[], [[]], [[100], []], [[100], [NaN]], [[-1]], [[101]]]) {
      expect(evaluationStatistics(invalid)).toBeNull();
    }
    expect(evaluationStatistics([[50]], [])).toBeNull();
    expect(evaluationStatistics([[50, 100]], [[true]])).toBeNull();
  });
});

describe("project statistics", () => {
  it("uses complete repetition means for score_std, separately from within-task variation", () => {
    const { plan, report } = paired([[100, 44, 80], [40, 100, 68]], [[0, 100, 50], [100, 0, 50]]);
    plan.trials!.reverse();
    const stats = report();
    expect(stats.versions[0]!.summary).toMatchObject({
      n_attempt: 3, score_by_attempt: [70, 72, 74], score_mean: 72, score_std: 2,
    });
    const comparison = stats.comparisons[0]!;
    expect(comparison.baseline).toEqual(stats.versions[0]!.summary);
    expect(comparison.candidate).toMatchObject({
      score_by_attempt: [50, 50, 50], score_mean: 50, score_std: 0, pooled_stddev: 50,
    });
  });

  it("requires distinct, matching student, teacher and grader responses for a Demo proof", () => {
    const { plan } = paired([[0, 0]], [[3, 4]]);
    const expected = { model_id: "deepseek-flash", provider: "openai", thinking: "medium" };
    const observe = (session_id: string) => ({ session_id, requested_model: expected.model_id, requested_effort: "medium" as const,
      source: "response.completed" as const, expected_model: "provider-release", observed_model: "provider-release",
      observed_effort: "medium", image_id: "image" });
    plan.expectedModel = "provider-release";
    plan.requireRuntimeEvidence = true;
    plan.completed = plan.trials!.length;
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_unconfirmed");
    for (const trial of plan.trials!) {
      trial.runtime_evidence = observe(trial.session_id!);
      trial.grader_runtime = observe("grader-" + trial.session_id);
    }
    plan.recovery = { policy: "auto", attempts: [], retries: [], calls: (["diagnose", "propose"] as const).map(stage => ({
      stage, attempt: 1, retry: 0, outcome: "ok", tokens: null, duration_ms: 1, runtime_evidence: observe(stage),
    })) };
    expect(runtimeEvidenceIssue(plan, expected)).toBeUndefined();
    plan.trials![0]!.grader_runtime = { ...observe("grader"), observed_effort: null };
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_unconfirmed");
    plan.trials![0]!.grader_runtime = { ...observe("grader"), observed_effort: "low" };
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_mismatch");
    plan.trials![0]!.grader_runtime = observe("diagnose");
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_mismatch");
    plan.trials![0]!.grader_runtime = { ...observe("different"), observed_model: "other" };
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_mismatch");
    delete plan.trials![0]!.grader_runtime;
    expect(runtimeEvidenceIssue(plan, expected)).toBe("runtime_unconfirmed");
  });
  it("matches the historical paired repeat distribution without pooling task difficulty", () => {
    const pass = [100, 100, 100], fail = [0, 0, 0];
    const same = [...Array(4).fill(pass), ...Array(5).fill(fail)];
    const { report } = paired([[100, 0, 0], pass, ...same], [fail, [0, 100, 0], ...same]);
    const { comparisons, cases } = report();
    const pair = comparisons[0]!;
    expect(pair).toMatchObject({ paired_cases: 11, improved: 0, unchanged: 9, regressed: 2,
      baseline: { perfect_trials: 16, scored_trials: 33, all_perfect_cases: 5, all_zero_cases: 5 },
      candidate: { perfect_trials: 13, scored_trials: 33, all_perfect_cases: 4, all_zero_cases: 6 } });
    expect(pair.full_rate_delta_pp).toBeCloseTo(-9.0909);
    expect(pair.baseline!.pooled_stddev).toBeCloseTo(17.4078);
    expect(pair.candidate!.pooled_stddev).toBeCloseTo(17.4078);
    expect(cases![0]!.versions[0]!.statistics!.sample_variance).toBeCloseTo(3333.333);
    expect(cases![0]!.versions[1]!.statistics).toMatchObject({ mean: 0, sample_variance: 0, full_rate: 0 });
  });

  it("uses the matching session before rounding and keeps signed inputs unchanged", () => {
    const { plan, round, report } = paired([[100, 100]], [[99.996, 100]]);
    plan.trials!.reverse();
    const before = JSON.stringify({ plan, round });
    const stats = report();
    expect(stats.cases![0]!.versions[1]).toMatchObject({
      scores: [99.996, 100], statistics: { full_rate: 0.5, precise: true },
    });
    expect(stats.versions[1]!.summary?.score_by_attempt).toEqual([99.996, 100]);
    expect(stats.comparisons[0]).toMatchObject({ full_rate_delta_pp: -50, regressed: 1 });
    expect(round.diagnostic_candidate!.case_scores[0]!.score).toBe(100);
    expect(JSON.stringify({ plan, round })).toBe(before);
  });

  it("keeps frozen test repetition scores separate from train scores in the public report", () => {
    const { plan, round } = paired([[0, 0]], [[70, 90]]);
    const baseline = paired([[20, 80]], [[40, 100]]).round.diagnostic_baseline!;
    round.holdout_baseline = { ...baseline, case_scores: [{ ...baseline.case_scores[0]!, case_id: "unseen" }] };
    const report = projectStatistics(plan, round, undefined, 2, false);
    expect(report.holdout!.versions[0]!.summary).toMatchObject({ score_by_attempt: [20, 80], score_mean: 50 });
    expect(report.holdout!.versions[1]!.summary).toBeNull();
    expect(report.holdout!.comparisons[0]!.baseline).toBeNull();
    expect(report.holdout).not.toHaveProperty("cases");
  });

  it("treats shuffled repeats as equal and withholds undispatched holdout IDs", () => {
    const { plan, round, report } = paired([[0.1, 0.2, 0.3]], [[0.3, 0.2, 0.1]]);
    expect(report().comparisons[0]).toMatchObject({ unchanged: 1, mean_delta: 0 });
    expect(report().cases![0]!.versions[1]!.mean_delta).toBe(0);
    plan.partial = { stage: "holdout_eval", baseline: [], candidate: [] };
    const holdout = projectStatistics(plan, round, undefined, 3, true).holdout;
    expect(holdout).toMatchObject({ planned_cases: 1, cases: [], comparisons: [{ paired_cases: 0 }] });
    expect(JSON.stringify(holdout)).not.toContain("unseen");
  });

  it("keeps historical scores but cannot recover exact full marks from old rounded values", () => {
    const { plan, report } = paired([[100, 100]], [[50, 50]]);
    delete plan.trials;
    expect(report().comparisons[0]).toMatchObject({
      paired_cases: 1, full_rate_delta_pp: null, mean_delta: -50,
      baseline: { full_rate: null, unknown_full_cases: 1, all_perfect_rate: null },
      candidate: { mean: 50, full_rate: 0, all_zero_rate: 0 },
    });
  });

  it("compares only completed checkpoints, keeping partial observations out of both denominators", () => {
    const { plan, round, report } = paired([[100, 100], [0, 0]], [[0, 0], [0, 20]]);
    const side = round.diagnostic_candidate!;
    plan.partial = { stage: "propose", baseline: [], candidate: [{ ...side, case_scores: [side.case_scores[0]!] }] };
    delete round.diagnostic_candidate;
    plan.trials!.pop();
    const stats = report();
    expect(stats.versions[1]).toMatchObject({ complete_cases: 1, scored_trials: 3, summary: null });
    expect(stats.comparisons[0]).toMatchObject({ paired_cases: 1, baseline: { mean: 100 }, candidate: { mean: 0 } });
    expect(stats.comparisons[0]!.baseline).not.toHaveProperty("score_by_attempt");
    expect(stats.cases![1]!.versions[1]).toMatchObject({ source: "ledger", scores: [0], statistics: null });
    plan.partial.candidate = [];
    expect(report().comparisons[0]).toMatchObject({ paired_cases: 0, baseline: null, candidate: null, mean_delta: null });
  });

  it("rejects duplicate and contradictory execution records and does not infer a holdout", () => {
    const { plan, round, report } = paired([[0, 0]], [[100, 0]]);
    const last = plan.trials!.at(-1)!;
    last.score = 1;
    expect(report().comparisons[0]!.paired_cases).toBe(0);
    last.score = 0;
    last.session_id = plan.trials!.at(-2)!.session_id;
    expect(report().cases![0]!.versions[1]).toMatchObject({ source: "conflict", statistics: null });
    const publicReport = projectStatistics(plan, round, undefined, 2, false);
    expect(publicReport.holdout).toBeNull();
    expect(JSON.stringify(publicReport)).not.toMatch(/unseen|session_id|case_id/);
  });
});
