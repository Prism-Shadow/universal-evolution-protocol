import { expect, it } from "vitest";
import { externalPrompt } from "../src/experiments/external-prompt.js";
import { evaluationInputs, externalReport, recordExternal, type ExternalRecord } from "../src/experiments/external.js";

function fixture() {
  const row = {
    state: { split: { diagnostic: ["a"], holdout: ["b"] }, train_runs_per_case: 1 },
    runsPerCase: 3, status: "running",
  };
  const ledger: ExternalRecord = { before: "original", inputs: {}, trials: {} };
  return {
    send: (report: unknown) => recordExternal(row, ledger, report),
    inputs: () => evaluationInputs(row, ledger, {split:"train",side:"baseline"}),
    view: (review = false) => externalReport(row, ledger, review),
  };
}

const train = (candidate_id: string, score: number, trial_id: string) => ({
  kind: "trials", split: "train", side: "candidate", candidate_id,
  trials: [{case_id: "a", repeat: 1, score, trial_id}],
});
const test = (side: string, ...scores: number[]) => ({
  kind: "trials", split: "test", side,
  trials: scores.map((score, i) => ({case_id: "b", repeat: i + 1, score})),
});

it("only accepts a new attempt for a failed training slot and keeps its original receipt", () => {
  const row = {state:{split:{diagnostic:["a","b"],holdout:["c"]},train_runs_per_case:1},runsPerCase:1,status:"running"};
  const ledger: ExternalRecord = {before:"v0",inputs:{},trials:{}};
  const submit = (t:object) => recordExternal(row,ledger,{kind:"trials",split:"train",side:"baseline",trials:[t]});
  const failed = {case_id:"a",repeat:1,trial_id:"first",score:null,error_reason:"execution_failed"};
  submit(failed);
  row.status = externalReport(row,ledger).status;
  expect(row.status).toBe("failed");
  submit(failed);
  const retry = {case_id:"a",repeat:1,score:0,trial_id:"second"};
  expect(() => submit({...retry,trial_id:" first "})).toThrow();
  expect(() => submit({...retry,case_id:"b"})).toThrow();
  expect(() => recordExternal(row,ledger,{kind:"freeze",side:"baseline"})).toThrow();
  submit(retry);
  expect(ledger.failures).toEqual([{group:"train_baseline",trial:failed}]);
  row.status = externalReport(row,ledger).status;
  expect(() => submit({...retry,case_id:"b",trial_id:"first"})).toThrow();
  expect(externalReport(row,ledger)).toMatchObject({status:"running",trial_progress:{scored:1,invalid:0}});
});

it("displays the original single-candidate ledger without migrating it or exposing private text", () => {
  const row = {
    state: { split: { diagnostic: ["a"], holdout: ["b"] }, train_runs_per_case: 1 },
    runsPerCase: 3, status: "running",
  };
  const legacy = {
    inputs: {}, before: "before", candidate: "old", final_side: "candidate" as const,
    trials: { train_candidate: { [JSON.stringify(["a", 1])]: { case_id: "a", repeat: 1, score: 90 } } },
  };
  const stored = structuredClone(legacy);
  expect(externalReport(row, legacy, true)).toMatchObject({
    verified: false, before: "before", candidate: "old", final_candidate_id: "V1",
    train: { candidate: { score_mean: 90 } }, trial_progress: { scored: 1, planned: 7 },
    candidates: [{ candidate_id: "V1", text: "old", train: { score_mean: 90 } }],
  });
  const summary = externalReport(row, legacy);
  expect(summary).not.toHaveProperty("before");
  expect(summary).not.toHaveProperty("candidate");
  expect(summary.candidates[0]).not.toHaveProperty("text");
  expect(legacy).toEqual(stored);
});

it("preserves multiple revisions and uses the Teacher's choice even when it is older and scored lower", () => {
  const { send, view } = fixture();
  const v1 = {kind: "candidate", candidate_id: "V1", text: "first"};
  send(v1);
  send(v1);
  send(train("V1", 70, "first-run"));
  send({kind: "candidate", candidate_id: "V2", text: "second"});
  expect(() => send(train("V2", 90, "first-run"))).toThrow();
  send(train("V2", 90, "second-run"));
  expect(() => send({...v1, text: "overwrite"})).toThrow();
  expect(() => send({kind: "freeze", side: "candidate"})).toThrow();
  expect(() => send({kind: "freeze", side: "candidate", candidate_id: "missing"})).toThrow();
  expect(() => send(test("baseline", 40))).toThrow();
  const lock = {kind: "freeze", side: "candidate", candidate_id: "V1"};
  send(lock);
  send(lock);
  expect(() => send({...lock, candidate_id: "V2"})).toThrow();
  expect(() => send({...test("candidate", 90), candidate_id: "V2"})).toThrow();
  expect(() => send({kind: "candidate", candidate_id: "V3", text: "late"})).toThrow();
  expect(() => send(train("V2", 90, "second-run"))).toThrow();
  expect(view(true)).toMatchObject({
    before: "original", candidate: "first", final_candidate_id: "V1",
    candidates: [{candidate_id:"V1", text:"first", train:{score_mean:70}},
      {candidate_id:"V2", text:"second", train:{score_mean:90}}],
    train:{candidate:{score_mean:70}}, trial_progress:{scored:2,planned:8},
  });
  expect(view().candidates[0]).not.toHaveProperty("text");
  expect(view()).not.toHaveProperty("candidate");
  send(test("candidate", 80, 85, 90));
  expect(() => send({kind:"complete"})).toThrow();
  send(test("baseline", 60, 70, 80));
  expect(view(true).test).toEqual({});
  send({kind:"complete"});
  expect(view()).toMatchObject({
    verified:false, status:"completed", mean_delta:15, trial_progress:{scored:8,planned:8},
    test:{baseline:{score_mean:70,score_std:10},candidate:{score_mean:85,score_std:5}},
  });
});

it("reports bounded activity before scoring, without accepting scores, percentages or held-out data", () => {
  const {send,view} = fixture();
  const start = {kind:"progress",phase:"dispatching",side:"baseline",split:"train",batch_size:1};
  const optimize = {kind:"progress",phase:"optimizing"};
  for (const bad of [{batch_size:2},{batch_size:0},{percent:80},{split:"test"},{side:"candidate"},{phase:"unknown"}]) {
    expect(()=>send({...start,...bad})).toThrow();
  }
  expect(()=>send(optimize)).toThrow();
  send(start);
  expect(view()).toMatchObject({activity:{phase:"dispatching",batch_size:1},trial_progress:{scored:0},test:{}});
  send({kind:"trials",split:"train",side:"baseline",trials:[{case_id:"a",repeat:1,score:0}]});
  expect(view()).not.toHaveProperty("activity");
  expect(()=>send(start)).toThrow();
  send(optimize);
  expect(view()).toMatchObject({activity:{phase:"optimizing"},trial_progress:{scored:1}});
  send({kind:"freeze",side:"baseline"});
  expect(()=>send(optimize)).toThrow();
  send({...start,split:"test"});
  expect(view()).toMatchObject({activity:{split:"test"},test:{}});
});

it("reports a recoverable preflight block without approving a strict recipe or overwriting started work", () => {
  const {send,view,inputs} = fixture();
  const fail = {kind:"preflight",failed_checks:["executor"]};
  const start = {kind:"progress",phase:"dispatching",split:"train",side:"baseline",batch_size:1};
  expect(()=>send({...fail,failed_checks:["raw error"]})).toThrow();
  expect(()=>send({...fail,log:"secret"})).toThrow();
  send(fail);
  expect(view()).toMatchObject({status:"running",activity:{phase:"blocked",at:expect.any(String)},
    preflight:{ready:false,checks:{executor:"failed"}},trial_progress:{scored:0,invalid:0}});
  expect(inputs).toThrow(/预检/);
  expect(()=>send(start)).toThrow(/预检/);
  expect(()=>send({kind:"freeze",side:"baseline"})).toThrow(/预检/);
  send({kind:"progress",phase:"preparing"});
  expect(view()).toMatchObject({activity:{phase:"preparing"},preflight:{ready:false,checks:{executor:"unknown"}}});
  expect(inputs().recorded).toEqual([]);
  send(start);
  expect(()=>send(fail)).toThrow();
  expect(view().activity?.phase).toBe("dispatching");
});

it("counts a whole candidate training arm on dispatch, even after partial grades and duplicate dispatches", () => {
  const row = {state:{split:{diagnostic:["a","b"],holdout:["c","d"]},train_runs_per_case:1},runsPerCase:2,status:"running"};
  const ledger: ExternalRecord = {before:"base", inputs:{concurrency:2}, trials:{}};
  const send = (body:unknown)=>recordExternal(row,ledger,body);
  const progress = ()=>externalReport(row,ledger).trial_progress;
  const a = {case_id:"a",repeat:1,score:50}, b = {...a,case_id:"b"};
  send({kind:"trials",split:"train",side:"baseline",trials:[a,b]});
  send({kind:"candidate",candidate_id:"V1",text:"one"});
  expect(progress()).toMatchObject({scored:2,planned:10});
  const arm = {split:"train",side:"candidate",candidate_id:"V1"};
  const dispatch = {kind:"progress",phase:"dispatching",batch_size:2,...arm};
  send(dispatch);
  send(dispatch);
  expect(progress()).toMatchObject({scored:2,planned:12});
  send({kind:"trials",...arm,trials:[a]});
  expect(progress()).toMatchObject({scored:3,planned:12});
  send({kind:"trials",...arm,trials:[b]});
  send({kind:"freeze",side:"baseline"});
  expect(progress()).toMatchObject({scored:4,planned:12});
});

it("validates optional completion details, keeps missing usage distinct from zero and seals the first receipt", () => {
  const {send, view} = fixture();
  const teacher = {model_id:"teacher",thinking:"xhigh",cost:0,n_input_tokens:60,n_cache_tokens:20};
  const finish = {kind:"complete",teacher,summary:"保留原版。"};
  send({kind:"freeze",side:"baseline"});
  send(test("baseline",20,30,40));
  expect(() => send(finish)).toThrow();
  send(test("candidate",20,30,40));
  for (const bad of [
    {started_at:"2026-12-11"}, {elapsed_ms:1}, {summary:"api_key=private"}, {summary:"line\nbreak"},
    {summary:"/home/user/private"}, {summary:"/srv/data/user"}, {summary:"token=private"},
    {summary:"<b>"}, {summary:"a".repeat(513)}, {teacher:null},
    ...[{provider:"unknown"},{model_id:"external"},{thinking:""},{n_cache_tokens:61},{cost:-1},
      {duration_ms:1.5},{n_output_tokens:"0"},{notes:"x"}].map(patch=>({teacher:{...teacher,...patch}})),
  ]) expect(() => send({...finish,...bad})).toThrow();
  expect(view()).not.toHaveProperty("teacher");
  expect(view().test).toEqual({});
  send(finish);
  const receipt = view();
  expect(receipt).toMatchObject({verified:false,summary:finish.summary,elapsed_ms:null,
    teacher:{...teacher,duration_ms:null,n_output_tokens:null}});
  send(finish);
  expect(() => send({...finish,summary:"修改说明"})).toThrow();
  expect(() => send({...finish,teacher:{...teacher,cost:1}})).toThrow();
  expect(view()).toEqual(receipt);
});

it("allows a single candidate without a forced training pass and binds tests to its ID", () => {
  const { send, view } = fixture();
  send({kind:"candidate", text:"revised"});
  send({kind:"freeze", side:"candidate"});
  expect(view()).toMatchObject({final_candidate_id:"V1", trial_progress:{scored:0, planned:6}});
  expect(() => send({...test("baseline", 33), candidate_id:"V1"})).toThrow();
  send({...test("candidate", 60), candidate_id:"V1"});
  expect(view().trial_progress.scored).toBe(1);
});

it("permits retaining the baseline and keeps its two independent test arms separate", () => {
  const { send, view } = fixture();
  send({kind:"candidate", candidate_id:"V1", text:"discarded"});
  send({kind:"freeze", side:"baseline"});
  expect(view(true)).not.toHaveProperty("candidate");
  expect(view(true)).toMatchObject({before:"original",candidates:[{candidate_id:"V1",text:"discarded"}]});
  expect(view()).not.toHaveProperty("before");
  expect(view().candidates[0]).not.toHaveProperty("text");
  const trials = [{case_id:"b", repeat:1, score:80, trial_id:"one-run"}];
  send({...test("baseline"), trials});
  expect(() => send({...test("candidate"), trials})).toThrow();
  expect(view().trial_progress.scored).toBe(1);
  send(test("candidate", 80));
  expect(view().trial_progress.scored).toBe(2);
});

it("leaves optimization steps to the selected algorithm and keeps the test and write-back constraints", () => {
  const plan = {
    handoff_id: "h", exp_id: "e", canvas_id: "c", round: 1, plan_id: "p",
    harness: "codex", source_id: "local", target_id: "skill:office-v0", scope: "default", skill_name: "office-v0",
    provider: "penguin-go", student: "deepseek-flash", thinking: "medium", algorithm: "skillopt", concurrency: 30,
    benchmark_id: "office80", benchmark_digest: "b", split_digest: "s", gate_policy: "score_strict",
    training: 30, test: 50, train_runs_per_case: 1, runs_per_case: 3,
    private_field: "private-data",
  };
  const prompt = externalPrompt(plan);
  expect(prompt.split("\n\n")[1]!.split("\n").slice(1)).toEqual([
    "- 实验编号　h",
    "- 被测 Agent　Codex CLI + DeepSeek Flash（medium）",
    "- 优化目标　office-v0",
    "- Benchmark　Office 80（30 道训练，50 道测试）",
    "- RSI 算法　SkillOpt",
    "- 重复次数　训练 1 次，测试 3 次",
    "- 并发上限　30",
  ]);
  expect(prompt).toContain("仅用训练数据");
  expect(prompt).toContain("在当前会话持续组织训练");
  expect(prompt).toContain("每题重复次数与优化轮数分开计算");
  expect(prompt).toContain("按授权算法实现和停止条件");
  expect(prompt).toContain("本地评测入口");
  expect(prompt).toContain("Teacher 必须与接收任务的当前会话使用相同的服务商、模型和思考强度");
  expect(prompt).toMatch(/冻结最终版本后.*相同条件.*原版和冻结版.*完整测试集/);
  expect(prompt).toContain("未经用户确认不得写回");
  expect(prompt).not.toMatch(/执行步骤|^\d+\. |handoff_id|exp_id|plan_id|round|--action start|private-data|undefined/m);

  const custom = externalPrompt({ ...plan, harness: "opencode", student: "my-model", thinking: "high",
    target_id: "skill:office-v0#rules", scope: "project", algorithm: "custom-algorithm",
    benchmark_id: "suite-v2", training: 2, test: 4, train_runs_per_case: 2, runs_per_case: 5, concurrency: 7 });
  for (const value of ["OpenCode + my-model（high）", "skill:office-v0#rules（作用域 project）",
    "custom-algorithm", "suite-v2（2 道训练，4 道测试）", "训练 2 次，测试 5 次", "并发上限　7"]) {
    expect(custom).toContain(value);
  }
});

it("retains 2/3/4 across a blocked four-case handoff and counts each authorized repeat once", () => {
  const settings = {train_runs_per_case:2,runs_per_case:3,concurrency:4};
  const row = {state:{split:{diagnostic:["a","b"],holdout:["c","d"]},...settings},runsPerCase:3,status:"running"};
  const data:ExternalRecord = {before:"original",inputs:{...settings},trials:{}};
  const send = (report:unknown) => recordExternal(row,data,report);
  send({kind:"preflight",failed_checks:["executor"]});
  expect(externalReport(row,data)).toMatchObject({activity:{phase:"blocked"},trial_progress:{scored:0}});
  send({kind:"progress",phase:"preparing"});
  const submit = (split:"train"|"test",side:"baseline"|"candidate") => {
    const arm = {split,side};
    const {case_ids,repetitions} = evaluationInputs(row,data,arm);
    expect(repetitions).toBe(split==="train"?2:3);
    const trials = case_ids.flatMap(case_id=>Array.from({length:repetitions},(_,i)=>({case_id,repeat:i+1,score:50})));
    send({kind:"trials",...arm,trials});
  };
  submit("train","baseline");
  expect(externalReport(row,data).trial_progress.scored).toBe(4);
  send({kind:"freeze",side:"baseline"});
  submit("test","baseline");
  submit("test","candidate");
  send({kind:"complete"});
  expect(externalReport(row,data)).toMatchObject({status:"completed",trial_progress:{scored:16,planned:16}});
  expect(data.inputs).toEqual(settings);
});
