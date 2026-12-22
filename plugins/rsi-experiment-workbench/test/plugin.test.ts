import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { driverSettingOptions, type BenchmarkImportResult, type RsiDownResult, type RsiStatusResult, type RsiUpResult } from "@prismshadow/rsi-stack";
import {
  createRsiBenchmarkImportCommand,
  createRsiDownCommand,
  createRsiStatusCommand,
  createRsiUpCommand,
} from "../src/cli.js";
import type { RsiWorkbenchStack } from "../src/config.js";
import { createRsiWorkbenchRoutes, sanitizeStackJson } from "../src/routes.js";
import { createRsiWorkbenchStatus } from "../src/status.js";
import { resolveBundledBinary } from "../src/stack-service.js";

function cliCtx(): CliCommandContext & { code: number; out: string; err: string } {
  const state = { code: 0, out: "", err: "" };
  return {
    messages: { language: "en" },
    stdout: {
      write(text: string) {
        state.out += text;
        return true;
      },
    },
    stderr: {
      write(text: string) {
        state.err += text;
        return true;
      },
    },
    exit(code: number) {
      state.code = code;
    },
    get code() {
      return state.code;
    },
    get out() {
      return state.out;
    },
    get err() {
      return state.err;
    },
  } as CliCommandContext & { code: number; out: string; err: string };
}

function mockStack(overrides: Partial<RsiWorkbenchStack> = {}): RsiWorkbenchStack {
  const statusPayload: RsiStatusResult = {
    l3: { healthy: true, pid: 1, port: 7373 },
    l2: { healthy: true, pid: 2, port: 7374 },
    handoff: { present: true, valid: true },
    l3_url: "http://127.0.0.1:7373",
    l2_url: "http://127.0.0.1:7374",
    source_id: "codex-local",
    project_id: "default_project",
    agent_id: null,
    driver: "codex",
  };
  return {
    settings: () => ({
      autoStart: false,
      driver: "auto",
      l3Port: 7373,
      l2Port: 7374,
      projectId: "default_project",
    }),
    defaultUpOptions: () => ({}),
    mergeOptions: (o) => o ?? {},
    up: vi.fn(async () => ({ ok: true, console_token: "secret" } as RsiUpResult & { console_token: string })),
    status: vi.fn(async () => statusPayload),
    down: vi.fn(async () => ({ ok: true, l3_stopped: true, l2_stopped: true } as RsiDownResult)),
    importBenchmarkDir: vi.fn(
      async (): Promise<BenchmarkImportResult> => ({
        ok: true,
        benchmark_id: "bench-1",
        case_count: 2,
        content_sha256: "abc",
      }),
    ),
    cachedStatus: () => statusPayload,
    refreshStatus: vi.fn(async () => statusPayload),
    handleSaved: vi.fn(async () => {}),
    ...overrides,
  };
}

async function runCli(command: Command, argv: string[]) {
  const ctx = cliCtx();
  await command.parseAsync(argv, { from: "user" });
  return ctx;
}

describe("driver settings", () => {
  it("writes the registry's selectable drivers into the host contribution", () => {
    const source = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts"),
      "utf8",
    );
    for (const option of driverSettingOptions()) {
      expect(source).toContain(`value: "${option.value}"`);
      expect(source).toContain(`title: "${option.title}"`);
      expect(source).toContain(`titleZh: "${option.titleZh}"`);
    }
  });
});

describe("HTTP routes", () => {
  it("serves stack status and up/down without console_token", async () => {
    const stack = mockStack({
      up: vi.fn(async () => ({
        ok: true,
        l3_url: "http://127.0.0.1:7373",
        l2_url: "http://127.0.0.1:7374",
        project_id: "default_project",
        source_id: "x",
        agent_id: null,
        driver: "codex",
        handoff_file: "/tmp/h.json",
        l3: { status: "started", healthy: true },
        l2: { status: "started", healthy: true },
        console_token: "must-not-leak",
      })),
    });
    const app = createRsiWorkbenchRoutes(stack);

    const statusRes = await app.request("/stack/status");
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.console_token).toBeUndefined();
    expect(JSON.stringify(statusBody)).not.toContain("console_token");

    const upRes = await app.request("/stack/up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ driver: "codex" }),
    });
    expect(upRes.status).toBe(200);
    const upBody = await upRes.json();
    expect(upBody.console_token).toBeUndefined();
    expect(sanitizeStackJson({ nested: { console_token: "x", ok: true } })).toEqual({
      nested: { ok: true },
    });

    const badRes = await app.request("/stack/up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ driver: "nope" }),
    });
    expect(badRes.status).toBe(400);

    const downRes = await app.request("/stack/down", { method: "POST", body: "{}" });
    expect(downRes.status).toBe(200);

    const acquireLease = vi.fn();
    const releaseLease = vi.fn();
    const leaseApp = createRsiWorkbenchRoutes(
      mockStack({ acquireLease, releaseLease }),
    );
    const hbRes = await leaseApp.request("/stack/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: "wb-client-1" }),
    });
    expect(hbRes.status).toBe(200);
    expect(acquireLease).toHaveBeenCalledWith("wb-client-1");

    const relRes = await leaseApp.request("/stack/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: "wb-client-1" }),
    });
    expect(relRes.status).toBe(200);
    expect(releaseLease).toHaveBeenCalledWith("wb-client-1");
  });
});

describe("CLI handlers", () => {
  it("runs rsi.up / status / down / benchmark import with injected stack", async () => {
    const stack = mockStack();
    const getStack = () => stack;
    const hooks = { stack };

    const up = new Command("up");
    createRsiUpCommand(getStack, hooks).register(up, cliCtx());
    await runCli(up, ["--json"]);
    expect(stack.up).toHaveBeenCalled();

    const status = new Command("status");
    createRsiStatusCommand(getStack, hooks).register(status, cliCtx());
    await runCli(status, ["--json"]);
    expect(stack.status).toHaveBeenCalled();

    const down = new Command("down");
    createRsiDownCommand(getStack, hooks).register(down, cliCtx());
    await runCli(down, ["--json"]);
    expect(stack.down).toHaveBeenCalled();

    const bench = new Command("import");
    createRsiBenchmarkImportCommand(getStack, hooks).register(bench, cliCtx());
    await runCli(bench, ["./bench", "--json"]);
    expect(stack.importBenchmarkDir).toHaveBeenCalled();
  });
});

describe("status provider", () => {
  it("reports notices, actions, and run handlers", async () => {
    const stack = mockStack();
    const status = createRsiWorkbenchStatus(() => stack);
    expect(status.report?.()).toBeDefined();
    expect(status.notices?.({}, {} as never).length).toBeGreaterThan(0);
    const actions = status.actions?.() ?? [];
    expect(actions.map((a) => a.id)).toEqual(expect.arrayContaining(["start", "stop", "refresh"]));
    await status.run?.("refresh");
    expect(stack.refreshStatus).toHaveBeenCalled();
    await status.run?.("start");
    expect(stack.up).toHaveBeenCalled();
    await status.run?.("stop");
    expect(stack.down).toHaveBeenCalled();
  });
});

describe("bundled binary resolver", () => {
  it("resolves dist or workspace fallback paths", () => {
    const server = resolveBundledBinary("server");
    const adapter = resolveBundledBinary("adapter");
    expect(path.isAbsolute(server)).toBe(true);
    expect(path.isAbsolute(adapter)).toBe(true);
    const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
    const distServer = path.join(pkgRoot, "dist", "rsi-server-bin.js");
    if (existsSync(distServer)) {
      expect(server).toBe(distServer);
    }
  });
});