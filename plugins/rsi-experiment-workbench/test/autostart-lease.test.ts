import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RsiWorkbenchConfigReader } from "../src/config.js";
import { RsiStackService } from "../src/stack-service.js";

const homes: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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
