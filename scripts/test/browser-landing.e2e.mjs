import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkLandingBrowser, findChromeBinary } from "../check-browser.mjs";

const chromeBin = findChromeBinary();

function makeTempLandingDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "uep-landing-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "dist"), { recursive: true });
  return dir;
}

const VALID_INTERACTIVE_RSI_API_HTML = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<div id="root">
  <main>
    <section id="architecture"><h2>Architecture</h2></section>
    <section id="contract">
      <h2>Contract</h2>
      <select><option>harness.info</option><option>traces.list</option></select>
      <button type="button" id="btn-list">traces.list</button>
      <article id="detail">
        <h3>harness.info</h3>
        <span>GET /v1/info</span>
      </article>
    </section>
    <section id="quickstart"><h2>Quickstart</h2></section>
    <section id="read-on"><h2>Read on</h2></section>
  </main>
</div>
<script>
  const detail = document.getElementById("detail");
  const info = detail.innerHTML;
  document.querySelector("select").onchange = event => {
    if (event.isTrusted && event.target.value === "harness.info") { detail.innerHTML = info; }
  };
  document.getElementById("btn-list").addEventListener("click", event => {
    if (!event.isTrusted) return;
    document.querySelector("select").value = "traces.list";
    document.getElementById("detail").innerHTML = "<h3>traces.list</h3><span>GET /v1/traces</span>";
  });
</script>`;

function checkPage(t, html, base = "/") {
  const landingDir = makeTempLandingDir(t);
  const page = `<!doctype html><base href="${base}"><meta name="viewport" content="width=device-width">${html}`;
  for (const name of ["index.html", "404.html"]) writeFileSync(join(landingDir, "dist", name), page);
  return checkLandingBrowser({ chromeBin, noBuild: true, landingDir, timeoutMs: 2_000 });
}

test("a placeholder at /rsi-api is not documentation", async t => {
  const html = `<div id="root"><main><h1>Home</h1><p>${"Placeholder ".repeat(10)}</p></main></div>`;
  await assert.rejects(checkPage(t, html), /waiting for landing \/rsi-api route/);
});

test("a visible contract button must change the operation details", async t => {
  const inert = VALID_INTERACTIVE_RSI_API_HTML.split("<script>")[0];
  await assert.rejects(checkPage(t, inert), /waiting for landing \/rsi-api contract interaction/);
});

test("an inert mobile selector cannot pass on the desktop result", async t => {
  const inert = VALID_INTERACTIVE_RSI_API_HTML.replace("detail.innerHTML = info;", "");
  await assert.rejects(checkPage(t, inert), /waiting for mobile contract selection/);
});

for (const [device, media] of [["desktop", "all"], ["mobile", "(max-width: 500px)"]]) {
  test(`a full-screen overlay blocking ${device} input must fail`, async t => {
    const html = VALID_INTERACTIVE_RSI_API_HTML + `
      <style>@media ${media} { .overlay { position: fixed; inset: 0; z-index: 100; background: white } }</style>
      <div class="overlay"></div>`;
    await assert.rejects(checkPage(t, html), /obscured/);
  });
}

for (const [url, status] of [["missing-asset.png", 404], ["%E0%A4%A", 400]]) {
  test(`bad asset ${url} reports HTTP ${status} instead of SPA fallback`, async t => {
    const html = VALID_INTERACTIVE_RSI_API_HTML.replace("</main>", `<img src="${url}"></main>`);
    await assert.rejects(checkPage(t, html), new RegExp(`Landing bad HTTP responses:.*${status}`));
  });
}

for (const base of ["/", "/universal-evolution-protocol/"]) {
  test(`interactive API documentation works under ${base}`, async t => {
    await checkPage(t, VALID_INTERACTIVE_RSI_API_HTML, base);
  });
}
