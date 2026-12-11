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

export class RsiStackService implements RsiWorkbenchStack {
  private readonly fx: RsiStackEffects;
  private cached: RsiStatusResult | null = null;
  private lastAutoStart = false;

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
      serverBin: resolveBundledBinary("server"),
      adapterBin: resolveBundledBinary("adapter"),
      watchParentPid: process.pid,
    };
  }

  mergeOptions(overrides?: Partial<RsiUpOptions>): RsiUpOptions {
    return { ...this.defaultUpOptions(), ...overrides };
  }

  async up(overrides?: Partial<RsiUpOptions>): Promise<RsiUpResult> {
    const result = await rsiUp(this.mergeOptions(overrides), this.fx);
    await this.refreshStatus();
    return result;
  }

  async status(overrides?: Partial<RsiUpOptions>): Promise<RsiStatusResult> {
    const result = await rsiStatus(this.mergeOptions(overrides), this.fx);
    this.cached = result;
    return result;
  }

  async down(overrides?: Partial<RsiUpOptions>): Promise<RsiDownResult> {
    const result = await rsiDown(this.mergeOptions(overrides), this.fx);
    await this.refreshStatus();
    return result;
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
  return svc;
}