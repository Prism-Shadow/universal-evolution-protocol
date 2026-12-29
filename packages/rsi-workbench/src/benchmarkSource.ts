import type { Api, Benchmark } from './contract';
import { bankSummary, type Bank } from './selection';

type Split = {diagnostic:string[]; holdout:string[]};
type Source = ({github_url:string} | {zip_base64:string} | {files:{rel_path:string; content_base64:string}[]})
  & {split?:Split; snapshot_sha?:string};
type Status = 'draft'|'published'|'failed';
type Checked = Benchmark & {status:Status; format:'harbor'|'official'; runtime_verified:false; snapshot_sha?:string;
  needs_split?:boolean; case_ids?:string[]; split?:Split; grading?:'text_rubric'};
type Detail = Bank & {manifest:{status?:Status}} & Pick<Benchmark,'content_sha256'|'split_digest'>;
export type BankChoice = {kind:'reuse'; bank:Benchmark} | {kind:'import'; bank:Checked; source:Source};

export function githubLink(raw: string) {
  const link = raw.trim().replace(/\/$/, '');
  if (link.length > 1024 || !/^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[\w.-]+(?:\/tree\/[\w.-]+(?:\/[\w.-]+)*)?$/.test(link) ||
      link.split('/').some(part => part === '.' || part === '..') || /gh[pousr]_|github_pat_/i.test(link)) {
    throw new Error('请使用不带凭据或参数的 GitHub 仓库或子目录链接。');
  }
  return link;
}

export async function localSource(files: File[], signal: AbortSignal): Promise<Source> {
  const zip = files.length === 1 && !files[0]!.webkitRelativePath && /\.zip$/i.test(files[0]!.name);
  const mb = 1024 * 1024;
  if (!files.length || files.length > 1000 || files.reduce((sum, f) => sum + f.size, 0) > 10 * mb ||
      (!zip && files.some(f => f.size > 2 * mb))) throw new Error('请选择最多 1000 个文件，单个不超过 2 MiB，合计或 ZIP 不超过 10 MiB。');
  const entries = [];
  for (const file of files) {
    signal.throwIfAborted();
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    if (zip) return {zip_base64:btoa(binary)};
    entries.push({rel_path:file.webkitRelativePath || file.name, content_base64:btoa(binary)});
  }
  return {files:entries};
}

export async function previewSource(api: Api, source: Source, signal: AbortSignal): Promise<BankChoice> {
  signal.throwIfAborted();
  const bank = await api<Checked>('/benchmarks/import', {format:'workbench_source', ...source, preview:true}, signal);
  signal.throwIfAborted();
  if (!bank.benchmark_id || !bank.name || !bank.content_sha256 || !bank.split_digest || bank.runtime_verified !== false ||
      !['harbor','official'].includes(bank.format) || !['draft','published'].includes(bank.status) ||
      (bank.format === 'harbor' && bank.status === 'published' && bank.grading !== 'text_rubric') ||
      (bank.needs_split ? !bank.case_ids || bank.case_ids.length < 2 || !!source.split :
        ![bank.diagnostic,bank.holdout].every(n => Number.isSafeInteger(n) && n! > 0)) ||
      ('github_url' in source && !/^[a-f0-9]{40}$/i.test(bank.snapshot_sha ?? ''))) throw new Error('无法核实题库版本或划分，请重新预检。');
  return {kind:'import', bank:{...bank, draft_only:bank.status !== 'published'}, source};
}

export async function previewSplit(api:Api, choice:BankChoice, count:number, signal:AbortSignal) {
  if (choice.kind !== 'import' || !choice.bank.needs_split) throw new Error('请保持原题库划分。');
  const {case_ids:ids, snapshot_sha} = choice.bank;
  if (!ids || !Number.isSafeInteger(count) || count <= 0 || count >= ids.length) throw new Error('训练集和测试集各需至少一道题。');
  const split = {diagnostic:ids.slice(0,count), holdout:ids.slice(count)};
  const next = await previewSource(api, {...choice.source, split, ...(snapshot_sha ? {snapshot_sha} : {})}, signal);
  if (next.kind !== 'import' || next.bank.snapshot_sha !== snapshot_sha ||
      next.bank.content_sha256 !== choice.bank.content_sha256 ||
      JSON.stringify(next.bank.split) !== JSON.stringify(split)) throw new Error('预检内容或划分发生变化，请重新选择。');
  return next;
}

export async function verifyBank(api: Api, choice: BankChoice, signal: AbortSignal): Promise<Benchmark> {
  if (choice.kind === 'import' && choice.bank.needs_split) throw new Error('请先确认题库划分。');
  const {bank} = choice;
  const {benchmark} = choice.kind === 'reuse'
    ? await api<{benchmark:Detail}>(`/benchmarks/${encodeURIComponent(bank.benchmark_id)}`, undefined, signal)
    : await api<{benchmark:Detail}>('/benchmarks/import', {
      format:'workbench_source', ...choice.source, preview:false,
      expected_content_sha256:bank.content_sha256, expected_split_digest:bank.split_digest,
      ...('github_url' in choice.source ? {snapshot_sha:choice.bank.snapshot_sha} : {}),
    }, signal);
  signal.throwIfAborted();
  if (benchmark?.benchmark_id !== bank.benchmark_id || !benchmark.content_sha256 || !benchmark.split_digest ||
      (choice.kind === 'import' && benchmark.manifest?.status !== choice.bank.status) ||
      (bank.content_sha256 && bank.content_sha256 !== benchmark.content_sha256) ||
      (bank.split_digest && bank.split_digest !== benchmark.split_digest) ||
      (bank.diagnostic != null && bank.diagnostic !== benchmark.split?.diagnostic?.length) ||
      (bank.holdout != null && bank.holdout !== benchmark.split?.holdout?.length)) {
    throw new Error(choice.kind === 'reuse' ? '题库版本变化，请刷新后重选。' : '导入回执不一致，请核对已导入版本。');
  }
  const result = bankSummary(benchmark);
  if (bank.draft_only || (benchmark.manifest.status && benchmark.manifest.status !== 'published') || !result.diagnostic || !result.holdout) result.draft_only = true;
  return {...result, content_sha256:benchmark.content_sha256, split_digest:benchmark.split_digest};
}
