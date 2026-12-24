import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const read = (name: string) =>
  readFileSync(new URL("../workbenches/rsi-experiment/ui/" + name, import.meta.url), "utf8");

function harness() {
  const round = {
    round: 1, status: "pending", stages: {} as Record<string, unknown>,
    candidate_hash: "candidate-v1", gate_status: "pending", proof_sha256: "proof",
    deployed: null as null | { backup_id: string },
  };
  const exp = {
    exp_id: "e1", source_id: "src", skill_name: "one", current_round: 1, rounds: [round],
    connection_modes: ["pull"], active_run: null as null | { run_id: string },
  };
  const state = {
    connection: { l3_url: "private-url" },
    session: { scopes: ["experiment:run", "skills:deploy_approved", "skills:override", "skills:rollback"],
      features: { experiment_stages: { auto: true, diagnose_eval: true } } },
    sources: [{ source_id: "src" }], selection: { selected_source_id: "src" },
    active_source_targets: [{ target_id: "skill:one", kind: "skill" }],
    benchmarks: [{ benchmark_id: "valid", case_ids: ["private-a", "private-b"] }, { benchmark_id: "empty" }],
    active_experiment: exp, recent_sessions: [{ text: "private-trace" }],
  };
  const api = vi.fn(async (route: string, _opts?: unknown) => {
    if (route.endsWith("/run")) return { run_id: "run-1" };
    return { experiment: structuredClone(exp) };
  });
  const approve = vi.fn(async (): Promise<string | null> => null);
  const app = runInNewContext([
    read("trajectory.js"), read("conversation.js"), read("verification.js"), read("app.js"),
    `state = snapshot;
     api = request;
     ({ trajectory, STAGES, verificationUI, activeRound, stageFeaturesFor, collectTargetsByKind, collectSkillNames,
        usableBenchmark, holdoutRegressions, createExperiment, runExperimentStage, rollbackExperiment,
        algorithmCompatibleWithTarget, defaultAlgorithmForTarget })`,
  ].join("\n"), { snapshot: state, request: api });
  const tools = runInNewContext(read("agent.js") + `
    confirmAgentWrite = approve;
    const turn = { selection: agentSelection(), used: new Set() };
    ({ parseAgentCall, execute: (call) => executeAgentCall(call, turn, note) })`, {
    ...app, state, api, approve, crypto, AbortSignal, note: vi.fn(), actionPending: false,
    canvasView: { assistantRound: () => round, created: vi.fn() }, refresh: vi.fn(),
  });
  const review = (action: string) => tools.execute({ workbench: "review", action, experiment: "e1", round: 1 });
  const writes = () => api.mock.calls.filter(([, opts]) => opts && "body" in (opts as object));
  return { ...tools, state, exp, round, approve, api, review, writes };
}

describe("Penguin workbench agent", () => {
  const create = { workbench: "create", source: "src", target: "skill:one", benchmark: "valid" };
  const run = { workbench: "run", experiment: "e1", round: 1, stage: "auto" };

  it("never interprets prose, arbitrary tools or extra fields as a command", () => {
    const { parseAgentCall } = harness();
    expect(parseAgentCall("Example: " + JSON.stringify(run))).toBeNull();
    expect(parseAgentCall(JSON.stringify(run))).toEqual(run);
    for (const call of [{ workbench: "deploy" }, { workbench: "__proto__" }, { ...run, url: "/deploy" }]) {
      expect(() => parseAgentCall(JSON.stringify(call))).toThrow();
    }
  });

  it("limits the returned catalog, creates from discovered assets and runs once per turn", async () => {
    const { api, execute, writes, exp, round } = harness();
    const catalog = await execute({ workbench: "inspect" });
    expect(catalog.benchmarks).toEqual(["valid"]);
    expect(JSON.stringify(catalog)).not.toMatch(/private|candidate-v1/);
    expect((await execute(create)).created).toBe("e1");
    expect(writes()[0]).toEqual(["/experiments", { body: {
      source_id: "src", benchmark_id: "valid", target_id: "skill:one", target_kind: "skill",
      gate_policy: "score_strict", runs_per_case: 2, algorithm: "default",
    } }]);
    expect(writes()[1]).toEqual(["/selection", { body: { selected_exp_id: "e1" } }]);
    api.mockResolvedValueOnce({ experiment: exp }).mockResolvedValueOnce({ run_id: "run-1" })
      .mockResolvedValueOnce({ experiment: { ...exp, latest_run: { run_id: "run-1" },
        rounds: [{ ...round, diagnostic_baseline_score: 65, diagnostic_candidate_score: 80 }] } });
    const outcome = await execute(run);
    expect(outcome.result.diagnostic).toEqual([65, 80]);
    await expect(execute(run)).rejects.toThrow("重复");
    expect(writes()[2][0]).toBe("/experiments/e1/rounds/1/stages/auto/run");
    expect(writes()).toHaveLength(3);
  });

  it("offers automatic Skill verification without executing an assistant-requested run", async () => {
    const { state, exp, execute, writes } = harness();
    Object.assign(state.session.features, { verification: { version: 1, diagnostic_policy: "auto" } });
    Object.assign(exp, { verification_mode: "evolve" });
    await execute(create);
    expect(writes()[0]).toMatchObject(["/verifications", { body: { verification_mode: "evolve" } }]);
    await expect(execute(run)).rejects.toThrow("核对验证计划");
    expect(writes()).toHaveLength(2);
  });

  it("recommends skillopt for whole Skills, passes explicit algorithms, and blocks incompatible targets", async () => {
    const h = harness();
    h.state.active_source_targets.push(
      { target_id: "skill:one#rules", kind: "skill" },
      { target_id: "prompt:system#body", kind: "prompt" },
    );
    Object.assign(h.state.session.features, {
      experiment_algorithms: [
        { name: "default", display_name: "default", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true } },
        { name: "skillopt", display_name: "SkillOpt", version: "1", recommended: true, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill"], supported_operations: ["bind_artifact"] },
        { name: "uepopt", display_name: "UEPOpt", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill"], supported_operations: ["bind_artifact"] },
        { name: "gepa", display_name: "GEPA", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill", "prompt", "loop"], supported_operations: ["bind_artifact", "replace_text", "set_parameter"] },
      ],
    });
    Object.assign(h.exp, { algorithm: "gepa", algorithm_version: "1" });
    Object.assign(h.round, { algorithm: "gepa", algorithm_version: "1" });
    const inspected = await h.execute({ workbench: "inspect" });
    expect(inspected.algorithms).toEqual(["default", "skillopt", "uepopt", "gepa"]);
    expect(inspected.recommendedAlgorithm).toBe("skillopt");
    expect(inspected.result).toMatchObject({ algorithm: "gepa", algorithmVersion: "1" });

    await h.execute(create);
    expect(h.writes()[0]).toEqual(["/experiments", { body: {
      source_id: "src", benchmark_id: "valid", target_id: "skill:one", target_kind: "skill",
      gate_policy: "score_strict", runs_per_case: 2, algorithm: "skillopt",
    } }]);

    const h2 = harness();
    h2.state.active_source_targets.push({ target_id: "prompt:system#body", kind: "prompt" });
    Object.assign(h2.state.session.features, h.state.session.features);
    await expect(h2.execute({ ...create, target: "prompt:system#body", algorithm: "skillopt" })).rejects.toThrow("优化算法");

    const h2b = harness();
    h2b.state.active_source_targets.push({ target_id: "prompt:system#body", kind: "prompt" });
    Object.assign(h2b.state.session.features, h.state.session.features);
    await h2b.execute({ ...create, target: "prompt:system#body" });
    expect(h2b.writes()[0][1].body.algorithm).toBe("default");

    const h3 = harness();
    Object.assign(h3.state.session.features, h.state.session.features);
    await h3.execute({ ...create, algorithm: "uepopt" });
    expect(h3.writes()[0][1].body.algorithm).toBe("uepopt");
  });

  it("never offers override for a read-only comparison", async () => {
    const { exp, round, review, approve, writes } = harness();
    Object.assign(exp, { verification_mode: "comparison" });
    Object.assign(round, { gate_status: "rejected", stages: { holdout_eval: { status: "completed" } } });
    await expect(review("override")).rejects.toThrow();
    expect(approve).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
  });

  it("finds targets outside the first page and only returns recognized gate codes", async () => {
    const h = harness();
    for (let i = 1; i <= 25; i++) h.state.active_source_targets.push({ target_id: "skill:item-" + i, kind: "skill" });
    h.round.gate_reasons = ["score_not_improved", "regressions_present:2", "baseline:case_runs_missing:private-id"];
    const result = await h.execute({ workbench: "inspect" });
    expect(result.truncated).toBe(true);
    expect(result.result.gateReasons).toEqual(["score_not_improved", "regressions_present", "other"]);
    expect(JSON.stringify(result)).not.toContain("private-id");
    expect((await h.execute({ workbench: "inspect", query: "Item-25" })).targets).toEqual(["skill:item-25"]);
  });

  it("does not offer confirmation when deployment is unavailable", async () => {
    const h = harness();
    h.round.gate_status = "approved";
    h.round.stages = { holdout_eval: { status: "completed" } };
    h.state.session.scopes = ["experiment:read"];
    await expect(h.review("deploy")).rejects.toThrow("权限");
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.writes()).toEqual([]);
  });

  it("rejects unknown assets, untrusted stages, stale selections and missing scopes", async () => {
    for (const call of [{ ...create, source: "other" }, { ...create, benchmark: "empty" },
      { ...create, target: "unknown" }, { ...create, runs: 51 }, { ...run, stage: "deploy" }, { ...run, round: 2 }]) {
      const h = harness();
      await expect(h.execute(call)).rejects.toThrow();
      expect(h.writes()).toEqual([]);
    }
    const h = harness();
    h.state.session.scopes = [];
    await expect(h.execute(run)).rejects.toThrow("权限");
    h.exp.exp_id = "other";
    await expect(h.execute(create)).rejects.toThrow("变化");
    expect(h.writes()).toEqual([]);
  });

  it("does not write after cancellation or a candidate change during review", async () => {
    for (const change of [false, true]) {
      const h = harness();
      h.round.gate_status = "approved";
      h.round.stages = { holdout_eval: { status: "completed" } };
      if (change) {
        h.approve.mockImplementationOnce(async () => { h.round.candidate_hash = "candidate-v2"; return ""; });
        await expect(h.review("deploy")).rejects.toThrow("变化");
      } else {
        expect(await h.review("deploy")).toEqual({ cancelled: true });
      }
      expect(h.approve).toHaveBeenCalledTimes(1);
      expect(h.writes()).toEqual([]);
    }
  });

  it("uses only the reviewed version and the person's override reason or rollback receipt", async () => {
    for (const action of ["deploy", "override", "rollback"]) {
      const h = harness();
      h.round.gate_status = action === "override" ? "rejected" : "approved";
      h.round.stages = { holdout_eval: { status: "completed" } };
      if (action === "rollback") h.round.deployed = { backup_id: "backup" };
      h.approve.mockResolvedValueOnce("reviewed");
      expect(await h.review(action)).toEqual({ completed: action });
      expect(h.approve).toHaveBeenCalledTimes(1);
      const [[route, { body }]] = h.writes();
      if (action === "rollback") {
        expect(route).toBe("/sources/src/skills/rollback");
        expect(body).toEqual({ backup_id: "backup", expected_current_hashes: { one: "candidate-v1" } });
      } else {
        expect(route).toBe("/experiments/e1/rounds/1/deploy");
        expect(body.candidate_hash).toBe("candidate-v1");
        expect(body.override?.reason).toBe(action === "override" ? "reviewed" : undefined);
      }
    }
  });
});
