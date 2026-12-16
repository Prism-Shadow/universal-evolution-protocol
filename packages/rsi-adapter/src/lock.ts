/**
 * One adapter process per state directory. The lock file records a pid; a pid that is gone is
 * a crashed holder and is taken over. A live pid keeps the directory.
 */
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export function parseAdapterLock(text: string): { pid: number; parentPid?: number } | null {
  const lines = text.trim().split(/\r?\n/);
  const pid = Number(lines[0]?.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const parentRaw = lines[1]?.trim();
  const parentPid = parentRaw !== undefined && parentRaw !== "" ? Number(parentRaw) : undefined;
  return {
    pid,
    ...(parentPid !== undefined && Number.isInteger(parentPid) && parentPid > 0
      ? { parentPid }
      : {}),
  };
}

export function acquireAdapterLock(stateDir: string, parentPid?: number): () => void {
  mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "adapter.lock");
  const lockContent =
    parentPid !== undefined && Number.isInteger(parentPid) && parentPid > 0
      ? `${process.pid}\n${parentPid}\n`
      : `${process.pid}\n`;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, lockContent);
      } finally {
        closeSync(fd);
      }
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        process.off("exit", release);
        let current = "";
        try {
          current = readFileSync(lockPath, "utf8");
        } catch {
          return;
        }
        if (parseAdapterLock(current)?.pid === process.pid) rmSync(lockPath, { force: true });
      };
      process.on("exit", release);
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (lockIsStale(lockPath)) {
        rmSync(lockPath, { force: true });
        continue;
      }
      throw new Error(`An rsi-adapter is already running (${lockPath}).`);
    }
  }
}

function lockIsStale(lockPath: string): boolean {
  let text = "";
  try {
    text = readFileSync(lockPath, "utf8");
  } catch {
    return true;
  }
  const parsed = parseAdapterLock(text);
  if (parsed === null) return true;
  return !pidAlive(parsed.pid);
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
