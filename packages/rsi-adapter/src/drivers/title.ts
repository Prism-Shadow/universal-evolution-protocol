export const MAX_SESSION_TITLE_CHARS = 240;

const LEADING_USE_SKILLS_BLOCK = /^\s*\[use_skills\][\s\S]*?\[\/use_skills\]\s*/i;
const LEADING_CLOSED_SYSTEM_TAG =
  /^\s*<(environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions|command-name|local-command-[^>\s]*)\b[^>]*>[\s\S]*?<\/\1>\s*/i;
const LEADING_UNCLOSED_SYSTEM_PREFIX =
  /^\s*(?:#\s*(?:AGENTS|CLAUDE)\.md instructions\b|\[use_skills\]|<(?:environment_context|permissions instructions|system-reminder|turn_aborted|skill|user_instructions|command-name|local-command-)\b)/i;

export function cleanSessionTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let text = raw.trim();
  if (text === "") return undefined;

  for (;;) {
    const next = text
      .replace(LEADING_USE_SKILLS_BLOCK, "")
      .replace(LEADING_CLOSED_SYSTEM_TAG, "")
      .trimStart();
    if (next === text) break;
    text = next;
  }

  if (text === "" || LEADING_UNCLOSED_SYSTEM_PREFIX.test(text)) {
    return undefined;
  }

  const collapsed = text
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed === "") return undefined;
  if (collapsed.length <= MAX_SESSION_TITLE_CHARS) return collapsed;

  let end = MAX_SESSION_TITLE_CHARS;
  const lastCode = collapsed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  const capped = collapsed.slice(0, end).trimEnd();
  return capped === "" ? undefined : capped;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export class ClaudeTitleTracker {
  private customTitle: string | undefined;
  private aiTitle: string | undefined;
  private summary: string | undefined;

  absorb(entry: Record<string, unknown>): void {
    const type = nonEmptyString(entry.type);
    if (type === "custom-title" || entry.customTitle !== undefined) {
      const cleaned =
        cleanSessionTitle(entry.customTitle) ??
        (type === "custom-title" ? cleanSessionTitle(entry.title) : undefined);
      if (cleaned !== undefined) this.customTitle = cleaned;
    }
    if (type === "ai-title" || entry.aiTitle !== undefined) {
      const cleaned =
        cleanSessionTitle(entry.aiTitle) ??
        (type === "ai-title" ? cleanSessionTitle(entry.title) : undefined);
      if (cleaned !== undefined) this.aiTitle = cleaned;
    }
    if (type === "summary" || entry.summary !== undefined) {
      const cleaned =
        cleanSessionTitle(entry.summary) ??
        (type === "summary" ? cleanSessionTitle(entry.title) : undefined);
      if (cleaned !== undefined) this.summary = cleaned;
    }
  }

  resolve(): string | undefined {
    return this.customTitle ?? this.aiTitle ?? this.summary;
  }
}
