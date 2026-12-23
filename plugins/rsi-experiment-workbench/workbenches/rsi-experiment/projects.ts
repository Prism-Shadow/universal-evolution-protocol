import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstat, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkbenchResponse } from "@prismshadow/penguin-server/plugin";

type Link = { page: string; port: number; instance: string; access: string; expires: number };
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const error = (status: number, code: string, message: string): WorkbenchResponse =>
  ({ status, body: { error: { code, message } } });

/** The owner-only registry, not a URL supplied by the page, determines the destination. */
async function privateFile(dir: string, name: string) {
  const folder = await lstat(dir);
  const file = path.join(dir, name);
  const entry = await lstat(file);
  if (!folder.isDirectory() || !entry.isFile() || entry.nlink !== 1 || entry.size > 2048 ||
      (process.platform !== "win32" && [folder, entry].some(s => s.uid !== process.getuid!() || (s.mode & 0o077)))) {
    throw new Error("Unsafe project file.");
  }
  const data: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!object(data)) throw new Error("Invalid project file.");
  return data;
}

async function request(link: Link, action: string, body: unknown) {
  const url = "http://127.0.0.1:" + link.port;
  // Same projectServiceProof challenge as the CLI. A reused port must never
  // receive a ticket or a grant from the previous project service.
  const nonce = randomBytes(16).toString("hex");
  const check = await fetch(url + "/healthz", {
    headers: { "x-uep-nonce": nonce }, signal: AbortSignal.timeout(3000), redirect: "error",
  });
  const health: unknown = await check.json();
  const proof = createHmac("sha256", link.instance).update("uep-local/1:rsi-server:" + nonce).digest("hex");
  if (!check.ok || !object(health) || health.service !== "rsi-server" || health.project_instance !== proof) {
    throw new Error("Project instance changed.");
  }
  const res = await fetch(url + "/console/v1/project/" + action, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json", ...(link.access ? { authorization: "Bearer " + link.access } : {}) },
    body: JSON.stringify(body),
  });
  const data: unknown = await res.json();
  if (!object(data)) throw new Error("Invalid project response.");
  return { status: res.status, body: data };
}

async function consume(root: string, code: unknown, page: string) {
  if (typeof code !== "string" || !/^\d{13}-[0-9a-f]{32}$/.test(code) ||
      Number(code.slice(0, 13)) <= Date.now()) throw new Error("Invalid pairing code.");
  const directory = path.join(root, "pairing");
  const name = code + ".json";
  const { project_id, source_id, ticket } = await privateFile(directory, name);
  if (typeof project_id !== "string" || !/^tree_[0-9a-f]{32}$/.test(project_id) ||
      typeof source_id !== "string" || !/^codex-[0-9a-f]{24}$/.test(source_id) ||
      typeof ticket !== "string" || !/^[\w-]{43}$/.test(ticket)) throw new Error("Invalid project invitation.");
  const registry = await privateFile(path.join(root, project_id, source_id), "instance.json");
  const port = registry.server;
  if (typeof registry.id !== "string" || !/^[a-f0-9-]{36}$/.test(registry.id) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid instance.");
  // Exactly one waiter may proceed, even across Penguin agents or processes.
  await unlink(path.join(directory, name));
  const link = { page, port, instance: registry.id, access: "", expires: Date.now() + 3600000 };
  const result = await request(link, "connect", { ticket });
  if (result.status !== 200 || typeof result.body.access !== "string" ||
      !/^[\w-]{43}$/.test(result.body.access)) throw new Error("Expired project invitation.");
  link.access = result.body.access;
  return link;
}

const actions = new Set(["status", "catalog", "preview", "plan", "draft", "start", "show", "review",
  "pause", "resume", "cancel", "apply", "rollback", "disconnect"]);

/** Each workbench instance keeps only its own temporary grants. No access token reaches the webview. */
export function projectConnections(root = path.join(os.homedir(), ".penguin", "rsi-projects")) {
  const links = new Map<string, Link>();
  return async (route: string, method: string, body: unknown, page: string | undefined): Promise<WorkbenchResponse> => {
    if (!page || !/^[0-9a-f]{64}$/.test(page)) return error(403, "permission_denied", "请从 UEP工作台接入项目。");
    for (const [id, link] of links) if (link.expires <= Date.now()) links.delete(id);
    if (route === "/projects" && method === "GET") {
      const projects = await Promise.all([...links].filter(([, link]) => link.page === page).map(async ([id, link]) => {
        try {
          const { status, body: info } = await request(link, "status", {});
          if (status === 200) return { id, project: info.project, cwd: info.cwd, permissions: info.permissions,
            experiments: info.experiments, source_id: info.source_id, online: true };
          if (status === 401 || status === 403) links.delete(id);
        } catch { /* Preserve an offline handle for a transient outage. */ }
        return { id, online: false };
      }));
      return { status: 200, body: { projects } };
    }
    if (method === "POST" && route === "/projects/connect") {
      if (links.size >= 12) return error(409, "limit", "请先断开不再使用的项目。");
      try {
        const link = await consume(root, object(body) && body.code, page);
        const id = randomUUID();
        links.set(id, link);
        return { status: 200, body: { id } };
      } catch {
        return error(400, "invalid_pairing", "接入码无效、已使用或已过期。请从同一台机器的目标目录重新获取。");
      }
    }
    const match = /^\/projects\/([a-f0-9-]{36})\/([a-z]+)$/.exec(route);
    if (!match || method !== "POST" || !actions.has(match[2]!) || !object(body) || "cwd" in body) {
      return error(400, "invalid_request", "无效的项目操作。");
    }
    const id = match[1]!;
    const link = links.get(id);
    if (!link || link.page !== page) return error(401, "unauthorized", "项目连接已失效，请重新接入。");
    const action = match[2]!;
    try {
      if (action === "disconnect") {
        links.delete(id);
        await request(link, action, {}).catch(() => {});
        return { status: 200, body: { disconnected: true } };
      }
      const result = await request(link, action, body);
      if (result.status === 401) links.delete(id);
      return result;
    } catch {
      return error(502, "source_unavailable", "项目暂时离线。操作结果可能尚未确认，请先检查运行记录。");
    }
  };
}
