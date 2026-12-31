import { readFileSync } from "node:fs";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import { expect, it } from "vitest";
import { externalReport, recordExternal, type ExternalRecord } from "../src/experiments/external.js";
import { isExpired, makeHandoff, requireActive } from "../src/experiments/handoff.js";

it("pins the shipped handoff Skill and formats a public, actionable plan", () => {
  const row: Parameters<typeof makeHandoff>[0] = { projectId: "project", agentId: "agent", skillName: "review",
    benchmarkId: "bench", benchmarkContentSha256: "b".repeat(64), splitLocked: true, status: "ready",
    etag: "1", createdAt: "2026-12-28", updatedAt: "2026-12-28", expId: "exp_1", sourceId: "src", currentRound: 1, gatePolicy: "holdout_mean_gt_3pp_v1",
    evalEnvironment: "target_harness", runsPerCase: 3, runtime: { provider: "custom", model_id: "alias", thinking: "medium" },
    state: { split: { diagnostic: ["private-train"], holdout: ["private-test"] } } };
  const preview = { mode: "evolve", plan_id: "plan", target: { scope: "default", target_id: "skill:review",
    version: { binding_id: "review", digest: "a".repeat(64), generation: 1 } }, before: "private-content",
    execution: "external", algorithm: "skillopt", algorithm_version: "1", concurrency: 2, train_runs_per_case: 1, estimated_trials: 8,
    dynamic_trials: true, diagnostic: 1, holdout: 1 } as Parameters<typeof makeHandoff>[1];
  const now = new Date(0);
  const h = makeHandoff(row, preview, "canvas", "private-owner", now, "codex");
  const files = ["SKILL.md", "scripts/commands.mjs", "scripts/uep.mjs"];
  const digest = computeSkillBundleSha256(files.map(rel_path => ({ rel_path,
    bytes: readFileSync(new URL(`../../../skills/uep/${rel_path}`, import.meta.url)) })));
  expect(h.handoff_skill).toEqual({ source: "skills/uep", version: "1", files, digest });
  expect(h.prompt).toContain(`实验参数\n- 实验编号　${h.handoff_id}\n`);
  expect(h.prompt.split(h.handoff_id)).toHaveLength(2);
  expect(h.external.inputs).toMatchObject({
    handoff_id: h.handoff_id, exp_id: row.expId, round: 1, plan_id: preview.plan_id,
    canvas_id: "canvas", harness: "codex", provider: "custom", algorithm_version: "1",
    source_id: row.sourceId, digest: preview.target.version.digest, benchmark_digest: row.benchmarkContentSha256,
    split_digest: expect.stringMatching(/^[a-f0-9]{64}$/), student: "alias", algorithm: "skillopt", gate_policy: row.gatePolicy,
  });
  expect(h.prompt).toMatch(/^请阅读 UEP Skill，并根据以下实验参数，负责本次 RSI 优化实验。/);
  expect(h.prompt).toContain("被测 Agent　Codex CLI + alias（medium）");
  expect(h.prompt).not.toMatch(/node scripts|--report-file|"kind"|handoff_skill|digest|gate_policy|canvas_id/);
  expect(h.prompt).not.toMatch(/private-|capability|authorization|bearer|handoff\.mjs start|--action start/i);
  expect(() => requireActive(h, now)).not.toThrow();
  const later = new Date(31 * 60_000);
  expect(() => requireActive(h, later)).toThrow(/交接已失效/);
  const claimed = { status: "claimed" as const, claimed_at: now.toISOString() };
  expect(() => requireActive({ ...h, ...claimed }, later)).not.toThrow();
  expect(() => requireActive({ ...h, ...claimed }, new Date(86_400_000))).toThrow(/交接已失效/);
  const changed = JSON.parse(JSON.stringify(h));
  changed.handoff_skill.digest = "77cf867e0588a39f740c0b2eaf7b05ce318e644fe5604816aa8fff0017464c0a";
  expect(() => requireActive({...changed,...claimed},later)).not.toThrow();
  expect(() => requireActive(changed,now)).toThrow();
  expect(() => requireActive({...changed,...claimed},new Date(86_400_000))).toThrow();
  changed.handoff_skill.digest = "0".repeat(64);
  expect(() => requireActive({...changed,...claimed},later)).toThrow();
  expect(isExpired(changed, now)).toBe(true);
  expect(() => requireActive(changed, now)).toThrow(/交接已失效/);
  delete changed.handoff_skill;
  expect(() => requireActive(changed, now)).toThrow(/交接已失效/);
});

it("accepts every documented handoff example through the actual external report contract", () => {
  const skill = readFileSync(new URL("../../../skills/uep/SKILL.md", import.meta.url), "utf8");
  expect(skill).toContain("实验编号");
  for (const action of ["status", "claim", "inputs", "report", "recheck"]) expect(skill).toContain(action);
  expect(skill).toContain('node "$helper" handoff HANDOFF_ID --action report --report-file PATH');
  const samples = skill.match(/```jsonl\n([\s\S]+?)\n```/)![1]!.split("\n");
  const row = {
    state: { split: { diagnostic: ["train-1"], holdout: ["test-1"] }, train_runs_per_case: 1 },
    runsPerCase: 2, status: "running",
  };
  const data: ExternalRecord = { before: "V0", inputs: {}, trials: {} };
  for (const line of samples) recordExternal(row, data, JSON.parse(line));
  expect(externalReport(row, data)).toMatchObject({
    status: "completed", verified: false, final_candidate_id: "V1",
    test: { baseline: { score_mean: 65 }, candidate: { score_mean: 85 } },
    mean_delta: 20, trial_progress: { scored: 6, planned: 6 },
  });
});
