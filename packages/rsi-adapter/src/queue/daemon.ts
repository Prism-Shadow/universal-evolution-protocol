import { RsiError, type ConnectionSummary } from "@prismshadow/rsi-protocol";
import type { HarnessDriver, RevisionAssigner } from "../drivers/types.js";
import { bindingAllowsPush } from "../push/policy.js";
import { CaptureQueue } from "./capture.js";
import { deliverPendingRevisions } from "./deliver.js";
import { DEFAULT_SPOOL_SCAN_LIMIT, ingestSpoolFiles } from "./spool.js";
import type { QueueStore, SpoolEventRow } from "./store.js";

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_DISCOVERY_INTERVAL_MS = 3_000;
const MAX_DISCOVERY_PAGE_SIZE = 5;
const ACTIVE_SESSION_WINDOW_MS = 60 * 60 * 1_000;
const ACTIVE_RECHECK_INTERVAL_MS = 30_000;

interface DiscoveryCursor {
  page: number;
  lastRecheckMs?: number;
  recheck?: boolean;
}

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
  const discovery: DiscoveryCursor = { page: 1 };
  let closed = false;
  const discoveryIntervalMs = opts.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS;
  const tick = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (inFlight !== null) return inFlight;
    const nowMs = (opts.now ?? (() => new Date()))().getTime();
    const shouldDiscover =
      lastDiscoveryAtMs === null || nowMs - lastDiscoveryAtMs >= discoveryIntervalMs;
    if (shouldDiscover) lastDiscoveryAtMs = nowMs;
    inFlight = runCaptureDeliveryTick(opts, shouldDiscover, () => closed, discovery).finally(() => {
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
  discovery: DiscoveryCursor = { page: 1 },
): Promise<void> {
  try {
    await captureDeliveryTick(opts, discoverActive, discovery, isClosed);
  } catch (err) {
    // A transient filesystem or database error must not become an unhandled rejection.
    opts.onError?.(err);
  }
}

async function captureDeliveryTick(
  opts: CaptureDeliveryLoopOptions,
  discoverActive: boolean,
  discovery: DiscoveryCursor,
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
  const push = !opts.driver.project && caps.push && bindingAllowsPush(opts.connection, opts.driver.harnessType);
  const queue = new CaptureQueue(opts.queue, { now: opts.now });
  async function capture(sessionId: string) {
    // File-backed drivers own their capture queue. Native database drivers
    // allocate pull revisions via the callback and return a filtered snapshot.
    let allocated: number | undefined;
    const { snapshot } = await opts.driver.pullTrace({ session_id: sessionId }, (id, content, metadata) => {
      if (id !== sessionId) throw new Error("Mismatched capture session");
      allocated = opts.assignRevision(id, content, metadata);
      return allocated;
    });
    if (allocated === undefined || !push || !opts.ingestToken || !opts.serverUrl || isClosed?.()) return;
    if (snapshot.source_id !== opts.sourceId || snapshot.session_id !== sessionId ||
        snapshot.harness_type !== opts.driver.harnessType || snapshot.revision !== allocated) {
      throw new Error("Mismatched capture identity");
    }
    const result = await queue.captureSession({
      sourceId: opts.sourceId, sessionId, minimumRevision: allocated,
      harnessType: snapshot.harness_type, harnessVersion: snapshot.harness_version,
      normalization: snapshot.normalization, title: snapshot.title, workspace: snapshot.workspace,
      parentSessionId: snapshot.parent_session_id, forkedFromId: snapshot.forked_from_id,
      childSessions: snapshot.child_sessions, startedAt: snapshot.started_at,
      startedAtSource: snapshot.started_at_source, updatedAt: snapshot.updated_at,
      endedAt: snapshot.ended_at, status: snapshot.status, visibility: snapshot.visibility,
      gaps: snapshot.gaps, activeSkills: snapshot.active_skills, skillEvidence: snapshot.skill_evidence,
      integrity: snapshot.integrity, records: snapshot.records,
      // Native snapshots do not have a resumable file cursor. Never queue local paths.
      homeRef: "", rolloutPath: "", byteOffset: 0, fileIdentity: null,
    });
    if (result.status === "quota_halted") throw new Error("Capture quota reached");
  }
  if (caps.pull && push) {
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
        await capture(sessionId);
        if (isClosed?.()) return;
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

    // A pull-only binding never grants permission to discover or push sessions in the background.
    if (discoverActive && !isClosed?.() && opts.driver.backgroundDiscovery === true && caps.list) {
      try {
        const nowMs = (opts.now ?? (() => new Date()))().getTime();
        const cutoff = nowMs - ACTIVE_SESSION_WINDOW_MS;
        const pageSize = Math.min(opts.discoveryPageSize ?? MAX_DISCOVERY_PAGE_SIZE, MAX_DISCOVERY_PAGE_SIZE);
        const page = discovery.page;
        discovery.page = 1;
        const listed = await opts.driver.listTraces({ page, page_size: pageSize });
        const items = listed.sessions.slice(0, pageSize);
        // A late part, a completed transcript tail or a child may not touch the
        // parent's index time. Periodically re-read one whole active sweep, still
        // one page per pass. The queue compares the filtered digests before sending.
        if (page === 1) {
          const last = discovery.lastRecheckMs;
          discovery.recheck = last === undefined || nowMs < last || nowMs - last >= ACTIVE_RECHECK_INTERVAL_MS;
          if (discovery.recheck) discovery.lastRecheckMs = nowMs;
        }
        // Drivers sort newest first. Walk one page per pass, including timestamp
        // ties, and start a fresh sweep after the active window or a list change.
        const last = items.at(-1);
        if (listed.has_more && last && Date.parse(last.source_updated_at) >= cutoff) {
          discovery.page = page + 1;
        }
        for (const item of items) {
          if (isClosed?.()) return;
          if (pulledSessions.has(item.session_id)) continue;
          if (item.source_id !== opts.sourceId || item.harness_type !== opts.driver.harnessType) {
            opts.onError?.(new Error("Mismatched discovery identity"));
            continue;
          }
          if (!(Date.parse(item.source_updated_at) >= cutoff)) continue;
          const existing = opts.queue.getSession(opts.sourceId, item.session_id);
          if (!discovery.recheck && existing?.updatedAt === item.source_updated_at) continue;
          try {
            await capture(item.session_id);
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

  if (!push || isClosed?.() || opts.serverUrl === undefined || opts.ingestToken === undefined) return;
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
