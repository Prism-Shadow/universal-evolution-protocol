import { useContext, useEffectEvent, useLayoutEffect, useRef, type ComponentType, type ReactElement } from 'react';
import type { PanelProps } from './contract.js';
import { NODE_ART_ID, NODE_LABELS } from './canvasGeometry.js';
import { SvgIcon } from './boardIcons.js';
import { DiscoveryContext, scanText } from './discovery.js';
import { isPlanningRound } from './canvasState.js';

export interface PanelHostProps extends PanelProps {
  Panel: ComponentType<PanelProps>;
  canvasName: string;
  refreshError?: string | null;
  localConnection?: ReactElement;
}

export function isDetailPage(node?: PanelProps['node'] | null) {
  return node === 'engine' || node === 'delivery';
}

export function PanelHost(props: PanelHostProps) {
  return isDetailPage(props.node) ? <ExperimentPage {...props} /> : <NodeDialog {...props} />;
}

function ExperimentPage({ Panel, canvasName: _name, refreshError: _error, ...props }: PanelHostProps) {
  const { node, open, experiment, round } = props;
  const page = useRef<HTMLElement>(null);
  const progress = !!experiment && !isPlanningRound(experiment, round);
  const label = node === 'delivery' ? '验证结果' : progress ? '自进化' : '实验计划';
  useLayoutEffect(() => {
    const el = page.current!;
    el.scrollTop = 0;
    el.focus({preventScroll: true});
  }, [node, round]);
  return (
    <section id="experiment-page" data-page={node} ref={page} tabIndex={-1} aria-label={label}>
      <nav className="page-path" aria-label="实验导航">
        <button type="button" onClick={() => open(null)} title="返回画布 (Esc)">
          <SvgIcon id="arrowLeft" size={15}/>返回画布
        </button>
        <SvgIcon id="chevronRight" size={13}/>
        <strong aria-current="page">{label}</strong>
        {experiment && (node === 'delivery' || progress) && (
          <button type="button" className="page-switch" onClick={() => open(node === 'delivery' ? 'engine' : 'delivery')}>
            {node === 'delivery' ? '查看进度' : '验证结果'}<SvgIcon id="chevronRight" size={13}/>
          </button>
        )}
      </nav>
      <div className="page-content" key={node}>
        <Panel {...props} />
      </div>
    </section>
  );
}

function NodeDialog({
  Panel,
  canvasName,
  refreshError,
  localConnection,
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
  onStartPolling,
  onStopPolling,
  pollingBenchmarkId,
  pollingStatus,
}: PanelHostProps): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const discovery = useContext(DiscoveryContext)!;
  const { frame, cancel } = discovery;
  const scanning = !!frame;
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
    if (source && typeof el.animate === 'function' && !el.closest('[data-motion="quiet"]')) {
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
      data-size={library ? 'medium' : 'small'}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      aria-label={scanning ? (frame.target === 'bench' ? '生成测试题库' : '画布扫描') : `${NODE_LABELS[node]} 面板`}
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
              <strong>{!experiment && node === 'skill' ? '选择优化对象' : NODE_LABELS[node]}</strong>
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
          {localConnection && (node === 'agent' || node === 'adapter') ? localConnection : <Panel
            scanSkills={scanSkills}
            scanSessions={scanSessions}
            generateBench={generateBench}
            scanError={scanError}
            api={api}
            overview={overview}
            canvasId={canvasId}
            node={node}
            draft={draft}
            setDraft={setDraft}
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
            onStartPolling={onStartPolling}
            onStopPolling={onStopPolling}
            pollingBenchmarkId={pollingBenchmarkId}
            pollingStatus={pollingStatus}
          />}
        </div>
      </section>
      {frame && (
        <div className="scan-strip">
          <span className="reading" aria-hidden="true">
            {[0, 1, 2, 3, 4].map(i => <i key={i} style={{ animationDelay: `${-i * 150}ms` }} />)}
          </span>
          <span role="status">{scanText(frame, false)}</span>
          {frame.ready && <button type="button" className="scan-reveal" onClick={discovery.reveal}>查看结果</button>}
          {!(frame.target === 'bench' && frame.ready) &&
            <button type="button" className="tool scan-cancel" aria-label={frame.target === 'bench' ? '取消生成' : '取消扫描'} onClick={dismiss}>
              <SvgIcon id="close" size={15} />
            </button>}
        </div>
      )}
    </dialog>
  );
}
