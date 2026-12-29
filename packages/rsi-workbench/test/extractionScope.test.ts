import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCanvas, setCanvasDraft, type WorkspaceState } from '../src/canvasState';
import type { Api, Draft } from '../src/contract';
import {
  createExtractionPolls,
  receiveCanvasExtraction,
  receiveExtraction,
  type ExtractionTask,
} from '../src/extractionPolling';
import { buildExtractContextSignature } from '../src/penguinDispatch';
import { manualBenchmarkDraft } from '../src/selection';
import { withCatalog } from '../src/skillCatalog';
import { readPenguinTarget, sendPenguinTask } from '../src/usePenguinTarget';

const namespace = 'project';
const original: Draft = {
  source: { source_id: 'codex', driver: 'codex', name: 'local' },
  target: { source_id: 'codex', target_id: 'skill:review', scope: 'default', binding_id: 'one' },
  selectedSessions: [{ source_id: 'codex', session_id: '01' }],
  improvementGoal: '检查来源',
  benchmark: { benchmark_id: 'manual', name: '手工题库' },
};
function task(canvasId = 'canvas-1', benchmarkId = 'bench-01'): ExtractionTask {
  return {
    canvasId, namespace, benchmarkId, targetKey: 'dock-B',
    contextSignature: buildExtractContextSignature(original, namespace),
  };
}
const summary = { benchmark_id: 'bench-01', name: '提题 01' };
function bank(id: string) {
  return { benchmark: {
    benchmark_id: id,
    manifest: { title: id },
    cases: [{ case_id: '1', statement: '例题', rubric: '评分' }],
    split: { diagnostic: ['1'], holdout: [] },
  } };
}

describe('extraction drafts and late results', () => {
  const pending = { ...original, pendingBenchmarkId: 'bench-01' };
  it.each([
    { selectedSessions: [{ source_id: 'codex', session_id: '03' }] },
    { selectedSessions: [{ source_id: 'other', session_id: '01' }] },
    { selectedSessions: [{ source_id: 'codex', session_id: '01', stored_revision: 2 }] },
    { selectedSessions: [] },
    { improvementGoal: '新目标' },
    { bankEditor: { title: '手工出题', diagnostic: [], holdout: [] } },
    { mode: 'observe' as const },
    { selectedSessions: [{ source_id: 'codex', session_id: '01', metadata_sha256: 'changed' }] },
    { target: { ...original.target!, binding_id: 'two' } },
    { benchmark: { benchmark_id: 'manual-2', name: '另选题库' } },
    { pendingBenchmarkId: undefined },
  ])('only offers a notice after editing %o', patch => {
    const draft = { ...pending, ...patch };
    expect(receiveExtraction(draft, task(), summary, true)).toEqual({
      ...draft, pendingBenchmarkId: undefined, pendingNoticeBenchmark: summary,
    });
  });

  it('selects the result only for the matching pending task and ignores index refreshes', () => {
    const draft = { ...pending, sessionIndex: { items: [], next: null } };
    expect(receiveExtraction(draft, task(), summary, true)).toEqual({
      ...draft, benchmark: summary, useExistingBank: true, pendingBenchmarkId: undefined, pendingNoticeBenchmark: undefined,
    });
    const reviewed = { ...draft, evidence: ['01'] };
    const matching = { ...task(), contextSignature: buildExtractContextSignature(reviewed, namespace) };
    expect(receiveExtraction(reviewed, matching, summary, true).evidence).toBeUndefined();
    const newer = { ...draft, pendingBenchmarkId: 'bench-02' };
    expect(receiveExtraction(newer, task(), summary, true)).toBe(newer);
    expect(receiveExtraction(draft, task(), { ...summary, benchmark_id: 'other' }, true)).toBe(draft);
  });

  it.each(['before', 'after'])('preserves the manual save and notice when extraction arrives %s the save response', order => {
    const canvas = { ...createCanvas('手工出题', pending), id: 'canvas-1' };
    let ws: WorkspaceState = { namespace, currentId: canvas.id, items: [canvas], boundExperiments: {} };
    const saved = { benchmark_id: 'manual-2', name: '新手工题库' };
    ws = setCanvasDraft(ws, canvas.id, manualBenchmarkDraft);
    const receive = () => { ws = receiveCanvasExtraction(ws, task(), summary, 'dock-B')!; };
    if (order === 'before') {
      receive();
      expect(ws.items[0]!.draft.benchmark).toEqual(original.benchmark);
    }
    ws = setCanvasDraft(ws, canvas.id, current => manualBenchmarkDraft(current, saved));
    if (order === 'after') receive();
    expect(ws.items[0]!.draft).toEqual({ ...original, benchmark: saved, pendingNoticeBenchmark: summary });
  });

  it.each([
    { benchmark: { benchmark_id: 'manual-2', name: '另选题库' } },
    { runs: '4' },
    { algorithm: 'sample' },
    { evidence: ['01'] },
    { improvementGoal: '随后撤回的目标' },
  ])('keeps late results out of the selection after changing and reverting %o', patch => {
    const canvas = { ...createCanvas('手工选择', pending), id: 'canvas-1' };
    let ws: WorkspaceState = { namespace, currentId: canvas.id, items: [canvas], boundExperiments: {} };
    ws = setCanvasDraft(ws, canvas.id, { ...pending, ...patch });
    ws = setCanvasDraft(ws, canvas.id, current => ({ ...original, pendingBenchmarkId: current.pendingBenchmarkId }));
    expect(receiveCanvasExtraction(ws, task(), summary, 'dock-B')?.items[0]?.draft).toEqual({
      ...original, pendingNoticeBenchmark: summary,
    });
  });

  it('keeps the pending task through a session index refresh', () => {
    const canvas = { ...createCanvas('扫描', pending), id: 'canvas-1' };
    const ws: WorkspaceState = { namespace, currentId: canvas.id, items: [canvas], boundExperiments: {} };
    const refreshed = setCanvasDraft(ws, canvas.id, current => ({ ...current, sessionIndex: { items: [], next: null } }));
    expect(receiveCanvasExtraction(refreshed, task(), summary, 'dock-B')?.items[0]?.draft.benchmark).toEqual(summary);
  });

  it('applies a delayed Skill scan to the latest selection without reviving a completed task', () => {
    const canvas = { ...createCanvas('扫描', pending), id: 'canvas-1' };
    const ws: WorkspaceState = { namespace, currentId: canvas.id, items: [canvas], boundExperiments: {} };
    const catalog = { sources: [original.source!], skills: [original.target!], issues: [] };
    const selected = receiveCanvasExtraction(ws, task(), summary, 'dock-B')!;
    const refreshed = setCanvasDraft(selected, canvas.id, current => withCatalog(current, catalog));
    expect(refreshed.items[0]!.draft).toEqual({ ...original, benchmark: summary, useExistingBank: true, catalog });
  });

  it('keeps an inactive, bound, or redocked canvas unchanged and never writes into a different workspace', () => {
    const first = { ...createCanvas('工作台一', pending), id: 'canvas-1' };
    const second = { ...createCanvas('工作台二', { ...original, pendingBenchmarkId: 'bench-02' }), id: 'canvas-2' };
    const ws: WorkspaceState = { namespace, currentId: first.id, items: [first, second], boundExperiments: {} };
    const receive = (workspace: WorkspaceState, key = 'dock-B') => receiveCanvasExtraction(workspace, task(), summary, key);
    expect(receive(ws)?.items[0]?.draft.benchmark).toEqual(summary);
    for (const next of [
      receive({ ...ws, currentId: second.id }),
      receive({ ...ws, items: [{ ...first, expId: 'locked' }, second] }),
      receive(ws, 'dock-A'),
    ]) {
      expect(next?.items[0]?.draft.benchmark).toEqual(original.benchmark);
      expect(next?.items[0]?.draft.pendingNoticeBenchmark).toEqual(summary);
      expect(next?.items[1]).toBe(second);
    }
    const switched = { ...ws, namespace: 'other' };
    expect(receive(switched)).toBe(switched);
    const deleted = { ...ws, items: [second], currentId: second.id };
    expect(receive(deleted)).toBe(deleted);
  });
});

describe('canvas polling and manual fallback', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('lets two canvases wait independently and never exposes the first task to a different dock', async () => {
    const api = vi.fn(async (path: string) => bank(path.split('/').at(-1)!));
    const ready = vi.fn();
    const polls = createExtractionPolls(api as Api, ready, vi.fn());
    const a = task();
    const b = task('canvas-2', 'bench-02');
    polls.start(a, true);
    expect(polls.get(b.canvasId, b.targetKey)).toBeUndefined();
    expect(polls.get(a.canvasId, 'dock-A')).toBeUndefined();
    polls.start(b, true);
    polls.get(b.canvasId, b.targetKey)!.stop();
    await vi.advanceTimersByTimeAsync(2500);
    expect(api).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(a, expect.objectContaining({ benchmark_id: a.benchmarkId }));
    await polls.get(b.canvasId, b.targetKey)!.checkNow();
    expect(ready).toHaveBeenCalledWith(b, expect.objectContaining({ benchmark_id: b.benchmarkId }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stop', 'auth', 'timeout', 'fallback'])('can manually check after %s and replace the previous status with a 404', async mode => {
    const api = vi.fn(async (): Promise<ReturnType<typeof bank>> => {
      throw Object.assign(new Error('missing'), { status: 404 });
    });
    const ready = vi.fn();
    const polls = createExtractionPolls(api as Api, ready, vi.fn());
    const t = task();
    polls.start(t, mode !== 'fallback');
    const poll = polls.get(t.canvasId, t.targetKey)!;
    if (mode === 'stop') poll.stop();
    if (mode === 'auth') {
      api.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));
      await vi.advanceTimersByTimeAsync(2500);
      expect(poll.status).toContain('认证已失效');
    }
    if (mode === 'timeout') {
      await vi.advanceTimersByTimeAsync(600_000);
      expect(poll.status).toContain('超时');
    }
    expect(poll.running).toBe(false);
    await poll.checkNow();
    expect(poll.status).toContain('404');
    expect(poll.status).toContain(t.benchmarkId);
    api.mockResolvedValueOnce(bank(t.benchmarkId));
    await poll.checkNow();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(poll.ready).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('invalidates an in-flight check when a replacement task starts (automatic=%s)', async automatic => {
    let resolve!: (value: unknown) => void;
    const api = vi.fn(() => new Promise(done => { resolve = done; }));
    const ready = vi.fn();
    const polls = createExtractionPolls(api as Api, ready, vi.fn());
    const old = task();
    polls.start(old, automatic);
    const first = polls.get(old.canvasId, old.targetKey)!;
    const inflight = first.checkNow();
    const next = task(old.canvasId, 'bench-other');
    polls.start(next, true);
    resolve(bank(old.benchmarkId));
    await inflight;
    expect(ready).not.toHaveBeenCalled();
    expect(polls.get(old.canvasId, old.targetKey)?.task).toBe(next);
    await first.checkNow();
    expect(api).toHaveBeenCalledTimes(1);
    polls.retain(new Set());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Penguin task destinations shared by extraction and troubleshooting', () => {
  const overview = { namespace, session: { project_id: 'p', agent_id: 'agent' } };
  const location = { origin: 'https://host.test', href: 'https://host.test/workbench' };
  const options = { prompt: 'task', title: 'title', signal: new AbortController().signal, useNewSession: false };

  it('preserves the human host binding on first open and exposes a conflicting dock for re-confirmation', () => {
    const context = {...overview,session:{...overview.session,host_session_id:'original'}};
    const bound = readPenguinTarget({host:'penguin',overview:context,win:{location}});
    expect(bound.resolution).toMatchObject({mode:'bound',sessionId:'original'});
    const switched = readPenguinTarget({host:'penguin',overview:context,win:dock('','/chat/A','chat:A','')});
    expect(switched.resolution.conflict).toContain('original');
    expect(readPenguinTarget({host:'browser',overview:context,win:null}).available).toBe(false);
  });

  it('requires explicit creation when there is no current host session', async () => {
    const target = readPenguinTarget({ host: 'penguin', overview, win: { location } });
    const hostFetch = vi.fn(async () => Response.json({ sessionId: 'created' }));
    expect(await sendPenguinTask(target, { ...options, hostFetch })).toMatchObject({ ok: false, reason: 'missing_context' });
    expect(hostFetch).not.toHaveBeenCalled();
    expect(await sendPenguinTask(target, { ...options, hostFetch, useNewSession: true }))
      .toMatchObject({ ok: true, sessionId: 'created' });
  });

  it('checks the Agent identity as well as the project for an experiment handoff', async () => {
    const target = readPenguinTarget({host:'penguin',overview,boundSessionId:'A',win:{location}});
    const hostFetch = vi.fn(async()=>Response.json({sessionId:'A',projectId:'p',agentId:'other'}));
    expect(await sendPenguinTask(target,{...options,hostFetch,requireMatchingContext:true}))
      .toMatchObject({ok:false,reason:'unavailable'});
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  it('does not post after a mismatched lookup or adopt an unconfirmed task receipt', async () => {
    const onBoundSessionChange = vi.fn();
    const target = readPenguinTarget({ host: 'penguin', overview, boundSessionId: 'A', win: { location } });
    const changed = vi.fn(async () => Response.json({ sessionId: 'B' }));
    expect(await sendPenguinTask(target, { ...options, hostFetch: changed, onBoundSessionChange }))
      .toMatchObject({ ok: false, sessionId: 'A', reason: 'unavailable' });
    expect(changed).toHaveBeenCalledTimes(1);
    for (const receipt of [{sessionId: 'B'}, {}, {sessionId: 'A', queued: 'unknown'}]) {
      const hostFetch = vi.fn(async (url: string) =>
        Response.json(url.endsWith('/tasks') ? receipt : { sessionId: 'A' }));
      expect(await sendPenguinTask(target, { ...options, hostFetch, onBoundSessionChange }))
        .toMatchObject({ ok: false, sessionId: 'A', reason: 'delivery_unknown' });
      expect(hostFetch).toHaveBeenCalledTimes(2);
    }
    expect(onBoundSessionChange).not.toHaveBeenCalled();
  });

  it('checks a newly created session belongs to the requested project before renaming or sending', async () => {
    const target = readPenguinTarget({ host: 'penguin', overview, win: { location } });
    const hostFetch = vi.fn(async () => Response.json({ sessionId:'created', projectId:'different' }));
    expect(await sendPenguinTask(target, { ...options, hostFetch, useNewSession:true }))
      .toMatchObject({ ok:false, reason:'project_conflict' });
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  function dock(machine: string, path: string, pageId = 'chat:A', paneMachine?: string) {
    const prefix = machine ? `/server/${machine}` : '';
    const href = `${location.origin}${prefix}/api/projects/p/agents/agent/workbenches/work/ui/index.html`;
    const address = paneMachine === undefined ? null : {
      getAttribute: (name: string) => name === 'data-beside-machine' ? paneMachine : 'p',
    };
    return {
      location: { ...location, href },
      frameElement: { getAttribute: () => null, closest: () => ({ getAttribute: () => 'right' }) },
      parent: {
        location: { ...location, href: location.origin + path },
        document: { querySelector: () => ({ getAttribute: () => pageId, querySelector: () => address }) },
      },
    };
  }

  it('never probes or posts to a different machine, even with a matching ID or an explicit binding', async () => {
    const hostFetch = vi.fn(async () => Response.json({ sessionId: 'A', projectId: 'p' }));
    for (const win of [
      dock('', '/apps?beside=A&besideProject=p&besideMachine=office'),
      dock('office', '/apps?beside=A&besideProject=p&besideMachine='),
      dock('', '/apps?beside=A&fromCatalog=1', 'scoped-chat:["p","office","A"]'),
      dock('', '/chat/A', 'chat:A', 'office'),
      dock('', '/chat/A?project=p&machine=office'),
      dock('', '/apps?beside=A&fromCatalog=1'),
      dock('', '/apps?beside=A&besideMachine=', 'chat:A', 'office'),
    ]) {
      const target = readPenguinTarget({ host: 'penguin', overview, boundSessionId: 'A', win });
      expect(target.resolution.conflict).toContain('机器');
      expect(target.available).toBe(false);
      expect(target.canCreate).toBe(false);
      expect(await sendPenguinTask(target, { ...options, hostFetch })).toBeUndefined();
      expect(await sendPenguinTask(target, { ...options, hostFetch, queueSessionId: 'A' })).toBeUndefined();
    }
    expect(hostFetch).not.toHaveBeenCalled();
  });

  it('keeps a same-machine request on its original endpoint and permits another Agent in that Project', async () => {
    for (const machine of ['', 'office']) {
      const win = dock(machine, '/chat/A', 'chat:A', machine);
      const hostFetch = vi.fn(async (_url: string) =>
        Response.json({ sessionId: 'A', projectId: 'p', agentId: 'another-agent' }));
      const target = readPenguinTarget({ host: 'penguin', overview, win });
      expect(await sendPenguinTask(target, { ...options, hostFetch })).toMatchObject({ ok: true, sessionId: 'A' });
      const path = (machine ? '/server/office' : '') + '/api/sessions/A';
      expect(hostFetch.mock.calls.map(([url]) => url)).toEqual([path, path + '/tasks']);
    }
  });

  it('uses explicit scoped chats and rejects a different Project before fetching the session', async () => {
    const pane = (project: string) => dock('office', '/apps', `scoped-chat:["${project}","office","A"]`);
    const current = readPenguinTarget({ host: 'penguin', overview, win: pane('p') });
    expect(current.available).toBe(true);
    expect(current.resolution.sessionId).toBe('A');
    const other = readPenguinTarget({ host: 'penguin', overview, win: pane('other') });
    expect(other.available).toBe(false);
    expect(other.resolution.conflict).toContain('项目');
  });

  it('cancels the post if a machine changes during the check for the same session ID', async () => {
    const win = dock('', '/apps?beside=A&besideMachine=');
    const target = readPenguinTarget({ host: 'penguin', overview, win });
    const hostFetch = vi.fn(async () => {
      win.parent.location.href += 'office';
      return Response.json({ sessionId: 'A', projectId: 'p' });
    });
    expect(await sendPenguinTask(target, { ...options, hostFetch })).toBeUndefined();
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  it('requires an archived chat to be unarchived before sending or queuing', async () => {
    const win = dock('', '/apps?beside=A&besideMachine=');
    const target = readPenguinTarget({ host: 'penguin', overview, win });
    const hostFetch = vi.fn(async () => Response.json({ session: { sessionId: 'A', archived: true, status: 'running' } }));
    const outcome = await sendPenguinTask(target, { ...options, hostFetch, queueSessionId: 'A' });
    expect(outcome?.error).toContain('取消归档');
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  it('distinguishes one explicit binding from the same docked chat and rejects changes during preflight', async () => {
    const win = { location, parent: { location: { ...location, href: 'https://host.test/chat/B' } } };
    const dock = readPenguinTarget({ host: 'penguin', overview, boundSessionId: 'B', win });
    const bound = readPenguinTarget({ host: 'penguin', overview, boundSessionId: 'B', win: { location } });
    expect(dock.key).not.toBe(bound.key);
    const hostFetch = vi.fn(async () => {
      win.parent.location.href = 'https://host.test/chat/A';
      return Response.json({ sessionId: 'B', status: 'idle' });
    });
    expect(await sendPenguinTask(dock, { ...options, hostFetch })).toBeUndefined();
    expect(hostFetch).toHaveBeenCalledTimes(1);
    expect(dock.isCurrent()).toBe(false);
    expect(await sendPenguinTask(dock, { ...options, hostFetch, queueSessionId: 'B' })).toBeUndefined();
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  it('checks the destination again before posting to a newly created session', async () => {
    const win = { location, parent: { location: { ...location, href: 'https://host.test/chat/B' } } };
    const target = readPenguinTarget({ host: 'penguin', overview, win });
    const hostFetch = vi.fn(async () => {
      win.parent.location.href = 'https://host.test/chat/A';
      return Response.json({ sessionId: 'created' });
    });
    const result = await sendPenguinTask(target, { ...options, hostFetch, useNewSession: true });
    expect(result).toBeUndefined();
    expect(hostFetch).toHaveBeenCalledTimes(1);
  });

  it('does not use a late host acknowledgement to overwrite a different binding', async () => {
    const win = { location, parent: { location: { ...location, href: 'https://host.test/apps' } } };
    const target = readPenguinTarget({ host: 'penguin', overview, boundSessionId: 'B', win });
    const onBoundSessionChange = vi.fn();
    const onInterruptedPost = vi.fn();
    const hostFetch = vi.fn(async (url: string) => {
      if (!url.endsWith('/tasks')) return Response.json({ sessionId: 'B', status: 'idle' });
      win.parent.location.href = 'https://host.test/chat/A';
      return Response.json({ sessionId: 'redirected-B' });
    });
    expect(await sendPenguinTask(target, { ...options, hostFetch, onBoundSessionChange, onInterruptedPost })).toBeUndefined();
    expect(hostFetch).toHaveBeenCalledTimes(2);
    expect(onBoundSessionChange).not.toHaveBeenCalled();
    expect(onInterruptedPost).toHaveBeenCalledTimes(1);
    expect(onInterruptedPost).toHaveBeenCalledWith('B');
  });

  it('reports the created chat, not the dock, when its task POST is interrupted', async () => {
    const win = { location, parent: { location: { ...location, href: 'https://host.test/chat/B' } } };
    const target = readPenguinTarget({ host: 'penguin', overview, win });
    const active = new AbortController();
    const onInterruptedPost = vi.fn();
    const hostFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks')) active.abort();
      return Response.json({ sessionId: 'created:chat' });
    });
    expect(await sendPenguinTask(target, {
      ...options, hostFetch, onInterruptedPost, signal: active.signal, useNewSession: true,
    })).toBeUndefined();
    expect(onInterruptedPost).toHaveBeenCalledExactlyOnceWith('created:chat');
  });

  it.each(['preflight', 'create', 'post', 'queue', 'acknowledged'])(
    'only offers a manual check for an interrupted task POST (%s)', async phase => {
      const win = { location, parent: { location: { ...location, href: 'https://host.test/chat/B' } } };
      const target = readPenguinTarget({ host: 'penguin', overview, win });
      const active = new AbortController();
      const onInterruptedPost = vi.fn();
      let callsAtAbort = 0;
      const hostFetch = vi.fn(async (url: string) => {
        if (phase === 'preflight' || phase === 'create' || (url.endsWith('/tasks') && phase !== 'acknowledged')) {
          active.abort();
          callsAtAbort = onInterruptedPost.mock.calls.length;
        }
        return Response.json({ sessionId: 'B', status: phase === 'queue' ? 'running' : 'idle' });
      });
      const result = await sendPenguinTask(target, {
        ...options, hostFetch, onInterruptedPost, signal: active.signal,
        useNewSession: phase === 'create', queueSessionId: phase === 'queue' ? 'B' : undefined,
      });
      active.abort();
      if (phase === 'acknowledged') expect(result?.ok).toBe(true);
      else expect(result).toBeUndefined();
      const posted = hostFetch.mock.calls.filter(([url]) => url.endsWith('/tasks'));
      expect(posted).toHaveLength(phase === 'preflight' || phase === 'create' ? 0 : 1);
      expect(callsAtAbort).toBe(phase === 'post' || phase === 'queue' ? 1 : 0);
      expect(onInterruptedPost).toHaveBeenCalledTimes(callsAtAbort);
      if (callsAtAbort) expect(onInterruptedPost).toHaveBeenCalledWith('B');
    },
  );

  it('never contacts the host for a browser or a cross-origin embedding, even if bound', async () => {
    const win = { location, parent: { location: { origin: 'https://other.test', href: 'https://other.test/chat/B' } } };
    const hostFetch = vi.fn();
    for (const host of ['browser', 'penguin'] as const) {
      const target = readPenguinTarget({ host, overview, boundSessionId: 'A', win });
      expect(target.available).toBe(false);
      expect(await sendPenguinTask(target, { ...options, hostFetch })).toBeUndefined();
    }
    expect(hostFetch).not.toHaveBeenCalled();
  });

  it('queues on the exact session that reported busy, even after a new-session retry', async () => {
    const win = { location, parent: { location: { ...location, href: 'https://host.test/chat/B' } } };
    const target = readPenguinTarget({ host: 'penguin', overview, win });
    const hostFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/tasks')) {
        return JSON.parse(String(init?.body)).queueIfBusy
          ? Response.json({ sessionId: 'created', queued: true })
          : Response.json({ message: 'busy' }, { status: 409 });
      }
      return Response.json({ sessionId: 'created', status: 'running' });
    });
    const busy = await sendPenguinTask(target, { ...options, hostFetch, useNewSession: true });
    expect(busy).toMatchObject({ reason: 'busy', sessionId: 'created' });
    const result = await sendPenguinTask(target, { ...options, hostFetch, queueSessionId: busy?.sessionId });
    expect(result).toMatchObject({ ok: true, queued: true });
    expect(hostFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/projects/p/agents/agent/sessions', '/api/sessions/created', '/api/sessions/created/tasks',
      '/api/sessions/created', '/api/sessions/created/tasks',
    ]);
  });
});
