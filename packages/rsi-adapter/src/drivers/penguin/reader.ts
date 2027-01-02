/**
 * Read-only view of a Penguin data directory: `web.db` for the session index, JSONL shards for
 * the records. `trace_files.file_index` is the shard number. A shard path is
 * `projects/<p>/agents/<a>/traces/<date>/<sessionId>_<NNN>.jsonl`.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RsiError, type AmspRecord } from "@prismshadow/rsi-protocol";
import { safeTranscriptFile } from "../codex/project.js";
import { cleanSessionTitle } from "../title.js";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;

export interface PenguinSessionRow {
  sessionId: string;
  projectId: string;
  agentId: string;
  workspace: string;
  title?: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface PenguinShard {
  fileIndex: number;
  date: string;
  filePath: string;
}

export interface ShardRead {
  records: AmspRecord[];
  droppedLines: number;
  /** The file did not end in a newline, so its last partial line was ignored. */
  tornTail: boolean;
  missing?: boolean;
}

export function openWebDb(penguinDataDir: string): DatabaseSync | null {
  const file = path.join(penguinDataDir, "web.db");
  if (!safeTranscriptFile(file, penguinDataDir)) return null;
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function hasSessionTitleColumn(db: DatabaseSync): boolean {
  const cols = db.prepare("PRAGMA table_info(sessions)").all() as { name?: unknown }[];
  return cols.some((col) => col.name === "title");
}

export function listPenguinSessions(
  db: DatabaseSync,
  projectId: string,
  agentId: string | null,
): PenguinSessionRow[] {
  const titleSelect = hasSessionTitleColumn(db) ? "title" : "NULL AS title";
  const sql =
    agentId === null
      ? `SELECT session_id, project_id, agent_id, workspace, ${titleSelect}, created_at, last_active_at
           FROM sessions WHERE project_id = ?`
      : `SELECT session_id, project_id, agent_id, workspace, ${titleSelect}, created_at, last_active_at
           FROM sessions WHERE project_id = ? AND agent_id = ?`;
  const rows = (
    agentId === null ? db.prepare(sql).all(projectId) : db.prepare(sql).all(projectId, agentId)
  ) as Record<string, unknown>[];
  return rows.map(sessionOf);
}

export function findPenguinSession(db: DatabaseSync, sessionId: string): PenguinSessionRow | null {
  const titleSelect = hasSessionTitleColumn(db) ? "title" : "NULL AS title";
  const row = db
    .prepare(
      `SELECT session_id, project_id, agent_id, workspace, ${titleSelect}, created_at, last_active_at
         FROM sessions WHERE session_id = ?`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  return row === undefined ? null : sessionOf(row);
}

export function listPenguinShards(
  db: DatabaseSync,
  penguinDataDir: string,
  projectId: string,
  agentId: string,
  sessionId: string,
): PenguinShard[] {
  const rows = db
    .prepare(
      `SELECT file_index, date FROM trace_files
        WHERE project_id = ? AND agent_id = ? AND session_id = ?
        ORDER BY file_index ASC`,
    )
    .all(projectId, agentId, sessionId) as Record<string, unknown>[];
  const shards: PenguinShard[] = [];
  for (const row of rows) {
    const fileIndex = Number(row.file_index);
    const date = String(row.date);
    if (!DATE_DIR.test(date) || !Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex > 9999) {
      continue;
    }
    const name = `${sessionId}_${String(fileIndex).padStart(3, "0")}.jsonl`;
    shards.push({
      fileIndex,
      date,
      filePath: path.join(
        penguinDataDir,
        "projects",
        projectId,
        "agents",
        agentId,
        "traces",
        date,
        name,
      ),
    });
  }
  return shards;
}

/**
 * Parse one shard. A file that does not end in a newline has its last partial line dropped and
 * reported as a torn tail, even when that fragment happens to be valid JSON. Any other line that
 * is not a JSON object counts as dropped.
 */
export function readJsonlShard(filePath: string, dataDir: string): ShardRead {
  const missing = { records: [], droppedLines: 0, tornTail: false, missing: true };
  if (!safeTranscriptFile(filePath, dataDir)) return missing;
  let text: string;
  let fd: number | undefined;
  try {
    const found = lstatSync(filePath, { bigint: true });
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.ino !== found.ino || info.dev !== found.dev) return missing;
    if (info.size > 64n * 1024n * 1024n) {
      throw new RsiError("payload_too_large", "Penguin shard exceeds the session limit.", { phase: "pull_traces" });
    }
    // Bound the read to the observed length of this append-only shard.
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return missing;
      offset += count;
    }
    text = bytes.toString("utf8");
  } catch (error) {
    if (error instanceof RsiError) throw error;
    return missing;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const tornTail = text.length > 0 && !text.endsWith("\n");
  const complete = tornTail ? text.slice(0, Math.max(0, text.lastIndexOf("\n") + 1)) : text;
  const records: AmspRecord[] = [];
  let droppedLines = 0;
  if (complete.length > 0) {
    for (const line of complete.split("\n")) {
      const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (raw === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        droppedLines += 1;
        continue;
      }
      const record = asRecord(parsed);
      if (record === null) {
        droppedLines += 1;
        continue;
      }
      records.push(record);
    }
  }
  return { records, droppedLines, tornTail };
}

function sessionOf(row: Record<string, unknown>): PenguinSessionRow {
  const createdAt = String(row.created_at);
  const last = row.last_active_at;
  const title = cleanSessionTitle(row.title);
  return {
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    agentId: String(row.agent_id),
    workspace: typeof row.workspace === "string" ? row.workspace : "",
    ...(title !== undefined ? { title } : {}),
    createdAt,
    lastActiveAt: typeof last === "string" && last !== "" ? last : createdAt,
  };
}

function asRecord(value: unknown): AmspRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || typeof record.timestamp !== "string") return null;
  if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) return null;
  return value as AmspRecord;
}
