import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  importBenchmarkDir,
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
    ...overrides,
    resolveBinary: (kind) => ({
      command: nodeBin,
      prefixArgs: [kind === "server" ? serverBin : adapterBin],
    }),
  };
}

const LEASE_TTL_MS = 10 * 60_000;
const LEASE_SWEEP_MS = 30_000;
const RELEASE_GRACE_MS = 5_000;
const ORPHAN_STOP_TIMEOUT_MS = 5_000;
const KNOWN_ADAPTER_SOURCE_IDS = [
  "codex-local",
  "penguin-local",
  "claude_code-local",
  "opencode-local",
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
  private lastAutoStart = false;
  private upInFlight: Promise<RsiUpResult> | null = null;
  private readonly activeLeases = new Map<string, number>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;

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
      installHooks: false,
      serverBin: resolveBundledBinary("server"),
      adapterBin: resolveBundledBinary("adapter"),
      watchParentPid: process.pid,
    };
  }

  mergeOptions(overrides?: Partial<RsiUpOptions>): RsiUpOptions {
    return { ...this.defaultUpOptions(), ...overrides };
  }

  async up(overrides?: Partial<RsiUpOptions>): Promise<RsiUpResult> {
    const hasCustom = overrides !== undefined && Object.keys(overrides).length > 0;
    if (!hasCustom && this.upInFlight !== null) {
      return this.upInFlight;
    }
    const run = (async () => {
      const merged = this.mergeOptions(overrides);
      let result = await rsiUp(merged, this.fx);
      if (
        !result.ok &&
        !result.l3.healthy &&
        result.l3.status === "not_started" &&
        !result.l2.healthy &&
        result.l2.status === "not_started" &&
        typeof result.detail === "string" &&
        result.detail.includes("Stack identity could not be verified")
      ) {
        const recovered = await this.recoverStaleLockOrOrphanL2(merged);
        if (recovered) {
          result = await rsiUp(merged, this.fx);
        }
      }
      await this.refreshStatus().catch(() => undefined);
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
    const result = await rsiStatus(this.mergeOptions(overrides), this.fx);
    this.cached = result;
    return result;
  }

  async down(overrides?: Partial<RsiUpOptions>): Promise<RsiDownResult> {
    const result = await rsiDown(this.mergeOptions(overrides), this.fx);
    await this.refreshStatus().catch(() => undefined);
    return result;
  }

  acquireLease(clientId: string): void {
    const id = clientId.trim();
    if (!id) return;
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.activeLeases.set(id, Date.now() + LEASE_TTL_MS);
    if (this.sweepTimer === null) {
      this.sweepTimer = setInterval(() => {
        this.sweepExpiredLeases();
      }, LEASE_SWEEP_MS);
      this.sweepTimer.unref?.();
    }
  }

  releaseLease(clientId: string): void {
    const id = clientId.trim();
    if (!id) return;
    this.activeLeases.delete(id);
    if (this.activeLeases.size === 0) {
      this.scheduleIdleShutdown();
    }
  }

  private sweepExpiredLeases(): void {
    const now = Date.now();
    for (const [id, expiresAt] of this.activeLeases) {
      if (now >= expiresAt) {
        this.activeLeases.delete(id);
      }
    }
    if (this.activeLeases.size === 0) {
      if (this.sweepTimer !== null) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
      this.scheduleIdleShutdown();
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.settings().autoStart) return;
    if (this.releaseTimer !== null) return;
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (this.activeLeases.size === 0 && !this.settings().autoStart) {
        if (this.upInFlight !== null) {
          this.scheduleIdleShutdown();
          return;
        }
        void this.hasRunningExperiment()
          .then((busy) => {
            if (this.activeLeases.size > 0 || this.settings().autoStart) return;
            if (busy || this.upInFlight !== null) {
              this.scheduleIdleShutdown();
              return;
            }
            return this.down();
          })
          .catch(() => {});
      }
    }, RELEASE_GRACE_MS);
    this.releaseTimer.unref?.();
  }

  private async hasRunningExperiment(): Promise<boolean> {
    try {
      const s = this.settings();
      const l3Home =
        this.fx.env.RSI_SERVER_HOME?.trim() || path.join(this.fx.homedir(), ".penguin", "rsi-server");
      const handoffPath =
        this.fx.env.PENGUIN_RSI_HANDOFF_FILE?.trim() ||
        path.join(l3Home, "workbench-handoff.json");
      const raw = await this.fx.readTextFile(handoffPath);
      if (!raw) return false;
      const handoff = JSON.parse(raw) as { l3_url?: string; console_token?: string };
      const l3Url = handoff.l3_url || `http://127.0.0.1:${s.l3Port}`;
      if (!handoff.console_token) return false;
      const res = await this.fx.fetch(`${l3Url}/console/v1/experiments`, {
        headers: { authorization: `Bearer ${handoff.console_token}` },
        signal: AbortSignal.timeout(2_500),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as {
        experiments?: Array<{ status?: string; active_run_id?: string | null }>;
      };
      return Boolean(
        body.experiments?.some(
          (exp) =>
            exp.status === "running" ||
            exp.status === "queued" ||
            (typeof exp.active_run_id === "string" && exp.active_run_id.length > 0),
        ),
      );
    } catch {
      return false;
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

  cachedStatus(): RsiStatusResult | null {
    return this.cached;
  }

  async refreshStatus(): Promise<RsiStatusResult> {
    return this.status();
  }

  /**
   * Called from plugin boot: starts the stack when `autoStart` is enabled, or adopts any
   * already-running orphan L3/L2 processes so they bind to this host's `process.pid` lifecycle.
   */
  startInBackgroundIfNeeded(): void {
    if (this.settings().autoStart) {
      void this.up().catch(() => {
        // Status card and CLI surface errors; boot must not fail.
      });
      return;
    }
    void this.status()
      .then((live) => {
        if (live.l3.healthy || live.l2.healthy) {
          return this.up();
        }
        return undefined;
      })
      .catch(() => {
        // Non-fatal on boot.
      });
  }

  /**
   * After settings save: auto-start when `autoStart` was just enabled, otherwise refresh cache.
   */
  async handleSaved(): Promise<void> {
    const s = this.settings();
    const becameAutoStart = s.autoStart && !this.lastAutoStart;
    this.lastAutoStart = s.autoStart;

    if (becameAutoStart) {
      const live = await this.status();
      const running = live.l3.healthy || live.l2.healthy;
      if (!running) {
        void this.up().catch(() => {});
        return;
      }
    }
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