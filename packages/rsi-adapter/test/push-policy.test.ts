import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ConnectionSummary, SessionSnapshot } from "@prismshadow/rsi-protocol";
import { describe, expect, it, vi } from "vitest";
import { FULL_VISIBILITY } from "../src/config.js";
import { staticCapabilities } from "../src/drivers/registry.js";
import type { HarnessDriver } from "../src/drivers/types.js";
import { pushAllSessions, pushPayloadToRsiServer, pushSnapshotToRsiServer } from "../src/push/client.js";
import { createScriptedFetch } from "./helpers/fetch-fake.js";

const binding: ConnectionSummary = {
  harness_type: "opencode",
  capabilities: staticCapabilities("opencode"),
  connection_modes: ["push"],
  access_level: "white_box",
  default_visibility: FULL_VISIBILITY,
};
const time = "2026-12-05T12:00:00Z";
const snapshot: SessionSnapshot = {
  source_id: "source", session_id: "session", harness_type: "opencode",
  started_at: time, updated_at: time, started_at_source: "native", status: "idle",
  visibility: FULL_VISIBILITY, revision: 2, records: [], content_sha256: "", metadata_sha256: "",
};
const destination = { serverUrl: "https://ingest.invalid", ingestToken: "test-only" };
const denied = { code: "permission_denied", phase: "push_traces" };

describe("trace push permissions", () => {
  it("checks the driver and binding before listing or reading any sessions", async () => {
    const fake = createScriptedFetch([]);
    const driver: HarnessDriver = {
      harnessType: "opencode", capabilities: () => binding.capabilities,
      listTraces: vi.fn(), pullTrace: vi.fn(), resolveSkillsDir: vi.fn(),
    };
    const args = { ...destination, fetch: fake.fetch, driver, assignRevision: vi.fn() };
    const disabled = staticCapabilities("opencode");
    disabled.traces.push = false;
    await expect(pushAllSessions({ ...args, driver: { ...driver, capabilities: () => disabled } }))
      .rejects.toMatchObject(denied);
    for (const connection of [
      { ...binding, connection_modes: ["pull"] },
      { ...binding, capabilities: disabled },
      { ...binding, harness_type: "codex" },
      { ...binding, extensions: { project: { version: "1", worktree_id: "local" } } },
    ] satisfies ConnectionSummary[]) {
      await expect(pushAllSessions({ ...args, connection })).rejects.toMatchObject(denied);
    }
    expect(driver.listTraces).not.toHaveBeenCalled();
    expect(driver.pullTrace).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
  });

  it("applies the same restrictions to direct snapshots and deltas, including old metadata", async () => {
    const fake = createScriptedFetch([]);
    const args = { ...destination, fetch: fake.fetch };
    const hidden = { ...FULL_VISIBILITY, messages: "unavailable", subagents: "unknown" } as const;
    const connection = { ...binding, default_visibility: hidden };
    for (const value of [
      snapshot,
      { ...snapshot, visibility: hidden, title: "old title" },
      { ...snapshot, visibility: hidden, parent_session_id: "old parent" },
      { ...snapshot, visibility: { ...hidden, subagents: "partial" as const } },
    ]) {
      await expect(pushSnapshotToRsiServer({ ...args, connection, snapshot: value }))
        .rejects.toMatchObject(denied);
      const { records, ...header } = value;
      await expect(pushPayloadToRsiServer({ ...args, payload: {
        mode: "delta", connection, source_id: header.source_id, base_revision: 1,
        header, append_records: records,
      } })).rejects.toMatchObject(denied);
    }
    await expect(pushSnapshotToRsiServer({
      ...args, connection: { ...binding, connection_modes: ["pull"] }, snapshot,
    })).rejects.toMatchObject(denied);
    expect(fake.requests).toHaveLength(0);
  });

  it("accepts filtered evidence and keeps standalone SDK delivery compatible", async () => {
    const fake = createScriptedFetch([1, 2].map(() => ({
      kind: "json", body: { accepted: "stored", stored_revision: 2 },
    })));
    const args = { ...destination, fetch: fake.fetch };
    const visibility = { ...FULL_VISIBILITY, messages: "unavailable", tool_calls: "partial" } as const;
    await pushSnapshotToRsiServer({ ...args, snapshot: { ...snapshot, visibility },
      connection: { ...binding, default_visibility: visibility } });
    await pushSnapshotToRsiServer({ ...args, snapshot });
    expect(fake.requests).toHaveLength(2);
  });

  it.each(["pull", "project"])("refuses push-once for %s before creating local state", (mode) => {
    const root = mkdtempSync(path.join(tmpdir(), "push-policy-"));
    const state = path.join(root, "state");
    const log = path.join(root, "stderr.txt");
    const stderr = openSync(log, "w");
    try {
      const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
      const result = spawnSync(process.execPath, [
        "--import", "tsx", bin, "push-once", "--driver", "opencode", "--state-dir", state,
        ...(mode === "project" ? ["--managed", "true", "--project-root", root] : []),
      ], {
        cwd: path.dirname(bin),
        env: {
          PATH: process.env.PATH, TMPDIR: root,
          HOME: root, USERPROFILE: root, RSI_ADAPTER_CONNECTION_MODES: mode === "pull" ? "pull" : "push",
          RSI_SERVER_URL: destination.serverUrl, RSI_INGEST_TOKEN: destination.ingestToken,
        },
        stdio: ["ignore", "ignore", stderr], timeout: 20_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(readFileSync(log, "utf8")).toContain("push-once requires a push-enabled, non-project source");
      expect(result.status).toBe(1);
      expect(existsSync(state)).toBe(false);
    } finally {
      closeSync(stderr);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
