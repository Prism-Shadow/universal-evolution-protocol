import assert from "node:assert/strict";
import test from "node:test";
import { anonymize } from "../ablation/grade.mjs";
import { isText, plan } from "../ablation/prepare.mjs";
import { scorecard } from "../ablation/score.mjs";
import { auditCommands } from "../ablation/audit.mjs";

test("separates broad scans from targeted reads and catches masked tool failures", () => {
  const command = (id, cmd, output = "") => ({ type: "item.completed", item: {
    id, type: "command_execution", command: cmd, aggregated_output: output, exit_code: 0,
  } });
  const audit = auditCommands([
    command("a", "rg -n fit plugins/", "plugin/design.md:14:fit"),
    command("b", "head -10 README.md"),
    command("c", "python3 check.py; true", "bash: line 1: python3: command not found"),
    command("d", "git show HEAD:old.md"),
  ], ["plugin/design.md", "README.md"]);
  assert.deepEqual(audit.targeted, ["README.md"]);
  assert.deepEqual(audit.missingTools, ["python3"]);
  assert.deepEqual(audit.review, ["d"]);
});

function results(input) {
  return Object.entries(input).flatMap(([condition, tasks]) => tasks.flatMap((values, index) =>
    values.map((score, i) => ({ task: Object.keys(plan.tasks)[index], condition, score, round: i + 1 }))));
}

const scores = n => [n, n, n];

test("prefers a smaller context unless the task medians support the preregistered gain", () => {
  const C = [scores(80), scores(80)];
  const A = [scores(92), scores(79)];
  assert.equal(scorecard(results({ A, B: [scores(81), scores(82)], C })).winner, "C");
  const rows = results({ A, B: [scores(80), scores(84)], C });
  assert.equal(scorecard(rows).winner, "B");
  rows.find(row => row.condition === "B").critical = true;
  assert.equal(scorecard(rows).winner, "C");
  assert.throws(() => scorecard(rows.slice(1)));
});

test("sensitivity check marks an unstable trial and prevents confident pruning", () => {
  const rows = results({ A: [scores(70), scores(71)], B: [[80, 84, 84], scores(80)], C: [scores(80), scores(80)] });
  assert.equal(scorecard(rows).stable, false);
});

test("blind packets drop commit and ref identifiers, keeping the implementation", () => {
  const cleaned = anonymize("index 576d134..2f17601 100644\n+function run() {}\n+refs/heads/codex/topic\n+" + "a".repeat(40));
  assert.match(cleaned, /function run/);
  assert.doesNotMatch(cleaned, /576d134|codex\/topic|a{40}/);
  assert(isText("skills/uep/agents/openai.yaml"));
  assert(!isText("skills/uep/scripts/uep.mjs"));
  assert(!isText("benchmarks/catalog.json"));
});
