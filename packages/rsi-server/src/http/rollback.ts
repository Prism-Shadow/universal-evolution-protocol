import type { BindingVersion } from "@prismshadow/rsi-protocol";
import type { AdapterClient } from "../client/adapter-client.js";
import { issuePublishGrant } from "../proof/issuer.js";
import type { RsiSourceRow } from "../store/types.js";
import type { ConsoleAuthContext } from "./console-auth.js";
import type { ConsoleDeps } from "./console-routes.js";
import { errorCodeOf, recordAudit } from "./shared.js";

export async function rollbackTarget(
  deps: ConsoleDeps, auth: ConsoleAuthContext, source: RsiSourceRow,
  input: {
    scope: string; bindingId: string; restoreRef: string; expectedCurrent: BindingVersion;
    targetDigest: string; reason: string; requestId: string;
  },
) {
  const { repo } = deps;
  const { scope, bindingId, restoreRef, expectedCurrent, targetDigest, reason, requestId } = input;
  const grant = issuePublishGrant(
    {
      action: "rollback",
      source_id: source.sourceId,
      agent_id: source.agentId ?? "default_agent",
      scope,
      binding_id: bindingId,
      expected_current: expectedCurrent,
      target_digest: targetDigest,
      now: deps.now(),
    },
    deps.proofKeys,
  );

  let receipt: Awaited<ReturnType<AdapterClient["rollbackTarget"]>>;
  try {
    receipt = await deps.adapterClient.rollbackTarget(source, {
      ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
      request_id: requestId,
      scope,
      binding_id: bindingId,
      expected_current: expectedCurrent,
      restore_ref: restoreRef,
      reason,
      grant_ref: grant,
    });
  } catch (err) {
    recordAudit(repo, deps.now, {
      projectId: auth.projectId,
      sourceId: source.sourceId,
      actor: auth.actor,
      tokenId: auth.token.tokenId,
      action: "target.rollback",
      proofSha256: null,
      backupId: restoreRef,
      result: "failed",
      details: { code: errorCodeOf(err), binding_id: bindingId },
    });
    throw err;
  }

  recordAudit(repo, deps.now, {
    projectId: auth.projectId,
    sourceId: source.sourceId,
    actor: auth.actor,
    tokenId: auth.token.tokenId,
    action: "target.rollback",
    proofSha256: null,
    backupId: restoreRef,
    result: "rolled_back",
    details: {
      binding_id: bindingId,
      scope,
      applied_version: receipt.applied_version,
      grant_id: grant.grant_id,
    },
  });
  repo.markTargetRolledBack({
    sourceId: source.sourceId,
    scope,
    bindingId,
    restoreRef,
    appliedDigest: receipt.applied_version.digest,
    harnessGeneration: receipt.applied_version.generation,
    at: deps.now().toISOString(),
  });
  return receipt;
}
