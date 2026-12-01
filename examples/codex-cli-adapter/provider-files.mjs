import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// macOS places its system-owned /var and /tmp aliases under /private.
// Normalize only those exact system aliases before checking every component.
function systemPath(directory) {
  const absolute = path.resolve(directory);
  if (process.platform === "darwin") {
    const alias = absolute.match(/^\/(var|tmp)(?:\/|$)/)?.[1];
    if (alias && fs.lstatSync("/" + alias).isSymbolicLink() &&
        path.resolve("/", fs.readlinkSync("/" + alias)) === "/private/" + alias) return "/private" + absolute;
  }
  return absolute;
}

export function privateDirectory(directory) {
  const absolute = systemPath(directory);
  for (const home of [os.homedir(), os.userInfo().homedir]) {
    const personal = path.join(systemPath(home), ".codex");
    if (absolute === personal || absolute.startsWith(personal + path.sep)) throw Error("需要项目专用目录。");
  }
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isDirectory()) throw Error("项目私有目录必须是普通目录，不能使用符号链接。");
  }
  return absolute;
}

export function readProviderFile(directory, name) {
  if (!["auth.json", "config.toml"].includes(name)) throw Error("无效的提供方配置文件名。");
  const file = path.join(privateDirectory(directory), name);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error("Invalid provider file");
    // Revalidate against the descriptor before reading. If an ancestor was
    // replaced between the path check and open, discard the handle.
    if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
      if (fs.readlinkSync("/proc/self/fd/" + fd) !== file) throw Error("Provider file moved");
    } else {
      const current = fs.lstatSync(path.join(privateDirectory(directory), name));
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) throw Error("Provider file moved");
    }
    return fs.readFileSync(fd, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw Error("无法读取项目提供方 " + name + "，需使用普通文件，请检查权限、大小和符号链接。");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
