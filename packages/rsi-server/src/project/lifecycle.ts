import { ConsoleError } from "../http/console-auth.js";

export const DEFAULT_IDLE_MS = 10 * 60_000;
export const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
export const DEFAULT_RELEASE_GRACE_MS = 5_000;

export interface LocalBinding {
  instance: string;
  projectId: string;
  sourceId: string;
  name: string;
  idleMs: number;
}

export interface LifetimeRuntime {
  runner: string;
  provider: string;
  model_id: string;
  codex_version?: string;
  revision: string;
  endpoint?: string;
  ready?: boolean;
}

export interface LifetimeOptions {
  leaseTtlMs?: number;
  releaseGraceMs?: number;
  sharedStack?: boolean;
}

const VALID_PROJECT_SOURCE_RE =
  /^(?:codex-[a-f0-9]{24}|(?:codex|claude_code|opencode|penguin):[a-z0-9][a-z0-9._-]*:[a-f0-9]{6,24})$/;

export function localBinding(env: NodeJS.ProcessEnv): LocalBinding | undefined {
  const instance = env.RSI_LOCAL_PROJECT_INSTANCE;
  if (!instance) return undefined;
  const projectId = env.RSI_LOCAL_PROJECT_ID ?? "";
  const sourceId = env.RSI_LOCAL_PROJECT_SOURCE ?? "";
  const idleMs = Number(env.RSI_PROJECT_IDLE_MS ?? DEFAULT_IDLE_MS);
  if (
    !/^tree_[a-f0-9]{32}$/.test(projectId) ||
    !VALID_PROJECT_SOURCE_RE.test(sourceId) ||
    !/^[a-f0-9-]{36}$/.test(instance) ||
    !Number.isSafeInteger(idleMs) ||
    idleMs < 1000
  ) {
    throw new Error("Invalid local service binding.");
  }
  return { instance, projectId, sourceId, name: env.RSI_LOCAL_PROJECT_NAME ?? "", idleMs };
}

export class ProjectLifetime {
  private lastUsed: number;
  private lastCliAt: number | null = null;
  private lastBusyAt: number | null = null;
  private pending = 0;
  private stopping: "idle" | "requested" | null = null;
  private everHadLease = false;
  private releaseGraceUntil: number | null = null;
  private readonly activeLeases = new Map<string, number>();
  private readonly activeBindings = new Set<string>();
  private readonly leaseTtlMs: number;
  private readonly releaseGraceMs: number;
  private readonly sharedStack: boolean;

  constructor(
    readonly binding: LocalBinding,
    private busy: () => boolean,
    readonly runtime: LifetimeRuntime,
    private clock: () => number = Date.now,
    options: LifetimeOptions = {},
  ) {
    this.lastUsed = this.clock();
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.releaseGraceMs = options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS;
    this.sharedStack = options.sharedStack ?? false;
    if (binding.sourceId) {
      this.activeBindings.add(binding.sourceId);
    }
  }

  private sweepLeases(now: number): void {
    let latestExpiredAt: number | null = null;
    for (const [id, expiresAt] of this.activeLeases) {
      if (now >= expiresAt) {
        this.activeLeases.delete(id);
        if (latestExpiredAt === null || expiresAt > latestExpiredAt) {
          latestExpiredAt = expiresAt;
        }
      }
    }
    if (latestExpiredAt !== null && this.activeLeases.size === 0 && this.releaseGraceUntil === null) {
      this.releaseGraceUntil = latestExpiredAt + this.releaseGraceMs;
    }
  }

  acquireLease(clientId: string): boolean {
    const id = clientId.trim();
    if (!id || (!this.sharedStack && this.stopping === "requested")) return false;
    const now = this.clock();
    this.sweepLeases(now);
    this.everHadLease = true;
    this.releaseGraceUntil = null;
    this.stopping = null;
    this.activeLeases.set(id, now + this.leaseTtlMs);
    return true;
  }

  releaseLease(clientId: string): void {
    const id = clientId.trim();
    if (!id) return;
    const now = this.clock();
    this.sweepLeases(now);
    const existed = this.activeLeases.delete(id);
    if (existed && this.activeLeases.size === 0 && this.releaseGraceUntil === null) {
      this.releaseGraceUntil = now + this.releaseGraceMs;
    }
  }

  lease(clientId: string, release = false): boolean {
    if (!release) return this.acquireLease(clientId);
    this.releaseLease(clientId);
    return true;
  }

  activeLeaseCount(): number {
    this.sweepLeases(this.clock());
    return this.activeLeases.size;
  }

  hasEverHadLease(): boolean {
    return this.everHadLease;
  }

  registerBinding(bindingId: string): void {
    const id = bindingId.trim();
    if (!id) return;
    this.activeBindings.add(id);
  }

  releaseBinding(bindingId: string): boolean {
    return this.activeBindings.delete(bindingId.trim());
  }

  activeBindingCount(): number {
    return this.activeBindings.size;
  }

  touchCli(): void {
    const now = this.clock();
    this.lastUsed = now;
    this.lastCliAt = now;
  }

  markBusyCompleted(): void {
    const now = this.clock();
    this.lastUsed = now;
    this.lastBusyAt = now;
  }

  async use<T>(work: () => Promise<T>, opts?: { cli?: boolean }): Promise<T> {
    if (this.stopping) {
      throw new ConsoleError(409, "project_stopping", "Project services are stopping.");
    }
    this.pending++;
    try {
      return await work();
    } finally {
      this.pending--;
      const now = this.clock();
      this.lastUsed = now;
      if (opts?.cli !== false) {
        this.lastCliAt = now;
      }
    }
  }

  requestStop(bindingId?: string): boolean {
    if (this.pending > 1 || this.busy()) {
      throw new ConsoleError(409, "project_busy", "Wait for active work to finish or pause it first.");
    }
    if (this.sharedStack) {
      if (bindingId !== undefined) {
        this.activeBindings.delete(bindingId.trim());
      } else if (this.binding.sourceId) {
        this.activeBindings.delete(this.binding.sourceId);
      }
      if (this.activeBindings.size > 0 || this.activeLeaseCount() > 0) {
        return false;
      }
    } else {
      if (bindingId !== undefined) this.activeBindings.delete(bindingId.trim());
      // An accepted dedicated project stop owns this instance. A late page
      // heartbeat may reverse an idle exit, but cannot cancel that command.
      this.activeLeases.clear();
    }
    this.stopping = "requested";
    return true;
  }

  readyToExit(): boolean {
    const now = this.clock();
    this.sweepLeases(now);
    if (this.pending > 0 || this.busy()) {
      this.lastUsed = now;
      this.lastBusyAt = now;
      return false;
    }
    if (this.stopping) {
      return true;
    }
    if (this.activeLeases.size > 0) {
      return false;
    }
    const cliActive = this.lastCliAt !== null && now - this.lastCliAt < this.binding.idleMs;
    const busyActive = this.lastBusyAt !== null && now - this.lastBusyAt < this.binding.idleMs;
    if (cliActive || busyActive) {
      return false;
    }
    if (this.everHadLease) {
      if (this.releaseGraceUntil !== null && now >= this.releaseGraceUntil) {
        this.stopping = "idle";
        return true;
      }
      return false;
    }
    if (now - this.lastUsed >= this.binding.idleMs) {
      this.stopping = "idle";
      return true;
    }
    return false;
  }
}

export { ProjectLifetime as ServerLifetime };
