import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  atomicWrite, bubblewrap, hasBubblewrap, collectFiles, environmentAStorage, identifier, isObject, readJson, RequestError,
  runProcess, sha256, validateFiles, writeFiles,
} from "./runtime.mjs";

import { dockerModel, inspectDockerRuntime, image as dockerImage, runDockerCell } from "./docker-cell.mjs";
import { cellConfig } from "./codex-config.mjs";
import { modelRoute } from "./responses-provider.mjs";
import { normalizeTrace } from "./amsp-trace.mjs";
import { privateDirectory, readProviderFile } from "./provider-files.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.RSI_ENV_A_PORT || 17420);
const { root, provider: authHome } = environmentAStorage();
const tokenFile = path.join(root, "adapter.token");
let localToken;
const home = path.join(root, "codex_home");
const backups = path.join(home, "backups");
const skills = path.join(home, "skills");
const sessions = path.join(home, "sessions");
const index = path.join(home, "trace_index.jsonl");
const hooks = path.join(home, "hooks.json");
const hookConfig = path.join(home, "rsi_hook_state.json");
const collector = path.join(home, "rsi-stop.mjs");
const demo = process.env.RSI_ENABLE_DEMO === "1";
const privateSeeds = path.join(root, "initial-skills");
const initialSkills = process.env.RSI_INITIAL_SKILLS_DIR || (demo ? path.resolve(dir, "./fixtures/initial-skills") : privateSeeds);
const binary = process.env.RSI_CODEX_BIN || [path.join(os.homedir(), ".local/bin/codex"),
  ...(process.env.PATH || "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, "codex"))]
  .find(file => fs.existsSync(file)) || "codex";
const backend = process.env.RSI_ENV_A_BACKEND || "docker";
if (!["docker", "bwrap", "native"].includes(backend)) throw new Error("RSI_ENV_A_BACKEND must be docker, bwrap or native");
const dockerRuntime = backend === "docker" ? inspectDockerRuntime() : null;
const cliVersion = backend === "docker" ? dockerRuntime?.version ?? null : spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 2500 }).stdout?.trim() || null;
const cliHelp = cliVersion && backend !== "docker" ? spawnSync(binary, ["exec", "--help"], { encoding: "utf8", timeout: 2500 }).stdout ?? "" : "";
const jobs = new Map();
const jobStore = path.join(root, "eval-jobs");
const jobFile = id => path.join(jobStore, id + ".json");

function savedJob(id) {
  if (!identifier(id)) return null;
  if (jobs.has(id)) return jobs.get(id);
  if (!fs.existsSync(jobFile(id))) return null;
  const job = JSON.parse(fs.readFileSync(jobFile(id), "utf8"));
  // A running disk receipt without a worker belongs to a previous instance
  // of the Adapter for this private sandbox.
  if (job.status === "running") {
    job.status = "failed";
    job.error = "Adapter restarted before the job finished";
    atomicWrite(jobFile(id), JSON.stringify(job));
  }
  return job;
}
const running = new Set();
const modes = ["sandbox_whitebox", "real_codex_cli"];
const defaultMode = process.env.RSI_EXEC_MODE || (demo ? modes[0] : modes[1]);
let modelSource = "";
let modelTransport;
let nativeAuth;
let evaluationRevision = null;
const now = () => new Date().toISOString();
const exists = fs.existsSync;

function nativeBinary() {
  const file = fs.realpathSync(binary);
  if (path.basename(file) !== "codex.js") return file;
  const pkg = path.resolve(path.dirname(file), "..", "package.json");
  if (JSON.parse(fs.readFileSync(pkg, "utf8")).name !== "@openai/codex") return file;
  const platform = `@openai/codex-${process.platform}-${process.arch}`;
  let vendor = path.resolve(path.dirname(pkg), "vendor");
  try { vendor = path.join(path.dirname(createRequire(file).resolve(`${platform}/package.json`)), "vendor"); } catch {}
  if (exists(vendor)) {
    for (const target of fs.readdirSync(vendor)) {
      const executable = path.join(vendor, target, "bin", "codex");
      if (exists(executable)) return executable;
    }
  }
  throw new Error("Codex native binary not found in npm package. Set RSI_CODEX_BIN to the installed executable.");
}

function fail(message, status, code) {
  throw new RequestError(message, status, code);
}

function readOptional(file) {
  return exists(file) ? fs.readFileSync(file, "utf8") : null;
}

function jsonLines(value) {
  const items = [];
  let dropped = 0;
  for (const line of (value || "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (isObject(row)) items.push(row);
      else dropped++;
    } catch {
      dropped++;
    }
  }
  return { items, dropped };
}

function validateSkill(id, content) {
  if (!identifier(id) || typeof content !== "string" || !content.trim() || Buffer.byteLength(content) > 128 * 1024) {
    fail("SKILL.md must have matching name frontmatter and valid content", 422, "skill_invalid_format");
  }
  // Accept CRLF-authored Skills on Windows; only the frontmatter check is
  // normalized, so stored bytes and content hashes remain unchanged.
  const frontmatter = content.replaceAll("\r\n", "\n").split("\n---\n")[0].split("\n");
  if (frontmatter[0] !== "---" || !frontmatter.includes(`name: ${id}`)) {
    fail("SKILL.md must have matching name frontmatter and valid content", 422, "skill_invalid_format");
  }
}

function putSkill(id, content) {
  validateSkill(id, content);
  const dir = path.join(skills, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(path.join(dir, "SKILL.md"), content);
}

function skill(id) {
  if (!identifier(id)) fail("Invalid Skill ID");
  const file = path.join(skills, id, "SKILL.md");
  const content = readOptional(file);
  if (content === null) fail("Skill not found", 404, "skill_not_found");
  const version = content.split("\n---\n")[0].match(/^version:\s*(\S+)/m)?.[1];
  const provenance = readOptional(path.join(privateSeeds, id, "source.json"));
  return {
    skill_id: id, name: id, ...(version && { version }), ...(provenance && { upstream_source: JSON.parse(provenance) }), version_hash: sha256(content), content_sha256: sha256(content),
    enabled: true, updated_at: fs.statSync(file).mtime.toISOString(), scope: "global", kind: "skill",
    files: [{ path: "SKILL.md", rel_path: "SKILL.md", encoding: "utf8", content }],
  };
}

function reset(id, onlyMissing = false) {
  const ids = id ? [id] : exists(initialSkills) ? fs.readdirSync(initialSkills).filter(identifier) : [];
  for (const name of ids) {
    if (!identifier(name)) fail("Invalid Skill ID");
    if (!onlyMissing || !exists(path.join(skills, name, "SKILL.md"))) {
      const content = readOptional(path.join(initialSkills, name, "SKILL.md"));
      if (!content) fail("Initial Skill not found", 404, "skill_not_found");
      putSkill(name, content);
    }
  }
  return { reset: ids };
}

const stopScript = `import fs from "node:fs";
import path from "node:path";
try {
  const { session_id, transcript_path, cwd } = JSON.parse(fs.readFileSync(0, "utf8"));
  if ([session_id, transcript_path, cwd].every(value => typeof value === "string" && value)) {
    fs.appendFileSync(path.join(process.env.CODEX_HOME, "trace_index.jsonl"),
      JSON.stringify({ session_id, transcript_path, cwd, captured_at: new Date().toISOString() }) + "\\n", { mode: 0o600 });
  }
} catch {}
`;
const hookDefinition = command => ({ hooks: { Stop: [{ hooks: [{ type: "command", command, timeout: 3 }] }] } });
const legacyHook = hookDefinition("/usr/bin/node /rsi/home/rsi-stop.mjs");
const nodeBinary = fs.realpathSync(process.execPath);
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const hookJson = hookDefinition(`exec ${shellQuote(nodeBinary)} "$CODEX_HOME/rsi-stop.mjs"`);

function installHook(hookId = "rsi-stop") {
  atomicWrite(collector, stopScript);
  atomicWrite(hooks, JSON.stringify(hookJson, null, 2));
  atomicWrite(hookConfig, JSON.stringify({ hook_id: hookId }));
}

function initialize() {
  for (const name of [root, home, skills, backups, sessions, jobStore]) fs.mkdirSync(privateDirectory(name), { recursive: true, mode: 0o700 });
  if (!process.env.RSI_ENV_A_TOKEN) {
    if (!exists(tokenFile)) atomicWrite(tokenFile, randomUUID() + randomUUID());
    localToken = fs.readFileSync(tokenFile, "utf8").trim();
    if (!localToken) throw new Error("Adapter token file is empty");
  }
  if (!exists(hookConfig)) installHook();
  else if (readOptional(hooks) === JSON.stringify(legacyHook, null, 2) && JSON.parse(readOptional(hookConfig)).hook_id) {
    installHook(JSON.parse(readOptional(hookConfig)).hook_id);
  }
  reset(undefined, true);
  // Earlier versions kept a login copy here, even for env-key providers.
  // An explicitly selected source directory may itself be the Adapter Home.
  const paths = { work: "/work", home: "/rsi/home", tmp: "/tmp", bin: "/rsi/bin" };
  let config;
  let sourceIsAdapterHome = false;
  try {
    sourceIsAdapterHome = privateDirectory(authHome) === privateDirectory(home);
    modelSource = readProviderFile(authHome, "config.toml") ?? "";
    config = cellConfig(modelSource, paths);
    let authText;
    modelTransport = dockerModel(config.content, () => {
      if (!config.fileAuthAllowed) throw Error("The selected provider requires project file authentication.");
      authText = readProviderFile(authHome, "auth.json");
      return authText ? JSON.parse(authText) : {};
    });
    if (backend !== "docker") nativeAuth = authText;
    evaluationRevision = sha256(JSON.stringify([config.modelIdentity, modelRoute(modelTransport)]));
  } catch {
    // Never expose TOML, header values or credential parser diagnostics.
    modelTransport = null;
  }
  if (!sourceIsAdapterHome) {
    fs.rmSync(path.join(home, "auth.json"), { force: true });
    config ??= cellConfig("", paths);
    atomicWrite(path.join(home, "config.toml"), config.content);
  }
}

function hookStatus() {
  let state;
  try {
    state = JSON.parse(readOptional(hookConfig) || "{}");
  } catch {
    return { hook_id: "rsi-stop", status: "broken", scope: "global", installed_paths: [hooks, collector],
      action_required: "Replace the corrupted Hook registration." };
  }
  let status = "not_installed";
  if (state.hook_id) {
    try {
      status = exists(collector) && JSON.stringify(JSON.parse(readOptional(hooks))) === JSON.stringify(hookJson) ? "active" : "broken";
    } catch {
      status = "broken";
    }
  }
  return {
    hook_id: state.hook_id ?? "rsi-stop", status, scope: "global",
    installed_paths: status === "not_installed" ? [] : [hooks, collector],
    ...(status === "active" ? {} : { action_required: "Install or repair the Stop hook before recording native sessions." }),
  };
}

function harnessInfo() {
  return {
    protocol_version: "v1", harness_id: "rsi-env-a", harness_type: "codex-cli-adapter",
    version: "1.0.0", evaluation_revision: evaluationRevision, harness_version: cliVersion, supported_scopes: ["global"],
    codex_cli: {
      isolation_backend: backend, isolation_available: Boolean(cliVersion) && (backend !== "bwrap" || hasBubblewrap()),
      ...(backend === "docker" && { docker_image: dockerImage, docker_image_id: dockerRuntime?.id ?? null }),
      real_binary_available: Boolean(cliVersion), binary_path: backend === "docker" ? "/usr/local/bin/codex" : binary, binary_version: cliVersion,
      default_exec_mode: defaultMode, model_provider_configured: Boolean(modelTransport), mock_model_configured: demo && Boolean(process.env.RSI_MOCK_MODEL_SOCKET), hook_configured: hookStatus().status === "active",
      hook_status: hookStatus().status, hook_path: hooks,
    },
    capabilities: { hook_install: true, incremental_cursor: true, skill_assets: false,
      instruction_artifacts: false, rollback_backup: true, eval_runner: true, eval_capacity: 2, eval_request_id: true, raw_jsonl: true },
  };
}

function getContent(bundle) {
  const files = bundle?.files;
  const file = Array.isArray(files) && files.length === 1 ? files[0] : null;
  if (!isObject(file) || (file.rel_path ?? file.path) !== "SKILL.md" ||
      ![undefined, "utf8"].includes(file.encoding)) fail("Expected one UTF-8 SKILL.md");
  return file.content;
}

function recordBackup(entry) {
  atomicWrite(path.join(backups, entry.backup_id + ".json"), JSON.stringify(entry));
}

function markCommitted(entry) {
  if (!entry.committed_at) recordBackup({ ...entry, committed_at: now() });
}

function sameVerifiedModels(check) {
  if (check?.status !== "matched" || check.missing_sessions !== 0 ||
      !Array.isArray(check.baseline_models) || check.baseline_models.length !== 1 ||
      !Array.isArray(check.candidate_models) || check.candidate_models.length !== 1) return false;
  const before = check.baseline_models[0];
  const after = check.candidate_models[0];
  return ["provider", "model_id", "thinking_level"].every(key => typeof before?.[key] === "string" &&
    before[key].length <= 200 && before[key].trim() && !/^(unknown|unspecified|default|n\/a)$/i.test(before[key].trim()) &&
    before[key] === after?.[key]);
}

function deploy(id, body) {
  const current = skill(id);
  const deploymentId = body.deployment_id;
  if (deploymentId && !identifier(deploymentId)) fail("Invalid deployment ID");
  const proof = body.gate_evidence;
  const oldScore = proof?.baseline_metrics?.score;
  const newScore = proof?.candidate_metrics?.score;
  if (proof?.gate_decision !== "approved" || proof.regressions_count !== 0 || !sameVerifiedModels(proof.model_comparison) || !Number.isFinite(oldScore) ||
      !Number.isFinite(newScore) || newScore <= oldScore ||
      !Number.isFinite(proof.delta?.score) || Math.abs(newScore - oldScore - proof.delta.score) > 1e-8 ||
      proof.pareto_improved !== true || !identifier(proof.benchmark_id) || !identifier(proof.baseline_version) ||
      !identifier(proof.candidate_version) || !["platform_mirror", "target_harness"].includes(proof.eval_environment)) {
    fail("A passing zero-regression verification proof is required", 422, "verification_gate_failed");
  }
  const content = body.content ?? getContent(body);
  validateSkill(id, content);
  const new_hash = sha256(content);
  if (proof.candidate_sha256 !== new_hash) {
    fail("Candidate content does not match verification proof", 422, "verification_gate_failed");
  }
  const old_hash = body.expected_parent_hash;
  const stored = deploymentId && readOptional(path.join(backups, deploymentId + ".json"));
  const existing = stored ? JSON.parse(stored) : null;
  if (existing && (existing.skill_id !== id || existing.skill.version_hash !== old_hash ||
      existing.gate_evidence.candidate_sha256 !== new_hash)) fail("Deployment ID conflict", 409, "skill_conflict_detected");
  const appliedAlready = existing && current.version_hash === new_hash;
  if (!appliedAlready && (existing?.committed_at || current.version_hash !== old_hash)) {
    const conflict = new RequestError("The active Skill changed after evaluation", 409, "skill_conflict_detected");
    conflict.details = { skill_name: id, expected_sha256: old_hash, actual_sha256: current.version_hash };
    throw conflict;
  }
  if (proof.baseline_sha256 !== old_hash) fail("Parent Skill does not match verification proof", 422, "verification_gate_failed");
  const backup_id = deploymentId ?? randomUUID();
  const receipt = { backup_id, old_hash, new_hash, applied: [id], skipped: [], conflicts: [],
    diffs: [{ name: id, added_files: [], modified_files: ["SKILL.md"], deleted_files: [] }] };
  if (appliedAlready) {
    if (!body.dry_run) markCommitted(existing);
    return receipt;
  }
  if (new_hash === old_hash) fail("Candidate content is unchanged", 422, "verification_gate_failed");
  if (body.dry_run) return { applied: [], skipped: [id], conflicts: [], diffs: receipt.diffs };
  const entry = existing ?? { backup_id, skill_id: id, skill: current, gate_evidence: proof, created_at: now() };
  if (!existing) recordBackup(entry);
  putSkill(id, content);
  markCommitted(entry);
  return receipt;
}

function rollback(id, backupId) {
  if (backupId && !identifier(backupId)) fail("Invalid backup ID");
  if (id && !identifier(id)) fail("Invalid Skill ID");
  if (!id && !backupId) fail("Provide a Skill ID or backup_id");
  const entries = (backupId ? [backupId + ".json"] : fs.readdirSync(backups))
    .filter(file => file.endsWith(".json") && exists(path.join(backups, file)))
    .map(file => JSON.parse(fs.readFileSync(path.join(backups, file), "utf8")))
    .filter(entry => !id || entry.skill_id === id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const entry = entries.find(item => {
    const active = skill(item.skill_id);
    const isActive = active.version_hash === item.gate_evidence.candidate_sha256;
    // A crash immediately after renaming the Skill can leave its receipt
    // pending. An active candidate hash serves as its commit witness.
    return isActive || (backupId && item.committed_at);
  });
  if (!entry) fail("Backup not found for the current Skill", 404, "backup_not_found");
  markCommitted(entry);
  putSkill(entry.skill_id, getContent(entry.skill));
  return { backup_id: entry.backup_id, restored: [entry.skill_id], restored_at: now(), new_hash: entry.skill.version_hash };
}

function normalizeTask(task) {
  if (!isObject(task) || !identifier(task.case_id) || typeof task.prompt !== "string" || !task.prompt.trim() ||
      Buffer.byteLength(task.prompt) > 512 * 1024) fail("Invalid case_id or prompt");
  const timeout = task.timeout_s ?? 60;
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 600) fail("timeout_s must be between 1 and 600");
  return { case_id: task.case_id, prompt: task.prompt, workspace_files: validateFiles(task.workspace_files), timeout_s: timeout };
}

function resolveSkill(body) {
  const candidates = body.candidate_skills ?? [];
  if (!Array.isArray(candidates) || candidates.length > 1) fail("Expected at most one candidate Skill");
  const supplied = candidates[0];
  const id = supplied?.name ?? supplied?.skill_id ?? body.skill_id;
  const active = id && (!supplied || body.expected_skill_hash) ? skill(id) : null;
  if (body.expected_skill_hash && active?.version_hash !== body.expected_skill_hash) {
    fail("Active Skill hash differs from the requested hash", 409, "skill_conflict_detected");
  }
  if (!supplied) return active;
  const content = getContent(supplied);
  validateSkill(id, content);
  const hash = sha256(content);
  if (supplied.content_sha256 && supplied.content_sha256 !== hash) fail("Invalid candidate Skill hash");
  return { ...active, skill_id: id, version_hash: hash, content_sha256: hash, files: [{ content }] };
}

function mockModel(task, selected) {
  const socketPath = process.env.RSI_MOCK_MODEL_SOCKET;
  if (!socketPath) return Promise.resolve({ events: [], output_files: task.workspace_files });
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      case_id: task.case_id, prompt: task.prompt, workspace_files: task.workspace_files,
      skill_content: selected?.files[0].content || "",
    });
    const request = http.request({ socketPath, path: "/", method: "POST", timeout: task.timeout_s * 1000,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, async response => {
      try {
        const result = await readJson(response);
        if (response.statusCode !== 200) throw new Error(result.error?.message || "Mock model failed");
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    request.on("timeout", () => request.destroy(new Error("Mock model timed out")));
    request.on("error", reject);
    request.end(payload);
  });
}

function sessionModel(entry, events) {
  const metadata = events.filter(event => event.type === "session_meta").map(event => event.payload);
  if (!metadata.length || metadata.some(meta => meta?.id !== entry.session_id)) return {};
  const turns = events.filter(event => event.type === "turn_context").map(event => event.payload ?? {});
  const distinct = values => new Set(values.filter(value => typeof value === "string" && value));
  const mock = entry.mode === modes[0];
  const providers = distinct(mock ? ["rsi-sandbox"] : metadata.map(meta => meta.model_provider));
  const models = distinct([...metadata.map(meta => meta.model), ...turns.map(turn => turn.model)]);
  const effort = turn => turn.effort ?? turn.reasoning_effort ?? turn.reasoning?.effort;
  const efforts = distinct(mock ? ["none"] : turns.map(effort));
  if ([providers, models, efforts].some(values => values.size > 1)) return { model_identity_status: "changed" };
  if (!providers.size || !models.size) return {};
  const thinking = mock || turns.every(turn => typeof effort(turn) === "string") ? [...efforts][0] : undefined;
  return { model_identity: { session_id: entry.session_id, provider: [...providers][0], model_id: [...models][0], thinking_level: thinking } };
}

function registerTrace(entry, nativeFile) {
  const date = entry.started_at.slice(0, 10).replaceAll("-", "/");
  const dir = path.join(sessions, date);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, path.basename(nativeFile));
  fs.copyFileSync(nativeFile, target);
  fs.chmodSync(target, 0o600);
  fs.appendFileSync(index, JSON.stringify({ ...entry, transcript_path: target }) + "\n", { mode: 0o600 });
  return sessionModel(entry, jsonLines(readOptional(target)).items);
}

function findRollouts(root) {
  return exists(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
    .map(entry => path.join(entry.parentPath, entry.name)) : [];
}

async function executeTask(task, selected, mode) {
  const started_at = now();
  const start = Date.now();
  const docker = mode === modes[1] && backend === "docker";
  const wrapped = mode === modes[1] && backend === "bwrap";
  // A native CLI must not discover repository instructions in ancestor dirs.
  const cell = fs.realpathSync(fs.mkdtempSync(path.join(mode === modes[1] && backend === "native" ? os.tmpdir() : root, "rsi-cell-")));
  const work = path.join(cell, "work");
  const cellHome = path.join(cell, "home");
  fs.mkdirSync(work);
  fs.mkdirSync(cellHome);
  let session_id = null;
  let output_files = [];
  let status = "completed";
  let execution_error;
  let identity = {};
  const active = selected ? [{ skill_id: selected.skill_id, version_hash: selected.version_hash }] : [];
  try {
    writeFiles(work, task.workspace_files);
    if (mode === modes[0]) {
      const mock = await mockModel(task, selected);
      output_files = validateFiles(mock.output_files);
      session_id = randomUUID();
      const file = path.join(cell, `rollout-${session_id}.jsonl`);
      fs.writeFileSync(file, [
        { type: "session_meta", timestamp: started_at, payload: { id: session_id, cwd: "/work", model: "deterministic-mock" } },
        { type: "user_prompt", ts: started_at, text: task.prompt },
        ...(mock.events || []),
        { type: "assistant_message", ts: now(), text: "Simulation completed." },
      ].map(event => JSON.stringify(event)).join("\n") + "\n");
      identity = registerTrace({ session_id, started_at, ended_at: now(), cwd: "/work", active_skills: active, case_id: task.case_id, mode, duration_ms: Date.now() - start }, file);
    } else {
      if (docker && !cliVersion) throw new Error(`Local Docker Codex image unavailable: ${dockerImage}`);
      if (!modelTransport) throw new Error("Environment A model provider credentials or configuration are missing");
      if (wrapped && !hasBubblewrap()) throw new Error("Requested Bubblewrap cell is unavailable");
      if (!cliVersion || (!docker && !cliHelp.includes("--strict-config"))) {
        throw new Error("Codex CLI with strict permission profile support is required");
      }
      if (!docker && nativeAuth) atomicWrite(path.join(cellHome, "auth.json"), nativeAuth);
      for (const file of ["hooks.json", "rsi-stop.mjs"]) {
        if (docker && file === "hooks.json" && hookStatus().status === "active") {
          atomicWrite(path.join(cellHome, file), JSON.stringify(hookDefinition('exec /usr/local/bin/node "$CODEX_HOME/rsi-stop.mjs"')));
          continue;
        }
        if (exists(path.join(home, file)) && (!file.startsWith("hook") || hookStatus().status === "active")) {
          fs.copyFileSync(path.join(home, file), path.join(cellHome, file));
        }
      }
      if (selected) {
        const target = path.join(cellHome, "skills", selected.skill_id);
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, "SKILL.md"), selected.files[0].content, { mode: 0o600 });
      }
      const bin = docker ? "/usr/local/bin/codex" : nativeBinary();
      const paths = (wrapped || docker) ? { work: "/work", home: "/rsi/home", bin: "/rsi/bin", tmp: "/tmp" }
        : { work, home: cellHome, bin, tmp: path.join(cell, "tmp") };
      if (!wrapped && !docker) fs.mkdirSync(paths.tmp);
      const config = cellConfig(modelSource, paths);
      const model = docker ? modelTransport : null;
      atomicWrite(path.join(cellHome, "config.toml"), model?.content ?? config.content);
      const env = { ...config.providerEnv, HOME: paths.tmp, TMPDIR: paths.tmp, CODEX_HOME: paths.home,
        PATH: [path.dirname(nodeBinary), "/usr/bin", "/bin"].join(path.delimiter), SHELL: "/bin/bash", LANG: "C" };
      const args = ["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "--strict-config", "-C", paths.work, "-"];
      const options = { timeout: task.timeout_s * 1000, cwd: work,
        input: selected ? `Apply the installed $${selected.skill_id} skill to this task.\n\n${task.prompt}` : task.prompt };
      let child;
      if (docker) {
        child = await runDockerCell({ work, cellHome, args, options, model, runtime: dockerRuntime });
      } else if (wrapped) {
        const companions = ["codex-code-mode-host", "codex-exec-server"].map(name =>
          [path.join(path.dirname(bin), name), `/rsi/bin/${name}`, false]).filter(([source]) => exists(source));
        child = await runProcess("bwrap", [...bubblewrap({ network: true, inheritEnv: true, mounts: [[work, paths.work, true],
          [cellHome, paths.home, true], [bin, "/rsi/bin/codex", false], [nodeBinary, nodeBinary, false], ...companions], env: { HOME: paths.tmp, CODEX_HOME: paths.home } }),
          "/rsi/bin/codex", ...args], { ...options, env });
      } else {
        child = await runProcess(bin, args, { ...options, env });
      }
      const threadId = jsonLines(child.stdout).items.find(event => event.type === "thread.started")?.thread_id;
      const pointer = jsonLines(readOptional(path.join(cellHome, "trace_index.jsonl"))).items
        .find(item => item.session_id === threadId);
      const nativePaths = findRollouts(path.join(cellHome, "sessions"));
      const matchedPath = nativePaths.find(file => pointer && file === path.join(cellHome, path.relative(paths.home, pointer.transcript_path))) ||
        nativePaths.find(file => threadId && path.basename(file).endsWith(`${threadId}.jsonl`));
      if (matchedPath && identifier(threadId)) {
        session_id = threadId;
        identity = registerTrace({ session_id, started_at, ended_at: now(), cwd: pointer?.cwd ?? "/work",
          active_skills: active, case_id: task.case_id, mode, duration_ms: Date.now() - start, captured_by_hook: Boolean(pointer) }, matchedPath);
      }
      output_files = collectFiles(work);
      if (child.stop === "timeout") status = "timeout";
      else if (child.code !== 0 || !session_id) {
        status = "failed";
        execution_error = child.processError || child.stop || child.stderr.trim().split("\n").at(-1)?.slice(0, 400) ||
          "Codex CLI failed to produce an identifiable session";
      }
    }
  } catch (error) {
    status = "failed";
    execution_error = error.message;
  } finally {
    fs.rmSync(cell, { recursive: true, force: true });
  }
  return { case_id: task.case_id, status, session_id, duration_ms: Date.now() - start,
    output_files, ...identity, isolation_backend: mode === modes[0] ? "model_fixture" : backend, ...(dockerRuntime && docker && { runtime_revision: dockerRuntime.id }), skill_hash: selected?.version_hash ?? null, execution_mode: mode, ...(execution_error && { execution_error }) };
}

// Message, tool-call and raw-log capture are derived from the native rollout,
// which is retained in full. Skill load/invoke evidence and subagents are not
// verified from the transcript yet, so they are reported as unknown with
// explicit gaps instead of being coerced to empty.
const traceVisibility = {
  messages: "available", tool_calls: "available", skill_usage: "unknown", subagents: "unknown", raw_log: "available",
};
const traceGaps = [
  { domain: "skill_usage", reason: "unreported" },
  { domain: "subagents", reason: "unreported" },
];

function traces(body) {
  if (body.session_ids !== undefined && (!Array.isArray(body.session_ids) || body.session_ids.some(id => !identifier(id)))) fail("Invalid session_ids");
  const limit = body.limit ?? 50;
  const cursor = body.cursor === undefined ? 0 : Number(body.cursor);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(cursor) || cursor < 0 ||
      (body.since !== undefined && !Number.isFinite(Date.parse(body.since)))) fail("Invalid trace filters");
  const { items: entries, dropped } = jsonLines(readOptional(index));
  if (cursor > entries.length) fail("Trace cursor expired", 410, "cursor_expired");
  if (body.scope !== undefined && !["global", "project", "all"].includes(body.scope) ||
      body.format !== undefined && !["amsp", "codex_jsonl"].includes(body.format) ||
      body.include_raw_ref !== undefined && typeof body.include_raw_ref !== "boolean") fail("Invalid trace filters");
  const ids = body.session_ids ? new Set(body.session_ids) : null;
  const selected = entries.map((entry, position) => ({ entry, position }))
    .filter(({ entry, position }) => position >= cursor && (!ids || ids.has(entry.session_id)) &&
      (!body.workspace || entry.cwd === body.workspace) && (!body.since || Date.parse(entry.started_at) >= Date.parse(body.since)) &&
      (!body.scope || ["global", "all"].includes(body.scope)));
  const page = selected.slice(0, limit);
  const items = page.map(({ entry }) => {
    const ref = path.resolve(entry.transcript_path);
    if (!ref.startsWith(sessions + path.sep)) fail("Invalid trace storage location", 503, "source_unreadable");
    const native = readOptional(ref);
    if (native === null) fail("Native trace is unavailable", 503, "source_unreadable");
    const parsed = jsonLines(native);
    const versions = entry.active_skills ?? [];
    const envelope = { external_session_id: entry.session_id, harness_type: "codex-cli-adapter", workspace: entry.cwd,
      started_at: entry.started_at, ended_at: entry.ended_at,
      summary: { duration_ms: entry.duration_ms }, execution_mode: entry.mode, captured_by_hook: entry.captured_by_hook,
      dropped_lines: parsed.dropped, ...(body.include_raw_ref === true && { raw_ref: ref }) };
    if (body.format === "codex_jsonl") {
      return { ...envelope, active_skills: versions, raw_events: parsed.items };
    }
    try {
      const amsp = normalizeTrace({ ...envelope, active_skills: versions, raw_events: parsed.items }, entry.case_id);
      return { ...envelope, ...amsp, visibility: traceVisibility, gaps: traceGaps,
        summary: { ...envelope.summary, turns: amsp.summary_metrics.turns, tool_calls: amsp.summary_metrics.tool_calls,
          tool_errors: amsp.summary_metrics.tool_errors, tokens: {
            cache_read: amsp.summary_metrics.cache_read_tokens, output: amsp.summary_metrics.output_tokens, total: amsp.summary_metrics.total_tokens,
          } } };
    } catch {
      fail("Unable to convert the native trace to AMSP", 422, "normalization_failed");
    }
  });
  return { items, next_cursor: String(selected.length > limit ? page.at(-1).position + 1 : entries.length),
    has_more: selected.length > limit, dropped_lines: dropped + items.reduce((n, item) => n + item.dropped_lines, 0) };
}

function send(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function authenticate(req, route) {
  const configured = process.env.RSI_ENV_A_TOKEN;
  if (!configured && req.method === "GET" && ["/harness/info", "/info"].includes(route)) return;
  const token = configured || localToken;
  if (!token) fail("Unauthorized", 401, "unauthorized");
  const actual = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail("Unauthorized", 401, "unauthorized");
}

export async function handleEnvARequest(req, res) {
  const prefix = "/api/rsi/v1";
  const url = new URL(req.url, "http://localhost");
  const route = url.pathname.slice(prefix.length);
  const matchSkill = route.match(/^\/skills\/([^/]+)(?:\/(deploy|rollback))?$/);
  const matchJob = route.match(/^\/eval\/jobs\/([^/]+)$/);
  const method = req.method;
  // Match the PRFC-0028 closed phase set rather than exposing route names.
  const phase = route === "/traces/pull" ? "pull_traces" :
    ["/info", "/harness/info"].includes(route) ? "discovery" :
    (route === "/hooks" || route === "/hooks/status" || route.startsWith("/hooks/")) ? "hook" :
    (route === "/skills/push" || matchSkill?.[2] === "deploy") ? "push" :
    (route === "/skills/rollback" || matchSkill?.[2] === "rollback") ? "rollback" :
    (route === "/eval/run" || matchJob) ? "eval" :
    (route === "/skills/pull" || route === "/skills" || (matchSkill && !matchSkill[2])) ? "skills" : "internal";
  try {
    if (!url.pathname.startsWith(prefix + "/")) fail("Unknown RSI route", 404, "not_found");
    authenticate(req, route);
    const body = method === "POST" ? await readJson(req) : {};
    if (method === "GET" && ["/harness/info", "/info"].includes(route)) return send(res, 200, harnessInfo());
    if (method === "GET" && route === "/hooks/status") return send(res, 200, hookStatus());
    if (method === "POST" && route === "/hooks") {
      if (body.scope !== "global" || !Array.isArray(body.events) || !body.events.length ||
          body.events.some(event => !["task_end", "session_end"].includes(event)) ||
          body.delivery?.mode !== "native_log" || (body.hook_id && !identifier(body.hook_id))) {
        fail("The Codex Stop hook supports global task_end/session_end with native_log");
      }
      if (!body.dry_run) installHook(body.hook_id);
      return send(res, 200, { ...hookStatus(), installed_paths: [hooks, collector], ...(body.dry_run && { dry_run: true }) });
    }
    if (method === "DELETE" && route.startsWith("/hooks/")) {
      const current = hookStatus();
      if (route !== `/hooks/${current.hook_id}` || current.status === "not_installed") fail("Hook not found", 404, "hook_not_found");
      fs.rmSync(hooks, { force: true });
      fs.rmSync(collector, { force: true });
      atomicWrite(hookConfig, "{}");
      return send(res, 200, { hook_id: current.hook_id, uninstalled: true, restored_paths: [hooks, collector] });
    }
    if ((method === "GET" && route === "/skills") || (method === "POST" && route === "/skills/pull")) {
      if (body.scope !== undefined && !["global", "all"].includes(body.scope)) {
        if (body.scope === "project") fail("This Adapter supports global Skills only", 501, "unsupported_capability");
        fail("Invalid Skill scope");
      }
      if (body.names !== undefined && (!Array.isArray(body.names) || body.names.some(id => !identifier(id)))) fail("Invalid Skill names");
      if (body.include_kinds !== undefined && (!Array.isArray(body.include_kinds) ||
          body.include_kinds.some(kind => !["skill", "instruction"].includes(kind)))) fail("Invalid Skill kinds");
      const wantsSkills = body.include_kinds === undefined || body.include_kinds.includes("skill");
      const bundles = wantsSkills ? fs.readdirSync(skills).filter(id => identifier(id) && exists(path.join(skills, id, "SKILL.md")) &&
        (!body.names || body.names.includes(id))).map(skill) : [];
      return send(res, 200, { pulled_at: now(), snapshot_id: randomUUID(),
        skills: method === "GET" ? bundles.map(({ files, ...meta }) => meta) : bundles });
    }
    if (method === "GET" && matchSkill && !matchSkill[2]) return send(res, 200, skill(matchSkill[1]));
    if (method === "POST" && route === "/traces/pull") return send(res, 200, traces(body));
    if (method === "POST" && route === "/eval/run") {
      if (body.trace_format !== undefined && !["amsp", "codex_jsonl"].includes(body.trace_format)) fail("Invalid trace format");
      const batch = Array.isArray(body.cases);
      const tasks = (batch ? body.cases : [body]).map(normalizeTask);
      if (!tasks.length || tasks.length > 50 || new Set(tasks.map(task => task.case_id)).size !== tasks.length) fail("Invalid task batch");
      const keyed = body.request_id !== undefined;
      if (keyed && (!batch || !identifier(body.request_id))) fail("request_id requires a batch and a valid identifier");
      const requestHash = keyed ? sha256(JSON.stringify(body)) : null;
      if (keyed) {
        const prior = savedJob(body.request_id);
        if (prior) {
          if (prior.request_hash !== requestHash) fail("request_id has different inputs", 409, "request_id_conflict");
          return send(res, 202, { job_id: prior.job_id, status: prior.status, total: prior.total });
        }
      }
      if (body.expected_evaluation_revision !== undefined && body.expected_evaluation_revision !== evaluationRevision) {
        fail("Evaluation configuration changed before dispatch", 409);
      }
      if (running.size >= 2) fail("Evaluation capacity reached", 429, "busy");
      const mode = body.execution_mode ?? defaultMode;
      if (!modes.includes(mode)) fail("Unknown execution_mode");
      if (mode === modes[0] && !demo) fail("Simulation requires RSI_ENABLE_DEMO=1", 409);
      const selected = resolveSkill(body);
      const job_id = keyed ? body.request_id : randomUUID();
      const job = { job_id, status: "running", total: tasks.length, completed: 0, results: [],
        ...(keyed && { request_hash: requestHash }) };
      if (keyed) atomicWrite(jobFile(job_id), JSON.stringify(job));
      jobs.set(job_id, job);
      running.add(job_id);
      const run = (async () => {
        try {
          for (const task of tasks) {
            job.results.push(await executeTask(task, selected, mode));
            job.completed++;
          }
          job.status = "completed";
        } catch (error) {
          job.status = "failed";
          job.error = error.message;
        } finally {
          running.delete(job_id);
          if (keyed) atomicWrite(jobFile(job_id), JSON.stringify(job));
          while (jobs.size > 32) {
            const disposable = [...jobs.keys()].find(id => !running.has(id) && id !== job_id);
            if (!disposable) break;
            jobs.delete(disposable);
          }
        }
      })();
      if (batch) {
        void run.catch(error => { job.status = "failed"; job.error = error.message; });
        return send(res, 202, { job_id, status: "running", total: tasks.length });
      }
      await run;
      if (job.status !== "completed") fail("Evaluation job failed", 502, "job_failed");
      const result = job.results[0];
      const trace = result.session_id ? traces({ session_ids: [result.session_id], limit: 1, format: body.trace_format }).items[0] : null;
      return send(res, 200, { ...result, job_id, trace });
    }
    if (method === "GET" && matchJob) {
      const job = savedJob(matchJob[1]);
      if (!job) fail("Evaluation job not found", 404, "not_found");
      return send(res, 200, url.searchParams.has("progress_only") ? {
        job_id: job.job_id, status: job.status, total: job.total, completed: job.completed,
      } : job);
    }
    if (method === "POST" && matchSkill?.[2] === "deploy") return send(res, 200, deploy(matchSkill[1], body));
    if (method === "POST" && route === "/skills/push") {
      if (body.scope === "project" || body.rollout_stage === "canary" || body.mode === "replace" || body.backup_before_write === false) {
        fail("This Adapter writes global Skills in merge mode with a backup", 501, "unsupported_capability");
      }
      if (body.scope !== "global" || body.rollout_stage !== "full" || ![undefined, "merge"].includes(body.mode) ||
          (body.dry_run !== undefined && typeof body.dry_run !== "boolean")) fail("Invalid Skill push options");
      if (!Array.isArray(body.skills) || body.skills.length !== 1) fail("This Adapter supports one verified Skill per write");
      const candidate = body.skills[0];
      if (candidate?.scope !== "global" || ![undefined, "skill"].includes(candidate.kind) || !identifier(candidate.name) ||
          !isObject(body.base_hashes) || !Object.hasOwn(body.base_hashes, candidate.name) ||
          typeof body.base_hashes[candidate.name] !== "string") fail("Invalid Skill bundle or missing parent hash");
      const proof = body.verification;
      if (!proof || candidate.content_sha256 !== proof.candidate_sha256) {
        fail("Candidate hash and verification proof differ", 422, "verification_gate_failed");
      }
      return send(res, 200, deploy(candidate.name, {
        expected_parent_hash: body.base_hashes?.[candidate.name],
        gate_evidence: proof, deployment_id: body.deployment_id,
        content: getContent(candidate), dry_run: body.dry_run,
      }));
    }
    if (method === "POST" && matchSkill?.[2] === "rollback") return send(res, 200, rollback(matchSkill[1], body.backup_id));
    if (method === "POST" && route === "/skills/rollback") {
      if (!identifier(body.backup_id) ||
          (body.names !== undefined && (!Array.isArray(body.names) || body.names.length !== 1 || !identifier(body.names[0])))) {
        fail("Provide a backup_id and optionally its one Skill name");
      }
      return send(res, 200, rollback(body.names?.[0], body.backup_id));
    }
    if (demo && method === "POST" && route === "/demo/reset") return send(res, 200, reset(body.skill_id));
    fail("Unknown RSI route", 404, "not_found");
  } catch (error) {
    const code = error.code || "internal_error";
    const hints = {
      cursor_expired: "Restart trace polling with since and no cursor.",
      source_unreadable: "Check whether the native transcript is still available and readable.",
      normalization_failed: "Check the source transcript format or request its native JSONL.",
      skill_conflict_detected: "Pull the active Skill and verify the candidate against the current version.",
      request_id_conflict: "Reuse the original request payload or generate a new request_id.",
      verification_gate_failed: "Re-run candidate verification and provide an approved proof.",
      unauthorized: "Check the target Adapter's Bearer token.",
    };
    const retryableCodes = new Set(["hook_trust_pending", "not_synced_yet", "revision_gap", "snapshot_stale",
      "skill_conflict_detected", "source_unavailable", "source_unreadable", "normalization_failed", "cursor_expired", "rollback_failed"]);
    return send(res, error.status || 500, { error: { code,
      message: error.status ? error.message : "Adapter operation failed", phase,
      retryable: !error.status || error.status === 429 || (error.status >= 500 && error.status !== 501) || retryableCodes.has(code),
      repair_hint: hints[code] ?? "Check the request and Adapter capabilities before retrying.",
      ...(error.details && { details: error.details }) } });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  initialize();
  const host = process.env.RSI_ENV_A_HOST || "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && !process.env.RSI_ENV_A_TOKEN) {
    throw new Error("RSI_ENV_A_TOKEN is required when binding a non-loopback address");
  }
  http.createServer(handleEnvARequest).listen(port, host, () => {
    console.log(`Environment A listening on ${host}:${port}`);
  });
}
