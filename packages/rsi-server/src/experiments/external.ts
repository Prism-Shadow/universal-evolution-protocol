import { isDeepStrictEqual } from "node:util";
import { ConsoleError } from "../http/console-auth.js";
import { evaluationStatistics } from "../project/statistics.js";
import type { RsiExperimentRow } from "../store/types.js";

type Split = "train" | "test";
type Side = "baseline" | "candidate";
const usage = ["duration_ms", "n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost"] as const;
type Trial = {
  case_id: string; repeat: number; score: number | null; passed?: boolean;
  error_reason?: string; trace_filepath?: string; trial_id?: string;
} & Partial<Record<typeof usage[number], number>>;
type Group = `${Split}_${Side}`;

// This ledger is untrusted reporting data. Never convert it to ExperimentRoundState or proof evidence.
export interface ExternalRecord {
  before: string;
  inputs: Record<string, unknown>;
  trials: Partial<Record<Group, Record<string, Trial>>>;
  failures?: Array<{group: Group; trial: Trial}>;
  candidate?: string;
  final_side?: Side;
  completed?: boolean;
}

export function externalSettings(row: RsiExperimentRow) {
  return row.state.execution === "external"
    ? { execution: "external" as const, train_runs_per_case: Number(row.state.train_runs_per_case) } : {};
}

function invalid(): never {
  throw new ConsoleError(400, "invalid_request", "请核对题号、重复序号、成绩和字段。");
}
function conflict(): never {
  throw new ConsoleError(409, "plan_mismatch", "上报与已确认的阶段、版本或已有成绩不一致。");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, names: readonly string[]) {
  if (Object.keys(value).some(k => !names.includes(k))) invalid();
}

function cases(row: RsiExperimentRow, split: Split) {
  const ids = row.state.split as {diagnostic:string[]; holdout:string[]};
  return split === "train" ? { ids: ids.diagnostic, count: Number(row.state.train_runs_per_case) }
    : { ids: ids.holdout, count: row.runsPerCase };
}

function trial(value: unknown, ids: Set<string>, count: number): Trial {
  const t = object(value);
  fields(t, ["case_id", "repeat", "score", "passed", "trial_id", "trace_filepath", "error_reason", ...usage]);
  if (typeof t.case_id !== "string" || !ids.has(t.case_id) ||
      typeof t.repeat !== "number" || !Number.isSafeInteger(t.repeat) || t.repeat < 1 || t.repeat > count ||
      (t.score !== null && (typeof t.score !== "number" || !Number.isFinite(t.score) || t.score < 0 || t.score > 100)) ||
      (t.passed !== undefined && (typeof t.passed !== "boolean" || t.score === null))) invalid();
  for (const k of ["error_reason", "trial_id", "trace_filepath"]) {
    const s = t[k];
    if (s !== undefined && (typeof s !== "string" || !s.trim() || s.length > 512)) invalid();
  }
  if (t.score === null && !t.error_reason) invalid();
  for (const k of usage) {
    const n = t[k];
    if (n !== undefined && (typeof n !== "number" || n < 0 || !Number.isFinite(n) ||
        (k !== "cost" && !Number.isSafeInteger(n)))) invalid();
  }
  if (typeof t.n_cache_tokens === "number" && typeof t.n_input_tokens === "number" && t.n_cache_tokens > t.n_input_tokens) invalid();
  return t as Trial;
}

const key = (id:string, repeat:number) => JSON.stringify([id,repeat]);
function summarize(row: RsiExperimentRow, data: ExternalRecord, split: Split, side: Side) {
  const entries = data.trials[`${split}_${side}`];
  if (!entries) return;
  const {ids,count} = cases(row, split);
  const items = Object.values(entries);
  if (items.length !== count * ids.length || items.some(t => t.score === null)) return;
  const matrix = Array.from({length:count}, (_, i) => ids.map(id => entries[key(id,i+1)]!));
  const stats = evaluationStatistics(matrix.map(run => run.map(t => t.score!)),
    items.every(t => typeof t.passed === "boolean") ? matrix.map(run => run.map(t => t.passed!)) : undefined);
  if (!stats) return;
  const usage_by_attempt = matrix.map(run => Object.fromEntries(usage.map(k => [k,
    run.every(t => t[k] !== undefined) ? run.reduce((sum,t) => sum + t[k]!,0) : null])));
  return {...stats, usage_by_attempt};
}

/** Validate a whole batch before the caller persists the experiment. Identical retries are harmless. */
export function recordExternal(row: RsiExperimentRow, data: ExternalRecord, value: unknown) {
  const body = object(value);
  if (body.kind === "complete") {
    fields(body, ["kind"]);
    if (!data.final_side || !summarize(row,data,"test","baseline") || !summarize(row,data,"test","candidate")) conflict();
    data.completed = true;
    return;
  }
  if (data.completed) conflict();
  if (body.kind === "candidate") {
    fields(body, ["kind", "text"]);
    if (typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 256 * 1024) invalid();
    if (data.final_side || (data.candidate && data.candidate !== body.text) || !summarize(row,data,"train","baseline")) conflict();
    data.candidate = body.text;
    return;
  }
  if (body.kind === "freeze") {
    fields(body, ["kind","side"]);
    const base = summarize(row,data,"train","baseline");
    const next = summarize(row,data,"train","candidate");
    if ((body.side !== "candidate" && body.side !== "baseline") || (data.final_side && data.final_side !== body.side) ||
        !base || (data.candidate && !next) || (body.side === "candidate" && (!next || data.before === data.candidate))) conflict();
    data.final_side = body.side;
    return;
  }
  fields(body, ["kind","split","side","trials"]);
  const {split,side,trials} = body;
  if (body.kind !== "trials" || (split !== "train" && split !== "test") ||
      (side !== "baseline" && side !== "candidate") || !Array.isArray(trials) || !trials.length || trials.length > 1000) invalid();
  if ((split === "test") !== !!data.final_side || (split === "train" && side === "candidate" && !data.candidate)) conflict();
  const group: Group = `${split}_${side}`;
  const {ids,count} = cases(row,split);
  const allowed = new Set(ids);
  const entries = {...data.trials[group]};
  const recovered = [];
  for (const value of trials) {
    const next = trial(value,allowed,count);
    const id = key(next.case_id,next.repeat);
    const previous = entries[id];
    if (previous) {
      if (isDeepStrictEqual(previous,next)) continue;
      if (previous.score !== null || next.score === null) conflict();
      recovered.push({group,trial:previous});
    }
    entries[id] = next;
  }
  // A retry may replace an unscored slot, but one trial cannot fill multiple repeats.
  const seen = new Set<string>();
  for (const t of Object.values(entries)) {
    if (!t.trial_id) continue;
    const identity = JSON.stringify([t.case_id, t.trial_id.trim()]);
    if (seen.has(identity)) conflict();
    seen.add(identity);
  }
  if (recovered.length) (data.failures ??= []).push(...recovered);
  data.trials[group] = entries;
}

export function externalReport(row: RsiExperimentRow, data: ExternalRecord, review = false) {
  const train = cases(row,"train"), test = cases(row,"test");
  const items = Object.values(data.trials).flatMap(group => Object.values(group));
  const scored = items.filter(t => t.score !== null).length;
  const planned = (data.final_side && !data.candidate ? 1 : 2)*train.ids.length*train.count + 2*test.ids.length*test.count;
  const baseline = data.completed && summarize(row,data,"test","baseline");
  const candidate = data.completed && summarize(row,data,"test","candidate");
  const changes = baseline && candidate ? test.ids.map(id => {
    let delta = 0;
    for (let r=1;r<=test.count;r++) {
      delta += data.trials.test_candidate![key(id,r)]!.score! - data.trials.test_baseline![key(id,r)]!.score!;
    }
    return Math.abs(delta) < 1e-10 ? 0 : delta;
  }) : [];
  return {
    status: data.completed ? "completed" : row.status === "cancelled" ? "cancelled" : "running",
    stage: data.completed ? "completed" : data.final_side ? "test" : data.candidate ? "candidate" : "train",
    trial_progress: {scored,planned,invalid:items.length-scored}, verified:false, final_side:data.final_side,
    train: {baseline:summarize(row,data,"train","baseline"),candidate:summarize(row,data,"train","candidate")},
    test: baseline && candidate ? {baseline,candidate} : {},
    ...(baseline && candidate ? {
      mean_delta:candidate.score_mean-baseline.score_mean, improved:changes.filter(d=>d>0).length,
      regressed:changes.filter(d=>d<0).length, unchanged:changes.filter(d=>!d).length,
    } : {}),
    ...(review && data.candidate ? {before:data.before,candidate:data.candidate} : {}),
  };
}
