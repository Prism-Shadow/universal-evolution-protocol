#!/usr/bin/env node
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(repoRoot, "plugins", "rsi-experiment-workbench");

function fail(message) {
  console.error(`pack-check: ${message}`);
  process.exitCode = 1;
  throw new Error(message);
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    fail(`${filePath}: ${err instanceof Error ? err.message : err}`);
  }
}

function checkPackageJson() {
  const pkg = readJson(path.join(pluginDir, "package.json"));
  const deps = pkg.dependencies ?? {};
  if (Object.keys(deps).length > 0) {
    fail("package.json must have zero runtime dependencies");
  }
  if (typeof pkg.main !== "string" || !pkg.main.startsWith("./")) {
    fail("package.json main must be a relative path");
  }
  if (typeof pkg.exports !== "object" || pkg.exports === null) {
    fail("package.json exports must be an object");
  }
  const dotExport = pkg.exports["."];
  if (dotExport === undefined || typeof dotExport.import !== "string") {
    fail('package.json exports["."].import is required');
  }
}

const IFACE_KEYS = [
  "PluginLibraryModule.cards",
  "PluginLibraryModule.skills",
  "PluginLibraryModule.workbenches",
  "PluginConfigProvider.groups",
  "PluginCliCommandsProvider.commands",
  "HttpModule.routes",
  "PluginConfigPage.status",
];

const VALID_CONFIG_PROP_TYPES = new Set([
  "boolean",
  "enum",
  "list",
  "number",
  "secret",
  "string",
  "table",
]);

function checkIfaceJson() {
  const doc = readJson(path.join(pluginDir, "ifaces.json"));
  const modules = doc.modules ?? {};
  const found = new Set();
  for (const mod of Object.values(modules)) {
    const contributes = mod.contributes ?? {};
    for (const key of IFACE_KEYS) {
      if (Array.isArray(contributes[key]) && contributes[key].length > 0) {
        found.add(key);
      }
    }
    const groups = contributes["PluginConfigProvider.groups"];
    if (Array.isArray(groups)) {
      for (const group of groups) {
        for (const [propName, prop] of Object.entries(group.properties ?? {})) {
          if (!VALID_CONFIG_PROP_TYPES.has(prop?.type)) {
            fail(
              `ifaces.json group '${group.id}' property '${propName}' has invalid type '${prop?.type}'`,
            );
          }
          if (prop.type === "enum" && (!Array.isArray(prop.options) || prop.options.length === 0)) {
            fail(`ifaces.json group '${group.id}' enum '${propName}' must define non-empty options`);
          }
        }
      }
    }
  }
  for (const key of IFACE_KEYS) {
    if (!found.has(key)) fail(`ifaces.json missing contribution ${key}`);
  }
}

function checkSkillVersion() {
  const skillPath = path.join(pluginDir, "skills", "rsi-workbench", "SKILL.md");
  const text = readFileSync(skillPath, "utf8");
  const match = text.match(/^version:\s*(\S+)/m);
  if (!match) fail("SKILL.md missing version frontmatter");
  if (!/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(match[1])) {
    fail(`SKILL.md version must match YYYY.MM.DD.N, got ${match[1]}`);
  }
  const modules = Object.values(readJson(path.join(pluginDir, "ifaces.json")).modules);
  const commands = new Set(modules.flatMap((mod) =>
    (mod.contributes?.["PluginCliCommandsProvider.commands"] ?? []).map((cmd) => cmd.key)));
  for (const [, key] of text.matchAll(/\bpenguin exec (rsi\.[\w.]+)/g)) {
    if (!commands.has(key)) fail("Unknown Workbench Skill command " + key);
  }
  const skills = modules.flatMap((mod) => mod.contributes?.["PluginLibraryModule.skills"] ?? []);
  const registration = skills.find((s) => s.path === "skills/rsi-workbench");
  if (!registration || registration.name !== text.match(/^name:\s*(\S+)/m)?.[1]) {
    fail("Workbench Skill name does not match the bundled plugin registration");
  }
}

const BARE_IMPORT = /^\s*import\s+(?:[\s\w*{},]+from\s+)?["']([^"']+)["']/gm;
const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`, `node:${name}/promises`]),
);

function checkBundledDist() {
  const probe = spawnSync(process.execPath, [path.join(pluginDir, "dist/uep-rsi.js"), "project", "--help"],
    { encoding: "utf8", timeout: 10_000 });
  if (probe.status !== 0 || !probe.stdout.includes("--penguin")) fail("Bundled UEP project CLI unavailable");
  for (const name of ["index", "rsi-server-bin", "rsi-adapter-bin", "uep-rsi"]) {
    const filePath = path.join(pluginDir, "dist", `${name}.js`);
    let text;
    try {
      text = readFileSync(filePath, "utf8");
    } catch {
      fail(`missing dist/${name}.js (run plugin build first)`);
    }
    for (const match of text.matchAll(BARE_IMPORT)) {
      const spec = match[1];
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./") || spec.startsWith("../")) continue;
      if (NODE_BUILTINS.has(spec)) continue;
      const base = spec.split("/")[0];
      if (NODE_BUILTINS.has(base)) continue;
      fail(`dist/${name}.js contains external import ${spec}`);
    }
  }
}

function isUtf8(filePath) {
  const buf = readFileSync(filePath);
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function walkWorkbench(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkWorkbench(full);
      continue;
    }
    if (entry.name.endsWith(".d.ts")) {
      fail(`workbench ships TypeScript declaration ${full}`);
    }
    if (!isUtf8(full)) fail(`workbench file is not UTF-8: ${full}`);
  }
}

function checkWorkbenchTree() {
  const { modules } = readJson(path.join(pluginDir, "ifaces.json"));
  const entries = Object.values(modules).flatMap(
    (mod) => mod.contributes?.["PluginLibraryModule.workbenches"] ?? [],
  );
  if (entries.length !== 1 || entries[0].path !== "workbenches/rsi-experiment") {
    fail("expected only the rsi-experiment workbench");
  }
  const dir = path.join(pluginDir, entries[0].path);
  for (const name of ["desktop.js", "desktop.css"]) {
    const shared = readFileSync(path.join(repoRoot, "packages/rsi-workbench/dist", name));
    for (const target of [path.join(dir, "ui", name), path.join(pluginDir, "dist/browser", name)]) {
      if (!readFileSync(target).equals(shared)) fail("stale UEP desktop asset: " + target);
    }
  }
  const manifest = readJson(path.join(dir, "package.json"));
  const tabs = manifest.penguin.modules.flatMap(
    (mod) => mod.contributes?.["WebModule.sessionTabs"] ?? [],
  );
  if (manifest.penguin.appCenter?.titleZh !== "UEP工作台" || tabs[0]?.titleZh !== "UEP工作台") {
    fail("The app center and the Penguin tab must both use the UEP workbench name");
  }
  if (tabs.length !== 1 || tabs[0].renderer?.iframe?.src !== "ui/index.html") {
    fail("expected a single UEP Workbench UI entry point");
  }
  walkWorkbench(dir);
}

function listTarPaths(tarball) {
  const result = spawnSync("tar", ["-tzf", path.basename(tarball)], {
    cwd: path.dirname(tarball),
    encoding: "utf8",
  });
  if (result.status !== 0) {
    fail(`tar -tzf failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function sha512File(filePath) {
  const hash = createHash("sha512");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function npmPack(dest) {
  const args = ["pack", "--pack-destination", dest];
  const windows = process.platform === "win32";
  if (windows) args.unshift(path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"));
  const result = spawnSync(windows ? process.execPath : "npm", args, {
    cwd: pluginDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    fail(`npm pack failed: ${result.stderr || result.stdout}`);
  }
  const lines = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean);
  const name = lines.at(-1)?.trim();
  if (!name) fail("npm pack produced no tarball name");
  return path.join(dest, name);
}

function checkTarball(tarballPath) {
  const paths = listTarPaths(tarballPath);
  const ui = "package/workbenches/rsi-experiment/ui/";
  const html = readFileSync(path.join(pluginDir, "workbenches/rsi-experiment/ui/index.html"), "utf8");
  for (const file of paths) {
    if (file.startsWith("package/workbenches/") &&
        (!file.startsWith("package/workbenches/rsi-experiment/") ||
         (file.endsWith(".html") && file !== ui + "index.html"))) {
      fail(`unexpected workbench entry: ${file}`);
    }
  }
  const forbiddenPrefixes = ["package/benchmarks/", "package/src/", "package/test/"];
  for (const p of paths) {
    for (const bad of forbiddenPrefixes) {
      if (p.startsWith(bad) || p === bad.slice(0, -1)) {
        fail(`${path.basename(tarballPath)} must not contain ${bad}`);
      }
    }
  }
  const required = [
    "package/ifaces.json",
    "package/dist/index.js",
    "package/dist/rsi-server-bin.js",
    "package/dist/rsi-adapter-bin.js",
    "package/dist/uep-rsi.js",
    "package/workbench/index.html",
    "package/workbench/app.js",
    "package/workbench/style.css",
    "package/skills/rsi-workbench/SKILL.md",
    "package/workbenches/rsi-experiment/package.json",
    "package/workbenches/rsi-experiment/index.ts",
    "package/workbenches/rsi-experiment/projects.ts",
    "package/workbenches/rsi-experiment/overview.ts",
    ui + "index.html",
    ...Array.from(html.matchAll(/(?:href|src)="\.\/([^"]+)"/g), (match) => ui + match[1]),
  ];
  for (const req of required) {
    if (!paths.includes(req)) fail(`${path.basename(tarballPath)} missing ${req}`);
  }
}

function checkDeterministicPack() {
  const tmp1 = mkdtempSync(path.join(tmpdir(), "rsi-pack-a-"));
  const tmp2 = mkdtempSync(path.join(tmpdir(), "rsi-pack-b-"));
  try {
    const t1 = npmPack(tmp1);
    const t2 = npmPack(tmp2);
    checkTarball(t1);
    checkTarball(t2);
    const h1 = sha512File(t1);
    const h2 = sha512File(t2);
    if (h1 !== h2) {
      fail(`tarball sha512 mismatch:\n  ${h1}\n  ${h2}`);
    }
    console.log(`pack-check: tarball sha512 ${h1}`);
    for (const name of ["index", "rsi-server-bin", "rsi-adapter-bin", "uep-rsi"]) {
      const p = path.join(pluginDir, "dist", `${name}.js`);
      console.log(`pack-check: dist/${name}.js ${statSync(p).size} bytes`);
    }
  } finally {
    rmSync(tmp1, { recursive: true, force: true });
    rmSync(tmp2, { recursive: true, force: true });
  }
}

function checkWorkspacePackages() {
  const packagesRoot = path.join(repoRoot, "packages");
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesRoot, entry.name);
    const pkg = readJson(path.join(pkgDir, "package.json"));
    const targets = new Set();
    if (typeof pkg.main === "string") targets.add(pkg.main);
    if (typeof pkg.types === "string") targets.add(pkg.types);
    for (const exp of Object.values(pkg.exports ?? {})) {
      if (typeof exp === "string") {
        targets.add(exp);
      } else if (typeof exp === "object" && exp !== null) {
        if (typeof exp.import === "string") targets.add(exp.import);
        if (typeof exp.types === "string") targets.add(exp.types);
      }
    }
    for (const rel of targets) {
      const full = path.join(pkgDir, rel);
      try {
        if (statSync(full).size === 0) fail(`${pkg.name}: empty artifact ${rel}`);
      } catch {
        fail(`${pkg.name}: missing build artifact ${rel}`);
      }
    }
    for (const [binName, binRel] of Object.entries(pkg.bin ?? {})) {
      const full = path.join(pkgDir, binRel);
      const text = readFileSync(full, "utf8");
      if (!text.startsWith("#!/usr/bin/env node")) {
        fail(`${pkg.name}: bin '${binName}' (${binRel}) missing #!/usr/bin/env node shebang`);
      }
    }
  }
}

function main() {
  checkWorkspacePackages();
  checkPackageJson();
  checkIfaceJson();
  checkSkillVersion();
  checkBundledDist();
  checkWorkbenchTree();
  checkDeterministicPack();
  if (process.exitCode) {
    process.exit(process.exitCode);
  }
  console.log("pack-check: ok");
}

main();
