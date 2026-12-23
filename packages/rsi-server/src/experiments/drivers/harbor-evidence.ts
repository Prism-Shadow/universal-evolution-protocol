import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { AmspRecord } from "@prismshadow/amsp/records";
import {
  computeSkillBundleSha256, computeTargetEvidenceSha256, type BindingVersion,
  type SkillBundle, type TargetEvidenceEntry,
} from "@prismshadow/rsi-protocol";
import type { SideEvalOutput } from "../engine.js";

type TargetRun = NonNullable<SideEvalOutput["case_scores"][number]["runs"][number]["target_run"]>;
type Action = { id: string; command: string; output: string; index: number };

/** Require the recorder's matching observation. Never use a positional fallback or agent prose. */
export interface RecordedToolAction {
  callId: string;
  name: string;
  args: unknown;
  output: unknown;
  recordIndex: number;
}

function command(args: unknown) {
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { return; }
  }
  if (!args || typeof args !== "object") return;
  const value = (args as { cmd?: unknown }).cmd;
  return typeof value === "string" ? value : undefined;
}

const outputHeader = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Wall time: [^\r\n]+\r?\n)?Process exited with code 0\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/;

/** A chained read needs an explicit, literal separator. Never infer the file length from the expected prefix. */
function readPath(text: string, name: string) {
  const [read, ...rest] = text.trim().split(/[ \t]+&&[ \t]+/);
  const match = /^cat[ \t]+(?:--[ \t]+)?(["']?)(\/root\/\.agents\/skills\/[A-Za-z0-9_./-]+)\1$/.exec(read!);
  const prefix = "/root/.agents/skills/" + name + "/";
  if (!match || !match[2]!.startsWith(prefix)) return;
  const relative = match[2]!.slice(prefix.length);
  if (!rest.length) return { relative };
  const marker = /^printf[ \t]+(["'])((?:[A-Za-z0-9 .:/_=-]|\\n){1,128})\1$/.exec(rest[0]!);
  const separator = marker?.[2]?.replaceAll("\\n", "\n");
  if (separator?.trim()) return { relative, separator };
}

async function recordedActions(file: string, session: string, expected: Map<string, Action>) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) return [];
  let sessionSeen = false;
  const calls = new Set<string>();
  const matches = new Map<string, Action>();
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const p = row?.payload;
    if (row?.type === "session_meta") {
      if (sessionSeen || p?.id !== session) return [];
      sessionSeen = true;
      continue;
    }
    if (!sessionSeen || row?.type !== "response_item") continue;
    const action = expected.get(p?.call_id);
    if (!action) continue;
    if (p.type === "function_call") {
      if (calls.has(action.id) || p.name !== "exec_command" || p.status !== "completed" ||
          command(p.arguments) !== action.command) return [];
      calls.add(action.id);
    } else if (p.type === "function_call_output") {
      if (!calls.has(action.id) || matches.has(action.id) || p.output !== action.output) return [];
      matches.set(action.id, action);
    }
  }
  return matches.size === expected.size ? [...matches.values()] : [];
}

/** Cross-check the host rollout, ATIF call, normalized record, and bytes actually returned.
 * Missing or ambiguous observations leave the trial score intact and the target unconfirmed.
 */
export async function harborTargetRun(input: {
  session: string;
  targetId: string;
  base: BindingVersion;
  bundle: SkillBundle;
  trialDir: string;
  rollouts: readonly string[];
  actions: readonly RecordedToolAction[];
  records: readonly AmspRecord[];
}): Promise<TargetRun | undefined> {
  const { session, targetId, base, bundle, rollouts } = input;
  if (rollouts.length !== 1 || targetId !== "skill:" + bundle.name) return;
  const observed = new Map<string, Action>();
  for (const call of input.actions) {
    if (call.name !== "exec_command" || typeof call.callId !== "string" ||
        !call.callId.trim() || typeof call.output !== "string") continue;
    const cmd = command(call.args);
    if (!cmd || !readPath(cmd, bundle.name)) continue;
    const record = input.records[call.recordIndex];
    const result = input.records[call.recordIndex + 1];
    if (record?.type !== "model_msg" || !("type" in record.payload) || record.payload.type !== "tool_call" ||
        record.payload.name !== call.name || command(record.payload.arguments) !== cmd ||
        record.payload.tool_call_id !== call.callId || observed.has(call.callId) ||
        result?.type !== "model_msg" || !("type" in result.payload) || result.payload.type !== "tool_call_output" ||
        result.payload.tool_call_id !== call.callId || result.payload.status !== "completed" ||
        result.payload.output !== call.output) return;
    observed.set(call.callId, { id: call.callId, command: cmd, output: call.output, index: call.recordIndex });
  }
  if (!observed.size) return;
  // Any extra record sharing the same ID would make the reference ambiguous.
  for (const [index, record] of input.records.entries()) {
    if (record.type !== "model_msg" || !("type" in record.payload)) continue;
    const p = record.payload;
    if (p.type !== "tool_call" && p.type !== "tool_call_output") continue;
    const call = observed.get(p.tool_call_id);
    if (call && index !== call.index + (p.type === "tool_call" ? 0 : 1)) return;
  }
  let actions: Action[];
  try {
    const file = rollouts[0]!;
    const relative = path.relative(input.trialDir, file);
    if (!relative.startsWith(path.join("agent", "sessions") + path.sep) ||
        await realpath(file) !== path.resolve(await realpath(input.trialDir), relative)) return;
    actions = await recordedActions(file, session, observed);
  } catch {
    return;
  }
  const files = new Map<string, Buffer>();
  let read: Action | undefined;
  for (const action of actions) {
    const { relative, separator } = readPath(action.command, bundle.name)!;
    const file = bundle.files.find(f => f.rel_path === relative);
    if (!file) continue;
    const header = outputHeader.exec(action.output);
    if (!header) return;
    const body = action.output.slice(header[0].length);
    const expected = Buffer.from(file.content, file.encoding);
    const bytes = Buffer.from(body);
    const end = separator ? bytes.indexOf(separator, expected.length) : bytes.length;
    if (expected.length === 0 || end !== expected.length || !bytes.subarray(0, end).equals(expected)) return;
    files.set(relative, bytes.subarray(0, end));
    if (relative === "SKILL.md") read = action;
  }
  if (!read || files.size !== bundle.files.length) return;
  const digest = computeSkillBundleSha256([...files].map(([rel_path, bytes]) => ({ rel_path, bytes })));
  if (digest !== bundle.content_sha256) return;
  const common = { run_id: session, target_id: targetId, binding_id: base.binding_id,
    expected_digest: bundle.content_sha256, actual_digest: digest };
  const entries: TargetEvidenceEntry[] = [
    { ...common, coverage: "configured" }, { ...common, coverage: "bound" },
    { ...common, coverage: "triggered" }, { ...common, coverage: "acted", call_id: read.id, record_index: read.index },
  ];
  return { actual_binding: { binding_id: base.binding_id, generation: base.generation, digest },
    target_evidence: entries, target_evidence_sha256: computeTargetEvidenceSha256(entries) };
}
