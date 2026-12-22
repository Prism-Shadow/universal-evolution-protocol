/**
 * Read Claude Code's `projects/<dir>/<session-id>.jsonl` transcripts.
 * Lines are split on `\n` only: a line separator inside a JSON string must not break the record.
 */
import type { BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { claudeProjectsDir } from "./paths.js";

const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.jsonl$/;

function fileVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

export interface ClaudeSessionFile {
  sessionId: string;
  filePath: string;
  projectDir: string;
  mtimeMs: number;
  size: number;
  identity: string;
}

export interface ClaudeTranscriptRead {
  entries: unknown[];
  droppedLines: number;
  tornTail: boolean;
  byteOffset: number;
  identity: string;
}

export async function discoverClaudeSessions(configDir: string): Promise<ClaudeSessionFile[]> {
  const root = claudeProjectsDir(configDir);
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return [];
  }
  const found: ClaudeSessionFile[] = [];
  for (const project of projects) {
    const projectDir = path.join(root, project);
    let info;
    try {
      info = await lstat(projectDir);
    } catch {
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    let names: string[];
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
      found.push({
        sessionId: name.slice(0, -".jsonl".length),
        filePath,
        projectDir,
        mtimeMs: Number(fileInfo.mtimeMs),
        size: Number(fileInfo.size),
        identity: fileVersion(fileInfo),
      });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : 1));
  return found;
}

export async function claudeFileState(
  filePath: string,
): Promise<{ identity: string; size: number } | null> {
  try {
    const info = await lstat(filePath, { bigint: true });
    return { identity: fileVersion(info), size: Number(info.size) };
  } catch {
    return null;
  }
}

/** Read one transcript. A trailing partial line is a torn tail, not a dropped record. */
export async function readClaudeTranscript(filePath: string): Promise<ClaudeTranscriptRead> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat({ bigint: true });
    const size = Number(info.size);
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
