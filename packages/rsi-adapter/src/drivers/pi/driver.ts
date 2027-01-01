/**
 * Pi driver: read session JSONL files under the agent sessions directory and resolve skills.
 * Hooks and eval stay off. Preview pull does not allocate a revision.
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
import { RsiError } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { CaptureQueue, previewSessionSnapshot } from "../../queue/capture.js";
import { reconstructPushPayload } from "../../queue/deliver.js";
import type { QueueStore } from "../../queue/store.js";
import type {
  HarnessDriver,
  ListTracesArgs,
  PullTraceArgs,
  RevisionAssigner,
  TargetRoots,
} from "../types.js";
import { matchesWorkspaceFilter, WorktreeProject } from "../codex/project.js";
import { normalizePiTranscript } from "./normalize.js";
import { piStudentRuntime } from "./settings.js";
import { discoverPiSessions, readPiTranscript } from "./transcript.js";
import { probePiVersion } from "./version.js";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export interface PiDriverOptions {
  config: AdapterConfig;
  db: AdapterDatabase;
  capture?: CaptureQueue;
}

export class PiDriver implements HarnessDriver {
  readonly harnessType = "pi" as const;
  readonly supportsPreviewPull = true;
  readonly backgroundDiscovery: boolean;
  readonly project?: WorktreeProject;
  private readonly capture: CaptureQueue;
  private probedVersion?: string;

  get targetScopes() {
    return this.project?.scopes();
  }

  constructor(private readonly options: PiDriverOptions) {
    if (options.config.projectRoot) {
      this.project = new WorktreeProject(options.config.projectRoot, options.config, options.db);
    }
    this.backgroundDiscovery = !this.project && options.config.backgroundCapture !== false;
    this.capture = options.capture ?? new CaptureQueue(options.db.queue);
  }

  get harnessVersion() {
    return this.options.config.harnessVersion ?? this.probedVersion;
  }

  async ensureHarnessVersion() {
    if (this.options.config.harnessVersion !== undefined) return this.options.config.harnessVersion;
    if (this.probedVersion !== undefined) return this.probedVersion;
    this.probedVersion = await probePiVersion();
    return this.probedVersion;
  }

  async studentRuntime() {
    return piStudentRuntime(this.options.config.piAgentDir);
  }

  capabilities(): HarnessCapabilities {
    const { config } = this.options;
    const tracesEnabled = !this.project || config.managed === true;
    const pushEnabled =
      !this.project && (config.connectionModes === undefined || config.connectionModes.includes("push"));
    return {
      traces: {
        list: tracesEnabled,
        pull: tracesEnabled,
        push: pushEnabled,
        source_replay: tracesEnabled,
      },
      skills: {
        pull: !this.project,
        push: !this.project,
        rollback: !this.project,
        needs_manual_approval: !!this.project,
        scopes: this.project?.scopes() ?? [],
        writable: !this.project,
      },
      hooks: { install: false, events: [] },
      eval: { run: false },
    };
  }

  async listTraces(req: ListTracesArgs): Promise<TracesListResponse> {
    if (this.project && !this.options.config.managed) {
      throw new RsiError("unsupported_capability", "Use the project catalog.", { phase: "pull_traces" });
    }
    const page = pageOf(req.page, 1);
    const pageSize = pageOf(req.page_size, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    let sessions = await discoverPiSessions(this.options.config.piAgentDir);
    if (this.project) {
      sessions = sessions.filter(
        (item) => item.cwd !== null && this.project!.containsWorkspace(item.cwd),
      );
    }
    if (req.workspace !== undefined) {
      sessions = sessions.filter(
        (item) => item.cwd !== null && matchesWorkspaceFilter(req.workspace!, item.cwd),
      );
    }
    const from = (page - 1) * pageSize;
    const slice = sessions.slice(from, from + pageSize);
    const listed: TraceListItem[] = slice.map((item) => ({
      session_id: item.sessionId,
      source_id: this.options.config.sourceId,
      harness_type: "pi",
      status: "unknown",
      started_at: item.startedAt ?? new Date(item.mtimeMs).toISOString(),
      source_updated_at: new Date(item.mtimeMs).toISOString(),
      ...(item.cwd !== null ? { workspace: item.cwd } : {}),
    }));
    return {
      sessions: listed,
      page,
      page_size: pageSize,
      has_more: from + pageSize < sessions.length,
    };
  }

  async pullTrace(req: PullTraceArgs, _assignRevision: RevisionAssigner): Promise<TracesPullResponse> {
    const { config, db } = this.options;
    const isPreview =
      req.preview === true ||
      Boolean(this.project) ||
      (config.managed === true && !config.backgroundCapture);
    if (this.project && !config.managed && req.preview !== true) {
      throw new RsiError("unsupported_capability", "Use project excerpts.", { phase: "pull_traces" });
    }
    if (typeof req.session_id !== "string" || !SESSION_ID.test(req.session_id)) {
      throw new RsiError("invalid_request", "session_id is required.", { phase: "pull_traces" });
    }
    const sessions = await discoverPiSessions(config.piAgentDir);
    const session = sessions.find((item) => item.sessionId === req.session_id);
    if (session === undefined) {
      throw new RsiError("session_not_found", `No Pi transcript for session ${req.session_id}.`, {
        phase: "pull_traces",
      });
    }
    if (this.project && (session.cwd === null || !this.project.containsWorkspace(session.cwd))) {
      throw new RsiError("session_not_found", `No Pi transcript for session ${req.session_id}.`, {
        phase: "pull_traces",
      });
    }
    let read;
    try {
      read = await readPiTranscript(session.filePath);
    } catch (error) {
      if ((error as { code?: string }).code === "payload_too_large") {
        throw new RsiError("payload_too_large", "This Session is beyond what one pull may carry.", {
          phase: "pull_traces",
        });
      }
      throw new RsiError("source_unavailable", "The Pi transcript could not be read.", {
        phase: "pull_traces",
      });
    }
    if (this.project && (read.droppedLines > 0 || read.tornTail)) {
      throw new RsiError("session_not_found", `No Pi transcript for session ${req.session_id}.`, {
        phase: "pull_traces",
      });
    }
    const normalized = normalizePiTranscript(read.entries, session.sessionId, {
      droppedLines: read.droppedLines,
      tornTail: read.tornTail,
    });
    const visibility = { ...normalized.visibility };
    for (const domain of Object.keys(visibility) as (keyof typeof visibility)[]) {
      if (config.visibility[domain] !== "available") visibility[domain] = config.visibility[domain];
    }
    const startedAt = normalized.startedAt ?? new Date(session.mtimeMs).toISOString();
    const updatedAt = normalized.updatedAt ?? new Date(session.mtimeMs).toISOString();
    const payload = {
      sourceId: config.sourceId,
      sessionId: session.sessionId,
      harnessType: "pi" as const,
      ...(this.harnessVersion !== undefined ? { harnessVersion: this.harnessVersion } : {}),
      normalization: "normalized" as const,
      ...(normalized.title !== undefined ? { title: normalized.title } : {}),
      ...(normalized.workspace !== undefined ? { workspace: normalized.workspace } : {}),
      startedAt,
      startedAtSource: "transcript",
      updatedAt,
      status: normalized.status,
      visibility,
      gaps: normalized.gaps,
      ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
      ...(normalized.skillEvidence !== undefined ? { skillEvidence: normalized.skillEvidence } : {}),
      integrity: { dropped_lines: normalized.droppedLines, torn_tail: normalized.tornTail },
      homeRef: config.piAgentDir,
      rolloutPath: session.filePath,
      fileIdentity: session.identity,
      byteOffset: read.byteOffset,
      records: normalized.records,
    };
    if (isPreview) return { snapshot: previewSessionSnapshot(payload) };
    const result = await this.capture.captureSession({ ...payload, captureState: "active" });
    if (result.status === "quota_halted") {
      throw new RsiError("not_synced_yet", `Capture is paused (${result.reason}).`, {
        phase: "pull_traces",
      });
    }
    const snapshot = snapshotOf(db.queue, config.sourceId, session.sessionId);
    if (snapshot === null) {
      throw new RsiError("source_unavailable", "The captured revision is not readable.", {
        phase: "pull_traces",
      });
    }
    return { snapshot };
  }

  async resolveSkillsDir(_agentId: string, phase: RsiErrorPhase): Promise<string> {
    if (this.project) {
      throw new RsiError("unsupported_capability", "Use scoped Skill targets.", { phase });
    }
    return `${this.options.config.piAgentDir}/skills`;
  }

  async resolveTargetRoots(agentId: string, scope: string, phase: RsiErrorPhase): Promise<TargetRoots> {
    if (this.project) {
      if (agentId !== (this.options.config.agentId ?? "default_agent")) {
        throw new RsiError("permission_denied", "Agent is not bound to this project.", { phase });
      }
      return { skillsDir: this.project.skillsDir(scope) };
    }
    return { skillsDir: `${this.options.config.piAgentDir}/skills` };
  }
}

function pageOf(value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RsiError("invalid_request", "page fields must be positive integers.", {
      phase: "pull_traces",
    });
  }
  return value;
}

function snapshotOf(queue: QueueStore, sourceId: string, sessionId: string): SessionSnapshot | null {
  const latest = queue.getLatestRevision(sourceId, sessionId);
  if (latest === null) return null;
  const payload = reconstructPushPayload(queue, { ...latest, mode: "snapshot", baseRevision: null });
  return payload.mode === "snapshot" ? payload.snapshot : null;
}

void existsSync;
