import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ConsoleError } from "../http/console-auth.js";
import { projectTrialBudget, type ProjectPlan } from "../project/evaluation.js";
import { evaluationStatistics } from "../project/statistics.js";
import { diagnosticText } from "./diagnostic-feedback.js";
import type { RsiExperimentRow } from "../store/types.js";
import { configured, executionChecks, readiness, type AlgorithmConfig, type Preflight, type Reproduction } from "./reproduction.js";

type ReportRow = Pick<RsiExperimentRow, "state" | "runsPerCase" | "status">;
type Split = "train" | "test";
type Side = "baseline" | "candidate";
const usage = ["duration_ms", "n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost"] as const;
const runtimeFields = ["model_id","thinking","harness_version"] as const;
const digests = ["skill_text_sha256","instruction_sha256"] as const;
type Evidence = { skill_access:"read"|"mounted"|"unconfirmed" }
  & Partial<Record<typeof runtimeFields[number] | typeof digests[number],string>>;
type Trial = {
  case_id: string; repeat: number; score: number | null; passed?: boolean;
  error_reason?: string; trace_filepath?: string; trial_id?: string;
  evidence?: Evidence;
} & Partial<Record<typeof usage[number], number>>;
type Group = "train_baseline" | `train_candidate:${string}` | `test_${Side}` | `test_candidate:${string}`;
type Candidate = { candidate_id: string; text: string; parent_id?: string; reason?: string };
type Teacher = { provider?: string; model_id: string; thinking: string }
  & Partial<Record<typeof usage[number], number>>;

// This ledger is untrusted reporting data. Never convert it to ExperimentRoundState or proof evidence.
export interface ExternalRecord {
  preflight?: Preflight;
  before: string;
  inputs: Record<string, unknown>;
  trials: Partial<Record<Group, Record<string, Trial>>>;
  failures?: Array<{group: Group; trial: Trial}>;
  candidates?: Candidate[];
  intermediate_test_ids?: string[];
  final_candidate_id?: string;
  final_side?: Side;
  started_at?: string;
  completed_at?: string;
  teacher?: Teacher;
  summary?: string;
  activity?: {at:string} & ({phase:"preparing"|"optimizing"|"blocked"} |
    {phase:"dispatching"; split:Split; side:Side; candidate_id?:string; batch_size:number});
  completed?: boolean;
}

export function externalSettings(row: ReportRow): {
  execution: "external"; train_runs_per_case: number; algorithm_config?: AlgorithmConfig; reproduction?: Reproduction; harness_version?: string;
} | { execution?: never; train_runs_per_case?: never; algorithm_config?: never; reproduction?: never; harness_version?: never } {
  return row.state.execution === "external"
    ? {
        execution: "external" as const, train_runs_per_case: Number(row.state.train_runs_per_case),
        ...(row.state.algorithm_config ? { algorithm_config: row.state.algorithm_config as AlgorithmConfig } : {}),
        ...(row.state.reproduction ? { reproduction: row.state.reproduction as Reproduction } : {}),
        ...(row.state.harness_version ? { harness_version: String(row.state.harness_version) } : {}),
      } : {};
}

function invalid(): never {
  throw new ConsoleError(400, "invalid_request", "请核对题号、重复序号、成绩和字段。");
}
function conflict(message = "上报与已确认的阶段、版本或已有成绩不一致。"): never {
  throw new ConsoleError(409, "plan_mismatch", message);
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

// Check the executor's observations against this arm. A matching declaration is not proof of compliance.
function checkEvidence(t:Trial, inputs:ExternalRecord["inputs"], expectedText:string | undefined, required?:Reproduction["required_skill_access"]) {
  const enforce = t.score !== null && required !== undefined;
  if (enforce && !t.evidence) conflict("缺少本次答题的执行证据。");
  if (t.evidence === undefined) return;
  const e = object(t.evidence);
  fields(e,["skill_access",...runtimeFields,...digests]);
  const access = e.skill_access;
  if (access !== "read" && access !== "mounted" && access !== "unconfirmed") invalid();
  for (const k of digests) {
    if (k in e && (typeof e[k] !== "string" || !/^[a-f0-9]{64}$/.test(e[k]))) invalid();
  }
  for (const k of runtimeFields) {
    const planned = k === "model_id" ? inputs.student : inputs[k];
    if (k in e && !configured(e[k])) invalid();
    if (e[k] !== undefined && configured(planned) && e[k] !== planned) conflict("实际答题环境与计划不一致。");
  }
  if (e.skill_text_sha256 !== undefined && e.skill_text_sha256 !== expectedText) conflict("实际 Skill 文本与指定版本不一致。");
  if ((access !== "unconfirmed" && !e.skill_text_sha256) || (access === "read" && !t.trace_filepath)) invalid();
  if (enforce && (access === "unconfirmed" || (required === "read" && access !== "read") ||
      !e.instruction_sha256 || runtimeFields.some(k => !e[k]))) conflict("执行证据未达到约定的复现要求。");
}

function trial(value: unknown, ids: Set<string>, count: number): Trial {
  const t = object(value);
  fields(t, ["case_id", "repeat", "score", "passed", "trial_id", "trace_filepath", "error_reason", "evidence", ...usage]);
  if (typeof t.case_id !== "string" || !ids.has(t.case_id) ||
      typeof t.repeat !== "number" || !Number.isSafeInteger(t.repeat) || t.repeat < 1 || t.repeat > count ||
      (t.score !== null && (typeof t.score !== "number" || !Number.isFinite(t.score) || t.score < 0 || t.score > 100)) ||
      (t.passed !== undefined && (typeof t.passed !== "boolean" || t.score === null))) invalid();
  for (const k of ["error_reason", "trial_id", "trace_filepath"]) {
    const s = t[k];
    if (s !== undefined && (typeof s !== "string" || !s.trim() || s.length > 512)) invalid();
  }
  if (t.score === null && !t.error_reason) invalid();
  checkUsage(t);
  return t as Trial;
}

function checkUsage(t: Record<string, unknown>) {
  for (const k of usage) {
    const n = t[k];
    if (n !== undefined && (typeof n !== "number" || n < 0 || !Number.isFinite(n) ||
        (k !== "cost" && !Number.isSafeInteger(n)))) invalid();
  }
  if (typeof t.n_cache_tokens === "number" && typeof t.n_input_tokens === "number" && t.n_cache_tokens > t.n_input_tokens) invalid();
}

function completion(body: Record<string, unknown>, strict?: Reproduction) {
  fields(body, ["kind", "teacher", "summary"]);
  const result: Pick<ExternalRecord, "teacher" | "summary"> = {};
  if (body.teacher !== undefined) {
    const t = object(body.teacher);
    fields(t, ["provider", "model_id", "thinking", ...usage]);
    if (!configured(t.model_id) || !configured(t.thinking) ||
        (t.provider !== undefined && !configured(t.provider))) invalid();
    checkUsage(t);
    if (strict && (t.model_id !== strict.teacher_model || t.thinking !== strict.teacher_thinking)) {
      conflict("优化会话的实际模型或思考等级与复现配置不一致。");
    }
    result.teacher = t as Teacher;
  }
  if (body.summary !== undefined) {
    const s = body.summary;
    if (typeof s !== "string" || !s.trim() || s.length > 512 || /[\x00-\x1f\x7f\u2028\u2029<>]/.test(s) ||
        /https?:\/\/|(?:^|[\s:：])(?:\/|[a-z]:[\\/])|\b(?:capability|token|authorization)\s*[:=]/i.test(s) ||
        diagnosticText(s) !== s.trim()) invalid();
    result.summary = s.trim();
  }
  return result;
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

// Only the unconstrained mode permits an unnamed single candidate.
function candidateFor(data: ExternalRecord, id: unknown) {
  if (id === undefined && data.candidates?.length === 1) return data.candidates[0]!;
  if (id === undefined) conflict();
  const name = candidateId(id);
  return data.candidates?.find(c => c.candidate_id === name) ?? conflict();
}

function strictPlan(data: ExternalRecord) {
  const plan = data.inputs.reproduction as Reproduction | undefined;
  return plan?.selection === "strict_train_improvement" ? plan : undefined;
}

function algorithmPolicy(data:ExternalRecord) {
  return strictPlan(data) ?? (data.inputs.algorithm_config as AlgorithmConfig | undefined);
}

export function skipTests(data:ExternalRecord) {
  // Only a validated freeze can set final_side. A client cannot request a skip in a report.
  return data.final_side === "baseline" && algorithmPolicy(data)?.on_no_improvement === "skip_test";
}

// Sum the reported decimals exactly. Floating-point addition can turn a tie into a
// strict gain (0.1 + 0.2 vs 0.3). Only the comparison uses these integers.
function trainingTotal(row: ReportRow, data: ExternalRecord, group: Group) {
  const {ids,count} = cases(row,"train");
  const entries = data.trials[group];
  if (!entries || !ids.length || count < 1) return;
  let total = 0n;
  for (const id of ids) for (let r=1; r<=count; r++) {
    const t = entries[key(id,r)];
    if (!t?.trial_id || !t.trace_filepath || t.score === null) return;
    const [mantissa, exponent] = t.score.toExponential().split("e");
    const digits = mantissa!.replace(".","");
    // A JS number has at most 17 significant decimal digits and exponent >= -324.
    total += BigInt(digits) * 10n ** BigInt(340 + Number(exponent) - (digits.length-1));
  }
  return total;
}

// The Agent must declare the parent and the frozen version. This checks its
// decisions against the agreed policy without changing either of them.
function selection(row: ReportRow, data: ExternalRecord, requireComplete = false) {
  const accepted: string[] = [];
  let retained = trainingTotal(row,data,"train_baseline");
  let measured = 0;
  for (const c of data.candidates ?? []) {
    if (retained === undefined || c.parent_id !== (accepted.at(-1) ?? "V0")) break;
    const score = trainingTotal(row,data,`train_candidate:${c.candidate_id}`);
    if (score === undefined) break;
    measured++;
    if (score > retained) {
      accepted.push(c.candidate_id);
      retained = score;
    }
  }
  if (requireComplete && (retained === undefined || measured !== (data.candidates?.length ?? 0))) {
    conflict("请先补齐 V0 和所有已登记候选的训练成绩及轨迹引用。");
  }
  return {accepted,measured};
}

function updateAllowed(row:ReportRow, data:ExternalRecord, policy:AlgorithmConfig | Reproduction) {
  const {accepted,measured} = selection(row,data,true);
  if (measured >= policy.max_updates) conflict("已达到计划的候选更新次数上限。");
  if (policy.stop_condition === "first_improvement" && accepted.length) conflict("首次提分后应冻结选版。");
  return accepted.at(-1) ?? "V0";
}

export function testCandidateIds(data: ExternalRecord): string[] {
  if (data.final_side !== "candidate" || !data.final_candidate_id) return [];
  return [...(data.intermediate_test_ids ?? []),data.final_candidate_id];
}

// Resolve the same version and ledger group for both dispatch inputs and trial reports.
function trialArm(data: ExternalRecord, body: Record<string, unknown>, requireId: boolean) {
  const { split, side, candidate_id } = body;
  if ((split !== "train" && split !== "test") || (side !== "baseline" && side !== "candidate")) invalid();
  if ((split === "test") !== !!data.final_side || skipTests(data)) conflict();
  let group: Group;
  let candidate: Candidate | undefined;
  if (side === "baseline" || (split === "test" && data.final_side === "baseline")) {
    if (candidate_id !== undefined) invalid();
    // Retaining V0 still requires two independent test arms.
    group = split === "train" ? "train_baseline" : `test_${side}`;
  } else {
    if (requireId && candidate_id === undefined) invalid();
    candidate = candidateFor(data, split === "test" && candidate_id === undefined ? data.final_candidate_id : candidate_id);
    const id = candidate.candidate_id;
    if (split === "train") group = `train_candidate:${id}`;
    else if (id === data.final_candidate_id) group = "test_candidate";
    else if (data.intermediate_test_ids?.includes(id)) group = `test_candidate:${id}`;
    else conflict("此版本未列入冻结后的测试计划。");
  }
  return { split, side, group, candidate, text: candidate?.text ?? data.before } as const;
}

function failedAttempt(t: Trial) {
  return t.score === null && (t.error_reason === "verifier_download_failed" || t.error_reason === "execution_failed");
}

// A missing grade may be supplied for the original artifact. A new answer, even
// for a slot with no score, would spend a second attempt outside the project plan.
function sameAnswer(previous: Trial, next?: Trial) {
  return !failedAttempt(previous) && !!previous.trial_id && previous.trial_id === next?.trial_id &&
    previous.trace_filepath === next.trace_filepath;
}

// A freeze releases the test split and closes training. A project may omit a
// training arm, but must finish any arm it started while regrading is possible.
function projectTrainingGap(row: ReportRow, data: ExternalRecord) {
  const {ids,count} = cases(row,"train");
  for (const [group, entries] of Object.entries(data.trials)) {
    if (!group.startsWith("train_")) continue;
    const trials = Object.values(entries ?? {});
    if (trials.some(t => t.score === null && (!t.trial_id || failedAttempt(t)))) {
      return "缺分的训练作答没有可核对的原件或试次编号。请停止当前项目，重新确认新计划。";
    }
    if (trials.some(t => t.score === null)) {
      return "请先用原试次编号复评缺分的训练作答。若原件已丢失，请重新确认新计划。";
    }
    if (trials.length < ids.length * count) return "请先核对已派发训练组的回执，补齐计划内的成绩再冻结。";
  }
}

/** Check the original ledger even for historical results that predate fixed handoff metadata. */
export function projectLedgerFits(row: ReportRow, data: ExternalRecord): boolean {
  const project = row.state.project as ProjectPlan | undefined;
  if (!project) return true;
  const { inputs, candidates = [] } = data;
  const { split, limit } = project;
  const current = row.state.split as ProjectPlan["split"] | undefined;
  if (!current || !split || !Number.isSafeInteger(limit) || limit <= 0 ||
      !isDeepStrictEqual(current.diagnostic, split.diagnostic) || !isDeepStrictEqual(current.holdout, split.holdout) ||
      row.state.train_runs_per_case !== row.runsPerCase || inputs.plan_id !== project.id ||
      inputs.train_runs_per_case !== row.runsPerCase || inputs.runs_per_case !== row.runsPerCase) return false;
  const budget = projectTrialBudget(split, row.runsPerCase);
  if (limit !== budget.max_trials) return false;

  // Reserving whole arms keeps all test slots available, including when a
  // candidate is registered before V0 scores arrive. Reject incompatible old
  // ledgers rather than discarding their out-of-budget attempts on renewal.
  if (candidates.length > 1 || data.intermediate_test_ids?.length || (data.final_side && projectTrainingGap(row, data))) return false;
  const allowed = new Set(["train_baseline", "test_baseline", "test_candidate"]);
  if (candidates.length) allowed.add("train_candidate:" + candidates[0]!.candidate_id);
  for (const [group, entries] of Object.entries(data.trials)) {
    const cap = group.startsWith("train_") ? budget.trial_budget.max_train : budget.trial_budget.max_test;
    if (!allowed.has(group) || !entries || Object.keys(entries).length > cap / 2) return false;
  }
  return !data.failures?.some(({ group, trial }) =>
    !sameAnswer(trial, data.trials[group]?.[key(trial.case_id,trial.repeat)]));
}

/** A legacy project capability without the approved ceiling must be renewed. */
export function withinProjectBudget(row: ReportRow, data: ExternalRecord): boolean {
  const plan = row.state.project as ProjectPlan | undefined;
  if (!plan) return true;
  return projectLedgerFits(row, data) &&
    data.inputs.dynamic_trials === false && data.inputs.max_trials === plan.limit &&
    data.inputs.estimated_trials === plan.limit &&
    isDeepStrictEqual(data.inputs.trial_budget, projectTrialBudget(plan.split,row.runsPerCase).trial_budget);
}

export function evaluationInputs(row: ReportRow, data: ExternalRecord, value: unknown) {
  const body = object(value);
  fields(body, ["split", "side", "candidate_id"]);
  if (data.completed || !withinProjectBudget(row, data)) conflict();
  if (data.preflight?.matched === false || (strictPlan(data) && !data.preflight?.matched)) conflict("请先完成执行环境预检。");
  const { split, side, group, candidate, text } = trialArm(data, body, true);
  const { ids, count } = cases(row, split);
  const entries = Object.values(data.trials[group] ?? {});
  if (row.status === "failed" && (split !== "train" || !entries.some(failedAttempt))) conflict();
  const recorded = entries.map(({ case_id, repeat, trial_id, score }) => ({
    case_id, repeat, ...(trial_id ? { trial_id } : {}), scored: score !== null,
  }));
  return { split, side, ...(candidate ? { candidate_id: candidate.candidate_id } : {}),
    skill_text: text, case_ids: ids, repetitions: count, recorded };
}

/** Validate a whole batch before the caller persists the experiment. Identical retries are harmless. */
export function recordExternal(row: ReportRow, data: ExternalRecord, value: unknown, now = new Date()) {
  const body = object(value);
  if (!withinProjectBudget(row, data)) conflict("交接与已确认的项目作答预算不一致。");
  if (row.state.project && body.kind === "freeze") {
    const gap = projectTrainingGap(row, data);
    if (gap) conflict(gap);
  }
  const strict = strictPlan(data);
  const policy = algorithmPolicy(data);
  if (row.status === "failed" && (body.kind !== "trials" || body.split !== "train")) conflict();
  if (body.kind === "progress" && body.phase === "preparing") {
    fields(body, ["kind","phase"]);
    if (data.completed || data.final_side || data.preflight?.matched || data.candidates?.length || Object.keys(data.trials).length) conflict();
    // A retry clears the previous failure, but never attests a strict recipe.
    delete data.preflight;
    data.activity = {phase:"preparing",at:now.toISOString()};
    return;
  }
  if (body.kind === "preflight") {
    if (body.failed_checks !== undefined) {
      fields(body, ["kind", "failed_checks"]);
      if (data.preflight?.matched || data.completed || data.final_side || data.candidates?.length || Object.keys(data.trials).length) conflict();
      const failed = body.failed_checks;
      if (!Array.isArray(failed) || !failed.length || failed.length > executionChecks.length ||
          failed.some(key => !executionChecks.includes(key))) invalid();
      data.preflight = {matched:false, failed_checks:[...new Set(failed)]};
      data.activity = {phase:"blocked",at:now.toISOString()};
      return;
    }
    fields(body, ["kind", "observed", "executor_ready", "grader_ready"]);
    if (!strict || data.completed || body.executor_ready !== true || body.grader_ready !== true ||
        !isDeepStrictEqual(body.observed, strict)) {
      conflict("执行端预检未通过。请核对模型、算法、题库、执行环境与评分器。");
    }
    // A matching declaration is not independent proof. Retain only the match against the immutable plan.
    data.preflight = { matched: true };
    delete data.activity;
    return;
  }
  if (data.preflight?.matched === false || (strict && !data.preflight?.matched)) conflict("请先完成执行环境预检。");
  if (body.kind === "complete") {
    const {teacher,summary} = completion(body,strict);
    if (data.completed) {
      if (!isDeepStrictEqual(data.teacher,teacher) || data.summary !== summary) conflict();
      return;
    }
    const testsReady = skipTests(data) || (summarize(row,data,"test_baseline") && summarize(row,data,"test_candidate") &&
      data.intermediate_test_ids?.every(id => !!summarize(row,data,`test_candidate:${id}`)) !== false);
    if (!data.final_side || !testsReady) {
      conflict("请先冻结选版并补齐所有约定版本的独立测试成绩。");
    }
    if (teacher) data.teacher = teacher;
    if (summary) data.summary = summary;
    data.completed_at = now.toISOString();
    data.completed = true;
    return;
  }
  if (data.completed) conflict();
  if (body.kind === "progress") {
    const at = now.toISOString();
    if (body.phase === "optimizing") {
      fields(body, ["kind","phase"]);
      if (data.final_side || !summarize(row,data,"train_baseline")) conflict();
      if (policy?.stop_condition) updateAllowed(row,data,policy);
      data.activity = {phase:"optimizing",at};
    } else {
      fields(body, ["kind","phase","split","side","candidate_id","batch_size"]);
      const n = body.batch_size;
      if (body.phase !== "dispatching" || typeof n !== "number" || !Number.isSafeInteger(n) ||
          n < 1 || n > 32 || n > Number(data.inputs.concurrency ?? 1) || n > Number(data.inputs.executor_concurrency ?? 32)) invalid();
      const {split,side,candidate,group} = trialArm(data,body,true);
      const {ids,count} = cases(row,split);
      if (n > ids.length * count - Object.keys(data.trials[group] ?? {}).length) conflict();
      // Mark the dispatched arm once, before its first grade arrives.
      if (split === "train") data.trials[group] ??= {};
      data.activity = {phase:"dispatching",at,split,side,batch_size:n,...(candidate && {candidate_id:candidate.candidate_id})};
    }
    return;
  }
  if (body.kind === "candidate") {
    fields(body, ["kind", "text", "candidate_id", ...(policy ? ["parent_id","reason"] : [])]);
    if (typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 256 * 1024) invalid();
    if (data.final_side) conflict();
    const id = !policy && body.candidate_id === undefined ? "V1" : candidateId(body.candidate_id);
    const candidate: Candidate = {candidate_id:id, text:body.text};
    if (policy) {
      if (id === "V0") invalid();
      candidate.parent_id = candidateId(body.parent_id);
      if (body.reason !== undefined) {
        if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 256 ||
            /[\x00-\x1f\x7f\u2028\u2029]/.test(body.reason)) invalid();
        if (diagnosticText(body.reason) !== body.reason.trim()) invalid();
        candidate.reason = body.reason.trim();
      }
    }
    const existing = data.candidates?.find(c => c.candidate_id === id);
    if (existing) {
      if (!isDeepStrictEqual(existing,candidate)) conflict();
      return;
    }
    if (row.state.project && data.candidates?.length) conflict("已达到项目训练版本上限，请保留独立测试预算。");
    if (policy) {
      if (candidate.parent_id !== updateAllowed(row,data,policy)) conflict("候选必须基于当前已接纳的父版本。");
    }
    const schedule = data.inputs.default_schedule as import("./evaluator-profile.js").DefaultSchedule | undefined;
    if (schedule && 1 + (data.candidates?.length ?? 0) >= schedule.max_train_versions) conflict("训练版本已达上限。");
    (data.candidates ??= []).push(candidate);
    delete data.activity;
    return;
  }
  if (body.kind === "freeze") {
    fields(body, ["kind","side","candidate_id"]);
    if (body.side !== "candidate" && body.side !== "baseline") invalid();
    if (body.side === "baseline" && body.candidate_id !== undefined) invalid();
    if (policy && body.side === "candidate" && body.candidate_id === undefined) invalid();
    const selected = body.side === "candidate" ? candidateFor(data, body.candidate_id) : undefined;
    if (data.final_side && (data.final_side !== body.side || data.final_candidate_id !== selected?.candidate_id)) conflict();
    if (policy) {
      const {accepted,measured} = selection(row,data,true);
      const firstGain = policy.stop_condition === "first_improvement" && accepted.length > 0;
      if ((policy.stop_condition || (!accepted.length && policy.on_no_improvement === "skip_test")) && !firstGain && measured < policy.max_updates) {
        conflict("尚未达到授权的停止条件。");
      }
      if (selected?.candidate_id !== accepted.at(-1)) {
        conflict("冻结版本不符合严格提分规则。仅训练总分严格提高时接纳新版本，否则应保留父版本。");
      }
      if (strict?.test_versions === "accepted") data.intermediate_test_ids = accepted.slice(0,-1);
    }
    data.final_side = body.side;
    delete data.activity;
    data.final_candidate_id = selected?.candidate_id;
    return;
  }
  fields(body, ["kind","split","side","candidate_id","trials"]);
  const { trials } = body;
  if (body.kind !== "trials" || !Array.isArray(trials) || !trials.length || trials.length > 1000) invalid();
  const { split, group, text } = trialArm(data, body, !!policy);
  const {ids,count} = cases(row,split);
  const allowed = new Set(ids);
  const entries = {...data.trials[group]};
  const recovered = [];
  let textDigest: string | undefined;
  for (const value of trials) {
    const next = trial(value,allowed,count);
    if (next.evidence && !textDigest) {
      textDigest = createHash("sha256").update(text).digest("hex");
    }
    checkEvidence(next,data.inputs,textDigest,strict?.required_skill_access);
    if (policy && (!next.trial_id || !next.trace_filepath)) {
      throw new ConsoleError(400,"invalid_request","本计划要求每条成绩都提供 trial_id 和 trace_filepath。");
    }
    const id = key(next.case_id,next.repeat);
    const previous = entries[id];
    if (previous && isDeepStrictEqual(previous,next)) continue;
    if (row.status === "failed" && (!previous || !failedAttempt(previous) || !next.trial_id)) conflict();
    if (previous) {
      if (previous.score !== null || next.score === null) conflict();
      if (row.state.project && !sameAnswer(previous, next)) conflict("项目预算仅允许复评原作答。如需重新作答，请重新确认新计划。");
      recovered.push({group,trial:previous});
    }
    entries[id] = next;
  }
  if (row.state.project && Object.keys(entries).length > ids.length * count) conflict("本组作答已达项目上限。");
  // An identified attempt may not fill multiple repetitions or version slots.
  const seen = new Set<string>();
  for (const {trial} of [...data.failures ?? [], ...recovered]) {
    if (failedAttempt(trial) && trial.trial_id) seen.add(trial.trial_id.trim());
  }
  let instruction: string | undefined;
  for (const batch of Object.values({ ...data.trials, [group]: entries })) {
    for (const t of Object.values(batch)) {
      if (t.score !== null && t.evidence?.instruction_sha256) {
        instruction ??= t.evidence.instruction_sha256;
        if (instruction !== t.evidence.instruction_sha256) conflict("各版本须使用相同的答题指令模板。");
      }
      if (!t.trial_id) continue;
      const identity = t.trial_id.trim();
      if (seen.has(identity)) conflict();
      seen.add(identity);
    }
  }
  if (recovered.length) (data.failures ??= []).push(...recovered);
  data.trials[group] = entries;
  delete data.activity;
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
  let failed = false;
  const skill_access = {read:0,mounted:0,unconfirmed:0};
  for (const [group, entries] of Object.entries(data.trials)) {
    if (!entries) continue;
    for (const t of Object.values(entries)) {
      if (t.score === null) {
        invalid++;
        // A missing grade can be retried. A finished attempt without an artifact cannot.
        if (failedAttempt(t)) failed = true;
      } else {
        scored++;
        skill_access[t.evidence?.skill_access ?? "unconfirmed"]++;
      }
      if (group.startsWith("train_") && (!data.final_side || t.score !== null)) training++;
    }
  }
  // Count only registered updates and admitted test arms, not unused update budget.
  const strict = strictPlan(data);
  const policy = algorithmPolicy(data);
  const decisions = policy && selection(row,data);
  const updates = policy ? (data.candidates?.length ?? 0)
    : Object.keys(data.trials).filter(group => group.startsWith("train_candidate:")).length;
  const plannedTraining = !policy && data.final_side ? training : (1 + updates) * train.ids.length * train.count;
  const extraTests = strict?.test_versions === "accepted" ? Math.max(0,(decisions?.accepted.length ?? 0)-1) : 0;
  const skipped = skipTests(data);
  const planned = plannedTraining + (skipped ? 0 : (2+extraTests) * test.ids.length * test.count);
  const baseline = data.completed && summarize(row,data,"test_baseline");
  const candidate = data.completed && summarize(row,data,"test_candidate");
  const tested = testCandidateIds(data);
  const candidates = (data.candidates ?? []).map(({candidate_id, parent_id, reason, text},i) => ({
    candidate_id, train: summarize(row, data, `train_candidate:${candidate_id}`),
    ...(policy ? {parent_id} : {}),
    ...(decisions && i < decisions.measured ? {
      accepted: decisions.accepted.includes(candidate_id),
      decision_reason: decisions.accepted.includes(candidate_id) ? "train_improved" : "no_strict_improvement",
    } : {}),
    ...(policy && data.completed && tested.includes(candidate_id) ? {
      test: candidate_id === data.final_candidate_id ? candidate : summarize(row,data,`test_candidate:${candidate_id}`),
    } : {}),
    ...(review ? {text, ...(reason ? {reason} : {})} : {}),
  }));
  const visible = data.final_side === "baseline" ? undefined : data.final_candidate_id
    ? candidates.find(c => c.candidate_id === data.final_candidate_id) : candidates.at(-1);
  const changes = baseline && candidate ? test.ids.map(id => {
    let delta = 0;
    for (let r=1;r<=test.count;r++) {
      delta += data.trials.test_candidate![key(id,r)]!.score! - data.trials.test_baseline![key(id,r)]!.score!;
    }
    return Math.abs(delta) < 1e-10 ? 0 : delta;
  }) : [];
  const elapsed = data.started_at && data.completed_at ? Date.parse(data.completed_at) - Date.parse(data.started_at) : null;
  const project = row.state.project as ProjectPlan | undefined;
  const previousAttempts = project ? data.failures?.filter(({group,trial}) =>
    !sameAnswer(trial, data.trials[group]?.[key(trial.case_id,trial.repeat)])).length ?? 0 : 0;
  const recorded = scored + invalid + previousAttempts;
  return {
    status: data.completed ? "completed" : row.status === "cancelled" ? "cancelled" : failed ? "failed" : "running",
    started_at: data.started_at,
    ...(!data.completed && row.status !== "cancelled" && !failed && data.activity && {activity:data.activity}),
    ...(data.completed && {
      completed_at: data.completed_at, elapsed_ms: elapsed !== null && elapsed >= 0 ? elapsed : null,
      summary: data.summary,
      ...(data.teacher && { teacher: {
        ...data.teacher, ...Object.fromEntries(usage.map(k => [k, data.teacher?.[k] ?? null])),
      }}),
    }),
    ...(skipped && {test_skipped_reason:"no_training_improvement"}),
    stage: data.completed ? "completed" : skipped ? "train" : data.final_side ? "test" : visible ? "candidate" : "train",
    trial_progress: {scored,planned,invalid, ...(project ? {max_trials:project.limit, recorded} : {})},
    ...(project && !projectLedgerFits(row, data) ? {
      budget_status: recorded > project.limit ? "exceeded" : "incompatible",
      budget_warning: recorded > project.limit
        ? `已记录 ${recorded} 次作答，超过项目批准的 ${project.limit} 次。保留历史记录，停止追加评测和新写回。`
        : data.final_side && projectTrainingGap(row, data)
          ? "项目冻结时仍有训练成绩未补齐。保留历史记录，停止追加评测和新写回，请重新确认新计划。"
          : "已有记录与原项目预算不一致。保留历史记录，停止追加评测和新写回。",
    } : {}),
    skill_access, verified:false, final_side:data.final_side,
    final_candidate_id: data.final_candidate_id, candidates,
    ...(data.final_side ? {test_candidate_ids: tested} : {}),
    preflight: readiness(data.inputs.student, true, data.preflight),
    train: {baseline:summarize(row,data,"train_baseline"),candidate:visible?.train},
    test: baseline && candidate ? {baseline,candidate} : {},
    ...(baseline && candidate ? {
      mean_delta:candidate.score_mean-baseline.score_mean, improved:changes.filter(d=>d>0).length,
      regressed:changes.filter(d=>d<0).length, unchanged:changes.filter(d=>!d).length,
    } : {}),
    ...(review && candidates.length ? {before:data.before} : {}),
    ...(review && visible ? {candidate:visible.text} : {}),
  };
}
