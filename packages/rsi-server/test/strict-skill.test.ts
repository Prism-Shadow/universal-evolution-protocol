import { randomUUID } from "node:crypto";
import {
  computeSkillBundleSha256, computeTargetEvidenceSha256, extractMarkdownSections, verifyPublishGrant, verifyTargetProof,
  type HarnessInfo, type SkillBundle, type TargetsPushRequest, type TargetsRollbackRequest,
} from "@prismshadow/rsi-protocol";
import { expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

it.each(["observed", "missing", "changed", "mirror", "absent", "policy-change",
  "section", "section_comparison", "section_mismatch", "section_unavailable", "section_standard", "section_range",
  "verified", "pareto", "observe", "comparison", "stale", "paused", "cancelled", "pause_policy", "diagnosis_only", "legacy_verify"])("Skill with %s execution", async (mode) => {
  const section = mode.startsWith("section");
  const comparison = mode === "comparison" || mode === "section_comparison";
  const managed = section || ["verified", "pareto", "observe", "comparison", "stale", "paused", "cancelled", "pause_policy", "diagnosis_only", "legacy_verify"].includes(mode);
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
      return { source_id, extensions: { targets: {
        version: "1", strict_writes: strict && (mode !== "policy-change" || reads < 2), kinds: ["skill"], scopes: [scope],
        proof_formats: ["target-proof/1"],
        eval_bindings: { baseline: mode !== "mirror", candidate: mode !== "mirror" },
      } } } as HarnessInfo;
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
    experimentDrivers: {
      async diagnoseDefects(ctx) {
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
              ctx.onTrial!({ trial_id: run.session_id, session_id: run.session_id,
                score: run.score, unrounded_score: run.score, tokens: { input: 8, cached_input: 2, output: 1 } });
            }
          }
        }
        for (const item of scores.case_scores) for (const run of item.runs) {
          const run_id = randomUUID();
          run.run_id = run_id;
          const levels = ["configured", "bound", "triggered", "acted"] as const;
          const entries = levels.filter(level => mode !== "missing" || level !== "acted").map(coverage => ({
            run_id, target_id, binding_id, expected_digest: actual, actual_digest: actual, coverage,
            ...(coverage === "acted" ? { call_id: "read", record_index: 0 } : {}),
          }));
          run.target_run = {
            actual_binding: { ...base, digest: actual }, target_evidence: entries,
            target_evidence_sha256: computeTargetEvidenceSha256(entries),
          };
        }
        return scores;
      },
    },
  });
  try {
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
      ],
    });
    expect(imported.status).toBe(201);
    const created = await request(managed ? "verifications" : "experiments", {
      ...(managed ? { verification_mode: comparison ? "comparison" : mode === "observe" ? "observe" : "evolve" } : {}),
      ...(section ? { target_id, operation: mode === "section_mismatch" ? "bind_artifact" : "replace_text" } : {}),
      source_id, benchmark_id, skill_name: binding_id,
      ...(mode === "pareto" ? { gate_policy: "pareto" } : {}),
      eval_environment: mode === "mirror" ? "platform_mirror" : "target_harness",
    });
    if (mode === "section_mismatch") {
      expect(created.status).toBe(409);
      return;
    }
    expect(created.status).toBe(201);
    const { experiment } = await created.json() as { experiment: { exp_id: string } };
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
      if (section) expect(await plan.clone().json()).toMatchObject({target:{target_id,version:base},before:"Review the output."});
      const { plan_id, max_trials } = await plan.json() as { plan_id: string; max_trials: number };
      expect(max_trials).toBe(comparison ? 8 : 10);
      expect((await request(roundPath + "stages/auto/run", {})).status).toBe(409);
      expect((await request(roundPath + "verify", { ...selection, plan_id, max_trials: max_trials + 1 })).status).toBe(409);
      expect(baselineDispatches).toBe(0);
      const confirm = { ...selection, plan_id, max_trials };
      const started = await request(roundPath + "verify", confirm);
      if (mode === "stale") {
        expect(started.status).toBe(409);
        expect(baselineDispatches).toBe(0);
        return;
      }
      expect(started.status, await started.clone().text()).toBe(202);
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
    await stack.close();
    expect(legacy).not.toHaveBeenCalled();
  }
});
