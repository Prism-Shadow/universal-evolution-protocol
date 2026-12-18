// Both archived traces and live chat render untrusted messages as plain text.
function chatMessage(role, text, timestamp) {
  const user = role === "user";
  const label = user ? "用户" : "助手";
  return `<div class="message ${role}">
    <div class="messageMeta">${user ? "" : '<svg width="20" height="20" aria-hidden="true"><use href="#penguin"/></svg>'}
      ${label}${traceTime(timestamp)}<button class="flat" data-copy-message aria-label="复制${label}消息">复制</button>
    </div>
    <div class="messageBody">${esc(text)}</div>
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

function setupConversation() {
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy-message]");
    if (!button) return;
    const copied = await copyText(button.closest(".message").querySelector(".messageBody").textContent);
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
  let thread;
  let busy = false;

  function update() {
    send.disabled = busy || Boolean(log.querySelector("[data-poll]")) || !input.value.trim();
    reset.disabled = busy;
    reset.hidden = log.hidden;
    field("chat-start").hidden = !log.hidden;
  }

  field("chat-prompts").addEventListener("click", (event) => {
    const prompt = event.target.closest("button");
    if (!prompt) return;
    input.setRangeText(prompt.textContent, input.selectionStart, input.selectionEnd, "end");
    update();
    input.focus();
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
    update();
    input.focus();
  };

  async function reply(text, status) {
    busy = true;
    update();
    status.textContent = "正在等待助手回复…";
    log.scrollTop = log.scrollHeight;
    let submitted = !text;
    try {
      if (text) {
        const result = await api("/assistant/send", { body: { text, thread }, signal: AbortSignal.timeout(30000) });
        thread = result.thread;
        submitted = true;
      }
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const result = await api("/assistant/result", { body: { thread }, signal: AbortSignal.timeout(15000) });
        if (result.status === "running") continue;
        if (result.status !== "completed" || !result.text) {
          submitted = false;
          throw new Error("助手未能回复，请检查项目模型后重试。");
        }
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        status.outerHTML = chatMessage("assistant", result.text);
        if (follow) log.lastElementChild.scrollIntoView({ block: "nearest" });
        return;
      }
      throw new Error("等待超时，助手可能仍在回复。");
    } catch (error) {
      status.textContent = error.name === "TimeoutError" ? "请求超时，请检查连接。" : error.message;
      if (submitted) {
        const check = document.createElement("button");
        check.className = "link";
        check.dataset.poll = "";
        check.textContent = "重新获取回复";
        check.onclick = () => { if (!busy) void reply(null, status); };
        status.append(" ", check);
      } else if (!input.value) {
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
    log.hidden = false;
    log.insertAdjacentHTML("beforeend", chatMessage("user", text) + '<p role="status"></p>');
    input.value = "";
    input.focus();
    void reply(text, log.lastElementChild);
  });
  update();
}
