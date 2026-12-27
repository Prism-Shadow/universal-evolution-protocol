import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Api, Draft, Experiment, Overview, Source } from '../src/contract';
import { computeNodeContent, createCanvas, isRecoverableLocalOffline } from '../src/canvasState';
import { PanelHost } from '../src/canvasPanel';
import { DiscoveryContext } from '../src/discovery';
import {
  buildGuideView,
  dismissGuide,
  guideDismissed,
  GUIDE_STEPS,
  nextGuideAction,
  shouldAutoShowGuide,
} from '../src/guide';
import Panel from '../src/Panel';
import { CompactRail, Overlay, Side } from '../src/sidebar';

const noop = () => {};

function overviewOf(sources: Source[] = []): Overview {
  return { namespace: 'local', session: {}, sources, targets: [], benchmarks: [], experiments: [] };
}

const emptyWorkspace = { items: [], currentId: null, boundExperiments: {}, namespace: 'local' };

function overlay(props: Partial<Parameters<typeof Overlay>[0]> = {}) {
  return renderToStaticMarkup(
    <Overlay
      modal="guide"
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
    '自动进化',
    '验证与应用',
  ]);
  for (const node of [
    '连接 Agent',
    '连接检查',
    '优化目标',
    '历史会话',
    '测试题库',
    '自进化引擎',
    '验证与应用',
  ]) {
    expect(html).toContain(node);
  }
  for (const harness of ['Codex', 'Claude Code', 'OpenCode', 'Penguin']) {
    expect(html).toContain(harness);
  }
  expect(html).toContain('启动扫描全局 Skills → 选择 Harness → 连接');
  expect(html).toContain('penguin rsi up');
  expect(html).toContain('uep-rsi open --cwd .');
  expect(html).toContain('1–32 条');
  expect(html).toContain('让 Penguin 提题');
  expect(html).toContain('导入所选会话');
  expect(html).toContain('核对计划与预算');
  expect(html).toContain('隔离环境');
  expect(html).toContain('不会自动改动原文件');
  expect(html).toContain('退步');
  expect(html).toContain('写回后可回滚');
  expect(html).toContain('让 Penguin 协助排查');
  expect(html).toContain('跳过，不再提示');
  expect(html).toContain('开始第一步');
  expect(html).toContain('之后可在侧栏「新手引导」里重新打开');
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
  const docs = overlay({ modal: 'docs' });
  expect(docs).toContain('启动扫描全局 Skills → 选择 Harness → 连接');
  expect(docs).toContain('OpenCode');
  expect(docs).toContain('Target');
  expect(docs).toContain('让 Penguin 提题');
  expect(docs).toContain('让 Penguin 协助排查');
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
  expect(shouldAutoShowGuide({ ...fresh, draft: { source: { source_id: 's', name: 'Codex', driver: 'codex' } } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { target: { source_id: 's', scope: 'default', target_id: 'skill:S' } } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { imported: [{ source_id: 's', session_id: 'one', statement: 'x', rubric: 'y' }] } })).toBe(false);
  expect(shouldAutoShowGuide({ ...fresh, draft: { benchmark: { benchmark_id: 'b', name: 'B' } } })).toBe(false);
  dismissGuide();
  expect(guideDismissed()).toBe(true);
  expect(shouldAutoShowGuide({ ...fresh, dismissed: guideDismissed() })).toBe(false);
});

it('starts at the first missing step and tracks 4-stage progress when reopened mid-flow', () => {
  const codex: Source = { source_id: 's', name: 'Codex', driver: 'codex', global_skills: true };
  const noGlobal = overviewOf([{ ...codex, global_skills: false }]);
  const withGlobal = overviewOf([codex]);
  const draft = (patch: Partial<Draft>): Draft => ({ ...patch });
  const target = { source_id: 's', scope: 'default', target_id: 'skill:S', version: 'digest:1' };
  const imported = [{ source_id: 's', session_id: 'one', statement: 'x', rubric: 'y' }];
  const bench = { benchmark_id: 'b', name: 'B' };
  const running: Experiment = { exp_id: 'e', source_id: 's', current_round: 1, name: 'E', status: 'running' };
  const finished: Experiment = { ...running, status: 'awaiting_deploy' };

  expect(nextGuideAction(draft({}), noGlobal)).toEqual({ type: 'open', node: 'agent' });
  expect(nextGuideAction(draft({}), withGlobal)).toEqual({ type: 'scanSkills' });
  expect(nextGuideAction(draft({ source: codex }), withGlobal)).toEqual({ type: 'scanSkills' });
  expect(nextGuideAction(draft({ source: codex, catalog: { sources: [codex], skills: [target], issues: [] } }), withGlobal))
    .toEqual({ type: 'open', node: 'skill' });
  expect(nextGuideAction(draft({ source: codex, target }), withGlobal)).toEqual({ type: 'scanSessions' });
  expect(nextGuideAction(draft({ source: codex, target, sessionIndex: { items: [], next: null } }), withGlobal))
    .toEqual({ type: 'open', node: 'sessions' });
  expect(nextGuideAction(draft({ source: codex, target, imported }), withGlobal))
    .toEqual({ type: 'open', node: 'sessions' });
  expect(nextGuideAction(draft({ source: codex, target, imported, benchmark: bench }), withGlobal))
    .toEqual({ type: 'open', node: 'engine' });
  expect(buildGuideView({ source: codex, target, benchmark: bench }, withGlobal).primaryLabel)
    .toBe('继续 · 核对计划与启动');
  expect(nextGuideAction(draft({ source: codex, target, imported, benchmark: bench }), withGlobal, running))
    .toEqual({ type: 'open', node: 'engine' });
  expect(nextGuideAction(draft({ source: codex, target, imported, benchmark: bench }), withGlobal, finished))
    .toEqual({ type: 'open', node: 'delivery' });

  const midView = buildGuideView(draft({ source: codex, target }), withGlobal);
  expect(midView.completedCount).toBe(1);
  expect(midView.stages.map((s) => s.status)).toEqual(['done', 'current', 'upcoming', 'upcoming']);
  expect(midView.primaryLabel).toBe('继续 · 扫描历史会话');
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
