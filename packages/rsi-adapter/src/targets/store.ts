/**
 * SQLite store for `targets/1`:
 * - `target_bindings`: monotonic `BindingVersion.generation` per `(source_id, agent_id, scope, binding_id)`.
 *   Absent bindings keep their row with `last_digest = "absent"` so `generation` never resets to 1.
 * - `target_write_receipts`: idempotent `push` / `rollback` receipts with crash-recovery `status`
 *   (`pending` | `completed` | `aborted`), `intent_json`, and backfilled `usage_evidence_json`.
 * - `target_consumed_grants`: single-use tracking for `PublishGrant` (`grant_id`).
 */
import type { DatabaseSync } from "node:sqlite";
import {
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

export interface TargetStore {
  reconcileBinding(input: {
    sourceId: string;
    agentId: string;
    scope: string;
    bindingId: string;
    kind: TargetKind;
    actualDigest: string;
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
  beginWriteReceipt(input: Omit<TargetWriteReceiptRow, "status">): void;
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
  appendUsageEvidence(
    sourceId: string,
    entries: readonly TargetEvidenceEntry[],
    updatedAt: string,
  ): number;
  collectEvalUsageEvidence(
    sourceId: string,
    bindingId: string,
    actualDigest: string,
  ): TargetEvidenceEntry[];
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
    usage_evidence: row.usageEvidence,
  };
}

export function createTargetStore(
  db: DatabaseSync,
  transaction: <T>(work: () => T) => T,
): TargetStore {
  return {
    reconcileBinding(input) {
      return transaction(() => {
        const existing = db
          .prepare(
            `SELECT last_digest, generation
               FROM target_bindings
              WHERE source_id = ? AND agent_id = ? AND scope = ? AND binding_id = ?`,
          )
          .get(input.sourceId, input.agentId, input.scope, input.bindingId) as
          | { last_digest: string; generation: number }
          | undefined;

        if (existing === undefined) {
          db.prepare(
            `INSERT INTO target_bindings
               (source_id, agent_id, scope, binding_id, kind, last_digest, generation, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
          ).run(
            input.sourceId,
            input.agentId,
            input.scope,
            input.bindingId,
            input.kind,
            input.actualDigest,
            input.nowIso,
          );
          return {
            binding_id: input.bindingId,
            digest: input.actualDigest,
            generation: 1,
          };
        }

        const currentGen = Number(existing.generation);
        if (existing.last_digest === input.actualDigest) {
          return {
            binding_id: input.bindingId,
            digest: input.actualDigest,
            generation: currentGen,
          };
        }

        const nextGen = currentGen + 1;
        db.prepare(
          `UPDATE target_bindings
              SET kind = ?, last_digest = ?, generation = ?, updated_at = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND binding_id = ?`,
        ).run(
          input.kind,
          input.actualDigest,
          nextGen,
          input.nowIso,
          input.sourceId,
          input.agentId,
          input.scope,
          input.bindingId,
        );
        return {
          binding_id: input.bindingId,
          digest: input.actualDigest,
          generation: nextGen,
        };
      });
    },

    getBinding(sourceId, agentId, scope, bindingId) {
      const row = db
        .prepare(
          `SELECT * FROM target_bindings
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND binding_id = ?`,
        )
        .get(sourceId, agentId, scope, bindingId) as Row | undefined;
      return row === undefined ? null : toBindingRow(row);
    },

    listBindings(sourceId, agentId, scope) {
      const clauses = ["source_id = ?"];
      const params: string[] = [sourceId];
      if (agentId !== undefined) {
        clauses.push("agent_id = ?");
        params.push(agentId);
      }
      if (scope !== undefined) {
        clauses.push("scope = ?");
        params.push(scope);
      }
      const rows = db
        .prepare(
          `SELECT * FROM target_bindings
            WHERE ${clauses.join(" AND ")}
            ORDER BY scope ASC, binding_id ASC`,
        )
        .all(...params) as Row[];
      return rows.map(toBindingRow);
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

    beginWriteReceipt(input) {
      transaction(() => {
        db.prepare(
          `INSERT INTO target_write_receipts
             (source_id, agent_id, scope, request_id, action, status, payload_sha256,
              binding_id, previous_version_json, applied_version_json, restore_ref,
              intent_json, usage_evidence_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_id, agent_id, scope, request_id) DO UPDATE SET
             action = excluded.action,
             status = 'pending',
             payload_sha256 = excluded.payload_sha256,
             binding_id = excluded.binding_id,
             previous_version_json = excluded.previous_version_json,
             applied_version_json = excluded.applied_version_json,
             restore_ref = excluded.restore_ref,
             intent_json = excluded.intent_json,
             updated_at = excluded.updated_at
           WHERE target_write_receipts.status = 'aborted'`,
        ).run(
          input.sourceId,
          input.agentId,
          input.scope,
          input.requestId,
          input.action,
          input.payloadSha256,
          input.bindingId,
          JSON.stringify(input.previousVersion),
          JSON.stringify(input.appliedVersion),
          input.restoreRef,
          input.intentJson,
          JSON.stringify(input.usageEvidence),
          input.createdAt,
          input.updatedAt,
        );
      });
    },

    commitWriteReceipt(input) {
      transaction(() => {
        db.prepare(
          `INSERT INTO target_bindings
             (source_id, agent_id, scope, binding_id, kind, last_digest, generation, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_id, agent_id, scope, binding_id) DO UPDATE SET
             kind = excluded.kind,
             last_digest = excluded.last_digest,
             generation = excluded.generation,
             updated_at = excluded.updated_at`,
        ).run(
          input.sourceId,
          input.agentId,
          input.scope,
          input.appliedVersion.binding_id,
          input.bindingKind,
          input.appliedVersion.digest,
          input.appliedVersion.generation,
          input.updatedAt,
        );

        db.prepare(
          `UPDATE target_write_receipts
              SET status = 'completed',
                  applied_version_json = ?,
                  updated_at = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        ).run(
          JSON.stringify(input.appliedVersion),
          input.updatedAt,
          input.sourceId,
          input.agentId,
          input.scope,
          input.requestId,
        );

        if (input.grantId !== undefined) {
          db.prepare(
            `INSERT OR IGNORE INTO target_consumed_grants
               (source_id, grant_id, request_id, consumed_at)
             VALUES (?, ?, ?, ?)`,
          ).run(input.sourceId, input.grantId, input.requestId, input.updatedAt);
        }
      });
    },

    abortWriteReceipt(sourceId, agentId, scope, requestId, updatedAt) {
      transaction(() => {
        db.prepare(
          `UPDATE target_write_receipts
              SET status = 'aborted', updated_at = ?
            WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
        ).run(updatedAt, sourceId, agentId, scope, requestId);
      });
    },

    appendUsageEvidence(sourceId, entries, updatedAt) {
      if (entries.length === 0) return 0;
      return transaction(() => {
        let updatedCount = 0;
        const byBinding = new Map<string, TargetEvidenceEntry[]>();
        for (const entry of entries) {
          const key = `${entry.binding_id}\0${entry.actual_digest}`;
          const list = byBinding.get(key) ?? [];
          list.push(entry);
          byBinding.set(key, list);
        }
        for (const [, group] of byBinding) {
          const sample = group[0]!;
          const rows = db
            .prepare(
              `SELECT * FROM target_write_receipts
                WHERE source_id = ? AND binding_id = ? AND status = 'completed'
                ORDER BY updated_at DESC`,
            )
            .all(sourceId, sample.binding_id) as Row[];
          const matching = rows
            .map(toReceiptRow)
            .find((r) => r.appliedVersion.digest === sample.actual_digest);
          if (matching === undefined) continue;
          const merged = sortTargetEvidence([...matching.usageEvidence, ...group]);
          const deduped: TargetEvidenceEntry[] = [];
          const seen = new Set<string>();
          for (const item of merged) {
            const sig = `${item.run_id}\0${item.target_id}\0${item.binding_id}\0${item.actual_digest}\0${item.coverage}\0${item.call_id ?? ""}\0${item.record_index ?? ""}`;
            if (!seen.has(sig)) {
              seen.add(sig);
              deduped.push(item);
            }
          }
          db.prepare(
            `UPDATE target_write_receipts
                SET usage_evidence_json = ?, updated_at = ?
              WHERE source_id = ? AND agent_id = ? AND scope = ? AND request_id = ?`,
          ).run(
            JSON.stringify(deduped),
            updatedAt,
            matching.sourceId,
            matching.agentId,
            matching.scope,
            matching.requestId,
          );
          updatedCount += 1;
        }
        return updatedCount;
      });
    },

    collectEvalUsageEvidence(sourceId, bindingId, actualDigest) {
      const rows = db
        .prepare(
          `SELECT result_json FROM eval_jobs
            WHERE source_id = ? AND state = 'completed' AND result_json IS NOT NULL
            ORDER BY updated_at ASC`,
        )
        .all(sourceId) as Row[];
      const matched: TargetEvidenceEntry[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.result_json)) as {
            target_evidence?: TargetEvidenceEntry[];
          };
          if (!Array.isArray(parsed.target_evidence)) continue;
          for (const item of parsed.target_evidence) {
            if (item.binding_id === bindingId && item.actual_digest === actualDigest) {
              matched.push(item);
            }
          }
        } catch {
          // Ignore malformed historical result_json
        }
      }
      const sorted = sortTargetEvidence(matched);
      const deduped: TargetEvidenceEntry[] = [];
      const seen = new Set<string>();
      for (const item of sorted) {
        const sig = `${item.run_id}\0${item.target_id}\0${item.binding_id}\0${item.actual_digest}\0${item.coverage}\0${item.call_id ?? ""}\0${item.record_index ?? ""}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          deduped.push(item);
        }
      }
      return deduped;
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
