import type { Api, Benchmark, Draft, Overview, SessionItem } from './contract';
import {
  bankSummary,
  inspectBenchmarkComposition,
  type Bank,
  type BenchmarkComposition,
} from './selection';
import { redactSessionText } from './sessionTasks';

export const FOREGROUND_POLL_MS = 2_500;
export const BACKGROUND_POLL_MS = 10_000;
export const MAX_POLL_MS = 600_000;

export type HostSessionStatus = 'idle' | 'running' | 'compacting';
export type HostApprovalMode = 'allow-all' | 'deny-all' | 'read-only' | 'always-ask';

export interface HostSessionInfo {
  sessionId: string;
  archived?: boolean;
  projectId?: string;
  agentId?: string;
  title?: string;
  status?: HostSessionStatus | string;
  approvalMode?: HostApprovalMode | string;
}

export type HostFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DomElementLike {
  getAttribute(name: string): string | null;
  closest?(selector: string): DomElementLike | null;
  querySelector?(selector: string): DomElementLike | null;
}

export interface ParentDocumentLike {
  querySelector?(selector: string): DomElementLike | null;
}

export interface WindowLocationLike {
  origin: string;
  href: string;
  pathname?: string;
}

export interface WindowLike {
  location: WindowLocationLike;
  frameElement?: DomElementLike | null;
  parent?: {
    location: WindowLocationLike;
    localStorage?: Pick<Storage, 'getItem'>;
    document?: ParentDocumentLike | null;
    postMessage?: (message: unknown, targetOrigin: string) => void;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  } | null;
  document?: {
    documentElement?: {
      getAttribute(name: string): string | null;
    } | null;
  } | null;
}

export interface WorkbenchMountInfo {
  apiBase?: string;
  projectId?: string;
  agentId?: string;
}

export interface HostContext {
  projectId?: string;
  agentId?: string;
  apiBase: string;
}

export interface TargetResolution {
  mode: 'bound' | 'inferred' | 'new_only' | 'unavailable';
  sessionId?: string;
  parentSessionId?: string;
  conflict?: string;
  crossOrigin?: boolean;
}

export interface VerifySessionResult {
  ok: boolean;
  reason?: 'busy' | 'restricted_approval' | 'project_conflict' | 'not_found' | 'unauthorized' | 'forbidden' | 'unavailable';
  status?: number;
  session?: HostSessionInfo;
  error?: string;
}

export interface DispatchOutcome {
  ok: boolean;
  sessionId?: string;
  queued?: boolean;
  session?: HostSessionInfo;
  reason?:
    | 'busy'
    | 'restricted_approval'
    | 'project_conflict'
    | 'missing_context'
    | 'missing_skill'
    | 'unauthorized'
    | 'forbidden'
    | 'not_found'
    | 'unavailable'
    | 'delivery_unknown'
    | 'error';
  status?: number;
  error?: string;
}

export type PollBenchmarkStepResult =
  | { state: 'waiting' }
  | { state: 'timeout' }
  | { state: 'auth_error'; status: number; error: string }
  | { state: 'error'; status?: number; error: string }
  | {
      state: 'ready';
      bank: Bank;
      summary: Benchmark;
      composition: BenchmarkComposition;
    };

export interface BenchmarkPollController {
  checkNow: () => Promise<void>;
  stop: () => void;
}

export function sanitizeSingleLine(raw: unknown, maxLen = 240): string {
  if (typeof raw !== 'string') return '';
  const cleaned = redactSessionText(
    raw
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function sanitizePromptField(raw: unknown, fallback = ''): string {
  const cleaned = sanitizeSingleLine(raw, 240);
  return cleaned || fallback;
}

export function sanitizeDiagnosticError(raw: unknown): string {
  const text = sanitizeSingleLine(
    typeof raw === 'string'
      ? raw.split(/\r?\n\s*at\s+/)[0] ?? raw
      : raw instanceof Error
        ? raw.message
        : String(raw ?? ''),
    220,
  );
  return text || '未知错误';
}

export function presetBenchmarkId(
  skillTargetId?: string,
  now = new Date(),
  randomHex?: string,
): string {
  const rawName = (skillTargetId ?? '')
    .replace(/^skill:/, '')
    .split('#')[0] ?? '';
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'skill';
  const yyyymmdd = now.toISOString().slice(0, 10).replace(/-/g, '');
  let hex = (randomHex ?? '').toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 4);
  if (hex.length < 4) {
    const bytes = new Uint8Array(2);
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      bytes[0] = Math.floor(Math.random() * 256);
      bytes[1] = Math.floor(Math.random() * 256);
    }
    hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  return `bench-${slug}-${yyyymmdd}-${hex}`;
}

function revisionFlag(row: SessionItem) {
  return Number.isSafeInteger(row.stored_revision) && (row.stored_revision ?? 0) > 0 ? ` --revision ${row.stored_revision}` : '';
}

export function buildExtractionBrief(params: {
  targetLabel: string;
  improvementGoal?: string;
  benchmarkId: string;
  sessions: SessionItem[];
}): string {
  const safeTarget = sanitizePromptField(params.targetLabel, '目标 Skill');
  const safeGoal = sanitizePromptField(params.improvementGoal, '未指定');
  const goalEnd = /[。！？.!?…]$/.test(safeGoal) ? '' : '。';
  const safeBenchId = sanitizePromptField(params.benchmarkId, 'bench-skill');
  const sessionList = params.sessions
    .map(s => `${sanitizePromptField(s.source_id, 'source')} / ${sanitizePromptField(s.session_id, 'session')}${revisionFlag(s)}`)
    .join('、');

  return [
    '[use_skills]',
    'skills: uep-benchmark-extract',
    '[/use_skills]',
    `请为 ${safeTarget} 提题。改进目标：${safeGoal}${goalEnd}预设题库 ID：${safeBenchId}。`,
    params.sessions.some(revisionFlag)
      ? `所选会话：${sessionList}。逐条按指定 --revision 读取，版本不可用时停止。`
      : `所选会话：${sessionList}，逐条读取最新内容。`,
    '请按四题规则导入，标明合成测试集并报告实际分组。不要改动当前工作区。',
  ].join('\n');
}

function shellArg(raw: string): string {
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, '');
  return /^[A-Za-z0-9._:/-]+$/.test(clean) ? clean : `'${clean.replace(/'/g, `'\\''`)}'`;
}

export function buildExtractionCliExamples(
  benchmarkId: string,
  sessions: SessionItem[],
): string {
  const lines = sessions.map(
    s =>
      `penguin rsi session read ${shellArg(s.source_id)} ${shellArg(s.session_id)}${revisionFlag(s)} --max-tool-chars 1200 --max-total-chars 80000 --format markdown`,
  );
  lines.push(`# 按四题规则在私有临时目录生成 ${sanitizePromptField(benchmarkId, 'bench-skill')} 后导入：`);
  lines.push('penguin rsi benchmark import <临时目录> --json');
  return lines.join('\n');
}

export function describeStackStatus(overview?: Pick<Overview, 'session'> | null): string {
  const session = overview?.session;
  if (!session || typeof session !== 'object') return 'unknown';
  if (session.connected === false) {
    const code = session.code;
    return typeof code === 'string' && ['l3_unreachable', 'l3_not_configured', 'unauthorized', 'permission_denied'].includes(code)
      ? `disconnected (${code})`
      : 'disconnected';
  }
  if (session.degraded === true) {
    return session.project_interface_only === true ? 'degraded (project_interface_only)' : 'degraded';
  }
  return session.configured === false ? 'unconfigured' : 'connected';
}

// Match the console's source identifier format. A local path is not a source ID.
function diagnosticId(value?: string): string {
  return value && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? sanitizePromptField(value) : '未指定';
}

function diagnosticSummary(status?: number): string {
  if (status === 401) return '需要重新认证';
  if (status === 403) return '权限不足';
  if (status === 404) return '未找到请求的资源';
  if (status === 409) return '请求与当前状态冲突';
  if (status === 429) return '请求过于频繁';
  if (status && status >= 500) return '服务端请求失败';
  return '操作失败，详细错误仅在工作台显示';
}

// Local errors can contain session titles, file contents or questions. The same
// structured brief is used for the preview, clipboard and Penguin task.
export function buildTroubleshootingBrief(params: {
  operation: string;
  driver?: string;
  sourceId?: string;
  status?: number;
  overview?: Pick<Overview, 'session'> | null;
}): string {
  const safeOp = sanitizePromptField(params.operation, '未知操作');
  const status = params.status && Number.isInteger(params.status) && params.status >= 400 && params.status <= 599
    ? params.status : undefined;

  return [
    '[use_skills]',
    'skills: rsi-workbench',
    '[/use_skills]',
    '操作失败，需要协助排查：',
    `- 操作：${safeOp}`,
    `- Driver：${diagnosticId(params.driver)}`,
    `- 来源：${diagnosticId(params.sourceId)}`,
    `- HTTP 状态：${status ?? '无'}`,
    `- 错误摘要：${diagnosticSummary(status)}`,
    `- 栈健康状态：${describeStackStatus(params.overview)}`,
    '请先运行 penguin rsi status --json 及只读检查定位原因；修改配置或重启服务前请先征得确认。',
  ].join('\n');
}

export function isValidTargetSessionId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'new' || /^draft-/i.test(trimmed)) return false;
  return true;
}

export function extractSessionIdFromUrl(href: string): string | undefined {
  try {
    const parsed = new URL(href, 'http://localhost');
    const beside = parsed.searchParams.get('beside');
    if (isValidTargetSessionId(beside)) return beside.trim();
    const chatMatch = parsed.pathname.match(/\/chat\/([^/?#]+)/);
    if (chatMatch?.[1]) {
      const decoded = decodeURIComponent(chatMatch[1]);
      if (isValidTargetSessionId(decoded)) return decoded.trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function extractSessionIdFromWorkspacePageId(raw?: string | null): string | undefined {
  return workspaceChat(raw)?.sessionId;
}

function workspaceChat(raw?: string | null) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('chat:')) {
    const id = trimmed.slice('chat:'.length).trim();
    return isValidTargetSessionId(id) ? { sessionId: id } : undefined;
  }
  if (trimmed.startsWith('scoped-chat:')) {
    try {
      const parsed = JSON.parse(trimmed.slice('scoped-chat:'.length));
      if (Array.isArray(parsed) && isValidTargetSessionId(parsed[2])) {
        return {
          sessionId: parsed[2].trim(),
          project: typeof parsed[0] === 'string' ? parsed[0] : undefined,
          machine: parsed[1] === null ? '' : typeof parsed[1] === 'string' ? parsed[1] : undefined,
        };
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The chat's machine may differ from the workbench's. A missing machine is not a local one. */
function parentChat(win: WindowLike, href: string) {
  const docked = win.frameElement?.closest?.('[data-pane]')?.getAttribute('data-pane') === 'right';
  const pane = docked ? win.parent?.document?.querySelector?.('[data-pane="left"][data-workspace-page]') : null;
  const page = workspaceChat(pane?.getAttribute('data-workspace-page'));
  const fromUrl = extractSessionIdFromUrl(href);
  const sessionId = page?.sessionId ?? fromUrl;
  if (!sessionId) return;

  const mount = parseWorkbenchMount(win.location.pathname || win.location.href);
  const proxy = mount.apiBase?.match(/\/server\/([^/]+)\/api$/);
  const machine = proxy?.[1] ? safeDecodeSegment(proxy[1]) : '';
  const live = pane?.querySelector?.('[data-beside-machine]');
  const query = new URL(href, win.location.origin).searchParams;
  const beside = query.get('beside') === sessionId;
  const urlMachine = fromUrl === sessionId ? query.get(beside ? 'besideMachine' : 'machine') : null;
  const urlProject = fromUrl === sessionId ? query.get(beside ? 'besideProject' : 'project') : null;
  const machines = [page?.machine, live?.getAttribute('data-beside-machine'), urlMachine]
    .filter(value => value != null);
  const projects = [page?.project, live?.getAttribute('data-beside-project'), urlProject];
  if (machines.some(value => value !== machine)) {
    return { sessionId, conflict: '工作台与当前会话不在同一台机器。请在会话所在机器打开工作台，或复制任务单手动处理。' };
  }
  if (machines.length === 0 && (proxy || query.get('fromCatalog') === '1' || (docked && fromUrl))) {
    return { sessionId, conflict: '无法确认当前会话所在的机器。请从该会话的快捷方式重新打开工作台，或复制任务单手动处理。' };
  }
  if (mount.projectId && projects.some(value => value && value !== mount.projectId)) {
    return { sessionId, conflict: '工作台与当前会话属于不同项目。请在会话所属项目打开工作台，或复制任务单手动处理。' };
  }
  return { sessionId };
}

export function resolveTargetSession(opts: {
  host: 'penguin' | 'browser';
  boundSessionId?: string;
  win?: WindowLike | null;
}): TargetResolution {
  const { host, boundSessionId } = opts;
  if (host !== 'penguin') {
    return { mode: 'unavailable' };
  }
  const win = opts.win !== undefined ? opts.win : typeof window !== 'undefined' ? (window as unknown as WindowLike) : null;
  let parentSessionId: string | undefined;
  let crossOrigin = false;

  if (win?.parent && win.parent !== (win as unknown)) {
    try {
      const parentOrigin = win.parent.location.origin;
      const ownOrigin = win.location.origin;
      if (parentOrigin !== ownOrigin) {
        crossOrigin = true;
      } else {
        const chat = parentChat(win, win.parent.location.href);
        if (chat?.conflict) {
          return { mode: 'unavailable', parentSessionId: chat.sessionId, conflict: chat.conflict };
        }
        parentSessionId = chat?.sessionId;
      }
    } catch {
      crossOrigin = true;
    }
  }

  const bound = isValidTargetSessionId(boundSessionId) ? boundSessionId.trim() : undefined;

  if (parentSessionId) {
    return {
      mode: bound === parentSessionId ? 'bound' : 'inferred',
      sessionId: parentSessionId,
      parentSessionId,
      ...(bound && bound !== parentSessionId
        ? { conflict: `当前停靠会话已切换为 ${parentSessionId}（此前会话为 ${bound}），将发送至当前会话。` }
        : {}),
    };
  }

  if (bound) {
    return {
      mode: 'bound',
      sessionId: bound,
      ...(crossOrigin ? { crossOrigin: true } : {}),
    };
  }

  if (crossOrigin) {
    return { mode: 'unavailable', crossOrigin: true };
  }

  return { mode: 'new_only' };
}

export function shouldUpdateBoundSession(
  target: TargetResolution,
  createdNew: boolean,
  resultSessionId?: string,
): resultSessionId is string {
  return Boolean(
    !createdNew &&
      target.mode === 'bound' &&
      !target.parentSessionId &&
      resultSessionId &&
      resultSessionId !== target.sessionId,
  );
}

const WORKBENCH_MOUNT_RE = /^(.*?)\/projects\/([^/]+)\/agents\/([^/]+)\/workbenches\/([^/]+)\/ui(?:\/|$)/;

function safeDecodeSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

export function parseWorkbenchMount(pathnameOrHref?: string, workbenchId?: string): WorkbenchMountInfo {
  if (typeof pathnameOrHref !== 'string' || !pathnameOrHref.trim()) return {};
  let pathname = pathnameOrHref.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathname) || pathname.includes('?') || pathname.includes('#')) {
    try {
      pathname = new URL(pathname, 'http://localhost').pathname;
    } catch {
      return {};
    }
  }
  const match = pathname.match(WORKBENCH_MOUNT_RE);
  if (!match || (workbenchId && match[4] !== workbenchId)) return {};
  const rawBase = (match[1] ?? '').replace(/\/+$/, '');
  const projectId = safeDecodeSegment(match[2] ?? '');
  const agentId = safeDecodeSegment(match[3] ?? '');
  return {
    apiBase: rawBase || '/api',
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
  };
}

export function resolveHostApiBase(win?: WindowLike | null, override?: string): string {
  if (typeof override === 'string' && override.trim()) {
    return override.trim().replace(/\/+$/, '');
  }
  const targetWin =
    win !== undefined ? win : typeof window !== 'undefined' ? (window as unknown as WindowLike) : null;
  const mount = parseWorkbenchMount(targetWin?.location?.pathname || targetWin?.location?.href);
  return mount.apiBase || '/api';
}

export function extractHostContext(
  overview?: Pick<Overview, 'session'> | null,
  hostSession?: HostSessionInfo | null,
  win?: WindowLike | null,
): HostContext {
  const targetWin =
    win !== undefined ? win : typeof window !== 'undefined' ? (window as unknown as WindowLike) : null;
  const mount = parseWorkbenchMount(targetWin?.location?.pathname || targetWin?.location?.href);
  const doc =
    targetWin?.document ??
    (win === undefined && typeof document !== 'undefined' ? document : null);
  const frameProjectId = doc?.documentElement?.getAttribute('data-project-id')?.trim() || undefined;
  const sess = overview?.session;
  const projectId =
    (typeof hostSession?.projectId === 'string' && hostSession.projectId.trim()) ||
    mount.projectId ||
    frameProjectId ||
    (typeof sess?.project_id === 'string' && sess.project_id.trim()) ||
    undefined;
  const agentId =
    (typeof hostSession?.agentId === 'string' && hostSession.agentId.trim()) ||
    mount.agentId ||
    (typeof sess?.agent_id === 'string' && sess.agent_id.trim()) ||
    undefined;
  return {
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
    apiBase: mount.apiBase || '/api',
  };
}

export function navigateHostToSession(sessionId: string, win?: WindowLike | null): boolean {
  if (!isValidTargetSessionId(sessionId)) return false;
  return navigateHost(`/chat/${encodeURIComponent(sessionId.trim())}`, win);
}

export function navigateHost(to: `/chat/${string}` | `/agents/${string}`, win?: WindowLike | null): boolean {
  const targetWin =
    win !== undefined ? win : typeof window !== 'undefined' ? (window as unknown as WindowLike) : null;
  if (!targetWin?.parent || targetWin.parent === (targetWin as unknown)) return false;
  if (typeof targetWin.parent.postMessage !== 'function') return false;
  try {
    const origin = targetWin.location.origin;
    if (!origin || origin === 'null') return false;
    if (targetWin.parent.location.origin !== origin) return false;
    targetWin.parent.postMessage({ type: 'penguin:navigate', to }, origin);
    return true;
  } catch {
    return false;
  }
}

async function parseHostJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = await res.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readHostError(data: Record<string, unknown> | null, status: number): { code?: string; message: string } {
  const errObj = data?.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : data;
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const rawMessage =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message
      : `宿主请求失败 (${status})`;
  return {
    ...(code ? { code } : {}),
    message: sanitizeDiagnosticError(rawMessage),
  };
}

export async function fetchHostSession(
  sessionId: string,
  opts: { hostFetch?: HostFetch; signal?: AbortSignal; apiBase?: string } = {},
): Promise<{ ok: true; session: HostSessionInfo } | { ok: false; status?: number; code?: string; error: string }> {
  const doFetch = opts.hostFetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, error: '当前环境不支持宿主会话请求。' };
  }
  const apiBase = resolveHostApiBase(undefined, opts.apiBase);
  try {
    const res = await doFetch(`${apiBase}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal: opts.signal,
    });
    const data = await parseHostJson(res);
    if (!res.ok) {
      const err = readHostError(data, res.status);
      return { ok: false, status: res.status, ...(err.code ? { code: err.code } : {}), error: err.message };
    }
    const rawSession = (data?.session && typeof data.session === 'object' ? data.session : data) as Record<string, unknown> | null;
    if (rawSession?.sessionId !== sessionId) {
      return { ok: false, error: '当前会话与宿主返回的会话不一致，请重新选择。' };
    }
    return {
      ok: true,
      session: {
        sessionId,
        ...(rawSession?.archived === true ? { archived: true } : {}),
        ...(typeof rawSession?.projectId === 'string' ? { projectId: rawSession.projectId } : {}),
        ...(typeof rawSession?.agentId === 'string' ? { agentId: rawSession.agentId } : {}),
        ...(typeof rawSession?.title === 'string' ? { title: rawSession.title } : {}),
        ...(typeof rawSession?.status === 'string' ? { status: rawSession.status } : {}),
        ...(typeof rawSession?.approvalMode === 'string' ? { approvalMode: rawSession.approvalMode } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: sanitizeDiagnosticError(err) };
  }
}

export async function verifyTargetSession(opts: {
  sessionId: string;
  overviewProjectId?: string;
  hostFetch?: HostFetch;
  signal?: AbortSignal;
  apiBase?: string;
}): Promise<VerifySessionResult> {
  const fetched = await fetchHostSession(opts.sessionId, {
    hostFetch: opts.hostFetch,
    signal: opts.signal,
    apiBase: opts.apiBase,
  });
  if (!fetched.ok) {
    const reason =
      fetched.status === 401
        ? 'unauthorized'
        : fetched.status === 403
          ? 'forbidden'
          : fetched.status === 404
            ? 'not_found'
            : 'unavailable';
    return {
      ok: false,
      reason,
      ...(fetched.status !== undefined ? { status: fetched.status } : {}),
      error: fetched.error,
    };
  }

  const { session } = fetched;
  if (
    opts.overviewProjectId &&
    session.projectId &&
    session.projectId !== opts.overviewProjectId
  ) {
    return {
      ok: false,
      reason: 'project_conflict',
      session,
      error: `目标会话所属项目 (${session.projectId}) 与当前工作台项目 (${opts.overviewProjectId}) 不一致，请核对或新建会话。`,
    };
  }

  if (session.archived) {
    return { ok: false, reason: 'unavailable', session, error: '目标会话已归档，请先在 Penguin 取消归档，或复制任务单手动处理。' };
  }

  if (session.approvalMode === 'deny-all' || session.approvalMode === 'read-only') {
    return {
      ok: false,
      reason: 'restricted_approval',
      session,
      error: `当前会话审批策略为 ${session.approvalMode}，请在宿主授权、新建会话或复制任务单。`,
    };
  }

  if (session.status === 'running' || session.status === 'compacting') {
    return {
      ok: false,
      reason: 'busy',
      session,
      error: `目标会话当前处于 ${session.status} 状态，可选择排队发送或新建会话。`,
    };
  }

  return { ok: true, session };
}

// A browser can replay the same serialized POST after a connection drops.
// A new explicit send, even of the same prompt, gets a separate ID.
function taskRequestId(): string | undefined {
  if (typeof globalThis.crypto?.getRandomValues !== 'function') return undefined;
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function classifyTaskError(status: number, code: string | undefined, message: string): DispatchOutcome {
  if (status === 409) return { ok: false, reason: 'busy', status, error: message };
  if (status === 401) return { ok: false, reason: 'unauthorized', status, error: message };
  if (status === 403) return { ok: false, reason: 'forbidden', status, error: message };
  if (status === 404) return { ok: false, reason: 'not_found', status, error: message };
  if ((code && /skill/i.test(code)) || /missing.*skill|skill.*not\s+found|uep-benchmark-extract|rsi-workbench/i.test(message)) {
    return { ok: false, reason: 'missing_skill', status, error: message };
  }
  return { ok: false, reason: 'error', status, error: message };
}

export function unconfirmedTask(sessionId: string): DispatchOutcome {
  return {
    ok: false,
    reason: 'delivery_unknown',
    sessionId,
    error: `未确认任务是否送达，请避免重复发送。会话 ${sanitizeSingleLine(sessionId)}`,
  };
}

async function postSessionTask(
  sessionId: string,
  prompt: string,
  opts: { queueIfBusy?: boolean; hostFetch?: HostFetch; signal?: AbortSignal; session?: HostSessionInfo; apiBase?: string },
): Promise<DispatchOutcome> {
  const doFetch = opts.hostFetch ?? globalThis.fetch;
  const apiBase = resolveHostApiBase(undefined, opts.apiBase);
  try {
    const res = await doFetch(`${apiBase}/sessions/${encodeURIComponent(sessionId)}/tasks`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        clientRequestId: taskRequestId(),
        input: [{ type: 'text', text: prompt }],
        ...(opts.queueIfBusy ? { queueIfBusy: true } : {}),
      }),
      signal: opts.signal,
    });
    const data = await parseHostJson(res);
    if (!res.ok) {
      const err = readHostError(data, res.status);
      return { ...classifyTaskError(res.status, err.code, err.message), sessionId };
    }
    if (data?.sessionId !== sessionId || (data.queued !== undefined && typeof data.queued !== 'boolean')) {
      return unconfirmedTask(sessionId);
    }
    return {
      ok: true,
      sessionId,
      queued: Boolean(data?.queued),
      ...(opts.session ? { session: opts.session } : {}),
    };
  } catch {
    // The host may already have accepted the task even if its response was lost.
    return unconfirmedTask(sessionId);
  }
}

export async function dispatchToExistingSession(opts: {
  sessionId: string;
  prompt: string;
  queueIfBusy?: boolean;
  overviewProjectId?: string;
  hostFetch?: HostFetch;
  signal?: AbortSignal;
  apiBase?: string;
}): Promise<DispatchOutcome> {
  const verified = await verifyTargetSession({
    sessionId: opts.sessionId,
    overviewProjectId: opts.overviewProjectId,
    hostFetch: opts.hostFetch,
    signal: opts.signal,
    apiBase: opts.apiBase,
  });

  if (!verified.ok) {
    if (verified.reason === 'busy' && opts.queueIfBusy) {
      return postSessionTask(opts.sessionId, opts.prompt, {
        queueIfBusy: true,
        hostFetch: opts.hostFetch,
        signal: opts.signal,
        session: verified.session,
        apiBase: opts.apiBase,
      });
    }
    return {
      ok: false,
      reason: verified.reason ?? 'error',
      sessionId: opts.sessionId,
      ...(verified.status !== undefined ? { status: verified.status } : {}),
      ...(verified.session ? { session: verified.session } : {}),
      error: verified.error ?? '目标会话校验未通过。',
    };
  }

  return postSessionTask(opts.sessionId, opts.prompt, {
    queueIfBusy: opts.queueIfBusy,
    hostFetch: opts.hostFetch,
    signal: opts.signal,
    session: verified.session,
    apiBase: opts.apiBase,
  });
}

export async function createAndDispatchSession(opts: {
  projectId?: string;
  agentId?: string;
  title?: string;
  prompt: string;
  hostFetch?: HostFetch;
  signal?: AbortSignal;
  apiBase?: string;
}): Promise<DispatchOutcome> {
  if (!opts.projectId || !opts.agentId) {
    return {
      ok: false,
      reason: 'missing_context',
      error: '缺少项目或默认 Agent 信息，无法自动新建会话，请改用复制任务单或 CLI。',
    };
  }
  const doFetch = opts.hostFetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, reason: 'unavailable', error: '当前环境不支持宿主会话请求。' };
  }
  const apiBase = resolveHostApiBase(undefined, opts.apiBase);

  try {
    const createRes = await doFetch(
      `${apiBase}/projects/${encodeURIComponent(opts.projectId)}/agents/${encodeURIComponent(opts.agentId)}/sessions`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({}),
        signal: opts.signal,
      },
    );
    const createData = await parseHostJson(createRes);
    if (!createRes.ok) {
      const err = readHostError(createData, createRes.status);
      return classifyTaskError(createRes.status, err.code, err.message);
    }

    const rawSession = (
      createData?.session && typeof createData.session === 'object' ? createData.session : createData
    ) as Record<string, unknown> | null;
    const newSessionId = typeof rawSession?.sessionId === 'string' ? rawSession.sessionId.trim() : '';
    if (!isValidTargetSessionId(newSessionId)) {
      return { ok: false, reason: 'error', error: '宿主新建会话未返回 sessionId。' };
    }

    const createdSession: HostSessionInfo = {
      sessionId: newSessionId,
      projectId: typeof rawSession?.projectId === 'string' ? rawSession.projectId : opts.projectId,
      agentId: typeof rawSession?.agentId === 'string' ? rawSession.agentId : opts.agentId,
      ...(typeof rawSession?.status === 'string' ? { status: rawSession.status } : {}),
      ...(typeof rawSession?.approvalMode === 'string' ? { approvalMode: rawSession.approvalMode } : {}),
    };

    if (createdSession.projectId !== opts.projectId || createdSession.agentId !== opts.agentId || rawSession?.archived === true) {
      return { ok: false, reason: 'project_conflict', error: '新建会话的项目、Agent 或状态与请求不一致。请核对后再发送。' };
    }
    if (opts.title?.trim()) {
      const cleanTitle = sanitizeSingleLine(opts.title, 80);
      if (cleanTitle) {
        await doFetch(`${apiBase}/sessions/${encodeURIComponent(newSessionId)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ title: cleanTitle }),
          signal: opts.signal,
        }).catch(() => undefined);
      }
    }

    if (createdSession.approvalMode === 'deny-all' || createdSession.approvalMode === 'read-only') {
      return {
        ok: false,
        reason: 'restricted_approval',
        sessionId: newSessionId,
        session: createdSession,
        error: `新建会话审批策略为 ${createdSession.approvalMode}，请在宿主授权或复制任务单。`,
      };
    }

    return postSessionTask(newSessionId, opts.prompt, {
      hostFetch: opts.hostFetch,
      signal: opts.signal,
      session: createdSession,
      apiBase,
    });
  } catch (err) {
    return { ok: false, reason: 'unavailable', error: sanitizeDiagnosticError(err) };
  }
}

export function buildExtractContextSignature(draft: Draft, namespace?: string): string {
  return JSON.stringify([
    namespace ?? '',
    draft.source?.source_id ?? '',
    draft.target?.source_id ?? '',
    draft.target?.target_id ?? '',
    draft.target?.scope ?? '',
    draft.target?.binding_id ?? '',
    draft.target?.version ?? '',
    draft.benchmark?.benchmark_id ?? '',
    (draft.selectedSessions ?? draft.imported ?? []).map(item => [
      item.source_id, item.session_id, item.stored_revision, item.content_sha256, item.metadata_sha256,
    ]),
    draft.improvementGoal ?? '',
    draft.imported?.map(item => [item.source_id, item.session_id, item.statement, item.rubric]) ?? [],
    draft.runs ?? '',
    draft.algorithm ?? '',
    draft.mode, draft.concurrency, draft.candidate,
    draft.evidence ?? [],
  ]);
}

export async function pollBenchmarkOnce(
  api: Api,
  benchmarkId: string,
  signal?: AbortSignal,
): Promise<PollBenchmarkStepResult> {
  try {
    const res = await api<{ benchmark?: Bank } | Bank>(
      `/benchmarks/${encodeURIComponent(benchmarkId)}`,
      undefined,
      signal,
    );
    signal?.throwIfAborted();
    const bank = res && typeof res === 'object' && 'benchmark' in res && res.benchmark ? res.benchmark : (res as Bank);
    if (!bank || bank.benchmark_id !== benchmarkId) {
      return { state: 'error', error: '服务端返回的题库与预设 ID 不一致。' };
    }
    const summary = bankSummary(bank);
    const composition = inspectBenchmarkComposition(summary, bank);
    return { state: 'ready', bank, summary, composition };
  } catch (err) {
    if (signal?.aborted) return { state: 'waiting' };
    const status =
      err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : undefined;
    if (status === 404) {
      return { state: 'waiting' };
    }
    if (status === 401 || status === 403) {
      return {
        state: 'auth_error',
        status,
        error: status === 401 ? '工作台认证已失效，请重新连接后查看题库。' : '当前会话缺少读取题库的权限。',
      };
    }
    return {
      state: 'error',
      ...(status !== undefined ? { status } : {}),
      error: sanitizeDiagnosticError(err),
    };
  }
}

export function startBenchmarkPolling(opts: {
  api: Api;
  benchmarkId: string;
  onStep: (res: PollBenchmarkStepResult) => void;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | null;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
  nowFn?: () => number;
}): BenchmarkPollController {
  const doc = opts.doc !== undefined ? opts.doc : typeof document !== 'undefined' ? document : null;
  const setTimer = opts.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimer = opts.clearTimeoutFn ?? globalThis.clearTimeout;
  const nowFn = opts.nowFn ?? Date.now;

  const startedAt = nowFn();
  let stopped = false;
  let checking = false;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  let inflight: AbortController | null = null;

  const currentDelay = () =>
    doc?.visibilityState === 'hidden' ? BACKGROUND_POLL_MS : FOREGROUND_POLL_MS;

  const clearScheduled = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const cleanup = () => {
    stopped = true;
    clearScheduled();
    inflight?.abort();
    inflight = null;
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
  };

  const scheduleNext = () => {
    if (stopped) return;
    clearScheduled();
    const elapsed = nowFn() - startedAt;
    const remaining = MAX_POLL_MS - elapsed;
    if (remaining <= 0) {
      cleanup();
      opts.onStep({ state: 'timeout' });
      return;
    }
    const delay = Math.min(currentDelay(), remaining);
    timerId = setTimer(() => {
      timerId = null;
      void runCheck();
    }, delay);
  };

  const runCheck = async () => {
    if (stopped || checking) return;
    if (nowFn() - startedAt >= MAX_POLL_MS) {
      cleanup();
      opts.onStep({ state: 'timeout' });
      return;
    }
    checking = true;
    clearScheduled();
    const ac = new AbortController();
    inflight = ac;
    try {
      const result = await pollBenchmarkOnce(opts.api, opts.benchmarkId, ac.signal);
      if (stopped || ac.signal.aborted) return;
      opts.onStep(result);
      if (result.state === 'ready' || result.state === 'auth_error') {
        cleanup();
        return;
      }
      scheduleNext();
    } finally {
      if (inflight === ac) inflight = null;
      checking = false;
    }
  };

  const onVisibilityChange = () => {
    if (stopped || checking) return;
    scheduleNext();
  };

  doc?.addEventListener('visibilitychange', onVisibilityChange);
  scheduleNext();

  return {
    checkNow: () => runCheck(),
    stop: cleanup,
  };
}
