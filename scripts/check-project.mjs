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
  TEMP: home, TMP: home, CODEX_HOME: codex,
  RSI_PROJECT_LEGACY: "1", RSI_PROJECT_IDLE_MS: "30000" };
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
  assert.equal((await readonly("plan")).status, 403);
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
  for (const op of ["preview", "plan", "draft", "save-plan", "review", "apply", "rollback", "open", "stop"]) {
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
  call("import", {}, "--dir", path("../benchmarks/public/demo-codex-skill"));
  const input = { ...selected, benchmark_id: "demo-codex-skill", algorithm: "skillopt" };
  const plan = call("plan", input);
  assert.equal((await penguin("plan", input)).body.plan_id, plan.plan_id);
  assert.equal(plan.can_start, false);
  assert.equal(plan.algorithm, "skillopt");
  assert.equal(plan.runtime.runner, "external");
  assert.equal(plan.diagnostic, 2);
  assert.equal(plan.holdout, 2);
  const request = { ...input, plan_id: plan.plan_id };
  const saved = call("save-plan", request);
  assert.equal(saved.exp_id, "exp_p_" + plan.plan_id);
  assert.equal(call("show", { exp_id: saved.exp_id }).run_id, null);
  assert.equal(saved.can_start, false);
  const snapshot = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(join(l3, "rsi.db"), { readOnly: true });
  try {
    const pending = snapshot.prepare("SELECT state_json FROM rsi_experiments WHERE exp_id=?").get(saved.exp_id);
    assert(!pending.state_json.includes("Keep totals"));
    assert.equal(JSON.parse(pending.state_json).project.excerptRefs[0].digest, digest);
  } finally { snapshot.close(); }
  const ref = { exp_id: saved.exp_id };
  for (const action of ["start", "pause", "resume", "cancel"]) {
    const body = action === "start" ? { ...request, max_trials: plan.max_trials } : ref;
    assert.throws(() => call(action, body));
    assert.equal((await post(action, body, access)).status, 410, action);
  }
  const visible = await (await post("show", ref, observer.access)).json();
  assert.equal(visible.run_id, null);
  assert.equal(visible.can_start, false);
  assert.equal((await penguin("show", ref)).body.plan_id, plan.plan_id);
  const inventory = (await bridge("/projects", "GET", null, page)).body;
  assert.equal(inventory.projects[0].experiments[0].exp_id, ref.exp_id);
  assert(!JSON.stringify(inventory).includes("Private unselected text"));
  assert(!("before" in visible) && !("candidate" in visible) && !("confirm" in visible));
  assert.deepEqual((await (await post("catalog", {}, observer.access)).json()).permissions, []);
  // A saved plan remains readable when only the fixture adapter stops.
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
  assert.equal(call("status").online, true);
  assert.equal(call("show", ref).plan_id, plan.plan_id);
  assert.equal(call("catalog").experiments[0].exp_id, ref.exp_id);
  assert.equal(JSON.parse(text(serverLock)).pid, pid);
  assert.notEqual(Number(text(adapterLock).split("\n")[0]), adapterPid);
  await until(() => !existsSync(join(otherState, "l3/server.lock")) && !existsSync(join(otherState, "l2/adapter.lock")));
  assert.equal(call("stop").stopped, true);
  assert(!existsSync(serverLock) && !existsSync(adapterLock));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(join(l3, "rsi.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rsi_sessions").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rsi_experiment_runs").get().n, 0);
    const row = db.prepare("SELECT state_json FROM rsi_experiments WHERE exp_id=?").get(ref.exp_id);
    assert(!row.state_json.includes("Private unselected text") && !row.state_json.includes("Keep totals"));
  } finally { db.close(); }

  // A saved plan can be reopened after restart. It cannot run or authorize a write.
  assert.equal(call("catalog").experiments[0].exp_id, ref.exp_id);
  assert.equal(call("plan", ref).plan_id, plan.plan_id);
  const review = call("review", ref);
  assert.equal(review.status, "created");
  assert.equal(review.run_id, null);
  assert.equal(review.can_apply, false);
  assert.equal(review.proof_issued, false);
  assert((await penguin("status")).status >= 400, "restarted services must not honor old grants");
  const reopened = await pair();
  assert.equal((await reopened("review", ref)).body.plan_id, plan.plan_id);
  assert.equal((await post("show", ref, access)).status, 401);
  assert.equal(call("status", {}, "--cwd", root).experiments.length, 0);
  const skill = join(root, targetPath);
  assert.throws(() => call("apply", { ...ref, confirm: "not-confirmed" }));
  assert.equal(text(skill), plan.before);
  assert.equal(text(join(cwd, ".agents/skills/report/helper.txt")), "preserved");
  assert(text(join(root, ".agents/skills/report/SKILL.md")).endsWith("root\n"));
  writeFileSync(skill, plan.before + "\nLocal revision\n");
  assert.throws(() => call("draft", { ...selected, version: catalog.targets[0].version }));
  assert.throws(() => call("plan", ref));
  assert.notEqual(call("plan", input).plan_id, plan.plan_id);
  assert.equal(call("stop").stopped, true);
  console.log("UEP project check passed. Scoped discovery, saved plans, history, external-only execution and write protection.");
} finally {
  if (state && existsSync(join(state, "l3/server.lock"))) {
    try { call("stop"); } catch { /* keep state for diagnosis if still in use */ }
  }
  if (state && !existsSync(join(state, "l3/server.lock")) && !existsSync(join(state, "l2/adapter.lock"))) {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } else console.error("Shutdown unconfirmed, retained disposable fixture at", home);
}
