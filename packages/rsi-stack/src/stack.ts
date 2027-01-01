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
import { restrictOwnerOnly, writeOwnerOnlyFile } from "@prismshadow/rsi-server";
import {
  assertImplementedDriver,
  driverSettingOptions,
  driverSupportsHooks,
  driverUsesCodexHome,
  isHarnessDriverName,
  isImplementedDriverName,
  resolveAutoDriver,
  resolveOpenCodeLocations,
  staticCapabilities,
  type HarnessDriverName,
  type ImplementedDriverName,
} from "@prismshadow/rsi-adapter";

export type DriverPreference = "auto" | HarnessDriverName;
export type ResolvedDriver = ImplementedDriverName;
export type ProjectDriverName = "codex" | "claude_code" | "opencode" | "pi";

export const PROJECT_DRIVER_NAMES: readonly ProjectDriverName[] = [
  "codex",
  "claude_code",
  "opencode",
  "pi",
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
  driver: ResolvedDriver;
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
  pi_agent_dir?: string;
  penguin_data_dir?: string;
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
  claude_config_dir?: string;
  pi_agent_dir?: string;
  bindings_file?: string;
  config_identity?: string;
  worktree_id?: string;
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
  /** Only for an explicit, non-browser command targeting one worktree. */
  projectDriver?: ProjectDriverName;
  /** Revision shown to the caller before connecting a managed stack. */
  confirmedDiscovery?: string;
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
  piAgentDir?: string;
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
  isOpenCodeAvailable?: () => boolean;
  isPiAvailable?: () => boolean;
  isPenguinAvailable?: () => boolean;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  platform: NodeJS.Platform;
  readTextFile: (filePath: string) => Promise<string | null>;
  writeFileAtomic: (filePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}

export interface LocalDiscovery {
  revision: string;
  sources: Array<{
    source_id: string;
    driver: ResolvedDriver;
    name: string;
    scope: "global" | "project";
    workspace?: string;
  }>;
}

export interface RsiUpResult {
  ok: boolean;
  code?: "managed_server_required" | "discovery_changed" | "no_sources";
  discovery?: LocalDiscovery;
  connected_sources?: string[];
  unavailable_sources?: string[];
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
const PROJECT_SCOPES = ["project:preview", "project:run", "project:publish"] as const;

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

/** The npm package and the self-contained Workbench bundle use different bin names. */
function panelCliPath({ serverBin, adapterBin }: RsiUpOptions): string {
  if (serverBin && adapterBin && path.isAbsolute(serverBin) && path.isAbsolute(adapterBin)) {
    const dir = path.dirname(serverBin);
    if (path.basename(serverBin) === "rsi-server-bin.js" && adapterBin === path.join(dir, "rsi-adapter-bin.js")) {
      const cli = path.join(dir, "uep-rsi.js");
      if (fs.existsSync(cli)) return cli;
    }
  }
  // A plugin can also embed the stack in dist/index.js without passing overrides.
  const bundled = path.join(moduleDir, "uep-rsi.js");
  return fs.existsSync(bundled) && fs.existsSync(path.join(moduleDir, "rsi-server-bin.js")) &&
    fs.existsSync(path.join(moduleDir, "rsi-adapter-bin.js")) ? bundled : path.join(moduleDir, "bin.js");
}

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
  | { service: "rsi-server"; codexModel?: string; diagnosticPolicy?: string }
  | { service: "rsi-adapter"; harnessType?: ResolvedDriver; managedProject?: boolean };

function expectedServer(env: NodeJS.ProcessEnv): ExpectedServiceHealth {
  return {
    service: "rsi-server",
    diagnosticPolicy: env.RSI_DIAGNOSTIC_POLICY,
    codexModel: env.RSI_EXPERIMENT_MODEL,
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
    const instance = fx.env.RSI_LOCAL_PROJECT_INSTANCE ??
      (expected.service === "rsi-adapter" && expected.managedProject ? "" : undefined);
    const nonce = instance === undefined ? undefined : randomBytes(16).toString("hex");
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
      diagnostic_policy?: string;
    };
    if (body.ok !== true) return { state: "down" };
    const wrongService = { state: "wrong_service" } as const;
    if (body.project_instance !== (instance === undefined ? undefined : projectServiceProof(instance, expected.service, nonce))) return wrongService;
    if (body.service !== expected.service || body.protocol_version !== "v1") return wrongService;
    if (expected.service === "rsi-server") {
      if (expected.codexModel && body.codex_model !== expected.codexModel) return wrongService;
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
): Promise<{
  ok: boolean;
  status: "already_running" | "started" | "not_started";
  detail?: string;
}> {
  const healthUrl = `${l3Url}/healthz`;
  const expected = expectedServer(fx.env);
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
    claudeConfigDir?: string;
    piAgentDir?: string;
    projectRoot?: string;
    worktreeId?: string;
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
  const expected = { service: "rsi-adapter" as const, harnessType: opts.driver, managedProject: !!opts.worktreeId };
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
  if (opts.driver === "claude_code" || opts.claudeConfigDir) {
    if (opts.claudeConfigDir) serveArgs.push("--claude-config-dir", opts.claudeConfigDir);
  }
  if (opts.driver === "pi" && opts.piAgentDir) {
    serveArgs.push("--pi-agent-dir", opts.piAgentDir);
  }
  if (opts.projectRoot) serveArgs.push("--project-root", opts.projectRoot);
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
    // Managed bindings come solely from the verified launch plan and saved approvals.
    delete adapterEnv.RSI_ADAPTER_BINDINGS;
    delete adapterEnv.RSI_ADAPTER_PROJECT_ROOT;
    delete adapterEnv.RSI_ADAPTER_WORKTREE;
    adapterEnv.RSI_ADAPTER_BACKGROUND_CAPTURE = "false";
    adapterEnv.RSI_ADAPTER_CONNECTION_MODES = "pull";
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
    const cell = (body.extensions as { codex_cell?: { model?: string }; student_runtime?: { model_id?: string } })?.codex_cell;
    const studentModel = (body.extensions as { student_runtime?: { model_id?: string } })?.student_runtime?.model_id;
    if (!fx.env.RSI_LOCAL_PROJECT_ID && expected.driver === "codex" && fx.env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" &&
        cell?.model !== fx.env.RSI_EXPERIMENT_MODEL && studentModel !== fx.env.RSI_EXPERIMENT_MODEL) return null;
    const project = (body.extensions as { project?: { worktree_id: string } })?.project;
    if (project?.worktree_id !== (expected.worktreeId ?? fx.env.RSI_LOCAL_PROJECT_ID)) return null;
    const binding = (body.extensions as { binding?: { project_id?: unknown; agent_id?: unknown } })?.binding;
    if (
      body.protocol_version !== "v1" ||
      body.source_id !== expected.sourceId ||
      body.harness_type !== expected.driver ||
      binding?.project_id !== expected.projectId ||
      (binding.agent_id ?? "default_agent") !== (expected.agentId ?? "default_agent")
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
      (ext?.binding?.agent_id ?? "default_agent") !== (binding.agent_id ?? "default_agent") ||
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
      claude_config_dir: opts.claudeConfigDir,
      pi_agent_dir: opts.piAgentDir,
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

function canonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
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

type PlannedBinding = Omit<ManagedAdapterBinding, "control_token" | "updated_at">;

function sameBindingTarget(a: ManagedAdapterBinding, b: PlannedBinding, explicitDatabase: boolean): boolean {
  // Older global OpenCode records named the data and configuration directories
  // but omitted the DB. Only the unambiguous default can keep that identity.
  const defaultDatabase = b.driver === "opencode" && !b.project_root && !explicitDatabase &&
    b.opencode_data_dir && b.opencode_config_dir &&
    b.opencode_db_path === path.join(b.opencode_data_dir, "opencode.db") &&
    a.opencode_db_path === undefined &&
    a.config_identity === JSON.stringify((JSON.parse(b.config_identity) as string[]).slice(0, 2));
  return (
    a.driver === b.driver &&
    (a.project_root ?? null) === (b.project_root ?? null) &&
    (a.worktree_id ?? null) === (b.worktree_id ?? null) &&
    a.project_id === b.project_id &&
    (a.agent_id ?? "default_agent") === (b.agent_id ?? "default_agent") &&
    (a.config_identity === b.config_identity || !!defaultDatabase)
  );
}

const LOCAL_DRIVER_NAMES: readonly ResolvedDriver[] = [...PROJECT_DRIVER_NAMES, "penguin"];
const LOCAL_NAMES: Record<ResolvedDriver, string> = {
  codex: "Codex", claude_code: "Claude Code", opencode: "OpenCode", pi: "Pi", penguin: "Penguin",
};
const PROJECT_DIRS: Record<ProjectDriverName, string> = {
  codex: ".codex", claude_code: ".claude", opencode: ".opencode", pi: ".pi",
};

function isDirectory(dir: string): boolean {
  try { return fs.statSync(dir).isDirectory(); }
  catch { return false; }
}

/** Probe only the selected driver's installation and configuration roots. */
function localConfiguration(driver: ResolvedDriver, options: RsiUpOptions, fx: RsiStackEffects) {
  const home = fx.homedir();
  const env = fx.env;
  const identity = (value: string) => fx.platform === "win32" ? value.toLowerCase() : value;
  switch (driver) {
    case "codex": {
      const dir = canonicalPath(options.codexHome || env.RSI_ADAPTER_CODEX_HOME || env.CODEX_HOME || path.join(home, ".codex"));
      return { paths: { codex_home: dir }, identity: identity(dir), available: isDirectory(dir) || fx.isCodexAvailable() };
    }
    case "claude_code": {
      const dir = canonicalPath(options.claudeConfigDir || env.RSI_ADAPTER_CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
      return { paths: { claude_config_dir: dir }, identity: identity(dir), available: isDirectory(dir) || fx.isClaudeAvailable?.() };
    }
    case "pi": {
      const dir = canonicalPath(options.piAgentDir || env.RSI_ADAPTER_PI_AGENT_DIR || env.PI_CODING_AGENT_DIR || env.PI_AGENT_DIR || path.join(home, ".pi", "agent"));
      return { paths: { pi_agent_dir: dir }, identity: identity(dir), available: isDirectory(dir) || fx.isPiAvailable?.() };
    }
    case "penguin": {
      // ~/.penguin also contains UEP's own stack state. Only Penguin's data directory counts.
      const dir = canonicalPath(env.PENGUIN_HOME || path.join(home, ".penguin", "data"));
      return { paths: { penguin_data_dir: dir }, identity: identity(dir), available: isDirectory(dir) || fx.isPenguinAvailable?.() };
    }
    case "opencode": {
      const located = resolveOpenCodeLocations({
        dataDir: options.opencodeDataDir,
        configDir: options.opencodeConfigDir,
        dbPath: options.opencodeDbPath,
        env, home,
      });
      const data = canonicalPath(located.dataDir);
      const config = canonicalPath(located.configDir);
      const db = located.dbPath === null ? ":memory:" : canonicalPath(located.dbPath);
      return {
        paths: { opencode_data_dir: data, opencode_config_dir: config, opencode_db_path: db },
        identity: JSON.stringify([data, config, db].map(identity)),
        available: isDirectory(data) || isDirectory(config) || (db !== ":memory:" && fs.existsSync(db)) || fx.isOpenCodeAvailable?.(),
      };
    }
  }
}

function planLocalSources(options: RsiUpOptions, fx: RsiStackEffects) {
  const projectId = options.projectId ?? "default_project";
  const agentId = options.agentId?.trim() || "default_agent";
  const project = options.cwd?.trim() ? locateProject(path.resolve(options.cwd.trim())) : undefined;
  if (options.projectDriver && (!project || !PROJECT_DRIVER_NAMES.includes(options.projectDriver))) {
    throw new Error("A project command requires a supported driver and a workspace.");
  }
  const requested = options.projectDriver ?? (options.driver && options.driver !== "auto"
    ? assertImplementedDriver(options.driver)
    : options.codexHome || fx.env.RSI_CODEX_DEMO === "1" ? "codex" : undefined);
  const globals: PlannedBinding[] = [];
  const projects: PlannedBinding[] = [];
  for (const driver of requested ? [requested] : LOCAL_DRIVER_NAMES) {
    const config = localConfiguration(driver, options, fx);
    // A driver-specific workspace directory is evidence only for that workspace.
    // Shared directories such as .agents and .git do not identify a driver.
    if (!config.available && !options.projectDriver) {
      if (!project || driver === "penguin") continue;
      const dir = PROJECT_DIRS[driver];
      if (![project.root, path.join(project.root, project.cwd)].some(root => {
        try { return fs.lstatSync(path.join(root, dir)).isDirectory(); } catch { return false; }
      })) continue;
    }
    const common = {
      driver, project_id: projectId, agent_id: agentId, config_identity: config.identity, ...config.paths,
    };
    if (config.available && !options.projectDriver) {
      const sourceId = (globals.length === 0 && options.sourceId) || driver + "-local";
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sourceId) ||
          globals.some(binding => binding.source_id === sourceId)) throw new Error("Invalid or duplicate local source id.");
      globals.push({ ...common, source_id: sourceId, control_scopes: [...CONTROL_SCOPES], connection_modes: ["pull"] });
    }
    if (project && driver !== "penguin") {
      const sourceId = projectBindingSourceId({
        driver, projectRoot: project.root, worktreeId: project.worktreeId, configIdentity: config.identity, projectId,
      });
      projects.push({
        ...common, source_id: sourceId, project_root: project.root, worktree: project.root, worktree_id: project.worktreeId,
        control_scopes: [...PROJECT_BINDING_CONTROL_SCOPES], connection_modes: ["pull"],
      });
    }
  }
  const candidates = [...globals, ...projects];
  if (new Set(candidates.map(item => item.source_id)).size !== candidates.length) {
    throw new Error("Duplicate local source id.");
  }
  const discovery: LocalDiscovery = {
    revision: createHash("sha256").update(JSON.stringify({
      projectId, agentId, worktree: project?.worktreeId,
      bindings: candidates.map(item => [item.source_id, item.driver, item.config_identity, item.worktree_id, item.control_scopes]),
    })).digest("hex"),
    sources: candidates.map(item => ({
      source_id: item.source_id,
      driver: item.driver,
      name: LOCAL_NAMES[item.driver],
      ...(item.project_root ? {
        scope: "project" as const,
        workspace: path.basename(item.project_root).normalize("NFKC")
          .replace(/[^\p{L}\p{N}\p{M} ._-]/gu, "").trim().slice(0, 64) || "project",
      } : { scope: "global" as const }),
    })),
  };
  return { discovery, candidates };
}

/** Returns presentation metadata only. Configuration paths stay in the locked launch plan. */
export function discoverLocalSources(options: RsiUpOptions, fx: RsiStackEffects = realEffects): LocalDiscovery {
  return planLocalSources(options, fx).discovery;
}

/** Only the candidates whose revision was checked in the launcher lock may be added. */
async function registerManagedBindings(
  fx: RsiStackEffects,
  opts: StackOptions,
  adminToken: string,
  keyPaths: { trustedKeysPath?: string; trustedPublisherKeysPath?: string },
  candidates: readonly PlannedBinding[],
  adapter: Awaited<ReturnType<typeof inspectAdapter>>,
) {
  async function readRegistry(file: string) {
    if (fs.existsSync(file)) loadAdapterBindingsFile(file);
    const entries = readExistingBindingsFile(await fx.readTextFile(file));
    const records = new Map(entries.map(item => [item.source_id, item]));
    if (records.size !== entries.length) throw new Error("Duplicate source in local registry.");
    return records;
  }
  if (path.resolve(opts.bindingsFile) === opts.activeBindingsFile) throw new Error("Separate registry and active binding files are required.");
  const bySource = await readRegistry(opts.bindingsFile);
  // The adapter watches a per-process list. Never restore unrelated historical
  // approvals on a cold start, even when they still have valid tokens.
  const active = adapter.verified ? await readRegistry(opts.activeBindingsFile) : new Map<string, ManagedAdapterBinding>();
  // Reject identity conflicts before issuing any credentials. Unselected bindings keep
  // their existing token, scopes and target, including when a driver is no longer installed.
  for (const item of candidates) {
    const prev = bySource.get(item.source_id);
    if (prev && !sameBindingTarget(prev, item, opts.explicitOpenCodeDb)) {
      throw new Error("Source binding collision for " + item.source_id + ".");
    }
  }
  const registered: ManagedAdapterBinding[] = [];
  for (const item of candidates) {
    const sourceId = item.source_id;
    const primary = sourceId === opts.sourceId;
    const prev = bySource.get(sourceId);
    const scopes = prev?.control_scopes
      ? item.control_scopes.filter(scope => prev.control_scopes.includes(scope))
      : item.control_scopes;
    const token = prev?.control_token || (primary && adapter.verified ? adapter.creds?.control_token : undefined);
    const reusable = token && await sourceControlTokenActive(fx, opts.l3Url, adminToken, sourceId, token);
    if (!reusable && primary && (adapter.verified || adapter.pid !== null)) {
      throw new Error("Stop the active L2 before issuing credentials for a new L3 source.");
    }
    const fields = {
      sourceId, projectId: item.project_id, agentId: item.agent_id, driver: item.driver,
      l2Url: opts.l2Url, accessLevel: "white_box", connectionModes: ["pull"], capabilities: staticCapabilities(item.driver),
    };
    if (!reusable) await upsertSource(fx, opts.l3Url, adminToken, fields);
    const controlToken = reusable ? token! :
      await mintSourceToken(fx, opts.l3Url, adminToken, sourceId, "control", scopes);
    await upsertSource(fx, opts.l3Url, adminToken, { ...fields, controlToken });
    const stateDir = primary ? opts.l2StateDir : prev?.state_dir ??
      (item.project_root ? undefined : path.join(fx.homedir(), ".penguin", "rsi-adapter", sourceId));
    const record: ManagedAdapterBinding = {
      ...item,
      control_scopes: scopes,
      ...(stateDir ? { state_dir: stateDir } : {}),
      ...(keyPaths.trustedKeysPath ? { trusted_proof_keys_file: keyPaths.trustedKeysPath } : {}),
      ...(keyPaths.trustedPublisherKeysPath ? { trusted_publisher_keys_file: keyPaths.trustedPublisherKeysPath } : {}),
      control_token: controlToken,
      updated_at: fx.now().toISOString(),
    };
    bySource.set(sourceId, record);
    active.set(sourceId, record);
    registered.push(record);
  }
  const primary = active.get(opts.sourceId);
  if (!primary) throw new Error("No approved primary binding.");
  await fx.mkdir(path.dirname(opts.bindingsFile));
  await fx.writeFileAtomic(
    opts.bindingsFile,
    JSON.stringify({ version: 1, bindings: [...bySource.values()] }, null, 2) + "\n",
  );
  await fx.mkdir(opts.l2StateDir);
  await fx.writeFileAtomic(
    opts.activeBindingsFile,
    JSON.stringify({ version: 1, bindings: [...active.values()] }, null, 2) + "\n",
  );
  if (!adapter.verified || registered.some(item => item.source_id === opts.sourceId)) {
    await saveLocalCredentials(opts.l2StateDir, {
      version: 1, source_id: primary.source_id, project_id: primary.project_id,
      agent_id: primary.agent_id, driver: primary.driver, config_identity: primary.config_identity,
      l2_url: opts.l2Url, l3_url: opts.l3Url, l3_dir: path.resolve(opts.l3DataDir),
      codex_home: primary.codex_home, claude_config_dir: primary.claude_config_dir,
      pi_agent_dir: primary.pi_agent_dir, worktree_id: primary.worktree_id,
      bindings_file: path.resolve(opts.bindingsFile),
      ingest_token: "", control_token: primary.control_token, updated_at: fx.now().toISOString(),
    }, fx);
  }
  return { registered, tokens: { ingestToken: "", controlToken: primary.control_token } };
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
      body?.project_id === opts.projectId && (body.agent_id ?? "default_agent") === (opts.agentId ?? "default_agent") &&
      Array.isArray(body.scopes) && body.scopes.includes("experiment:read")
    ) {
      const scopes = body.scopes.filter((s): s is string => typeof s === "string");
      return {
        consoleToken,
        scopes,
        proofKeys: Array.isArray(body.proof_keys) ? body.proof_keys : [],
        publisherKeys: Array.isArray(body.publisher_keys) ? body.publisher_keys : [],
      };
    }
  } catch {
    // Never include credentials or untrusted response text in CLI errors.
  }
  throw new Error("Unable to verify the Console handoff. Check the project, agent and experiment:read scope.");
}

function managedSourceId(driver: ResolvedDriver, sourceId: string) {
  return sourceId === driver + "-local" ||
    (sourceId.startsWith(driver + ":") && /^[a-z_]+:[a-z0-9._-]{1,32}:[a-f0-9]{24}$/.test(sourceId));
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
      typeof handoff.source_id === "string" && managedSourceId(handoff.driver, handoff.source_id) &&
      managedSourceId(opts.driver, opts.sourceId));
  // Only a missing file allows minting a new default token. Never replace a scoped
  // credential when changing ports, sources or projects.
  if (
    handoff?.version !== 1 || typeof handoff.console_token !== "string" || !handoff.console_token.trim() ||
    handoff.l3_url !== opts.l3Url || handoff.project_id !== opts.projectId ||
    (handoff.agent_id ?? "default_agent") !== (opts.agentId ?? "default_agent") || !sameOrSwitchedManagedDriver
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
    ? ["experiment:read", ...PROJECT_SCOPES]
    : opts.cwd
      ? [...CONSOLE_SCOPES, ...PROJECT_SCOPES]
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

function managedRequest(options: RsiUpOptions, fx: RsiStackEffects) {
  return !fx.env.RSI_LOCAL_PROJECT_ID && Boolean(
    !options.driver || options.driver === "auto" || options.managed || options.cwd || options.bindingsFile ||
    options.projectDriver || options.panelOnly || options.confirmedDiscovery !== undefined,
  );
}

function defaultAdapterStateDir(fx: RsiStackEffects, sourceId: string, project: boolean) {
  // Project IDs include colons, which cannot be used as file names on Windows.
  const name = project ? "project-" + createHash("sha256").update(sourceId).digest("hex").slice(0, 24) : sourceId;
  return path.join(fx.homedir(), ".penguin", "rsi-adapter", name);
}

function resolveUpOptions(
  options: RsiUpOptions,
  fx: RsiStackEffects,
  primary?: Partial<PlannedBinding>,
) {
  const driver = primary?.driver ?? resolveDriverPreference(options.driver, fx);
  const projectId = options.projectId ?? "default_project";
  const sourceId = primary?.source_id ?? options.sourceId ?? `${driver}-local`;
  const l3Port = options.l3Port ?? 7373;
  const l2Port = options.l2Port ?? 7374;
  const l3DataDir = options.l3DataDir ?? defaultL3DataDir(fx);
  const l2StateDir = options.l2StateDir ?? defaultAdapterStateDir(fx, sourceId, !!primary?.worktree_id);
  const managed = managedRequest(options, fx);
  const installHooks = !managed && (options.installHooks ?? driverSupportsHooks(driver));
  const agentId = options.agentId?.trim() ? options.agentId.trim() : "default_agent";
  const handoffFile = resolveHandoffFile(l3DataDir, options.handoffFile, fx.env);
  const cwd = options.cwd?.trim() ? path.resolve(options.cwd.trim()) : undefined;
  const bindingsFile =
    options.bindingsFile?.trim() || path.join(l3DataDir, "adapter-bindings.json");
  return {
    managed,
    worktreeId: primary?.worktree_id,
    projectRoot: primary?.project_root,
    configIdentity: primary?.config_identity,
    explicitOpenCodeDb: Boolean(options.opencodeDbPath || fx.env.RSI_ADAPTER_OPENCODE_DB || fx.env.OPENCODE_DB),
    driver,
    projectId,
    sourceId,
    cwd,
    bindingsFile,
    activeBindingsFile: path.resolve(l2StateDir, "managed-bindings.json"),
    l3Port,
    l2Port,
    l3Url: loopbackUrl(l3Port),
    l2Url: loopbackUrl(l2Port),
    l3DataDir,
    l2StateDir,
    installHooks,
    agentId,
    codexHome: driverUsesCodexHome(driver) ? path.resolve(
      primary?.codex_home || options.codexHome || fx.env.RSI_ADAPTER_CODEX_HOME || fx.env.CODEX_HOME || path.join(fx.homedir(), ".codex"),
    ) : undefined,
    claudeConfigDir: primary?.claude_config_dir ?? options.claudeConfigDir,
    piAgentDir: primary?.pi_agent_dir ?? options.piAgentDir,
    handoffFile,
    watchParentPid: managed ? undefined : options.watchParentPid,
  };
}

type StackOptions = ReturnType<typeof resolveUpOptions>;

function matchesSavedBinding(creds: LocalL2Credentials, opts: StackOptions, mode: "control" | "status" = "control"): boolean {
  // The adapter serves default_agent for an omitted agent. Console scope and ownership stay exact.
  const sameAgent =
    (creds.agent_id ?? "default_agent") === (opts.agentId ?? "default_agent");
  return creds.source_id === opts.sourceId &&
    creds.project_id === opts.projectId &&
    sameAgent &&
    creds.driver === opts.driver &&
    creds.l2_url === opts.l2Url &&
    creds.l3_url === opts.l3Url &&
    (creds.l3_dir === undefined || creds.l3_dir === path.resolve(opts.l3DataDir)) &&
    (creds.codex_home === undefined || creds.codex_home === opts.codexHome) &&
    (creds.claude_config_dir === undefined || creds.claude_config_dir === opts.claudeConfigDir) &&
    (creds.pi_agent_dir === undefined || creds.pi_agent_dir === opts.piAgentDir) &&
    (creds.config_identity === undefined || creds.config_identity === opts.configIdentity) &&
    (creds.bindings_file === undefined || creds.bindings_file === path.resolve(opts.bindingsFile)) &&
    creds.worktree_id === opts.worktreeId;
}

async function inspectAdapter(fx: RsiStackEffects, opts: StackOptions, mode: "control" | "status" = "control") {
  const [serverText, adapterText, creds, { state: health, version }] = await Promise.all([
    fx.readTextFile(path.join(opts.l3DataDir, "server.lock")),
    fx.readTextFile(path.join(opts.l2StateDir, "adapter.lock")),
    readLocalCredentials(opts.l2StateDir, opts.sourceId, fx),
    readServiceHealth(`${opts.l2Url}/healthz`, { service: "rsi-adapter", harnessType: opts.driver, managedProject: !!opts.worktreeId }, fx),
  ]);
  const server = parseServerLock(serverText ?? "");
  const pid = readAdapterLockPid(adapterText ?? "");
  const liveLock = pid !== null && fx.isPidAlive(pid);
  const saved = creds !== null && matchesSavedBinding(creds, opts, mode);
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

/**
 * A shared adapter can already be serving a different approved driver or worktree.
 * Follow only a live, saved primary on this stack. inspectAdapter still authenticates
 * the endpoint before any registration or stop operation.
 */
async function runningPrimary(
  options: RsiUpOptions, fx: RsiStackEffects, resolved: StackOptions, candidates?: readonly PlannedBinding[],
) {
  if (fx.env.RSI_LOCAL_PROJECT_ID || (candidates && !candidates.length)) return resolved;
  const text = await fx.readTextFile(resolved.handoffFile);
  if (!text) return resolved;
  let handoff: LocalRsiHandoff;
  try { handoff = JSON.parse(text); } catch { return resolved; }
  if (handoff?.version !== 1 || handoff.l3_url !== resolved.l3Url ||
      handoff.project_id !== resolved.projectId || (handoff.agent_id ?? "default_agent") !== resolved.agentId ||
      !isImplementedDriverName(handoff.driver) || typeof handoff.source_id !== "string" ||
      (!managedSourceId(handoff.driver, handoff.source_id) && options.sourceId !== handoff.source_id) ||
      (options.sourceId && options.sourceId !== handoff.source_id) ||
      (!candidates && options.driver && options.driver !== "auto" && options.driver !== handoff.driver)) return resolved;
  const project = handoff.source_id.startsWith(handoff.driver + ":") && managedSourceId(handoff.driver, handoff.source_id);
  const stateDir = options.l2StateDir ?? defaultAdapterStateDir(fx, handoff.source_id, project);
  const lock = parseAdapterLock(await fx.readTextFile(path.join(stateDir, "adapter.lock")) ?? "");
  if (!lock || !fx.isPidAlive(lock.pid)) return resolved;
  const creds = await readLocalCredentials(stateDir, handoff.source_id, fx);
  if (!creds?.bindings_file || creds.bindings_file !== path.resolve(resolved.bindingsFile) ||
      creds.driver !== handoff.driver || !creds.config_identity) return resolved;
  const planned = candidates?.find(candidate => candidate.source_id === handoff.source_id);
  if (!candidates && (options.codexHome || options.claudeConfigDir || options.piAgentDir ||
      options.opencodeDataDir || options.opencodeConfigDir || options.opencodeDbPath) &&
      localConfiguration(handoff.driver, options, fx).identity !== creds.config_identity) return resolved;
  const prior = resolveUpOptions({ ...options, managed: true }, fx, planned ?? {
    driver: handoff.driver, source_id: handoff.source_id, config_identity: creds.config_identity,
    worktree_id: creds.worktree_id, codex_home: creds.codex_home,
    claude_config_dir: creds.claude_config_dir, pi_agent_dir: creds.pi_agent_dir,
  });
  if (!matchesSavedBinding(creds, prior)) return resolved;
  return prior;
}

export async function rsiUp(
  options: RsiUpOptions = {},
  fx: RsiStackEffects = realEffects,
): Promise<RsiUpResult> {
  const effects = withBinaryOverrides(fx, options);
  if (!managedRequest(options, effects)) return startStack(options, effects, resolveUpOptions(options, effects));
  const dir = options.l3DataDir ?? defaultL3DataDir(effects);
  await effects.mkdir(dir);
  return locked(dir, effects, async () => {
    const { discovery, candidates } = planLocalSources(options, effects);
    const selected = candidates[0] ?? { driver: options.driver && options.driver !== "auto"
      ? assertImplementedDriver(options.driver) : "codex" as const };
    const resolved = resolveUpOptions(options, effects, selected);
    const panelOnly = options.panelOnly || (!options.projectDriver && options.confirmedDiscovery === undefined);
    if (!panelOnly && ((!options.projectDriver && options.confirmedDiscovery !== discovery.revision) || !candidates.length)) {
      const changed = options.confirmedDiscovery !== discovery.revision;
      return {
        ok: false, discovery, code: changed ? "discovery_changed" : "no_sources",
        detail: changed ? "Local sources changed. Review the current list before connecting." : "No local sources are available.",
        l3_url: resolved.l3Url, l2_url: resolved.l2Url, project_id: resolved.projectId, agent_id: resolved.agentId,
        source_id: resolved.sourceId, driver: resolved.driver, handoff_file: resolved.handoffFile,
        l3: { status: "not_started", healthy: false }, l2: { status: "not_started", healthy: false },
      };
    }
    const primary = panelOnly ? resolved : await runningPrimary(options, effects, resolved, candidates);
    const result = await startStack({ ...options, panelOnly }, effects, primary, candidates);
    return { ...result, discovery };
  });
}

async function startStack(
  options: RsiUpOptions, effects: RsiStackEffects, resolved: StackOptions,
  candidates: readonly PlannedBinding[] = [],
): Promise<RsiUpResult> {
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

  const serverEnv = { ...effects.env };
  // Only the external executor owns the model credentials and execution environment.
  for (const key of [
    "RSI_EXPERIMENT_ENV_FILE", "RSI_OPTIMIZER_ENV_FILE", "RSI_EXPERIMENT_MODEL_API_KEY",
    "RSI_EXPERIMENT_MODEL_URL", "RSI_EXPERIMENT_DRIVERS_MODULE", "RSI_EXPERIMENT_CODEX_HOME",
    "RSI_EXPERIMENT_EVAL_IMAGE", "RSI_ALLOW_HOST_CODEX_EVAL", "RSI_EXPERIMENT_MODEL_DRIVER",
  ]) delete serverEnv[key];
  if (options.panelOnly && resolved.driver === "codex" && options.codexHome) {
    // The panel launches a second CLI on explicit Connect. Preserve only the demo Student's Docker settings.
    if (effects.env.RSI_CODEX_DEMO === "1" && effects.env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli") {
      serverEnv.RSI_EXPERIMENT_MODEL_DRIVER = "codex-cli";
      serverEnv.RSI_ALLOW_HOST_CODEX_EVAL = "false";
    }
  }
  if (resolved.managed) {
    delete serverEnv.RSI_PANEL_CODEX;
    serverEnv.RSI_PANEL_LAUNCH = JSON.stringify({
      cli: panelCliPath(options), dir: path.resolve(resolved.l3DataDir),
    });
    serverEnv.RSI_MANAGED_STACK = "1";
  }
  const serverEffects = { ...effects, env: serverEnv };
  const l3 = await ensureL3Running(
    l3Url,
    resolved.l3Port,
    resolved.l3DataDir,
    serverEffects,
    resolved.watchParentPid,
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

  const adminToken =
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

  let tokens, prepared;
  let registered: ManagedAdapterBinding[] = [];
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
    const existing = await existingConsoleSession(effects, resolved, handoffText);
    const needsProjectScopes =
      Boolean(resolved.cwd) &&
      existing !== null &&
      PROJECT_SCOPES.some(scope => !existing.scopes.includes(scope));
    if (needsProjectScopes && !CONSOLE_SCOPES.every(scope => existing!.scopes.includes(scope))) {
      throw new Error("Cannot upgrade a restricted Console connection. Select an authorized local workbench.");
    }
    if (!adapter) {
      const panel = existing && !needsProjectScopes ? existing : await mintConsoleSession(effects, resolved, adminToken);
      // Reopening a panel must not replace the identity used to reach an existing L2.
      const previous = existing && handoffText && resolved.managed ? JSON.parse(handoffText) as LocalRsiHandoff : undefined;
      const handoff: LocalRsiHandoff = {
        version: 1, l3_url: l3Url, console_token: panel.consoleToken, project_id: resolved.projectId,
        agent_id: resolved.agentId, source_id: previous?.source_id ?? resolved.sourceId,
        driver: previous?.driver ?? resolved.driver, updated_at: effects.now().toISOString(),
      };
      await effects.mkdir(path.dirname(resolved.handoffFile));
      await effects.writeFileAtomic(resolved.handoffFile, JSON.stringify(handoff) + "\n");
      return { ...base, source_id: handoff.source_id, driver: handoff.driver, ok: true,
        l3: { status: l3.status, healthy: true }, l2: { status: "not_started", healthy: false } };
    }
    if (!resolved.managed) tokens = await ensureSourceTokens(effects, resolved, adminToken, adapter);
    const session =
      existing !== null && !needsProjectScopes
        ? existing
        : await mintConsoleSession(effects, resolved, adminToken);
    prepared = await prepareHandoff(effects, resolved, session);
    if (resolved.managed) {
      ({ registered, tokens } = await registerManagedBindings(effects, resolved, adminToken, prepared, candidates, adapter));
    }
    if (!tokens) throw new Error("Missing local adapter credentials.");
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
      bindingsFile: resolved.activeBindingsFile,
      useBindingsFile: resolved.managed,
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
  const connected: string[] = [];
  const unavailable: string[] = [];
  const verifiedProjects: string[] = [];
  if (resolved.managed) {
    base.connected_sources = connected;
    base.unavailable_sources = unavailable;
  }
  try {
    if (!adapterInfo) {
      if (registered.some(binding => binding.source_id === resolved.sourceId)) unavailable.push(resolved.sourceId);
      throw new Error("Unable to verify the running L2 binding.");
    }
    if (!resolved.managed) await upsertSource(effects, l3Url, adminToken, { ...resolved, ...adapterInfo, controlToken });
    for (const binding of registered) {
      const boundInfo = binding.source_id === resolved.sourceId
        ? adapterInfo : await fetchBoundAdapterInfo(effects, l2Url, binding);
      if (!boundInfo) {
        unavailable.push(binding.source_id);
        continue;
      }
      await upsertSource(effects, l3Url, adminToken, {
        sourceId: binding.source_id,
        projectId: binding.project_id,
        agentId: binding.agent_id,
        driver: binding.driver,
        l2Url,
        ...boundInfo,
        controlToken: binding.control_token,
      });
      connected.push(binding.source_id);
      if (binding.project_root) verifiedProjects.push(binding.source_id);
    }
    if (registered.length && !connected.length) throw new Error("No selected source binding could be verified.");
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

  const activeSkills = effects.env.RSI_LOCAL_PROJECT_ID || resolved.managed ? undefined :
    await fetchActiveSkills(effects, l3Url, handoff.console_token, resolved.sourceId, !resolved.managed && resolved.installHooks);

  return {
    ...base,
    ...(verifiedProjects.length > 0 ? { bound_sources: verifiedProjects } : {}),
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
  const resolved = await runningPrimary(options, fx, resolveUpOptions(options, fx));
  const { l3Url, l2Url } = resolved;
  const { verified: l2Healthy, server: l3Lock, serverConflict, pid: l2AlivePid, version: l2Version } = await inspectAdapter(fx, resolved, "status");
  const expected = expectedServer(fx.env);
  const l3Health = !serverConflict && (!fx.env.RSI_LOCAL_PROJECT_ID || (l3Lock !== null && fx.isPidAlive(l3Lock.pid)))
    ? await readServiceHealth(`${l3Url}/healthz`, expected, fx) : undefined;
  const l3Healthy = l3Health?.state === "healthy";

  const handoffText = await fx.readTextFile(resolved.handoffFile);
  const session = l3Healthy
    ? await existingConsoleSession(fx, resolved, handoffText).catch(() => null)
    : null;

  let activeSkills: number | undefined;
  let sessionCount: number | undefined;
  if (session !== null && !options.panelOnly && (!resolved.managed || l2Healthy)) {
    const { consoleToken } = session;
    // Source health makes L3 send its control token to the registered L2 endpoint.
    if (l2Healthy && !fx.env.RSI_LOCAL_PROJECT_ID) activeSkills = await fetchActiveSkills(fx, l3Url, consoleToken, resolved.sourceId, !resolved.managed && resolved.installHooks);
    try {
      // A live scan only knows the exact total on the last page. Snapshot
      // sources return total immediately. Stop on incomplete or repeated pages.
      const qs = new URLSearchParams({ limit: "200", source_id: resolved.sourceId });
      const signal = AbortSignal.timeout(5_000);
      const pages = new Set<string>();
      for (let offset = 0; !signal.aborted; offset += 200) {
        if (offset) qs.set("offset", String(offset));
        const res = await authenticatedFetch(fx, `${l3Url}/console/v1/sessions?${qs}`, consoleToken, { signal });
        if (!res.ok) break;
        const body = await res.json() as { total?: number; has_more?: boolean; sessions?: {session_id:string}[] };
        if (typeof body.total === "number") { sessionCount = body.total; break; }
        if (!body.has_more || body.sessions?.length !== 200) break;
        const first = body.sessions[0]?.session_id;
        if (!first || pages.has(first)) break;
        pages.add(first);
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
  const resolved = await runningPrimary(options, fx, resolveUpOptions(options, fx));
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
      { service: "rsi-adapter", harnessType: resolved.driver, managedProject: !!resolved.worktreeId },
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

/** Do not start third-party programs just to render the consent screen. */
function executableOnPath(name: string, fx: RsiStackEffects): boolean {
  const win = fx.platform === "win32";
  const extensions = win ? (fx.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of (fx.env.PATH || fx.env.Path || "").split(win ? ";" : ":")) {
    if (!dir) continue;
    for (const extension of extensions) {
      try {
        const candidate = path.join(dir.replace(/^"|"$/g, ""), name + extension);
        fs.accessSync(candidate, win ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return true;
      } catch { /* No executable at this location. */ }
    }
  }
  return false;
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
  isCodexAvailable() {
    const dir = this.env.RSI_ADAPTER_CODEX_HOME || this.env.CODEX_HOME || path.join(this.homedir(), ".codex");
    return executableOnPath("codex", this) || isDirectory(path.join(dir, "skills"));
  },
  isClaudeAvailable() {
    const dir = this.env.RSI_ADAPTER_CLAUDE_CONFIG_DIR || this.env.CLAUDE_CONFIG_DIR || path.join(this.homedir(), ".claude");
    return executableOnPath("claude", this) || isDirectory(path.join(dir, "skills"));
  },
  isOpenCodeAvailable() { return executableOnPath("opencode", this); },
  isPiAvailable() { return executableOnPath("pi", this); },
  isPenguinAvailable() { return executableOnPath("penguin", this); },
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
