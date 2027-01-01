import {
  DOMAIN_NAMES,
  type ConnectionSummary,
  type DomainName,
  type HarnessType,
  type SnapshotHeader,
} from "@prismshadow/rsi-protocol";
import { domainVisible } from "../drivers/trace-visibility.js";

/** Both manual and queued pushes must respect the current source binding. */
export function bindingAllowsPush(
  connection: ConnectionSummary | undefined,
  harnessType: HarnessType,
  header?: SnapshotHeader,
): boolean {
  // Standalone SDK callers can send a snapshot without a binding summary.
  if (connection === undefined) return true;
  if (
    connection.harness_type !== harnessType ||
    connection.extensions?.project !== undefined ||
    !connection.connection_modes.includes("push") ||
    !connection.capabilities.traces.push
  ) return false;
  if (header === undefined) return true;
  if (header.harness_type !== harnessType) return false;
  const visible = (domain: DomainName) => domainVisible(header.visibility, domain);
  for (const domain of DOMAIN_NAMES) {
    if (visible(domain) && !domainVisible(connection.default_visibility, domain)) return false;
  }

  // Revisions written before metadata filtering may still include these fields
  // even when their visibility map declares the corresponding domain hidden.
  if (!visible("messages") && header.title !== undefined) return false;
  if (!visible("raw_log") && (header.workspace !== undefined || header.raw_path !== undefined)) return false;
  if (!visible("subagents") && (header.parent_session_id != null ||
      header.forked_from_id != null || header.child_sessions !== undefined)) return false;
  if (!visible("skill_usage") && (header.active_skills !== undefined ||
      header.skill_evidence !== undefined)) return false;
  return true;
}
