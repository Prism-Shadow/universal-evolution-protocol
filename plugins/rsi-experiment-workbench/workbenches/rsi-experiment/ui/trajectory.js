// Stage state is authoritative for results. Event clocks only describe things
// that happened. An automatic run and several manual runs share a round.
const trajectory = (() => {
  const id = (e) => e.run_id + ":" + e.seq;

  // The history request can finish after the live stream starts replaying.
  // Prefer persisted timestamps and keep repeated attempts as distinct events.
  function merge(history, live) {
    const events = new Map();
    for (const e of [...history, ...live]) {
      if (!events.has(id(e))) events.set(id(e), e);
    }
    return [...events.values()];
  }

  function liveEvent(run, ev, data) {
    const stage = data.stage ?? run.stage;
    const item = {
      run_id: run.run_id,
      seq: Number(ev.lastEventId),
      ts: data.ts,
      event: ev.type,
      stage,
      side: data.side,
      code: data.code,
      gate_status: data.gate_status,
      proof_sha256: data.proof_sha256,
    };
    if (
      ev.type === "case.completed" &&
      (stage === "diagnose_eval" || stage === "propose" || stage === "holdout_eval")
    ) {
      item.case_id = data.case_id;
      item.score = data.score;
    }
    return item;
  }

  function progress(exp, round, events) {
    const run = exp.active_run?.round === round.round ? exp.active_run : null;
    const rows = events.filter((e) => e.run_id === run?.run_id);
    const latest = rows.findLast((e) => e.event === "stage.started");
    const runningStage = STAGES.findIndex((s) => round.stages[s.key]?.status === "running");
    const streamStage = STAGES.findIndex((s) => s.key === (latest?.stage ?? run?.stage));
    const pending = STAGES.findIndex((s) => round.stages[s.key]?.status !== "completed");
    const step = run ? Math.max(runningStage, streamStage) : pending;
    const key = STAGES[step]?.key;
    const cases = rows.filter((e) => e.stage === key && e.event === "case.completed");
    const total =
      step === 3
        ? exp.split?.holdout?.length * 2
        : step === 0 || step === 2
          ? exp.split?.diagnostic?.length
          : null;
    const failed =
      !run &&
      (round.stages[key]?.status === "failed" ||
        (events.at(-1)?.event === "run.failed" && pending !== -1));
    return {
      step,
      run,
      failed,
      done: !run && pending === -1,
      count: cases.length,
      total: total || null,
    };
  }

  // Remember which execution produced each stage. Never show a new candidate,
  // score or proof as evidence for a superseded attempt.
  function describe(events) {
    const latest = new Map();
    let stage;
    const entries = events.map((e) => {
      if (e.event === "run.started") stage = undefined;
      if (e.event === "stage.started") {
        stage = e.stage;
        const index = STAGES.findIndex((s) => s.key === stage);
        if (index >= 0) for (const s of STAGES.slice(index)) latest.delete(s.key);
        latest.set(stage, e.run_id);
      }
      const key = e.stage === "auto" || !e.stage ? stage : e.stage;
      const index = STAGES.findIndex((s) => s.key === key);
      const title = STAGES[index]?.title ?? "实验";
      const side = e.side === "candidate" ? "候选" : "基线";
      const label =
        {
          "run.started": e.stage === "auto" ? "启动本轮实验" : "启动单个阶段",
          "stage.started": "开始" + title,
          "case.completed":
            index === 3 ? side + "盲测 · 完成一题" : side + " · " + (e.case_id ?? "完成一题"),
          "stage.completed": title + "完成",
          "proof.issued": "生成验证凭证",
          "run.completed": index === 3 ? "汇总验证结果" : "阶段运行结束",
          "run.failed": "运行失败",
        }[e.event] ?? "运行事件";
      return { ...e, id: id(e), key, index, label };
    });
    for (const e of entries) e.current = latest.get(e.key) === e.run_id;
    return entries;
  }

  function scores(round, holdout) {
    const prefix = holdout ? "holdout" : "diagnostic";
    // Older servers only return one pair of scores. Once holdout succeeds,
    // that pair must no longer be interpreted as the diagnostic scores.
    const fallback = (round.stages.holdout_eval?.status === "completed") === holdout;
    return ["baseline", "candidate"].map((side) => {
      const field = prefix + "_" + side + "_score";
      if (field in round) return round[field];
      return fallback ? round[side + "_score"] : null;
    });
  }

  return { id, merge, liveEvent, progress, describe, scores };
})();
