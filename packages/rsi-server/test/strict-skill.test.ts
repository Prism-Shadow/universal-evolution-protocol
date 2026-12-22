import { randomUUID } from "node:crypto";
import {
  computeSkillBundleSha256, computeTargetEvidenceSha256, verifyPublishGrant, verifyTargetProof,
  type HarnessInfo, type TargetsPushRequest, type TargetsRollbackRequest,
} from "@prismshadow/rsi-protocol";
import { expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

it.each(["observed", "missing", "changed", "mirror", "absent", "policy-change"])("strict whole Skill with %s execution", async (mode) => {
  const keys = ProofKeyStore.createEphemeral(() => NOW);
  const source_id = "src-strict";
  const agent_id = "default_agent";
  const scope = "default";
  const binding_id = "review";
  const target_id = "skill:review";
  const content = "---\nname: review\ndescription: Review\n---\n\nReview the output.\n";
  const digest = mode === "absent" ? "absent" : computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
  const bundle = mode === "absent" ? null : {
    kind: "skill", name: binding_id, content_sha256: digest,
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
  const base = { binding_id, digest, generation: 7 };
  const legacy = vi.fn();
  const push = vi.fn(async (_source, req: TargetsPushRequest) => {
    const candidate_digest = req.candidate.candidate_digest;
    expect(req.candidate.change.operation).toBe("bind_artifact");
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
  const client: Partial<AdapterClient> = {
    pullSkills: legacy, pushSkills: legacy, rollbackSkills: legacy, pushTarget: push, rollbackTarget: rollback,
    async getInfo() {
      return { source_id, extensions: { targets: {
        version: "1", strict_writes: mode !== "policy-change" || reads < 2, kinds: ["skill"], scopes: [scope],
        proof_formats: ["target-proof/1"],
        eval_bindings: { baseline: mode !== "mirror", candidate: mode !== "mirror" },
      } } } as HarnessInfo;
    },
    async pullTarget() {
      reads++;
      const current_version = mode === "changed" && reads > 1 ? { ...base, generation: 8 } : base;
      return {
        pulled_at: NOW.toISOString(), binding_version: current_version, target_value: bundle,
        asset: { kind: "skill", format: "skill-bundle/1", digest, body: bundle },
        target: {
          target_id, binding_id, kind: "skill", locator: "skills/review", contract_version: "1", scope,
          current_version, operations: [{ type: "bind_artifact", schema: { type: "object" } }],
          capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        },
      };
    },
  };
  const stack = await openStack(() => NOW, {
    proofKeys: keys, adapterClient: client as AdapterClient,
    experimentDrivers: {
      async evaluateSide(ctx) {
        expect(ctx.baseBinding).toEqual(base);
        const scores = await fakeExperimentDrivers().evaluateSide(ctx);
        const actual = ctx.candidateBinding?.candidate_digest ?? digest;
        scores.agent_state_version = actual;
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
    const created = await request("experiments", {
      source_id, benchmark_id, skill_name: binding_id,
      eval_environment: mode === "mirror" ? "platform_mirror" : "target_harness",
    });
    const { experiment } = await created.json() as { experiment: { exp_id: string } };
    const path = "experiments/" + experiment.exp_id;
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
    const deployed = await request(path + "/rounds/1/deploy", { candidate_hash: round.candidate_hash });
    if (mode === "missing") {
      expect(deployed.ok).toBe(false);
      expect(push).not.toHaveBeenCalled();
      return;
    }
    const result = await deployed.json() as { write_receipt: { restore_ref: string; applied_version: unknown } };
    expect(result).toMatchObject({ write_receipt: { applied_version: { digest: round.candidate_hash, generation: 8 } } });
    expect(push).toHaveBeenCalledTimes(1);
    const reverted = await request("sources/" + source_id + "/targets/rollback", {
      binding_id, restore_ref: result.write_receipt.restore_ref,
      expected_current: result.write_receipt.applied_version, reason: "restore baseline",
    });
    expect(reverted.status, await reverted.text()).toBe(200);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(stack.repo.getTarget(source_id, scope, target_id)).toMatchObject({
      liveAssetDigest: digest, liveGeneration: 9,
    });
  } finally {
    await stack.close();
    expect(legacy).not.toHaveBeenCalled();
  }
});
