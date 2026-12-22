import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  generateProofKeyPair,
  signPublishGrant,
  signTargetProof,
  type BindingVersion,
} from "@prismshadow/rsi-protocol";
import { createTargetEngine, openAdapterDatabase, resolveConfig } from "../src/index.js";
import { assetSlot } from "../src/asset-locks.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";

it("replays only production actions for the exact live publication across preview and rollback", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "target-use-"));
  const codexHome = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const sourceId = "src-production";
  const agentId = "default_agent";
  const scope = "default";
  const targetId = "loop:retry.max_attempts";
  const bindingId = "loop_config";
  const loopFile = path.join(codexHome, "loop.json");
  mkdirSync(codexHome);
  writeFileSync(loopFile, JSON.stringify({ "retry.max_attempts": 3 }));
  const db = openAdapterDatabase(stateDir);
  try {
    const verifier = generateProofKeyPair();
    const publisher = generateProofKeyPair();
    const config = resolveConfig({ driver: "codex", codexHome, stateDir, sourceId, agentId });
    const driver = new CodexDriver({ config, db, evalAvailable: false });
    const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
    let clock = 10;
    const engine = createTargetEngine({
      driver, db, stateDir, sourceId, defaultAgentId: agentId, strictWrites: true,
      trustedVerifierKeys: { verifier: verifier.publicKeyPem },
      trustedPublisherKeys: { publisher: publisher.publicKeyPem },
      now: () => new Date(at(clock)),
    });
    const identity = { agent_id: agentId, scope, binding_id: bindingId };
    const pull = () => engine.pull({ agent_id: agentId, scope, target_id: targetId });
    const grant = (action: "push" | "rollback", id: string, current: BindingVersion, digest: string) =>
      signPublishGrant({
        ...identity, source_id: sourceId, action, grant_id: id, expected_current: current,
        target_digest: digest, expires_at: at(600),
      }, { key_id: "publisher", privateKey: publisher.privateKeyPem });
    async function proposal(requestId: string, value: number) {
      const { asset, binding_version: base, target } = await pull();
      const change = { operation: "set_parameter" as const, value };
      const { digest } = applyTargetChange(asset, targetId, change, target.operations[0]);
      const candidate = {
        target_id: targetId, binding_id: bindingId, base, change, candidate_digest: digest,
      };
      const verification = signTargetProof({
        ...identity, issuer: "rsi-verifier", source_id: sourceId, target_id: targetId,
        contract_version: "1", base, candidate_digest: digest, verdict: "pass", expires_at: at(600),
        benchmark_digest: "b".repeat(64), environment_digest: "c".repeat(64), gate_digest: "d".repeat(64),
        baseline_run_ids: ["before"], candidate_run_ids: ["after"],
      }, { key_id: "verifier", privateKey: verifier.privateKeyPem });
      return {
        request_id: requestId, agent_id: agentId, scope, candidate, verification,
        grant_ref: grant("push", requestId, base, digest),
      };
    }

    const first = await proposal("publish-first", 6);
    const preview = { ...first, request_id: "preview", dry_run: true };
    const predicted = await engine.push(preview);
    expect((await pull()).binding_version).toEqual(first.candidate.base);
    const event = {
      origin: "production" as const, sourceId, agentId, scope, targetId,
      assetId: assetSlot("loop", codexHome, "loop.json").id,
      taskId: "live-task", taskStartedAt: at(11), callId: "retry-request", recordIndex: 3,
      binding: predicted.applied_version,
    };
    expect(db.targets.appendUsageEvidence(event, at(12))).toBe(0);

    clock = 20;
    const published = await engine.push(first);
    expect(published.usage_evidence).toEqual([]);
    expect(published.applied_version).toEqual(predicted.applied_version);
    // Capture the loaded content and host version independently of the write receipt.
    const binding = (await pull()).binding_version;
    expect(computeLoopAssetSha256(JSON.parse(readFileSync(loopFile, "utf8")))).toBe(binding.digest);
    const live = { ...event, binding, taskStartedAt: at(21) };
    for (const change of [
      { taskStartedAt: at(19) }, { taskStartedAt: at(20) }, { sourceId: "" }, { sourceId: "other" },
      { agentId: "other" }, { scope: "other" }, { assetId: "other" }, { targetId: "loop:other" },
      { binding: { ...binding, generation: binding.generation - 1 } },
      { binding: { ...binding, digest: first.candidate.base.digest } },
    ]) {
      expect(db.targets.appendUsageEvidence({ ...live, ...change }, at(22))).toBe(0);
    }
    expect((await engine.push(first)).usage_evidence).toEqual([]);
    expect(db.targets.appendUsageEvidence(live, at(22))).toBe(1);
    expect(db.targets.appendUsageEvidence(live, at(23))).toBe(0);
    const updated = await engine.push(first);
    expect(updated).toEqual({ ...published, usage_evidence: [{
      run_id: live.taskId, target_id: targetId, binding_id: bindingId,
      actual_digest: binding.digest, coverage: "acted", call_id: live.callId, record_index: 3,
    }] });
    expect(await engine.push(preview)).toEqual(predicted);

    clock = 30;
    const second = await proposal("publish-next", 5);
    const newer = await engine.push(second);
    const late = { ...live, taskId: "later-task", taskStartedAt: at(31) };
    expect(db.targets.appendUsageEvidence(late, at(32))).toBe(0);
    clock = 40;
    const rollback = {
      ...identity, request_id: "rollback", restore_ref: newer.restore_ref, reason: "restore first",
      expected_current: newer.applied_version,
      grant_ref: grant("rollback", "rollback", newer.applied_version, binding.digest),
    };
    const restored = await engine.rollback(rollback);
    expect(restored.applied_version).toEqual({ ...binding, generation: binding.generation + 2 });
    const afterRollback = { ...late, taskStartedAt: at(41) };
    expect(db.targets.appendUsageEvidence(afterRollback, at(42))).toBe(0);
    expect(db.targets.appendUsageEvidence({ ...afterRollback, binding: restored.applied_version }, at(42))).toBe(0);
    expect(await engine.push(first)).toEqual(updated);
    expect(await engine.push(second)).toEqual(newer);
    expect(await engine.rollback(rollback)).toEqual(restored);
    expect((await pull()).binding_version).toEqual(restored.applied_version);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
