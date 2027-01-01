import type { ExtractionPolls } from './extractionPolling';

export type Api = <T = unknown>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
export type NodeId = 'agent' | 'adapter' | 'skill' | 'sessions' | 'bench' | 'engine' | 'delivery';
export interface Source { source_id: string; name: string; driver: string; global_skills?: boolean; project_id?:string; agent_id?:string; codex_home?:string; }
export interface LocalDiscovery {
  revision: string;
  sources: Array<Pick<Source, 'source_id' | 'driver' | 'name'> & {
    scope: 'global' | 'project';
    workspace?: string;
  }>;
}
export interface Target {
  source_id: string;
  target_id: string;
  scope: string;
  binding_id?: string;
  version?: string;
  sections?: string[];
  path?: string;
  backup_ref?: string;
}
export interface SkillCatalog {
  scannedScope?:string;
  sources: Source[];
  skills: Target[];
  issues: string[];
}
export interface SessionSkillEvidence {
  name: string;
  layer: "installed" | "loaded" | "used";
  method: string;
  confidence: "deterministic" | "heuristic";
}
export interface SessionItem {
  source_id: string;
  session_id: string;
  started_at?: string;
  updated_at?: string;
  status?: string;
  title?: string;
  workspace_name?: string;
  active_skills?: string[];
  skill_evidence?: SessionSkillEvidence[];
  stored_revision?: number;
  content_sha256?: string;
  metadata_sha256?: string;
  on_demand?: boolean;
}
export interface SessionRef extends SessionItem {
  stored_revision: number;
  turn: number;
  // Only explicit per-experiment edits override the task read from the snapshot.
  edits?: { statement?: string; rubric?: string };
}
export interface ImportedSession extends SessionItem {
  turn?: number;
  edits?: SessionRef['edits'];
  statement: string;
  rubric: string;
}
export interface Benchmark {
  benchmark_id: string;
  split_digest?: string;
  content_sha256?: string;
  allow_uneven_split?: boolean;
  name: string;
  diagnostic?: number;
  holdout?: number;
  synthetic_holdout?: boolean;
  origin_counts?: { real: number; synthetic: number };
  draft_only?: boolean;
  origin_kind?: string;
}
export interface Experiment {
  exp_id: string; source_id: string; current_round: number; name: string; status: string; run_id?: string;
  target_id?: string; scope?: string; benchmark_id?: string;
}
export interface Overview {
  namespace: string;
  local_discovery?: LocalDiscovery;
  sources: Source[];
  targets: Target[];
  benchmarks: Benchmark[];
  experiments: Experiment[];
  session: Record<string, unknown>;
}
export interface Draft {
  source?: Source;
  connector?: { sourceId: string; driver: string; version?: string; name?:string };
  history?: 'skipped' | 'confirmed';
  materialAllowed?: boolean;
  retainedRound?: number;
  write?: {expId:string; round:number; candidateHash:string; requestId:string; verifiedVersion?:string};
  planRef?: { expId: string; round: number; planId: string };
  catalog?: SkillCatalog;
  sessionIndex?: { items: SessionItem[]; next: number | null; stored?: boolean };
  imported?: ImportedSession[];
  restoreSessions?: SessionRef[];
  reservedExpId?: string;
  restoredBenchmarkId?: string;
  selectedTurns?: Record<string, number>;
  useExistingBank?: boolean;
  mode?: 'evolve' | 'observe' | 'comparison';
  trainRuns?: string;
  concurrency?: string;
  candidate?: string;
  bankEditor?: {
    title: string;
    diagnostic: Array<{ statement: string; rubric: string }>;
    holdout: Array<{ statement: string; rubric: string }>;
  };
  selectedSessions?: SessionItem[];
  improvementGoal?: string;
  pendingBenchmarkId?: string;
  pendingNoticeBenchmark?: Benchmark;
  target?: Target;
  benchmark?: Benchmark;
  runs?: string;
  algorithm?: string;
  algorithmForm?: import('./algorithmConfig').AlgorithmForm;
  evidence?: string[];
}
export type DraftUpdate = Draft | ((current: Draft) => Draft);
export interface PanelProps {
  api: Api;
  host?: 'penguin' | 'browser';
  localConnection?: import('react').ReactElement;
  localSourceActions?: import('react').ReactElement;
  overview: Overview;
  canvasId: string;
  node: NodeId;
  draft: Draft;
  setDraft: (next: DraftUpdate) => void;
  onReadback?: (message:string, verifiedVersion:string) => void;
  finishStep?: () => void;
  experiment?: Experiment;
  bind: (experiment: Experiment) => void;
  round: number;
  setRound: (round: number) => void;
  open: (node: NodeId | null) => void;
  refresh: () => void;
  refreshKey?: number;
  scanSkills?: () => void;
  scanSessions?: () => void;
  generateBench?: () => void;
  scanError?: string;
  boundSessionId?: string;
  onBoundSessionChange?: (sessionId: string) => void;
  extractionPolls?: ExtractionPolls;
}
