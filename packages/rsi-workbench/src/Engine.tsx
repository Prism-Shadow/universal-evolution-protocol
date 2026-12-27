import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import type { Api, Experiment, PanelProps } from './contract';
import AskPenguinHelp from './AskPenguinHelp';
import { driverName, targetLabel } from './skillCatalog';
import { extractErrorDetails } from './sessionTasks';
import { useBenchmarkDetail } from './useBenchmarkDetail';
import { isPlanningRound, isRunningStatus, isUnstartedStatus } from './canvasState';
import './engine.css';
import EngineDashboard from './engine-dashboard';
import { canReadReport, isObserveOnlySession, parseSession } from './engine-metrics';
import EnginePlan, { type VerifyStartOutcome } from './engine-plan';
import type {
  ExperimentDetail,
  RunEventItem,
  SourceHealthResponse,
  StreamConnectionState,
  VerificationReport,
} from './engine-types';
import { mergeRunEvents, startRunStream, TERMINAL_RUN_STATUSES } from './run-stream';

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
  const canRead = canReadReport(session);

  const activeSource = draft.source ?? overview.sources.find((s) => s.source_id === experiment?.source_id);
  const activeBenchmark = draft.benchmark;

  const [health, setHealth] = useState<SourceHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [experimentDetail, setExperimentDetail] = useState<ExperimentDetail | null>(null);
  const benchmarkId = experiment?.benchmark_id ?? experimentDetail?.benchmark_id ?? activeBenchmark?.benchmark_id;
  const benchmarkDetail = useBenchmarkDetail(api, canRead ? benchmarkId : undefined, props.refreshKey);
  const [report, setReport] = useState<VerificationReport | null>(null);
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
  }, [api, activeSource?.source_id, canRead, props.refreshKey]);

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
        runs_per_case: Number(draft.runs ?? '2') || 2,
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
            algorithm: detail.algorithm, runs: String(detail.runs_per_case ?? 2),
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

  const activeRound = Math.max(1, round || experiment?.current_round || 1);

  const liveRunId = useMemo(() => {
    if (!experiment) return null;
    const status =
      report?.status ??
      (experimentDetail?.active_run?.round === activeRound
        ? experimentDetail.active_run.status
        : experimentDetail?.latest_run?.round === activeRound
          ? experimentDetail.latest_run.status
          : experiment.status);
    if (!status || TERMINAL_RUN_STATUSES.has(status) || status === 'paused' || status === 'draft' || status === 'created') {
      return null;
    }
    const candidateRunId =
      report?.run_id ??
      (experimentDetail?.active_run?.round === activeRound ? experimentDetail.active_run.run_id : undefined) ??
      (experimentDetail?.latest_run?.round === activeRound ? experimentDetail.latest_run.run_id : undefined) ??
      (activeRound === experiment.current_round ? experiment.run_id : undefined);
    return candidateRunId ?? null;
  }, [experiment, experimentDetail, report?.run_id, report?.status, activeRound]);

  const eventsRef = useRef<RunEventItem[]>(events);
  eventsRef.current = events;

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

  useEffect(() => {
    if (!experiment?.exp_id || !liveRunId) return;
    const expId = experiment.exp_id;
    const currentRound = activeRound;
    const lastKnown = eventsRef.current.filter((e) => e.run_id === liveRunId).at(-1);

    const stop = startRunStream({
      api,
      expId,
      round: currentRound,
      runId: liveRunId,
      initialLastSeq: lastKnown ? String(lastKnown.seq) : '',
      observeOnly,
      onEvent: (item) => {
        setEvents((prev) => mergeRunEvents(prev, [item]));
        if (observeOnly) {
          setReport((prev) =>
            prev
              ? {
                  ...prev,
                  ...(item.stage ? { stage: item.stage } : {}),
                  ...(item.attempt ? { attempt: item.attempt } : {}),
                  ...(item.event === 'case.completed' ? { completed: prev.completed + 1 } : {}),
                  ...(item.event === 'run.paused' ? { status: 'paused' } : {}),
                  ...(item.event === 'run.completed' ? { status: 'completed' } : {}),
                  ...(item.event === 'run.failed' ? { status: 'failed' } : {}),
                  ...(item.event === 'run.cancelled' ? { status: 'cancelled' } : {}),
                }
              : prev,
          );
        }
      },
      onSync: (payload) => handleStreamSync(expId, currentRound, payload),
      onConnectionChange: (state, note) => {
        setConnectionState(state);
        setConnectionNote(note);
      },
    });

    return () => {
      stop();
    };
  }, [api, experiment?.exp_id, activeRound, liveRunId, observeOnly, handleStreamSync]);

  const loadError = readError && readError.expId === experiment?.exp_id && readError.round === activeRound
    ? readError : null;
  const operation = loadError?.field === 'report' ? `读取第 ${activeRound} 轮报告` : '读取实验详情';
  const showDashboard = shouldShowDashboard({
    experiment,
    experimentDetail,
    report,
    round: activeRound,
  }) || Boolean(loadError && experiment && !isPlanningRound(experiment, activeRound));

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
          runs_per_case: Number(draft.runs ?? '2') || 2,
          completed: 0,
        });
      }
      refresh();
    },
    [experiment, activeRound, draft.runs, refresh],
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

      {showDashboard && experiment ? (
        <EngineDashboard
          key={activeRound}
          api={api}
          session={session}
          benchmark={activeBenchmark?.benchmark_id === benchmarkId ? activeBenchmark : undefined}
          benchmarkDetail={benchmarkDetail}
          experiment={
            experimentDetail ?? {
              exp_id: experiment.exp_id,
              source_id: experiment.source_id,
              name: experiment.name,
              status: experiment.status,
              current_round: experiment.current_round,
            }
          }
          report={report}
          readFailed={Boolean(loadError)}
          events={events}
          connectionState={connectionState}
          connectionNote={connectionNote}
          observeOnly={observeOnly}
          onSync={(payload) => handleStreamSync(experiment.exp_id, activeRound, payload)}
          onRefresh={refresh}
        />
      ) : (
        <EnginePlan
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
