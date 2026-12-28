import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse } from "yaml";
import { checkVersionConsistency } from "./lib/versions.mjs";

const layers = new Map([
  ["rsi-protocol", []],
  ["rsi-workbench", []],
  ["rsi-eval-cell", ["rsi-protocol"]],
  ["rsi-adapter", ["rsi-protocol", "rsi-eval-cell"]],
  ["rsi-server", ["rsi-protocol", "rsi-eval-cell"]],
  ["rsi-stack", ["rsi-adapter", "rsi-server"]],
]);

function workspace(module) {
  return /^@prismshadow\/(rsi-[^/]+)/.exec(module)?.[1];
}

export function lintSource(file, text, deps) {
  const errors = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const [group, pkg, kind] = file.split("/");
  const core = group === "packages" && kind === "src";
  const allowed = layers.get(pkg) ?? [];
  function fail(node, msg) {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    errors.push(file + ":" + (line + 1) + " " + msg);
  }
  function check(node) {
    if (!node || !ts.isStringLiteralLike(node) || !core) return;
    const name = node.text;
    if (name.startsWith(".")) {
      const target = relative(resolve(group, pkg), resolve(dirname(file), name));
      if (target === ".." || target.startsWith(".." + sep)) fail(node, "Cross-package relative import " + name);
    } else if (workspace(name) || /^@(?:prismshadow\/penguin-|penguinharness\/)/.test(name)) {
      const dep = name.split("/").slice(0, 2).join("/");
      if (!allowed.includes(workspace(name)) || !Object.hasOwn(deps, dep)) {
        fail(node, "Forbidden or undeclared dependency " + name +
          "; allowed workspace dependencies: " + (allowed.length ? allowed.join(", ") : "none"));
      }
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) check(node.arguments[0]);
    if (kind === "test" && ts.isPropertyAccessExpression(node) && node.name.text === "only" &&
        /^(?:it|test|describe|suite)\b/.test(node.expression.getText(source))) fail(node, "Focused test");
    ts.forEachChild(node, visit);
  }
  visit(source);
  return errors;
}

// Limit this rule to discarded promise-returning calls in typed production sources.
export function lintPromises(files) {
  const base = JSON.parse(readFileSync("tsconfig.base.json", "utf8"));
  const { options } = ts.convertCompilerOptionsFromJson(base.compilerOptions, process.cwd());
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const problems = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    function visit(node) {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
        const call = node.expression;
        const type = checker.getNonNullableType(checker.getTypeAtLocation(call));
        if (!type.getProperty("then") || !type.getProperty("catch")) return;
        const method = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : "";
        const reject = method === "catch" ? call.arguments[0] : method === "then" ? call.arguments[1] : null;
        if (reject && checker.getTypeAtLocation(reject).getCallSignatures().length) return;
        const { line } = source.getLineAndCharacterOfPosition(call.getStart());
        problems.push(file + ":" + (line + 1) + " Unhandled promise. Await it, handle rejection or explicitly discard with void.");
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return problems;
}

const allowedWrites = new Map([
  ["release-plugin.yml:release", ["contents"]],
  ["release-plugin.yml:publish-npm", ["id-token"]],
  ["deploy-pages.yml:deploy", ["pages", "id-token"]],
]);

function hasLinuxRunner(job) {
  const runner = job["runs-on"];
  const ubuntu = os => typeof os === "string" && /^ubuntu-(latest|\d+\.\d+)$/.test(os);
  if (runner !== "${{ matrix.os }}") return ubuntu(runner);
  const matrix = job.strategy?.matrix;
  return Array.isArray(matrix?.os) && matrix.os.some(os =>
    ubuntu(os) && !matrix.exclude?.some(rule => rule.os === os));
}

function checkRequiredSteps(file, jobs) {
  const pages = file === "deploy-pages.yml";
  const release = file === "release-plugin.yml";
  const job = jobs[pages ? "build" : release ? "release" : "monorepo"];
  const command = pages ? "node ../scripts/check-browser.mjs --landing" : "pnpm check:browser";
  if (!job || job.if != null || job["continue-on-error"]) return `${file} requires a blocking check job`;
  if (file === "ci.yml" && !hasLinuxRunner(job)) return `${file} requires a Linux browser runner`;
  const downstream = pages ? jobs.deploy : release ? jobs["publish-npm"] : null;
  const dependency = pages ? "build" : "release";
  if (downstream && ![downstream.needs].flat().includes(dependency)) {
    return `${file} publishing job must depend on ${dependency}`;
  }
  const steps = job.steps ?? [];
  const browser = steps.findIndex(step =>
    !step["continue-on-error"] &&
    (step.if == null || (file === "ci.yml" && step.if === "runner.os == 'Linux'")) &&
    [command, `${command} --no-build`].includes(step.run?.trim()));
  if (browser < 0) return `${file} must run '${command}' and fail on errors`;
  const checks = steps.findIndex(step =>
    step.if == null && !step["continue-on-error"] && step.run?.trim() === "pnpm check");
  if (!pages && (checks < 0 || checks >= browser)) {
    return `${file} must run blocking 'pnpm check' before browser checks`;
  }
  if (pages) {
    const upload = steps.findIndex(step => step.uses?.startsWith("actions/upload-pages-artifact@"));
    if (upload <= browser) return `${file} must verify the landing before uploading Pages`;
  }
  if (release) {
    const runs = (step, command) => step.if == null && !step["continue-on-error"] &&
      step.run?.split("\n").some(line => line.trim() === command);
    const tag = steps.findIndex(step => step.id === "tag" &&
      runs(step, 'TAG_SHA="$(git rev-parse "refs/tags/${TAG}^{commit}")"') &&
      runs(step, 'HEAD_SHA="$(git rev-parse HEAD)"') &&
      runs(step, 'if [[ "$TAG_SHA" != "$HEAD_SHA" ]]; then'));
    if (tag < 0 || tag >= checks) return `${file} must compare the tag commit with HEAD before repository checks`;
    const pack = steps.findIndex(step => step.id === "pack" &&
      runs(step, `printf '%s  %s\\n' "$SHA_HEX" "$(basename "$TARBALL")" | cmp - .release/SHA512SUMS.txt`));
    const upload = steps.findIndex(step => step.uses?.startsWith("actions/upload-artifact@"));
    const tarball = "${{ steps.pack.outputs.tarball }}";
    if (steps[checks].env?.UEP_RELEASE_DIR !== ".release" || steps.some(step => /\bnpm\s+pack\b/.test(step.run)) ||
        pack <= browser || upload <= pack || steps[upload].with?.path !== tarball) {
      return `${file} must verify and upload the tarball from pack:check without repacking`;
    }
    const notes = steps.findIndex(step => runs(step,
      'node scripts/release.mjs --notes "${{ steps.tag.outputs.tag }}" > .release/RELEASE_NOTES.md'));
    const publish = steps.findIndex(step => step.uses?.startsWith("softprops/action-gh-release@"));
    const inputs = steps[publish]?.with;
    if (notes < 0 || publish <= Math.max(notes, upload) || !inputs?.files?.split("\n").includes(tarball) ||
        inputs?.body_path !== ".release/RELEASE_NOTES.md" ||
        inputs.generate_release_notes !== false) return `${file} must verify and extract CHANGELOG notes before release`;
  }
}

export function checkWorkflowSecurity(repoRoot = process.cwd()) {
  const problems = [];
  const required = new Set(["ci.yml", "deploy-pages.yml", "release-plugin.yml"]);
  for (const rel of globSync(".github/workflows/*.{yml,yaml}", { cwd: repoRoot })) {
    const file = rel.replaceAll("\\", "/").split("/").pop();
    const { permissions, jobs = {} } = parse(readFileSync(resolve(repoRoot, rel), "utf8")) ?? {};
    if (permissions?.contents !== "read" || Object.values(permissions).includes("write")) {
      problems.push(`${file} must grant contents: read and no writes at workflow level`);
    }
    for (const [id, job] of Object.entries(jobs)) {
      const allowed = allowedWrites.get(`${file}:${id}`) ?? [];
      const grants = job.permissions ?? {};
      if (grants === "write-all" || Object.entries(grants).some(([key, access]) => access === "write" && !allowed.includes(key))) {
        problems.push(`${file} job ${id} grants unexpected write permissions`);
      }
    }
    if (required.delete(file)) {
      const problem = checkRequiredSteps(file, jobs);
      if (problem) problems.push(problem);
    }
  }
  for (const file of required) problems.push(`Missing required workflow ${file}`);
  return problems;
}

export function checkWorkspace(repoRoot = process.cwd()) {
  const problems = [
    ...checkVersionConsistency(repoRoot),
    ...checkWorkflowSecurity(repoRoot),
  ];
  for (const dir of globSync(["packages/*", "plugins/*"], { cwd: repoRoot })) {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, dir, "package.json"), "utf8"));
    const deps = pkg.dependencies ?? {};
    const name = workspace(pkg.name);
    if (dir.startsWith("packages")) {
      if (!layers.has(name)) problems.push(dir + " has no declared layer");
      for (const dep of Object.keys(deps)) {
        if ((workspace(dep) && !layers.get(name)?.includes(workspace(dep))) ||
            /^@(?:prismshadow\/penguin-|penguinharness\/)/.test(dep)) problems.push(dir + " cannot depend on " + dep);
      }
    }
    if (!pkg.scripts?.test || pkg.scripts.test.includes("--passWithNoTests")) problems.push(dir + " requires tests");
    for (const path of globSync(["src/**/*.{ts,js,mjs}", "test/**/*.ts"], { cwd: resolve(repoRoot, dir) })) {
      const file = (dir + "/" + path).replaceAll("\\", "/");
      problems.push(...lintSource(file, readFileSync(resolve(repoRoot, file), "utf8"), deps));
    }
  }
  return problems.concat(
    lintPromises(globSync(["packages/*/src/**/*.ts", "plugins/*/src/**/*.ts"], { cwd: repoRoot })),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = checkWorkspace();
  if (errors.length) throw new Error(errors.join("\n"));
  console.log("Workspace dependency, version, workflow, promise and test checks passed");
}
