import type {
  Draft,
  DraftUpdate,
  Experiment,
  NodeId,
  Overview,
  Source,
} from './contract.js';
import type { NodeVisualMode, WireLiveState } from './canvasGeometry.js';
import { buildExtractContextSignature } from './penguinDispatch.js';
import { driverName, targetLabel } from './skillCatalog.js';
import { draftInputs, inputTarget, restoreDraft } from './draftStorage.js';
import { mergeWorkspace, workspaceSnapshot } from './workspaceMerge.js';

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
    ...(draft.write ? {write:draft.write} : {}),
    ...(draft.connector ? {connector: draft.connector} : {}),
    ...(draft.history ? {history: draft.history} : {}),
    ...(draft.materialAllowed ? {materialAllowed:true} : {}),
    ...(draft.planRef ? {planRef: draft.planRef} : {}),
    ...(draft.retainedRound ? {retainedRound:draft.retainedRound} : {}),
    ...(draft.catalog ? { catalog: draft.catalog } : {}),
    ...(draft.sessionIndex ? { sessionIndex: draft.sessionIndex } : {}),
    ...(draft.restoreSessions ? { restoreSessions: draft.restoreSessions } : {}),
    ...(draft.reservedExpId ? { reservedExpId: draft.reservedExpId } : {}),
    ...(draft.restoredBenchmarkId ? { restoredBenchmarkId: draft.restoredBenchmarkId } : {}),
    ...(draft.selectedTurns ? { selectedTurns: draft.selectedTurns } : {}),
    ...(draft.useExistingBank ? { useExistingBank: true } : {}),
    ...(draft.bankEditor ? { bankEditor: draft.bankEditor } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(draft.trainRuns !== undefined ? {trainRuns:draft.trainRuns} : {}),
    ...(draft.concurrency !== undefined ? { concurrency: draft.concurrency } : {}),
    ...(draft.candidate !== undefined ? { candidate: draft.candidate } : {}),
    ...(draft.selectedSessions ? { selectedSessions: draft.selectedSessions.map(item => ({ ...item })) } : {}),
    ...(draft.improvementGoal !== undefined ? { improvementGoal: draft.improvementGoal } : {}),
    ...(draft.pendingBenchmarkId !== undefined ? { pendingBenchmarkId: draft.pendingBenchmarkId } : {}),
    ...(draft.pendingNoticeBenchmark ? { pendingNoticeBenchmark: { ...draft.pendingNoticeBenchmark } } : {}),
    ...(draft.imported ? { imported: draft.imported.map(item => ({ ...item })) } : {}),
    ...(draft.source ? { source: { ...draft.source } } : {}),
    ...(draft.target ? { target: { ...draft.target } } : {}),
    ...(draft.benchmark ? { benchmark: { ...draft.benchmark } } : {}),
    ...(draft.runs !== undefined ? { runs: draft.runs } : {}),
    ...(draft.algorithmForm && {algorithmForm:{...draft.algorithmForm}}),
    ...(draft.algorithm !== undefined ? { algorithm: draft.algorithm } : {}),
    ...(draft.evidence ? { evidence: [...draft.evidence] } : {}),
  };
}

function cloneDraftWithoutEvidence(draft: Draft): Draft {
  // A copy is a new experiment. Never inherit a grant, a live scan or a pending dispatch.
  const { evidence, write, materialAllowed, planRef, retainedRound, sessionIndex, pendingBenchmarkId, pendingNoticeBenchmark, reservedExpId, restoredBenchmarkId, ...copy } = draft;
  return cloneDraft(copy);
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

export function loadWorkspace(namespace: string, withTabInputs = true): WorkspaceState | null {
  return readWorkspace(namespace, withTabInputs);
}

function readWorkspace(namespace: string, withTabInputs: boolean, snapshot?: unknown): WorkspaceState | null {
  try {
    const parsed = (snapshot ?? JSON.parse(localStorage.getItem(storageKeyForNamespace(namespace)) ?? 'null')) as {
      items?: unknown; currentId?: unknown; removedExpIds?: unknown;
    };
    if (!parsed) return null;
    if (!Array.isArray(parsed.items)) return null;
    let inputs: Record<string, unknown> = {};
    let selected: string | undefined;
    if (withTabInputs) {
      try {
        const values = JSON.parse(sessionStorage.getItem(storageKeyForNamespace(namespace)) ?? '{}');
        if (values && typeof values === 'object') {
          inputs = values.items ?? values;
          if (typeof values.currentId === 'string') selected = values.currentId;
        }
      } catch { /* A missing or corrupt tab cache must not hide saved experiments. */ }
    }
    const rawItems: unknown[] = parsed.items;
    const items: CanvasItem[] = rawItems
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        id: typeof item.id === 'string' && item.id ? item.id : newCanvasId(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name : '未命名实验',
        named: Boolean(item.named),
        pinned: Boolean(item.pinned),
        archived: Boolean(item.archived),
        draft: restoreDraft(item.refs, typeof item.id === 'string' ? inputs[item.id] : undefined),
        ...(typeof item.expId === 'string' && item.expId ? { expId: item.expId } : {}),
        round: typeof item.round === 'number' && item.round >= 1 ? Math.floor(item.round) : 1,
        openNode: isValidNodeId(item.openNode) ? item.openNode : null,
        camera: sanitizeCamera(item.camera),
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      }));
    return {
      namespace,
      currentId: selected && items.some(item => item.id === selected && !item.archived)
        ? selected : typeof parsed.currentId === 'string' ? parsed.currentId : null,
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

type SaveResult = boolean | 'conflict';

type Snapshot = ReturnType<typeof workspaceSnapshot>;
type PendingWrite = { base: Snapshot; next: Snapshot };

function saveTabInputs(ws: WorkspaceState, pending?: PendingWrite): boolean {
  try {
    const items = Object.fromEntries(ws.items.map(item => [item.id, draftInputs(item.draft)]));
    sessionStorage.setItem(storageKeyForNamespace(ws.namespace), JSON.stringify({ currentId: ws.currentId, items, pending }));
    return true;
  } catch { return false; }
}

function saveReferences(namespace: string, next: Snapshot, base?: Snapshot): SaveResult {
  try {
    if (base && JSON.stringify(next) === JSON.stringify(base)) return true;
    const disk = workspaceSnapshot(loadWorkspace(namespace, false));
    const persisted = JSON.stringify(disk);
    const merged = !base || JSON.stringify(base) === persisted
      ? { snapshot: next, conflict: false } : mergeWorkspace(base, next, disk);
    const result = JSON.stringify(merged.snapshot);
    if (result !== persisted) localStorage.setItem(storageKeyForNamespace(namespace), result);
    return merged.conflict ? 'conflict' : true;
  } catch { return false; }
}

export function saveWorkspace(ws: WorkspaceState, previous?: WorkspaceState | null): SaveResult {
  const saved = saveTabInputs(ws);
  const shared = saveReferences(ws.namespace, workspaceSnapshot(ws),
    previous === undefined ? undefined : workspaceSnapshot(previous));
  return saved && shared;
}

// Reload can cancel a pending lock request. Replay only that tab's changes, using
// the same validation and conflict checks as a normal save.
function resumeWorkspace(namespace: string) {
  const disk = loadWorkspace(namespace);
  const previous = workspaceSnapshot(disk);
  try {
    const pending = JSON.parse(sessionStorage.getItem(storageKeyForNamespace(namespace)) ?? 'null')?.pending;
    if (pending?.base && pending.next) {
      const before = readWorkspace(namespace, false, pending.base);
      const next = readWorkspace(namespace, true, pending.next);
      if (before && next) {
        const base = workspaceSnapshot(before);
        const merged = mergeWorkspace(base, workspaceSnapshot(next), previous);
        // Retain conflicting edits in memory so the user can copy them before refreshing.
        if (merged.conflict) return { initial: next, previous: base };
        return { initial: readWorkspace(namespace, true, merged.snapshot), previous };
      }
    }
  } catch { /* Ignore corrupt or inaccessible tab storage. */ }
  return { initial: disk, previous };
}

export function workspaceWriter(namespace: string) {
  const restored = resumeWorkspace(namespace);
  let previous = restored.previous;
  let generation = 0;
  return {
    namespace, initial: restored.initial,
    async save(ws: WorkspaceState): Promise<SaveResult> {
      if (ws.namespace !== namespace) return false;
      const ticket = ++generation;
      const next = workspaceSnapshot(ws);
      if (JSON.stringify(next) === JSON.stringify(previous)) return saveTabInputs(ws);
      const locks = globalThis.navigator?.locks;
      // Only references go into the pending write. Edits always stay in this tab.
      const saved = saveTabInputs(ws, locks ? { base: previous, next } : undefined);
      const commit = () => {
        if (ticket !== generation) return true;
        const result = saveReferences(namespace, next, previous);
        if (result === true) previous = next;
        const complete = locks && result !== false ? saveTabInputs(ws) : saved;
        return complete && result;
      };
      try {
        return locks ? await locks.request(storageKeyForNamespace(namespace), commit) : commit();
      } catch { return false; }
    },
  };
}

function experimentName(exp: Experiment, target = exp.target_id) {
  if (target?.startsWith('skill:') && (!exp.name || exp.name === target || exp.name === target.slice(6).split('#')[0])) {
    return targetLabel(target);
  }
  return exp.name;
}

export function unsyncedExperiments(
  ws: Pick<WorkspaceState, 'namespace' | 'items' | 'removedExpIds'>, overview: Overview,
) {
  if (overview.namespace !== ws.namespace) return [];
  const known = new Set([...ws.items.flatMap(item => [item.expId, item.draft.reservedExpId]), ...(ws.removedExpIds ?? [])]);
  return overview.experiments.filter(exp => {
    if (known.has(exp.exp_id)) return false;
    known.add(exp.exp_id);
    return true;
  });
}

export function reconcileOverview(prev: WorkspaceState | null, overview: Overview, syncNew = true): WorkspaceState {
  const baseItems: CanvasItem[] = prev && prev.namespace === overview.namespace ? prev.items : [];
  const removedExpIds = prev?.namespace === overview.namespace ? prev.removedExpIds ?? [] : [];
  const boundExperiments: Record<string, Experiment> =
    prev && prev.namespace === overview.namespace ? { ...prev.boundExperiments } : {};

  for (const exp of overview.experiments) {
    boundExperiments[exp.exp_id] = exp;
  }

  const items: CanvasItem[] = baseItems.map((item) => {
    const exp = item.expId ? boundExperiments[item.expId] : undefined;
    const syncedDraft = syncDraftWithOverview(item.draft, overview, exp);
    return {
      ...item,
      draft: syncedDraft,
    };
  });

  const pending = syncNew ? unsyncedExperiments({
    namespace: overview.namespace, items, removedExpIds,
  }, overview) : [];
  for (const exp of pending) {
    const canvas = createCanvas(experimentName(exp) || `实验 ${exp.exp_id}`, syncDraftWithOverview({}, overview, exp), true);
    canvas.expId = exp.exp_id;
    canvas.round = exp.current_round >= 1 ? exp.current_round : 1;
    items.push(canvas);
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

export function reservedExperiment(draft: Draft, overview?: Overview) {
  if (!draft.reservedExpId) return;
  return overview?.experiments.find(exp =>
    exp.exp_id === draft.reservedExpId && isPlanningRound(exp, 1) &&
    exp.source_id === draft.source?.source_id && exp.target_id === draft.target?.target_id &&
    (exp.scope ?? 'default') === draft.target?.scope && exp.benchmark_id === draft.benchmark?.benchmark_id);
}

function syncDraftWithOverview(draft: Draft, overview: Overview, exp?: Experiment): Draft {
  const next = cloneDraft(draft);
  if (exp?.status==='rolled_back' && next.write?.expId===exp.exp_id && next.write.round===exp.current_round) delete next.write;
  if (next.reservedExpId && overview.experiments.some(row => row.exp_id === next.reservedExpId) &&
      !reservedExperiment(next, overview)) delete next.reservedExpId;
  if (exp && next.source?.source_id !== exp.source_id) {
    next.source = overview.sources.find(s => s.source_id === exp.source_id);
    delete next.target;
    delete next.connector;
    delete next.history;
    delete next.imported;
    delete next.restoreSessions;
    delete next.selectedSessions;
    delete next.evidence;
  }
  if (next.source) {
    const freshSource = overview.sources.find((s) => s.source_id === next.source?.source_id);
    if (freshSource) next.source = freshSource;
  }
  if (exp?.target_id && (next.target?.target_id !== exp.target_id || next.target.scope !== (exp.scope ?? 'default'))) {
    next.target = { source_id: exp.source_id, target_id: exp.target_id, scope: exp.scope ?? 'default' };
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
  if (inputTarget(next.target) !== inputTarget(draft.target)) {
    delete next.candidate;
    delete next.improvementGoal;
  }
  if (next.restoredBenchmarkId) {
    const arrived = overview.benchmarks.find(b => b.benchmark_id === next.restoredBenchmarkId);
    if (arrived) {
      next.pendingNoticeBenchmark = arrived;
      delete next.restoredBenchmarkId;
    }
  }
  const benchmarkId = exp?.benchmark_id ?? next.benchmark?.benchmark_id;
  if (benchmarkId) {
    const freshBench = overview.benchmarks.find((b) => b.benchmark_id === benchmarkId);
    if (freshBench) next.benchmark = { ...next.benchmark, ...freshBench,
      ...(next.benchmark?.draft_only && next.benchmark.content_sha256===freshBench.content_sha256 ? {draft_only:true}:{}),
    };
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

// These fields are fixed by POST /verifications. Changing them requires a fresh allocation.
function allocationSettings(draft: Draft) {
  return JSON.stringify([
    draft.source?.source_id, draft.target?.target_id, draft.target?.scope, draft.target?.binding_id,
    draft.target?.version, draft.benchmark?.benchmark_id, draft.runs, draft.algorithm, draft.mode,
    draft.algorithmForm, draft.trainRuns, draft.concurrency, draft.evidence,
  ]);
}

export function setCanvasDraft(ws: WorkspaceState, id: string, next: DraftUpdate): WorkspaceState {
  return {
    ...ws,
    items: ws.items.map(item => {
      if (item.id !== id) return item;
      const draft = cloneDraft(typeof next === 'function' ? next(item.draft) : next);
      if (draft.reservedExpId && draft.reservedExpId === item.draft.reservedExpId &&
          allocationSettings(draft) !== allocationSettings(item.draft)) delete draft.reservedExpId;
      // Reverting an edit must not give an older extraction permission to replace the user's selection again.
      if (draft.pendingBenchmarkId && draft.pendingBenchmarkId === item.draft.pendingBenchmarkId &&
          buildExtractContextSignature(draft) !== buildExtractContextSignature(item.draft)) {
        delete draft.pendingBenchmarkId;
      }
      return { ...item, draft };
    }),
  };
}

export function bindCanvasExperiment(ws: WorkspaceState, id: string, exp: Experiment): WorkspaceState {
  const origin = ws.items.find(item => item.id === id);
  if (!origin || (origin.expId && origin.expId !== exp.exp_id)) return ws;
  const nextRound = exp.current_round >= 1 ? Math.floor(exp.current_round) : 1;
  const duplicate = ws.items.find(item => item.id !== id && item.expId === exp.exp_id);
  return {
    ...ws,
    currentId: duplicate && duplicate.id === ws.currentId ? id : ws.currentId,
    removedExpIds: ws.removedExpIds?.filter(id => id !== exp.exp_id),
    boundExperiments: { ...ws.boundExperiments, [exp.exp_id]: exp },
    items: ws.items.filter(item => item.id === id || item.expId !== exp.exp_id).map((item) => {
      if (item.id !== id) return item;
      const name = experimentName(exp, exp.target_id ?? item.draft.target?.target_id);
      return {
        ...item,
        expId: exp.exp_id,
        draft: { ...item.draft, reservedExpId: undefined },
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

export function openRunRecord(ws: WorkspaceState, exp: Experiment, overview: Overview): WorkspaceState {
  if (ws.namespace !== overview.namespace) return ws;
  const item = ws.items.find(c => c.expId === exp.exp_id) ??
    ws.items.find(c => !c.expId && reservedExperiment(c.draft, overview)?.exp_id === exp.exp_id);
  let next: WorkspaceState;
  if (item) {
    next = item.archived ? unarchiveCanvas(ws, item.id) : selectCanvas(ws, item.id);
    if (!item.expId) next = bindCanvasExperiment(next, item.id, exp);
    next = setCanvasRound(next, item.id, exp.current_round);
  } else {
    const created = addCanvas(ws);
    next = bindCanvasExperiment(created, created.currentId!, exp);
    next = setCanvasDraft(next, next.currentId!, syncDraftWithOverview({}, overview, exp));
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

export function wasCancelled(status?: string): boolean {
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

export function isRecoverableLocalOffline(
  host: unknown,
  session: Record<string, unknown> | null | undefined,
): boolean {
  if (host !== 'penguin' || !session || session.connected === true) return false;
  if (session.source === 'local_handoff' && session.connected === false) return true;
  return session.configured === false && !['saved', 'env'].includes(String(session.source));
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
    if (isAppliedStatus(exp.status)) return { text: canvas.draft.write?.verifiedVersion ? '已写回' : '待核对回执', tone: 'idle' };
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
      : { text: '待选择', tone: 'idle' };
  }
  if (canvas.draft.target && canvas.draft.benchmark) {
    return { text: '准备就绪', tone: 'ok' };
  }
  return { text: '准备实验', tone: 'idle' };
}

export function stageIndex(canvas: Pick<CanvasItem, 'draft' | 'round'>, overview: Overview, exp?: Experiment): 0 | 1 | 2 | 3 {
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
  if (!src || !canvas.draft.connector || isSessionFault(overview, src)) return 0;
  if (canvas.draft.target && canvas.draft.benchmark && hasSavedSessions(canvas.draft)) return 2;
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
  if (canvas.draft.imported?.length || canvas.draft.restoreSessions?.length) score += 0.1;
  if (canvas.draft.benchmark) score += 0.14;
  if (exp) score += 0.1;
  return Math.min(1, score);
}

export function hasSavedSessions(draft:Draft) {
  const rows=draft.imported ?? draft.restoreSessions;
  return draft.history==='confirmed' && !!draft.source && !!rows?.length && rows.every(row=>
    row.source_id===draft.source?.source_id && !!row.session_id && Number.isSafeInteger(row.stored_revision) && (row.stored_revision??0)>0);
}

export function computeNodeStates(
  canvas: CanvasItem,
  overview: Overview,
  exp?: Experiment,
): Record<NodeId, NodeVisualMode> {
  const src = resolveSource(canvas, overview, exp);
  const { connector, target, benchmark } = canvas.draft;
  const fault = isSessionFault(overview, src);
  const connected = !!src && !src.pending_connection && !fault && connector?.sourceId === src.source_id && connector.driver === src.driver;
  const backedUp = connected && !!target?.version && !!target.backup_ref && target.source_id === src?.source_id;
  const historyReady = backedUp && hasSavedSessions(canvas.draft);
  const ready = historyReady && !!benchmark && !benchmark.draft_only;
  const states: Record<NodeId, NodeVisualMode> = {
    agent: src || exp ? 'complete' : 'current',
    adapter: exp || connected ? 'complete' : !src ? 'locked' : fault ? 'fault' : 'current',
    skill: exp || backedUp ? 'complete' : connected ? 'current' : 'locked',
    sessions: exp || historyReady ? 'complete' : backedUp ? 'current' : 'locked',
    bench: exp || ready ? 'complete' : historyReady ? 'current' : 'locked',
    engine: ready ? 'current' : 'locked',
    delivery: 'locked',
  };
  if (canvas.expId && !exp) return {agent:'locked',adapter:'locked',skill:'locked',sessions:'locked',bench:'locked',engine:'locked',delivery:'locked'};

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
  }

  return states;
}

export interface NodeContent {
  title: string;
  detail: string;
  action: string;
}

export function computeNodeContent(
  canvas: Pick<CanvasItem, 'draft' | 'round'>,
  overview: Overview,
  id: NodeId,
  exp?: Experiment,
): NodeContent {
  const src = resolveSource(canvas, overview, exp);
  const { connector, target, history, imported, restoreSessions, benchmark } = canvas.draft;
  const connected = !!exp || (!!src && !isSessionFault(overview, src) && connector?.sourceId === src.source_id && connector.driver === src.driver);
  switch (id) {
    case 'agent':
      return {title: '① 连接 Agent', detail: src ? `已选择 ${driverName(src)}` : overview.session.connected === false ? '请先连接本机服务' : '选择机器、项目和目标 Agent', action: '选择 Harness'};
    case 'adapter':
      return {title: '② 安装连接器', detail: !src ? '等待选择 Harness' : exp && isAppliedStatus(exp.status) && canvas.round===exp.current_round && canvas.draft.write?.expId===exp.exp_id && canvas.draft.write.round===canvas.round && canvas.draft.write.verifiedVersion
        ? `已写回 · ${canvas.draft.write.verifiedVersion.split(':')[0]?.slice(0,8)}:${canvas.draft.write.verifiedVersion.split(':').at(-1)}` : connected ? `已连接 ${driverName(src)}` : '等待连接', action: '查看连接器'};
    case 'skill': {
      const name = target?.target_id ?? exp?.target_id;
      return {title: '③ 选择优化目标', detail: !connected ? '等待确认连接器' : name && (target?.backup_ref || exp)
        ? `${target?.backup_ref ? '已备份' : '已选'} ${targetLabel(name)}` : canvas.draft.catalog?.scannedScope!==undefined ? `已发现 ${canvas.draft.catalog.skills.length} 个 Skill` : '尚未扫描', action: '查看目标'};
    }
    case 'sessions':
      return {title: '④ 选择历史会话', detail: !target?.backup_ref && !exp ? '等待备份目标' : exp && history === 'skipped'
        ? '本轮未使用历史会话' : imported?.length || restoreSessions?.length ? `已选 ${imported?.length ?? restoreSessions?.length} 条会话`
        : canvas.draft.sessionIndex ? `已读取 ${canvas.draft.sessionIndex.items.length} 条会话` : src ? `来源 · ${driverName(src)}` : '查看会话', action: '查看会话'};
    case 'bench':
      return {title: '⑤ 选择测试题库', detail: benchmark?.draft_only && benchmark.holdout ? `草稿 · 训练 ${benchmark.diagnostic} / 测试 ${benchmark.holdout} · 未核验运行` : benchmark?.draft_only ? (benchmark.origin_counts?.real === 1 && benchmark.diagnostic === 1 && benchmark.holdout === 0 ? '草稿 · 仅有 1 道真实题' : '草稿 · 待补充测试集') : benchmark?.synthetic_holdout ? '含合成测试集' : !hasSavedSessions(canvas.draft) && !exp ? '等待确认历史会话' : benchmark
        ? `${benchmark.name} · 训练 ${benchmark.diagnostic ?? '—'} / 测试 ${benchmark.holdout ?? '—'}` : '导入或复用已有题库', action: '导入 Benchmark'};
    case 'engine': {
      const round = canvas.round;
      const plan = [`第 ${round} 轮`, canvas.draft.algorithm,
        canvas.draft.runs && `每题 ${canvas.draft.runs} 次`].filter(Boolean).join(' · ');
      if (exp) {
        if (round < exp.current_round) {
          return { title: '⑥ 自进化引擎', detail: `第 ${round} 轮历史记录`, action: '查看详情' };
        }
        if (isPlanningRound(exp, round)) {
          return { title: '⑥ 自进化引擎', detail: `第 ${round} 轮待启动`, action: '查看计划' };
        }
        if (wasCancelled(exp.status)) {
          return { title: '⑥ 自进化引擎', detail: `第 ${round} 轮已结束`, action: '查看记录' };
        }
        if (isRunningStatus(exp.status)) {
          return {
            title: '⑥ 自进化引擎',
            detail: `运行中 · 第 ${round} 轮`,
            action: '查看进度',
          };
        }
        if (isPausedStatus(exp.status)) {
          return {
            title: '⑥ 自进化引擎',
            detail: `第 ${round} 轮已暂停`,
            action: '查看与恢复',
          };
        }
        if (isFailedStatus(exp.status)) {
          return {
            title: '⑥ 自进化引擎',
            detail: `第 ${round} 轮执行异常`,
            action: '排查详情',
          };
        }
        if (isFinishedStatus(exp.status) || isAppliedStatus(exp.status)) {
          return {
            title: '⑥ 自进化引擎',
            detail: `第 ${round} 轮已完成`,
            action: '查看详情',
          };
        }
        return {
          title: '⑥ 自进化引擎',
          detail: plan,
          action: '核对与启动',
        };
      }
      if (canvas.draft.target && canvas.draft.benchmark) {
        return {
          title: '⑥ 自进化引擎',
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
        title: '⑥ 自进化引擎',
        detail: missing,
        action: '打开引擎',
      };
    }
    case 'delivery': {
      if (exp && canvas.draft.retainedRound === canvas.round && !isAppliedStatus(exp.status)) return {title:'⑦ 应用结果',detail:'已保留原版',action:'查看报告'};
      const round = canvas.round;
      if (exp) {
        if (round < exp.current_round) {
          return { title: '⑦ 应用结果', detail: `第 ${round} 轮历史记录`, action: '查看报告' };
        }
        if (isPlanningRound(exp, round)) {
          return { title: '⑦ 应用结果', detail: `等待第 ${round} 轮验证`, action: '' };
        }
        if (wasCancelled(exp.status)) {
          return { title: '⑦ 应用结果', detail: '验证已提前结束', action: '查看记录' };
        }
        if (normStatus(exp.status) === 'rolled_back') {
          return { title: '⑦ 应用结果', detail: `第 ${round} 轮已回滚`, action: '查看报告' };
        }
        if (isAppliedStatus(exp.status)) {
          return {
            title: '⑦ 应用结果',
            detail: canvas.draft.write?.verifiedVersion ? `第 ${round} 轮已写回` : canvas.draft.planRef || canvas.draft.write ? '待核对写回回执' : `第 ${round} 轮已应用（历史记录）`,
            action: '查看报告',
          };
        }
        if (normStatus(exp.status) === 'awaiting_deploy') {
          return {
            title: '⑦ 应用结果',
            detail: `第 ${round} 轮已通过`,
            action: '审阅并应用',
          };
        }
        if (isFinishedStatus(exp.status)) {
          return {
            title: '⑦ 应用结果',
            detail: `第 ${round} 轮结果已就绪`,
            action: '查看结果',
          };
        }
        if (isRunningStatus(exp.status) || isPausedStatus(exp.status)) {
          return {
            title: '⑦ 应用结果',
            detail: `第 ${round} 轮${isPausedStatus(exp.status) ? '已暂停' : '进行中'}`,
            action: '查看入口',
          };
        }
        if (isFailedStatus(exp.status)) {
          return {
            title: '⑦ 应用结果',
            detail: `第 ${round} 轮未完成`,
            action: '查看结果',
          };
        }
        return {
          title: '⑦ 应用结果',
          detail: `第 ${round} 轮结果与交付`,
          action: '查看入口',
        };
      }
      return {
        title: '⑦ 应用结果',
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
  const viaSessions = !!(canvas.draft.imported?.length || canvas.draft.restoreSessions?.length);
  const historical = Boolean(exp && canvas.round < exp.current_round);
  const working = Boolean(!historical && exp && isRunningStatus(exp.status));
  const applied = Boolean(!historical && exp && isAppliedStatus(exp.status) && canvas.draft.write?.verifiedVersion);
  const finishedOrApplied = historical || applied || Boolean(exp && isFinishedStatus(exp.status));
  const blocked = Boolean(!historical && exp && isFailedStatus(exp.status));

  return {
    source: states.agent === 'complete',
    receipt: done('adapter'),
    collect: viaSessions,
    samples: viaSessions && done('bench') && !canvas.draft.useExistingBank,
    get: done('adapter') && (Boolean(canvas.draft.catalog?.skills.length) || done('skill') || Boolean(exp)),
    bind: done('skill'),
    benchmark: done('bench'),
    candidate: Boolean(exp && (working || finishedOrApplied || isPausedStatus(exp.status))),
    deliver: applied,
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
