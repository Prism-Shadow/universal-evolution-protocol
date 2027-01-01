export interface TokenUsageCounts {
  count?: number;
  input: number | null;
  cached_input: number | null;
  uncached_input: number | null;
  output: number | null;
  missing_usage?: number;
  missing_cache_split?: number;
}

export interface StageResourceUsage extends TokenUsageCounts {
  stage: 'diagnostic' | 'holdout' | 'diagnose' | 'propose';
  attempt: number;
  grader?: boolean;
  duration_ms: number | null;
}

export interface StageMetricEntry {
  tokens?: TokenUsageCounts;
  duration_ms?: number | null;
  score?: number;
}

export interface TrialCounts {
  recorded: number;
  scored: number;
  invalid: number;
  interrupted: number;
  unconfirmed: number;
}

export interface TrialLedgerRow {
  split: 'diagnostic' | 'holdout';
  case_id: string;
  side: 'baseline' | 'candidate';
  attempt: number;
  status: 'scored' | 'invalid' | 'interrupted' | 'unconfirmed';
  score: number | null;
  unrounded_score?: number | null;
  failure?: string | null;
  duration_ms?: number | null;
  tokens?: TokenUsageCounts;
  grader_tokens?: TokenUsageCounts;
  evidence_digest?: string | null;
}

export interface ModelCallRecord {
  attempt: number;
  stage: 'diagnose' | 'propose';
  retry?: number;
  outcome: string;
  duration_ms: number;
  tokens?: TokenUsageCounts;
}

export interface RepeatStatistics {
  count: number;
  mean: number | null;
  sample_variance: number | null;
  sample_stddev: number | null;
  perfect?: number | null;
  full_rate?: number | null;
  precise?: boolean;
  all_zero?: boolean;
}

export interface CaseFindingTag {
  label: string;
  kind: string;
}

export interface CaseVersionColumn {
  attempt: number;
  scores: number[];
  failures: string[];
  source: 'case' | 'ledger' | 'missing' | 'conflict';
  statistics: (RepeatStatistics & { mean: number }) | null;
  mean_delta?: number | null;
  findings?: CaseFindingTag[];
}

export interface SplitCaseRow {
  case_id: string;
  versions: CaseVersionColumn[];
}

export interface SplitSideSummary {
  mean: number;
  pooled_stddev: number | null;
  full_rate: number | null;
  perfect_trials: number | null;
  scored_trials: number;
  all_perfect_cases: number | null;
  all_perfect_rate: number | null;
  all_zero_cases: number;
  all_zero_rate: number;
  unknown_full_cases: number;
}

export interface SplitComparison {
  attempt: number;
  paired_cases: number;
  improved: number;
  regressed: number;
  unchanged: number;
  baseline: SplitSideSummary | null;
  candidate: SplitSideSummary | null;
  mean_delta: number | null;
  full_rate_delta_pp: number | null;
}

export interface SplitVersionSummary {
  attempt: number;
  complete_cases: number;
  scored_trials: number;
  summary: SplitSideSummary | null;
}

export interface SplitReport {
  planned_cases: number;
  versions: SplitVersionSummary[];
  comparisons: SplitComparison[];
  cases?: SplitCaseRow[];
}

export interface ReportStatistics {
  diagnostic: SplitReport;
  holdout: SplitReport | null;
  resources?: StageResourceUsage[];
}

export interface LegacySideCaseScore {
  case_id: string;
  score: number;
  runs: number[];
}

export interface LegacySideScores {
  score: number;
  tokens?: TokenUsageCounts;
  excluded?: number;
  tool_calls?: number | null;
  case_count?: number;
  cases?: LegacySideCaseScore[];
}

export interface RegressionItem {
  split: 'diagnostic' | 'holdout';
  case_id: string;
  baseline_score: number;
  candidate_score: number;
  delta?: number;
}

export interface DiagnosticCheckItem {
  source: string;
  id: string;
  status?: string;
  earned?: number;
  possible?: number | null;
  category?: string;
}

export interface DiagnosticTrialEvidence {
  ref?: string;
  score: number;
  quality: string;
  checks: DiagnosticCheckItem[];
  issues: string[];
  omitted_tools?: number;
}

export interface DiagnosticEvidenceCase {
  case_id: string;
  statistics: RepeatStatistics;
  trials: DiagnosticTrialEvidence[];
}

export interface FindingItem {
  label: string;
  evidence_summary: string;
  case_ids?: string[];
  attribution?: {
    kind?: string;
    hypothesis?: string;
    evidence_refs?: string[];
    preserve?: string[];
  };
}

export interface RepairItem {
  cluster_id: string;
  change: string;
  expected_behavior?: string;
}

export interface AttemptCaseDelta {
  case_id: string;
  baseline: number;
  candidate: number;
}

export interface AttemptRecord {
  candidate_hash?: string;
  score: number;
  reason?: string | null;
  cases?: AttemptCaseDelta[];
  diagnosis?: string | null;
  rationale?: string | null;
  evidence?: DiagnosticEvidenceCase[];
  candidate?: string | null;
}

export interface RetryRecord {
  attempt: number;
  stage: 'diagnose' | 'propose';
  reason: string;
}

export interface EvaluationFailure {
  reason: string;
  stop_requested?: boolean;
  exit_code?: number | null;
  split?: 'diagnostic' | 'holdout';
  case_id?: string;
  side?: 'baseline' | 'candidate';
  attempt?: number;
}

export interface RoundReport {
  exp_id: string;
  round: number;
  run_id?: string | null;
  status?: string;
  result?: string;
  error?: string | null;
  stage?: string | null;
  attempt?: number | null;
  pause_reason?: string | null;
  mode?: 'evolve' | 'observe' | 'comparison' | 'manual' | string;
  benchmark_id?: string;
  runs_per_case: number;
  concurrency?: number;
  algorithm?: string | null;
  algorithm_version?: string | null;
  completed?: number;
  max_trials?: number;
  gate?: string | null;
  gate_policy?: string;
  reasons?: string[];
  proof_issued?: boolean;
  proof_valid?: boolean;
  applied?: boolean;
  rolled_back?: boolean;
  can_apply?: boolean;
  can_rollback?: boolean;
  blockers?: string[];
  confirm?: string | null;
  diagnostic_policy?: string;
  retry_trials?: number;
  retries?: RetryRecord[];
  max_model_retries?: number;
  retry_exhausted?: string | null;
  selected_attempt?: number | null;
  attempts?: AttemptRecord[];
  statistics?: ReportStatistics;
  trial_counts?: TrialCounts | null;
  stage_metrics?: Record<string, StageMetricEntry | undefined>;
  token_usage?: {
    total: TokenUsageCounts | null;
    trials: TokenUsageCounts | null;
    grader: TokenUsageCounts | null;
    model: TokenUsageCounts | null;
  };
  evaluation_failure?: EvaluationFailure | null;
  evaluation_failure_scope?: EvaluationFailure | null;
  diagnostic: {
    baseline: LegacySideScores | null;
    candidate: LegacySideScores | null;
  };
  holdout: {
    baseline: LegacySideScores | null;
    candidate: LegacySideScores | null;
  };
  regressions?: RegressionItem[];
  before?: string | null;
  candidate?: string | null;
  trials?: TrialLedgerRow[];
  model_calls?: ModelCallRecord[];
  findings?: FindingItem[];
  other_findings?: FindingItem[];
  baseline_evidence?: DiagnosticEvidenceCase[];
  candidate_evidence?: DiagnosticEvidenceCase[];
  repairs?: RepairItem[];
  archived_repairs?: RepairItem[];
}

export interface BindingVersion {
  binding_id: string;
  digest: string;
  generation: number;
}

export interface WriteReceipt {
  restore_ref: string;
  binding_id: string;
  applied_version: BindingVersion;
  previous_version: BindingVersion;
  locator?: string;
  applied_at?: string;
}

export interface RoundDeployedInfo {
  backup_id?: string;
  restore_ref?: string;
  request_id?: string;
  deployed_at?: string;
  override?: boolean;
}

export interface TargetProofRef {
  proof?: {
    expires_at?: string;
  };
}

export interface ExperimentRoundSummary {
  round: number;
  status: string;
  stages?: Record<string, { status?: string } | undefined>;
  gate_status?: string | null;
  gate_reasons?: string[];
  // The proof issuer records holdout comparisons without a split.
  regressions?: Array<Omit<RegressionItem, 'split'> & { split?: RegressionItem['split'] }>;
  base_version_tag?: string;
  candidate_version_tag?: string | null;
  base_binding?: BindingVersion | null;
  candidate_binding?: BindingVersion & { candidate_digest?: string } | null;
  base_value?: unknown;
  candidate_value?: unknown;
  candidate_hash?: string | null;
  candidate_diff?: {
    added?: string[];
    modified?: string[];
    removed?: string[];
  } | null;
  proof_sha256?: string | null;
  proof_key_id?: string | null;
  target_proof_ref?: TargetProofRef | null;
  write_receipt?: WriteReceipt | null;
  deployed?: RoundDeployedInfo | null;
  completed_trials?: number;
  max_trials?: number;
  diagnostic_baseline_score?: number | null;
  diagnostic_candidate_score?: number | null;
  holdout_baseline_score?: number | null;
  holdout_candidate_score?: number | null;
  blockers?: string[];
}

export interface TargetReplicaView {
  target_id: string;
  kind?: string;
  scope: string;
  binding_id: string;
  locator?: string;
  current_version?: BindingVersion;
  last_rollback_receipt?: WriteReceipt;
  baseline_version?: string;
  live_version?: string | null;
  latest_rsi_version?: string;
  latest_verified_version?: string | null;
  live_sync_state?: string;
  capabilities?: {
    observe?: boolean;
    experiment?: boolean;
    publish?: boolean;
    rollback?: boolean;
  };
}

export interface TargetVersionRow {
  version_tag?: string;
  status?: string;
  binding_id?: string;
  asset_digest?: string;
  harness_generation?: number;
  restore_ref?: string | null;
  exp_id?: string | null;
  round?: number | null;
  is_live?: boolean;
}

export interface ExperimentDetail {
  exp_id: string;
  project_id?: string;
  source_id: string;
  agent_id?: string | null;
  connection_modes?: string[];
  benchmark_id: string;
  skill_name?: string;
  target_kind?: string;
  target_id?: string;
  binding_id?: string;
  scope?: string;
  operation?: string;
  target_replica?: TargetReplicaView;
  eval_environment?: string;
  runs_per_case?: number;
  concurrency?: number;
  runtime?: {
    provider?: string;
    model_id?: string;
    thinking?: string;
    runner?: string;
    endpoint?: string;
  };
  gate_policy?: string;
  algorithm?: string;
  algorithm_version?: string;
  current_round: number;
  status: string;
  verification_mode?: string;
  project?: unknown;
  active_run?: {
    run_id?: string;
    round?: number;
    status?: string;
    pause_reason?: string | null;
  } | null;
  latest_run?: {
    run_id?: string;
    round?: number;
    status?: string;
    events_count?: number;
  } | null;
  rounds: ExperimentRoundSummary[];
}

export interface SessionPermissions {
  scopes: string[];
  permissions: string[];
  canRead: boolean;
  canReview: boolean;
  canRun: boolean;
  canDeploy: boolean;
  canOverride: boolean;
  canRollback: boolean;
  diagnosticPolicy?: string;
}
