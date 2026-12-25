/**
 * Read-only view of the current OpenCode database.
 *
 * Confirmed from anomalyco/opencode `packages/core/src/session/sql.ts` (dev): sessions live in
 * `session_v2`, messages in `session_message` (`data` is JSON without `type` and `id`), and
 * assistant content in `session_part` (`data` is one assistant content object). Timestamps are
 * epoch milliseconds.
 *
 * The older JSON tree `~/.local/share/opencode/storage/{session,message,part}` was a one-time
 * migration source. That migration was removed in v1.16.0, so current OpenCode does not read
 * it. This reader does not either. A database that only has the pre-`session_v2` tables is
 * reported as having no sessions rather than parsed against an unconfirmed column list.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export interface OpenCodeSessionRow {
  id: string;
  directory: string;
  version: string;
  title: string;
  parentId: string | null;
  forkSessionId: string | null;
  model: unknown;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  timeCreated: number;
  timeUpdated: number;
  timeBusy: number | null;
  timeIdle: number | null;
  timeArchived: number | null;
}

export interface OpenCodeMessageRow {
  id: string;
  type: string;
  seq: number;
  timeCreated: number;
  data: unknown;
  /** The `data` column was not JSON. */
  dropped: boolean;
}

export interface OpenCodePartRow {
  messageId: string;
  ordinal: number;
  type: string;
  callId: string | null;
  timeCreated: number;
  data: unknown;
  dropped: boolean;
}

export function openOpenCodeDb(dbPath: string | null): DatabaseSync | null {
  if (dbPath === null || !existsSync(dbPath)) return null;
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function hasSessionTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'")
    .get() as { ok?: number } | undefined;
  return row !== undefined;
}

function sessionSql(db: DatabaseSync): string {
  const cols = db.prepare("PRAGMA table_info(session_v2)").all() as { name?: unknown }[];
  const hasTitle = cols.some((col) => col.name === "title");
  const titleSelect = hasTitle ? "title" : "'' AS title";
  return `SELECT id, directory, version, ${titleSelect}, parent_id, fork_session_id, model,
  tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
  time_created, time_updated, time_busy, time_idle, time_archived
  FROM session_v2`;
}

export function listOpenCodeSessions(db: DatabaseSync): OpenCodeSessionRow[] {
  if (!hasSessionTable(db)) return [];
  const rows = db.prepare(sessionSql(db)).all() as Record<string, unknown>[];
  return rows.map(sessionOf);
}

export function findOpenCodeSession(db: DatabaseSync, sessionId: string): OpenCodeSessionRow | null {
  if (!hasSessionTable(db)) return null;
  const row = db.prepare(`${sessionSql(db)} WHERE id = ?`).get(sessionId) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : sessionOf(row);
}

export function listChildSessionIds(db: DatabaseSync, sessionId: string): string[] {
  if (!hasSessionTable(db)) return [];
  const rows = db.prepare("SELECT id FROM session_v2 WHERE parent_id = ?").all(sessionId) as {
    id?: unknown;
  }[];
  return rows.flatMap((row) => (typeof row.id === "string" && row.id !== "" ? [row.id] : []));
}

export function listOpenCodeMessages(db: DatabaseSync, sessionId: string): OpenCodeMessageRow[] {
  const rows = db
    .prepare(
      `SELECT id, type, seq, time_created, data FROM session_message
        WHERE session_id = ? ORDER BY seq ASC, time_created ASC, id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  return rows.map((row) => {
    const parsed = parseJson(row.data);
    return {
      id: String(row.id),
      type: String(row.type),
      seq: Number(row.seq),
      timeCreated: Number(row.time_created),
      data: parsed.value,
      dropped: parsed.dropped,
    };
  });
}

export function listOpenCodeParts(db: DatabaseSync, sessionId: string): OpenCodePartRow[] {
  if (!hasPartTable(db)) return [];
  const rows = db
    .prepare(
      `SELECT message_id, ordinal, type, call_id, time_created, data FROM session_part
        WHERE session_id = ? ORDER BY message_id ASC, ordinal ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  return rows.map((row) => {
    const parsed = parseJson(row.data);
    return {
      messageId: String(row.message_id),
      ordinal: Number(row.ordinal),
      type: String(row.type),
      callId: typeof row.call_id === "string" && row.call_id !== "" ? row.call_id : null,
      timeCreated: Number(row.time_created),
      data: parsed.value,
      dropped: parsed.dropped,
    };
  });
}

function hasPartTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_part'")
    .get() as { ok?: number } | undefined;
  return row !== undefined;
}

function sessionOf(row: Record<string, unknown>): OpenCodeSessionRow {
  const created = Number(row.time_created);
  const updated = Number(row.time_updated);
  return {
    id: String(row.id),
    directory: typeof row.directory === "string" ? row.directory : "",
    version: typeof row.version === "string" ? row.version : "",
    title: typeof row.title === "string" ? row.title : "",
    parentId: textOrNull(row.parent_id),
    forkSessionId: textOrNull(row.fork_session_id),
    model: parseJson(row.model).value,
    tokensInput: finite(row.tokens_input),
    tokensOutput: finite(row.tokens_output),
    tokensReasoning: finite(row.tokens_reasoning),
    tokensCacheRead: finite(row.tokens_cache_read),
    tokensCacheWrite: finite(row.tokens_cache_write),
    timeCreated: Number.isFinite(created) ? created : 0,
    timeUpdated: Number.isFinite(updated) ? updated : Number.isFinite(created) ? created : 0,
    timeBusy: finiteOrNull(row.time_busy),
    timeIdle: finiteOrNull(row.time_idle),
    timeArchived: finiteOrNull(row.time_archived),
  };
}

function parseJson(value: unknown): { value: unknown; dropped: boolean } {
  if (typeof value !== "string") return { value, dropped: false };
  if (value === "") return { value: null, dropped: false };
  try {
    return { value: JSON.parse(value) as unknown, dropped: false };
  } catch {
    return { value: null, dropped: true };
  }
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
