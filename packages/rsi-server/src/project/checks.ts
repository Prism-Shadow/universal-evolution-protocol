import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { HarborBenchmarkConfig } from "../benchmarks/harbor.js";
import type { BenchmarkDetail } from "../benchmarks/store.js";
import { ConsoleError } from "../http/console-auth.js";

function changed(): never {
  throw new ConsoleError(409, "benchmark_drift", "Recheck the project benchmark and its external task files.");
}

/** Cover the referenced verifier and fixtures, which are outside the official benchmark digest. */
export async function taskDigests(config: HarborBenchmarkConfig, ids: string[], cases?: BenchmarkDetail["cases"]) {
  const statements = cases && new Map(cases.map(item => [item.case_id, item.statement]));
  const seen = new Set<string>();
  const root = await realpath(config.source_dir);
  const result: Record<string, string> = {};
  for (const id of ids) {
    const ref = config.tasks[id];
    if (!ref) changed();
    const dir = await realpath(ref.task_dir);
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) changed();
    seen.add(key);
    const rel = path.relative(root, dir);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) ||
        path.relative(path.resolve(config.source_dir), path.resolve(ref.task_dir)) !== rel) changed();
    const hash = createHash("sha256").update(JSON.stringify([dir, ref]));
    let checked = false;
    async function visit(folder: string) {
      for (const name of (await readdir(folder)).sort()) {
        const file = path.join(folder, name);
        const stat = await lstat(file);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) changed();
        hash.update(JSON.stringify([path.relative(dir, file), stat.mode, stat.isDirectory()]));
        if (stat.isDirectory()) await visit(file);
        else {
          const content = createHash("sha256");
          for await (const chunk of createReadStream(file)) content.update(chunk);
          const bytes = content.digest();
          if (statements && folder === dir && name === "instruction.md") {
            // Import adds a trailing newline to instructions that don't already have one.
            const expected = statements.get(id);
            if (!expected || ![expected, expected.replace(/\n$/, "")].some(text =>
                createHash("sha256").update(text).digest().equals(bytes))) changed();
            checked = true;
          }
          hash.update(bytes);
        }
      }
    }
    await visit(dir);
    if (statements && !checked) changed();
    result[id] = hash.digest("hex");
  }
  return result;
}

export async function assertTaskDigests(
  config: HarborBenchmarkConfig | null, expected: Record<string, string> | undefined,
  ids: string[],
) {
  if (!config && !expected) return;
  if (!config || !expected) changed();
  const actual = await taskDigests(config, ids);
  if (ids.some(id => actual[id] !== expected[id])) changed();
}

/** Only exact overlap is detectable from imported prompts. A suite owner checks semantic independence. */
export function overlapsHoldout(bench: BenchmarkDetail, selected: string[]) {
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  const inputs = new Set(selected.map(normalize));
  for (const item of bench.cases) {
    if (bench.split.diagnostic.includes(item.case_id)) inputs.add(normalize(item.statement));
  }
  return bench.cases.some(item => bench.split.holdout.includes(item.case_id) &&
    !!item.statement.trim() && inputs.has(normalize(item.statement)));
}
