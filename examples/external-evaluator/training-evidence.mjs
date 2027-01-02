// Only the public training instruction and the Student's terminal message may contain prose.
// Tool calls and observations are mapped to a closed vocabulary, never copied into a checkpoint.
const actions = ["read_skill", "read_input", "tool", "write_output", "check_output"];
const states = ["ok", "error", "timeout", "unknown"];
const tools = ["shell", "python", "node", "sqlite", "libreoffice", "file", "patch", "image", "other"];
const formats = ["xlsx", "xls", "csv", "docx", "pptx", "pdf", "sql", "db", "sqlite", "md", "txt", "json", "png", "jpg", "py"];
const errors = [
  ["missing_file", /FileNotFoundError|no such file or directory/i],
  ["permission", /PermissionError|permission denied/i],
  ["missing_module", /ModuleNotFoundError|ImportError|command not found/i],
  ["syntax", /SyntaxError|syntax error/i],
  ["assertion", /AssertionError|assertion failed/i],
  ["invalid_data", /ValueError|TypeError|KeyError|IndexError|BadZipFile/i],
  ["timeout", /timed out|TimeoutError|time limit exceeded/i],
];
const list = v => Array.isArray(v) ? v : [];
const text = v => typeof v === "string" ? v : list(v).filter(p => p?.type === "text" &&
  typeof p.text === "string").map(p => p.text).join("\n");

function publicText(input) {
  if (typeof input !== "string") return "";
  if (input.length > 65536) return "[redacted]";
  const s = input.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\p{Cf}/gu, "").trim();
  // Withhold the whole field for multiline secrets, private annotations or possible answer keys.
  if (/[\x00-\x08\x0b-\x1f@]|bearer|authorization|password|credential|private|secret|token|api[ _-]?key|session[ _-]?id/i.test(s)
      || /(?:sk-|gh[pousr]_|github_pat_|rsi_(?:con|ctl|ing)_)[\w-]{6,}|[a-z0-9+/=_-]{64,}|base64,/i.test(s)
      || /verifier|grader|rubric|hidden|reference[ _-]?(?:answer|sql|solution)|(?:gold|correct|expected)[ _-]?answer|answer[ _-]?key|ground[ _-]?truth/i.test(s)
      || /reasoning|chain.of.thought|<\s*\/?(?:think|analysis|system|developer)|(?:system|developer)[ _-]?(?:prompt|instruction)|(?:^|\n)\s*(?:analysis|system|developer)\s*:/i.test(s)
      || /tool[ _-]?(?:call|output)|raw_arguments|(?:stdout|stderr|command|cmd)["']?\s*[:=]|Process exited with code/i.test(s)
      || /密钥|密码|令牌|隐私|内部推理|思维链|系统提示|隐藏|评分(?:规则|细则|器)|(?:参考|标准|正确)答案|\b\d{3}-\d{2}-\d{4}\b|(?:\+?\d[ -]?){10,}/.test(s)) return "[redacted]";
  return s.replace(/(?:\w{1,16}:\/\/|data:|[a-z]:[\\/]|[~/\\]|[\w.-]{1,64}[\\/])[^\s"'<>]*/gi, "[path]");
}

function cleanEvent(event) {
  if (!actions.includes(event?.action) || !states.includes(event.status)) return;
  const {action, status, tool, request_summary, result_summary} = event;
  const result = typeof result_summary === "string" && result_summary.length < 40 ? result_summary : "";
  const [exit, error, extra] = result.split(" ");
  const valid = /^(?:exit=-?\d{1,3}|unknown)$/.test(exit) && extra === undefined &&
    (error === undefined || errors.some(([name]) => name === error));
  return {action, status, tool: tools.includes(tool) ? tool : "other",
    request_summary: formats.includes(request_summary) ? request_summary : "unknown",
    result_summary: valid ? result : "unknown"};
}

export function sanitizeEvidence(value) {
  if (!value || typeof value !== "object") return;
  const task = publicText(value.task), final = publicText(value.final_answer);
  const events = list(value.events).map(cleanEvent).filter(Boolean);
  const timed_out = value.timed_out === true;
  if (!task && !final && !events.length && !timed_out) return;
  // Retain early failures and the most recent checks, in order.
  const truncated = value.truncated === true || events.length > 64 || task.length > 4096 || final.length > 2048;
  if (events.length > 64) {
    const first = events.slice(0, -32).filter(e => e.action === "read_skill" || ["error","timeout"].includes(e.status)).slice(0, 32);
    events.splice(0, events.length - 32, ...first);
  }
  return {task: task.slice(0, 4096).trimEnd(), events, final_answer: final.slice(0, 2048).trimEnd(),
    timed_out, ...(truncated && {truncated: true})};
}

function request(call) {
  const args = call.arguments;
  const raw = args?.cmd ?? args?.command ?? args?.file_path ?? args?.path ?? args?.input ?? args;
  const cmd = (Array.isArray(raw) ? raw.filter(s => typeof s === "string").join(" ") : text(raw)).trim();
  const name = typeof call.function_name === "string" ? call.function_name : "";
  const tool = /^apply_patch$/.test(name) ? "patch" : name === "view_image" ? "image" :
    /^(?:read|write|edit)_file$/.test(name) ? "file" : /^python[\d.]*\b/.test(cmd) ? "python" :
    /^node\b/.test(cmd) ? "node" : /^sqlite3\b/.test(cmd) ? "sqlite" :
    /^(?:libreoffice|soffice)\b/.test(cmd) ? "libreoffice" :
    /^(?:exec_command|shell|shell_command|bash|write_stdin)$/.test(name) ? "shell" : "other";
  const read = name === "read_file" || /^(?:cat|head|tail|less|sed)\s/.test(cmd);
  const action = read && /\bSKILL\.md\b/.test(cmd) ? "read_skill" :
    /^(?:write|edit)_file$/.test(name) || tool === "patch" || /(?:\.save\(|\.to_excel\(|--convert-to\b)/.test(cmd) ? "write_output" :
    /\b(?:assert|verify|validate|check)\b/.test(cmd) ? "check_output" :
    read || tool === "image" || /\b(?:read_excel|load_workbook|read_csv)\(/.test(cmd) ? "read_input" : "tool";
  const request_summary = cmd.toLowerCase().match(/\.[a-z0-9]+\b/g)?.map(ext => ext.slice(1)).find(ext => formats.includes(ext));
  return {tool, action, request_summary};
}

function observation(item, detail) {
  const output = text(item?.content);
  const code = item?.exit_code ?? detail?.metadata?.exit_code ??
    /^(?:Process exited with code |Exit code: )(-?\d{1,3})\s*$/im.exec(output)?.[1];
  const exit = typeof code === "number" || typeof code === "string" && /^-?\d{1,3}$/.test(code) ? Number(code) : undefined;
  const state = item?.status ?? detail?.status;
  const error = exit !== 0 && errors.find(([, re]) => re.test(output))?.[0];
  const status = state === "timeout" || error === "timeout" ? "timeout" :
    item?.is_error || item?.error || error || (exit != null && exit !== 0) || ["error","failed"].includes(state) ? "error" :
    exit === 0 || (item && ["ok","success","completed"].includes(state)) ? "ok" : "unknown";
  return {status, result_summary: (exit == null ? "unknown" : "exit=" + exit) + (error ? " " + error : "")};
}

export function trainingEvidence({task, trajectory, timed_out}) {
  const events = [];
  const steps = list(trajectory?.steps);
  for (const step of steps) {
    if (step?.source !== "agent" || step.is_copied_context) continue;
    const calls = list(step.tool_calls), observations = list(step.observation?.results);
    for (const call of calls) {
      if (!call) continue;
      const id = call.tool_call_id;
      const item = id ? observations.find(r => r?.source_call_id === id) : undefined;
      const detail = step.extra?.tool_call_details?.[id] ??
        (calls.length === 1 && {metadata: step.extra?.tool_metadata, status: step.extra?.status});
      events.push({...request(call), ...observation(item, detail)});
    }
  }
  // Never backtrack to planning text when the trial ended with a tool call or a timeout.
  const last = steps.at(-1);
  const visible = !timed_out && last?.source === "agent" && !last.is_copied_context && last.llm_call_count !== 0 &&
    (last.tool_calls == null || (Array.isArray(last.tool_calls) && !last.tool_calls.length)) &&
    [last, last.extra].every(part => !part?.hidden && (!part?.visibility || part.visibility === "public") && [part?.phase, part?.channel].every(
      label => label == null || label === "final_answer" || label === "final"));
  return sanitizeEvidence({task, events, final_answer: visible ? text(last.message) : "", timed_out});
}
