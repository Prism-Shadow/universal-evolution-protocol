import path from "node:path";
import {
  BENCHMARK_MANIFEST,
  BenchmarkError,
  checkBenchmarkManifest,
  isValidBenchmarkId,
  serializeBenchmarkManifestToml,
  type BenchmarkManifest,
  type BenchmarkOrigin,
} from "./format.js";
import type { DecodedBenchmarkFile } from "./converter.js";

export const HARBOR_SIDECAR_FILE = "harbor.json";
const MAX_HARBOR_TASKS = 1_000;
const SLUG_SAFE = /[^A-Za-z0-9_-]+/g;

export type HarborSplitHint = "train" | "test" | "diagnostic" | "holdout";

export interface HarborRefTaskInput {
  task_id: string;
  case_id?: string;
  task_dir: string;
  category?: string;
  source?: string;
  skill?: string;
  split?: HarborSplitHint;
  instruction: string;
  rubric?: string;
  task_toml: string;
  digest?: string;
}

export interface HarborRefBenchmarkPayload {
  format: "harbor_ref";
  benchmark_id: string;
  title?: string;
  description?: string;
  version?: string;
  runs?: number;
  source_dir: string;
  dataset_toml?: string;
  tasks: readonly HarborRefTaskInput[];
}

export interface HarborTaskRef {
  task_id: string;
  task_dir: string;
  category?: string;
  source?: string;
  skill?: string;
  split?: HarborSplitHint;
  digest?: string;
}

export interface HarborBenchmarkConfig {
  format: "harbor_ref";
  source_dir: string;
  tasks: Record<string, HarborTaskRef>;
}

export interface ConvertedHarborBenchmark {
  benchmarkId: string;
  files: DecodedBenchmarkFile[];
  harborConfig: HarborBenchmarkConfig;
  split?: { diagnostic: string[]; holdout: string[] };
}

function assertAbsoluteSafePath(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
    throw new BenchmarkError(400, "invalid_request", `${label} must be a non-empty path.`);
  }
  if (!path.isAbsolute(raw)) {
    throw new BenchmarkError(400, "invalid_request", `${label} must be an absolute path.`);
  }
  return path.resolve(raw);
}

function assertContainedOrEqual(rootDir: string, childDir: string, label: string): void {
  const rel = path.relative(rootDir, childDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      `${label} must stay inside source_dir.`,
    );
  }
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === "#" && !inDouble && !inSingle) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseHarborDatasetToml(text: string): {
  name?: string;
  version?: string;
  description?: string;
  digests: Record<string, string>;
} {
  let section = "";
  let currentTask: { name?: string; digest?: string } | null = null;
  let name: string | undefined;
  let version: string | undefined;
  let description: string | undefined;
  const digests: Record<string, string> = {};

  const flushTask = () => {
    if (currentTask?.name !== undefined && currentTask.digest !== undefined) {
      digests[currentTask.name] = currentTask.digest;
    }
    currentTask = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line === "") continue;
    if (line.startsWith("[[") && line.endsWith("]]")) {
      flushTask();
      section = line.slice(2, -2).trim();
      if (section === "tasks") currentTask = {};
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      flushTask();
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = unquoteTomlString(line.slice(eq + 1));
    if (section === "dataset") {
      if (key === "name" && val !== "") name = val;
      if (key === "version" && val !== "") version = val;
      if (key === "description" && val !== "") description = val;
    } else if (section === "tasks" && currentTask !== null) {
      if (key === "name" && val !== "") {
        currentTask.name = val;
      } else if (key === "digest" && val !== "") {
        currentTask.digest = val;
      }
    }
  }
  flushTask();

  return {
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    digests,
  };
}

export function parseHarborTaskToml(text: string): {
  name?: string;
  task_id?: string;
  category?: string;
  source?: string;
  skill?: string;
  split?: string;
} {
  let section = "";
  let name: string | undefined;
  let taskId: string | undefined;
  let category: string | undefined;
  let source: string | undefined;
  let skill: string | undefined;
  let split: string | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line === "") continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = unquoteTomlString(line.slice(eq + 1));
    if (val === "") continue;
    if (section === "task" && key === "name") name = val;
    if (section === "metadata") {
      if (key === "rsi_task_id") taskId = val;
      else if (key === "rsi_category") category = val;
      else if (key === "source") source = val;
      else if (key === "rsi_skill") skill = val;
      else if (key === "rsi_split" || key === "split") split = val;
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(skill !== undefined ? { skill } : {}),
    ...(split !== undefined ? { split } : {}),
  };
}

function slugifyCaseSuffix(raw: string): string {
  const cleaned = raw.replace(SLUG_SAFE, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "case" : cleaned.slice(0, 48);
}

function caseDirName(index: number, rawCaseId: string | undefined, taskId: string): string {
  if (rawCaseId !== undefined && /^CASE-\d+-[A-Za-z0-9_-]+$/.test(rawCaseId)) {
    return rawCaseId;
  }
  const num = String(index + 1).padStart(3, "0");
  return `CASE-${num}-${slugifyCaseSuffix(taskId)}`;
}

function formatHarborRubric(task: HarborRefTaskInput, parsedToml: ReturnType<typeof parseHarborTaskToml>): string {
  if (task.rubric !== undefined) {
    if (typeof task.rubric !== "string" || !task.rubric.trim() || task.rubric.includes("\0")) {
      throw new BenchmarkError(400, "invalid_request", "Harbor rubric must be non-empty text.");
    }
    return task.rubric.replace(/^\uFEFF/, "");
  }
  const lines = [`# Harbor Task Verification: ${task.task_id}`, ""];
  lines.push("Evaluated by Harbor deterministic verifier (`tests/test.sh` -> `/logs/verifier/reward.txt`, scaled 0..100).");
  const category = task.category ?? parsedToml.category;
  const source = task.source ?? parsedToml.source;
  const skill = task.skill ?? parsedToml.skill;
  if (source !== undefined) lines.push(`- Source: ${source}`);
  if (category !== undefined) lines.push(`- Category: ${category}`);
  if (skill !== undefined) lines.push(`- Skill: ${skill}`);
  if (task.split !== undefined) lines.push(`- Split hint: ${task.split}`);
  if (task.digest !== undefined) lines.push(`- Digest: ${task.digest}`);
  return `${lines.join("\n")}\n`;
}

function normalizeSplitHint(raw: unknown): HarborSplitHint | undefined {
  if (raw === "train" || raw === "test" || raw === "diagnostic" || raw === "holdout") {
    return raw;
  }
  return undefined;
}

export function convertHarborRefToOfficial(
  payload: HarborRefBenchmarkPayload,
  _nowIso: string,
  allowComparisonSplits = false,
  origin?: BenchmarkOrigin,
): ConvertedHarborBenchmark {
  const benchmarkId = typeof payload.benchmark_id === "string" ? payload.benchmark_id.trim() : "";
  if (!isValidBenchmarkId(benchmarkId)) {
    throw new BenchmarkError(400, "invalid_request", "benchmark_id is missing or invalid.");
  }
  const sourceDir = assertAbsoluteSafePath(payload.source_dir, "source_dir");
  if (!Array.isArray(payload.tasks) || payload.tasks.length < 2) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      "Harbor benchmark import requires at least 2 tasks.",
    );
  }
  if (payload.tasks.length > MAX_HARBOR_TASKS) {
    throw new BenchmarkError(
      400,
      "invalid_request",
      `Harbor benchmark import supports at most ${MAX_HARBOR_TASKS} tasks.`,
    );
  }

  const datasetMeta =
    typeof payload.dataset_toml === "string" && payload.dataset_toml.trim() !== ""
      ? parseHarborDatasetToml(payload.dataset_toml)
      : { digests: {} as Record<string, string> };

  const title = (
    typeof payload.title === "string" && payload.title.trim() !== ""
      ? payload.title.trim()
      : datasetMeta.name ?? benchmarkId
  ).slice(0, 200);
  const rawDesc =
    typeof payload.description === "string" && payload.description.trim() !== ""
      ? payload.description.trim()
      : datasetMeta.description;
  const description = rawDesc !== undefined ? rawDesc.slice(0, 2000) : undefined;
  const version =
    typeof payload.version === "string" && payload.version.trim() !== ""
      ? payload.version.trim()
      : datasetMeta.version ?? "1.0.0";
  const runs =
    typeof payload.runs === "number" && Number.isInteger(payload.runs) && payload.runs >= 2
      ? Math.min(1000, payload.runs)
      : 2;

  const manifest: BenchmarkManifest = {
    id: benchmarkId,
    title,
    ...(description !== undefined ? { description } : {}),
    version,
    status: "published",
    runs,
    origin: origin ?? {
      kind: "manual",
      path: sourceDir,
    },
  };
  checkBenchmarkManifest(manifest);

  const files: DecodedBenchmarkFile[] = [
    {
      rel_path: BENCHMARK_MANIFEST,
      bytes: Buffer.from(serializeBenchmarkManifestToml(manifest), "utf8"),
    },
  ];
  const harborTasks: Record<string, HarborTaskRef> = {};
  const seenTaskIds = new Set<string>();
  const seenCaseIds = new Set<string>();
  const diagnosticHints: string[] = [];
  const holdoutHints: string[] = [];

  payload.tasks.forEach((rawTask, index) => {
    if (typeof rawTask !== "object" || rawTask === null) {
      throw new BenchmarkError(400, "invalid_request", "Each Harbor task entry must be an object.");
    }
    const taskId = typeof rawTask.task_id === "string" ? rawTask.task_id.trim() : "";
    if (taskId === "" || taskId.includes("/") || taskId.includes("\\") || taskId.includes("..")) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Invalid Harbor task_id ${JSON.stringify(rawTask.task_id)}.`,
      );
    }
    if (seenTaskIds.has(taskId)) {
      throw new BenchmarkError(400, "invalid_request", `Duplicate Harbor task_id ${taskId}.`);
    }
    seenTaskIds.add(taskId);

    const taskDir = assertAbsoluteSafePath(rawTask.task_dir, `tasks[${index}].task_dir`);
    assertContainedOrEqual(sourceDir, taskDir, `tasks[${index}].task_dir`);

    if (typeof rawTask.instruction !== "string" || rawTask.instruction.trim() === "") {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Harbor task ${taskId} is missing non-empty instruction.`,
      );
    }
    if (typeof rawTask.task_toml !== "string" || rawTask.task_toml.trim() === "") {
      throw new BenchmarkError(
        400,
        "invalid_request",
        `Harbor task ${taskId} is missing task_toml.`,
      );
    }

    const parsedToml = parseHarborTaskToml(rawTask.task_toml);
    let caseId = caseDirName(index, rawTask.case_id, taskId);
    if (seenCaseIds.has(caseId)) {
      caseId = `${caseId}-${index + 1}`;
    }
    seenCaseIds.add(caseId);

    const splitHint =
      normalizeSplitHint(rawTask.split) ?? normalizeSplitHint(parsedToml.split);
    const category = rawTask.category ?? parsedToml.category;
    const source = rawTask.source ?? parsedToml.source;
    const skill = rawTask.skill ?? parsedToml.skill;
    const digest =
      rawTask.digest ??
      (parsedToml.name !== undefined ? datasetMeta.digests[parsedToml.name] : undefined);

    harborTasks[caseId] = {
      task_id: taskId,
      task_dir: taskDir,
      ...(category !== undefined ? { category } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(splitHint !== undefined ? { split: splitHint } : {}),
      ...(digest !== undefined ? { digest } : {}),
    };

    if (splitHint === "diagnostic" || splitHint === "train") {
      diagnosticHints.push(caseId);
    } else if (splitHint === "holdout" || splitHint === "test") {
      holdoutHints.push(caseId);
    }

    const statementText = rawTask.instruction.endsWith("\n")
      ? rawTask.instruction
      : `${rawTask.instruction}\n`;
    files.push(
      {
        rel_path: `${caseId}/statement/README.md`,
        bytes: Buffer.from(statementText, "utf8"),
      },
      {
        rel_path: `${caseId}/rubric/README.md`,
        bytes: Buffer.from(formatHarborRubric(rawTask, parsedToml), "utf8"),
      },
    );
  });

  const allCases = Object.keys(harborTasks).sort();
  const hasExplicitHints = diagnosticHints.length > 0 || holdoutHints.length > 0;
  if (hasExplicitHints) {
    if (diagnosticHints.length + holdoutHints.length !== allCases.length) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        "Harbor split hints must cover either all tasks or none.",
      );
    }
    if (
      diagnosticHints.length === 0 ||
      holdoutHints.length === 0 ||
      (!allowComparisonSplits && Math.abs(diagnosticHints.length - holdoutHints.length) > 1)
    ) {
      throw new BenchmarkError(
        400,
        "invalid_request",
        "Harbor train/test split hints must be balanced (at most one case apart).",
      );
    }
  }

  return {
    benchmarkId,
    files,
    harborConfig: {
      format: "harbor_ref",
      source_dir: sourceDir,
      tasks: harborTasks,
    },
    ...(hasExplicitHints
      ? {
          split: {
            diagnostic: [...diagnosticHints].sort(),
            holdout: [...holdoutHints].sort(),
          },
        }
      : {}),
  };
}

export function validateHarborBenchmarkConfig(raw: unknown): HarborBenchmarkConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new BenchmarkError(400, "invalid_request", "Harbor config must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "harbor_ref") {
    throw new BenchmarkError(400, "invalid_request", "Unsupported Harbor config format.");
  }
  const sourceDir = assertAbsoluteSafePath(obj.source_dir, "harbor.source_dir");
  if (typeof obj.tasks !== "object" || obj.tasks === null || Array.isArray(obj.tasks)) {
    throw new BenchmarkError(400, "invalid_request", "harbor.tasks must be an object.");
  }
  const tasks: Record<string, HarborTaskRef> = {};
  for (const [caseId, entry] of Object.entries(obj.tasks as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new BenchmarkError(400, "invalid_request", `Invalid harbor task entry for ${caseId}.`);
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.task_id !== "string" || rec.task_id === "") {
      throw new BenchmarkError(400, "invalid_request", `Missing task_id for ${caseId}.`);
    }
    const taskDir = assertAbsoluteSafePath(rec.task_dir, `harbor.tasks[${caseId}].task_dir`);
    assertContainedOrEqual(sourceDir, taskDir, `harbor.tasks[${caseId}].task_dir`);
    const splitHint = normalizeSplitHint(rec.split);
    tasks[caseId] = {
      task_id: rec.task_id,
      task_dir: taskDir,
      ...(typeof rec.category === "string" ? { category: rec.category } : {}),
      ...(typeof rec.source === "string" ? { source: rec.source } : {}),
      ...(typeof rec.skill === "string" ? { skill: rec.skill } : {}),
      ...(splitHint !== undefined ? { split: splitHint } : {}),
      ...(typeof rec.digest === "string" ? { digest: rec.digest } : {}),
    };
  }
  return {
    format: "harbor_ref",
    source_dir: sourceDir,
    tasks,
  };
}
