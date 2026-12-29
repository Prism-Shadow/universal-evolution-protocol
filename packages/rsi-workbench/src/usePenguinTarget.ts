import { useEffect, useReducer } from 'react';
import type { Overview } from './contract';
import {
  createAndDispatchSession,
  dispatchToExistingSession,
  extractHostContext,
  isValidTargetSessionId,
  resolveTargetSession,
  shouldUpdateBoundSession,
  type DispatchOutcome,
  type HostFetch,
  type WindowLike,
} from './penguinDispatch';

interface TargetOptions {
  host: 'penguin' | 'browser';
  overview?: Pick<Overview, 'namespace' | 'session'> | null;
  boundSessionId?: string;
  win?: WindowLike | null;
}

export function readPenguinTarget(options: TargetOptions) {
  const supplied = options.overview?.session.host_session_id;
  const boundSessionId = options.host === 'penguin' && isValidTargetSessionId(supplied)
    ? supplied : options.boundSessionId;
  const resolution = resolveTargetSession({...options, boundSessionId});
  const context = extractHostContext(options.overview, null, options.win);
  const available = options.host === 'penguin' && !resolution.crossOrigin && resolution.mode !== 'unavailable';
  const canCreate = Boolean(available && context.projectId && context.agentId);
  // An explicit binding and a dock showing the same chat have different lifetimes.
  const key = JSON.stringify([
    options.host, options.overview?.namespace, context, resolution.mode,
    resolution.sessionId, resolution.parentSessionId, resolution.crossOrigin,
  ]);
  return {
    key, resolution, context, available, canCreate,
    isCurrent: (): boolean => readPenguinTarget(options).key === key,
  };
}

export function usePenguinTarget(options: TargetOptions) {
  const { host, boundSessionId, win, overview } = options;
  const target = readPenguinTarget(options);
  const [, update] = useReducer(value => value + 1, 0);

  useEffect(() => {
    if (host !== 'penguin' || win !== undefined || typeof window === 'undefined') return;
    const sync = () => {
      if (readPenguinTarget({ host, boundSessionId, overview }).key !== target.key) update();
    };
    window.addEventListener('focus', sync);
    window.addEventListener('pointerdown', sync, true);
    document.addEventListener('visibilitychange', sync);
    let parentWin: Window | null = null;
    try {
      if (window.parent && window.parent !== window && window.parent.location.origin === window.location.origin) {
        parentWin = window.parent;
        parentWin.addEventListener('popstate', sync);
        parentWin.addEventListener('hashchange', sync);
      }
    } catch {}
    const timer = window.setInterval(sync, 500);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('pointerdown', sync, true);
      document.removeEventListener('visibilitychange', sync);
      try {
        parentWin?.removeEventListener('popstate', sync);
        parentWin?.removeEventListener('hashchange', sync);
      } catch {}
      window.clearInterval(timer);
    };
  }, [host, boundSessionId, win, overview, target.key]);

  return target;
}

export async function sendPenguinTask(
  target: ReturnType<typeof readPenguinTarget>,
  options: {
    prompt: string;
    title: string;
    signal: AbortSignal;
    useNewSession: boolean;
    requireMatchingContext?: boolean;
    queueSessionId?: string;
    onInterruptedPost?: (sessionId: string) => void;
    onBoundSessionChange?: (sessionId: string) => void;
    hostFetch?: HostFetch;
  },
): Promise<DispatchOutcome | undefined> {
  const { context, resolution } = target;
  const { signal, prompt, title, queueSessionId, onInterruptedPost } = options;
  const current = () => !signal.aborted && target.isCurrent();
  if (!current() || !target.available) return;
  const sessionId = queueSessionId ?? (options.useNewSession ? undefined : resolution.sessionId);
  if (!sessionId && !options.useNewSession) {
    return { ok: false, reason: 'missing_context', error: '未绑定当前会话。请复制任务单或明确选择新建会话。' };
  }
  // The parent can change while GET /sessions/:id or POST /sessions is in flight.
  let interrupted: (() => void) | undefined;
  const hostFetch: HostFetch = async (url, init) => {
    if (!current()) throw new DOMException('投递目标已切换', 'AbortError');
    // Aborting a request cannot retract a task the host may already have accepted.
    if (onInterruptedPost && init?.method === 'POST' && url.endsWith('/tasks')) {
      // The POST can address a newly created chat instead of the original dock.
      const postedId = decodeURIComponent(url.split('/').at(-2)!);
      interrupted = () => onInterruptedPost(postedId);
      signal.addEventListener('abort', interrupted, { once: true });
    }
    const res = await (options.hostFetch ?? globalThis.fetch)(url, { ...init, redirect: 'error' });
    if (options.requireMatchingContext && res.ok && init?.method === 'GET') {
      const body = await res.clone().json();
      const session = body?.session ?? body;
      if (!context.projectId || !context.agentId || session?.projectId !== context.projectId ||
          session?.agentId !== context.agentId) throw new Error('当前项目或 Agent 已变化，请重新绑定。');
    }
    return res;
  };
  const common = { signal, prompt, hostFetch, apiBase: context.apiBase };
  const result = sessionId
    ? await dispatchToExistingSession({ ...common, sessionId, queueIfBusy: Boolean(queueSessionId), overviewProjectId: context.projectId })
    : await createAndDispatchSession({ ...common, title, projectId: context.projectId, agentId: context.agentId });
  if (interrupted) signal.removeEventListener('abort', interrupted);
  if (!current()) {
    if (!signal.aborted) interrupted?.();
    return;
  }
  const createdNew = !sessionId || sessionId !== resolution.sessionId;
  if (result.ok && shouldUpdateBoundSession(resolution, createdNew, result.sessionId)) {
    options.onBoundSessionChange?.(result.sessionId);
  }
  return result;
}
