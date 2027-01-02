import type { BudgetReceipt } from './algorithmConfig';
import type { Benchmark, Draft, Experiment, Overview, PanelProps, Source, Target } from './contract';

export type VerificationMode = 'evolve' | 'observe' | 'comparison';
export type SplitName = 'diagnostic' | 'holdout';
export type StageKey = 'diagnose_eval' | 'diagnose' | 'propose' | 'holdout_eval';
export type RunStatus = 'queued' | 'running' | 'pausing' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface SessionAlgorithm {
  name: string;
  display_name?: string;
  version?: string;
  recommended?: boolean;
  requires_model?: boolean;
  required_evidence?: string[];
  supported_operations?: string[];
  supported_target_kinds?: string[];
  stages?: {
    diagnose?: boolean;
    propose?: boolean;
    auto?: boolean;
  };
}

export interface SessionFeatures {
  algorithm_config?: {version: number};
  execution?: string;
  experiment_stages?: Record<string, unknown>;
  experiment_algorithms?: SessionAlgorithm[];
  experiment_runtime?: {
    student_model?: string;
    optimizer_model_id?: string;
    runner?: string;
    endpoint?: string;
    provider?: string;
    model_id?: string;
    ready?: boolean;
    available?: boolean;
    reason?: string;
    [key: string]: unknown;
  };
  verification?: {
    version?: number;
    diagnostic_policy?: 'auto' | 'observe' | 'require_improvement' | string;
  };
}

export interface ParsedSession {
  scopes: string[];
  features: SessionFeatures;
  project_id?: string;
  agent_id?: string | null;
}

export interface SourceHealthResponse {
  ok?: boolean;
  status?: string;
  mode?: string;
  error?: string;
  reason?: string;
  info?: Record<string, unknown>;
  active_skills?: string[];
}

export interface BenchmarkDetail {
  benchmark_id: string;
  allow_uneven_split?: boolean;
  name?: string;
  content_sha256?: string;
  split?: {
    diagnostic: string[];
    holdout: string[];
  };
  cases?: Array<{ case_id: string; question?: string; prompt?: string; [key: string]: unknown }>;
  case_ids?: string[];
}

export interface TargetWithMeta extends Target {
  target_kind?: string;
  kind?: string;
  skill_name?: string;
  operations?: string[];
  operation?: string;
}

export interface RoundStageState {
  status?: string;
  run_id?: string;
}

export interface ExperimentRoundOverview {
  round: number;
  status: string;
  completed_trials?: number;
  max_trials?: number;
  stages?: Record<string, RoundStageState>;
  diagnostic_attempts?: Array<{ score?: number; reason?: string }>;
  model_retries?: Array<{ attempt: number; stage: string; reason: string }>;
  proof_sha256?: string;
  deployed?: boolean;
}

export interface RunSummaryRef {
  run_id: string;
  round: number;
  status: RunStatus | string;
  stage?: string;
  attempt?: number;
  pause_reason?: string;
  events_count?: number;
}

export interface ExperimentDetail {
  algorithm_config?: import('./algorithmConfig').AlgorithmConfig;
  optimizer_model_id?: string;
  target_id?: string;
  scope?: string;
  binding_id?: string;
  exp_id: string;
  source_id: string;
  name?: string;
  status: string;
  current_round: number;
  benchmark_id?: string;
  verification_mode?: VerificationMode;
  algorithm?: string;
  algorithm_version?: string;
  runs_per_case?: number;
  train_runs_per_case?: number;
  concurrency?: number;
  eval_environment?: string;
  runtime?: {
    runner?: string;
    endpoint?: string;
    provider?: string;
    model_id?: string;
  };
  split?: {
    diagnostic: string[];
    holdout: string[];
  };
  target?: {
    scope: string;
    target_id: string;
    version?: { digest?: string; generation?: number };
  };
  active_run?: RunSummaryRef | null;
  latest_run?: RunSummaryRef | null;
  rounds?: ExperimentRoundOverview[];
  seed_session_ids?: string[];
  updated_at?: string;
}

export interface PlanPreview extends BudgetReceipt {
  train_runs_per_case?: number;
  plan_id: string;
  mode: VerificationMode;
  algorithm?: string;
  algorithm_version?: string;
  target: {
    scope: string;
    target_id: string;
    version?: { digest?: string; generation?: number; [key: string]: unknown };
  };
  before: string;
  benchmark_id: string;
  runs_per_case: number;
  concurrency?: number;
  diagnostic: number;
  holdout: number;
  retry_trials: number;
  max_trials: number;
  diagnostic_policy?: string;
  max_model_retries: number;
  candidate?: string;
}

export interface SplitAggregateSummary {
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

export interface CaseRepeatStats {
  count: number;
  mean: number;
  sample_variance: number | null;
  sample_stddev: number | null;
  perfect: number | null;
  full_rate: number | null;
  precise: boolean;
  all_zero: boolean;
}

export interface CaseVersionView {
  attempt: number;
  scores: number[];
  failures: string[];
  source: 'case' | 'ledger' | 'missing' | 'conflict' | string;
  statistics: CaseRepeatStats | null;
  findings?: Array<{ label: string; kind: string }>;
  mean_delta?: number | null;
}

export interface CaseComparisonRow {
  case_id: string;
  versions: CaseVersionView[];
}

export interface SplitComparison {
  attempt: number;
  paired_cases: number;
  improved: number;
  regressed: number;
  unchanged: number;
  baseline: SplitAggregateSummary | null;
  candidate: SplitAggregateSummary | null;
  mean_delta: number | null;
  full_rate_delta_pp: number | null;
}

export interface SplitStatistics {
  planned_cases: number;
  versions: Array<{
    attempt: number;
    complete_cases: number;
    scored_trials: number;
    summary: SplitAggregateSummary | null;
  }>;
  comparisons: SplitComparison[];
  cases?: CaseComparisonRow[];
}

export interface TokenUsageBucket {
  count?: number;
  input?: number;
  cached_input?: number;
  uncached_input?: number;
  output?: number;
  missing_usage?: number;
  missing_cache_split?: number;
}

export interface TrialRecordView {
  split: SplitName;
  case_id: string;
  side: 'baseline' | 'candidate';
  attempt: number;
  status: 'scored' | 'invalid' | 'interrupted' | 'unconfirmed' | string;
  score: number | null;
  unrounded_score?: number | null;
  failure?: string;
  duration_ms?: number;
  tokens?: TokenUsageBucket;
  grader_tokens?: TokenUsageBucket;
  evidence_digest?: string;
}

export interface TrialCounts {
  recorded: number;
  scored: number;
  invalid: number;
  interrupted: number;
  unconfirmed: number;
}

export interface DiagnosticEvidenceTrial {
  ref?: string;
  score: number;
  quality?: 'structured' | 'text' | 'score_only' | 'missing' | 'conflict' | string;
  checks?: Array<{
    source: string;
    id: string;
    status?: string;
    earned?: number;
    possible?: number | null;
    category?: string;
  }>;
  issues?: string[];
  omitted_tools?: number;
}

export interface DiagnosticEvidenceCase {
  case_id: string;
  statistics: CaseRepeatStats;
  trials: DiagnosticEvidenceTrial[];
}

export interface AttemptView {
  score: number;
  reason?: string;
  candidate_hash?: string;
  diagnosis?: string;
  rationale?: string;
  candidate?: string;
  evidence?: DiagnosticEvidenceCase[];
}

export interface FindingItem {
  label: string;
  evidence_summary?: string;
  case_ids?: string[];
  attribution?: {
    kind?: string;
    hypothesis?: string;
    evidence_refs?: string[];
    preserve?: string[];
  };
}

export interface TrialProgress {
  scored: number; planned: number; max_trials: number; invalid: number;
  unconfirmed: number; interrupted: number; retry_trials: number;
}

export interface VerificationReport {
  external_report?: {
    status: string;
    test_skipped_reason?: string;
    budget_status?: 'exceeded' | 'incompatible';
    trial_progress?: {scored:number; planned:number; recorded?:number; max_trials?:number};
  };
  plan_id?: string;
  can_apply?: boolean;
  seq?: number;
  gate_policy?: string;
  trial_progress?: TrialProgress;
  exp_id: string;
  round: number;
  run_id?: string | null;
  status: RunStatus | string;
  result?: string;
  error?: string;
  stage?: StageKey | 'auto' | string;
  attempt?: number;
  pause_reason?: string;
  mode?: VerificationMode;
  algorithm?: string;
  algorithm_version?: string;
  benchmark_id?: string;
  runs_per_case: number;
  concurrency?: number;
  completed: number;
  max_trials?: number;
  retry_trials?: number;
  max_model_retries?: number;
  retry_exhausted?: string;
  selected_attempt?: number | null;
  diagnostic_policy?: string;
  gate?: string;
  reasons?: string[];
  proof_issued?: boolean;
  proof_valid?: boolean;
  applied?: boolean;
  rolled_back?: boolean;
  target?: {
    scope: string;
    target_id: string;
    version?: { digest?: string; generation?: number };
  };
  runtime?: {
    runner?: string;
    endpoint?: string;
    provider?: string;
    model_id?: string;
  };
  statistics?: {
    diagnostic: SplitStatistics;
    holdout: SplitStatistics | null;
    resources?: Array<TokenUsageBucket & {
      attempt: number;
      stage: string;
      grader?: boolean;
      duration_ms?: number;
    }>;
  };
  trial_counts?: TrialCounts | null;
  token_usage?: {
    total?: TokenUsageBucket | null;
    trials?: TokenUsageBucket | null;
    grader?: TokenUsageBucket | null;
    model?: TokenUsageBucket | null;
  };
  evaluation_failure?: {
    reason: string;
    stop_requested?: boolean;
    exit_code?: number;
  };
  evaluation_failure_scope?: {
    split: SplitName;
    case_id: string;
    side: 'baseline' | 'candidate';
    attempt: number;
  };
  attempts?: AttemptView[];
  retries?: Array<{ attempt: number; stage: string; reason: string }>;
  baseline_evidence?: DiagnosticEvidenceCase[];
  candidate_evidence?: DiagnosticEvidenceCase[];
  before?: string;
  candidate?: string;
  trials?: TrialRecordView[];
  findings?: FindingItem[];
  regressions?: Array<{ split: SplitName; case_id: string; baseline_score: number; candidate_score: number }>;
  diagnostic?: { baseline?: { score?: number; case_count?: number } | null; candidate?: { score?: number; case_count?: number } | null };
  holdout?: { baseline?: { score?: number; case_count?: number } | null; candidate?: { score?: number; case_count?: number } | null };
}

export interface RunEventItem {
  trial_progress?: TrialProgress;
  run_id: string;
  seq: number;
  ts: string;
  event: string;
  stage?: string;
  side?: 'baseline' | 'candidate' | string;
  attempt?: number;
  case_id?: string;
  score?: number;
  code?: string;
  gate_status?: string;
  proof_sha256?: string;
  round_status?: string;
  reason?: string;
}

export type StreamConnectionState =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'polling'
  | 'closed'
  | 'error';

export type EngineViewMode = 'plan' | 'dashboard';

export type { Benchmark, Draft, Experiment, Overview, PanelProps, Source, Target };
