import { useMemo, useRef, useState } from 'react';
import type { Api, Benchmark } from './contract';
import { caseTitles } from './useBenchmarkDetail';
import { computeLineDiff } from './engine-diff';
import { formatScore, formatSignedDelta, frozenComparison } from './reportModel';
import {
  canRunExperiment,
  computeDashboardMetrics,
  explainReason,
  formatAlgorithmLabel,
  formatPct,
  formatPp,
  formatScoreDelta,
  type TrajectoryPoint,
} from './engine-metrics';
import type {
  AttemptView,
  BenchmarkDetail,
  CaseComparisonRow,
  ExperimentDetail,
  ParsedSession,
  RunEventItem,
  SplitName,
  StreamConnectionState,
  TrialRecordView,
  VerificationReport,
} from './engine-types';
import { describeRunEvent, TERMINAL_RUN_EVENTS } from './run-stream';
import { Engine as StageMotor } from './boardMotor';

export const STAGE_STEPS = [
  { key: 'diagnose_eval', title: '测量原版' },
  { key: 'diagnose', title: '诊断问题' },
  { key: 'propose', title: '生成与验证候选' },
  { key: 'holdout_eval', title: '检查测试集' },
] as const;

export function resolveActiveStageIndex(
  report: VerificationReport | null,
  events: readonly RunEventItem[],
): number {
  const lastStageEvent = [...events].reverse().find((e) => e.event === 'stage.started' && e.stage);
  const stageKey =
    lastStageEvent?.stage ??
    (report?.stage && report.stage !== 'auto' ? report.stage : undefined);
  if (stageKey) {
    const idx = STAGE_STEPS.findIndex((s) => s.key === stageKey);
    if (idx >= 0) return idx;
  }
  if (!report) return -1;
  if (report.holdout?.candidate || report.holdout?.baseline) return 3;
  if (report.candidate || report.diagnostic?.candidate || (report.attempts?.length ?? 0) > 0) return 2;
  if (report.findings?.length) return 1;
  if (report.status === 'running' || report.status === 'queued') return 0;
  return -1;
}

export function decisionSummary(report: VerificationReport): { label: string; tone: 'signal' | 'danger' | 'neutral' } {
  if (report.rolled_back) return { label: '已恢复原版', tone: 'neutral' };
  if (report.applied) return { label: '已应用到目标', tone: 'signal' };
  if (report.status === 'cancelled') return { label: '已结束验证 · 已保留完成记录', tone: 'neutral' };
  if (report.status === 'failed') {
    const stage = STAGE_STEPS.find((step) => step.key === report.stage);
    const reason = report.evaluation_failure
      ? explainReason(report.evaluation_failure.reason)
      : report.error === 'experiment_failed' && stage
        ? `“${stage.title}”阶段执行失败`
        : explainReason(report.error || 'experiment_failed');
    return { label: `验证未完成 · ${reason}`, tone: 'danger' };
  }
  if (report.status === 'paused') {
    return {
      label:
        report.pause_reason === 'evaluation_unconfirmed'
          ? '已暂停 · 等待核对未确认的评测记录'
          : '已暂停 · 可继续验证或结束任务',
      tone: 'signal',
    };
  }
  if (report.status === 'pausing') return { label: '正在收尾当前题目，即将暂停', tone: 'signal' };
  if (report.status === 'running' || report.status === 'queued') {
    return { label: '正在隔离环境中运行验证', tone: 'signal' };
  }
  if (report.result === 'diagnosis_only') return { label: '仅记录诊断 · 暂未修改 Skill', tone: 'neutral' };
  if (report.result === 'no_change') return { label: '原版已全部达标 · 未生成新候选', tone: 'neutral' };
  if (report.mode === 'comparison') {
    return {
      label: (report.regressions?.length ?? 0) > 0 ? '只读复验完成 · 存在退步题目' : '只读复验完成 · 未签发写回凭证',
      tone: (report.regressions?.length ?? 0) > 0 ? 'danger' : 'neutral',
    };
  }
  if (report.diagnostic_policy === 'observe' || report.mode === 'observe') {
    return {
      label: report.holdout?.candidate || report.statistics?.holdout?.comparisons.some(c => c.paired_cases > 0)
        ? '已完成测试集对照 · 只观测' : '只观测结束 · 尚无测试集对照',
      tone: 'neutral',
    };
  }
  if (report.gate_policy !== 'holdout_mean_gt_3pp_v1' && (report.regressions ?? []).some((r) => r.split === 'holdout')) {
    return { label: '保留原版 · 测试集存在退步', tone: 'danger' };
  }
  if (report.reasons?.includes('target_execution_unconfirmed')) {
    return { label: '保留原版 · 缺少执行器使用该 Skill 的证据', tone: 'neutral' };
  }
  if (report.gate === 'approved' && report.gate_policy === 'holdout_mean_gt_3pp_v1' && (!report.proof_issued || !report.proof_valid)) return {label:'验证凭证无效 · 禁止写回', tone:'danger'};
  if (report.gate === 'approved' && report.proof_valid !== false) {
    return { label: '验证通过 · 等待确认应用', tone: 'signal' };
  }
  if (report.gate === 'rejected') {
    return { label: '验证未通过 · 保留原版', tone: 'neutral' };
  }
  return { label: '本轮已完成', tone: 'neutral' };
}

export interface ControlActionOutcome {
  ok: boolean;
  experiment?: ExperimentDetail;
  report?: VerificationReport;
  error?: string;
}

export async function controlRoundAction(opts: {
  api: Api;
  expId: string;
  round: number;
  action: 'pause' | 'resume' | 'cancel';
  signal?: AbortSignal;
}): Promise<ControlActionOutcome> {
  const { api, expId, round, action, signal } = opts;
  const expPath = `/experiments/${encodeURIComponent(expId)}`;
  const roundPath = `${expPath}/rounds/${round}`;

  try {
    await api(`${roundPath}/${action}`, {}, signal);
  } catch (err) {
    const status =
      err && typeof err === 'object' && 'status' in err
        ? (err as { status?: number }).status
        : undefined;
    if (status !== undefined && status < 500 && status !== 408 && status !== 429) {
      const msg =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message ?? '操作失败')
          : '操作失败';
      return { ok: false, error: msg };
    }
    // Ambiguous/timeout: recover state from server before telling the user.
    const [expRes, reportRes] = await Promise.all([
      api<{ experiment?: ExperimentDetail }>(expPath, undefined, signal).catch(() => null),
      api<VerificationReport>(`${roundPath}/report`, undefined, signal).catch(() => null),
    ]);
    return {
      ok: false,
      ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
      ...(reportRes ? { report: reportRes } : {}),
      error: '控制请求未收到明确响应，已核对服务器最新状态。',
    };
  }

  const [expRes, reportRes] = await Promise.all([
    api<{ experiment?: ExperimentDetail }>(expPath, undefined, signal).catch(() => null),
    api<VerificationReport>(`${roundPath}/report`, undefined, signal).catch(() => null),
  ]);
  return {
    ok: true,
    ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
    ...(reportRes ? { report: reportRes } : {}),
  };
}

function roundEnded(status: string) {
  return status === 'failed' || status === 'cancelled' || status === 'completed';
}

function pendingComparison(status: string) {
  if (status === 'paused') return '已暂停';
  if (status === 'queued') return '排队中';
  if (status === 'running' || status === 'pausing') return '进行中';
  if (status === 'failed' || status === 'cancelled') return '未完成';
  return '无可比分数';
}

function EvolutionChart(props: { trajectory: TrajectoryPoint[]; ended: boolean }) {
  const { trajectory } = props;
  const candidates = trajectory.slice(1);
  const useMeanFallback = candidates.length > 0 && candidates.every(p => !p.actualPp) &&
    (candidates.every(p => p.actualPp == null) || candidates.some(p => p.meanDelta != null && p.meanDelta !== 0));

  if (!candidates.some(p => p.actualPp != null || p.meanDelta != null)) {
    return <div>
      <strong>训练集对照</strong>
      <p className="rsi-engine-sub">{props.ended
        ? '本轮没有可对比的训练集分数。'
        : '候选版本完成评测后，这里会显示它与原版的分差。'}</p>
    </div>;
  }
  const values = trajectory.flatMap((p) =>
    useMeanFallback
      ? [p.meanDelta ?? 0]
      : [p.actualPp ?? 0, p.bestPp ?? 0],
  );
  const rawMin = Math.min(0, ...values);
  const rawMax = Math.max(10, ...values);
  const span = Math.max(10, rawMax - rawMin);
  const minY = rawMin - span * 0.12;
  const maxY = rawMax + span * 0.14;

  const width = 420;
  const height = 168;
  const padL = 42;
  const padR = 18;
  const padT = 16;
  const padB = 28;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const xOf = (idx: number) =>
    trajectory.length <= 1 ? padL + innerW / 2 : padL + (idx / (trajectory.length - 1)) * innerW;
  const yOf = (val: number) => padT + ((maxY - val) / Math.max(1e-6, maxY - minY)) * innerH;
  const zeroY = yOf(0);

  const bestCoords = trajectory
    .map((p, idx) => {
      const yVal = useMeanFallback ? null : p.bestPp;
      return yVal === null ? null : `${xOf(idx).toFixed(1)},${yOf(yVal).toFixed(1)}`;
    })
    .filter((v): v is string => v !== null);

  const actualCoords = trajectory
    .map((p, idx) => {
      const yVal = useMeanFallback ? p.meanDelta : p.actualPp;
      return yVal === null ? null : `${xOf(idx).toFixed(1)},${yOf(yVal).toFixed(1)}`;
    })
    .filter((v): v is string => v !== null);

  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div className="rsi-engine-header">
        <span style={{ fontWeight: 600 }}>
          {useMeanFallback ? '训练集均分变化曲线' : '训练集提升曲线'}
        </span>
        {useMeanFallback ? <span className="rsi-engine-sub">相对原版 · 不含测试集</span> :
          <div className="rsi-engine-actions-group" style={{ fontSize: 11.5, color: 'var(--eng-sub)' }}>
            <span>实线 · 累计最佳 (pp)</span>
            <span>虚线 · 当版实测 (pp)</span>
          </div>}
      </div>

        <svg
          className="rsi-engine-chart"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={useMeanFallback ? '训练集均分变化曲线' : '训练集提升曲线'}
        >
          <line
            x1={padL}
            y1={zeroY}
            x2={width - padR}
            y2={zeroY}
            stroke="var(--eng-stroke)"
            strokeDasharray="3 3"
          />
          <text x={padL - 6} y={zeroY + 4} textAnchor="end" fontSize="10" fill="var(--eng-sub)">
            0
          </text>
          {actualCoords.length > 1 && (
            <polyline
              fill="none"
              stroke={useMeanFallback ? 'var(--eng-signal)' : 'var(--eng-graphite)'}
              strokeWidth={useMeanFallback ? 2 : 1.5}
              strokeDasharray={useMeanFallback ? undefined : '4 3'}
              points={actualCoords.join(' ')}
            />
          )}

          {!useMeanFallback && bestCoords.length > 1 && (
            <polyline
              fill="none"
              stroke="var(--eng-signal)"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={bestCoords.join(' ')}
            />
          )}

          {trajectory.map((p, idx) => {
            const x = xOf(idx);
            const val = useMeanFallback ? p.meanDelta : p.actualPp;
            const bestVal = useMeanFallback ? null : p.bestPp;
            return (
              <g key={p.attempt}>
                {val !== null && (
                  <circle
                    cx={x}
                    cy={yOf(val)}
                    r={idx === 0 ? 3.5 : 4}
                    fill="var(--eng-surface)"
                    stroke={useMeanFallback ? 'var(--eng-signal)' : 'var(--eng-graphite)'}
                    strokeWidth="2"
                  >
                    <title>{`${p.label}: ${useMeanFallback ? formatScoreDelta(p.meanDelta) : formatPp(p.actualPp)}`}</title>
                  </circle>
                )}
                {idx > 0 && val != null && (
                  <text x={x} y={yOf(val) - 10} fontSize="12" fill="var(--eng-ink)"
                    textAnchor={idx === trajectory.length - 1 ? 'end' : 'middle'}>
                    {useMeanFallback ? `${formatSignedDelta(val)} 分` : formatPp(val)}
                  </text>
                )}
                {bestVal !== null && (
                  <circle
                    cx={x}
                    cy={yOf(bestVal)}
                    r={idx === 0 ? 3.5 : 4.5}
                    fill="var(--eng-signal)"
                  >
                    <title>{`${p.label} 累计最佳: ${formatPp(bestVal)}`}</title>
                  </circle>
                )}
                <text
                  x={x}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="11"
                  fill="var(--eng-sub)"
                >
                  {p.label}
                </text>
              </g>
            );
          })}
        </svg>
    </div>
  );
}

const TRIAL_STATUS_LABEL: Record<string, string> = {
  scored: '已计分',
  invalid: '无效',
  interrupted: '中断',
  unconfirmed: '待核对',
};

function CaseListPanel(props: {
  planned: Pick<Benchmark, 'diagnostic' | 'holdout'>;
  titles: Map<string, string>;
  report: VerificationReport;
  split: SplitName;
  onChangeSplit: (split: SplitName) => void;
  observeOnly: boolean;
}) {
  const { report, split, onChangeSplit, observeOnly } = props;
  const [expandedCase, setExpandedCase] = useState<string | null>(null);

  const splitStats = split === 'diagnostic' ? report.statistics?.diagnostic : report.statistics?.holdout;
  const cases: CaseComparisonRow[] = splitStats?.cases ?? [];
  const nonScoredTrials: TrialRecordView[] = (report.trials ?? []).filter(
    (t) => t.split === split && t.status !== 'scored',
  );

  return (
    <div className="rsi-engine-card">
      <div className="rsi-engine-header">
        <div className="rsi-engine-tabs" role="tablist" aria-label="题集分组">
          <button
            type="button"
            role="tab"
            aria-selected={split === 'diagnostic'}
            className={`rsi-engine-btn sm ${split === 'diagnostic' ? 'active' : ''}`}
            onClick={() => onChangeSplit('diagnostic')}
          >
            训练集（{report.statistics?.diagnostic?.planned_cases ?? props.planned.diagnostic ?? '—'}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={split === 'holdout'}
            className={`rsi-engine-btn sm ${split === 'holdout' ? 'active' : ''}`}
            onClick={() => onChangeSplit('holdout')}
          >
            测试集（{report.statistics?.holdout?.planned_cases ?? props.planned.holdout ?? '—'}）
          </button>
        </div>
        <span className="rsi-engine-sub">
          {splitStats
            ? splitStats.versions
                .map((v) => `${v.attempt === 0 ? '原版' : `V${v.attempt}`} ${v.complete_cases}/${splitStats.planned_cases} 题`)
                .join(' · ')
            : '尚未开始'}
        </span>
      </div>

      {nonScoredTrials.length > 0 && (
        <div className="rsi-engine-card danger-box" role="status">
          <strong>存在 {nonScoredTrials.length} 次非正常试次（不按 0 分计入通过率）</strong>
          <div style={{ display: 'grid', gap: 3, fontSize: 12 }}>
            {nonScoredTrials.map((t, i) => (
              <span key={`${t.case_id}-${t.attempt}-${i}`}>
                {t.case_id} · {t.side === 'baseline' ? '原版' : `候选 V${t.attempt}`} ·{' '}
                {TRIAL_STATUS_LABEL[t.status] ?? t.status}
                {t.failure ? `（${explainReason(t.failure)}）` : ''}
              </span>
            ))}
          </div>
        </div>
      )}

      {!splitStats ? (
        <p className="rsi-engine-sub">
          {split === 'holdout'
            ? roundEnded(report.status) ? '本轮没有测试集统计。' : '测试集尚未开始，完成后可查看冻结版本对比。'
            : '暂无训练集统计。'}
        </p>
      ) : cases.length === 0 ? (
        <div className="rsi-engine-card tint">
          <p className="rsi-engine-sub">
            {observeOnly || report.statistics
              ? '当前权限或进度仅开放分组汇总摘要，暂不展示单题明细。'
              : '暂无已完成单题。'}
          </p>
          {splitStats.versions.map((v) => (
            <div key={v.attempt} style={{ fontSize: 12 }}>
              <strong>{v.attempt === 0 ? '原版' : `V${v.attempt}`}</strong>：已完成{' '}
              {v.complete_cases}/{splitStats.planned_cases} 题 · 已计分 {v.scored_trials} 次
              {v.summary ? ` · 每次均满分的题目占比 ${formatPct(v.summary.all_perfect_rate)}` : ''}
            </div>
          ))}
        </div>
      ) : (
        <div className="rsi-engine-case-list">
          {cases.map((row) => {
            const isOpen = expandedCase === row.case_id;
            const latestVer = row.versions.at(-1);
            const delta = latestVer?.mean_delta;
            const evidenceList =
              split === 'diagnostic'
                ? (report.candidate_evidence?.find((e) => e.case_id === row.case_id) ??
                   report.baseline_evidence?.find((e) => e.case_id === row.case_id))
                : undefined;

            return (
              <div key={row.case_id} className="rsi-engine-case">
                <button
                  type="button"
                  className="rsi-engine-case-btn"
                  aria-expanded={isOpen}
                  onClick={() => setExpandedCase(isOpen ? null : row.case_id)}
                >
                  <span className="rsi-engine-question" title={row.case_id}>
                    {props.titles.get(row.case_id) ?? row.case_id}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    {latestVer && latestVer.attempt > 0 && (
                      <span
                        className={`rsi-engine-badge ${
                          delta != null && delta > 0
                            ? 'signal'
                            : delta != null && delta < 0
                              ? 'danger'
                              : ''
                        }`}
                      >
                        {delta == null ? pendingComparison(report.status) : delta === 0 ? '持平' : formatScoreDelta(delta)}
                      </span>
                    )}
                    <span className="rsi-engine-sub">{isOpen ? '收起' : '展开'}</span>
                  </span>
                </button>

                {isOpen && (
                  <div className="rsi-engine-case-body">
                    <table className="rsi-engine-table">
                      <thead>
                        <tr>
                          <th>版本</th>
                          <th>逐次得分</th>
                          <th>均分</th>
                          <th>满分/次数</th>
                          <th>标准差</th>
                        </tr>
                      </thead>
                      <tbody>
                        {row.versions.map((v) => (
                          <tr key={v.attempt}>
                            <td>{v.attempt === 0 ? '原版' : `V${v.attempt}`}</td>
                            <td className="rsi-engine-mono">
                              {v.scores.length > 0 ? v.scores.join(' / ') : '—'}
                            </td>
                            <td>
                              {v.statistics ? v.statistics.mean.toFixed(2) : '不完整'}
                            </td>
                            <td>
                              {v.statistics
                                ? v.statistics.perfect === null
                                  ? `未知 / ${v.statistics.count}`
                                  : `${v.statistics.perfect} / ${v.statistics.count}`
                                : `${v.scores.length} / ${report.runs_per_case}`}
                            </td>
                            <td>
                              {v.statistics?.sample_stddev != null
                                ? v.statistics.sample_stddev.toFixed(2)
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>

                    {row.versions.map((v) =>
                      v.failures.length > 0 ? (
                        <div key={`fail-${v.attempt}`} className="rsi-engine-alert">
                          {v.attempt === 0 ? '原版' : `V${v.attempt}`} 异常：
                          {v.failures.map((f) => explainReason(f)).join('、')}
                        </div>
                      ) : null,
                    )}

                    {row.versions.some((v) => v.statistics && v.statistics.perfect == null) && (
                      <p className="rsi-engine-sub">
                        部分试次缺少未舍入原始分数，无法确认精确满分标记的通过率记为「未知」。
                      </p>
                    )}

                    {row.versions
                      .flatMap((v) =>
                        (v.findings ?? []).map((f, idx) => ({
                          key: `${v.attempt}-${idx}`,
                          attempt: v.attempt,
                          ...f,
                        })),
                      )
                      .map((f) => (
                        <div key={f.key} className="rsi-engine-card tint" style={{ padding: 8 }}>
                          <strong>V{f.attempt} 归因：{f.label}</strong>
                          <span className="rsi-engine-sub">类型：{f.kind}</span>
                        </div>
                      ))}

                    {evidenceList && evidenceList.trials.length > 0 && (
                      <div style={{ display: 'grid', gap: 4 }}>
                        <strong>可用评测证据</strong>
                        {evidenceList.trials.map((tr, i) => (
                          <div key={i} className="rsi-engine-sub">
                            第 {i + 1} 次（{tr.score} 分）：
                            {(tr.checks ?? [])
                              .map(
                                (c) =>
                                  `${c.id} ${c.possible != null ? `${c.earned}/${c.possible}` : c.status ?? ''}`,
                              )
                              .join(' · ') || '无分项检查明细'}
                            {tr.issues?.length ? ` · 注意：${tr.issues.join('、')}` : ''}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface EngineDashboardProps {
  benchmark?: Benchmark;
  benchmarkDetail?: BenchmarkDetail | null;
  api: Api;
  session: ParsedSession;
  experiment: ExperimentDetail;
  report: VerificationReport | null;
  readFailed?: boolean;
  events: RunEventItem[];
  connectionState: StreamConnectionState;
  connectionNote?: string;
  observeOnly: boolean;
  onSync: (payload: { experiment?: ExperimentDetail; report?: VerificationReport }) => void;
  onRefresh: () => void;
}

export default function EngineDashboard(props: EngineDashboardProps) {
  const {
    api,
    session,
    experiment,
    report,
    events,
    connectionState,
    connectionNote,
    observeOnly,
    onSync,
    onRefresh,
  } = props;

  const [splitTab, setSplitTab] = useState<SplitName>('diagnostic');
  const [showDiff, setShowDiff] = useState(false);
  const cancelDialog = useRef<HTMLDialogElement>(null);
  const [controlPending, setControlPending] = useState<'pause' | 'resume' | 'cancel' | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [syncPending, setSyncPending] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const canRun = canRunExperiment(session);
  const status = report?.status ?? experiment.active_run?.status ?? experiment.latest_run?.status ?? experiment.status;
  const activeStageIndex = resolveActiveStageIndex(report, events);
  const split = experiment.split ?? props.benchmarkDetail?.split;
  const planned = useMemo(() => ({
    diagnostic: split?.diagnostic.length ?? props.benchmark?.diagnostic,
    holdout: split?.holdout.length ?? props.benchmark?.holdout,
  }), [split, props.benchmark]);
  const titles = useMemo(() => caseTitles(observeOnly || !canRun ? null : props.benchmarkDetail),
    [observeOnly, canRun, props.benchmarkDetail]);
  const metrics = useMemo(() => (report ? computeDashboardMetrics(report, planned) : null), [report, planned]);
  const decision = useMemo(() => (report ? decisionSummary(report) : null), [report]);

  // A run can finish before its final report is readable. Older runs share this timeline.
  const lastEvent = report?.run_id ? events.findLast(item => item.run_id === report.run_id) : undefined;
  const latest = experiment.latest_run;
  const runEnded = (!!lastEvent && TERMINAL_RUN_EVENTS.has(lastEvent.event)) ||
    (!!report?.run_id && latest?.run_id === report.run_id && latest.round === report.round && roundEnded(latest.status));
  const awaitingFinal = runEnded && (status === 'running' || status === 'queued' || status === 'pausing' || status === 'paused');
  // Paused runs have no live stream to retry the final read after a cancellation.
  const pausedSync = awaitingFinal && status === 'paused';
  const syncFailed = connectionState === 'error' || pausedSync;
  const syncNote = roundEnded(status) ? undefined : syncError ?? connectionNote ??
    (pausedSync ? '最终报告尚未同步，请点击重新同步。' : undefined);
  const isRunning = !awaitingFinal && (status === 'running' || status === 'queued');
  const isPausing = !awaitingFinal && (status === 'pausing' || controlPending === 'pause');
  const isPaused = !awaitingFinal && status === 'paused' && controlPending !== 'resume';
  const evaluationUnconfirmed = report?.pause_reason === 'evaluation_unconfirmed' || !!report?.trial_progress?.unconfirmed;

  const latestAttempt: AttemptView | undefined = report?.attempts?.at(-1);
  const latestCandidateText = report?.candidate ?? latestAttempt?.candidate;
  const diffResult = useMemo(() => {
    if (!showDiff || !report?.before || !latestCandidateText) return null;
    return computeLineDiff(report.before, latestCandidateText);
  }, [showDiff, report?.before, latestCandidateText]);

  const currentCandidateLabel = (() => {
    if (report?.gate_policy === 'holdout_mean_gt_3pp_v1' && report.selected_attempt) return `冻结候选 V${report.selected_attempt}`;
    const attempt = report?.attempt ?? experiment.active_run?.attempt;
    if (attempt && attempt > 0) return `候选 V${attempt}`;
    if ((report?.attempts?.length ?? 0) > 0) return `候选 V${report!.attempts!.length}`;
    return '原版';
  })();

  const connLabel: Record<StreamConnectionState, string> = {
    idle: '等待同步',
    connecting: '连接事件流…',
    live: '实时事件流',
    reconnecting: '断线重连中…',
    polling: '定时同步中',
    closed: '运行已结束',
    error: '连接异常',
  };

  const canControl = canRun && report?.exp_id === experiment.exp_id && report.round === experiment.current_round;
  async function handleControl(action: 'pause' | 'resume' | 'cancel') {
    if (controlPending || !canControl || !report) return;
    setControlPending(action);
    setControlError(null);
    if (action === 'cancel') cancelDialog.current?.close();

    const outcome = await controlRoundAction({
      api,
      expId: experiment.exp_id,
      round: report.round,
      action,
    });

    if (outcome.experiment || outcome.report) {
      onSync({
        ...(outcome.experiment ? { experiment: outcome.experiment } : {}),
        ...(outcome.report ? { report: outcome.report } : {}),
      });
    }
    if (!outcome.ok) {
      setControlError(outcome.error ?? '操作未能完成');
    } else {
      onRefresh();
    }
    setControlPending(null);
  }

  async function handleManualSync() {
    if (syncPending || !report || observeOnly) return;
    setSyncPending(true);
    setControlError(null);
    setSyncError(null);
    try {
      const expPath = `/experiments/${encodeURIComponent(experiment.exp_id)}`;
      const [expRes, reportRes] = await Promise.all([
        api<{ experiment?: ExperimentDetail }>(expPath),
        api<VerificationReport>(`${expPath}/rounds/${report.round}/report`),
      ]);
      onSync({
        ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
        ...(reportRes ? { report: reportRes } : {}),
      });
      onRefresh();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : '重新同步失败，请稍后重试。');
    } finally {
      setSyncPending(false);
    }
  }

  if (!report || !metrics || !decision) {
    if (props.readFailed) return null;
    return (
      <div className="rsi-engine-card" role="status">
        <p>正在读取第 {experiment.current_round} 轮实时验证状态…</p>
      </div>
    );
  }

  const algoLabel =
    report.mode !== 'comparison' && (report.algorithm || experiment.algorithm)
      ? formatAlgorithmLabel(
          report.algorithm ?? experiment.algorithm ?? '',
          report.algorithm_version ?? experiment.algorithm_version,
        )
      : null;
  const meanGate = report.gate_policy === 'holdout_mean_gt_3pp_v1';
  const frozen = meanGate ? frozenComparison(report.statistics?.holdout, report.selected_attempt, report.runs_per_case) : undefined;
  const gateLabel = report.status !== 'completed' ? (roundEnded(report.status) ? '未完成' : '待判定')
    : report.gate === 'rejected' ? '未通过'
    : !frozen || report.gate !== 'approved' ? '无法判定'
    : report.proof_valid && report.proof_issued ? '通过' : '凭证无效';
  const comparison = report.statistics?.diagnostic?.comparisons.find(c => c.attempt === metrics.candidateImprovement.attempt);
  // Partial credit can change even when neither version obtains full marks.
  const showScores = comparison?.mean_delta != null && comparison.paired_cases > 0 &&
    (metrics.candidateImprovement.pp == null || (metrics.candidateImprovement.pp === 0 && comparison.mean_delta !== 0)) &&
    comparison.baseline?.mean != null && comparison.candidate?.mean != null;

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {/* Row 1: Stage, active candidate, completed cases, recorded trials, and pause/resume controls */}
      <div className="rsi-engine-card">
        <div className="rsi-engine-header">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <span className={`rsi-engine-badge ${decision.tone === 'danger' ? 'danger' : decision.tone === 'signal' ? 'signal' : ''}`}>
              {(isRunning || isPausing) && <span className={`rsi-engine-pulse ${isRunning ? 'live' : ''}`} />}
              {awaitingFinal ? '运行已结束 · 等待同步最终报告' : decision.label}
            </span>
            <span className="rsi-engine-chip">{currentCandidateLabel}</span>
            <span className="rsi-engine-chip">
              已完成 {metrics.trialAccounting.completedCases} / {metrics.trialAccounting.plannedCases || '—'} 题
            </span>
            <span className="rsi-engine-chip">
              {metrics.trialAccounting.recorded !== report.completed && `已记录 ${metrics.trialAccounting.recorded} 次 · `}{metrics.budget.label}
            </span>
          </div>

          <div className="rsi-engine-actions-group">
            {(isRunning || isPausing) && connectionState !== 'live' && <span className="rsi-engine-sub" title={connectionNote}>
              {connLabel[connectionState]}
            </span>}

            {canControl && (isRunning || isPausing) && (
              <button
                type="button"
                className="rsi-engine-btn sm"
                disabled={isPausing || status === 'queued'}
                onClick={() => void handleControl('pause')}
              >
                {isPausing ? '正在暂停…' : '暂停'}
              </button>
            )}

            {canControl && isPaused && (
              <>
                {!evaluationUnconfirmed && (
                  <button
                    type="button"
                    className="rsi-engine-btn sm signal"
                    disabled={controlPending !== null}
                    onClick={() => void handleControl('resume')}
                  >
                    继续验证
                  </button>
                )}
                <button
                  type="button"
                  className="rsi-engine-btn sm danger"
                  disabled={controlPending !== null}
                  onClick={() => cancelDialog.current?.showModal()}
                >
                  结束任务
                </button>
              </>
            )}
          </div>
        </div>

        {(isRunning || isPausing || isPaused) && activeStageIndex >= 0 && (
          <StageMotor stage={activeStageIndex} moving={isRunning && !isPausing} />
        )}
        <div className="rsi-engine-stages" aria-label="执行阶段">
          {STAGE_STEPS.map((stage, idx) => {
            const isActive =
              (isRunning || isPausing || isPaused) && activeStageIndex === idx;
            const isDone =
              activeStageIndex > idx ||
              status === 'completed' ||
              (report.mode === 'comparison' && (idx === 1 || idx === 2));
            return (
              <div
                key={stage.key}
                className={`rsi-engine-stage ${isActive ? 'active' : isDone ? 'done' : ''}`}
              >
                <span>{stage.title}</span>
                <div className="rsi-engine-stage-bar" />
              </div>
            );
          })}
        </div>

        {canControl && isPaused && (
          <dialog ref={cancelDialog} className="rsi-engine-end" aria-label="确认结束任务">
            <strong>结束第 {report.round} 轮验证？</strong>
            <p>已完成的得分与退步记录会保留。结束后无法继续本轮。</p>
            <div className="rsi-engine-actions-group">
              <button type="button" className="rsi-engine-btn sm" onClick={() => cancelDialog.current?.close()}>
                取消
              </button>
              <button
                type="button"
                className="rsi-engine-btn sm danger"
                disabled={controlPending === 'cancel'}
                onClick={() => void handleControl('cancel')}
              >
                {controlPending === 'cancel' ? '正在结束…' : '确认结束'}
              </button>
            </div>
          </dialog>
        )}

        {isPaused && evaluationUnconfirmed && (
          <div className="rsi-engine-alert" role="alert">
            已提交的评测没有返回确定结果。为避免重复计费，请核对执行记录后结束本轮任务。
          </div>
        )}

        {controlError && <div className="rsi-engine-alert" role="alert">{controlError}</div>}
        {syncNote && (
          <div
            className={syncFailed ? 'rsi-engine-alert' : 'rsi-engine-sub'}
            role={syncFailed ? 'alert' : 'status'}
          >
            <span>{syncNote}</span>
            {syncFailed && !observeOnly && (
              <>
                {' '}
                <button
                  type="button"
                  className="rsi-engine-btn sm"
                  disabled={syncPending}
                  onClick={() => void handleManualSync()}
                >
                  {syncPending ? '同步中…' : '重新同步'}
                </button>
              </>
            )}
          </div>
        )}

        <div className="rsi-engine-sub" title={[report.algorithm_version, report.benchmark_id ?? experiment.benchmark_id, report.run_id].filter(Boolean).join(' · ')}>
          {[
            report.mode === 'comparison' ? '固定版本复验' : algoLabel ? `优化器 ${algoLabel}` : null,
            experiment.optimizer_model_id && experiment.runtime?.model_id
              ? `答题 ${experiment.runtime.model_id} · 诊断与改写 ${experiment.optimizer_model_id}`
              : null,
            `每题 ${report.runs_per_case} 次`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="rsi-engine-kpis" aria-label="关键指标">
        {meanGate ? <>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">独立测试集 · 原版均分</span>
            <span className="rsi-engine-kpi-value">{formatScore(frozen?.baseline?.mean)}</span>
            <span className="rsi-engine-kpi-note">{frozen ? `完整配对 ${frozen.paired_cases} 题` : '等待完整配对'}</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">独立测试集 · 冻结候选均分</span>
            <span className="rsi-engine-kpi-value">{formatScore(frozen?.candidate?.mean)}</span>
            <span className="rsi-engine-kpi-note">{report.selected_attempt ? `V${report.selected_attempt} · 每题 ${report.runs_per_case} 次` : '尚未冻结候选'}</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">本轮独立测试均分变化</span>
            <span className="rsi-engine-kpi-value">{frozen ? `${formatSignedDelta(frozen.mean_delta)} pp` : '—'}</span>
            <span className="rsi-engine-kpi-note">{frozen ? `逐题等权 · 退步 ${frozen.regressed} 题` : '不使用训练集分数代替'}</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">本轮门禁结果</span>
            <span className="rsi-engine-kpi-value">{gateLabel}</span>
            <span className="rsi-engine-kpi-note">均分提升须严格超过 3 个百分点，且证据完整</span>
          </div>
        </> : showScores ? <>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">原版均分</span>
            <span className="rsi-engine-kpi-value">{formatScore(comparison.baseline?.mean)}</span>
            <span className="rsi-engine-kpi-note">训练集配对 {comparison.paired_cases} 题</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">候选均分</span>
            <span className="rsi-engine-kpi-value">{formatScore(comparison.candidate?.mean)}</span>
            <span className="rsi-engine-kpi-note">{metrics.candidateImprovement.pp == null
              ? '当前精度无法判定满分率' : `每次均满分的题目占比 ${formatPct(comparison.candidate?.all_perfect_rate)}，与原版持平`}</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">均分变化</span>
            <span className="rsi-engine-kpi-value">{formatSignedDelta(comparison.mean_delta)}</span>
            <span className="rsi-engine-kpi-note">提升 {comparison.improved} 题 · 退步 {comparison.regressed} 题</span>
          </div>
          <div className="rsi-engine-kpi">
            <span className="rsi-engine-kpi-label">已生成候选</span>
            <span className="rsi-engine-kpi-value">{metrics.generatedVersions} 版</span>
            <span className="rsi-engine-kpi-note">{metrics.budget.detail}</span>
          </div>
        </> : <>
        <div className="rsi-engine-kpi">
          <span className="rsi-engine-kpi-label">每次均满分的题目占比</span>
          <span className="rsi-engine-kpi-value">{metrics.stablePassRate.label}</span>
          <span className="rsi-engine-kpi-note">
            {metrics.stablePassRate.allPerfectCases != null
              ? `${metrics.stablePassRate.allPerfectCases}/${metrics.stablePassRate.completeCases} 题每次满分`
              : `已完成 ${metrics.stablePassRate.completeCases}/${metrics.stablePassRate.plannedCases} 题`}
          </span>
        </div>

        <div className="rsi-engine-kpi">
          <span className="rsi-engine-kpi-label">极限通过率</span>
          <span className="rsi-engine-kpi-value">{metrics.extremePassRate.label}</span>
          <span className="rsi-engine-kpi-note">
            {metrics.extremePassRate.passedCases != null
              ? `${metrics.extremePassRate.passedCases}/${metrics.extremePassRate.completeCases} 题至少 1 次满分`
              : '不含未完成题目'}
          </span>
        </div>

        <div className="rsi-engine-kpi">
          <span className="rsi-engine-kpi-label">本版提升</span>
          <span
            className={`rsi-engine-kpi-value ${
              metrics.candidateImprovement.pp != null && metrics.candidateImprovement.pp > 0
                ? 'signal'
                : metrics.candidateImprovement.pp != null && metrics.candidateImprovement.pp < 0
                  ? 'danger'
                  : ''
            }`}
          >
            {metrics.candidateImprovement.pairedCases > 0 ? metrics.candidateImprovement.label : '—'}
          </span>
          <span className="rsi-engine-kpi-note">
            {metrics.candidateImprovement.pairedCases > 0
              ? metrics.candidateImprovement.pp === null
                ? `配对 ${metrics.candidateImprovement.pairedCases} 题 · 均分 ${metrics.candidateImprovement.meanLabel}`
                : `${metrics.candidateImprovement.baselineAllPerfect ?? '—'}/${metrics.candidateImprovement.pairedCases} → ${metrics.candidateImprovement.candidateAllPerfect ?? '—'}/${metrics.candidateImprovement.pairedCases} 题 · 均分 ${metrics.candidateImprovement.meanLabel}`
              : roundEnded(report.status) ? '本轮没有可比较的配对成绩' : '等待原版与候选成绩'}
          </span>
        </div>

        <div className="rsi-engine-kpi">
          <span className="rsi-engine-kpi-label">累计最佳</span>
          <span
            className={`rsi-engine-kpi-value ${
              metrics.cumulativeBestPp != null && metrics.cumulativeBestPp > 0 ? 'signal' : ''
            }`}
          >
            {metrics.cumulativeBestLabel}
          </span>
          <span className="rsi-engine-kpi-note">
            已生成 {metrics.generatedVersions} 版 · {metrics.budget.detail}
          </span>
        </div>
        </>}
      </div>

      {/* Row 2: Case List + Trajectory & Candidate Diff */}
      <div className="rsi-engine-split-grid">
        <CaseListPanel
          planned={planned}
          titles={titles}
          report={report}
          split={splitTab}
          onChangeSplit={setSplitTab}
          observeOnly={observeOnly}
        />

        <div style={{ display: 'grid', gap: 12 }}>
          <div className="rsi-engine-card">
            {meanGate && <p className="rsi-engine-sub">训练集辅助指标 · 每次均满分的题目占比 {metrics.stablePassRate.label}，不计入独立测试成绩。</p>}
            <EvolutionChart trajectory={metrics.trajectory} ended={roundEnded(report.status)} />

            {/* Holdout summary is strictly separated from the diagnostic improvement curve */}
            <div className="rsi-engine-card tint" style={{ padding: 10 }}>
              <div className="rsi-engine-header">
                <strong>独立测试集对照</strong>
                <span className="rsi-engine-sub">
                  {meanGate ? (frozen ? `均分变化 ${formatSignedDelta(frozen.mean_delta)} 个百分点` : '暂无完整的冻结候选成绩')
                    : metrics.holdoutImprovement
                    ? `${metrics.holdoutImprovement.pp == null ? '' : metrics.holdoutImprovement.label + ' · '}均分 ${metrics.holdoutImprovement.meanLabel}`
                    : '尚未完成测试集对照'}
                </span>
              </div>
              {metrics.holdoutImprovement && metrics.holdoutImprovement.pairedCases > 0 && (
                <span className="rsi-engine-sub">
                  完整配对 {metrics.holdoutImprovement.pairedCases} 题
                  {!meanGate && metrics.holdoutImprovement.pp != null &&
                    ` · 原版 ${metrics.holdoutImprovement.baselineAllPerfect} → 候选 ${metrics.holdoutImprovement.candidateAllPerfect} 题每次满分`}
                </span>
              )}
            </div>
          </div>

          {/* Candidate versions & View Diff */}
          <div className="rsi-engine-card">
            <div className="rsi-engine-header">
              <div>
                <strong>候选版本与改动（{metrics.generatedVersions} 版）</strong>
                {report.retries && report.retries.length > 0 && (
                  <span className="rsi-engine-sub" style={{ display: 'block' }}>
                    模型重试 {report.retries.length} / {report.max_model_retries ?? 0} 次
                  </span>
                )}
              </div>

              {(latestCandidateText || report.attempts?.length) && (
                <button
                  type="button"
                  className="rsi-engine-btn sm"
                  onClick={() => setShowDiff((v) => !v)}
                >
                  {showDiff ? '收起修改' : '查看修改'}
                </button>
              )}
            </div>

            {showDiff && (
              <div>
                {diffResult ? (
                  diffResult.rows.length === 0 ? (
                    <p className="rsi-engine-sub">候选与原版内容完全一致。</p>
                  ) : (
                    <div className="rsi-engine-diff" aria-label="SKILL.md 行级差异">
                      {diffResult.rows.map((r, i) => (
                        <div key={i} className={`rsi-engine-diff-row ${r.kind}`}>
                          {r.kind === 'add' ? '+ ' : r.kind === 'remove' ? '- ' : '  '}
                          {r.text}
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  <p className="rsi-engine-sub">
                    {observeOnly
                      ? '当前仅有摘要或观测权限，服务端未下发完整 SKILL.md 文本。'
                      : '暂无可对比的原版或候选 SKILL.md 内容。'}
                  </p>
                )}
              </div>
            )}

            {(report.attempts ?? []).length === 0 ? (
              <p className="rsi-engine-sub">{metrics.generatedVersions > 0
                ? '暂无候选版本的分次评测摘要。'
                : '本轮未生成候选版本。'}</p>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {(report.attempts ?? []).map((att, idx) => (
                  <div key={idx} className="rsi-engine-card tint" style={{ padding: 8 }}>
                    <div className="rsi-engine-header">
                      <strong>
                        V{idx + 1} · 训练集 {att.score} 分
                      </strong>
                      <span className="rsi-engine-sub">
                        {att.reason ? explainReason(att.reason) : '通过训练集'}
                        {report.selected_attempt === idx + 1 ? ' · 已选用于测试集' : ''}
                      </span>
                    </div>
                    {att.rationale && <span className="rsi-engine-sub">{att.rationale}</span>}
                  </div>
                ))}
              </div>
            )}

            {(report.retries ?? []).length > 0 && (
              <details>
                <summary style={{ cursor: 'pointer' }}>
                  查看重试与纠错原因（{report.retries!.length} 条）
                </summary>
                <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
                  {report.retries!.map((r, i) => (
                    <span key={i} className="rsi-engine-sub">
                      V{r.attempt} · {r.stage === 'diagnose' ? '诊断' : '生成'} · {explainReason(r.reason)}
                    </span>
                  ))}
                </div>
              </details>
            )}
          </div>

          {/* Deduplicated Run Event Timeline */}
          <details className="rsi-engine-card">
            <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
              运行事件流（{events.length} 条）
            </summary>
            <div className="rsi-engine-timeline" style={{ marginTop: 8 }}>
              {events.length === 0 ? (
                <span className="rsi-engine-sub">暂无运行事件记录。</span>
              ) : (
                events
                  .slice()
                  .reverse()
                  .map((ev) => (
                    <div key={`${ev.run_id}:${ev.seq}`} className="rsi-engine-event-row">
                      <span>{describeRunEvent(ev)}</span>
                      <span className="rsi-engine-sub rsi-engine-mono">#{ev.seq}</span>
                    </div>
                  ))
              )}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
