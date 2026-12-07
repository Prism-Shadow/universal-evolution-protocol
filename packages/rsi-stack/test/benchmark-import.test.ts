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
      content_sha256: "abc123",
      case_count: 1,
    });
    expect(posted).toMatchObject({ format: "official", benchmark_id: "demo-bench" });
  });
});