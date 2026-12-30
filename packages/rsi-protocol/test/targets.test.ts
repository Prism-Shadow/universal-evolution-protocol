import { describe, expect, it } from "vitest";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computePublishGrantSha256,
  computeSectionSliceSha256,
  computeSkillBundleSha256,
  computeTargetEvidenceSha256,
  computeTargetProofSha256,
  extractMarkdownSections,
  extractTargetValue,
  extractTemplatePlaceholders,
  generateProofKeyPair,
  RsiError,
  signManualApproval,
  signPublishGrant,
  signTargetProof,
  validateEvalRunRequest,
  verifyManualApproval,
  verifyPublishGrant,
  verifyTargetProof,
  type SkillBundle,
  type TargetAsset,
  type TargetEvidenceEntry,
  type TargetProofPayload,
} from "../src/index.js";

function makeSkillAsset(markdown: string): TargetAsset {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const digest = computeSkillBundleSha256([
    { rel_path: "SKILL.md", bytes: Buffer.from(normalized, "utf8") },
  ]);
  const bundle: SkillBundle = {
    name: "review-helper",
    kind: "skill",
    content_sha256: digest,
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content: normalized }],
  };
  return {
    kind: "skill",
    format: "skill-bundle/1",
    digest,
    body: bundle,
    sections: extractMarkdownSections(normalized, "SKILL.md"),
  };
}

function makePromptAsset(text: string): TargetAsset {
  const normalized = text.replace(/\r\n/g, "\n");
  return {
    kind: "prompt",
    format: "prompt-template/1",
    digest: computePromptAssetSha256(normalized),
    body: normalized,
    sections: extractMarkdownSections(normalized),
  };
}

function makeLoopAsset(config: Record<string, unknown>): TargetAsset {
  return {
    kind: "loop",
    format: "loop-config/1",
    digest: computeLoopAssetSha256(config),
    body: config,
  };
}

describe("targets/1 domain-separated hashes", () => {
  it("normalizes CRLF to LF for prompt digests and separates domains", () => {
    const lf = "System rule:\nAlways verify {{repo}} before commit.\n";
    const crlf = "System rule:\r\nAlways verify {{repo}} before commit.\r\n";
    expect(computePromptAssetSha256(crlf)).toBe(computePromptAssetSha256(lf));

    const loopSha = computeLoopAssetSha256({ "retry.max_attempts": 3, "retry.base_delay_ms": 500 });
    const loopReordered = computeLoopAssetSha256({
      "retry.base_delay_ms": 500,
      "retry.max_attempts": 3,
    });
    expect(loopSha).toBe(loopReordered);
    expect(loopSha).not.toBe(computePromptAssetSha256(lf));
  });

  it("sorts target_evidence entries canonically before hashing", () => {
    const a: TargetEvidenceEntry = {
      run_id: "run-1",
      target_id: "skill:review-helper#verify",
      binding_id: "review-helper",
      actual_digest: "a".repeat(64),
      coverage: "triggered",
    };
    const b: TargetEvidenceEntry = {
      run_id: "run-1",
      target_id: "skill:review-helper#verify",
      binding_id: "review-helper",
      actual_digest: "a".repeat(64),
      coverage: "acted",
      call_id: "call_1",
    };
    expect(computeTargetEvidenceSha256([a, b])).toBe(computeTargetEvidenceSha256([b, a]));
  });
});

describe("extractMarkdownSections and applyTargetChange", () => {
  it.each(["", "mode", "rsi:target"])("replaces only the body of an explicit marker containing %j", (body) => {
    const start = "简介\n<!-- rsi:target:mode -->";
    const end = "<!-- /rsi:target:mode -->\n";
    const base = makePromptAsset(start + body + end);
    expect(extractTargetValue(base, "prompt:system#mode")).toBe(body);
    const updated = applyTargetChange(base, "prompt:system#mode", { operation: "replace_text", value: "快" });
    expect(updated.body).toBe(start + "快" + end);
  });

  it("extracts exact byte offsets from SKILL.md and applies replace_text with shifted subsequent sections", () => {
    const md =
      "---\nname: review-helper\n---\n\n## Verify\nCheck tests.\n\n## Output\nReport summary.\n";
    const base = makeSkillAsset(md);

    expect(base.sections?.verify).toEqual({
      rel_path: "SKILL.md",
      start_byte: 39,
      end_byte: 51,
      section_sha256: computeSectionSliceSha256(Buffer.from("Check tests.", "utf8")),
    });
    expect(extractTargetValue(base, "skill:review-helper#verify")).toBe("Check tests.");

    const oldOutputStart = base.sections!.output!.start_byte;
    const updated = applyTargetChange(
      base,
      "skill:review-helper#verify",
      {
        operation: "replace_text",
        value: "Run vitest and check exit code 0.",
      },
      { type: "replace_text", schema: { type: "string" } },
    );

    expect(updated.digest).not.toBe(base.digest);
    expect(extractTargetValue(updated, "skill:review-helper#verify")).toBe(
      "Run vitest and check exit code 0.",
    );
    expect(extractTargetValue(updated, "skill:review-helper#output")).toBe("Report summary.");
    const delta =
      Buffer.byteLength("Run vitest and check exit code 0.", "utf8") -
      Buffer.byteLength("Check tests.", "utf8");
    expect(updated.sections!.output!.start_byte).toBe(oldOutputStart + delta);
  });

  it("supports HTML comment section markers and rejects tampered section_sha256", () => {
    const promptText =
      "# Prompt\n<!-- rsi:target:guard -->Check {{user_input}} carefully.<!-- /rsi:target:guard -->\n";
    const base = makePromptAsset(promptText);
    expect(extractTargetValue(base, "prompt:system#guard")).toBe(
      "Check {{user_input}} carefully.",
    );

    const tampered: TargetAsset = {
      ...base,
      sections: {
        ...base.sections,
        guard: {
          ...base.sections!.guard!,
          section_sha256: "0".repeat(64),
        },
      },
    };
    expect(() =>
      applyTargetChange(tampered, "prompt:system#guard", {
        operation: "replace_text",
        value: "Validate {{user_input}} strictly.",
      }),
    ).toThrow(RsiError);
  });

  it("enforces {{var}} template placeholder conservation on prompt replace_text", () => {
    const promptText = "## Rules\nInspect {{repo_path}} and summarize for {{user_name}}.\n";
    const base = makePromptAsset(promptText);
    expect(extractTemplatePlaceholders(promptText)).toEqual(["repo_path", "user_name"]);

    const ok = applyTargetChange(base, "prompt:system#rules", {
      operation: "replace_text",
      value: "For {{user_name}}, audit {{repo_path}} before replying.",
    });
    expect(ok.digest).toBe(
      computePromptAssetSha256(
        "## Rules\nFor {{user_name}}, audit {{repo_path}} before replying.\n",
      ),
    );

    // Dropping {{user_name}} must fail verification_gate_failed with reason: schema_invalid
    try {
      applyTargetChange(base, "prompt:system#rules", {
        operation: "replace_text",
        value: "Inspect {{repo_path}} only.",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RsiError);
      const rsiErr = err as RsiError;
      expect(rsiErr.code).toBe("verification_gate_failed");
      expect(rsiErr.details?.reason).toBe("schema_invalid");
    }
  });

  it("applies set_parameter on loop-config/1 and enforces integer bounds", () => {
    const base = makeLoopAsset({
      "retry.max_attempts": 3,
      "retry.base_delay_ms": 500,
    });
    const spec = {
      type: "set_parameter" as const,
      schema: { type: "integer", minimum: 1, maximum: 10 },
    };

    const next = applyTargetChange(
      base,
      "loop:retry.max_attempts",
      { operation: "set_parameter", value: 5 },
      spec,
    );
    expect(extractTargetValue(next, "loop:retry.max_attempts")).toBe(5);
    expect(next.digest).toBe(
      computeLoopAssetSha256({
        "retry.max_attempts": 5,
        "retry.base_delay_ms": 500,
      }),
    );

    expect(() =>
      applyTargetChange(
        base,
        "loop:retry.max_attempts",
        { operation: "set_parameter", value: 99 },
        spec,
      ),
    ).toThrow(RsiError);

    expect(() =>
      applyTargetChange(
        base,
        "loop:retry.max_attempts",
        { operation: "set_parameter", value: 2.5 },
        spec,
      ),
    ).toThrow(RsiError);
  });

  it("applies bind_artifact on skill-bundle/1", () => {
    const base = makeSkillAsset("---\nname: review-helper\n---\n\n## Verify\nOld.\n");
    const newMd = "---\nname: review-helper\n---\n\n## Verify\nNew whole bundle.\n";
    const newSha = computeSkillBundleSha256([
      { rel_path: "SKILL.md", bytes: Buffer.from(newMd, "utf8") },
    ]);
    const nextBundle: SkillBundle = {
      name: "review-helper",
      kind: "skill",
      content_sha256: newSha,
      files: [{ rel_path: "SKILL.md", encoding: "utf8", content: newMd }],
    };
    const next = applyTargetChange(base, "skill:review-helper", {
      operation: "bind_artifact",
      value: nextBundle,
    });
    expect(next.digest).toBe(newSha);
    expect(extractTargetValue(next, "skill:review-helper#verify")).toBe("New whole bundle.");
  });
});

describe("signTargetProof, verifyTargetProof, signPublishGrant, verifyPublishGrant", () => {
  const verifierKeys = generateProofKeyPair();
  const publisherKeys = generateProofKeyPair();
  const now = new Date("2026-12-09T00:00:00.000Z");

  const payload: TargetProofPayload = {
    issuer: "rsi-verifier",
    source_id: "codex-local",
    agent_id: "default_agent",
    target_id: "loop:retry.max_attempts",
    binding_id: "loop_config",
    contract_version: "1",
    scope: "default",
    base: {
      binding_id: "loop_config",
      digest: "a".repeat(64),
      generation: 2,
    },
    candidate_digest: "b".repeat(64),
    benchmark_digest: "c".repeat(64),
    environment_digest: "d".repeat(64),
    gate_digest: "e".repeat(64),
    baseline_run_ids: ["run-b1", "run-b2"],
    candidate_run_ids: ["run-c1", "run-c2"],
    verdict: "pass",
    expires_at: "2026-12-10T00:00:00.000Z",
  };

  it("binds explicit Skill consent to exactly one request and never treats it as a passing test", () => {
    const approval = {
      issuer: "rsi-server", source_id: payload.source_id, agent_id: payload.agent_id, scope: "default",
      target_id: "skill:review", binding_id: "review", base: { ...payload.base, binding_id: "review" },
      candidate_digest: payload.candidate_digest, request_id: "manual-1",
      confirmation_sha256: "b".repeat(64), expires_at: payload.expires_at,
    };
    const signer = { key_id: "verifier", privateKey: verifierKeys.privateKeyPem };
    const ref = signManualApproval(approval, signer);
    const ctx = { ...approval, now, trusted_keys: { verifier: verifierKeys.publicKeyPem } };
    expect(verifyManualApproval(ref, ctx).ok).toBe(true);
    expect(verifyTargetProof(ref, ctx).ok).toBe(false);
    expect(verifyManualApproval(signTargetProof(payload, signer), ctx).ok).toBe(false);
    for (const change of [
      { scope: "project" }, { target_id: "skill:review#body" }, { agent_id: "other" },
      { binding_id: "other" }, { source_id: "other" }, { request_id: "manual-2" },
      { candidate_digest: "e".repeat(64) }, { base: { ...approval.base, generation: 3 } },
      { trusted_keys: undefined, require_signature: false }, { trusted_keys: { verifier: publisherKeys.publicKeyPem } },
    ]) expect(verifyManualApproval(ref, { ...ctx, ...change }).ok).toBe(false);
    expect(verifyManualApproval(ref, { ...ctx, now: new Date(approval.expires_at) }))
      .toMatchObject({ ok: false, code: "ref_expired" });
    for (const change of [{ confirmation_sha256: "f".repeat(64) }, { verdict: "pass" }]) {
      expect(verifyManualApproval({ ...ref, approval: { ...approval, ...change } }, ctx).ok).toBe(false);
    }
    const wrong = { ...approval, target_id: "prompt:review" };
    expect(verifyManualApproval(signManualApproval(wrong, signer), { ...ctx, ...wrong }).ok).toBe(false);
  });

  it("signs and verifies a valid target-proof/1 ProofRef and detects tampering or expiry", () => {
    const ref = signTargetProof(payload, {
      key_id: "verifier-2026",
      privateKey: verifierKeys.privateKeyPem,
    });
    expect(ref.format).toBe("target-proof/1");
    expect(ref.digest).toBe(computeTargetProofSha256(payload));

    const verdict = verifyTargetProof(ref, {
      source_id: "codex-local",
      agent_id: "default_agent",
      target_id: "loop:retry.max_attempts",
      binding_id: "loop_config",
      scope: "default",
      base: payload.base,
      candidate_digest: payload.candidate_digest,
      trusted_keys: { "verifier-2026": verifierKeys.publicKeyPem },
      now,
    });
    expect(verdict.ok).toBe(true);

    // Expired proof -> 410 ref_expired
    const expiredVerdict = verifyTargetProof(ref, {
      source_id: "codex-local",
      agent_id: "default_agent",
      target_id: "loop:retry.max_attempts",
      binding_id: "loop_config",
      scope: "default",
      base: payload.base,
      candidate_digest: payload.candidate_digest,
      trusted_keys: { "verifier-2026": verifierKeys.publicKeyPem },
      now: new Date("2026-12-11T00:00:00.000Z"),
    });
    expect(expiredVerdict).toMatchObject({
      ok: false,
      code: "ref_expired",
      reason: "proof_expired",
    });

    // Wrong key -> verification_gate_failed
    const wrongKeyVerdict = verifyTargetProof(ref, {
      source_id: "codex-local",
      agent_id: "default_agent",
      target_id: "loop:retry.max_attempts",
      binding_id: "loop_config",
      scope: "default",
      base: payload.base,
      candidate_digest: payload.candidate_digest,
      trusted_keys: { "verifier-2026": publisherKeys.publicKeyPem },
      now,
    });
    expect(wrongKeyVerdict).toMatchObject({
      ok: false,
      code: "verification_gate_failed",
      reason: "proof_invalid",
      detail_reason: "proof_signature_invalid",
    });
  });

  it("signs and verifies a PublishGrant and enforces expiry and binding match", () => {
    const unsignedGrant = {
      grant_id: "grt_001",
      action: "push" as const,
      source_id: "codex-local",
      agent_id: "default_agent",
      scope: "default",
      binding_id: "loop_config",
      expected_current: payload.base,
      target_digest: payload.candidate_digest,
      expires_at: "2026-12-09T00:15:00.000Z",
    };
    const grant = signPublishGrant(unsignedGrant, {
      key_id: "publisher-2026",
      privateKey: publisherKeys.privateKeyPem,
    });
    expect(computePublishGrantSha256(grant)).toBe(computePublishGrantSha256(unsignedGrant));

    const ok = verifyPublishGrant(grant, {
      action: "push",
      source_id: "codex-local",
      agent_id: "default_agent",
      scope: "default",
      binding_id: "loop_config",
      expected_current: payload.base,
      target_digest: payload.candidate_digest,
      trusted_keys: { "publisher-2026": publisherKeys.publicKeyPem },
      now,
    });
    expect(ok.ok).toBe(true);

    const expired = verifyPublishGrant(grant, {
      action: "push",
      source_id: "codex-local",
      agent_id: "default_agent",
      scope: "default",
      binding_id: "loop_config",
      expected_current: payload.base,
      target_digest: payload.candidate_digest,
      trusted_keys: { "publisher-2026": publisherKeys.publicKeyPem },
      now: new Date("2026-12-09T01:00:00.000Z"),
    });
    expect(expired).toMatchObject({
      ok: false,
      code: "ref_expired",
      reason: "grant_expired",
    });
  });
});

describe("validateEvalRunRequest with targets/1 extensions", () => {
  it("accepts run_id and baseline or candidate subject bindings", () => {
    const baselineReq = validateEvalRunRequest({
      case_id: "CASE-001",
      prompt: "Run test",
      run_id: "run-base-001",
      subject: {
        type: "baseline",
        target_id: "loop:retry.max_attempts",
        base: {
          binding_id: "loop_config",
          digest: "a".repeat(64),
          generation: 1,
        },
      },
    });
    expect(baselineReq.run_id).toBe("run-base-001");
    expect(baselineReq.subject?.type).toBe("baseline");

    const candReq = validateEvalRunRequest({
      case_id: "CASE-001",
      prompt: "Run test",
      run_id: "run-cand-001",
      subject: {
        type: "candidate",
        candidate: {
          target_id: "loop:retry.max_attempts",
          binding_id: "loop_config",
          base: {
            binding_id: "loop_config",
            digest: "a".repeat(64),
            generation: 1,
          },
          change: {
            operation: "set_parameter",
            value: 5,
          },
          candidate_digest: "b".repeat(64),
        },
      },
    });
    expect(candReq.subject?.type).toBe("candidate");
  });
});
