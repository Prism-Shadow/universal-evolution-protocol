import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Api, Draft, Experiment, Overview, Source } from '../src/contract';
import { computeNodeContent, createCanvas, isRecoverableLocalOffline } from '../src/canvasState';
import { PanelHost } from '../src/canvasPanel';
import { DiscoveryContext } from '../src/discovery';
import {
  buildGuideView,
  buildTourProgress,
  GUIDE_TOUR_STEPS,
  dismissGuide,
  guideDismissed,
  GUIDE_STEPS,
  nextGuideAction,
  shouldAutoShowGuide,
} from '../src/guide';
import { computeTourPopoverLayout, expandSpotlightRect, spotlightPath } from '../src/tourGeometry';
import GuideTour from '../src/GuideTour';
import Panel from '../src/Panel';
import { CompactRail, Overlay, Side } from '../src/sidebar';

const noop = () => {};

function overviewOf(sources: Source[] = []): Overview {
  return { namespace: 'local', session: {}, sources, targets: [], benchmarks: [], experiments: [] };
}

const emptyWorkspace = { items: [], currentId: null, boundExperiments: {}, namespace: 'local' };

function renderTour(props: Partial<Parameters<typeof GuideTour>[0]> = {}) {
  return renderToStaticMarkup(
    <GuideTour
      stepIndex={0}
      draft={{}}
      overview={overviewOf()}
      onManual={noop}
      onStepChange={noop}
      onClose={noop}
      onFinishAction={noop}
      {...props}
    />,
  );
}

function overlay(props: Partial<Parameters<typeof Overlay>[0]> = {}) {
  return renderToStaticMarkup(
    <Overlay
      modal="docs"
      onShowTour={noop}
      workspace={emptyWorkspace}
      overview={overviewOf()}
      theme="auto"
      quiet
      deleteTargetId={null}
      onClose={noop}
      onSelectCanvas={noop}
      onUnarchiveCanvas={noop}
      onRequestDelete={noop}
      onDeleteCanvas={noop}
      onOpenExperiment={noop}
      onOpenNode={noop}
      onChangeTheme={noop}
      onChangeQuiet={noop}
      {...props}
    />,
  );
}

it('explains the system motion override and how to reopen removed experiments', () => {
  const settings = overlay({ modal: 'settings', systemQuiet: true });
  expect(settings).toContain('系统已开启减弱动态效果');
  expect(settings).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
  expect(overlay({ modal: 'settings', quiet: false })).not.toContain('disabled=""');
  expect(overlay({ modal: 'docs' })).toContain('移除画布不会删除实验，可从「运行记录」重新打开');
});

it('points to the pending review after skipping it instead of claiming no local sources exist', () => {
  const overview: Overview = { ...overviewOf(), local_discovery: {
    revision: 'demo', sources: [{ source_id: 'codex', driver: 'codex', name: 'Codex CLI', scope: 'global' }],
  } };
  for (const html of [renderTour({ overview }), overlay({ overview })]) {
    expect(html).toContain('本机有 1 个来源待连接');
    expect(html).toContain('查看本机来源');
    expect(html).not.toContain('未发现本机来源');
    expect(html).not.toContain('penguin rsi up');
  }
  expect(renderTour({ overview, stepIndex: 1 })).toContain('点击「检查连接」');
});

it('explains UEP as a Target workbench, maps 4 stages to 7 canvas nodes, and shows cold-start CLI when no sources exist', () => {
  const html = overlay({ onStartGuide: noop });
  expect(html).toContain('UEP 是面向 Agent 的改进工作台');
  expect(html).toContain('优化对象是 Target，不限于 Skill');
  for (const kind of ['Skill', 'Prompt', 'Loop', '上下文记忆', '工具策略']) {
    expect(html).toContain(kind);
  }
  expect(GUIDE_STEPS.map((step) => step.title)).toEqual([
    '连接环境',
    '准备实验',
    '自进化与验证',
    '应用结果',
  ]);
  for (const node of [
    '连接 Agent',
    '检查连接器',
    '优化目标',
    '历史会话',
    '测试题库',
    '自进化引擎',
    '应用结果',
  ]) {
    expect(html).toContain(node);
  }
  for (const harness of ['Codex', 'Claude Code', 'OpenCode', 'Penguin']) {
    expect(html).toContain(harness);
  }
  expect(html).toContain('只保存已授权来源');
  expect(html).toContain('penguin rsi up');
  expect(html).toContain('uep-rsi open --cwd .');
  expect(html).toContain('选择并保存历史会话快照');
  expect(html).toContain('导入 Benchmark');
  expect(html).toContain('核对计划与预算');
  expect(html).toContain('隔离环境');
  expect(html).toContain('不会自动改动原文件');
  expect(html).toContain('退步');
  expect(html).toContain('写回后可回滚');
  expect(html).toContain('发给Penguin帮忙');
  expect(html).toContain('class="guide-page"');
  expect(html).toContain('返回工作台');
  expect(html).toContain('在画布上查看准备实验');
  expect(html).not.toContain('启动扫描全局 Skills');
  expect(html).toContain('开始第一步');
  expect(html).toContain('侧栏「新手引导」可以随时重看演示');
});

it('renders a 7-step spotlight tour targeting live canvas nodes with concise step-by-step navigation', () => {
  expect(GUIDE_TOUR_STEPS.map((s) => s.id)).toEqual([
    'agent', 'adapter',
    'skill',
    'sessions',
    'bench',
    'engine',
    'delivery',
  ]);
  for (const [stepIndex, step] of GUIDE_TOUR_STEPS.entries()) {
    const html = renderTour({ stepIndex });
    expect(html).toContain(`data-tour-step="${step.id}"`);
    expect(html).toContain(step.title);
    expect(html).toContain('用户手册');
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(step.body.length).toBeLessThanOrEqual(60);
  }

  const first = renderTour({ stepIndex: 0, overview: overviewOf() });
  expect(first).toContain('class="tour-layer"');
  expect(first).toContain('fill-rule="evenodd"');
  expect(first).toContain('1 / 7');
  expect(first).toContain('选择 Harness');
  expect(first).toContain('penguin rsi up');
  expect(first).toContain('uep-rsi open --cwd .');
  expect(first).toContain('>跳过<');
  expect(first).toContain('>下一步<');
  expect(first).not.toContain('>上一步<');

  const codex: Source = { source_id: 's', name: 'Codex', driver: 'codex', global_skills: true };
  const firstWithSource = renderTour({ stepIndex: 0, overview: overviewOf([codex]) });
  expect(firstWithSource).not.toContain('penguin rsi up');
  expect(firstWithSource).not.toContain('启动扫描');

  const mid = renderTour({ stepIndex: 3, overview: overviewOf([codex]) });
  expect(mid).toContain('4 / 7');
  expect(mid).toContain('选择历史会话');
  expect(mid).toContain('按需扫描');
  expect(mid).toContain('>上一步<');
  expect(mid).toContain('>下一步<');

  const last = renderTour({ stepIndex: 6, overview: overviewOf([codex]) });
  expect(last).toContain('7 / 7');
  expect(last).toContain('核对门禁、差异和备份');
  expect(last).toContain('独立测试集得分、退步题和文件差异');
  expect(last).toContain('选择 Harness');
  expect(last).toContain('用户手册');
  expect(last).toContain('>上一步<');
  expect(last).toContain('>开始第一步<');
  expect(last).toContain('>仅关闭<');
  expect(last).not.toContain('>下一步<');

  expect(overlay({ modal: 'guide' })).toBe('');
});

it('computes spotlight cutout paths and keeps popover cards inside the viewport without overlapping', () => {
  const vp = { width: 1280, height: 800 };
  const padded = expandSpotlightRect({ left: 100, top: 300, width: 210, height: 150 }, vp, 8);
  expect(padded).toEqual({ left: 92, top: 292, width: 226, height: 166 });

  const clamped = expandSpotlightRect({ left: 2, top: 2, width: 100, height: 80 }, vp, 8);
  expect(clamped.left).toBe(4);
  expect(clamped.top).toBe(4);

  const emptyPath = spotlightPath(vp, null);
  expect(emptyPath).toBe('M 0 0 H 1280 V 800 H 0 Z');
  const holePath = spotlightPath(vp, padded, 16);
  expect(holePath).toContain('M 0 0 H 1280 V 800 H 0 Z');
  expect(holePath).toContain('A 16 16');

  const topPlaced = computeTourPopoverLayout(padded, { width: 320, height: 190 }, vp, 'top');
  expect(topPlaced.placement).toBe('top');
  expect(topPlaced.top + 190).toBeLessThanOrEqual(padded.top);
  expect(topPlaced.left).toBeGreaterThanOrEqual(12);

  // Near top edge: preferred 'top' has no room, should flip to 'bottom'.
  const nearTop = { left: 500, top: 24, width: 200, height: 100 };
  const flipped = computeTourPopoverLayout(nearTop, { width: 320, height: 190 }, vp, 'top');
  expect(flipped.placement).toBe('bottom');
  expect(flipped.top).toBeGreaterThanOrEqual(nearTop.top + nearTop.height);

  // Far right edge: horizontal left must stay clamped within viewport.
  const farRight = { left: 1100, top: 320, width: 160, height: 140 };
  const clampedRight = computeTourPopoverLayout(farRight, { width: 320, height: 190 }, vp, 'top');
  expect(clampedRight.left + 320).toBeLessThanOrEqual(vp.width - 12);
  expect(clampedRight.arrowOffset).toBeGreaterThanOrEqual(24);
  expect(clampedRight.arrowOffset).toBeLessThanOrEqual(320 - 24);

  // Fallback when target element has not measured yet.
  const centered = computeTourPopoverLayout(null, { width: 320, height: 190 }, vp, 'top');
  expect(centered.placement).toBe('center');
  expect(centered.left).toBe(480);
  expect(centered.top).toBe(305);
});

it('uses the taller free side in short windows and scrolls instead of covering the node', () => {
  const viewport = { width: 320, height: 420 };
  const card = { width: 296, height: 270 };
  for (const top of [70, 175, 280]) {
    const target = { left: 110, top, width: 100, height: 70 };
    const layout = computeTourPopoverLayout(target, card, viewport, 'left');
    const bottom = layout.top + Math.min(layout.maxHeight, card.height);
    expect(layout.left).toBe(12);
    expect(layout.top).toBeGreaterThanOrEqual(12);
    expect(bottom).toBeLessThanOrEqual(viewport.height - 12);
    expect(bottom <= target.top - 16 || layout.top >= target.top + target.height + 16).toBe(true);
  }
});

it('offers the guide again from the sidebar, compact rail and current-flow docs', () => {
  const canvas = createCanvas('未命名实验');
  const workspace = { items: [canvas], currentId: canvas.id, boundExperiments: {}, namespace: 'local' };
  const side = renderToStaticMarkup(
    <Side
      workspace={workspace}
      activeId={canvas.id}
      overview={overviewOf()}
      onSelect={noop}
      onCreate={noop}
      onDuplicate={noop}
      onRename={noop}
      onTogglePin={noop}
      onToggleArchive={noop}
      onRequestDelete={noop}
      onCollapse={noop}
      onOpenModal={noop}
    />,
  );
  expect(side).toContain('新手引导');
  expect(side).toContain('用户手册');
  const rail = renderToStaticMarkup(
    <CompactRail
      workspace={workspace}
      activeId={canvas.id}
      overview={overviewOf()}
      onSelect={noop}
      onCreate={noop}
      onExpand={noop}
      onOpenModal={noop}
    />,
  );
  expect(rail).toContain('aria-label="新手引导"');
  expect(rail).toContain('aria-label="用户手册"');
  const docs = overlay({ modal: 'docs' });
  expect(docs).toContain('只保存已授权来源');
  expect(docs).toContain('OpenCode');
  expect(docs).toContain('Target');
  expect(docs).toContain('选择并保存历史会话快照');
  expect(docs).toContain('发给Penguin帮忙');
  expect(docs).toContain('写回后可回滚');
  expect(docs).not.toContain('勾选至少两条任务不同的会话');
});

it('keeps the local connection action inside Penguin dialogs after dismissing the desktop notice', () => {
  const session = { host:'penguin', configured: false, connected: false, source: null };
  expect(isRecoverableLocalOffline('penguin', session)).toBe(true);
  expect(isRecoverableLocalOffline('penguin', {})).toBe(false);
  expect(isRecoverableLocalOffline('penguin', { ...session, connected: true })).toBe(false);
  expect(isRecoverableLocalOffline('penguin', { ...session, source: 'env' })).toBe(false);
  expect(isRecoverableLocalOffline('browser', session)).toBe(false);
  const overview = { ...overviewOf(), session };
  expect(computeNodeContent(createCanvas(), overview, 'agent').detail).toBe('请先连接本机服务');
  expect(computeNodeContent(createCanvas(), overviewOf(), 'agent').detail).not.toBe('请先连接本机服务');
  const localConnection = <button onClick={noop}>连接本机工作台</button>;
  const first = renderTour({ overview, localConnection });
  expect(first).toContain('连接本机工作台');
  expect(first).not.toContain('penguin rsi up');
  expect(renderTour({ overview, localConnection, stepIndex: 1 })).not.toContain('连接本机工作台');
  const guide = overlay({ overview, localConnection });
  expect(guide).toContain('连接本机工作台');
  expect(guide).not.toContain('penguin rsi up');
  expect(overlay({ modal: 'connections', overview, localConnection })).toContain('连接本机工作台');
  const html = renderToStaticMarkup(
    <DiscoveryContext.Provider value={{ canvasId: 'c', frame: null, run: vi.fn(), reveal: noop, cancel: noop }}>
      <PanelHost Panel={Panel} canvasName="未命名实验" canvasId="c" node="agent" host="penguin"
        api={vi.fn()} overview={overview} localConnection={localConnection} draft={{}} setDraft={noop}
        bind={noop} round={1} setRound={noop} open={noop} refresh={noop} />
    </DiscoveryContext.Provider>,
  );
  expect(html).toContain('连接本机工作台');
  expect(html).not.toContain('尚未接入全局来源');
  expect(html).not.toContain('选择项目目录');
});

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('shows on a fresh first entry only, then remembers the dismissal', () => {
  vi.stubGlobal('localStorage', fakeStorage());
  expect(guideDismissed()).toBe(false);
  const fresh = {
    dismissed: guideDismissed(),
    draft: {},
    openNode: null,
    hasExperiment: false,
  };
  expect(shouldAutoShowGuide(fresh)).toBe(true);
  expect(shouldAutoShowGuide({ ...fresh, openNode: 'agent' })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, hasExperiment: true })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { algorithm: 'skillopt' } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { runs: '2' } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { source: { source_id: 's', name: 'Codex', driver: 'codex' } } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { target: { source_id: 's', scope: 'default', target_id: 'skill:S' } } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { imported: [{ source_id: 's', session_id: 'one', statement: 'x', rubric: 'y' }] } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { benchmark: { benchmark_id: 'b', name: 'B' } } })).toBe(false);
  dismissGuide();
  expect(guideDismissed()).toBe(true);
  expect(shouldAutoShowGuide({ ...fresh, dismissed: guideDismissed() })).toBe(false);
});

it('keeps the tour usable when the host denies access to local storage', () => {
  vi.stubGlobal('localStorage', {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  });
  expect(guideDismissed()).toBe(false);
  expect(() => dismissGuide()).not.toThrow();
});

it('resumes at connection if a previously selected source is offline', () => {
  const source = { source_id: 's', name: 'Codex', driver: 'codex' };
  const remote = { ...overviewOf([source]), session: { connected: false } };
  const draft = { source, target: { source_id: 's', scope: 'default', target_id: 'skill:S' } };
  const tour = buildTourProgress(draft, remote);
  expect(tour.resumeIndex).toBe(0);
  expect(tour.statuses.agent).toBe('current');
  expect(tour.primaryAction).toEqual({ type: 'open', node: 'agent' });
  expect(tour.steps[0]?.title).toBe('重新连接 Agent');
});

it('starts at the first missing step and tracks 4-stage progress when reopened mid-flow', () => {
  const codex: Source = { source_id: 's', name: 'Codex', driver: 'codex', global_skills: true };
  const noGlobal = overviewOf([{ ...codex, global_skills: false }]);
  const withGlobal = overviewOf([codex]);
  const draft = (patch: Partial<Draft>): Draft => ({ ...patch });
  const connector = {sourceId:'s',driver:'codex'};
  const target = { source_id: 's', scope: 'default', target_id: 'skill:S', version: 'digest:1', backup_ref:'ref' };
  const imported = [{ source_id: 's', session_id: 'one', stored_revision:1, statement: 'x', rubric: 'y' }];
  const bench = { benchmark_id: 'b', name: 'B' };
  const running: Experiment = { exp_id: 'e', source_id: 's', current_round: 1, name: 'E', status: 'running' };
  const finished: Experiment = { ...running, status: 'awaiting_deploy' };

  expect(nextGuideAction(draft({}), noGlobal)).toEqual({ type: 'open', node: 'agent' });
  expect(nextGuideAction({}, withGlobal)).toEqual({type:'open',node:'agent'});
  expect(nextGuideAction({source:codex}, withGlobal)).toEqual({type:'open',node:'adapter'});
  expect(nextGuideAction({source:codex,connector}, withGlobal)).toEqual({type:'open',node:'skill'});
  expect(nextGuideAction({source:codex,connector,target}, withGlobal)).toEqual({type:'open',node:'sessions'});
  expect(nextGuideAction({source:codex,connector,target,history:'skipped'}, withGlobal)).toEqual({type:'open',node:'sessions'});
  expect(nextGuideAction({source:codex,connector,target,history:'confirmed',imported,benchmark:bench},withGlobal)).toEqual({type:'open',node:'engine'});
  expect(nextGuideAction(draft({ source: codex, target, imported, benchmark: bench }), withGlobal, running))
    .toEqual({ type: 'open', node: 'engine' });
  expect(nextGuideAction(draft({ source: codex, target, imported, benchmark: bench }), withGlobal, finished))
    .toEqual({ type: 'open', node: 'delivery' });

  const midView = buildGuideView(draft({ source: codex, connector, target }), withGlobal);
  const applied: Experiment = { ...running, status: 'applied' };
  const midProgress = buildTourProgress(draft({ source: codex, connector, target }), withGlobal);
  expect(midProgress.completedCount).toBe(3);
  expect(midProgress.resumeIndex).toBe(3);
  expect(buildTourProgress({ source: codex, connector, target, history:'confirmed', imported }, withGlobal).resumeIndex).toBe(4);
  expect(buildTourProgress({ source: codex, connector, target, history:'confirmed', imported, benchmark: bench }, withGlobal).resumeIndex).toBe(5);
  expect(midProgress.statuses).toEqual({
    agent:'done', adapter:'done',
    skill: 'done',
    sessions: 'current',
    bench: 'upcoming',
    engine: 'upcoming',
    delivery: 'upcoming',
  });
  expect(midProgress.primaryLabel).toBe('继续当前步骤');
  expect(midProgress.primaryHint).toBe('选择历史会话');

  const doneProgress = buildTourProgress(draft({ source: codex, target, imported, benchmark: bench }), withGlobal, applied);
  expect(doneProgress.complete).toBe(true);
  expect(doneProgress.primaryLabel).toBe('完成');

  const doneHtml = renderTour({
    stepIndex: 6,
    draft: draft({ source: codex, target, imported, benchmark: bench }),
    overview: withGlobal,
    experiment: applied,
  });
  expect(doneHtml).toContain('>完成<');
  expect(doneHtml).not.toContain('>仅关闭<');

  expect(midView.completedCount).toBe(1);
  expect(midView.stages.map((s) => s.status)).toEqual(['done', 'current', 'upcoming', 'upcoming']);
  expect(midView.primaryLabel).toBe('继续 · 选择历史会话');
});

it.each([
  ['ready', 'engine', '查看计划', '待启动', 'current'],
  ['running', 'engine', '查看进度', '运行中', 'current'],
  ['paused', 'engine', '查看与恢复', '已暂停', 'current'],
  ['cancelled', 'delivery', '查看验证记录', '已结束', 'ended'],
  ['canceled', 'delivery', '查看验证记录', '已结束', 'ended'],
  ['failed', 'delivery', '查看结果', '执行异常', 'ended'],
  ['completed', 'delivery', '查看结果', '已完成', 'done'],
  ['awaiting_deploy', 'delivery', '审阅并应用', '已通过', 'done'],
  ['deployed', 'delivery', '查看报告', '已应用', 'done'],
  ['rolled_back', 'delivery', '查看报告', '已回滚', 'done'],
])('uses the bound %s round even after draft imports are forgotten', (status, node, label, summary, stage) => {
  const overview = overviewOf([{ source_id: 's', name: 'Codex', driver: 'codex', global_skills: true }]);
  const exp = { exp_id: 'e', source_id: 's', target_id: 'skill:S', benchmark_id: 'b', current_round: 3, name: 'E', status };
  const view = buildGuideView({}, overview, exp);
  const tour = buildTourProgress({}, overview, exp);
  expect(tour.primaryAction).toEqual(view.primaryAction);
  expect(tour.primaryHint).toBe(view.primaryLabel);
  expect(tour.statuses.engine).toBe(stage);
  expect(tour.steps[5]?.title).toBe(view.stages[2]?.actionLabel);
  expect(tour.steps[5]?.body).toContain(view.stages[2]!.summary);
  expect(tour.steps[6]?.body).toContain(view.stages[3]!.summary);
  expect(tour.steps.map(step => step.body).join(' ')).not.toContain('启动扫描');
  expect(tour.statuses.bench).toBe('done');
  expect(tour.resumeIndex).toBe(tour.complete ? 0 : node === 'engine' ? 5 : 6);
  expect(view.primaryAction).toEqual({ type: 'open', node });
  expect(view.primaryLabel).toBe(`第 3 轮 · ${label}`);
  expect(view.stages[2]?.status).toBe(stage);
  expect(view.stages.map(s => s.summary).join(' ')).toContain(summary);
  expect(view.stages.map(s => s.actionLabel).join(' ')).not.toMatch(/启动|扫描/);
  expect(view.stages.map(s => s.action.type)).toEqual(['open', 'open', 'open', 'open']);
});

it('keeps the selected historical round in the guide while a newer round is running', () => {
  const exp = { exp_id: 'e', source_id: 's', current_round: 3, name: 'E', status: 'running' };
  const view = buildGuideView({}, overviewOf(), exp, 1);
  expect(view.primaryAction).toEqual({ type: 'open', node: 'delivery' });
  expect(view.primaryLabel).toBe('第 1 轮 · 查看报告');
  const tour = buildTourProgress({}, overviewOf(), exp, 1);
  expect(tour.primaryAction).toEqual(view.primaryAction);
  expect(tour.primaryHint).toBe('第 1 轮 · 查看报告');
  expect(tour.steps[6]?.title).toBe('查看报告');
  expect(tour.steps[6]?.body).toContain('第 1 轮历史记录');
  expect(view.stages[2]?.summary).toBe('第 1 轮历史记录');
});

it('renders direct jump actions on Engine and Delivery empty states when prerequisites are missing', () => {
  const api = (async () => ({})) as unknown as Api;
  const target = { source_id: 's', scope: 'default', target_id: 'skill:S', version: 'digest:1' };
  const codex: Source = { source_id: 's', name: 'Codex', driver: 'codex', global_skills: true };

  const engineWithoutSource = renderToStaticMarkup(
    <Panel
      canvasId="c1"
      node="engine"
      draft={{}}
      setDraft={noop}
      overview={overviewOf([codex])}
      api={api}
      round={1}
      setRound={noop}
      bind={noop}
      open={noop}
      refresh={noop}
    />,
  );
  expect(engineWithoutSource).toContain('前往连接 Agent');

  const engineWithoutBench = renderToStaticMarkup(
    <Panel
      canvasId="c1"
      node="engine"
      draft={{ source: codex, target }}
      setDraft={noop}
      overview={overviewOf([codex])}
      api={api}
      round={1}
      setRound={noop}
      bind={noop}
      open={noop}
      refresh={noop}
    />,
  );
  expect(engineWithoutBench).toContain('前往准备测试题库');

  const deliveryWithoutSource = renderToStaticMarkup(
    <Panel
      canvasId="c1"
      node="delivery"
      draft={{}}
      setDraft={noop}
      overview={overviewOf([codex])}
      api={api}
      round={1}
      setRound={noop}
      bind={noop}
      open={noop}
      refresh={noop}
    />,
  );
  expect(deliveryWithoutSource).toContain('前往连接 Agent');
  expect(deliveryWithoutSource).toContain('前往运行面板');
});
