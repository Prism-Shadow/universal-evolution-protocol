import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LOCKSTEP_PACKAGE_PATHS,
  bumpSemver,
  checkVersionConsistency,
  compareSemver,
  isValidCalver,
  nextCalver,
  parseSemver,
} from "../lib/versions.mjs";
import { fileURLToPath } from "node:url";
import { runReleaseChecks } from "../release.mjs";

test("parseSemver, compareSemver, and bumpSemver enforce strict X.Y.Z SemVer", () => {
  assert.deepEqual(parseSemver("0.3.2"), { major: 0, minor: 3, patch: 2, raw: "0.3.2" });
  assert.equal(parseSemver("v0.3.2"), null);
  assert.equal(parseSemver("01.2.3"), null);
  assert.equal(parseSemver("0.3.2-alpha.1"), null);
  assert.equal(parseSemver("1.2"), null);

  assert.equal(compareSemver("0.3.1", "0.3.2"), -1);
  assert.equal(compareSemver("0.3.2", "0.3.2"), 0);
  assert.equal(compareSemver("1.0.0", "0.9.9"), 1);

  assert.equal(bumpSemver("0.3.2", "patch"), "0.3.3");
  assert.equal(bumpSemver("0.3.2", "minor"), "0.4.0");
  assert.equal(bumpSemver("0.3.2", "major"), "1.0.0");
  assert.equal(bumpSemver("0.3.2", "0.5.1"), "0.5.1");
  assert.equal(bumpSemver("0.3.2", "v0.5.1"), "0.5.1");
  assert.throws(() => bumpSemver("0.3.2", "invalid"));
});

test("isValidCalver and nextCalver enforce real calendar dates and monotonic sequence", () => {
  assert.equal(isValidCalver("2026.12.25.4"), true);
  assert.equal(isValidCalver("2026.02.28.1"), true);
  assert.equal(isValidCalver("2026.02.29.1"), false);
  assert.equal(isValidCalver("2026.13.01.1"), false);
  assert.equal(isValidCalver("2026.12.25.0"), false);
  assert.equal(isValidCalver("2026.12.25.01"), false);
  assert.equal(isValidCalver("2026-12-25-1"), false);

  assert.equal(nextCalver("2026.12.25.4", "2026.12.25"), "2026.12.25.5");
  assert.equal(nextCalver("2026.12.25.4", "2026.12.26"), "2026.12.26.1");
  assert.equal(nextCalver("2026.12.25.4", "2026.12.20"), "2026.12.25.5");
});

function releaseFixture(t) {
  const tmp = mkdtempSync(path.join(tmpdir(), "uep-ver-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  for (const rel of LOCKSTEP_PACKAGE_PATHS) {
    const abs = path.join(tmp, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify({ name: path.basename(path.dirname(rel)) || "root", version: "0.3.2" }));
  }
  const wbPath = path.join(tmp, "plugins/rsi-experiment-workbench/workbenches/rsi-experiment/package.json");
  mkdirSync(path.dirname(wbPath), { recursive: true });
  writeFileSync(wbPath, JSON.stringify({ version: "1.0.0", penguin: { version: "2026.12.25.4" } }));

  for (const skill of ["rsi-workbench", "uep-benchmark-extract"]) {
    const skillPath = path.join(tmp, "plugins/rsi-experiment-workbench/skills", skill, "SKILL.md");
    mkdirSync(path.dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, `---\nname: ${skill}\nversion: 2026.12.25.1\n---\n`);
  }

  return tmp;
}

test("checkVersionConsistency passes on the repository and catches version drift", (t) => {
  assert.deepEqual(checkVersionConsistency(process.cwd()), []);
  const tmp = releaseFixture(t);
  assert.deepEqual(checkVersionConsistency(tmp), []);

  writeFileSync(
    path.join(tmp, "packages/rsi-stack/package.json"),
    JSON.stringify({ name: "@prismshadow/rsi-stack", version: "0.2.20" }),
  );
  const drift = checkVersionConsistency(tmp);
  assert.equal(drift.length, 1);
  assert.match(drift[0], /packages\/rsi-stack\/package\.json version '0\.2\.20' does not match/);
});

const cli = fileURLToPath(new URL("../release.mjs", import.meta.url));

function releaseRepo(t) {
  const cwd = releaseFixture(t);
  const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const git = (...args) => run("git", args);
  const release = (...args) => run(process.execPath, [cli, ...args]);
  writeFileSync(path.join(cwd, "CHANGELOG.md"), "## [v0.3.2] - 2026-12-25\n\n- Older notes\n");
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgSign", "false");
  git("add", ".");
  git("commit", "-qm", "Baseline");
  git("tag", "v0.3.2");
  return { cwd, git, release };
}

test("release preparation runs the invoking pnpm CLI with the prepared version", t => {
  const { cwd, git } = releaseRepo(t);
  const pnpm = path.join(cwd, "test pnpm.cjs");
  writeFileSync(pnpm, `
    const assert = require("node:assert/strict");
    assert.deepEqual(process.argv.slice(2), ["run", "check"]);
    assert.equal(require("./package.json").version, "0.3.3");
    console.log("Checked prepared release");
  `);
  git("add", ".");
  git("commit", "-qm", "Install test runner");
  const output = execFileSync(process.execPath, [cli, "patch", "--prepare"], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, npm_execpath: pnpm },
  });
  assert.match(output, /Checked prepared release[\s\S]*Prepared release v0\.3\.3/);
  assert.deepEqual(checkVersionConsistency(cwd), []);
  assert.equal(git("tag", "--list"), "v0.3.2");
});

test("release preparation reports check failures without announcing success", t => {
  const { cwd, git } = releaseRepo(t);
  const pnpm = path.join(cwd, "test pnpm.cjs");
  writeFileSync(pnpm, "process.exitCode = 23;");
  git("add", ".");
  git("commit", "-qm", "Install failing test runner");
  assert.throws(() => execFileSync(process.execPath, [cli, "patch", "--prepare"], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, npm_execpath: pnpm },
  }), error => {
    assert.match(error.stderr, /pnpm check failed during release --prepare \(exit 23\)/);
    assert.doesNotMatch(error.stdout, /Prepared release/);
    return true;
  });
  assert.throws(() => runReleaseChecks(path.join(cwd, "missing-directory")), /ENOENT/);
});

test("release preview is read-only and preparation can be repeated at the next version", t => {
  const { cwd, git, release } = releaseRepo(t);
  const changed = "plugins/rsi-experiment-workbench/skills/rsi-workbench/example.md";
  writeFileSync(path.join(cwd, changed), "example");
  git("add", changed);
  git("commit", "-qm", "Add example");
  const preview = () => JSON.parse(release("patch", "--dry-run", "--json"));
  const plan = preview();
  assert.equal(plan.nextSemver, "0.3.3");
  assert.deepEqual(plan.calverTargets.filter(target => target.changed).map(target => target.id), ["skill:rsi-workbench"]);
  assert.equal(release("--notes"), "- Older notes");
  assert.equal(git("status", "--porcelain"), "");
  release("patch", "--prepare", "--no-check");
  for (const file of LOCKSTEP_PACKAGE_PATHS) {
    assert.equal(JSON.parse(readFileSync(path.join(cwd, file), "utf8")).version, "0.3.3");
  }
  assert.equal(release("--notes"), "### Changed\n- Add example");
  assert.equal(release("--notes", "v0.3.2"), "- Older notes");
  assert.throws(() => release("--tag"), /not clean/);
  git("commit", "-qam", "Release patch");
  release("--tag");
  assert.equal(git("cat-file", "-t", "refs/tags/v0.3.3"), "tag");
  assert.equal(git("rev-parse", "v0.3.3^{commit}"), git("rev-parse", "HEAD"));
  assert.throws(() => release("--tag"), /already exists/);
  assert.equal(preview().nextSemver, "0.3.4");
  assert.ok(preview().calverTargets.every(target => !target.changed));
});

test("a first release bumps all CalVer targets even after an unrelated commit", t => {
  const { cwd, git, release } = releaseRepo(t);
  git("tag", "-d", "v0.3.2");
  writeFileSync(path.join(cwd, "plugins/rsi-experiment-workbench/skills/rsi-workbench/example.md"), "example");
  git("add", ".");
  git("commit", "-qm", "Update Skill");
  git("commit", "--allow-empty", "-qm", "Unrelated change");
  const plan = JSON.parse(release("--dry-run", "--json"));
  assert.equal(plan.baseTag, null);
  assert.ok(plan.calverTargets.every(target => target.changed && target.current !== target.next));
});

test("a newer tag on an unrelated branch cannot set the release baseline", t => {
  const { git, release } = releaseRepo(t);
  git("checkout", "-qb", "other-release");
  git("commit", "--allow-empty", "-qm", "Other release");
  git("tag", "v1.0.0");
  git("checkout", "-q", "--detach", "v0.3.2");
  const plan = JSON.parse(release("--dry-run", "--json"));
  assert.equal(plan.baseTag, "v0.3.2");
  assert.ok(plan.calverTargets.every(target => !target.changed));
});

test("conflicting release modes and non-increasing versions cannot write files", t => {
  const { git, release } = releaseRepo(t);
  for (const args of [["--dry-run", "--prepare"], ["0.3.2", "--prepare"], ["0.2.0", "--prepare"]]) {
    assert.throws(() => release(...args, "--no-check"), /mode|greater/);
    assert.equal(git("status", "--porcelain"), "");
  }
});
