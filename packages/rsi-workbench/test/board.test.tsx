import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  describeSessionDegradation,
  formatSessionError,
  isRecoverableLocalOffline,
  SessionDegradationBanner,
} from '../src/App';
import { Board } from '../src/board';
import { CompactRail, Overlay } from '../src/sidebar';
import { computeNodeContent, computeNodeStates, computeWireLiveState, createCanvas } from '../src/canvasState';
import { NODE_ORDER } from '../src/canvasGeometry';

it('disambiguates a renamed section and uses the latest round status in run history', () => {
  const exp = { exp_id: 'e', name: 'orders', target_id: 'skill:orders#query_rules',
    source_id: 's', current_round: 2, status: 'ready' };
  const canvas = { ...createCanvas('订单核对'), expId: 'e', round: 1 };
  const noop = () => {};
  const history = renderToStaticMarkup(<Overlay modal="history" theme="auto" quiet={false} deleteTargetId={null}
    overview={{ namespace: 'local', session: {}, benchmarks: [], experiments: [exp], targets: [],
      sources: [{ source_id: 's', name: 'local-codex', driver: 'codex' }] }}
    workspace={{ items: [canvas], currentId: canvas.id, boundExperiments: { e: exp }, namespace: 'local' }}
    onClose={noop} onSelectCanvas={noop} onUnarchiveCanvas={noop} onRequestDelete={noop} onDeleteCanvas={noop}
    onOpenExperiment={noop} onOpenNode={noop} onChangeTheme={noop} onChangeQuiet={noop} />);
  expect(history).toContain('订单核对');
  expect(history).toContain('orders / query rules · Codex · 第 2 轮');
  expect(history).toContain('待启动');
});

it.each([false, true])('keeps the bank visible and disabled before generation (other banks: %s)', existing => {
  const source = { source_id: 'local', name: 'Codex', driver: 'codex' };
  const target = { source_id: 'local', scope: 'default', target_id: 'skill:SQL', version: 'digest:1' };
  const bank = { benchmark_id: 'bench', name: 'Example', diagnostic: 1, holdout: 1 };
  const overview = { namespace: 'local', sources: [source], benchmarks: existing ? [bank] : [],
    experiments: [], targets: [target], session: {} };
  const canvas = createCanvas('example', { source, target, evidence: ['unrelated'] });
  const render = () => renderToStaticMarkup(<Board canvas={canvas} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  expect(computeNodeContent(canvas, overview, 'bench')).toMatchObject({ action: '', detail:'等待导入历史会话' });
  expect(render()).toMatch(/<button[^>]*disabled[^>]*data-node="bench"/);
  expect(render()).not.toMatch(/选择题库|新建题库|data-edge="direct"/);
  expect(computeNodeStates(canvas, overview)).toMatchObject({sessions:'current', bench:'locked', engine:'locked'});
  canvas.draft.sessionIndex = { items: [{ source_id: source.source_id, session_id: 'one' }], next: null };
  expect(computeNodeContent(canvas, overview, 'sessions')).toMatchObject({ action: '选择会话', detail: '已读取 1 条会话' });
  expect(computeNodeStates(canvas, overview).bench).toBe('locked');
  canvas.draft.imported = ['one', 'two'].map(session_id =>
    ({source_id:source.source_id, session_id, statement:session_id, rubric:'check'}));
  expect(computeNodeContent(canvas, overview, 'sessions').action).toBe('生成测试题库');
  expect(computeNodeContent(canvas, overview, 'bench').detail).toBe('等待生成测试题库');
  expect(render()).toMatch(/<button[^>]*disabled[^>]*data-node="bench"/);
  expect(computeWireLiveState(canvas,computeNodeStates(canvas,overview))).toMatchObject({collect:true,samples:false});
  canvas.draft.benchmark = bank;
  const states = computeNodeStates(canvas,overview);
  expect(states).toMatchObject({sessions:'complete', bench:'complete', engine:'current'});
  expect(computeNodeContent(canvas, overview, 'engine').detail).toBe('第 1 轮');
  canvas.draft.runs = '3';
  expect(computeNodeContent(canvas, overview, 'engine').detail).toBe('第 1 轮 · 每题 3 次');
  expect(computeWireLiveState(canvas,states)).toMatchObject({samples:true, benchmark:true,bind:true});
  expect(render()).not.toMatch(/<button[^>]*disabled[^>]*data-node="bench"/);
});

it('shows the driver and whole Skill without exposing identifiers on the canvas', () => {
  const source = { source_id: 'local', name: 'codex:workspace:0123456789', driver: 'codex' };
  const target = { source_id: 'local', scope: 'default', target_id: 'skill:SQL', version: 'digest:1' };
  const overview = { namespace: 'local', sources: [source], benchmarks: [], experiments: [], targets: [target], session: {} };
  const canvas = createCanvas('SQL', { source, target });
  expect(computeNodeContent(canvas, overview, 'agent').title).toBe('Codex');
  expect(computeNodeContent(canvas, overview, 'skill')).toMatchObject({ title: 'SQL', detail: '整个 Skill' });
  expect(computeNodeContent(canvas, overview, 'sessions').detail).toBe('来源 · Codex');
  const html = renderToStaticMarkup(<Board canvas={canvas} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  expect(html).toContain('aria-label="优化目标 · SQL · 整个 Skill"');
});

it('names the session source before the first click when several agents are connected', () => {
  const codex = {source_id: 'a', driver: 'codex', name: 'codex:personal'};
  const claude = {source_id: 'b', driver: 'claude_code', name: 'claude:personal'};
  const sources = [codex, claude];
  const overview = {namespace: 'local', sources, benchmarks: [], experiments: [], targets: [], session: {}};
  const canvas = createCanvas('draft', {source: claude, catalog: {sources, skills: [], issues: []}});
  expect(computeNodeContent(canvas, overview, 'sessions').detail).toBe('扫描 Claude Code 会话');
});

it('positions every action on the pointer-enabled node layer', () => {
  const overview = { namespace: 'local', sources: [], benchmarks: [], experiments: [], targets: [], session: {} };
  const html = renderToStaticMarkup(<Board canvas={createCanvas()} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  for (const id of NODE_ORDER) {
    const node = html.match(new RegExp(`<[^>]+data-node="${id}"[^>]*>`))?.[0];
    expect(node, id).toMatch(/class="node /);
    expect(node, id).toContain('left:');
  }
});

it('aligns the collapsed rail header bar and ring with the topbar', () => {
  const canvas = createCanvas('未命名实验');
  const overview = { namespace: 'local', sources: [], benchmarks: [], experiments: [], targets: [], session: {} };
  const noop = () => {};
  const rail = renderToStaticMarkup(<CompactRail
    workspace={{ items: [canvas], currentId: canvas.id, boundExperiments: {}, namespace: 'local' }}
    activeId={canvas.id} overview={overview}
    onSelect={noop} onCreate={noop} onExpand={noop} onOpenModal={noop} />);
  expect(rail).toMatch(/<div class="rail-head"><button[^>]*class="rail-btn rail-brand"/);
  expect(rail).toMatch(/<\/div><div class="rail-top"><button[^>]*aria-label="新建实验画布"/);

  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  for (const selector of ['.side-head', '.rail-head', '#top']) {
    const block = css.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{[^}]*\\}`))?.[0] ?? '';
    expect(block, selector).toContain('height: var(--bar);');
    expect(block, selector).toContain('border-bottom: 1px solid var(--line);');
  }
  const ringBlock = css.match(/\.rail-ring\s*\{[^}]*\}/)?.[0] ?? '';
  expect(ringBlock).toContain('width: 100%;');
  expect(ringBlock).toContain('height: 100%;');
});

it('handles Penguin local_handoff offline recovery, sanitized session errors, and degraded banners', () => {
  // Penguin local_handoff disconnected is recoverable local-offline (not a dead-end error).
  expect(
    isRecoverableLocalOffline('penguin', {
      configured: true,
      connected: false,
      source: 'local_handoff',
      code: 'l3_unreachable',
    }),
  ).toBe(true);
  expect(
    isRecoverableLocalOffline('penguin', {
      configured: true,
      connected: false,
      source: 'saved',
    }),
  ).toBe(false);
  expect(
    isRecoverableLocalOffline('browser', {
      configured: true,
      connected: false,
      source: 'local_handoff',
    }),
  ).toBe(false);

  // Sanitized session.error surfaces instead of being discarded behind a hardcoded message.
  expect(
    formatSessionError({
      connected: false,
      error: 'Unable to reach L3: Bearer super_secret_token_value',
    }),
  ).toBe('Unable to reach L3: Bearer [redacted]');

  // Degraded resources & project_interface_only render clear non-blocking banners.
  const partialHtml = renderToStaticMarkup(
    <SessionDegradationBanner
      host="penguin"
      session={{
        connected: true,
        degraded: true,
        degraded_resources: [{ resource: 'benchmarks', status: 500 }],
      }}
      onRefresh={() => {}}
    />,
  );
  expect(partialHtml).toContain('题库');
  expect(partialHtml).toContain('空白列表不代表无数据');

  const projOnlyHtml = renderToStaticMarkup(
    <SessionDegradationBanner
      host="penguin"
      session={{
        connected: true,
        degraded: true,
        project_interface_only: true,
        degraded_resources: [{ resource: 'sources', status: 403 }],
      }}
      onRefresh={() => {}}
    />,
  );
  expect(projOnlyHtml).toContain('专用项目接口');
  expect(projOnlyHtml).toContain('来源');

  const localOfflineHtml = renderToStaticMarkup(
    <SessionDegradationBanner
      host="penguin"
      session={{
        configured: true,
        connected: false,
        source: 'local_handoff',
        degraded: true,
        error: 'Unable to reach L3 Server: ECONNREFUSED',
      }}
      onRefresh={() => {}}
      onConnectLocal={() => {}}
    />,
  );
  expect(localOfflineHtml).toContain('连接本机工作台');
  expect(localOfflineHtml).toContain('ECONNREFUSED');
  expect(describeSessionDegradation({ connected: true, degraded: false })).toBeNull();
});
