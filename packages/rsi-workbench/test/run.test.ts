import { describe, expect, it, vi } from 'vitest';
import type { RunEventItem } from '../src/engine-types';
import { describeRunEvent, mergeRunEvents, startRunStream } from '../src/run-stream';

describe('run-stream SSE reconnection, deduplication, and observe degradation', () => {
  it('deduplicates replayed events and reconnects with Last-Event-ID until terminal', async () => {
    const connections: Array<{ path: string; after: string }> = [];
    const seenEvents: RunEventItem[] = [];
    const syncCalls: string[] = [];
    const states: string[] = [];
    let attempt = 0;

    const subscribeEvents = vi.fn(
      async (
        path: string,
        after: string,
        _signal: AbortSignal,
        receive: (id: string, event: string, data: unknown) => void,
      ) => {
        connections.push({ path, after });
        attempt += 1;
        if (attempt === 1) {
          receive('1', 'run.started', { stage: 'auto' });
          receive('2', 'stage.started', { stage: 'diagnose_eval' });
          receive('3', 'trial.recorded', { stage: 'diagnose_eval' });
          // Simulate unexpected stream drop without terminal event
          return;
        }
        // Replayed seq 3 must be deduplicated, seq 4 & 5 processed
        receive('3', 'trial.recorded', { stage: 'diagnose_eval' });
        receive('4', 'case.completed', { stage: 'diagnose_eval', case_id: 'c1', score: 100 });
        receive('5', 'run.completed', { stage: 'holdout_eval' });
      },
    );

    const api = vi.fn(async (path: string) => {
      syncCalls.push(path);
      if (path.endsWith('/report')) {
        return {
          exp_id: 'exp_1',
          round: 1,
          run_id: 'run_1',
          status: attempt >= 2 ? 'completed' : 'running',
          runs_per_case: 2,
          completed: attempt >= 2 ? 4 : 1,
        };
      }
      return {
        experiment: { exp_id: 'exp_1', source_id: 's1', current_round: 1, status: 'running' },
      };
    });

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_1',
      round: 1,
      runId: 'run_1',
      debounceMs: 10,
      backoffBaseMs: 5,
      subscribeEvents,
      onEvent: (ev) => seenEvents.push(ev),
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('closed');
    });
    stop();

    expect(connections).toEqual([
      { path: '/runs/run_1/events', after: '' },
      { path: '/runs/run_1/events', after: '3' },
    ]);
    expect(seenEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(syncCalls.some((p) => p.endsWith('/report'))).toBe(true);
  });

  it('falls back from /events 403 to /progress and then polling when bridge returns 404', async () => {
    const paths: string[] = [];
    const states: string[] = [];
    let pollCount = 0;

    const subscribeEvents = vi.fn(async (path: string) => {
      paths.push(path);
      if (path.endsWith('/events')) {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      }
      throw Object.assign(new Error('not found'), { status: 404 });
    });

    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/report')) {
        pollCount += 1;
        return {
          exp_id: 'exp_2',
          round: 1,
          run_id: 'run_2',
          status: pollCount >= 2 ? 'completed' : 'running',
          runs_per_case: 2,
          completed: pollCount,
        };
      }
      return { experiment: { exp_id: 'exp_2', source_id: 's1', current_round: 1, status: 'running' } };
    });

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_2',
      round: 1,
      runId: 'run_2',
      pollIntervalMs: 10,
      subscribeEvents,
      onEvent: () => {},
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('closed');
    });
    stop();

    expect(paths).toEqual(['/runs/run_2/events', '/runs/run_2/progress']);
    expect(states).toContain('polling');
  });

  it('merges timeline history with live events and formats Chinese descriptions', () => {
    const merged = mergeRunEvents(
      [{ run_id: 'r1', seq: 2, ts: 't2', event: 'stage.started', stage: 'propose', attempt: 1 }],
      [
        { run_id: 'r1', seq: 2, ts: 't2', event: 'stage.started', stage: 'propose', attempt: 1 },
        { run_id: 'r1', seq: 1, ts: 't1', event: 'run.started', stage: 'auto' },
      ],
    );
    expect(merged.map((e) => e.seq)).toEqual([1, 2]);
    expect(describeRunEvent(merged[0]!)).toBe('启动本轮验证');
    expect(describeRunEvent(merged[1]!)).toBe('开始生成与验证候选 · V1');
  });
});
