# Read-only Adapter SDK example

Use Node 24 and pnpm 9.15. From the repository root run the following commands in Bash.

```bash
pnpm install --frozen-lockfile
pnpm --filter @prismshadow/rsi-adapter... build
export TRACE_DEMO_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
node examples/trace-adapter/index.mjs &
adapter_pid=$!
```

Wait for the loopback URL, then use the same shell.

```bash
auth="Authorization: Bearer $TRACE_DEMO_TOKEN"
curl -fsS -H "$auth" http://127.0.0.1:7375/v1/info
curl -fsS -H "$auth" --json '{}' http://127.0.0.1:7375/v1/traces/list
curl -fsS -H "$auth" --json '{"session_id":"demo-1"}' http://127.0.0.1:7375/v1/traces/pull
kill "$adapter_pid"
unset TRACE_DEMO_TOKEN auth
```

The source advertises `custom`, pull-only traces and the optional adapter identity. Pulling twice returns the same revision. Set `TRACE_DEMO_DIR` to choose a private persistent directory or `TRACE_DEMO_PORT` to change ports. Never share state directories between sources.

## Connect your own source

Use `import { startTraceAdapter } from "@prismshadow/rsi-adapter/sdk"` with a build containing this export. Replace the [example](index.mjs) callbacks with a paginated list and a lookup by opaque session ID. Return normalized AMSP records and UTC timestamps. Use a recognized payload for each record type. The SDK drops partial messages and child records and rejects mismatched record types before allocating a revision. Restart the adapter to change visibility. Use stable IDs of 1–128 ASCII letters, digits, underscores or hyphens. Supply only data authorized for this source. Visibility filtering cannot redact arbitrary secrets inside messages.

Register the running source in L3 with an authorized `project_id`, the matching `source_id`, `harness_type: "custom"`, `connection_modes: ["pull"]`, endpoint URL, control token and advertised capabilities. L3 must be able to reach the same loopback address. An authorized importer can submit the returned snapshot to `POST /admin/v1/sessions/import` as `{ "mode": "snapshot", "source_id": "example-local", "snapshot": ... }`. Keep admin credentials out of the adapter. Registration does not schedule imports.

The SDK binds to loopback with a read-only token. It does not install hooks, start evaluations, write targets or run a desktop client. The host process remains responsible for trusting and isolating callback code.
