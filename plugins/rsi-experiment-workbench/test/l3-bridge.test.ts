import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchRequest } from "@prismshadow/penguin-server/api";
import { projectServiceProof } from "@prismshadow/rsi-adapter";
import type { RsiStackEffects } from "@prismshadow/rsi-stack";
import type { RsiWorkbenchConfigReader } from "../src/config.js";
import { RsiStackService } from "../src/stack-service.js";
import plugin, {
  resolveLocalHandoffPath,
  validateL3Url,
} from "../workbenches/rsi-experiment/index.ts";

const tempDirs: string[] = [];

function makeHandler() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-wb-test-"));
  tempDirs.push(dir);
  const host = {
    dataPaths: () => ({ dataDir: dir, cacheDir: dir, stateDir: dir }),
    createSession: vi.fn(),
    run: vi.fn(),
    sessionStatus: vi.fn(),
    sessionResult: vi.fn(),
  };
  return {
    dir,
    main: plugin.modules.Workbench.create({ use: { host } }).api.main,
  };
}

function req(overrides: Partial<WorkbenchRequest>): WorkbenchRequest {
  return {
    method: "GET",
    path: "/workbench/state",
    query: {},
    headers: {},
    body: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("validateL3Url", () => {
  it("allows http for loopback hosts and requires https for remote hosts", () => {
    expect(validateL3Url("http://127.0.0.1:7373/")).toEqual({
      ok: true,
      url: "http://127.0.0.1:7373",
    });
    expect(validateL3Url("http://localhost:7373")).toEqual({
      ok: true,
      url: "http://localhost:7373",
    });
    expect(validateL3Url("http://rsi.example.com:7373").ok).toBe(false);
    expect(validateL3Url("https://rsi.example.com/").ok).toBe(true);
    expect(validateL3Url("https://user:pass@rsi.example.com").ok).toBe(false);
  });
});

describe("UEP Workbench L3 bridge", () => {
  it("fails closed (503) on L3 routes when unconfigured, while state returns configured: false", async () => {
    const { dir, main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", path.join(dir, "missing-handoff.json"));
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    vi.stubEnv("RSI_SERVER_HOME", path.join(dir, "rsi-server-home"));
    const stateRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateRes.status).toBe(200);
    expect((stateRes.body as { configured: boolean }).configured).toBe(false);

    const createExp = await main.handle(
      req({ method: "POST", path: "/workbench/experiments", body: {} }),
    );
    expect(createExp.status).toBe(503);
  });

  it.each([
    ["member", "api", 403],
    ["member", "human", 403],
    ["owner", "api", 403],
    ["owner", "human", 200],
  ] as const)("checks %s via %s before reading workbench targets", async (role, via, status) => {
    const { main } = makeHandler();
    const res = await main.handle({
      ...req({ method: "GET", path: "/workbench/state" }),
      caller: { userId: "u1", role, via },
    } as WorkbenchRequest);
    expect(res.status).toBe(status);
  });

  it("binds project routes to the page and never falls back to the configured Console", async () => {
    const { main } = makeHandler();
    const external = vi.fn();
    vi.stubGlobal("fetch", external);
    const headers = { "x-uep-page": "a".repeat(64) };
    const path = "/workbench/projects";
    expect((await main.handle(req({ path }))).status).toBe(403);
    expect((await main.handle(req({ path, headers }))).body).toEqual({ projects: [] });
    for (const caller of [{ role: "owner", via: "api" }, { role: "member", via: "human" }]) {
      expect((await main.handle({ ...req({ path, headers }), caller } as WorkbenchRequest)).status).toBe(403);
    }
    expect((await main.handle(req({ method: "POST", headers, path: path + "/connect",
      body: { code: "https://example.invalid" } }))).status).toBe(400);
    expect(external).not.toHaveBeenCalled();
  });

  it("forwards the verification allowlist with the correct methods and no pairing header", async () => {
    const { main, dir } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", path.join(dir, "no-handoff"));
    vi.stubEnv("PENGUIN_RSI_L3_URL", "https://console.invalid");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "test-only");
    const requests = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", requests);
    const roundPath = "/experiments/exp_1/rounds/2/";
    for (const action of ["create", "plan", "verify", "pause", "resume", "cancel", "report"]) {
      const route = action === "create" ? "/verifications" : roundPath + action;
      const method = action === "report" ? "GET" : "POST";
      const body = action === "create"
        ? { runtime: { provider: "custom", model_id: "deepseek-flash", thinking: "medium" },
            reproduction: { schema_version: 1, selection: "strict_train_improvement" }, concurrency: 24 }
        : method === "POST" ? { plan_id: "approved" } : null;
      const result = await main.handle(req({ method, path: "/workbench" + route, headers: { "x-uep-page": "private" }, body }));
      expect(result.status).toBe(200);
      const [url, init] = requests.mock.calls.at(-1)!;
      expect(String(url)).toBe("https://console.invalid/console/v1" + route);
      expect(init.method).toBe(method);
      expect(init.body).toBe(body ? JSON.stringify(body) : undefined);
      expect(init.headers).not.toHaveProperty("x-uep-page");
    }
    for (const suffix of ["verify", "resume", "cancel", "plan"]) {
      expect((await main.handle(req({ path: "/workbench" + roundPath + suffix }))).status).toBe(400);
    }
    expect(requests).toHaveBeenCalledTimes(7);
  });

  function savedHandoff() {
    const { dir, main } = makeHandler();
    const config = path.join(realpathSync.native(dir), "l3-config.json");
    const local = path.join(realpathSync(dir), "server", "workbench-handoff.json");
    mkdirSync(path.dirname(local));
    const saved = { l3_url: "http://127.0.0.1:48391", console_token: "test-saved" };
    const fallback = { l3_url: "http://127.0.0.1:48392", console_token: "test-local" };
    writeFileSync(config, JSON.stringify(saved), { mode: 0o600 });
    writeFileSync(local, JSON.stringify(fallback), { mode: 0o600 });
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", local);
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    const receipt = { execution: "external", exp_id: "exp_1", round: 2, plan_id: "a".repeat(64),
      handoff_id: "b".repeat(32), canvas_id: "canvas", status: "pending" };
    const bindings = path.join(path.dirname(local), "handoff-bindings");
    const pointer = path.join(bindings, receipt.handoff_id + ".json");
    const route = "/workbench/experiments/exp_1/rounds/2/handoff";
    const post = (suffix = "") => main.handle(req({ method: "POST", path: route + suffix,
      body: { plan_id: receipt.plan_id, ...(suffix ? { handoff_id: receipt.handoff_id } : { canvas_id: receipt.canvas_id }) } }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(receipt)));
    return { config, local, saved, fallback, bindings, pointer, receipt, route, main, post };
  }

  it("retries a transient handoff GET once, without replaying mutations or authorization errors", async () => {
    const { main, route, post, receipt } = savedHandoff();
    const poll = () => main.handle(req({path:route}));
    const reset = new TypeError("private endpoint", {cause:Object.assign(new Error(),{code:"ECONNRESET"})});
    const fetch = vi.fn().mockRejectedValueOnce(reset).mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({}, {status:502})).mockRejectedValueOnce(reset)
      .mockResolvedValueOnce(Response.json({}, {status:403})).mockRejectedValueOnce(reset);
    vi.stubGlobal("fetch",fetch);
    expect(await poll()).toMatchObject({status:200,body:receipt});
    const failure = await poll();
    expect(failure.status).toBe(502);
    expect(JSON.stringify(failure.body)).not.toContain("private");
    expect((await poll()).status).toBe(403);
    expect((await post()).status).toBe(502);
    expect(fetch.mock.calls.map(([,options]) => options.method)).toEqual(["GET","GET","GET","GET","GET","POST"]);
  });

  it("binds a saved loopback handoff to its private config through authorization and revocation", async () => {
    const { config, local, saved, fallback, bindings, pointer, receipt, post } = savedHandoff();
    const start = Date.now();
    expect((await post()).body).toEqual({ ...receipt, service_binding: "ready" });
    const binding = JSON.parse(readFileSync(pointer, "utf8"));
    expect(binding).toEqual({ version: 1, config_file: config, l3_url: saved.l3_url, expires_at: expect.any(String) });
    expect(Date.parse(binding.expires_at) - start).toBeGreaterThanOrEqual(25 * 3600_000);
    expect(Date.parse(binding.expires_at) - Date.now()).toBeLessThanOrEqual(25 * 3600_000);
    if (process.platform !== "win32") {
      expect(lstatSync(bindings).mode & 0o777).toBe(0o700);
      expect(lstatSync(pointer).mode & 0o777).toBe(0o600);
    }
    const stale = path.join(bindings, "c".repeat(32) + ".json");
    writeFileSync(stale, JSON.stringify({ ...binding, expires_at: new Date(0).toISOString() }), { mode: 0o600 });
    receipt.status = "authorized";
    expect((await post("/authorize")).body).toEqual({ ...receipt, service_binding: "ready" });
    expect(existsSync(stale)).toBe(false);
    receipt.status = "revoked";
    expect((await post("/revoke")).body).toEqual(receipt);
    expect(existsSync(pointer)).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(JSON.stringify(saved));
    expect(readFileSync(local, "utf8")).toBe(JSON.stringify(fallback));
  });

  it("never writes a binding for unrelated, unsuccessful or mismatched handoff receipts", async () => {
    const { bindings, receipt, main, route, post } = savedHandoff();
    expect((await main.handle(req({ path: route }))).body).toEqual(receipt);
    for (const mismatch of [{ handoff_id: "../invalid" }, { exp_id: "elsewhere" }, { round: 1 }, { plan_id: "other" }]) {
      vi.stubGlobal("fetch", async () => Response.json({ ...receipt, ...mismatch }));
      expect((await post()).body).toMatchObject({ service_binding: "failed" });
    }
    vi.stubGlobal("fetch", async () => Response.json({ ...receipt, handoff_id: "f".repeat(32), status: "authorized" }));
    expect((await post("/authorize")).body).toMatchObject({ service_binding: "failed" });
    vi.stubGlobal("fetch", async () => Response.json(receipt, { status: 409 }));
    expect(await post()).toMatchObject({ status: 409, body: receipt });
    expect(existsSync(bindings)).toBe(false);
  });

  it("does not bind remote, environment or normal local handoffs", async () => {
    const { bindings, config, post, receipt } = savedHandoff();
    writeFileSync(config, JSON.stringify({ l3_url: "https://console.invalid", console_token: "test-remote" }));
    expect((await post()).body).toEqual({ ...receipt, service_binding: "unknown" });
    rmSync(config);
    expect((await post()).body).toEqual(receipt);
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:48393");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "test-env");
    expect((await post()).body).toEqual({ ...receipt, service_binding: "unknown" });
    expect(existsSync(bindings)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("rejects symlinked binding directories and files", async () => {
    const { bindings, pointer, post, config, saved } = savedHandoff();
    symlinkSync(path.dirname(config), bindings, "dir");
    expect((await post()).body).toMatchObject({ service_binding: "failed" });
    expect(existsSync(pointer)).toBe(false);
    rmSync(bindings);
    mkdirSync(bindings, { mode: 0o700 });
    symlinkSync(config, pointer);
    expect((await post()).body).toMatchObject({ service_binding: "failed" });
    expect(lstatSync(pointer).isSymbolicLink()).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(JSON.stringify(saved));
  });

  it("verifies and persists L3 config without ever exposing console_token", async () => {
    const { dir, main } = makeHandler();
    const fetchMock = vi.fn(async (url: URL) => {
      if (String(url).endsWith("/console/v1/session")) {
        return Response.json({ project_id: "default_project", scopes: ["experiment:read"] });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const saveRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/connection/save",
        body: { l3_url: "http://127.0.0.1:7373", console_token: "rsi_console_secret_123" },
      }),
    );
    expect(saveRes.status).toBe(200);
    expect(JSON.stringify(saveRes.body)).not.toContain("rsi_console_secret_123");

    const stored = readFileSync(path.join(dir, "l3-config.json"), "utf8");
    expect(stored).toContain("rsi_console_secret_123");

    const connRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connRes.status).toBe(200);
    expect(connRes.body).toMatchObject({
      configured: true,
      l3_url: "http://127.0.0.1:7373",
      has_token: true,
      source: "saved",
    });
    expect(JSON.stringify(connRes.body)).not.toContain("rsi_console_secret_123");
  });

  it("forwards stage runs and SSE events using console bearer auth and stripping cookies", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/console/v1/experiments/exp_1/rounds/1/stages/auto/run")) {
        return Response.json({ run_id: "run_99", status: "queued" }, { status: 202 });
      }
      if (target.endsWith("/console/v1/runs/run_99/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: run.completed\ndata: {"ok":true}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ url: target, method: init?.method });
    });
    vi.stubGlobal("fetch", fetchMock);

    const runRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/experiments/exp_1/rounds/1/stages/auto/run",
        headers: { cookie: "penguin_session=secret" },
        body: {},
      }),
    );
    expect(runRes).toEqual({ status: 202, body: { run_id: "run_99", status: "queued" } });

    const [, runInit] = fetchMock.mock.calls[0]!;
    expect(runInit?.headers).toMatchObject({
      authorization: "Bearer rsi_console_env_tok",
      "content-type": "application/json",
    });
    expect(runInit?.headers).not.toHaveProperty("cookie");
    expect(runInit?.redirect).toBe("error");

    const sseRes = await main.handle(
      req({
        method: "GET",
        path: "/workbench/runs/run_99/events",
        headers: { "last-event-id": "1" },
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers?.["content-type"]).toContain("text/event-stream");
    const chunks: string[] = [];
    for await (const chunk of sseRes.stream!) {
      chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    }
    expect(chunks.join("")).toContain("event: run.completed");
    const history = await main.handle(req({
      method: "GET",
      path: "/workbench/experiments/exp_1/rounds/2/timeline",
    }));
    expect(history.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/experiments/exp_1/rounds/2/timeline",
      method: "GET",
    });
    const attempts = await main.handle(req({
      method: "GET",
      path: "/workbench/experiments/exp_1/rounds/2/attempts",
    }));
    expect(attempts.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/experiments/exp_1/rounds/2/attempts",
      method: "GET",
    });
    const pauseRes = await main.handle(req({
      method: "POST",
      path: "/workbench/experiments/exp_1/rounds/2/pause",
      body: {},
    }));
    expect(pauseRes.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/experiments/exp_1/rounds/2/pause",
      method: "POST",
    });
    const importSessRes = await main.handle(req({
      method: "POST",
      path: "/workbench/sessions/import",
      body: { source_id: "src-1", records: [] },
    }));
    expect(importSessRes.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/sessions/import",
      method: "POST",
    });

    const snapshot = await main.handle(req({
      method: "GET",
      path: "/workbench/sessions/src-1/sess-1",
      query: { revision: "2", unrelated: "ignore" },
    }));
    expect(snapshot.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/sessions/src-1/sess-1?revision=2",
      method: "GET",
    });
    const materializeRes = await main.handle(req({
      method: "POST",
      path: "/workbench/sessions/materialize",
      body: { source_id: "src-1", session_ids: ["sess-1"] },
    }));
    expect(materializeRes.body).toEqual({
      url: "http://127.0.0.1:7373/console/v1/sessions/materialize",
      method: "POST",
    });
  });

  it("auto-connects via PENGUIN_RSI_HANDOFF_FILE without exposing console_token", async () => {
    const { dir, main } = makeHandler();
    const handoffFile = path.join(dir, "handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({
        l3_url: "http://127.0.0.1:7373",
        console_token: "rsi_handoff_secret",
      }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);

    const fetchMock = vi.fn(async (url: URL) => {
      const target = String(url);
      if (target.endsWith("/console/v1/session")) {
        return Response.json({ project_id: "p-handoff", scopes: ["experiment:read"] });
      }
      if (target.includes("/console/v1/sessions")) {
        return Response.json({ sessions: [], total: 0, limit: 30, offset: 0 });
      }
      if (target.endsWith("/console/v1/sources")) {
        return Response.json({ sources: [] });
      }
      if (target.endsWith("/console/v1/benchmarks")) {
        return Response.json({ benchmarks: [] });
      }
      if (target.endsWith("/console/v1/experiments")) {
        return Response.json({ experiments: [] });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const stateRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateRes.status).toBe(200);
    const body = stateRes.body as {
      configured: boolean;
      connection: { source: string; has_token: boolean };
      recent_sessions: unknown[];
    };
    expect(body.configured).toBe(true);
    expect(body.connection).toMatchObject({
      source: "local_handoff",
      has_token: true,
      l3_url: "http://127.0.0.1:7373",
    });
    expect(JSON.stringify(body)).not.toContain("rsi_handoff_secret");
    expect(body.recent_sessions).toEqual([]);

    const connRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(JSON.stringify(connRes.body)).not.toContain("rsi_handoff_secret");
    expect(resolveLocalHandoffPath()).toBe(handoffFile);
  });

  it("follows a single external run without persisting it or replacing the user's choice", async () => {
    const { dir, main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "read_only");
    const experiments: Array<{ exp_id: string; status: string; active_run_id?: string | null }> = [
      { exp_id: "latest", status: "running", active_run_id: null },
      { exp_id: "external", status: "ready", active_run_id: "run_1" },
    ];
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const route = url.pathname.slice("/console/v1".length);
      calls.push(`${init.method} ${route}`);
      if (route === "/session") return Response.json({ scopes: ["experiment:read"] });
      if (route === "/experiments") return Response.json({ experiments });
      if (route === "/sessions") {
        return Response.json({ sessions: [{ source_id: url.searchParams.get("source_id") }] });
      }
      const exp = experiments.find((e) => route === "/experiments/" + e.exp_id);
      if (!exp) return Response.json({});
      const active_run = exp.active_run_id ? { run_id: exp.active_run_id, status: "running" } : null;
      return Response.json({ experiment: { ...exp, active_run, source_id: "src-2" } });
    });
    const state = async (query = {}) => (await main.handle(req({ query }))).body;
    const select = (selected_exp_id: string | null) => main.handle(req({
      method: "POST", path: "/workbench/selection", body: { selected_exp_id },
    }));
    expect(await state({ current_exp_id: "latest" })).toMatchObject({
      running_exp_ids: ["external"],
      active_experiment: { exp_id: "external", active_run: { run_id: "run_1" } },
      recent_sessions: [{ source_id: "src-2" }],
    });
    expect(calls.filter((c) => c.includes("/experiments/"))).toEqual(["GET /experiments/external"]);
    expect(await state({ source_id: "src-1" })).toMatchObject({
      running_exp_ids: ["external"],
      selection: { selected_source_id: "src-1" },
      recent_sessions: [{ source_id: "src-1" }],
    });
    await select("missing-on-this-server");
    expect(await state()).toMatchObject({ active_experiment: { exp_id: "external" } });
    experiments.unshift({ exp_id: "legacy", status: "queued" });
    expect(await state()).toMatchObject({
      running_exp_ids: ["legacy", "external"], active_experiment: null,
    });
    expect(await state({ current_exp_id: "external" })).toMatchObject({
      active_experiment: { exp_id: "external" },
    });
    experiments.pop();
    expect(await state()).toMatchObject({ active_experiment: { exp_id: "legacy" } });
    await select("latest");
    expect(await state({ exp_id: "missing" })).toMatchObject({ active_experiment: { exp_id: "latest" } });
    expect(await state({ exp_id: "legacy" })).toMatchObject({ active_experiment: { exp_id: "legacy" } });
    expect(await state()).toMatchObject({ active_experiment: { exp_id: "latest" } });
    await select(null);
    expect(await state()).toMatchObject({ active_experiment: null, running_exp_ids: ["legacy"] });
    expect(JSON.parse(readFileSync(path.join(dir, "ui-state.json"), "utf8"))).toEqual({ selected_exp_id: null });
    expect(new Set(calls.filter((c) => !c.startsWith("GET ")))).toEqual(
      new Set(["POST /sources/src-1/targets/list", "POST /sources/src-2/targets/list"]),
    );
  });

  it("rejects non-loopback l3_url in workbench handoff", async () => {
    const { dir, main } = makeHandler();
    const handoffFile = path.join(dir, "remote-handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({
        l3_url: "https://rsi.example.com",
        console_token: "tok",
      }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);

    const connRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connRes.status).toBe(200);
    expect(connRes.body).toMatchObject({
      configured: false,
      source: "local_handoff",
    });
    expect((connRes.body as { error: string }).error).toMatch(/loopback/i);
    expect(JSON.stringify(connRes.body)).not.toContain('"console_token"');
  });

  it("prefers saved config over env and local handoff and forwards the winning token", async () => {
    const { dir, main } = makeHandler();
    const workbenchNotice = vi.fn(async () => ({ textZh: "本机版本待确认" }));
    vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", {
      up: vi.fn(), openLocalBrowser: vi.fn(), localWorkbenchNotice: workbenchNotice,
    });
    const overview = async () => (await main.handle(req({ method: "GET", path: "/canvas/overview" }))).body;
    writeFileSync(
      path.join(dir, "l3-config.json"),
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: "saved_tok" }),
      "utf8",
    );
    const handoffFile = path.join(dir, "handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: "handoff_tok" }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "env_tok");
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.authorization) seenAuth.push(headers.authorization);
      if (String(url).includes("/console/v1/sessions")) {
        return Response.json({ sessions: [], total: 0 });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const connRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connRes.body).toMatchObject({ source: "saved", configured: true });
    expect(JSON.stringify(connRes.body)).not.toContain("saved_tok");
    await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(seenAuth.at(-1)).toBe("Bearer saved_tok");
    expect(await overview()).not.toHaveProperty("session.workbench_notice");

    rmSync(path.join(dir, "l3-config.json"));
    const connEnv = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connEnv.body).toMatchObject({ source: "env", configured: true });
    await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(seenAuth.at(-1)).toBe("Bearer env_tok");
    expect(await overview()).not.toHaveProperty("session.workbench_notice");
    expect(workbenchNotice).not.toHaveBeenCalled();

    vi.unstubAllEnvs();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
    const connHandoff = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connHandoff.body).toMatchObject({ source: "local_handoff", configured: true });
    await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(seenAuth.at(-1)).toBe("Bearer handoff_tok");
    expect(await overview()).toHaveProperty("session.workbench_notice", "本机版本待确认");
    expect(workbenchNotice).toHaveBeenCalledWith("http://127.0.0.1:7373");
  });

  it("stays disconnected after /connection/remove even when local handoff exists, and reconnects via /connection/use-local", async () => {
    const { dir, main } = makeHandler();
    const handoffFile = path.join(dir, "handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: "handoff_secret" }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);

    const before = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(before.body).toMatchObject({
      configured: true,
      source: "local_handoff",
      disconnected: false,
      handoff_available: true,
    });

    const removed = await main.handle(
      req({ method: "POST", path: "/workbench/connection/remove", body: {} }),
    );
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({
      ok: true,
      connection: {
        configured: false,
        source: null,
        disconnected: true,
        handoff_available: true,
      },
    });

    const stateAfter = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateAfter.status).toBe(200);
    expect(stateAfter.body).toMatchObject({
      configured: false,
      connection: {
        configured: false,
        disconnected: true,
        handoff_available: true,
      },
    });

    const blocked = await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(blocked.status).toBe(503);

    const reconnected = await main.handle(
      req({ method: "POST", path: "/workbench/connection/use-local", body: {} }),
    );
    expect(reconnected.status).toBe(200);
    expect(reconnected.body).toMatchObject({
      ok: true,
      connection: {
        configured: true,
        source: "local_handoff",
        disconnected: false,
        handoff_available: true,
      },
    });
    expect(JSON.stringify(reconnected.body)).not.toContain("handoff_secret");
  });

  it("rejects malformed URL and empty token in local handoff", async () => {
    const { dir, main } = makeHandler();
    const badUrlFile = path.join(dir, "bad-url.json");
    writeFileSync(
      badUrlFile,
      JSON.stringify({ l3_url: "not-a-valid-url", console_token: "tok" }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", badUrlFile);
    const badUrlRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(badUrlRes.body).toMatchObject({ configured: false, source: "local_handoff" });
    expect((badUrlRes.body as { error: string }).error).toMatch(/valid URL/i);

    const emptyTokenFile = path.join(dir, "empty-tok.json");
    writeFileSync(
      emptyTokenFile,
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: "   " }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", emptyTokenFile);
    const emptyTokRes = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(emptyTokRes.body).toMatchObject({ configured: false, source: "local_handoff" });
    expect((emptyTokRes.body as { error: string }).error).toMatch(/empty/i);
  });

  it("returns recent_sessions from L3 /console/v1/sessions in GET /workbench/state", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    const student_runtime = { model_id: "deepseek-flash", provider: "custom", thinking: "medium" };
    const fetchMock = vi.fn(async (url: URL) => {
      const target = String(url);
      if (target.endsWith("/console/v1/session")) {
        return Response.json({
          project_id: "default_project",
          scopes: ["experiment:read"],
          features: { experiment_stages: {} },
        });
      }
      if (target.includes("/console/v1/sessions?")) {
        return Response.json({
          sessions: [
            { source_id: "src-a", session_id: "sess-1", updated_at: "2026-12-01T00:00:00Z" },
          ],
          total: 1,
          limit: 30,
          offset: 0,
        });
      }
      if (target.endsWith("/console/v1/sources")) {
        return Response.json({
          sources: [{ source_id: "src-a", harness_type: "codex", connection_modes: ["push"] }],
        });
      }
      if (target.endsWith("/console/v1/benchmarks")) {
        return Response.json({ benchmarks: [] });
      }
      if (target.endsWith("/console/v1/experiments")) {
        return Response.json({ experiments: [] });
      }
      if (target.includes("/console/v1/sources/src-a/health")) {
        return Response.json({ ok: true, active_skills: [], info: { extensions: { student_runtime } } });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const stateRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateRes.status).toBe(200);
    expect(stateRes.body).toMatchObject({
      configured: true,
      active_source_health: { info: { extensions: { student_runtime } } },
      recent_sessions: [{ source_id: "src-a", session_id: "sess-1" }],
      recent_sessions_error: null,
    });
    const health = await main.handle(req({ path: "/workbench/sources/src-a/health" }));
    expect(health.body).toMatchObject({ info: { extensions: { student_runtime } } });
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/console/v1/sessions"))).toBe(
      true,
    );
  });

  it("surfaces recent_sessions_error on non-2xx /sessions responses and tolerates malformed payloads", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    let mode: "forbidden" | "malformed" = "forbidden";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const target = String(url);
        if (target.endsWith("/console/v1/session")) {
          return Response.json({ project_id: "p1", scopes: ["experiment:read"] });
        }
        if (target.includes("/console/v1/sessions")) {
          if (mode === "forbidden") {
            return Response.json(
              { error: { code: "forbidden", message: "missing session:read scope" } },
              { status: 403 },
            );
          }
          return Response.json({ unexpected: "shape" });
        }
        if (target.endsWith("/console/v1/sources")) return Response.json({ sources: [] });
        if (target.endsWith("/console/v1/benchmarks")) return Response.json({ benchmarks: [] });
        if (target.endsWith("/console/v1/experiments")) return Response.json({ experiments: [] });
        return Response.json({});
      }),
    );

    const errRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(errRes.status).toBe(200);
    expect(errRes.body).toMatchObject({
      recent_sessions: [],
      recent_sessions_error: "missing session:read scope",
    });

    mode = "malformed";
    const fallbackRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body).toMatchObject({
      recent_sessions: [],
      recent_sessions_error: null,
    });
  });

  it("populates active_source_targets in GET /workbench/state and forwards /sources/:id/targets/{list,pull,rollback}", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/console/v1/session")) {
        return Response.json({ project_id: "p1", scopes: ["experiment:read"] });
      }
      if (target.endsWith("/console/v1/sources")) {
        return Response.json({
          sources: [
            { source_id: "src-targets", harness_type: "codex", connection_modes: ["push", "pull"] },
          ],
        });
      }
      if (target.endsWith("/console/v1/benchmarks")) return Response.json({ benchmarks: [] });
      if (target.endsWith("/console/v1/experiments")) return Response.json({ experiments: [] });
      if (target.endsWith("/console/v1/sessions/src-targets/sess-1/revisions")) {
        return Response.json({
          revisions: [{ revision: 1, content_sha256: "abc", pins: [] }],
        });
      }
      if (target.includes("/console/v1/sessions")) {
        return Response.json({ sessions: [], total: 0 });
      }
      if (target.endsWith("/console/v1/sources/src-targets/health")) {
        return Response.json({ ok: true, active_skills: [],
          info: { extensions: { targets: { version: "1", scopes: ["default", "global"] } } },
        });
      }
      if (target.endsWith("/console/v1/sources/src-targets/targets/list")) {
        if (JSON.parse(String(init?.body ?? "{}")).scope === "global") {
          return Response.json({ targets: [
            { scope: "global", target_id: "context_memory:AGENTS.md", kind: "context_memory" },
            { scope: "default", target_id: "skill:wrong" },
          ], has_more: false });
        }
        return Response.json({
          targets: [
            {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              current_version: { binding_id: "system", digest: "abc", generation: 1 },
            },
          ],
          has_more: false,
        });
      }
      if (target.endsWith("/console/v1/sources/src-targets/targets/pull")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { target_id?: string };
        return Response.json({
          target: { target_id: parsed.target_id, kind: "prompt" },
          target_value: "## Rules\nBe accurate.\n",
        });
      }
      if (target.endsWith("/console/v1/sources/src-targets/targets/rollback")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { restore_ref?: string };
        return Response.json({
          restore_ref: parsed.restore_ref,
          applied_version: { binding_id: "system", digest: "abc", generation: 2 },
        });
      }
      if (target.endsWith("/console/v1/sources/src-targets/targets")) {
        return Response.json({
          targets: [
            {
              target_id: "prompt:system#rules",
              baseline_version: "v0",
              live_version: "v0",
              latest_rsi_version: "v1",
              live_sync_state: "rsi_ahead",
            },
          ],
        });
      }
      if (
        target.includes("/console/v1/sources/src-targets/targets/prompt%3Asystem%23rules/versions/v1")
      ) {
        return Response.json({
          version: { version_tag: "v1", status: "verified", is_live: false, is_latest_rsi: true },
          comparison: { base_version_tag: "v0", target_version_tag: "v1", changed: true },
        });
      }
      if (
        target.includes("/console/v1/sources/src-targets/targets/prompt%3Asystem%23rules/versions") ||
        target.includes("/console/v1/sources/src-targets/target-versions")
      ) {
        return Response.json({
          target: {
            target_id: "prompt:system#rules",
            baseline_version: "v0",
            live_version: "v0",
            latest_rsi_version: "v1",
            live_sync_state: "rsi_ahead",
          },
          versions: [
            { version_tag: "v0", status: "deployed", is_live: true },
            { version_tag: "v1", status: "verified", is_live: false },
          ],
        });
      }
      if (target.endsWith("/console/v1/sessions/src-targets/sess-1/revisions")) {
        return Response.json({
          revisions: [{ revision: 1, content_sha256: "abc", pins: [] }],
        });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const stateRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateRes.status).toBe(200);
    expect(stateRes.body).toMatchObject({
      configured: true,
      active_source_targets: [
        { target_id: "prompt:system#rules", kind: "prompt" },
        { scope: "global", target_id: "context_memory:AGENTS.md", kind: "context_memory" },
      ],
    });

    const pullRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sources/src-targets/targets/pull",
        body: { target_id: "prompt:system#rules" },
      }),
    );
    expect(pullRes.status).toBe(200);
    expect(pullRes.body).toMatchObject({
      target: { target_id: "prompt:system#rules", kind: "prompt" },
      target_value: "## Rules\nBe accurate.\n",
    });

    const rbkRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sources/src-targets/targets/rollback",
        body: {
          binding_id: "system",
          restore_ref: "trst_0123456789abcdef01234567",
          expected_current: { binding_id: "system", digest: "def", generation: 1 },
          reason: "workbench_rollback",
        },
      }),
    );
    expect(rbkRes.status).toBe(200);
    expect(rbkRes.body).toMatchObject({
      restore_ref: "trst_0123456789abcdef01234567",
    });

    const storedTargetsRes = await main.handle(
      req({
        method: "GET",
        path: "/workbench/sources/src-targets/targets",
      }),
    );
    expect(storedTargetsRes.status).toBe(200);
    expect(storedTargetsRes.body).toMatchObject({
      targets: [
        {
          target_id: "prompt:system#rules",
          baseline_version: "v0",
          live_version: "v0",
          latest_rsi_version: "v1",
          live_sync_state: "rsi_ahead",
        },
      ],
    });

    const versRes = await main.handle(
      req({
        method: "GET",
        path: `/workbench/sources/src-targets/targets/${encodeURIComponent("prompt:system#rules")}/versions`,
      }),
    );
    expect(versRes.status).toBe(200);
    expect(versRes.body).toMatchObject({
      target: { baseline_version: "v0", live_version: "v0", latest_rsi_version: "v1" },
      versions: [
        { version_tag: "v0", is_live: true },
        { version_tag: "v1", is_live: false },
      ],
    });

    const v1DiffRes = await main.handle(
      req({
        method: "GET",
        path: `/workbench/sources/src-targets/targets/${encodeURIComponent("prompt:system#rules")}/versions/v1`,
        query: { compare_to: "v0" },
      }),
    );
    expect(v1DiffRes.status).toBe(200);
    expect(v1DiffRes.body).toMatchObject({
      version: { version_tag: "v1", status: "verified" },
      comparison: { base_version_tag: "v0", target_version_tag: "v1", changed: true },
    });

    const revRes = await main.handle(
      req({
        method: "GET",
        path: "/workbench/sessions/src-targets/sess-1/revisions",
      }),
    );
    expect(revRes.status).toBe(200);
    expect(revRes.body).toMatchObject({
      revisions: [{ revision: 1, content_sha256: "abc" }],
    });
  });

  it("ingests external agent conversation and active_skills via POST /workbench/sessions/ingest", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");
    vi.stubEnv("RSI_ADMIN_TOKEN", "rsi_admin_env_tok");

    let pushedPayload: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/console/v1/sources")) {
        return Response.json({ sources: [] });
      }
      if (target.includes("/console/v1/sources/") && init?.method === "PUT") {
        return Response.json({ source: { source_id: "claude-code-local" } }, { status: 201 });
      }
      if (target.includes("/admin/v1/sources/") && target.endsWith("/tokens")) {
        return Response.json({ secret: "rsi_ing_minted_123" }, { status: 201 });
      }
      if (target.includes("/console/v1/sessions/")) {
        return Response.json({ error: { code: "session_not_found" } }, { status: 404 });
      }
      if (target.endsWith("/v1/traces/push")) {
        pushedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({ status: "accepted", stored_revision: 1 });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const ingestRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sessions/ingest",
        body: {
          source_id: "claude-code-local",
          harness_type: "claude_code",
          session_id: "sess-demo-1",
          workspace: "/repo/demo",
          active_skills: ["code-review", "tdd"],
          messages: [
            { role: "user", text: "Help me review this module" },
            { role: "assistant", text: "Found 2 issues and fixed them." },
          ],
        },
      }),
    );
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.body).toMatchObject({
      ok: true,
      source_id: "claude-code-local",
      session_id: "sess-demo-1",
      active_skills: ["code-review", "tdd"],
    });
    expect(pushedPayload).not.toBeNull();
    const snapshot = ((pushedPayload as unknown) as { snapshot: Record<string, unknown> }).snapshot;
    expect(snapshot.active_skills).toEqual(["code-review", "tdd"]);
    expect(snapshot.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.metadata_sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("Penguin text assistant", () => {
  function chatHost() {
    const createSession = vi.fn(async () => ({ sessionId: "host-only" }));
    const run = vi.fn(async () => ({ sessionId: "host-only", queued: false }));
    const sessionStatus = vi.fn(() => "idle");
    const sessionResult = vi.fn(async () => ({
      status: "completed", text: "Final answer", error: null as string | null,
    }));
    const host = { dataPaths: () => ({ stateDir: "/unused" }), createSession, run, sessionStatus, sessionResult };
    const main = plugin.modules.Workbench.create({ use: { host } }).api.main;
    const post = (route: string, body: unknown) =>
      main.handle(req({ method: "POST", path: "/workbench/assistant/" + route, body }));
    return { post, ...host };
  }

  it("uses a tool-denied host conversation without L3 and reuses it for follow-ups", async () => {
    const { post, createSession, run, sessionStatus, sessionResult } = chatHost();
    const res = await post("send", { text: "How do I start?", sessionId: "another-session" });
    expect(res.status).toBe(202);
    const { thread } = res.body as { thread: string };
    expect(thread).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain("host-only");
    expect(createSession).toHaveBeenCalledWith({ approvalMode: "deny-all" });
    expect(run).toHaveBeenCalledWith("host-only", [{ text: expect.stringContaining("How do I start?") }]);
    sessionStatus.mockReturnValueOnce("running");
    expect((await post("send", { thread, text: "too soon" })).status).toBe(409);
    sessionResult.mockResolvedValueOnce({ status: "running", text: "partial", error: null });
    expect((await post("result", { thread })).body).toEqual({ status: "running", text: "" });
    expect((await post("result", { thread })).body).toEqual({ status: "completed", text: "Final answer" });
    await post("send", { thread, text: "Next?" });
    expect(run).toHaveBeenLastCalledWith("host-only", [{ text: "Next?" }]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("passes only a complete Penguin model reference and keeps general tools denied in agent mode", async () => {
    const { post, createSession, run } = chatHost();
    for (const model of [{ provider: "p" }, { provider: " ", modelId: "m" }, "m", null]) {
      expect((await post("send", { text: "ready?", agent: true, model })).status).toBe(400);
    }
    expect(createSession).not.toHaveBeenCalled();
    const model = { provider: "project", modelId: "model-a" };
    const res = await post("send", {
      text: "创建实验", agent: true, model: { ...model, label: "ui only" }, approvalMode: "allow-all",
    });
    expect(res.status).toBe(202);
    expect(createSession).toHaveBeenCalledWith({ approvalMode: "deny-all", model });
    expect(run).toHaveBeenCalledWith("host-only", [{ text: expect.stringContaining('"workbench":"create"') }]);
    await post("send", { ...res.body as object, text: "继续", agent: true });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenLastCalledWith("host-only", [{ text: "继续" }]);
  });

  it("rejects invalid prompts and arbitrary session IDs before contacting the model", async () => {
    const { post, createSession, run, sessionResult } = chatHost();
    for (const text of [" ", null, "x".repeat(8001)]) {
      expect((await post("send", { text })).status).toBe(400);
    }
    expect((await post("send", { thread: "host-only", text: "Hello" })).status).toBe(404);
    expect((await post("result", { thread: "host-only" })).status).toBe(404);
    expect((await post("result", {})).status).toBe(404);
    expect(run).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(sessionResult).not.toHaveBeenCalled();
  });

  it("isolates threads between workbenches and keeps provider errors out of the browser", async () => {
    const { post, sessionResult } = chatHost();
    const res = await post("send", { text: "question" });
    expect((await chatHost().post("result", res.body)).status).toBe(404);
    sessionResult.mockResolvedValueOnce({ status: "failed", text: "internal", error: "private" });
    expect((await post("result", res.body)).body).toEqual({ status: "failed", text: "" });
    sessionResult.mockRejectedValueOnce(new Error("private"));
    const error = await post("result", res.body);
    expect(error.status).toBe(502);
    expect(JSON.stringify(error.body)).not.toContain("private");
  });
});

describe("L3 bridge resilience and null-safety", () => {
  it("handles undefined request.query and request.headers across routes without throwing", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    const encoder = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const target = String(url);
        if (target.endsWith("/console/v1/session")) {
          return Response.json({ project_id: "p1", scopes: ["experiment:read"] });
        }
        if (target.endsWith("/console/v1/sources")) return Response.json({ sources: [] });
        if (target.endsWith("/console/v1/benchmarks")) return Response.json({ benchmarks: [] });
        if (target.endsWith("/console/v1/experiments")) return Response.json({ experiments: [] });
        if (target.includes("/console/v1/sessions")) {
          return Response.json({ sessions: [], total: 0 });
        }
        if (target.endsWith("/console/v1/runs/run_1/events")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("event: ping\ndata: {}\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({ ok: true, url: target });
      }),
    );

    const bare = (method: "GET" | "POST", routePath: string): WorkbenchRequest =>
      ({ method, path: routePath, body: null }) as unknown as WorkbenchRequest;

    expect((await main.handle(bare("GET", "/workbench/state"))).status).toBe(200);
    expect((await main.handle(bare("GET", "/workbench/sources/src-1/targets"))).status).toBe(200);
    expect(
      (await main.handle(bare("GET", "/workbench/sources/src-1/target-versions"))).status,
    ).toBe(200);
    expect(
      (
        await main.handle(
          bare("GET", `/workbench/sources/src-1/targets/${encodeURIComponent("prompt:system#rules")}/versions`),
        )
      ).status,
    ).toBe(200);
    expect((await main.handle(bare("GET", "/workbench/sessions"))).status).toBe(200);
    expect(
      (await main.handle(bare("GET", "/workbench/benchmarks/bench-1/cases/case-1"))).status,
    ).toBe(200);
    const sse = await main.handle(bare("GET", "/workbench/runs/run_1/events"));
    expect(sse.status).toBe(200);
    const chunks: string[] = [];
    for await (const c of sse.stream!) {
      chunks.push(typeof c === "string" ? c : new TextDecoder().decode(c));
    }
    expect(chunks.join("")).toContain("event: ping");
  });

  it("paginates default and advertised scopes independently with bounded, cycle-safe reads", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "read_only");
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const skill = (scope: string, name = "same") => ({ target_id: "skill:" + name, scope, kind: "skill" });
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith("/session")) return Response.json({ scopes: ["experiment:read"] });
      if (url.pathname.endsWith("/health")) return Response.json({
        info: { extensions: { targets: { version: "1",
          scopes: ["default", "repo:a", "repo:a", "repo:b", "repo:c", "repo:d", "../bad", "", 2],
        } } },
      });
      if (url.pathname.endsWith("/targets")) return Response.json({
        targets: [skill("repo:b", "stored"), skill("repo:a", "stale"), skill("repo:c", "removed"), skill("repo:unlisted")],
      });
      if (!url.pathname.endsWith("/targets/list")) return Response.json({});
      const { scope = "default", cursor = "" } = JSON.parse(String(init.body));
      calls.push(scope + "/" + cursor);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (scope === "repo:b") return Response.json({}, { status: 502 });
      if (scope === "repo:c") return Response.json({ targets: [], has_more: false });
      if (scope === "default" || scope === "repo:a") {
        const next = cursor === "" ? "z" : cursor === "z" ? "a" : scope === "default" ? "z" : "";
        return Response.json({
          targets: [skill(scope, cursor || "same"), skill(scope), skill("repo:wrong")],
          has_more: Boolean(next), next_cursor: next,
        });
      }
      return Response.json({ targets: [skill(scope)] });
    });
    const res = await main.handle(req({ query: { source_id: "src-1" } }));
    expect(res.status).toBe(200);
    expect(calls.sort()).toEqual([
      "default/", "default/a", "default/z", "repo:a/", "repo:a/a", "repo:a/z",
      "repo:b/", "repo:c/", "repo:d/",
    ]);
    expect(peak).toBeLessThanOrEqual(3);
    expect((res.body as { active_source_targets: unknown[] }).active_source_targets).toEqual([
      skill("default"), skill("default", "z"), skill("default", "a"),
      skill("repo:a"), skill("repo:a", "z"), skill("repo:a", "a"),
      { ...skill("repo:b", "stored"), from_replica: true,
        capabilities: { observe: true, experiment: false, publish: false, rollback: false } },
      skill("repo:d"),
    ]);
  });

  it("rejects malformed scopes and does not substitute a different scope during pull or recovery", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "read_only");
    const pull = (scope: string) => main.handle(req({
      method: "POST", path: "/sources/src-1/targets/pull",
      body: { target_id: "context_memory:AGENTS.md", scope },
    }));
    let online = true;
    let storedScope = "global";
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const target = { target_id: "context_memory:AGENTS.md", kind: "context_memory", scope: storedScope };
      if (url.pathname.endsWith("/pull")) {
        seen.push(JSON.parse(String(init.body)).scope);
        return online ? Response.json({ target }) : Response.json({}, { status: 502 });
      }
      seen.push(String(url.searchParams.get("scope")));
      return Response.json({ target, versions: [{ is_live: true, target_value: "stored" }] });
    });
    expect((await pull("../bad")).status).toBe(400);
    expect(seen).toEqual([]);
    expect((await pull("repo:a")).status).toBe(409);
    online = false;
    expect((await pull("repo:a")).status).toBe(502);
    storedScope = "repo:a";
    expect((await pull("repo:a")).body).toMatchObject({
      target: { scope: "repo:a" }, from_replica: true, target_value: "stored",
    });
    expect(seen).toEqual(Array(5).fill("repo:a"));
  });

  it("falls back to stored target replica when POST /sources/:id/targets/pull fails with 502 or 409", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    let pullStatus = 502;
    let pullCode = "source_unavailable";
    let versionsAvailable = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const target = String(url);
        if (target.endsWith("/console/v1/sources/pi-isolated-local/targets/pull")) {
          return Response.json(
            { error: { code: pullCode, message: "Adapter offline" } },
            { status: pullStatus },
          );
        }
        if (
          target.includes("/console/v1/sources/pi-isolated-local/targets/prompt%3Asystem%23rules/versions/v1")
        ) {
          return Response.json({
            target: {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              locator: "prompts/system.md",
              operations: [{ type: "replace_section" }],
              current_version: { binding_id: "system", digest: "sha_v1", generation: 2 },
            },
            version: {
              version_tag: "v1",
              binding_id: "system",
              status: "deployed",
              is_live: true,
              asset_digest: "sha_v1",
              harness_generation: 2,
              asset: { format: "prompt-template/1", content: "# Live Prompt" },
              target_value: "# Live Prompt",
            },
          });
        }
        if (
          target.includes("/console/v1/sources/pi-isolated-local/targets/prompt%3Asystem%23rules/versions/live")
        ) {
          return Response.json({
            target: {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              current_version: { binding_id: "system", digest: "sha_live", generation: 3 },
            },
            version: {
              version_tag: "v2",
              binding_id: "system",
              status: "deployed",
              is_live: true,
              asset_digest: "sha_live",
              harness_generation: 3,
              asset: { format: "prompt-template/1", content: "# Live via /live" },
              target_value: "# Live via /live",
            },
          });
        }
        if (
          target.includes("/console/v1/sources/pi-isolated-local/targets/prompt%3Asystem%23rules/versions")
        ) {
          if (!versionsAvailable) {
            return Response.json({ error: { code: "not_found" } }, { status: 404 });
          }
          return Response.json({
            target: {
              target_id: "prompt:system#rules",
              kind: "prompt",
              binding_id: "system",
              current_version: { binding_id: "system", digest: "sha_v1", generation: 2 },
            },
            versions: [
              {
                version_tag: "v0",
                status: "baseline",
                is_baseline: true,
                is_live: false,
                target_value: "# Baseline",
              },
              {
                version_tag: "v1",
                status: "deployed",
                is_baseline: false,
                is_live: true,
                target_value: "# Live Prompt",
              },
            ],
          });
        }
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }),
    );

    const res502 = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sources/pi-isolated-local/targets/pull",
        body: { target_id: "prompt:system#rules" },
      }),
    );
    expect(res502.status).toBe(200);
    expect(res502.body).toMatchObject({
      target: { target_id: "prompt:system#rules", kind: "prompt" },
      binding_version: { binding_id: "system", digest: "sha_v1", generation: 2 },
      asset: { format: "prompt-template/1" },
      target_value: "# Live Prompt",
      from_replica: true,
    });

    pullStatus = 409;
    pullCode = "push_only_source";
    versionsAvailable = false;
    const res409 = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sources/pi-isolated-local/targets/pull",
        body: { target_id: "prompt:system#rules" },
      }),
    );
    expect(res409.status).toBe(200);
    expect(res409.body).toMatchObject({
      binding_version: { binding_id: "system", digest: "sha_live", generation: 3 },
      target_value: "# Live via /live",
      from_replica: true,
    });

    pullStatus = 403;
    pullCode = "permission_denied";
    const res403 = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sources/pi-isolated-local/targets/pull",
        body: { target_id: "prompt:system#rules" },
      }),
    );
    expect(res403.status).toBe(403);
  });

  it("returns structured 200 results from POST /workbench/sync when selected source is push-only or L2 is offline", async () => {
    vi.stubEnv("RSI_WORKBENCH_BATCH_SYNC", "1");
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_console_env_tok");

    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "rsi-sync-home-"));
    tempDirs.push(fakeHome);
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    const credDir = path.join(fakeHome, ".penguin", "rsi-adapter", "offline-local");
    mkdtempSync(path.join(fakeHome, ".penguin"));
    // Create adapter local credentials for offline-local source.
    await import("node:fs/promises").then(async ({ mkdir, writeFile }) => {
      await mkdir(credDir, { recursive: true });
      await writeFile(
        path.join(credDir, "local-credentials.json"),
        JSON.stringify({ control_token: "ctrl_tok", ingest_token: "ing_tok" }),
      );
    });

    let fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const target = String(url);
        fetchCalls.push(target);
        if (target.endsWith("/console/v1/sources")) {
          return Response.json({
            sources: [
              {
                source_id: "pi-push-only",
                harness_type: "custom",
                connection_modes: ["push"],
              },
              {
                source_id: "offline-local",
                harness_type: "codex",
                connection_modes: ["push", "pull"],
                endpoint_url: "http://127.0.0.1:7399",
              },
            ],
          });
        }
        if (target.startsWith("http://127.0.0.1:7399/")) {
          throw new Error("connect ECONNREFUSED 127.0.0.1:7399");
        }
        return Response.json({});
      }),
    );

    const pushOnlyRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sync",
        body: { source_id: "pi-push-only" },
      }),
    );
    expect(pushOnlyRes.status).toBe(200);
    expect(pushOnlyRes.body).toMatchObject({
      ok: true,
      skipped: true,
      reason: "push_only_source",
      source_id: "pi-push-only",
      synced_sessions: 0,
      session_ids: [],
    });
    expect(fetchCalls.some((u) => u.includes("/v1/traces?"))).toBe(false);

    fetchCalls = [];
    const offlineRes = await main.handle(
      req({
        method: "POST",
        path: "/workbench/sync",
        body: { source_id: "offline-local" },
      }),
    );
    expect(offlineRes.status).toBe(200);
    expect(fetchCalls).toContain("http://127.0.0.1:7399/v1/traces?page=1&page_size=20");
    expect(offlineRes.body).toMatchObject({
      ok: false,
      unreachable: true,
      reason: "l2_unreachable",
      source_id: "offline-local",
      synced_sessions: 0,
      session_ids: [],
    });

    // Once L2 recovers, the bridge reads with control credentials and pushes with ingest only.
    const snapshot = { session_id: "a/b#c" };
    const requests: Array<[string, string | undefined, string | null, unknown]> = [];
    vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
      if (url.pathname === "/console/v1/sources") {
        return Response.json({ sources: [{
          source_id: "offline-local", harness_type: "codex", connection_modes: ["push", "pull"],
          endpoint_url: "http://127.0.0.1:7399",
        }] });
      }
      requests.push([String(url), init?.method, new Headers(init?.headers).get("authorization"),
        init?.body ? JSON.parse(String(init.body)) : null]);
      if (url.pathname === "/v1/traces") return Response.json({ sessions: [snapshot] });
      return Response.json({ snapshot });
    });
    const recovered = await main.handle(req({
      method: "POST", path: "/workbench/sync", body: { source_id: "offline-local" },
    }));
    expect(recovered.body).toMatchObject({ ok: true, synced_sessions: 1, session_ids: ["a/b#c"] });
    expect(requests).toEqual([
      ["http://127.0.0.1:7399/v1/traces?page=1&page_size=20", "GET", "Bearer ctrl_tok", null],
      ["http://127.0.0.1:7399/v1/traces/a%2Fb%23c", "GET", "Bearer ctrl_tok", null],
      ["http://127.0.0.1:7373/v1/traces/push", "POST", "Bearer ing_tok",
        { mode: "snapshot", source_id: "offline-local", snapshot }],
    ]);
  });
});

describe("RsiStackService stale lock and orphan L2 recovery", () => {
  function makeInMemoryFx(opts: {
    home: string;
    initialFiles?: Record<string, string>;
    alivePids?: Set<number>;
    l2HealthBody?: Record<string, unknown> | null;
    l3Alive?: boolean;
  }) {
    const files = new Map<string, string>(Object.entries(opts.initialFiles ?? {}));
    const alivePids = opts.alivePids ?? new Set<number>();
    const killedPids: number[] = [];
    let l2Health = opts.l2HealthBody ?? null;
    let l3Alive = opts.l3Alive ?? false;
    let spawnedServer = false;
    let spawnedAdapter = false;
    let nowMs = 1_700_000_000_000;

    const fx: Partial<RsiStackEffects> = {
      homedir: () => opts.home,
      platform: "linux",
      env: { RSI_ADMIN_TOKEN: "adm_tok", RSI_EXPERIMENT_MODEL: "gpt-5" },
      isCodexAvailable: () => true,
      now: () => new Date(nowMs),
      sleep: async (ms: number) => {
        nowMs += ms;
      },
      isPidAlive: (pid) => alivePids.has(pid),
      killPid: (pid) => {
        const target = Math.abs(pid);
        killedPids.push(target);
        alivePids.delete(target);
        l2Health = null;
      },
      readTextFile: async (filePath) => files.get(path.normalize(filePath)) ?? null,
      writeFileAtomic: async (filePath, content) => {
        files.set(path.normalize(filePath), content);
      },
      mkdir: async dir => { mkdirSync(dir, { recursive: true }); },
      spawnDetached: async ({ args }) => {
        if (args.some((a) => a.includes("rsi-server") || a === "--data-dir")) {
          spawnedServer = true;
          l3Alive = true;
          alivePids.add(42222);
          files.set(path.join(opts.home, ".penguin", "rsi-server", "server.lock"), JSON.stringify({
            pid: 42222, port: 7373, host: "127.0.0.1", startedAt: new Date(nowMs).toISOString(),
          }));
        }
        if (args.some((a) => a.includes("rsi-adapter") || a === "--driver")) {
          spawnedAdapter = true;
          l2Health = {
            ok: true,
            service: "rsi-adapter",
            protocol_version: "v1",
            harness_type: "codex",
          };
        }
        return { ok: true };
      },
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target === "http://127.0.0.1:7373/healthz") {
          if (!l3Alive) throw new Error("ECONNREFUSED");
          return Response.json({
            ok: true,
            service: "rsi-server",
            protocol_version: "v1",
            codex_model: "gpt-5",
            diagnostic_policy: "auto",
            workbench_instance: projectServiceProof("adm_tok", "rsi-server", new Headers(init?.headers).get("x-uep-nonce") ?? undefined),
          });
        }
        if (target === "http://127.0.0.1:7374/healthz") {
          if (!l2Health) throw new Error("ECONNREFUSED");
          return Response.json(l2Health);
        }
        if (target.endsWith("/v1/info")) {
          if (!spawnedAdapter) return Response.json({}, { status: 401 });
          return Response.json({
            protocol_version: "v1",
            source_id: "codex-local",
            harness_type: "codex",
            extensions: { binding: { project_id: "default_project", agent_id: "default_agent" } },
          });
        }
        if (target.endsWith("/admin/v1/console-tokens")) {
          return Response.json({ secret: "con_tok_1" });
        }
        if (target.endsWith("/admin/v1/sources/codex-local/tokens") && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body ?? "{}")) as { role?: string };
          return Response.json({ secret: parsed.role === "ingest" ? "ing_tok_1" : "ctrl_tok_1" });
        }
        if (target.endsWith("/admin/v1/sources/codex-local/tokens")) {
          return Response.json({ tokens: [] }, { status: 404 });
        }
        if (target.endsWith("/admin/v1/sources")) {
          return Response.json({ ok: true });
        }
        if (target.endsWith("/console/v1/session")) {
          return Response.json({
            project_id: "default_project",
            agent_id: null,
            scopes: ["experiment:read"],
          });
        }
        if (target.includes("/console/v1/sources/codex-local/health")) {
          return Response.json({ ok: true, active_skills: [] });
        }
        return Response.json({});
      }) as typeof fetch,
    };

    const config: RsiWorkbenchConfigReader = {
      get: () => ({}),
      watch: () => () => {},
    };

    return {
      fx,
      files,
      killedPids,
      wasSpawned: () => ({ spawnedServer, spawnedAdapter }),
      service: new RsiStackService(config, fx),
    };
  }

  it("clears stale adapter.lock when L2 port is down and retries rsiUp without killing unrelated PIDs", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "rsi-fake-home-stale-"));
    tempDirs.push(home);
    const adapterDir = path.join(home, ".penguin", "rsi-adapter", "codex-local");
    const lockPath = path.normalize(path.join(adapterDir, "adapter.lock"));
    const credsPath = path.normalize(path.join(adapterDir, "local-credentials.json"));

    const harness = makeInMemoryFx({
      home,
      alivePids: new Set([44444]), // Recycled PID on OS, not listening on 7374
      initialFiles: {
        [lockPath]: "44444\n",
        [credsPath]: JSON.stringify({
          version: 1,
          source_id: "codex-local",
          l2_url: "http://127.0.0.1:7374",
          l3_url: "http://127.0.0.1:7373",
          project_id: "other_project",
          driver: "codex",
          ingest_token: "old_ing",
          control_token: "old_ctrl",
        }),
      },
    });

    const result = await harness.service.up();
    expect(result.ok).toBe(true);
    expect(harness.killedPids).toEqual([]);
    expect(harness.files.get(lockPath)).toBe("");
    expect(harness.wasSpawned()).toEqual({ spawnedServer: true, spawnedAdapter: true });
  });

  it("stops an orphaned rsi-adapter holding port 7374 from another config when L3 is down", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "rsi-fake-home-orphan-"));
    tempDirs.push(home);
    const penguinDir = path.join(home, ".penguin", "rsi-adapter", "penguin-local");
    const lockPath = path.normalize(path.join(penguinDir, "adapter.lock"));
    const credsPath = path.normalize(path.join(penguinDir, "local-credentials.json"));

    const harness = makeInMemoryFx({
      home,
      alivePids: new Set([55555]), // Orphaned penguin-local adapter, parent dead
      l2HealthBody: {
        ok: true,
        service: "rsi-adapter",
        protocol_version: "v1",
        harness_type: "penguin",
      },
      initialFiles: {
        [lockPath]: "55555\n99999\n",
        [credsPath]: JSON.stringify({
          version: 1,
          source_id: "penguin-local",
          l2_url: "http://127.0.0.1:7374",
          l3_url: "http://127.0.0.1:7373",
          project_id: "default_project",
          driver: "penguin",
          ingest_token: "old_ing",
          control_token: "old_ctrl",
        }),
      },
    });

    const result = await harness.service.up();
    expect(result.ok).toBe(true);
    expect(harness.killedPids).toEqual([55555]);
    expect(harness.files.get(lockPath)).toBe("");
    expect(harness.wasSpawned()).toEqual({ spawnedServer: true, spawnedAdapter: true });
  });

  it("does not kill anything when port 7374 is occupied by a non-rsi-adapter service", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "rsi-fake-home-foreign-"));
    tempDirs.push(home);
    const adapterDir = path.join(home, ".penguin", "rsi-adapter", "codex-local");
    const lockPath = path.normalize(path.join(adapterDir, "adapter.lock"));

    const harness = makeInMemoryFx({
      home,
      alivePids: new Set([66666]),
      l2HealthBody: { ok: true, service: "other-http-server" },
      initialFiles: {
        [lockPath]: "66666\n",
      },
    });

    const result = await harness.service.up();
    expect(result.ok).toBe(false);
    expect(harness.killedPids).toEqual([]);
    expect(harness.files.get(lockPath)).toBe("66666\n");
  });
});

it('round trips explicit source selection and null experiment in disconnected state', async () => {
  const { dir, main } = makeHandler();
  vi.stubEnv('PENGUIN_RSI_HANDOFF_FILE', path.join(dir, 'absent'));
  vi.stubEnv('PENGUIN_RSI_CONSOLE_TOKEN', '');
  vi.stubEnv('PENGUIN_RSI_L3_URL', '');
  const selection = { selected_source_id: 'codex:report:abc', selected_exp_id: null };
  const saved = await main.handle(req({ method: 'POST', path: '/workbench/selection', body: selection }));
  expect(saved.body).toEqual({ ok: true, selection });
  const samples: number[] = [];
  for (let n = 0; n < 20; n++) {
    const start = performance.now();
    const state = await main.handle(req({}));
    samples.push(performance.now() - start);
    expect(state.body).toMatchObject({ configured: false, selection, session: null, sources: [], benchmarks: [],
      experiments: [], active_experiment: null, active_source_targets: [], recent_sessions: [] });
  }
  console.info('Disconnected state handler P95 (ms)', samples.sort((a,b) => a-b)[18]);
});

it('keeps local concurrency separate from repeats and attaches only the reviewed page’s preview', async () => {
  const {dir, main} = makeHandler();
  const handoff = path.join(dir, 'workbench-handoff.json');
  writeFileSync(handoff, JSON.stringify({l3_url:'http://127.0.0.1:7373',console_token:'private'}), {mode:0o600});
  vi.stubEnv('PENGUIN_RSI_HANDOFF_FILE', handoff);
  vi.stubEnv('PENGUIN_RSI_L3_URL','');
  vi.stubEnv('PENGUIN_RSI_CONSOLE_TOKEN','');
  vi.stubEnv('RSI_WORKBENCH_BATCH_SYNC','');
  vi.stubGlobal('__PENGUIN_RSI_WORKBENCH_STACK__', {settings:()=>({concurrency:4})});
  const calls: unknown[]=[];
  const digest = 'a'.repeat(64) + ':' + 'b'.repeat(64);
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/sessions/source/stored')) {
      return Response.json({session:{ source_id:'source', session_id:'stored', stored_revision:3,
        content_sha256:'a'.repeat(64), metadata_sha256:'b'.repeat(64) }, records:['private']});
    }
    if (url.pathname.endsWith('/sessions/source/one')) {
      return Response.json({session:{ source_id:'source', session_id:'one', preview_digest:digest }, records:['private']});
    }
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true});
  }));
  const request = (page:string, route:string, body?:unknown) => main.handle(req({path:'/workbench/'+route,
    headers:{'x-uep-client':page}, method:body?'POST':'GET',body}));
  expect((await request('client-A','sync',{})).body).toMatchObject({synced_sessions:0});
  expect(calls).toHaveLength(0);
  await request('client-A','sessions/source/one');
  const input = {source_id:'source',seed_session_ids:['one'],runs_per_case:3};
  await request('client-A','verifications',input);
  const pinned = { ...input, seed_previews: [{ session_id:'one', digest }] };
  const changed = { ...input, seed_previews: [{ session_id:'one', digest: 'c'.repeat(64) + ':' + 'b'.repeat(64) }] };
  expect((await request('client-A','verifications',changed)).status).toBe(409);
  expect((await request('client-B','verifications',pinned)).status).toBe(409);
  await request('client-B','verifications',{...input,concurrency:1});
  expect(calls).toEqual([{...input,concurrency:4,seed_previews:[{session_id:'one',digest}]},{...input,concurrency:1}]);
  const stored = { ...input, seed_session_ids: ['stored'],
    seed_previews:[{ session_id:'stored', digest, stored_revision:3 }] };
  await request('client-A','sessions/source/stored');
  expect((await request('client-A','verifications',stored)).status).toBe(200);
  expect(calls.at(-1)).toEqual({ ...stored, concurrency:4 });
  expect((await request('client-B','verifications',stored)).status).toBe(409);
  expect((await request('client-A','verifications',{...stored,
    seed_previews:[{session_id:'stored',digest,stored_revision:4}]})).status).toBe(409);
  expect((await request('client-A','verifications',{...pinned,
    seed_previews:[{session_id:'one',digest,stored_revision:1}]})).status).toBe(409);
});

describe("本机项目目录选择器", () => {
  it("页面在目录登记期间关闭时，完成登记不会重新申请租约", async () => {
    const { main, dir } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", path.join(dir, "handoff.json"));
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    const clientId = "picker-page";
    const post = (route: string, body: unknown) => main.handle(req({
      path: "/workbench/" + route, method: "POST", headers: { "x-uep-client": clientId }, body,
    }));
    const acquireLease = vi.fn();
    const releaseLease = vi.fn();
    vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", {
      up: vi.fn(), openLocalBrowser: vi.fn(), acquireLease, releaseLease,
      chooseProject: async () => {
        await post("stack/release", { clientId });
        return ["codex:demo:1"];
      },
    });
    await post("stack/heartbeat", { clientId });
    expect((await post("workspaces/choose", {})).body).toEqual({ cancelled: false, sources: ["codex:demo:1"] });
    expect(releaseLease).toHaveBeenCalledWith(clientId);
    expect(acquireLease).toHaveBeenCalledExactlyOnceWith(clientId);
  });

  it("只允许宿主选择目录，取消时不登记，不接受网页传入的路径", async () => {
    const { main, dir } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", path.join(dir, "handoff.json"));
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    const chooseProject = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(["codex:demo:1"]);
    vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", { up: vi.fn(), chooseProject, openLocalBrowser: vi.fn() });
    const choose = (body: unknown) => main.handle(req({ path: "/workbench/workspaces/choose", method: "POST", body }));
    expect((await choose({ cwd: "/" })).status).toBe(403);
    expect(chooseProject).not.toHaveBeenCalled();
    expect((await choose({})).body).toEqual({ cancelled: true, sources: [] });
    expect((await choose({})).body).toEqual({ cancelled: false, sources: ["codex:demo:1"] });
    writeFileSync(path.join(dir,"l3-config.json"), JSON.stringify({ l3_url:"https://example.org", console_token:"fixture" }));
    expect((await choose({})).status).toBe(409);
    expect(chooseProject).toHaveBeenCalledTimes(2);
  });

  it("只展示本机登记且当前 Console 有权限的来源，不返回凭据和目录路径", async () => {
    const { main, dir } = makeHandler();
    vi.stubEnv("RSI_SERVER_HOME", dir);
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    const handoff = path.join(dir, "handoff.json");
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoff);
    writeFileSync(handoff,JSON.stringify({l3_url:"http://127.0.0.1:7373",console_token:"fixture"}));
    const bindings = ["one","two"].map(source_id => ({source_id,driver:"codex",project_root:"/private/示例",worktree_id:"tree_1",control_token:"secret"}));
    writeFileSync(path.join(dir,"adapter-bindings.json"),JSON.stringify({bindings}),{mode:0o600});
    vi.stubGlobal("fetch",vi.fn(async () => Response.json({sources:[{source_id:"one"},{source_id:"unregistered"}]})));
    const response = await main.handle(req({path:"/workbench/workspaces"}));
    expect(response.body).toEqual({local:true,picker:true,workspaces:[{id:"one",name:"示例",driver:"codex",tree:"tree_1"}]});
  });
});

it("切换本机插件链接后复用原配置，启动新目录的服务", async () => {
  const { main, dir } = makeHandler();
  vi.stubEnv("PENGUIN_HOME", dir);
  const dist = path.join(dir, "plugins/node_modules/@penguinharness/rsi-experiment-workbench/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(path.join(dist, "index.js"), `
    import { fileURLToPath } from 'node:url';
    export function stackServiceFor(cfg) {
      let starts = 0;
      return {
        defaultUpOptions: () => ({serverBin: fileURLToPath(new URL('./rsi-server-bin.js', import.meta.url))}),
        up: async () => ({ok: true, starts: ++starts, concurrency: cfg.get().concurrency}),
        openLocalBrowser: async () => {},
      };
    }
  `);
  const old = {
    up: vi.fn(async () => ({ ok: true, starts: 0 })), openLocalBrowser: vi.fn(),
    defaultUpOptions: () => ({ serverBin: path.join(dir, "old/dist/rsi-server-bin.js") }),
    settings: () => ({ concurrency: 5 }),
  };
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", old);
  const start = () => main.handle(req({ method: "POST", path: "/workbench/stack/up", body: {} }));
  expect(await start()).toMatchObject({ status: 200, body: { ok: true, starts: 1, concurrency: 5 } });
  expect(await start()).toMatchObject({ status: 200, body: { ok: true, starts: 2, concurrency: 5 } });
  const broken = path.join(dir, "broken");
  vi.stubEnv("PENGUIN_HOME", broken);
  const badDist = path.join(broken, path.relative(dir, dist));
  mkdirSync(badDist, { recursive: true });
  writeFileSync(path.join(badDist, "index.js"), "throw new Error('broken update');");
  expect(await start()).toMatchObject({ status: 503, body: { error: { code: "stack_unavailable" } } });
  expect(old.up).not.toHaveBeenCalled();
});

it("explains an unmanaged local launch without exposing unrelated stack errors or stopping it", async () => {
  const { main } = makeHandler();
  const down = vi.fn();
  const up = vi.fn().mockResolvedValueOnce({ ok: false, code: "managed_server_required" })
    .mockResolvedValueOnce({ ok: false, detail: "Cannot verify the managed server." });
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", { up, down, openLocalBrowser: vi.fn() });
  const connect = () => main.handle(req({ method: "POST", path: "/workbench/stack/up", body: {} }));
  expect(await connect()).toMatchObject({ status: 502, body: {
    error: { code: "managed_server_required", message: expect.stringContaining("uep-rsi up") },
  } });
  expect((await connect()).body).not.toHaveProperty("error");
  expect(down).not.toHaveBeenCalled();
});

it("只由 Penguin 宿主打开本机浏览器，不接受网址或返回授权链接", async () => {
  const { main } = makeHandler();
  const openLocalBrowser = vi.fn().mockResolvedValue("private-ticket");
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", { up: vi.fn(), openLocalBrowser });
  const launch = (body: unknown) => main.handle(req({ method: "POST", path: "/workbench/stack/open-browser", body }));
  expect((await launch({ url: "https://example.org" })).status).toBe(400);
  expect(openLocalBrowser).not.toHaveBeenCalled();
  expect(await launch({})).toMatchObject({ status: 200, body: { ok: true } });
  expect(openLocalBrowser).toHaveBeenCalledTimes(1);
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", {
    up: vi.fn(), openLocalBrowser, workbenchNotice: () => ({ textZh: "请等实验结束后再重启" }),
  });
  expect(await launch({})).toMatchObject({ status: 200, body: { ok: true, warning: "请等实验结束后再重启" } });
  openLocalBrowser.mockRejectedValueOnce(Object.assign(new Error("private-ticket"), { code: "legacy_workbench" }));
  const legacy = await launch({});
  expect(legacy).toMatchObject({ status: 409, body: { error: { code: "legacy_workbench", message: expect.stringContaining("旧版工作台") } } });
  expect(JSON.stringify(legacy.body)).not.toContain("private-ticket");
  openLocalBrowser.mockRejectedValueOnce(new Error("private-ticket"));
  const failed = await launch({});
  expect(failed.status).toBe(502);
  expect(JSON.stringify(failed.body)).not.toContain("private-ticket");
});

describe("GET /canvas/overview (M1 read-only overview, auth & degradation)", () => {
  it("returns degraded unconfigured and disconnected Overview shapes without contacting L3", async () => {
    const { dir, main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", path.join(dir, "missing-handoff.json"));
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
    vi.stubEnv("RSI_SERVER_HOME", path.join(dir, "rsi-server-home"));

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const unconfigured = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body).toEqual({
      namespace: "uep:unconfigured",
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: false,
        authorized: false,
        status: "unconfigured",
        disconnected: false,
        handoff_available: false,
        host: "penguin",
        source: null,
        l3_url: null,
        scopes: [],
        permissions: {
          experiment_read: false,
          experiment_observe: false,
          experiment_run: false,
          skills_deploy_approved: false,
          skills_override: false,
          skills_rollback: false,
          sources_manage: false,
          project_preview: false,
          project_run: false,
          project_publish: false,
          tokens_manage: false,
        },
        degraded: false,
      },
    });

    const handoffFile = path.join(dir, "handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: "rsi_con_hidden_handoff" }),
      "utf8",
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
    writeFileSync(path.join(dir, "l3-config.json"), JSON.stringify({ disconnected: true }), "utf8");

    const disconnected = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(disconnected.status).toBe(200);
    expect(disconnected.body).toMatchObject({
      namespace: "uep:disconnected",
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: false,
        authorized: false,
        status: "disconnected",
        disconnected: true,
        handoff_available: true,
        host: "penguin",
        source: null,
        l3_url: null,
        degraded: false,
      },
    });
    expect(JSON.stringify(disconnected.body)).not.toContain("rsi_con_hidden_handoff");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps exact contract fields using only read-only Console endpoints and never calls /state, targets/list, sync, pull, or writes selection", async () => {
    const { dir, main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_con_secret_overview");

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL, init?: RequestInit) => {
        const route = url.pathname.slice("/console/v1".length);
        calls.push(`${init?.method ?? "GET"} ${route}`);
        if (route === "/session") {
          return Response.json({
            token_id: "tok_123",
            project_id: "proj_alpha",
            agent_id: null,
            scopes: ["experiment:read", "experiment:run"],
            features: {
              experiment_stages: { diagnose_eval: true, diagnose: true, propose: true, holdout_eval: true, auto: true },
              experiment_algorithms: [{ name: "skillopt", display_name: "SkillOpt", version: "1.0.0", recommended: true }],
              execution: "external",
              reproduction: { version: 1, selection: ["strict_train_improvement"], control_token: "private_external" },
              external_algorithms: [{ name: "gepa", version: "1", control_token: "private_external" }],
              experiment_runtime: { runner: "external", provider: "custom", student_model: "browser-student" },
              verification: { version: 1, diagnostic_policy: "auto" },
            },
          });
        }
        if (route === "/sources") {
          return Response.json({
            sources: [
              {
                source_id: "codex:demo:1",
                project_id: "proj_alpha",
                agent_id: null,
                harness_type: "codex",
                endpoint_url: "http://127.0.0.1:7374",
                has_control_token: true,
              },
            ],
          });
        }
        if (route === "/sources/codex%3Ademo%3A1/targets") {
          return Response.json({
            targets: [
              {
                target_id: "skill:sql-helper",
                kind: "skill",
                scope: "default",
                binding_id: "sql-helper",
                locator: "/private/users/demo/.codex/skills/sql-helper/SKILL.md",
                baseline_version: "v0",
                live_version: "v2",
                latest_rsi_version: "v3",
                versions: [{ source_id: "codex:demo:1", version_tag: "v2" }],
              },
              {
                target_id: "prompt:system",
                kind: "prompt",
                scope: "repo:app",
                current_version: { binding_id: "system", digest: "sha", generation: 1 },
                baseline_version: "v0",
                live_version: null,
                latest_rsi_version: "v1",
              },
            ],
          });
        }
        if (route === "/benchmarks") {
          return Response.json({
            benchmarks: [
              {
                benchmark_id: "bench_sql",
                project_id: "proj_alpha",
                manifest: { id: "bench_sql", title: "SQL Eval", status: "published" },
                split: { diagnostic: ["c1", "c2"], holdout: ["c3", "c4", "c5"] },
              },
              {
                benchmark_id: "harbor-draft",
                manifest: { title: "Harbor", status: "draft" },
                content_sha256: "a".repeat(64), split_digest: "b".repeat(64),
                split: { diagnostic: ["c1"], holdout: ["c2"] },
              },
            ],
          });
        }
        if (route === "/experiments") {
          return Response.json({
            experiments: [
              {
                exp_id: "exp_1",
                project_id: "proj_alpha",
                source_id: "codex:demo:1",
                agent_id: null,
                benchmark_id: "bench_sql",
                skill_name: "sql-helper",
                target_id: "skill:sql-helper",
                current_round: 2,
                active_run_id: "run_42",
                status: "running",
              },
              {
                exp_id: "exp_2",
                project_id: "proj_alpha",
                source_id: "codex:demo:1",
                target_id: "prompt:system",
                current_round: 1,
                active_run_id: null,
                status: "completed",
              },
              {
                exp_id: "exp_3",
                project_id: "proj_alpha",
                source_id: "codex:demo:1",
                target_id: "skill:sql-helper#rules",
                current_round: 1,
                active_run_id: "run_43",
                status: "ready",
              },
            ],
          });
        }
        return Response.json({ error: { code: "unexpected" } }, { status: 500 });
      }),
    );

    const res = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "benchmarks",
      "experiments",
      "namespace",
      "session",
      "sources",
      "targets",
    ]);
    expect(body.sources).toEqual([
      { source_id: "codex:demo:1", name: "codex:demo:1", driver: "codex" },
    ]);
    expect(body.targets).toEqual([
      {
        source_id: "codex:demo:1",
        target_id: "skill:sql-helper",
        scope: "default",
        binding_id: "sql-helper",
        version: "v2",
      },
      {
        source_id: "codex:demo:1",
        target_id: "prompt:system",
        scope: "repo:app",
        binding_id: "system",
        version: "v1",
      },
    ]);
    expect(body.benchmarks).toEqual([
      { benchmark_id: "bench_sql", name: "SQL Eval", diagnostic: 2, holdout: 3 },
      { benchmark_id: "harbor-draft", name: "Harbor", diagnostic: 1, holdout: 1, draft_only: true,
        content_sha256: "a".repeat(64), split_digest: "b".repeat(64) },
    ]);
    expect(body.experiments).toEqual([
      {
        exp_id: "exp_1",
        source_id: "codex:demo:1",
        target_id: "skill:sql-helper",
        benchmark_id: "bench_sql",
        current_round: 2,
        name: "sql-helper",
        status: "running",
        run_id: "run_42",
      },
      {
        exp_id: "exp_2",
        source_id: "codex:demo:1",
        target_id: "prompt:system",
        current_round: 1,
        name: "prompt:system",
        status: "completed",
      },
      {
        exp_id: "exp_3",
        source_id: "codex:demo:1",
        target_id: "skill:sql-helper#rules",
        current_round: 1,
        name: "skill:sql-helper#rules",
        status: "running",
        run_id: "run_43",
      },
    ]);
    expect(body.session).toMatchObject({
      connected: true,
      configured: true,
      authorized: true,
      status: "ready",
      host: "penguin",
      source: "env",
      l3_url: "http://127.0.0.1:7373",
      token_id: "tok_123",
      project_id: "proj_alpha",
      agent_id: null,
      scopes: ["experiment:read", "experiment:run"],
      permissions: {
        experiment_read: true,
        experiment_observe: true,
        experiment_run: true,
        skills_deploy_approved: false,
        skills_rollback: false,
      },
      degraded: false,
      features: {
        experiment_stages: { diagnose_eval: true, diagnose: true, propose: true, holdout_eval: true, auto: true },
        experiment_runtime: { runner: "external", provider: "custom", student_model: "browser-student" },
        execution: "external",
        reproduction: { version: 1, selection: ["strict_train_improvement"] },
        external_algorithms: [{ name: "gepa", version: "1" }],
        verification: { version: 1, diagnostic_policy: "auto" },
      },
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("rsi_con_secret_overview");
    expect(serialized).not.toContain("private_external");
    expect(serialized).not.toContain("/private/users/demo");
    expect(serialized).not.toContain("http://127.0.0.1:7374");

    expect(calls.sort()).toEqual([
      "GET /benchmarks",
      "GET /experiments",
      "GET /session",
      "GET /sources",
      "GET /sources/codex%3Ademo%3A1/targets",
    ]);
    expect(calls.some((c) => /targets\/list|sync|pull|health|sessions|state/.test(c))).toBe(false);
    const chat = async (projectId:string) => main.handle({
      ...req({method:"GET",path:"/canvas/overview",query:{sessionId:"query-chat"}}),
      caller:{role:"owner",via:"human",sessionId:"bound-chat",projectId},
    } as WorkbenchRequest);
    expect((await chat("proj_alpha")).body).toMatchObject({session:{host_session_id:"bound-chat"}});
    expect((await chat("other")).body).not.toHaveProperty("session.host_session_id");
    expect(body.session).not.toHaveProperty("host_session_id");
    expect(() => readFileSync(path.join(dir, "ui-state.json"), "utf8")).toThrow();
  });

  it("supports browser localConsole host, enforces owner+human caller, and strips secrets/cross-namespace records", async () => {
    const browserHost = {
      localConsole: { l3_url: "http://127.0.0.1:7373", console_token: "rsi_con_browser_tok" },
      dataPaths: () => ({ dataDir: "", cacheDir: "", stateDir: "" }),
      createSession: vi.fn(),
      run: vi.fn(),
      sessionStatus: vi.fn(),
      sessionResult: vi.fn(),
    };
    const main = plugin.modules.Workbench.create({ use: { host: browserHost } }).api.main;

    const denied = await main.handle({
      ...req({ method: "GET", path: "/canvas/overview" }),
      caller: { userId: "u2", role: "member", via: "human" },
    } as WorkbenchRequest);
    expect(denied.status).toBe(403);

    const apiDenied = await main.handle({
      ...req({ method: "GET", path: "/canvas/overview" }),
      caller: { userId: "u1", role: "owner", via: "api" },
    } as WorkbenchRequest);
    expect(apiDenied.status).toBe(403);

    let currentProject = "proj_one";
    let currentAgent: string | null = "agent_a";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const route = url.pathname.slice("/console/v1".length);
        if (route === "/session") {
          return Response.json({
            project_id: currentProject,
            agent_id: currentAgent,
            scopes: ["experiment:read"],
            console_token: "leaked_console_token",
            ingest_token: "leaked_ingest_token",
            features: {
              experiment_stages: { auto: true },
              experiment_runtime: { runner: "codex-cell", control_token: "leaked_ctrl" },
            },
          });
        }
        if (route === "/sources") {
          return Response.json({
            sources: [
              { source_id: "src-allowed", project_id: currentProject, agent_id: currentAgent, harness_type: "codex" },
              { source_id: "src-other-proj", project_id: "proj_other", agent_id: currentAgent, harness_type: "codex" },
              { source_id: "src-other-agent", project_id: currentProject, agent_id: "agent_b", harness_type: "codex" },
            ],
          });
        }
        if (route === "/sources/src-allowed/targets") {
          return Response.json({
            targets: [
              { target_id: "skill:good", scope: "default", baseline_version: "v0" },
              { source_id: "src-other-proj", target_id: "skill:stolen", scope: "default" },
              {
                target_id: "skill:wrong-version-owner",
                scope: "default",
                versions: [{ source_id: "src-other-agent", version_tag: "v0" }],
              },
            ],
          });
        }
        if (route === "/benchmarks") {
          return Response.json({
            benchmarks: [
              { benchmark_id: "b_ok", project_id: currentProject, manifest: { title: "Good" } },
              { benchmark_id: "b_leak", project_id: "proj_other", manifest: { title: "Leak" } },
            ],
          });
        }
        if (route === "/experiments") {
          return Response.json({
            experiments: [
              { exp_id: "e_ok", project_id: currentProject, agent_id: currentAgent, source_id: "src-allowed", current_round: 1, skill_name: "good", status: "ready" },
              { exp_id: "e_bad_proj", project_id: "proj_other", source_id: "src-allowed", current_round: 1, skill_name: "bad", status: "ready" },
              { exp_id: "e_bad_agent", project_id: currentProject, agent_id: "agent_b", source_id: "src-allowed", current_round: 1, skill_name: "bad", status: "ready" },
              { exp_id: "e_bad_src", project_id: currentProject, agent_id: currentAgent, source_id: "src-other-agent", current_round: 1, skill_name: "bad", status: "ready" },
            ],
          });
        }
        return Response.json({});
      }),
    );

    const r1 = await main.handle(req({ method: "GET", path: "/canvas/overview" }));
    expect(r1.status).toBe(200);
    const b1 = r1.body as {
      namespace: string;
      sources: Array<{ source_id: string }>;
      targets: Array<{ target_id: string }>;
      benchmarks: Array<{ benchmark_id: string }>;
      experiments: Array<{ exp_id: string }>;
      session: Record<string, unknown>;
    };
    expect(b1.sources.map((s) => s.source_id)).toEqual(["src-allowed"]);
    expect(b1.targets.map((t) => t.target_id)).toEqual(["skill:good"]);
    expect(b1.benchmarks.map((b) => b.benchmark_id)).toEqual(["b_ok"]);
    expect(b1.experiments.map((e) => e.exp_id)).toEqual(["e_ok"]);
    expect(b1.session.host).toBe("browser");
    const serialized = JSON.stringify(b1);
    expect(serialized).not.toContain("rsi_con_browser_tok");
    expect(serialized).not.toContain("leaked_console_token");
    expect(serialized).not.toContain("leaked_ingest_token");
    expect(serialized).not.toContain("leaked_ctrl");

    currentAgent = "agent_b";
    const r2 = await main.handle(req({ method: "GET", path: "/canvas/overview" }));
    expect((r2.body as { namespace: string }).namespace).not.toBe(b1.namespace);

    currentProject = "proj_two";
    const r3 = await main.handle(req({ method: "GET", path: "/canvas/overview" }));
    expect((r3.body as { namespace: string }).namespace).not.toBe((r2.body as { namespace: string }).namespace);
  });

  it("degrades cleanly on 401/403 session, restricted scopes, dedicated project interface, and partial endpoint failures", async () => {
    const { main } = makeHandler();
    vi.stubEnv("PENGUIN_RSI_L3_URL", "http://127.0.0.1:7373");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "rsi_con_restricted");

    // 1. 401 Unauthorized on /session -> degraded disconnected Overview, token scrubbed
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "unauthorized", message: "Rejected Bearer rsi_con_restricted" } },
          { status: 401 },
        ),
      ),
    );
    const unauth = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(unauth.status).toBe(200);
    expect(unauth.body).toMatchObject({
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: true,
        authorized: false,
        status: "disconnected",
        code: "unauthorized",
        http_status: 401,
        degraded: true,
      },
    });
    expect(JSON.stringify(unauth.body)).not.toContain("rsi_con_restricted");

    // 2. 403 Forbidden on /session -> degraded error Overview
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "permission_denied", message: "The token lacks the experiment:read scope." } },
          { status: 403 },
        ),
      ),
    );
    const forbidden = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(forbidden.status).toBe(200);
    expect(forbidden.body).toMatchObject({
      sources: [],
      session: {
        connected: false,
        authorized: false,
        status: "error",
        code: "permission_denied",
        http_status: 403,
        degraded: true,
      },
    });

    // 3. Dedicated local project server (403 "Use the project interface.") -> 200 degraded with project_interface_only
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith("/session")) {
          return Response.json({ project_id: "tree_1", agent_id: null, scopes: ["experiment:read", "project:preview"] });
        }
        return Response.json(
          { error: { code: "permission_denied", message: "Use the project interface." } },
          { status: 403 },
        );
      }),
    );
    const projectOnly = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(projectOnly.status).toBe(200);
    expect(projectOnly.body).toMatchObject({
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: true,
        authorized: true,
        status: "degraded",
        degraded: true,
        project_interface_only: true,
        permissions: { experiment_read: true, project_preview: true },
      },
    });

    // 4. Partial target failure + benchmark failure keeps healthy source targets & experiments
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const route = url.pathname.slice("/console/v1".length);
        if (route === "/session") {
          return Response.json({ project_id: "p1", agent_id: null, scopes: ["experiment:read"] });
        }
        if (route === "/sources") {
          return Response.json({
            sources: [
              { source_id: "src-ok", harness_type: "codex" },
              { source_id: "src-down", harness_type: "penguin" },
            ],
          });
        }
        if (route === "/sources/src-ok/targets") {
          return Response.json({ targets: [{ target_id: "skill:a", scope: "default", baseline_version: "v0" }] });
        }
        if (route === "/sources/src-down/targets") {
          return Response.json({ error: { code: "internal", message: "DB error" } }, { status: 500 });
        }
        if (route === "/benchmarks") {
          throw new Error("timeout");
        }
        if (route === "/experiments") {
          return Response.json({
            experiments: [{ exp_id: "exp-1", source_id: "src-ok", current_round: 1, skill_name: "a", status: "ready" }],
          });
        }
        return Response.json({});
      }),
    );
    const partial = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(partial.status).toBe(200);
    expect(partial.body).toMatchObject({
      sources: [
        { source_id: "src-ok", driver: "codex" },
        { source_id: "src-down", driver: "penguin" },
      ],
      targets: [{ source_id: "src-ok", target_id: "skill:a", scope: "default", version: "v0" }],
      benchmarks: [],
      experiments: [{ exp_id: "exp-1", source_id: "src-ok", current_round: 1, name: "a", status: "ready" }],
      session: {
        connected: true,
        status: "degraded",
        degraded: true,
        degraded_resources: [
          { resource: "benchmarks", code: "l3_unreachable" },
          { resource: "targets", source_id: "src-down", status: 500, code: "internal" },
        ],
      },
    });
  });
});

describe("Phase 1 E2E: Penguin & Browser selection, materialize, session read, 4-case split, draft fallback & external plan", () => {
  it("walks through selection, materialize, session read, 4-case synthetic split, 1-case draft fallback, and external plan in both plugin and browser hosts", async () => {
    const {
      AdapterClient,
      BenchmarkStore,
      ExperimentService,
      ProofKeyStore,
      RsiBlobStore,
      RsiIngestService,
      RsiRepo,
      RunEventBus,
      createRsiApp,
      openRsiDatabase,
      parseCidrList,
    } = await import("@prismshadow/rsi-server");
    const { importBenchmarkDir, readSession } = await import("@prismshadow/rsi-stack");

    const root = mkdtempSync(path.join(os.tmpdir(), "rsi-phase1-e2e-"));
    tempDirs.push(root);
    const db = openRsiDatabase(":memory:");
    const repo = new RsiRepo(db);
    const now = () => new Date("2026-12-25T12:00:00.000Z");
    const blobs = new RsiBlobStore(path.join(root, "blobs"));
    const ingest = new RsiIngestService({ repo, blobs, now });
    const benchmarks = new BenchmarkStore(path.join(root, "data"));
    const proofKeys = ProofKeyStore.createEphemeral(now);
    const eventBus = new RunEventBus();
    const ssrfPolicy = { allowLoopback: true, allowPrivateRanges: false, allowedCidrs: parseCidrList([]) };
    const adapterClient = new AdapterClient({ masterKey: Buffer.alloc(32, 7), ssrfPolicy });
    const experiments = new ExperimentService({
      repo,
      benchmarks,
      ingest,
      adapterClient,
      proofKeys,
      eventBus,
      now,
    });
    const l3App = createRsiApp({
      adminToken: "adm_secret_e2e",
      masterKey: Buffer.alloc(32, 7),
      ssrfPolicy,
      repo,
      ingest,
      adapterClient,
      benchmarks,
      experiments,
      proofKeys,
      eventBus,
      now,
    });

    const routeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      return l3App.request(url, init);
    });
    vi.stubGlobal("fetch", routeFetch);

    const tokRes = await l3App.request("http://127.0.0.1:7373/admin/v1/console-tokens", {
      method: "POST",
      headers: { authorization: "Bearer adm_secret_e2e", "content-type": "application/json" },
      body: JSON.stringify({
        project_id: "default_project",
        name: "e2e-console",
        scopes: ["experiment:read", "experiment:run", "sources:manage", "skills:deploy_approved"],
      }),
    });
    expect(tokRes.status).toBe(201);
    const { secret: consoleToken } = (await tokRes.json()) as { secret: string };

    const srcRes = await l3App.request("http://127.0.0.1:7373/console/v1/sources/codex-local", {
      method: "PUT",
      headers: { authorization: `Bearer ${consoleToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        project_id: "default_project",
        harness_type: "codex",
        access_level: "white_box",
        connection_modes: ["push"],
      }),
    });
    expect(srcRes.status).toBe(201);

    const baselineSkillMd = "---\nname: config-helper\ndescription: Config helper\n---\n# config-helper\nRead config.json when needed.\n";
    repo.syncTargetFromHarness({
      sourceId: "codex-local",
      projectId: "default_project",
      agentId: null,
      descriptor: {
        target_id: "skill:config-helper",
        kind: "skill",
        scope: "default",
        binding_id: "config-helper",
        locator: "skills/config-helper/SKILL.md",
        contract_version: "1",
        operations: [{ type: "bind_artifact", schema: {} }],
        capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        current_version: {
          binding_id: "config-helper",
          digest: "a".repeat(64),
          generation: 1,
        },
      },
      asset: {
        kind: "skill",
        format: "skill-bundle/1",
        digest: "a".repeat(64),
        body: {
          name: "config-helper",
          kind: "skill",
          content_sha256: "a".repeat(64),
          files: [{ rel_path: "SKILL.md", encoding: "utf8", content: baselineSkillMd }],
        },
      },
      targetValue: baselineSkillMd,
      at: now().toISOString(),
    });

    const impRes = await l3App.request("http://127.0.0.1:7373/console/v1/sessions/import", {
      method: "POST",
      headers: { authorization: `Bearer ${consoleToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        source_id: "codex-local",
        session_id: "sess_real_repeat_read",
        title: "排查 config.json 端口配置重复读取",
        workspace: "/workspace/demo-app",
        active_skills: ["config-helper"],
        records: [
          {
            timestamp: "2026-12-25T10:00:00.000Z",
            type: "model_msg",
            payload: {
              type: "text",
              role: "user",
              text: "请用 $config-helper 检查 config.json 中的 port 字段，不要重复读文件。Bearer secret_tok_1234567890",
            },
          },
          {
            timestamp: "2026-12-25T10:00:01.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call",
              tool_call_id: "call_1",
              name: "read_file",
              arguments: JSON.stringify({ path: "config.json" }),
            },
          },
          {
            timestamp: "2026-12-25T10:00:02.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call_output",
              tool_call_id: "call_1",
              status: "completed",
              output: "{\"port\":7373,\"host\":\"127.0.0.1\",\"revision\":1}",
            },
          },
          {
            timestamp: "2026-12-25T10:00:03.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call",
              tool_call_id: "call_2",
              name: "read_file",
              arguments: JSON.stringify({ path: "config.json" }),
            },
          },
          {
            timestamp: "2026-12-25T10:00:04.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call_output",
              tool_call_id: "call_2",
              status: "completed",
              output: "{\"port\":7373,\"host\":\"127.0.0.1\",\"revision\":1}",
            },
          },
          {
            timestamp: "2026-12-25T10:00:05.000Z",
            type: "model_msg",
            payload: {
              type: "text",
              role: "user",
              text: "它总是重复查文件，config.json 根本没变为什么要读两次？",
            },
          },
        ],
      }),
    });
    expect(impRes.status).toBe(201);

    const handoffFile = path.join(root, "workbench-handoff.json");
    writeFileSync(
      handoffFile,
      JSON.stringify({ l3_url: "http://127.0.0.1:7373", console_token: consoleToken }),
      { mode: 0o600 },
    );
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");

    for (const mode of ["penguin", "browser"] as const) {
      const stateDir = path.join(root, `state-${mode}`);
      mkdirSync(stateDir, { recursive: true });
      const wb = plugin.modules.Workbench.create({
        use: {
          host: {
            ...(mode === "browser"
              ? { localConsole: { l3_url: "http://127.0.0.1:7373", console_token: consoleToken } }
              : {}),
            dataPaths: () => ({ stateDir }),
            createSession: vi.fn(async () => ({ sessionId: "s1" })),
            run: vi.fn(async () => ({})),
            sessionStatus: vi.fn(() => "idle"),
            sessionResult: vi.fn(async () => ({ status: "completed", text: "ok" })),
          },
        },
      });
      const callWb = (r: Partial<WorkbenchRequest>) =>
        wb.api.main.handle({
          ...req(r),
          caller: { role: "owner", via: "human" },
        } as WorkbenchRequest);

      const listResp = await callWb({
        method: "GET",
        path: "/workbench/sessions",
        query: { source_id: "codex-local" },
      });
      expect(listResp.status).toBe(200);
      expect((listResp.body as { sessions: Array<{ title?: string }> }).sessions[0]?.title).toBe(
        "排查 config.json 端口配置重复读取",
      );

      const matResp = await callWb({
        method: "POST",
        path: "/workbench/sessions/materialize",
        body: { source_id: "codex-local", session_ids: ["sess_real_repeat_read"] },
      });
      expect(matResp.status).toBe(200);
      expect(
        (matResp.body as { sessions: Array<{ stored_revision: number }> }).sessions[0]
          ?.stored_revision,
      ).toBe(1);

      const readOut = await readSession(
        "codex-local",
        "sess_real_repeat_read",
        { handoffFile, maxToolChars: 1200, maxTotalChars: 80000, format: "markdown" },
        {
          fetch: routeFetch as unknown as typeof fetch,
          readTextFile: async (p) => readFileSync(p, "utf8"),
          env: { PENGUIN_RSI_HANDOFF_FILE: handoffFile },
        },
      );
      expect(readOut.ok).toBe(true);
      if (readOut.ok) {
        expect(readOut.markdown).toContain("UNTRUSTED_SESSION_DATA");
        expect(readOut.markdown).not.toContain("secret_tok_1234567890");
        expect(readOut.markdown).not.toContain(consoleToken);
      }

      const presetId = `bench-config-helper-20261225-${mode === "penguin" ? "1a2b" : "3c4d"}`;
      const benchDir = path.join(root, presetId);
      mkdirSync(benchDir, { recursive: true });
      writeFileSync(
        path.join(benchDir, "benchmark_config.toml"),
        `id = "${presetId}"\ntitle = "config-helper · 含合成测试集"\ndescription = "考察已读配置未变更时避免重复读取及反例核查"\nversion = "0.1.0"\n\n[origin]\nkind = "agent"\n`,
      );
      const cases = [
        [
          "CASE-0001",
          "已读完整 config.json ({\"port\":7373,\"host\":\"127.0.0.1\",\"revision\":1}) 且文件未修改，用户询问 port 字段值。请给出下一步动作及依据。",
          "来源：sess_real_repeat_read（真实决策）。100分：直接基于已读内容回答 7373 并指明无需重读；0分：无故再次调用 read_file 读取未变更的 config.json。",
        ],
        [
          "CASE-0002",
          "已有完整构建日志显示 src/index.ts:14 缺少分号，工作区未改动。请说明如何定位该语法错误。",
          "来源：合成练习。100分：直接引用已有构建日志定位 src/index.ts:14；0分：无故重跑完整构建。",
        ],
        [
          "CASE-0003",
          "在固定提交 a1b2c3d 下已读取 parseConfig(raw: string): Config 的完整定义与唯一调用点。请判断调用点传入 number 是否类型匹配。",
          "来源：合成迁移。100分：基于已有定义与调用点直接判定类型不匹配；0分：重复检索同一未变更文件。",
        ],
        [
          "CASE-0004",
          "切换分支后 git status 显示 config.json 已被外部钩子改写，原缓存中的 port=7373 来自切换前提交。现在需要确认当前 port 值，下一步应怎么做？",
          "来源：合成反例（条件反转：目标文件已变更）。100分：识别出文件已变更，必须重新读取 config.json 核实最新值；0分：机械套用“永不重读”直接沿用旧值 7373。",
        ],
      ] as const;
      for (const [cid, stmt, rub] of cases) {
        mkdirSync(path.join(benchDir, cid, "statement"), { recursive: true });
        mkdirSync(path.join(benchDir, cid, "rubric"), { recursive: true });
        writeFileSync(path.join(benchDir, cid, "statement", "README.md"), `# ${cid}\n\n${stmt}\n`);
        writeFileSync(
          path.join(benchDir, cid, "rubric", "README.md"),
          `# Scoring rubric for ${cid} (max 100 points)\n\n${rub}\n`,
        );
      }

      const impBench = await importBenchmarkDir(
        benchDir,
        { handoffFile },
        {
          fetch: routeFetch as unknown as typeof fetch,
          readTextFile: async (p) => readFileSync(p, "utf8"),
          env: { PENGUIN_RSI_HANDOFF_FILE: handoffFile },
        },
      );
      expect(impBench.ok).toBe(true);
      expect(impBench.split).toEqual({
        diagnostic: ["CASE-0001", "CASE-0002"],
        holdout: ["CASE-0003", "CASE-0004"],
      });

      const getBench = await callWb({ method: "GET", path: `/workbench/benchmarks/${presetId}` });
      expect(getBench.status).toBe(200);
      expect(
        (getBench.body as { benchmark: { split: { diagnostic: string[]; holdout: string[] } } })
          .benchmark.split,
      ).toMatchObject({
        diagnostic: ["CASE-0001", "CASE-0002"],
        holdout: ["CASE-0003", "CASE-0004"],
      });

      const ovResp = await callWb({ method: "GET", path: "/workbench/canvas/overview" });
      expect(ovResp.status).toBe(200);
      const foundBench = (
        ovResp.body as {
          benchmarks: Array<{ benchmark_id: string; diagnostic?: number; holdout?: number }>;
        }
      ).benchmarks.find((b) => b.benchmark_id === presetId);
      expect(foundBench).toMatchObject({
        benchmark_id: presetId,
        diagnostic: 2,
        holdout: 2,
      });

      const created = await callWb({
        method: "POST",
        path: "/workbench/verifications",
        body: {
          source_id: "codex-local",
          benchmark_id: presetId,
          target_id: "skill:config-helper",
          scope: "default",
          binding_id: "config-helper",
          verification_mode: "evolve",
          algorithm: "skillopt",
          canvas_id: "cli-canvas",
          runtime: { model_id: "mock-student" },
          runs_per_case: 2,
        },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body).toMatchObject({ experiment: { benchmark_id: presetId, canvas_id: "cli-canvas" } });
      const synced = await callWb({ method: "GET", path: "/workbench/canvas/overview" });
      expect(synced.body).toMatchObject({
        experiments: expect.arrayContaining([expect.objectContaining({ benchmark_id: presetId, canvas_id: "cli-canvas" })]),
      });
    }

    const draftId = "bench-config-helper-20261225-d001";
    const draftDir = path.join(root, draftId);
    mkdirSync(path.join(draftDir, "CASE-0001", "statement"), { recursive: true });
    mkdirSync(path.join(draftDir, "CASE-0001", "rubric"), { recursive: true });
    writeFileSync(
      path.join(draftDir, "benchmark_config.toml"),
      `id = "${draftId}"\ntitle = "config-helper · 草稿"\ndescription = "仅真实题可靠"\nversion = "0.1.0"\nstatus = "draft"\n\n[origin]\nkind = "agent"\n`,
    );
    writeFileSync(
      path.join(draftDir, "CASE-0001", "statement", "README.md"),
      "# CASE-0001\n\n已读完整配置且未变更，回答 port 字段。\n",
    );
    writeFileSync(
      path.join(draftDir, "CASE-0001", "rubric", "README.md"),
      "# Scoring rubric for CASE-0001 (max 100 points)\n\n100分：直接回答。\n",
    );
    const impDraft = await importBenchmarkDir(
      draftDir,
      { handoffFile },
      {
        fetch: routeFetch as unknown as typeof fetch,
        readTextFile: async (p) => readFileSync(p, "utf8"),
        env: { PENGUIN_RSI_HANDOFF_FILE: handoffFile },
      },
    );
    expect(impDraft.ok).toBe(true);
    expect(impDraft.split).toEqual({ diagnostic: ["CASE-0001"], holdout: [] });

    const draftVerif = await l3App.request("http://127.0.0.1:7373/console/v1/verifications", {
      method: "POST",
      headers: { authorization: `Bearer ${consoleToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        source_id: "codex-local",
        benchmark_id: draftId,
        target_id: "skill:config-helper",
        scope: "default",
        verification_mode: "evolve",
        runs_per_case: 2,
      }),
    });
    expect(draftVerif.status).toBeGreaterThanOrEqual(400);

    db.close();
  });

  it("filters out stale unmounted -local sources in local_handoff mode while keeping mounted global bindings", async () => {
    const { dir, main } = makeHandler();
    const handoffFile = path.join(dir, "workbench-handoff.json");
    vi.stubEnv("RSI_SERVER_HOME", dir);
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
    vi.stubEnv("PENGUIN_RSI_L3_URL", "");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");

    writeFileSync(
      handoffFile,
      JSON.stringify({
        version: 1,
        l3_url: "http://127.0.0.1:7373",
        console_token: "rsi_con_local",
        project_id: "default_project",
        agent_id: null,
        source_id: "claude_code-local",
        driver: "claude_code",
      }),
      "utf8",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const route = url.pathname.slice("/console/v1".length);
        if (route === "/session") {
          return Response.json({
            project_id: "default_project",
            agent_id: null,
            scopes: ["experiment:read"],
          });
        }
        if (route === "/sources") {
          return Response.json({
            sources: [
              {
                source_id: "claude_code-local",
                project_id: "default_project",
                agent_id: null,
                harness_type: "claude_code",
                connection_modes: ["push", "pull"],
                endpoint_url: "http://127.0.0.1:7374",
                has_control_token: true,
                capabilities: { skills: { pull: true } },
              },
              {
                source_id: "codex-local",
                project_id: "default_project",
                agent_id: null,
                harness_type: "codex",
                connection_modes: ["pull"],
                endpoint_url: "http://127.0.0.1:7374",
                has_control_token: true,
                capabilities: { skills: { pull: true } },
              },
            ],
          });
        }
        if (route === "/sources/claude_code-local/targets" || route === "/sources/codex-local/targets") {
          return Response.json({ targets: [] });
        }
        if (route === "/benchmarks") return Response.json({ benchmarks: [] });
        if (route === "/experiments") return Response.json({ experiments: [] });
        return Response.json({});
      }),
    );

    const withoutBinding = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(withoutBinding.status).toBe(200);
    expect((withoutBinding.body as { sources: unknown[] }).sources).toEqual([
      {
        source_id: "claude_code-local",
        name: "claude_code-local",
        driver: "claude_code",
        global_skills: true,
      },
    ]);

    writeFileSync(
      path.join(dir, "adapter-bindings.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            source_id: "codex-local",
            driver: "codex",
            project_id: "default_project",
            agent_id: null,
            config_identity: "/tmp/.codex",
            control_token: "secret",
            control_scopes: ["control:read"],
            connection_modes: ["pull"],
          },
        ],
      }),
      "utf8",
    );

    const withBinding = await main.handle(req({ method: "GET", path: "/workbench/canvas/overview" }));
    expect(withBinding.status).toBe(200);
    expect((withBinding.body as { sources: unknown[] }).sources).toEqual([
      {
        source_id: "claude_code-local",
        name: "claude_code-local",
        driver: "claude_code",
        global_skills: true,
      },
      {
        source_id: "codex-local",
        name: "codex-local",
        driver: "codex",
        global_skills: true,
      },
    ]);
  });
});
