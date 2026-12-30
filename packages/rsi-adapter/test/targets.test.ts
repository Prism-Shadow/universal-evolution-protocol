import { createRequire } from "node:module";
import { readFileSync, statSync, symlinkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvalBackend } from "@prismshadow/rsi-eval-cell";
import {
  applyTargetChange,
  computeEvaluationId,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computeSkillBundleSha256,
  extractMarkdownSections,
  generateProofKeyPair,
  signPublishGrant,
  signTargetProof,
  signVerificationProof,
  type HarnessInfo,
  type SkillBundle,
  type TargetProofPayload,
  type TargetsListResponse,
  type TargetsPullResponse,
  type VerificationProof,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import {
  CONTROL_SCOPES,
  controlCredential,
  createAdapterApp,
  createSkillEngine,
  createTargetEngine,
  FULL_VISIBILITY,
  openAdapterDatabase,
  resolveConfig,
} from "../src/index.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { createEvalRunner } from "../src/drivers/codex/eval-runner.js";

const TOKEN = "test-control-token";
const SOURCE_ID = "codex-targets-test";
const AGENT_ID = "default_agent";
const dirs: string[] = [];
const databases: ReturnType<typeof openAdapterDatabase>[] = [];

function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-adapter-targets-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MOCK_CODEX_SCRIPT = `
import { writeFileSync } from "node:fs";
import path from "node:path";
const work = process.argv[2] ?? process.cwd();
writeFileSync(path.join(work, "out.txt"), "done\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_eval_1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
`;

function makeMockBackend(scriptDir: string): EvalBackend {
  const scriptPath = path.join(scriptDir, "mock-codex.mjs");
  writeFileSync(scriptPath, MOCK_CODEX_SCRIPT, "utf8");
  return {
    kind: "docker",
    command: ({ work }) => ({
      command: process.execPath,
      args: [scriptPath, work],
    }),
  };
}

function makeLegacySkillProof(
  skillName: string,
  baseHash: string,
  candidateHash: string,
  verifierKeys: ReturnType<typeof generateProofKeyPair>,
): VerificationProof {
  const benchmark = "69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f";
  const coverage = {
    sessions: 1,
    excluded_sessions: 0,
    domains: {
      messages: { available: 1, partial: 0, unavailable: 0, unknown: 0 },
      tool_calls: { available: 1, partial: 0, unavailable: 0, unknown: 0 },
      skill_usage: { available: 1, partial: 0, unavailable: 0, unknown: 0 },
      subagents: { available: 1, partial: 0, unavailable: 0, unknown: 0 },
      raw_log: { available: 1, partial: 0, unavailable: 0, unknown: 0 },
    },
  };
  const side = (bundle: string | null, version: string, score: number) => {
    const metrics = { score, cost_usd: 0.01, duration_ms: 1000, tokens: { input: 10, output: 5 } };
    return {
      evaluation_id: computeEvaluationId({
        benchmark_content_sha256: benchmark,
        bundle_sha256: bundle,
        agent_state_version: version,
        runs_per_case: 2,
        metrics,
      }),
      time: new Date(Date.now() + 60_000).toISOString(),
      agent_state_version: version,
      benchmark_content_sha256: benchmark,
      bundle_sha256: bundle,
      metrics,
      runs_per_case: 2,
      data_coverage: coverage,
    };
  };
  const unsigned = {
    proof_version: "1" as const,
    target: {
      agent_id: AGENT_ID,
      source_id: SOURCE_ID,
      harness_type: "codex" as const,
    },
    benchmark_id: "bench-1",
    benchmark_content_sha256: benchmark,
    benchmark_status: "published",
    comparison_basis: "same_model_same_runs" as const,
    runtime: { provider: "openai", model_id: "gpt-5", thinking: "medium" },
    eval_environment: "target_harness" as const,
    evaluator: { kind: "codex_eval", version: "1", isolation: "container" },
    baseline: side(baseHash === "absent" ? null : baseHash, "as-1", 50),
    candidate: side(candidateHash, "as-2", 80),
    delta: { score: 30, cost_usd: 0, duration_ms: 0 },
    gate_policy: "score_strict" as const,
    pareto_improved: true,
    regressions: [] as [],
    gate_decision: "approved" as const,
    override: null,
    candidate_hashes: { [skillName]: candidateHash },
  };
  return signVerificationProof(unsigned, {
    key_id: "verifier-1",
    privateKey: verifierKeys.privateKeyPem,
  });
}

describe("targets/1 adapter engine, HTTP routes, and eval idempotency", () => {
  it("lists, pulls, pushes, and rolls back skill, prompt, and loop targets with dual Ed25519 credentials", async () => {
    const root = scratch();
    const codexHome = path.join(root, "codex-home");
    const stateDir = path.join(root, "state");
    mkdirSync(path.join(codexHome, "skills", "review-helper"), { recursive: true });
    const repo = path.join(root, "repo");
    const local = path.join(repo, ".agents", "skills", "review-helper");
    mkdirSync(local, { recursive: true });
    const linked = path.join(root, "linked");
    mkdirSync(linked);
    symlinkSync(path.join(repo, ".agents"), path.join(linked, ".agents"), process.platform === "win32" ? "junction" : "dir");
    const repoSkill = path.join(local, "SKILL.md");
    const original = "---\nname: review-helper\n---\n\n## Verify\nLocal guidance.\n";
    writeFileSync(repoSkill, original);
    writeFileSync(path.join(repo, "AGENTS.md"), "Local rules.\r\n");
    symlinkSync(path.join(repo, "AGENTS.md"), path.join(codexHome, "AGENTS.md"));
    const initialSkillMd =
      "---\nname: review-helper\n---\n\n## Verify\nCheck unit tests.\n\n## Style\nKeep diffs small.\n";
    writeFileSync(
      path.join(codexHome, "skills", "review-helper", "SKILL.md"),
      initialSkillMd,
      "utf8",
    );

    const verifierKeys = generateProofKeyPair();
    const publisherKeys = generateProofKeyPair();
    const now = new Date();

    const config = resolveConfig({
      driver: "codex",
      codexHome,
      stateDir,
      sourceId: SOURCE_ID,
      agentId: AGENT_ID,
      codexRepos: { demo: { root: repo, skills: true }, linked: { root: linked, skills: true } },
      trustedProofKeys: { "verifier-1": verifierKeys.publicKeyPem },
      trustedPublisherKeys: { "publisher-1": publisherKeys.publicKeyPem },
      requireProofSignature: true,
      requirePublishGrant: true,
    });
    const db = openAdapterDatabase(stateDir);
    databases.push(db);
    let targetsRef: ReturnType<typeof createTargetEngine> | undefined;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const evalRunner = createEvalRunner({
      onJobSettled: () => resolveSettled(),
      db,
      sourceId: SOURCE_ID,
      stateDir,
      backend: makeMockBackend(root),
      codexHomeSource: codexHome,
      resolveSubjectContext: async (subj) =>
        targetsRef?.resolveEvalSubjectContext(subj, AGENT_ID),
      now: () => now,
    });
    const driver = new CodexDriver({
      config,
      db,
      evalRunner,
      evalAvailable: true,
    });
    const skillEngine = createSkillEngine({
      db,
      sourceId: SOURCE_ID,
      harnessType: "codex",
      stateDir,
      trustedProofKeys: { "verifier-1": verifierKeys.publicKeyPem },
      requireProofSignature: true,
      now: () => now,
    });
    const targets = createTargetEngine({
      db,
      driver,
      sourceId: SOURCE_ID,
      stateDir,
      defaultAgentId: AGENT_ID,
      trustedVerifierKeys: { "verifier-1": verifierKeys.publicKeyPem },
      trustedPublisherKeys: { "publisher-1": publisherKeys.publicKeyPem },
      requireProofSignature: true,
      requirePublishGrant: true,
      now: () => now,
    });
    targetsRef = targets;

    const app = createAdapterApp({
      driver,
      engine: skillEngine,
      targets,
      db,
      sourceId: SOURCE_ID,
      agentId: AGENT_ID,
      connectionModes: ["push", "pull"],
      accessLevel: "white_box",
      defaultVisibility: FULL_VISIBILITY,
      tokens: [controlCredential(TOKEN, CONTROL_SCOPES), controlCredential("legacy", ["skills:write"])],
    });

    const postJson = async (urlPath: string, body: unknown, token = TOKEN) =>
      app.request(urlPath, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // 1. GET /v1/info exposes extensions.targets
    const infoRes = await app.request("/v1/info", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as HarnessInfo;
    expect(info.extensions?.targets).toMatchObject({
      version: "1",
      kinds: ["skill", "prompt", "loop", "context_memory"],
      proof_formats: ["target-proof/1", "manual-skill/1"],
      eval_bindings: { baseline: true, candidate: true },
      scopes: ["default", "global", "repo:demo", "repo:linked"],
      scoped_subjects: true,
      default_scope: "default",
    });

    // 2. GET /v1/targets discovers skill, prompt, and loop targets
    const get = (route: string) => app.request(route, {
      headers: { authorization: "Bearer " + TOKEN },
    });
    const getTarget = (id: string) =>
      get("/v1/targets/" + encodeURIComponent(id) + "?agent_id=" + AGENT_ID + "&scope=default");
    const listRes = await get("/v1/targets");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as TargetsListResponse;
    const ids = listed.targets.map((t) => t.target_id);
    expect(ids).toContain("skill:review-helper");
    expect(ids).toContain("skill:review-helper#verify");
    expect(ids).toContain("prompt:system#guardrails");
    expect(ids).toContain("loop:retry.max_attempts");

    const skills = listed.targets.filter((t) => t.kind === "skill");
    expect(skills.map((t) => t.target_id)).toEqual([
      "skill:review-helper", "skill:review-helper#body",
      "skill:review-helper#style", "skill:review-helper#verify",
    ]);
    const query = new URLSearchParams({ kind: "skill", limit: "1" });
    for (const [index, skill] of skills.entries()) {
      const res = await get("/v1/targets?" + query);
      expect(res.status).toBe(200);
      const page = await res.json() as TargetsListResponse;
      expect(page.targets).toEqual([skill]);
      const more = index < skills.length - 1;
      expect(page.has_more).toBe(more);
      expect(page.next_cursor).toBe(more ? skill.target_id : undefined);
      if (page.next_cursor) query.set("cursor", page.next_cursor);
    }
    expect((await get("/v1/targets?limit=1.5")).status).toBe(400);

    // 3. Pull loop:retry.max_attempts and push set_parameter = 6
    const pullLoopRes = await getTarget("loop:retry.max_attempts");
    expect(pullLoopRes.status).toBe(200);
    const pulledLoop = (await pullLoopRes.json()) as TargetsPullResponse;
    expect(pulledLoop.target_value).toBe(3);
    expect(pulledLoop.binding_version.generation).toBe(1);

    const nextLoopAsset = applyTargetChange(
      pulledLoop.asset,
      "loop:retry.max_attempts",
      { operation: "set_parameter", value: 6 },
      pulledLoop.target.operations[0],
    );
    const loopProofPayload: TargetProofPayload = {
      issuer: "rsi-verifier",
      source_id: SOURCE_ID,
      agent_id: AGENT_ID,
      target_id: "loop:retry.max_attempts",
      binding_id: "loop_config",
      contract_version: "1",
      scope: "default",
      base: pulledLoop.binding_version,
      candidate_digest: nextLoopAsset.digest,
      benchmark_digest: "b".repeat(64),
      environment_digest: "c".repeat(64),
      gate_digest: "d".repeat(64),
      baseline_run_ids: ["run-b1"],
      candidate_run_ids: ["run-c1"],
      verdict: "pass",
      expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    };
    const loopProofRef = signTargetProof(loopProofPayload, {
      key_id: "verifier-1",
      privateKey: verifierKeys.privateKeyPem,
    });
    const loopGrant = signPublishGrant(
      {
        grant_id: "grt_loop_1",
        action: "push",
        source_id: SOURCE_ID,
        agent_id: AGENT_ID,
        scope: "default",
        binding_id: "loop_config",
        expected_current: pulledLoop.binding_version,
        target_digest: nextLoopAsset.digest,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
      { key_id: "publisher-1", privateKey: publisherKeys.privateKeyPem },
    );

    const pushLoopBody = {
      request_id: "req_loop_push_1",
      agent_id: AGENT_ID,
      scope: "default",
      candidate: {
        target_id: "loop:retry.max_attempts",
        binding_id: "loop_config",
        base: pulledLoop.binding_version,
        change: { operation: "set_parameter", value: 6 },
        candidate_digest: nextLoopAsset.digest,
      },
      verification: loopProofRef,
      grant_ref: loopGrant,
    };
    const pushLoopRes = await postJson("/v1/target-deployments", pushLoopBody);
    expect(pushLoopRes.status).toBe(200);
    const loopReceipt = (await pushLoopRes.json()) as WriteReceipt;
    expect(loopReceipt.applied_version).toEqual({
      binding_id: "loop_config",
      digest: nextLoopAsset.digest,
      generation: 2,
    });

    // Replaying the same request_id returns the exact receipt; replaying the consumed grant_id
    // with a different request_id is rejected!
    const replaySameReq = await postJson("/v1/target-deployments", pushLoopBody);
    expect(replaySameReq.status).toBe(200);

    const replayConsumedGrant = await postJson("/v1/target-deployments", {
      ...pushLoopBody,
      request_id: "req_loop_push_2",
    });
    expect(replayConsumedGrant.status).toBe(422);

    // Committing a write is not an observation of a production task.
    expect(loopReceipt.usage_evidence).toEqual([]);
    expect(((await replaySameReq.json()) as WriteReceipt).usage_evidence).toEqual([]);

    const committed = db.targets.getReceipt(SOURCE_ID, AGENT_ID, "default", pushLoopBody.request_id)!;
    now.setTime(now.getTime() + 1);
    db.targets.appendUsageEvidence(
      {
        origin: "production", sourceId: SOURCE_ID, agentId: AGENT_ID, scope: "default",
        assetId: committed.assetId!, taskId: "session-live-1", taskStartedAt: now.toISOString(),
        targetId: pushLoopBody.candidate.target_id, binding: loopReceipt.applied_version,
        callId: "call_retry_1", recordIndex: 1,
      },
      now.toISOString(),
    );
    const receiptWithEvidenceRes = await postJson("/v1/target-deployments", pushLoopBody);
    const receiptWithEvidence = (await receiptWithEvidenceRes.json()) as WriteReceipt;
    expect(receiptWithEvidence.usage_evidence).toHaveLength(1);
    expect(receiptWithEvidence.usage_evidence[0]?.coverage).toBe("acted");

    // 4. Rollback loop_config to generation 1 digest (advancing generation to 3)
    const rollbackGrant = signPublishGrant(
      {
        grant_id: "grt_loop_rb_1",
        action: "rollback",
        source_id: SOURCE_ID,
        agent_id: AGENT_ID,
        scope: "default",
        binding_id: "loop_config",
        expected_current: loopReceipt.applied_version,
        target_digest: pulledLoop.binding_version.digest,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
      { key_id: "publisher-1", privateKey: publisherKeys.privateKeyPem },
    );
    const rbRes = await postJson("/v1/target-rollbacks", {
      request_id: "req_loop_rb_1",
      agent_id: AGENT_ID,
      scope: "default",
      binding_id: "loop_config",
      expected_current: loopReceipt.applied_version,
      restore_ref: loopReceipt.restore_ref,
      reason: "revert max_attempts",
      grant_ref: rollbackGrant,
    });
    expect(rbRes.status).toBe(200);
    const rbReceipt = (await rbRes.json()) as WriteReceipt;
    expect(rbReceipt.applied_version).toEqual({
      binding_id: "loop_config",
      digest: pulledLoop.binding_version.digest,
      generation: 3,
    });

    // 5. Cross-route monotonic generation: pushing via legacy /v1/skill-deployments increments generation
    // visible to GET /v1/targets/{target_id}
    const pullSkillBefore = (await (
      await getTarget("skill:review-helper#verify")
    ).json()) as TargetsPullResponse;
    expect(pullSkillBefore.binding_version.generation).toBe(1);
    expect(pullSkillBefore.target_value).toBe("Check unit tests.");

    const updatedSkillMd =
      "---\nname: review-helper\n---\n\n## Verify\nRun pnpm test.\n\n## Style\nKeep diffs small.\n";
    const updatedSkillHash = computeSkillBundleSha256([
      { rel_path: "SKILL.md", bytes: Buffer.from(updatedSkillMd, "utf8") },
    ]);
    const updatedSkillBundle: SkillBundle = {
      name: "review-helper",
      kind: "skill",
      content_sha256: updatedSkillHash,
      files: [{ rel_path: "SKILL.md", encoding: "utf8", content: updatedSkillMd }],
    };
    const legacyProof = makeLegacySkillProof(
      "review-helper",
      pullSkillBefore.binding_version.digest,
      updatedSkillHash,
      verifierKeys,
    );
    const legacyPushRes = await postJson("/v1/skill-deployments", {
      agent_id: AGENT_ID,
      mode: "merge",
      skills: [updatedSkillBundle],
      base_hashes: { "review-helper": pullSkillBefore.binding_version.digest },
      request_id: "legacy_skill_push_1",
      verification: legacyProof,
      rollout_stage: "full",
      backup_before_write: true,
    });
    expect(legacyPushRes.status).toBe(200);

    const pullSkillAfter = (await (
      await getTarget("skill:review-helper#verify")
    ).json()) as TargetsPullResponse;
    expect(pullSkillAfter.binding_version.generation).toBe(2);
    expect(pullSkillAfter.target_value).toBe("Run pnpm test.");

    const routes = createRequire(import.meta.url)("@prismshadow/rsi-protocol/http-v1.json").operations;
    const scope = "repo:demo";
    const agents = { scope, target_id: "context_memory:AGENTS.md" };
    expect((await targets.list({ scope: "global" })).targets).toEqual([]);
    await expect(targets.pull({ ...agents, scope: "../repo" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(targets.list({ scope: "repo:linked" })).rejects.toMatchObject({ code: "target_not_found" });
    const memory = await targets.pull(agents);
    expect(memory).toMatchObject({
      asset: { format: "agents-md/1", body: "Local rules.\r\n" },
      target: {
        ...agents, operations: [], locator: "AGENTS.md",
        capabilities: { observe: true, experiment: false, publish: false, rollback: false },
      },
    });
    expect(JSON.stringify(memory)).not.toContain(root);
    await expect(targets.push({ scope, request_id: "write", candidate: agents }))
      .rejects.toMatchObject({ code: "target_write_denied" });
    await expect(targets.rollback({ scope, request_id: "undo", binding_id: agents.target_id }))
      .rejects.toMatchObject({ code: "target_write_denied" });
    await expect(targets.resolveEvalSubjectContext({
      type: "baseline", ...agents, base: memory.binding_version,
    })).rejects.toMatchObject({ code: "unsupported_capability" });

    const target_id = "skill:review-helper";
    const binding_id = "review-helper";
    const discovered = await targets.list({ scope });
    expect(discovered.targets.map((t) => t.target_id)).toEqual([
      agents.target_id, target_id, target_id + "#body", target_id + "#verify",
    ]);
    const { binding_version: base } = await targets.pull({ scope, target_id });
    expect(base.digest).not.toBe(pullSkillAfter.binding_version.digest);
    const candidate = {
      target_id, binding_id, base,
      change: { operation: "bind_artifact", value: updatedSkillBundle },
      candidate_digest: updatedSkillHash,
    };
    const baseline = await postJson(routes["eval.run"].path, {
      case_id: "local", prompt: "Check local baseline", run_id: "local-base",
      subject: { type: "baseline", scope, target_id, base },
    });
    expect(baseline.status).toBe(200);
    expect(await baseline.json()).toMatchObject({ actual_binding: { digest: base.digest } });
    const conflict = await postJson(routes["eval.run"].path, {
      case_id: "local", prompt: "Conflicting scopes", run_id: "local-conflict",
      subject: { type: "candidate", scope, candidate: { ...candidate, scope: "default" } },
    });
    expect(conflict.status).toBe(400);
    const run = await postJson(routes["eval.run"].path, {
      case_id: "local", prompt: "Use local skill", run_id: "local-run",
      subject: { type: "candidate", scope, candidate },
    });
    expect(run.status).toBe(200);
    expect(await run.json()).toMatchObject({ actual_binding: { digest: updatedSkillHash } });
    expect(db.targets.getReceipt(SOURCE_ID, AGENT_ID, scope, "local-write")).toBeNull();
    const scopedProof = signTargetProof({
      ...loopProofPayload, scope, target_id, binding_id, base, candidate_digest: updatedSkillHash,
    }, { key_id: "verifier-1", privateKey: verifierKeys.privateKeyPem });
    const grant = (action: "push" | "rollback", expected_current: typeof base, target_digest: string) =>
      signPublishGrant({
        grant_id: "repo-" + action, action, source_id: SOURCE_ID, agent_id: AGENT_ID,
        scope, binding_id, expected_current, target_digest, expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      }, { key_id: "publisher-1", privateKey: publisherKeys.privateKeyPem });
    const scopedPush = {
      scope, request_id: "local-write", candidate, verification: scopedProof,
      grant_ref: grant("push", base, updatedSkillHash),
    };
    expect((await postJson(routes["targets.push"].path, scopedPush, "legacy")).status).toBe(403);
    await expect(targets.pull({ scope, target_id, agent_id: "other" })).rejects.toMatchObject({
      code: "permission_denied",
    });
    const originalDirectory = statSync(local).ino;
    const originalFile = statSync(repoSkill).ino;
    const pushed = await postJson(routes["targets.push"].path, scopedPush);
    expect(pushed.status).toBe(200);
    const scopedReceipt = await pushed.json() as WriteReceipt;
    expect(scopedReceipt.usage_evidence).toEqual([]);
    expect(db.targets.getReceipt(SOURCE_ID, AGENT_ID, "default", "local-write")).toBeNull();
    expect(db.targets.getReceipt(SOURCE_ID, AGENT_ID, scope, "local-write")?.usageEvidence).toEqual([]);
    expect(readFileSync(repoSkill, "utf8")).toBe(updatedSkillMd);
    expect(statSync(local).ino).toBe(originalDirectory);
    expect(statSync(repoSkill).ino).not.toBe(originalFile);
    const appliedFile = statSync(repoSkill).ino;
    expect((await postJson(routes["targets.push"].path, scopedPush)).status).toBe(200);
    expect(statSync(repoSkill).ino).toBe(appliedFile);
    const rollback = {
      scope, request_id: "local-undo", binding_id, reason: "restore repo",
      expected_current: scopedReceipt.applied_version, restore_ref: scopedReceipt.restore_ref,
      grant_ref: grant("rollback", scopedReceipt.applied_version, base.digest),
    };
    await expect(targets.rollback({ ...rollback, scope: "default" })).rejects.toThrow();
    expect((await postJson(routes["targets.rollback"].path, rollback, "legacy")).status).toBe(403);
    expect((await postJson(routes["targets.rollback"].path, rollback)).status).toBe(200);
    expect(readFileSync(repoSkill, "utf8")).toBe(original);
    expect(statSync(local).ino).toBe(originalDirectory);
    expect((await targets.pull({ target_id })).binding_version).toEqual(pullSkillAfter.binding_version);
    const restored = (await targets.pull({ scope, target_id })).binding_version;
    const outside = original + "External edit.\n";
    writeFileSync(repoSkill, outside);
    const stale = await postJson(routes["targets.push"].path, {
      ...scopedPush, request_id: "stale-local-write", candidate: { ...candidate, base: restored },
      verification: signTargetProof({ ...loopProofPayload, scope, target_id, binding_id, base: restored,
        candidate_digest: updatedSkillHash }, { key_id: "verifier-1", privateKey: verifierKeys.privateKeyPem }),
      grant_ref: signPublishGrant({ grant_id: "repo-stale", action: "push", source_id: SOURCE_ID, agent_id: AGENT_ID,
        scope, binding_id, expected_current: restored, target_digest: updatedSkillHash, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() },
      { key_id: "publisher-1", privateKey: publisherKeys.privateKeyPem }),
    });
    expect(stale.status).toBe(409);
    expect(readFileSync(repoSkill, "utf8")).toBe(outside);

    // 6. eval.run with run_id idempotency and subject candidate synthesis
    const evalCandDigest = computeLoopAssetSha256({
      "retry.max_attempts": 4,
      "retry.base_delay_ms": 500,
      "turn.max_tool_calls": 24,
    });
    const evalReqBody = {
      case_id: "case-loop-1",
      run_id: "run-idempotent-1",
      prompt: "Test loop candidate",
      subject: {
        type: "candidate",
        candidate: {
          target_id: "loop:retry.max_attempts",
          binding_id: "loop_config",
          base: rbReceipt.applied_version,
          change: { operation: "set_parameter", value: 4 },
          candidate_digest: evalCandDigest,
        },
      },
    };
    const evalRes1 = await postJson("/v1/evaluations", evalReqBody);
    expect(evalRes1.status).toBe(200);
    const evalJson1 = (await evalRes1.json()) as {
      run_id: string;
      actual_binding: { digest: string; generation: number };
      target_evidence: Array<{ coverage: string }>;
    };
    const evalPath = createRequire(import.meta.url)("@prismshadow/rsi-protocol/http-v1.json")
      .operations["eval.run"].path as string;
    for (const [i, change] of [{ binding_id: "other" }, { generation: 1 }].entries()) {
      const stale = await postJson(evalPath, {
        ...evalReqBody, run_id: `stale-${i}`,
        subject: { type: "baseline", target_id: "loop:retry.max_attempts",
          base: { ...rbReceipt.applied_version, ...change } },
      });
      expect(stale.status).toBe(409);
    }
    expect(evalJson1.run_id).toBe("run-idempotent-1");
    expect(evalJson1.actual_binding.digest).toBe(evalCandDigest);
    expect(evalJson1.target_evidence.map((e) => e.coverage)).toEqual([
      "configured",
    ]);

    // Calling again with the same run_id and same parameters returns 200 idempotently
    const evalRes2 = await postJson("/v1/evaluations", evalReqBody);
    expect(evalRes2.status).toBe(200);
    expect(await evalRes2.json()).toEqual(evalJson1);

    const asyncBody = { ...evalReqBody, async: true, run_id: "run-async-retry" };
    const accepted = await postJson("/v1/evaluations", asyncBody);
    expect(accepted.status).toBe(202);
    expect(accepted.headers.has("location")).toBe(true);
    await settled;
    const retry = await postJson("/v1/evaluations", asyncBody);
    expect(retry.status).toBe(200);
    expect(retry.headers.has("location")).toBe(false);
    expect(await retry.json()).toMatchObject({ run_id: asyncBody.run_id, status: "completed" });

    // Calling with the same run_id but different prompt -> 409 request_id_conflict
    const evalConflict = await postJson("/v1/evaluations", {
      ...evalReqBody,
      prompt: "Different prompt",
    });
    expect(evalConflict.status).toBe(409);

  });

  it("preserved prompt {{var}} conservation and section replace_text", async () => {
    const root = scratch();
    const codexHome = path.join(root, "codex-home");
    const stateDir = path.join(root, "state");
    mkdirSync(path.join(codexHome, "prompts"), { recursive: true });
    const promptMd = "## Guard\nAlways verify {{branch_name}} before pushing.\n";
    writeFileSync(path.join(codexHome, "prompts", "system.md"), promptMd, "utf8");

    const config = resolveConfig({
      driver: "codex",
      codexHome,
      stateDir,
      sourceId: SOURCE_ID,
      agentId: AGENT_ID,
    });
    const db = openAdapterDatabase(stateDir);
    databases.push(db);
    const driver = new CodexDriver({ config, db, evalAvailable: false });
    const targets = createTargetEngine({
      db,
      driver,
      sourceId: SOURCE_ID,
      stateDir,
      defaultAgentId: AGENT_ID,
      requireProofSignature: false,
      requirePublishGrant: false,
    });

    const pulled = await targets.pull({
      agent_id: AGENT_ID,
      target_id: "prompt:system#guard",
      scope: "default",
    });
    expect(driver.capabilities().eval.run).toBe(false);
    expect(pulled.target.capabilities.experiment).toBe(true);
    const listed = await targets.list({ agent_id: AGENT_ID, scope: "default" });
    expect(listed.targets.find(t => t.target_id === "prompt:system#guard")?.capabilities.experiment).toBe(true);
    expect(pulled.target_value).toBe("Always verify {{branch_name}} before pushing.");

    const validNextText = "## Guard\nRun tests on {{branch_name}} before pushing.\n";
    const validNextDigest = computePromptAssetSha256(validNextText);
    const verifierKeys = generateProofKeyPair();
    const proofRef = signTargetProof(
      {
        issuer: "rsi-verifier",
        source_id: SOURCE_ID,
        agent_id: AGENT_ID,
        target_id: "prompt:system#guard",
        binding_id: "system",
        contract_version: "1",
        scope: "default",
        base: pulled.binding_version,
        candidate_digest: validNextDigest,
        benchmark_digest: "b".repeat(64),
        environment_digest: "c".repeat(64),
        gate_digest: "d".repeat(64),
        baseline_run_ids: ["r1"],
        candidate_run_ids: ["r2"],
        verdict: "pass",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      { key_id: "v1", privateKey: verifierKeys.privateKeyPem },
    );

    const receipt = await targets.push({
      request_id: "req_prompt_1",
      agent_id: AGENT_ID,
      scope: "default",
      candidate: {
        target_id: "prompt:system#guard",
        binding_id: "system",
        base: pulled.binding_version,
        change: {
          operation: "replace_text",
          value: "Run tests on {{branch_name}} before pushing.",
        },
        candidate_digest: validNextDigest,
      },
      verification: proofRef,
    });
    expect(receipt.applied_version.digest).toBe(validNextDigest);
    expect(receipt.applied_version.generation).toBe(2);

    const pulledAfter = await targets.pull({
      agent_id: AGENT_ID,
      target_id: "prompt:system#guard",
      scope: "default",
    });
    expect(pulledAfter.target_value).toBe("Run tests on {{branch_name}} before pushing.");
    expect(extractMarkdownSections(String(pulledAfter.asset.body)).guard).toBeDefined();
  });
});
