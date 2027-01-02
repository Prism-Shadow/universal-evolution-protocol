import { isPartialPayload } from "@prismshadow/amsp/records";
import {
  DOMAIN_NAMES,
  DOMAIN_STATES,
  GAP_REASONS,
  filterSnapshotByVisibility,
  isKnownTraceRecord,
  RsiError,
  SESSION_STATUSES,
  type RsiErrorCode,
  type SessionSnapshot,
  type TraceListItem,
  type TracesPullResponse,
  type VisibilityGap,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import { MAX_SESSION_BYTES, MAX_SESSION_RECORDS } from "../queue/capture.js";
import { cleanSessionTitle } from "./title.js";
import { visibleTraceItem } from "./trace-visibility.js";
import type { HarnessDriver, RevisionAssigner } from "./types.js";

export type TraceSummary = Pick<
  TraceListItem,
  "session_id" | "status" | "started_at" | "source_updated_at" | "title"
>;
export type TraceData = Pick<
  SessionSnapshot,
  "started_at" | "started_at_source" | "updated_at" | "status" | "records" | "gaps" | "title"
>;

export interface TraceAdapter {
  id: string;
  version: string;
  /** Copied at startup. Restart the adapter to change the visibility policy. */
  visibility: VisibilityMap;
  /** Pages start at 1. Return at most pageSize entries in stable order. */
  list(query: { page: number; pageSize: number; workspace?: string }): Promise<{
    sessions: TraceSummary[];
    hasMore: boolean;
  }>;
  /** Return null when the session is missing. Treat the ID as untrusted input. */
  read(sessionId: string): Promise<TraceData | null>;
}

function traceError(code: RsiErrorCode, message: string): RsiError {
  return new RsiError(code, message, { phase: "pull_traces" });
}

function validSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

// Match the required strings and status accepted by L3 snapshot import.
function validHeader(status: TraceData["status"], ...fields: unknown[]): boolean {
  return (
    SESSION_STATUSES.includes(status) &&
    fields.every((field) => typeof field === "string" && field.length > 0 && field.length <= 512)
  );
}

function normalizeGap(gap: VisibilityGap): VisibilityGap {
  if (!DOMAIN_NAMES.includes(gap?.domain) || !GAP_REASONS.includes(gap.reason)) {
    throw traceError("source_unavailable", "Invalid visibility gap.");
  }
  const { domain, reason, detail } = gap;
  if (!detail) return { domain, reason };
  const { returned, total_known, lost_from, lost_to, note } = detail;
  return { domain, reason, detail: { returned, total_known, lost_from, lost_to, note } };
}

export function createTraceDriver(
  adapter: TraceAdapter,
  sourceId: string,
): HarnessDriver & { defaultVisibility: VisibilityMap; close(): void } {
  const { id, version, visibility: declared } = adapter;
  if (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()) {
    throw new Error("Adapter id and version are required.");
  }
  // Discovery and every pull must use the same five settings for this server's lifetime.
  const visibility = {} as VisibilityMap;
  for (const name of DOMAIN_NAMES) {
    const state = declared?.[name];
    if (!DOMAIN_STATES.includes(state)) {
      throw new Error("Declare visibility for all five trace domains.");
    }
    visibility[name] = state;
  }
  const identity = { source_id: sourceId, harness_type: "custom" as const };
  const inFlight = new Map<string, Promise<TracesPullResponse>>();
  let closed = false;

  async function load(session_id: string, assignRevision: RevisionAssigner) {
    const data = await adapter.read(session_id);
    // Closing the HTTP sockets does not cancel a third-party callback.
    if (closed) throw traceError("source_unavailable", "Adapter closed.");
    if (data === null) throw traceError("session_not_found", "Unknown session.");
    // Only return the declared metadata, even if the native source has extra fields.
    const { started_at, started_at_source, updated_at, status, records, gaps, title } = data ?? {};
    if (!validHeader(status, started_at, started_at_source, updated_at) ||
        (title !== undefined && typeof title !== "string") ||
        !Array.isArray(records) || (gaps !== undefined && !Array.isArray(gaps))) {
      throw traceError("source_unavailable", "Invalid session data.");
    }
    const cleanTitle = cleanSessionTitle(title);
    const snapshot = filterSnapshotByVisibility({
      ...identity,
      session_id,
      ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
      started_at,
      started_at_source,
      updated_at,
      status,
      gaps: gaps?.map(normalizeGap),
      records: records.flatMap((record) => {
        if (!isKnownTraceRecord(record) || !record.timestamp || typeof record.timestamp !== "string") {
          throw traceError("source_unavailable", "Invalid trace record.");
        }
        const { origin, timestamp, type, payload } = record;
        if (origin !== undefined && (!Array.isArray(origin) || origin.length)) return [];
        if (isPartialPayload(payload)) return [];
        return [{ timestamp, type, payload }];
      }),
      normalization: "normalized",
      visibility,
      revision: 1,
      content_sha256: "",
      metadata_sha256: "",
    });
    if (
      snapshot.records.length > MAX_SESSION_RECORDS ||
      Buffer.byteLength(JSON.stringify(snapshot.records)) > MAX_SESSION_BYTES
    ) {
      throw traceError("payload_too_large", "Session exceeds pull limits.");
    }
    // The callback may keep appending to native records after this read resolves.
    const sealed = structuredClone(snapshot);
    sealed.revision = assignRevision(session_id, sealed.content_sha256, sealed.metadata_sha256);
    return { snapshot: sealed };
  }

  return {
    defaultVisibility: Object.freeze(visibility),
    close() {
      closed = true;
    },
    harnessType: "custom",
    adapterInfo: { version: "1", id, implementation_version: version },
    capabilities: () => ({
      traces: { list: true, pull: true, push: false, source_replay: false },
      skills: {
        pull: false, push: false, rollback: false, writable: false,
        scopes: [], needs_manual_approval: false,
      },
      hooks: { install: false, events: [] },
      eval: { run: false },
    }),
    async listTraces({ page = 1, page_size = 50, workspace }) {
      if (!Number.isSafeInteger(page) || page < 1) {
        throw traceError("invalid_request", "Invalid page.");
      }
      if (!Number.isInteger(page_size) || page_size < 1 || page_size > 200) {
        throw traceError("invalid_request", "Invalid page_size.");
      }
      if (workspace !== undefined && typeof workspace !== "string") {
        throw traceError("invalid_request", "Invalid workspace.");
      }
      const result = await adapter.list({ page, pageSize: page_size, workspace });
      const { sessions, hasMore } = result ?? {};
      if (typeof hasMore !== "boolean" || !Array.isArray(sessions) || sessions.length > page_size) {
        throw traceError("source_unavailable", "Invalid session page.");
      }
      return {
        page, page_size, has_more: hasMore,
        sessions: Array.from(sessions, (entry) => {
          const { session_id, status, started_at, source_updated_at, title } = entry ?? {};
          if (!validSessionId(session_id) ||
              !validHeader(status, started_at, source_updated_at) ||
              (title !== undefined && typeof title !== "string")) {
            throw traceError("source_unavailable", "Invalid session summary.");
          }
          const cleanTitle = cleanSessionTitle(title);
          return visibleTraceItem({
            ...identity,
            session_id,
            status,
            started_at,
            source_updated_at,
            ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
          }, visibility);
        }),
      };
    },
    async pullTrace({ session_id }, assignRevision) {
      if (!validSessionId(session_id)) throw traceError("invalid_request", "Invalid session_id.");
      // Overlapping reads must not assign a newer revision to a slower, older result.
      const pending = inFlight.get(session_id);
      if (pending) return pending;
      const pull = load(session_id, assignRevision).finally(() => inFlight.delete(session_id));
      inFlight.set(session_id, pull);
      return pull;
    },
    async resolveSkillsDir() {
      throw new RsiError("unsupported_capability", "Trace-only source.", { phase: "skills" });
    },
  };
}
