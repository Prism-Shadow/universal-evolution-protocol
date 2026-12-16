/**
 * OpenCode driver: list and pull sessions from `opencode.db`, and resolve the global skills
 * directory OpenCode searches (`<config>/skills`).
 *
 * Hooks stay off. OpenCode's in-process session hooks are prompt, context, compaction,
 * generate, title, model and HTTP hooks, retry, and tool execute hooks. None of them is a
 * session-end hook. Session completion is an event-stream type (`session.idle`,
 * `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`).
 * The published event schema names those types and leaves `data` as an untyped object, so a
 * plugin cannot be written without guessing where the session id sits. `eval.run` is true only
 * when an isolated backend was probed.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  filterSnapshotByVisibility,
  RsiError,
  type EvalJob,
  type EvalJobAccepted,
  type EvalRunResult,
  type HarnessCapabilities,
  type RsiErrorPhase,
  type SessionSnapshot,
  type SessionStatus,
  type TraceListItem,
  type TracesListResponse,
  type TracesPullResponse,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import type { EvalRunner } from "../codex/eval-runner.js";
import type {
  HarnessDriver,
  ListTracesArgs,
  PullTraceArgs,
  RevisionAssigner,
  TargetRoots,
} from "../types.js";
import { normalizeOpenCodeSession } from "./normalize.js";
import {
  findOpenCodeSession,
  listChildSessionIds,
  listOpenCodeMessages,
  listOpenCodeParts,
  listOpenCodeSessions,
  openOpenCodeDb,
  type OpenCodeSessionRow,
} from "./reader.js";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SESSION_RECORDS = 50_000;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const PHASE = "pull_traces" as const;

const CAPABILITIES: HarnessCapabilities = {
  traces: { list: true, pull: true, push: true, source_replay: false },
  skills: {
    pull: true,
    push: true,
    rollback: true,
    needs_manual_approval: false,
    scopes: [],
    writable: true,
  },
  hooks: { install: false, events: [] },
  eval: { run: false },
};

export interface OpenCodeDriverOptions {
  /** Resolved database file. Null when OpenCode is configured for `:memory:`. */
  dbPath: string | null;
  skillsDir: string;
  sourceId: string;
  harnessVersion?: string;
  visibility: VisibilityMap;
  evalRunner?: EvalRunner;
  /** True only when an execution backend this build implements was probed successfully. */
  evalAvailable?: boolean;
}

type Obj = Record<string, unknown>;

export class OpenCodeDriver implements HarnessDriver {
  readonly harnessType = "opencode" as const;
  readonly harnessVersion?: string;
  private db: DatabaseSync | null = null;

  constructor(private readonly options: OpenCodeDriverOptions) {
    this.harnessVersion = options.harnessVersion;
  }

  capabilities(): HarnessCapabilities {
    const evalRun = this.options.evalAvailable === true && this.options.evalRunner !== undefined;
    return { ...CAPABILITIES, eval: { run: evalRun } };
  }

  async listTraces(req: ListTracesArgs): Promise<TracesListResponse> {
    const body = req as Obj;
    const page = intField(body, "page", 1, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = intField(body, "page_size", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    if (body.workspace !== undefined && typeof body.workspace !== "string") {
      throw invalid("workspace must be a string.");
    }
    const db = this.database();
    const rows = db === null ? [] : listOpenCodeSessions(db);
    const items = rows
      .filter((row) => body.workspace === undefined || row.directory === body.workspace)
      .map((row): TraceListItem => ({
        session_id: row.id,
        source_id: this.options.sourceId,
        harness_type: "opencode",
        status: statusOf(row),
        started_at: iso(row.timeCreated),
        source_updated_at: iso(row.timeUpdated),
        ...(row.parentId !== null ? { parent_session_id: row.parentId } : {}),
        ...(row.directory !== "" ? { workspace: row.directory } : {}),
      }))
      .sort(
        (a, b) =>
          compareText(b.source_updated_at, a.source_updated_at) ||
          compareText(a.session_id, b.session_id),
      );
    const from = (page - 1) * pageSize;
    return {
      sessions: items.slice(from, from + pageSize),
      page,
      page_size: pageSize,
      has_more: from + pageSize < items.length,
    };
  }

  async pullTrace(req: PullTraceArgs, assignRevision: RevisionAssigner): Promise<TracesPullResponse> {
    const body = req as unknown as Obj;
    if (typeof body.session_id !== "string" || !SESSION_ID.test(body.session_id)) {
      throw invalid("session_id must be a non-empty session id.");
    }
    if (body.include_raw_path !== undefined && typeof body.include_raw_path !== "boolean") {
      throw invalid("include_raw_path must be a boolean.");
    }
    const sessionId = body.session_id;
    const notFound = () =>
      new RsiError("session_not_found", "This source has no such Session.", { phase: PHASE });
    const db = this.database();
    if (db === null) throw notFound();
    const row = findOpenCodeSession(db, sessionId);
    if (row === null) throw notFound();

    let messages;
    let parts;
    let childIds: string[];
    try {
      messages = listOpenCodeMessages(db, sessionId);
      parts = listOpenCodeParts(db, sessionId);
      childIds = listChildSessionIds(db, sessionId);
    } catch (error) {
      throw new RsiError("source_unavailable", "The OpenCode database could not be read.", {
        phase: PHASE,
        details: { message: error instanceof Error ? error.message : String(error) },
      });
    }

    const normalized = normalizeOpenCodeSession({ session: row, messages, parts, childIds });
    if (normalized.records.length > MAX_SESSION_RECORDS) {
      throw new RsiError("payload_too_large", "This Session is beyond what one pull may carry.", {
        phase: PHASE,
        details: { limit: MAX_SESSION_RECORDS },
      });
    }
    const bytes = Buffer.byteLength(JSON.stringify(normalized.records), "utf8");
    if (bytes > MAX_SESSION_BYTES) {
      throw new RsiError("payload_too_large", "This Session is beyond what one pull may carry.", {
        phase: PHASE,
        details: { limit_bytes: MAX_SESSION_BYTES },
      });
    }

    const visibility = mergeVisibility(this.options.visibility, normalized.visibility);
    const raw =
      body.include_raw_path === true &&
      this.options.dbPath !== null &&
      (visibility.raw_log === "available" || visibility.raw_log === "partial");
    const version = this.harnessVersion ?? (row.version !== "" ? row.version : undefined);
    const snapshot: SessionSnapshot = {
      session_id: row.id,
      source_id: this.options.sourceId,
      harness_type: "opencode",
      ...(version !== undefined ? { harness_version: version } : {}),
      normalization: "normalized",
      ...(row.directory !== "" ? { workspace: row.directory } : {}),
      ...(row.parentId !== null ? { parent_session_id: row.parentId } : {}),
      ...(row.forkSessionId !== null ? { forked_from_id: row.forkSessionId } : {}),
      child_sessions: normalized.childSessions,
      started_at: iso(row.timeCreated),
      started_at_source: "opencode.db",
      updated_at: iso(row.timeUpdated),
      status: statusOf(row),
      revision: 1,
      visibility,
      ...(normalized.gaps.length > 0 ? { gaps: normalized.gaps } : {}),
      ...(normalized.activeSkills.length > 0 ? { active_skills: normalized.activeSkills } : {}),
      integrity: { dropped_lines: normalized.dropped, torn_tail: false },
      ...(raw && this.options.dbPath !== null ? { raw_path: [this.options.dbPath] } : {}),
      records: normalized.records,
      content_sha256: "",
      metadata_sha256: "",
    };
    const filtered = filterSnapshotByVisibility(snapshot);
    const revision = assignRevision(sessionId, filtered.content_sha256, filtered.metadata_sha256);
    return { snapshot: { ...filtered, revision } };
  }

  async resolveSkillsDir(_agentId: string, _phase: RsiErrorPhase): Promise<string> {
    return this.options.skillsDir;
  }

  async resolveTargetRoots(
    _agentId: string,
    _scope: string,
    _phase: RsiErrorPhase,
  ): Promise<TargetRoots> {
    return { skillsDir: this.options.skillsDir };
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  evalRun(body: unknown): Promise<EvalRunResult | EvalJobAccepted> {
    const runner = this.options.evalRunner;
    if (runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", { phase: "eval" });
    }
    return runner.run(body);
  }

  evalJob(jobId: string): Promise<EvalJob> {
    const runner = this.options.evalRunner;
    if (runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", { phase: "eval" });
    }
    return runner.job(jobId);
  }

  private database(): DatabaseSync | null {
    if (this.db !== null) return this.db;
    const opened = openOpenCodeDb(this.options.dbPath);
    if (opened !== null) this.db = opened;
    return opened;
  }
}

/**
 * Busy after the last idle timestamp means a turn is in progress. A recorded idle time means
 * the session is idle. `time_archived` is a listing flag, not a confirmed end state, so it
 * does not change this.
 */
function statusOf(row: OpenCodeSessionRow): SessionStatus {
  if (row.timeBusy !== null && (row.timeIdle === null || row.timeBusy > row.timeIdle)) return "running";
  if (row.timeIdle !== null) return "idle";
  return "unknown";
}

function mergeVisibility(configured: VisibilityMap, derived: VisibilityMap): VisibilityMap {
  const merged = { ...derived };
  (Object.keys(configured) as (keyof VisibilityMap)[]).forEach((domain) => {
    if (configured[domain] !== "available") merged[domain] = configured[domain];
  });
  return merged;
}

function iso(ms: number): string {
  if (!Number.isFinite(ms)) return new Date(0).toISOString();
  return new Date(ms).toISOString();
}

function intField(body: Obj, key: string, fallback: number, min: number, max: number): number {
  const value = body[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function invalid(message: string): RsiError {
  return new RsiError("invalid_request", message, { phase: PHASE });
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
