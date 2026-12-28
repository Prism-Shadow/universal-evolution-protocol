import { useLayoutEffect, useRef, useState } from 'react';
import type { PanelProps } from './contract';
import SessionLibrary from './SessionLibrary';
import { saveBank } from './sessionTasks';
import {
  bankPayload,
  bankSummary,
  filterBanks,
  inspectBenchmarkComposition,
  selectSavedBank,
  validateBankSelection,
  type Bank,
  type Item,
} from './selection';

type Group = 'diagnostic' | 'holdout';
const labels = {diagnostic:'训练集',holdout:'测试集'};
const groups: Group[] = ['diagnostic','holdout'];
const blank = () => ({statement:'',rubric:''});

export default function Library(props:PanelProps) {
  if (props.node === 'sessions') return <SessionLibrary {...props}/>;
  return <BenchmarkLibrary {...props}/>;
}

function BenchmarkLibrary({draft,setDraft,overview,api,open,refresh,experiment,scanSessions}:PanelProps) {
  const [error,fail] = useState('');
  const [pending,setPending] = useState<'read'|'save'>();
  const busy = !!pending;
  const [detail,show] = useState<Bank>();
  const [filter,setFilter] = useState('');
  const editor = draft.bankEditor ?? { title:'', diagnostic:[], holdout:[] };
  const editing = !!draft.bankEditor && !experiment;
  function edit(next: typeof draft.bankEditor) {
    setDraft(current => ({...current,bankEditor:next,pendingBenchmarkId:undefined}));
  }
  const controller = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(()=>{
    if (!error) return;
    errorRef.current?.focus({preventScroll:true});
    errorRef.current?.scrollIntoView({block:'center'});
  }, [error]);
  const locked = !!experiment;
  const task = async (kind:'read'|'save',action:(signal:AbortSignal)=>Promise<void>) => {
    if (controller.current) return;
    const request = new AbortController();
    controller.current=request;setPending(kind);fail('');
    try {await action(request.signal);}
    catch(e) {if (!request.signal.aborted) fail((e as Error).message);}
    finally {if (!request.signal.aborted) {controller.current=null;setPending(undefined);}}
  };
  const initialInspectId = draft.pendingNoticeBenchmark?.benchmark_id ?? draft.benchmark?.benchmark_id;
  useLayoutEffect(()=>()=>{
    controller.current?.abort();
    controller.current=null;
  }, []);
  useLayoutEffect(()=>{
    // A new result can replace a read, never the editor's in-flight import.
    if (editing || !initialInspectId) return;
    controller.current?.abort();
    controller.current=null;
    inspect(initialInspectId);
  }, [initialInspectId]);
  function inspect(id:string) {
    show(undefined);
    void task('read',async signal=>{
      const {benchmark}=await api<{benchmark:Bank}>('/benchmarks/'+encodeURIComponent(id),undefined,signal);
      if (signal.aborted) return;
      if (benchmark.benchmark_id!==id) throw new Error('返回的题库与当前实验不匹配。');
      show(benchmark);
    });
  }
  function choose(bank:Bank) {
    setDraft(current=>selectSavedBank(current,bankSummary(bank)));
    open(null);
  }
  function changeItems(group:Group,items:Item[]) {
    fail('');
    edit({...editor,[group]:items});
  }
  function add(group:Group,item=blank()) {
    changeItems(group,[...editor[group],item]);
  }
  function save() {
    void task('save',async signal=>{
      const payload=bankPayload(editor.title,editor.diagnostic,editor.holdout);
      const benchmark=await saveBank(api,payload,signal);
      if (signal.aborted) return;
      setDraft(current=>({
        ...selectSavedBank(current,benchmark), pendingNoticeBenchmark:current.pendingNoticeBenchmark,
      }));
      refresh();open(null);
    });
  }
  const banks = filterBanks(overview.benchmarks,filter);
  const byId = new Map(detail?.cases.map(item=>[item.case_id,item]));
  const statements = (g:Group)=>detail!.split[g].map(id=>byId.get(id)?.statement ?? '');
  const selectionCheck = detail ? validateBankSelection(statements('diagnostic'),statements('holdout'),detail.allow_uneven_split) : undefined;
  const detailComp = detail ? inspectBenchmarkComposition(bankSummary(detail), detail) : undefined;
  const issue = detailComp?.draftReason ?? selectionCheck?.error;
  const notice = selectionCheck?.notice;
  const alert = error && <p role="alert" tabIndex={-1} ref={errorRef}>{error}</p>;
  const showList = pending !== 'read' && !detail;
  return <section className="desktop-tools" aria-busy={busy}>
    {pending === 'read' && <small role="status">正在读取题库…</small>}
    {showList && <h3>{locked ? '已有题库' : '选择已有题库'}</h3>}
      {showList && overview.benchmarks.length > 0 && <>
        <input type="search" aria-label="搜索题库" placeholder="搜索题库名称或 ID" value={filter} onChange={ev=>setFilter(ev.target.value)}/>
        {!banks.length && <small>没有匹配的题库。</small>}
      </>}
      {showList && banks.map(b=>{
        const comp = inspectBenchmarkComposition(b);
        return <button key={b.benchmark_id} disabled={busy} onClick={()=>inspect(b.benchmark_id)}>
          <span>{comp.displayTitle}{comp.isSingleRealDraft ? ' · 草稿' : ''}</span>
          <small title={b.benchmark_id}>
            {b.name!==b.benchmark_id && `${b.benchmark_id.length > 24 ? '…' + b.benchmark_id.slice(-8) : b.benchmark_id} · `}
            {comp.isSingleRealDraft
              ? '测试集为空：仅导入 1 道真实题草稿，补充测试集后才能开始优化。'
              : comp.isSyntheticFourCase
                ? '1 道真实题 · 3 道合成题 · 合成测试集不等于独立真实会话验证。'
                : b.diagnostic !== undefined && b.holdout !== undefined
                  ? `训练集 ${b.diagnostic} 题 · 测试集 ${b.holdout} 题`
                  : '查看题目和分组'}
          </small>
        </button>;
      })}

      {detail && <><div className="tool-line"><h3>{detailComp?.displayTitle ?? detail.manifest.title}</h3>
        <div className="tool-line">
          {detailComp?.isSingleRealDraft && <span className="rsi-bench-badge rsi-bench-badge--draft">草稿</span>}
          {detailComp?.isSyntheticFourCase && <span className="rsi-bench-badge rsi-bench-badge--synth">含合成测试集</span>}
          <button disabled={busy} onClick={()=>show(undefined)}>管理题库</button>
        </div></div>
        {detailComp?.isSyntheticFourCase && (
          <div className="rsi-bench-notice" role="status">
            <strong>{detailComp.breakdownLabel}</strong>
            <small>{detailComp.syntheticNotice}</small>
          </div>
        )}
        {detailComp?.isSingleRealDraft && (
          <div className="rsi-bench-notice rsi-bench-notice--draft" role="status">
            <strong>草稿</strong>
            <small>{detailComp.draftReason}</small>
          </div>
        )}
        {groups.map(g=><section key={g}><strong>{labels[g]} · {detail.split[g].length} 题</strong>
          {detail.split[g].map(id=>{const item=byId.get(id);return item && <details key={id}>
            <summary>{item.statement.length > 90 ? `${item.statement.slice(0,90)}…` : item.statement}</summary>
            {item.statement.length > 90 && <p>{item.statement}</p>}
            <small className="bank-rubric"><strong>评分规则</strong>
              {item.rubric.replace(/^# Scoring rubric for [^\n]+ \(max 100 points\)\s*/, '')}
            </small>
            {editing && !item.workspace_files?.length && <button disabled={busy} onClick={()=>add(g,{statement:item.statement,rubric:item.rubric})}>添加至新题库{labels[g]}</button>}
          </details>;})}</section>)}
        {issue && <p role="alert">{issue}</p>}
        {!issue && notice && <small role="status">{notice}</small>}
        {!locked && !editing && draft.benchmark?.benchmark_id!==detail.benchmark_id && <button className="primary" disabled={!!issue||busy} onClick={()=>choose(detail)}>使用此题库</button>}</>}
      {showList && !editing && !locked && <div className="tool-line bank-actions"><button onClick={()=>{fail('');edit(editor);}}>新建题库</button>
        {draft.source && <button onClick={()=>draft.imported?.length || draft.restoreSessions?.length || draft.sessionIndex ? open('sessions') : scanSessions?.()}>从会话生成</button>}</div>}
    {editing && <fieldset disabled={busy}>
      <legend>新题库</legend><input autoFocus aria-label="题库名称" placeholder="题库名称" value={editor.title} onChange={e=>{fail('');edit({...editor,title:e.target.value});}}/>
      <small>测试集应来自独立题源。可以展开上方题库，选择不依赖工作区文件的测试题。</small>
      {groups.map(g=><section key={g}><h3>{labels[g]} · {editor[g].length} 题</h3>
        {editor[g].map((item,i)=><article key={i}>
          {(['statement','rubric'] as const).map(field=><textarea key={field} rows={3} value={item[field]}
            aria-label={`${labels[g]}第 ${i+1} 题${field==='statement'?'题干':'评分规则'}`} placeholder={field==='statement'?'题干':'评分规则'}
            onChange={e=>changeItems(g,editor[g].map((x,j)=>i===j?{...x,[field]:e.target.value}:x))}/>)}
          <button onClick={()=>changeItems(g,editor[g].filter((_,j)=>j!==i))}>移除{labels[g]}第 {i+1} 题</button>
        </article>)}<button onClick={()=>add(g)}>添加{labels[g]}题目</button></section>)}
      {alert}
      <button className="primary" onClick={save}>{pending === 'save' ? '正在保存题库…' : '确认分组，保存并选用'}</button>
      <button onClick={()=>{fail('');edit(undefined);}}>放弃新题库草稿</button>
    </fieldset>}
    {!editing && alert}
  </section>;
}
