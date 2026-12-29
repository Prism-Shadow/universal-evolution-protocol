/**
 * Local RSI stack orchestration for `uep-rsi up|status|down`.
 * Pure orchestration with injectable effects; Windows ACL–hardened secret files via rsi-server.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { loadAdapterBindingsFile, locateProject, projectServiceProof } from "@prismshadow/rsi-adapter";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { harborProfileRevision, restrictOwnerOnly, writeOwnerOnlyFile } from "@prismshadow/rsi-server";
import {
  assertImplementedDriver,
  driverSettingOptions,
  driverSupportsHooks,
  driverUsesCodexHome,
  isHarnessDriverName,
  isImplementedDriverName,
  resolveAutoDriver,
  staticCapabilities,
  type HarnessDriverName,
  type ImplementedDriverName,
} from "@prismshadow/rsi-adapter";

export type DriverPreference = "auto" | HarnessDriverName;
export type ResolvedDriver = ImplementedDriverName;
export type ProjectDriverName = "codex" | "claude_code" | "opencode";

export const PROJECT_DRIVER_NAMES: readonly ProjectDriverName[] = [
  "codex",
  "claude_code",
  "opencode",
] as const;

export { driverSettingOptions, isHarnessDriverName, isImplementedDriverName };

/** `auto`, an implemented driver, or a reserved slot. Unknown strings are rejected by callers. */
export function parseDriverPreference(raw: string): DriverPreference | undefined {
  if (raw === "auto" || isHarnessDriverName(raw)) return raw;
  return undefined;
}

export function slugifyProjectName(name: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 32);
  return ascii || "project";
}

export function projectBindingSourceId(input: {
  driver: ProjectDriverName;
  projectRoot: string;
  worktreeId: string;
  configIdentity: string;
  projectId: string;
}): string {
  const slug = slugifyProjectName(path.basename(input.projectRoot));
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        input.driver,
        input.configIdentity,
        input.worktreeId,
        input.projectRoot,
        input.projectId,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
  return `${input.driver}:${slug}:${hash}`;
}

export interface ManagedAdapterBinding {
  source_id: string;
  driver: ProjectDriverName;
  project_id: string;
  agent_id: string | null;
  project_root?: string;
  worktree?: string;
  worktree_id?: string;
  state_dir?: string;
  config_identity: string;
  codex_home?: string;
  claude_config_dir?: string;
  opencode_data_dir?: string;
  opencode_config_dir?: string;
  opencode_db_path?: string;
  control_token: string;
  control_scopes: string[];
  connection_modes: ["pull"];
  trusted_proof_keys_file?: string;
  trusted_publisher_keys_file?: string;
  updated_at: string;
}

export interface LocalRsiHandoff {
  version: 1;
  l3_url: string;
  console_token: string;
  project_id: string;
  agent_id: string | null;
  source_id: string;
  driver: ResolvedDriver;
  updated_at: string;
}

interface LocalL2Credentials {
  version: 1;
  source_id: string;
  l2_url?: string;
  l3_url?: string;
  l3_dir?: string;
  codex_home?: string;
  project_id?: string;
  agent_id?: string | null;
  driver?: ResolvedDriver;
  ingest_token: string;
  control_token: string;
  updated_at: string;
}

interface RsiServerLock {
  pid: number;
  port: number;
  host: string;
  startedAt: string;
  parentPid?: number;
}

export interface RsiUpOptions {
  driver?: DriverPreference;
  projectId?: string;
  agentId?: string;
  sourceId?: string;
  cwd?: string;
  bindingsFile?: string;
  managed?: boolean;
  panelOnly?: boolean;
  l3Port?: number;
  l2Port?: number;
  l3DataDir?: string;
  l2StateDir?: string;
  codexHome?: string;
  claudeConfigDir?: string;
  opencodeDataDir?: string;
  opencodeConfigDir?: string;
  opencodeDbPath?: string;
  installHooks?: boolean;
  handoffFile?: string;
  serverBin?: string;
  adapterBin?: string;
  watchParentPid?: number;
}

export interface RsiStackEffects {
  fetch: typeof fetch;
  spawnDetached: (req: {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    logFile: string;
    shell?: boolean;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  killPid: (pid: number, signal?: NodeJS.Signals | 0) => void;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  resolveBinary: (kind: "server" | "adapter") => { command: string; prefixArgs: string[] };
  isCodexAvailable: () => boolean;
  isClaudeAvailable?: () => boolean;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  platform: NodeJS.Platform;
  readTextFile: (filePath: string) => Promise<string | null>;
  writeFileAtomic: (filePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}

export interface RsiUpResult {
  ok: boolean;
  code?: "managed_server_required";
  l3_url: string;
  l2_url: string;
  project_id: string;
  source_id: string;
  bound_sources?: string[];
  agent_id: string | null;
  driver: HarnessDriverName;
  handoff_file: string;
  l3: { status: "already_running" | "started" | "not_started"; healthy: boolean };
  l2: { status: "already_running" | "started" | "not_started"; healthy: boolean };
  hooks?: { status: "installed" | "skipped" | "failed"; detail?: string };
  active_skills?: number;
  detail?: string;
}

interface ServiceStatus {
  healthy: boolean;
  pid: number | null;
  port: number | null;
  /** The running binary's version, absent on older services. */
  version?: string;
}

export interface RsiStatusResult {
  l3: ServiceStatus;
  l2: ServiceStatus;
  handoff: { present: boolean; valid: boolean };
  l3_url: string;
  l2_url: string;
  source_id: string;
  project_id: string;
  agent_id: string | null;
  driver: ResolvedDriver;
  active_skills?: number;
  session_count?: number;
}

export interface RsiDownResult {
  ok: boolean;
  l3_stopped: boolean;
  l2_stopped: boolean;
  detail?: string;
}

const HEALTH_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 15_000;
const CONSOLE_SCOPES = [
  "experiment:read",
  "experiment:run",
  "sources:manage",
  "skills:deploy_approved",
  "skills:override",
  "skills:rollback",
] as const;

const CONTROL_SCOPES = [
  "control:read",
  "skills:write",
  "hooks:read",
  "hooks:manage",
  "eval:run",
] as const;

const PROJECT_BINDING_CONTROL_SCOPES = [
  "control:read",
  "project:preview",
  "targets:write",
  "eval:run",
] as const;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolves a standalone Node.js binary when running inside an Electron GUI host
 * (such as `PenguinHarness.exe`) where `process.execPath` is the Electron binary
 * and `rsi-server` / `rsi-adapter` require Node 24's built-in `node:sqlite`.
 */
export function resolveNodeExecutable(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const base = path.basename(execPath);
  if (/^node(?:\.exe)?$/i.test(base) && !process.versions.electron) {
    return execPath;
  }
  try {
    const locator = platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(locator, ["node"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "" && fs.existsSync(line));
    if (first) return first;
  } catch {
    // Fall through to common Node install locations.
  }
  const candidates =
    platform === "win32"
      ? [
          "C:\\nvm4w\\nodejs\\node.exe",
          "C:\\Program Files\\nodejs\\node.exe",
          path.join(process.env.LOCALAPPDATA ?? "", "Programs", "nodejs", "node.exe"),
        ]
      : ["/usr/local/bin/node", "/opt/homebrew/bin/node", "/usr/bin/node"];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return execPath;
}

export function resolveRsiBinary(
  kind: "server" | "adapter",
  override?: string,
): {
  command: string;
  prefixArgs: string[];
} {
  const explicit = override?.trim();
  if (explicit) {
    return scriptOrExecutable(explicit);
  }
  const envKey = kind === "server" ? "PENGUIN_RSI_SERVER_BIN" : "PENGUIN_RSI_ADAPTER_BIN";
  const envOverride = process.env[envKey]?.trim();
  if (envOverride) {
    return scriptOrExecutable(envOverride);
  }
  const nodeBin = resolveNodeExecutable();
  const pkgExport = kind === "server" ? "@prismshadow/rsi-server/bin" : "@prismshadow/rsi-adapter/bin";
  try {
    const resolved = fileURLToPath(import.meta.resolve(pkgExport));
    if (fs.existsSync(resolved)) {
      return { command: nodeBin, prefixArgs: [resolved] };
    }
  } catch {
    // Package export unavailable outside a linked install.
  }
  const siblingPkg = kind === "server" ? "rsi-server" : "rsi-adapter";
  const siblingCandidates = [
    path.join(moduleDir, "..", siblingPkg, "dist", "bin.js"),
    path.join(moduleDir, "..", "..", siblingPkg, "dist", "bin.js"),
  ];
  for (const sibling of siblingCandidates) {
    if (fs.existsSync(sibling)) {
      return { command: nodeBin, prefixArgs: [sibling] };
    }
  }
  const name = kind === "server" ? "penguin-rsi-server" : "penguin-rsi-adapter";
  return { command: name, prefixArgs: [] };
}

function scriptOrExecutable(target: string): { command: string; prefixArgs: string[] } {
  if (target.endsWith(".js") || target.endsWith(".mjs") || target.endsWith(".cjs")) {
    return { command: resolveNodeExecutable(), prefixArgs: [target] };
  }
  return { command: target, prefixArgs: [] };
}

function defaultL3DataDir(fx: RsiStackEffects): string {
  const fromEnv = fx.env.RSI_SERVER_HOME?.trim();
  if (fromEnv) return fromEnv;
  return path.join(fx.homedir(), ".penguin", "rsi-server");
}

function resolveHandoffFile(
  l3DataDir: string,
  handoffFile: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (handoffFile?.trim()) return handoffFile.trim();
  const fromEnv = env.PENGUIN_RSI_HANDOFF_FILE?.trim();
  if (fromEnv) return fromEnv;
  return path.join(l3DataDir, "workbench-handoff.json");
}

function loopbackUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function parseServerLock(text: string): RsiServerLock | null {
  try {
    const parsed = JSON.parse(text) as Partial<RsiServerLock>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      typeof parsed.host !== "string"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      host: parsed.host,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      ...(typeof parsed.parentPid === "number" &&
      Number.isInteger(parsed.parentPid) &&
      parsed.parentPid > 0
        ? { parentPid: parsed.parentPid }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseAdapterLock(text: string): { pid: number; parentPid?: number } | null {
  const lines = text.trim().split(/\r?\n/);
  const pid = Number(lines[0]?.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const parentRaw = lines[1]?.trim();
  const parentPid = parentRaw !== undefined && parentRaw !== "" ? Number(parentRaw) : undefined;
  return {
    pid,
    ...(parentPid !== undefined && Number.isInteger(parentPid) && parentPid > 0
      ? { parentPid }
      : {}),
  };
}

function readAdapterLockPid(text: string): number | null {
  return parseAdapterLock(text)?.pid ?? null;
}

type ExpectedServiceHealth =
  | { service: "rsi-server"; codexModel?: string; harborRevision?: string | null; diagnosticPolicy?: string }
  | { service: "rsi-adapter"; harnessType?: ResolvedDriver };

function expectedServer(env: NodeJS.ProcessEnv): ExpectedServiceHealth {
  if (env.RSI_OPTIMIZER_ENV_FILE && !env.RSI_EXPERIMENT_ENV_FILE) {
    throw new Error("RSI_OPTIMIZER_ENV_FILE requires RSI_EXPERIMENT_ENV_FILE.");
  }
  const model = env.RSI_EXPERIMENT_MODEL;
  const configured = model || env.RSI_EXPERIMENT_MODEL_DRIVER || env.RSI_EXPERIMENT_MODEL_URL ||
    env.RSI_EXPERIMENT_DRIVERS_MODULE;
  return {
    service: "rsi-server",
    diagnosticPolicy: env.RSI_DIAGNOSTIC_POLICY,
    codexModel: env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" ? model : undefined,
    harborRevision: env.RSI_EXPERIMENT_ENV_FILE
      ? harborProfileRevision(env.RSI_EXPERIMENT_ENV_FILE, model ?? "", env.RSI_HARBOR_CODEX_VERSION || undefined,
          env.RSI_OPTIMIZER_ENV_FILE)
      : configured ? null : undefined,
  };
}

const DEFAULT_HOOK_INSTALLS = [
  { hook_id: "stop", event: "Stop", delivery: { mode: "local_buffer" as const } },
  { hook_id: "session-end", event: "SessionEnd", delivery: { mode: "local_buffer" as const } },
] as const;

async function readServiceHealth(
  url: string,
  expected: ExpectedServiceHealth,
  fx: RsiStackEffects,
): Promise<{ state: "healthy" | "wrong_service" | "down"; version?: string }> {
  try {
    const instance = fx.env.RSI_LOCAL_PROJECT_INSTANCE;
    const nonce = instance && randomBytes(16).toString("hex");
    const res = await fx.fetch(url, { redirect: "error", signal: AbortSignal.timeout(2_000),
      ...(nonce ? { headers: { "x-uep-nonce": nonce } } : {}) });
    if (!res.ok) return { state: "down" };
    const body = (await res.json()) as {
      ok?: boolean;
      service?: string;
      protocol_version?: string;
      harness_type?: string;
      project_instance?: string;
      codex_model?: string;
      harbor_profile_revision?: string;
      diagnostic_policy?: string;
    };
    if (body.ok !== true) return { state: "down" };
    const wrongService = { state: "wrong_service" } as const;
    if (body.project_instance !== (instance && projectServiceProof(instance, expected.service, nonce))) return wrongService;
    if (body.service !== expected.service || body.protocol_version !== "v1") return wrongService;
    if (expected.service === "rsi-server") {
      if (expected.codexModel && body.codex_model !== expected.codexModel) return wrongService;
      if (expected.harborRevision !== undefined &&
          (body.harbor_profile_revision ?? null) !== expected.harborRevision) return wrongService;
      if (expected.diagnosticPolicy &&
          (body.diagnostic_policy ?? "auto") !== expected.diagnosticPolicy) return wrongService;
    }
    if (expected.service === "rsi-adapter" && expected.harnessType !== undefined) {
      if (body.harness_type !== expected.harnessType) return wrongService;
    }
    const version = res.headers.get("x-uep-service-version");
    return { state: "healthy", ...(version && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version) ? { version } : {}) };
  } catch {
    return { state: "down" };
  }
}

async function probeServiceHealth(url: string, expected: ExpectedServiceHealth, fx: RsiStackEffects) {
  return (await readServiceHealth(url, expected, fx)).state;
}

async function waitForServiceHealth(
  url: string,
  expected: ExpectedServiceHealth,
  fx: RsiStackEffects,
): Promise<boolean> {
  const deadline = fx.now().getTime() + HEALTH_TIMEOUT_MS;
  while (fx.now().getTime() < deadline) {
    if ((await probeServiceHealth(url, expected, fx)) === "healthy") return true;
    await fx.sleep(250);
  }
  return false;
}

function authenticatedFetch(
  fx: RsiStackEffects,
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fx.fetch(url, { ...init, headers, redirect: "error" });
}

async function installDefaultHooks(
  fx: RsiStackEffects,
  l2Url: string,
  controlToken: string,
): Promise<{ status: "installed" } | { status: "failed"; detail: string }> {
  const errors: string[] = [];
  for (const body of DEFAULT_HOOK_INSTALLS) {
    try {
      const res = await authenticatedFetch(fx, `${l2Url}/v1/hooks`, controlToken, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!res.ok) errors.push(`${body.hook_id}: HTTP ${res.status}`);
    } catch (err) {
      errors.push(`${body.hook_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length === 0) return { status: "installed" };
  return { status: "failed", detail: errors.join("; ") };
}

function buildSpawnArgs(
  binary: { command: string; prefixArgs: string[] },
  args: string[],
): string[] {
  return [...binary.prefixArgs, ...args];
}

async function ensureL3Running(
  l3Url: string,
  l3Port: number,
  l3DataDir: string,
  fx: RsiStackEffects,
  watchParentPid?: number,
  expectedEnv: NodeJS.ProcessEnv = fx.env,
): Promise<{
  ok: boolean;
  status: "already_running" | "started" | "not_started";
  detail?: string;
}> {
  const healthUrl = `${l3Url}/healthz`;
  let expected: ExpectedServiceHealth;
  try {
    expected = expectedServer(expectedEnv);
  } catch (err) {
    return {
      ok: false,
      status: "not_started",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const lockPath = path.join(l3DataDir, "server.lock");
  const lockText = await fx.readTextFile(lockPath);
  const lock = lockText === null ? null : parseServerLock(lockText);
  const initial = await probeServiceHealth(healthUrl, expected, fx);
  if (initial === "healthy") {
    return { ok: true, status: "already_running" };
  } else if (initial === "wrong_service") {
    return {
      ok: false,
      status: "not_started",
      detail: `Port ${l3Port} is in use by another service or runtime configuration (expected rsi-server)`,
    };
  } else if (lock !== null && fx.isPidAlive(lock.pid)) {
    const ready = await waitForServiceHealth(healthUrl, expected, fx);
    return ready
      ? { ok: true, status: "already_running" }
      : {
          ok: false,
          status: "started",
          detail: "rsi-server lock is live but /healthz did not become ready",
        };
  }
  await fx.mkdir(l3DataDir);
  const binary = fx.resolveBinary("server");
  const logFile = path.join(l3DataDir, "rsi-server.log");
  const serveArgs = [
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(l3Port),
    "--data-dir",
    l3DataDir,
  ];
  if (watchParentPid !== undefined && Number.isInteger(watchParentPid) && watchParentPid > 0) {
    serveArgs.push("--watch-parent-pid", String(watchParentPid));
  }
  const spawned = await fx.spawnDetached({
    command: binary.command,
    args: buildSpawnArgs(binary, serveArgs),
    env: { ...fx.env },
    logFile,
    shell: binary.prefixArgs.length === 0 && fx.platform === "win32",
  });
  if (!spawned.ok) {
    return { ok: false, status: "not_started", detail: spawned.error };
  }
  const ready = await waitForServiceHealth(healthUrl, expected, fx);
  return ready
    ? { ok: true, status: "started" }
    : { ok: false, status: "started", detail: "timed out waiting for rsi-server /healthz" };
}

async function ensureL2Running(
  opts: {
    l2Url: string;
    l2Port: number;
    l2StateDir: string;
    l3DataDir: string;
    driver: ResolvedDriver;
    sourceId: string;
    projectId: string;
    agentId: string | null;
    l3Url: string;
    codexHome?: string;
    bindingsFile?: string;
    managed: boolean;
    useBindingsFile?: boolean;
    trustedKeysPath?: string;
    trustedPublisherKeysPath?: string;
    ingestToken: string;
    controlToken: string;
    watchParentPid?: number;
  },
  fx: RsiStackEffects,
): Promise<{
  ok: boolean;
  status: "already_running" | "started" | "not_started";
  detail?: string;
}> {
  const healthUrl = `${opts.l2Url}/healthz`;
  const expected = { service: "rsi-adapter" as const, harnessType: opts.driver };
  const lockPath = path.join(opts.l2StateDir, "adapter.lock");
  const lockText = await fx.readTextFile(lockPath);
  const adapterLock = lockText === null ? null : parseAdapterLock(lockText);
  const pid = adapterLock?.pid ?? null;
  const initial = await probeServiceHealth(healthUrl, expected, fx);
  if (initial === "healthy") {
    return { ok: true, status: "already_running" };
  } else if (initial === "wrong_service") {
    return {
      ok: false,
      status: "not_started",
      detail: `Port ${opts.l2Port} is in use by another service (expected rsi-adapter)`,
    };
  } else if (pid !== null && fx.isPidAlive(pid)) {
    const ready = await waitForServiceHealth(healthUrl, expected, fx);
    return ready
      ? { ok: true, status: "already_running" }
      : {
          ok: false,
          status: "started",
          detail: "rsi-adapter lock is live but /healthz did not become ready",
        };
  }
  await fx.mkdir(opts.l2StateDir);
  const binary = fx.resolveBinary("adapter");
  const serveArgs = [
    "serve",
    "--driver",
    opts.driver,
    "--host",
    "127.0.0.1",
    "--port",
    String(opts.l2Port),
    "--state-dir",
    opts.l2StateDir,
    "--source-id",
    opts.sourceId,
    "--project",
    opts.projectId,
    "--server-url",
    opts.l3Url,
  ];
  serveArgs.push("--agent", opts.agentId ?? "default_agent");
  if (opts.codexHome) {
    serveArgs.push("--codex-home", opts.codexHome);
  }
  if (opts.useBindingsFile && opts.bindingsFile) {
    serveArgs.push("--bindings-file", opts.bindingsFile);
  }
  if (opts.trustedKeysPath) {
    serveArgs.push("--trusted-proof-keys-file", opts.trustedKeysPath);
  }
  if (
    opts.watchParentPid !== undefined &&
    Number.isInteger(opts.watchParentPid) &&
    opts.watchParentPid > 0
  ) {
    serveArgs.push("--watch-parent-pid", String(opts.watchParentPid));
  }
  const logFile = path.join(opts.l2StateDir, "rsi-adapter.log");
  const adapterEnv = { ...fx.env };
  delete adapterEnv.RSI_EXPERIMENT_ENV_FILE;
  delete adapterEnv.RSI_OPTIMIZER_ENV_FILE;
  delete adapterEnv.RSI_EXPERIMENT_MODEL_API_KEY;
  if (adapterEnv.RSI_ALLOW_HOST_CODEX_EVAL === undefined) {
    adapterEnv.RSI_ALLOW_HOST_CODEX_EVAL = "true";
  }
  if (opts.managed) {
    adapterEnv.RSI_LOCAL_PROJECT_SERVER_LOCK = path.join(opts.l3DataDir, "server.lock");
  }
  const spawned = await fx.spawnDetached({
    command: binary.command,
    args: buildSpawnArgs(binary, serveArgs),
    env: {
      ...adapterEnv,
      RSI_INGEST_TOKEN: opts.ingestToken,
      RSI_CONTROL_TOKEN: opts.controlToken,
      ...(opts.managed && opts.bindingsFile !== undefined
        ? { RSI_ADAPTER_BINDINGS_FILE: opts.bindingsFile }
        : {}),
      ...(opts.trustedPublisherKeysPath !== undefined
        ? { RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS_FILE: opts.trustedPublisherKeysPath }
        : {}),
    },
    logFile,
    shell: binary.prefixArgs.length === 0 && fx.platform === "win32",
  });
  if (!spawned.ok) {
    return { ok: false, status: "not_started", detail: spawned.error };
  }
  const ready = await waitForServiceHealth(healthUrl, expected, fx);
  return ready
    ? { ok: true, status: "started" }
    : { ok: false, status: "started", detail: "timed out waiting for rsi-adapter /healthz" };
}

async function readLocalCredentials(
  l2StateDir: string,
  sourceId: string,
  fx: RsiStackEffects,
): Promise<LocalL2Credentials | null> {
  const text = await fx.readTextFile(path.join(l2StateDir, "local-credentials.json"));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Partial<LocalL2Credentials>;
    if (
      parsed.version !== 1 ||
      parsed.source_id !== sourceId ||
      typeof parsed.ingest_token !== "string" ||
      typeof parsed.control_token !== "string"
    ) {
      return null;
    }
    return parsed as LocalL2Credentials;
  } catch {
    return null;
  }
}

async function saveLocalCredentials(
  l2StateDir: string,
  creds: LocalL2Credentials,
  fx: RsiStackEffects,
): Promise<void> {
  await fx.mkdir(l2StateDir);
  await fx.writeFileAtomic(
    path.join(l2StateDir, "local-credentials.json"),
    `${JSON.stringify(creds)}\n`,
  );
}

interface AdapterInfo {
  capabilities?: unknown;
  defaultVisibility?: unknown;
  accessLevel?: string;
  connectionModes?: string[];
  harnessVersion?: string;
}

async function fetchAdapterInfo(
  fx: RsiStackEffects,
  expected: StackOptions,
  controlToken: string,
): Promise<AdapterInfo | null> {
  try {
    if (fx.env.RSI_LOCAL_PROJECT_ID) {
      const live = parseAdapterLock(await fx.readTextFile(path.join(expected.l2StateDir, "adapter.lock")) ?? "");
      if (!live || !fx.isPidAlive(live.pid) || (expected.watchParentPid && live.parentPid !== expected.watchParentPid)) return null;
    }
    const res = await authenticatedFetch(fx, `${expected.l2Url}/v1/info`, controlToken, {
      method: "GET",
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const cell = (body.extensions as { codex_cell?: { model?: string } })?.codex_cell;
    if (!fx.env.RSI_LOCAL_PROJECT_ID && expected.driver === "codex" && fx.env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" &&
        cell?.model !== fx.env.RSI_EXPERIMENT_MODEL) return null;
    const project = (body.extensions as { project?: { worktree_id: string } })?.project;
    if (project?.worktree_id !== fx.env.RSI_LOCAL_PROJECT_ID) return null;
    const binding = (body.extensions as { binding?: { project_id?: unknown; agent_id?: unknown } })?.binding;
    if (
      body.protocol_version !== "v1" ||
      body.source_id !== expected.sourceId ||
      body.harness_type !== expected.driver ||
      binding?.project_id !== expected.projectId ||
      binding.agent_id !== (expected.agentId ?? "default_agent")
    ) return null;
    return {
      capabilities: body.capabilities,
      defaultVisibility: body.default_visibility,
      accessLevel: typeof body.access_level === "string" ? body.access_level : undefined,
      connectionModes: Array.isArray(body.connection_modes)
        ? body.connection_modes.filter((mode): mode is string => typeof mode === "string")
        : undefined,
      harnessVersion: typeof body.harness_version === "string" ? body.harness_version : undefined,
    };
  } catch {
    return null;
  }
}

async function fetchBoundAdapterInfo(
  fx: RsiStackEffects,
  l2Url: string,
  binding: ManagedAdapterBinding,
): Promise<AdapterInfo | null> {
  try {
    const res = await authenticatedFetch(fx, `${l2Url}/v1/info`, binding.control_token, {
      method: "GET",
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const ext = body.extensions as
      | {
          binding?: { project_id?: unknown; agent_id?: unknown };
          project?: { worktree_id?: unknown };
        }
      | undefined;
    if (
      body.protocol_version !== "v1" ||
      body.source_id !== binding.source_id ||
      body.harness_type !== binding.driver ||
      ext?.binding?.project_id !== binding.project_id ||
      ext?.binding?.agent_id !== (binding.agent_id ?? "default_agent") ||
      (ext?.project?.worktree_id ?? undefined) !== binding.worktree_id
    ) {
      return null;
    }
    return {
      capabilities: body.capabilities,
      defaultVisibility: body.default_visibility,
      accessLevel: typeof body.access_level === "string" ? body.access_level : "white_box",
      connectionModes: Array.isArray(body.connection_modes)
        ? body.connection_modes.filter((mode): mode is string => typeof mode === "string")
        : ["pull"],
      harnessVersion: typeof body.harness_version === "string" ? body.harness_version : undefined,
    };
  } catch {
    return null;
  }
}

async function upsertSource(
  fx: RsiStackEffects,
  l3Url: string,
  adminToken: string,
  fields: {
    sourceId: string;
    projectId: string;
    agentId: string | null;
    driver: ResolvedDriver;
    l2Url: string;
  } & AdapterInfo & { controlToken?: string },
): Promise<void> {
  const body = {
    source_id: fields.sourceId,
    project_id: fields.projectId,
    agent_id: fields.agentId,
    harness_type: fields.driver,
    access_level: fields.accessLevel ?? "black_box",
    connection_modes: fields.connectionModes ?? ["push", "pull"],
    capabilities: fields.capabilities ?? staticCapabilities(fields.driver),
    endpoint_url: fields.l2Url,
    default_visibility: fields.defaultVisibility,
    harness_version: fields.harnessVersion,
    control_token: fields.controlToken,
  };
  const res = await authenticatedFetch(fx, `${l3Url}/admin/v1/sources`, adminToken, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`source upsert failed (${res.status})`);
}

async function issuedToken(res: Response, role: string): Promise<string> {
  if (!res.ok) throw new Error(`mint ${role} token failed (${res.status})`);
  // JSON parser errors can include a credential from the response body.
  const body = await res.json().catch(() => null) as { secret?: string } | null;
  if (typeof body?.secret !== "string" || !body.secret.trim()) {
    throw new Error(`mint ${role} token returned no secret`);
  }
  return body.secret;
}

async function mintSourceToken(
  fx: RsiStackEffects,
  l3Url: string,
  adminToken: string,
  sourceId: string,
  role: "ingest" | "control",
  scopes: readonly string[],
): Promise<string> {
  const res = await authenticatedFetch(
    fx,
    `${l3Url}/admin/v1/sources/${encodeURIComponent(sourceId)}/tokens`,
    adminToken,
    {
      method: "POST",
      body: JSON.stringify({
        role,
        name: `penguin-cli-${role}`,
        scopes: [...scopes],
      }),
    },
  );
  return issuedToken(res, role);
}

async function sourceControlTokenActive(
  fx: RsiStackEffects,
  l3Url: string,
  adminToken: string,
  sourceId: string,
  controlToken: string,
): Promise<boolean> {
  const url = `${l3Url}/admin/v1/sources/${encodeURIComponent(sourceId)}/tokens`;
  const res = await authenticatedFetch(fx, url, adminToken, { method: "GET" });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`source token lookup failed (${res.status})`);
  type Token = { role: string; prefix: string; revoked_at: string | null; expires_at: string | null };
  const body = (await res.json().catch(() => null)) as { tokens?: Token[] } | null;
  if (!Array.isArray(body?.tokens)) return false;
  const now = fx.now().getTime();
  return body.tokens.some(
    (t) =>
      t.role === "control" &&
      t.prefix &&
      controlToken.startsWith(t.prefix) &&
      !t.revoked_at &&
      (!t.expires_at || Date.parse(t.expires_at) > now),
  );
}

async function sourceTokensActive(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
  creds: LocalL2Credentials,
): Promise<boolean> {
  const url = `${opts.l3Url}/admin/v1/sources/${encodeURIComponent(opts.sourceId)}/tokens`;
  const res = await authenticatedFetch(fx, url, adminToken, { method: "GET" });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`source token lookup failed (${res.status})`);
  type Token = { role: string; prefix: string; revoked_at: string | null; expires_at: string | null };
  const body = await res.json().catch(() => null) as { tokens: Token[] } | null;
  if (!Array.isArray(body?.tokens)) throw new Error("Invalid source token list.");
  const { tokens } = body;
  const now = fx.now().getTime();
  return (["ingest", "control"] as const).every((role) =>
    tokens.some((t) =>
      t.role === role && t.prefix && creds[`${role}_token`].startsWith(t.prefix) &&
      !t.revoked_at && (!t.expires_at || Date.parse(t.expires_at) > now),
    ),
  );
}

async function ensureSourceTokens(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
  adapter: Awaited<ReturnType<typeof inspectAdapter>>,
) {
  const { l3Url, sourceId, l2StateDir } = opts;
  const { creds } = adapter;
  // Check before writing so repeated up calls cannot turn a missing source into a match.
  const reusable = creds?.ingest_token && creds.control_token &&
    (matchesSavedBinding(creds, opts) || adapter.verified) &&
    await sourceTokensActive(fx, opts, adminToken, creds);
  if (!reusable) {
    if (adapter.verified || adapter.pid !== null) {
      throw new Error("Stop the active L2 before issuing credentials for a new L3 source.");
    }
    await upsertSource(fx, l3Url, adminToken, opts);
  }
  const mint = (role: "control" | "ingest", scopes: readonly string[]) =>
    mintSourceToken(fx, l3Url, adminToken, sourceId, role, scopes);
  const ingestToken = reusable ? creds.ingest_token : await mint("ingest", ["traces:push"]);
  const controlToken = reusable ? creds.control_token : await mint("control",
    fx.env.RSI_LOCAL_PROJECT_ID ? ["control:read", "project:preview", "targets:write"] : CONTROL_SCOPES);

  if (!reusable || !matchesSavedBinding(creds, opts)) {
    await saveLocalCredentials(l2StateDir, {
      version: 1,
      source_id: sourceId,
      l2_url: opts.l2Url,
      l3_url: l3Url,
      l3_dir: path.resolve(opts.l3DataDir),
      codex_home: opts.codexHome,
      project_id: opts.projectId,
      agent_id: opts.agentId,
      driver: opts.driver,
      ingest_token: ingestToken,
      control_token: controlToken,
      updated_at: fx.now().toISOString(),
    }, fx);
  }
  await upsertSource(fx, l3Url, adminToken, { ...opts, controlToken });
  return { ingestToken, controlToken };
}

function normalizeIdentityPath(targetPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(targetPath);
  const canonical = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
  return platform === "win32" ? canonical.toLowerCase() : canonical;
}

function readExistingBindingsFile(text: string | null): ManagedAdapterBinding[] {
  if (!text || !text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as
      | { bindings?: unknown }
      | ManagedAdapterBinding[];
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.bindings)
        ? parsed.bindings
        : null;
    if (!list) throw new Error();
    const valid = list.filter(
      (item): item is ManagedAdapterBinding =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as ManagedAdapterBinding).source_id === "string" &&
        typeof (item as ManagedAdapterBinding).driver === "string" &&
        ((item as ManagedAdapterBinding).project_root === undefined ||
          typeof (item as ManagedAdapterBinding).project_root === "string") &&
        typeof (item as ManagedAdapterBinding).control_token === "string",
    );
    if (valid.length !== list.length) throw new Error();
    return valid;
  } catch {
    throw new Error("Invalid adapter-bindings.json.");
  }
}

function sameBindingTarget(a: ManagedAdapterBinding, b: Omit<ManagedAdapterBinding, "control_token" | "updated_at">): boolean {
  return (
    a.driver === b.driver &&
    (a.project_root ?? null) === (b.project_root ?? null) &&
    (a.worktree_id ?? null) === (b.worktree_id ?? null) &&
    a.project_id === b.project_id &&
    (a.agent_id ?? null) === (b.agent_id ?? null) &&
    a.config_identity === b.config_identity
  );
}

const GLOBAL_DRIVER_NAMES: readonly ("codex" | "claude_code")[] = ["codex", "claude_code"] as const;

async function registerGlobalBindings(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
  keyPaths: { trustedKeysPath?: string; trustedPublisherKeysPath?: string },
): Promise<{ registered: ManagedAdapterBinding[]; hasBindings: boolean }> {
  const codexHome = path.resolve(
    opts.codexHome || fx.env.RSI_ADAPTER_CODEX_HOME || fx.env.CODEX_HOME || path.join(fx.homedir(), ".codex"),
  );
  const claudeConfigDir = path.resolve(
    opts.claudeConfigDir ||
      fx.env.RSI_ADAPTER_CLAUDE_CONFIG_DIR ||
      fx.env.CLAUDE_CONFIG_DIR ||
      path.join(fx.homedir(), ".claude"),
  );

  if (fs.existsSync(opts.bindingsFile)) loadAdapterBindingsFile(opts.bindingsFile);
  const existingText = await fx.readTextFile(opts.bindingsFile);
  const existing = readExistingBindingsFile(existingText);
  const bySource = new Map<string, ManagedAdapterBinding>();
  for (const item of existing) {
    if (bySource.has(item.source_id)) throw new Error("Duplicate source in local registry.");
    bySource.set(item.source_id, item);
  }

  const availableDrivers = GLOBAL_DRIVER_NAMES.filter((driver) =>
    driver === "codex"
      ? opts.driver === "codex" || fx.isCodexAvailable()
      : opts.driver === "claude_code" || Boolean(fx.isClaudeAvailable?.()),
  );
  const availableSet = new Set<string>(availableDrivers);

  for (const [sourceId, item] of [...bySource.entries()]) {
    if (!item.project_root) {
      if (sourceId === opts.sourceId || !availableSet.has(item.driver)) {
        bySource.delete(sourceId);
      }
    }
  }

  const registered: ManagedAdapterBinding[] = [];
  for (const driver of availableDrivers) {
    const sourceId = `${driver}-local`;
    if (sourceId === opts.sourceId) continue;
    const stateDir = path.join(fx.homedir(), ".penguin", "rsi-adapter", sourceId);
    const configIdentity =
      driver === "codex"
        ? normalizeIdentityPath(codexHome, fx.platform)
        : normalizeIdentityPath(claudeConfigDir, fx.platform);
    const candidateBase: Omit<ManagedAdapterBinding, "control_token" | "updated_at"> = {
      source_id: sourceId,
      driver,
      project_id: opts.projectId,
      agent_id: opts.agentId,
      config_identity: configIdentity,
      state_dir: stateDir,
      ...(driver === "codex" ? { codex_home: codexHome } : {}),
      ...(driver === "claude_code" ? { claude_config_dir: claudeConfigDir } : {}),
      control_scopes: [...CONTROL_SCOPES],
      connection_modes: ["pull"],
      ...(keyPaths.trustedKeysPath ? { trusted_proof_keys_file: keyPaths.trustedKeysPath } : {}),
      ...(keyPaths.trustedPublisherKeysPath
        ? { trusted_publisher_keys_file: keyPaths.trustedPublisherKeysPath }
        : {}),
    };

    const prev = bySource.get(sourceId);
    const savedCreds = await readLocalCredentials(stateDir, sourceId, fx);
    const candidateToken =
      (prev && sameBindingTarget(prev, candidateBase) ? prev.control_token : undefined) ||
      savedCreds?.control_token;
    const tokenReusable =
      Boolean(candidateToken) &&
      (await sourceControlTokenActive(fx, opts.l3Url, adminToken, sourceId, candidateToken!));

    if (!tokenReusable) {
      await upsertSource(fx, opts.l3Url, adminToken, {
        sourceId,
        projectId: opts.projectId,
        agentId: opts.agentId,
        driver,
        l2Url: opts.l2Url,
        accessLevel: "white_box",
        connectionModes: ["pull"],
        capabilities: staticCapabilities(driver),
      });
    }
    const controlToken = tokenReusable
      ? candidateToken!
      : await mintSourceToken(fx, opts.l3Url, adminToken, sourceId, "control", CONTROL_SCOPES);
    await upsertSource(fx, opts.l3Url, adminToken, {
      sourceId,
      projectId: opts.projectId,
      agentId: opts.agentId,
      driver,
      l2Url: opts.l2Url,
      accessLevel: "white_box",
      connectionModes: ["pull"],
      capabilities: staticCapabilities(driver),
      controlToken,
    });

    const record: ManagedAdapterBinding = {
      ...candidateBase,
      control_token: controlToken,
      updated_at: fx.now().toISOString(),
    };
    bySource.set(sourceId, record);
    registered.push(record);
  }

  if (bySource.size > 0 || existingText !== null) {
    await fx.mkdir(path.dirname(opts.bindingsFile));
    await fx.writeFileAtomic(
      opts.bindingsFile,
      `${JSON.stringify({ version: 1, bindings: [...bySource.values()] }, null, 2)}\n`,
    );
  }
  return { registered, hasBindings: bySource.size > 0 };
}

async function registerCwdProjectBindings(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
  keyPaths: { trustedKeysPath?: string; trustedPublisherKeysPath?: string },
): Promise<ManagedAdapterBinding[]> {
  if (!opts.cwd) return [];
  const located = locateProject(opts.cwd);
  const codexHome = path.resolve(
    opts.codexHome || fx.env.RSI_ADAPTER_CODEX_HOME || fx.env.CODEX_HOME || path.join(fx.homedir(), ".codex"),
  );
  const claudeConfigDir = path.resolve(
    opts.claudeConfigDir ||
      fx.env.RSI_ADAPTER_CLAUDE_CONFIG_DIR ||
      fx.env.CLAUDE_CONFIG_DIR ||
      path.join(fx.homedir(), ".claude"),
  );
  const opencodeDataDir = path.resolve(
    opts.opencodeDataDir ||
      fx.env.RSI_ADAPTER_OPENCODE_DATA_DIR ||
      fx.env.OPENCODE_DATA_DIR ||
      path.join(fx.homedir(), ".local", "share", "opencode"),
  );
  const opencodeConfigDir = path.resolve(
    opts.opencodeConfigDir ||
      fx.env.RSI_ADAPTER_OPENCODE_CONFIG_DIR ||
      fx.env.OPENCODE_CONFIG_DIR ||
      path.join(fx.homedir(), ".config", "opencode"),
  );
  const opencodeDbPath = path.resolve(
    opts.opencodeDbPath ||
      fx.env.RSI_ADAPTER_OPENCODE_DB ||
      fx.env.OPENCODE_DB ||
      path.join(opencodeDataDir, "opencode.db"),
  );

  if (fs.existsSync(opts.bindingsFile)) loadAdapterBindingsFile(opts.bindingsFile);
  const existingText = await fx.readTextFile(opts.bindingsFile);
  const existing = readExistingBindingsFile(existingText);
  const bySource = new Map<string, ManagedAdapterBinding>();
  for (const item of existing) {
    if (bySource.has(item.source_id)) throw new Error("Duplicate source in local registry.");
    bySource.set(item.source_id, item);
  }

  const registered: ManagedAdapterBinding[] = [];
  for (const driver of PROJECT_DRIVER_NAMES) {
    const configIdentity =
      driver === "codex"
        ? normalizeIdentityPath(codexHome, fx.platform)
        : driver === "claude_code"
          ? normalizeIdentityPath(claudeConfigDir, fx.platform)
          : JSON.stringify([
              normalizeIdentityPath(opencodeDataDir, fx.platform),
              normalizeIdentityPath(opencodeConfigDir, fx.platform),
              normalizeIdentityPath(opencodeDbPath, fx.platform),
            ]);
    const sourceId = projectBindingSourceId({
      driver,
      projectRoot: located.root,
      worktreeId: located.worktreeId,
      configIdentity,
      projectId: opts.projectId,
    });
    const candidateBase: Omit<ManagedAdapterBinding, "control_token" | "updated_at"> = {
      source_id: sourceId,
      driver,
      project_id: opts.projectId,
      agent_id: opts.agentId,
      project_root: located.root,
      worktree: located.root,
      worktree_id: located.worktreeId,
      config_identity: configIdentity,
      ...(driver === "codex" ? { codex_home: codexHome } : {}),
      ...(driver === "claude_code" ? { claude_config_dir: claudeConfigDir } : {}),
      ...(driver === "opencode"
        ? {
            opencode_data_dir: opencodeDataDir,
            opencode_config_dir: opencodeConfigDir,
            opencode_db_path: opencodeDbPath,
          }
        : {}),
      control_scopes: [...PROJECT_BINDING_CONTROL_SCOPES],
      connection_modes: ["pull"],
      ...(keyPaths.trustedKeysPath ? { trusted_proof_keys_file: keyPaths.trustedKeysPath } : {}),
      ...(keyPaths.trustedPublisherKeysPath
        ? { trusted_publisher_keys_file: keyPaths.trustedPublisherKeysPath }
        : {}),
    };

    const prev = bySource.get(sourceId);
    if (prev && !sameBindingTarget(prev, candidateBase)) {
      throw new Error(`Source binding collision for ${sourceId}.`);
    }

    const tokenReusable =
      prev !== undefined &&
      Boolean(prev.control_token) &&
      (await sourceControlTokenActive(fx, opts.l3Url, adminToken, sourceId, prev.control_token));

    if (!tokenReusable) {
      await upsertSource(fx, opts.l3Url, adminToken, {
        sourceId,
        projectId: opts.projectId,
        agentId: opts.agentId,
        driver,
        l2Url: opts.l2Url,
        accessLevel: "white_box",
        connectionModes: ["pull"],
        capabilities: staticCapabilities(driver),
      });
    }
    const controlToken = tokenReusable
      ? prev!.control_token
      : await mintSourceToken(
          fx,
          opts.l3Url,
          adminToken,
          sourceId,
          "control",
          PROJECT_BINDING_CONTROL_SCOPES,
        );
    await upsertSource(fx, opts.l3Url, adminToken, {
      sourceId,
      projectId: opts.projectId,
      agentId: opts.agentId,
      driver,
      l2Url: opts.l2Url,
      accessLevel: "white_box",
      connectionModes: ["pull"],
      capabilities: staticCapabilities(driver),
      controlToken,
    });

    const record: ManagedAdapterBinding = {
      ...candidateBase,
      control_token: controlToken,
      updated_at: fx.now().toISOString(),
    };
    bySource.set(sourceId, record);
    registered.push(record);
  }

  await fx.mkdir(path.dirname(opts.bindingsFile));
  await fx.writeFileAtomic(
    opts.bindingsFile,
    `${JSON.stringify({ version: 1, bindings: [...bySource.values()] }, null, 2)}\n`,
  );
  return registered;
}

async function verifyConsoleSession(
  fx: RsiStackEffects,
  opts: StackOptions,
  consoleToken: string,
) {
  try {
    const res = await authenticatedFetch(fx, `${opts.l3Url}/console/v1/session`, consoleToken, {
      signal: AbortSignal.timeout(3_000),
    });
    const body = res.ok ? (await res.json()) as Record<string, unknown> : null;
    if (
      body?.project_id === opts.projectId && body.agent_id === opts.agentId &&
      Array.isArray(body.scopes) && body.scopes.includes("experiment:read")
    ) {
      const scopes = body.scopes.filter((s): s is string => typeof s === "string");
      const features = body.features as
        | { experiment_stages?: { diagnose_eval?: boolean } }
        | undefined;
      return {
        consoleToken,
        scopes,
        proofKeys: Array.isArray(body.proof_keys) ? body.proof_keys : [],
        publisherKeys: Array.isArray(body.publisher_keys) ? body.publisher_keys : [],
        stagesDisabled: features?.experiment_stages?.diagnose_eval === false,
      };
    }
  } catch {
    // Never include credentials or untrusted response text in CLI errors.
  }
  throw new Error("Unable to verify the Console handoff. Check the project, agent and experiment:read scope.");
}

async function existingConsoleSession(fx: RsiStackEffects, opts: StackOptions, text: string | null) {
  if (text === null) return null;
  let handoff: LocalRsiHandoff;
  try {
    handoff = JSON.parse(text) as LocalRsiHandoff;
  } catch {
    throw new Error("Invalid Console handoff JSON.");
  }
  const sameOrSwitchedManagedDriver =
    (handoff.source_id === opts.sourceId && handoff.driver === opts.driver) ||
    (opts.managed &&
      typeof handoff.driver === "string" &&
      isImplementedDriverName(handoff.driver) &&
      handoff.source_id === `${handoff.driver}-local` &&
      opts.sourceId === `${opts.driver}-local`);
  // Only a missing file allows minting a new default token. Never replace a scoped
  // credential when changing ports, sources or projects.
  if (
    handoff?.version !== 1 || typeof handoff.console_token !== "string" || !handoff.console_token.trim() ||
    handoff.l3_url !== opts.l3Url || handoff.project_id !== opts.projectId ||
    handoff.agent_id !== opts.agentId || !sameOrSwitchedManagedDriver
  ) {
    throw new Error("Console handoff mismatch. Check the stack settings or use a separate --handoff-file.");
  }
  return verifyConsoleSession(fx, opts, handoff.console_token);
}

async function mintConsoleSession(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
) {
  const scopes = fx.env.RSI_LOCAL_PROJECT_ID
    ? ["experiment:read", "project:preview", "project:run", "project:publish"]
    : opts.cwd
      ? [...CONSOLE_SCOPES, "project:preview", "project:run"]
      : [...CONSOLE_SCOPES];
  const res = await authenticatedFetch(fx, `${opts.l3Url}/admin/v1/console-tokens`, adminToken, {
    method: "POST",
    body: JSON.stringify({
      project_id: opts.projectId,
      agent_id: opts.agentId,
      name: "penguin-cli-local",
      scopes,
    }),
  });
  return verifyConsoleSession(fx, opts, await issuedToken(res, "console"));
}

const SUPPORTED_EXPERIMENT_CLIENT_TYPES = new Set([
  "openai-chat",
  "openai-chat-vllm-adapter",
  "zai-official",
  "moonshot-official",
  "mmsp",
]);

function parseTomlStringField(block: string, key: string): string | undefined {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m");
  return re.exec(block)?.[1]?.trim() || undefined;
}

export function parsePenguinProjectExperimentModel(
  tomlText: string,
): { url: string; model: string; apiKey: string } | null {
  const defaultBlock = /^\s*default_model\s*=\s*\{([^}]+)\}/m.exec(tomlText)?.[1] ?? "";
  const defaultProvider = /provider\s*=\s*"([^"]+)"/.exec(defaultBlock)?.[1]?.trim();
  const defaultModelId = /model_id\s*=\s*"([^"]+)"/.exec(defaultBlock)?.[1]?.trim();

  const providers = new Map<string, { baseUrl: string; apiKey: string; clientType: string }>();
  const sections = tomlText.split(/^\s*(?=\[)/m);
  for (const section of sections) {
    const header = /^\s*\[providers\.([^\].\s]+)\]\s*$/m.exec(section);
    if (!header?.[1]) continue;
    const baseUrl = parseTomlStringField(section, "base_url");
    const apiKey = parseTomlStringField(section, "api_key");
    const clientType = parseTomlStringField(section, "client_type") ?? "openai-chat";
    if (baseUrl && apiKey && SUPPORTED_EXPERIMENT_CLIENT_TYPES.has(clientType)) {
      providers.set(header[1].trim(), { baseUrl, apiKey, clientType });
    }
  }
  if (providers.size === 0) return null;

  const normalizeProviderModel = (
    p: { baseUrl: string; apiKey: string; clientType: string },
    modelId: string,
  ): { url: string; model: string; apiKey: string } => {
    if (p.clientType === "mmsp" && p.baseUrl.includes("go.penguin.ooo")) {
      return {
        url: "https://go.penguin.ooo/api/openai",
        model: "deepseek-flash",
        apiKey: p.apiKey,
      };
    }
    return {
      url: p.clientType === "mmsp" ? `${p.baseUrl.replace(/\/+$/, "")}/stream` : p.baseUrl,
      model: modelId,
      apiKey: p.apiKey,
    };
  };

  if (defaultProvider && defaultModelId) {
    const p = providers.get(defaultProvider);
    if (p) return normalizeProviderModel(p, defaultModelId);
  }

  for (const section of sections) {
    if (!/^\s*\[\[models\]\]\s*$/m.test(section)) continue;
    const prov = parseTomlStringField(section, "provider");
    const modelId = parseTomlStringField(section, "model_id");
    const modelClientType = parseTomlStringField(section, "client_type");
    if (!prov || !modelId) continue;
    const p = providers.get(prov);
    if (!p) continue;
    const effectiveType = modelClientType ?? p.clientType;
    if (!SUPPORTED_EXPERIMENT_CLIENT_TYPES.has(effectiveType)) continue;
    const baseUrl = parseTomlStringField(section, "base_url") ?? p.baseUrl;
    return normalizeProviderModel({ baseUrl, apiKey: p.apiKey, clientType: effectiveType }, modelId);
  }
  return null;
}

async function resolveProjectExperimentModel(
  projectId: string,
  fx: RsiStackEffects,
): Promise<{ url: string; model: string; apiKey: string } | null> {
  const candidates = [
    fx.env.PENGUIN_HOME?.trim()
      ? path.join(fx.env.PENGUIN_HOME.trim(), "projects", projectId, ".project_config.toml")
      : null,
    path.join(fx.homedir(), ".penguin", "data", "projects", projectId, ".project_config.toml"),
    path.join(fx.homedir(), ".penguin", "dev-data", "projects", projectId, ".project_config.toml"),
  ].filter((c): c is string => Boolean(c));
  for (const filePath of candidates) {
    const text = await fx.readTextFile(filePath).catch(() => null);
    if (!text) continue;
    const parsed = parsePenguinProjectExperimentModel(text);
    if (parsed) return parsed;
  }
  return null;
}

async function prepareHandoff(
  fx: RsiStackEffects,
  opts: StackOptions,
  session: Awaited<ReturnType<typeof verifyConsoleSession>>,
) {
  const { consoleToken, proofKeys, publisherKeys } = session;
  let trustedKeysPath: string | undefined;
  let trustedPublisherKeysPath: string | undefined;
  if (proofKeys.length > 0) {
    trustedKeysPath = path.join(opts.l2StateDir, "trusted-proof-keys.json");
    await fx.mkdir(opts.l2StateDir);
    await fx.writeFileAtomic(trustedKeysPath, `${JSON.stringify({ keys: proofKeys })}\n`);
  }
  if (publisherKeys.length > 0) {
    trustedPublisherKeysPath = path.join(opts.l2StateDir, "trusted-publisher-keys.json");
    await fx.mkdir(opts.l2StateDir);
    await fx.writeFileAtomic(
      trustedPublisherKeysPath,
      `${JSON.stringify({ keys: publisherKeys })}\n`,
    );
  }

  const handoff: LocalRsiHandoff = {
    version: 1,
    l3_url: opts.l3Url,
    console_token: consoleToken,
    project_id: opts.projectId,
    agent_id: opts.agentId,
    source_id: opts.sourceId,
    driver: opts.driver,
    updated_at: fx.now().toISOString(),
  };
  return { trustedKeysPath, trustedPublisherKeysPath, handoff };
}

async function fetchActiveSkills(
  fx: RsiStackEffects,
  l3Url: string,
  consoleToken: string,
  sourceId: string,
  listSkills: boolean,
): Promise<number | undefined> {
  try {
    const res = await authenticatedFetch(
      fx,
      `${l3Url}/console/v1/sources/${encodeURIComponent(sourceId)}/health`,
      consoleToken,
    );
    if (!res.ok) return undefined;
    const body = (await res.json()) as { active_skills?: unknown[] };
    if (Array.isArray(body.active_skills)) return body.active_skills.length;
    if (!listSkills) return undefined;
    const list = await authenticatedFetch(fx,
      `${l3Url}/console/v1/sources/${encodeURIComponent(sourceId)}/targets/preview`, consoleToken,
      { method: "POST", body: JSON.stringify({ kind: "skill", scope: "default", include_sections: false }) });
    if (!list.ok) return undefined;
    const { targets } = await list.json() as { targets?: unknown[] };
    return Array.isArray(targets) ? targets.length : undefined;
  } catch {
    return undefined;
  }
}

function resolveDriverPreference(
  preference: DriverPreference | undefined,
  fx: RsiStackEffects,
): ResolvedDriver {
  const pref = preference ?? "auto";
  if (pref === "auto") return resolveAutoDriver(fx.isCodexAvailable(), Boolean(fx.isClaudeAvailable?.()));
  return assertImplementedDriver(pref);
}

function withBinaryOverrides(fx: RsiStackEffects, options: RsiUpOptions): RsiStackEffects {
  const { serverBin, adapterBin } = options;
  if (serverBin === undefined && adapterBin === undefined) return fx;
  return {
    ...fx,
    resolveBinary: (kind) =>
      resolveRsiBinary(kind, kind === "server" ? serverBin : adapterBin),
  };
}

function resolveUpOptions(
  options: RsiUpOptions,
  fx: RsiStackEffects,
) {
  const driver = resolveDriverPreference(options.driver, fx);
  const projectId = options.projectId ?? "default_project";
  const sourceId = options.sourceId ?? `${driver}-local`;
  const l3Port = options.l3Port ?? 7373;
  const l2Port = options.l2Port ?? 7374;
  const l3DataDir = options.l3DataDir ?? defaultL3DataDir(fx);
  const l2StateDir =
    options.l2StateDir ?? path.join(fx.homedir(), ".penguin", "rsi-adapter", sourceId);
  const managed = !fx.env.RSI_LOCAL_PROJECT_ID && Boolean(options.managed || options.cwd || options.bindingsFile);
  const installHooks = options.installHooks ?? (!managed && driverSupportsHooks(driver));
  const agentId = options.agentId ?? null;
  const handoffFile = resolveHandoffFile(l3DataDir, options.handoffFile, fx.env);
  const cwd = options.cwd?.trim() ? path.resolve(options.cwd.trim()) : undefined;
  const bindingsFile =
    options.bindingsFile?.trim() || path.join(l3DataDir, "adapter-bindings.json");
  return {
    managed,
    driverPreference: options.driver,
    driver,
    projectId,
    sourceId,
    cwd,
    bindingsFile,
    explicitBindingsFile: Boolean(options.bindingsFile?.trim() || cwd),
    l3Port,
    l2Port,
    l3Url: loopbackUrl(l3Port),
    l2Url: loopbackUrl(l2Port),
    l3DataDir,
    l2StateDir,
    installHooks,
    agentId,
    codexHome: driverUsesCodexHome(driver) ? path.resolve(
      options.codexHome || fx.env.RSI_ADAPTER_CODEX_HOME || fx.env.CODEX_HOME || path.join(fx.homedir(), ".codex"),
    ) : undefined,
    claudeConfigDir: options.claudeConfigDir,
    opencodeDataDir: options.opencodeDataDir,
    opencodeConfigDir: options.opencodeConfigDir,
    opencodeDbPath: options.opencodeDbPath,
    handoffFile,
    watchParentPid: managed ? undefined : options.watchParentPid,
  };
}

type StackOptions = ReturnType<typeof resolveUpOptions>;

function matchesSavedBinding(creds: LocalL2Credentials, opts: StackOptions): boolean {
  return creds.source_id === opts.sourceId &&
    creds.project_id === opts.projectId &&
    creds.agent_id === opts.agentId &&
    creds.driver === opts.driver &&
    creds.l2_url === opts.l2Url &&
    creds.l3_url === opts.l3Url &&
    (creds.l3_dir === undefined || creds.l3_dir === path.resolve(opts.l3DataDir)) &&
    (creds.codex_home === undefined || creds.codex_home === opts.codexHome);
}

async function inspectAdapter(fx: RsiStackEffects, opts: StackOptions) {
  const [serverText, adapterText, creds, { state: health, version }] = await Promise.all([
    fx.readTextFile(path.join(opts.l3DataDir, "server.lock")),
    fx.readTextFile(path.join(opts.l2StateDir, "adapter.lock")),
    readLocalCredentials(opts.l2StateDir, opts.sourceId, fx),
    readServiceHealth(`${opts.l2Url}/healthz`, { service: "rsi-adapter", harnessType: opts.driver }, fx),
  ]);
  const server = parseServerLock(serverText ?? "");
  const pid = readAdapterLockPid(adapterText ?? "");
  const liveLock = pid !== null && fx.isPidAlive(pid);
  const saved = creds !== null && matchesSavedBinding(creds, opts);
  // Legacy credentials cannot establish ownership on an idle or incorrect port.
  const serverConflict = server !== null && fx.isPidAlive(server.pid) && server.port !== opts.l3Port;
  const wrongParent = !!fx.env.RSI_LOCAL_PROJECT_ID && (health === "healthy" || liveLock) &&
    (!liveLock || !server || !fx.isPidAlive(server.pid) || parseAdapterLock(adapterText ?? "")?.parentPid !== server.pid);
  const conflict = serverConflict || wrongParent ||
    (liveLock && !saved && health !== "healthy") ||
    ((liveLock || health === "healthy") && !saved && creds?.l2_url !== undefined);
  const verified = !conflict && health === "healthy" && !!creds?.control_token &&
    await fetchAdapterInfo(fx, opts, creds.control_token) !== null;
  return {
    server, serverConflict, pid: liveLock ? pid : null, creds, verified,
    version: verified ? version : undefined,
    conflict: conflict || (health !== "down" && !verified),
  };
}

/** The SQLite lock is released by the OS even if a launcher crashes during startup. */
export async function locked<T>(dir: string, fx: RsiStackEffects, work: () => Promise<T>) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path.join(dir, "launcher.db"));
  try {
    const deadline = Date.now() + 40_000;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() > deadline) throw error;
        await fx.sleep(80);
      }
    }
    return await work();
  } finally {
    db.close();
  }
}

export async function rsiUp(
  options: RsiUpOptions = {},
  fx: RsiStackEffects = realEffects,
): Promise<RsiUpResult> {
  const effects = withBinaryOverrides(fx, options);
  const resolved = resolveUpOptions(options, effects);
  if (!resolved.managed) return startStack(options, effects, resolved);
  await effects.mkdir(resolved.l3DataDir);
  return locked(resolved.l3DataDir, effects, () => startStack(options, effects, resolved));
}

async function startStack(options: RsiUpOptions, effects: RsiStackEffects, resolved: StackOptions): Promise<RsiUpResult> {
  const { l3Url, l2Url } = resolved;
  const base: Omit<RsiUpResult, "ok" | "l3" | "l2"> = {
    l3_url: l3Url,
    l2_url: l2Url,
    project_id: resolved.projectId,
    source_id: resolved.sourceId,
    agent_id: resolved.agentId,
    driver: resolved.driver,
    handoff_file: resolved.handoffFile,
  };

  // Reject a conflicting listener before registering a source or replacing credentials.
  if (!options.panelOnly && resolved.managed && resolved.codexHome) {
    const primary = await readLocalCredentials(resolved.l2StateDir, resolved.sourceId, effects);
    if (primary?.codex_home && resolved.cwd) {
      resolved = { ...resolved, codexHome: primary.codex_home };
    }
  }
  const adapter = options.panelOnly ? undefined : await inspectAdapter(effects, resolved);
  if (adapter?.conflict) {
    return {
      ...base,
      ok: false,
      l3: { status: "not_started", healthy: false },
      l2: { status: "not_started", healthy: false },
      detail: "Stack identity could not be verified. Check ports, source, project, agent, driver and credentials.",
    };
  }

  const env = effects.env;
  let serverEnv: NodeJS.ProcessEnv =
    env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" && !env.RSI_EXPERIMENT_CODEX_HOME
      ? { ...env, RSI_EXPERIMENT_CODEX_HOME: resolved.codexHome }
      : { ...env };
  if (serverEnv.RSI_ALLOW_HOST_CODEX_EVAL === undefined) {
    serverEnv.RSI_ALLOW_HOST_CODEX_EVAL = "true";
  }
  if (options.panelOnly && resolved.driver === "codex" && options.codexHome) {
    serverEnv.RSI_PANEL_CODEX = JSON.stringify({
      cli: fileURLToPath(new URL("./bin.js", import.meta.url)),
      source_id: resolved.sourceId, project_id: resolved.projectId, agent_id: resolved.agentId,
      codex_home: resolved.codexHome, l2Port: resolved.l2Port, l3Port: resolved.l3Port,
      l3DataDir: resolved.l3DataDir, l2StateDir: resolved.l2StateDir, handoff: resolved.handoffFile,
    });
  }
  if (resolved.managed) {
    serverEnv.RSI_MANAGED_STACK = "1";
  }
  if (
    !options.panelOnly && !serverEnv.RSI_EXPERIMENT_ENV_FILE &&
    !serverEnv.RSI_EXPERIMENT_MODEL &&
    !serverEnv.RSI_EXPERIMENT_MODEL_URL &&
    !serverEnv.RSI_EXPERIMENT_DRIVERS_MODULE &&
    serverEnv.RSI_EXPERIMENT_MODEL_DRIVER !== "codex-cli"
  ) {
    const autoModel = await resolveProjectExperimentModel(resolved.projectId, effects);
    if (autoModel) {
      serverEnv = {
        ...serverEnv,
        RSI_EXPERIMENT_MODEL_URL: autoModel.url,
        RSI_EXPERIMENT_MODEL: autoModel.model,
        RSI_EXPERIMENT_MODEL_API_KEY: autoModel.apiKey,
      };
    }
  }
  const serverEffects = { ...effects, env: serverEnv };
  let l3 = await ensureL3Running(
    l3Url,
    resolved.l3Port,
    resolved.l3DataDir,
    serverEffects,
    resolved.watchParentPid,
    effects.env,
  );
  if (!l3.ok) {
    return {
      ...base,
      ok: false,
      l3: { status: l3.status, healthy: false },
      l2: { status: "not_started", healthy: false },
      detail: l3.detail,
    };
  }

  const serverLock = parseServerLock(
    (await effects.readTextFile(path.join(resolved.l3DataDir, "server.lock"))) ?? "",
  );
  if (effects.env.RSI_LOCAL_PROJECT_ID || resolved.managed) {
    if (!serverLock || serverLock.host !== "127.0.0.1" || !serverLock.startedAt || serverLock.port !== resolved.l3Port || !effects.isPidAlive(serverLock.pid)) {
      throw new Error("Local project server ownership could not be established.");
    }
    // L2 follows the server instance, never the desktop or CLI process.
    resolved.watchParentPid = serverLock.pid;
  } else if (
    resolved.watchParentPid === undefined &&
    serverLock &&
    serverLock.port === resolved.l3Port &&
    effects.isPidAlive(serverLock.pid)
  ) {
    resolved.watchParentPid = serverLock.pid;
  }

  let adminToken =
    effects.env.RSI_ADMIN_TOKEN?.trim() ||
    (await effects.readTextFile(path.join(resolved.l3DataDir, "admin-token")))?.trim() ||
    "";
  if (adminToken === "") {
    return {
      ...base,
      ok: false,
      l3: { status: l3.status, healthy: true },
      l2: { status: "not_started", healthy: false },
      detail: "admin token file is missing or empty",
    };
  }

  let tokens, prepared, globalBindings: ManagedAdapterBinding[] = [], cwdBindings: ManagedAdapterBinding[] = [];
  let hasBindingsFile = resolved.explicitBindingsFile;
  try {
    if (resolved.managed) {
      const nonce = randomBytes(16).toString("hex");
      const response = await effects.fetch(`${l3Url}/healthz`, {
        headers: { "x-uep-nonce": nonce }, redirect: "error", signal: AbortSignal.timeout(3000),
      });
      const health = await response.json() as { ok?: boolean; service?: string; workbench_instance?: string; project_instance?: string };
      if (l3.status === "already_running" && response.ok && health.ok === true && health.service === "rsi-server" &&
          health.workbench_instance === undefined && health.project_instance === undefined) {
        return {
          ...base, ok: false, code: "managed_server_required",
          l3: { status: l3.status, healthy: true }, l2: { status: "not_started", healthy: false },
          detail: "The running server does not advertise a managed workbench. Check how the local stack was started.",
        };
      }
      if (!response.ok || health.workbench_instance !== projectServiceProof(adminToken, "rsi-server", nonce)) {
        throw new Error("Cannot verify the managed server. Check the local stack before retrying.");
      }
    }
    const handoffText = await effects.readTextFile(resolved.handoffFile);
    let existing = await existingConsoleSession(effects, resolved, handoffText);
    const needsProjectScopes =
      Boolean(resolved.cwd) &&
      existing !== null &&
      (!existing.scopes.includes("project:preview") || !existing.scopes.includes("project:run"));
    if (needsProjectScopes && !CONSOLE_SCOPES.every(scope => existing!.scopes.includes(scope))) {
      throw new Error("Cannot upgrade a restricted Console connection. Select an authorized local workbench.");
    }
    if (!adapter) {
      const panel = existing ?? await mintConsoleSession(effects, resolved, adminToken);
      const handoff: LocalRsiHandoff = {
        version: 1, l3_url: l3Url, console_token: panel.consoleToken, project_id: resolved.projectId,
        agent_id: resolved.agentId, source_id: resolved.sourceId, driver: resolved.driver, updated_at: effects.now().toISOString(),
      };
      await effects.mkdir(path.dirname(resolved.handoffFile));
      await effects.writeFileAtomic(resolved.handoffFile, JSON.stringify(handoff) + "\n");
      return { ...base, ok: true, l3: { status: l3.status, healthy: true }, l2: { status: "not_started", healthy: false } };
    }
    tokens = await ensureSourceTokens(effects, resolved, adminToken, adapter);
    let session =
      existing !== null && !needsProjectScopes
        ? existing
        : await mintConsoleSession(effects, resolved, adminToken);
    if (
      !resolved.managed && l3.status === "already_running" &&
      session.stagesDisabled &&
      Boolean(serverEnv.RSI_EXPERIMENT_MODEL)
    ) {
      const stopped = await stopByLockPid(path.join(resolved.l3DataDir, "server.lock"), effects);
      if (stopped) {
        const restarted = await ensureL3Running(
          l3Url,
          resolved.l3Port,
          resolved.l3DataDir,
          serverEffects,
          options.watchParentPid,
          effects.env,
        );
        if (restarted.ok) {
          l3 = restarted;
          const newLock = parseServerLock(
            (await effects.readTextFile(path.join(resolved.l3DataDir, "server.lock"))) ?? "",
          );
          if (newLock && newLock.port === resolved.l3Port && effects.isPidAlive(newLock.pid)) {
            resolved.watchParentPid = newLock.pid;
          }
          adminToken =
            effects.env.RSI_ADMIN_TOKEN?.trim() ||
            (await effects.readTextFile(path.join(resolved.l3DataDir, "admin-token")))?.trim() ||
            adminToken;
          existing = await existingConsoleSession(effects, resolved, handoffText);
          tokens = await ensureSourceTokens(effects, resolved, adminToken, adapter);
          session = existing ?? await mintConsoleSession(effects, resolved, adminToken);
        }
      }
    }
    prepared = await prepareHandoff(effects, resolved, session);
    if (resolved.managed && !effects.env.RSI_LOCAL_PROJECT_ID && !effects.env.RSI_PANEL_CODEX && effects.env.RSI_CODEX_DEMO !== "1") {
      const globalResult = await registerGlobalBindings(
        effects,
        { ...resolved, codexHome: options.codexHome },
        adminToken,
        {
          trustedKeysPath: prepared.trustedKeysPath,
          trustedPublisherKeysPath: prepared.trustedPublisherKeysPath,
        },
      );
      globalBindings = globalResult.registered;
      if (globalResult.hasBindings) hasBindingsFile = true;
    }
    if (!effects.env.RSI_LOCAL_PROJECT_ID && resolved.cwd) {
      cwdBindings = await registerCwdProjectBindings(effects, { ...resolved, codexHome: options.codexHome }, adminToken, {
        trustedKeysPath: prepared.trustedKeysPath,
        trustedPublisherKeysPath: prepared.trustedPublisherKeysPath,
      });
      hasBindingsFile = true;
    } else if (resolved.managed && !hasBindingsFile) {
      hasBindingsFile = (await effects.readTextFile(resolved.bindingsFile)) !== null;
    }
  } catch (err) {
    return {
      ...base,
      ok: false,
      l3: { status: l3.status, healthy: true },
      l2: { status: "not_started", healthy: false },
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const { controlToken } = tokens;
  const { handoff, ...keyPaths } = prepared;
  const l2 = await ensureL2Running(
    {
      ...resolved,
      ...tokens,
      ...keyPaths,
      useBindingsFile: !effects.env.RSI_LOCAL_PROJECT_ID && hasBindingsFile,
    },
    effects,
  );
  if (!l2.ok) {
    return {
      ...base,
      ok: false,
      l3: { status: l3.status, healthy: true },
      l2: { status: l2.status, healthy: false },
      detail: l2.detail,
    };
  }

  // Sync the running adapter's exact runtime capabilities (e.g. Docker eval availability) into L3
  // so L3 ingest accepts the adapter's push connection summary without permission_denied.
  const adapterInfo = await fetchAdapterInfo(effects, resolved, controlToken);
  try {
    if (!adapterInfo) throw new Error("Unable to verify the running L2 binding.");
    await upsertSource(effects, l3Url, adminToken, { ...resolved, ...adapterInfo, controlToken });
    for (const binding of globalBindings) {
      const boundInfo = await fetchBoundAdapterInfo(effects, l2Url, binding);
      if (!boundInfo) continue;
      await upsertSource(effects, l3Url, adminToken, {
        sourceId: binding.source_id,
        projectId: binding.project_id,
        agentId: binding.agent_id,
        driver: binding.driver,
        l2Url,
        ...boundInfo,
        controlToken: binding.control_token,
      });
    }
    let verifiedBindings = 0;
    for (const binding of cwdBindings) {
      const boundInfo = await fetchBoundAdapterInfo(effects, l2Url, binding);
      if (!boundInfo) continue;
      verifiedBindings++;
      await upsertSource(effects, l3Url, adminToken, {
        sourceId: binding.source_id,
        projectId: binding.project_id,
        agentId: binding.agent_id,
        driver: binding.driver,
        l2Url,
        ...boundInfo,
        controlToken: binding.control_token,
      });
    }
    if (cwdBindings.length && !verifiedBindings) throw new Error("No project binding could be verified.");
    await effects.mkdir(path.dirname(resolved.handoffFile));
    await effects.writeFileAtomic(resolved.handoffFile, `${JSON.stringify(handoff)}\n`);
  } catch (err) {
    return {
      ...base,
      ok: false,
      l3: { status: l3.status, healthy: true },
      l2: { status: l2.status, healthy: adapterInfo !== null },
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  let hooks: RsiUpResult["hooks"];
  if (driverSupportsHooks(resolved.driver) && resolved.installHooks) {
    hooks = await installDefaultHooks(effects, l2Url, controlToken);
  } else if (driverSupportsHooks(resolved.driver) && !resolved.installHooks) {
    hooks = { status: "skipped", detail: "installHooks disabled" };
  }

  const activeSkills = effects.env.RSI_LOCAL_PROJECT_ID ? undefined :
    await fetchActiveSkills(effects, l3Url, handoff.console_token, resolved.sourceId, !resolved.managed && resolved.installHooks);

  return {
    ...base,
    ...(cwdBindings.length > 0 ? { bound_sources: cwdBindings.map((b) => b.source_id) } : {}),
    ok: true,
    l3: { status: l3.status, healthy: true },
    l2: { status: l2.status, healthy: true },
    ...(hooks ? { hooks } : {}),
    ...(activeSkills !== undefined ? { active_skills: activeSkills } : {}),
  };
}

export async function rsiStatus(
  options: RsiUpOptions = {},
  fx: RsiStackEffects = realEffects,
): Promise<RsiStatusResult> {
  const resolved = resolveUpOptions(options, fx);
  const { l3Url, l2Url } = resolved;
  const { verified: l2Healthy, server: l3Lock, serverConflict, pid: l2AlivePid, version: l2Version } = await inspectAdapter(fx, resolved);
  let expected: ExpectedServiceHealth | null = null;
  try {
    expected = expectedServer(fx.env);
  } catch {
    expected = null;
  }
  const l3Health = !serverConflict && (!fx.env.RSI_LOCAL_PROJECT_ID || (l3Lock !== null && fx.isPidAlive(l3Lock.pid))) && expected !== null
    ? await readServiceHealth(`${l3Url}/healthz`, expected, fx) : undefined;
  const l3Healthy = l3Health?.state === "healthy";

  const handoffText = await fx.readTextFile(resolved.handoffFile);
  const session = l3Healthy
    ? await existingConsoleSession(fx, resolved, handoffText).catch(() => null)
    : null;

  let activeSkills: number | undefined;
  let sessionCount: number | undefined;
  if (session !== null) {
    const { consoleToken } = session;
    // Source health makes L3 send its control token to the registered L2 endpoint.
    if (l2Healthy && !fx.env.RSI_LOCAL_PROJECT_ID) activeSkills = await fetchActiveSkills(fx, l3Url, consoleToken, resolved.sourceId, !resolved.managed && resolved.installHooks);
    try {
      const qs = new URLSearchParams({
        limit: "1",
        source_id: resolved.sourceId,
      });
      const res = await authenticatedFetch(fx, `${l3Url}/console/v1/sessions?${qs}`, consoleToken);
      if (res.ok) {
        const body = (await res.json()) as { total?: number };
        if (typeof body.total === "number") sessionCount = body.total;
      }
    } catch {
      // non-fatal
    }
  }

  const l3AlivePid = l3Lock !== null && fx.isPidAlive(l3Lock.pid) ? l3Lock.pid : null;

  return {
    l3: {
      healthy: l3Healthy,
      ...(l3Health?.version ? { version: l3Health.version } : {}),
      pid: l3AlivePid,
      port: l3AlivePid !== null ? l3Lock!.port : l3Healthy ? resolved.l3Port : null,
    },
    l2: {
      healthy: l2Healthy,
      ...(l2Version ? { version: l2Version } : {}),
      pid: l2AlivePid,
      port: l2Healthy ? resolved.l2Port : null,
    },
    handoff: { present: handoffText !== null, valid: session !== null },
    l3_url: l3Url,
    l2_url: l2Url,
    source_id: resolved.sourceId,
    project_id: resolved.projectId,
    agent_id: resolved.agentId,
    driver: resolved.driver,
    ...(activeSkills !== undefined ? { active_skills: activeSkills } : {}),
    ...(sessionCount !== undefined ? { session_count: sessionCount } : {}),
  };
}

async function stopByLockPid(lockPath: string, fx: RsiStackEffects): Promise<boolean> {
  const text = await fx.readTextFile(lockPath);
  if (text === null) return true;
  let pid: number | null = null;
  if (lockPath.endsWith("server.lock")) {
    const lock = parseServerLock(text);
    pid = lock?.pid ?? null;
  } else {
    pid = readAdapterLockPid(text);
  }
  if (pid === null || !fx.isPidAlive(pid)) return true;

  try {
    if (fx.platform === "win32") {
      fx.killPid(pid);
    } else {
      try {
        fx.killPid(-pid, "SIGTERM");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ESRCH" || code === "EPERM") {
          fx.killPid(pid, "SIGTERM");
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
    return false;
  }

  const deadline = fx.now().getTime() + STOP_TIMEOUT_MS;
  while (fx.now().getTime() < deadline) {
    if (!fx.isPidAlive(pid)) return true;
    await fx.sleep(250);
  }
  return !fx.isPidAlive(pid);
}

export async function rsiDown(
  options: RsiUpOptions = {},
  fx: RsiStackEffects = realEffects,
): Promise<RsiDownResult> {
  const resolved = resolveUpOptions(options, fx);
  const { l3Url, l2Url } = resolved;
  if ((await inspectAdapter(fx, resolved)).conflict) {
    return {
      ok: false, l2_stopped: false, l3_stopped: false,
      detail: "Cannot stop a stack with an unverified binding. Check ports and source settings.",
    };
  }
  let l2Stopped = await stopByLockPid(path.join(resolved.l2StateDir, "adapter.lock"), fx);
  let l3Stopped = await stopByLockPid(path.join(resolved.l3DataDir, "server.lock"), fx);

  if ((await probeServiceHealth(`${l3Url}/healthz`, { service: "rsi-server" }, fx)) === "healthy") {
    l3Stopped = false;
  }
  if (
    (await probeServiceHealth(
      `${l2Url}/healthz`,
      { service: "rsi-adapter", harnessType: resolved.driver },
      fx,
    )) === "healthy"
  ) {
    l2Stopped = false;
  }

  const ok = l2Stopped && l3Stopped;
  let detail: string | undefined;
  if (!ok) {
    const parts: string[] = [];
    if (!l3Stopped) {
      parts.push(`rsi-server still healthy on port ${resolved.l3Port}`);
    }
    if (!l2Stopped) {
      parts.push(`rsi-adapter still healthy on port ${resolved.l2Port}`);
    }
    if (parts.length === 0) {
      detail = "one or more processes did not stop within the timeout";
    } else {
      detail = parts.join("; ");
    }
  }
  return {
    ok,
    l2_stopped: l2Stopped,
    l3_stopped: l3Stopped,
    ...(detail === undefined ? {} : { detail }),
  };
}

export function writeOwnerOnlyAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeOwnerOnlyFile(tmp, content);
  fs.renameSync(tmp, filePath);
  restrictOwnerOnly(filePath);
}

function probeCodexAvailable(): boolean {
  try {
    execFileSync("codex", ["--version"], {
      timeout: 3000,
      windowsHide: true,
      shell: process.platform === "win32",
      stdio: "ignore",
    });
    return true;
  } catch {
    const customDir = process.env.RSI_ADAPTER_CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
    const codexDir = customDir || path.join(os.homedir(), ".codex");
    return fs.existsSync(path.join(codexDir, "skills"));
  }
}

function probeClaudeAvailable(): boolean {
  try {
    execFileSync("claude", ["--version"], {
      timeout: 3000,
      windowsHide: true,
      shell: process.platform === "win32",
      stdio: "ignore",
    });
    return true;
  } catch {
    const customDir = process.env.RSI_ADAPTER_CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
    const claudeDir = customDir || path.join(os.homedir(), ".claude");
    return fs.existsSync(path.join(claudeDir, "skills"));
  }
}

export const realEffects: RsiStackEffects = {
  fetch: globalThis.fetch.bind(globalThis),
  spawnDetached: ({ command, args, env, logFile, shell }) =>
    new Promise((resolve) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const fd = fs.openSync(logFile, "a");
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: { ok: true } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(result);
      };
      const child = spawn(command, args, {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", fd, fd],
        env: {
          ...env,
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
        ...(shell ? { shell: true } : {}),
      });
      child.once("error", (err) => finish({ ok: false, error: err.message }));
      child.once("spawn", () => finish({ ok: true }));
      child.on("error", () => {
        // Late errors after settlement must not crash the parent process.
      });
      child.unref();
      try {
        fs.closeSync(fd);
      } catch {
        // The child keeps the log fd open.
      }
      timer = setTimeout(() => finish({ ok: true }), 50);
      timer.unref();
    }),
  killPid: (pid, signal) => {
    if (signal === undefined) {
      process.kill(pid);
      return;
    }
    process.kill(pid, signal);
  },
  isPidAlive: (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
  resolveBinary: (kind) => resolveRsiBinary(kind),
  isCodexAvailable: probeCodexAvailable,
  isClaudeAvailable: probeClaudeAvailable,
  env: process.env,
  homedir: () => os.homedir(),
  platform: process.platform,
  readTextFile: async (filePath) => {
    try {
      return await fs.promises.readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  },
  writeFileAtomic: async (filePath, content) => {
    writeOwnerOnlyAtomic(filePath, content);
  },
  mkdir: async (dir) => {
    await fs.promises.mkdir(dir, { recursive: true });
  },
};
