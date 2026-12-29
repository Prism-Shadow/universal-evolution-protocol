// Local Console client for the portable UEP skill. Never print raw Console responses.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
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

function readExternalReport(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (["candidate", "trials", "freeze", "complete"].includes(value?.kind)) return value;
    }
  } catch { /* A parse error can include private file contents. */ }
  throw new Error("Expected a regular JSON report file of at most 1 MiB with a supported kind.");
}

function externalReceipt(result) {
  const { exp_id, round, status, execution = "external", external_report: report } = result;
  const fields = { exp_id, round, status, execution };
  if (!report) return fields;
  const { stage, trial_progress, final_side, verified } = report;
  const summary = stats => stats && Object.fromEntries(["score_by_attempt", "score_mean", "score_std", "n_attempt", "pass_rate", "pass@k"]
    .map(key => [key, stats[key]]));
  const scores = pair => pair && ({ baseline: summary(pair.baseline), candidate: summary(pair.candidate) });
  const { improved, regressed, unchanged, mean_delta } = report;
  return { ...fields, external_report: {
    status: report.status, stage, final_side, verified, train: scores(report.train),
    trial_progress: { scored: trial_progress?.scored, planned: trial_progress?.planned, invalid: trial_progress?.invalid },
    ...(report.status === "completed" && { test: scores(report.test), improved, regressed, unchanged, mean_delta }),
  } };
}

function summary(exp) {
  const { exp_id, source_id, target_id, benchmark_id, algorithm, algorithm_version, current_round, status, active_run_id } = exp;
  const { optimizer_model_id, optimizer_wire_api } = exp;
  return {
    exp_id, source_id, target_id, benchmark_id, algorithm, algorithm_version, current_round, status, active_run_id,
    ...(optimizer_model_id && { model_id: exp.runtime?.model_id, optimizer_model_id, optimizer_wire_api }),
  };
}

function runtimeSummary(profile) {
  if (!profile) return undefined;
  const { runner, provider, model_id, codex_version, thinking, optimizer_model_id, optimizer_wire_api } = profile;
  return { runner, provider, model_id, codex_version, thinking, optimizer_model_id, optimizer_wire_api };
}

function report(exp, run = exp.active_run ?? exp.latest_run) {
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

async function main() {
  const { commands, parseCommand } = await import("./commands.mjs");
  if (process.argv.length === 3 && process.argv[2] === "--help") return commands;
  const { positionals, values } = parseCommand(process.argv.slice(2));
  const [action, id, arg, benchmark] = positionals;
  if (action === "panel") {
    const dir = values["codex-home"];
    requireValue(dir === undefined || isAbsolute(dir), "Use an absolute Codex home.");
    projectCommand(["open", "--panel-only", ...(dir ? ["--driver","codex","--codex-home",dir] : [])]);
    return;
  }
  const creating = action === "create";
  const starting = action === "start";
  const deploying = action === "deploy";
  const verification = ["plan", "verify", "report", "pause", "resume", "cancel"].includes(action);
  const binding = action === "bind-source";
  if (starting || deploying || verification || action === "show") requireValue(/^exp_[a-zA-Z0-9_-]+$/.test(id), "Invalid experiment ID.");
  if (starting || deploying || verification) requireValue(/^[1-9]\d*$/.test(arg), "Specify a positive round number.");

  const home = process.env.RSI_SERVER_HOME || join(homedir(), ".penguin", "rsi-server");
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

  const h = readHandoff(values["handoff-file"] ?? process.env.PENGUIN_RSI_HANDOFF_FILE ??
    join(home, "workbench-handoff.json"));
  requireValue(h?.version === 1 && typeof h.l3_url === "string" &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(h.l3_url) &&
    [h.console_token, h.project_id, h.source_id, h.driver].every((s) => typeof s === "string" && s.trim()) &&
    (h.agent_id === null || typeof h.agent_id === "string"),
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
  requireValue(matches(session) && session.scopes.includes("experiment:read"), "Console binding mismatch.");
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
    const plan_id = values["plan-id"], handoff_id = values["handoff-id"];
    requireValue(canRun && /^exp_[\w-]+$/.test(id) && /^[1-9]\d*$/.test(arg) &&
      /^[a-f0-9]{64}$/.test(plan_id) && /^[a-f0-9]{32}$/.test(handoff_id), "Use the IDs from the approved plan.");
    const root = `/experiments/${id}/rounds/${arg}/handoff`;
    const check = item => requireValue(item.exp_id === id && item.round === Number(arg) &&
      item.plan_id === plan_id && item.handoff_id === handoff_id, "The handoff does not match this plan.");
    const item = await request(root);
    check(item);
    const binding = { handoff_id, plan_id };
    const external = item.execution === "external";
    if (external) requireValue(op !== "start", "External RSI is executed by the Teacher. Do not start the internal engine.");
    if (op === "inputs" || op === "report") {
      requireValue(external && !item.read_only && item.status === "claimed", "A claimed external handoff is required.");
    }
    if (!["authorized","claimed"].includes(item.status) || item.read_only) {
      requireValue(op === "status" || op === "recheck" || item.run_id, "This plan is not authorized.");
      if (external) return externalReceipt(item);
      return { exp_id:id,round:item.round,run_id:item.run_id,status:item.status,stage:item.stage,gate:item.gate,
        scored:item.trial_progress?.scored,planned:item.trial_progress?.planned };
    }
    const hash = createHash("sha256").update("rsi-skill-v1\0");
    for (const file of ["SKILL.md","scripts/handoff.mjs"]) {
      const path = new URL("../" + file, import.meta.url);
      requireValue(lstatSync(path).isFile(), "Unexpected handoff Skill file.");
      const data = readFileSync(path);
      hash.update(file).update("\0").update(String(data.length)).update("\0").update(data).update("\0");
    }
    requireValue(item.handoff_skill?.source === "skills/uep" && item.handoff_skill.version === "1" &&
      item.handoff_skill.digest === hash.digest("hex"), "Install the trusted Skill matching this handoff.");
    const body = op === "report" ? { ...binding, report: readExternalReport(values["report-file"]) } : binding;
    const access = await request(root+"/access",binding);
    check(access);
    requireValue(/^[a-f0-9]{64}$/.test(access.capability), "Expected scoped handoff access.");
    const result = await request(root+"/skill/"+op,body,access.capability);
    check(result);
    if (op === "inputs") {
      requireValue(typeof result.inputs?.before === "string" && Array.isArray(result.inputs.training_case_ids),
        "Missing external RSI training inputs.");
      const keys = ["before","training_case_ids","source_id","target_id","scope","benchmark_id","benchmark_digest",
        "split_digest","train_runs_per_case","runs_per_case","concurrency","algorithm","algorithm_version","max_trials",
        "student","thinking","digest","training","test","harness","test_case_ids","final_side"];
      return { exp_id:id, round:item.round, inputs:Object.fromEntries(keys.map(key => [key,result.inputs[key]])) };
    }
    if (external) return externalReceipt(result);
    const {exp_id,round,run_id,status,stage,gate,issue} = result;
    return {exp_id,round,run_id,status,stage,gate,issue,scored:result.trial_progress?.scored,planned:result.trial_progress?.planned};
  }
  const algorithms = (session.features?.experiment_algorithms ?? []).filter((a) => a.stages.auto).map((a) => a.name);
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
    if (values.verification) requireValue(session.features?.verification?.version === 1, "Update UEP for verification plans.");
    const { experiment } = await request(values.verification ? "/verifications" : "/experiments", {
      verification_mode: values.verification,
      source_id: id, skill_name: arg, benchmark_id: benchmark, algorithm: values.algorithm,
      runs_per_case: values.runs,
      ...(values.concurrency !== undefined ? { concurrency: values.concurrency } : {}),
      gate_policy: values.gate,
      ...(skillBundle ? { skill_bundle: skillBundle } : {}),
      ...(seedSessionIds?.length ? { seed_session_ids: seedSessionIds } : {}),
      runtime: { provider: values.provider, model_id: values.model, thinking: values.thinking },
    });
    return report(experiment);
  }

  const path = "/experiments/" + id;
  const { experiment: exp } = await request(path);
  requireValue(bound(exp) && exp.exp_id === id, "Experiment does not match this source.");
  if (verification) {
    requireValue(session.features?.verification?.version === 1, "Update UEP for verification plans.");
    const route = path + "/rounds/" + arg + "/" + action;
    const round = Number(arg);
    const current = exp.rounds.find(r => r.round === round);
    requireValue(current, "The requested round is unavailable.");
    if (action === "report") {
      const data = await request(route);
      requireValue(data.exp_id === id && data.round === round, "Unexpected report.");
      const paired = split => split?.comparisons.map(p => ({
        attempt: p.attempt, paired_cases: p.paired_cases, improved: p.improved,
        unchanged: p.unchanged, regressed: p.regressed, mean_delta: p.mean_delta,
        full_rate_delta_pp: p.full_rate_delta_pp, baseline_stddev: p.baseline?.pooled_stddev,
        candidate_stddev: p.candidate?.pooled_stddev,
      }));
      return {
        exp_id: id, round, algorithm: data.algorithm, algorithm_version: data.algorithm_version, status: data.status, result: data.result, completed: data.completed,
        ...(data.concurrency !== undefined ? { concurrency: data.concurrency } : {}),
        max_trials: data.max_trials, attempts: data.attempts?.length, selected_attempt: data.selected_attempt,
        retries: data.retries?.length, gate: data.gate, proof_issued: data.proof_issued,
        diagnostic: paired(data.statistics?.diagnostic), holdout: paired(data.statistics?.holdout) ?? null,
      };
    }
    requireValue(canRun && exp.verification_mode && exp.current_round === round, "Choose a current verification round with run permission.");
    const body = {};
    if (action === "plan" || action === "verify") {
      requireValue(!exp.active_run && !exp.latest_run, "This round already has a run. Inspect it with show.");
      requireValue((exp.verification_mode === "comparison") === !!values.candidate,
        "Only a fixed comparison requires --candidate SKILL.md.");
      if (values.candidate) {
        const file = lstatSync(values.candidate);
        requireValue(file.isFile() && file.size <= 512 * 1024, "Expected a regular candidate file up to 512 KiB.");
        body.candidate = readFileSync(values.candidate, "utf8");
      }
      if (values.concurrency !== undefined) body.concurrency = values.concurrency;
      if (action === "plan") {
        const plan = await request(route, body);
        return {
          exp_id: id, round, algorithm: plan.algorithm, algorithm_version: plan.algorithm_version, mode: plan.mode, diagnostic_policy: plan.diagnostic_policy,
          plan_id: plan.plan_id, target_id: plan.target.target_id, version: plan.target.version.digest,
          benchmark_id: plan.benchmark_id, diagnostic: plan.diagnostic, holdout: plan.holdout,
          runs_per_case: plan.runs_per_case,
          ...(plan.concurrency !== undefined ? { concurrency: plan.concurrency } : {}),
          max_trials: plan.max_trials, retry_trials: plan.retry_trials,
          max_model_retries: plan.max_model_retries,
        };
      }
      requireValue(/^[a-f0-9]{64}$/.test(values["plan-id"]) && /^[1-9]\d*$/.test(values["max-trials"]) &&
        Number.isSafeInteger(Number(values["max-trials"])), "Pass --plan-id and --max-trials from the approved plan.");
      body.plan_id = values["plan-id"];
      body.max_trials = Number(values["max-trials"]);
    }
    const result = await request(route, body);
    return { exp_id: id, round, run_id: result.run_id, run_status: result.status };
  }
  if (deploying) {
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
  if (!starting) return report(exp);
  requireValue(!exp.verification_mode, "Use plan and verify for this round.");
  requireValue(exp.current_round === Number(arg), "Requested round is not current.");
  requireValue("latest_run" in exp, "Update the local server for first-start support.");
  requireValue(!exp.active_run || exp.active_run.round === exp.current_round, "Another round is still running.");
  if (exp.active_run || exp.latest_run) return report(exp);
  requireValue(canRun && algorithms.includes(exp.algorithm), "Check experiment:run and algorithm availability.");
  if (!exp.seeded_skill) {
    const health = await request("/sources/" + encodeURIComponent(h.source_id) + "/health");
    requireValue(health.ok && health.info?.source_id === h.source_id && health.info.harness_type === h.driver &&
      health.info.capabilities?.skills?.pull !== false, "Check the local adapter and its capabilities.");
  }
  const run = await request(path + "/rounds/" + arg + "/start", {});
  return { exp_id: id, round: exp.current_round, run_id: run.run_id, run_status: run.status };
}

try {
  if (process.argv[2] === "project") projectCommand(process.argv.slice(2));
  else {
    const output = await main();
    if (output !== undefined) console.log(JSON.stringify(output));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
