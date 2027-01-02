/**
 * Read-only fallback for leftover OpenCode JSON storage.
 * SQLite session ids always win; JSON only fills ids the database does not have.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  checkOpenCodeSize,
  type OpenCodeMessageRow,
  type OpenCodePartRow,
  type OpenCodeSessionRow,
} from "./reader.js";

export const OPEN_CODE_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface ReadBudget {
  rows: number;
  bytes: number;
}

function directory(root: string, ...components: string[]): string | undefined {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  let dir = root;
  for (const component of components) {
    dir = path.join(dir, component);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  }
  return dir;
}

function readJson(file: string, budget?: ReadBudget): unknown {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return undefined;
  if (budget) {
    budget.rows++;
    budget.bytes += stat.size;
    checkOpenCodeSize(budget.rows, budget.bytes);
  } else if (stat.size > 64 * 1024 * 1024) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function sessionFromJson(raw: unknown, fallbackId: string): OpenCodeSessionRow | null {
  const rec = asRecord(raw);
  if (rec === undefined) return null;
  const id = typeof rec.id === "string" && rec.id !== "" ? rec.id : fallbackId;
  if (id !== fallbackId || !OPEN_CODE_ID.test(id)) return null;
  const time = asRecord(rec.time);
  const created = Number(time?.created ?? rec.time_created ?? 0);
  const updated = Number(time?.updated ?? rec.time_updated ?? created);
  return {
    id,
    directory: typeof rec.directory === "string" ? rec.directory : "",
    version: typeof rec.version === "string" ? rec.version : "",
    title: typeof rec.title === "string" ? rec.title : "",
    parentId: typeof rec.parentID === "string" ? rec.parentID : typeof rec.parent_id === "string" ? rec.parent_id : null,
    forkSessionId: null,
    model: rec.model ?? null,
    tokensInput: 0,
    tokensOutput: 0,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    timeCreated: Number.isFinite(created) ? created : 0,
    timeUpdated: Number.isFinite(updated) ? updated : 0,
    timeBusy: null,
    timeIdle: null,
    timeArchived: null,
  };
}

export function listLegacyJsonSessions(dataDir: string): OpenCodeSessionRow[] {
  const root = directory(dataDir, "storage", "session");
  if (!root) return [];
  // Legacy message directories are keyed by session ID alone. An ambiguous
  // duplicate in another project cannot be attributed to either workspace.
  const found = new Map<string, OpenCodeSessionRow | null>();
  for (const project of readdirSync(root)) {
    const dir = directory(root, project);
    if (!dir) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const session = sessionFromJson(readJson(path.join(dir, name)), name.slice(0, -5));
      if (session) found.set(session.id, found.has(session.id) ? null : session);
    }
  }
  return Array.from(found.values()).filter((row) => row !== null);
}

export function readLegacyJsonSession(
  dataDir: string,
  sessionId: string,
  accepts: (row: OpenCodeSessionRow) => boolean = () => true,
) {
  if (!OPEN_CODE_ID.test(sessionId)) return null;
  const sessions = listLegacyJsonSessions(dataDir);
  const session = sessions.find((row) => row.id === sessionId);
  if (!session || !accepts(session)) return null;
  const messages: OpenCodeMessageRow[] = [];
  const parts: OpenCodePartRow[] = [];
  const budget = { rows: 0, bytes: 0 };
  const messageDir = directory(dataDir, "storage", "message", sessionId);
  if (!messageDir) return null;
  const files = readdirSync(messageDir).filter((name) => name.endsWith(".json")).sort();
  for (const name of files) {
    const raw = asRecord(readJson(path.join(messageDir, name), budget));
    const id = name.slice(0, -5);
    if (!raw || !OPEN_CODE_ID.test(id) || (raw.id !== undefined && raw.id !== id)) return null;
    messages.push({
      id,
      type: typeof raw.role === "string" ? raw.role : "unknown",
      seq: messages.length,
      timeCreated: Number(asRecord(raw.time)?.created ?? 0),
      data: raw,
      dropped: false,
    });
    const partDir = directory(dataDir, "storage", "part", id);
    if (!partDir) continue;
    const partFiles = readdirSync(partDir).filter((file) => file.endsWith(".json")).sort();
    for (const [ordinal, partName] of partFiles.entries()) {
      const part = asRecord(readJson(path.join(partDir, partName), budget));
      if (!part || (part.id !== undefined && part.id !== partName.slice(0, -5))) return null;
      parts.push({
        messageId: id,
        ordinal,
        type: typeof part.type === "string" ? part.type : "unknown",
        callId: typeof part.callID === "string" && part.callID !== "" ? part.callID : null,
        timeCreated: Number(asRecord(part.time)?.created ?? 0),
        data: part,
        dropped: false,
      });
    }
  }
  messages.sort((a, b) => a.timeCreated - b.timeCreated || a.seq - b.seq);
  return { session, messages, parts, sessions };
}
