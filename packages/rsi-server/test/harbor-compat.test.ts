import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseHarborDatasetToml,
  parseHarborTaskToml,
} from "../src/benchmarks/harbor.js";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { resolveConfig } from "../src/config.js";
import { NOW } from "./helpers.js";

function writeFakeHarborTasks(root: string): Record<string, string> {
  const dirs: Record<string, string> = {};
  const specs = [
    { id: "sql-diag-fail", split: "train" as const },
    { id: "sql-diag-pass", split: "train" as const },
    { id: "sql-hold-fail", split: "test" as const },
    { id: "sql-hold-pass", split: "test" as const },
  ];
  for (const spec of specs) {
    const tDir = path.join(root, "tasks", "sql", spec.id);
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(
      path.join(tDir, "task.toml"),
      `[metadata]\nrsi_task_id = "${spec.id}"\nrsi_category = "sql"\nrsi_split = "${spec.split}"\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(tDir, "instruction.md"), `Write query for ${spec.id}\n`, "utf8");
    dirs[spec.id] = tDir;
  }
  return dirs;
}

describe("harbor compatibility layer", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("opts in to unequal Harbor splits without relaxing partition checks or reshuffling on restart", async () => {
    const data = mkTemp("rsi-splits-");
    const root = mkTemp("rsi-split-tasks-");
    const tasks = Object.entries(writeFakeHarborTasks(root)).map(([task_id, task_dir], i) => ({
      task_id, task_dir, instruction: task_id, task_toml: "[metadata]\n",
      split: i === 0 ? "train" as const : "test" as const,
    }));
    const payload = { format: "harbor_ref" as const, benchmark_id: "uneven", source_dir: root, tasks };
    const now = NOW.toISOString();
    const standard = new BenchmarkStore(data);
    await expect(standard.importBenchmark("p1", payload, now, () => false)).rejects.toThrow(/balanced/);
    vi.stubEnv("RSI_ALLOW_UNEVEN_HARBOR_SPLITS", "true");
    vi.stubEnv("RSI_HARBOR_ROOTS", root);
    try {
      const enabled = new BenchmarkStore(data, false, resolveConfig({}).allowUnevenHarborSplits);
      const summary = await enabled.importBenchmark("p1", payload, now, () => false);
      expect(summary.allow_uneven_split).toBe(true);
      const { diagnostic, holdout } = summary.split;
      expect(diagnostic).toHaveLength(1);
      expect(holdout).toHaveLength(3);
      for (const invalid of [
        { diagnostic: [], holdout: [...diagnostic, ...holdout] },
        { diagnostic, holdout: [...diagnostic, ...holdout] },
        { diagnostic, holdout: holdout.slice(1) },
        { diagnostic, holdout: [...holdout, ...holdout] },
      ]) {
        await expect(enabled.validateSplitFor("p1", "uneven", invalid, now)).rejects.toMatchObject({ name: "BenchmarkError" });
      }
      const reopened = await standard.getBenchmarkDetail("p1", "uneven");
      expect(reopened.allow_uneven_split).toBeUndefined();
      expect(reopened.split).toEqual(summary.split);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("imports harbor_ref safely and rejects path traversal or under-sized task lists", async () => {
    const dataDir = mkTemp("rsi-harbor-store-");
    const harborRoot = mkTemp("rsi-harbor-src-");
    const taskDirs = writeFakeHarborTasks(harborRoot);
    vi.stubEnv("RSI_HARBOR_ROOTS", harborRoot);
    const store = new BenchmarkStore(dataDir);

    const summary = await store.importBenchmark(
      "p1",
      {
        format: "harbor_ref",
        benchmark_id: "office-sql-smoke",
        source_dir: harborRoot,
        tasks: Object.entries(taskDirs).map(([task_id, task_dir]) => ({
          task_id,
          task_dir,
          category: "sql",
          split: task_id.includes("diag") ? "train" : "test",
          instruction: `Write query for ${task_id}`,
          rubric: task_id === "sql-diag-fail" ? "Check the output.\n" : undefined,
          task_toml: `[metadata]\nrsi_task_id = "${task_id}"\n`,
        })),
      },
      NOW.toISOString(),
      () => false,
    );

    expect(summary.benchmark_id).toBe("office-sql-smoke");
    expect(summary.case_ids).toHaveLength(4);
    expect(summary.split.diagnostic).toHaveLength(2);
    expect(summary.split.holdout).toHaveLength(2);

    const harborCfg = await store.readHarborConfig("p1", "office-sql-smoke");
    expect(harborCfg?.format).toBe("harbor_ref");
    expect(Object.keys(harborCfg?.tasks ?? {})).toHaveLength(4);
    const detail = await store.getBenchmarkDetail("p1", "office-sql-smoke");
    expect(detail.cases[0]?.rubric).toBe("Check the output.\n");
    expect(detail.cases[1]?.rubric).toContain("Harbor deterministic verifier");

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "harbor_ref",
          benchmark_id: "bad-escape",
          source_dir: harborRoot,
          tasks: [
            {
              task_id: "t1",
              task_dir: path.resolve(harborRoot, "..", "outside"),
              instruction: "x",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "t2",
              task_dir: taskDirs["sql-diag-pass"]!,
              instruction: "y",
              task_toml: "[metadata]\n",
            },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toMatchObject({ name: "BenchmarkError" });
  });

  it("requires a server-approved local Harbor root at import and when reopening a saved reference", async () => {
    const data = mkTemp("rsi-harbor-store-");
    const root = mkTemp("rsi-harbor-root-");
    const source = path.join(root, "suite");
    const tasks = Object.entries(writeFakeHarborTasks(source)).map(([task_id, task_dir]) => ({
      task_id, task_dir, instruction: task_id, task_toml: "[metadata]\n",
    }));
    const payload = { format: "harbor_ref", benchmark_id: "sample", source_dir: source, tasks };
    const load = (store: BenchmarkStore) => store.importBenchmark("p1", payload, NOW.toISOString(), () => false);
    const denied = { status: 403, code: "harbor_root_not_allowed" };
    vi.stubEnv("RSI_HARBOR_ROOTS", "");
    await expect(load(new BenchmarkStore(data))).rejects.toMatchObject(denied);
    vi.stubEnv("RSI_HARBOR_ROOTS", [mkTemp("rsi-other-"),root].join(path.delimiter));
    await expect(load(new BenchmarkStore(data))).resolves.toMatchObject({ benchmark_id: "sample" });
    vi.stubEnv("RSI_HARBOR_ROOTS", mkTemp("rsi-other-"));
    await expect(new BenchmarkStore(data).readHarborConfig("p1", "sample")).rejects.toMatchObject(denied);
  });

  it("preserves quoted hash symbols and rejects unbalanced Harbor imports by default", async () => {
    const benchmarks = new BenchmarkStore(mkTemp("rsi-harbor-store-"));
    const harborRoot = mkTemp("rsi-harbor-src-");
    const taskDirs = writeFakeHarborTasks(harborRoot);
    const datasetMeta = parseHarborDatasetToml(
      [
        "[dataset]",
        "name = 'office #1'",
        "description = 'Fix C# bug #12'",
        "[[tasks]]",
        'digest = "sha256:abc"',
        'name = "rsi-office/t1"',
      ].join("\n"),
    );
    expect(datasetMeta.name).toBe("office #1");
    expect(datasetMeta.description).toBe("Fix C# bug #12");
    expect(datasetMeta.digests["rsi-office/t1"]).toBe("sha256:abc");

    const taskMeta = parseHarborTaskToml("[metadata]\nrsi_task_id = 'id-#1'\n");
    expect(taskMeta.task_id).toBe("id-#1");

    await expect(
      benchmarks.importBenchmark(
        "p1",
        {
          format: "harbor_ref",
          benchmark_id: "asym-split",
          source_dir: harborRoot,
          tasks: [
            {
              task_id: "sql-diag-fail",
              task_dir: taskDirs["sql-diag-fail"]!,
              split: "train",
              instruction: "a",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-diag-pass",
              task_dir: taskDirs["sql-diag-pass"]!,
              split: "test",
              instruction: "b",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-hold-fail",
              task_dir: taskDirs["sql-hold-fail"]!,
              split: "test",
              instruction: "c",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-hold-pass",
              task_dir: taskDirs["sql-hold-pass"]!,
              split: "test",
              instruction: "d",
              task_toml: "[metadata]\n",
            },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toMatchObject({ name: "BenchmarkError" });
  });
});
