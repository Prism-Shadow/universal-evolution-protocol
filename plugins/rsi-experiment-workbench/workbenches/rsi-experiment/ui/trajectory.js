const trajectory = (() => {
  const id = (e) => e.run_id + ":" + e.seq;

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
    const pending = round.status === "no_change"
      ? -1
      : STAGES.findIndex((s) => round.stages[s.key]?.status !== "completed");
    const step = run ? Math.max(runningStage, streamStage) : pending;
    const key = STAGES[step]?.key;
    const cases = rows.filter((e) => e.stage === key && e.event === "case.completed");
    const total =
      step === 3
        ? exp.split?.holdout?.length * 2
        : step === 0 || step === 2
          ? exp.split?.diagnostic?.length
          : null;
    // A run can fail before its first stage is recorded, including between two polls.
    const lastEvt = events.at(-1);
    const runFailed = round.status === "paused"
      ? false
      : exp.latest_run?.round === round.round
        ? exp.latest_run.status === "failed"
        : lastEvt?.event === "run.failed" && lastEvt?.code !== "run_paused";
    const failed = !run && pending !== -1 &&
      (round.status === "failed" || round.stages[key]?.status === "failed" || runFailed);
    return {
      step,
      run,
      failed,
      done: !run && pending === -1,
      count: cases.length,
      total: total || null,
    };
  }

  function describe(events) {
    const activeRunByStage = new Map();
    let stage;
    const entries = events.map((e) => {
      if (e.event === "run.started") stage = undefined;
      if (e.event === "stage.started") {
        stage = e.stage;
        const index = STAGES.findIndex((s) => s.key === stage);
        if (index >= 0) for (const s of STAGES.slice(index)) activeRunByStage.delete(s.key);
        activeRunByStage.set(stage, e.run_id);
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
            index === 3
              ? side + "盲测 · " + (e.case_id ?? "完成一题")
              : side + " · " + (e.case_id ?? "完成一题"),
          "stage.completed": title + "完成",
          "proof.issued": "生成验证凭证",
          "run.completed": index === 3 ? "汇总验证结果" : "阶段运行结束",
          "run.failed": e.code === "run_paused" ? "已暂停运行" : "运行失败",
        }[e.event] ?? "运行事件";
      return { ...e, id: id(e), key, index, label };
    });
    for (const e of entries) e.current = activeRunByStage.get(e.key) === e.run_id;
    return entries;
  }

  function scores(round, holdout) {
    const prefix = holdout ? "holdout" : "diagnostic";
    const legacyMatchesSplit = (round.stages.holdout_eval?.status === "completed") === holdout;
    return ["baseline", "candidate"].map((side) => {
      const field = prefix + "_" + side + "_score";
      if (field in round) return round[field];
      return legacyMatchesSplit ? round[side + "_score"] ?? null : null;
    });
  }

  return { id, merge, liveEvent, progress, describe, scores };
})();
