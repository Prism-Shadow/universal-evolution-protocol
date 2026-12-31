import {
  RsiError,
  type TargetsRollbackRequest,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { admin, NOW, openStack, source } from "./helpers.js";

const stacks: Array<Awaited<ReturnType<typeof openStack>>> = [];
afterEach(async () => {
  while (stacks.length) await stacks.pop()!.close();
});

const binding = "shared";
const scope = "default";
const sourceId = "src";
const at = NOW.toISOString();
const skill = "skill:shared";
const section = "skill:shared#body";
const prompt = "prompt:shared#body";

async function fixture() {
  const rollbackTarget = vi.fn<AdapterClient["rollbackTarget"]>(async (_source, req) => receipt(req));
  const rollbackSkills = vi.fn<AdapterClient["rollbackSkills"]>();
  const stack = await openStack(() => NOW, {
    adapterClient: { rollbackTarget, rollbackSkills } as unknown as AdapterClient,
  });
  stacks.push(stack);
  const { app, repo, db } = stack;
  repo.upsertSource(source(sourceId, "p1", {
    connectionModes: ["pull"], endpointUrl: "http://127.0.0.1:7374",
  }));
  const token = await admin(app, "/admin/v1/console-tokens", {
    method: "POST", body: JSON.stringify({ project_id: "p1", name: "rollback" }),
  });
  const { secret } = await token.json() as { secret: string };
  function request(path: string, body: object) {
    return admin(app, "/console/v1/sources/src/" + path,
      { method: "POST", body: JSON.stringify(body) }, secret);
  }
  function observe(targetId: string, digest: string, generation: number) {
    repo.syncTargetFromHarness({
      sourceId, projectId: "p1", agentId: null, at,
      descriptor: {
        scope, target_id: targetId, binding_id: binding, kind: targetId === prompt ? "prompt" : "skill",
        locator: targetId, contract_version: "1", operations: [],
        capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        current_version: { binding_id: binding, digest, generation },
      },
    });
  }
  function deploy(targetId: string, digest: string, generation: number, restoreRef: string) {
    observe(targetId, digest, generation);
    expect(repo.markTargetVersionDeployed({
      sourceId, scope, targetId, at, candidateDigest: digest, appliedDigest: digest,
      harnessGeneration: generation, restoreRef, proofSha256: null,
    })?.status).toBe("deployed");
  }
  for (const id of [skill, section, prompt]) {
    observe(id, id === prompt ? "prompt-base" : "base", 1);
    deploy(id, id === prompt ? "prompt-now" : "now", 2, id === skill ? "saved" : "other-" + id);
  }
  const current = { binding_id: binding, digest: "now", generation: 2 };
  const rollback = (overrides: object = {}) => request("targets/rollback", {
    request_id: "rollback", binding_id: binding, expected_current: current,
    restore_ref: "saved", target_digest: "base", ...overrides,
  });
  const live = (id = skill) => repo.getTarget(sourceId, scope, id);
  const status = () => db.prepare("SELECT status FROM rsi_target_writes WHERE request_id = 'rollback'").get()?.status;
  return { rollback, rollbackTarget, rollbackSkills, request, repo, db, deploy, observe, current, live, status };
}

function receipt(req: TargetsRollbackRequest): WriteReceipt {
  return {
    request_id: req.request_id, binding_id: req.binding_id, previous_version: req.expected_current,
    applied_version: { binding_id: req.binding_id, digest: "base", generation: 3 },
    restore_ref: req.restore_ref, usage_evidence: [],
  };
}

describe("target rollback arbitration", () => {
  it("rejects conflicting binding IDs before reserving or sending a request", async () => {
    const { rollback, rollbackTarget, current, status } = await fixture();
    const invalid = await rollback({ expected_current: { ...current, binding_id: "different" } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(rollbackTarget).not.toHaveBeenCalled();
    expect(status()).toBeUndefined();
    expect((await rollback()).status).toBe(200);
  });

  it("releases a definite validation refusal but retains an ambiguous failure", async () => {
    const { rollback, rollbackTarget, status } = await fixture();
    rollbackTarget.mockRejectedValueOnce(new RsiError("invalid_request", "Bad input", { phase: "rollback" }));
    expect((await rollback()).status).toBe(400);
    expect(status()).toBe("rejected");
    rollbackTarget.mockRejectedValueOnce(new RsiError("source_unavailable", "Lost reply", { phase: "rollback" }));
    expect((await rollback({ request_id: "retry" })).status).toBe(503);
    expect((await rollback({ request_id: "different" })).status).toBe(409);
    expect((await rollback({ request_id: "retry" })).status).toBe(200);
  });

  it("updates sibling sections without touching a same-name Prompt", async () => {
    const { rollback, live, repo } = await fixture();
    const other = live(prompt);
    const versions = repo.listTargetVersions(sourceId, scope, prompt);
    expect((await rollback()).status).toBe(200);
    for (const id of [skill, section]) {
      expect(live(id)).toMatchObject({ liveGeneration: 3, liveAssetDigest: "base" });
      expect(repo.getTargetVersion(sourceId, scope, id, 1)?.status).toBe("rolled_back");
    }
    expect(live(prompt)).toEqual(other);
    expect(repo.listTargetVersions(sourceId, scope, prompt)).toEqual(versions);
  });

  it("returns only the rollback receipt matching the current binding and observed generation", async () => {
    const { rollback, observe, live, repo } = await fixture();
    expect(repo.lastRollbackReceipt(live()!)).toBeUndefined();
    expect((await rollback()).status).toBe(200);
    for (const id of [skill, section]) {
      expect(repo.lastRollbackReceipt(live(id)!)).toMatchObject({
        restore_ref: "saved", previous_version: {generation: 2}, applied_version: {digest: "base", generation: 3},
      });
    }
    expect(repo.lastRollbackReceipt({...live()!, kind:"prompt"})).toBeUndefined();
    expect(repo.lastRollbackReceipt({...live()!, projectId:"other"})).toBeUndefined();
    observe(section, "base", 5);
    expect(repo.lastRollbackReceipt(live()!)).toBeUndefined();
  });

  it("does not mark an unrelated baseline live for a newer section missing the restored bytes", async () => {
    const { rollback, observe, live, repo } = await fixture();
    const newer = "skill:shared#recent";
    observe(newer, "now", 2);
    expect((await rollback()).status).toBe(200);
    expect(live(newer)).toMatchObject({
      liveGeneration: 3, liveAssetDigest: "base", liveVersionNum: null, liveSyncState: "external_drift",
    });
    expect(repo.getTargetVersion(sourceId, scope, newer, "live")).toBeNull();
    observe(newer, "base", 3);
    expect(repo.getTargetVersion(sourceId, scope, newer, "live")?.assetDigest).toBe("base");
  });

  it("keeps the legacy rollback projection within the Skill kind", async () => {
    const { rollbackSkills, request, live } = await fixture();
    const other = live(prompt);
    rollbackSkills.mockResolvedValueOnce({
      restored: [binding], removed: [], current_hashes: { [binding]: "base" }, trust_state: "active",
    });
    const res = await request("skills/rollback", {
      backup_id: "legacy", expected_current_hashes: { [binding]: "now" },
    });
    expect(res.status).toBe(200);
    expect(live()).toMatchObject({ liveGeneration: 3, liveAssetDigest: "base" });
    expect(live(prompt)).toEqual(other);
  });

  it("cannot project a late duplicate receipt over a newer deployment", async () => {
    const { rollback, rollbackTarget, deploy, live, repo, status } = await fixture();
    let signalStarted!: () => void;
    let respond!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const release = new Promise<void>((resolve) => { respond = resolve; });
    rollbackTarget.mockImplementationOnce(async (_source, req) => {
      signalStarted();
      await release;
      return receipt(req);
    });
    const delayed = rollback();
    await started;
    try {
      expect((await rollback()).status).toBe(200);
      expect(status()).toBe("completed");
      expect(live()?.liveGeneration).toBe(3);
      deploy(skill, "newer", 4, "new-backup");
    } finally {
      respond();
    }
    expect((await delayed).status).toBe(200);
    expect(rollbackTarget).toHaveBeenCalledTimes(2);
    expect(live()).toMatchObject({ liveGeneration: 4, liveAssetDigest: "newer" });
    expect(repo.getTargetVersion(sourceId, scope, skill, "live")?.status).toBe("deployed");
    expect(repo.getTargetVersion(sourceId, scope, skill, 2)?.status).toBe("deployed");
  });

  it("records an unknown third-party restore point without guessing the asset kind", async () => {
    const { rollback, status, live } = await fixture();
    const before = [live(skill), live(section), live(prompt)];
    expect((await rollback({ restore_ref: "external" })).status).toBe(200);
    expect(status()).toBe("completed");
    expect([live(skill), live(section), live(prompt)]).toEqual(before);
  });

  it("keeps a newer observation even if it predates the first rollback response", async () => {
    const { rollback, rollbackTarget, deploy, live } = await fixture();
    const sibling = live(section);
    rollbackTarget.mockImplementationOnce(async (_source, req) => {
      deploy(skill, "newer", 4, "after");
      return receipt(req);
    });
    expect((await rollback()).status).toBe(200);
    expect(live()).toMatchObject({ liveGeneration: 4, liveAssetDigest: "newer" });
    expect(live(section)).toEqual(sibling);
  });

  it("rolls back receipt completion if the replica update fails, then replays safely", async () => {
    const { rollback, db, live, status } = await fixture();
    db.exec(`CREATE TRIGGER fail_replica BEFORE UPDATE ON rsi_targets
             BEGIN SELECT RAISE(ABORT, 'projection failed'); END`);
    expect((await rollback()).status).toBe(500);
    expect(status()).toBe("pending");
    expect(live()?.liveGeneration).toBe(2);
    db.exec("DROP TRIGGER fail_replica");
    expect((await rollback()).status).toBe(200);
    expect(status()).toBe("completed");
    expect(live()?.liveGeneration).toBe(3);
  });

  it("allows retrying an unresolved pending rollback with a different reason while rejecting target or restore_ref changes", async () => {
    const { rollback, rollbackTarget, current, db } = await fixture();
    rollbackTarget.mockRejectedValueOnce(new RsiError("source_unavailable", "Lost reply", { phase: "rollback" }));

    const first = await rollback({ request_id: "retry-reason", reason: "initial user note" });
    expect(first.status).toBe(503);
    expect(db.prepare("SELECT status FROM rsi_target_writes WHERE request_id = 'retry-reason'").get())
      .toEqual({ status: "pending" });

    const changedRestoreRef = await rollback({
      request_id: "retry-reason",
      restore_ref: "different-backup",
      reason: "initial user note",
    });
    expect(changedRestoreRef.status).toBe(409);
    expect(await changedRestoreRef.json()).toMatchObject({ error: { code: "request_id_conflict" } });

    const changedBinding = await rollback({
      request_id: "retry-reason",
      binding_id: "other-skill",
      expected_current: { ...current, binding_id: "other-skill" },
      reason: "initial user note",
    });
    expect(changedBinding.status).toBe(409);
    expect(await changedBinding.json()).toMatchObject({ error: { code: "request_id_conflict" } });

    const retried = await rollback({ request_id: "retry-reason", reason: "edited retry note" });
    expect(retried.status).toBe(200);
    expect(rollbackTarget).toHaveBeenCalledTimes(2);
    expect(rollbackTarget.mock.calls[0]?.[1].reason).toBe("initial user note");
    expect(rollbackTarget.mock.calls[1]?.[1].reason).toBe("initial user note");
    expect(db.prepare("SELECT status FROM rsi_target_writes WHERE request_id = 'retry-reason'").get())
      .toEqual({ status: "completed" });

    // Replaying the completed request_id with yet another reason returns the stored receipt cleanly.
    const replayed = await rollback({ request_id: "retry-reason", reason: "third note" });
    expect(replayed.status).toBe(200);
    expect(rollbackTarget).toHaveBeenCalledTimes(2);
  });

  it("derives the same deterministic rollback request_id when reason changes and request_id is omitted", async () => {
    const { rollback, rollbackTarget } = await fixture();
    rollbackTarget.mockRejectedValueOnce(new RsiError("source_unavailable", "Lost reply", { phase: "rollback" }));

    const first = await rollback({ request_id: undefined, reason: "first attempt" });
    expect(first.status).toBe(503);

    const retried = await rollback({ request_id: undefined, reason: "second attempt" });
    expect(retried.status).toBe(200);
    expect(rollbackTarget).toHaveBeenCalledTimes(2);
    expect(rollbackTarget.mock.calls[0]?.[1].request_id).toBe(rollbackTarget.mock.calls[1]?.[1].request_id);
  });
});
