import { describe, expect, it, vi } from "vitest";
import { RsiError } from "@prismshadow/rsi-protocol";
import { resolveConfig } from "../src/config.js";
import type { SideEvalOutput } from "../src/experiments/engine.js";
import { createExperimentModelClient, ModelCallError, ModelReplyError } from "../src/experiments/model/client.js";
import { PauseRequested, projectComplete, trialBudget, type ProjectPlan } from "../src/project/evaluation.js";
import { requestModel, validateClusters, type RecoveryContext } from "../src/project/recovery.js";
import { usageTotals } from "../src/experiments/usage.js";
import { trialCounts, trialRecorder } from "../src/project/trial-ledger.js";

function context(): RecoveryContext {
  return { recovery: { policy: "auto", retries: [], attempts: [] }, emit: vi.fn(), pausing: () => false };
}

function model(fetch: () => Promise<Response>) {
  return createExperimentModelClient({ url: "https://model.invalid", model: "test", timeoutMs: 500 }, { fetch });
}

const prompt = { system: "JSON", user: "data" };

describe("project trial ledger", () => {
  const scope = { case_id: "one", version: "abc", attempt: 0, side: "baseline", split: "diagnostic" } as const;

  it("retains only validated fields and deduplicates a repeated observation after reloading", () => {
    const plan = { completed: 0 } as ProjectPlan;
    const emit = vi.fn();
    const record = trialRecorder(plan, scope, emit);
    const row = {
      trial_id: "one", session_id: "session", case_id: "unrelated", score: 0,
      tokens: { input: 40, output: 3, cached_input: 10, provider_body: "private" },
      grader_tokens: { input: 7, output: 0, cached_input: 100 }, raw: "private", evidence_digest: "private",
    };
    record(row);
    record(row);
    const resumed: ProjectPlan = JSON.parse(JSON.stringify(plan));
    trialRecorder(resumed, scope, emit)(row);
    expect(resumed.trials).toHaveLength(1);
    expect(resumed.trials![0]).toMatchObject({
      ...scope, score: 0, status: "scored", tokens: { cached_input: 10, uncached_input: 30 },
    });
    expect(resumed.trials![0]!.grader_tokens).toEqual({ input: 7, output: 0 });
    expect(JSON.stringify(resumed)).not.toMatch(/private|unrelated/);
    expect(emit).toHaveBeenCalledOnce();
    expect(resumed.completed).toBe(0);
  });

  it("keeps invalid scores and unknown costs out of the measured totals", () => {
    const plan = { completed: 0 } as ProjectPlan;
    const record = trialRecorder(plan, scope, vi.fn());
    record({ trial_id: "1", score: Number.NaN, tokens: { input: -1, output: 3 } });
    record({ trial_id: "2", score: null, failure: "evaluation_unconfirmed" });
    record({ trial_id: "3", score: 33, tokens: { input: 20, output: 8 } });
    expect(trialCounts(plan.trials!)).toEqual({ recorded: 3, invalid: 1, unconfirmed: 1, interrupted: 0, scored: 1 });
    expect(plan.trials![0]).toMatchObject({ score: null, failure: "incomplete_result" });
    expect(usageTotals(plan.trials!)).toEqual({ count: 3, missing_usage: 2, missing_cache_split: 1,
      input: 20, output: 8, cached_input: null, uncached_input: null });
  });
});

describe("bounded project model recovery", () => {
  it("accepts observation as an explicit diagnostic policy", () => {
    vi.stubEnv("RSI_DIAGNOSTIC_POLICY", "observe");
    try {
      expect(resolveConfig().diagnosticPolicy).toBe("observe");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("corrects JSON with a concrete instruction and never forwards provider responses", async () => {
    const ctx = context();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "sensitive-invalid" } }] })));
    const client = model(fetch);
    const operation = vi.fn(async feedback => client.completeJson({ ...prompt, user: JSON.stringify(feedback ?? {}) }));
    await expect(requestModel(ctx, "propose", operation)).rejects.toMatchObject({ reason: "invalid_json" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(operation.mock.calls[1]![0].instruction).toContain("JSON");
    expect(JSON.stringify(operation.mock.calls)).not.toContain("sensitive-invalid");
    expect(JSON.stringify(ctx.recovery)).not.toContain("sensitive-invalid");
    expect(ctx.emit).toHaveBeenCalledTimes(2);
  });

  it("meters a malformed response, rejected repair and successful retry separately", async () => {
    const ctx = context();
    let calls = 0;
    const client = model(async () => new Response(JSON.stringify({
      choices: [{ message: { content: ++calls === 1 ? "private raw output" : '{"answer":"secret"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } },
    })));
    await requestModel(ctx, "propose", async (_, report) => {
      const result = await client.completeJsonDetailed!(prompt);
      report(result.metrics);
      if (calls === 2) throw new RsiError("skill_invalid_format", "sensitive", {
        phase: "push", details: { reason: "invalid_repairs" },
      });
      return result;
    });
    expect(ctx.recovery.calls).toMatchObject([
      { attempt: 1, retry: 0, outcome: "invalid_json", tokens: { input: 100, cached_input: 60, uncached_input: 40 } },
      { attempt: 1, retry: 1, outcome: "invalid_repairs", tokens: { input: 100 } },
      { attempt: 1, retry: 2, outcome: "ok", tokens: { output: 10 } },
    ]);
    expect(usageTotals(ctx.recovery.calls!)).toMatchObject({
      count: 3, input: 300, cached_input: 180, uncached_input: 120, output: 30, missing_usage: 0,
    });
    expect(JSON.stringify(ctx.recovery)).not.toMatch(/sensitive|private|secret/);
  });

  it("retains billed usage from terminal model errors without making them retryable", async () => {
    const ctx = context();
    const fail = vi.fn(async () => { throw new ModelCallError("private", { duration_ms: 7,
      tokens: { input: 25, output: 3 } }); });
    await expect(requestModel(ctx, "propose", fail)).rejects.toThrow("private");
    expect(fail).toHaveBeenCalledOnce();
    expect(ctx.recovery.calls).toEqual([{ stage: "propose", attempt: 1, retry: 0,
      outcome: "model_error", duration_ms: 7, tokens: { input: 25, output: 3 } }]);
  });

  it("preserves unknown costs for every exhausted request", async () => {
    const ctx = context();
    const client = model(async () => new Response("bad"));
    await expect(requestModel(ctx, "diagnose", () => client.completeJson(prompt))).rejects.toMatchObject({ reason: "invalid_json" });
    expect(usageTotals(ctx.recovery.calls!)).toMatchObject({ count: 3, missing_usage: 3, input: null, output: null });
  });

  it("limits transient retries and never retries authorization failures or scored driver errors", async () => {
    const ctx = context();
    const fetch = vi.fn(async () => new Response("sensitive", { status: 429 }));
    const client = model(fetch);
    await expect(requestModel(ctx, "diagnose", () => client.completeJson(prompt)))
      .rejects.toMatchObject({ reason: "model_unavailable" });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(ctx.recovery.retries).toHaveLength(3);
    const denied = vi.fn(async () => new Response("sensitive", { status: 403 }));
    await expect(requestModel(ctx, "diagnose", () => model(denied).completeJson(prompt))).rejects.toThrow(/HTTP 403/);
    expect(denied).toHaveBeenCalledTimes(1);
    const unavailable = vi.fn(async () => { throw new RsiError("source_unavailable", "offline", { phase: "eval" }); });
    await expect(requestModel(ctx, "propose", unavailable)).rejects.toThrow("offline");
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it("recognizes temporary transport failures only in the model client", async () => {
    for (const err of [new DOMException("late", "TimeoutError"), new TypeError("fetch", { cause: { code: "ECONNRESET" } })]) {
      const client = model(async () => { throw err; });
      await expect(client.completeJson(prompt)).rejects.toMatchObject({ reason: "model_unavailable" });
    }
    await expect(model(async () => new Response("", { status: 503 })).completeJson(prompt))
      .rejects.toMatchObject({ reason: "model_unavailable" });
  });

  it("preserves a retry across pause and shares its cap with subsequent attempts", async () => {
    const ctx = context();
    ctx.pausing = () => ctx.recovery.retries.length === 1;
    const fail = vi.fn(async () => { throw new ModelReplyError("invalid_clusters", "invalid"); });
    await expect(requestModel(ctx, "diagnose", fail)).rejects.toBeInstanceOf(PauseRequested);
    expect(fail).toHaveBeenCalledOnce();
    const resumed = context();
    resumed.recovery = JSON.parse(JSON.stringify(ctx.recovery));
    await requestModel(resumed, "diagnose", async feedback => {
      expect(feedback?.instruction).toContain("case_ids");
      return true;
    });
    const revise = vi.fn(async () => { throw new RsiError("skill_invalid_format", "invalid", { phase: "push" }); });
    await expect(requestModel(resumed, "propose", revise)).rejects.toMatchObject({ reason: "invalid_skill" });
    expect(revise).toHaveBeenCalledTimes(3);
    resumed.recovery.attempts.push({ candidate_hash: "v1", score: 10, cases: [], tokens: { input: 0, output: 0 } });
    const invalid = vi.fn(async () => { throw new ModelReplyError("invalid_json", "invalid"); });
    await expect(requestModel(resumed, "diagnose", invalid)).rejects.toMatchObject({ reason: "invalid_json" });
    expect(invalid).toHaveBeenCalledTimes(2);
    expect(resumed.recovery.retries).toHaveLength(4);
    expect(resumed.recovery.retries.at(-1)).toMatchObject({ reason: "invalid_json", attempt: 2 });
  });

  it("reclassifies invalid groups, allowing an empty diagnosis only for a perfect baseline", () => {
    const before = { metrics: { score: 50 }, case_scores: [{ case_id: "real", score: 50 }] } as SideEvalOutput;
    const cluster = { cluster_id: "id", case_ids: ["real"], severity: "low" as const, label: "test", evidence_summary: "example" };
    for (const bad of [[], [cluster, cluster], [{ ...cluster, case_ids: ["unknown"] }],
      [{ ...cluster, case_ids: [] }], [{ ...cluster, evidence_summary: " " }]]) {
      expect(() => validateClusters(bad, before)).toThrow(ModelReplyError);
    }
    expect(() => validateClusters([cluster], before)).not.toThrow();
    expect(() => validateClusters([], { ...before, metrics: { ...before.metrics, score: 100 } })).not.toThrow();
  });

  it("keeps legacy limits and enforces exact charged work on both paths", () => {
    const split = { diagnostic: ["a", "b"], holdout: ["c", "d", "e"] };
    const plan = { split, limit: 30, completed: 30 } as ProjectPlan;
    expect(projectComplete(plan, 3)).toBe(true);
    expect(trialBudget(split, 3, true)).toEqual({ max_trials: 36, retry_trials: 6 });
    plan.recovery = context().recovery;
    plan.limit = 36;
    expect(projectComplete(plan, 3)).toBe(false);
    const attempt = { candidate_hash: "v1", score: 10, cases: [], tokens: { input: 0, output: 0 } };
    plan.recovery.attempts.push(attempt);
    expect(projectComplete(plan, 3)).toBe(true);
    plan.recovery.attempts.push({ ...attempt, candidate_hash: "v2" });
    expect(projectComplete(plan, 3)).toBe(false);
    plan.completed = 36;
    expect(projectComplete(plan, 3)).toBe(true);
    plan.completed++;
    expect(projectComplete(plan, 3)).toBe(false);
  });
});
