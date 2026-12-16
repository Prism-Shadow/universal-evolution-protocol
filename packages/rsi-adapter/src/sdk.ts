/** Pull-only L2 entry point for one custom source. No hooks, evaluation or writes. */
import { DOMAIN_NAMES, DOMAIN_STATES } from "@prismshadow/rsi-protocol";
import { openAdapterDatabase, type AdapterDatabase } from "./db.js";
import { createTraceDriver, type TraceAdapter } from "./drivers/trace.js";
import { createAdapterApp } from "./http/app.js";
import { controlCredential } from "./http/gate.js";
import { closeServer, listen } from "./http/listen.js";
import { acquireAdapterLock } from "./lock.js";
import { createSkillEngine } from "./skills/engine.js";

export type { TraceAdapter, TraceData, TraceSummary } from "./drivers/trace.js";

export interface TraceAdapterOptions {
  sourceId: string;
  stateDir: string;
  token: string;
  /** Defaults to a free loopback port. */
  port?: number;
}

export async function startTraceAdapter(adapter: TraceAdapter, options: TraceAdapterOptions) {
  const { sourceId, stateDir, token, port = 0 } = options;
  if (typeof adapter.id !== "string" || !adapter.id.trim() ||
      typeof adapter.version !== "string" || !adapter.version.trim()) {
    throw new Error("Adapter id and version are required.");
  }
  if (DOMAIN_NAMES.some((name) => !DOMAIN_STATES.includes(adapter.visibility?.[name]))) {
    throw new Error("Declare visibility for all five trace domains.");
  }
  if (typeof sourceId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sourceId)) {
    throw new Error("Invalid sourceId.");
  }
  if (typeof token !== "string" || !/^[!-~]+$/.test(token)) {
    throw new Error("A nonempty ASCII bearer token is required.");
  }
  if (typeof stateDir !== "string" || !stateDir.trim() || stateDir === ":memory:") {
    throw new Error("A persistent stateDir is required.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
  const release = acquireAdapterLock(stateDir);
  let database: AdapterDatabase | undefined;
  function dispose() {
    try {
      database?.close();
    } finally {
      release();
    }
  }
  try {
    const db = openAdapterDatabase(stateDir);
    database = db;
    const app = createAdapterApp({
      driver: createTraceDriver(adapter, sourceId),
      engine: createSkillEngine({ db, sourceId, stateDir, harnessType: "custom" }),
      db,
      sourceId,
      connectionModes: ["pull"],
      accessLevel: "gray_box",
      defaultVisibility: adapter.visibility,
      tokens: [controlCredential(token, ["control:read"])],
    });
    const host = "127.0.0.1";
    const listening = await listen(app, host, port);
    let closing: Promise<void> | undefined;
    return {
      url: `http://${host}:${listening.port}`,
      close: () => (closing ??= closeServer(listening.server).finally(dispose)),
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
