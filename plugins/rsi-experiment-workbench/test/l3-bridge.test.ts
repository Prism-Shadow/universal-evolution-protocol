import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchHost, WorkbenchRequest } from "@prismshadow/penguin-server/plugin";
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
  } as unknown as WorkbenchHost;
  return {
    dir,
    main: plugin.modules.Workbench.create({
      use: { host },
      pageId: "page-test",
      effect: () => {},
    }).api.main,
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

describe("RSI Experiment Workbench L3 bridge", () => {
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

  it("rejects non-owner callers when caller metadata is provided", async () => {
    const { main } = makeHandler();
    const res = await main.handle({
      ...req({ method: "GET", path: "/workbench/state" }),
      caller: { userId: "u1", role: "member", via: "api" },
    } as WorkbenchRequest);
    expect(res.status).toBe(403);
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
        return Response.json({ ok: true, active_skills: [] });
      }
      if (target.endsWith("/console/v1/sources/src-targets/targets/list")) {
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
      active_source_targets: [{ target_id: "prompt:system#rules", kind: "prompt" }],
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
    const main = plugin.modules.Workbench.create({
      use: { host: host as unknown as WorkbenchHost },
      pageId: "page-test",
      effect: () => {},
    }).api.main;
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
