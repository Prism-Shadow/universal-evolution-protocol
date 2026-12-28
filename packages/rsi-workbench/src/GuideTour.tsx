import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import type { Draft, Experiment, Overview } from './contract.js';
import { SvgIcon } from './boardIcons.js';
import { NODE_LABELS } from './canvasGeometry.js';
import { ConnectionHelp } from './GuideDialog.js';
import { buildTourProgress, type GuideAction, type TourStep } from './guide.js';
import {
  computeTourPopoverLayout, expandSpotlightRect, spotlightPath, type TourRect, type TourSize,
} from './tourGeometry.js';

export interface GuideTourProps {
  stepIndex: number;
  draft: Draft;
  overview: Overview;
  experiment?: Experiment;
  round?: number;
  localConnection?: ReactElement;
  onStepChange: (nextIndex: number) => void;
  onClose: () => void;
  onFinishAction: (action: GuideAction) => void;
  onManual: () => void;
  onTarget?: () => void;
}

interface Measurements {
  viewport: TourSize;
  card: TourSize;
  hole: TourRect | null;
}

function useSpotlight(step: TourStep) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [measurements, setMeasurements] = useState<Measurements>({
    viewport: { width: 1280, height: 800 }, card: { width: 336, height: 208 }, hole: null,
  });

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>('.tour-next')?.focus({ preventScroll: true });
    return () => el.close();
  }, []);

  useLayoutEffect(() => {
    const layer = dialog.current!;
    const card = content.current!;
    const board = layer.closest('.uep-root')?.querySelector<HTMLElement>('#board');
    const viewportEl = board?.parentElement;
    const selector = `[data-node="${step.id}"]`;
    let frame = 0;
    let target: HTMLElement | null = null;

    // The board uses transforms for its camera and node springs. ResizeObserver alone
    // cannot see them. Scope mutation tracking to this node and the board.
    const resize = new ResizeObserver(schedule);
    const changes = new MutationObserver(schedule);
    function measure() {
      frame = 0;
      const node = board?.querySelector<HTMLElement>(selector) ?? null;
      if (target !== node) {
        if (target) resize.unobserve(target);
        target = node;
        changes.disconnect();
        if (board) changes.observe(board, { childList: true, attributeFilter: ['style', 'class'] });
        if (target) {
          changes.observe(target, { attributeFilter: ['style', 'class'] });
          resize.observe(target);
        }
      }
      const viewport = { width: layer.clientWidth, height: layer.clientHeight };
      const rect = target?.getBoundingClientRect();
      const hole = rect && rect.width && rect.height && board?.style.visibility !== 'hidden'
        ? expandSpotlightRect(rect, viewport) : null;
      setMeasurements({
        viewport,
        card: { width: card.offsetWidth, height: card.offsetHeight },
        hole: hole?.width && hole.height ? hole : null,
      });
      // Follow the short viewport entrance animation, then stop reading layout.
      if (viewportEl?.getAnimations().some(animation => animation.playState === 'running')) schedule();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    resize.observe(layer);
    resize.observe(card);
    if (viewportEl) resize.observe(viewportEl);
    if (board) changes.observe(board, { childList: true, attributeFilter: ['style', 'class'] });
    measure();
    card.parentElement!.scrollTop = 0;
    if (document.activeElement?.matches('.tour-dot')) {
      card.querySelector<HTMLElement>('.tour-dot[aria-current]')?.focus({ preventScroll: true });
    } else if (!card.contains(document.activeElement)) {
      card.querySelector<HTMLElement>('.tour-next')?.focus({ preventScroll: true });
    }
    return () => {
      resize.disconnect();
      changes.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [step.id]);

  return { dialog, content, ...measurements };
}

export default function GuideTour({
  stepIndex, draft, overview, experiment, round, localConnection,
  onStepChange, onClose, onFinishAction, onManual, onTarget,
}: GuideTourProps): ReactElement {
  const progress = useMemo(
    () => buildTourProgress(draft, overview, experiment, round),
    [draft, overview, experiment, round],
  );
  const total = progress.steps.length;
  const step = progress.steps[stepIndex]!;
  const isLast = stepIndex === total - 1;
  const status = progress.statuses[step.id];
  const { dialog, content, viewport, card, hole } = useSpotlight(step);
  const layout = computeTourPopoverLayout(hole, card, viewport, step.placement);
  const radius = step.id === 'engine' ? 20 : 16;
  const style = {
    left: layout.left, top: layout.top,
    '--tour-arrow': `${layout.arrowOffset}px`,
    '--tour-max-height': `${layout.maxHeight}px`,
  } as CSSProperties;
  const needsConnection = step.id === 'agent' && !experiment && (localConnection || !overview.sources.length);
  const targetLabel = step.id === 'agent' && !draft.source && !experiment && !needsConnection
    ? '启动扫描'
    : step.id === 'sessions' && !draft.imported?.length && !draft.sessionIndex && !experiment
      ? '扫描会话'
      : `打开${NODE_LABELS[step.id]}`;

  return (
    <dialog
      ref={dialog}
      className="tour-layer"
      data-tour-step={step.id}
      aria-labelledby="tour-title"
      aria-describedby="tour-desc"
      onCancel={ev => { ev.preventDefault(); onClose(); }}
      onKeyDown={ev => {
        if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.nativeEvent.isComposing) return;
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        ev.preventDefault();
        const next = stepIndex + (ev.key === 'ArrowRight' ? 1 : -1);
        if (next >= 0 && next < total) onStepChange(next);
      }}
    >
      <svg className="tour-scrim" width={viewport.width} height={viewport.height} aria-hidden="true">
        <path fillRule="evenodd" d={spotlightPath(viewport, hole, radius)} />
      </svg>
      {hole && (
        <div className="tour-ring" style={{ ...hole, borderRadius: radius }}>
          {onTarget && (
            <button type="button" aria-label={targetLabel} onClick={onTarget} />
          )}
        </div>
      )}
      <div className={`tour-position is-${layout.placement}`} style={style}>
        {layout.placement !== 'center' && <span className="tour-arrow" aria-hidden="true" />}
        <div className="tour-card">
          <div className="tour-content" ref={content}>
            <div className="tour-head">
              <span className="tour-count">{stepIndex + 1} / {total}</span>
              <span>{step.stageTitle}</span>
              {(progress.completedCount > 0 || status === 'upcoming') && (
                <span className="tour-status">{{ done: '已完成', current: '当前步骤', ended: '已结束', upcoming: '预览' }[status]}</span>
              )}
              <button type="button" className="tool tour-close" aria-label="关闭引导" title="关闭引导 (Esc)" onClick={onClose}>
                <SvgIcon id="close" size={15} />
              </button>
            </div>
            <div aria-live="polite" aria-atomic="true">
              <h2 id="tour-title">{step.title}</h2>
              <div id="tour-desc">
                {needsConnection ? <ConnectionHelp localConnection={localConnection} /> : step.body}
              </div>
            </div>
            {isLast && !progress.complete && (
              <p className="tour-hint" id="tour-action">{experiment ? '' : '接下来，'}{progress.primaryHint}</p>
            )}
            <div className="tour-links">
              <div className="tour-dots" role="group" aria-label="引导步骤">
                {progress.steps.map((item, index) => (
                  <button
                    type="button"
                    key={item.id}
                    tabIndex={index === stepIndex ? 0 : -1}
                    aria-current={index === stepIndex ? 'step' : undefined}
                    aria-label={`第 ${index + 1} 步：${item.title}`}
                    title={item.title}
                    className="tour-dot"
                    onClick={() => onStepChange(index)}
                  />
                ))}
              </div>
              <button type="button" className="tour-manual" onClick={onManual}>
                <SvgIcon id="book" size={14} />用户手册
              </button>
            </div>
            <div className="tour-foot">
              {(!isLast || !progress.complete) && (
                <button type="button" className="tour-skip" onClick={onClose}>
                  {isLast ? '仅关闭' : '跳过'}
                </button>
              )}
              {stepIndex > 0 && (
                <button type="button" className="top-btn tour-prev" onClick={() => onStepChange(stepIndex - 1)}>上一步</button>
              )}
              <button
                type="button"
                className="primary tour-next"
                aria-describedby={isLast && !progress.complete ? 'tour-action' : undefined}
                onClick={() => {
                  if (!isLast) onStepChange(stepIndex + 1);
                  else if (progress.complete) onClose();
                  else onFinishAction(progress.primaryAction);
                }}
              >
                {isLast ? progress.primaryLabel : '下一步'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
