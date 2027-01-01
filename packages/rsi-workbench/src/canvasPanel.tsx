import { StepNotice, type StepSignal } from './stepMotion';
import { useApplicationAccess } from './RunMonitor';
import { useContext, useEffectEvent, useLayoutEffect, useRef, type ComponentType, type ReactElement } from 'react';
import type { PanelProps } from './contract.js';
import { NODE_ART_ID, NODE_LABELS } from './canvasGeometry.js';
import { SvgIcon } from './boardIcons.js';
import { DiscoveryContext, scanText } from './discovery.js';
import { isPlanningRound } from './canvasState.js';

export interface PanelHostProps extends PanelProps {
  Panel: ComponentType<PanelProps>;
  canvasName: string;
  expandDetails?:()=>void;
  signal?: StepSignal;
  saveError?: string;
  refreshError?: string | null;
}

export function isDetailPage(node?: PanelProps['node'] | null) {
  return node === 'engine' || node === 'delivery';
}

export function PanelHost(props: PanelHostProps) {
  if (props.expandDetails) return <NodeDialog {...props} Panel={DetailSummary}/>;
  return isDetailPage(props.node) ? <ExperimentPage {...props} /> : <NodeDialog {...props} />;
}

function DetailSummary({node,draft,experiment,open,round,finishStep}:PanelProps) {
  const delivery=node==='delivery';
  const action=delivery?'查看结果与差异':experiment && !isPlanningRound(experiment,round)?'查看进度':'核对实验计划';
  return <section className="desktop-tools step-form">
    <strong>{draft.target?.target_id ?? experiment?.target_id} · 第 {round} 轮</strong>
    <p>{draft.benchmark?.name ?? experiment?.benchmark_id}</p>
    <p>{delivery?'核对门禁和版本后再决定是否写回。':'查看配置、预算或进度，不会自动启动。'}</p>
    <footer><button onClick={()=>open(null)}>取消</button><button className="primary" onClick={finishStep}>{action}</button></footer>
  </section>;
}

function ExperimentPage({ Panel, canvasName: _name, refreshError: _error, signal, saveError: _save, ...props }: PanelHostProps) {
  const { node, open, experiment, round } = props;
  const page = useRef<HTMLElement>(null);
  const mayReview = useApplicationAccess(props.draft, experiment, round);
  const progress = !!experiment && !isPlanningRound(experiment, round);
  const label = node === 'delivery' ? '应用结果' : progress ? '自进化与验证' : '实验计划';
  useLayoutEffect(() => {
    const el = page.current!;
    el.scrollTop = 0;
    el.focus({preventScroll: true});
  }, [node, round]);
  return (
    <section id="experiment-page" data-phase={signal?.phase} data-page={node} ref={page} tabIndex={-1} aria-label={label}>
      <nav className="page-path" aria-label="实验导航">
        <button type="button" onClick={() => open(null)} title="返回画布 (Esc)">
          <SvgIcon id="arrowLeft" size={15}/>返回画布
        </button>
        <SvgIcon id="chevronRight" size={13}/>
        <strong aria-current="page">{label}</strong>
        {experiment && (node === 'delivery' || (progress && mayReview)) && (
          <button type="button" className="page-switch" onClick={() => open(node === 'delivery' ? 'engine' : 'delivery')}>
            {node === 'delivery' ? '查看进度' : '应用结果'}<SvgIcon id="chevronRight" size={13}/>
          </button>
        )}
      </nav>
      {signal && <StepNotice signal={signal}/>}
      <div className="page-content" key={node} inert={!!signal}>
        {node === 'delivery' && !mayReview ? <p role="status">尚无有效门禁凭证。请到自进化引擎查看报告。</p> : <Panel {...props} />}
      </div>
    </section>
  );
}

function NodeDialog({
  Panel,
  canvasName,
  saveError, finishStep, expandDetails,
  refreshError,
  localConnection,
  localSourceActions,
  api,
  overview,
  canvasId,
  node,
  draft,
  setDraft,
  experiment,
  bind,
  round,
  setRound,
  open,
  refresh,
  scanSkills,
  scanSessions,
  generateBench,
  scanError,
  host,
  refreshKey,
  boundSessionId,
  onBoundSessionChange,
  extractionPolls,
}: PanelHostProps): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const discovery = useContext(DiscoveryContext)!;
  const { frame, cancel } = discovery;
  const scanning = !!frame;
  const compact = !scanning;
  const closing = useRef(false);
  useLayoutEffect(()=>{
    closing.current=false;
    return ()=>{ closing.current=true; };
  },[]);
  useLayoutEffect(()=>{
    const el = dialog.current;
    if (!compact || !el) return;
    const anchor = () => document.querySelector<HTMLElement>(`#board [data-node="${node}"]`);
    const place = () => {
      if (!el.open || !el.isConnected) return;
      const box = anchor()?.getBoundingClientRect();
      if (!box?.width || !box.height) return;
      const w = el.offsetWidth, h = el.offsetHeight, gap=14;
      const maxX=window.innerWidth-w-gap, maxY=window.innerHeight-h-gap;
      const right = box.right+gap<=maxX, left = box.left-w-gap>=gap;
      const x = right ? box.right+gap : left ? box.left-w-gap : box.left+(box.width-w)/2;
      const y = right || left ? box.top+(box.height-h)/2 : box.bottom+gap<=maxY ? box.bottom+gap : box.top-h-gap;
      el.style.left = `${Math.round(Math.max(gap,Math.min(x,maxX)))}px`;
      el.style.top = `${Math.round(Math.max(gap,Math.min(y,maxY)))}px`;
      el.style.transformOrigin = right?'left center':left?'right center':'center top';
    };
    const observer = new ResizeObserver(place);
    observer.observe(el);
    const live = anchor();
    if (live) observer.observe(live);
    place();
    const raf=requestAnimationFrame(place);
    window.addEventListener('resize',place);
    return ()=>{cancelAnimationFrame(raf);observer.disconnect();window.removeEventListener('resize',place);};
  },[compact,node]);
  const lastFocus = useRef<HTMLElement | null>(null);
  const escape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    dismiss();
  });
  useLayoutEffect(() => cancel, [cancel]);
  useLayoutEffect(() => {
    const el = dialog.current!;
    // The compact strip must leave pointer and keyboard access to the camera.
    if (scanning) {
      el.style.removeProperty('left'); el.style.removeProperty('top');
      el.show();
      window.addEventListener('keydown', escape);
      el.querySelector<HTMLButtonElement>('.scan-cancel')?.focus({ preventScroll: true });
    } else {
      const focus = lastFocus.current;
      el.showModal();
      if (focus?.isConnected) focus.focus({ preventScroll: true });
    }
    return () => {
      window.removeEventListener('keydown', escape);
      el.close();
    };
  }, [scanning]);

  useLayoutEffect(() => {
    if (scanning) return;
    const el = dialog.current!;
    const search = el.querySelector<HTMLInputElement>('input[type="search"]');
    if (search && window.matchMedia('(pointer: fine)').matches) {
      search.focus({ preventScroll: true });
    } else if (!el.contains(document.activeElement)) {
      el.querySelector<HTMLButtonElement>('.panel-head button')?.focus({ preventScroll: true });
    }
    const source = document.querySelector(`#board [data-node="${node}"]`)?.getBoundingClientRect();
    if (!compact && source && typeof el.animate === 'function' && !el.closest('[data-motion="quiet"]')) {
      const dx = source.left + source.width / 2 - window.innerWidth / 2;
      const dy = source.top + source.height / 2 - window.innerHeight / 2;
      const animation = el.animate([{ translate: `${dx * .12}px ${dy * .12}px` }, { translate: '0 0' }], {
        duration: 255, easing: 'cubic-bezier(.22,.8,.27,1)',
      });
      return () => animation.cancel();
    }
  }, [node, scanning]);

  function dismiss() {
    const el = dialog.current;
    if (!el || el.dataset.closing) return;
    closing.current=true;
    if (frame) {
      if (frame.target === 'bench' && frame.ready) return discovery.reveal();
      cancel();
      open(null);
      return;
    }
    if (el.closest('[data-motion="quiet"]')) return open(null);
    el.dataset.closing = 'true';
    const exit = el.getAnimations?.().find(a => 'animationName' in a && a.animationName === 'panel-out');
    if (!exit) return open(null);
    void exit.finished.catch(() => {}).then(() => { if (el.isConnected) open(null); });
  }

  const library = node === 'bench' || node === 'sessions';
  return (
    <dialog
      ref={dialog}
      className="panel-backdrop"
      data-scanning={scanning || undefined}
      data-compact={compact || undefined}
      data-size={library ? 'medium' : 'small'}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      aria-label={scanning ? scanText(frame, false) : `${NODE_LABELS[node]} 面板`}
      onClick={(ev) => {
        if (!scanning && ev.target === ev.currentTarget) {
          dismiss();
        }
      }}
    >
      <section
        className="panel-sheet"
        data-panel-node={node}
        hidden={scanning}
        onFocus={event => { lastFocus.current = event.target; }}
      >
        <header className="panel-head between">
          <div className="row panel-head-left">
            <SvgIcon id={NODE_ART_ID[node]} size={18} />
            <div className="panel-titles">
              <strong>{node==='engine'?'⑥ 自进化引擎':node==='delivery'?'⑦ 应用结果':node === 'agent' ? '① 选择 Harness' : node === 'bench' ? '⑤ 导入 Benchmark' : node === 'skill' ? '③ 选择优化目标' : node === 'sessions' ? '④ 选择历史会话' : '② 检查连接器'}</strong>
              <span>
                {canvasName === '未命名实验' && !experiment ? '' : canvasName}
                {experiment ? ` · 第 ${round} 轮` : ''}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="tool"
            aria-label="关闭面板"
            title="关闭面板 (Esc)"
            onClick={dismiss}
          >
            <SvgIcon id="close" size={15} />
          </button>
        </header>

        <div key={node} className="panel-body">
          {refreshError && (node === 'agent' || node === 'adapter') && (
            <p className="inline-banner" role="alert">来源刷新失败，仍显示上次的列表。{refreshError}</p>
          )}
          {saveError && <p role="alert">{saveError}</p>}
          <Panel
            finishStep={()=>{ if (!closing.current) (expandDetails??finishStep)?.(); }}
            localConnection={localConnection}
            localSourceActions={localSourceActions}
            scanSkills={scanSkills}
            scanSessions={scanSessions}
            generateBench={generateBench}
            scanError={scanError}
            api={api}
            overview={overview}
            canvasId={canvasId}
            node={node}
            draft={draft}
            setDraft={next=>{if (!closing.current) setDraft(next);}}
            experiment={experiment}
            bind={bind}
            round={round}
            setRound={setRound}
            open={(next) => next === null ? dismiss() : open(next)}
            refresh={refresh}
            host={host}
            refreshKey={refreshKey}
            boundSessionId={boundSessionId}
            onBoundSessionChange={onBoundSessionChange}
            extractionPolls={extractionPolls}
          />
        </div>
      </section>
      {frame && (
        <div className="scan-strip">
          <span className="reading" aria-hidden="true">
            {[0, 1, 2, 3, 4].map(i => <i key={i} style={{ animationDelay: `${-i * 150}ms` }} />)}
          </span>
          <span role="status">{scanText(frame, false)}</span>
          {frame.ready && frame.target==='bench' && <button type="button" className="scan-reveal" onClick={discovery.reveal}>查看结果</button>}
          {!(frame.target === 'bench' && frame.ready) &&
            <button type="button" className="tool scan-cancel" aria-label={frame.target === 'bench' ? '取消生成' : frame.target === 'agent' ? '取消选择' : frame.target === 'adapter' ? '停止检查连接' : '取消扫描'} onClick={dismiss}>
              <SvgIcon id="close" size={15} />
            </button>}
        </div>
      )}
    </dialog>
  );
}
