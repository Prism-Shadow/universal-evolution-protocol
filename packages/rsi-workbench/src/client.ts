import type { Api } from './contract';

export function endpoint(pathname: string) {
  return /\/workbenches\/[^/]+\/ui\//.test(pathname)
    ? { host: 'penguin', base: '../api/workbench' } as const
    : { host: 'browser', base: './api/main/workbench' } as const;
}
const { base, host } = endpoint(globalThis.location?.pathname ?? '');
export { host };
const clientId = crypto.randomUUID();
const page = Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join('');

async function request(path: string, init: RequestInit) {
  const response = await fetch(base + path, {
    ...init,
    headers: { 'x-uep-client': clientId, ...(path.startsWith('/projects') && { 'x-uep-page': page }), ...init.headers },
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null))?.error;
    const fallback = response.status === 401 ? '需要重新连接，请从本机入口重新打开工作台。' : `请求失败 (${response.status})`;
    throw Object.assign(new Error(detail?.message || fallback), { status: response.status, code: detail?.code });
  }
  return response;
}

export const api: Api = async (path, body, signal) => {
  const timeout = AbortSignal.timeout(90_000);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await request(path, body === undefined ? { signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    keepalive: path === '/stack/release',
  });
  return response.status === 204 ? null : response.json();
};

export async function connectLocal() {
  // /stack/up can acquire a lease before this disconnected page starts its
  // heartbeat loop. A successful reconnect reloads with a different page ID.
  const connecting = { clientId: crypto.randomUUID() };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void api('/stack/release', connecting).catch(() => {});
  };
  globalThis.window?.addEventListener('pagehide', release);
  try {
    await api('/stack/up', connecting);
    await api('/connection/use-local', {});
  } finally {
    globalThis.window?.removeEventListener('pagehide', release);
    release();
  }
}

export interface LeaseController {
  setActive: (active: boolean) => void;
  dispose: () => void;
}

export interface MaintainLeaseOptions {
  send?: Api;
  hostType?: 'penguin' | 'browser';
  initiallyActive?: boolean;
  intervalMs?: number;
  win?: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setInterval' | 'clearInterval'>;
  doc?: Pick<Document, 'readyState'>;
}

export function shouldMaintainLocalLease(
  hostType: 'penguin' | 'browser',
  session?: Record<string, unknown> | null,
): boolean {
  if (hostType === 'browser') {
    if (!session) return true;
    if (session.connected === false) return false;
    if (['saved', 'env'].includes(String(session.source))) return false;
    return true;
  }
  return Boolean(session && session.connected === true && session.source === 'local_handoff');
}

export function maintainLease(options: MaintainLeaseOptions = {}): LeaseController {
  const send = options.send ?? api;
  const leaseHost = options.hostType ?? host;
  const intervalMs = options.intervalMs ?? 10_000;
  const win = options.win ?? window;
  const doc = options.doc ?? document;

  let active = options.initiallyActive ?? (leaseHost === 'browser');
  let timer: number | undefined;
  let authFailed = false;
  let disposed = false;
  let pageShown: boolean | undefined;

  const clearTimer = (release = false) => {
    if (timer !== undefined) {
      win.clearInterval(timer);
      timer = undefined;
      if (release) void send('/stack/release', { clientId }).catch(() => {});
    }
  };

  const beat = () => {
    if (disposed || !active || authFailed) return;
    const loop = timer;
    void send('/stack/heartbeat', { clientId }).catch((err: unknown) => {
      if (timer !== loop) return;
      const status =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status?: unknown }).status
          : undefined;
      if (status === 401 || status === 403) {
        authFailed = true;
        clearTimer();
      }
    });
  };

  const startLoop = () => {
    // readyState stays complete in the back/forward cache after pagehide.
    const shown = pageShown ?? (doc.readyState === 'complete');
    if (disposed || !active || authFailed || !shown) return;
    clearTimer();
    timer = win.setInterval(beat, intervalMs);
    beat();
  };

  const onPageShow = () => {
    pageShown = true;
    startLoop();
  };

  const onPageHide = () => {
    pageShown = false;
    clearTimer(true);
  };

  win.addEventListener('pageshow', onPageShow);
  win.addEventListener('pagehide', onPageHide);

  startLoop();

  return {
    setActive(next: boolean) {
      if (disposed) return;
      if (next === active) return;
      active = next;
      if (!active) {
        clearTimer(true);
        return;
      }
      authFailed = false;
      startLoop();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      clearTimer(true);
      win.removeEventListener('pageshow', onPageShow);
      win.removeEventListener('pagehide', onPageHide);
    },
  };
}

export async function events(path: string, after: string, signal: AbortSignal,
  receive: (id: string, event: string, data: unknown) => void) {
  const response = await request(path, { signal, headers: {
    Accept: 'text/event-stream', ...(after && { 'Last-Event-ID': after }),
  } });
  if (!response.body) throw new Error('事件流不可用');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (pending + value).split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) {
        const lines = frame.split(/\r?\n/);
        const field = (key: string) => lines.filter(line => line.startsWith(key + ':'))
          .map(line => line.slice(key.length + 1).replace(/^ /, '')).join('\n');
        const data = field('data');
        if (data && !signal.aborted) receive(field('id'), field('event') || 'message', JSON.parse(data));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
