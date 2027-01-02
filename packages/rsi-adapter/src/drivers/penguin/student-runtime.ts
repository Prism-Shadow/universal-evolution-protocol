import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isSafeIdentity, isThinkingLevel, safeReadTextFile } from "../../util/safe-read.js";
import { probeCliVersion } from "../../util/probe-version.js";
import { safeTranscriptFile } from "../codex/project.js";

export type PenguinStudentRuntime = {
  model_id: string;
  provider?: string;
  thinking?: string;
};

function parseTomlDefaultModel(text: string): { provider: string; model_id: string } | undefined {
  const isTable = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  let config;
  try {
    config = parseToml(text, { unsafeKeyBehaviour: "throw", maxDepth: 64 });
  } catch {
    // TOML error messages can contain configuration values. Never surface them.
    return undefined;
  }
  if (!isTable(config.default_model)) return undefined;
  const { provider, model_id } = config.default_model;
  if (!isSafeIdentity(provider) || !isSafeIdentity(model_id)) return undefined;
  if (config.models !== undefined && (!Array.isArray(config.models) ||
      !config.models.some((entry) => isTable(entry) && entry.provider === provider && entry.model_id === model_id))) {
    return undefined;
  }
  return { provider, model_id };
}

function yamlThinking(text: string): string | undefined {
  const nested = /(?:^|\n)\s*thinking_level\s*:\s*["']?([A-Za-z]+)["']?/.exec(text)?.[1];
  return isThinkingLevel(nested) ? nested : undefined;
}

export async function penguinStudentRuntime(input: {
  penguinDataDir: string;
  projectId: string;
  agentId: string;
}): Promise<PenguinStudentRuntime | undefined> {
  const projectDir = path.join(input.penguinDataDir, "projects", input.projectId);
  const readConfig = (file: string) => safeTranscriptFile(file, input.penguinDataDir)
    ? safeReadTextFile(file, { root: input.penguinDataDir })
    : undefined;
  const configText = await readConfig(path.join(projectDir, ".project_config.toml"));
  if (configText === undefined) return undefined;
  const model = parseTomlDefaultModel(configText);
  if (model === undefined) return undefined;
  const agentYaml = await readConfig(
    path.join(projectDir, "agents", input.agentId, "agent_state", "system_config.yaml"),
  );
  const projectYaml = await readConfig(path.join(projectDir, "system_config.yaml"));
  const thinking = (agentYaml !== undefined ? yamlThinking(agentYaml) : undefined) ??
    (projectYaml !== undefined ? yamlThinking(projectYaml) : undefined);
  return {
    model_id: model.model_id,
    provider: model.provider,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

/** Default probe budget. Windows `penguin --version` cold-start is ~1s, so 800ms drops the field. */
export const PENGUIN_HARNESS_VERSION_TIMEOUT_MS = 3000;

export async function penguinHarnessVersion(input: {
  penguinDataDir: string;
  serverUrl?: string;
  penguinBin?: string;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const timeoutMs = input.timeoutMs ?? PENGUIN_HARNESS_VERSION_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  if (input.serverUrl !== undefined) {
    try {
      const response = await fetch(new URL("/api/health", input.serverUrl), {
        signal: AbortSignal.timeout(remaining()),
      });
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        const version =
          (typeof body.version === "string" && body.version) ||
          (typeof body.harness_version === "string" && body.harness_version) ||
          undefined;
        if (version !== undefined) {
          const parsed = /(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(version)?.[1];
          if (parsed !== undefined) return parsed;
        }
      }
    } catch {
      // Fall through to CLI probe.
    }
  }
  if (Date.now() >= deadline) return undefined;
  return probeCliVersion({
    command: input.penguinBin ?? "penguin",
    timeoutMs: remaining(),
  });
}
