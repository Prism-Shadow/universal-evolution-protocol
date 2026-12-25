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
    stdio: ["ignore", "pipe", "pipe"],
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrBuf}`));
    }, 15_000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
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
    const res = await fetch(`${debugOrigin}/json/list`);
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
    proc.kill("SIGKILL");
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
      const val = await evaluate(predicateExpr);
      if (val) return val;
      await delay(100);
    }
    const loc = await evaluate("window.location.href").catch(() => "unknown");
    const htmlLen = await evaluate("document.documentElement?.innerHTML?.length ?? 0").catch(
      () => 0,
    );
    throw new Error(
      `Timed out waiting for ${label} at ${loc} (htmlLen=${htmlLen}, pageErrors=${JSON.stringify(
        pageErrors,
      )}, consoleErrors=${JSON.stringify(consoleErrors)})`,
    );
  }

  async function close() {
    try {
      ws.close();
    } catch {}
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await Promise.race([once(proc, "exit"), delay(2_000)]);
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
    rmSync(profileDir, { recursive: true, force: true });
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
    waitFor,
    close,
    pageErrors,
    consoleErrors,
    badResponses,
  };
}

function ensureWorkbenchBuild(noBuild) {
  const required = [
    path.join(repoRoot, "packages/rsi-stack/dist/bin.js"),
    path.join(repoRoot, "packages/rsi-server/dist/bin.js"),
    path.join(repoRoot, "packages/rsi-adapter/dist/bin.js"),
    path.join(repoRoot, "packages/rsi-workbench/dist/desktop.js"),
    path.join(repoRoot, "packages/rsi-workbench/dist/desktop.css"),
  ];
  const allExist = required.every((f) => existsSync(f));
  if (noBuild) {
    if (!allExist) {
      throw new Error("Build artifacts missing under --no-build. Run 'pnpm build' first.");
    }
    return;
  }
  if (!allExist) {
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const res = spawnSync(pnpmCmd, ["build"], { cwd: repoRoot, stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error(`pnpm build failed with exit code ${res.status}`);
    }
  }
}

async function checkWorkbenchBrowser({ chromeBin, noBuild }) {
  ensureWorkbenchBuild(noBuild);

  const home = realpathSync(mkdtempSync(join(tmpdir(), "uep-browser-")));
  const cwd = join(home, "project");
  const profileDir = join(home, "chrome-profile");
  mkdirSync(profileDir, { recursive: true });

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
    const launchUrlRaw = readFileSync(join(home, "url"), "utf8").trim();
    const launchUrl = new URL(launchUrlRaw);
    assert.equal(launchUrl.origin, origin);
    assert.equal(launchUrl.pathname, "/workbench/");
    const ticket = launchUrl.hash.slice(1);
    assert.match(ticket, /^[a-f0-9]{64}$/, "Expected a 64-hex one-time launch ticket");

    cdp = await launchHeadlessChrome(chromeBin);
    await cdp.send("Page.navigate", { url: launchUrlRaw });

    await cdp.waitFor(
      `/^\\/workbench\\/[a-f0-9]{64}\\/$/.test(window.location.pathname) && Boolean(document.querySelector(".modal-guide"))`,
      "ticket redemption redirect and .modal-guide render",
    );

    const pagePath = await cdp.evaluate("window.location.pathname");
    assert.match(pagePath, /^\/workbench\/[a-f0-9]{64}\/$/);

    const browserHash = await cdp.evaluate("window.location.hash");
    assert.equal(browserHash, "", "One-time launch ticket must be scrubbed from window.location.hash");

    const jsCookies = await cdp.evaluate("document.cookie");
    assert.equal(jsCookies, "", "HttpOnly session cookie must not be readable via document.cookie");

    const { cookies } = await cdp.send("Network.getCookies", { urls: [`${origin}${pagePath}`] });
    const uepCookie = cookies.find((c) => c.name === "uep");
    assert.ok(uepCookie, "Expected HttpOnly 'uep' session cookie in browser cookie jar");
    assert.equal(uepCookie.httpOnly, true, "Session cookie must be HttpOnly");
    assert.equal(uepCookie.sameSite, "Strict", "Session cookie must be SameSite=Strict");

    const clientExposure = await cdp.evaluate(`JSON.stringify({
      html: document.documentElement.innerHTML,
      storage: JSON.stringify(localStorage),
      href: window.location.href
    })`);
    for (const secretVal of [
      handoff.console_token,
      handoff.control_token,
      handoff.ingest_token,
    ].filter(Boolean)) {
      assert.ok(
        !clientExposure.includes(secretVal),
        "Handoff bearer token must never be exposed in browser DOM, URL, or localStorage",
      );
    }
    assert.ok(
      !/console_token|control_token|ingest_token/.test(clientExposure),
      "Token field names must not leak to browser DOM or localStorage",
    );

    const replayRes = await fetch(`${origin}/workbench/redeem`, {
      method: "POST",
      headers: { origin, "x-uep-ticket": ticket },
    });
    assert.equal(replayRes.status, 403, "Replaying a consumed launch ticket must return 403");

    const unauthRes = await fetch(`${origin}${pagePath}api/main/workbench/state`);
    assert.equal(unauthRes.status, 401, "Unauthenticated workbench API request must return 401");

    const csrfRes = await fetch(`${origin}${pagePath}api/main/workbench/selection`, {
      method: "POST",
      headers: {
        cookie: `uep=${uepCookie.value}`,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ selected_source_id: null, selected_exp_id: null }),
    });
    assert.equal(csrfRes.status, 403, "Cross-origin POST with valid cookie must be rejected (403)");

    const guideInfo = await cdp.evaluate(`(() => {
      const modal = document.querySelector(".modal-guide");
      if (!modal) return null;
      const dialog = modal.closest(".modal-card") || modal;
      const rect = dialog.getBoundingClientRect();
      const steps = Array.from(modal.querySelectorAll(".guide-step strong")).map(el => el.textContent.trim());
      return {
        width: rect.width,
        height: rect.height,
        inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1,
        steps
      };
    })()`);
    assert.ok(guideInfo, "Expected .modal-guide to be present");
    assert.ok(guideInfo.width > 200 && guideInfo.height > 100, "Guide modal must have non-zero layout box");
    assert.equal(guideInfo.inViewport, true, "Guide modal must fit inside the viewport");
    assert.deepEqual(guideInfo.steps, ["连接环境", "准备实验", "自动进化", "验证与应用"]);

    await cdp.evaluate(`document.querySelector(".modal-guide button.top-btn").click()`);
    await cdp.waitFor(
      `document.querySelector(".modal-guide") === null && localStorage.getItem("uep-workbench-guide-v1") === "1"`,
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
      `Boolean(document.getElementById("board")) && document.querySelectorAll(".node[data-node]").length >= 4`,
      "board render after reload",
    );
    const guideAfterReload = await cdp.evaluate(`document.querySelector(".modal-guide") !== null`);
    assert.equal(guideAfterReload, false, "Guide must remain dismissed after reload");

    await cdp.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll("button.foot-btn, button[aria-label='新手引导']"));
      const guideBtn = btns.find(b => b.textContent.includes("新手引导") || b.getAttribute("aria-label") === "新手引导");
      if (!guideBtn) throw new Error("Missing sidebar guide button");
      guideBtn.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector(".modal-guide"))`, "guide reopen from sidebar");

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

async function checkLandingBrowser({ chromeBin, noBuild }) {
  const landingDir = path.join(repoRoot, "landing");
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

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith(basePath)) {
      res.writeHead(404).end("Not found");
      return;
    }
    const rel = decodeURIComponent(url.pathname.slice(basePath.length)) || "index.html";
    let filePath = path.join(distDir, rel);
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      const fallback404 = path.join(distDir, "404.html");
      filePath = existsSync(fallback404) ? fallback404 : path.join(distDir, "index.html");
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
      `Boolean(document.getElementById("root")?.children?.length) && document.body.innerText.trim().length > 80`,
      "landing home render",
    );

    const desktopOverflow = await cdp.evaluate(
      `document.documentElement.scrollWidth <= window.innerWidth`,
    );
    assert.equal(desktopOverflow, true, "Landing desktop viewport must not overflow horizontally");

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await delay(150);
    const mobileOverflow = await cdp.evaluate(
      `document.documentElement.scrollWidth <= window.innerWidth`,
    );
    assert.equal(mobileOverflow, true, "Landing mobile viewport must not overflow horizontally");

    await cdp.send("Page.navigate", { url: `${baseUrl}rsi-api` });
    await cdp.waitFor(
      `window.location.pathname.endsWith("/rsi-api") && document.body.innerText.trim().length > 80`,
      "landing /rsi-api route render",
    );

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
    console.log("check-browser: skipped on Windows (requires POSIX launcher shim)");
    return;
  }
  const args = new Set(process.argv.slice(2));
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
