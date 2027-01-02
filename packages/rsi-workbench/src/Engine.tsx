import { skippedTest } from './algorithmConfig';
import { SkippedTest } from './AlgorithmSettings';
import { formatScore, formatSignedDelta, frozenComparison } from './reportModel';
import { RunContext, TrialMeter, HandoffReview, useApplicationAccess } from './RunMonitor';
import { useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import type { Api, Experiment, PanelProps } from './contract';
import AskPenguinHelp from './AskPenguinHelp';
import { driverName, targetLabel } from './skillCatalog';
import { extractErrorDetails } from './sessionTasks';
import { useBenchmarkDetail } from './useBenchmarkDetail';
import { isPlanningRound, isRunningStatus, isUnstartedStatus } from './canvasState';
import './engine.css';
import EngineDashboard from './engine-dashboard';
import { canReadReport, defaultRunsPerCase, isObserveOnlySession, parseSession } from './engine-metrics';
import EnginePlan, { type VerifyStartOutcome } from './engine-plan';
import type {
  ExperimentDetail,
  RunEventItem,
  SourceHealthResponse,
  StreamConnectionState,
  VerificationReport,
} from './engine-types';
import { mergeRunEvents, TERMINAL_RUN_STATUSES } from './run-stream';

export function shouldShowDashboard(opts: {
  experiment?: Experiment;
  experimentDetail: ExperimentDetail | null;
  report: VerificationReport | null;
  round: number;
}): boolean {
  const { experiment, experimentDetail, report, round } = opts;
  if (!experiment) return false;
  if (report) {
    if (
      report.run_id ||
      report.completed > 0 ||
      (report.attempts?.length ?? 0) > 0 ||
      (report.status && !isUnstartedStatus(report.status))
    ) {
      return true;
    }
  }
  const activeRun = experimentDetail?.active_run;
  const latestRun = experimentDetail?.latest_run;
  if (activeRun && activeRun.round === round) return true;
  if (latestRun && latestRun.round === round) return true;
  const roundRow = experimentDetail?.rounds?.find((r) => r.round === round);
  if (roundRow?.status && !isUnstartedStatus(roundRow.status)) {
    return true;
  }
  if (experiment.run_id && round === experiment.current_round) return true;
  if (round < experiment.current_round) return true;
  return false;
}

interface RoundReadError {
  expId: string;
  round: number;
  field: 'detail' | 'report';
  status?: number;
  message: string;
}

export async function readEngineRound(
  api: Api, experiment: Experiment, round: number, signal: AbortSignal,
  synced = { detail: false, report: false },
) {
  const expId = experiment.exp_id;
  const path = `/experiments/${encodeURIComponent(expId)}`;
  const [details, reportRead, timeline] = await Promise.allSettled([
    api<{ experiment?: ExperimentDetail }>(path, undefined, signal),
    api<VerificationReport>(`${path}/rounds/${round}/report`, undefined, signal),
    api<{ events?: RunEventItem[] }>(`${path}/rounds/${round}/timeline`, undefined, signal),
  ]);
  if (signal.aborted) return;
  // Stream and control updates can settle either read while the other is still pending.
  const detail = !synced.detail && details.status === 'fulfilled' ? details.value?.experiment : undefined;
  const report = !synced.report && reportRead.status === 'fulfilled' ? reportRead.value : undefined;
  const events = timeline.status === 'fulfilled' ? timeline.value?.events : undefined;
  let error: RoundReadError | null = null;
  if (!synced.detail && details.status === 'rejected') {
    error = { expId, round, field: 'detail', ...extractErrorDetails(details.reason) };
  } else if (!synced.report && reportRead.status === 'rejected' && (!isPlanningRound(experiment, round) ||
    shouldShowDashboard({ experiment, experimentDetail: detail ?? null, report: null, round }))) {
    error = { expId, round, field: 'report', ...extractErrorDetails(reportRead.reason) };
  }
  return { detail, report, events, error };
}

export default function Engine(props: PanelProps) {
  const { api, overview, draft, setDraft, experiment, bind, round, setRound, open, refresh } = props;

  const session = useMemo(() => parseSession(overview.session), [overview.session]);
  const observeOnly = isObserveOnlySession(session);
  const defaultRuns = defaultRunsPerCase(session, draft.mode);
  const canRead = canReadReport(session);

  const activeSource = draft.source ?? overview.sources.find((s) => s.source_id === experiment?.source_id);
  const activeBenchmark = draft.benchmark;

  const [health, setHealth] = useState<SourceHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [healthRetry, setHealthRetry] = useState(0);
  const [experimentDetail, setExperimentDetail] = useState<ExperimentDetail | null>(null);
  const benchmarkId = experiment?.benchmark_id ?? experimentDetail?.benchmark_id ?? activeBenchmark?.benchmark_id;
  const benchmarkDetail = useBenchmarkDetail(api, canRead ? benchmarkId : undefined, props.refreshKey);
  const activeRound = Math.max(1, round || experiment?.current_round || 1);
  const live = useContext(RunContext);
  const mayReview = useApplicationAccess(draft, experiment, activeRound);
  const [localReport, setReport] = useState<VerificationReport | null>(null);
  const receivedReport = live?.report && (!localReport || (live.report.seq ?? -1) >= (localReport.seq ?? -1)) ? live.report : localReport;
  const report = receivedReport?.round === activeRound && receivedReport.exp_id === experiment?.exp_id
    ? receivedReport : null;
  const [events, setEvents] = useState<RunEventItem[]>([]);
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('idle');
  const [connectionNote, setConnectionNote] = useState<string | undefined>(undefined);
  const [readRetry, setReadRetry] = useState(0);
  const [readError, setReadError] = useState<RoundReadError | null>(null);

  const syncedDuringRead = useRef({ detail: false, report: false });

  useEffect(() => {
    const sourceId = activeSource?.source_id;
    if (!sourceId || !canRead) {
      setHealth(null);
      setHealthError(null);
      return;
    }
    const ac = new AbortController();
    setHealth(null);
    setHealthError(null);
    void api<SourceHealthResponse>(`/sources/${encodeURIComponent(sourceId)}/health`, undefined, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          setHealth(res);
          setHealthError(null);
        }
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        const msg =
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message?: unknown }).message ?? '来源不可用')
            : '来源不可用';
        setHealth(null);
        setHealthError(msg);
      });
    return () => ac.abort();
  }, [api, activeSource?.source_id, canRead, props.refreshKey, healthRetry]);

  useEffect(() => {
    setReport(null);
    setEvents([]);
  }, [experiment?.exp_id, round]);

  useEffect(() => {
    const expId = experiment?.exp_id;
    if (!expId) {
      setExperimentDetail(null);
      setConnectionState('idle');
      setConnectionNote(undefined);
      setReadError(null);
      return;
    }

    const ac = new AbortController();
    const targetRound = Math.max(1, round || experiment.current_round || 1);
    setReadError(null);

    if (!canRead && observeOnly) {
      setExperimentDetail({
        exp_id: experiment.exp_id,
        source_id: experiment.source_id,
        name: experiment.name,
        status: experiment.status,
        current_round: experiment.current_round,
        ...(experiment.run_id
          ? {
              active_run: {
                run_id: experiment.run_id,
                round: targetRound,
                status: experiment.status,
              },
            }
          : {}),
      });
      setReport({
        exp_id: experiment.exp_id,
        round: targetRound,
        run_id: experiment.run_id ?? null,
        status: experiment.status,
        runs_per_case: Number(draft.runs) || defaultRuns,
        completed: 0,
      });
      return () => ac.abort();
    }

    const synced = { detail: false, report: false };
    syncedDuringRead.current = synced;
    void readEngineRound(api, experiment, targetRound, ac.signal, synced).then(snapshot => {
      if (!snapshot || ac.signal.aborted || syncedDuringRead.current !== synced) return;
      const { detail, report, events, error } = snapshot;
      setReadError(error);
      if (detail) {
        setExperimentDetail(detail);
        if (!draft.target && detail.target_id && detail.benchmark_id && detail.source_id === activeSource?.source_id) {
          const target = overview.targets.find(t => t.source_id === detail.source_id &&
            t.target_id === detail.target_id && t.scope === (detail.scope ?? 'default'));
          setDraft({source: activeSource, target: target ?? {
            target_id: detail.target_id, source_id: detail.source_id,
            scope: detail.scope ?? 'default', binding_id: detail.binding_id,
          }, benchmark: overview.benchmarks.find(b => b.benchmark_id === detail.benchmark_id),
            algorithm: detail.algorithm, runs: String(detail.runs_per_case ?? defaultRunsPerCase(session, detail.verification_mode)),
          });
        }
      }
      if (report) setReport(report);
      if (events) setEvents((prev) => mergeRunEvents(events, prev));
    });

    return () => ac.abort();
  }, [api, experiment?.exp_id, round, canRead, observeOnly, props.refreshKey, readRetry]);

  useEffect(() => {
    if (!experiment || !report?.run_id || report.exp_id !== experiment.exp_id || report.round !== experiment.current_round) return;
    const staleDraft = isUnstartedStatus(experiment.status);
    const ended = TERMINAL_RUN_STATUSES.has(report.status) || report.status === 'paused';
    if (ended && (staleDraft || isRunningStatus(experiment.status))) refresh();
  }, [report?.exp_id, report?.round, report?.run_id, report?.status, experiment?.exp_id, experiment?.current_round, experiment?.status, refresh]);

  const handleStreamSync = useCallback(
    (
      expectedExpId: string,
      expectedRound: number,
      payload: { experiment?: ExperimentDetail; report?: VerificationReport },
    ) => {
      if (experiment?.exp_id !== expectedExpId || activeRound !== expectedRound) return;
      if (payload.experiment) {
        syncedDuringRead.current.detail = true;
        setExperimentDetail(payload.experiment);
      }
      if (payload.report) {
        syncedDuringRead.current.report = true;
        setReport(payload.report);
      }
      setReadError(error => (error?.field === 'detail' ? payload.experiment : payload.report) ? null : error);
    },
    [experiment?.exp_id, activeRound],
  );

  const loadError = readError && readError.expId === experiment?.exp_id && readError.round === activeRound
    ? readError : null;
  const operation = loadError?.field === 'report' ? `读取第 ${activeRound} 轮报告` : '读取实验详情';
  const skipped = skippedTest(report?.external_report) || skippedTest(live?.handoff?.external_report);
  const showDashboard = !skipped && (shouldShowDashboard({
    experiment,
    experimentDetail,
    report,
    round: activeRound,
  }) || Boolean(loadError && experiment && !isPlanningRound(experiment, activeRound)));

  const roundNumbers = useMemo(() => {
    if (!experiment) return [];
    const total = Math.max(1, experiment.current_round || 1, experimentDetail?.rounds?.length ?? 1);
    return Array.from({ length: total }, (_, i) => i + 1);
  }, [experiment, experimentDetail?.rounds?.length]);

  const handleStarted = useCallback(
    (outcome: VerifyStartOutcome) => {
      if (outcome.experiment) setExperimentDetail(outcome.experiment);
      if (outcome.report) {
        setReport(outcome.report);
      } else if (experiment && outcome.runId) {
        setReport({
          exp_id: experiment.exp_id,
          round: activeRound,
          run_id: outcome.runId,
          status: 'queued',
          runs_per_case: Number(draft.runs) || defaultRuns,
          completed: 0,
        });
      }
      refresh();
    },
    [experiment, activeRound, draft.runs, defaultRuns, refresh],
  );

  return (
    <section className="rsi-engine" aria-label="进化引擎与验证看板">
      {experiment && (showDashboard || roundNumbers.length > 1) && <div className="rsi-engine-header">
        <div className="rsi-engine-title">
          <h2>{experiment.target_id?.includes('#') ? targetLabel(experiment.target_id) : experiment.name || '验证与进化引擎'}</h2>
          <span className="rsi-engine-sub">
            {[activeSource && driverName(activeSource), activeBenchmark?.name].filter(Boolean).join(' · ')}
          </span>
        </div>

        {roundNumbers.length > 1 && (
          <div className="rsi-engine-rounds" role="navigation" aria-label="历史轮次切换">
            {roundNumbers.map((r) => (
              <button
                key={r}
                type="button"
                className={`rsi-engine-btn sm ${r === activeRound ? 'active' : ''}`}
                onClick={() => setRound(r)}
              >
                第 {r} 轮
              </button>
            ))}
          </div>
        )}
      </div>}

      {loadError && (
        <div className="rsi-engine-card danger-box" role="alert">
          <strong>无法{operation}</strong>
          <span>{loadError.message}</span>
          <AskPenguinHelp
            host={props.host ?? defaultHost}
            overview={overview}
            operation={operation}
            driver={activeSource?.driver}
            sourceId={activeSource?.source_id}
            targetId={experiment?.target_id ?? draft.target?.target_id}
            status={loadError.status}
            error={loadError.message}
            retryKind="readonly"
            onRetry={() => setReadRetry(n => n + 1)}
            compact
          />
        </div>
      )}

      {showDashboard && <TrialMeter/>}
      {!skipped && report?.gate_policy === 'holdout_mean_gt_3pp_v1' && <section className="rsi-engine-card">
        <strong>独立测试门禁 · holdout_mean_gt_3pp_v1</strong>
        <p>均分绝对提升 &gt; 3 个百分点，且验证凭证有效。计分完成不代表可以写回。</p>
        {(['holdout','diagnostic'] as const).map(key => {
          const split = report.statistics?.[key];
          const pair = frozenComparison(split, report.selected_attempt, report.runs_per_case);
          return <p key={key}>{key === 'holdout' ? '独立测试集' : '训练集'} · {pair && pair.mean_delta != null && pair.baseline && pair.candidate
            ? `原版 ${formatScore(pair.baseline.mean)} → 候选 ${formatScore(pair.candidate.mean)} · ${formatSignedDelta(pair.mean_delta)} 个百分点 · 配对 ${pair.paired_cases}/${split?.planned_cases} 题 · 退步 ${pair.regressed} 题`
            : '暂无冻结候选的配对成绩'}</p>;
        })}
      </section>}
      {!skipped && mayReview && report?.gate === 'approved' && report.proof_valid === true && report.proof_issued && <button className="rsi-engine-btn" onClick={() => open('delivery')}>审阅应用结果</button>}
      {receivedReport && !report ? (
        <div className="rsi-engine-card danger-box" role="alert">报告与所选实验或轮次不匹配，请刷新后重新核对。</div>
      ) : skipped ? <SkippedTest/> : showDashboard && experiment ? (
        <EngineDashboard
          key={activeRound}
          api={api}
          session={session}
          benchmark={activeBenchmark?.benchmark_id === benchmarkId ? activeBenchmark : undefined}
          benchmarkDetail={benchmarkDetail}
          experiment={
            live?.detail ?? experimentDetail ?? {
              exp_id: experiment.exp_id,
              source_id: experiment.source_id,
              name: experiment.name,
              status: experiment.status,
              current_round: experiment.current_round,
            }
          }
          report={report}
          readFailed={Boolean(loadError)}
          events={mergeRunEvents(events, live?.events ?? [])}
          connectionState={live?.state ?? connectionState}
          connectionNote={live?.note ?? connectionNote}
          observeOnly={observeOnly}
          onSync={(payload) => handleStreamSync(experiment.exp_id, activeRound, payload)}
          onRefresh={refresh}
        />
      ) : draft.planRef && draft.planRef.expId === experiment?.exp_id && draft.planRef.round === activeRound ? (
        <HandoffReview destination={props} confirmed={()=>open(null)} reset={() => setDraft(current => ({...current, planRef:undefined}))}/>
      ) : (
        <EnginePlan
          canvasId={props.canvasId}
          key={activeRound}
          api={api}
          overview={overview}
          host={props.host}
          session={session}
          draft={draft}
          setDraft={setDraft}
          source={activeSource}
          target={draft.target}
          benchmark={activeBenchmark}
          benchmarkDetail={benchmarkDetail}
          health={health}
          healthError={healthError}
          onRetryPrerequisites={() => {
            setHealthRetry(n => n + 1);
            refresh();
          }}
          experiment={experiment}
          experimentDetail={experimentDetail}
          round={activeRound}
          bind={bind}
          setRound={setRound}
          refresh={refresh}
          onStarted={handleStarted}
          open={open}
        />
      )}
    </section>
  );
}
