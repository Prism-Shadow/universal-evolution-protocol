import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { writeOwnerOnlyFile } from "../../service/secure-file.js";

/** An operator-selected provider shared by L3 and the Codex agent in Harbor. */
export interface HarborProfile {
  url: string;
  apiKey: string;
  model: string;
  codexVersion?: string;
  revision: string;
}

/** Detect a stale listener without exposing the file path or hashing credentials. */
export function harborProfileRevision(file: string, model: string, version?: string): string {
  try {
    const stat = statSync(file, { bigint: true });
    if (stat.isFile()) {
      return createHash("sha256").update(JSON.stringify([
        path.resolve(file), String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs), model, version,
      ])).digest("hex");
    }
  } catch {
    // Do not include local paths in CLI errors.
  }
  throw new Error("RSI_EXPERIMENT_ENV_FILE must point to a readable file.");
}

export function readHarborProfile(file: string, model: string, codexVersion?: string): HarborProfile {
  // Harbor interprets a slash as a provider prefix and strips it before calling Codex.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model)) {
    throw new Error("Use an unprefixed model ID for the isolated Harbor runner.");
  }
  if (codexVersion !== undefined && !/^\d+\.\d+\.\d+$/.test(codexVersion)) {
    throw new Error("RSI_HARBOR_CODEX_VERSION must be a release version such as 0.178.0.");
  }
  // Never source a shell script, expand variables, or install these entries in process.env.
  const revision = harborProfileRevision(file, model, codexVersion);
  try {
    const values = parseEnv(readFileSync(file, "utf8"));
    const short = values.apikey !== undefined || values.base_url !== undefined;
    if (short && (values.OPENAI_API_KEY !== undefined || values.OPENAI_BASE_URL !== undefined)) {
      throw new Error("Conflicting provider settings.");
    }
    const apiKey = short ? values.apikey : values.OPENAI_API_KEY;
    const base = new URL((short ? values.base_url : values.OPENAI_BASE_URL) ?? "");
    const allowedScheme =
      base.protocol === "https:" ||
      (base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname));
    if (apiKey && !/\s/.test(apiKey) && allowedScheme &&
        !/\/(chat\/completions|responses)\/*$/i.test(base.pathname) &&
        !base.username && !base.password && !base.search && !base.hash) {
      return { url: base.href.replace(/\/+$/, ""), apiKey, model, codexVersion, revision };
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
