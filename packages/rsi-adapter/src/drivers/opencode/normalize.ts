/**
 * OpenCode `session_message` / `session_part` rows to AMSP.
 *
 * Message and part shapes are the ones in `@opencode/schema` `session-message.ts`, `tool.ts`,
 * `prompt.ts`, and `token-usage.ts`: user text, assistant text / reasoning / tool, shell,
 * skill, synthetic, system, idle, model switch, and compaction. A type that is not one of
 * those is kept as an `event_msg` whose payload is the original object, so a later reader can
 * still see it. Invalid JSON is counted and not invented back into a record.
 */
import {
  addTokenCounts,
  assistantText,
  emptyTokenCounts,
  requestBegin,
  requestEnd,
  sessionMeta,
  sessionUpdate,
  subagentEvent,
  thinkingMessage,
  tokenUsage,
  toolCall,
  toolCallOutput,
  userText,
  type AmspRecord,
  type StopReason,
  type TokenCounts,
  type ToolStatus,
} from "@prismshadow/amsp/records";
import type {
  ChildRef,
  SkillEvidenceEntry,
  VisibilityGap,
  VisibilityMap,
} from "@prismshadow/rsi-protocol";
import { combineSkillEvidence } from "../codex/skill-evidence.js";
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow } from "./reader.js";

const EPOCH = new Date(0).toISOString();
const MAX_DATE_MS = 8.64e15;

export interface NormalizedOpenCodeSession {
  records: AmspRecord[];
  childSessions: ChildRef[];
  activeSkills: string[];
  skillEvidence: SkillEvidenceEntry[];
  dropped: number;
  visibility: VisibilityMap;
  gaps: VisibilityGap[];
}

export interface NormalizeOpenCodeInput {
  session: OpenCodeSessionRow;
  messages: readonly OpenCodeMessageRow[];
  parts: readonly OpenCodePartRow[];
  childIds: readonly string[];
}

export function normalizeOpenCodeSession(input: NormalizeOpenCodeInput): NormalizedOpenCodeSession {
  const records: AmspRecord[] = [];
  const skills = new Set<string>();
  let dropped = 0;
  let sawTool = false;
  let unpaired = false;
  let sawUsage = false;
  let cumulative = emptyTokenCounts();
  const partsByMessage = groupParts(input.parts);

  const started = iso(input.session.timeCreated);
  records.push(
    stamp(
      sessionMeta({
        session_id: input.session.id,
        provider: modelOf(input.session.model).provider,
        model_id: modelOf(input.session.model).id,
        model_context_window: "unknown",
        system_prompt: "",
        agent_state: "",
        workspace: input.session.directory,
        source: "user",
      }),
      started,
    ),
  );

  for (const childId of input.childIds) {
    if (childId === input.session.id) continue;
    records.push(stamp(subagentEvent(childId), started));
  }

  for (const message of input.messages) {
    if (message.dropped) {
      dropped += 1;
      continue;
    }
    const ts = iso(message.timeCreated);
    const data = asRecord(message.data);
    const parts = partsByMessage.get(message.id) ?? [];
    for (const part of parts) {
      if (part.dropped) dropped += 1;
    }
    const usableParts = parts.filter((part) => !part.dropped);
    switch (message.type) {
      case "user":
        emitUser(records, skills, data, ts);
        break;
      case "synthetic":
      case "system":
        emitPlainText(records, data, ts, message.type);
        break;
      case "skill":
        emitSkill(records, skills, data, ts);
        break;
      case "shell":
        sawTool = true;
        if (!emitShell(records, data, ts)) unpaired = true;
        break;
      case "assistant":
        emitAssistant(records, data, usableParts, ts, {
          noteTool() {
            sawTool = true;
          },
          noteUnpaired() {
            unpaired = true;
          },
          noteUsage(step) {
            sawUsage = true;
            cumulative = addTokenCounts(cumulative, step);
            records.push(stamp(tokenUsage(cumulative, step), ts));
          },
        });
        break;
      case "model-switched":
        emitModelSwitch(records, data, ts);
        break;
      case "idle":
        emitIdle(records, data, ts);
        break;
      default:
        records.push(preserved(message.type, message.data, ts));
        break;
    }
  }

  if (!sawUsage) {
    const aggregate = countsOf(
      input.session.tokensInput,
      input.session.tokensOutput,
      input.session.tokensReasoning,
      input.session.tokensCacheRead,
      input.session.tokensCacheWrite,
    );
    if (aggregate !== null) {
      records.push(stamp(tokenUsage(aggregate, aggregate), iso(input.session.timeUpdated)));
    }
  }

  const { activeSkills, skillEvidence, hasMetadataSkill } = combineSkillEvidence(skills, records);
  const skillUsageVis: VisibilityMap["skill_usage"] = hasMetadataSkill
    ? "available"
    : skillEvidence.length > 0
      ? "partial"
      : "unknown";
  const gaps: VisibilityGap[] = [];
  if (unpaired) {
    gaps.push({
      domain: "tool_calls",
      reason: "unreported",
      detail: { note: "missing_tool_output" },
    });
  }
  if (skillUsageVis === "partial") {
    gaps.push({ domain: "skill_usage", reason: "heuristic_only" });
  }
  return {
    records,
    childSessions: input.childIds
      .filter((id) => id !== input.session.id)
      .map((session_id) => ({ session_id, relation: "subagent", readable: true })),
    activeSkills,
    skillEvidence,
    dropped,
    visibility: {
      messages: "available",
      tool_calls: unpaired ? "partial" : sawTool ? "available" : "unknown",
      skill_usage: skillUsageVis,
      subagents: "available",
      raw_log: "available",
    },
    gaps,
  };
}

interface AssistantHooks {
  noteTool(): void;
  noteUnpaired(): void;
  noteUsage(step: TokenCounts): void;
}

function emitUser(
  records: AmspRecord[],
  skills: Set<string>,
  data: Record<string, unknown> | null,
  ts: string,
): void {
  if (data === null) {
    records.push(preserved("user", null, ts));
    return;
  }
  if (typeof data.text === "string") records.push(stamp(userText(data.text), ts));
  else records.push(preserved("user", data, ts));
  collectSkillNames(skills, data.skills);
  if (Array.isArray(data.files) && data.files.length > 0) {
    records.push(preserved("file", { files: data.files }, ts));
  }
  if (Array.isArray(data.agents) && data.agents.length > 0) {
    records.push(preserved("agent", { agents: data.agents }, ts));
  }
}

function emitPlainText(
  records: AmspRecord[],
  data: Record<string, unknown> | null,
  ts: string,
  opencodeType: string,
): void {
  if (data !== null && typeof data.text === "string") {
    records.push(stamp(userText(data.text, "harness"), ts));
    return;
  }
  records.push(preserved(opencodeType, data, ts));
}

function emitSkill(
  records: AmspRecord[],
  skills: Set<string>,
  data: Record<string, unknown> | null,
  ts: string,
): void {
  if (data === null) {
    records.push(preserved("skill", null, ts));
    return;
  }
  if (typeof data.name === "string" && data.name !== "") skills.add(data.name);
  if (typeof data.text === "string") records.push(stamp(userText(data.text, "harness"), ts));
  else records.push(preserved("skill", data, ts));
}

function emitShell(records: AmspRecord[], data: Record<string, unknown> | null, ts: string): boolean {
  if (data === null || typeof data.command !== "string") {
    records.push(preserved("shell", data, ts));
    return true;
  }
  const callId = typeof data.shellID === "string" && data.shellID !== "" ? data.shellID : null;
  if (callId === null) {
    records.push(preserved("shell", data, ts));
    return true;
  }
  records.push(
    stamp(toolCall({ name: "shell", arguments: data.command, toolCallId: callId }), ts),
  );
  const status = shellStatus(data.status);
  if (status === null) return false;
  records.push(
    stamp(
      toolCallOutput({
        toolCallId: callId,
        output: shellOutput(data.output),
        status,
      }),
      ts,
    ),
  );
  return true;
}

function emitAssistant(
  records: AmspRecord[],
  data: Record<string, unknown> | null,
  parts: readonly OpenCodePartRow[],
  ts: string,
  hooks: AssistantHooks,
): void {
  const content = parts.length > 0 ? parts.map(partContent) : arrayOf(data?.content);
  const finish = typeof data?.finish === "string" ? data.finish : undefined;
  const errorMessage = errorMessageOf(data?.error);
  const closed = finish !== undefined || errorMessage !== undefined;
  if (closed) records.push(stamp(requestBegin(), ts));
  for (const item of content) emitAssistantItem(records, item, ts, hooks);
  const step = tokensOf(data?.tokens);
  if (step !== null) hooks.noteUsage(step);
  if (!closed) return;
  const status: StopReason = errorMessage !== undefined ? "fatal" : finishStatus(finish ?? "unknown");
  records.push(
    stamp(
      requestEnd(
        status,
        errorMessage !== undefined ? { errorMessage } : undefined,
      ),
      ts,
    ),
  );
}

function emitAssistantItem(
  records: AmspRecord[],
  item: unknown,
  ts: string,
  hooks: AssistantHooks,
): void {
  const part = asRecord(item);
  if (part === null || typeof part.type !== "string") {
    records.push(preserved("assistant", item, ts));
    return;
  }
  if (part.type === "text" && typeof part.text === "string") {
    records.push(stamp(assistantText(part.text), ts));
    return;
  }
  if (part.type === "reasoning" && typeof part.text === "string") {
    records.push(stamp(thinkingMessage(part.text), ts));
    return;
  }
  if (part.type === "tool") {
    hooks.noteTool();
    if (!emitTool(records, part, ts)) hooks.noteUnpaired();
    return;
  }
  records.push(preserved(part.type, part, ts));
}

function emitTool(records: AmspRecord[], part: Record<string, unknown>, ts: string): boolean {
  const callId =
    (typeof part.id === "string" && part.id !== "" ? part.id : null) ??
    (typeof part.callID === "string" && part.callID !== "" ? part.callID : null);
  const name =
    (typeof part.name === "string" && part.name !== "" ? part.name : null) ??
    (typeof part.tool === "string" && part.tool !== "" ? part.tool : null);
  const state = asRecord(part.state);
  if (callId === null || name === null || state === null || typeof state.status !== "string") {
    records.push(preserved("tool", part, ts));
    return true;
  }
  const args =
    state.status === "streaming" && typeof state.input === "string"
      ? state.input
      : JSON.stringify(state.input ?? {});
  records.push(stamp(toolCall({ name, arguments: args, toolCallId: callId }), ts));
  if (state.status === "streaming" || state.status === "running") return false;
  if (state.status !== "completed" && state.status !== "error") {
    records.push(preserved("tool", part, ts));
    return true;
  }
  const body = contentText(state.content);
  const failure =
    typeof state.error === "string" ? state.error : (errorMessageOf(state.error) ?? "");
  const output = [body, failure].filter((line) => line !== "").join("\n");
  records.push(
    stamp(
      toolCallOutput({
        toolCallId: callId,
        output,
        status: state.status === "error" ? "fatal" : "completed",
      }),
      ts,
    ),
  );
  return true;
}

function emitModelSwitch(records: AmspRecord[], data: Record<string, unknown> | null, ts: string): void {
  const model = modelOf(data?.model);
  if (model.provider === "unknown" && model.id === "unknown") {
    records.push(preserved("model-switched", data, ts));
    return;
  }
  records.push(stamp(sessionUpdate({ provider: model.provider, model_id: model.id }), ts));
}

function emitIdle(records: AmspRecord[], data: Record<string, unknown> | null, ts: string): void {
  const outcome = data?.outcome;
  const status =
    outcome === "succeeded" ? "completed" : outcome === "interrupted" ? "aborted" : outcome === "failed" ? "fatal" : null;
  if (status === null) {
    records.push(preserved("idle", data, ts));
    return;
  }
  const errorMessage = errorMessageOf(data?.error);
  records.push(
    stamp(requestEnd(status, errorMessage !== undefined ? { errorMessage } : undefined), ts),
  );
}

function partContent(part: OpenCodePartRow): unknown {
  const data = asRecord(part.data);
  if (data !== null && typeof data.type === "string") return data;
  return { ...(data ?? {}), type: part.type, ...(part.callId !== null ? { id: part.callId } : {}) };
}

function groupParts(parts: readonly OpenCodePartRow[]): Map<string, OpenCodePartRow[]> {
  const grouped = new Map<string, OpenCodePartRow[]>();
  for (const part of parts) {
    const list = grouped.get(part.messageId) ?? [];
    list.push(part);
    grouped.set(part.messageId, list);
  }
  return grouped;
}

function collectSkillNames(skills: Set<string>, value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const record = asRecord(item);
    if (record !== null && typeof record.name === "string" && record.name !== "") {
      skills.add(record.name);
    }
  }
}

function tokensOf(value: unknown): TokenCounts | null {
  const record = asRecord(value);
  if (record === null) return null;
  const cache = asRecord(record.cache);
  return countsOf(
    record.input,
    record.output,
    record.reasoning,
    cache?.read,
    cache?.write,
  );
}

function countsOf(
  input: unknown,
  output: unknown,
  reasoning: unknown,
  cacheRead: unknown,
  cacheWrite: unknown,
): TokenCounts | null {
  if (!isNum(output)) return null;
  const inN = isNum(input) ? input : 0;
  const reason = isNum(reasoning) ? reasoning : 0;
  const read = isNum(cacheRead) ? cacheRead : 0;
  const write = isNum(cacheWrite) ? cacheWrite : 0;
  return {
    cache_read: read,
    cache_write: write,
    output,
    total: inN + output + reason + read + write,
  };
}

function modelOf(value: unknown): { provider: string; id: string } {
  const record = asRecord(value);
  const provider = record !== null && typeof record.providerID === "string" ? record.providerID : "";
  const id = record !== null && typeof record.id === "string" ? record.id : "";
  return {
    provider: provider !== "" ? provider : "unknown",
    id: id !== "" ? id : "unknown",
  };
}

function finishStatus(finish: string): StopReason {
  if (finish === "stop" || finish === "tool-calls") return "completed";
  if (finish === "content-filter" || finish === "error") return "fatal";
  return "retryable";
}

function shellStatus(value: unknown): ToolStatus | null {
  if (value === "exited") return "completed";
  if (value === "timeout" || value === "killed") return "aborted";
  return null;
}

function shellOutput(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (record !== null && typeof record.output === "string") return record.output;
  return value === undefined ? "" : JSON.stringify(value);
}

function contentText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      const record = asRecord(item);
      if (record === null) return JSON.stringify(item);
      if (record.type === "text" && typeof record.text === "string") return record.text;
      if (record.type === "file" && typeof record.uri === "string") return record.uri;
      return JSON.stringify(record);
    })
    .filter((line) => line !== "")
    .join("\n");
}

function errorMessageOf(value: unknown): string | undefined {
  const record = asRecord(value);
  if (record === null || typeof record.message !== "string" || record.message === "") return undefined;
  return record.message;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function preserved(opencodeType: string, data: unknown, timestamp: string): AmspRecord {
  const body = asRecord(data) ?? { value: data };
  const payload = { ...body, type: typeof body.type === "string" ? body.type : opencodeType };
  return { type: "event_msg", timestamp, payload } as AmspRecord;
}

function stamp<T extends AmspRecord>(record: T, timestamp: string): T {
  return { ...record, timestamp };
}

export function iso(raw: number): string {
  if (!Number.isFinite(raw) || Math.abs(raw) > MAX_DATE_MS) return EPOCH;
  return new Date(raw).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
