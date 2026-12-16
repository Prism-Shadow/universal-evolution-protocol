/**
 * Harness names the adapter knows. `opencode` is a registration slot: a valid name that is
 * not implemented. Auto selection stays Codex when the CLI answers, otherwise Penguin.
 */
export const HARNESS_DRIVER_NAMES = ["penguin", "codex", "claude_code", "opencode"] as const;

export type HarnessDriverName = (typeof HARNESS_DRIVER_NAMES)[number];

export const IMPLEMENTED_DRIVER_NAMES = ["penguin", "codex", "claude_code"] as const;

export type ImplementedDriverName = (typeof IMPLEMENTED_DRIVER_NAMES)[number];

export function isHarnessDriverName(value: string): value is HarnessDriverName {
  return (HARNESS_DRIVER_NAMES as readonly string[]).includes(value);
}

export function isImplementedDriverName(value: string): value is ImplementedDriverName {
  return (IMPLEMENTED_DRIVER_NAMES as readonly string[]).includes(value);
}

/** Codex when it is on PATH, otherwise Penguin. */
export function resolveAutoDriver(codexAvailable: boolean): ImplementedDriverName {
  return codexAvailable ? "codex" : "penguin";
}
