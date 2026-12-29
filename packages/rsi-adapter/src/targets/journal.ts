/**
 * The receipt is the durable intent. Keep the original directory parked until
 * the physical bytes and the SQLite commit agree. A recovery never repeats the
 * requested deployment or trusts an arbitrary path in a backup.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  canonicalize,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  normalizeTextLf,
  RsiError,
  validateAndDecodeSkillBundle,
  type BindingVersion,
  type RsiErrorPhase,
  type SkillBundle,
  type TargetAsset,
  type TargetKind,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { assetSlot, claimCoordinator, type AssetSlot } from "../asset-locks.js";
import type { AdapterDatabase } from "../db.js";
import type { HarnessDriver, TargetRoots } from "../drivers/types.js";
import { candidateSkillsRoots, readInstalledSkillBundle, resolveSkillRoot } from "../skills/engine.js";
import { toWireWriteReceipt, type TargetWriteReceiptRow } from "./store.js";

export interface TargetBackupManifest {
  restoreRef: string;
  kind: TargetKind;
  bindingId: string;
  scope: string;
  agentId: string;
  previousVersion: BindingVersion;
  appliedVersion: BindingVersion;
  existedBefore: boolean;
  asset: TargetAsset | null;
}

interface WriteIntent {
  kind: TargetKind;
  targetId?: string;
  stageId: string;
  backupSha256?: string;
  noContentChange: boolean;
  markdownOnly?: true;
}

interface WritePlan {
  action: "push" | "rollback";
  agentId: string;
  scope: string;
  requestId: string;
  targetId?: string;
  previousVersion: BindingVersion;
  appliedVersion: BindingVersion;
  payloadSha256: string;
  grantId: string | null;
  asset: TargetAsset | null;
  previousAsset?: TargetAsset | null;
  restoreRef?: string;
  dryRun: boolean;
  checkAuthorization: () => void;
}

export async function resolveSlot(
  roots: TargetRoots,
  kind: TargetKind,
  bindingId: string,
  phase: RsiErrorPhase,
  recoveringId?: string | null,
): Promise<AssetSlot> {
  if (/^[A-Za-z0-9_-]+$/.test(bindingId)) {
    if (kind === "skill") {
      const live = assetSlot(kind, await resolveSkillRoot(roots.skillsDir, bindingId), bindingId);
      if (!recoveringId || live.id === recoveringId) return live;
      // Between renames the alternate entry is missing or its vault link
      // dangles. Only follow the configured fallback, never a journal path.
      const [primary, alternate] = candidateSkillsRoots(roots.skillsDir);
      if (alternate && !(await statIfPresent(path.join(primary!, bindingId)))) {
        const entry = path.join(alternate, bindingId);
        const stat = await statIfPresent(entry);
        if (!stat) return assetSlot(kind, alternate, bindingId);
        if (stat.isSymbolicLink()) {
          const target = path.resolve(alternate, await readlink(entry));
          if (path.basename(target) === bindingId) {
            return assetSlot(kind, path.dirname(target), bindingId);
          }
        }
      }
      return live;
    }
    if (kind === "prompt" && roots.promptsDir !== undefined) {
      return assetSlot(kind, roots.promptsDir, `${bindingId}.md`);
    }
    if (kind === "loop" && bindingId === "loop_config" && roots.loopFile !== undefined) {
      return assetSlot(kind, path.dirname(roots.loopFile), path.basename(roots.loopFile));
    }
  }
  throw new RsiError("invalid_request", "Unknown target binding or unconfigured asset root.", { phase });
}

function corrupt(): RsiError {
  return new RsiError("rollback_failed", "The saved target does not match its original receipt.", {
    phase: "rollback",
  });
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function verifyAsset(
  asset: TargetAsset | null,
  kind: TargetKind,
  version: BindingVersion,
): void {
  if (asset === null && kind === "skill" && version.digest === "absent") return;
  if (asset === null || asset.kind !== kind || asset.digest !== version.digest) throw corrupt();
  if (kind === "skill" && asset.format === "skill-bundle/1") {
    const decoded = validateAndDecodeSkillBundle(asset.body);
    if (decoded.ok && decoded.name === version.binding_id && decoded.content_sha256 === version.digest) return;
  }
  if (kind === "prompt" && asset.format === "prompt-template/1" && typeof asset.body === "string" &&
    computePromptAssetSha256(normalizeTextLf(asset.body)) === version.digest) return;
  if (kind === "loop" && asset.format === "loop-config/1" && asset.body !== null &&
    typeof asset.body === "object" && !Array.isArray(asset.body) &&
    computeLoopAssetSha256(asset.body as Record<string, unknown>) === version.digest) return;
  throw corrupt();
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function syncDirectory(dir: string): Promise<void> {
  // Windows does not expose directory handles through fs.open.
  if (process.platform === "win32") return;
  const file = await open(dir, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function stageAsset(dir: string, name: string, asset: TargetAsset | null): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, name);
  if (asset === null) return;
  if (asset.kind === "skill") {
    const decoded = validateAndDecodeSkillBundle(asset.body as SkillBundle);
    if (!decoded.ok || decoded.name !== name) throw corrupt();
    for (const file of decoded.files) {
      const dest = path.join(target, ...file.rel_path.split("/"));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, file.bytes, { flag: "wx", mode: 0o644, flush: true });
      await syncDirectory(path.dirname(dest));
    }
    return;
  }
  const text = asset.kind === "prompt"
    ? normalizeTextLf(asset.body as string)
    : `${JSON.stringify(asset.body, null, 2)}\n`;
  await writeFile(target, text, { flag: "wx", mode: 0o644, flush: true });
}

export function receiptKind(original: TargetWriteReceiptRow): TargetKind {
  try {
    const intent = JSON.parse(original.intentJson ?? "null") as WriteIntent & { synthesizedAsset?: TargetAsset };
    const kind = intent.kind ?? intent.synthesizedAsset?.kind;
    if (kind === "skill" || kind === "prompt" || kind === "loop") return kind;
  } catch {
    // An old or corrupt record cannot identify a physical binding.
  }
  throw corrupt();
}

export function createTargetJournal(
  db: AdapterDatabase,
  stateDir: string,
  sourceId: string,
  now: () => Date,
  readDigest: (slot: AssetSlot) => Promise<string>,
  project?: HarnessDriver["project"],
  coordinatorDir = stateDir,
) {
  const backupPath = (ref: string) => path.join(stateDir, "target-backups", `${ref}.json`);
  const stageDir = (slot: AssetSlot, id: string) => path.join(slot.root, ".rsi-staging", id);

  async function readBackup(
    slot: AssetSlot,
    original: TargetWriteReceiptRow,
    recovering = false,
  ): Promise<TargetBackupManifest> {
    const { restoreRef, agentId, scope, bindingId } = original;
    if (!/^trst_[0-9a-f]{24}$/.test(restoreRef) || original.sourceId !== sourceId ||
      original.status !== (recovering ? "pending" : "completed") || original.action !== "push" || original.dryRun ||
      original.assetId !== null && original.assetId !== slot.id) throw corrupt();
    const file = backupPath(restoreRef);
    if (!(await statIfPresent(file))?.isFile()) {
      throw new RsiError("backup_not_found", "No saved target for this restore_ref.", { phase: "rollback" });
    }
    try {
      const bytes = await readFile(file, "utf8");
      const manifest = JSON.parse(bytes) as TargetBackupManifest;
      const intent = JSON.parse(original.intentJson!) as WriteIntent;
      if (manifest.restoreRef !== restoreRef || manifest.kind !== slot.kind ||
        manifest.agentId !== agentId || manifest.scope !== scope || manifest.bindingId !== bindingId ||
        manifest.existedBefore !== (original.previousVersion.digest !== "absent") ||
        canonicalize(manifest.previousVersion) !== canonicalize(original.previousVersion) ||
        canonicalize(manifest.appliedVersion) !== canonicalize(original.appliedVersion) ||
        (original.payloadVersion >= 2 && intent.backupSha256 !== hash(bytes))) throw corrupt();
      verifyAsset(manifest.asset, slot.kind, original.previousVersion);
      return manifest;
    } catch {
      throw corrupt();
    }
  }

  function commit(row: TargetWriteReceiptRow, slot: AssetSlot): void {
    db.targets.commitWriteReceipt({
      sourceId, agentId: row.agentId, scope: row.scope, requestId: row.requestId,
      bindingKind: slot.kind, appliedVersion: row.appliedVersion, updatedAt: now().toISOString(),
      ...(row.grantId !== null ? { grantId: row.grantId } : {}),
    });
  }

  function blocked(): RsiError {
    return new RsiError("source_unavailable", "A target write requires manual reconciliation.", {
      phase: "push", retryable: false,
    });
  }

  function assertNoPendingSkill(slot: AssetSlot): void {
    if (slot.kind !== "skill") return;
    const matches = (dir: string, name: string) => assetSlot("skill", dir, name).id === slot.id;
    if (db.skills.pendingPushIntents().some((p) => p.manifest.some((e) => matches(p.skillsDir, e.name))) ||
        db.skills.pendingRollbackIntents().some((p) => p.names.some((n) => matches(p.skillsDir, n)))) {
      throw blocked();
    }
  }

  async function recover(slot: AssetSlot, pending: TargetWriteReceiptRow): Promise<"completed" | "aborted" | null> {
    // Re-read after waiting for another writer's lock.
    const row = db.targets.getReceipt(sourceId, pending.agentId, pending.scope, pending.requestId);
    if (row === null || row.status !== "pending") return null;
    const unboundLegacy = row.payloadVersion === 1 && row.assetId === null;
    if ((!unboundLegacy && row.assetId !== slot.id) || row.intentJson === null || receiptKind(row) !== slot.kind) {
      throw blocked();
    }
    const intent = JSON.parse(row.intentJson) as WriteIntent;
    if (row.payloadVersion !== 1 && !/^tgt-[a-f0-9]{24}$/.test(intent.stageId)) throw blocked();
    assertNoPendingSkill(slot);
    await claimCoordinator(coordinatorDir, slot, row.action);
    // v1 had no staging journal. A crash or disk drift can leave the receipt
    // bound but still pending, so retry by payload version after backfilling.
    if (row.payloadVersion === 1) {
      const legacy = unboundLegacy ? db.targets.bindLegacyReceipt(row, slot.id, slot.kind) : row;
      const disk = await readDigest(slot);
      if (disk === legacy.appliedVersion.digest) {
        commit(legacy, slot);
        return "completed";
      }
      if (disk !== legacy.previousVersion.digest) throw blocked();
      db.targets.abortWriteReceipt(sourceId, row.agentId, row.scope, row.requestId, now().toISOString());
      return "aborted";
    }
    const stage = stageDir(slot, intent.stageId);
    const parked = path.join(stage, "previous", slot.name);
    const staged = path.join(stage, "next", slot.name);
    const before = row.previousVersion.digest;
    const after = row.appliedVersion.digest;
    let disk = await readDigest(slot);
    if (before === after && !intent.noContentChange) throw blocked();
    if (intent.markdownOnly !== undefined) {
      // Atomic SKILL.md replacement has no parked directory. A consumed stage with
      // the old digest is an external revert, not a safe-to-retry interrupted write.
      if (intent.markdownOnly !== true || slot.kind !== "skill" || before === "absent" || after === "absent" ||
          before === after || (await statIfPresent(parked)) !== null || !(await statIfPresent(staged))?.isDirectory()) throw blocked();
      const file = await statIfPresent(path.join(staged, "SKILL.md"));
      if (disk === after) {
        if (file) throw blocked();
        await syncDirectory(path.join(slot.root, slot.name));
      } else {
        if (disk !== before || !file?.isFile() || file.nlink !== 1 ||
            await readDigest({ ...slot, root: path.dirname(staged) }) !== after) throw blocked();
        if (row.action === "push") await readBackup(slot, row, true);
      }
    }
    if (disk === after) {
      // A lost backup cannot yield a successful, restorable receipt. Preserve
      // the parked original and the grant claim until an operator reconciles.
      if (row.action === "push") await readBackup(slot, row, true);
      await syncDirectory(slot.root);
      commit(row, slot);
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      return "completed";
    }
    if (disk === "absent" && before !== "absent" && after !== "absent" && slot.kind === "skill" &&
      (await statIfPresent(parked))?.isDirectory() && (await statIfPresent(staged))?.isDirectory()) {
      const saved = await readInstalledSkillBundle(path.dirname(parked), slot.name, row.action);
      if (saved?.bundle.content_sha256 !== before) throw blocked();
      await rename(parked, path.join(slot.root, slot.name));
      await syncDirectory(slot.root);
      disk = await readDigest(slot);
    }
    if (disk !== before || (await statIfPresent(parked)) !== null ||
      (after !== "absent" && (await statIfPresent(staged)) === null)) throw blocked();
    db.targets.abortWriteReceipt(sourceId, row.agentId, row.scope, row.requestId, now().toISOString());
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    return "aborted";
  }

  async function recoverSlot(slot: AssetSlot, bindingId: string): Promise<void> {
    assertNoPendingSkill(slot);
    for (const row of db.targets.listPendingReceipts({ sourceId })) {
      if (row.assetId === slot.id ||
          (row.assetId === null && row.bindingId === bindingId && receiptKind(row) === slot.kind)) {
        await recover(slot, row);
      }
    }
    db.targets.assertAvailable(slot.id, bindingId);
  }

  async function write(slot: AssetSlot, plan: WritePlan): Promise<WriteReceipt> {
    const { action, agentId, scope, requestId, appliedVersion, previousVersion, dryRun } = plan;
    const bindingId = previousVersion.binding_id;
    const restoreRef = plan.restoreRef ?? (dryRun ? "dry_run" : `trst_${randomBytes(12).toString("hex")}`);
    const stageId = `tgt-${randomBytes(12).toString("hex")}`;
    const stage = stageDir(slot, stageId);
    const next = path.join(stage, "next");
    const noContentChange = previousVersion.digest === appliedVersion.digest;
    const intent: WriteIntent = {
      kind: slot.kind, stageId, noContentChange,
      ...(plan.targetId !== undefined ? { targetId: plan.targetId } : {}),
    };
    const verifyBase = async () => {
      if (await readDigest(slot) !== previousVersion.digest) {
        throw new RsiError("binding_conflict", "The asset changed during staging.", { phase: action });
      }
    };
    verifyAsset(plan.asset, slot.kind, appliedVersion);
    let pending = false;
    let createdStage = false;
    let savedBackup = false;
    try {
      if (!dryRun) {
        await claimCoordinator(coordinatorDir, slot, action);
        if (!noContentChange) {
          await mkdir(stage, { mode: 0o700 });
          createdStage = true;
          await stageAsset(next, slot.name, plan.asset);
          await syncDirectory(next);
          await syncDirectory(stage);
          await syncDirectory(path.dirname(stage));
          if (await readDigest({ ...slot, root: next }) !== appliedVersion.digest) throw corrupt();
        }
        if (action === "push") {
          const asset = plan.previousAsset ?? null;
          verifyAsset(asset, slot.kind, previousVersion);
          const manifest: TargetBackupManifest = {
            restoreRef, agentId, scope, bindingId, kind: slot.kind, previousVersion, appliedVersion,
            asset, existedBefore: asset !== null,
          };
          const file = backupPath(restoreRef);
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          const bytes = JSON.stringify(manifest, null, 2);
          await writeFile(file, bytes, { flag: "wx", mode: 0o600, flush: true });
          savedBackup = true;
          await syncDirectory(path.dirname(file));
          intent.backupSha256 = hash(bytes);
          if (hash(await readFile(file, "utf8")) !== intent.backupSha256) throw corrupt();
        }
      }
      const destination = path.join(slot.root, slot.name);
      if (!dryRun && !project && !noContentChange && slot.kind === "skill" &&
          previousVersion.digest !== "absent" && plan.asset?.kind === "skill") {
        const current = await readInstalledSkillBundle(slot.root, slot.name, action);
        if (current?.bundle.content_sha256 !== previousVersion.digest) {
          throw new RsiError("binding_conflict", "The Skill changed during staging.", { phase: action });
        }
        const desired = validateAndDecodeSkillBundle(plan.asset.body);
        const before = validateAndDecodeSkillBundle(current.bundle);
        if (!desired.ok || !before.ok) throw corrupt();
        const files = new Map(before.files.map(file => [file.rel_path, file.bytes]));
        if (files.has("SKILL.md") && files.size === desired.files.length &&
            desired.files.every(file => file.rel_path === "SKILL.md" ||
              (files.has(file.rel_path) && Buffer.from(file.bytes).equals(files.get(file.rel_path)!)))) {
          intent.markdownOnly = true;
          const live = await lstat(path.join(destination, "SKILL.md"));
          if (!live.isFile() || live.nlink !== 1 || !(await lstat(destination)).isDirectory()) {
            throw new RsiError("binding_conflict", "Unsafe Skill path.", { phase: action });
          }
          await chmod(path.join(next, slot.name, "SKILL.md"), live.mode & 0o777);
        }
      }
      await verifyBase();
      plan.checkAuthorization();
      const createdAt = now().toISOString();
      db.targets.beginWriteReceipt({
        sourceId, agentId, scope, requestId, action, bindingId, previousVersion, appliedVersion,
        payloadSha256: plan.payloadSha256, assetId: slot.id, grantId: plan.grantId, dryRun,
        restoreRef, intentJson: JSON.stringify(intent), usageEvidence: [], createdAt, updatedAt: createdAt,
      });
      pending = !dryRun;
      const row = db.targets.getReceipt(sourceId, agentId, scope, requestId)!;
      if (dryRun) return toWireWriteReceipt(row);
      if (!noContentChange && project) {
        await project.replace(scope, bindingId, previousVersion.digest, plan.asset, action);
        await syncDirectory(path.join(slot.root, slot.name));
      } else if (intent.markdownOnly) {
        // The target lock covers cooperating writers. Rename never removes the live directory.
        await rename(path.join(next, slot.name, "SKILL.md"), path.join(destination, "SKILL.md"));
        await syncDirectory(destination);
      } else if (!noContentChange) {
        if (slot.kind === "skill" && previousVersion.digest !== "absent") {
          const parked = path.join(stage, "previous");
          await mkdir(parked);
          await rename(destination, path.join(parked, slot.name));
          await syncDirectory(parked);
        }
        if (plan.asset !== null) await rename(path.join(next, slot.name), destination);
        await syncDirectory(slot.root);
      }
      if (await readDigest(slot) !== appliedVersion.digest) throw blocked();
      if (action === "push") await readBackup(slot, row, true);
      commit(row, slot);
      savedBackup = false;
      pending = false;
      return toWireWriteReceipt(row);
    } finally {
      // Once an intent exists, leave all evidence in place for recover().
      if (!pending) {
        if (createdStage) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
        if (savedBackup) await rm(backupPath(restoreRef), { force: true }).catch(() => undefined);
      }
    }
  }
  return { readBackup, recover, recoverSlot, write, assertNoPendingSkill };
}
