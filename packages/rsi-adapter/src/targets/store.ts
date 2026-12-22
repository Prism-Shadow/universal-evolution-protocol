/**
 * SQLite store for `targets/1`:
 * - `target_asset_versions`: one monotonic generation per physical asset, shared by all aliases.
 *   Absent bindings keep their row with `last_digest = "absent"` so `generation` never resets to 1.
 * - `target_write_receipts`: idempotent `push` / `rollback` receipts with crash-recovery `status`
 *   (`pending` | `completed` | `aborted`), `intent_json`, and backfilled `usage_evidence_json`.
 * - `target_consumed_grants`: single-use tracking for `PublishGrant` (`grant_id`).
 */
import type { DatabaseSync } from "node:sqlite";
import {
  RsiError,
  sortTargetEvidence,
  type BindingVersion,
  type TargetEvidenceEntry,
  type TargetKind,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";

export interface TargetBindingRow {
  sourceId: string;
  agentId: string;
  scope: string;
  bindingId: string;
  kind: TargetKind;
  lastDigest: string;
  generation: number;
  updatedAt: string;
}

export type TargetReceiptStatus = "pending" | "completed" | "aborted";

export interface TargetWriteReceiptRow {
  assetId: string | null;
  completedAt: string | null;
  dryRun: boolean;
  grantId: string | null;
  payloadVersion: number;
  sourceId: string;
  agentId: string;
  scope: string;
  requestId: string;
  action: "push" | "rollback";
  status: TargetReceiptStatus;
  payloadSha256: string;
  bindingId: string;
  previousVersion: BindingVersion;
  appliedVersion: BindingVersion;
  restoreRef: string;
  intentJson: string | null;
  usageEvidence: TargetEvidenceEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface TargetConsumedGrantRow {
  sourceId: string;
  grantId: string;
  requestId: string;
  consumedAt: string;
}

/** Produced by the host loader and action recorder for a new production task. */
export interface ProductionTargetUse {
  origin: "production";
  sourceId: string;
  agentId: string;
  scope: string;
  assetId: string;
  taskId: string;
  taskStartedAt: string;
  targetId: string;
  binding: BindingVersion;
  callId: string;
  recordIndex: number;
}

export interface TargetStore {
  reconcileBinding(input: {
    sourceId: string;
    agentId: string;
    scope: string;
    bindingId: string;
    kind: TargetKind;
    assetId: string;
    actualDigest: string;
    advance?: boolean;
    nowIso: string;
  }): BindingVersion;
  getBinding(
    sourceId: string,
    agentId: string,
    scope: string,
    bindingId: string,
  ): TargetBindingRow | null;
  listBindings(sourceId: string, agentId?: string, scope?: string): TargetBindingRow[];
  getReceipt(
    sourceId: string,
    agentId: string,
    scope: string,
    requestId: string,
  ): TargetWriteReceiptRow | null;
  listPendingReceipts(filter: { sourceId: string; agentId?: string }): TargetWriteReceiptRow[];
  receiptForRestore(sourceId: string, restoreRef: string): TargetWriteReceiptRow | null;
  assertAvailable(assetId: string, bindingId: string): void;
  bindLegacyReceipt(row: TargetWriteReceiptRow, assetId: string, kind: TargetKind): TargetWriteReceiptRow;
  beginWriteReceipt(input: Omit<TargetWriteReceiptRow, "status" | "payloadVersion" | "completedAt" | "assetId"> & {
    assetId: string;
  }): void;
  commitWriteReceipt(input: {
    sourceId: string;
    agentId: string;
    scope: string;
    requestId: string;
    bindingKind: TargetKind;
    appliedVersion: BindingVersion;
    grantId?: string;
    updatedAt: string;
  }): void;
  abortWriteReceipt(
    sourceId: string,
    agentId: string,
    scope: string,
    requestId: string,
    updatedAt: string,
  ): void;
  /** Host-only hook, never exposed to eval jobs, session uploads or HTTP clients. */
  appendUsageEvidence(event: ProductionTargetUse, observedAt: string): number;
  getConsumedGrant(sourceId: string, grantId: string): TargetConsumedGrantRow | null;
}

type Row = Record<string, unknown>;

function toBindingRow(r: Row): TargetBindingRow {
  return {
    sourceId: String(r.source_id),
    agentId: String(r.agent_id),
    scope: String(r.scope),
    bindingId: String(r.binding_id),
    kind: String(r.kind) as TargetKind,
    lastDigest: String(r.last_digest),
    generation: Number(r.generation),
    updatedAt: String(r.updated_at),
  };
}

function toReceiptRow(r: Row): TargetWriteReceiptRow {
  return {
    sourceId: String(r.source_id),
    agentId: String(r.agent_id),
    scope: String(r.scope),
    requestId: String(r.request_id),
    assetId: r.asset_id === null ? null : String(r.asset_id),
    completedAt: r.completed_at === null ? null : String(r.completed_at),
    grantId: r.grant_id === null ? null : String(r.grant_id),
    dryRun: Number(r.dry_run) === 1,
    payloadVersion: Number(r.payload_version),
    action: String(r.action) as "push" | "rollback",
    status: String(r.status) as TargetReceiptStatus,
    payloadSha256: String(r.payload_sha256),
    bindingId: String(r.binding_id),
    previousVersion: JSON.parse(String(r.previous_version_json)) as BindingVersion,
    appliedVersion: JSON.parse(String(r.applied_version_json)) as BindingVersion,
    restoreRef: String(r.restore_ref),
    intentJson: r.intent_json === null ? null : String(r.intent_json),
    usageEvidence: JSON.parse(String(r.usage_evidence_json)) as TargetEvidenceEntry[],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function toWireWriteReceipt(row: TargetWriteReceiptRow): WriteReceipt {
  return {
    request_id: row.requestId,
    binding_id: row.bindingId,
    previous_version: row.previousVersion,
    applied_version: row.appliedVersion,
    restore_ref: row.restoreRef,
    // Pre-migration receipts could contain historical evaluations. Keep the
    // original JSON for audit, but never present it as observed production use.
    usage_evidence: row.payloadVersion >= 2 && !row.dryRun ? row.usageEvidence : [],
  };
}

export function createTargetStore(
  db: DatabaseSync,
  transaction: <T>(work: () => T) => T,
): TargetStore {
  const bindingRows = `SELECT a.*, v.generation, v.last_digest, v.updated_at
    FROM target_asset_aliases a JOIN target_asset_versions v USING(asset_id)`;
  function assertAvailable(assetId: string, bindingId: string): void {
    const pending = db.prepare(
      `SELECT 1 FROM target_write_receipts WHERE status = 'pending' AND
        (asset_id = ? OR (asset_id IS NULL AND binding_id = ?))`,
    ).get(assetId, bindingId);
    if (pending !== undefined) {
      throw new RsiError("source_unavailable", "A pending target write needs reconciliation.", {
        phase: "push", retryable: true,
      });
    }
  }
  return {
    assertAvailable,
    reconcileBinding(input) {
      return transaction(() => {
        const { sourceId, agentId, scope, bindingId, kind, assetId, actualDigest, nowIso } = input;
        assertAvailable(assetId, bindingId);
        const alias = db.prepare(
          `SELECT asset_id FROM target_asset_aliases
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND kind = ? AND binding_id = ?`,
        ).get(sourceId, agentId, scope, kind, bindingId);
        if (alias !== undefined && alias.asset_id !== assetId) {
          throw new RsiError("binding_conflict", "This binding now resolves to a different asset.", {
            phase: "skills", details: { binding_id: bindingId },
          });
        }
        const current = db.prepare(
          "SELECT last_digest, generation FROM target_asset_versions WHERE asset_id = ?",
        ).get(assetId);
        let generation: number;
        if (current === undefined) {
          // Legacy rows had no canonical path. Fence conflicting histories within this
          // scope above their high-water mark, even if the first alias has a lower generation.
          const history = db.prepare(
            `SELECT source_id, agent_id, scope, kind, generation, last_digest FROM target_bindings
              WHERE binding_id = ? AND scope = ?`,
          ).all(bindingId, scope);
          const high = history.reduce((max, row) => Math.max(max, Number(row.generation)), 0);
          const unique = history.length === 1 && history[0]!.kind === kind &&
            history[0]!.source_id === sourceId && history[0]!.agent_id === agentId &&
            history[0]!.scope === scope && history[0]!.last_digest === actualDigest;
          generation = unique && !input.advance ? high : high + 1;
          db.prepare("INSERT INTO target_asset_versions VALUES (?, ?, ?, ?, ?)")
            .run(assetId, kind, actualDigest, generation, nowIso);
        } else {
          generation = Number(current.generation);
          const oldAlias = alias === undefined ? db.prepare(
            `SELECT generation FROM target_bindings WHERE source_id = ? AND agent_id = ?
               AND scope = ? AND binding_id = ?`,
          ).get(sourceId, agentId, scope, bindingId) : undefined;
          if (input.advance || current.last_digest !== actualDigest ||
            (oldAlias !== undefined && Number(oldAlias.generation) >= generation)) {
            generation = Math.max(generation, Number(oldAlias?.generation ?? 0)) + 1;
            db.prepare(
              `UPDATE target_asset_versions SET last_digest = ?, generation = ?, updated_at = ?
                WHERE asset_id = ?`,
            ).run(actualDigest, generation, nowIso, assetId);
          }
        }
        if (alias === undefined) {
          db.prepare("INSERT INTO target_asset_aliases VALUES (?, ?, ?, ?, ?, ?)")
            .run(sourceId, agentId, scope, kind, bindingId, assetId);
        }
        return { binding_id: bindingId, digest: actualDigest, generation };
      });
    },

    getBinding(sourceId, agentId, scope, bindingId) {
      const rows = db.prepare(
        `${bindingRows} WHERE source_id = ? AND agent_id = ? AND scope = ? AND binding_id = ?`,
      ).all(sourceId, agentId, scope, bindingId);
      return rows.length === 1 ? toBindingRow(rows[0]!) : null;
    },

    listBindings(sourceId, agentId, scope) {
      const clauses = ["source_id = ?"];
      const params = [sourceId];
      if (agentId !== undefined) {
        clauses.push("agent_id = ?");
        params.push(agentId);
      }
      if (scope !== undefined) {
        clauses.push("scope = ?");
        params.push(scope);
      }
      return db.prepare(
        `${bindingRows} WHERE ${clauses.join(" AND ")} ORDER BY scope, binding_id, a.kind`,
      ).all(...params).map(toBindingRow);
    },

    receiptForRestore(sourceId, restoreRef) {
      const rows = db.prepare(
        `SELECT * FROM target_write_receipts WHERE source_id = ? AND restore_ref = ?
          AND status = 'completed' AND action = 'push' AND dry_run = 0`,
      ).all(sourceId, restoreRef);
      return rows.length === 1 ? toReceiptRow(rows[0]!) : null;
    },

    getReceipt(sourceId, agentId, scope, requestId) {
      const row = db
        .prepare(
          `SELECT * FROM target_write_receipts
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        )
        .get(sourceId, agentId, scope, requestId) as Row | undefined;
      return row === undefined ? null : toReceiptRow(row);
    },

    listPendingReceipts(filter) {
      const rows =
        filter.agentId === undefined
          ? (db
              .prepare(
                `SELECT * FROM target_write_receipts
                  WHERE status = 'pending' AND source_id = ?
                  ORDER BY created_at ASC`,
              )
              .all(filter.sourceId) as Row[])
          : (db
              .prepare(
                `SELECT * FROM target_write_receipts
                  WHERE status = 'pending' AND source_id = ? AND agent_id = ?
                  ORDER BY created_at ASC`,
              )
              .all(filter.sourceId, filter.agentId) as Row[]);
      return rows.map(toReceiptRow);
    },

    bindLegacyReceipt(row, assetId, kind) {
      return transaction(() => {
        const { sourceId, agentId, scope, requestId, bindingId, previousVersion } = row;
        const intent = JSON.parse(row.intentJson!) as { grantId?: string };
        const grantId = row.grantId ?? intent.grantId ?? null;
        const bound = db.prepare(
          `UPDATE target_write_receipts SET asset_id = ?, grant_id = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?
              AND status = 'pending' AND payload_version = 1 AND asset_id IS NULL`,
        ).run(assetId, grantId, sourceId, agentId, scope, requestId);
        if (bound.changes !== 1) {
          throw new RsiError("binding_conflict", "Legacy receipt changed during recovery.", { phase: row.action });
        }
        // A pending receipt blocks normal lazy migration. Seed its baseline
        // without overwriting a version already observed through another alias.
        db.prepare(`INSERT INTO target_asset_versions VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(asset_id) DO NOTHING`)
          .run(assetId, kind, previousVersion.digest, previousVersion.generation, row.updatedAt);
        const alias = db.prepare(`INSERT INTO target_asset_aliases VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET asset_id = excluded.asset_id WHERE asset_id = excluded.asset_id`)
          .run(sourceId, agentId, scope, kind, bindingId, assetId);
        if (alias.changes !== 1) {
          throw new RsiError("binding_conflict", "This binding now resolves to a different asset.", { phase: row.action });
        }
        return { ...row, assetId, grantId };
      });
    },

    beginWriteReceipt(input) {
      transaction(() => {
        const { sourceId, agentId, scope, requestId, action, assetId, bindingId, grantId } = input;
        const previous = this.getReceipt(sourceId, agentId, scope, requestId);
        if (previous !== null && (previous.status !== "aborted" ||
          previous.payloadSha256 !== input.payloadSha256 || previous.assetId !== assetId)) {
          throw new RsiError("request_id_conflict", "This request_id is already in use.", {
            phase: action,
          });
        }
        assertAvailable(assetId, bindingId);
        if (grantId !== null && (this.getConsumedGrant(sourceId, grantId) !== null ||
          db.prepare(
            `SELECT 1 FROM target_write_receipts
              WHERE source_id = ? AND grant_id = ? AND status = 'pending'`,
          ).get(sourceId, grantId) !== undefined)) {
          throw new RsiError("verification_gate_failed", "PublishGrant is already claimed.", {
            phase: action, details: { reason: "proof_invalid", detail_reason: "grant_already_consumed" },
          });
        }
        if (previous !== null) {
          db.prepare(
            `DELETE FROM target_write_receipts WHERE source_id = ? AND agent_id = ? AND scope = ?
              AND request_id = ? AND status = 'aborted'`,
          ).run(sourceId, agentId, scope, requestId);
        }
        db.prepare(
          `INSERT INTO target_write_receipts
             (source_id, agent_id, scope, request_id, action, status, payload_sha256,
              binding_id, previous_version_json, applied_version_json, restore_ref,
              intent_json, usage_evidence_json, created_at, updated_at, asset_id,
              completed_at, dry_run, grant_id, payload_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)`,
        ).run(
          sourceId, agentId, scope, requestId, action, input.dryRun ? "completed" : "pending",
          input.payloadSha256, bindingId, JSON.stringify(input.previousVersion),
          JSON.stringify(input.appliedVersion), input.restoreRef, input.intentJson,
          JSON.stringify(input.usageEvidence), input.createdAt, input.updatedAt, assetId,
          input.dryRun ? input.updatedAt : null, Number(input.dryRun), grantId,
        );
      });
    },

    commitWriteReceipt(input) {
      transaction(() => {
        const { sourceId, agentId, scope, requestId, appliedVersion, updatedAt } = input;
        const row = this.getReceipt(sourceId, agentId, scope, requestId);
        // v1 preserved the generation for writes with identical content.
        const legacyNoOp = row?.payloadVersion === 1 && appliedVersion.digest === row.previousVersion.digest &&
          appliedVersion.generation === row.previousVersion.generation;
        if (row === null || row.status !== "pending" || row.assetId === null ||
          row.grantId !== (input.grantId ?? null) || row.bindingId !== appliedVersion.binding_id ||
          row.appliedVersion.digest !== appliedVersion.digest ||
          row.appliedVersion.generation !== appliedVersion.generation ||
          (!legacyNoOp && appliedVersion.generation !== row.previousVersion.generation + 1)) {
          throw new RsiError("binding_conflict", "Pending target write does not match.", {
            phase: row?.action ?? "push",
          });
        }
        const advanced = db.prepare(
          `UPDATE target_asset_versions SET last_digest = ?, generation = ?, updated_at = ?
            WHERE asset_id = ? AND kind = ? AND last_digest = ? AND generation = ?`,
        ).run(appliedVersion.digest, appliedVersion.generation, updatedAt, row.assetId,
          input.bindingKind, row.previousVersion.digest, row.previousVersion.generation);
        if (advanced.changes !== 1) {
          throw new RsiError("binding_conflict", "Target version changed during commit.", {
            phase: row.action,
          });
        }
        db.prepare(
          `UPDATE target_write_receipts SET status = 'completed', updated_at = ?, completed_at = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        ).run(updatedAt, updatedAt, sourceId, agentId, scope, requestId);
        if (row.grantId !== null) {
          db.prepare(
            `INSERT INTO target_consumed_grants (source_id, grant_id, request_id, consumed_at)
             VALUES (?, ?, ?, ?)`,
          ).run(sourceId, row.grantId, requestId, updatedAt);
        }
      });
    },

    abortWriteReceipt(sourceId, agentId, scope, requestId, updatedAt) {
      transaction(() => {
        db.prepare(
          `UPDATE target_write_receipts
              SET status = 'aborted', updated_at = ?
            WHERE status = 'pending' AND source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        ).run(updatedAt, sourceId, agentId, scope, requestId);
      });
    },

    appendUsageEvidence(event, observedAt) {
      const { sourceId, agentId, scope, assetId, taskId, taskStartedAt, targetId, binding, callId, recordIndex } = event;
      if (event.origin !== "production" || !binding ||
          [sourceId, agentId, scope, assetId, taskId, targetId, binding.binding_id, callId].some(
            (value) => typeof value !== "string" || !value.trim()) ||
          !Number.isSafeInteger(binding.generation) || binding.generation < 1 ||
          !Number.isSafeInteger(recordIndex) || recordIndex < 0 ||
          !/^[0-9a-f]{64}$/.test(binding.digest) ||
          !(Date.parse(taskStartedAt) <= Date.parse(observedAt))) return 0;

      return transaction(() => {
        const rows = db.prepare(
          `SELECT r.* FROM target_write_receipts r
             JOIN target_asset_versions v ON v.asset_id = r.asset_id
            WHERE r.source_id = ? AND r.agent_id = ? AND r.scope = ? AND r.asset_id = ?
              AND r.binding_id = ? AND r.status = 'completed' AND r.action = 'push'
              AND r.payload_version >= 2 AND r.dry_run = 0 AND r.completed_at IS NOT NULL
              AND v.last_digest = ? AND v.generation = ?
              AND json_extract(r.applied_version_json, '$.generation') = v.generation
              AND json_extract(r.applied_version_json, '$.digest') = v.last_digest
              AND json_extract(r.intent_json, '$.targetId') = ?
            LIMIT 2`,
        ).all(sourceId, agentId, scope, assetId, binding.binding_id, binding.digest,
              binding.generation, targetId) as Row[];
        if (rows.length !== 1 ||
            !(Date.parse(String(rows[0]!.completed_at)) < Date.parse(taskStartedAt))) return 0;
        const receipt = toReceiptRow(rows[0]!);
        if (receipt.appliedVersion.binding_id !== binding.binding_id ||
            receipt.usageEvidence.some((entry) => entry.run_id === taskId && entry.call_id === callId)) return 0;
        const merged = sortTargetEvidence([...receipt.usageEvidence, {
          run_id: taskId, target_id: targetId, binding_id: binding.binding_id,
          actual_digest: binding.digest, coverage: "acted", call_id: callId, record_index: recordIndex,
        }]);
        db.prepare(
          `UPDATE target_write_receipts SET usage_evidence_json = ?, updated_at = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        ).run(JSON.stringify(merged), observedAt, sourceId, agentId, scope, receipt.requestId);
        return 1;
      });
    },

    getConsumedGrant(sourceId, grantId) {
      const row = db
        .prepare(
          `SELECT * FROM target_consumed_grants
            WHERE source_id = ? AND grant_id = ?`,
        )
        .get(sourceId, grantId) as Row | undefined;
      if (row === undefined) return null;
      return {
        sourceId: String(row.source_id),
        grantId: String(row.grant_id),
        requestId: String(row.request_id),
        consumedAt: String(row.consumed_at),
      };
    },
  };
}
