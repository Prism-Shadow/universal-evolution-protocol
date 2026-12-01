import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const privateRoot = fileURLToPath(new URL("./.rsi/", import.meta.url));
export function environmentAStorage(env = process.env) {
  const base = env.RSI_ENABLE_DEMO === "1" ? path.join(privateRoot, "demo") : privateRoot;
  const root = path.resolve(env.RSI_ENV_A_SANDBOX || path.join(base, "adapter"));
  const provider = path.resolve(env.RSI_CODEX_SOURCE_HOME || path.join(env.RSI_ENV_A_SANDBOX ? root : base, "provider"));
  return { root, provider };
}

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const identifier = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
export const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const MAX_BODY = 32 * 1024 * 1024;

export class RequestError extends Error {
  constructor(message, status = 400, code = "invalid_request") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RequestError("JSON body exceeds the size limit", 413);
    chunks.push(chunk);
  }
  let value;
  try {
    value = size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new RequestError("Invalid JSON");
  }
  if (!isObject(value)) throw new RequestError("Expected a JSON object");
  return value;
}

export function atomicWrite(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function workspacePath(relative) {
  if (typeof relative !== "string" || !relative || relative.length > 1024 ||
      /[\\\x00-\x1f\x7f]/.test(relative) ||
      relative.split("/").some(part => !part || part === "." || part === "..")) {
    throw new RequestError("Invalid relative file path");
  }
  return relative;
}

export function validateFiles(files = []) {
  if (!Array.isArray(files) || files.length > 1000) throw new RequestError("Invalid workspace_files");
  const seen = new Set();
  let bytes = 0;
  for (const file of files) {
    if (!isObject(file)) throw new RequestError("Invalid file entry");
    const relative = workspacePath(file.rel_path ?? file.path);
    if (relative.split("/").some(part => [".git", ".codex", ".agents", "AGENTS.md", "AGENTS.override.md"].includes(part))) {
      throw new RequestError("Workspace files cannot replace harness configuration");
    }
    if (seen.has(relative) || typeof file.content !== "string" ||
        !["utf8", "base64"].includes(file.encoding ?? "utf8") ||
        (file.encoding === "base64" && Buffer.from(file.content, "base64").toString("base64") !== file.content)) {
      throw new RequestError("Duplicate or invalid file entry");
    }
    bytes += Buffer.byteLength(file.content);
    if (bytes > 8 * 1024 * 1024) throw new RequestError("Workspace files exceed the size limit");
    seen.add(relative);
  }
  for (const relative of seen) {
    const parts = relative.split("/");
    while (parts.length > 1) {
      parts.pop();
      if (seen.has(parts.join("/"))) throw new RequestError("Conflicting workspace paths");
    }
  }
  return files.map(file => ({ rel_path: file.rel_path ?? file.path, encoding: file.encoding ?? "utf8", content: file.content }));
}

export function writeFiles(root, files) {
  for (const file of validateFiles(files)) {
    const target = path.join(root, file.rel_path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, file.encoding);
  }
}

export function collectFiles(root, { strict = false, maxBytes = 8 * 1024 * 1024 } = {}) {
  const seen = [];
  let bytes = 0;
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = workspacePath(dir ? `${dir}/${entry.name}` : entry.name);
      if ([".git", ".codex", ".agents", "AGENTS.md", "AGENTS.override.md"].includes(entry.name)) {
        if (strict) throw new RequestError("Invalid workspace configuration file");
        continue;
      }
      if (entry.isDirectory()) {
        visit(relative);
      } else if (entry.isFile()) {
        const file = path.join(root, relative);
        bytes += fs.statSync(file).size;
        if (bytes > maxBytes || seen.length >= 1000) throw new RequestError("Workspace snapshot exceeds the size limit", 413);
        const buffer = fs.readFileSync(file);
        const decoded = buffer.toString("utf8");
        const encoding = !buffer.includes(0) && Buffer.from(decoded).equals(buffer) ? "utf8" : "base64";
        seen.push({ rel_path: relative, encoding, content: encoding === "utf8" ? decoded : buffer.toString("base64") });
      } else if (strict) {
        throw new RequestError("Workspace inputs must contain ordinary files and directories");
      }
    }
  }
  visit("");
  return seen;
}

// Map only the caller's cell into the child filesystem. The empty root omits
// the repo, sibling cells, credentials of the service, and its local sockets.
export function bubblewrap({ network = false, mounts = [], cwd = "/work", env = {}, inheritEnv = false } = {}) {
  const args = ["--unshare-all", "--die-with-parent", "--new-session"];
  if (!inheritEnv) args.push("--clearenv");
  if (network) args.push("--share-net");
  for (const dir of ["/usr", "/bin", "/lib", "/lib64", "/sbin", "/etc/ssl", "/etc/alternatives",
    "/etc/ld.so.cache", "/etc/localtime", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
    if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  for (const [source, target, writable] of mounts) args.push(writable ? "--bind" : "--ro-bind", source, target);
  for (const [key, value] of Object.entries({ HOME: "/tmp", PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...env })) {
    args.push("--setenv", key, value);
  }
  return [...args, "--chdir", cwd, "--"];
}

let canUseBubblewrap;
export function hasBubblewrap() {
  if (canUseBubblewrap === undefined) {
    canUseBubblewrap = process.platform === "linux" && spawnSync("bwrap",
      [...bubblewrap({ cwd: "/" }), "/bin/true"], { timeout: 2500, stdio: "ignore" }).status === 0;
  }
  return canUseBubblewrap;
}

export function runProcess(command, args, { timeout = 20000, input, env, cwd, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const buffers = { stdout: [], stderr: [] };
    let bytes = 0;
    let stop;
    let processError;
    const timer = setTimeout(() => {
      stop = "timeout";
      child.kill("SIGKILL");
    }, timeout);
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", data => {
        if (stop) return;
        bytes += data.length;
        if (bytes > maxBytes) {
          stop = "output_limit";
          child.kill("SIGKILL");
          return;
        }
        buffers[stream].push(data);
      });
    }
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("error", error => { processError = error.message; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stop, processError, stdout: Buffer.concat(buffers.stdout).toString("utf8"),
        stderr: Buffer.concat(buffers.stderr).toString("utf8") });
    });
  });
}
