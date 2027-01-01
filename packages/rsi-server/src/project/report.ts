import type { ExperimentRoundState, SideEvalOutput } from "../experiments/engine.js";
import type { externalReport } from "../experiments/external.js";
import { diagnosticCase } from "../experiments/diagnostic-feedback.js";
import { markdown, projectLosses, trialBudget, type EvaluationPlan } from "./evaluation.js";
import { MAX_MODEL_RETRIES } from "./recovery.js";
import { trialCounts } from "./trial-ledger.js";
import { usageTotals } from "../experiments/usage.js";
import { projectStatistics, type ReportPlan } from "./statistics.js";

/** Aggregate only. External work never creates an internal proof or grants access to candidate text. */
export function externalProjectScores(report: ReturnType<typeof externalReport>, split: EvaluationPlan["split"]) {
  const {scored, invalid, recorded = scored + invalid} = report.trial_progress;
  const side = (stats: {score_mean: number} | undefined, cases: number) =>
    stats ? {score:stats.score_mean, case_count:cases} : null;
  return {
    execution: "external", verified: false,
    ...(report.budget_warning && {budget_status:report.budget_status, budget_warning:report.budget_warning}),
    trial_counts: {recorded, scored, invalid:recorded - scored, interrupted:0, unconfirmed:0},
    diagnostic: {
      baseline: side(report.train.baseline, split.diagnostic.length),
      candidate: side(report.train.candidate, split.diagnostic.length),
    },
    holdout: {
      baseline: side(report.test.baseline, split.holdout.length),
      candidate: side(report.test.candidate, split.holdout.length),
    },
  };
}

function scores(side: SideEvalOutput | undefined, details: boolean) {
  if (!side) return null;
  return {
    score: side.metrics.score, tokens: side.metrics.tokens, excluded: side.data_coverage.excluded_sessions,
    tool_calls: side.case_scores.every(c => c.tool_calls !== undefined)
      ? side.case_scores.reduce((total, c) => total + c.tool_calls!, 0) : null,
    case_count: side.case_scores.length,
    ...(details ? {
      cases: side.case_scores.map(c => ({ case_id: c.case_id, score: c.score, runs: c.runs.map(r => r.score) })),
    } : {}),
  };
}

/** Review exposes scores and opaque checks, never tool arguments, responses or raw verifier messages. */
function reviewEvidence(side: SideEvalOutput | undefined, version: "baseline" | "candidate") {
  return side?.case_scores.map(item => {
    const { case_id, statistics, trials } = diagnosticCase(item, version);
    return { case_id, statistics, trials: trials.map(({ ref, score, feedback, omitted_tools }) => ({
      ref, score, quality: feedback.quality, checks: feedback.checks, issues: feedback.issues, omitted_tools,
    })) };
  });
}

/** Sum the ledger, including discarded candidates and failed model calls. */
function recordedUsage(plan: ReportPlan) {
  if (!plan.trials && !plan.recovery?.calls) return null;
  const trials = plan.trials ?? [];
  const graders = trials.flatMap(t => t.grader_tokens === undefined ? [] : [{ tokens: t.grader_tokens }]);
  return usageTotals([...trials, ...graders, ...(plan.recovery?.calls ?? [])]);
}

function selectedIndex(plan: ReportPlan, round: ExperimentRoundState) {
  return plan.recovery?.attempts.findIndex(a => a.candidate_hash === round.candidate_hash) ?? -1;
}

/** The polled overview needs counts and the live version, never the full ledger. */
export function verificationProgress(plan: EvaluationPlan | undefined, round: ExperimentRoundState) {
  if (!plan) return {};
  const selected = selectedIndex(plan, round);
  return {
    completed_trials: plan.completed, max_trials: plan.limit, recorded_usage: recordedUsage(plan),
    selected_attempt: selected < 0 ? null : selected + 1, diagnostic_policy: plan.recovery?.policy,
    diagnostic_attempts: plan.recovery?.attempts.map(({ score, reason }) => ({ score, reason })),
    model_retries: plan.recovery?.retries,
  };
}

/** Side-effect free. Never decides admission, selection, proof issuance or deployment. */
export function verificationReport(
  plan: ReportPlan, round: ExperimentRoundState, archived: ExperimentRoundState | undefined,
  repeats: number, access: "summary" | "scores" | "review",
) {
  const review = access === "review";
  const details = access !== "summary";
  const attempts = plan.recovery?.attempts ?? [];
  const selected = selectedIndex(plan, round);
  return {
    statistics: projectStatistics(plan, round, archived, repeats, review),
    trial_counts: plan.trials ? trialCounts(plan.trials) : null,
    // Old rounds only have per-stage measurements, with no reliable request count.
    ...(!plan.trials ? { stage_metrics: {
      diagnostic_baseline: round.diagnostic_baseline?.metrics, diagnose: round.diagnose_metrics,
      propose: round.propose_metrics, diagnostic_candidate: round.diagnostic_candidate?.metrics,
      holdout_baseline: round.holdout_baseline?.metrics, holdout_candidate: round.holdout_candidate?.metrics,
    } } : {}),
    token_usage: {
      total: recordedUsage(plan),
      trials: plan.trials ? usageTotals(plan.trials) : null,
      grader: plan.trials ? usageTotals(plan.trials.flatMap(t =>
        t.grader_tokens === undefined ? [] : [{ tokens: t.grader_tokens }])) : null,
      model: plan.recovery?.calls ? usageTotals(plan.recovery.calls) : null,
    },
    evaluation_failure: plan.evaluationFailure && {
      reason: plan.evaluationFailure.reason, stop_requested: plan.evaluationFailure.stop_requested,
      exit_code: plan.evaluationFailure.exit_code,
    },
    diagnostic_policy: plan.recovery?.policy,
    retry_trials: trialBudget(plan.split, repeats, !!plan.recovery).retry_trials,
    retries: plan.recovery?.retries ?? [], max_model_retries: plan.recovery ? MAX_MODEL_RETRIES : 0,
    retry_exhausted: plan.recovery?.exhausted, selected_attempt: selected < 0 ? null : selected + 1,
    attempts: attempts.map((attempt, i) => {
      if (!details) return { score: attempt.score, reason: attempt.reason };
      const saved = i === selected ? round : archived;
      return review && saved?.candidate_hash === attempt.candidate_hash
        ? { ...attempt, diagnosis: saved.diagnosis_summary, rationale: saved.propose_rationale,
            evidence: reviewEvidence(saved.diagnostic_candidate, "candidate"),
            ...(i !== selected ? { candidate: markdown(saved.candidate_bundle) } : {}) }
        : attempt;
    }),
    diagnostic: { baseline: scores(round.diagnostic_baseline, details), candidate: scores(round.diagnostic_candidate, details) },
    holdout: { baseline: scores(round.holdout_baseline, details), candidate: scores(round.holdout_candidate, details) },
    ...(details ? { regressions: projectLosses(round, plan) } : {}),
    ...(review ? {
      before: markdown(round.base_bundle), candidate: markdown(round.candidate_bundle),
      trials: plan.trials, evaluation_failure_scope: plan.evaluationFailure,
      model_calls: plan.recovery?.calls,
      findings: round.clusters ?? [], other_findings: archived?.clusters,
      baseline_evidence: reviewEvidence(round.diagnostic_baseline, "baseline"),
      candidate_evidence: reviewEvidence(round.diagnostic_candidate, "candidate"),
      repairs: round.propose_repairs, archived_repairs: archived?.propose_repairs,
    } : {}),
  };
}
