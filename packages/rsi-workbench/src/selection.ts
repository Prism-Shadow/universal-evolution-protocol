import type { Benchmark, Target } from './contract';

export interface Question { case_id: string; workspace_files?:string[]; statement: string; rubric: string }
export interface Bank {
  benchmark_id: string;
  manifest: { title: string };
  split: { diagnostic: string[]; holdout: string[] };
  cases: Question[];
}
export const targetKey = (t: Target) => JSON.stringify([t.source_id,t.scope,t.target_id]);
export function filterBanks(banks: Benchmark[], filter: string): Benchmark[] {
  const term = filter.trim().toLowerCase();
  return banks.filter(b => b.name.toLowerCase().includes(term) || b.benchmark_id.toLowerCase().includes(term));
}
export function bankSummary(bank: Bank): Benchmark {
  return { benchmark_id: bank.benchmark_id, name: bank.manifest.title || bank.benchmark_id,
    diagnostic: bank.split.diagnostic.length, holdout: bank.split.holdout.length };
}
export function validateBankSelection(training: string[], test: string[]): { error?: string; notice?: string } {
  if (!training.length || !test.length) {
    return { error: '训练集和测试集都需要至少 1 道题目。' };
  }
  const texts = [...training, ...test].map(t => t.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase());
  if (texts.includes('')) return { error: '请补全题干。' };
  if (new Set(texts).size !== texts.length) return { error: '有重复的题干，请替换后再继续。' };
  if (Math.abs(training.length - test.length) > 1) {
    return {
      notice: `训练集 ${training.length} 题与测试集 ${test.length} 题数量差超过 1，可选用并用于「固定版本复验」模式。`,
    };
  }
  return {};
}
export function validateGroups(training: string[], test: string[]) {
  if (!training.length || !test.length || Math.abs(training.length-test.length)>1)
    return '训练集和测试集都需要题目，题数最多相差 1。';
  const texts = [...training,...test].map(t => t.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase());
  if (texts.includes('')) return '请补全题干。';
  if (new Set(texts).size !== texts.length) return '有重复的题干，请替换后再继续。';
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
  if (!title.trim() || all.some(t=>!t.rubric.trim())) throw new Error('请填写题库名称和每道题的评分规则。');
  const id = 'bench-' + crypto.randomUUID();
  const cases = all.map(({statement,rubric},i)=>({id:`CASE-${String(i+1).padStart(4,'0')}-question`,
    statement:statement.trim(),prompt:statement.trim(),rubric:rubric.trim(),workspace_files:[]}));
  return {format:'pr48_legacy', benchmark:{id,title:title.trim()},cases,
    split:{diagnostic:cases.slice(0,training.length).map(t=>t.id),holdout:cases.slice(training.length).map(t=>t.id)}};
}
