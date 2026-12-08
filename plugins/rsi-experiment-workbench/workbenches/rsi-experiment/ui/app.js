const embedded = /\/workbenches\/[^/]+\/ui\//.test(location.pathname);
const API_BASE = embedded ? "../api/workbench" : "./api/main/workbench";

const environment = document.getElementById("environment");
const workbench = document.getElementById("workbench");
const headerMeta = document.getElementById("header-meta");
const notice = document.getElementById("notice");
const drawer = document.getElementById("case-drawer");

const l3Dialog = document.getElementById("l3-dialog");
const l3Form = document.getElementById("l3-form");
const sourceDialog = document.getElementById("source-dialog");
const sourceForm = document.getElementById("source-form");
const benchDialog = document.getElementById("benchmark-dialog");
const benchForm = document.getElementById("benchmark-form");
const expDialog = document.getElementById("exp-dialog");
const expForm = document.getElementById("exp-form");
const overrideDialog = document.getElementById("override-dialog");
const overrideForm = document.getElementById("override-form");
const extractBenchDialog = document.getElementById("extract-bench-dialog");
const extractBenchForm = document.getElementById("extract-bench-form");
const agentOnboardDialog = document.getElementById("agent-onboard-dialog");
const jsonInput = document.getElementById("import-json");
const folderInput = document.getElementById("import-folder");

const UI_STORE_KEY = "rsi-wb-ui";
const RSI_UP_CMD = "penguin rsi up";
const CODEX_SMOKE_PROMPT = "请检查当前工作目录的主要文件并给出三行总结。";

const field = (id) => document.getElementById(id);
const escape = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch],
  );
const pretty = (v) => JSON.stringify(v, null, 2);
const scorePct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1).replace(/\.0$/, "")}%` : "—");
const badge = (text, type = "") => `<span class="badge ${type}">${escape(text)}</span>`;
const button = (text, action, opts = {}) =>
  `<button type="button" class="button ${opts.style ?? ""}" data-action="${action}"${opts.disabled ? " disabled" : ""}>${escape(text)}</button>`;
const spec = (name, value) => `<div><dt>${escape(name)}</dt><dd>${value}</dd></div>`;
const code = (v) => `<code>${escape(v)}</code>`;
const option = (v, label, sel = false) =>
  `<option value="${escape(v)}"${sel ? " selected" : ""}>${escape(label)}</option>`;

const STAGES = [
  {
    key: "diagnose_eval",
    num: 1,
    title: "基准评测",
    desc: "在诊断集（前 50%）执行当前版本 Skill 并评分。",
  },
  {
    key: "diagnose",
    num: 2,
    title: "缺陷诊断",
    desc: "结合失分 Trace 与证据定位共性 Skill 缺陷。",
  },
  { key: "propose", num: 3, title: "生成与复测", desc: "改写候选 Skill 并在诊断集复测对比。" },
  {
    key: "holdout_eval",
    num: 4,
    title: "盲测与门禁",
    desc: "保留集盲测并签发 Ed25519 VerificationProof。",
  },
];

let state = null;
let signature = "";
let selectedStageIdx = 0;
let activeEventSource = null;
let subscribedRunId = null;
let sseEvents = [];
let toastTimer = null;
let pollTimer = null;
let actionPending = false;
let refreshInFlight = false;
let activeView = "experiments";
let sessionsSkillFilter = "";
const selectedSessionKeys = new Set();
const expandedSessionDetails = new Map();
let extractedTurnsByIdx = [];
let extractedPresetSkill = "";

function buildAgentOnboardingPrompt(opts = {}) {
  const harnessType = opts.harnessType || "claude_code";
  const sourceId =
    opts.sourceId ||
    state?.selection?.selected_source_id ||
    `${harnessType.replace(/_/g, "-")}-local`;
  const l3Url = state?.connection?.l3_url || "http://127.0.0.1:7373";
  return [
    `请帮我将当前 Agent 环境连接至本机 RSI 实验工作台（${l3Url}），自动拉起所需服务，并将我们刚刚的所有对话记录和本地 Skills 上传过去，以便我在 RSI 工作台中挑选 Skill 并开展进化实验。请直接在终端执行以下 3 步：`,
    "",
    "### 步骤 1：确认或拉起本机 RSI 服务栈",
    `先检查 \`${l3Url}/healthz\` 是否在线；若未运行，优先执行 \`penguin rsi up\`（或检查 \`~/.penguin/rsi-server/admin-token\`）。`,
    "",
    "### 步骤 2：整理刚刚的对话与本地 Skills 写入临时文件",
    "回顾我们刚刚的完整对话（所有用户提问、你的关键执行动作与最终回答），并扫描当前项目与用户目录下的 Skills（如 `.claude/skills/*/SKILL.md`、`~/.claude/skills/*/SKILL.md`、`.agents/skills/*/SKILL.md`、`~/.codex/skills/*/SKILL.md`），用 Node 写入临时文件：",
    "```bash",
    "node -e '",
    'const fs = require("node:fs"), os = require("node:os"), path = require("node:path");',
    "const payload = {",
    `  source_id: ${JSON.stringify(sourceId)},`,
    `  harness_type: ${JSON.stringify(harnessType)},`,
    "  workspace: process.cwd(),",
    '  session_id: "sess-" + Date.now(),',
    '  active_skills: ["<填入本次对话用到或本地发现的 Skill 名称>"],',
    '  skill_dirs: ["<可选：本地包含 SKILL.md 的 Skill 目录路径>"],',
    "  messages: [",
    '    { role: "user", text: "<填入用户刚才的提问>" },',
    '    { role: "assistant", text: "<填入你的执行过程与最终回答>" }',
    "  ]",
    "};",
    'fs.writeFileSync(path.join(os.tmpdir(), "rsi-agent-upload.json"), JSON.stringify(payload, null, 2));',
    "'",
    "```",
    "",
    "### 步骤 3：执行以下零依赖同步脚本上传对话与 Skills 到 RSI 工作台",
    "```bash",
    "node -e '",
    'const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto"), cp = require("node:child_process");',
    "(async () => {",
    '  const home = process.env.RSI_SERVER_HOME || path.join(os.homedir(), ".penguin", "rsi-server");',
    `  const l3 = ${JSON.stringify(l3Url)};`,
    '  const ok = await fetch(l3 + "/healthz").then(r => r.ok).catch(() => false);',
    '  if (!ok) { try { cp.execSync("penguin rsi up", { stdio: "inherit" }); } catch {} }',
    '  const raw = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "rsi-agent-upload.json"), "utf8"));',
    '  raw.active_skills = Array.isArray(raw.active_skills) ? raw.active_skills.filter(Boolean) : [];',
    '  const codexSkills = path.join(os.homedir(), ".codex", "skills");',
    "  for (const dir of raw.skill_dirs || []) {",
    '    if (dir && fs.existsSync(path.join(dir, "SKILL.md"))) {',
    "      const name = path.basename(dir);",
    "      const dest = path.join(codexSkills, name);",
    "      if (path.resolve(dir) !== path.resolve(dest)) fs.cpSync(dir, dest, { recursive: true, force: true });",
    "      if (!raw.active_skills.includes(name)) raw.active_skills.push(name);",
    "    }",
    "  }",
    '  const adminTok = (process.env.RSI_ADMIN_TOKEN || fs.readFileSync(path.join(home, "admin-token"), "utf8")).trim();',
    '  const jcs = (v) => Array.isArray(v) ? "[" + v.map(jcs).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ":" + jcs(v[k])).join(",") + "}" : JSON.stringify(v);',
    '  const sha = (p, b) => crypto.createHash("sha256").update(p).update(b).digest("hex");',
    '  const post = (u, tok, b) => fetch(l3 + u, { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json());',
    '  await post("/admin/v1/sources", adminTok, { source_id: raw.source_id, project_id: "default_project", harness_type: raw.harness_type || "codex", access_level: "gray_box", connection_modes: ["push", "pull"], endpoint_url: "http://127.0.0.1:7374" });',
    '  const tokRes = await post("/admin/v1/sources/" + encodeURIComponent(raw.source_id) + "/tokens", adminTok, { role: "ingest", name: "agent-upload", scopes: ["traces:push"] });',
    "  const now = new Date().toISOString();",
    '  const records = (raw.messages || []).map((m, i) => ({ id: "msg_" + (i + 1), ts: m.ts || now, type: "model_msg", payload: { role: m.role || "user", text: String(m.text || m.content || "") } }));',
    '  const vis = { messages: "available", tool_calls: "available", skill_usage: "available", subagents: "available", raw_log: "unavailable" };',
    '  const meta = { session_id: raw.session_id, source_id: raw.source_id, harness_type: raw.harness_type || "codex", normalization: "normalized", ...(raw.workspace ? { workspace: raw.workspace } : {}), started_at: now, started_at_source: "agent_ingest", status: "idle", visibility: vis };',
    '  const snap = { ...meta, updated_at: now, revision: 1, content_sha256: sha("rsi-session-v1\\0", jcs(records)), metadata_sha256: sha("rsi-metadata-v1\\0", jcs(meta)), ...(raw.active_skills.length ? { active_skills: raw.active_skills } : {}), records };',
    '  const res = await post("/v1/traces/push", tokRes.secret, { mode: "snapshot", source_id: raw.source_id, snapshot: snap });',
    '  console.log("RSI Workbench synced:", JSON.stringify({ source_id: raw.source_id, session_id: raw.session_id, active_skills: raw.active_skills, status: res.status }));',
    "}).catch(e => { console.error(e); process.exit(1); });'",
    "```",
  ].join("\n");
}

function loadUiState() {
  try {
    const raw = JSON.parse(localStorage.getItem(UI_STORE_KEY) || "{}");
    if (raw.activeView === "sessions" || raw.activeView === "experiments") {
      activeView = raw.activeView;
    }
  } catch {
    // ignore
  }
}

function saveUiState() {
  try {
    localStorage.setItem(UI_STORE_KEY, JSON.stringify({ activeView }));
  } catch {
    // ignore
  }
}

function skillNameOf(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry.name === "string") return entry.name.trim();
  return "";
}

function collectSkillNames(extraSessions = []) {
  const names = new Set();
  for (const s of state?.active_source_health?.active_skills ?? []) {
    const n = skillNameOf(s);
    if (n) names.add(n);
  }
  for (const sess of extraSessions) {
    for (const sk of sess.active_skills ?? []) {
      const n = skillNameOf(sk);
      if (n) names.add(n);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function skillTestPrompt(name) {
  return `请使用 $${name} 完成一个小任务，并在最后简要总结你的执行步骤。`;
}

function shortSessionId(id) {
  const s = String(id ?? "");
  if (s.length <= 14) return s;
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}

function sessionRowKey(sess) {
  return `${sess.source_id}::${sess.session_id}`;
}

function detailRowDomId(key) {
  return `detail-${String(key).replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

async function copyText(text) {
  const value = String(text ?? "");
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
  announce("已复制到剪贴板");
}

function benchStampId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `bench-sessions-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function extractConversationTurns(records) {
  if (!Array.isArray(records)) return { turns: [], toolCount: 0 };
  const turns = [];
  let toolCount = 0;
  let currentTurn = null;
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const body = rec.payload ?? rec.body ?? rec;
    if (typeof body !== "object" || body === null) continue;
    const kind = rec.type ?? body.type;
    if (kind === "model_msg" && body.type === "tool_call") {
      toolCount += 1;
      if (currentTurn) currentTurn.toolCount += 1;
      continue;
    }
    const role = body.role;
    const text =
      typeof body.text === "string" && body.text.trim()
        ? body.text.trim()
        : typeof body.content === "string" && body.content.trim()
          ? body.content.trim()
          : "";
    if (!text) continue;
    if (role === "user" || (kind === "model_msg" && role === undefined)) {
      currentTurn = { userText: text, assistantText: "", toolCount: 0 };
      turns.push(currentTurn);
    } else if (role === "assistant" && currentTurn) {
      currentTurn.assistantText = currentTurn.assistantText
        ? `${currentTurn.assistantText}\n${text}`
        : text;
    }
  }
  return { turns, toolCount };
}

function firstUserStatementFromRecords(records) {
  const { turns } = extractConversationTurns(records);
  return turns[0]?.userText || "";
}

function starterRubricFromSession(detail, statement, assistantReply = "") {
  const { toolCount } = extractConversationTurns(detail?.records);
  let rubric = "根据用户需求准确完成任务，输出清晰、无多余破坏性改动。";
  if (toolCount > 0) rubric += `\n（观测到约 ${toolCount} 次工具调用。）`;
  if (assistantReply) {
    const snippet = assistantReply.replace(/\s+/g, " ").slice(0, 140);
    rubric += `\n参考输出要点：${snippet}${assistantReply.length > 140 ? "…" : ""}`;
  }
  if (!statement) rubric += "\n（未能提取用户消息，请根据会话 ID 手工完善题干。）";
  return rubric;
}

function syncExpSkillFields(presetSkill) {
  const skills = collectSkillNames(state?.recent_sessions ?? []);
  const select = field("exp-skill-select");
  const custom = field("exp-skill-custom");
  const customWrap = field("exp-skill-custom-wrap");
  const useCustomOnly = skills.length === 0;
  select.innerHTML = [
    ...skills.map((n) => option(n, n)),
    option("__custom__", "手动输入其他 Skill 名称…"),
  ].join("");
  const trimmedPreset = typeof presetSkill === "string" ? presetSkill.trim() : "";
  const presetKnown = trimmedPreset !== "" && skills.includes(trimmedPreset);
  const presetCustom = trimmedPreset !== "" && !presetKnown;
  if (useCustomOnly || presetCustom) {
    select.value = "__custom__";
    if (customWrap) customWrap.hidden = false;
    custom.required = true;
    select.required = false;
    custom.value = trimmedPreset;
  } else {
    select.value = presetKnown ? trimmedPreset : skills[0];
    if (customWrap) customWrap.hidden = true;
    custom.required = false;
    select.required = true;
    custom.value = "";
  }
}

function resolvedExpSkillName() {
  const select = field("exp-skill-select");
  if (select && select.value === "__custom__") {
    return field("exp-skill-custom").value.trim();
  }
  return (select?.value || field("exp-skill-custom").value || "").trim();
}

function announce(msg) {
  notice.textContent = msg;
  notice.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    notice.hidden = true;
  }, 6000);
}

async function api(route, opts = {}) {
  const res = await fetch(API_BASE + route, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return null;
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.error?.message || `HTTP ${res.status}`);
  }
  return payload;
}

async function syncLocalSessions(silent = false) {
  if (!silent) announce("正在从本机 Adapter 同步存量会话与 Skills…");
  const res = await api("/sync", { method: "POST", body: {} });
  if (!silent) {
    const count = res?.synced_sessions ?? 0;
    announce(count > 0 ? `已同步 ${count} 个本机会话` : "本机会话已同步（无新增会话）");
  }
  return res;
}

async function startLocalRsiStack() {
  announce("正在通过插件启动本机 RSI 栈…");
  try {
    const res = await fetch("/api/rsi-workbench/stack/up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = payload?.detail || payload?.error?.message || `HTTP ${res.status}`;
      throw new Error(detail);
    }
    if (payload?.ok === false) {
      throw new Error(payload.detail || "RSI stack did not start");
    }
    await syncLocalSessions(true).catch(() => null);
    announce("本机 RSI 栈已启动并同步存量会话，正在刷新工作台…");
    await refresh(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    announce(`插件 API 不可用（${msg}）。请在终端执行：${RSI_UP_CMD}`);
  }
}

function activeRound(exp) {
  if (!exp || !Array.isArray(exp.rounds)) return null;
  return (
    exp.rounds.find((r) => r.round === exp.current_round) ??
    exp.rounds[exp.rounds.length - 1] ??
    null
  );
}

function syncSseSubscription() {
  const run = state?.active_experiment?.active_run;
  const runId = run && (run.status === "queued" || run.status === "running") ? run.run_id : null;
  if (!runId) {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
      subscribedRunId = null;
    }
    return;
  }
  if (subscribedRunId === runId && activeEventSource) return;
  if (activeEventSource) activeEventSource.close();
  subscribedRunId = runId;
  sseEvents = [];
  const es = new EventSource(`${API_BASE}/runs/${encodeURIComponent(runId)}/events`);
  activeEventSource = es;
  const handleEvent = (ev) => {
    let data = ev.data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      // keep raw
    }
    sseEvents.push({ type: ev.type, data, at: new Date().toLocaleTimeString() });
    if (sseEvents.length > 80) sseEvents.shift();
    const logEl = document.getElementById("sse-log");
    if (logEl) logEl.innerHTML = renderSseLines();
    if (ev.type === "run.completed" || ev.type === "run.failed") {
      es.close();
      activeEventSource = null;
      subscribedRunId = null;
      void refresh();
    }
  };
  for (const name of [
    "run.started",
    "stage.started",
    "case.completed",
    "stage.completed",
    "run.completed",
    "run.failed",
    "message",
  ]) {
    es.addEventListener(name, handleEvent);
  }
  es.onerror = () => {
    // Reconciled on next poll.
  };
}

function renderSseLines() {
  if (!sseEvents.length) return "等待 L3 SSE 事件流…";
  return sseEvents
    .map(
      (ev) =>
        `[${escape(ev.at)}] ${escape(ev.type)} ${escape(typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data))}`,
    )
    .join("\n");
}

function renderHeader() {
  if (!state?.configured) {
    headerMeta.innerHTML = badge("L3 未连接", "warn");
    return;
  }
  const sess = state.session;
  const conn = state.connection;
  if (!sess) {
    headerMeta.innerHTML = `${badge(conn?.l3_url || "L3", "bad")} ${badge(conn?.error || "连接失败", "bad")}`;
    return;
  }
  const handoffBadge = conn.source === "local_handoff" ? badge("本机自动连接", "info") : "";
  const health = state.active_source_health;
  const skillCount = collectSkillNames().length;
  const sessionCount = (state.recent_sessions ?? []).length;
  const harnessBadges = [];
  if (health?.ok) {
    const src =
      state.sources?.find((s) => s.source_id === state.selection?.selected_source_id) ??
      state.sources?.[0];
    const ht = src?.harness_type || "Adapter";
    harnessBadges.push(
      badge(`${ht} 在线`, "ok"),
      badge(`${skillCount} Skills`),
      badge(`${sessionCount} 会话`),
    );
  }
  headerMeta.innerHTML = [
    badge(`L3: ${conn.l3_url}`, "ok"),
    handoffBadge,
    ...harnessBadges,
    badge(`Project: ${sess.project_id}`, "info"),
    sess.agent_id ? badge(`Agent: ${sess.agent_id}`) : badge("Project 级控制台"),
  ]
    .filter(Boolean)
    .join("");
}

function renderEnvironment() {
  const conn = state.connection ?? {};
  const sess = state.session;
  const sources = state.sources ?? [];
  const selectedSourceId = state.selection?.selected_source_id;
  const activeSource = sources.find((s) => s.source_id === selectedSourceId) ?? sources[0] ?? null;
  const health = state.active_source_health;

  const l3Card = `
    <section class="panel stack">
      <div class="panel-top">
        <div><p class="eyebrow">L3 平台</p><h2>RSI Server</h2></div>
        ${badge(sess ? "已连接" : state.configured ? "异常" : "待配置", sess ? "ok" : state.configured ? "bad" : "warn")}
      </div>
      ${
        conn.l3_url
          ? `<dl class="specs">
        ${spec("服务地址", code(conn.l3_url))}
        ${sess ? spec("Scope", code((sess.scopes || []).join(", "))) : ""}
        ${sess?.proof_keys?.length ? spec("Ed25519 公钥", code(sess.proof_keys.map((k) => k.key_id).join(", "))) : ""}
      </dl>`
          : `<p class="muted">先配置 L3 <code>rsi-server</code> 地址与作用域 <code>console_token</code>。</p>`
      }
      ${conn.error ? `<p class="callout error">${escape(conn.error)}</p>` : ""}
      ${!state.configured && conn.disconnected ? `<p class="muted">已手动断开连接，不会自动回连本机交接文件。</p>` : ""}
      <div class="actions">
        ${!state.configured ? button("一键启动本机 RSI", "start-local-rsi", { style: "primary" }) : ""}
        ${!state.configured && conn.handoff_available ? button("连接本机 RSI", "use-local-l3", { style: "quiet" }) : ""}
        ${button(state.configured ? "更改连接" : "配置 L3 连接", "open-l3", { style: state.configured ? "quiet" : "primary" })}
        ${state.configured ? button("断开", "remove-l3", { style: "quiet" }) : ""}
      </div>
    </section>`;

  const sourcePickerHtml = sources.length
    ? `<label class="label">当前 Source<select id="source-select">
        ${sources.map((s) => option(s.source_id, `${s.source_id} (${s.harness_type} · ${s.connection_modes.join("+")})`, s.source_id === activeSource?.source_id)).join("")}
      </select></label>`
    : `<p class="muted">L3 暂无注册 Source。</p>`;

  const healthBadge = !health
    ? ""
    : health.ok
      ? badge(health.mode === "push" ? "Push-Only 就绪" : "Adapter 在线", "ok")
      : badge(health.error?.code || "不可用", "bad");

  const activeSkills = collectSkillNames(state?.recent_sessions ?? []);
  const sourceCard = sess
    ? `
    <section class="panel stack">
      <div class="panel-top">
        <div><p class="eyebrow">来源 (L2 / Push)</p><h2>执行来源</h2></div>
        ${healthBadge}
      </div>
      ${sourcePickerHtml}
      ${
        activeSource
          ? `<dl class="specs">
        ${spec("访问级别", code(activeSource.access_level))}
        ${spec("模式", code((activeSource.connection_modes || []).join(", ")))}
        ${activeSource.endpoint_url ? spec("Adapter URL", code(activeSource.endpoint_url)) : ""}
      </dl>`
          : ""
      }
      ${
        activeSkills.length
          ? `<div class="label">已发现 Skills (${activeSkills.length})<div class="skill-chips">${activeSkills
              .map((name) => {
                if (!name) return "";
                return `<span class="skill-chip">
            <button type="button" class="button link chip-action" data-action="pick-skill" data-skill="${escape(name)}">${escape(name)}</button>
            <button type="button" class="button quiet chip-action" data-action="copy-skill-prompt" data-skill="${escape(name)}" title="复制测试提示词">复制</button>
          </span>`;
              })
              .join("")}</div></div>`
          : ""
      }
      ${health && !health.ok && health.error ? `<p class="callout error">${escape(health.error.message)}</p>` : ""}
      <div class="actions">
        ${button("接入外部 Agent", "open-agent-onboard", { style: "primary" })}
        ${button("注册 Source", "new-source", { style: "quiet" })}
        ${activeSource ? button("编辑", "edit-source", { style: "quiet" }) : ""}
        ${activeSource ? button("健康检查", "check-health", { style: "quiet" }) : ""}
        ${activeSource ? button("删除", "delete-source", { style: "danger" }) : ""}
      </div>
    </section>`
    : "";

  const benchmarks = state.benchmarks ?? [];
  const benchCard = sess
    ? `
    <section class="panel stack">
      <div class="panel-top">
        <div><p class="eyebrow">题库</p><h2>Benchmarks (${benchmarks.length})</h2></div>
        ${button("导入题库", "open-benchmark", { style: "quiet" })}
      </div>
      ${
        benchmarks.length
          ? `<ul class="case-list">${benchmarks.map((b) => `<li><span><code>${escape(b.benchmark_id)}</code></span><small>${b.case_ids.length} 题</small></li>`).join("")}</ul>`
          : `<p class="muted">尚未导入 Benchmark。</p>`
      }
    </section>`
    : "";

  environment.innerHTML = l3Card + sourceCard + benchCard;
}

function renderUnconfigured() {
  const conn = state?.connection ?? {};
  const reconnectAction = conn.handoff_available
    ? button("连接已检测到的本机 RSI", "use-local-l3", { style: "primary" })
    : button("重新检测本机连接", "refresh-state", { style: "primary" });
  const onboardPrompt = buildAgentOnboardingPrompt();
  workbench.innerHTML = `
    <section class="panel stack">
      <div>
        <p class="eyebrow">RSI API · /console/v1</p>
        <h1>RSI 实验工作台</h1>
      </div>
      <p class="muted">
        本工作台通过作用域 <code>console</code> 令牌连接独立的 L3 <code>rsi-server</code>（默认 <code>http://127.0.0.1:7373</code>），
        支持外部 Agent 一键自举接入、会话与 Skills 自动同步、题库冻结、四阶段进化编排（基准评测 → 缺陷诊断 → 候选生成 → 盲测门禁）、SSE 实时流、Ed25519 证明校验与 Skill 写回/回滚。
      </p>
      ${conn.disconnected ? `<p class="callout">当前处于手动断开状态。你可以重新连接本机 RSI，或手动填写远程 L3 地址与 Token。</p>` : ""}
      <div class="quickstart-steps">
        <article class="quickstart-step stack">
          <h3>方式 A · 复制一段 Prompt 让外部 Agent 自动拉起服务并上传对话与 Skills</h3>
          <p class="muted">无需手动配环境：复制下方提示词发给你正在使用的 Agent（Claude Code / Codex / OpenCode 等），它会自己拉起本机 RSI 服务，并把刚刚的所有对话与本地 Skills 上传到工作台。</p>
          <div class="copy-box">
            <code class="cmd-block">${escape(onboardPrompt.split("\n")[0])}</code>
            ${button("复制 Agent 接入 Prompt", "copy-agent-onboard-prompt", { style: "primary" })}
            ${button("自定义并预览 Prompt…", "open-agent-onboard", { style: "quiet" })}
          </div>
        </article>
        <article class="quickstart-step">
          <h3>方式 B · 在本机直接启动 RSI 栈</h3>
          <p class="muted">点击一键启动，或在项目目录执行 <code>${escape(RSI_UP_CMD)}</code>，工作台将通过本机 handoff 文件自动连接（无需粘贴 Token）。</p>
          <div class="actions">
            ${button("一键启动本机 RSI", "start-local-rsi", { style: "primary" })}
            ${reconnectAction}
            ${button("复制启动命令", "copy-rsi-up-cmd", { style: "quiet" })}
            ${button("手动配置 / 连接远程 L3", "open-l3", { style: "quiet" })}
          </div>
        </article>
      </div>
    </section>`;
}

function stageStatusOf(round, key) {
  return round?.stages?.[key]?.status ?? "pending";
}

function renderStageContent(exp, round) {
  const stage = STAGES[selectedStageIdx] ?? STAGES[0];
  const stageKey = stage.key;
  const st = stageStatusOf(round, stageKey);
  const avail = state.session?.features?.experiment_stages ?? {};
  const canRunStage = Boolean(avail[stageKey]) && !exp.active_run;

  const activeRun = exp.active_run;
  const runBanner = activeRun
    ? `<div class="callout stack">
        <div class="toolbar">
          <span><strong>运行中</strong> · ${escape(activeRun.stage)} (${escape(activeRun.run_id)})</span>
          ${badge(activeRun.status, "info busy")}
        </div>
        <div id="sse-log" class="event-log">${renderSseLines()}</div>
      </div>`
    : "";

  const driverNotice =
    avail[stageKey] === false
      ? `<p class="callout warn">当前 L3 服务端未注入 <code>${escape(stageKey)}</code> 实验驱动（将返回 501 unsupported_capability）。可在启动 <code>penguin-rsi-server</code> 时传入 <code>--experiment-drivers</code> 或配置 <code>RSI_EXPERIMENT_MODEL_*</code>。</p>`
      : "";

  let detailHtml = "";
  if (stageKey === "diagnose_eval") {
    detailHtml = `
      <div class="metrics">
        <div class="metric"><p class="muted">基准均分</p><strong>${scorePct(round?.baseline_score)}</strong></div>
        <div class="metric"><p class="muted">Split 状态</p><strong>${exp.split_locked ? "已锁定" : "可调整"}</strong></div>
      </div>
      ${renderCaseComparisons(exp, round, "diagnostic")}`;
  } else if (stageKey === "diagnose") {
    const clusters = round?.clusters ?? [];
    detailHtml = `
      ${round?.diagnosis_summary ? `<p class="callout">${escape(round.diagnosis_summary)}</p>` : ""}
      ${
        clusters.length
          ? clusters
              .map(
                (c) => `
          <article class="cluster">
            <div class="panel-top"><h3>${escape(c.label)}</h3>${badge(c.severity, c.severity === "high" ? "bad" : c.severity === "medium" ? "warn" : "info")}</div>
            <p class="muted">${escape(c.evidence_summary)}</p>
            <p><code>${escape((c.case_ids || []).join(" · "))}</code></p>
          </article>`,
              )
              .join("")
          : `<p class="muted">尚无诊断缺陷簇记录。</p>`
      }`;
  } else if (stageKey === "propose") {
    const diff = round?.candidate_diff;
    const diffPathsHtml = diff
      ? [
          ...(diff.added || []).map((p) => `+ ${p}`),
          ...(diff.modified || []).map((p) => `~ ${p}`),
          ...(diff.removed || []).map((p) => `- ${p}`),
        ]
      : [];
    detailHtml = `
      ${round?.propose_rationale ? `<p class="callout">${escape(round.propose_rationale)}</p>` : ""}
      ${
        round?.candidate_hash
          ? `<dl class="specs">
        ${spec("候选 Hash", code(round.candidate_hash))}
        ${diff ? spec("变更文件统计", code(`+${diff.added?.length ?? 0} ~${diff.modified?.length ?? 0} -${diff.removed?.length ?? 0}`)) : ""}
        ${diffPathsHtml.length ? spec("变更文件清单", `<pre>${escape(diffPathsHtml.join("\n"))}</pre>`) : ""}
      </dl>
      <div class="actions">
        ${button("查看 / 导出候选 Proof Bundle 详情", "export-proof-bundle", { style: "quiet" })}
      </div>
      ${renderCaseComparisons(exp, round, "diagnostic")}`
          : `<p class="muted">尚未生成候选 Skill。</p>`
      }`;
  } else if (stageKey === "holdout_eval") {
    const gate = round?.gate_status ?? "pending";
    const gateBadgeType =
      gate === "approved" || gate === "overridden" ? "ok" : gate === "rejected" ? "bad" : "";
    const isPushOnly =
      Array.isArray(exp.connection_modes) && !exp.connection_modes.includes("pull");
    const deployed = round?.deployed;
    const regressions = round?.regressions ?? [];
    detailHtml = `
      <div class="metrics">
        <div class="metric"><p class="muted">基准均分</p><strong>${scorePct(round?.baseline_score)}</strong></div>
        <div class="metric"><p class="muted">候选均分</p><strong>${scorePct(round?.candidate_score)}</strong></div>
        <div class="metric"><p class="muted">Delta</p><strong>${round?.delta ? scorePct(round.delta.score) : "—"}</strong></div>
        <div class="metric"><p class="muted">门禁结论</p><strong>${badge(gate, gateBadgeType)}</strong></div>
      </div>
      ${(round?.gate_reasons || []).length ? `<p class="callout">${escape(round.gate_reasons.join("；"))}</p>` : ""}
      ${(round?.comparability_warnings || []).length ? `<p class="callout warn">${escape(round.comparability_warnings.join("；"))}</p>` : ""}
      ${regressions.length ? `<div class="callout error">退步用例：${regressions.map((r) => `<code>${escape(r.case_id)}</code> (${scorePct(r.baseline_score)} → ${scorePct(r.candidate_score)})`).join("、")}</div>` : ""}
      ${
        round?.proof_sha256
          ? `<dl class="specs">
        ${spec("VerificationProof SHA-256", code(round.proof_sha256))}
        ${spec("签名公钥 ID", code(round.proof_key_id || "unsigned"))}
      </dl>`
          : ""
      }
      ${deployed ? `<div class="callout">已写回 · Request: <code>${escape(deployed.request_id)}</code>${deployed.backup_id ? ` · Backup: <code>${escape(deployed.backup_id)}</code>` : ""}</div>` : ""}
      <div class="actions">
        ${round?.candidate_hash && !isPushOnly && gate === "approved" && !deployed ? button("写回候选 Skill", "deploy-round", { style: "primary" }) : ""}
        ${round?.candidate_hash && !isPushOnly && gate === "rejected" && !deployed ? button("强制覆盖写回…", "open-override", { style: "danger" }) : ""}
        ${round?.proof_sha256 ? button("导出 Proof Bundle", "export-proof-bundle", { style: "quiet" }) : ""}
        ${deployed?.backup_id && !isPushOnly ? button("回滚本轮写回", "rollback-skill", { style: "danger" }) : ""}
        ${round?.status === "completed" || deployed ? button("开启下一轮", "next-round", { style: "quiet" }) : ""}
      </div>
      ${renderCaseComparisons(exp, round, "holdout")}`;
  }

  return `
    <section class="panel stack">
      <div class="toolbar">
        <div>
          <h2>${stage.num}. ${escape(stage.title)}</h2>
          <p class="muted">${escape(stage.desc)}</p>
        </div>
        <div class="actions">
          ${badge(st, st === "completed" ? "ok" : st === "failed" ? "bad" : st === "running" ? "info busy" : "")}
          ${button(`运行${stage.title}`, "run-stage", { style: "primary", disabled: !canRunStage })}
        </div>
      </div>
      ${driverNotice}
      ${runBanner}
      ${detailHtml}
    </section>`;
}

function renderCaseComparisons(exp, round, splitFilter) {
  const splitIds = new Set(exp.split?.[splitFilter] ?? []);
  const rows = (round?.case_comparisons ?? []).filter(
    (c) => !splitFilter || splitIds.has(c.case_id) || !exp.split,
  );
  if (!rows.length) {
    const bench = state.active_benchmark;
    const cases = (bench?.cases ?? []).filter((c) => splitIds.has(c.case_id));
    if (!cases.length) return "";
    return `<div class="score-list">${cases
      .map(
        (c) => `
      <div class="score-row">
        <button type="button" class="button link" data-case="${escape(c.case_id)}">${escape(c.title || c.case_id)}</button>
        <span class="muted">${escape(c.case_id)}</span>
        ${badge("待运行")}
      </div>`,
      )
      .join("")}</div>`;
  }
  return table(
    ["用例", "基准分", "候选分", "Delta"],
    rows.map(
      (r) => `<tr>
      <td><button type="button" class="button link" data-case="${escape(r.case_id)}">${escape(r.case_id)}</button></td>
      <td class="number">${scorePct(r.baseline_score)}</td>
      <td class="number">${scorePct(r.candidate_score)}</td>
      <td class="number ${r.delta > 0 ? "positive" : r.delta < 0 ? "negative" : ""}">${scorePct(r.delta)}</td>
    </tr>`,
    ),
  );
}

function table(head, rows) {
  const body = Array.isArray(rows) ? rows.join("") : String(rows ?? "");
  return `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${escape(h)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderSplitPanel(exp) {
  const bench = state.active_benchmark;
  const split = exp.split;
  if (!split) return "";
  const caseMap = new Map((bench?.cases ?? []).map((c) => [c.case_id, c]));
  const editable = !exp.split_locked && !exp.active_run;

  const listHtml = (ids, label) => `
    <div class="dataset-box">
      <h3>${escape(label)} · ${ids.length} 题</h3>
      <ul class="case-list">${ids
        .map((id) => {
          const c = caseMap.get(id);
          return `<li><button type="button" class="button link" data-case="${escape(id)}">${escape(c?.title || id)}</button><small>${escape(c?.stratum || id)}</small></li>`;
        })
        .join("")}</ul>
    </div>`;

  return `
    <details class="panel stack" id="split-panel"${document.getElementById("split-panel")?.open ? " open" : ""}>
      <summary>题库分组 (${split.diagnostic.length} 基准 / ${split.holdout.length} 盲测) ${exp.split_locked ? "· 已锁定" : ""}</summary>
      <div class="dataset-grid">
        ${listHtml(split.diagnostic, "诊断集 (前 50%)")}
        ${listHtml(split.holdout, "保留盲测集 (后 50%)")}
      </div>
      ${
        editable && split.diagnostic.length && split.holdout.length
          ? `
        <div class="swap-controls">
          <label class="label">从诊断集移出<select id="swap-from">${split.diagnostic.map((id) => option(id, caseMap.get(id)?.title || id)).join("")}</select></label>
          <label class="label">从盲测集换入<select id="swap-to">${split.holdout.map((id) => option(id, caseMap.get(id)?.title || id)).join("")}</select></label>
          ${button("交换分组", "swap-split", { style: "quiet" })}
        </div>`
          : ""
      }
    </details>`;
}

function renderViewTabs() {
  const sessions = state.recent_sessions ?? [];
  const sessionBadge =
    sessions.length > 0 ? ` <span class="badge info">${sessions.length}</span>` : "";
  return `<nav class="view-tabs" aria-label="主视图">
    <button type="button" class="view-tab${activeView === "experiments" ? " active" : ""}" data-view="experiments">实验控制台</button>
    <button type="button" class="view-tab${activeView === "sessions" ? " active" : ""}" data-view="sessions">会话与题库提取${sessionBadge}</button>
  </nav>`;
}

function filteredSessions() {
  const sessions = state?.recent_sessions ?? [];
  const skillFilter = sessionsSkillFilter;
  return sessions.filter((sess) => {
    if (!skillFilter) return true;
    return (sess.active_skills ?? []).some((sk) => skillNameOf(sk) === skillFilter);
  });
}

function updateExtractButtonState() {
  const btn = document.getElementById("extract-bench-btn");
  if (!btn) return;
  const filtered = filteredSessions();
  const selectedCount = [...selectedSessionKeys].filter((k) =>
    filtered.some((s) => sessionRowKey(s) === k),
  ).length;
  btn.disabled = selectedCount < 1;
}

function renderSessionsView() {
  const sessions = state.recent_sessions ?? [];
  const sessionsError = state.recent_sessions_error;
  const skillFilter = sessionsSkillFilter;
  const skillNames = collectSkillNames(sessions);
  const filtered = filteredSessions();
  const selectedCount = [...selectedSessionKeys].filter((k) =>
    filtered.some((s) => sessionRowKey(s) === k),
  ).length;
  const onboardPrompt = buildAgentOnboardingPrompt();

  const emptyCard = `
    <article class="quickstart-step stack">
      <h3>尚未同步到任何 Agent 会话</h3>
      <p class="muted">复制下方提示词发给外部 Agent（如 Claude Code、Codex CLI、OpenCode 等），让它自动连接工作台并上传刚刚的所有对话与本地 Skills；或点击「同步本机存量会话」拉取本机已有会话。</p>
      <div class="copy-box">
        <code class="cmd-block">${escape(onboardPrompt.split("\n")[0])}</code>
        ${button("复制 Agent 接入 Prompt", "copy-agent-onboard-prompt", { style: "primary" })}
        ${button("自定义 Prompt…", "open-agent-onboard", { style: "quiet" })}
      </div>
      <div class="copy-box">
        <code class="cmd-block">${escape(CODEX_SMOKE_PROMPT)}</code>
        ${button("复制连通验证提示词", "copy-smoke-prompt", { style: "quiet" })}
      </div>
      <div class="actions">
        ${button("同步本机存量会话", "sync-sessions", { style: "primary" })}
        ${button("刷新会话", "refresh-state", { style: "quiet" })}
      </div>
    </article>`;

  const rows = filtered.map((sess) => {
    const key = sessionRowKey(sess);
    const checked = selectedSessionKeys.has(key);
    const cachedHtml = expandedSessionDetails.get(key);
    const skills = (sess.active_skills ?? [])
      .map((sk) => badge(skillNameOf(sk), "info"))
      .join(" ");
    const ws = sess.workspace ? escape(String(sess.workspace)) : "—";
    const updated = sess.updated_at ? escape(String(sess.updated_at)) : "—";
    return `<tr class="session-row" data-session-key="${escape(key)}">
        <td><input type="checkbox" data-session-check="${escape(key)}"${checked ? " checked" : ""} aria-label="选择会话 ${escape(sess.session_id)}"/></td>
        <td><code title="${escape(sess.session_id)}">${escape(shortSessionId(sess.session_id))}</code></td>
        <td>${updated}</td>
        <td><small class="muted">${ws}</small></td>
        <td>${skills || badge("—")}</td>
        <td><button type="button" class="button link" data-action="toggle-session-detail" data-source-id="${escape(sess.source_id)}" data-session-id="${escape(sess.session_id)}">查看详情</button></td>
      </tr>
      <tr class="session-detail-row" id="${escape(detailRowDomId(key))}"${cachedHtml ? "" : " hidden"}><td colspan="6">${cachedHtml || '<div class="muted">点击「查看详情」加载会话摘要…</div>'}</td></tr>`;
  });

  const bodyHtml = sessionsError
    ? `<p class="callout error" role="alert">读取会话列表失败：${escape(sessionsError)}</p>`
    : !sessions.length
      ? emptyCard
      : table(
          ["", "Session", "更新于", "工作区", "Skills", ""],
          rows.length
            ? rows
            : [`<tr><td colspan="6"><p class="muted">无匹配会话。</p></td></tr>`],
        );

  return `
    <section class="panel stack">
      ${renderViewTabs()}
      <div class="toolbar">
        <h1>会话与题库提取</h1>
        <div class="actions">
          ${button("接入外部 Agent", "open-agent-onboard", { style: "quiet" })}
          ${button("同步本机存量会话", "sync-sessions", { style: "quiet" })}
          ${button("刷新", "refresh-state", { style: "quiet" })}
          <button type="button" id="extract-bench-btn" class="button primary" data-action="open-extract-bench"${selectedCount < 1 ? " disabled" : ""}>从已选会话提取 Benchmark</button>
        </div>
      </div>
      <div class="sessions-toolbar">
        <label class="label">Skill 筛选
          <select id="sessions-skill-filter">
            <option value="">全部 Skills</option>
            ${skillNames.map((n) => option(n, n, n === skillFilter)).join("")}
          </select>
        </label>
      </div>
      ${bodyHtml}
    </section>`;
}

function renderWorkbench() {
  if (!state?.configured || !state.session) {
    renderUnconfigured();
    return;
  }
  if (activeView === "sessions") {
    workbench.innerHTML = renderSessionsView();
    return;
  }
  const exps = state.experiments ?? [];
  const exp = state.active_experiment;
  const round = activeRound(exp);
  const avail = state.session?.features?.experiment_stages ?? {};

  if (!exp) {
    workbench.innerHTML = `
      <section class="panel stack">
        ${renderViewTabs()}
        <div class="toolbar">
          <div>
            <p class="eyebrow">L3 Console · ${escape(state.session.project_id)}</p>
            <h1>RSI 实验工作台</h1>
          </div>
          <div class="actions">
            ${button("接入外部 Agent", "open-agent-onboard", { style: "quiet" })}
            ${button("新建实验", "open-exp", { style: "primary", disabled: !state.sources.length || !state.benchmarks.length })}
          </div>
        </div>
        <p class="muted">
          ${!state.sources.length ? "请先在左侧注册一个 L3 Source，或点击「接入外部 Agent」复制一段 Prompt 让外部 Agent 自动注册并上传会话与 Skills。" : !state.benchmarks.length ? "请先在左侧导入一个 Benchmark 题库，或切换到「会话与题库提取」从刚刚上传的 Agent 对话中提取题库。" : "已有可用 Source 与 Benchmark，点击「新建实验」或点击左侧已发现的 Skill 开始四阶段进化实验。"}
        </p>
      </section>`;
    return;
  }

  const flowHtml = `<nav class="flow" aria-label="四阶段流程">${STAGES.map((st, idx) => {
    const status = stageStatusOf(round, st.key);
    const active = idx === selectedStageIdx;
    const complete = status === "completed";
    return `<button type="button" class="step${active ? " active" : ""}${complete ? " complete" : ""}" data-stage-idx="${idx}" ${active ? 'aria-current="step"' : ""}>
      <span class="step-number">${complete ? "✓" : st.num}</span>
      <span><strong>${escape(st.title)}</strong><small>${escape(status)}</small></span>
    </button>`;
  }).join("")}</nav>`;

  const expSelector = `
    <div class="experiment-fields">
      <label class="label">当前实验<select id="exp-select">
        ${exps.map((e) => option(e.exp_id, `${e.exp_id} · ${e.skill_name} (${e.benchmark_id})`, e.exp_id === exp.exp_id)).join("")}
      </select></label>
      <label class="label">Source<input type="text" readonly value="${escape(exp.source_id)}"></label>
      <label class="label">评测环境<input type="text" readonly value="${escape(exp.eval_environment)}"></label>
      <label class="label">门禁策略<input type="text" readonly value="${escape(exp.gate_policy)}"></label>
    </div>`;

  workbench.innerHTML = `
    <section class="panel stack">
      ${renderViewTabs()}
      <div class="toolbar">
        <div>
          <p class="eyebrow">Round ${exp.current_round} · ${escape(exp.status)}</p>
          <h1>${escape(exp.skill_name)}</h1>
        </div>
        <div class="actions">
          ${button("自动执行全轮 (auto)", "run-auto", { style: "quiet", disabled: !avail.auto || Boolean(exp.active_run) })}
          ${button("新建实验", "open-exp", { style: "primary" })}
        </div>
      </div>
      ${expSelector}
      ${flowHtml}
    </section>
    ${renderStageContent(exp, round)}
    ${renderSplitPanel(exp)}`;
}

function render() {
  if (!state) return;
  renderHeader();
  renderEnvironment();
  renderWorkbench();
  syncSseSubscription();
}

function isUserEditingMainDom() {
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  if (active.closest("dialog")) return false;
  const tag = active.tagName?.toLowerCase();
  return tag === "input" || tag === "select" || tag === "textarea";
}

async function refresh(force = false) {
  if (refreshInFlight) return;
  if (!force && isUserEditingMainDom()) return;
  refreshInFlight = true;
  try {
    const next = await api("/state");
    const nextSig = JSON.stringify(next);
    if (nextSig !== signature) {
      signature = nextSig;
      state = next;
      const validKeys = new Set((next.recent_sessions ?? []).map((s) => sessionRowKey(s)));
      for (const k of selectedSessionKeys) {
        if (!validKeys.has(k)) selectedSessionKeys.delete(k);
      }
      render();
    }
  } catch (err) {
    workbench.innerHTML = `<div class="panel callout error" role="alert">${escape(err.message)}</div>`;
  } finally {
    refreshInFlight = false;
  }
}

async function runAction(fn) {
  if (actionPending) return;
  actionPending = true;
  try {
    await fn();
    signature = "";
    await refresh(true);
  } catch (err) {
    announce(err.message);
  } finally {
    actionPending = false;
  }
}

function syncOnboardPromptPreview() {
  const harnessType = field("onboard-harness")?.value || "claude_code";
  const sourceId = field("onboard-source-id")?.value?.trim() || `${harnessType.replace(/_/g, "-")}-local`;
  const preview = field("onboard-prompt-preview");
  if (preview) {
    preview.value = buildAgentOnboardingPrompt({ harnessType, sourceId });
  }
}

function openAgentOnboardDialog() {
  const activeSrc =
    state?.sources?.find((s) => s.source_id === state.selection?.selected_source_id) ??
    state?.sources?.[0];
  if (activeSrc && field("onboard-harness")) {
    field("onboard-harness").value = activeSrc.harness_type || "claude_code";
  }
  if (activeSrc && field("onboard-source-id")) {
    field("onboard-source-id").value = activeSrc.source_id;
  }
  syncOnboardPromptPreview();
  agentOnboardDialog?.showModal();
}

field("onboard-harness")?.addEventListener("change", () => {
  const h = field("onboard-harness").value;
  const srcInput = field("onboard-source-id");
  if (srcInput && (!srcInput.value || srcInput.value.endsWith("-local"))) {
    srcInput.value = `${h.replace(/_/g, "-")}-local`;
  }
  syncOnboardPromptPreview();
});
field("onboard-source-id")?.addEventListener("input", syncOnboardPromptPreview);

function openL3Dialog() {
  field("l3-url").value = state?.connection?.l3_url || "http://127.0.0.1:7373";
  field("l3-token").value = "";
  field("l3-error").hidden = true;
  field("l3-status").textContent = "";
  l3Dialog.showModal();
}

l3Form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  field("l3-error").hidden = true;
  field("l3-status").textContent = "正在验证 L3 会话…";
  field("l3-fields").disabled = true;
  try {
    await api("/connection/save", {
      body: {
        l3_url: field("l3-url").value.trim(),
        console_token: field("l3-token").value.trim(),
      },
    });
    l3Dialog.close();
    announce("L3 RSI Server 已连接");
    signature = "";
    await refresh();
  } catch (err) {
    field("l3-error").textContent = err.message;
    field("l3-error").hidden = false;
  } finally {
    field("l3-status").textContent = "";
    field("l3-fields").disabled = false;
  }
});

function openSourceDialog(existing = null) {
  field("source-title").textContent = existing
    ? `编辑 Source · ${existing.source_id}`
    : "注册 L3 Source";
  field("src-id").value = existing?.source_id || "";
  field("src-id").readOnly = Boolean(existing);
  field("src-harness").value = existing?.harness_type || "codex";
  field("src-access").value = existing?.access_level || "gray_box";
  field("src-agent-id").value = existing?.agent_id || "";
  const modes = existing?.connection_modes || ["push", "pull"];
  field("src-mode-push").checked = modes.includes("push");
  field("src-mode-pull").checked = modes.includes("pull");
  field("src-endpoint").value = existing?.endpoint_url || "http://127.0.0.1:7374";
  field("src-control-token").value = "";
  field("source-error").hidden = true;
  syncSourcePullFields();
  sourceDialog.showModal();
}

function syncSourcePullFields() {
  const pull = field("src-mode-pull").checked;
  field("src-endpoint-wrap").hidden = !pull;
  field("src-token-wrap").hidden = !pull;
}
field("src-mode-pull").addEventListener("change", syncSourcePullFields);

sourceForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const id = field("src-id").value.trim();
  const modes = [];
  if (field("src-mode-push").checked) modes.push("push");
  if (field("src-mode-pull").checked) modes.push("pull");
  if (!modes.length) {
    field("source-error").textContent = "请至少选择一种连接模式（push 或 pull）。";
    field("source-error").hidden = false;
    return;
  }
  const body = {
    harness_type: field("src-harness").value,
    access_level: field("src-access").value,
    connection_modes: modes,
    ...(field("src-agent-id").value.trim() ? { agent_id: field("src-agent-id").value.trim() } : {}),
    ...(modes.includes("pull") && field("src-endpoint").value.trim()
      ? { endpoint_url: field("src-endpoint").value.trim() }
      : {}),
    ...(modes.includes("pull") && field("src-control-token").value.trim()
      ? { control_token: field("src-control-token").value.trim() }
      : {}),
  };
  field("source-error").hidden = true;
  field("source-fields").disabled = true;
  try {
    await api(`/sources/${encodeURIComponent(id)}`, { method: "PUT", body });
    await api("/selection", { body: { selected_source_id: id } });
    sourceDialog.close();
    announce(`Source ${id} 已保存`);
    signature = "";
    await refresh();
  } catch (err) {
    field("source-error").textContent = err.message;
    field("source-error").hidden = false;
  } finally {
    field("source-fields").disabled = false;
  }
});

let stagedBenchPayload = null;
function openBenchmarkDialog() {
  stagedBenchPayload = null;
  jsonInput.value = "";
  folderInput.value = "";
  field("bench-id").value = "";
  field("bench-file-name").textContent =
    "支持包含 case.json / prompt.md / workspace 的文件夹，或官方 / PR48 JSON。";
  field("bench-submit").disabled = true;
  field("bench-error").hidden = true;
  benchDialog.showModal();
}

async function folderToPr48Payload(files) {
  const folderName = files[0].webkitRelativePath.split("/")[0];
  const entries = new Map(
    files.map((f) => [f.webkitRelativePath.split("/").slice(1).join("/"), f]),
  );
  const manifest = entries.get("benchmark.json");
  const meta = manifest ? JSON.parse(await manifest.text()) : {};
  const caseFiles = [...entries.keys()].filter((k) => /^[^/]+\/case\.json$/.test(k)).sort();
  const cases = await Promise.all(
    caseFiles.map(async (key) => {
      const dir = key.split("/")[0];
      const summary = JSON.parse(await entries.get(key).text());
      const readText = async (rel) => {
        const f = entries.get(`${dir}/${rel}`);
        if (!f) throw new Error(`缺少 ${dir}/${rel}`);
        return f.text();
      };
      const prefix = `${dir}/workspace/`;
      const workspace_files = await Promise.all(
        [...entries]
          .filter(([p]) => p.startsWith(prefix))
          .map(async ([p, f]) => {
            const bytes = new Uint8Array(await f.arrayBuffer());
            try {
              if (bytes.includes(0)) throw new Error("binary");
              return {
                rel_path: p.slice(prefix.length),
                encoding: "utf8",
                content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
              };
            } catch {
              let bin = "";
              for (let i = 0; i < bytes.length; i += 8192) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
              }
              return { rel_path: p.slice(prefix.length), encoding: "base64", content: btoa(bin) };
            }
          }),
      );
      return {
        case_id: summary.case_id,
        title: summary.title,
        stratum: summary.stratum,
        timeout_s: summary.timeout_s ?? summary.timeout_sec,
        prompt: await readText("prompt.md"),
        workspace_files,
        rubric: JSON.parse(await readText("eval/rubric.json")),
      };
    }),
  );
  return { format: "pr48_legacy", id: meta.id || folderName, skill_id: meta.skill_id, cases };
}

jsonInput.addEventListener("change", async () => {
  const file = jsonInput.files[0];
  if (!file) return;
  folderInput.value = "";
  try {
    const parsed = JSON.parse(await file.text());
    stagedBenchPayload = parsed.format ? parsed : { format: "pr48_legacy", ...parsed };
    field("bench-file-name").textContent = file.name;
    field("bench-submit").disabled = false;
    field("bench-error").hidden = true;
  } catch (err) {
    field("bench-error").textContent = err.message;
    field("bench-error").hidden = false;
  }
});

folderInput.addEventListener("change", async () => {
  if (!folderInput.files.length) return;
  jsonInput.value = "";
  try {
    stagedBenchPayload = await folderToPr48Payload([...folderInput.files]);
    field("bench-file-name").textContent = folderInput.files[0].webkitRelativePath.split("/")[0];
    field("bench-submit").disabled = false;
    field("bench-error").hidden = true;
  } catch (err) {
    field("bench-error").textContent = err.message;
    field("bench-error").hidden = false;
  }
});

benchForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!stagedBenchPayload) return;
  const customId = field("bench-id").value.trim();
  const payload = {
    ...stagedBenchPayload,
    ...(customId
      ? stagedBenchPayload.format === "official"
        ? { benchmark_id: customId }
        : { id: customId }
      : {}),
  };
  field("bench-fields").disabled = true;
  field("bench-status").textContent = "正在导入…";
  field("bench-error").hidden = true;
  try {
    const res = await api("/benchmarks/import", { body: payload });
    const importedId = res?.benchmark?.benchmark_id;
    if (importedId) {
      await api("/selection", { body: { selected_benchmark_id: importedId } });
    }
    benchDialog.close();
    announce(`已导入 Benchmark ${importedId || ""}`);
    signature = "";
    await refresh();
  } catch (err) {
    field("bench-error").textContent = err.message;
    field("bench-error").hidden = false;
  } finally {
    field("bench-status").textContent = "";
    field("bench-fields").disabled = false;
  }
});

function openExpDialog(presetSkill) {
  const sources = state?.sources ?? [];
  const benchmarks = state?.benchmarks ?? [];
  field("exp-source").innerHTML = sources
    .map((s) =>
      option(
        s.source_id,
        `${s.source_id} (${s.access_level})`,
        s.source_id === state.selection?.selected_source_id,
      ),
    )
    .join("");
  field("exp-benchmark").innerHTML = benchmarks
    .map((b) =>
      option(
        b.benchmark_id,
        `${b.benchmark_id} (${b.case_ids.length} 题)`,
        b.benchmark_id === state.selection?.selected_benchmark_id,
      ),
    )
    .join("");
  syncExpSkillFields(typeof presetSkill === "string" ? presetSkill : "");
  field("exp-error").hidden = true;
  expDialog.showModal();
}

async function openExtractBenchDialog() {
  const picked = (state.recent_sessions ?? []).filter((s) =>
    selectedSessionKeys.has(sessionRowKey(s)),
  );
  if (!picked.length) {
    announce("请先勾选至少一个会话");
    return;
  }
  const pickedSkills = new Set();
  for (const sess of picked) {
    for (const sk of sess.active_skills ?? []) {
      const n = skillNameOf(sk);
      if (n) pickedSkills.add(n);
    }
  }
  extractedPresetSkill = [...pickedSkills][0] || "";
  field("extract-bench-error").hidden = true;
  field("extract-bench-status").textContent = "正在读取会话记录…";
  field("extract-bench-fields").disabled = true;
  extractBenchDialog.showModal();
  try {
    const details = await Promise.all(
      picked.map(async (sess) => {
        const res = await api(
          `/sessions/${encodeURIComponent(sess.source_id)}/${encodeURIComponent(sess.session_id)}`,
        );
        return { sess, detail: res };
      }),
    );
    extractedTurnsByIdx = details.map((item) => ({
      detail: item.detail,
      turns: extractConversationTurns(item.detail?.records).turns,
    }));
    field("extract-bench-id").value = benchStampId();
    field("extract-bench-title-input").value =
      `从 ${details.length} 个会话提取 · ${new Date().toLocaleString()}`;
    field("extract-cases-list").innerHTML = details
      .map((item, idx) => {
        const sid = item.sess.session_id;
        const turns = extractedTurnsByIdx[idx]?.turns ?? [];
        const statement = turns[0]?.userText || firstUserStatementFromRecords(item.detail?.records);
        const rubric = starterRubricFromSession(item.detail, statement, turns[0]?.assistantText || "");
        const caseId = `case-${idx + 1}-${String(sid)
          .replace(/[^A-Za-z0-9._-]/g, "_")
          .slice(0, 40)}`;
        const turnPickerHtml =
          turns.length > 1
            ? `<label class="label">选择提问轮次 (共 ${turns.length} 轮)
                <select class="extract-turn-select" data-case-idx="${idx}">
                  ${turns.map((t, tIdx) => option(String(tIdx), `第 ${tIdx + 1} 轮：${t.userText.replace(/\s+/g, " ").slice(0, 60)}`, tIdx === 0)).join("")}
                </select>
              </label>`
            : "";
        return `<article class="extract-case stack" data-case-idx="${idx}">
          ${turnPickerHtml}
          <label class="label">用例 ${idx + 1} · Session <code>${escape(shortSessionId(sid))}</code>
            <input type="hidden" class="extract-case-id" value="${escape(caseId)}" />
            <textarea class="extract-statement" required placeholder="未找到用户消息，请手工填写题干…">${escape(statement)}</textarea>
          </label>
          <label class="label">Rubric
            <textarea class="extract-rubric" required>${escape(rubric)}</textarea>
          </label>
        </article>`;
      })
      .join("");
    field("extract-bench-status").textContent = "";
  } catch (err) {
    field("extract-bench-error").textContent = err.message;
    field("extract-bench-error").hidden = false;
    field("extract-bench-status").textContent = "";
  } finally {
    field("extract-bench-fields").disabled = false;
  }
}

async function toggleSessionDetail(sourceId, sessionId) {
  const key = `${sourceId}::${sessionId}`;
  const row = document.getElementById(detailRowDomId(key));
  if (!row) return;
  if (!row.hidden) {
    row.hidden = true;
    expandedSessionDetails.delete(key);
    return;
  }
  row.hidden = false;
  row.querySelector("td").innerHTML = `<p class="muted">加载中…</p>`;
  try {
    const detail = await api(
      `/sessions/${encodeURIComponent(sourceId)}/${encodeURIComponent(sessionId)}`,
    );
    const { turns, toolCount } = extractConversationTurns(detail.records);
    const statement = turns[0]?.userText || firstUserStatementFromRecords(detail.records);
    const recCount = Array.isArray(detail.records) ? detail.records.length : 0;
    const html = `
      <dl class="specs">
        ${spec("记录条数 / 轮数 / 工具调用", escape(`${recCount} 条 · ${turns.length} 轮对话 · ${toolCount} 次工具调用`))}
        ${statement ? spec("首条用户消息", `<pre>${escape(statement.slice(0, 800))}</pre>`) : ""}
        ${turns[0]?.assistantText ? spec("首轮助手回复", `<pre>${escape(turns[0].assistantText.slice(0, 600))}</pre>`) : ""}
      </dl>`;
    expandedSessionDetails.set(key, html);
    row.querySelector("td").innerHTML = html;
  } catch (err) {
    const errHtml = `<p class="callout error">${escape(err.message)}</p>`;
    expandedSessionDetails.set(key, errHtml);
    row.querySelector("td").innerHTML = errHtml;
  }
}

expForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  field("exp-fields").disabled = true;
  field("exp-error").hidden = true;
  try {
    const res = await api("/experiments", {
      body: {
        source_id: field("exp-source").value,
        benchmark_id: field("exp-benchmark").value,
        skill_name: resolvedExpSkillName(),
        eval_environment: field("exp-env").value,
        gate_policy: field("exp-gate").value,
        runs_per_case: Number(field("exp-runs").value || 2),
      },
    });
    const expId = res?.experiment?.exp_id;
    if (expId) {
      await api("/selection", { body: { selected_exp_id: expId } });
    }
    expDialog.close();
    announce(`已创建实验 ${expId || ""}`);
    signature = "";
    await refresh();
  } catch (err) {
    field("exp-error").textContent = err.message;
    field("exp-error").hidden = false;
  } finally {
    field("exp-fields").disabled = false;
  }
});

overrideForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const exp = state?.active_experiment;
  const round = activeRound(exp);
  if (!exp || !round?.candidate_hash) return;
  field("override-fields").disabled = true;
  field("override-error").hidden = true;
  try {
    await api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/deploy`, {
      body: {
        candidate_hash: round.candidate_hash,
        rollout_stage: "full",
        request_id: `wb-${Date.now()}`,
        override: {
          reason: field("override-reason").value.trim(),
          acknowledged_regressions: (round.regressions || []).map((r) => r.case_id),
        },
      },
    });
    overrideDialog.close();
    announce("已强制覆盖写回候选 Skill");
    signature = "";
    await refresh();
  } catch (err) {
    field("override-error").textContent = err.message;
    field("override-error").hidden = false;
  } finally {
    field("override-fields").disabled = false;
  }
});

async function openCaseDrawer(caseId) {
  const exp = state?.active_experiment;
  const benchId = exp?.benchmark_id || state?.selection?.selected_benchmark_id;
  if (!benchId) return;
  field("drawer-title").textContent = "加载中…";
  field("drawer-content").innerHTML = "";
  drawer.showModal();
  try {
    const query = exp ? `?exp_id=${encodeURIComponent(exp.exp_id)}` : "";
    const detail = await api(
      `/benchmarks/${encodeURIComponent(benchId)}/cases/${encodeURIComponent(caseId)}${query}`,
    );
    const c = detail.case || {};
    const diff = detail.workspace_diff;
    field("drawer-title").textContent = c.title || caseId;
    field("drawer-content").innerHTML = `
      <div class="status-line">
        <code>${escape(c.case_id || caseId)}</code>
        ${c.stratum ? badge(c.stratum) : ""}
      </div>
      <details class="file-card" open><summary>题干 · prompt.md</summary><pre>${escape(c.prompt || "")}</pre></details>
      <section class="stack"><h3>初始工作区 (${(detail.workspace || []).length})</h3>
        ${(detail.workspace || []).map((f) => `<details class="file-card"><summary><code>${escape(f.rel_path)}</code></summary><pre>${escape(f.content)}</pre></details>`).join("") || '<p class="muted">空工作区</p>'}
      </section>
      ${
        diff
          ? `<section class="stack">
        <h3>运行后工作区 Diff (Round ${diff.round} · ${escape(diff.split)} · ${escape(diff.side)} #${diff.run_index})</h3>
        <dl class="specs">
          ${spec("Session ID", code(diff.session_id))}
          ${spec("Changed Paths", code((diff.changed_paths || []).join(", ") || "无"))}
          ${spec("Removed Paths", code((diff.removed_paths || []).join(", ") || "无"))}
        </dl>
        ${(diff.output_files || []).map((f) => `<details class="file-card"><summary><code>${escape(f.rel_path)}</code></summary><pre>${escape(f.content)}</pre></details>`).join("")}
      </section>`
          : '<p class="muted">暂无该用例的运行 Diff 记录。</p>'
      }`;
  } catch (err) {
    field("drawer-title").textContent = caseId;
    field("drawer-content").innerHTML = `<p class="callout error">${escape(err.message)}</p>`;
  }
}

field("exp-skill-select")?.addEventListener("change", () => {
  const custom = field("exp-skill-custom");
  const customWrap = field("exp-skill-custom-wrap");
  const select = field("exp-skill-select");
  if (select.value === "__custom__") {
    if (customWrap) customWrap.hidden = false;
    custom.required = true;
    select.required = false;
  } else {
    if (customWrap) customWrap.hidden = true;
    custom.required = false;
    select.required = true;
  }
});

extractBenchForm?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const benchId = field("extract-bench-id").value.trim();
  const title = field("extract-bench-title-input").value.trim();
  const autoOpenExp = field("extract-auto-open-exp")?.checked !== false;
  const articles = [...document.querySelectorAll("#extract-cases-list .extract-case")];
  const cases = articles.map((el) => {
    const id = el.querySelector(".extract-case-id")?.value?.trim() || "case";
    const statement = el.querySelector(".extract-statement")?.value?.trim() || "";
    const rubricRaw = el.querySelector(".extract-rubric")?.value?.trim() || "";
    let rubric = rubricRaw;
    try {
      rubric = JSON.parse(rubricRaw);
    } catch {
      // keep plain-text rubric
    }
    return {
      id,
      title: id,
      statement,
      prompt: statement,
      workspace_files: [],
      rubric,
    };
  });
  field("extract-bench-fields").disabled = true;
  field("extract-bench-status").textContent = "正在导入…";
  field("extract-bench-error").hidden = true;
  try {
    const res = await api("/benchmarks/import", {
      body: {
        format: "pr48_legacy",
        id: benchId,
        benchmark: { id: benchId, title, description: "从 Agent 会话提取的题库" },
        cases,
      },
    });
    const importedId = res?.benchmark?.benchmark_id || benchId;
    await api("/selection", { body: { selected_benchmark_id: importedId } });
    extractBenchDialog.close();
    if (autoOpenExp) {
      activeView = "experiments";
      saveUiState();
    }
    announce(`已导入 Benchmark ${importedId}`);
    signature = "";
    await refresh(true);
    if (autoOpenExp && state?.sources?.length && state?.benchmarks?.length) {
      openExpDialog(extractedPresetSkill);
    }
  } catch (err) {
    field("extract-bench-error").textContent = err.message;
    field("extract-bench-error").hidden = false;
  } finally {
    field("extract-bench-status").textContent = "";
    field("extract-bench-fields").disabled = false;
  }
});

document.addEventListener("click", (ev) => {
  const viewTab = ev.target.closest("[data-view]");
  if (viewTab) {
    activeView = viewTab.dataset.view === "sessions" ? "sessions" : "experiments";
    saveUiState();
    renderWorkbench();
    return;
  }
  const stageBtn = ev.target.closest("[data-stage-idx]");
  if (stageBtn) {
    selectedStageIdx = Number(stageBtn.dataset.stageIdx);
    renderWorkbench();
    return;
  }
  const caseBtn = ev.target.closest("[data-case]");
  if (caseBtn) {
    void openCaseDrawer(caseBtn.dataset.case);
    return;
  }
  const btn = ev.target.closest("button[data-action]");
  if (!btn || btn.disabled) return;
  const act = btn.dataset.action;

  if (act === "start-local-rsi") return void runAction(() => startLocalRsiStack());
  if (act === "open-agent-onboard") return openAgentOnboardDialog();
  if (act === "copy-agent-onboard-prompt") {
    return void copyText(buildAgentOnboardingPrompt());
  }
  if (act === "copy-onboard-modal-prompt") {
    const preview = field("onboard-prompt-preview");
    return void copyText(preview?.value || buildAgentOnboardingPrompt());
  }
  if (act === "sync-sessions") {
    return void runAction(() => syncLocalSessions(false));
  }
  if (act === "open-l3") return openL3Dialog();
  if (act === "use-local-l3") {
    return void runAction(async () => {
      await api("/connection/use-local", { method: "POST", body: {} });
      announce("已连接本机 RSI Server");
    });
  }
  if (act === "remove-l3") {
    return void runAction(async () => {
      await api("/connection/remove", { method: "POST", body: {} });
      announce("已断开 L3 连接");
    });
  }
  if (act === "new-source") return openSourceDialog(null);
  if (act === "edit-source") {
    const src =
      state?.sources?.find((s) => s.source_id === state.selection?.selected_source_id) ??
      state?.sources?.[0];
    return openSourceDialog(src || null);
  }
  if (act === "delete-source") {
    const id = state?.selection?.selected_source_id;
    if (!id || !confirm(`确定删除 Source ${id}？`)) return;
    return void runAction(() => api(`/sources/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }
  if (act === "check-health") {
    const id = state?.selection?.selected_source_id;
    if (!id) return;
    return void runAction(async () => {
      const h = await api(`/sources/${encodeURIComponent(id)}/health`);
      announce(h.ok ? "Source 健康检查通过" : `Source 异常: ${h.error?.message || "unknown"}`);
    });
  }
  if (act === "open-benchmark") return openBenchmarkDialog();
  if (act === "pick-folder") return folderInput.click();
  if (act === "pick-json") return jsonInput.click();
  if (act === "open-exp") return openExpDialog();
  if (act === "copy-rsi-up-cmd") return void copyText(RSI_UP_CMD);
  if (act === "copy-smoke-prompt") return void copyText(CODEX_SMOKE_PROMPT);
  if (act === "refresh-state") return void refresh(true);
  if (act === "pick-skill") return openExpDialog(btn.dataset.skill);
  if (act === "copy-skill-prompt") return void copyText(skillTestPrompt(btn.dataset.skill || ""));
  if (act === "open-extract-bench") return void openExtractBenchDialog();
  if (act === "toggle-session-detail") {
    return void toggleSessionDetail(btn.dataset.sourceId, btn.dataset.sessionId);
  }
  if (act === "run-stage" || act === "run-auto") {
    const exp = state?.active_experiment;
    if (!exp) return;
    const stageKey =
      act === "run-auto" ? "auto" : (STAGES[selectedStageIdx]?.key ?? "diagnose_eval");
    return void runAction(async () => {
      const r = await api(
        `/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${exp.current_round}/stages/${encodeURIComponent(stageKey)}/run`,
        { method: "POST", body: {} },
      );
      announce(`已启动 ${stageKey} (${r.run_id})`);
    });
  }
  if (act === "next-round") {
    const exp = state?.active_experiment;
    if (!exp) return;
    return void runAction(() =>
      api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/next`, {
        method: "POST",
        body: {},
      }),
    );
  }
  if (act === "deploy-round") {
    const exp = state?.active_experiment;
    const round = activeRound(exp);
    if (!exp || !round?.candidate_hash) return;
    return void runAction(async () => {
      await api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/deploy`, {
        method: "POST",
        body: {
          candidate_hash: round.candidate_hash,
          rollout_stage: "full",
          request_id: `wb-${Date.now()}`,
        },
      });
      announce("候选 Skill 已写回目标 Source");
    });
  }
  if (act === "open-override") {
    const exp = state?.active_experiment;
    const round = activeRound(exp);
    field("override-summary").textContent =
      (round?.gate_reasons || []).join("；") || "当前门禁未通过，强制覆盖将写入 L3 审计日志。";
    field("override-reason").value = "";
    field("override-error").hidden = true;
    overrideDialog.showModal();
    return;
  }
  if (act === "export-proof-bundle") {
    const exp = state?.active_experiment;
    const round = activeRound(exp);
    if (!exp || !round) return;
    return void runAction(async () => {
      const bundle = await api(
        `/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/proof-bundle`,
        { method: "POST", body: {} },
      );
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${exp.exp_id}-round-${round.round}-proof-bundle.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      announce("已导出 Proof Bundle");
    });
  }
  if (act === "rollback-skill") {
    const exp = state?.active_experiment;
    const round = activeRound(exp);
    if (!exp || !round?.deployed?.backup_id || !round?.candidate_hash) return;
    if (!confirm("确定将当前 Skill 回滚到写回前版本？")) return;
    return void runAction(async () => {
      await api(`/sources/${encodeURIComponent(exp.source_id)}/skills/rollback`, {
        method: "POST",
        body: {
          backup_id: round.deployed.backup_id,
          expected_current_hashes: { [exp.skill_name]: round.candidate_hash },
        },
      });
      announce("已完成回滚");
    });
  }
  if (act === "swap-split") {
    const exp = state?.active_experiment;
    if (!exp?.split) return;
    const fromId = field("swap-from")?.value;
    const toId = field("swap-to")?.value;
    if (!fromId || !toId) return;
    const diagnostic = exp.split.diagnostic.map((id) => (id === fromId ? toId : id));
    const holdout = exp.split.holdout.map((id) => (id === toId ? fromId : id));
    return void runAction(async () => {
      await api(`/experiments/${encodeURIComponent(exp.exp_id)}/split`, {
        method: "PATCH",
        body: { diagnostic, holdout },
      });
      announce("已更新题库分组");
    });
  }
});

document.addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.id === "source-select") {
    void runAction(() => api("/selection", { body: { selected_source_id: el.value } }));
  } else if (el.id === "exp-select") {
    void runAction(() => api("/selection", { body: { selected_exp_id: el.value } }));
  } else if (el.id === "sessions-skill-filter") {
    sessionsSkillFilter = el.value;
    renderWorkbench();
  } else if (el.classList?.contains("extract-turn-select")) {
    const idx = Number(el.dataset.caseIdx);
    const turnIdx = Number(el.value);
    const entry = extractedTurnsByIdx[idx];
    const turn = entry?.turns?.[turnIdx];
    const article = el.closest(".extract-case");
    if (article && turn) {
      const stmtEl = article.querySelector(".extract-statement");
      const rubricEl = article.querySelector(".extract-rubric");
      if (stmtEl) stmtEl.value = turn.userText;
      if (rubricEl) {
        rubricEl.value = starterRubricFromSession(entry.detail, turn.userText, turn.assistantText);
      }
    }
  } else if (el.matches("[data-session-check]")) {
    const key = el.getAttribute("data-session-check");
    if (!key) return;
    if (el.checked) selectedSessionKeys.add(key);
    else selectedSessionKeys.delete(key);
    updateExtractButtonState();
  }
});

loadUiState();
void refresh();
pollTimer = setInterval(refresh, 1500);
window.addEventListener("beforeunload", () => {
  if (pollTimer) clearInterval(pollTimer);
  if (activeEventSource) activeEventSource.close();
});
