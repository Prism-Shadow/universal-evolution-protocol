import {
  computeSkillBundleSha256, extractMarkdownSections, RsiError, type HarnessInfo, type SkillBundle,
} from "@prismshadow/rsi-protocol";
import { expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ExperimentService } from "../src/experiments/engine.js";
import { DEFAULT_WORKBENCH_CONSOLE_SCOPES } from "../src/service/keys.js";
import { createRsiApp } from "../src/http/app.js";
import { ADMIN, admin, NOW, openStack } from "./helpers.js";

it.each([
  "section", "section_mismatch", "section_unavailable", "section_standard", "section_range",
  "external-profile", "external-policy", "external", "external-gepa", "external-expired", "external-reproduction", "external-unresolved",
  "manual-observe", "manual-expired", "manual-recovery", "manual-restored",
])("binds an external Teacher to the selected Skill and algorithm (%s)", async (mode) => {
  const section = mode.startsWith("section");
  const algorithm = mode === "external-gepa" || section ? "gepa" : "skillopt";
  const source_id = "src-strict";
  const scope = "default";
  const binding_id = "review";
  const target_id = section ? "skill:review#rules" : "skill:review";
  const content = "---\nname: review\ndescription: Review\n---\n\n" +
    (section ? "## Rules\nReview the output.\n\n## Other\nKeep this text.\n" : "Review the output.\n");
  const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
  const bundle: SkillBundle = {
    kind: "skill", name: binding_id, content_sha256: digest,
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
  const base = { binding_id, digest, generation: 7 };
  const push = vi.fn();
  const client: Partial<AdapterClient> = {
    pushSkills: push, pushTarget: push,
    async getInfo() {
      return { source_id, extensions: {
        ...(!["external-reproduction","external","external-unresolved"].includes(mode)
          ? {student_runtime: {model_id:"inherited-student", thinking:"high",provider:"custom"}} : {}),
        targets: {
        version: "1", strict_writes: mode !== "section_standard", kinds: ["skill"], scopes: [scope],
        proof_formats: ["target-proof/1", "manual-skill/1"], eval_bindings: { baseline: true, candidate: true },
      } } } as HarnessInfo;
    },
    async pullTarget(_source, input) {
      expect(input.target_id).toBe(target_id);
      const current_version = base;
      const sections = extractMarkdownSections(content, "SKILL.md");
      if (mode === "section_range") sections.rules = sections.other!;
      return {
        pulled_at: NOW.toISOString(), binding_version: current_version, target_value: bundle,
        asset: { kind: "skill", format: "skill-bundle/1", digest, body: bundle,
          ...(section ? { sections } : {}) },
        target: {
          target_id, binding_id, kind: "skill", locator: "skills/review", contract_version: "1", scope,
          current_version, operations: section && mode !== "section_unavailable"
            ? [{type: "replace_text", schema: {type: "string"}}] : [{ type: "bind_artifact", schema: { type: "object" } }],
          capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        },
      };
    },
  };
  let now = NOW;
  const observe = mode === "manual-observe"
    ? vi.spyOn(ExperimentService.prototype, "diagnosticPolicy").mockReturnValue("observe") : undefined;
  const stack = await openStack(() => now, {
    adapterClient: client as AdapterClient,
    ...(mode === "external" ? { codexModel: "student-a", evalConcurrency: 5 } : {}),
  });
  try {
    await admin(stack.app, "/admin/v1/sources", {
      method: "POST", body: JSON.stringify({
        source_id, project_id: "p1", harness_type: mode === "external-unresolved" ? "opencode" : "codex",
        connection_modes: ["push", "pull"], endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const issue = async (name: string) => (await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST", body: JSON.stringify({ project_id: "p1", name,
        scopes: mode.startsWith("manual-") ? [...DEFAULT_WORKBENCH_CONSOLE_SCOPES, "skills:override"] : undefined }),
    })).json() as Promise<{ secret: string; token: { token_id: string } }>;
    const { secret, token } = await issue("strict");
    const request = async (path: string, body?: unknown, bearer = secret) => {
      const response = await stack.app.request("/console/v1/" + path, {
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      return response;
    };
    const benchmark_id = "bench-strict";
    const imported = await request("benchmarks/import", {
      format: "official", benchmark_id, files: [
        { rel_path: "benchmark_config.toml", content: 'id = "bench-strict"\ntitle = "Strict"\nstatus = "published"\nruns = 2\n' },
        { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
      ],
    });
    expect(imported.status).toBe(201);
    if (mode === "external-expired") {
      for (const session_id of ["reviewed-history", "unselected-history"]) {
        const result = await request("sessions/import", { source_id, session_id,
          messages: [{ role: "user", text: "private evidence text" }] });
        expect(result.ok, await result.clone().text()).toBe(true);
      }
    }
    const runtime = { provider: "custom", model_id: "deepseek-flash", thinking: "medium" };
    const reproduction = mode === "external-reproduction" ? {
      schema_version: 1, harness_version: "0.180.0", teacher_model: "gpt-6.3-astra",
      teacher_thinking: "xhigh", teacher_context: "isolated_per_update",
      implementation: "penguin-skillopt", implementation_version: "0.2.19-rc.2", implementation_sha256: "a".repeat(64),
      adaptation: "office-fast", parameters: { batch_size: 8, max_edits: 4 },
      executor: "harbor", grader: "harbor-verifier", environment_sha256: "b".repeat(64),
      max_updates: 2, selection: "strict_train_improvement", test_versions: "accepted",
    } : undefined;
    const algorithm_config = mode === "external-policy" ? {
      implementation:"skillopt-office-single",implementation_version:"1",parameters:{max_rules:8},max_updates:2,
      teacher_context:"isolated_per_experiment",stop_condition:"first_improvement",on_no_improvement:"skip_test",
    } : undefined;
    const allocation = {
      ...(algorithm_config && {algorithm_config}),
      ...(mode === "external-expired" ? { seed_session_ids: ["reviewed-history"] } : {}),
      canvas_id: "canvas1", target_version: digest + ":7", verification_mode: "evolve", algorithm,
      ...(mode === "external" ? {
        student_model: "student-a", execution: "external", train_runs_per_case: 1, runs_per_case: 3,
      } : {}),
      ...(reproduction ? { reproduction, runtime, concurrency: 24, execution: "external",
        train_runs_per_case: 1, runs_per_case: 3 } : {}),
      ...(section ? { target_id, operation: mode === "section_mismatch" ? "bind_artifact" : "replace_text" } : {}),
      source_id, benchmark_id, skill_name: binding_id,
      eval_environment: "target_harness",
    };
    if (mode === "external") {
      const session = await (await request("session")).json() as { features: Record<string, unknown> };
      expect(session.features).toMatchObject({algorithm_config:{version:1}, execution: "external",
        experiment_runtime: { runner: "external", student_model: "student-a" } });
      expect(session.features.experiment_runtime).not.toHaveProperty("model_id");
      expect(session.features.experiment_runtime).not.toHaveProperty("optimizer_model_id");
      for (const verification_mode of ["observe", "comparison"]) {
        const legacy = await request("verifications", { source_id, benchmark_id, skill_name: binding_id, verification_mode });
        expect(legacy.status).toBe(400);
      }
      expect((await request("verifications", { ...allocation, algorithm: undefined })).status).toBe(400);
      expect((await request("verifications", { ...allocation, student_model: "wrong-model" })).status).toBe(409);
      expect((await request("verifications", { ...allocation, teacher_model: "default-model" })).status).toBe(400);
    }
    if (reproduction) {
      for (const invalid of [
        { concurrency: undefined },
        { runtime: { ...runtime, model_id: "external" } }, { runtime: undefined },
        { reproduction: { ...reproduction, teacher_model: undefined } },
        { reproduction: { ...reproduction, implementation_sha256: "invalid" } },
        { reproduction: { ...reproduction, environment_sha256: undefined } },
      ]) {
        const response = await request("verifications", { ...allocation, ...invalid });
        expect(response.status, await response.clone().text()).toBe(400);
      }
    }
    if (mode === "external-profile") {
      const { benchmark } = await imported.json() as { benchmark: { content_sha256: string } };
      const allowed = {train_runs_per_case:1, runs_per_case:2, concurrency:2};
      const previous = {train_runs_per_case:2, runs_per_case:3, concurrency:4};
      const profile = {project_id:"p1",source_id,benchmark_id,benchmark_digest:benchmark.content_sha256,...allowed};
      const app = (settings?: object) => {
        vi.stubEnv("RSI_EXTERNAL_EVALUATOR_PROFILE", settings ? JSON.stringify({...profile,...settings}) : undefined);
        try {
          return createRsiApp({repo:stack.repo, ingest:stack.ingest, eventBus:stack.eventBus, dataDir:stack.dir,
            adminToken:ADMIN, now:()=>now, adapterClient:client as AdapterClient});
        } finally { vi.unstubAllEnvs(); }
      };
      const guarded = app(allowed);
      for (const settings of [{}, {train_runs_per_case:2,runs_per_case:2,concurrency:4},
          {train_runs_per_case:1,runs_per_case:3,concurrency:30}, previous]) {
        const response = await guarded.request("/console/v1/verifications", {method:"POST",
          headers:{authorization:"Bearer " + secret,"content-type":"application/json"},
          body:JSON.stringify({...allocation,...settings})});
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({error:{code:"unsupported_capability",
          message:expect.stringContaining("训练 1 次、测试 2 次、并发 2")}});
      }
      expect(await (await request("experiments")).json()).toEqual({experiments:[]});
      const handoff = async (settings: typeof allowed, canvas_id:string) => {
        const created = await request("verifications",{...allocation,canvas_id,...settings});
        expect(created.status,await created.clone().text()).toBe(201);
        const {experiment} = await created.json() as {experiment:{exp_id:string}};
        const round = "experiments/"+experiment.exp_id+"/rounds/1/";
        const plan = await request(round+"plan",{});
        expect(await plan.clone().json()).toMatchObject(settings);
        const {plan_id} = await plan.json() as {plan_id:string};
        const root = round+"handoff";
        if (settings === allowed) {
          expect((await request(round+"plan",{concurrency:4})).status).toBe(409);
          expect((await request(root,{plan_id,canvas_id,concurrency:4})).status).toBe(409);
        }
        const h = await request(root,{plan_id,canvas_id});
        expect(h.status,await h.clone().text()).toBe(200);
        const {handoff_id} = await h.json() as {handoff_id:string};
        return {root,binding:{handoff_id,plan_id}};
      };
      const pending = await handoff(previous,"old-pending");
      const running = await handoff(previous,"old-claimed");
      const {root,binding} = running;
      expect((await request(root+"/authorize",binding)).status).toBe(200);
      const skill = async (action:string, report?:object) => {
        const {capability} = await (await request(root+"/access",binding)).json() as {capability:string};
        return request(root+"/skill/"+action,{...binding,report},capability);
      };
      expect((await skill("claim")).status).toBe(200);
      const blocked = await skill("report",{kind:"preflight",failed_checks:["executor"]});
      expect(await blocked.json()).toMatchObject({external_report:{activity:{phase:"blocked"},trial_progress:{scored:0}}});
      stack.app = guarded;
      expect((await request(pending.root+"/authorize",pending.binding)).status).toBe(409);
      expect(await (await request(pending.root)).json()).toMatchObject({status:"pending"});
      expect((await request(pending.root+"/revoke",pending.binding)).status).toBe(200);
      expect(await (await skill("recheck")).json()).toMatchObject({...binding,status:"claimed",
        external_report:{activity:{phase:"blocked"},trial_progress:{scored:0}}});
      expect(await (await skill("inputs")).json()).toMatchObject({...binding,inputs:previous});
      const fresh = await handoff(allowed,"new");
      expect((await request(fresh.root+"/authorize",fresh.binding)).status).toBe(200);
      // Simulate a compatible executor, without changing the original allocation or reclaiming it.
      const default_schedule={epochs:4,estimated_train_versions:18,max_train_versions:18};
      stack.app = app({schedule:"bounded",algorithm:"skillopt",implementations:[],default_schedule,
        train_runs_per_case:50,runs_per_case:50,concurrency:2});
      const dynamic = await handoff(previous,"dynamic");
      const bounded = stack.app;
      stack.app = app({schedule:"bounded",algorithm:"skillopt",implementations:[],default_schedule,
        train_runs_per_case:50,runs_per_case:50,concurrency:1});
      const changed = await request(dynamic.root.replace(/handoff$/, "plan"),{});
      expect((await changed.json() as {plan_id:string}).plan_id).not.toEqual(dynamic.binding.plan_id);
      expect((await request(dynamic.root+"/authorize",dynamic.binding)).status).toBe(409);
      stack.app = bounded;
      const next = await request(dynamic.root+"/authorize",dynamic.binding);
      expect(await next.json()).toMatchObject({status:"authorized",default_schedule,
        concurrency:4,executor_concurrency:2,trial_budget:{estimated_train:36,max_train:36,estimated_test:6,max_test:6},
        max_trials:42,estimated_trials:42,prompt:expect.stringContaining("4 个 Epoch")});
      const prepared = await skill("report",{kind:"progress",phase:"preparing"});
      expect(await prepared.json()).toMatchObject({...binding,status:"claimed",
        external_report:{activity:{phase:"preparing"},trial_progress:{scored:0}}});
      expect(await (await skill("inputs")).json()).toMatchObject({...binding,inputs:previous});
      return;
    }
    const create = () => request("verifications", allocation);
    const [created, concurrent] = await Promise.all([create(), mode === "external" ? create() : undefined]);
    if (mode === "external-unresolved") {
      expect(created.status).toBe(409);
      expect(await created.json()).toMatchObject({error:{code:"student_unresolved"}});
      expect(await (await request("experiments")).json()).toEqual({experiments:[]});
      const confirmed = await request("verifications", { ...allocation, runtime });
      expect(confirmed.status, await confirmed.clone().text()).toBe(201);
      expect(await confirmed.json()).toMatchObject({ experiment: { canvas_id: "canvas1", runtime } });
      return;
    }
    if (mode === "section_mismatch") {
      expect(created.status, await created.clone().text()).toBe(409);
      return;
    }
    expect(created.status, await created.clone().text()).toBe(201);
    const { experiment } = await created.json() as { experiment: { exp_id: string } };
    if (concurrent) {
      expect(await (await request("experiments")).json()).toMatchObject({
        experiments: [{ exp_id: experiment.exp_id, canvas_id: "canvas1" }],
      });
      expect(concurrent.status).toBe(201);
      expect(await concurrent.json()).toMatchObject({ experiment: { exp_id: experiment.exp_id } });
      expect((await request("verifications", { ...allocation, benchmark_digest: "f".repeat(64) })).status).toBe(409);
    }
    const path = "experiments/" + experiment.exp_id;
    const roundPath = path + "/rounds/1/";
    const plan = await request(roundPath + "plan", {});
    if (mode === "section_unavailable" || mode === "section_range") {
      expect(plan.status).toBe(409);
      expect(await plan.json()).toMatchObject({ error: {
        code: mode === "section_range" ? "binding_conflict" : "unsupported_capability",
      } });
      return;
    }
    expect(plan.status, await plan.clone().text()).toBe(200);
    if (section) expect(await plan.clone().json()).toMatchObject({target:{target_id,version:base},before:"Review the output."});
    expect(await plan.clone().json()).toMatchObject({
      execution: "external", algorithm, estimated_trials: 8, dynamic_trials: true,
      concurrency: reproduction ? 24 : mode === "external" ? 5 : 2,
    });
    const budget = {estimated_trials:8,max_trials:9,trial_budget:{estimated_train:2,estimated_test:6,max_train:3,max_test:6}};
    if (algorithm_config) expect(await plan.clone().json()).toMatchObject({algorithm_config,...budget});
    const { plan_id, reproduction: pinned } = await plan.json() as {
      plan_id: string; reproduction?: Record<string, unknown> & { bindings: Record<string, unknown> };
    };
    if (reproduction) {
      const { benchmark } = await imported.json() as { benchmark: { content_sha256: string; split_digest: string } };
      expect(pinned).toMatchObject({ ...reproduction, bindings: {
        harness: "codex", runtime, algorithm, algorithm_version: "1", target_id, skill_digest: digest,
        benchmark_id, benchmark_digest: benchmark.content_sha256, split_digest: benchmark.split_digest,
        train_runs_per_case: 1, runs_per_case: 3, concurrency: 24,
      } });
      // Re-importing a plan must check the pinned bindings against the new canvas.
      const replay = async (overrides: object) => {
        const response = await request("verifications", { ...allocation, canvas_id: "replay",
          reproduction: { ...pinned, bindings: { ...pinned!.bindings, ...overrides } } });
        if (response.status !== 201) return response;
        const { experiment } = await response.json() as { experiment: { exp_id: string } };
        return request("experiments/" + experiment.exp_id + "/rounds/1/plan", {});
      };
      const restored = await replay({});
      expect(restored.status, await restored.clone().text()).toBe(200);
      expect(await restored.json()).toMatchObject({ reproduction: pinned });
      for (const drift of [{ runtime: { ...runtime, model_id: "other-model" } }, { benchmark_digest: "f".repeat(64) },
        { split_digest: "e".repeat(64) }, { skill_digest: "d".repeat(64) }]) {
        const response = await replay(drift);
        expect(response.status, await response.clone().text()).toBe(409);
      }
    } else {
      expect(pinned).toBeUndefined();
    }
    expect((await request(path + "/rounds/next", {})).status).toBe(404);
    for (const action of ["stages/auto/run", "verify", "repair"]) {
      expect([404, 410]).toContain((await request(roundPath + action, { plan_id })).status);
    }
    const root = roundPath + "handoff";
    const busyAt = (elapsedMs = 0) => {
      const at = NOW.getTime() + elapsedMs;
      return stack.repo.hasActiveExternalHandoff(new Date(at).toISOString(), new Date(at - 24 * 60 * 60_000).toISOString());
    };
    expect(busyAt()).toBe(false);
    const generated = await request(root, { plan_id, canvas_id: "canvas1" });
    expect(generated.status, await generated.clone().text()).toBe(200);
    const h = await generated.json() as { handoff_id: string; prompt: string; status: string };
    expect(await (await create()).json()).toMatchObject({ experiment: { exp_id: experiment.exp_id } });
    expect(await (await request(root, { plan_id, canvas_id: "canvas1" })).json()).toMatchObject({ handoff_id: h.handoff_id });
    expect((await request(root, { plan_id, canvas_id: "other" })).status).toBe(409);
    expect(h.status).toBe("pending");
    expect(busyAt(10 * 60_000)).toBe(true);
    expect(busyAt(30 * 60_000)).toBe(false);
    expect(h.prompt).not.toContain(content);
    expect(h.prompt).not.toContain(secret);
    const handoffId = h.prompt.match(/^- 实验编号　([a-f0-9]{32})$/m)?.[1];
    expect(handoffId).toBe(h.handoff_id);
    const lookup = "handoffs/" + handoffId;
    const response = await request(lookup);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const refs = await response.json() as { plan_id: string; handoff_id: string };
    expect(refs).toEqual({ exp_id: experiment.exp_id, round: 1, plan_id, handoff_id: h.handoff_id });
    if (mode === "external") {
      expect((await request("handoffs/invalid")).status).toBe(404);
      expect((await request("handoffs/" + "0".repeat(32))).status).toBe(404);
      expect((await stack.app.request("/console/v1/" + lookup)).status).toBe(401);
      for (const status of [403, 404]) {
        const other = await admin(stack.app, "/admin/v1/console-tokens", {
          method: "POST", body: JSON.stringify({ project_id: "p1", name: "other-" + status,
            scopes: status === 403 ? ["experiment:read"] : ["experiment:read", "experiment:run"] }),
        });
        const { secret } = await other.json() as { secret: string };
        expect((await stack.app.request("/console/v1/" + lookup, {
          headers: { authorization: "Bearer " + secret },
        })).status).toBe(status);
      }
    }
    const binding = { plan_id: refs.plan_id, handoff_id: refs.handoff_id };
    expect((await request(root + "/access", binding)).status).toBe(403);
    expect((await request(root + "/authorize", binding)).status).toBe(200);
    const { capability } = await (await request(root + "/access", binding)).json() as { capability: string };
    const call = (action: string, body: unknown = binding) => stack.app.request(`/console/v1/${root}/skill/${action}`, {
      method: "POST", headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(h.prompt).toContain(`- RSI 算法　${algorithm === "gepa" ? "GEPA" : "SkillOpt"}`);
    if (section) expect(h.prompt).toContain(target_id);
    if (mode === "external-gepa") expect(h.prompt).toContain("Codex CLI + inherited-student（high）");
    expect(busyAt(30 * 60_000 - 1)).toBe(true);
    expect(busyAt(30 * 60_000)).toBe(false);
    expect((await call("inputs")).status).toBe(409);
    expect((await call("claim")).status).toBe(200);
    expect(busyAt(24 * 60 * 60_000 - 1)).toBe(true);
    expect(busyAt(24 * 60 * 60_000)).toBe(false);
    expect([403, 404, 410]).toContain((await call("start")).status);
    expect((await call("deploy")).status).toBe(403);
    if (section) {
      expect(await (await call("inputs")).json()).toMatchObject({ inputs: { before: "Review the output." } });
      return;
    }
    const inputs = await (await call("inputs")).json() as {
      inputs: { seed_evidence?: Array<Record<string, unknown>>; reproduction?: Record<string, unknown> };
    };
    expect(inputs).toMatchObject({ inputs: { algorithm, before: content, training_case_ids: ["CASE-001-a"],
      train_runs_per_case: 1, runs_per_case: 3, concurrency: reproduction ? 24 : mode === "external" ? 5 : 2 } });
    expect(JSON.stringify(inputs)).not.toMatch(/CASE-002-b|Task B|private evidence text|unselected-history/);
    if (mode === "external-expired") {
      expect(inputs).toMatchObject({ inputs: { seed_evidence: [{ session_id: "reviewed-history",
        stored_revision: 1, digest: expect.any(String), record_count: 1 }] } });
      expect(inputs.inputs.seed_evidence?.[0]).not.toHaveProperty("recent_tool_calls");
      expect(inputs.inputs.seed_evidence?.[0]).not.toHaveProperty("recent_tool_errors");
      expect(h.prompt).toContain("历史训练证据");
      expect(JSON.stringify(h)).not.toMatch(/reviewed-history|private evidence text|unselected-history/);
    } else {
      expect(inputs).not.toHaveProperty("inputs.seed_evidence");
    }
    const upload = async (report: unknown, status = 200) => {
      const response = await call("report", { ...binding, report });
      expect(response.status, await response.clone().text()).toBe(status);
      return response.json();
    };
    const trials = (split: "train" | "test", side: "baseline" | "candidate", ...scores: number[]) => ({
      kind: "trials", split, side, trials: scores.map((score, i) => ({
        case_id: split === "train" ? "CASE-001-a" : "CASE-002-b", repeat: i + 1, score, passed: score >= 70,
      })),
    });
    if (algorithm_config) {
      expect(h).toMatchObject({algorithm_config,...budget});
      expect(h.prompt).toContain("本实验复用一个独立会话");
      expect(h.prompt).toContain("首次提分即停止");
      expect(h.prompt).toContain("max_rules=8");
      expect(inputs).toMatchObject({inputs:{algorithm_config,...budget}});
      for (const id of ["V0","C1","C2"]) {
        if (id !== "V0") await upload({kind:"candidate",candidate_id:id,parent_id:"V0",text:"text-"+id});
        await upload({kind:"trials",split:"train",side:id==="V0"?"baseline":"candidate",
          ...(id!=="V0" && {candidate_id:id}),trials:[{case_id:"CASE-001-a",repeat:1,score:42,
            trial_id:"trial-"+id,trace_filepath:"traces/"+id}]});
      }
      await upload({kind:"freeze",side:"baseline"});
      const frozen = await (await call("inputs")).json();
      expect(frozen).toMatchObject({inputs:{test_skipped_reason:"no_training_improvement"}});
      expect(JSON.stringify(frozen)).not.toMatch(/CASE-002-b|test_case_ids/);
      await upload({kind:"complete"});
      expect(await (await request(roundPath+"report")).json()).toMatchObject({
        external_report:{status:"completed",test:{},test_skipped_reason:"no_training_improvement"}});
      return;
    }
    const baseline = trials("train", "baseline", 40);
    if (reproduction) {
      const observed = (inputs as { inputs: { reproduction: Record<string, unknown> } }).inputs.reproduction;
      expect(observed).toEqual(pinned);
      expect(await (await request(roundPath+"report")).json()).toMatchObject({reproduction:pinned});
      const preflight = { kind: "preflight", observed, executor_ready: true, grader_ready: true };
      Object.assign(baseline.trials[0]!, { trial_id: "v0-1", trace_filepath: "train/v0-1.json" });
      await upload({ kind: "candidate", candidate_id: "V1", parent_id: "V0", text: content + "\nChange.\n" }, 409);
      await upload(baseline, 409);
      await upload({ ...preflight, observed: { ...observed, harness_version: "0.181.0" } }, 409);
      await upload(baseline, 409);
      const negative = {kind:"preflight",failed_checks:["algorithm","executor"]};
      await upload({...negative,failed_checks:["unexpected"]},400);
      expect(await upload(negative)).toMatchObject({external_report:{preflight:{
        ready:false, checks:{algorithm:"failed",executor:"failed"},
      }}});
      await upload(baseline,409);
      expect(await upload(preflight)).toMatchObject({external_report:{preflight:{
        ready:true, checks:{algorithm:"reported",executor:"reported"},
      }}});
      await upload(negative,409);
      expect(await upload(baseline)).toMatchObject({ external_report: { verified: false, trial_progress: { scored: 1 } } });
      const batch = (phase:"train"|"test", id:string, ...scores:number[]) => {
        const data = trials(phase, id === "V0" ? "baseline" : "candidate", ...scores);
        return { ...data, ...(id !== "V0" ? {candidate_id:id} : {}), trials:data.trials.map(t => ({
          ...t, trial_id:phase+id+t.repeat, trace_filepath:phase+"/"+id+t.repeat+".json",
        })) };
      };
      for (const [parent_id, candidate_id, score] of [["V0","V1",75],["V1","V2",65]] as const) {
        await upload({kind:"candidate",parent_id,candidate_id,text:content+"\n"+candidate_id});
        await upload(batch("train",candidate_id,score));
      }
      await upload({kind:"freeze",side:"candidate",candidate_id:"V2"},409);
      await upload({kind:"freeze",side:"candidate",candidate_id:"V1"});
      expect(await (await call("inputs")).json()).toMatchObject({inputs:{test_candidate_ids:["V1"]}});
      await upload(batch("test","V0",40,50,60));
      await upload(batch("test","V1",60,70,80));
      expect(await upload({kind:"complete"})).toMatchObject({external_report:{
        status:"completed",trial_progress:{scored:9,planned:9},mean_delta:20,verified:false,
      }});
      expect(push).not.toHaveBeenCalled();
      return;
    }
    expect((await call("report", { ...binding, plan_id: "stale", report: baseline })).status).toBe(409);
    await upload(trials("test", "baseline", 50), 409);
    await upload(trials("train", "baseline", 50, 60), 400);
    const failure = { case_id: "CASE-001-a", repeat: 1, score: null, error_reason: "timeout" };
    expect(await upload({ ...baseline, trials: [failure] })).toMatchObject({
      external_report: { trial_progress: { scored: 0, invalid: 1 } },
    });
    await upload(baseline);
    expect(await upload(baseline)).toMatchObject({ external_report: { trial_progress: { scored: 1, planned: 7 } } });
    await upload(trials("train", "baseline", 90), 409);
    if (mode === "external-expired") {
      now = new Date(NOW.getTime() + 24 * 60 * 60_000);
      const expired = { status: "expired", external_report: { status: "expired", trial_progress: { scored: 1 } } };
      expect(await (await request(root)).json()).toMatchObject(expired);
      expect(await (await request(roundPath + "report")).json()).toMatchObject(expired);
      expect(await (await request("experiments")).json()).toMatchObject({ experiments: [{ status: "expired" }] });
      expect(await (await request(path)).json()).toMatchObject({ experiment: { status: "expired" } });
      expect((await call("inputs")).status).toBe(409);
      const renewal = await request(root, { plan_id, canvas_id: "canvas1" });
      expect(renewal.status, await renewal.clone().text()).toBe(200);
      const renewed = await renewal.json() as { handoff_id: string };
      expect(renewed).toMatchObject({ status: "pending", external_report: { trial_progress: { scored: 1 } } });
      expect(renewed.handoff_id).not.toBe(binding.handoff_id);
      expect((await call("report", { ...binding, report: baseline })).status).toBe(403);
      const next = { handoff_id: renewed.handoff_id, plan_id };
      expect((await request(root + "/access", next)).status).toBe(403);
      expect((await request(root + "/authorize", next)).status).toBe(200);
      const access = await (await request(root + "/access", next)).json() as { capability: string };
      expect((await request(root + "/skill/claim", next, access.capability)).status).toBe(200);
      expect(await (await request(root + "/skill/inputs", next, access.capability)).json()).toMatchObject({ inputs: next });
      expect((await request(root + "/skill/report", { ...next, report: trials("train", "baseline", 90) },
        access.capability)).status).toBe(409);
      expect((await request(root + "/skill/report", { ...next, report: baseline }, access.capability)).status).toBe(200);
      return;
    }
    if (mode === "external-gepa") {
      expect(await upload({ kind: "freeze", side: "baseline" })).toMatchObject({
        external_report: { final_side: "baseline", trial_progress: { scored: 1, planned: 7 } },
      });
      await upload({ kind: "candidate", text: content + "\nLate change.\n" }, 409);
      await request(root + "/revoke", binding);
      expect(busyAt()).toBe(false);
      expect((await call("inputs")).status).toBe(409);
      return;
    }
    const v1 = { kind: "candidate", candidate_id: "V1", text: content + "\nCheck the assumptions.\n" };
    await upload(v1);
    await upload(v1);
    await upload({ ...v1, text: content + "\nConflict.\n" }, 409);
    await upload({ ...trials("train", "candidate", 60), candidate_id: "V1" });
    await upload({ kind: "candidate", candidate_id: "V2", text: content + "\nCheck the inputs.\n" });
    await upload({ ...trials("train", "candidate", 80), candidate_id: "V2" });
    // The Agent may select an earlier candidate. UEP must not select based on the scores.
    await upload({ kind: "freeze", side: "candidate", candidate_id: "V1" });
    await upload({ kind: "candidate", candidate_id: "V3", text: content + "\nLate edit.\n" }, 409);
    expect(await (await call("inputs")).json()).toMatchObject({
      inputs: { test_case_ids: ["CASE-002-b"], final_side: "candidate" },
    });
    await upload({ kind: "freeze", side: "baseline" }, 409);
    const test = trials("test", "baseline", 50, 60, 70);
    const duplicate = test.trials.map(t => ({...t, trial_id: "one-run"}));
    await upload({ ...test, trials: duplicate }, 409);
    await upload({ ...test, trials: [duplicate[0]] });
    await upload({ ...test, trials: [duplicate[1]] }, 409);
    Object.assign(test.trials[0]!, { trial_id: "one-run" });
    test.trials.reverse();
    await upload(test);
    await upload({ kind: "complete" }, 409);
    await upload(trials("test", "candidate", 70, 72, 74));
    const finished = { status: "completed", verified: false, final_candidate_id: "V1", trial_progress: { scored: 9, planned: 9 },
      train: { baseline: { score_mean: 40, score_std: null }, candidate: { score_mean: 60 } },
      test: { baseline: { score_by_attempt: [50, 60, 70], score_mean: 60, score_std: 10 },
        candidate: { score_mean: 72, score_std: 2, "pass@k": 100 } },
      mean_delta: 12 };
    expect(await upload({ kind: "complete" })).toMatchObject({ external_report: finished });
    expect((await request(root + "/revoke", binding)).status).toBe(409);
    // Keep observe-only plans read-only after a policy change.
    observe?.mockRestore();
    expect(busyAt()).toBe(false);
    now = new Date(NOW.getTime() + 25 * 60 * 60_000);
    expect(await (await request(root)).json()).toMatchObject({ status: "completed", external_report: finished });
    const report = await (await request(roundPath + "report")).json();
    expect(report).toMatchObject({
      external_report: finished, plan_id, can_apply: false, proof_valid: false,
    });
    if (mode === "manual-restored") {
      const old = (report as {manual_apply:{candidate_hash:string;manual_confirmation:string}}).manual_apply;
      base.generation = 9;
      push.mockRejectedValueOnce(new RsiError("binding_conflict","stale version",{phase:"push"}));
      const refused = await request(roundPath + "deploy",old);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({error:{code:"binding_conflict"}});
      const refreshed = await (await request(roundPath+"report")).json() as {manual_apply:typeof old};
      expect(refreshed.manual_apply.candidate_hash).toBe(old.candidate_hash);
      expect(refreshed.manual_apply.manual_confirmation).not.toBe(old.manual_confirmation);
      expect((await request(roundPath+"deploy",old)).status).toBe(409);
      expect(push).toHaveBeenCalledTimes(1);
      push.mockResolvedValueOnce({binding_id,request_id:"manual-"+refreshed.manual_apply.manual_confirmation,
        previous_version:base,applied_version:{...base,generation:10,digest:old.candidate_hash},
        restore_ref:"backup",usage_evidence:[]});
      expect((await request(roundPath+"deploy",refreshed.manual_apply)).status).toBe(200);
      expect(push.mock.calls[1]![1].candidate.base).toEqual(base);
      return;
    }
    if (mode === "manual-expired" || mode === "manual-recovery") {
      const { manual_apply: offer } = report as { manual_apply: { candidate_hash: string; manual_confirmation: string } };
      const request_id = mode === "manual-recovery" ? "custom-request" : "manual-" + offer.manual_confirmation;
      const body = mode === "manual-recovery" ? { ...offer, request_id } : offer;
      const deploy = (bearer = secret) => request(roundPath + "deploy", body, bearer);
      push.mockRejectedValueOnce(new RsiError("source_unavailable", "lost response", { phase: "push" }));
      expect((await deploy()).ok).toBe(false);
      const original = push.mock.calls[0]![1];
      expect(original.request_id).toBe(request_id);
      const pending = { ...offer, request_id };
      const read = async (bearer = secret) => (await request(roundPath + "report", undefined, bearer)).json();
      expect((await read() as { pending_manual_apply: unknown }).pending_manual_apply).toEqual(pending);
      expect((await request(root + "/revoke", binding)).status).toBe(409);
      const replacement = await issue("replacement");
      expect(await read(replacement.secret)).not.toHaveProperty("pending_manual_apply");
      if (mode === "manual-recovery") {
        expect(stack.repo.revokeToken(token.token_id, now.toISOString())).toBe(true);
        expect((await deploy(replacement.secret)).status).toBe(403);
      }
      now = new Date(now.getTime() + 901_000);
      const receipt = { binding_id, request_id, previous_version: base, restore_ref: "restored",
        applied_version: { ...base, generation: 8, digest: offer.candidate_hash }, usage_evidence: [] };
      if (mode === "manual-expired") {
        push.mockRejectedValueOnce(new RsiError("ref_expired", "expired", { phase: "push" }));
      }
      push.mockResolvedValueOnce(receipt);
      const actor = mode === "manual-recovery" ? replacement.secret : secret;
      expect(await read(actor)).toMatchObject({ pending_manual_apply: pending });
      const result = await deploy(actor);
      expect(result.status, await result.clone().text()).toBe(200);
      expect(await result.json()).toMatchObject({ write_receipt: receipt });
      expect(push.mock.calls[1]![1]).toEqual(original);
      expect(await read(actor)).not.toHaveProperty("pending_manual_apply");
      if (mode === "manual-expired") {
        expect(push.mock.calls[2]![1].grant_ref.grant_id).not.toBe(original.grant_ref.grant_id);
        expect(push.mock.calls[2]![1].request_id).toBe(request_id);
        expect((await deploy()).status).toBe(200);
        expect(push).toHaveBeenCalledTimes(3);
      } else {
        expect((await deploy(actor)).status).toBe(403);
        expect(push).toHaveBeenCalledTimes(2);
      }
      return;
    }
    // The default console owner may deploy verified rounds but lacks skills:override.
    expect(report).not.toHaveProperty("manual_apply");
    const candidate_hash = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(v1.text) }]);
    // An external score report does not grant a proof or write access.
    expect((await request(roundPath + "proof-bundle", {})).status).toBe(409);
    expect((await request(roundPath + "deploy", { candidate_hash })).status).toBe(409);
    expect((await request(roundPath + "deploy", { candidate_hash, manual_confirmation: "a".repeat(64) })).status)
      .toBe(mode === "manual-observe" ? 409 : 403);
    expect(stack.repo.listRoundRuns(experiment.exp_id, 1)).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
  } finally {
    observe?.mockRestore();
    await stack.close();
  }
});

it("rejects drift in the imported whole-Skill generation before handoff on a non-strict adapter", async () => {
  const source_id = "src-standard";
  const scope = "default";
  const binding_id = "review";
  const target_id = `skill:${binding_id}`;
  const content = "---\nname: review\ndescription: Review\n---\n\nReview the output.\n";
  const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
  const bundle: SkillBundle = {
    kind: "skill",
    name: binding_id,
    content_sha256: digest,
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
  let generation = 1;
  const currentVersion = () => ({ binding_id, digest, generation });
  const descriptor = () => ({
    target_id,
    binding_id,
    kind: "skill" as const,
    locator: `skills/${binding_id}`,
    contract_version: "1" as const,
    scope,
    current_version: currentVersion(),
    operations: [{ type: "bind_artifact" as const, schema: { type: "object" } }],
    capabilities: { observe: true, experiment: true, publish: true, rollback: true },
  });

  const pullSkills = vi.fn();
  const client: Partial<AdapterClient> = {
    pullSkills,
    async getInfo() {
      return {
        source_id,
        extensions: {
          targets: {
            version: "1",
            kinds: ["skill"],
            scopes: [scope],
            proof_formats: ["target-proof/1"],
            eval_bindings: { baseline: true, candidate: true },
          },
        },
      } as HarnessInfo;
    },
    async listTargets() {
      return { targets: [descriptor()], has_more: false };
    },
    async pullTarget(_source, input) {
      expect(input.target_id).toBe(target_id);
      return {
        pulled_at: NOW.toISOString(),
        binding_version: currentVersion(),
        target_value: bundle,
        asset: { kind: "skill", format: "skill-bundle/1", digest, body: bundle },
        target: descriptor(),
      };
    },
  };

  const stack = await openStack(() => NOW, {
    codexModel: "student-a",
    adapterClient: client as AdapterClient,
  });

  try {
    await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id,
        project_id: "p1",
        harness_type: "codex",
        connection_modes: ["push", "pull"],
        endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const token = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", name: "standard" }),
    });
    const { secret } = (await token.json()) as { secret: string };
    const request = (urlPath: string, body?: unknown) =>
      stack.app.request("/console/v1/" + urlPath, {
        headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });

    const preview = await request(`sources/${source_id}/targets/preview`, { scope });
    expect(preview.status, await preview.clone().text()).toBe(200);
    const previewJson = (await preview.json()) as { targets: Array<{ target_id: string; version: string }> };
    const importedVersion = previewJson.targets[0]!.version;
    expect(importedVersion).toBe(`${digest}:1`);

    const importedTarget = await request(`sources/${source_id}/targets/import`, {
      scope,
      target_id,
      version: importedVersion,
    });
    expect(importedTarget.status, await importedTarget.clone().text()).toBe(201);
    expect(await importedTarget.json()).toMatchObject({
      target: { target_id, scope, version: importedVersion },
    });

    const importedBench = await request("benchmarks/import", {
      format: "official",
      benchmark_id: "bench-std",
      files: [
        {
          rel_path: "benchmark_config.toml",
          content: 'id = "bench-std"\ntitle = "Standard"\nstatus = "published"\nruns = 2\n',
        },
        { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
      ],
    });
    expect(importedBench.status).toBe(201);

    const created = await request("verifications", {
      canvas_id: "review-canvas", target_version: importedVersion, algorithm: "skillopt",
      verification_mode: "evolve",
      source_id,
      benchmark_id: "bench-std",
      target_id,
      scope,
      skill_name: binding_id,
      eval_environment: "target_harness",
    });
    expect(created.status).toBe(201);
    const { experiment } = (await created.json()) as { experiment: { exp_id: string } };
    const expPath = `experiments/${experiment.exp_id}`;
    const roundPath = `${expPath}/rounds/1/`;

    const planRes = await request(roundPath + "plan", {});
    expect(planRes.status, await planRes.clone().text()).toBe(200);
    const plan = (await planRes.json()) as {
      plan_id: string;
      target: { target_id: string; scope: string; version: { binding_id: string; digest: string; generation: number } };
    };
    expect(plan.target).toEqual({
      scope,
      target_id,
      version: { binding_id, digest, generation: 1 },
    });
    expect(`${plan.target.version.digest}:${plan.target.version.generation}`).toBe(importedVersion);

    generation = 2;
    const confirm = { plan_id: plan.plan_id, canvas_id: "review-canvas" };
    expect((await request(roundPath + "handoff", confirm)).status).toBe(409);
    expect(pullSkills).not.toHaveBeenCalled();
  } finally {
    await stack.close();
  }
});
