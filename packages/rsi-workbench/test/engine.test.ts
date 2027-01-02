import { describe, expect, it, vi } from 'vitest';
import { shouldShowDashboard } from '../src/Engine';
import { controlRoundAction } from '../src/engine-dashboard';
import { computeLineDiff } from '../src/engine-diff';
import {
  buildConfigSignature,
  computeDashboardMetrics,
  computePlannedBudget,
  evaluatePrerequisites,
  parseSession,
  pickDefaultAlgorithm,
  resolveAlgorithms,
  validateBenchmarkSplit,
  validateConcurrency,
  validateRunsPerCase,
} from '../src/engine-metrics';
import { runPlanVerification, startVerifiedRound } from '../src/engine-plan';
import type { VerificationReport } from '../src/engine-types';

describe('A2 config validation and algorithm compatibility', () => {
  it('validates runs_per_case strictly as integer 2..50 and concurrency 1..32', () => {
    expect(validateRunsPerCase(undefined)).toEqual({ valid: true, value: 2 });
    expect(validateRunsPerCase('2')).toEqual({ valid: true, value: 2 });
    expect(validateRunsPerCase('50')).toEqual({ valid: true, value: 50 });
    expect(validateRunsPerCase('').valid).toBe(false);
    expect(validateRunsPerCase('1').valid).toBe(false);
    expect(validateRunsPerCase('51').valid).toBe(false);
    expect(validateRunsPerCase('2.5').valid).toBe(false);
    expect(validateRunsPerCase('abc').valid).toBe(false);

    expect(validateConcurrency('')).toEqual({ valid: true, value: undefined });
    expect(validateConcurrency('4')).toEqual({ valid: true, value: 4 });
    expect(validateConcurrency('0').valid).toBe(false);
    expect(validateConcurrency('33').valid).toBe(false);
    expect(validateConcurrency('3.5').valid).toBe(false);
  });

  it('checks source readability, runner capability, and writeback scope separately', () => {
    const session = parseSession({
      scopes: ['experiment:read', 'experiment:run'],
      features: {
        experiment_stages: { auto: true },
        experiment_runtime: { runner: 'codex', model_id: 'gpt-5', available: true },
        verification: { version: 1, diagnostic_policy: 'auto' },
      },
    });
    const res = evaluatePrerequisites(
      session,
      { source_id: 's1', name: 'local', driver: 'codex' },
      { ok: true },
      null,
    );
    expect(res.sourceReadable.ok).toBe(true);
    expect(res.runnerReady.ok).toBe(true);
    expect(res.writebackPermission.ok).toBe(false);

    const offline = evaluatePrerequisites(
      session,
      { source_id: 's1', name: 'local', driver: 'codex' },
      { ok: false, reason: 'source_unavailable' },
      null,
    );
    expect(offline.sourceReadable.ok).toBe(false);
    expect(offline.runnerReady.ok).toBe(false);
    const source = {source_id:'s1', name:'local', driver:'codex'};
    const noRunner = { ...session, features: { ...session.features, experiment_runtime: undefined } };
    expect(evaluatePrerequisites(noRunner, source, null, null).runnerReady.ok).toBe(false);
    expect(evaluatePrerequisites(noRunner, source, {ok:true,info:{capabilities:{eval:{run:false}}}}, null).runnerReady.ok).toBe(false);
  });

  it('orders recommended algorithms first and flags incompatible ones', () => {
    const session = parseSession({
      features: {
        experiment_algorithms: [
          { name: 'default', recommended: false },
          {
            name: 'prompt_only',
            display_name: 'PromptOnly',
            recommended: false,
            supported_target_kinds: ['prompt'],
            supported_operations: ['patch_text'],
            stages: { auto: true },
          },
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
    });
    const list = resolveAlgorithms(session, {
      source_id: 's1',
      target_id: 'skill:demo',
      scope: 'default',
    });
    expect(list.map((i) => i.algo.name)).toEqual(['skillopt', 'prompt_only']);
    expect(list[0]?.compatible).toBe(true);
    expect(list[1]?.compatible).toBe(false);
  });

  it('selects an optimizer that accepts the section operation instead of the whole-Skill recommendation', () => {
    const session = parseSession({features:{experiment_algorithms:[
      {name:'default'}, {name:'skillopt',recommended:true,supported_operations:['bind_artifact']},
      {name:'gepa',supported_operations:['bind_artifact','replace_text']},
    ]}});
    const list = resolveAlgorithms(session,{source_id:'s',target_id:'skill:a#rules',scope:'default'});
    expect(list.map(row => [row.algo.name, row.compatible])).toEqual([['gepa',true],['skillopt',false]]);
    expect(pickDefaultAlgorithm(list,'skillopt')).toBe('gepa');
  });

  it('allows a server-enabled 30/50 split while still requiring two nonempty groups', () => {
    const bank = { benchmark_id: 'b', name: 'b', diagnostic: 30, holdout: 50, allow_uneven_split: true };
    expect(validateBenchmarkSplit(bank, null, 'evolve')).toMatchObject({ balanced: false, canRunMode: true });
    expect(validateBenchmarkSplit(bank, { benchmark_id: 'b' }, 'evolve').errorCode).toBe('comparison_only');
    expect(validateBenchmarkSplit({ ...bank, holdout: 0 }, null, 'observe').errorCode).toBe('missing_checks');
  });

  it('validates benchmark splits and invalidates confirmed plans on config change', () => {
    expect(
      validateBenchmarkSplit(
        { benchmark_id: 'b1', name: 'b1', diagnostic: 0, holdout: 4 },
        null,
        'evolve',
      ).errorCode,
    ).toBe('missing_checks');

    expect(
      validateBenchmarkSplit(
        { benchmark_id: 'b2', name: 'b2', diagnostic: 2, holdout: 5 },
        null,
        'evolve',
      ).errorCode,
    ).toBe('comparison_only');

    expect(
      validateBenchmarkSplit(
        { benchmark_id: 'b2', name: 'b2', diagnostic: 2, holdout: 5 },
        null,
        'comparison',
      ).canRunMode,
    ).toBe(true);

    const baseSig = buildConfigSignature({
      draft: {
        source: { source_id: 's1', name: 's1', driver: 'codex' },
        target: { source_id: 's1', target_id: 'skill:a', scope: 'default', version: 'v1' },
        benchmark: { benchmark_id: 'b1', name: 'b1' },
      },
      mode: 'evolve',
      runs: '2',
      concurrency: '',
      algorithm: 'skillopt',
      candidateText: '',
    });
    const changedRunsSig = buildConfigSignature({
      draft: {
        source: { source_id: 's1', name: 's1', driver: 'codex' },
        target: { source_id: 's1', target_id: 'skill:a', scope: 'default', version: 'v1' },
        benchmark: { benchmark_id: 'b1', name: 'b1' },
      },
      mode: 'evolve',
      runs: '3',
      concurrency: '',
      algorithm: 'skillopt',
      candidateText: '',
    });
    expect(baseSig).not.toBe(changedRunsSig);
  });
});

describe('A2 plan verification and timeout recovery', () => {
  it.each([{ runs_per_case: 3 }, { algorithm: 'gepa' }, { mode: 'observe' }, { benchmark_id: 'other' }])(
    'does not confirm a plan with different round settings: %j', async changed => {
      const api = vi.fn(async () => ({
        plan_id: 'plan2', mode: 'evolve', algorithm: 'skillopt', target: { scope: 'default', target_id: 'skill:a' },
        benchmark_id: 'b1', runs_per_case: 2, ...changed,
      }));
      const result = await runPlanVerification({
        api: api as never, existingExpId: 'exp_1', round: 2, runsPerCase: 2, mode: 'evolve',
        algorithm: 'skillopt', candidateText: '', signature: 'sig2',
        draft: { source: { source_id: 's', driver: 'codex', name: 'Codex' },
          target: { source_id: 's', target_id: 'skill:a', scope: 'default' },
          benchmark: { benchmark_id: 'b1', name: 'Demo' } },
      });
      expect(result.confirmed).toBeUndefined();
      expect(result.error).toContain('不一致');
      expect(api).toHaveBeenCalledTimes(1);
    },
  );
  it('accepts legacy generation 0 fallback when digest matches, but rejects digest drift and generation mismatch > 0', async () => {
    const baseDraft = {
      source: { source_id: 's', name: 'Codex', driver: 'codex' },
      target: { source_id: 's', target_id: 'skill:review', scope: 'default', version: 'abc123:1' },
      benchmark: { benchmark_id: 'bank', name: 'Demo' },
    };
    const makePlan = (version: { digest: string; generation: number }) => ({
      plan_id: 'plan_1',
      mode: 'evolve' as const,
      algorithm: 'skillopt',
      target: { scope: 'default', target_id: 'skill:review', version },
      before: '# skill',
      benchmark_id: 'bank',
      runs_per_case: 2,
      diagnostic: 2,
      holdout: 2,
      retry_trials: 4,
      max_trials: 20,
      max_model_retries: 2,
    });

    // Legacy L3 fallback: generation === 0 with matching digest succeeds.
    const legacyMatch = await runPlanVerification({
      api: vi.fn(async () => makePlan({ digest: 'abc123', generation: 0 })) as never,
      existingExpId: 'exp_1',
      draft: baseDraft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
    });
    expect(legacyMatch.confirmed?.plan.plan_id).toBe('plan_1');

    // Legacy L3 fallback: generation === 0 with different digest is rejected.
    const legacyMismatch = await runPlanVerification({
      api: vi.fn(async () => makePlan({ digest: 'def456', generation: 0 })) as never,
      existingExpId: 'exp_1',
      draft: baseDraft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
    });
    expect(legacyMismatch.confirmed).toBeUndefined();
    expect(legacyMismatch.error).toContain('Skill 已在外部更新');

    // Strict check: generation > 0 must match both digest and generation.
    const strictGenMismatch = await runPlanVerification({
      api: vi.fn(async () => makePlan({ digest: 'abc123', generation: 2 })) as never,
      existingExpId: 'exp_1',
      draft: baseDraft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
    });
    expect(strictGenMismatch.confirmed).toBeUndefined();
    expect(strictGenMismatch.error).toContain('Skill 已在外部更新');
  });

  it('defers onCreatedExperiment until POST /plan succeeds so rejected plans do not lock the canvas', async () => {
    const onCreated = vi.fn();
    const createdExp = { exp_id: 'exp_defer', source_id: 's', current_round: 1, name: 'exp', status: 'draft' };
    const draft = {
      source: { source_id: 's', name: 'Codex', driver: 'codex' },
      target: { source_id: 's', target_id: 'skill:a', scope: 'default', version: 'abc:1' },
      benchmark: { benchmark_id: 'b1', name: 'Demo' },
    };

    // Plan HTTP failure must NOT invoke onCreatedExperiment, while returning experiment for reuse.
    const failApi = vi.fn(async (path: string) => {
      if (path === '/verifications') return { experiment: createdExp };
      throw Object.assign(new Error('plan rejected'), { status: 422 });
    });
    const failedOutcome = await runPlanVerification({
      api: failApi as never,
      draft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
      onCreatedExperiment: onCreated,
    });
    expect(failedOutcome.confirmed).toBeUndefined();
    expect(failedOutcome.experiment?.exp_id).toBe('exp_defer');
    expect(onCreated).not.toHaveBeenCalled();

    // Plan validation rejection also must NOT invoke onCreatedExperiment.
    const mismatchApi = vi.fn(async (path: string) => {
      if (path === '/verifications') return { experiment: createdExp };
      return {
        plan_id: 'p1',
        mode: 'evolve',
        algorithm: 'skillopt',
        target: { scope: 'default', target_id: 'skill:a', version: { digest: 'other', generation: 2 } },
        before: '# before',
        benchmark_id: 'b1',
        runs_per_case: 2,
        diagnostic: 2,
        holdout: 2,
        retry_trials: 4,
        max_trials: 20,
        max_model_retries: 2,
      };
    });
    const rejectedOutcome = await runPlanVerification({
      api: mismatchApi as never,
      draft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
      onCreatedExperiment: onCreated,
    });
    expect(rejectedOutcome.confirmed).toBeUndefined();
    expect(rejectedOutcome.experiment?.exp_id).toBe('exp_defer');
    expect(onCreated).not.toHaveBeenCalled();

    // Plan success invokes onCreatedExperiment once with the created experiment.
    const okApi = vi.fn(async (path: string) => {
      if (path === '/verifications') return { experiment: createdExp };
      return {
        plan_id: 'p_ok',
        mode: 'evolve',
        algorithm: 'skillopt',
        target: { scope: 'default', target_id: 'skill:a', version: { digest: 'abc', generation: 1 } },
        before: '# before',
        benchmark_id: 'b1',
        runs_per_case: 2,
        diagnostic: 2,
        holdout: 2,
        retry_trials: 4,
        max_trials: 20,
        max_model_retries: 2,
      };
    });
    const okOutcome = await runPlanVerification({
      api: okApi as never,
      draft,
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig',
      onCreatedExperiment: onCreated,
    });
    expect(okOutcome.confirmed?.plan.plan_id).toBe('p_ok');
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(createdExp);
  });

  it('submits the exact section and refuses a whole-Skill response with the same version', async () => {
    const api = vi.fn<(path: string, body?: unknown) => Promise<unknown>>(async path => path === '/verifications'
      ? {experiment:{exp_id:'exp_1',current_round:1}}
      : {target:{scope:'default',target_id:'skill:review',version:{digest:'abc',generation:1}}});
    const outcome = await runPlanVerification({
      api:api as never, draft:{source:{source_id:'s',name:'Codex',driver:'codex'},
        target:{source_id:'s',target_id:'skill:review#rules',scope:'default',binding_id:'review',version:'abc:1'},
        benchmark:{benchmark_id:'bank',name:'Demo'}},
      round:1,mode:'evolve',runsPerCase:2,algorithm:'gepa',candidateText:'',signature:'sig',
    });
    expect(api.mock.calls[0]![1]).toMatchObject({target_id:'skill:review#rules',binding_id:'review',operation:'replace_text',algorithm:'gepa'});
    const ordinary = await runPlanVerification({
      api: api as never, draft: { source: { source_id: 's', name: 'Pi', driver: 'pi' },
        target: { source_id: 's', target_id: 'skill:review', scope: 'default' },
        benchmark: { benchmark_id: 'bank', name: 'Demo' } },
      round: 1, mode: 'evolve', runsPerCase: 2, algorithm: 'gepa', candidateText: '', signature: 'sig',
      gatePolicy: 'score_strict',
    });
    expect(api.mock.calls.filter(call => call[0] === '/verifications').at(-1)?.[1])
      .toMatchObject({ gate_policy: 'score_strict', eval_environment: 'target_harness' });
    expect(ordinary.confirmed?.plan.plan_id ?? ordinary.error).toBeTruthy();
    expect(outcome.confirmed).toBeUndefined();
    expect(outcome.error).toMatch(/优化范围/);
  });

  it.each([true, false])('submits an exact evidence reference (live preview: %s)', async live => {
    const row = { source_id: 's', session_id: 'one', stored_revision: 3, content_sha256: 'a', metadata_sha256: 'b',
      statement: 'question', rubric: 'criteria' };
    const api = vi.fn(async (path: string, _body?: unknown) => {
      if (path === '/sessions/s/one') return { session: live ? { ...row, preview_digest: 'a:b' } : row };
      if (path === '/verifications') return { experiment: { exp_id: 'e', current_round: 1 } };
      return { target: { target_id: 'skill:a', scope: 'default' }, benchmark_id: 'bank', mode: 'evolve', runs_per_case: 2 };
    });
    const result = await runPlanVerification({
      api: api as never,
      draft: {
        source: { source_id: 's', name: 's', driver: 'codex' },
        target: { source_id: 's', target_id: 'skill:a', scope: 'default' },
        benchmark: { benchmark_id: 'bank', name: 'bank' }, imported: [row], evidence: ['one'],
      },
      round: 1, mode: 'evolve', runsPerCase: 2, signature: 's', candidateText: '',
    });
    expect(result.confirmed?.expId).toBe('e');
    expect(api.mock.calls[1]?.[1]).toMatchObject({
      seed_session_ids: ['one'],
      seed_previews: [{ session_id: 'one', digest: 'a:b', ...(!live ? { stored_revision: 3 } : {}) }],
    });
    if (live) expect(api.mock.calls[1]?.[1]).not.toHaveProperty('seed_previews.0.stored_revision');
  });

  it('rechecks evidence from this canvas before creating an experiment, even if another canvas previewed it', async () => {
    const row = { source_id: 's1', session_id: 'one', stored_revision: 1, content_sha256: 'a', metadata_sha256: 'b',
      statement: 'question', rubric: 'criteria' };
    const api = vi.fn(async (path: string) => {
      if (path === '/sessions/s1/one') return { session: { ...row, preview_digest: 'new:b' } };
      throw new Error('unexpected request');
    });
    const outcome = await runPlanVerification({
      api: api as never,
      draft: {
        source: { source_id: 's1', name: 's1', driver: 'codex' },
        target: { source_id: 's1', target_id: 'skill:a', scope: 'default' },
        benchmark: { benchmark_id: 'b1', name: 'b1' },
        imported: [row], evidence: ['one'],
      },
      round: 1, mode: 'evolve', runsPerCase: 2, candidateText: '', signature: 'sig',
    });
    expect(outcome.error).toContain('快照不一致');
    expect(api.mock.calls.map(([path]) => path)).toEqual(['/sessions/s1/one']);
  });

  it.each(['allocation', 'plan'])('ignores a superseded %s when the transport ignores abort', async stage => {
    const controller = new AbortController();
    const onAllocated = vi.fn();
    const onCreatedExperiment = vi.fn();
    const api = vi.fn(async (path: string) => {
      if (path === '/verifications') {
        if (stage === 'allocation') controller.abort();
        return { experiment: { exp_id: 'superseded', current_round: 1 } };
      }
      controller.abort();
      return {
        plan_id: 'old-plan', target: { target_id: 'skill:a', scope: 'default' },
        mode: 'evolve', runs_per_case: 2, benchmark_id: 'bank',
      };
    });
    const result = await runPlanVerification({
      api: api as never, onAllocated, onCreatedExperiment, signal: controller.signal,
      draft: {
        source: { source_id: 's', name: 's', driver: 'codex' },
        target: { source_id: 's', target_id: 'skill:a', scope: 'default' },
        benchmark: { benchmark_id: 'bank', name: 'bank' },
      },
      round: 1, mode: 'evolve', runsPerCase: 2, signature: 'old', candidateText: '',
    });
    expect(api).toHaveBeenCalledTimes(stage === 'allocation' ? 1 : 2);
    expect(onAllocated).toHaveBeenCalledTimes(stage === 'allocation' ? 0 : 1);
    expect(onCreatedExperiment).not.toHaveBeenCalled();
    expect(result.experiment).toBeUndefined();
    expect(result.confirmed).toBeUndefined();
  });

  it('omits seed_session_ids when evidence is empty and starts exact plan_id', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const api = vi.fn(async (path: string, body?: unknown) => {
      calls.push({ path, body });
      if (path === '/verifications') {
        return {
          experiment: { exp_id: 'exp_1', source_id: 's1', current_round: 1, name: 'exp', status: 'draft' },
        };
      }
      if (path === '/experiments/exp_1/rounds/1/plan') {
        return {
          plan_id: 'plan_abc',
          mode: 'evolve',
          algorithm: 'skillopt',
          target: { scope: 'default', target_id: 'skill:a' },
          before: '# before',
          benchmark_id: 'b1',
          runs_per_case: 2,
          diagnostic: 4,
          holdout: 4,
          retry_trials: 8,
          max_trials: 40,
          max_model_retries: 2,
        };
      }
      if (path === '/experiments/exp_1/rounds/1/verify') {
        return { run_id: 'run_1', status: 'queued' };
      }
      if (path === '/experiments/exp_1') {
        return { experiment: { exp_id: 'exp_1', source_id: 's1', current_round: 1, status: 'running' } };
      }
      if (path === '/experiments/exp_1/rounds/1/report') {
        return { exp_id: 'exp_1', round: 1, run_id: 'run_1', status: 'running', runs_per_case: 2, completed: 0 };
      }
      return null;
    });

    const outcome = await runPlanVerification({
      api: api as never,
      draft: {
        source: { source_id: 's1', name: 's1', driver: 'codex' },
        target: { source_id: 's1', target_id: 'skill:a', scope: 'default' },
        benchmark: { benchmark_id: 'b1', name: 'b1', diagnostic: 4, holdout: 4 },
        evidence: [],
      },
      round: 1,
      mode: 'evolve',
      runsPerCase: 2,
      algorithm: 'skillopt',
      candidateText: '',
      signature: 'sig1',
    });

    expect(outcome.confirmed?.plan.plan_id).toBe('plan_abc');
    expect(calls[0]?.body).not.toHaveProperty('seed_session_ids');

    const started = await startVerifiedRound({ api: api as never, confirmed: outcome.confirmed! });
    expect(started.started).toBe(true);
    expect(started.runId).toBe('run_1');
    const verifyCall = calls.find((c) => c.path.endsWith('/verify'));
    expect(verifyCall?.body).toEqual({ plan_id: 'plan_abc', max_trials: 40 });
  });

  it('recovers existing run on verify timeout instead of duplicating POST verify', async () => {
    let verifyCount = 0;
    const api = vi.fn(async (path: string, body?: unknown) => {
      if (path.endsWith('/verify')) {
        verifyCount += 1;
        throw new Error('Gateway Timeout');
      }
      if (path === '/experiments/exp_2') {
        return {
          experiment: {
            exp_id: 'exp_2',
            source_id: 's1',
            current_round: 1,
            status: 'running',
            active_run: { run_id: 'run_99', round: 1, status: 'running' },
          },
        };
      }
      if (path === '/experiments/exp_2/rounds/1/report') {
        return { exp_id: 'exp_2', round: 1, run_id: 'run_99', status: 'running', runs_per_case: 2, completed: 1 };
      }
      return body ? {} : null;
    });

    const res = await startVerifiedRound({
      api: api as never,
      confirmed: {
        expId: 'exp_2',
        round: 1,
        signature: 'sig',
        candidateText: '',
        plan: {
          plan_id: 'p1',
          mode: 'evolve',
          target: { scope: 'default', target_id: 'skill:a' },
          before: '# before',
          benchmark_id: 'b1',
          runs_per_case: 2,
          diagnostic: 4,
          holdout: 4,
          retry_trials: 8,
          max_trials: 40,
          max_model_retries: 2,
        },
      },
    });

    expect(verifyCount).toBe(1);
    expect(res.started).toBe(true);
    expect(res.recovered).toBe(true);
    expect(res.runId).toBe('run_99');
  });

  it('queries server state when pause control times out', async () => {
    const api = vi.fn(async (path: string) => {
      if (path.endsWith('/pause')) throw new Error('timeout');
      if (path === '/experiments/exp_1') {
        return { experiment: { exp_id: 'exp_1', source_id: 's1', current_round: 1, status: 'paused' } };
      }
      return { exp_id: 'exp_1', round: 1, status: 'paused', runs_per_case: 2, completed: 6 };
    });

    const outcome = await controlRoundAction({
      api: api as never,
      expId: 'exp_1',
      round: 1,
      action: 'pause',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.report?.status).toBe('paused');
  });
});

describe('A3 metrics, budget, diff, and dashboard mode', () => {
  it('uses the plan before test results exist and does not create a zero improvement', () => {
    const metrics = computeDashboardMetrics({
      exp_id: 'exp', round: 1, runs_per_case: 2, completed: 0, status: 'running',
    }, { diagnostic: 2, holdout: 2 });
    expect(metrics.trialAccounting.plannedCases).toBe(4);
    expect(metrics.cumulativeBestLabel).toBe('—');
    expect(metrics.extremePassRate.label).toBe('—');
    expect(metrics.trajectory).toEqual([]);
  });

  it('computes budget, stable/extreme pass rates, diagnostic-only trajectory, and version counts', () => {
    expect(computePlannedBudget(4, 4, 2, 'evolve')).toEqual({
      initialTrials: 32,
      retryTrials: 8,
      maxTrials: 40,
    });

    const report: VerificationReport = {
      exp_id: 'exp_1',
      round: 1,
      status: 'completed',
      runs_per_case: 2,
      completed: 32,
      max_trials: 40,
      retry_trials: 8,
      selected_attempt: 1,
      attempts: [{ score: 87.5, candidate_hash: 'h1' }],
      retries: [
        { attempt: 1, stage: 'diagnose', reason: 'invalid_json' },
        { attempt: 1, stage: 'propose', reason: 'invalid_skill' },
      ],
      holdout: { candidate: { score: 90, case_count: 4 } },
      trial_counts: { recorded: 33, scored: 32, invalid: 1, interrupted: 0, unconfirmed: 0 },
      statistics: {
        diagnostic: {
          planned_cases: 4,
          versions: [
            {
              attempt: 0,
              complete_cases: 4,
              scored_trials: 8,
              summary: {
                mean: 50,
                pooled_stddev: 0,
                full_rate: 0.5,
                perfect_trials: 4,
                scored_trials: 8,
                all_perfect_cases: 1,
                all_perfect_rate: 0.25,
                all_zero_cases: 1,
                all_zero_rate: 0.25,
                unknown_full_cases: 0,
              },
            },
            {
              attempt: 1,
              complete_cases: 4,
              scored_trials: 8,
              summary: {
                mean: 87.5,
                pooled_stddev: 0,
                full_rate: 0.875,
                perfect_trials: 7,
                scored_trials: 8,
                all_perfect_cases: 3,
                all_perfect_rate: 0.75,
                all_zero_cases: 0,
                all_zero_rate: 0,
                unknown_full_cases: 0,
              },
            },
          ],
          comparisons: [
            {
              attempt: 1,
              paired_cases: 4,
              improved: 2,
              regressed: 0,
              unchanged: 2,
              mean_delta: 37.5,
              full_rate_delta_pp: 37.5,
              baseline: {
                mean: 50,
                pooled_stddev: 0,
                full_rate: 0.5,
                perfect_trials: 4,
                scored_trials: 8,
                all_perfect_cases: 1,
                all_perfect_rate: 0.25,
                all_zero_cases: 1,
                all_zero_rate: 0.25,
                unknown_full_cases: 0,
              },
              candidate: {
                mean: 87.5,
                pooled_stddev: 0,
                full_rate: 0.875,
                perfect_trials: 7,
                scored_trials: 8,
                all_perfect_cases: 3,
                all_perfect_rate: 0.75,
                all_zero_cases: 0,
                all_zero_rate: 0,
                unknown_full_cases: 0,
              },
            },
          ],
          cases: [
            {
              case_id: 'c1',
              versions: [
                { attempt: 0, scores: [100, 100], failures: [], source: 'case', statistics: { count: 2, mean: 100, sample_variance: 0, sample_stddev: 0, perfect: 2, full_rate: 1, precise: true, all_zero: false } },
                { attempt: 1, scores: [100, 100], failures: [], source: 'case', statistics: { count: 2, mean: 100, sample_variance: 0, sample_stddev: 0, perfect: 2, full_rate: 1, precise: true, all_zero: false } },
              ],
            },
            {
              case_id: 'c2',
              versions: [
                { attempt: 0, scores: [50, 50], failures: [], source: 'case', statistics: { count: 2, mean: 50, sample_variance: 0, sample_stddev: 0, perfect: 0, full_rate: 0, precise: true, all_zero: false } },
                { attempt: 1, scores: [100, 100], failures: [], source: 'case', statistics: { count: 2, mean: 100, sample_variance: 0, sample_stddev: 0, perfect: 2, full_rate: 1, precise: true, all_zero: false } },
              ],
            },
            {
              case_id: 'c3',
              versions: [
                { attempt: 0, scores: [50, 50], failures: [], source: 'case', statistics: { count: 2, mean: 50, sample_variance: 0, sample_stddev: 0, perfect: 0, full_rate: 0, precise: true, all_zero: false } },
                { attempt: 1, scores: [100, 100], failures: [], source: 'case', statistics: { count: 2, mean: 100, sample_variance: 0, sample_stddev: 0, perfect: 2, full_rate: 1, precise: true, all_zero: false } },
              ],
            },
            {
              case_id: 'c4',
              versions: [
                { attempt: 0, scores: [0, 0], failures: [], source: 'case', statistics: { count: 2, mean: 0, sample_variance: 0, sample_stddev: 0, perfect: 0, full_rate: 0, precise: true, all_zero: true } },
                { attempt: 1, scores: [100, 0], failures: [], source: 'case', statistics: { count: 2, mean: 50, sample_variance: 5000, sample_stddev: 70.71, perfect: 1, full_rate: 0.5, precise: true, all_zero: false } },
              ],
            },
          ],
        },
        holdout: {
          planned_cases: 4,
          versions: [
            { attempt: 0, complete_cases: 4, scored_trials: 8, summary: null },
            { attempt: 1, complete_cases: 4, scored_trials: 8, summary: null },
          ],
          comparisons: [
            {
              attempt: 1,
              paired_cases: 4,
              improved: 4,
              regressed: 0,
              unchanged: 0,
              mean_delta: 50,
              full_rate_delta_pp: 100,
              baseline: { mean: 40, pooled_stddev: 0, full_rate: 0, perfect_trials: 0, scored_trials: 8, all_perfect_cases: 0, all_perfect_rate: 0, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 },
              candidate: { mean: 90, pooled_stddev: 0, full_rate: 1, perfect_trials: 8, scored_trials: 8, all_perfect_cases: 4, all_perfect_rate: 1, all_zero_cases: 0, all_zero_rate: 0, unknown_full_cases: 0 },
            },
          ],
        },
      },
    };

    const m = computeDashboardMetrics(report);
    expect(m.stablePassRate.label).toBe('75%');
    expect(m.extremePassRate.label).toBe('100%');
    expect(m.candidateImprovement.label).toBe('+50 pp');
    // Holdout (+100 pp) must be excluded from diagnostic cumulativeBest (+50 pp).
    expect(m.cumulativeBestLabel).toBe('+50 pp');
    expect(m.trajectory.map((t) => [t.label, t.actualPp, t.bestPp])).toEqual([
      ['原版', 0, 0],
      ['V1', 50, 50],
    ]);
    // Model retries do not inflate generated candidate count.
    expect(m.generatedVersions).toBe(1);
    expect(m.budget.finishedWithoutRetry).toBe(true);
    expect(m.budget.label).toBe('已完成 · 实际 32 次');
    expect(m.trialAccounting.invalid).toBe(1);
  });

  it('labels the trial ceiling separately from the active 4/16 scoring plan', () => {
    const metrics = computeDashboardMetrics({
      exp_id:'demo', round:1, status:'running', runs_per_case:2, completed:4, max_trials:20, retry_trials:4,
      trial_progress:{scored:4,planned:16,max_trials:20,retry_trials:0,invalid:0,unconfirmed:0,interrupted:0},
    });
    expect(metrics.budget.label).toBe('已完成 4 次 · 预算上限 20 次');
    expect(metrics.budget.detail).toBe('本轮计分 16 次 + 纠错预留 4 次');
  });

  it('marks pass rates as 未知 when rounded 100 hides exact full credit and excludes incomplete cases', () => {
    const report: VerificationReport = {
      exp_id: 'exp_1',
      round: 1,
      status: 'running',
      runs_per_case: 2,
      completed: 3,
      statistics: {
        diagnostic: {
          planned_cases: 3,
          versions: [{ attempt: 0, complete_cases: 2, scored_trials: 5, summary: null }],
          comparisons: [],
          cases: [
            {
              case_id: 'c1',
              versions: [
                {
                  attempt: 0,
                  scores: [100, 100],
                  failures: [],
                  source: 'case',
                  statistics: {
                    count: 2,
                    mean: 100,
                    sample_variance: 0,
                    sample_stddev: 0,
                    perfect: null,
                    full_rate: null,
                    precise: false,
                    all_zero: false,
                  },
                },
              ],
            },
            {
              case_id: 'c2',
              versions: [
                {
                  attempt: 0,
                  scores: [50, 50],
                  failures: [],
                  source: 'case',
                  statistics: {
                    count: 2,
                    mean: 50,
                    sample_variance: 0,
                    sample_stddev: 0,
                    perfect: 0,
                    full_rate: 0,
                    precise: true,
                    all_zero: false,
                  },
                },
              ],
            },
            {
              case_id: 'c3',
              versions: [{ attempt: 0, scores: [100], failures: [], source: 'ledger', statistics: null }],
            },
          ],
        },
        holdout: null,
      },
    };

    const m = computeDashboardMetrics(report);
    expect(m.stablePassRate.completeCases).toBe(2);
    expect(m.stablePassRate.label).toBe('未知');
    expect(m.extremePassRate.completeCases).toBe(2);
    expect(m.extremePassRate.label).toBe('未知');
  });

  it('computes line diff accurately and switches dashboard mode cleanly', () => {
    const diff = computeLineDiff('a\nb\nc', 'a\nb2\nc\nd');
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(
      shouldShowDashboard({
        experiment: { exp_id: 'e1', source_id: 's1', current_round: 2, name: 'x', status: 'draft' },
        experimentDetail: null,
        report: null,
        round: 1,
      }),
    ).toBe(true);
    expect(
      shouldShowDashboard({
        experiment: { exp_id: 'e1', source_id: 's1', current_round: 1, name: 'x', status: 'draft' },
        experimentDetail: null,
        report: null,
        round: 1,
      }),
    ).toBe(false);
  });
});
