import { afterEach, expect, it, vi } from 'vitest';
import { api, endpoint, events } from '../src/client';

afterEach(() => { vi.unstubAllGlobals(); });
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
