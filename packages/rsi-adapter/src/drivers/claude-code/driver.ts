/**
 * Claude Code driver: list and pull `projects/<dir>/<session>.jsonl`, resolve
 * `<config>/skills`, install Stop / SessionEnd hooks in user settings.json, and run
 * `claude -p` only inside a probed Docker image.
 */
import { createHash } from "node:crypto";
import path from "node:path";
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
import type { EvalRunner } from "../codex/eval-runner.js";
import { domainVisible, filterNativeEvents, restrictTraceVisibility, visibleTraceItem } from "../trace-visibility.js";
import {
  matchesWorkspaceFilter,
  readClaudeSessionHead,
  safeTranscriptFile,
  uniqueClaudeHeads,
  verifyClaudeSessionFull,
  WorktreeProject,
  type ClaudeSessionHead,
} from "../codex/project.js";
import type { ClaudeHooks } from "./hooks.js";
import { applyClaudeSubagentScan, normalizeClaudeTranscript } from "./normalize.js";
import { claudeProjectsDir, claudeSkillsDir } from "./paths.js";
import { claudeStudentRuntime, probeClaudeHarnessVersion } from "./student-runtime.js";
import {
  discoverClaudeSessions,
  listClaudeSubagentFiles,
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
  readonly supportsPreviewPull = true;
  readonly backgroundDiscovery: boolean;
  readonly project?: WorktreeProject;
  private readonly capture: CaptureQueue;
  private probedVersion?: string;

  get targetScopes() {
    return this.project?.scopes();
  }

  get harnessVersion() {
    return this.options.config.harnessVersion ?? this.probedVersion;
  }

  async ensureHarnessVersion() {
    if (this.options.config.harnessVersion !== undefined) return this.options.config.harnessVersion;
    this.probedVersion ??= await probeClaudeHarnessVersion();
    return this.probedVersion;
  }

  async studentRuntime() {
    return claudeStudentRuntime({
      configDir: this.options.config.claudeConfigDir,
      ...(this.options.config.projectRoot ? { projectRoot: this.options.config.projectRoot } : {}),
    });
  }

  constructor(private readonly options: ClaudeCodeDriverOptions) {
    if (options.config.projectRoot) {
      this.project = new WorktreeProject(options.config.projectRoot, options.config, options.db);
    }
    this.backgroundDiscovery =
      !this.project && options.config.backgroundCapture !== false;
    this.capture = options.capture ?? new CaptureQueue(options.db.queue);
  }

  capabilities(): HarnessCapabilities {
    const { config, hooks, evalRunner, evalAvailable } = this.options;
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
        scopes: [],
        writable: !this.project,
      },
      hooks:
        this.project || hooks === undefined
          ? { install: false, events: [] }
          : { install: true, events: [...HOOK_EVENTS] },
      eval: { run: !this.project && evalAvailable && evalRunner !== undefined },
    };
  }

  async listTraces(req: ListTracesArgs): Promise<TracesListResponse> {
    if (this.project && !this.options.config.managed) {
      throw new RsiError("unsupported_capability", "Use the project catalog.", {
        phase: "pull_traces",
      });
    }
    const page = pageOf(req.page, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = pageOf(req.page_size, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    if (req.workspace !== undefined && typeof req.workspace !== "string") {
      throw new RsiError("invalid_request", "workspace must be a string.", {
        phase: "pull_traces",
      });
    }

    let heads: ClaudeSessionHead[];
    if (this.project) {
      heads = await this.project.claudeSessionHeads();
    } else {
      const discovered = await discoverClaudeSessions(this.options.config.claudeConfigDir, { mainOnly: true });
      const loaded: ClaudeSessionHead[] = [];
      for (const session of discovered) {
        const head = await readClaudeSessionHead(session);
        if (head !== null) loaded.push(head);
      }
      heads = uniqueClaudeHeads(loaded);
    }

    if (req.workspace !== undefined) {
      const targetWorkspace =
        this.project && !path.isAbsolute(req.workspace)
          ? path.resolve(this.project.root, req.workspace)
          : req.workspace;
      if (this.project && !this.project.containsWorkspace(targetWorkspace)) {
        heads = [];
      } else {
        heads = heads.filter((head) => matchesWorkspaceFilter(targetWorkspace, head.workspace));
      }
    }

    const from = (page - 1) * pageSize;
    const items = heads.slice(from, from + pageSize);
    const listed: TraceListItem[] = items.map((item) => ({
      session_id: item.session.sessionId,
      source_id: this.options.config.sourceId,
      harness_type: "claude_code",
      status: "unknown",
      started_at: new Date(item.session.mtimeMs).toISOString(),
      source_updated_at: new Date(item.session.mtimeMs).toISOString(),
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.workspace !== null ? { workspace: item.workspace } : {}),
    }));
    return {
      sessions: listed.map((item) => visibleTraceItem(item, this.options.config.visibility)),
      page,
      page_size: pageSize,
      has_more: from + pageSize < heads.length,
    };
  }

  async pullTrace(req: PullTraceArgs, _assignRevision: RevisionAssigner): Promise<TracesPullResponse> {
    const { config, db } = this.options;
    const isPreview =
      req.preview === true ||
      Boolean(this.project) ||
      (config.managed === true && !config.backgroundCapture);
    if (this.project && !config.managed && req.preview !== true) {
      throw new RsiError("unsupported_capability", "Use project excerpts.", {
        phase: "pull_traces",
      });
    }
    if (typeof req.session_id !== "string" || req.session_id === "") {
      throw new RsiError("invalid_request", "session_id is required.", { phase: "pull_traces" });
    }

    const hidden = () => new RsiError("session_not_found", "No matching Claude Code transcript.", {
      phase: "pull_traces",
    });
    const allowChildren = domainVisible(config.visibility, "subagents");
    const candidates = this.project
      ? (await this.project.claudeSessionHeads(req.session_id, allowChildren)).map((head) => head.session)
      : await discoverClaudeSessions(config.claudeConfigDir, { sessionId: req.session_id, mainOnly: !allowChildren });
    const session = candidates[0];
    const projectsRoot = claudeProjectsDir(config.claudeConfigDir);
    if (!session || candidates.length !== 1 || !safeTranscriptFile(session.filePath, projectsRoot)) throw hidden();
    if (session.size > 64 * 1024 * 1024) {
      throw new RsiError("payload_too_large", "This Session is beyond what one pull may carry.", {
        phase: "pull_traces",
      });
    }
    if (this.project && session.parentSessionId) {
      const parent = (await this.project.claudeSessionHeads(session.parentSessionId))[0]?.session;
      if (parent?.projectDir !== session.projectDir) throw hidden();
    }

    // A child can arrive, disappear, or change attribution without touching the
    // parent file. Check the child index before serving a cached parent snapshot.
    const scanned = !allowChildren || session.kind === "subagent"
      ? { files: [], scanned: true, truncated: false }
      : await listClaudeSubagentFiles(session.projectDir, session.sessionId);
    const readable: ClaudeSessionFile[] = [];
    for (const file of scanned.files) {
      if (!file.size || file.size > 64 * 1024 * 1024 || !safeTranscriptFile(file.filePath, projectsRoot)) continue;
      const head = await readClaudeSessionHead(file);
      if (head && (!this.project || this.project.containsWorkspace(head.workspace))) readable.push(file);
    }
    scanned.files = readable;
    const fileIdentity = createHash("sha256").update(JSON.stringify([
      session.identity, session.parentSessionId, config.visibility, scanned.scanned, scanned.truncated,
      readable.map((file) => file.sessionId).sort(),
    ])).digest("hex");
    if (!isPreview) {
      const existing = db.queue.getSession(config.sourceId, req.session_id);
      if (existing?.rolloutPath === session.filePath && existing.byteOffset === session.size &&
          existing.fileIdentity === fileIdentity) {
        const snapshot = snapshotOf(db.queue, config.sourceId, req.session_id);
        if (snapshot !== null) return { snapshot };
      }
    }

    const verified = await verifyClaudeSessionFull(session);
    if (!verified || verified.invalidSessionId || (isPreview && verified.moved) ||
        (this.project && !this.project.containsWorkspace(verified.workspace))) throw hidden();
    const { entries, droppedLines, tornTail, byteOffset } = verified;
    const normalized = filterNativeEvents(applyClaudeSubagentScan(
      normalizeClaudeTranscript(entries, session.sessionId, {
        droppedLines,
        tornTail,
      }, config.visibility),
      scanned,
      config.visibility,
    ), config.visibility);
    const startedAt = normalized.startedAt ?? new Date(session.mtimeMs).toISOString();
    const updatedAt = normalized.updatedAt ?? new Date(session.mtimeMs).toISOString();
    const visibility = restrictTraceVisibility(normalized.visibility, config.visibility);

    if (isPreview) {
      const snapshot = previewSessionSnapshot({
        sourceId: config.sourceId,
        sessionId: session.sessionId,
        harnessType: "claude_code",
        ...(normalized.harnessVersion !== undefined
          ? { harnessVersion: normalized.harnessVersion }
          : {}),
        normalization: "normalized",
        ...(normalized.title !== undefined ? { title: normalized.title } : {}),
        ...(normalized.workspace !== undefined ? { workspace: normalized.workspace } : {}),
        ...(session.parentSessionId !== undefined ? { parentSessionId: session.parentSessionId } : {}),
        ...(visibility.subagents === "available" || visibility.subagents === "partial"
          ? normalized.childSessions.length > 0
            ? { childSessions: normalized.childSessions }
            : {}
          : {}),
        startedAt,
        startedAtSource: "transcript",
        updatedAt,
        status: "unknown",
        visibility,
        gaps: normalized.gaps,
        ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
        ...(normalized.skillEvidence !== undefined
          ? { skillEvidence: normalized.skillEvidence }
          : {}),
        integrity: { dropped_lines: normalized.droppedLines, torn_tail: normalized.tornTail },
        homeRef: config.claudeConfigDir,
        rolloutPath: session.filePath,
        fileIdentity,
        byteOffset,
        records: normalized.records,
      });
      return { snapshot };
    }

    const result = await this.capture.captureSession({
      sourceId: config.sourceId,
      sessionId: session.sessionId,
      harnessType: "claude_code",
      ...(normalized.harnessVersion !== undefined
        ? { harnessVersion: normalized.harnessVersion }
        : {}),
      normalization: "normalized",
      ...(normalized.title !== undefined ? { title: normalized.title } : {}),
      ...(normalized.workspace !== undefined ? { workspace: normalized.workspace } : {}),
      ...(session.parentSessionId !== undefined ? { parentSessionId: session.parentSessionId } : {}),
      ...(visibility.subagents === "available" || visibility.subagents === "partial"
        ? normalized.childSessions.length > 0
          ? { childSessions: normalized.childSessions }
          : {}
        : {}),
      startedAt,
      startedAtSource: "transcript",
      updatedAt,
      status: "unknown",
      visibility,
      gaps: normalized.gaps,
      ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
      ...(normalized.skillEvidence !== undefined
        ? { skillEvidence: normalized.skillEvidence }
        : {}),
      integrity: { dropped_lines: normalized.droppedLines, torn_tail: normalized.tornTail },
      homeRef: config.claudeConfigDir,
      rolloutPath: session.filePath,
      fileIdentity,
      byteOffset,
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
    if (this.project) {
      throw new RsiError("unsupported_capability", "Use scoped Skill targets.", { phase: _phase });
    }
    return claudeSkillsDir(this.options.config.claudeConfigDir);
  }

  async resolveTargetRoots(
    agentId: string,
    scope: string,
    phase: RsiErrorPhase,
  ): Promise<TargetRoots> {
    if (this.project) {
      if (agentId !== (this.options.config.agentId ?? "default_agent")) {
        throw new RsiError("permission_denied", "Agent is not bound to this project.", { phase });
      }
      return { skillsDir: this.project.skillsDir(scope) };
    }
    return { skillsDir: claudeSkillsDir(this.options.config.claudeConfigDir) };
  }

  get hooks(): ClaudeHooks | undefined {
    return this.project ? undefined : this.options.hooks;
  }

  evalRun(body: unknown) {
    const runner = this.options.evalRunner;
    if (this.project || runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", {
        phase: "eval",
      });
    }
    return runner.run(body);
  }

  evalJob(jobId: string) {
    const runner = this.options.evalRunner;
    if (this.project || runner === undefined) {
      throw new RsiError("unsupported_capability", "Evaluation is not configured.", {
        phase: "eval",
      });
    }
    return runner.job(jobId);
  }
}

function pageOf(value: number | undefined, fallback: number, max: number): number {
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
