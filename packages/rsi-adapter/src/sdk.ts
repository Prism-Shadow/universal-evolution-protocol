/** Pull-only L2 entry point for one custom source. No hooks, evaluation or writes. */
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
  const driver = createTraceDriver(adapter, sourceId);
  const release = acquireAdapterLock(stateDir);
  let db: AdapterDatabase | undefined;
  function dispose() {
    try {
      db?.close();
    } finally {
      release();
    }
  }
  try {
    db = openAdapterDatabase(stateDir);
    const app = createAdapterApp({
      driver,
      engine: createSkillEngine({ db, sourceId, stateDir, harnessType: "custom" }),
      db,
      sourceId,
      connectionModes: ["pull"],
      accessLevel: "gray_box",
      defaultVisibility: driver.defaultVisibility,
      tokens: [controlCredential(token, ["control:read"])],
    });
    const host = "127.0.0.1";
    const listening = await listen(app, host, port);
    let closing: Promise<void> | undefined;
    return {
      url: `http://${host}:${listening.port}`,
      close() {
        driver.close();
        return (closing ??= closeServer(listening.server).finally(dispose));
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
