import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertNoExecutableEvaluator,
  BENCHMARK_MANIFEST,
  BenchmarkError,
  checkBenchmarkManifest,
  extractTopLevelTomlId,
  sanitizeBenchmarkId,
  isValidBenchmarkId,
  parseBenchmarkManifestToml,
  parseHarborDatasetToml,
  parseHarborTaskToml,
  RSI_SIDECAR_DIR,
  SCOREBOARD_FILE,
  type BenchmarkFileInput,
  type HarborRefBenchmarkImportPayload,
  type HarborRefTaskInput,
  type HarborSplitHint,
  type OfficialBenchmarkImportPayload,
} from "@prismshadow/rsi-server";

const MAX_FILES = 500;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HARBOR_SKIP_DIRS = new Set(["solution", "tests", "environment", "node_modules", ".git"]);

export interface BenchmarkImportOptions {
  l3_url?: string;
  console_token?: string;
  handoffFile?: string;
  benchmark_id?: string;
  tasks?: readonly string[] | string;
  runs?: number;
}

export interface BenchmarkImportEffects {
  fetch: typeof fetch;
  readTextFile: (filePath: string) => Promise<string | null>;
  env: NodeJS.ProcessEnv;
}

export interface BenchmarkImportResult {
  ok: boolean;
  benchmark_id?: string;
  title?: string;
  content_sha256?: string;
  case_count?: number;
  split?: { diagnostic: string[]; holdout: string[] };
  detail?: string;
}

function toPosixRel(rel: string): string {
  return rel.split(path.sep).join("/");
}

function assertContained(root: string, abs: string): void {
  const resolvedRoot = path.resolve(root);
  const resolvedAbs = path.resolve(abs);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (resolvedAbs !== resolvedRoot && !resolvedAbs.startsWith(prefix)) {
    throw new BenchmarkError(400, "invalid_request", "Path escapes the benchmark directory.");
  }
}

/** Collects an on-disk official benchmark tree into a console import payload. */
export async function collectOfficialBenchmarkFiles(
  dirPath: string,
): Promise<OfficialBenchmarkImportPayload> {
  const root = path.resolve(dirPath);
  const manifestPath = path.join(root, BENCHMARK_MANIFEST);
  let manifestText: string;
  try {
    manifestText = await readFile(manifestPath, "utf8");
  } catch {
    throw new BenchmarkError(
      400,
      "benchmark_manifest_invalid",
      `Missing ${BENCHMARK_MANIFEST}.`,
    );
  }

  const provisionalId = extractTopLevelTomlId(manifestText) ?? path.basename(root);
  const manifest = parseBenchmarkManifestToml(manifestText, provisionalId);
  checkBenchmarkManifest(manifest);
  if (!isValidBenchmarkId(manifest.id)) {
    throw new BenchmarkError(400, "benchmark_manifest_invalid", "Manifest id is invalid.");
  }

  const files: BenchmarkFileInput[] = [];

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && entry.name === RSI_SIDECAR_DIR) continue;
      const abs = path.join(dir, entry.name);
      assertContained(root, abs);
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      const posixRel = toPosixRel(rel);
      if (posixRel === SCOREBOARD_FILE) continue;
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) {
        throw new BenchmarkError(
          400,
          "invalid_request",
          `Symlink ${posixRel} is not permitted in a Benchmark.`,
        );
      }
      if (stat.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      assertNoExecutableEvaluator(posixRel);
      const bytes = await readFile(abs);
      const entryFile: BenchmarkFileInput = isUtf8(bytes)
        ? { rel_path: posixRel, encoding: "utf8", content: bytes.toString("utf8") }
        : { rel_path: posixRel, encoding: "base64", content: bytes.toString("base64") };
      files.push(entryFile);
      if (files.length > MAX_FILES) {
        throw new BenchmarkError(400, "invalid_request", "files must not exceed 500 entries.");
      }
    }
  };

  await walk(root, "");

  const splitPaths = ["split.json", ".rsi/split.json"].filter(rel => existsSync(path.join(root, rel)));
  if (splitPaths.length > 1) throw new BenchmarkError(400, "invalid_request", "Provide only one split.json.");
  let split: OfficialBenchmarkImportPayload["split"];
  if (splitPaths[0]) {
    const file = path.join(root, splitPaths[0]);
    if (!(await assertSafeNoSymlinkContained(await realpath(root), file, "file"))) throw new BenchmarkError(400, "invalid_request", "Missing split.json.");
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(parsed?.diagnostic) || !Array.isArray(parsed?.holdout)) {
      throw new BenchmarkError(400, "invalid_request", "Expected diagnostic and holdout groups in split.json.");
    }
    split = { diagnostic: parsed.diagnostic, holdout: parsed.holdout };
  }
  const payload: OfficialBenchmarkImportPayload = {
    format: "official",
    benchmark_id: manifest.id,
    ...(split ? { split } : {}),
    files: files.filter(f => f.rel_path !== "split.json"),
  };
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new BenchmarkError(
      413,
      "payload_too_large",
      "The import payload must not exceed 16 MiB.",
    );
  }
  return payload;
}

function normalizeSelectionSplit(raw: string | undefined): HarborSplitHint | undefined {
  if (raw === "train" || raw === "test" || raw === "diagnostic" || raw === "holdout") {
    return raw;
  }
  return undefined;
}

async function assertSafeNoSymlinkContained(
  realRoot: string,
  targetPath: string,
  expectedType?: "file" | "dir",
): Promise<boolean> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(targetPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      `Symlink ${path.basename(targetPath)} is not permitted in a Benchmark.`,
    );
  }
  if (expectedType === "file" && !st.isFile()) {
    throw new BenchmarkError(400, "invalid_request", `Expected regular file at ${targetPath}.`);
  }
  if (expectedType === "dir" && !st.isDirectory()) {
    throw new BenchmarkError(400, "invalid_request", `Expected directory at ${targetPath}.`);
  }
  const realTarget = await realpath(targetPath);
  assertContained(realRoot, realTarget);
  return true;
}

async function readSelectionMeta(
  root: string,
  realRoot: string,
): Promise<Map<string, { split?: HarborSplitHint; category?: string; source?: string }>> {
  const map = new Map<string, { split?: HarborSplitHint; category?: string; source?: string }>();
  const selectionDir = path.join(root, "selection");
  if (!(await assertSafeNoSymlinkContained(realRoot, selectionDir, "dir"))) return map;
  const entries = await readdir(selectionDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith(".tsv")) continue;
    const tsvPath = path.join(selectionDir, entry.name);
    const st = await lstat(tsvPath).catch(() => null);
    if (st === null) continue;
    if (st.isSymbolicLink()) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Symlink ${entry.name} is not permitted in a Benchmark.`,
      );
    }
    if (!st.isFile()) continue;
    assertContained(realRoot, await realpath(tsvPath));
    const text = await readFile(tsvPath, "utf8").catch(() => "");
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (lines.length < 2) continue;
    const header = lines[0]!.split("\t").map((c) => c.trim());
    const idxTask = header.indexOf("task_id");
    if (idxTask === -1) continue;
    const idxSplit = header.indexOf("split");
    const idxCategory = header.indexOf("category");
    const idxSource = header.indexOf("source");
    for (const line of lines.slice(1)) {
      const cols = line.split("\t");
      const taskId = cols[idxTask]?.trim();
      if (!taskId) continue;
      const split = idxSplit !== -1 ? normalizeSelectionSplit(cols[idxSplit]?.trim()) : undefined;
      const category = idxCategory !== -1 ? cols[idxCategory]?.trim() || undefined : undefined;
      const source = idxSource !== -1 ? cols[idxSource]?.trim() || undefined : undefined;
      map.set(taskId, {
        ...(split !== undefined ? { split } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(source !== undefined ? { source } : {}),
      });
    }
  }
  return map;
}

async function resolveTaskFilter(
  raw: readonly string[] | string | undefined,
): Promise<Set<string> | null> {
  if (raw === undefined) return null;
  if (typeof raw !== "string") {
    const items = raw.map((x) => x.trim()).filter((x) => x !== "");
    return items.length > 0 ? new Set(items) : null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const st = await stat(trimmed).catch(() => null);
  if (st !== null && st.isFile()) {
    const text = await readFile(trimmed, "utf8");
    const items = text
      .split(/[\r\n,]+/)
      .map((x) => x.trim())
      .filter((x) => x !== "" && !x.startsWith("#"));
    if (items.length === 0) {
      throw new BenchmarkError(400, "invalid_request", `Task filter file ${trimmed} is empty.`);
    }
    return new Set(items);
  }
  const items = trimmed
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
  return items.length > 0 ? new Set(items) : null;
}

async function findHarborTaskDirs(searchRoot: string, realRoot: string): Promise<string[]> {
  const dirs: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    await assertSafeNoSymlinkContained(realRoot, dir, "dir");
    const taskToml = path.join(dir, "task.toml");
    const instr = path.join(dir, "instruction.md");
    const hasToml = await assertSafeNoSymlinkContained(realRoot, taskToml, "file");
    const hasInstr = await assertSafeNoSymlinkContained(realRoot, instr, "file");
    if (hasToml && hasInstr) {
      dirs.push(dir);
      return;
    }
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".") || HARBOR_SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        throw new BenchmarkError(
          400,
          "invalid_request",
          `Symlink ${entry.name} is not permitted in a Benchmark.`,
        );
      }
      if (!st.isDirectory()) continue;
      await walk(abs);
    }
  };
  await walk(searchRoot);
  return dirs;
}

async function harborRubric(taskDir: string): Promise<string | undefined> {
  const realTask = await realpath(taskDir);
  const direct = path.join(taskDir, "rubric.md");
  const nested = path.join(taskDir, "rubric", "README.md");
  const hasDirect = await assertSafeNoSymlinkContained(realTask, direct, "file");
  const hasNested = await assertSafeNoSymlinkContained(realTask, path.dirname(nested), "dir") &&
    await assertSafeNoSymlinkContained(realTask, nested, "file");
  if (!hasDirect && !hasNested) return;
  if (hasDirect && hasNested) throw new BenchmarkError(400, "invalid_request", "Provide only one Harbor rubric.");
  const bytes = await readFile(hasDirect ? direct : nested);
  if (!isUtf8(bytes) || bytes.includes(0) || !bytes.toString("utf8").trim()) {
    throw new BenchmarkError(400, "invalid_request", "Harbor rubric must be non-empty UTF-8 text.");
  }
  return bytes.toString("utf8").replace(/^\uFEFF/, "");
}

export async function collectHarborBenchmark(
  dirPath: string,
  opts: Pick<BenchmarkImportOptions, "benchmark_id" | "tasks" | "runs"> = {},
): Promise<HarborRefBenchmarkImportPayload> {
  const root = path.resolve(dirPath);
  const rootStat = await lstat(root).catch(() => null);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BenchmarkError(400, "invalid_request", `Benchmark path ${root} must be a directory.`);
  }
  const realRoot = await realpath(root);
  const datasetPath = path.join(root, "dataset.toml");
  const hasDatasetToml = await assertSafeNoSymlinkContained(realRoot, datasetPath, "file");
  const datasetToml = hasDatasetToml ? await readFile(datasetPath, "utf8") : undefined;
  const datasetMeta =
    datasetToml !== undefined
      ? parseHarborDatasetToml(datasetToml)
      : { digests: {} as Record<string, string> };

  const tasksCandidate = path.join(root, "tasks");
  const hasTasksDir = await assertSafeNoSymlinkContained(realRoot, tasksCandidate, "dir");
  const tasksSearchRoot = hasTasksDir ? tasksCandidate : root;
  const taskDirs = await findHarborTaskDirs(tasksSearchRoot, realRoot);
  if (taskDirs.length === 0) {
    throw new BenchmarkError(
      400,
      "benchmark_manifest_invalid",
      `Missing ${BENCHMARK_MANIFEST} or Harbor task directories under ${root}.`,
    );
  }

  const selection = await readSelectionMeta(root, realRoot);
  const filter = await resolveTaskFilter(opts.tasks);
  const matchedFilter = new Set<string>();
  const tasks: HarborRefTaskInput[] = [];

  for (const taskDir of taskDirs) {
    const taskToml = await readFile(path.join(taskDir, "task.toml"), "utf8");
    const instruction = await readFile(path.join(taskDir, "instruction.md"), "utf8");
    const parsedToml = parseHarborTaskToml(taskToml);
    const dirName = path.basename(taskDir);
    const taskId = parsedToml.task_id ?? dirName;
    if (filter !== null) {
      const matchedKey = filter.has(taskId)
        ? taskId
        : filter.has(dirName)
          ? dirName
          : undefined;
      if (matchedKey === undefined) continue;
      matchedFilter.add(matchedKey);
    }
    const sel = selection.get(taskId) ?? selection.get(dirName);
    const split = sel?.split ?? normalizeSelectionSplit(parsedToml.split);
    const category = sel?.category ?? parsedToml.category;
    const source = sel?.source ?? parsedToml.source;
    const digest = parsedToml.name !== undefined ? datasetMeta.digests[parsedToml.name] : undefined;

    tasks.push({
      task_id: taskId,
      task_dir: taskDir,
      ...(category !== undefined ? { category } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(parsedToml.skill !== undefined ? { skill: parsedToml.skill } : {}),
      ...(split !== undefined ? { split } : {}),
      ...(digest !== undefined ? { digest } : {}),
      instruction,
      rubric: await harborRubric(taskDir),
      task_toml: taskToml,
    });
  }

  if (filter !== null) {
    const missing = [...filter].filter((id) => !matchedFilter.has(id));
    if (missing.length > 0) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Requested Harbor task_id(s) not found: ${missing.join(", ")}.`,
      );
    }
  }

  const benchmarkId = opts.benchmark_id?.trim()
    ? opts.benchmark_id.trim()
    : sanitizeBenchmarkId(datasetMeta.name ?? path.basename(root));
  if (!isValidBenchmarkId(benchmarkId)) {
    throw new BenchmarkError(400, "benchmark_manifest_invalid", "Manifest id is invalid.");
  }

  const payload: HarborRefBenchmarkImportPayload = {
    format: "harbor_ref",
    benchmark_id: benchmarkId,
    ...(datasetMeta.name !== undefined ? { title: datasetMeta.name } : {}),
    ...(datasetMeta.description !== undefined ? { description: datasetMeta.description } : {}),
    ...(datasetMeta.version !== undefined ? { version: datasetMeta.version } : {}),
    ...(opts.runs !== undefined ? { runs: opts.runs } : {}),
    source_dir: root,
    ...(datasetToml !== undefined ? { dataset_toml: datasetToml } : {}),
    tasks,
  };
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new BenchmarkError(
      413,
      "payload_too_large",
      "The import payload must not exceed 16 MiB.",
    );
  }
  return payload;
}

interface HandoffSnippet {
  l3_url?: string;
  console_token?: string;
}

async function resolveL3AndToken(
  opts: BenchmarkImportOptions,
  fx: BenchmarkImportEffects,
): Promise<{ l3_url: string; console_token: string }> {
  const l3FromOpts = opts.l3_url?.trim();
  const tokenFromOpts = opts.console_token?.trim();
  if (l3FromOpts && tokenFromOpts) {
    return { l3_url: l3FromOpts.replace(/\/$/, ""), console_token: tokenFromOpts };
  }

  const l3FromEnv = fx.env.PENGUIN_RSI_L3_URL?.trim();
  const tokenFromEnv = fx.env.PENGUIN_RSI_CONSOLE_TOKEN?.trim();
  if (l3FromEnv && tokenFromEnv) {
    return { l3_url: l3FromEnv.replace(/\/$/, ""), console_token: tokenFromEnv };
  }

  const defaultHandoffPath = path.join(
    fx.env.RSI_SERVER_HOME?.trim() || path.join(os.homedir(), ".penguin", "rsi-server"),
    "workbench-handoff.json",
  );
  const handoffPath =
    opts.handoffFile?.trim() || fx.env.PENGUIN_RSI_HANDOFF_FILE?.trim() || defaultHandoffPath;
  const handoffText = await fx.readTextFile(handoffPath);
  if (handoffText === null) {
    throw new Error(
      `l3_url and console_token are required, and handoff file was not found at ${handoffPath}`,
    );
  }
  let handoff: HandoffSnippet;
  try {
    handoff = JSON.parse(handoffText) as HandoffSnippet;
  } catch {
    throw new Error(`Handoff file is not valid JSON: ${handoffPath}`);
  }
  const l3_url = (l3FromOpts ?? l3FromEnv ?? handoff.l3_url)?.trim();
  const console_token = (tokenFromOpts ?? tokenFromEnv ?? handoff.console_token)?.trim();
  if (!l3_url || !console_token) {
    throw new Error("Handoff is missing l3_url or console_token.");
  }
  return { l3_url: l3_url.replace(/\/$/, ""), console_token };
}

export async function importBenchmarkDir(
  dirPath: string,
  opts: BenchmarkImportOptions,
  fx: BenchmarkImportEffects,
): Promise<BenchmarkImportResult> {
  try {
    const hasOfficialManifest = existsSync(path.join(path.resolve(dirPath), BENCHMARK_MANIFEST));
    if (
      hasOfficialManifest &&
      (opts.benchmark_id !== undefined || opts.tasks !== undefined || opts.runs !== undefined)
    ) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        "--id, --tasks, and --runs are only supported for Harbor benchmark imports.",
      );
    }
    const payload = hasOfficialManifest
      ? await collectOfficialBenchmarkFiles(dirPath)
      : await collectHarborBenchmark(dirPath, opts);
    const { l3_url, console_token } = await resolveL3AndToken(opts, fx);
    const res = await fx.fetch(`${l3_url}/console/v1/benchmarks/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${console_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.trim();
      try {
        const errBody = JSON.parse(text) as { error?: { message?: string; code?: string } };
        if (errBody.error?.message) detail = errBody.error.message;
      } catch {
        // keep raw text
      }
      return { ok: false, detail: `HTTP ${res.status}: ${detail}` };
    }
    const body = JSON.parse(text) as {
      benchmark?: {
        benchmark_id?: string;
        content_sha256?: string;
        case_ids?: string[];
        manifest?: { title?: string };
        split?: { diagnostic?: unknown; holdout?: unknown };
      };
    };
    const bench = body.benchmark;
    if (bench === undefined) {
      return { ok: false, detail: "Import response missing benchmark field." };
    }
    const split =
      bench.split &&
      Array.isArray(bench.split.diagnostic) &&
      Array.isArray(bench.split.holdout) &&
      bench.split.diagnostic.every((x): x is string => typeof x === "string") &&
      bench.split.holdout.every((x): x is string => typeof x === "string")
        ? { diagnostic: bench.split.diagnostic, holdout: bench.split.holdout }
        : undefined;
    const title =
      typeof bench.manifest?.title === "string" && bench.manifest.title.trim() !== ""
        ? bench.manifest.title
        : undefined;
    return {
      ok: true,
      benchmark_id: bench.benchmark_id,
      ...(title !== undefined ? { title } : {}),
      content_sha256: bench.content_sha256,
      case_count: Array.isArray(bench.case_ids) ? bench.case_ids.length : undefined,
      ...(split !== undefined ? { split } : {}),
    };
  } catch (err) {
    if (err instanceof BenchmarkError) {
      return { ok: false, detail: err.message };
    }
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
