import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Api, Overview, PanelProps } from '../src/contract';
import Delivery from '../src/Delivery';
import {
  exportProofBundle,
  fetchExperimentDetail,
  fetchRoundReport,
  reconcileDeployStatus,
  reconcileRollbackStatus,
  rollbackTargetOrSkill,
  startNextRound,
} from '../src/deliveryClient';
import {
  buildRollbackPayload,
  canRetryWrite,
  checkedWrite,
  classifyWriteError,
  evaluateApplyEligibility,
  evaluateNextRoundGate,
  evaluateRollbackEligibility,
  reconcileRollbackFromState,
  refreshedWrite,
  resolveConfirmationTargetInfo,
  resolveCandidateHash,
  rollbackRetryLabel,
  stableDeployRequestId,
  stableRollbackRequestId,
  writeFailure,
  writeNotice,
} from '../src/deliveryModel';
import { deriveReportStatus, extractPermissions, findRoundSummary } from '../src/reportModel';
import type { ExperimentDetail, RoundReport } from '../src/reportTypes';

function makeOverview(session: Record<string, unknown> = {}): Overview {
  return {
    namespace: 'default',
    sources: [{ source_id: 'src_1', name: 'Local Repo', driver: 'local_fs' }],
    targets: [
      {
        source_id: 'src_1',
        target_id: 'skill-a',
        scope: 'workspace:app',
        binding_id: 'bind_a',
        version: 'v1',
      },
    ],
    benchmarks: [{ benchmark_id: 'bench_1', name: 'Core Bench', diagnostic: 5, holdout: 5 }],
    experiments: [],
    session,
  };
}

function makeDetail(overrides: Partial<ExperimentDetail> = {}): ExperimentDetail {
  return {
    exp_id: 'exp_001',
    source_id: 'src_1',
    benchmark_id: 'bench_1',
    skill_name: 'skill-a',
    target_id: 'skill-a',
    scope: 'workspace:app',
    binding_id: 'bind_a',
    target_replica: {
      target_id: 'skill-a',
      scope: 'workspace:app',
      binding_id: 'bind_a',
      locator: 'skills/skill-a/SKILL.md',
      current_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
    },
    current_round: 1,
    status: 'completed',
    rounds: [
      {
        round: 1,
        status: 'completed',
        gate_status: 'approved',
        candidate_hash: 'cand_digest_222',
        proof_sha256: 'proof_sha_abc',
        base_binding: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
        candidate_binding: { binding_id: 'bind_a', digest: 'cand_digest_222', generation: 2 },
      },
    ],
    ...overrides,
  };
}

function makeReport(overrides: Partial<RoundReport> = {}): RoundReport {
  return {
    exp_id: 'exp_001',
    round: 1,
    status: 'completed',
    runs_per_case: 3,
    gate: 'approved',
    proof_issued: true,
    proof_valid: true,
    before: 'line 1\nline 2\n',
    candidate: 'line 1\nline 2 updated\n',
    diagnostic: { baseline: { score: 0.5 }, candidate: { score: 0.8 } },
    holdout: { baseline: { score: 0.6 }, candidate: { score: 0.9 } },
    ...overrides,
  };
}

describe('evaluateApplyEligibility & pre-apply confirmation metadata', () => {
  it.each(['comparison', 'observe'])('treats a %s experiment as read-only even without the report mode', mode => {
    const detail = makeDetail({ verification_mode: mode });
    const report = makeReport();
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);
    const permissions = extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] });
    expect(status.verdictKind).toBe(mode);
    expect(evaluateApplyEligibility(report, summary, permissions, status).allowed).toBe(false);
  });

  it('allows apply only when approved, holdout tested, proof valid, and skills:deploy_approved granted', () => {
    const detail = makeDetail();
    const report = makeReport();
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);
    const perms = extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] });

    const eligibility = evaluateApplyEligibility(report, summary, perms, status);
    expect(eligibility.allowed).toBe(true);
    expect(eligibility.isReadyToApply).toBe(true);

    const info = resolveConfirmationTargetInfo(detail, makeOverview(), summary, report);
    expect(info.sourceName).toBe('Local Repo');
    expect(info.scope).toBe('workspace:app');
    expect(info.bindingId).toBe('bind_a');
    expect(info.locator).toBe('skills/skill-a/SKILL.md');
    expect(info.baseDigest).toBe('base_digest_1');
    expect(info.candidateDigest).toBe('cand_digest_222');
  });

  it('blocks apply when deploy permission missing, push-only, inconclusive, or missing holdout', () => {
    const detail = makeDetail();
    const report = makeReport();
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);

    const noDeploy = evaluateApplyEligibility(
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run'] }),
      status,
    );
    expect(noDeploy.allowed).toBe(false);
    expect(noDeploy.isReadyToApply).toBe(true);

    const pushDetail = makeDetail({ connection_modes: ['push'] });
    const pushStatus = deriveReportStatus(pushDetail, report, summary);
    const pushApply = evaluateApplyEligibility(
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] }),
      pushStatus,
    );
    expect(pushApply.allowed).toBe(false);
    expect(pushApply.isReadyToApply).toBe(false);

    const inconclusiveReport = makeReport({
      gate: 'inconclusive',
      reasons: ['target_execution_unconfirmed'],
    });
    const inconclusiveStatus = deriveReportStatus(detail, inconclusiveReport, summary);
    const inconclusiveApply = evaluateApplyEligibility(
      inconclusiveReport,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] }),
      inconclusiveStatus,
    );
    expect(inconclusiveApply.allowed).toBe(false);
    expect(inconclusiveApply.isReadyToApply).toBe(false);
  });

  it('never offers a rejected candidate even with override permission', () => {
    const detail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'rejected',
          candidate_hash: 'cand_digest_222',
          proof_sha256: 'proof_sha_abc',
        },
      ],
    });
    const report = makeReport({ gate: 'rejected' });
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);

    const withOverride = evaluateApplyEligibility(
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:override'] }),
      status,
    );
    expect(withOverride.allowed).toBe(false);
    expect(withOverride.canOverride).toBe(false);

    const withoutOverride = evaluateApplyEligibility(
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] }),
      status,
    );
    expect(withoutOverride.canOverride).toBe(false);
  });
});

describe('classifyWriteError & timeout receipt reconciliation', () => {
  const pending = { requestId: 'request-1', expId: 'exp_001', round: 1 };
  const unconfirmed = { outcome: 'not_found_yet', settled: false, message: '没有回执' } as const;

  it.each(['写回', '回滚'] as const)('lets a newer refresh settle %s without enabling a retry', operation => {
    const timeout = { ...pending, ...writeFailure(operation, { status: 504, message: 'timeout' }) };
    const receipt = { settled: true, outcome: 'confirmed', message: '已确认' } as const;
    const checked = checkedWrite(timeout, unconfirmed)!;
    expect(refreshedWrite(checked, receipt)).toBeNull();
    expect(refreshedWrite(checked, { ...receipt, outcome: 'rolled_back' })).toBeNull();
    expect(canRetryWrite(refreshedWrite(checked, unconfirmed)!)).toBe(false);
    expect(refreshedWrite(checked, { ...receipt, outcome: 'conflict_external' })?.phase).toBe('conflict');
    for (const phase of ['confirming', 'submitting', 'error', 'conflict'] as const) {
      const unchanged = { ...pending, phase, lastCheckedAt: null, message: null };
      expect(refreshedWrite(unchanged, receipt)).toBe(unchanged);
    }
  });

  it.each(['写回', '回滚'] as const)('keeps rejected %s attempts blocked after an inconclusive lookup', operation => {
    for (const status of [403, 409, 422]) {
      const failed = { ...pending, ...writeFailure(operation, { status, message: '服务端拦截' }) };
      expect(failed.status).toBe(status);
      const checked = checkedWrite(failed, unconfirmed)!;
      expect(checked).toMatchObject({ status, phase: status === 409 ? 'conflict' : 'error' });
      expect(checked.message).toContain('服务端拦截');
      expect(canRetryWrite(checked)).toBe(false);
    }
  });

  it.each(['写回', '回滚'] as const)('requires a completed read before reconsidering an uncertain %s', operation => {
    const timeout = { ...pending, ...writeFailure(operation, { status: 504, message: 'timed out' }) };
    expect(canRetryWrite(timeout)).toBe(false);
    const checked = checkedWrite(timeout, unconfirmed)!;
    expect(checked).toMatchObject({ status: 504, requestId: 'request-1', phase: 'uncertain' });
    expect(canRetryWrite(checked)).toBe(true);
    expect(canRetryWrite({ ...checked, checkError: { status: 503, message: '查单失败' } })).toBe(false);
    const conflict = checkedWrite(timeout, { outcome: 'conflict_external', settled: true, message: '外部修改' })!;
    expect(canRetryWrite(conflict)).toBe(false);
    expect(canRetryWrite(checkedWrite(conflict, unconfirmed)!)).toBe(false);
    expect(checkedWrite(timeout, { outcome: 'confirmed', settled: true, message: '已确认' })).toBeNull();
    expect(writeFailure(operation, new Error('version_conflict')).status).toBeUndefined();
    expect(writeFailure(operation, new Error('timeout after 500 ms')).status).toBeUndefined();
  });

  it('distinguishes 409 conflicts from uncertain timeouts', () => {
    const conflictErr = Object.assign(new Error('HTTP 409 binding_conflict'), { status: 409 });
    expect(classifyWriteError(conflictErr).kind).toBe('conflict');

    const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
    expect(classifyWriteError(timeoutErr).kind).toBe('uncertain');

    const gatewayErr = Object.assign(new Error('HTTP 504 Gateway Timeout'), { status: 504 });
    expect(classifyWriteError(gatewayErr).kind).toBe('uncertain');
  });

  it('uses deterministic request_id and confirms landed receipt via reconcileDeployStatus', async () => {
    const reqId = stableDeployRequestId('exp_001', 1, 'cand_digest_222');
    expect(reqId).toBe(stableDeployRequestId('exp_001', 1, 'cand_digest_222'));

    const settledDetail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_digest_222',
          deployed: { request_id: reqId, restore_ref: 'ref_99', deployed_at: '2026-12-25T00:00:00Z' },
        },
      ],
    });
    const settledReport = makeReport({ applied: true });

    const api: Api = vi.fn(async (path: string) => {
      if (path === '/experiments/exp_001') return { experiment: settledDetail } as never;
      if (path === '/experiments/exp_001/rounds/1/report') return settledReport as never;
      throw new Error(`Unexpected path: ${path}`);
    });

    const snap = await reconcileDeployStatus(api, 'exp_001', 1, reqId, 'cand_digest_222');
    expect(snap.reconcile.settled).toBe(true);
    expect(snap.reconcile.outcome).toBe('confirmed');
  });

  it('stops retry when reconcileDeployStatus detects external version drift', async () => {
    const reqId = stableDeployRequestId('exp_001', 1, 'cand_digest_222');
    const driftedDetail = makeDetail({
      target_replica: {
        target_id: 'skill-a',
        scope: 'workspace:app',
        binding_id: 'bind_a',
        current_version: { binding_id: 'bind_a', digest: 'external_edit_999', generation: 5 },
      },
    });
    const api: Api = vi.fn(async (path: string) => {
      if (path === '/experiments/exp_001') return { experiment: driftedDetail } as never;
      if (path === '/experiments/exp_001/rounds/1/report') return makeReport({ applied: false }) as never;
      throw new Error(`Unexpected path: ${path}`);
    });

    const snap = await reconcileDeployStatus(api, 'exp_001', 1, reqId, 'cand_digest_222');
    expect(snap.reconcile.settled).toBe(true);
    expect(snap.reconcile.outcome).toBe('conflict_external');
  });

  it.each(['report', 'round'])('honors a later rollback in the %s over a matching deployment receipt', async source => {
    const detail = makeDetail({
      current_round: 2,
      rounds: [{ round: 1, status: source === 'round' ? 'rolled_back' : 'deployed',
        deployed: { request_id: pending.requestId, restore_ref: 'restore-1' } }],
    });
    const report = makeReport({ rolled_back: source === 'report' });
    const api: Api = async path => (path.endsWith('/report') ? report : { experiment: detail }) as never;
    const { reconcile } = await reconcileDeployStatus(api, 'exp_001', 1, pending.requestId, 'cand_digest_222');
    expect(reconcile).toMatchObject({ settled: true, outcome: 'rolled_back' });
    expect(checkedWrite({ ...pending, ...writeFailure('写回', { status: 504 }) }, reconcile)).toBeNull();
    const status = deriveReportStatus(detail, report, findRoundSummary(detail, 1));
    expect(writeNotice('deploy', status, 'old success')).toEqual({ tone: 'warn', message: expect.stringContaining('已回滚') });
    expect(writeNotice('rollback', status).tone).toBe('good');
  });

  it('only reports success when the latest report confirms the action', () => {
    const detail = makeDetail();
    const status = deriveReportStatus(detail, makeReport({ applied: true }), findRoundSummary(detail, 1));
    expect(writeNotice('deploy', status, 'receipt')).toEqual({ tone: 'good', message: 'receipt' });
    expect(writeNotice('replay', status)).toEqual({ tone: 'info', message: expect.stringContaining('未再次写入') });
    expect(writeNotice('replay', { ...status, isRolledBack: true }).message).toContain('已回滚');
    expect(writeNotice('rollback', status).tone).toBe('warn');
    expect(writeNotice('deploy', { ...status, isApplied: false }).tone).toBe('warn');
  });
});

describe('rollback & scope isolation', () => {
  const applied = { binding_id: 'bind_a', digest: 'A', generation: 2 };
  const summary = { round: 1, status: 'completed', write_receipt: {
    binding_id: 'bind_a', restore_ref: 'backup-A', applied_version: applied,
    previous_version: { ...applied, digest: 'original', generation: 1 },
  }};
  function afterRollback(generation = 4) {
    const restored = { ...applied, generation };
    return { ...makeDetail().target_replica!, current_version: restored, last_rollback_receipt: {
      binding_id: 'bind_a', restore_ref: 'backup-B', applied_version: { ...restored },
      previous_version: { ...applied, digest: 'B', generation: generation - 1 },
    }};
  }
  function check(detail: ExperimentDetail) {
    const status = deriveReportStatus(detail, makeReport({ applied: true }), summary);
    return evaluateRollbackEligibility(detail, summary, extractPermissions({ scopes: ['experiment:run', 'skills:rollback'] }), status);
  }

  it('undoes A after B by using the confirmed restored generation and the original backup', () => {
    const detail = makeDetail({ target_replica: afterRollback() });
    const confirmed = check(detail);
    expect(confirmed.allowed).toBe(true);
    expect(buildRollbackPayload(detail, summary, confirmed, '', 'key').body).toMatchObject({
      expected_current: { ...applied, generation: 4 }, restore_ref: 'backup-A', request_id: 'key',
    });
    const changed = makeDetail({ target_replica: afterRollback(6) });
    expect(check(changed).allowed).toBe(true);
    expect(() => buildRollbackPayload(changed, summary, confirmed, '', 'key')).toThrow(/重新确认/);
    expect(check(makeDetail({ target_replica: undefined })).expectedCurrent).toEqual(applied);
  });

  it('rejects live-only changes, cross-binding, stale or malformed rollback receipts', () => {
    const replica = afterRollback();
    const last = replica.last_rollback_receipt;
    const other = { ...replica.current_version, digest: 'other' };
    for (const override of [
      { last_rollback_receipt: undefined }, { scope: 'other' }, { binding_id: 'other' }, { target_id: 'other' },
      { current_version: { ...replica.current_version, generation: 5 } },
      { current_version: { ...replica.current_version, binding_id: 'other' } },
      { current_version: other, last_rollback_receipt: { ...last, applied_version: other } },
      { last_rollback_receipt: { ...last, binding_id: 'other' } },
      { last_rollback_receipt: { ...last, previous_version: { ...last.previous_version, binding_id: 'other' } } },
      { last_rollback_receipt: { ...last, previous_version: { ...last.previous_version, generation: 5 } } },
      { last_rollback_receipt: { ...last, restore_ref: 'backup-A' } },
    ]) {
      const detail = makeDetail({ target_replica: { ...replica, ...override } });
      expect(check(detail).allowed).toBe(false);
      expect(() => buildRollbackPayload(detail, summary, check(detail), '', 'key')).toThrow();
    }
  });

  it('builds unified /sources/:id/targets/rollback payload for scoped targets', async () => {
    const detail = makeDetail({
      target_replica: { ...makeDetail().target_replica!, current_version: { ...applied, digest: 'cand_digest_222' } },
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_digest_222',
          write_receipt: {
            restore_ref: 'restore_ref_1',
            binding_id: 'bind_a',
            applied_version: { binding_id: 'bind_a', digest: 'cand_digest_222', generation: 2 },
            previous_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
          },
        },
      ],
    });
    const report = makeReport({ applied: true });
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);
    const perms = extractPermissions({ scopes: ['experiment:run', 'skills:rollback'] });

    const eligibility = evaluateRollbackEligibility(detail, summary, perms, status);
    expect(eligibility.allowed).toBe(true);
    expect(eligibility.mode).toBe('targets');

    const reqId = stableRollbackRequestId('exp_001', 1, eligibility.restoreRef ?? '');
    const payload = buildRollbackPayload(detail, summary, eligibility, 'revert regression', reqId);
    expect(payload.mode).toBe('targets');
    if (payload.mode === 'targets') {
      expect(payload.body.scope).toBe('workspace:app');
      expect(payload.body.binding_id).toBe('bind_a');
      expect(payload.body.restore_ref).toBe('restore_ref_1');
      expect(payload.body.expected_current.digest).toBe('cand_digest_222');
    }

    const api = vi.fn(async () => ({ rolled_back: true }));
    await rollbackTargetOrSkill(api as Api, 'src_1', eligibility, payload.body);
    expect(api).toHaveBeenCalledWith(
      '/sources/src_1/targets/rollback',
      payload.body,
      undefined,
    );
  });

  it('builds legacy /sources/:id/skills/rollback payload for default Skills with synthesized target identity', async () => {
    const detail = makeDetail({
      target_id: 'skill:skill-a',
      scope: 'default',
      binding_id: 'skill-a',
      target_replica: undefined,
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_hash_legacy',
          deployed: { backup_id: 'bak_42' },
        },
      ],
    });
    const report = makeReport({ applied: true });
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);
    const perms = extractPermissions({ scopes: ['experiment:run', 'skills:rollback'] });

    const eligibility = evaluateRollbackEligibility(detail, summary, perms, status);
    expect(eligibility.allowed).toBe(true);
    expect(eligibility.mode).toBe('skills');

    const payload = buildRollbackPayload(detail, summary, eligibility, '', 'rbk_1');
    expect(payload.mode).toBe('skills');
    if (payload.mode === 'skills') {
      expect(payload.body.backup_id).toBe('bak_42');
      expect(payload.body.expected_current_hashes['skill-a']).toBe('cand_hash_legacy');
    }
  });

  it('routes sectioned skills, non-bind operations, and restore_ref deploys to targets mode without legacy fallback', () => {
    const perms = extractPermissions({ scopes: ['experiment:run', 'skills:rollback'] });
    const report = makeReport({ applied: true });

    const sectionDetail = makeDetail({
      target_id: 'skill:review#rules',
      scope: 'default',
      target_kind: 'skill',
      operation: 'replace_text',
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_sec',
          deployed: { backup_id: 'bak_sec' },
        },
      ],
    });
    const secSummary = findRoundSummary(sectionDetail, 1);
    const secStatus = deriveReportStatus(sectionDetail, report, secSummary);
    const secElig = evaluateRollbackEligibility(sectionDetail, secSummary, perms, secStatus);
    expect(secElig.mode).toBe('targets');
    expect(secElig.allowed).toBe(false);

    const refOnlyDetail = makeDetail({
      target_id: 'skill:review',
      scope: 'default',
      target_kind: 'skill',
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_ref',
          deployed: { restore_ref: 'ref_only_1' },
        },
      ],
    });
    const refSummary = findRoundSummary(refOnlyDetail, 1);
    const refElig = evaluateRollbackEligibility(
      refOnlyDetail,
      refSummary,
      perms,
      deriveReportStatus(refOnlyDetail, report, refSummary),
    );
    expect(refElig.mode).toBe('targets');
    expect(refElig.allowed).toBe(false);

    expect(rollbackRetryLabel('skills')).toBe('重新尝试回滚');
    expect(rollbackRetryLabel('skills')).not.toContain('原请求号');
    expect(rollbackRetryLabel('targets')).toBe('用原请求号重试回滚');
  });

  it('queries targetVersions with scope during rollback reconciliation', async () => {
    const deployedDetail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_digest_222',
          base_binding: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
          write_receipt: {
            restore_ref: 'ref_1',
            binding_id: 'bind_a',
            applied_version: { binding_id: 'bind_a', digest: 'cand_digest_222', generation: 2 },
            previous_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
          },
        },
      ],
    });
    const api: Api = vi.fn(async (path: string) => {
      if (path === '/experiments/exp_001') return { experiment: deployedDetail } as never;
      if (path === '/experiments/exp_001/rounds/1/report') return makeReport({ applied: true }) as never;
      if (path.startsWith('/sources/src_1/targets/skill-a/versions')) {
        return {
          versions: [{ exp_id: 'exp_001', round: 1, status: 'rolled_back', asset_digest: 'cand_digest_222', restore_ref: 'ref_1' }],
        } as never;
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const snap = await reconcileRollbackStatus(api, 'exp_001', 1, 'src_1', 'skill-a', 'workspace:app');
    expect(snap.reconcile.settled).toBe(true);
    expect(snap.reconcile.outcome).toBe('confirmed');
    expect(api).toHaveBeenCalledWith(
      '/sources/src_1/targets/skill-a/versions?scope=workspace%3Aapp',
      undefined,
      undefined,
    );
  });

  it('keeps an unavailable version ledger from enabling a retry without a positive receipt', async () => {
    let rolledBack = false;
    const api: Api = vi.fn(async (path: string) => {
      if (path.endsWith('/report')) return makeReport({ rolled_back: rolledBack }) as never;
      if (path.includes('/versions')) throw Object.assign(new Error('ledger unavailable'), { status: 503 });
      return makeDetail() as never;
    });
    const check = () => reconcileRollbackStatus(api, 'exp_001', 1, 'src_1', 'skill-a', 'workspace:app');
    await expect(check()).rejects.toMatchObject({ status: 503 });
    rolledBack = true;
    await expect(check()).resolves.toMatchObject({ reconcile: { outcome: 'confirmed' } });
  });

  it('rejects cross-experiment targetVersions and stale replica digest during rollback reconciliation', () => {
    const detail = makeDetail({
      exp_id: 'exp_002',
      target_replica: {
        target_id: 'skill-a',
        scope: 'workspace:app',
        binding_id: 'bind_a',
        current_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
      },
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'cand_digest_222',
          base_binding: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
          write_receipt: {
            restore_ref: 'ref_exp2',
            binding_id: 'bind_a',
            applied_version: { binding_id: 'bind_a', digest: 'cand_digest_222', generation: 2 },
            previous_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 1 },
          },
        },
      ],
    });
    const report = makeReport({ exp_id: 'exp_002', applied: true, rolled_back: false });

    // Other experiment's rolled_back row + stale replica (gen 1 <= applied gen 2) -> must NOT confirm.
    const crossExp = reconcileRollbackFromState(detail, report, 1, [
      { exp_id: 'exp_001', round: 1, status: 'rolled_back', restore_ref: 'ref_exp1' },
    ]);
    expect(crossExp.settled).toBe(false);
    expect(crossExp.outcome).toBe('not_found_yet');

    // Replica digest matches baseDigest AND generation > appliedVersion.generation -> confirms.
    const advancedDetail = makeDetail({
      ...detail,
      target_replica: {
        target_id: 'skill-a',
        scope: 'workspace:app',
        binding_id: 'bind_a',
        current_version: { binding_id: 'bind_a', digest: 'base_digest_1', generation: 3 },
      },
    });
    const advanced = reconcileRollbackFromState(advancedDetail, report, 1, []);
    expect(advanced.settled).toBe(true);
    expect(advanced.outcome).toBe('confirmed');
    const changed = { ...advancedDetail, target_replica: {
      ...advancedDetail.target_replica!,
      current_version: { binding_id: 'bind_a', digest: 'external', generation: 3 },
    } };
    expect(reconcileRollbackFromState(changed, report, 1, []).outcome).toBe('conflict_external');
  });
});

describe('next-round gate & bridge POST calls', () => {
  const permsRun = extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] });

  it('blocks next round when running, paused, pending apply, reconciling, historical round, missing data, untested, pending rollback, or project plan', () => {
    const detail = makeDetail();
    const summary = findRoundSummary(detail, 1);
    const readyReport = makeReport();

    // Missing detail or report
    const untestedStatus = deriveReportStatus(null, null, undefined);
    const untestedApply = evaluateApplyEligibility(null, undefined, permsRun, untestedStatus);
    expect(evaluateNextRoundGate(null, null, 1, permsRun, untestedStatus, untestedApply, null).allowed).toBe(false);
    expect(evaluateNextRoundGate(detail, null, 1, permsRun, untestedStatus, untestedApply, null).allowed).toBe(false);

    // Untested status even when detail & report are present
    const draftDetail = makeDetail({
      status: 'draft',
      rounds: [{ round: 1, status: 'draft', gate_status: null }],
    });
    const draftSummary = findRoundSummary(draftDetail, 1);
    const draftReport = makeReport({ status: 'draft', gate: null, holdout: { baseline: null, candidate: null } });
    const draftStatus = deriveReportStatus(draftDetail, draftReport, draftSummary);
    expect(draftStatus.verdictKind).toBe('untested');
    expect(evaluateNextRoundGate(draftDetail, draftReport, 1, permsRun, draftStatus, untestedApply, null).allowed).toBe(false);

    // Pending apply (approved + unapplied)
    const readyStatus = deriveReportStatus(detail, readyReport, summary);
    const readyApply = evaluateApplyEligibility(readyReport, summary, permsRun, readyStatus);
    expect(evaluateNextRoundGate(detail, readyReport, 1, permsRun, readyStatus, readyApply, null).allowed).toBe(false);

    // Running
    const runningReport = makeReport({ status: 'running' });
    const runningStatus = deriveReportStatus(detail, runningReport, summary);
    const noApply = evaluateApplyEligibility(runningReport, summary, permsRun, runningStatus);
    expect(evaluateNextRoundGate(detail, runningReport, 1, permsRun, runningStatus, noApply, null).allowed).toBe(false);

    // Paused
    const pausedReport = makeReport({ status: 'paused' });
    const pausedStatus = deriveReportStatus(detail, pausedReport, summary);
    expect(evaluateNextRoundGate(detail, pausedReport, 1, permsRun, pausedStatus, noApply, null).allowed).toBe(false);

    // Reconciling deploy
    const appliedReport = makeReport({ applied: true });
    const appliedStatus = deriveReportStatus(detail, appliedReport, summary);
    expect(
      evaluateNextRoundGate(detail, appliedReport, 1, permsRun, appliedStatus, noApply, {
        phase: 'reconciling',
        requestId: 'dep-1',
        expId: 'exp_001',
        round: 1,
        candidateHash: 'cand',
        message: null,
        lastCheckedAt: null,
      }).allowed,
    ).toBe(false);

    // Pending rollback in submitting / reconciling / uncertain / conflict
    for (const phase of ['submitting', 'reconciling', 'uncertain', 'conflict'] as const) {
      expect(
        evaluateNextRoundGate(detail, appliedReport, 1, permsRun, appliedStatus, noApply, null, {
          phase,
          requestId: 'rbk-1',
          expId: 'exp_001',
          round: 1,
          restoreRef: 'ref_1',
          mode: 'targets',
          message: null,
          lastCheckedAt: null,
        }).allowed,
      ).toBe(false);
    }

    // Historical round
    const detailRound2 = makeDetail({ current_round: 2 });
    expect(evaluateNextRoundGate(detailRound2, appliedReport, 1, permsRun, appliedStatus, noApply, null).allowed).toBe(false);

    // Dedicated project plan
    const projDetail = makeDetail({ exp_id: 'exp_p_123', project: { id: 'proj_1' } });
    const projGate = evaluateNextRoundGate(projDetail, appliedReport, 1, permsRun, appliedStatus, noApply, null);
    expect(projGate.allowed).toBe(false);
    expect(projGate.isProjectPlan).toBe(true);
  });

  it('allows next round after applied, rolled_back, rejected, no_change, or diagnosis_only', () => {
    const detail = makeDetail();
    const summary = findRoundSummary(detail, 1);

    for (const report of [
      makeReport({ applied: true }),
      makeReport({ rolled_back: true }),
      makeReport({ gate: 'rejected' }),
      makeReport({ gate: 'no_change', holdout: { baseline: null, candidate: null } }),
      makeReport({ gate: 'diagnosis_only', holdout: { baseline: null, candidate: null } }),
    ]) {
      const status = deriveReportStatus(detail, report, summary);
      const apply = evaluateApplyEligibility(report, summary, permsRun, status);
      expect(evaluateNextRoundGate(detail, report, 1, permsRun, status, apply, null).allowed).toBe(true);
    }
  });

  it('rejects mismatched experiments and rounds before showing results or exporting a proof', async () => {
    const wrongExp = vi.fn(async () => ({ experiment: makeDetail({ exp_id: 'exp_other' }) })) as Api;
    await expect(fetchExperimentDetail(wrongExp, 'exp_001')).rejects.toThrow('不匹配');
    await expect(startNextRound(wrongExp, 'exp_001', 1, 'src_1')).rejects.toThrow('不匹配');
    for (const ids of [{ exp_id: 'exp_other', round: 1 }, { exp_id: 'exp_001', round: 2 }]) {
      const api = vi.fn(async () => ids) as Api;
      await expect(fetchRoundReport(api, 'exp_001', 1)).rejects.toThrow('不匹配');
      await expect(exportProofBundle(api, 'exp_001', 1)).rejects.toThrow('不匹配');
    }
  });

  it('binds the next round to the current source and round, leaving proof export unchanged', async () => {
    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/rounds/next')) {
        return { experiment: makeDetail({ current_round: 2 }) };
      }
      return { schema: 'uep.proof_bundle.v1', exp_id: 'exp_001', round: 1 };
    });

    const nextExp = await startNextRound(api as Api, 'exp_001', 1, 'src_1');
    expect(nextExp.current_round).toBe(2);
    expect(api).toHaveBeenCalledWith('/experiments/exp_001/rounds/next', {
      expected_current_round: 1, expected_source_id: 'src_1',
    }, undefined);

    const bundle = await exportProofBundle(api as Api, 'exp_001', 1);
    expect(bundle.schema).toBe('uep.proof_bundle.v1');
    expect(api).toHaveBeenCalledWith('/experiments/exp_001/rounds/1/proof-bundle', {}, undefined);
  });

  it('never falls back to another write on an older server or a stale response', async () => {
    for (const detail of [makeDetail({ current_round: 3 }), makeDetail({ current_round: 2, source_id: 'other' })]) {
      const api = vi.fn(async () => ({ experiment: detail }));
      await expect(startNextRound(api as Api, 'exp_001', 1, 'src_1')).rejects.toThrow('不匹配');
      expect(api).toHaveBeenCalledTimes(1);
    }
    const rejected = vi.fn(async () => { throw Object.assign(new Error('conflict'), { status: 409 }); });
    await expect(startNextRound(rejected, 'exp_001', 1, 'src_1')).rejects.toMatchObject({ status: 409 });
    expect(rejected).toHaveBeenCalledTimes(1);
  });
});

describe('Delivery component SSR smoke check', () => {
  it('renders empty state and summary-only state cleanly without crashing', () => {
    const baseProps: PanelProps = {
      api: vi.fn(async () => ({})) as Api,
      overview: makeOverview({ scopes: ['experiment:read'] }),
      canvasId: 'c1',
      node: 'delivery',
      draft: {},
      setDraft: () => {},
      bind: () => {},
      round: 1,
      setRound: () => {},
      open: () => {},
      refresh: () => {},
    };

    const emptyHtml = renderToStaticMarkup(createElement(Delivery, baseProps));
    expect(emptyHtml).toContain('尚无选中的实验');

    const withExpHtml = renderToStaticMarkup(
      createElement(Delivery, {
        ...baseProps,
        experiment: {
          exp_id: 'exp_001',
          source_id: 'src_1',
          current_round: 1,
          name: 'skill-a',
          status: 'completed',
        },
      }),
    );
    expect(withExpHtml).toContain('只读摘要模式');
    expect(withExpHtml).toContain('独立测试是否通过');

    const withRunPermsHtml = renderToStaticMarkup(
      createElement(Delivery, {
        ...baseProps,
        overview: makeOverview({ scopes: ['experiment:read', 'experiment:run'] }),
        experiment: {
          exp_id: 'exp_001',
          source_id: 'src_1',
          current_round: 1,
          name: 'skill-a',
          status: 'completed',
        },
      }),
    );
    expect(withRunPermsHtml).toMatch(/<button[^>]*disabled=""[^>]*>开启下一轮<\/button>/);
  });
});

it('uses the one-based selected attempt from the server', () => {
  const attempts = [{ score: 90, candidate_hash: 'first' }, { score: 70, candidate_hash: 'second' }];
  expect(resolveCandidateHash(undefined, makeReport({ selected_attempt: 1, attempts }))).toBe('first');
  expect(resolveCandidateHash(undefined, makeReport({ selected_attempt: 2, attempts }))).toBe('second');
});
