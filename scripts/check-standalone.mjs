/** Exercise only published files, without the repository's workspace links or a host service. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cwd = mkdtempSync(path.join(tmpdir(), "uep-standalone-"));
const pnpm = process.env.npm_execpath;
assert(pnpm?.includes("pnpm"), "Run with pnpm standalone:check");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
function runPnpm(args, dir = cwd) {
  execFileSync(process.execPath, [pnpm, ...args], { cwd: dir, encoding: "utf8" });
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return String(port);
}

try {
  const dependencies = {};
  for (const name of ["protocol", "eval-cell", "adapter", "server", "stack"]) {
    const dir = path.join(root, "packages", "rsi-" + name);
    const pkg = json(path.join(dir, "package.json"));
    runPnpm(["pack", "--pack-destination", cwd], dir);
    const archive = readdirSync(cwd).find((file) => file ===
      pkg.name.slice(1).replace("/", "-") + "-" + pkg.version + ".tgz");
    assert(archive, "Missing tarball for " + pkg.name);
    dependencies[pkg.name] = "file:./" + archive;
  }
  writeFileSync(path.join(cwd, "package.json"), JSON.stringify({
    private: true, dependencies, pnpm: { overrides: dependencies },
  }));
  runPnpm(["install", "--ignore-scripts", "--prefer-offline", "--store-dir", path.join(cwd, ".store"), "--no-frozen-lockfile"]);
  for (const name of Object.keys(dependencies)) {
    const pkg = json(path.join(cwd, "node_modules", name, "package.json"));
    assert(!JSON.stringify(pkg.dependencies).includes("workspace:"));
    assert(!Object.keys(pkg.dependencies).some((dep) => dep.startsWith("@prismshadow/penguin-")));
  }

  const require = createRequire(path.join(cwd, "package.json"));
  const { operations } = require("@prismshadow/rsi-protocol/http-v1.json");
  const cliPackage = require("./node_modules/@prismshadow/rsi-stack/package.json");
  assert.equal(cliPackage.bin["uep-rsi"].replace(/^\.\//, ""), "dist/bin.js");

  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd };
  for (const key of Object.keys(env)) {
    if (/^(RSI_|PENGUIN_|CODEX_|NODE_PATH$)/.test(key)) delete env[key];
  }
  const bin = path.join(cwd, "node_modules/@prismshadow/rsi-stack/dist/bin.js");
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [bin, ...args, "--json"], {
    cwd, env, encoding: "utf8", timeout: 60000,
  }));
  const l3 = await freePort();
  let l2 = await freePort();
  while (l2 === l3) l2 = await freePort();
  const flags = ["--driver", "penguin", "--l3-port", l3, "--l2-port", l2];
  const catalog = json(path.join(root, "benchmarks/catalog.json"));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      assert(cli("up", ...flags, "--no-install-hooks").ok);
      const status = cli("status", ...flags);
      assert(status.l3.healthy && status.l2.healthy && status.handoff.valid);
      if (attempt === 0) {
        // Check the installed route table with no credentials. Unknown paths return 404.
        for (const [name, op] of Object.entries(operations)) {
          const url = op.service === "rsi-adapter" ? status.l2_url : status.l3_url;
          const res = await fetch(url + op.path.replace(/\{\w+\}/g, "check"), {
            method: op.method,
            headers: { connection: "close", "content-type": "application/json" },
            signal: AbortSignal.timeout(5000),
          });
          await res.body?.cancel();
          assert.equal(res.status, 401, name);
        }
      }
      const handoff = json(path.join(cwd, ".penguin/rsi-server/workbench-handoff.json"));
      for (const entry of catalog.benchmarks) {
        if (attempt === 0) {
          const result = cli("benchmark", "import", path.join(root, "benchmarks/public", entry.id));
          assert.equal(result.content_sha256, entry.content_sha256);
        }
        const res = await fetch(handoff.l3_url + "/console/v1/benchmarks/" + entry.id, {
          headers: { connection: "close", authorization: "Bearer " + handoff.console_token },
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).benchmark.content_sha256, entry.content_sha256);
      }
    } finally {
      assert(cli("down", ...flags).ok);
    }
  }
  console.log("Standalone packages passed install, startup, catalog import, restart and shutdown.");
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
}
