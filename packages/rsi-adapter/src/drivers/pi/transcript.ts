import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { resolvePiTree } from "./tree.js";

const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}\.jsonl$/;
const MAX_BYTES = 64 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

// Pi accepts dots within custom IDs. Keep UEP's 128-character segment limit.
export function isPiSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/.test(value);
}

export interface PiSessionFile {
  sessionId: string;
  filePath: string;
  cwd: string | null;
  startedAt: string | null;
  mtimeMs: number;
  size: number;
  identity: string;
}

export interface PiTranscriptRead {
  entries: unknown[];
  droppedLines: number;
  tornTail: boolean;
  byteOffset: number;
  identity: string;
}

function fileVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function discoverPiSessions(
  agentDir: string,
  acceptsWorkspace?: (cwd: string | null) => boolean,
): Promise<PiSessionFile[]> {
  const root = path.join(agentDir, "sessions");
  let dirs: string[] = [];
  try {
    if (!(await lstat(root)).isDirectory()) return [];
    dirs = await readdir(root);
  } catch {
    return [];
  }
  const found: PiSessionFile[] = [];
  for (const dir of dirs) {
    const projectDir = path.join(root, dir);
    let info;
    try {
      info = await lstat(projectDir);
    } catch {
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    let names: string[] = [];
    try {
      names = await readdir(projectDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!SESSION_FILE.test(name)) continue;
      const filePath = path.join(projectDir, name);
      let fileInfo;
      try {
        fileInfo = await lstat(filePath, { bigint: true });
      } catch {
        continue;
      }
      if (!fileInfo.isFile() || fileInfo.nlink !== 1n) continue;
      const head = await readPiHead(filePath, fileVersion(fileInfo));
      if (head === null || (acceptsWorkspace && !acceptsWorkspace(head.cwd ?? null))) continue;
      const fallback = uuidFromName(name);
      const sessionId = head?.id ?? fallback;
      if (!isPiSessionId(sessionId)) continue;
      found.push({
        sessionId,
        filePath,
        cwd: head?.cwd ?? null,
        startedAt: head?.timestamp ?? null,
        mtimeMs: Number(fileInfo.mtimeMs),
        size: Number(fileInfo.size),
        identity: fileVersion(fileInfo),
      });
    }
  }
  // A pull addresses a session by ID only. Never pick an unrelated copy by mtime.
  const counts = new Map<string, number>();
  for (const item of found) counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
  return found.filter((item) => counts.get(item.sessionId) === 1)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : 1));
}

function uuidFromName(name: string): string | undefined {
  const stem = name.slice(0, -".jsonl".length);
  const idx = stem.lastIndexOf("_");
  const id = idx >= 0 ? stem.slice(idx + 1) : stem;
  return isPiSessionId(id) ? id : undefined;
}

async function readPiHead(
  filePath: string,
  identity: string,
): Promise<{ id?: string; cwd?: string; timestamp?: string } | null> {
  try {
    const handle = await open(filePath, READ_FLAGS);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n || fileVersion(info) !== identity) return null;
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const line = text.split("\n")[0];
      if (line === undefined || line.trim() === "") return null;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.type !== "session") return null;
      return {
        ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
        ...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
        ...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
      };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function readPiTranscript(filePath: string, identity?: string): Promise<PiTranscriptRead> {
  const handle = await open(filePath, READ_FLAGS);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (identity && fileVersion(info) !== identity)) {
      throw new Error("Pi transcript changed before reading.");
    }
    const size = Number(info.size);
    if (size > MAX_BYTES) {
      const error = new Error("payload_too_large") as Error & { code: string };
      error.code = "payload_too_large";
      throw error;
    }
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < size) {
      const buf = Buffer.alloc(Math.min(1024 * 1024, size - offset));
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== size || fileVersion(await handle.stat({ bigint: true })) !== fileVersion(info)) {
      throw new Error("Pi transcript changed while reading.");
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const endsWithNewline = text.endsWith("\n");
    const lines = text.split("\n");
    if (endsWithNewline) lines.pop();
    const entries: unknown[] = [];
    let droppedLines = 0;
    let tornTail = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trim() === "") continue;
      try {
        entries.push(JSON.parse(line) as unknown);
      } catch {
        if (!endsWithNewline && i === lines.length - 1) tornTail = true;
        else droppedLines += 1;
      }
    }
    if (entries.length > 50_000) {
      const error = new Error("payload_too_large") as Error & { code: string };
      error.code = "payload_too_large";
      throw error;
    }
    return {
      entries,
      droppedLines,
      tornTail,
      byteOffset: size,
      identity: fileVersion(info),
    };
  } finally {
    await handle.close();
  }
}

/** Verify the same session and workspace across discovery, excerpts, and trace pulls. */
export async function readPiSession(session: PiSessionFile, project: boolean) {
  let read;
  try {
    read = await readPiTranscript(session.filePath, session.identity);
  } catch (error) {
    if ((error as { code?: string }).code === "payload_too_large") throw error;
    return null;
  }
  const header = read.entries[0] as Record<string, unknown> | undefined;
  if (header?.type !== "session" || (header.id !== undefined && header.id !== session.sessionId) ||
      (header.cwd ?? null) !== session.cwd) return null;
  for (let i = 1; i < read.entries.length; i++) {
    const entry = read.entries[i] as Record<string, unknown> | null;
    if (entry?.type === "session") return null;
    if (project && entry?.cwd !== undefined && entry.cwd !== session.cwd) return null;
  }
  const tree = resolvePiTree(read.entries);
  if (project && (read.droppedLines > 0 || read.tornTail || tree.brokenParent)) return null;
  return { ...read, tree };
}
