import type {
  BindingVersion,
  ExperimentDetail,
  RoundDeployedInfo,
  TargetReplicaView,
  TargetVersionRow,
  WriteReceipt,
} from './reportTypes';

export interface DeployRequestBody {
  candidate_hash: string;
  rollout_stage?: 'canary' | 'full';
  request_id: string;
}

export interface DeployResponse {
  applied?: boolean;
  push?: { already_applied?: boolean };
  deployed?: RoundDeployedInfo;
  write_receipt?: WriteReceipt;
  experiment?: ExperimentDetail;
}

export interface TargetRollbackRequestBody {
  scope: string;
  binding_id: string;
  restore_ref: string;
  expected_current: BindingVersion;
  reason: string;
  request_id: string;
}

export interface LegacySkillRollbackRequestBody {
  backup_id: string;
  expected_current_hashes: Record<string, string>;
}

export interface RollbackResponse {
  rolled_back?: boolean;
  restore_ref?: string;
  binding_id?: string;
  restored_version?: BindingVersion;
}

export interface TargetVersionsResponse {
  target?: TargetReplicaView;
  versions?: TargetVersionRow[];
}

export interface NextRoundResponse {
  experiment?: ExperimentDetail;
  current_round?: number;
}

export interface ConfirmationTargetInfo {
  sourceId: string;
  sourceName: string;
  driver: string;
  scope: string;
  targetId: string;
  bindingId: string;
  locator: string;
  baseDigest: string | null;
  baseGeneration: number | null;
  candidateDigest: string | null;
  candidateGeneration: number | null;
  candidateHash: string | null;
  restoreRef: string | null;
  liveVersion: string | null;
  liveSyncState: string | null;
  beforeText: string | null;
  candidateText: string | null;
}

export interface ApplyEligibility {
  allowed: boolean;
  isReadyToApply: boolean;
  canOverride: boolean;
  candidateHash: string | null;
  blockers: string[];
  reason: string | null;
}

export interface RollbackEligibility {
  expectedCurrent?: BindingVersion;
  allowed: boolean;
  mode: 'targets' | 'skills';
  restoreRef: string | null;
  reason: string | null;
}

export interface NextRoundGate {
  allowed: boolean;
  isProjectPlan: boolean;
  reason: string | null;
}

export type WriteOperationPhase =
  | 'idle'
  | 'confirming'
  | 'submitting'
  | 'reconciling'
  | 'uncertain'
  | 'conflict'
  | 'error'
  | 'succeeded';

export interface PendingWriteState {
  phase: WriteOperationPhase;
  requestId: string;
  expId: string;
  round: number;
  message: string | null;
  status?: number;
  lastCheckedAt: string | null;
  checkError?: { message: string; status?: number };
}

export interface PendingDeployState extends PendingWriteState {
  candidateHash: string;
}

export interface PendingRollbackState extends PendingWriteState {
  expectedCurrent?: BindingVersion;
  restoreRef: string;
  mode: 'targets' | 'skills';
}

export type ClassifiedErrorKind =
  | 'conflict'
  | 'uncertain'
  | 'permission_denied'
  | 'validation'
  | 'other';

export interface ClassifiedWriteError {
  kind: ClassifiedErrorKind;
  status: number | null;
  code: string | null;
  message: string;
}
