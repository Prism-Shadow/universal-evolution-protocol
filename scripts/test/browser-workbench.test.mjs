import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { delimiter, join } from "node:path";
import test from "node:test";
import { ensureWorkbenchBuild } from "../check-browser.mjs";

const REQUIRED_ARTIFACTS = [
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

test("default browser check rejects a failed rebuild even with existing artifacts", {
  skip: process.platform === "win32" && "Requires the POSIX browser launcher",
}, (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "uep-wb-build-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  for (const rel of REQUIRED_ARTIFACTS) {
    const full = join(rootDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "// artifact\n");
  }

  const binDir = join(rootDir, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const pnpmShim = join(binDir, "pnpm");
  writeFileSync(pnpmShim, "#!/bin/sh\nexit 37\n");
  chmodSync(pnpmShim, 0o700);
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}` };

  assert.throws(
    () => ensureWorkbenchBuild(false, { rootDir, env }),
    /pnpm build failed with exit code 37/,
  );

  ensureWorkbenchBuild(true, { rootDir, env });

  rmSync(join(rootDir, "packages/rsi-server/dist/browser/desktop.js"));
  assert.throws(
    () => ensureWorkbenchBuild(true, { rootDir, env }),
    /packages\/rsi-server\/dist\/browser\/desktop\.js/,
  );
});
