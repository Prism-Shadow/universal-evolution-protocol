/**
 * Paths Claude Code documents for a config directory.
 *
 * The default directory is `~/.claude`. `CLAUDE_CONFIG_DIR` moves personal settings, session
 * history, plugins, and `.claude.json` off that default
 * (https://code.claude.com/docs/en/claude-directory).
 *
 * Transcripts are `<config>/projects/<dir>/<session-id>.jsonl`. `<dir>` is the working directory
 * with non-alphanumeric characters replaced by `-`. Names longer than 200 characters are
 * truncated and given a hash of the full path; the hash algorithm is not specified, so listing
 * scans `projects/` instead of recomputing that name
 * (https://code.claude.com/docs/en/sessions).
 *
 * Personal skills are `<config>/skills/<name>/SKILL.md`. Project skills are `<cwd>/.claude/skills/`
 * and are not this driver's single skills root
 * (https://code.claude.com/docs/en/agent-sdk/skills).
 *
 * User hooks live in `<config>/settings.json`
 * (https://code.claude.com/docs/en/hooks).
 *
 * Login credentials are `<config>/.credentials.json`
 * (https://code.claude.com/docs/en/claude-directory).
 */
import path from "node:path";

/** Documented cap before Claude Code appends a hash. The hash itself is unspecified. */
const CLAUDE_PROJECT_DIR_MAX = 200;

const CLAUDE_SETTINGS_FILE = "settings.json";
const CLAUDE_CREDENTIALS_FILE = ".credentials.json";

/** Non-alphanumeric characters become `-`. Returns null when the documented hash suffix would apply. */
export function claudeProjectDirName(cwd: string): string | null {
  const name = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
  if (name.length > CLAUDE_PROJECT_DIR_MAX) return null;
  return name;
}

export function claudeProjectsDir(configDir: string): string {
  return path.join(configDir, "projects");
}

export function claudeSkillsDir(configDir: string): string {
  return path.join(configDir, "skills");
}

export function claudeSettingsPath(configDir: string): string {
  return path.join(configDir, CLAUDE_SETTINGS_FILE);
}

export function claudeCredentialsPath(configDir: string): string {
  return path.join(configDir, CLAUDE_CREDENTIALS_FILE);
}
