import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ConsoleError } from "../http/console-auth.js";
import type { RsiExperimentRow } from "../store/types.js";
import { externalReport, withinProjectBudget, type ExternalRecord } from "./external.js";
import { configured, splitDigest } from "./reproduction.js";
import { externalPrompt } from "./external-prompt.js";
import type { prepareVerification } from "./verification.js";

// Release pin for the shipped external handoff client; never resolve a user's installed Skill here.
const handoffSkill = {
  source: "skills/uep", version: "1", files: ["SKILL.md", "scripts/commands.mjs", "scripts/uep.mjs"],
  digest: "6f181da4df1747f1507d566fc30547ebd741f7fc090de51c601b71931be549cc",
} as const;

export interface Handoff {
  execution?: "external";
  external?: ExternalRecord;
  resumed?: true;
  diagnostic_policy?: import("../config.js").DiagnosticPolicy;
  handoff_skill: Omit<typeof handoffSkill,"digest"> & {digest:string};
  handoff_id: string;
  canvas_id: string;
  exp_id: string;
  round: number;
  plan_id: string;
  owner: string;
  expires_at: string;
  status: "pending" | "authorized" | "claimed" | "revoked";
  prompt: string;
  estimated_trials?: number;
  dynamic_trials?: boolean;
  max_trials?: number;
  executor_concurrency?: number;
  default_schedule?: import("./evaluator-profile.js").DefaultSchedule;
  algorithm_config?: import("./reproduction.js").AlgorithmConfig;
  reproduction?: import("./reproduction.js").Reproduction;
  trial_budget?: Parameters<typeof externalPrompt>[0]["trial_budget"];
  concurrency?: number;
  claimed_at?: string;
  executor?: string;
}

export function handoffFor(row: RsiExperimentRow, round: number) {
  return (row.state.handoffs as Record<number, Handoff> | undefined)?.[round];
}

// The signed claim deadline stays fixed. A claimed external evaluation can span many hours.
export const EXTERNAL_CLAIM_TTL_MS = 24 * 60 * 60_000;

export function activeUntil(item: Handoff) {
  return item.external && item.claimed_at
    ? new Date(Date.parse(item.claimed_at) + EXTERNAL_CLAIM_TTL_MS).toISOString()
    : item.expires_at;
}

function active(item: Handoff, now: Date, row?: RsiExperimentRow) {
  // Pre-upgrade project handoffs lacked a fixed budget. Reissue and require
  // authorization again, preserving any previously admitted work.
  if (row?.state.project && (!item.external || item.max_trials !== item.external.inputs.max_trials ||
      item.dynamic_trials !== false || item.estimated_trials !== item.max_trials ||
      !isDeepStrictEqual(item.trial_budget, item.external.inputs.trial_budget) ||
      !withinProjectBudget(row, item.external))) return false;
  const skill = item.handoff_skill;
  // A claimed pre-upgrade run must still use its original, exactly pinned client.
  const previousClaim = item.status === "claimed" && !!item.claimed_at && !item.external?.inputs.algorithm_config &&
    skill?.digest === "77cf867e0588a39f740c0b2eaf7b05ce318e644fe5604816aa8fff0017464c0a";
  return !!item.external && skill?.source === handoffSkill.source && skill.version === handoffSkill.version &&
    (skill.digest === handoffSkill.digest || previousClaim) && JSON.stringify(skill.files) === JSON.stringify(handoffSkill.files) &&
    item.status !== "revoked" && Date.parse(activeUntil(item)) > now.getTime();
}

// Read the same deadline for console views and the executor. An expired claim
// stops further reporting but cannot invalidate an already completed result.
export function isExpired(item: Handoff | undefined, now: Date, row?: RsiExperimentRow) {
  return !!item?.external && !item.external.completed && item.status !== "revoked" && !active(item, now, row);
}

export function handoffReport(row: RsiExperimentRow, item: Handoff, now: Date, review: boolean) {
  if (!item.external || (!item.executor && !item.resumed)) return;
  const result = externalReport(row, item.external, review);
  if (isExpired(item, now, row)) return { ...result, status: "expired" };
  return !item.executor && item.status !== "revoked" ? { ...result, status: item.status } : result;
}

export function requireActive(item: Handoff, now: Date, row?: RsiExperimentRow) {
  if (!active(item, now, row)) {
    throw new ConsoleError(409, "handoff_inactive", "交接已失效，请重新核对计划。");
  }
}

export function makeHandoff(row: RsiExperimentRow, preview: Awaited<ReturnType<typeof prepareVerification>>["preview"] & Pick<Handoff,"executor_concurrency"|"default_schedule">,
  canvas: string, owner: string, now: Date, harness: string,
  evidence: { session_id: string; digest: string; stored_revision?: number; record_count: number;
    recent_tool_calls?: number; recent_tool_errors?: number; gaps?: Array<{ domain: string; reason: string }> }[] = []) {
  if (preview.execution !== "external" || preview.mode !== "evolve" || !preview.train_runs_per_case ||
      row.evalEnvironment !== "target_harness" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(canvas)) {
    throw new ConsoleError(409, "unsupported_capability", "请选择外部 Agent、优化目标和独立测试集。");
  }
  const limits = {
    ...(preview.executor_concurrency && {executor_concurrency:preview.executor_concurrency}),
    ...(preview.default_schedule && {default_schedule:preview.default_schedule}),
    ...(preview.algorithm_config && {algorithm_config:preview.algorithm_config}),
    ...(preview.trial_budget && {trial_budget:preview.trial_budget,max_trials:preview.max_trials}),
  };
  const id = randomBytes(16).toString("hex");
  const split = row.state.split as { diagnostic: string[]; holdout: string[] };
  if (!configured(row.runtime.model_id)) {
    throw new ConsoleError(409, "student_unresolved", "请先确认被测 Agent 的实际模型，再生成交接。");
  }
  const { version, scope, target_id } = preview.target;
  const inputs = {
    handoff_id: id, canvas_id: canvas, exp_id: row.expId, round: row.currentRound, plan_id: preview.plan_id,
    harness, provider: row.runtime.provider, skill_name: row.skillName, source_id: row.sourceId, scope, target_id, binding_id: version.binding_id, generation: version.generation,
    digest: version.digest, benchmark_id: row.benchmarkId, benchmark_digest: row.benchmarkContentSha256,
    ...(preview.benchmark_release ? {benchmark_release: preview.benchmark_release} : {}),
    split_digest: splitDigest(split), training: preview.diagnostic, test: preview.holdout, algorithm: preview.algorithm,
    algorithm_version: preview.algorithm_version, student: row.runtime.model_id, thinking: row.runtime.thinking,
    harness_version: preview.harness_version ?? preview.reproduction?.harness_version,
    ...limits,
    ...(preview.reproduction ? { reproduction:preview.reproduction } : {}),
    grader: preview.reproduction?.grader ?? "benchmark", runtime: row.evalEnvironment, gate_policy: row.gatePolicy,
    concurrency: preview.concurrency, estimated_trials: preview.estimated_trials, dynamic_trials: preview.dynamic_trials,
    ...(evidence.length ? { seed_evidence: evidence } : {}),
    handoff_skill: handoffSkill, execution: "external" as const,
    train_runs_per_case: preview.train_runs_per_case, runs_per_case: row.runsPerCase,
  };
  return {
    handoff_skill: handoffSkill, handoff_id: id, canvas_id: canvas, exp_id: row.expId, round: row.currentRound,
    plan_id: preview.plan_id, owner, status: "pending", execution: "external", prompt: externalPrompt(inputs),
    ...limits, dynamic_trials: preview.dynamic_trials, ...(preview.reproduction && {reproduction:preview.reproduction}), diagnostic_policy: preview.diagnostic_policy,
    external: { before: preview.before, inputs, trials: {} }, estimated_trials: preview.estimated_trials,
    concurrency: preview.concurrency, expires_at: new Date(now.getTime() + 30 * 60_000).toISOString(),
  } satisfies Handoff;
}
