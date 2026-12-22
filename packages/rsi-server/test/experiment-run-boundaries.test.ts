/**
 * Experiment-engine run boundaries:
 * - POST /experiments rejects runs_per_case outside 2..50, both for an explicit body value and for
 *   a Benchmark manifest default above the cap.
 * - propose treats only a skill_not_found pull failure as an absent baseline; every other pull
 *   failure fails the stage and the run with its original error code.
 */
import { serve } from "@hono/node-server";
import { RsiError } from "@prismshadow/rsi-protocol";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import type { AdapterClient } from "../src/client/adapter-client.js";
import type { ExperimentState } from "../src/experiments/engine.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function readSse(
  res: Response,
): Promise<Array<{ id: string; event: string; data: Record<string, unknown> }>> {
  const text = await res.text();
  const events: Array<{ id: string; event: string; data: Record<string, unknown> }> = [];
  for (const block of text.split("\n\n")) {
    const trimmed = block.trim();
    if (trimmed === "") continue;
    let id = "";
    let event = "";
    let data = "{}";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data = line.slice(5).trim();
    }
    events.push({ id, event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return events;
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

async function startAutoRun(app: Hono, token: string, expId: string): Promise<string> {
  const runRes = await app.request(`/console/v1/experiments/${expId}/rounds/1/stages/auto/run`, {
    method: "POST",
    headers: bearer(token),
  });
  expect(runRes.status).toBe(202);
  return ((await runRes.json()) as { run_id: string }).run_id;
}

const RUNS_PER_CASE_ERROR = {
  error: {
    code: "invalid_request",
    message: "runs_per_case must be an integer from 2 to 50.",
  },
};

describe("experiment run boundaries", () => {
  it("operates a fresh round through the portable UEP skill without rerunning or deploying", async () => {
    const sourceId = "local";
    const benchmarkId = "bench-local";
    const stack = await openStack(() => NOW, {
      adapterClient: {
        async getInfo() { return { source_id: sourceId, harness_type: "codex" }; },
        async pullSkills() { return { skills: [] }; },
      } as unknown as AdapterClient,
    });
    const server = serve({ fetch: stack.app.fetch, hostname: "127.0.0.1", port: 0 });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      const { token } = await bootstrap(stack.app, {
        sourceId, benchmarkId, connectionModes: ["pull"], endpointUrl: "https://adapter.example.invalid",
      });
      const file = path.join(stack.dir, "handoff.json");
      const handoff = {
        version: 1, driver: "codex", project_id: "p1", agent_id: null, source_id: sourceId,
        l3_url: `http://127.0.0.1:${address.port}`, console_token: token,
      };
      await writeFile(file, JSON.stringify(handoff), { mode: 0o600 });
      const script = fileURLToPath(new URL("../../../skills/uep/scripts/uep.mjs", import.meta.url));
      async function skill(...args: string[]) {
        const { stdout } = await promisify(execFile)(process.execPath, [script, ...args, "--handoff-file", file]);
        expect(stdout).not.toContain(token);
        return JSON.parse(stdout);
      }
      expect(await skill("list")).toMatchObject({ experiments: [], benchmarks: [benchmarkId] });
      await expect(skill("create", sourceId, "helper", benchmarkId, "--runs", "bad"))
        .rejects.toThrow("2 to 50");
      const { exp_id } = await skill("create", sourceId, "helper", benchmarkId, "--runs", "2");
      expect(stack.repo.listExperimentRuns(exp_id)).toHaveLength(0);
      const start = () => skill("start", exp_id, "1");
      const { run_id } = await start();
      await readSse(await stack.app.request(`/console/v1/runs/${run_id}/events`, { headers: bearer(token) }));
      const result = await skill("show", exp_id);
      expect(result).toMatchObject({
        run_id, run_status: "completed", gate_status: "approved", status: "awaiting_deploy",
        stage: null, proof_issued: true, regressions: 0,
      });
      expect(result).not.toHaveProperty("case_comparisons");
      expect(await start()).toEqual(result);
      expect(stack.repo.listExperimentRuns(exp_id)).toHaveLength(1);
      const snapshot = await new BenchmarkStore(stack.dir).readExperimentSidecar("p1", benchmarkId, exp_id);
      expect(snapshot).toMatchObject({ active_run: null, status: "awaiting_deploy" });
      expect(snapshot).not.toHaveProperty("latest_run");
      await writeFile(file, JSON.stringify({ ...handoff, agent_id: "another" }));
      await expect(skill("list")).rejects.toThrow("binding mismatch");
    } finally {
      server.close();
      await stack.close();
    }
  }, 20_000);

  it("refuses to auto-start an old round or retry a run that failed before the first stage", async () => {
    const checkEvaluation = vi.fn(async () => {}).mockRejectedValueOnce(
      new RsiError("unsupported_capability", "Offline", { phase: "eval" }),
    );
    const stack = await openStack(() => NOW, { experimentDrivers: { checkEvaluation } });
    try {
      const { token } = await bootstrap(stack.app, { sourceId: "src-first", benchmarkId: "bench-first" });
      const created = await createExperiment(stack.app, token, {
        source_id: "src-first", benchmark_id: "bench-first", skill_name: "helper",
      });
      const { experiment } = await created.json() as { experiment: { exp_id: string } };
      const expId = experiment.exp_id;
      const path = `/console/v1/experiments/${expId}`;
      const post = (route: string) => stack.app.request(path + "/rounds/" + route, {
        method: "POST", headers: bearer(token),
      });
      expect((await post("next")).status).toBe(200);
      expect((await post("1/start")).status).toBe(409);
      expect(await (await post("2/start")).json()).toMatchObject({
        error: { code: "unsupported_capability" },
      });
      expect(stack.repo.listExperimentRuns(expId)).toHaveLength(0);
      const read = vi.spyOn(BenchmarkStore.prototype, "getBenchmarkDetail")
        .mockRejectedValueOnce(new Error("Benchmark unavailable"));
      let runId: string;
      try {
        const run = await post("2/start");
        expect(run.status).toBe(202);
        runId = ((await run.json()) as { run_id: string }).run_id;
        await readSse(await stack.app.request(`/console/v1/runs/${runId}/events`, { headers: bearer(token) }));
      } finally {
        read.mockRestore();
      }
      expect(stack.repo.getExperiment(expId)?.status).toBe("failed");
      expect((await post("2/start")).status).toBe(409);
      const overview = await stack.app.request(path, { headers: bearer(token) });
      expect(await overview.json()).toMatchObject({
        experiment: { status: "failed", active_run: null, latest_run: { run_id: runId, round: 2, status: "failed" } },
      });
      expect(stack.repo.listExperimentRuns(expId)).toHaveLength(1);
      // A manual retry of an older round must not replace the current round's last result.
      const prior = stack.repo.getExperimentRun(runId)!;
      stack.repo.upsertExperimentRun({ ...prior, runId: "previous", round: 1, status: "running" });
      expect(await (await stack.app.request(path, { headers: bearer(token) })).json()).toMatchObject({
        experiment: {
          active_run: { run_id: "previous", round: 1 },
          latest_run: { run_id: runId, round: 2, events_count: prior.events.length },
        },
      });
    } finally {
      await stack.close();
    }
  });

  it("withholds approval, export and deployment if saving a successful holdout fails", async () => {
    const pushSkills = vi.fn();
    const stack = await openStack(() => NOW, {
      adapterClient: { pushSkills, pullSkills: async () => ({ skills: [] }) } as unknown as AdapterClient,
    });
    const saved = vi.spyOn(BenchmarkStore.prototype, "writeExperimentSidecar")
      .mockImplementation(async (_project, _benchmark, _exp, overview) => {
        if (overview.status === "awaiting_deploy") throw new Error("Save failed");
      });
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-save", benchmarkId: "bench-save", connectionModes: ["pull"],
        endpointUrl: "https://adapter.example.invalid",
      });
      const created = await createExperiment(stack.app, token, {
        source_id: "src-save", benchmark_id: "bench-save", skill_name: "helper",
      });
      const { experiment } = await created.json() as { experiment: { exp_id: string } };
      const expId = experiment.exp_id;
      const runId = await startAutoRun(stack.app, token, expId);
      const events = await readSse(await stack.app.request(`/console/v1/runs/${runId}/events`, {
        headers: bearer(token),
      }));
      expect(events.at(-1)).toMatchObject({ event: "run.failed", data: { message: "Save failed" } });
      expect(events.some((event) => event.event === "proof.issued")).toBe(false);
      const round = (stack.repo.getExperiment(expId)!.state as unknown as ExperimentState).rounds["1"]!;
      expect(round.status).toBe("failed");
      expect(round.verification_proof).toBeUndefined();
      expect(round.gate_status).toBeUndefined();
      for (const action of ["proof-bundle", "deploy"]) {
        const response = await stack.app.request(`/console/v1/experiments/${expId}/rounds/1/${action}`, {
          method: "POST", headers: bearer(token, true),
          body: JSON.stringify({ candidate_hash: round.candidate_hash }),
        });
        expect(response.status).toBe(409);
      }
      expect(pushSkills).not.toHaveBeenCalled();
    } finally {
      saved.mockRestore();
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

  it("fails the propose stage and run when the baseline pull fails with source_unavailable", async () => {
    const adapterClient = {
      async pullSkills() {
        throw new RsiError("source_unavailable", "adapter unreachable", { phase: "skills" });
      },
    } as unknown as AdapterClient;
    const stack = await openStack(() => NOW, { adapterClient });
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-pull-down",
        benchmarkId: "bench-pull-down",
        connectionModes: ["push", "pull"],
        endpointUrl: "https://adapter.example.invalid",
      });
      const expRes = await createExperiment(stack.app, token, {
        source_id: "src-pull-down",
        benchmark_id: "bench-pull-down",
        skill_name: "pull-down-helper",
        runs_per_case: 2,
      });
      expect(expRes.status).toBe(201);
      const expId = ((await expRes.json()) as { experiment: { exp_id: string } }).experiment.exp_id;

      const runId = await startAutoRun(stack.app, token, expId);
      const events = await readSse(
        await stack.app.request(`/console/v1/runs/${runId}/events`, { headers: bearer(token) }),
      );
      expect(events.at(-1)?.event).toBe("run.failed");
      expect(events.at(-1)?.data).toMatchObject({ code: "source_unavailable" });

      const [run] = stack.repo.listExperimentRuns(expId);
      expect(run?.status).toBe("failed");
      expect(run?.error).toMatchObject({ code: "source_unavailable" });

      const ovRes = await stack.app.request(`/console/v1/experiments/${expId}`, {
        headers: bearer(token),
      });
      const ovJson = (await ovRes.json()) as {
        experiment: {
          rounds: Array<{ stages: Record<string, { status: string }> }>;
        };
      };
      expect(ovJson.experiment.rounds[0]?.stages.propose).toMatchObject({ status: "failed" });
      expect(ovJson.experiment.rounds[0]).toMatchObject({ status: "failed" });
    } finally {
      await stack.close();
    }
  });

  it("treats skill_not_found on the baseline pull as an absent baseline", async () => {
    // The adapter pull contract may report a missing skill with skill_not_found; this repo's
    // closed RsiErrorCode union has no such entry, so synthesize the instance the engine sees.
    const pullError = new RsiError("source_unavailable", "skill not found", { phase: "skills" });
    (pullError as unknown as { code: string }).code = "skill_not_found";
    const adapterClient = {
      async pullSkills() {
        throw pullError;
      },
    } as unknown as AdapterClient;
    const stack = await openStack(() => NOW, { adapterClient });
    try {
      const { token } = await bootstrap(stack.app, {
        sourceId: "src-skill-absent",
        benchmarkId: "bench-skill-absent",
        connectionModes: ["push", "pull"],
        endpointUrl: "https://adapter.example.invalid",
      });
      const expRes = await createExperiment(stack.app, token, {
        source_id: "src-skill-absent",
        benchmark_id: "bench-skill-absent",
        skill_name: "absent-helper",
        runs_per_case: 2,
      });
      expect(expRes.status).toBe(201);
      const expId = ((await expRes.json()) as { experiment: { exp_id: string } }).experiment.exp_id;

      const runId = await startAutoRun(stack.app, token, expId);
      const events = await readSse(
        await stack.app.request(`/console/v1/runs/${runId}/events`, { headers: bearer(token) }),
      );
      expect(events.at(-1)?.event).toBe("run.completed");

      const bundleRes = await stack.app.request(
        `/console/v1/experiments/${expId}/rounds/1/proof-bundle`,
        { method: "POST", headers: bearer(token) },
      );
      expect(bundleRes.status).toBe(200);
      expect(await bundleRes.json()).toMatchObject({
        base_hashes: { "absent-helper": "absent" },
      });
    } finally {
      await stack.close();
    }
  });

  it("evolves a seeded computer-use skill from a stalled session trajectory and mini-bench under pareto gate via uep.mjs", async () => {
    const sourceId = "computer-use-agent";
    const benchmarkId = "cu-mini-bench";
    let capturedSeedSessions: unknown[] = [];
    let baselineBundleSeen: string | null = null;
    const defaults = fakeExperimentDrivers();
    const stack = await openStack(() => NOW, {
      experimentDrivers: {
        async evaluateSide(ctx) {
          if (ctx.side === "baseline") {
            baselineBundleSeen = ctx.skillBundle?.name ?? null;
          }
          const baseOut = await defaults.evaluateSide(ctx);
          const isCand = ctx.side === "candidate";
          const durationMs = isCand ? 950 : 4800;
          const costUsd = isCand ? 0.008 : 0.042;
          const tokens = isCand ? { input: 600, output: 200 } : { input: 3200, output: 1100 };
          return {
            ...baseOut,
            agent_state_version: ctx.skillBundle?.content_sha256 ?? baseOut.agent_state_version,
            metrics: { score: 100, cost_usd: costUsd, duration_ms: durationMs, tokens },
            case_scores: baseOut.case_scores.map((item) => ({
              ...item,
              score: 100,
              cost: costUsd,
              duration_ms: durationMs,
              runs: item.runs.map((r) => ({ ...r, score: 100, cost: costUsd, duration_ms: durationMs })),
            })),
          };
        },
        async diagnoseDefects(ctx) {
          capturedSeedSessions = [...(ctx.seedSessions ?? [])];
          return {
            clusters: [
              {
                cluster_id: `cluster-r${ctx.round}-1`,
                label: "Redundant coordinate retry loop before DOM readiness check",
                severity: "high",
                case_ids: [...ctx.baselineEval.case_scores.map((c) => c.case_id)],
                evidence_summary: "Seed session stalled with repeated click timeouts and high token usage.",
              },
            ],
            summary: "Eliminate blind coordinate retries by verifying selector readiness first.",
            input_summary: `seed_sessions=${ctx.seedSessions?.length ?? 0}`,
          };
        },
      },
    });
    const server = serve({ fetch: stack.app.fetch, hostname: "127.0.0.1", port: 0 });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      const sourceRes = await admin(stack.app, "/admin/v1/sources", {
        method: "POST",
        body: JSON.stringify({
          source_id: sourceId,
          project_id: "p1",
          harness_type: "codex",
          access_level: "white_box",
          connection_modes: ["push"],
        }),
      });
      expect(sourceRes.status).toBe(201);
      const tokenRes = await admin(stack.app, "/admin/v1/console-tokens", {
        method: "POST",
        body: JSON.stringify({ project_id: "p1", name: "cu-console", scopes: ["experiment:read", "experiment:run"] }),
      });
      expect(tokenRes.status).toBe(201);
      const token = ((await tokenRes.json()) as { secret: string }).secret;

      const handoffFile = path.join(stack.dir, "cu-handoff.json");
      await writeFile(
        handoffFile,
        JSON.stringify({
          version: 1,
          driver: "codex",
          project_id: "p1",
          agent_id: null,
          source_id: sourceId,
          l3_url: `http://127.0.0.1:${address.port}`,
          console_token: token,
        }),
        { mode: 0o600 },
      );

      const sessionFile = path.join(stack.dir, "stalled-cu-session.json");
      await writeFile(
        sessionFile,
        JSON.stringify({
          session_id: "ses_stalled_cu_01",
          status: "completed",
          active_skills: ["computer-use"],
          summary: { duration_ms: 18400, turn_count: 6, tool_call_count: 5, error_count: 3 },
          records: [
            {
              id: "r1",
              seq: 1,
              ts: "2026-04-03T12:00:00.000Z",
              type: "model_msg",
              payload: { role: "assistant", type: "tool_call", call_id: "c1", name: "computer_click", input: { x: 420, y: 310 } },
            },
            {
              id: "r2",
              seq: 2,
              ts: "2026-04-03T12:00:05.000Z",
              type: "model_msg",
              payload: { role: "tool", type: "tool_result", call_id: "c1", is_error: true, output: "Timeout waiting for modal overlay to close" },
            },
            {
              id: "r3",
              seq: 3,
              ts: "2026-04-03T12:00:06.000Z",
              type: "usage",
              payload: { input_tokens: 4800, output_tokens: 1200 },
            },
          ],
        }),
      );

      const miniBenchFile = path.join(stack.dir, "mini-bench.json");
      await writeFile(
        miniBenchFile,
        JSON.stringify({
          title: "Computer Use Modal Efficiency Mini-Bench",
          cases: [
            { id: "modal-dismiss", statement: "Dismiss the blocking modal and submit form.", rubric: "100 pts: submits form without redundant clicks." },
            { id: "table-filter", statement: "Filter table row and export CSV.", rubric: "100 pts: exports CSV cleanly." },
          ],
        }),
      );

      const skillDir = path.join(stack.dir, "computer-use-skill");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: computer-use\ndescription: Drive desktop and browser UI.\n---\n\n# Computer Use\nClick target coordinates.\n",
      );

      const script = fileURLToPath(new URL("../../../skills/uep/scripts/uep.mjs", import.meta.url));
      async function skill(...args: string[]) {
        const { stdout } = await promisify(execFile)(process.execPath, [script, ...args, "--handoff-file", handoffFile]);
        return JSON.parse(stdout);
      }

      const importedSession = await skill("import-session", sourceId, sessionFile);
      expect(importedSession).toMatchObject({
        source_id: sourceId,
        session_id: "ses_stalled_cu_01",
        accepted: "stored",
      });

      const importedBench = await skill("import-bench", benchmarkId, miniBenchFile);
      expect(importedBench).toMatchObject({
        benchmark_id: benchmarkId,
        case_count: 2,
      });

      const created = await skill(
        "create",
        sourceId,
        "computer-use",
        benchmarkId,
        "--skill-dir",
        skillDir,
        "--seed-session",
        "ses_stalled_cu_01",
        "--gate",
        "pareto",
        "--runs",
        "2",
      );
      expect(created).toMatchObject({
        source_id: sourceId,
        benchmark_id: benchmarkId,
        gate_policy: "pareto",
        seed_session_ids: ["ses_stalled_cu_01"],
      });

      const started = await skill("start", created.exp_id, "1");
      expect(started.run_id).toMatch(/^run_/);

      // Verify experiment:read token can also subscribe to /runs/:runId/progress SSE
      const progressEvents = await readSse(
        await stack.app.request(`/console/v1/runs/${started.run_id}/progress`, { headers: bearer(token) }),
      );
      expect(progressEvents.at(-1)?.event).toBe("run.completed");

      const finalReport = await skill("show", created.exp_id);
      expect(finalReport).toMatchObject({
        exp_id: created.exp_id,
        status: "awaiting_deploy",
        gate_policy: "pareto",
        pareto_improved: true,
        gate_status: "approved",
        proof_issued: true,
        diagnostic: { baseline: 100, candidate: 100 },
        holdout: { baseline: 100, candidate: 100 },
      });
      expect(baselineBundleSeen).toBe("computer-use");
      expect(capturedSeedSessions).toHaveLength(1);
      expect(capturedSeedSessions[0]).toMatchObject({
        session_id: "ses_stalled_cu_01",
        token_usage: { input_tokens: 4800, output_tokens: 1200 },
        tool_calls: [{ name: "computer_click", is_error: true }],
      });

      // Verify uep.mjs bind-source registers a custom adapter source and writes owner-only handoff + credentials
      await writeFile(path.join(stack.dir, "admin-token"), "admin-test-token", { mode: 0o600 });
      const boundHandoff = path.join(stack.dir, "pi-handoff.json");
      const boundCreds = path.join(stack.dir, "pi-creds.json");
      const { stdout: bindOut } = await promisify(execFile)(
        process.execPath,
        [
          script,
          "bind-source",
          "pi-custom-agent",
          "http://127.0.0.1:7375",
          "--driver",
          "custom",
          "--handoff-file",
          boundHandoff,
          "--credentials-file",
          boundCreds,
        ],
        {
          env: {
            ...process.env,
            RSI_SERVER_HOME: stack.dir,
            RSI_L3_URL: `http://127.0.0.1:${address.port}`,
            RSI_PROJECT_ID: "p1",
          },
        },
      );
      expect(JSON.parse(bindOut)).toMatchObject({
        ok: true,
        source_id: "pi-custom-agent",
        endpoint_url: "http://127.0.0.1:7375",
        driver: "custom",
      });
    } finally {
      server.close();
      await stack.close();
    }
  }, 20_000);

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
    const defaults = fakeExperimentDrivers();
    const stack = await openStack(() => NOW, {
      experimentDrivers: {
        async evaluateSide(ctx) {
          const out = await defaults.evaluateSide(ctx);
          return {
            ...out,
            case_scores: out.case_scores.map((cs) => ({
              ...cs,
              runs: cs.runs.map((run, idx) => ({
                ...run,
                ...(ctx.splitName === "diagnostic"
                  ? {
                      diagnostic: {
                        final_output: `diag-output-${ctx.side}-${cs.case_id}-${idx}`,
                        grader_reason: `diag-reason-${ctx.side}-${cs.case_id}-${idx}`,
                        mounted_skill_sha256: ctx.skillBundle?.content_sha256 ?? null,
                      },
                    }
                  : {}),
              })),
            })),
          };
        },
      },
    });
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

      const runId = await startAutoRun(stack.app, token, expId);
      const events = await readSse(
        await stack.app.request(`/console/v1/runs/${runId}/events`, { headers: bearer(token) }),
      );
      expect(events.at(-1)?.event).toBe("run.completed");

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
        duration_ms: 1200,
      });
      expect(round1.diagnostic_case_scores.baseline[0]!.runs).toHaveLength(2);
      expect(round1.diagnostic_case_scores.baseline[0]!.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 1200,
        final_output: `diag-output-baseline-${diagCaseId}-0`,
        grader_reason: `diag-reason-baseline-${diagCaseId}-0`,
      });

      expect(round1.holdout_case_scores.baseline).toHaveLength(1);
      expect(round1.holdout_case_scores.candidate).toHaveLength(1);
      expect(round1.holdout_case_scores.baseline[0]).toMatchObject({
        case_id: holdoutCaseId,
        duration_ms: 1200,
      });
      expect(round1.holdout_case_scores.baseline[0]!.runs).toHaveLength(2);
      expect(round1.holdout_case_scores.baseline[0]!.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 1200,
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
          duration_ms: 1200,
        },
        candidate: {
          case_id: diagCaseId,
          duration_ms: 1200,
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
          duration_ms: 1200,
        },
        candidate: {
          case_id: holdoutCaseId,
          duration_ms: 1200,
        },
        comparison: {
          case_id: holdoutCaseId,
        },
      });
      expect(holdoutCaseJson.holdout_eval.candidate.runs[0]).toMatchObject({
        run_index: 0,
        duration_ms: 1200,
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
