import { setTimeout as delay } from "node:timers/promises";
import { RsiError } from "@prismshadow/rsi-protocol";
import type { DiagnosticPolicy } from "../config.js";
import type { DiagnosticCluster, ExperimentRoundState, SideEvalOutput } from "../experiments/engine.js";
import { diagnosticCase } from "../experiments/diagnostic-feedback.js";
import { ModelCallError, ModelReplyError, type ModelCallMetrics } from "../experiments/model/client.js";
import { usage, type Usage } from "../experiments/usage.js";
import { markdown, PauseRequested } from "./evaluation.js";

const limits = {
  invalid_json: 2, invalid_clusters: 2, invalid_repairs: 2, invalid_skill: 2,
  unchanged_skill: 1, model_unavailable: 3,
};
type RetryReason = keyof typeof limits;
type Stage = "diagnose" | "propose";
type Retry = { stage: Stage; attempt: number; reason: RetryReason };
export type DiagnosticFailure = "diagnostic_regression" | "diagnosed_cases_not_improved" | "diagnostic_not_improved";

const instructions: Record<RetryReason, string> = {
  invalid_json: "Return a single valid JSON object matching the requested response format.",
  invalid_clusters: "Group failures again. Use existing diagnostic case_ids and matching trial refs. Report insufficient_evidence if the cause is unknown.",
  invalid_repairs: "For each repair supply an existing cluster_id, a nonempty change and expected_behavior.",
  invalid_skill: "Return a complete valid SKILL.md with the original name and frontmatter.",
  unchanged_skill: "The proposed SKILL.md repeats the baseline or a failed proposal. Make a different, targeted change.",
  model_unavailable: "The previous request could not complete. Retry the requested step.",
};

/** Additional model requests share a cap across both attempts, even across a pause. */
export const MAX_MODEL_RETRIES = 4;

export interface ModelAttempt {
  runtime_evidence?: ModelCallMetrics["runtime_evidence"];
  stage: Stage;
  attempt: number;
  retry: number;
  outcome: RetryReason | "ok" | "model_error";
  duration_ms: number;
  tokens: Usage | null;
}

export type TrainingSelection = "strict" | "aggregate";

export interface ProjectRecovery {
  policy: DiagnosticPolicy;
  selection?: TrainingSelection;
  retries: Retry[];
  calls?: ModelAttempt[];
  exhausted?: RetryReason;
  attempts: Array<{
    candidate_hash: string;
    score: number;
    reason?: DiagnosticFailure;
    cases: Array<{ case_id: string; baseline: number; candidate: number }>;
    diagnose_metrics?: ModelCallMetrics;
    propose_metrics?: ModelCallMetrics;
    tokens: SideEvalOutput["metrics"]["tokens"];
    duration_ms?: number | null;
  }>;
}

export interface RecoveryContext {
  recovery: ProjectRecovery;
  previous?: ExperimentRoundState;
  emit: (event: string, data: Record<string, unknown>) => void;
  pausing: () => boolean;
  recorded?: () => void;
}

function recordAttempt(recovery: ProjectRecovery, round: ExperimentRoundState, reason?: DiagnosticFailure) {
  const before = new Map(round.diagnostic_baseline!.case_scores.map(c => [c.case_id, c.score]));
  const after = round.diagnostic_candidate!;
  recovery.attempts.push({
    candidate_hash: round.candidate_hash!, score: after.metrics.score, reason,
    cases: after.case_scores.map(c => ({ case_id: c.case_id, baseline: before.get(c.case_id)!, candidate: c.score })),
    diagnose_metrics: round.diagnose_metrics, propose_metrics: round.propose_metrics,
    tokens: after.metrics.tokens, duration_ms: after.metrics.duration_ms,
  });
}

/** Only fully evaluated proposals count. A model error during revision can leave just the first one. */
export function chooseCandidate(
  { recovery, previous }: RecoveryContext, round: ExperimentRoundState, issue?: DiagnosticFailure,
) {
  if (!recovery.exhausted) recordAttempt(recovery, round, issue);
  if (issue && recovery.attempts.length === 1) return { action: "retry", reason: issue } as const;

  const reason = recovery.exhausted ?? issue;
  if (reason) {
    if (recovery.policy !== "observe") return { action: "reject", reason } as const;
    // On two misses, rank the frozen diagnostic results only. A tie keeps the earlier proposal.
    if (previous?.diagnostic_candidate && (!round.diagnostic_candidate ||
        previous.diagnostic_candidate.metrics.score >= round.diagnostic_candidate.metrics.score)) {
      return { action: "select", candidate: previous } as const;
    }
    if (!round.diagnostic_candidate) return { action: "reject", reason } as const;
  }
  return { action: "select", candidate: round } as const;
}

export function validateClusters(clusters: DiagnosticCluster[], baseline: SideEvalOutput) {
  const known = new Set(baseline.case_scores.map(c => c.case_id));
  const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const invalid = () => new ModelReplyError("invalid_clusters", "Diagnosis did not identify valid diagnostic cases.");
  if (!Array.isArray(clusters) || (!clusters.length && baseline.metrics.score < 100)) throw invalid();
  const ids = new Set<string>();
  for (const cluster of clusters) {
    if (!nonempty(cluster?.cluster_id) || ids.has(cluster.cluster_id) ||
        !nonempty(cluster.label) || !nonempty(cluster.evidence_summary) ||
        !Array.isArray(cluster.case_ids) || !cluster.case_ids.length || cluster.case_ids.some(id => !known.has(id))) {
      throw invalid();
    }
    ids.add(cluster.cluster_id);
  }
}

function feedback(ctx: RecoveryContext, retry?: Retry) {
  const { previous } = ctx;
  if (!previous && !retry) return undefined;
  // Explicit allowlist: neither holdout cases nor the experiment state belong in a model prompt.
  const first = ctx.recovery.attempts[0];
  return {
    instruction: retry ? instructions[retry.reason] : "Reconsider the previous failure and revise the Skill.",
    previous: previous && {
      reason: first?.reason, diagnosis: previous.diagnosis_summary, clusters: previous.clusters,
      repairs: previous.propose_repairs, skill: markdown(previous.candidate_bundle),
      cases: first?.cases.map(item => {
        const evidence = previous.diagnostic_candidate?.case_scores.find(c => c.case_id === item.case_id);
        if (!evidence) return item;
        const { statistics, trials } = diagnosticCase(evidence, "candidate");
        const grader_feedback = [...new Set(trials.flatMap(t => t.feedback.detail ? [t.feedback.detail.slice(0, 512)] : []))];
        return { ...item, statistics, trials, grader_feedback };
      }),
    },
  };
}

export type RetryFeedback = ReturnType<typeof feedback>;

export class ModelRetriesExhausted extends Error {
  constructor(readonly reason: RetryReason) { super(instructions[reason]); }
}

function retryReason(err: unknown): RetryReason | undefined {
  if (err instanceof ModelReplyError) return err.reason;
  if (err instanceof RsiError && err.code === "skill_invalid_format") {
    const reason = err.details?.reason;
    return reason === "unchanged_skill" || reason === "invalid_repairs" ? reason : "invalid_skill";
  }
  return undefined;
}

/** Only wraps inference and validation. A scored task is never submitted from here. */
export async function requestModel<T>(
  ctx: RecoveryContext | undefined, stage: Stage,
  request: (feedback: RetryFeedback, report: (metrics?: ModelCallMetrics) => void) => Promise<T>,
): Promise<T> {
  if (!ctx) return request(undefined, () => {});
  const { attempts, retries } = ctx.recovery;
  const attempt = attempts.length + 1;
  let last = retries.findLast(r => r.stage === stage && r.attempt === attempt);
  for (;;) {
    if (ctx.pausing()) throw new PauseRequested();
    const started = Date.now();
    let metrics: ModelCallMetrics | undefined;
    const retry = retries.filter(r => r.attempt === attempt && r.stage === stage).length;
    const record = (outcome: ModelAttempt["outcome"]) => {
      const t = metrics?.tokens;
      (ctx.recovery.calls ??= []).push({
        ...(metrics?.runtime_evidence ? { runtime_evidence: metrics.runtime_evidence } : {}),
        stage, attempt, retry, outcome, duration_ms: metrics?.duration_ms ?? Math.max(0, Date.now() - started),
        tokens: usage(t?.input, t?.output, t?.cached_input) ?? null,
      });
      ctx.recorded?.();
    };
    let value: T;
    try {
      value = await request(feedback(ctx, last), m => { metrics = m; });
    } catch (err) {
      const reason = retryReason(err);
      if (err instanceof ModelCallError) metrics ??= err.metrics;
      record(reason ?? "model_error");
      if (!reason) throw err;
      const count = retries.filter(r => r.reason === reason).length;
      if (count >= limits[reason] || retries.length >= MAX_MODEL_RETRIES) throw new ModelRetriesExhausted(reason);
      last = { stage, attempt, reason };
      retries.push(last);
      ctx.emit("model.retry", { ...last, retry: retries.length });
      if (reason === "model_unavailable") await delay(500 * 2 ** count);
      continue;
    }
    record("ok");
    return value;
  }
}
