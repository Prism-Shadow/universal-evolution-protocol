import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Api } from '../src/contract';
import { readEngineRound } from '../src/Engine';
import EngineDashboard from '../src/engine-dashboard';
import { parseSession } from '../src/engine-metrics';

const experiment = { exp_id: 'exp/a', source_id: 'local', name: '示例', current_round: 2, status: 'completed' };
const report = { exp_id: 'exp/a', round: 1, status: 'completed', runs_per_case: 2, completed: 4 };
const unavailable = Object.assign(new Error('暂时无法访问服务'), { status: 503 });

it.each(['detail', 'report'])('recovers a failed %s read without replaying a write or changing rounds', async field => {
  const api = vi.fn();
  const signal = new AbortController().signal;
  if (field === 'detail') api.mockRejectedValueOnce(unavailable).mockResolvedValueOnce(report);
  else api.mockResolvedValueOnce({ experiment }).mockRejectedValueOnce(unavailable);
  api.mockResolvedValueOnce({ events: [] });
  const first = await readEngineRound(api, experiment, 1, signal);
  expect(first?.error).toMatchObject({ field, expId: 'exp/a', round: 1, message: unavailable.message });
  expect(field === 'detail' ? first?.report : first?.detail).toEqual(field === 'detail' ? report : experiment);

  api.mockResolvedValueOnce({ experiment }).mockResolvedValueOnce(report).mockRejectedValueOnce(unavailable);
  const retried = await readEngineRound(api, experiment, 1, signal);
  expect(retried).toMatchObject({ detail: experiment, report, error: null });
  const reads = ['/experiments/exp%2Fa', '/experiments/exp%2Fa/rounds/1/report', '/experiments/exp%2Fa/rounds/1/timeline'];
  expect(api.mock.calls).toEqual([...reads, ...reads].map(path => [path, undefined, signal]));
});

it('does not require a report for an unstarted plan, but surfaces an unavailable historical report', async () => {
  const plan = { ...experiment, status: 'ready' };
  const api: Api = async path => {
    if (path.endsWith('/report')) throw unavailable;
    return (path.endsWith('/timeline') ? { events: [] } : { experiment: plan }) as never;
  };
  const signal = new AbortController().signal;
  expect((await readEngineRound(api, plan, 2, signal))?.error).toBeNull();
  expect((await readEngineRound(api, plan, 1, signal))?.error).toMatchObject({ field: 'report', round: 1 });
});

it('discards a late error when the selected round has already changed', async () => {
  const controller = new AbortController();
  const api = vi.fn().mockResolvedValueOnce({ experiment }).mockRejectedValueOnce(unavailable).mockResolvedValueOnce({});
  const read = readEngineRound(api, experiment, 1, controller.signal);
  controller.abort();
  expect(await read).toBeUndefined();
});

it('does not present a failed round read as still loading', () => {
  const render = (readFailed: boolean) => renderToStaticMarkup(<EngineDashboard
    api={vi.fn()} session={parseSession({})} experiment={experiment} report={null} readFailed={readFailed}
    events={[]} connectionState="idle" observeOnly={false} onSync={vi.fn()} onRefresh={vi.fn()}
  />);
  expect(render(false)).toContain('正在读取');
  expect(render(true)).not.toContain('正在读取');
});
