import { createHash } from "node:crypto";
import {
  applyTargetChange, extractTargetValue, RsiError, signManualApproval,
  type CandidateBinding, type SkillBundle, type SkillsPushResponse, type TargetAsset, type TargetDescriptor,
} from "@prismshadow/rsi-protocol";
import { ConsoleError, type ConsoleAuthContext } from "../http/console-auth.js";
import { recordAudit } from "../http/shared.js";
import { issuePublishGrant } from "../proof/issuer.js";
import { conflict, markdown, projectBundle } from "../project/evaluation.js";
import { sendTargetWrite } from "../service/target-write.js";
import type { RsiExperimentRow, RsiSourceRow } from "../store/types.js";
import type { ExperimentRoundState, ExperimentServiceDeps } from "./engine.js";
import { projectLedgerFits } from "./external.js";
import { handoffFor } from "./handoff.js";

export type ManualBase = { target: TargetDescriptor; asset: TargetAsset; reviewGeneration?: number };

function authorized(auth: ConsoleAuthContext) {
  return auth.scopes.includes("experiment:run") && auth.scopes.includes("skills:deploy_approved") &&
    auth.scopes.includes("skills:override") && auth.actor === "token:" + auth.token.tokenId;
}

// A review binds an exact replacement to one completed report. It is not a pass verdict.
export function manualReview(deps: ExperimentServiceDeps, auth: ConsoleAuthContext, row: RsiExperimentRow,
  round: number, snapshot?: ManualBase) {
  const h = handoffFor(row, round);
  const data = h?.external;
  if (row.state.project && (!auth.scopes.includes("project:publish") || !auth.scopes.includes("project:preview"))) return;
  if (!snapshot || !authorized(auth) || row.state.execution !== "external" || row.currentRound !== round ||
      !h?.executor || !data?.completed || deps.diagnosticPolicy === "observe" ||
      h.diagnostic_policy === "observe" || row.state.verification_mode === "observe" ||
      data.final_side !== "candidate" || !data.final_candidate_id) return;
  const owner = h.owner === auth.token.tokenId;
  if (!owner) {
    const original = deps.repo.getToken(h.owner);
    if (original && !original.revokedAt && (!original.expiresAt || Date.parse(original.expiresAt) > deps.now().getTime())) return;
  }
  const { target, asset } = snapshot;
  const { binding_id, target_id, scope, current_version: original } = target;
  // A definite refusal can require a fresh confirmation of identical bytes.
  // The experiment and its originally reviewed generation remain immutable.
  const base = snapshot.reviewGeneration === undefined ? original : {...original, generation:snapshot.reviewGeneration};
  const { inputs } = data;
  const final = data.candidates?.find(c => c.candidate_id === data.final_candidate_id);
  if (!final || final.text === data.before || !target.capabilities?.publish || !target.capabilities.rollback ||
      target.kind !== "skill" || target_id !== (row.targetId ?? "skill:" + row.skillName) ||
      binding_id !== row.skillName || scope !== (row.scope ?? "default") ||
      inputs.plan_id !== h.plan_id || inputs.source_id !== row.sourceId || inputs.scope !== scope ||
      inputs.target_id !== target_id || inputs.binding_id !== binding_id || inputs.generation !== original.generation || base.generation < original.generation ||
      inputs.digest !== base.digest || asset.digest !== base.digest || base.generation < 1) return;
  const bundle = asset.body as SkillBundle;
  const whole = target_id === "skill:" + binding_id;
  if ((whole ? markdown(bundle) : extractTargetValue(asset, target_id)) !== data.before) return;
  try {
    const change = whole
      ? { operation: "bind_artifact" as const, value: projectBundle(bundle, final.text) }
      : { operation: "replace_text" as const, value: final.text };
    const next = applyTargetChange(asset, target_id, change);
    if (next.digest === base.digest) return;
    const candidate: CandidateBinding = { target_id, binding_id, base, change, candidate_digest: next.digest };
    const confirmation = createHash("sha256").update(JSON.stringify([
      "manual-skill/1", h.owner, row.expId, round, h.handoff_id, h.plan_id, row.sourceId, row.agentId,
      scope, target_id, base, final.candidate_id, next.digest, data.trials,
    ])).digest("hex");
    const offer = { candidate_hash: next.digest, manual_confirmation: confirmation };
    const pending = deps.repo.pendingTargetWrite({ action: "push", sourceId: row.sourceId,
      agentId: row.agentId ?? "default_agent", scope, bindingId: binding_id }, offer);
    // A replacement token or a historically revoked handoff may retrieve an existing receipt
    // only. An expired signed request cannot initiate a new write on the adapter.
    // Historical over-budget work remains readable, including existing receipts,
    // but must never initiate a new write.
    const reconcileOnly = !owner || h.status !== "claimed" || !projectLedgerFits(row, data);
    if (reconcileOnly && !(pending && Date.parse(pending.expiresAt) <= deps.now().getTime())) return;
    return { offer, pending: pending && { ...offer, request_id: pending.requestId }, reconcileOnly,
      candidate, next, target, asset };
  } catch (error) {
    // A malformed proposal remains reviewable, but must never become a write request.
    if (!(error instanceof RsiError)) throw error;
    return;
  }
}

export async function applyManualSkill(
  deps: ExperimentServiceDeps, auth: ConsoleAuthContext, row: RsiExperimentRow, current: ExperimentRoundState,
  source: RsiSourceRow, body: { candidate_hash: string; manual_confirmation?: string; request_id?: string },
  save: (at: string) => Promise<unknown>,
) {
  const round = current.round;
  const review = manualReview(deps, auth, row, round, current.manual_base);
  if (!authorized(auth) || (!review && handoffFor(row, round)?.owner !== auth.token.tokenId)) {
    throw new ConsoleError(403, "permission_denied", "Manual Skill approval requires publish and override permissions.");
  }
  if (!review || review.offer.manual_confirmation !== body.manual_confirmation ||
      review.offer.candidate_hash !== body.candidate_hash || !source.connectionModes.includes("pull") || !source.endpointUrl) conflict();
  const { candidate, next, target, asset, offer, reconcileOnly } = review;
  const { binding_id, target_id, base, candidate_digest } = candidate;
  const { scope, locator, operations, capabilities } = target;
  const requestId = body.request_id ?? "manual-" + offer.manual_confirmation;
  if ((current.deployed && current.deployed.request_id !== requestId) ||
      (review.pending && review.pending.request_id !== requestId)) conflict();
  const key = { action: "push" as const, sourceId: source.sourceId, agentId: source.agentId ?? "default_agent",
    scope, bindingId: binding_id, requestId };
  const { repo, proofKeys } = deps;
  const now = deps.now();
  const reserve = () => repo.reserveTargetWrite(key, offer, () => {
    const identity = { source_id: source.sourceId, agent_id: key.agentId, scope, binding_id };
    const grant_ref = issuePublishGrant({ ...identity, action: "push", expected_current: base,
      target_digest: candidate_digest, now }, proofKeys);
    const signer = proofKeys.activeKey();
    const verification = signManualApproval({
      ...identity, issuer: "rsi-server", target_id, base, candidate_digest, confirmation_sha256: offer.manual_confirmation,
      request_id: requestId, expires_at: grant_ref.expires_at,
    }, { key_id: signer.keyId, privateKey: signer.privateKeyPem });
    return { request: { agent_id: key.agentId, scope, request_id: requestId, candidate, verification, grant_ref } };
  }, { now, reconcileOnly });
  // The Adapter compares the live digest and generation under its write lock and saves a backup.
  let write = reserve();
  const submit = () => sendTargetWrite(repo, key, write.request,
    () => deps.adapterClient.pushTarget(source, write.request));
  const receipt = write.receipt ?? current.write_receipt ?? await submit().catch(error => {
    // Only the owner's explicit retry after a definite refusal can refresh the expired signatures.
    if (reconcileOnly || !(error instanceof RsiError) || error.code !== "ref_expired" ||
        Date.parse(write.request.grant_ref.expires_at) > now.getTime()) throw error;
    write = reserve();
    return write.receipt ?? submit();
  });
  if (!write.receipt && !current.deployed) {
    const at = now.toISOString();
    const version = { sourceId: source.sourceId, scope, targetId: target_id, expId: row.expId, round, at };
    repo.recordExperimentCandidateVersion({
      ...version, projectId: row.projectId, agentId: source.agentId, bindingId: binding_id, kind: "skill",
      locator, operations, capabilities, baseDigest: base.digest, baseGeneration: base.generation, baseAsset: asset,
      baseValue: extractTargetValue(asset, target_id), candidateAsset: next, candidateValue: extractTargetValue(next, target_id),
      change: candidate.change, rationale: "Manual application of an unverified external result.",
    });
    repo.markTargetVersionDeployed({ ...version, candidateDigest: candidate_digest, appliedDigest: receipt.applied_version.digest,
      harnessGeneration: receipt.applied_version.generation, restoreRef: receipt.restore_ref, proofSha256: null });
    current.base_binding = base;
    current.candidate_hash = candidate_digest;
    current.write_receipt = receipt;
    current.deployed = { restore_ref: receipt.restore_ref, backup_id: receipt.restore_ref, request_id: requestId,
      deployed_at: at, override: false };
    current.status = row.status = "deployed";
    await save(at);
  }
  if (!write.receipt) repo.finishTargetWrite(key, receipt);
  recordAudit(repo, deps.now, {
    projectId: row.projectId, sourceId: source.sourceId, actor: auth.actor, tokenId: auth.token.tokenId,
    action: "experiment.deploy", proofSha256: null, backupId: receipt.restore_ref, result: "deployed",
    details: { exp_id: row.expId, round, request_id: requestId, gate_decision: "manual", verified: false,
      target_id, binding_id, candidate_hash: candidate_digest, grant_id: write.request.grant_ref.grant_id, replay: !!write.receipt },
  });
  const push: SkillsPushResponse = { backup_id: receipt.restore_ref, applied: [target_id], skipped: [], conflicts: [],
    diffs: [{ name: target_id, added: [], modified: ["SKILL.md"], removed: [] }],
    bundle_hashes: { [target_id]: candidate_digest }, trust_state: "active" };
  return { push, write_receipt: receipt, gate_decision: "manual", verified: false as const };
}
