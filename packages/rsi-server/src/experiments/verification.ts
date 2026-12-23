import { createHash } from "node:crypto";
import type { BindingVersion, SkillBundle } from "@prismshadow/rsi-protocol";
import type { BenchmarkStore } from "../benchmarks/store.js";
import type { DiagnosticPolicy } from "../config.js";
import { ConsoleError } from "../http/console-auth.js";
import { overlapsHoldout, taskDigests } from "../project/checks.js";
import { conflict, markdown, projectBundle, trialBudget, type EvaluationPlan } from "../project/evaluation.js";
import { MAX_MODEL_RETRIES } from "../project/recovery.js";
import type { RsiExperimentRow } from "../store/types.js";
import type { SeedSessionEvidence } from "./engine.js";

export type VerificationMode = "evolve" | "observe" | "comparison";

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
  base: { version: BindingVersion; bundle: SkillBundle; strict: boolean },
  seeds: SeedSessionEvidence[], input: Record<string, unknown>,
) {
  const benchmark = await benchmarks.getBenchmarkDetail(exp.projectId, exp.benchmarkId);
  if (exp.benchmarkContentSha256 !== benchmark.content_sha256) conflict();
  const split = exp.state.split as EvaluationPlan["split"] | undefined ?? benchmark.split;
  const { diagnostic, holdout } = split;
  const comparison = input.candidate;
  const messages = seeds.flatMap(s => [
    ...s.messages_tail.map(m => m.text),
    ...s.tool_calls.flatMap(t => t.output_preview ? [t.output_preview] : []),
  ]);
  if (mode === "comparison") {
    if (typeof comparison !== "string" || !comparison.trim()) {
      throw new ConsoleError(400, "invalid_request", "Fixed comparisons require a complete SKILL.md.");
    }
    projectBundle(base.bundle, comparison);
  } else if (comparison !== undefined || Math.abs(diagnostic.length - holdout.length) > 1) {
    throw new ConsoleError(409, "comparison_only", "Use fixed comparison for supplied candidates or uneven splits.");
  } else if (overlapsHoldout({ ...benchmark, split: { ...benchmark.split, ...split } }, messages)) {
    throw new ConsoleError(409, "overlapping_checks", "Holdout overlaps diagnostic or selected evidence.");
  }
  const before = markdown(base.bundle);
  if (!before || !diagnostic.length || !holdout.length) conflict();
  const harbor = await benchmarks.readHarborConfig(exp.projectId, exp.benchmarkId);
  const tasks = harbor ? await taskDigests(harbor, benchmark.case_ids, benchmark.cases) : undefined;
  const budget = trialBudget(split, exp.runsPerCase, mode !== "comparison");
  const target = { scope: exp.scope ?? "default", target_id: exp.targetId ?? "skill:" + exp.skillName, version: base.version };
  const seedEvidence = evidenceDigest(seeds);
  const id = createHash("sha256").update(JSON.stringify([
    exp.expId, exp.currentRound, exp.sourceId, exp.agentId, target, base.strict, exp.benchmarkContentSha256,
    tasks, split, seedEvidence, exp.runtime, exp.evalEnvironment, exp.state.algorithm, exp.gatePolicy,
    mode, policy, comparison, exp.runsPerCase, budget,
  ])).digest("hex");
  const plan: EvaluationPlan = {
    id, benchmarkDigest: benchmark.content_sha256, taskDigests: tasks, split, target, evidenceDigest: seedEvidence,
    limit: budget.max_trials, completed: 0, trials: [],
    ...(typeof comparison === "string" ? { comparison } : { recovery: { policy, attempts: [], retries: [] } }),
  };
  return {
    plan,
    preview: {
      plan_id: id, mode, target, before, benchmark_id: exp.benchmarkId, runs_per_case: exp.runsPerCase,
      diagnostic: diagnostic.length, holdout: holdout.length, ...budget, diagnostic_policy: plan.recovery?.policy,
      max_model_retries: plan.recovery ? MAX_MODEL_RETRIES : 0,
    },
  };
}
