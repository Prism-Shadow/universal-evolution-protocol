import type { Api, Draft, ImportedSession, SessionItem } from './contract';
import { bankPayload, bankSummary, prompts, type Bank } from './selection';
import { wholeSkillId } from './skillCatalog';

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
  return prompts(records).map(text => text.trim())
    .filter(text => !/^(?:# AGENTS\.md instructions\b|<(?:environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions)\b)/i.test(text))
    .map(text => text.replace(/\b(?:rsi_(?:con|ctl|ing)_|sk-|gh[pousr]_)[\w-]{12,}/g, '[已隐藏]')
      .replace(/\bBearer\s+[\w./+=-]+/gi, 'Bearer [已隐藏]')
      .replace(/(\b(?:password|api[_-]?key|access[_-]?token)\s*[=:]\s*)[^\s,;]+/gi, '$1[已隐藏]'));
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
