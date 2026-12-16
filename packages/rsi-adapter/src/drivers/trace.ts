import {
  filterSnapshotByVisibility,
  RsiError,
  type SessionSnapshot,
  type TraceListItem,
  type TracesPullResponse,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import { MAX_SESSION_BYTES, MAX_SESSION_RECORDS } from "../queue/capture.js";
import type { HarnessDriver, RevisionAssigner } from "./types.js";

export type TraceSummary = Pick<
  TraceListItem,
  "session_id" | "status" | "started_at" | "source_updated_at"
>;
export type TraceData = Pick<
  SessionSnapshot,
  "started_at" | "started_at_source" | "updated_at" | "status" | "records" | "gaps"
>;

export interface TraceAdapter {
  id: string;
  version: string;
  visibility: VisibilityMap;
  /** Pages start at 1. Return at most pageSize entries in stable order. */
  list(query: { page: number; pageSize: number; workspace?: string }): Promise<{
    sessions: TraceSummary[];
    hasMore: boolean;
  }>;
  /** Return null when the session is missing. Treat the ID as untrusted input. */
  read(sessionId: string): Promise<TraceData | null>;
}

function invalid(message: string): never {
  throw new RsiError("invalid_request", message, { phase: "pull_traces" });
}

function validSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function createTraceDriver(adapter: TraceAdapter, sourceId: string): HarnessDriver {
  const identity = { source_id: sourceId, harness_type: "custom" as const };
  const inFlight = new Map<string, Promise<TracesPullResponse>>();

  async function load(session_id: string, assignRevision: RevisionAssigner) {
    const data = await adapter.read(session_id);
    if (!data) {
      throw new RsiError("session_not_found", "Unknown session.", { phase: "pull_traces" });
    }
    // Project explicit fields so private native metadata never reaches the response.
    const { started_at, started_at_source, updated_at, status, records, gaps } = data;
    const snapshot = filterSnapshotByVisibility({
      ...identity,
      session_id,
      started_at,
      started_at_source,
      updated_at,
      status,
      gaps,
      records: records.filter(({ origin, payload }) =>
        !origin?.length && !("type" in payload && payload.type.startsWith("partial_")),
      ),
      normalization: "normalized",
      visibility: adapter.visibility,
      revision: 1,
      content_sha256: "",
      metadata_sha256: "",
    });
    if (
      snapshot.records.length > MAX_SESSION_RECORDS ||
      Buffer.byteLength(JSON.stringify(snapshot.records)) > MAX_SESSION_BYTES
    ) {
      throw new RsiError("payload_too_large", "Session exceeds pull limits.", { phase: "pull_traces" });
    }
    snapshot.revision = assignRevision(session_id, snapshot.content_sha256, snapshot.metadata_sha256);
    return { snapshot };
  }

  return {
    harnessType: "custom",
    adapterInfo: { version: "1", id: adapter.id, implementation_version: adapter.version },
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
      if (!Number.isSafeInteger(page) || page < 1) invalid("Invalid page.");
      if (!Number.isInteger(page_size) || page_size < 1 || page_size > 200) invalid("Invalid page_size.");
      if (workspace !== undefined && typeof workspace !== "string") invalid("Invalid workspace.");
      const { sessions, hasMore } = await adapter.list({ page, pageSize: page_size, workspace });
      if (
        typeof hasMore !== "boolean" ||
        !Array.isArray(sessions) ||
        sessions.length > page_size ||
        sessions.some((s) => !validSessionId(s.session_id))
      ) {
        throw new RsiError("source_unavailable", "Invalid session page.", { phase: "pull_traces" });
      }
      return {
        page, page_size, has_more: hasMore,
        sessions: sessions.map(({ session_id, status, started_at, source_updated_at }) => ({
          ...identity, session_id, status, started_at, source_updated_at,
        })),
      };
    },
    async pullTrace({ session_id }, assignRevision) {
      if (!validSessionId(session_id)) invalid("Invalid session_id.");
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
