import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api, Overview, SessionItem } from '../src/contract';
import { computeNodeContent, createCanvas, setCanvasDraft } from '../src/canvasState';
import { createExtractionPolls } from '../src/extractionPolling';
import { readPenguinTarget } from '../src/usePenguinTarget';
import EnginePlan from '../src/engine-plan';
import { parseSession, validateBenchmarkSplit } from '../src/engine-metrics';
import Library from '../src/Library';
import {
  buildExtractContextSignature,
  buildExtractionBrief,
  buildExtractionCliExamples,
  createAndDispatchSession,
  dispatchToExistingSession,
  extractHostContext,
  extractSessionIdFromWorkspacePageId,
  navigateHostToSession,
  parseWorkbenchMount,
  presetBenchmarkId,
  resolveTargetSession,
  shouldUpdateBoundSession,
  startBenchmarkPolling,
  type PollBenchmarkStepResult,
} from '../src/penguinDispatch';
import { inspectBenchmarkComposition } from '../src/selection';
import SessionLibrary from '../src/SessionLibrary';
import {
  MAX_SELECTED_SESSIONS,
  cleanSessionTitle,
  materializeSelections,
  sessionDisplayTitle,
  sessionKey,
} from '../src/sessionTasks';

function makeOverview(overrides: Partial<Overview> = {}): Overview {
  return {
    namespace: 'ns-p1',
    sources: [{ source_id: 'src_1', name: 'local-codex', driver: 'codex' }],
    targets: [{ source_id: 'src_1', target_id: 'skill:my-skill', scope: 'default', version: 'v1' }],
    benchmarks: [],
    experiments: [],
    session: {
      project_id: 'proj-1',
      agent_id: 'agent-1',
      scopes: ['experiment:read', 'experiment:run', 'skills:deploy_approved'],
      features: {
        experiment_stages: { auto: true },
        experiment_runtime: { runner: 'codex', model_id: 'gpt-5', available: true },
        verification: { version: 1, diagnostic_policy: 'auto' },
      },
    },
    ...overrides,
  };
}

describe('Step 1 & 2: session titles, composite key, 32-limit, and materialize', () => {
  it('strips harness boilerplate and secrets from titles and follows display priority', () => {
    expect(
      cleanSessionTitle(
        '# CLAUDE.md instructions\n<system-reminder>secret</system-reminder>\n[use_skills]\nskills: foo\n[/use_skills]\n修复 Bearer abc12345 的报错',
      ),
    ).toBe('修复 Bearer [已隐藏] 的报错');

    const base: SessionItem = {
      source_id: 'src-a',
      session_id: 'sess-01',
      title: '原生有效标题',
      workspace_name: 'repo-x',
      started_at: '2026-12-20T10:00:00Z',
    };
    expect(sessionDisplayTitle(base, '预览首问', '已导入题干', 1)).toBe('原生有效标题');
    expect(
      sessionDisplayTitle({ ...base, title: '<environment_context>cwd</environment_context>' }, '预览首问', '已导入题干', 1),
    ).toBe('预览首问');
    expect(sessionDisplayTitle({ ...base, title: '' }, undefined, '已导入题干', 1)).toBe('已导入题干');
    expect(sessionDisplayTitle({ source_id: 'src-a', session_id: '1234567890abcdef', workspace_name: 'my-repo' })).toBe(
      'my-repo',
    );
    expect(sessionDisplayTitle({ source_id: 'src-a', session_id: '1234567890abcdef' })).toContain('90abcdef');
  });

  it('uses composite source_id + session_id key and batches materialize by source with explicit partial failures', async () => {
    expect(sessionKey({ source_id: 'codex', session_id: 's1' })).not.toBe(
      sessionKey({ source_id: 'claude', session_id: 's1' }),
    );
    expect(MAX_SELECTED_SESSIONS).toBe(32);

    const api = vi.fn(async (path: string, body?: unknown) => {
      expect(path).toBe('/sessions/materialize');
      const req = body as { source_id: string; session_ids: string[] };
      if (req.source_id === 's1') {
        return {
          sessions: [{ source_id: 's1', session_id: 'a' }],
          failed: [{ source_id: 's1', session_id: 'b', error: '会话文件已损坏' }],
        };
      }
      throw new Error('来源 s2 不可用');
    }) as unknown as Api;

    const result = await materializeSelections(api, [
      { source_id: 's1', session_id: 'a' },
      { source_id: 's1', session_id: 'b' },
      { source_id: 's2', session_id: 'c' },
    ]);

    expect(result.succeeded).toEqual([{ source_id: 's1', session_id: 'a' }]);
    expect(result.failed).toEqual([
      { source_id: 's1', session_id: 'b', error: '会话文件已损坏' },
      { source_id: 's2', session_id: 'c', error: '来源 s2 不可用' },
    ]);
  });
});

describe('Step 4: Penguin extraction brief, host session dispatch, fallback, and polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the goal sentence ending when appending the benchmark ID', () => {
    for (const goal of ['核对金额。', '核对金额！', '金额一致吗？', 'Check totals.', 'Why?', 'Check!']) {
      const brief = buildExtractionBrief({
        targetLabel: 'orders', improvementGoal: goal + ' ', benchmarkId: 'bench-1', sessions: [],
      });
      expect(brief).toContain(`改进目标：${goal}预设题库 ID：bench-1。`);
    }
  });

  it('builds exact extraction brief template with preset ID and redacted fields', () => {
    const id = presetBenchmarkId('skill:my-skill#rules', new Date('2026-12-25T00:00:00Z'), 'ab12');
    expect(id).toBe('bench-my-skill-20261225-ab12');

    const brief = buildExtractionBrief({
      targetLabel: 'my-skill',
      improvementGoal: '避免泄露 Bearer secret_xyz',
      benchmarkId: id,
      sessions: [{ source_id: 'codex:local', session_id: 'sess-1' }],
    });
    expect(brief).toBe(
      [
        '[use_skills]',
        'skills: uep-benchmark-extract',
        '[/use_skills]',
        `请为 my-skill 提题。改进目标：避免泄露 Bearer [已隐藏]。预设题库 ID：${id}。`,
        '所选会话：codex:local / sess-1，逐条读取最新内容。',
        '请按四题规则导入，标明合成测试集并报告实际分组。不要改动当前工作区。',
      ].join('\n'),
    );

    const blankGoalBrief = buildExtractionBrief({
      targetLabel: 'my-skill',
      improvementGoal: '   ',
      benchmarkId: id,
      sessions: [{ source_id: 'codex:local', session_id: 'sess-1' }],
    });
    expect(blankGoalBrief).toContain('改进目标：未指定。');

    const cli = buildExtractionCliExamples(id, [{ source_id: 'codex:local', session_id: 'sess-1' }]);
    expect(cli).toContain('penguin rsi session read codex:local sess-1');
    expect(cli).toContain('penguin rsi benchmark import <临时目录> --json');
    const sessions = [{ source_id: 'codex:local', session_id: 'sess-1', stored_revision: 3 }];
    const saved = buildExtractionBrief({ targetLabel: 'orders', benchmarkId: id, sessions });
    expect(saved).toContain('codex:local / sess-1 --revision 3');
    expect(saved).not.toContain('最新内容');
    expect(buildExtractionCliExamples(id, sessions)).toContain('sess-1 --revision 3');
  });

  it('resolves same-origin parent URL, flags conflicts, and falls back on cross-origin or browser host', () => {
    expect(resolveTargetSession({ host: 'browser', boundSessionId: 's-1' })).toEqual({ mode: 'unavailable' });

    const sameOriginBeside = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/workbench' },
      parent: { location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/chat/old?beside=sess-beside' } },
    };
    expect(resolveTargetSession({ host: 'penguin', win: sameOriginBeside })).toEqual({
      mode: 'inferred',
      sessionId: 'sess-beside',
      parentSessionId: 'sess-beside',
    });

    const draftUrl = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/workbench' },
      parent: { location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/chat/draft-123' } },
    };
    expect(resolveTargetSession({ host: 'penguin', win: draftUrl })).toEqual({ mode: 'new_only' });

    const newUrl = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/workbench' },
      parent: { location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/chat/new' } },
    };
    expect(resolveTargetSession({ host: 'penguin', win: newUrl })).toEqual({ mode: 'new_only' });

    const conflict = resolveTargetSession({ host: 'penguin', boundSessionId: 'sess-bound', win: sameOriginBeside });
    expect(conflict.mode).toBe('inferred');
    expect(conflict.sessionId).toBe('sess-beside');
    expect(conflict.parentSessionId).toBe('sess-beside');
    expect(conflict.conflict).toContain('sess-bound');

    // Right-pane DOM detection works even when parent URL hasn't added ?beside= yet
    expect(extractSessionIdFromWorkspacePageId('chat:sess-left-1')).toBe('sess-left-1');
    expect(extractSessionIdFromWorkspacePageId('scoped-chat:["default_project",null,"sess-scoped-2"]')).toBe('sess-scoped-2');
    expect(extractSessionIdFromWorkspacePageId('chat:new')).toBeUndefined();
    const rightPaneWin = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html' },
      frameElement: {
        getAttribute: () => null,
        closest: (sel: string) => (sel === '[data-pane]' ? { getAttribute: (a: string) => (a === 'data-pane' ? 'right' : null) } : null),
      },
      parent: {
        location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/apps?app=default_agent%2Frsi-experiment' },
        document: {
          querySelector: (sel: string) =>
            sel === '[data-pane="left"][data-workspace-page]'
              ? { getAttribute: (a: string) => (a === 'data-workspace-page' ? 'chat:sess-left-pane' : null) }
              : null,
        },
      },
    };
    expect(resolveTargetSession({ host: 'penguin', boundSessionId: 'sess-old-standalone', win: rightPaneWin })).toMatchObject({
      mode: 'inferred',
      sessionId: 'sess-left-pane',
      parentSessionId: 'sess-left-pane',
    });

    // Newly created standalone sessions must NOT auto-bind so each standalone dispatch opens a fresh session.
    expect(shouldUpdateBoundSession({ mode: 'new_only' }, true, 'sess-new-1')).toBe(false);
    expect(shouldUpdateBoundSession({ mode: 'inferred', sessionId: 'sess-dock', parentSessionId: 'sess-dock' }, false, 'sess-dock')).toBe(false);
    expect(shouldUpdateBoundSession({ mode: 'inferred', sessionId: 'sess-dock', parentSessionId: 'sess-dock' }, true, 'sess-new-2')).toBe(false);
    expect(shouldUpdateBoundSession({ mode: 'bound', sessionId: 'sess-explicit' }, false, 'sess-healed')).toBe(true);

    const crossOrigin = {
      location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/workbench' },
      parent: {
        get location(): never {
          throw new DOMException('Blocked a frame', 'SecurityError');
        },
      },
    };
    expect(resolveTargetSession({ host: 'penguin', win: crossOrigin })).toEqual({
      mode: 'unavailable',
      crossOrigin: true,
    });
  });

  it('verifies busy, restricted approvalMode, project conflict, and new session creation without mutating approvalMode', async () => {
    const busyFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/sessions/s-busy' && init?.method === 'GET') {
        return new Response(JSON.stringify({ session: { sessionId: 's-busy', projectId: 'proj-1', status: 'running', approvalMode: 'allow-all' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ sessionId: 's-busy', queued: true }), { status: 202 });
    });

    const busyStop = await dispatchToExistingSession({
      sessionId: 's-busy',
      prompt: 'hi',
      overviewProjectId: 'proj-1',
      hostFetch: busyFetch,
    });
    expect(busyStop).toMatchObject({ ok: false, reason: 'busy' });

    const busyQueued = await dispatchToExistingSession({
      sessionId: 's-busy',
      prompt: 'hi',
      queueIfBusy: true,
      overviewProjectId: 'proj-1',
      hostFetch: busyFetch,
    });
    expect(busyQueued).toMatchObject({ ok: true, sessionId: 's-busy', queued: true });
    expect(JSON.parse(String(busyFetch.mock.calls[2]?.[1]?.body))).toMatchObject({ queueIfBusy: true });

    const restrictedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ session: { sessionId: 's-ro', projectId: 'proj-1', status: 'idle', approvalMode: 'read-only' } }), { status: 200 }),
    );
    const restricted = await dispatchToExistingSession({
      sessionId: 's-ro',
      prompt: 'hi',
      overviewProjectId: 'proj-1',
      hostFetch: restrictedFetch,
    });
    expect(restricted).toMatchObject({ ok: false, reason: 'restricted_approval' });
    expect(restrictedFetch).toHaveBeenCalledTimes(1);

    const projectConflict = await dispatchToExistingSession({
      sessionId: 's-other-proj',
      prompt: 'hi',
      overviewProjectId: 'proj-1',
      hostFetch: async () =>
        new Response(JSON.stringify({ session: { sessionId: 's-other-proj', projectId: 'proj-2', status: 'idle', approvalMode: 'allow-all' } }), { status: 200 }),
    });
    expect(projectConflict).toMatchObject({ ok: false, reason: 'project_conflict' });

    const createCalls: Array<{ url: string; method?: string; body?: string }> = [];
    const createFetch = vi.fn(async (url: string, init?: RequestInit) => {
      createCalls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
      if (url === '/api/projects/proj-1/agents/agent-1/sessions') {
        return new Response(JSON.stringify({ session: { sessionId: 's-new-1', projectId: 'proj-1', agentId: 'agent-1' } }), { status: 201 });
      }
      if (url === '/api/sessions/s-new-1' && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ session: { sessionId: 's-new-1', title: '提题' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ sessionId: 's-new-1' }), { status: 202 });
    });

    const created = await createAndDispatchSession({
      projectId: 'proj-1',
      agentId: 'agent-1',
      title: '提题：my-skill',
      prompt: 'extract prompt',
      hostFetch: createFetch,
    });
    expect(created).toMatchObject({ ok: true, sessionId: 's-new-1' });
    expect(createCalls[0]).toEqual({
      url: '/api/projects/proj-1/agents/agent-1/sessions',
      method: 'POST',
      body: '{}',
    });
    expect(createCalls.some(c => c.body?.includes('approvalMode'))).toBe(false);
    expect(createCalls[1]).toEqual({
      url: '/api/sessions/s-new-1',
      method: 'PATCH',
      body: JSON.stringify({ title: '提题：my-skill' }),
    });
  });

  it.each(['existing', 'queue', 'new'])('reports the exact destination without retrying a lost task response (%s)', async mode => {
    const sessionId = mode === 'new' ? 'created' : 'current';
    const hostFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks')) throw new TypeError('Failed to fetch');
      return Response.json({ sessionId, status: mode === 'queue' ? 'running' : 'idle' });
    });
    const outcome = mode === 'new'
      ? await createAndDispatchSession({ projectId: 'p', agentId: 'a', prompt: 'test', hostFetch })
      : await dispatchToExistingSession({ sessionId, prompt: 'test', queueIfBusy: mode === 'queue', hostFetch });
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery_unknown', sessionId });
    expect(outcome.error).toContain(sessionId);
    expect(outcome.error).toContain('避免重复发送');
    expect(hostFetch.mock.calls.filter(([url]) => url.endsWith('/tasks'))).toEqual([
      [`/api/sessions/${sessionId}/tasks`, expect.objectContaining({ method: 'POST' })],
    ]);
  });

  it('distinguishes a failed preflight, failed session creation and an explicit task rejection from a lost receipt', async () => {
    const offline = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const send = { sessionId: 'current', prompt: 'test', hostFetch: offline };
    expect(await dispatchToExistingSession(send)).toMatchObject({ reason: 'unavailable' });
    expect(await createAndDispatchSession({ ...send, projectId: 'p', agentId: 'a' })).toMatchObject({ reason: 'unavailable' });
    expect(offline).toHaveBeenCalledTimes(2);
    const rejected = await dispatchToExistingSession({
      ...send,
      hostFetch: async url => url.endsWith('/tasks')
        ? Response.json({ message: 'busy' }, { status: 409 })
        : Response.json({ sessionId: 'current' }),
    });
    expect(rejected).toMatchObject({ reason: 'busy', status: 409, sessionId: 'current' });
  });

  it('extracts Penguin host projectId, agentId, and apiBase from workbench iframe URL even when L3 session agent_id is null', async () => {
    expect(
      parseWorkbenchMount(
        '/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html?rev=abc',
      ),
    ).toEqual({
      apiBase: '/api',
      projectId: 'default_project',
      agentId: 'default_agent',
    });

    expect(
      parseWorkbenchMount(
        'http://127.0.0.1:4100/server/box-1/api/projects/proj%20r/agents/agent%20r/workbenches/rsi-experiment/ui/index.html',
      ),
    ).toEqual({
      apiBase: '/server/box-1/api',
      projectId: 'proj r',
      agentId: 'agent r',
    });

    const localPenguinWin = {
      location: {
        origin: 'http://127.0.0.1:4100',
        href: 'http://127.0.0.1:4100/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html?rev=1',
        pathname: '/api/projects/default_project/agents/default_agent/workbenches/rsi-experiment/ui/index.html',
      },
      parent: {
        location: {
          origin: 'http://127.0.0.1:4100',
          href: 'http://127.0.0.1:4100/apps?app=default_agent%2Frsi-experiment',
        },
        postMessage: vi.fn(),
      },
    };
    const l3ProjectScopedOverview = makeOverview({
      session: {
        project_id: 'default_project',
        agent_id: null,
        scopes: ['experiment:read', 'experiment:run'],
      },
    });
    expect(extractHostContext(l3ProjectScopedOverview, null, localPenguinWin)).toEqual({
      projectId: 'default_project',
      agentId: 'default_agent',
      apiBase: '/api',
    });
    expect(extractHostContext(null, null, localPenguinWin)).toEqual({
      projectId: 'default_project',
      agentId: 'default_agent',
      apiBase: '/api',
    });

    // Remote machine workbench URL uses /server/<machineId>/api prefix and credentials: same-origin
    const remoteCalls: Array<{ url: string; credentials?: RequestCredentials }> = [];
    const remoteFetch = vi.fn(async (url: string, init?: RequestInit) => {
      remoteCalls.push({ url, credentials: init?.credentials });
      if (url.endsWith('/sessions')) {
        return new Response(JSON.stringify({ session: { sessionId: 's-remote-1', projectId: 'proj r', agentId: 'agent r' } }), { status: 201 });
      }
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify({ session: { sessionId: 's-remote-1' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ sessionId: 's-remote-1' }), { status: 202 });
    });
    const remoteOutcome = await createAndDispatchSession({
      projectId: 'proj r',
      agentId: 'agent r',
      title: '提题：remote',
      prompt: 'extract',
      apiBase: '/server/box-1/api',
      hostFetch: remoteFetch,
    });
    expect(remoteOutcome).toMatchObject({ ok: true, sessionId: 's-remote-1' });
    expect(remoteCalls).toEqual([
      { url: '/server/box-1/api/projects/proj%20r/agents/agent%20r/sessions', credentials: 'same-origin' },
      { url: '/server/box-1/api/sessions/s-remote-1', credentials: 'same-origin' },
      { url: '/server/box-1/api/sessions/s-remote-1/tasks', credentials: 'same-origin' },
    ]);

    expect(navigateHostToSession('s-remote-1', localPenguinWin)).toBe(true);
    expect(localPenguinWin.parent.postMessage).toHaveBeenCalledWith(
      { type: 'penguin:navigate', to: '/chat/s-remote-1' },
      'http://127.0.0.1:4100',
    );
    expect(navigateHostToSession('draft-1', localPenguinWin)).toBe(false);
  });

  it('polls at 2.5s foreground / 10s background, handles 404/401/200 and 10min timeout', async () => {
    let visibility: DocumentVisibilityState = 'visible';
    const listeners = new Set<() => void>();
    const doc = {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };

    let attempt = 0;
    const api = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw Object.assign(new Error('not found'), { status: 404 });
      return {
        benchmark: {
          benchmark_id: 'bench-1',
          manifest: { title: 'my-skill · 提题', origin: { kind: 'agent' } },
          split: { diagnostic: ['d1', 'd2'], holdout: ['h1', 'h2'] },
          cases: [
            { case_id: 'd1', statement: 'real', rubric: 'r', origin: 'real' },
            { case_id: 'd2', statement: 'synth1', rubric: 'r', origin: 'synthetic' },
            { case_id: 'h1', statement: 'synth2', rubric: 'r', origin: 'synthetic' },
            { case_id: 'h2', statement: 'synth3', rubric: 'r', origin: 'synthetic' },
          ],
        },
      };
    }) as unknown as Api;

    const steps: PollBenchmarkStepResult[] = [];
    const ctrl = startBenchmarkPolling({
      api,
      benchmarkId: 'bench-1',
      onStep: step => steps.push(step),
      doc: doc as unknown as Document,
    });

    await vi.advanceTimersByTimeAsync(2499);
    expect(api).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api).toHaveBeenCalledTimes(1);
    expect(steps[0]).toEqual({ state: 'waiting' });

    visibility = 'hidden';
    listeners.forEach(fn => fn());
    await vi.advanceTimersByTimeAsync(2500);
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7500);
    expect(api).toHaveBeenCalledTimes(2);
    expect(steps[1]).toMatchObject({
      state: 'ready',
      composition: {
        isSyntheticFourCase: true,
        breakdownLabel: '1 道真实题 · 3 道合成题',
      },
    });
    ctrl.stop();

    // 401 stops polling immediately
    visibility = 'visible';
    const authSteps: PollBenchmarkStepResult[] = [];
    const authApi = vi.fn(async () => {
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    }) as unknown as Api;
    startBenchmarkPolling({
      api: authApi,
      benchmarkId: 'bench-auth',
      onStep: s => authSteps.push(s),
      doc: doc as unknown as Document,
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(authSteps[0]).toMatchObject({ state: 'auth_error', status: 401 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(authApi).toHaveBeenCalledTimes(1);

    // 10 min timeout stops polling
    const timeoutSteps: PollBenchmarkStepResult[] = [];
    const slowApi = vi.fn(async () => {
      throw Object.assign(new Error('missing'), { status: 404 });
    }) as unknown as Api;
    startBenchmarkPolling({
      api: slowApi,
      benchmarkId: 'bench-timeout',
      onStep: s => timeoutSteps.push(s),
      doc: doc as unknown as Document,
    });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(timeoutSteps.at(-1)).toEqual({ state: 'timeout' });
  });
});

describe('Step 3 & UI rendering: synthetic 4-case, 1-real-case draft, SessionLibrary, and canvasState', () => {
  it('never infers real cases from an agent import, a 2+2 split or a synthetic holdout', () => {
    const bank = {benchmark_id:'official', name:'Office', origin_kind:'agent', diagnostic:2, holdout:2};
    expect(inspectBenchmarkComposition(bank).syntheticHoldout).toBe(false);
    const flagged = {...bank, synthetic_holdout:true};
    for (const origin_counts of [undefined, {real:1,synthetic:4}]) {
      expect(inspectBenchmarkComposition({...flagged,origin_counts}).breakdownLabel).toBe('训练集 2 题 · 测试集 2 题');
    }
    const split = {diagnostic:['a','b'], holdout:['c','d']};
    const cases = ['a','b','c','d'].map(case_id => ({case_id,origin:'synthetic'}));
    expect(inspectBenchmarkComposition(flagged,{split,cases}).breakdownLabel).toBe('4 道合成题');
    expect(inspectBenchmarkComposition({...bank,diagnostic:1,holdout:0}).draftReason).not.toContain('真实题');
  });

  it('detects and renders 4-case synthetic benchmarks and 1-real-case draft blocking in Library and EnginePlan', () => {
    const synthSummary = {
      benchmark_id: 'b-synth',
      name: 'my-skill 提题',
      diagnostic: 2,
      holdout: 2,
      synthetic_holdout: true,
      origin_counts: { real: 1, synthetic: 3 },
      origin_kind: 'agent' as const,
    };
    const draftSummary = {
      benchmark_id: 'b-draft',
      name: 'my-skill 草稿',
      diagnostic: 1,
      holdout: 0,
      draft_only: true,
      origin_counts: { real: 1, synthetic: 0 },
      origin_kind: 'agent' as const,
    };

    expect(inspectBenchmarkComposition(synthSummary)).toMatchObject({
      isSyntheticFourCase: true,
      breakdownLabel: '1 道真实题 · 3 道合成题',
      syntheticNotice: '合成测试集不等于独立真实会话验证。',
    });
    expect(inspectBenchmarkComposition(draftSummary)).toMatchObject({
      isSingleRealDraft: true,
      draftBadge: '草稿',
      draftReason: '测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。',
    });

    expect(validateBenchmarkSplit(draftSummary, null, 'evolve')).toMatchObject({
      canRunMode: false,
      errorCode: 'missing_checks',
      message: '测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。',
    });

    const ov = makeOverview({ benchmarks: [synthSummary, draftSummary] });
    const libraryHtml = renderToStaticMarkup(
      <Library
        api={vi.fn() as unknown as Api}
        overview={ov}
        canvasId="c1"
        node="bench"
        draft={{}}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    expect(libraryHtml).toContain('含合成测试集');
    expect(libraryHtml).toContain('1 道真实题 · 3 道合成题');
    expect(libraryHtml).toContain('草稿');
    expect(libraryHtml).toContain('测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。');

    const draftEngineHtml = renderToStaticMarkup(
      <EnginePlan
        api={vi.fn() as unknown as Api}
        overview={ov}
        host="penguin"
        session={parseSession(ov.session)}
        draft={{ source: ov.sources[0], target: ov.targets[0], benchmark: draftSummary }}
        setDraft={vi.fn()}
        source={ov.sources[0]}
        target={ov.targets[0]}
        benchmark={draftSummary}
        benchmarkDetail={null}
        health={{ ok: true }}
        healthError={null}
        round={1}
        experimentDetail={null}
        bind={vi.fn()}
        setRound={vi.fn()}
        refresh={vi.fn()}
        onStarted={vi.fn()}
        open={vi.fn()}
      />,
    );
    expect(draftEngineHtml).toContain('草稿');
    expect(draftEngineHtml).toContain('测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。');
    expect(draftEngineHtml).toMatch(/<button[^>]*disabled[^>]*>生成实验 Prompt<\/button>/);

    const synthEngineHtml = renderToStaticMarkup(
      <EnginePlan
        api={vi.fn() as unknown as Api}
        overview={ov}
        host="penguin"
        session={parseSession(ov.session)}
        draft={{ source: ov.sources[0], target: ov.targets[0], benchmark: synthSummary }}
        setDraft={vi.fn()}
        source={ov.sources[0]}
        target={ov.targets[0]}
        benchmark={synthSummary}
        benchmarkDetail={null}
        health={{ ok: true }}
        healthError={null}
        round={1}
        experimentDetail={null}
        bind={vi.fn()}
        setRound={vi.fn()}
        refresh={vi.fn()}
        onStarted={vi.fn()}
        open={vi.fn()}
      />,
    );
    expect(synthEngineHtml).toContain('含合成测试集');
    expect(synthEngineHtml).toContain('1 道真实题 · 3 道合成题');
    expect(synthEngineHtml).toContain('合成测试集不等于独立真实会话验证。');

    // Canvas node + cloneDraft persistence
    const canvas = createCanvas('c');
    const updated = setCanvasDraft(
      { namespace: 'ns', currentId: canvas.id, items: [canvas], boundExperiments: {} },
      canvas.id,
      {
        selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
        improvementGoal: '提升边界处理',
        pendingBenchmarkId: 'bench-1',
        pendingNoticeBenchmark: synthSummary,
        benchmark: synthSummary,
      },
    ).items[0]!;
    expect(updated.draft.improvementGoal).toBe('提升边界处理');
    expect(updated.draft.pendingNoticeBenchmark?.benchmark_id).toBe('b-synth');
    expect(computeNodeContent(updated, ov, 'bench').detail).toContain('含合成测试集');
    const draftCanvas = { ...updated, draft: { ...updated.draft, benchmark: draftSummary } };
    expect(computeNodeContent(draftCanvas, ov, 'bench').detail).toBe('草稿 · 仅有 1 道真实题');
    expect(buildExtractContextSignature(updated.draft, 'ns')).not.toBe(
      buildExtractContextSignature({ ...updated.draft, target: ov.targets[0] }, 'ns'),
    );
  });

  it('renders SessionLibrary extraction controls and context-change notice banner', () => {
    const ov = makeOverview();
    const html = renderToStaticMarkup(
      <SessionLibrary
        api={vi.fn() as unknown as Api}
        overview={ov}
        host="penguin"
        canvasId="c1"
        node="sessions"
        draft={{
          source: ov.sources[0],
          target: ov.targets[0],
          sessionIndex: {
            items: [
              { source_id: 'src_1', session_id: 's1', title: '<system-reminder>x</system-reminder>修复测试' },
            ],
            next: null,
          },
          selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
          improvementGoal: '减少误报',
          pendingNoticeBenchmark: { benchmark_id: 'b-new', name: '新提题集', diagnostic: 2, holdout: 2 },
        }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    expect(html).toContain('修复测试');
    expect(html).toContain('>让Penguin提取题目</button>');
    expect(html).toContain('改进目标（选填）');
    expect(html).toContain('已选 1 / 32 条');
    expect(html).toContain('查看新题库');

    // Real Penguin standalone app window with L3 project-scoped token (agent_id: null)
    const l3NullAgentOv = makeOverview({
      session: {
        project_id: 'default_project',
        agent_id: null,
        scopes: ['experiment:read', 'experiment:run'],
      },
    });
    const penguinAppWin = {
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
    const polls = createExtractionPolls(vi.fn() as Api, vi.fn(), vi.fn());
    const target = readPenguinTarget({ host: 'penguin', overview: l3NullAgentOv, win: penguinAppWin });
    polls.start({
      canvasId: 'c1', namespace: l3NullAgentOv.namespace, targetKey: target.key,
      benchmarkId: 'bench-demo', contextSignature: buildExtractContextSignature({
        source: l3NullAgentOv.sources[0], target: l3NullAgentOv.targets[0],
        selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
      }, l3NullAgentOv.namespace),
    }, true);
    const standalonePenguinHtml = renderToStaticMarkup(
      <SessionLibrary
        api={vi.fn() as unknown as Api}
        overview={l3NullAgentOv}
        host="penguin"
        win={penguinAppWin}
        extractionPolls={polls}
        canvasId="c1"
        node="sessions"
        draft={{
          source: l3NullAgentOv.sources[0],
          target: l3NullAgentOv.targets[0],
          pendingBenchmarkId: 'bench-demo',
          sessionIndex: {
            items: [{ source_id: 'src_1', session_id: 's1', title: '第一条会话' }],
            next: null,
          },
          selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
        }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    polls.discard('c1');
    expect(standalonePenguinHtml).toContain('未绑定当前会话，可复制任务单或选择新建会话');
    expect(standalonePenguinHtml).toContain('改用新建会话');
    expect(standalonePenguinHtml).not.toContain('自动新建');
    expect(standalonePenguinHtml).toContain('正在等待 Penguin 导入题库 bench-demo');
    // Feedback region is rendered above the session list so users see status without scrolling past 25 rows.
    expect(standalonePenguinHtml.indexOf('rsi-extract-feedback')).toBeGreaterThan(-1);
    expect(standalonePenguinHtml.indexOf('rsi-extract-feedback')).toBeLessThan(
      standalonePenguinHtml.indexOf('picker-group'),
    );

    // Docked on the right side of an active chat session -> targets that current chat session even with stale boundSessionId
    const dockedHtml = (scope = '') => renderToStaticMarkup(
      <SessionLibrary
        api={vi.fn() as unknown as Api}
        overview={l3NullAgentOv}
        host="penguin"
        boundSessionId="sess-old-standalone"
        win={{
          ...penguinAppWin,
          parent: {
            location: {
              origin: 'http://127.0.0.1:4100',
              href: 'http://127.0.0.1:4100/apps?app=default_agent%2Frsi-experiment&beside=sess-current-chat' + scope,
            },
          },
        }}
        canvasId="c1"
        node="sessions"
        draft={{
          source: l3NullAgentOv.sources[0],
          target: l3NullAgentOv.targets[0],
          sessionIndex: { items: [{ source_id: 'src_1', session_id: 's1', title: '第一条会话' }], next: null },
          selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
        }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    const dockedRightHtml = dockedHtml();
    expect(dockedRightHtml).toContain('将发送至当前停靠会话 sess-current-chat');
    expect(dockedRightHtml).toContain('将发送至当前会话 · 选 1–32 条可让Penguin提取题目');
    const otherMachine = dockedHtml('&fromCatalog=1&besideMachine=office');
    expect(otherMachine).toContain('请在会话所在机器打开工作台');
    expect(otherMachine).toContain('准备任务单');
    expect(otherMachine).not.toContain('将发送至当前');
    expect(otherMachine).not.toContain('改用新建会话');

    const missingMountHtml = renderToStaticMarkup(
      <SessionLibrary
        api={vi.fn() as unknown as Api}
        overview={l3NullAgentOv}
        host="penguin"
        win={{
          location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/other', pathname: '/other' },
          parent: { location: { origin: 'http://127.0.0.1:4100', href: 'http://127.0.0.1:4100/apps' } },
        }}
        canvasId="c1"
        node="sessions"
        draft={{
          source: l3NullAgentOv.sources[0],
          sessionIndex: { items: [{ source_id: 'src_1', session_id: 's1' }], next: null },
          selectedSessions: [{ source_id: 'src_1', session_id: 's1' }],
        }}
        setDraft={vi.fn()}
        bind={vi.fn()}
        round={1}
        setRound={vi.fn()}
        open={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    expect(missingMountHtml).toContain('未检测到同源 Penguin 宿主项目/Agent');
  });
});
