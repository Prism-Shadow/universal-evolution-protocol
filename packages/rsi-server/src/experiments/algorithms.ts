import path from "node:path";

/** The built-in diagnose and propose implementations. */
export const DEFAULT_EXPERIMENT_ALGORITHM = "default";
export const REFLEXION_EXPERIMENT_ALGORITHM = "reflexion";
export const GEPA_EXPERIMENT_ALGORITHM = "gepa";

export const BUILTIN_EXPERIMENT_ALGORITHMS = [
  DEFAULT_EXPERIMENT_ALGORITHM,
  REFLEXION_EXPERIMENT_ALGORITHM,
  GEPA_EXPERIMENT_ALGORITHM,
] as const;

export type BuiltinExperimentAlgorithm = (typeof BUILTIN_EXPERIMENT_ALGORITHMS)[number];

export const ALGORITHM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export function isAlgorithmName(value: string): boolean {
  return ALGORITHM_NAME_PATTERN.test(value);
}

function usableName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== DEFAULT_EXPERIMENT_ALGORITHM &&
    isAlgorithmName(value)
  );
}

/**
 * Name for an operator-supplied drivers module. `default` stays reserved for the
 * drivers the server was started with, so an exported `default` falls through.
 */
export function externalAlgorithmName(exportedName: unknown, modulePath: string): string {
  if (usableName(exportedName)) return exportedName;
  const base = path.basename(modulePath).replace(/\.[^.]+$/, "");
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "");
  if (usableName(cleaned)) return cleaned;
  return "external";
}
