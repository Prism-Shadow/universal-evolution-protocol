/**
 * What a harness driver supplies. The HTTP shell, the Skill engine, and the push client are
 * shared; a driver only knows how to list sessions, read them as AMSP, and find a skills root.
 * Hooks and eval are absent unless the driver actually implements them.
 */
import type {
  AdapterExtensionInfo,
  EvalJob,
  EvalJobAccepted,
  EvalRunResult,
  HarnessCapabilities,
  HarnessInfo,
  HarnessType,
  HookInstallResponse,
  HookStatusResponse,
  HookUninstallResponse,
  ProjectCatalog,
  ProjectExcerpt,
  RsiErrorPhase,
  TargetAsset,
  TracesListRequest,
  TracesListResponse,
  TracesPullRequest,
  TracesPullResponse,
} from "@prismshadow/rsi-protocol";

/** Remembers a session's digests and returns the revision those bytes hold. */
export type RevisionAssigner = (
  sessionId: string,
  contentSha256: string,
  metadataSha256: string,
) => number;

export type ListTracesArgs = TracesListRequest;
export type PullTraceArgs = TracesPullRequest & { preview?: boolean };

export interface HarnessHookControl {
  install(body: unknown): Promise<HookInstallResponse>;
  /** Without an id, every hook this source manages; with one, that hook or `hook_not_found`. */
  status(hookId?: string): Promise<HookStatusResponse>;
  remove(hookId: string, purgeBuffer: boolean): Promise<HookUninstallResponse>;
}

export interface TargetRoots {
  skillsDir: string;
  promptsDir?: string;
  loopFile?: string;
  agentsRoot?: string;
  agentsOnly?: boolean;
}

export interface HarnessDriver {
  readonly project?: {
    worktreeId: string;
    catalog(body: Record<string, unknown>): Promise<ProjectCatalog>;
    excerpts(body: Record<string, unknown>): Promise<ProjectExcerpt[]>;
    scopes(): string[];
    validateUpdate(before: TargetAsset, after: TargetAsset): void;
    replace(scope: string, binding: string, expected: string, asset: TargetAsset | null, phase: "push" | "rollback"): Promise<void>;
  };
  readonly adapterInfo?: AdapterExtensionInfo;
  readonly harnessType: HarnessType;
  readonly harnessVersion?: string;
  studentRuntime?(): Promise<NonNullable<HarnessInfo["extensions"]>["student_runtime"]>;
  readonly codexCell?: { version: string; model: string };
  readonly supportsPreviewPull?: boolean;
  /**
   * List recent on-disk sessions between hook wakes. Codex and Claude Code set this:
   * their transcripts grow during a turn, and Stop / SessionEnd fire only at the end.
   */
  readonly backgroundDiscovery?: boolean;
  /** The operations this process really performs. Never a copy of a stored claim. */
  capabilities(): HarnessCapabilities;
  listTraces(req: ListTracesArgs): Promise<TracesListResponse>;
  pullTrace(req: PullTraceArgs, assignRevision: RevisionAssigner): Promise<TracesPullResponse>;
  resolveSkillsDir(agentId: string, phase: RsiErrorPhase): Promise<string>;
  /** Additional host-registered scopes. Requires an explicit target root resolver. */
  readonly targetScopes?: readonly string[];
  readonly supportsAgentsFile?: boolean;
  resolveTargetRoots?(agentId: string, scope: string, phase: RsiErrorPhase): Promise<TargetRoots>;
  hooks?: HarnessHookControl;
  /** A synchronous result, or `{ job_id }` when the request asked for a job. */
  evalRun?(body: unknown): Promise<EvalRunResult | EvalJobAccepted>;
  evalJob?(jobId: string): Promise<EvalJob>;
}
