import { isSafeIdentity, isThinkingLevel, safeReadJsonObject } from "../../util/safe-read.js";

export async function piStudentRuntime(agentDir: string): Promise<
  { model_id: string; provider?: string; thinking?: string } | undefined
> {
  const settings = await safeReadJsonObject(`${agentDir}/settings.json`, { root: agentDir });
  if (settings === undefined) return undefined;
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
