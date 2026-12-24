import { useEffect, useRef, useState } from 'react';
import type { PanelProps, Source, Target } from './contract';
import { host } from './client';
import { targetKey } from './selection';
import Engine from './Engine';
import Delivery from './Delivery';
import Library from './Library';

export default function Panel(p: PanelProps) {
  const key = JSON.stringify([p.canvasId,p.node,p.draft.source?.source_id]);
  if (p.node === 'delivery') return <Delivery key={key} {...p}/>;
  if (p.node === 'engine' && !p.experiment && (!p.draft.target || !p.draft.benchmark)) {
    return <section className="desktop-tools">
      <h2>自进化引擎暂不可用</h2>
      <p>{!p.draft.target ? '请先连接 Agent 并选择完整 Skill。' : '请先生成题库或选择已有题库，再核对计划。'}</p>
    </section>;
  }
  if (p.node === 'engine') return <Engine key={key} {...p}/>;
  if (p.node === 'sessions' || p.node === 'bench') return <Library key={key} {...p}/>;
  return <Selection key={key} {...p}/>;
}

type Preview = Target & {path?:string};
function Selection({draft,overview,open,setDraft,node,api,refresh,experiment}:PanelProps) {
  const [error,fail] = useState('');
  const [busy,setBusy] = useState(false);
  const [search,filter] = useState('');
  const [scanning,setScanning] = useState(false);
  const [preview,setPreview] = useState<Preview[]>();
  const [selected,select] = useState<Preview>();
  const [pending,setPending] = useState<Source>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(),[]);
  const source = draft.source;
  const path = (id:string) => `/sources/${encodeURIComponent(id)}/targets/`;
  const local = overview.targets.filter(t => t.source_id===source?.source_id && /^skill:[^#]+$/.test(t.target_id));
  const query = async (action:(signal:AbortSignal)=>Promise<void>) => {
    if (controller.current) return;
    const task = new AbortController();
    controller.current=task; setBusy(true); fail('');
    try { await action(task.signal); }
    catch (e) { if (!task.signal.aborted) fail((e as Error).message); }
    finally { if (!task.signal.aborted) {controller.current=null;setBusy(false);setScanning(false);} }
  };
  const choose = (s:Source) => {
    if (s.source_id!==source?.source_id) setDraft({source:s});
    open('skill');
  };
  function scan() {
    if (!source) return;
    select(undefined);
    setScanning(true);
    void query(async signal=>{
      const result=await api<{targets:Preview[]}>(path(source.source_id)+'preview',{},signal);
      if (!signal.aborted) setPreview(result.targets.filter(t=>/^skill:[^#]+$/.test(t.target_id) && t.source_id===source.source_id));
    });
  }
  function useTarget(t:Target) {
    const changed = draft.target && targetKey(draft.target)!==targetKey(t);
    setDraft(changed ? {source,target:t} : {...draft,target:t});
    open(null);
  }
  function importSelected(t:Preview) {
    void query(async signal=>{
      const stored = local.find(item=>targetKey(item)===targetKey(t) && item.version===t.version);
      if (stored) { useTarget(stored); return; }
      const {target}=await api<{target:Target}>(path(t.source_id)+'import',{
        target_id:t.target_id,scope:t.scope,version:t.version,
      },signal);
      if (signal.aborted) return;
      if (targetKey(target)!==targetKey(t)) throw new Error('目标身份变化，请重新扫描。');
      refresh(); useTarget(target);
    });
  }
  const items:Preview[] = preview ?? local;
  const matches = items.filter(t=>[t.target_id,t.scope,t.path].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const locked = Boolean(experiment);
  return <section className="desktop-tools" aria-busy={busy}>
    {locked && <p>已建立的实验保留原始条件。要更换来源或 Skill，请复制设置创建草稿。</p>}
    {node!=='skill' || !source ? <>
      <h2>{node==='adapter'?'检查连接':'选择 Agent'}</h2>
      {overview.sources.map(s=><button key={s.source_id} disabled={busy||locked} aria-pressed={s.source_id===source?.source_id}
        onClick={()=>source && source.source_id!==s.source_id && (draft.target || draft.evidence?.length || draft.benchmark) ? setPending(s) : choose(s)}>
        {s.name}<small>{s.driver==='claude_code'?'Claude Code':s.driver==='codex'?'Codex':s.driver} · {s.source_id}</small>
      </button>)}
      {pending && <><p>切换来源会清除当前草稿的 Skill、题库和会话证据。</p>
        <button onClick={()=>choose(pending)}>切换至 {pending.name}</button><button onClick={()=>setPending(undefined)}>取消</button></>}
      {!overview.sources.length && <p>尚未连接项目。{host==='browser'?'请从项目目录重新启动本机工作台，或通过 Penguin 授权项目。':'选择项目目录以发现 Claude Code 和 Codex。'}</p>}
      {host==='penguin' && <button disabled={busy} onClick={()=>void query(async signal=>{
        const result=await api<{cancelled:boolean}>('/workspaces/choose',{},signal);
        if (!signal.aborted && !result.cancelled) refresh();
      })}>选择项目目录</button>}
      <button disabled={busy} onClick={refresh}>重新检查来源</button>
      {source && <button disabled={busy} onClick={()=>open('skill')}>查看 Skill</button>}
    </> : <>
      <h2>{source.name}</h2>
      <div className="tool-line"><button onClick={()=>open('agent')}>切换来源</button>
        <button className="primary" disabled={busy} onClick={scan}>{busy?'正在检查…':'扫描已授权的 Skill'}</button></div>
      {scanning && <div className="scan-strip" role="status">
        <span className="reading" aria-hidden="true">{[0,1,2,3,4].map(i=><i key={i} style={{animationDelay:`${-i*230}ms`}} />)}</span>
        正在扫描已授权的 Skill
        <button onClick={()=>{controller.current?.abort();controller.current=null;setBusy(false);setScanning(false);}}>取消扫描</button>
      </div>}
      <small>{preview?'确认导入后将优化整个 Skill，无需选择章节。':'当前只显示已导入的完整 Skill。'}</small>
      <input type="search" aria-label="搜索 Skill" placeholder="搜索名称、作用域或路径" value={search} onChange={e=>filter(e.target.value)}/>
      {matches.map(t=><button key={targetKey(t)} disabled={busy} aria-pressed={!!selected && targetKey(selected)===targetKey(t)} onClick={()=>select(t)}>
        <strong>{t.target_id.slice(6)}</strong><small>{t.scope==='default'?'默认作用域':t.scope.startsWith('project_')?'当前项目':t.scope} · {t.path || t.scope} </small>
        <small>版本 {t.version || '核对计划时确认'}</small>
      </button>)}
      {!matches.length && !busy && <p>{search?'没有匹配的 Skill。':preview?'没有发现完整 Skill，请检查所选项目和目录权限。':'尚未导入 Skill，请先扫描。'}</p>}
      {preview && <button disabled={busy} onClick={()=>{setPreview(undefined);select(undefined);}}>返回已导入列表</button>}
      {selected && !locked && <>
        {draft.target && targetKey(selected)!==targetKey(draft.target) && <small>更换 Skill 后需要重新选择题库和会话证据。</small>}
        <button className="primary" disabled={busy || (!!preview && !selected.version)} onClick={()=>preview?importSelected(selected):useTarget(selected)}>
          {preview?'确认导入并选择':'选择'} {selected.target_id.slice(6)}</button></>}
    </>}
    {error && <p role="alert">{error} 请核对连接、权限或版本后重试。</p>}
  </section>;
}
