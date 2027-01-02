/**
 * Read-only view of OpenCode databases.
 *
 * 2.x stores sessions in `session_v2` / `session_message` / `session_part`.
 * 1.x stores them in `session` / `message` / `part`. Mixed databases keep the v2
 * row when the same session id exists in both tables.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { RsiError } from "@prismshadow/rsi-protocol";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export type OpenCodeSchema = "v2" | "v1" | "mixed" | "none";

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

/** Apply the preview limit to one session, not an entire multi-project database. */
export function checkOpenCodeSize(rows: number, bytes: number): void {
  if (rows > 50_000 || bytes > 64 * 1024 * 1024) {
    throw new RsiError("payload_too_large", "This Session is beyond what one pull may carry.", {
      phase: "pull_traces",
    });
  }
}

export function openOpenCodeDb(dbPath: string | null): DatabaseSync | null {
  if (dbPath === null || !existsSync(dbPath)) return null;
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    return db;
  } catch {
    return null;
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { ok?: number } | undefined;
  return row !== undefined;
}

export function detectOpenCodeSchema(db: DatabaseSync): OpenCodeSchema {
  const v2 = hasTable(db, "session_v2");
  const v1 = hasTable(db, "session");
  if (v2 && v1) return "mixed";
  if (v2) return "v2";
  if (v1) return "v1";
  return "none";
}

function sessionSqlV2(db: DatabaseSync): string {
  const cols = db.prepare("PRAGMA table_info(session_v2)").all() as { name?: unknown }[];
  const hasTitle = cols.some((col) => col.name === "title");
  const titleSelect = hasTitle ? "title" : "'' AS title";
  return `SELECT id, directory, version, ${titleSelect}, parent_id, fork_session_id, model,
  tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
  time_created, time_updated, time_busy, time_idle, time_archived
  FROM session_v2`;
}

function sessionSqlV1(db: DatabaseSync): string {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(session)").all() as { name?: unknown }[]).map((col) =>
      String(col.name),
    ),
  );
  const col = (name: string, fallback: string) => (cols.has(name) ? name : `${fallback} AS ${name}`);
  return `SELECT id, ${col("directory", "''")}, ${col("version", "''")}, ${col("title", "''")},
    ${col("parent_id", "NULL")}, ${col("fork_session_id", "NULL")}, ${col("model", "NULL")},
    ${col("tokens_input", "0")}, ${col("tokens_output", "0")}, ${col("tokens_reasoning", "0")},
    ${col("tokens_cache_read", "0")}, ${col("tokens_cache_write", "0")},
    ${col("time_created", "0")}, ${col("time_updated", "0")}, ${col("time_busy", "NULL")},
    ${col("time_idle", "NULL")}, ${col("time_archived", "NULL")}
    FROM session`;
}

export function listOpenCodeSessions(db: DatabaseSync): OpenCodeSessionRow[] {
  const schema = detectOpenCodeSchema(db);
  if (schema === "none") return [];
  const v2 = schema === "v1" ? [] : (db.prepare(sessionSqlV2(db)).all() as Record<string, unknown>[]).map(sessionOf);
  if (schema === "v2") return v2;
  const seen = new Set(v2.map((row) => row.id));
  const v1 = (db.prepare(sessionSqlV1(db)).all() as Record<string, unknown>[])
    .map(sessionOf)
    .filter((row) => !seen.has(row.id));
  return [...v2, ...v1];
}

export function findOpenCodeSession(db: DatabaseSync, sessionId: string): OpenCodeSessionRow | null {
  const schema = detectOpenCodeSchema(db);
  if (schema === "v2" || schema === "mixed") {
    const row = db.prepare(`${sessionSqlV2(db)} WHERE id = ?`).get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (row !== undefined) return sessionOf(row);
  }
  if (schema === "v1" || schema === "mixed") {
    const row = db.prepare(`${sessionSqlV1(db)} WHERE id = ?`).get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (row !== undefined) return sessionOf(row);
  }
  return null;
}

export function listChildSessionIds(db: DatabaseSync, sessionId: string): string[] {
  const ids = new Set<string>();
  const schema = detectOpenCodeSchema(db);
  if (schema === "v2" || schema === "mixed") {
    const rows = db.prepare("SELECT id FROM session_v2 WHERE parent_id = ?").all(sessionId) as {
      id?: unknown;
    }[];
    for (const row of rows) if (typeof row.id === "string" && row.id !== "") ids.add(row.id);
  }
  if (schema === "v1" || schema === "mixed") {
    try {
      const rows = db.prepare("SELECT id FROM session WHERE parent_id = ?").all(sessionId) as {
        id?: unknown;
      }[];
      for (const row of rows) if (typeof row.id === "string" && row.id !== "") ids.add(row.id);
    } catch {
      // Older 1.x databases may omit parent_id.
    }
  }
  return [...ids];
}

function sessionUsesV2(db: DatabaseSync, sessionId: string): boolean {
  if (!hasTable(db, "session_v2")) return false;
  const row = db.prepare("SELECT 1 AS ok FROM session_v2 WHERE id = ?").get(sessionId) as
    | { ok?: number }
    | undefined;
  return row !== undefined;
}

/** Use the same schema for every row, including partially migrated databases. */
export function checkSqliteSessionSize(db: DatabaseSync, sessionId: string): void {
  const tables = sessionUsesV2(db, sessionId) ? ["session_message", "session_part"] : ["message", "part"];
  let rows = 0;
  let bytes = 0;
  for (const table of tables) {
    if (!hasTable(db, table)) continue;
    const size = db.prepare(
      `SELECT count(*) AS rows, sum(length(CAST(data AS BLOB))) AS bytes FROM ${table} WHERE session_id = ?`,
    ).get(sessionId) as { rows: number; bytes: number | null };
    rows += size.rows;
    bytes += size.bytes ?? 0;
    checkOpenCodeSize(rows, bytes);
  }
}

export function listOpenCodeMessages(db: DatabaseSync, sessionId: string): OpenCodeMessageRow[] {
  if (sessionUsesV2(db, sessionId)) {
    if (!hasTable(db, "session_message")) return [];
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
  if (!hasTable(db, "message")) return [];
  const rows = db
    .prepare(
      `SELECT id, session_id, time_created, data FROM message
        WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  return rows.map((row, index) => {
    const parsed = parseJson(row.data);
    const data = parsed.value;
    const role =
      data !== null && typeof data === "object" && !Array.isArray(data)
        ? (data as { role?: unknown }).role
        : undefined;
    return {
      id: String(row.id),
      type: role === "user" ? "user" : role === "assistant" ? "assistant" : String(role ?? "unknown"),
      seq: index,
      timeCreated: Number(row.time_created),
      data,
      dropped: parsed.dropped,
    };
  });
}

export function listOpenCodeParts(db: DatabaseSync, sessionId: string): OpenCodePartRow[] {
  if (sessionUsesV2(db, sessionId)) {
    if (!hasTable(db, "session_part")) return [];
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
  if (!hasTable(db, "part")) return [];
  const rows = db
    .prepare(
      `SELECT id, message_id, session_id, time_created, data FROM part
        WHERE session_id = ? ORDER BY message_id ASC, time_created ASC, id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  const ordinalByMessage = new Map<string, number>();
  return rows.map((row) => {
    const parsed = parseJson(row.data);
    const data = asRecord(parsed.value) ?? {};
    const messageId = String(row.message_id);
    const ordinal = ordinalByMessage.get(messageId) ?? 0;
    ordinalByMessage.set(messageId, ordinal + 1);
    // 1.x part IDs identify the row, not the native tool call.
    const callId = data.callID;
    return {
      messageId,
      ordinal,
      type: typeof data.type === "string" ? data.type : "unknown",
      callId: typeof callId === "string" && callId !== "" ? callId : null,
      timeCreated: Number(row.time_created),
      data,
      dropped: parsed.dropped,
    };
  });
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

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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
