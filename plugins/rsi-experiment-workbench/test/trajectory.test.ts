import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(new URL("../workbenches/rsi-experiment/ui/" + name, import.meta.url), "utf8");
const { trajectory, scoreText } = runInNewContext(
  [read("trajectory.js"), read("app.js"), "({ trajectory, scoreText })"].join("\n"),
);

describe("UEP Workbench live trajectory", () => {
  const round = {
    round: 2,
    stages: { diagnose_eval: { status: "completed" }, diagnose: { status: "running" } },
  };
  const run = { run_id: "r2", round: 2, stage: "auto" };
  const exp = { active_run: run, split: { diagnostic: ["a"], holdout: ["b", "c"] } };

  it("merges replay with a live tail by run and sequence without conflating attempts", () => {
    const history = [
      { run_id: "r1", seq: 1, event: "stage.started", stage: "diagnose_eval" },
      { run_id: "r1", seq: 2, event: "stage.completed", stage: "diagnose_eval" },
      { run_id: "r2", seq: 1, event: "stage.started", stage: "diagnose_eval", ts: "t" },
    ];
    const merged = trajectory.merge(history, [
      { run_id: "r2", seq: 1, event: "stage.started", stage: "diagnose_eval" },
      { run_id: "r2", seq: 2, event: "stage.completed", stage: "diagnose_eval" },
    ]);
    expect(merged).toHaveLength(4);
    expect(merged[2].ts).toBe("t");
    expect(trajectory.describe(merged).map((e: { current: boolean }) => e.current)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it("counts corrective diagnostic attempts separately, even under the same run ID", () => {
    const first = [
      { run_id: "r2", event: "stage.started", stage: "propose", attempt: 1 },
      { run_id: "r2", event: "case.completed", stage: "propose", attempt: 1 },
    ];
    const retry = [...first, { run_id: "r2", event: "stage.started", stage: "diagnose", attempt: 2 }];
    const both = [...retry, { run_id: "r2", event: "stage.started", stage: "propose", attempt: 2 }];
    const matches = (e: { current: boolean }) => e.current;
    expect(trajectory.describe(both).map(matches)).toEqual([false, false, true, true]);
    expect(trajectory.describe(both, 1).map(matches)).toEqual([true, true, false, false]);
    const stale = { ...round, stages: { propose: { status: "running" } } };
    expect(trajectory.progress(exp, stale, first)).toMatchObject({ step: 2, count: 1 });
    expect(trajectory.progress(exp, stale, retry)).toMatchObject({ step: 1, count: 0 });
    expect(trajectory.progress(exp, stale, [...retry,
      { run_id: "r2", event: "stage.started", stage: "propose", attempt: 2 },
    ])).toMatchObject({ step: 2, count: 0 });
    expect(trajectory.progress({ ...exp, active_run: { ...run, status: "paused" } },
      { ...round, status: "paused" }, retry)).toMatchObject({ done: false, run: null, failed: false });
  });

  it.each(["cancelled", "compared", "diagnosis_only", "gate_rejected"])("does not offer skipped stages after %s", status => {
    expect(trajectory.progress({}, { ...round, status }, [])).toMatchObject({ done: true, step: -1 });
  });

  it("ends a no-change round without a candidate or holdout scores", () => {
    const unchanged = {
      round: 1,
      status: "no_change",
      stages: {
        diagnose_eval: { status: "completed" }, diagnose: { status: "completed" },
        propose: { status: "skipped" }, holdout_eval: { status: "skipped" },
      },
      diagnostic_baseline_score: 100,
    };
    expect(trajectory.progress({}, unchanged, [])).toMatchObject({ done: true, step: -1, failed: false });
    expect(trajectory.scores(unchanged, false)).toEqual([100, null]);
    expect(trajectory.scores(unchanged, true)).toEqual([null, null]);
  });

  it("moves to the active auto stage before polling catches up, excluding earlier runs", () => {
    const events = [
      { run_id: "r1", event: "case.completed", stage: "holdout_eval" },
      { run_id: "r2", event: "stage.started", stage: "holdout_eval" },
      { run_id: "r2", event: "case.completed", stage: "holdout_eval" },
    ];
    expect(trajectory.progress(exp, round, [])).toMatchObject({ step: 1, total: null });
    expect(trajectory.progress(exp, round, events)).toMatchObject({ step: 3, count: 1, total: 4 });
    expect(trajectory.progress(exp, { ...round, round: 1 }, events).run).toBeNull();
  });

  it("shows holdout case scores and still drops tokens and driver messages from SSE", () => {
    const data = {
      stage: "holdout_eval",
      side: "candidate",
      case_id: "private",
      score: 71,
      token_id: "tok",
      actor: "actor",
      message: "private",
    };
    const event = trajectory.liveEvent(run, { lastEventId: "10", type: "case.completed" }, data);
    expect(event).toMatchObject({
      run_id: "r2",
      seq: 10,
      side: "candidate",
      case_id: "private",
      score: 71,
    });
    for (const key of ["token_id", "actor", "message"]) {
      expect(event).not.toHaveProperty(key);
    }
    expect(
      trajectory.liveEvent(run, { lastEventId: "11", type: "run.failed" }, data),
    ).not.toHaveProperty("message");
  });

  it("includes case evidence for diagnose, propose, and holdout stages", () => {
    const event = { lastEventId: "2", type: "case.completed" };
    const data = { case_id: "case-a", score: 75 };
    for (const stage of [undefined, "unknown"]) {
      const item = trajectory.liveEvent(run, event, { ...data, stage });
      expect(item).not.toHaveProperty("case_id");
      expect(item).not.toHaveProperty("score");
    }
    for (const stage of ["diagnose_eval", "propose", "holdout_eval"]) {
      expect(trajectory.liveEvent(run, event, { ...data, stage })).toMatchObject(data);
    }
  });

  it("keeps diagnostic and holdout scores separate, including gaps and zeroes", () => {
    const done = {
      stages: { holdout_eval: { status: "completed" } },
      baseline_score: 72,
      candidate_score: 86,
    };
    expect(trajectory.scores(done, false)).toEqual([null, null]);
    expect(trajectory.scores(done, true)).toEqual([72, 86]);
    expect(
      trajectory.scores(
        { ...done, diagnostic_baseline_score: 0, diagnostic_candidate_score: 60.25 },
        false,
      ),
    ).toEqual([0, 60.25]);
    const preHoldout = {
      stages: {
        diagnose_eval: { status: "completed" },
        diagnose: { status: "completed" },
        propose: { status: "completed" },
        holdout_eval: { status: "pending" },
      },
      diagnostic_baseline_score: 50,
      diagnostic_candidate_score: 85,
      baseline_score: 50,
      candidate_score: 85,
    };
    expect(trajectory.scores(preHoldout, false)).toEqual([50, 85]);
    expect(trajectory.scores(preHoldout, true)).toEqual([null, null]);
    expect(scoreText(60.25)).toBe("60.25 分");
    expect(scoreText(0)).toBe("0 分");
    expect(scoreText(null)).toBe("—");
  });

  it("distinguishes a terminated execution from a completed but rejected verification", () => {
    const earlyFailure = { latest_run: { round: 2, status: "failed" } };
    const unstarted = { round: 2, stages: {} };
    expect(trajectory.progress(earlyFailure, unstarted, []).failed).toBe(true);
    expect(trajectory.progress(earlyFailure, { ...unstarted, round: 1 }, []).failed).toBe(false);
    expect(trajectory.progress({}, round, [{ event: "run.failed" }])).toMatchObject({
      failed: true,
      done: false,
    });
    const complete = { status: "completed" };
    const rejected = {
      round: 2,
      gate_status: "rejected",
      stages: {
        diagnose_eval: complete,
        diagnose: complete,
        propose: complete,
        holdout_eval: complete,
      },
    };
    expect(trajectory.progress({}, rejected, [])).toMatchObject({ done: true, failed: false });
    const pausedRound = {
      round: 2,
      status: "paused",
      stages: {
        diagnose_eval: complete,
        diagnose: { status: "pending" },
        propose: { status: "pending" },
        holdout_eval: { status: "pending" },
      },
    };
    expect(
      trajectory.progress(earlyFailure, pausedRound, [{ run_id: "r2", seq: 2, event: "run.failed", code: "run_paused" }]),
    ).toMatchObject({ failed: false, done: false });
    expect(
      trajectory.describe([{ run_id: "r2", seq: 2, event: "run.failed", code: "run_paused" }])[0]?.label,
    ).toBe("已暂停运行");
    expect(
      trajectory.describe([
        { run_id: "r2", seq: 3, event: "stage.started", stage: "holdout_eval" },
        { run_id: "r2", seq: 4, event: "case.completed", stage: "holdout_eval", side: "candidate", case_id: "h-1" },
        { run_id: "r2", seq: 5, event: "case.completed", stage: "holdout_eval", side: "baseline" },
      ]).slice(1).map((e: { label: string }) => e.label),
    ).toEqual(["候选测试集 · h-1", "基线测试集 · 完成一题"]);
  });
});
