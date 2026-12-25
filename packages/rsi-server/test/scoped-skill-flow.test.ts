import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CODEX_HOME_LAYOUT, runEvaluation } from "@prismshadow/rsi-eval-cell";
import {
  computeSkillBundleSha256, signTargetProof, TARGETS_EXTENSION_LIMITS, verifyPublishGrant, verifyTargetProof,
  type BindingVersion, type SkillBundle, type TargetsPushRequest, type TargetsRollbackRequest,
} from "@prismshadow/rsi-protocol";
import { expect, it } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { createReferenceExperimentDrivers } from "../src/experiments/drivers/reference.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, NOW, openStack, source } from "./helpers.js";

const scope = "repo:demo";
const binding_id = "review";
const target_id = "skill:review";
const source_id = "scoped-codex";
const agent_id = "default_agent";
const restore_ref = "trst_0123456789abcdef01234567";
const digestOf = (bytes: Buffer) => computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes }]);
const content = "---\nname: review\ndescription: Review a patch\n---\nCheck the patch.\n";
const base: BindingVersion = { binding_id, generation: 7, digest: digestOf(Buffer.from(content)) };
const bundle: SkillBundle = {
  kind: "skill", name: binding_id, content_sha256: base.digest,
  files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
};

// Run the production reference evaluator and gate. Only the adapter, grader and proposal model
// are deterministic doubles. The child consumes the actual Skill mounted by the evaluation cell.
it.each(["observed", "override", "unobserved", "drift"] as const)("scoped whole Skill lifecycle: %s", async (mode) => {
  const keys = ProofKeyStore.createEphemeral(() => NOW);
  const pushes: TargetsPushRequest[] = [];
  const restores: TargetsRollbackRequest[] = [];
  const evaluations: Array<{ side: string; caseId: string; binding: BindingVersion }> = [];
  let live = base;
  let installed = bundle;
  let stack: Awaited<ReturnType<typeof openStack>>;
  const capabilities = {
    ...source().capabilities, eval: { run: true },
    skills: { ...source().capabilities.skills, pull: true, push: true, rollback: true, writable: true },
  };
  const adapter: Partial<AdapterClient> = {
    async getInfo() {
      return {
        protocol_version: "v1", source_id, harness_type: "codex", connection_modes: ["pull"],
        access_level: "white_box", capabilities, default_visibility: source().defaultVisibility,
        extensions: {
          binding: { project_id: "p1", agent_id },
          targets: {
            version: "1", kinds: ["skill"], scopes: ["default", scope], default_scope: "default",
            limits: TARGETS_EXTENSION_LIMITS, scoped_subjects: true, strict_writes: mode === "override",
            proof_formats: ["target-proof/1"],
            eval_bindings: { baseline: true, candidate: true },
          },
        },
      };
    },
    async pullTarget(src, req) {
      expect(src.sourceId).toBe(source_id);
      expect(req).toMatchObject({ scope, target_id, agent_id });
      return {
        pulled_at: NOW.toISOString(), binding_version: live, target_value: installed,
        asset: { kind: "skill", format: "skill-bundle/1", body: installed, digest: live.digest },
        target: {
          kind: "skill", scope, target_id, binding_id, contract_version: "1", current_version: live,
          locator: "skills/review", operations: [{ type: "bind_artifact", schema: { type: "object" } }],
          capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        },
      };
    },
    async runEval(src, request) {
      expect(src.sourceId).toBe(source_id);
      const subject = request.subject!;
      expect(subject.scope).toBe(scope);
      expect(request.candidate_skills).toEqual([]);
      expect(subject.type === "baseline" ? subject : subject.candidate).toMatchObject({ target_id, base });
      const id = randomUUID();
      let selectedDigest = "";
      const result = await runEvaluation({
        stateDir: stack.dir,
        request: { ...request, timeout_s: 10 },
        subjectContext: { baseAsset: { kind: "skill", format: "skill-bundle/1", digest: live.digest, body: installed } },
        backend: {
          kind: "bubblewrap",
          command({ home }) {
            const file = path.join(CODEX_HOME_LAYOUT.skillDir(home, binding_id), "SKILL.md");
            selectedDigest = digestOf(readFileSync(file));
            return {
              command: process.execPath,
              args: ["-e", `
                const text = require("node:fs").readFileSync(process.argv[1], "utf8");
                if (!text.includes("Check the patch.")) process.exit(1);
                console.log(JSON.stringify({ type: "thread.started", thread_id: process.argv[2] }));
                console.log(JSON.stringify({ type: "item.completed", item: {
                  type: "agent_message", text: text.includes("Refinement") ? "reviewed" : "partial"
                }}));`, file, id],
            };
          },
          observeTarget({ runId, sessionId }) {
            if (mode === "unobserved" || sessionId !== id) return undefined;
            return {
              kind: "skill", selected: true, callId: id, runId, targetId: target_id, recordIndex: 0,
              binding: { ...live, digest: selectedDigest },
            };
          },
        },
      });
      expect(result.status).toBe("completed");
      expect(result.actual_binding).toEqual({ ...base, digest: selectedDigest });
      evaluations.push({ side: subject.type, caseId: request.case_id, binding: result.actual_binding! });
      return result;
    },
    async pushTarget(_src, req) {
      pushes.push(req);
      const previous_version = live;
      installed = req.candidate.change.value as SkillBundle;
      live = { binding_id, digest: installed.content_sha256, generation: live.generation + 1 };
      return { request_id: req.request_id, binding_id, previous_version, applied_version: live, restore_ref, usage_evidence: [] };
    },
    async rollbackTarget(_src, req) {
      restores.push(req);
      const previous_version = live;
      installed = bundle;
      live = { ...base, generation: live.generation + 1 };
      return { request_id: req.request_id, binding_id, previous_version, applied_version: live, restore_ref, usage_evidence: [] };
    },
  };

  const adapterClient = adapter as AdapterClient;
  stack = await openStack(() => NOW, {
    proofKeys: keys, adapterClient,
    experimentDrivers: {
      async evaluateSide(ctx) {
        const drivers = createReferenceExperimentDrivers({
          adapterClient, benchmarks: new BenchmarkStore(stack.dir),
          model: {
            async completeJson<T>({ user }: { user: string }) {
              const output = JSON.parse(user).final_output;
              return { score: output === "reviewed" ? 95 : 60, reason: output } as T;
            },
          },
        });
        return drivers.evaluateSide!(ctx);
      },
    },
  });
  try {
    const registered = await admin(stack.app, "/admin/v1/sources", {
      method: "POST", body: JSON.stringify({
        source_id, agent_id, project_id: "p1", harness_type: "codex", capabilities,
        connection_modes: ["push", "pull"], endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    expect(registered.ok).toBe(true);
    const token = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST", body: JSON.stringify({
        project_id: "p1", name: "scoped",
        ...(mode === "override" ? {
          scopes: ["experiment:read", "experiment:run", "skills:deploy_approved", "skills:rollback", "skills:override"],
        } : {}),
      }),
    });
    const { secret } = await token.json() as { secret: string };
    const call = (route: string, body?: unknown) => stack.app.request("/console/v1" + route, {
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const benchmark_id = "bench-scoped";
    expect((await call("/benchmarks/import", {
      format: "official", benchmark_id,
      files: [
        { rel_path: "benchmark_config.toml", content: 'id = "bench-scoped"\ntitle = "Review"\nstatus = "published"\nruns = 2\n' },
        { rel_path: "CASE-001-a/statement/README.md", content: "Review A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "Review B\n" },
      ],
    })).status).toBe(201);
    const created = await call("/experiments", { source_id, benchmark_id, scope, target_id, gate_policy: "score_strict" });
    expect(created.status).toBe(201);
    const { experiment } = await created.json() as { experiment: { exp_id: string } };
    expect(experiment).toMatchObject({ scope, target_id, binding_id, operation: "bind_artifact" });
    const route = "/experiments/" + experiment.exp_id;
    if (mode === "drift") live = { ...base, generation: 9 };
    const run = await call(route + "/rounds/1/stages/auto/run", {});
    expect(run.status).toBe(202);
    const { run_id } = await run.json() as { run_id: string };
    const events = await call("/runs/" + run_id + "/events");
    expect(events.status).toBe(200);
    const history = await events.text();
    const overview = await call(route);
    const { experiment: { rounds: [round] } } = await overview.json() as {
      experiment: { rounds: [{ candidate_hash: string; target_proof_ref?: unknown }] };
    };
    expect(pushes).toHaveLength(0);
    if (mode === "drift") {
      expect(round).toMatchObject({ status: "failed" });
      expect(history).toContain("binding_conflict");
      expect(evaluations).toHaveLength(0);
      return;
    }
    const candidate_hash = round.candidate_hash;
    expect(candidate_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate_hash).not.toBe(base.digest);
    expect(round).toMatchObject({
      base_binding: base, candidate_binding: { base, target_id, binding_id, candidate_digest: candidate_hash },
      diagnostic_baseline_score: 60, diagnostic_candidate_score: 95,
      holdout_baseline_score: 60, holdout_candidate_score: 95,
    });
    expect(evaluations).toHaveLength(8);
    for (const side of ["baseline", "candidate"]) {
      const runs = evaluations.filter((entry) => entry.side === side);
      expect(runs).toHaveLength(4);
      expect(new Set(runs.map((entry) => entry.caseId)).size).toBe(2);
      for (const entry of runs) {
        expect(entry.binding).toEqual({ ...base, digest: side === "baseline" ? base.digest : candidate_hash });
      }
    }

    const deploy = () => call(route + "/rounds/1/deploy", {
      candidate_hash, ...(mode === "override" ? { override: { reason: "Reviewed scoped release" } } : {}),
    });
    if (mode === "unobserved") {
      expect(round).toMatchObject({ gate_status: "inconclusive", gate_reasons: ["target_execution_unconfirmed"] });
      expect(round.target_proof_ref).toBeFalsy();
      expect((await deploy()).status).toBe(422);
      expect(pushes).toHaveLength(0);
      return;
    }
    expect(round).toMatchObject({ gate_status: "approved" });
    expect(round).not.toHaveProperty("verification_proof");
    expect(history).not.toContain('"verification_proof"');
    const exported = await call(route + "/rounds/1/proof-bundle", {});
    expect(exported.status).toBe(200);
    const proofBundle = await exported.json();
    expect(proofBundle).not.toHaveProperty("verification_proof");
    expect(proofBundle).toMatchObject({
      scope, target_proof_ref: { proof: { scope, target_id, candidate_digest: candidate_hash } },
    });
    expect((await deploy()).status).toBe(200);
    expect(pushes).toHaveLength(1);
    const pushed = pushes[0]!;
    expect(pushed).toMatchObject({ scope, agent_id, candidate: { target_id, base, candidate_digest: candidate_hash } });
    const identity = { source_id, agent_id, scope, binding_id, require_signature: true, now: NOW };
    expect(verifyTargetProof(pushed.verification, {
      ...identity, target_id, base, candidate_digest: candidate_hash, trusted_keys: keys.publicKeyMap(),
    }).ok).toBe(true);
    if (mode === "override") {
      const after = await call(route + "/rounds/1/proof-bundle", {});
      expect(after.status).toBe(200);
      const issued = await after.json();
      expect(issued).not.toHaveProperty("verification_proof");
      expect(issued).toMatchObject({ scope, target_proof_ref: pushed.verification });
    }
    const publisher = { ...identity, trusted_keys: keys.publisherPublicKeyMap() };
    expect(verifyPublishGrant(pushed.grant_ref!, {
      ...publisher, action: "push", expected_current: base, target_digest: candidate_hash,
    }).ok).toBe(true);
    const applied = { binding_id, generation: 8, digest: candidate_hash };
    expect(live).toEqual(applied);
    const rolled = await call("/sources/" + source_id + "/targets/rollback", {
      scope, binding_id, restore_ref, expected_current: applied, reason: "Restore review",
    });
    expect(rolled.status).toBe(200);
    expect(restores).toHaveLength(1);
    expect(restores[0]).toMatchObject({ scope, agent_id, binding_id, expected_current: applied, restore_ref });
    expect(verifyPublishGrant(restores[0]!.grant_ref!, {
      ...publisher, action: "rollback", expected_current: applied, target_digest: base.digest,
    }).ok).toBe(true);
    expect(live).toEqual({ ...base, generation: 9 });
    expect(installed).toEqual(bundle);
    expect(await (await call(route + "/rounds/1/report")).json()).toMatchObject({
      applied: false, rolled_back: true, result: "rolled_back",
    });
    expect(await (await call(route)).json()).toMatchObject({ experiment: { status: "rolled_back" } });

    // Historical rounds can contain a legacy proof without a matching scoped proof.
    if (mode === "observed") {
      const row = stack.repo.getExperiment(experiment.exp_id)!;
      const rounds = row.state.rounds as Record<string, Record<string, unknown>>;
      const ref = pushed.verification;
      const key = keys.activeKey();
      expect(rounds["1"]!.verification_proof).toBeDefined();
      for (const change of [
        undefined, { scope: "default" }, { source_id: "another" }, { agent_id: "different-agent" },
        { base: { ...base, generation: base.generation + 1 } }, { candidate_digest: base.digest },
        { target_id: "skill:other" }, { binding_id: "other" }, { expires_at: NOW.toISOString() },
      ]) {
        rounds["1"]!.target_proof_ref = change && signTargetProof({ ...ref.proof, ...change }, {
          key_id: key.keyId, privateKey: key.privateKeyPem,
        });
        stack.repo.upsertExperiment(row);
        const denied = await call(route + "/rounds/1/proof-bundle", {});
        expect(denied.status, JSON.stringify(change)).toBe(409);
        expect(await denied.text()).toContain("proof_not_available");
      }
      rounds["1"]!.target_proof_ref = { ...ref, signature: { ...ref.signature, key_id: "untrusted" } };
      stack.repo.upsertExperiment(row);
      expect((await call(route + "/rounds/1/proof-bundle", {})).status).toBe(409);
    }
  } finally {
    await stack.close();
  }
}, 20_000);
