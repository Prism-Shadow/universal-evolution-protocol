// Both the standalone page and the installed Penguin app use this renderer.
// A host supplies only its project transport, never Console or project credentials.
globalThis.UEPWorkbench = async function mount({ root = document, request, signal, report, initialId, panelState = {} } = {}) {
  const byId = id => root.getElementById(id);
  const app = byId("app");
  const dialog = byId("modal");
  const notice = byId("notice");
  const link = request || report ? "" : location.hash.slice(1);
  if (!request && !report) {
    history.replaceState(null, "", location.pathname);
    window.addEventListener("hashchange", () => { if (location.hash) location.reload(); });
    if (link) sessionStorage.clear();
  }
  let access = request || report ? true : sessionStorage.getItem("access");
  let repeats = 2, fixedCandidate = "", comparison = false;
  let data, target, benchmark, algorithm, plan, run;
  let observe = false;
  let page = 1, range = "directory", busy = false, revision = 0, polling = false, retry = false;
  const selected = new Map();
  const steps = ["选择来源", "确认计划", "隔离验证", "审阅改动"];
  const stages = ["diagnose_eval", "diagnose", "propose", "holdout_eval"];
  const stageTitles = ["测量原版", "诊断问题", "验证候选", "检查测试集"];
  const active = value => ["running", "queued", "pausing"].includes(value?.status);
  const allows = scope => data?.permissions.includes("project:" + scope);
  const short = hash => hash?.slice(0, 9);
  const when = date => Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleString("zh-CN", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : "时间未知";
  const errors = {
    unauthorized: "连接已失效。请在原项目让 UEP 重新打开看板。",
    permission_denied: "这个连接没有相应权限。请在发起任务的对话中操作。",
    project_changed: "目标、证据或运行状态已变化。请刷新后重新核对，再决定下一步。",
    version_conflict: "文件版本已变化，已停止替换。请保留本地编辑，重新选择目标。",
    session_not_found: "会话已移动或不属于这个范围。请重新选择。",
    source_unavailable: "本地适配器离线，请在项目目录重新打开 UEP。",
    payload_too_large: "内容超出本地预览限制。请换一条较短的会话。",
  };
  async function api(action, body = {}) {
    if (signal?.aborted) throw new DOMException("Closed", "AbortError");
    if (request) {
      try { return await request(action, body); }
      catch (error) {
        if (error.status === 401) {
          access = null;
          app.replaceChildren();
        }
        if (error.status === 502) throw new TypeError(error.message);
        throw new Error(errors[error.code] ?? error.message);
      }
    }
    const response = await fetch("/console/v1/project/" + action, {
      method: "POST", headers: { "content-type": "application/json", ...(access && { authorization: "Bearer " + access }) },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(60000),
    });
    const value = await response.json();
    if (!response.ok) {
      const code = value.error?.code;
      if (response.status === 401) {
        sessionStorage.clear();
        access = null;
        app.replaceChildren();
      }
      throw new Error(errors[code] ?? `操作没有完成（${code ?? response.status}）。请刷新查看实际状态。`);
    }
    return value;
  }

  async function act(work, passive = false) {
    if (busy || signal?.aborted) return;
    const current = passive ? revision : ++revision;
    if (!passive) {
      busy = app.inert = true;
      app.setAttribute("aria-busy", "true");
      notice.hidden = true;
    }
    try {
      await work();
      if (signal?.aborted || revision !== current) return;
      if (retry) notice.hidden = true;
      retry = false;
      byId("connection").textContent = data?.permissions.length ? "本机已连接" : "只读连接";
      byId("connection").className = "badge good";
    } catch (err) {
      if (signal?.aborted || revision !== current) return;
      if (dialog.open) dialog.close();
      const lost = err instanceof TypeError || err instanceof DOMException || !access;
      retry = !!access && (lost || passive);
      if (lost) {
        byId("connection").textContent = "连接已断开";
        byId("connection").className = "badge warn";
      }
      notice.textContent = lost ? "请在同一目录让 UEP 重新打开看板。任务状态保存在本机，请先查看记录再操作。" : err.message;
      notice.hidden = false;
      notice.scrollIntoView({ block: "nearest" });
    } finally {
      if (!passive) {
        app.inert = busy = false;
        app.setAttribute("aria-busy", "false");
      }
    }
  }

  // All project, session and model content is appended as text, including code and Markdown.
  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.flat(Infinity).filter(v => v != null && v !== false));
    return node;
  }
  const div = (className, ...children) => el("div", { className }, ...children);
  const text = (tag, ...children) => el(tag, {}, ...children);
  const badge = (label, kind = "") => el("span", { className: "badge " + kind }, label);
  const btn = (title, work, className = "", disabled = false) =>
    el("button", { className, disabled, type: "button", onclick: () => act(work) }, title);
  const footer = (label, ...actions) => text("footer", div("small", label), div("tools", actions));
  const detail = (title, ...children) => text("details", text("summary", title), children);

  function modal(title, content, confirm, onConfirm) {
    // Drop previewed messages, including unselected text, when the sheet closes.
    dialog.onclose = () => { if (!dialog.open) dialog.replaceChildren(); };
    dialog.replaceChildren(el("h2", { id: "dialog-title" }, title), content,
      div("actions", btn(confirm ? "取消" : "关闭", () => dialog.close(), "plain"),
        confirm && btn(confirm, () => { dialog.close(); return onConfirm(); }, "primary")));
    dialog.showModal();
  }

  function frame(index, title, lead, ...content) {
    const context = div("context line between",
      div("grow", div("project line", text("b", data.project), "/", text("code", data.cwd)), text("h1", title)),
      index > 0 && btn("返回选择", () => catalog()));
    const rail = div("steps", steps.map((title, i) => [
      i > 0 && text("i"),
      div("step " + (i === index ? "here" : i < index && !(i === 2 && run?.status !== "completed") ? "done" : ""),
        text("b", i + 1), title),
    ]));
    const card = div("panel", div("intent", div("icon", text("b", "↗")),
      div("grow", text("small", "当前项目 · Codex"), text("p", lead))), rail, content);
    app.replaceChildren(context, card, div("line between below",
      text("span", "关闭页面不影响运行。暂停后可在同一目录重新打开。"),
      text("span", "仅在本机监听 · 空闲后自动退出")));
  }

  function version(item) {
    return div("grow", text("b", item.target_id.slice(6)), div("path", item.path),
      div("hint", "版本 " + item.version.generation + " · " + short(item.version.digest)));
  }

  async function preview(item) {
    const { excerpts } = await api("preview", { range, session_id: item.session_id });
    const checked = new Map(selected);
    const entries = excerpts.map(entry => {
      const input = el("input", { type: "checkbox", checked: checked.has(entry.digest), onchange() {
        if (this.checked) checked.set(entry.digest, entry);
        else checked.delete(entry.digest);
        if (checked.size > 12) {
          checked.delete(entry.digest);
          this.checked = false;
          dialog.querySelector(".note").textContent = "一次最多选择 12 段，请先取消其他片段。";
        }
      } });
      return el("label", { className: "choice" }, input,
        div("grow", text("small", "用户 · 第 " + entry.turn + " 段" + (entry.truncated ? " · 已截短" : "")),
          div("pre", entry.text)));
    });
    modal("选择可供诊断的片段", div("", div("path", item.cwd + " · " + item.session_id),
      div("note", "仅显示最近 50 条用户消息。请检查敏感信息，未勾选的内容不会加入计划。"),
      div("preview", entries.length ? entries : text("p", "这里没有可用的用户消息。"))),
      "确认选择", () => {
        selected.clear();
        checked.forEach((entry, key) => selected.set(key, entry));
        selectView();
      });
  }

  function algorithms() {
    const list = (data?.experiment_algorithms ?? []).filter(item => item?.name);
    const choices = list.some(item => item.name !== "default" && item.recommended)
      ? list.filter(item => item.name !== "default" || item.name === algorithm) : list;
    const ordered = [...choices].sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended));
    if (algorithm && !ordered.some(item => item.name === algorithm)) {
      ordered.push({ name: algorithm, display_name: algorithm, missing: true });
    }
    return ordered;
  }

  function algorithmText(name, version) {
    if (!name) return "";
    const item = data?.experiment_algorithms?.find(a => a.name === name);
    const title = item?.display_name && item.display_name !== name ? `${item.display_name} (${name})` : (item?.display_name || name);
    return title + (version && version !== "unversioned" ? " · v" + version : "");
  }

  function selectView() {
    const targets = data.targets.map(item => {
      const local = item.path.startsWith((data.cwd === "." ? "" : data.cwd + "/") + ".agents/");
      return el("label", { className: "choice" },
        el("input", { type: "radio", name: "target", checked: item === target, onchange: () => { target = item; byId("prepare").disabled = !allows("preview"); } }),
        version(item), badge(local ? "当前目录" : "上级共享", local ? "good" : "warn"));
    });
    const sessions = data.sessions.map(item => {
      const count = [...selected.values()].filter(e => e.session_id === item.session_id).length;
      return div("session",
        div("grow", text("b", when(item.updated_at)), div("path", item.cwd + " · " + item.session_id)),
        count ? badge(`已选 ${count} 段`, "good") : null,
        btn("预览", () => preview(item), "", !allows("preview")));
    });
    const scope = el("select", { ariaLabel: "会话范围", onchange() {
      const nextRange = this.value;
      this.value = range;
      act(() => catalog({ nextRange, nextPage: 1 }));
    } }, new Option("当前目录", "directory"), new Option("整个工作树", "tree"));
    scope.value = range;
    const checks = el("select", { ariaLabel: "验证题集", onchange() { benchmark = this.value; selectView(); } },
      new Option("仅准备草案", ""),
      data.benchmarks.map(b => new Option(`${b.id} · 训练集 ${b.diagnostic} / 测试集 ${b.holdout}`, b.id)));
    checks.value = benchmark ?? "";
    const algos = algorithms();
    const activeAlgo = algos.find(a => a.name === algorithm);
    const algoUnavailable = activeAlgo && (activeAlgo.missing || activeAlgo.stages?.auto === false);
    const optimizer = !comparison && benchmark && algos.length > 0 && el("select", {
      ariaLabel: "优化算法", onchange() { algorithm = this.value; selectView(); },
    }, algos.map(a => new Option(
      algorithmText(a.name, a.version) + (a.recommended ? " · 推荐" : "") + ((a.missing || a.stages?.auto === false) ? " · 不可用" : ""),
      a.name)));
    if (optimizer) optimizer.value = algorithm ?? "";
    const settings = div("slot",
      optimizer && el("label", {}, "优化算法", optimizer),
      optimizer && activeAlgo?.recommended && !algoUnavailable && algorithm === "skillopt" &&
        text("small", "推荐 SkillOpt。它对比成功和失败轨迹，针对完整 Skill 提出局部修改。"),
      optimizer && algoUnavailable && div("note", "所选优化器缺少自动执行所需的阶段，请改选可用算法。"),
      el("label", {}, "每题重复次数", el("input", { type: "number", min: 2, max: 50, value: repeats,
        ariaLabel: "每题重复次数", oninput() { repeats = Number(this.value); } })),
      el("label", { className: "choice" }, el("input", { type: "checkbox", checked: comparison,
        onchange() { comparison = this.checked; selectView(); } }),
        div("grow", text("b", "固定版本复验"), text("small", "对照已有候选，跳过诊断与生成，不写回。"))),
      comparison && el("textarea", { rows: 6, value: fixedCandidate, ariaLabel: "候选 SKILL.md",
        placeholder: "粘贴完整候选 SKILL.md", oninput() { fixedCandidate = this.value; } }));
    const left = div("block", div("line lead between", text("h3", "要改进的 Skill"), badge(`${targets.length} 份`)),
      text("small", "按完整路径选择。用户级 Skill 保持原样。"),
      targets.length ? targets : div("box", text("p", "此目录及上级项目没有可用的 Skill。"),
        div("path", ".agents/skills/<name>/SKILL.md")),
      div("slot", text("b", "独立检查"), checks,
        !data.benchmarks.length && div("note", "还没有项目题集。可以先准备草案，或让 UEP 导入已有检查。")),
      data.benchmarks.length > 0 && settings,
      !comparison && benchmark && data.benchmarks.length > 0 && data.diagnostic_policy !== "require_improvement" &&
        el("label", { className: "choice" }, el("input", { type: "checkbox",
          checked: data.diagnostic_policy === "observe" || observe, disabled: data.diagnostic_policy === "observe",
          onchange() { observe = this.checked; } }),
        div("grow", text("b", "只观测，不写回"), text("small", "两次训练集验证都未通过时，仍用有效候选做一次测试集对照。"))));
    const right = div("block", div("line lead between", text("h3", "参考会话"), scope),
      text("small", "先在本机预览，再选择需要的用户消息。"),
      div("session-list", sessions.length ? sessions : div("box", text("p", "这个范围内暂无会话。"))),
      (page > 1 || data.has_more) && div("tools",
        btn("上一页", () => catalog({ nextPage: page - 1 }), "plain", page === 1),
        text("small", "第 " + page + " 页"),
        btn("下一页", () => catalog({ nextPage: page + 1 }), "plain", !data.has_more)));
    const next = btn("预览计划 →", prepare, "primary", !target || !allows("preview"));
    next.id = "prepare";
    frame(0, "改进项目 Skill", "选定一份文件和可参考的会话，再确认验证范围。",
      div("split", left, right), footer(`已选 ${selected.size} 段 · 还未提交给模型`,
        selected.size > 0 && btn("清空选段", () => { selected.clear(); selectView(); }, "plain"),
        next));
  }

  function model(runtime) {
    return [...new Set([runtime.runner, runtime.endpoint ?? runtime.provider, runtime.model_id])].filter(Boolean).join(" · ");
  }

  function planInput(draft = false) {
    return {
      range, scope: target.scope, target_id: target.target_id, version: target.version, benchmark_id: benchmark || undefined,
      runs_per_case: repeats, ...(comparison && benchmark ? { candidate: fixedCandidate } : {}),
      ...(!draft && !comparison && benchmark && algorithm ? { algorithm } : {}),
      ...(!comparison && observe && benchmark && data.diagnostic_policy === "auto" ? { diagnostic_policy: "observe" } : {}),
      excerpts: [...selected.values()].map(({ session_id, turn, digest }) => ({ session_id, turn, digest })),
    };
  }

  function handoffDraft() {
    const request = JSON.stringify(planInput(true), null, 2);
    const prompt = "$uep 请在当前目录用 project draft 读取以下选段引用，先给我一份 SKILL.md 修改草案。不要启动实验或写文件。\n" + request;
    const field = el("textarea", { value: prompt, readOnly: true, rows: 10, ariaLabel: "草案指令" });
    const info = div("note", "只包含目标与选段引用。发送前请检查，接收方可通过本机 UEP 读取选中的内容。");
    modal("交给当前对话起草", div("", field, info, btn("复制指令", async () => {
      try { await navigator.clipboard.writeText(prompt); info.textContent = "已复制，可粘贴到原项目的对话。"; }
      catch { field.select(); info.textContent = "请选择并复制以上指令。"; }
    })));
  }

  async function prepare() {
    if (!Number.isInteger(repeats) || repeats < 2 || repeats > 50) throw new Error("每题重复次数须为 2 到 50 的整数。");
    if (comparison && (!benchmark || !fixedCandidate.trim())) throw new Error("请选择题集并填写完整候选 SKILL.md。");
    const chosenAlgo = algorithms().find(a => a.name === algorithm);
    if (!comparison && benchmark && (chosenAlgo?.missing || chosenAlgo?.stages?.auto === false)) {
      throw new Error("所选优化器不可用，请改选支持自动执行的算法。");
    }
    plan = await api("plan", planInput(!benchmark));
    const reasons = {
      missing_checks: "缺少训练集或独立测试集。可让对话中的 UEP 根据选段起草修改，暂时不能验证或应用。",
      overlapping_checks: "测试集与选中的消息或训练集重复。请调整示例，或改选独立题集。",
      comparison_only: "这套题的分组只适合复验。请让 UEP 指定一份现成候选做只读对照，或改选均衡题集。",
      missing_runner: "本机没有可用的执行器。配置完成后重新打开 UEP，再确认计划。",
      runner_mismatch: "执行器和题集不匹配。Harbor 题集需要隔离的 Harbor 环境。",
    };
    const algoLabel = plan.mode !== "comparison" && plan.mode !== "draft" && algorithmText(plan.algorithm, plan.algorithm_version);
    const block = div("summary",
      div("line between", version(plan.target), badge(plan.can_start ? "待确认" : "仅草案", "warn")),
      plan.can_start ? div("grid",
        div("", text("small", "独立题目"), text("b", `训练集 ${plan.diagnostic} · 测试集 ${plan.holdout}`), text("small", plan.benchmark_id)),
        div("", text("small", "计分执行上限"), text("b", `${plan.max_trials} 次`),
          text("small", `原版和候选各重复 ${plan.runs_per_case} 次`)),
        div("", text("small", "本机执行器"), text("b", plan.runtime.model_id),
          text("small", [model(plan.runtime), algoLabel && "优化器 " + algoLabel].filter(Boolean).join(" · "))))
        : div("box warn", reasons[plan.reason]),
      plan.can_start && plan.retry_trials > 0 && div("note",
        `首次通过计分 ${plan.max_trials - plan.retry_trials} 次。训练集未通过时自动重新归因并修改一次，最多追加 ${plan.retry_trials} 次计分。`,
        `格式修正和临时故障共可额外请求模型 ${plan.max_model_retries} 次。`),
      plan.candidate && detail("查看固定候选 · 只读复验", div("pre mono", plan.candidate)),
      plan.can_start && plan.diagnostic_policy === "observe" && div("box warn",
        "只观测模式会保留测试集对照成绩。无论分数如何，都不会签发证明或写回。"),
      div("box", text("b", `选中的用户消息 · ${plan.excerpts.length} 段`),
        plan.excerpts.map(item => div("", div("path", item.cwd + " · " + item.session_id + " / " + item.turn),
          div("pre", item.text))),
        !plan.excerpts.length && text("p", "未选择会话。只参考训练集的诊断结果。")),
      detail("查看原始 SKILL.md", div("pre mono", plan.before)),
      plan.can_start && div("note", plan.mode === "comparison" ? "仅在隔离环境中对照两个版本。不会生成新候选或写回。" : "确认后将保存选段，交给配置的模型诊断和修改。执行器在隔离环境中加载 Skill 及其资源。诊断、生成等模型请求另计。"));
    frame(1, "核对计划", plan.mode === "comparison" ? "固定版本复验 · 只读对照" : plan.diagnostic_policy === "observe" ? "只观测 · 启动前可返回修改。" :
      "启动前可返回修改。验证结束后另行确认写回。", block,
      footer(plan.can_start ? "不会自动修改工作目录" : "未启动模型 · 未写入文件",
        btn("修改选择", selectView, "plain"),
        !plan.can_start && !comparison && btn("获取草案指令", handoffDraft, "primary"),
        plan.can_start && btn("确认并开始验证", async () => {
          const started = await api("start", { ...planInput(), plan_id: plan.plan_id, max_trials: plan.max_trials });
          selected.clear();
          observe = comparison = false;
          fixedCandidate = "";
          remember(started);
          if (active(started) || started.status === "paused") runningView();
          else {
            app.replaceChildren(text("p", "正在读取已保存的结果…"));
            await follow(started.exp_id);
          }
        }, "primary", !allows("run"))));
  }

  const retryReasons = {
    invalid_json: "模型返回的 JSON 无效", invalid_clusters: "诊断归类缺少有效依据",
    invalid_repairs: "修复说明不完整或引用了未知问题簇", invalid_skill: "Skill 内容无效",
    unchanged_skill: "候选与已测版本相同", model_unavailable: "模型服务暂时不可用",
    diagnostic_regression: "有训练集题目退步", diagnosed_cases_not_improved: "定位到的错题均未改善",
    diagnostic_not_improved: "训练集均分没有提升", observation_only: "仅供观测",
    agent_setup_timeout: "执行器初始化超时", agent_setup_failed: "执行器初始化失败",
    execution_timeout: "执行超时", execution_failed: "执行失败", grading_failed: "评分失败",
    missing_trajectory: "缺少有效执行轨迹", runtime_mismatch: "执行环境或版本不匹配",
    duplicate_session: "执行会话重复", incomplete_result: "结果不完整或发生变化",
    evaluation_unconfirmed: "已提交的评测结果待核对", model_error: "模型请求失败", ok: "成功",
  };
  const explain = reason => retryReasons[reason] ?? reason;

  function diagnosticEvidence(title, cases) {
    if (!cases?.length) return null;
    const quality = { structured: "分项评分", text: "文本反馈", score_only: "仅有分数", missing: "无评分说明", conflict: "评分冲突" };
    const number = n => n == null ? "—" : n.toFixed(2);
    return detail(title, cases.map(c => detail(c.case_id + " · 均分 " + number(c.statistics.mean) +
      " · 样本方差 " + number(c.statistics.sample_variance) + " · 标准差 " + number(c.statistics.sample_stddev),
      c.trials.map((t, i) => div("note",
        text("p", "第 " + (i + 1) + " 次 · " + t.score + " 分 · " + (quality[t.quality] || "未知")),
        t.checks.map(check => text("p", check.source + " · " + check.id + " · " +
          (check.possible == null ? check.status : check.earned + "/" + check.possible) +
          (check.category ? " · " + check.category : ""))),
        t.issues.length ? text("p", "反馈限制 · " + t.issues.join("、")) : null,
        t.omitted_tools ? text("p", "省略 " + t.omitted_tools + " 条工具记录") : null)))));
  }

  const findingKinds = { skill_gap: "规则缺口", execution_lapse: "执行遗漏", grader_dispute: "评分争议",
    environment: "环境问题", insufficient_evidence: "证据不足" };

  function findings(title, items) {
    if (!items?.length) return null;
    return detail(title, items.map(({ label, evidence_summary, attribution: a }) => div("note",
      text("b", (findingKinds[a?.kind] || "未分类") + " · " + label), text("p", evidence_summary),
      a && text("p", "可能原因 · " + a.hypothesis), a && text("p", "关联试次 · " + a.evidence_refs.join("、")),
      a?.preserve?.length ? text("p", "需保留 · " + a.preserve.join("、")) : null)));
  }

  const versionName = attempt => attempt ? "V" + attempt : "原版";
  const fixed = n => n == null ? "—" : n.toFixed(2);
  const rate = n => n == null ? "未知" : fixed(n * 100) + "%";
  const signed = n => n && Math.abs(n) < 0.005 ? (n > 0 ? "+" : "-") + Math.abs(n).toPrecision(2)
    : (n > 0 ? "+" : "") + fixed(n);
  const trend = n => n > 0 ? "positive" : n < 0 ? "negative" : "small";

  function metricTable(headers, rows) {
    return el("table", { className: "metrics" },
      text("thead", text("tr", headers.map(label => el("th", { scope: "col" }, label)))),
      text("tbody", rows.map(([label, ...values]) => text("tr",
        el("th", { scope: "row" }, label), values.map(value => text("td", value))))));
  }

  function pairedResults(pair, total) {
    const { attempt, paired_cases: n, baseline, candidate, full_rate_delta_pp: delta } = pair;
    const name = versionName(attempt);
    const heading = div("line between", text("b", name + " · 完整配对 " + n + " / " + total + " 题"),
      n > 0 && text("small", "提高 " + pair.improved + " · 持平 " + pair.unchanged + " · 退化 " + pair.regressed));
    if (!n) return div("comparison", heading, text("small", "没有完整配对，暂不计算变化。"));
    const bar = (label, side) => div("rate-row", text("span", label),
      side.full_rate == null ? text("small", "缺少原始满分标记") :
        el("meter", { min: 0, max: 1, value: side.full_rate, ariaLabel: label + "满分率" }),
      text("b", rate(side.full_rate)));
    const count = (k, r) => [baseline, candidate].map(side => side[k] == null ? "未知" :
      side[k] + " / " + n + " · " + rate(side[r]));
    return div("comparison", heading,
      div("line between", text("small", "配对题满分率"),
        el("span", { className: trend(delta) }, delta == null ? "变化未知" : signed(delta) + " 个百分点")),
      bar("原版", baseline), bar(name, candidate),
      detail("均分 " + fixed(baseline.mean) + " → " + fixed(candidate.mean) + " · 合并标准差 " +
        fixed(baseline.pooled_stddev) + " → " + fixed(candidate.pooled_stddev),
      metricTable(["配对统计", "原版", name], [
        ["满分次数", ...[baseline, candidate].map(s => s.perfect_trials == null ? "未知" : s.perfect_trials + " / " + s.scored_trials)],
        ["每次都满分的题", ...count("all_perfect_cases", "all_perfect_rate")],
        ["每次都零分的题", ...count("all_zero_cases", "all_zero_rate")],
      ])));
  }

  function caseComparison(row) {
    const versions = row.versions;
    const cells = fn => versions.map(v => v.statistics ? fn(v.statistics) : "—");
    const changes = versions.slice(1).map(v => {
      const delta = v.mean_delta;
      const change = delta == null ? "不完整" : delta === 0 ? "持平" :
        (delta > 0 ? "提高 " : "退化 ") + signed(delta) + " 分";
      return el("span", { className: trend(delta) }, " · " + versionName(v.attempt) + " " + change);
    });
    return detail([row.case_id, changes],
      metricTable(["指标", ...versions.map(v => versionName(v.attempt))], [
        ["逐次得分", ...versions.map(v => v.scores.length ? v.scores.map(x => Number(x.toPrecision(15))).join(" / ") : "—")],
        ["有效次数", ...versions.map(v => v.scores.length + " / " + run.runs_per_case)],
        ["均分", ...cells(s => fixed(s.mean))],
        ["满分率", ...cells(s => rate(s.full_rate))],
        ["样本方差", ...cells(s => fixed(s.sample_variance))],
        ["标准差", ...cells(s => fixed(s.sample_stddev))],
      ]),
      versions.map(v => {
        const name = versionName(v.attempt);
        const missing = v.source === "conflict" ? "记录不一致" : v.source === "missing" ? "未取得结果" :
          v.source === "ledger" ? "整题未确认" : "";
        return [
          missing && text("p", name + " · " + [missing, ...v.failures.map(explain)].join(" · ")),
          v.statistics && !v.statistics.precise && text("p", name + " · 含已舍入成绩，无法确定的满分率标记为未知。"),
          v.findings?.map(f => text("p", name + " 生成前诊断 · " + (findingKinds[f.kind] || "未分类") + " · " + f.label)),
        ];
      }));
  }

  function splitReport(title, report) {
    if (!report) return div("box", text("b", title), text("p", "尚无测试集结果，无法判断泛化表现。"));
    const { versions, comparisons, planned_cases: total, cases } = report;
    return div("box report",
      div("line between", text("b", title), text("small", versions.map(v => versionName(v.attempt) + " 完成 " +
        v.complete_cases + "/" + total + " 题").join(" · "))),
      comparisons.length ? comparisons.map(pair => pairedResults(pair, total)) :
        text("p", "暂无可对照候选", versions[0].summary ? " · 原版满分率 " + rate(versions[0].summary.full_rate) : ""),
      cases?.length ? text("small", "逐次得分与样本方差见「逐题对照」。") : null);
  }

  function stageUsage(resources, totals) {
    if (!resources?.length) return null;
    const titles = { diagnostic: "训练集", holdout: "测试集", diagnose: "诊断模型", propose: "生成模型" };
    return detail("各阶段与版本用量", resources.map(group => {
      const name = versionName(group.attempt) + " · " + titles[group.stage] + (group.grader ? "评分" : "");
      return div("usage-line", totals(name, group),
        group.duration_ms != null && text("small", "累计 " + fixed(group.duration_ms / 1000) + " 秒"));
    }));
  }

  function accounting() {
    const { trial_counts: counts, token_usage: usage, evaluation_failure: failure } = run;
    const metrics = Object.entries(run.stage_metrics ?? {}).filter(([, m]) => m?.tokens || m?.duration_ms != null);
    if (!metrics.length && !counts && !failure && !usage?.model && !run.statistics?.resources?.length) return null;
    const number = value => value == null ? "未知" : value.toLocaleString("zh-CN");
    const tokens = t => "输入 " + number(t?.input) + "（缓存 " + number(t?.cached_input) +
      "，未缓存 " + number(t?.uncached_input) + "） · 输出 " + number(t?.output);
    if (metrics.length) {
      const labels = { diagnostic_baseline: "原版训练集", diagnose: "诊断模型", propose: "生成模型",
        diagnostic_candidate: "候选训练集", holdout_baseline: "原版测试集", holdout_candidate: "候选测试集" };
      return div("box", text("b", "已记录的阶段用量"),
        metrics.map(([stage, m]) => text("p", labels[stage], " · ", tokens(m.tokens),
          m.duration_ms == null ? "" : " · " + fixed(m.duration_ms / 1000) + " 秒")),
        text("small", "历史记录缺少逐次用量，无法还原全部请求。"));
    }
    const totals = (title, t) => t?.count ? text("p", title + " " + t.count + " 次 · " + tokens(t) +
      (t.missing_usage ? " · 缺少用量 " + t.missing_usage + " 次" : "") +
      (t.missing_cache_split ? " · 缺少缓存拆分 " + t.missing_cache_split + " 次" : "")) : null;
    const scope = t => (t.split === "diagnostic" ? "训练集" : "测试集") + " · " + t.case_id + " · " +
      (t.side === "baseline" ? "原版" : "候选 " + t.attempt);
    const statuses = { invalid: "无效", interrupted: "中断", unconfirmed: "结果待核对" };
    return div("box" + (failure ? " warn" : ""),
      text("b", "逐次执行与用量"),
      counts && text("p", "已记录 " + counts.recorded + " 次 · 有分数 " + counts.scored + " · 无效 " +
        counts.invalid + " · 中断 " + counts.interrupted + " · 待核对 " + counts.unconfirmed),
      counts && counts.scored > run.completed && text("p", "已保存单次得分，整题完成后才计入评测进度。"),
      failure && text("p", run.evaluation_failure_scope ? scope(run.evaluation_failure_scope) + " · " : "",
        explain(failure.reason), failure.exit_code == null ? "" : " · 退出码 " + failure.exit_code,
        failure.stop_requested ? " · 收到暂停请求" : ""),
      totals("已记录请求合计", usage?.total), totals("答题", usage?.trials), totals("评分模型", usage?.grader), totals("诊断与生成", usage?.model),
      stageUsage(run.statistics?.resources, totals),
      (usage?.trials?.count || usage?.model?.count) ? text("small", "Token 只汇总已知用量。输入包含缓存，拆分仅统计有明细的请求。") : null,
      run.trials?.length ? detail("逐次执行记录", run.trials.map((t, i) => text("p", (i + 1) + " · " + scope(t) + " · ",
        t.status === "scored" ? t.score + " 分" : statuses[t.status] + " · " + explain(t.failure ?? "incomplete_result"),
        t.duration_ms == null ? "" : " · " + t.duration_ms + " ms",
        " · 答题" + tokens(t.tokens), t.grader_tokens !== undefined && " · 评分" + tokens(t.grader_tokens),
        t.evidence_digest && " · 有执行证据摘要"))) : null,
      run.model_calls?.length ? detail("诊断与生成请求", run.model_calls.map(c => text("p",
        "第 " + c.attempt + " 版 · " + (c.stage === "diagnose" ? "诊断" : "生成") +
        (c.retry ? " · 重试 " + c.retry : " · 首次") + " · " + explain(c.outcome) +
        " · " + c.duration_ms + " ms · " + tokens(c.tokens)))) : null);
  }

  function attemptHistory() {
    const { attempts = [], retries = [] } = run;
    if (!attempts.length && !retries.length && !run.retry_exhausted) return null;
    return div("box", div("line between", text("b", "候选与重试记录"),
      retries.length > 0 && badge(`模型重试 ${retries.length} / ${run.max_model_retries}`)),
      [1, 2].map(number => {
        const a = attempts[number - 1];
        return [
          retries.filter(r => r.attempt === number).map(r => div("note",
            `第 ${number} 版 · ${explain(r.reason)}，已重试${r.stage === "diagnose" ? "诊断" : "生成"}`)),
          a && detail(`第 ${number} 版 · 训练集 ${a.score} 分 · ${a.reason ? explain(a.reason) : "通过"}` +
              (run.selected_attempt === number && run.holdout.candidate ? " · 已用于测试集对照" : ""),
            a.cases?.map(c => text("p", c.case_id + "　" + c.baseline + " → " + c.candidate)),
            diagnosticEvidence("该版逐次反馈", a.evidence),
            a.diagnosis && div("pre", a.diagnosis), a.rationale && div("pre", a.rationale),
            a.candidate && run.before && changes(run.before, a.candidate)),
        ];
      }),
      run.retry_exhausted && text("p", "已用完重试机会 · " + explain(run.retry_exhausted)));
  }

  function runningView() {
    const paused = run.status === "paused";
    const pausing = run.status === "pausing";
    const stage = stages.indexOf(run.stage);
    const unknown = run.pause_reason === "evaluation_unconfirmed";
    const message = unknown ? "等待核对已提交的评测" : paused ? "已暂停，可在同一目录继续"
      : pausing ? "正在收尾当前题，稍后暂停"
      : run.attempt === 2 ? (run.stage === "diagnose" ? "正在重新归因" : "正在修改并验证第二版候选")
      : stageTitles[stage] ?? "正在排队";
    const algoLabel = run.mode !== "comparison" && algorithmText(run.algorithm, run.algorithm_version);
    const box = div("summary", version(run.target),
      div("box", div("line between", text("h2", message), badge(`已计分 ${run.completed} / ${run.max_trials} 次`)),
        div("track", stages.map((_, i) => el("i", { className: stage === i ? "pending" : stage > i ? "past" : "" }))),
        div("line between", stageTitles.map((label, i) => i === stage ? text("b", label) : text("small", label)))),
      (run.attempt || run.diagnostic_policy === "observe") && div("line between",
        run.diagnostic_policy === "observe" && badge("只观测 · 不写回", "warn"),
        run.attempt && text("small", `候选 ${run.attempt} / 2 · 剩余改写机会 ${2 - run.attempt} 次`)),
      accounting(), attemptHistory(),
      div("note", unknown ? "已提交的评测没有返回确定结果。为避免重复计费，不能直接重发。请核对执行记录后结束本次任务。"
        : run.pause_reason === "adapter_offline" ? "适配器已断开。请让 UEP 在原目录重新打开项目，连接后再继续。"
        : paused ? "继续前会核对目标版本、运行环境和剩余预算。"
        : "暂停会等待已派发的题目完成。测试集题目会等待原版与候选两侧返回。"),
      div("path", [model(run.runtime), algoLabel && "优化器 " + algoLabel, run.run_id].filter(Boolean).join(" · ")));
    frame(2, "验证项目 Skill", run.benchmark_id + (run.mode === "comparison" ? " · 固定版本复验" : " · 原版与候选"),
      box, footer("可随时关闭看板",
        paused && allows("run") && btn("结束任务", () => modal("结束暂停的验证",
          text("p", "将保留已完成的得分和退步记录。本次验证将无法继续，也不会写回文件。"),
          "确认结束", async () => {
            await api("cancel", { exp_id: run.exp_id });
            await follow(run.exp_id);
          }), "plain"),
        allows("run") && !unknown && btn(paused ? "继续验证" : "暂停",
        async () => {
          await api(paused ? "resume" : "pause", { exp_id: run.exp_id });
          await follow(run.exp_id);
        }, "primary", pausing || run.status === "queued")));
  }

  // Trim common ends to keep a focused, exact line diff. Bound work for large Markdown files.
  function changes(before, after) {
    const a = before.split("\n"), b = after.split("\n");
    let start = 0, end = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (a.length - end > start && b.length - end > start && a.at(-end - 1) === b.at(-end - 1)) end++;
    const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
    const rows = [];
    const add = (tag, line) => rows.push(div(tag === "+" ? "plus" : tag === "-" ? "minus" : "", tag + " " + line));
    for (const line of a.slice(Math.max(0, start - 2), start)) add(" ", line);
    if ((x.length + 1) * (y.length + 1) > 250000 || x.length + y.length > 5000) {
      add("-", x.join("\n"));
      add("+", y.join("\n"));
    } else {
      const lengths = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
      for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
        lengths[i][j] = x[i] === y[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
      }
      let i = 0, j = 0;
      while (i < x.length || j < y.length) {
        if (x[i] === y[j]) { add(" ", x[i++]); j++; }
        else if (j === y.length || (i < x.length && lengths[i + 1][j] >= lengths[i][j + 1])) add("-", x[i++]);
        else add("+", y[j++]);
      }
    }
    for (const line of a.slice(a.length - end, a.length - end + 2)) add(" ", line);
    return div("diff", rows);
  }
  function pair(name, { baseline, candidate }) {
    const delta = baseline && candidate && Math.round((candidate.score - baseline.score) * 100) / 100;
    return div("", text("small", name),
      text("b", `${baseline?.score ?? "—"} → ${candidate?.score ?? "—"}`),
      !candidate || !baseline ? text("small", "暂无整版对照") :
        el("span", { className: delta > 0 ? "positive" : delta < 0 ? "negative" : "small" },
          `${delta > 0 ? "+" : ""}${delta} 分 · ${baseline.case_count ?? baseline.cases.length} 道题`));
  }

  function trials(title, { baseline, candidate }) {
    const sides = [baseline, candidate];
    const cases = baseline?.cases ?? candidate?.cases;
    if (!cases?.length) return null;
    return detail(title + " · 分次得分",
      text("table", text("thead", text("tr", ["题目", "原版", "候选"].map(n => text("th", n)))),
        text("tbody", cases.map(({ case_id }) => text("tr", text("td", case_id),
          sides.map(side => text("td", side?.cases.find(c => c.case_id === case_id)?.runs.join(" / ") ?? "—")))))),
      div("note", sides.map((side, i) => side && text("span",
        `${i ? "候选" : "原版"} · 排除 ${side.excluded} 条会话 · 工具调用 ${side.tool_calls ?? "未知"}` +
        (run.trial_counts ? "" : " · Token " + (side.tokens.input + side.tokens.output))))));
  }

  function decision() {
    if (run.rolled_back) return ["已恢复原版", "good"];
    if (run.applied) return ["已应用到项目", "good"];
    if (run.blockers.length) return ["保留原版 · 存在回退记录或其他验证尚未结束", "bad"];
    if (run.status === "cancelled") return ["已结束验证 · 保留已完成的得分", "warn"];
    if (run.status === "failed") return ["验证未完成 · " +
      (run.evaluation_failure ? explain(run.evaluation_failure.reason) : run.error ?? "请检查运行环境"), "bad"];
    if (run.result === "diagnosis_only") return ["仅记录诊断 · 暂无充分依据修改 Skill，保留原版", "warn"];
    if (run.result === "no_change") return ["诊断未发现需要修复的问题 · 未生成候选", ""];
    if (run.mode === "comparison") return ["只读复验 · 未签发写回证明", run.regressions.length ? "bad" : "warn"];
    if (run.diagnostic_policy === "observe") return [
      run.holdout.candidate ? "只观测 · 已完成测试集对照，未签发证明" : "只观测 · 未取得有效候选，保留原版", "warn"];
    if (run.gate === "rejected" && !run.holdout.candidate) return ["保留原版 · 未进入测试集评测", "warn"];
    if (run.regressions.some(item => item.split === "holdout")) return ["保留原版 · 有题目退步", "bad"];
    if (run.reasons.includes("target_execution_unconfirmed")) {
      return ["保留原版 · 缺少执行器实际使用这份 Skill 的证据，无法签发写回证明", "warn"];
    }
    if (run.proof_issued && !run.proof_valid) return ["保留原版 · 验证证明已过期", "warn"];
    if (run.gate === "approved" && run.proof_valid) return ["验证通过 · 等待确认", "good"];
    return ["保留原版 · 未通过验证", "warn"];
  }

  function confirmWrite(action) {
    const apply = action === "apply";
    const { exp_id, confirm } = run;
    const title = apply ? "应用改动" : "恢复原版";
    modal(title, div("", div("box", version(run.target)),
      text("p", apply ? "只替换这份 SKILL.md，保留可供回滚的版本。若文件有新编辑，写入将中止。"
        : "仅在当前文件仍为已应用版本时，恢复本次变更前的内容。")),
      "确认" + title, async () => {
        await api(action, { exp_id, confirm });
        await follow(exp_id);
      });
  }

  function reportPanels(state = {}) {
    const report = run.statistics;
    const algoLabel = run.mode !== "comparison" && algorithmText(run.algorithm, run.algorithm_version);
    const overview = div("summary compact",
      div("grid", pair("训练集 · 原版 → 候选", run.diagnostic), pair("测试集 · 原版 → 候选", run.holdout),
        div("", text("small", run.max_trials == null ? "每题重复" : "已计分 / 上限"),
          text("b", run.max_trials == null ? run.runs_per_case + " 次" : run.completed + " / " + run.max_trials + " 次"),
          text("small", run.holdout.candidate && run.completed < run.max_trials
            ? `已完成 · 未使用 ${run.max_trials - run.completed} 次预留额度`
            : "每题每版 " + run.runs_per_case + " 次"))),
      report && splitReport("训练集 · 版本比较", report.diagnostic),
      report && splitReport("测试集 · 冻结版本", report.holdout));
    const rows = (name, split) => {
      const list = report?.[split]?.cases;
      return list?.length ? div("box", text("b", name + " · " + list.length + " 题"), list.map(caseComparison)) :
        report ? div("box", text("p", !report[split] || list ? "尚无" + name + "记录。" : "当前权限仅可查看汇总。")) :
          trials(name, run[split]);
    };
    const repairs = (title, items) => !!items?.length && detail(title, items.map(r => div("note",
      text("b", r.cluster_id), text("p", r.change), text("small", r.expected_behavior))));
    const sections = [
      ["总览与稳定性", overview],
      ["逐题对照", div("summary compact", rows("训练集", "diagnostic"), rows("测试集", "holdout"))],
      ["诊断与纠错", div("summary compact",
        findings("诊断归因", run.findings), repairs("修复说明", run.repairs),
        findings("归档诊断归因", run.other_findings), repairs("归档修复说明", run.archived_repairs),
        diagnosticEvidence("原版逐次反馈", run.baseline_evidence),
        diagnosticEvidence("候选逐次反馈", run.candidate_evidence), attemptHistory(),
        !run.baseline_evidence?.length && !run.findings?.length && text("p", "当前记录或权限没有逐次诊断证据。"))],
      ["资源用量", accounting() ?? div("box", text("p", "该轮没有记录用量，无法推算。"))],
      ["版本与交付", div("summary compact",
        run.mode === "comparison" && text("p", "固定版本复验 · 只读对照"),
        algoLabel && text("p", "优化器 · " + algoLabel),
        run.diagnostic_policy === "observe" && text("p", "只观测 · 不签发写回凭证"),
        run.before && run.candidate ? div("slot", text("h3", "文件改动"), changes(run.before, run.candidate),
          detail("原版全文", div("pre mono", run.before)), detail("候选全文", div("pre mono", run.candidate)))
          : text("p", "暂无可查看的版本对照。"),
        run.selected_attempt && run.holdout.candidate && text("p", "冻结候选 · V" + run.selected_attempt),
        text("p", run.applied && !run.rolled_back ? "已写回" : run.rolled_back ? "已回滚" :
          run.proof_issued ? "凭证已签发，写回需另行确认。" : "未签发写回凭证。"))],
    ];
    const buttons = sections.map(([name], index) => el("button", {
      type: "button", onclick: () => activate(index),
    }, name));
    const pages = sections.map(([, node]) => div("report-page", node));
    function activate(index) {
      state.tab = index;
      buttons.forEach((button, i) => {
        button.setAttribute("aria-pressed", String(i === index));
        pages[i].hidden = i !== index;
      });
    }
    activate(state.tab ?? 0);
    return div("review-tabs", div("report-strip", buttons), pages);
  }

  function resultView() {
    const [message, tone] = decision();
    const algoLabel = run.mode !== "comparison" && algorithmText(run.algorithm, run.algorithm_version);
    const losses = run.regressions.map(item => text("p",
      `${item.split === "holdout" ? "测试集" : "训练集"} · ${item.case_id}　${item.baseline_score} → ${item.candidate_score}`));
    const content = div("summary", version(run.target),
      div("box " + tone, text("b", message), losses,
        run.blockers.map(id => id === "another_directory" ? text("p", "另一个目录中的验证也涉及这份共享 Skill。")
          : btn("查看关联验证 " + short(id.slice(6)), () => follow(id), "plain")),
        run.reasons.length > 0 && run.mode !== "comparison" && div("path", run.reasons.map(explain).join(" · "))),
      reportPanels(panelState),
      div("path", [model(run.runtime), algoLabel && "优化器 " + algoLabel, run.run_id].filter(Boolean).join(" · ")));
    frame(3, "审阅验证结果", run.benchmark_id + (run.mode === "comparison" ? " · 固定版本复验" : " · 项目 Skill 验证"), content,
      footer(run.applied ? "已写入一份项目文件" : run.rolled_back ? "已回滚" : "尚未修改项目",
        run.can_apply && btn("应用改动", () => confirmWrite("apply"), "primary"),
        run.can_rollback && btn("恢复原版", () => confirmWrite("rollback")),
        !run.can_apply && !run.can_rollback && btn("完成", () => catalog(), "primary")));
  }

  async function follow(exp_id, passive = false) {
    const current = revision;
    const result = await api("show", { exp_id });
    if (current !== revision) return;
    const pending = active(result) || result.status === "paused";
    if (passive && run?.exp_id === exp_id && !pending && (!allows("preview") || "confirm" in run) && run.status === result.status &&
        run.result === result.result && run.can_apply === result.can_apply && run.proof_valid === result.proof_valid &&
        JSON.stringify(run.blockers) === JSON.stringify(result.blockers)) return;
    const latest = !pending && allows("preview") ? await api("review", { exp_id }) : result;
    if (signal?.aborted || current !== revision) return;
    remember(latest);
    if (pending) runningView();
    else resultView();
  }

  function remember(result) {
    if (run?.exp_id !== result.exp_id) panelState.tab = 0;
    run = result;
    if (!request) sessionStorage.setItem("experiment", result.exp_id);
    plan = null;
  }

  async function catalog({ reconnect = false, nextRange = range, nextPage = page } = {}) {
    if (reconnect) {
      data = await api("status");
      byId("history").hidden = byId("refresh").hidden = false;
      const saved = request ? initialId : sessionStorage.getItem("experiment");
      const previous = data.experiments.find(e => e.exp_id === saved) ?? data.experiments.find(e => e.active_run_id);
      if (previous) return follow(previous.exp_id);
      app.replaceChildren(text("p", "正在读取项目目录。适配器离线时仍可查看运行记录。"));
    }
    data = await api("catalog", { range: nextRange, page: nextPage });
    if (range !== nextRange) selected.clear();
    range = nextRange;
    page = nextPage;
    const same = data.targets.find(t => t.scope === target?.scope && t.target_id === target.target_id);
    target = target === undefined ? data.targets[0] : same ?? null;
    if (benchmark === undefined) benchmark = data.benchmarks[0]?.id;
    else if (benchmark && !data.benchmarks.some(b => b.id === benchmark)) benchmark = "";
    const algos = algorithms();
    if (algorithm === undefined) algorithm = (algos.find(a => a.recommended) ?? algos[0])?.name;
    run = plan = null;
    if (!request) sessionStorage.removeItem("experiment");
    selectView();
  }

  if (report) {
    run = report;
    app.replaceChildren(reportPanels(panelState));
    return;
  }

  byId("history").onclick = () => act(async () => {
    const { experiments } = await api("status");
    const rows = experiments.map(e => btn([
      div("grow", text("b", e.path ?? e.skill_name), div("path", e.benchmark_id + " · " + short(e.exp_id.slice(6)))),
      text("small", when(e.updated_at)),
      badge(e.status === "paused" ? "已暂停" : e.status === "cancelled" ? "已结束" : e.active_run_id ? "运行中" : e.status === "failed" ? "未完成" : "查看"),
    ], () => { dialog.close(); return follow(e.exp_id); }, "history"));
    modal("当前目录的运行", div("scroll", rows.length ? rows : text("p", "还没有提交过验证。")));
  });
  byId("refresh").onclick = () => act(() => run ? follow(run.exp_id) : catalog({ reconnect: !data }));
  async function poll() {
    if (signal?.aborted || busy || polling || !access || dialog.open || (!notice.hidden && !retry) || document.hidden) return;
    const current = revision;
    polling = true;
    try {
      await act(async () => {
        if (!data) return catalog({ reconnect: true });
        if (run) return follow(run.exp_id, true);
        const { experiments } = await api("status");
        if (current !== revision || plan || selected.size || comparison || signal?.aborted) return;
        const fresh = experiments.find(e => !data.experiments.some(old => old.exp_id === e.exp_id));
        if (fresh) await follow(fresh.exp_id, true);
      }, true);
    } finally { polling = false; }
  }
  async function watch() {
    await poll();
    if (!signal?.aborted && access) setTimeout(watch, active(run) && !retry ? 1200 : 6000);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); }, { signal });
  await act(async () => {
    if (link) {
      ({ access } = await api("connect", { ticket: link }));
      sessionStorage.setItem("access", access);
    }
    if (!access) throw new Error("Open a fresh local link.");
    byId("refresh").hidden = false;
    await catalog({ reconnect: true });
  });
  watch();
};

if (!document.querySelector?.("#rsi-workbench")) await globalThis.UEPWorkbench();
