import { expect, it } from "vitest";
import { externalPrompt } from "../src/experiments/external-prompt.js";
import { externalReport, recordExternal, type ExternalRecord } from "../src/experiments/external.js";

function fixture() {
  const row = {
    state: { split: { diagnostic: ["a"], holdout: ["b"] }, train_runs_per_case: 1 },
    runsPerCase: 3, status: "running",
  };
  const ledger: ExternalRecord = { before: "original", inputs: {}, trials: {} };
  return {
    send: (report: unknown) => recordExternal(row, ledger, report),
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
  const trials = [{case_id:"b", repeat:1, score:80, trial_id:"one-run"}];
  send({...test("baseline"), trials});
  expect(() => send({...test("candidate"), trials})).toThrow();
  expect(view().trial_progress.scored).toBe(1);
  send(test("candidate", 80));
  expect(view().trial_progress.scored).toBe(2);
});

it("presents one tested Agent and three steps without embedding private inputs", () => {
  const plan = {
    handoff_id: "h", exp_id: "e", canvas_id: "c", round: 1, plan_id: "p",
    harness: "codex", source_id: "local", target_id: "skill:office-v0", scope: "default", skill_name: "office-v0",
    provider: "penguin-go", student: "deepseek-flash", thinking: "medium", algorithm: "skillopt", concurrency: 30,
    benchmark_id: "office80", benchmark_digest: "b", split_digest: "s", gate_policy: "score_strict",
    training: 30, test: 50, train_runs_per_case: 1, runs_per_case: 3,
    private_field: "private-data",
  };
  const prompt = externalPrompt(plan);
  expect(prompt.match(/^- .+$/gm)).toEqual([
    "- 被测 Agent　Codex CLI + DeepSeek Flash（medium）",
    "- 优化目标　office-v0",
    "- Benchmark　Office 80（30 道训练，50 道测试）",
    "- RSI 算法　SkillOpt",
    "- 重复次数　训练 1 次，测试 3 次",
    "- 并发上限　30",
  ]);
  expect(prompt.match(/^\d+\. .+$/gm)).toEqual([
    expect.stringMatching(/^1\. .*训练集.*Trace/),
    expect.stringMatching(/^2\. 仅用训练数据.*按所选算法.*冻结.*保留原版/),
    expect.stringMatching(/^3\. .*原版和冻结版.*测试集/),
  ]);
  expect(prompt).toContain("写回由用户确认");
  expect(prompt).not.toMatch(/--action start|private-data|undefined/);

  const custom = externalPrompt({ ...plan, harness: "opencode", student: "my-model", thinking: "high",
    target_id: "skill:office-v0#rules", scope: "project", algorithm: "custom-algorithm",
    benchmark_id: "suite-v2", training: 2, test: 4, train_runs_per_case: 2, runs_per_case: 5, concurrency: 7 });
  for (const value of ["OpenCode + my-model（high）", "skill:office-v0#rules（作用域 project）",
    "custom-algorithm", "suite-v2（2 道训练，4 道测试）", "训练 2 次，测试 5 次", "并发上限　7"]) {
    expect(custom).toContain(value);
  }
});
