import { RsiError, type ConnectionSummary } from "@prismshadow/rsi-protocol";
import type { HarnessDriver, RevisionAssigner } from "../drivers/types.js";
import { deliverPendingRevisions } from "./deliver.js";
import { DEFAULT_SPOOL_SCAN_LIMIT, ingestSpoolFiles } from "./spool.js";
import type { QueueStore, SpoolEventRow } from "./store.js";

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_DISCOVERY_INTERVAL_MS = 3_000;
const DEFAULT_DISCOVERY_PAGE_SIZE = 5;
const ACTIVE_NEW_SESSION_WINDOW_MS = 60 * 60 * 1_000;

export interface CaptureDeliveryLoopOptions {
  queue: QueueStore;
  driver: HarnessDriver;
  sourceId: string;
  stateDir: string;
  assignRevision: RevisionAssigner;
  serverUrl?: string;
  ingestToken?: string;
  connection?: ConnectionSummary;
  intervalMs?: number;
  discoveryIntervalMs?: number;
  discoveryPageSize?: number;
  now?: () => Date;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  onError?: (err: unknown) => void;
}

export interface CaptureDeliveryLoop {
  tick: () => Promise<void>;
  close: () => Promise<void>;
}

export function startCaptureDeliveryLoop(opts: CaptureDeliveryLoopOptions): CaptureDeliveryLoop {
  let inFlight: Promise<void> | null = null;
  let lastDiscoveryAtMs: number | null = null;
  let closed = false;
  const discoveryIntervalMs = opts.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS;
  const tick = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (inFlight !== null) return inFlight;
    const nowMs = (opts.now ?? (() => new Date()))().getTime();
    const shouldDiscover =
      lastDiscoveryAtMs === null || nowMs - lastDiscoveryAtMs >= discoveryIntervalMs;
    if (shouldDiscover) lastDiscoveryAtMs = nowMs;
    inFlight = runCaptureDeliveryTick(opts, shouldDiscover, () => closed).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  const timer = setInterval(() => {
    void tick();
  }, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref();
  return {
    tick,
    close: async () => {
      closed = true;
      clearInterval(timer);
      if (inFlight !== null) await inFlight;
    },
  };
}

/** One spool-ingest → capture → delivery pass; exported so tests can drive it deterministically. */
export async function runCaptureDeliveryTick(
  opts: CaptureDeliveryLoopOptions,
  discoverActive = true,
  isClosed?: () => boolean,
): Promise<void> {
  try {
    await captureDeliveryTick(opts, discoverActive, isClosed);
  } catch (err) {
    // A transient filesystem or database error must not become an unhandled rejection.
    opts.onError?.(err);
  }
}

async function captureDeliveryTick(
  opts: CaptureDeliveryLoopOptions,
  discoverActive: boolean,
  isClosed?: () => boolean,
): Promise<void> {
  if (isClosed?.()) return;
  try {
    ingestSpoolFiles({ queue: opts.queue, sourceId: opts.sourceId, stateDir: opts.stateDir });
  } catch (err) {
    // A bad spool file or database error must not stop delivery of already-queued revisions.
    opts.onError?.(err);
  }

  const caps = opts.driver.capabilities().traces;
  if (caps.pull) {
    const events = opts.queue.listPendingSpoolEvents(opts.sourceId, DEFAULT_SPOOL_SCAN_LIMIT);
    const nowIso = (opts.now ?? (() => new Date()))().toISOString();
    const bySession = new Map<string, SpoolEventRow[]>();
    for (const event of events) {
      if (event.sessionId === null) {
        opts.queue.markSpoolConsumed(event.eventId, nowIso);
        continue;
      }
      const group = bySession.get(event.sessionId) ?? [];
      group.push(event);
      bySession.set(event.sessionId, group);
    }

    const pulledSessions = new Set<string>();
    for (const [sessionId, group] of bySession) {
      if (isClosed?.()) return;
      try {
        await opts.driver.pullTrace({ session_id: sessionId }, opts.assignRevision);
        pulledSessions.add(sessionId);
        for (const event of group) opts.queue.markSpoolConsumed(event.eventId, nowIso);
      } catch (err) {
        if (err instanceof RsiError && err.code === "session_not_found") {
          // Ephemeral or deleted sessions with no rollout file on disk will never succeed via
          // spool retry; mark consumed so they do not stall the queue or flood logs every second.
          for (const event of group) opts.queue.markSpoolConsumed(event.eventId, nowIso);
          continue;
        }
        opts.onError?.(err);
      }
    }

    // List sessions whose transcripts grow between Stop and SessionEnd. The driver opts in
    // with backgroundDiscovery; Codex keeps doing so, and a harness that does not stays pull-only.
    if (discoverActive && !isClosed?.() && opts.driver.backgroundDiscovery === true && caps.list) {
      try {
        const nowMs = (opts.now ?? (() => new Date()))().getTime();
        const listed = await opts.driver.listTraces({
          page: 1,
          page_size: opts.discoveryPageSize ?? DEFAULT_DISCOVERY_PAGE_SIZE,
        });
        for (const item of listed.sessions) {
          if (isClosed?.()) return;
          if (pulledSessions.has(item.session_id)) continue;
          const existing = opts.queue.getSession(opts.sourceId, item.session_id);
          if (existing !== null) {
            if (
              item.source_updated_at !== undefined &&
              existing.updatedAt === item.source_updated_at
            ) {
              continue;
            }
          } else if (item.source_updated_at !== undefined) {
            const updatedMs = Date.parse(item.source_updated_at);
            if (Number.isFinite(updatedMs) && nowMs - updatedMs > ACTIVE_NEW_SESSION_WINDOW_MS) {
              continue;
            }
          }
          try {
            await opts.driver.pullTrace({ session_id: item.session_id }, opts.assignRevision);
          } catch (err) {
            if (err instanceof RsiError && err.code === "session_not_found") continue;
            opts.onError?.(err);
          }
        }
      } catch (err) {
        opts.onError?.(err);
      }
    }
  }

  if (isClosed?.() || opts.serverUrl === undefined || opts.ingestToken === undefined) return;
  try {
    await deliverPendingRevisions({
      queue: opts.queue,
      sourceId: opts.sourceId,
      serverUrl: opts.serverUrl,
      ingestToken: opts.ingestToken,
      ...(opts.connection !== undefined ? { connection: opts.connection } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    });
  } catch (err) {
    opts.onError?.(err);
  }
}
