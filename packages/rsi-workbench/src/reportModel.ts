import type {
  CaseFindingTag,
  CaseVersionColumn,
  ExperimentDetail,
  ExperimentRoundSummary,
  RegressionItem,
  RepeatStatistics,
  RoundReport,
  SessionPermissions,
  SplitCaseRow,
  SplitReport,
  TargetReplicaView,
  TargetVersionRow,
} from './reportTypes';

export type VerdictKind =
  | 'running'
  | 'paused'
  | 'rolled_back'
  | 'applied'
  | 'ready_apply'
  | 'rejected'
  | 'inconclusive'
  | 'no_change'
  | 'diagnosis_only'
  | 'comparison'
  | 'observe'
  | 'failed'
  | 'cancelled'
  | 'untested';

export type VerdictTone = 'good' | 'warn' | 'bad' | 'info' | 'neutral';

export interface UnifiedRegression {
  split: 'diagnostic' | 'holdout';
  caseId: string;
  baselineScore: number | null;
  candidateScore: number | null;
  delta: number | null;
}

export interface ReportStatusView {
  verdictKind: VerdictKind;
  verdictLabel: string;
  verdictTone: VerdictTone;
  statusLabel: string;
  gate: string | null;
  isRunning: boolean;
  isPaused: boolean;
  isApplied: boolean;
  isRolledBack: boolean;
  isComparison: boolean;
  isObserve: boolean;
  isPushOnly: boolean;
  holdoutTested: boolean;
  holdoutAnswer: string;
  regressions: UnifiedRegression[];
  regressionsAnswer: string;
  skillState: 'unchanged' | 'applied' | 'rolled_back';
  skillStateAnswer: string;
  reasons: string[];
  proofIssued: boolean;
  proofValid: boolean;
  proofExpiresAt: string | null;
}

export interface NormalizedCaseRow {
  caseId: string;
  baseline: CaseVersionColumn | null;
  candidate: CaseVersionColumn | null;
  otherAttempts: CaseVersionColumn[];
  meanDelta: number | null;
  isRegressed: boolean;
  hasIncomplete: boolean;
  hasImprecise: boolean;
  hasConflict: boolean;
  findings: CaseFindingTag[];
}

const REASON_LABELS: Record<string, string> = {
  baseline_empty: '当前版本还没有可测基线分数',
  candidate_missing: '没有生成候选版本',
  holdout_not_run: '未运行独立测试集（Holdout）',
  holdout_missing: '缺少独立测试集评分',
  holdout_regressed: '独立测试集出现退步题目',
  holdout_regression: '独立测试集出现退步题目',
  holdout_not_improved: '独立测试集未达到门槛提升',
  diagnostic_regressed: '诊断集出现退步题目',
  below_threshold: '独立测试集提升未达到验收门槛',
  target_execution_unconfirmed: '目标执行未能确认（未产生有效评分）',
  proof_missing: '缺少有效的验证证明（Proof）',
  proof_expired: '验证证明已过期，需重新验证',
  proof_mismatch: '验证证明与当前候选版本哈希不一致',
  no_candidate_change: '候选版本与当前版本内容完全一致',
  no_change: '未改出新版本，已跳过独立测试',
  diagnosis_only: '本轮仅完成诊断，未生成或测试候选修改',
  observe_only: '仅观察模式：只收集证据，不修改目标',
  comparison_only: '只读对照模式：只做对比，不修改目标',
  push_only_source: '仅支持上传只读源（Push-only），无法自动写回目标',
  paused_by_user: '已由用户暂停',
  stopped_by_user: '已由用户中止',
};

export function explainReason(code: string): string {
  const normalized = code.trim();
  if (!normalized) return '';
  return REASON_LABELS[normalized] ?? normalized;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export function extractPermissions(session: Record<string, unknown> | undefined | null): SessionPermissions {
  const raw = session ?? {};
  const scopes = readStringArray(raw.scopes);
  const canRun = scopes.includes('experiment:run');
  const canReview = canRun;
  const canRead = canReview || scopes.includes('experiment:read');
  const canDeploy = canRun && scopes.includes('skills:deploy_approved');
  const canOverride = scopes.includes('skills:override');
  const canRollback = canRun && scopes.includes('skills:rollback');

  const diagnosticPolicy =
    typeof raw.diagnostic_policy === 'string' && raw.diagnostic_policy.trim()
      ? raw.diagnostic_policy.trim()
      : undefined;

  return {
    scopes,
    permissions: scopes,
    canRead,
    canReview,
    canRun,
    canDeploy,
    canOverride,
    canRollback,
    ...(diagnosticPolicy !== undefined ? { diagnosticPolicy } : {}),
  };
}

export function isPushOnlySource(detail: ExperimentDetail | null | undefined): boolean {
  const modes = detail?.connection_modes;
  if (!Array.isArray(modes) || modes.length === 0) return false;
  return modes.includes('push') && !modes.includes('pull');
}

export function findRoundSummary(
  detail: ExperimentDetail | null | undefined,
  round: number,
): ExperimentRoundSummary | undefined {
  if (!detail || !Array.isArray(detail.rounds)) return undefined;
  return detail.rounds.find((r) => r.round === round);
}

export function detectRolledBackFromVersions(
  roundSummary: ExperimentRoundSummary | undefined,
  targetVersions: TargetVersionRow[] | undefined,
  targetReplica: TargetReplicaView | undefined,
  expId?: string | null,
  expectedRestoreRef?: string | null,
): boolean {
  if (!roundSummary || (!roundSummary.deployed && !roundSummary.write_receipt)) {
    return false;
  }
  const deployedHash =
    roundSummary.candidate_hash ??
    roundSummary.candidate_binding?.digest ??
    roundSummary.write_receipt?.applied_version?.digest ??
    null;
  const restoreRef =
    expectedRestoreRef ??
    roundSummary.write_receipt?.restore_ref ??
    roundSummary.deployed?.restore_ref ??
    roundSummary.deployed?.backup_id ??
    null;

  if (Array.isArray(targetVersions) && targetVersions.length > 0) {
    const matching = targetVersions.filter((row) => {
      if (restoreRef && row.restore_ref === restoreRef) return true;
      if (expId && row.exp_id === expId && row.round === roundSummary.round) return true;
      return false;
    });
    if (matching.some((row) => row.status === 'rolled_back')) {
      return true;
    }
  }

  const appliedVersion = roundSummary.write_receipt?.applied_version;
  const replicaVersion = targetReplica?.current_version;
  if (
    appliedVersion &&
    replicaVersion?.digest &&
    roundSummary.base_binding?.digest &&
    deployedHash &&
    deployedHash !== roundSummary.base_binding.digest &&
    replicaVersion.digest === roundSummary.base_binding.digest &&
    typeof replicaVersion.generation === 'number' &&
    typeof appliedVersion.generation === 'number' &&
    replicaVersion.generation > appliedVersion.generation
  ) {
    return true;
  }

  return false;
}

export function isRoundRolledBack(
  detail: ExperimentDetail | null | undefined,
  report: RoundReport | null | undefined,
  summary: ExperimentRoundSummary | undefined,
  versions?: TargetVersionRow[],
): boolean {
  return Boolean(report?.rolled_back) || report?.result === 'rolled_back' || summary?.status === 'rolled_back' ||
    (summary != null && summary.round === detail?.current_round && detail?.status === 'rolled_back') ||
    detectRolledBackFromVersions(summary, versions, detail?.target_replica, detail?.exp_id);
}

export function checkProofValidity(
  report: RoundReport | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
  nowMs = Date.now(),
): { proofIssued: boolean; proofValid: boolean; proofExpiresAt: string | null } {
  const proofExpiresAt = roundSummary?.target_proof_ref?.proof?.expires_at ?? null;
  const hasSha = Boolean(roundSummary?.proof_sha256);
  const proofIssued = Boolean(report?.proof_issued ?? hasSha);
  if (!proofIssued) {
    return { proofIssued: false, proofValid: false, proofExpiresAt };
  }
  let notExpired = true;
  if (proofExpiresAt) {
    const parsed = Date.parse(proofExpiresAt);
    if (Number.isFinite(parsed) && parsed <= nowMs) {
      notExpired = false;
    }
  }
  const serverValid = report?.proof_valid !== false;
  return {
    proofIssued: true,
    proofValid: serverValid && notExpired,
    proofExpiresAt,
  };
}

// 门禁成绩只接受已冻结版本的完整配对；缺失时不能用末次或最高分替代。
export function frozenComparison(
  split: Pick<SplitReport, 'planned_cases' | 'comparisons'> | null | undefined,
  selected: number | null | undefined,
  repeats: number,
) {
  if (!split || !selected || selected < 1 || !(split.planned_cases > 0) || !(repeats > 0)) return;
  const rows = split.comparisons.filter(row => row.attempt === selected);
  const pair = rows[0];
  if (!pair || rows.length !== 1 || pair.paired_cases !== split.planned_cases || !Number.isFinite(pair.mean_delta) ||
      [pair.baseline, pair.candidate].some(side => !side || !Number.isFinite(side.mean) ||
        side.scored_trials !== split.planned_cases * repeats)) return;
  return pair;
}

export function selectedCandidate<T extends { attempt: number }>(
  versions: T[] | undefined,
  selectedAttempt: number | null | undefined,
): T | undefined {
  return selectedAttempt == null
    ? versions?.filter((v) => v.attempt > 0).at(-1)
    : versions?.find((v) => v.attempt === selectedAttempt);
}

function collectUnifiedRegressions(
  report: RoundReport | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
): UnifiedRegression[] {
  const map = new Map<string, UnifiedRegression>();
  const add = (item: RegressionItem) => {
    const key = `${item.split}:${item.case_id}`;
    if (map.has(key)) return;
    const delta =
      typeof item.delta === 'number'
        ? item.delta
        : typeof item.candidate_score === 'number' && typeof item.baseline_score === 'number'
          ? item.candidate_score - item.baseline_score
          : null;
    map.set(key, {
      split: item.split,
      caseId: item.case_id,
      baselineScore: item.baseline_score,
      candidateScore: item.candidate_score,
      delta,
    });
  };

  for (const item of report?.regressions ?? []) {
    add(item);
  }
  for (const item of roundSummary?.regressions ?? []) {
    add({ ...item, split: item.split ?? 'holdout' });
  }

  if (report?.statistics) {
    for (const split of ['holdout', 'diagnostic'] as const) {
      const splitData = report.statistics[split];
      for (const row of splitData?.cases ?? []) {
        const base = row.versions.find((v) => v.attempt === 0)?.statistics?.mean ?? null;
        const cand = selectedCandidate(row.versions, report.selected_attempt);
        if (cand && cand.attempt > 0 && cand.mean_delta != null && cand.mean_delta < -1e-9) {
          const key = `${split}:${row.case_id}`;
          if (!map.has(key)) {
            map.set(key, {
              split,
              caseId: row.case_id,
              baselineScore: base,
              candidateScore: cand.statistics?.mean ?? null,
              delta: cand.mean_delta,
            });
          }
        }
      }
    }
  }

  return Array.from(map.values());
}

export function deriveReportStatus(
  detail: ExperimentDetail | null | undefined,
  report: RoundReport | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
  targetVersions?: TargetVersionRow[],
  nowMs = Date.now(),
): ReportStatusView {
  const isPushOnly = isPushOnlySource(detail);
  const activeRunMatches =
    detail?.active_run &&
    report?.round != null &&
    detail.active_run.round === report.round
      ? detail.active_run
      : null;

  const rawStatus = (
    activeRunMatches?.status ??
    report?.status ??
    roundSummary?.status ??
    detail?.status ??
    'idle'
  ).toLowerCase();

  const isPaused = rawStatus === 'paused';
  const isRunning =
    rawStatus === 'running' ||
    rawStatus === 'queued' ||
    rawStatus === 'pausing' ||
    rawStatus === 'stopping';

  const isComparison =
    report?.mode === 'comparison' || detail?.verification_mode === 'comparison' || detail?.operation === 'comparison';
  const isObserve =
    report?.mode === 'observe' ||
    report?.diagnostic_policy === 'observe' ||
    detail?.verification_mode === 'observe';

  const isRolledBack = isRoundRolledBack(detail, report, roundSummary, targetVersions);

  const isApplied =
    !isRolledBack &&
    (Boolean(report?.applied) ||
      Boolean(roundSummary?.deployed) ||
      Boolean(roundSummary?.write_receipt));

  const gate = report?.gate ?? roundSummary?.gate_status ?? null;
  const result = report?.result ?? null;

  const holdoutTested = Boolean(
    report?.holdout?.candidate != null ||
      report?.holdout?.baseline != null ||
      report?.statistics?.holdout != null ||
      roundSummary?.holdout_candidate_score != null,
  );

  const rawReasons = [
    ...(report?.reasons ?? []),
    ...(roundSummary?.gate_reasons ?? []),
    ...(report?.blockers ?? []),
    ...(roundSummary?.blockers ?? []),
  ];
  const reasons = Array.from(new Set(rawReasons.map((r) => r.trim()).filter(Boolean)));

  const { proofIssued, proofValid, proofExpiresAt } = checkProofValidity(report, roundSummary, nowMs);
  const regressions = collectUnifiedRegressions(report, roundSummary);
  const holdoutRegressions = regressions.filter((r) => r.split === 'holdout');

  const trialCounts = report?.trial_counts;
  const executionUnconfirmed =
    reasons.includes('target_execution_unconfirmed') ||
    gate === 'inconclusive' ||
    result === 'inconclusive' ||
    (trialCounts != null &&
      trialCounts.recorded > 0 &&
      trialCounts.scored === 0 &&
      trialCounts.unconfirmed > 0);

  let verdictKind: VerdictKind;
  let verdictLabel: string;
  let verdictTone: VerdictTone;
  let statusLabel: string;

  if (isPaused) {
    verdictKind = 'paused';
    verdictLabel = '已暂停';
    verdictTone = 'warn';
    statusLabel = '运行暂停中';
  } else if (isRunning) {
    verdictKind = 'running';
    verdictLabel = rawStatus === 'pausing' ? '暂停中' : rawStatus === 'queued' ? '排队中' : '运行中';
    verdictTone = 'info';
    statusLabel = verdictLabel;
  } else if (isRolledBack) {
    verdictKind = 'rolled_back';
    verdictLabel = '已回滚';
    verdictTone = 'warn';
    statusLabel = '已回滚到前一版本';
  } else if (isApplied) {
    verdictKind = 'applied';
    verdictLabel = roundSummary?.deployed?.override ? '已强制应用' : '已应用到目标';
    verdictTone = 'good';
    statusLabel = '已写回并生成恢复点';
  } else if (rawStatus === 'cancelled' || result === 'cancelled') {
    verdictKind = 'cancelled';
    verdictLabel = '已取消';
    verdictTone = 'neutral';
    statusLabel = '已取消';
  } else if (rawStatus === 'failed' || result === 'failed') {
    verdictKind = 'failed';
    verdictLabel = '失败';
    verdictTone = 'bad';
    statusLabel = '执行失败';
  } else if (isComparison) {
    verdictKind = 'comparison';
    verdictLabel = '只读对照';
    verdictTone = 'info';
    statusLabel = '对照完成';
  } else if (isObserve) {
    verdictKind = 'observe';
    verdictLabel = '仅观察';
    verdictTone = 'info';
    statusLabel = '观察完成';
  } else if (executionUnconfirmed) {
    verdictKind = 'inconclusive';
    verdictLabel = '无法确认结果';
    verdictTone = 'warn';
    statusLabel = '证据不足（不可写回）';
  } else if (gate === 'no_change' || result === 'no_change') {
    verdictKind = 'no_change';
    verdictLabel = '未改出新版本';
    verdictTone = 'neutral';
    statusLabel = '跳过测试（无改动）';
  } else if (gate === 'diagnosis_only' || result === 'diagnosis_only') {
    verdictKind = 'diagnosis_only';
    verdictLabel = '仅完成诊断';
    verdictTone = 'info';
    statusLabel = '未进入测试集';
  } else if (gate === 'approved' && holdoutTested && proofIssued && proofValid) {
    verdictKind = 'ready_apply';
    verdictLabel = isPushOnly ? '验证通过（待导出交付包）' : '通过，待应用确认';
    verdictTone = 'good';
    statusLabel = '验收通过';
  } else if (gate === 'approved' && (!holdoutTested || !proofValid)) {
    verdictKind = 'inconclusive';
    verdictLabel = !proofValid && proofIssued ? '证明已过期' : '待独立验证确认';
    verdictTone = 'warn';
    statusLabel = '不可应用';
  } else if (gate === 'rejected' || result === 'rejected') {
    verdictKind = 'rejected';
    verdictLabel = '未通过验收';
    verdictTone = 'bad';
    statusLabel = '已拦截写回';
  } else {
    verdictKind = 'untested';
    verdictLabel = '未验证';
    verdictTone = 'neutral';
    statusLabel = '尚未完成测试';
  }

  let holdoutAnswer: string;
  if (verdictKind === 'running' || verdictKind === 'paused') {
    holdoutAnswer = '运行尚未结束，等待独立测试集结果';
  } else if (verdictKind === 'no_change') {
    holdoutAnswer = '未测试 · 候选与原版一致，已跳过独立测试';
  } else if (verdictKind === 'diagnosis_only') {
    holdoutAnswer = '未测试 · 本轮仅完成诊断，未测试独立测试集';
  } else if (verdictKind === 'inconclusive') {
    holdoutAnswer = !proofValid && proofIssued
      ? '证据失效 · 验证证明已过期，不可应用'
      : '无法确认 · 未获得足够有效的独立测试执行结果';
  } else if (verdictKind === 'comparison') {
    holdoutAnswer = holdoutTested ? '只读对照完成（不写回原目标）' : '仅对比了诊断集';
  } else if (verdictKind === 'observe') {
    holdoutAnswer = '仅观察模式 · 未修改目标，未进行写回验收';
  } else if (verdictKind === 'cancelled') {
    holdoutAnswer = holdoutTested ? '测试已提前取消' : '未测试 · 任务已取消';
  } else if (verdictKind === 'failed') {
    holdoutAnswer = holdoutTested ? '独立测试执行中断或失败' : '未测试 · 流程失败';
  } else if (!holdoutTested) {
    holdoutAnswer = '未测试 · 尚未运行独立测试集';
  } else if (report?.gate_policy === 'holdout_mean_gt_3pp_v1' && (gate === 'approved' || gate === 'rejected')) {
    holdoutAnswer = `${gate === 'approved' ? '通过' : '未通过'} · 独立测试均分须提高超过 3 个百分点 · 退步 ${holdoutRegressions.length} 题`;
  } else if (gate === 'approved') {
    holdoutAnswer =
      holdoutRegressions.length === 0
        ? '通过 · 独立测试集达标且无退步'
        : '通过（带说明）';
  } else if (gate === 'rejected') {
    holdoutAnswer =
      holdoutRegressions.length > 0
        ? `未通过 · 独立测试集有 ${holdoutRegressions.length} 题退步`
        : '未通过 · 独立测试集提升未达到门槛';
  } else {
    holdoutAnswer = '已测独立测试集，等待验收结论';
  }

  let regressionsAnswer: string;
  if (regressions.length > 0) {
    const names = regressions.slice(0, 3).map((r) => r.caseId).join('、');
    const suffix = regressions.length > 3 ? ` 等 ${regressions.length} 题` : `（共 ${regressions.length} 题）`;
    regressionsAnswer = `${names}${suffix}`;
  } else if (!holdoutTested && verdictKind !== 'comparison') {
    regressionsAnswer = '尚未完成独立测试集对照';
  } else {
    regressionsAnswer = '无退步题目';
  }

  const skillState: 'unchanged' | 'applied' | 'rolled_back' = isRolledBack
    ? 'rolled_back'
    : isApplied
      ? 'applied'
      : 'unchanged';

  const skillStateAnswer =
    skillState === 'rolled_back'
      ? '已回滚 · 目标已恢复到写回前版本'
      : skillState === 'applied'
        ? '已应用 · 新版本已写入目标并保留回滚点'
        : '未改变 · 外部目标仍保持原版';

  return {
    verdictKind,
    verdictLabel,
    verdictTone,
    statusLabel,
    gate,
    isRunning,
    isPaused,
    isApplied,
    isRolledBack,
    isComparison,
    isObserve,
    isPushOnly,
    holdoutTested,
    holdoutAnswer,
    regressions,
    regressionsAnswer,
    skillState,
    skillStateAnswer,
    reasons,
    proofIssued,
    proofValid,
    proofExpiresAt,
  };
}

export function buildCaseRows(
  report: RoundReport | null | undefined,
  split: 'diagnostic' | 'holdout',
): NormalizedCaseRow[] {
  const statsSplit = report?.statistics?.[split];
  const regressionSet = new Set(
    (report?.regressions ?? [])
      .filter((r) => r.split === split)
      .map((r) => r.case_id),
  );

  if (statsSplit?.cases && statsSplit.cases.length > 0) {
    return statsSplit.cases.map((row: SplitCaseRow) => {
      const baseline = row.versions.find((v) => v.attempt === 0) ?? null;
      const candidate = selectedCandidate(row.versions, report?.selected_attempt) ?? null;
      const otherAttempts = row.versions.filter((v) => v.attempt > 0 && v !== candidate);
      const compared = row.versions.filter((v) => v === baseline || v === candidate);
      const meanDelta =
        candidate?.mean_delta ??
        (baseline?.statistics?.mean != null && candidate?.statistics?.mean != null
          ? candidate.statistics.mean - baseline.statistics.mean
          : null);
      const isRegressed =
        regressionSet.has(row.case_id) ||
        (meanDelta != null && meanDelta < -1e-9);
      const hasIncomplete = !baseline || !candidate || compared.some((v) => v.source === 'missing' || v.source === 'ledger');
      const hasConflict = compared.some((v) => v.source === 'conflict');
      const hasImprecise = compared.some((v) => v.statistics != null && !hasKnownFullRate(v.statistics));
      const findings: CaseFindingTag[] = [];
      for (const v of compared) {
        for (const f of v.findings ?? []) {
          findings.push(f);
        }
      }

      return {
        caseId: row.case_id,
        baseline,
        candidate,
        otherAttempts,
        meanDelta,
        isRegressed,
        hasIncomplete,
        hasImprecise,
        hasConflict,
        findings,
      };
    });
  }

  const legacy = report?.[split];
  const baseCases = legacy?.baseline?.cases ?? [];
  const candCases = legacy?.candidate?.cases ?? [];
  if (baseCases.length === 0 && candCases.length === 0) {
    return [];
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const c of [...baseCases, ...candCases]) {
    if (!seen.has(c.case_id)) {
      seen.add(c.case_id);
      ids.push(c.case_id);
    }
  }

  const baseMap = new Map(baseCases.map((c) => [c.case_id, c]));
  const candMap = new Map(candCases.map((c) => [c.case_id, c]));

  return ids.map((caseId) => {
    const b = baseMap.get(caseId);
    const c = candMap.get(caseId);
    const toCol = (attempt: number, entry: typeof b): CaseVersionColumn | null => {
      if (!entry) return null;
      const runs = entry.runs && entry.runs.length > 0 ? entry.runs : [entry.score];
      return {
        attempt,
        scores: runs,
        failures: [],
        source: 'case',
        statistics: {
          count: runs.length,
          mean: entry.score,
          sample_variance: null,
          sample_stddev: null,
          full_rate: null,
          precise: false,
        },
      };
    };
    const baseline = toCol(0, b);
    const candidate = toCol(1, c);
    const meanDelta =
      b && c && typeof b.score === 'number' && typeof c.score === 'number'
        ? c.score - b.score
        : null;
    return {
      caseId,
      baseline,
      candidate,
      otherAttempts: [],
      meanDelta,
      isRegressed: regressionSet.has(caseId) || (meanDelta != null && meanDelta < -1e-9),
      hasIncomplete: !b || !c,
      hasImprecise: true,
      hasConflict: false,
      findings: [],
    };
  });
}

export function formatScore(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return Number(value).toFixed(3).replace(/\.?0+$/, '');
}

export function formatSignedDelta(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (Math.abs(value) < 1e-9) return '0';
  const sign = value > 0 ? '+' : '';
  return `${sign}${formatScore(value)}`;
}

// Rounded results below 100 still rule out full credit. A rounded 100 alone does not prove it.
export function hasKnownFullRate(stats: RepeatStatistics): boolean {
  return stats.precise !== false || (stats.perfect === 0 && stats.full_rate === 0);
}

export function formatRate(value: number | null | undefined, precise = true): string {
  if (!precise || value == null || !Number.isFinite(value)) return '未知';
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

export function formatPpDelta(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(1).replace(/\.0$/, '')} pp`;
}

export function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

export function formatDurationMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2).replace(/\.?0+$/, '')} s`;
}

export function versionLabel(attempt: number): string {
  return attempt === 0 ? '原版' : `候选 V${attempt}`;
}
