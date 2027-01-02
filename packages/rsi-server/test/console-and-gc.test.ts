/**
 * Enterprise console authorization, multi-tenant isolation, audit logs, and TTL revision GC:
 * - Given a minted console token, its secret starts with rsi_con_, its default scopes exclude
 *   sources:manage, skills:override, and tokens:manage, and it cannot authenticate to /v1/traces/push.
 * - Given console tokens scoped to project or (project, agent), reads and writes in another
 *   project or another agent are denied (404/403), and sources:manage gates PUT/DELETE /sources.
 * - Given control_token supplied via admin or console source registration, the ciphertext is stored
 *   encrypted at rest in SQLite and never echoed back in responses (only has_control_token: true).
 * - Given source, token, and console operations, rsi_audit_log records actor, token_id, and action.
 * - GET /console/v1/session advertises the external algorithm catalog and no internal stages.
 * - Given 1,000 expired old revisions plus latest and pinned revisions, runRevisionGcOnce purges all
 *   expired unpinned revisions and deletes unreferenced blobs within < 1,000 ms while preserving
 *   every latest and pinned revision.
 * - Given startRsiServer with master.key creation, runGcNow() runs cleanly and close() stops timers.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ProjectLifetime } from "../src/project/lifecycle.js";
import { runRevisionGcOnce } from "../src/service/gc.js";
import { DEFAULT_WORKBENCH_CONSOLE_SCOPES } from "../src/service/keys.js";
import { startRsiServer } from "../src/server.js";
import {
  ADMIN,
  admin,
  NOW,
  openStack,
  push,
  recordsOf,
  sealedHeader,
  snapshotPush,
} from "./helpers.js";

function bearerHeaders(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

describe("console tokens, multi-tenant isolation, and audit logs", () => {
  const stacks: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.close();
  });

  it("treats a historical null Agent as default_agent without opening another Agent", async () => {
    const stack = await openStack();
    stacks.push(stack);
    expect((await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id: "legacy-src", project_id: "p1", agent_id: null, harness_type: "codex",
        connection_modes: ["push"],
      }),
    })).status).toBe(201);
    stack.repo.upsertExperiment({
      expId: "exp-legacy", projectId: "p1", sourceId: "legacy-src", agentId: null,
      benchmarkId: "bench", benchmarkContentSha256: "a".repeat(64), skillName: "demo",
      targetKind: "skill", targetId: "skill:demo", bindingId: "demo", scope: "default",
      operation: "bind_artifact", evalEnvironment: "target_harness", runsPerCase: 2,
      runtime: { provider: "custom", model_id: "m", thinking: "medium" },
      gatePolicy: "score_strict", splitLocked: false, currentRound: 1, status: "draft",
      state: {}, etag: "e", createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
    });
    expect((await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id: "legacy-src", project_id: "p1", agent_id: "default_agent", harness_type: "codex",
        connection_modes: ["push"],
      }),
    })).status).toBe(200);
    expect(stack.repo.getSource("legacy-src")?.agentId).toBe("default_agent");
    expect(stack.repo.getExperiment("exp-legacy")?.agentId).toBe("default_agent");

    const tokenRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: "p1", agent_id: "default_agent", name: "local",
        scopes: ["experiment:read", "sources:manage"],
      }),
    });
    const token = ((await tokenRes.json()) as { secret: string }).secret;
    const listed = await stack.app.request("/console/v1/experiments", { headers: bearerHeaders(token) });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain("exp-legacy");
    const detail = await stack.app.request("/console/v1/experiments/exp-legacy", { headers: bearerHeaders(token) });
    expect(detail.status).not.toBe(409);
    expect(detail.status).not.toBe(403);

    const other = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", agent_id: "special", name: "other", scopes: ["experiment:read"] }),
    });
    const otherToken = ((await other.json()) as { secret: string }).secret;
    expect((await stack.app.request("/console/v1/experiments/exp-legacy", {
      headers: bearerHeaders(otherToken),
    })).status).toBe(403);
  });

  it("isolates console vs ingest tokens, project/agent tenants, and sources:manage scopes", async () => {
    const stack = await openStack();
    stacks.push(stack);

    // Mint default console token for (p1, agent-a) -> excludes sources:manage / override / tokens:manage.
    const defaultConRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", agent_id: "agent-a", name: "wb-a" }),
    });
    expect(defaultConRes.status).toBe(201);
    const defaultConBody = (await defaultConRes.json()) as {
      token: { token_id: string; project_id: string; agent_id: string | null; scopes: string[] };
      secret: string;
    };
    expect(defaultConBody.secret.startsWith("rsi_con_")).toBe(true);
    expect(defaultConBody.token.scopes).toEqual([...DEFAULT_WORKBENCH_CONSOLE_SCOPES]);
    expect(defaultConBody.token.scopes).not.toContain("sources:manage");
    expect(defaultConBody.token.scopes).not.toContain("skills:override");
    expect(defaultConBody.token.scopes).not.toContain("tokens:manage");

    // Console token cannot push traces to /v1/traces/push (401).
    const pushAttempt = await push(
      stack.app,
      snapshotPush(recordsOf("nope")),
      defaultConBody.secret,
    );
    expect(pushAttempt.status).toBe(401);

    // Register two sources in p1 (agent-a vs agent-b) and one in p2.
    expect(
      (
        await admin(stack.app, "/admin/v1/sources", {
          method: "POST",
          body: JSON.stringify({
            source_id: "src-p1-a",
            project_id: "p1",
            agent_id: "agent-a",
            harness_type: "penguin",
            connection_modes: ["push"],
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(stack.app, "/admin/v1/sources", {
          method: "POST",
          body: JSON.stringify({
            source_id: "src-p1-b",
            project_id: "p1",
            agent_id: "agent-b",
            harness_type: "codex",
            connection_modes: ["push"],
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(stack.app, "/admin/v1/sources", {
          method: "POST",
          body: JSON.stringify({
            source_id: "src-p2",
            project_id: "p2",
            agent_id: "agent-a",
            harness_type: "codex",
            connection_modes: ["push"],
          }),
        })
      ).status,
    ).toBe(201);

    // Import one session per source.
    for (const [sourceId, sessionId] of [
      ["src-p1-a", "sess-a"],
      ["src-p1-b", "sess-b"],
      ["src-p2", "sess-p2"],
    ] as const) {
      await admin(stack.app, "/admin/v1/sessions/import", {
        method: "POST",
        body: JSON.stringify(
          snapshotPush(recordsOf(sessionId), { source_id: sourceId, session_id: sessionId }),
        ),
      });
    }

    // Mint ingest token on src-p1-a and confirm it cannot call /console/v1/*.
    const ingRes = await admin(stack.app, "/admin/v1/sources/src-p1-a/tokens", {
      method: "POST",
      body: JSON.stringify({ role: "ingest", name: "ing" }),
    });
    const ingSecret = ((await ingRes.json()) as { secret: string }).secret;
    const ingOnConsole = await stack.app.request("/console/v1/session", {
      headers: bearerHeaders(ingSecret),
    });
    expect(ingOnConsole.status).toBe(403);

    // Default console token sees only (p1, agent-a) sources and sessions.
    const sessInfo = await stack.app.request("/console/v1/session", {
      headers: bearerHeaders(defaultConBody.secret),
    });
    expect(sessInfo.status).toBe(200);
    expect(await sessInfo.json()).toMatchObject({
      project_id: "p1",
      agent_id: "agent-a",
    });

    const listedSources = await stack.app.request("/console/v1/sources", {
      headers: bearerHeaders(defaultConBody.secret),
    });
    expect(
      ((await listedSources.json()) as { sources: { source_id: string }[] }).sources.map(
        (s) => s.source_id,
      ),
    ).toEqual(["src-p1-a"]);

    const listedSessions = await stack.app.request("/console/v1/sessions", {
      headers: bearerHeaders(defaultConBody.secret),
    });
    expect(
      ((await listedSessions.json()) as { sessions: { session_id: string }[] }).sessions.map(
        (s) => s.session_id,
      ),
    ).toEqual(["sess-a"]);

    // Cross-agent health / sessions access is 403; cross-project is 404.
    const crossAgentHealth = await stack.app.request("/console/v1/sources/src-p1-b/health", {
      headers: bearerHeaders(defaultConBody.secret),
    });
    expect(crossAgentHealth.status).toBe(403);
    const crossProjectHealth = await stack.app.request("/console/v1/sources/src-p2/health", {
      headers: bearerHeaders(defaultConBody.secret),
    });
    expect(crossProjectHealth.status).toBe(404);

    // Without sources:manage scope, PUT /console/v1/sources/:id returns 403.
    const deniedWrite = await stack.app.request("/console/v1/sources/src-p1-a", {
      method: "PUT",
      headers: bearerHeaders(defaultConBody.secret, true),
      body: JSON.stringify({ harness_type: "penguin" }),
    });
    expect(deniedWrite.status).toBe(403);

    // Mint a console token with sources:manage for (p1, agent-a) and test encrypted control_token + health.
    const mgrConRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: "p1",
        agent_id: "agent-a",
        name: "mgr-a",
        scopes: ["experiment:read", "sources:manage"],
      }),
    });
    const mgrSecret = ((await mgrConRes.json()) as { secret: string }).secret;

    const adapterServer = createServer((req, res) => {
      if (req.url === "/v1/info" && req.headers.authorization === "Bearer ctl-live-secret") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            protocol_version: "v1",
            source_id: "src-p1-a",
            harness_type: "penguin",
            connection_modes: ["push", "pull"],
            access_level: "white_box",
            capabilities: {
              traces: { list: true, pull: true, push: true, source_replay: false },
              skills: {
                pull: true,
                push: true,
                rollback: true,
                needs_manual_approval: false,
                scopes: [],
                writable: true,
              },
              hooks: { install: false, events: [] },
              eval: { run: false },
            },
            default_visibility: {
              messages: "available",
              tool_calls: "available",
              skill_usage: "available",
              subagents: "available",
              raw_log: "available",
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/skills" && req.headers.authorization === "Bearer ctl-live-secret") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pulled_at: NOW.toISOString(), skills: [] }));
        return;
      }
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => adapterServer.listen(0, "127.0.0.1", resolve));
    const adapterPort = (adapterServer.address() as AddressInfo).port;
    try {
      const upsertRes = await stack.app.request("/console/v1/sources/src-p1-a", {
        method: "PUT",
        headers: bearerHeaders(mgrSecret, true),
        body: JSON.stringify({
          harness_type: "penguin",
          access_level: "white_box",
          connection_modes: ["push", "pull"],
          endpoint_url: `http://127.0.0.1:${adapterPort}`,
          control_token: "ctl-live-secret",
        }),
      });
      expect(upsertRes.status).toBe(200);
      const upsertText = await upsertRes.text();
      expect(upsertText).not.toContain("ctl-live-secret");
      expect(upsertText).not.toContain("v1:");
      expect(JSON.parse(upsertText)).toMatchObject({
        source: { source_id: "src-p1-a", has_control_token: true },
      });

      // Stored encrypted at rest in SQLite.
      const dbRow = stack.repo.getSource("src-p1-a")!;
      expect(dbRow.controlTokenEnc?.startsWith("v1:")).toBe(true);
      expect(dbRow.controlTokenEnc).not.toContain("ctl-live-secret");

      // Health check probes outbound AdapterClient using decrypted control_token.
      const healthRes = await stack.app.request("/console/v1/sources/src-p1-a/health", {
        headers: bearerHeaders(mgrSecret),
      });
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        mode: "pull",
        info: { source_id: "src-p1-a", harness_type: "penguin" },
      });

      // Cross-agent mutation stays 403 and cross-project collision stays 409.
      const badAgentPut = await stack.app.request("/console/v1/sources/src-p1-b", {
        method: "PUT",
        headers: bearerHeaders(mgrSecret, true),
        body: JSON.stringify({ harness_type: "codex" }),
      });
      expect(badAgentPut.status).toBe(403);
      const badProjPut = await stack.app.request("/console/v1/sources/src-p2", {
        method: "PUT",
        headers: bearerHeaders(mgrSecret, true),
        body: JSON.stringify({ harness_type: "codex" }),
      });
      expect(badProjPut.status).toBe(409);

      // Revoking a console token locks it out immediately.
      const revRes = await admin(
        stack.app,
        `/admin/v1/console-tokens/${defaultConBody.token.token_id}`,
        { method: "DELETE" },
      );
      expect(revRes.status).toBe(204);
      const revokedUse = await stack.app.request("/console/v1/session", {
        headers: bearerHeaders(defaultConBody.secret),
      });
      expect(revokedUse.status).toBe(401);

      // Audit logs captured source.upsert + token.issue + token.revoke with zero secret leaks.
      const auditRes = await admin(stack.app, "/admin/v1/audit-logs?project_id=p1");
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as {
        audit_logs: Array<{ action: string; actor: string; token_id: string | null }>;
      };
      const actions = auditJson.audit_logs.map((entry) => entry.action);
      expect(actions).toContain("source.upsert");
      expect(actions).toContain("token.issue");
      expect(actions).toContain("token.revoke");
      expect(JSON.stringify(auditJson)).not.toContain("ctl-live-secret");
      expect(JSON.stringify(auditJson)).not.toContain(defaultConBody.secret);
    } finally {
      await new Promise<void>((resolve, reject) =>
        adapterServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
  it("exposes the external algorithm catalog without any in-process execution stages", async () => {
    const stack = await openStack();
    stacks.push(stack);
    const minted = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", agent_id: "agent-a", name: "features-bare" }),
    });
    const { secret } = (await minted.json()) as { secret: string };
    const res = await stack.app.request("/console/v1/session", {
      headers: bearerHeaders(secret),
    });
    expect(res.status).toBe(200);
    const session = await res.json();
    expect(session).not.toHaveProperty("features.experiment_stages");
    expect(session).toMatchObject({
      features: {
        execution: "external",
        external_algorithms: expect.arrayContaining([
          expect.objectContaining({ name: "skillopt" }),
          expect.objectContaining({ name: "gepa" }),
        ]),
      },
    });
  });
});

describe("revision TTL GC and server wiring", () => {
  const dirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it("purges 1,000 expired revisions in batches quickly while keeping latest and pinned revisions", async () => {
    const currentNow = new Date("2026-12-02T00:00:00.000Z");
    const stack = await openStack(() => currentNow);
    const oldAt = "2026-10-01T00:00:00.000Z";
    const freshAt = "2026-11-25T00:00:00.000Z";
    try {
      await admin(stack.app, "/admin/v1/sources", {
        method: "POST",
        body: JSON.stringify({ source_id: "src-gc", project_id: "p1", harness_type: "codex" }),
      });
      const src = stack.repo.getSource("src-gc")!;

      // Materialize 50 distinct expired blobs + pinned/latest blobs once to avoid 1,010 Windows fsyncs.
      const expiredBlobPool = Array.from({ length: 50 }, (_, idx) => {
        const recs = recordsOf(`expired-pool-${idx}`);
        const hdr = sealedHeader(`expired-pool-${idx}`, {
          source_id: "src-gc",
          session_id: "pool",
          revision: 1,
          updated_at: oldAt,
        });
        return { recs, hash: hdr.content_sha256, label: `expired-pool-${idx}` };
      });
      await Promise.all(
        expiredBlobPool.map((item) =>
          stack.blobs.writeRecords(item.hash, item.recs, { verified: true }),
        ),
      );

      // Create 1,000 expired non-latest revisions + 10 latest revisions across 10 sessions.
      const keptHashes = new Set<string>();
      for (let s = 0; s < 10; s++) {
        const sessionId = `s-${s}`;
        for (let r = 1; r <= 101; r++) {
          const isLatest = r === 101;
          const isPinned = r === 1 && s === 0;
          const poolItem =
            isLatest || isPinned ? null : expiredBlobPool[(s * 100 + r) % expiredBlobPool.length]!;
          const label = poolItem ? poolItem.label : `keep-${s}-${r}`;
          const recs = poolItem ? poolItem.recs : recordsOf(label);
          const at = isLatest && s === 0 ? freshAt : oldAt;
          const hdr = sealedHeader(label, {
            source_id: "src-gc",
            session_id: sessionId,
            revision: r,
            updated_at: at,
          });
          if (poolItem === null) {
            await stack.blobs.writeRecords(hdr.content_sha256, recs, { verified: true });
            keptHashes.add(hdr.content_sha256);
          }
          stack.repo.commitRevision({
            projectId: src.projectId,
            header: hdr,
            recordCount: 1,
            at,
          });
          if (isPinned) {
            stack.repo.pinRevision({
              pinId: "pin-keep",
              sourceId: "src-gc",
              sessionId,
              revision: 1,
              contentSha256: hdr.content_sha256,
              benchmarkId: "bench-gc",
              createdAt: oldAt,
            });
          }
        }
      }

      const start = performance.now();
      const result = await runRevisionGcOnce({
        repo: stack.repo,
        ingest: stack.ingest,
        now: () => currentNow,
        ttlDays: 30,
        batchSize: 200,
      });
      const elapsedMs = performance.now() - start;

      // 10 sessions * 100 old non-latest revisions - 1 pinned = 999 purged across 5 batches.
      expect(result.purgedRevisions).toBe(999);
      expect(result.deletedBlobs).toBe(expiredBlobPool.length);
      expect(result.batches).toBe(5);
      expect(elapsedMs).toBeLessThan(process.platform === "win32" ? 3000 : 1000);

      // Pinned rev 1 and latest rev 101 of s-0 remain intact with blobs readable.
      const remainingS0 = stack.repo.listRevisions("src-gc", "s-0").map((r) => r.revision);
      expect(remainingS0).toEqual([1, 101]);
      const pinnedRev = stack.repo.getRevision("src-gc", "s-0", 1)!;
      expect(await stack.blobs.readRecords(pinnedRev.blobSha256)).toEqual(recordsOf("keep-0-1"));
      expect(await stack.blobs.readRecords(expiredBlobPool[0]!.hash)).toBeNull();
      expect(keptHashes.has(pinnedRev.blobSha256)).toBe(true);
    } finally {
      await stack.close();
    }
  });

  it("initializes master.key and executes runGcNow via startRsiServer", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-srv-gc-"));
    dirs.push(dir);
    const started = await startRsiServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      adminToken: ADMIN,
      gcIntervalMs: 0,
    });
    servers.push(started);
    expect(existsSync(path.join(dir, "master.key"))).toBe(true);
    const gcSummary = await started.runGcNow();
    expect(gcSummary.purgedRevisions).toBe(0);
    expect(gcSummary.cutoffIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await started.close();
    // Keep TS aware of NOW import used for deterministic test clocks.
    expect(NOW.getUTCFullYear()).toBe(2026);
  });
});

describe("session materialization and dedicated project routes", () => {
  const stacks: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.close();
  });

  it("enforces auth, tenant isolation, batch limits, binding verification, idempotent display updates, partial failures, and audit privacy", async () => {
    type TraceSnapshot = ReturnType<typeof snapshotPush> extends infer P
      ? P extends { mode: "snapshot"; snapshot: infer S }
        ? S
        : never
      : never;

    const snapshots = new Map<string, TraceSnapshot>();
    const setSnapshot = (
      sessionId: string,
      text: string,
      over: Parameters<typeof sealedHeader>[1] = {},
    ) => {
      const payload = snapshotPush(recordsOf(text), {
        source_id: "src-live",
        session_id: sessionId,
        ...over,
      });
      if (payload.mode !== "snapshot") throw new Error("expected snapshot");
      snapshots.set(sessionId, payload.snapshot);
    };

    const evidence1 = [
      {
        name: "skill-a",
        layer: "used" as const,
        method: "explicit_invocation" as const,
        confidence: "deterministic" as const,
      },
    ];
    setSnapshot("ses-titled", "SECRET_RECORD_BODY_ONE", {
      title: "  Debug materialize flow  ",
      workspace: "/Users/private/work/alpha-repo",
      active_skills: ["skill-a"],
      skill_evidence: evidence1,
      status: "completed",
    });
    setSnapshot("ses-untitled", "SECRET_RECORD_BODY_TWO", {
      title: "   ",
      status: "idle",
    });
    setSnapshot("ses-tampered", "SECRET_TAMPERED", {
      title: "Tampered session",
    });

    const adapterClient = {
      getInfo: async (src: { sourceId: string }) => ({
        source_id: src.sourceId,
        extensions: { workbench_preview: true },
      }),
      previewTrace: async (_src: unknown, sessionId: string) => {
        const snap = snapshots.get(sessionId);
        if (!snap) throw new Error(`missing trace ${sessionId}`);
        if (sessionId === "ses-tampered") {
          return {
            snapshot: {
              ...snap,
              content_sha256: "f".repeat(64),
            },
          };
        }
        return { snapshot: snap };
      },
      listTraces: async () => ({ sessions: [], has_more: false }),
    } as unknown as AdapterClient;

    const stack = await openStack(() => NOW, {
      masterKey: randomBytes(32),
      adapterClient,
    });
    stacks.push(stack);

    // Sources: live pull (p1, agent-a), push-only (p1, agent-a), cross-agent (p1, agent-b), cross-project (p2, agent-a)
    for (const body of [
      {
        source_id: "src-live",
        project_id: "p1",
        agent_id: "agent-a",
        harness_type: "codex",
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7374",
        control_token: "live-ctl-secret-xyz",
      },
      {
        source_id: "src-push",
        project_id: "p1",
        agent_id: "agent-a",
        harness_type: "codex",
        connection_modes: ["push"],
      },
      {
        source_id: "src-other-agent",
        project_id: "p1",
        agent_id: "agent-b",
        harness_type: "codex",
        connection_modes: ["push"],
      },
      {
        source_id: "src-other-proj",
        project_id: "p2",
        agent_id: "agent-a",
        harness_type: "codex",
        connection_modes: ["push"],
      },
    ]) {
      expect(
        (await admin(stack.app, "/admin/v1/sources", { method: "POST", body: JSON.stringify(body) })).status,
      ).toBe(201);
    }

    // Store one session in push-only source
    expect(
      (
        await admin(stack.app, "/admin/v1/sessions/import", {
          method: "POST",
          body: JSON.stringify(
            snapshotPush(recordsOf("push-body"), {
              source_id: "src-push",
              session_id: "ses-push-1",
              title: "Push Stored Title",
            }),
          ),
        })
      ).status,
    ).toBe(200);

    const readOnlyRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: "p1",
        agent_id: "agent-a",
        name: "read-only",
        scopes: ["experiment:read"],
      }),
    });
    const readOnlyToken = ((await readOnlyRes.json()) as { secret: string }).secret;

    const runRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: "p1",
        agent_id: "agent-a",
        name: "runner",
        scopes: ["experiment:read", "experiment:run"],
      }),
    });
    const runToken = ((await runRes.json()) as { secret: string }).secret;

    const materialize = (token: string, body: unknown) =>
      stack.app.request("/console/v1/sessions/materialize", {
        method: "POST",
        headers: bearerHeaders(token, true),
        body: JSON.stringify(body),
      });

    // 1. Scope & tenant isolation
    expect((await materialize(readOnlyToken, { source_id: "src-live", session_ids: ["ses-titled"] })).status).toBe(403);
    expect((await materialize(runToken, { source_id: "src-other-agent", session_ids: ["x"] })).status).toBe(403);
    expect((await materialize(runToken, { source_id: "src-other-proj", session_ids: ["x"] })).status).toBe(404);

    // 2. Batch validation
    expect((await materialize(runToken, { source_id: "src-live", session_ids: [] })).status).toBe(400);
    expect(
      (
        await materialize(runToken, {
          source_id: "src-live",
          session_ids: Array.from({ length: 33 }, (_, i) => `s-${i}`),
        })
      ).status,
    ).toBe(400);
    expect((await materialize(runToken, { source_id: "src-live", session_ids: [".."] })).status).toBe(400);

    // 3. Tampered / mismatched preview returns 502 source_unavailable
    const tamperedRes = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-tampered"],
    });
    expect(tamperedRes.status).toBe(502);
    expect(await tamperedRes.json()).toMatchObject({
      error: { code: "source_unavailable" },
      sessions: [],
      failed: [{ source_id: "src-live", session_id: "ses-tampered", code: "source_unavailable" }],
    });

    // 4. Live materialize (including deduplicated session_ids and untitled session)
    const firstMat = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-titled", "ses-untitled", "ses-titled"],
    });
    expect(firstMat.status).toBe(200);
    const firstJson = (await firstMat.json()) as {
      sessions: Array<Record<string, unknown>>;
      failed?: unknown[];
    };
    expect(firstJson.failed).toBeUndefined();
    expect(firstJson.sessions).toHaveLength(2);
    expect(firstJson.sessions[0]).toMatchObject({
      source_id: "src-live",
      session_id: "ses-titled",
      title: "Debug materialize flow",
      workspace_name: "alpha-repo",
      active_skills: ["skill-a"],
      skill_evidence: evidence1,
      stored_revision: 1,
    });
    expect(firstJson.sessions[1]).toMatchObject({
      source_id: "src-live",
      session_id: "ses-untitled",
      stored_revision: 1,
    });
    expect(firstJson.sessions[1]).not.toHaveProperty("title");

    // 5. Repeat materialize unchanged -> stored_revision stays 1, and GET preview surfaces stored_revision
    const secondMat = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-titled"],
    });
    expect(secondMat.status).toBe(200);
    expect(((await secondMat.json()) as { sessions: Array<{ stored_revision: number }> }).sessions[0]?.stored_revision).toBe(1);
    expect(stack.repo.listRevisions("src-live", "ses-titled")).toHaveLength(1);
    const previewAfterMat = await stack.app.request("/console/v1/sessions/src-live/ses-titled", {
      headers: { Authorization: `Bearer ${runToken}` },
    });
    expect(previewAfterMat.status).toBe(200);
    expect(((await previewAfterMat.json()) as { session: { stored_revision?: number } }).session.stored_revision).toBe(1);

    // 6. Metadata-only (status) change -> increments revision to 2, keeps rev 1 intact
    setSnapshot("ses-titled", "SECRET_RECORD_BODY_ONE", {
      title: "Debug materialize flow",
      workspace: "/Users/private/work/alpha-repo",
      active_skills: ["skill-a"],
      skill_evidence: evidence1,
      status: "idle",
    });
    const statusBump = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-titled"],
    });
    expect(statusBump.status).toBe(200);
    expect(((await statusBump.json()) as { sessions: Array<{ stored_revision: number }> }).sessions[0]?.stored_revision).toBe(2);
    expect(stack.repo.listRevisions("src-live", "ses-titled")).toHaveLength(2);

    // 7. Title / active_skills / skill_evidence only change -> updates stored session in place without incrementing stored_revision or mutating rev 1
    const evidence2 = [
      {
        name: "skill-b",
        layer: "loaded" as const,
        method: "prompt_roster" as const,
        confidence: "heuristic" as const,
      },
    ];
    setSnapshot("ses-titled", "SECRET_RECORD_BODY_ONE", {
      title: "Renamed materialize title",
      workspace: "/Users/private/work/alpha-repo",
      active_skills: ["skill-b"],
      skill_evidence: evidence2,
      status: "idle",
      updated_at: "2026-12-25T05:00:00.000Z",
    });
    const displayOnly = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-titled"],
    });
    expect(displayOnly.status).toBe(200);
    const displayBody = (await displayOnly.json()) as { sessions: Array<Record<string, unknown>> };
    expect(displayBody.sessions[0]).toMatchObject({
      stored_revision: 2,
      title: "Renamed materialize title",
      active_skills: ["skill-b"],
      skill_evidence: evidence2,
    });
    expect(stack.repo.listRevisions("src-live", "ses-titled")).toHaveLength(2);
    expect(stack.repo.getRevision("src-live", "ses-titled", 1)?.header.title).toBe("Debug materialize flow");
    expect(stack.repo.getRevision("src-live", "ses-titled", 2)?.header.title).toBe("Renamed materialize title");

    // A saved reference remains readable at its original revision, even with the adapter offline.
    snapshots.delete("ses-titled");
    const read = (path: string, token = runToken) =>
      stack.app.request("/console/v1/sessions" + path, { headers: bearerHeaders(token) });
    const library = await read("?source_id=src-live&stored=1&limit=1");
    expect(await library.json()).toMatchObject({ total: 2, sessions: [expect.objectContaining({ source_id: "src-live" })] });
    expect((await read("?stored=1")).status).toBe(400);
    expect((await read("?source_id=src-live&stored=0")).status).toBe(400);
    expect((await read("?source_id=src-other-agent&stored=1")).status).toBe(403);
    expect((await read("?source_id=src-other-proj&stored=1")).status).toBe(404);
    const saved = "/src-live/ses-titled?revision=";
    expect((await read(saved + "1", readOnlyToken)).status).toBe(403);
    expect((await read("/src-other-agent/ses-titled?revision=1")).status).toBe(403);
    expect((await read("/src-other-proj/ses-titled?revision=1")).status).toBe(404);
    expect((await read(saved + "0")).status).toBe(400);
    expect((await read(saved + "3")).status).toBe(404);
    const original = await read(saved + "1");
    expect(original.status).toBe(200);
    const body = await original.json();
    expect(body).toMatchObject({
      session: { source_id: "src-live", session_id: "ses-titled", stored_revision: 1,
        title: "Debug materialize flow", active_skills: ["skill-a"], skill_evidence: evidence1,
        content_sha256: firstJson.sessions[0]!.content_sha256, metadata_sha256: firstJson.sessions[0]!.metadata_sha256 },
    });
    expect(JSON.stringify(body)).toContain("SECRET_RECORD_BODY_ONE");
    expect(JSON.stringify(body)).not.toContain("/Users/private/");
    expect(stack.repo.listRevisions("src-live", "ses-titled")).toHaveLength(2);

    // 8. Push-only source: reuses stored session and reports 404 on missing session
    const pushOk = await materialize(runToken, {
      source_id: "src-push",
      session_ids: ["ses-push-1"],
    });
    expect(pushOk.status).toBe(200);
    expect(((await pushOk.json()) as { sessions: Array<{ title: string }> }).sessions[0]?.title).toBe("Push Stored Title");

    const pushMissing = await materialize(runToken, {
      source_id: "src-push",
      session_ids: ["ses-does-not-exist"],
    });
    expect(pushMissing.status).toBe(404);
    expect(await pushMissing.json()).toMatchObject({
      error: { code: "session_not_found" },
      sessions: [],
      failed: [{ source_id: "src-push", session_id: "ses-does-not-exist", code: "session_not_found" }],
    });

    // 9. Partial failure: one valid + one missing returns 200 with both sessions and failed
    const partialRes = await materialize(runToken, {
      source_id: "src-live",
      session_ids: ["ses-untitled", "ses-missing"],
    });
    expect(partialRes.status).toBe(200);
    expect(await partialRes.json()).toMatchObject({
      sessions: [{ session_id: "ses-untitled", stored_revision: 1 }],
      failed: [{ source_id: "src-live", session_id: "ses-missing", code: "source_unavailable" }],
    });

    // 10. Audit log contains session.materialize entries with zero session records or secrets
    const auditRes = await admin(stack.app, "/admin/v1/audit-logs?project_id=p1&limit=50");
    expect(auditRes.status).toBe(200);
    const auditBody = await auditRes.json() as {
      audit_logs: Array<{ action: string; result: string; details: Record<string, unknown> | null }>;
    };
    const matAudits = auditBody.audit_logs.filter((a) => a.action === "session.materialize");
    expect(matAudits.map((a) => a.result)).toEqual(
      expect.arrayContaining(["materialized", "partial", "failed", "denied"]),
    );
    const auditSerialized = JSON.stringify(matAudits);
    expect(auditSerialized).not.toContain("SECRET_RECORD_BODY");
    expect(auditSerialized).not.toContain("live-ctl-secret-xyz");
    expect(auditSerialized).not.toContain(runToken);
  });

  it("allows session preview and materialize routes on a dedicated project server", async () => {
    const projectId = "tree_" + "b".repeat(32);
    const sourceId = "codex:demo:abcdef";
    const payload = snapshotPush(recordsOf("proj-body"), {
      source_id: sourceId,
      session_id: "ses-proj-1",
      title: "Project Session",
    });
    if (payload.mode !== "snapshot") throw new Error("expected snapshot");

    const adapterClient = {
      getInfo: async () => ({ source_id: sourceId, extensions: { workbench_preview: true } }),
      previewTrace: async () => ({ snapshot: payload.snapshot }),
      listTraces: async () => ({ sessions: [], has_more: false }),
    } as unknown as AdapterClient;

    const project = new ProjectLifetime(
      {
        instance: "22222222-2222-2222-2222-222222222222",
        projectId,
        sourceId,
        name: "demo",
        idleMs: 60_000,
      },
      () => false,
      { runner: "codex", provider: "openai", model_id: "gpt-5", revision: "1" },
    );

    const stack = await openStack(() => NOW, {
      masterKey: randomBytes(32),
      adapterClient,
      project,
    });
    stacks.push(stack);

    expect(
      (
        await admin(stack.app, "/admin/v1/sources", {
          method: "POST",
          body: JSON.stringify({
            source_id: sourceId,
            project_id: projectId,
            harness_type: "codex",
            connection_modes: ["pull"],
            endpoint_url: "http://127.0.0.1:7374",
            control_token: "proj-ctl",
          }),
        })
      ).status,
    ).toBe(201);

    const tokRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: projectId,
        name: "proj-tok",
        scopes: ["experiment:read", "experiment:run", "project:run"],
      }),
    });
    const token = ((await tokRes.json()) as { secret: string }).secret;

    const previewRes = await stack.app.request(`/console/v1/sessions/${sourceId}/ses-proj-1`, {
      headers: bearerHeaders(token),
    });
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toMatchObject({
      session: { session_id: "ses-proj-1", title: "Project Session" },
    });

    const matRes = await stack.app.request("/console/v1/sessions/materialize", {
      method: "POST",
      headers: bearerHeaders(token, true),
      body: JSON.stringify({ source_id: sourceId, session_ids: ["ses-proj-1"] }),
    });
    expect(matRes.status).toBe(200);
    expect(await matRes.json()).toMatchObject({
      sessions: [{ session_id: "ses-proj-1", title: "Project Session", stored_revision: 1 }],
    });

    // Unrelated console route remains blocked on dedicated project server.
    const blockedRes = await stack.app.request("/console/v1/sources", {
      headers: bearerHeaders(token),
    });
    expect(blockedRes.status).toBe(403);
  });
});
