/**
 * Isolated `claude -p` cell.
 *
 * Print mode is `claude -p --output-format json`. The sessions guide reads the answer with
 * `jq -r '.result'` and says that JSON also carries the session id
 * (https://code.claude.com/docs/en/sessions, https://code.claude.com/docs/en/cli-reference).
 * The session id key is `session_id` on hook input; transcript records use `sessionId`. Both are
 * accepted. A live process is not run from this package: `eval.run` is true only when Docker
 * can see an image the operator named with `RSI_CLAUDE_EVAL_IMAGE`. No official image name is
 * documented, so none is assumed.
 *
 * The cell sets `CLAUDE_CONFIG_DIR` to the mounted home. Personal skills load from
 * `<CLAUDE_CONFIG_DIR>/skills/<name>/SKILL.md`. Login state is `.credentials.json` in that
 * directory. `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` are forwarded only when the
 * host process already has them (https://code.claude.com/docs/en/settings-reference).
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { EvalBackend, EvalBackendCommand, EvalHomeLayout } from "@prismshadow/rsi-eval-cell";
import { claudeCredentialsPath } from "./paths.js";

/** Only `skillDir` is a directory Claude Code loads. The other paths satisfy the cell interface. */
export function claudeHomeLayout(): EvalHomeLayout {
  return {
    skillDir: (home, skillName) => path.join(home, "skills", skillName),
    promptFile: (home, bindingId) => path.join(home, "prompts", `${bindingId}.md`),
    agentsFile: () => null,
    loopFile: (home) => path.join(home, "loop.json"),
  };
}

export function claudeContainerUser(): { user: string; loosenCredential: boolean } {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
    return { user: "1000:1000", loosenCredential: true };
  }
  return {
    user: `${process.getuid()}:${process.getgid?.() ?? 1000}`,
    loosenCredential: false,
  };
}

/** Copy `.credentials.json` into the cell. A missing file is not an error. */
export function copyClaudeCredentials(input: {
  configDir: string;
  cellHome: string;
  loosenCredential: boolean;
}): void {
  const source = claudeCredentialsPath(input.configDir);
  if (!existsSync(source)) return;
  mkdirSync(input.cellHome, { recursive: true });
  const dest = claudeCredentialsPath(input.cellHome);
  copyFileSync(source, dest);
  if (process.platform !== "win32") chmodSync(dest, input.loosenCredential ? 0o644 : 0o600);
}

/**
 * Session id from `claude -p --output-format json`.
 * `.result` is the documented answer field. The id is `session_id` (hook input) or `sessionId`
 * (transcript records); the print-mode key spelling is not shown next to the `jq` example.
 */
export function parseClaudeSessionId(stdout: string): string | null {
  const parsed = lastObject(stdout);
  if (parsed === null) return null;
  for (const key of ["session_id", "sessionId"]) {
    const value = parsed[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/** The `.result` string from `claude -p --output-format json`. */
export function parseClaudeFinalOutput(stdout: string): string | null {
  const parsed = lastObject(stdout);
  if (parsed === null || typeof parsed.result !== "string" || parsed.result === "") return null;
  return parsed.result;
}

export function claudeDockerCommand(input: {
  image: string;
  work: string;
  home: string;
  tmp: string;
  user?: string;
  env?: NodeJS.ProcessEnv;
}): EvalBackendCommand {
  const user = input.user ?? claudeContainerUser().user;
  const env = input.env ?? process.env;
  const passThrough = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"].filter(
    (name) => env[name] !== undefined && env[name] !== "",
  );
  return {
    command: "docker",
    args: [
      "run",
      "-i",
      "--rm",
      "--pull=never",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=192",
      "--memory=1536m",
      "--cpus=2",
      "--user",
      user,
      "-v",
      `${input.work}:/work`,
      "-v",
      `${input.home}:/rsi/home`,
      "-v",
      `${input.tmp}:/rsi/tmp`,
      "-e",
      "HOME=/rsi/tmp",
      "-e",
      "TMPDIR=/rsi/tmp",
      "-e",
      "CLAUDE_CONFIG_DIR=/rsi/home",
      ...passThrough.flatMap((name) => ["-e", name]),
      "-w",
      "/work",
      input.image,
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "bypassPermissions",
      // The shared runner sends the prompt on stdin. Never repeat it in argv.
    ],
  };
}

export function claudeDockerBackend(input: { image: string }): EvalBackend {
  const { user } = claudeContainerUser();
  return {
    kind: "docker",
    command: ({ work, home, tmp }) =>
      claudeDockerCommand({
        image: input.image,
        work,
        home,
        tmp,
        user,
      }),
  };
}

function lastObject(stdout: string): Record<string, unknown> | null {
  const whole = stdout.trim();
  const chunks = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  if (whole.startsWith("{") && whole.endsWith("}")) chunks.push(whole);
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(chunks[i]!) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}
