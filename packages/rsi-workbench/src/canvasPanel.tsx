import type { ComponentType, ReactElement } from 'react';
import type { PanelProps } from './contract.js';
import { NODE_LABELS } from './canvasGeometry.js';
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
  return (
    <div
      className="panel-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${NODE_LABELS[node]} 面板`}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) {
          open(null);
        }
      }}
    >
      <section className="panel-sheet" data-panel-node={node}>
        <header className="panel-head between">
          <div className="row panel-head-left">
            <button
              type="button"
              className="panel-back"
              onClick={() => open(null)}
            >
              <SvgIcon id="arrowLeft" size={14} />
              返回画布
            </button>
            <span className="rule" />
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
              onClick={() => open(null)}
            >
              <SvgIcon id="close" size={15} />
            </button>
          </div>
        </header>

        <div className="panel-body">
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
            open={open}
            refresh={refresh}
          />
        </div>
      </section>
    </div>
  );
}
