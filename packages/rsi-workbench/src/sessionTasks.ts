import type { Api, Draft, ImportedSession, SessionItem, SessionSkillEvidence } from './contract';
import { bankPayload, bankSummary, prompts, type Bank } from './selection';
import { wholeSkillId } from './skillCatalog';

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

export async function sessionPage(api: Api, source: string, offset: number, signal: AbortSignal) {
  const { sessions, total, has_more } = await api<{
    sessions: SessionItem[]; total: number; has_more?: boolean;
  }>(`/sessions?source_id=${encodeURIComponent(source)}&limit=25&offset=${offset}`, undefined, signal);
  signal.throwIfAborted();
  const cursor = offset + sessions.length;
  return {
    items: sessions.filter(s => s.source_id === source && s.session_id),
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

export async function sessionTasks(api: Api, row: SessionItem, signal: AbortSignal) {
  const { session, records } = await api<{ session: SessionItem; records: Parameters<typeof prompts>[0] }>(
    `/sessions/${encodeURIComponent(row.source_id)}/${encodeURIComponent(row.session_id)}`, undefined, signal);
  signal.throwIfAborted();
  if (session.source_id !== row.source_id || session.session_id !== row.session_id) {
    throw new Error('会话来源变化，请重新扫描。');
  }
  return taskTexts(records);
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
  const seen = new Set<string>();
  for (const row of rows) {
    const key = sessionKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    const list = bySource.get(row.source_id);
    if (list) list.push(row);
    else bySource.set(row.source_id, [row]);
  }

  const succeeded: MaterializedSessionItem[] = [];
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

  return { succeeded, failed };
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
  const { benchmark } = await api<{ benchmark: Bank }>('/benchmarks/import', payload, signal);
  signal.throwIfAborted();
  if (benchmark.benchmark_id !== payload.benchmark.id || (['diagnostic', 'holdout'] as const).some(g =>
    JSON.stringify(benchmark.split[g]) !== JSON.stringify(payload.split[g]))) {
    throw new Error('服务端返回的题库或分组与预览不符，请重新生成。');
  }
  return bankSummary(benchmark);
}

export async function generateFromSessions(api: Api, draft: Draft, signal: AbortSignal) {
  if (!draft.source) throw new Error('请先连接 Agent。');
  const { training, test } = splitSessions(draft.imported ?? [], draft.source.source_id);
  if (!test.length) throw new Error('分组需要至少两条任务不同的会话，请补充会话。');
  const title = (draft.target ? wholeSkillId(draft.target).slice(6) : '历史会话') + ' · 会话题库';
  return saveBank(api, bankPayload(title, training, test), signal);
}
