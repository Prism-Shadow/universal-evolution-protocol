import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { evaluationInputs, externalReport, recordExternal, type ExternalRecord } from "../src/experiments/external.js";

const script = new URL("../../../examples/external-evaluator/evaluate.mjs", import.meta.url).href;
const {evaluate} = await import(script);
const ids = (prefix:string,n:number) => Array.from({length:n},(_,i) => prefix+i);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(),"uep-eval-"));
  onTestFinished(() => rmSync(directory,{recursive:true,force:true}));
  const split = {diagnostic:ids("train",30),holdout:ids("test",50)};
  const row = {state:{split,train_runs_per_case:3},runsPerCase:3,status:"running"};
  const data:ExternalRecord = {before:"base", trials:{}, preflight:{matched:true},
    inputs:{concurrency:8,reproduction:{selection:"strict_train_improvement",max_updates:1,test_versions:"final"}}};
  const answers = new Map<string,string>();
  const driver = {
    identity:"mock-1",
    async answer({trial_id,skill_text}:{trial_id:string;skill_text:string}) {
      if (answers.has(trial_id)) throw new Error("Duplicate Student invocation");
      answers.set(trial_id,skill_text);
      return {artifact:"private:"+trial_id,n_input_tokens:123, trace:[
        {action:"tool",status:"error",output:"private"},{action:"private",status:"ok"}]};
    },
    async grade({trial_id,artifact}:{trial_id:string;artifact:string;regrade:boolean}) {
      if (artifact !== "private:"+trial_id) throw new Error("Changed artifact");
      return {score:answers.get(trial_id)==="base" ? 50 : 60};
    },
  };
  const report = (body:unknown) => recordExternal(row,data,body);
  const batch = (phase="train",candidate_id?:string) => ({
    directory,report,prepare:async () => driver,
    load:() => ({exp_id:"test",round:1,plan_id:"fixed",inputs:{concurrency:8,evaluation:evaluationInputs(row,data,
      {split:phase,side:candidate_id?"candidate":"baseline",candidate_id})}}),
  });
  return {batch,answers,driver,report,data,view:()=>externalReport(row,data)};
}

it("runs 90+90 training and 150+150 held-out attempts, regrading the original output only", async () => {
  const {driver,report,answers,data,batch,view} = fixture();
  const grade = driver.grade;
  let failed = "";
  driver.grade = async task => {
    if (!failed) {
      failed = task.trial_id;
      throw new Error("private verifier diagnostic");
    }
    return grade(task);
  };
  let dispatches = 0;
  const initial = await evaluate("run",{...batch(),progress(body:unknown) {
    dispatches++;
    report(body);
    expect(answers.size).toBe(0);
    expect(view()).toMatchObject({activity:{phase:"dispatching",batch_size:8},trial_progress:{scored:0}});
  }});
  expect(dispatches).toBe(1);
  expect(view()).not.toHaveProperty("activity");
  expect(initial).toMatchObject({answered:90,graded:89,missing:1,reported:90,queued:0});
  expect(initial.training[0]).toMatchObject({score:null,trace:[{action:"tool",status:"error"}]});
  expect(JSON.stringify(initial)).not.toContain("private");
  expect(() => report({kind:"freeze",side:"baseline"})).toThrow();
  expect((await evaluate("run",batch())).missing).toBe(1);
  driver.identity = "other-grader";
  await expect(evaluate("regrade",batch())).rejects.toThrow(/grader changed/);
  driver.identity = "mock-1";
  expect((await evaluate("regrade",batch())).graded).toBe(90);
  expect(data.failures?.[0]?.trial).toMatchObject({score:null,trial_id:failed,n_input_tokens:123});
  expect(answers.size).toBe(90);
  report({kind:"candidate",candidate_id:"V2",parent_id:"V0",text:"new"});
  await evaluate("run",batch("train","V2"));
  await expect(evaluate("run",batch("test"))).rejects.toThrow();
  expect(answers.size).toBe(180);
  report({kind:"freeze",side:"candidate",candidate_id:"V2"});
  await expect(evaluate("run",batch())).rejects.toThrow();
  for (const id of [undefined,"V2"]) {
    const test = await evaluate("run",batch("test",id));
    expect(test).toMatchObject({total:150,graded:150,reported:150});
    expect(test).not.toHaveProperty("training");
  }
  report({kind:"complete"});
  expect(answers.size).toBe(480);
  expect(view()).toMatchObject({status:"completed",verified:false,mean_delta:10,trial_progress:{scored:480}});
},90_000); // 1,440+ durable SQLite commits on the Windows runner.

it("caps active jobs, survives lost receipts, and stops when authorization disappears", async () => {
  const {driver,report,batch,answers} = fixture();
  const input = batch();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const answer = driver.answer;
  driver.answer = async task => { await hold; return answer(task); };
  const running = evaluate("run",{...input,async report(body:unknown) { report(body); throw new Error("lost receipt"); }});
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect(await evaluate("status",input)).toMatchObject({queued:82,running:8,reported:0});
    await expect(evaluate("run",input)).rejects.toThrow(/locked/);
  } finally { release(); }
  await expect(running).rejects.toThrow(/lost receipt/);
  expect(answers.size).toBe(8);
  const readOnly = {...input, report() { throw new Error("status must not report"); }};
  expect(await evaluate("status",readOnly)).toMatchObject({graded:8,reported:0,training:[]});
  let replays = 0;
  await expect(evaluate("run",{...input,load() {
    if (answers.size === 16) throw new Error("revoked");
    return input.load();
  }, report(body:unknown) {
    if (answers.size === 8) replays++;
    report(body);
  }})).rejects.toThrow(/revoked/);
  expect(replays).toBe(1);
  expect(answers.size).toBe(16);
  expect(await evaluate("status",readOnly)).toMatchObject({reported:16});
  expect(await evaluate("run",input)).toMatchObject({graded:90,reported:90});
  expect(answers.size).toBe(90);
});

it("checks an unacknowledged score against the ledger before starting more work", async () => {
  const {batch,answers,report} = fixture();
  const input = batch();
  await expect(evaluate("run",{...input, report(body:{trials:object[]}) {
    report({...body,trials:body.trials.map(t=>({...t,score:18}))});
    throw new Error("lost receipt");
  }})).rejects.toThrow(/lost receipt/);
  expect(await evaluate("status",input)).toMatchObject({reported:0,training:[]});
  await expect(evaluate("run",input)).rejects.toMatchObject({status:409});
  expect(answers.size).toBe(8);
});

it("replays unreported missing grades and regrades the saved artifacts in one call", async () => {
  const {batch,driver,answers,data} = fixture();
  const input = batch();
  const grade = driver.grade;
  driver.grade = async () => { throw new Error("grader offline"); };
  await expect(evaluate("run",{...input,report() { throw new Error("offline"); }})).rejects.toThrow(/offline/);
  driver.grade = task => {
    if (!task.regrade) throw new Error("Expected a confirmed missing grade");
    return grade(task);
  };
  expect(await evaluate("regrade",input)).toMatchObject({graded:8,missing:0,reported:8});
  expect(data.failures).toHaveLength(8);
  expect(answers.size).toBe(8);
});

it("retries only the approved missing training slot, preserving the prior receipt and valid zeroes", async () => {
  const {driver,batch,answers,data,report} = fixture();
  const input = batch();
  let first = "";
  driver.grade = async task => {
    if (!first) { first = task.trial_id; throw new Error("interrupted"); }
    return {score:0};
  };
  const {training} = await evaluate("run",input);
  const retry = {...input,approvedRetryId:first};
  await expect(evaluate("retry",input)).rejects.toThrow(/approved/);
  await expect(evaluate("retry",{...input,approvedRetryId:training[1].trial_id})).rejects.toThrow(/approved/);
  await expect(evaluate("retry",{...retry,report(body:unknown) {
    report(body); throw new Error("lost receipt");
  }})).rejects.toThrow(/lost receipt/);
  const restored = await evaluate("run",input);
  expect(restored.training.slice(1)).toEqual(training.slice(1));
  expect(restored.training[0]).toMatchObject({case_id:"train0",repeat:1,score:0});
  expect(restored.training[0].trial_id).not.toBe(first);
  expect(data.failures?.[0]?.trial).toMatchObject({trial_id:first,score:null});
  await expect(evaluate("retry",retry)).rejects.toThrow(/approved/);
  expect(answers.size).toBe(91);
});

it("never redispatches a replacement after an interruption or a second failure", async () => {
  const {driver,batch,answers} = fixture();
  const input = batch();
  driver.grade = async () => { throw new Error("no grade"); };
  const {training} = await evaluate("run",input);
  const retry = {...input, approvedRetryId:training[2].trial_id};
  const answer = driver.answer;
  driver.answer = async task => { await answer(task); throw new Error("lost answer"); };
  await expect(evaluate("retry",retry)).rejects.toThrow(/Unresolved/);
  await expect(evaluate("retry",retry)).rejects.toThrow(/approved/);
  expect(await evaluate("status",input)).toMatchObject({unresolved:1,reported:89});
  Object.assign(driver,{recover:({trial_id}:{trial_id:string}) => ({artifact:"private:"+trial_id})});
  expect(await evaluate("run",input)).toMatchObject({missing:90,reported:89});
  await expect(evaluate("retry",retry)).rejects.toThrow(/approved/);
  expect(answers.size).toBe(91);
});

it("can regrade a missing replacement without dispatching a third answer", async () => {
  const {driver,batch,answers} = fixture();
  const input = batch();
  let original = "";
  driver.grade = async task => {
    if (!original) original = task.trial_id;
    if (!task.regrade && (task.trial_id === original || answers.size > 90)) throw new Error("grader offline");
    return {score:55};
  };
  await evaluate("run",input);
  expect(await evaluate("retry",{...input,approvedRetryId:original})).toMatchObject({missing:1,reported:89});
  expect(await evaluate("regrade",input)).toMatchObject({missing:0,reported:90});
  expect(answers.size).toBe(91);
});

it("keeps fixed project slots across restart and refuses new answers on retry", async () => {
  const {driver,answers,batch} = fixture();
  let first = "";
  let executorConcurrency = 4;
  driver.grade = async task => {
    if (!first) first = task.trial_id;
    if (task.trial_id === first && !task.regrade) throw new Error("missing");
    return {score:55};
  };
  const input = batch();
  const limited = {...input, load() {
    const live = input.load();
    return {...live,inputs:{...live.inputs,dynamic_trials:false,max_trials:480,executor_concurrency:executorConcurrency,
      trial_budget:{max_train:180,max_test:300}}};
  }};
  expect(await evaluate("run", limited)).toMatchObject({missing:1,reported:90});
  await expect(evaluate("retry",{...limited,approvedRetryId:first})).rejects.toThrow(/regrading only/);
  executorConcurrency = 2; // A renewed grant can tighten the local ceiling.
  expect(await evaluate("regrade",limited)).toMatchObject({missing:0,reported:90});
  expect(await evaluate("run",limited)).toMatchObject({missing:0,reported:90});
  await expect(evaluate("run",{...limited,load() {
    const live = limited.load();
    live.inputs.evaluation.skill_text = "changed";
    return live;
  }})).rejects.toThrow(/arm changed/);
  expect(answers.size).toBe(90);
});

it("checks legacy replacement attempts across sides before dispatching a fixed plan", async () => {
  const {batch,answers,report,driver} = fixture();
  driver.grade = async () => { throw new Error("missing"); };
  const {training} = await evaluate("run",batch());
  await evaluate("retry",{...batch(),approvedRetryId:training[0].trial_id});
  expect(answers.size).toBe(91);
  const input = batch();
  const freshArm = {...input.load().inputs.evaluation,side:"candidate",candidate_id:"V1",skill_text:"candidate",recorded:[]};
  const next = {...input,report,load:()=>({...input.load(),inputs:{concurrency:8,dynamic_trials:false,
    max_trials:480,trial_budget:{max_train:180,max_test:300},evaluation:freshArm}})};
  await expect(evaluate("run", next)).rejects.toThrow(/checkpoints conflict/);
  expect(answers.size).toBe(91);
});

it("stops before dispatch when a reserved split is missing or the reviewed plan changes", async () => {
  const {batch,answers} = fixture();
  const input = batch();
  for (const override of [
    {executor_concurrency:0}, {executor_concurrency:1.5}, {dynamic_trials:false},
    {dynamic_trials:false,trial_budget:{max_train:180,max_test:300},max_trials:479},
    {dynamic_trials:false,trial_budget:{max_train:178,max_test:302},max_trials:480},
    {dynamic_trials:false,trial_budget:{max_train:180,max_test:300},max_trials:480,runs_per_case:2},
    {dynamic_trials:false,trial_budget:{max_train:180,max_test:300},max_trials:480,estimated_trials:200},
  ]) {
    await expect(evaluate("run",{...input,load() {
      const live = input.load();
      return {...live,inputs:{...live.inputs,...override}};
    }})).rejects.toThrow(/Invalid/);
  }
  let loads = 0;
  await expect(evaluate("run",{...input,load() {
    const live = input.load();
    return {...live,inputs:{...live.inputs,executor_concurrency:++loads > 1 ? 1 : 2}};
  }})).rejects.toThrow(/Plan changed/);
  expect(answers.size).toBe(0);
});

it.each([1,8])("resolves %i unknown invocations before starting new Student calls", async missing => {
  const {driver,batch,answers} = fixture();
  const answer = driver.answer;
  let count = 0;
  driver.answer = async task => {
    const result = await answer(task);
    if (++count <= missing) throw new Error("lost artifact");
    return result;
  };
  const input = batch();
  await expect(evaluate("run",input)).rejects.toThrow(/Unresolved/);
  await expect(evaluate("run",input)).rejects.toThrow(/Unresolved/);
  expect(answers.size).toBe(8);
  expect(await evaluate("status",input)).toMatchObject({running:0,unresolved:missing,reported:8-missing,queued:82});
  driver.answer = answer;
  Object.assign(driver,{recover:({trial_id}:{trial_id:string}) => ({artifact:"private:"+trial_id})});
  expect(await evaluate("run",input)).toMatchObject({graded:90,reported:90});
  expect(answers.size).toBe(90);
});

it("does not submit a score that failed to persist and regrades only saved outputs", async () => {
  const {batch,answers,view} = fixture();
  const input = batch();
  await evaluate("status",input);
  const db = new DatabaseSync(join(input.directory,readdirSync(input.directory)[0]!,"checkpoint.sqlite"));
  try {
    db.exec(`CREATE TRIGGER reject_trial BEFORE INSERT ON checkpoints
      WHEN NEW.value LIKE '%"trial":%' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    await expect(evaluate("run",input)).rejects.toThrow(/Unresolved/);
    expect(view().trial_progress.scored).toBe(0);
    db.exec("DROP TRIGGER reject_trial");
    expect(await evaluate("regrade",input)).toMatchObject({queued:82,graded:8,reported:8});
    expect(answers.size).toBe(8);
  } finally { db.close(); }
});

it.each([[2,3,4,2],[1,3,30,8],[2,3,4,0],[1,3,4,1]])("schedules %i/%i at authorized concurrency %i with local cap %i", async (train,test,ceiling,localCap) => {
  const {driver,batch,data,report,answers} = fixture();
  const split = {diagnostic:["a","b"],holdout:["c","d"]};
  const row = {state:{split,train_runs_per_case:train},runsPerCase:test,status:"running"};
  data.inputs = {concurrency:ceiling,executor_concurrency:2};
  let active=0,peak=0;
  const run = async (phase:string,side:string) => {
    const arm={split:phase,side,...(side==="candidate" && {candidate_id:"C1"})};
    const request = {
      directory:batch().directory, report:(value:unknown)=>recordExternal(row,data,value),
      prepare:async()=>({...driver,...(localCap && {maxConcurrency:localCap}),answer:async (task:Parameters<typeof driver.answer>[0])=>{
        peak=Math.max(peak,++active);
        await Promise.resolve();
        active--;
        return driver.answer(task);
      }}),
      load:()=>({exp_id:"e",round:1,plan_id:"p",inputs:{...data.inputs,evaluation:evaluationInputs(row,data,arm)}}),
    };
    await evaluate("run",request);
    await evaluate("run",request);
  };
  await run("train","baseline");
  report({kind:"candidate",candidate_id:"C1",text:"proposal"});
  await run("train","candidate");
  report({kind:"freeze",side:"candidate",candidate_id:"C1"});
  await run("test","baseline");
  await run("test","candidate");
  recordExternal(row,data,{kind:"complete"});
  expect(answers.size).toBe(4*(train+test));
  expect(peak).toBe(Math.min(2,localCap || ceiling));
  expect(data.inputs.concurrency).toBe(ceiling);
  expect(externalReport(row,data)).toMatchObject({status:"completed",mean_delta:10});
});
