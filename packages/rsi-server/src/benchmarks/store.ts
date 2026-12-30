import { createHash, randomBytes } from "node:crypto";
import { computeBenchmarkContentSha256 } from "@prismshadow/rsi-protocol";
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ReleaseImports } from "./release-import.js";
import { convertExplicitGroups, inspectWorkbenchSource } from "./workbench-source.js";
import {
  convertPr48BenchmarkToOfficial,
  type BenchmarkFileInput,
  type DecodedBenchmarkFile,
  type Pr48LegacyPayload,
} from "./converter.js";
import {
  convertHarborRefToOfficial,
  HARBOR_SIDECAR_FILE,
  validateHarborBenchmarkConfig,
  type HarborBenchmarkConfig,
  type HarborRefBenchmarkPayload,
} from "./harbor.js";
import {
  appendScoreboardYaml,
  assertNoExecutableEvaluator,
  BENCHMARK_MANIFEST,
  BenchmarkError,
  emptyScoreboardYaml,
  hashBenchmarkDirectory,
  isValidBenchmarkId,
  parseBenchmarkManifestToml,
  parseScoreboardYaml,
  RSI_SIDECAR_DIR,
  SCOREBOARD_FILE,
  type BenchmarkManifest,
  type BenchmarkScoreboardEvaluation,
} from "./format.js";

export interface BenchmarkSplit {
  diagnostic: string[];
  holdout: string[];
  updated_at: string;
}

export interface BenchmarkCaseSummary {
  case_id: string;
  statement: string;
  rubric: string;
  workspace_files: string[];
}

export interface BenchmarkWorkspaceFile {
  rel_path: string;
  encoding: "utf8" | "base64" | null;
  content: string;
  bytes: number;
  /** True when the file exceeded the per-file or total content cap. */
  truncated?: boolean;
}

export interface BenchmarkSummary {
  benchmark_id: string;
  project_id: string;
  manifest: BenchmarkManifest;
  content_sha256: string;
  case_ids: string[];
  split: BenchmarkSplit;
  split_digest?: string;
  evaluations_count: number;
  allow_uneven_split?: true;
}

export interface BenchmarkDetail extends BenchmarkSummary {
  cases: BenchmarkCaseSummary[];
  evaluations: BenchmarkScoreboardEvaluation[];
}

export interface OfficialBenchmarkImportPayload {
  format: "official";
  split?: Pick<BenchmarkSplit, "diagnostic" | "holdout">;
  benchmark_id: string;
  files: readonly BenchmarkFileInput[];
}

export interface Pr48BenchmarkImportPayload extends Pr48LegacyPayload {
  format: "pr48_legacy";
}

export type HarborRefBenchmarkImportPayload = HarborRefBenchmarkPayload;

export type BenchmarkImportPayload =
  | OfficialBenchmarkImportPayload
  | Pr48BenchmarkImportPayload
  | HarborRefBenchmarkImportPayload;

interface PreparedBenchmark {
  benchmarkId: string;
  format: BenchmarkImportPayload["format"];
  files: DecodedBenchmarkFile[];
  explicitGroups: boolean;
  split?: Pick<BenchmarkSplit, "diagnostic" | "holdout">;
  harborConfig?: HarborBenchmarkConfig;
  releaseFolder?: string;
}

const SPLIT_FILE = "split.json";
const EXPERIMENTS_SIDECAR_DIR = "experiments";
const MAX_WORKSPACE_FILE_BYTES = 256 * 1024;
const MAX_WORKSPACE_TOTAL_BYTES = 2 * 1024 * 1024;

function defaultSplit(caseIds: readonly string[], nowIso: string): BenchmarkSplit {
  const ordered = [...caseIds].sort();
  if (ordered.length <= 1) {
    return { diagnostic: [...ordered], holdout: [], updated_at: nowIso };
  }
  const splitPoint = Math.max(1, Math.floor(ordered.length / 2));
  return {
    diagnostic: ordered.slice(0, splitPoint),
    holdout: ordered.slice(splitPoint),
    updated_at: nowIso,
  };
}

function validateSplit(
  split: { diagnostic: unknown; holdout: unknown },
  allCases: readonly string[],
  allowComparisonSplits = false,
): {
  diagnostic: string[];
  holdout: string[];
} {
  if (!Array.isArray(split.diagnostic) || !Array.isArray(split.holdout)) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "diagnostic and holdout must be string arrays.",
    );
  }
  const diag = split.diagnostic.map((x) => {
    if (typeof x !== "string" || x === "") {
      throw new BenchmarkError(
        400,
        "invalid_request",
        "diagnostic case ids must be non-empty strings.",
      );
    }
    return x;
  });
  const hold = split.holdout.map((x) => {
    if (typeof x !== "string" || x === "") {
      throw new BenchmarkError(
        400,
        "invalid_request",
        "holdout case ids must be non-empty strings.",
      );
    }
    return x;
  });
  const diagSet = new Set(diag);
  const holdSet = new Set(hold);
  if (diagSet.size !== diag.length || holdSet.size !== hold.length) {
    throw new BenchmarkError(400, "invalid_request", "Split arrays must not contain duplicates.");
  }
  for (const id of diagSet) {
    if (holdSet.has(id)) {
      throw new BenchmarkError(400, "invalid_request", `Case ${id} cannot appear in both splits.`);
    }
  }
  if (diagSet.size === 0 || holdSet.size === 0) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "Split must contain at least one case on each side.",
    );
  }
  if (!allowComparisonSplits && Math.abs(diagSet.size - holdSet.size) > 1) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "Diagnostic and holdout splits must be balanced (at most one case apart).",
    );
  }
  const expected = new Set(allCases);
  if (diagSet.size + holdSet.size !== expected.size) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "Split must cover every Benchmark case exactly once.",
    );
  }
  for (const id of expected) {
    if (!diagSet.has(id) && !holdSet.has(id)) {
      throw new BenchmarkError(400, "invalid_request", `Split is missing case ${id}.`);
    }
  }
  return { diagnostic: [...diagSet].sort(), holdout: [...holdSet].sort() };
}

// Pin operator-selected directories at startup. A Console request cannot add a root.
function localHarborRoots() {
  const roots = new Map<string, string>();
  for (const entry of (process.env.RSI_HARBOR_ROOTS ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue;
    try {
      const root = path.resolve(entry);
      const real = fs.realpathSync.native(root);
      if (real !== path.parse(real).root && fs.statSync(real).isDirectory()) roots.set(root, real);
    } catch { /* Unavailable roots grant no access. */ }
  }
  return roots;
}

async function checkHarborPaths(config: HarborBenchmarkConfig, roots: ReadonlyMap<string, string>) {
  const denied = new BenchmarkError(403, "harbor_root_not_allowed",
    "Use a trusted local Harbor dataset configured in RSI_HARBOR_ROOTS on the server.");
  const checkDirectory = async (dir: string, expected: string) => {
    const actual = await realpath(dir).catch(() => null);
    if (!actual || path.relative(expected, actual) !== "" || !(await stat(actual).catch(() => null))?.isDirectory()) {
      throw denied;
    }
  };
  for (const [root, real] of roots) {
    const rel = path.relative(root, config.source_dir);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) continue;
    const source = path.join(real, rel);
    await checkDirectory(config.source_dir, source);
    for (const task of Object.values(config.tasks)) {
      // The payload and sidecar parsers already require lexical containment.
      const subdir = path.relative(config.source_dir, task.task_dir);
      if (!subdir) throw denied;
      await checkDirectory(task.task_dir, path.join(source, subdir));
    }
    return;
  }
  throw denied;
}

export class BenchmarkStore {
  private readonly rootDir: string;
  private readonly harborRoots = localHarborRoots();
  private readonly releases = new ReleaseImports();
  private readonly scoreboardWrites = new Map<string, Promise<void>>();

  constructor(
    dataDir: string,
    private readonly allowComparisonSplits = false,
    private readonly allowUnevenHarborSplits = false,
  ) {
    this.rootDir = path.join(path.resolve(dataDir), "benchmarks");
  }

  private get acceptUnevenHarborImport(): boolean {
    return this.allowComparisonSplits || this.allowUnevenHarborSplits;
  }

  private projectDir(projectId: string): string {
    return path.join(this.rootDir, projectId);
  }

  private benchDir(projectId: string, benchmarkId: string): string {
    if (!isValidBenchmarkId(benchmarkId)) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Invalid benchmark_id ${JSON.stringify(benchmarkId)}.`,
      );
    }
    return path.join(this.projectDir(projectId), benchmarkId);
  }

  async importGroups(projectId: string, body: Record<string, unknown>, at: string) {
    const { files, benchmarkId, manifest, split, all, payload } = convertExplicitGroups(body,at);
    validateSplit(split, all, true);
    const content_sha256 = computeBenchmarkContentSha256(files);
    const split_digest = createHash("sha256").update(JSON.stringify(split)).digest("hex");
    const summary = { benchmark_id: benchmarkId, name: manifest.title, content_sha256, split_digest,
      diagnostic: split.diagnostic.length, holdout: split.holdout.length };
    if (fs.existsSync(this.benchDir(projectId, benchmarkId))) {
      const prior = await this.getBenchmarkSummary(projectId, benchmarkId);
      if (prior.content_sha256 !== content_sha256 || prior.split.diagnostic.join() !== split.diagnostic.join() ||
          prior.split.holdout.join() !== split.holdout.join()) {
        throw new BenchmarkError(409, "benchmark_in_use", "Benchmark differs. Choose a new version ID.");
      }
      return { ...summary, reused: true };
    }
    if (body.preview !== false) return summary;
    await this.importBenchmark(projectId, { ...payload, split }, at, () => true, true);
    return summary;
  }

  async prepareWorkbenchSource(body: Record<string,unknown>, now: string) {
    const { benchmarkId, name, status, format, case_ids, decoded, splits, snapshot_sha } = await inspectWorkbenchSource(body,now);
    const checked = splits.map(split => validateSplit(split,case_ids,true));
    const requiresSplit = !checked.length;
    if (requiresSplit && body.preview !== true) {
      throw new BenchmarkError(400, "split_required", "请先指定训练集和独立测试集。");
    }
    const { diagnostic, holdout } = checked[0] ?? { diagnostic:[], holdout:[] };
    const split = { diagnostic,holdout };
    if (checked.some(partition => JSON.stringify(partition) !== JSON.stringify(split))) {
      throw new BenchmarkError(400, "invalid_request", "训练集和测试集的划分冲突。");
    }
    const split_digest = createHash("sha256").update(JSON.stringify(split)).digest("hex");
    const content_sha256 = computeBenchmarkContentSha256(decoded);
    const preview = { benchmark_id:benchmarkId, name, status, format, case_ids, split, content_sha256, split_digest,
      ...(requiresSplit ? { needs_split: true } : {}),
      ...(format === "harbor" && status === "published" ? { grading: "text_rubric" } : {}),
      diagnostic:diagnostic.length, holdout:holdout.length, runtime_verified:false,
      ...(snapshot_sha ? {snapshot_sha} : {}) };
    if (body.preview === false && (body.expected_content_sha256 !== content_sha256 || body.expected_split_digest !== split_digest)) {
      throw new BenchmarkError(409, "benchmark_changed", "题库或划分已变化，请重新预检。");
    }
    const payload: OfficialBenchmarkImportPayload = { format:"official", benchmark_id:benchmarkId, split,
      files:decoded.map(({rel_path,bytes}) => ({rel_path,encoding:"base64",content:bytes.toString("base64")})) };
    return {preview,payload};
  }

  async importRelease(projectId: string, tokenId: string, body: Record<string,unknown>, nowIso: string,
    isReferenced: (projectId: string, benchmarkId: string) => boolean) {
    const result = await this.releases.request(this.projectDir(projectId),JSON.stringify([projectId,tokenId]),body);
    if (result.status !== 201) return result;
    const { converted, folder } = result.ready;
    try {
      const benchmark = await this.saveBenchmark(projectId, nowIso, isReferenced, {
        ...converted, format: "harbor_ref", explicitGroups: true, releaseFolder: folder,
      });
      return {status:201,benchmark} as const;
    } finally {
      await result.cleanup();
    }
  }

  async importBenchmark(
    projectId: string,
    payload: unknown,
    nowIso: string,
    isReferenced: (projectId: string, benchmarkId: string) => boolean,
    explicitGroups = false,
  ): Promise<BenchmarkSummary> {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new BenchmarkError(400, "invalid_request", "Import payload must be a JSON object.");
    }
    const obj = payload as Record<string, unknown>;
    let benchmarkId: string;
    let decodedFiles: DecodedBenchmarkFile[];
    let harborConfig: HarborBenchmarkConfig | undefined;
    let explicitSplit: { diagnostic: string[]; holdout: string[] } | undefined;

    if (obj.format === "pr48_legacy") {
      const converted = convertPr48BenchmarkToOfficial(obj as Pr48LegacyPayload, nowIso);
      benchmarkId = converted.benchmarkId;
      decodedFiles = converted.files;
      if (obj.split !== undefined) {
        if (!obj.split || typeof obj.split !== "object" || Array.isArray(obj.split) || !("diagnostic" in obj.split) || !("holdout" in obj.split)) {
          throw new BenchmarkError(400, "invalid_request", "Expected explicit training and test groups.");
        }
        explicitSplit = validateSplit(obj.split, decodedFiles.flatMap(file =>
          file.rel_path.endsWith("/statement/README.md") ? [file.rel_path.split("/")[0]!] : []), explicitGroups);
      }
    } else if (obj.format === "harbor_ref") {
      const converted = convertHarborRefToOfficial(
        obj as unknown as HarborRefBenchmarkPayload,
        nowIso,
        this.acceptUnevenHarborImport,
      );
      benchmarkId = converted.benchmarkId;
      decodedFiles = converted.files;
      harborConfig = converted.harborConfig;
      await checkHarborPaths(harborConfig, this.harborRoots);
      explicitSplit = converted.split;
    } else if (obj.format === "official") {
      const rawId = typeof obj.benchmark_id === "string" ? obj.benchmark_id.trim() : "";
      if (!isValidBenchmarkId(rawId)) {
        throw new BenchmarkError(400, "invalid_request", "benchmark_id is missing or invalid.");
      }
      if (!Array.isArray(obj.files) || obj.files.length === 0) {
        throw new BenchmarkError(400, "invalid_request", "files must be a non-empty array.");
      }
      if (obj.files.length > 500) {
        throw new BenchmarkError(400, "invalid_request", "files must not exceed 500 entries.");
      }
      benchmarkId = rawId;
      decodedFiles = [];
      const seen = new Set<string>();
      for (const item of obj.files) {
        if (typeof item !== "object" || item === null) {
          throw new BenchmarkError(400, "invalid_request", "Each file entry must be an object.");
        }
        const f = item as BenchmarkFileInput;
        if (typeof f.content !== "string") {
          throw new BenchmarkError(400, "invalid_request", "Each file content must be a string.");
        }
        if (f.encoding !== undefined && f.encoding !== "utf8" && f.encoding !== "base64") {
          throw new BenchmarkError(
            400,
            "invalid_request",
            "Each file encoding must be utf8 or base64.",
          );
        }
        const relPath = assertSafeRelPath(f.rel_path);
        if (seen.has(relPath)) {
          throw new BenchmarkError(400, "invalid_request", "Duplicate benchmark file.");
        }
        seen.add(relPath);
        assertNoExecutableEvaluator(relPath);
        const bytes =
          f.encoding === "base64" ? decodeStrictBase64(f.content) : Buffer.from(f.content, "utf8");
        decodedFiles.push({ rel_path: relPath, bytes });
      }
      if (obj.split !== undefined) {
        const split = obj.split as Partial<BenchmarkSplit> | null;
        explicitSplit = validateSplit({ diagnostic: split?.diagnostic, holdout: split?.holdout },
          decodedFiles.flatMap(file => /^CASE-[^/]+\/statement\/README\.md$/.test(file.rel_path) ? [file.rel_path.split("/")[0]!] : []), true);
        explicitGroups = true;
      }
    } else {
      throw new BenchmarkError(
        400,
        "invalid_request",
        'format must be "official", "pr48_legacy", or "harbor_ref".',
      );
    }

    return this.saveBenchmark(projectId, nowIso, isReferenced, {
      benchmarkId, format: obj.format, files: decodedFiles, explicitGroups, split: explicitSplit, harborConfig,
    });
  }

  private async saveBenchmark(
    projectId: string, nowIso: string, isReferenced: (projectId: string, benchmarkId: string) => boolean,
    prepared: PreparedBenchmark,
  ): Promise<BenchmarkSummary> {
    const { benchmarkId, format, files: decodedFiles, explicitGroups, split: explicitSplit, harborConfig, releaseFolder } = prepared;
    const seenDecoded = new Set<string>();
    for (const file of decodedFiles) {
      if (seenDecoded.has(file.rel_path)) {
        throw new BenchmarkError(400, "invalid_request", "Duplicate benchmark file.");
      }
      seenDecoded.add(file.rel_path);
    }

    const manifestFile = decodedFiles.find((f) => f.rel_path === BENCHMARK_MANIFEST);
    if (manifestFile === undefined) {
      throw new BenchmarkError(400, "benchmark_manifest_invalid", `Missing ${BENCHMARK_MANIFEST}.`);
    }
    // Validate without reserializing the bytes covered by rsi-benchmark-v1.
    parseBenchmarkManifestToml(manifestFile.bytes.toString("utf8"), benchmarkId);

    const projDir = this.projectDir(projectId);
    await mkdir(projDir, { recursive: true });
    const stageDir = path.join(projDir, `.tmp-${benchmarkId}-${randomBytes(6).toString("hex")}`);
    const targetDir = this.benchDir(projectId, benchmarkId);
    try {
      await mkdir(stageDir, { recursive: true });
      for (const file of decodedFiles) {
        if (file.rel_path.startsWith(".") || file.rel_path === SCOREBOARD_FILE) continue;
        const abs = path.join(stageDir, ...file.rel_path.split("/"));
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, file.bytes, { mode: 0o644 });
      }
      await writeFile(path.join(stageDir, SCOREBOARD_FILE), emptyScoreboardYaml(), "utf8");

      const caseIds = await listCaseIds(stageDir);
      if (caseIds.length === 0) {
        throw new BenchmarkError(
          400,
          "invalid_request",
          "Benchmark must contain at least one CASE-* directory.",
        );
      }

      const sidecarDir = path.join(stageDir, RSI_SIDECAR_DIR);
      await mkdir(sidecarDir, { recursive: true });
      await writeFile(
        path.join(sidecarDir, "import.json"),
        JSON.stringify({ imported_at: nowIso, format }),
        "utf8",
      );
      const initialSplit =
        explicitSplit !== undefined
          ? { ...validateSplit(explicitSplit, caseIds, explicitGroups || (format === "harbor_ref" && this.acceptUnevenHarborImport)), updated_at: nowIso }
          : defaultSplit(caseIds, nowIso);
      await writeFile(
        path.join(sidecarDir, SPLIT_FILE),
        `${JSON.stringify(initialSplit, null, 2)}\n`,
        "utf8",
      );
      if (explicitGroups) await writeFile(path.join(sidecarDir, "explicit-groups"), "1");
      if (harborConfig !== undefined) {
        await writeFile(
          path.join(sidecarDir, HARBOR_SIDECAR_FILE),
          `${JSON.stringify(harborConfig, null, 2)}\n`,
          "utf8",
        );
      }

      if (fs.existsSync(targetDir)) {
        if (explicitGroups) {
          const prior = await this.getBenchmarkSummary(projectId, benchmarkId);
          if ((!releaseFolder || (fs.existsSync(path.join(targetDir, RSI_SIDECAR_DIR, "release")) &&
              fs.existsSync(path.join(targetDir, RSI_SIDECAR_DIR, HARBOR_SIDECAR_FILE)))) &&
              prior.content_sha256 === await hashBenchmarkDirectory(stageDir) &&
              prior.split.diagnostic.join() === initialSplit.diagnostic.join() && prior.split.holdout.join() === initialSplit.holdout.join()) {
            await rm(stageDir, { recursive: true });
            return prior;
          }
        }
        if (explicitGroups || fs.existsSync(path.join(targetDir, RSI_SIDECAR_DIR, "explicit-groups")) || isReferenced(projectId, benchmarkId)) {
          throw new BenchmarkError(
            409,
            "benchmark_in_use",
            `Benchmark ${benchmarkId} is referenced by an experiment; import it under a new benchmark_id.`,
          );
        }
        await rm(targetDir, { recursive: true, force: true });
      }
      if (releaseFolder) await rename(releaseFolder, path.join(sidecarDir,"release"));
      await rename(stageDir, targetDir);
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    return this.getBenchmarkSummary(projectId, benchmarkId);
  }

  async listBenchmarks(projectId: string): Promise<BenchmarkSummary[]> {
    const projDir = this.projectDir(projectId);
    const entries = await readdir(projDir, { withFileTypes: true }).catch(() => []);
    const summaries: BenchmarkSummary[] = [];
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || !isValidBenchmarkId(entry.name)) {
        continue;
      }
      const benchPath = path.join(projDir, entry.name, BENCHMARK_MANIFEST);
      if (!fs.existsSync(benchPath)) continue;
      summaries.push(await this.getBenchmarkSummary(projectId, entry.name));
    }
    return summaries;
  }

  async getBenchmarkSummary(projectId: string, benchmarkId: string): Promise<BenchmarkSummary> {
    const { evaluations: _, ...summary } = await this.readBenchmark(projectId, benchmarkId);
    return summary;
  }

  private async readBenchmark(projectId: string, benchmarkId: string): Promise<Omit<BenchmarkDetail, "cases">> {
    const dir = this.benchDir(projectId, benchmarkId);
    if (!fs.existsSync(path.join(dir, BENCHMARK_MANIFEST))) {
      throw new BenchmarkError(
        404,
        "benchmark_not_found",
        `No benchmark ${benchmarkId} in Project ${projectId}.`,
      );
    }
    const manifestText = await readFile(path.join(dir, BENCHMARK_MANIFEST), "utf8");
    const parsed = parseBenchmarkManifestToml(manifestText, benchmarkId);
    const manifest: BenchmarkManifest = {
      ...parsed,
      runs: Math.max(2, parsed.runs ?? 2),
      origin: parsed.origin ?? { kind: "zip" },
    };
    const contentSha = await hashBenchmarkDirectory(dir);
    const caseIds = await listCaseIds(dir);
    const harbor = fs.existsSync(path.join(dir, RSI_SIDECAR_DIR, HARBOR_SIDECAR_FILE));
    const explicitGroups = fs.existsSync(path.join(dir, RSI_SIDECAR_DIR, "explicit-groups"));
    if (explicitGroups && !fs.existsSync(path.join(dir, RSI_SIDECAR_DIR, SPLIT_FILE))) {
      throw new BenchmarkError(409, "split_missing", "The confirmed partition is missing.");
    }
    const split = await this.readOrInitSplit(projectId, benchmarkId, caseIds, harbor, explicitGroups);
    const evaluations = await this.readEvaluations(dir);
    return {
      benchmark_id: benchmarkId,
      project_id: projectId,
      manifest,
      content_sha256: contentSha,
      case_ids: caseIds,
      split,
      split_digest: createHash("sha256").update(JSON.stringify({diagnostic:split.diagnostic,holdout:split.holdout})).digest("hex"),
      evaluations_count: evaluations.length,
      ...(explicitGroups || (harbor && this.allowUnevenHarborSplits) ? { allow_uneven_split: true } : {}),
      evaluations,
    };
  }

  async getBenchmarkDetail(projectId: string, benchmarkId: string): Promise<BenchmarkDetail> {
    const summary = await this.readBenchmark(projectId, benchmarkId);
    const dir = this.benchDir(projectId, benchmarkId);
    const cases: BenchmarkCaseSummary[] = [];
    for (const caseId of summary.case_ids) {
      cases.push(await readCaseSummary(dir, caseId));
    }
    return { ...summary, cases };
  }

  async getCaseDetail(
    projectId: string,
    benchmarkId: string,
    caseId: string,
  ): Promise<{
    benchmark_id: string;
    case: BenchmarkCaseSummary;
    workspace: BenchmarkWorkspaceFile[];
    evaluations: Array<{
      time: string;
      version: number | string;
      agent_id: string | null;
      score: number;
      runs: BenchmarkScoreboardEvaluation["cases"][number]["runs"];
    }>;
  }> {
    const detail = await this.getBenchmarkDetail(projectId, benchmarkId);
    const found = detail.cases.find((c) => c.case_id === caseId);
    if (found === undefined) {
      throw new BenchmarkError(
        404,
        "case_not_found",
        `No case ${caseId} in benchmark ${benchmarkId}.`,
      );
    }
    const caseEvals = detail.evaluations.flatMap((ev) => {
      const hit = ev.cases.find((c) => c.case === caseId);
      if (hit === undefined) return [];
      return [
        {
          time: ev.time,
          version: ev.version,
          agent_id: ev.agentId,
          score: hit.score,
          runs: hit.runs,
        },
      ];
    });
    return {
      benchmark_id: benchmarkId,
      case: found,
      workspace: await readCaseWorkspace(this.benchDir(projectId, benchmarkId), caseId),
      evaluations: caseEvals,
    };
  }

  async readSplit(projectId: string, benchmarkId: string): Promise<BenchmarkSplit> {
    const summary = await this.getBenchmarkSummary(projectId, benchmarkId);
    return summary.split;
  }

  async validateSplitFor(
    projectId: string,
    benchmarkId: string,
    body: { diagnostic: unknown; holdout: unknown },
    nowIso: string,
  ): Promise<BenchmarkSplit> {
    const dir = this.benchDir(projectId, benchmarkId);
    if (!fs.existsSync(path.join(dir, BENCHMARK_MANIFEST))) {
      throw new BenchmarkError(
        404,
        "benchmark_not_found",
        `No benchmark ${benchmarkId} in Project ${projectId}.`,
      );
    }
    const caseIds = await listCaseIds(dir);
    const allowUneven = this.allowUnevenHarborSplits && fs.existsSync(path.join(dir, RSI_SIDECAR_DIR, HARBOR_SIDECAR_FILE));
    const normalized = validateSplit(body, caseIds, allowUneven);
    return { ...normalized, updated_at: nowIso };
  }

  async updateSplit(
    projectId: string,
    benchmarkId: string,
    body: { diagnostic: unknown; holdout: unknown },
    nowIso: string,
  ): Promise<BenchmarkSplit> {
    const next = await this.validateSplitFor(projectId, benchmarkId, body, nowIso);
    const sidecarDir = path.join(this.benchDir(projectId, benchmarkId), RSI_SIDECAR_DIR);
    await mkdir(sidecarDir, { recursive: true });
    await writeFile(
      path.join(sidecarDir, SPLIT_FILE),
      `${JSON.stringify(next, null, 2)}\n`,
      "utf8",
    );
    return next;
  }

  async appendEvaluation(
    projectId: string,
    benchmarkId: string,
    evaluation: BenchmarkScoreboardEvaluation,
  ): Promise<void> {
    const dir = this.benchDir(projectId, benchmarkId);
    const sbPath = path.join(dir, SCOREBOARD_FILE);
    // Independent project runs can finish together. Keep the read, append and rename in one queue.
    const append = async () => {
      const existing = fs.existsSync(sbPath) ? await readFile(sbPath, "utf8") : emptyScoreboardYaml();
      const tmp = path.join(dir, RSI_SIDECAR_DIR, "scoreboard.tmp");
      await mkdir(path.dirname(tmp), { recursive: true });
      await writeFile(tmp, appendScoreboardYaml(existing, evaluation), "utf8");
      // Windows may refuse to replace the scoreboard while a concurrent reader has it
      // open. Retry only the atomic rename, keeping the queue and the original intact.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(tmp, sbPath);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || attempt >= 5) {
            throw error;
          }
          await delay(10 * 2 ** attempt);
        }
      }
    };
    const previous = this.scoreboardWrites.get(sbPath);
    const write = previous ? previous.then(append, append) : append();
    this.scoreboardWrites.set(sbPath, write);
    try { await write; }
    finally { if (this.scoreboardWrites.get(sbPath) === write) this.scoreboardWrites.delete(sbPath); }
  }

  async writeExperimentSidecar(
    projectId: string,
    benchmarkId: string,
    expId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const dir = path.join(
      this.benchDir(projectId, benchmarkId),
      RSI_SIDECAR_DIR,
      EXPERIMENTS_SIDECAR_DIR,
    );
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${expId}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  async readExperimentSidecar(
    projectId: string,
    benchmarkId: string,
    expId: string,
  ): Promise<Record<string, unknown> | null> {
    const file = path.join(
      this.benchDir(projectId, benchmarkId),
      RSI_SIDECAR_DIR,
      EXPERIMENTS_SIDECAR_DIR,
      `${expId}.json`,
    );
    if (!fs.existsSync(file)) return null;
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  }

  async readHarborConfig(
    projectId: string,
    benchmarkId: string,
  ): Promise<HarborBenchmarkConfig | null> {
    const file = path.join(
      this.benchDir(projectId, benchmarkId),
      RSI_SIDECAR_DIR,
      HARBOR_SIDECAR_FILE,
    );
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
    const config = validateHarborBenchmarkConfig(raw);
    const sidecar = path.dirname(file);
    // Only this benchmark's server-managed Release can use its private staging path.
    const roots = config.source_dir === path.join(sidecar, "release")
      ? new Map([[sidecar, await realpath(sidecar)]]) : this.harborRoots;
    await checkHarborPaths(config, roots);
    return config;
  }

  private async readOrInitSplit(
    projectId: string,
    benchmarkId: string,
    caseIds: readonly string[],
    harbor: boolean, explicitGroups: boolean,
  ): Promise<BenchmarkSplit> {
    const file = path.join(this.benchDir(projectId, benchmarkId), RSI_SIDECAR_DIR, SPLIT_FILE);
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<BenchmarkSplit>;
      // A one-case import is browsable but cannot start an experiment. Preserve its
      // generated partition instead of rewriting split.json on every read.
      if (caseIds.length === 1 && Array.isArray(parsed.diagnostic) && parsed.diagnostic.length === 1 &&
          parsed.diagnostic[0] === caseIds[0] && Array.isArray(parsed.holdout) && parsed.holdout.length === 0) {
        return defaultSplit(caseIds, typeof parsed.updated_at === "string" ? parsed.updated_at : "");
      }
      try {
        const checked = validateSplit(
          { diagnostic: parsed.diagnostic, holdout: parsed.holdout },
          // Disabling the opt-in must never reshuffle a saved Harbor test set.
          caseIds, explicitGroups || harbor || this.allowComparisonSplits,
        );
        return {
          ...checked,
          updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
        };
      } catch (error) {
        // Never replace an operator's explicit test partition on a validation error.
        if (explicitGroups || this.allowComparisonSplits || (harbor && this.allowUnevenHarborSplits)) throw error;
        // Re-initialize split if cases changed on disk.
      }
    }
    const next = defaultSplit(caseIds, new Date().toISOString());
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return next;
  }

  private async readEvaluations(dir: string): Promise<BenchmarkScoreboardEvaluation[]> {
    const sbPath = path.join(dir, SCOREBOARD_FILE);
    if (!fs.existsSync(sbPath)) return [];
    return parseScoreboardYaml(await readFile(sbPath, "utf8"));
  }
}

function assertSafeRelPath(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "Each file rel_path must be a non-empty string.",
    );
  }
  if (value.startsWith("/") || value.includes("\\") || value.includes(":")) {
    throw new BenchmarkError(400, "invalid_request", `Invalid file path ${JSON.stringify(value)}.`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new BenchmarkError(400, "invalid_request", `Invalid file path ${JSON.stringify(value)}.`);
  }
  return value;
}

function decodeStrictBase64(value: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new BenchmarkError(400, "invalid_request", "File content is not valid base64.");
  }
  return bytes;
}

async function listCaseIds(benchDir: string): Promise<string[]> {
  const entries = await readdir(benchDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("CASE-"))
    .map((entry) => entry.name)
    .sort();
}

async function readCaseSummary(benchDir: string, caseId: string): Promise<BenchmarkCaseSummary> {
  const caseDir = path.join(benchDir, caseId);
  const statement = await readOptionalText(path.join(caseDir, "statement", "README.md"));
  const rubric = await readOptionalText(path.join(caseDir, "rubric", "README.md"));
  const workspaceDir = path.join(caseDir, "workspace");
  const workspaceFiles: string[] = [];
  if (fs.existsSync(workspaceDir)) {
    const wsStat = await stat(workspaceDir);
    if (wsStat.isDirectory()) {
      await collectRelFiles(workspaceDir, "", workspaceFiles);
    }
  }
  return {
    case_id: caseId,
    statement,
    rubric,
    workspace_files: workspaceFiles.sort(),
  };
}

async function readCaseWorkspace(
  benchDir: string,
  caseId: string,
): Promise<BenchmarkWorkspaceFile[]> {
  const workspaceDir = path.join(benchDir, caseId, "workspace");
  if (!fs.existsSync(workspaceDir)) return [];
  const relFiles: string[] = [];
  await collectRelFiles(workspaceDir, "", relFiles);
  const files: BenchmarkWorkspaceFile[] = [];
  let total = 0;
  for (const rel of relFiles.sort()) {
    const full = path.join(workspaceDir, ...rel.split("/"));
    const info = await stat(full);
    if (!info.isFile()) continue;
    if (info.size > MAX_WORKSPACE_FILE_BYTES || total + info.size > MAX_WORKSPACE_TOTAL_BYTES) {
      const encodedBytes = Math.ceil(info.size / 3) * 4;
      total += encodedBytes;
      files.push({
        rel_path: rel,
        encoding: null,
        content: "",
        bytes: info.size,
        truncated: true,
      });
      continue;
    }
    const bytes = await readFile(full);
    const utf8 = isUtf8(bytes);
    const content = utf8 ? bytes.toString("utf8") : bytes.toString("base64");
    const encodedBytes = Buffer.byteLength(content, "utf8");
    if (total + encodedBytes > MAX_WORKSPACE_TOTAL_BYTES) {
      total += encodedBytes;
      files.push({
        rel_path: rel,
        encoding: null,
        content: "",
        bytes: bytes.length,
        truncated: true,
      });
      continue;
    }
    total += encodedBytes;
    files.push({
      rel_path: rel,
      encoding: utf8 ? "utf8" : "base64",
      content,
      bytes: bytes.length,
    });
  }
  return files;
}

async function readOptionalText(filePath: string): Promise<string> {
  if (!fs.existsSync(filePath)) return "";
  return readFile(filePath, "utf8");
}

async function collectRelFiles(dir: string, prefix: string, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) await collectRelFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
  }
}
