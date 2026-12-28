/**
 * Reference experiment drivers over the L2 eval lifecycle and an OpenAI-compatible model:
 * - evaluateSide runs each case/case-run through eval.run and grades the final output.
 * - diagnoseDefects turns the baseline scores into clusters.
 * - proposeCandidate builds a validated SkillBundle from the model's files.
 */
import { describe, expect, it, vi } from "vitest";
import {
  computeSkillBundleSha256,
  EVAL_LIMITS,
  type EvalRunResult,
  type HarnessInfo,
  type SkillBundle,
} from "@prismshadow/rsi-protocol";
import type { RunEvaluationInput } from "@prismshadow/rsi-eval-cell";
import { assertDiagnosticProgress, type SideEvalOutput } from "../src/experiments/engine.js";
import { coversClusters, createReferenceExperimentDrivers } from "../src/experiments/drivers/reference.js";
import {
  createExperimentModelClient,
  type ExperimentModelClient,
} from "../src/experiments/model/client.js";
import type { RsiExperimentRow } from "../src/store/types.js";
import { NOW, source } from "./helpers.js";

function skillBundle(name: string, body: string): SkillBundle {
  const content = `---\nname: ${name}\ndescription: test\n---\n\n${body}\n`;
  return {
    name,
    kind: "skill",
    content_sha256: computeSkillBundleSha256([
      { rel_path: "SKILL.md", bytes: Buffer.from(content, "utf8") },
    ]),
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
}

const platformBackend = {
  kind: "docker" as const,
  command: () => ({ command: "docker", args: [] }),
};

function completedCell(
  sessionId: string,
  workspace_diff?: EvalRunResult["workspace_diff"],
): EvalRunResult {
  return {
    status: "completed",
    session_id: sessionId,
    duration_ms: 100,
    cost_usd: 0.01,
    final_output: "answer",
    artifacts: [],
    candidate_hashes: {},
    ...(workspace_diff !== undefined ? { workspace_diff } : {}),
  };
}

function caseDetail() {
  return {
    benchmark_id: "bench-1",
    case: {
      case_id: "CASE-1",
      statement: "Do the task",
      rubric: "100 pts",
      workspace_files: ["a.txt"],
    },
    workspace: [{ rel_path: "a.txt", encoding: "utf8" as const, content: "x", bytes: 1 }],
    evaluations: [],
  };
}

function experiment(): RsiExperimentRow {
  return {
    expId: "exp-1",
    projectId: "p1",
    sourceId: "src-1",
    agentId: null,
    benchmarkId: "bench-1",
    benchmarkContentSha256: "b".repeat(64),
    skillName: "helper",
    evalEnvironment: "target_harness",
    runsPerCase: 2,
    runtime: { provider: "custom", model_id: "judge", thinking: "medium" },
    gatePolicy: "score_strict",
    splitLocked: false,
    currentRound: 1,
    status: "created",
    state: { rounds: {} },
    etag: "",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

function model(overrides: Partial<ExperimentModelClient> = {}): ExperimentModelClient {
  return {
    async completeJson<T>(args: { system: string; user: string }): Promise<T> {
      if (args.system.includes("diagnose benchmark failures")) {
        return {
          summary: "Missing checks",
          clusters: [
            {
              label: "Missing verification",
              severity: "high",
              case_ids: ["CASE-1"],
              evidence_summary: "No final check",
            },
          ],
        } as T;
      }
      if (args.system.includes("improve")) {
        return {
          rationale: "Add a final check",
          files: [{ rel_path: "SKILL.md", content: "---\nname: helper\n---\ncheck\n" }],
        } as T;
      }
      return { score: 80, reason: "ok" } as T;
    },
    ...overrides,
  };
}

describe("reference experiment drivers", () => {
  it("checks target availability without sending eval requests or requiring L2 for a mirror", async () => {
    const { checkEvaluation } = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() },
      benchmarks: { getCaseDetail: vi.fn() },
      model: model(),
      platformMirror: { stateDir: "/unused", backend: platformBackend, codexHomeSource: "/unused" },
    });
    const target = source("src-1", "p1", { connectionModes: ["pull"] });
    target.capabilities = { ...target.capabilities, eval: { run: true } };
    const ctx = { experiment: experiment(), source: target };
    const info = { capabilities: { eval: { run: false } } } as HarnessInfo;
    await expect(checkEvaluation!({ ...ctx, info })).rejects.toThrow("eval.run");
    info.capabilities.eval.run = true;
    await expect(checkEvaluation!({ ...ctx, info })).resolves.toBeUndefined();
    ctx.experiment.evalEnvironment = "platform_mirror";
    await expect(checkEvaluation!(ctx)).resolves.toBeUndefined();
  });

  it("evaluates every case run through eval.run and grades the final output", async () => {
    const baseline = skillBundle("helper", "baseline");
    const runEval = vi.fn(async () => ({ job_id: "job-1", state: "queued" as const }));
    let applied: Record<string, string> = { helper: baseline.content_sha256 };
    const getEvalJob = vi.fn(async () => ({
      job_id: "job-1",
      state: "completed" as const,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      result: {
        status: "completed" as const,
        session_id: "eval-session",
        duration_ms: 100,
        cost_usd: 0.01,
        final_output: "answer",
        artifacts: [],
        candidate_hashes: applied,
      },
    }));
    const pullSkills = vi.fn(async () => ({
      pulled_at: NOW.toISOString(),
      skills: [baseline],
    }));
    const getCaseDetail = vi.fn(async () => ({
      benchmark_id: "bench-1",
      case: {
        case_id: "CASE-1",
        statement: "Do the task",
        rubric: "100 pts",
        workspace_files: ["a.txt"],
      },
      workspace: [{ rel_path: "a.txt", encoding: "utf8" as const, content: "x", bytes: 1 }],
      evaluations: [],
    }));

    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval, getEvalJob, pullSkills } as never,
      benchmarks: { getCaseDetail } as never,
      model: model(),
      optimizerModel: { completeJson: async () => { throw new Error("Never send grading data to the optimizer"); } },
      pollIntervalMs: 1,
    });
    const onCaseDone = vi.fn();
    const result = (await drivers.evaluateSide!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: null,
      onCaseDone,
    })) as SideEvalOutput;

    expect(runEval).toHaveBeenCalledTimes(2);
    expect(runEval).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({
      run_id: result.case_scores[0]!.runs[0]!.run_id,
    }));
    expect(pullSkills).toHaveBeenCalledTimes(1);
    expect(result.case_scores[0]?.runs).toHaveLength(2);
    expect(result.case_scores[0]?.score).toBe(80);
    expect(result.metrics.score).toBe(80);
    expect(result.case_scores[0]!.runs[0]!.diagnostic).toMatchObject({
      final_output: "answer",
      grader_reason: "ok",
      mounted_skill_sha256: baseline.content_sha256,
    });
    expect(result.data_coverage.sessions).toBe(2);

    for (const frozen of [baseline, null]) {
      applied = frozen ? { helper: frozen.content_sha256 } : {};
      const held = await drivers.evaluateSide!({
        experiment: experiment(),
        source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
        round: 1,
        splitName: "holdout",
        side: "baseline",
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
        skillBundle: frozen,
      });
      expect(held.case_scores[0]!.runs[0]).not.toHaveProperty("diagnostic");
      expect(held.agent_state_version).toBe(frozen?.content_sha256 ?? "absent");
      expect(pullSkills).toHaveBeenCalledTimes(1);
    }
    applied = { helper: "0".repeat(64) };
    await expect(drivers.evaluateSide!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      splitName: "holdout",
      side: "candidate",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: baseline,
    })).rejects.toMatchObject({ code: "unsupported_data" });
    expect(onCaseDone).toHaveBeenCalledWith("CASE-1", 80);
  });

  it.each(["grading_failed", "execution_timeout", "execution_failed", "evaluation_unconfirmed"] as const)(
    "checkpoints the first result before a subsequent %s and never replays the grader", async failure => {
      let firstSettled!: () => void;
      const firstReady = new Promise<void>(resolve => { firstSettled = resolve; });
      const onTrial = vi.fn((_row: { trial_id: string; grader_tokens?: unknown }) => { firstSettled(); });
      const runEval = vi.fn(async () => {
        if (runEval.mock.calls.length === 1) return { ...completedCell("one"), tokens: { input: 80, output: 2 } };
        await firstReady;
        expect(onTrial).toHaveBeenCalledTimes(1);
        if (failure === "evaluation_unconfirmed") throw new DOMException("uncertain", "TimeoutError");
        if (failure === "execution_timeout") return { job_id: "two", state: "queued" };
        return { ...completedCell("two"), status: failure === "execution_failed" ? "failed" : "completed" };
      });
      const completeJsonDetailed = vi.fn(async () => ({
        raw: "private", value: { score: completeJsonDetailed.mock.calls.length === 1 ? 0 : "invalid" },
        metrics: { tokens: { input: 30, cached_input: 10, output: 5 } },
      }));
      const drivers = createReferenceExperimentDrivers({
        adapterClient: { runEval, getEvalJob: async () => ({ state: "timeout" }), pullSkills: vi.fn() } as never,
        benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
        model: model({ completeJsonDetailed: completeJsonDetailed as never }),
      });
      const evaluation = drivers.evaluateSide!({
        experiment: experiment(), source: source("src-1", "p1", { connectionModes: ["pull"] }),
        round: 1, splitName: "holdout", side: "baseline", skillBundle: null, onTrial,
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      });
      await expect(evaluation).rejects.toMatchObject(failure === "evaluation_unconfirmed"
        ? { name: "TimeoutError" } : { reason: failure, retryable: false });
      expect(runEval).toHaveBeenCalledTimes(2);
      expect(onTrial).toHaveBeenCalledTimes(2);
      const [first, second] = onTrial.mock.calls.map(([row]) => row);
      expect(first).toMatchObject({ score: 0, session_id: "one", tokens: { input: 80, output: 2 },
        grader_tokens: { input: 30, cached_input: 10, uncached_input: 20, output: 5 } });
      expect(second).toMatchObject({ score: null, failure });
      expect(second!.trial_id).not.toBe(first!.trial_id);
      expect(JSON.stringify(onTrial.mock.calls)).not.toMatch(/answer|private/);
      expect(completeJsonDetailed).toHaveBeenCalledTimes(failure === "grading_failed" ? 2 : 1);
      if (failure === "grading_failed") expect(second!.grader_tokens).toMatchObject({ input: 30, output: 5 });
    },
  );

  it("executes independent repeat trials with default concurrency 2, configurable limits, deterministic order, and bounded holdout concurrency", async () => {
    let active = 0;
    let peak = 0;
    let seq = 0;
    const resolvers: Array<() => void> = [];
    const runEval = vi.fn(async () => {
      const idx = ++seq;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => { resolvers.push(resolve); });
      active -= 1;
      return { ...completedCell(`sess-${idx}`), tokens: { input: idx * 10, output: idx } };
    });
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval, getEvalJob: vi.fn(), pullSkills: vi.fn(async () => ({ pulled_at: NOW.toISOString(), skills: [] })) } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: {
        async completeJson<T>({ user }: { user: string }) {
          return { score: JSON.parse(user).final_output === "answer" ? 80 : 0, reason: "ok" } as T;
        },
        async completeJsonDetailed<T>({ user }: { user: string }) {
          const parsed = JSON.parse(user);
          return { raw: "ok", value: { score: parsed.case_id ? 80 : 0, reason: "ok" } as T };
        },
      },
    });
    const onTrial = vi.fn();
    const exp = { ...experiment(), runsPerCase: 4 };
    const evalPromise = drivers.evaluateSide!({
      experiment: exp,
      source: source("src-1", "p1", { connectionModes: ["pull"] }),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: null,
      onTrial,
    });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(peak).toBe(2);
    // Resolve trial 2 before trial 1 to prove output and onTrial preserve repeat index order.
    resolvers[1]!();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onTrial).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    expect(peak).toBe(2);
    resolvers[0]!();
    await vi.waitFor(() => expect(onTrial).toHaveBeenCalledTimes(2));
    expect(onTrial.mock.calls.map(([row]) => row.session_id)).toEqual(["sess-1", "sess-2"]);
    await vi.waitFor(() => expect(resolvers).toHaveLength(4));
    resolvers[2]!();
    resolvers[3]!();
    const out = await evalPromise;
    expect(out.case_scores[0]!.runs.map(r => r.session_id)).toEqual(["sess-1", "sess-2", "sess-3", "sess-4"]);
    expect(onTrial.mock.calls.map(([row]) => row.session_id)).toEqual(["sess-1", "sess-2", "sess-3", "sess-4"]);
    expect(out.metrics.tokens).toEqual({ input: 100, output: 10 });

    // Holdout running both baseline and candidate concurrently must share the experiment's concurrency cap (3).
    active = 0;
    peak = 0;
    seq = 0;
    resolvers.length = 0;
    const holdoutExp = { ...experiment(), expId: "exp-holdout-cap", runsPerCase: 3, state: { concurrency: 3, rounds: {} } };
    const candBundle = skillBundle("helper", "candidate");
    const candRunEval = vi.fn(async (_src, req) => {
      const idx = ++seq;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => { resolvers.push(resolve); });
      active -= 1;
      const hashes = req.candidate_skills?.length ? { helper: candBundle.content_sha256 } : {};
      return { ...completedCell(`hold-${idx}`), candidate_hashes: hashes };
    });
    const sharedDrivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: candRunEval, getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
    });
    const both = Promise.all([
      sharedDrivers.evaluateSide!({
        experiment: holdoutExp,
        source: source("src-1", "p1", { connectionModes: ["pull"] }),
        round: 1,
        splitName: "holdout",
        side: "baseline",
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
        skillBundle: null,
      }),
      sharedDrivers.evaluateSide!({
        experiment: holdoutExp,
        source: source("src-1", "p1", { connectionModes: ["pull"] }),
        round: 1,
        splitName: "holdout",
        side: "candidate",
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
        skillBundle: candBundle,
      }),
    ]);
    await vi.waitFor(() => expect(resolvers.length).toBe(3));
    expect(peak).toBe(3);
    for (const done of resolvers.splice(0)) done();
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    for (const done of resolvers.splice(0)) done();
    const [holdBase, holdCand] = await both;
    expect(peak).toBeLessThanOrEqual(3);
    expect(holdBase.case_scores[0]!.runs).toHaveLength(3);
    expect(holdCand.case_scores[0]!.runs).toHaveLength(3);
    expect(holdBase.case_scores[0]!.runs[0]).not.toHaveProperty("diagnostic");
    expect(holdCand.case_scores[0]!.runs[0]).not.toHaveProperty("diagnostic");

    // If onTrial throws, stopCase prevents scheduling further trials, drains active work, and rethrows.
    let callCount = 0;
    const stopDrivers = createReferenceExperimentDrivers({
      concurrency: 1,
      adapterClient: {
        runEval: vi.fn(async () => completedCell(`stop-${++callCount}`)),
        getEvalJob: vi.fn(),
        pullSkills: vi.fn(async () => ({ pulled_at: NOW.toISOString(), skills: [] })),
      } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
    });
    await expect(
      stopDrivers.evaluateSide!({
        experiment: { ...experiment(), runsPerCase: 4 },
        source: source("src-1", "p1", { connectionModes: ["pull"] }),
        round: 1,
        splitName: "diagnostic",
        side: "baseline",
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
        skillBundle: null,
        onTrial: () => {
          throw new Error("ledger_aborted");
        },
      }),
    ).rejects.toThrow("ledger_aborted");
    expect(callCount).toBe(1);
  });

  it("records the original grading precision separately from the frozen score", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(async () => completedCell("one")), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model({ completeJson: async <T>() => ({ score: "99.996" }) as T }),
    });
    const onTrial = vi.fn();
    const result = await drivers.evaluateSide!({
      experiment: { ...experiment(), runsPerCase: 1 }, source: source("src-1", "p1", { connectionModes: ["pull"] }),
      round: 1, splitName: "holdout", side: "baseline", skillBundle: null, onTrial,
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
    });
    expect(result.case_scores[0]?.score).toBe(100);
    expect(onTrial).toHaveBeenCalledWith(expect.objectContaining({ score: 100, unrounded_score: 99.996 }));
  });

  it("propagates workspace_diff from eval results onto each run", async () => {
    const workspace_diff = {
      changed_paths: ["out.txt"],
      removed_paths: ["gone.txt"],
      output_files: [
        {
          rel_path: "out.txt",
          encoding: "utf8" as const,
          content: "done",
          bytes: 4,
          sha256: "sha256:" + "c".repeat(64),
        },
      ],
    };
    const runEval = vi.fn(async () => ({ job_id: "job-1", state: "queued" as const }));
    const getEvalJob = vi.fn(async () => ({
      job_id: "job-1",
      state: "completed" as const,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      result: completedCell("eval-session", workspace_diff),
    }));
    const drivers = createReferenceExperimentDrivers({
      adapterClient: {
        runEval,
        getEvalJob,
        pullSkills: vi.fn(async () => ({ pulled_at: NOW.toISOString(), skills: [] })),
      } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
      pollIntervalMs: 1,
    });
    const result = (await drivers.evaluateSide!({
      experiment: { ...experiment(), runsPerCase: 1 },
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: null,
    })) as SideEvalOutput;
    expect(result.case_scores[0]?.runs[0]?.workspace_diff).toEqual(workspace_diff);
  });

  it("diagnoses baseline failures into clusters", async () => {
    const systems: string[] = [];
    const baseModel = model();
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: {
        getCaseDetail: async () => ({
          benchmark_id: "bench-1",
          case: { case_id: "CASE-1", statement: "Do", rubric: "100", workspace_files: [] },
          workspace: [],
          evaluations: [],
        }),
      } as never,
      model: { completeJson: async () => { throw new Error("Do not diagnose with the student"); } },
      optimizerModel: {
        completeJson(args) {
          systems.push(args.system);
          return baseModel.completeJson(args);
        },
      },
    });
    const reply = await drivers.diagnoseDefects!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      baselineEval: {
        agent_state_version: "v0",
        case_scores: [{ case_id: "CASE-1", score: 40, cost: null, duration_ms: 1, runs: [] }],
        metrics: { score: 40, tokens: { input: 0, output: 0 } },
        data_coverage: {
          sessions: 1,
          excluded_sessions: 0,
          domains: {} as SideEvalOutput["data_coverage"]["domains"],
        },
      },
    });
    expect(reply.clusters).toMatchObject([
      { case_ids: ["CASE-1"], severity: "high", label: "Missing verification" },
    ]);
    expect(reply.input_summary).toBe("round 1; diagnostic cases 1; mean score 40");
    expect(reply.raw_reply).toContain("Missing checks");
    expect(systems[0]).toContain("NEVER copy case-specific identifiers");
    expect(systems[0]).not.toMatch(/\b(SQL|CTE|surrogate|timestamp)\b/i);
  });

  it("builds a validated candidate bundle from the model's files", async () => {
    const base = skillBundle("helper", "baseline");
    const systems: string[] = [];
    const baseModel = model();
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: { completeJson: async () => { throw new Error("Do not propose with the student"); } },
      optimizerModel: {
        completeJson(args) {
          systems.push(args.system);
          return baseModel.completeJson(args);
        },
      },
    });
    const reply = await drivers.proposeCandidate!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      baseBundle: base,
      clusters: [],
    });
    expect(reply.skill_bundle!.name).toBe("helper");
    expect(reply.skill_bundle!.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(reply.rationale).toContain("final check");
    expect(reply.input_summary).toBe("round 1; skill bind_artifact; clusters 0; current files 1");
    expect(reply.raw_reply).toContain("final check");
    expect(reply.repairs).toEqual([]);
    expect(systems[0]).toContain("NEVER include case-specific identifiers");
    expect(systems[0]).not.toMatch(/\b(SQL|CTE|surrogate|timestamp)\b/i);
  });

  it("accepts a partial repair list, but validates every entry against a real cluster", () => {
    const clusters = ["a", "b", "c", "d", "e"].map(cluster_id => ({
      cluster_id, label: "format", severity: "high" as const, case_ids: ["A"], evidence_summary: "Missing prefix",
    }));
    const repairs = clusters.map(({ cluster_id }) => ({ cluster_id, change: "verify", expected_behavior: "valid" }));
    expect(coversClusters(repairs.slice(0, 4), clusters)).toBe(true);
    expect(coversClusters(repairs.slice(1, 2), clusters)).toBe(true);
    expect(coversClusters([], [])).toBe(true);
    expect(coversClusters([], clusters)).toBe(false);
    expect(coversClusters(repairs, [])).toBe(false);
    for (const bad of [{ cluster_id: "unknown" }, { change: " " }, { expected_behavior: "" }]) {
      expect(coversClusters([repairs[0]!, { ...repairs[1]!, ...bad }], clusters)).toBe(false);
    }
    expect(coversClusters([null as never], clusters)).toBe(false);
  });

  it("requires at least one concrete repair when defects are diagnosed", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
    });
    await expect(drivers.proposeCandidate!({
      experiment: experiment(),
      source: source("src-1", "p1"),
      round: 1,
      baseBundle: skillBundle("helper", "old"),
      clusters: [{
        cluster_id: "defect", label: "format", severity: "high", case_ids: ["A"],
        evidence_summary: "Missing prefix",
      }],
    })).rejects.toThrow(/one repair/);
  });

  it("checks the diagnosed cases before spending holdout runs", () => {
    const side = (a: number, b: number) => ({
      metrics: { score: (a + b) / 2 },
      case_scores: [{ case_id: "A", score: a }, { case_id: "B", score: b }],
    } as SideEvalOutput);
    const clusters = [{
      cluster_id: "c", label: "format", severity: "high" as const,
      case_ids: ["A"], evidence_summary: "Missing prefix",
    }];
    const before = side(20, 50);
    expect(() => assertDiagnosticProgress(before, side(20, 90), clusters)).toThrow();
    expect(() => assertDiagnosticProgress(before, side(90, 40), clusters)).toThrow();
    expect(() => assertDiagnosticProgress(before, side(90, 50), clusters)).not.toThrow();
    expect(() => assertDiagnosticProgress(side(100, 100), side(100, 100), clusters, true)).toThrow();
    const both = [{ ...clusters[0]!, case_ids: ["A", "B"] }];
    expect(() => assertDiagnosticProgress(side(0, 0), side(0, 100), both, true)).not.toThrow();
    expect(() => assertDiagnosticProgress(side(0, 0), side(0, 0), both, true)).toThrow();
    expect(() => assertDiagnosticProgress(before, { ...side(90, 50), case_scores: [] }, both, true)).toThrow();
    expect(() => assertDiagnosticProgress(before, side(90, 40), both, true)).toThrow();
    expect(() => assertDiagnosticProgress(side(100, 10), side(100, 30), clusters, true)).not.toThrow();
  });

  it("rejects an unmatched target runtime before sending a case to L2", async () => {
    const runEval = vi.fn();
    const drivers = createReferenceExperimentDrivers({
      adapterClient: {
        runEval, getEvalJob: vi.fn(), pullSkills: vi.fn(),
        getInfo: async () => ({ extensions: { codex_cell: { version: "0.173.0", model: "luna" } } }),
      } as never,
      codexCell: { version: "0.177.3", model: "luna" },
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
    });
    const target = source("src-1", "p1", { connectionModes: ["pull"] });
    target.capabilities = { ...target.capabilities, eval: { run: true } };
    await expect(drivers.checkEvaluation!({
      experiment: experiment(), source: target,
      info: { extensions: { codex_cell: { version: "0.173.0", model: "luna" } } } as HarnessInfo,
    })).rejects.toThrow(/version or model/);
    await expect(drivers.evaluateSide!({
      experiment: experiment(),
      source: target,
      round: 1,
      splitName: "holdout",
      side: "candidate",
      cases: [],
      skillBundle: skillBundle("helper", "candidate"),
    })).rejects.toThrow(/version or model/);
    expect(runEval).not.toHaveBeenCalled();
  });

  it("refuses target_harness evaluation on a push-only source", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
    });
    await expect(
      drivers.evaluateSide!({
        experiment: experiment(),
        source: source("src-1", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "candidate",
        cases: [],
        skillBundle: skillBundle("helper", "candidate"),
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });

  it("runs platform_mirror cases through the shared cell and grades the final output", async () => {
    const candidate = skillBundle("helper", "candidate");
    const runCell = vi.fn(async (input: RunEvaluationInput) =>
      completedCell(`cell-${input.request.case_id}`),
    );
    const pullSkills = vi.fn();
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
      platformMirror: {
        stateDir: "C:/rsi-cells",
        backend: platformBackend,
        codexHomeSource: "C:/codex",
        runCell,
      },
    });
    const onCaseDone = vi.fn();
    const result = (await drivers.evaluateSide!({
      experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
      source: source("src-1", "p1", { connectionModes: ["push"] }),
      round: 1,
      splitName: "diagnostic",
      side: "candidate",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: candidate,
      onCaseDone,
    })) as SideEvalOutput;

    expect(runCell).toHaveBeenCalledTimes(2);
    expect(runCell.mock.calls[0]?.[0]).toMatchObject({
      stateDir: "C:/rsi-cells",
      backend: platformBackend,
      codexHomeSource: "C:/codex",
      request: {
        run_id: result.case_scores[0]!.runs[0]!.run_id,
        case_id: "CASE-1",
        prompt: "Do the task",
        timeout_s: EVAL_LIMITS.defaultTimeoutS,
        candidate_skills: [candidate],
        workspace_files: [{ rel_path: "a.txt", encoding: "utf8", content: "x" }],
      },
    });
    expect(pullSkills).not.toHaveBeenCalled();
    expect(result.metrics.score).toBe(80);
    expect(result.agent_state_version).toBe(candidate.content_sha256);
    expect(onCaseDone).toHaveBeenCalledWith("CASE-1", 80);
  });

  it("pulls the baseline Skill for platform_mirror when the source supports pull", async () => {
    const baseline = skillBundle("helper", "baseline");
    const pullSkills = vi.fn(async () => ({ pulled_at: NOW.toISOString(), skills: [baseline] }));
    const runCell = vi.fn(async () => completedCell("cell-baseline"));
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
      platformMirror: {
        stateDir: "C:/rsi-cells",
        backend: platformBackend,
        codexHomeSource: "C:/codex",
        runCell,
      },
    });
    await drivers.evaluateSide!({
      experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
      source: source("src-1", "p1", {
        connectionModes: ["push", "pull"],
        endpointUrl: "http://127.0.0.1:7374",
      }),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
      skillBundle: null,
    });

    expect(pullSkills).toHaveBeenCalledTimes(1);
    expect(runCell).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ candidate_skills: [baseline] }),
      }),
    );
  });

  it("fails closed when no platform runner is configured", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
    });
    await expect(
      drivers.evaluateSide!({
        experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
        source: source("src-1", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "candidate",
        cases: [],
        skillBundle: skillBundle("helper", "candidate"),
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });

  it("fails closed without an isolation backend", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
      platformMirror: {
        stateDir: "C:/rsi-cells",
        backend: null,
        codexHomeSource: "C:/codex",
      },
    });
    await expect(
      drivers.evaluateSide!({
        experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
        source: source("src-1", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "candidate",
        cases: [],
        skillBundle: skillBundle("helper", "candidate"),
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });

  it("fails closed without a Codex home", async () => {
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn() } as never,
      model: model(),
      platformMirror: { stateDir: "C:/rsi-cells", backend: platformBackend },
    });
    await expect(
      drivers.evaluateSide!({
        experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
        source: source("src-1", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "candidate",
        cases: [],
        skillBundle: skillBundle("helper", "candidate"),
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });

  it("reports a failed platform cell run as source_unavailable", async () => {
    const runCell = vi.fn(async () => ({ ...completedCell("cell-1"), status: "failed" as const }));
    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: { getCaseDetail: vi.fn(async () => caseDetail()) } as never,
      model: model(),
      platformMirror: {
        stateDir: "C:/rsi-cells",
        backend: platformBackend,
        codexHomeSource: "C:/codex",
        runCell,
      },
    });
    await expect(
      drivers.evaluateSide!({
        experiment: { ...experiment(), evalEnvironment: "platform_mirror" },
        source: source("src-1", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "candidate",
        cases: [{ case_id: "CASE-1", statement: "", rubric: "", workspace_files: [] }],
        skillBundle: skillBundle("helper", "candidate"),
      }),
    ).rejects.toMatchObject({ code: "source_unavailable" });
  });

  it("captures model usage and duration_ms and propagates metrics through diagnoseDefects and proposeCandidate", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
      const system = body.messages[0]?.content ?? "";
      if (system.includes("diagnose benchmark failures")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Missing checks",
                    clusters: [
                      {
                        label: "Missing verification",
                        severity: "high",
                        case_ids: ["CASE-1"],
                        evidence_summary: "No final check",
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 45 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rationale: "Add a final check",
                  files: [{ rel_path: "SKILL.md", content: "---\nname: helper\n---\ncheck\n" }],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 80 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const client = createExperimentModelClient(
      { url: "http://127.0.0.1:4000/v1", model: "test-model", timeoutMs: 5000 },
      { fetch: fetchMock },
    );

    const direct = await client.completeJsonDetailed!({
      system: "diagnose benchmark failures",
      user: "{}",
    });
    expect(direct.metrics?.tokens).toEqual({ input: 120, output: 45 });
    expect(direct.metrics?.duration_ms).toBeTypeOf("number");
    expect(direct.metrics!.duration_ms!).toBeGreaterThanOrEqual(0);

    const drivers = createReferenceExperimentDrivers({
      adapterClient: { runEval: vi.fn(), getEvalJob: vi.fn(), pullSkills: vi.fn() } as never,
      benchmarks: {
        getCaseDetail: async () => ({
          benchmark_id: "bench-1",
          case: { case_id: "CASE-1", statement: "Do", rubric: "100", workspace_files: [] },
          workspace: [],
          evaluations: [],
        }),
      } as never,
      model: client,
    });

    const diagnosis = await drivers.diagnoseDefects!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      baselineEval: {
        agent_state_version: "v0",
        case_scores: [{ case_id: "CASE-1", score: 40, cost: null, duration_ms: 1, runs: [] }],
        metrics: { score: 40, tokens: { input: 0, output: 0 } },
        data_coverage: {
          sessions: 1,
          excluded_sessions: 0,
          domains: {} as SideEvalOutput["data_coverage"]["domains"],
        },
      },
    });
    expect(diagnosis.metrics?.tokens).toEqual({ input: 120, output: 45 });
    expect(diagnosis.metrics?.duration_ms).toBeTypeOf("number");
    expect(diagnosis.metrics!.duration_ms!).toBeGreaterThanOrEqual(0);

    const proposal = await drivers.proposeCandidate!({
      experiment: experiment(),
      source: source("src-1", "p1", { connectionModes: ["push", "pull"] }),
      round: 1,
      baseBundle: skillBundle("helper", "baseline"),
      clusters: [],
    });
    expect(proposal.metrics?.tokens).toEqual({ input: 200, output: 80 });
    expect(proposal.metrics?.duration_ms).toBeTypeOf("number");
    expect(proposal.metrics!.duration_ms!).toBeGreaterThanOrEqual(0);
  });
});
