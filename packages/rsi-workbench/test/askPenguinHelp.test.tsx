import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SessionDegradationBanner } from '../src/App';
import AskPenguinHelp from '../src/AskPenguinHelp';
import type { Api, Overview } from '../src/contract';
import Delivery from '../src/Delivery';
import Engine from '../src/Engine';
import Panel from '../src/Panel';
import { buildTroubleshootingBrief, describeStackStatus } from '../src/penguinDispatch';
import SessionLibrary from '../src/SessionLibrary';

function makeOverview(namespace = 'ns-alpha'): Overview {
  return {
    namespace,
    sources: [{ source_id: 'src_1', name: 'local-codex', driver: 'codex' }],
    targets: [{ source_id: 'src_1', target_id: 'skill:my-skill', scope: 'default', version: 'v1' }],
    benchmarks: [{ benchmark_id: 'bench_1', name: '核心集', diagnostic: 2, holdout: 2 }],
    experiments: [],
    session: {
      project_id: 'proj-1',
      agent_id: 'agent-1',
      connected: false,
      degraded: true,
      code: 'l3_unreachable',
      scopes: ['experiment:read', 'experiment:run', 'skills:deploy_approved'],
      features: {
        experiment_stages: { auto: true },
        experiment_runtime: { runner: 'codex', available: true },
        verification: { version: 1, diagnostic_policy: 'auto' },
      },
    },
  };
}

describe('Step 5: AskPenguinHelp brief sanitization, retry kinds, and integrations', () => {
  it('builds a troubleshooting brief with the rsi-workbench skill and a fixed failure category', () => {
    const overview = makeOverview();
    const stackStatus = describeStackStatus(overview);
    expect(stackStatus).toBe('disconnected (l3_unreachable)');

    const diagnostic = {
      operation: '扫描历史会话',
      driver: 'codex',
      sourceId: 'src_1',
      status: 502,
      error: 'Connect failed Bearer secret_abc token=top_secret rsi_con_xyz123456\n    at fetch (/app/index.js:42:5)',
      overview,
    };
    const brief = buildTroubleshootingBrief(diagnostic);

    expect(brief).toContain('[use_skills]');
    expect(brief).toContain('skills: rsi-workbench');
    expect(brief).toContain('[/use_skills]');
    expect(brief).toContain('- 操作：扫描历史会话');
    expect(brief).toContain('- Driver：codex');
    expect(brief).toContain('- 来源：src_1');
    expect(brief).toContain('- HTTP 状态：502');
    expect(brief).toContain('- 错误摘要：服务端请求失败');
    expect(brief).toContain('- 栈健康状态：disconnected (l3_unreachable)');
    expect(brief).not.toContain('secret_abc');
    expect(brief).not.toContain('top_secret');
    expect(brief).not.toContain('rsi_con_xyz123456');
    expect(brief).not.toContain('/app/index.js:42:5');
  });

  it.each([
    '「D:\\QAOnly\\trial.md」没有可提取的用户任务，请取消勾选。',
    '无法读取 /tmp/QAOnly/review/SKILL.md',
    '解析失败\n题干：仅出现在本地\n文件内容：一份短文件的全部内容',
  ])('keeps the original error and session title local: %s', error => {
    const fields = { operation: '读取或导入历史会话', driver: 'codex', sourceId: 'src_1' };
    const failure = { ...fields, error };
    const brief = buildTroubleshootingBrief(failure);
    expect(brief).toBe(buildTroubleshootingBrief(fields));
    expect(brief).toContain('仅在工作台显示');
  });

  it('does not treat arbitrary connection details or file paths as diagnostic identifiers', () => {
    const overview = makeOverview();
    overview.session.code = 'private note /tmp/fixture';
    const brief = buildTroubleshootingBrief({
      operation: '检查工作台连接状态', driver: 'D:\\private\\driver', sourceId: '/tmp/fixture', status: 403, overview,
    });
    expect(brief).toContain('- 错误摘要：权限不足');
    expect(brief).toContain('- 栈健康状态：disconnected');
    expect(brief).not.toContain('private');
    expect(brief).not.toContain('fixture');
  });

  it('switches between Penguin dispatch button and browser/cross-origin fallback, and differentiates readonly vs confirm retries', () => {
    const ov = makeOverview();
    const penguinHtml = renderToStaticMarkup(
      <AskPenguinHelp
        host="penguin"
        overview={ov}
        operation="扫描 Skill 目标"
        driver="codex"
        sourceId="src_1"
        error="ECONNREFUSED"
        retryKind="readonly"
        onRetry={vi.fn()}
      />,
    );
    expect(penguinHtml).toContain('>发给Penguin帮忙</button>');
    expect(penguinHtml).toContain('已修复，重试');

    const browserHtml = renderToStaticMarkup(
      <AskPenguinHelp
        host="browser"
        overview={ov}
        operation="应用候选 Skill"
        driver="codex"
        sourceId="src_1"
        error="409 Conflict"
        retryKind="confirm"
        onRetry={vi.fn()}
      />,
    );
    expect(browserHtml).toContain('复制排查信息');
    expect(browserHtml).not.toContain('发给Penguin帮忙');
    expect(browserHtml).toContain('已修复，返回复核');

    const crossOriginWin = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/' },
      parent: {
        get location(): never {
          throw new DOMException('Blocked', 'SecurityError');
        },
      },
    };
    const crossHtml = renderToStaticMarkup(
      <AskPenguinHelp
        host="penguin"
        overview={ov}
        operation="扫描 Skill 目标"
        error="ECONNREFUSED"
        retryKind="readonly"
        onRetry={vi.fn()}
        win={crossOriginWin}
      />,
    );
    expect(crossHtml).toContain('复制排查信息');
    expect(crossHtml).not.toContain('发给Penguin帮忙');

    // Even when L3 overview is null or agent_id is null, Penguin iframe URL supplies projectId/agentId
    const penguinMountWin = {
      location: {
        origin: 'http://127.0.0.1:4100',
        href: 'http://127.0.0.1:4100/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html',
        pathname: '/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html',
      },
      parent: {
        location: {
          origin: 'http://127.0.0.1:4100',
          href: 'http://127.0.0.1:4100/apps?app=default_agent%2Frsi-experiment',
        },
      },
    };
    const nullOverviewHtml = renderToStaticMarkup(
      <AskPenguinHelp
        host="penguin"
        overview={null}
        operation="加载工作台总览"
        error="L3 unreachable"
        retryKind="readonly"
        onRetry={vi.fn()}
        win={penguinMountWin}
      />,
    );
    expect(nullOverviewHtml).toContain('发给Penguin帮忙');
  });

  it('wires AskPenguinHelp across App banner, Panel, SessionLibrary, Engine, and Delivery', () => {
    const ov = makeOverview();
    const api = vi.fn(async () => null) as unknown as Api;

    const appBannerHtml = renderToStaticMarkup(
      <SessionDegradationBanner
        host="penguin"
        session={ov.session}
        overview={ov}
        onRefresh={vi.fn()}
      />,
    );
    expect(appBannerHtml).toContain('ask-penguin-help');
    expect(appBannerHtml).toContain('发给Penguin帮忙');

    const panelHtml = renderToStaticMarkup(
      <Panel
        api={api}
        overview={ov}
        host="penguin"
        canvasId="c1"
        node="agent"
        draft={{ source: ov.sources[0] }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
        scanError="全局目录不可读"
      />,
    );
    expect(panelHtml).toContain('ask-penguin-help');
    expect(panelHtml).toContain('全局目录不可读');

    const sessHtml = renderToStaticMarkup(
      <SessionLibrary
        api={api}
        overview={ov}
        host="penguin"
        canvasId="c1"
        node="sessions"
        draft={{ source: ov.sources[0] }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
        scanError="会话扫描超时"
      />,
    );
    expect(sessHtml).toContain('ask-penguin-help');
    expect(sessHtml).toContain('会话扫描超时');

    const engineHtml = renderToStaticMarkup(
      <Engine
        api={api}
        overview={ov}
        host="penguin"
        canvasId="c1"
        node="engine"
        draft={{ source: ov.sources[0], target: ov.targets[0], benchmark: ov.benchmarks[0] }}
        setDraft={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
        bind={vi.fn()}
      />,
    );
    expect(engineHtml).toContain('生成实验 Prompt');

    const deliveryHtml = renderToStaticMarkup(
      <Delivery
        api={api}
        overview={{ ...ov, session: { scopes: ['experiment:read'] } }}
        host="penguin"
        canvasId="c1"
        node="delivery"
        draft={{}}
        setDraft={vi.fn()}
        experiment={{ exp_id: 'exp_1', source_id: 'src_1', current_round: 1, status: 'completed', name: 'e' }}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    expect(deliveryHtml).toContain('报告与交付面板');
  });
});
