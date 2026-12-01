import { identifier, isObject } from "./runtime.mjs";

const str = value => typeof value === "string" ? value : undefined;
const num = value => Number.isFinite(value) ? value : undefined;
const arrText = list => Array.isArray(list)
  ? list.map(item => str(item?.text) ?? str(item?.content) ?? str(item?.output)).filter(Boolean).join("\n")
  : undefined;
const structuredText = value => str(value) ?? arrText(value);
const bounded = value => str(value)?.slice(0, 24_000);
const safeRole = value => ["system", "developer", "user", "assistant", "tool"].includes(value) ? value : "assistant";
export const parseArgs = value => {
  if (isObject(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return isObject(parsed) ? parsed : {};
  } catch {
    return str(value) ? { input: bounded(value) } : {};
  }
};

export function normalizeTrace(raw, caseId, versionHash) {
  const source = raw?.harness_type ?? raw?.source_harness;
  const started_at = raw?.started_at ?? raw?.task_context?.started_at;
  if (!identifier(raw?.external_session_id) || !identifier(source) || !Number.isFinite(Date.parse(started_at)) ||
      (raw.task_context?.case_id !== undefined && raw.task_context.case_id !== caseId)) throw new Error("Invalid trace provenance");
  if (raw.records !== undefined) {
    if (!Array.isArray(raw.records) || (raw.schema_version && raw.schema_version !== "amsp/v1.0")) throw new Error("Invalid AMSP trace");
    const records = raw.records.map(({ kind, type, record_id, timestamp, payload }, index) => ({
      kind: kind ?? type, type: type ?? kind, record_id: record_id ?? `r${index + 1}`, timestamp, payload,
    }));
    const summary = raw.summary_metrics ?? raw.summary ?? {};
    const envelope = {
      schema_version: "amsp/v1.0", trace_id: `amsp_${raw.external_session_id}`, external_session_id: raw.external_session_id,
      source_harness: source, task_context: { case_id: caseId, started_at, ended_at: raw.ended_at ?? raw.task_context?.ended_at },
      summary_metrics: Object.fromEntries(["turns", "tool_calls", "tool_errors", "duration_ms", "input_tokens", "output_tokens",
        "cache_read_tokens", "total_tokens"].filter(key => Number.isFinite(summary[key])).map(key => [key, summary[key]])),
      records,
    };
    validateTrace(envelope);
    const meta = records[0].payload;
    if (meta.session_id !== raw.external_session_id || (versionHash && !meta.skills_loaded.some(skill => skill?.version_hash === versionHash))) {
      throw new Error("AMSP trace session or Skill hash mismatch");
    }
    return envelope;
  }
  const skillVersions = raw.active_skills;
  if (!Array.isArray(raw.raw_events) || !["codex", "codex-cli", "codex-cli-adapter"].includes(source) ||
      !Array.isArray(skillVersions) || (versionHash && !skillVersions.some(item => item?.version_hash === versionHash)) ||
      !Number.isFinite(Date.parse(raw.started_at))) throw new Error("环境 A 需返回 AMSP records 或可转换的 Codex 原生事件");
  const meta = raw.raw_events.find(event => event.type === "session_meta")?.payload ?? {};
  if (meta.id && meta.id !== raw.external_session_id) throw new Error("Raw trace session ID mismatch");
  const context = raw.raw_events.find(event => event.type === "turn_context")?.payload ?? {};
  const records = [];
  const push = (kind, event, fields) => records.push({
    kind, type: kind, record_id: `r${records.length + 1}`,
    timestamp: [event.timestamp, event.ts].find(time => Number.isFinite(Date.parse(time))) || raw.started_at,
    payload: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
  });
  push("session_meta", {}, {
    session_id: raw.external_session_id,
    provider: bounded(meta.model_provider) ?? "unknown",
    model_id: str(meta.model) ?? str(context.model) ?? "unknown",
    thinking_level: str(context.effort) ?? str(context.reasoning_effort) ?? str(meta.reasoning_effort),
    model_context_window: num(context.model_context_window) ?? "unknown",
    skills_loaded: skillVersions.filter(item => identifier(item?.skill_id) && /^[0-9a-f]{64}$/.test(item.version_hash))
      .map(({ skill_id, version_hash }) => ({ skill_id, version_hash })),
    system_prompt: bounded(structuredText(meta.base_instructions?.text ?? meta.instructions ?? context.instructions)) ?? "",
    agent_state: "/rsi/home",
    workspace: "/work",
    source: "workbench",
  });
  let usage = {};
  const callNames = new Map();
  const emitToolCall = (event, id, name, args) => {
    if (id) callNames.set(id, name);
    push("model_msg", event, { type: "tool_call", role: "assistant", tool_call_id: id, name,
      arguments: JSON.stringify(parseArgs(args)).slice(0, 24_000) });
  };
  for (const event of raw.raw_events) {
    if (!isObject(event)) continue;
    const item = isObject(event.payload) ? event.payload : {};
    if (event.type === "response_item") {
      if (item.type === "message") {
        const rawText = structuredText(item.content);
        // A accepts Skills up to 128 KiB. Keep a complete native Skill input,
        // including its small Codex wrapper, for exact-version evidence.
        const skillInput = ["user", "system", "developer"].includes(item.role) && rawText?.trimStart().startsWith("<skill>");
        const text = skillInput ? rawText.slice(0, 132 * 1024) : bounded(rawText);
        if (text !== undefined) push("model_msg", event, { type: "text", role: safeRole(item.role), text });
      } else if (item.type === "reasoning") {
        const summary = bounded(arrText(item.summary));
        if (summary) push("model_msg", event, { type: "thinking", role: "assistant", thinking: summary });
      } else if (["function_call", "custom_tool_call", "local_shell_call", "web_search_call"].includes(item.type)) {
        const id = str(item.call_id) ?? str(item.id) ?? `call-${records.length + 1}`;
        emitToolCall(event, id, str(item.name) ?? item.type, item.arguments ?? item.input ?? item.action);
      } else if (["function_call_output", "custom_tool_call_output"].includes(item.type)) {
        const tool_output = bounded(structuredText(item.output));
        const exit = tool_output?.match(/(?:Process exited with code|exit code|"exit_code")\s*:?\s*(-?\d+)/i);
        push("event_msg", event, { type: "tool_result", call_id: str(item.call_id),
          tool_name: callNames.get(item.call_id), tool_output, exit_code: num(item.exit_code) ?? (exit ? Number(exit[1]) : undefined) });
      }
    } else if (event.type === "event_msg" && item.type === "token_count") {
      const count = item.info?.total_token_usage;
      if (isObject(count)) usage = { input_tokens: num(count.input_tokens), output_tokens: num(count.output_tokens),
        cache_read_tokens: num(count.cached_input_tokens), total_tokens: num(count.total_tokens) };
    } else if (event.type === "event_msg" && ["task_aborted", "error", "sandbox_error", "patch_apply_end"].includes(item.type)) {
      push("event_msg", event, { type: item.type === "task_aborted" ? "abort" : item.type === "patch_apply_end" ? "file_change" : "sandbox_error",
        error_message: bounded(item.message), file_diff: bounded(item.diff ?? (item.changes ? JSON.stringify(item.changes) : undefined)),
        tool_output: bounded(item.output), exit_code: num(item.exit_code) });
    } else if (["user_prompt", "assistant_message"].includes(event.type)) {
      push("model_msg", event, { type: "text", role: event.type === "user_prompt" ? "user" : "assistant", text: bounded(event.text) });
    } else if (event.type === "tool_call") {
      const id = `call-${records.length + 1}`;
      emitToolCall(event, id, str(event.tool) || "tool", event.args);
      push("event_msg", event, { type: "tool_result", call_id: id, tool_name: str(event.tool),
        tool_output: bounded(event.output), exit_code: num(event.exit_code) ?? 0 });
    }
  }
  const envelope = {
    schema_version: "amsp/v1.0", trace_id: `amsp_${raw.external_session_id}`,
    external_session_id: raw.external_session_id, source_harness: source,
    task_context: { case_id: caseId, started_at: raw.started_at, ended_at: raw.ended_at },
    summary_metrics: { duration_ms: num(raw.summary?.duration_ms), ...usage,
      turns: records.filter(row => row.kind === "model_msg" && row.payload.role === "user").length,
      tool_calls: callNames.size,
      tool_errors: records.filter(row => row.kind === "event_msg" && ((row.payload.exit_code ?? 0) !== 0 || row.payload.error_message)).length },
    records,
  };
  validateTrace(envelope);
  return envelope;
}

const recordFields = {
  session_meta: new Set(["session_id", "provider", "model_id", "thinking_level", "model_context_window", "skills_loaded", "system_prompt", "agent_state", "workspace", "source"]),
  model_msg: new Set(["type", "role", "text", "thinking", "name", "arguments", "tool_call_id"]),
  event_msg: new Set(["type", "call_id", "tool_name", "tool_output", "file_diff", "exit_code", "error_message"]),
};
function validateTrace(trace) {
  if (trace.schema_version !== "amsp/v1.0" || trace.records[0]?.kind !== "session_meta" ||
      trace.records.filter(record => record.kind === "session_meta").length !== 1 ||
      !Array.isArray(trace.records[0].payload?.skills_loaded) ||
      !trace.records.some(record => record.kind === "model_msg" && record.payload?.role === "user")) throw new Error("Incomplete AMSP trace");
  const ids = new Set();
  for (const item of trace.records) {
    const allowed = recordFields[item.kind];
    if (!allowed || item.type !== item.kind || !identifier(item.record_id) || ids.has(item.record_id) || !Number.isFinite(Date.parse(item.timestamp)) ||
        !isObject(item.payload) || Object.keys(item.payload).some(key => !allowed.has(key))) throw new Error("Invalid AMSP record");
    ids.add(item.record_id);
  }
}
