/**
 * Read Claude Code's `projects/<dir>/<session-id>.jsonl` transcripts.
 * Lines are split on `\n` only: a line separator inside a JSON string must not break the record.
 */
import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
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
  kind: "main" | "subagent";
  parentSessionId?: string;
}

const SUBAGENT_FILE = /^agent-[A-Za-z0-9._-]{1,194}\.jsonl$/;
const MAX_JSONL_PER_PROJECT = 10_000;

async function sessionFileOf(
  filePath: string,
  sessionId: string,
  projectDir: string,
  extra: Pick<ClaudeSessionFile, "kind" | "parentSessionId">,
): Promise<ClaudeSessionFile | null> {
  let fileInfo;
  try {
    fileInfo = await lstat(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (!fileInfo.isFile() || fileInfo.nlink !== 1n) return null;
  return {
    sessionId,
    filePath,
    projectDir,
    mtimeMs: Number(fileInfo.mtimeMs),
    size: Number(fileInfo.size),
    identity: fileVersion(fileInfo),
    ...extra,
  };
}

export async function listClaudeSubagentFiles(
  projectDir: string,
  parentSessionId: string,
): Promise<{ files: ClaudeSessionFile[]; scanned: boolean; truncated: boolean }> {
  const subDir = path.join(projectDir, parentSessionId, "subagents");
  let names: string[];
  try {
    if (!(await lstat(path.dirname(subDir))).isDirectory()) {
      return { files: [], scanned: false, truncated: false };
    }
    const info = await lstat(subDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return { files: [], scanned: true, truncated: false };
    names = await readdir(subDir);
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return { files: [], scanned: true, truncated: false };
    return { files: [], scanned: false, truncated: false };
  }
  const files: ClaudeSessionFile[] = [];
  let truncated = false;
  for (const name of names) {
    if (!SUBAGENT_FILE.test(name) || name === parentSessionId + ".jsonl") continue;
    if (files.length >= MAX_JSONL_PER_PROJECT) {
      truncated = true;
      break;
    }
    const file = await sessionFileOf(path.join(subDir, name), name.slice(0, -".jsonl".length), projectDir, {
      kind: "subagent",
      parentSessionId,
    });
    if (file !== null) files.push(file);
  }
  return { files, scanned: true, truncated };
}

export interface ClaudeTranscriptRead {
  entries: unknown[];
  droppedLines: number;
  tornTail: boolean;
  byteOffset: number;
  identity: string;
}

export async function discoverClaudeSessions(
  configDir: string,
  options: { mainOnly?: boolean; sessionId?: string } = {},
): Promise<ClaudeSessionFile[]> {
  const root = claudeProjectsDir(configDir);
  let projects: string[];
  try {
    if (!(await lstat(root)).isDirectory()) return [];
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
    const includeChildren = !options.mainOnly && (!options.sessionId || options.sessionId.startsWith("agent-"));
    let counted = 0;
    const mains: ClaudeSessionFile[] = [];
    for (const name of names) {
      if (!SESSION_FILE.test(name)) continue;
      if (!includeChildren && options.sessionId && name !== options.sessionId + ".jsonl") continue;
      if (counted >= MAX_JSONL_PER_PROJECT) break;
      const file = await sessionFileOf(path.join(projectDir, name), name.slice(0, -".jsonl".length), projectDir, {
        kind: "main",
      });
      if (file === null) continue;
      counted += 1;
      mains.push(file);
      if (!options.sessionId || file.sessionId === options.sessionId) found.push(file);
    }
    if (!includeChildren) continue;
    for (const main of mains) {
      const nested = await listClaudeSubagentFiles(projectDir, main.sessionId);
      for (const file of nested.files) {
        if (counted >= MAX_JSONL_PER_PROJECT) break;
        counted += 1;
        if (!options.sessionId || file.sessionId === options.sessionId) found.push(file);
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : 1));
  return found;
}

export function claudeEntryMatchesSession(
  session: ClaudeSessionFile,
  entrySessionId: string | undefined,
): boolean {
  if (entrySessionId === undefined || entrySessionId === session.sessionId) return true;
  return session.kind === "subagent" && session.parentSessionId === entrySessionId;
}

/** Read one transcript. A trailing partial line is a torn tail, not a dropped record. */
export async function readClaudeTranscript(filePath: string, identity?: string): Promise<ClaudeTranscriptRead> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (identity && fileVersion(info) !== identity)) {
      throw new Error("Claude transcript changed before reading.");
    }
    const size = Number(info.size);
    if (size > 64 * 1024 * 1024) throw new Error("Claude transcript exceeds the session limit.");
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
      throw new Error("Claude transcript changed while reading.");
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
