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
import {
  computeLoopAssetSha256,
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
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { inferTargetIdentity } from "../src/experiments/engine.js";
import { admin, NOW, openStack } from "./helpers.js";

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

  it("runs full prompt replace_text and loop set_parameter experiments, deploys with ProofRef + PublishGrant, and rolls back", async () => {
    const initialPrompt =
      "# System Prompt\n\n## Rules\nFollow instructions for {{task_name}}.\n";
    const initialPromptDigest = computePromptAssetSha256(initialPrompt);
    const initialLoop = { max_steps: 12, retry_budget: 2, tool_timeout_ms: 30_000 };
    const initialLoopDigest = computeLoopAssetSha256(initialLoop);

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
        pushedTargets.push(req);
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
          usage_evidence: [],
        };
      },

      async rollbackTarget(_source, req): Promise<WriteReceipt> {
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

    const stack = await openStack(() => NOW, {
      adapterClient: mockAdapterClient as AdapterClient,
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
    const deployRes = await stack.app.request(
      `/console/v1/experiments/${expId}/rounds/1/deploy`,
      {
        method: "POST",
        headers: bearer(con, true),
        body: JSON.stringify({ candidate_hash: candidateHash }),
      },
    );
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

    // 4. Rollback target via console route (auto-discovers previous_version.digest from WriteReceipt)
    const rbkRes = await stack.app.request(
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
        }),
      },
    );
    expect(rbkRes.status).toBe(200);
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
    expect(loopRound1.gate_status).toBe("approved");
    expect(loopRound1.base_value).toBe(12);
    expect(loopRound1.candidate_value).toBe(14);
  });
});
