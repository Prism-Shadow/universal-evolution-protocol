/**
 * Read-only fallback for leftover OpenCode JSON storage.
 * SQLite session ids always win; JSON only fills ids the database does not have.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow } from "./reader.js";

function readJson(file: string): unknown | undefined {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return undefined;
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
  const root = path.join(dataDir, "storage", "session");
  const found: OpenCodeSessionRow[] = [];
  let projects: string[] = [];
  try {
    projects = readdirSync(root);
  } catch {
    return [];
  }
  for (const project of projects) {
    const dir = path.join(root, project);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const session = sessionFromJson(readJson(path.join(dir, name)), name.slice(0, -5));
      if (session !== null) found.push(session);
    }
  }
  return found;
}

export function readLegacyJsonSession(
  dataDir: string,
  sessionId: string,
): { session: OpenCodeSessionRow; messages: OpenCodeMessageRow[]; parts: OpenCodePartRow[] } | null {
  const sessions = listLegacyJsonSessions(dataDir).filter((row) => row.id === sessionId);
  const session = sessions[0];
  if (session === undefined) return null;
  const messages: OpenCodeMessageRow[] = [];
  const parts: OpenCodePartRow[] = [];
  const messageDir = path.join(dataDir, "storage", "message", sessionId);
  let messageFiles: string[] = [];
  try {
    messageFiles = readdirSync(messageDir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    messageFiles = [];
  }
  messageFiles.forEach((name, index) => {
    const raw = asRecord(readJson(path.join(messageDir, name)));
    if (raw === undefined) return;
    const id = typeof raw.id === "string" ? raw.id : name.slice(0, -5);
    const role = raw.role;
    messages.push({
      id,
      type: role === "user" ? "user" : role === "assistant" ? "assistant" : String(role ?? "unknown"),
      seq: index,
      timeCreated: Number(asRecord(raw.time)?.created ?? 0),
      data: raw,
      dropped: false,
    });
    const partDir = path.join(dataDir, "storage", "part", id);
    let partFiles: string[] = [];
    try {
      partFiles = readdirSync(partDir).filter((item) => item.endsWith(".json")).sort();
    } catch {
      partFiles = [];
    }
    partFiles.forEach((partName, ordinal) => {
      const part = asRecord(readJson(path.join(partDir, partName))) ?? {};
      if (typeof part.tool === "string" && part.name === undefined) part.name = part.tool;
      const callId =
        (typeof part.callID === "string" && part.callID) ||
        (typeof part.id === "string" && part.id) ||
        null;
      if (callId !== null && part.id === undefined) part.id = callId;
      parts.push({
        messageId: id,
        ordinal,
        type: typeof part.type === "string" ? part.type : "unknown",
        callId,
        timeCreated: Number(asRecord(part.time)?.created ?? 0),
        data: part,
        dropped: false,
      });
    });
  });
  return { session, messages, parts };
}
