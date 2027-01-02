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
import Panel from '../src/Panel';
import {draftReferences, restoreDraft} from '../src/draftStorage';
import type {PanelProps} from '../src/contract';
import { CompactRail, Overlay } from '../src/sidebar';
import { computeNodeContent, computeNodeStates, computeWireLiveState, createCanvas } from '../src/canvasState';
import { NODE_ORDER } from '../src/canvasGeometry';

it('disambiguates a renamed section and uses the latest round status in run history', () => {
  const exp = { exp_id: 'e', name: 'orders', target_id: 'skill:orders#query_rules',
    source_id: 's', current_round: 2, status: 'ready' };
  const canvas = { ...createCanvas('订单核对'), expId: 'e', round: 1 };
  const removed = { ...exp, exp_id: 'removed', status: 'failed' };
  const noop = () => {};
  const history = renderToStaticMarkup(<Overlay modal="history" theme="auto" quiet={false} deleteTargetId={null}
    overview={{ namespace: 'local', session: {}, benchmarks: [], experiments: [exp, removed], targets: [],
      sources: [{ source_id: 's', name: 'local-codex', driver: 'codex' }] }}
    workspace={{ items: [canvas], currentId: canvas.id, boundExperiments: { e: exp }, namespace: 'local' }}
    onClose={noop} onSelectCanvas={noop} onUnarchiveCanvas={noop} onRequestDelete={noop} onDeleteCanvas={noop}
    onOpenExperiment={noop} onOpenNode={noop} onChangeTheme={noop} onChangeQuiet={noop} />);
  expect(history).toContain('订单核对');
  expect(history).toContain('orders / query rules · Codex · 第 2 轮');
  expect(history).toContain('待启动');
  expect(history).toContain('执行异常');
  expect(history).not.toContain('>failed<');
});

it.each([false, true])('locks benchmark until a selected snapshot is stored (existing banks: %s)', existing => {
  const source = { source_id: 'local', name: 'Codex', driver: 'codex' };
  const target = { source_id: 'local', scope: 'default', target_id: 'skill:SQL', version: 'digest:1' };
  const bank = { benchmark_id: 'bench', name: 'Example', diagnostic: 1, holdout: 1 };
  const overview = { namespace: 'local', sources: [source], benchmarks: existing ? [bank] : [],
    experiments: [], targets: [target], session: {} };
  const canvas = createCanvas('example', {source, connector:{sourceId:'local', driver:'codex'}, target:{...target, backup_ref:'baseline'}});
  const render = () => renderToStaticMarkup(<Board canvas={canvas} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  expect(render()).toContain('等待确认历史会话');
  expect(computeNodeStates(canvas, overview)).toMatchObject({sessions:'current', bench:'locked', engine:'locked'});
  canvas.draft.sessionIndex = {items:[],next:null};
  expect(computeNodeStates(canvas, overview).bench).toBe('locked');
  canvas.draft.history = 'skipped';
  expect(computeNodeStates(canvas, overview).bench).toBe('locked');
  canvas.draft.history='confirmed';
  canvas.draft.imported=[{source_id:'local',session_id:'one',statement:'q',rubric:'r'}];
  expect(computeNodeStates(canvas, overview).bench).toBe('locked');
  canvas.draft.imported[0]!.stored_revision=1;
  expect(computeNodeStates(canvas, overview).bench).toBe('current');
  expect(render()).toContain('已选 1 条会话');
  expect(render()).toContain('选择题库');
  canvas.draft.benchmark = bank;
  const states = computeNodeStates(canvas,overview);
  expect(states).toMatchObject({sessions:'complete', bench:'complete', engine:'current'});
  expect(computeNodeContent(canvas, overview, 'engine').detail).toBe('第 1 轮');
  canvas.draft.runs = '3';
  expect(computeNodeContent(canvas, overview, 'engine').detail).toBe('第 1 轮 · 每题 3 次');
  expect(computeWireLiveState(canvas,states)).toMatchObject({collect:true, samples:true, benchmark:true,bind:true});
  expect(render()).not.toMatch(/<button[^>]*disabled[^>]*data-node="bench"/);
});

it('shows the driver and whole Skill without exposing identifiers on the canvas', () => {
  const source = { source_id: 'local', name: 'codex:workspace:0123456789', driver: 'codex' };
  const target = { source_id: 'local', scope: 'default', target_id: 'skill:SQL', version: 'digest:1' };
  const overview = { namespace: 'local', sources: [source], benchmarks: [], experiments: [], targets: [target], session: {} };
  const canvas = createCanvas('SQL', { source, connector:{sourceId:'local',driver:'codex'}, target:{...target, backup_ref:'ref'} });
  expect(computeNodeContent(canvas, overview, 'agent').detail).toBe('已选择 Codex');
  expect(computeNodeContent(canvas, overview, 'skill')).toMatchObject({ title: '③ 选择优化目标', detail: '已备份 SQL' });
  expect(computeNodeContent(canvas, overview, 'sessions').detail).toBe('来源 · Codex');
  const html = renderToStaticMarkup(<Board canvas={canvas} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  expect(html).toContain('③ 选择优化目标 · 已备份 SQL');
  expect(html.match(/class="step-number"/g)).toHaveLength(7);
  for (const head of html.matchAll(/class="(?:n-head|engine-head)">(.+?)<\/div><\/div>/g)) {
    expect(head[1]).not.toContain('<svg');
  }
  expect(html).toContain('class="n-name">选择优化目标</div>');
});

it('does not invite scanning other sources before target backup', () => {
  const codex = {source_id: 'a', driver: 'codex', name: 'codex:personal'};
  const claude = {source_id: 'b', driver: 'claude_code', name: 'claude:personal'};
  const sources = [codex, claude];
  const overview = {namespace: 'local', sources, benchmarks: [], experiments: [], targets: [], session: {}};
  const canvas = createCanvas('draft', {source: claude, catalog: {sources, skills: [], issues: []}});
  expect(computeNodeContent(canvas, overview, 'sessions').detail).toBe('等待备份目标');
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

it('shows a local desktop update as advice, without asking for a retry or affecting remote connections', () => {
  const render = (source: string) => renderToStaticMarkup(<SessionDegradationBanner host="penguin"
    session={{ connected: true, source, workbench_notice: '实验结束后重启' }} onRefresh={() => {}} />);
  expect(render('local_handoff')).toContain('实验结束后重启');
  expect(render('local_handoff')).not.toContain('重试');
  expect(render('saved')).toBe('');
  expect(render('env')).toBe('');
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

it('shows all harnesses without scanning assets or implicitly connecting', () => {
  const codex = { source_id: 'codex:local', driver: 'codex', name: 'Codex', global_skills: true };
  const claude = { source_id: 'claude_code:local', driver: 'claude_code', name: 'Claude Code', global_skills: true };
  const codexSkill = { source_id: codex.source_id, scope: 'default', target_id: 'skill:codex_only', version: 'v1' };
  const claudeSkill = { source_id: claude.source_id, scope: 'default', target_id: 'skill:claude_only', version: 'v1' };
  const sources = [codex, claude];
  const skills = [codexSkill, claudeSkill];
  const catalog = { sources, skills, issues: [] };
  const overview = {
    namespace: 'local',
    sources,
    targets: skills,
    benchmarks: [],
    experiments: [],
    session: { source: 'local_handoff' },
  };
  const noop = () => {};
  const api = (async () => ({})) as never;

  const canvas = createCanvas('multi-harness', { source: claude, catalog });
  expect(computeNodeContent(canvas, overview, 'agent').detail).toBe('已选择 Claude Code');

  const agentPanelHtml = renderToStaticMarkup(
    <Panel
      api={api}
      overview={overview}
      canvasId={canvas.id}
      node="agent"
      draft={{}}
      setDraft={noop}
      bind={noop}
      round={1}
      setRound={noop}
      open={noop}
      refresh={noop}
      scanSkills={noop}
      scanSessions={noop}
      generateBench={noop}
      scanError=""
    />,
  );
  expect(agentPanelHtml).toContain('扫描 Harness');
  expect(agentPanelHtml).toMatch(/<footer><button[^>]*>取消<\/button><\/footer>/);
  expect(agentPanelHtml).toContain('Codex');
  expect(agentPanelHtml).toContain('Claude Code');
  expect(agentPanelHtml).toContain('OpenCode');
  expect(agentPanelHtml).toContain('Penguin');
  expect(agentPanelHtml).not.toContain('启动扫描');

  const skillPanelHtml = renderToStaticMarkup(
    <Panel
      api={api}
      overview={overview}
      canvasId={canvas.id}
      node="skill"
      draft={canvas.draft}
      setDraft={noop}
      bind={noop}
      round={1}
      setRound={noop}
      open={noop}
      refresh={noop}
      scanSkills={noop}
      scanSessions={noop}
      generateBench={noop}
      scanError=""
    />,
  );
  expect(skillPanelHtml).toContain('尚未扫描');
  expect(skillPanelHtml).not.toContain('claude_only');
  expect(skillPanelHtml).not.toContain('codex_only');

  const connModalHtml = renderToStaticMarkup(
    <Overlay
      modal="connections"
      theme="auto"
      quiet={false}
      deleteTargetId={null}
      overview={overview}
      workspace={{ items: [canvas], currentId: canvas.id, boundExperiments: {}, namespace: 'local' }}
      activeSourceId={claude.source_id}
      onSelectSource={noop}
      onClose={noop}
      onSelectCanvas={noop}
      onUnarchiveCanvas={noop}
      onRequestDelete={noop}
      onDeleteCanvas={noop}
      onOpenExperiment={noop}
      onOpenNode={noop}
      onChangeTheme={noop}
      onChangeQuiet={noop}
    />,
  );
  expect(connModalHtml).toContain('当前已选择');
  expect(connModalHtml).not.toContain('已连接');
  expect(connModalHtml).toContain('>查看来源<');
});

it('keeps scan and connect actions above the cancel footer, and never offers a stored list as a scan', () => {
  const source={source_id:'local',driver:'codex',name:'Codex'};
  const props={overview:{sources:[source], session:{}},draft:{source,connector:{sourceId:'local',driver:'codex'}}} as PanelProps;
  for (const [node,label] of [['agent','扫描 Harness'],['adapter','连接 Codex CLI'],['skill','开始扫描'],['sessions','扫描历史会话']] as const) {
    const html=renderToStaticMarkup(<Panel {...props} node={node} draft={node==='agent'?{}:node==='adapter'?{source}:props.draft}/>);
    expect(html).toContain(label);
    expect(html.indexOf(label)).toBeLessThan(html.indexOf('<footer>'));
    expect(html).toMatch(/<footer><button[^>]*>取消<\/button><\/footer>/);
    if (node==='sessions') {
      expect(html).toContain('导入对话');
      expect(html).not.toMatch(/复用|已保存|已授权快照/);
    }
  }
});

it('keeps the backup path visible after reopening and does not invent paths for legacy backups', () => {
  const source={source_id:'local',driver:'codex',name:'Codex'};
  const target={source_id:'local',target_id:'skill:demo',scope:'default',backup_ref:'ref',version:'v1'};
  const backup_path='/private/skill-backups/demo/SKILL.md';
  const props={overview:{sources:[source],session:{}},node:'skill'} as PanelProps;
  const draft=restoreDraft(draftReferences({source,target:{...target,backup_path}}),{});
  const html=renderToStaticMarkup(<Panel {...props} draft={draft}/>);
  expect(html).toContain(backup_path);
  expect(html).toContain('复制路径');
  expect(renderToStaticMarkup(<Panel {...props} draft={{source,target}}/>)).not.toContain('复制路径');
});

it('keeps file import disabled with project-only access', () => {
  const source={source_id:'local',driver:'codex',name:'Codex'};
  const noop = () => {};
  const props: PanelProps = {
    api: async () => { throw new Error('No implicit queries'); },
    overview: {namespace:'test', sources:[source], targets:[], benchmarks:[], experiments:[], session:{scopes:['project:run']}},
    node:'sessions', canvasId:'project', round:1, setRound:noop, setDraft:noop, bind:noop, open:noop, refresh:noop,
    draft:{source,connector:{sourceId:'local',driver:'codex'}},
  };
  const html=renderToStaticMarkup(<Panel {...props}/>);
  expect(html).toMatch(/<button disabled="">导入对话/);
  expect(html).toContain('当前连接不允许导入');
  expect(html).toContain('扫描历史会话');
});
