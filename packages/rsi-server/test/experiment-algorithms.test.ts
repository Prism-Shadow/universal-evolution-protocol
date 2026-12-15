/**
 * Named RSI algorithms select diagnose and propose per experiment.
 * Evaluation, stage order, and gate policy stay on the process drivers.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ExperimentDrivers } from "../src/experiments/engine.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function readSse(res: Response): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const text = await res.text();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of text.split("\n\n")) {
    const trimmed = block.trim();
    if (trimmed === "") continue;
    let event = "";
    let data = "{}";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data = line.slice(5).trim();
    }
    events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return events;
}

function tagged(name: string, calls: string[]): Pick<ExperimentDrivers, "diagnoseDefects" | "proposeCandidate"> {
  const base = fakeExperimentDrivers();
  let proposeCount = 0;
  let diagnoseCount = 0;
  return {
    async diagnoseDefects(ctx) {
      diagnoseCount += 1;
      calls.push(`${name}:diagnose:${ctx.experiment.expId}`);
      const diagnosis = await base.diagnoseDefects(ctx);
      return {
        ...diagnosis,
        summary: `${name} diagnosis ${diagnoseCount}`,
        input_summary: `${name} diagnose input round ${ctx.round} cases ${ctx.baselineEval.case_scores.length}`,
        raw_reply: `${name}-diagnose-${diagnoseCount}`,
      };
    },
    async proposeCandidate(ctx) {
      proposeCount += 1;
      calls.push(`${name}:propose:${ctx.experiment.expId}`);
      const proposed = await base.proposeCandidate(ctx);
      return {
        ...proposed,
        rationale: `${name} proposal ${proposeCount}`,
        input_summary: `${name} propose input clusters ${ctx.clusters.length}`,
        raw_reply: `${name}-propose-${proposeCount}`,
        repairs: ctx.clusters.map((cluster) => ({
          cluster_id: cluster.cluster_id,
          change: `${name} change`,
          expected_behavior: `${name} behavior`,
        })),
      };
    },
  };
}

describe("per-experiment RSI algorithms", () => {
  const stacks: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.close();
  });

  it("selects each experiment's propose driver and keeps an omitted algorithm on the process drivers", async () => {
    const calls: string[] = [];
    const evaluated: string[] = [];
    const base = fakeExperimentDrivers();
    const alpha = tagged("alpha", calls);
    const beta = tagged("beta", calls);
    const stack = await openStack(() => NOW, {
      experimentDrivers: {
        async evaluateSide(ctx) {
          evaluated.push(ctx.experiment.expId);
          return base.evaluateSide(ctx);
        },
        async proposeCandidate(ctx) {
          calls.push(`default:propose:${ctx.experiment.expId}`);
          return base.proposeCandidate(ctx);
        },
      },
      experimentAlgorithms: { alpha, beta },
    });
    stacks.push(stack);

    await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id: "src-algo",
        project_id: "p1",
        harness_type: "codex",
        connection_modes: ["push"],
      }),
    });
    const conRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", name: "algo-console" }),
    });
    const token = ((await conRes.json()) as { secret: string }).secret;
    const headers = bearer(token, true);

    const session = await stack.app.request("/console/v1/session", { headers: bearer(token) });
    expect(session.status).toBe(200);
    const features = ((await session.json()) as {
      features: { experiment_algorithms: Array<{ name: string }> };
    }).features;
    expect(features.experiment_algorithms.map((item) => item.name)).toEqual(["default", "alpha", "beta"]);

    expect(
      (
        await stack.app.request("/console/v1/benchmarks/import", {
          method: "POST",
          headers,
          body: JSON.stringify({
            format: "official",
            benchmark_id: "bench-algo",
            files: [
              {
                rel_path: "benchmark_config.toml",
                content: 'id = "bench-algo"\ntitle = "Algo"\nstatus = "published"\nruns = 2\n',
              },
              { rel_path: "CASE-001-a/statement/README.md", content: "A\n" },
              { rel_path: "CASE-002-b/statement/README.md", content: "B\n" },
            ],
          }),
        })
      ).status,
    ).toBe(201);

    async function create(algorithm?: string): Promise<string> {
      const res = await stack.app.request("/console/v1/experiments", {
        method: "POST",
        headers,
        body: JSON.stringify({
          source_id: "src-algo",
          benchmark_id: "bench-algo",
          skill_name: "review-helper",
          runs_per_case: 2,
          ...(algorithm !== undefined ? { algorithm } : {}),
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { experiment: { exp_id: string; algorithm: string } };
      return body.experiment.exp_id;
    }

    const unnamed = await create();
    const alphaId = await create("alpha");
    const betaId = await create("beta");
    const created = await stack.app.request("/console/v1/experiments", {
      method: "POST",
      headers,
      body: JSON.stringify({
        source_id: "src-algo",
        benchmark_id: "bench-algo",
        skill_name: "review-helper",
        algorithm: "missing",
      }),
    });
    expect(created.status).toBe(400);

    async function run(expId: string, stage: string): Promise<void> {
      const queued = await stack.app.request(
        `/console/v1/experiments/${expId}/rounds/1/stages/${stage}/run`,
        { method: "POST", headers: bearer(token) },
      );
      expect(queued.status).toBe(202);
      const { run_id: runId } = (await queued.json()) as { run_id: string };
      const events = await readSse(
        await stack.app.request(`/console/v1/runs/${runId}/events`, { headers: bearer(token) }),
      );
      expect(events.at(-1)?.event).toBe("run.completed");
    }

    await run(unnamed, "auto");
    await run(alphaId, "auto");
    await run(betaId, "auto");

    expect(calls.filter((item) => item.startsWith("alpha:propose:"))).toEqual([`alpha:propose:${alphaId}`]);
    expect(calls.filter((item) => item.startsWith("beta:propose:"))).toEqual([`beta:propose:${betaId}`]);
    expect(calls.filter((item) => item.startsWith("default:propose:"))).toEqual([
      `default:propose:${unnamed}`,
    ]);
    expect(evaluated).toEqual(expect.arrayContaining([unnamed, alphaId, betaId]));
    expect(calls.some((item) => item.includes(`alpha:`) && item.includes(betaId))).toBe(false);
    expect(calls.some((item) => item.includes(`beta:`) && item.includes(alphaId))).toBe(false);

    async function overview(expId: string) {
      const res = await stack.app.request(`/console/v1/experiments/${expId}`, { headers: bearer(token) });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        experiment: {
          algorithm: string;
          rounds: Array<{
            algorithm: string;
            diagnosis_summary: string | null;
            diagnose_input_summary: string | null;
            diagnose_raw_reply: string | null;
            propose_rationale: string | null;
            propose_input_summary: string | null;
            propose_raw_reply: string | null;
            propose_repairs: Array<{ cluster_id: string; change: string }>;
            candidate_hash: string | null;
          }>;
        };
      };
    }

    const unnamedView = await overview(unnamed);
    expect(unnamedView.experiment.algorithm).toBe("default");
    expect(unnamedView.experiment.rounds[0]?.algorithm).toBe("default");
    expect(unnamedView.experiment.rounds[0]?.propose_rationale).toContain("diagnostic cluster");

    const alphaView = await overview(alphaId);
    expect(alphaView.experiment.algorithm).toBe("alpha");
    expect(alphaView.experiment.rounds[0]).toMatchObject({
      algorithm: "alpha",
      diagnosis_summary: "alpha diagnosis 1",
      diagnose_input_summary: "alpha diagnose input round 1 cases 1",
      diagnose_raw_reply: "alpha-diagnose-1",
      propose_rationale: "alpha proposal 1",
      propose_input_summary: "alpha propose input clusters 1",
      propose_raw_reply: "alpha-propose-1",
      propose_repairs: [{ change: "alpha change" }],
    });

    const holdout = await stack.app.request(`/console/v1/experiments/${unnamed}/rounds/1/timeline`, {
      headers: bearer(token),
    });
    const history = (await holdout.json()) as {
      events: Array<{ event: string; stage: string; case_id?: string; score?: number }>;
    };
    const holdoutCases = history.events.filter(
      (event) => event.stage === "holdout_eval" && event.event === "case.completed",
    );
    expect(holdoutCases.length).toBeGreaterThan(0);
    for (const event of holdoutCases) {
      expect(event.case_id).toEqual(expect.any(String));
      expect(event.score).toEqual(expect.any(Number));
    }

    await run(alphaId, "propose");
    const attempts = await stack.app.request(`/console/v1/experiments/${alphaId}/rounds/1/attempts`, {
      headers: bearer(token),
    });
    expect(attempts.status).toBe(200);
    const archived = (await attempts.json()) as {
      algorithm: string;
      attempts: Array<{ propose_raw_reply: string | null; candidate_hash: string | null }>;
    };
    expect(archived.algorithm).toBe("alpha");
    expect(archived.attempts).toEqual([
      expect.objectContaining({
        propose_raw_reply: "alpha-propose-1",
        candidate_hash: expect.any(String),
      }),
    ]);
    const rerun = await overview(alphaId);
    expect(rerun.experiment.rounds[0]?.propose_raw_reply).toBe("alpha-propose-2");

    await run(betaId, "diagnose");
    const diagnosisAttempts = await stack.app.request(
      `/console/v1/experiments/${betaId}/rounds/1/attempts`,
      { headers: bearer(token) },
    );
    expect(await diagnosisAttempts.json()).toMatchObject({
      attempts: [expect.objectContaining({ diagnose_raw_reply: "beta-diagnose-1", diagnosis_summary: "beta diagnosis 1" })],
    });

    const row = stack.repo.getExperiment(unnamed)!;
    const state = row.state as { algorithm?: string };
    delete state.algorithm;
    stack.repo.upsertExperiment(row);
    const legacy = await overview(unnamed);
    expect(legacy.experiment.algorithm).toBe("default");
    expect(legacy.experiment.rounds[0]?.algorithm).toBe("default");
  });
});
