/**
 * targets/1 server-side verification:
 * - inferTargetIdentity derives target_kind, target_id, binding_id, scope, and operation from
 *   either legacy skill_name or canonical target_id (skill, prompt, loop).
 * - ProofKeyStore persists and rotates both verifier and publisher Ed25519 keys; GET /admin/v1/proof-keys
 *   and POST /admin/v1/proof-keys/rotate ({ role: "publisher" }) expose publisher_keys.
 * - Full 4-stage experiment lifecycle (diagnose_eval -> diagnose -> propose -> holdout_eval -> deploy)
 *   for prompt replace_text ("prompt:system#rules") and loop set_parameter ("loop:max_steps")
 *   synthesizes CandidateBinding, issues ProofRef (target-proof/1) and PublishGrant, calls L2
 *   /v1/target-deployments, and records WriteReceipt.
 * - Console routes POST /console/v1/sources/:sourceId/targets/{list,pull,rollback} forward to L2,
 *   automatically discover previous_version.digest from the experiment's WriteReceipt on rollback,
 *   and mint a publisher-signed PublishGrant (action: "rollback").
 */
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { CODEX_HOME_LAYOUT, runEvaluation } from "@prismshadow/rsi-eval-cell";
import {
  RsiError,
  computeLoopAssetSha256,
  computeSkillBundleSha256,
  computePromptAssetSha256,
  extractMarkdownSections,
  verifyPublishGrant,
  verifyTargetProof,
  type ProofRef,
  type PublishGrant,
  type TargetsListResponse,
  type TargetsPullResponse,
  type TargetsPushRequest,
  type TargetsRollbackRequest,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProofKeyStore } from "../src/proof/key-store.js";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { pullScopedSkill } from "../src/experiments/scoped-skill.js";
import type { RsiSourceRow } from "../src/store/types.js";
import { inferTargetIdentity } from "../src/experiments/engine.js";
import { admin, NOW, openStack, fakeExperimentDrivers } from "./helpers.js";

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

describe("targets/1 experiments, dual Ed25519 proofs, and console target routes", () => {
  const stacks: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.close();
  });

  it("infers target identity across legacy skill_name and canonical skill/prompt/loop target_ids", () => {
    expect(inferTargetIdentity({ skill_name: "demo_skill" })).toEqual({
      skillName: "demo_skill",
      targetKind: "skill",
      targetId: "skill:demo_skill",
      bindingId: "demo_skill",
      scope: "default",
      operation: "bind_artifact",
    });
    expect(inferTargetIdentity({ target_id: "skill:demo_skill#rules" })).toEqual({
      skillName: "demo_skill",
      targetKind: "skill",
      targetId: "skill:demo_skill#rules",
      bindingId: "demo_skill",
      scope: "default",
      operation: "replace_text",
    });
    expect(inferTargetIdentity({ target_id: "prompt:system#rules" })).toEqual({
      skillName: "prompt_system_rules",
      targetKind: "prompt",
      targetId: "prompt:system#rules",
      bindingId: "system",
      scope: "default",
      operation: "replace_text",
    });
    expect(inferTargetIdentity({ target_id: "loop:max_steps" })).toEqual({
      skillName: "loop_max_steps",
      targetKind: "loop",
      targetId: "loop:max_steps",
      bindingId: "loop_config",
      scope: "default",
      operation: "set_parameter",
    });
  });

  it("rotates publisher Ed25519 keys via /admin/v1/proof-keys/rotate and exposes them on /console/v1/session", async () => {
    const stack = await openStack();
    stacks.push(stack);

    const rotRes = await admin(stack.app, "/admin/v1/proof-keys/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "publisher", key_id: "pub-20261208-abcd1234" }),
    });
    expect(rotRes.status).toBe(201);
    const rotBody = (await rotRes.json()) as {
      key: { key_id: string; role: string; active: boolean };
      publisher_keys: Array<{ key_id: string; active: boolean }>;
    };
    expect(rotBody.key.key_id).toBe("pub-20261208-abcd1234");
    expect(rotBody.key.role).toBe("publisher");
    expect(rotBody.publisher_keys.some((k) => k.key_id === "pub-20261208-abcd1234" && k.active)).toBe(
      true,
    );

    const conRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", name: "con" }),
    });
    const con = ((await conRes.json()) as { secret: string }).secret;

    const sessRes = await stack.app.request("/console/v1/session", {
      headers: bearer(con),
    });
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      proof_keys: Array<{ key_id: string }>;
      publisher_keys: Array<{ key_id: string; role: string }>;
    };
    expect(sessBody.proof_keys.length).toBeGreaterThanOrEqual(1);
    expect(sessBody.publisher_keys.some((k) => k.key_id === "pub-20261208-abcd1234")).toBe(true);
  });

  it("pins scoped Skill discovery, agent, physical binding and generation across stages", async () => {
    const source = {
      sourceId: "src", agentId: "agent", projectId: "project", harnessType: "codex",
      connectionModes: ["pull"], endpointUrl: "http://127.0.0.1:7374",
    } as RsiSourceRow;
    const identity = inferTargetIdentity({ scope: "repo:demo", target_id: "skill:verify" });
    const content = "---\nname: verify\n---\nRun tests.\n";
    const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
    const base = { binding_id: "verify", digest, generation: 1 };
    const info = {
      source_id: "src", harness_type: "codex", protocol_version: "v1",
      extensions: {
        binding: { project_id: "project", agent_id: "agent" },
        targets: {
          version: "1", scoped_subjects: true, scopes: ["default", "repo:demo"], kinds: ["skill"],
          eval_bindings: { baseline: true, candidate: true },
        },
      },
    };
    const client = {
      async getInfo() { return info; },
      async pullTarget(_source: RsiSourceRow, request: unknown) {
        expect(request).toEqual({ agent_id: "agent", scope: "repo:demo", target_id: "skill:verify" });
        return {
          target: {
            ...request as object, binding_id: "verify", kind: "skill", current_version: base,
            capabilities: { observe: true, experiment: true, publish: false },
            operations: [{ type: "bind_artifact" }],
          },
          binding_version: base,
          asset: {
            format: "skill-bundle/1", kind: "skill", digest,
            body: { name: "verify", kind: "skill", content_sha256: digest,
              files: [{ rel_path: "SKILL.md", encoding: "utf8", content }] },
          },
        };
      },
    } as unknown as AdapterClient;
    const frozen = { ...base };
    await expect(pullScopedSkill(client, source, identity, frozen)).resolves.toMatchObject({
      binding_version: frozen,
    });
    await expect(pullScopedSkill(client, source, identity, frozen, "publish")).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    base.generation++;
    await expect(pullScopedSkill(client, source, identity, frozen)).rejects.toMatchObject({
      code: "binding_conflict",
    });
    info.extensions.binding.agent_id = "other";
    await expect(pullScopedSkill(client, source, identity)).rejects.toMatchObject({
      code: "source_unavailable",
    });
  });

  it("deploys and rolls back observed prompt actions but refuses an unobserved loop", async () => {
    const initialPrompt =
      "# System Prompt\n\n## Rules\nFollow instructions for {{task_name}}.\n";
    const initialPromptDigest = computePromptAssetSha256(initialPrompt);
    const initialLoop = { max_steps: 12, retry_budget: 2, tool_timeout_ms: 30_000 };
    const initialLoopDigest = computeLoopAssetSha256(initialLoop);

    let lostPush: TargetsPushRequest | undefined;
    const refreshed: TargetsPushRequest[] = [];
    let reportUsageLocation = false;
    let lostRollback: TargetsRollbackRequest | undefined;
    const pushedTargets: TargetsPushRequest[] = [];
    const rolledBackTargets: TargetsRollbackRequest[] = [];

    const mockAdapterClient: Partial<AdapterClient> = {
      async listTargets(): Promise<TargetsListResponse> {
        return {
          targets: [
            {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              locator: "prompts/system.md#rules",
              contract_version: "1",
              scope: "default",
              current_version: {
                binding_id: "system",
                digest: initialPromptDigest,
                generation: 1,
              },
              operations: [{ type: "replace_text", schema: { type: "string" } }],
              capabilities: { observe: true, experiment: true, publish: true, rollback: true },
            },
            {
              target_id: "loop:max_steps",
              kind: "loop",
              binding_id: "loop_config",
              locator: "loop.json#max_steps",
              contract_version: "1",
              scope: "default",
              current_version: {
                binding_id: "loop_config",
                digest: initialLoopDigest,
                generation: 2,
              },
              operations: [
                { type: "set_parameter", schema: { type: "integer", minimum: 1, maximum: 64 } },
              ],
              capabilities: { observe: true, experiment: true, publish: true, rollback: true },
            },
          ],
          has_more: false,
        };
      },

      async pullTarget(_source, req): Promise<TargetsPullResponse> {
        if (req.target_id === "context_memory:AGENTS.md") {
          const version = { binding_id: req.target_id, digest: "a".repeat(64), generation: 1 };
          return {
            pulled_at: NOW.toISOString(),
            target: {
              target_id: req.target_id, kind: "context_memory", binding_id: req.target_id,
              locator: "AGENTS.md", contract_version: "1", scope: req.scope ?? "default",
              current_version: version, operations: [],
              capabilities: { observe: true, experiment: false, publish: false, rollback: false },
            },
            binding_version: version, target_value: req.scope,
            asset: { kind: "context_memory", format: "agents-md/1", digest: version.digest, body: req.scope },
          };
        }
        if (req.target_id.startsWith("prompt:")) {
          return {
            pulled_at: NOW.toISOString(),
            target: {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              locator: "prompts/system.md#rules",
              contract_version: "1",
              scope: "default",
              current_version: {
                binding_id: "system",
                digest: initialPromptDigest,
                generation: 1,
              },
              operations: [{ type: "replace_text", schema: { type: "string" } }],
              capabilities: { observe: true, experiment: true, publish: true, rollback: true },
            },
            binding_version: { binding_id: "system", digest: initialPromptDigest, generation: 1 },
            target_value: "## Rules\nFollow instructions for {{task_name}}.\n",
            asset: {
              kind: "prompt",
              format: "prompt-template/1",
              digest: initialPromptDigest,
              body: initialPrompt,
              sections: extractMarkdownSections(initialPrompt, "system.md"),
            },
          };
        }
        return {
          pulled_at: NOW.toISOString(),
          target: {
            target_id: "loop:max_steps",
            kind: "loop",
            binding_id: "loop_config",
            locator: "loop.json#max_steps",
            contract_version: "1",
            scope: "default",
            current_version: {
              binding_id: "loop_config",
              digest: initialLoopDigest,
              generation: 2,
            },
            operations: [
              { type: "set_parameter", schema: { type: "integer", minimum: 1, maximum: 64 } },
            ],
            capabilities: { observe: true, experiment: true, publish: true, rollback: true },
          },
          binding_version: { binding_id: "loop_config", digest: initialLoopDigest, generation: 2 },
          target_value: 12,
          asset: {
            kind: "loop",
            format: "loop-config/1",
            digest: initialLoopDigest,
            body: initialLoop,
          },
        };
      },

      async pushTarget(_source, req): Promise<WriteReceipt> {
        if (req.request_id === "override-retry") {
          throw new RsiError("binding_conflict", "Stale target", { phase: "push" });
        }
        if (!lostPush) {
          lostPush = structuredClone(req);
          throw new RsiError("source_unavailable", "Lost push response", { phase: "push" });
        }
        const replay = pushedTargets.some(write => write.request_id === req.request_id);
        (replay ? refreshed : pushedTargets).push(req);
        return {
          request_id: req.request_id,
          binding_id: req.candidate.binding_id,
          previous_version: req.candidate.base,
          applied_version: {
            binding_id: req.candidate.binding_id,
            digest: req.candidate.candidate_digest,
            generation: req.candidate.base.generation + 1,
          },
          restore_ref: "trst_0123456789abcdef01234567",
          usage_evidence: replay ? [{
            run_id: "production", target_id: req.candidate.target_id,
            binding_id: req.candidate.binding_id, actual_digest: req.candidate.candidate_digest,
            coverage: "acted",
            ...(reportUsageLocation ? { call_id: "request-1", record_index: 0 } : {}),
          }] : [],
        };
      },

      async rollbackTarget(_source, req): Promise<WriteReceipt> {
        if (!lostRollback) {
          lostRollback = structuredClone(req);
          throw new RsiError("source_unavailable", "Lost rollback response", { phase: "rollback" });
        }
        rolledBackTargets.push(req);
        return {
          request_id: req.request_id,
          binding_id: req.binding_id,
          previous_version: req.expected_current,
          applied_version: {
            binding_id: req.binding_id,
            digest: initialPromptDigest,
            generation: req.expected_current.generation + 1,
          },
          restore_ref: req.restore_ref,
          usage_evidence: [],
        };
      },
    };

    const proofKeys = ProofKeyStore.createEphemeral(() => NOW);
    const stack = await openStack(() => NOW, {
      proofKeys,
      adapterClient: mockAdapterClient as AdapterClient,
      experimentDrivers: {
        async evaluateSide(ctx) {
          const scores = await fakeExperimentDrivers().evaluateSide(ctx);
          if (ctx.experiment.targetKind !== "prompt") return scores;
          const base = ctx.baseBinding!;
          const targetId = ctx.experiment.targetId!;
          for (const item of scores.case_scores) {
            for (const run of item.runs) {
              // Exercise the actual isolated layout and dispatch the rendered template to
              // a deterministic local test process. Do not inject evidence into the result.
              const prompt = ctx.cases.find((c) => c.case_id === item.case_id)!.statement;
              const runId = randomUUID();
              const requestId = randomUUID();
              let template = "";
              let rendered = "";
              let requestFragment = "";
              const result = await runEvaluation({
                stateDir: stack.dir,
                request: {
                  run_id: runId, case_id: item.case_id, prompt, candidate_skills: [], timeout_s: 10,
                  subject: ctx.candidateBinding
                    ? { type: "candidate", candidate: ctx.candidateBinding }
                    : { type: "baseline", target_id: targetId, base },
                },
                subjectContext: { baseAsset: ctx.baseAsset! },
                backend: {
                  kind: "bubblewrap",
                  command({ home }) {
                    template = readFileSync(CODEX_HOME_LAYOUT.promptFile(home, base.binding_id), "utf8");
                    rendered = template.replace("{{task_name}}", prompt);
                    requestFragment = rendered;
                    return {
                      command: process.execPath,
                      args: [
                        "-e",
                        `const [id, body, statement] = process.argv.slice(1);
                         if (!body.includes(statement) || body.includes("{{task_name}}")) process.exit(1);
                         console.log(JSON.stringify({type:"thread.started",thread_id:id}));
                         console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:body}}));`,
                        requestId, requestFragment, prompt,
                      ],
                    };
                  },
                  observeTarget({ sessionId }) {
                    if (sessionId !== requestId || rendered === template) return undefined;
                    return {
                      kind: "prompt", runId, targetId, recordIndex: 0, modelRequestId: sessionId,
                      binding: { ...base, digest: computePromptAssetSha256(template) },
                      renderedSha256: createHash("sha256").update(rendered).digest("hex"),
                      requestFragmentSha256: createHash("sha256").update(requestFragment).digest("hex"),
                    };
                  },
                },
              });
              expect(result.status).toBe("completed");
              expect(result.final_output).toBe(rendered);
              expect(result.target_evidence).toEqual(expect.arrayContaining([
                expect.objectContaining({ coverage: "acted", call_id: requestId, record_index: 0 }),
              ]));
              scores.agent_state_version = result.actual_binding!.digest;
              run.run_id = result.run_id;
              run.target_run = {
                actual_binding: result.actual_binding, target_evidence: result.target_evidence,
                target_evidence_sha256: result.target_evidence_sha256,
              };
            }
          }
          return scores;
        },
      },
    });
    stacks.push(stack);

    await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id: "src-targets",
        project_id: "p1",
        harness_type: "codex",
        connection_modes: ["push", "pull"],
        endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const conRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", name: "targets-con" }),
    });
    const con = ((await conRes.json()) as { secret: string }).secret;

    const benchRes = await stack.app.request("/console/v1/benchmarks/import", {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        format: "official",
        benchmark_id: "bench-targets",
        files: [
          {
            rel_path: "benchmark_config.toml",
            content: 'id = "bench-targets"\ntitle = "Targets"\nstatus = "published"\nruns = 2\n',
          },
          { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
          { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
        ],
      }),
    });
    expect(benchRes.status).toBe(201);

    // 1. List targets via console route -> automatically populates L3 v0 baseline replicas
    const listRes = await stack.app.request("/console/v1/sources/src-targets/targets/list", {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({}),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as TargetsListResponse & {
      targets: Array<Record<string, unknown>>;
    };
    expect(listBody.targets.map((t) => t.target_id)).toEqual([
      "prompt:system#rules",
      "loop:max_steps",
    ]);
    expect(listBody.targets[0]).toMatchObject({
      target_id: "prompt:system#rules",
      baseline_version: "v0",
      live_version: "v0",
      latest_rsi_version: "v0",
      live_sync_state: "in_sync",
      version_count: 1,
    });

    // Stored L3 replica list (GET /sources/:sourceId/targets) works directly from L3 DB
    const storedListRes = await stack.app.request("/console/v1/sources/src-targets/targets", {
      headers: bearer(con),
    });
    expect(storedListRes.status).toBe(200);
    const storedListBody = (await storedListRes.json()) as {
      targets: Array<Record<string, unknown>>;
    };
    expect(storedListBody.targets).toHaveLength(2);
    expect(
      storedListBody.targets.find((t) => t.target_id === "prompt:system#rules"),
    ).toMatchObject({
      target_id: "prompt:system#rules",
      baseline_version: "v0",
      live_version: "v0",
      latest_rsi_version: "v0",
      live_sync_state: "in_sync",
    });

    const target_id = "context_memory:AGENTS.md";
    for (const scope of ["global", "repo:demo"]) {
      const pulled = await stack.app.request("/console/v1/sources/src-targets/targets/pull", {
        method: "POST", headers: bearer(con, true), body: JSON.stringify({ scope, target_id }),
      });
      expect(pulled.status).toBe(200);
      expect(await pulled.json()).toMatchObject({ target: { scope, target_id }, target_value: scope });
      const denied = await stack.app.request("/console/v1/experiments", {
        method: "POST", headers: bearer(con, true),
        body: JSON.stringify({ source_id: "src-targets", benchmark_id: "bench-targets", scope, target_id }),
      });
      expect(denied.status).toBe(409);
    }
    const stored = await stack.app.request("/console/v1/sources/src-targets/targets?scope=global", {
      headers: bearer(con),
    });
    expect(await stored.json()).toMatchObject({ targets: [{ scope: "global", target_id }] });
    const mismatched = await stack.app.request("/console/v1/sources/src-targets/targets/pull", {
      method: "POST", headers: bearer(con, true),
      body: JSON.stringify({ scope: "repo:demo", target_id: "prompt:system#rules" }),
    });
    expect(mismatched.status).toBe(409);

    // 2. Create & run prompt replace_text experiment
    const expCreateRes = await stack.app.request("/console/v1/experiments", {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        source_id: "src-targets",
        benchmark_id: "bench-targets",
        target_id: "prompt:system#rules",
      }),
    });
    expect(expCreateRes.status).toBe(201);
    const createdExp = ((await expCreateRes.json()) as { experiment: Record<string, unknown> })
      .experiment;
    expect(createdExp.target_kind).toBe("prompt");
    expect(createdExp.target_id).toBe("prompt:system#rules");
    expect(createdExp.binding_id).toBe("system");
    expect(createdExp.operation).toBe("replace_text");
    const expId = String(createdExp.exp_id);

    const runRes = await stack.app.request(
      `/console/v1/experiments/${expId}/rounds/1/stages/auto/run`,
      {
        method: "POST",
        headers: bearer(con),
      },
    );
    expect(runRes.status).toBe(202);
    const { run_id: runId } = (await runRes.json()) as { run_id: string };
    const sseRes = await stack.app.request(`/console/v1/runs/${runId}/events`, {
      headers: bearer(con),
    });
    expect(sseRes.status).toBe(200);
    await sseRes.text();

    const overviewRes = await stack.app.request(`/console/v1/experiments/${expId}`, {
      headers: bearer(con),
    });
    expect(overviewRes.status).toBe(200);
    const overview = ((await overviewRes.json()) as { experiment: Record<string, unknown> })
      .experiment;
    const round1 = (overview.rounds as Array<Record<string, unknown>>)[0]!;
    expect(round1.gate_status).toBe("approved");
    expect(round1.base_version_tag).toBe("v0");
    expect(round1.candidate_version_tag).toBe("v1");
    expect(round1.target_proof_ref).toBeTruthy();
    expect(overview.target_replica).toMatchObject({
      target_id: "prompt:system#rules",
      baseline_version: "v0",
      live_version: "v0",
      latest_rsi_version: "v1",
      latest_verified_version: "v1",
      live_sync_state: "rsi_ahead",
      version_count: 2,
    });
    const candidateHash = String(round1.candidate_hash);

    // Inspect L3 stored versions before deploy: v0 is live, v1 is verified offline in RSI
    const versBeforeDeployRes = await stack.app.request(
      `/console/v1/sources/src-targets/targets/${encodeURIComponent("prompt:system#rules")}/versions`,
      { headers: bearer(con) },
    );
    expect(versBeforeDeployRes.status).toBe(200);
    const versBeforeDeploy = (await versBeforeDeployRes.json()) as {
      target: Record<string, unknown>;
      versions: Array<Record<string, unknown>>;
    };
    expect(versBeforeDeploy.target).toMatchObject({
      baseline_version: "v0",
      live_version: "v0",
      latest_rsi_version: "v1",
      live_sync_state: "rsi_ahead",
    });
    expect(versBeforeDeploy.versions.map((v) => ({
      tag: v.version_tag,
      origin: v.origin,
      status: v.status,
      is_live: v.is_live,
      is_latest_rsi: v.is_latest_rsi,
    }))).toEqual([
      {
        tag: "v0",
        origin: "harness_baseline",
        status: "deployed",
        is_live: true,
        is_latest_rsi: false,
      },
      {
        tag: "v1",
        origin: "rsi_experiment",
        status: "verified",
        is_live: false,
        is_latest_rsi: true,
      },
    ]);

    // Diff v1 against v0 directly from L3 DB
    const v1DetailRes = await stack.app.request(
      `/console/v1/sources/src-targets/targets/${encodeURIComponent("prompt:system#rules")}/versions/v1?compare_to=v0`,
      { headers: bearer(con) },
    );
    expect(v1DetailRes.status).toBe(200);
    const v1Detail = (await v1DetailRes.json()) as {
      version: Record<string, unknown>;
      comparison: Record<string, unknown>;
    };
    expect(v1Detail.version.version_tag).toBe("v1");
    expect(v1Detail.version.parent_version_tag).toBe("v0");
    expect(v1Detail.comparison).toMatchObject({
      base_version_tag: "v0",
      target_version_tag: "v1",
      changed: true,
    });

    // 3. Deploy prompt candidate -> verifies ProofRef + PublishGrant sent to L2 pushTarget
    const deploy = (extra = {}, token = con) => stack.app.request(
      `/console/v1/experiments/${expId}/rounds/1/deploy`,
      {
        method: "POST",
        headers: bearer(token, true),
        body: JSON.stringify({ candidate_hash: candidateHash, ...extra }),
      },
    );
    const overrideToken = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id: "p1", name: "override",
        scopes: ["experiment:read", "experiment:run", "skills:deploy_approved", "skills:override"],
      }),
    });
    const privileged = ((await overrideToken.json()) as { secret: string }).secret;
    const override = { request_id: "override-retry", override: { reason: "reviewed" } };
    expect((await deploy(override, privileged)).status).toBe(409);
    const signer = vi.spyOn(proofKeys, "activeKey");
    const publisher = vi.spyOn(proofKeys, "activePublisherKey");
    expect((await deploy(override)).status).toBe(403);
    const retry = await deploy(override, privileged);
    expect(await retry.json()).toMatchObject({ error: { code: "binding_conflict" } });
    expect(signer).not.toHaveBeenCalled();
    expect(publisher).not.toHaveBeenCalled();
    signer.mockRestore();
    publisher.mockRestore();

    expect((await deploy()).status).toBe(503);
    expect((await deploy({ request_id: "another-key" })).status).toBe(409);
    expect((await deploy({ rollout_stage: "full" })).status).toBe(409);
    const deployRes = await deploy();
    expect(pushedTargets[0]).toEqual(lostPush);
    expect(deployRes.status).toBe(200);
    const deployBody = (await deployRes.json()) as {
      write_receipt: WriteReceipt;
      proof_sha256: string;
      gate_decision: string;
    };
    expect(deployBody.write_receipt.restore_ref).toBe("trst_0123456789abcdef01234567");
    expect(deployBody.write_receipt.applied_version.generation).toBe(2);
    expect(pushedTargets).toHaveLength(1);

    // After deploy, live_version switches to v1 and live_sync_state is in_sync
    const versAfterDeployRes = await stack.app.request(
      `/console/v1/sources/src-targets/target-versions?target_id=${encodeURIComponent("prompt:system#rules")}`,
      { headers: bearer(con) },
    );
    expect(versAfterDeployRes.status).toBe(200);
    const versAfterDeploy = (await versAfterDeployRes.json()) as {
      target: Record<string, unknown>;
      versions: Array<Record<string, unknown>>;
    };
    expect(versAfterDeploy.target).toMatchObject({
      baseline_version: "v0",
      live_version: "v1",
      latest_rsi_version: "v1",
      live_sync_state: "in_sync",
    });
    expect(versAfterDeploy.versions.map((v) => ({
      tag: v.version_tag,
      status: v.status,
      is_live: v.is_live,
    }))).toEqual([
      { tag: "v0", status: "baseline", is_live: false },
      { tag: "v1", status: "deployed", is_live: true },
    ]);

    const pushed = pushedTargets[0]!;
    const keysRes = await admin(stack.app, "/admin/v1/proof-keys");
    const keysBody = (await keysRes.json()) as {
      keys: Array<{ key_id: string; public_key: string }>;
      publisher_keys: Array<{ key_id: string; public_key: string }>;
    };
    const verifierMap = Object.fromEntries(keysBody.keys.map((k) => [k.key_id, k.public_key]));
    const publisherMap = Object.fromEntries(
      keysBody.publisher_keys.map((k) => [k.key_id, k.public_key]),
    );

    const proofVerdict = verifyTargetProof(pushed.verification as ProofRef, {
      source_id: "src-targets",
      agent_id: "default_agent",
      target_id: "prompt:system#rules",
      binding_id: "system",
      scope: "default",
      base: { binding_id: "system", digest: initialPromptDigest, generation: 1 },
      candidate_digest: candidateHash,
      trusted_keys: verifierMap,
      require_signature: true,
      now: NOW,
    });
    expect(proofVerdict.ok).toBe(true);

    const grantVerdict = verifyPublishGrant(pushed.grant_ref as PublishGrant, {
      action: "push",
      source_id: "src-targets",
      agent_id: "default_agent",
      scope: "default",
      binding_id: "system",
      expected_current: { binding_id: "system", digest: initialPromptDigest, generation: 1 },
      target_digest: candidateHash,
      trusted_keys: publisherMap,
      require_signature: true,
      now: NOW,
    });
    expect(grantVerdict.ok).toBe(true);

    // An exact retry while live fetches production evidence without signing or projecting again.
    const grantIssuer = vi.spyOn(proofKeys, "activePublisherKey");
    const project = vi.spyOn(stack.repo, "markTargetVersionDeployed");
    // An unlocated action is insufficient even when the digest is correct.
    const incomplete = await deploy();
    expect(await incomplete.json()).toMatchObject({ error: { code: "source_unavailable" } });
    expect(refreshed).toEqual([lostPush]);
    reportUsageLocation = true;
    const live = await deploy();
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({
      write_receipt: { usage_evidence: [{ run_id: "production", coverage: "acted" }] },
    });
    expect(refreshed).toEqual([lostPush, lostPush]);
    expect(grantIssuer).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();
    grantIssuer.mockRestore();
    project.mockRestore();

    // A newer generation on a sibling section sharing the binding precludes replay.
    const descriptor = listBody.targets[0]!;
    stack.repo.syncTargetFromHarness({
      sourceId: "src-targets", projectId: "p1", agentId: null, at: NOW.toISOString(),
      descriptor: {
        ...descriptor, target_id: "prompt:system#other", locator: "prompts/system.md#other",
        current_version: { binding_id: "system", digest: initialPromptDigest, generation: 3 },
      },
    });
    expect((await deploy()).status).toBe(200);
    expect(refreshed).toHaveLength(2);
    stack.db.exec("DELETE FROM rsi_targets WHERE target_id = 'prompt:system#other'");

    // 4. Rollback target via console route (auto-discovers previous_version.digest from WriteReceipt)
    const rollback = (extra = {}) => stack.app.request(
      "/console/v1/sources/src-targets/targets/rollback",
      {
        method: "POST",
        headers: bearer(con, true),
        body: JSON.stringify({
          binding_id: "system",
          restore_ref: "trst_0123456789abcdef01234567",
          expected_current: {
            binding_id: "system",
            digest: candidateHash,
            generation: 2,
          },
          reason: "revert prompt experiment",
          ...extra,
        }),
      },
    );
    const mismatch = await rollback({ request_id: "mismatch", target_digest: candidateHash });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(lostRollback).toBeUndefined();
    expect(stack.db.prepare("SELECT 1 FROM rsi_target_writes WHERE request_id = 'mismatch'").get()).toBeUndefined();
    expect((await rollback()).status).toBe(503);
    expect((await deploy()).status).toBe(200);
    expect(refreshed).toHaveLength(2);
    expect((await rollback({ request_id: "different" })).status).toBe(409);
    expect((await rollback({ request_id: lostRollback!.request_id, restore_ref: "trst_other0123456789abcdef01" })).status).toBe(409);
    const rbkRes = await rollback({ request_id: lostRollback!.request_id, reason: "changed" });
    expect(rbkRes.status).toBe(200);
    expect(rolledBackTargets[0]).toEqual(lostRollback);
    expect((await rollback()).status).toBe(200);
    const historical = await deploy();
    expect(historical.status).toBe(200);
    expect(await historical.json()).toMatchObject({
      write_receipt: { usage_evidence: [{ run_id: "production" }] },
    });
    expect(refreshed).toHaveLength(2);
    expect(pushedTargets).toHaveLength(1);
    expect(rolledBackTargets).toHaveLength(1);
    const rbkGrantVerdict = verifyPublishGrant(rolledBackTargets[0]!.grant_ref as PublishGrant, {
      action: "rollback",
      source_id: "src-targets",
      agent_id: "default_agent",
      scope: "default",
      binding_id: "system",
      expected_current: { binding_id: "system", digest: candidateHash, generation: 2 },
      target_digest: initialPromptDigest,
      trusted_keys: publisherMap,
      require_signature: true,
      now: NOW,
    });
    expect(rbkGrantVerdict.ok).toBe(true);

    // After rollback, live_version returns to v0 while v1 stays in L3 DB as rolled_back (rsi_ahead)
    const versAfterRbkRes = await stack.app.request(
      `/console/v1/sources/src-targets/target-versions?target_id=${encodeURIComponent("prompt:system#rules")}`,
      { headers: bearer(con) },
    );
    expect(versAfterRbkRes.status).toBe(200);
    const versAfterRbk = (await versAfterRbkRes.json()) as {
      target: Record<string, unknown>;
      versions: Array<Record<string, unknown>>;
    };
    expect(versAfterRbk.target).toMatchObject({
      baseline_version: "v0",
      live_version: "v0",
      latest_rsi_version: "v1",
      live_sync_state: "rsi_ahead",
    });
    expect(versAfterRbk.versions.map((v) => ({
      tag: v.version_tag,
      status: v.status,
      is_live: v.is_live,
    }))).toEqual([
      { tag: "v0", status: "deployed", is_live: true },
      { tag: "v1", status: "rolled_back", is_live: false },
    ]);

    // 5. Create & run loop set_parameter experiment
    const loopCreateRes = await stack.app.request("/console/v1/experiments", {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        source_id: "src-targets",
        benchmark_id: "bench-targets",
        target_id: "loop:max_steps",
      }),
    });
    expect(loopCreateRes.status).toBe(201);
    const loopExpId = String(
      ((await loopCreateRes.json()) as { experiment: Record<string, unknown> }).experiment.exp_id,
    );
    const loopRunRes = await stack.app.request(
      `/console/v1/experiments/${loopExpId}/rounds/1/stages/auto/run`,
      {
        method: "POST",
        headers: bearer(con),
      },
    );
    expect(loopRunRes.status).toBe(202);
    const loopRunId = ((await loopRunRes.json()) as { run_id: string }).run_id;
    const loopSse = await stack.app.request(`/console/v1/runs/${loopRunId}/events`, {
      headers: bearer(con),
    });
    await loopSse.text();

    const loopOverviewRes = await stack.app.request(`/console/v1/experiments/${loopExpId}`, {
      headers: bearer(con),
    });
    const loopRound1 = (
      ((await loopOverviewRes.json()) as { experiment: { rounds: Array<Record<string, unknown>> } })
        .experiment.rounds
    )[0]!;
    expect(loopRound1.gate_status).toBe("inconclusive");
    expect(loopRound1.gate_reasons).toEqual(["target_execution_unconfirmed"]);
    expect(loopRound1.target_proof_ref).toBeFalsy();
    for (const override of [undefined, { reason: "manual review" }]) {
      const blocked = await stack.app.request(
        `/console/v1/experiments/${loopExpId}/rounds/1/deploy`,
        {
          method: "POST", headers: bearer(con, true),
          body: JSON.stringify({ candidate_hash: loopRound1.candidate_hash, override }),
        },
      );
      expect(blocked.status).toBe(422);
    }
    expect(pushedTargets).toHaveLength(1);
    expect(loopRound1.base_value).toBe(12);
    expect(loopRound1.candidate_value).toBe(14);
  });
});
