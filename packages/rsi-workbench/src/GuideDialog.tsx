import type { ReactElement } from 'react';
import type { Draft, Experiment, Overview } from './contract.js';
import {
  buildGuideView,
  GUIDE_LEAD,
  GUIDE_STEPS,
  GUIDE_TARGET_NOTE,
  type GuideAction,
} from './guide.js';

export interface GuideProps {
  onStart: (action?: GuideAction) => void;
  onSkip: () => void;
  draft?: Draft;
  overview?: Overview;
  experiment?: Experiment;
  round?: number;
  localConnection?: ReactElement;
}

const STATUS_LABELS = {
  done: '已完成',
  ended: '已结束',
  current: '当前步骤',
  upcoming: '待完成',
} as const;

export default function Guide({
  onStart,
  onSkip,
  draft,
  overview,
  experiment,
  round,
  localConnection,
}: GuideProps): ReactElement {
  const view = overview ? buildGuideView(draft ?? {}, overview, experiment, round) : null;
  const steps = view ? view.stages : GUIDE_STEPS.map((step, idx) => ({
    ...step,
    status: idx === 0 ? ('current' as const) : ('upcoming' as const),
    summary: '',
    action: undefined,
    actionLabel: '',
  }));

  return (
    <div className="modal-guide">
      <p className="guide-lead">{GUIDE_LEAD}</p>
      <p className="guide-note">{GUIDE_TARGET_NOTE}</p>
      {localConnection ?? (view && !view.hasSources && (
        <div className="guide-cli" role="note">
          <span>当前尚未检测到本机来源，可在终端启动本地栈或打开项目：</span>
          <div className="guide-cli-cmds">
            <code>penguin rsi up</code>
            <code>uep-rsi open --cwd .</code>
          </div>
        </div>
      ))}
      <ol className="guide-steps">
        {steps.map((step, i) => (
          <li key={step.id} className={`guide-step is-${step.status}`}>
            <span className="guide-step-no" aria-hidden="true">
              {step.status === 'done' ? '✓' : i + 1}
            </span>
            <div className="guide-step-main">
              <div className="guide-step-head">
                <strong>{step.title}</strong>
                <div className="guide-node-pills" aria-label={`${step.title}对应画布节点`}>
                  {step.nodes.map((node) => (
                    <span key={node} className="guide-node-pill">
                      {node}
                    </span>
                  ))}
                </div>
                {view && (
                  <span className={`guide-step-badge is-${step.status}`}>
                    {STATUS_LABELS[step.status]}
                  </span>
                )}
              </div>
              <span className="guide-step-body">{step.body}</span>
              {step.summary && (
                <div className="guide-step-foot">
                  <small className="guide-step-summary">{step.summary}</small>
                  {step.action && step.status !== 'upcoming' && (
                    <button
                      type="button"
                      className="quiet-link guide-step-jump"
                      onClick={() => onStart(step.action)}
                    >
                      {step.actionLabel} →
                    </button>
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      <p className="guide-reopen">之后可在侧栏「新手引导」里重新打开。</p>
      <div className="modal-actions">
        <button type="button" className="top-btn" onClick={onSkip}>
          跳过，不再提示
        </button>
        <button type="button" className="primary" onClick={() => onStart(view?.primaryAction)}>
          {view ? view.primaryLabel : '开始第一步'}
        </button>
      </div>
    </div>
  );
}
