import { randomBytes } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import type { ProjectQuery } from "@prismshadow/rsi-protocol";
import { getBoundAdapterInfo } from "../client/adapter-client.js";
import { assertConsoleSourceAccess, ConsoleError, requireConsoleAuth, type ConsoleEnv } from "../http/console-auth.js";
import type { ConsoleDeps } from "../http/console-routes.js";
import { isJsonContentType } from "../http/edge.js";
import { hashRsiToken } from "../service/keys.js";
import { projectPlan } from "./evaluation.js";
import type { ProjectLifetime } from "./lifecycle.js";
import { projectOperation } from "./operations.js";

interface Access {
  hash: string;
  cwd: string;
  projectId: string;
  sourceId: string;
  name: string;
  worktreeId?: string;
  expires: number;
  readOnly: boolean;
}

/** One-use links are exchanged for short-lived, project-only handles. The Console token stays on the host. */
export function mountProjectRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps, project?: ProjectLifetime) {
  const runtime = project?.runtime ?? deps.projectRuntime;
  if (!runtime) return;
  const { repo, adapterClient, now } = deps;
  const tickets = new Map<string, Access>();
  const sessions = new Map<string, Access>();
  const use = <T>(work: () => Promise<T>) => project ? project.use(work) : work();
  function grant(
    map: Map<string, Access>, hash: string, cwd: string, projectId: string,
    sourceId: string, name: string, worktreeId: string | undefined, ms: number, readOnly: boolean,
  ) {
    const value = randomBytes(32).toString("base64url");
    for (const [key, entry] of map) if (entry.expires <= now().getTime()) map.delete(key);
    if (map.size >= 128) map.delete(map.keys().next().value!);
    map.set(hashRsiToken(value), { hash, cwd, projectId, sourceId, name, worktreeId, readOnly, expires: now().getTime() + ms });
    return value;
  }
  function invalid(): never { throw new ConsoleError(400, "invalid_request", "Invalid project request."); }
  const prefix = "/project";
  app.use(prefix + "/*", bodyLimit({ maxSize: 512 * 1024 }), async (c, next) => {
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("origin");
    const host = c.req.header("host");
    if (!isJsonContentType(c.req.header("content-type")) ||
        (origin && (!host || !/^127\.0\.0\.1:\d+$/.test(host) || origin !== "http://" + host))) invalid();
    await next();
  });

  app.post(prefix + "/connect", async c => use(async () => {
    const body = await c.req.json().catch(invalid);
    if (typeof body?.ticket !== "string") invalid();
    const key = hashRsiToken(body.ticket);
    const ticket = tickets.get(key);
    tickets.delete(key);
    if (!ticket || ticket.expires <= now().getTime()) {
      throw new ConsoleError(401, "unauthorized", "Open a fresh local Workbench link.");
    }
    return c.json({
      access: grant(
        sessions, ticket.hash, ticket.cwd, ticket.projectId, ticket.sourceId,
        ticket.name, ticket.worktreeId, 60 * 60_000, ticket.readOnly,
      ),
    });
  }));

  app.post(prefix + "/:action", async c => {
    const rawAction = c.req.param("action") ?? "";
    const action = rawAction === "save" || rawAction === "save_plan" ? "save-plan" : rawAction;
    const key = hashRsiToken(c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
    const session = sessions.get(key);
    if (session && session.expires <= now().getTime()) {
      sessions.delete(key);
      throw new ConsoleError(401, "unauthorized", "Workbench session expired.");
    }
    const authenticate = requireConsoleAuth({
      findTokenByHash: hash => repo.findTokenByHash(session?.hash ?? hash),
      touchToken: (id, at) => repo.touchToken(id, at), now,
    }, { scope: "experiment:read" });
    await authenticate(c, async () => {});
    const auth = c.get("consoleAuth");
    if (session?.readOnly) auth.scopes = ["experiment:read"];
    if (!session && !auth.scopes.includes("project:preview")) {
      throw new ConsoleError(403, "permission_denied", "Not authorized for this project.");
    }
    const projectId = project?.binding.projectId ?? session?.projectId ?? auth.projectId;
    if (auth.projectId !== projectId || (session && ["open", "stop"].includes(action))) {
      throw new ConsoleError(403, "permission_denied", "Not authorized for this project.");
    }
    const body = await c.req.json<Record<string, unknown>>().catch(invalid);
    if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
    let sourceId = project?.binding.sourceId ?? session?.sourceId;
    if (sourceId) {
      if (body.source_id !== undefined && body.source_id !== sourceId) {
        throw new ConsoleError(403, "permission_denied", "Not authorized for this project.");
      }
    } else if (typeof body.source_id === "string" && body.source_id.trim()) {
      sourceId = body.source_id.trim();
    } else if (typeof body.exp_id === "string") {
      sourceId = repo.getExperiment(body.exp_id)?.sourceId ?? "";
    } else {
      const candidates = repo.listSources({ projectId, ...(auth.agentId !== null ? { agentId: auth.agentId } : {}) });
      if (candidates.length !== 1) {
        throw new ConsoleError(403, "permission_denied", "Not authorized for this project.");
      }
      sourceId = candidates[0]!.sourceId;
    }
    const source = repo.getSource(sourceId);
    assertConsoleSourceAccess(auth, source);
    const cwd = session?.cwd ?? body.cwd;
    if (typeof cwd !== "string" || !cwd || cwd.length > 4096) invalid();
    const name = project?.binding.name ?? session?.name ??
      (typeof body.project === "string" && body.project.trim() ? body.project.trim() : source.sourceId);
    const range = body.range ?? "directory";
    if (range !== "tree" && range !== "directory") invalid();
    const query: ProjectQuery = { cwd, range, page: (body.page ?? 1) as number };
    const requirePermission = (permission: string) => {
      if (!auth.scopes.includes(permission)) throw new ConsoleError(403, "permission_denied", "Missing project permission.");
    };
    const verifyWorktree = async () => {
      if (typeof adapterClient.getInfo !== "function") return project?.binding.projectId ?? session?.worktreeId;
      const info = await getBoundAdapterInfo(adapterClient, source);
      const worktreeId = info.extensions?.project?.worktree_id;
      if (typeof worktreeId !== "string" || !worktreeId.trim() ||
          (project && worktreeId !== project.binding.projectId) ||
          (session?.worktreeId && worktreeId !== session.worktreeId)) {
        throw new ConsoleError(409, "binding_conflict", "Project adapter identity changed.");
      }
      return worktreeId;
    };
    return use(async () => {
      if (action === "open") {
        if (body.read_only !== undefined && typeof body.read_only !== "boolean") invalid();
        const worktreeId = project ? project.binding.projectId : await verifyWorktree();
        return c.json({
          ticket: grant(tickets, key, cwd, projectId, sourceId, name, worktreeId, 90_000, body.read_only === true),
        });
      }
      if (action === "stop") {
        requirePermission("project:run");
        const lifetime = project ?? deps.lifetime;
        const stopping = lifetime ? lifetime.requestStop(sourceId) : false;
        return c.json({ stopping });
      }
      if (action === "disconnect" && session) {
        sessions.delete(key);
        return c.json({ disconnected: true });
      }
      const status = () => ({
        online: true, project: name, cwd, source_id: sourceId, project_id: projectId,
        experiments: deps.experiments.listExperiments(auth, { sourceId, cwd }),
        permissions: auth.scopes.filter(s => s.startsWith("project:")),
      });
      if (action === "status") return c.json(status());
      if (action === "catalog") {
        await verifyWorktree();
        const catalog = await adapterClient.projectCatalog(source, query);
        const available = await deps.benchmarks.listBenchmarks(projectId);
        const benchmarks = available.map(b => ({
          id: b.benchmark_id, diagnostic: b.split.diagnostic.length, holdout: b.split.holdout.length,
        }));
        return c.json({ ...status(), ...catalog, benchmarks, runtime,
          ready: runtime.ready, diagnostic_policy: deps.experiments.diagnosticPolicy(),
          experiment_algorithms: deps.experiments.listAlgorithms() });
      }
      if (action === "preview") {
        requirePermission("project:preview");
        if (typeof body.session_id !== "string") invalid();
        await verifyWorktree();
        return c.json(await adapterClient.projectExcerpts(source, query, body.session_id));
      }
      if (["plan", "draft", "save-plan", "start", "review"].includes(action)) requirePermission("project:preview");
      if (["start", "pause", "resume", "cancel"].includes(action)) requirePermission("project:run");
      if (["apply", "rollback"].includes(action)) requirePermission("project:publish");
      if (session?.worktreeId && typeof body.exp_id === "string") {
        const exp = repo.getExperiment(body.exp_id);
        const saved = exp && projectPlan(exp);
        if (saved?.worktreeId && saved.worktreeId !== session.worktreeId) {
          throw new ConsoleError(409, "binding_conflict", "Project adapter identity changed.");
        }
      }
      const checkSession = () => {
        if (session && (sessions.get(key) !== session || session.expires <= now().getTime())) {
          throw new ConsoleError(401, "unauthorized", "Workbench session expired.");
        }
      };
      return c.json(await projectOperation({ deps, auth, source, query, runtime, checkSession }, action, body));
    });
  });
}
