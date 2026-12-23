/** Run an installed or workspace CLI against a disposable worktree. No network beyond loopback. */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, symlinkSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { projectConnections } from "../plugins/rsi-experiment-workbench/workbenches/rsi-experiment/projects.ts";

const path = name => fileURLToPath(new URL(name, import.meta.url));
const bin = process.argv[2] ?? path("../packages/rsi-stack/dist/bin.js");
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "uep-project-")));
const root = join(home, "example");
const cwd = join(root, "client");
const codex = join(home, "codex");
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: home, HOME: home,
  TEMP: home, TMP: home, CODEX_HOME: codex, RSI_EXPERIMENT_DRIVERS_MODULE: path("fixtures/project-drivers.mjs"),
  RSI_PROJECT_IDLE_MS: "30000" };
const options = { cwd, env, encoding: "utf8", timeout: 45000, stdio: "pipe" };
const call = (action, body = {}, ...args) => JSON.parse(execFileSync(process.execPath,
  [bin, "project", action, "--stdin", ...args], { ...options, input: JSON.stringify(body) }));
const asyncCall = async action => JSON.parse((await promisify(execFile)(process.execPath,
  [path("../skills/uep/scripts/uep.mjs"), "project", action], {
    ...options, env: { ...env, UEP_RSI_BIN: bin },
  })).stdout);
const text = file => readFileSync(file, "utf8");
async function until(check) {
  for (let i = 0; i < 80; i++) {
    const result = await check();
    if (result) return result;
    await delay(65);
  }
  assert.fail("Unexpected timeout in UEP project check");
}

function fixture() {
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(codex, "sessions"), { recursive: true });
  for (const [dir, label] of [[root, "root"], [cwd, "Local instructions"], [home, "global"]]) {
    const folder = join(dir, ".agents", "skills", "report");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), "---\nname: report\ndescription: Summarize results\n---\n" + label + "\n");
    writeFileSync(join(folder, "helper.txt"), "preserved");
  }
  for (const [id, dir] of [["root", root], ["local", cwd], ["outside", home]]) {
    const lines = [
      { type: "session_meta", payload: { id, cwd: dir } },
      ...["Private unselected text", "Keep totals"].map(value => ({
        type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: value }] },
      })),
    ];
    writeFileSync(join(codex, "sessions", id + ".jsonl"), lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  }
}

// Exercise a separately installed Skill. A matching package inside the current project must not win.
function checkStandaloneSkill() {
  const scripts = join(home, ".agents/skills/uep/scripts");
  mkdirSync(scripts, { recursive: true });
  const helper = join(scripts, "uep.mjs");
  copyFileSync(path("../skills/uep/scripts/uep.mjs"), helper);
  const paths = [join(root, "devtools"), join(home, "tools")];
  for (const dir of paths) {
    const pkg = join(dir, "node_modules/@prismshadow/rsi-stack");
    const entry = join(pkg, "dist/bin.js");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@prismshadow/rsi-stack", type: "module" }));
    writeFileSync(entry, dir === paths[0] ? "process.exit(42)" : "import " + JSON.stringify(pathToFileURL(bin).href));
    if (process.platform !== "win32") symlinkSync(entry, join(dir, "uep-rsi"));
  }
  const response = execFileSync(process.execPath, [helper, "project", "status"], {
    ...options, env: { ...env, PATH: paths.join(delimiter) },
  });
  assert.equal(JSON.parse(response).online, false);
}

let state;
try {
  fixture();
  checkStandaloneSkill();
  assert.throws(() => call("import"));
  assert.throws(() => call("resume"));
  assert.throws(() => call("pause", { exp_id: "exp_p_" + "a".repeat(64) }));
  assert(!existsSync(join(home, ".penguin")));
  const [catalog, opened] = await Promise.all([asyncCall("catalog"), asyncCall("open")]);
  const { project_id, source_id } = catalog;
  state = join(home, ".penguin", "rsi-projects", project_id, source_id);
  const l3 = join(state, "l3");
  const secondRoot = join(home, "example-two");
  mkdirSync(join(secondRoot, ".git"), { recursive: true });
  const other = JSON.parse(execFileSync(process.execPath, [bin, "project", "catalog", "--cwd", secondRoot], {
    ...options, env: { ...env, RSI_PROJECT_IDLE_MS: "3500" },
  }));
  assert.notEqual(other.project_id, project_id);
  assert.equal(other.source_id, source_id);
  assert.deepEqual(other.sessions, []);
  const otherState = join(home, ".penguin", "rsi-projects", other.project_id, other.source_id);
  const listener = dir => JSON.parse(text(join(dir, "instance.json")));
  assert.notEqual(listener(otherState).server, listener(state).server);
  assert.notEqual(listener(otherState).adapter, listener(state).adapter);
  const adapterLock = join(state, "l2", "adapter.lock");
  const serverLock = join(l3, "server.lock");
  const log = join(l3, "dispatch.log");
  const wait = join(l3, "wait");
  const pid = JSON.parse(text(serverLock)).pid;
  assert.equal(Number(text(adapterLock).split("\n")[1]), pid);
  assert.deepEqual(catalog.sessions.map(s => s.session_id), ["local"]);
  assert.deepEqual(call("catalog", { range: "tree" }).sessions.map(s => s.session_id).sort(), ["local", "root"]);
  assert.deepEqual(catalog.targets.map(t => t.path), ["client/.agents/skills/report/SKILL.md", ".agents/skills/report/SKILL.md"]);
  assert.equal(call("catalog", {}, "--cwd", root).targets.length, 1);
  assert.equal(JSON.parse(text(serverLock)).pid, pid);
  assert(!existsSync(join(codex, "hooks.json")));
  assert.throws(() => call("preview", { session_id: "outside" }));

  const link = new URL(opened.workbench);
  const post = (action, body, token, origin = link.origin) => fetch(link.origin + "/console/v1/project/" + action, {
    method: "POST", headers: { connection: "close", "content-type": "application/json", origin, ...(token && { authorization: "Bearer " + token }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
  });
  for (const file of ["/workbench", "/workbench/style.css", "/workbench/app.js"]) {
    const response = await fetch(link.origin + file);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert((await response.text()).length > 256);
  }
  // Use the actual host transport against the same offline fixture as the CLI.
  const projects = join(home, ".penguin", "rsi-projects");
  const bridge = projectConnections(projects);
  const page = "a".repeat(64);
  const otherPage = "b".repeat(64);
  const pair = async (...args) => {
    const invitation = call("open", {}, "--penguin", ...args);
    assert(!invitation.workbench && !invitation.ticket && !invitation.access);
    const code = invitation.connection_code;
    assert.match(code, /^\d{13}-[a-f0-9]{32}$/);
    const file = join(projects, "pairing", code + ".json");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    const connect = () => bridge("/projects/connect", "POST", { code }, page);
    const response = await connect();
    assert.equal(response.status, 200);
    assert(!existsSync(file));
    assert.deepEqual(Object.keys(response.body), ["id"]);
    assert.equal((await connect()).status, 400);
    const base = "/projects/" + response.body.id + "/";
    assert.equal((await bridge(base + "catalog", "POST", {}, otherPage)).status, 401);
    return (action, input = {}) => bridge(base + action, "POST", input, page);
  };
  assert.equal((await bridge("/projects", "GET", null)).status, 403);
  const readonly = await pair("--read-only");
  assert.deepEqual((await readonly("catalog")).body.permissions, []);
  assert.equal((await readonly("preview", { session_id: "local" })).status, 403);
  assert.equal((await readonly("start")).status, 403);
  assert.equal((await readonly("disconnect")).status, 200);
  assert.equal((await readonly("status")).status, 401);
  const penguin = await pair();
  assert.deepEqual((await bridge("/projects", "GET", null, otherPage)).body.projects, []);
  assert.equal((await penguin("catalog")).body.cwd, "client");
  assert.equal((await penguin("catalog", { cwd: "." })).status, 400);
  assert.equal((await penguin("stop")).status, 400);
  const readLink = new URL(call("open", {}, "--read-only").workbench);
  const observer = await (await post("connect", { ticket: readLink.hash.slice(1) })).json();
  assert(observer.access);
  for (const op of ["preview", "plan", "draft", "start", "pause", "resume", "cancel", "review", "apply", "rollback", "open", "stop"]) {
    assert.equal((await post(op, {}, observer.access)).status, 403, op);
  }
  const ticket = { ticket: link.hash.slice(1) };
  assert.equal((await post("connect", ticket, null, "https://outside.invalid")).status, 400);
  const { access } = await (await post("connect", ticket)).json();
  assert(access);
  assert.equal((await post("connect", ticket)).status, 401);
  assert.equal((await post("stop", {}, access)).status, 403);
  assert.equal((await (await post("catalog", { cwd: "." }, access)).json()).cwd, "client");
  const { scope, target_id, path: targetPath } = catalog.targets[0];
  const { session_id, turn, digest } = call("preview", { session_id: "local" }).excerpts[1];
  const selected = { scope, target_id, excerpts: [{ session_id, turn, digest }] };
  const draft = call("plan", selected);
  assert.equal(draft.mode, "draft");
  assert(!draft.can_start && !JSON.stringify(draft).includes("Private unselected text"));
  assert.throws(() => call("start", { ...selected, plan_id: draft.plan_id, max_trials: 0 }));
  assert.throws(() => call("plan", { ...selected, excerpts: [{ session_id, turn, digest: "stale" }] }));
  assert(!existsSync(log));
  call("import", {}, "--dir", path("../benchmarks/public/demo-codex-skill"));
  const input = { ...selected, benchmark_id: "demo-codex-skill" };
  const plan = call("plan", input);
  assert.equal((await penguin("plan", input)).body.plan_id, plan.plan_id);
  assert.equal(plan.max_trials, 20);
  assert.equal(plan.retry_trials, 4);
  assert.equal(plan.can_start, true);
  const request = { ...input, plan_id: plan.plan_id, max_trials: plan.max_trials };
  assert.throws(() => call("start", { ...request, max_trials: 17 }));
  writeFileSync(wait, "");
  const [first, second] = await Promise.all([post("start", request, access), post("start", request, access)]);
  const { exp_id, run_id } = await first.json();
  assert(exp_id && run_id, "start failed");
  assert.equal((await second.json()).run_id, run_id);
  await until(() => existsSync(log));
  assert.throws(() => call("stop"));
  const ref = { exp_id };
  assert.throws(() => call("cancel", ref), "only paused work can be ended");
  const visible = await (await post("show", ref, observer.access)).json();
  assert.equal(visible.run_id, run_id);
  assert.equal((await penguin("show", ref)).body.run_id, run_id);
  const inventory = (await bridge("/projects", "GET", null, page)).body;
  assert.equal(inventory.projects[0].experiments[0].exp_id, exp_id);
  assert(!JSON.stringify(inventory).includes("Private unselected text"));
  assert(!("before" in visible) && !("candidate" in visible) && !("confirm" in visible));
  assert.equal(visible.statistics.diagnostic.planned_cases, 2);
  assert(!("cases" in visible.statistics.diagnostic));
  assert.equal(visible.statistics.holdout, null);
  assert.deepEqual((await (await post("catalog", {}, observer.access)).json()).permissions, []);
  // Simulate losing only this fixture's L2. Progress remains on L3 and a new client can reconnect.
  async function disconnectAdapter() {
    const adapterPid = Number(text(adapterLock).split("\n")[0]);
    assert.equal(Number(text(adapterLock).split("\n")[1]), JSON.parse(text(serverLock)).pid);
    process.kill(adapterPid, "SIGTERM");
    await until(async () => {
      try { await fetch("http://127.0.0.1:" + listener(state).adapter + "/healthz", { signal: AbortSignal.timeout(500) }); }
      catch { return true; }
      return false;
    });
    return adapterPid;
  }
  const adapterPid = await disconnectAdapter();
  env.RSI_EXPERIMENT_ENV_FILE = join(home, "missing.env");
  assert.equal(call("status").online, true);
  assert.equal(call("show", ref).run_id, run_id);
  assert.equal((await penguin("pause", ref)).body.status, "pausing");
  assert.equal(call("pause", ref).status, "pausing");
  delete env.RSI_EXPERIMENT_ENV_FILE;
  rmSync(wait);
  await until(() => call("show", ref).status === "paused");
  assert.equal(call("show", ref).completed, 2);
  assert.equal(call("catalog").experiments[0].exp_id, exp_id);
  assert.equal(JSON.parse(text(serverLock)).pid, pid);
  assert.notEqual(Number(text(adapterLock).split("\n")[0]), adapterPid);
  await until(() => !existsSync(join(otherState, "l3/server.lock")) && !existsSync(join(otherState, "l2/adapter.lock")));
  assert.equal(call("stop").stopped, true);
  assert(!existsSync(serverLock) && !existsSync(adapterLock));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(join(l3, "rsi.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rsi_sessions").get().n, 0);
    const row = db.prepare("SELECT state_json FROM rsi_experiments WHERE exp_id=?").get(exp_id);
    assert(!row.state_json.includes("Private unselected text"));
    assert.deepEqual(JSON.parse(row.state_json).project.excerpts.map(e => e.text), ["Keep totals"]);
  } finally { db.close(); }
  assert.equal(call("resume", ref).run_id, run_id);
  const finished = id => until(() => {
    const result = call("review", { exp_id: id });
    if (result.status === "failed") assert.fail("Project check failed with " + result.error + " at " + result.stage);
    return result.status === "completed" && result;
  });
  const result = await finished(exp_id);
  assert.equal(result.completed, 16);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.retries.length, 0);
  for (const split of [result.statistics.diagnostic, result.statistics.holdout]) {
    assert.equal(split.cases.length, 2);
    assert.equal(split.comparisons[0].paired_cases, 2);
    assert.equal(split.comparisons[0].improved, 2);
    assert.equal(split.comparisons[0].full_rate_delta_pp, null, "the fixture has no pre-rounding metadata");
  }
  assert.equal(call("show", ref).statistics.holdout.cases, undefined);
  assert((await penguin("status")).status >= 400, "restarted services must not honor old grants");
  const reopened = await pair();
  assert.deepEqual((await reopened("review", ref)).body.statistics, result.statistics);
  assert.equal((await post("show", ref, access)).status, 401, "old project sessions expire on restart");
  assert(result.can_apply && result.proof_issued && result.confirm);
  assert.equal(call("start", request).run_id, run_id);
  assert.equal(call("status", {}, "--cwd", root).experiments.length, 0);
  const skill = join(root, targetPath);
  assert.equal(text(skill), result.before);
  assert.throws(() => call("apply", { ...ref, confirm: "not-confirmed" }));
  // A paused task can be retired even if its old model profile no longer exists.
  const alternate = { ...input, runs_per_case: 3 };
  const extra = call("plan", alternate);
  writeFileSync(wait, "");
  const paused = { exp_id: call("start", { ...alternate, plan_id: extra.plan_id, max_trials: extra.max_trials }).exp_id };
  await until(() => text(log).includes(paused.exp_id));
  assert.equal(call("pause", paused).status, "pausing");
  rmSync(wait);
  await until(() => call("show", paused).status === "paused");
  assert.deepEqual(call("show", ref).blockers, [paused.exp_id]);
  env.RSI_EXPERIMENT_ENV_FILE = join(home, "missing.env");
  assert.equal(call("cancel", paused).status, "cancelled");
  delete env.RSI_EXPERIMENT_ENV_FILE;
  assert.throws(() => call("resume", paused));
  assert.equal(call("show", paused).completed, 3);
  assert.equal(call("show", ref).can_apply, true);
  const compare = { ...input, candidate: result.candidate };
  const frozen = call("plan", compare);
  const check = call("start", { ...compare, plan_id: frozen.plan_id, max_trials: frozen.max_trials });
  const loss = await finished(check.exp_id);
  assert.equal(loss.mode, "comparison");
  assert(!loss.can_apply && !loss.proof_issued && loss.regressions.length === 2);
  assert.equal(loss.statistics.holdout.comparisons[0].regressed, 2);
  assert.equal(loss.statistics.holdout.comparisons[0].mean_delta, -25);
  assert.deepEqual(call("show", ref).blockers, [check.exp_id]);
  assert.throws(() => call("apply", { ...ref, confirm: result.confirm }));
  assert.equal(text(skill), result.before);
  assert.equal(call("show", ref).can_apply, false);

  // Kill only the disposable server while the last pair is in flight. The first pair's loss must survive.
  const crash = { ...compare, runs_per_case: 3 };
  const retry = call("plan", crash);
  const stopAtLast = join(l3, "wait-last");
  writeFileSync(stopAtLast, "");
  const partial = { exp_id: call("start", { ...crash, plan_id: retry.plan_id, max_trials: retry.max_trials }).exp_id };
  await until(() => text(log).split("\n").filter(line => line.startsWith(partial.exp_id)).length === 8);
  assert.equal(call("show", partial).completed, 18);
  const fixturePid = JSON.parse(text(serverLock)).pid;
  assert(fixturePid > 1 && fixturePid === Number(text(adapterLock).split("\n")[1]));
  process.kill(fixturePid, "SIGKILL");
  await until(() => !call("status").online);
  rmSync(stopAtLast);
  call("catalog");
  const interrupted = call("show", partial);
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.completed, 18);
  assert.equal(interrupted.regressions.length, 1);
  assert.equal(interrupted.statistics.holdout.comparisons[0].paired_cases, 1);
  assert.equal(interrupted.statistics.holdout.comparisons[0].regressed, 1);
  assert.throws(() => call("resume", partial));
  assert(call("show", ref).blockers.includes(partial.exp_id));

  // A genuinely different local baseline permits a new evaluation and a reviewed write.
  writeFileSync(skill, result.before + "\nLocal revision\n");
  assert.throws(() => call("draft", { ...selected, version: catalog.targets[0].version }));
  const next = call("plan", input);
  writeFileSync(wait, "");
  const nextId = call("start", { ...input, plan_id: next.plan_id, max_trials: next.max_trials }).exp_id;
  await until(() => text(log).includes(nextId));
  await disconnectAdapter();
  rmSync(wait);
  const retained = await until(() => {
    const status = call("show", { exp_id: nextId });
    assert.notEqual(status.status, "failed");
    return status.status === "paused" && status;
  });
  assert.equal(retained.pause_reason, "adapter_offline");
  assert.equal(retained.completed, 4);
  assert.equal(call("resume", { exp_id: nextId }).run_id, retained.run_id);
  const ready = await finished(nextId);
  assert(ready.can_apply);
  assert(call("apply", { exp_id: nextId, confirm: ready.confirm }).applied);
  assert.equal(text(skill), ready.candidate);
  assert.equal(text(join(cwd, ".agents/skills/report/helper.txt")), "preserved");
  const undo = call("review", { exp_id: nextId });
  assert(undo.can_rollback && !undo.can_apply);
  assert(call("rollback", { exp_id: nextId, confirm: undo.confirm }).rolled_back);
  assert.equal(text(skill), ready.before);
  assert(text(join(root, ".agents/skills/report/SKILL.md")).endsWith("root\n"));
  const dispatches = text(log).trim().split("\n");
  assert.equal(dispatches.length, 33);
  assert.equal(new Set(dispatches).size, dispatches.length);
  // Better scores without a trusted action record cannot authorize a project write.
  writeFileSync(join(l3, "missing-action"), "");
  const incomplete = call("plan", input);
  const unverified = call("start", { ...input, plan_id: incomplete.plan_id, max_trials: incomplete.max_trials });
  const blocked = await finished(unverified.exp_id);
  assert.equal(blocked.gate, "inconclusive");
  assert.deepEqual(blocked.reasons, ["target_execution_unconfirmed"]);
  assert(!blocked.can_apply && !blocked.proof_issued && !blocked.confirm);
  assert.throws(() => call("apply", { exp_id: blocked.exp_id, confirm: ready.confirm }));
  assert.equal(text(skill), ready.before);
  assert.equal(call("stop").stopped, true);
  console.log("UEP project check passed. Two processes, scoped discovery, review, resume, regression guard, apply and rollback.");
} finally {
  if (state && existsSync(join(state, "l3/server.lock"))) {
    try { call("stop"); } catch { /* keep state for diagnosis if still in use */ }
  }
  if (state && !existsSync(join(state, "l3/server.lock")) && !existsSync(join(state, "l2/adapter.lock"))) {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } else console.error("Shutdown unconfirmed, retained disposable fixture at", home);
}
