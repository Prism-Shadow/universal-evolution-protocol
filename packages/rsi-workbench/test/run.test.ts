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

  it.each([401, 403, 404])('aborts polling with error when read endpoints return HTTP %d', async (status) => {
    const states: string[] = [];
    const subscribeEvents = vi.fn(async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const api = vi.fn(async () => {
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    });

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_err',
      round: 1,
      runId: 'run_err',
      pollIntervalMs: 10,
      subscribeEvents,
      onEvent: () => {},
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('error');
    });
    stop();
    expect(api.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('aborts without polling when observeOnly progress stream returns 403 or 404', async () => {
    const states: string[] = [];
    const subscribeEvents = vi.fn(async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const api = vi.fn(async () => ({}));

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_obs',
      round: 1,
      runId: 'run_obs',
      observeOnly: true,
      pollIntervalMs: 10,
      subscribeEvents,
      onEvent: () => {},
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('error');
    });
    stop();
    expect(states).not.toContain('polling');
    expect(api).not.toHaveBeenCalled();
  });

  it('retries final syncNow after terminal SSE event until a terminal report arrives', async () => {
    const states: string[] = [];
    const syncedStatuses: string[] = [];
    let reportCalls = 0;

    const subscribeEvents = vi.fn(
      async (
        _path: string,
        _after: string,
        _signal: AbortSignal,
        receive: (id: string, event: string, data: unknown) => void,
      ) => {
        receive('1', 'run.completed', { stage: 'holdout_eval' });
      },
    );

    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/report')) {
        reportCalls += 1;
        if (reportCalls === 1) {
          throw Object.assign(new Error('transient 502'), { status: 502 });
        }
        if (reportCalls === 2) {
          return { exp_id: 'exp_t', round: 1, run_id: 'run_t', status: 'running', runs_per_case: 2, completed: 3 };
        }
        return { exp_id: 'exp_t', round: 1, run_id: 'run_t', status: 'completed', runs_per_case: 2, completed: 4 };
      }
      return { experiment: { exp_id: 'exp_t', source_id: 's1', current_round: 1, status: 'running' } };
    });

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_t',
      round: 1,
      runId: 'run_t',
      backoffBaseMs: 5,
      terminalSyncMaxAttempts: 4,
      subscribeEvents,
      onEvent: () => {},
      onSync: (payload) => {
        if (payload.report?.status) syncedStatuses.push(payload.report.status);
      },
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('closed');
    });
    stop();

    expect(reportCalls).toBe(3);
    expect(syncedStatuses).toContain('completed');
    expect(states.filter((s) => s === 'closed')).toHaveLength(1);
  });

  it('emits error instead of closed when terminal sync retries exhaust', async () => {
    const states: string[] = [];
    let reportCalls = 0;

    const subscribeEvents = vi.fn(
      async (
        _path: string,
        _after: string,
        _signal: AbortSignal,
        receive: (id: string, event: string, data: unknown) => void,
      ) => {
        receive('1', 'run.completed', { stage: 'holdout_eval' });
      },
    );

    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/report')) {
        reportCalls += 1;
        throw Object.assign(new Error('gateway down'), { status: 503 });
      }
      return { experiment: { exp_id: 'exp_fail', source_id: 's1', current_round: 1, status: 'running' } };
    });

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_fail',
      round: 1,
      runId: 'run_fail',
      backoffBaseMs: 5,
      terminalSyncMaxAttempts: 3,
      subscribeEvents,
      onEvent: () => {},
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('error');
    });
    stop();

    expect(reportCalls).toBe(3);
    expect(states).not.toContain('closed');
  });

  it('closes cleanly in observeOnly mode on terminal SSE event without hitting read endpoints', async () => {
    const states: string[] = [];
    const seen: RunEventItem[] = [];
    const subscribeEvents = vi.fn(
      async (
        path: string,
        _after: string,
        _signal: AbortSignal,
        receive: (id: string, event: string, data: unknown) => void,
      ) => {
        expect(path).toBe('/runs/run_obs_ok/progress');
        receive('1', 'run.completed', { stage: 'holdout_eval' });
      },
    );
    const api = vi.fn(async () => ({}));

    const stop = startRunStream({
      api: api as never,
      expId: 'exp_obs_ok',
      round: 1,
      runId: 'run_obs_ok',
      observeOnly: true,
      subscribeEvents,
      onEvent: (ev) => seen.push(ev),
      onSync: () => {},
      onConnectionChange: (s) => states.push(s),
    });

    await vi.waitFor(() => {
      expect(states.at(-1)).toBe('closed');
    });
    stop();

    expect(seen.map((e) => e.event)).toEqual(['run.completed']);
    expect(api).not.toHaveBeenCalled();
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
