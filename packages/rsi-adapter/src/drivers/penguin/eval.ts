/**
 * Penguin eval cell.
 *
 * Official isolation is the PenguinHarness Docker image (`hiyouga/penguinharness`), whose
 * command is `penguin server` and whose data root is `/data` (`PENGUIN_HOME`). The image
 * entrypoint chowns only the top of that root to uid 1000, then drops privileges, unless
 * `docker run --user` skips the drop. `penguin run` talks to that server and auto-starts
 * one on the data root when none is locked. `--json` prints `{sessionId, status, text}`.
 *
 * Skills load from `<PENGUIN_HOME>/projects/<project>/agents/<agent>/agent_state/skills/<name>/`.
 * Model credentials live in `<PENGUIN_HOME>/projects/<project>/.project_config.toml` (mode 0600).
 * Nothing else from the host data root is copied: not `web.db`, not `.vault.toml`.
 *
 * `eval.run` is offered only when `inspectIsolation` finds this image. There is no host
 * `penguin run` fallback: the CLI's default approval mode is `allow-all`.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  type EvalBackend,
  type EvalBackendCommand,
  type EvalHomeLayout,
} from "@prismshadow/rsi-eval-cell";

/** Official image. Override with `RSI_PENGUIN_EVAL_IMAGE` when a pinned tag is required. */
export const DEFAULT_PENGUIN_EVAL_IMAGE = "hiyouga/penguinharness:latest";

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function penguinHomeLayout(projectId: string, agentId: string): EvalHomeLayout {
  const state = (home: string): string =>
    path.join(home, "projects", projectId, "agents", agentId, "agent_state");
  return {
    skillDir: (home, skillName) => path.join(state(home), "skills", skillName),
    promptFile: (home, bindingId) => path.join(state(home), "prompts", `${bindingId}.md`),
    agentsFile: (home, bindingId) =>
      bindingId === "system" || bindingId === "AGENTS"
        ? path.join(state(home), "AGENTS.md")
        : null,
    loopFile: (home) => path.join(state(home), "loop.json"),
  };
}

/**
 * The container user that can read a mode-0600 credential.
 * A non-root host runs as itself, so 0600 stays 0600. Root (and Windows) runs as the
 * image user 1000; the copied file is then 0644, because the entrypoint does not chown
 * nested files and uid 1000 would otherwise be unable to read them.
 */
export function penguinContainerUser(): { user: string; loosenCredential: boolean } {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
    return { user: "1000:1000", loosenCredential: true };
  }
  return {
    user: `${process.getuid()}:${process.getgid?.() ?? 1000}`,
    loosenCredential: false,
  };
}

/** Copy the one Project credential file into the cell. Missing file is not an error. */
export function copyPenguinProjectConfig(input: {
  penguinDataDir: string;
  projectId: string;
  cellHome: string;
  loosenCredential: boolean;
}): void {
  if (!ID.test(input.projectId)) return;
  const source = path.join(
    input.penguinDataDir,
    "projects",
    input.projectId,
    ".project_config.toml",
  );
  if (!existsSync(source)) return;
  const destDir = path.join(input.cellHome, "projects", input.projectId);
  mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, ".project_config.toml");
  copyFileSync(source, dest);
  if (process.platform !== "win32") {
    chmodSync(dest, input.loosenCredential ? 0o644 : 0o600);
  }
}

/** Last JSON object on stdout that carries `sessionId`, matching `penguin run --json`. */
export function parsePenguinSessionId(stdout: string): string | null {
  const chunks = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  const whole = stdout.trim();
  if (whole.startsWith("{") && whole.endsWith("}")) chunks.push(whole);
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(chunks[i]!) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const sessionId = (parsed as { sessionId?: unknown }).sessionId;
      if (typeof sessionId === "string" && sessionId !== "") return sessionId;
    } catch {
      continue;
    }
  }
  return null;
}

export function penguinDockerCommand(input: {
  image?: string;
  work: string;
  home: string;
  tmp: string;
  prompt: string;
  projectId: string;
  agentId: string;
  user?: string;
}): EvalBackendCommand {
  const user = input.user ?? penguinContainerUser().user;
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
      `${input.home}:/data`,
      "-v",
      `${input.tmp}:/rsi/tmp`,
      "-e",
      "HOME=/rsi/tmp",
      "-e",
      "TMPDIR=/rsi/tmp",
      "-e",
      "PENGUIN_HOME=/data",
      "-e",
      `PENGUIN_PROJECT_ID=${input.projectId}`,
      "-e",
      `PENGUIN_AGENT_ID=${input.agentId}`,
      "-w",
      "/work",
      input.image ?? DEFAULT_PENGUIN_EVAL_IMAGE,
      "penguin",
      "run",
      "--json",
      "--approve",
      "allow-all",
      "--workspace",
      "/work",
      "--project-id",
      input.projectId,
      "--agent-id",
      input.agentId,
      "-m",
      input.prompt,
    ],
  };
}

export function penguinDockerBackend(input: {
  image: string;
  projectId: string;
  agentId: string;
}): EvalBackend {
  const { user } = penguinContainerUser();
  return {
    kind: "docker",
    command: ({ work, home, tmp, prompt }) =>
      penguinDockerCommand({
        image: input.image,
        work,
        home,
        tmp,
        prompt: prompt ?? "",
        projectId: input.projectId,
        agentId: input.agentId,
        user,
      }),
  };
}
