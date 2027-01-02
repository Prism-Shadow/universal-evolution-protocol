/** One source selection for project catalogs, excerpts, and live traces. */
import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RsiError } from "@prismshadow/rsi-protocol";
import { listLegacyJsonSessions, OPEN_CODE_ID, readLegacyJsonSession } from "./json-store.js";
import {
  checkSqliteSessionSize,
  findOpenCodeSession,
  listChildSessionIds,
  listOpenCodeMessages,
  listOpenCodeParts,
  listOpenCodeSessions,
  openOpenCodeDb,
  type OpenCodeSessionRow,
} from "./reader.js";

interface Source {
  dbPath: string | null;
  dataDir?: string;
  accepts?: (row: OpenCodeSessionRow) => boolean;
}

// Resolve the row and its transcript in one read transaction. Never fall back
// to an unrelated store for a custom, in-memory, linked or unreadable database.
function withStore<T>(source: Source, read: (db: DatabaseSync | null, legacy?: string) => T): T {
  const { dbPath, dataDir } = source;
  if (dbPath === null) return read(null);
  let db: DatabaseSync | null = null;
  try {
    const file = lstatSync(dbPath, { throwIfNoEntry: false });
    if (file) {
      if (!file.isFile() || file.nlink !== 1) return read(null);
      db = openOpenCodeDb(dbPath);
      if (!db) return read(null);
      db.exec("BEGIN");
    }
    const legacy = dataDir && path.resolve(dbPath) === path.resolve(dataDir, "opencode.db")
      ? dataDir : undefined;
    return read(db, legacy);
  } catch (error) {
    if (error instanceof RsiError) throw error;
    throw new RsiError("source_unavailable", "The OpenCode session store could not be read.", {
      phase: "pull_traces",
    });
  } finally {
    db?.close();
  }
}

export function openCodeHeads(source: Source): OpenCodeSessionRow[] {
  return withStore(source, (db, legacy) => {
    let rows = db ? listOpenCodeSessions(db) : [];
    if (legacy) {
      // A database row always wins, including when it belongs to a different worktree.
      const seen = new Set(rows.map((row) => row.id));
      rows = rows.concat(listLegacyJsonSessions(legacy).filter((row) => !seen.has(row.id)));
    }
    rows = rows.filter((row) => OPEN_CODE_ID.test(row.id) && (!source.accepts || source.accepts(row)));
    if (source.accepts) {
      const ids = new Set(rows.map((row) => row.id));
      for (const row of rows) {
        if (row.parentId === row.id || (row.parentId && !ids.has(row.parentId))) row.parentId = null;
      }
    }
    return rows;
  });
}

function belongs(data: unknown, sessionId: string, messageId?: string) {
  if (!data || typeof data !== "object") return true;
  const record = data as Record<string, unknown>;
  return [record.sessionID, record.sessionId, record.session_id].every((id) => id === undefined || id === sessionId) &&
    (!messageId || [record.messageID, record.messageId, record.message_id].every((id) => id === undefined || id === messageId));
}

export function openCodeTranscript(source: Source, sessionId: string) {
  if (!OPEN_CODE_ID.test(sessionId)) return null;
  return withStore(source, (db, legacyDir) => {
    const sqliteRow = db && findOpenCodeSession(db, sessionId);
    if (sqliteRow && source.accepts && !source.accepts(sqliteRow)) return null;
    const legacy = !sqliteRow && legacyDir ? readLegacyJsonSession(legacyDir, sessionId, source.accepts) : null;
    const row = sqliteRow ?? legacy?.session;
    if (!row) return null;
    if (sqliteRow) checkSqliteSessionSize(db!, sessionId);
    const messages = legacy?.messages ?? listOpenCodeMessages(db!, sessionId);
    const parts = legacy?.parts ?? listOpenCodeParts(db!, sessionId);
    if (messages.some((msg) => !belongs(msg.data, sessionId)) ||
        parts.some((part) => !belongs(part.data, sessionId, part.messageId))) return null;

    // Do not expose IDs of sessions outside the selected worktree, even as
    // "readable" parent, fork or child references.
    const legacyRows = new Map(legacy?.sessions.map((item) => [item.id, item]));
    const related = (id: string) => {
      if (!OPEN_CODE_ID.test(id) || id === sessionId) return null;
      return (db && findOpenCodeSession(db, id)) ?? legacyRows.get(id);
    };
    const permitted = (id: string | null) => {
      if (!id || !source.accepts) return id;
      const ref = related(id);
      return ref && source.accepts(ref) ? id : null;
    };
    const candidates = legacy
      ? legacy.sessions.filter((s) => s.parentId === sessionId).map((s) => s.id)
      : listChildSessionIds(db!, sessionId);
    const childIds = candidates.filter((id) => {
      const child = related(id);
      return child?.parentId === sessionId && (!source.accepts || source.accepts(child));
    });
    return {
      row: { ...row, parentId: permitted(row.parentId), forkSessionId: permitted(row.forkSessionId) },
      messages, parts, childIds, legacy: legacy !== null,
    };
  });
}
