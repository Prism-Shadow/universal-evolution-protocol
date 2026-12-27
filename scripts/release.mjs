#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CALVER_TARGETS,
  LOCKSTEP_PACKAGE_PATHS,
  bumpSemver,
  checkVersionConsistency,
  formatUtcDateDot,
  nextCalver,
  parseSemver,
  readCalverTarget,
  writeCalverTarget,
} from "./lib/versions.mjs";

function git(repoRoot, args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

export function findLatestVersionTag(repoRoot) {
  const out = git(repoRoot, ["tag", "--merged", "HEAD", "--sort=-v:refname", "--list", "v[0-9]*.[0-9]*.[0-9]*"]);
  if (!out) return null;
  const tags = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => Boolean(parseSemver(tag.replace(/^v/, ""))));
  return tags[0] ?? null;
}

function hasWatchPathChanges(repoRoot, watchPaths, baseTag) {
  if (!baseTag) return { changed: true, reason: "no reachable version tag" };
  const committed = git(repoRoot, ["diff", "--name-only", `refs/tags/${baseTag}..HEAD`, "--", ...watchPaths]);
  if (committed) return { changed: true, reason: `changed since ${baseTag}` };
  const working = git(repoRoot, ["status", "--porcelain", "--", ...watchPaths]);
  if (working) return { changed: true, reason: "uncommitted local modifications" };
  return { changed: false, reason: `unchanged since ${baseTag}` };
}

export function extractReleaseNotes(changelogText, versionOrTag) {
  const raw = String(versionOrTag ?? "").trim().replace(/^v/, "");
  if (!parseSemver(raw)) {
    throw new Error(`Invalid release version '${versionOrTag}' (expected vX.Y.Z or X.Y.Z)`);
  }
  const tag = `v${raw}`;
  const escaped = tag.replaceAll(".", "\\.");
  const headingRe = new RegExp(`^## \\[${escaped}\\](?:\\s+-\\s+\\S+)?\\s*$`, "m");
  const match = headingRe.exec(changelogText);
  if (!match) {
    throw new Error(`CHANGELOG.md does not contain a '## [${tag}]' section`);
  }
  const start = match.index + match[0].length;
  const rest = changelogText.slice(start);
  const nextHeading = /^## \[/m.exec(rest);
  const body = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
  if (!body) {
    throw new Error(`CHANGELOG.md section '## [${tag}]' is empty`);
  }
  return body;
}

export function upsertChangelogSection(changelogText, nextSemver, utcDateIso, summaryLines = []) {
  const tag = `v${nextSemver}`;
  const escaped = tag.replaceAll(".", "\\.");
  const existingRe = new RegExp(`^## \\[${escaped}\\].*$`, "m");
  if (existingRe.test(changelogText)) {
    return changelogText;
  }
  const bullets =
    summaryLines.length > 0
      ? summaryLines.map((line) => `- ${line}`).join("\n")
      : `- Align workspace packages and Penguin plugin to lockstep version ${nextSemver}.`;
  const section = `## [${tag}] - ${utcDateIso}\n\n### Changed\n${bullets}\n`;
  const firstHeading = /^## \[/m.exec(changelogText);
  if (!firstHeading) {
    return `${changelogText.trimEnd()}\n\n${section}`;
  }
  return (
    changelogText.slice(0, firstHeading.index) +
    section +
    "\n" +
    changelogText.slice(firstHeading.index)
  );
}

export function planRelease(
  repoRoot,
  targetOrLevel = "patch",
  { utcDateDot = formatUtcDateDot(), forceCalver = false } = {},
) {
  const rootPkg = JSON.parse(readFileSync(path.resolve(repoRoot, "package.json"), "utf8"));
  const currentSemver = rootPkg.version;
  const nextSemver = bumpSemver(currentSemver, targetOrLevel);
  const utcDateIso = utcDateDot.replaceAll(".", "-");
  const baseTag = findLatestVersionTag(repoRoot);

  const calverTargets = CALVER_TARGETS.map((target) => {
    const current = readCalverTarget(repoRoot, target);
    const diff = forceCalver
      ? { changed: true, reason: "--bump-calver requested" }
      : hasWatchPathChanges(repoRoot, target.watchPaths, baseTag);
    const next = diff.changed ? nextCalver(current, utcDateDot) : current;
    return {
      id: target.id,
      kind: target.kind,
      path: target.path,
      current,
      next,
      changed: diff.changed,
      reason: diff.reason,
    };
  });

  const logRange = baseTag ? `refs/tags/${baseTag}..HEAD` : "-n 8";
  const rawSubjects = git(
    repoRoot,
    baseTag ? ["log", "--pretty=format:%s", logRange] : ["log", "-n", "8", "--pretty=format:%s"],
    { allowFail: true },
  );
  const summaryLines = rawSubjects
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);

  return {
    baseTag,
    currentSemver,
    nextSemver,
    tag: `v${nextSemver}`,
    utcDateIso,
    utcDateDot,
    lockstepPackages: LOCKSTEP_PACKAGE_PATHS,
    calverTargets,
    summaryLines,
  };
}

function parseCliArgs(argv) {
  const modes = argv.filter(arg => ["--dry-run", "--prepare", "--notes", "--tag"].includes(arg));
  if (modes.length > 1) throw new Error("Choose only one release mode");
  const opts = {
    mode: "dry-run",
    targetOrLevel: null,
    notesVersion: null,
    json: false,
    noCheck: false,
    allowDirty: false,
    forceCalver: false,
    remote: "origin",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.mode = "dry-run";
    } else if (arg === "--prepare") {
      opts.mode = "prepare";
    } else if (arg === "--notes") {
      opts.mode = "notes";
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        opts.notesVersion = next;
        i++;
      }
    } else if (arg === "--tag") {
      opts.mode = "tag";
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--no-check") {
      opts.noCheck = true;
    } else if (arg === "--allow-dirty") {
      opts.allowDirty = true;
    } else if (arg === "--bump-calver") {
      opts.forceCalver = true;
    } else if (arg === "--remote") {
      opts.remote = argv[++i] ?? "origin";
    } else if (!arg.startsWith("-")) {
      if (opts.mode === "notes" && !opts.notesVersion) {
        opts.notesVersion = arg;
      } else if (!opts.targetOrLevel) {
        opts.targetOrLevel = arg;
      } else {
        throw new Error(`Unexpected positional argument: ${arg}`);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function formatPlanText(plan) {
  const lines = [
    `Release plan: ${plan.currentSemver} -> ${plan.nextSemver} (tag ${plan.tag}, date ${plan.utcDateIso})`,
    `Baseline tag: ${plan.baseTag ?? "(none)"}`,
    `Lockstep SemVer files (${plan.lockstepPackages.length}):`,
    ...plan.lockstepPackages.map((p) => `  - ${p}: ${plan.currentSemver} -> ${plan.nextSemver}`),
    `CalVer targets (${plan.calverTargets.length}):`,
    ...plan.calverTargets.map(
      (t) =>
        `  - ${t.id} (${t.path}): ${t.current} -> ${t.next} [${t.changed ? "BUMP" : "KEEP"}: ${t.reason}]`,
    ),
  ];
  return lines.join("\n");
}

export function runReleaseChecks(repoRoot) {
  const options = { cwd: repoRoot, stdio: "inherit" };
  const pnpm = process.env.npm_execpath;
  // Reuse pnpm's JS entry point. Node cannot spawn a Windows .cmd shim directly.
  // Direct "node scripts/release.mjs" invocations have no npm_execpath.
  const result = pnpm
    ? spawnSync(process.execPath, [pnpm, "run", "check"], options)
    : spawnSync("pnpm run check", { ...options, shell: true });
  if (result.error) {
    throw new Error(`Cannot start pnpm check during release --prepare: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
    throw new Error(`pnpm check failed during release --prepare (${detail})`);
  }
}

function runMain(argv = process.argv.slice(2), repoRoot = process.cwd()) {
  const opts = parseCliArgs(argv);

  if (opts.mode === "notes") {
    const rootPkg = JSON.parse(readFileSync(path.resolve(repoRoot, "package.json"), "utf8"));
    const targetVer = opts.notesVersion ?? `v${rootPkg.version}`;
    const changelogPath = path.resolve(repoRoot, "CHANGELOG.md");
    if (!existsSync(changelogPath)) {
      throw new Error("Missing CHANGELOG.md");
    }
    const notes = extractReleaseNotes(readFileSync(changelogPath, "utf8"), targetVer);
    process.stdout.write(notes + "\n");
    return;
  }

  if (opts.mode === "tag") {
    const dirty = git(repoRoot, ["status", "--porcelain"]);
    if (dirty) {
      throw new Error("Working tree is not clean. Commit or stash changes before running --tag.");
    }
    const problems = checkVersionConsistency(repoRoot);
    if (problems.length > 0) {
      throw new Error(`Version consistency check failed:\n${problems.join("\n")}`);
    }
    const rootPkg = JSON.parse(readFileSync(path.resolve(repoRoot, "package.json"), "utf8"));
    const tag = `v${rootPkg.version}`;
    const changelogPath = path.resolve(repoRoot, "CHANGELOG.md");
    if (!existsSync(changelogPath)) {
      throw new Error("Missing CHANGELOG.md");
    }
    extractReleaseNotes(readFileSync(changelogPath, "utf8"), tag);
    const existing = git(repoRoot, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], {
      allowFail: true,
    });
    if (existing) {
      throw new Error(`Tag ${tag} already exists locally (${existing})`);
    }
    git(repoRoot, ["tag", "-a", tag, "-m", `Release ${tag}`]);
    console.log(`Created annotated tag ${tag}`);
    console.log(`Next step: git push ${opts.remote} refs/tags/${tag}`);
    return;
  }

  const plan = planRelease(repoRoot, opts.targetOrLevel ?? "patch", {
    forceCalver: opts.forceCalver,
  });

  if (opts.mode === "dry-run") {
    if (opts.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(formatPlanText(plan));
    }
    return;
  }

  if (opts.mode === "prepare") {
    if (!opts.allowDirty) {
      const dirty = git(repoRoot, ["status", "--porcelain"]);
      if (dirty) {
        throw new Error(
          "Working tree has uncommitted changes. Commit/stash first or pass --allow-dirty.",
        );
      }
    }

    for (const relPath of LOCKSTEP_PACKAGE_PATHS) {
      const absPath = path.resolve(repoRoot, relPath);
      const pkg = JSON.parse(readFileSync(absPath, "utf8"));
      pkg.version = plan.nextSemver;
      writeFileSync(absPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    }

    for (const targetPlan of plan.calverTargets) {
      if (!targetPlan.changed) continue;
      const targetDef = CALVER_TARGETS.find((t) => t.id === targetPlan.id);
      writeCalverTarget(repoRoot, targetDef, targetPlan.next);
    }

    const changelogPath = path.resolve(repoRoot, "CHANGELOG.md");
    const existingChangelog = existsSync(changelogPath)
      ? readFileSync(changelogPath, "utf8")
      : "# Changelog\n";
    const nextChangelog = upsertChangelogSection(
      existingChangelog,
      plan.nextSemver,
      plan.utcDateIso,
      plan.summaryLines,
    );
    writeFileSync(changelogPath, nextChangelog, "utf8");

    const problems = checkVersionConsistency(repoRoot);
    if (problems.length > 0) {
      throw new Error(`Post-prepare version consistency failed:\n${problems.join("\n")}`);
    }

    if (!opts.noCheck) runReleaseChecks(repoRoot);

    console.log(formatPlanText(plan));
    console.log(`\nPrepared release ${plan.tag}. Review git diff, commit, then run: pnpm release --tag`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    runMain();
  } catch (err) {
    console.error(`release: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
