import path from "node:path";
import { isSafeIdentity, isThinkingLevel, safeReadJsonObject } from "../../util/safe-read.js";

// Pi's persisted trust uses the nearest explicit decision, including an
// ancestor folder. UEP's confirmation of a source does not confer Pi trust.
async function trustsProject(agentDir: string, projectRoot: string): Promise<boolean> {
  const trust = await safeReadJsonObject(path.join(agentDir, "trust.json"), { root: agentDir });
  if (!trust) return false;
  const key = (dir: string) => process.platform === "win32" ? dir.toLowerCase() : dir;
  const decisions = new Map<string, boolean>();
  for (const [dir, value] of Object.entries(trust)) {
    if (value === null) continue;
    if (typeof value !== "boolean") return false;
    if (!path.isAbsolute(dir)) continue;
    const id = key(dir);
    if (decisions.has(id) && decisions.get(id) !== value) return false;
    decisions.set(id, value);
  }
  for (let current = path.resolve(projectRoot); ; current = path.dirname(current)) {
    const decision = decisions.get(key(current));
    if (decision !== undefined) return decision;
    if (path.dirname(current) === current) return false;
  }
}

export async function piStudentRuntime(agentDir: string, projectRoot?: string): Promise<
  { model_id: string; provider?: string; thinking?: string } | undefined
> {
  const global = await safeReadJsonObject(path.join(agentDir, "settings.json"), { root: agentDir });
  let local;
  if (projectRoot && await trustsProject(agentDir, projectRoot)) {
    const dir = path.join(projectRoot, ".pi");
    local = await safeReadJsonObject(path.join(dir, "settings.json"), { root: dir });
  }
  const settings = { ...global, ...local };
  if (!isSafeIdentity(settings.defaultModel)) return undefined;
  const provider = isSafeIdentity(settings.defaultProvider) ? settings.defaultProvider : undefined;
  const thinking = isThinkingLevel(settings.defaultThinkingLevel)
    ? settings.defaultThinkingLevel
    : undefined;
  return {
    model_id: settings.defaultModel,
    ...(provider !== undefined ? { provider } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}
