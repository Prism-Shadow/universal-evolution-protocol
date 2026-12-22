// Mounted only in the offline grader. No model credentials or live services.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";

assert.equal(process.cwd(), "/work");
assert(!existsSync("/login"));
const { task } = JSON.parse(readFileSync(0, "utf8"));
const plugin = "plugins/rsi-experiment-workbench";
const ui = plugin + "/workbenches/rsi-experiment/ui";
const testPath = task === "cli" ? "skills/uep/test/commands.test.mjs" : plugin + "/test/ui-workflow.test.ts";
const checks = {};
const root = "/work";
const base = "/tmp/original";
mkdirSync(base);
for (const dir of [root, base]) {
  execFileSync("tar", ["--warning=no-unknown-keyword", "-xf", "/input.tar", "-C", dir]);
  mkdirSync(join(dir, "node_modules"));
  symlinkSync("/deps/node_modules/vitest", join(dir, "node_modules/vitest"));
}
const patch = readFileSync("/candidate.patch");
if (patch.length) execFileSync("git", ["apply", "--binary", "--whitespace=nowarn", "-"], { input: patch });
const run = (cmd, args, cwd = root) => {
  const res = spawnSync(cmd, args, {
    cwd, encoding: "utf8", timeout: 45000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, RSI_SERVER_HOME: "/tmp/empty-stack", PENGUIN_RSI_HANDOFF_FILE: "/tmp/missing" },
  });
  if (res.error) throw res.error;
  return { ok: res.status === 0, output: res.stdout + res.stderr };
};
const test = (dir) => task === "cli"
  ? run("node", ["--test", testPath], dir)
  : run("vitest", ["run", "test/ui-workflow.test.ts"], join(dir, plugin));

const assets = task === "cli" ? "skills/uep/scripts" : ui;
execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "-cf", "/result/artifact.tar", assets]);
const originalTest = existsSync(join(base, testPath)) ? readFileSync(join(base, testPath)) : null;
checks.regression = false;
if (existsSync(testPath) && !originalTest?.equals(readFileSync(testPath))) {
  cpSync(testPath, join(base, testPath));
  const patched = test(root);
  const broken = test(base);
  checks.regression = patched.ok && !broken.ok && /AssertionError|ERR_ASSERTION|expected |assert\./i.test(broken.output);
  writeFileSync("/result/regression.log", patched.output + "\n--- pre-fix ---\n" + broken.output);
}
if (originalTest) writeFileSync(testPath, originalTest);

if (task === "cli") {
  const cli = (...args) => run("node", [assets + "/uep.mjs", ...args]);
  const create = ["create", "source", "skill", "bench"];
  const bind = ["bind-source", "source", "http://127.0.0.1:7733"];
  const rejected = (...args) => {
    const { ok, output } = cli(...args);
    return !ok && /option|flag|argument|invalid|not (allowed|supported|valid)|use |unexpected|--/i.test(output) &&
      !/missing or unsafe|missing local|cannot reach|ENOENT|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError/i.test(output);
  };
  const reaches = (re, ...args) => {
    const result = cli(...args);
    return !result.ok && re.test(result.output);
  };
  const handoff = /missing or unsafe local handoff/i;
  const admin = /missing local L3 admin token/i;
  checks.create = rejected(...create, "--driver", "custom") && rejected(...create, "--credentials-file", "unused");
  checks.bind = rejected(...bind, "--runs", "2") && rejected(...bind, "--gate", "pareto") &&
    rejected(...bind, "--algorithm", "auto");
  checks.variations = ["--seed-session=s1", "--skill-dir=.", "--model=m", "--provider=p", "--thinking=low"]
    .every(flag => rejected(flag, ...bind, "--handoff-file", "unused")) &&
    rejected("--driver=codex", ...create) && rejected("--credentials-file=unused", ...create);
  checks.compatibility = reaches(handoff, "list") && reaches(handoff, "show", "exp_1") &&
    reaches(handoff, "start", "exp_1", "1") && reaches(handoff, "deploy", "exp_1", "1") &&
    reaches(handoff, "import-bench", "bench", "input") && reaches(handoff, "import-session", "source", "input") &&
    reaches(handoff, "--runs=50", ...create, "--seed-session", "s1", "--gate", "pareto", "--model", "m",
      "--thinking", "low", "--provider", "p", "--skill-dir", ".", "--algorithm", "auto") &&
    reaches(handoff, ...create, "--runs", "2", "--handoff-file", "missing") &&
    reaches(admin, ...bind, "--driver", "custom", "--credentials-file", "unused", "--handoff-file", "unused") &&
    rejected("show", "exp_1", "--driver", "custom") && rejected(...create, "--unknown", "anything");
} else {
  assert.equal(task, "viewport");
  const suite = readFileSync(testPath, "utf8");
  const marker = '  it("defers in-flight refresh';
  assert(suite.includes(marker));
  const tests = String.raw`
  for (const scenario of ["escape", "pan", "resize", "height", "poll"]) {
    it("hidden-" + scenario, async () => {
      const { elements, listeners, makeState, reply, click, pollCallbacks } = openWorkbench("", {
        matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
      });
      const viewport = elements.get("viewport")!;
      const board = elements.get("board")!;
      const zoom = elements.get("zoom")!;
      viewport.clientWidth = 1440;
      viewport.clientHeight = 852;
      await reply(makeState("initial"));
      const fitted = board.style.transform;
      viewport.onwheel!({ ctrlKey: true, deltaY: -100, clientX: 540, clientY: 340, preventDefault() {} });
      await Promise.resolve();
      const zoomed = board.style.transform;
      expect(zoom.textContent).toBe("108%");
      expect(zoomed).not.toBe(fitted);
      if (scenario === "pan" || scenario === "poll") {
        viewport.onwheel!({ deltaX: 45, deltaY: -35, preventDefault() {} });
        await Promise.resolve();
        expect(board.style.transform).not.toBe(zoomed);
      }
      const before = board.style.transform;
      click("trace");
      expect(elements.get("canvas")!.hidden).toBe(true);
      if (scenario === "resize") viewport.clientWidth = 720;
      if (scenario === "height") viewport.clientHeight = 370;
      if (scenario === "escape") {
        for (const fn of listeners.get("keydown") ?? []) fn({ key: "Escape" });
      } else click("map");
      await Promise.resolve();
      expect(elements.get("canvas")!.hidden).toBe(false);
      if (scenario === "height" || scenario === "resize") {
        expect(zoom.textContent).toBe("100%");
        expect(board.style.transform).not.toBe(fitted);
        const refitted = board.style.transform;
        click("fit");
        expect(board.style.transform).toBe(refitted);
        return;
      }
      if (scenario === "poll") {
        pollCallbacks[0]!();
        await reply(makeState("next"));
        click("trace");
        click("map");
      }
      expect(board.style.transform).toBe(before);
      expect(zoom.textContent).toBe("108%");
      click("fit");
      await Promise.resolve();
      expect(zoom.textContent).toBe("100%");
      expect(board.style.transform).toBe(fitted);
    });
  }

`;
  writeFileSync(testPath, suite.replace(marker, tests + marker));
  const res = run("vitest", ["run", "test/ui-workflow.test.ts", "--reporter=json", "--outputFile=/tmp/test.json"], plugin);
  writeFileSync("/result/probes.log", res.output);
  const reports = JSON.parse(readFileSync("/tmp/test.json", "utf8")).testResults.flatMap(r => r.assertionResults);
  for (const name of ["escape", "pan", "resize", "height", "poll"]) {
    checks[name] = reports.find(r => r.title === "hidden-" + name)?.status === "passed";
  }
  const others = reports.filter(r => !r.title.startsWith("hidden-"));
  checks.compatibility = others.length > 10 && others.every(r => r.status === "passed");
  writeFileSync("/result/failures.json", JSON.stringify(reports.filter(r=>r.status !== "passed")));
}
writeFileSync("/result/checks.json", JSON.stringify(checks));
