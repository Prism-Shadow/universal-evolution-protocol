import type {
  Draft,
  Experiment,
  NodeId,
  Overview,
  Source,
} from './contract.js';
import type { NodeVisualMode, WireLiveState } from './canvasGeometry.js';
import { inspectBenchmarkComposition } from './selection.js';
import { driverName, sectionLabel, targetLabel } from './skillCatalog.js';
import { generationIssue } from './sessionTasks.js';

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
  removedExpIds?: string[];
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
    ...(draft.catalog ? { catalog: draft.catalog } : {}),
    ...(draft.sessionIndex ? { sessionIndex: draft.sessionIndex } : {}),
    ...(draft.selectedSessions ? { selectedSessions: draft.selectedSessions.map(item => ({ ...item })) } : {}),
    ...(draft.improvementGoal !== undefined ? { improvementGoal: draft.improvementGoal } : {}),
    ...(draft.pendingBenchmarkId !== undefined ? { pendingBenchmarkId: draft.pendingBenchmarkId } : {}),
    ...(draft.pendingNoticeBenchmark ? { pendingNoticeBenchmark: { ...draft.pendingNoticeBenchmark } } : {}),
    ...(draft.imported ? { imported: draft.imported.map(item => ({ ...item })) } : {}),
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
    ...(draft.catalog ? { catalog: draft.catalog } : {}),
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
  } catch {}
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
    const parsed = JSON.parse(raw) as { items?: unknown; currentId?: unknown; removedExpIds?: unknown };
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
        openNode: item.expId && isValidNodeId(item.openNode) && item.openNode !== 'sessions' ? item.openNode : null,
        camera: sanitizeCamera(item.camera),
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      }));
    return {
      namespace,
      currentId: typeof parsed.currentId === 'string' ? parsed.currentId : null,
      items,
      removedExpIds: Array.isArray(parsed.removedExpIds)
        ? parsed.removedExpIds.filter((id): id is string => typeof id === 'string' && Boolean(id))
        : [],
      boundExperiments: {},
    };
  } catch {
    return null;
  }
}

export function saveWorkspace(ws: WorkspaceState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const serialized = {
      currentId: ws.currentId,
      removedExpIds: ws.removedExpIds,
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
  } catch {}
}

function experimentName(exp: Experiment, target = exp.target_id) {
  if (target?.startsWith('skill:') && (!exp.name || exp.name === target || exp.name === target.slice(6).split('#')[0])) {
    return targetLabel(target);
  }
  return exp.name;
}

export function reconcileOverview(prev: WorkspaceState | null, overview: Overview): WorkspaceState {
  const baseItems: CanvasItem[] = prev && prev.namespace === overview.namespace ? prev.items : [];
  const removedExpIds = prev?.namespace === overview.namespace ? prev.removedExpIds ?? [] : [];
  const boundExperiments: Record<string, Experiment> =
    prev && prev.namespace === overview.namespace ? { ...prev.boundExperiments } : {};

  for (const exp of overview.experiments) {
    boundExperiments[exp.exp_id] = exp;
  }

  const knownExpIds = new Set(baseItems.map((item) => item.expId).filter((id): id is string => Boolean(id)));
  // Keep removed experiments available in history without recreating their cards on refresh.
  for (const id of removedExpIds) knownExpIds.add(id);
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
    const canvas = createCanvas(experimentName(exp) || `实验 ${exp.exp_id}`, syncDraftWithOverview({}, overview, exp), true);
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
    removedExpIds,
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
  const benchmarkId = exp?.benchmark_id ?? next.benchmark?.benchmark_id;
  if (benchmarkId) {
    const freshBench = overview.benchmarks.find((b) => b.benchmark_id === benchmarkId);
    if (freshBench) next.benchmark = freshBench;
    else if (exp?.benchmark_id && next.benchmark?.benchmark_id !== benchmarkId) {
      next.benchmark = { benchmark_id: benchmarkId, name: '本轮题库' };
    }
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
  canvas: Pick<CanvasItem, 'draft'>,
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
  const expId = ws.items.find((item) => item.id === id)?.expId;
  const items = ws.items.filter((item) => item.id !== id);
  const currentId =
    ws.currentId === id ? (items.find((item) => !item.archived)?.id ?? null) : ws.currentId;
  const removedExpIds = expId && !items.some(item => item.expId === expId)
    ? [...new Set([...(ws.removedExpIds ?? []), expId])]
    : ws.removedExpIds;
  return { ...ws, currentId, items, removedExpIds };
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
    removedExpIds: ws.removedExpIds?.filter(id => id !== exp.exp_id),
    boundExperiments: { ...ws.boundExperiments, [exp.exp_id]: exp },
    items: ws.items.map((item) => {
      if (item.id !== id) return item;
      const name = experimentName(exp, exp.target_id ?? item.draft.target?.target_id);
      return {
        ...item,
        expId: exp.exp_id,
        round: nextRound,
        name: !item.named && name ? name : item.name,
        named: item.named || Boolean(name),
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

export function openRunRecord(ws: WorkspaceState, exp: Experiment): WorkspaceState {
  const item = ws.items.find(c => c.expId === exp.exp_id);
  let next: WorkspaceState;
  if (item) {
    next = item.archived ? unarchiveCanvas(ws, item.id) : selectCanvas(ws, item.id);
    next = setCanvasRound(next, item.id, exp.current_round);
  } else {
    const created = addCanvas(ws);
    next = bindCanvasExperiment(created, created.currentId!, exp);
  }
  const report = isAppliedStatus(exp.status) || isFinishedStatus(exp.status) || wasCancelled(exp.status);
  return setCanvasOpenNode(next, next.currentId!, report ? 'delivery' : 'engine');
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
  'inconclusive',
  'no_change',
  'compared',
  'diagnosis_only',
  'gate_rejected',
  'rolled_back',
  'rejected',
  'passed',
]);

const FAILED_STATUSES = new Set(['failed', 'error']);

function wasCancelled(status?: string): boolean {
  return ['canceled', 'cancelled'].includes(normStatus(status));
}

function normStatus(status?: string): string {
  return (status ?? '').trim().toLowerCase();
}

export function isRunningStatus(status?: string): boolean {
  return RUNNING_STATUSES.has(normStatus(status));
}

export function isUnstartedStatus(status?: string): boolean {
  return ['draft', 'created', 'pending', 'ready'].includes(normStatus(status));
}

export function isPlanningRound(exp: Experiment, round: number): boolean {
  return round === exp.current_round && !exp.run_id && isUnstartedStatus(exp.status);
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
  canvas: Pick<CanvasItem, 'round' | 'draft'>,
  overview: Overview,
  exp?: Experiment,
): { text: string; tone: 'idle' | 'ok' | 'live' | 'bad' } {
  const src = resolveSource(canvas, overview, exp);
  if (exp) {
    if (canvas.round < exp.current_round) return { text: '历史记录', tone: 'idle' };
    if (isPlanningRound(exp, canvas.round)) return { text: '待启动', tone: 'idle' };
    if (wasCancelled(exp.status)) return { text: '已结束', tone: 'idle' };
    if (isRunningStatus(exp.status)) return { text: '运行中', tone: 'live' };
    if (isPausedStatus(exp.status)) return { text: '已暂停', tone: 'live' };
    if (isAppliedStatus(exp.status)) return { text: '已应用', tone: 'ok' };
    if (isFailedStatus(exp.status)) return { text: '执行异常', tone: 'bad' };
    if (normStatus(exp.status) === 'awaiting_deploy') return { text: '待应用', tone: 'live' };
    if (normStatus(exp.status) === 'inconclusive') return { text: '证据不足', tone: 'ok' };
    if (normStatus(exp.status) === 'no_change') return { text: '无改动', tone: 'ok' };
    if (normStatus(exp.status) === 'compared') return { text: '已对照', tone: 'ok' };
    if (normStatus(exp.status) === 'diagnosis_only') return { text: '仅诊断', tone: 'ok' };
    if (normStatus(exp.status) === 'gate_rejected') return { text: '未通过', tone: 'bad' };
    if (normStatus(exp.status) === 'rolled_back') return { text: '已回滚', tone: 'ok' };
    if (isFinishedStatus(exp.status)) return { text: '已完成', tone: 'ok' };
  }
  if (isSessionFault(overview, src)) return { text: '连接异常', tone: 'bad' };
  if (!src) {
    return overview.sources.length === 0
      ? { text: '待接入来源', tone: 'idle' }
      : { text: '待扫描', tone: 'idle' };
  }
  if (canvas.draft.target && canvas.draft.benchmark) {
    return { text: '准备就绪', tone: 'ok' };
  }
  return { text: '准备实验', tone: 'idle' };
}

export function stageIndex(canvas: CanvasItem, overview: Overview, exp?: Experiment): 0 | 1 | 2 | 3 {
  if (exp) {
    if (canvas.round < exp.current_round || wasCancelled(exp.status)) return 3;
    if (isPlanningRound(exp, canvas.round)) return 2;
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
  if (canvas.draft.target) score += 0.2;
  if (canvas.draft.imported?.length) score += 0.1;
  if (canvas.draft.benchmark) score += 0.14;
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
  const hasTarget = Boolean(canvas.draft.target || exp?.target_id);
  const hasBench = Boolean(canvas.draft.benchmark);
  const imported = Boolean(canvas.draft.imported?.length);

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
    if (fault && canvas.draft.catalog?.skills.some(t => overview.sources.some(s => s.source_id === t.source_id))) {
      states.skill = 'available';
    }
    return states;
  }

  states.skill = hasTarget ? 'complete' : exp ? 'available' : 'current';
  states.sessions = exp || hasBench ? (imported ? 'complete' : 'available') : imported || hasTarget ? 'current' : 'available';
  states.bench = hasBench ? 'complete' : exp ? 'available' : 'locked';

  if (exp) {
    if (canvas.round < exp.current_round || wasCancelled(exp.status)) {
      states.engine = 'complete';
      states.delivery = 'available';
    } else if (isPlanningRound(exp, canvas.round)) {
      states.engine = 'current';
      states.delivery = 'locked';
    } else if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) {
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
  const catalog = canvas.draft.catalog;
  const imported = canvas.draft.imported?.length ?? 0;

  switch (id) {
    case 'agent': {
      if (src) {
        const multi = (catalog?.sources.length ?? 0) > 1;
        return {
          title: driverName(src),
          detail: multi && !canvas.draft.target ? `已连接 · 共 ${catalog!.sources.length} 个 Harness` : '已连接 · 查看来源',
          action: multi && !exp ? '切换来源' : '查看来源',
        };
      }
      return {
        title: '连接 Agent',
        detail:
          overview.sources.length > 0
            ? '发现 Agent 与全局 Skills'
            : '请先接入本机项目',
        action: overview.sources.length > 0 ? '启动扫描' : '接入 Agent',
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
        detail: src ? '待核验连接能力' : '等待连接 Agent',
        action: '查看连接',
      };
    }
    case 'skill': {
      const targetId = canvas.draft.target?.target_id ?? exp?.target_id;
      if (targetId) {
        const [skill, section] = targetId.split('#');
        return {
          title: targetId.startsWith('skill:') ? skill!.slice(6) : targetId,
          detail: targetId.startsWith('skill:') ? section ? `分段 · ${sectionLabel(section)}` : '整个 Skill'
            : canvas.draft.target?.scope ?? exp?.scope ?? '本轮目标',
          action: '调整目标',
        };
      }
      return {
        title: '优化目标',
        detail: connected
          ? catalog
            ? catalog.issues.length
              ? `已同步 ${catalog.skills.length} 个 · 部分失败`
              : catalog.skills.length ? `已同步 ${catalog.skills.length} 个全局 Skill` : '未发现全局 Skill'
            : '选择要改进的 Skill'
          : '等待扫描全局 Skills',
        action: catalog && !catalog.skills.length ? '查看扫描结果' : '选择优化对象',
      };
    }
    case 'sessions': {
      const ready = !!canvas.draft.benchmark || !!exp;
      const index = canvas.draft.sessionIndex;
      if (imported) {
        return {
          title: '历史会话',
          detail: `已导入 ${imported} 条会话`,
          action: ready ? '查看会话' : generationIssue(canvas.draft)?.action ?? '生成测试题库',
        };
      }
      if (index) {
        return {
          title: '历史会话',
          detail: `已读取 ${index.items.length} 条会话`,
          action: exp ? '查看会话' : '选择会话',
        };
      }
      return {
        title: '历史会话',
        detail: !src || !connected ? '等待连接 Agent'
          : !canvas.draft.target || ready ? `扫描 ${driverName(src)} 会话` : `来源 · ${driverName(src)}`,
        action: '扫描会话',
      };
    }
    case 'bench': {
      const bench = canvas.draft.benchmark;
      if (bench) {
        const comp = inspectBenchmarkComposition(bench);
        const detail = comp.isSingleRealDraft
          ? '草稿 · 仅有 1 道真实题'
          : comp.isSyntheticFourCase
            ? `训练 ${bench.diagnostic} 题 · 测试 ${bench.holdout} 题（含合成测试集）`
            : comp.breakdownLabel ?? bench.name;
        return {
          title: '测试题库',
          detail,
          action: '查看题库',
        };
      }
      return {
        title: '测试题库',
        detail: exp ? '查看实验题库' : imported ? '等待生成测试题库' : '等待导入历史会话',
        action: exp ? '查看题库' : '',
      };
    }
    case 'engine': {
      const round = canvas.round;
      const plan = [`第 ${round} 轮`, canvas.draft.algorithm,
        canvas.draft.runs && `每题 ${canvas.draft.runs} 次`].filter(Boolean).join(' · ');
      if (exp) {
        if (round < exp.current_round) {
          return { title: '自进化引擎', detail: `第 ${round} 轮历史记录`, action: '查看详情' };
        }
        if (isPlanningRound(exp, round)) {
          return { title: '自进化引擎', detail: `第 ${round} 轮待启动`, action: '查看计划' };
        }
        if (wasCancelled(exp.status)) {
          return { title: '自进化引擎', detail: `第 ${round} 轮已结束`, action: '查看记录' };
        }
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
          detail: plan,
          action: '核对与启动',
        };
      }
      if (canvas.draft.target && canvas.draft.benchmark) {
        return {
          title: '自进化引擎',
          detail: plan,
          action: '设置实验',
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
        if (round < exp.current_round) {
          return { title: '验证与应用', detail: `第 ${round} 轮历史记录`, action: '查看报告' };
        }
        if (isPlanningRound(exp, round)) {
          return { title: '验证与应用', detail: `等待第 ${round} 轮验证`, action: '' };
        }
        if (wasCancelled(exp.status)) {
          return { title: '验证与应用', detail: '验证已提前结束', action: '查看记录' };
        }
        if (normStatus(exp.status) === 'rolled_back') {
          return { title: '验证与应用', detail: `第 ${round} 轮已回滚`, action: '查看报告' };
        }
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
            detail: `第 ${round} 轮已通过`,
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
            detail: `第 ${round} 轮${isPausedStatus(exp.status) ? '已暂停' : '进行中'}`,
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
  const viaSessions = !!canvas.draft.imported?.length;
  const historical = Boolean(exp && canvas.round < exp.current_round);
  const working = Boolean(!historical && exp && isRunningStatus(exp.status));
  const applied = Boolean(!historical && exp && isAppliedStatus(exp.status));
  const finishedOrApplied = historical || applied || Boolean(exp && isFinishedStatus(exp.status));
  const blocked = Boolean(!historical && exp && isFailedStatus(exp.status));

  return {
    source: states.agent === 'complete',
    receipt: done('adapter'),
    collect: viaSessions,
    samples: viaSessions && done('bench'),
    get: done('adapter') && (Boolean(canvas.draft.catalog?.skills.length) || done('skill') || Boolean(exp)),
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
