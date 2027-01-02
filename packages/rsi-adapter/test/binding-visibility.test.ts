import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOMAIN_NAMES, type VisibilityMap } from "@prismshadow/rsi-protocol";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { startRsiAdapter } from "../src/server.js";

const selected: VisibilityMap = {
  messages: "unavailable", tool_calls: "partial", skill_usage: "unknown",
  subagents: "available", raw_log: "unavailable",
};
const binding = { source_id: "pi-local", driver: "pi", control_token: "fixture-token" };
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "uep-bind-visibility-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function writeBindings(entries: unknown) {
  const file = path.join(dir, "sources.json");
  writeFileSync(file, JSON.stringify(entries), { mode: 0o600 });
  return file;
}

describe.each(["inline", "file"])("%s JSON visibility", (format) => {
  function read(entries: unknown, visibility?: VisibilityMap) {
    const env = format === "file"
      ? { RSI_ADAPTER_BINDINGS_FILE: writeBindings(entries) }
      : { RSI_ADAPTER_BINDINGS: JSON.stringify(entries) };
    return resolveConfig({ stateDir: path.join(dir, "state"), visibility }, env).bindings!;
  }

  it("keeps the base policy for omitted fields and honors a complete map on each source", () => {
    const other = { source_id: "other", driver: "pi", control_token: "other-token" };
    expect(read([binding])[0]?.visibility).toEqual(FULL_VISIBILITY);
    expect(read([binding], selected)[0]?.visibility).toEqual(selected);
    const pair = read({ bindings: [{ ...binding, visibility: selected }, other] });
    expect(pair.map((row) => row.visibility)).toEqual([selected, FULL_VISIBILITY]);
    for (const key of ["visibility", "default_visibility", "defaultVisibility"]) {
      const mapped = read({ "pi-local": { ...binding, [key]: selected } });
      expect(mapped[0]?.visibility).toEqual(selected);
    }
  });

  it("rejects malformed, ambiguous or misplaced declarations without printing their values", () => {
    for (const field of ["visibility", "default_visibility", "defaultVisibility"]) {
      for (const value of [null, [], false, "available", { ...selected, extra: "unknown" }]) {
        expect(() => read([{ ...binding, [field]: value }])).toThrow(/visibility/i);
      }
      expect(() => read({ bindings: [binding], [field]: selected })).toThrow(/each binding/);
    }
    for (const domain of DOMAIN_NAMES) {
      for (const state of [null, undefined, true, "private-invalid-value"]) {
        const invalid = () => read([{ ...binding, visibility: { ...selected, [domain]: state } }]);
        expect(invalid).toThrow(new RegExp("visibility\\." + domain));
        expect(invalid).not.toThrow(/private-invalid-value|fixture-token/);
      }
    }
    expect(() => read([{ ...binding, visibility: null, default_visibility: FULL_VISIBILITY }]))
      .toThrow(/only one visibility/);
    expect(() => read([{ ...binding, defaultVisibility: selected, default_visibility: FULL_VISIBILITY }]))
      .toThrow(/only one visibility/);
  });
});

it("uses a reloaded file policy for both discovery and reads of an existing session", async () => {
  const sessions = path.join(dir, "sessions", "work");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(path.join(sessions, "sample.jsonl"), [
    { type: "session", version: 3, id: "sample", cwd: dir },
    { type: "message", id: "m", parentId: null, message: { role: "user", content: "Private request" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const source = { ...binding, pi_agent_dir: dir, control_scopes: ["control:read"] };
  const adapter = await startRsiAdapter({
    host: "127.0.0.1", port: 0, stateDir: path.join(dir, "state"), harnessVersion: "1.0.0",
    bindingsFile: writeBindings([source]), isolation: { docker: false, bubblewrap: false, backend: null },
  });
  const get = async (endpoint: string) => {
    const response = await fetch(adapter.url + "/v1/" + endpoint, {
      headers: { authorization: "Bearer " + source.control_token },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    expect(JSON.stringify(await get("traces/sample"))).toContain("Private request");
    writeBindings({ bindings: [{ ...source, default_visibility: selected }] });
    expect(await get("info")).toMatchObject({ source_id: source.source_id, default_visibility: selected });
    expect(JSON.stringify(await get("traces"))).not.toContain("workspace");
    const data = await get("traces/sample");
    expect(data).toMatchObject({ snapshot: { visibility: { messages: "unavailable", raw_log: "unavailable" } } });
    expect(JSON.stringify(data)).not.toMatch(/Private request|workspace/);
  } finally { await adapter.close(); }
});
