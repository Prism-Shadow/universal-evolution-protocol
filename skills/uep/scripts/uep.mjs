// Local Console client for the portable UEP skill. Never print raw Console responses.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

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
      cases: raw.cases ?? [],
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

function summary(exp) {
  const { exp_id, source_id, target_id, benchmark_id, algorithm, current_round, status, active_run_id } = exp;
  return { exp_id, source_id, target_id, benchmark_id, algorithm, current_round, status, active_run_id };
}

function runtimeSummary(profile) {
  if (!profile) return undefined;
  const { runner, provider, model_id, codex_version, thinking } = profile;
  return { runner, provider, model_id, codex_version, thinking };
}

function report(exp, run = exp.active_run ?? exp.latest_run) {
  const round = exp.rounds.find((r) => r.round === (run?.round ?? exp.current_round));
  requireValue(round, "The requested round is unavailable.");
  const stage = Object.entries(round.stages).find(([, s]) => s.status === "running" || s.status === "failed");
  return {
    ...summary(exp), round: round.round, runs_per_case: exp.runs_per_case,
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

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "handoff-file": { type: "string" }, algorithm: { type: "string" }, runs: { type: "string" },
      model: { type: "string" }, provider: { type: "string" }, thinking: { type: "string" },
      "skill-dir": { type: "string" }, "seed-session": { type: "string" }, gate: { type: "string" },
    },
  });
  const [action, id, arg, benchmark] = positionals;
  const creating = action === "create";
  const starting = action === "start";
  const arity = { list: 1, show: 2, create: 4, start: 3, "import-session": 3, "import-bench": 3 };
  requireValue(arity[action] === positionals.length &&
    (creating || Object.keys(values).every((k) => k === "handoff-file")),
    "Use list | show EXP_ID | import-session SOURCE_ID FILE | import-bench BENCHMARK_ID PATH | create SOURCE_ID SKILL BENCHMARK [--algorithm NAME] [--runs N] [--skill-dir DIR] [--seed-session ID[,ID...]] [--gate score_strict|pareto] | start EXP_ID ROUND");
  if (starting || action === "show") requireValue(/^exp_[a-zA-Z0-9_-]+$/.test(id), "Invalid experiment ID.");
  if (starting) requireValue(/^[1-9]\d*$/.test(arg), "Specify a positive round number.");
  const runs = values.runs === undefined ? undefined : Number(values.runs);
  requireValue(runs === undefined || (Number.isInteger(runs) && runs >= 2 && runs <= 50),
    "Specify 2 to 50 runs per case.");

  const home = process.env.RSI_SERVER_HOME || join(homedir(), ".penguin", "rsi-server");
  const h = readHandoff(values["handoff-file"] ?? process.env.PENGUIN_RSI_HANDOFF_FILE ??
    join(home, "workbench-handoff.json"));
  requireValue(h?.version === 1 && typeof h.l3_url === "string" &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(h.l3_url) &&
    [h.console_token, h.project_id, h.source_id, h.driver].every((s) => typeof s === "string" && s.trim()) &&
    (h.agent_id === null || typeof h.agent_id === "string"),
    "Expected a local v1 stack handoff.");

  async function request(path, body) {
    const health = path === "/healthz";
    let response;
    try {
      response = await fetch(h.l3_url + (health ? "" : "/console/v1") + path, {
        redirect: "error", signal: AbortSignal.timeout(15000),
        headers: health ? {} : { authorization: "Bearer " + h.console_token, "content-type": "application/json" },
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
    const ack = await request("/sessions/import", { ...raw, source_id: id });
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
    const { experiment } = await request("/experiments", {
      source_id: id, skill_name: arg, benchmark_id: benchmark, algorithm: values.algorithm,
      runs_per_case: runs, gate_policy: values.gate,
      ...(skillBundle ? { skill_bundle: skillBundle } : {}),
      ...(seedSessionIds?.length ? { seed_session_ids: seedSessionIds } : {}),
      runtime: { provider: values.provider, model_id: values.model, thinking: values.thinking },
    });
    return report(experiment);
  }

  const path = "/experiments/" + id;
  const { experiment: exp } = await request(path);
  requireValue(bound(exp) && exp.exp_id === id, "Experiment does not match this source.");
  if (!starting) return report(exp);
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
  console.log(JSON.stringify(await main()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
