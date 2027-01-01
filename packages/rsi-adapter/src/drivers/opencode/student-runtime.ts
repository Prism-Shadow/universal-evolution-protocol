import path from "node:path";
import { isSafeIdentity, isThinkingLevel, safeReadTextFile } from "../../util/safe-read.js";

export interface OpenCodeStudentRuntime {
  model_id: string;
  provider?: string;
  thinking?: string;
}

export function parseJsonc(text: string): unknown {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(stripped) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

async function readConfig(file: string): Promise<Record<string, unknown> | undefined> {
  const text = await safeReadTextFile(file);
  if (text === undefined) return undefined;
  try {
    return asRecord(parseJsonc(text));
  } catch {
    return undefined;
  }
}

function merge(base: Record<string, unknown>, overlay: Record<string, unknown> | undefined) {
  return overlay === undefined ? base : { ...base, ...overlay };
}

function thinkingOf(config: Record<string, unknown>, provider: string, model: string, variant?: string) {
  if (variant !== undefined && isThinkingLevel(variant) && variant !== "default") return variant;
  const providers = asRecord(config.providers) ?? asRecord(config.provider);
  const providerCfg = providers !== undefined ? asRecord(providers[provider]) : undefined;
  const models = providerCfg !== undefined ? asRecord(providerCfg.models) : undefined;
  const modelCfg = models !== undefined ? asRecord(models[model]) : undefined;
  const settings = modelCfg !== undefined ? asRecord(modelCfg.settings) ?? modelCfg : undefined;
  const effort = settings?.reasoningEffort ?? settings?.reasoning_effort;
  return isThinkingLevel(effort) ? effort : undefined;
}

export async function opencodeStudentRuntime(input: {
  configDir: string;
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<OpenCodeStudentRuntime | undefined> {
  const env = input.env ?? process.env;
  let merged: Record<string, unknown> = {};
  merged = merge(merged, await readConfig(path.join(input.configDir, "opencode.json")));
  merged = merge(merged, await readConfig(path.join(input.configDir, "opencode.jsonc")));
  if (typeof env.OPENCODE_CONFIG === "string" && env.OPENCODE_CONFIG !== "") {
    merged = merge(merged, await readConfig(env.OPENCODE_CONFIG));
  }
  if (input.projectRoot !== undefined) {
    let here = path.resolve(input.projectRoot);
    const collected: string[] = [];
    for (;;) {
      collected.push(here);
      const parent = path.dirname(here);
      if (parent === here) break;
      here = parent;
    }
    for (const dir of collected.reverse()) {
      merged = merge(merged, await readConfig(path.join(dir, "opencode.json")));
      merged = merge(merged, await readConfig(path.join(dir, "opencode.jsonc")));
      merged = merge(merged, await readConfig(path.join(dir, ".opencode", "opencode.json")));
      merged = merge(merged, await readConfig(path.join(dir, ".opencode", "opencode.jsonc")));
    }
  }
  if (typeof env.OPENCODE_CONFIG_CONTENT === "string" && env.OPENCODE_CONFIG_CONTENT !== "") {
    try {
      merged = merge(merged, asRecord(parseJsonc(env.OPENCODE_CONFIG_CONTENT)));
    } catch {
      // Ignore malformed inline config.
    }
  }
  if (typeof merged.model !== "string") return undefined;
  const raw = merged.model;
  const [providerModel, variant] = raw.split("#");
  const slash = providerModel?.indexOf("/") ?? -1;
  if (providerModel === undefined || slash <= 0) return undefined;
  const provider = providerModel.slice(0, slash);
  const model_id = providerModel.slice(slash + 1);
  if (!isSafeIdentity(provider) || !isSafeIdentity(model_id)) return undefined;
  const thinking = thinkingOf(merged, provider, model_id, variant);
  return {
    model_id,
    provider,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}
