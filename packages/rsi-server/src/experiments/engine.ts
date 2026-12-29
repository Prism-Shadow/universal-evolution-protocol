import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computeSkillBundleSha256,
  computeTargetEvidenceSha256,
  DOMAIN_NAMES,
  extractMarkdownSections,
  extractTargetValue,
  RsiError,
  validateAndDecodeSkillBundle,
  verifyTargetProof,
  verifyVerificationProof,
  type BindingVersion,
  type CandidateBinding,
  type EvalEnvironment,
  type EvalRunResult,
  type EvalWorkspaceDiff,
  type EvalWorkspaceFileOutput,
  type GatePolicy,
  type HarnessInfo,
  type ProofDataCoverage,
  type ProofMetrics,
  type ProofOverride,
  type ProofRef,
  type ProofRuntime,
  type PublishGrant,
  type SkillBundle,
  type SkillBundleFile,
  type SkillsPushResponse,
  type TargetAsset,
  type TargetChange,
  type TargetDescriptor,
  type TargetKind,
  type TargetOperationType,
  type VerificationProof,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import type {
  BenchmarkCaseSummary,
  BenchmarkSplit,
  BenchmarkStore,
  BenchmarkSummary,
} from "../benchmarks/store.js";
import { checkSkillSection, isSkillSection, pullScopedSkill } from "./scoped-skill.js";
import { previewSession, supportsPreview, type PreviewRef } from "../client/live-sessions.js";
import { getBoundAdapterInfo, type AdapterClient } from "../client/adapter-client.js";
import type { ConsoleAuthContext } from "../http/console-auth.js";
import { ConsoleError } from "../http/console-auth.js";
import { errorCodeOf, recordAudit, targetReplicaView } from "../http/shared.js";
import {
  isParetoImproved,
  issuePublishGrant,
  issueTargetProof,
  targetGateDigest,
  issueVerificationProof,
  type CaseScoreComparison,
} from "../proof/issuer.js";
import type { ProofKeyStore } from "../proof/key-store.js";
import type { RsiIngestService } from "../service/ingest.js";
import { sendTargetWrite } from "../service/target-write.js";
import type { RsiRepo } from "../store/repo.js";
import type {
  RsiExperimentRow, RsiExperimentRunRow, RsiSourceRow, UpdateTargetVersionVerificationInput,
} from "../store/types.js";
import { BUNDLED_OPTIMIZERS, DEFAULT_EXPERIMENT_ALGORITHM, SKILLOPT_EXPERIMENT_ALGORITHM, isAlgorithmName } from "./algorithms.js";
import {
  conflict, evaluateProject, markdown, PauseRequested, projectBundle, projectComplete,
  evaluationPlan, projectLosses, projectPlan, recordedRuntimeIssue, runtimeEvidenceIssue, trialBudget, type EvaluationPlan, type ProjectPlan,
} from "../project/evaluation.js";
import {
  evidenceDigest,
  parseEvalConcurrency,
  prepareVerification,
  resolveEvalConcurrency,
  verificationPolicy,
  type VerificationMode,
} from "./verification.js";
import { verificationProgress, verificationReport } from "../project/report.js";
import { assertTaskDigests } from "../project/checks.js";
import { RunEventBus, type RunEventRecord } from "./events.js";
import type { ModelCallMetrics } from "./model/client.js";
import type { DiagnosticPolicy } from "../config.js";
import type { TrialEvidence } from "./diagnostic-feedback.js";
import { externalReport, externalSettings, recordExternal } from "./external.js";
import { activeUntil, handoffFor, makeHandoff, requireActive, type Handoff } from "./handoff.js";
import { trialProgress } from "./trial-progress.js";
import type { TrialOutcome } from "../project/trial-ledger.js";
import { repairable, type Attribution } from "./diagnostic-attribution.js";
import {
  chooseCandidate, MAX_MODEL_RETRIES, ModelRetriesExhausted, requestModel, validateClusters,
  type DiagnosticFailure, type RecoveryContext, type RetryFeedback, type TrainingSelection,
} from "../project/recovery.js";

export type ExperimentStage = "diagnose_eval" | "diagnose" | "propose" | "holdout_eval" | "auto";
export type StageSlotName = "diagnose_eval" | "diagnose" | "propose" | "holdout_eval";

export interface DiagnosticCluster {
  cluster_id: string;
  label: string;
  severity: "high" | "medium" | "low";
  case_ids: string[];
  evidence_summary: string;
  attribution?: Attribution;
}

export interface ProposalRepair {
  cluster_id: string;
  change: string;
  expected_behavior: string;
}

export interface SideEvalOutput {
  agent_state_version: string;
  case_scores: Array<{
    case_id: string;
    score: number;
    cost: number | null;
    duration_ms: number;
    tool_calls?: number;
    /** Diagnostic evidence for initial and corrective diagnosis. Never collected on holdout. */
    harbor_evidence?: TrialEvidence[];
    runs: Array<{
      score: number;
      cost: number | null;
      duration_ms: number;
      session_id: string;
      run_id?: string;
      target_run?: {
        actual_binding: EvalRunResult["actual_binding"];
        target_evidence: EvalRunResult["target_evidence"];
        target_evidence_sha256: EvalRunResult["target_evidence_sha256"];
      };
      diagnostic?: {
        final_output: string | null;
        grader_reason: string | null;
        mounted_skill_sha256: string | null;
        target_evidence?: EvalRunResult["target_evidence"];
      };
      workspace_diff?: EvalWorkspaceDiff;
    }>;
  }>;
  metrics: ProofMetrics;
  data_coverage: ProofDataCoverage;
  summary_title?: string;
  summary?: string;
}

export interface EvaluationContext {
  experiment: RsiExperimentRow;
  source: RsiSourceRow;
}

export interface SeedSessionEvidence {
  session_id: string;
  status: string;
  started_at: string;
  updated_at: string;
  record_count: number;
  tool_calls: Array<{ name: string; is_error?: boolean; output_preview?: string }>;
  messages_tail: Array<{ role: string; text: string }>;
  token_usage?: { input_tokens: number; output_tokens: number };
}

export interface ExperimentDrivers {
  recheckDemo?: () => { image: string; model: string; timeoutMs: number };
  /** Read-only readiness check before consuming a fresh round. Custom evaluators opt in. */
  checkEvaluation?: (ctx: EvaluationContext & { info?: HarnessInfo }) => Promise<void>;
  evaluateSide: (ctx: EvaluationContext & {
    round: number;
    splitName: "diagnostic" | "holdout";
    side: "baseline" | "candidate";
    cases: readonly BenchmarkCaseSummary[];
    skillBundle: SkillBundle | null;
    baseBinding?: BindingVersion;
    candidateBinding?: CandidateBinding;
    baseAsset?: TargetAsset;
    concurrency?: number;
    onCaseDone?: (caseId: string, score: number) => void;
    /** One terminal observation. It is never a substitute for the complete side result. */
    onTrial?: (outcome: TrialOutcome) => void;
  }) => Promise<SideEvalOutput>;
  diagnoseDefects: (ctx: EvaluationContext & {
    round: number;
    baselineEval: SideEvalOutput;
    currentSkill?: string;
    onModelMetrics?: (metrics?: ModelCallMetrics) => void;
    seedSessions?: readonly SeedSessionEvidence[];
    projectExcerpts?: string[];
    retryFeedback?: RetryFeedback;
  }) => Promise<{
    clusters: DiagnosticCluster[];
    summary: string;
    input_summary?: string;
    raw_reply?: string;
    metrics?: ModelCallMetrics;
  }>;
  proposeCandidate: (ctx: EvaluationContext & {
    round: number;
    baseBundle: SkillBundle | null;
    baseAsset?: TargetAsset;
    baseTarget?: TargetDescriptor;
    projectExcerpts?: string[];
    retryFeedback?: RetryFeedback;
    baseValue?: unknown;
    preserve?: string[];
    onModelMetrics?: (metrics?: ModelCallMetrics) => void;
    clusters: readonly DiagnosticCluster[];
  }) => Promise<{
    skill_bundle?: SkillBundle;
    target_change?: TargetChange;
    rationale: string;
    repairs?: ProposalRepair[];
    input_summary?: string;
    raw_reply?: string;
    metrics?: ModelCallMetrics;
  }>;
}

export interface ExperimentRoundState {
  round: number;
  status: string;
  stages: Record<StageSlotName, { status: string; updated_at?: string; error?: string }>;
  diagnostic_baseline?: SideEvalOutput;
  clusters?: DiagnosticCluster[];
  diagnosis_summary?: string;
  diagnose_input_summary?: string;
  diagnose_raw_reply?: string;
  diagnose_metrics?: ModelCallMetrics;
  base_version_num?: number;
  base_version_tag?: string;
  base_hash?: string;
  base_binding?: BindingVersion;
  base_asset?: TargetAsset;
  base_value?: unknown;
  base_bundle?: SkillBundle | null;
  candidate_version_num?: number;
  candidate_version_tag?: string;
  candidate_bundle?: SkillBundle;
  candidate_binding?: CandidateBinding;
  candidate_asset?: TargetAsset;
  candidate_value?: unknown;
  candidate_hash?: string;
  candidate_diff?: { added: string[]; modified: string[]; removed: string[] };
  propose_rationale?: string;
  propose_input_summary?: string;
  propose_raw_reply?: string;
  propose_repairs?: ProposalRepair[];
  propose_metrics?: ModelCallMetrics;
  diagnostic_candidate?: SideEvalOutput;
  holdout_binding?: string;
  holdout_baseline?: SideEvalOutput;
  holdout_candidate?: SideEvalOutput;
  case_comparisons?: CaseScoreComparison[];
  delta?: { score: number; cost_usd?: number | null; duration_ms?: number | null };
  regressions?: Array<{ case_id: string; baseline_score: number; candidate_score: number }>;
  pareto_improved?: boolean;
  gate_status?: "inconclusive" | "pending" | "approved" | "rejected" | "overridden";
  gate_reasons?: string[];
  comparability_warnings?: string[];
  verification_proof?: VerificationProof;
  target_proof_ref?: ProofRef;
  publish_grant?: PublishGrant;
  write_receipt?: WriteReceipt;
  legacy_push?: {
    proof_sha256: string;
    rollout_stage: "canary" | "full";
    response: SkillsPushResponse;
    retired_request_ids: string[];
  };
  deployed?: {
    backup_id?: string;
    restore_ref?: string;
    request_id: string;
    deployed_at: string;
    override: boolean;
  };
}

interface OptimizerBinding {
  model_id: string;
  wire_api: "chat" | "responses";
  endpoint_digest: string;
}

function optimizerSummary(optimizer?: OptimizerBinding, runtime?: ProofRuntime) {
  return optimizer ? {
    optimizer_model_id: optimizer.model_id,
    optimizer_wire_api: optimizer.wire_api,
    ...(runtime && { runtime }),
  } : {};
}

export interface ExperimentState {
  execution?: "external";
  train_runs_per_case?: number;
  canvas_id?: string;
  target_version?: string;
  initial_scoped_binding?: BindingVersion;
  project?: ProjectPlan;
  /** Console plans are separately confirmed for each round. They have no local directory grant. */
  verification_mode?: VerificationMode;
  verifications?: Record<string, EvaluationPlan>;
  handoffs?: Record<number, Handoff>;
  /** Named diagnose/propose implementation. Missing on experiments created before algorithms existed. */
  algorithm?: string;
  algorithm_version?: string;
  requested_algorithm?: string;
  /** Runner binding only. Never store provider URLs, keys or local paths. */
  isolated_harbor?: { codex_version: string | null; optimizer?: OptimizerBinding };
  /** Baseline Skill bundle supplied directly at experiment creation. */
  seeded_skill_bundle?: SkillBundle;
  /** Stored session IDs supplied as diagnostic evidence for this experiment. */
  seed_session_ids?: string[];
  seed_previews?: PreviewRef[];
  rounds: Record<string, ExperimentRoundState>;
  /** Snapshots superseded by a rerun, indexed by the run that replaced them. */
  superseded?: Record<string, ExperimentRoundState>;
  /** Per-experiment split snapshot; the benchmark-level split is only the initial template. */
  split?: BenchmarkSplit;
  target_trigger_cases?: string[];
  strict_skill?: boolean;
  concurrency?: number;
}

export interface CaseRunWorkspaceDiff {
  exp_id: string;
  round: number;
  split: "diagnostic" | "holdout";
  side: "baseline" | "candidate";
  run_index: number;
  session_id: string;
  changed_paths: string[];
  removed_paths: string[];
  output_files: EvalWorkspaceFileOutput[];
}

type EvalSlotKey =
  "holdout_candidate" | "holdout_baseline" | "diagnostic_candidate" | "diagnostic_baseline";

const CASE_DIFF_SLOT_ORDER: readonly EvalSlotKey[] = [
  "holdout_candidate",
  "holdout_baseline",
  "diagnostic_candidate",
  "diagnostic_baseline",
];

function parseEvalSlot(key: EvalSlotKey): {
  split: "diagnostic" | "holdout";
  side: "baseline" | "candidate";
} {
  const [split, side] = key.split("_") as ["diagnostic" | "holdout", "baseline" | "candidate"];
  return { split, side };
}

function slotMatchesFilter(
  key: EvalSlotKey,
  split?: "diagnostic" | "holdout",
  side?: "baseline" | "candidate",
): boolean {
  const parsed = parseEvalSlot(key);
  if (split !== undefined && parsed.split !== split) return false;
  if (side !== undefined && parsed.side !== side) return false;
  return true;
}

export interface ExperimentEngineDeps {
  repo: RsiRepo;
  ingest?: Pick<RsiIngestService, "readSessionRecords">;
  benchmarks: BenchmarkStore;
  proofKeys: ProofKeyStore;
  adapterClient: AdapterClient;
  eventBus: RunEventBus;
  now: () => Date;
  /** Process-wide drivers. Algorithm `default` uses these, including an external module when that is how the server was started. */
  drivers?: Partial<ExperimentDrivers>;
  defaultTrainingSelection?: TrainingSelection;
  bundledAlgorithms?: ReadonlySet<string>;
  moduleVersion?: string;
  /**
   * Extra diagnose/propose implementations. Evaluation stays on `drivers`.
   * A key named `default` is ignored so unspecified experiments keep today's drivers.
   */
  algorithms?: Readonly<Record<string, Partial<ExperimentDrivers>>>;
  codexModel?: string;
  isolatedHarbor?: { model: string; codexVersion?: string; optimizer?: OptimizerBinding };
  diagnosticPolicy?: DiagnosticPolicy;
  evalConcurrency?: number;
}

const MAX_RUNS_PER_CASE = 50;

const VALID_STAGES: readonly ExperimentStage[] = [
  "diagnose_eval",
  "diagnose",
  "propose",
  "holdout_eval",
  "auto",
];

export const AUTO_STAGE_ORDER: readonly StageSlotName[] = [
  "diagnose_eval",
  "diagnose",
  "propose",
  "holdout_eval",
];

export function inferTargetIdentity(input: {
  skill_name?: string;
  target_id?: string;
  target_kind?: TargetKind;
  binding_id?: string;
  scope?: string;
  operation?: TargetOperationType;
}): {
  skillName: string;
  targetKind: TargetKind;
  targetId: string;
  bindingId: string;
  scope: string;
  operation: TargetOperationType;
} {
  const scope = input.scope ?? "default";
  if (input.target_id !== undefined && input.target_id !== "") {
    const targetId = input.target_id;
    let targetKind: TargetKind = input.target_kind ?? "skill";
    let bindingId = input.binding_id ?? "";
    let operation: TargetOperationType = input.operation ?? "bind_artifact";

    if (targetId.startsWith("loop:")) {
      targetKind = input.target_kind ?? "loop";
      bindingId = input.binding_id ?? "loop_config";
      operation = input.operation ?? "set_parameter";
    } else if (targetId.startsWith("prompt:")) {
      targetKind = input.target_kind ?? "prompt";
      const rest = targetId.slice("prompt:".length);
      bindingId = input.binding_id ?? (rest.split("#")[0] || "system");
      operation = input.operation ?? "replace_text";
    } else if (targetId.startsWith("skill:")) {
      targetKind = input.target_kind ?? "skill";
      const rest = targetId.slice("skill:".length);
      bindingId = input.binding_id ?? (rest.split("#")[0] || rest);
      operation =
        input.operation ?? (targetId.includes("#") ? "replace_text" : "bind_artifact");
    } else {
      bindingId = input.binding_id ?? targetId;
    }

    const skillName =
      input.skill_name !== undefined && input.skill_name !== ""
        ? input.skill_name
        : targetKind === "skill"
          ? bindingId
          : targetId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);

    return {
      skillName,
      targetKind,
      targetId,
      bindingId,
      scope,
      operation,
    };
  }

  const skillName = input.skill_name ?? "unknown_skill";
  return {
    skillName,
    targetKind: input.target_kind ?? "skill",
    targetId: `skill:${skillName}`,
    bindingId: input.binding_id ?? skillName,
    scope,
    operation: input.operation ?? "bind_artifact",
  };
}

const STAGE_REQUIRED_DRIVERS: Record<StageSlotName, readonly (keyof ExperimentDrivers)[]> = {
  diagnose_eval: ["evaluateSide"],
  diagnose: ["diagnoseDefects"],
  propose: ["proposeCandidate", "evaluateSide"],
  holdout_eval: ["evaluateSide"],
};

function emptyRoundState(round: number): ExperimentRoundState {
  return {
    round,
    status: "pending",
    stages: {
      diagnose_eval: { status: "pending" },
      diagnose: { status: "pending" },
      propose: { status: "pending" },
      holdout_eval: { status: "pending" },
    },
  };
}

/** A failed or interrupted round cannot retain a deployable approval. */
export function markRoundFailed(round: ExperimentRoundState): void {
  round.status = "failed";
  delete round.gate_status;
  delete round.gate_reasons;
  delete round.verification_proof;
  delete round.target_proof_ref;
}

/** Rebuild from the upstream inputs only. Failed or interrupted retries must not retain approval. */
function prepareStage(
  state: ExperimentState,
  round: number,
  stage: StageSlotName,
  runId: string,
): ExperimentRoundState {
  const key = String(round);
  const prior = state.rounds[key] ?? emptyRoundState(round);
  if (shouldArchiveAttempt(prior, stage)) {
    (state.superseded ??= {})[runId] = prior;
  }
  const next = emptyRoundState(round);
  // Copy only completed upstream stages. Never share mutable stage slots with the archive.
  for (const slot of AUTO_STAGE_ORDER) {
    if (slot === stage) break;
    next.stages[slot] = { ...prior.stages[slot] };
  }
  if (stage !== "diagnose_eval") {
    next.diagnostic_baseline = prior.diagnostic_baseline;
    next.base_version_num = prior.base_version_num;
    next.base_version_tag = prior.base_version_tag;
    next.base_binding = prior.base_binding;
    next.base_hash = prior.base_hash;
    next.base_bundle = prior.base_bundle;
    next.base_asset = prior.base_asset;
    next.base_value = prior.base_value;
  }
  if (stage === "propose" || stage === "holdout_eval") {
    next.clusters = prior.clusters;
    next.diagnosis_summary = prior.diagnosis_summary;
    next.diagnose_input_summary = prior.diagnose_input_summary;
    next.diagnose_raw_reply = prior.diagnose_raw_reply;
    next.diagnose_metrics = prior.diagnose_metrics;
  }
  if (stage === "holdout_eval") {
    next.candidate_version_num = prior.candidate_version_num;
    next.candidate_version_tag = prior.candidate_version_tag;
    next.candidate_bundle = prior.candidate_bundle;
    next.candidate_binding = prior.candidate_binding;
    next.candidate_asset = prior.candidate_asset;
    next.candidate_value = prior.candidate_value;
    next.candidate_hash = prior.candidate_hash;
    next.candidate_diff = prior.candidate_diff;
    next.propose_rationale = prior.propose_rationale;
    next.propose_input_summary = prior.propose_input_summary;
    next.propose_raw_reply = prior.propose_raw_reply;
    next.propose_repairs = prior.propose_repairs;
    next.propose_metrics = prior.propose_metrics;
    next.diagnostic_candidate = prior.diagnostic_candidate;
  }
  next.status = "running";
  state.rounds[key] = next;
  return next;
}

/**
 * Archive a round only when this stage would discard work it already recorded.
 * Continuing an auto run into the next stage must not snapshot the upstream result.
 */
function shouldArchiveAttempt(prior: ExperimentRoundState, stage: StageSlotName): boolean {
  if (stage === "holdout_eval") return prior.holdout_candidate !== undefined;
  if (stage === "propose") {
    return prior.candidate_hash !== undefined || prior.propose_rationale !== undefined;
  }
  if (stage === "diagnose") {
    return prior.diagnosis_summary !== undefined || prior.diagnose_raw_reply !== undefined;
  }
  return prior.diagnostic_baseline !== undefined || prior.candidate_hash !== undefined;
}

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Only complete, perfect observations can justify stopping without a candidate. */
function noChangeNeeded(round: ExperimentRoundState, ids: readonly string[], repeats: number): boolean {
  const baseline = round.diagnostic_baseline;
  if (round.clusters?.length !== 0 || !ids.length || baseline?.metrics.score !== 100) return false;
  evidenceScores("diagnostic", ids, repeats)(baseline);
  return baseline.case_scores.every((item) => item.runs.every((run) => run.score === 100));
}

/** A problem with performance is recoverable. Incomplete evidence is not. */
function diagnosticFailure(
  baseline: SideEvalOutput,
  candidate: SideEvalOutput,
  clusters: readonly DiagnosticCluster[],
  strict = false,
  gatePolicy: GatePolicy = "score_strict",
) {
  const after = new Map(candidate.case_scores.map((item) => [item.case_id, item.score]));
  const affected = new Set(clusters.flatMap((cluster) => cluster.case_ids));
  let diagnosed = false;
  let improved = false;
  let regressed = false;
  for (const { case_id, score } of baseline.case_scores) {
    const current = after.get(case_id);
    if (current === undefined || !Number.isFinite(current)) {
      throw new ConsoleError(409, "stage_precondition_failed", "Incomplete or inconsistent diagnostic evidence.");
    }
    if (current < score) regressed = true;
    if (affected.has(case_id) && score < 100) {
      diagnosed = true;
      if (current > score) improved = true;
    }
  }
  if (regressed) return "diagnostic_regression";
  if (diagnosed && !improved) return "diagnosed_cases_not_improved";
  const progressed = gatePolicy === "pareto"
    ? isParetoImproved(baseline.metrics, candidate.metrics)
    : candidate.metrics.score > baseline.metrics.score;
  if ((strict || gatePolicy === "pareto" || baseline.metrics.score < 100) && !progressed) {
    return "diagnostic_not_improved";
  }
}

export function assertDiagnosticProgress(
  baseline: SideEvalOutput,
  candidate: SideEvalOutput,
  clusters: readonly DiagnosticCluster[],
  strict = false,
  gatePolicy: GatePolicy = "score_strict",
): void {
  if (diagnosticFailure(baseline, candidate, clusters, strict, gatePolicy)) {
    throw new ConsoleError(
      409,
      "stage_precondition_failed",
      "Candidate did not improve the diagnosed cases without regressions. Revise it before holdout.",
    );
  }
}

/** Both sides of a comparison share the same session and run ID sets. */
function evidenceScores(
  split: "diagnostic" | "holdout", ids: readonly string[], repeats: number,
  exclude: readonly (SideEvalOutput | undefined)[] = [], raw = false,
) {
  const sessions = new Set<string>();
  const runs = new Set<string>();
  for (const side of exclude) {
    for (const item of side?.case_scores ?? []) {
      for (const run of item.runs) {
        sessions.add(run.session_id);
        runs.add(run.run_id ?? run.session_id);
      }
    }
  }
  const fail = (): never => {
    throw new ConsoleError(409, "stage_precondition_failed", `Incomplete or inconsistent ${split} evidence.`);
  };
  const mean = (scores: number[]) => {
    const value = scores.reduce((sum, score) => sum + score, 0) / scores.length;
    return raw ? value : Math.round(value * 100) / 100;
  };
  return function scores(side: SideEvalOutput) {
    const remaining = new Set(ids);
    if (!remaining.size || remaining.size !== ids.length) fail();
    for (const item of side.case_scores) {
      if (!remaining.delete(item.case_id) || item.runs.length !== repeats) fail();
      for (const run of item.runs) {
        const id = run.run_id ?? run.session_id;
        if (!id?.trim() || runs.has(id) || !run.session_id?.trim() || sessions.has(run.session_id)) fail();
        if (!Number.isFinite(run.score) || run.score < 0 || run.score > 100) fail();
        sessions.add(run.session_id);
        runs.add(id);
      }
      if (mean(item.runs.map((run) => run.score)) !== item.score) fail();
    }
    if (remaining.size || mean(side.case_scores.map((item) => item.score)) !== side.metrics.score) fail();
    return new Map(side.case_scores.map((item) => [item.case_id, item.score]));
  };
}

function compareHoldout(
  baseline: SideEvalOutput,
  candidate: SideEvalOutput,
  ids: readonly string[],
  repeats: number,
  round: ExperimentRoundState,
  previous: ExperimentRoundState[] = [], raw = false,
): CaseScoreComparison[] {
  const scores = evidenceScores("holdout", ids, repeats, [
    round.diagnostic_baseline, round.diagnostic_candidate, ...previous.map(r => r.diagnostic_candidate),
  ], raw);
  const before = scores(baseline);
  const after = scores(candidate);
  return ids.map((case_id) => ({
    case_id,
    baseline_score: before.get(case_id)!,
    candidate_score: after.get(case_id)!,
  }));
}

// Local provenance for re-issuance. Historical v1 signatures keep their original wire format.
function holdoutBinding(
  exp: RsiExperimentRow,
  source: RsiSourceRow,
  round: ExperimentRoundState,
  ids: readonly string[],
) {
  return createHash("sha256").update(JSON.stringify([
    source.sourceId, source.agentId, source.harnessType,
    exp.expId, round.round, exp.benchmarkContentSha256, ids, exp.runsPerCase,
    round.base_binding, round.base_hash, round.candidate_hash,
    round.holdout_baseline, round.holdout_candidate,
    ...(exp.gatePolicy === "holdout_mean_gt_3pp_v1" ? [exp.gatePolicy, evaluationPlan(exp, round.round)?.id] : []),
  ])).digest("hex");
}

function computeEtag(payload: unknown): string {
  return `"${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24)}"`;
}

function experimentTargetOf(exp: RsiExperimentRow): {
  targetKind: TargetKind;
  targetId: string;
  bindingId: string;
  scope: string;
  operation: TargetOperationType;
} {
  return {
    targetKind: exp.targetKind ?? "skill",
    targetId: exp.targetId ?? `skill:${exp.skillName}`,
    bindingId: exp.bindingId ?? exp.skillName,
    scope: exp.scope ?? "default",
    operation: exp.operation ?? "bind_artifact",
  };
}

function isUnifiedTargetExperiment(exp: RsiExperimentRow): boolean {
  const t = experimentTargetOf(exp);
  return t.scope !== "default" || t.targetKind !== "skill" || t.operation !== "bind_artifact" ||
    exp.state.strict_skill === true;
}

function verificationTarget(target: ReturnType<typeof experimentTargetOf>, skill: string): boolean {
  return target.targetKind === "skill" && target.bindingId === skill &&
    ((target.targetId === "skill:" + skill && target.operation === "bind_artifact") || isSkillSection(target));
}

// Section plans always use the targets API. The legacy Skills API cannot
// establish which part of the file is selected, even for a global binding.
function needsTargetBinding(exp: RsiExperimentRow): boolean {
  return exp.state.strict_skill === true || (!!exp.state.verification_mode && isSkillSection(experimentTargetOf(exp)));
}

// Recheck all four frozen sides on issuance, deployment (including overrides) and export.
// Old evaluators inferred "acted" from arbitrary tool activity without a host record index.
export function hasTargetEvidence(
  exp: RsiExperimentRow, round: ExperimentRoundState, split: BenchmarkSplit,
): boolean {
  return checkTargetSides(exp, round, split, false);
}

function checkTargetSides(exp: RsiExperimentRow, round: ExperimentRoundState, split: EvaluationPlan["split"], baselineOnly: boolean) {
  if (!isUnifiedTargetExperiment(exp)) return exp.gatePolicy !== "holdout_mean_gt_3pp_v1";
  const triggers = (exp.state as Partial<ExperimentState>).target_trigger_cases ?? [];
  const base = round.base_binding;
  const target = experimentTargetOf(exp);
  const ids = [...split.diagnostic, ...split.holdout];
  if (!base || base.binding_id !== target.bindingId ||
      !triggers.length || triggers.some((id) => !ids.includes(id))) return false;

  const generation = base.generation;
  const seenRuns = new Set<string>();
  function matches(side: SideEvalOutput | undefined, cases: string[], digest: string): boolean {
    if (!side || side.agent_state_version !== digest || !cases.some((id) => triggers.includes(id))) {
      return false;
    }
    return cases.every((id) => {
      const item = side.case_scores.find((c) => c.case_id === id);
      if (!item || item.runs.length !== exp.runsPerCase) return false;
      return item.runs.every((run) => {
        const result = run.target_run;
        const actual = result?.actual_binding;
        if (!run.run_id || seenRuns.has(run.run_id) || !actual || actual.binding_id !== target.bindingId ||
            actual.digest !== digest || actual.generation !== generation) return false;
        seenRuns.add(run.run_id);
        if (exp.gatePolicy !== "holdout_mean_gt_3pp_v1" && (!triggers.includes(id) || digest === "absent")) return true;
        const entries = result?.target_evidence;
        if (!entries?.length || entries.some((entry) =>
          entry.run_id !== run.run_id || entry.target_id !== target.targetId ||
          entry.binding_id !== target.bindingId || entry.actual_digest !== digest ||
          entry.expected_digest !== digest) ||
          computeTargetEvidenceSha256(entries) !== result.target_evidence_sha256) return false;
        return ["configured", "bound", "triggered"].every((level) =>
          entries.some((entry) => entry.coverage === level)) &&
          entries.some((entry) => entry.coverage === "acted" && entry.call_id?.trim() &&
            Number.isSafeInteger(entry.record_index) && entry.record_index! >= 0);
      });
    });
  }
  if (!matches(round.diagnostic_baseline, split.diagnostic, base.digest)) return false;
  if (baselineOnly) return true;
  return !!round.candidate_hash &&
    matches(round.diagnostic_candidate, split.diagnostic, round.candidate_hash) &&
    matches(round.holdout_baseline, split.holdout, base.digest) &&
    matches(round.holdout_candidate, split.holdout, round.candidate_hash);
}

function defaultTargetMeta(t: ReturnType<typeof experimentTargetOf>) {
  if (t.targetKind === "loop") {
    const param = t.targetId.startsWith("loop:") ? t.targetId.slice("loop:".length) : t.targetId;
    return {
      locator: `loop.json#${param}`,
      operations: [{ type: "set_parameter" as const, schema: { type: "integer" } }],
    };
  }
  if (t.targetKind === "prompt") {
    const sec = t.targetId.split("#")[1] ?? "body";
    return {
      locator: `prompts/${t.bindingId}.md#${sec}`,
      operations: [{ type: "replace_text" as const, schema: { type: "string" } }],
    };
  }
  if (t.operation === "replace_text") {
    const sec = t.targetId.split("#")[1] ?? "body";
    return {
      locator: `skills/${t.bindingId}/SKILL.md#${sec}`,
      operations: [{ type: "replace_text" as const, schema: { type: "string" } }],
    };
  }
  return {
    locator: `skills/${t.bindingId}`,
    operations: [
      { type: "bind_artifact" as const, schema: { type: "object", format: "skill-bundle/1" } },
    ],
  };
}

function defaultBaseAsset(exp: RsiExperimentRow): TargetAsset {
  const t = experimentTargetOf(exp);
  if (t.targetKind === "prompt") {
    const defaultBody = [
      "# Agent System Instructions",
      "",
      "## Guardrails",
      "Verify workspace state and run relevant checks before declaring completion.",
      "",
      "## Output Style",
      "Report conclusions first, followed by concise verification evidence.",
      "",
    ].join("\n");
    return {
      kind: "prompt",
      format: "prompt-template/1",
      digest: computePromptAssetSha256(defaultBody),
      body: defaultBody,
      sections: extractMarkdownSections(defaultBody, "system.md"),
    };
  }
  if (t.targetKind === "loop") {
    const defaultLoop = {
      "retry.max_attempts": 3,
      "retry.base_delay_ms": 500,
      "turn.max_tool_calls": 24,
    };
    return {
      kind: "loop",
      format: "loop-config/1",
      digest: computeLoopAssetSha256(defaultLoop),
      body: defaultLoop,
    };
  }
  const defaultMd = `---\nname: ${t.bindingId}\n---\n\n# ${t.bindingId}\n`;
  const files: SkillBundleFile[] = [
    { rel_path: "SKILL.md", encoding: "utf8", content: defaultMd },
  ];
  const digest = computeSkillBundleSha256([
    { rel_path: "SKILL.md", bytes: Buffer.from(defaultMd, "utf8") },
  ]);
  const bundle: SkillBundle = {
    name: t.bindingId,
    kind: "skill",
    content_sha256: digest,
    files,
  };
  return {
    kind: "skill",
    format: "skill-bundle/1",
    digest,
    body: bundle,
    sections: extractMarkdownSections(defaultMd, "SKILL.md"),
  };
}

function diffBundlePaths(
  before: SkillBundle | null | undefined,
  after: SkillBundle,
): { added: string[]; modified: string[]; removed: string[] } {
  const prevMap = new Map((before?.files ?? []).map((f) => [f.rel_path, f.content]));
  const nextMap = new Map(after.files.map((f) => [f.rel_path, f.content]));
  return {
    added: [...nextMap.keys()].filter((k) => !prevMap.has(k)).sort(),
    modified: [...nextMap.keys()]
      .filter((k) => prevMap.has(k) && prevMap.get(k) !== nextMap.get(k))
      .sort(),
    removed: [...prevMap.keys()].filter((k) => !nextMap.has(k)).sort(),
  };
}

function diffTargetAssets(
  exp: RsiExperimentRow,
  beforeAsset: TargetAsset | undefined,
  afterAsset: TargetAsset,
): { added: string[]; modified: string[]; removed: string[] } {
  const t = experimentTargetOf(exp);
  if (afterAsset.kind === "skill" && afterAsset.format === "skill-bundle/1") {
    const beforeBundle =
      beforeAsset?.kind === "skill" && beforeAsset.format === "skill-bundle/1"
        ? (beforeAsset.body as SkillBundle)
        : null;
    return diffBundlePaths(beforeBundle, afterAsset.body as SkillBundle);
  }
  if (beforeAsset === undefined) {
    return { added: [t.targetId], modified: [], removed: [] };
  }
  if (beforeAsset.digest !== afterAsset.digest) {
    return { added: [], modified: [t.targetId], removed: [] };
  }
  return { added: [], modified: [], removed: [] };
}

function runIdsOf(side: SideEvalOutput): string[] {
  const ids: string[] = [];
  for (const cs of side.case_scores) {
    for (const run of cs.runs) {
      ids.push(run.run_id ?? run.session_id);
    }
  }
  return ids;
}

function toScoreboardCases(caseScores: SideEvalOutput["case_scores"]) {
  return caseScores.map((c) => ({
    case: c.case_id,
    score: c.score,
    cost: c.cost,
    durationMs: c.duration_ms,
    runs: c.runs.map((r) => ({
      score: r.score,
      cost: r.cost,
      durationMs: r.duration_ms,
      sessionId: r.session_id,
    })),
  }));
}

function coverageWarningsOf(source: RsiSourceRow, coverage?: ProofDataCoverage): string[] {
  const warnings: string[] = [];
  if (!source.connectionModes.includes("pull")) {
    warnings.push(
      "push_only_source: online pull/push/rollback disabled; export proof-bundle instead.",
    );
  }
  for (const domain of DOMAIN_NAMES) {
    const state = source.defaultVisibility[domain];
    if (state !== "available") {
      warnings.push(`source_visibility:${domain}:${state}`);
    }
  }
  if (coverage !== undefined) {
    for (const domain of ["messages", "tool_calls"] as const) {
      if (coverage.domains[domain].available !== coverage.sessions) {
        warnings.push(`coverage_incomplete:${domain}`);
      }
    }
  }
  return [...new Set(warnings)];
}

interface DeployRoundBody {
  candidate_hash: string;
  rollout_stage?: "canary" | "full";
  request_id?: string;
  override?: { reason: string; acknowledged_regressions?: string[] };
}

export class ExperimentEngine {
  private readonly drivers: Partial<ExperimentDrivers>;
  private readonly algorithms: Readonly<Record<string, Partial<ExperimentDrivers>>>;
  private readonly inFlightRuns = new Set<Promise<void>>();
  private readonly pauseControls = new Map<string, { requested: boolean; record: () => void }>();
  private readonly expTails = new Map<string, Promise<void>>();
  private readonly pausedExpIds = new Set<string>();

  constructor(private readonly deps: ExperimentEngineDeps) {
    this.drivers = deps.drivers ?? {};
    this.algorithms = deps.algorithms ?? {};
  }

  /** `default` is the process drivers. Other names replace only diagnose and propose. */
  private driversForName(name: string): Partial<ExperimentDrivers> {
    if (name === DEFAULT_EXPERIMENT_ALGORITHM) return this.drivers;
    const named = Object.hasOwn(this.algorithms, name) ? this.algorithms[name] : undefined;
    if (named === undefined) {
      throw new ConsoleError(400, "invalid_request", `Unknown experiment algorithm "${name}".`);
    }
    return {
      ...this.drivers,
      ...(typeof named.diagnoseDefects === "function"
        ? { diagnoseDefects: named.diagnoseDefects }
        : {}),
      ...(typeof named.proposeCandidate === "function"
        ? { proposeCandidate: named.proposeCandidate }
        : {}),
    };
  }

  private driversFor(row: RsiExperimentRow): Partial<ExperimentDrivers> {
    return this.driversForName(this.algorithmOf(row));
  }

  private bundledOptimizer(name: string) {
    return this.deps.bundledAlgorithms?.has(name)
      ? BUNDLED_OPTIMIZERS[name as keyof typeof BUNDLED_OPTIMIZERS] : undefined;
  }

  private optimizer(name: string, target?: ReturnType<typeof experimentTargetOf>, external = false) {
    const wholeSkill = !target || (target.targetKind === "skill" && target.operation === "bind_artifact" &&
      target.targetId.startsWith("skill:") && !target.targetId.includes("#"));
    if (name === DEFAULT_EXPERIMENT_ALGORITHM && wholeSkill && this.deps.bundledAlgorithms?.has(SKILLOPT_EXPERIMENT_ALGORITHM)) {
      name = SKILLOPT_EXPERIMENT_ALGORITHM;
    }
    const bundled = external && Object.hasOwn(BUNDLED_OPTIMIZERS, name)
      ? BUNDLED_OPTIMIZERS[name as keyof typeof BUNDLED_OPTIMIZERS] : this.bundledOptimizer(name);
    if (typeof name !== "string" || !isAlgorithmName(name) ||
        (!bundled && name !== DEFAULT_EXPERIMENT_ALGORITHM && !Object.hasOwn(this.algorithms, name))) {
      throw new ConsoleError(400, "invalid_request", `Unknown experiment algorithm "${name}".`);
    }
    if (bundled && target && (!bundled.supported_target_kinds.includes(target.targetKind) ||
        !bundled.supported_operations.includes(target.operation) || (target.operation === "bind_artifact" && !wholeSkill))) {
      throw new ConsoleError(409, "unsupported_capability", `${name} cannot optimize this target operation.`);
    }
    const processDriver = name === DEFAULT_EXPERIMENT_ALGORITHM || this.algorithms[name] === this.drivers;
    const version = bundled?.version ?? (processDriver ? this.deps.moduleVersion : undefined) ?? "unversioned";
    const selection: TrainingSelection = bundled?.selection ??
      (name === DEFAULT_EXPERIMENT_ALGORITHM ? this.deps.defaultTrainingSelection ?? "strict" : "strict");
    return { name, version, selection };
  }

  resolveOptimizer(name = DEFAULT_EXPERIMENT_ALGORITHM) {
    const resolved = this.optimizer(name);
    if (!this.availabilityOf(this.driversForName(resolved.name)).auto) {
      throw new ConsoleError(501, "unsupported_capability", `Optimizer ${resolved.name} is unavailable.`);
    }
    return resolved;
  }

  private requireDriver<K extends keyof ExperimentDrivers>(
    exp: RsiExperimentRow,
    name: K,
  ): ExperimentDrivers[K] {
    const driver = this.driversFor(exp)[name];
    if (typeof driver !== "function") {
      throw new ConsoleError(
        501,
        "unsupported_capability",
        `Experiment driver "${name}" is not configured on this server.`,
      );
    }
    return driver as ExperimentDrivers[K];
  }

  runtimeProfile() {
    const model = this.deps.codexModel ?? this.deps.isolatedHarbor?.model;
    if (!model) return undefined;
    return {
      runner: this.deps.codexModel ? "codex-cell" : "harbor",
      ...(process.env.RSI_CODEX_DEMO === "1" ? { expected_model: process.env.RSI_CODEX_DEMO_EXPECTED_MODEL } : {}),
      provider: "openai",
      model_id: model,
      codex_version: this.deps.isolatedHarbor?.codexVersion,
      ...optimizerSummary(this.deps.isolatedHarbor?.optimizer),
      thinking: this.deps.codexModel ? ["medium"] : ["low", "medium", "high", "xhigh"],
    };
  }

  private async pullVerifiedSkill(
    row: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion,
    action: "experiment" | "publish" = "experiment",
  ) {
    const identity = experimentTargetOf(row);
    const { scope, bindingId, targetId, operation } = identity;
    const section = isSkillSection(identity);
    if (!source.connectionModes.includes("pull") || !source.endpointUrl) {
      throw new ConsoleError(409, "unsupported_capability", "A live Skill binding is required.");
    }
    const info = await getBoundAdapterInfo(this.deps.adapterClient, source);
    const ext = info.extensions?.targets;
    if (scope !== "default" || !verificationTarget(identity, row.skillName) ||
        ext?.version !== "1" || !ext.kinds.includes("skill") ||
        (section ? (ext.strict_writes === true) !== row.state.strict_skill : !ext.strict_writes) ||
        !ext.scopes.includes(scope) || !ext.proof_formats.includes("target-proof/1") ||
        (row.evalEnvironment === "target_harness" &&
          (!ext.eval_bindings.baseline || !ext.eval_bindings.candidate))) {
      throw new ConsoleError(409, "unsupported_capability", "The selected Skill binding is unavailable.");
    }
    const pulled = await this.deps.adapterClient.pullTarget(source, {
      ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
      scope, target_id: targetId,
    });
    const { target, binding_version: base, asset } = pulled;
    const absent = asset.digest === "absent" && asset.body === null;
    const decoded = validateAndDecodeSkillBundle(asset.body);
    if (target.scope !== scope || target.target_id !== targetId || target.binding_id !== bindingId ||
        target.kind !== "skill" || asset.kind !== "skill" || asset.format !== "skill-bundle/1" ||
        (!absent && (!decoded.ok || decoded.name !== bindingId || decoded.content_sha256 !== asset.digest)) ||
        base.binding_id !== bindingId || base.digest !== asset.digest ||
        !Number.isSafeInteger(base.generation) || base.generation < 1 ||
        [target.current_version, expected ?? base].some(v => v.binding_id !== bindingId ||
          v.digest !== base.digest || v.generation !== base.generation)) {
      throw new ConsoleError(409, "binding_conflict", "Skill identity or baseline changed.");
    }
    if (!target.capabilities.observe || !target.capabilities[action] ||
        !target.operations.some(op => op.type === operation)) {
      throw new ConsoleError(409, "unsupported_capability", "The requested Skill operation is unavailable.");
    }
    if (section) checkSkillSection(asset, targetId);
    return { ...pulled, target_value: extractTargetValue(asset, targetId) };
  }

  private async assertRuntime(row: RsiExperimentRow, source: RsiSourceRow): Promise<void> {
    if (row.state.algorithm_version !== undefined) {
      const name = this.algorithmOf(row);
      const current = row.state.execution === "external" || name === DEFAULT_EXPERIMENT_ALGORITHM || Object.hasOwn(this.algorithms, name)
        ? this.optimizer(name, experimentTargetOf(row), row.state.execution === "external") : undefined;
      if (!current || current.name !== name || current.version !== row.state.algorithm_version) {
        throw new ConsoleError(409, "unsupported_capability", "Restore the optimizer used to create this experiment.");
      }
    }
    const profile = this.runtimeProfile();
    const binding = this.stateOf(row).isolated_harbor;
    if (binding && (profile?.runner !== "harbor" || binding.codex_version !== (profile.codex_version ?? null))) {
      throw new ConsoleError(409, "unsupported_capability", "Restore the isolated Harbor runner used to create this experiment.");
    }
    if (binding && !row.state.execution && !projectPlan(row)?.comparison && row.state.verification_mode !== "comparison" &&
        !isDeepStrictEqual(binding.optimizer, this.deps.isolatedHarbor?.optimizer)) {
      throw new ConsoleError(409, "unsupported_capability", "Restore the optimizer model used to create this experiment.");
    }
    if (projectPlan(row) && !profile && await this.deps.benchmarks.readHarborConfig(row.projectId, row.benchmarkId)) {
      throw new ConsoleError(409, "unsupported_capability", "Project Harbor checks require the isolated runner.");
    }
    if (!profile) return;
    const { runtime } = row;
    if (runtime.model_id !== profile.model_id || runtime.provider !== profile.provider ||
        !profile.thinking.includes(runtime.thinking)) {
      throw new ConsoleError(400, "invalid_request", "Runtime differs from the configured evaluation runner.");
    }
    const harbor = await this.deps.benchmarks.readHarborConfig(row.projectId, row.benchmarkId);
    if (profile.runner === "codex-cell" && harbor) {
      throw new ConsoleError(409, "unsupported_capability", "Harbor uses its own runner outside the Codex cell.");
    }
    if (profile.runner === "harbor" && (!binding || !harbor || source.harnessType !== "codex" ||
        row.evalEnvironment !== "target_harness" || (row.targetKind ?? "skill") !== "skill" ||
        (row.operation ?? "bind_artifact") !== "bind_artifact")) {
      throw new ConsoleError(409, "unsupported_capability", "The isolated Harbor runner requires a Harbor benchmark and a Codex Skill.");
    }
  }

  private async pullStandardSkillTarget(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    target: ReturnType<typeof experimentTargetOf>,
    expected?: BindingVersion,
  ) {
    if (!source.connectionModes.includes("pull") || !source.endpointUrl ||
        typeof this.deps.adapterClient.getInfo !== "function" ||
        typeof this.deps.adapterClient.pullTarget !== "function") {
      return undefined;
    }
    const info = await getBoundAdapterInfo(this.deps.adapterClient, source);
    const ext = info.extensions?.targets;
    if (ext?.version !== "1" ||
        (Array.isArray(ext.kinds) && !ext.kinds.includes("skill")) ||
        (Array.isArray(ext.scopes) && !ext.scopes.includes(target.scope))) {
      return undefined;
    }
    if (exp.state.strict_skill !== undefined && (ext.strict_writes === true) !== exp.state.strict_skill) {
      throw new ConsoleError(409, "unsupported_capability", "The selected Skill binding is unavailable.");
    }
    const pulled = await this.deps.adapterClient.pullTarget(source, {
      ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
      scope: target.scope,
      target_id: target.targetId,
    });
    const { target: liveTarget, binding_version: base, asset } = pulled;
    const pulledScope = liveTarget?.scope || "default";
    const decoded = validateAndDecodeSkillBundle(asset?.body);
    if (!liveTarget || pulledScope !== target.scope || liveTarget.target_id !== target.targetId ||
        liveTarget.binding_id !== target.bindingId || liveTarget.kind !== "skill" ||
        !asset || asset.kind !== "skill" || asset.format !== "skill-bundle/1" || !asset.body ||
        !decoded.ok || decoded.name !== target.bindingId || decoded.content_sha256 !== asset.digest ||
        !base || base.binding_id !== target.bindingId || base.digest !== asset.digest ||
        !Number.isSafeInteger(base.generation) || base.generation < 1 ||
        !liveTarget.current_version ||
        [liveTarget.current_version, expected ?? base].some(v => v.binding_id !== target.bindingId ||
          v.digest !== base.digest || v.generation !== base.generation)) {
      throw new ConsoleError(409, "binding_conflict", "Skill identity or baseline changed.");
    }
    if (liveTarget.capabilities?.observe === false || liveTarget.capabilities?.experiment === false ||
        !Array.isArray(liveTarget.operations) ||
        !liveTarget.operations.some(op => op.type === target.operation)) {
      throw new ConsoleError(409, "unsupported_capability", "The requested Skill operation is unavailable.");
    }
    return { version: base, bundle: asset.body as SkillBundle };
  }

  private async verificationBase(exp: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion) {
    const target = experimentTargetOf(exp);
    if (!verificationTarget(target, exp.skillName)) {
      throw new ConsoleError(409, "unsupported_capability", "Choose a Skill or one of its editable sections.");
    }
    const seed = this.stateOf(exp).seeded_skill_bundle;
    if (target.scope !== "default" || needsTargetBinding(exp)) {
      const live = target.scope === "default"
        ? await this.pullVerifiedSkill(exp, source, expected)
        : await this.scopedBase(exp, source, expected);
      if (!live.asset.body || (seed && seed.content_sha256 !== live.asset.digest)) conflict();
      return { version: live.binding_version, bundle: live.asset.body as SkillBundle,
        strict: target.scope !== "default" || exp.state.strict_skill === true,
        ...(isSkillSection(target) ? {section: live.asset} : {}) };
    }
    const standardTarget = await this.pullStandardSkillTarget(exp, source, target, expected);
    if (standardTarget) {
      if (seed && seed.content_sha256 !== standardTarget.version.digest) conflict();
      return { version: standardTarget.version, bundle: standardTarget.bundle, strict: false };
    }
    // A legacy Skills adapter has a digest but no binding generation. Never manufacture
    // a strict binding, infer a different target, or fall back to a stale replica.
    const pulled = source.connectionModes.includes("pull") && source.endpointUrl
      ? await this.deps.adapterClient.pullSkills(source, {
          ...(source.agentId !== null ? { agent_id: source.agentId } : {}), names: [exp.skillName],
        }) : undefined;
    const bundle = pulled ? pulled.skills.find(s => s.name === exp.skillName) : seed;
    const decoded = validateAndDecodeSkillBundle(bundle);
    if (!bundle || !decoded.ok || decoded.name !== exp.skillName ||
        (expected && (expected.binding_id !== exp.skillName ||
          expected.digest !== decoded.content_sha256 || expected.generation !== 0)) ||
        (seed && seed.content_sha256 !== decoded.content_sha256)) conflict();
    return { version: { binding_id: exp.skillName, digest: decoded.content_sha256, generation: 0 }, bundle, strict: false };
  }

  private async consolePlan(exp: RsiExperimentRow, source: RsiSourceRow, input: Record<string, unknown>) {
    const state = this.stateOf(exp);
    if (!state.verification_mode || state.project) conflict();
    if (input.algorithm !== undefined && input.algorithm !== state.algorithm && input.algorithm !== state.requested_algorithm) conflict();
    const expected = exp.currentRound === 1 ? state.initial_scoped_binding : undefined;
    const base = await this.verificationBase(exp, source, expected);
    const seeds = await this.loadSeedSessions(source, exp);
    if (seeds.length !== (state.seed_session_ids?.length ?? 0)) conflict();
    return prepareVerification(exp, state.verification_mode, verificationPolicy(state.verification_mode, this.diagnosticPolicy()),
      this.deps.benchmarks, base, seeds, input, this.trainingSelection(exp));
  }

  async previewVerification(auth: ConsoleAuthContext, expId: string, round: number, input: Record<string, unknown>) {
    const exp = this.assertExperimentOwned(auth, expId);
    const source = this.experimentSource(auth, exp);
    if (exp.currentRound !== round || !exp.state.verification_mode) conflict();
    this.assertNoActiveRun(expId, round);
    await this.assertRuntime(exp, source);
    if (exp.scope === "default" && source.connectionModes.includes("pull") && source.endpointUrl) {
      const info = await getBoundAdapterInfo(this.deps.adapterClient, source);
      const strict = info.extensions?.targets?.strict_writes === true;
      if (exp.state.strict_skill !== undefined && exp.state.strict_skill !== strict) conflict();
      exp.state.strict_skill = strict;
    }
    return (await this.consolePlan(exp, source, input)).preview;
  }

  private matchesHandoff(row: RsiExperimentRow, plan: EvaluationPlan, run: RsiExperimentRunRow) {
    const task = handoffFor(row, run.round);
    if (!task) return !plan.requireRuntimeEvidence;
    const start = run.events[0] as RunEventRecord | undefined;
    // 核对冻结运行，不检查旧启动凭据的时效，也不为旧运行创建新凭据。
    return task.status === "claimed" && task.exp_id === row.expId && task.round === run.round && task.plan_id === plan.id &&
      task.max_trials === plan.limit && task.executor === `skill:${task.handoff_id}` && start?.event === "run.started" &&
      start.data.token_id === task.owner && start.data.run_id === run.runId && start.data.exp_id === row.expId && start.data.round === run.round;
  }

  private validMeanProof(row: RsiExperimentRow, current: ExperimentRoundState, plan: EvaluationPlan, split: BenchmarkSplit) {
    const proof = current.verification_proof;
    const ref = current.target_proof_ref;
    const source = this.deps.repo.getSource(row.sourceId);
    const target = experimentTargetOf(row);
    const base = current.base_binding;
    const candidate = current.candidate_hash;
    if (!source || !base || !candidate || !proof || !ref || current.gate_status !== "approved" ||
        current.stages.holdout_eval.status !== "completed" || proof.gate_decision !== "approved" ||
        proof.gate_policy !== row.gatePolicy || plan.gatePolicy !== row.gatePolicy || plan.comparison ||
        !plan.recovery || plan.recovery.policy === "observe" || !projectComplete(plan, row.runsPerCase) ||
        runtimeEvidenceIssue(plan, row.runtime) || !hasTargetEvidence(row, current, split) ||
        !isDeepStrictEqual(base, plan.target.version) || base.digest !== current.base_hash ||
        current.holdout_binding !== holdoutBinding(row, source, current, split.holdout) ||
        !current.holdout_baseline || !current.holdout_candidate || !current.diagnostic_baseline || !current.diagnostic_candidate ||
        !isDeepStrictEqual(ref.proof.baseline_run_ids, runIdsOf(current.holdout_baseline)) ||
        !isDeepStrictEqual(ref.proof.candidate_run_ids, runIdsOf(current.holdout_candidate)) ||
        proof.benchmark_id !== row.benchmarkId || proof.benchmark_content_sha256 !== row.benchmarkContentSha256 ||
        plan.benchmarkDigest !== row.benchmarkContentSha256 || !isDeepStrictEqual(proof.runtime, row.runtime) ||
        proof.eval_environment !== row.evalEnvironment || ref.proof.gate_digest !== targetGateDigest(proof)) return false;
    const trials = plan.trials ?? [];
    if (trials.length !== plan.completed || trials.some(t => t.status !== "scored" || t.failure)) return false;
    const byId = new Map(trials.map(t => [t.trial_id, t]));
    if (byId.size !== trials.length) return false;
    const selected = plan.recovery.attempts.findIndex(a => a.candidate_hash === candidate) + 1;
    if (!selected) return false;
    for (const group of ["diagnostic", "holdout"] as const) for (const side of ["baseline", "candidate"] as const) {
      const result = current[`${group}_${side}` as const]!;
      for (const item of result.case_scores) for (const run of item.runs) {
        const trial = run.run_id && byId.get(run.run_id);
        if (!trial || trial.case_id !== item.case_id || trial.split !== group || trial.side !== side ||
            trial.attempt !== (side === "baseline" ? 0 : selected) || trial.version !== result.agent_state_version ||
            trial.session_id !== run.session_id || trial.score !== run.score || trial.evidence_digest !== run.target_run?.target_evidence_sha256) return false;
      }
    }
    const identity = { source_id: source.sourceId, agent_id: source.agentId ?? "default_agent" };
    const trust = { trusted_keys: this.deps.proofKeys.publicKeyMap(), require_signature: true };
    return verifyVerificationProof(proof, { ...trust, target: { ...identity, harness_type: source.harnessType },
      skills: [{ name: row.skillName, bundle_sha256: candidate }], base_hashes: { [row.skillName]: base.digest } }).ok &&
      verifyTargetProof(ref, { ...trust, ...identity, target_id: target.targetId, binding_id: target.bindingId,
        scope: target.scope, base, candidate_digest: candidate, now: this.deps.now() }).ok;
  }

  async roundReport(auth: ConsoleAuthContext, expId: string, round: number) {
    const row = this.assertExperimentOwned(auth, expId);
    const state = this.stateOf(row);
    const current = state.rounds[round];
    if (!current || (state.project && round !== 1)) throw new ConsoleError(404, "not_found", "Round not found.");
    const plan = evaluationPlan(row, round);
    const split = state.split ?? await this.deps.benchmarks.readSplit(row.projectId, row.benchmarkId);
    const run = this.deps.repo.listRoundRuns(expId, round).at(-1);
    const events = run?.events as RunEventRecord[] | undefined;
    const stage = events?.findLast(e => e.event === "stage.started")?.data;
    const archived = run && plan ? state.superseded?.[run.runId] : undefined;
    const status = this.isPausing(expId) && run?.status === "running" ? "pausing" : run?.status ?? "pending";
    const task = handoffFor(row, round);
    const owner = !task || task.owner === auth.token.tokenId;
    const review = owner && auth.scopes.includes("experiment:run") && (!state.project || auth.scopes.includes("project:preview"));
    const external = task?.external && task.executor ? externalReport(row, task.external, review) : undefined;
    const report = verificationReport(plan ?? { split }, current, archived, row.runsPerCase, review ? "review" : "summary");
    const rolledBack = this.wasRolledBack(row, round);
    const meanGate = row.gatePolicy === "holdout_mean_gt_3pp_v1";
    const valid = meanGate && !!run && status === "completed" && !!plan && this.matchesHandoff(row, plan, run) &&
      this.validMeanProof(row, current, plan, split);
    return {
      ...report,
      ...(meanGate ? { plan_id: plan?.id, proof_valid: valid, can_apply: owner && valid && !current.deployed && !rolledBack &&
        round === row.currentRound && auth.scopes.includes("skills:deploy_approved") } : {}),
      gate_policy: row.gatePolicy, seq: events?.at(-1)?.seq ?? 0,
      ...(plan && run && run.status !== "queued" ? {
        trial_progress: trialProgress(plan, row.runsPerCase, !!events?.some(e => e.event === "diagnostic.retry")),
      } : {}),
      ...(plan?.comparison ? {} : { algorithm: this.algorithmOf(row), algorithm_version: state.algorithm_version }),
      ...optimizerSummary(state.isolated_harbor?.optimizer),
      exp_id: expId, round, run_id: run?.runId, status, result: rolledBack ? "rolled_back" : current.status, error: run?.error?.code,
      stage: stage?.stage, attempt: stage?.attempt,
      pause_reason: status === "paused" ? events?.at(-1)?.data.reason : undefined,
      mode: state.verification_mode ?? (state.project ? state.project.comparison ? "comparison" : "evolve" : "manual"), benchmark_id: row.benchmarkId, runs_per_case: row.runsPerCase,
      ...((plan?.concurrency ?? state.concurrency) !== undefined
        ? { concurrency: plan?.concurrency ?? state.concurrency }
        : {}),
      completed: plan?.completed, max_trials: plan?.limit, gate: current.gate_status, reasons: review ? current.gate_reasons ?? [] : [],
      proof_issued: !!(current.verification_proof || current.target_proof_ref), applied: !!current.deployed && !rolledBack,
      ...(rolledBack ? { rolled_back: true } : {}),
      ...externalSettings(row),
      ...(external ? {external_report:external, plan_id:task?.plan_id, status:external.status, result:external.status, stage:external.stage,
        completed:external.trial_progress.scored, trial_progress:external.trial_progress,
        max_trials:external.trial_progress.planned, can_apply:false, proof_valid:false} : {}),
    };
  }

  async createExperiment(
    auth: ConsoleAuthContext,
    body: {
      canvas_id?: string;
      target_version?: string;
      benchmark_digest?: string;
      source_id: string;
      benchmark_id: string;
      skill_name?: string;
      target_id?: string;
      target_kind?: TargetKind;
      binding_id?: string;
      scope?: string;
      operation?: TargetOperationType;
      eval_environment?: EvalEnvironment;
      runs_per_case?: number;
      concurrency?: number;
      eval_concurrency?: number;
      runtime?: Partial<ProofRuntime>;
      gate_policy?: GatePolicy;
      algorithm?: string;
      skill_bundle?: SkillBundle;
      seed_session_ids?: readonly string[];
      seed_previews?: PreviewRef[];
      verification_mode?: VerificationMode;
      execution?: "external";
      train_runs_per_case?: number;
    },
    project?: ProjectPlan,
  ): Promise<Record<string, unknown>> {
    const source = this.assertSourceOwned(auth, body.source_id);
    const benchmark = await this.deps.benchmarks.getBenchmarkSummary(
      auth.projectId,
      body.benchmark_id,
    );
    const external = body.execution === "external";
    if (external && (!body.canvas_id || body.verification_mode !== "evolve" || project ||
        !Number.isInteger(body.train_runs_per_case) || body.train_runs_per_case! < 1 || body.train_runs_per_case! > 50)) conflict();
    const runsPerCase = body.runs_per_case ?? (external ? 3 : Math.max(2, benchmark.manifest.runs ?? 2));
    if (!Number.isInteger(runsPerCase) || runsPerCase < 2 || runsPerCase > MAX_RUNS_PER_CASE) {
      throw new ConsoleError(
        400,
        "invalid_request",
        "runs_per_case must be an integer from 2 to 50.",
      );
    }
    const concurrency = parseEvalConcurrency(
      body.concurrency ?? body.eval_concurrency,
      project?.concurrency,
    );
    if (benchmark.split.diagnostic.length === 0 || benchmark.split.holdout.length === 0) {
      throw new ConsoleError(
        409,
        "benchmark_too_small",
        "A Benchmark needs at least one case in each split; import at least two cases.",
      );
    }
    if (!project?.comparison && body.verification_mode !== "comparison" &&
        !benchmark.allow_uneven_split && Math.abs(benchmark.split.diagnostic.length - benchmark.split.holdout.length) > 1) {
      throw new ConsoleError(409, "comparison_only", "Uneven splits require a fixed, read-only comparison.");
    }
    const profile = this.runtimeProfile();
    const gatePolicy: GatePolicy = body.gate_policy ?? "score_strict";
    const meanGate = gatePolicy === "holdout_mean_gt_3pp_v1";
    const evalEnv = body.eval_environment ?? (this.deps.codexModel && !meanGate && !external ? "platform_mirror" : "target_harness");
    if (external && (evalEnv !== "target_harness" || meanGate)) conflict();
    if (meanGate && (body.verification_mode !== "evolve" || this.diagnosticPolicy() === "observe" ||
        evalEnv !== "target_harness" || this.deps.isolatedHarbor)) {
      throw new ConsoleError(409, "unsupported_capability", "This gate requires live target evaluation in evolve mode.");
    }
    const identity = inferTargetIdentity(body);
    const comparison = !!project?.comparison || body.verification_mode === "comparison";
    const requested = body.algorithm ?? DEFAULT_EXPERIMENT_ALGORITHM;
    if (external && requested === DEFAULT_EXPERIMENT_ALGORITHM) {
      throw new ConsoleError(400, "invalid_request", "Select a named algorithm for the external Teacher.");
    }
    const optimizer = comparison ? undefined : this.optimizer(requested, identity, external);
    if (project?.algorithm && (project.algorithm !== optimizer?.name || project.algorithmVersion !== optimizer.version)) conflict();
    const algorithm = optimizer?.name ?? DEFAULT_EXPERIMENT_ALGORITHM;
    const runtime: ProofRuntime = {
      provider: body.runtime?.provider ?? profile?.provider ?? "custom",
      model_id: body.runtime?.model_id ?? profile?.model_id ?? "default-model",
      thinking: body.runtime?.thinking ?? "medium",
    };

    if (body.verification_mode) {
      if (project || !verificationTarget(identity, identity.skillName) ||
          (isSkillSection(identity) && body.skill_bundle !== undefined)) {
        throw new ConsoleError(409, "unsupported_capability", "Automatic verification requires a Skill or a live Skill section.");
      }
      verificationPolicy(body.verification_mode, this.diagnosticPolicy());
    }
    if (benchmark.manifest.targetTriggerCases?.some((id) => !benchmark.case_ids.includes(id))) {
      throw new ConsoleError(400, "invalid_request", "Unknown target trigger case.");
    }
    if (identity.targetKind === "context_memory" || identity.targetKind === "tool_policy" ||
        /^(context_memory|tool_policy):/.test(identity.targetId)) {
      throw new ConsoleError(409, "unsupported_capability", "This target does not support experiments.");
    }
    let initialBinding: BindingVersion | undefined;
    if (identity.scope !== "default") {
      if (identity.skillName !== identity.bindingId || body.skill_bundle !== undefined) {
        throw new ConsoleError(409, "unsupported_capability", "Unsupported scoped experiment.");
      }
      const pulled = await pullScopedSkill(this.deps.adapterClient, source, identity, project?.target.version, "experiment", project ? project.worktreeId ?? auth.projectId : undefined);
      initialBinding = pulled.binding_version;
    }
    let seededSkillBundle: SkillBundle | undefined;
    if (body.skill_bundle !== undefined) {
      const decoded = validateAndDecodeSkillBundle(body.skill_bundle);
      if (!decoded.ok || decoded.name !== identity.skillName) {
        throw new ConsoleError(
          400,
          "invalid_request",
          `Invalid skill_bundle: ${decoded.ok ? "name_mismatch" : decoded.reason}.`,
        );
      }
      seededSkillBundle = body.skill_bundle;
    }
    const seedIds = [...new Set((body.seed_session_ids ?? []).map(id => id.trim()).filter(Boolean))];
    const seedPreviews: PreviewRef[] = [];
    if (seedIds.length) {
      const live = await supportsPreview(this.deps.adapterClient, source);
      if (live && (!body.seed_previews || seedIds.length !== body.seed_previews.length)) {
        throw new ConsoleError(409, "preview_required", "Preview each selected session first.");
      }
      if (body.seed_previews && body.seed_previews.length !== seedIds.length) conflict();
      for (const session_id of seedIds) {
        const ref = body.seed_previews?.find(item => item.session_id === session_id);
        if (body.seed_previews && !ref) conflict();
        if (live) {
          if (!ref || ref.stored_revision !== undefined) conflict();
          await previewSession(this.deps.adapterClient, source, session_id, ref.digest);
          seedPreviews.push(ref);
        } else if (ref) {
          if (ref.stored_revision === undefined) conflict();
          seedPreviews.push(ref);
        } else {
          // Older CLI clients only send IDs. Resolve once at creation, never again at diagnosis.
          const stored = this.deps.repo.getSession(source.sourceId, session_id);
          if (!stored) throw new ConsoleError(404, "session_not_found", "Seed session not found.");
          seedPreviews.push({ session_id, stored_revision: stored.storedRevision,
            digest: stored.contentSha256 + ":" + stored.metadataSha256 });
        }
      }
    }

    // Two tabs can submit the same confirmed canvas before either receives an experiment ID.
    // Only normalized, server-checked fields participate. Other API clients keep random IDs.
    if (body.benchmark_digest && body.benchmark_digest !== benchmark.content_sha256) {
      throw new ConsoleError(409, "benchmark_changed", "题库版本已变化，请重新确认题库。");
    }
    const binding = body.canvas_id && !project ? createHash("sha256").update(JSON.stringify([
      auth.projectId, source.sourceId, source.agentId, body.canvas_id, identity, body.target_version,
      benchmark.benchmark_id, benchmark.content_sha256, seedPreviews, body.verification_mode, gatePolicy,
      evalEnv, runtime, algorithm, optimizer?.version, runsPerCase, concurrency, seededSkillBundle?.content_sha256,
      ...(external ? ["external", body.train_runs_per_case] : []),
    ])).digest("base64url").slice(0, 24) : undefined;
    const expId = project ? "exp_p_" + project.id : binding ? "exp_w_" + binding : `exp_${randomBytes(10).toString("base64url")}`;
    if (project && (project.benchmarkDigest !== benchmark.content_sha256 ||
      project.limit !== trialBudget(project.split, runsPerCase, !!project.recovery).max_trials ||
      JSON.stringify(project.split.diagnostic) !== JSON.stringify(benchmark.split.diagnostic) ||
      JSON.stringify(project.split.holdout) !== JSON.stringify(benchmark.split.holdout))) conflict();
    const nowIso = this.deps.now().toISOString();
    const round1 = emptyRoundState(1);
    if (seededSkillBundle !== undefined) {
      round1.base_bundle = seededSkillBundle;
      round1.base_hash = seededSkillBundle.content_sha256;
      round1.base_version_num = 0;
      round1.base_version_tag = "v0";
    }
    const state: ExperimentState = {
      algorithm,
      ...(binding ? { canvas_id: body.canvas_id, target_version: body.target_version } : {}),
      ...(external ? { execution: body.execution, train_runs_per_case: body.train_runs_per_case } : {}),
      ...(optimizer ? { algorithm_version: optimizer.version, requested_algorithm: project?.requestedAlgorithm ?? requested } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(initialBinding ? { initial_scoped_binding: initialBinding } : {}),
      project,
      ...(body.verification_mode ? { verification_mode: body.verification_mode } : {}),
      ...(this.deps.isolatedHarbor
        ? { isolated_harbor: {
            codex_version: this.deps.isolatedHarbor.codexVersion ?? null,
            ...(!external && !comparison && this.deps.isolatedHarbor.optimizer && { optimizer: this.deps.isolatedHarbor.optimizer }),
          } }
        : {}),
      ...(seededSkillBundle !== undefined ? { seeded_skill_bundle: seededSkillBundle } : {}),
      ...(seedIds.length ? { seed_session_ids: seedIds, seed_previews: seedPreviews } : {}),
      rounds: { "1": round1 },
      split: benchmark.split,
      target_trigger_cases: benchmark.manifest.targetTriggerCases ?? benchmark.case_ids,
    };
    const row: RsiExperimentRow = {
      expId,
      projectId: auth.projectId,
      sourceId: source.sourceId,
      agentId: source.agentId,
      benchmarkId: benchmark.benchmark_id,
      benchmarkContentSha256: benchmark.content_sha256,
      skillName: identity.skillName,
      targetKind: identity.targetKind,
      targetId: identity.targetId,
      bindingId: identity.bindingId,
      scope: identity.scope,
      operation: identity.operation,
      evalEnvironment: evalEnv,
      runsPerCase,
      runtime,
      gatePolicy,
      splitLocked: false,
      currentRound: 1,
      status: "created",
      state: state as unknown as Record<string, unknown>,
      etag: "",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.assertRuntime(row, source);
    const overview = { ...this.buildOverview(row, source, benchmark.split), latest_run: null };
    row.etag = computeEtag(overview);
    if (project && this.deps.repo.getExperiment(expId)) conflict();
    const pins = seedPreviews.flatMap(ref => {
      const stored = ref.stored_revision === undefined
        ? this.deps.repo.getSession(source.sourceId, ref.session_id)
        : this.deps.repo.getRevision(source.sourceId, ref.session_id, ref.stored_revision);
      if (!stored || stored.contentSha256 + ":" + stored.metadataSha256 !== ref.digest) {
        // A live preview need not have a matching saved copy.
        if (ref.stored_revision === undefined) return [];
        conflict();
      }
      return [{
        pinId: `pin_${randomBytes(10).toString("base64url")}`,
        sourceId: source.sourceId, sessionId: ref.session_id,
        revision: "revision" in stored ? stored.revision : stored.storedRevision,
        contentSha256: stored.contentSha256, metadataSha256: stored.metadataSha256,
        benchmarkId: benchmark.benchmark_id, createdAt: nowIso,
      }];
    });
    const saved = pins.length || binding
      ? this.deps.repo.createExperimentWithPins(row, pins)
      : this.deps.repo.upsertExperiment(row);
    if (!saved && binding && this.deps.repo.getExperiment(expId)) {
      const existing = await this.getExperimentOverview(auth, expId);
      return { ...existing.overview, etag: existing.etag };
    }
    if (!saved) conflict();
    await this.deps.benchmarks.writeExperimentSidecar(
      saved.projectId,
      saved.benchmarkId,
      saved.expId,
      overview,
    );
    recordAudit(this.deps.repo, this.deps.now, {
      projectId: auth.projectId,
      sourceId: source.sourceId,
      actor: auth.actor,
      tokenId: auth.token.tokenId,
      action: "experiment.create",
      proofSha256: null,
      backupId: null,
      result: "created",
      details: {
        exp_id: expId,
        benchmark_id: benchmark.benchmark_id,
        skill_name: identity.skillName,
        target_id: identity.targetId,
        target_kind: identity.targetKind,
        operation: identity.operation,
        algorithm,
      },
    });
    return { ...overview, etag: saved.etag };
  }

  private availabilityOf(drivers: Partial<ExperimentDrivers>): Record<ExperimentStage, boolean> {
    const stages = {} as Record<StageSlotName, boolean>;
    for (const stage of AUTO_STAGE_ORDER) {
      stages[stage] = STAGE_REQUIRED_DRIVERS[stage].every(
        (name) => typeof drivers[name] === "function",
      );
    }
    return {
      ...stages,
      auto: AUTO_STAGE_ORDER.every((stage) => stages[stage]),
    };
  }

  /** The stages this server can actually run with the drivers it was given. */
  stageAvailability(): Record<ExperimentStage, boolean> {
    return this.availabilityOf(this.drivers);
  }

  private trainingSelection(exp: RsiExperimentRow): TrainingSelection {
    if (exp.gatePolicy === "pareto" || exp.state.verification_mode === "comparison") return "strict";
    return this.optimizer(this.algorithmOf(exp), experimentTargetOf(exp), exp.state.execution === "external").selection;
  }

  diagnosticPolicy(): DiagnosticPolicy {
    return this.deps.diagnosticPolicy ?? "auto";
  }

  evalConcurrency(row?: RsiExperimentRow, round?: number): number {
    return resolveEvalConcurrency(row ? { experiment: row, round } : undefined, this.deps.evalConcurrency);
  }

  // Name/version references for the Teacher; no local optimizer or model is required.
  listExternalAlgorithms() {
    const bundled = Object.entries(BUNDLED_OPTIMIZERS).map(([name, spec]) => ({
      name, display_name: spec.display_name, version: spec.version, recommended: name === SKILLOPT_EXPERIMENT_ALGORITHM,
      supported_operations: spec.supported_operations, supported_target_kinds: spec.supported_target_kinds,
    }));
    return [...bundled, ...this.listAlgorithms().filter(a => a.name !== DEFAULT_EXPERIMENT_ALGORITHM &&
      !Object.hasOwn(BUNDLED_OPTIMIZERS, a.name))];
  }

  listAlgorithms() {
    const recommended = this.optimizer(DEFAULT_EXPERIMENT_ALGORITHM).name;
    const extra = Object.keys(this.algorithms)
      .filter((name) => name !== DEFAULT_EXPERIMENT_ALGORITHM && isAlgorithmName(name))
      .sort();
    return [DEFAULT_EXPERIMENT_ALGORITHM, ...extra].map((name) => {
      const resolved = this.optimizer(name);
      const bundled = this.bundledOptimizer(name);
      return {
        name, display_name: bundled?.display_name ?? name, version: resolved.version,
        recommended: name === recommended, stages: this.availabilityOf(this.driversForName(name)),
        ...(bundled ? { requires_model: true, required_evidence: ["case_scores"],
          supported_operations: bundled.supported_operations,
          supported_target_kinds: bundled.supported_target_kinds } : {}),
      };
    });
  }

  listExperiments(auth: ConsoleAuthContext, project?: { sourceId: string; cwd: string }): Array<Record<string, unknown>> {
    const rows = this.deps.repo.listExperiments({
      projectId: auth.projectId,
      ...(auth.agentId !== null ? { agentId: auth.agentId } : {}),
    });
    return rows.filter(row => !project || (row.sourceId === project.sourceId && projectPlan(row)?.cwd === project.cwd)).map((row) => ({
      exp_id: row.expId,
      ...(project ? { path: projectPlan(row)?.target.path } : {}),
      project_id: row.projectId,
      source_id: row.sourceId,
      agent_id: row.agentId,
      benchmark_id: row.benchmarkId,
      benchmark_content_sha256: row.benchmarkContentSha256,
      skill_name: row.skillName,
      target_kind: row.targetKind ?? "skill",
      target_id: row.targetId ?? `skill:${row.skillName}`,
      binding_id: row.bindingId ?? row.skillName,
      scope: row.scope ?? "default",
      operation: row.operation ?? "bind_artifact",
      current_round: row.currentRound,
      ...externalSettings(row),
      active_run_id: row.activeRunId,
      status: this.wasRolledBack(row, row.currentRound) ? "rolled_back" : row.status,
      algorithm: this.algorithmOf(row),
      algorithm_version: row.state.algorithm_version,
      ...optimizerSummary((row.state as Partial<ExperimentState>).isolated_harbor?.optimizer, row.runtime),
      updated_at: row.updatedAt,
    }));
  }

  getCaseRunDiff(
    auth: ConsoleAuthContext,
    expId: string,
    benchmarkId: string,
    caseId: string,
    selector?: {
      round?: number;
      split?: "diagnostic" | "holdout";
      side?: "baseline" | "candidate";
      runIndex?: number;
    },
  ): CaseRunWorkspaceDiff | null {
    const row = this.assertExperimentOwned(auth, expId);
    if (row.benchmarkId !== benchmarkId) {
      throw new ConsoleError(404, "experiment_not_found", "No experiment with that id.");
    }
    const state = this.stateOf(row);
    const roundKeys =
      selector?.round !== undefined
        ? [String(selector.round)]
        : Object.keys(state.rounds)
            .map((key) => Number(key))
            .filter((n) => Number.isFinite(n))
            .sort((a, b) => b - a)
            .map(String);
    for (const roundKey of roundKeys) {
      const roundState = state.rounds[roundKey];
      if (roundState === undefined) continue;
      const round = Number(roundKey);
      for (const slotKey of CASE_DIFF_SLOT_ORDER) {
        if (!slotMatchesFilter(slotKey, selector?.split, selector?.side)) continue;
        const sideOut = roundState[slotKey];
        if (sideOut === undefined) continue;
        const caseScore = sideOut.case_scores.find((entry) => entry.case_id === caseId);
        if (caseScore === undefined) continue;
        const { split, side } = parseEvalSlot(slotKey);
        if (selector?.runIndex !== undefined) {
          const run = caseScore.runs[selector.runIndex];
          if (run === undefined || run.workspace_diff === undefined) continue;
          const diff = run.workspace_diff;
          return {
            exp_id: row.expId,
            round,
            split,
            side,
            run_index: selector.runIndex,
            session_id: run.session_id,
            changed_paths: diff.changed_paths,
            removed_paths: diff.removed_paths,
            output_files: diff.output_files,
          };
        }
        for (let runIndex = caseScore.runs.length - 1; runIndex >= 0; runIndex -= 1) {
          const run = caseScore.runs[runIndex]!;
          if (run.workspace_diff === undefined) continue;
          const diff = run.workspace_diff;
          return {
            exp_id: row.expId,
            round,
            split,
            side,
            run_index: runIndex,
            session_id: run.session_id,
            changed_paths: diff.changed_paths,
            removed_paths: diff.removed_paths,
            output_files: diff.output_files,
          };
        }
      }
    }
    return null;
  }

  getDiagnosticCaseEval(
    auth: ConsoleAuthContext,
    expId: string,
    benchmarkId: string,
    caseId: string,
    round?: number,
  ) {
    const row = this.assertExperimentOwned(auth, expId);
    if (row.benchmarkId !== benchmarkId) {
      throw new ConsoleError(404, "experiment_not_found", "No experiment with that id.");
    }
    const state = this.stateOf(row);
    const roundKeys =
      round !== undefined
        ? [String(round)]
        : Object.keys(state.rounds)
            .map((key) => Number(key))
            .filter((n) => Number.isFinite(n))
            .sort((a, b) => b - a)
            .map(String);
    const mapSide = (sideOut: SideEvalOutput | undefined) => {
      const hit = sideOut?.case_scores.find((entry) => entry.case_id === caseId);
      if (hit === undefined) return null;
      return {
        case_id: hit.case_id,
        score: hit.score,
        duration_ms: hit.duration_ms,
        runs: hit.runs.map((run, idx) => ({
          run_index: idx,
          score: run.score,
          duration_ms: run.duration_ms,
          session_id: run.session_id,
          final_output: run.diagnostic?.final_output ?? null,
          grader_reason: run.diagnostic?.grader_reason ?? null,
        })),
      };
    };
    for (const roundKey of roundKeys) {
      const roundState = state.rounds[roundKey];
      if (roundState === undefined) continue;
      const baseline = mapSide(roundState.diagnostic_baseline);
      const candidate = mapSide(roundState.diagnostic_candidate);
      if (baseline !== null || candidate !== null) {
        return {
          exp_id: row.expId,
          round: Number(roundKey),
          case_id: caseId,
          baseline,
          candidate,
        };
      }
    }
    return null;
  }

  getHoldoutCaseEval(
    auth: ConsoleAuthContext,
    expId: string,
    benchmarkId: string,
    caseId: string,
    round?: number,
  ) {
    const row = this.assertExperimentOwned(auth, expId);
    if (row.benchmarkId !== benchmarkId) {
      throw new ConsoleError(404, "experiment_not_found", "No experiment with that id.");
    }
    const state = this.stateOf(row);
    const roundKeys =
      round !== undefined
        ? [String(round)]
        : Object.keys(state.rounds)
            .map((key) => Number(key))
            .filter((n) => Number.isFinite(n))
            .sort((a, b) => b - a)
            .map(String);
    const mapSide = (sideOut: SideEvalOutput | undefined) => {
      const hit = sideOut?.case_scores.find((entry) => entry.case_id === caseId);
      if (hit === undefined) return null;
      return {
        case_id: hit.case_id,
        score: hit.score,
        duration_ms: hit.duration_ms,
        runs: hit.runs.map((run, idx) => ({
          run_index: idx,
          score: run.score,
          duration_ms: run.duration_ms,
          session_id: run.session_id,
        })),
      };
    };
    for (const roundKey of roundKeys) {
      const roundState = state.rounds[roundKey];
      if (roundState === undefined) continue;
      const baseline = mapSide(roundState.holdout_baseline);
      const candidate = mapSide(roundState.holdout_candidate);
      if (baseline !== null || candidate !== null) {
        const comparison =
          roundState.case_comparisons?.find((entry) => entry.case_id === caseId) ?? null;
        return {
          exp_id: row.expId,
          round: Number(roundKey),
          case_id: caseId,
          baseline,
          candidate,
          comparison,
        };
      }
    }
    return null;
  }

  async getExperimentOverview(
    auth: ConsoleAuthContext,
    expId: string,
  ): Promise<{ etag: string; overview: Record<string, unknown> }> {
    const row = this.assertExperimentOwned(auth, expId);
    const source = this.experimentSource(auth, row);
    const split =
      this.stateOf(row).split ??
      (await this.deps.benchmarks.readSplit(row.projectId, row.benchmarkId));
    // Only live reads include run state. A stage snapshot is saved before its
    // terminal event and must not advertise that run as active indefinitely.
    const active = this.deps.repo.getRunSummary(expId, "active");
    const overview = {
      ...this.buildOverview(row, source, split),
      active_run: active && active.status === "paused"
        ? { ...active, pause_reason: (this.deps.repo.getExperimentRun(active.run_id)?.events.at(-1) as RunEventRecord | undefined)?.data.reason }
        : active,
      latest_run: active?.round === row.currentRound ? active : this.deps.repo.getRunSummary(expId, row.currentRound),
    };
    return { etag: computeEtag(overview), overview };
  }

  getRoundTimeline(auth: ConsoleAuthContext, expId: string, round: number) {
    const row = this.assertExperimentOwned(auth, expId);
    if (!this.stateOf(row).rounds[String(round)]) {
      throw new ConsoleError(404, "not_found", "Round not found.");
    }
    const events = this.deps.repo
      .listRoundRuns(expId, round)
      .flatMap((run) =>
        (run.events as RunEventRecord[]).map(({ seq, ts, event, data }) => {
          const stage = data.stage ?? run.stage;
          return {
            run_id: run.runId,
            seq,
            ts,
            event,
            stage,
            side: data.side,
            ...(Number.isInteger(data.attempt) ? { attempt: data.attempt } : {}),
            gate_status: data.gate_status,
            proof_sha256: data.proof_sha256,
            code: data.code,
            ...(event === "case.completed" &&
            (stage === "diagnose_eval" || stage === "propose" || stage === "holdout_eval")
              ? { case_id: data.case_id, score: data.score }
              : {}),
          };
        }),
      );
    return { exp_id: expId, round, events };
  }

  /** Earlier copies of a round that a rerun replaced. The current round stays on the overview. */
  getSupersededAttempts(auth: ConsoleAuthContext, expId: string, round: number) {
    const row = this.assertExperimentOwned(auth, expId);
    const state = this.stateOf(row);
    if (!state.rounds[String(round)]) {
      throw new ConsoleError(404, "not_found", "Round not found.");
    }
    const attempts = Object.entries(state.superseded ?? {})
      .filter(([, prior]) => prior.round === round)
      .map(([runId, prior]) => ({
        superseded_by_run_id: runId,
        round: prior.round,
        status: prior.status,
        stages: prior.stages,
        diagnosis_summary: prior.diagnosis_summary ?? null,
        diagnose_input_summary: prior.diagnose_input_summary ?? null,
        diagnose_raw_reply: prior.diagnose_raw_reply ?? null,
        clusters: prior.clusters ?? [],
        propose_rationale: prior.propose_rationale ?? null,
        propose_input_summary: prior.propose_input_summary ?? null,
        propose_raw_reply: prior.propose_raw_reply ?? null,
        propose_repairs: prior.propose_repairs ?? [],
        candidate_hash: prior.candidate_hash ?? null,
        diagnostic_case_scores: (prior.diagnostic_candidate?.case_scores ?? []).map(({ case_id, score }) => ({ case_id, score })),
        holdout_case_scores: {
          baseline: (prior.holdout_baseline?.case_scores ?? []).map((item) => ({
            case_id: item.case_id,
            score: item.score,
          })),
          candidate: (prior.holdout_candidate?.case_scores ?? []).map((item) => ({
            case_id: item.case_id,
            score: item.score,
          })),
        },
      }));
    return { exp_id: expId, round, algorithm: this.algorithmOf(row), attempts };
  }

  async updateSplit(
    auth: ConsoleAuthContext,
    expId: string,
    body: { diagnostic: unknown; holdout: unknown },
  ): Promise<BenchmarkSplit> {
    return this.withExperimentLock(expId, async () => {
      const row = this.assertExperimentOwned(auth, expId);
      this.assertNoActiveRun(expId);
      if (row.splitLocked || projectPlan(row)) {
        throw new ConsoleError(
          409,
          "split_locked",
          "Experiment split is locked after Stage 1 execution.",
        );
      }
      const nowIso = this.deps.now().toISOString();
      const split = await this.deps.benchmarks.validateSplitFor(
        row.projectId,
        row.benchmarkId,
        body,
        nowIso,
      );
      const state = this.stateOf(row);
      state.split = split;
      row.state = state as unknown as Record<string, unknown>;
      await this.saveExperiment(row, nowIso);
      return split;
    });
  }

  async startNextRound(
    auth: ConsoleAuthContext,
    expId: string,
    expectedCurrentRound?: number,
    expectedSourceId?: string,
  ): Promise<Record<string, unknown>> {
    return this.withExperimentLock(expId, async () => {
      const row = this.assertExperimentOwned(auth, expId);
      this.experimentSource(auth, row);
      if (expectedSourceId !== undefined && expectedSourceId !== row.sourceId) {
        throw new ConsoleError(409, "binding_conflict", "The experiment source has changed.");
      }
      // A second queued request must compare against the round saved by the first.
      if (expectedCurrentRound !== undefined && expectedCurrentRound !== row.currentRound) {
        throw new ConsoleError(409, "round_conflict", "The current round has changed. Refresh the experiment.");
      }
      this.assertNoActiveRun(expId);
      const state = this.stateOf(row);
      if (projectPlan(row) || row.state.execution === "external") conflict();
      const nextRound = row.currentRound + 1;
      state.rounds[String(nextRound)] = emptyRoundState(nextRound);
      const nowIso = this.deps.now().toISOString();
      row.currentRound = nextRound;
      row.status = "ready";
      row.state = state as unknown as Record<string, unknown>;
      const saved = await this.saveExperiment(row, nowIso);
      return (await this.getExperimentOverview(auth, saved.expId)).overview;
    });
  }

  async updateHandoff(auth: ConsoleAuthContext, expId: string, round: number,
    action: "create" | "authorize" | "revoke" | "claim", input: Record<string, unknown>) {
    return this.withExperimentLock(expId, async () => {
      const row = this.assertExperimentOwned(auth, expId);
      const state = this.stateOf(row);
      const prior = state.handoffs?.[round];
      if (row.currentRound !== round || state.project || (prior && prior.owner !== auth.token.tokenId)) conflict();
      this.assertNoActiveRun(expId, round);
      const now = this.deps.now();
      if (action === "create") {
        if (input.execution !== state.execution || typeof input.canvas_id !== "string" ||
            Object.keys(input).some(k => !["canvas_id", "plan_id", "concurrency", "execution"].includes(k))) conflict();
        if (state.canvas_id && state.canvas_id !== input.canvas_id) conflict();
        const preview = await this.previewVerification(auth, expId, round, { concurrency: input.concurrency });
        const { digest, generation } = preview.target.version;
        if (round === 1 && state.target_version && state.target_version !== `${digest}:${generation}`) conflict();
        if (preview.plan_id !== input.plan_id) conflict();
        if (prior && prior.status !== "revoked" && Date.parse(activeUntil(prior)) > now.getTime()) {
          if (prior.plan_id !== preview.plan_id || prior.canvas_id !== input.canvas_id) conflict();
          return prior;
        }
        if (state.execution && prior?.external && prior.executor) conflict();
        if (state.execution) row.splitLocked = true;
        (state.handoffs ??= {})[round] = makeHandoff(row, preview, input.canvas_id, auth.token.tokenId, now,
          this.experimentSource(auth, row).harnessType);
      } else {
        if (!prior || prior.handoff_id !== input.handoff_id || prior.plan_id !== input.plan_id) conflict();
        if (action === "revoke") {
          prior.status = "revoked";
          if (prior.external && prior.executor && !prior.external.completed) row.status = "cancelled";
        } else {
          requireActive(prior, now);
          if (action === "authorize" && prior.status === "pending") prior.status = "authorized";
          if (action === "claim") {
            if (prior.status === "pending" || typeof input.executor !== "string" ||
                (prior.executor && prior.executor !== input.executor)) conflict();
            prior.status = "claimed";
            prior.executor = input.executor;
            prior.claimed_at ??= now.toISOString();
            if (prior.external) row.status = "running";
          }
        }
      }
      row.state = state as unknown as Record<string, unknown>;
      this.deps.repo.upsertExperiment(row);
      return state.handoffs![round]!;
    });
  }

  async recordExternalReport(auth: ConsoleAuthContext, expId: string, round: number, task: Handoff, payload: unknown) {
    return this.withExperimentLock(expId, async () => {
      const row = this.assertExperimentOwned(auth, expId);
      const h = handoffFor(row, round);
      if (!h?.external || row.currentRound !== round || row.state.execution !== "external" ||
          h.owner !== auth.token.tokenId || h.handoff_id !== task.handoff_id || h.plan_id !== task.plan_id ||
          h.status !== "claimed" || h.executor !== auth.actor) conflict();
      const now = this.deps.now();
      requireActive(h, now);
      recordExternal(row, h.external, payload);
      const report = externalReport(row, h.external);
      row.status = report.status;
      await this.saveExperiment(row, now.toISOString());
      return report;
    });
  }

  async startStageRun(
    auth: ConsoleAuthContext,
    expId: string,
    round: number,
    stage: string,
    mode: "allow_rerun" | "first_start" = "allow_rerun",
    confirmation?: Record<string, unknown>,
    executor?: string,
  ): Promise<{ run_id: string; status: "queued" }> {
    return this.withExperimentLock(expId, async () => {
      if (!VALID_STAGES.includes(stage as ExperimentStage)) {
        throw new ConsoleError(400, "invalid_request", `Unknown experiment stage ${stage}.`);
      }
      const row = this.assertExperimentOwned(auth, expId);
      if (row.state.execution === "external") {
        throw new ConsoleError(409, "plan_mismatch", "外部执行计划不能启动内部优化。");
      }
      const handoff = handoffFor(row, round);
      if (handoff || executor || (process.env.RSI_CODEX_DEMO === "1" && row.gatePolicy === "holdout_mean_gt_3pp_v1")) {
        if (!handoff || !executor || handoff.status !== "claimed" || handoff.executor !== executor ||
            handoff.owner !== auth.token.tokenId || confirmation?.plan_id !== handoff.plan_id) conflict();
        requireActive(handoff, this.deps.now());
      }
      const source = this.experimentSource(auth, row);
      await this.assertRuntime(row, source);
      if (!Number.isInteger(round) || round < 1 || round > row.currentRound) {
        throw new ConsoleError(400, "invalid_request", `Invalid experiment round ${round}.`);
      }

      if (!!row.state.verification_mode !== !!confirmation) conflict();
      if ((projectPlan(row) || confirmation) && (mode !== "first_start" || stage !== "auto")) conflict();
      const current = this.stateOf(row).rounds[String(round)];
      // An early failure can leave every stage pending. Check run history under the same
      // lock as insertion so a retried Skill call cannot replace a completed or failed run.
      this.assertNoActiveRun(expId, mode === "first_start" ? round : undefined);
      if (mode === "first_start" && (
        round !== row.currentRound || current?.status !== "pending" ||
        AUTO_STAGE_ORDER.some((slot) => current.stages[slot]?.status !== "pending")
      )) {
        throw new ConsoleError(409, "stage_precondition_failed", "Only a new current round can start.");
      }
      if (current?.deployed) {
        throw new ConsoleError(409, "stage_precondition_failed", "Start a new round after deployment.");
      }
      if (current?.status === "no_change" && (stage === "propose" || stage === "holdout_eval")) {
        throw new ConsoleError(409, "stage_precondition_failed", "No diagnosed change to evaluate.");
      }

      // Fail closed before creating a run row: without a real driver there is nothing to execute.
      const stagesToRun: readonly StageSlotName[] =
        stage === "auto" ? AUTO_STAGE_ORDER : [stage as StageSlotName];
      const drivers = this.driversFor(row);
      const comparing = !!projectPlan(row)?.comparison || row.state.verification_mode === "comparison";
      for (const stageToRun of stagesToRun) {
        for (const driverName of STAGE_REQUIRED_DRIVERS[stageToRun]) {
          if (comparing && driverName !== "evaluateSide") continue;
          if (typeof drivers[driverName] !== "function") {
            throw new ConsoleError(
              501,
              "unsupported_capability",
              `Experiment driver "${driverName}" is not configured on this server.`,
            );
          }
        }
      }

      await this.loadCurrentBenchmark(row);
      const identity = experimentTargetOf(row);
      const negotiateSkill = identity.scope === "default" && identity.targetKind === "skill" &&
        (identity.operation === "bind_artifact" || (row.state.verification_mode && isSkillSection(identity))) &&
        (stage === "auto" || stage === "diagnose_eval");
      const info = (mode === "first_start" || negotiateSkill) &&
        source.connectionModes.includes("pull") && source.endpointUrl &&
        typeof this.deps.adapterClient.getInfo === "function"
        ? await getBoundAdapterInfo(this.deps.adapterClient, source)
        : undefined;
      if (negotiateSkill) {
        const strict = info?.extensions?.targets?.strict_writes === true;
        if (row.state.strict_skill !== undefined && row.state.strict_skill !== strict) {
          throw new ConsoleError(409, "unsupported_capability", "Skill write policy changed. Start a new experiment.");
        }
        row.state.strict_skill = strict;
      }
      if (mode === "first_start") {
        const hasSeededBundle = Boolean(current?.base_bundle ?? this.stateOf(row).seeded_skill_bundle);
        if (!isUnifiedTargetExperiment(row) && !hasSeededBundle && info?.capabilities?.skills?.pull === false) {
          throw new ConsoleError(409, "unsupported_capability", "The source cannot read Skills.");
        }
        await drivers.checkEvaluation?.({ experiment: row, source, info });
      }

      if (confirmation) {
        const { plan } = await this.consolePlan(row, source, confirmation);
        if (confirmation.plan_id !== plan.id || confirmation.max_trials !== plan.limit) conflict();
        const state = this.stateOf(row);
        (state.verifications ??= {})[round] = plan;
        row.state = state as unknown as Record<string, unknown>;
      }
      if (negotiateSkill && !confirmation) await this.saveExperiment(row, this.deps.now().toISOString());
      const runId = `run_${randomBytes(10).toString("base64url")}`;
      const nowIso = this.deps.now().toISOString();
      this.pausedExpIds.delete(row.expId);
      const runRow: RsiExperimentRunRow = {
        runId,
        expId: row.expId,
        projectId: row.projectId,
        round,
        stage,
        status: "queued",
        events: [],
        result: null,
        error: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (handoff) requireActive(handoff, this.deps.now());
      if (confirmation) this.deps.repo.checkpointProject(row, runRow);
      else this.deps.repo.upsertExperimentRun(runRow);

      this.dispatch(runRow, auth);
      return { run_id: runId, status: "queued" as const };
    });
  }

  pauseStageRun(
    auth: ConsoleAuthContext,
    expId: string,
    round: number,
  ): { exp_id: string; round: number; status: "pause_requested" | "idle" } {
    const row = this.assertExperimentOwned(auth, expId);
    if (!Number.isInteger(round) || round < 1 || round > row.currentRound) {
      throw new ConsoleError(400, "invalid_request", `Invalid experiment round ${round}.`);
    }
    const active = this.deps.repo
      .listExperimentRuns(expId)
      .find((r) => r.round === round && (r.status === "queued" || r.status === "running"));
    if (!active) {
      return { exp_id: expId, round, status: "idle" };
    }
    this.pausedExpIds.add(expId);
    return { exp_id: expId, round, status: "pause_requested" };
  }

  private assertNotPaused(expId: string): void {
    if (this.pausedExpIds.has(expId)) {
      this.pausedExpIds.delete(expId);
      throw new ConsoleError(409, "run_paused", "实验已按请求暂停，可随时点击继续运行。");
    }
  }

  private dispatch(run: RsiExperimentRunRow, auth: ConsoleAuthContext, resume = false): void {
    const task = this.executeStageRun(run, auth, run.stage as ExperimentStage, resume)
      .catch(() => undefined)
      .finally(() => { this.inFlightRuns.delete(task); });
    this.inFlightRuns.add(task);
  }

  isPausing(expId: string): boolean { return this.pauseControls.get(expId)?.requested === true; }

  private async checkDiagnosisRepair(auth: ConsoleAuthContext, exp: RsiExperimentRow, plan: EvaluationPlan,
    run: RsiExperimentRunRow, input: Record<string, unknown>) {
    const state = this.stateOf(exp);
    const h = handoffFor(exp, run.round);
    const current = state.rounds[run.round];
    const recovery = plan.recovery;
    const events = run.events as RunEventRecord[];
    const timeout = "Isolated Codex returned no model response (timeout).";
    const denied = (): never => { throw new ConsoleError(409, "repair_unavailable", "仅允许原所有者修复一次严格 Codex 演示的首次教师诊断超时。请核对原任务、证据及运行环境。"); };
    if (process.env.RSI_CODEX_DEMO !== "1" || state.project || state.verification_mode !== "evolve" ||
        exp.evalEnvironment !== "target_harness" || exp.gatePolicy !== "holdout_mean_gt_3pp_v1" || !state.strict_skill ||
        !plan.requireRuntimeEvidence || plan.gatePolicy !== exp.gatePolicy || !plan.expectedModel ||
        plan.expectedModel !== process.env.RSI_CODEX_DEMO_EXPECTED_MODEL || exp.runtime.thinking !== "medium" ||
        !h || h.owner !== auth.token.tokenId || h.status !== "claimed" || h.executor !== `skill:${h.handoff_id}` ||
        h.exp_id !== exp.expId || h.round !== run.round || h.plan_id !== plan.id || h.max_trials !== plan.limit ||
        input.handoff_id !== h.handoff_id || input.run_id !== run.runId || input.plan_id !== plan.id ||
        Object.keys(input).some(k => !["handoff_id", "run_id", "plan_id", "teacher_timeout_ms"].includes(k)) ||
        run.projectId !== exp.projectId || run.expId !== exp.expId || run.status !== "failed" || exp.status !== "failed" ||
        run.error?.code !== "experiment_failed" || run.error.message !== timeout || run.result ||
        events[0]?.event !== "run.started" || events[0].data.token_id !== h.owner || events.at(-1)?.event !== "run.failed" ||
        events.at(-1)?.data.message !== timeout || events.some(e => e.event === "diagnose.repair" || e.event === "diagnostic.retry") ||
        this.pauseControls.has(exp.expId) || this.deps.repo.listRoundRuns(exp.expId, run.round).length !== 1 ||
        !current || current.status !== "failed" || current.stages.diagnose_eval.status !== "completed" ||
        current.stages.diagnose.status !== "failed" || current.stages.diagnose.error !== timeout ||
        current.stages.propose.status !== "pending" || current.stages.holdout_eval.status !== "pending" ||
        current.diagnosis_summary || current.clusters || current.diagnose_raw_reply || current.candidate_hash || current.candidate_bundle ||
        current.candidate_binding || current.candidate_asset || current.diagnostic_candidate || current.holdout_candidate ||
        current.holdout_baseline || current.gate_status || current.verification_proof || current.target_proof_ref ||
        current.publish_grant || current.deployed || current.write_receipt || current.legacy_push || state.superseded?.[run.runId] ||
        !recovery || recovery.exhausted || recovery.policy === "observe" || recovery.attempts.length ||
        recovery.retries.length >= MAX_MODEL_RETRIES || recovery.retries.length !== 0 || recovery.calls?.length !== 1 ||
        plan.partial || plan.evaluationFailure || plan.comparison || !current.diagnostic_baseline ||
        !isDeepStrictEqual(current.base_binding, plan.target.version) || current.base_hash !== plan.target.version.digest ||
        !checkTargetSides(exp, current, plan.split, true) || recordedRuntimeIssue(plan, exp.runtime)) return denied();
    this.assertNoActiveRun(exp.expId);
    const call = recovery.calls[0]!;
    const baseline = current.diagnostic_baseline;
    const trials = plan.trials ?? [];
    if (call.stage !== "diagnose" || call.outcome !== "model_error" || call.attempt !== 1 || call.retry !== 0 ||
        plan.completed !== plan.split.diagnostic.length * exp.runsPerCase || plan.completed >= plan.limit ||
        !trials.every(t => t.status === "scored" && !t.failure && t.side === "baseline" && t.split === "diagnostic" &&
          t.attempt === 0 && t.version === current.base_hash && !!t.evidence_digest) ||
        baseline.case_scores.some(item => item.runs.some(r => !trials.some(t => t.case_id === item.case_id &&
          t.trial_id === r.run_id && t.session_id === r.session_id && t.score === r.score && t.evidence_digest === r.target_run?.target_evidence_sha256)))) return denied();
    evidenceScores("diagnostic", plan.split.diagnostic, exp.runsPerCase)(baseline);
    const source = this.experimentSource(auth, exp);
    const drivers = this.driversFor(exp);
    if (source.harnessType !== "codex" || !drivers.recheckDemo || !drivers.checkEvaluation || !drivers.diagnoseDefects ||
        !drivers.proposeCandidate || !drivers.evaluateSide) return denied();
    const runtime = drivers.recheckDemo();
    if (runtime.model !== exp.runtime.model_id || runtime.timeoutMs !== input.teacher_timeout_ms ||
        runtime.timeoutMs <= call.duration_ms || trials.some(t => t.runtime_evidence?.image_id !== runtime.image)) return denied();
    const info = await getBoundAdapterInfo(this.deps.adapterClient, source);
    await drivers.checkEvaluation({ experiment: exp, source, info });
    const fresh = await this.consolePlan(exp, source, { concurrency: plan.concurrency });
    if (fresh.plan.id !== plan.id || fresh.plan.limit !== plan.limit || fresh.preview.max_model_retries !== MAX_MODEL_RETRIES ||
        !isDeepStrictEqual(fresh.plan.target, plan.target) || !isDeepStrictEqual(fresh.plan.split, plan.split) ||
        !isDeepStrictEqual(fresh.plan.taskDigests, plan.taskDigests) || fresh.preview.before !== markdown(current.base_bundle)) return denied();
    return recovery;
  }

  async controlProject(auth: ConsoleAuthContext, expId: string, action: "pause" | "resume" | "cancel" | "repair", round = 1,
    input: Record<string, unknown> = {}) {
    return this.withExperimentLock(expId, async () => {
      const exp = this.assertExperimentOwned(auth, expId);
      const plan = evaluationPlan(exp, round);
      if (round !== exp.currentRound || (projectPlan(exp) && round !== 1)) conflict();
      const run = this.deps.repo.listRoundRuns(expId, round)[0];
      if (!plan || !run || run.stage !== "auto") conflict();
      if (action === "cancel") {
        if (run.status !== "paused") conflict();
        const ts = this.deps.now().toISOString();
        exp.status = run.status = "cancelled";
        this.stateOf(exp).rounds[round]!.status = "cancelled";
        run.updatedAt = ts;
        this.deps.eventBus.resume(run.runId, run.events as RunEventRecord[]);
        run.events.push(this.deps.eventBus.emit(run.runId, "run.cancelled", { actor: auth.actor }, ts));
        this.deps.repo.checkpointProject(exp, run);
        this.deps.eventBus.complete(run.runId);
        await this.saveExperiment(exp, ts);
      } else if (action === "pause") {
        if (run.status === "running") {
          const control = this.pauseControls.get(expId);
          if (!control) conflict();
          if (!control.requested) control.record();
          control.requested = true;
        } else if (run.status !== "paused") conflict();
      } else if (action === "repair" || run.status === "paused") {
        const repair = action === "repair" ? await this.checkDiagnosisRepair(auth, exp, plan, run, input) : undefined;
        if ((run.events.at(-1) as RunEventRecord | undefined)?.data.reason === "evaluation_unconfirmed") conflict();
        if (exp.gatePolicy === "holdout_mean_gt_3pp_v1" && (plan.gatePolicy !== exp.gatePolicy ||
            !!plan.requireRuntimeEvidence !== (process.env.RSI_CODEX_DEMO === "1") ||
            (plan.requireRuntimeEvidence && (!plan.expectedModel || plan.expectedModel !== process.env.RSI_CODEX_DEMO_EXPECTED_MODEL)))) conflict();
        const source = this.experimentSource(auth, exp);
        await this.assertRuntime(exp, source);
        const bench = await this.loadCurrentBenchmark(exp);
        if (plan.limit !== trialBudget(plan.split, exp.runsPerCase, !!plan.recovery).max_trials ||
            plan.completed > plan.limit || plan.completed < 0 || plan.benchmarkDigest !== bench.content_sha256 ||
            run.events.filter(e => (e as RunEventRecord).event === "case.completed").length * exp.runsPerCase !== plan.completed) conflict();
        if (projectPlan(exp)) await this.scopedBase(exp, source);
        else {
          if (exp.scope === "default" && source.connectionModes.includes("pull") && source.endpointUrl) {
            const info = await getBoundAdapterInfo(this.deps.adapterClient, source);
            if ((info.extensions?.targets?.strict_writes === true) !== exp.state.strict_skill) conflict();
          }
          const seeds = await this.loadSeedSessions(source, exp);
          if (evidenceDigest(seeds) !== plan.evidenceDigest) conflict();
          await this.verificationBase(exp, source, plan.target.version);
        }
        if (repair) {
          this.assertNoActiveRun(expId);
          const ts = this.deps.now().toISOString();
          repair.retries.push({ stage: "diagnose", attempt: 1, reason: "model_unavailable" });
          // 原 run.failed 与 model_error 保留，持久化后才允许新的教师调用。
          run.events.push({ seq: run.events.length + 1, ts, event: "diagnose.repair", data: {
            stage: "diagnose", attempt: 1, retry: repair.retries.length, actor: auth.actor,
            reason: "model_unavailable", teacher_timeout_ms: input.teacher_timeout_ms,
          } });
          run.updatedAt = ts;
          run.error = null;
          run.status = "queued";
          exp.status = "running";
          this.deps.repo.checkpointProject(exp, run);
        }
        this.deps.eventBus.resume(run.runId, run.events as RunEventRecord[]);
        this.dispatch(run, auth, true);
      } else if (run.status !== "running") conflict();
      return { run_id: run.runId, status: this.isPausing(expId) ? "pausing" : run.status };
    });
  }

  private async scopedBase(exp: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion) {
    const plan = projectPlan(exp);
    const target = experimentTargetOf(exp);
    if (plan && (target.scope !== plan.target.scope || target.targetId !== plan.target.target_id)) conflict();
    try {
      return await pullScopedSkill(this.deps.adapterClient, source, target, plan?.target.version ?? expected,
        "experiment", plan ? plan.worktreeId ?? exp.projectId : undefined);
    } catch (error) {
      // Only discovery is safe to retry. Never replay a submitted evaluation on disconnect.
      if (plan && exp.status === "running" && error instanceof RsiError && error.code === "source_unavailable") {
        throw new PauseRequested("adapter_offline");
      }
      throw error;
    }
  }

  getRunForSubscriber(
    auth: ConsoleAuthContext,
    runId: string,
  ): { run: RsiExperimentRunRow; events: RunEventRecord[] } {
    const run = this.deps.repo.getExperimentRun(runId);
    if (run === null || run.projectId !== auth.projectId) {
      throw new ConsoleError(404, "run_not_found", "No experiment run with that id.");
    }
    const exp = this.deps.repo.getExperiment(run.expId);
    if (exp === null) throw new ConsoleError(404, "run_not_found", "Experiment missing.");
    this.assertExperimentOwned(auth, exp.expId);
    return { run, events: run.events as RunEventRecord[] };
  }

  async markProjectRolledBack(exp: RsiExperimentRow) {
    const plan = projectPlan(exp);
    if (!plan) conflict();
    plan.rolledBack = true;
    exp.status = "rolled_back";
    await this.saveExperiment(exp, this.deps.now().toISOString());
  }

  /** A signature records an earlier result. A later comparison may contradict it. */
  projectBlockers(exp: RsiExperimentRow): string[] {
    const target = projectPlan(exp)?.target;
    const original = this.stateOf(exp).rounds["1"];
    if (!target || !original?.candidate_hash) return [];
    const rows = this.deps.repo.listExperiments({ projectId: exp.projectId, sourceId: exp.sourceId });
    return rows.flatMap(other => {
      const plan = projectPlan(other);
      if (!plan || exp.expId === other.expId || target.scope !== plan.target.scope ||
          target.target_id !== plan.target.target_id || target.version.digest !== plan.target.version.digest) return [];
      const otherState = this.stateOf(other);
      const round = otherState.rounds["1"];
      if ((other.activeRunId && target.version.generation === plan.target.version.generation) ||
          (round && round.candidate_hash === original.candidate_hash && projectLosses(round, plan).length > 0) ||
          plan.recovery?.attempts.some(a => a.candidate_hash === original.candidate_hash &&
            a.cases.some(c => c.candidate < c.baseline))) {
        return [plan.cwd === projectPlan(exp)?.cwd ? other.expId : "another_directory"];
      }
      return [];
    });
  }

  async deployRound(
    auth: ConsoleAuthContext,
    expId: string,
    round: number,
    body: DeployRoundBody,
  ): Promise<{
    push: SkillsPushResponse;
    write_receipt?: WriteReceipt;
    proof_sha256: string;
    gate_decision: string;
  }> {
    return this.withExperimentLock(expId, async () => {
      let row: RsiExperimentRow | null = null;
      try {
        row = this.assertExperimentOwned(auth, expId);
        this.assertNoActiveRun(expId);
        return await this.deployRoundInner(auth, row, round, body);
      } catch (err) {
        this.recordDeployAudit(auth, row, expId, round, body, err);
        throw err;
      }
    });
  }

  private async deployRoundInner(
    auth: ConsoleAuthContext,
    row: RsiExperimentRow,
    round: number,
    body: DeployRoundBody,
  ): Promise<{
    push: SkillsPushResponse;
    write_receipt?: WriteReceipt;
    proof_sha256: string;
    gate_decision: string;
  }> {
    const source = this.experimentSource(auth, row);
    const benchmark = await this.loadCurrentBenchmark(row, round);
    const state = this.stateOf(row);
    const split = state.split ?? benchmark.split;
    const holdoutIds = split.holdout;
    const roundState = state.rounds[String(round)];
    const verified = state.verifications?.[round];
    if (row.gatePolicy === "holdout_mean_gt_3pp_v1") {
      const task = handoffFor(row, round);
      const run = this.deps.repo.listRoundRuns(row.expId, round).at(-1);
      if ((task && task.owner !== auth.token.tokenId) || !verified || !run || run.status !== "completed" ||
          !this.matchesHandoff(row, verified, run) || !roundState || !this.validMeanProof(row, roundState, verified, split)) conflict();
    }
    if (row.gatePolicy === "holdout_mean_gt_3pp_v1" && (body.override !== undefined ||
        state.verification_mode !== "evolve" || verified?.gatePolicy !== row.gatePolicy || !verified.recovery ||
        runtimeEvidenceIssue(verified, row.runtime) || roundState?.gate_status !== "approved" ||
        roundState.holdout_binding !== holdoutBinding(row, source, roundState, holdoutIds))) conflict();
    if (verified && (verified.comparison || verified.recovery?.policy === "observe" ||
        !projectComplete(verified, row.runsPerCase))) conflict();
    if (state.project && (body.override || state.project.comparison || state.project.rolledBack ||
        state.project.recovery?.policy === "observe" || !projectComplete(state.project, row.runsPerCase) ||
        !auth.scopes.includes("project:publish") ||
        roundState?.gate_status !== "approved" || (row.gatePolicy !== "holdout_mean_gt_3pp_v1" && roundState.regressions?.length) || this.projectBlockers(row).length)) conflict();
    const unified = isUnifiedTargetExperiment(row);
    const targetInfo = experimentTargetOf(row);

    if (
      roundState === undefined ||
      roundState.candidate_hash === undefined ||
      (unified
        ? roundState.candidate_binding === undefined
        : roundState.candidate_bundle === undefined)
    ) {
      throw new ConsoleError(409, "round_not_ready", "This round has no candidate bundle yet.");
    }
    if (body.candidate_hash !== roundState.candidate_hash) {
      throw new ConsoleError(
        409,
        "candidate_hash_mismatch",
        "candidate_hash does not match the evaluated candidate of this round.",
      );
    }
    if (roundState.status === "failed") {
      throw new ConsoleError(409, "round_not_evaluated", "A failed round cannot be deployed.");
    }
    if (!source.connectionModes.includes("pull")) {
      throw new ConsoleError(
        409,
        "push_only_source",
        "This source is push-only; export a signed proof-bundle instead of online deploy.",
      );
    }

    const baseHash = roundState.base_hash ?? "absent";
    const baseBinding: BindingVersion = roundState.base_binding ?? {
      binding_id: targetInfo.bindingId,
      digest: baseHash,
      generation: 0,
    };
    if (!hasTargetEvidence(row, roundState, split)) {
      throw new RsiError("verification_gate_failed", "Missing target execution evidence.", { phase: "push" });
    }
    let proof: VerificationProof;
    const requestId =
      body.request_id ?? `dep-${row.expId}-r${round}-${roundState.candidate_hash.slice(0, 12)}`;
    const key = {
      action: "push" as const,
      sourceId: source.sourceId,
      agentId: source.agentId ?? "default_agent",
      scope: targetInfo.scope,
      bindingId: targetInfo.bindingId,
      requestId,
    };
    let targetProofRef: ProofRef | undefined = roundState.target_proof_ref;
    let isOverride = false;

    if (body.override !== undefined) {
      if (!auth.scopes.includes("skills:override")) {
        throw new ConsoleError(
          403,
          "permission_denied",
          "The token lacks the skills:override scope.",
        );
      }
      if (
        roundState.stages.holdout_eval.status !== "completed" ||
        roundState.holdout_baseline === undefined ||
        roundState.holdout_candidate === undefined ||
        roundState.holdout_binding !== holdoutBinding(row, source, roundState, holdoutIds)
      ) {
        throw new ConsoleError(
          409,
          "round_not_evaluated",
          "Holdout evaluation is required before override.",
        );
      }
      // Check the caller and holdout above even on retry. Reuse the original approval
      // time and signatures. reserveTargetWrite checks the complete intent before dispatch.
      const previous = unified ? this.deps.repo.targetWriteProofs(key) : undefined;
      if (previous) {
        proof = previous.proof;
        targetProofRef = previous.verification;
      } else {
        const comparisons = compareHoldout(
          roundState.holdout_baseline, roundState.holdout_candidate, holdoutIds, row.runsPerCase, roundState,
        );
        const overrideObj: ProofOverride = {
          approved_by: auth.actor,
          approved_at: this.deps.now().toISOString(),
          reason: body.override.reason,
          acknowledged_regressions: body.override.acknowledged_regressions ?? [],
        };
        const { issued, targetIssued } = this.issueRoundProofs(
          row, source, benchmark, baseBinding, roundState.candidate_hash,
          roundState.holdout_baseline, roundState.holdout_candidate, comparisons, overrideObj,
        );
        if (!issued.ok) {
          throw new RsiError("verification_gate_failed", "Override proof could not be issued.", {
            phase: "push",
            details: { reasons: issued.reasons.join(",") },
          });
        }
        proof = issued.proof;
        targetProofRef = targetIssued?.ok ? targetIssued.proof_ref : undefined;
      }
      roundState.target_proof_ref = targetProofRef;
      isOverride = true;
      roundState.verification_proof = proof;
      roundState.gate_status = "overridden";
    } else {
      if (
        roundState.stages.holdout_eval.status !== "completed" ||
        roundState.verification_proof === undefined ||
        roundState.verification_proof.gate_decision !== "approved"
      ) {
        throw new RsiError(
          "verification_gate_failed",
          "Round does not hold an L3-approved VerificationProof.",
          {
            phase: "push",
            details: { reasons: (roundState.gate_reasons ?? ["proof_missing"]).join(",") },
          },
        );
      }
      proof = roundState.verification_proof;
    }

    if (proof.gate_policy !== row.gatePolicy || (row.gatePolicy === "holdout_mean_gt_3pp_v1" &&
        targetProofRef?.proof.gate_digest !== targetGateDigest(proof))) conflict();
    const selfCheck = verifyVerificationProof(proof, {
      target: {
        agent_id: source.agentId ?? "default_agent",
        source_id: source.sourceId,
        harness_type: source.harnessType,
      },
      skills: [{ name: row.skillName, bundle_sha256: roundState.candidate_hash }],
      base_hashes: { [row.skillName]: baseHash },
      trusted_keys: this.deps.proofKeys.publicKeyMap(),
      require_signature: true,
    });
    if (!selfCheck.ok) {
      throw new RsiError(
        "verification_gate_failed",
        "Stored proof failed cryptographic verification.",
        {
          phase: "push",
          details: { step: String(selfCheck.step), reason: selfCheck.reason },
        },
      );
    }

    const nowIso = this.deps.now().toISOString();

    if (unified) {
      if (targetProofRef === undefined) {
        throw new RsiError("verification_gate_failed", "Round does not hold a target ProofRef.", {
          phase: "push",
        });
      }
      const targetSelfCheck = verifyTargetProof(targetProofRef, {
        source_id: source.sourceId,
        agent_id: source.agentId ?? "default_agent",
        target_id: targetInfo.targetId,
        binding_id: targetInfo.bindingId,
        scope: targetInfo.scope,
        base: baseBinding,
        candidate_digest: roundState.candidate_hash,
        trusted_keys: this.deps.proofKeys.publicKeyMap(),
        require_signature: true,
        now: this.deps.now(),
      });
      if (!targetSelfCheck.ok) {
        throw new RsiError(
          "verification_gate_failed",
          "Stored target ProofRef failed cryptographic verification.",
          {
            phase: "push",
            details: { reason: targetSelfCheck.reason },
          },
        );
      }
      const candidate = roundState.candidate_binding!;
      const verification = targetProofRef;
      // Override proofs contain the approval time. Bind retries to the approved inputs
      // and actor, but keep the first proof and grant together across restarts.
      const intent = {
        expId: row.expId, round, candidate, rollout: body.rollout_stage ?? "canary",
        approval: body.override
          ? { actor: auth.actor, ...body.override, holdout: roundState.holdout_binding }
          : verification,
      };
      // After a lost response L2 may already have advanced the binding.
      // Reuse the original signed request so L2 can reconcile it under its lock.
      if (!this.deps.repo.targetWriteProofs(key)) {
        if (targetInfo.scope !== "default") {
          await pullScopedSkill(this.deps.adapterClient, source, targetInfo, baseBinding, "publish", state.project ? state.project.worktreeId ?? row.projectId : undefined);
        } else if (needsTargetBinding(row)) {
          await this.pullVerifiedSkill(row, source, baseBinding, "publish");
        }
      }
      const write = this.deps.repo.reserveTargetWrite(key, intent, () => ({
        proof,
        request: {
          ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
          request_id: requestId,
          scope: targetInfo.scope,
          candidate,
          verification,
          grant_ref: issuePublishGrant({
            action: "push",
            source_id: source.sourceId,
            agent_id: key.agentId,
            scope: targetInfo.scope,
            binding_id: targetInfo.bindingId,
            expected_current: baseBinding,
            target_digest: candidate.candidate_digest,
            now: this.deps.now(),
          }, this.deps.proofKeys),
        },
      }));
      const publishGrant = write.request.grant_ref;
      proof = write.proof!;
      const send = () => sendTargetWrite(this.deps.repo, key, write.request,
        () => this.deps.adapterClient.pushTarget(source, write.request), write.receipt);
      let receipt = write.receipt;
      if (!receipt) {
        receipt = await send();
      } else if (
        roundState.deployed?.request_id === requestId &&
        Date.parse(publishGrant.expires_at) > this.deps.now().getTime() &&
        this.deps.repo.isLiveTargetWrite(key, targetInfo.targetId, receipt)
      ) {
        // The same signed request asks L2 for its current receipt. Only evidence
        // may change. Never re-apply the deployment to the experiment or replicas.
        const latest = await send();
        receipt = { ...receipt, usage_evidence: latest.usage_evidence };
        this.deps.repo.refreshTargetReceipt(key, receipt);
      }
      const pushRes: SkillsPushResponse = {
        backup_id: receipt.restore_ref,
        applied: [targetInfo.targetId],
        skipped: [],
        conflicts: [],
        diffs: [
          {
            name: targetInfo.targetId,
            added: roundState.candidate_diff?.added ?? [],
            modified: roundState.candidate_diff?.modified ?? [targetInfo.targetId],
            removed: roundState.candidate_diff?.removed ?? [],
          },
        ],
        bundle_hashes: { [targetInfo.targetId]: receipt.applied_version.digest },
        trust_state: "active",
      };
      if (write.receipt) {
        recordAudit(this.deps.repo, this.deps.now, {
          projectId: row.projectId, sourceId: source.sourceId, actor: auth.actor,
          tokenId: auth.token.tokenId, action: isOverride ? "experiment.override" : "experiment.deploy",
          proofSha256: proof.proof_sha256, backupId: receipt.restore_ref, result: "deployed",
          details: { exp_id: row.expId, round, request_id: requestId, replay: true },
        });
        return { push: pushRes, write_receipt: receipt, proof_sha256: proof.proof_sha256,
          gate_decision: proof.gate_decision };
      }
      roundState.verification_proof = proof;
      roundState.target_proof_ref = write.request.verification;
      roundState.publish_grant = publishGrant;
      roundState.write_receipt = receipt;
      roundState.deployed = {
        backup_id: receipt.restore_ref,
        restore_ref: receipt.restore_ref,
        request_id: requestId,
        deployed_at: nowIso,
        override: isOverride,
      };
      roundState.status = "deployed";
      row.status = "deployed";
      if (isOverride) {
        this.deps.repo.updateTargetVersionVerification({
          sourceId: source.sourceId,
          scope: targetInfo.scope,
          targetId: targetInfo.targetId,
          expId: row.expId,
          round,
          approved: true,
          baselineScore: roundState.holdout_baseline?.metrics.score ?? null,
          candidateScore: roundState.holdout_candidate?.metrics.score ?? null,
          deltaScore: roundState.delta?.score ?? null,
          proofSha256: proof.proof_sha256,
          at: nowIso,
        });
      }
      this.deps.repo.markTargetVersionDeployed({
        sourceId: source.sourceId,
        scope: targetInfo.scope,
        targetId: targetInfo.targetId,
        expId: row.expId,
        round,
        candidateDigest: roundState.candidate_hash,
        appliedDigest: receipt.applied_version.digest,
        harnessGeneration: receipt.applied_version.generation,
        restoreRef: receipt.restore_ref,
        proofSha256: proof.proof_sha256,
        at: nowIso,
      });
      await this.saveExperiment(row, nowIso);
      this.deps.repo.finishTargetWrite(key, receipt);

      recordAudit(this.deps.repo, this.deps.now, {
        projectId: row.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: isOverride ? "experiment.override" : "experiment.deploy",
        proofSha256: proof.proof_sha256,
        backupId: receipt.restore_ref,
        result: "deployed",
        details: {
          exp_id: row.expId,
          round,
          target_id: targetInfo.targetId,
          binding_id: targetInfo.bindingId,
          candidate_hash: roundState.candidate_hash,
          gate_decision: proof.gate_decision,
          rollout_stage: body.rollout_stage ?? "canary",
          grant_id: publishGrant.grant_id,
          ...(isOverride
            ? {
                override_reason: body.override?.reason ?? null,
                acknowledged_regressions: body.override?.acknowledged_regressions ?? [],
              }
            : {}),
        },
      });

      return {
        push: pushRes,
        write_receipt: receipt,
        proof_sha256: proof.proof_sha256,
        gate_decision: proof.gate_decision,
      };
    }

    // An L2 Skill rollback retires its push receipts before L3 sees the response.
    // Replaying a completed deployment at L2 could therefore undo that rollback.
    const previous = roundState.deployed;
    const saved = roundState.legacy_push;
    const sameRequest = previous?.request_id === requestId;
    const rollout = body.rollout_stage ?? "canary";
    if (saved?.retired_request_ids.includes(requestId) || (sameRequest && this.wasRolledBack(row, round))) {
      throw new ConsoleError(409, "request_id_conflict",
        "This Skill deployment was rolled back or superseded. Review the current version before deploying again.");
    }
    if (sameRequest) {
      if (!saved) {
        throw new ConsoleError(409, "request_id_conflict",
          "This Skill deployment predates stored receipts. Check its status before deploying again.");
      }
      if (previous.override !== isOverride || saved.proof_sha256 !== proof.proof_sha256 || saved.rollout_stage !== rollout) {
        throw new ConsoleError(409, "request_id_conflict", "This request_id carried another deployment.");
      }
      recordAudit(this.deps.repo, this.deps.now, {
        projectId: row.projectId, sourceId: source.sourceId, actor: auth.actor, tokenId: auth.token.tokenId,
        action: isOverride ? "experiment.override" : "experiment.deploy", result: "deployed",
        proofSha256: proof.proof_sha256, backupId: saved.response.backup_id ?? null,
        details: { exp_id: row.expId, round, request_id: requestId, replay: true },
      });
      return { push: { ...saved.response, already_applied: true }, proof_sha256: proof.proof_sha256,
        gate_decision: proof.gate_decision };
    }

    const pushRes = await this.deps.adapterClient.pushSkills(source, {
      ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
      mode: "merge",
      skills: [roundState.candidate_bundle!],
      base_hashes: { [row.skillName]: baseHash },
      request_id: requestId,
      verification: proof,
      rollout_stage: rollout,
      backup_before_write: true,
    });

    roundState.legacy_push = {
      proof_sha256: proof.proof_sha256, rollout_stage: rollout, response: pushRes,
      retired_request_ids: [...(saved?.retired_request_ids ?? []), ...(previous && !sameRequest ? [previous.request_id] : [])],
    };
    roundState.deployed = {
      ...(pushRes.backup_id !== undefined ? { backup_id: pushRes.backup_id } : {}),
      request_id: requestId,
      deployed_at: nowIso,
      override: isOverride,
    };
    roundState.status = "deployed";
    row.status = "deployed";
    if (isOverride) {
      this.deps.repo.updateTargetVersionVerification({
        sourceId: source.sourceId,
        scope: targetInfo.scope,
        targetId: targetInfo.targetId,
        expId: row.expId,
        round,
        approved: true,
        baselineScore: roundState.holdout_baseline?.metrics.score ?? null,
        candidateScore: roundState.holdout_candidate?.metrics.score ?? null,
        deltaScore: roundState.delta?.score ?? null,
        proofSha256: proof.proof_sha256,
        at: nowIso,
      });
    }
    const existingTarget = this.deps.repo.getTarget(
      source.sourceId,
      targetInfo.scope,
      targetInfo.targetId,
    );
    this.deps.repo.markTargetVersionDeployed({
      sourceId: source.sourceId,
      scope: targetInfo.scope,
      targetId: targetInfo.targetId,
      expId: row.expId,
      round,
      candidateDigest: roundState.candidate_hash,
      appliedDigest: pushRes.bundle_hashes?.[row.skillName] ?? roundState.candidate_hash,
      harnessGeneration: (existingTarget?.liveGeneration ?? 0) + 1,
      restoreRef: pushRes.backup_id ?? null,
      proofSha256: proof.proof_sha256,
      at: nowIso,
    });
    await this.saveExperiment(row, nowIso);

    recordAudit(this.deps.repo, this.deps.now, {
      projectId: row.projectId,
      sourceId: source.sourceId,
      actor: auth.actor,
      tokenId: auth.token.tokenId,
      action: isOverride ? "experiment.override" : "experiment.deploy",
      proofSha256: proof.proof_sha256,
      backupId: pushRes.backup_id ?? null,
      result: "deployed",
      details: {
        exp_id: row.expId,
        round,
        candidate_hash: roundState.candidate_hash,
        gate_decision: proof.gate_decision,
        rollout_stage: body.rollout_stage ?? "canary",
        ...(isOverride
          ? {
              override_reason: body.override?.reason ?? null,
              acknowledged_regressions: body.override?.acknowledged_regressions ?? [],
            }
          : {}),
      },
    });

    return {
      push: pushRes,
      proof_sha256: proof.proof_sha256,
      gate_decision: proof.gate_decision,
    };
  }

  async exportProofBundle(
    auth: ConsoleAuthContext,
    expId: string,
    round: number,
  ): Promise<Record<string, unknown>> {
    const benchmark = await this.loadCurrentBenchmark(this.assertExperimentOwned(auth, expId), round);
    this.assertNoActiveRun(expId);
    const row = this.assertExperimentOwned(auth, expId);
    const roundState = this.stateOf(row).rounds[String(round)];
    if (
      roundState === undefined ||
      roundState.status === "failed" || evaluationPlan(row, round)?.recovery?.policy === "observe" ||
      !!evaluationPlan(row, round)?.comparison ||
      runtimeEvidenceIssue(evaluationPlan(row, round), row.runtime) ||
      roundState.verification_proof?.gate_policy !== row.gatePolicy ||
      !hasTargetEvidence(row, roundState, this.stateOf(row).split ?? benchmark.split) ||
      (roundState.candidate_bundle === undefined && roundState.candidate_binding === undefined) ||
      roundState.stages.holdout_eval.status !== "completed" ||
      roundState.verification_proof === undefined ||
      roundState.verification_proof.candidate_hashes[row.skillName] !== roundState.candidate_hash
    ) {
      throw new ConsoleError(
        409,
        "proof_not_available",
        "This round does not have a signed VerificationProof to export.",
      );
    }
    const targetInfo = experimentTargetOf(row);
    // Legacy proofs have no scope. Keep them internal even for historical and override rounds.
    const scoped = targetInfo.scope !== "default";
    const targetRef = roundState.target_proof_ref;
    if (scoped && (!targetRef || !roundState.base_binding || !roundState.candidate_hash ||
        !verifyTargetProof(targetRef, {
          source_id: row.sourceId,
          agent_id: row.agentId ?? "default_agent",
          target_id: targetInfo.targetId,
          binding_id: targetInfo.bindingId,
          scope: targetInfo.scope,
          base: roundState.base_binding,
          candidate_digest: roundState.candidate_hash,
          trusted_keys: this.deps.proofKeys.publicKeyMap(),
          require_signature: true,
          now: this.deps.now(),
        }).ok)) {
      throw new ConsoleError(409, "proof_not_available", "No matching scoped target proof.");
    }
    const keyId = scoped ? targetRef?.signature.key_id : roundState.verification_proof.signature?.key_id;
    const keyInfo = this.deps.proofKeys.listPublicKeys().find((k) => k.key_id === keyId);
    return {
      protocol_version: "v1",
      exp_id: row.expId,
      round,
      source_id: row.sourceId,
      target_kind: targetInfo.targetKind,
      target_id: targetInfo.targetId,
      binding_id: targetInfo.bindingId,
      scope: targetInfo.scope,
      operation: targetInfo.operation,
      skill_bundle: roundState.candidate_bundle ?? null,
      candidate_binding: roundState.candidate_binding ?? null,
      base_hashes: { [row.skillName]: roundState.base_hash ?? "absent" },
      ...(!scoped ? { verification_proof: roundState.verification_proof } : {}),
      target_proof_ref: roundState.target_proof_ref ?? null,
      ...(keyInfo !== undefined
        ? {
            proof_public_key: {
              key_id: keyInfo.key_id,
              alg: keyInfo.alg,
              public_key: keyInfo.public_key,
            },
          }
        : {}),
    };
  }

  hasActiveRuns(): boolean { return this.inFlightRuns.size > 0; }

  async flushActiveRuns(): Promise<void> {
    if (this.inFlightRuns.size === 0) return;
    await Promise.allSettled([...this.inFlightRuns]);
  }

  private async executeStageRun(
    runRow: RsiExperimentRunRow,
    auth: ConsoleAuthContext,
    requestedStage: ExperimentStage,
    resume = false,
  ): Promise<void> {
    let project = this.deps.repo.getExperiment(runRow.expId) ?? undefined;
    if (project && !evaluationPlan(project, runRow.round)) project = undefined;
    let retry = runRow.events.some(e => (e as RunEventRecord).event === "diagnostic.retry");
    const emit = (event: string, data: Record<string, unknown>) => {
      const ts = this.deps.now().toISOString();
      if (event === "diagnostic.retry") retry = true;
      const plan = project && evaluationPlan(project, runRow.round);
      if (project && plan && event !== "model.call") {
        data = { ...data, trial_progress: trialProgress(plan, project.runsPerCase, retry) };
      }
      const rec = this.deps.eventBus.emit(runRow.runId, event, data, ts);
      runRow.events.push(rec);
      runRow.updatedAt = ts;
      if (project && ["case.completed", "trial.recorded", "model.call", "model.retry", "diagnostic.retry"].includes(event)) {
        this.deps.repo.checkpointProject(project, runRow);
      } else this.deps.repo.upsertExperimentRun(runRow);
    };

    try {
      runRow.status = "running";
      this.pauseControls.set(runRow.expId, {
        requested: false, record: () => emit("run.pause_requested", { run_id: runRow.runId }),
      });
      emit(resume ? "run.resumed" : "run.started", {
        run_id: runRow.runId,
        exp_id: runRow.expId,
        round: runRow.round,
        stage: requestedStage,
        actor: auth.actor,
        token_id: auth.token.tokenId,
      });

      const pending: StageSlotName[] = requestedStage === "auto" ? [...AUTO_STAGE_ORDER] : [requestedStage];

      while (pending.length) {
        const stage = pending.shift()!;
        this.assertNotPaused(runRow.expId);
        const exp = this.assertExperimentOwned(auth, runRow.expId);
        const state = this.stateOf(exp);
        const plan = evaluationPlan(exp, runRow.round);
        if (plan) project = exp;
        let roundState: ExperimentRoundState | undefined;
        try {
          const source = this.experimentSource(auth, exp);
          const benchmark = await this.deps.benchmarks.getBenchmarkDetail(
            exp.projectId,
            exp.benchmarkId,
          );
          this.assertBenchmarkCurrent(exp, benchmark.content_sha256);
          const split = state.split ?? benchmark.split;
          const prior = state.rounds[String(runRow.round)];
          if (resume && prior?.stages[stage].status === "completed") continue;
          roundState = resume && prior?.stages[stage].status === "running"
            ? prior : prepareStage(state, runRow.round, stage, runRow.runId);
          exp.state = state as unknown as Record<string, unknown>;

          roundState.stages[stage] = {
            status: "running",
            updated_at: this.deps.now().toISOString(),
          };
          if (stage === "diagnose_eval") exp.splitLocked = true;
          exp.status = "running";
          await this.saveExperiment(exp, this.deps.now().toISOString());
          const recovery = plan?.recovery;
          const previous = state.superseded?.[runRow.runId];
          const correction = recovery ? {
            recovery, previous, emit, pausing: () => this.isPausing(exp.expId),
            recorded: () => emit("model.call", { stage, attempt: recovery.attempts.length + 1 }),
          } : undefined;
          emit("stage.started", { exp_id: exp.expId, round: runRow.round, stage,
            ...(recovery && (stage === "diagnose" || stage === "propose") ? { attempt: recovery.attempts.length + 1 } : {}) });
          if (this.isPausing(exp.expId)) throw new PauseRequested();
          let verification: UpdateTargetVersionVerificationInput | undefined;
          if (stage === "diagnose_eval") {
            await this.runDiagnoseEvalStage(exp, source, benchmark, split, roundState, emit);
          } else if (stage === "holdout_eval") {
            verification = await this.runHoldoutEvalStage(exp, source, benchmark, split, roundState, emit);
          } else {
            let issue: DiagnosticFailure | undefined;
            try {
              if (stage === "diagnose") {
                await this.runDiagnoseStage(exp, source, roundState, correction);
              } else {
                await this.runProposeStage(exp, source, benchmark, split, roundState, emit, correction);
                issue = this.checkDiagnostics(exp, roundState, split);
              }
            } catch (err) {
              if (!recovery || !(err instanceof ModelRetriesExhausted)) throw err;
              recovery.exhausted = err.reason;
            }
            // A valid diagnosis can identify only non-Skill issues. Do not invent a proposal or
            // spend a format retry. Observation may still use the already scored first attempt.
            const reportOnly = stage === "diagnose" && correction && !correction.recovery.exhausted &&
              roundState.clusters?.length && !roundState.clusters.some(repairable);
            const observed = reportOnly && recovery?.policy === "observe" && previous?.diagnostic_candidate
              ? previous : undefined;
            if (reportOnly && !observed) {
              roundState.status = exp.status = "diagnosis_only";
              roundState.stages.diagnose = { status: "completed", updated_at: this.deps.now().toISOString() };
              roundState.stages.propose = { status: "skipped" };
              roundState.stages.holdout_eval = { status: "skipped" };
              await this.saveExperiment(exp, this.deps.now().toISOString());
              emit("stage.completed", { exp_id: exp.expId, round: runRow.round, stage, result: "diagnosis_only" });
              break;
            }
            if (correction && (stage === "propose" || correction.recovery.exhausted || observed)) {
              const choice = observed ? { action: "select" as const, candidate: observed }
                : chooseCandidate(correction, roundState, issue);
              if (choice.action !== "select" || choice.candidate !== roundState) {
                roundState.status = "diagnostic_rejected";
                roundState.stages[stage] = { status: "completed", updated_at: this.deps.now().toISOString() };
                if (stage === "diagnose") roundState.stages.propose = { status: "skipped" };
                roundState.stages.holdout_eval = { status: "skipped" };
              }
              if (choice.action === "retry") {
                // Checkpoint the rewind before calling another model. Reuse the original baseline.
                prepareStage(state, runRow.round, "diagnose", runRow.runId);
                emit("diagnostic.retry", { stage, attempt: 2, reason: choice.reason });
                pending.unshift("diagnose", "propose");
                continue;
              }
              if (choice.action === "reject") {
                roundState.gate_status = "rejected";
                roundState.gate_reasons = [choice.reason];
                roundState.status = exp.status = "gate_rejected";
                await this.saveExperiment(exp, this.deps.now().toISOString());
                emit("stage.completed", { exp_id: exp.expId, round: runRow.round, stage, gate_status: "rejected" });
                break;
              }
              if (choice.candidate !== roundState) {
                state.superseded![runRow.runId] = roundState;
                roundState = choice.candidate;
                state.rounds[String(runRow.round)] = roundState;
                roundState.stages.holdout_eval = { status: "pending" };
                if (stage === "diagnose") pending.shift(); // already have a scored proposal
              }
              const { scope, targetId } = experimentTargetOf(exp);
              const target = this.deps.repo.getTarget(source.sourceId, scope, targetId);
              if (isUnifiedTargetExperiment(exp) && (!target || target.liveAssetDigest !== roundState.base_hash ||
                  target.liveGeneration !== roundState.base_binding?.generation)) conflict();
              this.recordUnifiedCandidate(exp, source, roundState, target ?? undefined);
            }
          }
          this.assertNotPaused(runRow.expId);
          roundState.stages[stage] = {
            status: "completed",
            updated_at: this.deps.now().toISOString(),
          };
          roundState.status =
            stage === "holdout_eval"
              ? roundState.gate_status === "approved"
                ? "awaiting_deploy"
                : "gate_rejected"
              : `${stage}_done`;
          if (stage === "holdout_eval" && (plan?.comparison ||
              (recovery?.policy === "observe" && !roundState.gate_status))) roundState.status = "compared";
          exp.status = stage === "holdout_eval" ? roundState.status : "ready";
          if (stage === "diagnose" && !plan?.comparison && noChangeNeeded(roundState, split.diagnostic, exp.runsPerCase)) {
            roundState.status = exp.status = "no_change";
            roundState.stages.propose = { status: "skipped" };
            roundState.stages.holdout_eval = { status: "skipped" };
          }
          exp.state = state as unknown as Record<string, unknown>;
          await this.saveExperiment(exp, this.deps.now().toISOString());
          // Publish verification only after the completed holdout has been saved.
          if (verification) {
            this.deps.repo.updateTargetVersionVerification(verification);
            const proof = roundState.verification_proof;
            if (proof) emit("proof.issued", {
              exp_id: exp.expId, round: runRow.round,
              proof_sha256: proof.proof_sha256, gate_decision: proof.gate_decision,
            });
          }
          emit("stage.completed", {
            exp_id: exp.expId,
            round: runRow.round,
            stage,
            gate_status: roundState.gate_status,
          });
          if (roundState.status === "no_change") break;
        } catch (err) {
          if (err instanceof PauseRequested && plan && roundState) {
            exp.status = "paused";
            await this.saveExperiment(exp, this.deps.now().toISOString());
            runRow.status = "paused";
            emit("run.paused", { stage, reason: err.message || "user" });
            return;
          }
          // A failed read before prepareStage must not replace a previous attempt.
          if (!roundState) {
            roundState = state.rounds[String(runRow.round)];
            if (roundState?.stages[stage].status !== "pending") throw err;
          }
          const isPaused = err instanceof ConsoleError && err.code === "run_paused";
          const message = err instanceof Error ? err.message : String(err);
          roundState.stages[stage] = isPaused
            ? {
                status: "pending",
                updated_at: this.deps.now().toISOString(),
              }
            : {
                status: "failed",
                updated_at: this.deps.now().toISOString(),
                error: message,
              };
          if (isPaused) {
            roundState.status = "paused";
          } else {
            markRoundFailed(roundState);
          }
          exp.status = isPaused ? "ready" : "failed";
          exp.state = state as unknown as Record<string, unknown>;
          await this.saveExperiment(exp, this.deps.now().toISOString());
          throw err;
        }
      }

      const finalExp = this.deps.repo.getExperiment(runRow.expId)!;
      const finalRound = this.stateOf(finalExp).rounds[String(runRow.round)]!;
      runRow.status = "completed";
      runRow.result = {
        round: runRow.round,
        round_status: finalRound.status,
        gate_status: finalRound.gate_status ?? null,
        candidate_hash: finalRound.candidate_hash ?? null,
        proof_sha256: finalRound.verification_proof?.proof_sha256 ?? null,
      };
      emit("run.completed", {
        run_id: runRow.runId,
        exp_id: runRow.expId,
        round: runRow.round,
        stage: requestedStage,
        ...runRow.result,
      });
    } catch (err) {
      const code =
        err instanceof RsiError || err instanceof ConsoleError ? err.code : "experiment_failed";
      const message = err instanceof Error ? err.message : String(err);
      runRow.status = "failed";
      runRow.error = { code, message };
      emit("run.failed", {
        run_id: runRow.runId,
        exp_id: runRow.expId,
        round: runRow.round,
        stage: requestedStage,
        code,
        message,
        actor: auth.actor,
        token_id: auth.token.tokenId,
      });
    } finally {
      this.pauseControls.delete(runRow.expId);
      if (runRow.status !== "paused") this.deps.eventBus.complete(runRow.runId);
    }
  }

  private async runDiagnoseEvalStage(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    benchmark: Awaited<ReturnType<BenchmarkStore["getBenchmarkDetail"]>>,
    split: BenchmarkSplit,
    roundState: ExperimentRoundState,
    emit: (event: string, data: Record<string, unknown>) => void,
  ): Promise<void> {
    const diagCases = benchmark.cases.filter((c) => split.diagnostic.includes(c.case_id));
    if (diagCases.length === 0) {
      throw new ConsoleError(
        409,
        "stage_precondition_failed",
        "The diagnostic split has no cases.",
      );
    }
    const seededBundle = this.stateOf(exp).seeded_skill_bundle ?? null;
    const targetInfo = experimentTargetOf(exp);
    const plan = evaluationPlan(exp, roundState.round);
    if (targetInfo.scope !== "default" || needsTargetBinding(exp)) {
      const initial = plan?.target.version ?? (roundState.round === 1 ? this.stateOf(exp).initial_scoped_binding : undefined);
      const live = targetInfo.scope !== "default"
        ? await this.scopedBase(exp, source, initial)
        : await this.pullVerifiedSkill(exp, source, initial);
      if (seededBundle && seededBundle.content_sha256 !== live.asset.digest) {
        throw new ConsoleError(409, "binding_conflict", "Seeded Skill differs from the live binding.");
      }
      const { liveVersion } = this.deps.repo.syncTargetFromHarness({
        sourceId: source.sourceId, projectId: exp.projectId, agentId: source.agentId,
        descriptor: live.target, asset: live.asset, targetValue: live.target_value,
        at: this.deps.now().toISOString(),
      });
      roundState.base_version_num = liveVersion.versionNum;
      roundState.base_version_tag = liveVersion.versionTag;
      roundState.base_bundle = live.asset.body as SkillBundle | null;
      roundState.base_hash = live.asset.digest;
      roundState.base_asset = live.asset;
      roundState.base_binding = live.binding_version;
      roundState.base_value = live.target_value;
    } else if (plan) {
      const { version, bundle } = await this.verificationBase(exp, source, plan.target.version);
      roundState.base_binding = version;
      roundState.base_hash = version.digest;
      roundState.base_bundle = bundle;
      roundState.base_asset = { kind: "skill", format: "skill-bundle/1", digest: version.digest, body: bundle };
      roundState.base_value = markdown(bundle);
      roundState.base_version_tag = "v0";
      roundState.base_version_num = 0;
    } else if (roundState.base_version_tag === undefined) {
      const storedLive = this.deps.repo.getTargetVersion(
        source.sourceId,
        targetInfo.scope,
        targetInfo.targetId,
        "live",
      );
      if (storedLive !== null) {
        roundState.base_version_num = storedLive.versionNum;
        roundState.base_version_tag = storedLive.versionTag;
        roundState.base_hash = storedLive.assetDigest;
        roundState.base_binding = {
          binding_id: storedLive.bindingId,
          digest: storedLive.assetDigest,
          generation: storedLive.harnessGeneration ?? 1,
        };
        if (storedLive.asset !== null) {
          roundState.base_asset = storedLive.asset;
          roundState.base_value =
            storedLive.targetValue ?? extractTargetValue(storedLive.asset, targetInfo.targetId);
        }
      } else if (seededBundle !== null) {
        roundState.base_bundle = seededBundle;
        roundState.base_hash = seededBundle.content_sha256;
        roundState.base_version_num = 0;
        roundState.base_version_tag = "v0";
      } else {
        roundState.base_version_num = 0;
        roundState.base_version_tag = "v0";
      }
    }
    const baseEval = plan ? (await evaluateProject(this.requireDriver(exp, "evaluateSide"),
      { experiment: exp, source, cases: diagCases, concurrency: this.evalConcurrency(exp, roundState.round) }, roundState, "diagnose_eval",
      () => this.isPausing(exp.expId), emit)).baseline! : await this.requireDriver(exp, "evaluateSide")({
      experiment: exp,
      source,
      round: roundState.round,
      splitName: "diagnostic",
      side: "baseline",
      cases: diagCases,
      skillBundle: roundState.base_bundle ?? seededBundle,
      ...(roundState.base_binding ? { baseBinding: roundState.base_binding } : {}),
      ...(roundState.base_asset ? { baseAsset: roundState.base_asset } : {}),
      concurrency: this.evalConcurrency(exp, roundState.round),
      onCaseDone: (caseId, score) => {
        emit("case.completed", {
          round: roundState.round,
          stage: "diagnose_eval",
          case_id: caseId,
          score,
        });
        this.assertNotPaused(exp.expId);
      },
    });
    if (targetInfo.scope !== "default" && baseEval.agent_state_version !== roundState.base_hash) {
      throw new ConsoleError(409, "binding_conflict", "Diagnostic baseline differs from the scoped Skill.");
    }
    if (plan?.recovery) evidenceScores("diagnostic", split.diagnostic, exp.runsPerCase)(baseEval);
    roundState.diagnostic_baseline = baseEval;

    await this.deps.benchmarks.appendEvaluation(exp.projectId, exp.benchmarkId, {
      time: this.deps.now().toISOString(),
      agentId: source.agentId,
      version: baseEval.agent_state_version,
      provider: exp.runtime.provider,
      modelId: exp.runtime.model_id,
      thinkingLevel: exp.runtime.thinking,
      summaryTitle: baseEval.summary_title ?? `Diagnostic baseline round ${roundState.round}`,
      summary: baseEval.summary,
      score: baseEval.metrics.score,
      cost: baseEval.metrics.cost_usd ?? null,
      durationMs: baseEval.metrics.duration_ms ?? 0,
      cases: toScoreboardCases(baseEval.case_scores),
    });

    // Pin any matching stored revisions for auditability & GC immunity.
    for (const cs of baseEval.case_scores) {
      for (const r of cs.runs) {
        const stored = this.deps.repo.getSession(source.sourceId, r.session_id);
        if (stored !== null) {
          this.deps.repo.pinRevision({
            pinId: `pin_${randomBytes(10).toString("base64url")}`,
            sourceId: source.sourceId,
            sessionId: stored.sessionId,
            revision: stored.storedRevision,
            contentSha256: stored.contentSha256,
            benchmarkId: exp.benchmarkId,
            createdAt: this.deps.now().toISOString(),
          });
        }
      }
    }
  }

  private async loadSeedSessions(source: RsiSourceRow, exp: RsiExperimentRow): Promise<SeedSessionEvidence[]> {
    const out: SeedSessionEvidence[] = [];
    const { sourceId } = source;
    const { seed_session_ids: ids, seed_previews: previews } = this.stateOf(exp);
    if (!ids?.length) return out;
    // Before stored references were persisted, creation already pinned each seed at exp.createdAt.
    // Accept only an unambiguous original pin. Never fall back to the latest pushed session.
    const legacyPins = previews ? [] : this.deps.repo.listPinsByBenchmark(exp.benchmarkId)
      .filter(pin => pin.sourceId === sourceId && pin.createdAt === exp.createdAt);
    for (const sessionId of ids) {
      const ref = previews?.find(item => item.session_id === sessionId);
      if (previews && !ref) conflict();
      const live = ref && ref.stored_revision === undefined
        ? await previewSession(this.deps.adapterClient, source, sessionId, ref.digest) : null;
      let session;
      let records;
      if (live) {
        session = { sessionId, status: live.session.status, startedAt: live.session.started_at, updatedAt: live.session.updated_at };
        records = live.records;
      } else {
        const pins = legacyPins.filter(pin => pin.sessionId === sessionId);
        const revision = ref?.stored_revision ?? pins[0]?.revision;
        if (!revision || pins.some(pin => pin.revision !== revision)) conflict();
        const saved = this.deps.repo.getRevision(sourceId, sessionId, revision);
        if (!saved || !this.deps.ingest ||
            (ref && ref.digest !== saved.contentSha256 + ":" + saved.metadataSha256) ||
            pins.some(pin => pin.contentSha256 !== saved.contentSha256)) conflict();
        session = { sessionId, status: saved.header.status, startedAt: saved.header.started_at, updatedAt: saved.header.updated_at };
        records = await this.deps.ingest.readSessionRecords(saved.blobSha256);
        if (!records) conflict();
      }
      const toolCalls: Array<{ name: string; is_error?: boolean; output_preview?: string }> = [];
      const callIndexById = new Map<string, number>();
      const messages: Array<{ role: string; text: string }> = [];
      let inputTokens = 0;
      let outputTokens = 0;
      for (const rec of records) {
        const payload = (rec?.payload ?? {}) as unknown as Record<string, unknown>;
        if (rec.type === "model_msg") {
          if (payload.type === "text" && typeof payload.text === "string" && payload.text.trim() !== "") {
            messages.push({
              role: typeof payload.role === "string" ? payload.role : "assistant",
              text: payload.text.slice(0, 1024),
            });
          } else if (payload.type === "tool_call") {
            const idx = toolCalls.length;
            toolCalls.push({
              name: typeof payload.name === "string" && payload.name.trim() !== "" ? payload.name : "tool",
            });
            if (typeof payload.call_id === "string" && payload.call_id !== "") {
              callIndexById.set(payload.call_id, idx);
            }
          } else if (payload.type === "tool_result") {
            const idx =
              typeof payload.call_id === "string" ? callIndexById.get(payload.call_id) : undefined;
            const isError = payload.is_error === true;
            const preview =
              typeof payload.output === "string" && payload.output.trim() !== ""
                ? payload.output.slice(0, 256)
                : undefined;
            if (idx !== undefined && toolCalls[idx] !== undefined) {
              if (isError) toolCalls[idx]!.is_error = true;
              if (preview !== undefined) toolCalls[idx]!.output_preview = preview;
            } else {
              toolCalls.push({
                name: "tool_result",
                ...(isError ? { is_error: true } : {}),
                ...(preview !== undefined ? { output_preview: preview } : {}),
              });
            }
          }
        } else if (
          (rec.type === "event_msg" && payload.type === "token_count") ||
          (rec.type as string) === "usage" ||
          (rec.type as string) === "token_usage"
        ) {
          if (typeof payload.input_tokens === "number" && payload.input_tokens > 0) {
            inputTokens = Math.max(inputTokens, payload.input_tokens);
          }
          if (typeof payload.output_tokens === "number" && payload.output_tokens > 0) {
            outputTokens = Math.max(outputTokens, payload.output_tokens);
          }
        }
      }
      out.push({
        session_id: session.sessionId,
        status: session.status,
        started_at: session.startedAt,
        updated_at: session.updatedAt,
        record_count: records.length,
        tool_calls: toolCalls.slice(-20),
        messages_tail: messages.slice(-10),
        ...(inputTokens > 0 || outputTokens > 0
          ? { token_usage: { input_tokens: inputTokens, output_tokens: outputTokens } }
          : {}),
      });
    }
    return out;
  }

  private async runDiagnoseStage(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    roundState: ExperimentRoundState,
    correction?: RecoveryContext,
  ): Promise<void> {
    if (roundState.diagnostic_baseline === undefined) {
      throw new ConsoleError(
        409,
        "stage_precondition_failed",
        "Run diagnose_eval before diagnose.",
      );
    }
    const seedIds = this.stateOf(exp).seed_session_ids;
    const seedSessions =
      seedIds !== undefined && seedIds.length > 0
        ? await this.loadSeedSessions(source, exp)
        : undefined;
    const plan = evaluationPlan(exp, roundState.round);
    if (plan?.evidenceDigest && evidenceDigest(seedSessions ?? []) !== plan.evidenceDigest) conflict();
    if (plan?.comparison) {
      roundState.clusters = [];
      roundState.diagnosis_summary = "Fixed version comparison";
      return;
    }
    const baselineEval = roundState.diagnostic_baseline;
    const diagnosis = await requestModel(correction, "diagnose", async (retryFeedback, onModelMetrics) => {
      const result = await this.requireDriver(exp, "diagnoseDefects")({
        projectExcerpts: projectPlan(exp)?.excerpts.map(e => e.text),
        experiment: exp, source, round: roundState.round, baselineEval, retryFeedback, onModelMetrics,
        ...(correction ? { currentSkill: markdown(roundState.base_bundle) } : {}),
        ...(seedSessions !== undefined && seedSessions.length > 0 ? { seedSessions } : {}),
      });
      if (result.metrics) onModelMetrics(result.metrics);
      if (correction) validateClusters(result.clusters, baselineEval);
      return result;
    });
    roundState.clusters = diagnosis.clusters;
    roundState.diagnosis_summary = diagnosis.summary;
    roundState.diagnose_input_summary = textOrUndefined(diagnosis.input_summary);
    roundState.diagnose_raw_reply = textOrUndefined(diagnosis.raw_reply);
    roundState.diagnose_metrics = diagnosis.metrics;
    roundState.comparability_warnings = coverageWarningsOf(
      source,
      roundState.diagnostic_baseline.data_coverage,
    );
  }

  private async runProposeStage(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    benchmark: Awaited<ReturnType<BenchmarkStore["getBenchmarkDetail"]>>,
    split: BenchmarkSplit,
    roundState: ExperimentRoundState,
    emit: (event: string, data: Record<string, unknown>) => void,
    correction?: RecoveryContext,
  ): Promise<void> {
    if (roundState.clusters === undefined) {
      throw new ConsoleError(409, "stage_precondition_failed", "Run diagnose before propose.");
    }
    const onCaseDone = (caseId: string, score: number) => {
      emit("case.completed", {
        round: roundState.round,
        stage: "propose",
        side: "candidate",
        case_id: caseId,
        score,
      });
      this.assertNotPaused(exp.expId);
    };
    const targetInfo = experimentTargetOf(exp);
    const unified = isUnifiedTargetExperiment(exp);

    const plan = evaluationPlan(exp, roundState.round);
    const evaluateProposal = async () => {
      const cases = benchmark.cases.filter(c => split.diagnostic.includes(c.case_id));
      const result = await evaluateProject(this.requireDriver(exp, "evaluateSide"), { experiment: exp, source, cases, concurrency: this.evalConcurrency(exp, roundState.round) },
        roundState, "propose", () => this.isPausing(exp.expId), emit);
      roundState.diagnostic_candidate = result.candidate;
    };
    if (plan && roundState.candidate_binding) return evaluateProposal();
    if (unified || plan) {
      let baseTarget: TargetDescriptor | undefined;
      let baseAsset: TargetAsset | undefined;
      let baseValue: unknown;
      let baseBinding: BindingVersion = {
        binding_id: targetInfo.bindingId,
        digest: "absent",
        generation: 0,
      };
      if (targetInfo.scope !== "default") {
        if (!roundState.base_binding || !roundState.base_asset ||
            roundState.base_asset.digest !== roundState.base_binding.digest ||
            roundState.diagnostic_baseline?.agent_state_version !== roundState.base_binding.digest) {
          throw new ConsoleError(409, "binding_conflict", "Missing scoped diagnostic baseline.");
        }
        const pulled = await this.scopedBase(exp, source, roundState.base_binding);
        baseTarget = pulled.target;
        baseBinding = roundState.base_binding;
        baseAsset = roundState.base_asset;
        baseValue = roundState.base_value;
      } else if (needsTargetBinding(exp)) {
        if (!roundState.base_binding) {
          throw new ConsoleError(409, "stage_precondition_failed", "Run strict Skill diagnosis first.");
        }
        const live = await this.pullVerifiedSkill(exp, source, roundState.base_binding);
        baseTarget = live.target;
        baseAsset = live.asset;
        baseValue = live.target_value;
        baseBinding = live.binding_version;
      } else if (plan) {
        if (!roundState.base_binding || !roundState.base_asset) conflict();
        await this.verificationBase(exp, source, plan.target.version);
        baseAsset = roundState.base_asset;
        baseBinding = roundState.base_binding;
        baseValue = roundState.base_value;
      } else if (source.connectionModes.includes("pull") && source.endpointUrl !== null) {
        try {
          const pulled = await this.deps.adapterClient.pullTarget(source, {
            ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
            target_id: targetInfo.targetId,
            scope: targetInfo.scope,
          });
          baseTarget = pulled.target;
          baseAsset = pulled.asset;
          baseValue = pulled.target_value;
          baseBinding = pulled.binding_version;
        } catch (err) {
          if (
            !(err instanceof RsiError) ||
            (String(err.code) !== "target_not_found" && String(err.code) !== "skill_not_found")
          ) {
            throw err;
          }
        }
      }
      const effectiveBaseAsset = baseAsset ?? defaultBaseAsset(exp);
      if (baseValue === undefined) {
        baseValue = extractTargetValue(effectiveBaseAsset, targetInfo.targetId);
      }
      const baseBundle =
        effectiveBaseAsset.kind === "skill" && effectiveBaseAsset.format === "skill-bundle/1"
          ? (effectiveBaseAsset.body as SkillBundle)
          : null;

      const section = isSkillSection(targetInfo);
      const proposed: Awaited<ReturnType<ExperimentDrivers["proposeCandidate"]>> = plan?.comparison
        ? section
          ? { rationale: "Fixed section comparison", target_change: { operation: "replace_text", value: plan.comparison } }
          : { rationale: "Fixed version comparison", skill_bundle: projectBundle(baseBundle!, plan.comparison) }
        : await requestModel(correction, "propose", async (retryFeedback, onModelMetrics) => {
          const result = await this.requireDriver(exp, "proposeCandidate")({
            projectExcerpts: projectPlan(exp)?.excerpts.map(e => e.text),
            experiment: exp, source, round: roundState.round, retryFeedback, onModelMetrics,
            baseBundle, baseAsset: effectiveBaseAsset,
            ...(baseTarget !== undefined ? { baseTarget } : {}),
            baseValue, clusters: correction ? roundState.clusters!.filter(repairable) : roundState.clusters!,
            ...(correction ? { preserve: [...new Set(roundState.clusters!.flatMap(c => c.attribution?.preserve ?? []))] } : {}),
          });
          if (result.metrics) onModelMetrics(result.metrics);
          if (!plan) return result;
          if (!baseBundle) conflict();
          if (section) {
            const change = result.target_change;
            if (change?.operation !== "replace_text" || typeof change.value !== "string" || !change.value.trim()) {
              throw new RsiError("skill_invalid_format", "Expected replacement text for the selected section.", { phase: "push" });
            }
            const next = applyTargetChange(effectiveBaseAsset, targetInfo.targetId, change);
            if (next.digest === baseBinding.digest || next.digest === correction?.previous?.candidate_hash) {
              throw new RsiError("skill_invalid_format", "Unchanged section candidate.", {
                phase: "push", details: { reason: "unchanged_skill" },
              });
            }
            return result;
          }
          const text = markdown(result.skill_bundle);
          if (!text?.trim()) throw new RsiError("skill_invalid_format", "No proposed SKILL.md.", { phase: "push" });
          const bundle = projectBundle(baseBundle, text);
          if (bundle.content_sha256 === correction?.previous?.candidate_hash) {
            throw new RsiError("skill_invalid_format", "Repeated failed candidate.", {
              phase: "push", details: { reason: "unchanged_skill" },
            });
          }
          return { ...result, skill_bundle: bundle };
        });

      let targetChange: TargetChange;
      if (plan && !section) {
        targetChange = { operation: "bind_artifact", value: proposed.skill_bundle! };
      } else if (proposed.target_change !== undefined) {
        targetChange = proposed.target_change;
      } else if (proposed.skill_bundle !== undefined) {
        targetChange = {
          operation: "bind_artifact",
          value: proposed.skill_bundle,
        };
      } else {
        throw new RsiError(
          "skill_invalid_format",
          "The proposal driver returned neither target_change nor skill_bundle.",
          { phase: "push" },
        );
      }

      if ((exp.state.strict_skill || plan) && targetChange.operation !== targetInfo.operation) {
        throw new ConsoleError(409, "unsupported_capability", "The proposal does not match the confirmed operation.");
      }
      const opSpec = baseTarget?.operations.find((op) => op.type === targetChange.operation);
      const nextAsset = applyTargetChange(
        effectiveBaseAsset,
        targetInfo.targetId,
        targetChange,
        opSpec,
      );
      const nextValue = extractTargetValue(nextAsset, targetInfo.targetId);
      const candidateBinding: CandidateBinding = {
        target_id: targetInfo.targetId,
        binding_id: targetInfo.bindingId,
        base: baseBinding,
        change: targetChange,
        candidate_digest: nextAsset.digest,
      };
      const candidateBundle =
        nextAsset.kind === "skill" && nextAsset.format === "skill-bundle/1"
          ? (nextAsset.body as SkillBundle)
          : undefined;

      roundState.base_bundle = baseBundle;
      roundState.base_hash = baseBinding.digest;
      roundState.base_binding = baseBinding;
      roundState.base_asset = effectiveBaseAsset;
      roundState.base_value = baseValue;
      if (candidateBundle !== undefined) {
        roundState.candidate_bundle = candidateBundle;
      }
      roundState.candidate_binding = candidateBinding;
      roundState.candidate_asset = nextAsset;
      roundState.candidate_value = nextValue;
      roundState.candidate_hash = nextAsset.digest;
      roundState.candidate_diff = diffTargetAssets(exp, baseAsset, nextAsset);
      roundState.propose_rationale = proposed.rationale;
      roundState.propose_input_summary = textOrUndefined(proposed.input_summary);
      roundState.propose_raw_reply = textOrUndefined(proposed.raw_reply);
      roundState.propose_repairs = proposed.repairs;
      roundState.propose_metrics = proposed.metrics;

      // Retries share a single target-version row. Record it only once the candidate is frozen.
      if (!correction) this.recordUnifiedCandidate(exp, source, roundState, baseTarget);
      if (plan) return evaluateProposal();
      const diagCases = benchmark.cases.filter((c) => split.diagnostic.includes(c.case_id));
      if (diagCases.length === 0) {
        throw new ConsoleError(
          409,
          "stage_precondition_failed",
          "The diagnostic split has no cases.",
        );
      }
      roundState.diagnostic_candidate = await this.requireDriver(exp, "evaluateSide")({
        onCaseDone,
        experiment: exp,
        source,
        round: roundState.round,
        splitName: "diagnostic",
        side: "candidate",
        cases: diagCases,
        skillBundle: candidateBundle ?? null,
        baseBinding,
        candidateBinding,
        baseAsset: effectiveBaseAsset,
        concurrency: this.evalConcurrency(exp, roundState.round),
      });
      return;
    }

    let baseBundle: SkillBundle | null =
      roundState.base_bundle ?? this.stateOf(exp).seeded_skill_bundle ?? null;
    if (source.connectionModes.includes("pull") && source.endpointUrl !== null) {
      try {
        const pulled = await this.deps.adapterClient.pullSkills(source, {
          ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
          names: [exp.skillName],
        });
        baseBundle = pulled.skills.find((s) => s.name === exp.skillName) ?? baseBundle;
      } catch (err) {
        // A missing skill is the only pull failure that means "no baseline"; auth, connectivity
        // and protocol failures must fail the stage instead of silently degrading to absent.
        if (!(err instanceof RsiError) || String(err.code) !== "skill_not_found") {
          throw err;
        }
      }
    }
    const baseHash = baseBundle === null ? "absent" : baseBundle.content_sha256;
    if (this.deps.isolatedHarbor && roundState.diagnostic_baseline?.agent_state_version !== baseHash) {
      throw new ConsoleError(409, "stage_precondition_failed", "The Skill changed since diagnosis. Run diagnose_eval again.");
    }
    const baseBinding: BindingVersion = {
      binding_id: targetInfo.bindingId,
      digest: baseHash,
      generation: 0,
    };
    const proposed = await this.requireDriver(exp, "proposeCandidate")({
      experiment: exp,
      source,
      round: roundState.round,
      baseBundle,
      clusters: roundState.clusters,
    });
    if (proposed.skill_bundle === undefined) {
      throw new RsiError("skill_invalid_format", "Proposed Skill bundle is missing.", {
        phase: "push",
      });
    }
    const decoded = validateAndDecodeSkillBundle(proposed.skill_bundle);
    if (!decoded.ok || decoded.name !== exp.skillName) {
      throw new RsiError(
        "skill_invalid_format",
        `Proposed Skill bundle failed validation: ${decoded.ok ? "name_mismatch" : decoded.reason}.`,
        { phase: "push" },
      );
    }

    const candidateBinding: CandidateBinding = {
      target_id: targetInfo.targetId,
      binding_id: targetInfo.bindingId,
      base: baseBinding,
      change: {
        operation: "bind_artifact",
        value: proposed.skill_bundle,
      },
      candidate_digest: decoded.content_sha256,
    };

    const baseSkillMd = baseBundle?.files.find(
      (f) => f.rel_path === "SKILL.md" && f.encoding === "utf8",
    );
    const effectiveBaseAsset: TargetAsset =
      baseBundle !== null
        ? {
            kind: "skill",
            format: "skill-bundle/1",
            digest: baseHash,
            body: baseBundle,
            ...(baseSkillMd !== undefined
              ? { sections: extractMarkdownSections(baseSkillMd.content, "SKILL.md") }
              : {}),
          }
        : {
            kind: "skill",
            format: "skill-bundle/1",
            digest: "absent",
            body: null,
          };
    const candSkillMd = proposed.skill_bundle.files.find(
      (f) => f.rel_path === "SKILL.md" && f.encoding === "utf8",
    );
    const nextAsset: TargetAsset = {
      kind: "skill",
      format: "skill-bundle/1",
      digest: decoded.content_sha256,
      body: proposed.skill_bundle,
      ...(candSkillMd !== undefined
        ? { sections: extractMarkdownSections(candSkillMd.content, "SKILL.md") }
        : {}),
    };
    const fallbackMeta = defaultTargetMeta(targetInfo);
    const recorded = this.deps.repo.recordExperimentCandidateVersion({
      sourceId: source.sourceId,
      projectId: exp.projectId,
      agentId: source.agentId,
      scope: targetInfo.scope,
      targetId: targetInfo.targetId,
      bindingId: targetInfo.bindingId,
      kind: targetInfo.targetKind,
      locator: fallbackMeta.locator,
      operations: fallbackMeta.operations,
      capabilities: {
        observe: true,
        experiment: true,
        publish: source.connectionModes.includes("pull"),
        rollback: source.connectionModes.includes("pull"),
      },
      baseDigest: baseHash,
      baseGeneration: baseBinding.generation,
      baseAsset: effectiveBaseAsset,
      baseValue: baseSkillMd?.content ?? null,
      candidateAsset: nextAsset,
      candidateValue: candSkillMd?.content ?? proposed.skill_bundle,
      change: candidateBinding.change,
      rationale: proposed.rationale,
      expId: exp.expId,
      round: roundState.round,
      baselineScore: roundState.diagnostic_baseline?.metrics.score ?? null,
      at: this.deps.now().toISOString(),
    });

    roundState.base_version_num = recorded.baseVersion.versionNum;
    roundState.base_version_tag = recorded.baseVersion.versionTag;
    roundState.base_bundle = baseBundle;
    roundState.base_hash = baseHash;
    roundState.base_binding = baseBinding;
    roundState.base_asset = effectiveBaseAsset;
    roundState.base_value = baseSkillMd?.content ?? null;
    roundState.candidate_version_num = recorded.candidateVersion.versionNum;
    roundState.candidate_version_tag = recorded.candidateVersion.versionTag;
    roundState.candidate_bundle = proposed.skill_bundle;
    roundState.candidate_binding = candidateBinding;
    roundState.candidate_asset = nextAsset;
    roundState.candidate_value = candSkillMd?.content ?? proposed.skill_bundle;
    roundState.candidate_hash = decoded.content_sha256;
    roundState.candidate_diff = diffBundlePaths(baseBundle, proposed.skill_bundle);
    roundState.propose_rationale = proposed.rationale;
    roundState.propose_input_summary = textOrUndefined(proposed.input_summary);
    roundState.propose_raw_reply = textOrUndefined(proposed.raw_reply);
    roundState.propose_repairs = proposed.repairs;
    roundState.propose_metrics = proposed.metrics;

    const diagCases = benchmark.cases.filter((c) => split.diagnostic.includes(c.case_id));
    if (diagCases.length === 0) {
      throw new ConsoleError(
        409,
        "stage_precondition_failed",
        "The diagnostic split has no cases.",
      );
    }
    roundState.diagnostic_candidate = await this.requireDriver(exp, "evaluateSide")({
      onCaseDone,
      experiment: exp,
      source,
      round: roundState.round,
      splitName: "diagnostic",
      side: "candidate",
      cases: diagCases,
      skillBundle: proposed.skill_bundle,
      baseBinding,
      candidateBinding,
      concurrency: this.evalConcurrency(exp, roundState.round),
    });
  }

  private recordUnifiedCandidate(
    exp: RsiExperimentRow, source: RsiSourceRow, roundState: ExperimentRoundState,
    baseTarget?: Pick<TargetDescriptor, "locator" | "operations" | "capabilities">,
  ) {
    const targetInfo = experimentTargetOf(exp);
    const fallbackMeta = defaultTargetMeta(targetInfo);
    const recorded = this.deps.repo.recordExperimentCandidateVersion({
      sourceId: source.sourceId,
      projectId: exp.projectId,
      agentId: source.agentId,
      scope: targetInfo.scope,
      targetId: targetInfo.targetId,
      bindingId: targetInfo.bindingId,
      kind: targetInfo.targetKind,
      locator: baseTarget?.locator ?? fallbackMeta.locator,
      operations: baseTarget?.operations ?? fallbackMeta.operations,
      capabilities: baseTarget?.capabilities ?? {
        observe: true,
        experiment: true,
        publish: source.connectionModes.includes("pull"),
        rollback: source.connectionModes.includes("pull"),
      },
      baseDigest: roundState.base_binding!.digest,
      baseGeneration: roundState.base_binding!.generation,
      baseAsset: roundState.base_asset!,
      baseValue: roundState.base_value,
      candidateAsset: roundState.candidate_asset!,
      candidateValue: roundState.candidate_value,
      change: roundState.candidate_binding!.change,
      rationale: roundState.propose_rationale!,
      expId: exp.expId,
      round: roundState.round,
      baselineScore: roundState.diagnostic_baseline?.metrics.score ?? null,
      at: this.deps.now().toISOString(),
    });

    roundState.base_version_num = recorded.baseVersion.versionNum;
    roundState.base_version_tag = recorded.baseVersion.versionTag;
    roundState.candidate_version_num = recorded.candidateVersion.versionNum;
    roundState.candidate_version_tag = recorded.candidateVersion.versionTag;
  }

  private checkDiagnostics(exp: RsiExperimentRow, round: ExperimentRoundState, split: BenchmarkSplit) {
    const before = round.diagnostic_baseline;
    const after = round.diagnostic_candidate;
    const plan = evaluationPlan(exp, round.round);
    const strict = !!plan || this.deps.diagnosticPolicy === "require_improvement";
    if (!strict && (exp.gatePolicy !== "score_strict" ||
        !before?.case_scores.some((item) => item.runs.some((run) => run.diagnostic)))) return;
    if (!before || !after) {
      throw new ConsoleError(409, "stage_precondition_failed", "Both diagnostic evaluations are required.");
    }
    if (strict) {
      const previous = plan?.recovery ? Object.values(this.stateOf(exp).superseded ?? {}).filter(r => r.round === round.round) : [];
      const scores = evidenceScores("diagnostic", split.diagnostic, exp.runsPerCase,
        previous.map(attempt => attempt.diagnostic_candidate));
      scores(before);
      scores(after);
    }
    if (plan?.recovery?.selection === "aggregate" && exp.gatePolicy !== "pareto") {
      return after.metrics.score > before.metrics.score ? undefined : "diagnostic_not_improved";
    }
    if (plan?.recovery) return diagnosticFailure(before, after, round.clusters ?? [], true, exp.gatePolicy);
    if (!plan?.comparison) assertDiagnosticProgress(before, after, round.clusters ?? [], strict, exp.gatePolicy);
  }

  private async runHoldoutEvalStage(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    benchmark: Awaited<ReturnType<BenchmarkStore["getBenchmarkDetail"]>>,
    split: BenchmarkSplit,
    roundState: ExperimentRoundState,
    emit: (event: string, data: Record<string, unknown>) => void,
  ): Promise<UpdateTargetVersionVerificationInput> {
    if (
      roundState.stages.propose.status !== "completed" ||
      roundState.candidate_hash === undefined ||
      (roundState.candidate_bundle === undefined && roundState.candidate_binding === undefined)
    ) {
      throw new ConsoleError(409, "stage_precondition_failed", "Run propose before holdout_eval.");
    }
    // Also check saved candidates before a manual holdout or a resumed run.
    const diagnosticRejection = this.checkDiagnostics(exp, roundState, split);
    const plan = evaluationPlan(exp, roundState.round);
    const recovery = plan?.recovery;
    if (recovery) {
      const selected = recovery.attempts.find(a => a.candidate_hash === roundState.candidate_hash);
      if (!selected || selected.reason !== diagnosticRejection ||
          (diagnosticRejection && recovery.policy !== "observe")) conflict();
    }
    const holdoutCases = benchmark.cases.filter((c) => split.holdout.includes(c.case_id));
    if (holdoutCases.length === 0) {
      throw new ConsoleError(409, "stage_precondition_failed", "The holdout split has no cases.");
    }

    const scoped = experimentTargetOf(exp);
    if (scoped.scope !== "default") {
      if (!roundState.base_binding || roundState.base_asset?.digest !== roundState.base_binding.digest) {
        throw new ConsoleError(409, "binding_conflict", "Missing scoped holdout baseline.");
      }
      await this.scopedBase(exp, source, roundState.base_binding);
    } else if (needsTargetBinding(exp)) {
      if (!roundState.base_binding) {
        throw new ConsoleError(409, "binding_conflict", "Missing strict Skill holdout baseline.");
      }
      await this.pullVerifiedSkill(exp, source, roundState.base_binding);
    } else if (plan) {
      await this.verificationBase(exp, source, plan.target.version);
    }
    const evaluate = async (side: "baseline" | "candidate") => this.requireDriver(exp, "evaluateSide")({
      experiment: exp,
      source,
      round: roundState.round,
      splitName: "holdout",
      side,
      cases: holdoutCases,
      skillBundle: (side === "baseline" ? roundState.base_bundle : roundState.candidate_bundle) ?? null,
      ...(roundState.base_binding !== undefined ? { baseBinding: roundState.base_binding } : {}),
      ...(side === "candidate" && roundState.candidate_binding !== undefined
        ? { candidateBinding: roundState.candidate_binding }
        : {}),
      ...(roundState.base_asset !== undefined ? { baseAsset: roundState.base_asset } : {}),
      concurrency: this.evalConcurrency(exp, roundState.round),
      onCaseDone: (caseId, score) => {
        emit("case.completed", { round: roundState.round, stage: "holdout_eval", side, case_id: caseId, score });
        this.assertNotPaused(exp.expId);
      },
    });
    // Independent Harbor homes allow both frozen versions to run in the same time window.
    // Always drain both jobs before releasing the run lock, even when one fails.
    let baseOut: SideEvalOutput;
    let candOut: SideEvalOutput;
    if (plan) {
      const result = await evaluateProject(this.requireDriver(exp, "evaluateSide"),
        { experiment: exp, source, cases: holdoutCases, concurrency: this.evalConcurrency(exp, roundState.round) }, roundState, "holdout_eval",
        () => this.isPausing(exp.expId), emit);
      baseOut = result.baseline!;
      candOut = result.candidate!;
      if (!projectComplete(plan, exp.runsPerCase)) conflict();
    } else if (this.deps.isolatedHarbor) {
      const [base, candidate] = await Promise.allSettled([evaluate("baseline"), evaluate("candidate")]);
      if (base.status === "rejected") throw base.reason;
      if (candidate.status === "rejected") throw candidate.reason;
      baseOut = base.value;
      candOut = candidate.value;
    } else {
      baseOut = await evaluate("baseline");
      candOut = await evaluate("candidate");
    }

    // A failed final comparison must not erase earlier, paired regressions.
    roundState.holdout_baseline = baseOut;
    roundState.holdout_candidate = candOut;
    const comparisons = compareHoldout(baseOut, candOut, split.holdout, exp.runsPerCase, roundState,
      recovery ? Object.values(this.stateOf(exp).superseded ?? {}).filter(r => r.round === roundState.round) : [],
      exp.gatePolicy === "holdout_mean_gt_3pp_v1");
    roundState.holdout_binding = holdoutBinding(exp, source, roundState, split.holdout);
    roundState.case_comparisons = comparisons;

    const nowIso = this.deps.now().toISOString();
    await this.deps.benchmarks.appendEvaluation(exp.projectId, exp.benchmarkId, {
      time: nowIso,
      agentId: source.agentId,
      version: candOut.agent_state_version,
      provider: exp.runtime.provider,
      modelId: exp.runtime.model_id,
      thinkingLevel: exp.runtime.thinking,
      summaryTitle: candOut.summary_title ?? `Holdout candidate round ${roundState.round}`,
      summary: candOut.summary,
      score: candOut.metrics.score,
      cost: candOut.metrics.cost_usd ?? null,
      durationMs: candOut.metrics.duration_ms ?? 0,
      cases: toScoreboardCases(candOut.case_scores),
    });

    const targetInfo = experimentTargetOf(exp);
    const baseHash = roundState.base_hash ?? "absent";
    const baseBinding: BindingVersion = roundState.base_binding ?? {
      binding_id: targetInfo.bindingId,
      digest: baseHash,
      generation: 0,
    };
    if (plan?.comparison || recovery?.policy === "observe") {
      roundState.regressions = comparisons.filter(c => c.candidate_score < c.baseline_score);
      roundState.delta = { score: candOut.metrics.score - baseOut.metrics.score };
      delete roundState.verification_proof;
      delete roundState.target_proof_ref;
      if (diagnosticRejection) roundState.gate_status = "rejected";
      else delete roundState.gate_status;
      roundState.gate_reasons = [diagnosticRejection ?? (plan?.comparison ? "comparison_only" : "observation_only")];
      return {
        sourceId: source.sourceId, scope: targetInfo.scope, targetId: targetInfo.targetId,
        expId: exp.expId, round: roundState.round, approved: false, proofSha256: null,
        baselineScore: baseOut.metrics.score, candidateScore: candOut.metrics.score,
        deltaScore: roundState.delta.score, at: nowIso,
      };
    }
    const runtimeIssue = runtimeEvidenceIssue(plan, exp.runtime);
    if (runtimeIssue || !hasTargetEvidence(exp, roundState, split)) {
      roundState.gate_status = "inconclusive";
      roundState.gate_reasons = [runtimeIssue ?? "target_execution_unconfirmed"];
      roundState.delta = { score: candOut.metrics.score - baseOut.metrics.score };
      roundState.regressions = comparisons.filter(c => c.candidate_score < c.baseline_score);
      delete roundState.verification_proof;
      delete roundState.target_proof_ref;
      return {
        sourceId: source.sourceId, scope: targetInfo.scope, targetId: targetInfo.targetId,
        expId: exp.expId, round: roundState.round, approved: false,
        baselineScore: baseOut.metrics.score, candidateScore: candOut.metrics.score,
        deltaScore: candOut.metrics.score - baseOut.metrics.score, proofSha256: null, at: nowIso,
      };
    }
    const { issued, targetIssued } = this.issueRoundProofs(
      exp, source, benchmark, baseBinding, roundState.candidate_hash, baseOut, candOut, comparisons,
    );

    roundState.delta = issued.delta;
    roundState.regressions = issued.regressions;
    roundState.pareto_improved = issued.pareto_improved;
    roundState.comparability_warnings = [
      ...coverageWarningsOf(source, candOut.data_coverage),
      ...(issued.ok ? [] : issued.reasons),
    ];

    if (issued.ok) {
      roundState.gate_status = "approved";
      roundState.gate_reasons = [];
      roundState.verification_proof = issued.proof;
      if (targetIssued?.ok) {
        roundState.target_proof_ref = targetIssued.proof_ref;
      }
    } else {
      roundState.gate_status = "rejected";
      roundState.gate_reasons = issued.reasons;
      delete roundState.verification_proof;
      delete roundState.target_proof_ref;
    }

    return {
      sourceId: source.sourceId,
      scope: targetInfo.scope,
      targetId: targetInfo.targetId,
      expId: exp.expId,
      round: roundState.round,
      approved: issued.ok,
      baselineScore: baseOut.metrics.score,
      candidateScore: candOut.metrics.score,
      deltaScore: issued.delta.score,
      proofSha256: issued.ok ? issued.proof.proof_sha256 : null,
      at: nowIso,
    };
  }

  private issueRoundProofs(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    benchmark: BenchmarkSummary,
    base: BindingVersion,
    candidateDigest: string,
    baseline: SideEvalOutput,
    candidate: SideEvalOutput,
    comparisons: CaseScoreComparison[],
    override?: ProofOverride,
  ) {
    const now = this.deps.now();
    const target = experimentTargetOf(exp);
    const side = (out: SideEvalOutput, digest: string) => ({
      time: now.toISOString(),
      agent_state_version: out.agent_state_version,
      bundle_sha256: digest === "absent" ? null : digest,
      metrics: out.metrics,
      runs_per_case: exp.runsPerCase,
      data_coverage: out.data_coverage,
      case_runs: Object.fromEntries(out.case_scores.map((item) => [item.case_id, item.runs.length])),
    });
    const common = {
      benchmark_id: exp.benchmarkId,
      benchmark_content_sha256: exp.benchmarkContentSha256,
      benchmark_status: benchmark.manifest.status,
      runtime: exp.runtime,
      eval_environment: exp.evalEnvironment,
      baseline: side(baseline, base.digest),
      candidate: side(candidate, candidateDigest),
      case_scores: comparisons,
      gate_policy: exp.gatePolicy,
      override,
    };
    const identity = { source_id: source.sourceId, agent_id: source.agentId ?? "default_agent" };
    const issued = issueVerificationProof({
      ...common,
      target: { ...identity, harness_type: source.harnessType },
      evaluator: { kind: "rsi_server", version: "1", isolation: "temporary_agent_state" },
      skill_name: exp.skillName,
      candidate_bundle_sha256: candidateDigest,
      base_hash: base.digest,
    }, this.deps.proofKeys);
    if (!issued.ok || !isUnifiedTargetExperiment(exp)) return { issued };
    const targetIssued = issueTargetProof({
      ...common,
      ...identity,
      target_id: target.targetId,
      binding_id: target.bindingId,
      scope: target.scope,
      base,
      candidate_digest: candidateDigest,
      baseline_run_ids: runIdsOf(baseline),
      candidate_run_ids: runIdsOf(candidate),
      now,
    }, this.deps.proofKeys);
    if (!targetIssued.ok) return { issued: targetIssued };
    return { issued, targetIssued };
  }

  /**
   * Serializes state-mutating operations per experiment. Tails never reject, so a failed
   * operation cannot break the chain for the next one.
   */
  private async withExperimentLock<T>(expId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.expTails.get(expId) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.expTails.set(expId, tail);
    try {
      await previous.catch(() => undefined);
      return await work();
    } finally {
      release();
      if (this.expTails.get(expId) === tail) this.expTails.delete(expId);
    }
  }

  private assertNoActiveRun(expId: string, unstartedRound?: number): void {
    const active = this.deps.repo.getRunSummary(expId, "active");
    if (active) {
      throw new ConsoleError(
        409,
        "experiment_run_in_progress",
        `Experiment already has an active run (${active.run_id}); wait for it to finish.`,
      );
    }
    if (unstartedRound !== undefined && this.deps.repo.getRunSummary(expId, unstartedRound)) {
      throw new ConsoleError(409, "round_already_started", "This round already has a run.");
    }
  }

  private experimentSource(auth: ConsoleAuthContext, exp: RsiExperimentRow): RsiSourceRow {
    const source = this.assertSourceOwned(auth, exp.sourceId);
    if (source.agentId !== exp.agentId) {
      throw new ConsoleError(409, "binding_conflict", "The experiment source changed agents.");
    }
    return source;
  }

  private assertSourceOwned(auth: ConsoleAuthContext, sourceId: string): RsiSourceRow {
    const source = this.deps.repo.getSource(sourceId);
    if (source === null || source.projectId !== auth.projectId) {
      throw new ConsoleError(404, "source_not_found", "No source with that id.");
    }
    if (auth.agentId !== null && source.agentId !== auth.agentId) {
      throw new ConsoleError(
        403,
        "permission_denied",
        "This console token is bound to another Agent.",
      );
    }
    return source;
  }

  private assertExperimentOwned(auth: ConsoleAuthContext, expId: string): RsiExperimentRow {
    const row = this.deps.repo.getExperiment(expId);
    if (row === null || row.projectId !== auth.projectId) {
      throw new ConsoleError(404, "experiment_not_found", "No experiment with that id.");
    }
    if (auth.agentId !== null && row.agentId !== auth.agentId) {
      throw new ConsoleError(
        403,
        "permission_denied",
        "This console token is bound to another Agent.",
      );
    }
    return row;
  }

  private assertBenchmarkCurrent(exp: RsiExperimentRow, contentSha256: string): void {
    if (contentSha256 !== exp.benchmarkContentSha256) {
      throw new ConsoleError(
        409,
        "benchmark_drift",
        "The Benchmark content changed after this experiment was created; import it under a new benchmark_id and create a new experiment.",
      );
    }
  }

  private recordDeployAudit(
    auth: ConsoleAuthContext,
    row: RsiExperimentRow | null,
    expId: string,
    round: number,
    body: DeployRoundBody,
    err: unknown,
  ): void {
    const denied =
      (err instanceof ConsoleError &&
        (err.status === 403 || err.status === 404 || err.status === 409 || err.status === 422)) ||
      (err instanceof RsiError && err.status === 422);
    const code = errorCodeOf(err);
    try {
      recordAudit(this.deps.repo, this.deps.now, {
        projectId: row?.projectId ?? auth.projectId,
        sourceId: row?.sourceId ?? null,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: body.override !== undefined ? "experiment.override" : "experiment.deploy",
        proofSha256: null,
        backupId: null,
        result: denied ? "denied" : "failed",
        details: {
          exp_id: expId,
          round,
          candidate_hash: body.candidate_hash,
          code,
          override_reason: body.override?.reason ?? null,
          acknowledged_regressions: body.override?.acknowledged_regressions ?? [],
          rollout_stage: body.rollout_stage ?? "canary",
        },
      });
    } catch {
      // Auditing must not mask the deploy failure.
    }
  }

  private async loadCurrentBenchmark(exp: RsiExperimentRow, round = exp.currentRound): Promise<BenchmarkSummary> {
    const benchmark = await this.deps.benchmarks.getBenchmarkSummary(
      exp.projectId,
      exp.benchmarkId,
    );
    this.assertBenchmarkCurrent(exp, benchmark.content_sha256);
    const plan = evaluationPlan(exp, round);
    if (plan) {
      const split = projectPlan(exp) ? benchmark.split : this.stateOf(exp).split ?? benchmark.split;
      if (JSON.stringify(plan.split.diagnostic) !== JSON.stringify(split.diagnostic) ||
          JSON.stringify(plan.split.holdout) !== JSON.stringify(split.holdout)) conflict();
      await assertTaskDigests(await this.deps.benchmarks.readHarborConfig(exp.projectId, exp.benchmarkId),
        plan.taskDigests, benchmark.case_ids);
    }
    return benchmark;
  }

  // Keep the original deployment and its receipt intact as historical evidence.
  private wasRolledBack(row: RsiExperimentRow, round: number): boolean {
    const state = row.state as Partial<ExperimentState>;
    if (state.project) return round === 1 && !!state.project.rolledBack;
    const roundState = state.rounds?.[round];
    const restoreRef =
      roundState?.write_receipt?.restore_ref ??
      roundState?.deployed?.restore_ref ??
      roundState?.deployed?.backup_id;
    return !!restoreRef && this.deps.repo.hasTargetRollback(row, round, restoreRef);
  }

  private algorithmOf(row: RsiExperimentRow): string {
    const name = (row.state as Partial<ExperimentState>).algorithm;
    return typeof name === "string" && name !== "" ? name : DEFAULT_EXPERIMENT_ALGORITHM;
  }

  private stateOf(row: RsiExperimentRow): ExperimentState {
    const raw = row.state as Partial<ExperimentState>;
    const algorithm = textOrUndefined(raw.algorithm);
    return {
      ...(algorithm !== undefined ? { algorithm } : {}),
      ...(raw.algorithm_version ? { algorithm_version: raw.algorithm_version } : {}),
      ...(raw.requested_algorithm ? { requested_algorithm: raw.requested_algorithm } : {}),
      ...(typeof raw.concurrency === "number" ? { concurrency: raw.concurrency } : {}),
      ...(raw.project ? { project: raw.project } : {}),
      ...(raw.canvas_id ? {canvas_id:raw.canvas_id, target_version:raw.target_version} : {}),
      ...externalSettings(row),
      ...(raw.verification_mode ? { verification_mode: raw.verification_mode } : {}),
      ...(raw.verifications ? { verifications: raw.verifications } : {}),
      ...(raw.handoffs ? { handoffs: raw.handoffs } : {}),
      ...(raw.isolated_harbor ? { isolated_harbor: raw.isolated_harbor } : {}),
      ...(raw.initial_scoped_binding ? { initial_scoped_binding: raw.initial_scoped_binding } : {}),
      ...(raw.strict_skill !== undefined ? { strict_skill: raw.strict_skill } : {}),
      ...(raw.seeded_skill_bundle ? { seeded_skill_bundle: raw.seeded_skill_bundle } : {}),
      ...(raw.seed_previews ? { seed_previews: raw.seed_previews } : {}),
      ...(Array.isArray(raw.seed_session_ids) && raw.seed_session_ids.length > 0
        ? { seed_session_ids: raw.seed_session_ids }
        : {}),
      ...(raw.superseded ? { superseded: raw.superseded } : {}),
      rounds: raw.rounds ? { ...raw.rounds } : { "1": emptyRoundState(1) },
      ...(raw.split !== undefined ? { split: raw.split } : {}),
      ...(Array.isArray(raw.target_trigger_cases) ? { target_trigger_cases: raw.target_trigger_cases } : {}),
    };
  }

  private async saveExperiment(row: RsiExperimentRow, nowIso: string): Promise<RsiExperimentRow> {
    const source = this.deps.repo.getSource(row.sourceId)!;
    const split =
      this.stateOf(row).split ??
      (await this.deps.benchmarks.readSplit(row.projectId, row.benchmarkId));
    row.updatedAt = nowIso;
    const overview = this.buildOverview(row, source, split);
    row.etag = computeEtag(overview);
    const saved = this.deps.repo.upsertExperiment(row);
    await this.deps.benchmarks.writeExperimentSidecar(
      saved.projectId,
      saved.benchmarkId,
      saved.expId,
      overview,
    );
    return saved;
  }

  private buildOverview(
    row: RsiExperimentRow,
    source: RsiSourceRow,
    split: BenchmarkSplit,
  ): Record<string, unknown> {
    const state = this.stateOf(row);
    const targetInfo = experimentTargetOf(row);
    const roundSummaries = Object.values(state.rounds)
      .sort((a, b) => a.round - b.round)
      .map((r) => ({
        round: r.round,
        status: this.wasRolledBack(row, r.round) ? "rolled_back"
          : state.verification_mode && row.currentRound === r.round && row.status === "paused" ? "paused" : r.status,
        stages: r.stages,
        ...(state.project?.recovery ? {
          diagnostic_attempts: state.project.recovery.attempts,
          model_retries: state.project.recovery.retries,
          diagnostic_policy: state.project.recovery.policy,
        } : {}),
        ...verificationProgress(state.verifications?.[r.round], r),
        diagnostic_baseline_score: r.diagnostic_baseline?.metrics.score ?? null,
        diagnostic_candidate_score: r.diagnostic_candidate?.metrics.score ?? null,
        holdout_baseline_score: r.holdout_baseline?.metrics.score ?? null,
        holdout_candidate_score: r.holdout_candidate?.metrics.score ?? null,
        diagnostic_baseline_metrics: r.diagnostic_baseline?.metrics ?? null,
        diagnostic_candidate_metrics: r.diagnostic_candidate?.metrics ?? null,
        holdout_baseline_metrics: r.holdout_baseline?.metrics ?? null,
        holdout_candidate_metrics: r.holdout_candidate?.metrics ?? null,
        diagnose_metrics: r.diagnose_metrics ?? null,
        propose_metrics: r.propose_metrics ?? null,
        baseline_score:
          r.holdout_baseline?.metrics.score ?? r.diagnostic_baseline?.metrics.score ?? null,
        candidate_score:
          r.holdout_candidate?.metrics.score ?? r.diagnostic_candidate?.metrics.score ?? null,
        delta: r.delta ?? null,
        regressions: r.regressions ?? [],
        pareto_improved: r.pareto_improved ?? null,
        gate_status: r.status === "no_change" || r.status === "diagnosis_only" ? null : r.gate_status ?? "pending",
        gate_reasons: r.gate_reasons ?? [],
        comparability_warnings: r.comparability_warnings ?? [],
        base_version_tag: r.base_version_tag ?? "v0",
        candidate_version_tag: r.candidate_version_tag ?? null,
        base_binding: r.base_binding ?? null,
        candidate_binding: r.candidate_binding ?? null,
        base_value: r.base_value ?? null,
        candidate_value: r.candidate_value ?? null,
        candidate_hash: r.candidate_hash ?? null,
        candidate_diff: r.candidate_diff ?? null,
        clusters: r.clusters ?? [],
        diagnosis_summary: r.diagnosis_summary ?? null,
        diagnose_input_summary: r.diagnose_input_summary ?? null,
        diagnose_raw_reply: r.diagnose_raw_reply ?? null,
        propose_rationale: r.propose_rationale ?? null,
        propose_input_summary: r.propose_input_summary ?? null,
        propose_raw_reply: r.propose_raw_reply ?? null,
        propose_repairs: r.propose_repairs ?? [],
        algorithm: this.algorithmOf(row),
        algorithm_version: row.state.algorithm_version,
        case_comparisons: r.case_comparisons ?? [],
        diagnostic_case_scores: {
          baseline: (r.diagnostic_baseline?.case_scores ?? []).map((cs) => ({
            case_id: cs.case_id,
            score: cs.score,
            duration_ms: cs.duration_ms,
            runs: cs.runs.map((run, idx) => ({
              run_index: idx,
              score: run.score,
              duration_ms: run.duration_ms,
              session_id: run.session_id,
              final_output: run.diagnostic?.final_output ?? null,
              grader_reason: run.diagnostic?.grader_reason ?? null,
            })),
          })),
          candidate: (r.diagnostic_candidate?.case_scores ?? []).map((cs) => ({
            case_id: cs.case_id,
            score: cs.score,
            duration_ms: cs.duration_ms,
            runs: cs.runs.map((run, idx) => ({
              run_index: idx,
              score: run.score,
              duration_ms: run.duration_ms,
              session_id: run.session_id,
              final_output: run.diagnostic?.final_output ?? null,
              grader_reason: run.diagnostic?.grader_reason ?? null,
            })),
          })),
        },
        holdout_case_scores: {
          baseline: (r.holdout_baseline?.case_scores ?? []).map((cs) => ({
            case_id: cs.case_id,
            score: cs.score,
            duration_ms: cs.duration_ms,
            runs: cs.runs.map((run, idx) => ({
              run_index: idx,
              score: run.score,
              duration_ms: run.duration_ms,
              session_id: run.session_id,
            })),
          })),
          candidate: (r.holdout_candidate?.case_scores ?? []).map((cs) => ({
            case_id: cs.case_id,
            score: cs.score,
            duration_ms: cs.duration_ms,
            runs: cs.runs.map((run, idx) => ({
              run_index: idx,
              score: run.score,
              duration_ms: run.duration_ms,
              session_id: run.session_id,
            })),
          })),
        },
        proof_sha256: r.verification_proof?.proof_sha256 ?? null,
        proof_key_id: r.verification_proof?.signature?.key_id ?? null,
        target_proof_ref: r.target_proof_ref ?? null,
        write_receipt: r.write_receipt ?? null,
        deployed: r.deployed ?? null,
      }));
    const storedTarget = this.deps.repo.getTarget(
      row.sourceId,
      targetInfo.scope,
      targetInfo.targetId,
    );
    const storedVersions =
      storedTarget !== null
        ? this.deps.repo.listTargetVersions(row.sourceId, targetInfo.scope, targetInfo.targetId)
        : undefined;
    return {
      exp_id: row.expId,
      project_id: row.projectId,
      source_id: row.sourceId,
      agent_id: row.agentId,
      connection_modes: source.connectionModes,
      default_visibility: source.defaultVisibility,
      benchmark_id: row.benchmarkId,
      benchmark_content_sha256: row.benchmarkContentSha256,
      skill_name: row.skillName,
      target_kind: targetInfo.targetKind,
      target_id: targetInfo.targetId,
      binding_id: targetInfo.bindingId,
      scope: targetInfo.scope,
      operation: targetInfo.operation,
      ...(storedTarget !== null
        ? { target_replica: targetReplicaView(storedTarget, storedVersions) }
        : {}),
      eval_environment: row.evalEnvironment,
      runs_per_case: row.runsPerCase,
      ...externalSettings(row),
      ...(state.concurrency !== undefined ? { concurrency: state.concurrency } : {}),
      runtime: row.runtime,
      ...optimizerSummary(state.isolated_harbor?.optimizer),
      gate_policy: row.gatePolicy,
      algorithm: this.algorithmOf(row),
      algorithm_version: row.state.algorithm_version,
      requested_algorithm: row.state.requested_algorithm,
      split_locked: row.splitLocked,
      split,
      current_round: row.currentRound,
      status: this.wasRolledBack(row, row.currentRound) ? "rolled_back" : row.status,
      ...(state.project ? { verification_mode: state.project.comparison ? "comparison" :
        state.project.recovery?.policy === "observe" ? "observe" : "evolve" }
        : state.verification_mode ? { verification_mode: state.verification_mode } : {}),
      ...(state.seeded_skill_bundle ? { seeded_skill: true } : {}),
      ...(state.seed_session_ids?.length ? { seed_session_ids: state.seed_session_ids } : {}),
      rounds: roundSummaries,
      active_run: null,
      updated_at: row.updatedAt,
    };
  }
}
