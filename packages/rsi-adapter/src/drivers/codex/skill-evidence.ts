import type { AmspRecord } from "@prismshadow/amsp/records";
import type { SkillEvidenceEntry, VisibilityGap, VisibilityMap } from "@prismshadow/rsi-protocol";
import { visibleSkillRecords } from "../trace-visibility.js";

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const FENCED_CODE_BLOCK = /```[\s\S]*?```/g;
const INLINE_CODE_SPAN = /`[^`]*`/g;

const USE_SKILLS_BLOCK = /\[use_skills\]([\s\S]*?)\[\/use_skills\]/gi;
const VALID_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const EXPLICIT_SKILL_INVOCATION =
  /(?:^|[\s([{"':,])\$([a-z][a-z0-9_-]{1,63})(?=$|[\s.,!?;:)\]}"'])/g;

const SKILL_MD_READ_PATH =
  /(?:^|[\s"'`(=:])(?:[^\s"'`]*[\\/])?skills[\\/]([A-Za-z0-9][A-Za-z0-9_-]{0,63})[\\/]SKILL\.md(?=$|[\s"'`),;:])/gi;

const SHELL_READ_VERB =
  /\b(?:cat|head|tail|sed|less|more|bat|nl|awk|rg|grep|type|get-content|gc)\b/i;

const EXCLUDED_SHELL_STYLE_NAMES = new Set([
  "home",
  "path",
  "pwd",
  "tmp",
  "tmpdir",
  "user",
  "shell",
  "term",
  "lang",
  "editor",
  "codex_home",
  "env",
  "args",
  "argv",
  "file",
  "dir",
  "line",
  "item",
  "out",
  "err",
  "pid",
  "uid",
  "gid",
  "url",
  "host",
  "port",
  "id",
  "idx",
  "val",
  "key",
  "res",
  "ret",
  "rc",
  "status",
]);

const READ_FILE_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view_file",
  "open_file",
  "get_file",
  "cat",
  "view",
  "read_text_file",
]);

const SHELL_TOOL_NAMES = new Set([
  "shell",
  "exec_command",
  "bash",
  "powershell",
  "terminal",
  "run_command",
  "local_shell",
  "command_execution",
]);

function stripCodeFromUserText(text: string): string {
  return text.replace(FENCED_CODE_BLOCK, " ").replace(INLINE_CODE_SPAN, " ");
}

function extractSkillToolArgument(args: unknown): string | undefined {
  let obj: unknown = args;
  if (typeof args === "string") {
    try {
      obj = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
  const record = obj as Record<string, unknown>;
  const raw =
    typeof record.skill === "string"
      ? record.skill
      : typeof record.name === "string"
        ? record.name
        : undefined;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function safeSerialize(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function payloadToolCallId(payload: Record<string, unknown>): string | undefined {
  const id = payload.tool_call_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

function normalizeToolBaseName(toolName: string): string {
  const base = toolName.includes(".") ? toolName.slice(toolName.lastIndexOf(".") + 1) : toolName;
  return base.toLowerCase();
}

function shellSerializedCommand(argsSerialized: string): string {
  try {
    const parsed: unknown = JSON.parse(argsSerialized);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const cmd = (parsed as Record<string, unknown>).command;
      if (typeof cmd === "string") return cmd;
    }
  } catch {
    /* use raw serialized args */
  }
  return argsSerialized;
}

function shellCommandDestructiveOnSkillMd(command: string): boolean {
  if (!/\b(?:rm|mv|cp|del|remove-item|ri)\b/i.test(command)) return false;
  return /skills[\\/][^\\/\s"'`]+[\\/]SKILL\.md/i.test(command);
}

function completedCalls(records: readonly AmspRecord[]): Set<AmspRecord> {
  // Match a completion to its actual preceding call, not every call that used
  // the same ID in the session. An unfinished turn cannot lend a result.
  const pending = new Map<string, AmspRecord>();
  const completed = new Set<AmspRecord>();
  for (const record of records) {
    const payload = record.payload as unknown as Record<string, unknown>;
    if (record.type === "event_msg" &&
        (payload.type === "task_begin" || payload.type === "task_end" || payload.type === "abort")) {
      pending.clear();
    }
    if (record.type !== "model_msg") continue;
    const callId = payloadToolCallId(payload);
    if (callId === undefined) continue;
    if (payload.type === "tool_call") pending.set(callId, record);
    if (payload.type === "tool_call_output") {
      const call = pending.get(callId);
      if (call && payload.status === "completed") completed.add(call);
      pending.delete(callId);
    }
  }
  return completed;
}

export function collectSkillEvidence(records: readonly AmspRecord[]): SkillEvidenceEntry[] {
  const byKey = new Map<string, SkillEvidenceEntry>();
  const remember = (entry: SkillEvidenceEntry): void => {
    const key = `${entry.name}\0${entry.layer}\0${entry.method}`;
    const prev = byKey.get(key);
    if (prev === undefined || (prev.confidence === "heuristic" && entry.confidence === "deterministic")) {
      byKey.set(key, entry);
    }
  };

  const completed = completedCalls(records);

  for (const record of records) {
    if (record.type !== "model_msg") continue;
    const payload = record.payload as {
      type?: unknown;
      role?: unknown;
      text?: unknown;
      name?: unknown;
      arguments?: unknown;
      sender?: unknown;
    };
    const payloadType = typeof payload.type === "string" ? payload.type : "";
    if (payloadType === "text" && payload.role === "user" && typeof payload.text === "string") {
      const stripped = stripCodeFromUserText(payload.text);
      for (const match of stripped.matchAll(USE_SKILLS_BLOCK)) {
        const block = match[1] ?? "";
        for (const rawLine of block.split(/\r?\n/)) {
          const line = rawLine.trim().replace(/^skills\s*:\s*/i, "");
          if (line === "") continue;
          for (const token of line.split(/[\s,]+/)) {
            const name = token.trim();
            if (VALID_SKILL_NAME.test(name)) {
              remember({
                name,
                layer: "loaded",
                method: "use_skills_marker",
                confidence: "deterministic",
              });
            }
          }
        }
      }
      // A harness can declare loaded skills, but quoting a $name in injected
      // context is not an explicit user invocation.
      if (payload.sender !== undefined) continue;
      const withoutUseSkills = stripped.replace(USE_SKILLS_BLOCK, " ");
      for (const match of withoutUseSkills.matchAll(EXPLICIT_SKILL_INVOCATION)) {
        const name = match[1];
        if (name !== undefined && !EXCLUDED_SHELL_STYLE_NAMES.has(name)) {
          remember({
            name,
            layer: "used",
            method: "explicit_invocation",
            confidence: "heuristic",
          });
        }
      }
      continue;
    }
    if (payloadType !== "tool_call" || typeof payload.name !== "string") continue;

    if (!completed.has(record)) continue;

    const baseName = normalizeToolBaseName(payload.name);
    if (baseName === "skill") {
      const skillName = extractSkillToolArgument(payload.arguments);
      if (skillName !== undefined) {
        remember({
          name: skillName,
          layer: "used",
          method: "explicit_invocation",
          confidence: "deterministic",
        });
      }
      continue;
    }
    const argsSerialized =
      typeof payload.arguments === "string" ? payload.arguments : safeSerialize(payload.arguments);

    if (READ_FILE_TOOL_NAMES.has(baseName)) {
      for (const match of argsSerialized.matchAll(SKILL_MD_READ_PATH)) {
        const name = match[1];
        if (name !== undefined) {
          remember({
            name,
            layer: "loaded",
            method: "tool_read",
            confidence: "deterministic",
          });
        }
      }
      continue;
    }

    if (!SHELL_TOOL_NAMES.has(baseName)) continue;

    const command = shellSerializedCommand(argsSerialized);
    if (!SHELL_READ_VERB.test(command) || shellCommandDestructiveOnSkillMd(command)) continue;

    for (const match of command.matchAll(SKILL_MD_READ_PATH)) {
      const name = match[1];
      if (name !== undefined) {
        remember({
          name,
          layer: "loaded",
          method: "shell_read",
          confidence: "deterministic",
        });
      }
    }
  }

  return sortSkillEvidence([...byKey.values()]);
}

function sortSkillEvidence(entries: readonly SkillEvidenceEntry[]): SkillEvidenceEntry[] {
  return [...entries].sort((a, b) => {
    const byName = compareText(a.name, b.name);
    if (byName !== 0) return byName;
    const byLayer = compareText(a.layer, b.layer);
    if (byLayer !== 0) return byLayer;
    return compareText(a.method, b.method);
  });
}

export function combineSkillEvidence(
  metadataSkills: Iterable<string>,
  records: readonly AmspRecord[],
): {
  activeSkills: string[];
  skillEvidence: SkillEvidenceEntry[];
  hasMetadataSkill: boolean;
} {
  const byKey = new Map<string, SkillEvidenceEntry>();
  let hasMetadataSkill = false;
  const remember = (entry: SkillEvidenceEntry): void => {
    const key = `${entry.name}\0${entry.layer}\0${entry.method}`;
    const prev = byKey.get(key);
    if (prev === undefined || (prev.confidence === "heuristic" && entry.confidence === "deterministic")) {
      byKey.set(key, entry);
    }
  };
  for (const name of metadataSkills) {
    if (typeof name !== "string" || name === "") continue;
    hasMetadataSkill = true;
    remember({
      name,
      layer: "used",
      method: "source_metadata",
      confidence: "deterministic",
    });
  }
  for (const entry of collectSkillEvidence(records)) {
    remember(entry);
  }
  const skillEvidence = sortSkillEvidence([...byKey.values()]);
  const activeSkills = [...new Set(skillEvidence.map((entry) => entry.name))].sort(compareText);
  return { activeSkills, skillEvidence, hasMetadataSkill };
}

export function withSkillUsageEvidence<
  T extends {
    records: readonly AmspRecord[];
    gaps: VisibilityGap[];
    visibility: VisibilityMap;
  },
>(session: T, policy?: VisibilityMap): T {
  const skillEvidence = collectSkillEvidence(visibleSkillRecords(session.records, policy));
  if (skillEvidence.length === 0) return session;

  const activeSkills = [...new Set(skillEvidence.map((entry) => entry.name))].sort(compareText);
  const gaps: VisibilityGap[] = [...session.gaps];
  if (!gaps.some((gap) => gap.domain === "skill_usage")) {
    gaps.push({ domain: "skill_usage", reason: "heuristic_only" });
  }

  return {
    ...session,
    activeSkills,
    skillEvidence,
    visibility: { ...session.visibility, skill_usage: "partial" as VisibilityMap["skill_usage"] },
    gaps,
  };
}
