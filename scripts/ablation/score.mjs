import { strict as assert } from "node:assert";
import { plan } from "./prepare.mjs";

const median = (values) => {
  const ordered = values.toSorted((a, b) => a - b);
  const mid = (ordered.length - 1) / 2;
  return (ordered[Math.floor(mid)] + ordered[Math.ceil(mid)]) / 2;
};

export function decide(rows, omit = 0) {
  const scores = {};
  let winner = null;
  for (const key of ["C", "B", "A"]) {
    const group = rows.filter(r => r.condition === key && r.round !== omit);
    const medians = {};
    for (const task of Object.keys(plan.tasks)) {
      const taskRows = group.filter(r => r.task === task);
      const n = plan.replicates - (omit ? 1 : 0);
      assert.equal(taskRows.length, n);
      assert.equal(new Set(taskRows.map(r => r.round)).size, n);
      assert(taskRows.every(r => Number.isFinite(r.score) && r.score >= 0 && r.score <= 100));
      medians[task] = median(taskRows.map(r => r.score));
    }
    const vals = Object.values(medians);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const critical = group.some(r => r.critical);
    const prior = scores[winner];
    scores[key] = { medians, mean, critical };
    if (!critical && (!prior || (mean - prior.mean >= plan.cutoff &&
        Object.keys(medians).every(t => medians[t] >= prior.medians[t])))) winner = key;
  }
  return { scores, winner };
}

export function scorecard(rows) {
  const result = decide(rows);
  const leaveOneOut = Array.from({ length: plan.replicates }, (_, i) => decide(rows, i + 1).winner);
  return { ...result, leaveOneOut, stable: leaveOneOut.every(w => w === result.winner) };
}
