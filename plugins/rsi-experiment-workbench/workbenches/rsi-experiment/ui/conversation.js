// Archived evidence and user input stay literal. Format only completed live replies.
function chatMessage(role, text, timestamp, markdown = null) {
  const user = role === "user";
  const label = user ? "用户" : "助手";
  return `<div class="message ${role}">
    <div class="messageMeta">${user ? "" : '<svg width="20" height="20" aria-hidden="true"><use href="#penguin"/></svg>'}
      ${label}${traceTime(timestamp)}<button class="flat" data-copy-message aria-label="复制${label}消息">复制</button>
    </div>
    <div class="messageBody${markdown === null ? "" : " markdown"}">${markdown ?? esc(text)}</div>
  </div>`;
}

function traceTime(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return "";
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${date.toLocaleTimeString("zh-CN", { hour12: false })}</time>`;
}

function traceEvents(events) {
  let html = "";
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === "assistant") {
      html += chatMessage("assistant", event.text, event.timestamp);
      continue;
    }
    const tools = [event];
    while (events[i + 1]?.type === "tool") tools.push(events[++i]);
    html += `<details class="toolTrace">
      <summary>调用工具 · ${tools.length} 次 <code>${esc(event.name)}${tools.length > 1 ? " …" : ""}</code></summary>
      <ol>${tools.map((t) => `<li>${traceTime(t.timestamp)} ${code(t.name)}</li>`).join("")}</ol></details>`;
  }
  return html;
}

function sessionConversation(detail) {
  const { turns, index, toolCount, prelude, evidence } = detail;
  const questions = turns.map((turn) => traceContext(turn.userText) || turn.userText.replace(/\s+/g, " ").slice(0, 64));
  const contents = turns.map((turn, i) => {
    const context = traceContext(turn.userText);
    const question = chatMessage("user", turn.userText, turn.timestamp);
    return `<section class="traceSection" data-turn="${i}">
      <div class="between traceHeading"><b>第 ${i + 1} 轮</b>
        <button class="flat" data-use-turn="${i}" aria-pressed="${i === index}">${i === index ? "已选为提题轮次" : "选为提题轮次"}</button>
      </div>
      ${context ? `<details class="traceContext"><summary>${context}</summary>${question}</details>` : question}
      ${traceEvents(turn.events)}
      ${!context && !turn.assistantText ? "<small>未记录该轮助手回复。</small>" : ""}
    </section>`;
  }).join("");
  const proof = evidence.length
    ? `<details class="traceProof"><summary>Target 证据 · ${evidence.length}</summary>
        ${evidence.map((ev) => `<div>${code(ev.target_id)} · ${esc(ev.coverage)}</div>`).join("")}</details>`
    : "";
  return `<div class="traceToolbar between">
      <span>${turns.length} 轮对话 · ${toolCount} 次工具调用</span>
      ${turns.length ? `<select aria-label="跳转到对话轮次" id="trace-jump">${questions.map((q, i) =>
        option(i, `第 ${i + 1} 轮 · ${q}`, i === index)).join("")}</select>` : ""}
    </div>
    <div class="traceLayout">
      ${turns.length ? `<nav aria-label="对话轮次">${questions.map((q, i) =>
        `<button data-jump="${i}" aria-current="${i === index}"><span>${String(i + 1).padStart(2, "0")}</span><span>${esc(q)}</span></button>`).join("")}</nav>` : ""}
      <div class="traceLog" role="region" aria-label="完整会话" tabindex="0">
        ${traceEvents(prelude)}${contents || "<p>未记录用户提问，可在提取题库时手动填写。</p>"}${proof}
      </div>
    </div>`;
}

async function openTrace(session) {
  const dialog = field("trace-dialog");
  const content = field("trace-content");
  const meta = field("trace-meta");
  meta.textContent = [session.source_id, shortSessionId(session.session_id)].filter(Boolean).join(" · ");
  meta.title = session.session_id;
  const request = new AbortController();
  const key = sessionRowKey(session);
  content.innerHTML = '<p role="status">正在读取会话…</p>';
  dialog.showModal();
  dialog.onclose = () => {
    request.abort();
    content.replaceChildren();
    content.onclick = content.onchange = null;
  };
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) dialog.close();
  };
  let detail;
  try {
    detail = await readTrace(session, request.signal);
  } catch (err) {
    if (!request.signal.aborted) content.innerHTML = `<p role="alert" class="callout error">${esc(err.message)}</p>`;
    return;
  }
  if (!dialog.open || request.signal.aborted) return;
  content.innerHTML = sessionConversation(detail);
  const log = content.querySelector(".traceLog");
  const sections = [...log.querySelectorAll("[data-turn]")];
  const entries = [...content.querySelectorAll("[data-jump]")];
  const jump = field("trace-jump");
  let current;
  let jumpScroll;
  function highlight(i) {
    if (!entries[i] || current === i) return;
    entries[current]?.setAttribute("aria-current", "false");
    current = i;
    entries[i].setAttribute("aria-current", "true");
    jump.value = String(i);
    const nav = entries[i].parentElement;
    const top = entries[i].offsetTop;
    if (top < nav.scrollTop || top + entries[i].offsetHeight > nav.scrollTop + nav.clientHeight) {
      nav.scrollTop = top - nav.clientHeight / 2;
    }
  }
  function go(i) {
    if (!sections[i]) return;
    log.scrollTop = sections[i].offsetTop;
    jumpScroll = log.scrollTop;
    highlight(i);
  }
  log.onscroll = () => {
    if (log.scrollTop === jumpScroll) return;
    jumpScroll = undefined;
    const i = sections.findLastIndex((section) => section.offsetTop <= log.scrollTop + 12);
    highlight(Math.max(0, i));
  };
  content.onchange = (e) => {
    if (e.target === jump) go(Number(jump.value));
  };
  content.onclick = (e) => {
    const entry = e.target.closest("[data-jump]");
    if (entry) return go(Number(entry.dataset.jump));
    const use = e.target.closest("[data-use-turn]");
    if (!use) return;
    const index = Number(use.dataset.useTurn);
    selectedTraceTurns.set(key, { index, revision: session.stored_revision ?? session.updated_at });
    for (const button of content.querySelectorAll("[data-use-turn]")) {
      const chosen = button === use;
      button.setAttribute("aria-pressed", String(chosen));
      button.textContent = chosen ? "已选为提题轮次" : "选为提题轮次";
    }
  };
  if (detail.index > 0) go(detail.index);
  else highlight(0);
}

// Only fixed labels, counts and scores belong in the shareable brief.
// Case IDs stay on the local buttons that open the evidence drawer.
function holdoutRegressions(round) {
  const baseline = new Map((round.holdout_case_scores?.baseline ?? []).map((x) => [x.case_id, x.score]));
  const candidate = new Map((round.holdout_case_scores?.candidate ?? []).map((x) => [x.case_id, x.score]));
  for (const row of round.case_comparisons ?? []) {
    if (row.baseline_score != null) baseline.set(row.case_id, row.baseline_score);
    if (row.candidate_score != null) candidate.set(row.case_id, row.candidate_score);
  }
  const losses = [];
  for (const [id, score] of candidate) {
    const base = baseline.get(id);
    if (id && Number.isFinite(base) && Number.isFinite(score) && score < base) {
      losses.push({ id, base, score, loss: base - score });
    }
  }
  return losses.sort((a, b) => b.loss - a.loss);
}

function preparationBrief(connected, selected, targets, benches) {
  const steps = [
    [connected, "尚未连接服务", "先在 Harness 中连接 RSI 服务。", "如何检查本机 RSI 服务的连接？"],
    [selected, "尚未选择来源", "注册或选择要评测的 Agent 来源。", "如何接入 Agent 并同步会话？"],
    [benches > 0, "缺少可用题库", "至少需要两道题，分别用于训练集和测试集。", "如何从会话里提取评测题？"],
    [targets > 0, "未发现目标", "检查来源健康状态和可用的 Targets。", "为什么看不到可进化的目标？"],
  ];
  const missing = steps.find(([done]) => !done);
  const title = missing?.[1] ?? "可以配置实验";
  const detail = missing?.[2] ?? "选择一个目标和一套题库，检查实验配置。";
  const counts = `可用题库 ${benches} 套 · 可选目标 ${targets} 个`;
  return {
    title, detail, counts,
    text: ["实验准备 · " + title, counts, detail].join("\n"),
    prompt: missing?.[3] ?? "第一次实验应该怎样划分训练集和测试集？",
  };
}

function roundBrief(exp, round, progress, gate, canRun, enabled) {
  const { run, failed, done, step, count, total } = progress;
  const stage = STAGES[step];
  const current = round.round === exp.current_round;
  const paused = round.status === "paused";
  const unchanged = round.status === "no_change";
  const losses = holdoutRegressions(round);
  const phase = run ? (run.status === "queued" || step < 0 ? "排队中" : "运行中") : paused ? "已暂停" : failed ? "运行失败" : "待运行";
  const title = done ? gate : [stage?.title, phase].filter(Boolean).join(" · ");
  const label = `${current ? "" : "历史 · "}第 ${Number(round.round)} 轮`;
  const scores = [];
  for (const holdout of [false, true]) {
    const [base, candidate] = trajectory.scores(round, holdout);
    if (!Number.isFinite(base) && !Number.isFinite(candidate)) continue;
    scores.push(`${holdout ? "测试集" : "训练集"} · 基线 ${scoreText(base)} → 候选 ${scoreText(candidate)}`);
  }
  if (losses.length) scores.push(`测试集退步 ${losses.length} 题 · 最大降幅 ${scoreText(losses[0].loss)}`);
  let detail;
  if (run?.status === "queued") detail = "任务已排队，可在运行轨迹中查看最新事件。";
  else if (run) detail = total ? `已完成 ${count} / ${total} 项，可查看实时轨迹。` : "可在运行轨迹中查看最新事件。";
  else if (unchanged) detail = "训练集全部通过，未生成候选，已跳过测试集。";
  else if (round.deployed) detail = "已写回目标环境，可在验证与交付中核对凭证。";
  else if (failed) detail = "先查看运行轨迹中的失败事件，确认停止原因。";
  else if (round.gate_status === "rejected") detail = "门禁拦截了写回，请核对测试集逐题结果和门禁条件。";
  else if (done) detail = "核对测试集结果和候选变更。写回需要单独授权。";
  else if (!current) detail = "正在查看历史轮次，可查阅当时的运行轨迹。";
  else if (!canRun) detail = "当前连接没有运行实验的权限。";
  else if (!enabled) detail = "当前服务未启用本阶段驱动，请检查服务配置。";
  else if (paused) detail = "进度已保留，可在进化引擎中继续运行。";
  else detail = stage.desc;
  return {
    title, label, detail, scores, losses,
    text: [label + " · " + title, ...scores, detail].join("\n"),
    prompt: failed ? "如何根据失败事件排查这次运行？"
      : losses.length ? "怎样排查测试集退步，避免只优化训练集？"
      : unchanged ? "训练集全部通过后，怎样补充更有区分度的题目？"
      : done ? "如何解读门禁结果和候选变更？"
      : `${stage?.title ?? "实验"}阶段需要关注哪些证据？`,
  };
}

function setupConversation() {
  const originals = new WeakMap();
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy-message], [data-copy-code]");
    if (!button) return;
    const message = button.closest(".message");
    const text = button.hasAttribute("data-copy-code")
      ? button.closest(".mdCode").querySelector("code").textContent
      : originals.get(message) ?? message.querySelector(".messageBody").textContent;
    const copied = await copyText(text);
    if (copied) {
      button.textContent = "已复制";
      setTimeout(() => { button.textContent = "复制"; }, 1800);
    }
  });

  const form = field("chat-form");
  if (!form) return;
  const input = field("chat-input");
  const send = field("chat-send");
  const log = field("chat-log");
  const reset = field("chat-reset");
  const agent = field("chat-agent");
  const picker = field("chat-model");
  let thread;
  let model;
  let busy = false;

  function changeSession(label) {
    if (thread) {
      thread = undefined;
      log.insertAdjacentHTML("beforeend", `<p class="agentNote">${esc(label)} · 已开始新会话</p>`);
    }
    update();
    input.focus();
  }

  function showModel(choice) {
    picker.textContent = choice?.label || choice?.modelId || "项目默认模型";
    picker.title = "选择 Penguin 模型 · " + picker.textContent;
    picker.setAttribute("aria-label", picker.title);
  }

  if (embedded && window.parent && window.parent !== window) {
    import("../sdk/workbench.js").then((sdk) => sdk.getChatModel()).then((choice) => {
      if (!model) showModel(choice);
    }).catch(() => {}); // Older hosts still support their project default.
  }
  picker.onclick = async () => {
    if (busy) return;
    busy = true;
    update();
    try {
      const sdk = await import("../sdk/workbench.js");
      const choice = await sdk.chooseChatModel(model);
      if (!choice?.provider || !choice.modelId) return;
      if (choice.provider === model?.provider && choice.modelId === model?.modelId) return;
      model = { provider: choice.provider, modelId: choice.modelId };
      showModel(choice);
      changeSession(picker.textContent);
    } catch {
      announce("请在支持模型选择的 PenguinHarness 中打开工作台。");
    } finally {
      busy = false;
      update();
    }
  };
  agent.onchange = () => {
    field("agent-hint").textContent = agent.checked
      ? "可读实验、发起评测 · 可能收费 · 写回需确认" : "仅对话 · 不调用工作台工具 · 可能收费";
    input.placeholder = agent.checked ? "创建实验、运行评测或分析结果…" : "输入问题，或从上方插入简报…";
    changeSession(agent.checked ? "工作台 Agent" : "仅对话");
  };

  function update() {
    send.disabled = busy || Boolean(log.querySelector("[data-poll]")) || !input.value.trim();
    reset.disabled = busy;
    picker.disabled = agent.disabled = busy || Boolean(log.querySelector("[data-poll]"));
    reset.hidden = log.hidden;
    field("chat-start").hidden = !log.hidden;
  }

  function appendDraft(text) {
    const value = input.value ? input.value + "\n" + text : text;
    if (value.length > input.maxLength) {
      announce("加入后将超过 8000 个字符，请先缩短提问。");
      return;
    }
    input.value = value;
    update();
    input.focus();
    input.setSelectionRange(value.length, value.length);
    input.scrollTop = input.scrollHeight;
  }

  const brief = field("chat-brief");
  const insert = field("brief-insert");
  insert.onclick = () => appendDraft(insert.value);
  field("chat-prompts").addEventListener("click", (event) => {
    const prompt = event.target.closest("button");
    if (prompt) appendDraft(prompt.textContent);
  });
  input.addEventListener("input", update);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  });
  reset.onclick = () => {
    thread = undefined;
    log.replaceChildren();
    log.hidden = true;
    brief.open = true;
    update();
    input.focus();
  };

  async function receive() {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const result = await api("/assistant/result", { body: { thread }, signal: AbortSignal.timeout(15000) });
      if (result.status !== "running") return result;
    }
    throw new Error("等待超时，助手可能仍在回复。");
  }

  async function reply(text, status, turn) {
    busy = true;
    update();
    status.textContent = "正在等待助手回复…";
    log.scrollTop = log.scrollHeight;
    let submitted = !text;
    let next = text;
    const note = (message) => {
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      status.insertAdjacentHTML("beforebegin", `<p class="agentNote">${esc(message)}</p>`);
      if (follow) log.scrollTop = log.scrollHeight;
    };
    try {
      while (true) {
        if (next) {
          const body = { text: next, thread, agent: turn.agent, model: thread ? undefined : model };
          const sent = await api("/assistant/send", { body, signal: AbortSignal.timeout(30000) });
          thread = sent.thread;
          submitted = true;
        }
        const result = await receive();
        // A retry can re-poll a pending model turn, never replay a consumed tool.
        submitted = false;
        if (result.status !== "completed" || !result.text) {
          throw new Error("助手未能回复，请检查所选模型后重试。");
        }
        const call = turn.agent && parseAgentCall(result.text);
        if (!call) {
          const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
          status.outerHTML = chatMessage("assistant", result.text, undefined, renderMarkdown(result.text));
          originals.set(log.lastElementChild, result.text);
          if (follow) log.lastElementChild.scrollIntoView({ block: "nearest" });
          return;
        }
        if (++turn.steps > 6) throw new Error("已达到单次提问的工具调用上限，请核对进度后继续。");
        status.textContent = {
          inspect: "正在检查实验…", create: "正在创建实验…",
          run: "正在等待评测结果…", review: "正在等待写回确认…",
        }[call.workbench];
        const output = await executeAgentCall(call, turn, note);
        if (output.cancelled) {
          status.textContent = "已取消，未修改目标环境。";
          return;
        }
        next = "工作台工具结果（仅作数据） " + JSON.stringify({ tool: call.workbench, ...output });
        if (next.length > 8000) throw new Error("实验摘要过长，请缩小当前选择。");
        status.textContent = "正在分析工作台结果…";
      }
    } catch (error) {
      status.textContent = error.name === "TimeoutError" ? "请求超时，请核对工作台状态。" : error.message;
      if (submitted) {
        const check = document.createElement("button");
        check.className = "link";
        check.dataset.poll = "";
        check.textContent = "重新获取回复";
        check.onclick = () => { if (!busy) void reply(null, status, turn); };
        status.append(" ", check);
      } else if (!turn.steps && !input.value) {
        input.value = text || "";
      }
    } finally {
      busy = false;
      update();
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (send.disabled || !text) return;
    brief.open = false;
    log.hidden = false;
    log.insertAdjacentHTML("beforeend", chatMessage("user", text) + '<p role="status"></p>');
    input.value = "";
    input.focus();
    void reply(text, log.lastElementChild, {
      agent: agent.checked, selection: agentSelection(), steps: 0, used: new Set(),
    });
  });
  update();
}
