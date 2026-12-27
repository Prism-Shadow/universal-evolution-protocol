import { useEffect, useMemo, useReducer, useRef } from 'react';
import { setCanvasDraft, type WorkspaceState } from './canvasState';
import type { Api, Benchmark, Draft } from './contract';
import {
  buildExtractContextSignature,
  pollBenchmarkOnce,
  startBenchmarkPolling,
  type BenchmarkPollController,
  type PollBenchmarkStepResult,
} from './penguinDispatch';

export interface ExtractionTask {
  canvasId: string;
  namespace: string;
  benchmarkId: string;
  targetKey: string;
  contextSignature: string;
}

export function receiveExtraction(draft: Draft, task: ExtractionTask, summary: Benchmark, active: boolean): Draft {
  if (summary.benchmark_id !== task.benchmarkId ||
      (draft.pendingBenchmarkId && draft.pendingBenchmarkId !== task.benchmarkId)) return draft;
  const select = active && draft.pendingBenchmarkId === task.benchmarkId &&
    buildExtractContextSignature(draft, task.namespace) === task.contextSignature;
  return select
    ? { ...draft, benchmark: summary, pendingBenchmarkId: undefined, pendingNoticeBenchmark: undefined }
    : { ...draft, pendingBenchmarkId: undefined, pendingNoticeBenchmark: summary };
}

export function receiveCanvasExtraction(
  workspace: WorkspaceState | null,
  task: ExtractionTask,
  summary: Benchmark,
  targetKey: string,
): WorkspaceState | null {
  if (!workspace || workspace.namespace !== task.namespace) return workspace;
  const canvas = workspace.items.find(item => item.id === task.canvasId);
  if (!canvas) return workspace;
  const active = workspace.currentId === canvas.id && !canvas.expId && !canvas.archived && task.targetKey === targetKey;
  const next = receiveExtraction(canvas.draft, task, summary, active);
  return next === canvas.draft ? workspace : setCanvasDraft(workspace, canvas.id, next);
}

interface Poll {
  task: ExtractionTask;
  status: string;
  running: boolean;
  checking: boolean;
  ready: boolean;
  checkNow: () => Promise<void>;
  stop: () => void;
}

type OnReady = (task: ExtractionTask, summary: Benchmark) => void;

// Each canvas owns its latest task. Closing a panel or inspecting another canvas
// must neither lose that task's snapshot nor lend its ID to a different dispatch.
export function createExtractionPolls(api: Api, onReady: OnReady, update: () => void) {
  const polls = new Map<string, Poll>();
  function discard(canvasId: string) {
    const poll = polls.get(canvasId);
    if (!poll) return;
    polls.delete(canvasId);
    poll.stop();
  }

  function start(task: ExtractionTask, automatic: boolean, initialStatus?: string) {
    const { canvasId, benchmarkId } = task;
    discard(canvasId);
    let controller: BenchmarkPollController | undefined;
    let manual: AbortController | undefined;
    const poll: Poll = {
      task,
      status: initialStatus ?? (automatic ? `正在等待 Penguin 导入题库 ${benchmarkId}…` : `导入题库 ${benchmarkId} 后，请点击「立即检查」。`),
      running: automatic,
      checking: false,
      ready: false,
      checkNow: async () => {
        if (polls.get(canvasId) !== poll || poll.checking || poll.ready) return;
        poll.checking = true;
        update();
        try {
          if (controller) return await controller.checkNow();
          const active = new AbortController();
          manual = active;
          const step = await pollBenchmarkOnce(api, benchmarkId, active.signal);
          if (!active.signal.aborted) onStep(step);
        } finally {
          manual = undefined;
          poll.checking = false;
          if (polls.get(canvasId) === poll) update();
        }
      },
      stop: () => {
        controller?.stop();
        controller = undefined;
        manual?.abort();
        poll.running = false;
        poll.status = `已停止等待题库 ${benchmarkId}（不会取消 Penguin 已在执行的任务）。`;
        if (polls.get(canvasId) === poll) update();
      },
    };
    function onStep(step: PollBenchmarkStepResult) {
      if (polls.get(canvasId) !== poll) return;
      if (step.state === 'ready' || step.state === 'timeout' || step.state === 'auth_error') {
        controller = undefined;
        poll.running = false;
      }
      switch (step.state) {
        case 'waiting':
          poll.status = poll.running
            ? `正在等待 Penguin 导入题库 ${benchmarkId}（尚未就绪）…`
            : `题库 ${benchmarkId} 尚未导入完成（404），请稍后再检查。`;
          break;
        case 'timeout':
          poll.status = `等待 ${benchmarkId} 超时（10 分钟），可点击「立即检查」手动核对。`;
          break;
        case 'auth_error':
          poll.status = step.error;
          break;
        case 'error':
          poll.status = `检查题库失败：${step.error}`;
          break;
        case 'ready':
          poll.ready = true;
          poll.status = `已选中新题库：${step.composition.displayTitle}。请核对实际分组。`;
          onReady(task, step.summary);
          break;
      }
      update();
    }
    polls.set(canvasId, poll);
    if (automatic) controller = startBenchmarkPolling({ api, benchmarkId, onStep });
    update();
  }

  return {
    start,
    discard,
    get(canvasId: string, targetKey: string) {
      const poll = polls.get(canvasId);
      return poll?.task.targetKey === targetKey ? poll : undefined;
    },
    retain(canvasIds: Set<string>) {
      for (const id of polls.keys()) if (!canvasIds.has(id)) discard(id);
    },
  };
}

export type ExtractionPolls = ReturnType<typeof createExtractionPolls>;

export function useExtractionPolls(api: Api, namespace: string | undefined, onReady: OnReady) {
  const latest = useRef(onReady);
  latest.current = onReady;
  const [, update] = useReducer(value => value + 1, 0);
  const polls = useMemo(
    () => createExtractionPolls(api, (task, summary) => latest.current(task, summary), update),
    [api, namespace],
  );
  useEffect(() => () => polls.retain(new Set()), [polls]);
  return polls;
}
