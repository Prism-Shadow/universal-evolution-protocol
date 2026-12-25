import { useEffect, useRef, useState } from 'react';
import type { ImportedSession, PanelProps, SessionItem } from './contract';
import { SvgIcon } from './boardIcons';
import { driverName, mapLimited } from './skillCatalog';
import { generationIssue, scoringGuide, sessionPage, sessionTasks, splitSessions } from './sessionTasks';

function dateOf(row: SessionItem) {
  const time = Date.parse(row.started_at ?? '');
  return Number.isFinite(time) && time > 0 ? new Date(time).toLocaleString('zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }) : '';
}

export default function SessionLibrary({ draft, setDraft, api, scanSessions, generateBench, scanError, experiment }: PanelProps) {
  const source = draft.source;
  const imported = draft.imported ?? [];
  const [choosing, choose] = useState(!imported.length || generationIssue(draft)?.action === '继续导入');
  const [selected, select] = useState<SessionItem[]>(imported);
  const [onlySelected, restrict] = useState(false);
  const [search, filter] = useState('');
  const [preview, expand] = useState<string>();
  const [questions, cache] = useState(new Map<string, string[]>());
  const [turns, pick] = useState(new Map<string, number>());
  const [error, fail] = useState('');
  const [busy, setBusy] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const request = async (label: string, work: (signal: AbortSignal) => Promise<void>) => {
    if (controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setBusy(label); fail('');
    try { await work(active.signal); }
    catch (err) { if (!active.signal.aborted) fail((err as Error).message); }
    finally { if (!active.signal.aborted) { controller.current = null; setBusy(''); } }
  };
  if (!source) return <p>尚未连接会话来源。</p>;
  const sourceId = source.source_id;
  const { items = [], next } = draft.sessionIndex ?? {};
  const selectedIds = new Set(selected.map(s => s.session_id));
  const locked = !!experiment;
  // Use the scan order, not the filtered position. Do not read a private turn just to name a row.
  const order = new Map(items.map((row, i) => [row.session_id, i + 1]));
  const title = (row: SessionItem) => row.title?.trim() ||
    questions.get(row.session_id)?.[turns.get(row.session_id) ?? 0] ||
    imported.find(s => s.session_id === row.session_id)?.statement ||
    `会话 ${order.get(row.session_id) ?? row.session_id.slice(-8)}`;
  const query = search.trim().toLowerCase();
  const visible = onlySelected ? selected : items.filter(row => [row.session_id, title(row), row.workspace_name, dateOf(row), questions.get(row.session_id)?.join(' ')]
    .join(' ').toLowerCase().includes(query));
  const hidden = selected.length - visible.filter(s => selectedIds.has(s.session_id)).length;
  const all = visible.length > 0 && visible.every(row => selectedIds.has(row.session_id));

  function more() {
    if (next == null) return;
    void request('加载中…', async signal => {
      const page = await sessionPage(api, sourceId, next, signal);
      const unique = new Map([...items, ...page.items].map(row => [row.session_id, row]));
      setDraft({ ...draft, sessionIndex: { items: [...unique.values()], next: page.next } });
    });
  }

  function toggle(row: SessionItem) {
    if (onlySelected && selected.length === 1) restrict(false);
    select(selectedIds.has(row.session_id) ? selected.filter(s => s.session_id !== row.session_id) : [...selected, row]);
  }

  function peek(row: SessionItem) {
    const id = row.session_id;
    expand(preview === id ? undefined : id);
    if (preview === id || questions.has(id)) return;
    void request('读取中…', async signal => {
      const tasks = await sessionTasks(api, row, signal);
      cache(prev => new Map(prev).set(id, tasks));
    });
  }

  function importSelected() {
    void request('导入中…', async signal => {
      const tasks = await mapLimited(selected, signal, async row => {
        const id = row.session_id;
        const existing = imported.find(s => s.session_id === id);
        if (existing && !turns.has(id)) return existing;
        const list = questions.get(id) ?? await sessionTasks(api, row, signal);
        const statement = list[turns.get(id) ?? 0];
        if (!statement) throw new Error(`「${title(row).slice(0, 48)}」没有可提取的用户任务，请取消勾选。`);
        return { ...row, statement, rubric: scoringGuide(statement) };
      });
      const changed = tasks.length !== imported.length || tasks.some((row, i) => row !== imported[i]);
      if (changed) setDraft({ ...draft, imported: tasks, benchmark: undefined, evidence: undefined });
      choose(false); expand(undefined); pick(new Map());
    });
  }

  const { training, test, skipped } = splitSessions(imported, sourceId);
  const issue = generationIssue(draft);
  const update = (row: ImportedSession, patch: Partial<ImportedSession>) => {
    setDraft({ ...draft, imported: imported.map(s => s.session_id === row.session_id ? { ...s, ...patch } : s),
      benchmark: undefined, evidence: undefined });
  };
  const showList = () => {
    select(imported); choose(true); expand(undefined); fail(''); filter(''); restrict(false);
    if (!draft.sessionIndex) scanSessions?.();
  };
  const message = error || scanError;
  return <section className="desktop-tools session-picker" aria-busy={!!busy}>
    {choosing ? <>
      <div className="tool-line">
        <strong>{driverName(source)} · {next != null ? '已加载 ' : ''}{items.length} 条会话</strong>
        <button className="quiet-link" disabled={!!busy} onClick={() => {
          fail(''); cache(new Map()); pick(new Map()); expand(undefined); restrict(false); filter(''); scanSessions?.();
        }}><SvgIcon id="refresh" size={14}/> 重新扫描</button>
      </div>
      {locked && <small>仅供查看。这里列出该来源的全部会话，本轮题目请在测试题库中查看。</small>}
      {(items.length > 0 || onlySelected) && <>
        {onlySelected ? <div className="picker-filter">
          <button className="quiet-link" onClick={() => restrict(false)}><SvgIcon id="arrowLeft" size={14}/> 全部会话</button>
          <button className="quiet-link" disabled={!!busy} onClick={() => { select([]); restrict(false); }}>清空选择</button>
        </div> : <div className="picker-filter">
          <input type="search" placeholder="搜索项目、标题或时间" aria-label="搜索历史会话" value={search} onChange={e => filter(e.target.value)} />
          {!locked && <button className="quiet-link" disabled={!!busy || !visible.length} onClick={() =>
            select(all ? selected.filter(s => !visible.some(v => v.session_id === s.session_id)) :
              [...selected, ...visible.filter(s => !selectedIds.has(s.session_id))])
          }>{all ? '取消全选' : '全选当前结果'}</button>}
        </div>}
        <div className="picker-group">
          {visible.map(row => {
            const id = row.session_id;
            const checked = selectedIds.has(id);
            const expanded = preview === id;
            const list = questions.get(id);
            const prior = imported.find(s => s.session_id === id);
            const turn = turns.get(id) ?? (prior && list ? list.indexOf(prior.statement) : 0);
            const when = dateOf(row);
            const name = title(row);
            const shortId = id.length > 18 ? `…${id.slice(-8)}` : id;
            const context = [row.workspace_name, when || shortId].filter(Boolean).join(' · ');
            const label = `${name.slice(0, 64)} · ${shortId}`;
            return <div key={id} className={`session-item${checked ? ' selected' : ''}`}>
              <div className="session-row">
                <label>
                  {!locked && <input type="checkbox" checked={checked} disabled={!!busy} onChange={() => toggle(row)}
                    aria-label={`选择 ${label}`}/>}
                  <span><strong title={name}>{name}</strong>
                    <small title={id}>{context}</small></span>
                </label>
                <button className="quiet-link" aria-expanded={expanded} disabled={!!busy}
                  aria-label={`${expanded ? '收起' : '预览'} ${label}`} onClick={() => peek(row)}>
                  {expanded ? '收起' : '预览'} <SvgIcon id="chevronRight" size={13}/>
                </button>
              </div>
              {expanded && <section className="task-preview">
                {!list ? <small>{busy || '暂时无法预览'}</small> : list.length === 0 ? <small>没有可提取的用户任务。</small>
                  : list.map((q, i) => <label key={i}>
                    {!locked && <input type="radio" name="turn" checked={checked && turn === i} onChange={() => {
                      pick(new Map(turns).set(id, i)); if (!checked) toggle(row);
                    }}/>}
                    <span>{q}</span>
                  </label>)}
              </section>}
            </div>;
          })}
          {!visible.length && <div className="picker-empty">没有匹配的会话。<button className="quiet-link" onClick={() => filter('')}>清除搜索</button></div>}
        </div>
      </>}
      {next != null && !onlySelected && <button className="quiet-link" disabled={!!busy} onClick={more}>加载更多</button>}
      {!onlySelected && !items.length && !message && <p className="picker-empty">这个 Agent 还没有可用的历史会话。</p>}
      {message && <p role="alert">{message}</p>}
      {!locked && (items.length > 0 || selected.length > 0 || imported.length > 0) && <footer className="picker-footer">
        <div>
          {selected.length ? <button className="selected-count" aria-pressed={onlySelected} disabled={!!busy}
            onClick={() => restrict(!onlySelected)}>已选 {selected.length} 条 <SvgIcon id="chevronRight" size={13}/></button>
            : <strong>请选择会话</strong>}
          <small>{hidden ? `有 ${hidden} 条不在当前结果中` : draft.benchmark ? '更换会话后需重新生成题库' : '每条会话提取一个任务，可在预览中更换'}</small>
        </div>
        {!!imported.length && <button disabled={!!busy} className="quiet-link" onClick={() => { choose(false); fail(''); }}>返回</button>}
        <button className="primary" disabled={!!busy || !selected.length} onClick={importSelected}>{busy || '导入所选会话'}</button>
      </footer>}
    </> : <>
      <div className="tool-line">
        <strong>已导入 {imported.length} 条会话</strong>
        {!locked && <button className="quiet-link" onClick={showList}><SvgIcon id="plus" size={14}/> 调整会话</button>}
      </div>
      <small>{locked ? '展开查看已导入的题目和评分规则。' : '展开可编辑题目和评分规则。'}题库不包含完整会话。</small>
      <div className="picker-group">
        {imported.map((row, i) => {
          const group = training.includes(row) ? '训练' : test.includes(row) ? '测试' : '跳过';
          const attached = draft.evidence?.includes(row.session_id);
          return <details className="task-review" key={row.session_id}>
            <summary><small>{group}</small><span>{row.statement || '未填写题干'}</span><SvgIcon id="chevronRight" size={14}/></summary>
            <fieldset disabled={locked}>
              <label>题干<textarea rows={3} value={row.statement} aria-label={`第 ${i+1} 题题干`}
                onChange={e => update(row, {statement:e.target.value})}/></label>
              <label>评分规则<textarea rows={4} value={row.rubric} aria-label={`第 ${i+1} 题评分规则`}
                onChange={e => update(row, {rubric:e.target.value})}/></label>
              {group === '训练' && !locked && <label className="evidence-option">
                <input type="checkbox" checked={!!attached} disabled={!attached && (draft.evidence?.length ?? 0) >= 32}
                  onChange={() => setDraft({ ...draft, evidence: attached ? draft.evidence?.filter(id => id !== row.session_id)
                    : [...draft.evidence ?? [], row.session_id] })}/>
                额外引用整条会话作归因证据，运行时可能发送给模型
              </label>}
            </fieldset>
          </details>;
        })}
      </div>
      {!!skipped && <small>已跳过 {skipped} 个空白或重复任务。</small>}
      {issue && <p role="status">{issue.detail}</p>}
      {message && <p role="alert">{message}</p>}
      {!locked && <footer className="picker-footer">
        <span>训练 {training.length} 题 · 测试 {test.length} 题</span>
        {!test.length ? <button className="primary" onClick={showList}>继续导入</button>
          : <button className="primary" disabled={!!busy || !!issue}
            onClick={generateBench}>{draft.benchmark ? '重新生成题库' : '生成测试题库'}</button>}
      </footer>}
    </>}
  </section>;
}
