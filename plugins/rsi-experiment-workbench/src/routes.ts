import { Hono } from "hono";
import pkg from "../package.json" with { type: "json" };
import {
  isImplementedDriverName,
  parseDriverPreference,
  type DriverPreference,
  type RsiUpOptions,
} from "@prismshadow/rsi-stack";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import type { RsiWorkbenchStack } from "./config.js";

export interface StackUpBody {
  driver?: DriverPreference;
  projectId?: string;
  agentId?: string;
  sourceId?: string;
  l3Port?: number;
  l2Port?: number;
  installHooks?: boolean;
  clientId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDriver(value: unknown): DriverPreference | "invalid" | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return "invalid";
  const parsed = parseDriverPreference(value);
  if (parsed === undefined || (parsed !== "auto" && !isImplementedDriverName(parsed))) {
    return "invalid";
  }
  return parsed;
}

function parsePort(value: unknown): number | "invalid" | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    return "invalid";
  }
  return value;
}

function parseUpBody(
  raw: unknown,
): { ok: true; opts: Partial<RsiUpOptions>; clientId?: string } | { ok: false } {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) return { ok: false };
  const body = (raw ?? {}) as StackUpBody & Record<string, unknown>;
  // Only the page-bound Workbench handler can accept a reviewed inventory.
  if ("confirmedDiscovery" in body || "confirmed" in body || "revision" in body) return { ok: false };
  const driver = parseDriver(body.driver);
  if (driver === "invalid") return { ok: false };
  const l3Port = parsePort(body.l3Port);
  if (l3Port === "invalid") return { ok: false };
  const l2Port = parsePort(body.l2Port);
  if (l2Port === "invalid") return { ok: false };
  if (body.projectId !== undefined && typeof body.projectId !== "string") return { ok: false };
  if (body.agentId !== undefined && typeof body.agentId !== "string") return { ok: false };
  if (body.sourceId !== undefined && typeof body.sourceId !== "string") return { ok: false };
  if (body.installHooks !== undefined && body.installHooks !== false) {
    return { ok: false };
  }
  if (body.clientId !== undefined && typeof body.clientId !== "string") return { ok: false };
  return {
    ok: true,
    ...(typeof body.clientId === "string" && body.clientId.trim() !== ""
      ? { clientId: body.clientId.trim() }
      : {}),
    opts: {
      ...(driver !== undefined ? { driver } : {}),
      ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
      ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
      ...(body.sourceId !== undefined ? { sourceId: body.sourceId } : {}),
      ...(l3Port !== undefined ? { l3Port } : {}),
      ...(l2Port !== undefined ? { l2Port } : {}),
      ...(body.installHooks !== undefined ? { installHooks: body.installHooks } : {}),
    },
  };
}

/** Strips secrets from stack JSON before HTTP responses. */
export function sanitizeStackJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeStackJson(entry));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "discovery" || key === "console_token" || key === "ingest_token" || key === "control_token") continue;
    out[key] = sanitizeStackJson(entry);
  }
  return out;
}

export function createRsiWorkbenchRoutes(stack: RsiWorkbenchStack): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // A saved or remote connection only needs the module running inside Penguin.
  app.get("/version", (c) => c.json({ plugin_version: pkg.version }));

  app.get("/stack/status", async (c) => {
    const status = await stack.status();
    return c.json(sanitizeStackJson({
      ...status,
      plugin_version: pkg.version,
      workbench_notice: stack.workbenchNotice?.(status.l3_url)?.textZh,
    }));
  });

  app.post("/stack/up", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = parseUpBody(body);
    if (!parsed.ok) {
      return c.json({ error: { code: "invalid_body", message: "Invalid stack/up request body." } }, 400);
    }
    if (parsed.clientId) {
      stack.acquireLease?.(parsed.clientId);
    }
    const result = await stack.up(parsed.opts);
    return c.json(sanitizeStackJson(result), result.ok ? 200 : 502);
  });

  app.post("/stack/heartbeat", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    if (!isPlainObject(body) || typeof body.clientId !== "string" || body.clientId.trim() === "") {
      return c.json(
        { error: { code: "invalid_body", message: "clientId is required." } },
        400,
      );
    }
    stack.acquireLease?.(body.clientId.trim());
    return c.json({ ok: true });
  });

  app.post("/stack/release", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    if (isPlainObject(body) && typeof body.clientId === "string" && body.clientId.trim() !== "") {
      stack.releaseLease?.(body.clientId.trim());
    }
    return c.json({ ok: true });
  });

  app.post("/stack/down", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = parseUpBody(body);
    if (!parsed.ok) {
      return c.json(
        { error: { code: "invalid_body", message: "Invalid stack/down request body." } },
        400,
      );
    }
    const result = await stack.down(parsed.opts);
    return c.json(sanitizeStackJson(result), result.ok ? 200 : 502);
  });

  return app;
}
