import { createHash, randomBytes } from "node:crypto";
import {
  canonicalize,
  computeEvaluationId,
  computeProofSha256,
  DOMAIN_NAMES,
  signPublishGrant,
  signTargetProof,
  signVerificationProof,
  verifyVerificationProof,
  type BindingVersion,
  type EvalEnvironment,
  type GatePolicy,
  type ProofDataCoverage,
  type ProofDelta,
  type ProofEvaluation,
  type ProofEvaluator,
  type ProofMetrics,
  type ProofOverride,
  type ProofRef,
  type ProofRegression,
  type ProofRuntime,
  type ProofTarget,
  type PublishGrant,
  type TargetProofPayload,
  type VerificationProof,
} from "@prismshadow/rsi-protocol";
import type { ProofKeyStore } from "./key-store.js";

export interface CaseScoreComparison {
  case_id: string;
  baseline_score: number;
  candidate_score: number;
  reason?: string;
}

export interface SideEvaluationInput {
  time: string;
  agent_state_version: string;
  bundle_sha256: string | null;
  metrics: ProofMetrics;
  runs_per_case: number;
  data_coverage: ProofDataCoverage;
  /** Actual runs captured per case; every compared case must appear here. */
  case_runs: Readonly<Record<string, number>>;
}

export interface IssueProofInput {
  target: ProofTarget;
  benchmark_id: string;
  benchmark_content_sha256: string;
  benchmark_status: string;
  runtime: ProofRuntime;
  eval_environment: EvalEnvironment;
  evaluator: ProofEvaluator;
  skill_name: string;
  candidate_bundle_sha256: string;
  base_hash: string;
  baseline: SideEvaluationInput;
  candidate: SideEvaluationInput;
  case_scores: readonly CaseScoreComparison[];
  gate_policy: GatePolicy;
  override?: ProofOverride | null;
}

interface GateSummary {
  delta: ProofDelta;
  regressions: ProofRegression[];
  pareto_improved: boolean;
}

type Rejection = GateSummary & { ok: false; reasons: string[] };
type Approval = GateSummary & { ok: true; gate_decision: "approved" | "override_by_user" };
export type IssueProofResult = Rejection | (GateSummary & { ok: true; proof: VerificationProof });

function roundDelta(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function nullableDelta(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === undefined || a === null || b === undefined || b === null) return null;
  return roundDelta(b - a);
}

export function isParetoImproved(
  baseline: ProofMetrics,
  candidate: ProofMetrics,
  regressions: readonly { case_id: string }[] = [],
): boolean {
  if (regressions.length > 0) return false;
  if (candidate.score < baseline.score) return false;
  let improved = candidate.score > baseline.score;

  if (baseline.cost_usd !== null && baseline.cost_usd !== undefined) {
    if (candidate.cost_usd === null || candidate.cost_usd === undefined) return false;
    if (candidate.cost_usd > baseline.cost_usd) return false;
    if (candidate.cost_usd < baseline.cost_usd) improved = true;
  }
  if (baseline.duration_ms !== null && baseline.duration_ms !== undefined) {
    if (candidate.duration_ms === null || candidate.duration_ms === undefined) return false;
    if (candidate.duration_ms > baseline.duration_ms) return false;
    if (candidate.duration_ms < baseline.duration_ms) improved = true;
  }
  const baseTokens =
    baseline.tokens && typeof baseline.tokens.input === "number" && typeof baseline.tokens.output === "number"
      ? baseline.tokens.input + baseline.tokens.output
      : null;
  const candTokens =
    candidate.tokens && typeof candidate.tokens.input === "number" && typeof candidate.tokens.output === "number"
      ? candidate.tokens.input + candidate.tokens.output
      : null;
  if (baseTokens !== null && baseTokens > 0 && candTokens !== null) {
    if (candTokens < baseTokens) improved = true;
  }
  return improved;
}

function buildSide(benchmarkSha: string, side: SideEvaluationInput): ProofEvaluation {
  return {
    evaluation_id: computeEvaluationId({
      benchmark_content_sha256: benchmarkSha,
      bundle_sha256: side.bundle_sha256,
      agent_state_version: side.agent_state_version,
      runs_per_case: side.runs_per_case,
      metrics: side.metrics,
    }),
    time: side.time,
    agent_state_version: side.agent_state_version,
    benchmark_content_sha256: benchmarkSha,
    bundle_sha256: side.bundle_sha256,
    metrics: side.metrics,
    runs_per_case: side.runs_per_case,
    data_coverage: side.data_coverage,
  };
}

function validateCoverageAndSymmetry(
  baseline: SideEvaluationInput,
  candidate: SideEvaluationInput,
  caseIds: readonly string[],
): string[] {
  const reasons: string[] = [];
  for (const [label, side] of [
    ["baseline", baseline],
    ["candidate", candidate],
  ] as const) {
    const cov = side.data_coverage;
    if (cov.sessions < 1) reasons.push(`${label}:sessions_empty`);
    if (cov.excluded_sessions !== 0) reasons.push(`${label}:sessions_excluded`);
    for (const domain of DOMAIN_NAMES) {
      const counts = cov.domains[domain];
      const sum = counts.available + counts.partial + counts.unavailable + counts.unknown;
      if (sum !== cov.sessions) reasons.push(`${label}:coverage_counts_inconsistent:${domain}`);
    }
    for (const domain of ["messages", "tool_calls"] as const) {
      if (cov.domains[domain].available !== cov.sessions) {
        reasons.push(`${label}:domain_not_fully_available:${domain}`);
      }
    }
    if (side.runs_per_case < 2) reasons.push(`${label}:runs_per_case_below_two`);
    for (const caseId of caseIds) {
      const runs = side.case_runs[caseId];
      if (runs === undefined) {
        reasons.push(`${label}:case_runs_missing:${caseId}`);
      } else if (runs !== side.runs_per_case) {
        reasons.push(`${label}:case_runs_mismatch:${caseId}`);
      }
    }
  }
  if (baseline.data_coverage.sessions !== candidate.data_coverage.sessions) {
    reasons.push("sessions_asymmetric");
  }
  for (const domain of DOMAIN_NAMES) {
    const baselineCounts = baseline.data_coverage.domains[domain];
    const candidateCounts = candidate.data_coverage.domains[domain];
    if (
      baselineCounts.available !== candidateCounts.available ||
      baselineCounts.partial !== candidateCounts.partial ||
      baselineCounts.unavailable !== candidateCounts.unavailable ||
      baselineCounts.unknown !== candidateCounts.unknown
    ) {
      reasons.push(`coverage_asymmetric:${domain}`);
    }
  }
  if (baseline.runs_per_case !== candidate.runs_per_case) {
    reasons.push("runs_per_case_asymmetric");
  }
  return reasons;
}

function overrideCoversAll(
  override: ProofOverride | null | undefined,
  regressions: readonly ProofRegression[],
): override is ProofOverride {
  if (override === undefined || override === null) return false;
  if (
    override.approved_by.trim() === "" ||
    override.approved_at.trim() === "" ||
    override.reason.trim() === ""
  ) {
    return false;
  }
  const acked = new Set(override.acknowledged_regressions);
  return regressions.every((r) => acked.has(r.case_id));
}

function evaluateGate(input: IssueProofInput | IssueTargetProofInput): Approval | Rejection {
  const candidateDigest = "candidate_digest" in input ? input.candidate_digest : input.candidate_bundle_sha256;
  const baseDigest = "base" in input ? input.base.digest : input.base_hash;
  const delta = {
    score: input.gate_policy === "holdout_mean_gt_3pp_v1"
      ? input.candidate.metrics.score - input.baseline.metrics.score
      : roundDelta(input.candidate.metrics.score - input.baseline.metrics.score),
    cost_usd: nullableDelta(input.baseline.metrics.cost_usd, input.candidate.metrics.cost_usd),
    duration_ms: nullableDelta(
      input.baseline.metrics.duration_ms,
      input.candidate.metrics.duration_ms,
    ),
  };
  const regressions: ProofRegression[] = input.case_scores
    .filter((entry) => entry.candidate_score < entry.baseline_score)
    .map((entry) => ({
      case_id: entry.case_id,
      baseline_score: entry.baseline_score,
      candidate_score: entry.candidate_score,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    }));
  const paretoImproved = isParetoImproved(
    input.baseline.metrics,
    input.candidate.metrics,
    regressions,
  );

  const reasons: string[] = [];
  const caseIds = input.case_scores.map((entry) => entry.case_id);
  if (caseIds.length === 0) reasons.push("case_scores_empty");
  if (new Set(caseIds).size !== caseIds.length) {
    reasons.push("case_scores_duplicate");
  }
  if (input.benchmark_status !== "published") {
    reasons.push(`benchmark_not_published:${input.benchmark_status}`);
  }
  if (input.candidate.bundle_sha256 !== candidateDigest) {
    reasons.push("candidate_bundle_mismatch");
  }
  if ((input.baseline.bundle_sha256 ?? "absent") !== baseDigest) {
    reasons.push("baseline_bundle_mismatch");
  }
  if (
    [input.runtime.provider, input.runtime.model_id, input.runtime.thinking].some(
      (value) => value.trim() === "",
    )
  ) {
    reasons.push("runtime_incomplete");
  }

  reasons.push(...validateCoverageAndSymmetry(input.baseline, input.candidate, caseIds));
  const summary = { delta, regressions, pareto_improved: paretoImproved };
  if (input.gate_policy === "holdout_mean_gt_3pp_v1") {
    if (input.override != null) reasons.push("override_forbidden");
    for (const label of ["baseline", "candidate"] as const) {
      const side = input[label];
      const values = input.case_scores.map(item => item[`${label}_score`]);
      const mean = values.reduce((sum, score) => sum + score, 0) / values.length;
      if (values.some(score => !Number.isFinite(score) || score < 0 || score > 100) ||
          !Number.isFinite(side.metrics.score) || Math.abs(mean - side.metrics.score) > 1e-12 ||
          Object.keys(side.case_runs).length !== caseIds.length ||
          side.data_coverage.sessions !== caseIds.length * side.runs_per_case ||
          !side.bundle_sha256 || side.agent_state_version !== side.bundle_sha256) {
        reasons.push(`${label}:holdout_evidence_mismatch`);
      }
    }
    if (!(delta.score > 3 + 1e-12)) reasons.push("holdout_mean_not_gt_3pp");
    return reasons.length ? { ...summary, ok: false, reasons } : { ...summary, ok: true, gate_decision: "approved" };
  }
  // Only performance decisions can be overridden. Evidence errors always block issuance.
  if (input.override != null) {
    if (reasons.length) return { ...summary, ok: false, reasons };
    if (!overrideCoversAll(input.override, regressions)) {
      return { ...summary, ok: false, reasons: ["override_incomplete_or_unacknowledged_regression"] };
    }
    return { ...summary, ok: true, gate_decision: "override_by_user" };
  }

  if (regressions.length > 0) {
    reasons.push(`regressions_present:${regressions.length}`);
  }
  if (input.gate_policy === "score_strict") {
    if (!(delta.score > 0)) reasons.push("score_not_improved");
  } else if (!paretoImproved) {
    reasons.push("pareto_not_improved");
  }

  return reasons.length
    ? { ...summary, ok: false, reasons }
    : { ...summary, ok: true, gate_decision: "approved" };
}

export function issueVerificationProof(
  input: IssueProofInput,
  keyStore: ProofKeyStore,
): IssueProofResult {
  const gate = evaluateGate(input);
  if (!gate.ok) return gate;
  const { delta, regressions, pareto_improved: paretoImproved } = gate;
  const unsigned = {
    proof_version: "1" as const,
    target: input.target,
    benchmark_id: input.benchmark_id,
    benchmark_content_sha256: input.benchmark_content_sha256,
    benchmark_status: input.benchmark_status,
    comparison_basis: "same_model_same_runs" as const,
    runtime: input.runtime,
    eval_environment: input.eval_environment,
    evaluator: input.evaluator,
    baseline: buildSide(input.benchmark_content_sha256, input.baseline),
    candidate: buildSide(input.benchmark_content_sha256, input.candidate),
    delta,
    gate_policy: input.gate_policy,
    pareto_improved: paretoImproved,
    regressions,
    gate_decision: gate.gate_decision,
    override: input.override ?? null,
    candidate_hashes: { [input.skill_name]: input.candidate_bundle_sha256 },
  };
  const withDigest: VerificationProof = {
    ...unsigned,
    proof_sha256: computeProofSha256(unsigned),
  };
  const signingKey = keyStore.activeKey();
  const signed = signVerificationProof(withDigest, {
    key_id: signingKey.keyId,
    privateKey: signingKey.privateKeyPem,
  });

  const verdict = verifyVerificationProof(signed, {
    target: input.target,
    skills: [{ name: input.skill_name, bundle_sha256: input.candidate_bundle_sha256 }],
    base_hashes: { [input.skill_name]: input.base_hash },
    trusted_keys: keyStore.publicKeyMap(),
    require_signature: true,
  });
  if (!verdict.ok) {
    return {
      ok: false,
      reasons: [`self_verify_failed:${verdict.step}:${verdict.reason}`],
      delta,
      regressions,
      pareto_improved: paretoImproved,
    };
  }
  return {
    ok: true,
    proof: signed,
    delta,
    regressions,
    pareto_improved: paretoImproved,
  };
}

export interface IssueTargetProofInput {
  source_id: string;
  agent_id: string;
  target_id: string;
  binding_id: string;
  scope: string;
  base: BindingVersion;
  candidate_digest: string;
  benchmark_id: string;
  benchmark_content_sha256: string;
  benchmark_status: string;
  runtime: ProofRuntime;
  eval_environment: EvalEnvironment;
  baseline: SideEvaluationInput;
  candidate: SideEvaluationInput;
  baseline_run_ids: string[];
  candidate_run_ids: string[];
  case_scores: readonly CaseScoreComparison[];
  gate_policy: GatePolicy;
  override?: ProofOverride | null;
  now?: Date;
  ttl_seconds?: number;
}

export type IssueTargetProofResult = Rejection | (Approval & { proof_ref: ProofRef });

export function targetGateDigest({ gate_policy, gate_decision, delta }: Pick<VerificationProof, "gate_policy" | "gate_decision" | "delta">) {
  return createHash("sha256").update("rsi-gate-v1\0").update(canonicalize({ gate_policy, gate_decision, delta })).digest("hex");
}

export function issueTargetProof(
  input: IssueTargetProofInput,
  keyStore: ProofKeyStore,
): IssueTargetProofResult {
  const gate = evaluateGate(input);
  if (!gate.ok) return gate;
  const ids = [...input.baseline_run_ids, ...input.candidate_run_ids];
  if (!input.baseline_run_ids.length || !input.candidate_run_ids.length ||
      (input.gate_policy === "holdout_mean_gt_3pp_v1" && (ids.some(id => !id.trim()) ||
        new Set(ids).size !== ids.length || input.baseline_run_ids.length !== input.baseline.data_coverage.sessions ||
        input.candidate_run_ids.length !== input.candidate.data_coverage.sessions))) {
    const { delta, regressions, pareto_improved } = gate;
    return { ok: false, reasons: ["run_ids_missing"], delta, regressions, pareto_improved };
  }
  const now = input.now ?? new Date();
  const ttlSeconds = input.ttl_seconds ?? 86_400;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const benchmarkDigest = input.benchmark_content_sha256.replace(/^sha256:/, "");
  const environmentDigest = createHash("sha256")
    .update("rsi-eval-env-v1\0")
    .update(
      canonicalize({
        eval_environment: input.eval_environment,
        runtime: input.runtime,
        runs_per_case: input.baseline.runs_per_case,
      }),
    )
    .digest("hex");
  const gateDigest = targetGateDigest({ gate_policy: input.gate_policy, gate_decision: gate.gate_decision, delta: gate.delta });

  const payload: TargetProofPayload = {
    issuer: "rsi-server",
    source_id: input.source_id,
    agent_id: input.agent_id,
    target_id: input.target_id,
    binding_id: input.binding_id,
    contract_version: "1",
    scope: input.scope,
    base: input.base,
    candidate_digest: input.candidate_digest,
    benchmark_digest: benchmarkDigest,
    environment_digest: environmentDigest,
    gate_digest: gateDigest,
    baseline_run_ids: [...input.baseline_run_ids],
    candidate_run_ids: [...input.candidate_run_ids],
    verdict: "pass",
    expires_at: expiresAt,
  };

  const signingKey = keyStore.activeKey();
  const proofRef = signTargetProof(payload, {
    key_id: signingKey.keyId,
    privateKey: signingKey.privateKeyPem,
  });

  return { ...gate, proof_ref: proofRef };
}

export interface IssuePublishGrantInput {
  action: "push" | "rollback";
  source_id: string;
  agent_id: string;
  scope: string;
  binding_id: string;
  expected_current: BindingVersion;
  target_digest: string;
  grant_id?: string;
  now?: Date;
  ttl_seconds?: number;
}

export function issuePublishGrant(
  input: IssuePublishGrantInput,
  keyStore: ProofKeyStore,
): PublishGrant {
  const now = input.now ?? new Date();
  const ttlSeconds = input.ttl_seconds ?? 900; // 15 minutes default
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const grantId = input.grant_id ?? `grt_${randomBytes(12).toString("hex")}`;
  const pubKey = keyStore.activePublisherKey();
  return signPublishGrant(
    {
      grant_id: grantId,
      action: input.action,
      source_id: input.source_id,
      agent_id: input.agent_id,
      scope: input.scope,
      binding_id: input.binding_id,
      expected_current: input.expected_current,
      target_digest: input.target_digest,
      expires_at: expiresAt,
    },
    {
      key_id: pubKey.keyId,
      privateKey: pubKey.privateKeyPem,
    },
  );
}
