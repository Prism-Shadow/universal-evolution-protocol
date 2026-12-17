import { ConsoleError } from "../http/console-auth.js";

/** Only the dedicated loopback launcher supplies a project binding. */
export interface LocalBinding {
  instance: string;
  projectId: string;
  sourceId: string;
  name: string;
  idleMs: number;
}

export function localBinding(env: NodeJS.ProcessEnv): LocalBinding | undefined {
  const instance = env.RSI_LOCAL_PROJECT_INSTANCE;
  if (!instance) return undefined;
  const projectId = env.RSI_LOCAL_PROJECT_ID ?? "";
  const sourceId = env.RSI_LOCAL_PROJECT_SOURCE ?? "";
  const idleMs = Number(env.RSI_PROJECT_IDLE_MS ?? 600_000);
  if (!/^tree_[a-f0-9]{32}$/.test(projectId) || !/^codex-[a-f0-9]{24}$/.test(sourceId) ||
      !/^[a-f0-9-]{36}$/.test(instance) || !Number.isSafeInteger(idleMs) || idleMs < 1000) {
    throw new Error("Invalid local service binding.");
  }
  return { instance, projectId, sourceId, name: env.RSI_LOCAL_PROJECT_NAME ?? "", idleMs };
}

export class ProjectLifetime {
  private lastUsed: number;
  private pending = 0;
  private stopping = false;

  constructor(
    readonly binding: LocalBinding,
    private busy: () => boolean,
    readonly runtime: { runner: string; provider: string; model_id: string; codex_version?: string; revision: string; endpoint?: string; ready?: boolean },
    private clock = Date.now,
  ) {
    this.lastUsed = this.clock();
  }

  async use<T>(work: () => Promise<T>) {
    if (this.stopping) throw new ConsoleError(409, "project_stopping", "Project services are stopping.");
    this.pending++;
    try { return await work(); }
    finally {
      this.pending--;
      this.lastUsed = this.clock();
    }
  }

  requestStop() {
    if (this.pending > 1 || this.busy()) {
      throw new ConsoleError(409, "project_busy", "Wait for active work to finish or pause it first.");
    }
    this.stopping = true;
  }

  readyToExit(): boolean {
    if (this.pending || this.busy()) {
      this.lastUsed = this.clock();
      return false;
    }
    if (this.clock() - this.lastUsed >= this.binding.idleMs) this.stopping = true;
    return this.stopping;
  }
}
