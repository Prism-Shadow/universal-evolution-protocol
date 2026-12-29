import { RsiError, type CodexRuntimeEvidence } from "@prismshadow/rsi-protocol";
import type { EvaluationPlan } from "./evaluation.js";
import { usage, type Usage } from "../experiments/usage.js";

const failures = [
  "agent_setup_timeout", "agent_setup_failed", "execution_timeout", "execution_failed",
  "grading_failed", "missing_trajectory", "runtime_mismatch", "duplicate_session",
  "incomplete_result", "evaluation_unconfirmed",
] as const;
export type TrialFailure = typeof failures[number];

export interface TrialOutcome {
  runtime_evidence?: CodexRuntimeEvidence;
  grader_runtime?: CodexRuntimeEvidence;
  trial_id: string;
  session_id?: string;
  score: number | null;
  /** Normalized 0–100 value before rounding. Reporting only, never used to authorize a write. */
  unrounded_score?: number;
  failure?: TrialFailure;
  duration_ms?: number;
  tokens?: Usage;
  /** Omitted for deterministic verifiers. Null means a grader ran without reporting usage. */
  grader_tokens?: Usage | null;
  evidence_digest?: string;
}

export interface TrialScope {
  case_id: string;
  split: "diagnostic" | "holdout";
  side: "baseline" | "candidate";
  attempt: number;
  version: string;
}

export interface TrialRecord extends TrialScope, TrialOutcome {
  status: "scored" | "invalid" | "interrupted" | "unconfirmed";
}

export interface EvaluationFailure extends TrialScope {
  reason: TrialFailure;
  exit_code?: number;
  stop_requested: boolean;
}

/** A known terminal failure must not be handled as a lost transport response. */
export class TrialError extends RsiError {
  constructor(readonly reason: TrialFailure, readonly exitCode?: number) {
    super("source_unavailable", "Evaluation failed (" + reason + ").", {
      phase: "eval", retryable: false, details: { reason, ...(exitCode !== undefined ? { exit_code: exitCode } : {}) },
    });
  }
}

export function evaluationUnconfirmed(error: unknown) {
  return (error instanceof Error && error.name === "TimeoutError") ||
    (error instanceof RsiError && error.code === "source_unavailable" && error.retryable) ||
    (error instanceof TypeError && error.message === "fetch failed");
}

export function interrupted(exitCode?: number) {
  return exitCode === 130 || exitCode === 143;
}

/** Audit observations are separate from the complete case results used for scoring and proofs. */
export function trialRecorder(
  plan: EvaluationPlan, scope: TrialScope, emit: (event: string, data: Record<string, unknown>) => void,
) {
  const saved = new Set((plan.trials ?? []).filter(t => t.case_id === scope.case_id && t.split === scope.split &&
    t.side === scope.side && t.attempt === scope.attempt && t.version === scope.version).map(t => t.trial_id));
  const measured = (t?: Usage | null) => usage(t?.input, t?.output, t?.cached_input);
  return (observation: TrialOutcome) => {
    const { trial_id, session_id, score, duration_ms, tokens, grader_tokens, evidence_digest } = observation;
    if (saved.has(trial_id)) return;
    const valid = typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 100;
    const failure = observation.failure === undefined && valid ? undefined :
      observation.failure && failures.includes(observation.failure) ? observation.failure : "incomplete_result";
    const status = failure === "evaluation_unconfirmed" ? "unconfirmed" : failure ? "invalid" : "scored";
    // A custom driver may attach arbitrary output. Persist only the audit fields and the server's scope.
    const raw = observation.unrounded_score;
    const record: TrialRecord = {
      ...scope, trial_id, session_id, status, failure, score: failure ? null : score,
      ...(observation.runtime_evidence ? { runtime_evidence: observation.runtime_evidence } : {}),
      ...(observation.grader_runtime ? { grader_runtime: observation.grader_runtime } : {}),
      ...(!failure && typeof raw === "number" && raw >= 0 && raw <= 100 &&
        (raw === score || Math.round(raw * 100) / 100 === score) ? { unrounded_score: raw } : {}),
      duration_ms: duration_ms !== undefined && Number.isFinite(duration_ms) && duration_ms >= 0 ? duration_ms : undefined,
      tokens: measured(tokens), grader_tokens: grader_tokens === undefined ? undefined : measured(grader_tokens) ?? null,
      evidence_digest: evidence_digest && /^[a-f0-9]{64}$/.test(evidence_digest) ? evidence_digest : undefined,
    };
    saved.add(record.trial_id);
    (plan.trials ??= []).push(record);
    emit("trial.recorded", { split: scope.split, side: scope.side, attempt: scope.attempt, status });
    return record;
  };
}

export function trialCounts(trials: TrialRecord[]) {
  const counts = { recorded: trials.length, scored: 0, invalid: 0, interrupted: 0, unconfirmed: 0 };
  for (const trial of trials) counts[trial.status]++;
  return counts;
}
