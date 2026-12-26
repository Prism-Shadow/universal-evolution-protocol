import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertStable, snapshot } from "../check.mjs";
import { checkWorkflowSecurity, lintPromises, lintSource } from "../check-source.mjs";
import { isForbiddenPackPath, scanTextForSecretLeaks } from "../pack-check.mjs";

test("repository and Skill scripts parse even when their stages do not run", () => {
  for (const file of globSync(["scripts/**/*.mjs", "skills/*/scripts/**/*.mjs"])) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  }
});

test("a build cannot create, change, or remove source files, even on a dirty checkout", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uep-build-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (file, contents) => writeFileSync(join(cwd, file), contents);
  execFileSync("git", ["init", "-q"], { cwd });
  put(".gitignore", "*.ignored\n");
  put("tracked", "1");
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "."], { cwd });
  put("tracked", "local edit");
  put("existing", "user data");
  const before = snapshot(cwd);
  put("generated.ignored", "output");
  assertStable(before, snapshot(cwd));
  put("tracked", "edited");
  put("new", "unexpected");
  rmSync(join(cwd, "existing"));
  assert.throws(() => assertStable(before, snapshot(cwd)), (err) =>
    ["tracked", "new", "existing"].every((path) => err.message.includes(path)));
});

test("promise calls require rejection handling or explicit discard", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uep-lint-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "example.ts");
  writeFileSync(file, [
    "async function work() { return 1 }",
    "work();",
    "work().then(() => {});",
    "work().catch(() => {});",
    "work().then(() => {}, () => {});",
    "void work();",
    "async function caller() { await work(); }",
  ].join("\n"));
  assert.deepEqual(lintPromises([file]).map(e => e.split(file + ":")[1].split(" ")[0]), ["2", "3"]);
});

test("imports, type imports, re-exports and dynamic imports obey package boundaries", () => {
  const lint = (code) => lintSource("packages/rsi-adapter/src/sample.ts", code,
    { "@prismshadow/rsi-protocol": "workspace:^" });
  assert.deepEqual(lint('import type { A } from "@prismshadow/rsi-protocol/types";'), []);
  for (const source of [
    'import "@prismshadow/rsi-server";',
    'export * from "../../rsi-server/src/index.js";',
    'type X = import("@prismshadow/penguin-core").X;',
    'void import("@prismshadow/rsi-stack/bin");',
    'require("@prismshadow/rsi-eval-cell");',
  ]) assert.equal(lint(source).length, 1, source);
  assert.equal(lintSource("packages/rsi-adapter/test/t.ts", 'it.only("a", () => {});', {}).length, 1);
});

test("workflow security and tarball secret leak scanners enforce release boundaries", () => {
  assert.deepEqual(checkWorkflowSecurity(process.cwd()), []);
  assert.equal(isForbiddenPackPath("package/.env.local"), true);
  assert.equal(isForbiddenPackPath("package/workbench-handoff.json"), true);
  assert.equal(isForbiddenPackPath("package/cert.pem"), true);
  assert.equal(isForbiddenPackPath("package/dist/index.js"), false);
  assert.equal(scanTextForSecretLeaks("package/dist/index.js", "const x = 1;").length, 0);
  assert.equal(
    scanTextForSecretLeaks(
      "package/dist/index.js",
      `{"console_token":"${"a".repeat(64)}"}`,
    ).length,
    1,
  );
});
