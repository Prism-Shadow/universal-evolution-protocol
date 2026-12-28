import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { assertOwnerOnly, writeOwnerOnlyFile } from "../../service/secure-file.js";

/** The Codex provider, also used for optimization unless a separate provider is configured. */
export interface HarborProfile {
  url: string;
  apiKey: string;
  model: string;
  codexVersion?: string;
  revision: string;
}

function fileRevision(file: string, setting: string): string[] {
  try {
    const stat = statSync(file, { bigint: true });
    if (stat.isFile()) {
      return [path.resolve(file), String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs)];
    }
  } catch {
    // Do not include local paths in CLI errors.
  }
  throw new Error(`${setting} must point to a readable file.`);
}

/** Detect a stale listener without exposing file paths or hashing credentials. */
export function harborProfileRevision(file: string, model: string, version?: string, optimizerFile?: string): string {
  const fields = [...fileRevision(file, "RSI_EXPERIMENT_ENV_FILE"), model, version];
  if (optimizerFile) fields.push(...fileRevision(optimizerFile, "RSI_OPTIMIZER_ENV_FILE"));
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export interface OptimizerProfile extends Pick<HarborProfile, "url" | "apiKey" | "model"> {
  wireApi: "chat" | "responses";
}

function providerBase(value?: string): string | undefined {
  const base = new URL(value ?? "");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if ((base.protocol === "https:" || (base.protocol === "http:" && local)) &&
      !/\/(chat\/completions|responses)\/*$/i.test(base.pathname) &&
      !base.username && !base.password && !base.search && !base.hash) {
    return base.href.replace(/\/+$/, "");
  }
  return undefined;
}

/** Read L3-only settings. Never merge these into the Harbor environment or fall back on invalid input. */
export function readOptimizerProfile(file: string): OptimizerProfile {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error();
    assertOwnerOnly(file);
    const values = parseEnv(readFileSync(file, "utf8"));
    const { OPENAI_API_KEY: apiKey, OPENAI_MODEL: model, OPENAI_WIRE_API: wireApi = "responses" } = values;
    const url = providerBase(values.OPENAI_BASE_URL);
    if (url && apiKey && !/\s/.test(apiKey) && model && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)
      && (wireApi === "chat" || wireApi === "responses")) {
      return { url, apiKey, model, wireApi };
    }
  } catch {
    // Keep credentials, file names and parser diagnostics out of startup logs.
  }
  throw new Error("RSI_OPTIMIZER_ENV_FILE requires a private file with OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL and optional OPENAI_WIRE_API (responses or chat).");
}

export function readHarborProfile(file: string, model: string, codexVersion?: string, optimizerFile?: string): HarborProfile {
  // Harbor interprets a slash as a provider prefix and strips it before calling Codex.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model)) {
    throw new Error("Use an unprefixed model ID for the isolated Harbor runner.");
  }
  if (codexVersion !== undefined && !/^\d+\.\d+\.\d+$/.test(codexVersion)) {
    throw new Error("RSI_HARBOR_CODEX_VERSION must be a release version such as 0.178.0.");
  }
  // Never source a shell script, expand variables, or install these entries in process.env.
  const revision = harborProfileRevision(file, model, codexVersion, optimizerFile);
  try {
    const values = parseEnv(readFileSync(file, "utf8"));
    const short = values.apikey !== undefined || values.base_url !== undefined;
    if (short && (values.OPENAI_API_KEY !== undefined || values.OPENAI_BASE_URL !== undefined)) {
      throw new Error("Conflicting provider settings.");
    }
    const apiKey = short ? values.apikey : values.OPENAI_API_KEY;
    const url = providerBase(short ? values.base_url : values.OPENAI_BASE_URL);
    if (apiKey && !/\s/.test(apiKey) && url) {
      return { url, apiKey, model, codexVersion, revision };
    }
  } catch {
    // Neither parser diagnostics nor URLs are safe to include in a log.
  }
  throw new Error("RSI_EXPERIMENT_ENV_FILE requires one key and HTTPS base URL pair: apikey/base_url or OPENAI_API_KEY/OPENAI_BASE_URL.");
}

function homeRoot(dataDir: string, create: boolean): string | undefined {
  const root = path.resolve(dataDir, ".rsi-harbor-homes");
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unsafe Harbor home directory.");
  return stat ? root : undefined;
}

/** Only run while holding the L3 data directory lock, before accepting jobs. */
export function sweepHarborHomes(dataDir: string): void {
  const root = homeRoot(dataDir, false);
  if (!root) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^job-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      rmSync(path.join(root, entry.name), { recursive: true, force: true });
    }
  }
}

/** Harbor reads its own CLI configuration and may implicitly load a nearby .env. */
export async function withHarborHome<T>(
  dataDir: string,
  profile: HarborProfile,
  run: (env: NodeJS.ProcessEnv, cwd: string) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(path.join(homeRoot(dataDir, true)!, "job-"));
  try {
    const auth = path.join(home, "auth.json");
    writeOwnerOnlyFile(auth, JSON.stringify({ OPENAI_API_KEY: profile.apiKey }));
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
    return await run({
      ...env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, ".codex"),
      CODEX_AUTH_JSON_PATH: auth,
      OPENAI_BASE_URL: profile.url,
      PYTHON_DOTENV_DISABLED: "1",
      LITELLM_MODE: "PRODUCTION",
      LITELLM_LOCAL_MODEL_COST_MAP: "True",
    }, home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
