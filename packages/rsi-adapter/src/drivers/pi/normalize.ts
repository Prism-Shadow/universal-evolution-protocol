import {
  assistantText,
  sessionMeta,
  thinkingMessage,
  tokenUsage,
  toolCall,
  toolCallOutput,
  userText,
  type AmspRecord,
  type TokenCounts,
} from "@prismshadow/amsp/records";
import type { SkillEvidenceEntry, VisibilityGap, VisibilityMap } from "@prismshadow/rsi-protocol";
import { combineSkillEvidence } from "../codex/skill-evidence.js";
import { cleanSessionTitle } from "../title.js";
import { resolvePiTree } from "./tree.js";

const EPOCH = new Date(0).toISOString();

export interface NormalizedPiSession {
  records: AmspRecord[];
  visibility: VisibilityMap;
  gaps: VisibilityGap[];
  title?: string;
  workspace?: string;
  startedAt?: string;
  updatedAt?: string;
  status: "running" | "unknown";
  droppedLines: number;
  tornTail: boolean;
  activeSkills?: string[];
  skillEvidence?: SkillEvidenceEntry[];
}

function stamp(record: AmspRecord, ts: string): AmspRecord {
  return { ...record, timestamp: ts || EPOCH } as AmspRecord;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const rec = asRecord(part);
      return rec !== null && typeof rec.text === "string" ? rec.text : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

function usageOf(usage: Record<string, unknown>): TokenCounts | null {
  const output = usage.output ?? usage.outputTokens;
  if (typeof output !== "number" || !Number.isFinite(output)) return null;
  const input = typeof usage.input === "number" ? usage.input : typeof usage.inputTokens === "number" ? usage.inputTokens : undefined;
  if (input === undefined) return null;
  const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
  const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
  return {
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    total: input + cacheRead + cacheWrite + output,
  };
}

export function normalizePiTranscript(
  entries: readonly unknown[],
  sessionId: string,
  integrity: { droppedLines: number; tornTail: boolean },
): NormalizedPiSession {
  const tree = resolvePiTree(entries);
  const records: AmspRecord[] = [];
  const gaps: VisibilityGap[] = [];
  const skills = new Set<string>();
  const emittedCalls = new Set<string>();
  const emittedOutputs = new Set<string>();
  let provider = "unknown";
  let modelId = "unknown";
  let workspace: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let title: string | undefined;
  let sawUsage = false;
  let unpaired = false;
  let sawTool = false;

  const header = entries.map(asRecord).find((rec) => rec?.type === "session");
  if (header !== null && header !== undefined) {
    if (typeof header.cwd === "string") workspace = header.cwd;
    if (typeof header.timestamp === "string") startedAt = header.timestamp;
    if (typeof header.provider === "string") provider = header.provider;
    if (typeof header.model === "string") modelId = header.model;
    records.push(
      stamp(
        sessionMeta({
          session_id: sessionId,
          provider,
          model_id: modelId,
          model_context_window: "unknown",
          system_prompt: "",
          agent_state: "",
          workspace: workspace ?? "",
          source: "cli",
        }),
        startedAt ?? EPOCH,
      ),
    );
  }

  for (const node of tree.active) {
    const rec = node.record;
    const ts = node.timestamp || EPOCH;
    if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    if (rec.type === "model_change") {
      if (typeof rec.provider === "string") provider = rec.provider;
      if (typeof rec.model === "string") modelId = rec.model;
      records.push(preserve(rec, ts));
      continue;
    }
    if (rec.type === "thinking_level_change") {
      records.push(preserve(rec, ts));
      continue;
    }
    if (rec.type === "message") {
      const message = asRecord(rec.message) ?? rec;
      const role = message.role;
      if (role === "system") {
        const text = textOf(message.content) || (typeof message.text === "string" ? message.text : "");
        if (text !== "") records.push(stamp(userText(text, "harness"), ts));
        continue;
      }
      if (role === "user") {
        const text = textOf(message.content) || (typeof message.text === "string" ? message.text : "");
        if (text !== "") {
          records.push(stamp(userText(text), ts));
          title ??= cleanSessionTitle(text);
        }
        continue;
      }
      if (role === "assistant") {
        const content = Array.isArray(message.content) ? message.content : [];
        for (const part of content) {
          const block = asRecord(part);
          if (block === null) continue;
          if (block.type === "text" && typeof block.text === "string") {
            records.push(stamp(assistantText(block.text), ts));
          } else if (block.type === "thinking" && typeof block.thinking === "string") {
            records.push(stamp(thinkingMessage(block.thinking), ts));
          } else if (block.type === "toolCall") {
            sawTool = true;
            const id = typeof block.id === "string" ? block.id : undefined;
            if (id === undefined) {
              unpaired = true;
              records.push(preserve(block, ts));
              continue;
            }
            emittedCalls.add(id);
            records.push(
              stamp(
                toolCall({
                  name: typeof block.name === "string" ? block.name : "tool",
                  arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}),
                  toolCallId: id,
                }),
                ts,
              ),
            );
          }
        }
        const usage = asRecord(message.usage);
        if (usage !== null) {
          const counts = usageOf(usage);
          if (counts !== null) {
            sawUsage = true;
            records.push(stamp(tokenUsage(counts, counts), ts));
          }
        }
        continue;
      }
      if (role === "toolResult") {
        sawTool = true;
        const id =
          (typeof message.toolCallId === "string" && message.toolCallId) ||
          (typeof message.toolUseId === "string" && message.toolUseId) ||
          (typeof rec.id === "string" && rec.id) ||
          undefined;
        if (id === undefined) {
          unpaired = true;
          records.push(preserve(rec, ts));
          continue;
        }
        emittedOutputs.add(id);
        records.push(
          stamp(
            toolCallOutput({
              toolCallId: id,
              output: textOf(message.content) || (typeof message.output === "string" ? message.output : ""),
              status: message.isError === true ? "fatal" : "completed",
            }),
            ts,
          ),
        );
        continue;
      }
    }
    records.push(preserve(rec, ts));
  }

  for (const node of tree.inactive) {
    records.push(
      stamp(
        {
          type: "event_msg",
          payload: {
            type: "pi_record",
            pi_type: typeof node.record.type === "string" ? node.record.type : "unknown",
            branch: "inactive",
            record: node.record,
          },
        } as unknown as AmspRecord,
        node.timestamp || EPOCH,
      ),
    );
  }

  for (const id of emittedCalls) if (!emittedOutputs.has(id)) unpaired = true;

  const visibility: VisibilityMap = {
    messages: "available",
    tool_calls: sawTool ? (unpaired ? "partial" : "available") : "unknown",
    skill_usage: "unknown",
    subagents: "unknown",
    raw_log: "available",
  };
  if (!sawUsage) {
    visibility.messages = "partial";
    gaps.push({ domain: "messages", reason: "unreported" });
  }
  if (tree.inactive.length > 0 || tree.brokenParent) {
    visibility.messages = "partial";
    gaps.push({
      domain: "messages",
      reason: "unreported",
      detail: { note: tree.brokenParent ? "broken_parent" : "inactive_branch" },
    });
  }
  if (!sawTool) gaps.push({ domain: "tool_calls", reason: "unreported" });
  else if (unpaired) gaps.push({ domain: "tool_calls", reason: "unreported", detail: { note: "missing_tool_output" } });
  gaps.push({ domain: "skill_usage", reason: "unreported" });
  gaps.push({ domain: "subagents", reason: "unreported" });
  if (integrity.droppedLines > 0 || integrity.tornTail) {
    visibility.raw_log = "partial";
    gaps.push({ domain: "raw_log", reason: integrity.tornTail ? "truncated" : "unreported" });
  }

  const evidence = combineSkillEvidence(skills, records);
  return {
    records,
    visibility,
    gaps,
    ...(title !== undefined ? { title } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    status: integrity.tornTail || unpaired ? "running" : "unknown",
    droppedLines: integrity.droppedLines,
    tornTail: integrity.tornTail,
    ...(evidence.activeSkills !== undefined ? { activeSkills: evidence.activeSkills } : {}),
    ...(evidence.skillEvidence.length > 0 ? { skillEvidence: evidence.skillEvidence } : {}),
  };
}

function preserve(record: unknown, ts: string): AmspRecord {
  const rec = asRecord(record);
  return stamp(
    {
      type: "event_msg",
      payload: {
        type: "pi_record",
        pi_type: rec !== null && typeof rec.type === "string" ? rec.type : "unknown",
        record,
      },
    } as unknown as AmspRecord,
    ts,
  );
}
