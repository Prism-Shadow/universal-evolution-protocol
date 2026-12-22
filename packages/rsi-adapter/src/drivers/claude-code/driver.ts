/**
 * Claude Code driver: list and pull `projects/<dir>/<session>.jsonl`, resolve
 * `<config>/skills`, install Stop / SessionEnd hooks in user settings.json, and run
 * `claude -p` only inside a probed Docker image.
 */
import { existsSync } from "node:fs";
import type {
  HarnessCapabilities,
  RsiErrorPhase,
  SessionSnapshot,
  TraceListItem,
  TracesListResponse,
  TracesPullResponse,
} from "@prismshadow/rsi-protocol";
import { HOOK_EVENTS, RsiError } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { CaptureQueue } from "../../queue/capture.js";
import { reconstructPushPayload } from "../../queue/deliver.js";
import type { QueueStore } from "../../queue/store.js";
import type {
  HarnessDriver,
  ListTracesArgs,
  PullTraceArgs,
  RevisionAssigner,
  TargetRoots,
} from "../types.js";
import type { EvalRunner } from "../codex/eval-runner.js";
import type { ClaudeHooks } from "./hooks.js";
import { normalizeClaudeTranscript } from "./normalize.js";
import { claudeSkillsDir } from "./paths.js";
import {
  claudeFileState,
  discoverClaudeSessions,
  readClaudeTranscript,
  type ClaudeSessionFile,
} from "./transcript.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export interface ClaudeCodeDriverOptions {
  config: AdapterConfig;
  db: AdapterDatabase;
  hooks?: ClaudeHooks;
  evalRunner?: EvalRunner;
  /** True only when an image named by the operator was probed in Docker. */
  evalAvailable: boolean;
  capture?: CaptureQueue;
}

export class ClaudeCodeDriver implements HarnessDriver {
  readonly harnessType = "claude_code" as const;
  readonly backgroundDiscovery = true;
  private readonly capture: CaptureQueue;

  constructor(private readonly options: ClaudeCodeDriverOptions) {
    this.capture = options.capture ?? new CaptureQueue(options.db.queue);
  }

  capabilities(): HarnessCapabilities {
    const { hooks, evalRunner, evalAvailable } = this.options;
    return {
      traces: { list: true, pull: true, push: true, source_replay: true },
      skills: {
        pull: true,
        push: true,
        rollback: true,
        needs_manual_approval: false,
        scopes: [],
        writable: true,
      },
      hooks:
        hooks === undefined
          ? { install: false, events: [] }
          : { install: true, events: [...HOOK_EVENTS] },
      eval: { run: evalAvailable && evalRunner !== undefined },
    };
  }

  async listTraces(req: ListTracesArgs): Promise<TracesListResponse> {
    const page = pageOf(req.page, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = pageOf(req.page_size, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    if (req.workspace !== undefined && typeof req.workspace !== "string") {
      throw new RsiError("invalid_request", "workspace must be a string.", { phase: "pull_traces" });
    }
    const sessions = await discoverClaudeSessions(this.options.config.claudeConfigDir);
    const filtered =
      req.workspace === undefined
        ? sessions
        : await filterWorkspace(sessions, req.workspace);
    const from = (page - 1) * pageSize;
    const items = filtered.slice(from, from + pageSize);
    const listed: TraceListItem[] = items.map((item) => ({
      session_id: item.sessionId,
      source_id: this.options.config.sourceId,
      harness_type: "claude_code",
      status: "unknown",
      started_at: new Date(item.mtimeMs).toISOString(),
      source_updated_at: new Date(item.mtimeMs).toISOString(),
    }));
    return {
      sessions: listed,
      page,
      page_size: pageSize,
      has_more: from + pageSize < filtered.length,
    };
  }

  async pullTrace(req: PullTraceArgs, _assignRevision: RevisionAssigner): Promise<TracesPullResponse> {
    const { config, db } = this.options;
    if (typeof req.session_id !== "string" || req.session_id === "") {
      throw new RsiError("invalid_request", "session_id is required.", { phase: "pull_traces" });
    }
    // A cached snapshot is valid only for the same transcript version and visibility policy.
    const cacheKey = (version: string) => version + ":" + JSON.stringify(config.visibility);
    const existing = db.queue.getSession(config.sourceId, req.session_id);
    if (existing !== null && existsSync(existing.rolloutPath)) {
      const state = await claudeFileState(existing.rolloutPath);
      if (state !== null && state.size === existing.byteOffset && cacheKey(state.identity) === existing.fileIdentity) {
        const snapshot = snapshotOf(db.queue, config.sourceId, req.session_id);
        if (snapshot !== null) return { snapshot };
      }
    }
    const sessions = await discoverClaudeSessions(config.claudeConfigDir);
    const session = sessions.find((item) => item.sessionId === req.session_id);
    if (session === undefined) {
      throw new RsiError("session_not_found", `No Claude Code transcript for session ${req.session_id}.`, {
        phase: "pull_traces",
      });
    }
    const read = await readClaudeTranscript(session.filePath);
    const normalized = normalizeClaudeTranscript(read.entries, session.sessionId, {
      droppedLines: read.droppedLines,
      tornTail: read.tornTail,
    });
    const startedAt = normalized.startedAt ?? new Date(session.mtimeMs).toISOString();
    const updatedAt = normalized.updatedAt ?? new Date(session.mtimeMs).toISOString();
    const visibility = { ...normalized.visibility };
    for (const domain of Object.keys(visibility) as (keyof typeof visibility)[]) {
      if (config.visibility[domain] !== "available") visibility[domain] = config.visibility[domain];
    }
    const result = await this.capture.captureSession({
      sourceId: config.sourceId,
      sessionId: session.sessionId,
      harnessType: "claude_code",
      ...(normalized.harnessVersion !== undefined ? { harnessVersion: normalized.harnessVersion } : {}),
      normalization: "normalized",
      ...(normalized.workspace !== undefined ? { workspace: normalized.workspace } : {}),
      childSessions: normalized.childSessions,
      startedAt,
      startedAtSource: "transcript",
      updatedAt,
      status: "unknown",
      visibility,
      gaps: normalized.gaps,
      ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
      integrity: { dropped_lines: normalized.droppedLines, torn_tail: normalized.tornTail },
      homeRef: config.claudeConfigDir,
      rolloutPath: session.filePath,
      fileIdentity: cacheKey(read.identity),
      byteOffset: read.byteOffset,
      records: normalized.records,
      captureState: "active",
    });
    if (result.status === "quota_halted") {
      throw new RsiError(
        "not_synced_yet",
        `Capture is paused (${result.reason}); the session will sync after the queue drains.`,
        { phase: "pull_traces" },
      );
    }
    const snapshot = snapshotOf(db.queue, config.sourceId, session.sessionId);
    if (snapshot === null) {
      throw new RsiError("source_unavailable", "The captured revision is not readable.", {
        phase: "pull_traces",
      });
    }
    return { snapshot };
  }

  async resolveSkillsDir(_agentId: string, _phase: RsiErrorPhase): Promise<string> {
    return claudeSkillsDir(this.options.config.claudeConfigDir);
  }

  async resolveTargetRoots(_agentId: string, _scope: string, _phase: RsiErrorPhase): Promise<TargetRoots> {
    return { skillsDir: claudeSkillsDir(this.options.config.claudeConfigDir) };
  }

  get hooks(): ClaudeHooks | undefined {
    return this.options.hooks;
  }

  evalRun(body: unknown) {
    const runner = this.options.evalRunner;
    if (runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", { phase: "eval" });
    }
    return runner.run(body);
  }

  evalJob(jobId: string) {
    const runner = this.options.evalRunner;
    if (runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", { phase: "eval" });
    }
    return runner.job(jobId);
  }
}

async function filterWorkspace(sessions: ClaudeSessionFile[], workspace: string): Promise<ClaudeSessionFile[]> {
  const matched: ClaudeSessionFile[] = [];
  for (const session of sessions) {
    const read = await readClaudeTranscript(session.filePath);
    const hit = read.entries.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as { cwd?: unknown }).cwd === workspace,
    );
    if (hit) matched.push(session);
  }
  return matched;
}

function pageOf(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RsiError("invalid_request", "page fields must be positive integers.", { phase: "pull_traces" });
  }
  return value;
}

function snapshotOf(queue: QueueStore, sourceId: string, sessionId: string): SessionSnapshot | null {
  const latest = queue.getLatestRevision(sourceId, sessionId);
  if (latest === null) return null;
  const payload = reconstructPushPayload(queue, { ...latest, mode: "snapshot", baseRevision: null });
  return payload.mode === "snapshot" ? payload.snapshot : null;
}
