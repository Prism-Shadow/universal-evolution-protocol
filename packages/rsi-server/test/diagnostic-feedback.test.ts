import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { diagnosticCase, repeatStatistics, selectActions, trialFeedback } from "../src/experiments/diagnostic-feedback.js";
import { attributionReader, repairable } from "../src/experiments/diagnostic-attribution.js";
import { readHarborFeedback, storedHarborFeedback } from "../src/experiments/drivers/harbor-feedback.js";
import { requestModel, type RecoveryContext } from "../src/project/recovery.js";
import type { SideEvalOutput } from "../src/experiments/engine.js";

type Case = SideEvalOutput["case_scores"][number];

function sample(scores: number[]): Case {
  return {
    case_id: "A", score: repeatStatistics(scores).mean!, duration_ms: 1, cost: null,
    runs: scores.map((score, i) => ({ session_id: "s" + i, duration_ms: 1, cost: null, score })),
  };
}

describe("Harbor diagnostic reports", () => {
  let dir: string;
  const save = (name: string, content: string) => writeFile(path.join(dir, "verifier", name), content);
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rsi-feedback-"));
    await mkdir(path.join(dir, "verifier"));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("keeps checkpoint scores even with empty stdout and never guesses a checkpoint's meaning", async () => {
    await save("test-stdout.txt", "");
    await save("breakdown.json", JSON.stringify([
      { name: "grade_checkpoint2", result: 1, total: 1 },
      { name: "grade_checkpoint3", result: 1, total: 1, expected: "private answer" },
      { name: "grade_checkpoint4", result: 0, total: 2, script: "private code" },
    ]));
    const report = await readHarborFeedback(dir, 50);
    expect(report).toMatchObject({ quality: "structured", issues: [], checks: [
      { id: "grade_checkpoint2", status: "passed" },
      { id: "grade_checkpoint3", status: "passed" },
      { id: "grade_checkpoint4", earned: 0, possible: 2, status: "failed" },
    ] });
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("combines CTRF and log evidence without exposing the test body, identity or credential", async () => {
    await save("ctrf.json", JSON.stringify({ results: { tests: [
      { name: "private path", status: "failed", message: "format mismatch, private reference", trace: "private" },
      { status: "skipped" },
    ] } }));
    await save("test-stdout.txt", "0");
    await save("evaluation.log", "format mismatch for private@example.org\nAPI_KEY=private");
    const report = await readHarborFeedback(dir, 0);
    expect(report.checks).toMatchObject([{ source: "ctrf", status: "failed", category: "format" }, { status: "skipped" }]);
    expect(report.detail).toContain("format mismatch");
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("revalidates stored reports instead of forwarding arbitrary fields from an old summary", () => {
    const restored = storedHarborFeedback(50, {
      checks: [{ source: "breakdown", id: "grade_checkpoint4", earned: 0, possible: 2, stored_answer: "private" },
        { source: "ctrf", id: "test_24", status: "failed", category: "format", trace: "private" }],
      issues: ["private", "ctrf.json:invalid"], detail: "API_KEY=private", message: "private",
    }, "");
    expect(restored?.checks).toMatchObject([{ id: "grade_checkpoint4" }, { id: "test_24", category: "format" }]);
    expect(restored?.issues).toEqual(["ctrf.json:invalid"]);
    expect(JSON.stringify(restored)).not.toContain("private");
    expect(storedHarborFeedback(0, { checks: 1 }, "0")).toMatchObject({ quality: "score_only", issues: ["invalid_summary"] });
    expect(storedHarborFeedback(0, undefined, "legacy")).toBeUndefined();
  });

  it("distinguishes no feedback from numeric logs, retaining malformed and conflicting evidence as warnings", async () => {
    expect((await readHarborFeedback(dir, 0)).quality).toBe("missing");
    await save("evaluation.log", "0\n");
    await save("ctrf.json", "{");
    expect(await readHarborFeedback(dir, 0)).toMatchObject({ quality: "score_only", issues: ["ctrf.json:invalid"] });
    await save("breakdown.json", JSON.stringify([{ name: "private", result: 0, total: 1 }, { result: 3, total: 1 }]));
    const report = await readHarborFeedback(dir, 100);
    expect(report.quality).toBe("conflict");
    expect(report.checks).toEqual([{ id: "item_1", source: "breakdown", status: "failed", earned: 0, possible: 1 }]);
    expect(report.issues).toContain("breakdown.json:invalid");
  });

  it("distinguishes linked files and dangling links from absent feedback", async () => {
    await writeFile(path.join(dir, "private"), "do not follow");
    await link(path.join(dir, "private"), path.join(dir, "verifier", "evaluation.log"));
    await symlink(path.join(dir, "absent"), path.join(dir, "verifier", "test-stdout.txt"), "file");
    const report = await readHarborFeedback(dir, 0);
    expect(report.issues.sort()).toEqual(["evaluation.log:unreadable", "test-stdout.txt:unreadable"]);
    expect(report.quality).toBe("missing");
    expect(JSON.stringify(report)).not.toContain("do not follow");
  });

  it("rejects links and oversized reports and keeps late failures in bounded feedback", async () => {
    await writeFile(path.join(dir, "private"), "do not follow");
    await symlink(path.join(dir, "private"), path.join(dir, "verifier", "test-stdout.txt"));
    await save("breakdown.json", "x".repeat(300_000));
    await save("ctrf.json", JSON.stringify({ results: { tests: [
      ...Array.from({ length: 60 }, () => ({ status: "passed" })), { status: "failed" },
    ] } }));
    const report = await readHarborFeedback(dir, 0);
    expect(report.issues).toEqual(expect.arrayContaining(["breakdown.json:oversize", "test-stdout.txt:unreadable", "checks:truncated"]));
    expect(report.checks).toHaveLength(32);
    expect(report.checks[0]?.status).toBe("failed");
    expect(JSON.stringify(report)).not.toContain("do not follow");
  });
});

describe("repeated diagnostic evidence", () => {
  it("uses sample variance, keeping missing, stable failure and stable success distinct", () => {
    expect(repeatStatistics([])).toMatchObject({ count: 0, mean: null, sample_variance: null });
    expect(repeatStatistics([100]).sample_stddev).toBeNull();
    expect(repeatStatistics([0, 0, 0])).toMatchObject({ mean: 0, sample_stddev: 0 });
    expect(repeatStatistics([100, 100, 100])).toMatchObject({ mean: 100, sample_stddev: 0 });
    const mixed = repeatStatistics([0, 100, 0]);
    expect(mixed.sample_variance).toBeCloseTo(3333.3333);
    expect(mixed.sample_stddev).toBeCloseTo(57.735);
  });

  it("keeps an early error and the final operation in a long trajectory", () => {
    const calls = ["first error", ...Array.from({ length: 94 }, () => "probe"), "verified final"];
    expect(selectActions(calls, 20)).toHaveLength(20);
    expect(selectActions(calls, 20)).toEqual(expect.arrayContaining(["first error", "verified final"]));
  });

  it("retains the third trial on correction, joins by session and excludes holdout", async () => {
    const c = sample([100, 100, 0]);
    c.harbor_evidence = [2, 0, 1].map(i => ({
      session_id: "s" + i, score: c.runs[i]!.score, tool_calls: ["verify " + i],
      verifier_tail: i === 2 ? "final mismatch" : "pass",
    }));
    const ctx: RecoveryContext = {
      previous: { round: 1, status: "diagnostic_rejected",
        diagnostic_candidate: { case_scores: [c] }, holdout_candidate: { summary: "holdout-secret" } } as RecoveryContext["previous"],
      recovery: { policy: "auto", retries: [], attempts: [{
        candidate_hash: "v1", score: c.score, tokens: { input: 0, output: 0 },
        cases: [{ case_id: "A", baseline: 100, candidate: c.score }],
      }] },
      pausing: () => false, emit: () => {},
    };
    const feedback = await requestModel(ctx, "diagnose", async f => f);
    expect(feedback?.previous?.cases?.[0]).toMatchObject({
      statistics: { count: 3 }, grader_feedback: ["pass", "final mismatch"],
      trials: [{ score: 100 }, { score: 100 }, {
        ref: "candidate:A:3", score: 0, feedback: { detail: "final mismatch" }, actions: ["verify 2"],
      }],
    });
    expect(JSON.stringify(feedback)).not.toContain("holdout-secret");
    const read = attributionReader([diagnosticCase(sample([100]), "baseline")], feedback);
    const finding = { kind: "skill_gap", evidence_refs: ["candidate:A:3"], hypothesis: "Missing check", preserve: [] };
    expect(read(finding, ["A"]).attribution?.kind).toBe("skill_gap");
  });

  it("validates cited trial ownership and separates a score from a verified defect", () => {
    const c = sample([0, 100]);
    c.harbor_evidence = [{ session_id: "s0", score: 0, tool_calls: [], verifier_tail: "0" }];
    const read = attributionReader([diagnosticCase(c, "baseline")]);
    const finding = { kind: "skill_gap", evidence_refs: ["baseline:A:1"], hypothesis: "Unknown cause", preserve: [] };
    const attr = read(finding, ["A"]);
    expect(attr.attribution?.kind).toBe("insufficient_evidence");
    expect(repairable({ cluster_id: "c", case_ids: ["A"], label: "test", severity: "high", evidence_summary: "0", ...attr })).toBe(false);
    for (const ref of ["candidate:A:1", "baseline:B:1", "baseline:A:3", "holdout:A:1"]) {
      expect(() => read({ ...finding, evidence_refs: [ref] }, ["A"])).toThrow(/reference/);
    }
    expect(() => read(finding, ["A", "B"])).toThrow(/reference/);
    expect(() => read({ ...finding, kind: "anything" }, ["A"])).toThrow(/reference/);
    expect(read(undefined, ["A"])).toEqual({});
  });

  it("only explores a concrete hypothesis supported by an unconflicted trace", () => {
    const c = sample([0]);
    const row = { session_id: "s0", score: 0, tool_calls: ["run query"], verifier_tail: "0" };
    const finding = { evidence_refs: ["baseline:A:1"], hypothesis: "Unknown", preserve: [] };
    function allowed(kind: string, experiment?: unknown) {
      const read = attributionReader([diagnosticCase(c, "baseline")]);
      return repairable({ cluster_id: "c", case_ids: ["A"], label: "check", severity: "high",
        evidence_summary: "query", ...read({ ...finding, kind, experiment }, ["A"]) });
    }
    c.harbor_evidence = [row];
    for (const kind of ["execution_lapse", "insufficient_evidence"]) {
      expect(allowed(kind, "Verify the output before submitting")).toBe(true);
      expect(allowed(kind)).toBe(false);
      expect(allowed(kind, null)).toBe(false);
      expect(allowed(kind, "   ")).toBe(false);
      for (const invalid of [{ edit: "Verify" }, ["Verify"], 1, true]) {
        expect(() => allowed(kind, invalid)).toThrow(expect.objectContaining({ reason: "invalid_clusters" }));
      }
    }
    expect(allowed("environment", "retry")).toBe(false);
    expect(allowed("grader_dispute", "retry")).toBe(false);
    expect(allowed("environment", { edit: "retry" })).toBe(false);
    const readOld = attributionReader([diagnosticCase(c, "baseline")], undefined, "uepopt");
    for (const kind of ["execution_lapse", "insufficient_evidence"]) {
      const old = readOld({ ...finding, kind, experiment: "Verify the output" }, ["A"]);
      expect(old.attribution?.experiment).toBeUndefined();
    }
    expect(readOld({ ...finding, kind: "skill_gap" }, ["A"]).attribution?.kind).toBe("skill_gap");
    c.harbor_evidence = [{ ...row, tool_calls: [] }];
    expect(allowed("insufficient_evidence", "guess")).toBe(false);
    expect(allowed("insufficient_evidence", { edit: "guess" })).toBe(false);
    c.harbor_evidence = [row, row];
    expect(allowed("execution_lapse", "retry")).toBe(false);
  });

  it("refuses conflicting session joins without changing authoritative scores", () => {
    const c = sample([0, 100]);
    const first = { session_id: "s0", score: 0, verifier_tail: "untrusted", tool_calls: [] };
    c.harbor_evidence = [first, { ...first, score: 100 }, { ...first, session_id: "s1" }];
    const { trials } = diagnosticCase(c, "baseline");
    expect(trials).toMatchObject([
      { score: 0, feedback: { quality: "conflict", issues: ["duplicate_session"] } },
      { score: 100, feedback: { quality: "conflict", issues: ["score_mismatch"] } },
    ]);
    expect(JSON.stringify(trials)).not.toContain("untrusted");
  });

  it("does not invent a failure explanation from conflicted feedback", () => {
    const c = sample([0]);
    c.harbor_evidence = [{ session_id: "s0", score: 0, tool_calls: ["verify"],
      feedback: trialFeedback(0, "ok", [{ source: "ctrf", id: "test_1", status: "passed" }]) }];
    const read = attributionReader([diagnosticCase(c, "baseline")]);
    expect(read({ kind: "skill_gap", evidence_refs: ["baseline:A:1"], hypothesis: "conflict", preserve: [] }, ["A"]))
      .toMatchObject({ attribution: { kind: "insufficient_evidence" } });
  });
});
