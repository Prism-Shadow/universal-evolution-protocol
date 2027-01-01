import { useLayoutEffect, useRef, useState } from 'react';
import type { Api, LocalDiscovery, Overview } from './contract';
import { localDiscovery, localDiscoveryNotice, submitReview, type RefreshOverview, type Review } from './localDiscovery';
import './localSources.css';

export function LocalSourceDialog({ list, message, unavailable, connected, busy, refreshOnly, onSkip, onSubmit }: {
  list: LocalDiscovery;
  message?: string;
  unavailable?: string[];
  connected: Overview['sources'];
  busy: boolean;
  refreshOnly: boolean;
  onSkip: () => void;
  onSubmit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const skip = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    // Never default Enter to accepting a new or refreshed list.
    if (!busy) skip.current?.focus({ preventScroll: true });
  }, [busy, list.revision]);
  return <dialog className="local-discovery" ref={dialog} aria-labelledby="local-discovery-title"
    aria-describedby="local-discovery-description local-discovery-limits" onCancel={event => {
      event.preventDefault();
      if (!busy) onSkip();
    }}>
    <header>
      <h2 id="local-discovery-title">连接本机来源</h2>
      <span>共 {list.sources.length} 个</span>
    </header>
    <p id="local-discovery-description">确认后将连接全部来源，在本机保存连接配置和凭据，供后续按需读取 Skill 和会话。全局来源不限于当前项目。</p>
    <ul key={list.revision} tabIndex={0} aria-label="本机来源清单">
      {list.sources.map(source => {
        const failed = unavailable?.includes(source.source_id);
        const registered = connected.some(row => row.source_id === source.source_id);
        const alias = source.scope === 'project' ? source.workspace
          : source.source_id !== source.driver + '-local' ? source.source_id : undefined;
        return <li key={source.source_id} data-testid="local-discovery-source" data-scope={source.scope} title={source.source_id}>
          <div>
            <strong>{source.driver === 'codex' ? 'Codex CLI' : source.name}</strong>
            {alias && <code dir="auto">{alias}</code>}
            {failed ? <small>暂不可用</small> : registered && <small>已登记，将重新核对</small>}
          </div>
          <span>{source.scope === 'global' ? '全局' : '项目'}</span>
        </li>;
      })}
    </ul>
    <p id="local-discovery-limits">本次不会安装 Hook、扫描内容或启动评测，也不会授权写回。选择「暂不连接」仍可使用工作台。</p>
    {busy ? <p role="status">{refreshOnly ? '正在刷新清单…' : '正在连接本机来源…'}</p>
      : message && <p role="alert">{message}</p>}
    <footer>
      <button type="button" ref={skip} disabled={busy} data-testid="local-discovery-skip" onClick={onSkip}>暂不连接</button>
      <button type="button" className="primary" disabled={busy}
        data-testid={refreshOnly ? 'local-discovery-refresh' : 'local-discovery-confirm'}
        onClick={onSubmit}>{refreshOnly ? '刷新清单' : '确认连接全部'}</button>
    </footer>
  </dialog>;
}

export function useLocalSources(
  api: Api, host: 'browser' | 'penguin', overview: Overview | null, refresh: RefreshOverview, paused: boolean,
) {
  const [state, setState] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [pickerNotice, setPickerNotice] = useState('');
  const namespace = overview?.namespace;
  const available = localDiscovery(overview);
  const pending = available?.sources.length ? available : undefined;
  const current = state?.namespace === namespace ? state : undefined;
  // Freeze the displayed revision. Background overview updates cannot silently
  // replace the batch between review and confirmation.
  const automatic: Review | undefined = !current && !paused && pending && namespace ? { namespace, list: pending } : undefined;
  const review = current ?? automatic;
  useLayoutEffect(() => {
    if (automatic) setState(automatic);
  }, [automatic]);

  const list = pending && review?.list;
  const changed = !!list && list.revision !== pending?.revision;
  const refreshOnly = changed || !!review?.refreshOnly;
  const canChoose = host === 'penguin' && overview?.session.host === 'penguin' &&
    overview.session.source === 'local_handoff' && !!available;
  const reopenButton = useRef<HTMLButtonElement>(null);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    // The opener can disappear on refresh or while the native dialog is open.
    // Keep the browser's normal restoration when the original button survives.
    if (list || busy) {
      restoreFocus.current = true;
      return;
    }
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    const agent = document.querySelector('.panel-backdrop[open] [data-panel-node="agent"]');
    const target = pickerButton.current ?? agent?.querySelector<HTMLElement>('[data-driver][aria-pressed="true"]')
      ?? agent?.querySelector<HTMLElement>('[data-driver]') ?? reopenButton.current
      ?? document.querySelector<HTMLElement>('#board [data-node="agent"]');
    target?.focus({ preventScroll: true });
  }, [busy, list]);

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setPickerNotice('');
    try { await action(); }
    finally { inFlight.current = false; setBusy(false); }
  }

  function chooseProject() {
    if (!canChoose) return;
    void run(async () => {
      try {
        const result = await api<{ cancelled: boolean }>('/workspaces/choose', {});
        if (result.cancelled) return;
        const next = await refresh();
        if (!next) return setPickerNotice('未能刷新项目来源，请刷新工作台后重试。');
        const discovery = localDiscovery(next);
        if (!discovery?.sources.length) return setPickerNotice('所选目录暂无待连接的来源。');
        setState({ namespace: next.namespace, list: discovery });
      } catch {
        setPickerNotice('未能选择项目，请检查本机服务和目录权限后重试。');
      }
    });
  }

  if (!overview) return {};
  const hint = host === 'penguin' && localDiscoveryNotice(overview);
  if (hint) return {
    banner: <div className="inline-banner local-discovery-banner" role="note">{hint}</div>,
    actions: <small role="note">{hint}</small>,
  };
  const display = (selection?: LocalDiscovery) => {
    if (inFlight.current) return;
    const needsRefresh = !!pending && current?.refreshOnly;
    setState({ namespace: overview.namespace, list: selection, refreshOnly: needsRefresh,
      message: needsRefresh ? current?.message : undefined });
  };
  const show = () => display(pending);
  const skip = () => display();
  const dialog = list && review && <LocalSourceDialog list={list} busy={busy} connected={overview.sources}
    message={changed ? '本机来源清单已变化。请刷新后重新核对。' : review.message}
    unavailable={review.unavailable} refreshOnly={refreshOnly} onSkip={skip}
    onSubmit={() => void run(async () => setState(await submitReview(api, refresh, { ...review, refreshOnly })))}/>;
  const banner = !dialog && (pending || current?.message) ? (
    <div className="inline-banner local-discovery-banner" role="status">
      <span>{current?.message || `本机有 ${pending?.sources.length} 个来源可连接`}</span>
      {pending ? <button type="button" ref={reopenButton} disabled={busy} className="banner-retry" aria-haspopup="dialog"
          data-testid="local-discovery-open" onClick={show}>查看本机来源</button>
        : <button type="button" className="banner-retry" onClick={skip}>关闭</button>}
    </div>
  ) : undefined;
  const actions = pending || canChoose ? <div className="local-discovery-actions">
    {pending && <button type="button" disabled={busy} aria-haspopup="dialog" onClick={show}>查看本机来源</button>}
    {canChoose && <button type="button" ref={pickerButton} disabled={busy} onClick={chooseProject}>选择项目目录</button>}
    {pickerNotice && <small role="status">{pickerNotice}</small>}
  </div> : undefined;
  return { dialog, banner, actions };
}
