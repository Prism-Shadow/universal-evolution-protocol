/** Deterministic, network-free driver for the project CLI acceptance test. */
import { computeTargetEvidenceSha256 } from "../../packages/rsi-protocol/dist/index.js";
import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function createExperimentDrivers({ dataDir }) {
  return {
    async evaluateSide({ cases, experiment, splitName, side, skillBundle, baseBinding }) {
      assert.equal(cases.length, 1);
      assert.equal(skillBundle.name, "report");
      const text = skillBundle.files.find(f => f.rel_path === "SKILL.md").content;
      assert(text.includes("Local instructions"));
      assert.equal(text.includes("Keep totals"), side === "candidate");
      assert.equal(skillBundle.files.find(f => f.rel_path === "helper.txt").content, "preserved");
      const case_id = cases[0].case_id;
      const tag = [experiment.expId, splitName, case_id, side].join("-");
      appendFileSync(join(dataDir, "dispatch.log"), tag + "\n");
      const last = splitName === "holdout" && experiment.state.project.completed === 6 * experiment.runsPerCase;
      const wait = join(dataDir, last ? "wait-last" : "wait");
      for (let i = 0; i < 600 && existsSync(wait); i++) await delay(50);
      const comparison = experiment.state.project.comparison;
      const score = side === "baseline" ? 50 : comparison && splitName === "holdout" ? 25 : 100;
      const runs = Array.from({ length: experiment.runsPerCase }, (_, i) => {
        const run_id = tag + "-" + i;
        const digest = skillBundle.content_sha256;
        const levels = ["configured", "bound", "triggered"];
        if (!existsSync(join(dataDir, "missing-action"))) levels.push("acted");
        const entries = levels.map(coverage => ({
          run_id, target_id: experiment.targetId, binding_id: baseBinding.binding_id,
          expected_digest: digest, actual_digest: digest, coverage,
          ...(coverage === "acted" ? { call_id: "fixture-read", record_index: 0 } : {}),
        }));
        return { session_id: run_id, run_id, score, cost: 0, duration_ms: 1, target_run: {
          actual_binding: { ...baseBinding, digest }, target_evidence: entries,
          target_evidence_sha256: computeTargetEvidenceSha256(entries),
        } };
      });
      // Both real reference drivers share counter objects between equivalent domains.
      const counters = { available: runs.length, partial: 0, unavailable: 0, unknown: 0 };
      return {
        agent_state_version: skillBundle.content_sha256,
        case_scores: [{ case_id, score, runs, cost: 0, duration_ms: 2 }],
        data_coverage: { sessions: runs.length, excluded_sessions: 0, domains: {
          messages: counters, tool_calls: counters, skill_usage: counters, subagents: counters, raw_log: counters,
        } },
        metrics: { score, cost_usd: 0, duration_ms: 2, tokens: { input: 2, output: 2 } },
      };
    },
    async diagnoseDefects({ baselineEval, projectExcerpts }) {
      assert.deepEqual(projectExcerpts, ["Keep totals"]);
      return {
        summary: "Add the totals",
        clusters: [{ cluster_id: "sum", label: "totals", severity: "high",
          case_ids: baselineEval.case_scores.map(c => c.case_id), evidence_summary: "missing totals" }],
      };
    },
    async proposeCandidate({ baseBundle, projectExcerpts }) {
      assert.deepEqual(projectExcerpts, ["Keep totals"]);
      const md = baseBundle.files.find(f => f.rel_path === "SKILL.md");
      return {
        skill_bundle: { ...baseBundle, files: [{ ...md, content: md.content + "\nKeep totals\n" }] },
        rationale: "Preserve totals",
      };
    },
  };
}
