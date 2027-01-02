import { frozenComparison } from './reportModel';
import { inspectBenchmarkComposition } from './selection';
import type { Benchmark, Draft, Source, Target } from './contract';
import type {
  BenchmarkDetail,
  CaseVersionView,
  ParsedSession,
  SessionAlgorithm,
  SourceHealthResponse,
  SplitStatistics,
  TargetWithMeta,
  VerificationMode,
  VerificationReport,
} from './engine-types';

export const RETRY_REASON_LABELS: Record<string, string> = {
  invalid_json: '模型返回的 JSON 无效',
  invalid_clusters: '诊断归类缺少有效依据',
  invalid_repairs: '修复说明不完整或引用了未知问题簇',
  invalid_skill: 'Skill 内容无效',
  unchanged_skill: '候选与已测版本相同',
  model_unavailable: '模型服务暂时不可用',
  diagnostic_regression: '有训练集题目退步',
  diagnosed_cases_not_improved: '定位到的错题均未改善',
  diagnostic_not_improved: '训练集均分没有提升',
  observation_only: '仅供观测',
  agent_setup_timeout: '执行器初始化超时',
  agent_setup_failed: '执行器初始化失败',
  execution_timeout: '执行超时',
  execution_failed: '执行失败',
  experiment_failed: '实验执行失败',
  grading_failed: '评分失败',
  missing_trajectory: '缺少有效执行轨迹',
  runtime_mismatch: '执行环境或版本不匹配',
  duplicate_session: '执行会话重复',
  incomplete_result: '结果不完整或发生变化',
  evaluation_unconfirmed: '已提交的评测结果待核对',
  model_error: '模型请求失败',
  ok: '成功',
  missing_checks: '缺少训练集或独立测试集。需两组均非空才能启动验证。',
  overlapping_checks: '测试集与所选示例或训练集存在重复，请更换题集或调整参考会话。',
  comparison_only: '训练集与测试集题目数量差距超过 1 题，仅支持固定版本复验。',
  missing_runner: '当前没有可用的执行器，请检查运行环境配置。',
  runner_mismatch: '执行器与当前题集环境不匹配，请检查 Harbor 或本地执行配置。',
  version_conflict: '目标版本已变化，请刷新目标版本后重新核对计划。',
  project_changed: '目标、题集或配置已变化，请重新核对计划。',
  unauthorized: '连接认证已失效，请从入口重新打开工作台。',
  permission_denied: '当前连接权限不足，无法执行此操作。',
  plan_required: '请先核对并确认计划后再启动本轮验证。',
  target_execution_unconfirmed: '缺少执行器实际加载该 Skill 的证据，无法签发写回凭证。',
};

export function explainReason(code: string | undefined | null, fallback?: string): string {
  if (!code) return fallback || '未知原因';
  return RETRY_REASON_LABELS[code] ?? (fallback || code);
}

export function parseSession(raw: Record<string, unknown> | undefined | null): ParsedSession {
  const rec = raw && typeof raw === 'object' ? raw : {};
  const scopes = Array.isArray(rec.scopes)
    ? rec.scopes.filter((s): s is string => typeof s === 'string')
    : [];
  const features =
    rec.features && typeof rec.features === 'object'
      ? (rec.features as ParsedSession['features'])
      : {};
  return {
    scopes,
    features,
    ...(typeof rec.project_id === 'string' ? { project_id: rec.project_id } : {}),
    ...(typeof rec.agent_id === 'string' || rec.agent_id === null
      ? { agent_id: rec.agent_id }
      : {}),
  };
}

export function hasScope(session: ParsedSession, scope: string): boolean {
  if (session.scopes.includes(scope)) return true;
  if (scope === 'experiment:observe' && session.scopes.includes('experiment:read')) return true;
  return false;
}

export function isExternalSession({ features }: ParsedSession): boolean {
  return features.execution === 'external' || features.experiment_runtime?.runner === 'external';
}

export function defaultRunsPerCase(session: ParsedSession, mode: VerificationMode = 'evolve'): number {
  return mode === 'evolve' && isExternalSession(session) ? 3 : 2;
}

export function canRunExperiment(session: ParsedSession): boolean {
  return hasScope(session, 'experiment:run');
}

export function canReadReport(session: ParsedSession): boolean {
  return hasScope(session, 'experiment:read');
}

export function canWritebackSkill(session: ParsedSession): boolean {
  return hasScope(session, 'skills:deploy_approved') && hasScope(session, 'experiment:run');
}

export function isObserveOnlySession(session: ParsedSession): boolean {
  return !canReadReport(session) && hasScope(session, 'experiment:observe');
}

export function isSkillTarget(target: TargetWithMeta | Target | undefined | null): boolean {
  if (!target) return false;
  const meta = target as TargetWithMeta;
  if (meta.target_kind === 'skill' || meta.kind === 'skill') return true;
  if (typeof meta.skill_name === 'string' && meta.skill_name.length > 0) return true;
  return /^skill:[\w-]+(?:#[\w.:-]+)?$/.test(target.target_id);
}

export interface CompatibleAlgorithmItem {
  algo: SessionAlgorithm;
  compatible: boolean;
  reason?: string;
  label: string;
}

export function formatAlgorithmLabel(name: string, version?: string, displayName?: string): string {
  const title = name === 'default' && (!displayName || displayName === 'default') ? '默认' : displayName || name;
  if (!version || version === 'unversioned') return title;
  return /^[a-f0-9]{40,}$/i.test(version) ? `${title} · ${version.slice(0, 8)}` : `${title} · v${version}`;
}

export function resolveAlgorithms(
  session: ParsedSession,
  target: TargetWithMeta | Target | undefined | null,
  currentAlgorithm?: string,
): CompatibleAlgorithmItem[] {
  const rawList = (session.features.experiment_algorithms ?? []).filter(
    (item): item is SessionAlgorithm => Boolean(item && typeof item.name === 'string' && item.name.length > 0),
  );
  const section = Boolean(target?.target_id.includes('#') && isSkillTarget(target));
  const hasNonDefaultRec = rawList.some((a) => a.name !== 'default' && (section
    ? a.supported_operations?.includes('replace_text') && a.stages?.auto !== false : a.recommended));
  const filtered = hasNonDefaultRec
    ? rawList.filter((a) => a.name !== 'default' || a.name === currentAlgorithm)
    : rawList;

  const targetMeta = target as TargetWithMeta | undefined;
  const targetKind = targetMeta?.target_kind ?? targetMeta?.kind ?? (isSkillTarget(target) ? 'skill' : undefined);
  const wholeSkill = Boolean(target && /^skill:[^#]+$/.test(target.target_id));

  const mapped: CompatibleAlgorithmItem[] = filtered.map((algo) => {
    let compatible = true;
    let reason: string | undefined;

    if (algo.stages?.auto === false) {
      compatible = false;
      reason = '不支持自动进化流程';
    } else if (
      targetKind &&
      Array.isArray(algo.supported_target_kinds) &&
      algo.supported_target_kinds.length > 0 &&
      !algo.supported_target_kinds.includes(targetKind)
    ) {
      compatible = false;
      reason = `不支持目标类型 ${targetKind}`;
    } else if (
      section && algo.supported_operations?.length && !algo.supported_operations.includes('replace_text')
    ) {
      compatible = false;
      reason = '不支持分段编辑';
    } else if (
      wholeSkill &&
      Array.isArray(algo.supported_operations) &&
      algo.supported_operations.length > 0 &&
      !algo.supported_operations.includes('bind_artifact')
    ) {
      compatible = false;
      reason = '不支持整份 Skill (bind_artifact) 绑定操作';
    }

    return {
      algo,
      compatible,
      ...(reason ? { reason } : {}),
      label: formatAlgorithmLabel(algo.name, algo.version, algo.display_name),
    };
  });

  if (currentAlgorithm && !mapped.some((item) => item.algo.name === currentAlgorithm)) {
    mapped.push({
      algo: { name: currentAlgorithm, display_name: currentAlgorithm },
      compatible: false,
      reason: '当前服务端未列出该算法',
      label: currentAlgorithm,
    });
  }

  return mapped.sort((a, b) => {
    const compDiff = Number(b.compatible) - Number(a.compatible);
    if (compDiff !== 0) return compDiff;
    const recDiff = Number(Boolean(b.algo.recommended)) - Number(Boolean(a.algo.recommended));
    if (recDiff !== 0) return recDiff;
    return a.algo.name.localeCompare(b.algo.name);
  });
}

export function pickDefaultAlgorithm(items: CompatibleAlgorithmItem[], preferred?: string): string | undefined {
  if (preferred && items.some((i) => i.compatible && i.algo.name === preferred)) return preferred;
  const rec = items.find((i) => i.compatible && i.algo.recommended);
  if (rec) return rec.algo.name;
  const firstCompat = items.find((i) => i.compatible);
  return firstCompat?.algo.name ?? items[0]?.algo.name;
}

export interface IntValidation {
  valid: boolean;
  value?: number;
  error?: string;
}

export function validateRunsPerCase(raw: string | number | undefined): IntValidation {
  if (raw === undefined) {
    return { valid: true, value: 2 };
  }
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!text) {
    return { valid: false, error: '请输入每题重复次数（2–50 的整数）。' };
  }
  if (!/^\d+$/.test(text)) {
    return { valid: false, error: '每题重复次数必须是整数，不支持小数或非数字。' };
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 2 || n > 50) {
    return { valid: false, error: '每题重复次数须在 2 到 50 之间。' };
  }
  return { valid: true, value: n };
}

export function validateConcurrency(raw: string | number | undefined): IntValidation {
  if (raw === undefined) return { valid: true, value: undefined };
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!text) return { valid: true, value: undefined };
  if (!/^\d+$/.test(text)) {
    return { valid: false, error: '并发度须为 1 到 32 的整数。' };
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > 32) {
    return { valid: false, error: '并发度须在 1 到 32 之间。' };
  }
  return { valid: true, value: n };
}

export interface PrerequisiteChecks {
  sourceReadable: { ok: boolean; label: string; detail?: string };
  runnerReady: { ok: boolean; label: string; detail?: string };
  writebackPermission: { ok: boolean; label: string; detail?: string };
}

export function evaluatePrerequisites(
  session: ParsedSession,
  source: Source | undefined,
  health: SourceHealthResponse | null | undefined,
  healthError: string | null,
): PrerequisiteChecks {
  const sourceReadable = !source
    ? { ok: false, label: '未选择来源', detail: '请先在 Agent 节点选择来源。' }
    : healthError
      ? { ok: false, label: '来源不可读', detail: healthError }
      : !health ? { ok: false, label: '正在检查连接' }
      : health.ok === false
        ? { ok: false, label: '来源离线', detail: explainReason(health.reason, typeof health.error === 'string' ? health.error : '适配器未就绪') }
        : { ok: true, label: '来源可读', detail: source.name };

  const runtime = session.features.experiment_runtime;
  const hasStages = session.features.experiment_stages?.auto === true ||
    session.features.experiment_algorithms?.some(item => item.stages?.auto === true);
  const verificationSupported = session.features.verification?.version === 1;
  const runtimeAvailable = runtime?.available !== false && runtime?.ready !== false;
  const caps = health?.info?.capabilities as {eval?:{run?:boolean}} | undefined;
  const available = Boolean(runtime?.runner) || caps?.eval?.run !== false;
  const runnerOk = Boolean(sourceReadable.ok && verificationSupported && hasStages && runtimeAvailable && available);

  const runnerDetailParts = [
    runtime?.runner,
    isExternalSession(session) ? runtime?.student_model : runtime?.model_id,
    !available ? '当前来源未启用评测，请先配置运行器。' : undefined,
    !verificationSupported ? '服务端未启用 v1 验证' : undefined,
    verificationSupported && !hasStages ? '服务端未提供完整的自动验证流程' : undefined,
    !runtimeAvailable ? (runtime?.reason || '执行器不可用') : undefined,
  ].filter(Boolean);

  const runnerReady = {
    ok: runnerOk,
    label: runnerOk ? '执行器就绪' : '执行器未就绪',
    detail: runnerDetailParts.join(' · ') || (runnerOk ? '支持自动验证流程' : '请先确认来源可读。'),
  };

  const canRun = canRunExperiment(session);
  const canDeploy = canWritebackSkill(session);
  const writebackPermission = canDeploy
    ? { ok: true, label: '允许验证与写回确认', detail: '包含 experiment:run 与 skills:deploy_approved' }
    : canRun
      ? { ok: false, label: '仅可运行验证（无写回权限）', detail: '缺少 skills:deploy_approved，验证通过后不可自动写回' }
      : { ok: false, label: '无执行写回权限', detail: '缺少 experiment:run，仅可查看或观测' };

  return { sourceReadable, runnerReady, writebackPermission };
}

export interface SplitValidation {
  diagnosticCount: number;
  holdoutCount: number;
  balanced: boolean;
  nonEmpty: boolean;
  canRunMode: boolean;
  errorCode?: 'missing_checks' | 'comparison_only';
  message?: string;
}

export function validateBenchmarkSplit(
  benchmark: Benchmark | undefined,
  detail: BenchmarkDetail | null | undefined,
  mode: VerificationMode,
): SplitValidation {
  const diagnosticCount = detail?.split?.diagnostic.length ?? benchmark?.diagnostic ?? 0;
  const holdoutCount = detail?.split?.holdout.length ?? benchmark?.holdout ?? 0;
  const nonEmpty = diagnosticCount > 0 && holdoutCount > 0;
  const balanced = Math.abs(diagnosticCount - holdoutCount) <= 1;

  if (!benchmark) {
    return {
      diagnosticCount: 0,
      holdoutCount: 0,
      balanced: false,
      nonEmpty: false,
      canRunMode: false,
      message: '请先选择题库。',
    };
  }
  if (!nonEmpty) {
    const isSingleDraft = Boolean(benchmark.draft_only || (diagnosticCount === 1 && holdoutCount === 0));
    return {
      diagnosticCount,
      holdoutCount,
      balanced,
      nonEmpty,
      canRunMode: false,
      errorCode: 'missing_checks',
      message: isSingleDraft
        ? inspectBenchmarkComposition(benchmark, detail).draftReason
        : explainReason('missing_checks'),
    };
  }
  const allowUneven = detail ? detail.allow_uneven_split : benchmark.allow_uneven_split;
  if (mode !== 'comparison' && !balanced && !allowUneven) {
    return {
      diagnosticCount,
      holdoutCount,
      balanced,
      nonEmpty,
      canRunMode: false,
      errorCode: 'comparison_only',
      message: `训练集 ${diagnosticCount} 题与测试集 ${holdoutCount} 题数量差超过 1，请改用「固定版本复验」或均衡题库。`,
    };
  }
  return {
    diagnosticCount,
    holdoutCount,
    balanced,
    nonEmpty,
    canRunMode: true,
  };
}

export function computePlannedBudget(
  diagnosticCount: number,
  holdoutCount: number,
  runsPerCase: number,
  mode: VerificationMode,
) {
  const initialTrials = 2 * (diagnosticCount + holdoutCount) * runsPerCase;
  const retryTrials = mode === 'comparison' ? 0 : diagnosticCount * runsPerCase;
  return {
    initialTrials,
    retryTrials,
    maxTrials: initialTrials + retryTrials,
  };
}

export function buildConfigSignature(params: {
  draft: Draft;
  mode: VerificationMode;
  runs: string;
  concurrency: string;
  algorithm?: string;
  studentModel?: string;
  candidateText: string;
}): string {
  return JSON.stringify([
    params.draft.source?.source_id ?? '',
    params.draft.target?.source_id ?? '',
    params.draft.target?.target_id ?? '',
    params.draft.target?.scope ?? '',
    params.draft.target?.binding_id ?? '',
    params.draft.target?.version ?? '',
    params.draft.trainRuns, params.draft.algorithmForm,
    params.draft.benchmark?.benchmark_id ?? '',
    params.runs.trim(),
    params.concurrency.trim(),
    params.mode,
    params.mode === 'comparison' ? '' : (params.algorithm ?? ''),
    params.mode === 'comparison' ? params.candidateText : '',
    params.mode === 'evolve' ? params.studentModel : undefined,
    params.draft.evidence ?? [],
  ]);
}

export interface StablePassMetric {
  value: number | null;
  label: string;
  completeCases: number;
  plannedCases: number;
  allPerfectCases: number | null;
}

export interface ExtremePassMetric {
  value: number | null;
  label: string;
  passedCases: number | null;
  completeCases: number;
  plannedCases: number;
}

export interface ImprovementMetric {
  pp: number | null;
  label: string;
  meanDelta: number | null;
  meanLabel: string;
  baselineAllPerfect: number | null;
  candidateAllPerfect: number | null;
  pairedCases: number;
  attempt: number | null;
}

export interface TrajectoryPoint {
  attempt: number;
  label: string;
  actualPp: number | null;
  bestPp: number | null;
  meanDelta: number | null;
  pairedCases: number;
}

export interface BudgetSummary {
  completed: number;
  maxTrials: number | null;
  retryTrials: number;
  initialTrials: number | null;
  finishedWithoutRetry: boolean;
  label: string;
  detail: string;
}

export interface DashboardMetrics {
  stablePassRate: StablePassMetric;
  extremePassRate: ExtremePassMetric;
  candidateImprovement: ImprovementMetric;
  trajectory: TrajectoryPoint[];
  cumulativeBestPp: number | null;
  cumulativeBestLabel: string;
  generatedVersions: number;
  budget: BudgetSummary;
  holdoutImprovement: ImprovementMetric | null;
  trialAccounting: {
    recorded: number;
    scored: number;
    invalid: number;
    interrupted: number;
    unconfirmed: number;
    completedCases: number;
    plannedCases: number;
  };
}

export function formatPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '未知';
  return `${(rate * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

export function formatPp(pp: number | null | undefined): string {
  if (pp === null || pp === undefined || !Number.isFinite(pp)) return '未知';
  const rounded = Math.abs(pp) < 1e-9 ? 0 : pp;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1).replace(/\.0$/, '')} pp`;
}

export function formatScoreDelta(delta: number | null | undefined): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return '—';
  const rounded = Math.abs(delta) < 1e-9 ? 0 : delta;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(2)} 分`;
}

function getCaseVersion(row: { versions: CaseVersionView[] }, attempt: number): CaseVersionView | undefined {
  return row.versions.find((v) => v.attempt === attempt);
}

function computeSplitRateFromCases(
  split: SplitStatistics | null | undefined,
  attempt: number,
): {
  completeCases: number;
  allPerfectCases: number | null;
  allPerfectRate: number | null;
  extremePassedCases: number | null;
  extremePassRate: number | null;
  hasCasesPayload: boolean;
} {
  if (!split?.cases) {
    return {
      completeCases: 0,
      allPerfectCases: null,
      allPerfectRate: null,
      extremePassedCases: null,
      extremePassRate: null,
      hasCasesPayload: false,
    };
  }
  const complete = split.cases
    .map((c) => getCaseVersion(c, attempt))
    .filter((v): v is CaseVersionView => Boolean(v && v.source === 'case' && v.statistics !== null));

  const completeCases = complete.length;
  if (completeCases === 0) {
    return {
      completeCases: 0,
      allPerfectCases: null,
      allPerfectRate: null,
      extremePassedCases: null,
      extremePassRate: null,
      hasCasesPayload: true,
    };
  }

  const allKnown = complete.every((v) => v.statistics!.full_rate !== null && v.statistics!.perfect !== null);
  if (!allKnown) {
    return {
      completeCases,
      allPerfectCases: null,
      allPerfectRate: null,
      extremePassedCases: null,
      extremePassRate: null,
      hasCasesPayload: true,
    };
  }

  const allPerfectCases = complete.filter((v) => v.statistics!.full_rate === 1).length;
  const extremePassedCases = complete.filter((v) => (v.statistics!.perfect ?? 0) > 0).length;
  return {
    completeCases,
    allPerfectCases,
    allPerfectRate: allPerfectCases / completeCases,
    extremePassedCases,
    extremePassRate: extremePassedCases / completeCases,
    hasCasesPayload: true,
  };
}

function improvementFromComparison(
  comp: SplitStatistics['comparisons'][number] | undefined,
): ImprovementMetric {
  if (!comp || comp.paired_cases === 0) {
    return {
      pp: null,
      label: '暂无配对结果',
      meanDelta: null,
      meanLabel: '—',
      baselineAllPerfect: null,
      candidateAllPerfect: null,
      pairedCases: 0,
      attempt: comp?.attempt ?? null,
    };
  }
  const baseRate = comp.baseline?.all_perfect_rate ?? null;
  const candRate = comp.candidate?.all_perfect_rate ?? null;
  const rawPp = baseRate !== null && candRate !== null ? (candRate - baseRate) * 100 : null;
  const pp = rawPp !== null && Math.abs(rawPp) <= 1e-9 ? 0 : rawPp;
  return {
    pp,
    label: pp === null ? '未知' : formatPp(pp),
    meanDelta: comp.mean_delta,
    meanLabel: comp.mean_delta === null ? '—' : formatScoreDelta(comp.mean_delta),
    baselineAllPerfect: comp.baseline?.all_perfect_cases ?? null,
    candidateAllPerfect: comp.candidate?.all_perfect_cases ?? null,
    pairedCases: comp.paired_cases,
    attempt: comp.attempt,
  };
}

export function computeDashboardMetrics(
  report: VerificationReport,
  planned: Pick<Benchmark, 'diagnostic' | 'holdout'> = {},
): DashboardMetrics {
  const diag = report.statistics?.diagnostic;
  const holdout = report.statistics?.holdout;

  const versions = diag?.versions ?? [];
  const targetVersion =
    versions
      .filter((v) => v.attempt > 0 && (v.complete_cases > 0 || v.scored_trials > 0))
      .at(-1) ??
    versions.at(-1);
  const focusAttempt = targetVersion?.attempt ?? 0;
  const plannedCases = diag?.planned_cases ?? planned.diagnostic ?? 0;
  const fromCases = computeSplitRateFromCases(diag, focusAttempt);

  let stableRate: number | null = null;
  let allPerfectCases: number | null = null;
  const completeCases = targetVersion?.complete_cases ?? fromCases.completeCases;

  if (targetVersion?.summary) {
    stableRate = targetVersion.summary.all_perfect_rate;
    allPerfectCases = targetVersion.summary.all_perfect_cases;
  } else if (fromCases.hasCasesPayload && fromCases.completeCases > 0) {
    stableRate = fromCases.allPerfectRate;
    allPerfectCases = fromCases.allPerfectCases;
  }

  const stablePassRate: StablePassMetric = {
    value: stableRate,
    label: completeCases === 0 ? '—' : formatPct(stableRate),
    completeCases,
    plannedCases,
    allPerfectCases,
  };

  const extremePassRate: ExtremePassMetric = {
    value: fromCases.extremePassRate,
    label: !diag || completeCases === 0
      ? '—'
      : !fromCases.hasCasesPayload
      ? '仅摘要可见'
      : fromCases.completeCases === 0
        ? '—'
        : formatPct(fromCases.extremePassRate),
    passedCases: fromCases.extremePassedCases,
    completeCases: fromCases.completeCases,
    plannedCases,
  };

  // Diagnostic comparisons strictly drive candidate improvement & cumulative trajectory (holdout excluded).
  const diagComps = diag?.comparisons ?? [];
  const selectedComp =
    (report.selected_attempt != null
      ? diagComps.find((c) => c.attempt === report.selected_attempt)
      : undefined) ?? diagComps.at(-1);

  const candidateImprovement = improvementFromComparison(selectedComp);

  const trajectory: TrajectoryPoint[] = diagComps.some(comp => comp.paired_cases > 0) ? [
    {
      attempt: 0,
      label: '原版',
      actualPp: 0,
      bestPp: 0,
      meanDelta: 0,
      pairedCases: selectedComp?.paired_cases ?? plannedCases,
    },
  ] : [];
  let runningBestPp = 0;
  let hasUnknownCandidatePp = false;
  for (const comp of diagComps) {
    if (!comp.paired_cases) continue;
    const imp = improvementFromComparison(comp);
    if (imp.pp === null) {
      hasUnknownCandidatePp = true;
    } else {
      runningBestPp = Math.max(runningBestPp, imp.pp);
    }
    trajectory.push({
      attempt: comp.attempt,
      label: `V${comp.attempt}`,
      actualPp: imp.pp,
      bestPp: imp.pp === null && hasUnknownCandidatePp && runningBestPp === 0 ? null : runningBestPp,
      meanDelta: imp.meanDelta,
      pairedCases: comp.paired_cases,
    });
  }

  // 新门禁的训练曲线只画均分，不将满分率的百分点当作成绩。
  if (report.gate_policy === 'holdout_mean_gt_3pp_v1') {
    for (const point of trajectory) { point.actualPp = null; point.bestPp = null; }
  }
  const cumulativeBestPp = trajectory.at(-1)?.bestPp ?? null;
  const cumulativeBestLabel =
    !trajectory.length ? '—' : cumulativeBestPp === null ? '未知' : formatPp(cumulativeBestPp);

  // Unique generated candidate versions in this round (exclude retries, repeat trials, and other rounds).
  const attempts = report.attempts ?? [];
  let generatedVersions = 0;
  if (attempts.length > 0) {
    const uniqueHashes = new Set(
      attempts.map((a, idx) => a.candidate_hash || `attempt:${idx + 1}`),
    );
    generatedVersions = uniqueHashes.size;
  } else {
    const nonBaseline = versions.filter((v) => v.attempt > 0 && (v.complete_cases > 0 || v.scored_trials > 0));
    generatedVersions = nonBaseline.length > 0 ? nonBaseline.length : (report.candidate ? 1 : 0);
  }

  const maxTrials = typeof report.max_trials === 'number' ? report.max_trials : null;
  const retryTrials = typeof report.retry_trials === 'number' ? report.retry_trials : 0;
  const initialTrials = maxTrials !== null ? Math.max(0, maxTrials - retryTrials) : null;
  const completed = typeof report.completed === 'number' ? report.completed : 0;
  const finishedWithoutRetry = Boolean(
    (report.status === 'completed' || report.holdout?.candidate != null) &&
      maxTrials !== null &&
      completed < maxTrials &&
      retryTrials > 0 &&
      attempts.length <= 1,
  );

  const budgetLabel =
    maxTrials === null
      ? `已完成 ${completed} 次`
      : finishedWithoutRetry
        ? `已完成 · 实际 ${completed} 次`
        : `已完成 ${completed} 次 · 预算上限 ${maxTrials} 次`;

  const budgetDetail =
    maxTrials === null
      ? `每题每版 ${report.runs_per_case} 次`
      : finishedWithoutRetry
        ? `未使用 ${maxTrials - completed} 次纠错预留（上限 ${maxTrials} 次）`
        : retryTrials > 0
          ? `本轮计分 ${initialTrials} 次 + 纠错预留 ${retryTrials} 次`
          : `固定上限 ${maxTrials} 次`;

  const holdoutComp = report.gate_policy === 'holdout_mean_gt_3pp_v1'
    ? frozenComparison(holdout, report.selected_attempt, report.runs_per_case)
    : holdout?.comparisons.at(-1);
  const holdoutImprovement = holdoutComp ? improvementFromComparison(holdoutComp) : null;

  const counts = report.trial_counts;
  const completedCasesCount =
    versions.reduce((max, v) => Math.max(max, v.complete_cases), 0) +
    (holdout?.versions.reduce((max, v) => Math.max(max, v.complete_cases), 0) ?? 0);

  return {
    stablePassRate,
    extremePassRate,
    candidateImprovement,
    trajectory,
    cumulativeBestPp,
    cumulativeBestLabel,
    generatedVersions,
    budget: {
      completed,
      maxTrials,
      initialTrials,
      retryTrials,
      finishedWithoutRetry,
      label: budgetLabel,
      detail: budgetDetail,
    },
    holdoutImprovement,
    trialAccounting: {
      recorded: counts?.recorded ?? completed,
      scored: counts?.scored ?? completed,
      invalid: counts?.invalid ?? 0,
      interrupted: counts?.interrupted ?? 0,
      unconfirmed: counts?.unconfirmed ?? 0,
      completedCases: completedCasesCount,
      plannedCases: plannedCases + (holdout?.planned_cases ?? planned.holdout ?? 0),
    },
  };
}
