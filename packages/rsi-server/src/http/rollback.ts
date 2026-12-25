import { createHash } from "node:crypto";
import { canonicalize, type BindingVersion } from "@prismshadow/rsi-protocol";
import { sendTargetWrite } from "../service/target-write.js";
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
    targetDigest: string; reason: string; requestId?: string;
  },
) {
  const { repo } = deps;
  const { scope, bindingId, restoreRef, expectedCurrent, targetDigest, reason, requestId } = input;
  const intent = {
    ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
    scope,
    binding_id: bindingId,
    expected_current: expectedCurrent,
    restore_ref: restoreRef,
  };
  const key = {
    action: "rollback" as const,
    sourceId: source.sourceId,
    agentId: source.agentId ?? "default_agent",
    scope,
    bindingId,
    requestId: requestId ?? "rbk-" + createHash("sha256").update(canonicalize(intent)).digest("hex"),
  };
  let receipt: Awaited<ReturnType<AdapterClient["rollbackTarget"]>>;
  let grantId: string;
  let replay: boolean;
  try {
    const write = repo.reserveTargetWrite(key, { ...intent, targetDigest }, () => ({
      request: {
        ...intent,
        reason,
        request_id: key.requestId,
        grant_ref: issuePublishGrant({
          action: "rollback",
          source_id: source.sourceId,
          agent_id: key.agentId,
          scope,
          binding_id: bindingId,
          expected_current: expectedCurrent,
          target_digest: targetDigest,
          now: deps.now(),
        }, deps.proofKeys),
      },
    }));
    grantId = write.request.grant_ref.grant_id;
    receipt = write.receipt ?? await sendTargetWrite(repo, key, write.request,
      () => deps.adapterClient.rollbackTarget(source, write.request));
    replay = !!write.receipt || !repo.completeTargetRollback(key, receipt, deps.now().toISOString());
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
      grant_id: grantId,
      ...(replay ? { replay: true } : {}),
    },
  });
  return receipt;
}
