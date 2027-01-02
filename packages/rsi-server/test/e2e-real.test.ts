/**
 * Real-process L2 → L3 delivery:
 * - Given a Codex rollout and a hook spool event, the adapter daemon captures the session,
 *   delivers it to a separately spawned rsi-server, and the session becomes readable through
 *   `/console/v1/sessions`.
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computeSkillBundleSha256,
  extractMarkdownSections,
  type EvalRunResult,
  type TargetsPullResponse,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(process.cwd(), "../..");
const SERVER_BIN = path.resolve(process.cwd(), "dist", "bin.js");
const ADAPTER_BIN = path.resolve(ROOT, "packages", "rsi-adapter", "dist", "bin.js");

// Child servers are short-lived and may reuse loopback ports. Keep test
// requests independent, especially writes that cannot be retried safely.
async function requestLocal(url: string, options?: Parameters<typeof fetch>[1]) {
  const headers = new Headers(options?.headers);
  headers.set("connection", "close");
  try {
    return await fetch(url, { ...options, headers });
  } catch (cause) {
    throw new Error(`Loopback request failed: ${options?.method ?? "GET"} ${new URL(url).pathname}`, { cause });
  }
}

function build(filter: string): void {
  execSync(`pnpm --filter ${filter} build`, {
    cwd: ROOT,
    stdio: "ignore",
    timeout: 120_000,
  });
}

function waitForLine(child: ChildProcess, pattern: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = pattern.exec(output);
      if (match !== null) resolve(match[1] ?? match[0]);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) reject(new Error(`process exited with ${code}: ${output}`));
    });
  });
}

async function waitForSession(
  l3Url: string,
  consoleToken: string,
  sourceId: string,
  sessionId: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await requestLocal(`${l3Url}/console/v1/sessions?source_id=${sourceId}`, {
      headers: { authorization: `Bearer ${consoleToken}` },
    });
    if (res.status === 200) {
      const body = (await res.json()) as { sessions: Array<{ session_id: string }> };
      if (body.sessions.some((session) => session.session_id === sessionId)) return;
    }
    if (Date.now() > deadline) {
      throw new Error(`session ${sessionId} did not reach L3`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("real-process adapter → server delivery", () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];

  beforeAll(() => {
    build("@prismshadow/rsi-server");
    // The managed desktop suite imports this build in parallel. Do not clean its dist mid-test.
    if (!existsSync(ADAPTER_BIN)) build("@prismshadow/rsi-adapter");
  }, 180_000);

  afterEach(async () => {
    while (children.length > 0) {
      const child = children.pop()!;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("captures a Codex spool event and delivers it to the L3 session list", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-e2e-"));
    dirs.push(root);
    const codexHome = path.join(root, "codex");
    const day = path.join(codexHome, "sessions", "2026", "12", "02");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      path.join(day, "rollout-s1.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-02T00:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "sess-1",
            cwd: "/proj/a",
            timestamp: "2026-12-02T00:00:00.000Z",
            cli_version: "0.173.0",
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-02T00:00:01.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "hello" },
        }),
        JSON.stringify({
          timestamp: "2026-12-02T00:00:02.000Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "hi" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const serverData = path.join(root, "server-data");
    const server = spawn(
      process.execPath,
      [SERVER_BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--data-dir", serverData],
      {
        env: { ...process.env, RSI_ADMIN_TOKEN: "" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(server);
    const l3Url = await waitForLine(server, /listening (http:\/\/\S+)/);
    expect(existsSync(path.join(serverData, "rsi.db"))).toBe(true);
    expect(existsSync(path.join(serverData, "blobs"))).toBe(true);
    expect(existsSync(path.join(serverData, "admin-token"))).toBe(true);
    expect(existsSync(path.join(serverData, "server.lock"))).toBe(true);
    const adminToken = readFileSync(path.join(serverData, "admin-token"), "utf8").trim();
    const health = await requestLocal(`${l3Url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    const admin = async (pathName: string, body: unknown) => {
      const res = await requestLocal(`${l3Url}${pathName}`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.ok).toBe(true);
      return (await res.json()) as Record<string, any>;
    };
    await admin("/admin/v1/sources", {
      source_id: "src-e2e",
      project_id: "p1",
      harness_type: "codex",
      connection_modes: ["push"],
      access_level: "white_box",
      capabilities: {
        traces: { list: true, pull: true, push: true, source_replay: true },
        skills: {
          pull: true,
          push: true,
          rollback: true,
          needs_manual_approval: false,
          scopes: [],
          writable: true,
        },
        hooks: { install: true, events: ["Stop", "SessionEnd"] },
        eval: { run: true },
      },
    });
    const ingest = await admin("/admin/v1/sources/src-e2e/tokens", {
      role: "ingest",
      name: "e2e-ingest",
    });
    const consoleToken = (
      await admin("/admin/v1/console-tokens", { project_id: "p1", name: "e2e-wb" })
    ).secret as string;

    const stateDir = path.join(root, "adapter-state");
    const adapter = spawn(
      process.execPath,
      [
        ADAPTER_BIN,
        "serve",
        "--driver",
        "codex",
        "--codex-home",
        codexHome,
        "--state-dir",
        stateDir,
        "--source-id",
        "src-e2e",
        "--server-url",
        l3Url,
        "--port",
        "0",
      ],
      {
        env: {
          ...process.env,
          RSI_INGEST_TOKEN: ingest.secret as string,
          RSI_ADAPTER_CONNECTION_MODES: "push",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(adapter);
    await waitForLine(adapter, /http:\/\/\S+/);

    const ready = path.join(stateDir, "spool", "ready");
    mkdirSync(ready, { recursive: true });
    writeFileSync(
      path.join(ready, "evt-1.json"),
      JSON.stringify({
        event_id: "evt-1",
        hook_id: "hook-1",
        source_id: "src-e2e",
        session_id: "sess-1",
        observed_at: "2026-12-02T00:00:03.000Z",
        transcript_path: null,
        payload: {},
      }),
      "utf8",
    );

    await waitForSession(l3Url, consoleToken, "src-e2e", "sess-1");
    const detail = await requestLocal(`${l3Url}/console/v1/sessions/src-e2e/sess-1`, {
      headers: { authorization: `Bearer ${consoleToken}` },
    });
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      session: { session_id: string; source_id: string; visibility: Record<string, string> };
      revision: { revision: number };
      records: unknown[];
    };
    expect(detailBody).toMatchObject({
      session: { session_id: "sess-1", source_id: "src-e2e" },
      revision: { revision: 1 },
    });
    expect(detailBody.records.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(detailBody.records)).toContain("hello");
    expect(detailBody.session.visibility.messages).toBe("available");
  }, 60_000);

  it("supports adapter evaluation, discovery and confirmed Skill writeback without executing RSI in L3", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-e2e-targets-"));
    dirs.push(root);
    const codexHome = path.join(root, "codex-home");
    mkdirSync(path.join(codexHome, "skills", "demo_skill"), { recursive: true });
    mkdirSync(path.join(codexHome, "prompts"), { recursive: true });
    writeFileSync(path.join(codexHome, "config.toml"), 'model = "e2e-student"\nmodel_reasoning_effort = "high"\n');

    const initialPrompt =
      "# System Prompt\n\n## Rules\nFollow instructions for {{task_name}}.\n";
    const initialLoop = { max_steps: 12, retry_budget: 2, tool_timeout_ms: 30_000 };
    const skillPath = path.join(codexHome, "skills", "demo_skill", "SKILL.md");
    const originalSkill = "---\nname: demo_skill\ndescription: Example\n---\n# Demo Skill\n\n## Rules\nFollow instructions.\n";
    writeFileSync(skillPath, originalSkill);
    writeFileSync(path.join(codexHome, "prompts", "system.md"), initialPrompt, "utf8");
    writeFileSync(
      path.join(codexHome, "loop.json"),
      `${JSON.stringify(initialLoop, null, 2)}\n`,
      "utf8",
    );

    // 1. Spawn the protocol server.
    const serverData = path.join(root, "server-data");
    const server = spawn(
      process.execPath,
      [SERVER_BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--data-dir", serverData],
      {
        env: { ...process.env, RSI_ADMIN_TOKEN: "" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(server);
    const l3Url = await waitForLine(server, /listening (http:\/\/\S+)/);
    const adminToken = readFileSync(path.join(serverData, "admin-token"), "utf8").trim();

    const adminJson = async (pathName: string, method: "GET" | "POST", body?: unknown) => {
      const res = await requestLocal(`${l3Url}${pathName}`, {
        method,
        headers: {
          authorization: `Bearer ${adminToken}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.ok).toBe(true);
      return (await res.json()) as Record<string, any>;
    };

    const keysBody = await adminJson("/admin/v1/proof-keys", "GET");
    const verifierKeys = Object.fromEntries(
      (keysBody.keys as Array<{ key_id: string; public_key: string }>).map((k) => [
        k.key_id,
        k.public_key,
      ]),
    );
    const publisherKeys = Object.fromEntries(
      (keysBody.publisher_keys as Array<{ key_id: string; public_key: string }>).map((k) => [
        k.key_id,
        k.public_key,
      ]),
    );
    expect(Object.keys(verifierKeys).length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(publisherKeys).length).toBeGreaterThanOrEqual(1);

    await adminJson("/admin/v1/sources", "POST", {
      source_id: "src-targets-e2e",
      project_id: "p1",
      agent_id: "default_agent",
      harness_type: "codex",
      connection_modes: ["push", "pull"],
      access_level: "white_box",
    });
    const ingest = await adminJson("/admin/v1/sources/src-targets-e2e/tokens", "POST", {
      role: "ingest",
      name: "targets-ingest",
    });
    const scopes = ["experiment:read", "experiment:run", "skills:deploy_approved", "skills:override", "skills:rollback"];
    const consoleToken = (
      await adminJson("/admin/v1/console-tokens", "POST", {
        project_id: "p1",
        name: "targets-wb",
        scopes,
      })
    ).secret as string;

    // 2. Start the adapter with a deterministic local evaluation process.
    let evalCommandInvocations = 0;
    const stateDir = path.join(root, "adapter-state");
    const controlToken = "ctrl_targets_e2e_secret";
    const { startRsiAdapter } = (await import(
      pathToFileURL(path.resolve(ROOT, "packages", "rsi-adapter", "dist", "index.js")).href
    )) as {
      startRsiAdapter: (
        opts: Record<string, unknown>,
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };
    const adapter = await startRsiAdapter({
      driver: "codex",
      host: "127.0.0.1",
      port: 0,
      codexHome,
      stateDir,
      sourceId: "src-targets-e2e",
      projectId: "p1",
      agentId: "default_agent",
      rsiServerUrl: l3Url,
      ingestToken: ingest.secret as string,
      connectionModes: ["push", "pull"],
      controlTokens: [
        {
          token: controlToken,
          scopes: ["control:read", "skills:write", "targets:write", "hooks:read", "hooks:manage", "eval:run"],
        },
      ],
      trustedProofKeys: verifierKeys,
      trustedPublisherKeys: publisherKeys,
      strictWrites: true,
      requireProofSignature: true,
      requirePublishGrant: true,
      evalBackend: {
        kind: "docker",
        command({ home }: { home: string }) {
          evalCommandInvocations += 1;
          const scriptPath = path.join(home, "fast-codex-cell.mjs");
          writeFileSync(
            scriptPath,
            [
              'import fs from "node:fs";',
              'import path from "node:path";',
              'const prompt = fs.readFileSync(0, "utf8");',
              'const home = process.env.CODEX_HOME || ".";',
              'let marker = "BASELINE";',
              'const sysPromptPath = path.join(home, "prompts", "system.md");',
              'if (fs.existsSync(sysPromptPath) && fs.readFileSync(sysPromptPath, "utf8").includes("end with PONG")) marker = "CANDIDATE_ACTIVE";',
              'const loopPath = path.join(home, "loop.json");',
              'if (fs.existsSync(loopPath) && fs.readFileSync(loopPath, "utf8").includes("14")) marker = "CANDIDATE_ACTIVE";',
              'const tid = "thread_" + Math.random().toString(36).slice(2, 10);',
              'console.log(JSON.stringify({ type: "thread.started", thread_id: tid }));',
              'console.log(JSON.stringify({ type: "turn.started" }));',
              'console.log(JSON.stringify({ type: "item.completed", item: { id: "call_1", type: "command_execution", command: "verify", exit_code: 0 } }));',
              'console.log(JSON.stringify({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: marker + ": " + prompt.slice(0, 48).replace(/\\s+/g, " ") } }));',
              'console.log(JSON.stringify({ type: "turn.completed" }));',
            ].join("\n"),
            "utf8",
          );
          return {
            command: process.execPath,
            args: [scriptPath],
            env: { ...process.env, CODEX_HOME: home },
          };
        },
      },
    });

    try {
      // Update L3 source with live L2 endpoint, control token, and full capabilities
      await adminJson("/admin/v1/sources", "POST", {
        source_id: "src-targets-e2e",
        project_id: "p1",
        agent_id: "default_agent",
        harness_type: "codex",
        connection_modes: ["push", "pull"],
        access_level: "white_box",
        endpoint_url: adapter.url,
        control_token: controlToken,
        capabilities: {
          traces: { list: true, pull: true, push: true, source_replay: true },
          skills: {
            pull: true,
            push: true,
            rollback: true,
            needs_manual_approval: false,
            scopes: ["default"],
            writable: true,
          },
          hooks: { install: true, events: ["Stop", "SessionEnd"] },
          eval: { run: true },
        },
      });

      // 3. Direct L2 /v1/evaluations with a candidate visible in the isolated home
      const basePromptDigest = computePromptAssetSha256(initialPrompt);
      const basePromptAsset = {
        kind: "prompt" as const,
        format: "prompt-template/1" as const,
        digest: basePromptDigest,
        body: initialPrompt,
        sections: extractMarkdownSections(initialPrompt, "system.md"),
      };
      const candidatePromptText =
        "## Rules\nFollow instructions for {{task_name}} and end with PONG.\n";
      const synthesizedPrompt = applyTargetChange(basePromptAsset, "prompt:system#rules", {
        operation: "replace_text",
        value: candidatePromptText,
      });

      const evalReqBody = {
        run_id: "adapter-eval-1",
        case_id: "case-adapter",
        prompt: "Reply with the single word PONG.",
        timeout_s: 45,
        async: false,
        subject: {
          type: "candidate" as const,
          candidate: {
            target_id: "prompt:system#rules",
            binding_id: "system",
            scope: "default",
            base: {
              binding_id: "system",
              digest: basePromptDigest,
              generation: 1,
            },
            change: {
              operation: "replace_text" as const,
              value: candidatePromptText,
            },
            candidate_digest: synthesizedPrompt.digest,
          },
        },
      };

      const evalRes1 = await requestLocal(`${adapter.url}/v1/evaluations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${controlToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(evalReqBody),
      });
      expect(evalRes1.status).toBe(200);
      const evalOut1 = (await evalRes1.json()) as EvalRunResult;
      expect(evalOut1.run_id).toBe("adapter-eval-1");
      expect(evalOut1.status).toBe("completed");
      expect(evalOut1.session_id).toBeTruthy();
      expect(evalOut1.final_output).toContain("CANDIDATE_ACTIVE");
      expect(evalOut1.target_evidence?.map((e) => e.coverage)).toEqual([
        "configured",
      ]);

      // Idempotent replay with same run_id + identical request returns cached result without re-running the adapter cell
      const evalRes2 = await requestLocal(`${adapter.url}/v1/evaluations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${controlToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(evalReqBody),
      });
      expect(evalRes2.status).toBe(200);
      const evalOut2 = (await evalRes2.json()) as EvalRunResult;
      expect(evalOut2.session_id).toBe(evalOut1.session_id);
      expect(evalCommandInvocations).toBe(1);

      // Conflicting payload with same run_id returns 409 request_id_conflict
      const evalResConflict = await requestLocal(`${adapter.url}/v1/evaluations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${controlToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...evalReqBody, prompt: "Different prompt" }),
      });
      expect(evalResConflict.status).toBe(409);

      // 4. Connect Workbench bridge plugin to live L3 server and verify targets/1 discovery + pull
      const wbStateDir = path.join(root, "wb-state");
      mkdirSync(wbStateDir, { recursive: true });
      const { default: wbPlugin } = await import(
        pathToFileURL(
          path.resolve(
            ROOT,
            "plugins",
            "rsi-experiment-workbench",
            "workbenches",
            "rsi-experiment",
            "index.ts",
          ),
        ).href
      );
      const wbMain = wbPlugin.modules.Workbench.create({
        use: {
          host: {
            dataPaths: () => ({
              dataDir: wbStateDir,
              cacheDir: wbStateDir,
              stateDir: wbStateDir,
            }),
          },
        },
        pageId: "page-e2e",
        effect: () => {},
      }).api.main;
      const wbCall = async (method: string, pathName: string, body?: unknown) =>
        wbMain.handle({
          method,
          path: `/workbench${pathName}`,
          query: {},
          headers: {},
          body: body ?? null,
        });

      const wbConnRes = await wbCall("POST", "/connection/save", {
        l3_url: l3Url,
        console_token: consoleToken,
      });
      expect(wbConnRes.status).toBe(200);

      const wbStateRes = await wbCall("GET", "/state");
      expect(wbStateRes.status).toBe(200);
      const wbState = wbStateRes.body as {
        configured: boolean;
        active_source_targets: Array<{ target_id: string; kind: string }>;
      };
      expect(wbState.configured).toBe(true);
      const discoveredTargetIds = wbState.active_source_targets.map((t) => t.target_id);
      expect(discoveredTargetIds).toContain("skill:demo_skill");
      expect(discoveredTargetIds).toContain("prompt:system#rules");
      expect(discoveredTargetIds).toContain("loop:max_steps");

      const wbPullRes = await wbCall("POST", "/sources/src-targets-e2e/targets/pull", {
        target_id: "prompt:system#rules",
      });
      expect(wbPullRes.status).toBe(200);
      const wbPulled = wbPullRes.body as TargetsPullResponse;
      expect(wbPulled.binding_version.generation).toBe(1);
      expect(wbPulled.target_value).toContain("Follow instructions for {{task_name}}.");

      // 5. Import benchmark and record targets while keeping execution outside L3
      const wbBenchRes = await wbCall("POST", "/benchmarks/import", {
        format: "official",
        benchmark_id: "bench-e2e-targets",
        files: [
          {
            rel_path: "benchmark_config.toml",
            content:
              'id = "bench-e2e-targets"\ntitle = "E2E Targets"\nstatus = "published"\nruns = 2\n',
          },
          { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
          { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
        ],
      });
      expect(wbBenchRes.status).toBe(201);

      const wbExpRes = await wbCall("POST", "/experiments", {
        source_id: "src-targets-e2e",
        benchmark_id: "bench-e2e-targets",
        target_id: "prompt:system#rules",
      });
      expect(wbExpRes.status).toBe(201);
      const createdExp = (wbExpRes.body as { experiment: Record<string, any> }).experiment;
      const expId = String(createdExp.exp_id);

      const assertNoDispatch = async (id: string) => {
        const runRes = await wbCall("POST", `/experiments/${id}/rounds/1/stages/auto/run`);
        expect([404, 410, 501]).toContain(runRes.status);
        const detail = await wbCall("GET", `/experiments/${id}`);
        expect(detail.status).toBe(200);
        expect(detail.body).toMatchObject({ experiment: { active_run: null } });
        const publish = await wbCall("POST", `/experiments/${id}/rounds/1/deploy`, {
          candidate_hash: "0".repeat(64),
        });
        expect(publish.status).toBe(409);
      };
      await assertNoDispatch(expId);
      expect(readFileSync(path.join(codexHome, "prompts", "system.md"), "utf8")).toBe(initialPrompt);
      const loopExpRes = await wbCall("POST", "/experiments", {
        source_id: "src-targets-e2e",
        benchmark_id: "bench-e2e-targets",
        target_id: "loop:max_steps",
      });
      expect(loopExpRes.status).toBe(201);
      const loopExpId = String(
        (loopExpRes.body as { experiment: Record<string, any> }).experiment.exp_id,
      );
      await assertNoDispatch(loopExpId);

      // 6. A completed external report is unverified. Only the owner can confirm a
      // separate write to the pinned Skill, even with another equally privileged token.
      const candidate = originalSkill + "\nCheck the result.\n";
      const candidate_hash = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(candidate) }]);
      const api = (token: string, route: string, body?: unknown) => requestLocal(`${l3Url}/console/v1${route}`, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      const prepare = async (canvas_id: string) => {
        const created = await wbCall("POST", "/verifications", {
          canvas_id, source_id: "src-targets-e2e", benchmark_id: "bench-e2e-targets", skill_name: "demo_skill",
          verification_mode: "evolve", algorithm: "skillopt", runs_per_case: 2,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const round = `/experiments/${created.body.experiment.exp_id}/rounds/1`;
        const plan = await wbCall("POST", round + "/plan", {});
        expect(plan.body).toMatchObject({ before: originalSkill, execution: "external",
          runtime: {model_id:"e2e-student", thinking:"high"}, preflight:{checks:{student_model:"configured"}},
        });
        const handoff = round + "/handoff";
        const { plan_id } = plan.body;
        const task = await wbCall("POST", handoff, { canvas_id, plan_id });
        expect(task.status, JSON.stringify(task.body)).toBe(200);
        expect(task.body.prompt).toContain("Codex CLI + e2e-student（high）");
        const binding = { handoff_id: task.body.handoff_id, plan_id };
        expect((await wbCall("POST", handoff + "/authorize", binding)).status).toBe(200);
        const { capability } = await (await api(consoleToken, handoff + "/access", binding)).json() as { capability: string };
        expect((await api(capability, handoff + "/skill/claim", binding)).status).toBe(200);
        const submit = async (report: unknown) => {
          const result = await api(capability, handoff + "/skill/report", { ...binding, report });
          expect(result.status, await result.clone().text()).toBe(200);
          expect(await result.json()).not.toHaveProperty("manual_apply");
        };
        await submit({ kind: "candidate", candidate_id: "V1", text: candidate });
        await submit({ kind: "candidate", candidate_id: "V2", text: originalSkill + "\nNot selected.\n" });
        await submit({ kind: "freeze", side: "candidate", candidate_id: "V1" });
        for (const side of ["baseline", "candidate"]) {
          await submit({ kind: "trials", split: "test", side, trials: [1, 2].map(repeat => ({
            case_id: "CASE-002-b", repeat, score: side === "baseline" ? 50 : 80,
          })) });
        }
        const read = () => wbCall("GET", round + "/report");
        expect((await read()).body).not.toHaveProperty("manual_apply");
        await submit({ kind: "complete" });
        const { body } = await read();
        expect(body).toMatchObject({
          external_report: { verified: false, final_candidate_id: "V1" }, can_apply: false, proof_valid: false,
          manual_apply: { candidate_hash, manual_confirmation: expect.stringMatching(/^[a-f0-9]{64}$/) },
        });
        const deploy = (override = {}) => wbCall("POST", round + "/deploy", { ...body.manual_apply, ...override });
        return { round, apply: body.manual_apply, deploy, capability, read, revoke: () => wbCall("POST", handoff + "/revoke", binding) };
      };
      const first = await prepare("manual");
      const stale = await prepare("concurrent");
      expect(stale.apply.manual_confirmation).not.toBe(first.apply.manual_confirmation);
      const other = await adminJson("/admin/v1/console-tokens", "POST", { project_id: "p1", name: "other", scopes });
      const otherReport = await api(other.secret, first.round + "/report");
      expect(await otherReport.json()).not.toHaveProperty("manual_apply");
      expect((await api(other.secret, first.round + "/deploy", first.apply)).status).toBe(403);
      expect((await api(first.capability, first.round + "/deploy", first.apply)).status).toBe(401);
      expect((await first.deploy({ manual_confirmation: undefined })).status).toBe(409);
      expect([403, 409]).toContain((await first.deploy(stale.apply)).status);
      expect([403, 409]).toContain((await first.deploy({ candidate_hash: "0".repeat(64) })).status);
      expect(readFileSync(skillPath, "utf8")).toBe(originalSkill);
      const written = await first.deploy();
      expect(written.status, JSON.stringify(written.body)).toBe(200);
      expect(written.body).toMatchObject({
        gate_decision: "manual", verified: false, push: expect.any(Object),
        write_receipt: { applied_version: { digest: candidate_hash }, restore_ref: expect.any(String) },
      });
      const receipt = written.body.write_receipt as WriteReceipt;
      const applied = (await first.read()).body;
      expect(applied).toMatchObject({ applied: true, write_receipt: receipt, proof_issued: false, external_report: { verified: false } });
      expect(applied).not.toHaveProperty("manual_apply");
      expect(readFileSync(skillPath, "utf8")).toBe(candidate);
      expect((await first.deploy()).body.write_receipt).toEqual(receipt);
      expect((await wbCall("POST", first.round + "/proof-bundle", {})).status).toBe(409);
      const restored = await wbCall("POST", "/sources/src-targets-e2e/targets/rollback", {
        binding_id: receipt.binding_id, restore_ref: receipt.restore_ref, expected_current: receipt.applied_version,
        reason: "Restore demo Skill",
      });
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect((await first.read()).body).toMatchObject({ applied: false, rolled_back: true });
      expect((await first.deploy()).status).toBe(409);
      // Rollback restored the bytes but advanced the generation. The old approval must fail.
      expect((await stale.deploy()).status).toBe(409);
      const completed = await prepare("completed");
      expect((await completed.revoke()).status).toBe(409);
      expect((await completed.read()).body.manual_apply).toEqual(completed.apply);
      expect(readFileSync(skillPath, "utf8")).toBe(originalSkill);
      expect(evalCommandInvocations).toBe(1);
      const unchanged = JSON.parse(readFileSync(path.join(codexHome, "loop.json"), "utf8"));
      expect(computeLoopAssetSha256(unchanged)).toBe(computeLoopAssetSha256(initialLoop));
    } finally {
      await adapter.close();
    }
  }, 180_000);
});
