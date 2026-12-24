import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Api, Overview, PanelProps } from '../src/contract';
import Delivery from '../src/Delivery';
import {
  exportProofBundle,
  reconcileDeployStatus,
  reconcileRollbackStatus,
  rollbackTargetOrSkill,
  startNextRound,
} from '../src/deliveryClient';
import {
  buildRollbackPayload,
  classifyWriteError,
  evaluateApplyEligibility,
  evaluateNextRoundGate,
  evaluateRollbackEligibility,
  resolveConfirmationTargetInfo,
  resolveCandidateHash,
  stableDeployRequestId,
  stableRollbackRequestId,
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
  it('allows apply only when approved, holdout tested, proof valid, and skills:deploy_approved granted', () => {
    const detail = makeDetail();
    const report = makeReport();
    const summary = findRoundSummary(detail, 1);
    const status = deriveReportStatus(detail, report, summary);
    const perms = extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] });

    const eligibility = evaluateApplyEligibility(detail, report, summary, perms, status);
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
      detail,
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
      pushDetail,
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
      detail,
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
      detail,
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:override'] }),
      status,
    );
    expect(withOverride.allowed).toBe(false);
    expect(withOverride.canOverride).toBe(false);

    const withoutOverride = evaluateApplyEligibility(
      detail,
      report,
      summary,
      extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] }),
      status,
    );
    expect(withoutOverride.canOverride).toBe(false);
  });
});

describe('classifyWriteError & timeout receipt reconciliation', () => {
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
});

describe('rollback & scope isolation', () => {
  it('builds unified /sources/:id/targets/rollback payload for scoped targets', async () => {
    const detail = makeDetail({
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

  it('queries targetVersions with scope during rollback reconciliation', async () => {
    const api: Api = vi.fn(async (path: string) => {
      if (path === '/experiments/exp_001') return { experiment: makeDetail() } as never;
      if (path === '/experiments/exp_001/rounds/1/report') return makeReport({ applied: true }) as never;
      if (path.startsWith('/sources/src_1/targets/skill-a/versions')) {
        return {
          versions: [{ round: 1, status: 'rolled_back', asset_digest: 'cand_digest_222' }],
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
});

describe('next-round gate & bridge POST calls', () => {
  const permsRun = extractPermissions({ scopes: ['experiment:run', 'skills:deploy_approved'] });

  it('blocks next round when running, paused, pending apply, reconciling, historical round, or project plan', () => {
    const detail = makeDetail();
    const summary = findRoundSummary(detail, 1);

    // Pending apply (approved + unapplied)
    const readyStatus = deriveReportStatus(detail, makeReport(), summary);
    const readyApply = evaluateApplyEligibility(detail, makeReport(), summary, permsRun, readyStatus);
    expect(evaluateNextRoundGate(detail, 1, permsRun, readyStatus, readyApply, null).allowed).toBe(false);

    // Running
    const runningStatus = deriveReportStatus(detail, makeReport({ status: 'running' }), summary);
    const noApply = evaluateApplyEligibility(detail, makeReport({ status: 'running' }), summary, permsRun, runningStatus);
    expect(evaluateNextRoundGate(detail, 1, permsRun, runningStatus, noApply, null).allowed).toBe(false);

    // Paused
    const pausedStatus = deriveReportStatus(detail, makeReport({ status: 'paused' }), summary);
    expect(evaluateNextRoundGate(detail, 1, permsRun, pausedStatus, noApply, null).allowed).toBe(false);

    // Reconciling
    const appliedStatus = deriveReportStatus(detail, makeReport({ applied: true }), summary);
    expect(
      evaluateNextRoundGate(detail, 1, permsRun, appliedStatus, noApply, {
        phase: 'reconciling',
        requestId: 'dep-1',
        expId: 'exp_001',
        round: 1,
        candidateHash: 'cand',
        message: null,
        lastCheckedAt: null,
      }).allowed,
    ).toBe(false);

    // Historical round
    const detailRound2 = makeDetail({ current_round: 2 });
    expect(evaluateNextRoundGate(detailRound2, 1, permsRun, appliedStatus, noApply, null).allowed).toBe(false);

    // Dedicated project plan
    const projDetail = makeDetail({ exp_id: 'exp_p_123', project: { id: 'proj_1' } });
    const projGate = evaluateNextRoundGate(projDetail, 1, permsRun, appliedStatus, noApply, null);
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
      const apply = evaluateApplyEligibility(detail, report, summary, permsRun, status);
      expect(evaluateNextRoundGate(detail, 1, permsRun, status, apply, null).allowed).toBe(true);
    }
  });

  it('sends POST with {} body for startNextRound and exportProofBundle', async () => {
    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/rounds/next')) {
        return { experiment: makeDetail({ current_round: 2 }) };
      }
      return { schema: 'uep.proof_bundle.v1' };
    });

    const nextExp = await startNextRound(api as Api, 'exp_001');
    expect(nextExp.current_round).toBe(2);
    expect(api).toHaveBeenCalledWith('/experiments/exp_001/rounds/next', {}, undefined);

    const bundle = await exportProofBundle(api as Api, 'exp_001', 1);
    expect(bundle.schema).toBe('uep.proof_bundle.v1');
    expect(api).toHaveBeenCalledWith('/experiments/exp_001/rounds/1/proof-bundle', {}, undefined);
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
  });
});

it('uses the one-based selected attempt from the server', () => {
  const attempts = [{ score: 90, candidate_hash: 'first' }, { score: 70, candidate_hash: 'second' }];
  expect(resolveCandidateHash(undefined, makeReport({ selected_attempt: 1, attempts }))).toBe('first');
  expect(resolveCandidateHash(undefined, makeReport({ selected_attempt: 2, attempts }))).toBe('second');
});
