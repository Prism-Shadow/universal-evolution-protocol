import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { sha256 } from "./runtime.mjs";
import { responsesProvider } from "./responses-provider.mjs";

const envProvider = responsesProvider({}, () => { throw new Error("file auth must not be read"); }, { OPENAI_API_KEY: "sk-contract" });
assert.equal(envProvider.headers.get("authorization"), "Bearer sk-contract");

const pool = net.createServer().listen(0, "127.0.0.1");
await once(pool, "listening");
const port = pool.address().port;
await new Promise(resolve => pool.close(resolve));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-adapter-contract-"));
const launch = () => spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
  env: { ...process.env, RSI_ENABLE_DEMO: "1", RSI_ENV_A_PORT: String(port), RSI_ENV_A_SANDBOX: root, RSI_CODEX_SOURCE_HOME: root,
    RSI_ENV_A_HOST: "127.0.0.1", RSI_ENV_A_TOKEN: "test-token", RSI_MOCK_MODEL_SOCKET: "" },
  stdio: ["ignore", "pipe", "inherit"],
});
let server = launch();
const base = `http://127.0.0.1:${port}/api/rsi/v1`;
const id = "code-delivery-assistant";

async function request(route, { body, method = body === undefined ? "GET" : "POST", expected = 200, token = true } = {}) {
  const result = await fetch(base + route, { method, headers: {
    ...(token && { authorization: "Bearer test-token" }), ...(body !== undefined && { "content-type": "application/json" }),
  }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await result.json();
  assert.equal(result.status, expected, JSON.stringify(data));
  return data;
}

try {
  await Promise.race([once(server.stdout, "data"), once(server, "exit").then(() => { throw new Error("Adapter exited"); })]);
  const unauthorized = await request("/info", { expected: 401, token: false });
  assert.equal(unauthorized.error.phase, "discovery");
  assert.equal(unauthorized.error.code, "unauthorized");
  assert.equal(unauthorized.error.retryable, false);
  const info = await request("/harness/info");
  assert.equal(info.harness_type, "codex-cli-adapter");
  assert.equal(info.protocol_version, "v1");
  assert.equal(info.codex_cli.hook_configured, true);
  assert.equal((await request("/info")).harness_id, info.harness_id);
  assert.equal((await request("/hooks/status")).status, "active");
  await request("/hooks/rsi-stop", { method: "DELETE" });
  assert.equal((await request("/hooks/status")).status, "not_installed");
  const missingHook = await request("/hooks/missing", { method: "DELETE", expected: 404 });
  assert.equal(missingHook.error.phase, "hook");
  assert.equal(missingHook.error.code, "hook_not_found");
  assert.equal(missingHook.error.retryable, false);
  await request("/hooks", { body: { scope: "global", events: ["session_end"], delivery: { mode: "native_log" } } });

  const list = await request("/skills");
  assert(list.skills.some(skill => skill.skill_id === id && !skill.files));
  const baseSkill = await request(`/skills/${id}`);
  assert.equal(baseSkill.files[0].path, "SKILL.md");
  assert.equal((await request("/skills/pull", { body: { scope: "global", names: [id] } })).skills.length, 1);
  await request("/skills/pull", { body: { scope: "project", workspace: "example" }, expected: 501 });
  assert.equal((await request("/skills/pull", { body: { scope: "all", include_kinds: ["instruction"] } })).skills.length, 0);

  const cases = [{ case_id: "forwarded-task", prompt: "Read the task input.",
    workspace_files: [{ rel_path: "data/payload.bin", encoding: "base64", content: "AAEC" }] }];
  await request("/eval/run", { body: { cases: [{ ...cases[0], workspace_files: [{ rel_path: "../outside", content: "no" }] }] }, expected: 400 });
  await request("/eval/run", { body: { suite_id: "legacy" }, expected: 400 });
  const keyed = { skill_id: id, cases, request_id: "contract-job" };
  const started = await request("/eval/run", { body: keyed, expected: 202 });
  assert.equal(started.job_id, keyed.request_id);
  let job;
  do {
    await new Promise(resolve => setTimeout(resolve, 20));
    job = await request(`/eval/jobs/${started.job_id}`);
  } while (job.status === "running");
  assert.equal(job.status, "completed");
  assert.equal(job.results.length, 1);
  const result = job.results[0];
  assert.equal(result.status, "completed");
  assert.equal(result.skill_hash, baseSkill.version_hash);
  assert.deepEqual(result.output_files, cases[0].workspace_files);
  assert(!("score" in result) && !("split" in result) && !("workspace_path" in result));

  const stopped = once(server, "exit");
  server.kill();
  await stopped;
  server = launch();
  await once(server.stdout, "data");
  assert.deepEqual(await request(`/eval/jobs/${started.job_id}`), job);
  assert.equal((await request("/eval/run", { body: keyed, expected: 202 })).job_id, started.job_id);
  assert.deepEqual(await request(`/eval/jobs/${started.job_id}`), job);
  const idConflict = await request("/eval/run", { body: { ...keyed, cases: [{ ...cases[0], prompt: "different task" }] }, expected: 409 });
  assert.equal(idConflict.error.phase, "eval");
  assert.equal(idConflict.error.code, "request_id_conflict");
  assert.equal(idConflict.error.retryable, false);
  const trace = await request("/traces/pull", { body: { session_ids: [result.session_id], include_raw_ref: true } });
  assert.equal(trace.items[0].external_session_id, result.session_id);
  assert.equal(trace.items[0].schema_version, "amsp/v1.0");
  assert.equal(trace.items[0].task_context.case_id, cases[0].case_id);
  assert(!("active_skills" in trace.items[0]), "selected Skill is not proof of activation");
  assert.deepEqual(trace.items[0].records[0].payload.skills_loaded, [{skill_id: id, version_hash: baseSkill.version_hash}]);
  assert.deepEqual(trace.items[0].visibility, { messages: "available", tool_calls: "available", skill_usage: "unknown",
    subagents: "unknown", raw_log: "available" });
  assert.deepEqual(trace.items[0].gaps, [{ domain: "skill_usage", reason: "unreported" }, { domain: "subagents", reason: "unreported" }]);
  assert(trace.items[0].records.some(row => row.kind === "model_msg" && row.payload.text === cases[0].prompt));
  assert(!("raw_events" in trace.items[0]));
  const native = await request("/traces/pull", {body: {session_ids: [result.session_id], format: "codex_jsonl"}});
  assert(native.items[0].raw_events.some(row => row.type === "user_prompt"));
  assert(!("raw_ref" in native.items[0]));
  const expired = await request("/traces/pull", {body: {cursor: "99999"}, expected: 410});
  assert.equal(expired.error.phase, "pull_traces");
  assert.equal(expired.error.code, "cursor_expired");
  assert.equal(expired.error.retryable, true);
  assert(expired.error.repair_hint);
  assert.equal((await request("/traces/pull", { body: { cursor: trace.next_cursor } })).items.length, 0);
  const inline = await request("/eval/run", {body: {...cases[0], case_id: "inline-task", candidate_skills: []}});
  assert.equal(inline.status, "completed");
  assert.equal(inline.trace.records[0].kind, "session_meta");
  assert.equal(inline.trace.task_context.case_id, "inline-task");
  const ephemeral = "---\nname: one-off\n---\nReview your output.";
  const trial = await request("/eval/run", {body: {...cases[0], case_id: "guest-candidate",
    candidate_skills: [{name: "one-off", scope: "global", content_sha256: sha256(ephemeral),
      files: [{rel_path: "SKILL.md", encoding: "utf8", content: ephemeral}]}]}});
  assert.equal(trial.skill_hash, sha256(ephemeral));
  assert.equal(trial.trace.records[0].payload.skills_loaded[0].skill_id, "one-off");
  const crlf = "---\r\nname: crlf-skill\r\n---\r\nReview again.";
  const crlfTrial = await request("/eval/run", {body: {...cases[0], case_id: "crlf-candidate",
    candidate_skills: [{name: "crlf-skill", scope: "global", content_sha256: sha256(crlf),
      files: [{rel_path: "SKILL.md", encoding: "utf8", content: crlf}]}]}});
  assert.equal(crlfTrial.skill_hash, sha256(crlf));
  await request("/skills/one-off", {expected: 404});
  assert.match(trace.items[0].raw_ref, /sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-/);
  assert.equal((await request("/traces/pull", { body: { session_ids: [] } })).items.length, 0);

  const content = baseSkill.files[0].content.replace("0.1.0", "0.2.0") + "\nVerify the final result.\n";
  const runtime = { provider: "contract", model_id: "contract-model", thinking_level: "none" };
  const gate_evidence = { benchmark_id: "contract-test", baseline_version: "v0", candidate_version: "v1",
    eval_environment: "platform_mirror", baseline_metrics: { score: 62.5 }, candidate_metrics: { score: 81 },
    delta: { score: 18.5 }, pareto_improved: true, regressions_count: 0,
    gate_decision: "approved", baseline_sha256: baseSkill.version_hash, candidate_sha256: sha256(content),
    model_comparison: { status: "matched", missing_sessions: 0, baseline_models: [runtime], candidate_models: [runtime] } };
  const deployment = { expected_parent_hash: baseSkill.version_hash, content, gate_evidence, deployment_id: "contract-deployment" };
  const rejected = await request(`/skills/${id}/deploy`, { body: { ...deployment, gate_evidence: { ...gate_evidence, regressions_count: 1 } }, expected: 422 });
  assert.equal(rejected.error.phase, "push");
  assert.equal(rejected.error.code, "verification_gate_failed");
  assert.equal(rejected.error.retryable, false);
  await request(`/skills/${id}/deploy`, { body: { ...deployment, expected_parent_hash: "wrong" }, expected: 409 });
  for (const model_comparison of [undefined, { ...gate_evidence.model_comparison, missing_sessions: 1 },
    { ...gate_evidence.model_comparison, candidate_models: [{ ...runtime, thinking_level: "high" }] }]) {
    await request(`/skills/${id}/deploy`, { body: { ...deployment, gate_evidence: { ...gate_evidence, model_comparison } }, expected: 422 });
  }
  const push = { scope: "global", rollout_stage: "full",
    skills: [{ name: id, scope: "global", content_sha256: sha256(content), files: [{ rel_path: "SKILL.md", encoding: "utf8", content }] }],
    base_hashes: { [id]: baseSkill.version_hash }, deployment_id: deployment.deployment_id, verification: gate_evidence };
  await request("/skills/push", { body: { ...push, verification: { ...gate_evidence, candidate_sha256: sha256("different") } }, expected: 422 });
  const unsupported = await request("/skills/push", { body: { ...push, rollout_stage: "canary" }, expected: 501 });
  assert.equal(unsupported.error.code, "unsupported_capability");
  assert.equal(unsupported.error.phase, "push");
  assert.equal(unsupported.error.retryable, false);
  const preview = await request("/skills/push", { body: { ...push, dry_run: true } });
  assert.deepEqual(preview.applied, []);
  assert.equal((await request(`/skills/${id}`)).version_hash, baseSkill.version_hash);
  const receipt = await request("/skills/push", { body: push });
  assert.equal(receipt.new_hash, sha256(content));
  assert.deepEqual(await request(`/skills/${id}/deploy`, { body: deployment }), receipt);
  const secondContent = content.replace("0.2.0", "0.3.0");
  const second = { expected_parent_hash: receipt.new_hash, content: secondContent, deployment_id: "contract-deployment-2",
    gate_evidence: { ...gate_evidence, baseline_sha256: receipt.new_hash, candidate_sha256: sha256(secondContent) } };
  await request(`/skills/${id}/deploy`, { body: second });
  assert.equal((await request(`/skills/${id}/rollback`, { body: {} })).new_hash, receipt.new_hash);
  await request(`/skills/${id}/deploy`, { body: second, expected: 409 });
  const restored = await request("/skills/rollback", { body: { backup_id: receipt.backup_id, names: [id] } });
  assert.deepEqual(restored.restored, [id]);
  assert.equal(restored.new_hash, baseSkill.version_hash);
  await request(`/skills/${id}/deploy`, { body: deployment, expected: 409 });
  assert.equal((await request(`/skills/${id}`)).version_hash, baseSkill.version_hash);
  await request("/demo/reset", { body: { skill_id: id } });
  console.log("PASS Environment A: auth, hooks, skills, task batch, raw trace, gated deployment, rollback, reset.");
} finally {
  if (server.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
  fs.rmSync(root, { recursive: true, force: true });
}
