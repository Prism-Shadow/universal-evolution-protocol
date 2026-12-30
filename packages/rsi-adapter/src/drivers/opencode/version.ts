import { probeCliVersion } from "../../util/probe-version.js";

export async function probeOpenCodeVersion(opts?: {
  bin?: string;
  timeoutMs?: number;
}): Promise<string | undefined> {
  return probeCliVersion({
    command: opts?.bin ?? "opencode",
    timeoutMs: opts?.timeoutMs ?? 3000,
  });
}
