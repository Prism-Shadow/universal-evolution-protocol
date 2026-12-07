export function normalizeFlag(raw: string): string {
  const trimmed = raw.startsWith("--") ? raw.slice(2) : raw.startsWith("-") ? raw.slice(1) : raw;
  return trimmed.toLowerCase();
}

export function isVerboseFlag(raw: string): boolean {
  const name = raw.startsWith("--") ? raw.slice(2) : raw.startsWith("-") ? raw.slice(1) : raw;
  const lower = name.toLowerCase();
  return lower === "v" || lower === "verbose";
}