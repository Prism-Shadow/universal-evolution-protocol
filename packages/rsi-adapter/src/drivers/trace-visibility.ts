import {
  DOMAIN_NAMES,
  isKnownTraceRecord,
  type AmspRecord,
  type DomainName,
  type TraceListItem,
  type VisibilityGap,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";

export function domainVisible(visibility: VisibilityMap, domain: DomainName): boolean {
  const state = visibility?.[domain];
  return state === "available" || state === "partial";
}

/** A source can restrict a domain, but a partial grant cannot supply missing evidence. */
export function restrictTraceVisibility(visibility: VisibilityMap, policy: VisibilityMap): VisibilityMap {
  const result = { ...visibility };
  for (const domain of DOMAIN_NAMES) {
    if (!domainVisible(policy, domain)) result[domain] = policy?.[domain] ?? "unknown";
    else if (policy[domain] === "partial" && result[domain] === "available") result[domain] = "partial";
  }
  return result;
}

/** A missing JSONL line may have contained any record family. Never turn
 * unreported or policy-hidden data into visible, checked-empty evidence. */
export function markIncompleteTranscript(
  visibility: VisibilityMap,
  gaps: VisibilityGap[],
  { droppedLines, tornTail }: { droppedLines: number; tornTail: boolean },
  policy?: VisibilityMap,
): void {
  if (!tornTail && !droppedLines) return;
  for (const domain of DOMAIN_NAMES) {
    if (!domainVisible(visibility, domain) || (policy && !domainVisible(policy, domain))) continue;
    visibility[domain] = "partial";
    const addGap = (reason: "unreported" | "truncated") => {
      if (gaps.some((gap) => gap.domain === domain && gap.reason === reason)) return;
      gaps.push({
        domain, reason,
        ...(domain === "raw_log" ? { detail: { note: `dropped_lines=${droppedLines};torn_tail=${tornTail}` } } : {}),
      });
    };
    if (droppedLines > 0) addGap("unreported");
    if (tornTail) addGap("truncated");
  }
}

/** A skill name inferred from hidden text or a hidden tool argument is hidden too. */
export function visibleSkillRecords(
  records: readonly AmspRecord[],
  policy?: VisibilityMap,
): readonly AmspRecord[] {
  if (!policy) return records;
  if (!domainVisible(policy, "skill_usage")) return [];
  const messages = domainVisible(policy, "messages");
  const tools = domainVisible(policy, "tool_calls");
  if (messages && tools) return records;
  if (!messages && !tools) return [];
  return records.filter((record) => {
    if (!("type" in record.payload)) return false;
    const kind = record.payload.type;
    // A reused tool ID may only pair within the same task.
    if (record.type === "event_msg") return kind === "task_begin" || kind === "task_end" || kind === "abort";
    if (record.type !== "model_msg") return false;
    return messages ? kind === "text" : kind === "tool_call" || kind === "tool_call_output";
  });
}

/** Session lists expose the same metadata as a filtered snapshot, even before the first pull. */
export function visibleTraceItem(item: TraceListItem, visibility: VisibilityMap): TraceListItem {
  const result = { ...item };
  if (!domainVisible(visibility, "messages")) delete result.title;
  if (!domainVisible(visibility, "raw_log")) delete result.workspace;
  if (!domainVisible(visibility, "subagents")) delete result.parent_session_id;
  if (!domainVisible(visibility, "skill_usage")) {
    delete result.active_skills;
    delete result.skill_evidence;
  }
  return result;
}

/** Opaque native events may embed entire messages, tool outputs, or child records.
 * Evaluate the source policy here, before normalization gaps override visibility. */
export function filterNativeEvents<T extends {
  records: AmspRecord[];
  visibility: VisibilityMap;
  gaps: VisibilityGap[];
}>(normalized: T, policy: VisibilityMap): T {
  if (!domainVisible(policy, "raw_log") || DOMAIN_NAMES.every((domain) => domainVisible(policy, domain))) {
    return normalized;
  }
  const records = normalized.records.filter(isKnownTraceRecord);
  if (records.length === normalized.records.length) return normalized;
  return {
    ...normalized,
    records,
    visibility: { ...normalized.visibility, raw_log: "partial" },
    gaps: [...normalized.gaps, {
      domain: "raw_log", reason: "not_captured", detail: { note: "restricted_native_events" },
    }],
  };
}
