import type { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import { ProofKeyStore } from "../src/proof/key-store.js";
import type { ExperimentRoundState } from "../src/experiments/engine.js";
import { admin, archivedRound, NOW, openStack } from "./helpers.js";

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function bootstrap(
  app: Hono,
  opts: {
    sourceId: string;
    benchmarkId: string;
    benchmarkRuns?: number;
    connectionModes?: string[];
    endpointUrl?: string;
  },
): Promise<{ token: string }> {
  const sourceRes = await admin(app, "/admin/v1/sources", {
    method: "POST",
    body: JSON.stringify({
      source_id: opts.sourceId,
      project_id: "p1",
      harness_type: "codex",
      access_level: "white_box",
      connection_modes: opts.connectionModes ?? ["push"],
      ...(opts.endpointUrl !== undefined ? { endpoint_url: opts.endpointUrl } : {}),
    }),
  });
  expect(sourceRes.status).toBe(201);

  const tokenRes = await admin(app, "/admin/v1/console-tokens", {
    method: "POST",
    body: JSON.stringify({ project_id: "p1", name: `${opts.sourceId}-console` }),
  });
  expect(tokenRes.status).toBe(201);
  const token = ((await tokenRes.json()) as { secret: string }).secret;

  const importRes = await app.request("/console/v1/benchmarks/import", {
    method: "POST",
    headers: bearer(token, true),
    body: JSON.stringify({
      format: "official",
      benchmark_id: opts.benchmarkId,
      files: [
        {
          rel_path: "benchmark_config.toml",
          content: `id = "${opts.benchmarkId}"\ntitle = "Boundary Bench"\nstatus = "published"\nruns = ${opts.benchmarkRuns ?? 2}\n`,
        },
        { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
        { rel_path: "CASE-001-a/rubric/README.md", content: "100 pts: A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
        { rel_path: "CASE-002-b/rubric/README.md", content: "100 pts: B\n" },
      ],
    }),
  });
  expect(importRes.status).toBe(201);
  return { token };
}

function createExperiment(
  app: Hono,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request("/console/v1/experiments", {
      method: "POST",
      headers: bearer(token, true),
      body: JSON.stringify(body),
    }),
  );
}

const RUNS_PER_CASE_ERROR = {
  error: {
    code: "invalid_request",
    message: "runs_per_case must be an integer from 2 to 50.",
  },
};

describe("experiment run boundaries", () => {
  it("pins the reviewed session revision even if more evidence arrives later", async () => {
    const sourceId = "src-push";
    const benchmarkId = "bench-seeds";
    const stack = await openStack(() => NOW);
    try {
      const { token } = await bootstrap(stack.app, { sourceId, benchmarkId });
      const push = async (text: string) => {
        const res = await stack.app.request("/console/v1/sessions/import", {
          method: "POST", headers: bearer(token, true),
          body: JSON.stringify({ source_id: sourceId, session_id: "one", messages: [{ role: "user", text }] }),
        });
        expect(res.ok).toBe(true);
      };
      await push("reviewed revision");
      const original = stack.repo.getRevision(sourceId, "one", 1)!;
      const ref = { session_id: "one", stored_revision: 1, digest: original.contentSha256 + ":" + original.metadataSha256 };
      const input = { source_id: sourceId, benchmark_id: benchmarkId, skill_name: "helper", seed_session_ids: ["one"] };
      const create = (revision: number) => createExperiment(stack.app, token, {
        ...input, seed_previews: [{ ...ref, stored_revision: revision }],
      });
      await push("newer revision");
      expect((await create(0)).status).toBe(400);
      expect((await create(2)).status).toBe(409);
      expect((await create(99)).status).toBe(409);
      expect(stack.repo.listExperiments({ projectId: "p1" })).toHaveLength(0);
      const res = await create(1);
      expect(res.status).toBe(201);
      const { experiment } = await res.json() as { experiment: { exp_id: string } };
      expect(stack.repo.listPinsByBenchmark(benchmarkId)).toMatchObject([{ sessionId: "one", revision: 1 }]);
      const row = stack.repo.getExperiment(experiment.exp_id)!;
      expect(row.state.seed_previews).toEqual([ref]);
      await push("latest revision");
      expect(stack.repo.getExperiment(experiment.exp_id)?.state.seed_previews).toEqual([ref]);
      expect(stack.repo.listPinsByBenchmark(benchmarkId)).toMatchObject([{ sessionId: "one", revision: 1 }]);
    } finally {
      await stack.close();
    }
  });

  it("rejects an explicit runs_per_case above 50", async () => {
    const stack = await openStack(() => NOW);
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-cap",
        benchmarkId: "bench-cap",
      });
      const res = await createExperiment(stack.app, token, {
        source_id: "src-cap",
        benchmark_id: "bench-cap",
        skill_name: "cap-helper",
        runs_per_case: 51,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(RUNS_PER_CASE_ERROR);
      expect(stack.repo.listExperiments({ projectId: "p1" })).toHaveLength(0);
    } finally {
      await stack.close();
    }
  });

  it("rejects a benchmark manifest default runs above 50 when the body omits runs_per_case", async () => {
    const stack = await openStack(() => NOW);
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-manifest-cap",
        benchmarkId: "bench-manifest-cap",
        benchmarkRuns: 51,
      });
      const res = await createExperiment(stack.app, token, {
        source_id: "src-manifest-cap",
        benchmark_id: "bench-manifest-cap",
        skill_name: "manifest-cap-helper",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(RUNS_PER_CASE_ERROR);
      expect(stack.repo.listExperiments({ projectId: "p1" })).toHaveLength(0);
    } finally {
      await stack.close();
    }
  });

  it("preserves updatedAt when syncTargetFromHarness is called repeatedly with an unchanged descriptor", async () => {
    let clock = new Date("2026-11-30T00:00:00.000Z");
    const descriptor = {
      target_id: "skill:helper",
      kind: "skill" as const,
      scope: "default",
      binding_id: "helper",
      locator: "/skills/helper/SKILL.md",
      contract_version: "1" as const,
      operations: [{ type: "bind_artifact" as const, schema: { type: "object", format: "skill-bundle/1" } }],
      capabilities: { observe: true, experiment: true, publish: true, rollback: true },
      current_version: {
        binding_id: "helper",
        digest: "sha256:abc123",
        generation: 1,
      },
    };
    const asset = {
      kind: "skill" as const,
      format: "skill-bundle/1" as const,
      digest: "sha256:abc123",
      body: null,
    };
    const stack = await openStack(() => clock, {
      adapterClient: {
        async listTargets() {
          return { targets: [descriptor] };
        },
        async pullTarget() {
          return {
            target: descriptor,
            asset,
            target_value: "# Helper\n",
          };
        },
      } as unknown as AdapterClient,
    });
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-sync",
        benchmarkId: "bench-sync",
        connectionModes: ["push", "pull"],
        endpointUrl: "https://adapter.example.invalid",
      });

      const firstList = await stack.app.request("/console/v1/sources/src-sync/targets/list", {
        method: "POST",
        headers: bearer(token),
      });
      expect(firstList.status).toBe(200);
      const t1 = ((await firstList.json()) as { targets: Array<{ updated_at: string; last_synced_at: string }> }).targets[0]!;
      expect(t1.updated_at).toBe("2026-11-30T00:00:00.000Z");
      expect(t1.last_synced_at).toBe("2026-11-30T00:00:00.000Z");

      // Repeated poll 5 seconds later with identical descriptor must keep updated_at unchanged.
      clock = new Date("2026-11-30T00:00:05.000Z");
      const secondList = await stack.app.request("/console/v1/sources/src-sync/targets/list", {
        method: "POST",
        headers: bearer(token),
      });
      expect(secondList.status).toBe(200);
      const t2 = ((await secondList.json()) as { targets: Array<{ updated_at: string; last_synced_at: string }> }).targets[0]!;
      expect(t2.updated_at).toBe("2026-11-30T00:00:00.000Z");
      expect(t2.last_synced_at).toBe("2026-11-30T00:00:05.000Z");

      // Direct repo sync with same descriptor also preserves updatedAt while advancing lastSyncedAt.
      const directSame = stack.repo.syncTargetFromHarness({
        sourceId: "src-sync",
        projectId: "p1",
        agentId: null,
        descriptor,
        at: "2026-11-30T00:00:10.000Z",
      });
      expect(directSame.target.updatedAt).toBe("2026-11-30T00:00:00.000Z");
      expect(directSame.target.lastSyncedAt).toBe("2026-11-30T00:00:10.000Z");

      // When digest changes externally, updatedAt advances.
      const directChanged = stack.repo.syncTargetFromHarness({
        sourceId: "src-sync",
        projectId: "p1",
        agentId: null,
        descriptor: {
          ...descriptor,
          current_version: {
            binding_id: "helper",
            digest: "sha256:def456",
            generation: 2,
          },
        },
        at: "2026-11-30T00:00:15.000Z",
      });
      expect(directChanged.target.updatedAt).toBe("2026-11-30T00:00:15.000Z");
      expect(directChanged.target.lastSyncedAt).toBe("2026-11-30T00:00:15.000Z");
      expect(directChanged.target.liveSyncState).toBe("external_drift");
    } finally {
      await stack.close();
    }
  });


  it("includes diagnostic_case_scores and holdout_case_scores on experiment overview and case detail", async () => {
    const keys = ProofKeyStore.createEphemeral(() => NOW);
    const stack = await openStack(() => NOW, { proofKeys: keys });
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-eval-breakdown",
        benchmarkId: "bench-eval-breakdown",
      });
      const expRes = await createExperiment(stack.app, token, {
        source_id: "src-eval-breakdown",
        benchmark_id: "bench-eval-breakdown",
        skill_name: "breakdown-helper",
        runs_per_case: 2,
      });
      expect(expRes.status).toBe(201);
      const expJson = (await expRes.json()) as {
        experiment: {
          exp_id: string;
          split: { diagnostic: string[]; holdout: string[] };
        };
      };
      const expId = expJson.experiment.exp_id;
      const diagCaseId = expJson.experiment.split.diagnostic[0]!;
      const holdoutCaseId = expJson.experiment.split.holdout[0]!;

      const content = "An archived update.\n";
      const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
      const name = "breakdown-helper";
      archivedRound(stack.repo, keys, expId, {
        base: { binding_id: name, digest: "absent", generation: 0 },
        candidate: { kind: "skill", format: "skill-bundle/1", digest, body: {
          kind: "skill", name, content_sha256: digest, files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
        } },
      });
      const row = stack.repo.getExperiment(expId)!;
      const round = (row.state.rounds as Record<string, ExperimentRoundState>)["1"]!;
      for (const side of ["baseline", "candidate"] as const) {
        const group = side === "baseline" ? round.diagnostic_baseline! : round.diagnostic_candidate!;
        group.case_scores[0]!.runs.forEach((run, i) => {
          run.diagnostic = {
            final_output: ["diag-output", side, diagCaseId, i].join("-"),
            grader_reason: ["diag-reason", side, diagCaseId, i].join("-"),
            mounted_skill_sha256: side === "candidate" ? digest : null,
          };
        });
      }
      stack.repo.upsertExperiment(row);

      const ovRes = await stack.app.request(`/console/v1/experiments/${expId}`, {
        headers: bearer(token),
      });
      expect(ovRes.status).toBe(200);
      const ovJson = (await ovRes.json()) as {
        experiment: {
          rounds: Array<{
            diagnostic_case_scores: {
              baseline: Array<{
                case_id: string;
                score: number;
                duration_ms: number;
                runs: Array<Record<string, unknown>>;
              }>;
              candidate: Array<{
                case_id: string;
                score: number;
                duration_ms: number;
                runs: Array<Record<string, unknown>>;
              }>;
            };
            holdout_case_scores: {
              baseline: Array<{
                case_id: string;
                score: number;
                duration_ms: number;
                runs: Array<Record<string, unknown>>;
              }>;
              candidate: Array<{
                case_id: string;
                score: number;
                duration_ms: number;
                runs: Array<Record<string, unknown>>;
              }>;
            };
          }>;
        };
      };
      const round1 = ovJson.experiment.rounds[0]!;
      expect(round1.diagnostic_case_scores.baseline).toHaveLength(1);
      expect(round1.diagnostic_case_scores.baseline[0]).toMatchObject({
        case_id: diagCaseId,
        duration_ms: 500,
      });
      expect(round1.diagnostic_case_scores.baseline[0]!.runs).toHaveLength(2);
      expect(round1.diagnostic_case_scores.baseline[0]!.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 500,
        final_output: `diag-output-baseline-${diagCaseId}-0`,
        grader_reason: `diag-reason-baseline-${diagCaseId}-0`,
      });

      expect(round1.holdout_case_scores.baseline).toHaveLength(1);
      expect(round1.holdout_case_scores.candidate).toHaveLength(1);
      expect(round1.holdout_case_scores.baseline[0]).toMatchObject({
        case_id: holdoutCaseId,
        duration_ms: 500,
      });
      expect(round1.holdout_case_scores.baseline[0]!.runs).toHaveLength(2);
      expect(round1.holdout_case_scores.baseline[0]!.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 500,
      });
      expect(round1.holdout_case_scores.baseline[0]!.runs[0]).not.toHaveProperty("final_output");
      expect(round1.holdout_case_scores.baseline[0]!.runs[0]).not.toHaveProperty("grader_reason");

      // Case detail for diagnostic case returns diagnostic_eval and omits holdout_eval.
      const diagCaseRes = await stack.app.request(
        `/console/v1/benchmarks/bench-eval-breakdown/cases/${diagCaseId}?exp_id=${expId}`,
        { headers: bearer(token) },
      );
      expect(diagCaseRes.status).toBe(200);
      const diagCaseJson = (await diagCaseRes.json()) as Record<string, unknown>;
      expect(diagCaseJson.diagnostic_eval).toMatchObject({
        exp_id: expId,
        round: 1,
        case_id: diagCaseId,
        baseline: {
          case_id: diagCaseId,
          duration_ms: 500,
        },
        candidate: {
          case_id: diagCaseId,
          duration_ms: 500,
        },
      });
      expect(diagCaseJson).not.toHaveProperty("holdout_eval");

      // Case detail for holdout case returns holdout_eval with comparison and omits diagnostic_eval.
      const holdoutCaseRes = await stack.app.request(
        `/console/v1/benchmarks/bench-eval-breakdown/cases/${holdoutCaseId}?exp_id=${expId}`,
        { headers: bearer(token) },
      );
      expect(holdoutCaseRes.status).toBe(200);
      const holdoutCaseJson = (await holdoutCaseRes.json()) as {
        holdout_eval: {
          exp_id: string;
          round: number;
          case_id: string;
          baseline: { case_id: string; score: number; duration_ms: number; runs: Array<Record<string, unknown>> };
          candidate: { case_id: string; score: number; duration_ms: number; runs: Array<Record<string, unknown>> };
          comparison: { case_id: string; baseline_score: number; candidate_score: number } | null;
        };
      };
      expect(holdoutCaseJson).not.toHaveProperty("diagnostic_eval");
      expect(holdoutCaseJson.holdout_eval).toMatchObject({
        exp_id: expId,
        round: 1,
        case_id: holdoutCaseId,
        baseline: {
          case_id: holdoutCaseId,
          duration_ms: 500,
        },
        candidate: {
          case_id: holdoutCaseId,
          duration_ms: 500,
        },
        comparison: {
          case_id: holdoutCaseId,
        },
      });
      expect(holdoutCaseJson.holdout_eval.candidate.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 500,
      });
      expect(holdoutCaseJson.holdout_eval.candidate.runs[0]).not.toHaveProperty("final_output");
      expect(holdoutCaseJson.holdout_eval.candidate.runs[0]).not.toHaveProperty("grader_reason");

      // split=diagnostic suppresses holdout_eval even for a holdout case.
      const filteredOutRes = await stack.app.request(
        `/console/v1/benchmarks/bench-eval-breakdown/cases/${holdoutCaseId}?exp_id=${expId}&split=diagnostic`,
        { headers: bearer(token) },
      );
      expect(filteredOutRes.status).toBe(200);
      expect(await filteredOutRes.json()).not.toHaveProperty("holdout_eval");
    } finally {
      await stack.close();
    }
  });
});
