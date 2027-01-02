// External, single-host coordinator. UEP owns authorization and the score ledger.
// Only the operator's driver knows the dataset, isolation runtime and private grader.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sanitizeEvidence } from "./training-evidence.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined).map(k => [k, obj[k]]));
const metrics = ["n_input_tokens", "n_output_tokens", "n_cache_tokens", "duration_ms", "cost"];
const evidence = ["skill_access", "skill_text_sha256", "instruction_sha256", "model_id", "thinking", "harness_version"];

// No raw paths, tool arguments, answers, exceptions or free text from the verifier.
function trainingTrace(trace) {
  if (!Array.isArray(trace)) return [];
  return trace.filter(e => ["read_skill", "read_input", "tool", "write_output", "check_output"].includes(e?.action)
    && ["ok", "error", "timeout"].includes(e.status)).slice(0, 256).map(({action, status}) => ({action, status}));
}

function result(slots, training, active = false, evidenceId) {
  if (evidenceId !== undefined) {
    const slot = training && slots.find(s => s.trial_id === evidenceId && s.reported);
    const evidence = slot && sanitizeEvidence(slot.answer?.training_evidence);
    if (!evidence) throw new Error("No confirmed training evidence in this batch");
    return {...pick(slot.trial, ["trial_id", "case_id", "repeat", "score", "passed", "error_reason"]), evidence};
  }
  const count = match => slots.filter(match).length;
  return {
    total: slots.length,
    queued: count(s => !s.started),
    running: count(s => active && s.started && !s.answer && !s.trial),
    unresolved: count(s => !active && s.started && !s.answer && !s.trial),
    answered: count(s => s.answer),
    graded: count(s => s.trial?.score != null),
    missing: count(s => s.trial?.score === null),
    reported: count(s => s.reported),
    ...(training && {training: slots.filter(s => s.reported).map(s => ({
      ...pick(s.trial, ["case_id", "repeat", "trial_id", "score", "passed", "error_reason", ...metrics]),
      skill_access: s.trial.evidence?.skill_access, trace: trainingTrace(s.answer?.trace),
    }))}),
  };
}

async function execute(slot, driver, batch, save, regrade) {
  const {trial_id, case_id, repeat} = slot;
  const task = {trial_id, case_id, repeat};
  const trace_filepath = "traces/" + trial_id;
  if (!slot.answer) {
    // A lost response may have consumed a model invocation. Recover by ID only.
    if (slot.started) {
      if (!driver.recover) throw new Error("Unresolved invocation");
      slot.answer = await driver.recover(task);
    } else {
      slot.started = true;
      save(slot);
      slot.answer = await driver.answer({...task, skill_text: batch.skill_text});
    }
    if (["verifier_download_failed", "execution_failed"].includes(slot.answer?.failure)) {
      slot.trial = {...task, trace_filepath, score:null, error_reason:slot.answer.failure};
      delete slot.answer;
      save(slot);
      return;
    }
    if (typeof slot.answer?.artifact !== "string" || !slot.answer.artifact) throw new Error("Missing artifact");
    // Only persist a private artifact reference and the fields needed for a retry.
    slot.answer = {...pick(slot.answer, ["artifact", ...metrics]),
      ...(slot.answer.evidence && {evidence: pick(slot.answer.evidence, evidence)}),
      ...(batch.split === "train" && {trace: trainingTrace(slot.answer.trace),
        training_evidence: sanitizeEvidence(slot.answer.training_evidence)})};
    save(slot);
  }
  const answer = slot.answer;
  const trial = {...task, trace_filepath, ...pick(answer, metrics)};
  if (answer.evidence) trial.evidence = answer.evidence;
  try {
    // A replacement that also has a missing grade cannot be acknowledged yet.
    // Regrade its saved artifact in place, without a second Student invocation.
    const grade = await driver.grade({...task, artifact: answer.artifact, regrade});
    if (!Number.isFinite(grade?.score) || grade.score < 0 || grade.score > 100) throw new Error("Missing score");
    trial.score = grade.score;
    if (typeof grade.passed === "boolean") trial.passed = grade.passed;
  } catch {
    trial.score = null;
    trial.error_reason = "grading_failed";
  }
  save({...slot, trial});
  slot.trial = trial;
}

// Receipts can change between waves. The authorized tasks, version, limits
// and repetitions cannot. A project reserves both sides of each split.
function dispatchPlan(inputs) {
  const { evaluation: batch, concurrency, executor_concurrency: cap = concurrency } = inputs;
  if (!Number.isSafeInteger(cap) || cap < 1 || !Array.isArray(batch?.case_ids) ||
      new Set(batch.case_ids).size !== batch.case_ids.length ||
      !Number.isSafeInteger(batch.repetitions) || batch.repetitions < 1) throw new Error("Invalid evaluation plan");
  const { split, side, candidate_id, skill_text, case_ids, repetitions } = batch;
  const { dynamic_trials, max_trials, trial_budget: budget } = inputs;
  if (dynamic_trials === false) {
    const { max_train: train, max_test: test } = budget ?? {};
    if (![train, test, max_trials].every(n => Number.isSafeInteger(n) && n > 0 && n % 2 === 0) ||
        (inputs.estimated_trials !== undefined && inputs.estimated_trials !== max_trials) ||
        (budget?.estimated_train !== undefined && budget.estimated_train !== train) ||
        (budget?.estimated_test !== undefined && budget.estimated_test !== test) ||
        (inputs.train_runs_per_case !== undefined && inputs.train_runs_per_case !== repetitions) ||
        (inputs.runs_per_case !== undefined && inputs.runs_per_case !== repetitions) ||
        (inputs.training !== undefined && inputs.training * repetitions * 2 !== train) ||
        (inputs.test !== undefined && inputs.test * repetitions * 2 !== test) ||
        repetitions < 2 || repetitions > 50 ||
        train + test !== max_trials || !["train","test"].includes(split) || !["baseline","candidate"].includes(side) ||
        case_ids.length * repetitions * 2 !== (split === "train" ? train : test)) {
      throw new Error("Invalid fixed project budget");
    }
  }
  // The executor's local ceiling can change when renewing a grant. A lower
  // ceiling must not invalidate existing answers or allow a new arm.
  return digest([concurrency, dynamic_trials, max_trials, budget?.max_train, budget?.max_test,
    split, side, candidate_id, skill_text, case_ids, repetitions]);
}

// load() rechecks the live capability, phase and authorized version. No task list,
// model, command, grade or concurrency limit is accepted from the invoker.
export async function evaluate(mode, {directory, load, prepare, report, progress, evidenceId, approvedRetryId}) {
  if (!["run", "status", "regrade", "retry"].includes(mode)) throw new Error("Invalid operation");
  const initial = load();
  const {exp_id, round, plan_id, inputs} = initial;
  const {evaluation: batch, concurrency:authorized} = inputs;
  if (!plan_id || !batch || !Number.isSafeInteger(authorized) || authorized < 1 || authorized > 32) {
    throw new Error("Missing plan");
  }
  const dispatch = dispatchPlan(inputs);
  const fixed = inputs.dynamic_trials === false;
  if (fixed && mode === "retry") throw new Error("Fixed project budget permits regrading only");
  const root = join(directory, digest([exp_id, round, plan_id]));
  mkdirSync(root, {recursive: true, mode: 0o700});
  // A separate SQLite write lock bounds concurrency across ALL versions in this
  // plan. OS releases it on crash. Readers still see every committed checkpoint.
  const lock = new DatabaseSync(join(root, "writer.sqlite"));
  const db = new DatabaseSync(join(root, "checkpoint.sqlite"));
  try {
    let active = false;
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (mode !== "status" || error.errcode !== 5) throw error; // SQLITE_BUSY
      active = true;
    }
    if (mode === "status" && !active) lock.exec("ROLLBACK");
    // Keep every transition durable without creating a rollback journal for each
    // answer and grade. Status readers may run while a checkpoint is committed.
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    db.exec("CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const get = db.prepare("SELECT value FROM checkpoints WHERE id = ?");
    const put = db.prepare("INSERT OR REPLACE INTO checkpoints VALUES (?, ?)");
    const save = s => put.run(s.trial_id, JSON.stringify(s));
    const arm = pick(batch, ["split", "side", "candidate_id"]);
    // One durable replacement per original slot. Never overwrite the failed attempt.
    const replacementId = id => digest(["retry", id]);
    const slots = batch.case_ids.flatMap(case_id => Array.from({length: batch.repetitions}, (_, i) => {
      const repeat = i + 1;
      const trial_id = digest([exp_id, round, plan_id, arm, case_id, repeat]);
      const saved = get.get(replacementId(trial_id)) ?? get.get(trial_id);
      return saved ? JSON.parse(saved.value) : {case_id, repeat, trial_id};
    }));
    const key = s => JSON.stringify([s.case_id, s.repeat]);
    function reconcile(current) {
      const remote = new Map(current.recorded.map(s => [key(s), s]));
      for (const s of slots) {
        const entry = remote.get(key(s));
        if (s.replaces && !s.acknowledged && entry?.trial_id === s.replaces && entry.scored === false) {
          s.reported = false;
          continue;
        }
        if (s.replaces && !entry) throw new Error("Missing original trial");
        if (entry && (entry.trial_id !== s.trial_id || !s.trial || (entry.scored && s.trial.score === null))) {
          throw new Error("Conflicting writer or missing local checkpoint");
        }
        // The remote slot lists no score. An ID match alone cannot confirm our payload.
        s.reported = !!entry && s.acknowledged === true && entry.scored === (s.trial.score !== null);
      }
    }
    reconcile(batch);
    if (mode === "status") return result(slots, batch.split === "train", active && get.get("active")?.value === digest(arm), evidenceId);
    if (fixed) {
      // Keep one durable identity per arm, including on restart or loss of
      // the last receipt. Never spend the same reservation on a second version.
      const key = "project:" + arm.split + ":" + arm.side;
      const prior = get.get(key);
      if (prior && prior.value !== dispatch) throw new Error("Fixed project arm changed");
      // Legacy evaluators could spend a second invocation without a scored
      // replacement reaching UEP. Check the whole locked plan, even if this
      // invocation starts on a different side. Only trial keys are SHA-256s.
      const usage = db.prepare(`SELECT COUNT(*) AS used, SUM(CASE
        WHEN NOT json_valid(value) THEN 1
        WHEN json_type(value, '$.replaces') IS NOT NULL THEN 1
        WHEN json_extract(value, '$.trial_id') IS NOT id THEN 1 ELSE 0 END) AS incompatible
        FROM checkpoints WHERE length(id) = 64`).get();
      const newAnswers = mode === "run" ? slots.filter(s => !s.started).length : 0;
      if (usage.incompatible || usage.used + newAnswers > inputs.max_trials) {
        throw new Error("Existing checkpoints conflict with the fixed project budget");
      }
      if (!prior) put.run(key, dispatch);
    }
    put.run("active", digest(arm));
    const driver = await prepare(inputs);
    if (!driver?.identity || typeof driver.identity !== "string" ||
        typeof driver.answer !== "function" || typeof driver.grade !== "function") throw new Error("Missing driver");
    const cap = driver.maxConcurrency ?? authorized;
    if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("Invalid executor concurrency");
    const ceiling = inputs.executor_concurrency ?? authorized;
    const concurrency = Math.min(authorized, ceiling, cap);
    const previous = get.get("driver");
    if (previous && previous.value !== driver.identity) throw new Error("Executor or grader changed");
    if (!previous) put.run("driver", driver.identity);

    async function waves(pending, step) {
      for (let i = 0; i < pending.length; i += concurrency) {
        const live = load();
        if (live.exp_id !== exp_id || live.round !== round || live.plan_id !== plan_id ||
            dispatchPlan(live.inputs) !== dispatch ||
            (live.inputs.executor_concurrency ?? authorized) !== ceiling) throw new Error("Plan changed");
        reconcile(live.inputs.evaluation);
        await step(pending.slice(i, i + concurrency));
      }
    }
    async function submit(ready) {
      // A second missing score cannot replace the original missing receipt.
      ready = ready.filter(s => !s.replaces || s.trial.score !== null);
      if (!ready.length) return;
      await report({kind: "trials", ...arm, trials: ready.map(s => s.trial)});
      db.exec("BEGIN IMMEDIATE");
      for (const s of ready) {
        s.reported = s.acknowledged = true;
        save(s);
      }
      db.exec("COMMIT");
    }
    function stopOnFailure(wave) {
      if (wave.some(s => s.trial && !s.answer)) throw new Error("Trial failed without a recoverable artifact");
    }
    async function run(wave) {
      const jobs = await Promise.allSettled(wave.map(async s => {
        s.acknowledged = false;
        await execute(s, driver, batch, save, mode === "regrade");
      }));
      await submit(wave.filter((_, j) => jobs[j].status === "fulfilled"));
      if (jobs.some(job => job.status === "rejected")) throw new Error("Unresolved trial");
      stopOnFailure(wave);
    }
    if (mode === "retry") {
      const index = slots.findIndex(s => s.trial_id === approvedRetryId);
      const original = slots[index];
      if (batch.split !== "train" || !original?.reported || original.replaces || original.trial.score !== null) {
        throw new Error("Expected one approved, acknowledged missing training trial");
      }
      await waves([original], async () => {
        if (!original.reported) throw new Error("Missing original trial");
        const {case_id, repeat, trial_id} = original;
        const fresh = {case_id, repeat, replaces: trial_id, trial_id: replacementId(trial_id)};
        slots[index] = fresh;
        await run([fresh]);
      });
      return result(slots, true);
    }
    // Replay exactly what was saved before regrading or spending any more Student calls.
    await waves(slots.filter(s => s.trial && !s.reported), submit);
    if (mode === "regrade") {
      await waves(slots.filter(s => s.answer && s.trial?.score == null), run);
    } else {
      await waves(slots.filter(s => s.started && !s.trial), run);
      stopOnFailure(slots);
      const fresh = slots.filter(s => !s.started);
      // Announce the first batch once. Later waves already send scoring receipts.
      if (fresh.length && progress) {
        await progress({kind:"progress",phase:"dispatching",...arm,batch_size:Math.min(fresh.length,concurrency)});
      }
      await waves(fresh, run);
    }
    return result(slots, batch.split === "train");
  } finally {
    db.close();
    lock.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const readEvidence = args[0] === "evidence";
  const evidenceId = readEvidence ? args.pop() : undefined;
  const [, id, split, side, candidate, ...extra] = args;
  const mode = readEvidence ? "status" : args[0];
  const {UEP_EVALUATION_DIR: directory, UEP_EVALUATOR_MODULE: module, UEP_HANDOFF_FILE: file} = process.env;
  const checkOnly = mode === "check" && args.length === 2;
  const approvedRetryId = process.env.UEP_APPROVED_RETRY_TRIAL_ID;
  const retry = mode === "retry" && split === "train" && /^[0-9a-f]{64}$/.test(approvedRetryId ?? "");
  const validBatch = !extra.length && (retry || ["run","status","regrade"].includes(mode)) &&
    ["train","test"].includes(split) && ["baseline","candidate"].includes(side) &&
    (!readEvidence || split === "train" && /^[0-9a-f]{64}$/.test(evidenceId)) &&
    (candidate === undefined || side === "candidate" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(candidate));
  if (!/^[0-9a-f]{32}$/.test(id) || !(checkOnly || validBatch)) {
    console.error("Usage: evaluate.mjs check HANDOFF_ID");
    console.error("       evaluate.mjs run|status|regrade HANDOFF_ID train|test baseline|candidate [CANDIDATE_ID]");
    console.error("       evaluate.mjs retry HANDOFF_ID train baseline|candidate [CANDIDATE_ID] (requires UEP_APPROVED_RETRY_TRIAL_ID)");
    console.error("       evaluate.mjs evidence HANDOFF_ID train baseline|candidate [CANDIDATE_ID] TRIAL_ID");
    process.exitCode = 1;
    return;
  }
  if (!directory || !isAbsolute(directory) || (file && !isAbsolute(file)) ||
      (mode !== "status" && (!module || !isAbsolute(module)))) {
    console.error("Configure UEP_EVALUATION_DIR and a trusted UEP_EVALUATOR_MODULE using absolute paths.");
    process.exitCode = 1;
    return;
  }
  mkdirSync(directory, {recursive:true, mode:0o700});
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Private evaluation directory required");
  }
  const client = fileURLToPath(new URL("../../skills/uep/scripts/uep.mjs", import.meta.url));
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [
    client, "handoff", id, ...(file ? ["--handoff-file", file] : []), "--action", ...args,
  ], {stdio: ["ignore","pipe","pipe"], encoding: "utf8", maxBuffer: 16 * 1024 * 1024}));
  if (checkOnly) {
    const {inputs} = call("inputs");
    const {checkDeployment} = await import(pathToFileURL(module).href);
    console.log(JSON.stringify(await checkDeployment(inputs)));
    return;
  }
  function report(body) {
    const path = join(directory, randomUUID() + ".json");
    writeFileSync(path, JSON.stringify(body), {mode:0o600, flag:"wx"});
    try { call("report", "--report-file", path); } finally { unlinkSync(path); }
  }
  const output = await evaluate(mode, {
    directory, evidenceId, approvedRetryId,
    load: () => call("inputs", "--split", split, "--side", side, ...(candidate ? ["--candidate-id", candidate] : [])),
    prepare: async plan => (await import(pathToFileURL(module).href)).prepare(plan),
    report, progress:report,
  });
  console.log(JSON.stringify(output));
}

if (import.meta.main) main().catch(() => {
  console.error("Evaluation stopped. Check authorization, operator settings, the active writer and private checkpoints before resuming.");
  process.exitCode = 1;
});
