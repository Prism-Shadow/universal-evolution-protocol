import type { ReactElement } from 'react';
import { SvgIcon } from './boardIcons.js';
import type { Draft, Experiment, Overview } from './contract.js';
import { localDiscovery, localDiscoveryNotice } from './localDiscovery.js';
import {
  buildGuideView,
  GUIDE_LEAD,
  GUIDE_TARGET_NOTE,
  GUIDE_TOUR_STEPS,
  type GuideAction,
} from './guide.js';

export interface GuideProps {
  onStart: (action: GuideAction) => void;
  onShowTour?: (index?: number) => void;
  onClose: () => void;
  returnToTour: boolean;
  draft: Draft;
  overview: Overview;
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

export function ConnectionHelp({ localConnection, overview }: { localConnection?: ReactElement; overview: Overview }) {
  const hint = localDiscoveryNotice(overview);
  if (hint) return <div className="guide-cli" role="note">{hint}</div>;
  if (localConnection) return localConnection;
  const count = localDiscovery(overview)?.sources.length;
  if (count) return <div className="guide-cli" role="note">
    本机有 {count} 个来源待连接。可在「选择 Harness」中点「查看本机来源」，核对后再确认连接。
  </div>;
  return (
    <div className="guide-cli" role="note">
      <span>未发现本机来源。可在终端启动本机服务，或从项目目录打开工作台。</span>
      <div className="guide-cli-cmds">
        <code>penguin rsi up</code>
        <code>uep-rsi open --cwd .</code>
      </div>
    </div>
  );
}

export default function Guide({
  onStart, onShowTour, onClose, returnToTour, draft, overview, experiment, round, localConnection,
}: GuideProps): ReactElement {
  const view = buildGuideView(draft, overview, experiment, round);
  return (
    <>
      <nav className="page-path" aria-label="手册导航">
        <button type="button" onClick={onClose} title="返回 (Esc)">
          <SvgIcon id="arrowLeft" size={15} />{returnToTour ? '返回引导' : '返回工作台'}
        </button>
        <SvgIcon id="chevronRight" size={13} />
        <strong aria-current="page">用户手册</strong>
        {onShowTour && (
          <button type="button" className="page-switch" onClick={() => onShowTour()}>
            <SvgIcon id="target" size={15} />{returnToTour ? '从头演示' : '新手引导'}
          </button>
        )}
      </nav>
      <article className="page-content guide-manual">
        <header>
          <h1 id="guide-heading">从连接 Agent 到验证改进</h1>
          <p>{GUIDE_LEAD}</p>
        </header>
        {(localConnection || !view.hasSources) && <ConnectionHelp localConnection={localConnection} overview={overview} />}
        <ol className="guide-steps">
          {view.stages.map((step, i) => (
            <li key={step.id} className={`guide-step is-${step.status}`} aria-current={step.status === 'current' ? 'step' : undefined}>
              <span className="guide-step-no" aria-hidden="true">
                {step.status === 'done' ? <SvgIcon id="check" size={15} /> : i + 1}
              </span>
              <div className="guide-step-main">
                <div className="guide-step-head">
                  <h2>{step.title}</h2>
                  <span className="guide-step-badge">{STATUS_LABELS[step.status]}</span>
                  {onShowTour && (
                    <button
                      type="button"
                      className="guide-locate"
                      aria-label={`在画布上查看${step.title}`}
                      onClick={() => onShowTour(GUIDE_TOUR_STEPS.findIndex(item => item.stage === step.id))}
                    >
                      <SvgIcon id="target" size={14} />在画布上看
                    </button>
                  )}
                </div>
                <p>{step.body}</p>
                <div className="guide-step-foot">
                  <span>{step.summary}</span>
                  {step.status !== 'upcoming' && (
                    <button type="button" className="guide-step-jump" onClick={() => onStart(step.action)}>
                      {step.actionLabel}<SvgIcon id="chevronRight" size={13} />
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
        <section className="guide-notes">
          <h2>优化范围</h2>
          <p>{GUIDE_TARGET_NOTE}</p>
          <h2>画布操作</h2>
          <p>拖动画布移动视角，双击空白处复位。按 <kbd>⌘ / Ctrl + K</kbd> 搜索，按 <kbd>Esc</kbd> 返回。侧栏「新手引导」可以随时重看演示，按左右方向键切换步骤。</p>
          <p>一张画布对应一个实验。刷新后会恢复草稿，手动编辑的内容只保留在当前标签页。其他客户端创建的实验可从右下角同步。</p>
          <p>归档的画布可从「归档」恢复。移除画布不会删除实验，可从「运行记录」重新打开。共享会话快照和题库也会保留。</p>
        </section>
        <button type="button" className="primary" onClick={() => onStart(view.primaryAction)}>
          {view.primaryLabel}
        </button>
      </article>
    </>
  );
}
