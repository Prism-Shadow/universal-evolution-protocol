import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { startRsiServer } from "../src/server.js";
import { ADMIN, admin, NOW, openStack } from "./helpers.js";

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function setupExperiment(
  app: Hono,
  benchmarkId: string,
): Promise<{ token: string; expId: string }> {
  const sourceRes = await admin(app, "/admin/v1/sources", {
    method: "POST",
    body: JSON.stringify({
      source_id: "src-fail-closed",
      project_id: "p1",
      harness_type: "codex",
      access_level: "gray_box",
      connection_modes: ["push"],
    }),
  });
  expect(sourceRes.status).toBe(201);

  const tokenRes = await admin(app, "/admin/v1/console-tokens", {
    method: "POST",
    body: JSON.stringify({ project_id: "p1", name: "fail-closed-console" }),
  });
  const token = ((await tokenRes.json()) as { secret: string }).secret;

  const importRes = await app.request("/console/v1/benchmarks/import", {
    method: "POST",
    headers: bearer(token, true),
    body: JSON.stringify({
      format: "official",
      benchmark_id: benchmarkId,
      files: [
        {
          rel_path: "benchmark_config.toml",
          content: `id = "${benchmarkId}"\ntitle = "Fail Closed Bench"\nstatus = "published"\nruns = 2\n`,
        },
        { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
        { rel_path: "CASE-001-a/rubric/README.md", content: "100 pts: A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
        { rel_path: "CASE-002-b/rubric/README.md", content: "100 pts: B\n" },
      ],
    }),
  });
  expect(importRes.status).toBe(201);

  const expRes = await app.request("/console/v1/experiments", {
    method: "POST",
    headers: bearer(token, true),
    body: JSON.stringify({
      source_id: "src-fail-closed",
      benchmark_id: benchmarkId,
      skill_name: "review-helper",
      runs_per_case: 2,
    }),
  });
  expect(expRes.status).toBe(201);
  const expId = ((await expRes.json()) as { experiment: { exp_id: string } }).experiment.exp_id;
  return { token, expId };
}

describe("L3 accepts data, never dispatches RSI", () => {
  it("rejects internal launch, stage, verification and recovery requests without allocating a run", async () => {
    const stack = await openStack(() => NOW);
    try {
      const { token, expId } = await setupExperiment(stack.app, "bench-fail-closed");
      for (const action of [
        "start", "verify", "repair", "resume", "pause", "cancel",
        ...["auto", "diagnose_eval", "diagnose", "propose", "holdout_eval"].map(stage => `stages/${stage}/run`),
      ]) {
        const res = await stack.app.request(`/console/v1/experiments/${expId}/rounds/1/${action}`, {
          method: "POST", headers: bearer(token, true), body: "{}",
        });
        expect([404, 410], action).toContain(res.status);
      }

      expect(stack.repo.listExperimentRuns(expId)).toHaveLength(0);

      const ovRes = await stack.app.request(`/console/v1/experiments/${expId}`, {
        headers: bearer(token),
      });
      expect(ovRes.status).toBe(200);
      const ovJson = (await ovRes.json()) as {
        experiment: { active_run: unknown; rounds: Array<Record<string, unknown>> };
      };
      expect(ovJson.experiment.active_run).toBeNull();
      expect(ovJson.experiment.rounds[0]?.proof_sha256).toBeNull();
      expect(ovJson.experiment.rounds[0]).not.toHaveProperty("verification_proof");
    } finally {
      await stack.close();
    }
  });

  it("exposes no internal stage endpoint on the production server", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rsi-fail-closed-"));
    const server = await startRsiServer({
      port: 0,
      dataDir,
      adminToken: ADMIN,
      host: "127.0.0.1",
    });
    try {
      const { token, expId } = await setupExperiment(server.app, "bench-prod-fail-closed");

      const runRes = await server.app.request(
        `/console/v1/experiments/${expId}/rounds/1/stages/auto/run`,
        { method: "POST", headers: bearer(token) },
      );
      expect([404, 410]).toContain(runRes.status);
      const ovRes = await server.app.request(`/console/v1/experiments/${expId}`, {
        headers: bearer(token),
      });
      expect(ovRes.status).toBe(200);
      const ovJson = (await ovRes.json()) as {
        experiment: { active_run: unknown; rounds: Array<Record<string, unknown>> };
      };
      expect(ovJson.experiment.active_run).toBeNull();
      expect(ovJson.experiment.rounds[0]?.proof_sha256).toBeNull();
      expect(ovJson.experiment.rounds[0]).not.toHaveProperty("verification_proof");
    } finally {
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
