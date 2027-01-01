import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { WorkbenchResponse } from "@prismshadow/penguin-server/plugin";

// Penguin loads this workbench independently of the npm plugin. Only the
// embedded service can invoke rsi-stack or obtain an absolute path from the OS.
export interface LocalSourceService {
  defaultUpOptions?: () => { serverBin?: string; projectId?: string; agentId?: string; l3Port?: number; managed?: boolean };
  chooseWorkspace?: () => Promise<string | undefined>;
  discoverLocalSources?: (cwd?: string) => Discovery;
  up: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

interface Discovery {
  revision: string;
  sources: Array<{ source_id: string; driver: string; name: string; scope: "global" | "project"; workspace?: string }>;
}

export interface WorkbenchCaller {
  role?: string;
  via?: string;
  userId?: string;
  projectId?: string;
  agentId?: string;
  sessionId?: string;
}

export function ownerPage(caller: WorkbenchCaller | undefined, pageId: string | undefined) {
  if (!pageId || caller?.role !== "owner" || caller.via !== "human" ||
      typeof caller.userId !== "string" || !caller.userId.trim()) return;
  return JSON.stringify([caller.userId, caller.projectId, caller.agentId, caller.sessionId, pageId]);
}

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const error = (status: number, code: string, message: string): WorkbenchResponse =>
  ({ status, body: { error: { code, message } } });
const denied = () => error(403, "permission_denied", "请在已授权的本机 Penguin 工作台中确认来源。");
const changed = () => error(409, "discovery_changed", "本机来源或连接已变更，请刷新清单后重新确认。");

interface Access {
  identity: string;
  binding: string;
  service: LocalSourceService;
  discover: (cwd?: string) => Discovery;
}

/** Check the current local handoff and its own Console session, never a saved or remote connection. */
export async function localSourceAccess(
  service: LocalSourceService | null,
  handoff: string,
  config: { l3_url: string; console_token: string },
  session: unknown,
): Promise<Access | undefined> {
  const options = service?.defaultUpOptions?.();
  if (!service?.discoverLocalSources || !options?.managed ||
      config.l3_url !== `http://127.0.0.1:${options.l3Port}` ||
      !object(session) || !Array.isArray(session.scopes) ||
      !session.scopes.includes("experiment:read") || !session.scopes.includes("sources:manage") ||
      !options.projectId || session.project_id !== options.projectId ||
      (session.agent_id ?? "default_agent") !== (options.agentId ?? "default_agent")) return;
  const stat = await lstat(handoff);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384 ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) return;
  const live: unknown = JSON.parse(await readFile(handoff, "utf8"));
  if (!object(live) || live.version !== 1 || live.l3_url !== config.l3_url ||
      live.console_token !== config.console_token || live.project_id !== session.project_id ||
      (live.agent_id ?? "default_agent") !== (session.agent_id ?? "default_agent")) return;
  const identity = JSON.stringify([config.l3_url, session.project_id, session.agent_id ?? "default_agent"]);
  const binding = createHash("sha256").update(JSON.stringify([identity, config.console_token, session.token_id])).digest("hex");
  return { identity, binding, service, discover: service.discoverLocalSources.bind(service) };
}

// A bridge can outlive a page. Keep the directory and the review with the
// originating page and owner, and consume a review before any async write.
export function localSources() {
  interface Page {
    binding: string;
    service: LocalSourceService;
    expires: number;
    cwd?: string;
    offered?: string;
    connected?: string;
    busy?: boolean;
  }
  const pages = new Map<string, Page>();

  function page(key: string, access: Access) {
    const now = Date.now();
    for (const [id, item] of pages) if (item.expires <= now) pages.delete(id);
    let item = pages.get(key);
    if (!item || item.binding !== access.binding || item.service !== access.service) {
      if (pages.size >= 128) pages.delete(pages.keys().next().value!);
      item = { binding: access.binding, service: access.service, expires: now };
      pages.set(key, item);
    }
    item.expires = now + 30 * 60_000;
    return item;
  }

  function present(access: Access, item: Page): Discovery {
    const { revision, sources } = access.discover(item.cwd);
    // Never forward stack objects, paths, logs or credentials.
    const visible = item.busy || item.connected === revision ? [] : sources.map(
      ({ source_id, driver, name, scope, workspace }) =>
        ({ source_id, driver, name, scope, ...(scope === "project" && workspace && { workspace }) }),
    );
    item.offered = visible.length ? revision : undefined;
    return { revision, sources: visible };
  }

  return {
    forget(key: string) { pages.delete(key); },
    overview(key: string, access: Access) {
      return present(access, page(key, access));
    },
    async choose(key: string, authorize: () => Promise<Access | undefined>): Promise<WorkbenchResponse> {
      const access = await authorize();
      if (!access) {
        pages.delete(key);
        return denied();
      }
      if (!access.service.chooseWorkspace) return error(503, "picker_unavailable", "当前插件未加载目录选择器。");
      const item = page(key, access);
      if (item.busy) return changed();
      item.busy = true;
      try {
        const cwd = await access.service.chooseWorkspace();
        if (!cwd) return { status: 200, body: { cancelled: true, sources: [] } };
        // The chooser can stay open while the page closes or changes Console.
        const current = await authorize();
        if (!current || current.binding !== access.binding || current.service !== access.service ||
            pages.get(key) !== item) return changed();
        item.cwd = cwd;
        item.busy = false;
        item.connected = item.offered = undefined;
        return { status: 200, body: { cancelled: false, sources: [], local_discovery: present(current, item) } };
      } catch {
        return error(502, "workspace_failed", "未能读取所选项目，请检查本机目录权限。");
      } finally {
        item.busy = false;
      }
    },
    async connect(key: string, body: unknown, authorize: (afterProjectUp?: boolean) => Promise<Access | undefined>): Promise<WorkbenchResponse> {
      if (!object(body) || Object.keys(body).length !== 2 || body.confirmed !== true ||
          typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)) {
        return error(400, "invalid_request", "请明确确认当前来源清单。");
      }
      const access = await authorize();
      if (!access) {
        pages.delete(key);
        return denied();
      }
      const item = page(key, access);
      if (item.busy || item.offered !== body.revision) return changed();
      item.busy = true;
      item.offered = undefined;
      try {
        const current = access.discover(item.cwd);
        if (current.revision !== body.revision || !current.sources.length) return changed();
        const result = await access.service.up({
          ...(item.cwd && { cwd: item.cwd }), installHooks: false, confirmedDiscovery: current.revision,
        });
        if (result.code === "discovery_changed" || result.code === "no_sources") return changed();
        if (!Array.isArray(result.connected_sources) || !Array.isArray(result.unavailable_sources)) {
          return error(502, "connection_failed", "未能核实本机连接，请检查工作台和适配器状态。");
        }
        const ids = current.sources.map(s => s.source_id);
        const connected = new Set(result.connected_sources);
        const unavailable = new Set(result.unavailable_sources);
        const connected_sources = ids.filter(id => connected.has(id) && !unavailable.has(id));
        const unavailable_sources = ids.filter(id => !connected.has(id) || unavailable.has(id));
        // The first project connection can issue a Console token with project
        // scopes. Rebind the consumed review only after rechecking this same
        // local project and owner page. No pending authorization carries over.
        if (result.ok === true && item.cwd) {
          const renewed = await authorize(true);
          if (renewed?.identity === access.identity && renewed.service === access.service &&
              pages.get(key) === item) item.binding = renewed.binding;
        }
        if (result.ok === true && !unavailable_sources.length) item.connected = current.revision;
        return { status: 200, body: { ok: result.ok === true, connected_sources, unavailable_sources } };
      } catch {
        return error(502, "connection_failed", "无法连接本机来源，请刷新清单并检查服务状态。");
      } finally {
        item.busy = false;
      }
    },
  };
}
