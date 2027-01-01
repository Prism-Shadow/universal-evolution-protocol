/**
 * Auto selection prefers Codex, then Claude Code, and otherwise uses Penguin.
 */
export const HARNESS_DRIVER_NAMES = ["penguin", "codex", "claude_code", "opencode", "pi"] as const;

export type HarnessDriverName = (typeof HARNESS_DRIVER_NAMES)[number];

export const IMPLEMENTED_DRIVER_NAMES = HARNESS_DRIVER_NAMES;

export type ImplementedDriverName = (typeof IMPLEMENTED_DRIVER_NAMES)[number];

export function isHarnessDriverName(value: string): value is HarnessDriverName {
  return (HARNESS_DRIVER_NAMES as readonly string[]).includes(value);
}

export function isImplementedDriverName(value: string): value is ImplementedDriverName {
  return (IMPLEMENTED_DRIVER_NAMES as readonly string[]).includes(value);
}

/** Codex when available, then Claude Code, otherwise Penguin. */
export function resolveAutoDriver(
  codexAvailable: boolean,
  claudeAvailable = false,
): ImplementedDriverName {
  if (codexAvailable) return "codex";
  if (claudeAvailable) return "claude_code";
  return "penguin";
}
