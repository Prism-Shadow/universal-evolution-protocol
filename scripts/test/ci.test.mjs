import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";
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
  assert.match(
    lint('import "@prismshadow/rsi-server";')[0],
    /Forbidden or undeclared dependency @prismshadow\/rsi-server; allowed workspace dependencies: rsi-protocol, rsi-eval-cell/,
  );
  assert.match(
    lint('require("@prismshadow/rsi-eval-cell");')[0],
    /Forbidden or undeclared dependency @prismshadow\/rsi-eval-cell; allowed workspace dependencies: rsi-protocol, rsi-eval-cell/,
  );
  assert.match(
    lintSource("packages/rsi-protocol/src/sample.ts", 'import "@prismshadow/rsi-eval-cell";', {})[0],
    /Forbidden or undeclared dependency @prismshadow\/rsi-eval-cell; allowed workspace dependencies: none/,
  );
  assert.match(
    lintSource("packages/rsi-server/src/sample.ts", 'import "@prismshadow/rsi-eval-cell";',
      { "@prismshadow/rsi-eval-cell": "workspace:^" })[0],
    /allowed workspace dependencies: rsi-protocol$/,
  );
  assert.equal(lintSource("packages/rsi-adapter/test/t.ts", 'it.only("a", () => {});', {}).length, 1);
});

test("browser checks must run, block failures and precede upload", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uep-workflows-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".github/workflows");
  cpSync(".github/workflows", dir, { recursive: true });
  assert.deepEqual(checkWorkflowSecurity(cwd), []);
  const ci = join(dir, "ci.yml");
  const originalCi = readFileSync(ci, "utf8");
  for (const breakGate of [
    job => { job.strategy.matrix.os = ["windows-latest"]; },
    job => { job.strategy.matrix.exclude = [{ os: "ubuntu-latest" }]; },
    job => { job["runs-on"] = "windows-latest"; },
    job => { job.steps.find(s => s.run === "pnpm check").run = "pnpm build"; },
  ]) {
    const config = parse(originalCi);
    breakGate(config.jobs.monorepo);
    writeFileSync(ci, stringify(config));
    assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("ci.yml")));
  }
  rmSync(ci);
  assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("ci.yml")));
  const workflow = (job, steps) => `permissions:\n  contents: read\njobs:\n  ${job}:\n    runs-on: ubuntu-latest\n    steps:\n${steps}\n`;
  const browser = "pnpm check:browser --no-build";
  for (const step of [
    `run: echo ok # ${browser}`,
    `run: ${browser} || true`,
    `if: false\n        run: ${browser}`,
    `continue-on-error: true\n        run: ${browser}`,
  ]) {
    writeFileSync(ci, workflow("monorepo", `      - run: pnpm check\n      - ${step}`));
    assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("ci.yml")), step);
  }
  writeFileSync(ci, workflow("monorepo", `      - run: pnpm check\n      - run: ${browser}`));
  assert.deepEqual(checkWorkflowSecurity(cwd), []);
  const extra = join(dir, "extra.yaml");
  writeFileSync(extra, "permissions:\n  contents: read\njobs:\n  check:\n    permissions: write-all\n");
  assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("extra.yaml")));
  rmSync(extra);
  const landing = "      - run: node ../scripts/check-browser.mjs --landing --no-build";
  const upload = "      - uses: actions/upload-pages-artifact@v3";
  const pages = join(dir, "deploy-pages.yml");
  writeFileSync(pages, workflow("build", `${upload}\n${landing}`));
  assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("deploy-pages.yml")));
  writeFileSync(pages, workflow("build", `${landing}\n${upload}`));
  assert.deepEqual(checkWorkflowSecurity(cwd), []);
  const release = join(dir, "release-plugin.yml");
  const original = readFileSync(release, "utf8");
  for (const breakGate of [
    jobs => { delete jobs["publish-npm"].needs; },
    jobs => { jobs.release.steps.find(s => s.run === "pnpm check").run = "pnpm build"; },
    jobs => { jobs.release.steps.find(s => s.run === "pnpm check").if = false; },
    jobs => { jobs.release.steps.find(s => s.run === "pnpm check")["continue-on-error"] = true; },
    jobs => { jobs.release.steps.push({ run: "npm pack --pack-destination .release" }); },
    jobs => { jobs.release.steps.find(s => s.run === "pnpm check").env = {}; },
    jobs => { jobs.release.steps.find(s => s.id === "pack").run = "echo skipped"; },
    jobs => {
      const pack = jobs.release.steps.find(s => s.id === "pack");
      pack.run = pack.run.replace("printf ", "# printf ");
    },
    jobs => { jobs.release.steps.find(s => s.uses?.startsWith("actions/upload-artifact@")).with.path = "other.tgz"; },
    jobs => { jobs.release.steps.find(s => s.with?.body_path).with.files = "other.tgz"; },
    jobs => { jobs.release.steps.find(s => s.id === "tag").if = false; },
    jobs => { jobs.release.steps.find(s => s.run?.includes("--notes")).run = "echo skipped"; },
    jobs => { jobs.release.steps.find(s => s.with?.body_path).with.generate_release_notes = true; },
  ]) {
    const workflow = parse(original);
    breakGate(workflow.jobs);
    writeFileSync(release, stringify(workflow));
    assert.ok(checkWorkflowSecurity(cwd).some(e => e.includes("release-plugin.yml")));
  }
});

test("tarball secret leak scanner enforces release boundaries", () => {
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
