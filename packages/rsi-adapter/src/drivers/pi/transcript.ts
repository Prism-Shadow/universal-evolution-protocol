import type { BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";

const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}\.jsonl$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_BYTES = 64 * 1024 * 1024;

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

export async function discoverPiSessions(agentDir: string): Promise<PiSessionFile[]> {
  const root = path.join(agentDir, "sessions");
  let dirs: string[] = [];
  try {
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
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) continue;
      const head = await readPiHead(filePath);
      const fallback = uuidFromName(name);
      const sessionId = head?.id ?? fallback;
      if (sessionId === undefined || !SESSION_ID.test(sessionId)) continue;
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
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : 1));
  return found;
}

function uuidFromName(name: string): string | undefined {
  const stem = name.slice(0, -".jsonl".length);
  const idx = stem.lastIndexOf("_");
  const id = idx >= 0 ? stem.slice(idx + 1) : stem;
  return SESSION_ID.test(id) ? id : undefined;
}

async function readPiHead(
  filePath: string,
): Promise<{ id?: string; cwd?: string; timestamp?: string } | null> {
  try {
    const handle = await open(filePath, "r");
    try {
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

export async function readPiTranscript(filePath: string): Promise<PiTranscriptRead> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat({ bigint: true });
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
