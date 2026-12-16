// Outside the monorepo import from "@prismshadow/rsi-adapter/sdk".
import { startTraceAdapter } from "../../packages/rsi-adapter/dist/sdk.js";
import { homedir } from "node:os";
import { join } from "node:path";

const timestamp = "2026-01-01T00:00:00.000Z";
const session = {
  session_id: "demo-1",
  status: "completed",
  started_at: timestamp,
  source_updated_at: timestamp,
};

const adapter = {
  id: "example.trace",
  version: "1.0.0",
  visibility: {
    messages: "available",
    tool_calls: "unavailable",
    skill_usage: "unavailable",
    subagents: "unavailable",
    raw_log: "unavailable",
  },
  async list({ page, workspace }) {
    return { sessions: page === 1 && workspace === undefined ? [session] : [], hasMore: false };
  },
  async read(id) {
    if (id !== session.session_id) return null;
    return {
      started_at: timestamp,
      started_at_source: "transcript",
      updated_at: timestamp,
      status: session.status,
      records: [
        { timestamp, type: "model_msg", payload: { type: "text", role: "assistant", text: "Hello UEP" } },
      ],
    };
  },
};

const server = await startTraceAdapter(adapter, {
  sourceId: "example-local",
  token: process.env.TRACE_DEMO_TOKEN,
  stateDir: process.env.TRACE_DEMO_DIR ?? join(homedir(), ".uep", "trace-demo"),
  port: Number(process.env.TRACE_DEMO_PORT ?? 7375),
});
console.log(server.url);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
