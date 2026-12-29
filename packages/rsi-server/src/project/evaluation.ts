import {
  applyTargetChange, DOMAIN_NAMES, DOMAIN_STATES, validateAndDecodeSkillBundle, type ProjectExcerpt, type ProjectCatalog, type SkillBundle,
} from "@prismshadow/rsi-protocol";
import type { ExperimentDrivers, ExperimentRoundState, SideEvalOutput, StageSlotName } from "../experiments/engine.js";
import { buildValidatedSkillBundle } from "../experiments/drivers/reference.js";
import { ConsoleError } from "../http/console-auth.js";
import type { RsiExperimentRow } from "../store/types.js";
import type { ProjectRecovery } from "./recovery.js";
import {
  evaluationUnconfirmed, interrupted, trialRecorder, TrialError, type TrialRecord, type EvaluationFailure, type TrialScope,
} from "./trial-ledger.js";

type Side = "baseline" | "candidate";
type Evaluate = ExperimentDrivers["evaluateSide"];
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

export class PauseRequested extends Error {}

function combine(parts: SideEvalOutput[], raw: boolean): SideEvalOutput {
  const first = parts[0]!;
  const coverage = { ...first.data_coverage, domains: { ...first.data_coverage.domains } };
  // Several drivers reuse identical counter objects across domains. Sum each independently.
  for (const domain of DOMAIN_NAMES) coverage.domains[domain] = { ...coverage.domains[domain] };
  for (const part of parts.slice(1)) {
    const other = part.data_coverage;
    coverage.sessions += other.sessions;
    coverage.excluded_sessions += other.excluded_sessions;
    for (const domain of DOMAIN_NAMES) for (const state of DOMAIN_STATES) {
      coverage.domains[domain][state] += other.domains[domain][state];
    }
  }
  const sum = (field: "cost_usd" | "duration_ms") => parts.every(p => p.metrics[field] != null)
    ? parts.reduce((total, p) => total + p.metrics[field]!, 0) : null;
  const cases = parts.flatMap(p => p.case_scores);
  if (raw) for (const item of cases) {
    item.score = item.runs.reduce((sum, run) => sum + run.score, 0) / item.runs.length;
  }
  const mean = cases.reduce((total, c) => total + c.score, 0) / cases.length;
  return {
    agent_state_version: first.agent_state_version, case_scores: cases, data_coverage: coverage,
    metrics: {
      score: raw ? mean : Math.round(mean * 100) / 100,
      cost_usd: sum("cost_usd"), duration_ms: sum("duration_ms"),
      tokens: {
        input: parts.reduce((n, p) => n + p.metrics.tokens.input, 0),
        output: parts.reduce((n, p) => n + p.metrics.tokens.output, 0),
      },
    },
  };
}

/**
 * Only confirmed plans opt into single-case dispatch. A pause drains a submitted case (both
 * versions for holdout). A crashed in-flight request remains failed for manual reconciliation.
 */
export async function evaluateProject(
  driver: Evaluate,
  ctx: Pick<Parameters<Evaluate>[0], "experiment" | "source" | "cases" | "concurrency">,
  round: ExperimentRoundState,
  stage: "diagnose_eval" | "propose" | "holdout_eval",
  pause: () => boolean,
  emit: (event: string, data: Record<string, unknown>) => void,
): Promise<Partial<Record<Side, SideEvalOutput>>> {
  const { experiment: exp, cases } = ctx;
  const plan = evaluationPlan(exp, round.round)!;
  if (plan.gatePolicy !== undefined && plan.gatePolicy !== exp.gatePolicy) conflict();
  const splitName = stage === "holdout_eval" ? "holdout" : "diagnostic";
  const sides: Side[] = stage === "holdout_eval" ? ["baseline", "candidate"]
    : stage === "diagnose_eval" ? ["baseline"] : ["candidate"];
  const partial = plan.partial ??= { stage, baseline: [], candidate: [] };
  const count = partial[sides[0]!].length;
  if (partial.stage !== stage || count > cases.length || sides.some(side => partial[side].length !== count)) conflict();
  const diag = round.diagnostic_baseline?.case_scores.length ?? 0;
  const priorCandidates = plan.recovery?.attempts.length ?? (stage === "holdout_eval" ? 1 : 0);
  const previous = stage === "diagnose_eval" ? 0 : (1 + priorCandidates) * diag;
  if (plan.completed !== (previous + count * sides.length) * exp.runsPerCase) conflict();
  const check = (bundle: unknown, digest?: string) => {
    const decoded = validateAndDecodeSkillBundle(bundle);
    if (!decoded.ok || decoded.name !== exp.skillName || decoded.content_sha256 !== digest) conflict();
  };
  if (round.base_hash !== plan.target.version.digest || round.base_binding?.digest !== round.base_hash) conflict();
  check(round.base_bundle, round.base_hash);
  check(round.base_asset?.body, round.base_hash);
  if (sides.includes("candidate")) {
    if (round.candidate_binding?.candidate_digest !== round.candidate_hash) conflict();
    check(round.candidate_bundle, round.candidate_hash);
    const candidate = round.candidate_binding;
    if (exp.operation === "replace_text") {
      // A section change carries only replacement text. Verify the complete
      // reconstructed bundle against the candidate used for every trial.
      if (!round.base_asset || !candidate || candidate.change.operation !== "replace_text" ||
          candidate.target_id !== plan.target.target_id || candidate.target_id !== exp.targetId ||
          candidate.binding_id !== plan.target.version.binding_id || candidate.base.digest !== round.base_hash ||
          candidate.base.generation !== plan.target.version.generation) conflict();
      const updated = applyTargetChange(round.base_asset, candidate.target_id, candidate.change);
      check(updated.body, round.candidate_hash);
    } else check(candidate?.change.value, round.candidate_hash);
  }
  function validate(part: SideEvalOutput, side: Side, id: string) {
    const result = part.case_scores[0];
    const { sessions, excluded_sessions, domains } = part.data_coverage;
    if (part.agent_state_version !== (side === "baseline" ? round.base_hash : round.candidate_hash) ||
        part.case_scores.length !== 1 || result?.case_id !== id || result.runs.length !== exp.runsPerCase ||
        sessions !== exp.runsPerCase || excluded_sessions !== 0) conflict();
    for (const key of DOMAIN_NAMES) {
      const counts = DOMAIN_STATES.map(state => domains[key][state]);
      if (counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
          counts.reduce((total, n) => total + n, 0) !== sessions) conflict();
    }
    return result;
  }
  for (const side of sides) {
    partial[side].forEach((part, i) => validate(part, side, cases[i]!.case_id));
  }
  for (const item of cases.slice(count)) {
    if (pause()) throw new PauseRequested();
    if (plan.completed + sides.length * exp.runsPerCase > plan.limit) conflict();
    const jobs = await Promise.allSettled(sides.map(async side => {
      const bundle = side === "baseline" ? round.base_bundle : round.candidate_bundle;
      if (!bundle) conflict();
      const selected = plan.recovery?.attempts.findIndex(a => a.candidate_hash === bundle.content_sha256) ?? -1;
      const scope: TrialScope = { case_id: item.case_id, split: splitName, side, version: bundle.content_sha256,
        attempt: side === "baseline" ? 0 : stage === "propose" ? priorCandidates + 1 : Math.max(1, selected + 1) };
      const record = trialRecorder(plan, scope, emit);
      let reported = false;
      let recordedFailure: TrialRecord["failure"];
      const part = await driver({
        ...ctx, cases: [item], splitName, round: round.round, side, skillBundle: bundle,
        baseBinding: round.base_binding, baseAsset: round.base_asset,
        onTrial: observation => {
          reported = true;
          const trial = record(observation);
          recordedFailure ??= trial?.failure;
        },
        ...(side === "candidate" ? { candidateBinding: round.candidate_binding } : {}),
      }).catch((err: unknown) => {
        const lost = evaluationUnconfirmed(err);
        const stop = pause();
        if (err instanceof TrialError || lost || recordedFailure) {
          const exit = err instanceof TrialError ? err.exitCode : undefined;
          const reason = err instanceof TrialError ? err.reason : lost ? "evaluation_unconfirmed" : recordedFailure!;
          plan.evaluationFailure = { ...scope, reason,
            stop_requested: stop, ...(exit !== undefined ? { exit_code: exit } : {}) };
          // Preserve the original error, including when an interrupt followed a user request.
          if (stop && interrupted(exit)) {
            for (const row of plan.trials ?? []) {
              if (row.case_id === scope.case_id && row.version === scope.version && row.side === side &&
                  row.split === splitName && row.attempt === scope.attempt && row.status === "invalid" &&
                  (row.failure === "execution_failed" || row.failure === "incomplete_result")) row.status = "interrupted";
            }
          }
          // Never submit an uncertain evaluation again on resume.
          if (lost || (stop && interrupted(exit))) throw new PauseRequested("evaluation_unconfirmed");
        }
        throw err;
      });
      const result = validate(part, side, item.case_id);
      // Legacy/custom evaluators may only return a complete case.
      if (!reported) for (const run of result.runs) record({
        trial_id: run.run_id ?? run.session_id, session_id: run.session_id,
        score: run.score, duration_ms: run.duration_ms, evidence_digest: run.target_run?.target_evidence_sha256,
      });
      if (exp.gatePolicy === "holdout_mean_gt_3pp_v1") {
        const records = plan.trials?.filter(t => t.split === splitName && t.side === side &&
          t.case_id === item.case_id && t.attempt === scope.attempt);
        if (records?.length !== exp.runsPerCase || result.runs.some(run => !records.some(t =>
          t.status === "scored" && t.version === scope.version && t.session_id === run.session_id &&
          t.trial_id === run.run_id && t.score === run.score && t.evidence_digest === run.target_run?.target_evidence_sha256))) conflict();
      }
      partial[side].push(part);
      plan.completed += exp.runsPerCase;
      emit("case.completed", { round: round.round, stage, side, case_id: item.case_id, score: result.score,
        ...(stage === "propose" && plan.recovery ? { attempt: priorCandidates + 1 } : {}) });
    }));
    for (const job of jobs) if (job.status === "rejected") throw job.reason;
  }
  const results: Partial<Record<Side, SideEvalOutput>> = {};
  for (const side of sides) results[side] = combine(partial[side], exp.gatePolicy === "holdout_mean_gt_3pp_v1" && splitName === "holdout");
  delete plan.partial;
  return results;
}
