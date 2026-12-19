import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha } from "./prepare.mjs";

export function auditCommands(events, accessed) {
  const commands = events.filter(e => e.type === "item.completed" && e.item.type === "command_execution")
    .map(e => e.item);
  const missingTools = new Set();
  const review = [];
  const targeted = new Set();
  for (const { id, command, aggregated_output: output = "", exit_code: code } of commands) {
    // A subsequent successful command can mask a failure in the same shell.
    for (const [, tool] of output.matchAll(/\b([\w.+-]+): command not found\b/g)) missingTools.add(tool);
    if (/\b(?:curl|wget|ssh|scp)\s|git\s+(?:fetch|pull|clone|remote|show|log|reflog|cat-file)|\/(?:login|input\.tar|cell\.sh|probe\.mjs)\b|\/result\/|CODEX_HOME|\.codex\/(?:sessions|auth)/.test(command)) {
      review.push(id);
    }
    if (code !== 0 || !/\b(?:cat|head|tail|less|sed|awk|nl|bat)\s/.test(command)) continue;
    for (const path of accessed) {
      if (command.includes(path) || command.includes(path.split("/").at(-1))) targeted.add(path);
    }
  }
  return { commands: commands.length, missingTools: [...missingTools], review, targeted: [...targeted] };
}

const json = file => JSON.parse(readFileSync(file, "utf8"));
const hashFile = file => sha(readFileSync(file));

export function auditRun(root) {
  const reg = json(join(root, "registration.json"));
  const sessions = new Set(), accessed = new Set(), prompts = {};
  const evidence = [];
  for (const { id, task, condition } of reg.jobs) {
    const run = join(root, id);
    for (const step of ["solve", "grade"]) {
      const receipt = json(join(run, step + ".json"));
      if (receipt.timeout) continue;
      const solver = step === "solve";
      const attempt = join(run, receipt.attempt);
      const dir = solver ? attempt : join(attempt, "judge");
      const prompt = json(join(dir, "prompt.json"));
      const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      const expected = solver ? reg.plan.solver : reg.plan.judge;
      assert.deepEqual(prompt.models, [expected]);
      assert.deepEqual(prompt.efforts, [reg.plan.effort]);
      const thread = receipt.meta.thread;
      assert(thread && !sessions.has(thread), "Reused or missing session");
      assert.deepEqual(events.filter(e => e.type === "thread.started").map(e => e.thread_id), [thread]);
      assert.equal(events.filter(e => e.type === "turn.completed").length, 1);
      sessions.add(thread);
      if (solver) {
        assert.equal(hashFile(join(dir, "candidate.patch")), receipt.patch);
        (prompts[task] ??= new Set()).add(prompt.digest);
        for (const file of [...receipt.opened, ...receipt.accessed, ...Object.keys(prompt.hits)]) {
          assert(reg.inputs[task][condition].docs.includes(file), "Out-of-condition evidence: " + file);
        }
        for (const file of receipt.accessed) accessed.add(file);
      } else {
        const packets = readdirSync(attempt).filter(file => file.endsWith(".tar"));
        assert.equal(packets.length, 1);
        const packet = join(attempt, packets[0]);
        assert.equal(hashFile(packet), receipt.packetDigest);
        const entries = execFileSync("tar", ["-tf", packet], { encoding: "utf8" }).trim().split(/\r?\n/);
        assert.deepEqual(entries.sort(), ["artifact.tar", "candidate.diff"]);
        const diff = execFileSync("tar", ["-xOf", packet, "candidate.diff"], { encoding: "utf8" });
        assert(!diff.includes(id) && !/^index [a-f\d]+\.\.|refs\/heads\/|\b[a-f0-9]{40}\b/im.test(diff));
      }
      const stats = auditCommands(events, receipt.accessed ?? []);
      evidence.push({ id, step, task, condition, ...stats, opened: receipt.opened ?? [],
        accessed: receipt.accessed ?? [], promptHits: prompt.hits });
    }
  }
  return {
    sessions: sessions.size,
    distinctPrompts: Object.fromEntries(Object.entries(prompts).map(([task, values]) => [task, values.size])),
    neverAccessed: reg.inputs[Object.keys(reg.inputs)[0]].A.docs.filter(file => !accessed.has(file)),
    evidence,
  };
}
