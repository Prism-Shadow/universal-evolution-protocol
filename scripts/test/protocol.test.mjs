import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { operations } = JSON.parse(readFileSync("packages/rsi-protocol/http-v1.json", "utf8"));

for (const lang of ["", ".zh"]) {
  const doc = "docs/PRFC-0028-rsi-api" + lang + ".md";
  test(doc + " matches every v1 method, route, service and accepted scope", () => {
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
      assert.equal(cells[3] === "Adapter" ? "rsi-adapter" : "rsi-server", op.service, name);
      assert.deepEqual(cells[6].split(" / "), op.any_scope, name);
    }
    assert.deepEqual(declared.sort(), Object.keys(operations).sort());
  });
}
