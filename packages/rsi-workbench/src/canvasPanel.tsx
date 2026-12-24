import { useLayoutEffect, useRef, type ComponentType, type ReactElement } from 'react';
import type { PanelProps } from './contract.js';
import { NODE_ART_ID, NODE_LABELS } from './canvasGeometry.js';
import { SvgIcon } from './boardIcons.js';

export interface PanelHostProps extends PanelProps {
  Panel: ComponentType<PanelProps>;
  canvasName: string;
  host: 'penguin' | 'browser';
  openBrowser: () => void;
}

export function PanelHost({
  Panel,
  canvasName,
  host,
  openBrowser,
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
}: PanelHostProps): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    const source = document.querySelector(`#board [data-node="${node}"]`)?.getBoundingClientRect();
    el.showModal();
    if (source && typeof el.animate === 'function' && !el.closest('[data-motion="quiet"]')) {
      const dx = source.left + source.width / 2 - window.innerWidth / 2;
      const dy = source.top + source.height / 2 - window.innerHeight / 2;
      el.animate([{ translate: `${dx * .12}px ${dy * .12}px` }, { translate: '0 0' }], {
        duration: 255, easing: 'cubic-bezier(.22,.8,.27,1)',
      });
    }
    return () => el.close();
  }, []);

  function dismiss() {
    const el = dialog.current;
    if (!el || el.dataset.closing) return;
    if (el.closest('[data-motion="quiet"]')) return open(null);
    el.dataset.closing = 'true';
    const exit = el.getAnimations?.().find(a => 'animationName' in a && a.animationName === 'panel-out');
    if (!exit) return open(null);
    void exit.finished.catch(() => {}).then(() => { if (el.isConnected) open(null); });
  }

  const wide = node === 'delivery' || (node === 'engine' && (experiment || draft.benchmark));
  const library = node === 'bench' || node === 'sessions';
  return (
    <dialog
      ref={dialog}
      className="panel-backdrop"
      data-size={wide ? 'wide' : library ? 'medium' : 'small'}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      aria-label={`${NODE_LABELS[node]} 面板`}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) {
          dismiss();
        }
      }}
    >
      <section className="panel-sheet" data-panel-node={node}>
        <header className="panel-head between">
          <div className="row panel-head-left">
            <SvgIcon id={NODE_ART_ID[node]} size={18} />
            <div className="panel-titles">
              <strong>{NODE_LABELS[node]}</strong>
              <span>
                {canvasName}
                {experiment ? ` · ${experiment.name || '已绑定实验'} · 第 ${round} 轮` : ''}
              </span>
            </div>
          </div>
          <div className="row panel-head-right">
            {host === 'penguin' && (
              <button
                type="button"
                className="top-btn primary-soft"
                onClick={openBrowser}
              >
                <SvgIcon id="external" size={13} />
                在浏览器打开
              </button>
            )}
            <button
              type="button"
              className="tool"
              aria-label="关闭面板"
              title="关闭面板 (Esc)"
              onClick={dismiss}
            >
              <SvgIcon id="close" size={15} />
            </button>
          </div>
        </header>

        <div key={node} className="panel-body">
          <Panel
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
          />
        </div>
      </section>
    </dialog>
  );
}
