/**
 * Claude Code JSONL transcript -> AMSP.
 *
 * Official docs say each line is a message, a tool use or result, a model request, or metadata,
 * and that the entry format is internal and changes between versions
 * (https://code.claude.com/docs/en/sessions). Field names below follow that description:
 * `user` / `assistant` messages, `tool_use` / `tool_result` blocks, and `message.usage`.
 * Any other record type is kept as a raw event so a future line is not dropped.
 */
import {
  assistantText,
  thinkingMessage,
  tokenUsage,
  toolCall,
  toolCallOutput,
  userText,
  type AmspRecord,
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
import { domainVisible, markIncompleteTranscript, visibleSkillRecords } from "../trace-visibility.js";
import { ClaudeTitleTracker } from "../title.js";

const EPOCH = new Date(0).toISOString();
const MAX_DATE_MS = 8.64e15;

export interface NormalizedClaudeTranscript {
  records: AmspRecord[];
  childSessions: ChildRef[];
  visibility: VisibilityMap;
  gaps: VisibilityGap[];
  modelId?: string;
  harnessVersion?: string;
  title?: string;
  workspace?: string;
  startedAt?: string;
  updatedAt?: string;
  activeSkills?: string[];
  skillEvidence?: SkillEvidenceEntry[];
  droppedLines: number;
  tornTail: boolean;
}

export function normalizeClaudeTranscript(
  entries: readonly unknown[],
  sessionId: string,
  integrity: { droppedLines: number; tornTail: boolean } = { droppedLines: 0, tornTail: false },
  policy?: VisibilityMap,
): NormalizedClaudeTranscript {
  const usageWinner = usageWinners(entries);
  const records: AmspRecord[] = [];
  const children = new Map<string, ChildRef>();
  const skills = new Set<string>();
  const emittedToolCalls = new Set<string>();
  const emittedToolOutputs = new Set<string>();
  const seenBlocks = new Set<string>();
  let modelId: string | undefined;
  let harnessVersion: string | undefined;
  let workspace: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let sessionTotals = emptyCounts();
  let sawUsage = false;
  const titleTracker = new ClaudeTitleTracker();

  entries.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    titleTracker.absorb(entry);
    const ts = stampOf(entry);
    if (startedAt === undefined || ts < startedAt) startedAt = ts;
    if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    if (harnessVersion === undefined && nonEmpty(entry.version) !== undefined) {
      harnessVersion = nonEmpty(entry.version);
    }
    if (workspace === undefined && nonEmpty(entry.cwd) !== undefined) {
      workspace = nonEmpty(entry.cwd);
    }
    const type = nonEmpty(entry.type);
    if (type === "assistant") {
      absorbAssistant(entry, index, ts, usageWinner, {
        records,
        skills,
        seenBlocks,
        emittedToolCalls,
        onModel: (model) => {
          modelId ??= model;
        },
        onUsage: (counts) => {
          sawUsage = true;
          sessionTotals = addCounts(sessionTotals, counts);
          records.push(stamp(tokenUsage(sessionTotals, counts), ts));
        },
      });
      return;
    }
    if (type === "user") {
      absorbUser(entry, ts, {
        records,
        seenBlocks,
        emittedToolOutputs,
        children,
      });
      return;
    }
    records.push(preserve(entry, ts, type ?? "unknown"));
  });

  if (modelId !== undefined || workspace !== undefined) {
    records.unshift(
      stamp(
        {
          type: "session_meta",
          payload: {
            session_id: sessionId,
            provider: "anthropic",
            model_id: modelId ?? "unknown",
            model_context_window: "unknown",
            source: "cli",
            ...(workspace !== undefined ? { workspace } : {}),
          },
        } as unknown as AmspRecord,
        startedAt ?? EPOCH,
      ),
    );
  }

  children.delete(sessionId);
  const { activeSkills, skillEvidence, hasMetadataSkill } = combineSkillEvidence(
    policy && !domainVisible(policy, "skill_usage") ? [] : skills,
    visibleSkillRecords(records, policy),
  );
  const title = titleTracker.resolve();
  const unpaired = [...emittedToolCalls].some((id) => !emittedToolOutputs.has(id));
  const gaps: VisibilityGap[] = [];
  const skillUsageVis: VisibilityMap["skill_usage"] = hasMetadataSkill
    ? "available"
    : skillEvidence.length > 0
      ? "partial"
      : "unknown";
  const visibility: VisibilityMap = {
    messages: "available",
    tool_calls: unpaired ? "partial" : "available",
    skill_usage: skillUsageVis,
    subagents: children.size > 0 ? "available" : "unknown",
    raw_log: "available",
  };
  if (unpaired) gaps.push({ domain: "tool_calls", reason: "unreported" });
  if (skillUsageVis === "partial") {
    gaps.push({ domain: "skill_usage", reason: "heuristic_only" });
  } else if (skillUsageVis === "unknown") {
    gaps.push({ domain: "skill_usage", reason: "unreported" });
  }
  if (!sawUsage) {
    // Usage is part of messages via token_usage. Missing counts are a gap, not a zero.
    visibility.messages = "partial";
    gaps.push({ domain: "messages", reason: "unreported" });
  }
  if (children.size === 0) {
    gaps.push({ domain: "subagents", reason: "unreported" });
  }
  markIncompleteTranscript(visibility, gaps, integrity, policy);

  return {
    records,
    childSessions: [...children.values()],
    visibility,
    gaps,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(activeSkills.length > 0 ? { activeSkills } : {}),
    ...(skillEvidence.length > 0 ? { skillEvidence } : {}),
    droppedLines: integrity.droppedLines,
    tornTail: integrity.tornTail,
  };
}

export function applyClaudeSubagentScan(
  normalized: NormalizedClaudeTranscript,
  scan: { files: readonly { sessionId: string }[]; scanned: boolean; truncated: boolean },
  policy?: VisibilityMap,
): NormalizedClaudeTranscript {
  const gaps = normalized.gaps.filter((gap) => gap.domain !== "subagents");
  const visibility = { ...normalized.visibility };
  if (!scan.scanned) {
    visibility.subagents = normalized.childSessions.length > 0 ? "partial" : "unknown";
    gaps.push({ domain: "subagents", reason: "unreported" });
    return { ...normalized, visibility, gaps };
  }
  const readable = new Set(scan.files.map((file) => file.sessionId));
  const children = new Map<string, ChildRef>();
  for (const child of normalized.childSessions) {
    const ok = readable.has(child.session_id);
    children.set(child.session_id, {
      session_id: child.session_id,
      relation: "subagent",
      readable: ok,
      ...(ok ? {} : { reason: "unreported" }),
    });
  }
  for (const file of scan.files) {
    if (children.has(file.sessionId)) continue;
    children.set(file.sessionId, { session_id: file.sessionId, relation: "subagent", readable: true });
  }
  const childSessions = [...children.values()];
  const unread = childSessions.some((child) => !child.readable);
  if (scan.truncated || unread) {
    visibility.subagents = "partial";
    gaps.push({ domain: "subagents", reason: "unreported" });
  } else {
    visibility.subagents = "available";
  }
  // A complete directory scan cannot rule out references in missing lines.
  markIncompleteTranscript(visibility, gaps, normalized, policy);
  return { ...normalized, childSessions, visibility, gaps };
}

function absorbAssistant(
  entry: Record<string, unknown>,
  index: number,
  ts: string,
  usageWinner: Map<string, number>,
  sink: {
    records: AmspRecord[];
    skills: Set<string>;
    seenBlocks: Set<string>;
    emittedToolCalls: Set<string>;
    onModel: (model: string) => void;
    onUsage: (counts: TokenCounts) => void;
  },
): void {
  const message = isRecord(entry.message) ? entry.message : undefined;
  const group = nonEmpty(message?.id) ?? nonEmpty(entry.requestId) ?? `line:${index}`;
  const model = nonEmpty(message?.model);
  if (model !== undefined) sink.onModel(model);
  const skill = nonEmpty(entry.attributionSkill);
  if (skill !== undefined) sink.skills.add(skill);
  const content = message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) {
        sink.records.push(preserve(block, ts, "assistant_block"));
        continue;
      }
      const blockType = nonEmpty(block.type) ?? "unknown";
      if (blockType === "text" && typeof block.text === "string") {
        if (sink.seenBlocks.has(`${group}\0text\0${block.text}`)) continue;
        sink.seenBlocks.add(`${group}\0text\0${block.text}`);
        sink.records.push(stamp(assistantText(block.text), ts));
        continue;
      }
      if (blockType === "thinking" && typeof block.thinking === "string") {
        if (sink.seenBlocks.has(`${group}\0thinking\0${block.thinking}`)) continue;
        sink.seenBlocks.add(`${group}\0thinking\0${block.thinking}`);
        sink.records.push(stamp(thinkingMessage(block.thinking), ts));
        continue;
      }
      if (blockType === "tool_use") {
        const callId = nonEmpty(block.id);
        const name = nonEmpty(block.name);
        if (callId === undefined || name === undefined) {
          sink.records.push(preserve(block, ts, "tool_use"));
          continue;
        }
        if (sink.seenBlocks.has(`${group}\0tool\0${callId}`)) continue;
        sink.seenBlocks.add(`${group}\0tool\0${callId}`);
        sink.emittedToolCalls.add(callId);
        sink.records.push(
          stamp(
            toolCall({
              name,
              arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
              toolCallId: callId,
            }),
            ts,
          ),
        );
        continue;
      }
      sink.records.push(preserve(block, ts, blockType));
    }
  } else if (content !== undefined) {
    sink.records.push(preserve(entry, ts, "assistant"));
  }
  if (usageWinner.get(group) === index && message !== undefined && isRecord(message.usage)) {
    const counts = countsOf(message.usage);
    if (counts !== null) sink.onUsage(counts);
  }
}

function absorbUser(
  entry: Record<string, unknown>,
  ts: string,
  sink: {
    records: AmspRecord[];
    seenBlocks: Set<string>;
    emittedToolOutputs: Set<string>;
    children: Map<string, ChildRef>;
  },
): void {
  const message = isRecord(entry.message) ? entry.message : undefined;
  const content = message?.content;
  const sender = entry.isMeta === true || entry.promptSource === "system" ? "harness" : undefined;
  if (typeof content === "string") {
    sink.records.push(stamp(sender === undefined ? userText(content) : userText(content, sender), ts));
    noteAgentChild(entry, sink.children);
    return;
  }
  if (!Array.isArray(content)) {
    sink.records.push(preserve(entry, ts, "user"));
    noteAgentChild(entry, sink.children);
    return;
  }
  for (const block of content) {
    if (!isRecord(block)) {
      sink.records.push(preserve(block, ts, "user_block"));
      continue;
    }
    const blockType = nonEmpty(block.type) ?? "unknown";
    if (blockType === "text" && typeof block.text === "string") {
      sink.records.push(stamp(sender === undefined ? userText(block.text) : userText(block.text, sender), ts));
      continue;
    }
    if (blockType === "tool_result") {
      const callId = nonEmpty(block.tool_use_id);
      if (callId === undefined) {
        sink.records.push(preserve(block, ts, "tool_result"));
        continue;
      }
      if (sink.seenBlocks.has(`tool_result\0${callId}`)) continue;
      sink.seenBlocks.add(`tool_result\0${callId}`);
      sink.emittedToolOutputs.add(callId);
      const status: ToolStatus = block.is_error === true ? "fatal" : "completed";
      sink.records.push(
        stamp(
          toolCallOutput({
            toolCallId: callId,
            output: textOf(block.content),
            status,
          }),
          ts,
        ),
      );
      continue;
    }
    sink.records.push(preserve(block, ts, blockType));
  }
  noteAgentChild(entry, sink.children);
}

function childSessionId(agentId: string): string {
  return agentId.startsWith("agent-") ? agentId : `agent-${agentId}`;
}

function noteAgentChild(entry: Record<string, unknown>, children: Map<string, ChildRef>): void {
  // The top-level agentId identifies the actor writing a sidechain. Only an
  // Agent tool result refers to a child, supplemented by on-disk discovery.
  const result = entry.toolUseResult;
  const agentId = isRecord(result) ? nonEmpty(result.agentId) : undefined;
  if (!agentId || !/^[A-Za-z0-9._-]{1,200}$/.test(agentId)) return;
  const sessionId = childSessionId(agentId);
  if (children.has(sessionId)) return;
  children.set(sessionId, { session_id: sessionId, relation: "subagent", readable: false, reason: "unreported" });
}

function preserve(value: unknown, ts: string, claudeType: string): AmspRecord {
  return stamp(
    {
      type: "event_msg",
      payload: {
        type: "claude_code_record",
        claude_type: claudeType,
        record: value,
      },
    } as unknown as AmspRecord,
    ts,
  );
}

function usageWinners(entries: readonly unknown[]): Map<string, number> {
  const best = new Map<string, { index: number; output: number }>();
  entries.forEach((entry, index) => {
    if (!isRecord(entry) || entry.type !== "assistant" || !isRecord(entry.message)) return;
    const usage = entry.message.usage;
    if (!isRecord(usage) || typeof usage.output_tokens !== "number") return;
    const group = nonEmpty(entry.message.id) ?? nonEmpty(entry.requestId) ?? `line:${index}`;
    const prev = best.get(group);
    if (prev === undefined || usage.output_tokens >= prev.output) {
      best.set(group, { index, output: usage.output_tokens });
    }
  });
  return new Map([...best].map(([group, pick]) => [group, pick.index]));
}

function countsOf(usage: Record<string, unknown>): TokenCounts | null {
  if (typeof usage.output_tokens !== "number" || !Number.isFinite(usage.output_tokens)) return null;
  const input = finite(usage.input_tokens);
  if (input === null) return null;
  const cacheRead = finite(usage.cache_read_input_tokens) ?? 0;
  const cacheWrite = finite(usage.cache_creation_input_tokens) ?? 0;
  return {
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output: usage.output_tokens,
    total: input + cacheRead + cacheWrite + usage.output_tokens,
  };
}

function emptyCounts(): TokenCounts {
  return { cache_read: 0, cache_write: 0, output: 0, total: 0 };
}

function addCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    output: a.output + b.output,
    total: a.total + b.total,
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (isRecord(block) && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function stamp<T extends AmspRecord>(record: T, timestamp: string): T {
  return { ...record, timestamp };
}

function stampOf(entry: Record<string, unknown>): string {
  const raw = entry.timestamp;
  if (typeof raw === "string" && raw !== "") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS) return new Date(parsed).toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = Math.abs(raw) < 10_000_000_000 ? raw * 1000 : raw;
    if (Math.abs(ms) <= MAX_DATE_MS) return new Date(ms).toISOString();
  }
  return EPOCH;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
