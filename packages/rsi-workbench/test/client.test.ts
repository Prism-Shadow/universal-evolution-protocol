import { afterEach, expect, it, vi } from 'vitest';
import { api, connectLocal, endpoint, events, maintainLease, shouldMaintainLocalLease } from '../src/client';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it('keeps Penguin and ticket sessions on their own bridge', () => {
  expect(endpoint('/workbenches/rsi-experiment/ui/index.html').base).toBe('../api/workbench');
  expect(endpoint('/workbench/page/').base).toBe('./api/main/workbench');
});
it('does not fall back to syncing state after an expired grant', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetch);
  await expect(api('/canvas/overview')).rejects.toMatchObject({ status: 401 });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('resumes the right stream and buffers fragmented events', async () => {
  const body = new ReadableStream({ start(controller) {
    for (const part of [': ping\n\nid: 42\r\nevent: trial.', 'recorded\r\ndata: {"round":1}\r\n', '\r\n']) {
      controller.enqueue(new TextEncoder().encode(part));
    }
    controller.close();
  } });
  const fetch = vi.fn(async () => new Response(body));
  vi.stubGlobal('fetch', fetch);
  const receive = vi.fn();
  await events('/runs/r/events', '41', new AbortController().signal, receive);
  expect(fetch).toHaveBeenCalledWith('./api/main/workbench/runs/r/events', expect.objectContaining({
    headers: expect.objectContaining({ 'Last-Event-ID': '41' }),
  }));
  expect(receive.mock.calls).toEqual([['42', 'trial.recorded', { round: 1 }]]);
});

function createFakeWindow() {
  const listeners = new Map<string, Set<() => void>>();
  let nextId = 1;
  const timers = new Map<number, () => void>();
  return {
    timers,
    emit(type: 'pageshow' | 'pagehide') {
      for (const fn of listeners.get(type) ?? []) fn();
    },
    tick() {
      for (const fn of [...timers.values()]) fn();
    },
    win: {
      addEventListener(type: string, fn: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
      setInterval(fn: () => void) {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      },
      clearInterval(id: number | undefined) {
        if (id !== undefined) timers.delete(id);
      },
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener' | 'setInterval' | 'clearInterval'>,
  };
}

it('gates local lease heartbeats by host and session source', () => {
  expect(shouldMaintainLocalLease('browser')).toBe(true);
  expect(shouldMaintainLocalLease('browser', { connected: false })).toBe(false);
  expect(shouldMaintainLocalLease('browser', { connected: true, source: 'saved' })).toBe(false);
  expect(shouldMaintainLocalLease('penguin', undefined)).toBe(false);
  expect(shouldMaintainLocalLease('penguin', { connected: false, source: 'local_handoff' })).toBe(false);
  expect(shouldMaintainLocalLease('penguin', { connected: true, source: 'saved' })).toBe(false);
  expect(shouldMaintainLocalLease('penguin', { connected: true, source: 'env' })).toBe(false);
  expect(shouldMaintainLocalLease('penguin', { connected: true, source: 'local_handoff' })).toBe(true);
});

it.each(['connected', 'failed', 'closed'])('releases the temporary connection lease when %s', async outcome => {
  const page = createFakeWindow();
  vi.stubGlobal('window', page.win);
  const calls: { path: string; id: string; keepalive?: boolean }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = url.slice(url.indexOf('/workbench/') + '/workbench'.length);
    calls.push({ path, id: JSON.parse(String(init.body)).clientId, keepalive: init.keepalive });
    if (path === '/connection/use-local') {
      if (outcome === 'failed') return Response.json({}, { status: 502 });
      if (outcome === 'closed') {
        page.emit('pagehide');
        expect(calls.at(-1)?.path).toBe('/stack/release');
      }
    }
    return Response.json({ ok: true });
  });
  if (outcome === 'failed') await expect(connectLocal()).rejects.toMatchObject({ status: 502 });
  else await connectLocal();
  page.emit('pagehide');
  expect(calls.map(call => call.path)).toEqual(['/stack/up', '/connection/use-local', '/stack/release']);
  expect(calls[0]!.id).toBeTruthy();
  expect(calls[2]).toMatchObject({ id: calls[0]!.id, keepalive: true });
});

it('releases once on disconnect and does not reactivate a hidden page from a late overview', () => {
  const page = createFakeWindow();
  const send = vi.fn(async () => ({ ok: true }));
  const doc: Pick<Document, 'readyState'> = { readyState: 'loading' };
  const lease = maintainLease({ send: send as never, hostType: 'penguin', win: page.win, doc });
  Object.assign(doc, { readyState: 'complete' });
  lease.setActive(true);
  lease.setActive(false);
  page.emit('pagehide');
  lease.setActive(true);
  expect(page.timers.size).toBe(0);
  expect(send.mock.calls).toEqual([
    ['/stack/heartbeat', expect.any(Object)],
    ['/stack/release', expect.any(Object)],
  ]);
  page.emit('pageshow');
  expect(page.timers.size).toBe(1);
  lease.dispose();
  page.emit('pagehide');
  expect(page.timers.size).toBe(0);
  expect(send.mock.calls.map(args => args.at(0))).toEqual([
    '/stack/heartbeat', '/stack/release', '/stack/heartbeat', '/stack/release',
  ]);
});

it('ignores an old heartbeat failure after restoring a page', async () => {
  const page = createFakeWindow();
  let reject!: (error: Error) => void;
  const delayed = new Promise<never>((_, fail) => { reject = fail; });
  const send = vi.fn(async () => ({ ok: true })).mockReturnValueOnce(delayed);
  const lease = maintainLease({ send: send as never, hostType: 'browser', win: page.win, doc: { readyState: 'complete' } });
  page.emit('pagehide');
  page.emit('pageshow');
  reject(Object.assign(new Error('expired'), { status: 401 }));
  await delayed.catch(() => {});
  expect(page.timers.size).toBe(1);
  lease.dispose();
});

it('starts immediately when document is complete, deduplicates pageshow intervals, and stops on 401/403', async () => {
  const fake = createFakeWindow();
  const send = vi.fn(async () => ({ ok: true }));
  const lease = maintainLease({
    send: send as never,
    hostType: 'browser',
    win: fake.win,
    doc: { readyState: 'complete' },
  });

  // Starts immediately without waiting for pageshow when readyState === 'complete'.
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('/stack/heartbeat', expect.objectContaining({ clientId: expect.any(String) }));
  expect(fake.timers.size).toBe(1);

  // Repeated pageshow clears previous timer before setting a new one (no leaked intervals).
  fake.emit('pageshow');
  fake.emit('pageshow');
  expect(fake.timers.size).toBe(1);
  expect(send).toHaveBeenCalledTimes(3);

  // HTTP 401/403 immediately stops the heartbeat interval.
  send.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
  fake.tick();
  await vi.waitFor(() => {
    expect(fake.timers.size).toBe(0);
  });

  // Penguin session stays idle until activated for connected local_handoff.
  lease.dispose();
  const penguinFake = createFakeWindow();
  const penguinSend = vi.fn(async () => ({ ok: true }));
  const penguinLease = maintainLease({
    send: penguinSend as never,
    hostType: 'penguin',
    win: penguinFake.win,
    doc: { readyState: 'complete' },
  });
  penguinFake.emit('pageshow');
  expect(penguinSend).not.toHaveBeenCalled();
  expect(penguinFake.timers.size).toBe(0);

  penguinLease.setActive(true);
  expect(penguinSend).toHaveBeenCalledTimes(1);
  expect(penguinFake.timers.size).toBe(1);

  penguinLease.setActive(false);
  expect(penguinFake.timers.size).toBe(0);
  penguinLease.dispose();
});
