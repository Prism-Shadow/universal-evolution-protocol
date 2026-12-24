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
      ...(Number.isInteger(data.attempt) ? { attempt: data.attempt } : {}),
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
    const run = exp.active_run?.round === round.round && exp.active_run.status !== "paused" ? exp.active_run : null;
    const rows = events.filter((e) => e.run_id === run?.run_id);
    const latest = rows.findLast((e) => e.event === "stage.started");
    const runningStage = STAGES.findIndex((s) => round.stages[s.key]?.status === "running");
    const streamStage = STAGES.findIndex((s) => s.key === (latest?.stage ?? run?.stage));
    const pending = ["no_change", "compared", "diagnosis_only", "cancelled", "gate_rejected"].includes(round.status)
      ? -1
      : STAGES.findIndex((s) => round.stages[s.key]?.status !== "completed");
    // A new diagnosis can follow a failed proposal in the same run.
    const step = run ? (latest?.attempt ? streamStage : Math.max(runningStage, streamStage)) : pending;
    const key = STAGES[step]?.key;
    const cases = rows.filter((e) => e.stage === key && e.event === "case.completed" &&
      (!latest?.attempt || e.attempt === latest.attempt));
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

  function describe(events, selectedAttempt) {
    const activeRunByStage = new Map();
    const lastAttempt = new Map();
    let stage;
    const entries = events.map((e) => {
      if (e.event === "run.started") stage = undefined;
      if (e.event === "stage.started") {
        stage = e.stage;
        const index = STAGES.findIndex((s) => s.key === stage);
        if (index >= 0) for (const s of STAGES.slice(index)) activeRunByStage.delete(s.key);
        activeRunByStage.set(stage, e.run_id);
        lastAttempt.set(stage, e.attempt);
      }
      const key = e.stage === "auto" || !e.stage ? stage : e.stage;
      const index = STAGES.findIndex((s) => s.key === key);
      const title = STAGES[index]?.title ?? "实验";
      const attempt = index === 1 || index === 2 ? e.attempt ?? lastAttempt.get(key) : undefined;
      const side = e.side === "candidate" ? (attempt ? "候选 V" + attempt : "候选") : "基线";
      const label =
        {
          "run.started": e.stage === "auto" ? "启动本轮实验" : "启动单个阶段",
          "stage.started": "开始" + title + (e.attempt ? " · V" + e.attempt : ""),
          "diagnostic.retry": "训练集未通过，重新归因并纠错",
          "model.retry": "重试模型请求",
          "model.call": "已记录模型请求",
          "trial.recorded": "已记录一次执行",
          "run.pause_requested": "正在保存进度",
          "run.paused": "已暂停验证",
          "run.resumed": "继续验证",
          "run.cancelled": "已结束验证",
          "case.completed":
            index === 3
              ? side + "测试集 · " + (e.case_id ?? "完成一题")
              : side + " · " + (e.case_id ?? "完成一题"),
          "stage.completed": title + "完成",
          "proof.issued": "生成验证凭证",
          "run.completed": index === 3 ? "汇总验证结果" : "阶段运行结束",
          "run.failed": e.code === "run_paused" ? "已暂停运行" : "运行失败",
        }[e.event] ?? "运行事件";
      return { ...e, id: id(e), key, index, label, attempt };
    });
    for (const e of entries) {
      e.current = activeRunByStage.get(e.key) === e.run_id &&
        (!e.attempt || (selectedAttempt || lastAttempt.get(e.key)) === e.attempt);
    }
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
