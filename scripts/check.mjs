import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

export function snapshot(cwd) {
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd, encoding: "utf8" }).split("\0").filter(Boolean);
  const files = new Map();
  for (const path of paths) {
    const file = resolve(cwd, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    const data = stat.isSymbolicLink() ? readlinkSync(file) : readFileSync(file);
    files.set(path, stat.mode + ":" + createHash("sha256").update(data).digest("hex"));
  }
  return files;
}

export function assertStable(before, after) {
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key));
  if (changed.length) throw new Error("Build changed source files:\n" + changed.join("\n"));
}

function run(stage) {
  const start = performance.now();
  const env = process.env;
  console.log((env.GITHUB_ACTIONS ? "::group::" : "\n> ") + "pnpm " + stage);
  let ok = false;
  try {
    const before = stage === "build" && snapshot(process.cwd());
    if (stage === "test") {
      const skips = [
        ...(process.platform === "win32" ? [] : ["Windows executable tests"]),
        ...(env.RSI_CODEX_REAL === "1" ? [] : ["real CLI handshake (RSI_CODEX_REAL unset or 0)"]),
      ];
      if (skips.length) {
        const note = "Conditional tests excluded on " + process.platform + " — " + skips.join(", ");
        console.log(note);
        if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, note + "\n");
      }
    }
    const result = spawnSync(process.execPath, [env.npm_execpath, "run", stage], { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(stage + " failed (" + (result.signal ?? result.status) + ")");
    if (before) assertStable(before, snapshot(process.cwd()));
    ok = true;
  } finally {
    const line = "- " + stage + " " + (ok ? "passed" : "failed") +
      " (" + ((performance.now() - start) / 1000).toFixed(1) + "s)";
    if (env.GITHUB_ACTIONS) console.log("::endgroup::");
    console.log(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, line + "\n");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const stage of ["check:fast", "build", "typecheck", "test", "pack:check", "bench:check", "standalone:check"]) {
    run(stage);
  }
}
