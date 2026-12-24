import { useEffect, useRef, useState } from 'react';
import type { PanelProps } from './contract';
import { bankPayload, bankSummary, filterBanks, prompts, validateGroups, type Bank, type Item } from './selection';

type Session = {session_id:string;source_id:string;started_at?:string};
type Group = 'diagnostic' | 'holdout';
const labels = {diagnostic:'训练集',holdout:'测试集'};
const groups: Group[] = ['diagnostic','holdout'];
const blank = () => ({statement:'',rubric:''});

export default function Library({draft,setDraft,overview,api,open,node,refresh,experiment}:PanelProps) {
  const [error,fail] = useState('');
  const [busy,setBusy] = useState(false);
  const [detail,show] = useState<Bank>();
  const [session,review] = useState<{id:string;questions:string[]}>();
  const [sessions,list] = useState<Session[]>([]);
  const [hasMore,more] = useState(false);
  const [filter,setFilter] = useState('');
  const [title,rename] = useState('');
  const [editor,edit] = useState<Record<Group,Item[]>>({diagnostic:[],holdout:[]});
  const [editing,compose] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const source = draft.source?.source_id;
  const locked = !!experiment;
  const evidence = draft.evidence ?? [];
  const fromSessions = node==='sessions';
  const active = session && evidence.includes(session.id);
  const task = async (action:(signal:AbortSignal)=>Promise<void>) => {
    if (controller.current) return;
    const request = new AbortController();
    controller.current=request;setBusy(true);fail('');
    try {await action(request.signal);}
    catch(e) {if (!request.signal.aborted) fail((e as Error).message);}
    finally {if (!request.signal.aborted) {controller.current=null;setBusy(false);}}
  };
  function load(offset:number) {
    if (!source) return;
    void task(async signal=>{
      const result=await api<{sessions:Session[];total:number}>(`/sessions?source_id=${encodeURIComponent(source)}&limit=25&offset=${offset}`,undefined,signal);
      if (signal.aborted) return;
      list(prev=>[...(offset?prev:[]),...result.sessions.filter(s=>s.source_id===source)]);
      more(result.sessions.length>0 && result.total>offset+result.sessions.length);
    });
  }
  useEffect(()=>{
    if (fromSessions) load(0);
    return ()=>{controller.current?.abort();controller.current=null;};
  },[source,fromSessions]);
  function preview(s:Session) {
    review(undefined);
    void task(async signal=>{
      const result=await api<{session:Session;records:Parameters<typeof prompts>[0]}>(`/sessions/${encodeURIComponent(s.source_id)}/${encodeURIComponent(s.session_id)}`,undefined,signal);
      if (signal.aborted) return;
      if (result.session.source_id!==source || result.session.session_id!==s.session_id) throw new Error('会话来源变化，请重新选择。');
      review({id:s.session_id,questions:prompts(result.records)});
    });
  }
  function inspect(id:string) {
    show(undefined);
    void task(async signal=>{
      const {benchmark}=await api<{benchmark:Bank}>('/benchmarks/'+encodeURIComponent(id),undefined,signal);
      if (!signal.aborted && benchmark.benchmark_id===id) show(benchmark);
    });
  }
  function choose(bank:Bank) {
    setDraft({...draft,benchmark:bankSummary(bank)});
    open(draft.target?'engine':'skill');
  }
  function add(group:Group,item=blank()) {
    edit(prev=>({...prev,[group]:[...prev[group],item]}));compose(true);
  }
  function save() {
    void task(async signal=>{
      const payload=bankPayload(title,editor.diagnostic,editor.holdout);
      const {benchmark}=await api<{benchmark:Bank}>('/benchmarks/import',payload,signal);
      if (signal.aborted) return;
      if (benchmark.benchmark_id!==payload.benchmark.id || groups.some(g=>
        JSON.stringify(benchmark.split[g])!==JSON.stringify(payload.split[g]))) throw new Error('服务端返回的分组与预览不符，未选择题库。');
      refresh();choose(benchmark);
    });
  }
  const banks = filterBanks(overview.benchmarks,filter);
  const byId = new Map(detail?.cases.map(item=>[item.case_id,item]));
  const statements = (g:Group)=>detail!.split[g].map(id=>byId.get(id)?.statement ?? '');
  const issue = detail && validateGroups(statements('diagnostic'),statements('holdout'));
  return <section className="desktop-tools" aria-busy={busy}>
    <h2>{fromSessions?'历史会话':'选择题库'}</h2>
    {fromSessions && <>
      <small>将用户问题添加到训练集，不会自动引用会话。归因证据按整条会话选择，核对计划后可能发送给模型。</small>
      {!source?<button onClick={()=>open('agent')}>先选择来源</button>:<>
        {!session && sessions.map(s=><button disabled={busy} key={s.session_id} onClick={()=>preview(s)}>
          {s.started_at ? new Date(s.started_at).toLocaleString() : '会话'} {evidence.includes(s.session_id) && ' · 已选证据'}<small>{s.session_id}</small></button>)}
        {!busy && !sessions.length && !error && <p>历史会话暂不可用。请先在当前来源生成会话，或选择已有题库。</p>}
        {!session && hasMore && <button disabled={busy} onClick={()=>load(sessions.length)}>加载更多</button>}
        {session && <><button onClick={()=>review(undefined)}>返回会话列表</button><h3>用户问题</h3>
          {session.questions.map((q,i)=><article key={i}><p>{q}</p>
            {!locked && <button onClick={()=>add('diagnostic',{statement:q,rubric:''})}>将第 {i+1} 轮加入训练集</button>}</article>)}
          {!session.questions.length && <p>未找到可用于提题的用户消息。</p>}
          {!locked && <button aria-pressed={active} disabled={!active && evidence.length>=32} onClick={()=>setDraft({...draft,
            evidence:active?evidence.filter(id=>id!==session.id):[...evidence,session.id]})}>
            {active?'移除本次会话证据':'使用整条会话作为归因证据'}</button>}</>}
      </>}
      {!editing && <button onClick={()=>open('bench')}>选择已有题库</button>}
    </>}
    {(!fromSessions || editing) && <>
      {!detail && overview.benchmarks.length > 0 && <>
        <input type="search" aria-label="搜索题库" placeholder="搜索题库名称或 ID" value={filter} onChange={ev=>setFilter(ev.target.value)}/>
        {!banks.length && <small>没有匹配的题库。</small>}
      </>}
      {!detail && banks.map(b=><button key={b.benchmark_id} disabled={busy} onClick={()=>inspect(b.benchmark_id)}>
        {b.name}<small>{b.name!==b.benchmark_id && `${b.benchmark_id} · `}{b.diagnostic!=null && b.holdout!=null?`训练集 ${b.diagnostic} 题 · 测试集 ${b.holdout} 题`:'查看题目和分组'}</small></button>)}
      {!overview.benchmarks.length && <p>还没有可用题库。请新建题库或从历史会话整理训练题。</p>}
      {detail && <><div className="tool-line"><h3>{detail.manifest.title}</h3>
        <button onClick={()=>show(undefined)}>返回题库列表</button></div>
        {groups.map(g=><section key={g}><strong>{labels[g]} · {detail.split[g].length} 题</strong>
          {detail.split[g].map(id=>{const item=byId.get(id);return item && <details key={id}>
            <summary>{item.statement.slice(0,90)}</summary><p>{item.statement}</p><small>{item.rubric}</small>
            {editing && !item.workspace_files?.length && <button onClick={()=>add(g,{statement:item.statement,rubric:item.rubric})}>添加至新题库{labels[g]}</button>}
          </details>;})}</section>)}
        {issue && <p role="alert">{issue}</p>}
        {!locked && !editing && <button className="primary" disabled={!!issue||busy} onClick={()=>choose(detail)}>使用此题库</button>}</>}
      {!detail && !editing && !locked && <div className="tool-line bank-actions"><button onClick={()=>compose(true)}>新建题库</button>
        <button onClick={()=>open('sessions')}>从历史会话提取训练题</button></div>}
    </>}
    {editing && <fieldset disabled={busy}>
      <legend>新题库</legend><input aria-label="题库名称" placeholder="题库名称" value={title} onChange={e=>rename(e.target.value)}/>
      <small>测试集应来自独立题源。可以展开上方题库，选择不依赖工作区文件的测试题。</small>
      {groups.map(g=><section key={g}><h3>{labels[g]} · {editor[g].length} 题</h3>
        {editor[g].map((item,i)=><article key={i}>
          {(['statement','rubric'] as const).map(field=><textarea key={field} rows={3} value={item[field]}
            aria-label={`${labels[g]}第 ${i+1} 题${field==='statement'?'题干':'评分规则'}`} placeholder={field==='statement'?'题干':'评分规则'}
            onChange={e=>edit({...editor,[g]:editor[g].map((x,j)=>i===j?{...x,[field]:e.target.value}:x)})}/>)}
          <button onClick={()=>edit({...editor,[g]:editor[g].filter((_,j)=>j!==i)})}>移除第 {i+1} 题</button>
        </article>)}<button onClick={()=>add(g)}>添加{labels[g]}题目</button></section>)}
      <button className="primary" onClick={save}>确认分组，保存并选用</button>
      <button onClick={()=>compose(false)}>返回选择</button>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
