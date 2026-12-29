import { createHash } from "node:crypto";
import { externalSettings } from "./external.js";
import { applyTargetChange, extractTargetValue, type BindingVersion, type SkillBundle, type TargetAsset } from "@prismshadow/rsi-protocol";
import type { BenchmarkStore } from "../benchmarks/store.js";
import type { DiagnosticPolicy } from "../config.js";
import { ConsoleError } from "../http/console-auth.js";
import { overlapsHoldout, taskDigests } from "../project/checks.js";
import { conflict, evaluationPlan, markdown, projectBundle, trialBudget, type EvaluationPlan } from "../project/evaluation.js";
import { MAX_MODEL_RETRIES, type TrainingSelection } from "../project/recovery.js";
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
  seeds: SeedSessionEvidence[], input: Record<string, unknown>, selection: TrainingSelection,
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
  const budget = settings.execution ? {
    retry_trials: 0,
    max_trials: 2 * (diagnostic.length * settings.train_runs_per_case + holdout.length * exp.runsPerCase),
  } : trialBudget(split, exp.runsPerCase, mode !== "comparison");
  const explicitConcurrency = parseEvalConcurrency(
    input.concurrency ?? input.eval_concurrency,
    validConcurrency(exp.state.concurrency ?? exp.state.eval_concurrency),
  );
  const target = { scope: exp.scope ?? "default", target_id: exp.targetId ?? "skill:" + exp.skillName, version: base.version };
  const seedEvidence = evidenceDigest(seeds);
  const requireRuntimeEvidence = process.env.RSI_CODEX_DEMO === "1" && exp.gatePolicy === "holdout_mean_gt_3pp_v1";
  const expectedModel = requireRuntimeEvidence ? process.env.RSI_CODEX_DEMO_EXPECTED_MODEL : undefined;
  if (requireRuntimeEvidence && (!expectedModel || !/^[a-zA-Z0-9._:/-]{1,128}$/.test(expectedModel))) {
    throw new ConsoleError(409, "unsupported_capability", "Configure the expected provider model before verification.");
  }
  const id = createHash("sha256").update(JSON.stringify([
    exp.expId, exp.currentRound, exp.sourceId, exp.agentId, target, base.strict, exp.benchmarkContentSha256,
    tasks, split, seedEvidence, exp.runtime, exp.evalEnvironment, exp.state.algorithm, exp.gatePolicy,
    ...(settings.execution ? [settings] : []),
    mode, policy, comparison, exp.runsPerCase, budget,
    ...(requireRuntimeEvidence ? ["codex_runtime_evidence_v2", expectedModel] : []),
    ...(mode !== "comparison" && exp.state.algorithm_version ? [exp.state.algorithm_version] : []),
    ...(mode !== "comparison" && selection === "aggregate" ? [selection] : []),
    ...(explicitConcurrency !== undefined ? [explicitConcurrency] : []),
  ])).digest("hex");
  const plan: EvaluationPlan = {
    id, gatePolicy: exp.gatePolicy, benchmarkDigest: benchmark.content_sha256, taskDigests: tasks, split, target, evidenceDigest: seedEvidence,
    limit: budget.max_trials, completed: 0, trials: [],
    ...(requireRuntimeEvidence ? { requireRuntimeEvidence, expectedModel } : {}),
    ...(explicitConcurrency !== undefined ? { concurrency: explicitConcurrency } : {}),
    ...(typeof comparison === "string" ? { comparison } : { recovery: { policy, selection, attempts: [], retries: [] } }),
  };
  return {
    plan,
    preview: {
      ...settings,
      ...(mode !== "comparison" ? { algorithm: exp.state.algorithm, algorithm_version: exp.state.algorithm_version } : {}),
      ...(expectedModel ? { expected_model: expectedModel } : {}),
      plan_id: id, gate_policy: exp.gatePolicy, mode, target, before, benchmark_id: exp.benchmarkId, runs_per_case: exp.runsPerCase,
      ...(explicitConcurrency !== undefined ? { concurrency: explicitConcurrency } : {}),
      diagnostic: diagnostic.length, holdout: holdout.length, ...budget, diagnostic_policy: plan.recovery?.policy,
      max_model_retries: !settings.execution && plan.recovery ? MAX_MODEL_RETRIES : 0,
    },
  };
}
