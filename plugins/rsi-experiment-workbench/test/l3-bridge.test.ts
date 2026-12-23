import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchRequest } from "@prismshadow/penguin-server/api";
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
      const body = method === "POST" ? { plan_id: "approved" } : null;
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

    rmSync(path.join(dir, "l3-config.json"));
    const connEnv = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connEnv.body).toMatchObject({ source: "env", configured: true });
    await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(seenAuth.at(-1)).toBe("Bearer env_tok");

    vi.unstubAllEnvs();
    vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
    const connHandoff = await main.handle(req({ method: "GET", path: "/workbench/connection" }));
    expect(connHandoff.body).toMatchObject({ source: "local_handoff", configured: true });
    await main.handle(req({ method: "GET", path: "/workbench/sessions" }));
    expect(seenAuth.at(-1)).toBe("Bearer handoff_tok");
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
        return Response.json({ ok: true, active_skills: [] });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const stateRes = await main.handle(req({ method: "GET", path: "/workbench/state" }));
    expect(stateRes.status).toBe(200);
    expect(stateRes.body).toMatchObject({
      configured: true,
      recent_sessions: [{ source_id: "src-a", session_id: "sess-1" }],
      recent_sessions_error: null,
    });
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
      mkdir: async () => {},
      spawnDetached: async ({ args }) => {
        if (args.some((a) => a.includes("rsi-server") || a === "--data-dir")) {
          spawnedServer = true;
          l3Alive = true;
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
            diagnostic_policy: "auto",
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
    const home = path.join(os.tmpdir(), "rsi-fake-home-stale");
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
    const home = path.join(os.tmpdir(), "rsi-fake-home-orphan");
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
    const home = path.join(os.tmpdir(), "rsi-fake-home-foreign");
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
