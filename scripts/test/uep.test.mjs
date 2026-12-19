import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { commands, parseCommand } from "../../skills/uep/scripts/commands.mjs";

const script = fileURLToPath(new URL("../../skills/uep/scripts/uep.mjs", import.meta.url));
const create = ["create", "source", "skill", "bench"];
const bind = ["bind-source", "source", "http://127.0.0.1:7337"];

test("help needs no stack and lists only the two read-only commands as such", () => {
  const help = JSON.parse(execFileSync(process.execPath, [script, "--help"], { encoding: "utf8" }));
  assert.deepEqual(help, commands);
  assert.deepEqual(Object.keys(help).filter((name) => help[name].readOnly), ["list", "show"]);
  for (const name of ["import-session", "import-bench", "bind-source", "create", "start", "deploy"]) {
    assert.equal(help[name].readOnly, false, name);
  }
});

test("command options cannot silently carry over to another operation", () => {
  for (const key of ["driver", "credentials-file"]) {
    assert.throws(() => parseCommand([...create, "--" + key, "custom"]), /Unexpected/);
  }
  for (const key of ["gate", "runs", "skill-dir", "seed-session", "model", "provider", "algorithm", "thinking"]) {
    assert.throws(() => parseCommand(["--" + key, "2", ...bind]), /Unexpected/);
  }
  assert.throws(() => parseCommand(["list", "--driver=custom"]), /Unexpected/);
  assert.throws(() => parseCommand([...create, "--gate", "pass"]), /--gate/);
  assert.throws(() => parseCommand(["constructor"]), /--help/);
  assert.throws(() => parseCommand(["deploy", "exp_1"]), /ROUND/);
  for (const n of ["1", "51", "2.5", "NaN"]) assert.throws(() => parseCommand([...create, "--runs", n]), /2 to 50/);
  for (const n of [2, 50]) assert.equal(parseCommand([...create, "--runs=" + n]).values.runs, n);
  assert.equal(parseCommand(["--driver", "custom", ...bind]).values.driver, "custom");
});

test("status never writes or prints credentials and deploy requires an approved candidate", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uep-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binding = { project_id: "p", agent_id: null, source_id: "s" };
  const token = "fake-private-token";
  const round = { round: 1, stages: {}, regressions: [], gate_status: "rejected", candidate_hash: "hash" };
  const exp = { ...binding, exp_id: "exp_1", rounds: [round], current_round: 1, private_details: token };
  const writes = [];
  const server = createServer(async (req, res) => {
    const route = req.url.replace(/^\/console\/v1/, "");
    const data = {
      "/healthz": { ok: true, service: "rsi-server", protocol_version: "v1" },
      "/session": { ...binding, scopes: ["experiment:read", "skills:deploy_approved"] },
      "/experiments": { experiments: [exp] },
      "/benchmarks": { benchmarks: [] },
      "/experiments/exp_1": { experiment: exp },
      "/experiments/exp_1/rounds/1/deploy": { gate_decision: "approved", backup_id: "backup" },
    }[route];
    if (req.method !== "GET") {
      let body = "";
      for await (const chunk of req) body += chunk;
      writes.push([req.method, route, body]);
    }
    res.writeHead(data ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(data ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const handoff = join(dir, "handoff.json");
  writeFileSync(handoff, JSON.stringify({
    ...binding, version: 1, driver: "codex", console_token: token,
    l3_url: "http://127.0.0.1:" + server.address().port,
  }), { mode: 0o600 });
  const run = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...args, "--handoff-file", handoff],
      { timeout: 10000, env: { ...process.env, RSI_SERVER_HOME: dir } });
    assert.ok(!(stdout + stderr).includes(token));
    return JSON.parse(stdout);
  };
  assert.equal((await run("list")).experiments[0].exp_id, "exp_1");
  assert.equal((await run("show", "exp_1")).gate_status, "rejected");
  const deploy = () => run("deploy", "exp_1", "1");
  await assert.rejects(deploy, /not approved/);
  round.gate_status = "approved";
  round.candidate_hash = "";
  await assert.rejects(deploy, /not approved/);
  assert.deepEqual(writes, []);
  round.candidate_hash = "hash";
  assert.equal((await deploy()).gate_decision, "approved");
  assert.deepEqual(writes, [["POST", "/experiments/exp_1/rounds/1/deploy",
    JSON.stringify({ candidate_hash: "hash", rollout_stage: "canary" })]]);
});
