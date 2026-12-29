import { readFileSync } from "node:fs";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import { expect, it } from "vitest";
import { makeHandoff, requireActive } from "../src/experiments/handoff.js";

it("pins the shipped handoff Skill in the prompt without disclosing private inputs", () => {
  const row: Parameters<typeof makeHandoff>[0] = { projectId: "project", agentId: "agent", skillName: "review",
    benchmarkId: "bench", benchmarkContentSha256: "b".repeat(64), splitLocked: true, status: "ready",
    etag: "1", createdAt: "2026-12-28", updatedAt: "2026-12-28", expId: "exp_1", sourceId: "src", currentRound: 1, gatePolicy: "holdout_mean_gt_3pp_v1",
    evalEnvironment: "target_harness", runsPerCase: 2, runtime: { provider: "custom", model_id: "alias", thinking: "medium" },
    state: { split: { diagnostic: ["private-train"], holdout: ["private-test"] } } };
  const preview = { mode: "evolve", plan_id: "plan", target: { scope: "default", target_id: "skill:review",
    version: { binding_id: "review", digest: "a".repeat(64), generation: 1 } }, before: "private-content",
    max_trials: 10, diagnostic: 1, holdout: 1 } as Parameters<typeof makeHandoff>[1];
  const now = new Date(0);
  const h = makeHandoff(row, preview, "canvas", "private-owner", now, "codex");
  const files = ["SKILL.md", "scripts/handoff.mjs"];
  const digest = computeSkillBundleSha256(files.map(rel_path => ({ rel_path,
    bytes: readFileSync(new URL(`../../../skills/uep/${rel_path}`, import.meta.url)) })));
  expect(h.handoff_skill).toEqual({ source: "skills/uep", version: "1", files, digest });
  expect(JSON.parse(h.prompt.split("\n")[1]!)).toMatchObject({ handoff_id: h.handoff_id, handoff_skill: h.handoff_skill });
  for (const action of ["status", "claim", "start", "recheck"]) expect(h.prompt).toContain(`node /uep/scripts/handoff.mjs ${action}`);
  expect(h.prompt).not.toMatch(/private-|capability|authorization|bearer|token/i);
  expect(() => requireActive(h, now)).not.toThrow();
  const later = new Date(31 * 60_000);
  const external = makeHandoff(row, { ...preview, execution: "external", train_runs_per_case: 1 },
    "canvas", "private-owner", now, "codex");
  expect(() => requireActive(external, later)).toThrow(/交接已失效/);
  const claimed = { status: "claimed" as const, claimed_at: now.toISOString() };
  expect(() => requireActive({ ...h, ...claimed }, later)).toThrow(/交接已失效/);
  expect(() => requireActive({ ...external, ...claimed }, later)).not.toThrow();
  expect(() => requireActive({ ...external, ...claimed }, new Date(86_400_000))).toThrow(/交接已失效/);
  const changed = JSON.parse(JSON.stringify(h));
  changed.handoff_skill.digest = "0".repeat(64);
  expect(() => requireActive(changed, now)).toThrow(/交接已失效/);
  delete changed.handoff_skill;
  expect(() => requireActive(changed, now)).toThrow(/交接已失效/);
});
