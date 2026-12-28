import type { Draft, Experiment, NodeId, Overview } from './contract.js';
import {
  computeNodeContent,
  isAppliedStatus,
  isFailedStatus,
  isSessionFault,
  stageIndex,
  wasCancelled,
} from './canvasState.js';
import { driverName, globalSources, targetLabel } from './skillCatalog.js';

export const GUIDE_STORAGE_KEY = 'uep-workbench-guide-v1';

export type GuideStageId = 'connect' | 'prepare' | 'evolve' | 'deliver';
export type GuideStageStatus = 'done' | 'ended' | 'current' | 'upcoming';

export interface GuideStep {
  id: GuideStageId;
  title: string;
  body: string;
}

export const GUIDE_STEPS: readonly GuideStep[] = [
  {
    id: 'connect',
    title: '连接环境',
    body:
      '在「连接 Agent」启动扫描全局 Skills → 选择 Harness → 连接。支持 Codex、Claude Code、OpenCode 和 Penguin。「连接检查」会显示连接器是否就绪。项目目录请在「其他已授权来源」中选择。',
  },
  {
    id: 'prepare',
    title: '准备实验',
    body:
      '在「优化目标」选择整个 Skill 或其中一节。打开「历史会话」，勾选 1–32 条，点「让 Penguin 提题」或「导入所选会话」。核对任务和评分规则，清除敏感信息后点「生成测试题库」。在「测试题库」核对训练集与独立测试集。',
  },
  {
    id: 'evolve',
    title: '自动进化',
    body:
      '到「自进化引擎」核对计划与预算，确认优化范围、算法和评测上限后再启动。评测可能产生费用。候选方案在隔离环境中运行，不会自动改动原文件。',
  },
  {
    id: 'deliver',
    title: '验证与应用',
    body:
      '在「验证与应用」核对独立测试集得分、退步题和文件差异。确认改进后再写回，写回后可回滚。遇到报错时，可在 Penguin 中点「让 Penguin 协助排查」，或在浏览器里复制排查信息。',
  },
];

export const GUIDE_LEAD =
  'UEP 是面向 Agent 的改进工作台。用真实任务比较原版和候选方案，再决定是否应用改动。点「在画布上看」可预览各阶段的操作，不会启动评测。';

export const GUIDE_TARGET_NOTE =
  '优化对象是 Target，不限于 Skill。协议定义了 Skill、Prompt、Loop、上下文记忆、工具策略五类目标。目前可迭代优化前 3 类，工作台支持从本机全局 Skill 或已授权项目目录中选择。';

export function guideDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(GUIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissGuide(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(GUIDE_STORAGE_KEY, '1');
  } catch {}
}

export function isFreshCanvas(draft: Draft, openNode: NodeId | null, hasExperiment: boolean): boolean {
  if (openNode || hasExperiment) return false;
  return (
    !draft.source &&
    !draft.target &&
    !draft.catalog &&
    !draft.sessionIndex &&
    !draft.selectedSessions?.length &&
    !draft.imported?.length &&
    !draft.benchmark &&
    !draft.pendingNoticeBenchmark &&
    !draft.pendingBenchmarkId &&
    !draft.evidence?.length &&
    !draft.runs &&
    !draft.algorithm &&
    !draft.improvementGoal
  );
}

export function shouldAutoShowGuide(opts: {
  dismissed: boolean;
  draft: Draft;
  openNode: NodeId | null;
  hasExperiment: boolean;
}): boolean {
  return !opts.dismissed && isFreshCanvas(opts.draft, opts.openNode, opts.hasExperiment);
}

export type GuideAction =
  | { type: 'scanSkills' }
  | { type: 'scanSessions' }
  | { type: 'open'; node: NodeId };

export function nextGuideAction(
  draft: Draft,
  overview: Overview,
  experiment?: Experiment,
  round = experiment?.current_round ?? 1,
): GuideAction {
  // A restored experiment has no draft imports or catalog. Its selected round is authoritative.
  if (experiment) {
    const atDelivery = stageIndex({ draft, round }, overview, experiment) === 3;
    return { type: 'open', node: atDelivery ? 'delivery' : 'engine' };
  }
  if (overview.session.connected === false || isSessionFault(overview, draft.source)) {
    return { type: 'open', node: 'agent' };
  }
  if (!draft.source) {
    return globalSources(overview).length > 0
      ? { type: 'scanSkills' }
      : { type: 'open', node: 'agent' };
  }
  if (!draft.target) {
    if (draft.catalog) return { type: 'open', node: 'skill' };
    return globalSources(overview).length ? { type: 'scanSkills' } : { type: 'open', node: 'agent' };
  }
  if (draft.benchmark) return { type: 'open', node: 'engine' };
  if (!draft.imported?.length) {
    return draft.sessionIndex ? { type: 'open', node: 'sessions' } : { type: 'scanSessions' };
  }
  return { type: 'open', node: 'sessions' };
}

export function guideActionLabel(action: GuideAction): string {
  if (action.type === 'scanSkills') return '启动扫描全局 Skills';
  if (action.type === 'scanSessions') return '扫描历史会话';
  switch (action.node) {
    case 'agent':
    case 'adapter':
      return '连接 Agent';
    case 'skill':
      return '选择优化目标';
    case 'sessions':
      return '准备测试题库';
    case 'bench':
      return '查看测试题库';
    case 'engine':
      return '核对计划与启动';
    case 'delivery':
      return '查看验证与应用';
  }
}

export interface GuideStageView extends GuideStep {
  status: GuideStageStatus;
  summary: string;
  action: GuideAction;
  actionLabel: string;
}

export interface GuideView {
  stages: readonly GuideStageView[];
  primaryAction: GuideAction;
  primaryLabel: string;
  hasSources: boolean;
  completedCount: number;
}

export function buildGuideView(
  draft: Draft,
  overview: Overview,
  experiment?: Experiment,
  round = experiment?.current_round ?? 1,
): GuideView {
  const globals = globalSources(overview);
  const activeSource =
    draft.source ??
    (experiment ? overview.sources.find((s) => s.source_id === experiment.source_id) : undefined);
  const targetId = draft.target?.target_id ?? experiment?.target_id;
  const hasBenchmark = Boolean(draft.benchmark || experiment?.benchmark_id);
  const primaryAction = nextGuideAction(draft, overview, experiment, round);
  const disconnected = !experiment && (overview.session.connected === false || isSessionFault(overview, activeSource));
  const atDelivery = primaryAction.type === 'open' && primaryAction.node === 'delivery';
  const currentStatus = round === experiment?.current_round ? experiment.status : undefined;
  const content = (node: NodeId) => computeNodeContent({ draft, round }, overview, node, experiment);
  const label = (action: GuideAction) => {
    if (!experiment || action.type !== 'open') return guideActionLabel(action);
    if (action.node === 'agent') return '查看来源';
    if (action.node === 'delivery' && wasCancelled(currentStatus)) return '查看验证记录';
    return content(action.node).action;
  };

  const doneFlags: Record<GuideStageId, boolean> = {
    connect: !disconnected && Boolean(activeSource || targetId || hasBenchmark || experiment),
    prepare: Boolean((targetId && hasBenchmark) || experiment),
    evolve: atDelivery,
    deliver: isAppliedStatus(currentStatus) || currentStatus === 'rolled_back',
  };

  const summaries: Record<GuideStageId, string> = {
    connect: disconnected ? '来源连接异常，请重新连接' : activeSource
      ? `已连接 ${driverName(activeSource)}`
      : globals.length > 0
        ? `已发现 ${globals.length} 个全局来源，待扫描连接`
        : '待连接本机 Agent 或项目来源',
    prepare:
      targetId && hasBenchmark
        ? `已选 ${targetLabel(targetId)} · 题库已就绪`
        : targetId
          ? `已选 ${targetLabel(targetId)} · 待生成测试题库`
          : '待选择 Target 与测试题库',
    evolve: experiment ? content('engine').detail : '待核对计划并启动评测',
    deliver: experiment ? content('delivery').detail : '评测完成后核对退步与写回',
  };

  const actions: Record<GuideStageId, GuideAction> = {
    connect: !experiment && !disconnected && globals.length > 0 && !draft.catalog ? { type: 'scanSkills' } : { type: 'open', node: 'agent' },
    prepare: experiment || hasBenchmark ? { type: 'open', node: 'bench' } : primaryAction,
    evolve: { type: 'open', node: 'engine' },
    deliver: { type: 'open', node: 'delivery' },
  };

  let foundCurrent = false;
  let completedCount = 0;
  const stages: GuideStageView[] = GUIDE_STEPS.map((step) => {
    const isDone = doneFlags[step.id];
    let status: GuideStageStatus = 'upcoming';
    if (step.id === 'evolve' && (wasCancelled(currentStatus) || isFailedStatus(currentStatus))) {
      status = 'ended';
    } else if (isDone) {
      completedCount += 1;
      status = 'done';
    } else if (!foundCurrent) {
      status = 'current';
      foundCurrent = true;
    }
    const action = actions[step.id];
    return {
      ...step,
      status,
      summary: summaries[step.id],
      action,
      actionLabel: label(action),
    };
  });

  const prefix = experiment ? `第 ${round} 轮` : completedCount === 0 ? '开始第一步' : '继续';
  const primaryLabel = `${prefix} · ${label(primaryAction)}`;

  return {
    stages,
    primaryAction,
    primaryLabel,
    hasSources: overview.sources.length > 0,
    completedCount,
  };
}

export interface TourStep {
  id: Exclude<NodeId, 'adapter'>;
  stage: GuideStageId;
  title: string;
  body: string;
  placement: 'top' | 'bottom' | 'left' | 'right';
}

export const GUIDE_TOUR_STEPS: readonly TourStep[] = [
  {
    id: 'agent', stage: 'connect', placement: 'top',
    title: '连接本机 Agent',
    body: '点框内的「启动扫描」，选好 Agent 后连接。看到「连接检查」已就绪，就可以选择优化目标了。',
  },
  {
    id: 'skill', stage: 'prepare', placement: 'bottom',
    title: '选择优化目标',
    body: '连接后，点击名称选择整个 Skill。只改一段时，展开右侧箭头，选中对应章节。',
  },
  {
    id: 'sessions', stage: 'prepare', placement: 'bottom',
    title: '从历史会话提题',
    body: '点「扫描会话」，勾选 1–32 条。可点「让 Penguin 提题」或「导入所选会话」手动整理。',
  },
  {
    id: 'bench', stage: 'prepare', placement: 'bottom',
    title: '生成测试题库',
    body: '在历史会话中核对题目和评分规则，点「生成测试题库」。再到这里检查训练集和独立测试集。',
  },
  {
    id: 'engine', stage: 'evolve', placement: 'left',
    title: '启动自进化引擎',
    body: '先点「核对计划」，确认优化范围与预算。启动后才会在隔离环境中评测，可能产生费用。',
  },
  {
    id: 'delivery', stage: 'deliver', placement: 'left',
    title: '确认无退步再写回',
    body: '对照独立测试集得分、退步题和文件差异。确认改进后再写回，需要时可回滚到原版本。',
  },
];

function describeTourStep(step: TourStep, stage: GuideStageView, draft: Draft, experiment?: Experiment) {
  if (step.id === 'agent' && draft.source && !experiment) {
    return stage.status === 'done'
      ? { ...step, title: '查看已连接的 Agent', body: `${stage.summary}。点这里查看或切换来源，再到「优化目标」选择 Skill。` }
      : { ...step, title: '重新连接 Agent', body: '当前来源不可用。打开「连接 Agent」，检查本机服务并重新选择来源。' };
  }
  if (!experiment) return step;
  // Restored rounds may have no editable draft. Describe the actual read-only
  // controls so that a review never invites a second scan or run.
  switch (step.id) {
    case 'agent':
      return { ...step, title: '查看本轮来源', body: '这里显示本轮连接的 Agent。来源已锁定，如需更换，请先复制草稿。' };
    case 'skill':
      return { ...step, title: '查看本轮优化目标', body: '点这里查看本轮使用的目标。要调整 Skill 或分段，请先复制草稿。' };
    case 'sessions':
      return { ...step, title: '查看历史会话', body: '历史会话用于整理任务与评分规则。要查看本轮实际使用的题目，请打开「测试题库」。' };
    case 'bench':
      return { ...step, title: '查看本轮题库', body: '检查训练集与独立测试集的题目。训练集用于改进候选方案，测试集用于验证效果。' };
    case 'engine':
      return { ...step, title: stage.actionLabel, body: `${stage.summary}。打开「自进化引擎」查看本轮计划和执行状态。` };
    case 'delivery':
      return {
        ...step,
        title: stage.actionLabel || '等待验证结果',
        body: `${stage.summary}。在「验证与应用」查看本轮记录，核对独立测试集得分和文件差异。`,
      };
  }
}

export function buildTourProgress(
  draft: Draft,
  overview: Overview,
  experiment?: Experiment,
  round = experiment?.current_round ?? 1,
) {
  const view = buildGuideView(draft, overview, experiment, round);
  const stages = new Map(view.stages.map(stage => [stage.id, stage]));
  const hasBenchmark = Boolean(draft.benchmark || experiment);
  // Split the preparation stage into three stops. A bound run can outlive all draft data.
  const prepared = {
    skill: Boolean(draft.target || experiment),
    sessions: Boolean(draft.imported?.length || hasBenchmark),
    bench: hasBenchmark,
  };
  const statuses = {} as Record<TourStep['id'], GuideStageStatus>;
  let preparing = stages.get('prepare')!.status === 'current';
  for (const { id, stage } of GUIDE_TOUR_STEPS) {
    if (id === 'skill' || id === 'sessions' || id === 'bench') {
      statuses[id] = prepared[id] ? 'done' : preparing ? 'current' : 'upcoming';
      if (!prepared[id]) preparing = false;
    } else {
      statuses[id] = stages.get(stage)!.status;
    }
  }
  const completedCount = Object.values(statuses).filter(status => status === 'done').length;
  const complete = statuses.delivery === 'done';
  const currentIndex = GUIDE_TOUR_STEPS.findIndex(step => statuses[step.id] === 'current');
  return {
    statuses,
    steps: GUIDE_TOUR_STEPS.map(step => {
      const stage = stages.get(step.stage)!;
      return { ...describeTourStep(step, stage, draft, experiment), stageTitle: stage.title };
    }),
    completedCount,
    complete,
    resumeIndex: Math.max(0, currentIndex),
    primaryAction: view.primaryAction,
    primaryHint: experiment ? view.primaryLabel : guideActionLabel(view.primaryAction),
    primaryLabel: complete ? '完成' : completedCount === 0 ? '开始第一步' : '继续当前步骤',
  };
}
