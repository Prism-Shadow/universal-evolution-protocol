import { isDeepStrictEqual } from "node:util";
import { ConsoleError } from "../http/console-auth.js";
import { evaluationStatistics } from "../project/statistics.js";
import type { RsiExperimentRow } from "../store/types.js";

type ReportRow = Pick<RsiExperimentRow, "state" | "runsPerCase" | "status">;
type Split = "train" | "test";
type Side = "baseline" | "candidate";
const usage = ["duration_ms", "n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost"] as const;
type Trial = {
  case_id: string; repeat: number; score: number | null; passed?: boolean;
  error_reason?: string; trace_filepath?: string; trial_id?: string;
} & Partial<Record<typeof usage[number], number>>;
type Group = "train_baseline" | `train_candidate:${string}` | `test_${Side}`;
type Candidate = { candidate_id: string; text: string };

// This ledger is untrusted reporting data. Never convert it to ExperimentRoundState or proof evidence.
export interface ExternalRecord {
  before: string;
  inputs: Record<string, unknown>;
  trials: Partial<Record<Group, Record<string, Trial>>>;
  failures?: Array<{group: Group; trial: Trial}>;
  candidates?: Candidate[];
  final_candidate_id?: string;
  final_side?: Side;
  completed?: boolean;
}

export function externalSettings(row: ReportRow) {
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

function cases(row: ReportRow, split: Split) {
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
function summarize(row: ReportRow, data: ExternalRecord, group: Group) {
  const entries = data.trials[group];
  if (!entries) return;
  const {ids,count} = cases(row, group.startsWith("train_") ? "train" : "test");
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

function candidateId(id: unknown) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) invalid();
  return id;
}

// Never infer the winner from arrival order or scores. A single candidate may omit its ID.
function candidateFor(data: ExternalRecord, id: unknown) {
  if (id === undefined && data.candidates?.length === 1) return data.candidates[0]!;
  if (id === undefined) conflict();
  const name = candidateId(id);
  return data.candidates?.find(c => c.candidate_id === name) ?? conflict();
}

/** Validate a whole batch before the caller persists the experiment. Identical retries are harmless. */
export function recordExternal(row: ReportRow, data: ExternalRecord, value: unknown) {
  const body = object(value);
  if (body.kind === "complete") {
    fields(body, ["kind"]);
    if (!data.final_side || !summarize(row,data,"test_baseline") || !summarize(row,data,"test_candidate")) conflict();
    data.completed = true;
    return;
  }
  if (data.completed) conflict();
  if (body.kind === "candidate") {
    fields(body, ["kind", "text", "candidate_id"]);
    if (typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 256 * 1024) invalid();
    if (data.final_side) conflict();
    const id = body.candidate_id === undefined ? "V1" : candidateId(body.candidate_id);
    const existing = data.candidates?.find(c => c.candidate_id === id);
    if (existing && existing.text !== body.text) conflict();
    if (!existing) (data.candidates ??= []).push({ candidate_id: id, text: body.text });
    return;
  }
  if (body.kind === "freeze") {
    fields(body, ["kind","side","candidate_id"]);
    if (body.side !== "candidate" && body.side !== "baseline") invalid();
    if (body.side === "baseline" && body.candidate_id !== undefined) invalid();
    const selected = body.side === "candidate" ? candidateFor(data, body.candidate_id) : undefined;
    if (data.final_side && (data.final_side !== body.side || data.final_candidate_id !== selected?.candidate_id)) conflict();
    data.final_side = body.side;
    data.final_candidate_id = selected?.candidate_id;
    return;
  }
  fields(body, ["kind","split","side","candidate_id","trials"]);
  const {split,side,trials} = body;
  if (body.kind !== "trials" || (split !== "train" && split !== "test") ||
      (side !== "baseline" && side !== "candidate") || !Array.isArray(trials) || !trials.length || trials.length > 1000) invalid();
  if ((split === "test") !== !!data.final_side) conflict();
  if (side === "baseline" && body.candidate_id !== undefined) invalid();
  if (split === "test" && body.candidate_id !== undefined && body.candidate_id !== data.final_candidate_id) conflict();
  const group: Group = split === "test" ? `test_${side}` : side === "baseline"
    ? "train_baseline" : `train_candidate:${candidateFor(data, body.candidate_id).candidate_id}`;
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
  // An identified attempt may not fill multiple repetitions or version slots.
  const seen = new Set<string>();
  for (const batch of Object.values({ ...data.trials, [group]: entries })) {
    for (const t of Object.values(batch)) {
      if (!t.trial_id) continue;
      const identity = t.trial_id.trim();
      if (seen.has(identity)) conflict();
      seen.add(identity);
    }
  }
  if (recovered.length) (data.failures ??= []).push(...recovered);
  data.trials[group] = entries;
}

// Older external handoffs stored one unnamed candidate. Adapt the view only, never the approval ledger.
interface ReportData extends ExternalRecord {
  candidate?: string;
  trials: Partial<Record<Group | "train_candidate", Record<string, Trial>>>;
}

export function externalReport(row: ReportRow, data: ReportData, review = false) {
  if (!data.candidates && !data.final_candidate_id && typeof data.candidate === "string" && data.candidate) {
    const { train_candidate, ...trials } = data.trials;
    data = {
      ...data, candidates: [{ candidate_id: "V1", text: data.candidate }],
      final_candidate_id: data.final_side === "candidate" ? "V1" : undefined,
      trials: { ...trials, "train_candidate:V1": train_candidate },
    };
  }
  const train = cases(row,"train"), test = cases(row,"test");
  let scored = 0, invalid = 0, training = 0;
  for (const [group, entries] of Object.entries(data.trials)) {
    if (!entries) continue;
    for (const t of Object.values(entries)) {
      if (t.score === null) invalid++;
      else scored++;
      if (group.startsWith("train_") && (!data.final_side || t.score !== null)) training++;
    }
  }
  // Only the test matrix is fixed. The external algorithm owns its training schedule.
  const planned = (data.final_side ? training : Math.max(training, train.ids.length * train.count))
    + 2 * test.ids.length * test.count;
  const candidates = (data.candidates ?? []).map(({candidate_id, text}) => ({
    candidate_id, train: summarize(row, data, `train_candidate:${candidate_id}`),
    ...(review ? {text} : {}),
  }));
  const visible = data.final_side === "baseline" ? undefined : data.final_candidate_id
    ? candidates.find(c => c.candidate_id === data.final_candidate_id) : candidates.at(-1);
  const baseline = data.completed && summarize(row,data,"test_baseline");
  const candidate = data.completed && summarize(row,data,"test_candidate");
  const changes = baseline && candidate ? test.ids.map(id => {
    let delta = 0;
    for (let r=1;r<=test.count;r++) {
      delta += data.trials.test_candidate![key(id,r)]!.score! - data.trials.test_baseline![key(id,r)]!.score!;
    }
    return Math.abs(delta) < 1e-10 ? 0 : delta;
  }) : [];
  return {
    status: data.completed ? "completed" : row.status === "cancelled" ? "cancelled" : "running",
    stage: data.completed ? "completed" : data.final_side ? "test" : visible ? "candidate" : "train",
    trial_progress: {scored,planned,invalid}, verified:false, final_side:data.final_side,
    final_candidate_id: data.final_candidate_id, candidates,
    train: {baseline:summarize(row,data,"train_baseline"),candidate:visible?.train},
    test: baseline && candidate ? {baseline,candidate} : {},
    ...(baseline && candidate ? {
      mean_delta:candidate.score_mean-baseline.score_mean, improved:changes.filter(d=>d>0).length,
      regressed:changes.filter(d=>d<0).length, unchanged:changes.filter(d=>!d).length,
    } : {}),
    ...(review && visible ? {before:data.before,candidate:visible.text} : {}),
  };
}
