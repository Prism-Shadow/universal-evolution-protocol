import type { Api } from './contract';
import {
  reconcileDeployFromState,
  reconcileRollbackFromState,
  type ReconcileResult,
} from './deliveryModel';
import type {
  DeployRequestBody,
  DeployResponse,
  LegacySkillRollbackRequestBody,
  NextRoundResponse,
  RollbackEligibility,
  RollbackResponse,
  TargetRollbackRequestBody,
  TargetVersionsResponse,
} from './deliveryTypes';
import type { ExperimentDetail, RoundReport, TargetVersionRow } from './reportTypes';

export async function fetchExperimentDetail(
  api: Api,
  expId: string,
  signal?: AbortSignal,
): Promise<ExperimentDetail> {
  const res = await api<ExperimentDetail | { experiment: ExperimentDetail }>(
    `/experiments/${encodeURIComponent(expId)}`,
    undefined,
    signal,
  );
  const detail = res && 'experiment' in res ? res.experiment : res;
  if (detail?.exp_id !== expId) throw new Error('实验详情与所选实验不匹配，请重新加载。');
  return detail;
}

export async function fetchRoundReport(
  api: Api,
  expId: string,
  round: number,
  signal?: AbortSignal,
): Promise<RoundReport> {
  const report = await api<RoundReport>(
    `/experiments/${encodeURIComponent(expId)}/rounds/${round}/report`,
    undefined,
    signal,
  );
  if (report?.exp_id !== expId || report.round !== round) {
    throw new Error('报告与所选实验或轮次不匹配，请重新加载。');
  }
  return report;
}

export async function fetchTargetVersions(
  api: Api,
  sourceId: string,
  targetId: string,
  scope?: string,
  signal?: AbortSignal,
): Promise<TargetVersionsResponse> {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
  return api<TargetVersionsResponse>(
    `/sources/${encodeURIComponent(sourceId)}/targets/${encodeURIComponent(targetId)}/versions${qs}`,
    undefined,
    signal,
  );
}

export async function deployRound(
  api: Api,
  expId: string,
  round: number,
  body: DeployRequestBody,
  signal?: AbortSignal,
): Promise<DeployResponse> {
  return api<DeployResponse>(
    `/experiments/${encodeURIComponent(expId)}/rounds/${round}/deploy`,
    body,
    signal,
  );
}

export async function exportProofBundle(
  api: Api,
  expId: string,
  round: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const bundle = await api<Record<string, unknown>>(
    `/experiments/${encodeURIComponent(expId)}/rounds/${round}/proof-bundle`,
    {},
    signal,
  );
  if (bundle?.exp_id !== expId || bundle.round !== round) {
    throw new Error('Proof Bundle 与所选实验或轮次不匹配，已停止下载。');
  }
  return bundle;
}

export async function rollbackTargetOrSkill(
  api: Api,
  sourceId: string,
  eligibility: RollbackEligibility,
  body: TargetRollbackRequestBody | LegacySkillRollbackRequestBody,
  signal?: AbortSignal,
): Promise<RollbackResponse> {
  const path =
    eligibility.mode === 'targets'
      ? `/sources/${encodeURIComponent(sourceId)}/targets/rollback`
      : `/sources/${encodeURIComponent(sourceId)}/skills/rollback`;
  return api<RollbackResponse>(path, body, signal);
}

export async function startNextRound(
  api: Api,
  expId: string,
  currentRound: number,
  sourceId: string,
  signal?: AbortSignal,
): Promise<ExperimentDetail> {
  const res = await api<NextRoundResponse | ExperimentDetail>(
    `/experiments/${encodeURIComponent(expId)}/rounds/next`,
    { expected_current_round: currentRound, expected_source_id: sourceId },
    signal,
  );
  const detail = res && 'experiment' in res ? res.experiment : (res as ExperimentDetail);
  if (detail?.exp_id !== expId || detail.source_id !== sourceId || detail.current_round !== currentRound + 1) {
    throw new Error('新轮次与所选实验、来源或轮次不匹配，已停止跳转。');
  }
  return detail;
}

export interface ReconciledSnapshot {
  detail: ExperimentDetail;
  report: RoundReport;
  targetVersions?: TargetVersionRow[];
  reconcile: ReconcileResult;
}

export async function reconcileDeployStatus(
  api: Api,
  expId: string,
  round: number,
  expectedRequestId: string,
  expectedCandidateHash: string,
  signal?: AbortSignal,
): Promise<ReconciledSnapshot> {
  const [detail, report] = await Promise.all([
    fetchExperimentDetail(api, expId, signal),
    fetchRoundReport(api, expId, round, signal),
  ]);
  const reconcile = reconcileDeployFromState(
    detail,
    report,
    round,
    expectedRequestId,
    expectedCandidateHash,
  );
  if (reconcile.outcome === 'confirmed' && (report.gate_policy === 'holdout_mean_gt_3pp_v1' || detail.gate_policy === 'holdout_mean_gt_3pp_v1')) {
    const replica = detail.target_replica!;
    const version = replica.current_version!;
    const expected = `${version.digest}:${version.generation}`;
    const {target} = await api<{target:import('./contract').Target}>(`/sources/${encodeURIComponent(detail.source_id)}/targets/preview`,
      {target_id:replica.target_id, scope:replica.scope, version:expected}, signal);
    if (target?.source_id !== detail.source_id || target.target_id !== replica.target_id || target.scope !== replica.scope ||
        target.version !== expected || (target.binding_id && target.binding_id !== version.binding_id)) {
      return {detail,report,reconcile:{settled:true,outcome:'conflict_external',message:'实时目标与回执不一致，禁止重写。'}};
    }
    reconcile.message = `已写回 · 回读版本 ${expected}`;
  }
  return { detail, report, reconcile };
}

export async function reconcileRollbackStatus(
  api: Api,
  expId: string,
  round: number,
  sourceId: string,
  targetId: string | undefined,
  scope: string | undefined,
  signal?: AbortSignal,
): Promise<ReconciledSnapshot> {
  const [detail, report, versionsRes] = await Promise.all([
    fetchExperimentDetail(api, expId, signal),
    fetchRoundReport(api, expId, round, signal),
    targetId
      ? fetchTargetVersions(api, sourceId, targetId, scope, signal).catch((error: unknown) => ({
          versions: undefined, error,
        }))
      : Promise.resolve({ versions: undefined }),
  ]);
  const targetVersions = versionsRes.versions;
  const reconcile = reconcileRollbackFromState(detail, report, round, targetVersions);
  // A positive receipt is sufficient, but an unavailable ledger is not evidence of absence.
  if (!reconcile.settled && 'error' in versionsRes) throw versionsRes.error;
  return {
    detail,
    report,
    ...(targetVersions !== undefined ? { targetVersions } : {}),
    reconcile,
  };
}
