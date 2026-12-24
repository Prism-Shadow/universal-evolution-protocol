// Penguin supplies the model and session. Only these whole-message requests
// can cross from a text reply into the workbench's existing operations.
function parseAgentCall(text) {
  let call;
  try {
    call = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
  } catch {
    return null;
  }
  if (!call || typeof call.workbench !== "string") return null;
  const fields = {
    inspect: ["query"],
    create: ["source", "target", "benchmark", "runs", "gate", "algorithm"],
    run: ["experiment", "round", "stage"],
    review: ["experiment", "round", "action"],
  };
  if ((call.query !== undefined && typeof call.query !== "string") || !Object.hasOwn(fields, call.workbench) ||
      Object.keys(call).some((k) => k !== "workbench" && !fields[call.workbench].includes(k))) {
    throw new Error("助手请求了不支持的操作或参数，未执行。");
  }
  return call;
}

function agentTargets() {
  const targets = new Map();
  for (const t of collectTargetsByKind()) {
    if (["skill", "prompt", "loop"].includes(t.kind) && t.capabilities?.experiment !== false) {
      const scope = t.scope && t.scope !== "default" ? t.scope : "";
      targets.set(scope ? scope + "/" + t.target_id : t.target_id,
        { target_id: t.target_id, target_kind: t.kind, ...(scope ? { scope } : {}) });
    }
  }
  for (const name of collectSkillNames()) {
    const id = "skill:" + name;
    if (!targets.has(id)) targets.set(id, { skill_name: name, target_kind: "skill" });
  }
  return targets;
}

// Never forward the state, a transcript, a tool error, or raw evaluation output.
function agentReport(exp, round) {
  if (!round) return null;
  const progress = trajectory.progress(exp, round, []);
  const losses = holdoutRegressions(round);
  const reasons = (round.gate_reasons ?? []).map((reason) => {
    // A suffix can contain a case ID. Only known, fixed codes leave this page.
    const code = String(reason).split(":")[0];
    return ["score_not_improved", "pareto_not_improved", "regressions_present", "runtime_incomplete",
      "benchmark_not_published", "candidate_bundle_mismatch", "baseline_bundle_mismatch",
      "case_scores_empty", "case_scores_duplicate", "runs_per_case_asymmetric",
      "sessions_asymmetric", "coverage_asymmetric"].includes(code) ? code : "other";
  });
  const algorithm = round.algorithm || exp.algorithm || "default";
  const algorithmVersion = round.algorithm_version ?? exp.algorithm_version;
  return {
    experiment: exp.exp_id, round: round.round, current: round.round === exp.current_round,
    target: exp.target_id || exp.skill_name, benchmark: exp.benchmark_id,
    algorithm, ...(algorithmVersion && algorithmVersion !== "unversioned" ? { algorithmVersion } : {}),
    running: !!progress.run, failed: progress.failed, done: progress.done,
    status: round.status, stage: STAGES[progress.step]?.key,
    gate: round.gate_status, policy: exp.gate_policy, deployed: !!round.deployed,
    gateReasons: [...new Set(reasons)], regressionCount: losses.length,
    diagnostic: trajectory.scores(round, false), holdout: trajectory.scores(round, true),
    // Scores are [baseline, candidate]. Omit case identifiers and free-form reasons.
    largestHoldoutDrops: losses.slice(0, 3).map(({ base, score }) => [base, score]),
  };
}

function agentSelection() {
  return JSON.stringify([state?.connection?.l3_url, state?.session?.project_id, state?.session?.agent_id,
    state?.selection?.selected_source_id, state?.active_experiment?.exp_id, canvasView?.assistantRound()?.round]);
}

function agentCreateBody(call) {
  const target = agentTargets().get(call.target);
  const runs = call.runs ?? 2;
  const gate = call.gate ?? "score_strict";
  if (!call.source || call.source !== state.selection?.selected_source_id ||
      !state.sources?.some((s) => s.source_id === call.source) || !target ||
      !state.benchmarks?.some((b) => b.benchmark_id === call.benchmark && usableBenchmark(b)) ||
      !Number.isInteger(runs) || runs < 2 || runs > 50 || !["score_strict", "pareto"].includes(gate)) {
    throw new Error("请检查当前来源、目标、题库、门禁策略和每题运行次数。");
  }
  let algorithm = call.algorithm;
  if (algorithm !== undefined) {
    if (typeof algorithm !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(algorithm)) {
      throw new Error("请检查所选优化算法是否可用，并与目标类型兼容。");
    }
    const listed = state?.session?.features?.experiment_algorithms;
    if (Array.isArray(listed) && listed.length) {
      const item = listed.find((a) => a?.name === algorithm);
      if (!item || !algorithmCompatibleWithTarget(item, target) ||
          item.stages?.diagnose === false || item.stages?.propose === false) {
        throw new Error("请检查所选优化算法是否可用，并与目标类型兼容。");
      }
    }
  } else {
    algorithm = defaultAlgorithmForTarget(target);
  }
  return {
    source_id: call.source, benchmark_id: call.benchmark, ...target,
    gate_policy: gate, runs_per_case: runs, algorithm,
  };
}

function agentWriteReview(action, exp, round) {
  const restore = round.write_receipt?.restore_ref || round.deployed?.backup_id;
  const scopes = state.session.scopes ?? [];
  const allowed = !exp.active_run && round.candidate_hash && round.round === exp.current_round &&
    (!Array.isArray(exp.connection_modes) || exp.connection_modes.includes("pull"));
  const deployable = !["observe", "comparison"].includes(exp.verification_mode) && round.diagnostic_policy !== "observe" &&
    !round.deployed && round.status !== "failed" && round.stages?.holdout_eval?.status === "completed";
  if (!allowed || !(
    (action === "deploy" && deployable && round.gate_status === "approved" && round.proof_sha256 && scopes.includes("skills:deploy_approved")) ||
    (action === "override" && deployable && round.gate_status === "rejected" &&
      scopes.includes("skills:deploy_approved") && scopes.includes("skills:override")) ||
    (action === "rollback" && restore && scopes.includes("skills:rollback"))
  )) throw new Error("当前轮次的权限或门禁不允许这项操作，请检查验证与交付。");
  return JSON.stringify([exp.exp_id, exp.source_id, exp.target_id, exp.scope, exp.skill_name, exp.binding_id,
    exp.operation, round.round, round.gate_status, round.candidate_hash, round.proof_sha256, round.regressions,
    round.base_binding?.generation, round.gate_reasons,
    round.write_receipt?.applied_version, restore]);
}

async function confirmAgentWrite(action, exp, round) {
  const dialog = field("agent-review");
  const reason = field("agent-reason");
  const label = { deploy: "写回候选版本", override: "强制覆盖写回", rollback: "回滚到写回前版本" }[action];
  field("agent-review-title").textContent = label;
  field("agent-review-summary").textContent = [
    "将修改目标环境 · " + exp.source_id,
    (exp.target_id || exp.skill_name) + " · " + exp.exp_id + " · 第 " + round.round + " 轮",
    "候选版本 " + round.candidate_hash,
    action === "override" ? "门禁未通过。覆盖理由将记入审计日志。" + (round.gate_reasons ?? []).join("；") : "",
    action === "override" && round.regressions?.length
      ? "确认接受以下退步题目：" + round.regressions.map((r) => r.case_id).join("、") : "",
  ].filter(Boolean).join("\n");
  reason.value = "";
  reason.required = action === "override";
  reason.parentElement.hidden = !reason.required;
  field("agent-approve").textContent = "确认" + label;
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  if (dialog.returnValue !== "approve" || (reason.required && !reason.value.trim())) return null;
  return reason.value.trim();
}

async function agentExperiment(id) {
  const { experiment } = await api("/experiments/" + encodeURIComponent(id), { signal: AbortSignal.timeout(15000) });
  if (!experiment || experiment.exp_id !== id) throw new Error("未能核对实验状态。");
  return experiment;
}

async function executeAgentCall(call, turn, note) {
  if (!state?.session || !canvasView?.assistantRound || canvasView.assistantRound() === undefined ||
      actionPending || turn.selection !== agentSelection()) {
    throw new Error("工作台未连接、正在操作或选择已变化，请确认后重新提问。");
  }
  const op = call.workbench;
  const scopes = state.session.scopes ?? [];
  const selected = state.active_experiment;
  const shown = canvasView.assistantRound();
  if (op === "inspect") {
    const query = (call.query ?? "").toLowerCase();
    const matches = (id) => id.toLowerCase().includes(query);
    const targets = [...agentTargets().keys()].filter(matches);
    const benchmarks = (state.benchmarks ?? []).filter(usableBenchmark).map((b) => b.benchmark_id).filter(matches);
    const listed = state.session?.features?.experiment_algorithms;
    const algorithms = Array.isArray(listed) && listed.length
      ? listed.filter((a) => a?.name && a.stages?.diagnose !== false && a.stages?.propose !== false).map((a) => a.name)
      : ["default"];
    const recommendedAlgorithm = (Array.isArray(listed) ? listed.find((a) => a?.recommended)?.name : undefined) ?? "default";
    note(`已检查 ${targets.length} 个目标、${benchmarks.length} 套题库和实验状态`);
    return {
      source: state.selection?.selected_source_id,
      targets: targets.slice(0, 16), benchmarks: benchmarks.slice(0, 12),
      algorithms, recommendedAlgorithm,
      truncated: targets.length > 16 || benchmarks.length > 12,
      canRun: scopes.includes("experiment:run"),
      result: agentReport(selected, shown), scoreOrder: ["baseline", "candidate"],
    };
  }
  if (turn.used.has(op)) throw new Error("本次提问已请求过这项操作，已阻止重复执行。");
  turn.used.add(op);
  if (op !== "review" && !scopes.includes("experiment:run")) throw new Error("当前连接没有运行实验的权限。");
  if (op === "create") {
    const body = agentCreateBody(call);
    const mode = verificationUI.defaultMode(body);
    if (mode !== "manual") body.verification_mode = mode;
    const expId = await createExperiment(body);
    note("已创建实验 " + expId);
    await refresh(true, true);
    if (state.active_experiment?.exp_id !== expId) throw new Error("实验已创建，请在运行记录中核对。");
    canvasView.created();
    turn.selection = agentSelection();
    return { created: expId, result: agentReport(state.active_experiment, activeRound(state.active_experiment)) };
  }
  if (!selected || call.experiment !== selected.exp_id || !Number.isInteger(call.round) ||
      call.round !== selected.current_round || call.round !== shown?.round) {
    throw new Error("只能操作当前实验的最新轮次。");
  }
  const exp = await agentExperiment(call.experiment);
  const round = activeRound(exp);
  if (turn.selection !== agentSelection() || actionPending || exp.active_run ||
      exp.current_round !== call.round || round?.round !== call.round) {
    throw new Error("已有任务在运行或实验已变化，请查看最新进度。");
  }
  if (op === "run") {
    if (exp.verification_mode) {
      throw new Error("请在运行轨迹中核对验证计划和预算，确认后才能启动。本次未运行。");
    }
    const stage = call.stage;
    if (!(stage === "auto" || STAGES.some((s) => s.key === stage)) || !stageFeaturesFor(exp)[stage] ||
        round.deployed || round.status === "no_change" || round.stages[stage]?.status === "completed" ||
        (stage === "auto" && trajectory.progress(exp, round, []).done)) {
      throw new Error("该阶段已完成或不可用，请检查运行轨迹和服务配置。");
    }
    const { run_id } = await runExperimentStage(exp, stage);
    if (!run_id) throw new Error("未收到任务 ID，请在运行记录中核对。");
    note("已启动" + (STAGES.find((s) => s.key === stage)?.title ?? "完整评测") + " · 第 " + call.round + " 轮");
    await refresh(true);
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const latest = await agentExperiment(exp.exp_id);
      if (turn.selection !== agentSelection() || latest.current_round !== call.round ||
          (latest.active_run ?? latest.latest_run)?.run_id !== run_id) {
        throw new Error("当前运行已变化，请在运行记录中查看结果。");
      }
      if (!latest.active_run) {
        const result = agentReport(latest, activeRound(latest));
        note(result.failed ? "评测失败，正在分析" : "运行已结束，正在分析结果");
        await refresh(true);
        return { result, scoreOrder: ["baseline", "candidate"] };
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    return { running: true, message: "评测仍在后台运行，稍后可重新查询。" };
  }

  if (op !== "review") throw new Error("未知的工作台操作。");
  const version = agentWriteReview(call.action, exp, round);
  const reason = await confirmAgentWrite(call.action, exp, round);
  if (reason === null) return { cancelled: true };
  const fresh = await agentExperiment(exp.exp_id);
  if (turn.selection !== agentSelection() || actionPending ||
      agentWriteReview(call.action, fresh, activeRound(fresh)) !== version) {
    throw new Error("确认期间候选版本或实验已变化，未修改目标环境。");
  }
  if (call.action === "rollback") {
    await rollbackExperiment(exp, round, round.write_receipt?.restore_ref || round.deployed?.backup_id);
  } else {
    await api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/deploy`, {
      body: {
        candidate_hash: round.candidate_hash, rollout_stage: "full", request_id: "wb-" + crypto.randomUUID(),
        ...(call.action === "override" ? { override: {
          reason, acknowledged_regressions: (round.regressions || []).map((r) => r.case_id),
        } } : {}),
      },
    });
  }
  note(call.action === "rollback" ? "已回滚" : "已写回候选版本");
  await refresh(true);
  return { completed: call.action };
}
