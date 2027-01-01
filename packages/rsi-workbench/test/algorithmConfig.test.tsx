import { renderToStaticMarkup as render } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { draftReferences, restoreDraft } from '../src/draftStorage';
import { AlgorithmSettings, BudgetReview } from '../src/AlgorithmSettings';
import { matchesConfig, officePreset, readConfig, reviewable, toForm } from '../src/algorithmConfig';
import { runPlanVerification } from '../src/engine-plan';
import { HandoffReview, RunContext, TrialMeter, type Handoff } from '../src/RunMonitor';

const form = toForm(officePreset);
const receipt = {
  algorithm_config:officePreset, estimated_trials:16, max_trials:18,
  trial_budget:{estimated_train:4, estimated_test:12, max_train:6, max_test:12},
};
const draft = {
  source:{source_id:'src',driver:'codex',name:'Codex'},
  target:{source_id:'src',scope:'default',target_id:'skill:office-v0'},
  benchmark:{benchmark_id:'bank',name:'Demo',diagnostic:2,holdout:2},
};

it('round-trips the Office preset and rejects incomplete edits', () => {
  const html = render(<AlgorithmSettings algorithm="skillopt" form={form} change={vi.fn()}/>);
  expect(html).toContain('实验四');
  expect(html).toContain('训练首次严格提分');
  expect(restoreDraft(draftReferences({...draft,algorithmForm:form}),{}).algorithmForm).toEqual(form);
  expect(readConfig({...form,parameters:'{"a":true,"b":10}'} )?.parameters).toEqual({a:true,b:10});
  for (const bad of [{max_updates:51},{max_updates:0},{max_updates:1.1},{parameters:'{"x":"invalid"}'},
    {parameters:'[]'},{parameters:'{'},{parameters:'{"token_secret":3}'}]) expect(readConfig({...form,...bad})).toBeUndefined();
});

it('keeps legacy requests unchanged, opts in explicitly and checks the server response', async () => {
  async function preview(enabled:boolean, useConfig:boolean, changed = {}, trainRuns?:string) {
    const api = vi.fn().mockResolvedValueOnce({experiment:{exp_id:'e',current_round:1}}).mockResolvedValueOnce({
      plan_id:'plan', target:draft.target, benchmark_id:'bank', mode:'evolve', algorithm:'skillopt', execution:'external',
      train_runs_per_case:1, runs_per_case:3, diagnostic:2, holdout:2, retry_trials:0, max_trials:16,
      ...(useConfig && receipt), ...changed,
    });
    const options = {api, draft:{...draft, trainRuns, algorithmForm:useConfig ? form : undefined}, canvasId:'canvas', round:1,
      mode:'evolve' as const, externalTrainRuns:1, runsPerCase:3, algorithm:'skillopt', signature:'s', candidateText:'',
      supportsConfig:enabled};
    const result = await runPlanVerification(options);
    return {result, body:api.mock.calls[0]?.[1]};
  }
  for (const enabled of [false,true]) {
    const old = await preview(enabled,false);
    expect(old.result.confirmed).toBeDefined();
    expect(old.body).not.toHaveProperty('algorithm_config');
  }
  expect((await preview(false,true)).body).toBeUndefined();
  const multi = await preview(true,true,{train_runs_per_case:2,estimated_trials:20,max_trials:24,
    trial_budget:{estimated_train:8,max_train:12,estimated_test:12,max_test:12}},'2');
  expect(multi.body.train_runs_per_case).toBe(2);
  expect(multi.result.confirmed).toBeDefined();
  expect((await preview(true,true,{},'2')).result.confirmed).toBeUndefined();
  expect((await preview(true,true,{},'0')).body).toBeUndefined();
  const selected = await preview(true,true);
  expect(selected.body.algorithm_config).toEqual(officePreset);
  expect(selected.body).not.toHaveProperty('reproduction');
  expect(selected.result.confirmed).toBeDefined();
  for (const diff of [{algorithm_config:undefined},{algorithm_config:{...officePreset,max_updates:3}},
    {trial_budget:undefined},{estimated_trials:17},{max_trials:99}]) {
    expect((await preview(true,true,diff)).result.confirmed).toBeUndefined();
  }
});

it('shows budget and stopping rules before authorization and checks strict Teacher policy', () => {
  const html = render(<BudgetReview receipt={receipt}/>);
  for (const label of ['预计计分 16 次','最多 18 次','训练预计 4 次','独立测试预计 12 次','首次严格提分','保留 V0','沿用接收 Prompt']) {
    expect(html).toContain(label);
  }
  const strict = {...officePreset, teacher_model:'configured-teacher',teacher_thinking:'high'};
  expect(reviewable(receipt,strict)).toBe(false);
  expect(matchesConfig(officePreset,{...receipt,algorithm_config:{...officePreset,parameters:{max_rules:6}}})).toBe(false);
  const text = render(<BudgetReview receipt={{...receipt,algorithm_config:undefined}} recipe={strict}/>);
  expect(text).toContain('configured-teacher（high）');
  expect(text).not.toContain('沿用接收');
});

const handoff = {...receipt, status:'pending', prompt:'sample', exp_id:'e', round:1, canvas_id:'a',plan_id:'p',
  handoff_id:'h', execution:'external' as const, expires_at:'2099-01-01'};
const live = {events:[], state:'idle' as const, busy:false, query:vi.fn(), handoff};

it('requires the fixed project budget and shows both reservations before authorization', () => {
  const fixed = {...handoff, dynamic_trials:false, estimated_trials:8, max_trials:8, algorithm_config:undefined,
    diagnostic:1, holdout:1, runs_per_case:2, train_runs_per_case:2,
    trial_budget:{estimated_train:4,max_train:4,estimated_test:4,max_test:4}};
  const show = (item:Handoff) =>
    render(<RunContext.Provider value={{...live,handoff:item}}><HandoffReview reset={vi.fn()}/></RunContext.Provider>);
  const html = show(fixed);
  expect(html).toContain('项目最多作答 8 次，含训练 4 次和独立测试 4 次');
  expect(html).toContain('追加作答需重新确认计划');
  expect(html).not.toMatch(/disabled=""[^>]*>授权本次启动/);
  for (const change of [{trial_budget:undefined}, {max_trials:10}, {runs_per_case:3}, {holdout:undefined},
    {trial_budget:{estimated_train:2,max_train:2,estimated_test:6,max_test:6}},
    {trial_budget:{...fixed.trial_budget,max_train:5,max_test:3}}]) {
    const invalid = {...fixed,...change};
    expect(matchesConfig(undefined,invalid)).toBe(false);
    expect(reviewable(invalid)).toBe(false);
    expect(show(invalid)).toMatch(/disabled=""[^>]*>授权本次启动/);
  }
});

it('keeps custom fields editable for the Office implementation and excludes editor state from the request', () => {
  const custom = {...form,custom:true} as const;
  const html = render(<AlgorithmSettings algorithm="skillopt" form={custom} change={vi.fn()}/>);
  expect(html).toContain('实现版本');
  expect(readConfig(custom)).toEqual(officePreset);
});

it('distinguishes the concurrency ceiling from the number of active executors', () => {
  const slots = {concurrency:4,executor_concurrency:2};
  const html = render(<BudgetReview receipt={{...receipt,...slots}}/>);
  expect(html).toContain('授权并发上限 4');
  expect(html).toContain('同时最多运行 2 题');
  expect(render(<BudgetReview receipt={slots}/>)).toContain('分批执行');
  expect(render(<BudgetReview receipt={{concurrency:2,executor_concurrency:2}}/>)).toBe('');
});

it('places the budget on the actual pending handoff', () => {
  const html = render(<RunContext.Provider value={live}><HandoffReview reset={vi.fn()}/></RunContext.Provider>);
  expect(html).toContain('预计计分 16 次');
  expect(html).toContain('跳过独立测试');
});

it('reports a skipped test without displaying an invitation to run again', () => {
  const done = {...handoff,status:'completed',external_report:{status:'completed',test_skipped_reason:'no_training_improvement',test:{}}};
  const html = render(<RunContext.Provider value={{...live,handoff:done}}><HandoffReview reset={vi.fn()}/></RunContext.Provider>);
  expect(html).toContain('已跳过独立测试');
  expect(html).not.toMatch(/授权本次启动|分差|复制 Prompt/);
});

it('keeps historical overages visible even when training stopped before the independent test', () => {
  for (const budget_status of ['exceeded','incompatible'] as const) {
    const done = {...handoff, status:'completed', external_report:{status:'completed', budget_status,
      test_skipped_reason:'no_training_improvement', trial_progress:{scored:8,recorded:10,planned:8,max_trials:8}}};
    for (const component of [<TrialMeter compact/>,<HandoffReview reset={vi.fn()}/>]) {
      const html = render(<RunContext.Provider value={{...live,handoff:done}}>{component}</RunContext.Provider>);
      expect(html).toContain(budget_status === 'exceeded' ? '已超出评测预算' : '历史记录与批准的评测计划不一致');
      expect(html).toContain('已记录 10 次作答，批准上限 8 次');
      expect(html).not.toMatch(/授权本次启动|复制 Prompt|已跳过独立测试|100%/);
    }
  }
});
