import type { ProjectExcerpt, ProjectCatalog, SkillBundle } from "@prismshadow/rsi-protocol";
import type { ExperimentRoundState, SideEvalOutput, StageSlotName } from "../experiments/engine.js";
import { buildValidatedSkillBundle } from "../experiments/skill-bundle.js";
import { ConsoleError } from "../http/console-auth.js";
import type { RsiExperimentRow } from "../store/types.js";
import type { ProjectRecovery } from "./recovery.js";
import type { TrialRecord, EvaluationFailure } from "./trial-ledger.js";

type Side = "baseline" | "candidate";
export type ProjectTarget = ProjectCatalog["targets"][number];

/** The approved trial budget and frozen inputs belong to one run, independent of its UI. */
export interface EvaluationPlan {
  gatePolicy?: RsiExperimentRow["gatePolicy"];
  requireRuntimeEvidence?: boolean;
  expectedModel?: string;
  concurrency?: number;
  id: string;
  benchmarkDigest: string;
  taskDigests?: Record<string, string>;
  /** Fingerprint the approved Console evidence. Do not copy sessions into a plan. */
  evidenceDigest?: string;
  split: { diagnostic: string[]; holdout: string[] };
  target: Pick<ProjectTarget, "scope" | "target_id" | "version">;
  limit: number;
  completed: number;
  trials?: TrialRecord[];
  evaluationFailure?: EvaluationFailure;
  /** Absent for fixed comparisons and pre-recovery plans. Never expand a confirmed budget. */
  recovery?: ProjectRecovery;
  /** A supplied proposal is a read-only comparison, never an authorization to publish. */
  comparison?: string;
  partial?: { stage: StageSlotName; baseline: SideEvalOutput[]; candidate: SideEvalOutput[] };
}

export interface ProjectPlan extends EvaluationPlan {
  worktreeId?: string;
  range?: "directory" | "tree";
  cwd: string;
  target: ProjectTarget;
  excerptRefs?: Pick<ProjectExcerpt, "session_id" | "turn" | "digest">[];
  excerpts: ProjectExcerpt[];
  runtime: import("./lifecycle.js").ProjectLifetime["runtime"];
  algorithm?: string;
  algorithmVersion?: string;
  requestedAlgorithm?: string;
  rolledBack?: boolean;
}

export function projectPlan(exp: RsiExperimentRow) {
  return exp.state?.project as ProjectPlan | undefined;
}

/** A Console plan grants no project access. Only the dedicated project adapter can bind a cwd. */
export function evaluationPlan(exp: RsiExperimentRow, round = exp.currentRound): EvaluationPlan | undefined {
  return projectPlan(exp) ?? (exp.state?.verifications as Record<string, EvaluationPlan> | undefined)?.[round];
}

export function trialBudget(split: EvaluationPlan["split"], runs: number, canRetry: boolean) {
  const retry_trials = canRetry ? split.diagnostic.length * runs : 0;
  return { retry_trials, max_trials: 2 * (split.diagnostic.length + split.holdout.length) * runs + retry_trials };
}

/** A saved project authorizes V0, one candidate and two independent test arms. */
export function projectTrialBudget(split: EvaluationPlan["split"], runs: number) {
  const { max_trials } = trialBudget(split, runs, false);
  const max_test = 2 * split.holdout.length * runs;
  const max_train = max_trials - max_test;
  return {
    dynamic_trials: false, estimated_trials: max_trials, max_trials,
    trial_budget: { estimated_train: max_train, estimated_test: max_test, max_train, max_test },
  };
}

/** Every scored attempt counts. Unused retry capacity is not missing evidence. */
export function projectComplete(plan: EvaluationPlan, runs: number) {
  const attempts = plan.recovery?.attempts.length ?? 1;
  const { max_trials } = trialBudget(plan.split, runs, !!plan.recovery);
  const used = trialBudget(plan.split, runs, attempts === 2).max_trials;
  return (attempts === 1 || attempts === 2) && plan.limit === max_trials && plan.completed === used;
}

export function runtimeEvidenceIssue(plan: EvaluationPlan | undefined, expected: RsiExperimentRow["runtime"]) {
  if (!plan?.requireRuntimeEvidence) return;
  const calls = plan.recovery?.calls?.filter(call => call.outcome === "ok") ?? [];
  if (!calls.some(c => c.stage === "diagnose") || !calls.some(c => c.stage === "propose")) return "runtime_unconfirmed";
  return recordedRuntimeIssue(plan, expected);
}

// 修复前只有训练基线；最终证明仍需上面的教师诊断与提案回执。
export function recordedRuntimeIssue(plan: EvaluationPlan, expected: RsiExperimentRow["runtime"]) {
  if (!plan.expectedModel) return "runtime_unconfirmed";
  const trials = plan.trials ?? [];
  const calls = plan.recovery?.calls?.filter(call => call.outcome === "ok") ?? [];
  const observations = [...trials.flatMap(t => [t.runtime_evidence, t.grader_runtime]), ...calls.map(c => c.runtime_evidence)];
  if (trials.some(t => t.runtime_evidence && t.runtime_evidence.session_id !== t.session_id) ||
      observations.some(r => r && (r.requested_model !== expected.model_id || r.requested_effort !== expected.thinking ||
        r.expected_model !== plan.expectedModel || (r.observed_model != null && r.observed_model !== plan.expectedModel) ||
        (r.observed_effort != null && r.observed_effort !== expected.thinking)))) return "runtime_mismatch";
  if (!trials.length || trials.length !== plan.completed ||
      observations.some(r => !r || !r.session_id || !r.image_id || r.source !== "response.completed" || !r.observed_model || !r.observed_effort)) {
    return "runtime_unconfirmed";
  }
  if (new Set(observations.map(r => r!.session_id)).size !== observations.length ||
      new Set(observations.map(r => r!.image_id)).size !== 1) return "runtime_mismatch";
}

export function markdown(bundle?: SkillBundle | null) {
  return bundle?.files.find(f => f.rel_path === "SKILL.md" && f.encoding === "utf8")?.content;
}

/** Preserve all sibling files. External text and model proposals go through the same validator. */
export function projectBundle(base: SkillBundle, text: string) {
  return buildValidatedSkillBundle(base.name, base.files.map(f =>
    f.rel_path === "SKILL.md" ? { rel_path: "SKILL.md", encoding: "utf8", content: text } : f), base);
}

export function conflict(): never {
  throw new ConsoleError(409, "project_changed", "Recheck the selected Skill, evidence, benchmark and budget.");
}

/** Recheck every finished pair, even if a subsequent trial failed before proof issuance. */
export function projectLosses(round: ExperimentRoundState, plan: Pick<EvaluationPlan, "partial">) {
  const losses: Array<{ split: "diagnostic" | "holdout"; case_id: string; baseline_score: number; candidate_score: number }> = [];
  for (const split of ["diagnostic", "holdout"] as const) {
    const pairs = (side: Side) => round[`${split}_${side}` as const]?.case_scores ??
      (plan.partial?.stage === (split === "holdout" ? "holdout_eval" : "propose")
        ? plan.partial[side].flatMap(part => part.case_scores) : []);
    const before = new Map(pairs("baseline").map(item => [item.case_id, item.score]));
    for (const item of pairs("candidate")) {
      const base = before.get(item.case_id);
      if (base !== undefined && item.score < base) {
        losses.push({ split, case_id: item.case_id, baseline_score: base, candidate_score: item.score });
      }
    }
  }
  return losses;
}
