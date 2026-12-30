// External, single-host coordinator. UEP owns authorization and the score ledger.
// Only the operator's driver knows the dataset, isolation runtime and private grader.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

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

function result(slots, training, active = false) {
  const count = match => slots.filter(match).length;
  return {
    total: slots.length,
    queued: count(s => !s.started),
    running: count(s => active && s.started && !s.answer),
    unresolved: count(s => !active && s.started && !s.answer),
    answered: count(s => s.answer),
    graded: count(s => s.trial?.score != null),
    missing: count(s => s.trial?.score === null),
    reported: count(s => s.reported),
    ...(training && {training: slots.filter(s => s.reported).map(s => ({
      ...pick(s.trial, ["case_id", "repeat", "trial_id", "score", "passed", "error_reason", ...metrics]),
      skill_access: s.trial.evidence?.skill_access, trace: trainingTrace(s.answer.trace),
    }))}),
  };
}

async function execute(slot, driver, batch, save) {
  const {trial_id, case_id, repeat} = slot;
  const task = {trial_id, case_id, repeat};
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
    if (typeof slot.answer?.artifact !== "string" || !slot.answer.artifact) throw new Error("Missing artifact");
    // Only persist a private artifact reference and the fields needed for a retry.
    slot.answer = {...pick(slot.answer, ["artifact", ...metrics]),
      ...(slot.answer.evidence && {evidence: pick(slot.answer.evidence, evidence)}),
      ...(batch.split === "train" && {trace: trainingTrace(slot.answer.trace)})};
    save(slot);
  }
  const answer = slot.answer;
  const trial = {...task, trace_filepath: "traces/" + trial_id, ...pick(answer, metrics)};
  if (answer.evidence) trial.evidence = answer.evidence;
  try {
    const grade = await driver.grade({...task, artifact: answer.artifact});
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

// load() rechecks the live capability, phase and authorized version. No task list,
// model, command, grade or concurrency limit is accepted from the invoker.
export async function evaluate(mode, {directory, load, prepare, report}) {
  if (!["run", "status", "regrade"].includes(mode)) throw new Error("Invalid operation");
  const initial = load();
  const {exp_id, round, plan_id, inputs} = initial;
  const {evaluation: batch, concurrency} = inputs;
  if (!plan_id || !batch || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error("Missing plan");
  }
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
    const slots = batch.case_ids.flatMap(case_id => Array.from({length: batch.repetitions}, (_, i) => {
      const repeat = i + 1;
      const trial_id = digest([exp_id, round, plan_id, arm, case_id, repeat]);
      const saved = get.get(trial_id);
      return saved ? JSON.parse(saved.value) : {case_id, repeat, trial_id};
    }));
    const key = s => JSON.stringify([s.case_id, s.repeat]);
    function reconcile(current) {
      const remote = new Map(current.recorded.map(s => [key(s), s]));
      for (const s of slots) {
        const entry = remote.get(key(s));
        if (entry && (entry.trial_id !== s.trial_id || !s.trial || (entry.scored && s.trial.score === null))) {
          throw new Error("Conflicting writer or missing local checkpoint");
        }
        s.reported = !!entry && entry.scored === (s.trial.score !== null);
      }
    }
    reconcile(batch);
    if (mode === "status") return result(slots, batch.split === "train", active && get.get("active")?.value === digest(arm));
    put.run("active", digest(arm));
    const driver = await prepare(inputs);
    if (!driver?.identity || typeof driver.identity !== "string" ||
        typeof driver.answer !== "function" || typeof driver.grade !== "function") throw new Error("Missing driver");
    const previous = get.get("driver");
    if (previous && previous.value !== driver.identity) throw new Error("Executor or grader changed");
    if (!previous) put.run("driver", driver.identity);

    const pending = slots.filter(s => mode === "run" ? !s.reported : s.answer && (!s.reported || s.trial?.score === null));
    for (let i = 0; i < pending.length; i += concurrency) {
      const live = load();
      if (live.exp_id !== exp_id || live.round !== round || live.plan_id !== plan_id) throw new Error("Plan changed");
      reconcile(live.inputs.evaluation);
      const wave = pending.slice(i, i + concurrency);
      const jobs = await Promise.allSettled(wave.map(async s => {
        // Replay an unacknowledged receipt before considering any new work.
        if (s.trial && (!s.reported || mode !== "regrade" || s.trial.score !== null)) return;
        await execute(s, driver, batch, save);
        s.reported = false;
      }));
      const ready = wave.filter((s, j) => jobs[j].status === "fulfilled" && s.trial && !s.reported);
      if (ready.length) {
        await report({kind: "trials", ...arm, trials: ready.map(s => s.trial)});
        for (const s of ready) s.reported = true;
      }
      if (jobs.some(job => job.status === "rejected")) throw new Error("Unresolved trial");
    }
    return result(slots, batch.split === "train");
  } finally {
    db.close();
    lock.close();
  }
}

async function main() {
  const [mode, id, split, side, candidate, ...extra] = process.argv.slice(2);
  const {UEP_EVALUATION_DIR: directory, UEP_EVALUATOR_MODULE: module, UEP_HANDOFF_FILE: file} = process.env;
  if (extra.length || !/^[0-9a-f]{32}$/.test(id) || !["run","status","regrade"].includes(mode) ||
      !["train","test"].includes(split) || !["baseline","candidate"].includes(side) ||
      (candidate !== undefined && (side !== "candidate" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(candidate)))) {
    console.error("Usage: evaluate.mjs run|status|regrade HANDOFF_ID train|test baseline|candidate [CANDIDATE_ID]");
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
  const output = await evaluate(mode, {
    directory,
    load: () => call("inputs", "--split", split, "--side", side, ...(candidate ? ["--candidate-id", candidate] : [])),
    prepare: async plan => (await import(pathToFileURL(module).href)).prepare(plan),
    report(body) {
      const path = join(directory, randomUUID() + ".json");
      writeFileSync(path, JSON.stringify(body), {mode:0o600, flag:"wx"});
      try { call("report", "--report-file", path); } finally { unlinkSync(path); }
    },
  });
  console.log(JSON.stringify(output));
}

if (import.meta.main) main().catch(() => {
  console.error("Evaluation stopped. Check authorization, operator settings, the active writer and private checkpoints before resuming.");
  process.exitCode = 1;
});
