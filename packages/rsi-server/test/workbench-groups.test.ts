import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { formatProgressEvent } from "../src/experiments/events.js";
import { trialProgress } from "../src/experiments/trial-progress.js";
import { trialRecorder } from "../src/project/trial-ledger.js";
import type { EvaluationPlan } from "../src/project/evaluation.js";

it("preserves 30/50 through preview, import, restart and reuse", async () => {
  const root = await mkdtemp(join(tmpdir(), "uep-groups-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = new BenchmarkStore(root);
  const cases = Array.from({ length: 80 }, (_, i) => ({ case_id: `case${i}`, question: `q ${i}`, rubric: "exact" }));
  const body = { benchmark_id: "office", name: "Office", diagnostic: cases.slice(0, 30), holdout: cases.slice(30) };
  const at = new Date().toISOString();
  const preview = await store.importGroups("p", body, at);
  expect(await store.listBenchmarks("p")).toEqual([]);
  expect(await store.importGroups("p", { ...body, preview: false }, at)).toEqual(preview);
  const saved = await new BenchmarkStore(root).getBenchmarkSummary("p", "office");
  expect(saved.split.holdout).toHaveLength(50);
  expect(saved.split.diagnostic).toHaveLength(30);
  expect(saved.content_sha256).toBe(preview.content_sha256);
  expect(await store.importGroups("p", body, at)).toMatchObject({ reused: true });
  await expect(store.importGroups("p", { ...body, holdout: cases }, at)).rejects.toMatchObject({ status: 400 });
  await expect(store.importGroups("p", { ...body, name: "Changed", preview: false }, at)).rejects.toMatchObject({ status: 409 });
});

it("counts a valid zero once and exposes no trial content on the observer stream", () => {
  const plan = { split: { diagnostic: ["a", "b"], holdout: ["c", "d"] }, limit: 20, trials: [] } as unknown as EvaluationPlan;
  const record = trialRecorder(plan, { case_id: "a", side: "baseline", version: "v", attempt: 0, split: "diagnostic" }, () => {});
  record({ trial_id: "1", score: 0 });
  record({ trial_id: "1", score: 25 });
  record({ trial_id: "2", score: null, failure: "evaluation_unconfirmed" });
  expect(trialProgress(plan, 2, false)).toMatchObject({ scored: 1, planned: 16, unconfirmed: 1 });
  const progress = trialProgress(plan, 2, true);
  expect(progress).toMatchObject({ scored: 1, planned: 20, retry_trials: 4 });
  const output = formatProgressEvent({ seq: 3, event: "trial.recorded", ts: "now", data: {
    case_id: "private", score: 34, trial_progress: { ...progress, raw: "private" },
  } });
  expect(output).toContain('"scored":1');
  expect(output).not.toMatch(/private|case_id|"score":/);
});
