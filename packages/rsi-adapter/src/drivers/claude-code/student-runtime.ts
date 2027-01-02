import os from "node:os";
import path from "node:path";
import {
  isSafeIdentity,
  isThinkingLevel,
  safeReadJsonObject,
} from "../../util/safe-read.js";
import { probeCliVersion } from "../../util/probe-version.js";

export type ClaudeStudentRuntime = {
  model_id: string;
  provider?: string;
  thinking?: string;
};

export interface ClaudeStudentRuntimeInput {
  configDir: string;
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: NodeJS.Platform;
}

const EFFORT = new Set(["low", "medium", "high", "xhigh", "max"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function mergeSettings(
  base: Record<string, unknown>,
  overlay: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (overlay === undefined) return base;
  const next = { ...base, ...overlay };
  const baseEnv = asRecord(base.env) ?? {};
  const overlayEnv = asRecord(overlay.env);
  if (overlayEnv !== undefined) next.env = { ...baseEnv, ...overlayEnv };
  return next;
}

async function readSettings(file: string): Promise<Record<string, unknown> | undefined> {
  return safeReadJsonObject(file);
}

function managedDir(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

export async function claudeStudentRuntime(
  input: ClaudeStudentRuntimeInput,
): Promise<ClaudeStudentRuntime | undefined> {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  let merged: Record<string, unknown> = {};

  // Low to high: user < project shared < project local < managed drop-ins < managed file.
  merged = mergeSettings(merged, await readSettings(path.join(input.configDir, "settings.json")));
  if (input.projectRoot !== undefined) {
    merged = mergeSettings(merged, await readSettings(path.join(input.projectRoot, ".claude", "settings.json")));
    merged = mergeSettings(
      merged,
      await readSettings(path.join(input.projectRoot, ".claude", "settings.local.json")),
    );
  }

  const managedRoot = managedDir(platform);
  try {
    const { readdir } = await import("node:fs/promises");
    const dropins = (await readdir(path.join(managedRoot, "managed-settings.d")))
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const name of dropins) {
      merged = mergeSettings(merged, await readSettings(path.join(managedRoot, "managed-settings.d", name)));
    }
  } catch {
    // Missing managed drop-in directory is ignored.
  }
  merged = mergeSettings(merged, await readSettings(path.join(managedRoot, "managed-settings.json")));

  const settingsEnv = asRecord(merged.env) ?? {};
  const model =
    (isSafeIdentity(env.ANTHROPIC_MODEL) ? env.ANTHROPIC_MODEL : undefined) ??
    (isSafeIdentity(settingsEnv.ANTHROPIC_MODEL) ? settingsEnv.ANTHROPIC_MODEL : undefined) ??
    (isSafeIdentity(merged.model) ? merged.model : undefined) ??
    (isSafeIdentity(env.ANTHROPIC_DEFAULT_MODEL) ? env.ANTHROPIC_DEFAULT_MODEL : undefined) ??
    (isSafeIdentity(settingsEnv.ANTHROPIC_DEFAULT_MODEL) ? settingsEnv.ANTHROPIC_DEFAULT_MODEL : undefined) ??
    (isSafeIdentity(env.CLAUDE_MODEL) ? env.CLAUDE_MODEL : undefined);
  if (model === undefined) return undefined;

  const effortRaw =
    env.CLAUDE_CODE_EFFORT_LEVEL ??
    settingsEnv.CLAUDE_CODE_EFFORT_LEVEL ??
    merged.effortLevel;
  let thinking: string | undefined;
  if (typeof effortRaw === "string" && EFFORT.has(effortRaw)) thinking = effortRaw;
  else if (
    env.MAX_THINKING_TOKENS === "0" ||
    settingsEnv.MAX_THINKING_TOKENS === "0" ||
    merged.alwaysThinkingEnabled === false
  ) {
    thinking = "none";
  }

  const provider =
    env.CLAUDE_CODE_USE_BEDROCK === "1" || settingsEnv.CLAUDE_CODE_USE_BEDROCK === "1"
      ? "bedrock"
      : env.CLAUDE_CODE_USE_VERTEX === "1" || settingsEnv.CLAUDE_CODE_USE_VERTEX === "1"
        ? "vertex"
        : undefined;

  return {
    model_id: model,
    ...(provider !== undefined ? { provider } : {}),
    ...(thinking !== undefined && isThinkingLevel(thinking) ? { thinking } : {}),
  };
}

let versionCache: { value?: string; expiresAt: number } | undefined;

export async function probeClaudeHarnessVersion(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const now = Date.now();
  if (versionCache !== undefined && versionCache.expiresAt > now) return versionCache.value;
  const value = await probeCliVersion({
    command: "claude",
    timeoutMs: options?.timeoutMs ?? 3000,
    env: options?.env,
  });
  versionCache = { value, expiresAt: now + 30_000 };
  return value;
}

void os;
