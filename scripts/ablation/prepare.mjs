import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const plan = JSON.parse(readFileSync(new URL("./plan.json", import.meta.url), "utf8"));
export const sha = (input) => createHash("sha256").update(input).digest("hex");
export const randomId = () => randomBytes(8).toString("hex");
export const ui = "plugins/rsi-experiment-workbench/workbenches/rsi-experiment/ui/";
export const uiTest = "plugins/rsi-experiment-workbench/test/ui-workflow.test.ts";
export const isText = (s) => /\.(md|mdc)$|\/agents\/openai\.yaml$|(^|\/)\.cursorrules$/.test(s);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: {
  ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
}}).trim();

export function archive(out, file, ...paths) {
  git(process.cwd(), "archive", "--format=tar", "--output=" + join(out, file), plan.base, "--", ...paths);
}

export function buildImage(out, image) {
  const manifests = join(out, "manifests");
  mkdirSync(manifests);
  archive(out, "deps.tar", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "packages/*/package.json", "plugins/*/package.json");
  execFileSync("tar", ["-xf", join(out, "deps.tar"), "-C", manifests]);
  const docker = (...args) => execFileSync("docker", ["build", ...args], { stdio: "inherit" });
  const base = "rsi-codex-cell:" + plan.cli;
  docker("--build-arg", "CODEX_VERSION=" + plan.cli, "-t", base, "docker/rsi-codex-cell");
  docker("-f", "scripts/ablation/Dockerfile", "--build-arg", "CELL=" + base, "-t", image, manifests);
}

function rewindViewport(dir) {
  function replace(file, re, value) {
    const path = join(dir, file);
    const old = readFileSync(path, "utf8");
    const next = old.replace(re, value);
    assert.notEqual(next, old, "Viewport fixture drift: " + file);
    writeFileSync(path, next);
  }
  // Reintroduce the #30 regression on the same release as the CLI task. Hold its tests back.
  replace(ui + "diagram.js", "  let fittedViewport = null;\n", "");
  replace(ui + "diagram.js", "fit({ instant = false, onlyIfResized = false } = {})", "fit(instant = false)");
  replace(ui + "diagram.js", /    \/\/ Returning from a detail sheet[^]*?(?=    const frame = diagramFrame)/, "");
  replace(ui + "workbench.js", "diagram.fit({ instant: true, onlyIfResized: true })", "diagram.fit(true)");
  replace(uiTest, /  it\("preserves off-center Ctrl\+wheel[^]*?(?=  it\("defers in-flight refresh)/, "");
}

function seal(dir) {
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "core.filemode", "false");
  git(dir, "add", "-f", ".");
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "Baseline");
  assert.equal(git(dir, "status", "--porcelain"), "");
  assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  return git(dir, "rev-parse", "HEAD");
}

export function seed(out, task, condition) {
  const id = randomId();
  const dir = join(out, id);
  mkdirSync(dir);
  execFileSync("tar", ["-xf", join(out, "source.tar"), "-C", dir]);
  if (task === "viewport") rewindViewport(dir);
  git(dir, "init", "-q", "-b", "main");
  const tracked = git(dir, "ls-files", "--others");
  const inventory = tracked.split("\n").filter(isText);
  const allowed = condition === "A" ? inventory : plan.conditions[condition];
  for (const file of allowed) assert(inventory.includes(file), "Unknown context: " + file);
  // Remove non-condition inputs only in this fresh export, before any object enters its Git database.
  for (const file of inventory) {
    if (!allowed.includes(file)) unlinkSync(join(dir, file));
  }
  const commit = seal(dir);
  const tree = git(dir, "ls-tree", "-r", "HEAD").split("\n");
  const source = sha(tree.filter(line => !isText(line.split("\t")[1])).join("\n"));
  const docs = tree.map(line => line.split("\t")[1]).filter(isText);
  assert.deepEqual(docs.sort(), [...allowed].sort());
  const tar = id + ".tar";
  execFileSync("tar", ["-cf", join(out, tar), "-C", dir, "."]);
  return { tar, commit, source, docs, sha256: sha(readFileSync(join(out, tar))) };
}

export function prepare(out) {
  archive(out, "source.tar", ".", ":(exclude)docs/rsi/evaluations", ":(exclude)docs/rsi/archive/*.html",
    ":(exclude)docs/rsi/archive/assets");
  const inputs = {};
  const jobs = [];
  for (const task of Object.keys(plan.tasks)) {
    const group = {};
    for (const condition of Object.keys(plan.conditions)) group[condition] = seed(out, task, condition);
    assert.equal(new Set(Object.values(group).map(input => input.source)).size, 1, "Non-text drift");
    inputs[task] = group;
    for (let round = 1; round <= plan.replicates; round++) {
      for (const condition of Object.keys(group)) jobs.push({ id: randomId(), task, round, condition });
    }
  }
  return { inputs, jobs: jobs.sort((a, b) => a.round - b.round || a.id.localeCompare(b.id)) };
}
