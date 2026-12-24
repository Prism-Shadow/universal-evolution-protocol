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
  if (res && typeof res === 'object' && 'experiment' in res && res.experiment) {
    return res.experiment;
  }
  return res as ExperimentDetail;
}

export async function fetchRoundReport(
  api: Api,
  expId: string,
  round: number,
  signal?: AbortSignal,
): Promise<RoundReport> {
  return api<RoundReport>(
    `/experiments/${encodeURIComponent(expId)}/rounds/${round}/report`,
    undefined,
    signal,
  );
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
  return api<Record<string, unknown>>(
    `/experiments/${encodeURIComponent(expId)}/rounds/${round}/proof-bundle`,
    {},
    signal,
  );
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
  signal?: AbortSignal,
): Promise<ExperimentDetail> {
  const res = await api<NextRoundResponse | ExperimentDetail>(
    `/experiments/${encodeURIComponent(expId)}/rounds/next`,
    {},
    signal,
  );
  if (res && typeof res === 'object' && 'experiment' in res && res.experiment) {
    return res.experiment;
  }
  return res as ExperimentDetail;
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
      ? fetchTargetVersions(api, sourceId, targetId, scope, signal).catch(() => ({
          versions: undefined,
        }))
      : Promise.resolve({ versions: undefined }),
  ]);
  const targetVersions = versionsRes.versions;
  const reconcile = reconcileRollbackFromState(detail, report, round, targetVersions);
  return {
    detail,
    report,
    ...(targetVersions !== undefined ? { targetVersions } : {}),
    reconcile,
  };
}
