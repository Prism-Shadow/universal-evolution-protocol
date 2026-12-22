/**
 * The adapter resources. Capabilities come from the driver. A route the driver does not
 * implement still checks the token first, then answers 501.
 */
import { Readable } from "node:stream";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  RsiError,
  type AccessLevel,
  type ConnectionMode,
  type HarnessInfo,
  type RsiErrorPhase,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import type { AdapterDatabase } from "../db.js";
import type { HarnessDriver } from "../drivers/types.js";
import type { SkillEngine } from "../skills/engine.js";
import type { TargetEngine } from "../targets/engine.js";
import {
  errorResponse,
  HttpRefusal,
  inferPhase,
  jsonMediaType,
  refuse,
  SKILLS_PUSH_BODY_LIMIT,
} from "./edge.js";
import { requireControl, type StoredControlToken } from "./gate.js";

type Obj = Record<string, unknown>;

export interface AdapterRoutesOptions {
  driver: HarnessDriver;
  engine: SkillEngine;
  targets?: TargetEngine;
  db: AdapterDatabase;
  sourceId: string;
  projectId?: string;
  agentId?: string;
  connectionModes: readonly ConnectionMode[];
  accessLevel: AccessLevel;
  defaultVisibility: VisibilityMap;
  tokens: readonly StoredControlToken[];
}

export function mountAdapterRoutes(app: Hono, options: AdapterRoutesOptions): void {
  const { driver, engine, db, tokens } = options;

  app.use("/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/v1/project/catalog", requireControl(tokens, { scope: "control:read", phase: "discovery" }),
    rejectBody("discovery"), async c => {
      if (!driver.project) throw unsupported("discovery", "This adapter is not bound to a project.");
      return c.json(await driver.project.catalog({ ...readQuery(c, "discovery", ["cwd", "range", "page"]) }));
    });
  app.get("/v1/project/excerpts", requireControl(tokens, { scope: "project:preview", phase: "pull_traces" }),
    rejectBody("pull_traces"), async c => {
      if (!driver.project) throw unsupported("pull_traces", "This adapter does not provide project previews.");
      const query = readQuery(c, "pull_traces", ["cwd", "range", "page", "session_id"]);
      return c.json({ excerpts: await driver.project.excerpts({ ...query }) });
    });

  app.get(
    "/v1/info",
    requireControl(tokens, { scope: "control:read", phase: "discovery" }),
    rejectBody("discovery"),
    (c) => {
      readQuery(c, "discovery", []);
      return c.json(infoOf(options));
    },
  );

  app.get(
    "/v1/traces",
    requireControl(tokens, { scope: "control:read", phase: "pull_traces" }),
    rejectBody("pull_traces"),
    async (c) => {
      requireCapability(driver.capabilities().traces.list, "pull_traces", "traces.list");
      const args = readQuery(c, "pull_traces", ["agent_id", "workspace", "page", "page_size"]);
      return c.json(await driver.listTraces(args));
    },
  );

  app.get(
    "/v1/traces/:session_id",
    requireControl(tokens, { scope: "control:read", phase: "pull_traces" }),
    rejectBody("pull_traces"),
    async (c) => {
      requireCapability(driver.capabilities().traces.pull, "pull_traces", "traces.pull");
      const args = readQuery(c, "pull_traces", ["agent_id", "include_raw_path"]);
      return c.json(
        await driver.pullTrace(
          { ...args, session_id: c.req.param("session_id") },
          (sessionId, content, metadata) =>
            db.assignRevision(options.sourceId, sessionId, content, metadata),
        ),
      );
    },
  );

  app.get(
    "/v1/skills",
    requireControl(tokens, { scope: "control:read", phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      requireCapability(driver.capabilities().skills.pull, "skills", "skills.pull");
      const body = readQuery(c, "skills", ["agent_id", "names"]);
      const agentId = namedAgent(body.agent_id, options.agentId, "skills");
      const skillsDir = await driver.resolveSkillsDir(agentId, "skills");
      return c.json(await engine.pull(skillsDir, body, agentId));
    },
  );

  app.post(
    "/v1/skill-deployments",
    bodyLimit({
      maxSize: SKILLS_PUSH_BODY_LIMIT,
      onError: (c) =>
        errorResponse(
          c,
          new RsiError("skill_too_large", "The skills.push body exceeds 20 MB.", { phase: "push" }),
        ),
    }),
    requireControl(tokens, { scope: "skills:write", phase: "push" }),
    rejectQuery("push"),
    async (c) => {
      requireLegacyWrite(options, "push");
      const skills = driver.capabilities().skills;
      requireCapability(skills.push, "push", "skills.push");
      if (!skills.writable) {
        throw new RsiError("target_write_denied", "This source's Skills are read-only.", {
          phase: "push",
        });
      }
      const body = await readObjectBody(c, "push");
      const agentId = namedAgent(body.agent_id, options.agentId, "push");
      const skillsDir = await driver.resolveSkillsDir(agentId, "push");
      return c.json(await engine.push(skillsDir, agentId, body));
    },
  );

  app.post(
    "/v1/skill-rollbacks",
    requireControl(tokens, { scope: "skills:write", phase: "rollback" }),
    rejectQuery("rollback"),
    async (c) => {
      requireLegacyWrite(options, "rollback");
      requireCapability(driver.capabilities().skills.rollback, "rollback", "skills.rollback");
      const body = await readObjectBody(c, "rollback");
      const requested = requestedAgent(body.agent_id, options.agentId);
      if (typeof body.agent_id === "string")
        await driver.resolveSkillsDir(body.agent_id, "rollback");
      return c.json(
        await engine.rollback(
          body,
          (agentId) => driver.resolveSkillsDir(agentId, "rollback"),
          requested,
        ),
      );
    },
  );

  app.get(
    "/v1/targets",
    requireControl(tokens, { scope: ["targets:read", "control:read"], phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      if (options.targets === undefined) {
        throw unsupported("skills", "targets.list is not supported.");
      }
      const body = readQuery(c, "skills", ["agent_id", "scope", "kind", "cursor", "limit"]);
      return c.json(await options.targets.list(body, options.agentId));
    },
  );

  app.get(
    "/v1/targets/:target_id",
    requireControl(tokens, { scope: ["targets:read", "control:read"], phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      if (options.targets === undefined) {
        throw unsupported("skills", "targets.pull is not supported.");
      }
      const args = readQuery(c, "skills", ["agent_id", "scope"]);
      return c.json(
        await options.targets.pull({ ...args, target_id: c.req.param("target_id") }, options.agentId),
      );
    },
  );

  app.post(
    "/v1/target-deployments",
    bodyLimit({
      maxSize: SKILLS_PUSH_BODY_LIMIT,
      onError: (c) =>
        errorResponse(
          c,
          new RsiError("skill_too_large", "The targets.push body exceeds 20 MB.", {
            phase: "push",
          }),
        ),
    }),
    requireControl(tokens, { scope: ["targets:write", "skills:write"], phase: "push" }),
    rejectQuery("push"),
    async (c) => {
      if (options.targets === undefined) {
        throw unsupported("push", "targets.push is not supported.");
      }
      requireTargetWrite(c, options.targets, "push");
      const body = await readObjectBody(c, "push");
      requireScopedWrite(c, body, "push");
      return c.json(await options.targets.push(body, options.agentId));
    },
  );

  app.post(
    "/v1/target-rollbacks",
    requireControl(tokens, { scope: ["targets:write", "skills:write"], phase: "rollback" }),
    rejectQuery("rollback"),
    async (c) => {
      if (options.targets === undefined) {
        throw unsupported("rollback", "targets.rollback is not supported.");
      }
      requireTargetWrite(c, options.targets, "rollback");
      const body = await readObjectBody(c, "rollback");
      requireScopedWrite(c, body, "rollback");
      return c.json(await options.targets.rollback(body, options.agentId));
    },
  );

  app.post(
    "/v1/hooks",
    requireControl(tokens, { scope: "hooks:manage", phase: "hook" }),
    rejectQuery("hook"),
    async (c) => {
      if (!driver.capabilities().hooks.install || driver.hooks === undefined) {
        throw unsupported("hook", "Hook installation is not supported.");
      }
      return c.json(await driver.hooks.install(await readObjectBody(c, "hook")));
    },
  );

  app.get(
    "/v1/hooks",
    requireControl(tokens, { scope: "hooks:read", phase: "hook" }),
    rejectBody("hook"),
    async (c) => {
      if (driver.hooks === undefined) throw unsupported("hook", "Hook status is not supported.");
      const { hook_id } = readQuery(c, "hook", ["hook_id"]);
      return c.json(await driver.hooks.status(hook_id));
    },
  );

  app.delete(
    "/v1/hooks/:hook_id",
    requireControl(tokens, { scope: "hooks:manage", phase: "hook" }),
    async (c) => {
      if (!driver.capabilities().hooks.install || driver.hooks === undefined) {
        throw unsupported("hook", "Hook removal is not supported.");
      }
      const { purge_buffer = false } = readQuery(c, "hook", ["purge_buffer"]);
      if ((await readBodyText(c, "hook")).trim() !== "") {
        throw new RsiError("invalid_request", "Use the purge_buffer query parameter.", { phase: "hook" });
      }
      return c.json(await driver.hooks.remove(c.req.param("hook_id"), purge_buffer));
    },
  );

  app.post(
    "/v1/evaluations",
    requireControl(tokens, { scope: "eval:run", phase: "eval" }),
    rejectQuery("eval"),
    async (c) => {
      if (!driver.capabilities().eval.run || driver.evalRun === undefined) {
        throw unsupported("eval", "Remote evaluation is not supported.");
      }
      const result = await driver.evalRun(await readObjectBody(c, "eval"));
      if ("job_id" in result) {
        // Resolve against the POST URL to preserve any reverse-proxy prefix.
        c.header("Location", `evaluations/${encodeURIComponent(result.job_id)}`);
        return c.json(result, 202);
      }
      return c.json(result);
    },
  );

  app.get(
    "/v1/evaluations/:job_id",
    requireControl(tokens, { scope: "eval:run", phase: "eval" }),
    rejectBody("eval"),
    async (c) => {
      if (!driver.capabilities().eval.run || driver.evalJob === undefined) {
        throw unsupported("eval", "Evaluation jobs are not supported.");
      }
      readQuery(c, "eval", []);
      return c.json(await driver.evalJob(c.req.param("job_id")));
    },
  );

  app.all("/v1/*", (c) =>
    refuse(
      c,
      404,
      "invalid_request",
      `No RSI endpoint ${c.req.method} ${c.req.path}.`,
      inferPhase(c.req.path),
    ),
  );
}

export function capabilitiesForSource(driver: HarnessDriver, targets?: TargetEngine) {
  const capabilities = driver.capabilities();
  if (!targets?.strictWrites) return capabilities;
  return {
    ...capabilities,
    skills: { ...capabilities.skills, writable: false, push: false, rollback: false },
  };
}

function infoOf(options: AdapterRoutesOptions): HarnessInfo {
  const { driver } = options;
  return {
    protocol_version: "v1",
    source_id: options.sourceId,
    harness_type: driver.harnessType,
    ...(driver.harnessVersion !== undefined ? { harness_version: driver.harnessVersion } : {}),
    connection_modes: [...options.connectionModes],
    access_level: options.accessLevel,
    capabilities: capabilitiesForSource(driver, options.targets),
    default_visibility: options.defaultVisibility,
    extensions: {
      ...(driver.project ? { project: { version: "1" as const, worktree_id: driver.project.worktreeId } } : {}),
      ...(driver.adapterInfo ? { adapter: driver.adapterInfo } : {}),
      ...(driver.codexCell ? { codex_cell: driver.codexCell } : {}),
      ...(options.projectId !== undefined
        ? { binding: { project_id: options.projectId, agent_id: options.agentId ?? null } }
        : {}),
      ...(options.targets !== undefined ? { targets: options.targets.extensionInfo() } : {}),
    },
  };
}

function requireLegacyWrite(options: AdapterRoutesOptions, phase: "push" | "rollback"): void {
  if (options.targets?.strictWrites) {
    throw new RsiError("target_write_denied", "Strict writes require a Target authorization.", { phase });
  }
}

function requireTargetWrite(c: Context, targets: TargetEngine, phase: "push" | "rollback"): void {
  if (targets.strictWrites && !c.get("targetWriteAllowed")) {
    throw new RsiError("permission_denied", "Strict writes require targets:write.", { phase });
  }
}

function requireScopedWrite(c: Context, body: Obj, phase: "push" | "rollback"): void {
  if (body.scope !== undefined && body.scope !== "default" && !c.get("targetWriteAllowed")) {
    throw new RsiError("permission_denied", "Scoped writes require targets:write.", { phase });
  }
}

function requireCapability(offered: boolean, phase: RsiErrorPhase, method: string): void {
  if (!offered) throw unsupported(phase, `This source does not offer ${method}.`);
}

function unsupported(phase: RsiErrorPhase, message: string): RsiError {
  return new RsiError("unsupported_capability", message, { phase });
}

function namedAgent(requested: unknown, bound: string | undefined, phase: RsiErrorPhase): string {
  if (requested === undefined) {
    if (bound === undefined) {
      throw new RsiError("invalid_request", "agent_id is required.", { phase });
    }
    return bound;
  }
  if (typeof requested !== "string") {
    throw new RsiError("invalid_request", "agent_id is not a valid Agent id.", { phase });
  }
  return requested;
}

function requestedAgent(requested: unknown, bound: string | undefined): string | null {
  if (requested !== undefined) {
    if (typeof requested !== "string") {
      throw new RsiError("invalid_request", "agent_id is not a valid Agent id.", {
        phase: "rollback",
      });
    }
    return requested;
  }
  return bound ?? null;
}

/** Request-body caps: ordinary calls are small; eval carries a whole workspace. */
const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
const LARGE_BODY_LIMIT = 32 * 1024 * 1024;

function bodyLimitFor(phase: RsiErrorPhase): number {
  // Push has its own 20 MiB route middleware; the reader uses the same cap for chunked bodies.
  if (phase === "push") return SKILLS_PUSH_BODY_LIMIT;
  return phase === "eval" ? LARGE_BODY_LIMIT : DEFAULT_BODY_LIMIT;
}

function payloadTooLarge(phase: RsiErrorPhase, limit: number): RsiError {
  return new RsiError(
    "payload_too_large",
    `The request body exceeds the ${limit / (1024 * 1024)} MB limit.`,
    { phase },
  );
}

/**
 * Reads the body while counting bytes. A declared content-length over the phase's limit is
 * refused before any read; otherwise the stream is cut off the moment it passes the limit, so
 * memory stays bounded by the limit rather than by what the client sends.
 */
async function readBodyText(c: Context, phase: RsiErrorPhase): Promise<string> {
  const limit = bodyLimitFor(phase);
  const declared = c.req.header("content-length");
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) throw payloadTooLarge(phase, limit);
  }
  // Fetch omits GET bodies, but @hono/node-server retains the original request stream.
  let body = c.req.raw.body;
  if (
    body === null &&
    c.req.method === "GET" &&
    (Number(declared) > 0 || c.req.header("transfer-encoding") !== undefined) &&
    c.env?.incoming instanceof Readable
  ) {
    body = Readable.toWeb(c.env.incoming);
  }
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw payloadTooLarge(phase, limit);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RsiError) throw error;
    throw new RsiError("invalid_request", "The request body cannot be read.", { phase });
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function readJsonBody(
  c: Context,
  phase: RsiErrorPhase,
): Promise<unknown> {
  const raw = await readBodyText(c, phase);
  if (raw.trim() === "") {
    throw new RsiError("invalid_request", "The request body must be valid JSON.", { phase });
  }
  if (!jsonMediaType(c.req.header("content-type"))) {
    throw new HttpRefusal(415, "invalid_request", "The body must be application/json.", phase);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new RsiError("invalid_request", "The request body must be valid JSON.", { phase });
  }
}

async function readObjectBody(c: Context, phase: RsiErrorPhase): Promise<Obj> {
  const parsed = await readJsonBody(c, phase);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RsiError("invalid_request", "The request body must be a JSON object.", { phase });
  }
  const body = parsed as Obj;
  if (body.protocol_version !== undefined && body.protocol_version !== "v1") {
    throw new RsiError(
      "protocol_version_unsupported",
      `Protocol version ${JSON.stringify(body.protocol_version)} is not supported.`,
      { phase, details: { supported: ["v1"] } },
    );
  }
  return body;
}

interface ResourceQuery {
  cwd?: string;
  range?: string;
  session_id?: string;
  agent_id?: string;
  workspace?: string;
  page?: number;
  page_size?: number;
  include_raw_path?: boolean;
  names?: string[];
  kind?: string;
  scope?: string;
  cursor?: string;
  limit?: number;
  hook_id?: string;
  purge_buffer?: boolean;
}

function rejectBody(phase: RsiErrorPhase): MiddlewareHandler {
  return async (c, next) => {
    if ((await readBodyText(c, phase)).trim() !== "") {
      throw new RsiError("invalid_request", "GET requests do not accept a request body.", { phase });
    }
    await next();
  };
}

/** Decode query values once. A misspelled filter must never turn into an unfiltered read. */
function rejectQuery(phase: RsiErrorPhase): MiddlewareHandler {
  return async (c, next) => {
    readQuery(c, phase, []);
    await next();
  };
}

function readQuery(
  c: Context,
  phase: RsiErrorPhase,
  allowed: readonly (keyof ResourceQuery)[],
): ResourceQuery {
  const params = new URL(c.req.url).searchParams;
  const result: ResourceQuery = {};
  const invalid = () => {
    throw new RsiError("invalid_request", "Invalid or repeated query parameter.", { phase });
  };
  for (const key of params.keys()) {
    if (!allowed.some((field) => field === key)) invalid();
  }
  for (const key of allowed) {
    const values = params.getAll(key);
    const value = values[0];
    if (value === undefined) continue;
    if (key === "names") {
      // Missing selects every Skill. A single empty value selects none.
      if (values.length > 1 && values.includes("")) invalid();
      result.names = value === "" ? [] : values;
      continue;
    }
    if (values.length !== 1) invalid();
    if (key === "page" || key === "page_size" || key === "limit") {
      const n = Number(value);
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(n)) invalid();
      if (key === "page_size" && n > 200) invalid();
      result[key] = n;
    } else if (key === "include_raw_path" || key === "purge_buffer") {
      if (value !== "true" && value !== "false") invalid();
      result[key] = value === "true";
    } else {
      if (!value && key !== "workspace" && key !== "cursor") invalid();
      result[key] = value;
    }
  }
  return result;
}
