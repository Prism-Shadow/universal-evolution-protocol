const isBrowser = typeof document !== "undefined" && typeof location !== "undefined";
const embedded = isBrowser && /\/workbenches\/[^/]+\/ui\//.test(location.pathname);
const API_BASE = embedded ? "../api/workbench" : "./api/main/workbench";

const field = (id) => (isBrowser ? document.getElementById(id) : null);

const notice = field("notice");
const drawer = field("case-drawer");
const targetDrawer = field("target-drawer");
const canvasView = field("rsi-workbench") ? createWorkbench() : null;

const l3Dialog = field("l3-dialog");
const l3Form = field("l3-form");
const sourceDialog = field("source-dialog");
const sourceForm = field("source-form");
const benchDialog = field("benchmark-dialog");
const benchForm = field("benchmark-form");
const expDialog = field("exp-dialog");
const expForm = field("exp-form");
const overrideDialog = field("override-dialog");
const overrideForm = field("override-form");
const extractBenchDialog = field("extract-bench-dialog");
const extractBenchForm = field("extract-bench-form");
const agentOnboardDialog = field("agent-onboard-dialog");
const jsonInput = field("import-json");
const folderInput = field("import-folder");

const RSI_UP_CMD = "penguin exec rsi.up";
const CODEX_SMOKE_PROMPT = "请检查当前工作目录的主要文件并给出三行总结。";

const STARTER_BENCHMARK_PAYLOAD = {
  format: "official",
  benchmark_id: "bench-starter-v1",
  files: [
    {
      rel_path: "benchmark_config.toml",
      content:
        'id = "bench-starter-v1"\ntitle = "RSI Starter Benchmark (2 Cases)"\nstatus = "published"\nruns = 2\n',
    },
    {
      rel_path: "CASE-001-summary/statement/README.md",
      content: "请阅读工作区说明并用三句话输出清晰的项目检查结论，末尾包含 VERIFIED 字样。\n",
    },
    {
      rel_path: "CASE-001-summary/evaluation/rubric.md",
      content: "输出包含清晰的三句话结论且末尾包含 VERIFIED 字样得 100 分。\n",
    },
    {
      rel_path: "CASE-002-checklist/statement/README.md",
      content: "请给出一份包含 3 个要点的代码变更自检清单，末尾包含 VERIFIED 字样。\n",
    },
    {
      rel_path: "CASE-002-checklist/evaluation/rubric.md",
      content: "包含 3 个自检要点且末尾包含 VERIFIED 字样得 100 分。\n",
    },
  ],
};

const esc = (v) =>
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
const scoreText = (v) => Number.isFinite(v) ? Number(v.toFixed(2)) + " 分" : "—";
const badge = (text, type = "") => `<span class="badge ${type}">${esc(text)}</span>`;
const spec = (name, value) => `<div><dt>${esc(name)}</dt><dd>${value}</dd></div>`;
const code = (v) => `<code>${esc(v)}</code>`;
const option = (v, label, sel = false) =>
  `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(label)}</option>`;

const STAGES = [
  {
    key: "diagnose_eval",
    num: 1,
    title: "基准评测",
    desc: "用当前版本评测诊断题，建立基线。",
  },
  {
    key: "diagnose",
    num: 2,
    title: "缺陷诊断",
    desc: "分析丢分题目的执行轨迹，归类共性问题。",
  },
  {
    key: "propose",
    num: 3,
    title: "生成与复测",
    desc: "自动改写候选版本，并在诊断题上重跑对比。",
  },
  {
    key: "holdout_eval",
    num: 4,
    title: "盲测与门禁",
    desc: "在留出题上对照两个版本，验证通过后可审核写回。",
  },
];

let state = null;
let signature = "";
let userStageSelection = { stateKey: "", idx: 0 };
let activeEventSource = null;
let subscribedRunId = null;
let toastTimer = null;
let pollTimer = null;
let pollTickCount = 0;
let leaseActive = false;
let hydratingStack = false;
let autoBootAttempted = false;
const WB_CLIENT_ID = `wb-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
let actionPending = false;
let refreshInFlight = null;
let deferredRefresh = false;
let sessionsSkillFilter = "";
const selectedSessionKeys = new Set();
// Remember explicit choices, never retain full transcripts in the list.
const selectedTraceTurns = new Map();
let extractedTurnsByIdx = [];
let extractedPresetSkill = "";
let pendingSeedSessionIds = [];

function buildAgentOnboardingPrompt(opts = {}) {
  const harnessType = opts.harnessType || "claude_code";
  const sourceId =
    opts.sourceId ||
    state?.selection?.selected_source_id ||
    `${harnessType.replace(/_/g, "-")}-local`;
  const l3Url = state?.connection?.l3_url || "http://127.0.0.1:7373";
  return [
    `请帮我将当前 Agent 环境连接至本机 RSI 实验工作台（${l3Url}），并将我们刚刚的会话轨迹（包括卡顿步骤、耗时或工具调用记录）以及用到的本地 Skill 导入 UEP，以便进行诊断与 RSI 优化。`,
    "",
    "### 方式 A：使用内置 `$uep` Skill CLI（推荐）",
    "如果当前仓库包含 `skills/uep/scripts/uep.mjs`：",
    "```bash",
    "# 1. 将当前会话导出为轻量 JSON（含 session_id、active_skills、summary、records）并导入：",
    `node skills/uep/scripts/uep.mjs import-session ${sourceId} ./session.json`,
    "# 2. 导入公有题库目录或编写 mini-bench JSON：",
    "node skills/uep/scripts/uep.mjs import-bench mini-bench-v1 ./mini-bench.json",
    "# 3. 用本地 Skill、种子会话和 pareto 门禁创建实验。启动评测需另行授权。",
    `node skills/uep/scripts/uep.mjs create ${sourceId} <SKILL_NAME> mini-bench-v1 --skill-dir <SKILL_DIR> --seed-session <SESSION_ID> --gate pareto`,
    "```",
    "",
    "### 方式 B：零依赖直连 `/console/v1/sessions/import` 上传当前对话",
    "若在外部工作目录运行，可直接读取本机 `~/.penguin/rsi-server/workbench-handoff.json` 上传会话：",
    "```bash",
    "node -e '",
    'const fs = require("node:fs"), os = require("node:os"), path = require("node:path");',
    "(async () => {",
    '  const home = process.env.RSI_SERVER_HOME || path.join(os.homedir(), ".penguin", "rsi-server");',
    '  const handoff = JSON.parse(fs.readFileSync(path.join(home, "workbench-handoff.json"), "utf8"));',
    `  const sourceId = handoff.source_id || ${JSON.stringify(sourceId)};`,
    '  const sessionId = "sess-" + Date.now();',
    "  const res = await fetch(handoff.l3_url + \"/console/v1/sessions/import\", {",
    '    method: "POST",',
    '    headers: { authorization: "Bearer " + handoff.console_token, "content-type": "application/json" },',
    "    body: JSON.stringify({",
    "      source_id: sourceId,",
    "      session_id: sessionId,",
    '      active_skills: ["<填入用到的 Skill 名称>"],',
    "      records: [",
    '        { id: "r1", ts: new Date().toISOString(), type: "model_msg", payload: { role: "user", type: "text", text: "<填入用户任务>" } },',
    '        { id: "r2", ts: new Date().toISOString(), type: "model_msg", payload: { role: "assistant", type: "text", text: "<填入执行过程与瓶颈说明>" } }',
    "      ]",
    "    })",
    "  }).then(r => r.json());",
    '  console.log("Session imported:", JSON.stringify(res));',
    "})().catch(e => { console.error(e); process.exit(1); });'",
    "```",
  ].join("\n");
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
  return JSON.stringify([sess.source_id, sess.session_id]);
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
    const parent = document.querySelector("dialog[open]") || document.body;
    const focused = document.activeElement;
    parent.appendChild(ta);
    let copied = false;
    try {
      ta.select();
      copied = document.execCommand("copy");
    } catch {
      // Some embedded browsers deny both clipboard APIs.
    } finally {
      ta.remove();
      focused?.focus({ preventScroll: true });
    }
    if (!copied) {
      announce("无法访问剪贴板，请手动选择并复制。");
      return false;
    }
  }
  announce("已复制到剪贴板");
  return true;
}

function benchStampId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `bench-sessions-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function extractConversationTurns(records) {
  const turns = [];
  const prelude = [];
  let toolCount = 0;
  let current;
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== "object") continue;
    const body = rec.payload ?? rec.body ?? rec;
    if (!body || typeof body !== "object") continue;
    const kind = rec.type ?? body.type;
    const timestamp = rec.timestamp ?? rec.ts;
    const events = current?.events ?? prelude;
    if (body.type === "tool_call" || kind === "tool_call") {
      const name = typeof body.name === "string" && body.name ? body.name : "未记录工具名称";
      toolCount++;
      current?.tools.push(name);
      events.push({ type: "tool", name, timestamp });
      continue;
    }
    // Limit review to user-visible text and tool names, never arguments, results or reasoning.
    if (body.type && !["text", "message", "model_msg"].includes(body.type)) continue;
    if (kind && !["text", "message", "model_msg"].includes(kind)) continue;
    const text = [body.text, body.content].find((v) => typeof v === "string" && v.trim())?.trim();
    if (!text) continue;
    if (body.role === "user" || (kind === "model_msg" && body.role === undefined)) {
      current = { userText: text, assistantText: "", tools: [], events: [], timestamp };
      turns.push(current);
    } else if (body.role === "assistant") {
      events.push({ type: "assistant", text, timestamp });
      if (current) current.assistantText += (current.assistantText ? "\n" : "") + text;
    }
  }
  return { turns, toolCount, prelude };
}

function traceContext(text) {
  if (/^# AGENTS\.md instructions\b/i.test(text)) return "项目指令";
  if (/^<environment_context>[\s\S]*<\/environment_context>$/.test(text)) return "环境信息";
  return "";
}

function traceTurnIndex(session, turns) {
  const saved = selectedTraceTurns.get(sessionRowKey(session));
  if (saved && saved.revision === (session.stored_revision ?? session.updated_at) && turns[saved.index]) {
    return saved.index;
  }
  return Math.max(0, turns.findIndex((turn) => !traceContext(turn.userText)));
}

async function readTrace(session, signal) {
  const data = await api(
    `/sessions/${encodeURIComponent(session.source_id)}/${encodeURIComponent(session.session_id)}`,
    { signal },
  );
  const trace = extractConversationTurns(data.records);
  return { ...trace, index: traceTurnIndex(session, trace.turns), evidence: data.session?.target_evidence ?? [] };
}

function starterRubricFromTurn(turn) {
  const { userText: statement, assistantText: assistantReply, tools = [] } = turn ?? {};
  const toolCount = tools.length;
  let rubric = "根据用户需求准确完成任务，输出清晰、无多余破坏性改动。";
  if (toolCount > 0) rubric += `\n（观测到约 ${toolCount} 次工具调用。）`;
  if (assistantReply) {
    const snippet = assistantReply.replace(/\s+/g, " ").slice(0, 140);
    rubric += `\n参考输出要点：${snippet}${assistantReply.length > 140 ? "…" : ""}`;
  }
  if (!statement) rubric += "\n（未能提取用户消息，请根据会话 ID 手工完善题干。）";
  return rubric;
}

function collectTargetsByKind(kindFilter = "") {
  const targets = state?.active_source_targets ?? [];
  return targets.filter((t) => {
    if (!t || typeof t.target_id !== "string") return false;
    if (kindFilter && t.kind !== kindFilter) return false;
    return true;
  });
}

function targetChoice(target) {
  return target.scope && target.scope !== "default"
    ? JSON.stringify([target.scope, target.target_id]) : target.target_id;
}

function syncExpSkillFields(presetTarget) {
  const kindSelect = field("exp-target-kind");
  const select = field("exp-skill-select");
  const custom = field("exp-skill-custom");
  const customWrap = field("exp-skill-custom-wrap");
  const trimmedPreset = typeof presetTarget === "string" ? presetTarget.trim() : "";

  const preset = collectTargetsByKind().find((t) => targetChoice(t) === trimmedPreset);
  if (preset && kindSelect && ["skill", "prompt", "loop"].includes(preset.kind)) {
    kindSelect.value = preset.kind;
  } else if (trimmedPreset.startsWith("prompt:") && kindSelect) {
    kindSelect.value = "prompt";
  } else if (trimmedPreset.startsWith("loop:") && kindSelect) {
    kindSelect.value = "loop";
  } else if (trimmedPreset.startsWith("skill:") && kindSelect) {
    kindSelect.value = "skill";
  }

  const currentKind = kindSelect?.value || "skill";
  const discoveredTargets = collectTargetsByKind(currentKind);
  const optionsList = [];
  const seenValues = new Set();

  for (const t of discoveredTargets) {
    const tid = t.target_id;
    if (t.capabilities?.experiment === false || t.kind === "context_memory") continue;
    const value = targetChoice(t);
    if (!seenValues.has(value)) {
      seenValues.add(value);
      const gen = t.current_version?.generation ?? 0;
      const [skill, section] = tid.split("#");
      const group = currentKind === "skill" && skill.startsWith("skill:") ? skill : "";
      const label = group ? (section ? "章节 · " + section : "整个 Skill") : tid;
      optionsList.push({ value, group, label: `${label} · ${t.scope || "default"} (gen ${gen})` });
    }
  }

  if (currentKind === "skill") {
    for (const n of collectSkillNames(state?.recent_sessions ?? [])) {
      if (discoveredTargets.some((t) => (t.scope || "default") === "default" &&
          t.target_id === "skill:" + n && t.capabilities?.experiment === false)) continue;
      if (!seenValues.has(n) && !seenValues.has(`skill:${n}`)) {
        seenValues.add(n);
        optionsList.push({ value: n, label: `skill:${n}` });
      }
    }
  } else if (currentKind === "prompt" && optionsList.length === 0) {
    for (const fallback of [
      "prompt:system#guardrails",
      "prompt:system#output_style",
      "prompt:system#body",
    ]) {
      seenValues.add(fallback);
      optionsList.push({ value: fallback, label: `${fallback} (默认章节)` });
    }
  } else if (currentKind === "loop" && optionsList.length === 0) {
    for (const fallback of [
      "loop:retry.max_attempts",
      "loop:retry.base_delay_ms",
      "loop:turn.max_tool_calls",
    ]) {
      seenValues.add(fallback);
      optionsList.push({ value: fallback, label: `${fallback} (默认参数)` });
    }
  }

  const useCustomOnly = optionsList.length === 0;
  const groups = new Map();
  for (const item of optionsList) {
    const key = item.group || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  select.innerHTML = [...groups].map(([group, items]) => {
    const choices = items.map((item) =>
      option(item.value, group ? group.slice(6) + " / " + item.label : item.label),
    ).join("");
    return group ? `<optgroup label="${esc(group)}">${choices}</optgroup>` : choices;
  }).join("") + option("__custom__", "手动输入自定义 Target ID / Skill…");

  const presetKnown = trimmedPreset !== "" && seenValues.has(trimmedPreset);
  const presetCustom = trimmedPreset !== "" && !presetKnown;
  if (useCustomOnly || presetCustom) {
    select.value = "__custom__";
    if (customWrap) customWrap.hidden = false;
    custom.required = true;
    select.required = false;
    custom.value = trimmedPreset;
  } else {
    select.value = presetKnown ? trimmedPreset : optionsList[0].value;
    if (customWrap) customWrap.hidden = true;
    custom.required = false;
    select.required = true;
    custom.value = "";
  }
}

function resolvedExpTargetPayload() {
  const health = state?.active_source_health;
  if (field("exp-env")?.value === "target_harness" && health?.info?.capabilities?.eval?.run === false) {
    throw new Error("此来源不支持本机评测，请选择服务端隔离容器。");
  }
  const kind = field("exp-target-kind")?.value || "skill";
  const select = field("exp-skill-select");
  const raw =
    select && select.value === "__custom__"
      ? field("exp-skill-custom").value.trim()
      : (select?.value || field("exp-skill-custom").value || "").trim();
  if (select?.value !== "__custom__" && raw.startsWith("[")) {
    const target = collectTargetsByKind(kind).find((t) => targetChoice(t) === raw);
    if (!target || target.capabilities?.experiment === false || target.kind === "context_memory") {
      throw new Error("目标已变化或只读，请重新选择。");
    }
    return { scope: target.scope, target_id: target.target_id, target_kind: target.kind };
  }
  if (raw.startsWith("context_memory:") || raw.startsWith("[") ||
      collectTargetsByKind().some((t) => (t.scope || "default") === "default" &&
        t.target_id === (raw.includes(":") ? raw : kind + ":" + raw) && t.capabilities?.experiment === false)) {
    throw new Error("目标不可用于实验，请重新选择。");
  }
  if (
    raw.startsWith("skill:") ||
    raw.startsWith("prompt:") ||
    raw.startsWith("loop:") ||
    raw.includes("#") ||
    kind !== "skill"
  ) {
    const targetId =
      raw.includes(":") ? raw : `${kind}:${raw}`;
    return { target_id: targetId, target_kind: kind };
  }
  return { skill_name: raw, target_kind: "skill" };
}

function announce(msg) {
  (document.querySelector("dialog[open]") || field("rsi-workbench")).appendChild(notice);
  notice.textContent = msg;
  notice.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    notice.hidden = true;
  }, 6000);
}

async function api(route, opts = {}) {
  const res = await fetch(API_BASE + route, {
    signal: opts.signal,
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

async function sendStackHeartbeat() {
  if (!isBrowser) return;
  try {
    const res = await fetch("/api/rsi-workbench/stack/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: WB_CLIENT_ID }),
    });
    if (!res.ok) {
      await api("/stack/heartbeat", { method: "POST", body: { clientId: WB_CLIENT_ID } });
    }
  } catch {
    try {
      await api("/stack/heartbeat", { method: "POST", body: { clientId: WB_CLIENT_ID } });
    } catch {
      // Non-fatal when running standalone outside Penguin plugin host.
    }
  }
}

function releaseStackLease() {
  if (!isBrowser) return;
  const payload = JSON.stringify({ clientId: WB_CLIENT_ID });
  for (const target of [`${API_BASE}/stack/release`, "/api/rsi-workbench/stack/release"]) {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        const blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon(target, blob)) {
          continue;
        }
      }
    } catch {
      // Fall back to keepalive fetch below.
    }
    try {
      void fetch(target, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Ignore teardown network errors.
    }
  }
}

async function startLocalRsiStack(opts = {}) {
  const silent = Boolean(opts.silent);
  if (hydratingStack) return;
  hydratingStack = true;
  leaseActive = true;
  canvasView?.render();
  if (!silent) announce("正在通过插件启动本机 RSI 栈…");
  try {
    let res = await fetch("/api/rsi-workbench/stack/up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: WB_CLIENT_ID }),
    }).catch(() => null);
    let payload = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok) {
      payload = await api("/stack/up", {
        method: "POST",
        body: { clientId: WB_CLIENT_ID },
      });
    } else if (payload?.ok === false) {
      throw new Error(payload.detail || "RSI stack did not start");
    }
    if (payload?.ok === false) {
      throw new Error(payload.detail || "RSI stack did not start");
    }
    await api("/connection/use-local", { method: "POST", body: {} }).catch(() => null);
    await syncLocalSessions(true).catch(() => null);
    if (!silent) {
      announce("本机 RSI 栈已启动并同步存量会话，正在刷新工作台…");
    }
    signature = "";
    await refresh(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!silent) {
      announce(`插件 API 不可用（${msg}）。请在终端执行：${RSI_UP_CMD}`);
    }
  } finally {
    hydratingStack = false;
    canvasView?.render();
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

const STAGE_NEXT_PROMPTS = {
  diagnose_eval: {
    headline: "下一步：运行基准评测",
    detail: "用当前版本评测诊断题，建立基线。",
    ctaLabel: "运行基准评测",
  },
  diagnose: {
    headline: "下一步：运行缺陷诊断",
    detail: "分析基准评测中的失分记录，归类共性问题。",
    ctaLabel: "运行缺陷诊断",
  },
  propose: {
    headline: "下一步：生成候选版本并复测",
    detail: "根据诊断结论自动改写候选版本，并在诊断集复测对比。",
    ctaLabel: "生成并复测",
  },
  holdout_eval: {
    headline: "下一步：运行盲测与门禁",
    detail: "在留出题上盲测候选版本，检查改进和回归。",
    ctaLabel: "运行盲测与门禁",
  },
};

function usableBenchmark(bench) {
  return Array.isArray(bench.case_ids) && bench.case_ids.length >= 2;
}

function deriveReadiness(st) {
  const conn = st?.connection ?? {};
  const connected = Boolean(st?.configured && st?.session);
  const sources = st?.sources ?? [];
  const hasSource = sources.length > 0;
  const sourceHealthy = Boolean(st?.active_source_health?.ok);
  const benchmarks = (st?.benchmarks ?? []).filter(usableBenchmark);
  const hasBenchmark = benchmarks.length > 0;

  const skillSet = new Set();
  for (const entry of st?.active_source_health?.active_skills ?? []) {
    const n = skillNameOf(entry);
    if (n) skillSet.add(n);
  }
  const skillCount = skillSet.size;
  const targetCount = (st?.active_source_targets ?? []).length;
  const readyForExperiment = Boolean(connected && hasSource && hasBenchmark);

  const steps = [
    {
      num: 1,
      key: "connect",
      title: "1. 连接进化服务",
      done: connected,
      statusLabel: connected ? "已就绪" : "待连接",
      detail: connected
        ? `已连接 ${conn.l3_url || "本机服务"}`
        : "启动本机 RSI 服务或填写远程服务地址。",
      actions: connected
        ? []
        : [
            { label: "启动本机 RSI", action: "start-local-rsi", style: "primary" },
            ...(conn.handoff_available
              ? [{ label: "连接本机 RSI", action: "use-local-l3", style: "quiet" }]
              : []),
            { label: "手动配置连接", action: "open-l3", style: "quiet" },
          ],
    },
    {
      num: 2,
      key: "source",
      title: "2. 准备被测环境与资产",
      done: hasSource,
      statusLabel: hasSource ? (sourceHealthy ? "已就绪" : "已注册") : "待注册",
      detail: hasSource
        ? `发现 ${skillCount} 个 Skills，${targetCount} 个 Targets`
        : "注册要优化的本地 Agent 来源以扫描 Skills 与 Targets。",
      actions: !connected
        ? []
        : hasSource
          ? [{ label: "健康检查", action: "check-health", style: "quiet" }]
          : [{ label: "注册 Source", action: "new-source", style: "primary" }],
    },
    {
      num: 3,
      key: "benchmark",
      title: "3. 导入测试题库",
      done: hasBenchmark,
      statusLabel: hasBenchmark ? `已就绪 (${benchmarks.length} 套)` : "待导入",
      detail: hasBenchmark
        ? `已有 ${benchmarks.length} 套测试题库可用于实验评测`
        : "准备用于打分的测试集。初次体验可直接导入内置 2 题示例。",
      actions: !connected
        ? []
        : hasBenchmark
          ? [{ label: "导入新题库", action: "open-benchmark", style: "quiet" }]
          : [
              { label: "一键导入示例题库", action: "import-starter-bench", style: "primary" },
              { label: "导入本地题库", action: "open-benchmark", style: "quiet" },
            ],
    },
  ];

  return {
    connected,
    hasSource,
    sourceHealthy,
    hasBenchmark,
    skillCount,
    targetCount,
    readyForExperiment,
    steps,
  };
}

function stageFeaturesFor(exp) {
  const features = state?.session?.features ?? {};
  const name = exp?.algorithm || "default";
  const listed = (features.experiment_algorithms ?? []).find((item) => item.name === name);
  return listed?.stages ?? features.experiment_stages ?? {};
}

function deriveRoundNextAction(exp, round, stageFeatures = {}) {
  if (!exp || !round) {
    return {
      recommendedStageIdx: 0,
      status: "idle",
      tone: "info",
      headline: "等待加载实验轮次",
      detail: "",
      ctaLabel: "",
      ctaAction: "",
      ctaDisabled: true,
    };
  }
  const activeRun = exp.active_run;
  if (activeRun && (activeRun.status === "queued" || activeRun.status === "running")) {
    const idx = Math.max(0, STAGES.findIndex((s) =>
      activeRun.stage === "auto" ? round.stages?.[s.key]?.status === "running" : s.key === activeRun.stage,
    ));
    const stTitle = STAGES[idx]?.title || activeRun.stage;
    return {
      recommendedStageIdx: idx,
      status: "running",
      tone: "info",
      headline: `正在执行 ${stTitle}`,
      detail: "日志会实时刷新，请等待当前阶段完成。",
      ctaLabel: "",
      ctaAction: "",
      ctaDisabled: true,
    };
  }

  if (round.status === "no_change") {
    return {
      recommendedStageIdx: 1,
      status: "no_change",
      tone: "ok",
      headline: "本轮无需改动",
      detail: "诊断集全部通过，未生成候选，已跳过盲测。",
      ctaLabel: "开启下一轮",
      ctaAction: "next-round",
      ctaDisabled: false,
    };
  }

  for (let i = 0; i < STAGES.length; i += 1) {
    const stage = STAGES[i];
    const st = round?.stages?.[stage.key]?.status ?? "pending";
    if (st !== "completed") {
      const prompt = STAGE_NEXT_PROMPTS[stage.key];
      const driverMissing = stageFeatures[stage.key] === false;
      return {
        recommendedStageIdx: i,
        status: st === "failed" ? "failed" : "pending",
        tone: st === "failed" ? "warn" : "info",
        headline: st === "failed" ? `${stage.title}失败，可重试` : prompt.headline,
        detail: driverMissing
          ? `服务端未配置 ${stage.key} 驱动，暂不可运行此阶段。`
          : prompt.detail,
        ctaLabel: prompt.ctaLabel,
        ctaAction: "run-recommended-stage",
        ctaDisabled: driverMissing,
      };
    }
  }

  const isPushOnly =
    Array.isArray(exp.connection_modes) && !exp.connection_modes.includes("pull");
  if (round.deployed) {
    return {
      recommendedStageIdx: 3,
      status: "deployed",
      tone: "ok",
      headline: "本轮改进已写回生效",
      detail: "可开启下一轮继续迭代，或在发现问题时一键回滚。",
      ctaLabel: "开启下一轮",
      ctaAction: "next-round",
      ctaDisabled: false,
    };
  }
  if (round.gate_status === "approved" && !isPushOnly && round.candidate_hash) {
    return {
      recommendedStageIdx: 3,
      status: "ready_deploy",
      tone: "ok",
      headline: "盲测通过，可写回本地",
      detail: "候选版本已通过门禁校验，点击写回即可应用到目标环境。",
      ctaLabel: "写回候选版本",
      ctaAction: "deploy-round",
      ctaDisabled: false,
    };
  }
  if (round.gate_status === "rejected") {
    return {
      recommendedStageIdx: 3,
      status: "rejected",
      tone: "warn",
      headline: "门禁未通过，已拦截写回",
      detail: "候选版本存在退步或未达标，建议开启下一轮重新生成，或填写理由强制写回。",
      ctaLabel: "开启下一轮",
      ctaAction: "next-round",
      ctaDisabled: false,
    };
  }
  return {
    recommendedStageIdx: 3,
    status: "completed",
    tone: "ok",
    headline: "本轮盲测已完成",
    detail: "可导出证明包或开启下一轮实验。",
    ctaLabel: "开启下一轮",
    ctaAction: "next-round",
    ctaDisabled: false,
  };
}

function resolveSelectedStageIdx(exp, round, nextAction) {
  const key = `${exp?.exp_id ?? ""}:${round?.round ?? 0}:${nextAction.recommendedStageIdx}`;
  if (userStageSelection.stateKey !== key) {
    userStageSelection = { stateKey: key, idx: nextAction.recommendedStageIdx };
  }
  return userStageSelection.idx;
}

function closeSseSubscription() {
  activeEventSource?.close();
  activeEventSource = null;
  subscribedRunId = null;
}

function syncSseSubscription() {
  const run = state?.active_experiment?.active_run;
  const runId = run && (run.status === "queued" || run.status === "running") ? run.run_id : null;
  if (subscribedRunId === runId && activeEventSource) return;
  closeSseSubscription();
  if (!runId) return;
  subscribedRunId = runId;
  const es = new EventSource(`${API_BASE}/runs/${encodeURIComponent(runId)}/events`);
  activeEventSource = es;
  const handleEvent = (ev) => {
    if (es !== activeEventSource) return;
    let data = ev.data;
    try {
      data = JSON.parse(ev.data);
    } catch { return; }
    if (canvasView) {
      data = trajectory.liveEvent(run, ev, data);
      canvasView.ingest(run, data);
    }
    if (ev.type === "run.completed" || ev.type === "run.failed") {
      closeSseSubscription();
      if (!actionPending && !refreshInFlight?.selectionChanged && !isUserEditingMainDom()) void refresh(true);
    }
  };
  for (const name of [
    "run.started",
    "stage.started",
    "case.completed",
    "proof.issued",
    "stage.completed",
    "run.completed",
    "run.failed",
    "message",
  ]) {
    es.addEventListener(name, handleEvent);
  }
  es.onerror = () => {
    if (es !== activeEventSource) return;
    if (es.readyState === EventSource.CLOSED) closeSseSubscription();
    canvasView?.interrupted();
  };
}

function filteredSessions() {
  const sessions = state?.recent_sessions ?? [];
  const skillFilter = sessionsSkillFilter;
  return sessions.filter((sess) => {
    if (!skillFilter) return true;
    return (sess.active_skills ?? []).some((sk) => skillNameOf(sk) === skillFilter);
  });
}

function pickedSessions() {
  return filteredSessions().filter((s) => selectedSessionKeys.has(sessionRowKey(s)));
}

function updateExtractButtonState() {
  const btn = document.getElementById("extract-bench-btn");
  const seedExpBtn = document.getElementById("seed-exp-btn");
  const selectAllEl = document.getElementById("sessions-select-all");
  const filtered = filteredSessions();
  const selectedCount = pickedSessions().length;
  const count = field("sessions-count");
  if (count) count.textContent = `全选 (${selectedCount} / ${filtered.length})`;
  if (btn) {
    btn.disabled = selectedCount < 1;
    btn.textContent =
      selectedCount > 0 ? `从已选会话提取题库 (${selectedCount})` : "从已选会话提取题库";
  }
  if (seedExpBtn) {
    seedExpBtn.disabled = selectedCount < 1;
    seedExpBtn.textContent =
      selectedCount > 0 ? `以已选会话诊断新建实验 (${selectedCount})` : "以已选会话诊断新建实验";
  }
  if (selectAllEl) {
    selectAllEl.checked = filtered.length > 0 && selectedCount === filtered.length;
    selectAllEl.indeterminate = selectedCount > 0 && selectedCount < filtered.length;
  }
}

function render() {
  if (!state) return;
  canvasView?.render();
  syncSseSubscription();
}

function isUserEditingMainDom() {
  if (document.querySelector("dialog[open]")) return true;
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  if (active.closest("dialog, #assistant")) return false;
  const tag = active.tagName?.toLowerCase();
  return tag === "input" || tag === "select" || tag === "textarea";
}

function statePath() {
  const query = new URLSearchParams();
  const id = state?.active_experiment?.exp_id;
  if (id) query.set(canvasView?.reviewingHistory() ? "exp_id" : "current_exp_id", id);
  const source = state?.selection?.selected_source_id;
  if (source && canvasView?.reviewingTraces()) query.set("source_id", source);
  return query.size ? `/state?${query}` : "/state";
}

function stripTargetTimestamps(t) {
  if (!t || typeof t !== "object") return t;
  const { last_synced_at: _ls, checked_at: _ca, updated_at: _ua, ...rest } = t;
  return rest;
}

function stateSignature(next) {
  if (!next || typeof next !== "object") return "";
  const sanitized = {
    ...next,
    ...(Array.isArray(next.active_source_targets)
      ? { active_source_targets: next.active_source_targets.map(stripTargetTimestamps) }
      : {}),
    ...(next.target_replica && typeof next.target_replica === "object"
      ? { target_replica: stripTargetTimestamps(next.target_replica) }
      : {}),
    ...(next.active_experiment && typeof next.active_experiment === "object"
      ? {
          active_experiment: {
            ...next.active_experiment,
            ...(next.active_experiment.target_replica
              ? { target_replica: stripTargetTimestamps(next.active_experiment.target_replica) }
              : {}),
          },
        }
      : {}),
  };
  return JSON.stringify(sanitized, (k, v) =>
    k === "last_synced_at" || k === "checked_at" ? undefined : v,
  );
}

async function refresh(force = false, selectionChanged = false) {
  if (!force && (refreshInFlight || actionPending)) return;
  if (!force && isUserEditingMainDom()) {
    deferredRefresh = true;
    return;
  }
  // A terminal event or user action invalidates any earlier poll still in transit.
  refreshInFlight?.controller.abort();
  const controller = new AbortController();
  refreshInFlight = { controller, selectionChanged };
  try {
    const path = selectionChanged ? "/state" : statePath();
    const next = await api(path, { signal: controller.signal });
    if (controller.signal.aborted || (!force && actionPending) || (!selectionChanged && path !== statePath())) return;
    if (!force && isUserEditingMainDom()) {
      deferredRefresh = true;
      return;
    }
    // The bridge reports temporary L3 outages in a successful /state response.
    // Keep the review position for retry, but hide the stale controls.
    const connection = next.connection;
    if (
      !selectionChanged && !next.session && connection?.error &&
      connection.l3_url === state?.connection?.l3_url &&
      (!connection.status || connection.status >= 500) &&
      (canvasView?.reviewingHistory() || canvasView?.reviewingTraces())
    ) {
      throw new Error(connection.error);
    }
    const nextSig = stateSignature(next);
    if (nextSig !== signature) {
      signature = nextSig;
      if (state?.connection?.l3_url !== next.connection?.l3_url ||
          state?.session?.project_id !== next.session?.project_id ||
          state?.session?.agent_id !== next.session?.agent_id) {
        selectedSessionKeys.clear();
        selectedTraceTurns.clear();
        sessionsSkillFilter = "";
      }
      state = next;
      const validKeys = new Map((next.recent_sessions ?? []).map((s) => [sessionRowKey(s), s]));
      for (const [key, detail] of selectedTraceTurns) {
        const session = validKeys.get(key);
        if (!session || detail.revision !== (session.stored_revision ?? session.updated_at)) {
          selectedTraceTurns.delete(key);
        }
      }
      for (const k of selectedSessionKeys) {
        if (!validKeys.has(k)) selectedSessionKeys.delete(k);
      }
      render();
    } else if (!activeEventSource && next.active_experiment?.active_run) {
      syncSseSubscription();
    }
    const stagesDisabled = next.session?.features?.experiment_stages?.diagnose_eval === false;
    const needsAutoBoot =
      !autoBootAttempted &&
      !hydratingStack &&
      ((!next.session && !next.connection?.disconnected) || stagesDisabled);
    if (needsAutoBoot && isBrowser) {
      autoBootAttempted = true;
      void startLocalRsiStack({ silent: true });
    } else if (!leaseActive && isBrowser && typeof navigator !== "undefined" && next.session) {
      leaseActive = true;
      void sendStackHeartbeat();
    }
    deferredRefresh = false;
  } catch (err) {
    if (controller.signal.aborted) return;
    if (!force && isUserEditingMainDom()) {
      deferredRefresh = true;
      return;
    }
    signature = "";
    closeSseSubscription();
    canvasView?.unavailable();
  } finally {
    if (refreshInFlight?.controller === controller) refreshInFlight = null;
  }
}

async function runAction(fn, selectionChanged = false) {
  if (actionPending) return;
  actionPending = true;
  try {
    await fn();
    signature = "";
    await refresh(true, selectionChanged);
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

l3Form?.addEventListener("submit", async (ev) => {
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
    ? `编辑被测环境 (${existing.source_id})`
    : "注册被测环境";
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
field("src-mode-pull")?.addEventListener("change", syncSourcePullFields);

sourceForm?.addEventListener("submit", async (ev) => {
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
    await api("/selection", { body: { selected_source_id: id, selected_exp_id: null } });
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

jsonInput?.addEventListener("change", async () => {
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

folderInput?.addEventListener("change", async () => {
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

benchForm?.addEventListener("submit", async (ev) => {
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

const ALGORITHM_LABELS = {
  default: "default（UEP 聚类契约修复）",
  reflexion: "reflexion（Reflexion 文本梯度反射）",
  gepa: "gepa（GEPA 帕累托多候选演化）",
};

function fillAlgorithmSelect(selected = "default") {
  const select = field("exp-algorithm");
  if (!select) return;
  const listed = state?.session?.features?.experiment_algorithms;
  const names =
    Array.isArray(listed) && listed.length ? listed.map((item) => item.name).filter(Boolean) : ["default"];
  if (!names.includes("default")) names.unshift("default");
  const current = names.includes(selected) ? selected : "default";
  select.innerHTML = names
    .map((name) => option(name, ALGORITHM_LABELS[name] || name, name === current))
    .join("");
}

function openExpDialog(presetSkill, benchmarkId, seedIds) {
  const sources = state?.sources ?? [];
  const benchmarks = state?.benchmarks ?? [];
  const benchList = benchmarks.filter(usableBenchmark);
  if (!benchList.length || (benchmarkId && !benchList.some((b) => b.benchmark_id === benchmarkId))) {
    announce("请先选择至少包含两道题的题库。");
    return;
  }
  const picked = pickedSessions();
  pendingSeedSessionIds = Array.isArray(seedIds)
    ? seedIds.filter(Boolean)
    : picked.map((s) => s.session_id).filter(Boolean);
  let effectivePresetSkill = typeof presetSkill === "string" ? presetSkill : "";
  if (!effectivePresetSkill && picked.length) {
    for (const sess of picked) {
      for (const sk of sess.active_skills ?? []) {
        const n = skillNameOf(sk);
        if (n) {
          effectivePresetSkill = n;
          break;
        }
      }
      if (effectivePresetSkill) break;
    }
  }
  const seedWrap = field("exp-seed-sessions-wrap");
  const seedCheck = field("exp-seed-sessions-check");
  const seedSummary = field("exp-seed-sessions-summary");
  if (seedWrap && seedCheck && seedSummary) {
    if (pendingSeedSessionIds.length > 0) {
      seedWrap.hidden = false;
      seedCheck.checked = true;
      seedSummary.textContent = `${pendingSeedSessionIds.length} 条: ${pendingSeedSessionIds.map(shortSessionId).join(", ")}`;
    } else {
      seedWrap.hidden = true;
      seedCheck.checked = false;
      seedSummary.textContent = "0 条";
    }
  }
  const targetBenchId =
    benchmarkId ||
    (benchList.some((b) => b.benchmark_id === state.selection?.selected_benchmark_id)
      ? state.selection?.selected_benchmark_id
      : benchList[0]?.benchmark_id);
  field("exp-source").innerHTML = sources
    .map((s) =>
      option(
        s.source_id,
        `${s.source_id} (${s.access_level})`,
        s.source_id === state.selection?.selected_source_id,
      ),
    )
    .join("");
  field("exp-benchmark").innerHTML = benchList
    .map((b) =>
      option(
        b.benchmark_id,
        `${b.benchmark_id} (${b.case_ids.length} 题)`,
        b.benchmark_id === targetBenchId,
      ),
    )
    .join("");
  field("exp-target-kind").value = "skill";
  fillAlgorithmSelect("default");
  field("exp-source").disabled = true;
  syncExpSkillFields(effectivePresetSkill);
  field("exp-error").hidden = true;
  expDialog.showModal();
}

async function openExtractBenchDialog() {
  const picked = pickedSessions();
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
  field("extract-cases-list").replaceChildren();
  field("extract-minimum").hidden = picked.length >= 2;
  field("extract-auto-open-exp").disabled = picked.length < 2;
  field("extract-auto-open-exp").checked = picked.length >= 2;
  field("extract-bench-status").textContent = "正在读取会话记录…";
  field("extract-bench-fields").disabled = true;
  extractBenchDialog.showModal();
  try {
    const details = await Promise.all(
      picked.map(async (sess) => {
        const { turns, index } = await readTrace(sess);
        return { sess, turns, index };
      }),
    );
    extractedTurnsByIdx = details;
    field("extract-bench-id").value = benchStampId();
    field("extract-bench-title-input").value =
      `从 ${details.length} 个会话提取 (${new Date().toLocaleString()})`;
    field("extract-cases-list").innerHTML = details
      .map((item, idx) => {
        const sid = item.sess.session_id;
        const { turns, index } = item;
        const statement = turns[index]?.userText || "";
        const rubric = starterRubricFromTurn(turns[index]);
        const caseId = `case-${idx + 1}-${String(sid)
          .replace(/[^A-Za-z0-9._-]/g, "_")
          .slice(0, 40)}`;
        const turnPickerHtml =
          turns.length > 1
            ? `<label class="label">选择提问轮次 (共 ${turns.length} 轮)
                <select class="extract-turn-select" data-case-idx="${idx}">
                  ${turns.map((t, tIdx) => option(String(tIdx), `第 ${tIdx + 1} 轮：${traceContext(t.userText) || t.userText.replace(/\s+/g, " ").slice(0, 60)}`, tIdx === index)).join("")}
                </select>
              </label>`
            : "";
        return `<article class="extract-case stack" data-case-idx="${idx}">
          ${turnPickerHtml}
          <label class="label">用例 ${idx + 1} · Session <code>${esc(shortSessionId(sid))}</code>
            <input type="hidden" class="extract-case-id" value="${esc(caseId)}" />
            <textarea class="extract-statement" required placeholder="未找到用户消息，请手工填写题干…">${esc(statement)}</textarea>
          </label>
          <label class="label">Rubric
            <textarea class="extract-rubric" required>${esc(rubric)}</textarea>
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
    field("extract-bench-fields").disabled = !field("extract-bench-error").hidden;
  }
}

async function openTargetDrawer(targetId, scope) {
  const sourceId =
    state?.selection?.selected_source_id || state?.sources?.[0]?.source_id || "";
  if (!sourceId || !targetId || !targetDrawer) return;
  field("target-drawer-title").textContent = targetId;
  field("target-drawer-content").innerHTML = `<p class="muted">正在从 L2 拉取 Target 资产…</p>`;
  const request = new AbortController();
  targetDrawer.onclose = () => request.abort();
  targetDrawer.showModal();
  try {
    const pulled = await api(`/sources/${encodeURIComponent(sourceId)}/targets/pull`, {
      method: "POST",
      body: { target_id: targetId, scope: scope || undefined },
      signal: request.signal,
    });
    if (request.signal.aborted || !targetDrawer.open) return;
    const t = pulled.target || {};
    const ver = pulled.binding_version || t.current_version || {};
    const files = pulled.asset?.body?.files;
    const markdown = Array.isArray(files) && !targetId.includes("#")
      ? files.find((file) => file.rel_path === "SKILL.md" && file.encoding === "utf8")?.content
      : undefined;
    const val = t.kind === "context_memory" ? pulled.asset?.body ?? pulled.target_value : markdown ?? pulled.target_value;
    const valText =
      typeof val === "string" ? val : val === undefined || val === null ? "—" : pretty(val);
    const ops = (t.operations || []).map((o) => code(o.type)).join(", ");
    field("target-drawer-title").textContent = t.target_id || targetId;
    field("target-drawer-content").innerHTML = `
      <div class="toolbar">
        <div class="status-line">
          ${badge(t.kind || "target", "info")}
          <code>${esc(t.locator || targetId)}</code>
        </div>
        ${t.kind === "context_memory" || t.capabilities?.experiment === false
          ? badge("只读", "info")
          : `<button type="button" class="primary" data-action="pick-target-from-drawer" data-target="${esc(targetChoice(t) || targetId)}">以此 Target 创建实验</button>`}
      </div>
      <dl class="specs">
        ${spec("Scope", code(t.scope || scope || "default"))}
        ${spec("Binding ID", code(ver.binding_id || t.binding_id || "—"))}
        ${spec("Current Generation", code(`gen ${ver.generation ?? 0}`))}
        ${spec("Current Digest", code(ver.digest || "absent"))}
        ${spec("Asset Format", code(pulled.asset?.format || "—"))}
        ${spec("支持操作 (operations)", ops || "—")}
      </dl>
      <details class="file-card" open>
        <summary>${t.kind === "context_memory" ? "AGENTS.md · 原文" : markdown == null ? "当前 Target 值" : "SKILL.md · 原文"}</summary>
        <pre>${esc(valText)}</pre>
      </details>`;
  } catch (err) {
    if (request.signal.aborted) return;
    field("target-drawer-content").innerHTML = `<p class="callout error">${esc(err.message)}</p>`;
  }
}

async function rollbackExperiment(exp, round, restoreRef) {
  if (
    (exp.scope && exp.scope !== "default") ||
    round?.write_receipt?.applied_version ||
    (exp.target_kind && exp.target_kind !== "skill") ||
    (exp.operation && exp.operation !== "bind_artifact")
  ) {
    const applied = round.write_receipt?.applied_version || {
      binding_id: exp.binding_id || exp.skill_name,
      digest: round.candidate_hash,
      generation: (round.base_binding?.generation ?? 0) + 1,
    };
    await api(`/sources/${encodeURIComponent(exp.source_id)}/targets/rollback`, {
      method: "POST",
      body: {
        ...(exp.scope ? { scope: exp.scope } : {}),
        binding_id: applied.binding_id,
        restore_ref: restoreRef,
        expected_current: applied,
        reason: "workbench_rollback",
      },
    });
  } else {
    await api(`/sources/${encodeURIComponent(exp.source_id)}/skills/rollback`, {
      method: "POST",
      body: {
        backup_id: restoreRef,
        expected_current_hashes: { [exp.skill_name]: round.candidate_hash },
      },
    });
  }
}

async function createExperiment(body) {
  const result = await api("/experiments", { body });
  const expId = result?.experiment?.exp_id;
  if (!expId) throw new Error("没有收到实验 ID，请在运行记录中核对创建结果。");
  await api("/selection", { body: { selected_exp_id: expId } });
  return expId;
}

function runExperimentStage(exp, stage) {
  return api(
    `/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${exp.current_round}/stages/${encodeURIComponent(stage)}/run`,
    { method: "POST", body: {} },
  );
}

expForm?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  field("exp-fields").disabled = true;
  field("exp-error").hidden = true;
  try {
    const targetPayload = resolvedExpTargetPayload();
    const useSeedSessions =
      field("exp-seed-sessions-check")?.checked && pendingSeedSessionIds.length > 0;
    const expId = await createExperiment({
      source_id: field("exp-source").value,
      benchmark_id: field("exp-benchmark").value,
      ...targetPayload,
      eval_environment: field("exp-env").value || undefined,
      gate_policy: field("exp-gate").value,
      runs_per_case: Number(field("exp-runs").value || 2),
      algorithm: field("exp-algorithm")?.value || "default",
      ...(useSeedSessions ? { seed_session_ids: pendingSeedSessionIds } : {}),
    });
    expDialog.close();
    announce(`已创建实验 ${expId || ""}`);
    signature = "";
    await refresh(true, true);
    if (expId && state?.active_experiment?.exp_id === expId) canvasView?.created();
  } catch (err) {
    field("exp-error").textContent = err.message;
    field("exp-error").hidden = false;
  } finally {
    field("exp-fields").disabled = false;
  }
});

overrideForm?.addEventListener("submit", async (ev) => {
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

async function openCaseDrawer(caseId, round, side, split) {
  const exp = state?.active_experiment;
  const benchId = exp?.benchmark_id || state?.selection?.selected_benchmark_id;
  if (!benchId) return;
  const effectiveSplit =
    split || (exp?.split?.holdout?.includes(caseId) ? "holdout" : "diagnostic");
  field("drawer-title").textContent = "加载中…";
  field("drawer-content").innerHTML = "";
  drawer.showModal();
  try {
    const params = new URLSearchParams();
    if (exp) {
      params.set("exp_id", exp.exp_id);
      if (round) params.set("round", round);
      params.set("split", effectiveSplit);
      if (side) params.set("side", side);
    }
    const query = params.size ? "?" + params : "";
    const detail = await api(
      `/benchmarks/${encodeURIComponent(benchId)}/cases/${encodeURIComponent(caseId)}${query}`,
    );
    const c = detail.case || {};
    const diff = detail.workspace_diff;
    const roundObj =
      (round ? exp?.rounds?.find((r) => r.round === Number(round)) : null) ?? activeRound(exp);
    const diagEval =
      effectiveSplit !== "holdout"
        ? detail.diagnostic_eval || {
            round: roundObj?.round ?? Number(round || 1),
            baseline:
              roundObj?.diagnostic_case_scores?.baseline?.find((x) => x.case_id === caseId) || null,
            candidate:
              roundObj?.diagnostic_case_scores?.candidate?.find((x) => x.case_id === caseId) ||
              null,
          }
        : null;
    const holdoutComp =
      effectiveSplit === "holdout"
        ? roundObj?.case_comparisons?.find((x) => x.case_id === caseId) || null
        : null;
    const holdoutEval =
      effectiveSplit === "holdout"
        ? detail.holdout_eval || {
            round: roundObj?.round ?? Number(round || 1),
            baseline:
              roundObj?.holdout_case_scores?.baseline?.find((x) => x.case_id === caseId) || null,
            candidate:
              roundObj?.holdout_case_scores?.candidate?.find((x) => x.case_id === caseId) || null,
          }
        : null;
    const statementText = c.statement || c.prompt || "";
    const rubricText =
      typeof c.rubric === "string" ? c.rubric : c.rubric != null ? pretty(c.rubric) : "";
    const sideOrder =
      side === "baseline"
        ? [
            ["baseline", "基线版本 (Baseline)", diagEval?.baseline],
            ["candidate", "候选版本 (Candidate)", diagEval?.candidate],
          ]
        : [
            ["candidate", "候选版本 (Candidate)", diagEval?.candidate],
            ["baseline", "基线版本 (Baseline)", diagEval?.baseline],
          ];
    const evalHtml = sideOrder
      .filter(([, , data]) => data && Array.isArray(data.runs) && data.runs.length > 0)
      .map(
        ([sideKey, label, data]) => `
        <section class="stack">
          <h3>${esc(label)} · 均分 ${esc(scoreText(data.score))}${Number.isFinite(data.duration_ms) ? ` · 总耗时 ${Math.round(data.duration_ms)}ms` : ""}</h3>
          ${data.runs
            .map(
              (run, idx) => `
            <details class="file-card"${idx === 0 || sideKey === side ? " open" : ""}>
              <summary>Run #${(run.run_index ?? idx) + 1} · 得分 ${esc(scoreText(run.score))}${Number.isFinite(run.duration_ms) ? ` · ${Math.round(run.duration_ms)}ms` : ""}${run.session_id ? ` · Session <code>${esc(shortSessionId(run.session_id))}</code>` : ""}</summary>
              ${run.grader_reason ? `<p style="margin:8px 0"><b>评分理由：</b>${esc(run.grader_reason)}</p>` : ""}
              <pre>${esc(run.final_output || "（无文本回答输出）")}</pre>
            </details>`,
            )
            .join("")}
        </section>`,
      )
      .join("");
    let holdoutHtml = "";
    if (
      effectiveSplit === "holdout" &&
      (detail.holdout_eval || holdoutComp || holdoutEval?.baseline || holdoutEval?.candidate)
    ) {
      const bData = holdoutEval?.baseline || null;
      const cData = holdoutEval?.candidate || null;
      const bScore = bData?.score ?? holdoutComp?.baseline_score ?? null;
      const cScore = cData?.score ?? holdoutComp?.candidate_score ?? null;
      const delta = Number.isFinite(holdoutComp?.delta)
        ? holdoutComp.delta
        : Number.isFinite(bScore) && Number.isFinite(cScore)
          ? cScore - bScore
          : null;
      const deltaText = delta == null ? "—" : (delta > 0 ? "+" : "") + scoreText(delta);
      const holdoutSides = (
        side === "baseline"
          ? [
              ["baseline", "基线版本 (Baseline)", bData],
              ["candidate", "候选版本 (Candidate)", cData],
            ]
          : [
              ["candidate", "候选版本 (Candidate)", cData],
              ["baseline", "基线版本 (Baseline)", bData],
            ]
      ).filter(([, , data]) => data && Array.isArray(data.runs) && data.runs.length > 0);
      const hasFinalOutput = holdoutSides.some(([, , data]) =>
        data.runs.some((run) => Boolean(run.final_output)),
      );
      const holdoutRunsHtml = holdoutSides
        .map(
          ([sideKey, label, data]) => `
          <section class="stack">
            <h4>${esc(label)} · 均分 ${esc(scoreText(data.score))}${Number.isFinite(data.duration_ms) ? ` · 总耗时 ${Math.round(data.duration_ms)}ms` : ""}</h4>
            ${data.runs
              .map(
                (run, idx) => `
              <details class="file-card"${idx === 0 || sideKey === side ? " open" : ""}>
                <summary>Run #${(run.run_index ?? idx) + 1} · 得分 ${esc(scoreText(run.score))}${Number.isFinite(run.duration_ms) ? ` · ${Math.round(run.duration_ms)}ms` : ""}${run.session_id ? ` · Session <code>${esc(shortSessionId(run.session_id))}</code>` : ""}</summary>
                ${run.grader_reason ? `<p style="margin:8px 0"><b>评分理由：</b>${esc(run.grader_reason)}</p>` : ""}
                ${run.final_output ? `<pre>${esc(run.final_output)}</pre>` : '<p class="muted">（盲测原始回答按 Holdout 隔离策略隐藏）</p>'}
              </details>`,
              )
              .join("")}
          </section>`,
        )
        .join("");
      holdoutHtml = `
        <section class="stack">
          <h3>盲测得分对比 (Holdout)</h3>
          <dl class="specs">
            ${spec("Baseline Score", esc(scoreText(bScore)))}
            ${spec("Candidate Score", esc(scoreText(cScore)))}
            ${spec("Delta", `<span class="${delta > 0 ? "good" : delta < 0 || holdoutComp?.regression ? "hot" : ""}">${esc(deltaText)}${holdoutComp?.regression ? " · 退步" : ""}</span>`)}
          </dl>
          ${holdoutRunsHtml}
          ${!hasFinalOutput ? '<p class="muted">注：盲测原始回答按 Holdout 隔离策略隐藏，仅展示评分与耗时明细。</p>' : ""}
        </section>`;
    }
    field("drawer-title").textContent = c.title || caseId;
    field("drawer-content").innerHTML = `
      <div class="status-line">
        <code>${esc(c.case_id || caseId)}</code>
        ${badge(effectiveSplit === "holdout" ? "Holdout 盲测" : "Diagnostic 诊断", effectiveSplit === "holdout" ? "warn" : "info")}
        ${c.stratum ? badge(c.stratum) : ""}
      </div>
      <details class="file-card" open><summary>题干 (statement / prompt.md)</summary><pre>${esc(statementText || "（无题干内容）")}</pre></details>
      ${rubricText ? `<details class="file-card"><summary>评分标准 (rubric.md)</summary><pre>${esc(rubricText)}</pre></details>` : ""}
      ${(effectiveSplit === "holdout" ? holdoutHtml : evalHtml) || '<p class="muted">暂无该题目的评测回答与打分记录。</p>'}
      <section class="stack"><h3>初始工作区 (${(detail.workspace || []).length})</h3>
        ${(detail.workspace || []).map((f) => `<details class="file-card"><summary><code>${esc(f.rel_path)}</code></summary><pre>${esc(f.content)}</pre></details>`).join("") || '<p class="muted">空工作区</p>'}
      </section>
      ${
        diff
          ? `<section class="stack">
        <h3>运行后工作区 Diff (Round ${diff.round} / ${esc(diff.split)} / ${esc(diff.side)} #${diff.run_index})</h3>
        <dl class="specs">
          ${spec("Session ID", code(diff.session_id))}
          ${spec("Changed Paths", code((diff.changed_paths || []).join(", ") || "无"))}
          ${spec("Removed Paths", code((diff.removed_paths || []).join(", ") || "无"))}
        </dl>
        ${(diff.output_files || []).map((f) => `<details class="file-card"><summary><code>${esc(f.rel_path)}</code></summary><pre>${esc(f.content)}</pre></details>`).join("")}
      </section>`
          : '<p class="muted">暂无该用例的运行 Diff 记录。</p>'
      }`;
  } catch (err) {
    field("drawer-title").textContent = caseId;
    field("drawer-content").innerHTML = `<p class="callout error">${esc(err.message)}</p>`;
  }
}

field("exp-target-kind")?.addEventListener("change", () => {
  syncExpSkillFields("");
});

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
    } catch {}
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
    announce(`已导入 Benchmark ${importedId}`);
    signature = "";
    await refresh(true);
    if (autoOpenExp && cases.length >= 2 && state?.sources?.length && state?.benchmarks?.length) {
      openExpDialog(extractedPresetSkill, importedId);
    }
  } catch (err) {
    field("extract-bench-error").textContent = err.message;
    field("extract-bench-error").hidden = false;
  } finally {
    field("extract-bench-status").textContent = "";
    field("extract-bench-fields").disabled = false;
  }
});

if (isBrowser) {
  setupConversation();
  document.addEventListener("click", (ev) => {
    const caseBtn = ev.target.closest("[data-case]");
    if (caseBtn) {
      void openCaseDrawer(
        caseBtn.dataset.case,
        caseBtn.dataset.round,
        caseBtn.dataset.side,
        caseBtn.dataset.split,
      );
      return;
    }
    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    const act = btn.dataset.action;

    if (act === "start-local-rsi") return void runAction(() => startLocalRsiStack());
    if (act === "open-agent-onboard") return openAgentOnboardDialog();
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
        announce("已断开连接");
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
        announce(h.ok ? "环境检查通过" : `环境异常: ${h.error?.message || "unknown"}`);
      });
    }
    if (act === "open-benchmark") return openBenchmarkDialog();
    if (act === "import-starter-bench") {
      return void runAction(async () => {
        const res = await api("/benchmarks/import", { body: STARTER_BENCHMARK_PAYLOAD });
        const importedId = res?.benchmark?.benchmark_id || "bench-starter-v1";
        await api("/selection", { body: { selected_benchmark_id: importedId } });
        announce(`已导入示例题库 ${importedId}`);
      });
    }
    if (act === "pick-folder") return folderInput.click();
    if (act === "pick-json") return jsonInput.click();
    if (act === "copy-smoke-prompt") return void copyText(CODEX_SMOKE_PROMPT);
    if (act === "pick-target-from-drawer") {
      targetDrawer?.close();
      return openExpDialog(btn.dataset.target);
    }
    if (act === "inspect-target") return void openTargetDrawer(btn.dataset.target, btn.dataset.scope);
    if (act === "copy-skill-prompt") return void copyText(skillTestPrompt(btn.dataset.skill || ""));
    if (act === "open-extract-bench") return void openExtractBenchDialog();
    if (act === "open-seed-exp") {
      const picked = pickedSessions();
      if (!picked.length) {
        announce("请先勾选至少一个会话");
        return;
      }
      return void openExpDialog("", undefined, picked.map((s) => s.session_id));
    }
    if (act === "open-session") {
      const key = btn.closest("[data-session-key]").dataset.sessionKey;
      const session = state.recent_sessions.find((s) => sessionRowKey(s) === key);
      if (session) openTrace(session);
      return;
    }
    if (act === "pause-run") {
      const exp = state?.active_experiment;
      if (!exp) return;
      return void runAction(async () => {
        await api(
          `/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${exp.current_round}/pause`,
          { method: "POST", body: {} },
        );
        announce("已请求暂停当前实验运行，正在保存已完成进度…");
      });
    }
    if (act === "run-auto" || act === "run-recommended-stage") {
      const exp = state?.active_experiment;
      if (!exp) return;
      const round = activeRound(exp);
      const avail = stageFeaturesFor(exp);
      let stageKey = "auto";
      if (act === "run-recommended-stage") {
        const nextAction = deriveRoundNextAction(exp, round, avail);
        stageKey = STAGES[nextAction.recommendedStageIdx]?.key ?? "diagnose_eval";
      }
      return void runAction(async () => {
        await runExperimentStage(exp, stageKey);
        notice.hidden = true;
      });
    }
    if (act === "next-round") {
      const exp = state?.active_experiment;
      if (!exp) return;
      return void runAction(async () => {
        await api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/next`, {
          method: "POST",
          body: {},
        });
        canvasView?.nextRound();
      });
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
        announce("候选版本已写回目标环境");
      });
    }
    if (act === "open-override") {
      const exp = state?.active_experiment;
      const round = activeRound(exp);
      field("override-summary").textContent =
        (round?.gate_reasons || []).join("；") || "当前门禁未通过，强制覆盖将写入审计日志。";
      field("override-reason").value = "";
      field("override-error").hidden = true;
      overrideDialog.showModal();
      return;
    }
    if (act === "export-proof-bundle") {
      const exp = state?.active_experiment;
      const round = exp?.rounds?.find((r) => r.round === Number(btn.dataset.round));
      if (!round?.proof_sha256) return;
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
      const restoreRef = round?.write_receipt?.restore_ref || round?.deployed?.backup_id;
      if (!exp || !restoreRef || !round?.candidate_hash) return;
      if (!confirm("确定将当前 Target 或 Skill 回滚到写回前版本？")) return;
      return void runAction(async () => {
        await rollbackExperiment(exp, round, restoreRef);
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
    if (el.id === "sessions-skill-filter") {
      sessionsSkillFilter = el.value;
      canvasView?.render();
    } else if (el.id === "sessions-select-all") {
      const filtered = filteredSessions();
      for (const sess of filtered) {
        const key = sessionRowKey(sess);
        if (el.checked) selectedSessionKeys.add(key);
        else selectedSessionKeys.delete(key);
      }
      for (const box of document.querySelectorAll("[data-session-check]")) {
        box.checked = el.checked;
      }
      updateExtractButtonState();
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
          rubricEl.value = starterRubricFromTurn(turn);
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

  document.addEventListener("focusout", () => {
    if (!deferredRefresh) return;
    setTimeout(() => {
      if (deferredRefresh && !isUserEditingMainDom()) {
        deferredRefresh = false;
        void refresh();
      }
    }, 0);
  });

  void refresh();
  pollTimer = setInterval(() => {
    void refresh();
    if (leaseActive && ++pollTickCount % 4 === 0) {
      void sendStackHeartbeat();
    }
  }, 1500);
  const handleUnload = () => {
    if (pollTimer) clearInterval(pollTimer);
    closeSseSubscription();
    if (leaseActive) releaseStackLease();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && leaseActive) {
      void sendStackHeartbeat();
      void refresh();
    }
  });
  window.addEventListener("pagehide", handleUnload);
  window.addEventListener("beforeunload", handleUnload);
}

globalThis.__RSI_WB_MODEL__ = {
  STAGES,
  extractConversationTurns,
  starterRubricFromTurn,
  deriveReadiness,
  deriveRoundNextAction,
  resolveSelectedStageIdx,
};
