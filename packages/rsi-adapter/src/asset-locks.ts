/**
 * A slot survives replacement of its contents. Resolve the parent (including
 * symlink aliases) even when the last few directories do not exist yet.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RsiError, type RsiErrorPhase, type TargetKind } from "@prismshadow/rsi-protocol";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export interface AssetSlot {
  id: string;
  kind: TargetKind;
  root: string;
  name: string;
}

function canonicalParent(dir: string): string {
  const absolute = path.resolve(dir);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === absolute) throw error;
    return path.join(canonicalParent(parent), path.basename(absolute));
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Ask the directory itself instead of inferring case sensitivity from the OS.
// Preserve existing ids/owners for the exact spelling. A spelling reservation
// survives the gap between renames and arbitrates simultaneous first creates.
function requireExactEntry(dir: string, name: string): void {
  if (lstatSync(path.join(dir, name), { throwIfNoEntry: false }) && !readdirSync(dir).includes(name)) {
    throw new RsiError("invalid_request", "Use the exact physical binding spelling.", { phase: "skills" });
  }
}

function reservation(kind: TargetKind, name: string): string {
  return `.slot-${kind}-${name}`;
}

export function assetSlot(kind: TargetKind, dir: string, name: string): AssetSlot {
  if (name === "" || name === "." || name === ".." || /[/\\\0]/.test(name)) {
    throw new RsiError("invalid_request", "Invalid physical binding name.", { phase: "skills" });
  }
  const root = canonicalParent(dir);
  requireExactEntry(root, name);
  requireExactEntry(path.join(root, ".rsi-staging"), reservation(kind, name));
  const id = digest(`${kind}\0${root}\0${name}`);
  return { kind, root, name, id };
}

/**
 * Only one local coordinator may write a directory slot. The marker contains
 * no paths or secrets. Keep it on the asset volume so another state directory
 * or host sees the ownership mismatch before touching any asset. A host that
 * allows uncoordinated direct writes must disable automatic publication.
 */
export async function claimCoordinator(
  stateDir: string,
  slot: AssetSlot,
  phase: RsiErrorPhase,
): Promise<void> {
  const staging = path.join(slot.root, ".rsi-staging");
  await mkdir(staging, { recursive: true });
  if (!(await lstat(staging)).isDirectory() || (await realpath(staging)) !== staging) {
    throw new RsiError("target_write_denied", "Unsafe staging directory.", { phase });
  }
  const spelling = reservation(slot.kind, slot.name);
  requireExactEntry(slot.root, slot.name);
  try {
    await writeFile(path.join(staging, spelling), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    requireExactEntry(staging, spelling);
  }
  const marker = path.join(staging, `.owner-${digest(`${slot.kind}\0${slot.name}`)}`);
  const owner = digest(`${hostname()}\0${canonicalParent(stateDir)}\0${slot.id}`);
  try {
    await writeFile(marker, owner, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await lstat(marker)).isFile() || (await readFile(marker, "utf8")) !== owner) {
      throw new RsiError("target_write_denied", "Another coordinator owns this asset.", { phase });
    }
  }
}

// SQLite releases the OS lock on process exit. Never unlink a lock file or
// guess whether a PID is stale. Contenders wait asynchronously, including
// contenders running in the same Node event loop.
async function acquire(file: string, phase: RsiErrorPhase): Promise<DatabaseSync> {
  const db = new sqlite.DatabaseSync(file);
  const deadline = Date.now() + 15_000;
  try {
    for (;;) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        return db;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (Date.now() >= deadline) {
          throw new RsiError("source_unavailable", "This asset is busy.", { phase, retryable: true });
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function withAssetLocks<T>(
  stateDir: string,
  slots: readonly AssetSlot[],
  phase: RsiErrorPhase,
  work: () => Promise<T>,
): Promise<T> {
  const directory = path.join(stateDir, "locks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const held: DatabaseSync[] = [];
  try {
    for (const id of [...new Set(slots.map((slot) => slot.id))].sort()) {
      held.push(await acquire(path.join(directory, `${id}.sqlite`), phase));
    }
    return await work();
  } finally {
    for (const db of held.reverse()) db.close();
  }
}
