// Both archived traces and live chat render untrusted messages as plain text.
function chatMessage(role, text) {
  const user = role === "user";
  const label = user ? "用户" : "助手";
  return `<div class="message ${role}">
    <div class="messageMeta">${user ? "" : '<svg width="20" height="20" aria-hidden="true"><use href="#penguin"/></svg>'}
      ${label}<button class="flat" data-copy-message aria-label="复制${label}消息">复制</button>
    </div>
    <div class="messageBody">${esc(text)}</div>
  </div>`;
}

function sessionConversation(detail) {
  if (detail.error) return `<p class="callout error">${esc(detail.error)}</p>`;
  if (!detail.turns) return '<p role="status">正在读取对话…</p>';
  const { turns, index, toolCount, evidence } = detail;
  const turn = turns[index];
  const proof = evidence.length
    ? `<details><summary>Target 证据 · ${evidence.length}</summary>
        ${evidence.map((ev) => `<div>${code(ev.target_id)} · ${esc(ev.coverage)}</div>`).join("")}</details>`
    : "";
  const picker = turns.length > 1
    ? `<select class="traceTurn" aria-label="查看对话轮次">${turns.map((t, i) =>
        option(i, `第 ${i + 1} 轮 · ${t.userText.replace(/\s+/g, " ").slice(0, 42)}`, i === index),
      ).join("")}</select>`
    : "";
  const tools = turn?.tools.length
    ? `<details class="toolTrace"${detail.toolsOpen ? " open" : ""}>
        <summary>本轮调用了 ${turn.tools.length} 次工具</summary>
        <ol>${turn.tools.map((name) => `<li>${code(name)}</li>`).join("")}</ol></details>`
    : "";
  return `<div class="between">
      <small>${detail.count} 条记录 · ${turns.length} 轮对话 · ${toolCount} 次工具调用</small>${picker}
    </div>
    ${turn ? chatMessage("user", turn.userText) + tools +
      (turn.assistantText ? chatMessage("assistant", turn.assistantText) : "<p>未记录该轮助手回复。</p>")
      : "<p>未记录用户提问，可在提取题库时手动填写。</p>"}
    ${proof}`;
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
