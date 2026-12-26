import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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
      if (!layers.get(pkg)?.includes(workspace(name)) || !Object.hasOwn(deps, dep)) {
        fail(node, "Forbidden or undeclared dependency " + name);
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

export function checkWorkflowSecurity(repoRoot = process.cwd()) {
  const problems = [];
  const workflows = globSync(".github/workflows/*.yml", { cwd: repoRoot });
  for (const rel of workflows) {
    const file = rel.replaceAll("\\", "/");
    const text = readFileSync(resolve(repoRoot, file), "utf8");
    if (!/^permissions:\s*\r?\n\s+contents:\s*read\b/m.test(text)) {
      problems.push(`${file} must declare top-level 'permissions: contents: read'`);
    }
    if (file.endsWith("/release-plugin.yml")) {
      if (!text.includes("refs/tags/${TAG}^{commit}") || !text.includes("git rev-parse HEAD")) {
        problems.push(`${file} must verify tag commit SHA parity against HEAD`);
      }
      if (
        !text.includes("scripts/release.mjs --notes") ||
        !text.includes("body_path: .release/RELEASE_NOTES.md") ||
        !text.includes("generate_release_notes: false")
      ) {
        problems.push(`${file} must extract CHANGELOG notes via 'scripts/release.mjs --notes', pass body_path, and set generate_release_notes: false`);
      }
    }
    if (file.endsWith("/ci.yml") && !text.includes("pnpm check:browser")) {
      problems.push(`${file} must run 'pnpm check:browser' in CI`);
    }
    if (file.endsWith("/deploy-pages.yml") && !text.includes("check-browser.mjs --landing")) {
      problems.push(`${file} must run 'check-browser.mjs --landing' before uploading Pages artifact`);
    }
  }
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
