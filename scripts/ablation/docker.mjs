import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { plan, randomId } from "./prepare.mjs";

export const here = fileURLToPath(new URL(".", import.meta.url));
export const tag = "uep-dev-eval:" + plan.cli;
export const imageId = () => execFileSync("docker", ["image", "inspect", tag, "--format", "{{.Id}}"],
  { encoding: "utf8" }).trim();

export function checkImage(image) {
  const toolchain = [
    "for cmd in node pnpm git rg inotifywait python3 vitest codex; do command -v \"$cmd\" >/dev/null || { echo \"Missing $cmd\" >&2; exit 1; }; done",
    "python3 -c 'import json, pathlib, re'",
    "node -e 'process.exit(Number(process.versions.node.split(\".\")[0] !== \"24\"))'",
    "codex --version",
  ];
  const version = execFileSync("docker", ["run", "--rm", "--pull=never", "--network=none", "--read-only",
    "--cap-drop=ALL", "--tmpfs", "/tmp:rw,mode=1777", "--tmpfs", "/home/cell:rw,uid=65532,gid=65532",
    image, "bash", "-ec", toolchain.join("\n")], { encoding: "utf8", timeout: 30000 }).trim();
  assert.equal(version, "codex-cli " + plan.cli);
}
const mount = (source, target, writable = false) => [
  "--mount", "type=bind,source=" + source + ",target=" + target + (writable ? "" : ",readonly"),
];

export async function cell({ image, dir, tar, mode, prompt, files = [] }) {
  const model = mode === "judge" ? plan.judge : plan.solver;
  const online = mode !== "probe";
  const name = "uep-" + randomId();
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  const args = [
    "run", "--name", name, "--rm", "--pull=never", "-i", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=3g", "--cpus=2",
    "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777", "--tmpfs", "/work:rw,exec,uid=65532,gid=65532,size=1g",
    "--tmpfs", "/home/cell:rw,exec,uid=65532,gid=65532", "--env", "HOME=/home/cell",
    "--env", "CODEX_HOME=/home/cell/.codex", ...mount(tar, "/input.tar"), ...mount(dir, "/result", true),
    ...files.flatMap(([source, target]) => mount(source, target)),
    ...(online ? [...mount(join(home, "auth.json"), "/login"), ...mount(join(here, "cell.sh"), "/cell.sh")]
      : ["--network=none", ...mount(join(here, "probe.mjs"), "/probe.mjs")]),
    image, ...(online ? ["bash", "/cell.sh", mode, String(plan.seconds), model, plan.effort]
      : ["node", "/probe.mjs"]),
  ];
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const out = createWriteStream(join(dir, "events.jsonl"), { flags: "wx" });
  const err = createWriteStream(join(dir, "stderr.log"), { flags: "wx" });
  const child = spawn("docker", args, { windowsHide: true });
  child.stdout.pipe(out);
  child.stderr.pipe(err);
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  const timeout = setTimeout(() => {
    spawn("docker", ["kill", name], { windowsHide: true, stdio: "ignore" });
  }, (online ? plan.seconds + 90 : 240) * 1000);
  let status;
  try {
    [status] = await Promise.all([new Promise((res, rej) => {
      child.on("error", rej);
      child.on("close", res);
    }), finished(out), finished(err)]);
  } finally {
    clearTimeout(timeout);
  }
  const meta = { status, elapsedMs: Date.now() - started };
  writeFileSync(join(dir, "exit.json"), JSON.stringify(meta));
  if (mode === "solve" && status === 124) return { ...meta, timeout: true };
  assert.equal(status, 0, "Cell failed. Inspect " + join(dir, "stderr.log"));
  if (online) {
    const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    const completed = events.filter(x => x.type === "turn.completed");
    assert.equal(completed.length, 1, "Incomplete model turn");
    return { ...meta, usage: completed[0].usage, thread: events.find(x=>x.type==="thread.started")?.thread_id };
  }
  return meta;
}
