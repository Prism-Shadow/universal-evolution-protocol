import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkbenchRequest } from "@prismshadow/penguin-server/api";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../workbenches/rsi-experiment/index.js";

const folders: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const globalSource = { source_id: "codex-local", driver: "codex", name: "Codex", scope: "global" };
const projectSource = { source_id: "codex:demo:1", driver: "codex", name: "Codex", scope: "project", workspace: "demo" };
const globalRevision = "a".repeat(64);
const projectRevision = "b".repeat(64);
const owner = { role: "owner", via: "human", userId: "alice" };
const page = "client-1234";
const confirm = { confirmed: true, revision: globalRevision };

function setup(browser = false) {
  const dir = mkdtempSync(join(tmpdir(), "uep-review-"));
  folders.push(dir);
  const handoffFile = join(dir, "handoff.json");
  const handoff = { version: 1, project_id: "demo", agent_id: "agent", l3_url: "http://127.0.0.1:7733",
    driver: "codex", source_id: "codex-local", console_token: "private-credential" };
  writeFileSync(handoffFile, JSON.stringify(handoff), { mode: 0o600 });
  vi.stubEnv("PENGUIN_HOME", dir);
  vi.stubEnv("RSI_SERVER_HOME", dir);
  vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", handoffFile);
  vi.stubEnv("PENGUIN_RSI_L3_URL", "");
  vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "");
  const session = { project_id: "demo", agent_id: "agent", token_id: "id", scopes: ["experiment:read", "sources:manage"] };
  const requests = vi.fn(async (url: URL) => {
    const route = url.pathname.split("/").pop()!;
    if (route === "session") return Response.json(session);
    if (["sources", "benchmarks", "experiments"].includes(route)) return Response.json({[route]:[]});
    throw new Error("Unexpected route");
  });
  vi.stubGlobal("fetch", requests);
  const stack = {
    up: vi.fn(async () => ({ ok: true, connected_sources: ["codex-local"], unavailable_sources: [] as string[],
      console_token: "private-credential" })),
    openLocalBrowser: vi.fn(), acquireLease: vi.fn(), releaseLease: vi.fn(),
    defaultUpOptions: () => ({ projectId: "demo", agentId: "agent", managed: true, l3Port: 7733 }),
    chooseWorkspace: vi.fn(async (): Promise<string | undefined> => "/private/demo"),
    discoverLocalSources: vi.fn((cwd?: string) => ({
      revision: cwd ? projectRevision : globalRevision,
      sources: [{ ...globalSource, private: "hidden" }, ...(cwd ? [projectSource] : [])],
      console_token: "private-credential",
    })),
  };
  vi.stubGlobal("__PENGUIN_RSI_WORKBENCH_STACK__", stack);
  const host = {
    dataPaths: () => ({ stateDir: dir }),
    createSession: vi.fn(), run: vi.fn(), sessionStatus: vi.fn(), sessionResult: vi.fn(),
    ...(browser && {localConsole: handoff}),
  };
  const main = plugin.modules.Workbench.create({ use: { host } }).api.main;
  const request = (path: string, body?: unknown, caller: typeof owner | null = owner, tab = page) =>
    main.handle({ method: body === undefined ? "GET" : "POST", path: "/workbench/" + path, query: {},
      body, headers: { "x-uep-client": tab }, ...(caller && { caller }) } as WorkbenchRequest);
  return { request, stack, requests, session, dir, handoffFile, handoff };
}

it("discovers without connecting or scanning and consumes one review only on its originating owner page", async () => {
  const { request, stack, requests } = setup();
  expect((await request("sources/connect", confirm)).status).toBe(409);
  const overview = await request("canvas/overview");
  expect(overview.body).toMatchObject({ local_discovery: { revision: globalRevision, sources: [globalSource] } });
  expect(JSON.stringify(overview)).not.toMatch(/private-credential|hidden/);
  expect(requests.mock.calls.every(([url]) => /^\/console\/v1\/(session|sources|experiments|benchmarks)$/.test(url.pathname))).toBe(true);
  expect((await request("sources/connect", confirm, owner, "another-page")).status).toBe(409);
  expect((await request("sources/connect", confirm, { ...owner, userId: "bob" })).status).toBe(409);
  for (const body of [{}, { ...confirm, confirmed: false }, { ...confirm, cwd: "/" }, { ...confirm, driver: "codex" }]) {
    expect((await request("sources/connect", body)).status).toBe(400);
  }
  expect((await request("stack/up", confirm)).status).toBe(400);
  expect(stack.up).not.toHaveBeenCalled();
  const result = await request("sources/connect", confirm);
  expect(result).toEqual({ status: 200, body: { ok: true, connected_sources: ["codex-local"], unavailable_sources: [] } });
  expect(stack.up).toHaveBeenCalledExactlyOnceWith({ confirmedDiscovery: globalRevision, installHooks: false });
  expect((await request("sources/connect", confirm)).status).toBe(409);
  expect((await request("canvas/overview")).body).toMatchObject({local_discovery:{sources:[]}});
});

it("keeps native folder selection page-local, shows both scopes and reports only verified IDs", async () => {
  const { request, stack } = setup();
  expect((await request("workspaces/choose", { cwd: "/" })).status).toBe(403);
  expect(stack.chooseWorkspace).not.toHaveBeenCalled();
  stack.chooseWorkspace.mockResolvedValueOnce(undefined);
  expect((await request("workspaces/choose", {})).body).toEqual({ cancelled: true, sources: [] });
  const picked = await request("workspaces/choose", {});
  expect(picked.body).toEqual({ cancelled: false, sources: [], local_discovery: {
    revision: projectRevision, sources: [globalSource, projectSource],
  } });
  expect((await request("canvas/overview", undefined, owner, "another-page")).body)
    .toMatchObject({ local_discovery: { revision: globalRevision } });
  expect((await request("canvas/overview")).body).toMatchObject({ local_discovery: { revision: projectRevision } });
  expect(stack.up).not.toHaveBeenCalled();
  stack.up.mockResolvedValueOnce({ ok: false, connected_sources: ["codex-local", "unreviewed"],
    unavailable_sources: ["codex:demo:1"], console_token: "private-credential" });
  expect(await request("sources/connect", { ...confirm, revision: projectRevision })).toEqual({
    status: 200, body: {ok:false,connected_sources:["codex-local"],unavailable_sources:["codex:demo:1"]},
  });
  expect(stack.up).toHaveBeenCalledExactlyOnceWith({
    cwd: "/private/demo", confirmedDiscovery: projectRevision, installHooks: false,
  });
  expect((await request("canvas/overview")).body).toMatchObject({ local_discovery: { sources: [globalSource, projectSource] } });
});

it("consumes the page review before starting the adapter on concurrent confirmations", async () => {
  const { request, stack } = setup();
  await request("canvas/overview");
  const responses = await Promise.all([
    request("sources/connect", confirm),
    request("sources/connect", confirm),
  ]);
  expect(responses.map(result => result.status).sort()).toEqual([200, 409]);
  expect(stack.up).toHaveBeenCalledTimes(1);
});

it("never reacquires a lease or resumes a picker after its page closed", async () => {
  const { request, stack } = setup();
  stack.chooseWorkspace.mockImplementationOnce(async () => {
    await request("stack/release", {clientId:page});
    return "/private/demo";
  });
  await request("stack/heartbeat", {clientId:page});
  expect((await request("workspaces/choose", {})).status).toBe(409);
  expect(stack.releaseLease).toHaveBeenCalledWith(page);
  expect(stack.acquireLease).toHaveBeenCalledExactlyOnceWith(page);
  expect(stack.up).not.toHaveBeenCalled();
});

it("rechecks the local session, handoff and source revision before starting any adapter", async () => {
  const { request, stack, session, handoffFile, handoff } = setup();
  await request("canvas/overview");
  session.scopes = ["experiment:read"];
  expect((await request("sources/connect", confirm)).status).toBe(403);
  session.scopes.push("sources:manage");
  expect((await request("sources/connect", confirm)).status).toBe(409);
  session.scopes = ["sources:manage"];
  expect((await request("canvas/overview")).body).not.toHaveProperty("local_discovery");
  session.scopes.push("experiment:read");
  await request("canvas/overview");
  writeFileSync(handoffFile, JSON.stringify({ ...handoff, console_token: "rotated" }));
  expect((await request("sources/connect", confirm)).status).toBe(409);
  await request("canvas/overview");
  stack.discoverLocalSources.mockReturnValueOnce({ revision: projectRevision, sources: [], console_token: "private-credential" });
  expect(await request("sources/connect", confirm)).toMatchObject({status:409,body:{error:{code:"discovery_changed"}}});
  expect(stack.up).not.toHaveBeenCalled();
});

it("requires a human owner and a valid page even on older hosts and rejects the browser bridge", async () => {
  const {request, stack} = setup();
  for (const caller of [null, {...owner, userId:" "}, {...owner,role:"member"}, {...owner,via:"api"}]) {
    expect((await request("canvas/overview", undefined, caller)).body).not.toHaveProperty("local_discovery");
    expect((await request("sources/connect", confirm, caller)).status).toBe(403);
    expect((await request("workspaces/choose", {}, caller)).status).toBe(403);
  }
  expect((await request("sources/connect", confirm, owner, "")).status).toBe(403);
  expect(stack.discoverLocalSources).not.toHaveBeenCalled();
  expect(stack.chooseWorkspace).not.toHaveBeenCalled();
  expect(stack.up).not.toHaveBeenCalled();
  const browser = setup(true);
  expect((await browser.request("canvas/overview")).body).not.toHaveProperty("local_discovery");
  expect((await browser.request("sources/connect", confirm)).status).toBe(403);
  expect(browser.stack.up).not.toHaveBeenCalled();
});

it("directs older Penguin pages to local settings without offering a host-only action", async () => {
  const { request, stack, dir } = setup();
  const pageWithoutIdentity = async () => (await request("canvas/overview", undefined, null)).body;
  const expected = { session: { local_discovery_notice: expect.stringMatching(
    /设置 → 插件 → UEP工作台.*在浏览器中打开工作台.*选择本机项目/,
  ) } };
  expect(await pageWithoutIdentity()).toMatchObject(expected);
  expect(await pageWithoutIdentity()).not.toHaveProperty("local_discovery");
  expect((await request("stack/open-browser", {}, null)).status).toBe(403);
  expect(stack.openLocalBrowser).not.toHaveBeenCalled();
  expect(stack.discoverLocalSources).not.toHaveBeenCalled();
  expect((await request("canvas/overview")).body).not.toHaveProperty("session.local_discovery_notice");
  vi.stubEnv("PENGUIN_RSI_HANDOFF_FILE", join(dir, "not-started"));
  expect(await pageWithoutIdentity()).toMatchObject(expected);
  writeFileSync(join(dir, "l3-config.json"), JSON.stringify({ disconnected: true }));
  expect(await pageWithoutIdentity()).not.toHaveProperty("session.local_discovery_notice");
  writeFileSync(join(dir, "l3-config.json"), JSON.stringify({ l3_url: "http://127.0.0.1:7733", console_token: "other" }));
  expect(await pageWithoutIdentity()).not.toHaveProperty("session.local_discovery_notice");
  const browser = setup(true);
  expect((await browser.request("canvas/overview")).body).not.toHaveProperty("session.local_discovery_notice");
});

it.each(["saved","env","disconnected","malformed"])("does not forward a local connection request on %s", async kind => {
  const { request, dir, requests, stack } = setup();
  await request("canvas/overview");
  if (kind === "env") {
    vi.stubEnv("PENGUIN_RSI_L3_URL", "https://example.invalid");
    vi.stubEnv("PENGUIN_RSI_CONSOLE_TOKEN", "remote");
  } else if (kind === "malformed") {
    writeFileSync(join(dir, "l3-config.json"), "{");
  } else {
    writeFileSync(join(dir, "l3-config.json"), JSON.stringify(kind === "saved"
      ? { l3_url: "http://127.0.0.1:7733", console_token: "other" } : { disconnected: true }));
  }
  requests.mockClear();
  expect((await request("sources/connect", confirm)).status).toBe(409);
  expect((await request("workspaces/choose", {})).status).toBe(409);
  expect((await request("stack/open-browser", {})).status).toBe(409);
  expect(requests).not.toHaveBeenCalled();
  expect(stack.up).not.toHaveBeenCalled();
  expect(stack.openLocalBrowser).not.toHaveBeenCalled();
});
