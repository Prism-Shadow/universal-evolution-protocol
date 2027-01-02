import {
  addTokenCounts,
  assistantText,
  emptyTokenCounts,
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
import { isSafeIdentity } from "../../util/safe-read.js";
import { combineSkillEvidence } from "../codex/skill-evidence.js";
import { markIncompleteTranscript, visibleSkillRecords } from "../trace-visibility.js";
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
      if (typeof part === "string") return part;
      const rec = asRecord(part);
      return rec !== null && typeof rec.text === "string" ? rec.text : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

export function piMessageText(message: Record<string, unknown>): string {
  return textOf(message.content) || (typeof message.text === "string" ? message.text : "");
}

function usageOf(usage: Record<string, unknown>): TokenCounts | null {
  const output = usage.output ?? usage.outputTokens;
  const input = usage.input ?? usage.inputTokens;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!valid(input) || !valid(output) || !valid(cacheRead) || !valid(cacheWrite)) return null;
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
  tree = resolvePiTree(entries),
  policy?: VisibilityMap,
): NormalizedPiSession {
  const records: AmspRecord[] = [];
  const gaps: VisibilityGap[] = [];
  const emittedCalls = new Set<string>();
  const emittedOutputs = new Set<string>();
  let provider = "unknown";
  let modelId = "unknown";
  let workspace: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let title: string | undefined;
  let sawUsage = false;
  let missingUsage = false;
  let totals = emptyTokenCounts();
  function addUsage(raw: unknown, ts: string) {
    const usage = asRecord(raw);
    const counts = usage && usageOf(usage);
    if (!counts || !Number.isSafeInteger(totals.total + counts.total)) {
      missingUsage = true;
      return;
    }
    sawUsage = true;
    totals = addTokenCounts(totals, counts);
    records.push(stamp(tokenUsage(totals, counts), ts));
  }
  function updateModel(record: Record<string, unknown>) {
    const model = record.modelId ?? record.model;
    if (isSafeIdentity(record.provider)) provider = record.provider;
    if (isSafeIdentity(model)) modelId = model;
  }
  let unpaired = false;
  let sawTool = false;

  const header = asRecord(entries[0]);
  if (header?.type === "session") {
    if (typeof header.cwd === "string") workspace = header.cwd;
    if (typeof header.timestamp === "string") startedAt = header.timestamp;
    updateModel(header);
  }

  for (const node of tree.active) {
    const rec = node.record;
    const ts = node.timestamp || EPOCH;
    if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    if (rec.type === "model_change") {
      updateModel(rec);
      records.push(preserve(rec, ts));
      continue;
    }
    if (rec.type === "thinking_level_change") {
      records.push(preserve(rec, ts));
      continue;
    }
    if (rec.type === "usage" || ((rec.type === "branch_summary" || rec.type === "compaction") && rec.usage)) {
      addUsage(rec.usage, ts);
    }
    if (rec.type === "message") {
      const message = asRecord(rec.message) ?? rec;
      const role = message.role;
      if (role === "system") {
        const text = piMessageText(message);
        if (text !== "") records.push(stamp(userText(text, "harness"), ts));
        continue;
      }
      if (role === "user") {
        const text = piMessageText(message);
        if (text !== "") {
          records.push(stamp(userText(text), ts));
          title ??= cleanSessionTitle(text);
        }
        continue;
      }
      if (role === "assistant") {
        updateModel(message);
        const content = Array.isArray(message.content) ? message.content : [];
        if (!content.length && piMessageText(message)) records.push(stamp(assistantText(piMessageText(message)), ts));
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
        addUsage(message.usage, ts);
        continue;
      }
      if (role === "toolResult") {
        sawTool = true;
        if (message.usage) addUsage(message.usage, ts);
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

  // The header often predates model selection. Pi takes the last model change
  // or assistant message on the active path as the session's current model.
  if (header?.type === "session") {
    records.unshift(stamp(sessionMeta({
      session_id: sessionId, provider, model_id: modelId, model_context_window: "unknown",
      system_prompt: "", agent_state: "", workspace: workspace ?? "", source: "cli",
    }), startedAt ?? EPOCH));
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
  for (const id of emittedOutputs) if (!emittedCalls.has(id)) unpaired = true;

  const evidence = combineSkillEvidence([], visibleSkillRecords(records, policy));
  const hasEvidence = evidence.skillEvidence.length > 0;
  const visibility: VisibilityMap = {
    messages: "available",
    tool_calls: sawTool ? (unpaired ? "partial" : "available") : "unknown",
    skill_usage: hasEvidence ? "partial" : "unknown",
    subagents: "unknown",
    raw_log: "available",
  };
  if (!sawUsage || missingUsage) {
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
  gaps.push({ domain: "skill_usage", reason: hasEvidence ? "heuristic_only" : "unreported" });
  gaps.push({ domain: "subagents", reason: "unreported" });
  markIncompleteTranscript(visibility, gaps, integrity, policy);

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
    ...(hasEvidence ? { activeSkills: evidence.activeSkills, skillEvidence: evidence.skillEvidence } : {}),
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
