import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SkillBundleRawFile } from "@prismshadow/rsi-protocol";
import { ConsoleError } from "../http/console-auth.js";

type Backup = {
  projectId: string;
  ref: string;
  name: string;
  generation: number;
  files: readonly SkillBundleRawFile[];
};

async function privateEntry(file: string, dir: boolean) {
  const stat = await lstat(file);
  if ((dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid!()))) {
    throw new Error("Unexpected backup entry");
  }
  return stat;
}

// Verify the complete tree, including extra files. Never follow a link in an old backup.
async function verify(folder: string, files: Backup["files"]) {
  const tree = new Map<string, Set<string>>();
  for (const file of files) {
    let parent = folder;
    for (const entry of file.rel_path.split("/")) {
      if (!tree.has(parent)) tree.set(parent, new Set());
      tree.get(parent)!.add(entry);
      parent = path.join(parent, entry);
    }
  }
  for (const [directory, expected] of tree) {
    await privateEntry(directory, true);
    const names = await readdir(directory);
    if (names.length !== expected.size || names.some(name => !expected.has(name))) throw new Error("Backup changed");
  }
  for (const file of files) {
    const dest = path.join(folder, file.rel_path);
    const stat = await privateEntry(dest, false);
    if (stat.size !== file.bytes.byteLength || !(await readFile(dest)).equals(file.bytes)) throw new Error("Backup changed");
  }
}

// Input is the already decoded, digest-checked Skill. No destination is supplied by the caller.
export async function saveSkillBackup(dataDir: string | undefined, backup: Backup): Promise<string> {
  try {
    if (!dataDir) throw new Error("No persistent data directory");
    const root = path.join(await realpath(dataDir), "skill-backups");
    await mkdir(root, { recursive: true, mode: 0o700 });
    await privateEntry(root, true);
    const key = createHash("sha256").update(JSON.stringify([backup.projectId, backup.ref])).digest("hex").slice(0, 24);
    const dest = path.join(root, `${backup.name.slice(0, 64)}-v${backup.generation}-${key}`);
    const exists = () => lstat(dest).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (!await exists()) {
      const staging = await mkdtemp(path.join(root, ".writing-"));
      try {
        for (const file of backup.files) {
          const target = path.join(staging, file.rel_path);
          if (!target.startsWith(staging + path.sep) || (process.platform === "win32" &&
              file.rel_path.split("/").some(part => /:|[. ]$/.test(part)))) throw new Error("Invalid path");
          await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, file.bytes, { mode: 0o600, flag: "wx", flush: true });
        }
        await verify(staging, backup.files);
        try {
          await rename(staging, dest);
          return path.join(dest, "SKILL.md");
        } catch (err) {
          if (!await exists()) throw err; // Another confirmation may have published the same version.
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    await verify(dest, backup.files);
    return path.join(dest, "SKILL.md");
  } catch {
    throw new ConsoleError(500, "backup_failed", "无法保存或核实 Skill 备份。请检查工作台数据目录下的 skill-backups、写入权限和磁盘空间。");
  }
}
