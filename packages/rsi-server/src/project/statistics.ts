import { repeatStatistics } from "../experiments/diagnostic-feedback.js";
import type { ExperimentRoundState, SideEvalOutput } from "../experiments/engine.js";
import { usageTotals } from "../experiments/usage.js";
import type { EvaluationPlan } from "./evaluation.js";
import type { TrialRecord } from "./trial-ledger.js";

/** Historical Console rounds have validated sides but no per-trial ledger. */
export type ReportPlan = Pick<EvaluationPlan, "split" | "trials" | "partial" | "recovery" | "evaluationFailure" | "comparison"> &
  { target?: { version: { digest: string } } };
type Split = TrialRecord["split"];
type Case = SideEvalOutput["case_scores"][number];
type Version = { attempt: number; digest: string; round?: ExperimentRoundState };

function describeCase(item: Case | undefined, records: TrialRecord[], repeats: number) {
  const valid = records.filter(t => t.status === "scored" && t.score !== null);
  const failures = records.flatMap(t => t.failure ? [t.failure] : []);
  const partial = {
    scores: valid.map(t => t.unrounded_score ?? t.score!), failures, statistics: null,
  };
  // Audit rows can include scores observed before a job or integrity check failed.
  // Only a validated side or its completed-case checkpoint can enter a comparison.
  if (!item) return { ...partial, source: records.length ? "ledger" : "missing" };
  const runs = item.runs;
  const bySession = new Map(valid.map(t => [t.session_id, t]));
  if (runs.length !== repeats || new Set(runs.map(r => r.session_id)).size !== repeats ||
      runs.some(r => !r.session_id || !Number.isFinite(r.score) || r.score < 0 || r.score > 100) ||
      (records.length && (records.length !== repeats || bySession.size !== repeats ||
        runs.some(r => bySession.get(r.session_id)?.score !== r.score)))) {
    return { ...partial, source: "conflict" };
  }
  const raw = runs.map(r => bySession.get(r.session_id)?.unrounded_score);
  const scores = runs.map((r, i) => raw[i] ?? r.score);
  // Older drivers can report 100 after rounding a near miss. Do not invent full credit.
  const known = !runs.some((r, i) => raw[i] == null && r.score === 100);
  const perfect = known ? scores.filter(s => s === 100).length : null;
  const summary = repeatStatistics(scores);
  return {
    scores, failures, source: "case",
    statistics: {
      ...summary, mean: summary.mean!, perfect, full_rate: perfect === null ? null : perfect / repeats,
      precise: raw.every(s => s != null), all_zero: scores.every(s => s === 0),
    },
  };
}

type Stats = NonNullable<ReturnType<typeof describeCase>["statistics"]>;
const average = (values: number[]) => values.reduce((n, v) => n + v, 0) / values.length;

/** RFC-0002. Each row is one complete repetition, with the same ordered task IDs. */
export function evaluationStatistics(
  scores: readonly (readonly number[])[], passes?: readonly (readonly boolean[])[],
) {
  const tasks = scores[0]?.length;
  if (!tasks || (passes && passes.length !== scores.length)) return null;
  const passed = new Set<number>();
  let passCount = 0;
  const means: number[] = [];
  for (const [j, row] of scores.entries()) {
    const flags = passes?.[j];
    if (row?.length !== tasks || (passes && flags?.length !== tasks)) return null;
    let total = 0;
    for (const [i, score] of row.entries()) {
      if (!Number.isFinite(score) || score < 0 || score > 100 || (flags && typeof flags[i] !== "boolean")) return null;
      total += score;
      if (flags?.[i]) {
        passed.add(i);
        passCount++;
      }
    }
    means.push(total / tasks);
  }
  const { mean, sample_stddev } = repeatStatistics(means);
  return {
    n_attempt: means.length, score_by_attempt: means, score_mean: mean!, score_std: sample_stddev,
    ...(passes ? { pass_rate: 100 * passCount / (tasks * means.length), "pass@k": 100 * passed.size / tasks } : {}),
  };
}

function aggregate(cases: Stats[], evaluation?: ReturnType<typeof evaluationStatistics>) {
  if (!cases.length) return null;
  const known = cases.every(c => c.full_rate != null);
  const degrees = cases.reduce((sum, c) => sum + c.count - 1, 0);
  const squares = cases.reduce((sum, c) => sum + (c.count - 1) * (c.sample_variance ?? 0), 0);
  const zero = cases.filter(c => c.all_zero).length;
  const all = known ? cases.filter(c => c.full_rate === 1).length : null;
  return {
    ...evaluation,
    mean: average(cases.map(c => c.mean)),
    pooled_stddev: degrees ? Math.sqrt(squares / degrees) : null,
    full_rate: known ? average(cases.map(c => c.full_rate!)) : null,
    perfect_trials: known ? cases.reduce((sum, c) => sum + c.perfect!, 0) : null,
    scored_trials: cases.reduce((sum, c) => sum + c.count, 0),
    all_perfect_cases: all, all_perfect_rate: all === null ? null : all / cases.length,
    all_zero_cases: zero, all_zero_rate: zero / cases.length,
    unknown_full_cases: cases.filter(c => c.full_rate == null).length,
  };
}

// Different summation orders should not turn a tie into an improvement or a loss.
function difference(before: number, after: number) {
  const delta = after - before;
  return Math.abs(delta) <= 1e-12 ? 0 : delta;
}

function compare(attempt: number, pairs: Array<[Stats, Stats]>,
  before: ReturnType<typeof aggregate>, after: ReturnType<typeof aggregate>) {
  // Early pairwise diagnostics may cover fewer tasks than a whole repetition.
  const baseline = before && after ? before : aggregate(pairs.map(p => p[0]));
  const candidate = before && after ? after : aggregate(pairs.map(p => p[1]));
  const changes = pairs.map(([a, b]) => difference(a.mean, b.mean));
  const improved = changes.filter(d => d > 0).length;
  const regressed = changes.filter(d => d < 0).length;
  return {
    attempt, paired_cases: pairs.length, improved, regressed, unchanged: pairs.length - improved - regressed,
    baseline, candidate,
    mean_delta: baseline && candidate ? difference(baseline.mean, candidate.mean) : null,
    full_rate_delta_pp: baseline?.full_rate != null && candidate?.full_rate != null
      ? difference(baseline.full_rate, candidate.full_rate) * 100 : null,
  };
}

function reportSplit(plan: ReportPlan, split: Split, versions: Version[], repeats: number, review: boolean) {
  const ids = plan.split[split];
  const columns = versions.map(({ attempt, digest, round }) => {
    const side = attempt === 0 ? "baseline" : "candidate";
    const result = round?.[`${split}_${side}` as const];
    const stage = split === "holdout" ? "holdout_eval" : attempt === 0 ? "diagnose_eval" : "propose";
    const parts = result ? [result] : plan.partial?.stage === stage ? plan.partial[side] : [];
    const completed = new Map(parts.filter(p => p.agent_state_version === digest)
      .flatMap(p => p.case_scores.map(c => [c.case_id, c] as const)));
    const records = new Map<string, TrialRecord[]>();
    for (const t of plan.trials ?? []) {
      if (t.split !== split || t.side !== side || t.version !== digest || t.attempt !== attempt) continue;
      const list = records.get(t.case_id) ?? [];
      list.push(t);
      records.set(t.case_id, list);
    }
    return ids.map(id => {
      const result = describeCase(completed.get(id), records.get(id) ?? [], repeats);
      // Findings motivated this proposal. They are not causal labels for a later loss.
      const findings = review && split === "diagnostic" && attempt > 0
        ? round?.clusters?.filter(c => c.case_ids.includes(id)).map(c => ({
            label: c.label, kind: c.attribution?.kind ?? "unclassified",
          })) : undefined;
      return { attempt, ...result, ...(findings?.length ? { findings } : {}) };
    });
  });
  const summaries = columns.map((column, i) => {
    const complete = column.flatMap(c => c.statistics ? [c.statistics] : []);
    // Preserve the validated run_index order. Ledger arrival order can vary with concurrency.
    const evaluation = complete.length === ids.length
      ? evaluationStatistics(Array.from({ length: repeats }, (_, j) => column.map(c => c.scores[j]!))) : null;
    return { attempt: versions[i]!.attempt, complete_cases: complete.length,
      scored_trials: column.reduce((n, c) => n + c.scores.length, 0),
      summary: evaluation ? aggregate(complete, evaluation) : null };
  });
  const before = columns[0]!;
  const comparisons = columns.slice(1).map((column, index) => {
    const pairs: Array<[Stats, Stats]> = [];
    column.forEach((row, i) => {
      const baseline = before[i]!.statistics;
      if (baseline && row.statistics) pairs.push([baseline, row.statistics]);
    });
    const next = summaries[index + 1]!;
    return compare(next.attempt, pairs, summaries[0]!.summary, next.summary);
  });
  return {
    planned_cases: ids.length,
    versions: summaries,
    comparisons,
    ...(review ? { cases: ids.flatMap((case_id, i) => {
      const row = columns.map(c => c[i]!);
      // A partially dispatched holdout must not reveal the IDs of the remaining tasks.
      if (split === "holdout" && row.every(v => v.source === "missing")) return [];
      const base = row[0]!.statistics;
      return [{ case_id, versions: row.map(v => ({ ...v, mean_delta: base && v.attempt && v.statistics
        ? difference(base.mean, v.statistics.mean) : null })) }];
    }) } : {}),
  };
}

/** Keep failed requests in their original stage, including when no candidate was produced. */
function resources(plan: ReportPlan) {
  const trials = plan.trials ?? [];
  const calls = plan.recovery?.calls ?? [];
  const attempts = new Set([...trials, ...calls].map(row => row.attempt));
  const rows = [];
  for (const attempt of [...attempts].sort((a, b) => a - b)) {
    for (const stage of ["diagnose", "propose"] as const) {
      const group = calls.filter(c => c.attempt === attempt && c.stage === stage);
      if (group.length) rows.push({ stage, attempt, ...usageTotals(group),
        duration_ms: group.reduce((n, c) => n + c.duration_ms, 0) });
    }
    for (const stage of ["diagnostic", "holdout"] as const) {
      const group = trials.filter(t => t.attempt === attempt && t.split === stage);
      if (!group.length) continue;
      rows.push({ stage, attempt, ...usageTotals(group),
        duration_ms: group.every(t => t.duration_ms != null) ? group.reduce((n, t) => n + t.duration_ms!, 0) : null });
      const graders = group.flatMap(t => t.grader_tokens === undefined ? [] : [{ tokens: t.grader_tokens }]);
      if (graders.length) rows.push({ stage, attempt, grader: true, ...usageTotals(graders), duration_ms: null });
    }
  }
  return rows;
}

/** Read-only projection. Keep scoring, recovery selection, prompts and signed proofs independent of presentation. */
export function projectStatistics(
  plan: ReportPlan, round: ExperimentRoundState, archived: ExperimentRoundState | undefined,
  repeats: number, review: boolean,
) {
  const base: Version = { attempt: 0, digest: plan.target?.version.digest ?? round.diagnostic_baseline?.agent_state_version ?? round.base_hash ?? "absent", round };
  // Observation may move the earlier proposal back into the live slot. Match by frozen digest.
  const hashes = plan.recovery?.attempts.map(a => a.candidate_hash) ?? [];
  if (round.candidate_hash && !hashes.includes(round.candidate_hash)) hashes.push(round.candidate_hash);
  const candidates = hashes.map((digest, index) => ({
    attempt: index + 1, digest, round: [round, archived].find(r => r?.candidate_hash === digest),
  }));
  const selected = candidates.find(c => c.digest === round.candidate_hash);
  const held = round.holdout_baseline || round.holdout_candidate || plan.partial?.stage === "holdout_eval" ||
    plan.trials?.some(t => t.split === "holdout");
  return {
    diagnostic: reportSplit(plan, "diagnostic", [base, ...candidates], repeats, review),
    holdout: selected && held ? reportSplit(plan, "holdout", [base, selected], repeats, review) : null,
    resources: resources(plan),
  };
}
