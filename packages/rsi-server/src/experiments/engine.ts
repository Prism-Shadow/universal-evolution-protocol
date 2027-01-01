import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  computeTargetEvidenceSha256,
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
  type SkillsPushResponse,
  type TargetAsset,
  type TargetKind,
  type TargetOperationType,
  type VerificationProof,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import type {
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
  RsiExperimentRow, RsiExperimentRunRow, RsiSourceRow,
} from "../store/types.js";
import type { ModelCallMetrics } from "../project/recovery.js";
import { ALGORITHM_CATALOG, DEFAULT_EXPERIMENT_ALGORITHM, SKILLOPT_EXPERIMENT_ALGORITHM, isAlgorithmName } from "./algorithms.js";
import {
  conflict, projectComplete, projectTrialBudget,
  evaluationPlan, projectLosses, projectPlan, runtimeEvidenceIssue, type EvaluationPlan, type ProjectPlan,
} from "../project/evaluation.js";
import {
  parseEvalConcurrency,
  prepareVerification,
  resolveEvalConcurrency,
  verificationPolicy,
  type VerificationMode,
} from "./verification.js";
import { externalProjectScores, verificationProgress, verificationReport } from "../project/report.js";
import { assertTaskDigests } from "../project/checks.js";
import { RunEventBus, type RunEventRecord } from "./events.js";
import type { DiagnosticPolicy } from "../config.js";
import type { TrialEvidence } from "./diagnostic-feedback.js";
import { configured, parseAlgorithmConfig, type AlgorithmConfig, parseReproduction, studentDefaults, type Reproduction } from "./reproduction.js";
import { classifyAmspToolOutput, toolCallIdOf } from "@prismshadow/rsi-protocol";
import { externalReport, externalSettings, recordExternal, withinProjectBudget } from "./external.js";
import { handoffFor, handoffReport, isExpired, makeHandoff, requireActive, type Handoff } from "./handoff.js";
import { applyManualSkill, manualReview, type ManualBase } from "./manual-apply.js";
import { evaluatorGuard } from "./evaluator-profile.js";
import { trialProgress } from "./trial-progress.js";

export type ExperimentStage = "diagnose_eval" | "diagnose" | "propose" | "holdout_eval" | "auto";
export type StageSlotName = "diagnose_eval" | "diagnose" | "propose" | "holdout_eval";

// Stored diagnostic evidence is read-only. No optimizer runs in the service.
type Attribution = {
  kind: string;
  evidence_refs: string[];
  hypothesis: string;
  experiment?: string;
  preserve: string[];
};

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

export interface SeedSessionEvidence {
  session_id: string;
  status: string;
  started_at: string;
  updated_at: string;
  record_count: number;
  tool_calls: Array<{ name: string; is_error?: boolean; output_preview?: string }>;
  tool_calls_visible?: boolean;
  tool_calls_reason?: string;
  messages_tail: Array<{ role: string; text: string }>;
  token_usage?: { input_tokens: number; output_tokens: number };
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
  manual_base?: ManualBase;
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

export interface ExperimentState {
  execution?: "external";
  train_runs_per_case?: number;
  algorithm_config?: AlgorithmConfig;
  reproduction?: Reproduction;
  harness_version?: string;
  canvas_id?: string;
  target_version?: string;
  initial_scoped_binding?: BindingVersion;
  project?: ProjectPlan;
  /** Console plans are separately confirmed for each round. They have no local directory grant. */
  verification_mode?: VerificationMode;
  verifications?: Record<string, EvaluationPlan>;
  handoffs?: Record<number, Handoff>;
  /** Algorithm reference for the receiving Agent. */
  algorithm?: string;
  algorithm_version?: string;
  requested_algorithm?: string;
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

export interface ExperimentServiceDeps {
  repo: RsiRepo;
  ingest?: Pick<RsiIngestService, "readSessionRecords">;
  benchmarks: BenchmarkStore;
  proofKeys: ProofKeyStore;
  adapterClient: AdapterClient;
  eventBus: RunEventBus;
  now: () => Date;
  codexModel?: string;
  diagnosticPolicy?: DiagnosticPolicy;
  evalConcurrency?: number;
}

const MAX_RUNS_PER_CASE = 50;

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

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Only complete, perfect observations can justify stopping without a candidate. */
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

function runIdsOf(side: SideEvalOutput): string[] {
  const ids: string[] = [];
  for (const cs of side.case_scores) {
    for (const run of cs.runs) {
      ids.push(run.run_id ?? run.session_id);
    }
  }
  return ids;
}

interface DeployRoundBody {
  manual_confirmation?: string;
  candidate_hash: string;
  rollout_stage?: "canary" | "full";
  request_id?: string;
  override?: { reason: string; acknowledged_regressions?: string[] };
}

/** Owns plan snapshots, authorization, reports and existing proof-backed writes. */
export class ExperimentService {
  private readonly expTails = new Map<string, Promise<void>>();

  private readonly checkEvaluator = evaluatorGuard();

  constructor(private readonly deps: ExperimentServiceDeps) {}

  // This is a reference supplied to the external Agent, never a module to load.
  resolveOptimizer(name: string) {
    if (!isAlgorithmName(name) || name === DEFAULT_EXPERIMENT_ALGORITHM) {
      throw new ConsoleError(400, "invalid_request", "Select a named external algorithm.");
    }
    const entry = Object.hasOwn(ALGORITHM_CATALOG, name)
      ? ALGORITHM_CATALOG[name as keyof typeof ALGORITHM_CATALOG] : undefined;
    return { name, version: entry?.version ?? "unversioned" };
  }

  runtimeProfile() {
    return { runner: "external", provider: "custom", model_id: this.deps.codexModel };
  }

  private async pullVerifiedSkill(
    row: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion,
    action: "experiment" | "publish" = "experiment",
    boundInfo?: HarnessInfo,
  ) {
    const identity = experimentTargetOf(row);
    const { scope, bindingId, targetId, operation } = identity;
    const section = isSkillSection(identity);
    if (!source.connectionModes.includes("pull") || !source.endpointUrl) {
      throw new ConsoleError(409, "unsupported_capability", "A live Skill binding is required.");
    }
    const info = boundInfo ?? await getBoundAdapterInfo(this.deps.adapterClient, source);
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
    return { ...pulled, manual: ext.proof_formats.includes("manual-skill/1"), target_value: extractTargetValue(asset, targetId) };
  }

  private async pullStandardSkillTarget(
    exp: RsiExperimentRow,
    source: RsiSourceRow,
    target: ReturnType<typeof experimentTargetOf>,
    expected?: BindingVersion,
    boundInfo?: HarnessInfo,
  ) {
    if (!source.connectionModes.includes("pull") || !source.endpointUrl ||
        typeof this.deps.adapterClient.getInfo !== "function" ||
        typeof this.deps.adapterClient.pullTarget !== "function") {
      return undefined;
    }
    const info = boundInfo ?? await getBoundAdapterInfo(this.deps.adapterClient, source);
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
    return { version: base, bundle: asset.body as SkillBundle,
      manual: ext.proof_formats?.includes("manual-skill/1") ? { target: liveTarget, asset } : undefined };
  }

  private async verificationBase(exp: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion, info?: HarnessInfo) {
    const target = experimentTargetOf(exp);
    if (!verificationTarget(target, exp.skillName)) {
      throw new ConsoleError(409, "unsupported_capability", "Choose a Skill or one of its editable sections.");
    }
    const seed = this.stateOf(exp).seeded_skill_bundle;
    if (target.scope !== "default" || needsTargetBinding(exp)) {
      const live = target.scope === "default"
        ? await this.pullVerifiedSkill(exp, source, expected, "experiment", info)
        : await this.scopedBase(exp, source, expected);
      if (!live.asset.body || (seed && seed.content_sha256 !== live.asset.digest)) conflict();
      return { version: live.binding_version, bundle: live.asset.body as SkillBundle,
        strict: target.scope !== "default" || exp.state.strict_skill === true,
        manual: live.manual ? { target: live.target, asset: live.asset } : undefined,
        ...(isSkillSection(target) ? {section: live.asset} : {}) };
    }
    const standardTarget = await this.pullStandardSkillTarget(exp, source, target, expected, info);
    if (standardTarget) {
      if (seed && seed.content_sha256 !== standardTarget.version.digest) conflict();
      return { ...standardTarget, strict: false };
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
    return { version: { binding_id: exp.skillName, digest: decoded.content_sha256, generation: 0 }, bundle, strict: false, manual: undefined };
  }

  private async consolePlan(exp: RsiExperimentRow, source: RsiSourceRow, input: Record<string, unknown>, info?: HarnessInfo) {
    const state = this.stateOf(exp);
    if (!state.verification_mode) conflict();
    if (input.algorithm !== undefined && input.algorithm !== state.algorithm && input.algorithm !== state.requested_algorithm) conflict();
    const expected = exp.currentRound === 1 ? state.initial_scoped_binding : undefined;
    const [base, seeds] = await Promise.all([
      this.verificationBase(exp, source, expected, info),
      this.loadSeedSessions(source, exp, info),
    ]);
    if (seeds.length !== (state.seed_session_ids?.length ?? 0)) conflict();
    const { preview } = await prepareVerification(exp, state.verification_mode, verificationPolicy(state.verification_mode, this.diagnosticPolicy()),
      this.deps.benchmarks, base, seeds, input, source.harnessType,
      state.execution === "external" && !state.reproduction ? this.defaultEvalConcurrency() : undefined);
    // The plan request may choose a different concurrency from the creation request.
    const limits = preview.execution === "external" ? this.checkEvaluator?.(exp,preview) : undefined;
    const schedule = limits?.default_schedule;
    if (schedule && preview.train_runs_per_case) {
      const unit = preview.diagnostic * preview.train_runs_per_case;
      const tests = 2 * preview.holdout * preview.runs_per_case;
      preview.trial_budget = {estimated_train:unit * schedule.estimated_train_versions,
        max_train:unit * schedule.max_train_versions,estimated_test:tests,max_test:tests};
      preview.estimated_trials = preview.trial_budget.estimated_train + tests;
      preview.max_trials = preview.trial_budget.max_train + tests;
    }
    // Bind the visible resource ceiling and default schedule to the reviewed plan.
    if (limits) {
      preview.plan_id = createHash("sha256").update(JSON.stringify([preview.plan_id, limits])).digest("hex");
    }
    // Only the reviewed training evidence is eligible. Keep message and tool text out of the handoff.
    const evidence = seeds.flatMap(seed => {
      const ref = state.seed_previews?.find(p => p.session_id === seed.session_id);
      return ref ? [{
        session_id: ref.session_id, digest: ref.digest, stored_revision: ref.stored_revision,
        record_count: seed.record_count,
        ...(seed.tool_calls_visible === false
          ? { gaps: [{ domain: "tool_calls", reason: seed.tool_calls_reason ?? "unreported" }] }
          : {
              recent_tool_calls: seed.tool_calls.length,
              recent_tool_errors: seed.tool_calls.filter(call => call.is_error).length,
            }),
      }] : [];
    });
    return { preview:{...preview,...limits}, manual: base.manual, evidence };
  }

  async previewVerification(auth: ConsoleAuthContext, expId: string, round: number, input: Record<string, unknown>) {
    return (await this.checkedPlan(auth, expId, round, input)).preview;
  }

  private async checkedPlan(auth: ConsoleAuthContext, expId: string, round: number, input: Record<string, unknown>) {
    const exp = this.assertExperimentOwned(auth, expId);
    const source = this.experimentSource(auth, exp);
    if (exp.currentRound !== round || !exp.state.verification_mode) conflict();
    this.assertNoActiveRun(expId, round);
    // Share discovery only within this request. The handoff must recheck the previewed plan.
    const info = exp.scope === "default" && source.connectionModes.includes("pull") && source.endpointUrl
      ? await getBoundAdapterInfo(this.deps.adapterClient, source) : undefined;
    if (info) {
      const strict = info.extensions?.targets?.strict_writes === true;
      if (exp.state.strict_skill !== undefined && exp.state.strict_skill !== strict) conflict();
      exp.state.strict_skill = strict;
    }
    return this.consolePlan(exp, source, input, info);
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
    const task = handoffFor(row, round);
    const now = this.deps.now();
    const status = run?.status ?? (isExpired(task, now, row) ? "expired" : "pending");
    const owner = !task || task.owner === auth.token.tokenId;
    const review = owner && auth.scopes.includes("experiment:run") && (!state.project || auth.scopes.includes("project:preview"));
    const external = task && handoffReport(row, task, now, review);
    const report = verificationReport(plan ?? { split }, current, archived, row.runsPerCase, review ? "review" : "summary");
    const rolledBack = this.wasRolledBack(row, round);
    const manual = external && !rolledBack
      ? manualReview(this.deps, auth, row, round, current.manual_base) : undefined;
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
      ...(manual?.pending ? { pending_manual_apply: manual.pending } :
        manual && !current.deployed ? { manual_apply: manual.offer } : {}),
      ...(external ? {external_report:external, plan_id:task?.plan_id, status:external.status, result:external.status, stage:external.stage,
        completed:external.trial_progress.scored, trial_progress:external.trial_progress,
        ...(state.project && externalProjectScores(external, state.project.split)),
        max_trials:plan?.limit ?? task?.max_trials ?? external.trial_progress.planned, can_apply:false, proof_valid:false,
        ...(current.write_receipt ? { write_receipt: current.write_receipt, result: rolledBack ? "rolled_back" : "deployed" } : {})} : {}),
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
      algorithm_config?: unknown;
      reproduction?: unknown;
    },
    project?: ProjectPlan,
  ): Promise<Record<string, unknown>> {
    const source = this.assertSourceOwned(auth, body.source_id);
    const benchmark = await this.deps.benchmarks.getBenchmarkSummary(
      auth.projectId,
      body.benchmark_id,
    );
    const external = body.verification_mode === "evolve";
    if (body.execution !== undefined && (!external || body.execution !== "external")) conflict();
    const reproduction = body.reproduction === undefined ? undefined : parseReproduction(body.reproduction);
    const algorithmConfig = body.algorithm_config === undefined ? undefined : parseAlgorithmConfig(body.algorithm_config);
    if ((reproduction && algorithmConfig) || (!external && (reproduction || algorithmConfig))) {
      throw new ConsoleError(400,"invalid_request","普通模式使用 algorithm_config，严格模式只填写 reproduction。");
    }
    const trainRuns = body.train_runs_per_case ?? 1;
    if (external && (!body.canvas_id || body.verification_mode !== "evolve" || project ||
        !Number.isInteger(trainRuns) || trainRuns < 1 || trainRuns > 50)) conflict();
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
    if (external && this.checkEvaluator) {
      this.checkEvaluator({
        projectId: auth.projectId, sourceId: source.sourceId,
        benchmarkId: benchmark.benchmark_id, benchmarkContentSha256: benchmark.content_sha256,
      }, {
        algorithm:body.algorithm, algorithm_config:algorithmConfig, reproduction,
        train_runs_per_case: trainRuns, runs_per_case: runsPerCase,
        concurrency: concurrency ?? this.defaultEvalConcurrency(),
      });
    }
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
    const evalEnv = body.eval_environment ?? "target_harness";
    if (external && evalEnv !== "target_harness") conflict();
    const identity = inferTargetIdentity(body);
    const comparison = !!project?.comparison || body.verification_mode === "comparison";
    const requested = body.algorithm ?? DEFAULT_EXPERIMENT_ALGORITHM;
    if (external && requested === DEFAULT_EXPERIMENT_ALGORITHM) {
      throw new ConsoleError(400, "invalid_request", "Select a named algorithm for the external Teacher.");
    }
    const optimizer = comparison || requested === DEFAULT_EXPERIMENT_ALGORITHM ? undefined : this.resolveOptimizer(requested);
    if (project?.algorithm && (project.algorithm !== optimizer?.name || project.algorithmVersion !== optimizer.version)) conflict();
    const algorithm = optimizer?.name ?? DEFAULT_EXPERIMENT_ALGORITHM;
    const boundInfo = external && source.connectionModes.includes("pull") && source.endpointUrl
      ? await getBoundAdapterInfo(this.deps.adapterClient, source) : undefined;
    const defaults = studentDefaults(boundInfo);
    const fallbackModel = source.harnessType === "codex" ? profile.model_id : undefined;
    const model = body.runtime?.model_id ?? defaults.model_id ?? fallbackModel;
    const inherited = model && model === defaults.model_id ? defaults : undefined;
    const runtime: ProofRuntime = {
      provider: body.runtime?.provider ?? inherited?.provider ?? profile.provider,
      model_id: model ?? (external ? "unresolved" : "external"),
      thinking: body.runtime?.thinking ?? inherited?.thinking ?? (external ? "unresolved" : "medium"),
    };
    const harnessVersion = defaults.harness_version;
    if (reproduction && (!configured(model) || !configured(runtime.thinking) || concurrency === undefined)) {
      throw new ConsoleError(400,"invalid_reproduction","复现需确认被测模型、思考强度与并发上限。");
    }
    if (external && !configured(model)) {
      throw new ConsoleError(409, "student_unresolved", "请先确认被测 Agent 的实际模型，再创建实验。");
    }
    if (reproduction && harnessVersion && reproduction.harness_version !== harnessVersion) {
      throw new ConsoleError(409,"reproduction_mismatch","被测 Harness 版本与复现配置不一致。");
    }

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
      const live = await supportsPreview(this.deps.adapterClient, source, boundInfo);
      if (live && (!body.seed_previews || seedIds.length !== body.seed_previews.length)) {
        throw new ConsoleError(409, "preview_required", "Preview each selected session first.");
      }
      if (body.seed_previews && body.seed_previews.length !== seedIds.length) conflict();
      for (const session_id of seedIds) {
        const ref = body.seed_previews?.find(item => item.session_id === session_id);
        if (body.seed_previews && !ref) conflict();
        if (live) {
          if (!ref || ref.stored_revision !== undefined) conflict();
          await previewSession(this.deps.adapterClient, source, session_id, ref.digest, boundInfo);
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
      ...(external ? ["external", trainRuns] : []),
      ...(algorithmConfig ? [algorithmConfig] : []),
      ...(reproduction ? [reproduction] : []), ...(harnessVersion ? [harnessVersion] : []),
    ])).digest("base64url").slice(0, 24) : undefined;
    const expId = project ? "exp_p_" + project.id : binding ? "exp_w_" + binding : `exp_${randomBytes(10).toString("base64url")}`;
    if (project && (project.benchmarkDigest !== benchmark.content_sha256 ||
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
      ...(external ? { execution: "external" as const, train_runs_per_case: trainRuns } : {}),
      ...(algorithmConfig ? {algorithm_config:algorithmConfig} : {}),
      ...(reproduction ? {reproduction} : {}), ...(harnessVersion ? {harness_version: harnessVersion} : {}),
      ...(optimizer ? { algorithm_version: optimizer.version, requested_algorithm: project?.requestedAlgorithm ?? requested } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(initialBinding ? { initial_scoped_binding: initialBinding } : {}),
      project,
      ...(body.verification_mode ? { verification_mode: body.verification_mode } : {}),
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

  diagnosticPolicy(): DiagnosticPolicy {
    return this.deps.diagnosticPolicy ?? "auto";
  }

  defaultEvalConcurrency() {
    return resolveEvalConcurrency(undefined, this.deps.evalConcurrency);
  }

  listAlgorithms() {
    return Object.entries(ALGORITHM_CATALOG).map(([name, spec]) => ({
      name, ...spec, recommended: name === SKILLOPT_EXPERIMENT_ALGORITHM, execution: "external" as const,
      // The canvas can generate an automatic handoff for this algorithm. No local stages are exposed.
      stages: { auto: true },
    }));
  }

  listExperiments(auth: ConsoleAuthContext, project?: { sourceId: string; cwd: string }): Array<Record<string, unknown>> {
    const rows = this.deps.repo.listExperiments({
      projectId: auth.projectId,
      ...(auth.agentId !== null ? { agentId: auth.agentId } : {}),
    });
    return rows.filter(row => !project || (row.sourceId === project.sourceId && projectPlan(row)?.cwd === project.cwd)).map((row) => ({
      exp_id: row.expId,
      ...(row.state.canvas_id ? { canvas_id: row.state.canvas_id } : {}),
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
      status: this.displayStatus(row, row.currentRound, row.status),
      algorithm: this.algorithmOf(row),
      algorithm_version: row.state.algorithm_version,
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

  async updateHandoff(auth: ConsoleAuthContext, expId: string, round: number,
    action: "create" | "authorize" | "revoke" | "claim", input: Record<string, unknown>,
    verifyProject?: () => Promise<Record<string, unknown>>) {
    return this.withExperimentLock(expId, async () => {
      const row = this.assertExperimentOwned(auth, expId);
      const state = this.stateOf(row);
      const prior = state.handoffs?.[round];
      if (row.currentRound !== round || (prior && prior.owner !== auth.token.tokenId)) conflict();
      if (state.project && (!auth.token.scopes.includes("project:run") || !auth.token.scopes.includes("project:preview"))) {
        throw new ConsoleError(403, "permission_denied", "Project preview and run permissions are required.");
      }
      this.assertNoActiveRun(expId, round);
      const now = this.deps.now();
      if (action === "create") {
        const project = state.project;
        const projectConcurrency = project ? project.concurrency ?? prior?.concurrency ?? this.defaultEvalConcurrency() : undefined;
        if (project) {
          // Recheck the saved directory, evidence, algorithm and budget inside the
          // experiment lock. Never convert an old internal run or fixed comparison.
          if (!verifyProject || project.comparison || !project.algorithm || project.rolledBack ||
              project.recovery || project.completed || this.deps.repo.listRoundRuns(expId, round).length ||
              input.plan_id !== project.id || (input.concurrency !== undefined && input.concurrency !== projectConcurrency)) conflict();
          const checked = await verifyProject();
          if (checked.plan_id !== project.id || checked.mode !== "evolve" || checked.max_trials !== project.limit ||
              checked.concurrency !== projectConcurrency || checked.train_runs_per_case !== row.runsPerCase) conflict();
          state.execution = "external";
          state.verification_mode = "evolve";
          state.train_runs_per_case = row.runsPerCase;
          if (project.runtime.codex_version) state.harness_version = project.runtime.codex_version;
          row.state = state as unknown as Record<string, unknown>;
        }
        if (state.execution !== "external" || (input.execution !== undefined && input.execution !== state.execution) || typeof input.canvas_id !== "string" ||
            Object.keys(input).some(k => !["canvas_id", "plan_id", "concurrency", "execution"].includes(k))) conflict();
        if (state.canvas_id && state.canvas_id !== input.canvas_id) conflict();
        const { preview, manual, evidence } = project
          ? await this.consolePlan(row, this.experimentSource(auth, row), {concurrency: projectConcurrency})
          : await this.checkedPlan(auth, expId, round, { concurrency: input.concurrency });
        if (project) {
          // The ordinary Console estimate must not replace a saved project's
          // fixed ceiling. A dedicated evaluator cannot expand the plan either.
          const budget = projectTrialBudget(project.split, row.runsPerCase);
          if (budget.max_trials !== project.limit || preview.max_trials !== project.limit) {
            throw new ConsoleError(409, "plan_mismatch", "评测流程超出已确认的项目预算，请重新核对计划。");
          }
          Object.assign(preview, budget, {plan_id:project.id});
        }
        const { digest, generation } = preview.target.version;
        if (round === 1 && state.target_version && state.target_version !== `${digest}:${generation}`) conflict();
        if (preview.plan_id !== input.plan_id) conflict();
        if (prior && prior.status !== "revoked" && !isExpired(prior, now, row)) {
          if (prior.plan_id !== preview.plan_id || prior.canvas_id !== input.canvas_id) conflict();
          return prior;
        }
        const next: Handoff = makeHandoff(row, preview, input.canvas_id, auth.token.tokenId, now,
          this.experimentSource(auth, row).harnessType, evidence);
        if (prior?.executor || prior?.resumed) {
          // Renew only the capability. Never reset scores, candidates or a frozen test split.
          if (!prior.external || !isExpired(prior, now, row) || prior.plan_id !== preview.plan_id ||
              prior.canvas_id !== input.canvas_id || prior.external.before !== preview.before) conflict();
          next.external = { ...prior.external, inputs: next.external!.inputs };
          next.resumed = true;
          row.status = "created";
        }
        if (!withinProjectBudget(row, next.external!)) {
          throw new ConsoleError(409, "plan_mismatch", "已有作答与项目上限不一致，请重新核对计划。");
        }
        row.splitLocked = true;
        // Preserve the checked bundle privately. The Teacher only supplies replacement text.
        state.rounds[round]!.manual_base = manual;
        if (preview.reproduction) state.reproduction = preview.reproduction;
        (state.handoffs ??= {})[round] = next;
      } else {
        if (!prior || prior.handoff_id !== input.handoff_id || prior.plan_id !== input.plan_id) conflict();
        if (action === "revoke") {
          if (prior.external?.completed) throw new ConsoleError(409, "handoff_inactive", "实验已完成，不能撤销交接。");
          prior.status = "revoked";
          if (prior.external && (prior.executor || prior.resumed)) row.status = "cancelled";
        } else {
          requireActive(prior, now, row);
          if (action === "authorize" && prior.status === "pending") {
            // Pending prompts can predate the evaluator configuration. Never interrupt a claimed run.
            if (prior.external) {
              const limits = this.checkEvaluator?.(row, prior.external.inputs);
              if (prior.executor_concurrency !== limits?.executor_concurrency ||
                  !isDeepStrictEqual(prior.default_schedule,limits?.default_schedule)) {
                throw new ConsoleError(409,"unsupported_capability","执行器配置已变化，请重新核对计划。");
              }
            }
            prior.status = "authorized";
          }
          if (action === "claim") {
            if (prior.status === "pending" || typeof input.executor !== "string" ||
                (prior.executor && prior.executor !== input.executor)) conflict();
            prior.status = "claimed";
            prior.executor = input.executor;
            prior.claimed_at ??= now.toISOString();
            if (prior.external && !prior.external.completed) {
              // Renewing a capability resets its TTL, never the experiment clock.
              prior.external.started_at ??= prior.claimed_at;
              row.status = externalReport(row, prior.external).status;
            }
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
      requireActive(h, now, row);
      const complete = h.external.completed;
      recordExternal(row, h.external, payload, now);
      const report = externalReport(row, h.external);
      if (complete) return report;
      row.status = report.status;
      await this.saveExperiment(row, now.toISOString());
      return report;
    });
  }

  private async scopedBase(exp: RsiExperimentRow, source: RsiSourceRow, expected?: BindingVersion) {
    const plan = projectPlan(exp);
    const target = experimentTargetOf(exp);
    if (plan && (target.scope !== plan.target.scope || target.targetId !== plan.target.target_id)) conflict();
    return pullScopedSkill(this.deps.adapterClient, source, target, plan?.target.version ?? expected,
      "experiment", plan ? plan.worktreeId ?? exp.projectId : undefined);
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
    proof_sha256?: string;
    verified?: false;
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
    proof_sha256?: string;
    verified?: false;
    gate_decision: string;
  }> {
    const source = this.experimentSource(auth, row);
    if (row.state.execution === "external") {
      if (!body.manual_confirmation || body.override || body.rollout_stage === "canary" || this.wasRolledBack(row, round)) conflict();
      const current = this.stateOf(row).rounds[round];
      if (!current) conflict();
      try {
        return await applyManualSkill(this.deps, auth, row, current, source, body, now => this.saveExperiment(row, now));
      } catch (error) {
        const snapshot = current.manual_base;
        if (!(error instanceof RsiError) || error.code !== "binding_conflict" || !snapshot ||
            current.deployed || row.state.project) throw error;
        const live = await this.verificationBase(row, source).catch(() => undefined);
        const original = snapshot.target.current_version;
        if (!live?.manual || live.version.digest !== original.digest || live.version.binding_id !== original.binding_id ||
            live.version.generation <= (snapshot.reviewGeneration ?? original.generation) ||
            live.manual.target.locator !== snapshot.target.locator) throw error;
        snapshot.reviewGeneration = live.version.generation;
        await this.saveExperiment(row, this.deps.now().toISOString());
        throw new ConsoleError(409, "binding_conflict", "Skill 内容与基线一致，但版本已更新。请刷新报告，重新核对并确认写回。");
      }
    }
    if (body.manual_confirmation !== undefined) conflict();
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

  private async loadSeedSessions(source: RsiSourceRow, exp: RsiExperimentRow, info?: HarnessInfo): Promise<SeedSessionEvidence[]> {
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
        ? await previewSession(this.deps.adapterClient, source, sessionId, ref.digest, info) : null;
      let session;
      let records;
      let toolCallsVisible = true;
      let toolCallsReason = "unreported";
      if (live) {
        session = { sessionId, status: live.session.status, startedAt: live.session.started_at, updatedAt: live.session.updated_at };
        records = live.records;
        const vis = live.session.visibility?.tool_calls;
        toolCallsVisible = vis === "available" || vis === "partial";
        toolCallsReason = vis ?? "unreported";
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
        const vis = saved.header.visibility?.tool_calls;
        toolCallsVisible = vis === "available" || vis === "partial";
        toolCallsReason = vis ?? "unreported";
      }
      const toolCalls: Array<{ name: string; is_error?: boolean; output_preview?: string }> = [];
      const callIndexById = new Map<string, number>();
      const messages: Array<{ role: string; text: string }> = [];
      let inputTokens = 0;
      let outputTokens = 0;
      for (const rec of records) {
        const payload = (rec?.payload ?? {}) as unknown as Record<string, unknown>;
        if (rec.type === "model_msg") {
          const callId = toolCallIdOf(payload);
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
            if (typeof callId === "string" && callId !== "") {
              callIndexById.set(callId, idx);
            }
          } else if (payload.type === "tool_call_output" || payload.type === "tool_result") {
            const idx = typeof callId === "string" ? callIndexById.get(callId) : undefined;
            const isError = classifyAmspToolOutput(payload).isError;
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
          (rec.type === "event_msg" && (payload.type === "token_count" || payload.type === "token_usage")) ||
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
        tool_calls_visible: toolCallsVisible,
        tool_calls_reason: toolCallsReason,
        messages_tail: messages.slice(-10),
        ...(inputTokens > 0 || outputTokens > 0
          ? { token_usage: { input_tokens: inputTokens, output_tokens: outputTokens } }
          : {}),
      });
    }
    return out;
  }

  // Only for an explicit override of an existing, attested evaluation.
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

  private displayStatus(row: RsiExperimentRow, round: number, fallback: string) {
    if (this.wasRolledBack(row, round)) return "rolled_back";
    return isExpired(handoffFor(row, round), this.deps.now(), row) ? "expired" : fallback;
  }

  // Keep the original deployment and its receipt intact as historical evidence.
  private wasRolledBack(row: RsiExperimentRow, round: number): boolean {
    const state = row.state as Partial<ExperimentState>;
    if (state.project?.rolledBack) return round === 1;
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
        status: this.displayStatus(row, r.round,
          state.verification_mode && row.currentRound === r.round && row.status === "paused" ? "paused" : r.status),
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
    const replica = this.deps.repo.getTarget(row.sourceId, targetInfo.scope, targetInfo.targetId);
    const storedTarget = replica?.projectId === row.projectId && replica.agentId === row.agentId ? replica : null;
    const storedVersions =
      storedTarget !== null
        ? this.deps.repo.listTargetVersions(row.sourceId, targetInfo.scope, targetInfo.targetId)
        : undefined;
    return {
      exp_id: row.expId,
      ...(state.canvas_id ? { canvas_id: state.canvas_id } : {}),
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
        ? { target_replica: { ...targetReplicaView(storedTarget, storedVersions),
            last_rollback_receipt: this.deps.repo.lastRollbackReceipt(storedTarget) } }
        : {}),
      eval_environment: row.evalEnvironment,
      runs_per_case: row.runsPerCase,
      ...externalSettings(row),
      ...(state.concurrency !== undefined ? { concurrency: state.concurrency } : {}),
      runtime: row.runtime,
      gate_policy: row.gatePolicy,
      algorithm: this.algorithmOf(row),
      algorithm_version: row.state.algorithm_version,
      requested_algorithm: row.state.requested_algorithm,
      split_locked: row.splitLocked,
      split,
      current_round: row.currentRound,
      status: this.displayStatus(row, row.currentRound, row.status),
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
