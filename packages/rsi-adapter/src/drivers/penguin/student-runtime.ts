import path from "node:path";
import { isSafeIdentity, isThinkingLevel, safeReadTextFile } from "../../util/safe-read.js";
import { probeCliVersion } from "../../util/probe-version.js";

export type PenguinStudentRuntime = {
  model_id: string;
  provider?: string;
  thinking?: string;
};

function parseTomlDefaultModel(text: string): { provider: string; model_id: string } | undefined {
  const block = /default_model\s*=\s*\{([^}]*)\}/.exec(text);
  if (block === null) return undefined;
  const body = block[1]!;
  const provider = /provider\s*=\s*["']([^"']+)["']/.exec(body)?.[1];
  const model = /model_id\s*=\s*["']([^"']+)["']/.exec(body)?.[1];
  if (!isSafeIdentity(provider) || !isSafeIdentity(model)) return undefined;
  const models = [...text.matchAll(/\[\[models\]\]([\s\S]*?)(?=\n\[|\n\[\[|$)/g)];
  const found = models.some((entry) => {
    const chunk = entry[1] ?? "";
    const p = /provider\s*=\s*["']([^"']+)["']/.exec(chunk)?.[1];
    const m = /model_id\s*=\s*["']([^"']+)["']/.exec(chunk)?.[1];
    return p === provider && m === model;
  });
  if (models.length > 0 && !found) return undefined;
  return { provider, model_id: model };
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
  const configText = await safeReadTextFile(path.join(projectDir, ".project_config.toml"), {
    root: path.resolve(input.penguinDataDir),
  });
  if (configText === undefined) return undefined;
  const model = parseTomlDefaultModel(configText);
  if (model === undefined) return undefined;
  const agentYaml = await safeReadTextFile(
    path.join(projectDir, "agents", input.agentId, "agent_state", "system_config.yaml"),
  );
  const projectYaml = await safeReadTextFile(path.join(projectDir, "system_config.yaml"));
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
  if (input.serverUrl !== undefined) {
    try {
      const response = await fetch(new URL("/api/health", input.serverUrl), {
        signal: AbortSignal.timeout(timeoutMs),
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
  return probeCliVersion({
    command: input.penguinBin ?? "penguin",
    timeoutMs,
  });
}
