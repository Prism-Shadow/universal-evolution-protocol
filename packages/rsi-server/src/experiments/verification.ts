import { createHash } from "node:crypto";
import { bindReproduction, readiness, splitDigest } from "./reproduction.js";
import { externalSettings } from "./external.js";
import { applyTargetChange, extractTargetValue, type BindingVersion, type SkillBundle, type TargetAsset } from "@prismshadow/rsi-protocol";
import type { BenchmarkStore } from "../benchmarks/store.js";
import type { DiagnosticPolicy } from "../config.js";
import { ConsoleError } from "../http/console-auth.js";
import { overlapsHoldout, taskDigests } from "../project/checks.js";
import { conflict, evaluationPlan, markdown, projectBundle, type EvaluationPlan } from "../project/evaluation.js";
import type { RsiExperimentRow } from "../store/types.js";
import type { SeedSessionEvidence } from "./engine.js";

export type VerificationMode = "evolve" | "observe" | "comparison";

export const DEFAULT_EVAL_CONCURRENCY = 2;
export const MAX_EVAL_CONCURRENCY = 32;

function validConcurrency(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_EVAL_CONCURRENCY) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (parsed >= 1 && parsed <= MAX_EVAL_CONCURRENCY) return parsed;
  }
  return undefined;
}

export function parseEvalConcurrency(raw: unknown, fallback?: number): number | undefined {
  if (raw === undefined) return fallback;
  const parsed = typeof raw === "number" ? validConcurrency(raw) : undefined;
  if (parsed === undefined) {
    throw new ConsoleError(
      400,
      "invalid_request",
      `concurrency must be an integer from 1 to ${MAX_EVAL_CONCURRENCY}.`,
    );
  }
  return parsed;
}

export function resolveEvalConcurrency(
  ctx?: { concurrency?: number; round?: number; experiment?: RsiExperimentRow },
  fallback?: number,
): number {
  const exp = ctx?.experiment;
  const plan = exp
    ? evaluationPlan(exp, ctx?.round ?? exp.currentRound)
    : undefined;
  const state = exp?.state as { concurrency?: unknown; eval_concurrency?: unknown } | undefined;
  return (
    validConcurrency(ctx?.concurrency) ??
    validConcurrency(plan?.concurrency) ??
    validConcurrency(state?.concurrency ?? state?.eval_concurrency) ??
    validConcurrency(fallback) ??
    validConcurrency(process.env.RSI_EXPERIMENT_CONCURRENCY) ??
    validConcurrency(process.env.RSI_EVAL_CONCURRENCY) ??
    validConcurrency(process.env.RSI_HARBOR_CONCURRENCY) ??
    DEFAULT_EVAL_CONCURRENCY
  );
}

export function verificationPolicy(mode: VerificationMode, configured: DiagnosticPolicy) {
  if (mode === "observe" && configured === "require_improvement") {
    throw new ConsoleError(400, "invalid_request", "The server requires diagnostic improvement.");
  }
  return mode === "observe" ? "observe" : configured;
}

export function evidenceDigest(seeds: SeedSessionEvidence[]) {
  return createHash("sha256").update(JSON.stringify(seeds)).digest("hex");
}

/** Recalculate on confirmation. No plan is stored or dispatched by a preview. */
export async function prepareVerification(
  exp: RsiExperimentRow, mode: VerificationMode, policy: DiagnosticPolicy, benchmarks: BenchmarkStore,
  base: { version: BindingVersion; bundle: SkillBundle; strict: boolean; section?: TargetAsset },
  seeds: SeedSessionEvidence[], input: Record<string, unknown>, harness: string, defaultConcurrency?: number,
) {
  const benchmark = await benchmarks.getBenchmarkDetail(exp.projectId, exp.benchmarkId);
  if (exp.benchmarkContentSha256 !== benchmark.content_sha256) conflict();
  if (exp.gatePolicy === "holdout_mean_gt_3pp_v1" &&
      (mode !== "evolve" || policy === "observe" || !base.strict || exp.evalEnvironment !== "target_harness")) {
    throw new ConsoleError(409, "unsupported_capability", "This gate requires strict target evaluation in evolve mode.");
  }
  const split = exp.state.split as EvaluationPlan["split"] | undefined ?? benchmark.split;
  const { diagnostic, holdout } = split;
  const comparison = input.candidate;
  const messages = seeds.flatMap(s => [
    ...s.messages_tail.map(m => m.text),
    ...s.tool_calls.flatMap(t => t.output_preview ? [t.output_preview] : []),
  ]);
  if (mode === "comparison") {
    if (typeof comparison !== "string" || !comparison.trim()) {
      throw new ConsoleError(400, "invalid_request", "A fixed comparison requires candidate text.");
    }
    if (base.section) {
      applyTargetChange(base.section, exp.targetId!, {operation: "replace_text", value: comparison});
    } else projectBundle(base.bundle, comparison);
  } else if (comparison !== undefined || (!benchmark.allow_uneven_split && Math.abs(diagnostic.length - holdout.length) > 1)) {
    throw new ConsoleError(409, "comparison_only", "Use fixed comparison for supplied candidates or uneven splits.");
  } else if (overlapsHoldout({ ...benchmark, split: { ...benchmark.split, ...split } }, messages)) {
    throw new ConsoleError(409, "overlapping_checks", "Holdout overlaps diagnostic or selected evidence.");
  }
  const before = base.section ? extractTargetValue(base.section, exp.targetId!) : markdown(base.bundle);
  if (typeof before !== "string" || (!base.section && !before) || !diagnostic.length || !holdout.length) conflict();
  const harbor = await benchmarks.readHarborConfig(exp.projectId, exp.benchmarkId);
  const tasks = harbor ? await taskDigests(harbor, benchmark.case_ids, benchmark.cases) : undefined;
  const settings = externalSettings(exp);
  // A display estimate for a single revision. Only the Agent decides how many candidates to try.
  const estimated = 2 * (diagnostic.length * (settings.train_runs_per_case ?? exp.runsPerCase) + holdout.length * exp.runsPerCase);
  const budget = { estimated_trials: estimated, dynamic_trials: true, retry_trials: 0, max_trials: estimated };
  const explicitConcurrency = parseEvalConcurrency(
    input.concurrency ?? input.eval_concurrency,
    validConcurrency(exp.state.concurrency ?? exp.state.eval_concurrency) ?? defaultConcurrency,
  );
  const target = { scope: exp.scope ?? "default", target_id: exp.targetId ?? "skill:" + exp.skillName, version: base.version };
  const split_digest = splitDigest(split);
  const origin = benchmark.manifest.origin;
  // Only a fixed release asset is portable. Never publish local paths or arbitrary origin URLs.
  const benchmark_release = origin?.kind === "zip" && origin.ref && /^[a-f0-9]{64}$/.test(origin.ref) &&
    origin.url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/[\w.%+-]+\/[\w.%+-]+\.zip$/i.test(origin.url)
    ? {url:origin.url, sha256:origin.ref} : undefined;
  if (settings.reproduction) {
    if (!explicitConcurrency || explicitConcurrency !== exp.state.concurrency) conflict();
    const reproduction = bindReproduction(settings.reproduction, {
      harness, runtime: exp.runtime, target_id: target.target_id, skill_digest: base.version.digest,
      benchmark_id: exp.benchmarkId, benchmark_digest: benchmark.content_sha256, split_digest,
      algorithm: String(exp.state.algorithm), algorithm_version: String(exp.state.algorithm_version),
      train_runs_per_case: settings.train_runs_per_case, runs_per_case: exp.runsPerCase, concurrency: explicitConcurrency,
    });
    settings.reproduction = reproduction;
  }
  const config = settings.reproduction ?? settings.algorithm_config;
  const train = diagnostic.length * (settings.train_runs_per_case ?? exp.runsPerCase);
  const test = holdout.length * exp.runsPerCase;
  // First improvement estimates one successful update. The cap includes every rejected attempt.
  const trial_budget = config && {
    estimated_train: train * (config.stop_condition === "max_updates" ? 1 + config.max_updates : 2),
    estimated_test: 2 * test,
    max_train: train * (1 + config.max_updates),
    max_test: test * (settings.reproduction?.test_versions === "accepted" &&
      config.stop_condition !== "first_improvement" ? 1 + config.max_updates : 2),
  };
  if (trial_budget) {
    budget.estimated_trials = trial_budget.estimated_train + trial_budget.estimated_test;
    budget.max_trials = trial_budget.max_train + trial_budget.max_test;
  }
  const seedEvidence = evidenceDigest(seeds);
  const id = createHash("sha256").update(JSON.stringify([
    exp.expId, exp.currentRound, exp.sourceId, exp.agentId, target, base.strict, exp.benchmarkContentSha256,
    tasks, split, seedEvidence, exp.runtime, exp.evalEnvironment, exp.state.algorithm, exp.gatePolicy,
    ...(settings.execution ? [settings] : []),
    mode, policy, comparison, exp.runsPerCase, budget,
    ...(mode !== "comparison" && exp.state.algorithm_version ? [exp.state.algorithm_version] : []),
    ...(explicitConcurrency !== undefined ? [explicitConcurrency] : []),
  ])).digest("hex");
  return {
    preview: {
      ...settings,
      ...(trial_budget && {trial_budget}),
      ...(settings.execution ? {
        preflight: readiness(exp.runtime.model_id), runtime: exp.runtime, harness,
        benchmark_digest: benchmark.content_sha256, split_digest, benchmark_release,
      } : {}),
      ...(mode !== "comparison" ? { algorithm: exp.state.algorithm, algorithm_version: exp.state.algorithm_version } : {}),
      plan_id: id, gate_policy: exp.gatePolicy, mode, target, before, benchmark_id: exp.benchmarkId, runs_per_case: exp.runsPerCase,
      ...(explicitConcurrency !== undefined ? { concurrency: explicitConcurrency } : {}),
      diagnostic: diagnostic.length, holdout: holdout.length, ...budget, diagnostic_policy: policy,
      max_model_retries: 0,
    },
  };
}
