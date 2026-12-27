import { useEffect, useRef, useState } from 'react';
import type { PanelProps, Source, Target } from './contract';
import { host } from './client';
import { targetKey } from './selection';
import { driverName, globalSources, sameSkillVersion, sectionLabel, selectSkill, selectSource, skillSections, targetLabel, wholeSkillId } from './skillCatalog';
import { SvgIcon } from './boardIcons';
import AskPenguinHelp from './AskPenguinHelp';
import Engine from './Engine';
import Delivery from './Delivery';
import Library from './Library';
import { extractErrorDetails } from './sessionTasks';
import { retrySourceRead, type SourceRequest } from './sourceRetry';

export default function Panel(p: PanelProps) {
  const key = JSON.stringify([p.canvasId,p.node,p.draft.source?.source_id]);
  if (p.node === 'delivery') return <Delivery key={key} {...p}/>;
  if (p.node === 'engine' && !p.experiment && (!p.draft.target || !p.draft.benchmark)) {
    const missingNode = !p.draft.source ? 'agent' : !p.draft.target ? 'skill' : 'sessions';
    const missingLabel = !p.draft.source
      ? '前往连接 Agent'
      : !p.draft.target
        ? '前往选择优化目标'
        : '前往准备测试题库';
    return <section className="desktop-tools">
      <h2>自进化引擎暂不可用</h2>
      <p>{!p.draft.target ? '请先连接 Agent 并选择优化目标。' : '请先从历史会话生成题库。'}</p>
      <button type="button" className="primary" onClick={() => p.open(missingNode)}>{missingLabel}</button>
    </section>;
  }
  if (p.node === 'engine') return <Engine key={key} {...p}/>;
  if (p.node === 'bench' && !p.experiment && !p.draft.benchmark && !p.draft.pendingNoticeBenchmark) return null;
  if (p.node === 'sessions' || p.node === 'bench') return <Library key={key} {...p}/>;
  if (p.experiment) {
    const target = p.draft.target?.target_id ?? p.experiment.target_id;
    return <section className="desktop-tools">
      <h2>{p.node === 'skill' ? (target ? targetLabel(target) : '本轮目标') :
        p.draft.source ? driverName(p.draft.source) : '本轮来源'}</h2>
      <p>本轮设置已锁定。要更换来源或 Skill，请复制草稿。</p>
      <button onClick={() => p.open('engine')}>查看本轮详情</button>
    </section>;
  }
  return <Selection key={key} {...p}/>;
}

function Selection({draft, overview, open, setDraft, node, api, refresh, scanSkills, scanError, host: propHost}: PanelProps) {
  const [error, fail] = useState<{request: SourceRequest; message: string; status?: number}>();
  const [busy, setBusy] = useState(false);
  const [search, filter] = useState('');
  const [expanded, expand] = useState<Record<string, boolean>>({});
  const [pending, confirm] = useState<{source: Source; target: Target}>();
  const [pendingSource, confirmSource] = useState<Source>();
  const [chosenSourceId, setChosenSourceId] = useState<string | undefined>(() => draft.source?.source_id);
  const [other, browse] = useState<{source: Source; targets: Target[]}>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (draft.source?.source_id) setChosenSourceId(draft.source.source_id);
  }, [draft.source?.source_id]);
  const { catalog } = draft;
  const eligible = globalSources(overview);
  const sources = catalog ? eligible.filter(s => catalog.sources.some(item => item.source_id === s.source_id)) : eligible;
  const selectedSource = eligible.find(s => s.source_id === chosenSourceId) ?? draft.source ?? catalog?.sources[0] ?? eligible[0];
  const activeSources = !other && draft.source && sources.some(s => s.source_id === draft.source?.source_id)
    ? sources.filter(s => s.source_id === draft.source?.source_id)
    : sources;
  const items = other?.targets ?? (catalog?.skills ?? overview.targets).filter(t =>
    t.scope === 'default' && /^skill:[^#]+$/.test(t.target_id) && activeSources.some(s => s.source_id === t.source_id));
  const query = async (request: SourceRequest, action: (signal: AbortSignal) => Promise<void>) => {
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task; setBusy(true); fail(undefined);
    try { await action(task.signal); }
    catch (e) { if (!task.signal.aborted) fail({request, ...extractErrorDetails(e)}); }
    finally { if (!task.signal.aborted) { controller.current = null; setBusy(false); } }
  };

  function chooseWorkspace() {
    void query({kind:'workspace'}, async signal => {
      const result = await api<{cancelled: boolean}>('/workspaces/choose', {}, signal);
      if (!signal.aborted && !result.cancelled) refresh();
    });
  }

  function previewExplicitProjectSource(source: Source) {
    void query({kind:'preview', source}, async signal => {
      const result = await api<{targets: Target[]}>(`/sources/${encodeURIComponent(source.source_id)}/targets/preview`, {kind:'skill', include_sections:true}, signal);
      if (!signal.aborted) browse({ source, targets: result.targets.filter(t =>
        /^skill:[^#]+$/.test(t.target_id) && t.source_id === source.source_id && t.version) });
    });
  }

  function useTarget(source: Source, target: Target) {
    const apply = () => { setDraft(selectSkill(draft, source, target)); open(null); };
    const parent = { ...target, target_id: wholeSkillId(target) };
    if (!other || overview.targets.some(t => targetKey(t) === targetKey(parent) && t.version === target.version)) {
      apply();
      return;
    }
    void query({kind:'import', source}, async signal => {
      const {target: saved} = await api<{target: Target}>(`/sources/${encodeURIComponent(source.source_id)}/targets/import`, {
        target_id: parent.target_id, scope: target.scope, version: target.version,
      }, signal);
      if (signal.aborted) return;
      if (targetKey(saved) !== targetKey(parent) || target.version !== saved.version) throw new Error('目标版本变化，请重新扫描。');
      refresh(); apply();
    });
  }

  function connectHarness(source: Source) {
    const reset = draft.source && draft.source.source_id !== source.source_id;
    if (reset && (draft.target || draft.imported?.length || draft.benchmark || draft.evidence?.length)) {
      confirmSource(source);
      return;
    }
    setDraft(selectSource(draft, source));
    open('skill');
  }

  function choose(source: Source, target: Target) {
    const reset = draft.source?.source_id !== source.source_id || (draft.target && !sameSkillVersion(draft.target, target));
    if (reset && (draft.imported?.length || draft.benchmark || draft.evidence?.length)) confirm({source, target});
    else useTarget(source, target);
  }

  const term = search.trim().toLowerCase();
  const matches = items.flatMap(t => {
    const source = other?.source ?? sources.find(s => s.source_id === t.source_id);
    const byName = [t.target_id.slice(6), source?.name, source && driverName(source), other && t.scope]
      .join(' ').toLowerCase().includes(term);
    const sections = skillSections(t).filter(s => byName || [s.target_id, targetLabel(s.target_id)]
      .join(' ').toLowerCase().includes(term));
    return byName || sections.length ? [{t, sections, byName}] : [];
  });
  const effectiveHost = propHost ?? host;
  const activeError = error?.message || scanError;
  const failed = error?.request;
  const diagnosticSource = failed ? failed.source : draft.source;
  const scan = () => { fail(undefined); scanSkills?.(); };
  return <section className="desktop-tools skill-picker" aria-busy={busy}>
    {activeError && (
      <div className="rsi-help-stack">
        <p role="alert">{activeError}</p>
        <AskPenguinHelp
          host={effectiveHost}
          overview={overview}
          operation={failed?.kind === 'import' ? '导入项目 Skill 目标' : failed?.kind === 'preview' ? '预览已授权来源'
            : failed?.kind === 'workspace' ? '选择项目目录' : '扫描 Skill 目标'}
          driver={diagnosticSource?.driver}
          sourceId={diagnosticSource?.source_id}
          status={error?.status}
          targetId={draft.target?.target_id}
          error={activeError}
          retryKind={failed?.kind === 'import' ? 'confirm' : 'readonly'}
          onRetry={() => {
            fail(undefined);
            retrySourceRead(failed, overview.sources, {preview:previewExplicitProjectSource, chooseWorkspace, scanSkills});
          }}
          compact
        />
      </div>
    )}
    {pending ? <>
      <h2>切换到 {targetLabel(pending.target.target_id)}？</h2>
      <p>切换后需重新导入会话和生成题库。已保存的题库仍会保留。</p>
      <div className="tool-line">
        <button disabled={busy} onClick={() => confirm(undefined)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => useTarget(pending.source, pending.target)}>确认切换</button>
      </div>
    </> : pendingSource ? <>
      <h2>切换到 {driverName(pendingSource)}？</h2>
      <p>切换 Harness 后需重新选择优化目标、导入会话和生成题库。已保存的题库仍会保留。</p>
      <div className="tool-line">
        <button disabled={busy} onClick={() => confirmSource(undefined)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => {
          const next = pendingSource;
          confirmSource(undefined);
          setDraft(selectSource(draft, next));
          open('skill');
        }}>确认切换</button>
      </div>
    </> : node !== 'skill' && !other ? <>
      <small>1. 扫描全局 Skills → 2. 选择 Harness → 3. 连接</small>
      {eligible.map(s => <button type="button" className="source-row" key={s.source_id}
        aria-pressed={selectedSource?.source_id === s.source_id}
        disabled={busy} onClick={() => {fail(undefined); setChosenSourceId(s.source_id);}}>
        <div><strong>{driverName(s)}</strong>{s.name !== driverName(s) && <small>{s.name}</small>}</div>
        <span>{catalog?.sources.some(item => item.source_id === s.source_id)
          ? `已同步 ${catalog.skills.filter(t => t.source_id === s.source_id).length} 个 Skill` : '已发现 · 待扫描'}
          {selectedSource?.source_id === s.source_id && <SvgIcon id="check" size={14}/>}</span>
      </button>)}
      {!eligible.length && !scanError && <p>尚未接入全局来源，请检查本机 Codex、Penguin、Claude Code 或 OpenCode 连接。</p>}
      {eligible.length > 0 && (catalog ? <>
        <button disabled={busy || !selectedSource} className="primary" onClick={() => selectedSource && connectHarness(selectedSource)}>
          连接 {selectedSource ? driverName(selectedSource) : 'Harness'}</button>
        <button disabled={busy} onClick={scan}>重新扫描全局 Skills</button>
      </> : <>
        <button disabled={busy} className="primary" onClick={scan}>启动扫描</button>
        {selectedSource && <button disabled={busy} onClick={() => connectHarness(selectedSource)}>
          连接 {driverName(selectedSource)}</button>}
      </>)}
      <details className="extra-sources">
        <summary>其他已授权来源</summary>
        <small>仅在你点击时读取该来源的全部授权目录，包括项目 Skills。</small>
        {overview.sources.filter(s => ['codex', 'claude_code'].includes(s.driver)).map(s =>
          <button key={s.source_id} disabled={busy} onClick={() => previewExplicitProjectSource(s)}>{s.name}</button>)}
        {host === 'penguin' && <button disabled={busy} onClick={chooseWorkspace}>选择项目目录</button>}
        <button disabled={busy} onClick={refresh}>刷新来源</button>
      </details>
    </> : <>
      <div className="tool-line">
        <strong>{other ? '选择要导入的 Skill' : `已同步 ${items.length} 个全局 Skill`}</strong>
        {other ? <button className="quiet-link" disabled={busy} onClick={() => {fail(undefined); browse(undefined); filter('');}}>返回来源</button>
          : <button className="quiet-link" onClick={scan}><SvgIcon id="scan" size={14}/> 重新扫描</button>}
      </div>
      {!other && sources.length > 1 && <div className="seg-group" role="group" aria-label="选择 Harness">
        {sources.map(s => <button key={s.source_id} type="button"
          aria-pressed={draft.source?.source_id === s.source_id}
          className={`seg-btn${draft.source?.source_id === s.source_id ? ' active' : ''}`}
          onClick={() => connectHarness(s)}>{driverName(s)}</button>)}
      </div>}
      {!!catalog?.issues.length && !other && <details className="scan-issues">
        <summary>有 {catalog.issues.length} 项未同步，展开查看</summary>
        {catalog.issues.map((issue, i) => <small key={i}>{issue}</small>)}
      </details>}
      {!!items.length && <input type="search" aria-label="搜索 Skill" placeholder="搜索 Skill、分段或 Agent" value={search} onChange={e => {filter(e.target.value); expand({});}}/>}
      {!matches.length && <p>{search ? '没有匹配的 Skill。' : '暂无可用 Skill，请检查目录或权限后重新扫描。'}</p>}
      {(other ? [other.source] : activeSources).map(s => {
        const group = matches.filter(({t}) => t.source_id === s.source_id);
        if (!group.length) return null;
        return <section key={s.source_id} className="picker-group">
          <div className="group-head"><span>{driverName(s)} · {group.length}</span>{s.name !== driverName(s) && <small>{s.name}</small>}</div>
          {group.map(({t, sections, byName}) => {
            const key = targetKey(t);
            const name = t.target_id.slice(6);
            const active = draft.target && sameSkillVersion(draft.target, t) ? draft.target.target_id : undefined;
            const shown = expanded[key] ?? (!byName || !!active?.includes('#'));
            return <div className="skill-branch" key={key}>
              <div className="skill-line">
                <button className="picker-row" disabled={busy} aria-pressed={active === t.target_id}
                  aria-label={`选择整个 ${name}`} title={`选择整个 ${name}`} onClick={() => choose(s, t)}>
                  <SvgIcon id="target" size={17}/><strong>{name}</strong>
                  {other && <small>{t.scope === 'default' ? '全局' : t.scope}</small>}
                  {active === t.target_id && <SvgIcon id="check" size={14}/>}
                </button>
                {sections.length > 0 && <button className="section-toggle" disabled={busy}
                  aria-label={`${name} 的分段`} aria-expanded={shown} onClick={() => expand({...expanded, [key]:!shown})}>
                  {!shown && active?.includes('#') && <SvgIcon id="check" size={14}/>}
                  {sections.length} 个分段<SvgIcon id="chevronRight" size={13}/>
                </button>}
              </div>
              {shown && sections.length > 0 && <div className="skill-sections" role="group" aria-label={name}>
                {sections.map(part => {
                  const slug = part.target_id.split('#')[1]!;
                  return <button type="button" key={slug} title={part.target_id} disabled={busy}
                    aria-pressed={active === part.target_id} onClick={() => choose(s, part)}>
                    <span>{sectionLabel(slug)}</span>
                    {active === part.target_id && <SvgIcon id="check" size={14}/>}
                  </button>;
                })}
              </div>}
            </div>;
          })}
        </section>;
      })}
    </>}
  </section>;
}
