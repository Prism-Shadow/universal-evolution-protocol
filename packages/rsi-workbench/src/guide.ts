import type { Draft, Experiment, NodeId, Overview } from './contract.js';
import {
  computeNodeContent,
  isAppliedStatus,
  isFailedStatus,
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
  nodes: readonly string[];
  body: string;
}

export const GUIDE_STEPS: readonly GuideStep[] = [
  {
    id: 'connect',
    title: '连接环境',
    nodes: ['连接 Agent', '连接检查'],
    body:
      '在「连接 Agent」启动扫描全局 Skills → 选择 Harness → 连接。已安装 Codex、Claude Code、OpenCode 或 Penguin 时可直接切换，也可在「其他已授权来源」接入项目目录。',
  },
  {
    id: 'prepare',
    title: '准备实验',
    nodes: ['优化目标', '历史会话', '测试题库'],
    body:
      '选择要优化的 Target（整份或其中一节）。扫描历史会话，勾选 1–32 条后点「让 Penguin 提题」，或「导入所选会话」手动整理题目，再生成训练集与测试集分开的测试题库。',
  },
  {
    id: 'evolve',
    title: '自动进化',
    nodes: ['自进化引擎'],
    body:
      '到「自进化引擎」核对计划与预算，确认后启动。候选在隔离环境中评测，不会自动改动原文件。',
  },
  {
    id: 'deliver',
    title: '验证与应用',
    nodes: ['验证与应用'],
    body:
      '到「验证与应用」查看独立测试集得分、退步题与改动对比，确认没有退步后再写回，写回后可回滚；哪一步报错，都可以点「让 Penguin 协助排查」。',
  },
];

export const GUIDE_LEAD =
  'UEP 是面向 Agent 的改进工作台：选一个优化目标（Target）和测试题库，它在隔离环境里自动迭代候选方案，用独立测试集验证；确认没有退步后，再由你确认写回原文件，写回后可以回滚。';

export const GUIDE_TARGET_NOTE =
  '优化对象是 Target，不限于 Skill：协议定义了 Skill、Prompt、Loop、上下文记忆、工具策略五类；目前可迭代优化的是 Skill、Prompt、Loop，工作台支持从本机全局 Skill 或已授权项目目录中选择。';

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
  if (!draft.source) {
    return globalSources(overview).length > 0
      ? { type: 'scanSkills' }
      : { type: 'open', node: 'agent' };
  }
  if (!draft.target) {
    return draft.catalog?.skills.length ? { type: 'open', node: 'skill' } : { type: 'scanSkills' };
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
    connect: Boolean(activeSource || targetId || hasBenchmark || experiment),
    prepare: Boolean((targetId && hasBenchmark) || experiment),
    evolve: atDelivery,
    deliver: isAppliedStatus(currentStatus) || currentStatus === 'rolled_back',
  };

  const summaries: Record<GuideStageId, string> = {
    connect: activeSource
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
    connect: !experiment && globals.length > 0 && !draft.catalog ? { type: 'scanSkills' } : { type: 'open', node: 'agent' },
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
