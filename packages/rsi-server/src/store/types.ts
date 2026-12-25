import type {
  AccessLevel,
  ChildRef,
  ConnectionMode,
  EvalEnvironment,
  GatePolicy,
  HarnessCapabilities,
  HarnessType,
  NormalizationKind,
  ProofRuntime,
  SessionIntegrity,
  SessionStatus,
  SkillEvidenceEntry,
  SnapshotHeader,
  SyncStateValue,
  TargetAsset,
  TargetCapabilities,
  TargetChange,
  TargetDescriptor,
  TargetEvidenceEntry,
  TargetKind,
  TargetOperationSpec,
  TargetOperationType,
  VisibilityGap,
  VisibilityMap,
} from "@prismshadow/rsi-protocol";

export interface RsiSourceRow {
  sourceId: string;
  projectId: string;
  agentId: string | null;
  harnessType: HarnessType;
  harnessVersion: string | null;
  accessLevel: AccessLevel;
  connectionModes: ConnectionMode[];
  capabilities: HarnessCapabilities;
  defaultVisibility: VisibilityMap;
  endpointUrl: string | null;
  controlTokenEnc?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RsiTokenRole = "ingest" | "control" | "console";

export interface RsiTokenRow {
  tokenId: string;
  sourceId: string | null;
  projectId: string;
  agentId?: string | null;
  role: RsiTokenRole;
  scopes: string[];
  prefix: string;
  name: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export type RsiTokenInsert = RsiTokenRow & { tokenHash: string };

/** Connection fields a push may refresh. Project, agent, and endpoint stay put. */
export interface UpdateSourceConnectionInput {
  harnessVersion: string | null;
  accessLevel: AccessLevel;
  connectionModes: ConnectionMode[];
  capabilities: HarnessCapabilities;
  defaultVisibility: VisibilityMap;
  updatedAt: string;
}

export type RsiSyncState = SyncStateValue;

export interface RsiSessionRow {
  sourceId: string;
  sessionId: string;
  projectId: string;
  title?: string | null;
  harnessType: HarnessType;
  harnessVersion: string | null;
  normalization: NormalizationKind | null;
  workspace: string | null;
  parentSessionId: string | null;
  forkedFromId: string | null;
  childSessions: ChildRef[] | null;
  startedAt: string;
  startedAtSource: string;
  endedAt: string | null;
  status: SessionStatus;
  storedRevision: number;
  syncState: RsiSyncState;
  contentSha256: string;
  metadataSha256: string;
  visibility: VisibilityMap;
  gaps: VisibilityGap[] | null;
  activeSkills: string[] | null;
  skillEvidence: SkillEvidenceEntry[] | null;
  targetEvidence?: TargetEvidenceEntry[] | null;
  integrity: SessionIntegrity | null;
  rawPath: string[] | null;
  recordCount: number;
  updatedAt: string;
}

export interface RsiRevisionRow {
  sourceId: string;
  sessionId: string;
  revision: number;
  contentSha256: string;
  metadataSha256: string;
  header: SnapshotHeader;
  blobSha256: string;
  recordCount: number;
  createdAt: string;
}

export interface CommitRevisionInput {
  projectId: string;
  header: SnapshotHeader;
  recordCount: number;
  at: string;
  syncState?: RsiSyncState;
}

export interface RefreshSessionDisplayMetadataInput {
  sourceId: string;
  sessionId: string;
  title?: string | null;
  activeSkills?: string[] | null;
  skillEvidence?: SkillEvidenceEntry[] | null;
  updatedAt?: string;
}

export class RsiRevisionNotMonotonicError extends Error {
  constructor(
    readonly sourceId: string,
    readonly sessionId: string,
    readonly revision: number,
    readonly storedRevision: number,
  ) {
    super(
      `revision ${revision} of ${sourceId}/${sessionId} is not above the stored revision ${storedRevision}`,
    );
    this.name = "RsiRevisionNotMonotonicError";
  }
}

export type PurgeRevisionResult =
  | { ok: true; blobSha256: string; blobStillReferenced: boolean }
  | { ok: false; reason: "not_found" | "pinned" | "is_latest" };

export type DeleteSourceResult =
  { ok: true; unreferencedBlobs: string[] } | { ok: false; reason: "pinned" };

export interface PurgeExpiredResult {
  purgedCount: number;
  unreferencedBlobs: string[];
}

export interface RsiRevisionPinRow {
  pinId: string;
  sourceId: string;
  sessionId: string;
  revision: number;
  contentSha256: string;
  benchmarkId: string;
  createdAt: string;
}

export interface ListSourcesOptions {
  projectId?: string;
  agentId?: string;
}

export interface ListSessionsOptions {
  projectId?: string;
  sourceId?: string;
  agentId?: string;
  limit?: number;
  offset?: number;
}

export interface RsiAuditLogRow {
  auditId: string;
  projectId: string;
  sourceId: string | null;
  actor: string;
  tokenId: string | null;
  action: string;
  proofSha256: string | null;
  backupId: string | null;
  result: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface ListAuditLogsOptions {
  projectId?: string;
  sourceId?: string;
  limit?: number;
  offset?: number;
}

export interface RsiExperimentRow {
  expId: string;
  projectId: string;
  sourceId: string;
  agentId: string | null;
  benchmarkId: string;
  benchmarkContentSha256: string;
  skillName: string;
  targetKind?: TargetKind;
  targetId?: string | null;
  bindingId?: string | null;
  scope?: string;
  operation?: TargetOperationType;
  evalEnvironment: EvalEnvironment;
  runsPerCase: number;
  runtime: ProofRuntime;
  gatePolicy: GatePolicy;
  splitLocked: boolean;
  currentRound: number;
  status: string;
  state: Record<string, unknown>;
  etag: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListExperimentsOptions {
  projectId?: string;
  sourceId?: string;
  agentId?: string;
}

export interface RsiExperimentRunRow {
  runId: string;
  expId: string;
  projectId: string;
  round: number;
  stage: string;
  status: string;
  events: unknown[];
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export type RsiTargetLiveSyncState = "in_sync" | "rsi_ahead" | "external_drift";

export type RsiTargetVersionOrigin =
  | "harness_baseline"
  | "rsi_experiment"
  | "harness_external"
  | "rollback";

export type RsiTargetVersionStatus =
  | "baseline"
  | "candidate"
  | "verified"
  | "rejected"
  | "deployed"
  | "superseded"
  | "rolled_back";

export interface RsiTargetRow {
  sourceId: string;
  scope: string;
  targetId: string;
  projectId: string;
  agentId: string | null;
  bindingId: string;
  kind: TargetKind;
  locator: string;
  operations: TargetOperationSpec[];
  capabilities: TargetCapabilities;
  baselineVersionNum: number;
  liveVersionNum: number | null;
  latestRsiVersionNum: number;
  liveAssetDigest: string;
  liveGeneration: number;
  liveSyncState: RsiTargetLiveSyncState;
  lastSyncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RsiTargetVersionRow {
  sourceId: string;
  scope: string;
  targetId: string;
  versionNum: number;
  versionTag: string;
  parentVersionNum: number | null;
  origin: RsiTargetVersionOrigin;
  status: RsiTargetVersionStatus;
  bindingId: string;
  assetDigest: string;
  asset: TargetAsset | null;
  targetValue: unknown;
  change: TargetChange | null;
  rationale: string | null;
  expId: string | null;
  round: number | null;
  baselineScore: number | null;
  candidateScore: number | null;
  deltaScore: number | null;
  proofSha256: string | null;
  restoreRef: string | null;
  harnessGeneration: number | null;
  createdAt: string;
  deployedAt: string | null;
}

export interface ListTargetsOptions {
  projectId?: string;
  sourceId?: string;
  agentId?: string;
  scope?: string;
  kind?: TargetKind;
}

export interface SyncTargetFromHarnessInput {
  sourceId: string;
  projectId: string;
  agentId: string | null;
  descriptor: TargetDescriptor;
  asset?: TargetAsset | null;
  targetValue?: unknown;
  at: string;
}

export interface RecordExperimentCandidateInput {
  sourceId: string;
  projectId: string;
  agentId: string | null;
  scope: string;
  targetId: string;
  bindingId: string;
  kind: TargetKind;
  locator: string;
  operations: TargetOperationSpec[];
  capabilities: TargetCapabilities;
  baseDigest: string;
  baseGeneration: number;
  baseAsset: TargetAsset;
  baseValue: unknown;
  candidateAsset: TargetAsset;
  candidateValue: unknown;
  change: TargetChange;
  rationale: string;
  expId: string;
  round: number;
  baselineScore?: number | null;
  candidateScore?: number | null;
  at: string;
}

export interface UpdateTargetVersionVerificationInput {
  sourceId: string;
  scope: string;
  targetId: string;
  expId: string;
  round: number;
  approved: boolean;
  baselineScore: number | null;
  candidateScore: number | null;
  deltaScore: number | null;
  proofSha256: string | null;
  at: string;
}

export interface MarkTargetVersionDeployedInput {
  sourceId: string;
  scope: string;
  targetId: string;
  expId?: string;
  round?: number;
  candidateDigest: string;
  appliedDigest: string;
  harnessGeneration: number;
  restoreRef: string | null;
  proofSha256: string | null;
  at: string;
}

export interface MarkTargetRolledBackInput {
  sourceId: string;
  agentId: string;
  kind: TargetKind;
  scope: string;
  bindingId: string;
  restoreRef: string;
  appliedDigest: string;
  harnessGeneration: number;
  at: string;
}
