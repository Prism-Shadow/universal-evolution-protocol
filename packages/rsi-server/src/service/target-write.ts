import {
  RsiError,
  type PublishGrant,
  type TargetsPushRequest,
  type TargetsRollbackRequest,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import type { RsiRepo, TargetWriteKey } from "../store/repo.js";

/** Only a definite adapter refusal frees a pending binding. A missing or malformed
 * receipt is ambiguous, including a response truncated by the client's size cap. */
export async function sendTargetWrite(
  repo: RsiRepo,
  key: TargetWriteKey,
  request: (TargetsPushRequest | TargetsRollbackRequest) & { grant_ref: PublishGrant },
  send: () => Promise<WriteReceipt>,
  cached?: WriteReceipt,
): Promise<WriteReceipt> {
  let receipt: WriteReceipt;
  try {
    receipt = await send();
  } catch (error) {
    if (
      !cached && error instanceof RsiError && [
        "invalid_request", "binding_conflict", "skill_conflict_detected", "verification_gate_failed", "ref_expired",
        "target_write_denied", "target_not_found", "backup_not_found", "skill_invalid_format",
      ].includes(error.code)
    ) {
      repo.finishTargetWrite(key, null);
    }
    throw error;
  }
  const candidate = "candidate" in request ? request.candidate : undefined;
  const expected = request.grant_ref.expected_current;
  const digest = request.grant_ref.target_digest;
  const applied = receipt?.applied_version;
  const previous = receipt?.previous_version;
  // restore_ref is opaque for third-party adapters. A dry run is never a deployment.
  const restoreRef = "restore_ref" in request ? request.restore_ref : cached?.restore_ref;
  if (
    receipt?.request_id !== key.requestId || receipt.binding_id !== key.bindingId ||
    expected.binding_id !== key.bindingId || previous?.binding_id !== key.bindingId ||
    previous.digest !== expected.digest || previous.generation !== expected.generation ||
    applied?.binding_id !== key.bindingId || applied.digest !== digest ||
    !Number.isSafeInteger(applied.generation) || applied.generation !== expected.generation + 1 ||
    typeof receipt.restore_ref !== "string" || !receipt.restore_ref.trim() ||
    receipt.restore_ref.length > 256 || receipt.restore_ref === "dry_run" ||
    (restoreRef !== undefined && receipt.restore_ref !== restoreRef) ||
    !Array.isArray(receipt.usage_evidence) || receipt.usage_evidence.some(entry =>
      !entry || entry.binding_id !== key.bindingId || entry.actual_digest !== digest ||
      (entry.expected_digest !== undefined && entry.expected_digest !== entry.actual_digest) ||
      (candidate && entry.target_id !== candidate.target_id) ||
      typeof entry.target_id !== "string" || !entry.target_id.trim() ||
      typeof entry.run_id !== "string" || !entry.run_id.trim() ||
      !candidate || entry.coverage !== "acted" ||
      typeof entry.call_id !== "string" || !entry.call_id.trim() ||
      !Number.isSafeInteger(entry.record_index) || entry.record_index! < 0
    )
  ) {
    throw new RsiError("source_unavailable", "The adapter returned an invalid write receipt.", {
      phase: key.action,
    });
  }
  return receipt;
}
