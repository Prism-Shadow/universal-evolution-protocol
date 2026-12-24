import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Api, Overview, PanelProps } from '../src/contract';
import Engine from '../src/Engine';
import EngineDashboard from '../src/engine-dashboard';
import { parseSession } from '../src/engine-metrics';
import type { VerificationReport } from '../src/engine-types';

function makeOverview(scopes: string[] = ['experiment:read', 'experiment:run', 'skills:deploy_approved']): Overview {
  return {
    namespace: 'ns',
    sources: [{ source_id: 'src_1', name: 'local-codex', driver: 'codex' }],
    targets: [{ source_id: 'src_1', target_id: 'skill:my-skill', scope: 'default', version: 'v1' }],
    benchmarks: [{ benchmark_id: 'bench_1', name: '核心检查集', diagnostic: 4, holdout: 4 }],
    experiments: [],
    session: {
      scopes,
      features: {
        experiment_stages: { auto: true },
        experiment_runtime: { runner: 'codex', model_id: 'gpt-5', available: true },
        verification: { version: 1, diagnostic_policy: 'auto' },
        experiment_algorithms: [
          {
            name: 'skillopt',
            display_name: 'SkillOpt',
            version: '1.0.0',
            recommended: true,
            supported_target_kinds: ['skill'],
            supported_operations: ['bind_artifact'],
            stages: { auto: true },
          },
        ],
      },
    },
  };
}

describe('Engine React component SSR and M2 standalone rendering', () => {
  it('renders A2 plan configuration with 训练集/测试集 terms and inline runs validation', () => {
    const props: PanelProps = {
      api: vi.fn(async () => null) as unknown as Api,
      overview: makeOverview(),
      canvasId: 'c1',
      node: 'engine',
      draft: {
        source: { source_id: 'src_1', name: 'local-codex', driver: 'codex' },
        target: { source_id: 'src_1', target_id: 'skill:my-skill', scope: 'default', version: 'v1' },
        benchmark: { benchmark_id: 'bench_1', name: '核心检查集', diagnostic: 4, holdout: 4 },
        runs: '2.5',
      },
      setDraft: vi.fn(),
      bind: vi.fn(),
      round: 1,
      setRound: vi.fn(),
      open: vi.fn(),
      refresh: vi.fn(),
    };

    const html = renderToStaticMarkup(<Engine {...props} />);
    expect(html).toContain('核心检查集 · 训练集 4 题 · 测试集 4 题');
    expect(html).toContain('每题重复次数必须是整数');
    expect(html).toContain('核对计划');
    expect(html).toContain('只观测，不签发写回凭证');
  });

  it('renders A3 dashboard with KPIs, chart, diff button, and full M2 results without Delivery', () => {
    const report: VerificationReport = {
      exp_id: 'exp_1',
      round: 1,
      run_id: 'run_1',
      status: 'completed',
      gate: 'approved',
      proof_valid: true,
      mode: 'evolve',
      algorithm: 'skillopt',
      algorithm_version: '1.0.0',
      benchmark_id: 'bench_1',
      runs_per_case: 2,
      completed: 32,
      max_trials: 40,
      retry_trials: 8,
      before: '# Old Skill\nline 1',
      candidate: '# New Skill\nline 1\nline 2',
      attempts: [{ score: 100, candidate_hash: 'abc', rationale: '补充边界条件' }],
      trial_counts: { recorded: 33, scored: 32, invalid: 1, interrupted: 0, unconfirmed: 0 },
      trials: [
        { split: 'diagnostic', case_id: 'case-1', side: 'candidate', attempt: 1, status: 'invalid', score: null, failure: 'execution_timeout' },
      ],
      statistics: {
        diagnostic: {
          planned_cases: 4,
          versions: [
            { attempt: 0, complete_cases: 4, scored_trials: 8, summary: { mean: 50, pooled_stddev: 0, full_rate: 0.5, perfect_trials: 4, scored_trials: 8, all_perfect_cases: 1, all_perfect_rate: 0.25, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 } },
            { attempt: 1, complete_cases: 4, scored_trials: 8, summary: { mean: 100, pooled_stddev: 0, full_rate: 1, perfect_trials: 8, scored_trials: 8, all_perfect_cases: 4, all_perfect_rate: 1, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 } },
          ],
          comparisons: [
            {
              attempt: 1,
              paired_cases: 4,
              improved: 3,
              regressed: 0,
              unchanged: 1,
              mean_delta: 50,
              full_rate_delta_pp: 50,
              baseline: { mean: 50, pooled_stddev: 0, full_rate: 0.5, perfect_trials: 4, scored_trials: 8, all_perfect_cases: 1, all_perfect_rate: 0.25, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 },
              candidate: { mean: 100, pooled_stddev: 0, full_rate: 1, perfect_trials: 8, scored_trials: 8, all_perfect_cases: 4, all_perfect_rate: 1, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 },
            },
          ],
          cases: [
            {
              case_id: 'case-1',
              versions: [
                { attempt: 0, scores: [50, 50], failures: [], source: 'case', statistics: { count: 2, mean: 50, sample_variance: 0, sample_stddev: 0, perfect: 0, full_rate: 0, precise: true, all_zero: false } },
                { attempt: 1, scores: [100, 100], failures: [], source: 'case', statistics: { count: 2, mean: 100, sample_variance: 0, sample_stddev: 0, perfect: 2, full_rate: 1, precise: true, all_zero: false }, mean_delta: 50 },
              ],
            },
          ],
        },
        holdout: null,
      },
    };

    const html = renderToStaticMarkup(
      <EngineDashboard
        api={vi.fn(async () => null) as unknown as Api}
        session={parseSession(makeOverview().session)}
        experiment={{ exp_id: 'exp_1', source_id: 'src_1', current_round: 1, status: 'completed' }}
        report={report}
        events={[{ run_id: 'run_1', seq: 1, ts: '2026-01-01T00:00:00Z', event: 'run.completed', stage: 'holdout_eval' }]}
        connectionState="closed"
        observeOnly={false}
        onSync={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(html).toContain('验证通过 · 已达到写回门禁标准');
    expect(html).toContain('稳定通过率');
    expect(html).toContain('极限通过率');
    expect(html).toContain('本版提升');
    expect(html).toContain('+75 pp');
    expect(html).toContain('已完成 · 实际 32 次');
    expect(html).toContain('查看修改');
    expect(html).toContain('存在 1 次非正常试次');
    expect(html).toContain('独立测试集对照');
  });

  it('renders paused controls and observe-only degradation cleanly', () => {
    const pausedReport: VerificationReport = {
      exp_id: 'exp_2',
      round: 1,
      run_id: 'run_2',
      status: 'paused',
      runs_per_case: 2,
      completed: 4,
      max_trials: 40,
      statistics: {
        diagnostic: {
          planned_cases: 4,
          versions: [{ attempt: 0, complete_cases: 2, scored_trials: 4, summary: null }],
          comparisons: [],
        },
        holdout: null,
      },
    };

    const html = renderToStaticMarkup(
      <EngineDashboard
        api={vi.fn(async () => null) as unknown as Api}
        session={parseSession(makeOverview(['experiment:observe', 'experiment:run']).session)}
        experiment={{ exp_id: 'exp_2', source_id: 'src_1', current_round: 1, status: 'paused' }}
        report={pausedReport}
        events={[]}
        connectionState="idle"
        observeOnly={true}
        onSync={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(html).toContain('继续验证');
    expect(html).toContain('结束任务');
    expect(html).toContain('当前权限或进度仅开放分组汇总摘要');
  });
});
