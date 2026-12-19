import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { operations } = JSON.parse(readFileSync("packages/rsi-protocol/http-v1.json", "utf8"));

// The historical PRFC predates targets/1, asynchronous jobs and the standalone /v1 prefix.
for (const lang of ["", ".zh"]) {
  const doc = "docs/PRFC-0028-rsi-api" + lang + ".md";
  test(doc + " preserves the original v1 method, route and scope contract", () => {
    const declared = [];
    for (const row of readFileSync(doc, "utf8").split(/\r?\n/)) {
      if (!row.startsWith("|")) continue;
      const cells = row.split("|").map(s => s.replaceAll("`", "").trim());
      const [, method, route] = /^(GET|POST|DELETE) (\/\S+)$/.exec(cells[4]) ?? [];
      if (!method) continue;
      const name = cells[2];
      const op = operations[name];
      assert(op, name);
      declared.push(name);
      assert.equal(op.method, method, name);
      assert.equal(op.path, "/v1" + route.replace(/:(\w+)/g, "{$1}"), name);
      const scope = cells[6].match(/\b\w+:\w+\b/)?.[0];
      if (scope) assert.deepEqual(op.any_scope, [scope], name);
      else {
        assert.equal(name, "traces.push");
        assert.match(cells[6], /\bingest\b/);
        assert.deepEqual(op.any_scope, ["traces:push"]);
      }
    }
    const original = Object.keys(operations).filter(key => !key.startsWith("targets.") && key !== "eval.jobs.get");
    assert.deepEqual(declared.sort(), original.sort());
  });
}
