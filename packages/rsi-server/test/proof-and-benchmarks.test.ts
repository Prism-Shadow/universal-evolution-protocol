/**
 * Ed25519 ProofKeyStore, VerificationProof issuer, and official Benchmark + PR #48 converter:
 * - Given a dataDir, ProofKeyStore persists Ed25519 keys, reloads them across restarts, supports
 *   key rotation while retaining older public keys, and exposes public keys read-only via
 *   GET /admin/v1/proof-keys without leaking private keys.
 * - Given symmetric high-scoring evaluations with full 5-domain coverage and runs_per_case >= 2,
 *   issueVerificationProof issues an Ed25519-signed approved Proof verified by rsi-protocol;
 *   draft benchmarks, runs < 2, asymmetric sessions/domains, missing per-case runs, incomplete
 *   runtime, incomplete coverage, and unacknowledged regressions are refused, while a complete
 *   override issues override_by_user.
 * - Given an official Benchmark package or a PR #48 legacy package (0..1 scale), BenchmarkStore
 *   stores official benchmark_config.toml + CASE-* + scoreboard.yaml (0..100), writes .rsi/
 *   sidecars without changing computeBenchmarkContentSha256, and forbids executable scripts
 *   like eval/run_eval.mjs.
 * - Benchmark case detail returns initial workspace content as UTF-8 or base64 with byte counts,
 *   marking files over the per-file/total cap as truncated.
 */
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  computeBenchmarkContentSha256,
  DOMAIN_NAMES,
  verifyVerificationProof,
  type ProofDataCoverage,
} from "@prismshadow/rsi-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { BenchmarkError, hashBenchmarkDirectory } from "../src/benchmarks/format.js";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { issueVerificationProof } from "../src/proof/issuer.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, NOW, openStack } from "./helpers.js";

function fullCoverage(sessions: number): ProofDataCoverage {
  const full = { available: sessions, partial: 0, unavailable: 0, unknown: 0 };
  const domains = {} as ProofDataCoverage["domains"];
  for (const d of DOMAIN_NAMES) domains[d] = { ...full };
  return { sessions, excluded_sessions: 0, domains };
}

describe("ProofKeyStore and VerificationProof issuer", () => {
  const dirs: string[] = [];
  const stacks: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.close();
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it("persists signing keys across restarts, rotates keys, and exposes read-only /admin/v1/proof-keys", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-keys-"));
    dirs.push(dir);
    const store1 = ProofKeyStore.loadOrCreate(dir, () => NOW);
    const first = store1.activeKey();
    const store2 = ProofKeyStore.loadOrCreate(dir, () => NOW);
    expect(store2.activeKey().keyId).toBe(first.keyId);
    expect(store2.activeKey().publicKeyBase64Url).toBe(first.publicKeyBase64Url);

    const stack = await openStack(() => NOW, { proofKeys: store2 });
    stacks.push(stack);

    const list1 = await admin(stack.app, "/admin/v1/proof-keys");
    expect(list1.status).toBe(200);
    const list1Text = await list1.text();
    expect(list1Text).not.toContain("PRIVATE KEY");
    expect(JSON.parse(list1Text)).toMatchObject({
      keys: [{ key_id: first.keyId, alg: "ed25519", active: true }],
    });

    const rot = await admin(stack.app, "/admin/v1/proof-keys/rotate", {
      method: "POST",
      body: JSON.stringify({ key_id: "l3-rotated-2" }),
    });
    expect(rot.status).toBe(201);
    const rotJson = (await rot.json()) as {
      key: { key_id: string; active: boolean };
      keys: Array<{ key_id: string; active: boolean }>;
    };
    expect(rotJson.key.key_id).toBe("l3-rotated-2");
    expect(rotJson.keys).toHaveLength(2);
    expect(rotJson.keys.find((k) => k.key_id === first.keyId)?.active).toBe(false);
    expect(rotJson.keys.find((k) => k.key_id === "l3-rotated-2")?.active).toBe(true);
  });

  it("issues signed approved Proofs and enforces coverage, symmetry, status, and override gates", () => {
    const keyStore = ProofKeyStore.createEphemeral(() => NOW);
    const candSha = "a".repeat(64);
    const baseInput = {
      target: { agent_id: "agent-1", source_id: "src-1", harness_type: "penguin" as const },
      benchmark_id: "bench-1",
      benchmark_content_sha256: "b".repeat(64),
      benchmark_status: "published",
      runtime: { provider: "custom", model_id: "test-model", thinking: "medium" },
      eval_environment: "target_harness" as const,
      evaluator: { kind: "rsi_server", version: "1", isolation: "temporary_agent_state" },
      skill_name: "review-helper",
      candidate_bundle_sha256: candSha,
      base_hash: "absent",
      baseline: {
        time: NOW.toISOString(),
        agent_state_version: "v0",
        bundle_sha256: null,
        metrics: {
          score: 60,
          cost_usd: 0.02,
          duration_ms: 2000,
          tokens: { input: 100, output: 50 },
        },
        runs_per_case: 2,
        data_coverage: fullCoverage(2),
        case_runs: { "CASE-001": 2, "CASE-002": 2 },
      },
      candidate: {
        time: NOW.toISOString(),
        agent_state_version: "v1",
        bundle_sha256: candSha,
        metrics: {
          score: 85,
          cost_usd: 0.02,
          duration_ms: 1800,
          tokens: { input: 100, output: 50 },
        },
        runs_per_case: 2,
        data_coverage: fullCoverage(2),
        case_runs: { "CASE-001": 2, "CASE-002": 2 },
      },
      case_scores: [
        { case_id: "CASE-001", baseline_score: 60, candidate_score: 85 },
        { case_id: "CASE-002", baseline_score: 60, candidate_score: 85 },
      ],
      gate_policy: "score_strict" as const,
    };

    const approved = issueVerificationProof(baseInput, keyStore);
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.proof.gate_decision).toBe("approved");
      expect(approved.proof.signature?.alg).toBe("ed25519");
      const verdict = verifyVerificationProof(approved.proof, {
        target: baseInput.target,
        skills: [{ name: "review-helper", bundle_sha256: candSha }],
        base_hashes: { "review-helper": "absent" },
        trusted_keys: keyStore.publicKeyMap(),
        require_signature: true,
      });
      expect(verdict).toEqual({ ok: true });
    }

    const baseHash = "c".repeat(64);
    const holdout = (score: number) => ({
      ...baseInput, base_hash: baseHash, gate_policy: "holdout_mean_gt_3pp_v1" as const,
      baseline: { ...baseInput.baseline, agent_state_version: baseHash, bundle_sha256: baseHash,
        metrics: { ...baseInput.baseline.metrics, score: 70 }, data_coverage: fullCoverage(4) },
      candidate: { ...baseInput.candidate, agent_state_version: candSha,
        metrics: { ...baseInput.candidate.metrics, score }, data_coverage: fullCoverage(4) },
      case_scores: [
        { case_id: "CASE-001", baseline_score: 70, candidate_score: 69 },
        { case_id: "CASE-002", baseline_score: 70, candidate_score: 2 * score - 69 },
      ],
    });
    expect(issueVerificationProof(holdout(73), keyStore)).toMatchObject({ ok: false, reasons: ["holdout_mean_not_gt_3pp"] });
    expect(issueVerificationProof(holdout(73.01), keyStore)).toMatchObject({ ok: true,
      proof: { gate_policy: "holdout_mean_gt_3pp_v1", regressions: [{ case_id: "CASE-001" }] } });
    expect(issueVerificationProof(holdout(73.0001), keyStore).ok).toBe(true);
    expect(issueVerificationProof({ ...holdout(75), case_scores: holdout(75).case_scores.slice(1) }, keyStore).ok).toBe(false);
    expect(issueVerificationProof({ ...holdout(75), override: { approved_at: NOW.toISOString(),
      approved_by: "owner", reason: "manual", acknowledged_regressions: ["CASE-001"] } }, keyStore))
      .toMatchObject({ ok: false, reasons: ["override_forbidden"] });

    // Draft benchmark refused
    expect(
      issueVerificationProof({ ...baseInput, benchmark_status: "draft" }, keyStore),
    ).toMatchObject({ ok: false });

    // runs_per_case < 2 or asymmetric sessions refused
    expect(
      issueVerificationProof(
        { ...baseInput, candidate: { ...baseInput.candidate, runs_per_case: 1 } },
        keyStore,
      ),
    ).toMatchObject({ ok: false });
    expect(
      issueVerificationProof(
        { ...baseInput, candidate: { ...baseInput.candidate, data_coverage: fullCoverage(3) } },
        keyStore,
      ),
    ).toMatchObject({ ok: false });

    // A side that actually ran fewer times than runs_per_case is refused.
    expect(
      issueVerificationProof(
        {
          ...baseInput,
          baseline: {
            ...baseInput.baseline,
            case_runs: { "CASE-001": 1, "CASE-002": 2 },
          },
        },
        keyStore,
      ),
    ).toMatchObject({
      ok: false,
      reasons: expect.arrayContaining(["baseline:case_runs_mismatch:CASE-001"]),
    });

    // A manual decision cannot substitute for missing evaluation runs.
    const mismatchOverride = issueVerificationProof(
      {
        ...baseInput,
        baseline: {
          ...baseInput.baseline,
          case_runs: { "CASE-001": 1, "CASE-002": 2 },
        },
        override: {
          approved_by: "owner-1",
          approved_at: NOW.toISOString(),
          reason: "Accepted missing run",
          acknowledged_regressions: [],
        },
      },
      keyStore,
    );
    expect(mismatchOverride).toMatchObject({
      ok: false,
      reasons: expect.arrayContaining(["baseline:case_runs_mismatch:CASE-001"]),
    });
    expect(issueVerificationProof({ ...baseInput, case_scores: [] }, keyStore))
      .toMatchObject({ ok: false, reasons: expect.arrayContaining(["case_scores_empty"]) });

    // Per-domain coverage asymmetry is refused even when session totals match.
    const asymCoverage = fullCoverage(2);
    asymCoverage.domains.skill_usage = {
      available: 1,
      partial: 1,
      unavailable: 0,
      unknown: 0,
    };
    expect(
      issueVerificationProof(
        {
          ...baseInput,
          candidate: { ...baseInput.candidate, data_coverage: asymCoverage },
        },
        keyStore,
      ),
    ).toMatchObject({
      ok: false,
      reasons: expect.arrayContaining(["coverage_asymmetric:skill_usage"]),
    });

    // Incomplete runtime metadata cannot be approved.
    expect(
      issueVerificationProof(
        {
          ...baseInput,
          runtime: { provider: "", model_id: "test-model", thinking: "medium" },
        },
        keyStore,
      ),
    ).toMatchObject({
      ok: false,
      reasons: expect.arrayContaining(["runtime_incomplete"]),
    });

    // Partial messages domain refused for automatic approval
    const partialCov = fullCoverage(2);
    partialCov.domains.messages = { available: 1, partial: 1, unavailable: 0, unknown: 0 };
    expect(
      issueVerificationProof(
        { ...baseInput, baseline: { ...baseInput.baseline, data_coverage: partialCov } },
        keyStore,
      ),
    ).toMatchObject({ ok: false });

    // Regression refuses automatic approval, succeeds when override acknowledges the regression
    const regressed = {
      ...baseInput,
      case_scores: [
        { case_id: "CASE-001", baseline_score: 80, candidate_score: 70 },
        { case_id: "CASE-002", baseline_score: 40, candidate_score: 100 },
      ],
    };
    expect(issueVerificationProof(regressed, keyStore)).toMatchObject({
      ok: false,
      regressions: [{ case_id: "CASE-001", baseline_score: 80, candidate_score: 70 }],
    });
    const overridden = issueVerificationProof(
      {
        ...regressed,
        override: {
          approved_by: "owner-1",
          approved_at: NOW.toISOString(),
          reason: "Accepted minor regression on CASE-001",
          acknowledged_regressions: ["CASE-001"],
        },
      },
      keyStore,
    );
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.proof.gate_decision).toBe("override_by_user");
    }
  });
});

describe("official BenchmarkStore and PR #48 converter", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it.each([false, true])("keeps a single-case import stable while readers inspect the scoreboard (local project: %s)", async local => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-read-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir, local);
    const saved = await store.importBenchmark("p1", {
      format: "official", benchmark_id: "scores", files: [
        { rel_path: "benchmark_config.toml", content: 'id = "scores"\n' },
        { rel_path: "CASE-001-a/statement/README.md", content: "Task\n" },
      ],
    }, NOW.toISOString(), () => false);
    expect(saved.split).toEqual({ diagnostic: ["CASE-001-a"], holdout: [], updated_at: NOW.toISOString() });
    const [reads] = await Promise.all([
      Promise.all(Array.from({ length: 5 }, () => store.getBenchmarkDetail("p1", "scores"))),
      Promise.all([40, 50, 60].map(score => store.appendEvaluation("p1", "scores", {
        time: NOW.toISOString(), agentId: "agent-1", version: "v0", provider: "custom",
        modelId: "test-model", thinkingLevel: "medium", score, cost: 0, durationMs: 1, cases: [],
      }))),
    ]);
    for (const detail of reads) {
      expect(detail.split).toEqual(saved.split);
      expect(detail.evaluations_count).toBe(detail.evaluations.length);
    }
    const summary = await store.getBenchmarkSummary("p1", "scores");
    expect(summary.evaluations_count).toBe(3);
    expect(summary).not.toHaveProperty("evaluations");
    await expect(store.updateSplit("p1", "scores", saved.split, NOW.toISOString())).rejects.toMatchObject({ status: 400 });
  });

  it.runIf(process.platform === "win32")("preserves queued scores across a Windows reader and reports a persistent lock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-scores-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);
    const scoreboard = path.join(dir, "benchmarks", "p1", "scores", "scoreboard.yaml");
    const append = (score: number) => store.appendEvaluation("p1", "scores", {
      time: NOW.toISOString(), agentId: "agent-1", version: "v0", provider: "custom",
      modelId: "test-model", thinkingLevel: "medium", score, cost: 0, durationMs: 1, cases: [],
    });
    await append(50);
    const reader = await open(scoreboard, "r");
    try {
      const writes = Promise.all([append(60), append(70)]);
      await Promise.all([writes, delay(25).then(() => reader.close())]);
    } finally {
      await reader.close();
    }
    const before = await readFile(scoreboard, "utf8");
    expect(before.match(/score: \d+/g)).toEqual(["score: 50", "score: 60", "score: 70"]);

    const held = await open(scoreboard, "r");
    try {
      await expect(append(80)).rejects.toMatchObject({ code: "EPERM" });
      expect(await readFile(scoreboard, "utf8")).toBe(before);
    } finally {
      await held.close();
    }
    await append(90);
    expect((await readFile(scoreboard, "utf8")).match(/score: \d+/g)).toEqual([
      "score: 50", "score: 60", "score: 70", "score: 90",
    ]);
  });

  it("preserves explicit training and test groups and rejects overlap before replacement", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-groups-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);
    const ids = ["CASE-0001-a", "CASE-0002-b", "CASE-0003-c"];
    const payload = { format: "pr48_legacy", benchmark: {id: "selected"},
      cases: ids.map(id => ({id, statement: id, rubric: "Check output"})),
      split: {diagnostic: ids.slice(0,2), holdout: ids.slice(2)} };
    const save = () => store.importBenchmark("p1", payload, NOW.toISOString(), () => false);
    expect((await save()).split).toMatchObject(payload.split);
    payload.split.holdout = ids.slice(1);
    await expect(save()).rejects.toMatchObject({status: 400});
    expect((await store.getBenchmarkDetail("p1", "selected")).split.holdout).toEqual(ids.slice(2));
  });

  it("converts PR #48 0..1 benchmarks into official format, preserves content SHA across .rsi/ sidecar edits, and forbids run_eval.mjs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-bench-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);

    const summary = await store.importBenchmark(
      "p1",
      {
        format: "pr48_legacy",
        benchmark: { id: "pr48-demo", title: "PR48 Demo", runs: 1 },
        cases: [
          {
            id: "summary-1",
            title: "File summary",
            statement: "Read notes.txt and write summary.md.",
            rubric: {
              criteria: [
                { criterion: "Concise", weight: 0.4 },
                { criterion: "Accurate", weight: 0.6 },
              ],
            },
            workspace_files: [{ rel_path: "notes.txt", content: "fact 1\n" }],
          },
          {
            id: "cleanup-2",
            title: "Cleanup",
            statement: "Clean input.csv.",
            rubric: "Award 100 pts for valid CSV.",
          },
        ],
      },
      NOW.toISOString(),
      () => false,
    );

    expect(summary.benchmark_id).toBe("pr48-demo");
    expect(summary.manifest.runs).toBe(2);
    expect(summary.case_ids).toEqual(["CASE-001-summary-1", "CASE-002-cleanup-2"]);
    expect(summary.split.diagnostic).toHaveLength(1);
    expect(summary.split.holdout).toHaveLength(1);

    const detail = await store.getBenchmarkDetail("p1", "pr48-demo");
    expect(detail.cases[0]?.rubric).toContain("40 pts: Concise");
    expect(detail.cases[0]?.rubric).toContain("60 pts: Accurate");

    // Mutate .rsi/ sidecar & scoreboard.yaml and confirm benchmark content_sha256 stays identical.
    await store.updateSplit(
      "p1",
      "pr48-demo",
      { diagnostic: ["CASE-002-cleanup-2"], holdout: ["CASE-001-summary-1"] },
      NOW.toISOString(),
    );
    await store.writeExperimentSidecar("p1", "pr48-demo", "exp-1", { status: "running" });
    await Promise.all([72, 81].map(score => store.appendEvaluation("p1", "pr48-demo", {
      time: NOW.toISOString(),
      agentId: "agent-1",
      version: "v0",
      provider: "custom",
      modelId: "test-model",
      thinkingLevel: "medium",
      score,
      cost: 0.01,
      durationMs: 1000,
      cases: [],
    })));

    const benchDir = path.join(dir, "benchmarks", "p1", "pr48-demo");
    const afterHash = await hashBenchmarkDirectory(benchDir);
    expect(afterHash).toBe(summary.content_sha256);
    const scoreboard = await readFile(path.join(benchDir, "scoreboard.yaml"), "utf8");
    expect(scoreboard).toContain("score: 72");
    expect(scoreboard).toContain("score: 81");

    // Reject executable evaluators on both official and pr48_legacy imports.
    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "pr48_legacy",
          benchmark: { id: "bad-exec", title: "Bad" },
          cases: [
            {
              id: "c1",
              statement: "hi",
              files: [{ rel_path: "eval/run_eval.mjs", content: "process.exit(0)" }],
            },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toMatchObject({ code: "executable_evaluator_forbidden", status: 400 });

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "bad-official",
          files: [
            {
              rel_path: "benchmark_config.toml",
              content: 'id = "bad-official"\ntitle = "Bad"\nstatus = "published"\n',
            },
            { rel_path: "CASE-001-one/eval/scorer.js", content: "module.exports = () => 100" },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toBeInstanceOf(BenchmarkError);
  });

  it("preserves official bytes across imports regardless of time and effective defaults", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-bench-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);
    const files = [
      { rel_path: "benchmark_config.toml", content: 'id = "stable"\n# keep this comment' },
      { rel_path: "CASE-001-a/statement/README.md", content: "Task\n" },
    ];
    const expected = computeBenchmarkContentSha256(
      files.map(({ rel_path, content }) => ({ rel_path, bytes: Buffer.from(content) })),
    );
    for (const project of ["p1", "p2"]) {
      const result = await store.importBenchmark(project,
        { format: "official", benchmark_id: "stable", files },
        project === "p1" ? NOW.toISOString() : "2030-01-01T00:00:00Z", () => false);
      expect(result.content_sha256).toBe(expected);
      expect(result.manifest.runs).toBe(2);
    }
  });

  it("returns initial workspace files with encoding, binary fallback, and caps", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-bench-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);
    const binary = Buffer.from([0xff, 0x00, 0xfe]).toString("base64");
    const large = "x".repeat(300 * 1024);
    await store.importBenchmark(
      "p1",
      {
        format: "official",
        benchmark_id: "bench-workspace",
        files: [
          {
            rel_path: "benchmark_config.toml",
            content:
              'id = "bench-workspace"\ntitle = "Workspace"\nstatus = "published"\nruns = 2\n',
          },
          { rel_path: "CASE-001-a/statement/README.md", content: "Task\n" },
          { rel_path: "CASE-001-a/workspace/notes.txt", content: "hello\n" },
          { rel_path: "CASE-001-a/workspace/blob.bin", encoding: "base64", content: binary },
          { rel_path: "CASE-001-a/workspace/large.txt", content: large },
        ],
      },
      NOW.toISOString(),
      () => false,
    );

    const detail = await store.getCaseDetail("p1", "bench-workspace", "CASE-001-a");
    expect(detail.workspace).toContainEqual({
      rel_path: "notes.txt",
      encoding: "utf8",
      content: "hello\n",
      bytes: 6,
    });
    expect(detail.workspace).toContainEqual({
      rel_path: "blob.bin",
      encoding: "base64",
      content: binary,
      bytes: 3,
    });
    expect(detail.workspace).toContainEqual({
      rel_path: "large.txt",
      encoding: null,
      content: "",
      bytes: 300 * 1024,
      truncated: true,
    });
  });

  it("rejects invalid official file content, encoding, and too many files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-bench-"));
    dirs.push(dir);
    const store = new BenchmarkStore(dir);
    const now = NOW.toISOString();

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "bad-content",
          files: [{ rel_path: "benchmark_config.toml" }],
        },
        now,
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "bad-encoding",
          files: [
            {
              rel_path: "benchmark_config.toml",
              content: 'id = "bad-encoding"\ntitle = "Bad"\nstatus = "published"\n',
              encoding: "binary",
            },
          ],
        },
        now,
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "bad-path",
          files: [{ rel_path: "../escape", content: "x" }],
        },
        now,
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "bad-base64",
          files: [
            {
              rel_path: "benchmark_config.toml",
              encoding: "base64",
              content: "***",
            },
          ],
        },
        now,
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "official",
          benchmark_id: "too-many",
          files: Array.from({ length: 501 }, (_, index) => ({
            rel_path: `CASE-${index}/statement/README.md`,
            content: "x",
          })),
        },
        now,
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
  });

  it("rejects non-object pr48_legacy cases and duplicate CASE-* IDs or files with 400 invalid_request", async () => {
    const stack = await openStack(() => NOW);
    try {
      const tokenRes = await admin(stack.app, "/admin/v1/console-tokens", {
        method: "POST",
        body: JSON.stringify({ project_id: "p1", name: "bench-validate" }),
      });
      const { secret } = (await tokenRes.json()) as { secret: string };
      const postImport = (payload: unknown) =>
        stack.app.request("/console/v1/benchmarks/import", {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

      for (const badCases of [[null], ["not-an-object"], [42], [[]]]) {
        const res = await postImport({
          format: "pr48_legacy",
          benchmark: { id: "bad-case-entry" },
          cases: badCases,
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
      }

      const dupExplicit = await postImport({
        format: "pr48_legacy",
        benchmark: { id: "dup-explicit" },
        cases: [
          { id: "CASE-001-dup", statement: "First" },
          { id: "CASE-001-dup", statement: "Second" },
        ],
      });
      expect(dupExplicit.status).toBe(400);
      expect(await dupExplicit.json()).toMatchObject({ error: { code: "invalid_request" } });

      const dupGenerated = await postImport({
        format: "pr48_legacy",
        benchmark: { id: "dup-generated" },
        cases: [
          { id: "same", statement: "First" },
          { id: "CASE-001-same", statement: "Second" },
        ],
      });
      expect(dupGenerated.status).toBe(400);
      expect(await dupGenerated.json()).toMatchObject({ error: { code: "invalid_request" } });

      const dupWorkspaceFile = await postImport({
        format: "pr48_legacy",
        benchmark: { id: "dup-file" },
        cases: [
          {
            id: "CASE-001-files",
            statement: "Check files",
            workspace_files: [{ rel_path: "notes.txt", content: "v1" }],
            files: [{ rel_path: "workspace/notes.txt", content: "v2" }],
          },
        ],
      });
      expect(dupWorkspaceFile.status).toBe(400);
      expect(await dupWorkspaceFile.json()).toMatchObject({ error: { code: "invalid_request" } });
    } finally {
      await stack.close();
    }
  });
});
