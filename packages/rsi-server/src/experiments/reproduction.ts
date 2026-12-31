import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { HarnessInfo, ProofRuntime } from "@prismshadow/rsi-protocol";
import { ConsoleError } from "../http/console-auth.js";

const identity = (v:unknown): v is string => typeof v === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_./:#@+-]{0,127}$/.test(v) && !/^(?:sk-|gh[pousr]_|github_pat_|bearer|https?:)/i.test(v);

export const configured = (v:unknown): v is string => identity(v) &&
  !/^(external|unknown|default(-model)?|unconfigured|auto|unresolved|null|undefined)$/i.test(v);

export function studentDefaults(info?:HarnessInfo) {
  const cell = info?.extensions?.codex_cell;
  const student = info?.extensions?.student_runtime;
  const model = cell?.model ?? student?.model_id;
  const version = cell?.version ?? info?.harness_version;
  const same = !cell || student?.model_id === model;
  return {
    model_id: configured(model) ? model : undefined,
    thinking: same && configured(student?.thinking) ? student.thinking : undefined,
    provider: same && identity(student?.provider) ? student.provider : undefined,
    harness_version: configured(version) ? version : undefined,
  };
}

type Bindings = {
  harness:string; runtime:ProofRuntime; target_id:string; skill_digest:string;
  benchmark_id:string; benchmark_digest:string; split_digest:string;
  algorithm:string; algorithm_version:string; train_runs_per_case:number; runs_per_case:number; concurrency:number;
};

export interface AlgorithmConfig {
  implementation:string;
  implementation_version:string;
  parameters:Record<string,number|boolean>;
  max_updates:number;
  teacher_context:"isolated_per_update"|"isolated_per_experiment";
  stop_condition:"first_improvement"|"max_updates";
  on_no_improvement:"skip_test"|"test_both";
}

export interface Reproduction extends Omit<AlgorithmConfig,"stop_condition"|"on_no_improvement"> {
  stop_condition?:AlgorithmConfig["stop_condition"];
  on_no_improvement?:AlgorithmConfig["on_no_improvement"];
  schema_version: 1;
  harness_version:string;
  teacher_model:string;
  teacher_thinking:string;
  implementation_sha256:string;
  adaptation:string;
  executor:string;
  grader:string;
  environment_sha256:string;
  selection:"strict_train_improvement";
  test_versions:"final"|"accepted";
  required_skill_access?:"mounted"|"read";
  bindings?:Bindings;
}

function bad(field:string):never {
  throw new ConsoleError(400,"invalid_reproduction","请核对复现配置中的 "+field+"。");
}
function map(v:unknown, field:string):Record<string,unknown> {
  if (!v || typeof v!=="object" || Array.isArray(v)) bad(field);
  return v as Record<string,unknown>;
}
function exactKeys(obj:Record<string,unknown>, names:string[], field:string) {
  if (Object.keys(obj).length !== names.length || !names.every(k => Object.hasOwn(obj,k))) bad(field);
}

const labels = ["harness_version","teacher_model","teacher_thinking","implementation",
  "implementation_version","adaptation","executor","grader"];
const hash = (s:unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

function validateAlgorithm(r:Record<string,unknown>) {
  if (!configured(r.implementation) || !configured(r.implementation_version)) bad("implementation");
  if (r.teacher_context !== "isolated_per_update" && r.teacher_context !== "isolated_per_experiment") bad("teacher_context");
  if ("stop_condition" in r && r.stop_condition !== "first_improvement" && r.stop_condition !== "max_updates") bad("stop_condition");
  if ("on_no_improvement" in r && r.on_no_improvement !== "skip_test" && r.on_no_improvement !== "test_both") bad("on_no_improvement");
  if (typeof r.max_updates !== "number" || !Number.isInteger(r.max_updates) ||
      r.max_updates < 1 || r.max_updates > 50) bad("max_updates");
  const params = map(r.parameters,"parameters");
  if (Object.keys(params).length > 32 || Object.entries(params).some(([k,v]) =>
    !/^[a-z][a-z0-9_]{0,47}$/.test(k) || /token_secret|api_key|password|credential/i.test(k) ||
    (typeof v !== "boolean" && !Number.isFinite(v)))) bad("parameters");
}

// Declarative metadata only. Implementations must be resolved from local, trusted assets.
export function parseAlgorithmConfig(raw:unknown):AlgorithmConfig {
  try {
    const r = map(raw,"algorithm_config");
    exactKeys(r,["implementation","implementation_version","parameters","max_updates",
      "teacher_context","stop_condition","on_no_improvement"],"algorithm_config");
    validateAlgorithm(r);
    for (const value of [r.implementation,r.implementation_version]) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/.test(String(value))) bad("implementation");
    }
    return r as unknown as AlgorithmConfig;
  } catch (err) {
    if (!(err instanceof ConsoleError)) throw err;
    throw new ConsoleError(400,"invalid_request",err.message.replace("复现配置","算法配置"));
  }
}

// A portable recipe carries neither authorization nor machine-specific file locations.
// Only identifiers, hashes and numeric/boolean method parameters cross project boundaries.
export function parseReproduction(raw:unknown):Reproduction {
  const r = map(raw,"reproduction");
  exactKeys(r,["schema_version",...labels,"implementation_sha256","environment_sha256","parameters",
    "max_updates","selection","teacher_context","test_versions",
    ...["bindings","required_skill_access","stop_condition","on_no_improvement"].filter(k => Object.hasOwn(r,k))],"reproduction");
  if ("required_skill_access" in r && r.required_skill_access !== "mounted" && r.required_skill_access !== "read") {
    bad("required_skill_access");
  }
  for (const k of labels) if (!configured(r[k])) bad(k);
  if (r.schema_version !== 1 || r.selection !== "strict_train_improvement" ||
      typeof r.test_versions !== "string" ||
      !["final","accepted"].includes(r.test_versions)) bad("selection / test_versions");
  if (!hash(r.implementation_sha256) || !hash(r.environment_sha256)) bad("SHA-256");
  validateAlgorithm(r);
  if ("bindings" in r) {
    const b = map(r.bindings,"bindings");
    const ids = ["harness","target_id","benchmark_id","algorithm","algorithm_version"];
    const hashes = ["skill_digest","benchmark_digest","split_digest"];
    const counts = ["concurrency","train_runs_per_case","runs_per_case"];
    exactKeys(b,[...ids,...hashes,...counts,"runtime"],"bindings");
    const rt = map(b.runtime,"runtime");
    exactKeys(rt,["provider","model_id","thinking"],"runtime");
    if (ids.some(k => !identity(b[k])) || hashes.some(k => !hash(b[k])) ||
        counts.some(k => !Number.isSafeInteger(b[k])) || !Object.values(rt).every(configured)) bad("bindings");
  }
  return r as unknown as Reproduction;
}

export function splitDigest(split:{diagnostic:string[];holdout:string[]}) {
  return createHash("sha256").update(JSON.stringify({diagnostic:split.diagnostic,holdout:split.holdout})).digest("hex");
}

export function bindReproduction(recipe:Reproduction, bindings:Bindings):Reproduction {
  if (recipe.bindings && !isDeepStrictEqual(recipe.bindings,bindings)) {
    const drift = (Object.keys(bindings) as (keyof Bindings)[]).filter(k=>!isDeepStrictEqual(recipe.bindings![k],bindings[k]));
    throw new ConsoleError(409,"reproduction_mismatch","复现配置与当前计划不一致，请核对 "+drift.join("、")+"。");
  }
  return parseReproduction({...recipe,bindings});
}

export const executionChecks = ["student_model", "teacher", "algorithm", "benchmark", "executor", "grader"] as const;
export type Preflight = { matched:true } | { matched:false; failed_checks:(typeof executionChecks[number])[] };

export function readiness(student:unknown, claimed=false, status?:Preflight) {
  const matched = status?.matched === true;
  const checked = matched ? "reported" : "unknown";
  const checks: Record<string,string> = {
      service_binding: claimed ? "ready" : "unknown",
      student_model: !configured(student) ? "unresolved" : matched ? "reported" : "configured",
      teacher:checked, algorithm:checked, benchmark:"ready", executor:checked, grader:checked,
  };
  if (status?.matched === false) for (const key of status.failed_checks) checks[key] = "failed";
  return {ready: matched && claimed && configured(student), checks};
}
