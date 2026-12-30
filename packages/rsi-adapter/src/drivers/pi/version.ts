import { probeCliVersion } from "../../util/probe-version.js";

let cached: { value?: string; expiresAt: number } | undefined;

export async function probePiVersion(timeoutMs = 3000): Promise<string | undefined> {
  const now = Date.now();
  if (cached !== undefined && cached.expiresAt > now) return cached.value;
  const value = await probeCliVersion({ command: "pi", timeoutMs });
  cached = { value, expiresAt: now + 30_000 };
  return value;
}
