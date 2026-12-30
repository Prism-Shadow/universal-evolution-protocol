/**
 * Closed protocol vocabularies shared by the protocol core, the store, and the HTTP edge.
 * Kept apart from `types.ts` so `./types` stays zero-runtime.
 */
import type {
  AccessLevel,
  ConnectionMode,
  DomainState,
  GapReason,
  HarnessType,
  HookDeliveryMode,
  HookEventName,
  SessionStatus,
  SyncStateValue,
  TargetEvidenceCoverage,
  TargetKind,
  TargetOperationType,
} from "./types.js";

export const HARNESS_TYPES: readonly HarnessType[] = [
  "codex",
  "claude_code",
  "opencode",
  "penguin",
  "pi",
  "custom",
];

export const ACCESS_LEVELS: readonly AccessLevel[] = ["white_box", "gray_box", "black_box"];

export const CONNECTION_MODES: readonly ConnectionMode[] = ["push", "pull"];

export const DOMAIN_STATES: readonly DomainState[] = [
  "available",
  "partial",
  "unavailable",
  "unknown",
];

export const GAP_REASONS: readonly GapReason[] = [
  "unsupported", "policy", "denied", "not_captured", "truncated", "heuristic_only", "unreported", "source_error",
];

export const SESSION_STATUSES: readonly SessionStatus[] = [
  "running",
  "idle",
  "completed",
  "interrupted",
  "unknown",
];

export const SYNC_STATE_VALUES: readonly SyncStateValue[] = ["synced", "pending", "stale"];

/** The hook events M2 declares. Codex spells them PascalCase on disk and camelCase in RPC. */
export const HOOK_EVENTS: readonly HookEventName[] = ["Stop", "SessionEnd"];

/** `native_log` is legal on the wire; an adapter that cannot honour it refuses at install. */
export const HOOK_DELIVERY_MODES: readonly HookDeliveryMode[] = ["local_buffer", "native_log"];

export const TARGET_KINDS: readonly TargetKind[] = [
  "skill",
  "prompt",
  "loop",
  "context_memory",
  "tool_policy",
];

export const TARGET_OPERATION_TYPES: readonly TargetOperationType[] = [
  "replace_text",
  "set_parameter",
  "bind_artifact",
];

export const TARGET_EVIDENCE_COVERAGES: readonly TargetEvidenceCoverage[] = [
  "configured",
  "bound",
  "triggered",
  "acted",
];
