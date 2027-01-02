// Historical reports can include model accounting. These types never initiate a call.
import type { CodexRuntimeEvidence } from "@prismshadow/rsi-protocol";
import type { DiagnosticPolicy } from "../config.js";
import type { SideEvalOutput } from "../experiments/engine.js";
import type { Usage } from "../experiments/usage.js";

export interface ModelCallMetrics {
  runtime_evidence?: CodexRuntimeEvidence;
  duration_ms?: number;
  tokens?: Usage;
}

type RetryReason = "invalid_json" | "invalid_clusters" | "invalid_repairs" | "invalid_skill"
  | "unchanged_skill" | "model_unavailable";
type Stage = "diagnose" | "propose";
type Retry = { stage: Stage; attempt: number; reason: RetryReason };
export type DiagnosticFailure = "diagnostic_regression" | "diagnosed_cases_not_improved" | "diagnostic_not_improved";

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
