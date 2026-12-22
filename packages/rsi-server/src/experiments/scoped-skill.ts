import {
  extractTargetValue,
  validateAndDecodeSkillBundle,
  type BindingVersion,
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
  return { ...pulled, target_value: extractTargetValue(asset, identity.targetId) };
}
