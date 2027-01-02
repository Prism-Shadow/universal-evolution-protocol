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
import { domainVisible, visibleTraceItem } from "../drivers/trace-visibility.js";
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
import {
  extractBearerSecret,
  hashControlToken,
  matchStoredToken,
  type StoredControlToken,
} from "./gate.js";

type Obj = Record<string, unknown>;

export interface AdapterRouteBinding {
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
  managed?: boolean;
}

export interface AdapterRoutesOptions extends AdapterRouteBinding {
  bindings?: readonly AdapterRouteBinding[];
  getBindings?: () => Promise<readonly AdapterRouteBinding[]> | readonly AdapterRouteBinding[];
  projectInstance?: string;
}

export function assertDisjointRouteBindings(bindings: readonly AdapterRouteBinding[]): void {
  const ownerByHash = new Map<string, string>();
  for (const binding of bindings) {
    for (const tok of binding.tokens) {
      const prev = ownerByHash.get(tok.tokenHash);
      if (prev !== undefined && prev !== binding.sourceId) {
        throw new Error(
          `Control token hash is shared across multiple bindings (${prev} and ${binding.sourceId}).`,
        );
      }
      ownerByHash.set(tok.tokenHash, binding.sourceId);
    }
  }
}

export async function resolveBoundRouteBinding(
  options: AdapterRoutesOptions,
  authHeader: string | undefined,
): Promise<{ binding: AdapterRouteBinding; token: StoredControlToken } | null> {
  const secret = extractBearerSecret(authHeader);
  if (secret === null) return null;
  const presented = hashControlToken(secret);
  const list = options.getBindings
    ? await options.getBindings()
    : options.bindings && options.bindings.length > 0
      ? options.bindings
      : [options];
  let matchedBinding: AdapterRouteBinding | undefined;
  let matchedToken: StoredControlToken | undefined;
  for (const binding of list) {
    const hit = matchStoredToken(presented, binding.tokens);
    if (hit !== undefined) {
      matchedBinding = binding;
      matchedToken = hit;
    }
  }
  if (matchedBinding === undefined || matchedToken === undefined) return null;
  return { binding: matchedBinding, token: matchedToken };
}

function requireBindingControl(
  options: AdapterRoutesOptions,
  opts: { scope: string | readonly string[]; phase: RsiErrorPhase },
): MiddlewareHandler {
  const allowedScopes = typeof opts.scope === "string" ? [opts.scope] : opts.scope;
  const primaryScope = allowedScopes[0] ?? "control:read";
  const unauthorized = () =>
    new RsiError("unauthorized", "A valid Bearer token is required.", { phase: opts.phase });
  return async (c, next) => {
    const resolved = await resolveBoundRouteBinding(options, c.req.header("authorization"));
    if (resolved === null) throw unauthorized();
    const { binding, token } = resolved;
    if (!allowedScopes.some((s) => token.scopes.includes(s))) {
      throw new RsiError("permission_denied", `The token lacks the ${primaryScope} scope.`, {
        phase: opts.phase,
      });
    }
    c.set("routeBinding", binding);
    c.set("targetWriteAllowed", token.scopes.includes("targets:write"));
    await next();
  };
}

function activeBinding(c: Context, fallback: AdapterRoutesOptions): AdapterRouteBinding {
  return (c.get("routeBinding") as AdapterRouteBinding | undefined) ?? fallback;
}

export function mountAdapterRoutes(app: Hono, options: AdapterRoutesOptions): void {
  if (options.bindings && options.bindings.length > 0) {
    assertDisjointRouteBindings(options.bindings);
  }

  app.use("/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get(
    "/v1/project/catalog",
    requireBindingControl(options, { scope: "control:read", phase: "discovery" }),
    rejectBody("discovery"),
    async (c) => {
      const { driver } = activeBinding(c, options);
      if (!driver.project) {
        throw unsupported("discovery", "This adapter is not bound to a project.");
      }
      return c.json(
        await driver.project.catalog({ ...readQuery(c, "discovery", ["cwd", "range", "page"]) }),
      );
    },
  );

  app.get(
    "/v1/project/excerpts",
    requireBindingControl(options, { scope: "project:preview", phase: "pull_traces" }),
    rejectBody("pull_traces"),
    async (c) => {
      const { driver, defaultVisibility } = activeBinding(c, options);
      if (!driver.project) {
        throw unsupported("pull_traces", "This adapter does not provide project previews.");
      }
      if (!domainVisible(defaultVisibility, "messages")) {
        throw new RsiError("permission_denied", "This source does not expose messages.", {
          phase: "pull_traces",
        });
      }
      const query = readQuery(c, "pull_traces", ["cwd", "range", "page", "session_id"]);
      return c.json({ excerpts: await driver.project.excerpts({ ...query }) });
    },
  );

  app.get(
    "/v1/info",
    requireBindingControl(options, { scope: "control:read", phase: "discovery" }),
    rejectBody("discovery"),
    async (c) => {
      readQuery(c, "discovery", []);
      return c.json(await infoOf(activeBinding(c, options)));
    },
  );

  app.get(
    "/v1/traces",
    requireBindingControl(options, { scope: "control:read", phase: "pull_traces" }),
    rejectBody("pull_traces"),
    async (c) => {
      const { driver, defaultVisibility } = activeBinding(c, options);
      requireCapability(driver.capabilities().traces.list, "pull_traces", "traces.list");
      const args = readQuery(c, "pull_traces", ["agent_id", "workspace", "page", "page_size"]);
      const page = await driver.listTraces(args);
      return c.json({
        ...page,
        sessions: page.sessions.map((item) => visibleTraceItem(item, defaultVisibility)),
      });
    },
  );

  app.get(
    "/v1/traces/:session_id",
    requireBindingControl(options, { scope: "control:read", phase: "pull_traces" }),
    rejectBody("pull_traces"),
    async (c) => {
      const binding = activeBinding(c, options);
      const { driver, db } = binding;
      requireCapability(driver.capabilities().traces.pull, "pull_traces", "traces.pull");
      const args = readQuery(c, "pull_traces", ["agent_id", "include_raw_path", "preview"]);
      if (args.preview !== undefined) {
        if (!args.preview) {
          throw new RsiError("invalid_request", "preview must be 1 or true when specified.", {
            phase: "pull_traces",
          });
        }
        if (!driver.supportsPreviewPull) {
          throw unsupported(
            "pull_traces",
            "This source does not offer side-effect-free trace preview.",
          );
        }
      }
      return c.json(
        await driver.pullTrace(
          { ...args, session_id: c.req.param("session_id") },
          args.preview
            ? () => 1
            : (sessionId, content, metadata) =>
                db.assignRevision(binding.sourceId, sessionId, content, metadata),
        ),
      );
    },
  );

  app.get(
    "/v1/skills",
    requireBindingControl(options, { scope: "control:read", phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      const binding = activeBinding(c, options);
      const { driver, engine } = binding;
      requireCapability(driver.capabilities().skills.pull, "skills", "skills.pull");
      const body = readQuery(c, "skills", ["agent_id", "names"]);
      const agentId = namedAgent(body.agent_id, binding.agentId, "skills");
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
    requireBindingControl(options, { scope: "skills:write", phase: "push" }),
    rejectQuery("push"),
    async (c) => {
      const binding = activeBinding(c, options);
      const { driver, engine } = binding;
      requireLegacyWrite(binding, "push");
      const skills = driver.capabilities().skills;
      requireCapability(skills.push, "push", "skills.push");
      if (!skills.writable) {
        throw new RsiError("target_write_denied", "This source's Skills are read-only.", {
          phase: "push",
        });
      }
      const body = await readObjectBody(c, "push");
      const agentId = namedAgent(body.agent_id, binding.agentId, "push");
      const skillsDir = await driver.resolveSkillsDir(agentId, "push");
      return c.json(await engine.push(skillsDir, agentId, body));
    },
  );

  app.post(
    "/v1/skill-rollbacks",
    requireBindingControl(options, { scope: "skills:write", phase: "rollback" }),
    rejectQuery("rollback"),
    async (c) => {
      const binding = activeBinding(c, options);
      const { driver, engine } = binding;
      requireLegacyWrite(binding, "rollback");
      requireCapability(driver.capabilities().skills.rollback, "rollback", "skills.rollback");
      const body = await readObjectBody(c, "rollback");
      const requested = requestedAgent(body.agent_id, binding.agentId);
      if (typeof body.agent_id === "string") {
        await driver.resolveSkillsDir(body.agent_id, "rollback");
      }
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
    requireBindingControl(options, { scope: ["targets:read", "control:read"], phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      const binding = activeBinding(c, options);
      if (binding.targets === undefined) {
        throw unsupported("skills", "targets.list is not supported.");
      }
      const body = readQuery(c, "skills", ["agent_id", "scope", "kind", "cursor", "limit"]);
      return c.json(await binding.targets.list(body, binding.agentId));
    },
  );

  app.get(
    "/v1/targets/:target_id",
    requireBindingControl(options, { scope: ["targets:read", "control:read"], phase: "skills" }),
    rejectBody("skills"),
    async (c) => {
      const binding = activeBinding(c, options);
      if (binding.targets === undefined) {
        throw unsupported("skills", "targets.pull is not supported.");
      }
      const args = readQuery(c, "skills", ["agent_id", "scope"]);
      return c.json(
        await binding.targets.pull(
          { ...args, target_id: c.req.param("target_id") },
          binding.agentId,
        ),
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
    requireBindingControl(options, { scope: ["targets:write", "skills:write"], phase: "push" }),
    rejectQuery("push"),
    async (c) => {
      const binding = activeBinding(c, options);
      if (binding.targets === undefined) {
        throw unsupported("push", "targets.push is not supported.");
      }
      requireTargetWrite(c, binding.targets, "push");
      const body = await readObjectBody(c, "push");
      requireScopedWrite(c, body, "push");
      return c.json(await binding.targets.push(body, binding.agentId));
    },
  );

  app.post(
    "/v1/target-rollbacks",
    requireBindingControl(options, {
      scope: ["targets:write", "skills:write"],
      phase: "rollback",
    }),
    rejectQuery("rollback"),
    async (c) => {
      const binding = activeBinding(c, options);
      if (binding.targets === undefined) {
        throw unsupported("rollback", "targets.rollback is not supported.");
      }
      requireTargetWrite(c, binding.targets, "rollback");
      const body = await readObjectBody(c, "rollback");
      requireScopedWrite(c, body, "rollback");
      return c.json(await binding.targets.rollback(body, binding.agentId));
    },
  );

  app.post(
    "/v1/hooks",
    requireBindingControl(options, { scope: "hooks:manage", phase: "hook" }),
    rejectQuery("hook"),
    async (c) => {
      const { driver } = activeBinding(c, options);
      if (!driver.capabilities().hooks.install || driver.hooks === undefined) {
        throw unsupported("hook", "Hook installation is not supported.");
      }
      return c.json(await driver.hooks.install(await readObjectBody(c, "hook")));
    },
  );

  app.get(
    "/v1/hooks",
    requireBindingControl(options, { scope: "hooks:read", phase: "hook" }),
    rejectBody("hook"),
    async (c) => {
      const { driver } = activeBinding(c, options);
      if (driver.hooks === undefined) throw unsupported("hook", "Hook status is not supported.");
      const { hook_id } = readQuery(c, "hook", ["hook_id"]);
      return c.json(await driver.hooks.status(hook_id));
    },
  );

  app.delete(
    "/v1/hooks/:hook_id",
    requireBindingControl(options, { scope: "hooks:manage", phase: "hook" }),
    async (c) => {
      const { driver } = activeBinding(c, options);
      if (!driver.capabilities().hooks.install || driver.hooks === undefined) {
        throw unsupported("hook", "Hook removal is not supported.");
      }
      const { purge_buffer = false } = readQuery(c, "hook", ["purge_buffer"]);
      if ((await readBodyText(c, "hook")).trim() !== "") {
        throw new RsiError("invalid_request", "Use the purge_buffer query parameter.", {
          phase: "hook",
        });
      }
      return c.json(await driver.hooks.remove(c.req.param("hook_id"), purge_buffer));
    },
  );

  app.post(
    "/v1/evaluations",
    requireBindingControl(options, { scope: "eval:run", phase: "eval" }),
    rejectQuery("eval"),
    async (c) => {
      const { driver } = activeBinding(c, options);
      if (!driver.capabilities().eval.run || driver.evalRun === undefined) {
        throw unsupported("eval", "Remote evaluation is not supported.");
      }
      const result = await driver.evalRun(await readObjectBody(c, "eval"));
      if ("job_id" in result) {
        c.header("Location", `evaluations/${encodeURIComponent(result.job_id)}`);
        return c.json(result, 202);
      }
      return c.json(result);
    },
  );

  app.get(
    "/v1/evaluations/:job_id",
    requireBindingControl(options, { scope: "eval:run", phase: "eval" }),
    rejectBody("eval"),
    async (c) => {
      const { driver } = activeBinding(c, options);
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

/** Optional version probes share this budget so /v1/info can still return identity. */
export const INFO_HARNESS_VERSION_BUDGET_MS = 2_000;

const versionProbes = new WeakMap<object, Promise<string | undefined>>();

function probeHarnessVersion(driver: HarnessDriver): Promise<string | undefined> | undefined {
  if (!("ensureHarnessVersion" in driver) ||
      typeof (driver as { ensureHarnessVersion?: unknown }).ensureHarnessVersion !== "function") {
    return undefined;
  }
  const current = versionProbes.get(driver);
  if (current !== undefined) return current;
  const pending = (driver as { ensureHarnessVersion: () => Promise<string | undefined> })
    .ensureHarnessVersion()
    .catch(() => undefined)
    .finally(() => {
      if (versionProbes.get(driver) === pending) versionProbes.delete(driver);
    });
  versionProbes.set(driver, pending);
  return pending;
}

async function waitForHarnessVersion(driver: HarnessDriver): Promise<void> {
  if (driver.harnessVersion !== undefined) return;
  const pending = probeHarnessVersion(driver);
  if (pending === undefined) return;
  await Promise.race([
    pending.then(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, INFO_HARNESS_VERSION_BUDGET_MS);
      void pending.finally(() => clearTimeout(timer));
    }),
  ]);
}

async function infoOf(options: AdapterRouteBinding): Promise<HarnessInfo> {
  const { driver } = options;
  let student: NonNullable<HarnessInfo["extensions"]>["student_runtime"];
  try {
    student = await driver.studentRuntime?.();
  } catch {
    student = undefined;
  }
  try {
    await waitForHarnessVersion(driver);
  } catch {
    // Discovery must not fail because a CLI probe timed out.
  }
  const capabilities = capabilitiesForSource(driver, options.targets);
  // Managed pull-only global bindings have no background capture. Permit
  // the same read-only, on-demand trace preview as worktree bindings.
  const workbenchPreview =
    options.managed === true &&
    (!!driver.project || (options.connectionModes.length === 1 && options.connectionModes[0] === "pull" &&
      driver.backgroundDiscovery === false)) &&
    driver.supportsPreviewPull === true &&
    capabilities.traces.pull === true;
  return {
    protocol_version: "v1",
    source_id: options.sourceId,
    harness_type: driver.harnessType,
    ...(driver.harnessVersion !== undefined ? { harness_version: driver.harnessVersion } : {}),
    connection_modes: [...options.connectionModes],
    access_level: options.accessLevel,
    capabilities,
    default_visibility: options.defaultVisibility,
    extensions: {
      ...(driver.project
        ? { project: { version: "1" as const, worktree_id: driver.project.worktreeId } }
        : {}),
      ...(workbenchPreview ? { workbench_preview: true } : {}),
      ...(driver.adapterInfo ? { adapter: driver.adapterInfo } : {}),
      ...(student ? { student_runtime: student } : {}),
      student_runtime_status: student ? "configured" : "unresolved",
      ...(!student || driver.harnessVersion === undefined
        ? {
            runtime_gaps: [
              ...(!student
                ? [{ field: "student_runtime" as const, reason: "unreported" as const }]
                : []),
              ...(driver.harnessVersion === undefined
                ? [{ field: "harness_version" as const, reason: "unreported" as const }]
                : []),
            ],
          }
        : {}),
      ...(driver.codexCell ? { codex_cell: driver.codexCell } : {}),
      ...(options.projectId !== undefined
        ? { binding: { project_id: options.projectId, agent_id: options.agentId ?? null } }
        : {}),
      ...(options.targets !== undefined ? { targets: options.targets.extensionInfo() } : {}),
    } as HarnessInfo["extensions"],
  };
}

function requireLegacyWrite(options: AdapterRouteBinding, phase: "push" | "rollback"): void {
  if (options.targets?.strictWrites) {
    throw new RsiError("target_write_denied", "Strict writes require a Target authorization.", {
      phase,
    });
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

async function readBodyText(c: Context, phase: RsiErrorPhase): Promise<string> {
  const limit = bodyLimitFor(phase);
  const declared = c.req.header("content-length");
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) throw payloadTooLarge(phase, limit);
  }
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

async function readJsonBody(c: Context, phase: RsiErrorPhase): Promise<unknown> {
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
  preview?: boolean;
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
      throw new RsiError("invalid_request", "GET requests do not accept a request body.", {
        phase,
      });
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
    } else if (key === "preview") {
      if (value === "1" || value === "true") result.preview = true;
      else if (value === "0" || value === "false") result.preview = false;
      else invalid();
    } else {
      if (!value && key !== "workspace" && key !== "cursor") invalid();
      result[key] = value;
    }
  }
  return result;
}
