import type { Api, Draft, ImportedSession, SessionItem, SessionRef, SessionSkillEvidence } from './contract';
import { bankPayload, bankSummary, prompts, type Bank } from './selection';
import { mapLimited, wholeSkillId } from './skillCatalog';

export const MAX_SELECTED_SESSIONS = 32;

export function sessionKey(row: Pick<SessionItem, 'source_id' | 'session_id'>): string {
  return `${row.source_id}\0${row.session_id}`;
}

export function extractErrorDetails(err: unknown): { status?: number; code?: string; message: string } {
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown; message?: unknown };
    return {
      ...(typeof rec.status === 'number' ? { status: rec.status } : {}),
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      message: typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : '请求失败',
    };
  }
  return { message: typeof err === 'string' && err.trim() ? err.trim() : '请求失败' };
}

export function redactSessionText(text: string): string {
  return text
    .replace(/\b(?:rsi_(?:con|ctl|ing)_|sk-|gh[pousr]_)[\w-]{6,}/g, '[已隐藏]')
    .replace(/\bBearer\s+[\w./+=-]+/gi, 'Bearer [已隐藏]')
    .replace(/(\b(?:password|api[_-]?key|access[_-]?token|token|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[已隐藏]');
}

const SYSTEM_TAG_NAMES =
  'environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions|INSTRUCTIONS';

export function cleanSessionTitle(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/^# (?:AGENTS|CLAUDE)\.md instructions\b[^\r\n]*(?:\r?\n|$)/i, ' ')
    .replace(/\[use_skills\][\s\S]*?(?:\[\/use_skills\]|$)/gi, ' ')
    .replace(new RegExp(`<(?:${SYSTEM_TAG_NAMES})\\b[^>]*>[\\s\\S]*?(?:<\\/(?:${SYSTEM_TAG_NAMES})>|$)`, 'gi'), ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  if (/^(?:# (?:AGENTS|CLAUDE)\.md instructions\b|<\/?(?:environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions|INSTRUCTIONS)\b)/i.test(text)) {
    return '';
  }
  text = redactSessionText(text).replace(/\s+/g, ' ').trim();
  return text;
}

export function formatSessionDate(row: Pick<SessionItem, 'started_at' | 'updated_at'>): string {
  const time = Date.parse(row.started_at ?? row.updated_at ?? '');
  return Number.isFinite(time) && time > 0
    ? new Date(time).toLocaleString('zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '';
}

export function sessionDisplayTitle(
  row: SessionItem,
  previewQuestion?: string,
  importedStatement?: string,
  fallbackOrder?: number,
): string {
  const nativeTitle = cleanSessionTitle(row.title);
  if (nativeTitle) return nativeTitle;
  const previewTitle = cleanSessionTitle(previewQuestion);
  if (previewTitle) return previewTitle;
  const importedTitle = cleanSessionTitle(importedStatement);
  if (importedTitle) return importedTitle;

  const shortId = row.session_id.length > 18 ? `…${row.session_id.slice(-8)}` : row.session_id;
  const when = formatSessionDate(row);
  const workspace = row.workspace_name?.trim();
  if (workspace) return when ? `${workspace} · ${when}` : workspace;
  if (when) return `会话 ${shortId} · ${when}`;
  return `会话 ${fallbackOrder ?? shortId}`;
}

export async function sessionPage(api: Api, source: string, offset: number, signal: AbortSignal, stored = false) {
  const { sessions, total, has_more, mode } = await api<{
    sessions: SessionItem[]; total: number; has_more?: boolean; mode?: string;
  }>(`/sessions?source_id=${encodeURIComponent(source)}&limit=25&offset=${offset}${stored ? '&stored=1' : ''}`, undefined, signal);
  signal.throwIfAborted();
  if (!stored && mode === 'stored') throw new Error('当前连接无法直接扫描对话，请导入文件或检查来源连接。');
  const cursor = offset + sessions.length;
  return {
    ...(stored ? { stored: true } : {}),
    items: sessions.filter(s => s.source_id === source && s.session_id && (!stored || isStored(s))),
    next: sessions.length && (has_more ?? cursor < total) ? cursor : null,
  };
}

// Work with user tasks only. In particular, the Codex harness wraps its
// workspace instructions in user records before the actual first turn.
export function taskTexts(records: Parameters<typeof prompts>[0]) {
  return prompts(records)
    .map(text => text.replace(/\[use_skills\][\s\S]*?\[\/use_skills\]/gi, '').trim())
    .filter(text => text.length > 0)
    .filter(text => !/^(?:# (?:AGENTS|CLAUDE)\.md instructions\b|<(?:environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions)\b)/i.test(text))
    .map(text => redactSessionText(text));
}

export function isStored(row: SessionItem): row is SessionItem & { stored_revision: number } {
  return Number.isSafeInteger(row.stored_revision) && (row.stored_revision ?? 0) > 0;
}

// Selection is unique per logical session. Previews and turn choices belong to a specific version.
export function sessionVersionKey(row: SessionItem) {
  return JSON.stringify([row.source_id, row.session_id, row.stored_revision, row.content_sha256, row.metadata_sha256]);
}

const sessionPath = (row: SessionItem) =>
  `/sessions/${encodeURIComponent(row.source_id)}/${encodeURIComponent(row.session_id)}`;

// Only locally selected File objects produce uploadable rows. Never trust IDs,
// revisions or role metadata in an imported transcript or a remote list item.
const fileTasks = new WeakMap<SessionItem, string[]>();

export function previewSessionFile(source_id: string, body: string, filename: string): SessionItem {
  let decoded: unknown;
  try { decoded = JSON.parse(body); }
  catch {
    try { decoded = body.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
    catch { throw new Error('请使用 JSON 或 JSONL 对话文件。'); }
  }
  const data = decoded as {messages?: unknown; records?: unknown} | null;
  const records = Array.isArray(decoded) ? decoded : data?.messages ?? data?.records ?? [decoded];
  if (!Array.isArray(records)) throw new Error('文件中的消息必须是列表。');
  const tasks = taskTexts(records.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    if (item.type && !['response_item', 'message', 'model_msg', 'text'].includes(item.type)) return [];
    const message = item.payload ?? item.body ?? item;
    if (message.role !== 'user' || message.type && !['message', 'text'].includes(message.type)) return [];
    const content = message.text ?? message.content;
    const text = Array.isArray(content) ? content.flatMap(part =>
      ['input_text', 'text'].includes(part?.type) && typeof part.text === 'string' ? [part.text] : []
    ).join('\n') : content;
    return typeof text === 'string' ? [{ role:'user', text }] : [];
  }));
  if (!tasks.length) throw new Error('文件中没有可用的用户请求。');
  const row = {source_id, session_id:'ses_' + crypto.randomUUID(), started_at:new Date().toISOString(), title:filename};
  fileTasks.set(row, tasks);
  return row;
}

async function saveSessionFile(api: Api, row: SessionItem, signal: AbortSignal) {
  const tasks = fileTasks.get(row)!;
  const { source_id, session_id, started_at } = row;
  const ack = await api<SessionItem & {accepted:string}>('/sessions/import', {
    source_id, session_id, revision:1, started_at, updated_at:started_at,
    messages:tasks.map((text,i) => ({ role:'user', text, id:`msg_${i+1}`, ts:started_at })),
  },signal);
  signal.throwIfAborted();
  if (!['stored','duplicate'].includes(ack.accepted) || ack.session_id !== session_id ||
      ack.stored_revision !== 1 || !ack.content_sha256 || !ack.metadata_sha256) {
    throw new Error('无法核实导入的对话，请检查来源和权限。');
  }
  return {...row, stored_revision:1, content_sha256:ack.content_sha256, metadata_sha256:ack.metadata_sha256};
}

export async function sessionTasks(api: Api, row: SessionItem, signal: AbortSignal) {
  const local = fileTasks.get(row);
  if (local) return local;

  const revision = isStored(row) ? `?revision=${row.stored_revision}` : '';
  const { session, records } = await api<{ session: SessionItem; records: Parameters<typeof prompts>[0] }>(
    sessionPath(row) + revision, undefined, signal);
  signal.throwIfAborted();
  if (session.source_id !== row.source_id || session.session_id !== row.session_id) {
    throw new Error('会话来源变化，请重新扫描。');
  }
  if (isStored(row) && (session.stored_revision !== row.stored_revision || 'preview_digest' in session ||
      (row.content_sha256 && row.content_sha256 !== session.content_sha256) ||
      (row.metadata_sha256 && row.metadata_sha256 !== session.metadata_sha256))) {
    throw new Error('所选会话快照已变化，请重新选择。');
  }
  return taskTexts(records);
}

// Only an explicit evidence opt-in needs a current preview. The bridge keeps that review per page.
export async function reviewEvidence(api: Api, row: ImportedSession, signal: AbortSignal) {
  const { session } = await api<{ session: SessionItem & { preview_digest?: string } }>(
    sessionPath(row), undefined, signal);
  signal.throwIfAborted();
  if (sessionKey(session) !== sessionKey(row) || !isStored(row) || session.stored_revision !== row.stored_revision ||
      !row.content_sha256 || !row.metadata_sha256 ||
      (session.preview_digest ?? `${session.content_sha256}:${session.metadata_sha256}`) !==
        `${row.content_sha256}:${row.metadata_sha256}`) {
    throw new Error('当前会话与已导入快照不一致，无法引用整条会话。请先核对最新记录。');
  }
  return {
    session_id: row.session_id, digest: row.content_sha256 + ':' + row.metadata_sha256,
    ...(session.preview_digest === undefined ? { stored_revision: row.stored_revision } : {}),
  };
}

export interface MaterializedSessionItem {
  source_id: string;
  session_id: string;
  stored_revision?: number;
  content_sha256?: string;
  metadata_sha256?: string;
  title?: string;
  active_skills?: string[];
  skill_evidence?: SessionSkillEvidence[];
}

export interface MaterializeFailure {
  source_id: string;
  session_id: string;
  error: string;
  status?: number;
  code?: string;
}

export interface MaterializeBatchResult {
  succeeded: MaterializedSessionItem[];
  failed: MaterializeFailure[];
}

interface MaterializeApiResponse {
  sessions?: MaterializedSessionItem[];
  failed?: Array<{
    source_id?: string;
    session_id: string;
    error?: string;
    reason?: string;
    message?: string;
    code?: string;
    status?: number;
  }>;
}

export async function materializeSelections(
  api: Api,
  rows: SessionItem[],
  signal?: AbortSignal,
): Promise<MaterializeBatchResult> {
  if (!rows.length) {
    throw new Error('请至少选择 1 条会话。');
  }
  if (rows.length > MAX_SELECTED_SESSIONS) {
    throw new Error(`单次最多选择 ${MAX_SELECTED_SESSIONS} 条会话。`);
  }

  const bySource = new Map<string, SessionItem[]>();
  const succeeded: MaterializedSessionItem[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = sessionKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isStored(row)) {
      succeeded.push(row);
      continue;
    }
    const list = bySource.get(row.source_id);
    if (list) list.push(row);
    else bySource.set(row.source_id, [row]);
  }

  const failed: MaterializeFailure[] = [];

  for (const [source_id, group] of bySource.entries()) {
    const session_ids = group.map(item => item.session_id);
    try {
      const res = await api<MaterializeApiResponse>(
        '/sessions/materialize',
        { source_id, session_ids },
        signal,
      );
      signal?.throwIfAborted();
      const returned = Array.isArray(res?.sessions) ? res.sessions : [];
      const failedList = Array.isArray(res?.failed) ? res.failed : [];
      const returnedIds = new Set<string>();
      for (const item of returned) {
        if (!item?.session_id) continue;
        const itemSource = item.source_id || source_id;
        if (itemSource !== source_id || !session_ids.includes(item.session_id) || returnedIds.has(item.session_id)) continue;
        returnedIds.add(item.session_id);
        succeeded.push({ ...item, source_id: itemSource });
      }
      const failedIds = new Set<string>();
      for (const f of failedList) {
        if (!f?.session_id) continue;
        failedIds.add(f.session_id);
        failed.push({
          source_id: f.source_id || source_id,
          session_id: f.session_id,
          error: redactSessionText(f.error || f.message || f.reason || '保存会话失败'),
          ...(typeof f.status === 'number' ? { status: f.status } : {}),
          ...(typeof f.code === 'string' ? { code: f.code } : {}),
        });
      }
      for (const sid of session_ids) {
        if (!returnedIds.has(sid) && !failedIds.has(sid)) {
          failed.push({
            source_id,
            session_id: sid,
            error: '服务端未返回该会话的保存结果。',
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      const detail = extractErrorDetails(err);
      for (const sid of session_ids) {
        failed.push({
          source_id,
          session_id: sid,
          error: redactSessionText(detail.message),
          ...(detail.status !== undefined ? { status: detail.status } : {}),
          ...(detail.code !== undefined ? { code: detail.code } : {}),
        });
      }
    }
  }

  const order = new Map(rows.map((row, i) => [sessionKey(row), i]));
  succeeded.sort((a, b) => order.get(sessionKey(a))! - order.get(sessionKey(b))!);
  return { succeeded, failed };
}

export async function readTask(api: Api, ref: SessionRef, signal: AbortSignal, preview?: string) {
  const tasks = await sessionTasks(api, ref, signal);
  const statement = tasks[ref.turn];
  if (!statement) throw new Error(`「${sessionDisplayTitle(ref).slice(0, 48)}」没有所选用户任务，请重新选择。`);
  if (preview !== undefined && preview !== statement) {
    throw new Error('会话已在预览后变化。请重新扫描并核对任务。');
  }
  return { ...importedTask(ref, statement), ...ref.edits };
}

export async function importSessions(
  api: Api, selected: SessionItem[], previous: ImportedSession[], turns: ReadonlyMap<string, number>,
  previews: ReadonlyMap<string, string[]>, signal: AbortSignal,
): Promise<ImportedSession[]> {
  if (selected.length > MAX_SELECTED_SESSIONS) throw new Error(`单次最多选择 ${MAX_SELECTED_SESSIONS} 条会话。`);
  for (const row of selected) {
    const local = fileTasks.get(row);
    if (!local) continue;
    const turn = turns.get(sessionKey(row)) ?? 0;
    if (!local[turn] || previews.get(sessionVersionKey(row))?.[turn] !== local[turn]) {
      throw new Error('请先预览所选对话，再确认导入。');
    }
  }
  const prior = new Map(previous.map(row => [sessionKey(row), row]));
  const needed = selected.filter(row => !isStored(row) && !fileTasks.has(row));
  const saved = needed.length ? await materializeSelections(api, needed, signal) : { succeeded: [], failed: [] };
  if (saved.failed.length) {
    throw new Error(`${saved.failed.length} 条会话保存失败，请核对后重试。`);
  }
  const byKey = new Map(saved.succeeded.map(row => [sessionKey(row), row]));
  return mapLimited(selected, signal, async row => {
    const key = sessionKey(row);
    const snapshot = fileTasks.has(row) ? await saveSessionFile(api, row, signal) : byKey.get(key) ?? row;
    if (!isStored(snapshot)) throw new Error('服务未返回会话快照版本，请检查连接后重试。');
    const existing = prior.get(key);
    // A live selection has no revision until materialization. It can resolve to
    // the same snapshot, in which case the user's edits still belong to this turn.
    const same = existing && sessionVersionKey(existing) === sessionVersionKey(snapshot);
    const turn = turns.get(key) ?? (same ? existing.turn : undefined) ?? 0;
    const preview = previews.get(sessionVersionKey(row))?.[turn];
    if (same && existing.turn === turn) {
      if (!isStored(row) && preview !== undefined) await readTask(api, { ...snapshot, turn }, signal, preview);
      return existing;
    }
    // A selected item may be an edited task. Never carry overrides across turns or revisions.
    const { source_id, session_id, stored_revision, content_sha256, metadata_sha256, title } = snapshot;
    const ref = {
      source_id, session_id, stored_revision, content_sha256, metadata_sha256,
      title: title ?? row.title, started_at: row.started_at, workspace_name: row.workspace_name, turn,
    };
    return readTask(api, ref, signal, preview);
  });
}

const taskKey = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export function scoringGuide(statement: string) {
  const criteria = /sql|表格|数据|订单|统计|汇总|工作表|金额|去重|excel|csv/i.test(statement)
    ? '核对筛选范围、字段口径和汇总结果，检查重复值、空值及边界数据。'
    : /代码|接口|函数|修复|测试|实现|bug|code|test|api/i.test(statement)
      ? '检查实现能否复现并满足目标行为，覆盖正常路径、边界输入和异常分支。'
      : /文档|说明|改写|翻译|摘要|总结|报告|readme/i.test(statement)
        ? '对照原始材料核验关键事实、覆盖范围、措辞和面向读者的可读性。'
        : '逐项核对任务要求，检查结果是否完整、前后一致且能够复核。';
  return `60 分 · ${criteria}\n25 分 · 遵守题干规定的输入范围、约束和输出格式。\n15 分 · 给出可复核的依据，说明必要假设和未验证的部分。`;
}

export function importedTask(row: SessionItem, statement: string, existing?: ImportedSession): ImportedSession {
  // Keep the same object when a preview round-trip ends on the original turn.
  // A changed import invalidates the associated evidence and benchmark.
  if (existing && sessionKey(existing) === sessionKey(row) && existing.statement === statement) return existing;
  return { ...row, statement, rubric: scoringGuide(statement) };
}

// Take at most one task from each session. A follow-up must never leak
// into the other split. Repeated user requests also count only once.
export function splitSessions(rows: ImportedSession[], source: string) {
  const ids = new Set<string>();
  const tasks = new Set<string>();
  const unique = rows.filter(row => {
    if (row.source_id !== source) throw new Error('会话与当前来源不一致，请重新导入。');
    const key = taskKey(row.statement);
    if (!key || ids.has(row.session_id) || tasks.has(key)) return false;
    ids.add(row.session_id);
    tasks.add(key);
    return true;
  });
  const training = unique.filter((_, i) => i % 2 === 0);
  const test = unique.filter((_, i) => i % 2 === 1);
  return { training, test, skipped: rows.length - unique.length };
}

export function generationIssue(draft: Draft) {
  if (!draft.imported?.length || !draft.source) return {action: '导入会话', detail: '请先导入会话。'};
  const { training, test } = splitSessions(draft.imported, draft.source.source_id);
  if (!test.length) return {action: '继续导入', detail: '至少需要两条任务不同的会话，才能分出独立测试集。'};
  if ([...training, ...test].some(t => !t.rubric.trim())) return {action: '补全评分规则', detail: '请补全评分规则。'};
}

export async function saveBank(api: Api, payload: ReturnType<typeof bankPayload>, signal: AbortSignal) {
  const { benchmark } = await api<{ benchmark: Bank & {content_sha256?:string;split_digest?:string;manifest:{status?:string}} }>('/benchmarks/import', payload, signal);
  signal.throwIfAborted();
  if (benchmark.benchmark_id !== payload.benchmark.id || (['diagnostic', 'holdout'] as const).some(g =>
    JSON.stringify(benchmark.split[g]) !== JSON.stringify(payload.split[g]))) {
    throw new Error('服务端返回的题库或分组与预览不符，请重新生成。');
  }
  return {...bankSummary(benchmark), content_sha256:benchmark.content_sha256, split_digest:benchmark.split_digest,
    ...(benchmark.manifest.status && benchmark.manifest.status !== 'published' && { draft_only:true })};
}

export async function generateFromSessions(api: Api, draft: Draft, signal: AbortSignal) {
  if (!draft.source) throw new Error('请先连接 Agent。');
  const { training, test } = splitSessions(draft.imported ?? [], draft.source.source_id);
  if (!test.length) throw new Error('分组需要至少两条任务不同的会话，请补充会话。');
  const title = (draft.target ? wholeSkillId(draft.target).slice(6) : '历史会话') + ' · 会话题库';
  return saveBank(api, bankPayload(title, training, test), signal);
}
