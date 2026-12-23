import { randomBytes } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import type { ProjectQuery } from "@prismshadow/rsi-protocol";
import { assertConsoleSourceAccess, ConsoleError, requireConsoleAuth, type ConsoleEnv } from "../http/console-auth.js";
import type { ConsoleDeps } from "../http/console-routes.js";
import { isJsonContentType } from "../http/edge.js";
import { hashRsiToken } from "../service/keys.js";
import type { ProjectLifetime } from "./lifecycle.js";
import { projectOperation } from "./operations.js";

interface Access {
  hash: string;
  cwd: string;
  expires: number;
  readOnly: boolean;
}

/** One-use links are exchanged for short-lived, project-only handles. The Console token stays on the host. */
export function mountProjectRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps, project: ProjectLifetime) {
  const { repo, adapterClient, now } = deps;
  const { sourceId, projectId, name } = project.binding;
  const tickets = new Map<string, Access>();
  const sessions = new Map<string, Access>();
  function grant(map: Map<string, Access>, hash: string, cwd: string, ms: number, readOnly: boolean) {
    const value = randomBytes(32).toString("base64url");
    for (const [key, entry] of map) if (entry.expires <= now().getTime()) map.delete(key);
    if (map.size >= 128) map.delete(map.keys().next().value!);
    map.set(hashRsiToken(value), { hash, cwd, readOnly, expires: now().getTime() + ms });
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

  app.post(prefix + "/connect", async c => project.use(async () => {
    const body = await c.req.json().catch(invalid);
    if (typeof body?.ticket !== "string") invalid();
    const key = hashRsiToken(body.ticket);
    const ticket = tickets.get(key);
    tickets.delete(key);
    if (!ticket || ticket.expires <= now().getTime()) {
      throw new ConsoleError(401, "unauthorized", "Open a fresh local Workbench link.");
    }
    return c.json({ access: grant(sessions, ticket.hash, ticket.cwd, 60 * 60_000, ticket.readOnly) });
  }));

  // Serialize only short state transitions. Driver work runs independently of this lock.
  let transition = Promise.resolve();
  app.post(prefix + "/:action", async c => {
    const action = c.req.param("action") ?? "";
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
    const source = repo.getSource(sourceId);
    assertConsoleSourceAccess(auth, source);
    if (auth.projectId !== projectId || (session && ["open", "stop"].includes(action))) {
      throw new ConsoleError(403, "permission_denied", "Not authorized for this project.");
    }
    const body = await c.req.json<Record<string, unknown>>().catch(invalid);
    if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
    const cwd = session?.cwd ?? body.cwd;
    if (typeof cwd !== "string" || !cwd || cwd.length > 4096) invalid();
    const range = body.range ?? "directory";
    if (range !== "tree" && range !== "directory") invalid();
    const query: ProjectQuery = { cwd, range, page: (body.page ?? 1) as number };
    const requirePermission = (permission: string) => {
      if (!auth.scopes.includes(permission)) throw new ConsoleError(403, "permission_denied", "Missing project permission.");
    };
    return project.use(async () => {
      if (action === "open") {
        if (body.read_only !== undefined && typeof body.read_only !== "boolean") invalid();
        return c.json({ ticket: grant(tickets, key, cwd, 90_000, body.read_only === true) });
      }
      if (action === "stop") {
        requirePermission("project:run");
        project.requestStop();
        return c.json({ stopping: true });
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
        const catalog = await adapterClient.projectCatalog(source, query);
        const available = await deps.benchmarks.listBenchmarks(projectId);
        const benchmarks = available.map(b => ({
          id: b.benchmark_id, diagnostic: b.split.diagnostic.length, holdout: b.split.holdout.length,
        }));
        return c.json({ ...status(), ...catalog, benchmarks, runtime: project.runtime,
          ready: project.runtime.ready, diagnostic_policy: deps.experiments.diagnosticPolicy() });
      }
      if (action === "preview") {
        requirePermission("project:preview");
        if (typeof body.session_id !== "string") invalid();
        return c.json(await adapterClient.projectExcerpts(source, query, body.session_id));
      }
      if (["plan", "draft", "start", "review"].includes(action)) requirePermission("project:preview");
      if (["start", "pause", "resume", "cancel"].includes(action)) requirePermission("project:run");
      if (["apply", "rollback"].includes(action)) requirePermission("project:publish");
      const perform = () => projectOperation({ deps, auth, source, query, runtime: project.runtime }, action, body);
      if (!["start", "resume", "cancel", "apply", "rollback"].includes(action)) return c.json(await perform());
      const result = transition.then(async () => {
        // The preceding selection may have taken long enough for a grant to expire or be revoked.
        if (session && (sessions.get(key) !== session || session.expires <= now().getTime())) {
          throw new ConsoleError(401, "unauthorized", "Workbench session expired.");
        }
        await authenticate(c, async () => {});
        const current = c.get("consoleAuth");
        if (current.projectId !== auth.projectId || current.agentId !== auth.agentId ||
            !auth.scopes.every(s => current.scopes.includes(s))) {
          throw new ConsoleError(403, "permission_denied", "Reopen with current permissions.");
        }
        return perform();
      });
      transition = result.then(() => {}, () => {});
      return c.json(await result);
    });
  });
}
