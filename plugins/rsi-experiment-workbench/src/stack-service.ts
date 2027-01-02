import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import {
  chooseWorkspace,
  discoverLocalSources,
  openBrowser,
  importBenchmarkDir,
  readSession,
  realEffects,
  resolveNodeExecutable,
  rsiDown,
  rsiStatus,
  rsiUp,
  type BenchmarkImportOptions,
  type BenchmarkImportResult,
  type RsiDownResult,
  type RsiStackEffects,
  type RsiStatusResult,
  type RsiUpOptions,
  type RsiUpResult,
  type SessionReadOptions,
  type SessionReadResult,
} from "@prismshadow/rsi-stack";
import type { RsiWorkbenchConfigReader, RsiWorkbenchStack } from "./config.js";

export const RSI_WORKBENCH_GROUP = "rsi-workbench";
export type { RsiWorkbenchSettings } from "./settings.js";
import { settingsFromRecord, type RsiWorkbenchSettings } from "./settings.js";

export function resolveBundledBinary(kind: "server" | "adapter"): string {
  const file = kind === "server" ? "rsi-server-bin.js" : "rsi-adapter-bin.js";
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pkgRoot = path.join(here, "..");
  const candidates = [
    path.join(here, file),
    path.join(pkgRoot, "dist", file),
    path.join(
      pkgRoot,
      "..",
      "..",
      "packages",
      kind === "server" ? "rsi-server" : "rsi-adapter",
      "dist",
      "bin.js",
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return path.join(pkgRoot, "dist", file);
}

function stackEffects(overrides?: Partial<RsiStackEffects>): RsiStackEffects {
  const serverBin = resolveBundledBinary("server");
  const adapterBin = resolveBundledBinary("adapter");
  const nodeBin = resolveNodeExecutable();
  return {
    ...realEffects,
    ...(overrides?.isCodexAvailable !== undefined && overrides.isClaudeAvailable === undefined
      ? { isClaudeAvailable: () => false }
      : {}),
    ...overrides,
    resolveBinary: (kind) => ({
      command: nodeBin,
      prefixArgs: [kind === "server" ? serverBin : adapterBin],
    }),
  };
}

const ORPHAN_STOP_TIMEOUT_MS = 5_000;

// Pre-desktop servers alone serve this stylesheet outside the ticketed UI.
// Detect a reused server without redeeming a ticket or stopping an active stack.
export async function isLegacyWorkbench(stack: RsiUpResult, request = fetch): Promise<boolean> {
  if (stack.l3?.status !== "already_running" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(stack.l3_url)) return false;
  const res = await request(`${stack.l3_url}/workbench-ui.css`, {
    method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  return res?.status === 200 && /^text\/css(?:;|$)/i.test(res.headers.get("content-type") ?? "");
}

// Only inspect our live local stack. Older desktop servers have no digest;
// they can still be used, and a failed probe must never interrupt a run.
export async function checkLocalDesktop(status: RsiStatusResult, fx: Pick<RsiStackEffects, "fetch" | "readTextFile">) {
  if (!status.l3.healthy || !status.l3.pid || !status.handoff.valid ||
      status.l3_url !== `http://127.0.0.1:${status.l3.port}`) return;
  // A server-only release can leave desktop.js byte-identical. Never infer the
  // running binary's version from the files that have replaced it on disk.
  const localAdapter = status.l2.healthy && status.l2.pid && status.l2_url === `http://127.0.0.1:${status.l2.port}`;
  if ((status.l3.version && status.l3.version !== pkg.version) ||
      (localAdapter && status.l2.version && status.l2.version !== pkg.version)) {
    return {
      text: "The running RSI services differ from the plugin. After experiments finish, restart the local RSI stack in Penguin's UEP settings.",
      textZh: "本机 RSI 服务版本与已加载的插件不同。请等实验结束后，在 Penguin 的 UEP 设置中停止并重新启动本地 RSI 栈。",
    };
  }
  const response = await fx.fetch(`${status.l3_url}/workbench/`, {
    method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  if (response?.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "")) return;
  const digest = response.headers.get("x-uep-desktop-sha256");
  const known = digest && /^[a-f0-9]{64}$/.test(digest);
  if (known) {
    const dir = path.dirname(resolveBundledBinary("server"));
    const script = await fx.readTextFile(path.join(dir, "browser", "desktop.js"));
    if (!script || createHash("sha256").update(script).digest("hex") === digest) return;
  }
  return {
    text: (known ? "The running desktop differs from the installed plugin." : "The running desktop version could not be verified.") +
      " After experiments finish, stop and start the local RSI stack in Penguin's UEP settings to use the installed version.",
    textZh: (known ? "本机服务的工作台脚本与已安装的插件不同。" : "无法确认本机服务是否已加载新版工作台。") +
      "请等实验结束后，在 Penguin 的 UEP 设置中停止并重新启动本地 RSI 栈。",
  };
}

const KNOWN_ADAPTER_SOURCE_IDS = [
  "codex-local",
  "penguin-local",
  "claude_code-local",
  "opencode-local",
  "pi-local",
  "custom-local",
] as const;

function parseServerLockPid(text: string): { pid: number; port: number } | null {
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; port?: unknown };
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port)
    ) {
      return { pid: parsed.pid, port: parsed.port };
    }
    return null;
  } catch {
    return null;
  }
}

function parseAdapterLockFile(text: string): { pid: number; parentPid?: number } | null {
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

async function probeLocalEndpoint(
  url: string,
  fx: RsiStackEffects,
): Promise<"down" | { service?: string }> {
  try {
    const res = await fx.fetch(url, { redirect: "error", signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return { service: undefined };
    const body = (await res.json().catch(() => null)) as { service?: unknown } | null;
    return { service: typeof body?.service === "string" ? body.service : undefined };
  } catch {
    return "down";
  }
}

async function stopPidWithFx(pid: number, fx: RsiStackEffects): Promise<boolean> {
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
  const deadline = fx.now().getTime() + ORPHAN_STOP_TIMEOUT_MS;
  while (fx.now().getTime() < deadline) {
    if (!fx.isPidAlive(pid)) return true;
    await fx.sleep(250);
  }
  return !fx.isPidAlive(pid);
}

export class RsiStackService implements RsiWorkbenchStack {
  private readonly fx: RsiStackEffects;
  private cached: RsiStatusResult | null = null;
  private desktopNotice?: { text: string; textZh: string };
  private lastRefresh?: Promise<RsiStatusResult>;
  private statusGeneration = 0;
  private lastAutoStart = false;
  private upInFlight: Promise<RsiUpResult> | null = null;
  private readonly pageLeaseUpdates = new Map<string, Promise<void>>();
  private autoStartLeaseTimer: ReturnType<typeof setInterval> | null = null;
  constructor(
    private readonly config: RsiWorkbenchConfigReader,
    effectsOverrides?: Partial<RsiStackEffects>,
  ) {
    this.fx = stackEffects(effectsOverrides);
    this.lastAutoStart = this.settings().autoStart;
  }

  settings(): RsiWorkbenchSettings {
    return settingsFromRecord(this.config.get(RSI_WORKBENCH_GROUP));
  }

  defaultUpOptions(): RsiUpOptions {
    const s = this.settings();
    return {
      driver: s.driver,
      projectId: s.projectId,
      l3Port: s.l3Port,
      l2Port: s.l2Port,
      managed: true,
      installHooks: false,
      serverBin: resolveBundledBinary("server"),
      adapterBin: resolveBundledBinary("adapter"),
    };
  }

  mergeOptions(overrides?: Partial<RsiUpOptions>): RsiUpOptions {
    return { ...this.defaultUpOptions(), ...overrides };
  }

  async openLocalBrowser() {
    const options = this.mergeOptions({ installHooks: false });
    const result = await this.up(options);
    if (!result.ok) throw new Error("Local stack unavailable.");
    if (await isLegacyWorkbench(result, this.fx.fetch)) {
      throw Object.assign(new Error("The local server is hosting the legacy workbench."), { code: "legacy_workbench" });
    }
    await openBrowser(result, this.settings().concurrency, options);
  }

  chooseWorkspace() {
    return chooseWorkspace();
  }

  discoverLocalSources(cwd?: string) {
    return discoverLocalSources(this.mergeOptions({ cwd, installHooks: false }), this.fx);
  }

  async up(overrides?: Partial<RsiUpOptions>): Promise<RsiUpResult> {
    const hasCustom = overrides !== undefined && Object.keys(overrides).length > 0;
    if (!hasCustom && this.upInFlight !== null) {
      return this.upInFlight;
    }
    const run = (async () => {
      const merged = this.mergeOptions(overrides);
      // A dedicated project runner has a different authorization flow. Never
      // fall back to the unmanaged launcher from a Penguin page.
      if (this.fx.env.RSI_LOCAL_PROJECT_ID || !merged.managed || merged.projectDriver) {
        throw new Error("A managed local workbench is required.");
      }
      const s = this.settings();
      const fxWithConcurrency: RsiStackEffects = {
        ...this.fx,
        env: {
          ...this.fx.env,
          ...(s.concurrency !== undefined
            ? { RSI_EXPERIMENT_CONCURRENCY: String(s.concurrency) }
            : {}),
        },
      };
      const leasePoll = this.settings().autoStart
        ? setInterval(() => { void this.holdAutoStartLease(); }, 50)
        : null;
      leasePoll?.unref?.();
      let result: RsiUpResult;
      try {
        result = await rsiUp(merged, fxWithConcurrency);
        if (
          merged.confirmedDiscovery && !result.ok &&
          !result.l3.healthy &&
          result.l3.status === "not_started" &&
          !result.l2.healthy &&
          result.l2.status === "not_started" &&
          typeof result.detail === "string" &&
          result.detail.includes("Stack identity could not be verified")
        ) {
          const recovered = await this.recoverStaleLockOrOrphanL2(merged);
          if (recovered) {
            result = await rsiUp(merged, fxWithConcurrency);
          }
        }
      } finally {
        if (leasePoll !== null) clearInterval(leasePoll);
      }
      await this.refreshStatus().catch(() => undefined);
      if (result.l3.healthy) await this.holdAutoStartLease();
      return result;
    })();
    if (!hasCustom) {
      this.upInFlight = run;
    }
    try {
      return await run;
    } finally {
      if (this.upInFlight === run) {
        this.upInFlight = null;
      }
    }
  }

  private async recoverStaleLockOrOrphanL2(opts: RsiUpOptions): Promise<boolean> {
    const l3Port = opts.l3Port ?? 7373;
    const l2Port = opts.l2Port ?? 7374;
    const l3Url = `http://127.0.0.1:${l3Port}`;
    const l2Url = `http://127.0.0.1:${l2Port}`;
    const l3DataDir =
      opts.l3DataDir ??
      (this.fx.env.RSI_SERVER_HOME?.trim() || path.join(this.fx.homedir(), ".penguin", "rsi-server"));

    const serverLockText = await this.fx.readTextFile(path.join(l3DataDir, "server.lock"));
    const serverLock = serverLockText ? parseServerLockPid(serverLockText) : null;
    if (serverLock !== null && this.fx.isPidAlive(serverLock.pid)) {
      return false;
    }
    const l3Probe = await probeLocalEndpoint(`${l3Url}/healthz`, this.fx);
    if (l3Probe !== "down") {
      return false;
    }

    const l2Probe = await probeLocalEndpoint(`${l2Url}/healthz`, this.fx);
    if (l2Probe !== "down" && l2Probe.service !== "rsi-adapter") {
      return false;
    }
    const l2RunningAdapter = l2Probe !== "down" && l2Probe.service === "rsi-adapter";

    const adapterBase = path.join(this.fx.homedir(), ".penguin", "rsi-adapter");
    const candidateDirs = new Set<string>();
    if (opts.l2StateDir) candidateDirs.add(opts.l2StateDir);
    if (opts.sourceId) candidateDirs.add(path.join(adapterBase, opts.sourceId));
    for (const id of KNOWN_ADAPTER_SOURCE_IDS) {
      candidateDirs.add(path.join(adapterBase, id));
    }

    let recovered = false;
    for (const dir of candidateDirs) {
      const lockPath = path.join(dir, "adapter.lock");
      const lockText = await this.fx.readTextFile(lockPath);
      if (lockText === null || lockText.trim() === "") continue;
      const parsed = parseAdapterLockFile(lockText);
      if (parsed === null) {
        await this.fx.writeFileAtomic(lockPath, "");
        recovered = true;
        continue;
      }

      const alive = this.fx.isPidAlive(parsed.pid);
      if (!alive) {
        await this.fx.writeFileAtomic(lockPath, "");
        recovered = true;
        continue;
      }

      const parentDead =
        parsed.parentPid !== undefined &&
        parsed.parentPid !== process.pid &&
        !this.fx.isPidAlive(parsed.parentPid);

      let credsL2Url: string | undefined;
      const credsText = await this.fx.readTextFile(path.join(dir, "local-credentials.json"));
      if (credsText) {
        try {
          const creds = JSON.parse(credsText) as { l2_url?: unknown };
          if (typeof creds.l2_url === "string") credsL2Url = creds.l2_url;
        } catch {
          credsL2Url = undefined;
        }
      }
      const credsMatchPort = credsL2Url === l2Url;
      const credsOtherPort = credsL2Url !== undefined && credsL2Url !== l2Url;

      if (!l2RunningAdapter) {
        // Nothing is listening on l2Port; clear stale lock unless credentials bind a different port.
        if (!credsOtherPort) {
          await this.fx.writeFileAtomic(lockPath, "");
          recovered = true;
        }
        continue;
      }

      // L3 is down and an rsi-adapter is holding l2Port. Stop only if credentials/parent confirm it is ours.
      if (credsMatchPort || parentDead) {
        const stopped = await stopPidWithFx(parsed.pid, this.fx);
        if (stopped) {
          await this.fx.writeFileAtomic(lockPath, "");
          recovered = true;
        }
      }
    }

    if (recovered && l2RunningAdapter) {
      const deadline = this.fx.now().getTime() + 2_000;
      while (this.fx.now().getTime() < deadline) {
        if ((await probeLocalEndpoint(`${l2Url}/healthz`, this.fx)) === "down") break;
        await this.fx.sleep(200);
      }
    }
    return recovered;
  }

  async status(overrides?: Partial<RsiUpOptions>): Promise<RsiStatusResult> {
    const generation = ++this.statusGeneration;
    // Settings, auto-start and browser launch only need service health.
    const result = await rsiStatus(this.mergeOptions({ ...overrides, panelOnly: true }), this.fx);
    const notice = await checkLocalDesktop(result, this.fx).catch(() => undefined);
    if (generation === this.statusGeneration) {
      this.cached = result;
      this.desktopNotice = notice;
    }
    return result;
  }

  workbenchNotice(l3Url = `http://127.0.0.1:${this.settings().l3Port}`) {
    if (this.desktopNotice && this.cached?.l3_url === l3Url && this.cached.l3.pid && this.fx.isPidAlive(this.cached.l3.pid)) {
      return this.desktopNotice;
    }
  }

  async localWorkbenchNotice(l3Url: string) {
    if (l3Url !== `http://127.0.0.1:${this.settings().l3Port}`) return;
    // The first overview can arrive while plugin setup is still checking the handoff.
    if (!this.cached) await (this.lastRefresh ?? this.refreshStatus()).catch(() => undefined);
    return this.workbenchNotice(l3Url);
  }

  async down(overrides?: Partial<RsiUpOptions>): Promise<RsiDownResult> {
    this.stopAutoStartLease(false);
    const result = await rsiDown(this.mergeOptions(overrides), this.fx);
    await this.refreshStatus().catch(() => undefined);
    if (this.settings().autoStart && this.cached?.l3.healthy) await this.holdAutoStartLease();
    return result;
  }

  acquireLease(clientId: string): void {
    this.queuePageLease(clientId, false);
  }

  releaseLease(clientId: string): void {
    this.queuePageLease(clientId, true);
  }

  private queuePageLease(clientId: string, release: boolean): void {
    // A slow heartbeat must not recreate a lease after its page has closed.
    const previous = this.pageLeaseUpdates.get(clientId) ?? Promise.resolve();
    const next = previous.then(() => this.forwardLeaseToL3(clientId, release));
    this.pageLeaseUpdates.set(clientId, next);
    void next.finally(() => {
      if (this.pageLeaseUpdates.get(clientId) === next) this.pageLeaseUpdates.delete(clientId);
    });
  }

  private async holdAutoStartLease(): Promise<void> {
    if (!this.settings().autoStart) {
      this.stopAutoStartLease(true);
      return;
    }
    if (this.autoStartLeaseTimer === null) {
      this.autoStartLeaseTimer = setInterval(() => {
        if (!this.settings().autoStart) {
          this.stopAutoStartLease(true);
          return;
        }
        void this.forwardLeaseToL3("autostart", false);
      }, 30_000);
      this.autoStartLeaseTimer.unref?.();
    }
    await this.forwardLeaseToL3("autostart", false);
  }

  private stopAutoStartLease(release: boolean): void {
    if (this.autoStartLeaseTimer !== null) {
      clearInterval(this.autoStartLeaseTimer);
      this.autoStartLeaseTimer = null;
    }
    if (release) void this.forwardLeaseToL3("autostart", true);
  }

  private async forwardLeaseToL3(clientId: string, release: boolean): Promise<void> {
    try {
      const s = this.settings();
      const l3Home =
        this.fx.env.RSI_SERVER_HOME?.trim() || path.join(this.fx.homedir(), ".penguin", "rsi-server");
      const handoffPath =
        this.fx.env.PENGUIN_RSI_HANDOFF_FILE?.trim() ||
        path.join(l3Home, "workbench-handoff.json");
      const l3Url = `http://127.0.0.1:${s.l3Port}`;
      const raw = await this.fx.readTextFile(handoffPath);
      const handoff = raw ? JSON.parse(raw) as { l3_url?: string; console_token?: string } : null;
      let token = handoff?.console_token && handoff.l3_url === l3Url ? handoff.console_token : "";
      // Auto-start must lease L3 before rsiUp writes the handoff; otherwise a short idle
      // timeout can stop the server while L2 is still starting.
      if (!token && clientId === "autostart") {
        token = (await this.fx.readTextFile(path.join(l3Home, "admin-token")))?.trim() ?? "";
      }
      if (!token) return;
      await this.fx.fetch(`${l3Url}/stack/${release ? "release" : "heartbeat"}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        redirect: "error",
        body: JSON.stringify({ clientId: `penguin:${clientId}` }),
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // Non-fatal when L3 is not running yet.
    }
  }

  async importBenchmarkDir(
    dir: string,
    opts?: BenchmarkImportOptions,
  ): Promise<BenchmarkImportResult> {
    return importBenchmarkDir(dir, opts ?? {}, {
      fetch: this.fx.fetch,
      readTextFile: this.fx.readTextFile,
      env: this.fx.env,
    });
  }

  async readSession(
    sourceId: string,
    sessionId: string,
    opts?: SessionReadOptions,
  ): Promise<SessionReadResult> {
    return readSession(sourceId, sessionId, opts ?? {}, {
      fetch: this.fx.fetch,
      readTextFile: this.fx.readTextFile,
      env: this.fx.env,
      homedir: this.fx.homedir,
    });
  }

  cachedStatus(): RsiStatusResult | null {
    return this.cached;
  }

  refreshStatus(): Promise<RsiStatusResult> {
    this.lastRefresh = this.status();
    return this.lastRefresh;
  }

  startInBackgroundIfNeeded(): void {
    if (this.settings().autoStart) {
      void this.up().catch(() => {
        // Status card and CLI surface errors; boot must not fail.
      });
      return;
    }
    void this.refreshStatus().catch(() => {});
  }

  /**
   * After settings save: auto-start when `autoStart` was just enabled, otherwise refresh cache.
   */
  async handleSaved(): Promise<void> {
    const s = this.settings();
    const wasAutoStart = this.lastAutoStart;
    const becameAutoStart = s.autoStart && !wasAutoStart;
    this.lastAutoStart = s.autoStart;

    if (!s.autoStart && wasAutoStart) this.stopAutoStartLease(true);

    if (becameAutoStart) {
      const live = await this.status();
      const running = live.l3.healthy || live.l2.healthy;
      if (!running) {
        void this.up().catch(() => {});
        return;
      }
    }
    if (s.autoStart) await this.holdAutoStartLease();
    await this.refreshStatus();
  }
}

const servicesByConfig = new WeakMap<RsiWorkbenchConfigReader, RsiStackService>();

export function stackServiceFor(config: RsiWorkbenchConfigReader): RsiStackService {
  let svc = servicesByConfig.get(config);
  if (!svc) {
    svc = new RsiStackService(config);
    servicesByConfig.set(config, svc);
  }
  (globalThis as Record<string, unknown>).__PENGUIN_RSI_WORKBENCH_STACK__ = svc;
  return svc;
}
