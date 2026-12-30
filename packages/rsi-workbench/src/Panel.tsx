import AskPenguinHelp from './AskPenguinHelp';
import { DiscoveryContext } from './discovery';
import { useContext, useEffect, useRef, useState } from 'react';
import type { Draft, PanelProps, Target } from './contract';
import type { SourceHealthResponse } from './engine-types';
import { parseSession } from './engine-metrics';
import { draftReferences } from './draftStorage';
import { targetKey } from './selection';
import { sourceLabel, targetLabel } from './skillCatalog';
import { sessionPage } from './sessionTasks';
import Engine from './Engine';
import Delivery from './Delivery';
import SessionLibrary from './SessionLibrary';
import BenchmarkPicker from './BenchmarkPicker';
import './steps.css';

const drivers = [['penguin', 'Penguin'], ['codex', 'Codex CLI'], ['claude_code', 'Claude Code'], ['opencode', 'OpenCode'], ['pi', 'Pi']] as const;

export default function Panel(p: PanelProps) {
  if (p.localConnection && (p.node === 'agent' || p.node === 'adapter')) return p.localConnection;
  const key = JSON.stringify([p.canvasId, p.node, p.draft.source?.source_id, p.draft.target?.version, p.round]);
  if (p.node === 'delivery') return <Delivery key={key} {...p}/>;
  if (p.node === 'engine' && !p.experiment && (!p.draft.source || !p.draft.target || !p.draft.benchmark)) {
    const missing = !p.draft.source ? 'agent' : !p.draft.target ? 'skill' : 'bench';
    return <button onClick={() => p.open(missing)}>{missing === 'agent' ? '前往连接 Agent' : missing === 'skill' ? '前往选择优化目标' : '前往准备测试题库'}</button>;
  }
  if (p.node === 'engine') return <Engine key={key} {...p}/>;
  return <>{p.scanError && <p role="alert">{p.scanError}</p>}{p.scanError && <AskPenguinHelp host={p.host ?? 'browser'} overview={p.overview} operation="读取来源" error={p.scanError} retryKind="readonly" onRetry={p.refresh} compact/>}<Steps key={key} {...p}/></>;
}

function SourceSetup({driver,refresh}:{driver:string;refresh:()=>void}) {
  const [path,setPath]=useState('');
  const [notice,note]=useState('');
  const valid=!path || (path.startsWith('/') && !/[\r\n\0]/.test(path));
  const cwd=path ? `--cwd '${path.replaceAll("'", "'\\''")}'` : '--choose';
  const command=`uep-rsi open --driver ${driver} ${cwd}`;
  return <section className="source-setup">
    <p>尚无授权来源。在装有 UEP 的本机终端执行，选择专用项目后使用新打开的工作台。不会安装 Hook。</p>
    <label>项目路径<input value={path} placeholder="留空，在启动时选择目录" onChange={e=>{setPath(e.target.value);note('');}}/></label>
    {valid ? <code>{command}</code> : <p role="alert">请填写绝对路径或留空。</p>}
    <footer><button onClick={refresh}>刷新来源</button><button disabled={!valid} onClick={async()=>{
      try { await navigator.clipboard.writeText(command);note('已复制，请在本机终端运行。'); }
      catch { note('请手动复制上方命令。'); }
    }}>复制启动命令</button></footer>
    {notice && <small role="status">{notice}</small>}
  </section>;
}

function Steps(p: PanelProps) {
  const {draft, overview, open, node, api, experiment} = p;
  const {source, target, connector, benchmark, history} = draft;
  const discovery=useContext(DiscoveryContext);
  const [editing, edit] = useState(node==='sessions' && !!draft.sessionIndex);
  const [choice, choose] = useState('');
  const [driver, chooseDriver]=useState('');
  const sources=overview.sources.filter(s=>s.driver===driver);
  const connected=useRef(false);
  const [scope, setScope] = useState(draft.catalog?.scannedScope ?? '');
  const [filter, search] = useState('');
  const [list, show] = useState<Target[] | undefined>(draft.catalog?.scannedScope!==undefined ? draft.catalog.skills.filter(t=>t.source_id===source?.source_id) : undefined);
  const [preview, select] = useState<Target & {markdown: string; files: string[]}>();
  const [local, update] = useState<Draft | undefined>(()=>draft.sessionIndex ? {
    source,connector,target,sessionIndex:draft.sessionIndex,imported:draft.imported,selectedSessions:draft.imported??[],
  } : undefined);
  const [busy, pending] = useState('');
  const [error, fail] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const selected = sources.find(s => s.source_id === choice) ?? (sources.length===1?sources[0]:undefined);
  const session = parseSession(overview.session);
  const path = `/sources/${encodeURIComponent(source?.source_id ?? '')}`;
  const rows = draft.imported ?? draft.restoreSessions ?? [];
  const saved = node === 'agent' ? source : node === 'adapter' ? connector : node === 'skill' ? target?.backup_ref : node === 'sessions' ? history==='confirmed' : benchmark;
  const cancel = <button type="button" onClick={() => open(null)}>取消</button>;
  function save(next: Draft) {
    const identity = (d:Draft) => {
      const refs = draftReferences(d);
      return JSON.stringify(node==='adapter' ? refs.connector : node==='sessions'
        ? [refs.history,refs.sessions,!!d.materialAllowed,d.evidence] : node==='bench'
        ? [refs.bank,refs.content,refs.split] : node==='skill' ? refs.backup : refs.source);
    };
    if (saved && identity(next)===identity(draft)) return open(null);
    p.setDraft({...next, planRef: undefined, reservedExpId: undefined});
    p.finishStep?.();
  }
  async function run(label: string, work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    pending(label);
    fail('');
    try { await work(controller.signal); }
    catch (e) { if (!controller.signal.aborted) fail(e instanceof Error ? e.message : '操作失败，请核对连接。'); }
    finally { if (request.current === controller) { request.current = null; pending(''); } }
  }
  const status = <>{busy && <span role="status">{busy}</span>}{error && <p role="alert">{error}</p>}</>;
  if (experiment || (saved && !editing)) return <section className="desktop-tools step-form">
    <strong role="status">{experiment ? '本轮配置已冻结' : '已保存'}</strong>
    <p>{source && sourceLabel(source)}</p>
    {node === 'agent' && <p>已选择来源，{connector ? '已确认连接器' : '下一步请确认连接器'}。</p>}
    {node === 'adapter' && <p>已连接 · {connector?.name ?? 'Adapter'} · 版本 {connector?.version ?? '未提供'}</p>}
    {node === 'skill' && <><p>{target?.path ?? target?.target_id} · {target?.scope}</p><details><summary>查看备份</summary>
      <p>{target?.version}</p><p>{target?.backup_ref ?? '历史记录未提供引用'}</p></details><p>下一步确认历史会话。</p></>}
    {node === 'sessions' && <><p>{history === 'skipped' ? '本轮未使用历史会话' : `已选 ${rows.length} 条会话，下一步选择测试题库。`}</p>
      {rows.map(row => <details key={row.session_id}><summary>{row.session_id} · revision {row.stored_revision}</summary>
        <p>内容 {row.content_sha256} · 元数据 {row.metadata_sha256}</p></details>)}
      {!experiment && !!rows.length && <button onClick={() => p.setDraft({...draft, materialAllowed: !draft.materialAllowed})}>
        {draft.materialAllowed ? '收起并取消提题授权' : '授权并查看提题草稿'}</button>}
      {!experiment && !!rows.length && draft.materialAllowed && <SessionLibrary {...p} reviewOnly/>}
      {!!rows.length && <p>提题素材 {draft.materialAllowed ? '已授权' : '未授权'} · 训练证据 {draft.evidence?.length ?? 0} 条</p>}</>}
    {node === 'bench' && <><p>{benchmark?.name} · {benchmark?.benchmark_id} · 训练 {benchmark?.diagnostic} / 独立测试 {benchmark?.holdout}</p>
      <p>内容 {benchmark?.content_sha256} · 划分 {benchmark?.split_digest}</p><p>{benchmark?.draft_only?'已保存草稿，尚未验证运行。请更改为可用版本后再启动。':'下一步在自进化引擎核对计划。'}</p></>}
    <footer>{!experiment && <button onClick={() => { edit(true); select(undefined); show(undefined); }}>更改</button>}
      <button className="primary" onClick={() => open(null)}>返回画布</button></footer>
  </section>;
  if (node === 'agent') return <section className="desktop-tools step-form">
    <small>请选择专用项目。本步只保存来源，不安装或扫描。</small>
    <div className="harness-grid">{drivers.map(([kind,name])=>{
      const available=overview.sources.filter(s=>s.driver===kind);
      return <button key={kind} data-driver={kind} aria-pressed={kind===driver} onClick={()=>{chooseDriver(kind);choose('');}}>
        <b aria-hidden="true">{{penguin:'P',codex:'>_',claude_code:'✳',opencode:'◩',pi:'π'}[kind]}</b>
        {name}<small>{available.length ? `${available.length} 个来源` : '添加来源'}</small>
      </button>;
    })}</div>
    {driver && !sources.length && <SourceSetup key={driver} driver={driver} refresh={p.refresh}/>}
    {sources.length>1 && sources.map(s=><label key={s.source_id}><input type="radio" name="source" checked={choice===s.source_id} onChange={()=>choose(s.source_id)}/>{sourceLabel(s)}</label>)}
    {selected && <div><strong>{sourceLabel(selected)}</strong><p>项目 {selected.project_id ?? session.project_id ?? '未提供'} · Agent {selected.agent_id ?? session.agent_id ?? '未提供'}</p>
      {selected.codex_home && <details><summary>专用 CODEX_HOME</summary><code>{selected.codex_home}</code></details>}</div>}
    {source && selected && selected.source_id !== source.source_id && <p>原来源 {source.name} 将替换。连接器、备份、会话、题库和计划需重新确认。</p>}
    <footer>{cancel}<button className="primary" disabled={!selected} onClick={() => {
      if (!selected || selected.source_id === source?.source_id) return open(null);
      void discovery?.run('agent',async () => ({count:1,reveal:()=>save({source:selected})}));
    }}>确认使用</button></footer>
  </section>;
  if (!source) return <p role="alert">请先选择 Harness。</p>;
  if (node === 'adapter') {
    const connect = () => void discovery?.run('adapter',async signal=>{
      fail('');
      const lookup = async () => {
        const current = await api<PanelProps['overview']>('/canvas/overview',undefined,signal);
        signal.throwIfAborted();
        const row = current.sources.find(s=>s.source_id===source.source_id && s.driver===source.driver);
        if (!row || (source.project_id && row.project_id && source.project_id!==row.project_id)) throw new Error('来源已变化，请返回重新选择。');
        return row;
      };
      let actual=await lookup();
      if (actual.pending_connection && !connected.current) {
        if (actual.driver!=='codex') throw new Error('当前宿主不支持直接连接，请使用本机启动命令。');
        const result=await api<{ok:boolean}>(`${path}/connect`,{},signal);
        signal.throwIfAborted();
        if (!result.ok) throw new Error('连接未完成，请核对项目。');
        connected.current=true;
        actual=await lookup();
      }
      if (actual.pending_connection) throw new Error('来源尚未就绪，请稍后重试检查。');
      const health=await api<SourceHealthResponse>(`${path}/health`,undefined,signal);
      signal.throwIfAborted();
      const info=health.info;
      if (health.ok!==true || (info?.capabilities as {skills?:{pull?:boolean}})?.skills?.pull!==true ||
          (info?.source_id && info.source_id!==actual.source_id)) {
        throw new Error(health.error || health.reason || '无法核实当前连接的 Skill 读取权限。');
      }
      const adapter=(info?.extensions as {adapter?:{id?:string;implementation_version?:string}})?.adapter;
      const version=typeof adapter?.implementation_version==='string'?adapter.implementation_version:undefined;
      const name=typeof adapter?.id==='string'?adapter.id:undefined;
      return {count:1,reveal:()=>{
        save({...(connector && connector.version!==version ? {} : draft),source:actual,
          connector:{sourceId:actual.source_id,driver:actual.driver,version,name}});
        p.refresh();
      }};
    }).catch(e=>fail(e instanceof Error?e.message:'连接失败，请重试。'));
    return <section className="desktop-tools step-form">
      <strong>{sourceLabel(source)}</strong>
      <p>{source.pending_connection?'使用内置 Adapter 连接专用项目。':'检查现有连接与读取权限。'}不安装 Hook，不扫描资产。</p>
      <details><summary>连接范围与权限</summary><p>{[source.project_id,source.agent_id].filter(Boolean).join(' · ')}</p>
        {source.codex_home && <code>{source.codex_home}</code>}<p>仅限当前来源的 Skill 和会话。</p></details>
      {status}
      {error && <details><summary>本机接入帮助</summary><SourceSetup driver={source.driver} refresh={p.refresh}/></details>}
      <footer>{cancel}<button className="primary" disabled={!!busy} onClick={connect}>
        {error?'重试':source.driver==='codex'?'连接 Codex CLI':'连接'}
      </button></footer>
    </section>;
  }
  if (node === 'skill') {
    const identity = (row: Target) => ({target_id: row.target_id, scope: row.scope, version: row.version});
    return <section className="desktop-tools step-form"><strong>{sourceLabel(source)}</strong>
      {preview ? <><button disabled={!!busy} onClick={() => select(undefined)}>返回列表</button>
        <h3>确认目标与备份</h3><p>{preview.path} · {preview.scope} · {preview.version}</p>
        <pre>{preview.markdown}</pre><p>完整包：{preview.files.join('、')}。保存到 UEP 受控备份，写回后可单独确认回滚。</p>
        {target && <p>{target.target_id} → {preview.target_id}。更换目标后需重新确认会话、题库和计划。</p>}
        <footer>{cancel}<button className="primary" disabled={!!busy} onClick={() => void run('备份中…', async signal => {
          if (target?.backup_ref && targetKey(target) === targetKey(preview) && target.version === preview.version) return open(null);
          const {target: saved} = await api<{target: Target}>(`${path}/targets/import`, {...identity(preview), backup:true}, signal);
          signal.throwIfAborted();
          if (!saved?.backup_ref || !saved.version || saved.version !== preview.version || targetKey(saved) !== targetKey(preview)) throw new Error('备份未核实，请重新扫描。');
          save({source, connector, target: {...identity(saved), source_id: source.source_id, binding_id:saved.binding_id, backup_ref:saved.backup_ref, path:preview.path}});
          p.refresh();
        })}>确认目标并备份</button></footer></> : <>
        <label>范围<input value={scope} disabled={!!busy} placeholder="此来源的授权范围" onChange={e => { setScope(e.target.value); show(undefined); }}/></label>
        <button disabled={!!busy} onClick={()=>{
          fail('');
          void discovery?.run('skill',async signal=>{
            const result=await api<{targets:Target[]}>(`${path}/targets/preview`,{kind:'skill',include_sections:true,scope:scope.trim() || undefined},signal);
            signal.throwIfAborted();
            const skills=result.targets.filter(t=>t.source_id===source.source_id && (!scope.trim() || t.scope===scope.trim()));
            return {count:skills.length,reveal:()=>{
              p.setDraft(current=>({...current,catalog:{sources:[source],skills,issues:[],scannedScope:scope.trim()}}));
              p.finishStep?.();
            }};
          }).catch(e=>fail(e instanceof Error?e.message:'扫描失败，请重试。'));
        }}>开始扫描</button>
        {!list?.length ? <small>{list ? '当前范围没有 Skill' : '尚未扫描'}</small> : <input type="search" placeholder="搜索名称或路径" value={filter} onChange={e => search(e.target.value)}/>}
        {list?.filter(t => `${t.target_id} ${t.path}`.includes(filter)).map(row => <button key={targetKey(row)} disabled={!!busy || !row.version} onClick={() => void run('预览中…', async signal => {
          const result = await api<{target: Target & {markdown:string; files:string[]}}>(`${path}/targets/preview`, identity(row), signal);
          signal.throwIfAborted();
          const item = result.target;
          if (!item?.markdown || !Array.isArray(item.files) || item.version !== row.version || targetKey(row) !== targetKey(item)) throw new Error('版本或正文无法核实，请重新扫描。');
          select(item);
        })}>{targetLabel(row.target_id)} · {row.scope} · {row.path} · {row.version}</button>)}
        <footer>{cancel}</footer></>}{status}</section>;
  }
  if (node === 'bench') return <BenchmarkPicker {...p} onSave={save}/>;
  if (local) return <SessionLibrary {...p} open={next=>{
    if (next===null) p.setDraft(current=>({...current,sessionIndex:undefined}));
    open(next);
  }} draft={local} setDraft={change => {
    const next = typeof change === 'function' ? change(local) : change;
    if (next.imported?.length && !next.selectedSessions) save({...next, history:'confirmed', sessionIndex:undefined});
    else update(next);
  }}/>;
  return <section className="desktop-tools step-form"><strong>{sourceLabel(source)}</strong>
    <p>只读取所选来源的索引，预览后再决定用途。更改会话需重新确认题库与计划。</p>
    <button disabled={!!busy} onClick={()=>{
      fail('');
      void discovery?.run('sessions',async signal=>{
        const sessionIndex=await sessionPage(api,source.source_id,0,signal,false);
        signal.throwIfAborted();
        return {count:sessionIndex.items.length,reveal:()=>{
          p.setDraft(current=>({...current,sessionIndex}));
          p.finishStep?.();
        }};
      }).catch(e=>fail(e instanceof Error?e.message:'读取失败，请重试。'));
    }}>扫描历史会话</button>
    <button disabled={!!busy} onClick={()=>void run('读取索引中…',async signal=>{
      const sessionIndex=await sessionPage(api,source.source_id,0,signal,true);
      signal.throwIfAborted();
      update({source,connector,target,sessionIndex,imported:draft.imported,selectedSessions:draft.imported??[]});
    })}>复用已授权快照</button>{status}
    <footer>{cancel}</footer>
  </section>;
}
