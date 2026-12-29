import { expect, it } from "vitest";
import { externalReport, recordExternal, testCandidateIds, type ExternalRecord } from "../src/experiments/external.js";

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
  const {data,send,view} = fixture(policy);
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
  if (policy === "accepted") {
    expect(() => send({kind:"complete"})).toThrow();
    send(mid);
    send(mid);
    expect(() => send(batch("V1",90,"test"))).toThrow();
  } else {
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
