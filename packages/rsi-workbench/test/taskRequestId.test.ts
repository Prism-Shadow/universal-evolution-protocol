import { afterEach, expect, it, vi } from 'vitest';
import {
  buildExtractionBrief,
  buildTroubleshootingBrief,
  createAndDispatchSession,
  dispatchToExistingSession,
} from '../src/penguinDispatch';

afterEach(() => { vi.unstubAllGlobals(); });

it('uses one fresh request ID per explicit send, including a lost receipt, a retry and a queued task', async () => {
  let sequence = 0;
  const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(++sequence));
  vi.stubGlobal('crypto', { getRandomValues });
  const prompt = buildExtractionBrief({ targetLabel: 'Review', benchmarkId: 'bench-a', sessions: [] });
  let attempts = 0;
  const hostFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/tasks') && ++attempts === 1) throw new TypeError('Lost receipt');
    return Response.json({ sessionId: 'A', status: 'running', queued: init?.method === 'POST' });
  });
  const send = () => dispatchToExistingSession({ sessionId: 'A', prompt, queueIfBusy: true, hostFetch });
  expect((await send()).ok).toBe(false);
  expect(hostFetch).toHaveBeenCalledTimes(2);
  expect((await send()).ok).toBe(true);
  expect(getRandomValues).toHaveBeenCalledTimes(2);
  const posts = hostFetch.mock.calls.filter(([url]) => url.endsWith('/tasks'));
  expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(
    ['01', '02'].map(byte => ({
      clientRequestId: byte.repeat(16), queueIfBusy: true, input: [{ type: 'text', text: prompt }],
    })),
  );
});

it('adds the ID only to the diagnostic task, leaving session creation, title and preview intact', async () => {
  const prompt = buildTroubleshootingBrief({ operation: '扫描历史会话' });
  const hostFetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ sessionId: 'new-chat' }));
  const result = await createAndDispatchSession({ projectId: 'p', agentId: 'a', title: '排查', prompt, hostFetch });
  expect(result.ok).toBe(true);
  expect(hostFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    {}, { title: '排查' },
    { clientRequestId: expect.stringMatching(/^[0-9a-f]{32}$/), input: [{ type: 'text', text: prompt }] },
  ]);
});

it('keeps the original task body when Web Crypto is unavailable', async () => {
  vi.stubGlobal('crypto', undefined);
  const hostFetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ sessionId: 'A' }));
  expect((await dispatchToExistingSession({ sessionId: 'A', prompt: 'test', hostFetch })).ok).toBe(true);
  expect(JSON.parse(String(hostFetch.mock.calls[1]?.[1]?.body))).toEqual({ input: [{ type: 'text', text: 'test' }] });
});
