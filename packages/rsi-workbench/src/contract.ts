export type Api = <T = unknown>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
export type NodeId = 'agent' | 'adapter' | 'skill' | 'sessions' | 'bench' | 'engine' | 'delivery';
export interface Source { source_id: string; name: string; driver: string; global_skills?: boolean; }
export interface Target {
  source_id: string;
  target_id: string;
  scope: string;
  binding_id?: string;
  version?: string;
  sections?: string[];
}
export interface SkillCatalog {
  sources: Source[];
  skills: Target[];
  issues: string[];
}
export interface SessionItem {
  source_id: string;
  session_id: string;
  started_at?: string;
  title?: string;
  workspace_name?: string;
}
export interface ImportedSession extends SessionItem {
  statement: string;
  rubric: string;
}
export interface Benchmark { benchmark_id: string; name: string; diagnostic?: number; holdout?: number; }
export interface Experiment {
  exp_id: string; source_id: string; current_round: number; name: string; status: string; run_id?: string;
  target_id?: string; scope?: string; benchmark_id?: string;
}
export interface Overview {
  namespace: string;
  sources: Source[];
  targets: Target[];
  benchmarks: Benchmark[];
  experiments: Experiment[];
  session: Record<string, unknown>;
}
export interface Draft {
  source?: Source;
  catalog?: SkillCatalog;
  sessionIndex?: { items: SessionItem[]; next: number | null };
  imported?: ImportedSession[];
  target?: Target;
  benchmark?: Benchmark;
  runs?: string;
  algorithm?: string;
  evidence?: string[];
}
export interface PanelProps {
  api: Api;
  overview: Overview;
  canvasId: string;
  node: NodeId;
  draft: Draft;
  setDraft: (next: Draft) => void;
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
}
