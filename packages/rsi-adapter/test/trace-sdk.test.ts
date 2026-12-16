import type { TracesPullResponse } from "@prismshadow/rsi-protocol";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTraceDriver } from "../src/drivers/trace.js";
import { startTraceAdapter, type TraceAdapter, type TraceData } from "../src/sdk.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const visibility: TraceAdapter["visibility"] = {
  messages: "available",
  tool_calls: "unknown",
  raw_log: "unknown",
  skill_usage: "unavailable",
  subagents: "unavailable",
};

function trace(text: string): TraceData {
  return {
    status: "completed",
    started_at: timestamp,
    started_at_source: "transcript",
    updated_at: timestamp,
    records: [
      { timestamp, type: "model_msg", payload: { type: "text", role: "assistant", text } },
      {
        timestamp, type: "model_msg", origin: ["child"],
        payload: { type: "text", role: "assistant", text: "private" },
      },
      {
        timestamp, type: "model_msg",
        payload: { type: "partial_text", role: "assistant", event_type: "delta", text: "stream" },
      },
      { timestamp, type: "event_msg", payload: { type: "tool_list_ready", tools: [] } },
    ],
  };
}

it("shares overlapping pulls and never allocates a revision for an oversized trace", async () => {
  const read = vi.fn(async () => trace("hello"));
  const driver = createTraceDriver({
    id: "test", version: "1", visibility, read,
    list: async () => ({ sessions: [], hasMore: false }),
  }, "test-local");
  const assign = vi.fn(() => 1);
  const pull = () => driver.pullTrace({ session_id: "s1" }, assign);
  const oversized = trace("large");
  oversized.records = Array(50_001).fill(oversized.records[0]);
  read.mockResolvedValueOnce(oversized);
  await expect(pull()).rejects.toMatchObject({ code: "payload_too_large" });
  expect(assign).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([pull(), pull()]);
  expect(a).toEqual(b);
  expect(read).toHaveBeenCalledTimes(2);
  expect(assign).toHaveBeenCalledTimes(1);
});

it("serves a read-only external source and persists revisions across restarts", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "uep-trace-"));
  const options = { sourceId: "test-local", token: "test-token", stateDir };
  let text = "hello";
  let listed = "s1";
  const adapter: TraceAdapter = {
    id: "example.test",
    version: "0.1",
    visibility,
    async list({ page, pageSize }) {
      expect([page, pageSize]).toEqual([1, 50]);
      return {
        sessions: [{
          session_id: listed, status: "completed", started_at: timestamp, source_updated_at: timestamp,
        }],
        hasMore: false,
      };
    },
    async read(id) {
      return id === "s1" ? trace(text) : null;
    },
  };
  await expect(startTraceAdapter(adapter, { ...options, sourceId: "" })).rejects.toThrow("sourceId");
  await expect(startTraceAdapter({ ...adapter, id: " " }, options)).rejects.toThrow("Adapter id");
  let server = await startTraceAdapter(adapter, options);
  async function request(route: string, status: number, body?: object) {
    const res = await fetch(server.url + "/v1/" + route, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + options.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status, route).toBe(status);
    return res.json();
  }
  const pull = () => request("traces/pull", 200, { session_id: "s1" }) as Promise<TracesPullResponse>;
  try {
    const retry = { ...options, stateDir: path.join(stateDir, "other") };
    const port = Number(new URL(server.url).port);
    await expect(startTraceAdapter(adapter, { ...retry, port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    const recovered = await startTraceAdapter(adapter, retry);
    await recovered.close();
    expect((await fetch(server.url + "/v1/info")).status).toBe(401);
    expect(await request("info", 200)).toMatchObject({
      source_id: "test-local", harness_type: "custom", connection_modes: ["pull"],
      extensions: { adapter: { version: "1", id: "example.test", implementation_version: "0.1" } },
      capabilities: { skills: { pull: false, push: false }, eval: { run: false } },
    });
    await request("traces/list", 400, { page_size: 201 });
    expect(await request("traces/list", 200, {})).toMatchObject({
      sessions: [{ source_id: "test-local", harness_type: "custom", session_id: "s1" }],
    });
    listed = "../bad";
    await request("traces/list", 503, {});
    await request("traces/pull", 400, { session_id: "../oops" });
    await request("traces/pull", 404, { session_id: "missing" });
    for (const route of ["skills/push", "targets/push", "skills/rollback", "eval/run", "hooks"]) {
      await request(route, 403, {});
    }
    await request("skills/pull", 501, {});
    const first = await pull();
    expect(first.snapshot.revision).toBe(1);
    expect(first.snapshot.records).toEqual([expect.objectContaining({
      payload: { type: "text", role: "assistant", text: "hello" },
    })]);
    expect(first.snapshot.gaps).toHaveLength(4);
    expect(await pull()).toEqual(first);
    text = "changed";
    const second = await pull();
    expect(second.snapshot.revision).toBe(2);
    expect(second.snapshot.content_sha256).not.toEqual(first.snapshot.content_sha256);
    await server.close();
    server = await startTraceAdapter(adapter, options);
    expect(await pull()).toEqual(second);
  } finally {
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
