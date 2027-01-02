/**
 * Canonicalize a Codex TurnItem from either the app-server camelCase wire or the
 * modern rollout PascalCase / snake_case serde form.
 */

const TYPE_ALIASES: Record<string, string> = {
  CommandExecution: "commandExecution",
  UserMessage: "userMessage",
  AgentMessage: "agentMessage",
  Reasoning: "reasoning",
  FileChange: "fileChange",
  McpToolCall: "mcpToolCall",
  CollabAgentToolCall: "collabAgentToolCall",
  SubAgentActivity: "subAgentActivity",
  WebSearch: "webSearch",
  ImageGeneration: "imageGeneration",
  HookPrompt: "hookPrompt",
  FunctionCallOutput: "functionCallOutput",
  Plan: "plan",
  Compaction: "compaction",
};

const FIELD_ALIASES: Record<string, string> = {
  exit_code: "exitCode",
  aggregated_output: "aggregatedOutput",
  parsed_cmd: "parsedCmd",
  agent_thread_id: "agentThreadId",
  receiver_thread_ids: "receiverThreadIds",
  sender_thread_id: "senderThreadId",
  summary_text: "summary",
  child_thread_id: "childThreadId",
  parent_thread_id: "parentThreadId",
  command_actions: "commandActions",
};

function camelType(type: string): string {
  if (TYPE_ALIASES[type] !== undefined) return TYPE_ALIASES[type]!;
  if (/^[A-Z][A-Za-z0-9]*$/.test(type)) {
    return type.charAt(0).toLowerCase() + type.slice(1);
  }
  return type;
}

function textFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string" && part !== "") {
      parts.push(part);
      continue;
    }
    if (part === null || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const kind = typeof rec.type === "string" ? rec.type : "";
    if (
      (kind === "Text" || kind === "text" || kind === "input_text" || kind === "output_text" || kind === "") &&
      typeof rec.text === "string" &&
      rec.text !== ""
    ) {
      parts.push(rec.text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

export function canonicalizeTurnItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...item };
  if (typeof item.type === "string") out.type = camelType(item.type);
  for (const [from, to] of Object.entries(FIELD_ALIASES)) {
    if (out[to] === undefined && item[from] !== undefined) out[to] = item[from];
  }
  if (out.childThreadId === undefined && typeof out.agentThreadId === "string") {
    out.childThreadId = out.agentThreadId;
  }
  if (out.type === "agentMessage" && (out.text === undefined || out.text === "")) {
    const text = textFromContent(out.content);
    if (text !== undefined) out.text = text;
  }
  if (out.type === "userMessage" && Array.isArray(out.content)) {
    out.content = out.content.map((part) => {
      if (part === null || typeof part !== "object") return part;
      const rec = { ...(part as Record<string, unknown>) };
      if (rec.type === "Text") rec.type = "text";
      if (rec.type === "output_text" && rec.text !== undefined) rec.type = "text";
      return rec;
    });
  }
  if (out.type === "reasoning") {
    if (out.summary === undefined && typeof item.summary_text === "string") {
      out.summary = item.summary_text;
    }
    if (typeof out.summary === "string") out.summary = [out.summary];
  }
  return out;
}
