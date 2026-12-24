// Host-side controls for a Console experiment. A preview is side-effect free.
// Only a second, explicit action can dispatch the exact plan that was reviewed.
const verificationUI = (() => {
  const feature = () => state?.session?.features?.verification;
  const supported = () => feature()?.version === 1;
  const path = (exp, round) => "/experiments/" + encodeURIComponent(exp.exp_id) + "/rounds/" + round;
  const identity = (exp, round) => JSON.stringify([state.connection?.l3_url, state.session?.project_id,
    state.session?.agent_id, state.session?.scopes, exp?.source_id, exp?.exp_id, round]);
  const labels = {
    evolve: "自动验证与纠错", observe: "只观测", comparison: "固定版本复验", manual: "手动分阶段",
  };

  function defaultMode(target) {
    if (!supported() || target?.target_kind !== "skill" ||
        !(target.skill_name || /^skill:[^#]+$/.test(target.target_id))) return "manual";
    return feature().diagnostic_policy === "observe" ? "observe" : "evolve";
  }

  function sync(reset = false) {
    const select = field("exp-verification");
    if (!select) return;
    let target;
    try { target = resolvedExpTargetPayload(); } catch { /* Validate the target on submission. */ }
    const first = defaultMode(target);
    field("exp-verification-wrap").hidden = first === "manual";
    const choices = first === "manual" ? [first] : [
      first, ...(first === "evolve" && feature().diagnostic_policy !== "require_improvement" ? ["observe"] : []),
      "comparison", "manual",
    ];
    const value = !reset && choices.includes(select.value) && select.dataset.lastDefault === first ? select.value : first;
    select.dataset.lastDefault = first;
    select.innerHTML = choices.map(id => option(id, labels[id], id === value)).join("");
    field("exp-verification-hint").textContent = {
      evolve: "训练集未通过时最多再改一版。创建后先核对分组和预算，再决定是否启动。",
      observe: "保留对照结果，不签发写回凭证。启动前需确认预算。",
      comparison: "创建后粘贴完整候选 SKILL.md，只做对照，不生成、不写回。",
      manual: "沿用逐阶段操作，按已记录的内容生成报告。",
    }[value];
    const optimizer = field("exp-algorithm");
    if (optimizer) optimizer.disabled = value === "comparison";
    const seed = field("exp-seed-sessions-check");
    if (seed) {
      seed.disabled = value === "comparison";
      if (seed.disabled) seed.checked = false;
    }
  }

  function choice(target) {
    const mode = defaultMode(target) === "manual" ? "manual" : field("exp-verification").value;
    return mode === "manual" ? {} : { verification_mode: mode };
  }

  function planSummary(plan, exp) {
    const { scope, target_id, version } = plan.target;
    const comparison = plan.mode === "comparison";
    const budget = plan.max_trials - plan.retry_trials;
    const mode = plan.diagnostic_policy === "observe" ? "observe" : plan.mode;
    const algoName = plan.algorithm ?? exp?.algorithm;
    const algoVer = plan.algorithm_version ?? exp?.algorithm_version;
    const algoText = !comparison && algoName
      ? (typeof formatAlgorithmLabel === "function"
          ? formatAlgorithmLabel(algoName, algoVer)
          : algoName + (algoVer && algoVer !== "unversioned" ? " · v" + algoVer : ""))
      : "";
    return `<dl class="specs">
      ${spec("目标", esc([scope, target_id, version.digest].join(" · ")))}
      ${spec("题库", esc(plan.benchmark_id))}
      ${spec("执行方式", esc(labels[mode]))}
      ${algoText ? spec("优化器", esc(algoText)) : ""}
      ${spec("运行环境", esc([exp.source_id, exp.eval_environment, exp.runtime?.model_id].filter(Boolean).join(" · ")))}
      ${spec("分组", esc(`训练集 ${plan.diagnostic} 题 · 测试集 ${plan.holdout} 题 · 每题每版 ${plan.runs_per_case} 次`))}
      ${spec("计分上限", esc(`${budget} 次 + 纠错预留 ${plan.retry_trials} 次，共 ${plan.max_trials} 次`))}
      ${comparison ? "" : spec("参考会话", esc((exp.seed_session_ids?.length ?? 0) + " 条"))}
    </dl>
    <details><summary>查看原始 SKILL.md</summary><pre>${esc(plan.before)}</pre></details>
    <p class="callout">${comparison ? "仅比较固定版本，不生成新候选。" :
      `训练集未通过时最多纠错一次。格式修正和临时故障额外重试模型请求最多 ${esc(plan.max_model_retries)} 次。`}
      启动可能产生模型费用。${mode === "evolve" ? "写回需通过原有门禁并单独确认。" : "本次只读，不会写回。"}</p>`;
  }

  function preview(exp) {
    const dialog = field("verification-dialog");
    if (dialog.open || actionPending) return;
    const round = exp.current_round;
    const key = identity(exp, round);
    const base = path(exp, round);
    const fixed = exp.verification_mode === "comparison";
    const form = field("verification-form");
    const submit = field("verification-submit");
    const candidate = field("verification-candidate");
    const summary = field("verification-summary");
    const error = field("verification-error");
    let approved;
    function reset() {
      approved = null;
      submit.disabled = false;
      submit.textContent = "预览计划";
      summary.textContent = "";
      error.hidden = true;
    }
    reset();
    field("verification-fixed").hidden = !fixed;
    candidate.value = "";
    candidate.required = fixed;
    candidate.oninput = reset;
    dialog.onclose = () => {
      form.onsubmit = null;
      candidate.value = "";
      reset();
    };
    const stillCurrent = () => form.onsubmit === submitPlan && dialog.open;
    async function submitPlan(event) {
      event?.preventDefault();
      if (submit.disabled || actionPending) return;
      const active = state.active_experiment;
      if (identity(active, active?.current_round) !== key || active.active_run) {
        dialog.close();
        return announce("实验或连接已变化，请重新核对。");
      }
      const input = fixed ? { candidate: candidate.value } : {};
      const starting = !!approved;
      error.hidden = true;
      candidate.readOnly = submit.disabled = true;
      try {
        if (!starting) {
          summary.textContent = "正在核对目标版本、题目分组与预算…";
          const plan = await api(base + "/plan", { body: input });
          if (!stillCurrent()) return;
          summary.innerHTML = planSummary(plan, exp);
          approved = { ...input, plan_id: plan.plan_id, max_trials: plan.max_trials };
          submit.textContent = "确认并开始验证";
          return;
        }
        actionPending = true;
        const run = await api(base + "/verify", { body: approved });
        if (!run?.run_id) throw new Error("未收到运行编号。");
        if (stillCurrent()) dialog.close();
        announce("已启动验证 · 第 " + round + " 轮");
      } catch (err) {
        if (stillCurrent()) {
          reset();
          error.hidden = false;
          error.textContent = (starting ? "启动结果请先在运行记录中核对。" : "") + err.message;
        }
      } finally {
        if (stillCurrent()) candidate.readOnly = submit.disabled = false;
        if (starting) {
          actionPending = false;
          signature = "";
          await refresh(true);
        }
      }
    }
    candidate.readOnly = false;
    form.onsubmit = submitPlan;
    dialog.showModal();
    if (!fixed) void submitPlan();
  }

  function control(action) {
    const exp = state.active_experiment;
    if (!exp?.verification_mode || exp.active_run?.status !== "paused") return;
    if (action === "cancel" && !confirm("结束本轮验证并保留已有记录？结束后无法继续本轮。")) return;
    return runAction(async () => {
      await api(path(exp, exp.current_round) + "/" + action, { body: {} });
      announce(action === "resume" ? "已请求继续验证" : "本轮已结束，已有记录已保留");
    });
  }

  // Preserve the selected tab and already expanded details across timeline refreshes.
  let cache;
  function panel() {
    return supported() ? `<article class="panel stack"><h2>验证报告</h2>
      <div id="verification-host">正在读取本轮报告…</div></article>` : "";
  }

  async function report(exp, round) {
    const host = field("verification-host");
    if (!supported() || !host?.isConnected) return;
    const key = identity(exp, round.round);
    if (cache?.key !== key) {
      cache?.controller?.abort();
      cache?.node?.shadowRoot?.replaceChildren();
      if (host.shadowRoot) sharedRoot(host);
      cache = { key, panelState: {} };
    }
    if (cache.node && cache.node !== host) host.replaceWith(cache.node);
    else cache.node = host;
    const { node, panelState } = cache;
    const run = exp.latest_run?.round === round.round ? exp.latest_run : null;
    const revision = JSON.stringify([exp.updated_at, run?.run_id, run?.status, run?.events_count, round.status, round.completed_trials,
      round.model_retries?.length, round.diagnostic_attempts?.length, round.proof_sha256, !!round.deployed]);
    if (cache.revision === revision) return;
    cache.controller?.abort();
    cache.controller = new AbortController();
    const { signal } = cache.controller;
    cache.revision = revision;
    try {
      const data = await api(path(exp, round.round) + "/report", { signal });
      if (!globalThis.UEPWorkbench) await import("./uep.js");
      if (signal.aborted) return;
      if (!node.isConnected) { cache.revision = null; return; }
      if (data.exp_id !== exp.exp_id || data.round !== round.round) throw new Error("实验或轮次已变化，请刷新。");
      const expanded = Array.from(node.shadowRoot?.querySelectorAll("details") ?? [], el => el.open);
      const root = node.shadowRoot?.getElementById("app") ? node.shadowRoot : sharedRoot(node);
      await globalThis.UEPWorkbench({ root, report: data, panelState });
      root.querySelectorAll("details").forEach((el, i) => { if (expanded[i]) el.open = true; });
    } catch (err) {
      if (signal.aborted) return;
      cache.revision = null;
      const retry = document.createElement("button");
      retry.className = "btn";
      retry.textContent = "重试";
      retry.onclick = () => report(exp, round);
      (node.shadowRoot ?? node).replaceChildren("报告暂不可用。" + err.message + " ", retry);
    }
  }
  return { defaultMode, sync, choice, preview, control, panel, report };
})();
