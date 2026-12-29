export interface RunEventRecord {
  seq: number;
  event: string;
  ts: string;
  data: Record<string, unknown>;
}

interface Subscriber {
  afterSeq: number;
  send: (ev: RunEventRecord) => void;
  close: () => void;
}

export interface RunEventBusOptions {
  maxTerminalRuns?: number;
}

const DEFAULT_MAX_TERMINAL_RUNS = 256;

export class RunEventBus {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly history = new Map<string, RunEventRecord[]>();
  private readonly terminal = new Set<string>();
  private readonly terminalOrder: string[] = [];
  private readonly maxTerminalRuns: number;

  constructor(options: RunEventBusOptions = {}) {
    this.maxTerminalRuns = options.maxTerminalRuns ?? DEFAULT_MAX_TERMINAL_RUNS;
  }

  resume(runId: string, saved: RunEventRecord[]): void {
    this.history.set(runId, [...saved]);
    this.terminal.delete(runId);
  }

  emit(runId: string, event: string, data: Record<string, unknown>, ts: string): RunEventRecord {
    const list = this.history.get(runId) ?? [];
    const record: RunEventRecord = { seq: list.length + 1, event, ts, data };
    list.push(record);
    this.history.set(runId, list);

    const subs = this.subscribers.get(runId);
    if (subs !== undefined) {
      for (const sub of [...subs]) {
        if (record.seq > sub.afterSeq) sub.send(record);
      }
    }
    return record;
  }

  complete(runId: string): void {
    if (!this.terminal.has(runId)) {
      this.terminal.add(runId);
      this.terminalOrder.push(runId);
      while (this.terminalOrder.length > this.maxTerminalRuns) {
        this.evict(this.terminalOrder.shift()!);
      }
    }
    const subs = this.subscribers.get(runId);
    if (subs !== undefined) {
      for (const sub of [...subs]) sub.close();
      this.subscribers.delete(runId);
    }
  }

  private evict(runId: string): void {
    this.terminal.delete(runId);
    this.history.delete(runId);
    const subs = this.subscribers.get(runId);
    if (subs !== undefined) {
      for (const sub of [...subs]) sub.close();
      this.subscribers.delete(runId);
    }
  }

  subscribe(args: {
    runId: string;
    initialEvents?: readonly RunEventRecord[];
    alreadyTerminal?: boolean;
    afterSeq?: number;
    onEvent: (ev: RunEventRecord) => void;
    onClose: () => void;
  }): () => void {
    const afterSeq = args.afterSeq ?? 0;
    const terminal = args.alreadyTerminal === true || this.terminal.has(args.runId);
    const known = this.history.get(args.runId) ?? args.initialEvents ?? [];
    // A terminal replay is served from the caller's copy; retaining it would bypass the cap.
    if (!terminal && !this.history.has(args.runId) && known.length > 0) {
      this.history.set(args.runId, [...known]);
    }

    for (const ev of known) {
      if (ev.seq > afterSeq) args.onEvent(ev);
    }

    if (terminal) {
      args.onClose();
      return () => undefined;
    }

    const sub: Subscriber = {
      afterSeq: Math.max(afterSeq, known.at(-1)?.seq ?? 0),
      send: args.onEvent,
      close: args.onClose,
    };
    let set = this.subscribers.get(args.runId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(args.runId, set);
    }
    set.add(sub);

    return () => {
      set.delete(sub);
      if (set.size === 0) this.subscribers.delete(args.runId);
    };
  }

  closeAll(): void {
    for (const subs of this.subscribers.values()) {
      for (const sub of [...subs]) sub.close();
    }
    this.subscribers.clear();
  }
}

export function formatSseEvent(ev: RunEventRecord): string {
  return `id: ${ev.seq}\nevent: ${ev.event}\ndata: ${JSON.stringify({ ...ev.data, ts: ev.ts })}\n\n`;
}

const PROGRESS_EVENTS = new Set([
  "trial.recorded", "run.pause_requested", "run.started", "run.paused", "run.resumed", "run.cancelled", "stage.started", "case.completed", "stage.completed",
  "model.retry", "diagnostic.retry", "run.completed", "run.failed",
]);

export function formatProgressEvent(ev: RunEventRecord): string {
  if (!PROGRESS_EVENTS.has(ev.event)) return "";
  const { stage, side, gate_status, round_status } = ev.data;
  const data: Record<string, unknown> = {};
  const progress = ev.data.trial_progress as Record<string, unknown> | undefined;
  if (progress) {
    const fields = ["scored", "planned", "max_trials", "invalid", "interrupted", "unconfirmed", "retry_trials"];
    if (fields.every(k => Number.isSafeInteger(progress[k]) && Number(progress[k]) >= 0)) {
      data.trial_progress = Object.fromEntries(fields.map(k => [k, progress[k]]));
    }
  }
  if (ev.data.attempt === 1 || ev.data.attempt === 2) data.attempt = ev.data.attempt;
  if (typeof stage === "string" && ["auto", "diagnose_eval", "diagnose", "propose", "holdout_eval"].includes(stage)) {
    data.stage = stage;
  }
  if (side === "baseline" || side === "candidate") data.side = side;
  if (gate_status === "approved" || gate_status === "rejected") data.gate_status = gate_status;
  if (round_status === "no_change" || round_status === "diagnosis_only") data.round_status = round_status;
  return formatSseEvent({ ...ev, data });
}
