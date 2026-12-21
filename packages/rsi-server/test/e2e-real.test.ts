/**
 * Real-process L2 → L3 delivery:
 * - Given a Codex rollout and a hook spool event, the adapter daemon captures the session,
 *   delivers it to a separately spawned rsi-server, and the session becomes readable through
 *   `/console/v1/sessions`.
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  extractMarkdownSections,
  type EvalRunResult,
  type TargetsPullResponse,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(process.cwd(), "../..");
const SERVER_BIN = path.resolve(process.cwd(), "dist", "bin.js");
const ADAPTER_BIN = path.resolve(ROOT, "packages", "rsi-adapter", "dist", "bin.js");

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
    const res = await fetch(`${l3Url}/console/v1/sessions?source_id=${sourceId}`, {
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
    build("@prismshadow/rsi-adapter");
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
    const health = await fetch(`${l3Url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    const admin = async (pathName: string, body: unknown) => {
      const res = await fetch(`${l3Url}${pathName}`, {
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
    const detail = await fetch(`${l3Url}/console/v1/sessions/src-e2e/sess-1`, {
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

  it("runs real codex-cli evaluation and full L3 <-> L2 <-> Workbench targets/1 lifecycle", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-e2e-targets-"));
    dirs.push(root);
    const codexHome = path.join(root, "codex-home");
    mkdirSync(path.join(codexHome, "skills", "demo_skill"), { recursive: true });
    mkdirSync(path.join(codexHome, "prompts"), { recursive: true });

    const initialPrompt =
      "# System Prompt\n\n## Rules\nFollow instructions for {{task_name}}.\n";
    const initialLoop = { max_steps: 12, retry_budget: 2, tool_timeout_ms: 30_000 };
    writeFileSync(
      path.join(codexHome, "skills", "demo_skill", "SKILL.md"),
      "# Demo Skill\n\n## Rules\nFollow instructions.\n",
      "utf8",
    );
    writeFileSync(path.join(codexHome, "prompts", "system.md"), initialPrompt, "utf8");
    writeFileSync(
      path.join(codexHome, "loop.json"),
      `${JSON.stringify(initialLoop, null, 2)}\n`,
      "utf8",
    );

    const realUserCodex = path.join(os.homedir(), ".codex");
    if (existsSync(path.join(realUserCodex, "auth.json"))) {
      copyFileSync(path.join(realUserCodex, "auth.json"), path.join(codexHome, "auth.json"));
    }
    let cleanProviderToml = "";
    if (existsSync(path.join(realUserCodex, "config.toml"))) {
      const rawCfg = readFileSync(path.join(realUserCodex, "config.toml"), "utf8");
      const modelLine = rawCfg.match(/^\s*model\s*=\s*"[^"]+"/m)?.[0]?.trim() ?? "";
      const providerLine = rawCfg.match(/^\s*model_provider\s*=\s*"[^"]+"/m)?.[0]?.trim() ?? "";
      const providerBlock =
        rawCfg.match(/\[model_providers\.[^\]]+\][\s\S]*?(?=\n\[|$)/)?.[0]?.trim() ?? "";
      cleanProviderToml = [
        modelLine,
        providerLine,
        "[features]",
        "hooks = false",
        providerBlock,
        "",
      ]
        .filter(Boolean)
        .join("\n");
      writeFileSync(path.join(codexHome, "config.toml"), cleanProviderToml, "utf8");
    }

    // 1. Start local OpenAI-compatible model server for L3 ReferenceExperimentDrivers
    const modelServer: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as {
          messages?: Array<{ role: string; content: string }>;
        };
        const sys = parsed.messages?.[0]?.content ?? "";
        const usr = parsed.messages?.[1]?.content ?? "";
        let replyObj: unknown;
        if (sys.includes("strict benchmark grader")) {
          const usrData = JSON.parse(usr || "{}") as { final_output?: string };
          const isCandidate = (usrData.final_output ?? "").includes("CANDIDATE_ACTIVE");
          replyObj = {
            score: isCandidate ? 95 : 70,
            reason: isCandidate ? "candidate asset verified in cell" : "baseline run",
          };
        } else if (sys.includes("diagnose benchmark failures")) {
          replyObj = {
            summary: "Target needs improved rules or parameter budget.",
            clusters: [
              {
                label: "baseline-gap",
                severity: "medium",
                case_ids: ["CASE-001-a", "CASE-002-b"],
                evidence_summary: "Baseline scored 70.",
              },
            ],
          };
        } else if (sys.includes("improve a Target text section")) {
          replyObj = {
            rationale: "Append PONG verification clause while preserving {{task_name}}",
            replacement_text:
              "## Rules\nFollow instructions for {{task_name}} and verify with PONG.\n",
          };
        } else if (sys.includes("tune a Loop parameter")) {
          replyObj = {
            rationale: "Raise max_steps from 12 to 14",
            parameter_value: 14,
          };
        } else {
          replyObj = { score: 80, reason: "fallback" };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(replyObj) } }],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", () => resolve()));
    const modelPort = (modelServer.address() as { port: number }).port;
    const modelUrl = `http://127.0.0.1:${modelPort}/v1`;

    // 2. Spawn real L3 rsi-server process
    const serverData = path.join(root, "server-data");
    const server = spawn(
      process.execPath,
      [SERVER_BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--data-dir", serverData],
      {
        env: {
          ...process.env,
          RSI_ADMIN_TOKEN: "",
          RSI_EXPERIMENT_MODEL_URL: modelUrl,
          RSI_EXPERIMENT_MODEL: "e2e-reference-model",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(server);
    const l3Url = await waitForLine(server, /listening (http:\/\/\S+)/);
    const adminToken = readFileSync(path.join(serverData, "admin-token"), "utf8").trim();

    const adminJson = async (pathName: string, method: "GET" | "POST", body?: unknown) => {
      const res = await fetch(`${l3Url}${pathName}`, {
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
    const consoleToken = (
      await adminJson("/admin/v1/console-tokens", "POST", {
        project_id: "p1",
        name: "targets-wb",
      })
    ).secret as string;

    // 2. Start real L2 rsi-adapter wired to real local codex-cli for live cell evaluation
    const codexJsCandidates = [
      "C:/nvm4w/nodejs/node_modules/@openai/codex/bin/codex.js",
      path.join(process.env.APPDATA ?? "", "npm/node_modules/@openai/codex/bin/codex.js"),
    ];
    const codexJs = codexJsCandidates.find((p) => existsSync(p));
    const canRunLiveCodex =
      !process.env.CI && codexJs !== undefined && existsSync(path.join(codexHome, "auth.json"));
    let evalCommandInvocations = 0;
    let realCodexInvocations = 0;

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
          scopes: ["control:read", "skills:write", "hooks:read", "hooks:manage", "eval:run"],
        },
      ],
      trustedProofKeys: verifierKeys,
      trustedPublisherKeys: publisherKeys,
      requireProofSignature: true,
      requirePublishGrant: true,
      evalBackend: {
        kind: "docker",
        command({ work, home }: { work: string; home: string }) {
          evalCommandInvocations += 1;
          if (cleanProviderToml !== "") {
            writeFileSync(path.join(home, "config.toml"), cleanProviderToml, "utf8");
          }
          if (canRunLiveCodex && codexJs !== undefined && realCodexInvocations === 0) {
            realCodexInvocations += 1;
            return {
              command: process.execPath,
              args: [
                codexJs,
                "exec",
                "--json",
                "--skip-git-repo-check",
                "-s",
                "read-only",
                "-C",
                work,
                "-",
              ],
              env: { ...process.env, CODEX_HOME: home },
            };
          }
          // Fast deterministic cell runner for the remaining benchmark matrix cells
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
              'if (fs.existsSync(sysPromptPath) && fs.readFileSync(sysPromptPath, "utf8").includes("verify with PONG")) marker = "CANDIDATE_ACTIVE";',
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

      // 3. Direct L2 /v1/evaluations invoking the real local codex-cli 0.174.0 binary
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
        run_id: "real-codex-eval-1",
        case_id: "case-live-codex",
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

      const evalRes1 = await fetch(`${adapter.url}/v1/evaluations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${controlToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(evalReqBody),
      });
      expect(evalRes1.status).toBe(200);
      const evalOut1 = (await evalRes1.json()) as EvalRunResult;
      expect(evalOut1.run_id).toBe("real-codex-eval-1");
      expect(evalOut1.status).toBe("completed");
      expect(evalOut1.session_id).toBeTruthy();
      expect(evalOut1.final_output).toBeTruthy();
      expect(evalOut1.target_evidence?.map((e) => e.coverage)).toEqual([
        "acted",
        "bound",
        "configured",
        "triggered",
      ]);

      // Idempotent replay with same run_id + identical request returns cached result without re-running Codex
      const evalRes2 = await fetch(`${adapter.url}/v1/evaluations`, {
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
      if (canRunLiveCodex) {
        expect(realCodexInvocations).toBe(1);
      }

      // Conflicting payload with same run_id returns 409 request_id_conflict
      const evalResConflict = await fetch(`${adapter.url}/v1/evaluations`, {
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

      // 5. Import benchmark via Workbench and run full 4-stage prompt replace_text experiment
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

      const runRes = await wbCall("POST", `/experiments/${expId}/rounds/1/stages/auto/run`);
      expect(runRes.status).toBe(202);
      const { run_id: stageRunId } = runRes.body as { run_id: string };
      const sseRes = await fetch(`${l3Url}/console/v1/runs/${stageRunId}/events`, {
        headers: { authorization: `Bearer ${consoleToken}` },
      });
      expect(sseRes.status).toBe(200);
      await sseRes.text();

      const expDetailRes = await wbCall("GET", `/experiments/${expId}`);
      expect(expDetailRes.status).toBe(200);
      const expDetail = (expDetailRes.body as { experiment: Record<string, any> }).experiment;
      const round1 = expDetail.rounds[0];
      expect(round1.stages.diagnose_eval.error).toBeUndefined();
      expect(round1.stages).toMatchObject({
        diagnose_eval: { status: "completed" },
        diagnose: { status: "completed" },
        propose: { status: "completed" },
        holdout_eval: { status: "completed" },
      });
      expect(round1.gate_status).toBe("approved");
      expect(round1.target_proof_ref).toBeTruthy();

      // Deploy prompt candidate via Workbench -> L3 mints ProofRef + PublishGrant -> L2 verifies & writes
      const deployRes = await wbCall("POST", `/experiments/${expId}/rounds/1/deploy`, {
        candidate_hash: round1.candidate_hash,
      });
      expect(deployRes.status).toBe(200);
      const deployBody = deployRes.body as { write_receipt: WriteReceipt };
      expect(deployBody.write_receipt.applied_version.generation).toBe(2);
      expect(deployBody.write_receipt.restore_ref).toMatch(/^trst_/);
      expect(deployBody.write_receipt.usage_evidence.length).toBeGreaterThan(0);

      const updatedPromptOnDisk = readFileSync(
        path.join(codexHome, "prompts", "system.md"),
        "utf8",
      );
      expect(updatedPromptOnDisk).not.toBe(initialPrompt);
      expect(updatedPromptOnDisk).toContain("{{task_name}}");

      // Rollback via Workbench -> L3 discovers previous_version.digest from WriteReceipt & mints PublishGrant
      const rbkRes = await wbCall("POST", "/sources/src-targets-e2e/targets/rollback", {
        binding_id: "system",
        restore_ref: deployBody.write_receipt.restore_ref,
        expected_current: deployBody.write_receipt.applied_version,
        reason: "e2e rollback verification",
      });
      expect(rbkRes.status).toBe(200);
      const rbkReceipt = rbkRes.body as WriteReceipt;
      expect(rbkReceipt.applied_version.generation).toBe(3);
      expect(rbkReceipt.applied_version.digest).toBe(basePromptDigest);
      expect(readFileSync(path.join(codexHome, "prompts", "system.md"), "utf8")).toBe(
        initialPrompt,
      );

      // 6. Run and deploy loop set_parameter experiment via Workbench
      const loopExpRes = await wbCall("POST", "/experiments", {
        source_id: "src-targets-e2e",
        benchmark_id: "bench-e2e-targets",
        target_id: "loop:max_steps",
      });
      expect(loopExpRes.status).toBe(201);
      const loopExpId = String(
        (loopExpRes.body as { experiment: Record<string, any> }).experiment.exp_id,
      );
      const loopRunRes = await wbCall(
        "POST",
        `/experiments/${loopExpId}/rounds/1/stages/auto/run`,
      );
      expect(loopRunRes.status).toBe(202);
      const { run_id: loopStageRunId } = loopRunRes.body as { run_id: string };
      const loopSse = await fetch(`${l3Url}/console/v1/runs/${loopStageRunId}/events`, {
        headers: { authorization: `Bearer ${consoleToken}` },
      });
      await loopSse.text();

      const loopDetail = (
        (await wbCall("GET", `/experiments/${loopExpId}`)).body as {
          experiment: Record<string, any>;
        }
      ).experiment;
      const loopRound1 = loopDetail.rounds[0];
      expect(loopRound1.gate_status).toBe("approved");
      expect(loopRound1.base_value).toBe(12);
      expect(loopRound1.candidate_value).toBe(14);

      const loopDeployRes = await wbCall("POST", `/experiments/${loopExpId}/rounds/1/deploy`, {
        candidate_hash: loopRound1.candidate_hash,
      });
      expect(loopDeployRes.status).toBe(200);
      const loopDeployBody = loopDeployRes.body as { write_receipt: WriteReceipt };
      expect(loopDeployBody.write_receipt.applied_version.generation).toBe(2);

      const updatedLoopOnDisk = JSON.parse(
        readFileSync(path.join(codexHome, "loop.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(updatedLoopOnDisk.max_steps).toBe(14);
      expect(computeLoopAssetSha256(updatedLoopOnDisk)).toBe(
        loopDeployBody.write_receipt.applied_version.digest,
      );
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    }
  }, 180_000);
});
