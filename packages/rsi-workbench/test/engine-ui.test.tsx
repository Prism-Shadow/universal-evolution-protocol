import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Api, Overview, PanelProps } from '../src/contract';
import Engine from '../src/Engine';
import { PanelHost } from '../src/canvasPanel';
import EngineDashboard from '../src/engine-dashboard';
import EnginePlan from '../src/engine-plan';
import { computeDashboardMetrics, parseSession } from '../src/engine-metrics';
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
  it.each([undefined, '2'])('defaults external testing to three runs and preserves an explicit choice (%s)', runs => {
    const { sources, targets, benchmarks, session } = makeOverview();
    const parsed = parseSession(session);
    parsed.features.execution = 'external';
    parsed.features.experiment_runtime = {
      student_model: 'chosen-student', model_id: 'obsolete-model', optimizer_model_id: 'obsolete-optimizer',
    };
    const html = renderToStaticMarkup(<EnginePlan
      api={vi.fn()} session={parsed} draft={{ runs }} setDraft={vi.fn()}
      source={sources[0]} target={targets[0]} benchmark={benchmarks[0]} benchmarkDetail={null}
      health={{ ok: true }} healthError={null} round={1} experimentDetail={null}
      bind={vi.fn()} setRound={vi.fn()} onStarted={vi.fn()} refresh={vi.fn()} open={vi.fn()}
    />);
    expect(html).toContain('外部 Agent');
    expect(html).toContain('chosen-student');
    expect(html).not.toMatch(/教师模型|obsolete-|纠错预留/);
    expect(html).toContain(`value="${runs ?? '3'}"`);
    expect(html).toContain(`按一个候选预计计分 ${runs ? 24 : 32} 次`);
  });

  it('keeps a saved training count explicit and avoids a single-candidate estimate on configurable servers', () => {
    const { sources, targets, benchmarks, session } = makeOverview();
    const parsed = parseSession(session);
    parsed.features.execution = 'external';
    const preview = () => renderToStaticMarkup(<EnginePlan
      api={vi.fn()} session={parsed} draft={{trainRuns:'2'}} setDraft={vi.fn()}
      source={sources[0]} target={targets[0]} benchmark={benchmarks[0]} benchmarkDetail={null}
      health={{ok:true}} healthError={null} round={1} experimentDetail={null}
      bind={vi.fn()} setRound={vi.fn()} onStarted={vi.fn()} refresh={vi.fn()} open={vi.fn()}
    />);
    expect(preview()).toContain('当前服务不支持草稿中的训练次数');
    parsed.features.algorithm_config = {version:1};
    const html = preview();
    expect(html).toContain('每个版本训练 8 次');
    expect(html).not.toContain('按一个候选预计计分');
  });

  it.each(['penguin', 'browser'] as const)('shows actionable runner diagnostics before planning in %s', host => {
    const overview = makeOverview();
    const { sources, targets, benchmarks } = overview;
    const session = parseSession({
      ...overview.session,
      features: {
        verification: { version: 1 },
        experiment_stages: { auto: false },
        experiment_algorithms: [{ name: 'default', stages: { auto: false } }],
      },
    });
    overview.session = { ...session, project_id: 'p', agent_id: 'a' };
    const html = renderToStaticMarkup(<EnginePlan
      api={vi.fn()} host={host} overview={overview} session={session} draft={{}} setDraft={vi.fn()}
      source={sources[0]} target={targets[0]} benchmark={benchmarks[0]} benchmarkDetail={null}
      health={{ ok: true }} healthError={null} round={1} experimentDetail={null}
      bind={vi.fn()} setRound={vi.fn()} onStarted={vi.fn()} refresh={vi.fn()} open={vi.fn()}
    />);
    expect(html).toContain('<details class="rsi-engine-prereqs" open="">');
    expect(html).toContain('执行器未就绪');
    expect(html).toContain('服务端未提供完整的自动验证流程');
    expect(html).toContain(host === 'penguin' ? 'penguin rsi status --json' : 'uep-rsi status');
    expect(html).toContain(host === 'penguin' ? '发给Penguin帮忙' : '复制排查信息');
    expect(html).toContain('已修复，重试');
    expect(html).toMatch(/disabled="">生成实验 Prompt<\/button>/);
  });

  it.each(['comparison', 'observe', 'evolve'] as const)('describes the actual writeback and evidence policy for %s', mode => {
    const { sources, targets, benchmarks, session } = makeOverview();
    const experiment = { exp_id: 'exp1', source_id: 'src_1', name: '实验', current_round: 2, status: 'ready' };
    const html = renderToStaticMarkup(<EnginePlan
      api={vi.fn()} session={parseSession(session)} draft={{ evidence: ['seed'] }} setDraft={vi.fn()}
      source={sources[0]} target={targets[0]} benchmark={benchmarks[0]} benchmarkDetail={null}
      health={{ ok: true }} healthError={null} round={2} experiment={experiment}
      experimentDetail={{ ...experiment, runs_per_case: 2, verification_mode: mode }}
      bind={vi.fn()} setRound={vi.fn()} onStarted={vi.fn()} refresh={vi.fn()} open={vi.fn()}
    />);
    expect(html.includes('写回前需要确认')).toBe(mode === 'evolve');
    expect(html.includes('允许验证与写回确认')).toBe(mode === 'evolve');
    expect(html.includes('已附带参考会话 1 条')).toBe(mode !== 'comparison');
    if (mode === 'comparison') expect(html).toContain('只读对照，不使用参考会话');
    if (mode === 'observe') expect(html).toContain('只观测，不签发写回凭证');
  });

  it('uses bound settings in a follow-up round and leaves only concurrency editable', () => {
    const { sources, targets, benchmarks, session } = makeOverview();
    const experiment = { exp_id: 'exp1', source_id: 'src_1', name: '实验', current_round: 2, status: 'ready' };
    const html = renderToStaticMarkup(<EnginePlan
      api={vi.fn()} session={parseSession(session)} draft={{ runs: '3' }} setDraft={vi.fn()}
      source={sources[0]} target={targets[0]} benchmark={benchmarks[0]} benchmarkDetail={null}
      health={null} healthError={null} round={2} experiment={experiment}
      experimentDetail={{ ...experiment, runs_per_case: 2, verification_mode: 'observe', algorithm: 'skillopt' }}
      bind={vi.fn()} setRound={vi.fn()} onStarted={vi.fn()} refresh={vi.fn()} open={vi.fn()}
    />);
    expect(html).toContain('每题 2 次 · 只观测');
    expect(html).toContain('本轮预计计分 32 次');
    expect(html).toContain('rsi-engine-concurrency');
    expect(html).not.toMatch(/rsi-engine-(runs|mode|algo)/);
  });

  it.each(['engine', 'delivery'] as const)('renders %s in the main page with a single return path', node => {
    const html = renderToStaticMarkup(<PanelHost
      Panel={() => <p>本轮详情</p>} canvasName="实验" canvasId="c1" node={node}
      api={vi.fn()} overview={makeOverview()} draft={{}} setDraft={vi.fn()} bind={vi.fn()}
      round={1} setRound={vi.fn()} open={vi.fn()} refresh={vi.fn()}
      experiment={{ exp_id: 'exp1', source_id: 'src_1', current_round: 1, status: 'completed', name: '实验' }}
    />);
    expect(html).toContain('id="experiment-page"');
    expect(html).not.toContain('<dialog');
    expect(html.match(/>返回画布<\/button>/g)).toHaveLength(1);
    expect(html).toContain(node === 'engine' ? '应用结果' : '查看进度');
    expect(html).toContain('本轮详情');
  });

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
    expect(html).toContain('生成实验 Prompt');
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

    const dashboard = () => renderToStaticMarkup(
      <EngineDashboard
        api={vi.fn(async () => null) as unknown as Api}
        session={parseSession(makeOverview().session)}
        experiment={{ exp_id: 'exp_1', source_id: 'src_1', current_round: 1, status: 'completed' }}
        benchmarkDetail={{ benchmark_id: 'bench_1', split: { diagnostic: ['case-1'], holdout: ['test-1','test-2'] },
          cases: [{ case_id: 'case-1', statement: '按订单号去重' }, { case_id: 'test-1', statement: '未开放的测试题' }] }}
        report={report}
        events={[{ run_id: 'run_1', seq: 1, ts: '2026-01-01T00:00:00Z', event: 'run.completed', stage: 'holdout_eval' }]}
        connectionState="closed"
        observeOnly={false}
        onSync={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const html = dashboard();
    expect(html).toContain('验证通过 · 等待确认应用');
    expect(html).toContain('每次均满分的题目占比');
    expect(html).toContain('极限通过率');
    expect(html).toContain('本版提升');
    expect(html).toContain('+75 pp');
    expect(html).toContain('<title>V1: +75 pp</title>');
    expect(html).toContain('<title>V1 累计最佳: +75 pp</title>');
    expect(html).toContain('已完成 · 实际 32 次');
    expect(html).toContain('查看修改');
    expect(html).toContain('存在 1 次非正常试次');
    expect(html).toContain('独立测试集对照');
    expect(html).toContain('测试集（2）');
    expect(html).toContain('按订单号去重');
    expect(html).not.toContain('未开放的测试题');

    const comp = report.statistics!.diagnostic!.comparisons[0]!;
    comp.baseline = { ...comp.baseline!, all_perfect_rate: 0, all_perfect_cases: 0, mean: 54 };
    comp.candidate = { ...comp.candidate!, all_perfect_rate: 0, all_perfect_cases: 0, mean: 92 };
    comp.mean_delta = 38;
    const partialCredit = dashboard();
    expect(partialCredit).toContain('训练集均分变化曲线');
    expect(partialCredit).toContain('<title>V1: +38.00 分</title>');
    expect(partialCredit).toContain('每次均满分的题目占比 0%，与原版持平');
    expect(partialCredit).toContain('+38');
    // Some adapters can report paired means but no precise full-credit counts.
    comp.candidate = { ...comp.candidate!, all_perfect_rate: null, all_perfect_cases: null,
      full_rate: null, perfect_trials: null, unknown_full_cases: 4 };
    comp.full_rate_delta_pp = null;
    report.algorithm_version = 'a'.repeat(64);
    expect(computeDashboardMetrics(report).cumulativeBestPp).toBeNull();
    const scores = dashboard();
    expect(scores).toContain('原版均分');
    expect(scores).toContain('候选均分');
    expect(scores).toContain('当前精度无法判定满分率');
    expect(scores).not.toContain('>0 pp<');
    expect(scores).toContain('skillopt · aaaaaaaa · 每题 2 次');

    report.gate_policy = 'holdout_mean_gt_3pp_v1';
    report.proof_issued = true;
    report.selected_attempt = 1;
    comp.candidate = { ...comp.candidate, all_perfect_rate: 1, all_perfect_cases: 4, mean: 100 };
    comp.mean_delta = 46;
    const pair = {...comp, mean_delta:20, baseline:{...comp.baseline,mean:65}, candidate:{...comp.candidate,mean:85}};
    report.statistics!.holdout = { planned_cases:4,versions:[],comparisons:[pair,{...pair,attempt:2,mean_delta:35}] };
    expect(computeDashboardMetrics(report).candidateImprovement.pp).toBe(100);
    const frozen = dashboard();
    expect(frozen).toContain('本轮独立测试均分变化');
    expect(frozen).toContain('>+20 pp<');
    expect(frozen).toContain('本轮门禁结果');
    expect(frozen).toContain('>通过<');
    expect(frozen).toContain('训练集辅助指标');
    expect(frozen).not.toMatch(/累计最佳|本版提升|\+100 pp|\+35 pp/);
    pair.paired_cases = 3;
    expect(dashboard()).not.toContain('>+20 pp<');
    pair.paired_cases = 4;
    report.selected_attempt = null;
    expect(dashboard()).not.toMatch(/\+20 pp|\+35 pp/);
    report.selected_attempt = 1;
    pair.mean_delta = 3;
    report.gate = 'rejected';
    expect(dashboard()).toContain('>未通过<');
    pair.mean_delta = 3.01;
    report.gate = 'approved';
    expect(dashboard()).toContain('>+3.01 pp<');
  });

  it.each([
    ['failed', '未完成'],
    ['cancelled', '未完成'],
    ['paused', '已暂停'],
    ['running', '进行中'],
    ['pausing', '进行中'],
    ['queued', '排队中'],
    ['completed', '无可比分数'],
  ])('labels an incomplete candidate from a %s run without contradicting its progress', (status, badge) => {
    const report: VerificationReport = {
      exp_id: 'exp_1', round: 1, status, stage: 'propose', runs_per_case: 2, completed: 2,
      ...(status === 'failed' ? { error: 'experiment_failed' } : {}),
      candidate: '# Edited', attempts: [],
      statistics: {
        diagnostic: {
          planned_cases: 1,
          versions: [
            { attempt: 0, complete_cases: 1, scored_trials: 2, summary: null },
            { attempt: 1, complete_cases: 0, scored_trials: 0, summary: null },
          ],
          comparisons: [],
          cases: [{ case_id: 'case-1', versions: [
            { attempt: 0, scores: [55, 55], failures: [], source: 'case', statistics: null },
            { attempt: 1, scores: [], failures: [], source: 'missing', statistics: null, mean_delta: null },
          ] }],
        },
        holdout: null,
      },
    };
    const html = renderToStaticMarkup(
      <EngineDashboard api={vi.fn()} session={parseSession(makeOverview().session)}
        experiment={{ exp_id: report.exp_id, source_id: 'src', current_round: 1, status,
          runtime: { model_id: 'student' }, optimizer_model_id: 'teacher' }}
        report={report} events={[]} connectionState="idle" observeOnly={false}
        onSync={vi.fn()} onRefresh={vi.fn()} />,
    );
    expect(html).toContain('答题 student · 诊断与改写 teacher');
    expect(html).toContain(`>${badge}</span>`);
    expect(html).toContain('已生成 1 版');
    expect(html).toContain('暂无候选版本的分次评测摘要。');
    expect(html).not.toContain('尚未产生候选版本记录');
    if (status === 'failed') {
      expect(html).toContain('“生成与验证候选”阶段执行失败');
      expect(html).not.toContain('experiment_failed');
    }
    if (['failed', 'cancelled', 'completed'].includes(status)) {
      expect(html).not.toContain('等待原版与候选成绩');
      expect(html).not.toContain('候选版本完成评测后');
    }
  });

  it.each(['completed', 'cancelled', 'failed'])('keeps %s events distinct from a stale report and clears recovered sync errors', status => {
    const render = (reportStatus: string, runId = 'live') => renderToStaticMarkup(
      <EngineDashboard api={vi.fn()} session={parseSession(makeOverview().session)}
        experiment={{ exp_id: 'exp', source_id: 'src_1', current_round: 1, status: reportStatus }}
        report={{ exp_id: 'exp', round: 1, run_id: 'live', status: reportStatus, runs_per_case: 2, completed: 4 }}
        events={[{ run_id: runId, seq: 1, ts: '2026-01-01', event: 'run.' + status }]}
        connectionState="error" connectionNote="最终报告同步失败" observeOnly={false}
        onSync={vi.fn()} onRefresh={vi.fn()} />,
    );
    const pending = render('running');
    expect(pending).toContain('运行已结束 · 等待同步最终报告');
    expect(pending).toContain('重新同步');
    expect(pending).not.toMatch(/正在隔离环境中运行验证|>暂停<|rsi-engine-pulse/);
    expect(render('running', 'previous')).toContain('>暂停<');
    expect(render(status)).not.toMatch(/同步失败|重新同步|等待同步最终报告/);
  });

  it('offers sync instead of paused controls if the same run ended without a live stream', () => {
    const render = (source: 'timeline' | 'summary', runId = 'live', round = 1) => renderToStaticMarkup(
      <EngineDashboard api={vi.fn()} session={parseSession(makeOverview().session)}
        experiment={{ exp_id: 'exp', source_id: 'src_1', current_round: 1, status: 'cancelled',
          latest_run: source === 'summary' ? { run_id: runId, round, status: 'cancelled' } : null }}
        report={{ exp_id: 'exp', round: 1, run_id: 'live', status: 'paused', runs_per_case: 2, completed: 4 }}
        events={source === 'timeline' ? [{ run_id: runId, seq: 2, ts: '2026-01-01', event: 'run.cancelled' }] : []}
        connectionState="idle" observeOnly={false} onSync={vi.fn()} onRefresh={vi.fn()} />,
    );
    for (const source of ['timeline', 'summary'] as const) {
      const pending = render(source);
      expect(pending).toContain('重新同步');
      expect(pending).not.toMatch(/继续验证|结束任务|确认结束/);
      expect(render(source, 'previous')).toContain('继续验证');
    }
    expect(render('summary', 'live', 2)).toContain('继续验证');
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

    const errorHtml = renderToStaticMarkup(
      <EngineDashboard
        api={vi.fn(async () => null) as unknown as Api}
        session={parseSession(makeOverview().session)}
        experiment={{ exp_id: 'exp_2', source_id: 'src_1', current_round: 1, status: 'running' }}
        report={{ ...pausedReport, status: 'running' }}
        events={[]}
        connectionState="error"
        connectionNote="运行已结束，但最终报告同步失败，请点击重新同步。"
        observeOnly={false}
        onSync={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(errorHtml).toContain('最终报告同步失败');
    expect(errorHtml).toContain('重新同步');
  });
});
