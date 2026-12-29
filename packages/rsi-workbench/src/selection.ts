import type { Benchmark, Draft, Target } from './contract';

export interface Question { case_id: string; origin?: string; workspace_files?:string[]; statement: string; rubric: string }
export interface Bank {
  benchmark_id: string;
  allow_uneven_split?: boolean;
  manifest: { title: string; origin?: { kind?: string } };
  split: { diagnostic: string[]; holdout: string[] };
  cases: Question[];
  origin_counts?: Benchmark['origin_counts'];
  origin_kind?: string;
  synthetic_holdout?: boolean;
  draft_only?: boolean;
}
export interface BenchmarkComposition {
  diagnosticCount: number;
  holdoutCount: number;
  originKind?: string;
  isSyntheticFourCase: boolean;
  syntheticHoldout: boolean;
  counts?: Benchmark['origin_counts'];
  isSingleRealDraft: boolean;
  displayTitle: string;
  breakdownLabel?: string;
  syntheticNotice?: string;
  draftBadge?: string;
  draftReason?: string;
  splitBlockingReason?: string;
}

export const targetKey = (t: Target) => JSON.stringify([t.source_id,t.scope,t.target_id]);
export function filterBanks(banks: Benchmark[], filter: string): Benchmark[] {
  const term = filter.trim().toLowerCase();
  return banks.filter(b => b.name.toLowerCase().includes(term) || b.benchmark_id.toLowerCase().includes(term));
}

// Manual authoring takes precedence, but an arriving extraction still deserves a notice.
export function manualBenchmarkDraft(draft: Draft, benchmark?: Benchmark): Draft {
  if (!benchmark) return { ...draft, pendingBenchmarkId: undefined };
  return { ...draft, benchmark, pendingBenchmarkId: undefined, useExistingBank: undefined };
}

export function selectSavedBank(draft: Draft, benchmark: Benchmark): Draft {
  return { ...draft, benchmark, useExistingBank: true, evidence: undefined, bankEditor: undefined,
    pendingBenchmarkId: undefined, pendingNoticeBenchmark: undefined };
}

export function inspectBenchmarkComposition(
  benchmark?: Benchmark | null,
  detail?: {
    benchmark_id?: string;
    manifest?: { title?: string; origin?: { kind?: string } };
    split?: { diagnostic: string[]; holdout: string[] };
    origin_kind?: string;
    synthetic_holdout?: boolean;
    draft_only?: boolean;
    name?: string;
    cases?: {case_id: string; origin?: unknown}[];
    origin_counts?: Benchmark['origin_counts'];
  } | null,
): BenchmarkComposition {
  const diagnosticCount = detail?.split?.diagnostic?.length ?? benchmark?.diagnostic ?? 0;
  const holdoutCount = detail?.split?.holdout?.length ?? benchmark?.holdout ?? 0;
  const rawTitle = detail?.manifest?.title ?? detail?.name ?? benchmark?.name ?? benchmark?.benchmark_id ?? '';
  const originKind = benchmark?.origin_kind ?? detail?.origin_kind ?? detail?.manifest?.origin?.kind;
  const isSingleRealDraft = Boolean(
    benchmark?.draft_only || detail?.draft_only || (diagnosticCount === 1 && holdoutCount === 0),
  );
  const total = diagnosticCount + holdoutCount;
  const ids = [...(detail?.split?.diagnostic ?? []), ...(detail?.split?.holdout ?? [])];
  const origins = new Map(detail?.cases?.map(row => [row.case_id, row.origin]));
  const complete = total > 0 && ids.length === total && new Set(ids).size === total &&
    detail?.cases?.length === total && ids.every(id => origins.get(id) === 'real' || origins.get(id) === 'synthetic');
  const synthetic = ids.filter(id => origins.get(id) === 'synthetic').length;
  const stats = detail?.origin_counts ?? benchmark?.origin_counts;
  const counts = complete ? {real:total - synthetic, synthetic} : stats &&
    [stats.real, stats.synthetic].every(n => Number.isSafeInteger(n) && n >= 0) && stats.real + stats.synthetic === total ? stats : undefined;
  const syntheticHoldout = !isSingleRealDraft && Boolean(benchmark?.synthetic_holdout || detail?.synthetic_holdout ||
    detail?.split?.holdout.some(id => origins.get(id) === 'synthetic') || (holdoutCount && counts?.synthetic === total));
  const isSyntheticFourCase = syntheticHoldout && diagnosticCount === 2 && holdoutCount === 2;
  const displayTitle = syntheticHoldout && rawTitle && !rawTitle.includes('含合成测试集')
    ? `${rawTitle}（含合成测试集）`
    : rawTitle;
  const splitBlockingReason = isSingleRealDraft
    ? counts?.real === 1 && total === 1 ? '测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。' : '当前为题库草稿，请补充独立测试集后再开始优化。'
    : diagnosticCount === 0 || holdoutCount === 0
      ? '训练集和测试集都需要至少 1 道题目，当前不可开始优化。'
      : undefined;

  return {
    diagnosticCount,
    holdoutCount,
    ...(originKind ? { originKind } : {}),
    isSyntheticFourCase, syntheticHoldout, counts,
    isSingleRealDraft,
    displayTitle,
    ...(syntheticHoldout
      ? {
          breakdownLabel: counts && counts.synthetic > 0
            ? [counts.real && `${counts.real} 道真实题`, `${counts.synthetic} 道合成题`].filter(Boolean).join(' · ')
            : `训练集 ${diagnosticCount} 题 · 测试集 ${holdoutCount} 题`,
          syntheticNotice: '合成测试集不等于独立真实会话验证。',
        }
      : {}),
    ...(isSingleRealDraft
      ? {
          draftBadge: '草稿',
          draftReason: splitBlockingReason,
        }
      : {}),
    ...(splitBlockingReason ? { splitBlockingReason } : {}),
  };
}

export function bankSummary(bank: Bank): Benchmark {
  const comp = inspectBenchmarkComposition(undefined, bank);
  return {
    benchmark_id: bank.benchmark_id,
    name: bank.manifest.title || bank.benchmark_id,
    ...(bank.allow_uneven_split ? { allow_uneven_split: true } : {}),
    diagnostic: bank.split.diagnostic.length,
    holdout: bank.split.holdout.length,
    ...(comp.originKind ? { origin_kind: comp.originKind } : {}),
    ...(comp.counts ? { origin_counts: comp.counts } : {}),
    ...(comp.syntheticHoldout ? { synthetic_holdout: true } : {}),
    ...(comp.isSingleRealDraft ? { draft_only: true } : {}),
  };
}
function questionLabel(index: number, trainingCount: number) {
  return index < trainingCount ? `训练集第 ${index + 1} 题` : `测试集第 ${index - trainingCount + 1} 题`;
}
function statementIssue(training: string[], test: string[]) {
  if (!training.length && !test.length) return '请在训练集和测试集中各添加至少 1 道题。';
  if (!training.length || !test.length) return `请在${training.length ? '测试集' : '训练集'}中添加至少 1 道题。`;
  const seen = new Map<string, number>();
  for (const [index, statement] of [...training, ...test].entries()) {
    const text = statement.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!text) return `请补全${questionLabel(index, training.length)}的题干。`;
    const duplicate = seen.get(text);
    if (duplicate !== undefined) {
      return `${questionLabel(index, training.length)}与${questionLabel(duplicate, training.length)}的题干重复，请替换其中一道。`;
    }
    seen.set(text, index);
  }
}
export function validateBankSelection(training: string[], test: string[], allowUneven = false): { error?: string; notice?: string } {
  const error = statementIssue(training, test);
  if (error) return { error };
  if (!allowUneven && Math.abs(training.length - test.length) > 1) {
    return {
      notice: `训练集 ${training.length} 题与测试集 ${test.length} 题数量差超过 1，可选用并用于「固定版本复验」模式。`,
    };
  }
  return {};
}
export function validateGroups(training: string[], test: string[]) {
  const error = statementIssue(training, test);
  if (error) return error;
  if (Math.abs(training.length-test.length)>1) return '训练集和测试集的题数最多相差 1 道。';
}
export type RecordBody = { type?:string; role?:string; text?:string; content?:unknown };
export function prompts(records: (RecordBody & {payload?:RecordBody;body?:RecordBody})[]) {
  const visible = (type?:string) => !type || ['message','text','model_msg'].includes(type);
  return records.flatMap(record => {
    const body = record.payload ?? record.body ?? record;
    if (!visible(record.type) || !visible(body.type) || body.role !== 'user') return [];
    const text = typeof body.text === 'string' ? body.text : body.content;
    return typeof text === 'string' && text.trim() ? [text.trim()] : [];
  });
}
export type Item = {statement:string;rubric:string};
export function bankPayload(title:string,training:Item[],test:Item[]) {
  const error = validateGroups(training.map(t=>t.statement),test.map(t=>t.statement));
  if (error) throw new Error(error);
  const all = [...training,...test];
  if (!title.trim()) throw new Error('请填写题库名称。');
  const missingRubric = all.findIndex(t=>!t.rubric.trim());
  if (missingRubric !== -1) throw new Error(`请填写${questionLabel(missingRubric, training.length)}的评分规则。`);
  const id = 'bench-' + crypto.randomUUID();
  const cases = all.map(({statement,rubric},i)=>({id:`CASE-${String(i+1).padStart(4,'0')}-question`,
    statement:statement.trim(),prompt:statement.trim(),rubric:rubric.trim(),workspace_files:[]}));
  return {format:'pr48_legacy', benchmark:{id,title:title.trim()},cases,
    split:{diagnostic:cases.slice(0,training.length).map(t=>t.id),holdout:cases.slice(training.length).map(t=>t.id)}};
}
