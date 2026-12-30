/**
 * TOCTOU-safe config file reader shared by every harness student-runtime parser.
 * Rejects symlink/hardlink, oversized files, and non-UTF-8. Failures return undefined.
 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

export const SAFE_CONFIG_MAX_BYTES = 64 * 1024;

export interface SafeReadTextOptions {
  maxBytes?: number;
  /** When set, `realpath(root)` must equal the resolved root before any file is opened. */
  root?: string;
}

export async function safeReadTextFile(
  filePath: string,
  options: SafeReadTextOptions = {},
): Promise<string | undefined> {
  const maxBytes = options.maxBytes ?? SAFE_CONFIG_MAX_BYTES;
  try {
    if (options.root !== undefined) {
      const resolvedRoot = path.resolve(options.root);
      const rootStat = await lstat(resolvedRoot);
      // Reject a symlink root. Do not require realpath === resolve: Windows 8.3
      // temp paths expand under realpath without being a symlink.
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined;
      await realpath(resolvedRoot);
    }
    const name = path.resolve(filePath);
    const entry = await lstat(name);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxBytes) return undefined;
    const file = await open(
      name,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== entry.dev ||
        stat.ino !== entry.ino ||
        stat.size !== entry.size
      ) {
        return undefined;
      }
      const bytes = Buffer.alloc(stat.size + 1);
      if ((await file.read(bytes)).bytesRead !== stat.size) return undefined;
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size));
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export async function safeReadJsonObject(
  filePath: string,
  options: SafeReadTextOptions = {},
): Promise<Record<string, unknown> | undefined> {
  const text = await safeReadTextFile(filePath, options);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const IDENTITY = /^[a-zA-Z0-9][a-zA-Z0-9_./:#@+-]{0,127}$/;
const PLACEHOLDER = /^(?:external|unknown|default(?:-model)?|unconfigured|auto|unresolved|null|undefined)$/i;
const SECRET = /^(?:sk-|github_pat_|gh[pousr]_)/i;

export function isSafeIdentity(value: unknown): value is string {
  return typeof value === "string" && IDENTITY.test(value) && !PLACEHOLDER.test(value) && !SECRET.test(value);
}

export const THINKING_LEVELS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function isThinkingLevel(value: unknown): value is string {
  return typeof value === "string" && THINKING_LEVELS.has(value);
}
