/** Deterministic, network-free driver for the project CLI acceptance test. */
import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function createExperimentDrivers({ dataDir }) {
  return {
    async evaluateSide({ cases, experiment, splitName, side, skillBundle }) {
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
      const runs = Array.from({ length: experiment.runsPerCase }, (_, i) =>
        ({ session_id: tag + "-" + i, score, cost: 0, duration_ms: 1 }));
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
