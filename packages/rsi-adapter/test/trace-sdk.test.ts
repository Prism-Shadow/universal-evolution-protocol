import type { HarnessInfo, TracesPullResponse } from "@prismshadow/rsi-protocol";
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

it("withholds a message-derived title on both the session page and the SDK snapshot", async () => {
  const title = "first private request";
  const driver = createTraceDriver({
    id: "test", version: "1", visibility: { ...visibility, messages: "unavailable" },
    list: async () => ({ sessions: [{ session_id: "s1", status: "completed", started_at: timestamp,
      source_updated_at: timestamp, title }], hasMore: false }),
    read: async () => ({ ...trace(title), title }),
  }, "test-local");
  const page = await driver.listTraces({});
  expect(page.sessions[0]).not.toHaveProperty("title");
  const { snapshot } = await driver.pullTrace({ session_id: "s1" }, () => 1);
  expect(snapshot).not.toHaveProperty("title");
  expect(snapshot.records).toEqual([]);
  expect(JSON.stringify(snapshot)).not.toContain(title);
});

it("keeps a stable snapshot and rejects mislabelled records and gaps before assigning revisions", async () => {
  const data = trace("first");
  const record = Object.assign(data.records[0]!, { raw_path: "/private" });
  data.gaps = [Object.assign({ domain: "raw_log", reason: "policy" } as const, { raw: "private" })];
  const driver = createTraceDriver({
    id: "test", version: "1", visibility, read: async () => data,
    list: async () => ({ sessions: [], hasMore: false }),
  }, "test-local");
  const assign = vi.fn(() => 1);
  const pull = () => driver.pullTrace({ session_id: "s1" }, assign);
  const { snapshot } = await pull();
  Object.assign(record.payload, { text: "changed" });
  expect(snapshot.records[0]).toMatchObject({ payload: { text: "first" } });
  expect(snapshot.records[0]).not.toHaveProperty("raw_path");
  expect(snapshot.gaps).toContainEqual({ domain: "raw_log", reason: "policy" });
  record.type = "event_msg";
  await expect(pull()).rejects.toMatchObject({ code: "source_unavailable" });
  record.type = "model_msg";
  data.gaps = ["bad"] as unknown as TraceData["gaps"];
  await expect(pull()).rejects.toMatchObject({ code: "source_unavailable" });
  expect(assign).toHaveBeenCalledTimes(1);
});

it("shares overlapping pulls and skips revision allocation for oversized or late reads", async () => {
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

  // Even a resolved callback resumes on the next microtask, after close().
  const late = pull();
  driver.close();
  await expect(late).rejects.toMatchObject({ code: "source_unavailable" });
  expect(assign).toHaveBeenCalledTimes(1);
});

it("serves a read-only external source and persists revisions across restarts", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "uep-trace-"));
  const options = { sourceId: "test-local", token: "test-token", stateDir };
  let text = "hello";
  let listed = "s1";
  class Source implements TraceAdapter {
    constructor(readonly id = "example.test") {}
    version = "0.1";
    visibility = { ...visibility, private_setting: true };
    status: TraceData["status"] = "completed";
    updated = timestamp;

    async list({ page, pageSize }: Parameters<TraceAdapter["list"]>[0]) {
      expect([page, pageSize]).toEqual([1, 50]);
      return {
        sessions: [{
          session_id: listed, status: this.status, started_at: timestamp, source_updated_at: this.updated,
        }],
        hasMore: false,
      };
    }

    async read(id: string) {
      return id === "s1" ? { ...trace(text), status: this.status, updated_at: this.updated } : null;
    }
  }
  const adapter = new Source();
  await expect(startTraceAdapter(adapter, { ...options, sourceId: "" })).rejects.toThrow("sourceId");
  await expect(startTraceAdapter(new Source(" "), options)).rejects.toThrow("Adapter id");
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
  const pull = () => request("traces/s1", 200) as Promise<TracesPullResponse>;
  try {
    const retry = { ...options, stateDir: path.join(stateDir, "other") };
    const port = Number(new URL(server.url).port);
    await expect(startTraceAdapter(adapter, { ...retry, port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    const recovered = await startTraceAdapter(adapter, retry);
    await recovered.close();
    expect((await fetch(server.url + "/v1/info")).status).toBe(401);
    adapter.visibility.messages = "unavailable";
    adapter.visibility = { ...adapter.visibility, tool_calls: "available" };
    const info = (await request("info", 200)) as HarnessInfo;
    expect(info.default_visibility).toEqual(visibility);
    expect(info).toMatchObject({
      source_id: "test-local", harness_type: "custom", connection_modes: ["pull"],
      extensions: { adapter: { version: "1", id: "example.test", implementation_version: "0.1" } },
      capabilities: { skills: { pull: false, push: false }, eval: { run: false } },
    });
    await request("traces?page_size=201", 400);
    await request("traces/list", 404, {});
    await request("traces/pull", 404, { session_id: "s1" });
    await request("traces?page=1&page_size=50", 200);
    expect(await request("traces", 200)).toMatchObject({
      sessions: [{ source_id: "test-local", harness_type: "custom", session_id: "s1" }],
    });
    adapter.status = "failed" as TraceData["status"]; // Invalid JS callback output.
    await request("traces", 503);
    await request("traces/s1", 503);
    adapter.status = "completed";
    adapter.updated = "";
    await request("traces", 503);
    await request("traces/s1", 503);
    adapter.updated = timestamp;
    listed = "../bad";
    await request("traces", 503);
    await request("traces/..%2Foops", 400);
    await request("traces/missing", 404);
    for (const route of ["skill-deployments", "target-deployments", "skill-rollbacks", "evaluations", "hooks"]) {
      await request(route, 403, {});
    }
    await request("skills", 501);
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
    server = await startTraceAdapter(new Source(), options);
    expect(await pull()).toEqual(second);
  } finally {
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
