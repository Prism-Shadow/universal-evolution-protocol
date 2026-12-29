import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

export type ScanTarget = 'agent' | 'adapter' | 'skill' | 'sessions' | 'bench';
export type ScanNode = ScanTarget;

export interface ScanFrame {
  target: ScanTarget;
  node: ScanNode;
  ready: boolean;
  count?: number;
  progress?: { completed: number; total: number };
}

export interface ScanResult {
  count: number;
  reveal?: () => void;
}

// Keep the original beats, but each confirmation owns just its own beat.
const duration = {agent:1300, adapter:1040, skill:1400, sessions:1400, bench:2090};
export function startScan(target: ScanTarget, quiet: boolean, paint: (frame: ScanFrame | null) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let node: ScanNode = !quiet && target === 'bench' ? 'sessions' : target;
  let result: ScanResult | undefined;
  let progress: ScanFrame['progress'];
  let reached = quiet;

  function show(next: ScanNode) {
    node = next;
    const current = progress ?? (result && target === 'sessions' ? { completed: result.count, total: result.count } : undefined);
    paint({ target, node, ready: !!result, ...(node === target && current ? { progress: current } : {}) });
  }

  function cancel() {
    if (signal.aborted) return;
    timers.forEach(clearTimeout);
    controller.abort();
    paint(null);
  }

  function reveal() {
    if (signal.aborted || !result) return;
    cancel();
    result.reveal?.();
  }

  function settle() {
    reached = true;
    if (!result) return;
    if (quiet) return reveal();
    paint({ target, node: target, ready: true, count: result.count });
    timers.push(setTimeout(reveal, 420));
  }

  show(node);
  if (!quiet) {
    if (target === 'bench') {
      timers.push(setTimeout(() => show('bench'), 690));
    }
    timers.push(setTimeout(settle, duration[target]));
  }

  return {
    signal, cancel, reveal,
    progress(completed: number, total: number) {
      if (signal.aborted || result) return;
      progress = { completed, total };
      if (node === target) show(node);
    },
    resolve(value: ScanResult | undefined) {
      if (signal.aborted) return;
      if (!value) return cancel();
      result = value;
      if (reached) settle();
      else show(node);
    },
  };
}

export function scanText(frame: ScanFrame, showProgress = true): string {
  const { node, target, count, progress } = frame;
  if (target === 'agent') return count === undefined ? '确认所选来源' : '已选择 Agent';
  if (target === 'adapter') return count === undefined ? '检查连接与权限' : '连接器已就绪';
  if (count !== undefined) {
    if (target === 'bench') return `已生成 ${count} 道题`;
    if (target === 'sessions') return count ? `已读取 ${count} 条会话` : '没有历史会话';
    return count ? `找到 ${count} 个 Skill` : '暂无可用 Skill';
  }
  if (target === 'bench') return node === 'sessions' ? '整理会话任务' : '生成训练集与测试集';
  if (node === 'skill' && progress?.total) {
    return showProgress ? `扫描 Skill · ${progress.completed} / ${progress.total}` : '扫描 Skill';
  }
  return node === 'skill' ? '扫描所选来源的 Skill' : '扫描历史会话';
}

type Read = (signal: AbortSignal, progress: (completed: number, total: number) => void) => Promise<ScanResult | undefined>;

export function useDiscovery(
  canvasId: string | undefined,
  quiet: boolean,
) {
  const [frame, setFrame] = useState<ScanFrame | null>(null);
  const current = useRef<ReturnType<typeof startScan> | null>(null);
  const cancel = useCallback(() => current.current?.cancel(), []);
  useLayoutEffect(() => cancel, [canvasId, cancel]);

  const run = useCallback(async (target: ScanTarget, read: Read) => {
    cancel();
    const scan = startScan(target, quiet, next => {
      if (!next) current.current = null;
      setFrame(next);
    });
    current.current = scan;
    try {
      scan.resolve(await read(scan.signal, scan.progress));
    } catch (error) {
      if (scan.signal.aborted) return;
      scan.cancel();
      throw error;
    }
  }, [cancel, quiet]);

  return useMemo(() => ({
    canvasId, frame, run, cancel, reveal: () => current.current?.reveal(),
  }), [canvasId, frame, run, cancel]);
}

export const DiscoveryContext = createContext<ReturnType<typeof useDiscovery> | null>(null);
