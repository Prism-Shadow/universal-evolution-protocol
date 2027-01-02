/**
 * The Codex harness driver: rollout discovery and capture for `traces.*`, the Codex Skills root,
 * plus the hook lifecycle and evaluation surface when those are wired. Every capability it
 * reports is one it actually performs — `eval.run` is false unless an isolation backend was
 * probed successfully.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import type {
  HarnessCapabilities,
  HarnessType,
  RsiErrorPhase,
  SessionSnapshot,
  TraceListItem,
  TracesListResponse,
  TracesPullResponse,
} from "@prismshadow/rsi-protocol";
import { HOOK_EVENTS, RsiError } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import type {
  HarnessDriver,
  ListTracesArgs,
  PullTraceArgs,
  RevisionAssigner,
  TargetRoots,
} from "../types.js";
import {
  codexEntriesMovedOrInvalid,
  CodexProject,
  matchesWorkspaceFilter,
  safeTranscriptFile,
} from "./project.js";
import { CaptureQueue, previewSessionSnapshot } from "../../queue/capture.js";
import { domainVisible, markIncompleteTranscript, restrictTraceVisibility, visibleTraceItem } from "../trace-visibility.js";
import { reconstructPushPayload } from "../../queue/deliver.js";
import type { QueueStore } from "../../queue/store.js";
import { codexStudentRuntime } from "./student-runtime.js";
import type { CodexHooks } from "./hooks.js";
import type { EvalRunner } from "./eval-runner.js";
import { normalizeRolloutEntries } from "./normalize.js";
import { probeCodexCliVersion } from "./executable.js";
import {
  discoverRolloutFiles,
  listDiscoveredRollouts,
  readRolloutIncremental,
  resolveCodexTitles,
  rolloutFileState,
} from "./rollout.js";

export interface CodexDriverOptions {
  config: AdapterConfig;
  db: AdapterDatabase;
  hooks?: CodexHooks;
  evalRunner?: EvalRunner;
  /** True only when an execution backend this build implements was probed successfully. */
  evalAvailable: boolean;
  codexCell?: HarnessDriver["codexCell"];
  capture?: CaptureQueue;
}

export class CodexDriver implements HarnessDriver {
  readonly harnessType: HarnessType = "codex";
  readonly adapterInfo = { version: "1", id: pkg.name, implementation_version: pkg.version } as const;
  readonly supportsPreviewPull = true;
  readonly backgroundDiscovery: boolean;
  private readonly capture: CaptureQueue;
  // A persisted revision may have been normalized by an older adapter or a
  // more permissive binding. Revalidate it once with this driver's policy.
  private readonly verified = new Map<string, { revision: number; policy: string; modified: string }>();
  readonly project?: CodexProject;
  private probedHarnessVersion?: string;

  readonly supportsAgentsFile = true;
  private readonly scopedRoots = new Map<string, TargetRoots>();

  get targetScopes() {
    return this.project?.scopes() ?? [...this.scopedRoots.keys()];
  }

  constructor(private readonly options: CodexDriverOptions) {
    if (options.config.projectRoot) {
      this.project = new CodexProject(options.config.projectRoot, options.config, options.db);
    }
    this.backgroundDiscovery =
      !this.project && options.config.backgroundCapture !== false;
    const { codexHome, codexRepos } = options.config;
    // Match fs.promises.realpath and the physical asset lock identity. On
    // Windows the JS resolver can retain a short (8.3) temporary directory.
    const global = existsSync(codexHome) ? realpathSync.native(codexHome) : codexHome;
    this.scopedRoots.set("global", {
      agentsRoot: global,
      agentsOnly: true,
      skillsDir: path.join(global, "skills"),
    });
    const reserved = [path.join(global, "skills"), path.resolve(global, "../.agents/skills")];
    const roots = new Set([global]);
    for (const [id, repo] of Object.entries(this.project ? {} : codexRepos ?? {})) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id) ||
        !repo ||
        typeof repo.root !== "string" ||
        !path.isAbsolute(repo.root) ||
        (repo.skills !== undefined && typeof repo.skills !== "boolean")
      ) {
        throw new Error(
          "Each Codex repository needs a simple ID, absolute root and optional skills flag.",
        );
      }
      const root = realpathSync.native(repo.root);
      const skillsDir = path.join(root, ".agents", "skills");
      if (
        roots.has(root) ||
        !statSync(root).isDirectory() ||
        (repo.skills &&
          reserved.some((dir) => {
            const other = existsSync(dir) ? realpathSync.native(dir) : dir;
            return (
              other === skillsDir ||
              other.startsWith(skillsDir + path.sep) ||
              skillsDir.startsWith(other + path.sep)
            );
          }))
      ) {
        throw new Error("Duplicate or overlapping Codex target root.");
      }
      roots.add(root);
      if (repo.skills) reserved.push(skillsDir);
      this.scopedRoots.set(`repo:${id}`, {
        agentsRoot: root,
        skillsDir,
        agentsOnly: !repo.skills,
      });
    }
    this.capture = options.capture ?? new CaptureQueue(options.db.queue);
  }

  get harnessVersion() {
    if (this.options.config.harnessVersion !== undefined) return this.options.config.harnessVersion;
    if (this.probedHarnessVersion !== undefined) return this.probedHarnessVersion;
    return undefined;
  }

  async ensureHarnessVersion(): Promise<string | undefined> {
    if (this.options.config.harnessVersion !== undefined) return this.options.config.harnessVersion;
    if (this.probedHarnessVersion !== undefined) return this.probedHarnessVersion;
    const probed = await probeCodexCliVersion();
    this.probedHarnessVersion = probed?.version;
    return this.probedHarnessVersion;
  }

  async studentRuntime() {
    return codexStudentRuntime(this.scopedRoots.get("global")!.agentsRoot!);
  }

  get codexCell() {
    return this.options.codexCell;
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
    if (req.workspace !== undefined && typeof req.workspace !== "string") {
      throw new RsiError("invalid_request", "workspace must be a string.", {
        phase: "pull_traces",
      });
    }
    let rollouts = this.project
      ? await this.project.rollouts()
      : await discoverRolloutFiles(this.options.config.codexHome);
    if (req.workspace !== undefined) {
      const targetWorkspace =
        this.project && !path.isAbsolute(req.workspace)
          ? path.resolve(this.project.root, req.workspace)
          : req.workspace;
      if (this.project && !this.project.containsWorkspace(targetWorkspace)) {
        rollouts = [];
      } else {
        rollouts = rollouts.filter((item) => matchesWorkspaceFilter(targetWorkspace, item.workspace));
      }
    }
    const { items, hasMore } = listDiscoveredRollouts(rollouts, {
      ...(req.page !== undefined ? { page: req.page } : {}),
      ...(req.page_size !== undefined ? { pageSize: req.page_size } : {}),
    });
    const sessions: TraceListItem[] = items.map((item) => ({
      session_id: item.sessionId,
      source_id: this.options.config.sourceId,
      harness_type: "codex",
      status: "unknown",
      started_at: item.startedAt,
      source_updated_at: item.updatedAt,
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.workspace !== null ? { workspace: item.workspace } : {}),
    }));
    return {
      sessions: sessions.map((item) => visibleTraceItem(item, this.options.config.visibility)),
      page: req.page ?? 1,
      page_size: req.page_size ?? 50,
      has_more: hasMore,
    };
  }

  async pullTrace(
    req: PullTraceArgs,
    _assignRevision: RevisionAssigner,
  ): Promise<TracesPullResponse> {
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

    const policy = JSON.stringify(config.visibility);
    if (!isPreview) {
      const existing = db.queue.getSession(config.sourceId, req.session_id);
      const verified = this.verified.get(req.session_id);
      if (existing !== null && verified?.policy === policy && verified.revision === existing.lastRevision &&
          existing.homeRef === path.resolve(config.codexHome) && safeTranscriptFile(existing.rolloutPath, config.codexHome)) {
        const state = await rolloutFileState(existing.rolloutPath);
        if (
          state !== null &&
          state.modified === verified.modified &&
          state.size === existing.byteOffset &&
          state.identity === existing.fileIdentity &&
          existing.headPrefixSha256 !== null &&
          existing.headPrefixSha256 !== undefined
        ) {
          const current = await readRolloutIncremental(existing.rolloutPath, {
            byteOffset: existing.byteOffset,
            fileIdentity: existing.fileIdentity,
            headPrefixSha256: existing.headPrefixSha256,
          });
          if (!current.reset && current.byteOffset === existing.byteOffset) {
            const snapshot = snapshotOf(db.queue, config.sourceId, req.session_id);
            if (snapshot !== null && snapshot.revision === verified.revision) {
              const latestTitle = domainVisible(config.visibility, "messages")
                ? (await resolveCodexTitles(config.codexHome, [req.session_id])).get(req.session_id)
                : undefined;
              if ((snapshot.title ?? undefined) === latestTitle) return { snapshot };
            }
          }
        }
      }
    }

    const rollouts = this.project
      ? await this.project.rollouts()
      : await discoverRolloutFiles(config.codexHome);
    const rollout = rollouts.find((item) => item.sessionId === req.session_id);
    if (rollout === undefined || (isPreview && !safeTranscriptFile(rollout.filePath))) {
      throw new RsiError("session_not_found", `No rollout for session ${req.session_id}.`, {
        phase: "pull_traces",
      });
    }

    const beforeRead = isPreview ? null : await rolloutFileState(rollout.filePath);
    const read = await readRolloutIncremental(rollout.filePath);
    if (this.project || isPreview) {
      if (
        !safeTranscriptFile(rollout.filePath) ||
        read.fileIdentity !== rollout.fileIdentity ||
        (this.project &&
          (!rollout.workspace ||
            !this.project.containsWorkspace(rollout.workspace) ||
            codexEntriesMovedOrInvalid(read.entries, rollout.sessionId, rollout.workspace))) ||
        (rollout.workspace !== null &&
          codexEntriesMovedOrInvalid(read.entries, rollout.sessionId, rollout.workspace))
      ) {
        throw new RsiError("session_not_found", `No rollout for session ${req.session_id}.`, {
          phase: "pull_traces",
        });
      }
    }

    const normalized = normalizeRolloutEntries(read.entries, rollout.sessionId, {
      sourceId: config.sourceId,
      policy: config.visibility,
    });
    const visibility = restrictTraceVisibility(normalized.visibility, config.visibility);
    const gaps = [...normalized.gaps];
    markIncompleteTranscript(visibility, gaps, read);
    const integrity = { dropped_lines: read.droppedLines, torn_tail: read.tornTail };

    if (isPreview) {
      const snapshot = previewSessionSnapshot({
        sourceId: config.sourceId,
        sessionId: rollout.sessionId,
        harnessType: "codex",
        ...(rollout.cliVersion !== null ? { harnessVersion: rollout.cliVersion } : {}),
        normalization: "normalized",
        ...(rollout.title !== undefined ? { title: rollout.title } : {}),
        ...(rollout.workspace !== null ? { workspace: rollout.workspace } : {}),
        childSessions: normalized.childSessions,
        startedAt: rollout.startedAt,
        startedAtSource: "rollout",
        updatedAt: rollout.updatedAt,
        status: "unknown",
        visibility,
        gaps,
        integrity,
        ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
        ...(normalized.skillEvidence !== undefined
          ? { skillEvidence: normalized.skillEvidence }
          : {}),
        homeRef: rollout.homeRef,
        rolloutPath: rollout.filePath,
        fileIdentity: read.fileIdentity,
        byteOffset: read.byteOffset,
        records: normalized.records,
      });
      return { snapshot };
    }

    const result = await this.capture.captureSession({
      sourceId: config.sourceId,
      sessionId: rollout.sessionId,
      harnessType: "codex",
      ...(rollout.cliVersion !== null ? { harnessVersion: rollout.cliVersion } : {}),
      normalization: "normalized",
      ...(rollout.title !== undefined ? { title: rollout.title } : {}),
      ...(rollout.workspace !== null ? { workspace: rollout.workspace } : {}),
      childSessions: normalized.childSessions,
      startedAt: rollout.startedAt,
      startedAtSource: "rollout",
      updatedAt: rollout.updatedAt,
      status: "unknown",
      visibility,
      gaps,
      integrity,
      ...(normalized.activeSkills !== undefined ? { activeSkills: normalized.activeSkills } : {}),
      ...(normalized.skillEvidence !== undefined
        ? { skillEvidence: normalized.skillEvidence }
        : {}),
      homeRef: rollout.homeRef,
      rolloutPath: rollout.filePath,
      fileIdentity: read.fileIdentity,
      byteOffset: read.byteOffset,
      records: normalized.records,
      captureState: "active",
      headPrefixSha256: read.headPrefixSha256,
    });
    if (result.status === "quota_halted") {
      throw new RsiError(
        "not_synced_yet",
        `Capture is paused (${result.reason}); the session will sync after the queue drains.`,
        { phase: "pull_traces" },
      );
    }

    const snapshot = snapshotOf(db.queue, config.sourceId, rollout.sessionId);
    if (snapshot === null) {
      throw new RsiError("source_unavailable", "The captured revision is not readable.", {
        phase: "pull_traces",
      });
    }
    if (beforeRead) {
      // A same-size edit beyond the head fingerprint still invalidates a pull.
      this.verified.set(rollout.sessionId, { revision: result.revision, policy, modified: beforeRead.modified });
      if (this.verified.size > 512) this.verified.delete(this.verified.keys().next().value!);
    }
    return { snapshot };
  }

  async resolveSkillsDir(_agentId: string, _phase: RsiErrorPhase): Promise<string> {
    if (this.project) {
      throw new RsiError("unsupported_capability", "Use scoped Skill targets.", { phase: _phase });
    }
    return path.join(this.options.config.codexHome, "skills");
  }

  async resolveTargetRoots(
    _agentId: string,
    scope: string,
    phase: RsiErrorPhase,
  ): Promise<TargetRoots> {
    if (this.project) {
      if (_agentId !== (this.options.config.agentId ?? "default_agent")) {
        throw new RsiError("permission_denied", "Agent is not bound to this project.", { phase });
      }
      return { skillsDir: this.project.skillsDir(scope) };
    }
    if (scope !== "default") {
      const roots = this.scopedRoots.get(scope);
      if (!roots) throw new RsiError("invalid_request", "Unknown target scope.", { phase });
      if (!roots.agentsOnly) {
        try {
          if (
            realpathSync.native(roots.skillsDir) !== roots.skillsDir ||
            !statSync(roots.skillsDir).isDirectory()
          ) {
            throw new Error();
          }
        } catch {
          throw new RsiError("target_not_found", "Repository Skills root unavailable.", { phase });
        }
      }
      if (roots.agentsOnly && phase !== "skills") {
        throw new RsiError("unsupported_capability", "AGENTS.md is read-only.", { phase });
      }
      return roots;
    }
    return {
      skillsDir: path.join(this.options.config.codexHome, "skills"),
      promptsDir: path.join(this.options.config.codexHome, "prompts"),
      loopFile: path.join(this.options.config.codexHome, "loop.json"),
    };
  }

  get hooks(): CodexHooks | undefined {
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

/** The full snapshot at a session's latest revision, with the queue's row-count integrity check. */
function snapshotOf(
  queue: QueueStore,
  sourceId: string,
  sessionId: string,
): SessionSnapshot | null {
  const latest = queue.getLatestRevision(sourceId, sessionId);
  if (latest === null) return null;
  const payload = reconstructPushPayload(queue, {
    ...latest,
    mode: "snapshot",
    baseRevision: null,
  });
  return payload.mode === "snapshot" ? payload.snapshot : null;
}
