import os from "node:os";
import path from "node:path";

export interface PiLocations {
  agentDir: string;
  settingsPath: string;
  skillsDir: string;
  sessionsDir: string;
}

export function resolvePiLocations(input?: {
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): PiLocations {
  const env = input?.env ?? process.env;
  const home = input?.home ?? os.homedir();
  const agentDir = path.resolve(
    blank(input?.agentDir) ??
      blank(env.RSI_ADAPTER_PI_AGENT_DIR) ??
      blank(env.PI_CODING_AGENT_DIR) ??
      blank(env.PI_AGENT_DIR) ??
      path.join(home, ".pi", "agent"),
  );
  return {
    agentDir,
    settingsPath: path.join(agentDir, "settings.json"),
    skillsDir: path.join(agentDir, "skills"),
    sessionsDir: path.join(agentDir, "sessions"),
  };
}

function blank(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return value;
}
