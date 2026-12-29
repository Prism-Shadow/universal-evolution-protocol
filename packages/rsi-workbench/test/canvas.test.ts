import { describe, expect, it, vi } from 'vitest';
import type { Experiment, Overview } from '../src/contract.js';
import {
  NODE_ORDER,
  clampCameraMove,
  computeCameraFit,
  computeNodeHeights,
  computeWires,
  tallLayout,
  wideLayout,
} from '../src/canvasGeometry.js';
import { Spring } from '../src/canvasPhysics.js';
import {
  addCanvas,
  bindCanvasExperiment,
  completionRatio,
  loadWorkspace,
  motorStageFromStatus,
  openRunRecord,
  reconcileOverview,
  removeLocalCanvas,
  renameCanvas,
  resolveExperiment,
  saveWorkspace,
  selectCanvas,
  setCanvasCamera,
  setCanvasDraft,
  setCanvasOpenNode,
  setCanvasRound,
  shortLabels,
  stageIndex,
  statusLabel,
  computeNodeContent,
  computeNodeStates,
  computeWireLiveState,
} from '../src/canvasState.js';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function emptyOverview(namespace = 'ns-alpha'): Overview {
  return {
    namespace,
    sources: [],
    targets: [],
    benchmarks: [],
    experiments: [],
    session: {},
  };
}

function populatedOverview(namespace = 'ns-alpha'): Overview {
  return {
    namespace,
    sources: [{ source_id: 'src-1', name: 'Claude Code', driver: 'claude-code' }],
    targets: [{ source_id: 'src-1', target_id: 'tgt-1', scope: 'skill/triage', version: '1.2' }],
    benchmarks: [{ benchmark_id: 'bm-1', name: '客服分流集', diagnostic: 8, holdout: 4 }],
    experiments: [
      {
        exp_id: 'exp-101',
        source_id: 'src-1',
        current_round: 2,
        name: '分流自动进化',
        status: 'diagnosing',
        run_id: 'run-9',
      },
    ],
    session: {},
  };
}

describe('canvasState reconciliation & 0-source onboarding', () => {
  it('bootstraps one empty canvas when overview has 0 sources and 0 experiments', () => {
    const overview = emptyOverview();
    const ws = reconcileOverview(null, overview);

    expect(ws.namespace).toBe('ns-alpha');
    expect(ws.items).toHaveLength(1);
    const canvas = ws.items[0]!;
    const states = computeNodeStates(canvas, overview);
    expect(states.agent).toBe('current');
    expect(states.adapter).toBe('locked');
    expect(states.delivery).toBe('locked');

    const agentContent = computeNodeContent(canvas, overview, 'agent');
    expect(agentContent.action).toBe('选择 Harness');
    expect(stageIndex(canvas, overview)).toBe(0);
    expect(statusLabel(canvas, overview).text).toBe('待接入来源');
  });

  it('restores only the bound experiment’s target and bank before visiting the engine', () => {
    const ov = populatedOverview();
    const exp = { ...ov.experiments[0]!, benchmark_id: 'bm-1', target_id: 'skill:review', scope: 'default' };
    ov.experiments = [exp];
    ov.benchmarks.unshift({benchmark_id:'other', name:'Other bank'});
    const ws = reconcileOverview(null, ov);
    const bound = ws.items[0]!;
    expect(bound.draft.benchmark?.benchmark_id).toBe('bm-1');
    expect(computeNodeContent(bound, ov, 'skill', exp).detail).toContain('review');
    expect(computeNodeStates(bound, ov, exp)).toMatchObject({skill:'complete',bench:'complete'});
    const fresh = addCanvas(ws).items[0]!;
    expect(fresh.draft).toEqual({});
    expect(computeNodeStates(fresh, ov)).toMatchObject({ bench: 'locked', engine: 'locked' });
  });

  it.each([
    ['gate_rejected', '未通过'], ['compared', '已对照'],
    ['diagnosis_only', '仅诊断'], ['rolled_back', '已回滚'],
  ])('shows the final result for %s on the canvas', (status, label) => {
    const ov = populatedOverview();
    const exp = { ...ov.experiments[0]!, status };
    const canvas = reconcileOverview(null, { ...ov, experiments: [exp] }).items[0]!;
    expect(statusLabel(canvas, ov, exp).text).toBe(label);
    expect(computeNodeStates(canvas, ov, exp)).toMatchObject({ engine: 'complete', delivery: 'current' });
    expect(stageIndex(canvas, ov, exp)).toBe(3);
  });

  it.each(['ready', 'created', 'pending', 'draft'])('keeps %s rounds in planning without hiding prior reports', (status) => {
    const ov = populatedOverview();
    const exp = { ...ov.experiments[0]!, status, run_id: undefined };
    const canvas = reconcileOverview(null, { ...ov, experiments: [exp] }).items[0]!;
    expect(statusLabel(canvas, ov, exp).text).toBe('待启动');
    expect(computeNodeStates(canvas, ov, exp)).toMatchObject({ engine: 'current', delivery: 'locked' });
    expect(stageIndex(canvas, ov, exp)).toBe(2);
    expect(computeNodeContent(canvas, ov, 'delivery', exp).detail).toBe('等待第 2 轮验证');
    const previous = { ...canvas, round: 1 };
    expect(statusLabel(previous, ov, exp).text).toBe('历史记录');
    expect(computeNodeStates(previous, ov, exp).delivery).toBe('available');
    expect(stageIndex(previous, ov, exp)).toBe(3);
  });

  it('shows a voluntarily ended round as stopped rather than a failed execution', () => {
    const ov = populatedOverview();
    const exp = { ...ov.experiments[0]!, status: 'cancelled' };
    const canvas = reconcileOverview(null, ov).items[0]!;
    expect(statusLabel(canvas, ov, exp).text).toBe('已结束');
    expect(computeNodeStates(canvas, ov, exp)).toMatchObject({ engine: 'complete', delivery: 'available' });
    expect(computeNodeContent(canvas, ov, 'delivery', exp).detail).toBe('验证已提前结束');
  });

  it.each([['ready', 'engine'], ['running', 'engine'], ['paused', 'engine'],
    ['rolled_back', 'delivery'], ['awaiting_deploy', 'delivery'], ['cancelled', 'delivery']])(
    'opens the latest %s run from history even if a previous round was selected', (status, page) => {
      const ov = populatedOverview();
      const exp = { ...ov.experiments[0]!, status, target_id: 'skill:orders#query_rules', name: 'orders' };
      const ws = reconcileOverview(null, { ...ov, experiments: [exp] });
      const item = ws.items[0]!;
      const old = { ...ws, items: [{ ...item, archived: true, round: 1 }] };
      const opened = openRunRecord(old, exp, ov);
      expect(opened.currentId).toBe(item.id);
      expect(opened.items).toHaveLength(1);
      expect(opened.items[0]).toMatchObject({ round: 2, archived: false, name: 'orders / query rules', openNode: page });
      expect(old.items[0]?.round).toBe(1);
    },
  );

  it('syncs server experiments without overwriting local drafts, cameras, or openNode', () => {
    const ov1 = populatedOverview();
    let ws = reconcileOverview(null, ov1);
    const expCanvasId = ws.currentId!;

    ws = setCanvasCamera(ws, expCanvasId, { x: 0.12, y: -0.05, zoom: 1.4 });
    ws = setCanvasOpenNode(ws, expCanvasId, 'engine');
    ws = setCanvasRound(ws, expCanvasId, 1);

    const ov2: Overview = {
      ...ov1,
      experiments: [
        ...ov1.experiments,
        {
          exp_id: 'exp-202',
          source_id: 'src-1',
          current_round: 3,
          name: '新实验',
          status: 'applied',
        },
      ],
    };

    ws = reconcileOverview(ws, ov2);
    expect(ws.items).toHaveLength(2);
    const first = ws.items.find((c) => c.id === expCanvasId)!;
    expect(first.camera).toEqual({ x: 0.12, y: -0.05, zoom: 1.4 });
    expect(first.openNode).toBe('engine');
    expect(first.round).toBe(1);

    const second = ws.items.find((c) => c.expId === 'exp-202')!;
    expect(second.round).toBe(3);
  });
});

describe('namespace & per-canvas isolation', () => {
  it('isolates drafts, cameras, rounds, and openNode across canvases', () => {
    const ov = populatedOverview();
    let ws = reconcileOverview(null, ov);
    const id1 = ws.currentId!;

    ws = addCanvas(ws);
    const id2 = ws.currentId!;
    expect(id2).not.toBe(id1);

    ws = setCanvasDraft(ws, id2, {
      source: ov.sources[0],
      target: ov.targets[0],
      algorithm: 'SkillOpt',
    });
    ws = setCanvasCamera(ws, id2, { x: -0.1, y: 0.2, zoom: 1.8 });
    ws = setCanvasOpenNode(ws, id2, 'bench');

    ws = selectCanvas(ws, id1);
    const c1 = ws.items.find((c) => c.id === id1)!;
    const c2 = ws.items.find((c) => c.id === id2)!;

    expect(c1.openNode).toBeNull();
    expect(c1.camera).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(c2.openNode).toBe('bench');
    expect(c2.draft.algorithm).toBe('SkillOpt');
    expect(c2.camera.zoom).toBe(1.8);
  });

  it('duplicating a canvas copies config draft without evidence, expId, or round', () => {
    const ov = populatedOverview();
    let ws = reconcileOverview(null, ov);
    const boundId = ws.currentId!;
    ws = setCanvasDraft(ws, boundId, {
      source: ov.sources[0],
      target: ov.targets[0],
      benchmark: ov.benchmarks[0],
      algorithm: 'SkillOpt',
      evidence: ['sess-secret-1', 'sess-secret-2'],
      imported: [{source_id:'src-1',session_id:'private',statement:'private',rubric:'rule'}],
    });
    const sourceItem = ws.items.find((c) => c.id === boundId)!;

    ws = addCanvas(ws, sourceItem);
    const copy = ws.items.find((c) => c.id === ws.currentId)!;
    expect(copy.id).not.toBe(boundId);
    expect(copy.expId).toBeUndefined();
    expect(copy.round).toBe(1);
    expect(copy.draft.target?.target_id).toBe('tgt-1');
    expect(copy.draft.algorithm).toBe('SkillOpt');
    expect(copy.draft.evidence).toBeUndefined();
    expect(copy.draft.imported).toEqual(sourceItem.draft.imported);
    expect(copy.draft.imported?.[0]).not.toBe(sourceItem.draft.imported?.[0]);
    expect(copy.draft.benchmark).toEqual(ov.benchmarks[0]);
    expect(computeNodeStates(copy,ov).bench).toBe('locked');
  });

  it('isolates persisted workspace references by namespace without persisting evidence', () => {
    const storage = makeMemoryStorage();
    const prevGlobal = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: Storage }).localStorage = storage;

    try {
      const ovA = populatedOverview('ns-A');
      let wsA = reconcileOverview(null, ovA);
      wsA = renameCanvas(wsA, wsA.currentId!, 'A画布');
      wsA = setCanvasCamera(wsA, wsA.currentId!, { x: 0.25, y: -0.1, zoom: 1.5 });
      wsA = setCanvasDraft(wsA, wsA.currentId!, {
        source: ovA.sources[0],
        target: ovA.targets[0],
        evidence: ['sess-1'],
      });
      const wsB = reconcileOverview(null, emptyOverview('ns-B'));

      saveWorkspace(wsA);
      saveWorkspace(wsB);

      const rawA = storage.getItem('uep-workbench-ws-v1:ns-A') ?? '';
      expect(rawA).not.toContain('sess-1');
      expect(rawA).not.toContain('draft');

      const loadedA = loadWorkspace('ns-A');
      const loadedB = loadWorkspace('ns-B');
      expect(loadedA?.items[0]?.name).toBe('A画布');
      expect(loadedA?.items[0]?.expId).toBe('exp-101');
      expect(loadedA?.items[0]?.camera).toEqual({ x: 0.25, y: -0.1, zoom: 1.5 });
      expect(loadedA?.items[0]?.draft).toMatchObject({ source: { source_id: 'src-1' }, target: ovA.targets[0] });
      expect(loadedA?.items[0]?.draft.evidence).toBeUndefined();
      expect(loadedB?.items[0]?.name).toBe('未命名实验');
      expect(loadedA?.namespace).toBe('ns-A');
      expect(loadedB?.namespace).toBe('ns-B');
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevGlobal;
    }
  });

  it('distinguishes saved sections when binding and reopening without resetting a custom title', () => {
    const ov = emptyOverview();
    const exp: Experiment = {
      exp_id: 'exp-rules', source_id: 'src-1', current_round: 1,
      name: 'review', status: 'completed', target_id: 'skill:review#query_rules',
    };
    const ws = reconcileOverview(null, ov);
    expect(bindCanvasExperiment(ws, ws.currentId!, exp).items[0]?.name).toBe('review / query rules');
    const named = renameCanvas(ws, ws.currentId!, '自定义标题');
    expect(bindCanvasExperiment(named, named.currentId!, exp).items[0]?.name).toBe('自定义标题');
    expect(reconcileOverview(null, { ...ov, experiments: [exp] }).items[0]?.name).toBe('review / query rules');
  });

  it('keeps a removed experiment out of refreshes until it is reopened from history', () => {
    vi.stubGlobal('localStorage', makeMemoryStorage());
    try {
      const overview = populatedOverview();
      const exp = overview.experiments[0]!;
      const initial = reconcileOverview(null, overview);
      const removed = removeLocalCanvas(initial, initial.currentId!);
      const refreshed = reconcileOverview(removed, overview);
      expect(refreshed.items).toHaveLength(1);
      expect(refreshed.items[0]?.expId).toBeUndefined();
      expect(refreshed.boundExperiments[exp.exp_id]).toEqual(exp);
      saveWorkspace(refreshed);
      const reloaded = reconcileOverview(loadWorkspace(overview.namespace), overview);
      expect(reloaded.items.some(item => item.expId === exp.exp_id)).toBe(false);
      const next = { ...exp, exp_id: 'other' };
      const withNew = reconcileOverview(reloaded, { ...overview, experiments: [exp, next] });
      expect(withNew.items.map(item => item.expId).filter(Boolean)).toEqual(['other']);
      expect(reconcileOverview(reloaded, populatedOverview('another')).items[0]?.expId).toBe(exp.exp_id);
      const restored = openRunRecord(reloaded, exp, overview);
      expect(restored.removedExpIds).not.toContain(exp.exp_id);
      saveWorkspace(restored);
      const reopened = reconcileOverview(loadWorkspace(overview.namespace), overview);
      expect(reopened.items.filter(item => item.expId === exp.exp_id)).toHaveLength(1);
      expect(reopened.items.find(item => item.id === reopened.currentId)?.expId).toBe(exp.exp_id);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('allows binding an experiment and removing local canvases safely', () => {
    const ov = populatedOverview();
    let ws = reconcileOverview(null, ov);
    ws = addCanvas(ws);
    const newId = ws.currentId!;

    const exp: Experiment = {
      exp_id: 'exp-new',
      source_id: 'src-1',
      current_round: 1,
      name: '绑定实验',
      status: 'running',
    };
    ws = bindCanvasExperiment(ws, newId, exp);
    const bound = ws.items.find((c) => c.id === newId)!;
    expect(bound.expId).toBe('exp-new');
    expect(bound.round).toBe(1);

    ws = removeLocalCanvas(ws, newId);
    expect(ws.items.some((c) => c.id === newId)).toBe(false);
    expect(ws.items.length).toBeGreaterThanOrEqual(1);
  });
});

describe('node states, motor stage, wires, camera math, and spring physics', () => {
  it('computes all 7 node states, live wires, and running motor stages', () => {
    const ov = populatedOverview();
    const ws = reconcileOverview(null, ov);
    const canvas = ws.items[0]!;
    const exp = resolveExperiment(ws, ov, canvas)!;

    const states = computeNodeStates(canvas, ov, exp);
    for (const id of NODE_ORDER) {
      expect(states[id]).toBeDefined();
    }
    expect(states.engine).toBe('current');
    expect(motorStageFromStatus(exp.status)).toBe(1);
    expect(motorStageFromStatus('evaluating')).toBe(0);
    expect(motorStageFromStatus('generating')).toBe(2);
    expect(motorStageFromStatus('verifying')).toBe(3);
    expect(stageIndex(canvas, ov, exp)).toBe(2);
    expect(completionRatio(canvas, ov, exp)).toBeGreaterThan(0.5);

    const live = computeWireLiveState(canvas, states, exp);
    expect(live.working).toBe(true);

    const wideHeights = computeNodeHeights(states, false, false);
    const tallHeights = computeNodeHeights(states, true, false);
    expect(Object.keys(wideLayout)).toHaveLength(7);
    expect(Object.keys(tallLayout)).toHaveLength(7);

    const wideWires = computeWires(live, false, wideHeights, false);
    const tallWires = computeWires(live, true, tallHeights, false);
    expect(wideWires.length).toBeGreaterThanOrEqual(9);
    expect(tallWires.length).toBeGreaterThanOrEqual(9);
    for (const wire of [...wideWires, ...tallWires]) {
      expect(wire.d.startsWith('M')).toBe(true);
      expect(Number.isFinite(wire.angle)).toBe(true);
    }
  });

  it('computes shortLabels uniquely and clamps camera movement safely', () => {
    const ov = populatedOverview();
    let ws = reconcileOverview(null, ov);
    ws = addCanvas(ws);
    ws = addCanvas(ws);
    const labels = shortLabels(ws.items);
    const vals = Array.from(labels.values());
    expect(new Set(vals).size).toBe(vals.length);

    const fit = computeCameraFit(1280, 720);
    expect(fit.portrait).toBe(false);
    expect(fit.fit).toBeGreaterThan(0);

    const clamped = clampCameraMove(10, -10, 4, fit.fit, fit.boardW, fit.boardH, 1280, 720);
    expect(clamped.zoom).toBe(2.5);
    expect(Math.abs(clamped.x)).toBeLessThan(10);
    expect(Math.abs(clamped.y)).toBeLessThan(10);
  });

  it('steps Spring cleanly toward target and supports snap', () => {
    const s = new Spring(0, { stiffness: 320, damping: 24, precision: 0.001 });
    s.set(100);
    let moving = true;
    for (let i = 0; i < 200 && moving; i++) {
      moving = s.step(1 / 60);
    }
    expect(Math.abs(s.value - 100)).toBeLessThan(0.05);

    s.snap(42);
    expect(s.value).toBe(42);
    expect(s.target).toBe(42);
    expect(s.velocity).toBe(0);
  });
});
