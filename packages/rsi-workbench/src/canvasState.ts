import type {
  Draft,
  Experiment,
  NodeId,
  Overview,
  Source,
} from './contract.js';
import type { NodeVisualMode, WireLiveState } from './canvasGeometry.js';

export type ThemeMode = 'light' | 'dark' | 'auto';

export interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasItem {
  id: string;
  name: string;
  named: boolean;
  pinned: boolean;
  archived: boolean;
  draft: Draft;
  expId?: string;
  round: number;
  openNode: NodeId | null;
  camera: CameraState;
  createdAt: number;
}

export interface WorkspaceState {
  namespace: string;
  currentId: string | null;
  items: CanvasItem[];
  boundExperiments: Record<string, Experiment>;
}

export interface UiPrefs {
  theme: ThemeMode;
  reduced: boolean;
  collapsed: boolean;
}

const PREFS_KEY = 'uep-workbench-prefs-v1';
const WORKSPACE_PREFIX = 'uep-workbench-ws-v1:';

const DEFAULT_CAMERA: CameraState = { x: 0, y: 0, zoom: 1 };

export function newCanvasId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'c_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
}

export function createCanvas(name = '未命名实验', draft: Draft = {}, named = name !== '未命名实验'): CanvasItem {
  return {
    id: newCanvasId(),
    name,
    named,
    pinned: false,
    archived: false,
    draft: cloneDraft(draft),
    round: 1,
    openNode: null,
    camera: { ...DEFAULT_CAMERA },
    createdAt: Date.now(),
  };
}

function cloneDraft(draft: Draft): Draft {
  return {
    ...(draft.source ? { source: { ...draft.source } } : {}),
    ...(draft.target ? { target: { ...draft.target } } : {}),
    ...(draft.benchmark ? { benchmark: { ...draft.benchmark } } : {}),
    ...(draft.runs !== undefined ? { runs: draft.runs } : {}),
    ...(draft.algorithm !== undefined ? { algorithm: draft.algorithm } : {}),
    ...(draft.evidence ? { evidence: [...draft.evidence] } : {}),
  };
}

function cloneDraftWithoutEvidence(draft: Draft): Draft {
  return {
    ...(draft.source ? { source: { ...draft.source } } : {}),
    ...(draft.target ? { target: { ...draft.target } } : {}),
    ...(draft.benchmark ? { benchmark: { ...draft.benchmark } } : {}),
    ...(draft.runs !== undefined ? { runs: draft.runs } : {}),
    ...(draft.algorithm !== undefined ? { algorithm: draft.algorithm } : {}),
  };
}

export function storageKeyForNamespace(namespace: string): string {
  return WORKSPACE_PREFIX + (namespace || 'default');
}

export function loadUiPrefs(): UiPrefs {
  const defaults: UiPrefs = { theme: 'auto', reduced: false, collapsed: false };
  try {
    if (typeof localStorage === 'undefined') return defaults;
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<UiPrefs>;
    const theme: ThemeMode =
      parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'auto'
        ? parsed.theme
        : 'auto';
    return {
      theme,
      reduced: Boolean(parsed.reduced),
      collapsed: Boolean(parsed.collapsed),
    };
  } catch {
    return defaults;
  }
}

export function saveUiPrefs(prefs: UiPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors in restricted or private browser modes.
  }
}

function isValidNodeId(v: unknown): v is NodeId {
  return (
    v === 'agent' ||
    v === 'adapter' ||
    v === 'skill' ||
    v === 'sessions' ||
    v === 'bench' ||
    v === 'engine' ||
    v === 'delivery'
  );
}

function sanitizeCamera(raw: unknown): CameraState {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CAMERA };
  const c = raw as Partial<CameraState>;
  const x = typeof c.x === 'number' && Number.isFinite(c.x) ? c.x : 0;
  const y = typeof c.y === 'number' && Number.isFinite(c.y) ? c.y : 0;
  const zoom =
    typeof c.zoom === 'number' && Number.isFinite(c.zoom)
      ? Math.min(2.5, Math.max(0.55, c.zoom))
      : 1;
  return { x, y, zoom };
}

export function loadWorkspace(namespace: string): WorkspaceState | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(storageKeyForNamespace(namespace));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { items?: unknown; currentId?: unknown };
    if (!Array.isArray(parsed.items)) return null;
    const rawItems: unknown[] = parsed.items;
    const items: CanvasItem[] = rawItems
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        id: typeof item.id === 'string' && item.id ? item.id : newCanvasId(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name : '未命名实验',
        named: Boolean(item.named),
        pinned: Boolean(item.pinned),
        archived: Boolean(item.archived),
        draft: {},
        ...(typeof item.expId === 'string' && item.expId ? { expId: item.expId } : {}),
        round: typeof item.round === 'number' && item.round >= 1 ? Math.floor(item.round) : 1,
        openNode: isValidNodeId(item.openNode) ? item.openNode : null,
        camera: sanitizeCamera(item.camera),
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      }));
    return {
      namespace,
      currentId: typeof parsed.currentId === 'string' ? parsed.currentId : null,
      items,
      boundExperiments: {},
    };
  } catch {
    return null;
  }
}

export function saveWorkspace(ws: WorkspaceState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    // Only persist view/binding metadata (never draft or session evidence).
    const serialized = {
      currentId: ws.currentId,
      items: ws.items.map((item) => ({
        id: item.id,
        name: item.name,
        named: item.named,
        pinned: item.pinned,
        archived: item.archived,
        ...(item.expId ? { expId: item.expId } : {}),
        round: item.round,
        openNode: item.openNode,
        camera: item.camera,
        createdAt: item.createdAt,
      })),
    };
    localStorage.setItem(storageKeyForNamespace(ws.namespace), JSON.stringify(serialized));
  } catch {
    // Ignore persistence failures.
  }
}

export function reconcileOverview(prev: WorkspaceState | null, overview: Overview): WorkspaceState {
  const baseItems: CanvasItem[] = prev && prev.namespace === overview.namespace ? prev.items : [];
  const boundExperiments: Record<string, Experiment> =
    prev && prev.namespace === overview.namespace ? { ...prev.boundExperiments } : {};

  for (const exp of overview.experiments) {
    boundExperiments[exp.exp_id] = exp;
  }

  const knownExpIds = new Set(baseItems.map((item) => item.expId).filter((id): id is string => Boolean(id)));
  const items: CanvasItem[] = baseItems.map((item) => {
    const exp = item.expId ? boundExperiments[item.expId] : undefined;
    const syncedDraft = syncDraftWithOverview(item.draft, overview, exp);
    return {
      ...item,
      draft: syncedDraft,
    };
  });

  for (const exp of overview.experiments) {
    if (knownExpIds.has(exp.exp_id)) continue;
    const matchedSource = overview.sources.find((s) => s.source_id === exp.source_id);
    const canvas = createCanvas(exp.name || `实验 ${exp.exp_id}`, matchedSource ? { source: matchedSource } : {}, true);
    canvas.expId = exp.exp_id;
    canvas.round = exp.current_round >= 1 ? exp.current_round : 1;
    items.push(canvas);
    knownExpIds.add(exp.exp_id);
  }

  if (items.length === 0) {
    items.push(createCanvas('未命名实验'));
  }

  const prevCurrent = prev && prev.namespace === overview.namespace ? prev.currentId : null;
  const activeValid = items.some((x) => x.id === prevCurrent && !x.archived);
  const firstActive = items.find((x) => !x.archived)?.id ?? null;

  return {
    namespace: overview.namespace,
    currentId: activeValid ? prevCurrent : firstActive,
    items,
    boundExperiments,
  };
}

function syncDraftWithOverview(draft: Draft, overview: Overview, exp?: Experiment): Draft {
  const next = cloneDraft(draft);
  if (next.source) {
    const freshSource = overview.sources.find((s) => s.source_id === next.source?.source_id);
    if (freshSource) next.source = freshSource;
  } else if (exp) {
    const expSource = overview.sources.find((s) => s.source_id === exp.source_id);
    if (expSource) next.source = expSource;
  }
  if (next.target) {
    const freshTarget = overview.targets.find(
      (t) =>
        t.target_id === next.target?.target_id &&
        t.source_id === next.target?.source_id &&
        t.scope === next.target?.scope,
    );
    if (freshTarget && !next.target.version) next.target = freshTarget;
  }
  if (next.benchmark) {
    const freshBench = overview.benchmarks.find((b) => b.benchmark_id === next.benchmark?.benchmark_id);
    if (freshBench) next.benchmark = freshBench;
  }
  return next;
}

export function resolveExperiment(
  ws: WorkspaceState,
  overview: Overview,
  canvas?: CanvasItem | null,
): Experiment | undefined {
  if (!canvas?.expId) return undefined;
  return overview.experiments.find((e) => e.exp_id === canvas.expId) ?? ws.boundExperiments[canvas.expId];
}

export function resolveSource(
  canvas: CanvasItem,
  overview: Overview,
  exp?: Experiment,
): Source | undefined {
  if (canvas.draft.source) {
    return (
      overview.sources.find((s) => s.source_id === canvas.draft.source?.source_id) ??
      canvas.draft.source
    );
  }
  if (exp) {
    return overview.sources.find((s) => s.source_id === exp.source_id);
  }
  return undefined;
}

export function addCanvas(ws: WorkspaceState, duplicateFrom?: CanvasItem): WorkspaceState {
  const baseName = duplicateFrom ? `${duplicateFrom.name} 副本` : '未命名实验';
  let name = baseName;
  let seq = 2;
  while (ws.items.some((item) => item.name === name)) {
    name = `${baseName} ${seq++}`;
  }
  // Duplicating a canvas copies configuration draft without session evidence, bound runs, or results.
  const item = createCanvas(
    name,
    duplicateFrom ? cloneDraftWithoutEvidence(duplicateFrom.draft) : {},
    Boolean(duplicateFrom),
  );
  return {
    ...ws,
    currentId: item.id,
    items: [item, ...ws.items],
  };
}

export function selectCanvas(ws: WorkspaceState, id: string): WorkspaceState {
  if (!ws.items.some((item) => item.id === id)) return ws;
  return { ...ws, currentId: id };
}

export function renameCanvas(ws: WorkspaceState, id: string, rawName: string): WorkspaceState {
  const name = rawName.trim();
  if (!name) return ws;
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, name, named: true } : item)),
  };
}

export function togglePinCanvas(ws: WorkspaceState, id: string): WorkspaceState {
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item)),
  };
}

export function archiveCanvas(ws: WorkspaceState, id: string): WorkspaceState {
  const items = ws.items.map((item) => (item.id === id ? { ...item, archived: true } : item));
  const currentId =
    ws.currentId === id ? (items.find((item) => !item.archived)?.id ?? null) : ws.currentId;
  return { ...ws, currentId, items };
}

export function unarchiveCanvas(ws: WorkspaceState, id: string): WorkspaceState {
  const items = ws.items.map((item) => (item.id === id ? { ...item, archived: false } : item));
  return { ...ws, currentId: id, items };
}

export function removeLocalCanvas(ws: WorkspaceState, id: string): WorkspaceState {
  const items = ws.items.filter((item) => item.id !== id);
  const currentId =
    ws.currentId === id ? (items.find((item) => !item.archived)?.id ?? null) : ws.currentId;
  return { ...ws, currentId, items };
}

export function setCanvasDraft(ws: WorkspaceState, id: string, next: Draft): WorkspaceState {
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, draft: cloneDraft(next) } : item)),
  };
}

export function bindCanvasExperiment(ws: WorkspaceState, id: string, exp: Experiment): WorkspaceState {
  const nextRound = exp.current_round >= 1 ? Math.floor(exp.current_round) : 1;
  return {
    ...ws,
    boundExperiments: { ...ws.boundExperiments, [exp.exp_id]: exp },
    items: ws.items.map((item) => {
      if (item.id !== id) return item;
      return {
        ...item,
        expId: exp.exp_id,
        round: nextRound,
        name: !item.named && exp.name ? exp.name : item.name,
        named: item.named || Boolean(exp.name),
      };
    }),
  };
}

export function setCanvasRound(ws: WorkspaceState, id: string, round: number): WorkspaceState {
  const normalized = Number.isFinite(round) && round >= 1 ? Math.floor(round) : 1;
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, round: normalized } : item)),
  };
}

export function setCanvasOpenNode(
  ws: WorkspaceState,
  id: string,
  node: NodeId | null,
): WorkspaceState {
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, openNode: node } : item)),
  };
}

export function setCanvasCamera(
  ws: WorkspaceState,
  id: string,
  camera: CameraState,
): WorkspaceState {
  return {
    ...ws,
    items: ws.items.map((item) => (item.id === id ? { ...item, camera } : item)),
  };
}

// ── Experiment status classification ──────────────────────────────

const RUNNING_STATUSES = new Set([
  'running',
  'queued',
  'evaluating',
  'diagnosing',
  'generating',
  'verifying',
  'in_progress',
]);

const PAUSED_STATUSES = new Set(['paused', 'pausing']);

const APPLIED_STATUSES = new Set(['applied', 'deployed']);

const FINISHED_STATUSES = new Set([
  'awaiting_deploy',
  'completed',
  'finished',
  'ready',
  'inconclusive',
  'no_change',
  'rejected',
  'passed',
]);

const FAILED_STATUSES = new Set(['failed', 'error', 'canceled', 'cancelled']);

function normStatus(status?: string): string {
  return (status ?? '').trim().toLowerCase();
}

export function isRunningStatus(status?: string): boolean {
  return RUNNING_STATUSES.has(normStatus(status));
}

export function isPausedStatus(status?: string): boolean {
  return PAUSED_STATUSES.has(normStatus(status));
}

export function isAppliedStatus(status?: string): boolean {
  return APPLIED_STATUSES.has(normStatus(status));
}

export function isFinishedStatus(status?: string): boolean {
  return FINISHED_STATUSES.has(normStatus(status));
}

export function isFailedStatus(status?: string): boolean {
  return FAILED_STATUSES.has(normStatus(status));
}

export function motorStageFromStatus(status?: string): 0 | 1 | 2 | 3 {
  const s = normStatus(status);
  if (s === 'diagnosing') return 1;
  if (s === 'generating') return 2;
  if (s === 'verifying' || isFinishedStatus(s) || isAppliedStatus(s)) return 3;
  return 0;
}

export function isSessionFault(overview: Overview, source?: Source): boolean {
  if (!source) return false;
  const known = overview.sources.some((s) => s.source_id === source.source_id);
  if (!known) return true;
  const session = overview.session;
  if (session.adapter_error || session.error) return true;
  if (session.connected === false) return true;
  if (typeof session.status === 'string' && ['error', 'offline', 'disconnected'].includes(session.status)) {
    return true;
  }
  return false;
}

export function statusLabel(
  canvas: CanvasItem,
  overview: Overview,
  exp?: Experiment,
): { text: string; tone: 'idle' | 'ok' | 'live' | 'bad' } {
  const src = resolveSource(canvas, overview, exp);
  if (exp) {
    if (isRunningStatus(exp.status)) return { text: '运行中', tone: 'live' };
    if (isPausedStatus(exp.status)) return { text: '已暂停', tone: 'live' };
    if (isAppliedStatus(exp.status)) return { text: '已应用', tone: 'ok' };
    if (isFailedStatus(exp.status)) return { text: '执行异常', tone: 'bad' };
    if (normStatus(exp.status) === 'awaiting_deploy') return { text: '待应用', tone: 'live' };
    if (normStatus(exp.status) === 'inconclusive') return { text: '证据不足', tone: 'ok' };
    if (normStatus(exp.status) === 'no_change') return { text: '无改动', tone: 'ok' };
    if (isFinishedStatus(exp.status)) return { text: '已完成', tone: 'ok' };
  }
  if (isSessionFault(overview, src)) return { text: '连接异常', tone: 'bad' };
  if (!src) {
    return overview.sources.length === 0
      ? { text: '待接入来源', tone: 'idle' }
      : { text: '待选择来源', tone: 'idle' };
  }
  if (canvas.draft.target && canvas.draft.benchmark) {
    return { text: '准备就绪', tone: 'ok' };
  }
  return { text: '准备实验', tone: 'idle' };
}

export function stageIndex(canvas: CanvasItem, overview: Overview, exp?: Experiment): 0 | 1 | 2 | 3 {
  if (exp) {
    if (isAppliedStatus(exp.status) || isFinishedStatus(exp.status) || isFailedStatus(exp.status)) {
      return 3;
    }
    if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) {
      return 2;
    }
  }
  const src = resolveSource(canvas, overview, exp);
  if (!src || isSessionFault(overview, src)) return 0;
  if (canvas.draft.target && canvas.draft.benchmark) return 2;
  return 1;
}

export function completionRatio(
  canvas: CanvasItem,
  overview: Overview,
  exp?: Experiment,
): number {
  if (exp) {
    if (isAppliedStatus(exp.status)) return 1;
    if (isFinishedStatus(exp.status) || isFailedStatus(exp.status)) return 0.94;
    if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) return 0.78;
  }
  const src = resolveSource(canvas, overview, exp);
  if (!src) return 0.08;
  if (isSessionFault(overview, src)) return 0.16;
  let score = 0.3;
  if (canvas.draft.target) score += 0.22;
  if (canvas.draft.benchmark) score += 0.22;
  if (exp) score += 0.1;
  return Math.min(1, score);
}

export function computeNodeStates(
  canvas: CanvasItem,
  overview: Overview,
  exp?: Experiment,
): Record<NodeId, NodeVisualMode> {
  const src = resolveSource(canvas, overview, exp);
  const fault = isSessionFault(overview, src);
  const connected = Boolean(src) && !fault;
  const hasTarget = Boolean(canvas.draft.target);
  const hasBench = Boolean(canvas.draft.benchmark);
  const hasEvidence = (canvas.draft.evidence?.length ?? 0) > 0;

  const states: Record<NodeId, NodeVisualMode> = {
    agent: src ? 'complete' : 'current',
    adapter: fault ? 'fault' : connected ? 'complete' : src ? 'current' : 'locked',
    skill: 'locked',
    sessions: 'locked',
    bench: 'locked',
    engine: 'locked',
    delivery: 'locked',
  };

  if (!connected && !exp) {
    return states;
  }

  states.skill = hasTarget ? 'complete' : exp ? 'available' : 'current';
  states.sessions = hasEvidence ? 'complete' : 'available';
  states.bench = hasBench ? 'complete' : hasTarget ? 'current' : 'available';

  if (exp) {
    if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) {
      states.engine = 'current';
      states.delivery = 'available';
    } else if (isFailedStatus(exp.status)) {
      states.engine = 'fault';
      states.delivery = 'available';
    } else if (isAppliedStatus(exp.status)) {
      states.engine = 'complete';
      states.delivery = 'complete';
    } else if (isFinishedStatus(exp.status)) {
      states.engine = 'complete';
      states.delivery = 'current';
    } else {
      states.engine = 'current';
      states.delivery = 'available';
    }
  } else {
    states.engine = hasTarget && hasBench ? 'current' : 'locked';
    states.delivery = 'locked';
  }

  return states;
}

export interface NodeContent {
  title: string;
  detail: string;
  action: string;
  optional?: boolean;
}

export function computeNodeContent(
  canvas: CanvasItem,
  overview: Overview,
  id: NodeId,
  exp?: Experiment,
): NodeContent {
  const src = resolveSource(canvas, overview, exp);
  const fault = isSessionFault(overview, src);
  const connected = Boolean(src) && !fault;
  const sourceTargets = src
    ? overview.targets.filter((t) => t.source_id === src.source_id)
    : overview.targets;

  switch (id) {
    case 'agent': {
      if (src) {
        return {
          title: src.driver === 'codex' ? 'Codex' : src.driver === 'claude_code' ? 'Claude Code' : src.name,
          detail: overview.sources.length > 1 && !exp ? `${overview.sources.length} 个 Agent · 切换` : '已选来源 · 切换',
          action: '切换来源',
        };
      }
      return {
        title: '连接 Agent',
        detail:
          overview.sources.length > 0
            ? `已有 ${overview.sources.length} 个可用来源`
            : '请先接入本机项目',
        action: overview.sources.length > 0 ? '选择来源' : '接入 Agent',
      };
    }
    case 'adapter': {
      if (fault) {
        return {
          title: '需要重新连接',
          detail: src ? `${src.name}（${src.driver}）连接不可用` : '连接器不可用',
          action: '检查连接',
        };
      }
      if (connected && src) {
        return {
          title: '连接检查',
          detail: '连接器已就绪',
          action: '查看能力',
        };
      }
      return {
        title: '连接检查',
        detail: src ? '待核验连接能力' : '等待选择或接入 Agent',
        action: '查看连接',
      };
    }
    case 'skill': {
      const target = canvas.draft.target;
      if (target) {
        return {
          title: target.target_id.replace(/^skill:/, ''),
          detail: target.target_id.startsWith('skill:') ? '整个 Skill' : target.scope,
          action: '调整目标',
        };
      }
      return {
        title: '优化目标',
        detail: connected
          ? sourceTargets.length > 0
            ? `已同步 ${sourceTargets.length} 个目标可选`
            : '选择要改进的 Skill'
          : '先接入来源后再选目标',
        action: '选择目标',
      };
    }
    case 'sessions': {
      const count = canvas.draft.evidence?.length ?? 0;
      return {
        title: '历史会话',
        detail:
          count > 0
            ? `已引用 ${count} 条会话证据`
            : exp
              ? '可回看或补充会话证据'
              : '从会话中提取训练题',
        action: '选择会话',
        optional: count === 0,
      };
    }
    case 'bench': {
      const bench = canvas.draft.benchmark;
      if (bench) {
        const counts =
          bench.diagnostic !== undefined || bench.holdout !== undefined
            ? ` · 训练 ${bench.diagnostic ?? 0} / 测试 ${bench.holdout ?? 0}`
            : '';
        return {
          title: '测试题库',
          detail: `${bench.name}${counts}`,
          action: '切换题库',
        };
      }
      return {
        title: '测试题库',
        detail:
          overview.benchmarks.length > 0
            ? `已有 ${overview.benchmarks.length} 套题库可选`
            : '请先生成或导入题库',
        action: overview.benchmarks.length ? '选择题库' : '新建题库',
      };
    }
    case 'engine': {
      const round = canvas.round;
      if (exp) {
        if (isRunningStatus(exp.status)) {
          return {
            title: '自进化引擎',
            detail: `运行中 · 第 ${round} 轮`,
            action: '查看进度',
          };
        }
        if (isPausedStatus(exp.status)) {
          return {
            title: '自进化引擎',
            detail: `第 ${round} 轮已暂停`,
            action: '查看与恢复',
          };
        }
        if (isFailedStatus(exp.status)) {
          return {
            title: '自进化引擎',
            detail: `第 ${round} 轮执行异常`,
            action: '排查详情',
          };
        }
        if (isFinishedStatus(exp.status) || isAppliedStatus(exp.status)) {
          return {
            title: '自进化引擎',
            detail: `第 ${round} 轮已完成`,
            action: '查看详情',
          };
        }
        return {
          title: '自进化引擎',
          detail: `${canvas.draft.algorithm || '默认算法'} · 第 ${round} 轮`,
          action: '核对与启动',
        };
      }
      if (canvas.draft.target && canvas.draft.benchmark) {
        const runs = canvas.draft.runs ? `每题 ${canvas.draft.runs} 次 · ` : '';
        return {
          title: '自进化引擎',
          detail: `${canvas.draft.algorithm || '默认算法'} · ${runs}第 ${round} 轮`,
          action: '核对计划',
        };
      }
      const missing =
        !canvas.draft.target && !canvas.draft.benchmark
          ? '等待目标和题库'
          : !canvas.draft.target
            ? '等待优化目标'
            : '等待测试题库';
      return {
        title: '自进化引擎',
        detail: missing,
        action: '打开引擎',
      };
    }
    case 'delivery': {
      const round = canvas.round;
      if (exp) {
        if (isAppliedStatus(exp.status)) {
          return {
            title: '验证与应用',
            detail: `第 ${round} 轮已应用`,
            action: '查看报告',
          };
        }
        if (normStatus(exp.status) === 'awaiting_deploy') {
          return {
            title: '验证与应用',
            detail: `第 ${round} 轮通过验证，待确认写回`,
            action: '审阅并应用',
          };
        }
        if (isFinishedStatus(exp.status)) {
          return {
            title: '验证与应用',
            detail: `第 ${round} 轮结果已就绪`,
            action: '查看结果',
          };
        }
        if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) {
          return {
            title: '验证与应用',
            detail: `第 ${round} 轮进行中，结束后查看结论`,
            action: '查看入口',
          };
        }
        if (isFailedStatus(exp.status)) {
          return {
            title: '验证与应用',
            detail: `第 ${round} 轮未完成`,
            action: '查看结果',
          };
        }
        return {
          title: '验证与应用',
          detail: `第 ${round} 轮结果与交付`,
          action: '查看入口',
        };
      }
      return {
        title: '验证与应用',
        detail: '等待独立测试结果',
        action: '打开交付',
      };
    }
  }
}

export function computeWireLiveState(
  canvas: CanvasItem,
  states: Record<NodeId, NodeVisualMode>,
  exp?: Experiment,
): WireLiveState {
  const done = (id: NodeId): boolean => states[id] === 'complete';
  const viaSessions = done('sessions');
  const working = Boolean(exp && isRunningStatus(exp.status));
  const applied = Boolean(exp && isAppliedStatus(exp.status));
  const finishedOrApplied = Boolean(exp && (isFinishedStatus(exp.status) || isAppliedStatus(exp.status)));
  const blocked = Boolean(exp && isFailedStatus(exp.status));

  return {
    source: states.agent === 'complete',
    receipt: done('adapter'),
    collect: viaSessions,
    samples: viaSessions,
    direct: done('skill') && !viaSessions,
    get: done('adapter') && (done('skill') || Boolean(exp)),
    bind: done('skill'),
    benchmark: done('bench'),
    candidate: Boolean(exp && (working || finishedOrApplied || isPausedStatus(exp.status))),
    deliver: finishedOrApplied || applied,
    working,
    applied,
    blocked,
  };
}

export function shortLabels(items: CanvasItem[]): Map<string, string> {
  const labels = new Map<string, string>();
  const codes = items.map((e) => {
    const unnamed = e.name.match(/^未命名实验(?: (\d+))?$/);
    if (unnamed) return unnamed[1] ?? '1';
    const latin = e.name.match(/^[A-Za-z0-9]{1,3}/);
    return latin ? latin[0] : Array.from(e.name).slice(0, 2).join('');
  });
  const used = new Set<string>();
  items.forEach((item, i) => {
    const base = codes[i] ?? 'E';
    let text = base;
    let n = 2;
    while (used.has(text)) {
      const first = Array.from(base)[0] ?? 'E';
      text = first + String(n++);
    }
    used.add(text);
    labels.set(item.id, text);
  });
  return labels;
}
