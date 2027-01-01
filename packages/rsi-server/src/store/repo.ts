import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  canonicalize,
  RsiError,
  type PublishGrant,
  type SnapshotHeader,
  type TargetsPushRequest,
  type TargetsRollbackRequest,
  type VerificationProof,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import {
  RsiRevisionNotMonotonicError,
  type CommitRevisionInput,
  type DeleteSourceResult,
  type ListAuditLogsOptions,
  type ListExperimentsOptions,
  type ListSessionsOptions,
  type ListSourcesOptions,
  type ListTargetsOptions,
  type MarkTargetRolledBackInput,
  type MarkTargetVersionDeployedInput,
  type PurgeExpiredResult,
  type PurgeRevisionResult,
  type RecordExperimentCandidateInput,
  type RefreshSessionDisplayMetadataInput,
  type RsiAuditLogRow,
  type RsiExperimentRow,
  type RsiExperimentRunRow,
  type RsiRevisionPinRow,
  type RsiRevisionRow,
  type RsiSessionRow,
  type RsiSourceRow,
  type RsiTargetLiveSyncState,
  type RsiTargetRow,
  type RsiTargetVersionOrigin,
  type RsiTargetVersionRow,
  type RsiTargetVersionStatus,
  type RsiTokenInsert,
  type RsiTokenRow,
  type SyncTargetFromHarnessInput,
  type UpdateSourceConnectionInput,
  type UpdateTargetVersionVerificationInput,
} from "./types.js";

type Row = Record<string, SQLInputValue | undefined>;

const DEFAULT_PAGE_SIZE = 50;

function toJson(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function fromJson<T>(text: unknown): T | null {
  return text === null || text === undefined ? null : (JSON.parse(text as string) as T);
}

function sourceOf(r: Row): RsiSourceRow {
  return {
    sourceId: r.source_id as string,
    projectId: r.project_id as string,
    agentId: (r.agent_id as string | null) ?? null,
    harnessType: r.harness_type as RsiSourceRow["harnessType"],
    harnessVersion: (r.harness_version as string | null) ?? null,
    accessLevel: r.access_level as RsiSourceRow["accessLevel"],
    connectionModes: JSON.parse(r.connection_modes_json as string),
    capabilities: JSON.parse(r.capabilities_json as string),
    defaultVisibility: JSON.parse(r.default_visibility_json as string),
    endpointUrl: (r.endpoint_url as string | null) ?? null,
    controlTokenEnc: (r.control_token_enc as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function tokenOf(r: Row): RsiTokenRow {
  return {
    tokenId: r.token_id as string,
    sourceId: (r.source_id as string | null) ?? null,
    projectId: r.project_id as string,
    agentId: (r.agent_id as string | null) ?? null,
    role: r.role as RsiTokenRow["role"],
    scopes: JSON.parse(r.scopes_json as string),
    prefix: r.prefix as string,
    name: r.name as string,
    createdBy: r.created_by as string,
    createdAt: r.created_at as string,
    expiresAt: (r.expires_at as string | null) ?? null,
    revokedAt: (r.revoked_at as string | null) ?? null,
    lastUsedAt: (r.last_used_at as string | null) ?? null,
  };
}

function sessionOf(r: Row): RsiSessionRow {
  return {
    sourceId: r.source_id as string,
    sessionId: r.session_id as string,
    projectId: r.project_id as string,
    title: (r.title as string | null) ?? null,
    harnessType: r.harness_type as RsiSessionRow["harnessType"],
    harnessVersion: (r.harness_version as string | null) ?? null,
    normalization: (r.normalization as RsiSessionRow["normalization"]) ?? null,
    workspace: (r.workspace as string | null) ?? null,
    parentSessionId: (r.parent_session_id as string | null) ?? null,
    forkedFromId: (r.forked_from_id as string | null) ?? null,
    childSessions: fromJson(r.child_sessions_json),
    startedAt: r.started_at as string,
    startedAtSource: r.started_at_source as string,
    endedAt: (r.ended_at as string | null) ?? null,
    status: r.status as RsiSessionRow["status"],
    storedRevision: Number(r.stored_revision),
    syncState: r.sync_state as RsiSessionRow["syncState"],
    contentSha256: r.content_sha256 as string,
    metadataSha256: r.metadata_sha256 as string,
    visibility: JSON.parse(r.visibility_json as string),
    gaps: fromJson(r.gaps_json),
    activeSkills: fromJson(r.active_skills_json),
    skillEvidence: fromJson(r.skill_evidence_json),
    targetEvidence: fromJson(r.target_evidence_json),
    integrity: fromJson(r.integrity_json),
    rawPath: fromJson(r.raw_path),
    recordCount: Number(r.record_count),
    updatedAt: r.updated_at as string,
  };
}

function revisionOf(r: Row): RsiRevisionRow {
  return {
    sourceId: r.source_id as string,
    sessionId: r.session_id as string,
    revision: Number(r.revision),
    contentSha256: r.content_sha256 as string,
    metadataSha256: r.metadata_sha256 as string,
    header: JSON.parse(r.header_json as string),
    blobSha256: r.blob_sha256 as string,
    recordCount: Number(r.record_count),
    createdAt: r.created_at as string,
  };
}

function pinOf(r: Row): RsiRevisionPinRow {
  return {
    pinId: r.pin_id as string,
    sourceId: r.source_id as string,
    sessionId: r.session_id as string,
    revision: Number(r.revision),
    contentSha256: r.content_sha256 as string,
    benchmarkId: r.benchmark_id as string,
    createdAt: r.created_at as string,
  };
}

function auditLogOf(r: Row): RsiAuditLogRow {
  return {
    auditId: r.audit_id as string,
    projectId: r.project_id as string,
    sourceId: (r.source_id as string | null) ?? null,
    actor: r.actor as string,
    tokenId: (r.token_id as string | null) ?? null,
    action: r.action as string,
    proofSha256: (r.proof_sha256 as string | null) ?? null,
    backupId: (r.backup_id as string | null) ?? null,
    result: r.result as string,
    details: fromJson<Record<string, unknown>>(r.details_json),
    createdAt: r.created_at as string,
  };
}

function experimentOf(r: Row): RsiExperimentRow {
  const skillName = r.skill_name as string;
  const targetKind = ((r.target_kind as string | null) ?? "skill") as NonNullable<
    RsiExperimentRow["targetKind"]
  >;
  const targetId = (r.target_id as string | null) ?? `skill:${skillName}`;
  const bindingId = (r.binding_id as string | null) ?? skillName;
  const scope = (r.scope as string | null) ?? "default";
  const operation = ((r.operation as string | null) ?? "bind_artifact") as NonNullable<
    RsiExperimentRow["operation"]
  >;
  return {
    expId: r.exp_id as string,
    projectId: r.project_id as string,
    sourceId: r.source_id as string,
    agentId: (r.agent_id as string | null) ?? null,
    benchmarkId: r.benchmark_id as string,
    benchmarkContentSha256: r.benchmark_content_sha256 as string,
    skillName,
    targetKind,
    targetId,
    bindingId,
    scope,
    operation,
    evalEnvironment: r.eval_environment as RsiExperimentRow["evalEnvironment"],
    runsPerCase: Number(r.runs_per_case),
    runtime: JSON.parse(r.runtime_json as string),
    gatePolicy: r.gate_policy as RsiExperimentRow["gatePolicy"],
    splitLocked: Number(r.split_locked) === 1,
    currentRound: Number(r.current_round),
    status: r.status as string,
    state: JSON.parse(r.state_json as string),
    etag: r.etag as string,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function experimentRunOf(r: Row): RsiExperimentRunRow {
  return {
    runId: r.run_id as string,
    expId: r.exp_id as string,
    projectId: r.project_id as string,
    round: Number(r.round),
    stage: r.stage as string,
    status: r.status as string,
    events: JSON.parse(r.events_json as string),
    result: fromJson<Record<string, unknown>>(r.result_json),
    error: fromJson<Record<string, unknown>>(r.error_json),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function targetOf(r: Row): RsiTargetRow {
  return {
    sourceId: r.source_id as string,
    scope: r.scope as string,
    targetId: r.target_id as string,
    projectId: r.project_id as string,
    agentId: (r.agent_id as string | null) ?? null,
    bindingId: r.binding_id as string,
    kind: r.kind as RsiTargetRow["kind"],
    locator: r.locator as string,
    operations: JSON.parse(r.operations_json as string),
    capabilities: JSON.parse(r.capabilities_json as string),
    baselineVersionNum: Number(r.baseline_version_num),
    liveVersionNum:
      r.live_version_num === null || r.live_version_num === undefined
        ? null
        : Number(r.live_version_num),
    latestRsiVersionNum: Number(r.latest_rsi_version_num),
    liveAssetDigest: r.live_asset_digest as string,
    liveGeneration: Number(r.live_generation),
    liveSyncState: r.live_sync_state as RsiTargetLiveSyncState,
    lastSyncedAt: r.last_synced_at as string,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function targetVersionOf(r: Row): RsiTargetVersionRow {
  return {
    sourceId: r.source_id as string,
    scope: r.scope as string,
    targetId: r.target_id as string,
    versionNum: Number(r.version_num),
    versionTag: r.version_tag as string,
    parentVersionNum:
      r.parent_version_num === null || r.parent_version_num === undefined
        ? null
        : Number(r.parent_version_num),
    origin: r.origin as RsiTargetVersionOrigin,
    status: r.status as RsiTargetVersionStatus,
    bindingId: r.binding_id as string,
    assetDigest: r.asset_digest as string,
    asset: fromJson<RsiTargetVersionRow["asset"]>(r.asset_json),
    targetValue: fromJson<unknown>(r.target_value_json),
    change: fromJson<RsiTargetVersionRow["change"]>(r.change_json),
    rationale: (r.rationale as string | null) ?? null,
    expId: (r.exp_id as string | null) ?? null,
    round: r.round === null || r.round === undefined ? null : Number(r.round),
    baselineScore:
      r.baseline_score === null || r.baseline_score === undefined ? null : Number(r.baseline_score),
    candidateScore:
      r.candidate_score === null || r.candidate_score === undefined
        ? null
        : Number(r.candidate_score),
    deltaScore:
      r.delta_score === null || r.delta_score === undefined ? null : Number(r.delta_score),
    proofSha256: (r.proof_sha256 as string | null) ?? null,
    restoreRef: (r.restore_ref as string | null) ?? null,
    harnessGeneration:
      r.harness_generation === null || r.harness_generation === undefined
        ? null
        : Number(r.harness_generation),
    createdAt: r.created_at as string,
    deployedAt: (r.deployed_at as string | null) ?? null,
  };
}

function parseVersionRef(raw: number | string): number | "live" | "baseline" | "latest" | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "live" || trimmed === "baseline" || trimmed === "latest") return trimmed;
  const match = /^v?(\d+)$/.exec(trimmed);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export interface TargetWriteKey {
  sourceId: string;
  agentId: string;
  scope: string;
  requestId: string;
  bindingId: string;
  action: "push" | "rollback";
}

type SignedWrite = (TargetsPushRequest | TargetsRollbackRequest) & { grant_ref: PublishGrant };

function writeIntent({ action, bindingId }: Pick<TargetWriteKey, "action" | "bindingId">, intent: object) {
  return createHash("sha256").update(canonicalize({ action, bindingId, intent })).digest("hex");
}

export class RsiRepo {
  private txDepth = 0;
  private savepointSeq = 0;

  constructor(private readonly db: DatabaseSync) {}

  targetWriteProofs(key: TargetWriteKey) {
    const row = this.get(
      `SELECT request_json, proof_json FROM rsi_target_writes
        WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?
          AND binding_id = ? AND proof_json IS NOT NULL`,
      key.sourceId, key.agentId, key.scope, key.requestId, key.bindingId,
    );
    if (!row) return undefined;
    const { verification } = JSON.parse(row.request_json as string) as TargetsPushRequest;
    if (verification.format !== "target-proof/1") return undefined;
    return { proof: JSON.parse(row.proof_json as string) as VerificationProof, verification };
  }

  pendingTargetWrite(key: Omit<TargetWriteKey, "requestId">, intent: object) {
    const row = this.get(
      `SELECT request_id, json_extract(request_json, '$.grant_ref.expires_at') AS expires_at
         FROM rsi_target_writes WHERE source_id = ? AND agent_id = ? AND scope = ?
           AND binding_id = ? AND intent_sha256 = ? AND status = 'pending'`,
      key.sourceId, key.agentId, key.scope, key.bindingId, writeIntent(key, intent),
    );
    return row && { requestId: String(row.request_id), expiresAt: String(row.expires_at) };
  }

  /** Reserve the binding and freeze the signed body before any network I/O. */
  reserveTargetWrite<T extends SignedWrite>(
    key: TargetWriteKey,
    intent: object,
    sign: () => { request: T; proof?: VerificationProof },
    manual?: { now: Date; reconcileOnly: boolean },
  ): { request: T; proof?: VerificationProof; receipt?: WriteReceipt } {
    const { sourceId, agentId, scope, requestId, bindingId, action } = key;
    const digest = writeIntent(key, intent);
    const conflict = (message: string) => new RsiError("request_id_conflict", message, {
      phase: action, details: { request_id: requestId },
    });
    return this.atomically(() => {
      const row = this.get(
        `SELECT * FROM rsi_target_writes
          WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        sourceId, agentId, scope, requestId,
      );
      if (row && row.intent_sha256 !== digest) {
        throw conflict("The request_id already identifies a different target write.");
      }
      if (manual?.reconcileOnly && (row?.status !== "pending" ||
          !(Date.parse(JSON.parse(row.request_json as string).grant_ref.expires_at) <= manual.now.getTime()))) {
        throw conflict("Only an expired pending request can be reconciled.");
      }
      if (!row || row.status === "rejected") {
        if (this.get(
          `SELECT 1 FROM rsi_target_writes WHERE source_id = ? AND agent_id = ?
            AND scope = ? AND binding_id = ? AND status = 'pending'`,
          sourceId, agentId, scope, bindingId,
        )) {
          throw conflict("Another target write is unresolved. Retry it with its original request_id.");
        }
        if (row) {
          // Never rotate a pending request. The adapter may already have saved its receipt.
          if (manual && Date.parse(JSON.parse(row.request_json as string).grant_ref.expires_at) <= manual.now.getTime()) {
            const fresh = sign();
            this.run(
              `UPDATE rsi_target_writes SET status = 'pending', request_json = ?
                WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
              JSON.stringify(fresh.request), sourceId, agentId, scope, requestId,
            );
            return fresh;
          }
          this.run(
            `UPDATE rsi_target_writes SET status = 'pending'
              WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
            sourceId, agentId, scope, requestId,
          );
        }
      }
      if (row) {
        return {
          request: JSON.parse(row.request_json as string) as T,
          proof: row.proof_json === null ? undefined : JSON.parse(row.proof_json as string),
          receipt: row.receipt_json === null ? undefined : JSON.parse(row.receipt_json as string),
        };
      }
      const signed = sign();
      this.run(
        `INSERT INTO rsi_target_writes
          (source_id, agent_id, scope, request_id, binding_id, intent_sha256, request_json, proof_json, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        sourceId, agentId, scope, requestId, bindingId, digest, JSON.stringify(signed.request),
        signed.proof ? JSON.stringify(signed.proof) : null,
      );
      return signed;
    });
  }

  /** A sibling target can share this binding. Its newer generation or pending
   * operation also rules out repeating a completed deployment for evidence. */
  isLiveTargetWrite(key: TargetWriteKey, targetId: string, receipt: WriteReceipt): boolean {
    const { sourceId, scope, bindingId, agentId } = key;
    const { generation, digest } = receipt.applied_version;
    const target = this.getTarget(sourceId, scope, targetId);
    const live = this.getTargetVersion(sourceId, scope, targetId, "live");
    return target?.bindingId === bindingId && (target.agentId ?? "default_agent") === agentId &&
      target.liveGeneration === generation && target.liveAssetDigest === digest &&
      live?.status === "deployed" && live.restoreRef === receipt.restore_ref &&
      !this.get(
        `SELECT 1 FROM rsi_targets WHERE source_id = ? AND scope = ? AND binding_id = ?
          AND kind = ? AND COALESCE(agent_id, 'default_agent') = ? AND live_generation > ?`,
        sourceId, scope, bindingId, target.kind, agentId, generation,
      ) && !this.get(
        `SELECT 1 FROM rsi_target_writes WHERE source_id = ? AND agent_id = ?
          AND scope = ? AND binding_id = ? AND status = 'pending'`,
        sourceId, agentId, scope, bindingId,
      );
  }

  refreshTargetReceipt(key: TargetWriteKey, receipt: WriteReceipt): void {
    this.run(
      `UPDATE rsi_target_writes SET receipt_json = ?
        WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ? AND status = 'completed'`,
      JSON.stringify(receipt), key.sourceId, key.agentId, key.scope, key.requestId,
    );
  }

  finishTargetWrite(key: TargetWriteKey, receipt: WriteReceipt | null): boolean {
    return this.run(
      `UPDATE rsi_target_writes SET status = ?, receipt_json = ?
        WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ? AND status = 'pending'`,
      receipt ? "completed" : "rejected", receipt ? JSON.stringify(receipt) : null,
      key.sourceId, key.agentId, key.scope, key.requestId,
    ) === 1;
  }

  /** A restored digest alone cannot establish the generation for another rollback. */
  lastRollbackReceipt(target: RsiTargetRow): WriteReceipt | undefined {
    const { sourceId, projectId, agentId, scope, bindingId, kind, liveGeneration, liveAssetDigest } = target;
    const agent = agentId ?? "default_agent";
    const row = this.get(
      `SELECT receipt_json FROM rsi_target_writes w
        WHERE source_id = ? AND agent_id = ? AND scope = ? AND binding_id = ?
          AND status = 'completed' AND json_extract(request_json, '$.restore_ref') IS NOT NULL
          AND json_extract(receipt_json, '$.applied_version.generation') = ?
          AND json_extract(receipt_json, '$.applied_version.digest') = ?
          AND NOT EXISTS (SELECT 1 FROM rsi_target_writes p WHERE p.source_id = w.source_id
            AND p.agent_id = w.agent_id AND p.scope = w.scope AND p.binding_id = w.binding_id AND p.status = 'pending')
          AND NOT EXISTS (SELECT 1 FROM rsi_targets t WHERE t.source_id = w.source_id
            AND COALESCE(t.agent_id, 'default_agent') = w.agent_id AND t.scope = w.scope AND t.binding_id = w.binding_id
            AND t.kind = ? AND t.live_generation > ?)
          AND (SELECT CASE WHEN COUNT(DISTINCT t.kind) = 1 THEN MIN(t.kind) END
            FROM rsi_targets t JOIN rsi_target_versions v USING (source_id, scope, target_id)
            WHERE t.project_id = ? AND t.source_id = w.source_id AND COALESCE(t.agent_id, 'default_agent') = w.agent_id
              AND t.scope = w.scope AND t.binding_id = w.binding_id AND v.binding_id = w.binding_id
              AND v.restore_ref = json_extract(w.receipt_json, '$.restore_ref')) = ?`,
      sourceId, agent, scope, bindingId, liveGeneration, liveAssetDigest, kind, liveGeneration, projectId, kind,
    );
    return row ? JSON.parse(row.receipt_json as string) as WriteReceipt : undefined;
  }

  /** Only the first successful response may change the replicas. A retry can
   * return after the next deployment, even if both callers saw a pending row. */
  completeTargetRollback(key: TargetWriteKey, receipt: WriteReceipt, at: string): boolean {
    return this.atomically(() => {
      if (!this.finishTargetWrite(key, receipt)) return false;
      const { sourceId, agentId, scope, bindingId } = key;
      // The wire receipt has no kind. Resolve it from the recorded deployment,
      // never from a bare binding name shared by independent physical assets.
      const kinds = this.all(
        `SELECT DISTINCT t.kind FROM rsi_targets t
          JOIN rsi_target_versions v USING (source_id, scope, target_id)
          WHERE t.source_id = ? AND COALESCE(t.agent_id, 'default_agent') = ?
            AND t.scope = ? AND t.binding_id = ? AND v.binding_id = ? AND v.restore_ref = ?`,
        sourceId, agentId, scope, bindingId, bindingId, receipt.restore_ref,
      );
      // A third-party restore point can be absent from this replica catalog.
      // Keep the receipt and let discovery refresh it instead of guessing.
      if (kinds.length === 1) {
        this.markTargetRolledBack({
          sourceId, agentId, scope, bindingId, kind: kinds[0]!.kind as RsiTargetRow["kind"],
          restoreRef: receipt.restore_ref, appliedDigest: receipt.applied_version.digest,
          harnessGeneration: receipt.applied_version.generation, at,
        });
      }
      return true;
    });
  }

  upsertSource(row: RsiSourceRow): RsiSourceRow {
    this.run(
      `INSERT INTO rsi_sources
         (source_id, project_id, agent_id, harness_type, harness_version, access_level,
          connection_modes_json, capabilities_json, default_visibility_json, endpoint_url,
          control_token_enc, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         harness_type = excluded.harness_type, harness_version = excluded.harness_version,
         access_level = excluded.access_level,
         connection_modes_json = excluded.connection_modes_json,
         capabilities_json = excluded.capabilities_json,
         default_visibility_json = excluded.default_visibility_json,
         endpoint_url = excluded.endpoint_url,
         control_token_enc = excluded.control_token_enc,
         updated_at = excluded.updated_at
       WHERE rsi_sources.project_id = excluded.project_id`,
      row.sourceId,
      row.projectId,
      row.agentId,
      row.harnessType,
      row.harnessVersion,
      row.accessLevel,
      JSON.stringify(row.connectionModes),
      JSON.stringify(row.capabilities),
      JSON.stringify(row.defaultVisibility),
      row.endpointUrl,
      row.controlTokenEnc ?? null,
      row.createdAt,
      row.updatedAt,
    );
    return this.getSource(row.sourceId)!;
  }

  updateSourceConnection(sourceId: string, patch: UpdateSourceConnectionInput): boolean {
    return (
      this.run(
        `UPDATE rsi_sources
            SET harness_version = ?, access_level = ?, connection_modes_json = ?,
                capabilities_json = ?, default_visibility_json = ?, updated_at = ?
          WHERE source_id = ?`,
        patch.harnessVersion,
        patch.accessLevel,
        JSON.stringify(patch.connectionModes),
        JSON.stringify(patch.capabilities),
        JSON.stringify(patch.defaultVisibility),
        patch.updatedAt,
        sourceId,
      ) > 0
    );
  }

  getSource(sourceId: string): RsiSourceRow | null {
    const r = this.get("SELECT * FROM rsi_sources WHERE source_id = ?", sourceId);
    return r ? sourceOf(r) : null;
  }

  listSources(filter?: string | ListSourcesOptions): RsiSourceRow[] {
    const opts: ListSourcesOptions =
      typeof filter === "string" ? { projectId: filter } : (filter ?? {});
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts.agentId !== undefined) {
      clauses.push("agent_id = ?");
      args.push(opts.agentId);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    return this.all(
      `SELECT * FROM rsi_sources ${where} ORDER BY created_at, source_id`,
      ...args,
    ).map(sourceOf);
  }

  deleteSource(sourceId: string): DeleteSourceResult {
    return this.atomically((): DeleteSourceResult => {
      const pinned = this.get(
        "SELECT 1 AS ok FROM rsi_revision_pins WHERE source_id = ? LIMIT 1",
        sourceId,
      );
      if (pinned) return { ok: false, reason: "pinned" };
      return { ok: true, unreferencedBlobs: this.removeSources([sourceId]) };
    });
  }

  insertToken(row: RsiTokenInsert): void {
    this.run(
      `INSERT INTO rsi_tokens
         (token_id, source_id, project_id, agent_id, role, scopes_json, token_hash, prefix, name,
          created_by, created_at, expires_at, revoked_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.tokenId,
      row.sourceId,
      row.projectId,
      row.agentId ?? null,
      row.role,
      JSON.stringify(row.scopes),
      row.tokenHash,
      row.prefix,
      row.name,
      row.createdBy,
      row.createdAt,
      row.expiresAt,
      row.revokedAt,
      row.lastUsedAt,
    );
  }

  getToken(tokenId: string): RsiTokenRow | null {
    const r = this.get("SELECT * FROM rsi_tokens WHERE token_id = ?", tokenId);
    return r ? tokenOf(r) : null;
  }

  findTokenByHash(tokenHash: string): RsiTokenRow | null {
    const r = this.get("SELECT * FROM rsi_tokens WHERE token_hash = ?", tokenHash);
    return r ? tokenOf(r) : null;
  }

  listTokensBySource(sourceId: string): RsiTokenRow[] {
    return this.all(
      "SELECT * FROM rsi_tokens WHERE source_id = ? ORDER BY created_at, token_id",
      sourceId,
    ).map(tokenOf);
  }

  listConsoleTokens(projectId?: string): RsiTokenRow[] {
    const rows =
      projectId === undefined
        ? this.all("SELECT * FROM rsi_tokens WHERE role = 'console' ORDER BY created_at, token_id")
        : this.all(
            "SELECT * FROM rsi_tokens WHERE role = 'console' AND project_id = ? ORDER BY created_at, token_id",
            projectId,
          );
    return rows.map(tokenOf);
  }

  revokeToken(tokenId: string, at: string): boolean {
    return (
      this.run(
        "UPDATE rsi_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL",
        at,
        tokenId,
      ) > 0
    );
  }

  touchToken(tokenId: string, at: string): void {
    this.run("UPDATE rsi_tokens SET last_used_at = ? WHERE token_id = ?", at, tokenId);
  }

  getSession(sourceId: string, sessionId: string): RsiSessionRow | null {
    const r = this.get(
      "SELECT * FROM rsi_sessions WHERE source_id = ? AND session_id = ?",
      sourceId,
      sessionId,
    );
    return r ? sessionOf(r) : null;
  }

  listSessions(opts: ListSessionsOptions = {}): { items: RsiSessionRow[]; total: number } {
    const { from, where, args } = sessionFilter(opts);
    const rows = this.all(
      `SELECT s.* ${from} ${where}
       ORDER BY s.updated_at DESC, s.source_id, s.session_id LIMIT ? OFFSET ?`,
      ...args,
      opts.limit ?? DEFAULT_PAGE_SIZE,
      opts.offset ?? 0,
    );
    const total = this.get(`SELECT COUNT(*) AS n ${from} ${where}`, ...args);
    return { items: rows.map(sessionOf), total: Number(total?.n ?? 0) };
  }

  getRevision(sourceId: string, sessionId: string, revision: number): RsiRevisionRow | null {
    const r = this.get(
      "SELECT * FROM rsi_revisions WHERE source_id = ? AND session_id = ? AND revision = ?",
      sourceId,
      sessionId,
      revision,
    );
    return r ? revisionOf(r) : null;
  }

  listRevisions(sourceId: string, sessionId: string): RsiRevisionRow[] {
    return this.all(
      "SELECT * FROM rsi_revisions WHERE source_id = ? AND session_id = ? ORDER BY revision",
      sourceId,
      sessionId,
    ).map(revisionOf);
  }

  isBlobReferenced(blobSha256: string): boolean {
    return (
      this.get("SELECT 1 AS ok FROM rsi_revisions WHERE blob_sha256 = ? LIMIT 1", blobSha256) !==
      undefined
    );
  }

  commitRevision(input: CommitRevisionInput): RsiSessionRow {
    const { header, projectId, recordCount, at } = input;
    return this.atomically(() => {
      const stored = this.get(
        "SELECT stored_revision FROM rsi_sessions WHERE source_id = ? AND session_id = ?",
        header.source_id,
        header.session_id,
      );
      const storedRevision = stored ? Number(stored.stored_revision) : 0;
      if (header.revision <= storedRevision) {
        throw new RsiRevisionNotMonotonicError(
          header.source_id,
          header.session_id,
          header.revision,
          storedRevision,
        );
      }
      this.run(
        `INSERT INTO rsi_sessions
           (source_id, session_id, project_id, title, harness_type, harness_version, normalization,
            workspace, parent_session_id, forked_from_id, child_sessions_json, started_at,
            started_at_source, ended_at, status, stored_revision, sync_state, content_sha256,
            metadata_sha256, visibility_json, gaps_json, active_skills_json,
            skill_evidence_json, target_evidence_json, integrity_json, raw_path, record_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, session_id) DO UPDATE SET
           project_id = excluded.project_id, title = excluded.title,
           harness_type = excluded.harness_type,
           harness_version = excluded.harness_version, normalization = excluded.normalization,
           workspace = excluded.workspace, parent_session_id = excluded.parent_session_id,
           forked_from_id = excluded.forked_from_id,
           child_sessions_json = excluded.child_sessions_json,
           started_at = excluded.started_at, started_at_source = excluded.started_at_source,
           ended_at = excluded.ended_at, status = excluded.status,
           stored_revision = excluded.stored_revision, sync_state = excluded.sync_state,
           content_sha256 = excluded.content_sha256, metadata_sha256 = excluded.metadata_sha256,
           visibility_json = excluded.visibility_json, gaps_json = excluded.gaps_json,
           active_skills_json = excluded.active_skills_json,
           skill_evidence_json = excluded.skill_evidence_json,
           target_evidence_json = excluded.target_evidence_json,
           integrity_json = excluded.integrity_json, raw_path = excluded.raw_path,
           record_count = excluded.record_count, updated_at = excluded.updated_at`,
        header.source_id,
        header.session_id,
        projectId,
        header.title ?? null,
        header.harness_type,
        header.harness_version ?? null,
        header.normalization ?? null,
        header.workspace ?? null,
        header.parent_session_id ?? null,
        header.forked_from_id ?? null,
        toJson(header.child_sessions),
        header.started_at,
        header.started_at_source,
        header.ended_at ?? null,
        header.status,
        header.revision,
        input.syncState ?? "synced",
        header.content_sha256,
        header.metadata_sha256,
        JSON.stringify(header.visibility),
        toJson(header.gaps),
        toJson(header.active_skills),
        toJson(header.skill_evidence),
        toJson(header.target_evidence),
        toJson(header.integrity),
        toJson(header.raw_path),
        recordCount,
        at,
      );
      this.run(
        `INSERT INTO rsi_revisions
           (source_id, session_id, revision, content_sha256, metadata_sha256, header_json,
            blob_sha256, record_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        header.source_id,
        header.session_id,
        header.revision,
        header.content_sha256,
        header.metadata_sha256,
        JSON.stringify(header),
        header.content_sha256,
        recordCount,
        at,
      );
      return this.getSession(header.source_id, header.session_id)!;
    });
  }

  refreshSessionDisplayMetadata(input: RefreshSessionDisplayMetadataInput): RsiSessionRow | null {
    return this.atomically(() => {
      const current = this.getSession(input.sourceId, input.sessionId);
      if (current === null) return null;
      const nextTitle = input.title === undefined ? (current.title ?? null) : input.title;
      const nextActiveSkills =
        input.activeSkills === undefined ? current.activeSkills : input.activeSkills;
      const nextSkillEvidence =
        input.skillEvidence === undefined ? current.skillEvidence : input.skillEvidence;
      const nextUpdatedAt = input.updatedAt ?? current.updatedAt;
      this.run(
        `UPDATE rsi_sessions
            SET title = ?,
                active_skills_json = ?,
                skill_evidence_json = ?,
                updated_at = ?
          WHERE source_id = ? AND session_id = ?`,
        nextTitle,
        toJson(nextActiveSkills),
        toJson(nextSkillEvidence),
        nextUpdatedAt,
        input.sourceId,
        input.sessionId,
      );
      const revRow = this.get(
        `SELECT header_json FROM rsi_revisions
          WHERE source_id = ? AND session_id = ? AND revision = ?`,
        input.sourceId,
        input.sessionId,
        current.storedRevision,
      );
      if (revRow !== undefined) {
        const header = JSON.parse(revRow.header_json as string) as SnapshotHeader;
        if (nextTitle === null) delete header.title;
        else header.title = nextTitle;
        if (nextActiveSkills === null) delete header.active_skills;
        else header.active_skills = nextActiveSkills;
        if (nextSkillEvidence === null) delete header.skill_evidence;
        else header.skill_evidence = nextSkillEvidence;
        if (input.updatedAt !== undefined) header.updated_at = input.updatedAt;
        this.run(
          `UPDATE rsi_revisions
              SET header_json = ?
            WHERE source_id = ? AND session_id = ? AND revision = ?`,
          JSON.stringify(header),
          input.sourceId,
          input.sessionId,
          current.storedRevision,
        );
      }
      return this.getSession(input.sourceId, input.sessionId)!;
    });
  }

  purgeRevision(sourceId: string, sessionId: string, revision: number): PurgeRevisionResult {
    return this.atomically((): PurgeRevisionResult => {
      const target = this.getRevision(sourceId, sessionId, revision);
      if (!target) return { ok: false, reason: "not_found" };
      if (this.listPinsByRevision(sourceId, sessionId, revision).length > 0) {
        return { ok: false, reason: "pinned" };
      }
      if (this.getSession(sourceId, sessionId)?.storedRevision === revision) {
        return { ok: false, reason: "is_latest" };
      }
      this.run(
        "DELETE FROM rsi_revisions WHERE source_id = ? AND session_id = ? AND revision = ?",
        sourceId,
        sessionId,
        revision,
      );
      return {
        ok: true,
        blobSha256: target.blobSha256,
        blobStillReferenced: this.unreferencedBlobs([target.blobSha256]).length === 0,
      };
    });
  }

  purgeExpiredRevisions(olderThanIso: string, limit?: number): PurgeExpiredResult {
    return this.atomically(() => {
      const limitClause = limit === undefined ? "" : " LIMIT ?";
      const args: SQLInputValue[] =
        limit === undefined ? [olderThanIso] : [olderThanIso, Math.max(1, Math.floor(limit))];
      const expired = this.all(
        `SELECT r.source_id, r.session_id, r.revision, r.blob_sha256
           FROM rsi_revisions r
           JOIN rsi_sessions s ON s.source_id = r.source_id AND s.session_id = r.session_id
          WHERE r.created_at < ? AND r.revision <> s.stored_revision
            AND NOT EXISTS (
              SELECT 1 FROM rsi_revision_pins p
               WHERE p.source_id = r.source_id AND p.session_id = r.session_id
                 AND p.revision = r.revision)
          ORDER BY r.created_at ASC, r.source_id, r.session_id, r.revision${limitClause}`,
        ...args,
      );
      for (const r of expired) {
        this.run(
          "DELETE FROM rsi_revisions WHERE source_id = ? AND session_id = ? AND revision = ?",
          r.source_id as string,
          r.session_id as string,
          Number(r.revision),
        );
      }
      return {
        purgedCount: expired.length,
        unreferencedBlobs: this.unreferencedBlobs(expired.map((r) => r.blob_sha256 as string)),
      };
    });
  }

  pinRevision(pin: RsiRevisionPinRow): boolean {
    return (
      this.run(
        `INSERT INTO rsi_revision_pins
           (pin_id, source_id, session_id, revision, content_sha256, benchmark_id, created_at)
         SELECT ?, source_id, session_id, revision, content_sha256, ?, ? FROM rsi_revisions
          WHERE source_id = ? AND session_id = ? AND revision = ? AND content_sha256 = ?`,
        pin.pinId,
        pin.benchmarkId,
        pin.createdAt,
        pin.sourceId,
        pin.sessionId,
        pin.revision,
        pin.contentSha256,
      ) > 0
    );
  }

  unpinRevision(pinId: string): boolean {
    return this.run("DELETE FROM rsi_revision_pins WHERE pin_id = ?", pinId) > 0;
  }

  listPinsByRevision(sourceId: string, sessionId: string, revision: number): RsiRevisionPinRow[] {
    return this.all(
      `SELECT * FROM rsi_revision_pins WHERE source_id = ? AND session_id = ? AND revision = ?
       ORDER BY created_at, pin_id`,
      sourceId,
      sessionId,
      revision,
    ).map(pinOf);
  }

  listPinsByBenchmark(benchmarkId: string): RsiRevisionPinRow[] {
    return this.all(
      `SELECT * FROM rsi_revision_pins WHERE benchmark_id = ?
       ORDER BY source_id, session_id, revision, pin_id`,
      benchmarkId,
    ).map(pinOf);
  }

  insertAuditLog(row: RsiAuditLogRow): void {
    this.run(
      `INSERT INTO rsi_audit_log
         (audit_id, project_id, source_id, actor, token_id, action, proof_sha256,
          backup_id, result, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.auditId,
      row.projectId,
      row.sourceId,
      row.actor,
      row.tokenId,
      row.action,
      row.proofSha256,
      row.backupId,
      row.result,
      toJson(row.details),
      row.createdAt,
    );
  }

  listAuditLogs(opts: ListAuditLogsOptions = {}): { items: RsiAuditLogRow[]; total: number } {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts.sourceId !== undefined) {
      clauses.push("source_id = ?");
      args.push(opts.sourceId);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const rows = this.all(
      `SELECT * FROM rsi_audit_log ${where}
       ORDER BY created_at DESC, audit_id DESC LIMIT ? OFFSET ?`,
      ...args,
      opts.limit ?? DEFAULT_PAGE_SIZE,
      opts.offset ?? 0,
    );
    const total = this.get(`SELECT COUNT(*) AS n FROM rsi_audit_log ${where}`, ...args);
    return { items: rows.map(auditLogOf), total: Number(total?.n ?? 0) };
  }

  /** Check retention and write all seed pins with the experiment, even when GC runs in another process. */
  createExperimentWithPins(
    row: RsiExperimentRow, pins: Array<RsiRevisionPinRow & { metadataSha256: string }>,
  ): RsiExperimentRow | null {
    return this.atomically(() => {
      if (this.getExperiment(row.expId)) return null;
      for (const pin of pins) {
        const stored = this.getRevision(pin.sourceId, pin.sessionId, pin.revision);
        if (!stored || stored.contentSha256 !== pin.contentSha256 || stored.metadataSha256 !== pin.metadataSha256) return null;
      }
      for (const pin of pins) {
        if (!this.pinRevision(pin)) throw new Error("Failed to pin experiment evidence.");
      }
      return this.upsertExperiment(row);
    });
  }

  upsertExperiment(row: RsiExperimentRow): RsiExperimentRow {
    const targetKind = row.targetKind ?? "skill";
    const targetId = row.targetId ?? `skill:${row.skillName}`;
    const bindingId = row.bindingId ?? row.skillName;
    const scope = row.scope ?? "default";
    const operation = row.operation ?? "bind_artifact";
    this.run(
      `INSERT INTO rsi_experiments
         (exp_id, project_id, source_id, agent_id, benchmark_id, benchmark_content_sha256,
          skill_name, target_kind, target_id, binding_id, scope, operation,
          eval_environment, runs_per_case, runtime_json, gate_policy,
          split_locked, current_round, status, state_json, etag, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(exp_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         benchmark_id = excluded.benchmark_id,
         benchmark_content_sha256 = excluded.benchmark_content_sha256,
         skill_name = excluded.skill_name,
         target_kind = excluded.target_kind,
         target_id = excluded.target_id,
         binding_id = excluded.binding_id,
         scope = excluded.scope,
         operation = excluded.operation,
         eval_environment = excluded.eval_environment,
         runs_per_case = excluded.runs_per_case,
         runtime_json = excluded.runtime_json,
         gate_policy = excluded.gate_policy,
         split_locked = excluded.split_locked,
         current_round = excluded.current_round,
         status = excluded.status,
         state_json = excluded.state_json,
         etag = excluded.etag,
         updated_at = excluded.updated_at`,
      row.expId,
      row.projectId,
      row.sourceId,
      row.agentId,
      row.benchmarkId,
      row.benchmarkContentSha256,
      row.skillName,
      targetKind,
      targetId,
      bindingId,
      scope,
      operation,
      row.evalEnvironment,
      row.runsPerCase,
      JSON.stringify(row.runtime),
      row.gatePolicy,
      row.splitLocked ? 1 : 0,
      row.currentRound,
      row.status,
      JSON.stringify(row.state),
      row.etag,
      row.createdAt,
      row.updatedAt,
    );
    return this.getExperiment(row.expId)!;
  }

  getExperiment(expId: string): RsiExperimentRow | null {
    const r = this.get("SELECT * FROM rsi_experiments WHERE exp_id = ?", expId);
    return r ? experimentOf(r) : null;
  }

  // Resolve only the owner's plan reference, without loading experiment histories into memory.
  findHandoffBinding(handoffId: string, token: RsiTokenRow) {
    const r = this.get(
      `SELECT e.exp_id, CAST(h.key AS INTEGER) AS round, json_extract(h.value, '$.plan_id') AS plan_id
       FROM rsi_experiments e, json_each(e.state_json, '$.handoffs') h
       WHERE e.project_id = ? AND (? IS NULL OR e.agent_id = ?)
         AND json_extract(h.value, '$.owner') = ? AND json_extract(h.value, '$.handoff_id') = ?`,
      token.projectId, token.agentId ?? null, token.agentId ?? null, token.tokenId, handoffId,
    );
    return r ? { exp_id: r.exp_id as string, round: r.round as number, plan_id: r.plan_id as string, handoff_id: handoffId } : null;
  }

  // The console and the external executor can share a token. Keep test material
  // private across retries and resumed claims until every relevant plan freezes.
  lockedHoldoutIds(projectId: string, benchmarkId: string, owner: string): Set<string> {
    const rows = this.all(
      `SELECT DISTINCT c.value AS case_id FROM rsi_experiments e,
         json_each(e.state_json, '$.handoffs') h, json_each(e.state_json, '$.split.holdout') c
       WHERE e.project_id = ? AND e.benchmark_id = ? AND h.key = CAST(e.current_round AS TEXT)
         AND json_extract(h.value, '$.owner') = ?
         AND json_extract(h.value, '$.status') IN ('pending', 'authorized', 'claimed')
         AND json_type(h.value, '$.external') = 'object'
         AND json_extract(h.value, '$.external.final_side') IS NULL`,
      projectId, benchmarkId, owner,
    );
    return new Set(rows.map(row => row.case_id as string));
  }

  hasExperimentsForBenchmark(projectId: string, benchmarkId: string): boolean {
    return (
      this.get(
        "SELECT 1 AS hit FROM rsi_experiments WHERE project_id = ? AND benchmark_id = ? LIMIT 1",
        projectId,
        benchmarkId,
      ) !== undefined
    );
  }

  listExperiments(opts: ListExperimentsOptions = {}): Array<RsiExperimentRow & { activeRunId: string | null }> {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts.sourceId !== undefined) {
      clauses.push("source_id = ?");
      args.push(opts.sourceId);
    }
    if (opts.agentId !== undefined) {
      clauses.push("agent_id = ?");
      args.push(opts.agentId);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    return this.all(
      `SELECT e.*, (SELECT run_id FROM rsi_experiment_runs
          WHERE exp_id = e.exp_id AND status IN ('queued', 'running', 'paused') LIMIT 1) AS active_run_id
       FROM rsi_experiments e ${where} ORDER BY updated_at DESC, exp_id DESC`,
      ...args,
    ).map((r) => ({ ...experimentOf(r), activeRunId: r.active_run_id as string | null }));
  }

  /** Persist the scored evidence in the same transaction as its progress event. */
  checkpointProject(exp: RsiExperimentRow, run: RsiExperimentRunRow): void {
    this.atomically(() => {
      this.upsertExperiment({ ...exp, updatedAt: run.updatedAt, etag: "" });
      this.upsertExperimentRun(run);
    });
  }

  upsertExperimentRun(row: RsiExperimentRunRow): RsiExperimentRunRow {
    this.run(
      `INSERT INTO rsi_experiment_runs
         (run_id, exp_id, project_id, round, stage, status, events_json, result_json,
          error_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         status = excluded.status,
         events_json = excluded.events_json,
         result_json = excluded.result_json,
         error_json = excluded.error_json,
         updated_at = excluded.updated_at`,
      row.runId,
      row.expId,
      row.projectId,
      row.round,
      row.stage,
      row.status,
      JSON.stringify(row.events),
      toJson(row.result),
      toJson(row.error),
      row.createdAt,
      row.updatedAt,
    );
    return this.getExperimentRun(row.runId)!;
  }

  getExperimentRun(runId: string): RsiExperimentRunRow | null {
    const r = this.get("SELECT * FROM rsi_experiment_runs WHERE run_id = ?", runId);
    return r ? experimentRunOf(r) : null;
  }

  /** Polling needs the active run or one round's latest attempt, never its event payloads. */
  getRunSummary(expId: string, selector: "active" | number) {
    const active = selector === "active";
    const r = this.get(
      `SELECT run_id, round, stage, status, json_array_length(events_json) AS events_count
       FROM rsi_experiment_runs WHERE exp_id = ? AND ${active ? "status IN ('queued', 'running', 'paused')" : "round = ?"}
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      expId, ...(active ? [] : [selector]),
    );
    return r ? {
      run_id: r.run_id as string, round: r.round as number, stage: r.stage as string,
      status: r.status as string, events_count: r.events_count as number,
    } : null;
  }

  listExperimentRuns(expId: string): RsiExperimentRunRow[] {
    return this.all(
      "SELECT * FROM rsi_experiment_runs WHERE exp_id = ? ORDER BY created_at DESC, rowid DESC",
      expId,
    ).map(experimentRunOf);
  }

  listRoundRuns(expId: string, round: number): RsiExperimentRunRow[] {
    return this.all(
      "SELECT * FROM rsi_experiment_runs WHERE exp_id = ? AND round = ? ORDER BY created_at, rowid",
      expId,
      round,
    ).map(experimentRunOf);
  }

  hasPendingRuns(): boolean {
    return this.get("SELECT 1 FROM rsi_experiment_runs WHERE status IN ('queued','running') LIMIT 1") !== undefined;
  }

  // Keep the current handoff reachable both before and after the external executor claims it.
  hasActiveExternalHandoff(nowIso: string, claimCutoffIso: string): boolean {
    return this.get(
      `SELECT 1 FROM rsi_experiments
       WHERE status IN ('created', 'running') AND json_extract(state_json, '$.execution') = 'external'
         AND ((status = 'created'
           AND json_extract(state_json, '$.handoffs.' || current_round || '.status') IN ('pending', 'authorized')
           AND json_extract(state_json, '$.handoffs.' || current_round || '.expires_at') > ?)
         OR (status = 'running'
           AND json_extract(state_json, '$.handoffs.' || current_round || '.status') = 'claimed'
           AND json_extract(state_json, '$.handoffs.' || current_round || '.claimed_at') > ?))
       LIMIT 1`,
      nowIso, claimCutoffIso,
    ) !== undefined;
  }

  /** Legacy paused runs no longer have a resume endpoint. Close them on restart too. */
  listInterruptedExperimentRuns(): RsiExperimentRunRow[] {
    return this.all(
      `SELECT * FROM rsi_experiment_runs
        WHERE status IN ('queued', 'running', 'paused')
        ORDER BY created_at, run_id`,
    ).map(experimentRunOf);
  }

  getTarget(sourceId: string, scope: string, targetId: string): RsiTargetRow | null {
    const r = this.get(
      "SELECT * FROM rsi_targets WHERE source_id = ? AND scope = ? AND target_id = ?",
      sourceId,
      scope,
      targetId,
    );
    return r ? targetOf(r) : null;
  }

  listTargets(opts: ListTargetsOptions = {}): RsiTargetRow[] {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts.sourceId !== undefined) {
      clauses.push("source_id = ?");
      args.push(opts.sourceId);
    }
    if (opts.agentId !== undefined) {
      clauses.push("agent_id = ?");
      args.push(opts.agentId);
    }
    if (opts.scope !== undefined) {
      clauses.push("scope = ?");
      args.push(opts.scope);
    }
    if (opts.kind !== undefined) {
      clauses.push("kind = ?");
      args.push(opts.kind);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    return this.all(
      `SELECT * FROM rsi_targets ${where} ORDER BY source_id, scope, target_id`,
      ...args,
    ).map(targetOf);
  }

  listTargetVersions(sourceId: string, scope: string, targetId: string): RsiTargetVersionRow[] {
    return this.all(
      `SELECT * FROM rsi_target_versions
        WHERE source_id = ? AND scope = ? AND target_id = ?
        ORDER BY version_num ASC`,
      sourceId,
      scope,
      targetId,
    ).map(targetVersionOf);
  }

  getTargetVersion(
    sourceId: string,
    scope: string,
    targetId: string,
    versionRef: number | string,
  ): RsiTargetVersionRow | null {
    const parsed = parseVersionRef(versionRef);
    if (parsed === null) return null;
    let versionNum: number;
    if (typeof parsed === "number") {
      versionNum = parsed;
    } else {
      const target = this.getTarget(sourceId, scope, targetId);
      if (target === null) return null;
      if (parsed === "baseline") {
        versionNum = target.baselineVersionNum;
      } else if (parsed === "live") {
        if (target.liveVersionNum === null) return null;
        versionNum = target.liveVersionNum;
      } else {
        versionNum = target.latestRsiVersionNum;
      }
    }
    const r = this.get(
      `SELECT * FROM rsi_target_versions
        WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
      sourceId,
      scope,
      targetId,
      versionNum,
    );
    return r ? targetVersionOf(r) : null;
  }

  /**
   * Synchronizes a target's live state observed on the external Harness into L3's internal
   * target replica store. Creates `v0` (`origin: "harness_baseline"`) on first discovery,
   * enriches `v0` with full `asset` / `targetValue` when pulled, and records an external
   * drift version (`origin: "harness_external"`) if the Harness digest changed outside RSI.
   */
  syncTargetFromHarness(input: SyncTargetFromHarnessInput): {
    target: RsiTargetRow;
    liveVersion: RsiTargetVersionRow;
  } {
    const { sourceId, projectId, agentId, descriptor, at } = input;
    const scope = descriptor.scope || "default";
    const targetId = descriptor.target_id;
    const actualDigest = descriptor.current_version.digest;
    const actualGen = descriptor.current_version.generation;

    return this.atomically(() => {
      const existing = this.getTarget(sourceId, scope, targetId);
      if (existing === null) {
        this.run(
          `INSERT INTO rsi_targets
             (source_id, scope, target_id, project_id, agent_id, binding_id, kind, locator,
              operations_json, capabilities_json, baseline_version_num, live_version_num,
              latest_rsi_version_num, live_asset_digest, live_generation, live_sync_state,
              last_synced_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 'in_sync', ?, ?, ?)`,
          sourceId,
          scope,
          targetId,
          projectId,
          agentId,
          descriptor.binding_id,
          descriptor.kind,
          descriptor.locator,
          JSON.stringify(descriptor.operations),
          JSON.stringify(descriptor.capabilities),
          actualDigest,
          actualGen,
          at,
          at,
          at,
        );
        this.run(
          `INSERT INTO rsi_target_versions
             (source_id, scope, target_id, version_num, version_tag, parent_version_num,
              origin, status, binding_id, asset_digest, asset_json, target_value_json,
              change_json, rationale, exp_id, round, baseline_score, candidate_score,
              delta_score, proof_sha256, restore_ref, harness_generation, created_at, deployed_at)
           VALUES (?, ?, ?, 0, 'v0', NULL, 'harness_baseline', 'deployed', ?, ?, ?, ?, NULL, NULL,
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          sourceId,
          scope,
          targetId,
          descriptor.binding_id,
          actualDigest,
          toJson(input.asset ?? null),
          toJson(input.targetValue),
          actualGen,
          at,
          at,
        );
        return {
          target: this.getTarget(sourceId, scope, targetId)!,
          liveVersion: this.getTargetVersion(sourceId, scope, targetId, 0)!,
        };
      }

      const versions = this.listTargetVersions(sourceId, scope, targetId);
      const currentLive =
        existing.liveVersionNum !== null
          ? versions.find((v) => v.versionNum === existing.liveVersionNum)
          : undefined;
      const matched =
        currentLive !== undefined && currentLive.assetDigest === actualDigest
          ? currentLive
          : [...versions].reverse().find((v) => v.assetDigest === actualDigest);

      let liveVersionNum: number;
      let syncState: RsiTargetLiveSyncState;
      let versionMutated = false;

      if (matched !== undefined) {
        liveVersionNum = matched.versionNum;
        const prevAssetJson = matched.asset !== null ? JSON.stringify(matched.asset) : null;
        const prevValJson =
          matched.targetValue !== null && matched.targetValue !== undefined
            ? JSON.stringify(matched.targetValue)
            : null;
        const nextAssetJson =
          input.asset !== undefined && input.asset !== null
            ? JSON.stringify(input.asset)
            : prevAssetJson;
        const nextValJson =
          input.targetValue !== undefined ? toJson(input.targetValue) : prevValJson;
        if (
          nextAssetJson !== prevAssetJson ||
          nextValJson !== prevValJson ||
          matched.harnessGeneration !== actualGen
        ) {
          this.run(
            `UPDATE rsi_target_versions
                SET asset_json = ?, target_value_json = ?, harness_generation = ?
              WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
            nextAssetJson,
            nextValJson,
            actualGen,
            sourceId,
            scope,
            targetId,
            liveVersionNum,
          );
          if (nextAssetJson !== prevAssetJson || nextValJson !== prevValJson) {
            versionMutated = true;
          }
        }
        const hasNewerRsi = versions.some(
          (v) =>
            v.versionNum > liveVersionNum &&
            v.origin === "rsi_experiment" &&
            (v.status === "candidate" || v.status === "verified"),
        );
        syncState =
          matched.origin === "harness_external" && !hasNewerRsi
            ? "external_drift"
            : hasNewerRsi
              ? "rsi_ahead"
              : "in_sync";
      } else if (
        versions.length === 1 &&
        versions[0]!.versionNum === 0 &&
        versions[0]!.assetDigest === "absent"
      ) {
        // v0 was created as an absent placeholder before the file existed on disk; hydrate v0.
        liveVersionNum = 0;
        syncState = "in_sync";
        versionMutated = true;
        this.run(
          `UPDATE rsi_target_versions
              SET asset_digest = ?, asset_json = ?, target_value_json = ?,
                  harness_generation = ?, deployed_at = ?
            WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = 0`,
          actualDigest,
          toJson(input.asset ?? null),
          toJson(input.targetValue),
          actualGen,
          at,
          sourceId,
          scope,
          targetId,
        );
      } else {
        // External modification on the Harness outside RSI -> snapshot as harness_external version.
        const maxNum = versions.reduce((acc, v) => Math.max(acc, v.versionNum), 0);
        liveVersionNum = maxNum + 1;
        const versionTag = `v${liveVersionNum}`;
        versionMutated = true;
        this.run(
          `UPDATE rsi_target_versions
              SET status = CASE WHEN version_num = 0 THEN 'baseline' ELSE 'superseded' END
            WHERE source_id = ? AND scope = ? AND target_id = ? AND status = 'deployed'`,
          sourceId,
          scope,
          targetId,
        );
        this.run(
          `INSERT INTO rsi_target_versions
             (source_id, scope, target_id, version_num, version_tag, parent_version_num,
              origin, status, binding_id, asset_digest, asset_json, target_value_json,
              change_json, rationale, exp_id, round, baseline_score, candidate_score,
              delta_score, proof_sha256, restore_ref, harness_generation, created_at, deployed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'harness_external', 'deployed', ?, ?, ?, ?, NULL, NULL,
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          sourceId,
          scope,
          targetId,
          liveVersionNum,
          versionTag,
          existing.liveVersionNum ?? 0,
          descriptor.binding_id,
          actualDigest,
          toJson(input.asset ?? null),
          toJson(input.targetValue),
          actualGen,
          at,
          at,
        );
        syncState = "external_drift";
      }

      const targetChanged =
        versionMutated ||
        existing.agentId !== agentId ||
        existing.bindingId !== descriptor.binding_id ||
        existing.kind !== descriptor.kind ||
        existing.locator !== descriptor.locator ||
        JSON.stringify(existing.operations) !== JSON.stringify(descriptor.operations) ||
        JSON.stringify(existing.capabilities) !== JSON.stringify(descriptor.capabilities) ||
        existing.liveVersionNum !== liveVersionNum ||
        existing.liveAssetDigest !== actualDigest ||
        existing.liveGeneration !== actualGen ||
        existing.liveSyncState !== syncState;

      this.run(
        `UPDATE rsi_targets
            SET agent_id = ?, binding_id = ?, kind = ?, locator = ?,
                operations_json = ?, capabilities_json = ?,
                live_version_num = ?, live_asset_digest = ?, live_generation = ?,
                live_sync_state = ?, last_synced_at = ?, updated_at = ?
          WHERE source_id = ? AND scope = ? AND target_id = ?`,
        agentId,
        descriptor.binding_id,
        descriptor.kind,
        descriptor.locator,
        JSON.stringify(descriptor.operations),
        JSON.stringify(descriptor.capabilities),
        liveVersionNum,
        actualDigest,
        actualGen,
        syncState,
        at,
        targetChanged ? at : existing.updatedAt,
        sourceId,
        scope,
        targetId,
      );

      return {
        target: this.getTarget(sourceId, scope, targetId)!,
        liveVersion: this.getTargetVersion(sourceId, scope, targetId, liveVersionNum)!,
      };
    });
  }

  /**
   * Records or updates an offline RSI candidate version (`v1`, `v2`, ...) produced in Stage 3
   * (`propose`), ensuring `v0` baseline exists first and keeping `live_version_num` untouched
   * on the external Harness version (`live_sync_state = "rsi_ahead"`).
   */
  recordExperimentCandidateVersion(input: RecordExperimentCandidateInput): {
    target: RsiTargetRow;
    baseVersion: RsiTargetVersionRow;
    candidateVersion: RsiTargetVersionRow;
  } {
    const {
      sourceId,
      projectId,
      agentId,
      scope,
      targetId,
      bindingId,
      kind,
      locator,
      operations,
      capabilities,
      baseDigest,
      baseGeneration,
      baseAsset,
      baseValue,
      candidateAsset,
      candidateValue,
      change,
      rationale,
      expId,
      round,
      at,
    } = input;

    return this.atomically(() => {
      // 1. Ensure target + v0 baseline exist.
      const synced = this.syncTargetFromHarness({
        sourceId,
        projectId,
        agentId,
        descriptor: {
          target_id: targetId,
          kind,
          scope,
          binding_id: bindingId,
          locator,
          contract_version: "1",
          operations,
          capabilities,
          current_version: {
            binding_id: bindingId,
            digest: baseDigest,
            generation: baseGeneration,
          },
        },
        asset: baseAsset,
        targetValue: baseValue,
        at,
      });

      const versions = this.listTargetVersions(sourceId, scope, targetId);
      const existingForRound = versions.find(
        (v) => v.expId === expId && v.round === round && v.origin === "rsi_experiment",
      );

      let candidateVersionNum: number;
      if (existingForRound !== undefined) {
        candidateVersionNum = existingForRound.versionNum;
        this.run(
          `UPDATE rsi_target_versions
              SET asset_digest = ?, asset_json = ?, target_value_json = ?,
                  change_json = ?, rationale = ?, baseline_score = ?, candidate_score = ?,
                  delta_score = NULL, proof_sha256 = NULL, status = 'candidate'
            WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
          candidateAsset.digest,
          JSON.stringify(candidateAsset),
          JSON.stringify(candidateValue),
          JSON.stringify(change),
          rationale,
          input.baselineScore ?? null,
          input.candidateScore ?? null,
          sourceId,
          scope,
          targetId,
          candidateVersionNum,
        );
      } else {
        const maxNum = versions.reduce((acc, v) => Math.max(acc, v.versionNum), 0);
        candidateVersionNum = maxNum + 1;
        const versionTag = `v${candidateVersionNum}`;
        this.run(
          `INSERT INTO rsi_target_versions
             (source_id, scope, target_id, version_num, version_tag, parent_version_num,
              origin, status, binding_id, asset_digest, asset_json, target_value_json,
              change_json, rationale, exp_id, round, baseline_score, candidate_score,
              delta_score, proof_sha256, restore_ref, harness_generation, created_at, deployed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'rsi_experiment', 'candidate', ?, ?, ?, ?, ?, ?, ?, ?,
                   ?, ?, NULL, NULL, NULL, NULL, ?, NULL)`,
          sourceId,
          scope,
          targetId,
          candidateVersionNum,
          versionTag,
          synced.liveVersion.versionNum,
          bindingId,
          candidateAsset.digest,
          JSON.stringify(candidateAsset),
          JSON.stringify(candidateValue),
          JSON.stringify(change),
          rationale,
          expId,
          round,
          input.baselineScore ?? null,
          input.candidateScore ?? null,
          at,
        );
      }

      const nextLatestRsi = Math.max(synced.target.latestRsiVersionNum, candidateVersionNum);
      this.run(
        `UPDATE rsi_targets
            SET latest_rsi_version_num = ?, live_sync_state = 'rsi_ahead', updated_at = ?
          WHERE source_id = ? AND scope = ? AND target_id = ?`,
        nextLatestRsi,
        at,
        sourceId,
        scope,
        targetId,
      );

      return {
        target: this.getTarget(sourceId, scope, targetId)!,
        baseVersion: synced.liveVersion,
        candidateVersion: this.getTargetVersion(sourceId, scope, targetId, candidateVersionNum)!,
      };
    });
  }

  updateTargetVersionVerification(
    input: UpdateTargetVersionVerificationInput,
  ): RsiTargetVersionRow | null {
    const { sourceId, scope, targetId, expId, round, approved, at } = input;
    return this.atomically(() => {
      const target = this.getTarget(sourceId, scope, targetId);
      if (target === null) return null;
      const versions = this.listTargetVersions(sourceId, scope, targetId);
      const found = versions.find(
        (v) => v.expId === expId && v.round === round && v.origin === "rsi_experiment",
      );
      if (found === undefined) return null;
      const nextStatus: RsiTargetVersionStatus =
        found.status === "deployed" ? "deployed" : approved ? "verified" : "rejected";
      this.run(
        `UPDATE rsi_target_versions
            SET status = ?, baseline_score = ?, candidate_score = ?,
                delta_score = ?, proof_sha256 = ?
          WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
        nextStatus,
        input.baselineScore,
        input.candidateScore,
        input.deltaScore,
        input.proofSha256,
        sourceId,
        scope,
        targetId,
        found.versionNum,
      );

      const refreshed = this.listTargetVersions(sourceId, scope, targetId);
      const liveNum = target.liveVersionNum ?? 0;
      const hasPendingOrVerified = refreshed.some(
        (v) =>
          v.versionNum > liveNum &&
          v.origin === "rsi_experiment" &&
          (v.status === "candidate" || v.status === "verified"),
      );
      const nextSyncState: RsiTargetLiveSyncState = hasPendingOrVerified
        ? "rsi_ahead"
        : target.liveSyncState === "external_drift"
          ? "external_drift"
          : "in_sync";
      this.run(
        `UPDATE rsi_targets SET live_sync_state = ?, updated_at = ?
          WHERE source_id = ? AND scope = ? AND target_id = ?`,
        nextSyncState,
        at,
        sourceId,
        scope,
        targetId,
      );
      return this.getTargetVersion(sourceId, scope, targetId, found.versionNum);
    });
  }

  markTargetVersionDeployed(input: MarkTargetVersionDeployedInput): RsiTargetVersionRow | null {
    const { sourceId, scope, targetId, at } = input;
    return this.atomically(() => {
      const target = this.getTarget(sourceId, scope, targetId);
      if (target === null) return null;
      const versions = this.listTargetVersions(sourceId, scope, targetId);
      const matched =
        (input.expId !== undefined && input.round !== undefined
          ? versions.find((v) => v.expId === input.expId && v.round === input.round)
          : undefined) ??
        [...versions].reverse().find((v) => v.assetDigest === input.candidateDigest);
      if (matched === undefined) return null;

      this.run(
        `UPDATE rsi_target_versions
            SET status = CASE WHEN version_num = 0 THEN 'baseline' ELSE 'superseded' END
          WHERE source_id = ? AND scope = ? AND target_id = ? AND status = 'deployed' AND version_num <> ?`,
        sourceId,
        scope,
        targetId,
        matched.versionNum,
      );
      this.run(
        `UPDATE rsi_target_versions
            SET status = 'deployed', restore_ref = ?, harness_generation = ?,
                proof_sha256 = COALESCE(?, proof_sha256), deployed_at = ?
          WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
        input.restoreRef,
        input.harnessGeneration,
        input.proofSha256,
        at,
        sourceId,
        scope,
        targetId,
        matched.versionNum,
      );

      const refreshed = this.listTargetVersions(sourceId, scope, targetId);
      const hasNewerRsi = refreshed.some(
        (v) =>
          v.versionNum > matched.versionNum &&
          v.origin === "rsi_experiment" &&
          (v.status === "candidate" || v.status === "verified"),
      );
      const nextSyncState: RsiTargetLiveSyncState = hasNewerRsi ? "rsi_ahead" : "in_sync";
      this.run(
        `UPDATE rsi_targets
            SET live_version_num = ?, live_asset_digest = ?, live_generation = ?,
                live_sync_state = ?, last_synced_at = ?, updated_at = ?
          WHERE source_id = ? AND scope = ? AND target_id = ?`,
        matched.versionNum,
        input.appliedDigest,
        input.harnessGeneration,
        nextSyncState,
        at,
        at,
        sourceId,
        scope,
        targetId,
      );
      return this.getTargetVersion(sourceId, scope, targetId, matched.versionNum);
    });
  }

  /** A restore belongs to one deployment, not every round sharing the binding. */
  hasTargetRollback(row: RsiExperimentRow, round: number, restoreRef: string): boolean {
    return !!this.get(
      `SELECT 1 FROM rsi_target_versions
        WHERE source_id = ? AND scope = ? AND target_id = ? AND binding_id = ?
          AND exp_id = ? AND round = ? AND restore_ref = ? AND status = 'rolled_back'`,
      row.sourceId, row.scope ?? "default", row.targetId ?? `skill:${row.skillName}`,
      row.bindingId ?? row.skillName, row.expId, round, restoreRef,
    );
  }

  markTargetRolledBack(input: MarkTargetRolledBackInput): RsiTargetRow[] {
    const { sourceId, scope, bindingId, restoreRef, appliedDigest, harnessGeneration, at } = input;
    return this.atomically(() => {
      const targets = this.all(
        `SELECT * FROM rsi_targets WHERE source_id = ? AND scope = ? AND binding_id = ?
          AND kind = ? AND COALESCE(agent_id, 'default_agent') = ?`,
        sourceId, scope, bindingId, input.kind, input.agentId,
      ).map(targetOf);
      // Every section shares the binding. One newer observation fences the entire rollback.
      if (targets.some((target) => target.liveGeneration > harnessGeneration)) return [];
      const updatedTargets: RsiTargetRow[] = [];

      for (const target of targets) {
        const versions = this.listTargetVersions(sourceId, scope, target.targetId);
        for (const v of versions) {
          if (v.restoreRef === restoreRef || v.versionNum === target.liveVersionNum) {
            if (v.versionNum > 0) {
              this.run(
                `UPDATE rsi_target_versions SET status = 'rolled_back'
                  WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
                sourceId,
                scope,
                target.targetId,
                v.versionNum,
              );
            }
          }
        }
        // A section discovered after the backup may have no copy of the restored bytes.
        const restored = versions.find((v) => v.assetDigest === appliedDigest);
        const liveVersionNum = restored?.versionNum ?? null;
        if (restored !== undefined) {
          this.run(
            `UPDATE rsi_target_versions
                SET status = 'deployed', harness_generation = ?, deployed_at = ?
              WHERE source_id = ? AND scope = ? AND target_id = ? AND version_num = ?`,
            harnessGeneration,
            at,
            sourceId,
            scope,
            target.targetId,
            liveVersionNum,
          );
        }
        const nextSyncState: RsiTargetLiveSyncState =
          liveVersionNum === null ? "external_drift" :
            target.latestRsiVersionNum > liveVersionNum ? "rsi_ahead" : "in_sync";
        this.run(
          `UPDATE rsi_targets
              SET live_version_num = ?, live_asset_digest = ?, live_generation = ?,
                  live_sync_state = ?, last_synced_at = ?, updated_at = ?
            WHERE source_id = ? AND scope = ? AND target_id = ?`,
          liveVersionNum,
          appliedDigest,
          harnessGeneration,
          nextSyncState,
          at,
          at,
          sourceId,
          scope,
          target.targetId,
        );
        updatedTargets.push(this.getTarget(sourceId, scope, target.targetId)!);
      }
      return updatedTargets;
    });
  }

  /** Drops every source and project-scoped console token of the project, naming unused blobs. */
  deleteByProject(projectId: string): string[] {
    return this.atomically(() => {
      const ids = this.all("SELECT source_id FROM rsi_sources WHERE project_id = ?", projectId).map(
        (r) => r.source_id as string,
      );
      this.run("DELETE FROM rsi_experiments WHERE project_id = ?", projectId);
      this.run("DELETE FROM rsi_tokens WHERE project_id = ?", projectId);
      return this.removeSources(ids);
    });
  }

  private removeSources(sourceIds: string[]): string[] {
    const blobs: string[] = [];
    for (const id of sourceIds) {
      const named = this.all(
        "SELECT DISTINCT blob_sha256 FROM rsi_revisions WHERE source_id = ?",
        id,
      );
      blobs.push(...named.map((r) => r.blob_sha256 as string));
      this.run("DELETE FROM rsi_revision_pins WHERE source_id = ?", id);
      this.run("DELETE FROM rsi_sources WHERE source_id = ?", id);
    }
    return this.unreferencedBlobs(blobs);
  }

  private unreferencedBlobs(blobs: readonly string[]): string[] {
    return [...new Set(blobs)].filter((blob) => !this.isBlobReferenced(blob));
  }

  private atomically<T>(work: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this.txDepth = 1;
      try {
        const result = work();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // RAISE(ABORT) may already have ended the transaction.
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }
    const sp = `sp_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this.txDepth += 1;
    try {
      const result = work();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore savepoint cleanup error so original error surfaces.
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  private get(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }

  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...args) as unknown as Row[];
  }

  private run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }
}

function sessionFilter(opts: ListSessionsOptions): {
  from: string;
  where: string;
  args: SQLInputValue[];
} {
  const from =
    opts.agentId !== undefined
      ? "FROM rsi_sessions s JOIN rsi_sources src ON src.source_id = s.source_id"
      : "FROM rsi_sessions s";
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (opts.projectId !== undefined) {
    clauses.push("s.project_id = ?");
    args.push(opts.projectId);
  }
  if (opts.sourceId !== undefined) {
    clauses.push("s.source_id = ?");
    args.push(opts.sourceId);
  }
  if (opts.agentId !== undefined) {
    clauses.push("src.agent_id = ?");
    args.push(opts.agentId);
  }
  return { from, where: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, args };
}
