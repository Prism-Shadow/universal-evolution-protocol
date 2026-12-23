import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { toolCall, toolCallOutput } from "@prismshadow/amsp/records";
import { computeSkillBundleSha256, type SkillBundle } from "@prismshadow/rsi-protocol";
import { harborTargetRun } from "../src/experiments/drivers/harbor-evidence.js";

const skill = "---\nname: helper\ndescription: test\n---\n\nVerify the result.\n";
const cat = "cat /root/.agents/skills/helper/SKILL.md";
const header = "Process exited with code 0\nOutput:\n";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function recordedRead(cmd = cat, body = skill, prefix = header) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uep-tool-read-"));
  dirs.push(dir);
  const trialDir = fs.realpathSync(dir);
  const file = path.join(trialDir, "agent", "sessions", "session.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const output = prefix + body;
  const args = { cmd };
  const call = { type: "response_item", payload: { type: "function_call", name: "exec_command", status: "completed",
    call_id: "read", arguments: JSON.stringify(args) } };
  const result = { type: "response_item", payload: { type: "function_call_output", call_id: "read", output } };
  const save = (...items: unknown[]) => fs.writeFileSync(file, items.map(v => JSON.stringify(v)).join("\n"));
  const meta = { type: "session_meta", payload: { id: "session" } };
  save(meta, call, result);
  const bundle: SkillBundle = {
    name: "helper", kind: "skill", files: [{ rel_path: "SKILL.md", encoding: "utf8", content: skill }],
    content_sha256: computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(skill) }]),
  };
  const input = {
    session: "session", targetId: "skill:helper", bundle, trialDir, rollouts: [file],
    base: { binding_id: "local", digest: bundle.content_sha256, generation: 2 },
    actions: [{ callId: "read", name: "exec_command", args, output, recordIndex: 0 }],
    records: [
      toolCall({ name: "exec_command", arguments: call.payload.arguments, toolCallId: "read" }),
      toolCallOutput({ output, toolCallId: "read", status: "completed" }),
    ],
  };
  return { input, save, meta, call, result, file };
}

describe("Harbor recorded Skill reads", () => {
  it.each([
    [cat, skill], [cat + " && printf '\\n---\\n' && ls", skill + "\n---\nworkspace\n"],
  ])("links the fully observed bundle to the actual call and record for %s", async (cmd, body) => {
    const { input } = recordedRead(cmd, body);
    const proof = await harborTargetRun(input);
    expect(proof?.actual_binding).toEqual(input.base);
    expect(proof?.target_evidence).toContainEqual(expect.objectContaining({
      coverage: "acted", run_id: "session", call_id: "read", record_index: 0,
    }));
  });

  it.each([
    ["unrelated read", cat.replace("helper", "other"), skill],
    ["prose", "echo " + cat, skill],
    ["separate commands", cat.replace("cat ", "cat\n"), skill],
    ["piped read", cat + " | head", skill],
    ["incomplete body", cat, skill.slice(0, -1)],
    ["longer body", cat, skill + "other content"],
    ["ambiguous prefix", cat + " && ls", skill + "other content\n"],
    ["incorrect separator", cat + " && printf '\\n---\\n' && ls", skill + "extra\n---\n"],
    ["nonzero exit", cat, skill, "Process exited with code 1\nOutput:\n"],
  ])("keeps the target unconfirmed for %s", async (_, cmd, body, prefix = header) => {
    expect(await harborTargetRun(recordedRead(cmd, body, prefix).input)).toBeUndefined();
  });

  it("rejects orphaned, duplicated or mismatched raw and normalized calls", async () => {
    const { input, save, meta, call, result } = recordedRead();
    for (const items of [[meta, call], [meta, result, call], [meta, call, call, result], [meta, call, result, result],
      [meta, call, { ...result, payload: { ...result.payload, output: "different" } }],
      [meta, call, { ...result, payload: { ...result.payload, call_id: "other" } }],
      [{ ...meta, payload: { id: "unrelated" } }, call, result]]) {
      save(...items);
      expect(await harborTargetRun(input)).toBeUndefined();
    }
    save(meta, call, result);
    for (const records of [input.records.slice(0, 1), [...input.records, ...input.records],
      [toolCall({ name: "other", arguments: "{}", toolCallId: "read" }), input.records[1]!]]) {
      expect(await harborTargetRun({ ...input, records })).toBeUndefined();
    }
  });

  it("rejects missing files, an unread bundle sibling and a symlinked host log", async () => {
    const { input, file } = recordedRead();
    expect(await harborTargetRun({ ...input, rollouts: [] })).toBeUndefined();
    expect(await harborTargetRun({ ...input, rollouts: [file, file] })).toBeUndefined();
    input.bundle.files.push({ rel_path: "other", encoding: "utf8", content: "unread" });
    expect(await harborTargetRun(input)).toBeUndefined();
    input.bundle.files.pop();
    fs.renameSync(file, file + ".old");
    fs.symlinkSync(file + ".old", file);
    expect(await harborTargetRun(input)).toBeUndefined();
  });
});
