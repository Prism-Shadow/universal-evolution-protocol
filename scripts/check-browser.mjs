#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path, { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "msedge",
    "microsoft-edge",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync(
      process.platform === "win32" ? "where" : "which",
      [candidate],
      { encoding: "utf8", stdio: "pipe" },
    );
    if (probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim().split(/\r?\n/)[0];
    }
  }
  throw new Error(
    "No Chrome/Chromium/Edge binary found. Set CHROME_BIN or install google-chrome / chromium.",
  );
}

async function allocatePort() {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function launchHeadlessChrome(chromeBin) {
  const profileDir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "uep-chr-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-sync",
    "--window-size=1280,800",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "about:blank",
  ];

  const chromeEnv = { ...process.env, TMPDIR: "/tmp" };
  try {
    chromeEnv.HOME = userInfo().homedir;
  } catch {}

  const proc = spawn(chromeBin, args, {
    env: chromeEnv,
    stdio: ["ignore", "ignore", "pipe"],
  });

  async function close() {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, "exit");
      const timer = setTimeout(() => proc.kill("SIGKILL"), 2_000);
      try {
        proc.kill("SIGTERM");
        await exited;
      } finally {
        clearTimeout(timer);
      }
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }

  try {
    const client = await connectToChrome(proc);
    return { ...client, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function connectToChrome(proc) {
  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrBuf}`));
    }, 15_000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-4096);
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (code ${code}). stderr:\n${stderrBuf}`));
    });
  });

  const parsedWs = new URL(wsUrl);
  const debugOrigin = `http://${parsedWs.host}`;
  let pageWsUrl = null;
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${debugOrigin}/json/list`, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) {
        pageWsUrl = page.webSocketDebuggerUrl;
        break;
      }
    }
    await delay(100);
  }
  if (!pageWsUrl) {
    throw new Error("Failed to locate a Chrome page target in /json/list");
  }

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), 10_000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  const consoleErrors = [];
  const badResponses = [];

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const details = msg.params?.exceptionDetails;
      const desc =
        details?.exception?.description || details?.text || JSON.stringify(details);
      pageErrors.push(desc);
    } else if (msg.method === "Runtime.consoleAPICalled") {
      if (msg.params?.type === "error") {
        const text = (msg.params.args ?? [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ");
        consoleErrors.push(text);
      }
    } else if (msg.method === "Network.responseReceived") {
      const status = msg.params?.response?.status ?? 0;
      const url = msg.params?.response?.url ?? "";
      if (status >= 400 && !url.endsWith("/favicon.ico")) {
        badResponses.push({ status, url });
      }
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15_000);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser evaluation threw on (${expression}): ${
          res.exceptionDetails.exception?.description || res.exceptionDetails.text
        }`,
      );
    }
    return res.result?.value;
  }

  async function waitFor(predicateExpr, label, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await evaluate(predicateExpr).catch(error => {
        if (/^CDP Runtime\.evaluate failed: (Execution context was destroyed|Cannot find context)/i.test(error.message)) return false;
        throw error;
      });
      if (val) return val;
      await delay(100);
    }
    const loc = await evaluate("window.location.pathname").catch(() => "unknown");
    const htmlLen = await evaluate("document.documentElement?.innerHTML?.length ?? 0").catch(
      () => 0,
    );
    throw new Error(
      `Timed out waiting for ${label} at ${loc} (htmlLen=${htmlLen}, pageErrors=${JSON.stringify(
        pageErrors,
      )}, consoleErrors=${JSON.stringify(consoleErrors)})`,
    );
  }

  async function controlPoint(selector, label, text = null) {
    const point = await waitFor(`(async () => {
      const text = ${JSON.stringify(text)};
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node =>
        (!text || node.textContent.trim() === text || node.getAttribute("aria-label") === text) &&
        !node.matches(":disabled") && node.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      // The guide is already in the DOM while its opening animation moves the button.
      const before = el.getBoundingClientRect();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = el.getBoundingClientRect();
      if (before.left !== rect.left || before.top !== rect.top || !el.isConnected) return null;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (!el.contains(document.elementFromPoint(x, y))) return { obscured: true };
      return { x, y };
    })()`, `visible and stable ${label}`);
    assert.ok(!point.obscured, `${label} is obscured or outside the viewport`);
    return point;
  }

  async function clickButton(selector, label, text) {
    const point = await controlPoint(selector, label, text);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
  }

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Log.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });

  return {
    send,
    evaluate,
    controlPoint,
    clickButton,
    waitFor,
    pageErrors,
    consoleErrors,
    badResponses,
  };
}

const WORKBENCH_REQUIRED_ARTIFACTS = [
  "packages/rsi-stack/dist/bin.js",
  "packages/rsi-server/dist/bin.js",
  "packages/rsi-adapter/dist/bin.js",
  "packages/rsi-workbench/dist/desktop.js",
  "packages/rsi-workbench/dist/desktop.css",
  "packages/rsi-server/dist/browser/bridge.js",
  "packages/rsi-server/dist/browser/index.html",
  "packages/rsi-server/dist/browser/icon.svg",
  "packages/rsi-server/dist/browser/desktop.js",
  "packages/rsi-server/dist/browser/desktop.css",
];

export function ensureWorkbenchBuild(noBuild, { rootDir = repoRoot, env = process.env } = {}) {
  if (!noBuild) {
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const res = spawnSync(pnpmCmd, ["build"], { cwd: rootDir, env, stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error(`pnpm build failed with exit code ${res.status}`);
    }
  }
  const missing = WORKBENCH_REQUIRED_ARTIFACTS.filter((rel) => !existsSync(path.join(rootDir, rel)));
  if (missing.length > 0) {
    throw new Error(
      `Workbench build artifacts missing (${missing.join(", ")}). Run 'pnpm build' first.`,
    );
  }
}

const tourNodes = ["agent", "skill", "sessions", "bench", "engine", "delivery"];

async function checkSpotlight(cdp, node) {
  await cdp.waitFor(`(() => {
    const tour = document.querySelector('.tour-layer[open][data-tour-step="${node}"]');
    const ring = tour?.querySelector(".tour-ring")?.getBoundingClientRect();
    const target = document.querySelector('#board [data-node="${node}"]')?.getBoundingClientRect();
    const card = tour?.querySelector(".tour-card")?.getBoundingClientRect();
    const next = tour?.querySelector(".tour-next")?.getBoundingClientRect();
    if (!ring || !target || !card || !next || !tour.contains(document.activeElement)) return false;
    const aligned = [target.left - ring.left, target.top - ring.top, ring.right - target.right,
      ring.bottom - target.bottom].every(pad => pad >= 4 && pad <= 12);
    return aligned && target.width > 0 && target.height > 0 && next.top >= card.top && next.bottom <= card.bottom &&
      card.width > 200 && card.height > 100 && card.left >= 0 && card.top >= 0 &&
      card.right <= innerWidth && card.bottom <= innerHeight &&
      (card.right <= ring.left || card.left >= ring.right || card.bottom <= ring.top || card.top >= ring.bottom);
  })()`, `visible spotlight and unobscured ${node} node`);
}

async function pressTourKey(cdp, key, windowsVirtualKeyCode) {
  for (const type of ["keyDown", "keyUp"]) {
    await cdp.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode });
  }
}

async function checkWorkbenchBrowser({ chromeBin, noBuild }) {
  ensureWorkbenchBuild(noBuild);

  const home = realpathSync(mkdtempSync(join(tmpdir(), "uep-browser-")));
  const cwd = join(home, "project");

  const cli = path.join(repoRoot, "packages/rsi-stack/dist/bin.js");
  const l3 = String(await allocatePort());
  const l2 = String(await allocatePort());
  const origin = `http://127.0.0.1:${l3}`;

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    PATH: home + delimiter + process.env.PATH,
    RSI_SERVER_PORT: l3,
    RSI_ADAPTER_PORT: l2,
    RSI_STACK_IDLE_MS: "60000",
    RSI_EXPERIMENT_DRIVERS_MODULE: path.join(repoRoot, "scripts/fixtures/project-drivers.mjs"),
  };

  const runCli = (action, ...args) =>
    execFileSync(
      process.execPath,
      [cli, action, "--json", "--driver", "auto", "--l3-port", l3, "--l2-port", l2, ...args],
      { cwd, env, timeout: 45_000, encoding: "utf8", stdio: "pipe" },
    );

  mkdirSync(join(cwd, ".git"), { recursive: true });
  for (const dir of [".agents", ".claude", ".opencode"]) {
    const skillDir = join(cwd, dir, "skills", "report");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: report\ndescription: Summarize results\n---\nLocal instructions\n",
    );
  }
  for (const dir of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, join(env.XDG_DATA_HOME, "opencode")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(home, "codex"),
    '#!/bin/sh\n[ "$1" = "--version" ] && echo codex-fixture\n',
    { mode: 0o700 },
  );
  writeFileSync(
    join(home, "claude"),
    '#!/bin/sh\n[ "$1" = "--version" ] && echo claude-fixture\n',
    { mode: 0o700 },
  );
  const globalSkillDir = join(env.CODEX_HOME, "skills", "orders");
  mkdirSync(globalSkillDir, { recursive: true });
  writeFileSync(
    join(globalSkillDir, "SKILL.md"),
    "---\nname: orders\ndescription: Reconcile orders\n---\n## Rules\nCheck totals\n",
  );
  writeFileSync(
    join(home, process.platform === "darwin" ? "open" : "xdg-open"),
    '#!/bin/sh\numask 077\nprintf %s "$1" > "$HOME/url"\n',
    { mode: 0o700 },
  );

  let cdp = null;
  try {
    assert.deepEqual(JSON.parse(runCli("open", "--cwd", cwd)), { ok: true });
    const handoff = JSON.parse(
      readFileSync(join(home, ".penguin", "rsi-server", "workbench-handoff.json"), "utf8"),
    );
    assert.ok(
      typeof handoff?.console_token === "string" && handoff.console_token.trim().length > 0,
      "Expected non-empty console_token in workbench-handoff.json",
    );
    const launchUrlRaw = readFileSync(join(home, "url"), "utf8").trim();
    const launchUrl = new URL(launchUrlRaw);
    assert.equal(launchUrl.origin, origin);
    assert.equal(launchUrl.pathname, "/workbench/");
    const ticket = launchUrl.hash.slice(1);
    assert.ok(/^[a-f0-9]{64}$/.test(ticket), "Expected a 64-hex one-time launch ticket");

    cdp = await launchHeadlessChrome(chromeBin);
    await cdp.send("Page.navigate", { url: launchUrlRaw });

    await cdp.waitFor(
      `/^\\/workbench\\/[a-f0-9]{64}\\/$/.test(window.location.pathname) && Boolean(document.querySelector(".tour-layer[open]"))`,
      "ticket redemption redirect and spotlight render",
    );

    const pagePath = await cdp.evaluate("window.location.pathname");
    assert.match(pagePath, /^\/workbench\/[a-f0-9]{64}\/$/);

    assert.ok(await cdp.evaluate('location.hash === ""'), "Launch ticket must be scrubbed from the URL");
    assert.ok(await cdp.evaluate('document.cookie === ""'), "Session cookie must not be readable by JS");

    const { cookies } = await cdp.send("Network.getCookies", { urls: [`${origin}${pagePath}`] });
    const uepCookie = cookies.find((c) => c.name === "uep");
    assert.ok(uepCookie, "Expected HttpOnly 'uep' session cookie in browser cookie jar");
    assert.equal(uepCookie.httpOnly, true, "Session cookie must be HttpOnly");
    assert.equal(uepCookie.sameSite, "Strict", "Session cookie must be SameSite=Strict");
    assert.equal(
      uepCookie.path,
      pagePath,
      "Session cookie path must be scoped to the redeemed workbench page path",
    );
    assert.ok(
      typeof uepCookie.value === "string" && /^[a-f0-9]{64}$/.test(uepCookie.value),
      "Expected a 64-hex session cookie value",
    );

    const clientExposure = await cdp.evaluate(`JSON.stringify({
      html: document.documentElement.innerHTML,
      localStorage: JSON.stringify(localStorage),
      sessionStorage: JSON.stringify(sessionStorage),
      href: window.location.href
    })`);
    const secretEntries = [
      ["console_token", handoff.console_token],
      ["control_token", handoff.control_token],
      ["ingest_token", handoff.ingest_token],
      ["launch ticket", ticket],
      ["session cookie value", uepCookie.value],
    ].filter(([, val]) => typeof val === "string" && val.length > 0);
    for (const [label, secretVal] of secretEntries) {
      assert.equal(
        clientExposure.includes(secretVal),
        false,
        `Sensitive ${label} must never be exposed in browser DOM, URL, localStorage, or sessionStorage`,
      );
    }
    assert.equal(
      /console_token|control_token|ingest_token/.test(clientExposure),
      false,
      "Token field names must not leak to browser DOM, localStorage, or sessionStorage",
    );

    const replayRes = await fetch(`${origin}/workbench/redeem`, {
      method: "POST",
      headers: { origin, "x-uep-ticket": ticket },
    });
    assert.equal(replayRes.status, 403, "Replaying a consumed launch ticket must return 403");

    const unauthRes = await fetch(`${origin}${pagePath}api/main/workbench/state`);
    assert.equal(unauthRes.status, 401, "Unauthenticated workbench API request must return 401");

    const selectionUrl = `${origin}${pagePath}api/main/workbench/selection`;
    const selectionPayload = { selected_source_id: null, selected_exp_id: null };
    const selectionBody = JSON.stringify(selectionPayload);
    const cookieHeader = `uep=${uepCookie.value}`;

    const csrfRes = await fetch(selectionUrl, {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: selectionBody,
    });
    assert.equal(csrfRes.status, 403, "Cross-origin POST with valid cookie must be rejected (403)");

    const sameOriginRes = await fetch(selectionUrl, {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        origin,
        "content-type": "application/json",
      },
      body: selectionBody,
    });
    assert.equal(
      sameOriginRes.status,
      200,
      "Same-origin POST with same payload and valid cookie must succeed (200)",
    );
    assert.deepEqual(
      await sameOriginRes.json(),
      { ok: true, selection: selectionPayload },
      "Same-origin selection POST must return updated selection payload",
    );

    await checkSpotlight(cdp, "agent");
    assert.ok(await cdp.evaluate('document.activeElement.matches(".tour-next")'), "Focus the first Next button");
    await pressTourKey(cdp, "ArrowRight", 39);
    await checkSpotlight(cdp, "skill");
    assert.equal(await cdp.evaluate('document.querySelector(".tour-ring button")'), null, "Locked nodes stay locked");
    await cdp.clickButton(".tour-prev", "previous tour step");
    for (const node of tourNodes) {
      await checkSpotlight(cdp, node);
      if (node !== "delivery") await cdp.clickButton(".tour-next", "next tour step", "下一步");
    }
    await cdp.clickButton(".tour-manual", "open user manual");
    await cdp.waitFor(`Boolean(document.querySelector(".guide-page[open]"))`, "user manual");
    const guideInfo = await cdp.evaluate(`(() => {
      const manual = document.querySelector(".guide-page");
      const rect = manual.getBoundingClientRect();
      return {
        inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1,
        width: rect.width, height: rect.height,
        steps: Array.from(manual.querySelectorAll(".guide-step h2"), el => el.textContent.trim())
      };
    })()`);
    assert.ok(guideInfo.width > 200 && guideInfo.height > 100 && guideInfo.inViewport, "Manual must fit in the viewport");
    assert.deepEqual(guideInfo.steps, ["连接环境", "准备实验", "自动进化", "验证与应用"]);
    await cdp.clickButton(".guide-page .page-path button", "return to the previous tour step", "返回引导");
    await checkSpotlight(cdp, "delivery");
    await cdp.clickButton(".tour-manual", "read manual again");
    await cdp.clickButton(".guide-locate", "locate preparation", "在画布上查看准备实验");
    await checkSpotlight(cdp, "skill");
    assert.equal(await cdp.evaluate('localStorage.getItem("uep-workbench-guide-v1")'), null, "Reading must not dismiss the guide");
    await cdp.clickButton(".tour-skip", "guide dismissal button", "跳过");
    await cdp.waitFor(
      `!document.querySelector(".tour-layer, .guide-page") && localStorage.getItem("uep-workbench-guide-v1") === "1"`,
      "guide dismissal and localStorage persistence",
    );

    const boardInfo = await cdp.evaluate(`(() => {
      const board = document.getElementById("board");
      if (!board) return null;
      const rect = board.getBoundingClientRect();
      const nodes = Array.from(board.querySelectorAll(".node[data-node]")).map(n => n.getAttribute("data-node"));
      return { width: rect.width, height: rect.height, nodes };
    })()`);
    assert.ok(boardInfo && boardInfo.width > 200 && boardInfo.height > 150, "#board must be visible");
    assert.ok(boardInfo.nodes.includes("agent") && boardInfo.nodes.includes("engine"), "Canvas nodes must render");

    await cdp.send("Page.reload");
    await cdp.waitFor(
      `performance.getEntriesByType("navigation")[0]?.type === "reload" &&
        document.readyState === "complete" && document.querySelectorAll("#board .node[data-node]").length >= 4`,
      "fresh document and board render after reload",
    );
    const guideAfterReload = await cdp.evaluate(`document.querySelector(".tour-layer, .guide-page") !== null`);
    assert.equal(guideAfterReload, false, "Guide must remain dismissed after reload");

    const reopenTour = () => cdp.clickButton("button.foot-btn, button[aria-label='新手引导']", "sidebar guide button", "新手引导");
    await cdp.clickButton("#controls [aria-label='放大']", "zoom control");
    const zoom = await cdp.waitFor(`document.querySelector("#zoom").textContent !== "100%" && document.querySelector("#zoom").textContent`, "user zoom");
    await reopenTour();
    await checkSpotlight(cdp, "agent");
    assert.equal(await cdp.evaluate('document.querySelector("#zoom").textContent'), "100%");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.waitFor(`document.querySelector("#board")?.classList.contains("tall")`, "portrait layout");
    for (const node of tourNodes) {
      await checkSpotlight(cdp, node);
      if (node !== "delivery") await cdp.clickButton(".tour-next", "next portrait tour step");
    }
    await cdp.send("Emulation.setEmulatedMedia", { features: [
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-color-scheme", value: "dark" },
    ] });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 568, height: 320, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.waitFor(`document.querySelector('#app[data-motion="quiet"]') &&
      getComputedStyle(document.querySelector(".tour-ring")).transitionDuration === "0s"`, "reduced motion");
    await cdp.clickButton(".tour-dot:nth-child(2)", "jump to the second step");
    await checkSpotlight(cdp, "skill");
    await pressTourKey(cdp, "ArrowLeft", 37);
    await checkSpotlight(cdp, "agent");
    await pressTourKey(cdp, "Escape", 27);
    await cdp.waitFor(`!document.querySelector(".tour-layer")`, "escape from spotlight");
    assert.equal(await cdp.evaluate('document.querySelector("#zoom").textContent'), zoom, "Tour must restore zoom");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    await reopenTour();
    await checkSpotlight(cdp, "agent");
    await cdp.clickButton(".tour-ring button", "highlighted Agent action");
    await cdp.waitFor(`!document.querySelector(".tour-layer") &&
      document.querySelector(".skill-picker .primary")?.textContent.includes("连接")`, "fixture source scan");
    await cdp.clickButton(".skill-picker .primary", "connect selected fixture");
    await cdp.clickButton(".skill-picker .picker-row", "choose a fixture Skill");
    await cdp.waitFor(`!document.querySelector(".panel-backdrop")`, "back to canvas after Skill selection");
    await reopenTour();
    await checkSpotlight(cdp, "sessions");
    await cdp.clickButton(".tour-close", "close resumed guide");
    await cdp.waitFor(`!document.querySelector(".tour-layer")`, "resume dismissal");

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
    assert.deepEqual(
      cdp.badResponses,
      [],
      `Unexpected HTTP 4xx/5xx responses in browser: ${JSON.stringify(cdp.badResponses)}`,
    );

    console.log(
      `check-browser: verified workbench ticket redemption, HttpOnly/SameSite/CSRF security boundaries, and DOM interactions at ${origin}`,
    );
  } finally {
    if (cdp) await cdp.close();
    try {
      runCli("down");
    } catch {}
    if (!existsSync(join(home, ".penguin", "rsi-server", "server.lock"))) {
      rmSync(home, { recursive: true, force: true });
    }
  }
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export async function checkLandingBrowser({
  chromeBin,
  noBuild,
  landingDir = path.join(repoRoot, "landing"),
  timeoutMs = 15_000,
}) {
  const distDir = path.join(landingDir, "dist");
  const existingIndex = existsSync(path.join(distDir, "index.html"))
    ? readFileSync(path.join(distDir, "index.html"), "utf8")
    : "";
  const basePath =
    noBuild && existingIndex && !existingIndex.includes("/universal-evolution-protocol/")
      ? "/"
      : process.env.BASE_PATH || "/universal-evolution-protocol/";

  if (!noBuild) {
    if (!existsSync(path.join(landingDir, "node_modules"))) {
      throw new Error(
        "landing/node_modules is not installed. Run 'pnpm --dir landing install --ignore-workspace' first.",
      );
    }
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const res = spawnSync(pnpmCmd, ["build"], {
      cwd: landingDir,
      env: { ...process.env, BASE_PATH: basePath },
      stdio: "inherit",
    });
    if (res.status !== 0) {
      throw new Error(`landing build failed with exit code ${res.status}`);
    }
    copyFileSync(path.join(distDir, "index.html"), path.join(distDir, "404.html"));
  } else if (!existsSync(path.join(distDir, "index.html"))) {
    throw new Error("landing/dist/index.html missing under --no-build.");
  }

  const resolvedDistDir = path.resolve(distDir);
  const spaFallbackRoutes = new Set(["", "index.html", "rsi-api", "rsi-api/"]);
  const server = createHttpServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }
    if (!url.pathname.startsWith(basePath)) {
      res.writeHead(404).end("Not found");
      return;
    }
    let decodedRel;
    try {
      decodedRel = decodeURIComponent(url.pathname.slice(basePath.length));
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }
    if (decodedRel.includes("\0")) {
      res.writeHead(400).end("Bad request");
      return;
    }
    const rel = decodedRel.replace(/^\/+/, "") || "index.html";
    let filePath = path.resolve(resolvedDistDir, rel);
    const relToDist = path.relative(resolvedDistDir, filePath);
    if (relToDist.startsWith("..") || path.isAbsolute(relToDist)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      if (!spaFallbackRoutes.has(decodedRel.replace(/^\/+/, ""))) {
        res.writeHead(404).end("Not found");
        return;
      }
      const fallback404 = path.join(resolvedDistDir, "404.html");
      filePath = existsSync(fallback404) ? fallback404 : path.join(resolvedDistDir, "index.html");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
    res.end(readFileSync(filePath));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}${basePath}`;

  let cdp = null;
  try {
    cdp = await launchHeadlessChrome(chromeBin);
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(
      `Boolean(document.querySelector("#root main h1, #root main section"))`,
      "landing home render",
      timeoutMs,
    );

    const fits = `document.documentElement.scrollWidth <= innerWidth`;
    const mobile = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
    const desktop = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
    const resize = async metrics => {
      await cdp.send("Emulation.setDeviceMetricsOverride", metrics);
      await cdp.waitFor(`innerWidth === ${metrics.width}`, `viewport width ${metrics.width}`, timeoutMs);
      assert.ok(await cdp.evaluate(fits), `Landing overflows at ${metrics.width}px`);
    };
    await resize(desktop);
    await resize(mobile);
    await resize(desktop);
    await cdp.send("Page.navigate", { url: `${baseUrl}rsi-api` });
    const detail = (id, route) => `location.pathname === ${JSON.stringify(basePath + "rsi-api")} &&
      document.querySelector("#contract article")?.checkVisibility({ visibilityProperty: true }) &&
      document.querySelector("#contract article h3")?.innerText.trim() === ${JSON.stringify(id)} &&
      document.querySelector("#contract article").innerText.includes(${JSON.stringify(route)})`;
    const info = detail("harness.info", "GET /v1/info");
    await cdp.waitFor(info, "landing /rsi-api route and visible contract documentation", timeoutMs);
    await cdp.clickButton("#contract button", "traces.list button", "traces.list");
    await cdp.waitFor(detail("traces.list", "GET /v1/traces"), "landing /rsi-api contract interaction", timeoutMs);
    await resize(mobile);
    await cdp.controlPoint("#contract select", "mobile contract selector");
    // Use the native select's keyboard behavior without opening an OS-specific picker.
    await cdp.evaluate('document.querySelector("#contract select").focus({ preventScroll: true })');
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.send("Input.dispatchKeyEvent", { type, key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
    }
    await cdp.waitFor(info, "mobile contract selection", timeoutMs);

    assert.deepEqual(cdp.pageErrors, [], `Landing page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(
      cdp.consoleErrors,
      [],
      `Landing console errors: ${cdp.consoleErrors.join("; ")}`,
    );
    assert.deepEqual(
      cdp.badResponses,
      [],
      `Landing bad HTTP responses: ${JSON.stringify(cdp.badResponses)}`,
    );
    console.log(`check-browser: verified landing desktop/mobile layout and SPA routing at ${baseUrl}`);
  } finally {
    if (cdp) await cdp.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  if (process.platform === "win32") {
    throw new Error("Browser checks require a POSIX launcher. Run on Linux, macOS or WSL.");
  }
  const args = new Set(process.argv.slice(2));
  for (const arg of args) {
    if (arg !== "--no-build" && arg !== "--landing") throw new Error(`Unknown browser option: ${arg}`);
  }
  const noBuild = args.has("--no-build");
  const landing = args.has("--landing");
  const chromeBin = findChromeBinary();

  if (landing) {
    await checkLandingBrowser({ chromeBin, noBuild });
  } else {
    await checkWorkbenchBrowser({ chromeBin, noBuild });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`check-browser: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
