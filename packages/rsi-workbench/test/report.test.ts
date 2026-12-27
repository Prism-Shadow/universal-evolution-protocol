import { describe, expect, it } from 'vitest';
import { computeLineDiff } from '../src/reportDiff';
import {
  buildCaseRows,
  deriveReportStatus,
  detectRolledBackFromVersions,
  extractPermissions,
  findRoundSummary,
  formatRate,
  hasKnownFullRate,
  versionLabel,
} from '../src/reportModel';
import type { CaseVersionColumn, ExperimentDetail, RoundReport, TargetVersionRow } from '../src/reportTypes';

function makeDetail(overrides: Partial<ExperimentDetail> = {}): ExperimentDetail {
  return {
    exp_id: 'exp_001',
    source_id: 'src_local',
    benchmark_id: 'bench_1',
    skill_name: 'skill-a',
    target_id: 'skill-a',
    scope: 'default',
    binding_id: 'bind_1',
    current_round: 1,
    status: 'completed',
    rounds: [
      {
        round: 1,
        status: 'completed',
        gate_status: 'approved',
        candidate_hash: 'hash_cand_123',
        proof_sha256: 'proof_sha_1',
        base_binding: { binding_id: 'bind_1', digest: 'hash_base_000', generation: 1 },
        candidate_binding: { binding_id: 'bind_1', digest: 'hash_cand_123', generation: 2 },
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
    diagnostic: {
      baseline: { score: 0.5 },
      candidate: { score: 0.8 },
    },
    holdout: {
      baseline: { score: 0.6 },
      candidate: { score: 0.85 },
    },
    ...overrides,
  };
}

describe('computeLineDiff', () => {
  it('computes additions, removals, and collapses unchanged context', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n');
    const after = ['a', 'b', 'c', 'D-new', 'e', 'f', 'g', 'h'].join('\n');
    const diff = computeLineDiff(before, after, 1);

    expect(diff.unchanged).toBe(false);
    expect(diff.addedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.lines.some((l) => l.kind === 'remove' && l.text === 'd')).toBe(true);
    expect(diff.lines.some((l) => l.kind === 'add' && l.text === 'D-new')).toBe(true);
    expect(diff.lines.some((l) => l.kind === 'skip')).toBe(true);
  });

  it('detects unchanged inputs', () => {
    const diff = computeLineDiff('line1\nline2\n', 'line1\nline2\n');
    expect(diff.unchanged).toBe(true);
    expect(diff.addedCount).toBe(0);
    expect(diff.removedCount).toBe(0);
  });

  it('falls back safely on huge inputs without OOM', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `old-${i}`).join('\n');
    const after = Array.from({ length: 3000 }, (_, i) => `new-${i}`).join('\n');
    const diff = computeLineDiff(before, after, 1);
    expect(diff.truncated).toBe(true);
    expect(diff.removedCount).toBe(3000);
    expect(diff.addedCount).toBe(3000);
  });
});

describe('extractPermissions', () => {
  it('fails closed when grants are missing or only a project grant is present', () => {
    for (const session of [undefined, {}, {scopes:['project:publish']}, {can_deploy:true}]) {
      expect(extractPermissions(session)).toMatchObject({canDeploy:false, canRollback:false, canRun:false});
    }
  });
  it('treats experiment:read only as summary-only without mutation permissions', () => {
    const perms = extractPermissions({ scopes: ['experiment:read'] });
    expect(perms.canRead).toBe(true);
    expect(perms.canReview).toBe(false);
    expect(perms.canRun).toBe(false);
    expect(perms.canDeploy).toBe(false);
    expect(perms.canOverride).toBe(false);
    expect(perms.canRollback).toBe(false);
  });

  it('grants review and run when experiment:run is present without deploy', () => {
    const perms = extractPermissions({ scopes: ['experiment:read', 'experiment:run'] });
    expect(perms.canReview).toBe(true);
    expect(perms.canRun).toBe(true);
    expect(perms.canDeploy).toBe(false);
    expect(perms.canRollback).toBe(false);
  });

  it('grants deploy, override, and rollback when scoped', () => {
    const perms = extractPermissions({
      scopes: ['experiment:run', 'skills:deploy_approved', 'skills:override', 'skills:rollback'],
    });
    expect(perms.canDeploy).toBe(true);
    expect(perms.canOverride).toBe(true);
    expect(perms.canRollback).toBe(true);
  });
});

describe('deriveReportStatus', () => {
  const version = (attempt: number, mean: number): CaseVersionColumn => ({
    attempt, scores: [mean, mean], source: 'case', failures: [],
    statistics: { count: 2, mean, sample_variance: 0, sample_stddev: 0 },
    mean_delta: attempt ? mean - 55 : null,
  });

  it('counts a holdout loss once across the report, proof summary and repeated scores', () => {
    const loss = { case_id: 'CASE-0002-question', baseline_score: 55, candidate_score: 35 };
    const detail = makeDetail();
    const summary = { ...detail.rounds![0]!, gate_status: 'rejected', regressions: [loss] };
    const report = makeReport({
      gate: 'rejected', selected_attempt: 1, regressions: [{ ...loss, split: 'holdout' }],
      statistics: {
        diagnostic: { planned_cases: 0, versions: [], comparisons: [] },
        holdout: { planned_cases: 1, versions: [], comparisons: [],
          cases: [{ case_id: loss.case_id, versions: [version(0, 55), version(1, 35)] }] },
      },
    });
    const status = deriveReportStatus(detail, report, summary);
    expect(status.holdoutAnswer).toContain('有 1 题退步');
    expect(status.regressionsAnswer).toBe('CASE-0002-question（共 1 题）');
    expect(deriveReportStatus(detail, { ...report, regressions: [{ ...loss, split: 'diagnostic' }] }, summary)
      .regressions.map(r => r.split)).toEqual(['diagnostic', 'holdout']);
  });

  it.each([1, 2])('compares only the selected candidate in attempt %i across summary and rows', selected => {
    const discarded = selected === 1 ? 2 : 1;
    const candidates = [
      version(selected, 75),
      { ...version(discarded, 35), source: 'conflict' as const, findings: [{ label: 'old', kind: 'regression' }] },
    ].sort((a, b) => a.attempt - b.attempt);
    const report = makeReport({
      selected_attempt: selected,
      statistics: {
        holdout: null,
        diagnostic: { planned_cases: 1, versions: [], comparisons: [],
          cases: [{ case_id: 'case', versions: [version(0, 55), ...candidates] }] },
      },
    });
    expect(deriveReportStatus(makeDetail(), report, undefined).regressions).toEqual([]);
    expect(buildCaseRows(report, 'diagnostic')[0]).toMatchObject({
      candidate: { attempt: selected }, otherAttempts: [{ attempt: discarded }],
      isRegressed: false, meanDelta: 20, hasConflict: false, findings: [],
    });
    expect(deriveReportStatus(makeDetail(), { ...report, selected_attempt: discarded }, undefined)
      .regressions).toMatchObject([{ caseId: 'case', delta: -20 }]);
  });

  it('distinguishes completed + inconclusive and never marks ready_apply', () => {
    const detail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'inconclusive',
          gate_reasons: ['target_execution_unconfirmed'],
          candidate_hash: 'hash_cand_123',
          proof_sha256: 'proof_sha_1',
        },
      ],
    });
    const report = makeReport({
      status: 'completed',
      gate: 'inconclusive',
      reasons: ['target_execution_unconfirmed'],
      trial_counts: { recorded: 4, scored: 0, invalid: 0, interrupted: 0, unconfirmed: 4 },
    });
    const status = deriveReportStatus(detail, report, findRoundSummary(detail, 1));
    expect(status.verdictKind).toBe('inconclusive');
    expect(status.holdoutAnswer).toContain('无法确认');
  });

  it('handles expired proof as inconclusive', () => {
    const detail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'hash_cand_123',
          proof_sha256: 'proof_sha_1',
          target_proof_ref: { proof: { expires_at: '2020-01-01T00:00:00.000Z' } },
        },
      ],
    });
    const report = makeReport();
    const status = deriveReportStatus(detail, report, findRoundSummary(detail, 1), undefined, Date.parse('2026-12-25T00:00:00Z'));
    expect(status.proofValid).toBe(false);
    expect(status.verdictKind).toBe('inconclusive');
  });

  it('handles no_change, diagnosis_only, observe, comparison, paused, failed, cancelled', () => {
    const detail = makeDetail();
    const summary = findRoundSummary(detail, 1);

    expect(deriveReportStatus(detail, makeReport({ gate: 'no_change', holdout: { baseline: null, candidate: null } }), summary).verdictKind).toBe('no_change');
    expect(deriveReportStatus(detail, makeReport({ gate: 'diagnosis_only', holdout: { baseline: null, candidate: null } }), summary).verdictKind).toBe('diagnosis_only');
    expect(deriveReportStatus(detail, makeReport({ mode: 'observe', diagnostic_policy: 'observe' }), summary).verdictKind).toBe('observe');
    expect(deriveReportStatus(detail, makeReport({ mode: 'comparison' }), summary).verdictKind).toBe('comparison');
    expect(deriveReportStatus(detail, makeReport({ status: 'paused' }), summary).verdictKind).toBe('paused');
    expect(deriveReportStatus(detail, makeReport({ status: 'failed' }), summary).verdictKind).toBe('failed');
    expect(deriveReportStatus(detail, makeReport({ status: 'cancelled' }), summary).verdictKind).toBe('cancelled');
  });

  it('detects Console rollback via targetVersions even when roundReport.applied is still true', () => {
    const detail = makeDetail({
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'hash_cand_123',
          deployed: { restore_ref: 'ref_1' },
        },
      ],
    });
    const report = makeReport({ applied: true, rolled_back: false });
    const versions: TargetVersionRow[] = [
      { round: 1, status: 'rolled_back', asset_digest: 'hash_cand_123', restore_ref: 'ref_1' },
    ];
    const status = deriveReportStatus(detail, report, findRoundSummary(detail, 1), versions);
    expect(status.isRolledBack).toBe(true);
    expect(status.isApplied).toBe(false);
    expect(status.verdictKind).toBe('rolled_back');
    expect(status.skillState).toBe('rolled_back');
  });

  it('does not contaminate unapplied or other experiments with rolled_back targetVersions or stale replicas', () => {
    // 1. Unapplied round must never be marked rolled_back even when targetVersions has matching exp/round.
    const unappliedDetail = makeDetail();
    const unappliedVersions: TargetVersionRow[] = [
      { exp_id: 'exp_001', round: 1, status: 'rolled_back', asset_digest: 'hash_cand_123', restore_ref: 'ref_x' },
    ];
    expect(
      detectRolledBackFromVersions(findRoundSummary(unappliedDetail, 1), unappliedVersions, undefined, 'exp_001', null),
    ).toBe(false);
    expect(
      deriveReportStatus(unappliedDetail, makeReport(), findRoundSummary(unappliedDetail, 1), unappliedVersions).verdictKind,
    ).toBe('ready_apply');

    // 2. Another experiment's rollback on the same target/round/digest must not taint exp_002.
    const exp2Detail = makeDetail({
      exp_id: 'exp_002',
      target_replica: {
        target_id: 'skill-a',
        scope: 'default',
        binding_id: 'bind_1',
        // Stale replica at generation 1 (<= applied generation 2) must not trigger rollback.
        current_version: { binding_id: 'bind_1', digest: 'hash_base_000', generation: 1 },
      },
      rounds: [
        {
          round: 1,
          status: 'completed',
          gate_status: 'approved',
          candidate_hash: 'hash_cand_123',
          base_binding: { binding_id: 'bind_1', digest: 'hash_base_000', generation: 1 },
          deployed: { restore_ref: 'ref_exp2' },
          write_receipt: {
            restore_ref: 'ref_exp2',
            binding_id: 'bind_1',
            applied_version: { binding_id: 'bind_1', digest: 'hash_cand_123', generation: 2 },
            previous_version: { binding_id: 'bind_1', digest: 'hash_base_000', generation: 1 },
          },
        },
      ],
    });
    const otherExpVersions: TargetVersionRow[] = [
      { exp_id: 'exp_001', round: 1, status: 'rolled_back', asset_digest: 'hash_cand_123', restore_ref: 'ref_exp1' },
    ];
    const exp2Status = deriveReportStatus(
      exp2Detail,
      makeReport({ exp_id: 'exp_002', applied: true }),
      findRoundSummary(exp2Detail, 1),
      otherExpVersions,
    );
    expect(exp2Status.isRolledBack).toBe(false);
    expect(exp2Status.verdictKind).toBe('applied');

    // 3. Matching exp_id + round (without restore_ref on row) DOES detect rollback.
    const sameExpVersions: TargetVersionRow[] = [
      { exp_id: 'exp_002', round: 1, status: 'rolled_back' },
    ];
    expect(
      deriveReportStatus(
        exp2Detail,
        makeReport({ exp_id: 'exp_002', applied: true }),
        findRoundSummary(exp2Detail, 1),
        sameExpVersions,
      ).verdictKind,
    ).toBe('rolled_back');

    // 4. Replica digest match with advanced generation (> applied generation 2) DOES detect rollback.
    const advancedReplicaDetail = makeDetail({
      ...exp2Detail,
      target_replica: {
        target_id: 'skill-a',
        scope: 'default',
        binding_id: 'bind_1',
        current_version: { binding_id: 'bind_1', digest: 'hash_base_000', generation: 3 },
      },
    });
    expect(
      deriveReportStatus(
        advancedReplicaDetail,
        makeReport({ exp_id: 'exp_002', applied: true }),
        findRoundSummary(advancedReplicaDetail, 1),
        [],
      ).verdictKind,
    ).toBe('rolled_back');
  });
});

describe('buildCaseRows & precision formatting', () => {
  it('distinguishes a known zero full rate from ambiguous rounded full scores', () => {
    const stats = { count: 2, mean: 92, sample_variance: 0, sample_stddev: 0, precise: false };
    expect(hasKnownFullRate({ ...stats, perfect: 0, full_rate: 0 })).toBe(true);
    expect(hasKnownFullRate({ ...stats, mean: 100, perfect: null, full_rate: null })).toBe(false);
    expect(versionLabel(0)).toBe('原版');
    expect(versionLabel(1)).toBe('候选 V1');
  });

  it('hides full_rate as 未知 when precise is false and preserves conflict/missing flags', () => {
    expect(formatRate(1, false)).toBe('未知');
    expect(formatRate(0.75, true)).toBe('75%');

    const report = makeReport({
      statistics: {
        diagnostic: { planned_cases: 0, versions: [], comparisons: [] },
        holdout: {
          planned_cases: 2,
          versions: [],
          comparisons: [],
          cases: [
            {
              case_id: 'case_1',
              versions: [
                {
                  attempt: 0,
                  scores: [0.8, 0.8],
                  failures: [],
                  source: 'case',
                  statistics: { count: 2, mean: 0.8, sample_variance: 0, sample_stddev: 0, full_rate: 1, precise: false },
                },
                {
                  attempt: 1,
                  scores: [0.4],
                  failures: ['assertion_failed'],
                  source: 'conflict',
                  statistics: { count: 1, mean: 0.4, sample_variance: null, sample_stddev: null, full_rate: 0, precise: true },
                  mean_delta: -0.4,
                  findings: [{ label: 'missing_check', kind: 'regression' }],
                },
              ],
            },
          ],
        },
      },
    });

    const rows = buildCaseRows(report, 'holdout');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.isRegressed).toBe(true);
    expect(rows[0]?.hasConflict).toBe(true);
    expect(rows[0]?.hasImprecise).toBe(true);
    expect(rows[0]?.findings[0]?.label).toBe('missing_check');
  });

  it('falls back to legacy diagnostic/holdout case arrays when statistics is absent', () => {
    const report = makeReport({
      holdout: {
        baseline: { score: 0.5, cases: [{ case_id: 'c1', score: 0.5, runs: [0.5] }] },
        candidate: { score: 1, cases: [{ case_id: 'c1', score: 1, runs: [1] }] },
      },
    });
    const rows = buildCaseRows(report, 'holdout');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meanDelta).toBe(0.5);
    expect(rows[0]?.isRegressed).toBe(false);
  });
});
