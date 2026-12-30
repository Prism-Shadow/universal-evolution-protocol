/** Suggested names and capabilities for external Agents. The server loads no algorithm code. */
export const DEFAULT_EXPERIMENT_ALGORITHM = "default";
export const SKILLOPT_EXPERIMENT_ALGORITHM = "skillopt";
export const UEPOPT_EXPERIMENT_ALGORITHM = "uepopt";
export const REFLEXION_EXPERIMENT_ALGORITHM = "reflexion";
export const GEPA_EXPERIMENT_ALGORITHM = "gepa";

export const BUILTIN_EXPERIMENT_ALGORITHMS = [
  DEFAULT_EXPERIMENT_ALGORITHM,
  SKILLOPT_EXPERIMENT_ALGORITHM,
  UEPOPT_EXPERIMENT_ALGORITHM,
  REFLEXION_EXPERIMENT_ALGORITHM,
  GEPA_EXPERIMENT_ALGORITHM,
] as const;

export type BuiltinExperimentAlgorithm = (typeof BUILTIN_EXPERIMENT_ALGORITHMS)[number];

const wholeSkill = { supported_target_kinds: ["skill"], supported_operations: ["bind_artifact"] };
const editableTargets = {
  supported_target_kinds: ["skill", "prompt", "loop"],
  supported_operations: ["bind_artifact", "replace_text", "set_parameter"],
};

export const ALGORITHM_CATALOG = {
  [SKILLOPT_EXPERIMENT_ALGORITHM]: { display_name: "SkillOpt", version: "1", ...wholeSkill },
  [UEPOPT_EXPERIMENT_ALGORITHM]: { display_name: "UEPOpt", version: "1", ...wholeSkill },
  [GEPA_EXPERIMENT_ALGORITHM]: { display_name: "GEPA", version: "1", ...editableTargets },
  [REFLEXION_EXPERIMENT_ALGORITHM]: { display_name: "Reflexion", version: "1", ...editableTargets },
} as const;

export const ALGORITHM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export function isAlgorithmName(value: string): boolean {
  return ALGORITHM_NAME_PATTERN.test(value);
}
