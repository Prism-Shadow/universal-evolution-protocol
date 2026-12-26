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
import { extractReleaseNotes, upsertChangelogSection } from "../release.mjs";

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

test("checkVersionConsistency passes on the repository and catches version drift", (t) => {
  assert.deepEqual(checkVersionConsistency(process.cwd()), []);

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

  assert.deepEqual(checkVersionConsistency(tmp), []);

  writeFileSync(
    path.join(tmp, "packages/rsi-stack/package.json"),
    JSON.stringify({ name: "@prismshadow/rsi-stack", version: "0.2.20" }),
  );
  const drift = checkVersionConsistency(tmp);
  assert.equal(drift.length, 1);
  assert.match(drift[0], /packages\/rsi-stack\/package\.json version '0\.2\.20' does not match/);
});

test("release.mjs --dry-run and --notes work without modifying tracked files", () => {
  const dryRunJson = execFileSync(
    process.execPath,
    ["scripts/release.mjs", "patch", "--dry-run", "--json"],
    { encoding: "utf8" },
  );
  const plan = JSON.parse(dryRunJson);
  assert.equal(plan.currentSemver, "0.3.2");
  assert.equal(plan.nextSemver, "0.3.3");
  assert.equal(plan.lockstepPackages.length, LOCKSTEP_PACKAGE_PATHS.length);
  assert.equal(plan.calverTargets.length, 3);

  const notes = execFileSync(process.execPath, ["scripts/release.mjs", "--notes", "v0.3.2"], {
    encoding: "utf8",
  });
  assert.match(notes, /Unified Lockstep Versioning/);

  const baseChangelog = readFileSync("CHANGELOG.md", "utf8");
  assert.equal(extractReleaseNotes(baseChangelog, "0.3.2"), notes.trim());
  const updated = upsertChangelogSection(baseChangelog, "0.3.3", "2026-12-27", ["Test entry"]);
  assert.match(updated, /## \[v0\.3\.3\] - 2026-12-27/);
  assert.match(extractReleaseNotes(updated, "v0.3.3"), /- Test entry/);
});
