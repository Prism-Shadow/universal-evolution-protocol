/** Exercise only published files, without the repository's workspace links or a host service. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSourceConfirmation } from "./check-source-confirmation.mjs";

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

let stopped = true;
try {
  const archives = {};
  for (const name of ["protocol", "eval-cell", "adapter", "server", "stack"]) {
    const dir = path.join(root, "packages", "rsi-" + name);
    const pkg = json(path.join(dir, "package.json"));
    runPnpm(["pack", "--pack-destination", cwd], dir);
    const archive = pkg.name.slice(1).replace("/", "-") + "-" + pkg.version + ".tgz";
    assert(existsSync(path.join(cwd, archive)), "Missing tarball for " + pkg.name);
    archives[pkg.name] = "file:./" + archive;
  }
  const { "@prismshadow/rsi-stack": stack, ...overrides } = archives;
  writeFileSync(path.join(cwd, "package.json"), JSON.stringify({
    private: true, dependencies: { "@prismshadow/rsi-stack": stack }, pnpm: { overrides },
  }));
  runPnpm(["install", "--ignore-scripts", "--prefer-offline", "--store-dir", path.join(cwd, ".store"), "--no-frozen-lockfile"]);
  runPnpm(["exec", "uep-rsi", "--help"]);

  // Walk the installed dependency graph from the only direct dependency.
  const visited = new Set();
  function inspectPackage(parent, name) {
    if (visited.has(name)) return;
    const require = createRequire(parent);
    const manifest = require.resolve.paths(name)
      .map((dir) => path.join(dir, name, "package.json")).find(existsSync);
    assert(manifest, "Missing installed dependency " + name);
    visited.add(name);
    const { dependencies = {} } = json(manifest);
    for (const [dep, version] of Object.entries(dependencies)) {
      assert(!version.startsWith("workspace:") && !dep.startsWith("@prismshadow/penguin-"), dep);
      if (dep in archives) inspectPackage(realpathSync(manifest), dep);
    }
  }
  inspectPackage(path.join(cwd, "package.json"), "@prismshadow/rsi-stack");
  assert.deepEqual(visited, new Set(Object.keys(archives)));
  const require = createRequire(path.join(cwd, "package.json"));
  const bin = require.resolve("@prismshadow/rsi-stack/bin");
  const server = createRequire(bin).resolve("@prismshadow/rsi-server/bin");
  const fromServer = createRequire(server);
  const { operations } = fromServer("@prismshadow/rsi-protocol/http-v1.json");
  const api = fromServer("@prismshadow/rsi-protocol/l2.openapi.json");
  const { $defs } = fromServer("@prismshadow/rsi-protocol/l2.schema.json");
  assert.equal(api.openapi, "3.1.0");
  assert.deepEqual($defs, JSON.parse(JSON.stringify(api.components.schemas)
    .replaceAll("#/components/schemas/", "#/$defs/")));
  JSON.stringify($defs, (key, value) => {
    if (key === "$ref") assert(Object.hasOwn($defs, value.slice("#/$defs/".length)), value);
    return value;
  });
  const adapterOps = Object.entries(operations).filter(([, op]) => op.service === "rsi-adapter");
  assert.equal(adapterOps.length, 17);
  for (const resource of ["catalog", "excerpts"]) {
    const params = api.paths["/v1/project/" + resource].get.parameters;
    assert.deepEqual(params.filter(p => p.required).map(p => p.name).sort(),
      resource === "catalog" ? ["cwd", "range"] : ["cwd", "range", "session_id"]);
    assert.equal(params.find(p => p.name === "page").schema.maximum, 100000);
  }
  assert.equal(Object.values(api.paths).flatMap(Object.keys).length, adapterOps.length);
  for (const [name, { path, method, any_scope }] of adapterOps) {
    const route = api.paths[path][method.toLowerCase()];
    assert.equal(route.operationId, name);
    assert.deepEqual(route["x-any-scope"], any_scope);
    assert.equal(Boolean(route.requestBody?.required), method === "POST", name);
    assert.deepEqual((route.parameters ?? []).filter(p => p.in === "path" && p.required)
      .map(p => p.name), [...path.matchAll(/\{(\w+)\}/g)].map(m => m[1]));
    assert(route.responses[200].content["application/json"].schema.$ref);
    assert.equal(route.responses.default.content["application/json"].schema.$ref,
      "#/components/schemas/RsiErrorEnvelope");
  }
  assert(api.paths["/v1/evaluations"].post.responses[202].headers.Location.required);
  assert.deepEqual($defs.TracesPullRequest.required, ["session_id"]);
  assert.equal($defs.TracesListRequest.properties.page_size.maximum, 200);
  assert.equal($defs.HarnessInfo.properties.extensions.properties.adapter.$ref,
    "#/$defs/AdapterExtensionInfo");
  assert.equal($defs.SessionSnapshot.properties.records.type, "array");

  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd };
  for (const key of Object.keys(env)) {
    if (/^(RSI_|PENGUIN_|CODEX_|NODE_PATH$)/.test(key)) delete env[key];
  }
  const helpFlags = (cmd) => {
    const help = execFileSync(process.execPath, [bin, cmd, "--help"], { cwd, env, encoding: "utf8" });
    return new Set(Array.from(help.matchAll(/^\s+(--[\w-]+)/gm), (match) => match[1]));
  };
  const shared = helpFlags("status");
  assert(shared.has("--handoff-file") && shared.has("--json") && shared.has("--driver"));
  assert(!shared.has("--install-hooks") && !shared.has("--no-install-hooks"));
  assert.deepEqual(helpFlags("down"), shared);
  assert.deepEqual(helpFlags("up"), new Set([...shared, "--cwd", "--confirm-sources", "--install-hooks", "--no-install-hooks"]));
  // Resolve the public ESM subpath from the installed stack, outside workspace links.
  execFileSync(process.execPath, [
    "--input-type=module", "-e",
    'import { startTraceAdapter } from "@prismshadow/rsi-adapter/sdk";' +
    'if (typeof startTraceAdapter !== "function") throw new Error("Missing trace SDK");',
  ], { cwd: path.dirname(realpathSync(bin)), env });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [bin, ...args, "--json"], {
    cwd, env, encoding: "utf8", timeout: 60000,
  }));
  const l3 = await freePort();
  let l2 = await freePort();
  while (l2 === l3) l2 = await freePort();
  checkSourceConfirmation(bin, l3, l2);
  const flags = ["--driver", "penguin", "--l3-port", l3, "--l2-port", l2];
  const catalog = json(path.join(root, "benchmarks/catalog.json"));
  for (let attempt = 0; attempt < 2; attempt++) {
    stopped = false;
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
    } catch (error) {
      try {
        stopped = cli("down", ...flags).ok;
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Standalone check and shutdown failed");
      }
      throw error;
    }
    stopped = cli("down", ...flags).ok;
    assert(stopped);
  }
  execFileSync(process.execPath, [path.join(root, "scripts/check-project.mjs"), bin], {
    cwd, env, stdio: "inherit", timeout: 120000,
  });
  console.log("Standalone packages passed install, startup, catalog import, restart and shutdown.");
} finally {
  if (!stopped) console.error("Shutdown unconfirmed, retained state at", cwd);
  else rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
}
