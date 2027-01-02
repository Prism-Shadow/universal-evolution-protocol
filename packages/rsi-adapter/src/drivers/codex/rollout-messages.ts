import type { RolloutRawEntry } from "./rollout.js";
import { canonicalizeTurnItem } from "./turn-item.js";

type Source = "native" | "thread" | "completed" | "legacy";
interface Message {
  role: "user" | "assistant";
  source: Source;
  text: string;
  media?: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function messageOf({ type, payload }: RolloutRawEntry): Message | undefined {
  if (type === "event_msg" && typeof payload.message === "string" &&
      (payload.type === "user_message" || payload.type === "agent_message")) {
    return { role: payload.type === "user_message" ? "user" : "assistant", source: "legacy", text: payload.message };
  }
  let source: Source;
  let raw: Record<string, unknown>;
  if (type === "event_msg" && payload.type === "item_completed" && record(payload.item)) {
    raw = payload.item;
    source = "completed";
  } else if (type === "thread_item" || type === "response_item") {
    raw = payload;
    source = type === "thread_item" ? "thread" : "native";
  } else return;
  const item = raw.type === "message" ? raw : canonicalizeTurnItem(raw);
  if (item.type === "agentMessage") {
    const text = item.text || item.message;
    if (typeof text === "string") return { role: "assistant", source, text };
    return;
  }
  const role = item.type === "userMessage" ? "user" : item.type === "message" ? item.role : undefined;
  if ((role !== "user" && role !== "assistant") || !Array.isArray(item.content)) return;
  const texts: string[] = [];
  let media = false;
  for (const part of item.content) {
    if (!record(part)) continue;
    if (typeof part.text === "string" &&
        (role === "assistant" || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
      texts.push(part.text);
    } else if (role === "assistant" && typeof part.refusal === "string") {
      texts.push(part.refusal);
    } else if (part.type === "image" || part.type === "image_url" || part.type === "input_image") {
      media = true;
    }
  }
  return { role, source, text: texts.join("\n"), media };
}

const priority = { native: 3, thread: 2, completed: 1, legacy: 0 };

/**
 * Codex can mirror one turn in several formats with different IDs. Match the
 * nth occurrence in each stream, in that turn only. Never collapse two prompts
 * from a single stream or borrow matching text from a different turn.
 */
export function rolloutEvents(entries: readonly RolloutRawEntry[]) {
  type Match = { seen: Map<Source, number>; kept: { index: number; priority: number }[] };
  const matches = new Map<string, Match>();
  const events: { entry: RolloutRawEntry; turn: number; prompt?: string; skip?: boolean }[] = [];
  let turn = 0;
  let turnId: string | undefined;
  let ended = false;
  for (const entry of entries) {
    const event = entry.type === "event_msg" ? entry.payload.type : undefined;
    const id = entry.payload.turn_id ?? entry.payload.turnId;
    if (ended || entry.type === "session_meta" || event === "task_started" ||
        (typeof id === "string" && turnId !== undefined && id !== turnId)) {
      matches.clear();
      turn++;
      turnId = undefined;
    }
    if (typeof id === "string") turnId = id;
    ended = event === "task_complete" || event === "turn_aborted";
    const msg = messageOf(entry);
    const index = events.push({ entry, turn, ...(msg?.role === "user" && { prompt: msg.text }) }) - 1;
    if (!msg?.text) continue;
    const key = msg.role + "\0" + msg.text;
    let match = matches.get(key);
    if (!match) {
      match = { seen: new Map(), kept: [] };
      matches.set(key, match);
    }
    const ordinal = match.seen.get(msg.source) ?? 0;
    match.seen.set(msg.source, ordinal + 1);
    const rank = priority[msg.source] + (msg.media ? 4 : 0);
    const previous = match.kept[ordinal];
    if (previous && previous.priority >= rank) {
      events[index]!.skip = true;
    } else {
      if (previous) events[previous.index]!.skip = true;
      match.kept[ordinal] = { index, priority: rank };
    }
  }
  return events.filter((event) => !event.skip);
}
