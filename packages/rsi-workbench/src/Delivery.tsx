import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { host as defaultHost } from './client';
import type { PanelProps } from './contract';
import AskPenguinHelp from './AskPenguinHelp';
import { extractErrorDetails } from './sessionTasks';
import { targetLabel } from './skillCatalog';
import { isPlanningRound } from './canvasState';
import { caseTitles, useBenchmarkDetail } from './useBenchmarkDetail';
import {
  deployRound,
  exportProofBundle,
  fetchExperimentDetail,
  fetchRoundReport,
  fetchTargetVersions,
  reconcileDeployStatus,
  reconcileRollbackStatus,
  rollbackTargetOrSkill,
  startNextRound,
} from './deliveryClient';
import {
  buildRollbackPayload,
  canRetryWrite,
  checkedWrite,
  evaluateApplyEligibility,
  evaluateNextRoundGate,
  evaluateRollbackEligibility,
  reconcileDeployFromState,
  reconcileRollbackFromState,
  refreshedWrite,
  resolveConfirmationTargetInfo,
  rollbackRetryLabel,
  sameBindingVersion,
  stableDeployRequestId,
  stableRollbackRequestId,
  writeFailure,
  writeNotice,
} from './deliveryModel';
import type { ConfirmationTargetInfo, PendingDeployState, PendingRollbackState } from './deliveryTypes';
import { computeLineDiff } from './reportDiff';
import {
  buildCaseRows,
  deriveReportStatus,
  explainReason,
  extractPermissions,
  findRoundSummary,
  formatDurationMs,
  formatPpDelta,
  frozenComparison,
  formatRate,
  hasKnownFullRate,
  formatScore,
  formatSignedDelta,
  formatTokens,
  selectedCandidate,
  versionLabel,
} from './reportModel';
import type {
  CaseVersionColumn,
  ExperimentDetail,
  RoundReport,
  SplitReport,
  TargetVersionRow,
} from './reportTypes';
import './report.css';
import './delivery.css';

type ReportTab = 'overview' | 'cases' | 'diff' | 'diagnosis' | 'resources';
type DeliveryError = ReturnType<typeof extractErrorDetails>;
const resourceStage = { diagnostic: '训练集评测', holdout: '测试集评测', diagnose: '诊断问题', propose: '生成候选' };

function formatColumnCell(col: CaseVersionColumn | null): {
  headline: string;
  subline: string;
  badge: string | null;
} {
  if (!col) {
    return { headline: '—', subline: '未记录', badge: '缺失' };
  }
  const stats = col.statistics;
  const meanStr = stats ? formatScore(stats.mean) : '—';
  const stdStr = stats?.sample_stddev != null ? ` ± ${formatScore(stats.sample_stddev)}` : '';
  const fullStr =
    stats != null
      ? ` · 满分率 ${formatRate(stats.full_rate, hasKnownFullRate(stats))}`
      : '';
  const runsStr =
    col.scores.length > 0 ? `单次: ${col.scores.map((s) => formatScore(s)).join(', ')}` : '无单次分';
  const failStr = col.failures.length > 0 ? ` · 失败: ${col.failures.join(', ')}` : '';

  let badge: string | null = null;
  if (col.source === 'conflict') badge = '版本冲突';
  else if (col.source === 'missing') badge = '记录缺失';
  else if (col.source === 'ledger') badge = '台账补全';
  else if (stats && !hasKnownFullRate(stats)) badge = '精度待核';

  return {
    headline: `${meanStr}${stdStr}${fullStr}`,
    subline: `${runsStr}${failStr}`,
    badge,
  };
}

function renderSplitComparisonSummary(
  title: string,
  split: SplitReport | null | undefined,
  legacyBaselineScore: number | null | undefined,
  legacyCandidateScore: number | null | undefined,
  selectedAttempt: number | null | undefined,
  frozenRuns?: number,
) {
  const comparison = frozenRuns !== undefined ? frozenComparison(split, selectedAttempt, frozenRuns)
    : selectedCandidate(split?.comparisons, selectedAttempt);
  if (frozenRuns !== undefined && !comparison) return <div className="rsi-report__section">
    <h4 className="rsi-report__section-title">{title}</h4>暂无完整的冻结候选配对成绩。
  </div>;

  const baseMean = comparison?.baseline?.mean ?? legacyBaselineScore ?? null;
  const candMean = comparison?.candidate?.mean ?? legacyCandidateScore ?? null;
  const meanDelta =
    comparison?.mean_delta ??
    (baseMean != null && candMean != null ? candMean - baseMean : null);

  return (
    <div className="rsi-report__section">
      <h4 className="rsi-report__section-title">{title}</h4>
      {baseMean == null && candMean == null ? (
        <div className="rsi-report__empty">当前轮次暂无该数据集评分。</div>
      ) : (
        <div className="rsi-report__metrics-grid">
          <div className="rsi-report__metric">
            <div className="rsi-report__metric-label">原版均值</div>
            <div className="rsi-report__metric-value">{formatScore(baseMean)}</div>
            <div className="rsi-report__metric-sub">
              {comparison?.baseline
                ? `满分率 ${formatRate(comparison.baseline.full_rate, comparison.baseline.unknown_full_cases === 0)} · 标准差 ${formatScore(comparison.baseline.pooled_stddev)}`
                : '基线参考'}
            </div>
          </div>
          <div className="rsi-report__metric">
            <div className="rsi-report__metric-label">候选均值</div>
            <div className="rsi-report__metric-value">{formatScore(candMean)}</div>
            <div className="rsi-report__metric-sub">
              {comparison?.candidate
                ? `满分率 ${formatRate(comparison.candidate.full_rate, comparison.candidate.unknown_full_cases === 0)} · 标准差 ${formatScore(comparison.candidate.pooled_stddev)}`
                : '候选参考'}
            </div>
          </div>
          <div className="rsi-report__metric">
            <div className="rsi-report__metric-label">均分变化</div>
            <div className="rsi-report__metric-value">{formatSignedDelta(meanDelta)}{frozenRuns !== undefined && ' pp'}</div>
            <div className="rsi-report__metric-sub">
              {frozenRuns !== undefined ? '逐题等权 · 百分制均分变化' : comparison
                ? comparison.full_rate_delta_pp == null ? '当前精度无法判定满分率' : `满分率变化 ${formatPpDelta(comparison.full_rate_delta_pp)}`
                : '单次汇总'}
            </div>
          </div>
          {comparison ? (
            <div className="rsi-report__metric">
              <div className="rsi-report__metric-label">逐题胜负（配对 {comparison.paired_cases} 题）</div>
              <div className="rsi-report__metric-value">
                +{comparison.improved} / -{comparison.regressed}
              </div>
              <div className="rsi-report__metric-sub">持平 {comparison.unchanged} 题</div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function WriteConfirmation({ title, target, busy, onCancel, children }: {
  title: string;
  target: ConfirmationTargetInfo;
  busy: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector<HTMLButtonElement>('[data-cancel]')?.focus({ preventScroll: true });
    return () => modal.close();
  }, []);
  return (
    <dialog ref={dialog} className="rsi-confirm-dialog" aria-labelledby="write-confirmation-title"
      aria-busy={busy} onCancel={event => {
        event.preventDefault();
        if (!busy) onCancel();
      }}>
      <h3 id="write-confirmation-title" className="rsi-confirm-dialog__title">{title}</h3>
      <div className="rsi-confirm-dialog__meta">
        <div>
          <span className="rsi-confirm-dialog__meta-label">目标</span>
          <strong>{targetLabel(target.targetId)}</strong>
        </div>
        <div>
          <span className="rsi-confirm-dialog__meta-label">来源与范围</span>
          <strong>{target.sourceName} · {target.scope === 'default' ? '全局' : target.scope}</strong>
        </div>
        <div className="rsi-confirm-dialog__file">
          <span className="rsi-confirm-dialog__meta-label">文件</span>
          <code>{target.locator}</code>
        </div>
      </div>
      {children}
    </dialog>
  );
}

export default function Delivery(props: PanelProps) {
  // A new selection must never inherit an old report, pending confirmation or download.
  const { experiment } = props;
  const round = props.round || experiment?.current_round || 1;
  const key = JSON.stringify([props.overview.namespace, props.canvasId, experiment?.source_id, experiment?.exp_id, round]);
  return <RoundDelivery key={key} {...props} round={round} />;
}

function RoundDelivery(props: PanelProps) {
  const { api, overview, experiment, round: activeRound, setRound, bind, open, refresh } = props;
  const effectiveHost = props.host ?? defaultHost;
  const expId = experiment?.exp_id ?? null;
  const sourceId = experiment?.source_id;

  const permissions = useMemo(
    () => extractPermissions(overview.session),
    [overview.session],
  );

  const [detail, setDetail] = useState<ExperimentDetail | null>(null);
  const [report, setReport] = useState<RoundReport | null>(null);
  const [targetVersions, setTargetVersions] = useState<TargetVersionRow[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<DeliveryError | null>(null);

  const [activeTab, setActiveTab] = useState<ReportTab>('overview');
  const [caseSplit, setCaseSplit] = useState<'holdout' | 'diagnostic'>('holdout');
  const [showFullContent, setShowFullContent] = useState(false);

  const retained = props.draft.retainedRound === activeRound;
  const write = props.draft.write;
  const activeWrite = write && write.expId === expId && write.round === activeRound ? write : undefined;
  const [deployState, setPendingDeploy] = useState<PendingDeployState | null>(() => activeWrite && !activeWrite.verifiedVersion
    ? {...activeWrite,phase:'uncertain',lastCheckedAt:null,message:'正在核对写入结果，请查询原回执。'} : null);
  const [rollbackState, setPendingRollback] = useState<PendingRollbackState | null>(null);
  // Keep the original failure intact when a newer report read supersedes a lookup.
  const [checking, setChecking] = useState(false);
  const pendingDeploy = checking && deployState
    ? { ...deployState, phase: 'reconciling' as const, checkError: undefined, message: '正在查单核对目标版本与写回凭据…' }
    : deployState;
  const pendingRollback = checking && rollbackState
    ? { ...rollbackState, phase: 'reconciling' as const, checkError: undefined, message: '正在查单核对目标回滚状态…' }
    : rollbackState;
  const [rollbackReason, setRollbackReason] = useState('');
  const [proof, setProof] = useState<{ json: string; url?: string } | null>(null);
  const [proofBusy, setProofBusy] = useState(false);
  const [proofError, setProofError] = useState<DeliveryError | null>(null);
  const [nextRoundBusy, setNextRoundBusy] = useState(false);
  const [nextRoundError, setNextRoundError] = useState<DeliveryError | null>(null);
  const [notice, setNotice] = useState<{ action: 'deploy' | 'rollback' | 'replay'; message?: string } | null>(null);

  const fetchSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const deployButton = useRef<HTMLButtonElement>(null);
  const rollbackButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const revealAfterWrite = useRef(false);
  const submitting = useRef(false);
  const clearWrite = () => props.setDraft(current => current.write?.expId===expId && current.write?.round===activeRound &&
    current.write?.requestId===activeWrite?.requestId && current.write?.verifiedVersion===activeWrite?.verifiedVersion
    ? {...current,write:undefined} : current);
  // Results appear above a long report. Reveal each submission once, without
  // stealing focus or scrolling back on subsequent report refreshes.
  const revealWriteResult = useCallback((banner: HTMLDivElement | null) => {
    if (!banner || !revealAfterWrite.current) return;
    revealAfterWrite.current = false;
    banner.scrollIntoView({ block: 'nearest' });
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      fetchSeqRef.current++;
      fetchAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => () => {
    if (proof?.url) URL.revokeObjectURL(proof.url);
  }, [proof]);

  const loadRoundData = useCallback(
    async (targetExpId: string, targetRound: number) => {
      fetchAbortRef.current?.abort();
      const seq = ++fetchSeqRef.current;
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      setChecking(false);
      setLoading(true);
      setLoadError(null);
      try {
        const expDetail = await fetchExperimentDetail(api, targetExpId, controller.signal);
        if (seq !== fetchSeqRef.current) return;
        if (expDetail.source_id !== sourceId) throw new Error('实验来源与当前画布不匹配，请刷新后重新核对。');
        setDetail(expDetail);

        const roundReport = await fetchRoundReport(api, targetExpId, targetRound, controller.signal);

        if (seq !== fetchSeqRef.current) return;
        setReport(roundReport);

        const replicaTargetId = expDetail.target_replica?.target_id ?? expDetail.target_id;
        const replicaScope = expDetail.target_replica?.scope ?? expDetail.scope;
        let versions: TargetVersionRow[] | undefined;
        if (expDetail.source_id && replicaTargetId) {
          const versionsRes = await fetchTargetVersions(
            api,
            expDetail.source_id,
            replicaTargetId,
            replicaScope,
            controller.signal,
          ).catch(() => ({ versions: undefined }));
          if (seq !== fetchSeqRef.current) return;
          versions = versionsRes.versions;
        }
        setTargetVersions(versions);
        if (roundReport.gate_policy !== 'holdout_mean_gt_3pp_v1') setPendingDeploy(pending => pending && refreshedWrite(pending, reconcileDeployFromState(
          expDetail, roundReport, targetRound, pending.requestId, pending.candidateHash,
        )));
        setPendingRollback(pending => pending && refreshedWrite(pending, reconcileRollbackFromState(
          expDetail, roundReport, targetRound, versions,
        )));
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setReport(null);
        setTargetVersions(undefined);
        setLoadError(extractErrorDetails(err));
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [api, sourceId],
  );

  useEffect(() => {
    if (!expId || !permissions.canRead) return;
    void loadRoundData(expId, activeRound);
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, [expId, activeRound, loadRoundData, props.refreshKey, experiment?.status, permissions.canRead]);

  const benchmark = useBenchmarkDetail(api, permissions.canReview ? detail?.benchmark_id : undefined);
  const titles = useMemo(() => caseTitles(benchmark), [benchmark]);
  const roundSummary = useMemo(
    () => findRoundSummary(detail, activeRound),
    [detail, activeRound],
  );

  const statusView = useMemo(
    () => deriveReportStatus(detail, report, roundSummary, targetVersions),
    [detail, report, roundSummary, targetVersions],
  );

  const applyEligibility = useMemo(
    () => evaluateApplyEligibility(report, roundSummary, permissions, statusView),
    [report, roundSummary, permissions, statusView],
  );

  const rollbackEligibility = useMemo(
    () => evaluateRollbackEligibility(detail, roundSummary, permissions, statusView),
    [detail, roundSummary, permissions, statusView],
  );

  const nextRoundGate = useMemo(
    () =>
      evaluateNextRoundGate(
        detail,
        report,
        activeRound,
        permissions,
        statusView,
        applyEligibility,
        pendingDeploy,
        pendingRollback,
      ),
    [detail, report, activeRound, permissions, statusView, applyEligibility, pendingDeploy, pendingRollback],
  );

  const targetInfo = useMemo(
    () => resolveConfirmationTargetInfo(detail, overview, roundSummary, report),
    [detail, overview, roundSummary, report],
  );

  const diffResult = useMemo(
    () => computeLineDiff(targetInfo.beforeText, targetInfo.candidateText, 2),
    [targetInfo.beforeText, targetInfo.candidateText],
  );

  const caseRows = useMemo(
    () => buildCaseRows(report, caseSplit),
    [report, caseSplit],
  );

  const ready = !loading && !loadError && !nextRoundBusy && report?.round === activeRound && !!detail;
  const needsReadback = report?.gate_policy === 'holdout_mean_gt_3pp_v1' && statusView.isApplied && !activeWrite?.verifiedVersion;
  const canStartWrite = ready && !pendingDeploy && !pendingRollback && !needsReadback;
  const deployMatches = !retained && ready && applyEligibility.allowed && pendingDeploy?.candidateHash === applyEligibility.candidateHash;
  const rollbackMatches = ready && rollbackEligibility.allowed &&
    pendingRollback?.restoreRef === rollbackEligibility.restoreRef && pendingRollback?.mode === rollbackEligibility.mode &&
    sameBindingVersion(pendingRollback.expectedCurrent, rollbackEligibility.expectedCurrent);
  const help = {
    host: effectiveHost, overview,
    driver: detail ? targetInfo.driver : overview.sources.find(s => s.source_id === experiment?.source_id)?.driver,
    sourceId: detail?.source_id ?? experiment?.source_id,
    targetId: detail?.target_id ?? experiment?.target_id ?? targetInfo.targetId,
    boundSessionId: props.boundSessionId,
    onBoundSessionChange: props.onBoundSessionChange,
    compact: true,
  };

  const cancelConfirmation = () => {
    const original = pendingDeploy ? deployButton : rollbackButton;
    if (pendingDeploy) setPendingDeploy(pendingDeploy.lastCheckedAt ? { ...pendingDeploy, phase: 'uncertain' } : null);
    if (pendingRollback) setPendingRollback(pendingRollback.lastCheckedAt ? { ...pendingRollback, phase: 'uncertain' } : null);
    // Closing a native dialog cannot restore a disabled or temporarily unmounted trigger.
    requestAnimationFrame(() => (retryButton.current ?? original.current)?.focus());
  };

  const openApplyConfirm = () => {
    if (retained || !expId || !canStartWrite || !applyEligibility.allowed || !applyEligibility.candidateHash) return;
    setNotice(null);
    setPendingDeploy({
      phase: 'confirming',
      requestId: stableDeployRequestId(expId, activeRound, applyEligibility.candidateHash),
      expId,
      round: activeRound,
      candidateHash: applyEligibility.candidateHash,
      message: null,
      lastCheckedAt: null,
    });
  };

  const executeDeploy = async (state: PendingDeployState) => {
    if (state.phase !== 'confirming' || !deployMatches || submitting.current) return;
    submitting.current=true;
    revealAfterWrite.current = true;
    setPendingDeploy({ ...state, phase: 'submitting', message: null });
    props.setDraft(current => ({...current, write:{expId:state.expId,round:state.round,candidateHash:state.candidateHash,requestId:state.requestId}}));
    try {
      const response=await deployRound(api, state.expId, state.round, {
        candidate_hash: state.candidateHash,
        rollout_stage: 'full',
        request_id: state.requestId,
      });
      if (!mounted.current) return;
      setPendingDeploy({...state,phase:'uncertain',message:'正在核对写入结果…'});
      const receipt=response?.write_receipt;
      await handleReconcileDeploy(response?.push?.already_applied ? undefined : receipt);
    } catch (err) {
      if (mounted.current) setPendingDeploy({ ...state, ...writeFailure('写回', err) });
    } finally { submitting.current=false; }
  };

  const handleReconcileDeploy = async (fresh?:Awaited<ReturnType<typeof deployRound>>['write_receipt']) => {
    if (!pendingDeploy || loading || checking) return;
    const seq = fetchSeqRef.current;
    setChecking(true);
    try {
      const snap = await reconcileDeployStatus(
        api,
        pendingDeploy.expId,
        pendingDeploy.round,
        pendingDeploy.requestId,
        pendingDeploy.candidateHash,
      );
      if (seq !== fetchSeqRef.current) return;
      if (snap.detail.source_id !== sourceId) throw new Error('实验来源与当前画布不匹配，请刷新后重新核对。');
      setLoadError(null);
      setDetail(snap.detail);
      setReport(snap.report);
      setPendingDeploy(checkedWrite(pendingDeploy, snap.reconcile));
      if (snap.reconcile.outcome === 'confirmed' || snap.reconcile.outcome === 'rolled_back') {
        const version = snap.detail.target_replica?.current_version;
        if (snap.reconcile.outcome === 'confirmed' && version && snap.report.gate_policy === 'holdout_mean_gt_3pp_v1') {
          const verifiedVersion = `${version.digest}:${version.generation}`;
          props.setDraft(current => current.write?.requestId===pendingDeploy.requestId && current.write.round===activeRound &&
            current.write.expId===pendingDeploy.expId && current.write.candidateHash===pendingDeploy.candidateHash
            ? {...current,write:{...current.write,verifiedVersion}} : current);
          const applied=findRoundSummary(snap.detail,activeRound);
          if (fresh?.applied_version && !activeWrite && snap.detail.current_round===activeRound &&
              applied?.deployed?.request_id===pendingDeploy.requestId && applied.write_receipt?.restore_ref===fresh.restore_ref &&
              fresh.applied_version.binding_id===version.binding_id && fresh.applied_version.digest===version.digest &&
              fresh.applied_version.generation===version.generation) {
            props.onReadback?.(`Skill 写回并回读成功 · ${version.digest.slice(0,8)}:${version.generation}`,verifiedVersion);
          }
        } else clearWrite();
        setNotice({ action: 'deploy', message: snap.reconcile.message });
        refresh();
      }
    } catch (err) {
      if (seq === fetchSeqRef.current) setPendingDeploy({ ...pendingDeploy, lastCheckedAt: null, checkError: extractErrorDetails(err) });
    } finally {
      if (seq === fetchSeqRef.current) setChecking(false);
    }
  };

  const openRollbackConfirm = () => {
    if (!expId || !canStartWrite || !rollbackEligibility.allowed || !rollbackEligibility.restoreRef) return;
    setNotice(null);
    setRollbackReason('');
    setPendingRollback({
      phase: 'confirming',
      requestId: stableRollbackRequestId(expId, activeRound, rollbackEligibility.restoreRef),
      expId,
      round: activeRound,
      restoreRef: rollbackEligibility.restoreRef,
      mode: rollbackEligibility.mode,
      expectedCurrent: rollbackEligibility.expectedCurrent,
      message: null,
      lastCheckedAt: null,
    });
  };

  const executeRollback = async (state: PendingRollbackState) => {
    if (!detail || state.phase !== 'confirming' || !rollbackMatches) return;
    revealAfterWrite.current = true;
    setPendingRollback({ ...state, phase: 'submitting', message: null });
    try {
      const payload = buildRollbackPayload(
        detail,
        roundSummary,
        { ...rollbackEligibility, expectedCurrent: state.expectedCurrent },
        rollbackReason,
        state.requestId,
      );
      await rollbackTargetOrSkill(api, detail.source_id, rollbackEligibility, payload.body);
      if (!mounted.current) return;
      setPendingRollback(null);
      clearWrite();
      setNotice({ action: 'rollback' });
      await loadRoundData(state.expId, state.round);
      if (mounted.current) refresh();
    } catch (err) {
      if (mounted.current) setPendingRollback({ ...state, ...writeFailure('回滚', err) });
    }
  };

  const handleReconcileRollback = async () => {
    if (!pendingRollback || !detail || loading || checking) return;
    const seq = fetchSeqRef.current;
    setChecking(true);
    try {
      const snap = await reconcileRollbackStatus(
        api,
        pendingRollback.expId,
        pendingRollback.round,
        detail.source_id,
        detail.target_replica?.target_id ?? detail.target_id,
        detail.target_replica?.scope ?? detail.scope,
      );
      if (seq !== fetchSeqRef.current) return;
      if (snap.detail.source_id !== sourceId) throw new Error('实验来源与当前画布不匹配，请刷新后重新核对。');
      setLoadError(null);
      setDetail(snap.detail);
      setReport(snap.report);
      setTargetVersions(snap.targetVersions);
      setPendingRollback(checkedWrite(pendingRollback, snap.reconcile));
      if (snap.reconcile.outcome === 'confirmed') {
        clearWrite();
        setNotice({ action: 'rollback', message: snap.reconcile.message });
        refresh();
      }
    } catch (err) {
      if (seq === fetchSeqRef.current) setPendingRollback({ ...pendingRollback, lastCheckedAt: null, checkError: extractErrorDetails(err) });
    } finally {
      if (seq === fetchSeqRef.current) setChecking(false);
    }
  };

  const proofFilename = `proof-bundle-${expId}-round-${activeRound}.json`;
  const handleExportProofBundle = async () => {
    if (!expId || !ready || proofBusy) return;
    setProofBusy(true);
    setProof(null);
    setProofError(null);
    try {
      const bundle = await exportProofBundle(api, expId, activeRound);
      if (!mounted.current) return;
      const json = JSON.stringify(bundle, null, 2);
      let url: string | undefined;
      try {
        url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = proofFilename;
        anchor.click();
      } catch {
        // Some embedded browsers disallow downloads. Keep the original JSON available.
      }
      setProof({ json, url });
    } catch (err) {
      if (mounted.current) setProofError(extractErrorDetails(err));
    } finally {
      if (mounted.current) setProofBusy(false);
    }
  };

  const handleNextRound = async () => {
    if (!expId || !sourceId || !nextRoundGate.allowed || !canStartWrite) return;
    setNextRoundBusy(true);
    setNextRoundError(null);
    try {
      const nextExp = await startNextRound(api, expId, activeRound, sourceId);
      if (!mounted.current) return;
      bind({
        exp_id: nextExp.exp_id,
        source_id: nextExp.source_id,
        current_round: nextExp.current_round,
        name: nextExp.skill_name ?? experiment?.name ?? nextExp.exp_id,
        status: nextExp.status,
        ...(nextExp.active_run?.run_id ? { run_id: nextExp.active_run.run_id } : {}),
      });
      setRound(nextExp.current_round);
      refresh();
      open('engine');
    } catch (err) {
      if (!mounted.current) return;
      const failure = extractErrorDetails(err);
      if (failure.code === 'round_conflict') failure.message = '轮次已变更，本次请求未创建新轮次。';
      if (failure.code === 'binding_conflict') failure.message = '实验来源已变更，请重新核对连接。';
      setNextRoundError(failure);
      // Older servers may ignore the preconditions. Reconcile with reads only.
      refresh();
      await loadRoundData(expId, activeRound);
    } finally {
      if (mounted.current) setNextRoundBusy(false);
    }
  };

  if (!expId) {
    const missingNode = !props.draft.source ? 'agent' : !props.draft.target ? 'skill' : !props.draft.benchmark ? 'sessions' : null;
    const missingLabel = !props.draft.source
      ? '前往连接 Agent'
      : !props.draft.target
        ? '前往选择优化目标'
        : !props.draft.benchmark
          ? '前往准备测试题库'
          : null;
    return (
      <section className="rsi-delivery">
        <div className="rsi-delivery__banner">
          <div>
            <strong>尚无选中的实验</strong>
            <div className="rsi-delivery__hint">请先在工作台选择或运行一轮优化实验，再查看报告与交付。</div>
          </div>
          <div className="rsi-delivery__action-group">
            {missingNode && missingLabel && (
              <button type="button" className="rsi-delivery__btn" onClick={() => open(missingNode)}>
                {missingLabel}
              </button>
            )}
            <button type="button" className="rsi-delivery__btn" onClick={() => open('engine')}>
              前往运行面板
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (!permissions.canRead) {
    return (
      <section className="rsi-delivery">
        <div className="rsi-delivery__banner rsi-delivery__banner--bad" role="alert">
          <div>
            <strong>无权查看当前实验报告</strong>
            <div className="rsi-delivery__hint">当前会话缺少 experiment:read 权限。</div>
          </div>
        </div>
      </section>
    );
  }

  const roundsList = [...(detail?.rounds ?? [])].sort((a, b) => b.round - a.round);
  const feedback = notice && ready ? writeNotice(notice.action, statusView, notice.message) : null;
  const badgeTone = loadError ? 'bad' : report ? statusView.verdictTone : 'neutral';
  const badgeClass = `rsi-report__badge rsi-report__badge--${badgeTone}`;
  const permBadge = !permissions.canReview
    ? '只读摘要模式'
    : statusView.isComparison || statusView.isObserve || (!permissions.canDeploy && !permissions.canRollback)
      ? '只读评审模式'
      : statusView.isPushOnly
        ? 'Push-only 源（仅导出 Proof Bundle）'
        : '可交付模式';

  return (
    <section className="rsi-delivery" aria-label="报告与交付面板" aria-busy={loading}>
      <header className="rsi-delivery__header">
        <div className="rsi-delivery__title-block">
          <div className="rsi-delivery__eyebrow">
            <span className={badgeClass}>{needsReadback ? '待核对写回回执' : loadError ? '报告加载失败' : report ? statusView.verdictLabel : '正在读取报告…'}</span>
            <span className="rsi-report__badge rsi-report__badge--neutral">{permBadge}</span>
            {detail?.scope && detail.scope !== 'default' ? (
              <span className="rsi-report__badge rsi-report__badge--neutral">
                {detail.scope}
              </span>
            ) : null}
          </div>
          <h2 className="rsi-delivery__title">
            {experiment?.target_id?.includes('#') ? targetLabel(experiment.target_id)
              : experiment?.name ?? detail?.skill_name ?? expId} · 第 {activeRound} 轮
          </h2>
        </div>

        <div className="rsi-delivery__round-bar">
          {roundsList.length > 1 ? (
            <label>
              <span className="rsi-delivery__hint" style={{ marginRight: 6 }}>
                历史轮次
              </span>
              <select
                aria-label="选择历史轮次"
                className="rsi-delivery__select"
                value={activeRound}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setRound(next);
                  if (experiment && isPlanningRound(experiment, next)) open('engine');
                }}
              >
                {roundsList.map((r) => (
                  <option key={r.round} value={r.round}>
                    第 {r.round} 轮
                    {r.status === 'rolled_back' ? '（已回滚）' : r.deployed ? '（已应用）'
                      : experiment && isPlanningRound(experiment, r.round) ? '（查看计划）' : ''}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      </header>

      <p className="rsi-delivery__hint">{props.draft.source?.name} · {props.draft.target?.path ?? targetInfo.locator} · 基线备份 {props.draft.target?.backup_path ?? props.draft.target?.backup_ref ?? '历史记录未提供'}</p>
      {activeWrite?.verifiedVersion && !statusView.isRolledBack && <p role="status">{['已写回',activeWrite.verifiedVersion,roundSummary?.write_receipt?.applied_at,roundSummary?.write_receipt?.restore_ref].filter(value=>value?.trim()).join(' · ')}</p>}
      {loadError ? (
        <div ref={notice ? revealWriteResult : undefined} className="rsi-delivery__banner rsi-delivery__banner--bad" role="alert">
          <div>
            <span>加载报告失败：{loadError.message}</span>
            <AskPenguinHelp
              {...help}
              operation="加载验证报告"
              status={loadError.status}
              error={loadError.message}
              retryKind="readonly"
              onRetry={() => void loadRoundData(expId, activeRound)}
            />
          </div>
          <button
            type="button"
            className="rsi-delivery__btn"
            onClick={() => void loadRoundData(expId, activeRound)}
          >
            重试加载
          </button>
        </div>
      ) : null}

      {feedback ? (
        <div ref={revealWriteResult} className={`rsi-delivery__banner rsi-delivery__banner--${feedback.tone}`} aria-live="polite">
          <span>{feedback.message}</span>
          <button
            type="button"
            className="rsi-delivery__btn rsi-delivery__btn--ghost"
            onClick={() => setNotice(null)}
          >
            关闭
          </button>
        </div>
      ) : null}

      {pendingDeploy &&
      (pendingDeploy.phase === 'uncertain' ||
        pendingDeploy.phase === 'reconciling' ||
        pendingDeploy.phase === 'conflict' ||
        pendingDeploy.phase === 'error') ? (
        <div
          ref={revealWriteResult}
          className={`rsi-delivery__banner ${
            pendingDeploy.phase === 'conflict' ? 'rsi-delivery__banner--bad' : 'rsi-delivery__banner--warn'
          }`}
          role="alert"
        >
          <div>
            <strong>
              {pendingDeploy.phase === 'conflict'
                ? '写回版本冲突'
                : pendingDeploy.phase === 'reconciling'
                  ? '正在核对写回结果'
                  : pendingDeploy.phase === 'uncertain'
                    ? pendingDeploy.lastCheckedAt ? '已查单，写回结果未明' : '写回结果未明（需先查单）'
                    : '写回失败'}
            </strong>
            <div className="rsi-delivery__hint">
              {pendingDeploy.message}
              {pendingDeploy.lastCheckedAt ? `（上次查单：${pendingDeploy.lastCheckedAt}）` : ''}
              {pendingDeploy.checkError && <div>写回查单失败：{pendingDeploy.checkError.message}</div>}
            </div>
            {pendingDeploy.message && !loading && !checking && (
              <AskPenguinHelp
                {...help}
                operation={pendingDeploy.checkError ? '写回查单' : '应用候选 Skill 到目标'}
                status={(pendingDeploy.checkError ?? pendingDeploy).status}
                error={pendingDeploy.checkError?.message ?? pendingDeploy.message}
                retryKind="confirm"
                onRetry={() => {
                  if (pendingDeploy.phase === 'uncertain') return void handleReconcileDeploy();
                  setPendingDeploy(null);
                  void loadRoundData(expId, activeRound);
                }}
              />
            )}
          </div>
          <div className="rsi-delivery__action-group">
            <button
              type="button"
              className="rsi-delivery__btn"
              disabled={loading || checking}
              onClick={() => void handleReconcileDeploy()}
            >
              {pendingDeploy.phase === 'reconciling' ? '查单中…' : '超时查单'}
            </button>
            {report?.gate_policy !== 'holdout_mean_gt_3pp_v1' && canRetryWrite(pendingDeploy) && deployMatches ? (
              <button
                type="button"
                className="rsi-delivery__btn rsi-delivery__btn--warn"
                ref={retryButton}
                onClick={() => setPendingDeploy({ ...pendingDeploy, phase: 'confirming' })}
              >
                用原请求号重试
              </button>
            ) : null}
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--ghost"
              disabled={pendingDeploy.phase === 'reconciling' || !!activeWrite}
              onClick={() => setPendingDeploy(null)}
            >
              关闭提示
            </button>
          </div>
        </div>
      ) : null}

      {pendingRollback &&
      (pendingRollback.phase === 'uncertain' ||
        pendingRollback.phase === 'reconciling' ||
        pendingRollback.phase === 'conflict' ||
        pendingRollback.phase === 'error') ? (
        <div
          ref={revealWriteResult}
          className={`rsi-delivery__banner ${
            pendingRollback.phase === 'conflict' ? 'rsi-delivery__banner--bad' : 'rsi-delivery__banner--warn'
          }`}
          role="alert"
        >
          <div>
            <strong>
              {pendingRollback.phase === 'conflict'
                ? '回滚版本冲突'
                : pendingRollback.phase === 'reconciling'
                  ? '正在查单回滚结果'
                  : pendingRollback.phase === 'error' ? '回滚失败'
                    : pendingRollback.lastCheckedAt ? '已查单，回滚状态待确认' : '回滚结果未明（需先查单）'}
            </strong>
            <div className="rsi-delivery__hint">
              {pendingRollback.message}
              {pendingRollback.lastCheckedAt ? `（上次查单：${pendingRollback.lastCheckedAt}）` : ''}
              {pendingRollback.checkError && <div>回滚查单失败：{pendingRollback.checkError.message}</div>}
            </div>
            {pendingRollback.message && !loading && !checking && (
              <AskPenguinHelp
                {...help}
                operation={pendingRollback.checkError ? '回滚查单' : '回滚 Skill 到上一版本'}
                status={(pendingRollback.checkError ?? pendingRollback).status}
                error={pendingRollback.checkError?.message ?? pendingRollback.message}
                retryKind="confirm"
                onRetry={() => {
                  if (pendingRollback.phase === 'uncertain') return void handleReconcileRollback();
                  setPendingRollback(null);
                  void loadRoundData(expId, activeRound);
                }}
              />
            )}
          </div>
          <div className="rsi-delivery__action-group">
            <button
              type="button"
              className="rsi-delivery__btn"
              disabled={loading || checking}
              onClick={() => void handleReconcileRollback()}
            >
              {pendingRollback.phase === 'reconciling' ? '查单中…' : '回滚查单'}
            </button>
            {canRetryWrite(pendingRollback) && rollbackMatches ? (
              <button
                type="button"
                className="rsi-delivery__btn rsi-delivery__btn--warn"
                ref={retryButton}
                onClick={() => setPendingRollback({ ...pendingRollback, phase: 'confirming' })}
              >
                {rollbackRetryLabel(pendingRollback.mode)}
              </button>
            ) : null}
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--ghost"
              disabled={pendingRollback.phase === 'reconciling'}
              onClick={() => setPendingRollback(null)}
            >
              关闭提示
            </button>
          </div>
        </div>
      ) : null}

      <div className="rsi-report" hidden={!report}>
        <div className="rsi-report__summary-grid">
          <div className="rsi-report__q-card">
            <div className="rsi-report__q-label">独立测试是否通过</div>
            <div className="rsi-report__q-value">{statusView.holdoutAnswer}</div>
          </div>
          <div className="rsi-report__q-card">
            <div className="rsi-report__q-label">哪些题退步了</div>
            <div className="rsi-report__q-value">{statusView.regressionsAnswer}</div>
          </div>
          <div className="rsi-report__q-card">
            <div className="rsi-report__q-label">原 Skill 是否已改变</div>
            <div className="rsi-report__q-value">{statusView.skillStateAnswer}</div>
          </div>
        </div>

        {!permissions.canReview ? (
          <div className="rsi-report__section">
            <h4 className="rsi-report__section-title">只读摘要说明</h4>
            <p style={{ margin: 0 }}>
              当前令牌仅具备 <code>experiment:read</code> 摘要查看权限，已隐藏逐题明细、源码差异及诊断日志；如需完整评审或写回交付，请使用包含{' '}
              <code>experiment:run</code> / <code>skills:deploy_approved</code> 权限的会话。
            </p>
          </div>
        ) : (
          <>
            <nav className="rsi-report__tabs" aria-label="报告详情页签">
              {(
                [
                  ['overview', '总览', '总览'],
                  ['cases', '逐题对照', '逐题'],
                  ['diff', '修改与差异', '差异'],
                  ['diagnosis', '诊断与归因', '归因'],
                  ['resources', '资源用量', '用量'],
                ] as const
              ).map(([tabId, label, short]) => (
                <button
                  key={tabId}
                  type="button"
                  className="rsi-report__tab"
                  aria-pressed={activeTab === tabId}
                  aria-label={label}
                  onClick={() => setActiveTab(tabId)}
                >
                  <span>{label}</span><span className="tab-short">{short}</span>
                </button>
              ))}
            </nav>

            {activeTab === 'overview' ? (
              <div>
                {renderSplitComparisonSummary(
                  '独立测试集',
                  report?.statistics?.holdout,
                  report?.holdout?.baseline?.score ?? roundSummary?.holdout_baseline_score,
                  report?.holdout?.candidate?.score ?? roundSummary?.holdout_candidate_score,
                  report?.selected_attempt,
                  report?.gate_policy === 'holdout_mean_gt_3pp_v1' ? report.runs_per_case : undefined,
                )}
                {renderSplitComparisonSummary(
                  '训练集',
                  report?.statistics?.diagnostic,
                  report?.diagnostic?.baseline?.score ?? roundSummary?.diagnostic_baseline_score,
                  report?.diagnostic?.candidate?.score ?? roundSummary?.diagnostic_candidate_score,
                  report?.selected_attempt,
                  report?.gate_policy === 'holdout_mean_gt_3pp_v1' ? report.runs_per_case : undefined,
                )}

                <div className="rsi-report__section">
                  <h4 className="rsi-report__section-title">验收与运行详情</h4>
                  <div className="rsi-report__metrics-grid">
                    <div className="rsi-report__metric">
                      <div className="rsi-report__metric-label">验收状态</div>
                      <div className="rsi-report__metric-value">{statusView.statusLabel}</div>
                      <div className="rsi-report__metric-sub">
                        验证凭证{statusView.proofIssued ? (statusView.proofValid ? '有效' : '已失效') : '未签发'}
                      </div>
                    </div>
                    <div className="rsi-report__metric">
                      <div className="rsi-report__metric-label">每题重复次数</div>
                      <div className="rsi-report__metric-value">{report?.runs_per_case ?? detail?.runs_per_case ?? '—'}</div>
                      <div className="rsi-report__metric-sub">
                        算法：{report?.algorithm ?? detail?.algorithm ?? '默认'}
                      </div>
                    </div>
                    {report?.trial_counts ? (
                      <div className="rsi-report__metric">
                        <div className="rsi-report__metric-label">评测次数</div>
                        <div className="rsi-report__metric-value">
                          有效 {report.trial_counts.scored} / {report.trial_counts.recorded}
                        </div>
                        <div className="rsi-report__metric-sub">
                          无效 {report.trial_counts.invalid} · 中断 {report.trial_counts.interrupted} · 未确认 {report.trial_counts.unconfirmed}
                        </div>
                      </div>
                    ) : null}
                  </div>
                  {statusView.reasons.length > 0 ? (
                    <ul className="rsi-report__reasons">
                      {statusView.reasons.map((code) => (
                        <li key={code}>{explainReason(code)}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
            ) : null}

            {activeTab === 'cases' ? (
              <div className="rsi-report__section">
                <div className="rsi-delivery__header" style={{ marginBottom: 10 }}>
                  <h4 className="rsi-report__section-title" style={{ margin: 0 }}>
                    逐题明细对照
                  </h4>
                  <div className="rsi-delivery__action-group">
                    <button
                      type="button"
                      className="rsi-report__tab"
                      aria-pressed={caseSplit === 'holdout'}
                      onClick={() => setCaseSplit('holdout')}
                    >
                      独立测试集
                    </button>
                    <button
                      type="button"
                      className="rsi-report__tab"
                      aria-pressed={caseSplit === 'diagnostic'}
                      onClick={() => setCaseSplit('diagnostic')}
                    >
                      训练集
                    </button>
                  </div>
                </div>

                {caseRows.length === 0 ? (
                  <div className="rsi-report__empty">当前数据集暂无逐题记录。</div>
                ) : (
                  <div className="rsi-report__table-wrap">
                    <table className="rsi-report__table">
                      <thead>
                        <tr>
                          <th>题目</th>
                          <th>原版表现</th>
                          <th>候选表现</th>
                          <th>均值变化</th>
                          <th>标记 / 归因</th>
                        </tr>
                      </thead>
                      <tbody>
                        {caseRows.map((row) => {
                          const baseCell = formatColumnCell(row.baseline);
                          const candCell = formatColumnCell(row.candidate);
                          return (
                            <tr
                              key={row.caseId}
                              className={row.isRegressed ? 'rsi-report__row--regressed' : undefined}
                            >
                              <td>
                                <strong className="rsi-report__question" title={row.caseId}>{titles.get(row.caseId) ?? row.caseId}</strong>
                                {row.otherAttempts.length > 0 ? (
                                  <div className="rsi-delivery__hint">
                                    另有 {row.otherAttempts.length} 个候选
                                  </div>
                                ) : null}
                              </td>
                              <td>
                                <div>{baseCell.headline}</div>
                                <div className="rsi-delivery__hint">{baseCell.subline}</div>
                                {baseCell.badge ? (
                                  <span className="rsi-report__badge rsi-report__badge--warn">
                                    {baseCell.badge}
                                  </span>
                                ) : null}
                              </td>
                              <td>
                                <div>{candCell.headline}</div>
                                <div className="rsi-delivery__hint">{candCell.subline}</div>
                                {candCell.badge ? (
                                  <span className="rsi-report__badge rsi-report__badge--warn">
                                    {candCell.badge}
                                  </span>
                                ) : null}
                              </td>
                              <td>
                                <strong>{formatSignedDelta(row.meanDelta)}</strong>
                              </td>
                              <td>
                                {row.isRegressed ? (
                                  <span className="rsi-report__badge rsi-report__badge--bad">退步</span>
                                ) : null}
                                {row.hasConflict ? (
                                  <span className="rsi-report__badge rsi-report__badge--bad">冲突</span>
                                ) : null}
                                {row.hasIncomplete ? (
                                  <span className="rsi-report__badge rsi-report__badge--warn">局部缺失</span>
                                ) : null}
                                {row.hasImprecise ? (
                                  <span className="rsi-report__badge rsi-report__badge--neutral">舍入未知</span>
                                ) : null}
                                {row.findings.map((f, idx) => (
                                  <div key={`${f.label}-${idx}`} className="rsi-delivery__hint">
                                    {f.label}
                                  </div>
                                ))}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}

            {activeTab === 'diff' ? (
              <div className="rsi-report__section">
                <div className="rsi-delivery__header" style={{ marginBottom: 10 }}>
                  <div>
                    <h4 className="rsi-report__section-title" style={{ margin: 0 }}>
                      目标内容差异
                    </h4>
                    <div className="rsi-delivery__hint">
                      {targetInfo.locator} · 新增 {diffResult.addedCount} 行 · 删除 {diffResult.removedCount} 行
                    </div>
                  </div>
                  <button
                    type="button"
                    className="rsi-delivery__btn"
                    onClick={() => setShowFullContent((v) => !v)}
                  >
                    {showFullContent ? '仅看差异片段' : '展开完整前后文'}
                  </button>
                </div>

                {targetInfo.beforeText == null && targetInfo.candidateText == null ? (
                  <div className="rsi-report__empty">当前轮次暂无可对比的文本内容。</div>
                ) : diffResult.unchanged ? (
                  <div className="rsi-report__empty">候选版本与原版内容完全一致，未产生行级改动。</div>
                ) : (
                  <div className="rsi-report__diff" role="region" aria-label="行级差异视图">
                    {diffResult.lines.map((line, index) => (
                      <div
                        key={index}
                        className={`rsi-report__diff-line rsi-report__diff-line--${line.kind}`}
                      >
                        {line.kind === 'skip' ? (
                          <span>{line.text}</span>
                        ) : (
                          <>
                            <span className="rsi-report__diff-ln">{line.beforeLine ?? ''}</span>
                            <span className="rsi-report__diff-ln">{line.afterLine ?? ''}</span>
                            <span>
                              {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                            </span>
                            <span>{line.text}</span>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {showFullContent ? (
                  <div className="rsi-report__two-col" style={{ marginTop: 12 }}>
                    <div>
                      <div className="rsi-report__q-label">原版完整内容</div>
                      <pre className="rsi-report__code">{targetInfo.beforeText ?? '（空）'}</pre>
                    </div>
                    <div>
                      <div className="rsi-report__q-label">候选完整内容</div>
                      <pre className="rsi-report__code">{targetInfo.candidateText ?? '（空）'}</pre>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'diagnosis' ? (
              <div className="rsi-report__section">
                <h4 className="rsi-report__section-title">诊断发现与修复方案</h4>
                {report?.evaluation_failure ? (
                  <div className="rsi-delivery__banner rsi-delivery__banner--bad">
                    <span>
                      执行失败：{report.evaluation_failure.reason}
                      {report.evaluation_failure.case_id ? `（题目 ${report.evaluation_failure.case_id}）` : ''}
                    </span>
                  </div>
                ) : null}

                {(report?.findings?.length ?? 0) === 0 && (report?.repairs?.length ?? 0) === 0 ? (
                  <div className="rsi-report__empty">本轮暂无结构化诊断或修复条目。</div>
                ) : (
                  <div className={report?.findings?.length && report.repairs?.length ? 'rsi-report__two-col' : undefined}>
                    {!!report?.findings?.length && <div>
                      <div className="rsi-report__q-label">关键发现 ({report?.findings?.length ?? 0})</div>
                      {(report?.findings ?? []).map((f, idx) => (
                        <div key={`${f.label}-${idx}`} className="rsi-report__metric" style={{ marginBottom: 8 }}>
                          <strong>{f.label}</strong>
                          <div className="rsi-delivery__hint">{f.evidence_summary}</div>
                          {f.attribution?.hypothesis ? (
                            <div className="rsi-delivery__hint">归因：{f.attribution.hypothesis}</div>
                          ) : null}
                        </div>
                      ))}
                    </div>}
                    {!!report?.repairs?.length && <div>
                      <div className="rsi-report__q-label">修复策略 ({report?.repairs?.length ?? 0})</div>
                      {(report?.repairs ?? []).map((rep, idx) => (
                        <div key={`${rep.cluster_id}-${idx}`} className="rsi-report__metric" style={{ marginBottom: 8 }}>
                          <strong>{rep.cluster_id}</strong>
                          <div>{rep.change}</div>
                          {rep.expected_behavior ? (
                            <div className="rsi-delivery__hint">预期：{rep.expected_behavior}</div>
                          ) : null}
                        </div>
                      ))}
                    </div>}
                  </div>
                )}

                {report?.attempts && report.attempts.length > 0 ? (
                  <div style={{ marginTop: 12 }}>
                    <div className="rsi-report__q-label">候选演化历史</div>
                    <div className="rsi-report__table-wrap">
                      <table className="rsi-report__table">
                        <thead>
                          <tr>
                            <th>版本</th>
                            <th>分数</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.attempts.map((att, idx) => (
                            <tr key={idx}>
                              <td>{versionLabel(idx + 1)}</td>
                              <td>{formatScore(att.score)}</td>
                              <td>{att.rationale ?? att.diagnosis ?? att.reason ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'resources' ? (
              <div className="rsi-report__section">
                <h4 className="rsi-report__section-title">Token 与耗时核算</h4>
                <div className="rsi-report__metrics-grid">
                  <div className="rsi-report__metric">
                    <div className="rsi-report__metric-label">总输入 Token</div>
                    <div className="rsi-report__metric-value">{formatTokens(report?.token_usage?.total?.input)}</div>
                    <div className="rsi-report__metric-sub">
                      缓存命中 {formatTokens(report?.token_usage?.total?.cached_input)}
                    </div>
                  </div>
                  <div className="rsi-report__metric">
                    <div className="rsi-report__metric-label">总输出 Token</div>
                    <div className="rsi-report__metric-value">{formatTokens(report?.token_usage?.total?.output)}</div>
                    <div className="rsi-report__metric-sub">
                      未命中缓存 {formatTokens(report?.token_usage?.total?.uncached_input)}
                    </div>
                  </div>
                  <div className="rsi-report__metric">
                    <div className="rsi-report__metric-label">实际评测</div>
                    <div className="rsi-report__metric-value">
                      {report?.trial_counts?.recorded ?? report?.completed ?? '—'} 次
                    </div>
                    <div className="rsi-report__metric-sub">
                      {report?.trial_counts && `有效计分 ${report.trial_counts.scored} 次 · `}模型重试 {report?.retries?.length ?? 0} 次
                    </div>
                  </div>
                </div>

                {report?.statistics?.resources && report.statistics.resources.length > 0 ? (
                  <div className="rsi-report__table-wrap" style={{ marginTop: 12 }}>
                    <table className="rsi-report__table">
                      <thead>
                        <tr>
                          <th>阶段</th>
                          <th>版本</th>
                          <th>角色</th>
                          <th>输入 / 输出 Token</th>
                          <th>耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.statistics.resources.map((res, idx) => (
                          <tr key={idx}>
                            <td>{resourceStage[res.stage] ?? res.stage}</td>
                            <td>{versionLabel(res.attempt)}</td>
                            <td>{res.grader ? '评分器' : res.stage === 'diagnose' || res.stage === 'propose' ? '优化器' : '执行器'}</td>
                            <td>
                              {formatTokens(res.input)} / {formatTokens(res.output)}
                            </td>
                            <td>{formatDurationMs(res.duration_ms)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      {proofError ? (
        <div className="rsi-delivery__banner rsi-delivery__banner--bad" role="alert">
          <div>
            <span>导出 Proof Bundle 失败：{proofError.message}</span>
            <AskPenguinHelp
              {...help}
              operation="导出 Proof Bundle"
              status={proofError.status}
              error={proofError.message}
              retryKind="readonly"
              onRetry={ready ? () => void handleExportProofBundle() : undefined}
            />
          </div>
        </div>
      ) : null}

      {proof ? (
        <div className="rsi-report__section">
          <div className="rsi-delivery__banner rsi-delivery__banner--info" role="status">
            <span>已生成 Proof Bundle。{proof.url ? '请在浏览器下载列表确认。' : '此环境不支持下载。'}也可展开 JSON 手动保存。</span>
            {proof.url && (
              <a className="rsi-delivery__btn" href={proof.url} download={proofFilename}>重新下载 Proof Bundle</a>
            )}
          </div>
          <details>
            <summary>查看 Proof Bundle JSON</summary>
            <pre className="rsi-report__code">{proof.json}</pre>
          </details>
        </div>
      ) : null}

      {nextRoundError ? (
        <div className="rsi-delivery__banner rsi-delivery__banner--bad" role="alert">
          <div>
            <span>{nextRoundError.code === 'round_conflict' ? nextRoundError.message : `未能确认下一轮创建结果：${nextRoundError.message}`}</span>
            {detail && detail.current_round > activeRound && (
              <div>已查到第 {detail.current_round} 轮，请在历史轮次中查看，无需重复创建。</div>
            )}
            <AskPenguinHelp
              {...help}
              operation="开启下一轮实验"
              status={nextRoundError.status}
              error={nextRoundError.message}
              retryKind="confirm"
              onRetry={() => setNextRoundError(null)}
            />
          </div>
        </div>
      ) : null}

      {!loadError && <footer className="rsi-delivery__actions" aria-label="交付与流转操作">
        <div className="rsi-delivery__action-group">
          {retained && <span role="status">已保留原版</span>}
          {applyEligibility.allowed && !retained && <button type="button" className="rsi-delivery__btn" disabled={!canStartWrite}
            onClick={() => props.setDraft(current => ({...current,retainedRound:activeRound}))}>保留原版</button>}
          {applyEligibility.allowed && !retained ? (
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--primary"
              disabled={!canStartWrite}
              ref={deployButton}
              onClick={openApplyConfirm}
            >
              应用到目标（需确认）
            </button>
          ) : null}

          {statusView.proofIssued || roundSummary?.proof_sha256 ? (
            <button
              type="button"
              className="rsi-delivery__btn"
              disabled={proofBusy || !ready}
              onClick={() => void handleExportProofBundle()}
            >
              {proofBusy ? '生成中…' : '导出 Proof Bundle'}
            </button>
          ) : null}

          {rollbackEligibility.allowed ? (
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--danger"
              disabled={!canStartWrite}
              ref={rollbackButton}
              onClick={openRollbackConfirm}
            >
              回滚到上一版本
            </button>
          ) : null}

          {statusView.isApplied && !statusView.isRolledBack && rollbackEligibility.reason && (
            <span className="rsi-delivery__hint">{rollbackEligibility.reason}</span>
          )}
          {!applyEligibility.allowed && applyEligibility.reason ? (
            <span className="rsi-delivery__hint">{applyEligibility.reason}</span>
          ) : null}
        </div>

        <div className="rsi-delivery__action-group">
          {nextRoundGate.isProjectPlan ? (
            <button
              type="button"
              className="rsi-delivery__btn"
              onClick={() => open('engine')}
            >
              新建下一轮计划
            </button>
          ) : (
            <button
              type="button"
              className="rsi-delivery__btn"
              disabled={!nextRoundGate.allowed || !canStartWrite}
              title={nextRoundGate.reason ?? undefined}
              onClick={() => void handleNextRound()}
            >
              {nextRoundBusy ? '创建中…' : '开启下一轮'}
            </button>
          )}
          {!nextRoundGate.allowed && nextRoundGate.reason ? (
            <span className="rsi-delivery__hint">{nextRoundGate.reason}</span>
          ) : null}
        </div>
      </footer>}

      {pendingDeploy && (pendingDeploy.phase === 'confirming' || pendingDeploy.phase === 'submitting') ? (
        <WriteConfirmation title="确认应用新版 Skill" target={targetInfo}
          busy={pendingDeploy.phase === 'submitting'} onCancel={cancelConfirmation}>
          <p className="rsi-confirm-dialog__description">
            {targetInfo.targetId.includes('#') ? '只写入所选分段。' : '将更新整个 Skill。'}
            新增 {diffResult.addedCount} 行，删除 {diffResult.removedCount} 行。写入前会保留恢复点。
          </p>
          <div className="rsi-report__diff" style={{ maxHeight: 220, overflowY: 'auto' }}>
            {diffResult.lines.slice(0, 80).map((line, index) => (
              <div
                key={index}
                className={`rsi-report__diff-line rsi-report__diff-line--${line.kind}`}
              >
                {line.kind === 'skip' ? (
                  <span>{line.text}</span>
                ) : (
                  <>
                    <span className="rsi-report__diff-ln">{line.beforeLine ?? ''}</span>
                    <span className="rsi-report__diff-ln">{line.afterLine ?? ''}</span>
                    <span>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
                    <span>{line.text}</span>
                  </>
                )}
              </div>
            ))}
          </div>

          {diffResult.lines.length > 80 && <p className="rsi-delivery__hint">仅预览前 80 行，完整内容可在“修改与差异”中查看。</p>}
          <details className="rsi-confirm-dialog__technical">
            <summary>版本与请求信息</summary>
            <div>来源 {targetInfo.driver} · {targetInfo.scope} · {targetInfo.bindingId}</div>
            <div>原版 {targetInfo.baseDigest ?? '—'}（版本 {targetInfo.baseGeneration ?? '—'}）</div>
            <div>候选 {pendingDeploy.candidateHash}</div>
            <div>请求号 {pendingDeploy.requestId}</div>
          </details>
          {pendingDeploy.message ? (
            <div className="rsi-delivery__banner rsi-delivery__banner--bad" role="alert">
              <span>{pendingDeploy.message}</span>
            </div>
          ) : null}

          <div className="rsi-confirm-dialog__footer">
            <button
              type="button"
              data-cancel className="rsi-delivery__btn rsi-delivery__btn--ghost"
              disabled={pendingDeploy.phase === 'submitting'}
              onClick={cancelConfirmation}
            >
              取消
            </button>
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--primary"
              disabled={pendingDeploy.phase === 'submitting' || !deployMatches}
              onClick={() => void executeDeploy(pendingDeploy)}
            >
              {pendingDeploy.phase === 'submitting' ? '核对版本 → 写入 → 回读确认' : '确认写回 Skill'}
            </button>
          </div>
        </WriteConfirmation>
      ) : null}

      {pendingRollback && (pendingRollback.phase === 'confirming' || pendingRollback.phase === 'submitting') ? (
        <WriteConfirmation title="回滚到应用前的版本" target={targetInfo}
          busy={pendingRollback.phase === 'submitting'} onCancel={cancelConfirmation}>
          <p className="rsi-confirm-dialog__description">
            将恢复第 {pendingRollback.round} 轮写入前的文件。如果文件已有其他更改，回滚会停止。
          </p>
          {ready && !rollbackMatches && <p role="alert">回滚条件已变化，请取消并重新核对目标版本。</p>}
          <details className="rsi-confirm-dialog__technical">
            <summary>恢复点与请求信息</summary>
            <div>来源 {targetInfo.driver} · {targetInfo.scope} · {targetInfo.bindingId}</div>
            <div>恢复点 {pendingRollback.restoreRef}</div>
            <div>回滚通道 {pendingRollback.mode === 'targets' ? 'targets/rollback' : 'skills/rollback'}</div>
            {pendingRollback.mode === 'targets' ? <div>请求号 {pendingRollback.requestId}</div> : null}
          </details>
          <div className="rsi-confirm-dialog__field">
            <label htmlFor="rsi-rollback-reason" className="rsi-report__q-label">
              回滚原因（可选）
            </label>
            <textarea
              id="rsi-rollback-reason"
              className="rsi-confirm-dialog__input"
              value={rollbackReason}
              onChange={(e) => setRollbackReason(e.target.value)}
              placeholder="说明这次回滚的原因"
              disabled={pendingRollback.phase === 'submitting'}
            />
          </div>

          <div className="rsi-confirm-dialog__footer">
            <button
              type="button"
              data-cancel className="rsi-delivery__btn rsi-delivery__btn--ghost"
              disabled={pendingRollback.phase === 'submitting'}
              onClick={cancelConfirmation}
            >
              取消
            </button>
            <button
              type="button"
              className="rsi-delivery__btn rsi-delivery__btn--danger"
              disabled={pendingRollback.phase === 'submitting' || !rollbackMatches}
              onClick={() => void executeRollback(pendingRollback)}
            >
              {pendingRollback.phase === 'submitting' ? '回滚中…' : '确认回滚'}
            </button>
          </div>
        </WriteConfirmation>
      ) : null}
    </section>
  );
}
