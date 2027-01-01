import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { evaluationInputs, externalReport, recordExternal, testCandidateIds, type ExternalRecord } from "../src/experiments/external.js";
import { externalPrompt } from "../src/experiments/external-prompt.js";
import { parseAlgorithmConfig, parseReproduction } from "../src/experiments/reproduction.js";

const ids = (prefix:string,n:number) => Array.from({length:n},(_,i) => prefix+i);
const split = {diagnostic:ids("train",30),holdout:ids("test",50)};
function fixture(test_versions = "accepted") {
  const row = {state:{split,train_runs_per_case:1},runsPerCase:3,status:"running"};
  const data:ExternalRecord = {
    inputs:{reproduction:{selection:"strict_train_improvement",max_updates:2,test_versions}},
    preflight:{matched:true}, before:"original", trials:{},
  };
  return {
    data,
    inputs:(value:unknown) => evaluationInputs(row,data,value),
    send:(body:unknown) => recordExternal(row,data,body),
    view:(review=false) => externalReport(row,data,review),
  };
}
const arm = (id:string) => id === "V0" ? {side:"baseline"} : {side:"candidate",candidate_id:id};
const propose = (id:string,parent:string) =>
  ({kind:"candidate",candidate_id:id,parent_id:parent,text:"skill-"+id,reason:"private note"});
const freeze = (id:string) => ({kind:"freeze", ...arm(id)});
function batch(id:string,score:number,phase:"train"|"test"="train") {
  const rows = phase === "train" ? split.diagnostic : split.holdout;
  return {kind:"trials",split:phase,...arm(id),trials:rows.flatMap(case_id =>
    Array.from({length:phase === "train" ? 1 : 3},(_,i) => {
      const trial_id = [id,case_id,i].join("-");
      return {case_id,repeat:i+1,score,trial_id,trace_filepath:"traces/"+trial_id};
    }))};
}

it("returns only the requested approved Skill, cases and recorded slots after preflight", () => {
  const {data,inputs,send} = fixture();
  const baseline = {split:"train", side:"baseline"};
  delete data.preflight;
  expect(() => inputs(baseline)).toThrow(/预检/);
  data.preflight = {matched:true};
  for (const invalid of [null, [], {}, {...baseline,split:"unknown"}, {...baseline,side:"other"},
    {...baseline,candidate_id:"V1"}, {...baseline,skill_text:"override"}, {...baseline,repetitions:2},
    {...baseline,case_ids:["private"]}, {...baseline,split:"test"}]) {
    expect(() => inputs(invalid)).toThrow();
  }
  const v0 = batch("V0",0);
  send({...v0,trials:[v0.trials[0],{...v0.trials[1],score:null,error_reason:"private"}]});
  expect(inputs(baseline)).toEqual({...baseline, skill_text:"original", case_ids:split.diagnostic, repetitions:1,
    recorded:[{case_id:"train0",repeat:1,trial_id:"V0-train0-0",scored:true},
      {case_id:"train1",repeat:1,trial_id:"V0-train1-0",scored:false}]});
  send(v0);
  const candidate = {split:"train",...arm("V1")};
  expect(() => inputs(candidate)).toThrow();
  send(propose("V1","V0"));
  expect(inputs(candidate)).toEqual({...candidate,skill_text:"skill-V1",case_ids:split.diagnostic,repetitions:1,recorded:[]});
  send(batch("V1",10));
  send(freeze("V1"));
  expect(() => inputs(candidate)).toThrow();
  expect(() => inputs(baseline)).toThrow();
  const selected = {...candidate,split:"test"};
  expect(() => inputs({split:"test",side:"candidate"})).toThrow();
  expect(inputs(selected)).toEqual({...selected,skill_text:"skill-V1",case_ids:split.holdout,repetitions:3,recorded:[]});
  send(batch("V0",10,"test"));
  send(batch("V1",20,"test"));
  expect(inputs(selected).recorded).toHaveLength(150);
  send({kind:"complete"});
  expect(() => inputs(selected)).toThrow();
});

it("requires explicit version IDs for new input queries while keeping ordinary trial reports compatible", () => {
  const {data,inputs,send} = fixture();
  data.inputs = {};
  send({kind:"candidate",text:"only candidate"});
  expect(() => inputs({split:"train",side:"candidate"})).toThrow();
  send({kind:"trials",split:"train",side:"candidate",trials:[{case_id:"train0",repeat:1,score:50}]});
  expect(inputs({split:"train",...arm("V1")}).recorded).toEqual([{case_id:"train0",repeat:1,scored:true}]);
  send(freeze("V0"));
  send(batch("V0",60,"test"));
  expect(inputs({split:"test",side:"baseline"}).recorded).toHaveLength(150);
  expect(inputs({split:"test",side:"candidate"})).toEqual({
    split:"test",side:"candidate",skill_text:"original",case_ids:split.holdout,repetitions:3,recorded:[],
  });
  expect(() => inputs({split:"test",...arm("V1")})).toThrow();
});

it("accepts observed thinking for an ordinary plan with no declared effort", () => {
  const { data, send } = fixture();
  data.inputs = { student: "student-a", thinking: "unresolved" };
  const request = batch("V0", 60);
  const submit = (thinking: string) => send({ ...request, trials: [{
    ...request.trials[0], evidence: { skill_access: "unconfirmed", thinking },
  }] });
  expect(() => submit("unresolved")).toThrow();
  submit("medium");
  expect(data.trials.train_baseline).toBeDefined();
  data.inputs.thinking = "high";
  expect(() => submit("medium")).toThrow(/答题环境/);
});

it("retains V1 on a regression without silently changing the Agent's freeze request (390 trials)", () => {
  const {data,send,view} = fixture();
  send(batch("V0",60));
  send(propose("V1","V0"));
  send(batch("V1",75));
  send(propose("V2","V1"));
  send(batch("V2",65));
  expect(() => send(freeze("V2"))).toThrow(/严格提分/);
  expect(() => send(freeze("V0"))).toThrow(/严格提分/);
  expect(data.final_side).toBeUndefined();
  expect(testCandidateIds(data)).toEqual([]);
  expect(() => send(propose("V3","V1"))).toThrow(/上限/);
  send(freeze("V1"));
  send(freeze("V1"));
  expect(testCandidateIds(data)).toEqual(["V1"]);
  expect(() => send(batch("V2",99,"test"))).toThrow();
  send(batch("V0",45,"test"));
  send(batch("V1",70,"test"));
  send({kind:"complete"});
  expect(view(true)).toMatchObject({
    trial_progress:{planned:390,scored:390},verified:false,final_candidate_id:"V1",candidate:"skill-V1",
    candidates:[{parent_id:"V0",accepted:true,reason:"private note",test:{score_mean:70}},
      {parent_id:"V1",accepted:false,train:{score_mean:65}}],
  });
  expect(view().candidates[1]).not.toHaveProperty("test");
  expect(JSON.stringify(view())).not.toMatch(/private note|traces\//);
});

it.each([["accepted",540],["final",390]] as const)("checks the frozen test matrix for %s", (policy,total) => {
  const {data,send,view,inputs} = fixture(policy);
  send(batch("V0",60));
  send(propose("V1","V0"));
  send(batch("V1",70));
  expect(() => send(propose("V2","V0"))).toThrow(/父版本/);
  send(propose("V2","V1"));
  expect(view().trial_progress).toMatchObject({planned:390,scored:60});
  send(batch("V2",80));
  expect(() => send(freeze("V1"))).toThrow();
  send(freeze("V2"));
  expect(testCandidateIds(data)).toEqual(policy === "accepted" ? ["V1","V2"] : ["V2"]);
  expect(view().trial_progress.planned).toBe(total);
  send(batch("V0",45,"test"));
  send(batch("V2",65,"test"));
  const mid = batch("V1",95,"test");
  const intermediate = () => inputs({split:"test",...arm("V1")});
  if (policy === "accepted") {
    expect(intermediate()).toMatchObject({skill_text:"skill-V1",recorded:[]});
    expect(() => send({kind:"complete"})).toThrow();
    send(mid);
    send(mid);
    expect(() => send(batch("V1",90,"test"))).toThrow();
  } else {
    expect(intermediate).toThrow();
    expect(() => send(mid)).toThrow();
  }
  expect(view(true).test).toEqual({});
  for (const c of view(true).candidates) expect(c).not.toHaveProperty("test");
  send({kind:"complete"});
  expect(view()).toMatchObject({
    trial_progress:{scored:total,planned:total},mean_delta:20,final_candidate_id:"V2",
    test:{baseline:{score_mean:45},candidate:{score_mean:65}},
  });
  if (policy === "accepted") expect(view().candidates[0]).toMatchObject({test:{score_mean:95}});
  else expect(view().candidates[0]).not.toHaveProperty("test");
});

it("requires preflight, labelled parents, bounded updates and a complete, traceable training matrix", () => {
  const {data,send,view} = fixture();
  delete data.preflight;
  for (const body of [batch("V0",50),propose("V1","V0"),freeze("V0")]) {
    expect(() => send(body)).toThrow(/预检/);
  }
  data.preflight = {matched:true};
  const v0 = batch("V0",50);
  const v1 = propose("V1","V0");
  for (const field of ["trial_id","trace_filepath"]) {
    expect(() => send({...v0,trials:[{...v0.trials[0],[field]:undefined}]})).toThrow(/trial_id/);
  }
  expect(() => send(v1)).toThrow(/补齐/);
  expect(() => send(freeze("V0"))).toThrow(/补齐/);
  send({...v0,trials:v0.trials.slice(1)});
  expect(() => send(v1)).toThrow(/补齐/);
  send(v0);
  for (const bad of [{candidate_id:"V0"},{candidate_id:undefined},{parent_id:undefined},{reason:"x".repeat(257)},{reason:"person@example.org"}]) {
    expect(() => send({...v1,...bad})).toThrow();
  }
  send(v1);
  send(v1);
  expect(() => send({...v1,reason:"changed"})).toThrow();
  const scored = batch("V1",55);
  expect(() => send({...scored,candidate_id:undefined})).toThrow();
  send({...scored,trials:[...scored.trials.slice(1),{...scored.trials[0],score:null,error_reason:"no score"}]});
  expect(view().candidates[0]).not.toHaveProperty("accepted");
  expect(() => send(freeze("V1"))).toThrow(/补齐/);
  expect(() => send(propose("V2","V0"))).toThrow(/补齐/);
  send(scored);
  expect(() => send(batch("V1",65))).toThrow();
  send(freeze("V1"));
  const wrong = batch("V1",75,"test");
  expect(() => send({...wrong,candidate_id:undefined})).toThrow();
  expect(() => send({...wrong,trials:[{...wrong.trials[0],repeat:4}]})).toThrow();
});

it("retains the parent on a decimal tie, accepts an unrounded improvement and keeps independent V0 arms", () => {
  const {send,view} = fixture();
  const initial = batch("V0",0);
  initial.trials[0]!.score = 0.3;
  send(initial);
  send(propose("V1","V0"));
  const tied = batch("V1",0);
  tied.trials[0]!.score = 0.1;
  tied.trials[1]!.score = 0.2;
  send(tied);
  expect(() => send(freeze("V1"))).toThrow();
  expect(() => send(propose("V2","V1"))).toThrow(/父版本/);
  send(propose("V2","V0"));
  const better = batch("V2",0);
  better.trials[0]!.score = 0.3000001;
  send(better);
  send(freeze("V2"));
  expect(view().candidates).toMatchObject([{accepted:false},{accepted:true}]);

  const retained = fixture();
  retained.send(batch("V0",60));
  retained.send(propose("V1","V0"));
  retained.send(batch("V1",60));
  retained.send(freeze("V0"));
  expect(testCandidateIds(retained.data)).toEqual([]);
  const first = batch("V0",60,"test");
  retained.send(first);
  expect(() => retained.send({...first,side:"candidate"})).toThrow();
  retained.send({...batch("repeat",61,"test"),candidate_id:undefined});
  retained.send({kind:"complete"});
  expect(retained.view()).toMatchObject({mean_delta:1,final_side:"baseline"});
});

it("preserves unconstrained external selection when no reproduction policy was requested", () => {
  const {send,data} = fixture();
  data.inputs = {};
  delete data.preflight;
  send({kind:"candidate",text:"first"});
  send({kind:"freeze",side:"candidate"});
  expect(testCandidateIds(data)).toEqual(["V1"]);
});

const sha256 = (text:string) => createHash("sha256").update(text).digest("hex");

it("keeps the opt-in Office recipe, prompt templates and missing-grade recovery consistent", () => {
  const read = (path:string) => readFileSync(new URL("../../../"+path,import.meta.url),"utf8");
  const recipe = parseReproduction(JSON.parse(read("examples/office80-skillopt/reproduction.json")));
  const manifest = read("examples/office80-skillopt/environment.json");
  expect(sha256(manifest)).toBe(recipe.environment_sha256);
  const env = JSON.parse(manifest);
  const skill = read("skills/uep/SKILL.md");
  const template = skill.match(/^Before starting the task, read \{skill_ref\}.*$/m)![0];
  expect(sha256(template)).toBe(env.instruction_sha256);
  expect(skill).toContain(recipe.adaptation);
  const plan = {...env,scope:"default",algorithm:"skillopt",student:env.runtime.model_id,
    thinking:env.runtime.thinking,handoff_id:"0".repeat(32),seed_evidence:[{}]};
  const prompt = externalPrompt({...plan,reproduction:recipe});
  expect(prompt).toContain("SkillOpt（office-fast-v1）");
  expect(prompt).toContain("不传入独立优化会话");
  expect(prompt).not.toMatch(/sha256|Before starting|edits\.json/);
  expect(externalPrompt(plan)).not.toContain(recipe.adaptation);

  const {send,data,view} = fixture();
  data.inputs = {...plan,reproduction:recipe};
  const scored = (id:string,score:number,phase:"train"|"test") => {
    const group = batch(id,score,phase);
    const evidence = {skill_access:"read",instruction_sha256:sha256(template),
      skill_text_sha256:sha256(id === "V0" ? data.before : "skill-"+id),
      model_id:plan.student,thinking:plan.thinking,harness_version:recipe.harness_version};
    return {...group,trials:group.trials.map(t=>({...t,evidence}))};
  };
  send(scored("V0",50,"train"));
  send(propose("V1","V0"));
  send(scored("V1",60,"train"));
  send(propose("V2","V1"));
  send(scored("V2",55,"train"));
  send(freeze("V1"));
  send(scored("V0",50,"test"));
  const v1 = scored("V1",60,"test");
  const missing = v1.trials[1]!;
  send({...v1,trials:v1.trials.map(t=>t === missing ? {...t,trial_id:"missing",score:null,error_reason:"no reward"} : t)});
  expect(() => send({kind:"complete"})).toThrow();
  expect(view()).toMatchObject({trial_progress:{scored:389,invalid:1},skill_access:{read:389}});
  expect(view()).not.toHaveProperty("mean_delta");
  send({...v1,trials:[missing]});
  send({kind:"complete"});
  expect(view()).toMatchObject({trial_progress:{scored:390,planned:390,invalid:0},skill_access:{read:390},verified:false});
});

function evidenceFixture(required_skill_access?:"mounted"|"read") {
  const test = fixture();
  const {inputs} = test.data;
  const runtime = {model_id:"mock-student",thinking:"medium",harness_version:"1.0"};
  Object.assign(inputs,{student:runtime.model_id,thinking:runtime.thinking,harness_version:runtime.harness_version});
  if (required_skill_access) Object.assign(inputs.reproduction as object,{required_skill_access});
  else delete inputs.reproduction;
  const evidence = {...runtime,skill_access:"read",skill_text_sha256:sha256("original"),instruction_sha256:sha256("template")};
  return {...test,evidence};
}

it("rejects an entire batch on missing, insufficient, inconsistent or excessive Student evidence", () => {
  const {send,data,view,evidence} = evidenceFixture("read");
  const base = batch("V0",0);
  const pair = (second:unknown) => ({...base,trials:[
    {...base.trials[0],evidence},{...base.trials[1],evidence:second},
  ]});
  expect(() => send(pair(undefined))).toThrow();
  for (const key of Object.keys(evidence)) {
    const partial = Object.fromEntries(Object.entries(evidence).filter(([k]) => k !== key));
    expect(() => send(pair(partial))).toThrow();
  }
  for (const change of [{skill_access:"mounted"},{skill_access:"unconfirmed"},{model_id:"other"},
    {thinking:"high"},{harness_version:"2.0"},{instruction_sha256:sha256("different")},
    {skill_text_sha256:sha256("wrong")},{raw_trace:"private"}]) {
    expect(() => send(pair({...evidence,...change}))).toThrow();
  }
  expect(data.trials).toEqual({});
  send({...base,trials:[{...base.trials[0],score:null,error_reason:"no score"}]});
  expect(view()).toMatchObject({skill_access:{read:0,mounted:0,unconfirmed:0}});
  send(pair(evidence));
  send(pair(evidence));
  expect(view()).toMatchObject({skill_access:{read:2,mounted:0,unconfirmed:0},verified:false});
  for (const report of [view(),view(true)]) {
    expect(JSON.stringify(report)).not.toMatch(/sha256|mock-student|traces\/|trial_id|raw_trace/);
  }
});

it("binds evidence to the registered text, including a retained V0 on the candidate test arm", () => {
  const {send,evidence} = evidenceFixture("mounted");
  const base = batch("V0",60), next = batch("V1",55);
  const v1 = {...propose("V1","V0"),text:"候选\n"};
  const mounted = {...evidence,skill_access:"mounted",skill_text_sha256:sha256(v1.text)};
  send({...base,trials:base.trials.map(t => ({...t,evidence}))});
  send(v1);
  expect(() => send({...next,trials:[{...next.trials[0],evidence}]})).toThrow();
  const drift = {...mounted,instruction_sha256:sha256("other")};
  expect(() => send({...next,trials:[{...next.trials[0],evidence:drift}]})).toThrow();
  send({...next,trials:next.trials.map(t => ({...t,evidence:mounted}))});
  send(freeze("V0"));
  const repeat = {...batch("repeat",61,"test"),candidate_id:undefined};
  expect(() => send({...repeat,trials:[{...repeat.trials[0],evidence:mounted}]})).toThrow();
  send({...repeat,trials:[{...repeat.trials[0],evidence}]});
});

it("counts unconfirmed and omitted evidence without imposing a read requirement on ordinary runs", () => {
  const {send,view,evidence} = evidenceFixture();
  const base = batch("V0",60);
  send({...base,trials:[base.trials[0],...["unconfirmed","mounted","read"].map((skill_access,i) =>
    ({...base.trials[i+1],evidence:{...evidence,skill_access}}))]});
  expect(() => send({...base,trials:[{...base.trials[4],trace_filepath:undefined,evidence}]})).toThrow();
  for (const change of [{raw_trace:"private"},{skill_access:"other"},{skill_text_sha256:sha256("other")},
    {instruction_sha256:sha256("other")}]) {
    expect(() => send({...base,trials:[{...base.trials[4],evidence:{...evidence,...change}}]})).toThrow();
  }
  expect(view()).toMatchObject({skill_access:{read:1,mounted:1,unconfirmed:2}});
});

const office = parseAlgorithmConfig({
  implementation:"skillopt-office-single", implementation_version:"1", parameters:{max_rules:8},
  max_updates:2, teacher_context:"isolated_per_experiment", stop_condition:"first_improvement", on_no_improvement:"skip_test",
});

it("rejects unbounded, ambiguous and executable algorithm settings", () => {
  for (const change of [{parameters:{code:"noop"}},{parameters:{api_key:1}},{max_updates:0},{max_updates:51},
    {implementation:"/tmp/run"},{teacher_context:"shared"},{stop_condition:"always"},
    {on_no_improvement:null},{command:"skip"},{implementation_version:"auto"}]) {
    expect(() => parseAlgorithmConfig({...office,...change})).toThrow();
  }
});

it.each(["ordinary","strict"])("skips holdout only after every unsuccessful update (%s)", mode => {
  const {data,inputs,send,view} = fixture();
  if (mode === "ordinary") {
    data.inputs = {algorithm_config:office};
    delete data.preflight;
  } else {
    const recipe = JSON.parse(readFileSync(new URL("../../../examples/office80-skillopt/reproduction.json",import.meta.url),"utf8"));
    delete recipe.required_skill_access;
    const strict = parseReproduction({...recipe,...office});
    data.inputs = {reproduction:strict};
    delete data.preflight;
    expect(() => send(batch("V0",50))).toThrow();
    send({kind:"preflight",observed:strict,executor_ready:true,grader_ready:true});
  }
  expect(() => send(freeze("V0"))).toThrow();
  send(batch("V0",50));
  send(propose("C1","V0"));
  send(batch("C1",50));
  expect(() => send(freeze("V0"))).toThrow();
  expect(() => send(propose("C2","C1"))).toThrow();
  send(propose("C2","V0"));
  expect(() => send(freeze("V0"))).toThrow();
  send(batch("C2",49));
  expect(() => send(propose("C3","V0"))).toThrow();
  expect(() => send(freeze("C2"))).toThrow();
  send(freeze("V0"));
  expect(() => inputs({split:"test",side:"baseline"})).toThrow();
  expect(() => send(batch("V0",60,"test"))).toThrow();
  send({kind:"complete"});
  send({kind:"complete"});
  expect(view()).toMatchObject({status:"completed",test_skipped_reason:"no_training_improvement",final_side:"baseline",
    test:{},trial_progress:{scored:90,planned:90},test_candidate_ids:[]});
  expect(view()).not.toHaveProperty("mean_delta");
});

it.each([1,2])("stops immediately on the first gain at candidate %i and requires two test arms", n => {
  const {data,send,view} = fixture();
  data.inputs = {algorithm_config:office};
  send(batch("V0",50));
  for (let i=1; i<=n; i++) {
    send(propose("C"+i,"V0"));
    send(batch("C"+i,i===n ? 51 : 50));
  }
  const id = "C"+n;
  expect(() => send({kind:"progress",phase:"optimizing"})).toThrow();
  expect(() => send(propose("extra",id))).toThrow();
  expect(() => send(freeze("V0"))).toThrow();
  send(freeze(id));
  send(batch("V0",40,"test"));
  expect(() => send({kind:"complete"})).toThrow();
  send(batch(id,44,"test"));
  send({kind:"complete"});
  expect(view()).toMatchObject({status:"completed",mean_delta:4,final_candidate_id:id});
  expect(view()).not.toHaveProperty("test_skipped_reason");
});

it("allows another algorithm to keep improving the last retained parent up to its limit", () => {
  const {data,send} = fixture();
  data.inputs = {algorithm_config:{...office,implementation:"custom",stop_condition:"max_updates",parameters:{}}};
  send(batch("V0",40));
  send(propose("C1","V0"));
  send(batch("C1",50));
  expect(() => send(freeze("C1"))).toThrow();
  send(propose("C2","C1"));
  send(batch("C2",49));
  send(freeze("C1"));
});
