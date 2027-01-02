// Local Console client for the portable UEP skill. Never print raw Console responses.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function walkFiles(rootDir, curDir = rootDir, out = []) {
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(curDir, entry.name);
    if (entry.isDirectory()) walkFiles(rootDir, full, out);
    else if (entry.isFile()) {
      const relPath = relative(rootDir, full).split(/[/\\]/).join(posix.sep);
      const bytes = readFileSync(full);
      out.push({ rel_path: relPath, bytes, encoding: "utf8", content: bytes.toString("utf8") });
    }
  }
  return out;
}

function packSkillDir(dir, skillName) {
  const abs = resolve(dir);
  requireValue(existsSync(abs) && lstatSync(abs).isDirectory(), "Skill directory does not exist.");
  const rawFiles = walkFiles(abs).sort((a, b) => Buffer.compare(Buffer.from(a.rel_path), Buffer.from(b.rel_path)));
  requireValue(rawFiles.some((f) => f.rel_path === "SKILL.md"), "Skill directory must contain SKILL.md.");
  const hash = createHash("sha256").update("rsi-skill-v1\0");
  for (const f of rawFiles) {
    hash.update(f.rel_path).update("\0").update(String(f.bytes.byteLength)).update("\0").update(f.bytes).update("\0");
  }
  return {
    name: skillName,
    kind: "skill",
    content_sha256: hash.digest("hex"),
    files: rawFiles.map(({ rel_path, encoding, content }) => ({ rel_path, encoding, content })),
  };
}

// Only inspect an operator-selected directory. Never use a remote path or execute plugin code.
function localAlgorithm(expected) {
  const dir = process.env.UEP_ALGORITHM_DIR?.trim();
  if (!dir) return;
  try {
    if (!isAbsolute(dir) || !lstatSync(join(dir, "SKILL.md")).isFile()) return {status:"unavailable"};
    const {content_sha256} = packSkillDir(dir, "algorithm");
    return { implementation_sha256: content_sha256,
      status: !expected ? "found" : expected === content_sha256 ? "matched" : "mismatch" };
  } catch { return {status:"unavailable"}; }
}

function harborRubric(taskDir) {
  const folder = join(taskDir, "rubric");
  if (existsSync(folder)) requireValue(lstatSync(folder).isDirectory(), "Expected a local rubric directory.");
  const rules = [join(taskDir, "rubric.md"), join(folder, "README.md")].filter(existsSync);
  if (!rules.length) return;
  requireValue(rules.length === 1 && lstatSync(rules[0]).isFile(), "Provide one regular Harbor rubric file.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(rules[0]));
  requireValue(text.trim() && !text.includes("\0"), "Harbor rubric must be non-empty text.");
  return text;
}

function packBenchmarkInput(benchmarkId, targetPath) {
  const abs = resolve(targetPath);
  requireValue(existsSync(abs), "Benchmark path does not exist.");
  const st = lstatSync(abs);
  if (st.isFile()) {
    const raw = JSON.parse(readFileSync(abs, "utf8"));
    if (typeof raw.format === "string") return { ...raw, benchmark_id: benchmarkId };
    return {
      format: "pr48_legacy",
      benchmark: { id: benchmarkId, title: raw.title ?? benchmarkId, ...(raw.benchmark ?? {}) },
      cases: (raw.cases ?? []).map((c) => ({ id: c.id ?? c.case_id, ...c })),
    };
  }
  requireValue(st.isDirectory(), "Benchmark path must be a file or directory.");
  if (existsSync(join(abs, "benchmark_config.toml"))) {
    const files = walkFiles(abs).map(({ rel_path, encoding, content }) => ({ rel_path, encoding, content }));
    return { format: "official", benchmark_id: benchmarkId, files };
  }
  const tasksRoot = existsSync(join(abs, "tasks")) && lstatSync(join(abs, "tasks")).isDirectory() ? join(abs, "tasks") : abs;
  const tasks = readdirSync(tasksRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(tasksRoot, d.name, "instruction.md")) && existsSync(join(tasksRoot, d.name, "task.toml")))
    .map((d) => {
      const taskDir = join(tasksRoot, d.name);
      return {
        task_id: d.name,
        task_dir: taskDir,
        instruction: readFileSync(join(taskDir, "instruction.md"), "utf8"),
        rubric: harborRubric(taskDir),
        task_toml: readFileSync(join(taskDir, "task.toml"), "utf8"),
      };
    });
  requireValue(tasks.length > 0, "No benchmark manifest or Harbor tasks found in directory.");
  return { format: "harbor_ref", benchmark_id: benchmarkId, source_dir: abs, tasks };
}

function readHandoff(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && (process.platform === "win32" ||
        (stat.uid === process.getuid() && !(stat.mode & 0o077)))) {
      return JSON.parse(readFileSync(file, "utf8"));
    }
  } catch { /* Never echo credential data or JSON parse errors. */ }
  throw new Error("Missing or unsafe local handoff. Check the stack and its owner-only handoff file.");
}

// Resolve only this handoff's local binding. A stale pointer must never silently
// send an authorized request to a different stack.
function workbenchBinding(file, id, explicit) {
  // The standard Penguin file locates the instance even when supplied explicitly.
  if (explicit && basename(file) !== "workbench-handoff.json") return;
  const parent = resolve(dirname(file));
  const unsafe = "Invalid or expired Workbench binding. Confirm the current instance and handoff.";
  if (!lstatSync(join(parent, "handoff-bindings", id + ".json"), { throwIfNoEntry: false })) {
    if (explicit) return;
    const l3_url = process.env.PENGUIN_RSI_L3_URL?.trim();
    const console_token = process.env.PENGUIN_RSI_CONSOLE_TOKEN?.trim();
    if (!l3_url && !console_token) return;
    requireValue(l3_url && console_token, unsafe);
    return { l3_url, console_token };
  }
  const dir = join(realpathSync.native(parent), "handoff-bindings");
  const stat = lstatSync(dir);
  requireValue(stat.isDirectory() && realpathSync.native(dir) === dir && (process.platform === "win32" ||
    (stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700)), unsafe);
  const entry = readHandoff(join(dir, id + ".json"));
  requireValue(entry?.version === 1 && typeof entry.expires_at === "string" && Date.parse(entry.expires_at) > Date.now() &&
    typeof entry.config_file === "string" && isAbsolute(entry.config_file) &&
    entry.config_file === join(dirname(entry.config_file), "l3-config.json") &&
    realpathSync.native(entry.config_file) === entry.config_file, unsafe);
  const cfg = readHandoff(entry.config_file);
  requireValue(!cfg?.disconnected && cfg?.l3_url === entry.l3_url, unsafe);
  return cfg;
}

// Local operator metadata only. Never accept a command from a plan or execute it here.
function localEvaluator(file, project, inputs) {
  const registry = join(dirname(file), "uep-evaluators.json");
  if (!lstatSync(registry, {throwIfNoEntry:false})) return;
  const unavailable = {status:"unavailable"};
  try {
    const entries = readHandoff(registry);
    const matches = entries.filter(e => e.project_id === project && e.source_id === inputs.source_id &&
      e.benchmark_id === inputs.benchmark_id);
    if (!matches.length) return;
    const [entry] = matches;
    if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(inputs.benchmark_digest) ||
        entry.benchmark_digest !== inputs.benchmark_digest) return unavailable;
    const path = entry.path;
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path) || realpathSync.native(path) !== path) return unavailable;
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== "win32" &&
        ((stat.uid !== process.getuid() && stat.uid !== 0) || (stat.mode & 0o022) || !(stat.mode & 0o111)))) return unavailable;
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== entry.sha256) return unavailable;
    return {status:"matched", path};
  } catch { return unavailable; }
}

function readExternalReport(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (["preflight", "progress", "candidate", "trials", "freeze", "complete"].includes(value?.kind)) return value;
    }
  } catch { /* A parse error can include private file contents. */ }
  throw new Error("Expected a regular JSON report file of at most 1 MiB with a supported kind.");
}

function evaluationInputs(inputs, query) {
  const item = inputs.evaluation;
  const training = query.split === "train";
  const ids = training ? inputs.training_case_ids : inputs.test_case_ids;
  requireValue(item?.split === query.split && item.side === query.side && item.candidate_id === query.candidate_id &&
    (training || ["baseline","candidate"].includes(inputs.final_side)) &&
    typeof item.skill_text === "string" && Array.isArray(item.recorded) &&
    Array.isArray(ids) && JSON.stringify(item.case_ids) === JSON.stringify(ids) &&
    Number.isSafeInteger(item.repetitions) && item.repetitions === (training ? inputs.train_runs_per_case : inputs.runs_per_case),
    "Missing or mismatched evaluation inputs.");
  const { split, side, candidate_id, skill_text, case_ids, repetitions } = item;
  const recorded = item.recorded.map(({case_id,repeat,trial_id,scored}) => {
    requireValue(typeof case_id === "string" && Number.isSafeInteger(repeat) && typeof scored === "boolean" &&
      (trial_id === undefined || typeof trial_id === "string"), "Invalid trial receipt.");
    return {case_id,repeat,trial_id,scored};
  });
  return { split, side, candidate_id, skill_text, case_ids, repetitions, recorded };
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function budgetFields(plan) {
  const budget = plan.trial_budget;
  return {
    estimated_trials: count(plan.estimated_trials), max_trials: count(plan.max_trials),
    dynamic_trials: typeof plan.dynamic_trials === "boolean" ? plan.dynamic_trials : undefined,
    trial_budget: budget && Object.fromEntries(["estimated_train","estimated_test","max_train","max_test"]
      .map(key => [key, count(budget[key])])),
    executor_concurrency: count(plan.executor_concurrency),
  };
}

function externalReceipt(result, plan = result) {
  const { exp_id, round, status, execution = "external", external_report: report } = result;
  // Keep the established status receipt for dynamic Console workflows.
  const fields = { exp_id, round, status, execution, ...(plan.dynamic_trials === false && budgetFields(plan)) };
  if (!report) return fields;
  const { stage, trial_progress, final_side, final_candidate_id, verified } = report;
  const metrics = ["duration_ms", "n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost"];
  const usage = run => Object.fromEntries(metrics.map(key =>
    [key, Number.isFinite(run?.[key]) && run[key] >= 0 ? run[key] : null]));
  const summary = stats => stats && ({
    ...Object.fromEntries(["score_by_attempt", "score_mean", "score_std", "n_attempt", "pass_rate", "pass@k"]
      .map(key => [key, stats[key]])),
    ...(Array.isArray(stats.usage_by_attempt) && {
      usage_by_attempt: stats.usage_by_attempt.map(usage),
    }),
  });
  const scores = pair => pair && ({ baseline: summary(pair.baseline), candidate: summary(pair.candidate) });
  const { improved, regressed, unchanged, mean_delta } = report;
  return { ...fields, external_report: {
    ...(["exceeded","incompatible"].includes(report.budget_status) && {
      budget_status:report.budget_status,
      budget_warning: report.budget_status === "exceeded"
        ? "Recorded answers exceed the approved budget. No new trials or writes are allowed."
        : "Existing records do not match the approved budget. No new trials or writes are allowed.",
    }),
    ...(report.test_skipped_reason === "no_training_improvement" && {test_skipped_reason:report.test_skipped_reason}),
    status: report.status, stage, final_side, final_candidate_id, verified, train: scores(report.train),
    preflight: report.preflight, started_at: report.started_at,
    ...(report.status === "running" && report.activity && {activity: {
      phase: report.activity.phase, at: report.activity.at, split: report.activity.split, side: report.activity.side,
      batch_size: report.activity.batch_size, candidate_id: report.activity.candidate_id,
    }}),
    ...(report.skill_access && {skill_access: {
      read: report.skill_access.read, mounted: report.skill_access.mounted, unconfirmed: report.skill_access.unconfirmed,
    }}),
    candidates: report.candidates?.map(({ candidate_id, parent_id, accepted, decision_reason, train, test }) => ({
      candidate_id, parent_id, accepted, decision_reason, train: summary(train),
      ...(report.status === "completed" && {test: summary(test)}),
    })),
    trial_progress: { scored: count(trial_progress?.scored), planned: count(trial_progress?.planned),
      recorded: count(trial_progress?.recorded), max_trials: count(trial_progress?.max_trials), invalid: count(trial_progress?.invalid) },
    ...(report.status === "completed" && {
      test: scores(report.test), improved, regressed, unchanged, mean_delta,
      completed_at: report.completed_at, elapsed_ms: report.elapsed_ms, summary: report.summary,
      ...(report.teacher && {teacher: {
        provider: report.teacher.provider, model_id: report.teacher.model_id, thinking: report.teacher.thinking,
        ...usage(report.teacher),
      }}),
    }),
  } };
}

function summary(exp) {
  const { exp_id, source_id, target_id, benchmark_id, algorithm, algorithm_version, current_round, status, active_run_id } = exp;
  const { execution, train_runs_per_case } = exp;
  return {
    exp_id, source_id, target_id, benchmark_id, algorithm, algorithm_version, current_round, status, active_run_id,
    execution, train_runs_per_case, model_id: exp.runtime?.model_id,
  };
}

function runtimeSummary(profile) {
  if (!profile) return undefined;
  const { runner, provider, student_model: model_id, codex_version, thinking } = profile;
  return { runner, provider, model_id, codex_version, thinking };
}

function report(exp, run = exp.active_run ?? exp.latest_run) {
  if (exp.execution === "external") return {
    ...summary(exp), round: exp.current_round, runs_per_case: exp.runs_per_case,
    verification_mode: exp.verification_mode, concurrency: exp.concurrency,
  };
  const round = exp.rounds.find((r) => r.round === (run?.round ?? exp.current_round));
  requireValue(round, "The requested round is unavailable.");
  const stage = Object.entries(round.stages).find(([, s]) => s.status === "running" || s.status === "failed");
  return {
    ...summary(exp), round: round.round, runs_per_case: exp.runs_per_case,
    ...(exp.concurrency !== undefined ? { concurrency: exp.concurrency } : {}),
    verification_mode: exp.verification_mode,
    run_id: run?.run_id ?? null, run_status: run?.status ?? null, stage: stage?.[0] ?? null,
    diagnostic: { baseline: round.diagnostic_baseline_score, candidate: round.diagnostic_candidate_score },
    holdout: { baseline: round.holdout_baseline_score, candidate: round.holdout_candidate_score },
    gate_policy: exp.gate_policy ?? "score_strict",
    pareto_improved: round.pareto_improved ?? null,
    gate_status: round.status === "no_change" ? null : round.gate_status, regressions: round.regressions.length,
    proof_issued: round.status !== "failed" && !!round.proof_sha256,
    ...(exp.seed_session_ids ? { seed_session_ids: exp.seed_session_ids } : {}),
  };
}

// Keep project policy in the installed runtime. Never evaluate commands or read a handoff for this mode.
function packageName(dir) {
  try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name; }
  catch { return null; }
}

function installedRuntime() {
  const checkout = fileURLToPath(new URL("../../../", import.meta.url));
  const stack = join(checkout, "packages", "rsi-stack");
  const bin = join(stack, "dist", "bin.js");
  if (packageName(checkout) === "universal-evolution-protocol" &&
      packageName(stack) === "@prismshadow/rsi-stack" && existsSync(bin)) return bin;
  let tree = realpathSync(process.cwd());
  while (dirname(tree) !== tree && !existsSync(join(tree, ".git"))) tree = dirname(tree);
  if (dirname(tree) === tree) tree = realpathSync(process.cwd());
  // A local Penguin install already ships the matching project runtime.
  const penguin = process.env.PENGUIN_HOME || join(homedir(), ".penguin", "data");
  const plugin = join(penguin, "plugins", "node_modules", "@penguinharness", "rsi-experiment-workbench");
  const bundled = join(plugin, "dist", "uep-rsi.js");
  if (isAbsolute(plugin) && packageName(plugin) === "@penguinharness/rsi-experiment-workbench" && existsSync(bundled)) {
    const rel = relative(tree, realpathSync(bundled));
    if (isAbsolute(rel) || rel.startsWith(".." + sep)) return bundled;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = process.platform === "win32"
      ? join(dir, "node_modules", "@prismshadow", "rsi-stack", "dist", "bin.js")
      : join(dir, "uep-rsi");
    if (!existsSync(file) || file.split(sep).includes(".bin")) continue;
    const entry = realpathSync(file);
    const rel = relative(tree, entry);
    if (!isAbsolute(rel) && !rel.startsWith(".." + sep)) continue;
    const folder = dirname(dirname(entry));
    if (entry === join(folder, "dist", "bin.js") && packageName(folder) === "@prismshadow/rsi-stack") return entry;
  }
}

function projectCommand(args) {
  const configured = process.env.UEP_RSI_BIN;
  const bin = configured ?? installedRuntime();
  requireValue(Number(process.versions.node.split(".")[0]) >= 24, "UEP project mode requires Node 24 or newer.");
  requireValue(bin && isAbsolute(bin) && existsSync(bin),
    "Build the UEP checkout or install a project-capable @prismshadow/rsi-stack. UEP_RSI_BIN can point to its absolute dist/bin.js.");
  const result = spawnSync(process.execPath, [bin, ...args], { stdio: "inherit" });
  requireValue(!result.error, "Cannot start the UEP project runtime.");
  process.exitCode = result.status ?? 1;
}

// Filter the local Penguin session list before any output reaches the coordinator.
function penguinTeacher() {
  const id = process.env.PENGUIN_SESSION_ID;
  requireValue(id?.trim() && !process.stdin.isTTY, "Pipe Penguin session metadata from the receiving chat.");
  let rows;
  try { rows = JSON.parse(readFileSync(0, "utf8")); }
  catch { throw new Error("Invalid Penguin session metadata."); }
  const matches = Array.isArray(rows) ? rows.filter(row => row?.sessionId === id) : [];
  requireValue(matches.length === 1, "Could not identify the receiving Penguin session.");
  const { provider, modelId, thinkingLevel } = matches[0];
  requireValue([provider, modelId].every(s => typeof s === "string" && /^[\w][\w.:/-]{0,159}$/.test(s) &&
    !/^(external|default|unknown|auto)$/i.test(s)) && ["low","medium","high","xhigh","max"].includes(thinkingLevel),
    "Could not confirm the optimization model and thinking level.");
  return { provider, model_id: modelId, thinking_level: thinkingLevel };
}

async function main() {
  const { commands, parseCommand } = await import("./commands.mjs");
  if (process.argv.length === 3 && process.argv[2] === "--help") return commands;
  const { positionals, values } = parseCommand(process.argv.slice(2));
  const [action, id, arg, benchmark] = positionals;
  if (action === "penguin-teacher") return penguinTeacher();
  if (action === "panel") {
    const dir = values["codex-home"];
    requireValue(dir === undefined || isAbsolute(dir), "Use an absolute Codex home.");
    projectCommand(["open", "--panel-only", ...(dir ? ["--driver","codex","--codex-home",dir] : [])]);
    return;
  }
  const creating = action === "create";
  const deploying = action === "deploy";
  const verification = ["plan", "report"].includes(action);
  const binding = action === "bind-source";
  if (deploying || verification || action === "show") requireValue(/^exp_[a-zA-Z0-9_-]+$/.test(id), "Invalid experiment ID.");
  if (deploying || verification) requireValue(/^[1-9]\d*$/.test(arg), "Specify a positive round number.");

  const home = process.env.RSI_SERVER_HOME?.trim() || join(homedir(), ".penguin", "rsi-server");
  if (binding) {
    requireValue(/^[A-Za-z0-9_-]{1,64}$/.test(id), "Invalid source ID.");
    requireValue(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(arg), "Endpoint URL must be a local http://127.0.0.1:PORT URL.");
    const driver = values.driver ?? "custom";
    const adminFile = join(home, "admin-token");
    requireValue(existsSync(adminFile), "Missing local L3 admin token.");
    const adminToken = readFileSync(adminFile, "utf8").trim();
    const l3Url = process.env.RSI_L3_URL || "http://127.0.0.1:7373";
    const projectId = process.env.RSI_PROJECT_ID || "default_project";
    const adminReq = async (route, body) => {
      const res = await fetch(l3Url + route, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + adminToken, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await res.json().catch(() => null);
      requireValue(res.ok && json, `L3 admin request failed (${res.status}).`);
      return json;
    };
    const baseCaps = {
      traces: { list: true, pull: true, push: true, source_replay: true },
      skills: { pull: true, push: true, rollback: true, needs_manual_approval: false, scopes: ["user"], writable: true },
      hooks: { install: false, events: [] },
      eval: { run: true },
    };
    await adminReq("/admin/v1/sources", {
      source_id: id, project_id: projectId, agent_id: null, harness_type: driver,
      access_level: "gray_box", connection_modes: ["push", "pull"],
      capabilities: baseCaps, endpoint_url: arg,
    });
    const ingest = await adminReq(`/admin/v1/sources/${encodeURIComponent(id)}/tokens`, {
      role: "ingest", name: "uep-bind-ingest", scopes: ["traces:push"],
    });
    const control = await adminReq(`/admin/v1/sources/${encodeURIComponent(id)}/tokens`, {
      role: "control", name: "uep-bind-control",
      scopes: ["control:read", "skills:write", "hooks:read", "hooks:manage", "eval:run"],
    });
    await adminReq("/admin/v1/sources", {
      source_id: id, project_id: projectId, agent_id: null, harness_type: driver,
      access_level: "gray_box", connection_modes: ["push", "pull"],
      capabilities: baseCaps, endpoint_url: arg, control_token: control.secret,
    });
    const consoleIssued = await adminReq("/admin/v1/console-tokens", {
      project_id: projectId, agent_id: null, name: `uep-${id}`,
      scopes: ["experiment:read", "experiment:run", "sources:manage", "skills:deploy_approved", "skills:override", "skills:rollback"],
    });
    const sessRes = await fetch(`${l3Url}/console/v1/session`, {
      headers: { authorization: "Bearer " + consoleIssued.secret },
    });
    const sess = await sessRes.json();
    const toKeyMap = (list) => Object.fromEntries(
      (Array.isArray(list) ? list : [])
        .filter((k) => k && typeof k.key_id === "string" && typeof k.public_key === "string")
        .map((k) => [k.key_id, k.public_key]),
    );
    const handoffOut = resolve(values["handoff-file"] ?? join(home, `handoff-${id}.json`));
    const credsOut = resolve(values["credentials-file"] ?? join(home, `credentials-${id}.json`));
    mkdirSync(dirname(handoffOut), { recursive: true });
    mkdirSync(dirname(credsOut), { recursive: true });
    writeFileSync(handoffOut, JSON.stringify({
      version: 1, l3_url: l3Url, console_token: consoleIssued.secret,
      project_id: projectId, agent_id: null, source_id: id, driver,
      updated_at: new Date().toISOString(),
    }, null, 2) + "\n", { mode: 0o600 });
    writeFileSync(credsOut, JSON.stringify({
      version: 1, source_id: id, l2_url: arg, l3_url: l3Url,
      project_id: projectId, agent_id: null, driver,
      ingest_token: ingest.secret, control_token: control.secret,
      proof_keys: toKeyMap(sess.proof_keys), publisher_keys: toKeyMap(sess.publisher_keys),
      updated_at: new Date().toISOString(),
    }, null, 2) + "\n", { mode: 0o600 });
    return { ok: true, source_id: id, endpoint_url: arg, driver, handoff_file: handoffOut, credentials_file: credsOut };
  }

  const explicitFile = values["handoff-file"];
  const file = explicitFile ?? (process.env.PENGUIN_RSI_HANDOFF_FILE?.trim() || join(home, "workbench-handoff.json"));
  const local = action === "handoff" && /^[a-f0-9]{32}$/.test(id)
    ? workbenchBinding(file, id, !!explicitFile) : undefined;
  const h = local ?? readHandoff(file);
  requireValue(typeof h?.l3_url === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(h.l3_url) &&
    typeof h.console_token === "string" && h.console_token.trim() && (local || (h.version === 1 &&
    [h.project_id, h.source_id, h.driver].every((s) => typeof s === "string" && s.trim()) &&
    (h.agent_id === null || typeof h.agent_id === "string"))),
    "Expected a local v1 stack handoff.");

  async function request(path, body, credential = h.console_token) {
    const health = path === "/healthz";
    let response;
    try {
      response = await fetch(h.l3_url + (health ? "" : "/console/v1") + path, {
        redirect: "error", signal: AbortSignal.timeout(action === "preview-bench" ? 100000 : 15000),
        headers: health ? {} : { authorization: "Bearer " + credential, "content-type": "application/json" },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (["EPERM", "EACCES"].includes(error.cause?.code)) throw new Error("Local network access denied.");
      throw new Error(body ? "Submission unconfirmed. Inspect with list or show before any further action."
        : "Cannot reach the local UEP server.");
    }
    const data = await response.json().catch(() => null);
    const code = data?.error?.code;
    const reason = typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? " " + code : "";
    requireValue(response.ok && data, "UEP request failed (HTTP " + response.status + reason + "). Check with list or show.");
    return data;
  }

  const service = await request("/healthz");
  requireValue(service.ok && service.service === "rsi-server" && service.protocol_version === "v1",
    "Unexpected service on the local UEP port.");
  const session = await request("/session");
  const matches = (e) => e.project_id === h.project_id && e.agent_id === h.agent_id;
  requireValue((local || matches(session)) && session.scopes.includes("experiment:read"), "Console binding mismatch.");
  const bound = (e) => matches(e) && e.source_id === h.source_id;
  const canRun = session.scopes.includes("experiment:run");
  if (action === "preview-bench") {
    requireValue(canRun && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\/tree\/[\w.-]+(?:\/[\w.-]+)*)?$/.test(id) &&
      !id.split("/").some(p => p === "." || p === "..") && !/gh[pousr]_|github_pat_/i.test(id),
      "Use a public GitHub URL and an authorized local Workbench.");
    const result = await request("/benchmarks/import", {format:"workbench_source",github_url:id,preview:true});
    const { format, snapshot_sha, content_sha256, split_digest, diagnostic, holdout, needs_split, status } = result;
    return { format, snapshot_sha, content_sha256, split_digest, diagnostic, holdout, needs_split, status, saved:false };
  }
  if (action === "handoff") {
    const op = values.action ?? "status";
    const projectRun = session.scopes.includes("project:preview") && session.scopes.includes("project:run");
    requireValue((canRun || projectRun) && /^[a-f0-9]{32}$/.test(id), "Use the handoff ID from the approved plan.");
    const { exp_id, round, plan_id, handoff_id } = await request("/handoffs/" + id);
    requireValue(handoff_id === id && typeof exp_id === "string" && /^exp_[\w-]+$/.test(exp_id) &&
      Number.isSafeInteger(round) && round > 0 && typeof plan_id === "string" && /^[a-f0-9]{64}$/.test(plan_id),
      "Invalid handoff reference.");
    const root = `/experiments/${exp_id}/rounds/${round}/handoff`;
    const check = item => requireValue(item.exp_id === exp_id && item.round === round &&
      item.plan_id === plan_id && item.handoff_id === handoff_id, "The handoff does not match this plan.");
    const item = await request(root);
    check(item);
    const binding = { handoff_id, plan_id };
    requireValue(item.execution === "external", "An external handoff is required.");
    // A failed attempt ends dispatch, not the claim. /access still checks the
    // current owner, expiry, revocation and Skill binding before any recovery.
    const recovery = item.status === "failed" && item.external_report?.status === "failed" &&
      item.executor === "skill:" + handoff_id && (op === "inputs" || op === "report");
    if ((!["authorized", "claimed"].includes(item.status) && !recovery) || item.read_only) {
      requireValue(op === "status" || op === "recheck", "This plan is not authorized.");
      return externalReceipt(item);
    }
    if (op === "inputs" || op === "report") {
      requireValue(item.status === "claimed" || recovery, "A claimed external handoff is required.");
    }
    const hash = createHash("sha256").update("rsi-skill-v1\0");
    const files = ["SKILL.md", "scripts/commands.mjs", "scripts/uep.mjs"];
    requireValue(JSON.stringify(item.handoff_skill?.files) === JSON.stringify(files), "Unexpected handoff Skill files.");
    for (const file of files) {
      const path = new URL("../" + file, import.meta.url);
      requireValue(lstatSync(path).isFile(), "Unexpected handoff Skill file.");
      const data = readFileSync(path);
      hash.update(file).update("\0").update(String(data.length)).update("\0").update(data).update("\0");
    }
    requireValue(item.handoff_skill?.source === "skills/uep" && item.handoff_skill.version === "1" &&
      item.handoff_skill.digest === hash.digest("hex"), "Install the trusted Skill matching this handoff.");
    const body = { ...binding };
    if (op === "report") body.report = readExternalReport(values["report-file"]);
    if (op === "inputs" && values.split) {
      body.evaluation = { split: values.split, side: values.side, candidate_id: values["candidate-id"] };
    }
    const access = await request(root+"/access",binding);
    check(access);
    requireValue(/^[a-f0-9]{64}$/.test(access.capability), "Expected scoped handoff access.");
    const result = await request(root+"/skill/"+op,body,access.capability);
    check(result);
    if (op === "inputs") {
      requireValue(typeof result.inputs?.before === "string" && Array.isArray(result.inputs.training_case_ids),
        "Missing external RSI training inputs.");
      const keys = ["before","training_case_ids","seed_evidence","source_id","target_id","scope","benchmark_id","benchmark_digest",
        "split_digest","train_runs_per_case","runs_per_case","concurrency","algorithm","algorithm_version","estimated_trials","dynamic_trials",
        "algorithm_config","default_schedule","trial_budget","max_trials","executor_concurrency","test_skipped_reason","reproduction","harness_version","preflight","benchmark_release","provider","student","thinking","skill_name","binding_id","generation","digest","training","test","harness","final_side","final_candidate_id"];
      if (["baseline","candidate"].includes(result.inputs.final_side)) keys.push("test_case_ids","test_candidate_ids");
      const inputs = Object.fromEntries(keys.map(key => [key,result.inputs[key]]));
      if (body.evaluation) inputs.evaluation = evaluationInputs(result.inputs, body.evaluation);
      return { exp_id, round, ...(body.evaluation && {plan_id}), inputs,
        local_evaluator: body.evaluation ? undefined : localEvaluator(file, session.project_id, inputs),
        local_algorithm:localAlgorithm(result.inputs.reproduction?.implementation_sha256) };
    }
    return externalReceipt(result, item);
  }
  const algorithms = (session.features?.external_algorithms ?? []).map((a) => a.name);
  if (action === "list") {
    const { experiments } = await request("/experiments");
    const { benchmarks } = await request("/benchmarks");
    return {
      project_id: h.project_id, source_id: h.source_id, agent_id: h.agent_id, can_run: canRun, algorithms,
      runtime: runtimeSummary(session.features?.experiment_runtime),
      benchmarks: benchmarks.map((b) => b.benchmark_id),
      experiments: experiments.filter(bound).map(summary),
    };
  }
  if (action === "import-session") {
    requireValue(canRun && h.source_id === id, "Check source ID and experiment:run permission.");
    const raw = JSON.parse(readFileSync(resolve(arg), "utf8"));
    const records = Array.isArray(raw.records)
      ? raw.records
      : Array.isArray(raw.messages)
        ? raw.messages.map((m, i) => ({
            id: m.id ?? `msg_${i + 1}`,
            seq: i + 1,
            type: "model_msg",
            ts: m.ts ?? new Date().toISOString(),
            payload: {
              role: m.role === "assistant" ? "assistant" : "user",
              type: "text",
              text: m.text ?? m.content ?? "",
            },
          }))
        : undefined;
    const ack = await request("/sessions/import", {
      ...raw,
      ...(records ? { records } : {}),
      source_id: id,
    });
    return { source_id: id, session_id: ack.session_id, stored_revision: ack.stored_revision, accepted: ack.accepted };
  }
  if (action === "import-bench") {
    requireValue(canRun, "Check experiment:run permission.");
    const payload = packBenchmarkInput(id, arg);
    const { benchmark: b } = await request("/benchmarks/import", payload);
    return { benchmark_id: b.benchmark_id, case_count: b.case_ids.length, split: b.split };
  }
  if (creating) {
    requireValue(canRun && h.source_id === id, "Check source ID and experiment:run permission.");
    const { sources } = await request("/sources");
    requireValue(sources.some((s) => bound(s) && s.harness_type === h.driver), "Local source binding changed.");
    const skillBundle = values["skill-dir"] ? packSkillDir(values["skill-dir"], arg) : undefined;
    const seedSessionIds = values["seed-session"]
      ? values["seed-session"].split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    requireValue(Array.isArray(session.features?.external_algorithms), "Update UEP for external handoffs.");
    const { experiment } = await request("/verifications", {
      verification_mode: "evolve", execution: "external", canvas_id: values["canvas-id"],
      train_runs_per_case: values["train-runs"] ?? 1,
      source_id: id, skill_name: arg, benchmark_id: benchmark, algorithm: values.algorithm,
      runs_per_case: values.runs ?? 3,
      ...(values.concurrency !== undefined ? { concurrency: values.concurrency } : {}),
      ...(skillBundle ? { skill_bundle: skillBundle } : {}),
      ...(seedSessionIds?.length ? { seed_session_ids: seedSessionIds } : {}),
      runtime: { provider: values.provider, model_id: values.model, thinking: values.thinking },
    });
    requireValue(experiment.execution === "external", "Unexpected execution mode.");
    return report(experiment);
  }

  const path = "/experiments/" + id;
  const { experiment: exp } = await request(path);
  requireValue(bound(exp) && exp.exp_id === id, "Experiment does not match this source.");
  if (verification) {
    requireValue(exp.execution === "external", "An external plan is required.");
    const route = path + "/rounds/" + arg + "/" + action;
    const round = Number(arg);
    if (action === "report") {
      const data = await request(route);
      requireValue(data.exp_id === id && data.round === round, "Unexpected report.");
      return externalReceipt(data);
    }
    requireValue(canRun && exp.current_round === round, "Choose a current round with run permission.");
    const plan = await request(route, { concurrency: values.concurrency });
    return {
      exp_id: id, round, algorithm: plan.algorithm, algorithm_version: plan.algorithm_version, execution: exp.execution,
      plan_id: plan.plan_id, target_id: plan.target.target_id, version: plan.target.version.digest,
      benchmark_id: plan.benchmark_id, diagnostic: plan.diagnostic, holdout: plan.holdout,
      runs_per_case: plan.runs_per_case, train_runs_per_case: plan.train_runs_per_case,
      concurrency: plan.concurrency, ...budgetFields(plan),
      algorithm_config: plan.algorithm_config, default_schedule: plan.default_schedule,
    };
  }
  if (deploying) {
    requireValue(exp.execution !== "external", "External results cannot authorize deployment.");
    const round = exp.rounds.find((r) => r.round === Number(arg));
    requireValue(round && round.gate_status === "approved" && round.candidate_hash, "Round is not approved for deployment.");
    const deployed = await request(`${path}/rounds/${arg}/deploy`, {
      candidate_hash: round.candidate_hash,
      rollout_stage: "canary",
    });
    return {
      exp_id: id, round: Number(arg), gate_decision: deployed.gate_decision,
      proof_sha256: deployed.proof_sha256, applied: deployed.push?.applied ?? [],
      backup_id: deployed.push?.backup_id ?? null,
    };
  }
  return report(exp);
}

try {
  if (process.argv[2] === "project") {
    requireValue(["status", "open", "catalog", "preview", "import", "plan", "draft", "save-plan", "show",
      "review", "apply", "rollback", "stop"].includes(process.argv[3]), "Unknown UEP project action.");
    projectCommand(process.argv.slice(2));
  } else {
    const output = await main();
    if (output !== undefined) console.log(JSON.stringify(output));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
