import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyTargetChange, computePromptAssetSha256, computeSkillBundleSha256, generateProofKeyPair, signManualApproval, signPublishGrant, signTargetProof,
  type BindingVersion, type TargetChange, type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import {
  controlCredential, createAdapterApp, createSkillEngine, createTargetEngine,
  FULL_VISIBILITY, openAdapterDatabase, resolveConfig,
} from "../src/index.js";
import { assetSlot, claimCoordinator } from "../src/asset-locks.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { withSkillLocks } from "../src/skills/engine.js";

const { operations } = createRequire(import.meta.url)("@prismshadow/rsi-protocol/http-v1.json");
const sourceId = "source-demo";
const agentId = "agent-demo";
const scope = "default";
const loop = "loop:retry.max_attempts";
const skill = "skill:review#verify";
const wholeSkill = "skill:review";
const prompt = "prompt:review#verify";
const initial = "---\nname: review\n---\n\n## Verify\nOld rule.\n\n## Style\nWrite clearly.\n";
const expires = "2026-12-10T00:00:00.000Z";
const verifier = generateProofKeyPair();
const publisher = generateProofKeyPair();
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of cleanups.splice(0).reverse()) dispose();
});

function setup(fallback = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rsi-arbitration-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, fallback ? ".codex" : "home");
  const stateDir = path.join(root, "state");
  const skills = path.join(codexHome, "skills");
  const skillFile = path.join(skills, "review", "SKILL.md");
  const loopFile = path.join(codexHome, "loop.json");
  mkdirSync(path.dirname(skillFile), { recursive: true });
  mkdirSync(path.join(codexHome, "prompts"), { recursive: true });
  writeFileSync(skillFile, initial);
  writeFileSync(path.join(codexHome, "prompts", "review.md"), "## Verify\nOld prompt.\n");
  let clock = "2026-12-09T00:00:00.000Z";
  function open(dir = stateDir) {
    const db = openAdapterDatabase(dir);
    cleanups.push(() => db.close());
    const config = resolveConfig({ driver: "codex", codexHome, stateDir: dir, sourceId, agentId });
    const driver = new CodexDriver({ db, config, evalAvailable: false });
    const options = {
      db, driver, stateDir: dir, sourceId, defaultAgentId: agentId, strictWrites: true,
      now: () => new Date(clock),
      trustedVerifierKeys: { verifier: verifier.publicKeyPem },
      trustedPublisherKeys: { publisher: publisher.publicKeyPem },
    };
    const targets = createTargetEngine(options);
    return { db, driver, config, targets, options };
  }
  const current = open();
  const pull = (target_id = loop) => current.targets.pull({ target_id, agent_id: agentId, scope });
  return {
    ...current, root, stateDir, open, pull, skills, skillFile, loopFile,
    setClock(value: string) { clock = value; },
  };
}

function grant(action: "push" | "rollback", id: string, base: BindingVersion, digest: string) {
  return signPublishGrant({
    grant_id: id, action, source_id: sourceId, agent_id: agentId, scope,
    binding_id: base.binding_id, expected_current: base, target_digest: digest, expires_at: expires,
  }, { key_id: "publisher", privateKey: publisher.privateKeyPem });
}

function directoryChange(): TargetChange {
  const files = [
    { rel_path: "SKILL.md", encoding: "utf8", content: initial.replace("Old rule.", "Check the output.") },
    { rel_path: "guide.md", encoding: "utf8", content: "Additional guidance.\n" },
  ];
  const content_sha256 = computeSkillBundleSha256(files.map(file => ({ rel_path: file.rel_path, bytes: Buffer.from(file.content) })));
  return { operation: "bind_artifact", value: { name: "review", kind: "skill", files, content_sha256 } };
}

async function request(f: ReturnType<typeof setup>, id: string, target = loop, value?: unknown) {
  const pulled = await f.pull(target);
  const base = pulled.binding_version;
  const change: TargetChange = target === loop
    ? { operation: "set_parameter", value: value ?? 6 }
    : target === wholeSkill ? directoryChange() : { operation: "replace_text", value: value ?? "Check the output." };
  const digest = applyTargetChange(pulled.asset, target, change, pulled.target.operations[0]).digest;
  const candidate = { binding_id: base.binding_id, target_id: target, base, change, candidate_digest: digest };
  const verification = signTargetProof({
    issuer: "rsi-verifier", source_id: sourceId, agent_id: agentId, scope,
    target_id: target, binding_id: base.binding_id, contract_version: "1", base, candidate_digest: digest,
    benchmark_digest: "b".repeat(64), environment_digest: "c".repeat(64), gate_digest: "d".repeat(64),
    baseline_run_ids: ["baseline"], candidate_run_ids: ["candidate"], verdict: "pass", expires_at: expires,
  }, { key_id: "verifier", privateKey: verifier.privateKeyPem });
  return {
    agent_id: agentId, scope, request_id: id, candidate, verification,
    grant_ref: grant("push", `grant-${id}`, base, digest),
  };
}

function restore(receipt: WriteReceipt, id: string, current = receipt.applied_version) {
  return {
    request_id: id, agent_id: agentId, scope, binding_id: receipt.binding_id, expected_current: current,
    reason: "Restore the verified prior state.", restore_ref: receipt.restore_ref,
    grant_ref: grant("rollback", `grant-${id}`, current, receipt.previous_version.digest),
  };
}

describe("strict target writes", () => {
  function manual(input: Awaited<ReturnType<typeof request>>) {
    const { target_id, binding_id, base, candidate_digest } = input.candidate;
    const verification = signManualApproval({
      issuer: "rsi-server", source_id: sourceId, agent_id: agentId, scope,
      target_id, binding_id, base, candidate_digest, request_id: input.request_id,
      confirmation_sha256: "a".repeat(64), expires_at: expires,
    }, { key_id: "verifier", privateKey: verifier.privateKeyPem });
    return { ...input, verification };
  }

  it.each([wholeSkill, skill])("backs up, applies and rolls back a manually approved %s edit", async target => {
    const f = setup();
    expect(f.targets.extensionInfo().proof_formats).toContain("manual-skill/1");
    const body = manual(await request(f, "approved", target));
    const receipt = await f.targets.push(body);
    expect(readFileSync(f.skillFile, "utf8")).toContain("Check the output.");
    expect(receipt.applied_version.digest).toBe(body.candidate.candidate_digest);
    expect(await f.targets.push(body)).toEqual(receipt);
    expect(existsSync(path.join(f.stateDir, "target-backups", receipt.restore_ref + ".json"))).toBe(true);
    await f.targets.rollback(restore(receipt, "undo"));
    expect(readFileSync(f.skillFile, "utf8")).toBe(initial);
  });

  it("requires two distinct trusted signatures for manual writes even on non-strict adapters", async () => {
    const f = setup();
    const weak = { ...f.options, strictWrites: false, requirePublishGrant: false, requireProofSignature: false };
    const targets = createTargetEngine(weak);
    const input = await request(f, "confirm", skill);
    const body = manual(input);
    const shared = { publisher: verifier.publicKeyBase64Url };
    const sameKey = createTargetEngine({ ...weak, trustedPublisherKeys: shared });
    expect(sameKey.extensionInfo().proof_formats).not.toContain("manual-skill/1");
    await expect(sameKey.push(body)).rejects.toMatchObject({ code: "target_write_denied" });
    const aliased = createTargetEngine({
      ...weak, trustedPublisherKeys: { ...shared, other: publisher.publicKeyPem },
    });
    const sameSigner = signPublishGrant(body.grant_ref, { key_id: "publisher", privateKey: verifier.privateKeyPem });
    await expect(aliased.push({ ...body, grant_ref: sameSigner })).rejects.toMatchObject({ code: "verification_gate_failed" });
    const noKeys = createTargetEngine({ ...weak, trustedVerifierKeys: {} });
    expect(noKeys.extensionInfo().proof_formats).not.toContain("manual-skill/1");
    await expect(noKeys.push(body)).rejects.toMatchObject({ code: "target_write_denied" });
    for (const item of [
      { ...body, grant_ref: undefined }, { ...body, request_id: "other" },
      { ...body, grant_ref: { ...body.grant_ref, grant_id: "changed" } },
      { ...body, verification: { ...body.verification, digest: "0".repeat(64) } },
    ]) await expect(targets.push(item)).rejects.toMatchObject({ code: "verification_gate_failed" });
    await expect(targets.push(manual(await request(f, "prompt", prompt)))).rejects.toMatchObject({ code: "verification_gate_failed" });
    expect(readFileSync(f.skillFile, "utf8")).toBe(initial);
    await targets.push(body);
    await expect(targets.push(manual({ ...input, request_id: "reused" })))
      .rejects.toMatchObject({ details: { detail_reason: "grant_already_consumed" } });
  });

  it("preserves discovery and reads, gates each write path and rejects legacy-only authority", async () => {
    const f = setup();
    expect(f.targets.extensionInfo().strict_writes).toBe(true);
    expect(createTargetEngine({ ...f.options, strictWrites: false }).extensionInfo()).not.toHaveProperty("strict_writes");
    expect(resolveConfig({}, { RSI_ADAPTER_STRICT_WRITES: "true" }).strictWrites).toBe(true);
    expect(() => resolveConfig({}, { RSI_ADAPTER_STRICT_WRITES: "x" })).toThrow();
    const targets = createTargetEngine({ ...f.options, trustedVerifierKeys: {}, trustedPublisherKeys: {} });
    expect((await targets.pull({ target_id: loop })).target.capabilities)
      .toMatchObject({ publish: false, rollback: false, observe: true });
    await expect(targets.push({})).rejects.toMatchObject({ code: "target_write_denied" });
    await expect(targets.rollback({})).rejects.toMatchObject({ code: "target_write_denied" });
    const legacy = createSkillEngine({
      db: f.db, sourceId, harnessType: "codex", stateDir: f.stateDir, strictWrites: true,
    });
    await expect(legacy.push(f.skills, agentId, {})).rejects.toMatchObject({ code: "target_write_denied" });
    await expect(legacy.rollback({}, async () => f.skills, agentId)).rejects.toMatchObject({
      code: "target_write_denied",
    });
    const app = createAdapterApp({
      db: f.db, driver: f.driver, engine: legacy, targets: f.targets, sourceId, agentId,
      connectionModes: ["pull"], accessLevel: "white_box", defaultVisibility: FULL_VISIBILITY,
      tokens: [controlCredential("legacy", ["control:read", "skills:write"])],
    });
    const headers = { authorization: "Bearer legacy", "content-type": "application/json" };
    const info = await app.request("/v1/info", { headers });
    expect((await info.json() as { capabilities: { skills: unknown } }).capabilities.skills)
      .toMatchObject({ push: false, rollback: false, writable: false, pull: true });
    for (const op of ["targets.push", "targets.rollback", "skills.push", "skills.rollback"]) {
      const response = await app.request(operations[op].path, { headers, method: "POST", body: "{}" });
      expect(response.status, op).toBe(403);
    }
    await expect(f.targets.pull({ target_id: loop, agent_id: "other" }))
      .rejects.toMatchObject({ code: "target_write_denied" });
  });

  it("rejects missing or mismatched authority, tampered candidates and expired credentials", async () => {
    const f = setup();
    const body = await request(f, "auth");
    const denied = { code: "verification_gate_failed" };
    for (const invalid of [
      { ...body, grant_ref: undefined },
      { ...body, grant_ref: { ...body.grant_ref, action: "rollback" } },
      { ...body, candidate: { ...body.candidate, change: { operation: "set_parameter", value: 7 } } },
    ]) await expect(f.targets.push(invalid)).rejects.toMatchObject(denied);
    for (const override of [
      { trustedPublisherKeys: { publisher: verifier.publicKeyPem } },
      { trustedVerifierKeys: { verifier: publisher.publicKeyPem } },
    ]) {
      await expect(createTargetEngine({ ...f.options, ...override }).push(body)).rejects.toMatchObject(denied);
    }
    f.setClock("2026-12-11T00:00:00.000Z");
    await expect(f.targets.push(body)).rejects.toMatchObject({ code: "ref_expired" });
    expect(existsSync(f.loopFile)).toBe(false);
    expect((await f.pull()).binding_version).toEqual(body.candidate.base);
    expect(f.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
  });

  it("stores previews separately and consumes one grant exactly once across idempotent replays", async () => {
    const f = setup();
    const body = await request(f, "deploy");
    const preview = { ...body, dry_run: true };
    const result = await f.targets.push(preview);
    expect(result.restore_ref).toBe("dry_run");
    expect(await f.targets.push(preview)).toEqual(result);
    expect(f.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
    expect(existsSync(path.join(f.stateDir, "target-backups"))).toBe(false);
    expect(existsSync(f.loopFile)).toBe(false);
    await expect(f.targets.push(body)).rejects.toMatchObject({ code: "request_id_conflict" });
    const actual = { ...body, request_id: "real" };
    const [first, second] = await Promise.all([f.targets.push(actual), f.targets.push(actual)]);
    expect(first).toEqual(second);
    expect(first.applied_version.generation).toBe(2);
    expect(f.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)?.requestId).toBe("real");
    for (const modified of [
      { ...actual, dry_run: true },
      { ...actual, grant_ref: { ...actual.grant_ref, grant_id: "other" } },
      { ...actual, verification: { ...actual.verification, digest: "0".repeat(64) } },
    ]) await expect(f.targets.push(modified)).rejects.toMatchObject({ code: "request_id_conflict" });
    const rb = restore(first, "rb");
    await expect(f.targets.rollback({ ...rb, grant_ref: body.grant_ref }))
      .rejects.toMatchObject({ code: "verification_gate_failed" });
    const rolled = await f.targets.rollback(rb);
    expect(await f.targets.rollback(rb)).toEqual(rolled);
    await expect(f.targets.rollback({ ...rb, reason: "another reason" }))
      .rejects.toMatchObject({ code: "request_id_conflict" });
    const same = await f.targets.rollback(restore(first, "same", rolled.applied_version));
    expect(same.applied_version).toEqual({ ...body.candidate.base, generation: 4 });
    f.setClock("2026-12-11T00:00:00.000Z");
    expect(await f.targets.push(actual)).toEqual(first);
  });
});

describe("physical asset arbitration", () => {
  it("separates same-name kinds and shares a version across agents, aliases and sections", async () => {
    const f = setup();
    const body = await request(f, "update", skill);
    expect((await f.pull(prompt)).binding_version.generation).toBe(1);
    expect((await f.pull(skill)).binding_version.generation).toBe(1);
    const alias = path.join(f.root, "alias");
    symlinkSync(f.skills, alias, process.platform === "win32" ? "junction" : "dir");
    const other = createTargetEngine({ ...f.options, defaultAgentId: "other" });
    const aliasClosure = vi.spyOn(f.driver, "resolveTargetRoots");
    aliasClosure.mockResolvedValueOnce({ skillsDir: alias }).mockResolvedValueOnce({ skillsDir: alias });
    expect((await other.pull({ target_id: skill })).binding_version).toEqual(body.candidate.base);
    aliasClosure.mockRestore();
    const result = await f.targets.push(body);
    expect((await other.pull({ target_id: "skill:review#style" })).binding_version)
      .toEqual(result.applied_version);
    expect((await f.pull(prompt)).binding_version.generation).toBe(1);
    writeFileSync(f.skillFile, initial);
    expect((await f.pull(skill)).binding_version.generation).toBe(3);
    expect((await f.pull(skill)).binding_version.generation).toBe(3);
  });

  it("serializes legacy and Target writes, then refuses a stale baseline", async () => {
    const f = setup();
    const body = await request(f, "locked", skill);
    let write!: Promise<WriteReceipt>;
    await withSkillLocks(f.stateDir, f.skills, ["review"], "push", async () => {
      write = f.targets.push(body);
      await delay(40);
      expect(f.db.targets.getReceipt(sourceId, agentId, scope, body.request_id)).toBeNull();
      writeFileSync(f.skillFile, initial.replace("Old rule.", "Another writer."));
    });
    await expect(write).rejects.toMatchObject({ code: "binding_conflict" });
    expect(readFileSync(f.skillFile, "utf8")).toContain("Another writer.");
    expect((await f.pull(skill)).binding_version.generation).toBe(2);
  });

  it("commits exactly one competing publication or rollback from a shared base", async () => {
    const f = setup();
    const peer = f.open();
    const first = await f.targets.push(await request(f, "first", skill));
    const next = await request(f, "second", skill, "Check a different rule.");
    const rollback = restore(first, "undo");
    expect(next.candidate.base).toEqual(rollback.expected_current);

    const [push, undo] = await Promise.allSettled([
      f.targets.push(next),
      peer.targets.rollback(rollback),
    ]);
    const published = push.status === "fulfilled";
    const winner = published ? push : undo;
    const loser = published ? undo : push;
    const accepted = published ? next : rollback;
    const rejected = published ? rollback : next;
    expect(loser).toMatchObject({ status: "rejected", reason: { code: "binding_conflict" } });
    const version = {
      binding_id: first.binding_id,
      digest: published ? next.candidate.candidate_digest : first.previous_version.digest,
      generation: first.applied_version.generation + 1,
    };
    expect(winner).toMatchObject({
      status: "fulfilled", value: { request_id: accepted.request_id, applied_version: version },
    });
    expect((await f.pull(skill)).binding_version).toEqual(version);
    expect(f.db.targets.getConsumedGrant(sourceId, accepted.grant_ref.grant_id)?.requestId)
      .toBe(accepted.request_id);
    expect(peer.db.targets.getConsumedGrant(sourceId, rejected.grant_ref.grant_id)).toBeNull();
    expect(f.db.targets.getReceipt(sourceId, agentId, scope, rejected.request_id)).toBeNull();
    expect(peer.db.targets.listPendingReceipts({ sourceId })).toEqual([]);
    const content = readFileSync(f.skillFile, "utf8");
    if (published) expect(content).toContain("Check a different rule.");
    else expect(content).toBe(initial);
  });

  it.runIf(process.platform === "win32")("uses the same Skill lock through a long state path and its short alias", async () => {
    const f = setup();
    const state = path.join(f.root, "workspace-".repeat(18));
    const alias = path.join(f.root, "short");
    const id = assetSlot("skill", f.skills, "review").id;
    const file = path.join("locks", `${id}.sqlite`);
    expect(path.join(state, file).length).toBeGreaterThan(260);
    mkdirSync(path.join(state, "locks"), { recursive: true });
    symlinkSync(state, alias, "junction");
    const legacy = new DatabaseSync(path.join(alias, file));
    try {
      await withSkillLocks(state, f.skills, ["review"], "push", async () => {
        expect(() => legacy.exec("BEGIN EXCLUSIVE")).toThrow(expect.objectContaining({ errcode: 5 }));
      });
      legacy.exec("BEGIN EXCLUSIVE");
      legacy.exec("ROLLBACK");
    } finally {
      legacy.close();
    }
  });

  it("blocks another process until the Skill lock is released", async () => {
    const f = setup();
    const body = await request(f, "cross-process", skill);
    const entry = new URL("../src/skills/engine.ts", import.meta.url).href;
    const script = `
      import { withSkillLocks } from ${JSON.stringify(entry)};
      await withSkillLocks(process.argv[1], process.argv[2], ["review"], "push", async () => {
        process.stdout.write("locked");
        await new Promise(resolve => process.stdin.once("data", resolve));
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script,
      f.stateDir, f.skills], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      const closed = once(child, "exit");
      const ready = await Promise.race([once(child.stdout, "data"), closed]);
      expect(String(ready[0])).toBe("locked");
      const write = f.targets.push(body);
      expect(await Promise.race([write.then(() => "early"), delay(80, "waiting")])).toBe("waiting");
      child.stdin.end("release");
      expect((await closed)[0]).toBe(0);
      expect((await write).applied_version.generation).toBe(2);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }, 20_000);

  it("upgrades a hostname owner to the persistent coordinator and still denies other state directories", async () => {
    const f = setup();
    const slot = assetSlot("skill", f.skills, "review");
    const staging = path.join(slot.root, ".rsi-staging");
    mkdirSync(staging);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const marker = path.join(staging, ".owner-" + hash("skill\0review"));
    const owner = (id: string) => hash([id, realpathSync.native(f.stateDir), slot.id].join("\0"));
    writeFileSync(marker, owner(os.hostname()));
    const other = assetSlot("skill", f.skills, "other");
    await Promise.all([slot, other].map((asset) => claimCoordinator(f.stateDir, asset, "push")));
    const id = readFileSync(path.join(f.stateDir, ".coordinator-id"), "utf8");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(readFileSync(marker, "utf8")).toBe(owner(id));
    await claimCoordinator(f.stateDir, slot, "rollback");
    await claimCoordinator(f.stateDir, other, "rollback");
    await expect(claimCoordinator(path.join(f.root, "other-state"), slot, "push"))
      .rejects.toMatchObject({ code: "target_write_denied" });
  });

  it("denies a second state directory claiming the same asset", async () => {
    const f = setup();
    await f.targets.push(await request(f, "one"));
    const next = await request(f, "two", loop, 8);
    const second = f.open(path.join(f.root, "other-state"));
    const base = (await second.targets.pull({ target_id: loop })).binding_version;
    const rebased = { ...next.candidate, base };
    const verification = signTargetProof({ ...next.verification.proof, base }, {
      key_id: "verifier", privateKey: verifier.privateKeyPem,
    });
    await expect(second.targets.push({
      ...next, candidate: rebased, verification, grant_ref: grant("push", "second", base, rebased.candidate_digest),
    })).rejects.toMatchObject({ code: "target_write_denied" });
    expect((await f.pull()).target_value).toBe(6);
  });

  it("fences overwritten Skill history behind a same-name legacy Prompt", async () => {
    const f = setup();
    const dir = path.join(f.root, "mixed");
    f.open(dir).db.close();
    const sql = new DatabaseSync(path.join(dir, "state.db"));
    try {
      const add = sql.prepare("INSERT OR REPLACE INTO target_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (let n = 1; n <= 8; n++) {
        const digest = (await f.pull(n % 2 ? skill : prompt)).binding_version.digest;
        add.run(sourceId, agentId, scope, "review", n % 2 ? "skill" : "prompt", digest, n, expires);
      }
      expect(sql.prepare("SELECT kind, generation FROM target_bindings").all())
        .toEqual([{ kind: "prompt", generation: 8 }]);
    } finally {
      sql.close();
    }
    const migrated = f.open(dir);
    for (const target_id of [skill, prompt, skill]) {
      expect((await migrated.targets.pull({ target_id })).binding_version.generation)
        .toBe(target_id === skill ? 9 : 8);
    }
  });

  it("rejects case aliases even while a Skill is parked", async () => {
    const f = setup();
    const insensitive = existsSync(path.join(f.skills, "Review"));
    const exact = assetSlot("skill", f.skills, "review");
    const alias = () => assetSlot("skill", f.skills, "Review");
    if (insensitive) expect(alias).toThrow(/exact physical/);
    else expect(alias().id).not.toBe(exact.id);
    await claimCoordinator(f.stateDir, exact, "push");
    renameSync(path.join(f.skills, "review"), path.join(f.root, "parked"));
    expect(assetSlot("skill", f.skills, "review")).toEqual(exact);
    if (insensitive) expect(alias).toThrow(/exact physical/);
    else await claimCoordinator(f.stateDir, alias(), "push");
  });

  it("migrates a unique legacy generation and fences ambiguous agent histories above their maximum", async () => {
    const f = setup();
    const digest = (await f.pull(skill)).binding_version.digest;
    for (const ambiguous of [false, true]) {
      const dir = path.join(f.root, ambiguous ? "shared" : "single");
      f.open(dir).db.close();
      const sql = new DatabaseSync(path.join(dir, "state.db"));
      try {
        const add = sql.prepare("INSERT INTO target_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
        add.run(sourceId, agentId, scope, "review", "skill", digest, 7, expires);
        if (ambiguous) add.run(sourceId, "other", scope, "review", "skill", digest, 13, expires);
      } finally {
        sql.close();
      }
      const migrated = f.open(dir);
      const version = (await migrated.targets.pull({ target_id: skill })).binding_version;
      expect(version.generation).toBe(ambiguous ? 14 : 7);
      expect((await migrated.targets.pull({ target_id: skill })).binding_version).toEqual(version);
    }
  });
});

describe("target backup integrity and crash reconciliation", () => {
  it.each(["applied", "previous", "unchanged", "drift"])("reconciles a v1 pending receipt with %s bytes", async (disk) => {
    const f = setup();
    const dir = path.join(f.root, "home", "prompts");
    const file = path.join(dir, "review.md");
    const original = readFileSync(file, "utf8");
    const next = disk === "unchanged" ? original : "## Verify\nNew prompt.\n";
    const previous = { binding_id: "review", digest: computePromptAssetSha256(original), generation: 7 };
    const applied = { ...previous, digest: computePromptAssetSha256(next), generation: next === original ? 7 : 8 };
    const intent = { synthesizedAsset: { kind: "prompt" }, grantId: "legacy-grant" };
    const competing = disk === "unchanged" ? await request(f, "competing", prompt) : undefined;
    const state = path.join(f.root, "legacy-state");
    f.open(state).db.close();
    const sql = new DatabaseSync(path.join(state, "state.db"));
    try {
      sql.prepare("INSERT INTO target_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(sourceId, agentId, scope, "review", "prompt", previous.digest, previous.generation, expires);
      sql.prepare(`INSERT INTO target_write_receipts
        (source_id, agent_id, scope, request_id, action, status, payload_sha256, binding_id,
         previous_version_json, applied_version_json, restore_ref, intent_json, created_at, updated_at)
        VALUES (?, ?, ?, 'legacy', 'push', 'pending', 'hash', 'review', ?, ?, 'saved', ?, ?, ?)`)
        .run(sourceId, agentId, scope, JSON.stringify(previous), JSON.stringify(applied), JSON.stringify(intent), expires, expires);
    } finally {
      sql.close();
    }
    writeFileSync(file, disk === "drift" ? "## Verify\nThird state.\n" : disk === "previous" ? original : next);
    const { targets, db } = f.open(state);
    const receipt = () => db.targets.getReceipt(sourceId, agentId, scope, "legacy");
    expect(receipt()).toMatchObject({ assetId: null, payloadVersion: 1 });
    if (disk === "drift") {
      expect((await targets.reconcile()).unresolved).toEqual(["legacy"]);
      await expect(targets.pull({ target_id: prompt })).rejects.toMatchObject({ code: "source_unavailable" });
      writeFileSync(file, next);
    }
    const aborted = disk === "previous";
    const status = aborted ? "aborted" : "completed";
    if (competing) {
      // The writer must recover the pending intent before checking its own stale base.
      await expect(targets.push(competing)).rejects.toMatchObject({ code: "binding_conflict" });
    } else {
      expect((await targets.reconcile())[status]).toEqual(["legacy"]);
    }
    expect(receipt()).toMatchObject({ status, assetId: assetSlot("prompt", dir, "review.md").id });
    expect(db.targets.getConsumedGrant(sourceId, intent.grantId)?.requestId).toBe(aborted ? undefined : "legacy");
    expect((await targets.pull({ target_id: prompt })).binding_version).toEqual(aborted ? previous : applied);
    expect(db.targets.listPendingReceipts({ sourceId })).toEqual([]);
  });

  it.each([skill, prompt, loop])("verifies the complete backup before restoring %s", async (target) => {
    const f = setup();
    const body = await request(f, "deploy", target);
    const receipt = await f.targets.push(body);
    const rb = restore(receipt, "restore");
    const backup = path.join(f.stateDir, "target-backups", receipt.restore_ref + ".json");
    const original = readFileSync(backup, "utf8");
    const altered = JSON.parse(original);
    altered.asset.body = "damaged";
    writeFileSync(backup, JSON.stringify(altered));
    await expect(f.targets.rollback(rb)).rejects.toMatchObject({ code: "rollback_failed" });
    expect((await f.pull(target)).binding_version).toEqual(receipt.applied_version);
    expect(f.db.targets.getConsumedGrant(sourceId, rb.grant_ref.grant_id)).toBeNull();
    writeFileSync(backup, original);
    await expect(f.targets.rollback({ ...rb, restore_ref: "trst_" + "0".repeat(24) }))
      .rejects.toMatchObject({ code: "backup_not_found" });
    const reverted = await f.targets.rollback(rb);
    expect(reverted.applied_version).toEqual({ ...body.candidate.base, generation: 3 });
  });

  async function interrupt(f: ReturnType<typeof setup>, target: string, beforeRename = false) {
    const body = await request(f, "interrupted", target);
    if (beforeRename) {
      const read = f.db.targets.getReceipt.bind(f.db.targets);
      vi.spyOn(f.db.targets, "getReceipt").mockImplementation((...args) => {
        const row = read(...args);
        if (row?.status === "pending") throw new Error("simulated database outage");
        return row;
      });
    } else {
      vi.spyOn(f.db.targets, "commitWriteReceipt").mockImplementationOnce(() => {
        throw new Error("simulated database outage");
      });
    }
    await expect(f.targets.push(body)).rejects.toThrow("simulated database outage");
    const [pending] = f.db.targets.listPendingReceipts({ sourceId });
    expect(pending?.status).toBe("pending");
    expect(f.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
    f.db.close();
    return { body, pending: pending! };
  }

  it.each(["alternate", "vault", "redirect"])("recovers the original %s Skill slot only", async (mode) => {
    const f = setup(true);
    const alternate = path.join(f.root, ".agents", "skills");
    const root = mode === "alternate" ? alternate : path.join(f.root, "vault");
    const live = path.join(root, "review");
    const link = path.join(alternate, "review");
    mkdirSync(alternate, { recursive: true });
    mkdirSync(root, { recursive: true });
    renameSync(path.join(f.skills, "review"), live);
    if (root !== alternate) symlinkSync(live, link, "dir");
    const { body, pending } = await interrupt(f, wholeSkill);
    const { stageId } = JSON.parse(pending.intentJson!);
    renameSync(live, path.join(root, ".rsi-staging", stageId, "next", "review"));
    const restarted = f.open();
    if (mode === "redirect") {
      rmSync(link);
      symlinkSync(path.join(f.root, "other", "review"), link, "dir");
      expect((await restarted.targets.reconcile()).unresolved).toEqual([body.request_id]);
      expect(existsSync(path.join(f.root, "other"))).toBe(false);
      rmSync(link);
      symlinkSync(live, link, "dir");
    }
    expect((await restarted.targets.reconcile()).aborted).toEqual([body.request_id]);
    expect(readFileSync(path.join(live, "SKILL.md"), "utf8")).toBe(initial);
    expect(existsSync(f.skillFile)).toBe(false);
    expect((await restarted.targets.push(body)).applied_version.generation).toBe(2);
  });

  it("arbitrates startup recovery and a competing write after a lost commit", async () => {
    const f = setup();
    const stale = await request(f, "competing", skill, "Do not overwrite the recovered skill.");
    const { body, pending } = await interrupt(f, skill);
    const recovery = f.open();
    const writer = f.open();
    // Either startup or the writer's own reconciliation may finalize the pending intent.
    const [restart, write] = await Promise.allSettled([
      recovery.targets.reconcile(),
      writer.targets.push(stale),
    ]);
    expect(restart).toMatchObject({ status: "fulfilled", value: { aborted: [] } });
    if (restart.status === "fulfilled") expect(restart.value.unresolved).toBeUndefined();
    expect(write).toMatchObject({ status: "rejected", reason: { code: "binding_conflict" } });
    expect(writer.db.targets.listPendingReceipts({ sourceId })).toEqual([]);
    expect(recovery.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)?.requestId)
      .toBe(body.request_id);
    expect(writer.db.targets.getConsumedGrant(sourceId, stale.grant_ref.grant_id)).toBeNull();
    expect(writer.db.targets.getReceipt(sourceId, agentId, scope, stale.request_id)).toBeNull();
    const replay = await writer.targets.push(body);
    expect(replay.restore_ref).toBe(pending.restoreRef);
    expect(replay.applied_version).toEqual({
      binding_id: body.candidate.binding_id, digest: body.candidate.candidate_digest,
      generation: stale.candidate.base.generation + 1,
    });
    expect((await recovery.targets.pull({ target_id: skill })).binding_version).toEqual(replay.applied_version);
    expect(readFileSync(f.skillFile, "utf8")).toContain("Check the output.");
  });

  it("finishes the database transaction exactly once after the rename", async () => {
    const f = setup();
    const { body, pending } = await interrupt(f, skill);
    const restarted = f.open();
    expect((await restarted.targets.reconcile()).completed).toEqual([body.request_id]);
    expect((await restarted.targets.reconcile()).completed).toEqual([]);
    const replay = await restarted.targets.push(body);
    expect(replay.applied_version).toEqual(pending.appliedVersion);
    expect(replay.restore_ref).toBe(pending.restoreRef);
    expect(restarted.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)?.requestId)
      .toBe(body.request_id);
    const rb = restore(replay, "crash-rollback");
    vi.spyOn(restarted.db.targets, "commitWriteReceipt").mockImplementationOnce(() => {
      throw new Error("lost rollback response");
    });
    await expect(restarted.targets.rollback(rb)).rejects.toThrow("lost rollback response");
    restarted.db.close();
    const recovered = f.open();
    expect((await recovered.targets.rollback(rb)).applied_version.generation).toBe(3);
    expect(readFileSync(f.skillFile, "utf8")).toBe(initial);
  });

  it("aborts a single-file write before rename and allows an authorized retry", async () => {
    const f = setup();
    const { body, pending } = await interrupt(f, skill, true);
    const { stageId } = JSON.parse(pending.intentJson!);
    const stage = path.join(f.skills, ".rsi-staging", stageId);
    expect(readFileSync(path.join(stage, "next", "review", "SKILL.md"), "utf8")).toContain("Check the output.");
    expect(existsSync(path.join(stage, "previous"))).toBe(false);
    const restarted = f.open();
    expect((await restarted.targets.reconcile()).aborted).toEqual([body.request_id]);
    expect(readFileSync(f.skillFile, "utf8")).toBe(initial);
    expect(restarted.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
    expect((await restarted.targets.push(body)).applied_version.generation).toBe(2);
  });

  it.each(["drift", "external revert", "missing backup", "damaged backup", "tampered stage", "lost stage"])(
    "preserves ambiguous single-file evidence after %s", async failure => {
      const f = setup();
      const { body, pending } = await interrupt(f, skill, failure.endsWith("stage"));
      const { stageId } = JSON.parse(pending.intentJson!);
      const stage = path.join(f.skills, ".rsi-staging", stageId);
      const staged = path.join(stage, "next", "review", "SKILL.md");
      const backup = path.join(f.stateDir, "target-backups", pending.restoreRef + ".json");
      if (failure === "drift") writeFileSync(f.skillFile, initial + "External edit.");
      if (failure === "external revert") writeFileSync(f.skillFile, initial);
      if (failure === "missing backup") rmSync(backup);
      if (failure === "damaged backup") writeFileSync(backup, "{}");
      if (failure === "tampered stage") writeFileSync(staged, initial);
      if (failure === "lost stage") rmSync(staged);
      const before = readFileSync(f.skillFile, "utf8");
      const restarted = f.open();
      expect((await restarted.targets.reconcile()).unresolved).toEqual([body.request_id]);
      expect(restarted.db.targets.listPendingReceipts({ sourceId })).toHaveLength(1);
      expect(restarted.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
      await expect(restarted.targets.push(body)).rejects.toThrow();
      expect(existsSync(stage)).toBe(true);
      expect(readFileSync(f.skillFile, "utf8")).toBe(before);
    });

  it.each(["staged", "between-renames"])("undoes an incomplete Skill switch at %s", async (when) => {
    const f = setup();
    const { body, pending } = await interrupt(f, wholeSkill);
    const { stageId } = JSON.parse(pending.intentJson!);
    const stage = path.join(f.skills, ".rsi-staging", stageId);
    const live = path.join(f.skills, "review");
    // Reconstruct the exact directory layout at each crash boundary.
    renameSync(live, path.join(stage, "next", "review"));
    if (when === "staged") renameSync(path.join(stage, "previous", "review"), live);
    const restarted = f.open();
    expect((await restarted.targets.reconcile()).aborted).toEqual([body.request_id]);
    expect(readFileSync(f.skillFile, "utf8")).toBe(initial);
    expect(restarted.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
    expect((await restarted.targets.push(body)).applied_version.generation).toBe(2);
  });

  it.each(["disk drift", "missing backup", "damaged backup"])("retains ambiguous evidence on %s", async (failure) => {
    const f = setup();
    const { body, pending } = await interrupt(f, wholeSkill);
    const backup = path.join(f.stateDir, "target-backups", pending.restoreRef + ".json");
    if (failure === "disk drift") writeFileSync(f.skillFile, initial.replace("Old rule.", "A third state."));
    if (failure === "missing backup") rmSync(backup);
    if (failure === "damaged backup") writeFileSync(backup, "{}");
    const before = readFileSync(f.skillFile, "utf8");
    const restarted = f.open();
    expect((await restarted.targets.reconcile()).unresolved).toEqual([body.request_id]);
    expect(restarted.db.targets.listPendingReceipts({ sourceId })).toHaveLength(1);
    expect(restarted.db.targets.getConsumedGrant(sourceId, body.grant_ref.grant_id)).toBeNull();
    await expect(restarted.targets.push(body)).rejects.toThrow();
    const { stageId } = JSON.parse(pending.intentJson!);
    expect(existsSync(path.join(f.skills, ".rsi-staging", stageId, "previous", "review"))).toBe(true);
    expect(readFileSync(f.skillFile, "utf8")).toBe(before);
  });

  it("isolates a malformed Loop file from unrelated kinds", async () => {
    const f = setup();
    writeFileSync(f.loopFile, "invalid json");
    await expect(f.pull()).rejects.toMatchObject({ code: "source_unavailable" });
    const body = await request(f, "skill", skill);
    expect((await f.targets.push(body)).applied_version.generation).toBe(2);
    expect((await f.targets.list({ kind: "prompt" })).targets.some((t) => t.target_id === prompt)).toBe(true);
    expect(readFileSync(f.loopFile, "utf8")).toBe("invalid json");
  });
});
