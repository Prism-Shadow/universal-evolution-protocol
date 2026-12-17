// Local Console client for the portable UEP skill. Never print raw Console responses.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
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
    gate_status: round.status === "no_change" ? null : round.gate_status, regressions: round.regressions.length,
    proof_issued: round.status !== "failed" && !!round.proof_sha256,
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
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "handoff-file": { type: "string" }, algorithm: { type: "string" }, runs: { type: "string" },
      model: { type: "string" }, provider: { type: "string" }, thinking: { type: "string" },
    },
  });
  const [action, id, arg, benchmark] = positionals;
  const creating = action === "create";
  const starting = action === "start";
  requireValue(({ list: 1, show: 2, create: 4, start: 3 })[action] === positionals.length &&
    (creating || Object.keys(values).every((k) => k === "handoff-file")),
    "Use list | show EXP_ID | create SOURCE_ID SKILL BENCHMARK [--algorithm NAME] [--runs N] | start EXP_ID ROUND");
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
  if (creating) {
    requireValue(canRun && h.source_id === id, "Check source ID and experiment:run permission.");
    const { sources } = await request("/sources");
    requireValue(sources.some((s) => bound(s) && s.harness_type === h.driver), "Local source binding changed.");
    const { experiment } = await request("/experiments", {
      source_id: id, skill_name: arg, benchmark_id: benchmark, algorithm: values.algorithm,
      runs_per_case: runs,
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
  const health = await request("/sources/" + encodeURIComponent(h.source_id) + "/health");
  requireValue(health.ok && health.info?.source_id === h.source_id && health.info.harness_type === h.driver &&
    health.info.capabilities?.skills?.pull !== false, "Check the local adapter and its capabilities.");
  const run = await request(path + "/rounds/" + arg + "/start", {});
  return { exp_id: id, round: exp.current_round, run_id: run.run_id, run_status: run.status };
}

try {
  if (process.argv[2] === "project") projectCommand(process.argv.slice(2));
  else console.log(JSON.stringify(await main()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
