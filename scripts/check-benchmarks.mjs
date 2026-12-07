#!/usr/bin/env node
/**
 * Validates public benchmark directories and benchmarks/catalog.json.
 * @see benchmarks/README.md
 */
import { isUtf8 } from "node:buffer";
import { readdir, readFile, lstat, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNoExecutableEvaluator,
  BENCHMARK_MANIFEST,
  BenchmarkError,
  checkBenchmarkManifest,
  hashBenchmarkDirectory,
  isValidBenchmarkId,
  parseBenchmarkManifestToml,
  RSI_SIDECAR_DIR,
  SCOREBOARD_FILE,
} from "../packages/rsi-server/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLIC_ROOT = path.join(REPO_ROOT, "benchmarks", "public");
const CATALOG_PATH = path.join(REPO_ROOT, "benchmarks", "catalog.json");

const MAX_FILES = 500;
const MAX_IMPORT_PAYLOAD_BYTES = 16 * 1024 * 1024;

const SPDX_ALLOWLIST = new Set([
  "Apache-2.0",
  "MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CC0-1.0",
]);

const writeCatalog = process.argv.includes("--write-catalog");

function fail(message) {
  console.error(`benchmark check failed: ${message}`);
  process.exit(1);
}

function assertOk(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BenchmarkError) {
      fail(`${err.code}: ${err.message}`);
    }
    throw err;
  }
}

async function pathExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readNonEmpty(filePath, label) {
  const text = await readFile(filePath, "utf8");
  if (text.trim() === "") {
    fail(`${label} must be non-empty (${filePath})`);
  }
  return text;
}

/**
 * @returns {Promise<Array<{ rel_path: string; bytes: Buffer }>>}
 */
async function walkBenchmarkFiles(benchDir, relPrefix = "") {
  /** @type {Array<{ rel_path: string; bytes: Buffer }>} */
  const files = [];
  const entries = (await readdir(benchDir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(benchDir, entry.name);
    const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
    const stat = await lstat(abs);
    if (stat.isSymbolicLink()) {
      fail(`symlink not permitted: ${rel}`);
    }
    if (stat.isDirectory()) {
      files.push(...(await walkBenchmarkFiles(abs, rel)));
    } else if (stat.isFile()) {
      const bytes = await readFile(abs);
      assertOk(() => assertNoExecutableEvaluator(rel));
      files.push({ rel_path: rel, bytes });
    }
  }
  return files;
}

async function listCaseIds(benchDir) {
  const entries = await readdir(benchDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("CASE-"))
    .map((entry) => entry.name)
    .sort();
}

function encodeOfficialImportPayload(benchmarkId, files) {
  const payloadFiles = files
    .filter((f) => !f.rel_path.startsWith(".") && f.rel_path !== SCOREBOARD_FILE)
    .map((f) => {
      const utf8 = isUtf8(f.bytes);
      if (utf8) {
        return { rel_path: f.rel_path, content: f.bytes.toString("utf8") };
      }
      return {
        rel_path: f.rel_path,
        encoding: "base64",
        content: f.bytes.toString("base64"),
      };
    })
    .sort((a, b) => (a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0));
  return {
    format: "official",
    benchmark_id: benchmarkId,
    files: payloadFiles,
  };
}

/**
 * @param {string} dirName
 * @param {string} benchDir
 */
async function validatePublicBenchmark(dirName, benchDir) {
  if (!isValidBenchmarkId(dirName)) {
    fail(`invalid benchmark directory name ${JSON.stringify(dirName)}`);
  }

  if (await pathExists(path.join(benchDir, RSI_SIDECAR_DIR))) {
    fail(`${dirName}: committed ${RSI_SIDECAR_DIR}/ is forbidden in source benchmarks`);
  }
  if (await pathExists(path.join(benchDir, SCOREBOARD_FILE))) {
    fail(`${dirName}: committed ${SCOREBOARD_FILE} is forbidden in source benchmarks`);
  }

  const manifestPath = path.join(benchDir, BENCHMARK_MANIFEST);
  if (!(await pathExists(manifestPath))) {
    fail(`${dirName}: missing ${BENCHMARK_MANIFEST}`);
  }

  const manifestText = await readFile(manifestPath, "utf8");
  const manifest = assertOk(() => parseBenchmarkManifestToml(manifestText, dirName));
  assertOk(() => checkBenchmarkManifest(manifest));

  await readNonEmpty(path.join(benchDir, "LICENSE"), `${dirName}/LICENSE`);
  await readNonEmpty(path.join(benchDir, "PROVENANCE.md"), `${dirName}/PROVENANCE.md`);

  const caseIds = await listCaseIds(benchDir);
  if (caseIds.length === 0) {
    fail(`${dirName}: must contain at least one CASE-* directory`);
  }

  for (const caseId of caseIds) {
    await readNonEmpty(
      path.join(benchDir, caseId, "statement", "README.md"),
      `${dirName}/${caseId}/statement/README.md`,
    );
    await readNonEmpty(
      path.join(benchDir, caseId, "rubric", "README.md"),
      `${dirName}/${caseId}/rubric/README.md`,
    );
  }

  const files = await walkBenchmarkFiles(benchDir);
  if (files.length > MAX_FILES) {
    fail(`${dirName}: file count ${files.length} exceeds ${MAX_FILES}`);
  }

  const payload = encodeOfficialImportPayload(dirName, files);
  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (payloadBytes > MAX_IMPORT_PAYLOAD_BYTES) {
    fail(
      `${dirName}: encoded import payload ${payloadBytes} bytes exceeds ${MAX_IMPORT_PAYLOAD_BYTES}`,
    );
  }

  const contentSha256 = await hashBenchmarkDirectory(benchDir);
  return { id: dirName, case_count: caseIds.length, content_sha256: contentSha256 };
}

function sortCatalogBenchmarks(entries) {
  return [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function serializeCatalog(catalog) {
  const normalized = {
    version: 1,
    benchmarks: sortCatalogBenchmarks(catalog.benchmarks),
  };
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

async function loadPublicBenchmarkIds() {
  const entries = await readdir(PUBLIC_ROOT, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
}

async function main() {
  const dirNames = await loadPublicBenchmarkIds();
  if (dirNames.length === 0) {
    fail(`no benchmark directories under ${PUBLIC_ROOT}`);
  }

  /** @type {Array<{ id: string; case_count: number; content_sha256: string }>} */
  const computed = [];
  for (const dirName of dirNames) {
    const stats = await validatePublicBenchmark(dirName, path.join(PUBLIC_ROOT, dirName));
    computed.push(stats);
    console.log(
      `ok ${stats.id} cases=${stats.case_count} content_sha256=${stats.content_sha256} import_payload_ok`,
    );
  }

  let existingLicenses = new Map();
  if (await pathExists(CATALOG_PATH)) {
    try {
      const prev = JSON.parse(await readFile(CATALOG_PATH, "utf8"));
      if (Array.isArray(prev?.benchmarks)) {
        for (const item of prev.benchmarks) {
          if (typeof item?.id === "string" && typeof item?.license === "string") {
            existingLicenses.set(item.id, item.license);
          }
        }
      }
    } catch {
      // Ignore corrupt catalog when rewriting with --write-catalog
    }
  }

  const catalogBenchmarks = computed.map((row) => ({
    id: row.id,
    license: existingLicenses.get(row.id) ?? "Apache-2.0",
    case_count: row.case_count,
    content_sha256: row.content_sha256,
  }));

  if (writeCatalog) {
    await writeFile(
      CATALOG_PATH,
      serializeCatalog({ benchmarks: catalogBenchmarks }),
      "utf8",
    );
    console.log(`wrote ${CATALOG_PATH}`);
  }

  if (!(await pathExists(CATALOG_PATH))) {
    fail(`missing ${CATALOG_PATH}; run with --write-catalog`);
  }

  const rawCatalogText = await readFile(CATALOG_PATH, "utf8");
  let catalog;
  try {
    catalog = JSON.parse(rawCatalogText);
  } catch {
    fail(`invalid JSON in ${CATALOG_PATH}`);
  }

  if (!Array.isArray(catalog.benchmarks)) {
    fail(`${CATALOG_PATH} must contain a benchmarks array`);
  }

  const byId = new Map(computed.map((row) => [row.id, row]));
  const catalogIds = new Set();

  for (const entry of catalog.benchmarks) {
    if (typeof entry?.id !== "string") {
      fail(`catalog entry missing string id`);
    }
    if (catalogIds.has(entry.id)) {
      fail(`duplicate catalog id ${entry.id}`);
    }
    catalogIds.add(entry.id);

    if (typeof entry.license !== "string" || !SPDX_ALLOWLIST.has(entry.license)) {
      fail(`catalog ${entry.id}: license must be one of ${[...SPDX_ALLOWLIST].join(", ")}`);
    }

    const disk = byId.get(entry.id);
    if (disk === undefined) {
      fail(`catalog lists stale benchmark ${entry.id} not present under benchmarks/public/`);
    }
    if (entry.case_count !== disk.case_count) {
      fail(
        `catalog ${entry.id}: case_count ${entry.case_count} does not match disk ${disk.case_count}`,
      );
    }
    if (entry.content_sha256 !== disk.content_sha256) {
      fail(`catalog ${entry.id}: content_sha256 does not match computed hash`);
    }
  }

  for (const id of byId.keys()) {
    if (!catalogIds.has(id)) {
      fail(`benchmark ${id} missing from catalog.json`);
    }
  }

  if (rawCatalogText.replace(/\r\n/g, "\n") !== serializeCatalog(catalog)) {
    fail(
      `catalog.json is not in canonical form; run node scripts/check-benchmarks.mjs --write-catalog`,
    );
  }

  console.log(`catalog ok (${catalog.benchmarks.length} benchmark(s))`);
  console.log("benchmark check passed");
}

await main();