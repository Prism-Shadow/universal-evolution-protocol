import {
  extractMarkdownSections,
  extractTargetValue,
  validateAndDecodeSkillBundle,
  type BindingVersion,
  type SkillBundle,
  type TargetAsset,
  type TargetKind,
  type TargetOperationType,
} from "@prismshadow/rsi-protocol";
import { getBoundAdapterInfo, type AdapterClient } from "../client/adapter-client.js";
import { ConsoleError } from "../http/console-auth.js";
import type { RsiSourceRow } from "../store/types.js";

interface ScopedTarget {
  scope: string;
  targetId: string;
  bindingId: string;
  targetKind: TargetKind;
  operation: TargetOperationType;
}

export function isSkillSection(target: ScopedTarget) {
  return target.targetKind === "skill" && target.operation === "replace_text" &&
    target.targetId.startsWith(`skill:${target.bindingId}#`) && /^skill:[\w-]+#[\w.:-]+$/.test(target.targetId);
}

// Ranges are not part of the bundle digest. Recompute them from the checked
// SKILL.md and require the adapter to point at exactly the same section.
export function checkSkillSection(asset: TargetAsset, targetId: string): void {
  const key = targetId.split("#")[1];
  const md = (asset.body as SkillBundle | null)?.files.find(f => f.rel_path === "SKILL.md" && f.encoding === "utf8");
  const slices = md && extractMarkdownSections(md.content, "SKILL.md");
  const slice = key && slices && Object.hasOwn(slices, key) ? slices[key] : undefined;
  const live = key && asset.sections ? asset.sections[targetId] ?? asset.sections[key] : undefined;
  if (!slice || !live || (live.rel_path ?? "SKILL.md") !== "SKILL.md" ||
      live.start_byte !== slice.start_byte || live.end_byte !== slice.end_byte ||
      live.section_sha256 !== slice.section_sha256) {
    throw new ConsoleError(409, "binding_conflict", "The selected Skill section has changed.");
  }
}

/** Resolve the registered source each time. A cached replica cannot authorize a new operation. */
export async function pullScopedSkill(
  client: Pick<AdapterClient, "getInfo" | "pullTarget">,
  source: RsiSourceRow,
  identity: ScopedTarget,
  expected?: BindingVersion,
  action: "experiment" | "publish" = "experiment",
  worktreeId?: string,
) {
  if (!source.connectionModes.includes("pull") || !source.endpointUrl ||
      identity.targetKind !== "skill" || identity.targetId.split("#")[0] !== "skill:" + identity.bindingId) {
    throw new ConsoleError(409, "unsupported_capability", "Unsupported scoped experiment.");
  }
  const info = await getBoundAdapterInfo(client, source);
  const extension = info.extensions?.targets;
  // Project evaluation runs in L3. Match the dedicated loopback adapter before using its Skill.
  const project = worktreeId !== undefined && info.extensions?.project?.worktree_id === worktreeId;
  if (worktreeId !== undefined && !project) {
    throw new ConsoleError(409, "binding_conflict", "Project adapter identity changed.");
  }
  if (extension?.version !== "1" || !extension.scoped_subjects ||
      !extension.scopes.includes(identity.scope) || !extension.kinds.includes("skill") ||
      (!project && (!extension.eval_bindings.baseline || !extension.eval_bindings.candidate))) {
    throw new ConsoleError(409, "unsupported_capability", "Scoped evaluation is unavailable.");
  }
  const pulled = await client.pullTarget(source, {
    ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
    scope: identity.scope,
    target_id: identity.targetId,
  });
  const { target, binding_version: base, asset } = pulled;
  const decoded = validateAndDecodeSkillBundle(asset.body);
  if (target.scope !== identity.scope || target.target_id !== identity.targetId ||
      target.binding_id !== identity.bindingId || target.kind !== identity.targetKind ||
      asset.kind !== "skill" || asset.format !== "skill-bundle/1" ||
      !decoded.ok || decoded.name !== identity.bindingId || decoded.content_sha256 !== asset.digest ||
      base.binding_id !== identity.bindingId || base.digest !== asset.digest ||
      !Number.isSafeInteger(base.generation) || base.generation < 1 ||
      [target.current_version, expected ?? base].some((v) =>
        v.binding_id !== base.binding_id || v.digest !== base.digest || v.generation !== base.generation)) {
    throw new ConsoleError(409, "binding_conflict", "Scoped Skill identity or baseline changed.");
  }
  if (!target.capabilities.observe || !target.capabilities[action] ||
      !target.operations.some((op) => op.type === identity.operation)) {
    throw new ConsoleError(409, "unsupported_capability", "Scoped Skill operation unavailable.");
  }
  if (isSkillSection(identity)) checkSkillSection(asset, identity.targetId);
  return { ...pulled, manual: extension.proof_formats?.includes("manual-skill/1"), target_value: extractTargetValue(asset, identity.targetId) };
}
