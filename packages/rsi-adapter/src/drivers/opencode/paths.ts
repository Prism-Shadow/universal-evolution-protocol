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
import os from "node:os";
import path from "node:path";

export interface OpenCodeLocations {
  dataDir: string;
  /** The OpenCode config directory itself (`…/opencode`), not its XDG parent. */
  configDir: string;
  /** Null when `OPENCODE_DB` is `:memory:` and there is no file to read. */
  dbPath: string | null;
  skillsDir: string;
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
  const home = input.home ?? os.homedir();
  const dataDir = path.resolve(
    blank(input.dataDir) ?? path.join(xdg(env, "XDG_DATA_HOME", home, path.join(".local", "share")), "opencode"),
  );
  const configDir = path.resolve(
    blank(input.configDir) ??
      blank(env.OPENCODE_CONFIG_DIR) ??
      path.join(xdg(env, "XDG_CONFIG_HOME", home, ".config"), "opencode"),
  );
  return {
    dataDir,
    configDir,
    dbPath: resolveDbPath(dataDir, blank(input.dbPath) ?? blank(env.OPENCODE_DB)),
    skillsDir: path.join(configDir, "skills"),
  };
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
