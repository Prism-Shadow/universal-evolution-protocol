import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the GitHub release manifest uses the plugin index fields and the packed bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uep manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = JSON.parse(readFileSync("plugins/rsi-experiment-workbench/package.json", "utf8"));
  const file = `penguinharness-rsi-experiment-workbench-${pkg.version}.tgz`;
  const tarball = join(dir, file);
  const bytes = Buffer.from([0x1f, 0x8b, 0x00, 0xff]);
  writeFileSync(tarball, bytes);
  const render = (...args) => execFileSync(process.execPath, [
    "scripts/render-plugin-index-manifest.mjs", "--tarball", tarball, ...args,
  ], { encoding: "utf8", stdio: "pipe" });

  const tag = `v${pkg.version}`;
  const repo = "https://github.com/Prism-Shadow/universal-evolution-protocol";
  const manifest = render("--tag", tag);
  assert.equal(render(), manifest);
  // The index rejects unknown fields. All package metadata must precede [[channels]].
  assert.deepEqual(manifest.split(/\r?\n/).filter(line => line && !line.startsWith("#")), [
    `name = "${pkg.name}"`,
    `version = "${pkg.version}"`,
    `description = ${JSON.stringify(pkg.description)}`,
    `authors = ["${pkg.author.name} <${pkg.author.url}>"]`,
    `license = "${pkg.license}"`,
    `homepage = "${repo}/tree/${tag}/${pkg.repository.directory}"`,
    `repository = "${repo}"`,
    'categories = ["rsi"]',
    'owners = ["Chasen-Liao"]',
    `integrity = "sha512-${createHash("sha512").update(bytes).digest("base64")}"`,
    "[[channels]]",
    'kind = "github"',
    `url = "${repo}/releases/download/${tag}/${file}"`,
  ]);
  assert.throws(() => render("--tag", "v0.0.0"), /must match/);
  assert.throws(() => render("--tag", tag + "-preview"), /must match/);
});
