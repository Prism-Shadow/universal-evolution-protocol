/**
 * The adapter's deterministic gate before a Skill write (PRFC-0028's 8 steps). It never reruns an
 * evaluation: it reads the proof, recomputes digests, and compares. The first failing step wins,
 * in the spec's order, so a caller's `422 verification_gate_failed` always names the same step
 * for the same input.
 */
import { DOMAIN_STATES, HARNESS_TYPES } from "./constants.js";
import { canonicalize } from "./jcs.js";
import {
  computeEvaluationId,
  computeManualApprovalSha256,
  computeProofSha256,
  computePublishGrantSha256,
  computeTargetProofSha256,
} from "./hash.js";
import {
  PROOF_KEY_ID_PATTERN,
  PROOF_SIGNATURE_VALUE_PATTERN,
  signProofDigest,
  verifyProofSignature,
  type ProofPublicKeyInput,
  type SignProofOptions,
} from "./signature.js";
import { DOMAIN_NAMES } from "./visibility.js";
import type {
  BindingVersion,
  ManualApprovalPayload,
  ManualApprovalRef,
  ProofDataCoverage,
  ProofEvaluation,
  ProofMetrics,
  ProofRef,
  ProofSignature,
  ProofTarget,
  PublishGrant,
  RsiErrorCode,
  TargetProofPayload,
  VerificationProof,
} from "./types.js";

/** What the receiving adapter knows by itself, independent of the proof it is judging. */
export interface ProofVerificationContext {
  /** The connection the push arrives on. */
  target: ProofTarget;
  /** The request's `skills[]` as names with their recomputed `computeSkillBundleSha256` digests. */
  skills: readonly { name: string; bundle_sha256: string }[];
  /** The request's `base_hashes`: the on-disk digest each Skill was last pulled at, or `"absent"`. */
  base_hashes: Readonly<Record<string, string>>;
  /** Trusted L3 Ed25519 public keys (`key_id -> public key`). Providing this verifies any attached signature and defaults `require_signature` to `true`. */
  trusted_keys?: Readonly<Record<string, ProofPublicKeyInput>>;
  /** Override whether an Ed25519 signature is mandatory (defaults to `trusted_keys !== undefined`). When `false`, unsigned proofs pass while signed proofs are still verified against `trusted_keys`. */
  require_signature?: boolean;
}

export type ProofVerificationStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type ProofVerdict =
  | { ok: true }
  | {
      ok: false;
      step: ProofVerificationStep;
      /** A stable machine code for the failure. */
      reason: string;
      /** Identifiers and digests only: nothing that would leak a Benchmark's scoring. */
      details: Record<string, string>;
    };

const fail = (
  step: ProofVerificationStep,
  reason: string,
  details: Record<string, string> = {},
): ProofVerdict => ({ ok: false, step, reason, details });

/** Run PRFC-0028's 8 steps over an untrusted proof. */
export function verifyVerificationProof(
  proof: unknown,
  context: ProofVerificationContext,
): ProofVerdict {
  // 1. Version and structure.
  if (!isPlainRecord(proof) || proof.proof_version !== "1") {
    return fail(1, "proof_version_unsupported");
  }
  const parsed = parseProof(proof);
  if (typeof parsed === "string") return fail(1, "proof_malformed", { path: parsed });

  // 2. The whole block is untampered: recompute over the raw object so unknown members count too.
  const { proof_sha256: claimed, signature: _rawSig, ...unsigned } = proof;
  let recomputed: string;
  try {
    recomputed = computeProofSha256(
      unsigned as Omit<VerificationProof, "proof_sha256" | "signature">,
    );
  } catch {
    return fail(1, "proof_malformed", { path: "$" });
  }
  if (recomputed !== claimed) {
    return fail(2, "proof_sha256_mismatch", { expected: recomputed, actual: parsed.proof_sha256 });
  }
  const requireSig = context.require_signature ?? context.trusted_keys !== undefined;
  if (requireSig && parsed.signature === undefined) {
    return fail(2, "proof_signature_missing");
  }
  if (parsed.signature !== undefined && (requireSig || context.trusted_keys !== undefined)) {
    const trustedKey =
      context.trusted_keys !== undefined &&
      Object.hasOwn(context.trusted_keys, parsed.signature.key_id)
        ? context.trusted_keys[parsed.signature.key_id]
        : undefined;
    if (trustedKey === undefined) {
      return fail(2, "proof_key_untrusted", { key_id: parsed.signature.key_id });
    }
    if (!verifyProofSignature(parsed.proof_sha256, parsed.signature, trustedKey)) {
      return fail(2, "proof_signature_invalid", { key_id: parsed.signature.key_id });
    }
  }

  // 3. The ruler is locked: published, and both sides measured the same Benchmark.
  if (parsed.benchmark_status !== "published") {
    return fail(3, "benchmark_not_published", { benchmark_status: parsed.benchmark_status });
  }
  for (const side of ["baseline", "candidate"] as const) {
    if (parsed[side].benchmark_content_sha256 !== parsed.benchmark_content_sha256) {
      return fail(3, "benchmark_content_mismatch", { side });
    }
  }

  // 4. The gate: the delta is candidate minus baseline, then the policy's improvement or a
  // complete human override.
  const expectedDelta = parsed.candidate.metrics.score - parsed.baseline.metrics.score;
  const deltaDrift = Math.abs(parsed.delta.score - expectedDelta);
  if (deltaDrift > 1e-6 * Math.max(1, Math.abs(parsed.delta.score), Math.abs(expectedDelta))) {
    return fail(4, "delta_score_mismatch", {
      expected: String(expectedDelta),
      actual: String(parsed.delta.score),
    });
  }
  const gate = checkGate(parsed);
  if (gate !== null) return fail(4, gate.reason, gate.details);

  // 5. Coverage and symmetry decide an automatic approval; a human override replaces that judgment.
  if (parsed.gate_decision === "approved") {
    const coverage = checkCoverageAndSymmetry(parsed);
    if (coverage !== null) return fail(5, coverage.reason, coverage.details);
  }

  // 6. The proof was issued for this connection.
  for (const field of ["agent_id", "source_id", "harness_type"] as const) {
    if (parsed.target[field] !== context.target[field]) {
      return fail(6, "target_mismatch", { field });
    }
  }

  // 7. The proof covers exactly the bundle being written and the baseline being replaced.
  const assets = checkAssets(parsed, context);
  if (assets !== null) return fail(7, assets.reason, assets.details);

  // 8. Each side's evaluation_id is the fingerprint of what it claims to have measured.
  for (const side of ["baseline", "candidate"] as const) {
    // The raw metrics, not the parsed copy: a member the parser does not know is still fingerprinted.
    const metrics = rec(proof[side], side).metrics as ProofMetrics;
    const expected = computeEvaluationId({ ...parsed[side], metrics });
    if (parsed[side].evaluation_id !== expected) {
      return fail(8, "evaluation_id_mismatch", {
        side,
        expected,
        actual: parsed[side].evaluation_id,
      });
    }
  }
  return { ok: true };
}

interface StepFailure {
  reason: string;
  details: Record<string, string>;
}

function checkGate(proof: VerificationProof): StepFailure | null {
  if (proof.gate_policy === "holdout_mean_gt_3pp_v1") {
    if (proof.gate_decision !== "approved" || proof.override !== null) {
      return { reason: "override_forbidden", details: {} };
    }
    const before = proof.baseline.metrics.score;
    const after = proof.candidate.metrics.score;
    if (before < 0 || after > 100 || proof.delta.score !== after - before || after - before <= 3 + 1e-12) {
      return { reason: "holdout_mean_not_gt_3pp", details: {} };
    }
    return null;
  }
  if (proof.gate_decision === "override_by_user") {
    const o = proof.override;
    const complete =
      o !== null &&
      o.approved_by.trim() !== "" &&
      o.approved_at.trim() !== "" &&
      o.reason.trim() !== "";
    if (!complete) return { reason: "override_incomplete", details: {} };
    const acked = new Set(o.acknowledged_regressions);
    const unacknowledged = proof.regressions.filter((r) => !acked.has(r.case_id)).length;
    if (unacknowledged > 0) {
      return {
        reason: "unacknowledged_regression",
        details: { unacknowledged: String(unacknowledged) },
      };
    }
    return null;
  }
  if (proof.regressions.length > 0) {
    return {
      reason: "regressions_present",
      details: { regressions: String(proof.regressions.length) },
    };
  }
  if (proof.gate_policy === "score_strict") {
    return proof.delta.score > 0 && proof.candidate.metrics.score > proof.baseline.metrics.score
      ? null
      : { reason: "score_not_improved", details: {} };
  }
  return proof.pareto_improved ? null : { reason: "pareto_not_improved", details: {} };
}

function checkCoverageAndSymmetry(proof: VerificationProof): StepFailure | null {
  for (const side of ["baseline", "candidate"] as const) {
    const { data_coverage: coverage, runs_per_case: runs } = proof[side];
    if (coverage.sessions < 1) {
      return { reason: "sessions_empty", details: { side } };
    }
    if (coverage.excluded_sessions !== 0) {
      return { reason: "sessions_excluded", details: { side } };
    }
    for (const domain of DOMAIN_NAMES) {
      const counts = coverage.domains[domain];
      const total = counts.available + counts.partial + counts.unavailable + counts.unknown;
      if (total !== coverage.sessions) {
        return { reason: "coverage_counts_inconsistent", details: { side, domain } };
      }
    }
    for (const domain of ["messages", "tool_calls"] as const) {
      if (coverage.domains[domain].available !== coverage.sessions) {
        return { reason: "domain_not_fully_available", details: { side, domain } };
      }
    }
    if (runs < 2) return { reason: "runs_per_case_below_two", details: { side } };
  }
  if (proof.baseline.data_coverage.sessions !== proof.candidate.data_coverage.sessions) {
    return { reason: "sessions_asymmetric", details: {} };
  }
  if (proof.baseline.runs_per_case !== proof.candidate.runs_per_case) {
    return { reason: "runs_per_case_asymmetric", details: {} };
  }
  return null;
}

function checkAssets(
  proof: VerificationProof,
  context: ProofVerificationContext,
): StepFailure | null {
  // v1 pushes one Skill per request, which is also what makes a single bundle_sha256 per side meaningful.
  if (context.skills.length !== 1) {
    return {
      reason: "exactly_one_skill_required",
      details: { skills: String(context.skills.length) },
    };
  }
  const skill = context.skills[0]!;
  const named = Object.keys(proof.candidate_hashes);
  if (named.length !== 1 || named[0] !== skill.name) {
    return { reason: "candidate_hashes_name_mismatch", details: { name: skill.name } };
  }
  if (proof.candidate_hashes[skill.name] !== skill.bundle_sha256) {
    return { reason: "candidate_hash_mismatch", details: { name: skill.name } };
  }
  const base = context.base_hashes[skill.name];
  if (base === undefined) {
    return { reason: "base_hash_missing", details: { name: skill.name } };
  }
  if (proof.candidate.bundle_sha256 !== skill.bundle_sha256) {
    return { reason: "candidate_bundle_mismatch", details: { name: skill.name } };
  }
  if ((proof.baseline.bundle_sha256 ?? "absent") !== base) {
    return { reason: "baseline_bundle_mismatch", details: { name: skill.name } };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Step 1's structure check: an untrusted value in, a typed proof (or the first bad path) out.
// ---------------------------------------------------------------------------

class ShapeError extends Error {}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function parseProof(raw: Record<string, unknown>): VerificationProof | string {
  try {
    return readProof(raw);
  } catch (error) {
    if (error instanceof ShapeError) return error.message;
    throw error;
  }
}

const bad = (path: string): never => {
  throw new ShapeError(path);
};
const rec = (v: unknown, path: string): Record<string, unknown> =>
  isPlainRecord(v) ? v : bad(path);
const text = (v: unknown, path: string): string => (typeof v === "string" ? v : bad(path));
const finite = (v: unknown, path: string): number =>
  typeof v === "number" && Number.isFinite(v) ? v : bad(path);
const count = (v: unknown, path: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : bad(path);
const flag = (v: unknown, path: string): boolean => (typeof v === "boolean" ? v : bad(path));
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], path: string): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : bad(path);
const list = (v: unknown, path: string): unknown[] => (Array.isArray(v) ? v : bad(path));
const optionalNumber = (v: unknown, path: string): number | null | undefined =>
  v === undefined || v === null ? v : finite(v, path);

function readProof(raw: Record<string, unknown>): VerificationProof {
  const target = rec(raw.target, "target");
  const runtime = rec(raw.runtime, "runtime");
  const evaluator = rec(raw.evaluator, "evaluator");
  const delta = rec(raw.delta, "delta");
  const hashes = rec(raw.candidate_hashes, "candidate_hashes");
  return {
    proof_version: "1",
    target: {
      agent_id: text(target.agent_id, "target.agent_id"),
      source_id: text(target.source_id, "target.source_id"),
      harness_type: oneOf(
        target.harness_type,
        HARNESS_TYPES,
        "target.harness_type",
      ) as ProofTarget["harness_type"],
    },
    benchmark_id: text(raw.benchmark_id, "benchmark_id"),
    benchmark_content_sha256: text(raw.benchmark_content_sha256, "benchmark_content_sha256"),
    benchmark_status: text(raw.benchmark_status, "benchmark_status"),
    comparison_basis: oneOf(raw.comparison_basis, ["same_model_same_runs"], "comparison_basis"),
    runtime: {
      provider: text(runtime.provider, "runtime.provider"),
      model_id: text(runtime.model_id, "runtime.model_id"),
      thinking: text(runtime.thinking, "runtime.thinking"),
    },
    eval_environment: oneOf(
      raw.eval_environment,
      ["target_harness", "platform_mirror"],
      "eval_environment",
    ),
    evaluator: {
      kind: text(evaluator.kind, "evaluator.kind"),
      version: text(evaluator.version, "evaluator.version"),
      isolation: text(evaluator.isolation, "evaluator.isolation"),
    },
    baseline: readEvaluation(raw.baseline, "baseline"),
    candidate: readEvaluation(raw.candidate, "candidate"),
    delta: {
      score: finite(delta.score, "delta.score"),
      cost_usd: optionalNumber(delta.cost_usd, "delta.cost_usd"),
      duration_ms: optionalNumber(delta.duration_ms, "delta.duration_ms"),
    },
    gate_policy: oneOf(raw.gate_policy, ["score_strict", "pareto", "holdout_mean_gt_3pp_v1"], "gate_policy"),
    pareto_improved: flag(raw.pareto_improved, "pareto_improved"),
    regressions: list(raw.regressions, "regressions").map((entry, i) => {
      const r = rec(entry, `regressions[${i}]`);
      return {
        case_id: text(r.case_id, `regressions[${i}].case_id`),
        baseline_score: finite(r.baseline_score, `regressions[${i}].baseline_score`),
        candidate_score: finite(r.candidate_score, `regressions[${i}].candidate_score`),
      };
    }),
    gate_decision: oneOf(raw.gate_decision, ["approved", "override_by_user"], "gate_decision"),
    override: raw.override === null ? null : readOverride(raw.override),
    candidate_hashes: Object.fromEntries(
      Object.entries(hashes).map(([name, hash]) => [name, text(hash, `candidate_hashes.${name}`)]),
    ),
    proof_sha256: text(raw.proof_sha256, "proof_sha256"),
    ...(raw.signature !== undefined ? { signature: readSignature(raw.signature) } : {}),
  };
}

function readSignature(value: unknown): ProofSignature {
  const s = rec(value, "signature");
  const alg = oneOf(s.alg, ["ed25519"], "signature.alg");
  const key_id = text(s.key_id, "signature.key_id");
  if (!PROOF_KEY_ID_PATTERN.test(key_id)) bad("signature.key_id");
  const sigValue = text(s.value, "signature.value");
  if (!PROOF_SIGNATURE_VALUE_PATTERN.test(sigValue)) bad("signature.value");
  return { alg, key_id, value: sigValue };
}

function readOverride(value: unknown): NonNullable<VerificationProof["override"]> {
  const o = rec(value, "override");
  return {
    approved_by: text(o.approved_by, "override.approved_by"),
    approved_at: text(o.approved_at, "override.approved_at"),
    reason: text(o.reason, "override.reason"),
    acknowledged_regressions: list(
      o.acknowledged_regressions,
      "override.acknowledged_regressions",
    ).map((id, i) => text(id, `override.acknowledged_regressions[${i}]`)),
  };
}

function readEvaluation(value: unknown, path: string): ProofEvaluation {
  const e = rec(value, path);
  let bundle: string | null;
  if (e.bundle_sha256 === null || e.bundle_sha256 === undefined) {
    bundle = null;
  } else {
    bundle = text(e.bundle_sha256, `${path}.bundle_sha256`);
    if (bundle === "") bad(`${path}.bundle_sha256`);
  }
  return {
    evaluation_id: text(e.evaluation_id, `${path}.evaluation_id`),
    time: text(e.time, `${path}.time`),
    agent_state_version: text(e.agent_state_version, `${path}.agent_state_version`),
    benchmark_content_sha256: text(e.benchmark_content_sha256, `${path}.benchmark_content_sha256`),
    bundle_sha256: bundle,
    metrics: readMetrics(e.metrics, `${path}.metrics`),
    runs_per_case: count(e.runs_per_case, `${path}.runs_per_case`),
    data_coverage: readCoverage(e.data_coverage, `${path}.data_coverage`),
  };
}

function readMetrics(value: unknown, path: string): ProofMetrics {
  const m = rec(value, path);
  const tokens = rec(m.tokens, `${path}.tokens`);
  return {
    score: finite(m.score, `${path}.score`),
    cost_usd: optionalNumber(m.cost_usd, `${path}.cost_usd`),
    duration_ms: optionalNumber(m.duration_ms, `${path}.duration_ms`),
    tokens: {
      input: count(tokens.input, `${path}.tokens.input`),
      output: count(tokens.output, `${path}.tokens.output`),
    },
  };
}

function readCoverage(value: unknown, path: string): ProofDataCoverage {
  const c = rec(value, path);
  const domains = rec(c.domains, `${path}.domains`);
  const read = Object.fromEntries(
    DOMAIN_NAMES.map((domain) => {
      const states = rec(domains[domain], `${path}.domains.${domain}`);
      return [
        domain,
        Object.fromEntries(
          DOMAIN_STATES.map((state) => [
            state,
            count(states[state], `${path}.domains.${domain}.${state}`),
          ]),
        ),
      ];
    }),
  );
  return {
    sessions: count(c.sessions, `${path}.sessions`),
    excluded_sessions: count(c.excluded_sessions, `${path}.excluded_sessions`),
    domains: read as ProofDataCoverage["domains"],
  };
}

// ---------------------------------------------------------------------------
// targets/1: ProofRef (`target-proof/1`) & PublishGrant signing and verification
// ---------------------------------------------------------------------------

export interface TargetProofVerificationContext {
  source_id: string;
  agent_id: string;
  target_id: string;
  binding_id: string;
  scope: string;
  base: BindingVersion;
  candidate_digest: string;
  trusted_keys?: Readonly<Record<string, ProofPublicKeyInput>>;
  require_signature?: boolean;
  now?: Date;
}

export type TargetProofVerdict =
  | { ok: true; proof_ref: ProofRef }
  | {
      ok: false;
      code: RsiErrorCode;
      reason: "proof_invalid" | "proof_expired";
      detail_reason: string;
      details: Record<string, string>;
    };

export interface PublishGrantVerificationContext {
  action: "push" | "rollback";
  source_id: string;
  agent_id: string;
  scope: string;
  binding_id: string;
  expected_current: BindingVersion;
  target_digest: string;
  trusted_keys?: Readonly<Record<string, ProofPublicKeyInput>>;
  require_signature?: boolean;
  now?: Date;
}

export type PublishGrantVerdict =
  | { ok: true; grant: PublishGrant }
  | {
      ok: false;
      code: RsiErrorCode;
      reason: "proof_invalid" | "grant_expired";
      detail_reason: string;
      details: Record<string, string>;
    };

/** Sign a `TargetProofPayload` and wrap it in a self-contained `ProofRef` (`target-proof/1`). */
export function signTargetProof(
  payload: TargetProofPayload,
  options: SignProofOptions & { ref?: string },
): ProofRef {
  const digest = computeTargetProofSha256(payload);
  const signature = signProofDigest(digest, options);
  const ref = options.ref ?? `prf_${digest.slice(0, 16)}`;
  return {
    format: "target-proof/1",
    ref,
    digest,
    proof: payload,
    signature,
  };
}

export function signManualApproval(approval: ManualApprovalPayload, options: SignProofOptions): ManualApprovalRef {
  const digest = computeManualApprovalSha256(approval);
  return { format: "manual-skill/1", approval, digest, signature: signProofDigest(digest, options) };
}

/** Manual edits always require a trusted signature, including on non-strict adapters. */
export function verifyManualApproval(
  raw: unknown,
  context: TargetProofVerificationContext & { request_id: string },
): { ok: true; approval: ManualApprovalRef } | Extract<TargetProofVerdict, { ok: false }> {
  const invalid = (detail_reason: string) => ({
    ok: false, code: "verification_gate_failed", reason: "proof_invalid", detail_reason, details: {},
  } as const);
  try {
    const ref = rec(raw, "verification");
    if (ref.format !== "manual-skill/1" || Object.keys(ref).length !== 4) return invalid("approval_malformed");
    const p = rec(ref.approval, "approval");
    const approval: ManualApprovalPayload = {
      issuer: "rsi-server", source_id: context.source_id, agent_id: context.agent_id, scope: context.scope,
      target_id: context.target_id, binding_id: context.binding_id, base: context.base,
      candidate_digest: context.candidate_digest, request_id: context.request_id,
      confirmation_sha256: text(p.confirmation_sha256, "confirmation_sha256"),
      expires_at: text(p.expires_at, "expires_at"),
    };
    const skill = "skill:" + approval.binding_id;
    if ((approval.target_id !== skill && !(approval.target_id.startsWith(skill + "#") && approval.target_id.length > skill.length + 1)) ||
        !approval.binding_id || approval.base.binding_id !== approval.binding_id || !approval.request_id ||
        ![approval.confirmation_sha256, approval.candidate_digest, approval.base.digest]
          .every(value => /^[a-f0-9]{64}$/.test(value))) return invalid("approval_malformed");
    // Match the signed body exactly, including the source, scope, version and request id.
    const digest = computeManualApprovalSha256(approval);
    if (ref.digest !== digest || canonicalize(p) !== canonicalize(approval)) {
      return invalid("approval_mismatch");
    }
    const signature = readSignature(ref.signature);
    const keys = context.trusted_keys;
    if (!keys || !Object.hasOwn(keys, signature.key_id) ||
        !verifyProofSignature(digest, signature, keys[signature.key_id]!)) return invalid("approval_signature_invalid");
    const expires = Date.parse(approval.expires_at);
    if (!Number.isFinite(expires)) return invalid("approval_malformed");
    if (expires <= (context.now ?? new Date()).getTime()) {
      return { ok: false, code: "ref_expired", reason: "proof_expired", detail_reason: "approval_expired", details: {} };
    }
    return { ok: true, approval: { format: "manual-skill/1", approval, digest, signature } };
  } catch {
    return invalid("approval_malformed");
  }
}

/** Sign a `PublishGrant` using the publisher Ed25519 private key. */
export function signPublishGrant(
  grant: Omit<PublishGrant, "signature">,
  options: SignProofOptions,
): PublishGrant {
  const digest = computePublishGrantSha256(grant);
  const signature = signProofDigest(digest, options);
  return {
    ...grant,
    signature,
  };
}

function readBindingVersion(value: unknown, path: string): BindingVersion {
  const b = rec(value, path);
  return {
    binding_id: text(b.binding_id, `${path}.binding_id`),
    digest: text(b.digest, `${path}.digest`),
    generation: count(b.generation, `${path}.generation`),
  };
}

function readTargetProofRef(raw: unknown): ProofRef {
  const r = rec(raw, "verification");
  if (r.format !== "target-proof/1") bad("verification.format");
  const ref = text(r.ref, "verification.ref");
  const digest = text(r.digest, "verification.digest");
  const p = rec(r.proof, "verification.proof");
  const verdict = oneOf(p.verdict, ["pass"], "verification.proof.verdict");
  const contract_version = oneOf(
    p.contract_version,
    ["1"],
    "verification.proof.contract_version",
  );
  const proof: TargetProofPayload = {
    issuer: text(p.issuer, "verification.proof.issuer"),
    source_id: text(p.source_id, "verification.proof.source_id"),
    agent_id: text(p.agent_id, "verification.proof.agent_id"),
    target_id: text(p.target_id, "verification.proof.target_id"),
    binding_id: text(p.binding_id, "verification.proof.binding_id"),
    contract_version,
    scope: text(p.scope, "verification.proof.scope"),
    base: readBindingVersion(p.base, "verification.proof.base"),
    candidate_digest: text(p.candidate_digest, "verification.proof.candidate_digest"),
    benchmark_digest: text(p.benchmark_digest, "verification.proof.benchmark_digest"),
    environment_digest: text(p.environment_digest, "verification.proof.environment_digest"),
    gate_digest: text(p.gate_digest, "verification.proof.gate_digest"),
    baseline_run_ids: list(p.baseline_run_ids, "verification.proof.baseline_run_ids").map((id, i) =>
      text(id, `verification.proof.baseline_run_ids[${i}]`),
    ),
    candidate_run_ids: list(p.candidate_run_ids, "verification.proof.candidate_run_ids").map(
      (id, i) => text(id, `verification.proof.candidate_run_ids[${i}]`),
    ),
    verdict,
    expires_at: text(p.expires_at, "verification.proof.expires_at"),
  };
  const signature = readSignature(r.signature);
  return {
    format: "target-proof/1",
    ref,
    digest,
    proof,
    signature,
  };
}

/** Verify a `ProofRef` (`target-proof/1`) offline against local context and trusted verifier keys. */
export function verifyTargetProof(
  proofRef: unknown,
  context: TargetProofVerificationContext,
): TargetProofVerdict {
  const failProof = (
    detail_reason: string,
    details: Record<string, string> = {},
  ): TargetProofVerdict => ({
    ok: false,
    code: "verification_gate_failed",
    reason: "proof_invalid",
    detail_reason,
    details,
  });

  let parsed: ProofRef;
  try {
    parsed = readTargetProofRef(proofRef);
  } catch (err) {
    return failProof("proof_malformed", {
      path: err instanceof ShapeError ? err.message : "verification",
    });
  }

  const rawProof = (proofRef as Record<string, unknown>).proof as TargetProofPayload;
  let recomputed: string;
  try {
    recomputed = computeTargetProofSha256(rawProof);
  } catch {
    return failProof("proof_malformed", { path: "verification.proof" });
  }
  if (recomputed !== parsed.digest) {
    return failProof("proof_digest_mismatch", { expected: recomputed, actual: parsed.digest });
  }

  const requireSig = context.require_signature ?? context.trusted_keys !== undefined;
  if (requireSig || context.trusted_keys !== undefined) {
    const trustedKey =
      context.trusted_keys !== undefined &&
      Object.hasOwn(context.trusted_keys, parsed.signature.key_id)
        ? context.trusted_keys[parsed.signature.key_id]
        : undefined;
    if (trustedKey === undefined) {
      return failProof("proof_key_untrusted", { key_id: parsed.signature.key_id });
    }
    if (!verifyProofSignature(parsed.digest, parsed.signature, trustedKey)) {
      return failProof("proof_signature_invalid", { key_id: parsed.signature.key_id });
    }
  }

  const expiresMs = Date.parse(parsed.proof.expires_at);
  if (!Number.isFinite(expiresMs)) {
    return failProof("proof_expires_invalid", { expires_at: parsed.proof.expires_at });
  }
  const nowMs = (context.now ?? new Date()).getTime();
  if (expiresMs <= nowMs) {
    return {
      ok: false,
      code: "ref_expired",
      reason: "proof_expired",
      detail_reason: "proof_expired",
      details: { ref: parsed.ref, expires_at: parsed.proof.expires_at },
    };
  }

  const p = parsed.proof;
  if (p.source_id !== context.source_id) {
    return failProof("source_id_mismatch", { expected: context.source_id, actual: p.source_id });
  }
  if (p.agent_id !== context.agent_id) {
    return failProof("agent_id_mismatch", { expected: context.agent_id, actual: p.agent_id });
  }
  if (p.target_id !== context.target_id) {
    return failProof("target_id_mismatch", { expected: context.target_id, actual: p.target_id });
  }
  if (p.binding_id !== context.binding_id) {
    return failProof("binding_id_mismatch", { expected: context.binding_id, actual: p.binding_id });
  }
  if (p.scope !== context.scope) {
    return failProof("scope_mismatch", { expected: context.scope, actual: p.scope });
  }
  if (
    p.base.binding_id !== context.base.binding_id ||
    p.base.digest !== context.base.digest ||
    p.base.generation !== context.base.generation
  ) {
    return failProof("base_version_mismatch", {
      expected_digest: context.base.digest,
      actual_digest: p.base.digest,
      expected_generation: String(context.base.generation),
      actual_generation: String(p.base.generation),
    });
  }
  if (p.candidate_digest !== context.candidate_digest) {
    return failProof("candidate_digest_mismatch", {
      expected: context.candidate_digest,
      actual: p.candidate_digest,
    });
  }
  if (p.baseline_run_ids.length < 1 || p.candidate_run_ids.length < 1) {
    return failProof("run_ids_empty");
  }

  return { ok: true, proof_ref: parsed };
}

function readPublishGrant(raw: unknown): PublishGrant {
  const g = rec(raw, "grant_ref");
  return {
    grant_id: text(g.grant_id, "grant_ref.grant_id"),
    action: oneOf(g.action, ["push", "rollback"], "grant_ref.action"),
    source_id: text(g.source_id, "grant_ref.source_id"),
    agent_id: text(g.agent_id, "grant_ref.agent_id"),
    scope: text(g.scope, "grant_ref.scope"),
    binding_id: text(g.binding_id, "grant_ref.binding_id"),
    expected_current: readBindingVersion(g.expected_current, "grant_ref.expected_current"),
    target_digest: text(g.target_digest, "grant_ref.target_digest"),
    expires_at: text(g.expires_at, "grant_ref.expires_at"),
    signature: readSignature(g.signature),
  };
}

/** Verify a `PublishGrant` offline against local context and trusted publisher keys. */
export function verifyPublishGrant(
  grant: unknown,
  context: PublishGrantVerificationContext,
): PublishGrantVerdict {
  const failGrant = (
    detail_reason: string,
    details: Record<string, string> = {},
  ): PublishGrantVerdict => ({
    ok: false,
    code: "verification_gate_failed",
    reason: "proof_invalid",
    detail_reason,
    details,
  });

  let parsed: PublishGrant;
  try {
    parsed = readPublishGrant(grant);
  } catch (err) {
    return failGrant("grant_malformed", {
      path: err instanceof ShapeError ? err.message : "grant_ref",
    });
  }

  let digest: string;
  try {
    digest = computePublishGrantSha256(grant as Omit<PublishGrant, "signature">);
  } catch {
    return failGrant("grant_malformed", { path: "grant_ref" });
  }

  const requireSig = context.require_signature ?? context.trusted_keys !== undefined;
  if (requireSig || context.trusted_keys !== undefined) {
    const trustedKey =
      context.trusted_keys !== undefined &&
      Object.hasOwn(context.trusted_keys, parsed.signature.key_id)
        ? context.trusted_keys[parsed.signature.key_id]
        : undefined;
    if (trustedKey === undefined) {
      return failGrant("grant_key_untrusted", { key_id: parsed.signature.key_id });
    }
    if (!verifyProofSignature(digest, parsed.signature, trustedKey)) {
      return failGrant("grant_signature_invalid", { key_id: parsed.signature.key_id });
    }
  }

  const expiresMs = Date.parse(parsed.expires_at);
  if (!Number.isFinite(expiresMs)) {
    return failGrant("grant_expires_invalid", { expires_at: parsed.expires_at });
  }
  const nowMs = (context.now ?? new Date()).getTime();
  if (expiresMs <= nowMs) {
    return {
      ok: false,
      code: "ref_expired",
      reason: "grant_expired",
      detail_reason: "grant_expired",
      details: { grant_id: parsed.grant_id, expires_at: parsed.expires_at },
    };
  }

  if (parsed.action !== context.action) {
    return failGrant("grant_action_mismatch", { expected: context.action, actual: parsed.action });
  }
  if (parsed.source_id !== context.source_id) {
    return failGrant("grant_source_mismatch", {
      expected: context.source_id,
      actual: parsed.source_id,
    });
  }
  if (parsed.agent_id !== context.agent_id) {
    return failGrant("grant_agent_mismatch", {
      expected: context.agent_id,
      actual: parsed.agent_id,
    });
  }
  if (parsed.scope !== context.scope) {
    return failGrant("grant_scope_mismatch", { expected: context.scope, actual: parsed.scope });
  }
  if (parsed.binding_id !== context.binding_id) {
    return failGrant("grant_binding_mismatch", {
      expected: context.binding_id,
      actual: parsed.binding_id,
    });
  }
  if (
    parsed.expected_current.binding_id !== context.expected_current.binding_id ||
    parsed.expected_current.digest !== context.expected_current.digest ||
    parsed.expected_current.generation !== context.expected_current.generation
  ) {
    return failGrant("grant_expected_current_mismatch", {
      expected_digest: context.expected_current.digest,
      actual_digest: parsed.expected_current.digest,
    });
  }
  if (parsed.target_digest !== context.target_digest) {
    return failGrant("grant_target_digest_mismatch", {
      expected: context.target_digest,
      actual: parsed.target_digest,
    });
  }

  return { ok: true, grant: parsed };
}
