import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import Panel from '../src/Panel';
import { parseBenchmark } from '../src/BenchmarkPicker';
import { createCanvas, computeNodeStates } from '../src/canvasState';
import { draftReferences, restoreDraft } from '../src/draftStorage';
import { HandoffReview, mergeProgress, RunContext, scoringPercent, TrialMeter } from '../src/RunMonitor';
import { normalizeSseEvent } from '../src/run-stream';
import { decisionSummary } from '../src/engine-dashboard';
import { evaluateApplyEligibility } from '../src/deliveryModel';
import { reconcileDeployStatus } from '../src/deliveryClient';
import type { Api, Draft } from '../src/contract';
import type { RoundReport } from '../src/reportTypes';

const source = {source_id:'demo', driver:'codex',name:'Codex CLI'};
const target = {source_id:'demo',target_id:'skill:demo',scope:'project',version:'v:1',backup_ref:'ref'};
const overview = {namespace:'test',sources:[source],targets:[],benchmarks:[],experiments:[],session:{}};
const connector = {sourceId:'demo',driver:'codex'};
const gate_policy = 'holdout_mean_gt_3pp_v1';

it('keeps copying separate from authorization and requires a real binding for the current chat', () => {
  const query = vi.fn();
  function render(status:string, host:'penguin'|'browser', id?:string) {
    const handoff = {exp_id:'exp',round:1,plan_id:'plan',canvas_id:'canvas',handoff_id:'h',
      prompt:'review',status,expires_at:'2099-01-01'};
    const destination = {host,overview:{...overview,session:{project_id:'p',agent_id:'a',host_session_id:id}}};
    return renderToStaticMarkup(<RunContext.Provider value={{handoff,events:[],state:'idle',busy:false,query}}>
      <HandoffReview destination={destination} reset={vi.fn()}/>
    </RunContext.Provider>);
  }
  expect(render('pending','penguin','here')).toContain('授权本次启动');
  expect(render('pending','penguin','here')).not.toContain('新建会话并发送');
  expect(render('authorized','penguin','here')).toContain('发送到当前 Penguin 会话');
  expect(render('authorized','penguin')).not.toContain('发送到当前 Penguin 会话');
  expect(render('authorized','penguin')).toContain('新建会话并发送');
  expect(render('authorized','browser','here')).not.toContain('发送到当前 Penguin 会话');
  expect(render('claimed','penguin','here')).not.toContain('新建会话并发送');
  expect(query).not.toHaveBeenCalled();
});

it('requires explicit connection, backup and history decisions, preserving reference-only drafts', () => {
  const states = (draft:Draft) => computeNodeStates(createCanvas('demo', draft),overview);
  expect(states({})).toEqual({agent:'current', adapter:'locked',skill:'locked',sessions:'locked',bench:'locked',engine:'locked',delivery:'locked'});
  expect(states({source})).toMatchObject({adapter:'current',skill:'locked'});
  expect(states({source,connector,target:{...target,backup_ref:undefined}}).sessions).toBe('locked');
  expect(states({source,connector,target}).bench).toBe('locked');
  const refs = draftReferences({source,connector,target,history:'skipped',planRef:{expId:'demo',round:1,planId:'plan'}});
  const restored = restoreDraft(refs,{});
  expect(restored).toMatchObject({connector,history:'skipped',target:{backup_ref:'ref'},planRef:{planId:'plan'}});
  expect(states({...restored,source}).bench).toBe('locked');
});

it('offers an explicit connect action only for a pending source and never scans on render', () => {
  const api = vi.fn();
  function render(pending_connection:boolean) {
    return renderToStaticMarkup(<Panel api={api} node="adapter" overview={overview} canvasId="c" round={1}
      draft={{source:{...source,pending_connection}}} bind={vi.fn()} open={vi.fn()} setDraft={vi.fn()} setRound={vi.fn()} refresh={vi.fn()}/>);
  }
  expect(render(true)).toContain('使用内置 Adapter');
  expect(render(false)).toContain('检查现有连接');
  expect(render(true)).toContain('连接 Codex CLI');
  expect(api).not.toHaveBeenCalled();
});

it('preserves 30/50 and rejects duplicates or unassigned groups', () => {
  const rows = Array.from({length:80},(_,i)=>({case_id:`c${i}`,question:`Q${i}`,rubric:'score'}));
  const data = {benchmark_id:'demo',name:'Demo',diagnostic:rows.slice(0,30),holdout:rows.slice(30)};
  expect(parseBenchmark(data)).toEqual(data);
  expect(() => parseBenchmark({...data,holdout:[rows[0]]})).toThrow(/重复/);
  expect(() => parseBenchmark({...data,holdout:[]})).toThrow(/测试集/);
});

const progress = {scored:168,planned:480,max_trials:570,invalid:1,unconfirmed:2,interrupted:0,retry_trials:0};
const report = {exp_id:'exp',round:1,run_id:'r',seq:5,status:'running',runs_per_case:2,completed:0,trial_progress:progress};
it('takes L3 counters, not completed cases, elapsed time or duplicate events', () => {
  const event = normalizeSseEvent('r','6','diagnostic.retry',{trial_progress:{...progress,planned:570,retry_trials:90}},0);
  expect(scoringPercent(progress)).toBe(35);
  expect(scoringPercent({...progress,scored:0})).toBe(0);
  expect(scoringPercent({...progress,scored:479})).toBe(99);
  expect(scoringPercent({...progress,planned:0})).toBeUndefined();
  const updated = mergeProgress(report,event);
  expect(scoringPercent(updated?.trial_progress)).toBe(29);
  expect(mergeProgress(updated,event)).toBe(updated);
  expect(mergeProgress(updated,{...event,run_id:'other',seq:7})).toBe(updated);
  expect(mergeProgress(updated,{...event,seq:7,event:'case.completed',trial_progress:undefined})?.trial_progress?.scored).toBe(168);
  const render = (status:string) => renderToStaticMarkup(<RunContext.Provider value={{report:{...report,status},events:[],state:'live',busy:false,query:vi.fn()}}><TrialMeter compact/></RunContext.Provider>);
  expect(render('queued')).not.toContain('%');
  expect(render('paused')).toContain('35%');
  expect(render('running')).toContain('已计分 168 / 480');
});

it('allows regressions under the mean gate but not exactly 3pp, missing trials or invalid proof', () => {
  const completed = {...report,status:'completed',gate_policy,gate:'approved',proof_valid:true,proof_issued:true,selected_attempt:1};
  const allow = (delta:number, trials=4, proof=true) => {
    const candidate = {mean:70+delta,scored_trials:trials};
    const pair = {attempt:1,regressed:1,paired_cases:2,mean_delta:delta,baseline:{mean:70,scored_trials:4},candidate};
    const data = {...completed,proof_valid:proof,statistics:{holdout:{planned_cases:2,comparisons:[pair]}}} as unknown as RoundReport;
    return evaluateApplyEligibility(data,{round:1,candidate_hash:'digest'} as never,{canDeploy:true} as never,
      {gate:'approved',verdictKind:'ready_apply',proofIssued:true,proofValid:true,holdoutTested:true} as never).allowed;
  };
  expect(allow(3)).toBe(false);
  expect(allow(3.01)).toBe(true);
  expect(allow(3.01,3)).toBe(false);
  expect(allow(3.01,4,false)).toBe(false);
  expect(decisionSummary({...completed,regressions:[{split:'holdout'} as never]}).label).toContain('验证通过');
});

it('requires a matching live readback in addition to the deployment receipt', async () => {
  const version = {binding_id:'demo',digest:'candidate',generation:2};
  const detail = {exp_id:'exp',source_id:'demo',gate_policy,target_replica:{...target,current_version:version},
    rounds:[{round:1,candidate_hash:'hash',deployed:{request_id:'request'},write_receipt:{binding_id:'demo',restore_ref:'ref',applied_version:version}}]};
  const check = async (live:string) => {
    const api = vi.fn(async(path:string) => path.endsWith('/preview') ? {target:{...target,version:live}} : path.endsWith('/report') ? {...report,gate_policy,applied:true} : {experiment:detail});
    return (await reconcileDeployStatus(api as Api,'exp',1,'request','hash')).reconcile.outcome;
  };
  expect(await check('candidate:2')).toBe('confirmed');
  expect(await check('external:3')).toBe('conflict_external');
});
