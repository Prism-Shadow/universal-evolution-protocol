import { matchesConfig, readConfig, toForm } from './algorithmConfig';
import { AlgorithmSettings, BudgetReview } from './AlgorithmSettings';
import { handoffPath } from './RunMonitor';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import { inspectBenchmarkComposition } from './selection';
import { driverName, mapLimited, targetLabel } from './skillCatalog';
import { reviewEvidence } from './sessionTasks';
import { reservedExperiment } from './canvasState';
import type { Api, Benchmark, Draft, DraftUpdate, Experiment, Overview, Source, Target } from './contract';
import AskPenguinHelp from './AskPenguinHelp';
import {
  buildConfigSignature,
  canRunExperiment,
  computePlannedBudget,
  defaultRunsPerCase,
  isExternalSession,
  evaluatePrerequisites,
  explainReason,
  formatAlgorithmLabel,
  pickDefaultAlgorithm,
  resolveAlgorithms,
  validateBenchmarkSplit,
  validateConcurrency,
  validateRunsPerCase,
} from './engine-metrics';
import type {
  BenchmarkDetail,
  ExperimentDetail,
  ParsedSession,
  PlanPreview,
  SourceHealthResponse,
  VerificationMode,
  VerificationReport,
} from './engine-types';

export interface ConfirmedPlanState {
  expId: string;
  round: number;
  signature: string;
  plan: PlanPreview;
  candidateText: string;
}

export interface PlanSubmitOutcome {
  confirmed?: ConfirmedPlanState;
  experiment?: Experiment;
  error?: string;
}

export interface VerifyStartOutcome {
  started: boolean;
  runId?: string;
  recovered?: boolean;
  experiment?: ExperimentDetail;
  report?: VerificationReport;
  error?: string;
}

function extractApiError(err: unknown): { status?: number; code?: string; message: string } {
  if (err && typeof err === 'object') {
    const e = err as { status?: unknown; code?: unknown; message?: unknown };
    return {
      ...(typeof e.status === 'number' ? { status: e.status } : {}),
      ...(typeof e.code === 'string' ? { code: e.code } : {}),
      message: typeof e.message === 'string' && e.message ? e.message : '请求失败',
    };
  }
  return { message: String(err || '请求失败') };
}

export function isAmbiguousFailure(err: { status?: number }): boolean {
  return err.status === undefined || err.status >= 500 || err.status === 408 || err.status === 429;
}

const validTrainRuns = (value:string) => /^(?:[1-9]|[1-4][0-9]|50)$/.test(value);

export async function runPlanVerification(opts: {
  api: Api;
  draft: Draft;
  existingExpId?: string;
  models?: { student_model: string };
  supportsConfig?: boolean;
  runtime?: { provider: string; model_id: string; thinking?: string };
  canvasId?: string;
  round: number;
  mode: VerificationMode;
  runsPerCase: number;
  concurrency?: number;
  algorithm?: string;
  candidateText: string;
  signature: string;
  signal?: AbortSignal;
  onAllocated?: (id: string) => void;
  onCreatedExperiment?: (exp: Experiment) => void;
}): Promise<PlanSubmitOutcome> {
  const { api, draft, round, mode, runsPerCase, concurrency, algorithm, candidateText, signature, signal } = opts;
  if (signal?.aborted) return {};
  if (!draft.source || !draft.target || !draft.benchmark) {
    return { error: '请先选择来源、Skill 与题库。' };
  }

  const trainRuns = mode === 'evolve' && draft.trainRuns !== undefined ? Number(draft.trainRuns) : undefined;
  if (trainRuns !== undefined && (!opts.supportsConfig || !validTrainRuns(draft.trainRuns!))) {
    return {error:'请核对训练次数和服务版本。'};
  }
  const config = readConfig(draft.algorithmForm);
  if (draft.algorithmForm && (!opts.supportsConfig || mode !== 'evolve' || !config || !algorithm || algorithm === 'default')) {
    return {error:'请核对当前算法配置和服务版本。'};
  }
  let expId = opts.existingExpId;
  let boundExperiment: Experiment | undefined;

  if (!expId) {
    const evidence = mode === 'comparison' ? [] : (draft.evidence ?? []).filter(id => id.trim());
    // A second canvas can preview the same session on this page. Recheck the exact
    // snapshots the user opted into before creating the experiment.
    let previews;
    if (evidence.length) {
      const check = signal ?? new AbortController().signal;
      try {
        previews = await mapLimited(evidence, check, async session_id => {
          const row = draft.imported?.find(item => item.source_id === draft.source?.source_id && item.session_id === session_id);
          if (!row || (draft.useExistingBank && draft.history !== 'confirmed')) throw new Error();
          return reviewEvidence(api, row, check);
        });
      } catch {
        return { error: '无法核对归因证据，当前会话可能与已导入快照不一致。请重新核对或取消引用整条会话。' };
      }
    }
    const body: Record<string, unknown> = {
      ...(config && {algorithm_config:config}),
      ...(trainRuns !== undefined && {train_runs_per_case:trainRuns}),
      ...(mode === 'evolve' && opts.canvasId ? {
        canvas_id: opts.canvasId,
        target_version: draft.target.version,
        benchmark_digest: draft.benchmark.content_sha256,
      } : {}),
      source_id: draft.source.source_id,
      benchmark_id: draft.benchmark.benchmark_id,
      target_id: draft.target.target_id,
      ...(draft.target.target_id.includes('#') ? {operation: 'replace_text'} : {}),
      scope: draft.target.scope,
      ...(draft.target.binding_id ? { binding_id: draft.target.binding_id } : {}),
      verification_mode: mode,
      ...(mode === 'evolve' ? {
        ...(opts.models?.student_model ? { student_model: opts.models.student_model } : {}),
        gate_policy:'holdout_mean_gt_3pp_v1', eval_environment:'target_harness',
      } : {}),
      ...(mode === 'evolve' && opts.runtime ? { runtime: opts.runtime } : {}),
      runs_per_case: runsPerCase,
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(mode !== 'comparison' && algorithm ? { algorithm } : {}),
      ...(evidence.length ? { seed_session_ids: evidence } : {}),
      ...(previews ? { seed_previews: previews } : {}),
    };

    try {
      const created = await api<{ experiment: Experiment }>('/verifications', body, signal);
      if (signal?.aborted) return {};
      if (!created?.experiment?.exp_id) {
        return { error: '创建实验未返回有效实验编号，请刷新确认后再试。' };
      }
      expId = created.experiment.exp_id;
      boundExperiment = created.experiment;
      opts.onAllocated?.(expId);
    } catch (err) {
      if (signal?.aborted) return {};
      const parsed = extractApiError(err);
      if (isAmbiguousFailure(parsed)) {
        // Attempt read-only check on /experiments if exposed by bridge; ignore 404 gracefully.
        const listed = await api<{ experiments?: Array<{ exp_id: string; source_id: string; benchmark_id?: string; target_id?: string }> }>(
          '/experiments',
          undefined,
          signal,
        ).catch(() => null);
        const matched = listed?.experiments?.find(
          (e) =>
            e.source_id === draft.source?.source_id &&
            e.benchmark_id === draft.benchmark?.benchmark_id &&
            e.target_id === draft.target?.target_id,
        );
        if (matched) {
          return {
            error: `创建实验请求未收到明确响应，但列表中已存在匹配实验 (${matched.exp_id})。请刷新或绑定该实验后再核对计划，避免重复创建。`,
          };
        }
        return {
          error: '创建实验请求超时或结果未明。请先刷新工作台确认是否已生成实验，再决定是否重试。',
        };
      }
      return { error: explainReason(parsed.code, parsed.message) };
    }
  }

  if (signal?.aborted) return {};
  const planRound = boundExperiment?.current_round ?? round;
  const planBody: Record<string, unknown> = {
    ...(mode === 'comparison' ? { candidate: candidateText } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };

  try {
    const plan = await api<PlanPreview>(
      `/experiments/${encodeURIComponent(expId)}/rounds/${planRound}/plan`,
      planBody,
      signal,
    );
    if (signal?.aborted) return {};
    const version = plan.target?.version;
    if (plan.target?.target_id !== draft.target.target_id || plan.target.scope !== draft.target.scope ||
        (version?.binding_id && draft.target.binding_id && version.binding_id !== draft.target.binding_id)) {
      return {
        ...(boundExperiment ? { experiment: boundExperiment } : {}),
        error: '计划中的优化范围已变化，请重新选择目标。',
      };
    }
    if (planRound === 1 && draft.target.version?.includes(':')) {
      const expectedDigest = draft.target.version.slice(0, draft.target.version.lastIndexOf(':'));
      const stale = version?.generation === 0
        ? version.digest !== expectedDigest
        : `${version?.digest}:${version?.generation}` !== draft.target.version;
      if (stale) {
        return {
          ...(boundExperiment ? { experiment: boundExperiment } : {}),
          error: 'Skill 已在外部更新，请重新扫描并确认版本。',
        };
      }
    }
    if (!matchesConfig(config,plan)) {
      return {error:'服务端返回的算法配置或计分预算与计划不一致，请重新核对。'};
    }
    if (plan.benchmark_id !== draft.benchmark.benchmark_id || plan.mode !== mode ||
        (trainRuns !== undefined && plan.train_runs_per_case !== trainRuns) ||
        plan.runs_per_case !== runsPerCase || (concurrency !== undefined && plan.concurrency !== concurrency) ||
        (mode !== 'comparison' && algorithm && algorithm !== 'default' && plan.algorithm !== algorithm)) {
      return {
        ...(boundExperiment ? { experiment: boundExperiment } : {}),
        error: '服务端计划与所选题库或实验设置不一致。请刷新页面，重新核对后再启动。',
      };
    }
    if (boundExperiment) {
      opts.onCreatedExperiment?.(boundExperiment);
    }
    return {
      ...(boundExperiment ? { experiment: boundExperiment } : {}),
      confirmed: {
        expId,
        round: planRound,
        signature,
        plan,
        candidateText,
      },
    };
  } catch (err) {
    if (signal?.aborted) return {};
    const parsed = extractApiError(err);
    return {
      ...(boundExperiment ? { experiment: boundExperiment } : {}),
      error: explainReason(parsed.code, parsed.message),
    };
  }
}

export async function startVerifiedRound(opts: {
  api: Api;
  confirmed: ConfirmedPlanState;
  signal?: AbortSignal;
}): Promise<VerifyStartOutcome> {
  const { api, confirmed, signal } = opts;
  const expPath = `/experiments/${encodeURIComponent(confirmed.expId)}`;
  const roundPath = `${expPath}/rounds/${confirmed.round}`;
  const verifyBody: Record<string, unknown> = {
    plan_id: confirmed.plan.plan_id,
    max_trials: confirmed.plan.max_trials,
    ...(confirmed.plan.concurrency !== undefined ? { concurrency: confirmed.plan.concurrency } : {}),
    ...(confirmed.plan.mode === 'comparison' ? { candidate: confirmed.candidateText } : {}),
  };

  try {
    const started = await api<{ run_id?: string; status?: string }>(`${roundPath}/verify`, verifyBody, signal);
    if (started?.run_id) {
      const [expRes, reportRes] = await Promise.all([
        api<{ experiment?: ExperimentDetail }>(expPath, undefined, signal).catch(() => null),
        api<VerificationReport>(`${roundPath}/report`, undefined, signal).catch(() => null),
      ]);
      return {
        started: true,
        runId: started.run_id,
        ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
        ...(reportRes ? { report: reportRes } : {}),
      };
    }
  } catch (err) {
    const parsed = extractApiError(err);
    if (!isAmbiguousFailure(parsed)) {
      return {
        started: false,
        error: explainReason(parsed.code, parsed.message),
      };
    }
  }

  // Timeout / ambiguous response: query existing experiment & report instead of re-POSTing verify.
  const [expRes, reportRes] = await Promise.all([
    api<{ experiment?: ExperimentDetail }>(expPath, undefined, signal).catch(() => null),
    api<VerificationReport>(`${roundPath}/report`, undefined, signal).catch(() => null),
  ]);
  const activeRun =
    expRes?.experiment?.active_run?.round === confirmed.round
      ? expRes.experiment.active_run
      : expRes?.experiment?.latest_run?.round === confirmed.round
        ? expRes.experiment.latest_run
        : undefined;
  const runId = reportRes?.run_id ?? activeRun?.run_id;
  const status = reportRes?.status ?? activeRun?.status;

  if (runId && status && status !== 'draft' && status !== 'pending') {
    return {
      started: true,
      recovered: true,
      runId,
      ...(expRes?.experiment ? { experiment: expRes.experiment } : {}),
      ...(reportRes ? { report: reportRes } : {}),
    };
  }

  return {
    started: false,
    error: '启动请求超时或未收到明确响应，已核对最新运行记录：当前尚未进入执行状态，请重新核对后启动。',
  };
}

export interface EnginePlanProps {
  canvasId?: string;
  api: Api;
  overview?: Overview;
  host?: 'penguin' | 'browser';
  session: ParsedSession;
  draft: Draft;
  setDraft: (next: DraftUpdate) => void;
  source?: Source;
  target?: Target;
  benchmark?: Benchmark;
  benchmarkDetail: BenchmarkDetail | null;
  health: SourceHealthResponse | null;
  healthError: string | null;
  onRetryPrerequisites?: () => void;
  experiment?: Experiment;
  experimentDetail: ExperimentDetail | null;
  round: number;
  bind: (exp: Experiment) => void;
  setRound: (round: number) => void;
  refresh: () => void;
  onStarted: (outcome: VerifyStartOutcome) => void;
  open: (node: 'agent' | 'adapter' | 'skill' | 'sessions' | 'bench' | 'engine' | 'delivery' | null) => void;
}

export default function EnginePlan(props: EnginePlanProps) {
  const {
    api,
    overview,
    host: propHost,
    session,
    draft,
    setDraft,
    source,
    target,
    benchmark,
    benchmarkDetail,
    health,
    healthError,
    experiment,
    round,
    bind,
    setRound,
    refresh,
    onStarted,
    open,
  } = props;

  const runtime = session.features.experiment_runtime;
  const healthInfo = health?.info as { harness_version?: string; extensions?: { student_runtime?: { model_id?: string; provider?: string; thinking?: string }; student_runtime_status?: string } } | undefined;
  const healthStudent = healthInfo?.extensions?.student_runtime;
  const verificationPolicy = session.features.verification?.diagnostic_policy ?? 'auto';
  const section = target?.target_id.includes('#');
  const defaultMode: VerificationMode = verificationPolicy === 'observe' ? 'observe' : 'evolve';
  // Once bound, re-check the existing experiment, including its first round after a reload.
  const followUp = !!experiment;
  const fixed = experiment && props.experimentDetail?.exp_id === experiment.exp_id
    ? props.experimentDetail : undefined;
  const selectedMode = draft.mode === 'comparison' || verificationPolicy === 'auto' ? draft.mode : undefined;
  const mode = fixed?.verification_mode ?? selectedMode ?? defaultMode;
  const external = mode === 'evolve' && isExternalSession(session);
  const student = fixed?.runtime?.model_id ?? healthStudent?.model_id ?? runtime?.student_model?.trim();
  const trainRaw = fixed?.train_runs_per_case?.toString() ?? draft.trainRuns ?? '1';
  const trainRuns = Number(trainRaw);
  const supportsConfig = external && session.features.algorithm_config?.version === 1;
  const unsupportedTrainRuns = external && !followUp && !supportsConfig && trainRaw !== '1';
  const algorithmForm = fixed?.algorithm_config ? toForm(fixed.algorithm_config) : draft.algorithmForm;
  const planDraft = {...draft, algorithmForm,trainRuns:supportsConfig ? trainRaw : undefined};
  const defaultRuns = defaultRunsPerCase(session, mode);
  const concurrencyInput = draft.concurrency ?? '';
  const candidateText = draft.candidate ?? '';
  const setMode = (mode: VerificationMode) => setDraft({ ...draft, mode, algorithmForm:undefined });
  const evidenceCount = fixed?.seed_session_ids?.length ?? draft.evidence?.length ?? 0;
  const [confirmed, setConfirmed] = useState<ConfirmedPlanState | null>(null);
  const [planPending, setPlanPending] = useState(false);
  const [startPending, setStartPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [createdExp, setCreatedExp] = useState<{ exp: Experiment; signature: string } | null>(null);
  const draftExpRef = useRef<{ exp: Experiment; signature: string } | null>(null);

  const runsRaw = fixed?.runs_per_case?.toString() ?? draft.runs ?? String(defaultRuns);
  const runsCheck = validateRunsPerCase(runsRaw);
  const concurrencyCheck = validateConcurrency(concurrencyInput);
  const prereqs = evaluatePrerequisites(session, source, health, healthError);
  const algorithms = resolveAlgorithms(session, target, draft.algorithm);
  const selectedAlgorithm = fixed?.algorithm ?? pickDefaultAlgorithm(algorithms, draft.algorithm);
  const selectedAlgoInfo = algorithms.find((item) => item.algo.name === selectedAlgorithm);

  const splitCheck = validateBenchmarkSplit(benchmark, benchmarkDetail, mode);
  const benchComp = benchmark ? inspectBenchmarkComposition(benchmark, benchmarkDetail) : undefined;
  const canRun = canRunExperiment(session);
  const readOnlyMode = mode === 'comparison' ? '固定版本复验，只读对照'
    : mode === 'observe' || verificationPolicy === 'observe' ? '只观测，不签发写回凭证' : null;
  const permission = canRun && readOnlyMode
    ? { ok: true, label: '本轮仅可运行验证', detail: readOnlyMode }
    : prereqs.writebackPermission;
  const runnerBlocked = canRun && prereqs.sourceReadable.ok && !prereqs.runnerReady.ok;
  const prerequisiteError = runnerBlocked ? prereqs.runnerReady.detail
    : healthError || (health?.ok === false ? prereqs.sourceReadable.detail : undefined);

  const currentSignature = buildConfigSignature({
    draft:planDraft,
    mode,
    runs: runsRaw,
    studentModel: student,
    concurrency: concurrencyInput,
    algorithm: selectedAlgorithm,
    candidateText,
  });

  // The user can change settings or leave the panel while allocation or /plan is in flight.
  // Retire the request even if the user later restores the exact same inputs.
  const planRequest = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!planRequest.current) return;
    planRequest.current.abort();
    planRequest.current = null;
    setPlanPending(false);
    setActionError('实验设置已变化，请按当前设置重新核对计划。');
  }, [currentSignature, experiment?.exp_id, round, overview?.namespace, canRun]);
  useLayoutEffect(() => () => planRequest.current?.abort(), []);

  const isPlanValid = Boolean(confirmed && confirmed.round === round && confirmed.signature === currentSignature && confirmed.expId === experiment?.exp_id);
  useEffect(() => {
    if (confirmed && confirmed.signature !== currentSignature) setConfirmed(null);
  }, [currentSignature, confirmed]);
  const planInvalidated = Boolean(createdExp && createdExp.signature !== currentSignature && !isPlanValid);

  const algoProblem =
    mode !== 'comparison' && selectedAlgoInfo && !selectedAlgoInfo.compatible
      ? `所选算法「${selectedAlgoInfo.label}」不可用：${selectedAlgoInfo.reason ?? '与当前目标不兼容'}`
      : null;

  const comparisonMissingCandidate = mode === 'comparison' && candidateText.trim().length === 0;
  const canPlan = Boolean(
    source &&
      target &&
      benchmark &&
      prereqs.sourceReadable.ok &&
      prereqs.runnerReady.ok &&
      runsCheck.valid && !unsupportedTrainRuns && (!supportsConfig || validTrainRuns(trainRaw)) &&
      concurrencyCheck.valid &&
      splitCheck.canRunMode &&
      (!algorithmForm || (supportsConfig && !!readConfig(algorithmForm))) &&
      !algoProblem &&
      !comparisonMissingCandidate &&
      canRun &&
      !planPending &&
      !startPending,
  );

  const previewBudget =
    runsCheck.valid && runsCheck.value !== undefined && splitCheck.nonEmpty
      ? computePlannedBudget(
          splitCheck.diagnosticCount,
          splitCheck.holdoutCount,
          runsCheck.value,
          mode,
        )
      : null;

  function updateRuns(next: string) {
    setDraft({ ...draft, runs: next });
    setActionError(null);
  }

  function stepRuns(delta: number) {
    const base = runsCheck.valid && runsCheck.value !== undefined ? runsCheck.value : defaultRuns;
    const clamped = Math.min(50, Math.max(2, base + delta));
    updateRuns(String(clamped));
  }

  function updateAlgorithm(nextAlgo: string) {
    setDraft({ ...draft, algorithm: nextAlgo, algorithmForm:undefined });
    setActionError(null);
  }

  const reserved = reservedExperiment(draft, overview);
  function resolveReusableExpId(): string | undefined {
    if (experiment) return experiment.exp_id;
    if (reserved) return reserved.exp_id;
    if (createdExp && createdExp.signature === currentSignature) {
      return createdExp.exp.exp_id;
    }
    if (draftExpRef.current && draftExpRef.current.signature === currentSignature) {
      return draftExpRef.current.exp.exp_id;
    }
    return undefined;
  }

  async function handleVerifyPlan() {
    if (!canPlan || planRequest.current || planPending || startPending || runsCheck.value === undefined) return;
    const controller = new AbortController();
    planRequest.current = controller;
    setPlanPending(true);
    setActionError(null);

    const existingExpId = resolveReusableExpId();
    const outcome = await runPlanVerification({
      api,
      draft:planDraft, supportsConfig,
      existingExpId,
      canvasId: props.canvasId,
      ...(student ? { models: { student_model: student } } : {}),
      ...(student ? { runtime: { provider: healthStudent?.provider ?? 'custom', model_id: student, ...(healthStudent?.thinking ? { thinking: healthStudent.thinking } : {}) } } : {}),
      round,
      mode,
      runsPerCase: runsCheck.value,
      concurrency: concurrencyCheck.value,
      algorithm: selectedAlgorithm,
      candidateText,
      signature: currentSignature,
      signal: controller.signal,
      onAllocated: id => setDraft(current => ({ ...current, reservedExpId: id })),
    });

    if (controller.signal.aborted || planRequest.current !== controller) return;
    if (outcome.confirmed && mode === 'evolve' && props.canvasId) {
      const {expId, round, plan} = outcome.confirmed;
      try {
        await api(handoffPath(expId, round), {plan_id:plan.plan_id,canvas_id:props.canvasId,concurrency:plan.concurrency}, controller.signal);
      } catch (err) {
        if (controller.signal.aborted || planRequest.current !== controller) return;
        const parsed = extractApiError(err);
        if (!isAmbiguousFailure(parsed)) {
          planRequest.current = null;
          setPlanPending(false);
          setActionError(explainReason(parsed.code, parsed.message));
          if (outcome.experiment) draftExpRef.current = {exp:outcome.experiment, signature:currentSignature};
          return;
        }
        // 仅在回执不明时通过 GET 对账，不重复提交启动。
      }
      if (controller.signal.aborted || planRequest.current !== controller) return;
      setDraft(current => ({...current, planRef:{expId,round,planId:plan.plan_id}}));
    }
    planRequest.current = null;
    setPlanPending(false);
    if (outcome.experiment) {
      draftExpRef.current = { exp: outcome.experiment, signature: currentSignature };
      if (outcome.error) refresh();
    }
    if (outcome.error) {
      setActionError(outcome.error);
      return;
    }
    if (outcome.confirmed) {
      const expToBind =
        outcome.experiment ?? reserved ??
        (draftExpRef.current?.exp.exp_id === outcome.confirmed.expId
          ? draftExpRef.current.exp
          : undefined);
      if (expToBind) {
        setCreatedExp({ exp: expToBind, signature: currentSignature });
        if (experiment?.exp_id !== expToBind.exp_id) {
          bind(expToBind);
          setRound(expToBind.current_round || 1);
          refresh();
        }
      }
      setConfirmed(outcome.confirmed);
    }
  }

  async function handleStartRound() {
    if (!isPlanValid || !confirmed || confirmed.plan.mode === 'evolve' || startPending || planPending || !canRun) return;
    setStartPending(true);
    setActionError(null);

    const outcome = await startVerifiedRound({ api, confirmed });
    setStartPending(false);

    if (!outcome.started) {
      setConfirmed(null);
      setActionError(outcome.error ?? '未能启动验证，请核对后重试。');
      refresh();
      return;
    }
    onStarted(outcome);
  }

  if (followUp && !isPlanValid && !fixed?.runs_per_case) {
    return <div role="status" className="rsi-engine-sub">正在读取本实验的设置…</div>;
  }

  return (
    <div className="rsi-engine-plan">
      {!isPlanValid && <>
      <details className="rsi-engine-prereqs" open={prerequisiteError ? true : undefined}>
        <summary>
          {!prereqs.sourceReadable.ok ? prereqs.sourceReadable.label
            : !canRun ? '当前连接仅可查看实验'
            : runnerBlocked ? prereqs.runnerReady.label
            : readOnlyMode ? `环境已就绪，本轮${readOnlyMode}`
            : permission.ok ? '环境已就绪，写回前需要确认' : '可以运行验证，当前无写回权限'}
        </summary>
        {[
          { key: 'source', title: '来源状态', item: prereqs.sourceReadable },
          { key: 'runner', title: '执行器能力', item: prereqs.runnerReady },
          { key: 'scope', title: '权限范围', item: permission },
        ].map(({ key, title, item }) => (
          <div key={key} className={`rsi-engine-prereq ${item.ok ? 'ready' : 'blocked'}`}>
            <div className="rsi-engine-prereq-title">
              {title} · {item.label}
            </div>
            {item.detail && <div className="rsi-engine-prereq-detail">{item.detail}</div>}
          </div>
        ))}
        {runnerBlocked && (
          <p className="rsi-engine-sub">
            请检查服务端的评测模型和执行器配置。可运行 <code>{(propHost ?? defaultHost) === 'penguin'
              ? 'penguin rsi status --json' : 'uep-rsi status'}</code> 查看本机服务状态，修复后重试。
          </p>
        )}
        {prerequisiteError && (
          <AskPenguinHelp
            host={propHost ?? defaultHost}
            overview={overview}
            operation={runnerBlocked ? '检查实验执行器配置' : '检查来源健康状态'}
            driver={source?.driver}
            sourceId={source?.source_id}
            targetId={target?.target_id}
            error={prerequisiteError}
            retryKind="readonly"
            onRetry={props.onRetryPrerequisites ?? refresh}
            compact
          />
        )}
      </details>

      {(!source || !target || !benchmark) && (
        <div className="rsi-engine-card tint" role="status">
          <p>请先完成以下步骤。</p>
          <div className="rsi-engine-actions-group">
            {!source && (
              <button type="button" className="rsi-engine-btn sm" onClick={() => open('agent')}>
                选择 Agent
              </button>
            )}
            {!target && (
              <button type="button" className="rsi-engine-btn sm" onClick={() => open('skill')}>
                选择 Skill
              </button>
            )}
            {!benchmark && (
              <button type="button" className="rsi-engine-btn sm" onClick={() => open('sessions')}>
                从会话生成题库
              </button>
            )}
          </div>
        </div>
      )}

      <div className="rsi-engine-card">
        {!followUp && <div className="rsi-engine-actions">
          <button type="button" className="rsi-engine-btn" onClick={() => open('skill')}>更改目标</button>
          <button type="button" className="rsi-engine-btn" onClick={() => open('bench')}>更改题库</button>
        </div>}
        {mode === 'evolve' && <>
          <p>由外部 Agent 执行 RSI 优化，沿用当前对话的模型和思考等级。写回前需另行确认。</p>
          <p>被测模型（Student） · {student || '由服务端配置'}</p>
            {healthInfo?.harness_version && <p>Harness 版本 {healthInfo.harness_version}{healthStudent?.thinking ? ` · thinking ${healthStudent.thinking}` : ''}</p>}
          <p>独立测试门禁：均分绝对提升 &gt; 3 个百分点，且证据完整。写回需另行确认。</p>
        </>}
        <dl className="rsi-engine-specs">
          <div className="rsi-engine-spec">
            <dt>当前目标</dt>
            <dd>{target ? `${source ? driverName(source) : target.scope} · ${targetLabel(target.target_id)}` : '未选定'}</dd>
          </div>
          <div className="rsi-engine-spec">
            <dt>题库分组</dt>
            <dd>
              {benchmark
                ? `${benchmark.name} · 训练集 ${splitCheck.diagnosticCount} 题 · 测试集 ${splitCheck.holdoutCount} 题`
                : '未选定'}
              {benchComp?.isSingleRealDraft && <span className="rsi-bench-badge rsi-bench-badge--draft">草稿</span>}
              {benchComp?.syntheticHoldout && <span className="rsi-bench-badge rsi-bench-badge--synth">含合成测试集</span>}
            </dd>
          </div>
        </dl>

        {benchComp?.syntheticHoldout && (
          <div className="rsi-bench-notice" role="status">
            <strong>{benchComp.breakdownLabel}</strong>
            <small>{benchComp.syntheticNotice}</small>
          </div>
        )}

        {benchmark && splitCheck.message && (
          <div className="rsi-engine-alert" role="alert">
            {splitCheck.message}
            {!followUp && splitCheck.errorCode === 'comparison_only' && (
              <>
                {' '}
                <button
                  type="button"
                  className="rsi-engine-btn sm"
                  onClick={() => {
                    setMode('comparison');
                    setActionError(null);
                  }}
                >
                  切换为固定版本复验
                </button>
              </>
            )}
          </div>
        )}

        <div className="rsi-engine-field">
          {followUp ? <>
            <strong>{external && '测试'}每题 {runsRaw} 次 · {mode === 'comparison' ? '固定版本复验' : mode === 'observe' ? '只观测' : '外部 Agent 优化'}
              {mode !== 'comparison' && selectedAlgorithm && ` · ${formatAlgorithmLabel(selectedAlgorithm, fixed?.algorithm_version)}`}
            </strong>
            <span className="rsi-engine-sub">各轮沿用同一套设置。要更改重复次数、模式或算法，请新建实验。</span>
          </> : <>
          {supportsConfig && <>
            <label htmlFor="rsi-train-runs">训练每题重复次数（1–50）</label>
            <input id="rsi-train-runs" className="rsi-engine-input" inputMode="numeric" value={trainRaw}
              onChange={e=>{setDraft({...draft,trainRuns:e.target.value}); setActionError(null);}}/>
            {!validTrainRuns(trainRaw) && <span role="alert">请输入 1 到 50 的整数。</span>}
          </>}
          <label htmlFor="rsi-engine-runs">{external && '测试'}每题重复次数（2–50）</label>
          <div className="rsi-engine-stepper">
            <button
              type="button"
              aria-label="减少每题重复次数"
              disabled={!runsCheck.valid || (runsCheck.value ?? 2) <= 2}
              onClick={() => stepRuns(-1)}
            >
              −
            </button>
            <input
              id="rsi-engine-runs"
              aria-label="每题重复次数"
              inputMode="numeric"
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                stepRuns(event.key === 'ArrowUp' ? 1 : -1);
              }}
              value={runsRaw}
              onChange={(e) => updateRuns(e.target.value)}
            />
            <button
              type="button"
              aria-label="增加每题重复次数"
              disabled={!runsCheck.valid || (runsCheck.value ?? 2) >= 50}
              onClick={() => stepRuns(1)}
            >
              +
            </button>
          </div>
          {!runsCheck.valid && (
            <div className="rsi-engine-alert" role="alert">
              {runsCheck.error}
            </div>
          )}
          </>}
          {unsupportedTrainRuns && <div className="rsi-engine-alert" role="alert">
            当前服务不支持草稿中的训练次数。请切换服务或
            <button type="button" className="rsi-engine-btn sm"
              onClick={() => setDraft({...draft, trainRuns:undefined})}>恢复每题训练 1 次</button>
          </div>}
          {previewBudget && supportsConfig && !algorithmForm && validTrainRuns(trainRaw) && (
            <span className="rsi-engine-sub">
              每个版本训练 {splitCheck.diagnosticCount * trainRuns} 次 · 两组独立测试共 {2 * splitCheck.holdoutCount * runsCheck.value!} 次。总预算请在授权前核对。
            </span>
          )}
          {previewBudget && !supportsConfig && !unsupportedTrainRuns && !algorithmForm && (external ? (
            <span className="rsi-engine-sub">
              训练每题 {trainRuns} 次 · 按一个候选预计计分 {2 * (splitCheck.diagnosticCount * trainRuns + splitCheck.holdoutCount * runsCheck.value!)} 次
            </span>
          ) : (
            <span className="rsi-engine-sub">
              本轮预计计分 {previewBudget.initialTrials} 次
              {previewBudget.retryTrials > 0
                ? ` + 纠错预留 ${previewBudget.retryTrials} 次 = 上限 ${previewBudget.maxTrials} 次`
                : `（固定对照，上限 ${previewBudget.maxTrials} 次）`}
            </span>
          ))}
        </div>

        {section && <p className="rsi-engine-sub">
          只替换选中的分段，评测时加载整个 Skill。
        </p>}
        {!supportsConfig && algorithmForm && <div role="alert" className="rsi-engine-alert">
          当前连接或模式不支持已选算法配置。
          {!followUp && <button type="button" className="rsi-engine-btn sm"
            onClick={() => setDraft({...draft, algorithmForm:undefined})}>移除算法配置</button>}
        </div>}
        {supportsConfig && !followUp && selectedAlgorithm && selectedAlgorithm !== 'default' &&
          <AlgorithmSettings algorithm={selectedAlgorithm} form={draft.algorithmForm}
            change={algorithmForm => { setDraft({...draft, algorithmForm}); setActionError(null); }}/>}
        {algoProblem && <div className="rsi-engine-alert" role="alert">{algoProblem}</div>}
        <details open={followUp && mode === 'comparison' ? true : undefined}>
          <summary style={{ cursor: 'pointer', fontWeight: 500 }}>{followUp
            ? (mode === 'comparison' ? '候选内容与并发设置' : '并发设置')
            : '高级设置（执行方式、优化算法与并发）'}</summary>
          <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
            {!followUp && <>
            <div className="rsi-engine-field">
              <label htmlFor="rsi-engine-mode">执行方式</label>
              <select
                id="rsi-engine-mode"
                className="rsi-engine-select"
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value as VerificationMode);
                  setActionError(null);
                }}
              >
                {verificationPolicy !== 'observe' && (
                  <option value="evolve">外部 Agent 优化（evolve）</option>
                )}
                {verificationPolicy !== 'require_improvement' && (
                  <option value="observe">只观测，不签发写回凭证（observe）</option>
                )}
                <option value="comparison">固定版本复验（只读对照，comparison）</option>
              </select>
            </div>

            {mode !== 'comparison' && (
              <div className="rsi-engine-field">
                <label htmlFor="rsi-engine-algo">优化算法</label>
                <select
                  id="rsi-engine-algo"
                  className="rsi-engine-select"
                  value={selectedAlgorithm ?? ''}
                  onChange={(e) => updateAlgorithm(e.target.value)}
                >
                  {algorithms.length === 0 && <option value="">服务端默认算法</option>}
                  {algorithms.map((item) => (
                    <option
                      key={item.algo.name}
                      value={item.algo.name}
                      disabled={!item.compatible && item.algo.name !== selectedAlgorithm}
                    >
                      {item.label}
                      {item.algo.recommended && item.compatible ? ' · 推荐' : ''}
                      {!item.compatible ? ` · 不兼容 (${item.reason})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
            </>}

            <div className="rsi-engine-field">
              <label htmlFor="rsi-engine-concurrency">评测并发度（可选，1–32）</label>
              <input
                id="rsi-engine-concurrency"
                className="rsi-engine-input"
                placeholder="留空则使用服务端默认值"
                inputMode="numeric"
                value={concurrencyInput}
                onChange={(e) => {
                  setDraft({ ...draft, concurrency: e.target.value });
                  setActionError(null);
                }}
              />
              {!concurrencyCheck.valid && (
                <div className="rsi-engine-alert" role="alert">
                  {concurrencyCheck.error}
                </div>
              )}
            </div>

            {mode === 'comparison' && (
              <div className="rsi-engine-field">
                <label htmlFor="rsi-engine-candidate">{section ? '候选分段内容' : '候选 SKILL.md（固定版本复验必填）'}</label>
                <textarea
                  id="rsi-engine-candidate"
                  className="rsi-engine-textarea"
                  rows={6}
                  placeholder={section ? '仅粘贴这个分段的替换内容' : '粘贴完整的候选 SKILL.md 内容，仅作只读对照，不生成新候选或写回'}
                  value={candidateText}
                  onChange={(e) => {
                    setDraft({ ...draft, candidate: e.target.value });
                    setActionError(null);
                  }}
                />
                {comparisonMissingCandidate && (
                  <span className="rsi-engine-sub">请填写{section ? '候选分段内容' : '完整候选 SKILL.md'}后再核对计划。</span>
                )}
              </div>
            )}
          </div>
        </details>

        <div className="rsi-engine-actions">
          <span className="rsi-engine-sub">
            {mode === 'comparison' ? '只读对照，不使用参考会话'
              : evidenceCount ? `已附带参考会话 ${evidenceCount} 条` : '仅基于训练集诊断'}
          </span>
          <button
            type="button"
            className="rsi-engine-btn primary"
            disabled={!canPlan}
            onClick={() => void handleVerifyPlan()}
          >
            {planPending ? '正在核对计划…' : mode === 'evolve' ? '生成实验 Prompt' : '核对计划'}
          </button>
        </div>
      </div>

      </>}

      {planInvalidated && (
        <div className="rsi-engine-card signal-box" role="status">
          <strong>配置已变更，原计划已失效</strong>
          <span className="rsi-engine-sub">
            请重新点击「核对计划」以生成新的计划编号与预算，之后才能启动第 {round} 轮验证。
          </span>
        </div>
      )}

      {actionError && (
        <div className="rsi-engine-card danger-box" role="alert">
          <strong>无法完成操作</strong>
          <span>{actionError}</span>
          <AskPenguinHelp
            host={propHost ?? defaultHost}
            overview={overview}
            operation={isPlanValid ? '启动验证轮次' : '核对实验计划'}
            driver={source?.driver}
            sourceId={source?.source_id}
            targetId={target?.target_id}
            error={actionError}
            retryKind="confirm"
            onRetry={() => setActionError(null)}
            compact
          />
        </div>
      )}

      {isPlanValid && confirmed && (
        <div className="rsi-engine-card" aria-label="已核对计划预览">
          <div className="rsi-engine-header">
            <h3>第 {confirmed.round} 轮计划已核对</h3>
            <button className="rsi-engine-btn sm" type="button" disabled={startPending}
              onClick={() => setConfirmed(null)}>{followUp ? '返回设置' : '修改设置'}</button>
          </div>

          <dl className="rsi-engine-specs">
            <div className="rsi-engine-spec">
              <dt>目标版本</dt>
              <dd>
                {confirmed.plan.target.scope === 'default' ? '全局' : confirmed.plan.target.scope} · {targetLabel(confirmed.plan.target.target_id)}
                {confirmed.plan.target.version?.digest
                  ? ` · ${String(confirmed.plan.target.version.digest).slice(0, 12)}`
                  : ''}
              </dd>
            </div>
            <div className="rsi-engine-spec">
              <dt>执行环境与模型</dt>
              <dd>
                {[
                  external ? '外部 Agent' : runtime?.runner,
                  external ? student : runtime?.model_id,
                ]
                  .filter(Boolean)
                  .join(' · ') || '默认执行器'}
                {confirmed.plan.concurrency != null && ` · 并发 ${confirmed.plan.concurrency}`}
              </dd>
            </div>
            <div className="rsi-engine-spec">
              <dt>题库拆分</dt>
              <dd>
                {benchmark?.benchmark_id === confirmed.plan.benchmark_id ? benchmark.name : confirmed.plan.benchmark_id} · 训练集 {confirmed.plan.diagnostic} 题 ·{' '}
                {external && confirmed.plan.train_runs_per_case && <>训练每题 {confirmed.plan.train_runs_per_case} 次 · </>}
                测试集 {confirmed.plan.holdout} 题 · {external && '测试'}每题 {confirmed.plan.runs_per_case} 次
              </dd>
            </div>
            <div className="rsi-engine-spec">
              <dt>计分预算与重试</dt>
              <dd>
                {confirmed.plan.trial_budget ? <BudgetReview receipt={confirmed.plan}/> : external ? <>按单个候选估算 {confirmed.plan.max_trials} 次，实际次数取决于算法。<BudgetReview receipt={confirmed.plan}/></> : <>
                本轮计分 {confirmed.plan.max_trials - confirmed.plan.retry_trials} 次
                {confirmed.plan.retry_trials > 0
                  ? ` + 纠错预留 ${confirmed.plan.retry_trials} 次 = 上限 ${confirmed.plan.max_trials} 次`
                  : `（固定复验上限 ${confirmed.plan.max_trials} 次）`}
                {confirmed.plan.max_model_retries > 0
                  ? ` · 模型重试上限 ${confirmed.plan.max_model_retries} 次`
                  : ''}
                </>}
              </dd>
            </div>
            {confirmed.plan.mode !== 'comparison' && confirmed.plan.algorithm && (
              <div className="rsi-engine-spec">
                <dt>优化算法</dt>
                <dd>
                  {formatAlgorithmLabel(
                    confirmed.plan.algorithm,
                    confirmed.plan.algorithm_version,
                  )}
                </dd>
              </div>
            )}
            <div className="rsi-engine-spec">
              <dt>验证模式</dt>
              <dd>
                {confirmed.plan.mode === 'comparison'
                  ? '固定版本复验（只读）'
                  : confirmed.plan.diagnostic_policy === 'observe' || confirmed.plan.mode === 'observe'
                    ? '只观测（不写回）'
                    : '外部 Agent 优化，写回前需确认'}
              </dd>
            </div>
          </dl>

          <details>
            <summary style={{ cursor: 'pointer', fontWeight: 500 }}>查看原始{section ? '分段' : ' SKILL.md '}和计划编号</summary>
            <p className="rsi-engine-sub rsi-engine-mono">计划编号 {confirmed.plan.plan_id}</p>
            <pre className="rsi-engine-pre" style={{ marginTop: 8 }}>
              {confirmed.plan.before}
            </pre>
          </details>

          <div className="rsi-engine-actions">
            <span className="rsi-engine-sub">启动后将在隔离环境评测，不会自动修改原文件。</span>
            <button
              type="button"
              className="rsi-engine-btn primary"
              disabled={confirmed.plan.mode === 'evolve' || !canRun || startPending || planPending}
              onClick={() => void handleStartRound()}
            >
              {startPending
                ? '正在启动…'
                : confirmed.plan.mode === 'comparison'
                  ? `开始第 ${confirmed.round} 轮复验`
                  : confirmed.plan.mode === 'observe' || confirmed.plan.diagnostic_policy === 'observe'
                    ? `开始第 ${confirmed.round} 轮观测`
                    : `开始第 ${confirmed.round} 轮进化`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
