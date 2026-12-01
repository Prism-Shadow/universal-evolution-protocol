import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { runProcess } from "./runtime.mjs";
import { responsesProvider } from "./responses-provider.mjs";

export const image = process.env.RSI_ENV_A_DOCKER_IMAGE || "rsi-codex-cell:0.144.1";
const socket = process.env.RSI_DOCKER_SOCKET || "/var/run/docker.sock";
const host = ["--host", `unix://${socket}`];
const restrictions = ["--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only", "--pids-limit=192", "--memory=1536m", "--cpus=2"];
const binary = "/usr/local/bin/codex";
const bind = (source, target) => `type=bind,"source=${source.replaceAll('"', '""')}",target=${target}`;
export function inspectDockerRuntime() {
  if (!path.isAbsolute(socket)) throw new Error("RSI_DOCKER_SOCKET must be an absolute local socket path");
  const snapshot = spawnSync("docker", [...host, "image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8", timeout: 5000 });
  const id = snapshot.stdout?.trim();
  if (snapshot.status !== 0 || !/^sha256:[a-f0-9]{64}$/.test(id)) return null;
  const result = spawnSync("docker", [...host, "run", "--rm", "--pull=never", ...restrictions,
    "--user=65532:65532", "--entrypoint", binary, id, "--version"], { encoding: "utf8", timeout: 8000 });
  return result.status === 0 && /^codex-cli [\w.-]+$/.test(result.stdout.trim()) ? { version: result.stdout.trim(), id } : null;
}

// Only the model transport is reconfigured in the cell. The operator's
// provider credentials, headers and upstream address stay in the Adapter.
export function dockerModel(configText, readAuth) {
  const config = parse(configText);
  const provider = config.model_provider || "openai";
  const { endpoint, headers } = responsesProvider(config, readAuth, process.env, { strict: true });
  // This container policy grants no operator files to shell tools. Codex's
  // Landlock workspace policy protects writes and its seccomp policy blocks IP.
  // Both run within the independent, networkless Docker namespace.
  delete config.permissions;
  delete config.default_permissions;
  config.model_provider = provider === "openai" ? "rsi_docker_openai" : provider;
  config.model_providers = { [config.model_provider]: { name: "RSI isolated model transport", base_url: "http://127.0.0.1:18443/v1", wire_api: "responses", supports_websockets: false } };
  config.sandbox_mode = "workspace-write";
  config.sandbox_workspace_write = { network_access: false };
  config.features.use_legacy_landlock = true;
  config.shell_environment_policy.set = { PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: "/tmp" };
  return { content: stringify(config), endpoint, headers };
}

export async function runDockerCell({ work, cellHome, args, options, model, runtime }) {
  const name = `rsi-cell-${randomUUID()}`;
  const uid = process.getuid();
  const relayUid = uid === 65532 ? 65531 : 65532;
  // A writable bind never includes a parent directory, grader, other cell,
  // source checkout or operator home. Use --mount so missing sources fail.
  // Codex 0.144 protects these names in every writable root. Materialize the
  // read-only mountpoints so its Landlock and workspace policies agree.
  const metadataMounts = ["/work", "/tmp"].flatMap(root => [".git", ".codex", ".agents"].flatMap(dir =>
    ["--tmpfs", `${root}/${dir}:ro,nosuid,nodev,noexec,size=64k`]));
  const run = spawn("docker", [...host, "run", "--rm", "--pull=never", "-i", "--name", name, "--cidfile", path.join(path.dirname(work), "container.id"), ...restrictions,
    "--label", "org.rsi.role=environment-a", "--user", `${relayUid}:${relayUid}`, "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m,mode=1777",
    "--mount", bind(work, "/work"), "--mount", bind(cellHome, "/rsi/home"),
    ...metadataMounts, runtime.id],
  { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let stderr = "";
  run.stderr.on("data", b => { stderr = (stderr + b).slice(-640); });
  run.stdin.on("error", () => {});
  const send = async frame => {
    if (run.stdin.destroyed || run.stdin.writableEnded) throw new Error("Docker model channel closed");
    await new Promise((resolve, reject) => run.stdin.write(JSON.stringify(frame) + "\n", err => err ? reject(err) : resolve()));
  };
  const ready = Promise.withResolvers();
  const startupTimer = setTimeout(() => ready.reject(new Error("Docker model channel startup timed out")), 12000);
  run.once("error", ready.reject);
  const stopped = new Promise(resolve => run.once("close", () => { ready.reject(new Error(`Docker cell failed to start: ${stderr || name}`)); resolve(); }));
  async function forward(frame) {
    if (frame.type === "ready") return ready.resolve();
    if (frame.type === "cancel") return pending.get(frame.id)?.abort();
    if (frame.type !== "request" || typeof frame.body !== "string" || frame.body.length > 45 * 1024 * 1024 || pending.size >= 8) return;
    const controller = new AbortController();
    pending.set(frame.id, controller);
    let headSent = false;
    try {
      const body = Buffer.from(frame.body, "base64");
      const headers = new Headers(model.headers);
      for (const key of ["content-encoding", "user-agent", "originator", "openai-beta", "version", "session_id", "x-client-request-id"]) {
        if (typeof frame.headers?.[key] === "string" && !headers.has(key)) headers.set(key, frame.headers[key]);
      }
      const response = await fetch(model.endpoint, { method: "POST", headers, body, redirect: "error", signal: controller.signal });
      await send({ id: frame.id, type: "head", status: response.status, contentType: response.headers.get("content-type") || "application/json" });
      headSent = true;
      for await (const data of response.body ?? []) await send({ id: frame.id, type: "data", body: Buffer.from(data).toString("base64") });
    } catch {
      if (!headSent && !controller.signal.aborted) await send({ id: frame.id, type: "head", status: 502, contentType: "application/json" }).catch(() => {});
    } finally {
      pending.delete(frame.id);
      await send({ id: frame.id, type: "end" }).catch(() => {});
    }
  }
  const output = readline.createInterface({ input: run.stdout });
  output.on("line", line => { try { void forward(JSON.parse(line)).catch(() => {}); } catch {} });
  try {
    await ready.promise;
    const exec = [...host, "exec", "-i", "--user", `${uid}:${process.getgid()}`, "--workdir", "/work",
      "-e", "HOME=/tmp", "-e", "TMPDIR=/tmp", "-e", "SHELL=/bin/bash", "-e", "CODEX_HOME=/rsi/home", name, binary];
    const check = await runProcess("docker", [...exec, "sandbox", "-P", ":workspace", "-C", "/work", "--", "/usr/local/bin/node", "/opt/rsi/check-tools.mjs"], { timeout: 8000 });
    if (check.code !== 0) throw new Error(`Docker CLI tool isolation check failed: ${check.stderr.trim().slice(-420) || check.stop || check.code}`);
    return await runProcess("docker", [...exec, ...args], options);
  } finally {
    clearTimeout(startupTimer);
    for (const ctl of pending.values()) ctl.abort();
    const removed = await runProcess("docker", [...host, "rm", "-f", name], { timeout: 8000 });
    run.stdin.end();
    run.kill();
    await stopped;
    if (removed.code !== 0 && !removed.stderr.includes("No such container")) throw new Error(`Could not remove task container ${name}: ${removed.stderr.trim()}`);
  }
}
