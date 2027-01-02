import { expect, it } from "vitest";
import {
  evaluationInputs, externalReport, projectLedgerFits, recordExternal, withinProjectBudget, type ExternalRecord,
} from "../src/experiments/external.js";
import { projectTrialBudget } from "../src/project/evaluation.js";

const baseline = {split:"train",side:"baseline"};
const candidate = {kind:"candidate",candidate_id:"winner",text:"candidate"};
const slot = {case_id:"a",repeat:1,trial_id:"answer",trace_filepath:"traces/answer"};
const missing = {...slot,score:null,error_reason:"grading_failed"};

function fixture() {
  const split = {diagnostic:["a","b"],holdout:["c"]};
  const budget = projectTrialBudget(split, 2);
  const project = {id:"p1",limit:budget.max_trials,split};
  const row = {state:{project,split:structuredClone(split),train_runs_per_case:2},runsPerCase:2,status:"running"};
  const ledger:ExternalRecord = {
    before:"v0",trials:{},inputs:{plan_id:project.id,train_runs_per_case:2,runs_per_case:2,concurrency:2,...budget},
  };
  const send = (report:object) => recordExternal(row,ledger,report);
  return {
    row, ledger, send,
    submit:(...trials:object[]) => send({...baseline,kind:"trials",trials}),
    inputs:(arm:object=baseline) => evaluationInputs(row,ledger,arm),
    progress:() => externalReport(row,ledger).trial_progress,
  };
}

it("reserves the two full test arms even when a candidate is registered before the baseline", () => {
  const {send,inputs,progress,ledger} = fixture();
  expect(ledger.inputs).toMatchObject({max_trials:12,dynamic_trials:false,
    trial_budget:{estimated_train:8,max_train:8,estimated_test:4,max_test:4}});
  send(candidate);
  send(candidate);
  const arm = {split:"train",side:"candidate",candidate_id:candidate.candidate_id};
  const dispatch = {...arm,kind:"progress",phase:"dispatching",batch_size:2};
  send(dispatch);
  send(dispatch);
  expect(inputs(arm)).toMatchObject({repetitions:2,case_ids:["a","b"],recorded:[]});
  expect(progress()).toMatchObject({max_trials:12,planned:12,scored:0});
  const snapshot = structuredClone(ledger);
  const extra = {...arm,candidate_id:"extra"};
  expect(() => send({...candidate,candidate_id:"extra"})).toThrow(/上限/);
  expect(() => inputs(extra)).toThrow();
  expect(() => send({...dispatch,...extra})).toThrow();
  expect(() => send({...extra,kind:"trials",trials:[{...slot,score:10}]})).toThrow();
  expect(ledger).toEqual(snapshot);
});

it("counts a missing grade once and accepts only a regrade of the same artifact", () => {
  const {submit,progress,ledger,inputs} = fixture();
  submit(missing);
  submit(missing);
  expect(progress()).toMatchObject({recorded:1,scored:0,invalid:1});
  const snapshot = structuredClone(ledger);
  const other = {case_id:"b",repeat:1,trial_id:"another",score:60};
  for (const patch of [{trial_id:"replacement"},{trial_id:undefined},{trace_filepath:"changed"}]) {
    expect(() => submit(other,{...slot,score:90,...patch})).toThrow(/复评/);
    expect(ledger).toEqual(snapshot);
  }
  submit({...slot,score:90});
  submit({...slot,score:90});
  expect(inputs().recorded).toEqual([{case_id:"a",repeat:1,trial_id:"answer",scored:true}]);
  expect(progress()).toMatchObject({recorded:1,scored:1,invalid:0});
  expect(ledger.failures).toEqual([{group:"train_baseline",trial:missing}]);
});

it.each(["baseline","candidate"])("keeps tests sealed until a dispatched %s training arm is fully graded", side => {
  const {send,inputs,progress,ledger} = fixture();
  if (side === "candidate") send(candidate);
  const arm = {split:"train",side,...(side === "candidate" && {candidate_id:candidate.candidate_id})};
  const submit = (...trials:object[]) => send({kind:"trials",...arm,trials});
  const freeze = () => send({kind:"freeze",side:"baseline"});
  send({kind:"progress",phase:"dispatching",...arm,batch_size:2});
  expect(freeze).toThrow(/回执/);
  submit({case_id:"a",repeat:2,score:0},{case_id:"b",repeat:1,score:60},{case_id:"b",repeat:2,score:80});
  expect(freeze).toThrow(/回执/);
  submit(missing);
  expect(freeze).toThrow(/原试次编号复评/);
  expect(ledger.final_side).toBeUndefined();
  expect(() => inputs({split:"test",side:"baseline"})).toThrow();
  expect(progress()).toMatchObject({recorded:4,scored:3,invalid:1});
  submit({...slot,score:90});
  submit({...slot,score:90});
  freeze();
  freeze();
  expect(progress()).toMatchObject({recorded:4,scored:4,invalid:0});
  expect(inputs({split:"test",side:"baseline"})).toMatchObject({case_ids:["c"]});
});

it("keeps a frozen historical gap readable without reopening training or releasing more tests", () => {
  const {submit,send,inputs,row,ledger} = fixture();
  submit({...missing,trial_id:undefined});
  expect(() => send({kind:"freeze",side:"baseline"})).toThrow(/重新确认新计划/);
  ledger.final_side = "baseline"; // A pre-upgrade freeze already disclosed the test split.
  expect(projectLedgerFits(row,ledger)).toBe(false);
  expect(() => inputs({split:"test",side:"baseline"})).toThrow();
  expect(() => submit({...slot,score:70})).toThrow();
  expect(externalReport(row,ledger)).toMatchObject({budget_status:"incompatible",
    budget_warning:expect.stringContaining("冻结时"),trial_progress:{recorded:1,invalid:1,scored:0}});
});

it.each(["execution_failed","verifier_download_failed"])("cannot substitute a fresh answer for %s", reason => {
  const {submit,send,row,ledger,progress} = fixture();
  const failed = {...missing,error_reason:reason};
  submit(failed);
  row.status = externalReport(row,ledger).status;
  expect(row.status).toBe("failed");
  submit(failed);
  expect(() => send({kind:"freeze",side:"baseline"})).toThrow(/重新确认新计划/);
  for (const trial_id of [slot.trial_id,"new"]) expect(() => submit({...slot,score:10,trial_id})).toThrow();
  expect(progress()).toMatchObject({recorded:1,scored:0,invalid:1});
});

it("preserves an unused training allowance without converting it into additional tests", () => {
  const {send,progress} = fixture();
  send({kind:"freeze",side:"baseline"});
  const batch = (side:string,count:number) => ({kind:"trials",split:"test",side,
    trials:Array.from({length:count},(_,i) => ({case_id:"c",repeat:i+1,score:70,trial_id:side+i}))});
  expect(() => send(batch("baseline",3))).toThrow();
  expect(progress().recorded).toBe(0);
  send(batch("baseline",2));
  send(batch("candidate",2));
  send({kind:"complete"});
  expect(progress()).toMatchObject({recorded:4,scored:4,planned:4,max_trials:12});
});

it("rejects a drifted split, handoff ceiling or old replacement before dispatch or receipt", () => {
  for (const drift of [
    ({row}:ReturnType<typeof fixture>) => {row.state.split.diagnostic[0] = "drift";},
    ({row}:ReturnType<typeof fixture>) => {row.state.project.limit = 14;},
    ({ledger}:ReturnType<typeof fixture>) => {ledger.inputs.max_trials = 14;},
    ({ledger}:ReturnType<typeof fixture>) => {ledger.inputs.dynamic_trials = true;},
    ({ledger}:ReturnType<typeof fixture>) => {ledger.inputs.trial_budget = {max_train:10,max_test:2};},
    ({ledger}:ReturnType<typeof fixture>) => {ledger.failures = [{group:"train_baseline",trial:missing}];},
  ]) {
    const ctx = fixture();
    ctx.submit({...slot,trial_id:"new",score:50});
    drift(ctx);
    expect(withinProjectBudget(ctx.row,ctx.ledger)).toBe(false);
    expect(() => ctx.inputs()).toThrow();
    expect(() => ctx.send(candidate)).toThrow();
    expect(() => ctx.submit({...slot,repeat:2,score:50})).toThrow();
  }
});

it("keeps an old in-budget result readable but requires a new claim to resume it", () => {
  const {ledger,row,submit} = fixture();
  submit({...slot,score:50});
  delete ledger.inputs.max_trials;
  delete ledger.inputs.trial_budget;
  ledger.inputs.dynamic_trials = true;
  expect(projectLedgerFits(row,ledger)).toBe(true);
  expect(withinProjectBudget(row,ledger)).toBe(false);
  expect(externalReport(row,ledger)).not.toHaveProperty("budget_warning");
});
