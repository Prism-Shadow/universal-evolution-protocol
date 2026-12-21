/** Standalone HTTP examples and deployment topologies. */
/** L3 RSI server. Receives `POST /traces/push`. */
export const RSI_SERVER_URL = "http://127.0.0.1:7373/v1";

/** L2 adapter. Serves `GET /info`, traces reads, skills, hooks, and eval. */
export const RSI_ADAPTER_URL = "http://127.0.0.1:7374/v1";

export const RSI_CURL_FLOW = `# 1. Probe L2 adapter capabilities
curl -fsS ${RSI_ADAPTER_URL}/info \\
  -H "Authorization: Bearer $RSI_CONTROL_TOKEN"

# 2. Optional L3 ingest with a complete snapshot request and a source-bound token.
# curl -fsS ${RSI_SERVER_URL}/traces/push \\
#   -H "Authorization: Bearer $RSI_INGEST_TOKEN" \\
#   -H "Content-Type: application/json" --data-binary @snapshot-request.json

# 3. Only after explicit approval, with a verified bundle and skills:write.
# curl -fsS ${RSI_ADAPTER_URL}/skill-deployments \\
#   -H "Authorization: Bearer $RSI_CONTROL_TOKEN" \\
#   -H "Content-Type: application/json" --data-binary @approved-request.json`;

export const RSI_CURL_RESPONSE = `{
  "info": {
    "protocol_version": "v1",
    "source_id": "codex-dev-laptop",
    "harness_type": "codex",
    "access_level": "white_box",
    "connection_modes": ["push", "pull"]
  },
  "traces_push": {
    "accepted": "stored",
    "stored_revision": 12,
    "sync": { "state": "synced", "stored_revision": 12 }
  },
  "skills_push": {
    "backup_id": "bk_20261127_01",
    "applied": ["review-helper"],
    "skipped": [],
    "conflicts": [],
    "bundle_hashes": { "review-helper": "47699a76..." },
    "trust_state": "active"
  }
}`;

export const RSI_TS_ADAPTER = `import { startTraceAdapter } from "@prismshadow/rsi-adapter/sdk";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "/v1";
const timestamp = "2026-01-01T00:00:00.000Z";

async function startRsiAdapter(port = 7374) {
  const token = process.env.RSI_CONTROL_TOKEN;
  if (!token) throw new Error("Set a dedicated RSI_CONTROL_TOKEN");
  const server = await startTraceAdapter({
    id: "example.trace",
    version: "1.0.0",
    visibility: {
      messages: "available", tool_calls: "unavailable",
      skill_usage: "unavailable", subagents: "unavailable", raw_log: "unavailable",
    },
    async list({ page, workspace }) {
      const session = {
        session_id: "demo-1", status: "completed" as const,
        started_at: timestamp, source_updated_at: timestamp,
      };
      return { sessions: page === 1 && workspace === undefined ? [session] : [], hasMore: false };
    },
    async read(id) {
      if (id !== "demo-1") return null;
      return {
        status: "completed", started_at: timestamp,
        started_at_source: "transcript", updated_at: timestamp,
        records: [
          { timestamp, type: "model_msg", payload: { type: "text", role: "assistant", text: "Hello UEP" } },
        ],
      };
    },
  }, { sourceId: "example-local", stateDir: join(homedir(), ".uep", "trace-demo"), token, port });
  console.log(server.url + BASE + "/info");
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
}

await startRsiAdapter();`;

export type TopologyId = "bidirectional" | "outbound_only";

export interface RsiTopologySpec {
  id: TopologyId;
  connectionModes: readonly ("push" | "pull")[];
  bindAddress: string;
}

export const RSI_TOPOLOGIES: readonly RsiTopologySpec[] = [
  {
    id: "bidirectional",
    connectionModes: ["push", "pull"],
    bindAddress: "127.0.0.1:7373 (L3) / 127.0.0.1:7374 (L2)",
  },
  { id: "outbound_only", connectionModes: ["push"], bindAddress: "outbound HTTPS / SSH tunnel" },
];
