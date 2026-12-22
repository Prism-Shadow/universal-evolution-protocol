// The local Runtime owns plans, progress and decisions. This tab only keeps unsubmitted selections.
const byId = id => document.getElementById(id);
const app = byId("app");
const dialog = byId("modal");
const notice = byId("notice");
const link = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
// Opening a new ticket in this tab is a same-document navigation. Discard the previous grant.
window.addEventListener("hashchange", () => { if (location.hash) location.reload(); });
if (link) sessionStorage.clear();
let access = sessionStorage.getItem("access");
let data, target, benchmark, plan, run;
let page = 1, range = "directory", busy = false, revision = 0, polling = false, retry = false;
const selected = new Map();
const steps = ["选择来源", "确认计划", "隔离验证", "审阅改动"];
const stages = ["diagnose_eval", "diagnose", "propose", "holdout_eval"];
const stageTitles = ["测量原版", "诊断问题", "验证候选", "检查留出题"];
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
  if (busy) return;
  const current = passive ? revision : ++revision;
  if (!passive) {
    busy = app.inert = true;
    app.setAttribute("aria-busy", "true");
    notice.hidden = true;
  }
  try {
    await work();
    if (revision !== current) return;
    if (retry) notice.hidden = true;
    retry = false;
    byId("connection").textContent = data?.permissions.length ? "本机已连接" : "只读连接";
    byId("connection").className = "badge good";
  } catch (err) {
    if (revision !== current) return;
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
    div("step " + (i === index ? "here" : i < index && !(i === 2 && run?.completed < run?.max_trials) ? "done" : ""),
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
  const checks = el("select", { ariaLabel: "验证题集", onchange() { benchmark = this.value; } },
    new Option("仅准备草案", ""),
    data.benchmarks.map(b => new Option(`${b.id} · 诊断 ${b.diagnostic} / 留出 ${b.holdout}`, b.id)));
  checks.value = benchmark ?? "";
  const left = div("block", div("line lead between", text("h3", "要改进的 Skill"), badge(`${targets.length} 份`)),
    text("small", "按完整路径选择。用户级 Skill 保持原样。"),
    targets.length ? targets : div("box", text("p", "此目录及上级项目没有可用的 Skill。"),
      div("path", ".agents/skills/<name>/SKILL.md")),
    div("slot", text("b", "独立检查"), checks,
      !data.benchmarks.length && div("note", "还没有项目题集。可以先准备草案，或让 UEP 导入已有检查。")));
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

function planInput() {
  return {
    range, scope: target.scope, target_id: target.target_id, version: target.version, benchmark_id: benchmark || undefined,
    excerpts: [...selected.values()].map(({ session_id, turn, digest }) => ({ session_id, turn, digest })),
  };
}

function handoffDraft() {
  const request = JSON.stringify(planInput(), null, 2);
  const prompt = "$uep 请在当前目录用 project draft 读取以下选段引用，先给我一份 SKILL.md 修改草案。不要启动实验或写文件。\n" + request;
  const field = el("textarea", { value: prompt, readOnly: true, rows: 10, ariaLabel: "草案指令" });
  const info = div("note", "只包含目标与选段引用。发送前请检查，接收方可通过本机 UEP 读取选中的内容。");
  modal("交给当前对话起草", div("", field, info, btn("复制指令", async () => {
    try { await navigator.clipboard.writeText(prompt); info.textContent = "已复制，可粘贴到原项目的对话。"; }
    catch { field.select(); info.textContent = "请选择并复制以上指令。"; }
  })));
}

async function prepare() {
  plan = await api("plan", planInput());
  const reasons = {
    missing_checks: "缺少诊断题或独立留出题。可让对话中的 UEP 根据选段起草修改，暂时不能验证或应用。",
    overlapping_checks: "留出题与选中的消息或诊断题重复。请调整示例，或改选独立题集。",
    comparison_only: "这套题的分组只适合复验。请让 UEP 指定一份现成候选做只读对照，或改选均衡题集。",
    missing_runner: "本机没有可用的执行器。配置完成后重新打开 UEP，再确认计划。",
    runner_mismatch: "执行器和题集不匹配。Harbor 题集需要隔离的 Harbor 环境。",
  };
  const block = div("summary",
    div("line between", version(plan.target), badge(plan.can_start ? "待确认" : "仅草案", "warn")),
    plan.can_start ? div("grid",
      div("", text("small", "独立题目"), text("b", `诊断 ${plan.diagnostic} · 留出 ${plan.holdout}`), text("small", plan.benchmark_id)),
      div("", text("small", "计分执行上限"), text("b", `${plan.max_trials} 次`),
        text("small", `原版和候选各重复 ${plan.runs_per_case} 次`)),
      div("", text("small", "本机执行器"), text("b", plan.runtime.model_id), text("small", model(plan.runtime))))
      : div("box warn", reasons[plan.reason]),
    div("box", text("b", `选中的用户消息 · ${plan.excerpts.length} 段`),
      plan.excerpts.map(item => div("", div("path", item.cwd + " · " + item.session_id + " / " + item.turn),
        div("pre", item.text))),
      !plan.excerpts.length && text("p", "未选择会话。只参考题集的诊断结果。")),
    detail("查看原始 SKILL.md", div("pre mono", plan.before)),
    plan.can_start && div("note", "确认后将保存选段，交给配置的模型诊断和修改。执行器在隔离环境中加载 Skill 及其资源。诊断、生成等模型请求另计。"));
  frame(1, "核对计划", "启动前可返回修改。验证结束后另行确认写回。", block,
    footer(plan.can_start ? "不会自动修改工作目录" : "未启动模型 · 未写入文件",
      btn("修改选择", selectView, "plain"),
      !plan.can_start && btn("获取草案指令", handoffDraft, "primary"),
      plan.can_start && btn("确认并开始验证", async () => {
        const started = await api("start", { ...planInput(), plan_id: plan.plan_id, max_trials: plan.max_trials });
        selected.clear();
        remember(started);
        if (active(started) || started.status === "paused") runningView();
        else {
          app.replaceChildren(text("p", "正在读取已保存的结果…"));
          await follow(started.exp_id);
        }
      }, "primary", !allows("run"))));
}

function runningView() {
  const paused = run.status === "paused";
  const pausing = run.status === "pausing";
  const stage = stages.indexOf(run.stage);
  const message = paused ? "已暂停，可在同一目录继续" : pausing ? "正在收尾当前题，稍后暂停"
    : stageTitles[stage] ?? "正在排队";
  const box = div("summary", version(run.target),
    div("box", div("line between", text("h2", message), badge(`已计分 ${run.completed} / ${run.max_trials} 次`)),
      div("track", stages.map((_, i) => el("i", { className: stage === i ? "pending" : stage > i ? "past" : "" }))),
      div("line between", stageTitles.map((label, i) => i === stage ? text("b", label) : text("small", label)))),
    div("note", run.pause_reason === "adapter_offline" ? "适配器已断开。请让 UEP 在原目录重新打开项目，连接后再继续。"
      : paused ? "继续前会核对目标版本、运行环境和剩余预算。"
      : "暂停会等待已派发的题目完成。留出题会等待原版与候选两侧返回。"),
    div("path", model(run.runtime) + " · " + run.run_id));
  frame(2, "验证项目 Skill", run.benchmark_id + (run.mode === "comparison" ? " · 固定版本复验" : " · 原版与候选"),
    box, footer("可随时关闭看板",
      paused && allows("run") && btn("结束任务", () => modal("结束暂停的验证",
        text("p", "将保留已完成的得分和退步记录。本次验证将无法继续，也不会写回文件。"),
        "确认结束", async () => {
          await api("cancel", { exp_id: run.exp_id });
          await follow(run.exp_id);
        }), "plain"),
      allows("run") && btn(paused ? "继续验证" : "暂停",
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
    !candidate || !baseline ? text("small", "暂无完整对照") :
      el("span", { className: delta > 0 ? "positive" : delta < 0 ? "negative" : "small" },
        `${delta > 0 ? "+" : ""}${delta} 分 · ${baseline.cases.length} 道独立题`));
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
      `${i ? "候选" : "原版"} · 排除 ${side.excluded} 条会话 · 工具调用 ${side.tool_calls ?? "未知"} · Token ${side.tokens.input + side.tokens.output}`))));
}

function decision() {
  if (run.rolled_back) return ["已恢复原版", "good"];
  if (run.applied) return ["已应用到项目", "good"];
  if (run.blockers.length) return ["保留原版 · 存在回退记录或其他验证尚未结束", "bad"];
  if (run.status === "cancelled") return ["已结束验证 · 保留已完成的得分", "warn"];
  if (run.status === "failed") return ["验证未完成 · " + (run.error ?? "请检查运行环境"), "bad"];
  if (run.result === "no_change") return ["诊断未发现需要修复的问题 · 未生成候选", ""];
  if (run.mode === "comparison") return ["只读复验 · 未签发写回证明", run.regressions.length ? "bad" : "warn"];
  if (run.regressions.length) return ["保留原版 · 有题目退步", "bad"];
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

function resultView() {
  const [message, tone] = decision();
  const losses = run.regressions.map(item => text("p",
    `${item.split === "holdout" ? "留出" : "诊断"} · ${item.case_id}　${item.baseline_score} → ${item.candidate_score}`));
  const content = div("summary", version(run.target),
    div("box " + tone, text("b", message), losses,
      run.blockers.map(id => id === "another_directory" ? text("p", "另一个目录中的验证也涉及这份共享 Skill。")
        : btn("查看关联验证 " + short(id.slice(6)), () => follow(id), "plain")),
      run.reasons.length > 0 && run.mode !== "comparison" && div("path", run.reasons.join(" · "))),
    div("grid", pair("诊断题 · 原版 → 候选", run.diagnostic), pair("留出题 · 原版 → 候选", run.holdout),
      div("", text("small", "已计分 / 上限"), text("b", run.completed + " / " + run.max_trials + " 次"),
        text("small", "每题每版 " + run.runs_per_case + " 次"))),
    trials("诊断题", run.diagnostic), trials("留出题", run.holdout),
    run.before && run.candidate && div("slot", text("h3", "文件改动"), changes(run.before, run.candidate),
      detail("原版全文", div("pre mono", run.before)), detail("候选全文", div("pre mono", run.candidate))),
    div("path", model(run.runtime) + " · " + run.run_id));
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
  if (current !== revision) return;
  remember(latest);
  if (pending) runningView();
  else resultView();
}

function remember(result) {
  run = result;
  sessionStorage.setItem("experiment", result.exp_id);
  plan = null;
}

async function catalog({ reconnect = false, nextRange = range, nextPage = page } = {}) {
  if (reconnect) {
    data = await api("status");
    byId("history").hidden = byId("refresh").hidden = false;
    const saved = sessionStorage.getItem("experiment");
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
  run = plan = null;
  sessionStorage.removeItem("experiment");
  selectView();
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
  if (busy || polling || !access || dialog.open || (!notice.hidden && !retry) || document.hidden) return;
  const current = revision;
  polling = true;
  try {
    await act(async () => {
      if (!data) return catalog({ reconnect: true });
      if (run) return follow(run.exp_id, true);
      const { experiments } = await api("status");
      if (current !== revision || plan || selected.size) return;
      const fresh = experiments.find(e => !data.experiments.some(old => old.exp_id === e.exp_id));
      if (fresh) await follow(fresh.exp_id, true);
    }, true);
  } finally { polling = false; }
}
async function watch() {
  await poll();
  setTimeout(watch, active(run) && !retry ? 1200 : 6000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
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
