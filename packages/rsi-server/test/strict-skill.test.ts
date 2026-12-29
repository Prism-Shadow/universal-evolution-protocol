import { ModelCallError } from "../src/experiments/model/client.js";
import { evaluationPlan } from "../src/project/evaluation.js";
import { randomUUID } from "node:crypto";
import {
  computeSkillBundleSha256, computeTargetEvidenceSha256, extractMarkdownSections, verifyPublishGrant, verifyTargetProof,
  type HarnessInfo, type SkillBundle, type TargetsPushRequest, type TargetsRollbackRequest,
} from "@prismshadow/rsi-protocol";
import { expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

it.each(["mean_repair", "mean_repair_missing", "mean_repair_error", "mean_repair_twice", "mean", "mean_boundary", "mean_missing", "observed", "missing", "changed", "mirror", "absent", "policy-change",
  "section", "section_comparison", "section_mismatch", "section_unavailable", "section_standard", "section_range",
  "external", "external-gepa",
  "verified", "pareto", "observe", "comparison", "stale", "paused", "cancelled", "pause_policy", "diagnosis_only", "legacy_verify"])("Skill with %s execution", async (mode) => {
  const external = mode.startsWith("external");
  const algorithm = mode === "external-gepa" ? "gepa" : "skillopt";
  const section = mode.startsWith("section");
  const comparison = mode === "comparison" || mode === "section_comparison";
  const meanGate = mode.startsWith("mean");
  const repair = mode.startsWith("mean_repair");
  let diagnoses = 0;
  let image = "sha256:" + "a".repeat(64);
  const runtime = (session_id: string) => ({session_id, requested_model:"default-model", expected_model:"fixture-exact",
    requested_effort:"medium", observed_model:"fixture-exact", observed_effort:"medium", source:"response.completed", image_id:image} as const);
  const managed = external || meanGate || section || ["verified", "pareto", "observe", "comparison", "stale", "paused", "cancelled", "pause_policy", "diagnosis_only", "legacy_verify"].includes(mode);
  const interrupt = ["paused", "cancelled", "pause_policy"].includes(mode);
  const keys = ProofKeyStore.createEphemeral(() => NOW);
  const source_id = "src-strict";
  const agent_id = "default_agent";
  const scope = "default";
  const binding_id = "review";
  const target_id = section ? "skill:review#rules" : "skill:review";
  const content = "---\nname: review\ndescription: Review\n---\n\n" +
    (section ? "## Rules\nReview the output.\n\n## Other\nKeep this text.\n" : "Review the output.\n");
  const digest = mode === "absent" ? "absent" : computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
  const bundle: SkillBundle | null = mode === "absent" ? null : {
    kind: "skill", name: binding_id, content_sha256: digest,
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
  const base = { binding_id, digest, generation: 7 };
  const legacy = vi.fn();
  const push = vi.fn(async (_source, req: TargetsPushRequest) => {
    const candidate_digest = req.candidate.candidate_digest;
    expect(req.candidate.change.operation).toBe(section ? "replace_text" : "bind_artifact");
    expect(verifyTargetProof(req.verification!, {
      source_id, agent_id, scope, binding_id, target_id, base, candidate_digest,
      trusted_keys: keys.publicKeyMap(), require_signature: true, now: NOW,
    }).ok).toBe(true);
    expect(verifyPublishGrant(req.grant_ref!, {
      action: "push", source_id, agent_id, scope, binding_id, expected_current: base,
      target_digest: candidate_digest, trusted_keys: keys.publisherPublicKeyMap(), require_signature: true, now: NOW,
    }).ok).toBe(true);
    return {
      binding_id, request_id: req.request_id, previous_version: base, usage_evidence: [],
      applied_version: { binding_id, digest: candidate_digest, generation: 8 },
      restore_ref: "trst_0123456789abcdef01234567",
    };
  });
  const rollback = vi.fn(async (_source, req: TargetsRollbackRequest) => {
    expect(verifyPublishGrant(req.grant_ref!, {
      action: "rollback", source_id, agent_id, scope, binding_id, expected_current: req.expected_current,
      target_digest: digest, trusted_keys: keys.publisherPublicKeyMap(), require_signature: true, now: NOW,
    }).ok).toBe(true);
    return {
      binding_id, request_id: req.request_id, previous_version: req.expected_current, usage_evidence: [],
      applied_version: { ...base, generation: 9 }, restore_ref: req.restore_ref,
    };
  });
  let reads = 0;
  let proposals = 0;
  let baselineDispatches = 0;
  let signal!: () => void;
  const paused = new Promise<void>(resolve => { signal = resolve; });
  let finish!: () => void;
  const release = new Promise<void>(resolve => { finish = resolve; });
  const client: Partial<AdapterClient> = {
    pullSkills: mode === "legacy_verify" ? async () => ({ pulled_at: NOW.toISOString(), skills: [bundle!] }) : legacy,
    pushSkills: legacy, rollbackSkills: legacy, pushTarget: push, rollbackTarget: rollback,
    async getInfo() {
      const strict = mode !== "legacy_verify" && mode !== "section_standard" && !(mode === "pause_policy" && baselineDispatches > 0);
      return { source_id, ...(mode === "legacy_verify" ? {} : { extensions: { targets: {
        version: "1", strict_writes: strict && (mode !== "policy-change" || reads < 2), kinds: ["skill"], scopes: [scope],
        proof_formats: ["target-proof/1"],
        eval_bindings: { baseline: mode !== "mirror", candidate: mode !== "mirror" },
      } } }) } as HarnessInfo;
    },
    async pullTarget(_source, input) {
      expect(input.target_id).toBe(target_id);
      reads++;
      const current_version = (mode === "changed" || mode === "stale") && reads > 1 ? { ...base, generation: 8 } : base;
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
  const stack = await openStack(() => NOW, {
    proofKeys: keys, adapterClient: client as AdapterClient,
    ...(mode === "external" ? { codexModel: "default-model" } : {}),
    ...(external ? { experimentAlgorithms: { [algorithm]: fakeExperimentDrivers() } } : {}),
    experimentDrivers: {
      recheckDemo: () => ({image, model:"default-model", timeoutMs:300000}),
      async checkEvaluation() {},
      async diagnoseDefects(ctx) {
        if (repair) {
          diagnoses++;
          if (diagnoses === 1 || mode === "mean_repair_twice") {
            const result = mode === "mean_repair_error" ? "failed" : "timeout";
            throw new ModelCallError(`Isolated Codex returned no model response (${result}).`, { duration_ms:120005 });
          }
          ctx.onModelMetrics?.({runtime_evidence: runtime("diagnosis")});
        }
        const diagnosis = await fakeExperimentDrivers().diagnoseDefects(ctx);
        if (mode === "diagnosis_only") {
          diagnosis.clusters[0]!.attribution = {
            kind: "grader_dispute", evidence_refs: ["baseline:1"], hypothesis: "ambiguous", preserve: [],
          };
        }
        return diagnosis;
      },
      async proposeCandidate(ctx) {
        proposals++;
        if (repair) ctx.onModelMetrics?.({runtime_evidence: runtime("proposal")});
        if (section) expect(ctx.baseValue).toBe("Review the output.");
        return fakeExperimentDrivers().proposeCandidate({ ...ctx, round: proposals });
      },
      async evaluateSide(ctx) {
        if (section && ctx.side === "candidate") {
          expect(ctx.candidateBinding?.target_id).toBe(target_id);
          expect(ctx.candidateBinding?.change.operation).toBe("replace_text");
          expect(ctx.skillBundle?.files[0]?.content).toBe(content.replace("Review the output.", String(ctx.candidateBinding?.change.value)));
        }
        expect(ctx.baseBinding).toEqual(mode === "legacy_verify" ? { ...base, generation: 0 } : base);
        if (ctx.splitName === "diagnostic" && ctx.side === "baseline") {
          baselineDispatches++;
          if (interrupt) { signal(); await release; }
        }
        const scores = await fakeExperimentDrivers().evaluateSide(ctx);
        const actual = ctx.candidateBinding?.candidate_digest ?? digest;
        scores.agent_state_version = actual;
        if (managed) {
          scores.data_coverage.sessions = ctx.experiment.runsPerCase;
          for (const counts of Object.values(scores.data_coverage.domains)) counts.available = ctx.experiment.runsPerCase;
          if (mode === "pareto" && ctx.splitName === "diagnostic" && ctx.side === "candidate" && proposals === 1) {
            scores.metrics.duration_ms = 2400;
          }
          const miss = ctx.splitName === "diagnostic" && ctx.side === "candidate" &&
            (mode === "observe" || mode === "verified" && proposals === 1);
          for (const item of scores.case_scores) {
            if (miss) scores.metrics.score = item.score = 0;
            for (const run of item.runs) {
              if (miss) run.score = 0;
              run.session_id += "-" + actual;
              if (!meanGate) ctx.onTrial!({ trial_id: run.session_id, session_id: run.session_id,
                score: run.score, unrounded_score: run.score, tokens: { input: 8, cached_input: 2, output: 1 } });
            }
          }
        }
        for (const item of scores.case_scores) for (const run of item.runs) {
          const run_id = randomUUID();
          run.run_id = run_id;
          const levels = ["configured", "bound", "triggered", "acted"] as const;
          const entries = levels.filter(level => (mode !== "missing" && mode !== "mean_missing") || level !== "acted").map(coverage => ({
            run_id, target_id, binding_id, expected_digest: actual, actual_digest: actual, coverage,
            ...(coverage === "acted" ? { call_id: "read", record_index: 0 } : {}),
          }));
          run.target_run = {
            actual_binding: { ...base, digest: actual }, target_evidence: entries,
            target_evidence_sha256: computeTargetEvidenceSha256(entries),
          };
          if (meanGate) {
            if (ctx.splitName === "holdout") run.score = ctx.side === "baseline" ? 70 : mode === "mean_boundary" ? 73 : 73.01;
            ctx.onTrial!({ trial_id: run_id, session_id: run.session_id, score: run.score, unrounded_score: run.score,
              ...(repair ? {runtime_evidence: runtime(run.session_id),
                grader_runtime: mode === "mean_repair_missing" ? undefined : runtime("grader-" + run.session_id)} : {}),
              evidence_digest: run.target_run.target_evidence_sha256, tokens: { input: 8, cached_input: 2, output: 1 } });
          }
        }
        return scores;
      },
    },
  });
  try {
    if (repair) {
      vi.stubEnv("RSI_CODEX_DEMO", "1");
      vi.stubEnv("RSI_CODEX_DEMO_EXPECTED_MODEL", "fixture-exact");
    }
    await admin(stack.app, "/admin/v1/sources", {
      method: "POST", body: JSON.stringify({
        source_id, project_id: "p1", harness_type: "codex",
        connection_modes: ["push", "pull"], endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const token = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST", body: JSON.stringify({ project_id: "p1", name: "strict" }),
    });
    const { secret } = await token.json() as { secret: string };
    const request = async (path: string, body?: unknown) => {
      const response = await stack.app.request("/console/v1/" + path, {
        headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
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
        ...(repair ? ["c","d"].map((v,i) => ({ rel_path:`CASE-00${i+3}-${v}/statement/README.md`,content:`Task ${v}` })) : []),
      ],
    });
    expect(imported.status).toBe(201);
    const allocation = {
      ...(mode === "mean" || external ? { canvas_id: "canvas1", target_version: digest + ":7" } : {}),
      ...(mode === "external" ? { student_model: "default-model" } : {}),
      ...(external ? { execution: "external", train_runs_per_case: 1, runs_per_case: 3, algorithm } : {}),
      ...(managed ? { verification_mode: comparison ? "comparison" : mode === "observe" ? "observe" : "evolve" } : {}),
      ...(section ? { target_id, operation: mode === "section_mismatch" ? "bind_artifact" : "replace_text" } : {}),
      source_id, benchmark_id, skill_name: binding_id,
      ...(mode === "pareto" ? { gate_policy: "pareto" } : {}),
      ...(meanGate ? { gate_policy: "holdout_mean_gt_3pp_v1" } : {}),
      eval_environment: mode === "mirror" ? "platform_mirror" : "target_harness",
    };
    if (mode === "external") {
      expect((await request("verifications", { ...allocation, student_model: "wrong-model" })).status).toBe(409);
      expect((await request("verifications", { ...allocation, teacher_model: "default-model" })).status).toBe(400);
    }
    const create = () => request(managed ? "verifications" : "experiments", allocation);
    const [created, concurrent] = await Promise.all([create(), mode === "mean" ? create() : undefined]);
    if (mode === "section_mismatch") {
      expect(created.status).toBe(409);
      return;
    }
    expect(created.status).toBe(201);
    const { experiment } = await created.json() as { experiment: { exp_id: string } };
    if (concurrent) {
      expect(concurrent.status).toBe(201);
      expect(await concurrent.json()).toMatchObject({ experiment: { exp_id: experiment.exp_id } });
      expect((await request("verifications", { ...allocation, benchmark_digest: "f".repeat(64) })).status).toBe(409);
    }
    const path = "experiments/" + experiment.exp_id;
    const roundPath = path + "/rounds/1/";
    if (managed) {
      const selection = comparison ? { candidate: section ? "Updated rules." : content + "\nUpdated.\n" } : {};
      const plan = await request(roundPath + "plan", selection);
      if (mode === "section_unavailable" || mode === "section_range") {
        expect(plan.status).toBe(409);
        expect(await plan.json()).toMatchObject({ error: {
          code: mode === "section_range" ? "binding_conflict" : "unsupported_capability",
        } });
        expect(baselineDispatches).toBe(0);
        return;
      }
      expect(plan.status, await plan.clone().text()).toBe(200);
      if (meanGate) expect(await plan.clone().json()).toMatchObject({ gate_policy: "holdout_mean_gt_3pp_v1" });
      if (section) expect(await plan.clone().json()).toMatchObject({target:{target_id,version:base},before:"Review the output."});
      const { plan_id, max_trials } = await plan.json() as { plan_id: string; max_trials: number };
      expect(max_trials).toBe(repair ? 20 : comparison || external ? 8 : 10);
      expect((await request(roundPath + "stages/auto/run", {})).status).toBe(409);
      expect((await request(roundPath + "verify", { ...selection, plan_id, max_trials: max_trials + 1 })).status).toBe(409);
      expect(baselineDispatches).toBe(0);
      const confirm = { ...selection, plan_id, max_trials };
      let started: Response;
      if (mode === "mean" || repair || external) {
        const root = roundPath + "handoff";
        const generated = await request(root, { plan_id, canvas_id: "canvas1", ...(external ? { execution: "external" } : {}) });
        expect(generated.status, await generated.clone().text()).toBe(200);
        const h = await generated.json() as { handoff_id: string; prompt: string; status: string };
        if (mode === "mean") {
          expect(await (await create()).json()).toMatchObject({ experiment: { exp_id: experiment.exp_id } });
          expect(await (await request(root, { plan_id, canvas_id: "canvas1" })).json()).toMatchObject({ handoff_id: h.handoff_id });
          expect((await request(root, { plan_id, canvas_id: "other" })).status).toBe(409);
        }
        expect(h.status).toBe("pending");
        expect(h.prompt).not.toContain(content);
        expect(h.prompt).not.toContain(secret);
        const binding = { plan_id, handoff_id: h.handoff_id };
        expect((await request(root + "/access", binding)).status).toBe(403);
        expect((await request(roundPath + "verify", confirm)).status).toBe(409);
        expect((await request(root + "/authorize", binding)).status).toBe(200);
        const { capability } = await (await request(root + "/access", binding)).json() as { capability: string };
        const call = (action: string, body: unknown = binding) => stack.app.request(`/console/v1/${root}/skill/${action}`, {
          method: "POST", headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" }, body: JSON.stringify(body),
        });
        if (external) {
          expect(h.prompt).toContain(`"algorithm":"${algorithm}"`);
          const cutoff = new Date(NOW.getTime() - 24 * 60 * 60_000).toISOString();
          expect(stack.repo.hasExternalClaimAfter(cutoff)).toBe(false);
          expect((await call("inputs")).status).toBe(409);
          expect((await call("claim")).status).toBe(200);
          expect(stack.repo.hasExternalClaimAfter(cutoff)).toBe(true);
          expect(stack.repo.hasExternalClaimAfter(NOW.toISOString())).toBe(false);
          expect((await call("start")).status).toBe(403);
          expect((await call("deploy")).status).toBe(403);
          const inputs = await (await call("inputs")).json();
          expect(inputs).toMatchObject({ inputs: { algorithm, before: content, training_case_ids: ["CASE-001-a"],
            train_runs_per_case: 1, runs_per_case: 3 } });
          expect(JSON.stringify(inputs)).not.toMatch(/CASE-002-b|Task B/);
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
          const baseline = trials("train", "baseline", 40);
          expect((await call("report", { ...binding, plan_id: "stale", report: baseline })).status).toBe(409);
          await upload(trials("test", "baseline", 50), 409);
          await upload(trials("train", "baseline", 50, 60), 400);
          const failure = { case_id: "CASE-001-a", repeat: 1, score: null, error_reason: "timeout" };
          expect(await upload({ ...baseline, trials: [failure] })).toMatchObject({
            external_report: { trial_progress: { scored: 0, invalid: 1 } },
          });
          await upload(baseline);
          expect(await upload(baseline)).toMatchObject({ external_report: { trial_progress: { scored: 1, planned: 8 } } });
          await upload(trials("train", "baseline", 90), 409);
          if (mode === "external-gepa") {
            expect(await upload({ kind: "freeze", side: "baseline" })).toMatchObject({
              external_report: { final_side: "baseline", trial_progress: { scored: 1, planned: 7 } },
            });
            await upload({ kind: "candidate", text: content + "\nLate change.\n" }, 409);
            await request(root + "/revoke", binding);
            expect(stack.repo.hasExternalClaimAfter(cutoff)).toBe(false);
            expect((await call("inputs")).status).toBe(409);
            return;
          }
          await upload({ kind: "candidate", text: content + "\nCheck the assumptions.\n" });
          await upload(trials("train", "candidate", 60));
          await upload({ kind: "freeze", side: "candidate" });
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
          const finished = { status: "completed", verified: false, trial_progress: { scored: 8, planned: 8 },
            train: { baseline: { score_mean: 40, score_std: null }, candidate: { score_mean: 60 } },
            test: { baseline: { score_by_attempt: [50, 60, 70], score_mean: 60, score_std: 10 },
              candidate: { score_mean: 72, score_std: 2, "pass@k": 100 } },
            mean_delta: 12 };
          expect(await upload({ kind: "complete" })).toMatchObject({ external_report: finished });
          expect(stack.repo.hasExternalClaimAfter(cutoff)).toBe(false);
          expect(await (await request(root)).json()).toMatchObject({ external_report: finished });
          expect(await (await request(roundPath + "report")).json()).toMatchObject({
            external_report: finished, plan_id, can_apply: false, proof_valid: false,
          });
          expect(stack.repo.listRoundRuns(experiment.exp_id, 1)).toHaveLength(0);
          expect(push).not.toHaveBeenCalled();
          return;
        }
        expect((await call("start")).status).toBe(409);
        expect((await call("claim")).status).toBe(200);
        expect((await call("start", { ...binding, candidate: "changed" })).status).toBe(409);
        expect((await call("deploy")).status).toBe(403);
        expect((await stack.app.request(`/console/v1/${roundPath}report`, { headers: { authorization: `Bearer ${capability}` } })).status).toBe(401);
        expect(baselineDispatches).toBe(0);
        const [one, two] = await Promise.all([call("start"), call("start")]);
        expect(one.status, await one.clone().text()).toBe(200);
        expect(two.status).toBe(200);
        expect((await two.json() as {run_id:string}).run_id).toBe((await one.clone().json() as {run_id:string}).run_id);
        expect(stack.repo.listRoundRuns(experiment.exp_id, 1)).toHaveLength(1);
        expect(await (await call("status")).text()).not.toMatch(/case_id|session_id|markdown|candidate_hash/);
        if (repair) {
          const id = experiment.exp_id;
          const run_id = (await one.json() as {run_id:string}).run_id;
          const retry = { ...binding, run_id, teacher_timeout_ms:300000 };
          const repairPath = roundPath + "repair";
          await vi.waitFor(() => expect(stack.repo.getExperimentRun(run_id)?.status).toBe("failed"));
          const saved = () => evaluationPlan(stack.repo.getExperiment(id)!)!;
          const baseline = saved().trials!;
          expect(baseline).toHaveLength(4);
          expect(baselineDispatches).toBe(2);
          expect(saved().recovery?.calls).toMatchObject([{stage:"diagnose",outcome:"model_error",duration_ms:120005}]);
          expect((await request(roundPath+"resume",{})).status).toBe(409);
          expect((await call("repair")).status).toBe(403);
          for (const change of [{run_id:"other"},{plan_id:"changed"},{handoff_id:"changed"},{max_trials:21},{teacher_timeout_ms:120000}]) {
            expect((await request(repairPath, {...retry,...change})).status).toBe(409);
          }
          const other = await admin(stack.app, "/admin/v1/console-tokens", { method:"POST",body:JSON.stringify({project_id:"p1",name:"other"}) });
          const otherToken = (await other.json() as {secret:string}).secret;
          expect((await stack.app.request("/console/v1/"+repairPath,{method:"POST",headers:{authorization:`Bearer ${otherToken}`,
            "content-type":"application/json"},body:JSON.stringify(retry)})).status).toBe(409);
          image = "changed";
          expect((await request(repairPath,retry)).status).toBe(409);
          image = "sha256:" + "a".repeat(64);
          expect(saved().recovery?.retries).toHaveLength(0);
          if (mode === "mean_repair_error" || mode === "mean_repair_missing") {
            expect((await request(repairPath,retry)).status).toBe(409);
            expect(diagnoses).toBe(1);
            expect(proposals).toBe(0);
            return;
          }
          const replies = await Promise.all([request(repairPath,retry),request(repairPath,retry)]);
          expect(replies.map(r => r.status).sort(), await Promise.all(replies.map(r => r.clone().text())).then(x => x.join())).toEqual([202,409]);
          expect(await replies.find(r => r.status === 202)!.json()).toMatchObject({run_id});
          const end = mode === "mean_repair_twice" ? "failed" : "completed";
          await vi.waitFor(() => expect(stack.repo.getExperimentRun(run_id)?.status).toBe(end));
          expect((await request(repairPath,retry)).status).toBe(409);
          expect(stack.repo.listRoundRuns(id,1)).toHaveLength(1);
          expect(saved().trials?.slice(0,4)).toEqual(baseline);
          expect(saved().limit).toBe(20);
          expect(saved().completed).toBe(end === "failed" ? 4 : 16);
          expect(saved().recovery?.retries).toEqual([{stage:"diagnose",attempt:1,reason:"model_unavailable"}]);
          expect(saved().recovery?.calls?.slice(0,2)).toMatchObject([{outcome:"model_error",retry:0},{stage:"diagnose",retry:1}]);
          expect(stack.repo.getExperimentRun(run_id)?.events).toEqual(expect.arrayContaining([
            expect.objectContaining({event:"run.failed"}),expect.objectContaining({event:"diagnose.repair"}),expect.objectContaining({event:"run.resumed"})]));
          expect(baselineDispatches).toBe(2);
          expect(diagnoses).toBe(2);
          if (end === "completed") {
            // 只投影旧格式的读视图；不更改数据库中原来的签名、试次和授权。
            const frozen = stack.repo.getExperiment(id)!;
            const historical = structuredClone(frozen);
            const prior = (historical.state.handoffs as Record<string,Record<string,unknown>>)[1]!;
            delete prior.handoff_skill;
            const get = stack.repo.getExperiment.bind(stack.repo);
            const read = vi.spyOn(stack.repo,"getExperiment").mockImplementation(key => key === id ? structuredClone(historical) : get(key));
            try {
              const receipt = await (await request(root)).json();
              expect(receipt).toMatchObject({run_id, plan_id, read_only:true, status:"completed"});
              expect(receipt).not.toHaveProperty("prompt");
              expect((await request(root+"/access",binding)).status).toBe(409);
              expect((await call("start")).status).toBe(409);
              const report = async () => (await request(roundPath+"report")).json();
              expect(await report()).toMatchObject({run_id,plan_id,gate:"approved",proof_issued:true,proof_valid:true,can_apply:true});
              const peer = {headers:{authorization:`Bearer ${otherToken}`}};
              expect((await stack.app.request("/console/v1/"+root,peer)).status).toBe(404);
              const limited = await (await stack.app.request("/console/v1/"+roundPath+"report",peer)).json();
              expect(limited).toMatchObject({can_apply:false});
              expect(limited).not.toHaveProperty("trials");
              const record = evaluationPlan(historical)!.trials![0]!;
              const original = record.evidence_digest;
              record.evidence_digest = "0".repeat(64);
              expect(await report()).toMatchObject({proof_issued:true,proof_valid:false,can_apply:false});
              record.evidence_digest = original;
              const state = historical.state as unknown as import("../src/experiments/engine.js").ExperimentState;
              state.rounds[1]!.verification_proof!.proof_sha256 = "0".repeat(64);
              expect(await report()).toMatchObject({proof_issued:true,proof_valid:false,can_apply:false});
            } finally { read.mockRestore(); }
            expect(stack.repo.getExperiment(id)).toEqual(frozen);
            expect(stack.repo.listRoundRuns(id,1)).toHaveLength(1);
            expect(push).not.toHaveBeenCalled();
          }
          return;
        }
        started = one;
      } else started = await request(roundPath + "verify", confirm);
      if (mode === "stale") {
        expect(started.status).toBe(409);
        expect(baselineDispatches).toBe(0);
        return;
      }
      expect(started.status, await started.clone().text()).toBe(mode === "mean" ? 200 : 202);
      const { run_id } = await started.json() as { run_id: string };
      if (interrupt) {
        await paused;
        try { expect((await request(roundPath + "pause", {})).status).toBe(200); } finally { finish(); }
        await vi.waitFor(() => expect(stack.repo.getExperimentRun(run_id)?.status).toBe("paused"));
        expect(await (await request(roundPath + "report")).json()).toMatchObject({ status: "paused", completed: 2 });
        expect(await (await request(path)).json()).toMatchObject({
          experiment: { active_run: { status: "paused" }, rounds: [{ status: "paused", completed_trials: 2 }] },
        });
        if (mode === "pause_policy") {
          expect((await request(roundPath + "resume", {})).status).toBe(409);
          expect(baselineDispatches).toBe(1);
          return;
        }
        if (mode === "cancelled") {
          expect((await request(roundPath + "cancel", {})).status).toBe(200);
          expect((await request(roundPath + "resume", {})).status).toBe(409);
          expect(await (await request(roundPath + "report")).json()).toMatchObject({
            result: "cancelled", status: "cancelled", completed: 2, proof_issued: false,
          });
          expect(proposals).toBe(0);
          return;
        }
        expect((await request(roundPath + "resume", {})).status).toBe(200);
      }
      await vi.waitFor(() => expect(stack.repo.getExperimentRun(run_id)?.status).toMatch(/^(completed|failed)$/));
      const report = await (await request(roundPath + "report")).json() as {
        status: string; result: string; completed: number; candidate: string; proof_issued: boolean;
      };
      expect(report.status, JSON.stringify(stack.repo.getExperimentRun(run_id)?.error)).toBe("completed");
      expect(baselineDispatches).toBe(1);
      expect((await request(roundPath + "verify", confirm)).status).toBe(409);
      if (mode === "diagnosis_only") {
        expect(report).toMatchObject({ result: "diagnosis_only", proof_issued: false, completed: 2 });
        expect(proposals).toBe(0);
        return;
      }
      const twice = mode === "verified" || mode === "pareto" || mode === "observe";
      expect(proposals).toBe(comparison ? 0 : twice ? 2 : 1);
      expect(report).toMatchObject({
        completed: twice ? 10 : 8, max_trials, trial_counts: { recorded: twice ? 10 : 8 },
        token_usage: { total: { cached_input: twice ? 20 : 16 }, trials: { cached_input: twice ? 20 : 16 } },
        statistics: {
          diagnostic: { comparisons: twice ? [{ paired_cases: 1 }, { paired_cases: 1 }] : [{ paired_cases: 1 }] },
          holdout: { comparisons: [{ attempt: twice && mode !== "observe" ? 2 : 1, paired_cases: 1 }] },
        },
      });
      if (mode === "verified") {
        const read = await admin(stack.app, "/admin/v1/console-tokens", {
          method: "POST", body: JSON.stringify({ project_id: "p1", name: "summary", scopes: ["experiment:read"] }),
        });
        const viewer = await read.json() as { secret: string };
        const response = await stack.app.request("/console/v1/" + roundPath + "report", {
          headers: { authorization: "Bearer " + viewer.secret },
        });
        expect(response.status).toBe(200);
        const summary = await response.json();
        expect(summary).toMatchObject({ statistics: { diagnostic: { planned_cases: 1 } } });
        expect(JSON.stringify(summary)).not.toMatch(/"cases":|"case_id":|"trials":\[|"before":|"findings":|"session_id":/);
        expect((await request(path + "/rounds/next", {})).status).toBeLessThan(300);
        expect(await (await request(roundPath + "report")).json()).toMatchObject({
          round: 1, selected_attempt: 2, completed: 10, max_trials: 10,
        });
      }
      if (meanGate) {
        expect(report).toMatchObject({ gate_policy: "holdout_mean_gt_3pp_v1", proof_issued: mode === "mean",
          proof_valid: mode === "mean", can_apply: mode === "mean",
          gate: mode === "mean" ? "approved" : mode === "mean_boundary" ? "rejected" : "inconclusive" });
        const candidate_hash = stack.repo.getExperimentRun(run_id)?.result?.candidate_hash;
        expect((await request(roundPath + "deploy", { candidate_hash, override: { reason: "review" } })).ok).toBe(false);
        expect(push).not.toHaveBeenCalled();
        if (mode === "mean") expect((await request(roundPath + "deploy", { candidate_hash })).status).toBe(200);
        return;
      }
      if (comparison || mode === "observe") {
        expect(report.proof_issued).toBe(false);
        const candidate_hash = stack.repo.getExperimentRun(run_id)?.result?.candidate_hash;
        expect((await request(roundPath + "deploy", { candidate_hash, override: { reason: "review" } })).ok).toBe(false);
        expect(push).not.toHaveBeenCalled();
      } else expect(report.proof_issued).toBe(true);
      return;
    }
    const start = await request(path + "/rounds/1/stages/auto/run", {});
    expect(start.status).toBe(202);
    const { run_id } = await start.json() as { run_id: string };
    const events = await (await request("runs/" + run_id + "/events")).text();
    const overview = await (await request(path)).json() as {
      experiment: { rounds: Array<{ candidate_hash: string; gate_status: string }> };
    };
    const round = overview.experiment.rounds[0]!;
    expect(reads, events).toBeGreaterThanOrEqual(2);
    if (mode === "changed" || mode === "policy-change") {
      expect(events).toContain(mode === "changed" ? "binding_conflict" : "unsupported_capability");
      expect(push).not.toHaveBeenCalled();
      return;
    }
    expect(round.gate_status, events).toBe(mode === "missing" ? "inconclusive" : "approved");
    const history = await (await request(roundPath + "report")).json();
    expect(history).toMatchObject({ mode: "manual", statistics: { diagnostic: { planned_cases: 1 } }, trial_counts: null });
    expect(history).not.toHaveProperty("max_trials");
    expect(history).toHaveProperty("stage_metrics.diagnostic_baseline.tokens");
    const deployed = await request(path + "/rounds/1/deploy", { candidate_hash: round.candidate_hash });
    if (mode === "missing") {
      expect(deployed.ok).toBe(false);
      expect(push).not.toHaveBeenCalled();
      return;
    }
    const result = await deployed.json() as { write_receipt: { restore_ref: string; applied_version: unknown } };
    expect(result).toMatchObject({ write_receipt: { applied_version: { digest: round.candidate_hash, generation: 8 } } });
    expect(push).toHaveBeenCalledTimes(1);
    expect(await (await request(roundPath + "report")).json()).toMatchObject({ applied: true, result: "deployed" });
    const reverted = await request("sources/" + source_id + "/targets/rollback", {
      binding_id, restore_ref: result.write_receipt.restore_ref,
      expected_current: result.write_receipt.applied_version, reason: "restore baseline",
    });
    expect(reverted.status, await reverted.text()).toBe(200);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(await (await request("experiments")).json()).toMatchObject({
      experiments: [{ exp_id: experiment.exp_id, status: "rolled_back" }],
    });
    expect(await (await request(path)).json()).toMatchObject({
      experiment: { status: "rolled_back", rounds: [{ status: "rolled_back", deployed: { restore_ref: result.write_receipt.restore_ref } }] },
    });
    expect(await (await request(roundPath + "report")).json()).toMatchObject({
      rolled_back: true, applied: false, result: "rolled_back",
    });
    expect(stack.repo.getTarget(source_id, scope, target_id)).toMatchObject({
      liveAssetDigest: digest, liveGeneration: 9,
    });
  } finally {
    if (repair) vi.unstubAllEnvs();
    await stack.close();
    expect(legacy).not.toHaveBeenCalled();
  }
});

it("hydrates default-scope whole-Skill plan version via targets/1 on non-strict adapters and reports legacy rollback status", async () => {
  const keys = ProofKeyStore.createEphemeral(() => NOW);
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
  const pushTarget = vi.fn();
  const rollbackTarget = vi.fn();
  const pushSkills = vi.fn(async (_source, req: { skills: SkillBundle[]; request_id: string }) => ({
    backup_id: req.request_id === "fresh-approval" ? "bak_legacy_std_2" : "bak_legacy_std_1",
    applied: [binding_id],
    skipped: [],
    conflicts: [],
    diffs: [{ name: binding_id, added: [], modified: ["SKILL.md"], removed: [] }],
    bundle_hashes: { [binding_id]: req.skills[0]!.content_sha256 },
    trust_state: "active" as const,
  }));
  const rollbackSkills = vi.fn(async () => ({
    restored: [binding_id],
    removed: [],
    current_hashes: { [binding_id]: digest },
    trust_state: "active" as const,
  }));

  let seenBaseBinding: unknown;
  let seenStrictSkill: unknown;
  const client: Partial<AdapterClient> = {
    pullSkills,
    pushSkills,
    rollbackSkills,
    pushTarget,
    rollbackTarget,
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
    proofKeys: keys,
    adapterClient: client as AdapterClient,
    experimentDrivers: {
      async evaluateSide(ctx) {
        seenBaseBinding = ctx.baseBinding;
        seenStrictSkill = ctx.experiment.state.strict_skill;
        const scores = await fakeExperimentDrivers().evaluateSide(ctx);
        const actual = ctx.candidateBinding?.candidate_digest ?? digest;
        scores.agent_state_version = actual;
        scores.data_coverage.sessions = ctx.experiment.runsPerCase;
        for (const counts of Object.values(scores.data_coverage.domains)) {
          counts.available = ctx.experiment.runsPerCase;
        }
        for (const item of scores.case_scores) {
          for (const run of item.runs) {
            run.session_id += "-" + actual;
            ctx.onTrial!({
              trial_id: run.session_id,
              session_id: run.session_id,
              score: run.score,
              unrounded_score: run.score,
              tokens: { input: 8, cached_input: 2, output: 1 },
            });
          }
        }
        return scores;
      },
    },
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
      max_trials: number;
      target: { target_id: string; scope: string; version: { binding_id: string; digest: string; generation: number } };
    };
    expect(plan.target).toEqual({
      scope,
      target_id,
      version: { binding_id, digest, generation: 1 },
    });
    expect(`${plan.target.version.digest}:${plan.target.version.generation}`).toBe(importedVersion);

    // Generation bump between plan and verify is rejected as drift.
    generation = 2;
    expect((await request(roundPath + "verify", { plan_id: plan.plan_id, max_trials: plan.max_trials })).status).toBe(409);
    generation = 1;

    const started = await request(roundPath + "verify", { plan_id: plan.plan_id, max_trials: plan.max_trials });
    expect(started.status, await started.clone().text()).toBe(202);
    const { run_id } = (await started.json()) as { run_id: string };
    await vi.waitFor(() => expect(stack.repo.getExperimentRun(run_id)?.status).toMatch(/^(completed|failed)$/));

    expect(seenBaseBinding).toEqual({ binding_id, digest, generation: 1 });
    expect(seenStrictSkill).toBe(false);
    expect(pullSkills).not.toHaveBeenCalled();

    const overview = (await (await request(expPath)).json()) as {
      experiment: { rounds: Array<{ candidate_hash: string }> };
    };
    const candidate_hash = overview.experiment.rounds[0]!.candidate_hash;
    expect(await (await request(roundPath + "report")).json()).toMatchObject({
      status: "completed",
      proof_issued: true,
      applied: false,
    });

    const deployed = await request(roundPath + "deploy", { candidate_hash });
    expect(deployed.status, await deployed.clone().text()).toBe(200);
    expect(pushSkills).toHaveBeenCalledTimes(1);
    expect(pushTarget).not.toHaveBeenCalled();
    expect(stack.repo.getExperiment(experiment.exp_id)?.state).toHaveProperty("rounds.1.legacy_push.response");
    for (const route of ["experiments", expPath, roundPath + "report"]) {
      const response = await request(route);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/"legacy_push"|"retired_request_ids"|"diffs"/);
    }
    expect(await (await request(roundPath + "report")).json()).toMatchObject({
      applied: true,
      result: "deployed",
    });

    // L2 has restored the file and retired its old push receipts, but L3 has not
    // received the rollback response yet. An old confirmation must not reach L2.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const rollback = rollbackSkills.getMockImplementation()!;
    rollbackSkills.mockImplementationOnce(async () => {
      await held;
      return rollback();
    });
    const rollbackResult = request(`sources/${source_id}/skills/rollback`, {
      backup_id: "bak_legacy_std_1",
      expected_current_hashes: { [binding_id]: candidate_hash },
    });
    const original = { candidate_hash, request_id: `dep-${experiment.exp_id}-r1-${candidate_hash.slice(0, 12)}` };
    await vi.waitFor(() => expect(rollbackSkills).toHaveBeenCalledTimes(1));
    try {
      const replay = await request(roundPath + "deploy", original);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ push: { already_applied: true, backup_id: "bak_legacy_std_1" } });
      expect((await request(roundPath + "deploy", { ...original, rollout_stage: "full" })).status).toBe(409);
      expect(pushSkills).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
    const rolledBack = await rollbackResult;
    expect(rolledBack.status, await rolledBack.clone().text()).toBe(200);
    expect(rollbackSkills).toHaveBeenCalledTimes(1);
    expect(rollbackTarget).not.toHaveBeenCalled();

    expect(await (await request("experiments")).json()).toMatchObject({
      experiments: [{ exp_id: experiment.exp_id, status: "rolled_back" }],
    });
    expect(await (await request(expPath)).json()).toMatchObject({
      experiment: {
        status: "rolled_back",
        rounds: [{ status: "rolled_back", deployed: { backup_id: "bak_legacy_std_1" } }],
      },
    });
    expect(await (await request(roundPath + "report")).json()).toMatchObject({
      rolled_back: true,
      applied: false,
      result: "rolled_back",
    });
    for (const stale of [original, { candidate_hash }]) {
      const refused = await request(roundPath + "deploy", stale);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "request_id_conflict" } });
    }
    expect(pushSkills).toHaveBeenCalledTimes(1);
    expect(await (await request(roundPath + "report")).json()).toMatchObject({ rolled_back: true, applied: false });
    const fresh = await request(roundPath + "deploy", { candidate_hash, request_id: "fresh-approval" });
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({ push: { backup_id: "bak_legacy_std_2" } });
    expect((await request(roundPath + "deploy", original)).status).toBe(409);
    expect(pushSkills).toHaveBeenCalledTimes(2);
    expect(await (await request(roundPath + "report")).json()).toMatchObject({ applied: true });

    // Upgraded databases can contain a deployment ID without a replayable receipt.
    const older = stack.repo.getExperiment(experiment.exp_id)!;
    const rounds = older.state.rounds as Record<string, { legacy_push?: unknown }>;
    delete rounds["1"]!.legacy_push;
    stack.repo.upsertExperiment(older);
    expect((await request(roundPath + "deploy", { candidate_hash, request_id: "fresh-approval" })).status).toBe(409);
    expect(pushSkills).toHaveBeenCalledTimes(2);
  } finally {
    await stack.close();
  }
});
