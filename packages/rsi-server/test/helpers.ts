import { createHash } from "node:crypto";
import type { ExperimentRoundState, SideEvalOutput } from "../src/experiments/engine.js";
import { issueTargetProof, issueVerificationProof } from "../src/proof/issuer.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AmspRecord } from "@prismshadow/amsp/records";
import {
  computeTargetEvidenceSha256,
  type BindingVersion, type SkillBundle, type TargetAsset, type TargetEvidenceEntry,
  computeSessionContentSha256,
  computeSessionMetadataSha256,
  DOMAIN_NAMES,
  type ProofDataCoverage,
  type SessionSnapshot,
  type SnapshotHeader,
  type TracesPushPayload,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import type { Hono } from "hono";
import type { AdapterClient } from "../src/client/adapter-client.js";
import type { SsrfPolicy } from "../src/client/ssrf.js";
import { openRsiDatabase } from "../src/db.js";
import { RunEventBus } from "../src/experiments/events.js";
import { createRsiApp } from "../src/http/app.js";
import type { ProofKeyStore } from "../src/proof/key-store.js";
import { RsiIngestService } from "../src/service/ingest.js";
import { DEFAULT_CAPABILITIES } from "../src/service/validate.js";
import { RsiBlobStore } from "../src/store/blob-store.js";
import { RsiRepo } from "../src/store/repo.js";
import type { RsiSourceRow } from "../src/store/types.js";

export const ADMIN = "admin-test-token";
export const NOW = new Date("2026-11-30T00:00:00.000Z");

export const AVAILABLE: VisibilityMap = {
  messages: "available",
  tool_calls: "available",
  skill_usage: "available",
  subagents: "available",
  raw_log: "available",
};

export function recordsOf(text: string): AmspRecord[] {
  return [
    {
      timestamp: "2026-11-30T00:00:00.000Z",
      type: "model_msg",
      payload: { type: "text", text },
    },
  ] as unknown as AmspRecord[];
}

export function source(
  sourceId = "src1",
  projectId = "p1",
  over: Partial<RsiSourceRow> = {},
): RsiSourceRow {
  return {
    sourceId,
    projectId,
    agentId: null,
    harnessType: "codex",
    harnessVersion: "0.172.0",
    accessLevel: "gray_box",
    connectionModes: ["push"],
    capabilities: DEFAULT_CAPABILITIES,
    defaultVisibility: { ...AVAILABLE },
    endpointUrl: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...over,
  };
}

type Header = Omit<SnapshotHeader, "content_sha256" | "metadata_sha256">;

export function header(over: Partial<Header> = {}): Header {
  return {
    session_id: "s1",
    source_id: "src1",
    harness_type: "codex",
    started_at: NOW.toISOString(),
    started_at_source: "transcript",
    updated_at: NOW.toISOString(),
    status: "idle",
    revision: 1,
    visibility: { ...AVAILABLE },
    ...over,
  };
}

export function sealedHeader(text: string, over: Partial<Header> = {}): SnapshotHeader {
  const base = header(over);
  const sealed = {
    ...base,
    content_sha256: computeSessionContentSha256(recordsOf(text)),
    metadata_sha256: "",
  } as SnapshotHeader;
  sealed.metadata_sha256 = computeSessionMetadataSha256(sealed);
  return sealed;
}

export function snapshotPush(
  records: AmspRecord[],
  over: Partial<Header> = {},
  extra: { strict?: boolean; connection?: TracesPushPayload["connection"] } = {},
): TracesPushPayload {
  const base = header(over);
  const sealed = {
    ...base,
    content_sha256: computeSessionContentSha256(records),
    metadata_sha256: "",
  } as SnapshotHeader;
  sealed.metadata_sha256 = computeSessionMetadataSha256(sealed);
  const snapshot: SessionSnapshot = { ...sealed, records };
  return {
    mode: "snapshot",
    source_id: base.source_id,
    ...(extra.strict !== undefined ? { strict: extra.strict } : {}),
    ...(extra.connection !== undefined ? { connection: extra.connection } : {}),
    snapshot,
  };
}

export function deltaPush(
  before: AmspRecord[],
  append: AmspRecord[],
  baseRevision: number,
  over: Partial<Header> = {},
): TracesPushPayload {
  const base = header(over);
  const sealed = {
    ...base,
    content_sha256: computeSessionContentSha256([...before, ...append]),
    metadata_sha256: "",
  } as SnapshotHeader;
  sealed.metadata_sha256 = computeSessionMetadataSha256(sealed);
  return {
    mode: "delta",
    source_id: base.source_id,
    base_revision: baseRevision,
    header: sealed,
    append_records: append,
  };
}

export function fullCoverage(sessions: number): ProofDataCoverage {
  const full = { available: sessions, partial: 0, unavailable: 0, unknown: 0 };
  const domains = {} as ProofDataCoverage["domains"];
  for (const name of DOMAIN_NAMES) domains[name] = { ...full };
  return { sessions, excluded_sessions: 0, domains };
}

export async function openStack(
  now: () => Date = () => NOW,
  extra: {
    masterKey?: Buffer;
    ssrfPolicy?: SsrfPolicy;
    adapterClient?: AdapterClient;
    project?: import("../src/project/lifecycle.js").ProjectLifetime;
    projectRuntime?: import("../src/project/lifecycle.js").LifetimeRuntime;
    proofKeys?: ProofKeyStore;
    codexModel?: string;
    evalConcurrency?: number;
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "rsi-server-"));
  const db = openRsiDatabase(":memory:");
  const repo = new RsiRepo(db);
  const blobs = new RsiBlobStore(dir);
  const ingest = new RsiIngestService({ repo, blobs, now });
  const eventBus = new RunEventBus();
  const app = createRsiApp({
    repo,
    ingest,
    adminToken: ADMIN,
    dataDir: dir,
    eventBus,
    now,
    ...extra,
  });
  return {
    dir,
    db,
    repo,
    blobs,
    ingest,
    eventBus,
    app,
    close: async () => {
      eventBus.closeAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function admin(
  app: Hono,
  path: string,
  init: RequestInit = {},
  token: string | null = ADMIN,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return Promise.resolve(app.request(path, { ...init, headers }));
}

export function push(
  app: Hono,
  body: unknown,
  token: string | null,
  headers: Record<string, string> = {},
): Promise<Response> {
  const all = new Headers({ "content-type": "application/json", ...headers });
  if (token !== null) all.set("authorization", `Bearer ${token}`);
  return Promise.resolve(
    app.request("/v1/traces/push", {
      method: "POST",
      headers: all,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

// Load a historical two-case round without running an optimizer or an evaluator.
// Signed fixtures exercise publication, replay and rollback independently of handoff reports.
export function archivedRound(repo: RsiRepo, keys: ProofKeyStore, expId: string, data: {
  base: BindingVersion;
  baseAsset?: TargetAsset;
  candidate: TargetAsset;
  baseValue?: unknown;
  candidateValue?: unknown;
  unobserved?: boolean;
  regression?: boolean;
}) {
  const row = repo.getExperiment(expId)!;
  const source = repo.getSource(row.sourceId)!;
  const { sourceId, projectId, agentId } = row;
  const { base, baseAsset, candidate, unobserved } = data;
  const bindingId = base.binding_id;
  const scope = row.scope ?? "default";
  const targetId = row.targetId!;
  const split = row.state.split as { diagnostic: string[]; holdout: string[] };
  const at = NOW.toISOString();
  const stage = { status: "completed" };
  const runs = row.runsPerCase;
  const score = data.regression ? 40 : 95;
  function side(ids: string[], digest: string, score: number): SideEvalOutput {
    return {
      agent_state_version: digest,
      metrics: { score, cost_usd: 0.02, duration_ms: 500, tokens: { input: 100, output: 40 } },
      data_coverage: fullCoverage(ids.length * runs),
      case_scores: ids.map(case_id => ({
        case_id, score, cost: 0.02, duration_ms: 500,
        runs: Array.from({ length: runs }, (_, n) => {
          const run_id = [expId, case_id, digest, n].join("-");
          const target_evidence: TargetEvidenceEntry[] = (["configured", "bound", "triggered", "acted"] as const)
            .filter(level => !unobserved || level !== "acted")
            .map(coverage => ({ run_id, coverage, target_id: targetId, binding_id: bindingId,
              actual_digest: digest, expected_digest: digest, call_id: run_id, record_index: 0 }));
          return { run_id, session_id: run_id, score, cost: 0.01, duration_ms: 500,
            target_run: { actual_binding: { ...base, digest }, target_evidence,
              target_evidence_sha256: computeTargetEvidenceSha256(target_evidence) } };
        }),
      })),
    };
  }
  const baseline = side(split.holdout, base.digest, 60);
  const proposed = side(split.holdout, candidate.digest, score);
  const summary = (value: SideEvalOutput) => ({
    time: at, agent_state_version: value.agent_state_version,
    bundle_sha256: value.agent_state_version === "absent" ? null : value.agent_state_version,
    metrics: value.metrics, runs_per_case: runs, data_coverage: value.data_coverage,
    case_runs: Object.fromEntries(value.case_scores.map(c => [c.case_id, runs])),
  });
  const identity = { source_id: sourceId, agent_id: source.agentId ?? "default_agent" };
  const common = {
    benchmark_id: row.benchmarkId, benchmark_content_sha256: row.benchmarkContentSha256,
    benchmark_status: "published" as const, runtime: row.runtime, eval_environment: row.evalEnvironment,
    baseline: summary(baseline), candidate: summary(proposed), gate_policy: row.gatePolicy,
    case_scores: split.holdout.map(case_id => ({ case_id, baseline_score: 60, candidate_score: score })),
  };
  const proof = issueVerificationProof({
    ...common, target: { ...identity, harness_type: source.harnessType },
    evaluator: { kind: "rsi_server", version: "1", isolation: "temporary_agent_state" },
    skill_name: row.skillName, candidate_bundle_sha256: candidate.digest, base_hash: base.digest,
  }, keys);
  if (!proof.ok && !data.regression) throw new Error(proof.reasons.join());
  const approved = proof.ok && !unobserved;
  const change = { operation: row.operation!, value: data.candidateValue ?? candidate.body };
  const round: ExperimentRoundState = {
    round: 1, status: "completed",
    stages: { diagnose_eval: stage, diagnose: stage, propose: stage, holdout_eval: stage },
    base_version_tag: "v0", base_version_num: 0, candidate_version_tag: "v1", candidate_version_num: 1,
    base_binding: base, base_hash: base.digest, base_asset: baseAsset, base_value: data.baseValue ?? baseAsset?.body,
    candidate_asset: candidate, candidate_value: change.value, candidate_hash: candidate.digest,
    candidate_binding: { target_id: targetId, binding_id: bindingId, base, change, candidate_digest: candidate.digest },
    diagnostic_baseline: side(split.diagnostic, base.digest, 60),
    diagnostic_candidate: side(split.diagnostic, candidate.digest, 95),
    holdout_baseline: baseline, holdout_candidate: proposed, case_comparisons: common.case_scores,
    gate_status: unobserved ? "inconclusive" : approved ? "approved" : "rejected",
    gate_reasons: unobserved ? ["target_execution_unconfirmed"] : proof.ok ? [] : proof.reasons,
    delta: proof.delta, regressions: proof.regressions,
    verification_proof: approved ? proof.proof : undefined,
    holdout_binding: createHash("sha256").update(JSON.stringify([
      sourceId, source.agentId, source.harnessType, expId, 1, row.benchmarkContentSha256, split.holdout,
      runs, base, base.digest, candidate.digest, baseline, proposed,
    ])).digest("hex"),
  };
  if (candidate.kind === "skill") {
    round.base_bundle = (baseAsset?.body ?? null) as SkillBundle | null;
    round.candidate_bundle = candidate.body as SkillBundle;
  }
  if (baseAsset && (candidate.kind !== "skill" || scope !== "default")) {
    if (approved) {
      const ids = (value: SideEvalOutput) => value.case_scores.flatMap(c => c.runs.map(r => r.run_id!));
      const target = issueTargetProof({
        ...common, ...identity, target_id: targetId, binding_id: bindingId, scope, base,
        candidate_digest: candidate.digest, baseline_run_ids: ids(baseline), candidate_run_ids: ids(proposed), now: NOW,
      }, keys);
      if (!target.ok) throw new Error(target.reasons.join());
      round.target_proof_ref = target.proof_ref;
    }
    const ref = { sourceId, scope, targetId, expId, round: 1, baselineScore: 60, candidateScore: score, at };
    repo.recordExperimentCandidateVersion({
      ...ref, projectId, agentId, bindingId, kind: candidate.kind,
      locator: repo.getTarget(sourceId, scope, targetId)?.locator ?? "skills/review",
      operations: [{ type: change.operation, schema: { type: "object" } }],
      capabilities: { observe: true, experiment: true, publish: true, rollback: true },
      baseDigest: base.digest, baseGeneration: base.generation, baseAsset, baseValue: round.base_value,
      candidateAsset: candidate, candidateValue: change.value, change, rationale: "Archived update",
    });
    repo.updateTargetVersionVerification({ ...ref, approved, deltaScore: score - 60,
      proofSha256: round.verification_proof?.proof_sha256 ?? null });
  }
  repo.upsertExperiment({ ...row, splitLocked: true, status: "completed",
    state: { ...row.state, rounds: { "1": round } } });
}
