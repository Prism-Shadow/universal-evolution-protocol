import type { PanelProps } from './contract';
import { host } from './client';

export default function Panel({node,overview,draft,setDraft,open,experiment,api,refresh}:PanelProps) {
  const targets = overview.targets.filter(t => t.source_id === draft.source?.source_id);
  const sources = node === 'agent' || node === 'adapter';
  return <section className="desktop-tools">
    {sources && <>
      <h2>选择 Agent</h2>
      {overview.sources.map(source => <button key={source.source_id} onClick={() => {
        setDraft({source}); open('skill');
      }}>{source.name} · {source.driver}</button>)}
      {!overview.sources.length && <p>尚无已授权的来源。请从项目目录启动工作台，或在 Penguin 中添加项目。</p>}
      {host === 'penguin' && <button onClick={() => void api('/workspaces/choose', {}).then(refresh, e => window.alert(e.message))}>选择项目目录</button>}
    </>}
    {node === 'skill' && <><h2>已导入的 Skill</h2>
      {targets.map(t => <button key={JSON.stringify(t)} onClick={() => {setDraft({...draft,target:t}); open('bench');}}>{t.target_id} · {t.scope}</button>)}
      {!targets.length && <button onClick={() => open('agent')}>选择已接入来源</button>}</>}
    {node === 'bench' && <><h2>题库</h2>{overview.benchmarks.map(b => <button key={b.benchmark_id}
      onClick={() => {setDraft({...draft,benchmark:b}); open('engine');}}>{b.name}</button>)}
      {!overview.benchmarks.length && <p>尚未导入题库</p>}</>}
    {node === 'sessions' && <p>已有题库时无需选择历史会话。</p>}
    {(node === 'engine' || node === 'delivery') && <><h2>{experiment?.name || '实验设置'}</h2>
      <p>{experiment ? `第 ${experiment.current_round} 轮 · ${experiment.status}` : [draft.source?.name, draft.target?.target_id, draft.benchmark?.name].filter(Boolean).join(' · ') || '请先选择来源、Skill 和题库。'}</p></>}
  </section>;
}
