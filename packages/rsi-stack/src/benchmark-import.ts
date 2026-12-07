import { isUtf8 } from "node:buffer";
import { lstat, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertNoExecutableEvaluator,
  BENCHMARK_MANIFEST,
  BenchmarkError,
  checkBenchmarkManifest,
  isValidBenchmarkId,
  parseBenchmarkManifestToml,
  RSI_SIDECAR_DIR,
  SCOREBOARD_FILE,
  type BenchmarkFileInput,
  type OfficialBenchmarkImportPayload,
} from "@prismshadow/rsi-server";

const MAX_FILES = 500;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface BenchmarkImportOptions {
  l3_url?: string;
  console_token?: string;
  handoffFile?: string;
}

export interface BenchmarkImportEffects {
  fetch: typeof fetch;
  readTextFile: (filePath: string) => Promise<string | null>;
  env: NodeJS.ProcessEnv;
}

export interface BenchmarkImportResult {
  ok: boolean;
  benchmark_id?: string;
  content_sha256?: string;
  case_count?: number;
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

function extractTopLevelTomlId(manifestText: string): string | null {
  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    if (line.startsWith("[")) break;
    const m = /^id\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (m?.[1]) return m[1];
  }
  return null;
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

  const payload: OfficialBenchmarkImportPayload = {
    format: "official",
    benchmark_id: manifest.id,
    files,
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
    const payload = await collectOfficialBenchmarkFiles(dirPath);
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
      };
    };
    const bench = body.benchmark;
    if (bench === undefined) {
      return { ok: false, detail: "Import response missing benchmark field." };
    }
    return {
      ok: true,
      benchmark_id: bench.benchmark_id,
      content_sha256: bench.content_sha256,
      case_count: Array.isArray(bench.case_ids) ? bench.case_ids.length : undefined,
    };
  } catch (err) {
    if (err instanceof BenchmarkError) {
      return { ok: false, detail: err.message };
    }
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}