// Exercise the real published CLI with no inherited harnesses or service credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function checkSourceConfirmation(bin, l3, l2) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "uep-source-check-")));
  const dir = path.join(home, ".penguin", "rsi-server");
  const registry = path.join(dir, "adapter-bindings.json");
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    // The server needs icacls.exe to secure its tokens. Keep host harnesses off PATH.
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, "System32") }
      : { PATH: home }),
  };
  function call(action, args = [], status = 0) {
    const child = spawnSync(process.execPath,
      [bin, action, "--json", "--l3-port", l3, "--l2-port", l2, ...args],
      { cwd: home, env, timeout: 60_000, encoding: "utf8" });
    assert.equal(child.error, undefined);
    assert.equal(child.status, status, action + " failed with status " + child.status);
    return JSON.parse(child.stdout);
  }
  function unconnected() {
    assert(!existsSync(registry), "No binding should be registered before confirmation");
    assert(!existsSync(path.join(home, ".penguin", "rsi-adapter")), "No adapter state should be created");
    const { l2, l3 } = call("status");
    assert(l3.healthy && !l2.healthy && !l2.pid);
  }
  try {
    const empty = call("up");
    assert(empty.ok && empty.l2.status === "not_started");
    assert.deepEqual(empty.discovery.sources, []);
    unconnected();
    const confirm = revision => ["--confirm-sources", revision];
    assert.equal(call("up", confirm(empty.discovery.revision), 1).code, "no_sources");
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    const first = call("up").discovery;
    assert.deepEqual(first.sources.map(item => item.driver), ["pi"]);
    mkdirSync(path.join(home, ".local", "share", "opencode"), { recursive: true });
    const changed = call("up", confirm(first.revision), 1);
    assert.equal(changed.code, "discovery_changed");
    assert.notEqual(changed.discovery.revision, first.revision);
    assert.deepEqual(changed.discovery.sources.map(item => item.driver).sort(), ["opencode", "pi"]);
    unconnected();
    const expected = changed.discovery.sources.map(item => item.source_id).sort();
    const result = call("up", confirm(changed.discovery.revision));
    assert(result.ok && result.l2.healthy);
    assert.deepEqual(result.connected_sources.sort(), expected);
    assert.deepEqual(result.unavailable_sources, []);
    const records = JSON.parse(readFileSync(registry, "utf8")).bindings;
    assert.deepEqual(records.map(item => item.source_id).sort(), expected);
    assert(records.every(item => item.connection_modes.join(",") === "pull"));
    const status = call("status");
    assert(status.l3.healthy && status.l2.healthy && status.handoff.valid);
  } finally {
    const stopped = call("down");
    assert(stopped.ok && stopped.l3_stopped && stopped.l2_stopped);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log("Verified empty, changed and confirmed source lists, health and shutdown on the installed CLI.");
}
