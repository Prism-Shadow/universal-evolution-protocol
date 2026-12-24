/**
 * Named RSI algorithms select diagnose and propose per experiment.
 * Evaluation, stage order, and gate policy stay on the process drivers.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeSkillBundleSha256, type SkillBundle } from "@prismshadow/rsi-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_EXPERIMENT_ALGORITHMS,
  GEPA_EXPERIMENT_ALGORITHM,
  REFLEXION_EXPERIMENT_ALGORITHM,
} from "../src/experiments/algorithms.js";
import {
  createBuiltinExperimentAlgorithms,
  GEPA_DIAGNOSE_SYSTEM_PROMPT,
  GEPA_PROPOSE_SKILL_SYSTEM_PROMPT,
  REFLEXION_DIAGNOSE_SYSTEM_PROMPT,
  REFLEXION_PROPOSE_SKILL_SYSTEM_PROMPT,
} from "../src/experiments/drivers/builtin-algorithms.js";
import type { ExperimentDrivers, SideEvalOutput } from "../src/experiments/engine.js";
import type { RsiExperimentRow, RsiSourceRow } from "../src/store/types.js";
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

    const changed = stack.repo.getExperiment(alphaId)!;
    changed.state.algorithm_version = "unavailable-version";
    stack.repo.upsertExperiment(changed);
    const retry = await stack.app.request(`/console/v1/experiments/${alphaId}/rounds/1/stages/propose/run`, {
      method: "POST", headers: bearer(token),
    });
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: { code: "unsupported_capability" } });

    const row = stack.repo.getExperiment(unnamed)!;
    const state = row.state as { algorithm?: string };
    delete state.algorithm;
    delete row.state.algorithm_version;
    delete row.state.requested_algorithm;
    stack.repo.upsertExperiment(row);
    const legacy = await overview(unnamed);
    expect(legacy.experiment.algorithm).toBe("default");
    expect(legacy.experiment.rounds[0]?.algorithm).toBe("default");
  });

  it("executes built-in reflexion and gepa algorithms with Harbor evidence and Pareto candidate selection", async () => {
    expect(BUILTIN_EXPERIMENT_ALGORITHMS).toEqual(["default", "skillopt", "uepopt", "reflexion", "gepa"]);
    for (const prompt of [
      REFLEXION_DIAGNOSE_SYSTEM_PROMPT,
      REFLEXION_PROPOSE_SKILL_SYSTEM_PROMPT,
      GEPA_DIAGNOSE_SYSTEM_PROMPT,
      GEPA_PROPOSE_SKILL_SYSTEM_PROMPT,
    ]) {
      expect(prompt).toContain("NEVER");
      expect(prompt).not.toMatch(/\b(SQL|CTE|surrogate|timestamp)\b/i);
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "rsi-builtin-algo-"));
    try {
      await writeFile(
        path.join(tempDir, "uep-trial-summaries.json"),
        JSON.stringify([
          {
            case_id: "CASE-FAIL",
            session_id: "sess-fail-1",
            score: 0,
            tool_calls: 4,
            verifier_tail: "AssertionError: output mismatch",
            last_agent_message: "Done.",
          },
          {
            case_id: "CASE-PASS",
            session_id: "sess-pass-1",
            score: 100,
            tool_calls: 2,
            verifier_tail: "PASS",
            last_agent_message: "Verified.",
          },
        ]),
        "utf8",
      );

      const promptsSeen: Array<{ system: string; user: string }> = [];
      const baseContent = "---\nname: helper\ndescription: test\n---\n# Helper\nBase rule.\n";
      const baseBundle: SkillBundle = {
        name: "helper",
        kind: "skill",
        content_sha256: computeSkillBundleSha256([
          { rel_path: "SKILL.md", bytes: Buffer.from(baseContent, "utf8") },
        ]),
        files: [{ rel_path: "SKILL.md", encoding: "utf8", content: baseContent }],
      };

      const builtins = createBuiltinExperimentAlgorithms({
        benchmarks: {
          async getCaseDetail(_projectId, _benchmarkId, caseId) {
            return {
              case: {
                case_id: caseId,
                title: caseId,
                statement: `Solve ${caseId}`,
                rubric: `Verify ${caseId}`,
              },
              workspace: [],
            };
          },
        },
        model: {
          async completeJson<T>(args: { system: string; user: string }): Promise<T> {
            promptsSeen.push(args);
            const parsedUser = JSON.parse(args.user) as Record<string, unknown>;
            if (args.system === REFLEXION_DIAGNOSE_SYSTEM_PROMPT) {
              return {
                summary: "Reflexion textual gradient summary",
                critiques: [
                  {
                    case_id: "CASE-FAIL",
                    label: "Missing self-verification step",
                    severity: "high",
                    textual_gradient: "Add an explicit post-execution output check before finishing.",
                  },
                ],
              } as T;
            }
            if (args.system === REFLEXION_PROPOSE_SKILL_SYSTEM_PROMPT) {
              return {
                rationale: "Applied textual gradient to enforce output verification",
                files: [
                  {
                    rel_path: "SKILL.md",
                    encoding: "utf8",
                    content: `${baseContent}\n## Verification\nAlways verify outputs before completion.\n`,
                  },
                ],
              } as T;
            }
            if (args.system === GEPA_DIAGNOSE_SYSTEM_PROMPT) {
              if ((parsedUser.passing_anchors as unknown[]).length === 2) {
                expect(parsedUser.failing_cases).toEqual([]);
                return { summary: "No defects", clusters: [] } as T;
              }
              expect(parsedUser.passing_anchors).toHaveLength(1);
              expect(parsedUser.failing_cases).toHaveLength(1);
              return {
                summary: "GEPA contrastive diagnosis",
                preserved_invariants: ["Preserve concise structured steps"],
                clusters: [
                  {
                    label: "Boundary verification gap",
                    severity: "high",
                    case_ids: ["CASE-FAIL"],
                    evidence_summary: "Verify output constraints prior to final response.",
                  },
                ],
              } as T;
            }
            if (args.system === GEPA_PROPOSE_SKILL_SYSTEM_PROMPT) {
              return {
                selected_variant_id: "v2",
                rationale: "Selected Pareto-optimal checklist candidate",
                candidates: [
                  {
                    variant_id: "v1",
                    strategy: "minimal-guard",
                    rationale: "Minimal edit",
                    scores: { coverage: 70, non_regression: 90, conciseness: 95 },
                    repairs: [
                      {
                        cluster_id: "gepa-r1-1",
                        change: "Add minimal note",
                        expected_behavior: "Checks output",
                      },
                    ],
                    files: [
                      {
                        rel_path: "SKILL.md",
                        encoding: "utf8",
                        content: `${baseContent}\nCheck output.\n`,
                      },
                    ],
                  },
                  {
                    variant_id: "v2",
                    strategy: "pareto-checklist",
                    rationale: "Balanced coverage and non-regression guardrails",
                    scores: { coverage: 95, non_regression: 95, conciseness: 90 },
                    repairs: [
                      {
                        cluster_id: "gepa-r1-1",
                        change: "Add invariant-preserving verification checklist",
                        expected_behavior: "Validates output contract without altering passing workflow",
                      },
                    ],
                    files: [
                      {
                        rel_path: "SKILL.md",
                        encoding: "utf8",
                        content: `${baseContent}\n## Pareto Checklist\nValidate all output invariants before completion.\n`,
                      },
                    ],
                  },
                ],
              } as T;
            }
            throw new Error(`Unexpected system prompt: ${args.system}`);
          },
        },
      });

      const exp = {
        expId: "exp_builtin",
        projectId: "p1",
        benchmarkId: "bench-1",
        skillName: "helper",
        targetKind: "skill",
        operation: "bind_artifact",
        targetId: "skill:helper",
      } as unknown as RsiExperimentRow;
      const source = { sourceId: "src-1" } as unknown as RsiSourceRow;
      const baselineEval: SideEvalOutput = {
        agent_state_version: baseBundle.content_sha256,
        summary: tempDir,
        summary_title: "harbor diagnostic",
        metrics: {
          score: 50,
          tokens: { input: 10, output: 10 },
        },
        data_coverage: {
          sessions: 2,
          excluded_sessions: 0,
          domains: {
            messages: { available: 2, partial: 0, unavailable: 0, unknown: 0 },
            tool_calls: { available: 2, partial: 0, unavailable: 0, unknown: 0 },
            skill_usage: { available: 2, partial: 0, unavailable: 0, unknown: 0 },
            subagents: { available: 0, partial: 0, unavailable: 0, unknown: 2 },
            raw_log: { available: 2, partial: 0, unavailable: 0, unknown: 0 },
          },
        },
        case_scores: [
          { case_id: "CASE-FAIL", score: 0, cost: null, duration_ms: 10, runs: [] },
          { case_id: "CASE-PASS", score: 100, cost: null, duration_ms: 10, runs: [] },
        ],
      };

      const reflexionDiag = await builtins[REFLEXION_EXPERIMENT_ALGORITHM]!.diagnoseDefects({
        experiment: exp,
        source,
        round: 1,
        baselineEval,
      });
      expect(reflexionDiag.input_summary).toContain("reflexion: round 1; diagnostic cases 2; mean score 50");
      expect(reflexionDiag.clusters).toEqual([
        {
          cluster_id: "reflexion-r1-1",
          label: "Missing self-verification step",
          severity: "high",
          case_ids: ["CASE-FAIL"],
          evidence_summary: "Add an explicit post-execution output check before finishing.",
        },
      ]);
      expect(promptsSeen[0]?.user).toContain("AssertionError: output mismatch");

      const reflexionProp = await builtins[REFLEXION_EXPERIMENT_ALGORITHM]!.proposeCandidate({
        experiment: exp,
        source,
        round: 1,
        baseBundle,
        clusters: reflexionDiag.clusters,
      });
      expect(reflexionProp.skill_bundle?.files[0]?.content).toContain("Always verify outputs");
      expect(reflexionProp.repairs).toHaveLength(1);
      expect(reflexionProp.input_summary).toContain("reflexion: round 1");

      const gepaDiag = await builtins[GEPA_EXPERIMENT_ALGORITHM]!.diagnoseDefects({
        experiment: exp,
        source,
        round: 1,
        baselineEval,
      });
      expect(gepaDiag.summary).toContain("[Invariants: Preserve concise structured steps]");
      expect(gepaDiag.input_summary).toContain("gepa: round 1; diagnostic cases 2; mean score 50 (pass=1, fail=1)");
      expect(gepaDiag.clusters[0]?.cluster_id).toBe("gepa-r1-1");

      const gepaProp = await builtins[GEPA_EXPERIMENT_ALGORITHM]!.proposeCandidate({
        experiment: exp,
        source,
        round: 1,
        baseBundle,
        clusters: gepaDiag.clusters,
      });
      expect(gepaProp.skill_bundle?.files[0]?.content).toContain("Pareto Checklist");
      expect(gepaProp.rationale).toContain("[GEPA v2 · pareto-checklist]");
      expect(gepaProp.input_summary).toContain("candidates 2; selected v2");
      const perfect = await builtins[GEPA_EXPERIMENT_ALGORITHM]!.diagnoseDefects({
        experiment: exp, source, round: 1,
        baselineEval: {
          ...baselineEval,
          metrics: { ...baselineEval.metrics, score: 100 },
          case_scores: baselineEval.case_scores.map((item) => ({ ...item, score: 100 })),
        },
      });
      expect(perfect.clusters).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
