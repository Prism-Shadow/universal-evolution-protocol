/**
 * Local RSI stack orchestration for `uep-rsi up|status|down`.
 * Pure orchestration with injectable effects; Windows ACL–hardened secret files via rsi-server.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { projectServiceProof } from "@prismshadow/rsi-adapter";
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

export { driverSettingOptions, isHarnessDriverName, isImplementedDriverName };

/** `auto`, an implemented driver, or a reserved slot. Unknown strings are rejected by callers. */
export function parseDriverPreference(raw: string): DriverPreference | undefined {
  if (raw === "auto" || isHarnessDriverName(raw)) return raw;
  return undefined;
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
  l3Port?: number;
  l2Port?: number;
  l3DataDir?: string;
  l2StateDir?: string;
  codexHome?: string;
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
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  platform: NodeJS.Platform;
  readTextFile: (filePath: string) => Promise<string | null>;
  writeFileAtomic: (filePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}

export interface RsiUpResult {
  ok: boolean;
  l3_url: string;
  l2_url: string;
  project_id: string;
  source_id: string;
  agent_id: string | null;
  driver: HarnessDriverName;
  handoff_file: string;
  l3: { status: "already_running" | "started" | "not_started"; healthy: boolean };
  l2: { status: "already_running" | "started" | "not_started"; healthy: boolean };
  hooks?: { status: "installed" | "skipped" | "failed"; detail?: string };
  active_skills?: number;
  detail?: string;
}

export interface RsiStatusResult {
  l3: { healthy: boolean; pid: number | null; port: number | null };
  l2: { healthy: boolean; pid: number | null; port: number | null };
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
  const model = env.RSI_EXPERIMENT_MODEL;
  const configured = model || env.RSI_EXPERIMENT_MODEL_DRIVER || env.RSI_EXPERIMENT_MODEL_URL ||
    env.RSI_EXPERIMENT_DRIVERS_MODULE;
  return {
    service: "rsi-server",
    diagnosticPolicy: env.RSI_DIAGNOSTIC_POLICY,
    codexModel: env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" ? model : undefined,
    harborRevision: env.RSI_EXPERIMENT_ENV_FILE
      ? harborProfileRevision(env.RSI_EXPERIMENT_ENV_FILE, model ?? "", env.RSI_HARBOR_CODEX_VERSION || undefined)
      : configured ? null : undefined,
  };
}

const DEFAULT_HOOK_INSTALLS = [
  { hook_id: "stop", event: "Stop", delivery: { mode: "local_buffer" as const } },
  { hook_id: "session-end", event: "SessionEnd", delivery: { mode: "local_buffer" as const } },
] as const;

async function probeServiceHealth(
  url: string,
  expected: ExpectedServiceHealth,
  fx: RsiStackEffects,
): Promise<"healthy" | "wrong_service" | "down"> {
  try {
    const instance = fx.env.RSI_LOCAL_PROJECT_INSTANCE;
    const nonce = instance && randomBytes(16).toString("hex");
    const res = await fx.fetch(url, { redirect: "error", signal: AbortSignal.timeout(2_000),
      ...(nonce ? { headers: { "x-uep-nonce": nonce } } : {}) });
    if (!res.ok) return "down";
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
    if (body.ok !== true) return "down";
    if (body.project_instance !== (instance && projectServiceProof(instance, expected.service, nonce))) return "wrong_service";
    if (body.service !== expected.service || body.protocol_version !== "v1") return "wrong_service";
    if (expected.service === "rsi-server") {
      if (expected.codexModel && body.codex_model !== expected.codexModel) return "wrong_service";
      if (expected.harborRevision !== undefined &&
          (body.harbor_profile_revision ?? null) !== expected.harborRevision) return "wrong_service";
      if (expected.diagnosticPolicy &&
          (body.diagnostic_policy ?? "auto") !== expected.diagnosticPolicy) return "wrong_service";
    }
    if (expected.service === "rsi-adapter" && expected.harnessType !== undefined) {
      if (body.harness_type !== expected.harnessType) return "wrong_service";
    }
    return "healthy";
  } catch {
    return "down";
  }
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
  let expected: ExpectedServiceHealth;
  try {
    expected = expectedServer(fx.env);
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
    driver: ResolvedDriver;
    sourceId: string;
    projectId: string;
    agentId: string | null;
    l3Url: string;
    codexHome?: string;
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
  delete adapterEnv.RSI_EXPERIMENT_MODEL_API_KEY;
  if (adapterEnv.RSI_ALLOW_HOST_CODEX_EVAL === undefined) {
    adapterEnv.RSI_ALLOW_HOST_CODEX_EVAL = "true";
  }
  const spawned = await fx.spawnDetached({
    command: binary.command,
    args: buildSpawnArgs(binary, serveArgs),
    env: {
      ...adapterEnv,
      RSI_INGEST_TOKEN: opts.ingestToken,
      RSI_CONTROL_TOKEN: opts.controlToken,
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

async function upsertSource(
  fx: RsiStackEffects,
  l3Url: string,
  adminToken: string,
  fields: StackOptions & AdapterInfo & { controlToken?: string },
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
  const res = await authenticatedFetch(fx, `${l3Url}/admin/v1/sources/${sourceId}/tokens`, adminToken, {
    method: "POST",
    body: JSON.stringify({
      role,
      name: `penguin-cli-${role}`,
      scopes: [...scopes],
    }),
  });
  return issuedToken(res, role);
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
      const features = body.features as
        | { experiment_stages?: { diagnose_eval?: boolean } }
        | undefined;
      return {
        consoleToken,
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
  // Only a missing file allows minting a new default token. Never replace a scoped
  // credential when changing ports, sources or projects.
  if (
    handoff?.version !== 1 || typeof handoff.console_token !== "string" || !handoff.console_token.trim() ||
    handoff.l3_url !== opts.l3Url || handoff.project_id !== opts.projectId ||
    handoff.agent_id !== opts.agentId || handoff.source_id !== opts.sourceId ||
    handoff.driver !== opts.driver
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
  const res = await authenticatedFetch(fx, `${opts.l3Url}/admin/v1/console-tokens`, adminToken, {
    method: "POST",
    body: JSON.stringify({
      project_id: opts.projectId,
      agent_id: opts.agentId,
      name: "penguin-cli-local",
      scopes: fx.env.RSI_LOCAL_PROJECT_ID
        ? ["experiment:read", "project:preview", "project:run", "project:publish"]
        : [...CONSOLE_SCOPES],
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
): Promise<number | undefined> {
  try {
    const res = await authenticatedFetch(
      fx,
      `${l3Url}/console/v1/sources/${encodeURIComponent(sourceId)}/health`,
      consoleToken,
    );
    if (!res.ok) return undefined;
    const body = (await res.json()) as { active_skills?: unknown[] };
    return Array.isArray(body.active_skills) ? body.active_skills.length : undefined;
  } catch {
    return undefined;
  }
}

function resolveDriverPreference(
  preference: DriverPreference | undefined,
  fx: RsiStackEffects,
): ResolvedDriver {
  const pref = preference ?? "auto";
  if (pref === "auto") return resolveAutoDriver(fx.isCodexAvailable());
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
  const installHooks = options.installHooks ?? driverSupportsHooks(driver);
  const agentId = options.agentId ?? null;
  const handoffFile = resolveHandoffFile(l3DataDir, options.handoffFile, fx.env);
  return {
    driver,
    projectId,
    sourceId,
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
    handoffFile,
    watchParentPid: options.watchParentPid,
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
  const [serverText, adapterText, creds, health] = await Promise.all([
    fx.readTextFile(path.join(opts.l3DataDir, "server.lock")),
    fx.readTextFile(path.join(opts.l2StateDir, "adapter.lock")),
    readLocalCredentials(opts.l2StateDir, opts.sourceId, fx),
    probeServiceHealth(`${opts.l2Url}/healthz`, { service: "rsi-adapter", harnessType: opts.driver }, fx),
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
    conflict: conflict || (health !== "down" && !verified),
  };
}

export async function rsiUp(
  options: RsiUpOptions = {},
  fx: RsiStackEffects = realEffects,
): Promise<RsiUpResult> {
  const effects = withBinaryOverrides(fx, options);
  const resolved = resolveUpOptions(options, effects);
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
  const adapter = await inspectAdapter(effects, resolved);
  if (adapter.conflict) {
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
  if (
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

  if (effects.env.RSI_LOCAL_PROJECT_ID) {
    const lock = parseServerLock(await effects.readTextFile(path.join(resolved.l3DataDir, "server.lock")) ?? "");
    if (!lock || lock.port !== resolved.l3Port || !effects.isPidAlive(lock.pid)) {
      throw new Error("Local project server ownership could not be established.");
    }
    // Only the dedicated adapter watches the independent server, never the client process.
    resolved.watchParentPid = lock.pid;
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

  let tokens, prepared;
  try {
    const handoffText = await effects.readTextFile(resolved.handoffFile);
    let existing = await existingConsoleSession(effects, resolved, handoffText);
    tokens = await ensureSourceTokens(effects, resolved, adminToken, adapter);
    let session = existing ?? await mintConsoleSession(effects, resolved, adminToken);
    if (
      l3.status === "already_running" &&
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
          resolved.watchParentPid,
        );
        if (restarted.ok) {
          l3 = restarted;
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
  const l2 = await ensureL2Running({ ...resolved, ...tokens, ...keyPaths }, effects);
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
    await fetchActiveSkills(effects, l3Url, handoff.console_token, resolved.sourceId);

  return {
    ...base,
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
  const { verified: l2Healthy, server: l3Lock, serverConflict, pid: l2AlivePid } = await inspectAdapter(fx, resolved);
  let expected: ExpectedServiceHealth | null = null;
  try {
    expected = expectedServer(fx.env);
  } catch {
    expected = null;
  }
  const l3Healthy = !serverConflict && (!fx.env.RSI_LOCAL_PROJECT_ID || (l3Lock !== null && fx.isPidAlive(l3Lock.pid))) && expected !== null &&
    (await probeServiceHealth(`${l3Url}/healthz`, expected, fx)) === "healthy";

  const handoffText = await fx.readTextFile(resolved.handoffFile);
  const session = l3Healthy
    ? await existingConsoleSession(fx, resolved, handoffText).catch(() => null)
    : null;

  let activeSkills: number | undefined;
  let sessionCount: number | undefined;
  if (session !== null) {
    const { consoleToken } = session;
    // Source health makes L3 send its control token to the registered L2 endpoint.
    if (l2Healthy && !fx.env.RSI_LOCAL_PROJECT_ID) activeSkills = await fetchActiveSkills(fx, l3Url, consoleToken, resolved.sourceId);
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
      pid: l3AlivePid,
      port: l3AlivePid !== null ? l3Lock!.port : l3Healthy ? resolved.l3Port : null,
    },
    l2: {
      healthy: l2Healthy,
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
    return false;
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
