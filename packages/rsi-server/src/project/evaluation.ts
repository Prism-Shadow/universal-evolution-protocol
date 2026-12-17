import {
  DOMAIN_NAMES, DOMAIN_STATES, validateAndDecodeSkillBundle, type ProjectExcerpt, type ProjectCatalog, type SkillBundle,
} from "@prismshadow/rsi-protocol";
import type { ExperimentDrivers, ExperimentRoundState, SideEvalOutput, StageSlotName } from "../experiments/engine.js";
import { buildValidatedSkillBundle } from "../experiments/drivers/reference.js";
import { ConsoleError } from "../http/console-auth.js";
import type { RsiExperimentRow } from "../store/types.js";

type Side = "baseline" | "candidate";
type Evaluate = ExperimentDrivers["evaluateSide"];
export type ProjectTarget = ProjectCatalog["targets"][number];

export interface ProjectPlan {
  id: string;
  benchmarkDigest: string;
  taskDigests?: Record<string, string>;
  runtime: import("./lifecycle.js").ProjectLifetime["runtime"];
  split: { diagnostic: string[]; holdout: string[] };
  cwd: string;
  target: ProjectTarget;
  excerpts: ProjectExcerpt[];
  limit: number;
  completed: number;
  /** A supplied proposal is a read-only comparison, never an authorization to publish. */
  comparison?: string;
  partial?: { stage: StageSlotName; baseline: SideEvalOutput[]; candidate: SideEvalOutput[] };
  rolledBack?: boolean;
}

export function projectPlan(exp: RsiExperimentRow) {
  return exp.state.project as ProjectPlan | undefined;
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
export function projectLosses(round: ExperimentRoundState, plan: ProjectPlan) {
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

function combine(parts: SideEvalOutput[]): SideEvalOutput {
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
  return {
    agent_state_version: first.agent_state_version, case_scores: cases, data_coverage: coverage,
    metrics: {
      score: Math.round(cases.reduce((total, c) => total + c.score, 0) / cases.length * 100) / 100,
      cost_usd: sum("cost_usd"), duration_ms: sum("duration_ms"),
      tokens: {
        input: parts.reduce((n, p) => n + p.metrics.tokens.input, 0),
        output: parts.reduce((n, p) => n + p.metrics.tokens.output, 0),
      },
    },
  };
}

/**
 * Only project runs opt into single-case dispatch. A pause drains a submitted case (both
 * versions for holdout). A crashed in-flight request remains failed for manual reconciliation.
 */
export async function evaluateProject(
  driver: Evaluate,
  ctx: Pick<Parameters<Evaluate>[0], "experiment" | "source" | "cases">,
  round: ExperimentRoundState,
  stage: "diagnose_eval" | "propose" | "holdout_eval",
  pause: () => boolean,
  emit: (event: string, data: Record<string, unknown>) => void,
): Promise<Partial<Record<Side, SideEvalOutput>>> {
  const { experiment: exp, cases } = ctx;
  const plan = projectPlan(exp)!;
  const splitName = stage === "holdout_eval" ? "holdout" : "diagnostic";
  const sides: Side[] = stage === "holdout_eval" ? ["baseline", "candidate"]
    : stage === "diagnose_eval" ? ["baseline"] : ["candidate"];
  const partial = plan.partial ??= { stage, baseline: [], candidate: [] };
  const count = partial[sides[0]!].length;
  if (partial.stage !== stage || count > cases.length || sides.some(side => partial[side].length !== count)) conflict();
  const diag = round.diagnostic_baseline?.case_scores.length ?? 0;
  const previous = stage === "diagnose_eval" ? 0 : stage === "propose" ? diag : 2 * diag;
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
    check(round.candidate_binding?.change.value, round.candidate_hash);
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
      const part = await driver({
        ...ctx, cases: [item], splitName, round: round.round, side, skillBundle: bundle,
        baseBinding: round.base_binding, baseAsset: round.base_asset,
        ...(side === "candidate" ? { candidateBinding: round.candidate_binding } : {}),
      });
      const result = validate(part, side, item.case_id);
      partial[side].push(part);
      plan.completed += exp.runsPerCase;
      emit("case.completed", { round: round.round, stage, side, case_id: item.case_id, score: result.score });
    }));
    for (const job of jobs) if (job.status === "rejected") throw job.reason;
  }
  const results: Partial<Record<Side, SideEvalOutput>> = {};
  for (const side of sides) results[side] = combine(partial[side]);
  delete plan.partial;
  return results;
}
