import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BENCHMARK_MANIFEST,
  SCOREBOARD_FILE,
  type BenchmarkFileInput,
} from "@prismshadow/rsi-server";
import {
  collectHarborBenchmark,
  collectOfficialBenchmarkFiles,
  importBenchmarkDir,
} from "../src/benchmark-import.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeOfficialBenchmark(root: string, extra?: () => void): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, BENCHMARK_MANIFEST),
    'id = "demo-bench"\ntitle = "Demo"\nstatus = "published"\nruns = 2\n',
    "utf8",
  );
  fs.mkdirSync(path.join(root, "CASE-001-a", "statement"), { recursive: true });
  fs.writeFileSync(path.join(root, "CASE-001-a", "statement", "README.md"), "Hello\n", "utf8");
  if (extra) extra();
}

describe("collectOfficialBenchmarkFiles", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("collects a valid official benchmark directory", async () => {
    const dir = tempDir("rsi-bench-collect-");
    dirs.push(dir);
    writeOfficialBenchmark(dir);
    const payload = await collectOfficialBenchmarkFiles(dir);
    expect(payload).toMatchObject({
      format: "official",
      benchmark_id: "demo-bench",
    });
    expect(payload.files.some((f: BenchmarkFileInput) => f.rel_path === BENCHMARK_MANIFEST)).toBe(
      true,
    );
    expect(
      payload.files.some((f: BenchmarkFileInput) => f.rel_path === "CASE-001-a/statement/README.md"),
    ).toBe(true);
  });

  it("skips .rsi and scoreboard.yaml", async () => {
    const dir = tempDir("rsi-bench-skip-");
    dirs.push(dir);
    writeOfficialBenchmark(dir, () => {
      fs.mkdirSync(path.join(dir, ".rsi"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".rsi", "sidecar.json"), "{}\n", "utf8");
      fs.writeFileSync(path.join(dir, SCOREBOARD_FILE), "evaluations: []\n", "utf8");
    });
    const payload = await collectOfficialBenchmarkFiles(dir);
    const paths = payload.files.map((f: BenchmarkFileInput) => f.rel_path);
    expect(paths).not.toContain(SCOREBOARD_FILE);
    expect(paths.some((p: string) => p.includes(".rsi"))).toBe(false);
  });

  it("rejects executable eval/run.py scripts", async () => {
    const dir = tempDir("rsi-bench-exec-");
    dirs.push(dir);
    writeOfficialBenchmark(dir, () => {
      fs.mkdirSync(path.join(dir, "CASE-001-a", "eval"), { recursive: true });
      fs.writeFileSync(path.join(dir, "CASE-001-a", "eval", "run.py"), "print('no')\n", "utf8");
    });
    await expect(collectOfficialBenchmarkFiles(dir)).rejects.toMatchObject({
      name: "BenchmarkError",
    });
  });

  it("rejects a missing benchmark_config.toml", async () => {
    const dir = tempDir("rsi-bench-missing-");
    dirs.push(dir);
    await expect(collectOfficialBenchmarkFiles(dir)).rejects.toMatchObject({
      name: "BenchmarkError",
    });
  });
});

describe("importBenchmarkDir", () => {
  it("posts a collected payload to the console import route", async () => {
    const dir = tempDir("rsi-bench-import-");
    writeOfficialBenchmark(dir);
    let posted: unknown;
    const result = await importBenchmarkDir(
      dir,
      { l3_url: "http://127.0.0.1:7373", console_token: "console-tok" },
      {
        fetch: async (input, init) => {
          expect(String(input)).toBe("http://127.0.0.1:7373/console/v1/benchmarks/import");
          posted = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              benchmark: {
                benchmark_id: "demo-bench",
                content_sha256: "abc123",
                case_ids: ["CASE-001-a"],
                manifest: { title: "Demo (含合成测试集)" },
                split: { diagnostic: ["CASE-001-a"], holdout: [] },
              },
            }),
            { status: 201 },
          );
        },
        readTextFile: async () => null,
        env: {},
      },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    expect(result).toEqual({
      ok: true,
      benchmark_id: "demo-bench",
      title: "Demo (含合成测试集)",
      content_sha256: "abc123",
      case_count: 1,
      split: { diagnostic: ["CASE-001-a"], holdout: [] },
    });
    expect(posted).toMatchObject({ format: "official", benchmark_id: "demo-bench" });
    expect((posted as Record<string, unknown>).split).toBeUndefined();
  });

  it("auto-detects Harbor datasets, ignores heavy/solution dirs, and filters by --tasks", async () => {
    const dir = tempDir("rsi-harbor-collect-");
    try {
      fs.writeFileSync(
        path.join(dir, "dataset.toml"),
        '[dataset]\nname = "rsi-office/bench-v1"\nversion = "1.0.0"\ndescription = "Office"\n',
        "utf8",
      );
      fs.mkdirSync(path.join(dir, "selection"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "selection", "TRAIN.tsv"),
        [
          "half\ttask_id\tsource\tcategory\tsplit\tagent_reward\tagent_model\tpath",
          "office\tsql-1\tSpider2\tsql\ttrain\t0\tcodex\ttasks/sql/sql-1",
          "office\tsql-2\tSpider2\tsql\ttest\t1\tcodex\ttasks/sql/sql-2",
          "office\tsql-3\tSpider2\tsql\ttrain\t0\tcodex\ttasks/sql/sql-3",
        ].join("\n"),
        "utf8",
      );
      for (const tid of ["sql-1", "sql-2", "sql-3"]) {
        const tDir = path.join(dir, "tasks", "sql", tid);
        fs.mkdirSync(path.join(tDir, "solution"), { recursive: true });
        fs.mkdirSync(path.join(tDir, "tests"), { recursive: true });
        fs.mkdirSync(path.join(tDir, "environment"), { recursive: true });
        fs.writeFileSync(
          path.join(tDir, "task.toml"),
          `[metadata]\nrsi_task_id = "${tid}"\nrsi_category = "sql"\n`,
          "utf8",
        );
        fs.writeFileSync(path.join(tDir, "instruction.md"), `Solve ${tid}`, "utf8");
        fs.writeFileSync(path.join(tDir, "solution", "solve.sh"), "SECRET_SOLUTION", "utf8");
        fs.writeFileSync(path.join(tDir, "tests", "test.sh"), "SECRET_TEST", "utf8");
        fs.writeFileSync(path.join(tDir, "environment", "database.sqlite.gz"), "BIG_BLOB", "utf8");
      }

      const sql = path.join(dir, "tasks", "sql");
      fs.writeFileSync(path.join(sql, "sql-1", "rubric.md"), "Check all rows.\n");
      fs.mkdirSync(path.join(sql, "sql-2", "rubric"));
      fs.writeFileSync(path.join(sql, "sql-2", "rubric", "README.md"), "Check order.");
      const payload = await collectHarborBenchmark(dir, {
        benchmark_id: "office-sql-mini",
        tasks: "sql-1,sql-2",
        runs: 2,
      });
      expect(payload.format).toBe("harbor_ref");
      expect(payload.benchmark_id).toBe("office-sql-mini");
      expect(payload.tasks.map((t) => t.task_id)).toEqual(["sql-1", "sql-2"]);
      expect(payload.tasks[0]?.split).toBe("train");
      expect(payload.tasks[1]?.split).toBe("test");
      expect(payload.tasks.map(t => t.rubric)).toEqual(["Check all rows.\n", "Check order."]);
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain("SECRET_SOLUTION");
      expect(serialized).not.toContain("SECRET_TEST");
      expect(serialized).not.toContain("BIG_BLOB");

      await expect(
        collectHarborBenchmark(dir, { tasks: "sql-1,non-existent" }),
      ).rejects.toMatchObject({ name: "BenchmarkError" });

      let posted: unknown;
      const res = await importBenchmarkDir(
        dir,
        {
          l3_url: "http://127.0.0.1:7373",
          console_token: "console-tok",
          benchmark_id: "office-sql-mini",
          tasks: "sql-1,sql-2",
        },
        {
          fetch: async (_input, init) => {
            posted = JSON.parse(String(init?.body));
            return new Response(
              JSON.stringify({
                benchmark: {
                  benchmark_id: "office-sql-mini",
                  content_sha256: "harbor-sha",
                  case_ids: ["CASE-001-sql-1", "CASE-002-sql-2"],
                },
              }),
              { status: 201 },
            );
          },
          readTextFile: async () => null,
          env: {},
        },
      );
      expect(res).toEqual({
        ok: true,
        benchmark_id: "office-sql-mini",
        content_sha256: "harbor-sha",
        case_count: 2,
      });
      expect(posted).toMatchObject({ format: "harbor_ref", benchmark_id: "office-sql-mini" });

      // Passing --tasks matching a directory name does not throw EISDIR
      const withDirMatch = await collectHarborBenchmark(dir, { tasks: "tasks" }).catch((e) => e);
      expect(withDirMatch).toMatchObject({ name: "BenchmarkError" });

      // Official benchmark rejects Harbor-only flags instead of silently ignoring them
      const officialDir = tempDir("rsi-official-flags-");
      writeOfficialBenchmark(officialDir);
      const rejected = await importBenchmarkDir(
        officialDir,
        { l3_url: "http://127.0.0.1:7373", console_token: "tok", benchmark_id: "override-id" },
        { fetch: async () => new Response("{}", { status: 201 }), readTextFile: async () => null, env: {} },
      );
      fs.rmSync(officialDir, { recursive: true, force: true });
      expect(rejected.ok).toBe(false);
      expect(rejected.detail).toContain("Harbor");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
