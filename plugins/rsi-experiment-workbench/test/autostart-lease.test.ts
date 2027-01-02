import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RsiWorkbenchConfigReader } from "../src/config.js";
import { RsiStackService } from "../src/stack-service.js";
import { createRsiWorkbenchStatus } from "../src/status.js";
import type { WorkbenchRequest } from "@prismshadow/penguin-server/api";
import { browserUrl } from "../../../packages/rsi-stack/src/browser.js";
import plugin from "../workbenches/rsi-experiment/index.js";

const homes: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

function config(autoStart: boolean, l3Port: number, l2Port: number): RsiWorkbenchConfigReader {
  return {
    get: () => ({
      autoStart,
      driver: "codex",
      l3Port,
      l2Port,
      projectId: "default_project",
    }),
    watch: () => () => {},
  };
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Expected a TCP port."));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
    server.on("error", reject);
  });
}

async function healthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
  } catch {
    return false;
  }
}

async function waitForHealth(port: number, timeoutMs: number, wantHealthy: boolean): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await healthy(port)) === wantHealthy) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return (await healthy(port)) === wantHealthy;
}

async function stopService(service: RsiStackService, l3Port: number, l2Port: number): Promise<void> {
  await service.down().catch(() => undefined);
  await waitForHealth(l3Port, 5_000, false);
  await waitForHealth(l2Port, 5_000, false);
}

it("orders a page release behind its delayed heartbeat without blocking other pages", async () => {
  let resume!: () => void;
  const delayed = new Promise<void>(resolve => { resume = resolve; });
  const events: string[] = [];
  const service = new RsiStackService(config(false, 41861, 41862), {
    readTextFile: async () => JSON.stringify({ l3_url: "http://127.0.0.1:41861", console_token: "fixture" }),
    fetch: async (url, init) => {
      const { clientId } = JSON.parse(String(init?.body));
      const action = String(url).split("/").at(-1);
      if (clientId === "penguin:one" && action === "heartbeat") await delayed;
      events.push(`${clientId}:${action}`);
      return Response.json({ ok: true });
    },
  });
  service.acquireLease("one");
  service.releaseLease("one");
  service.acquireLease("two");
  await vi.waitFor(() => expect(events).toContain("penguin:two:heartbeat"));
  resume();
  await vi.waitFor(() => expect(events).toHaveLength(3));
  expect(events).toEqual(["penguin:two:heartbeat", "penguin:one:heartbeat", "penguin:one:release"]);
});

describe("Penguin auto-start lease", () => {
  it("keeps an auto-started managed stack alive past the idle timeout", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "rsi-autostart-"));
    homes.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("RSI_SERVER_HOME", path.join(home, ".penguin", "rsi-server"));
    vi.stubEnv("RSI_STACK_IDLE_MS", "400");
    vi.stubEnv("RSI_RELEASE_GRACE_MS", "50");

    const l3Port = await freePort();
    const l2Port = await freePort();
    const service = new RsiStackService(config(true, l3Port, l2Port));
    try {
      service.startInBackgroundIfNeeded();
      const up = await service.up();
      expect(up.ok, up.detail).toBe(true);
      expect(await waitForHealth(l3Port, 5_000, true)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(await healthy(l3Port)).toBe(true);
      expect(await healthy(l2Port)).toBe(false);
      expect(up.l2.status).toBe("not_started");
    } finally {
      await stopService(service, l3Port, l2Port);
    }
  }, 30_000);

  it("still idle-stops a managed stack when auto-start is off and no lease is held", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "rsi-autostart-off-"));
    homes.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("RSI_SERVER_HOME", path.join(home, ".penguin", "rsi-server"));
    // Startup itself can outlast a sub-second idle window, especially on Windows.
    // Keep idle short enough to observe shutdown, but longer than stack startup.
    vi.stubEnv("RSI_STACK_IDLE_MS", "5000");
    vi.stubEnv("RSI_RELEASE_GRACE_MS", "50");

    const l3Port = await freePort();
    const l2Port = await freePort();
    const service = new RsiStackService(config(false, l3Port, l2Port));
    try {
      const up = await service.up();
      expect(up.ok, up.detail).toBe(true);
      expect(await waitForHealth(l3Port, 5_000, true)).toBe(true);
      expect(await waitForHealth(l3Port, 12_000, false)).toBe(true);
    } finally {
      await stopService(service, l3Port, l2Port);
    }
  }, 30_000);
});

async function localFixture() {
  const home = mkdtempSync(path.join(tmpdir(), "rsi-local-confirm-"));
  homes.push(home);
  const server = path.join(home, ".penguin", "rsi-server");
  const codex = path.join(home, ".codex");
  mkdirSync(codex);
  const l3Port = await freePort();
  const l2Port = await freePort();
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, CODEX_HOME: codex, RSI_SERVER_HOME: server,
    RSI_ADAPTER_CODEX_HOME: codex, PENGUIN_HOME: path.join(home, ".penguin", "data"),
    PENGUIN_RSI_HANDOFF_FILE: path.join(server, "workbench-handoff.json"),
    PENGUIN_RSI_L3_URL: "", PENGUIN_RSI_CONSOLE_TOKEN: "", RSI_STACK_IDLE_MS: "120000",
  })) vi.stubEnv(key, value);
  const service = new RsiStackService(config(false, l3Port, l2Port));
  const project = path.join(home, "demo");
  mkdirSync(path.join(project, ".git"), { recursive: true });
  return { home, service, server, project, l3Port, l2Port };
}

it("starts L3 alone and asks for a fresh confirmation when the owner selects a project", async () => {
  const { home, service, project, l3Port, l2Port } = await localFixture();
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", service);
  const host = {
    dataPaths: () => ({ stateDir: home }),
    createSession: vi.fn(), run: vi.fn(), sessionStatus: vi.fn(), sessionResult: vi.fn(),
  };
  const main = plugin.modules.Workbench.create({use: {host}}).api.main;
  const request = (route: string, body?: unknown) => main.handle({
    path: "/workbench/" + route, method: body ? "POST":"GET", body, query: {},
    headers: {"x-uep-client":"local-test-owner"}, caller: {role:"owner",via:"human",userId:"local"},
  } as WorkbenchRequest);
  try {
    const stack = await service.up();
    expect(stack.ok, stack.detail).toBe(true);
    expect(stack.discovery?.sources.map(row=>row.source_id)).toEqual(["codex-local"]);
    const overview = await request("canvas/overview");
    expect(overview.body).toMatchObject({ local_discovery: stack.discovery, sources: [] });
    expect(await healthy(l2Port)).toBe(false);
    const result = await request("sources/connect", {confirmed:true, revision:stack.discovery!.revision});
    expect(result).toEqual({status:200,body:{ok:true,connected_sources:["codex-local"],unavailable_sources:[]}});
    expect(await healthy(l2Port)).toBe(true);
    expect((await request("canvas/overview")).body).toMatchObject({
      local_discovery:{sources:[]},sources:[{source_id:"codex-local"}],
    });

    vi.spyOn(service, "chooseWorkspace").mockResolvedValue(project);
    const plan = service.discoverLocalSources(project);
    const scoped = plan.sources.find(source => source.scope === "project");
    expect(scoped).toBeDefined();
    const picked = await request("workspaces/choose", {});
    expect(picked.body).toMatchObject({ cancelled: false, sources: [], local_discovery: plan });
    expect(JSON.stringify(picked)).not.toContain(home);
    expect((await request("canvas/overview")).body).toMatchObject({
      local_discovery: plan, sources: [{ source_id: "codex-local" }],
    });
    const connected = await request("sources/connect", { confirmed: true, revision: plan.revision });
    expect(connected).toEqual({ status: 200, body: {
      ok: true, connected_sources: plan.sources.map(source => source.source_id), unavailable_sources: [],
    } });
    const renewed = await request("canvas/overview");
    expect(renewed.body).toMatchObject({ local_discovery: { sources: [] } });
    expect((renewed.body as { sources: unknown[] }).sources).toContainEqual(expect.objectContaining({
      source_id: scoped!.source_id,
    }));
  } finally {
    await stopService(service, l3Port, l2Port);
  }
}, 60_000);

it("offers a private project review from plugin settings without relying on an embedded caller", async () => {
  const { service, server, project, l3Port, l2Port } = await localFixture();
  let url = "";
  const status = createRsiWorkbenchStatus(() => service, {
    chooseWorkspace: async () => project,
    // Stop at the OS boundary. Exercise the actual ticket and browser API.
    openBrowser: async (...args) => { url = await browserUrl(...args); },
  });
  try {
    expect((await status.run?.("choose-workspace"))?.ok).toBe(true);
    expect(await healthy(l2Port)).toBe(false);
    expect(readdirSync(server).some(name => name.startsWith("workbench-launch-"))).toBe(false);
    const { origin, hash } = new URL(url);
    const redeemed = await fetch(origin + "/workbench/redeem", {
      method: "POST", headers: { origin, "x-uep-ticket": hash.slice(1) },
    });
    expect(redeemed.status).toBe(200);
    const { page } = await redeemed.json() as { page: string };
    const cookie = redeemed.headers.get("set-cookie")!.split(";")[0]!;
    const api = origin + "/workbench/" + page + "/api/main/workbench/";
    const headers = { origin, cookie, "content-type": "application/json" };
    const plan = service.discoverLocalSources(project);
    expect(plan.sources.map(source => source.scope)).toEqual(["global", "project"]);
    const overview = await fetch(api + "canvas/overview", { headers });
    expect(overview.status).toBe(200);
    expect(await overview.json()).toMatchObject({ local_discovery: plan, sources: [] });
    expect(await healthy(l2Port)).toBe(false);
    const connection = await fetch(api + "sources/connect", {
      method: "POST", headers, body: JSON.stringify({ confirmed: true, revision: plan.revision }),
    });
    expect(connection.status).toBe(200);
    expect(await connection.json()).toEqual({
      ok: true, connected_sources: plan.sources.map(source => source.source_id), unavailable_sources: [],
    });
    expect(await healthy(l2Port)).toBe(true);
    const updated = await fetch(api + "canvas/overview", { headers });
    expect(await updated.json()).toMatchObject({ local_discovery: { sources: [] } });
  } finally {
    await stopService(service, l3Port, l2Port);
  }
}, 90_000);
