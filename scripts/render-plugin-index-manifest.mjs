#!/usr/bin/env node
/**
 * Render a penguin-harness-plugins index manifest for a packed plugin tarball.
 * Usage: node scripts/render-plugin-index-manifest.mjs --tarball path.tgz [--tag vX.Y.Z] [--out file]
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_REPO = "Prism-Shadow/universal-evolution-protocol";
const PLUGIN_PKG_DIR = path.join(REPO_ROOT, "plugins", "rsi-experiment-workbench");
const PLUGIN_PKG_JSON = path.join(PLUGIN_PKG_DIR, "package.json");

function printHelp() {
  process.stdout.write(`render-plugin-index-manifest — TOML manifest for PenguinHarness plugin index

Options:
  --tarball <path>   Path to npm pack tarball (required)
  --tag <vX.Y.Z>     Release tag for download URL (default v<package.json version>)
  --repo <owner/name>  GitHub repository (default ${DEFAULT_REPO})
  --out <path>       Write manifest to file (default: stdout)
  --help             Show this help
`);
}

function parseArgs(argv) {
  const opts = { repo: DEFAULT_REPO };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--tarball") {
      opts.tarball = argv[++i];
      continue;
    }
    if (arg === "--tag") {
      opts.tag = argv[++i];
      continue;
    }
    if (arg === "--repo") {
      opts.repo = argv[++i];
      continue;
    }
    if (arg === "--out") {
      opts.out = argv[++i];
      continue;
    }
    process.stderr.write(`unknown argument: ${arg}\n`);
    process.exit(2);
  }
  return opts;
}

function escapeTomlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sha512Sri(filePath) {
  const digest = fs.readFileSync(filePath);
  const b64 = createHash("sha512").update(digest).digest("base64");
  return `sha512-${b64}`;
}

function repositoryUrl(pkg) {
  const url = pkg.repository?.url ?? "";
  const stripped = url.replace(/^git\+/, "").replace(/\.git$/, "");
  if (stripped.startsWith("https://")) return stripped;
  return `https://github.com/${DEFAULT_REPO}`;
}

function homepageUrl(pkg, tag) {
  if (typeof pkg.homepage === "string" && pkg.homepage.trim()) {
    return pkg.homepage.trim();
  }
  const base = repositoryUrl(pkg);
  const directory = pkg.repository?.directory;
  if (directory) {
    return `${base}/tree/${tag}/${directory}`;
  }
  return base;
}

function authorLine(pkg) {
  const name = pkg.author?.name ?? "Prism-Shadow";
  const url = pkg.author?.url;
  if (url) return `${name} <${url}>`;
  return name;
}

function indexTargetPath(name, version) {
  return `index/@penguinharness/rs/i-/rsi-experiment-workbench/${version}/manifest.toml`;
}

function renderManifest({ pkg, tag, repo, tarballPath, integrity }) {
  const version = pkg.version;
  const tarballBase = path.basename(tarballPath);
  const tarballUrl = `https://github.com/${repo}/releases/download/${tag}/${tarballBase}`;
  const target = indexTargetPath(pkg.name, version);
  const repoUrl = repositoryUrl(pkg);
  const home = homepageUrl(pkg, tag);
  const description = (pkg.description ?? "").replace(/\s+/g, " ").trim();

  const lines = [
    `# Target path in Prism-Shadow/penguin-harness-plugins: ${target}`,
    "",
    `name = ${escapeTomlString(pkg.name)}`,
    `version = ${escapeTomlString(version)}`,
    `description = ${escapeTomlString(description)}`,
    `authors = [${escapeTomlString(authorLine(pkg))}]`,
    `license = ${escapeTomlString(pkg.license ?? "Apache-2.0")}`,
    `homepage = ${escapeTomlString(home)}`,
    `repository = ${escapeTomlString(repoUrl)}`,
    'categories = ["rsi"]',
    'owners = ["Chasen-Liao"]',
    `integrity = ${escapeTomlString(integrity)}`,
    "",
    "[[channels]]",
    'kind = "github"',
    `url = ${escapeTomlString(tarballUrl)}`,
    "",
  ];
  return `${lines.join("\n")}`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.tarball) {
    process.stderr.write("--tarball is required\n");
    printHelp();
    process.exit(2);
  }
  const tarballPath = path.resolve(opts.tarball);
  if (!fs.existsSync(tarballPath)) {
    process.stderr.write(`tarball not found: ${tarballPath}\n`);
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(PLUGIN_PKG_JSON, "utf8"));
  const version = pkg.version;
  const tag = opts.tag ?? `v${version}`;
  if (tag !== `v${version}` || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    process.stderr.write(`tag must match plugin version v${version} (got ${tag})\n`);
    process.exit(2);
  }
  const integrity = sha512Sri(tarballPath);
  const body = renderManifest({
    pkg,
    tag,
    repo: opts.repo,
    tarballPath,
    integrity,
  });
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, body, "utf8");
  } else {
    process.stdout.write(body);
  }
}

main();
