import { expect, it } from "vitest";
import { evaluatorGuard } from "../src/experiments/evaluator-profile.js";

const limits = { train_runs_per_case: 1, runs_per_case: 2, concurrency: 2 };
const target = {projectId: "p", sourceId: "s", benchmarkId: "b", benchmarkContentSha256: "a".repeat(64)};
const profile = {project_id:"p", source_id:"s", benchmark_id:"b", benchmark_digest:"a".repeat(64), ...limits};

it("requires an exact, valid profile supplied by the operator", () => {
  for (const bad of ["", "{", "null", "[]", ...[{source_id:" "}, {project_id:undefined}, {benchmark_digest:"x"},
      {runs_per_case:1}, {concurrency:"2"}, {concurrency:33}, {train_runs_per_case:1.5}]
      .map(over => JSON.stringify({...profile, ...over}))]) {
    expect(() => evaluatorGuard(bad)).toThrow("Invalid RSI_EXTERNAL_EVALUATOR_PROFILE");
  }
});

it("matches only the selected project, source and benchmark and checks the version", () => {
  const guard = evaluatorGuard(JSON.stringify(profile))!;
  for (const key of ["projectId", "sourceId", "benchmarkId"]) {
    expect(() => guard({...target, [key]:"other"}, {})).not.toThrow();
  }
  expect(() => guard({...target, benchmarkContentSha256:"b".repeat(64)}, limits)).toThrow("题库版本");
  for (const key of Object.keys(limits)) {
    expect(() => guard(target, {...limits, [key]:3})).toThrow("训练 1 次、测试 2 次、并发 2");
  }
  expect(() => guard(target, limits)).not.toThrow();
});

it("bounds parallelism without changing authorized repetitions or silently substituting methods", () => {
  const config = {implementation:"fast",implementation_version:"1",parameters:{max_rules:8},max_updates:2,
    teacher_context:"isolated_per_experiment",stop_condition:"first_improvement",on_no_improvement:"skip_test"};
  const guard = evaluatorGuard(JSON.stringify({...profile,schedule:"bounded",algorithm:"skillopt",
    implementations:[config],train_runs_per_case:50,runs_per_case:50}))!;
  const approved = {algorithm:"skillopt",train_runs_per_case:2,runs_per_case:3,concurrency:4};
  expect(guard(target,approved)?.executor_concurrency).toBe(2);
  expect(guard(target,{...approved,train_runs_per_case:1,concurrency:30})?.executor_concurrency).toBe(2);
  expect(guard(target,{...approved,algorithm_config:config,concurrency:1})?.executor_concurrency).toBe(1);
  for (const change of [{concurrency:33},{algorithm:"other"},{reproduction:{}},{runs_per_case:1},
    {train_runs_per_case:1.2},{algorithm_config:{...config,max_updates:3}}]) {
    expect(() => guard(target,{...approved,...change})).toThrow();
  }
});
