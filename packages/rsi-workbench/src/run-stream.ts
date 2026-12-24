import { events as defaultEvents } from './client';
import type { Api } from './contract';
import type { ExperimentDetail, RunEventItem, StreamConnectionState, VerificationReport } from './engine-types';

export type SubscribeEventsFn = (
  path: string,
  after: string,
  signal: AbortSignal,
  receive: (id: string, event: string, data: unknown) => void,
) => Promise<void>;

export const TERMINAL_RUN_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled']);
export const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function mergeRunEvents(
  history: readonly RunEventItem[],
  live: readonly RunEventItem[],
): RunEventItem[] {
  const byKey = new Map<string, RunEventItem>();
  for (const item of history) {
    byKey.set(`${item.run_id}:${item.seq}`, item);
  }
  for (const item of live) {
    byKey.set(`${item.run_id}:${item.seq}`, item);
  }
  return [...byKey.values()].sort((a, b) => a.seq - b.seq);
}

export function normalizeSseEvent(
  runId: string,
  id: string,
  event: string,
  rawData: unknown,
  fallbackSeq: number,
  currentStage?: string,
): RunEventItem {
  const data = rawData && typeof rawData === 'object' ? (rawData as Record<string, unknown>) : {};
  const parsedSeq = /^\d+$/.test(id.trim()) ? Number(id.trim()) : fallbackSeq;
  const stage = typeof data.stage === 'string' ? data.stage : currentStage;
  return {
    run_id: runId,
    seq: parsedSeq,
    ts: typeof data.ts === 'string' ? data.ts : new Date().toISOString(),
    event,
    ...(stage ? { stage } : {}),
    ...(typeof data.side === 'string' ? { side: data.side } : {}),
    ...(typeof data.attempt === 'number' && Number.isInteger(data.attempt)
      ? { attempt: data.attempt }
      : {}),
    ...(typeof data.case_id === 'string' ? { case_id: data.case_id } : {}),
    ...(typeof data.score === 'number' ? { score: data.score } : {}),
    ...(typeof data.code === 'string' ? { code: data.code } : {}),
    ...(typeof data.gate_status === 'string' ? { gate_status: data.gate_status } : {}),
    ...(typeof data.proof_sha256 === 'string' ? { proof_sha256: data.proof_sha256 } : {}),
    ...(typeof data.round_status === 'string' ? { round_status: data.round_status } : {}),
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
  };
}

export function describeRunEvent(item: RunEventItem): string {
  const stageNames: Record<string, string> = {
    diagnose_eval: '测量原版',
    diagnose: '诊断问题',
    propose: '生成与验证候选',
    holdout_eval: '检查测试集',
  };
  const stageTitle = item.stage ? (stageNames[item.stage] ?? item.stage) : '实验';
  const sideLabel =
    item.side === 'candidate' ? (item.attempt ? `候选 V${item.attempt}` : '候选') : '原版';

  switch (item.event) {
    case 'run.started':
      return item.stage === 'auto' ? '启动本轮验证' : '启动阶段运行';
    case 'stage.started':
      return `开始${stageTitle}${item.attempt ? ` · V${item.attempt}` : ''}`;
    case 'diagnostic.retry':
      return '训练集未通过，重新归因并纠错';
    case 'model.retry':
      return '重试模型请求';
    case 'model.call':
      return '已记录模型请求';
    case 'trial.recorded':
      return '已记录一次执行';
    case 'case.completed':
      return item.case_id
        ? `${sideLabel} · 完成 ${item.case_id}${item.score != null ? ` (${item.score} 分)` : ''}`
        : `${sideLabel} · 完成一题`;
    case 'stage.completed':
      return `${stageTitle}完成`;
    case 'run.pause_requested':
      return '正在等待已派发任务收尾后暂停';
    case 'run.paused':
      return '已暂停验证';
    case 'run.resumed':
      return '已继续验证';
    case 'run.cancelled':
      return '已结束本轮验证';
    case 'proof.issued':
      return '已生成验证凭证';
    case 'run.completed':
      return '本轮验证运行完成';
    case 'run.failed':
      return item.code === 'run_paused' ? '已暂停运行' : '运行失败';
    default:
      return item.event;
  }
}

export interface RunStreamControllerOptions {
  api: Api;
  expId: string;
  round: number;
  runId: string;
  initialLastSeq?: string;
  observeOnly?: boolean;
  subscribeEvents?: SubscribeEventsFn;
  debounceMs?: number;
  pollIntervalMs?: number;
  backoffBaseMs?: number;
  onEvent: (event: RunEventItem) => void;
  onSync: (payload: { experiment?: ExperimentDetail; report?: VerificationReport }) => void;
  onConnectionChange: (state: StreamConnectionState, note?: string) => void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getHttpStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error) {
    const s = (error as { status?: unknown }).status;
    return typeof s === 'number' ? s : undefined;
  }
  return undefined;
}

export function startRunStream(opts: RunStreamControllerOptions): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const subscribe = opts.subscribeEvents ?? defaultEvents;
  const debounceMs = opts.debounceMs ?? 150;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const backoffBaseMs = opts.backoffBaseMs ?? 500;

  let lastSeq = opts.initialLastSeq ?? '';
  let fallbackSeq = Number(lastSeq || '0') || 0;
  let currentStage: string | undefined;
  let terminal = false;
  let useProgressPath = Boolean(opts.observeOnly);
  let debounceTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let refreshInFlight: Promise<boolean> | null = null;
  let pendingRefreshAfter = false;
  const seenKeys = new Set<string>();

  if (lastSeq && /^\d+$/.test(lastSeq)) {
    for (let s = 1; s <= Number(lastSeq); s += 1) {
      seenKeys.add(`${opts.runId}:${s}`);
    }
  }

  const clearDebounce = () => {
    if (debounceTimer !== undefined) {
      globalThis.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  };

  async function syncNow(): Promise<boolean> {
    if (signal.aborted) return true;
    if (refreshInFlight) {
      pendingRefreshAfter = true;
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      try {
        const expPath = `/experiments/${encodeURIComponent(opts.expId)}`;
        const reportPath = `${expPath}/rounds/${opts.round}/report`;
        const [expRes, reportRes] = await Promise.all([
          opts.api<{ experiment?: ExperimentDetail }>(expPath, undefined, signal).catch(() => null),
          opts.api<VerificationReport>(reportPath, undefined, signal).catch(() => null),
        ]);
        if (signal.aborted) return true;
        if (expRes?.experiment || reportRes) {
          opts.onSync({
            ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
            ...(reportRes ? { report: reportRes } : {}),
          });
        }
        const status = reportRes?.status ?? expRes?.experiment?.latest_run?.status;
        if (status && TERMINAL_RUN_STATUSES.has(status)) {
          terminal = true;
          return true;
        }
        return false;
      } finally {
        refreshInFlight = null;
        if (pendingRefreshAfter && !signal.aborted) {
          pendingRefreshAfter = false;
          void syncNow();
        }
      }
    })();
    return refreshInFlight;
  }

  function scheduleSync() {
    if (signal.aborted) return;
    if (debounceTimer !== undefined) return;
    debounceTimer = globalThis.setTimeout(() => {
      debounceTimer = undefined;
      void syncNow();
    }, debounceMs);
  }

  async function pollLoop(note: string) {
    opts.onConnectionChange('polling', note);
    while (!signal.aborted && !terminal) {
      const done = await syncNow();
      if (done || signal.aborted) break;
      await sleep(pollIntervalMs, signal);
    }
    if (!signal.aborted && terminal) {
      opts.onConnectionChange('closed');
    }
  }

  async function runLoop() {
    let retryCount = 0;

    while (!signal.aborted && !terminal) {
      const streamPath = useProgressPath
        ? `/runs/${encodeURIComponent(opts.runId)}/progress`
        : `/runs/${encodeURIComponent(opts.runId)}/events`;

      opts.onConnectionChange(retryCount === 0 ? 'connecting' : 'reconnecting');

      try {
        await subscribe(streamPath, lastSeq, signal, (id, event, data) => {
          if (signal.aborted) return;
          retryCount = 0;
          opts.onConnectionChange('live');

          fallbackSeq += 1;
          const item = normalizeSseEvent(opts.runId, id, event, data, fallbackSeq, currentStage);
          if (item.stage) currentStage = item.stage;
          const key = `${opts.runId}:${item.seq}`;
          if (seenKeys.has(key)) return;
          seenKeys.add(key);

          if (/^\d+$/.test(id.trim())) {
            const numeric = Number(id.trim());
            if (!lastSeq || numeric > Number(lastSeq)) {
              lastSeq = id.trim();
            }
          } else {
            lastSeq = String(item.seq);
          }

          opts.onEvent(item);

          if (TERMINAL_RUN_EVENTS.has(item.event)) {
            terminal = true;
            clearDebounce();
            void syncNow();
            return;
          }
          if (
            item.event === 'stage.started' ||
            item.event === 'stage.completed' ||
            item.event === 'run.pause_requested' ||
            item.event === 'run.paused' ||
            item.event === 'run.resumed'
          ) {
            clearDebounce();
            void syncNow();
            return;
          }
          if (
            item.event === 'trial.recorded' ||
            item.event === 'case.completed' ||
            item.event === 'model.retry' ||
            item.event === 'diagnostic.retry' ||
            item.event === 'proof.issued'
          ) {
            scheduleSync();
          }
        });

        if (signal.aborted || terminal) break;
        const done = await syncNow();
        if (done || signal.aborted) break;
      } catch (err) {
        if (signal.aborted) break;
        const status = getHttpStatus(err);
        if (status === 401) {
          opts.onConnectionChange('error', '认证已失效，请重新打开工作台。');
          break;
        }
        if (status === 403 && !useProgressPath) {
          useProgressPath = true;
          continue;
        }
        if (status === 403 || status === 404) {
          await pollLoop(
            status === 404 && useProgressPath
              ? '当前桥接暂未开放摘要事件流，已切换为定时轮询同步。'
              : '事件流受限，已切换为定时轮询同步。',
          );
          break;
        }
        const done = await syncNow();
        if (done || signal.aborted) break;
      }

      if (signal.aborted || terminal) break;
      retryCount += 1;
      const delay = Math.min(8000, backoffBaseMs * 2 ** Math.min(4, retryCount - 1));
      opts.onConnectionChange('reconnecting', '连接中断，正在携带断点序号重连…');
      await sleep(delay, signal);
    }

    clearDebounce();
    if (!signal.aborted && terminal) {
      opts.onConnectionChange('closed');
    }
  }

  void runLoop();

  return () => {
    clearDebounce();
    controller.abort();
  };
}
