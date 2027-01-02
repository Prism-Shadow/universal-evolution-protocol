import AskPenguinHelp from './AskPenguinHelp';
import { DiscoveryContext } from './discovery';
import { useContext, useEffect, useRef, useState } from 'react';
import type { Draft, PanelProps, Target } from './contract';
import type { SourceHealthResponse } from './engine-types';
import { parseSession } from './engine-metrics';
import { draftReferences } from './draftStorage';
import { targetKey } from './selection';
import { sourceLabel, targetLabel } from './skillCatalog';
import { MAX_SELECTED_SESSIONS, previewSessionFile, sessionPage } from './sessionTasks';
import Engine from './Engine';
import Delivery from './Delivery';
import SessionLibrary from './SessionLibrary';
import BenchmarkPicker from './BenchmarkPicker';
import BackupPath from './BackupPath';
import './steps.css';

const drivers = [['penguin', 'Penguin'], ['codex', 'Codex CLI'], ['claude_code', 'Claude Code'], ['opencode', 'OpenCode']] as const;

export default function Panel(p: PanelProps) {
  if (p.localConnection && (p.node === 'agent' || p.node === 'adapter')) return <section className="step-form">
    {p.localConnection}<footer><button type="button" onClick={()=>p.open(null)}>取消</button></footer>
  </section>;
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
  const [editing, edit] = useState(false);
  const [choice, choose] = useState('');
  const [driver, chooseDriver]=useState('');
  const sources=overview.sources.filter(s=>s.driver===driver);
  const connected=useRef(false);
  const [scope, setScope] = useState(draft.catalog?.scannedScope ?? '');
  const [filter, search] = useState('');
  const [list, show] = useState<Target[] | undefined>(draft.catalog?.scannedScope!==undefined ? draft.catalog.skills.filter(t=>t.source_id===source?.source_id) : undefined);
  const [preview, select] = useState<Target & {markdown: string; files: string[]}>();
  const [local, update] = useState<Draft>();
  const fileInput = useRef<HTMLInputElement>(null);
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
    if (saved && identity(next)===identity(draft)) {
      if (node === 'skill' && next.target?.backup_path) p.setDraft({...draft, target: next.target});
      return open(null);
    }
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
    {node === 'skill' && <><p>{target?.path ?? target?.target_id} · {target?.scope}</p>{target?.backup_path ? <BackupPath path={target.backup_path}/> : <small>本次备份未返回文件路径。</small>}<details><summary>查看备份</summary>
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
    <button className="primary step-action" onClick={p.refresh}>扫描 Harness</button>
    <small>选择专用项目。连接后才能扫描 Skill 和对话。</small>
    <div className="harness-grid">{drivers.map(([kind,name])=>{
      const available=overview.sources.filter(s=>s.driver===kind);
      return <button key={kind} data-driver={kind} aria-pressed={kind===driver} onClick={()=>{chooseDriver(kind);choose('');}}>
        <b aria-hidden="true">{{penguin:'P',codex:'>_',claude_code:'✳',opencode:'◩'}[kind]}</b>
        {name}<small>{available.length ? `${available.length} 个来源` : '添加来源'}</small>
      </button>;
    })}</div>
    {driver && !sources.length && <SourceSetup key={driver} driver={driver} refresh={p.refresh}/>}
    {sources.length>1 && sources.map(s=><label key={s.source_id}><input type="radio" name="source" checked={choice===s.source_id} onChange={()=>choose(s.source_id)}/>{sourceLabel(s)}</label>)}
    {selected && <div><strong>{sourceLabel(selected)}</strong><p>项目 {selected.project_id ?? session.project_id ?? '未提供'} · Agent {selected.agent_id ?? session.agent_id ?? '未提供'}</p>
      {selected.codex_home && <details><summary>专用 CODEX_HOME</summary><code>{selected.codex_home}</code></details>}</div>}
    {source && selected && selected.source_id !== source.source_id && <p>原来源 {source.name} 将替换。连接器、备份、会话、题库和计划需重新确认。</p>}
    <button className="primary" disabled={!selected} onClick={() => {
      if (!selected || selected.source_id === source?.source_id) return open(null);
      void discovery?.run('agent',async () => ({count:1,reveal:()=>save({source:selected})}));
    }}>确认使用</button>
    <footer>{cancel}</footer>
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
      <button className="primary step-action" disabled={!!busy} onClick={connect}>
        {error?'重试':source.driver==='codex'?'连接 Codex CLI':'连接'}
      </button>
      <p>{source.pending_connection?'使用内置 Adapter 连接专用项目。':'检查现有连接与读取权限。'}不安装 Hook，不扫描资产。</p>
      <details><summary>连接范围与权限</summary><p>{[source.project_id,source.agent_id].filter(Boolean).join(' · ')}</p>
        {source.codex_home && <code>{source.codex_home}</code>}<p>仅限当前来源的 Skill 和会话。</p></details>
      {status}
      {error && <details><summary>本机接入帮助</summary><SourceSetup driver={source.driver} refresh={p.refresh}/></details>}
      <footer>{cancel}</footer>
    </section>;
  }
  if (node === 'skill') {
    const identity = (row: Target) => ({target_id: row.target_id, scope: row.scope, version: row.version});
    return <section className="desktop-tools step-form"><strong>{sourceLabel(source)}</strong>
      <div className="step-actions">
        <button className="primary" disabled={!!busy} onClick={()=>void run('正在扫描…',async signal=>{
          select(undefined); show(undefined); search('');
          const result=await api<{targets:Target[]}>(`${path}/targets/preview`,{kind:'skill',include_sections:true,scope:scope.trim() || undefined},signal);
          signal.throwIfAborted();
          show(result.targets.filter(t=>t.source_id===source.source_id && (!scope.trim() || t.scope===scope.trim())));
        })}>开始扫描</button>
        <label>范围<input value={scope} disabled={!!busy} placeholder="此来源的授权范围" onChange={e=>{setScope(e.target.value);select(undefined);show(undefined);}}/></label>
      </div>
      {status}
      {!list?.length ? <small>{list ? '当前范围没有 Skill' : '尚未扫描'}</small> : <input type="search" placeholder="搜索名称或路径" value={filter} disabled={!!busy} onChange={e=>{search(e.target.value);select(undefined);}}/>}
      <div className="step-choices">
        {list?.filter(t => `${t.target_id} ${t.path}`.includes(filter)).map(row => <button className="skill-choice" key={targetKey(row)}
          aria-pressed={!!preview && targetKey(preview)===targetKey(row)} disabled={!!busy || !row.version} onClick={() => void run('预览中…', async signal => {
            select(undefined);
            const result = await api<{target: Target & {markdown:string; files:string[]}}>(`${path}/targets/preview`, identity(row), signal);
            signal.throwIfAborted();
            const item = result.target;
            if (!item?.markdown || !Array.isArray(item.files) || item.version !== row.version || targetKey(row) !== targetKey(item)) throw new Error('版本或正文无法核实，请重新扫描。');
            select(item);
          })}>{targetLabel(row.target_id)} · {row.scope}<small>{row.path}</small></button>)}
      </div>
      {preview && <>
        <strong>已选 {targetLabel(preview.target_id)} · {preview.files.length} 个文件</strong>
        <details><summary>查看内容与版本</summary><p>{preview.version}</p><pre>{preview.markdown}</pre><p>{preview.files.join('、')}</p></details>
        {target && targetKey(target)!==targetKey(preview) && <p>更换目标后需重新确认会话、题库和计划。</p>}
      </>}
      <footer>{cancel}{preview && <button className="primary" disabled={!!busy} onClick={() => void run('备份中…', async signal => {
          const {target: saved} = await api<{target: Target}>(`${path}/targets/import`, {...identity(preview), backup:true}, signal);
          signal.throwIfAborted();
          if (!saved?.backup_ref || !saved.version || saved.version !== preview.version || targetKey(saved) !== targetKey(preview)) throw new Error('备份未核实，请重新扫描。');
          save({source, connector, target: {...identity(saved), source_id: source.source_id, binding_id:saved.binding_id, backup_ref:saved.backup_ref, backup_path:saved.backup_path, path:preview.path}});
          p.refresh();
        })}>确认目标并备份</button>}</footer>
    </section>;
  }
  if (node === 'bench') return <BenchmarkPicker {...p} onSave={save}/>;
  const importBlocked = Array.isArray(overview.session.scopes) &&
    (!session.scopes.includes('experiment:run') || !session.scopes.includes('experiment:read'));
  if (local) return <SessionLibrary {...p} onChangeOrigin={()=>update(undefined)} draft={local} setDraft={change => {
    const next = typeof change === 'function' ? change(local) : change;
    if (next.imported?.length && !next.selectedSessions) save({...next, history:'confirmed', sessionIndex:undefined});
    else update(next);
  }}/>;
  return <section className="desktop-tools step-form"><strong>{sourceLabel(source)}</strong>
    <div className="step-actions">
      <button className="primary" disabled={!!busy} onClick={()=>void run('扫描中…',async signal=>{
        const sessionIndex=await sessionPage(api,source.source_id,0,signal,false);
        signal.throwIfAborted();
        update({source,connector,target,imported:draft.imported,sessionIndex,selectedSessions:[]});
      })}>扫描历史会话</button>
      <button disabled={!!busy || importBlocked} onClick={()=>fileInput.current?.click()}>导入对话</button>
      <input ref={fileInput} disabled={importBlocked} type="file" hidden multiple accept=".json,.jsonl" aria-label="选择对话文件" onChange={e=>{
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = '';
        if (!files.length) return;
        void run('读取文件中…',async signal=>{
          if (files.length > MAX_SELECTED_SESSIONS || files.reduce((n,file)=>n+file.size,0) > 8*1024*1024) {
            throw new Error(`最多选择 ${MAX_SELECTED_SESSIONS} 个文件，合计不超过 8 MiB。`);
          }
          const items = await Promise.all(files.map(async file=>previewSessionFile(source.source_id,await file.text(),file.name)));
          signal.throwIfAborted();
          update({source,connector,target,imported:draft.imported,sessionIndex:{items,next:null,files:true},selectedSessions:items});
        });
      }}/>
    </div>
    <small>{importBlocked ? '当前连接不允许导入并回读对话文件，请使用扫描。' :
      '可导入 JSON 或 Codex JSONL 文件，每个文件一条对话。只读取用户请求，确认前不会上传。'}</small>
    {status}
    <footer>{cancel}</footer>
  </section>;
}
