import { useEffect, useRef, useState } from 'react';
import type { Benchmark, Draft, PanelProps } from './contract';
import { githubLink, localSource, previewSource, previewSplit, verifyBank, type BankChoice } from './benchmarkSource';
import { benchmarkPrompt, boundTarget, contactBoundSession } from './benchmarkAgent';
import { usePenguinTarget } from './usePenguinTarget';
import { hasSavedSessions } from './canvasState';
import { mapLimited } from './skillCatalog';
import { generateFromSessions, generationIssue, readTask, splitSessions } from './sessionTasks';
import SessionLibrary from './SessionLibrary';
import './benchmark-picker.css';

type Group = 'diagnostic' | 'holdout';
type Item = {case_id: string; question: string; rubric: string};
type Upload = {benchmark_id: string; name: string} & Record<Group, Item[]>;
const labels = {diagnostic:'训练集', holdout:'测试集'};

function cases(input: unknown, label: string): Item[] {
  if (!Array.isArray(input) || !input.length) throw new Error(`${label}为空或未指定划分。`);
  return input.map((item, i) => {
    const {case_id, question, rubric} = item ?? {};
    if (![case_id, question, rubric].every(value => typeof value === 'string' && value.trim())) {
      throw new Error(`${label}第 ${i+1} 题需要 case_id、question 和 rubric。`);
    }
    return {case_id, question, rubric};
  });
}

export function parseBenchmark(input: Record<string, unknown>): Upload {
  const diagnostic = cases(input.diagnostic, labels.diagnostic);
  const holdout = cases(input.holdout, labels.holdout);
  const all = [...diagnostic, ...holdout];
  if (new Set(all.map(item => item.case_id.trim())).size !== all.length ||
      new Set(all.map(item => item.question.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase())).size !== all.length) {
    throw new Error('训练集或测试集有重复题目或 ID，请检查两个分组。');
  }
  if (typeof input.benchmark_id !== 'string' || !input.benchmark_id.trim() || typeof input.name !== 'string' || !input.name.trim()) {
    throw new Error('请填写题库 ID 和名称。');
  }
  return {benchmark_id:input.benchmark_id.trim(), name:input.name.trim(), diagnostic, holdout};
}

type Props = PanelProps & {onSave: (draft: Draft) => void};
type Mode = 'home' | 'trace' | 'github' | 'local' | 'agent';

export default function BenchmarkPicker(p: Props) {
  return <Picker key={JSON.stringify([p.overview.namespace,p.canvasId])} {...p}/>;
}

function Picker(p: Props) {
  const [mode, setMode] = useState<Mode>('home');
  const [preview, setPreview] = useState<Draft>();
  const [files, setFiles] = useState<File[]>([]);
  const [link, setLink] = useState('');
  const [choice, inspect] = useState<BankChoice>();
  const [train, setTrain] = useState('');
  const [prompt, setPrompt] = useState('');
  const [verified, verify] = useState('');
  const [sent, setSent] = useState(false);
  const [notice, notify] = useState('');
  const [busy, pending] = useState(false);
  const [error, fail] = useState('');
  const controller = useRef<AbortController | null>(null);
  const target = usePenguinTarget({host:p.host ?? 'browser', overview:p.overview, boundSessionId:p.boundSessionId});
  const sessionId = boundTarget(target);
  useEffect(() => () => controller.current?.abort(), []);
  async function run(task: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const ac = new AbortController();
    controller.current = ac; pending(true); fail('');
    try { await task(ac.signal); }
    catch (err) { if (!ac.signal.aborted) fail(err instanceof Error ? err.message : '请核对原题库后重新检查。'); }
    finally { pending(false); controller.current = null; }
  }
  function reset(next: Mode) {
    setMode(next); setPreview(undefined); inspect(undefined); setFiles([]); setTrain(''); fail(''); notify(''); setPrompt(''); setSent(false); verify('');
  }
  function preflight() {
    void run(async signal => {
      const source = mode === 'local' ? await localSource(files, signal) : {github_url:githubLink(link)};
      const result = await previewSource(p.api, source, signal);
      signal.throwIfAborted();
      inspect(result);
    });
  }
  function reuse(summary: Benchmark) {
    void run(async signal => {
      inspect(undefined);
      const bank = await verifyBank(p.api, {kind:'reuse', bank:summary}, signal);
      signal.throwIfAborted();
      inspect({kind:'reuse', bank});
    });
  }
  function confirm(selected: BankChoice) {
    void run(async signal => {
      const bank = selected.kind === 'import' ? await verifyBank(p.api, selected, signal) : selected.bank;
      signal.throwIfAborted();
      if (selected.kind === 'import') p.refresh();
      p.onSave({...p.draft, benchmark:bank, useExistingBank:true, pendingNoticeBenchmark:undefined, pendingBenchmarkId:undefined});
    });
  }
  function row(b: Benchmark) {
    return <button className="bank-row" data-benchmark={b.benchmark_id} key={b.benchmark_id} aria-pressed={choice?.kind==='reuse' && choice.bank.benchmark_id===b.benchmark_id} disabled={busy} onClick={() => reuse(b)}>
      {b.name} · {b.benchmark_id}<small>训练集 {b.diagnostic} / 测试集 {b.holdout}{b.draft_only ? ' · 仅草稿' : b.synthetic_holdout ? ' · 含合成测试集' : ''}</small>
    </button>;
  }
  function choose(input: HTMLInputElement) {
    setFiles(Array.from(input.files ?? [])); input.value = ''; fail('');
  }
  const banks = p.overview.benchmarks;
  const agent = mode === 'agent';
  const bank = choice?.bank;
  const unassigned = choice?.kind === 'import' && choice.bank.needs_split ? choice.bank.case_ids : undefined;
  const splitReady = unassigned && Number.isSafeInteger(Number(train)) && Number(train) > 0 && Number(train) < unassigned.length;
  const methods = <div className="bank-methods" role="group" aria-label="题库来源">
    <button disabled={busy} aria-pressed={mode==='trace'} onClick={()=>reset('trace')}>根据 Trace 生成题库</button>
    <button disabled={busy} aria-pressed={mode!=='trace'} onClick={()=>reset('home')}>导入题库</button>
  </div>;
  if (mode === 'trace') {
    const ready = !p.experiment && hasSavedSessions(p.draft);
    const rows = p.draft.imported ?? p.draft.restoreSessions ?? [];
    const split = splitSessions(preview?.imported ?? [], preview?.source?.source_id ?? '');
    const issue = preview && generationIssue(preview);
    const prepare = () => ready && run(async signal => {
      const imported = p.draft.imported ?? await mapLimited(p.draft.restoreSessions ?? [], signal,
        row => readTask(p.api, row, signal));
      signal.throwIfAborted();
      setPreview({...p.draft, imported, restoreSessions:undefined, sessionIndex:undefined,
        selectedSessions:undefined, selectedTurns:undefined, materialAllowed:true, useExistingBank:false, benchmark:undefined});
    });
    const build = () => ready && preview && !issue && run(async signal => {
      const benchmark = await generateFromSessions(p.api, preview, signal);
      signal.throwIfAborted();
      p.refresh();
      if (!benchmark.content_sha256 || !benchmark.split_digest || benchmark.draft_only) {
        throw new Error('无法核实新题库版本。请在题库列表中检查。');
      }
      // Only training traces may be shared with the Teacher.
      const evidence = preview.evidence?.filter(id => split.training.some(t => t.session_id === id));
      p.onSave({...preview, benchmark, evidence, pendingNoticeBenchmark:undefined, pendingBenchmarkId:undefined});
    });
    return <section className="desktop-tools step-form benchmark-picker" aria-busy={busy}>
      {methods}
      {preview ? <>
        <p>训练 {split.training.length} 题 · 独立测试 {split.test.length} 题。仅训练题的会话可用作训练证据。</p>
        <fieldset disabled={busy}><SessionLibrary {...p} draft={preview} reviewOnly setDraft={change=>setPreview(current=>
          typeof change === 'function' ? current && change(current) : change)}/></fieldset>
      </> : !ready || rows.length < 2 ? <p>请在第 4 步至少选择两条任务不同的对话，或直接导入题库。</p>
        : <p>从已选的 {rows.length} 条对话中各提取一个任务，去重后交替分入训练集和测试集。可在预览时修改题目和评分规则。</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={()=>p.open(null)}>取消</button>
        {!ready || rows.length < 2 ? <button onClick={()=>p.open('sessions')}>选择历史会话</button>
          : preview ? <button className="primary" disabled={busy || !!issue} onClick={build}>{busy ? '正在生成…' : '确认生成并使用'}</button>
          : <button className="primary" disabled={busy} onClick={prepare}>{busy ? '正在读取…' : '授权读取并预览'}</button>}
      </footer>
    </section>;
  }
  return <section className="desktop-tools step-form benchmark-picker" aria-busy={busy}>
    {methods}
    {mode==='home' && <>
      <div className="bank-methods"><button disabled={busy} onClick={() => reset('github')}>手动导入</button>
        <button disabled={busy} onClick={() => reset('agent')}>让 Agent 导入</button></div>
      {!!banks.length && <><strong>复用已有题库</strong><div className="step-choices">{banks.map(row)}</div></>}
    </>}
    {choice && bank ? <div role="status">
      <strong>{bank.name}{choice.kind === 'reuse' && ` · ${bank.benchmark_id} · 训练 ${bank.diagnostic} / 独立测试 ${bank.holdout}`}</strong>
      {bank.draft_only && <p>仅草稿 · 不能用于实验{choice.kind === 'import' && choice.bank.format === 'harbor' ? '。缺少文本评分标准，请为每题提供 rubric.md 或使用已配置的 Harbor 运行器。' : '。'}</p>}
      {bank.synthetic_holdout && <p>含合成测试集</p>}
      {choice.kind === 'import' && <>
        {unassigned ? <>
          <p>共 {unassigned.length} 题，题库未指定划分。按题号顺序，前几题用于训练？</p>
          <label>训练题数<input type="number" min={1} max={unassigned.length-1} value={train}
            disabled={busy} onChange={e=>setTrain(e.target.value)}/></label>
          {splitReady && <small>其余 {unassigned.length-Number(train)} 题用于独立测试</small>}
          <details><summary>查看题号顺序</summary>{unassigned.join('、')}</details>
        </> : <p>{choice.bank.format === 'harbor' ? 'Harbor' : '标准题库'} · 训练集 {bank.diagnostic} / 测试集 {bank.holdout}</p>}
        {choice.bank.grading === 'text_rubric' && <small>用题库自带的文本标准评分，不运行仓库脚本。</small>}
        <p>{agent ? '已用同一链接重新预检，请与 Agent 报告核对。' : '预检完成。'}尚未保存，未验证实际运行。</p>
      </>}
      <p>版本 {(choice.kind === 'import' && choice.bank.snapshot_sha || bank.content_sha256)?.slice(0,12)}</p>
      <details><summary>查看版本详情</summary>
        {choice.kind === 'import' && choice.bank.snapshot_sha && <p>提交 {choice.bank.snapshot_sha}</p>}
        <p>内容 {bank.content_sha256}</p><p>划分 {bank.split_digest}</p>
      </details>
    </div> : mode === 'home' ? null : <>
      {!agent && <div className="bank-methods">
        <button disabled={busy} aria-pressed={mode === 'github'} onClick={() => reset('github')}>GitHub 链接</button>
        <button disabled={busy} aria-pressed={mode === 'local'} onClick={() => reset('local')}>本地文件</button>
      </div>}
      {mode === 'local' ? <>
        <label>选择 ZIP 或题库文件<input aria-label="选择文件" type="file" disabled={busy} onChange={e => choose(e.currentTarget)}/></label>
        <label>选择文件夹<input type="file" multiple {...{webkitdirectory:''}} disabled={busy} onChange={e => choose(e.currentTarget)}/></label>
        {!!files.length && <p>已选择 {files.length === 1 ? files[0]!.name : `${files.length} 个文件`}</p>}
        <small>确认后才读取并上传至 UEP 预检。请选择不含凭据的题库，合计不超过 10 MiB。</small>
      </> : <>
        <input type="url" aria-label="GitHub 链接" autoComplete="off" placeholder="GitHub 仓库或 Harbor 子目录链接" disabled={busy}
          value={link} onChange={e => { setLink(e.target.value); reset(mode); }}/>
        <small>{agent ? '生成 Prompt 不会下载或保存题库。' : '确认后由 UEP 下载并自动识别题库，仅预检，不保存。'}</small>
      </>}
      {agent && prompt && <>
        <textarea readOnly rows={5} aria-label="题库导入 Prompt" value={prompt}/>
        <button disabled={busy} onClick={() => run(async signal => {
          if (!navigator.clipboard) throw new Error('请手动复制上方 Prompt。');
          await navigator.clipboard.writeText(prompt); signal.throwIfAborted(); notify('已复制，尚未导入。');
        })}>复制 Prompt</button>
        {sessionId && !sent && (verified === target.key
          ? <button disabled={busy} onClick={() => run(async signal => {
            setSent(true); await contactBoundSession(target, signal, prompt); notify('已发送 Prompt，尚未导入。');
          })}>发送到已验证会话 · {sessionId}</button>
          : <button disabled={busy} onClick={() => run(async signal => {
            await contactBoundSession(target, signal); verify(target.key);
          })}>验证已绑定会话 · {sessionId}</button>)}
        {notice && <p role="status">{notice}</p>}
        <small>请在 Penguin 完成只读预检后回来核对。此处不会自动接收结果，核对时会重新下载预检，未经确认不会保存。</small>
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
    {busy && <small role="status">处理中…</small>}
    <footer>
      <button disabled={busy} onClick={() => p.open(null)}>取消</button>
      {mode !== 'home' && <button disabled={busy} onClick={() => { if (choice) { inspect(undefined); fail(''); } else reset('home'); }}>返回</button>}
      {choice && unassigned ? <button className="primary" disabled={busy || !splitReady}
        onClick={() => run(async signal=>inspect(await previewSplit(p.api,choice,Number(train),signal)))}>核对划分</button>
        : choice ? !(choice.kind === 'reuse' && bank?.draft_only) && <button className="primary" disabled={busy} onClick={() => confirm(choice)}>{choice.kind === 'reuse' ? '确认使用此版本' : bank?.draft_only ? '确认保存草稿' : '确认导入并使用'}</button>
        : agent && !prompt ? <button className="primary" disabled={busy || !link.trim()} onClick={() => run(async () => setPrompt(benchmarkPrompt(link,p.canvasId)))}>生成 Prompt</button>
        : mode !== 'home' && <button className="primary" disabled={busy || (mode === 'local' ? !files.length : !link.trim())} onClick={preflight}>{agent ? '核对导入结果' : '确认预检'}</button>}
    </footer>
  </section>;
}
