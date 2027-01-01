/**
 * OpenCode locations confirmed from the current docs and `packages/core/src/global.ts`.
 *
 * Data (database, `auth.json`) is `$XDG_DATA_HOME/opencode`, or `~/.local/share/opencode`.
 * The database file is `opencode.db` there. `OPENCODE_DB` overrides it: `:memory:` is not a
 * file, an absolute path is used as written, and a relative path resolves under the data
 * directory (`opencode debug paths`).
 *
 * Config, including skills, is `OPENCODE_CONFIG_DIR` when set, otherwise
 * `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`. Global skills are `<config>/skills`.
 */
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface OpenCodeLocations {
  dataDir: string;
  /** The OpenCode config directory itself (`…/opencode`), not its XDG parent. */
  configDir: string;
  /** Null when `OPENCODE_DB` is `:memory:` and there is no file to read. */
  dbPath: string | null;
  skillsDir: string;
  configFiles: string[];
  extraSkillRoots: string[];
}

export interface OpenCodeLocationInput {
  dataDir?: string;
  configDir?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function resolveOpenCodeLocations(input: OpenCodeLocationInput = {}): OpenCodeLocations {
  const env = input.env ?? {};
  const home = blank(env.OPENCODE_TEST_HOME) ?? input.home ?? os.homedir();
  const dataDir = path.resolve(
    blank(input.dataDir) ??
      blank(env.RSI_OPENCODE_DATA_DIR) ??
      blank(env.RSI_ADAPTER_OPENCODE_DATA_DIR) ??
      blank(env.OPENCODE_DATA_DIR) ??
      path.join(xdg(env, "XDG_DATA_HOME", home, path.join(".local", "share")), "opencode"),
  );
  const configDir = path.resolve(
    blank(input.configDir) ??
      blank(env.RSI_ADAPTER_OPENCODE_CONFIG_DIR) ??
      blank(env.OPENCODE_CONFIG_DIR) ??
      path.join(xdg(env, "XDG_CONFIG_HOME", home, ".config"), "opencode"),
  );
  const dbPath = resolveDbPath(
    dataDir,
    blank(input.dbPath) ?? blank(env.RSI_ADAPTER_OPENCODE_DB) ?? blank(env.OPENCODE_DB),
  );
  return {
    dataDir,
    configDir,
    dbPath:
      dbPath === null
        ? null
        : existsSync(dbPath)
          ? dbPath
          : findChannelDb(dataDir),
    skillsDir: path.join(configDir, "skills"),
    configFiles: ["opencode.json", "opencode.jsonc"]
      .map((name) => path.join(configDir, name))
      .filter((file) => {
        try {
          return existsSync(file);
        } catch {
          return false;
        }
      }),
    extraSkillRoots: [path.join(home, ".claude", "skills"), path.join(home, ".agents", "skills")],
  };
}

function findChannelDb(dataDir: string): string | null {
  const preferred = path.join(dataDir, "opencode.db");
  if (existsSync(preferred)) return preferred;
  try {
    const matches = readdirSync(dataDir).filter((name) => /^opencode-.+\.db$/.test(name));
    if (matches.length === 1) return path.join(dataDir, matches[0]!);
  } catch {
    return preferred;
  }
  return preferred;
}

function resolveDbPath(dataDir: string, override: string | undefined): string | null {
  if (override === undefined) return path.join(dataDir, "opencode.db");
  if (override === ":memory:") return null;
  return path.isAbsolute(override) ? override : path.join(dataDir, override);
}

function xdg(env: NodeJS.ProcessEnv, name: string, home: string, fallback: string): string {
  return blank(env[name]) ?? path.join(home, fallback);
}

function blank(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return value;
}
