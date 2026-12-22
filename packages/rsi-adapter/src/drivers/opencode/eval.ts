/**
 * OpenCode eval cell.
 *
 * Isolation is `opencode run --standalone` inside a container. `--standalone` starts a private
 * server with this process's environment instead of the shared background service, which keeps
 * the first launcher's config and data (`opencode run --standalone` is the documented way to
 * honor `XDG_*` and `OPENCODE_CONFIG_DIR` for one shot). `--format json` prints one JSON object
 * per line, and each line carries `sessionID`. `--auto` approves permissions the config does
 * not deny; the container is the sandbox.
 *
 * The prompt is stdin. With a message argument, OpenCode also reads piped stdin and appends it,
 * and this cell always writes the prompt to stdin.
 *
 * The candidate skill is written at `<cell home>/config/opencode/skills/<name>/`, and the
 * container sets `XDG_CONFIG_HOME=/rsi/home/config`, which is the global skills root OpenCode
 * searches. Credentials are only `<data>/auth.json`, copied to `$XDG_DATA_HOME/opencode/auth.json`.
 * The database is not copied.
 *
 * No official OpenCode cell image is documented. `eval.run` stays false unless
 * `RSI_OPENCODE_EVAL_IMAGE` names an image this host can already run.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  inspectIsolation,
  type EvalBackend,
  type EvalBackendCommand,
  type EvalHomeLayout,
  type IsolationReport,
} from "@prismshadow/rsi-eval-cell";

export function opencodeHomeLayout(): EvalHomeLayout {
  return {
    skillDir: (home, skillName) => path.join(home, "config", "opencode", "skills", skillName),
    // The shared cell needs a place for prompt and loop bytes. OpenCode is not documented to
    // load either path; skills are the directory it does load.
    promptFile: (home, bindingId) => path.join(home, "rsi-prompts", `${bindingId}.md`),
    agentsFile: () => null,
    loopFile: (home) => path.join(home, "rsi-loop.json"),
  };
}

export function opencodeContainerUser(): { user: string; loosenCredential: boolean } {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
    return { user: "1000:1000", loosenCredential: true };
  }
  return {
    user: `${process.getuid()}:${process.getgid?.() ?? 1000}`,
    loosenCredential: false,
  };
}

/** Copy `auth.json` into the cell data dir. A missing file is not an error. */
export function copyOpenCodeAuth(input: {
  dataDir: string;
  cellHome: string;
  loosenCredential: boolean;
}): void {
  const source = path.join(input.dataDir, "auth.json");
  if (!existsSync(source)) return;
  const destDir = path.join(input.cellHome, "data", "opencode");
  mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "auth.json");
  copyFileSync(source, dest);
  if (process.platform !== "win32") {
    chmodSync(dest, input.loosenCredential ? 0o644 : 0o600);
  }
}

/** Last non-empty `sessionID` on a `--format json` line. */
export function parseOpenCodeSessionId(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const sessionId = (parsed as { sessionID?: unknown }).sessionID;
      if (typeof sessionId === "string" && sessionId !== "") return sessionId;
    } catch {
      continue;
    }
  }
  return null;
}

/** Only text emitted for this session is an answer. Ignore tool output and diagnostics. */
export function parseOpenCodeFinalOutput(stdout: string, sessionId: string): string | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    try {
      const event = JSON.parse(line);
      if (event?.type === "text" && event.sessionID === sessionId &&
          typeof event.part?.text === "string" && event.part.text.trim()) {
        return event.part.text;
      }
    } catch {
      // Non-JSON CLI diagnostics.
    }
  }
  return null;
}

export function opencodeDockerCommand(input: {
  image: string;
  work: string;
  home: string;
  tmp: string;
  user?: string;
}): EvalBackendCommand {
  const user = input.user ?? opencodeContainerUser().user;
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
      "XDG_CONFIG_HOME=/rsi/home/config",
      "-e",
      "XDG_DATA_HOME=/rsi/home/data",
      "-e",
      "XDG_STATE_HOME=/rsi/tmp/state",
      "-e",
      "XDG_CACHE_HOME=/rsi/tmp/cache",
      "-w",
      "/work",
      input.image,
      "opencode",
      "run",
      "--standalone",
      "--format",
      "json",
      "--auto",
    ],
  };
}

export function opencodeDockerBackend(image: string): EvalBackend {
  const { user } = opencodeContainerUser();
  return {
    kind: "docker",
    command: ({ work, home, tmp }) =>
      opencodeDockerCommand({ image, work, home, tmp, user }),
  };
}

/** Docker only counts when `image` is set and present. There is no host `opencode run` fallback. */
export function inspectOpenCodeIsolation(image: string | undefined): IsolationReport {
  if (image === undefined || image === "") {
    const probed = inspectIsolation({ image: () => false });
    return { ...probed, backend: null };
  }
  return inspectIsolation({}, image);
}
