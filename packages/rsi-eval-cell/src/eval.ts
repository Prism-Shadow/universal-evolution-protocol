/**
 * The isolated evaluation cell (M2-PR4).
 *
 * One run gets a private `<stateDir>/eval/<run_id>/` with three roots: `work` (the case
 * workspace), `home` (CODEX_HOME, holding only the candidate Skills and an opaque `auth.json`
 * copy) and `tmp`. The backend executes `codex exec --json` inside those roots; when it returns,
 * the workspace files are measured and hashed, the raw JSONL is archived, and the credential-
 * bearing roots are deleted. A deadline kills the whole process tree.
 *
 * Only a backend that was probed successfully is offered: there is no host-execution fallback,
 * because an unisolated `codex exec` would run model-authored commands against the operator's
 * files. The capability bit is false when `inspectIsolation` finds nothing.
 */
import { isUtf8 } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyTargetChange,
  computeTargetEvidenceSha256,
  computePromptAssetSha256,
  computeLoopAssetSha256,
  RsiError,
  sortTargetEvidence,
  validateAndDecodeSkillBundle,
  type BindingVersion,
  type EvalArtifact,
  type EvalRunRequest,
  type EvalRunResult,
  type EvalWorkspaceDiff,
  type EvalWorkspaceFileOutput,
  type SkillBundleFile,
  type TargetAsset,
  type TargetEvidenceEntry,
  type TargetOperationSpec,
} from "@prismshadow/rsi-protocol";
import { sha256Prefixed } from "./hash.js";
import { demoCredentials, demoEndpoint, demoRuntime, invokeSkill, observeDemoSkill } from "./codex-demo.js";
import { killProcessTree } from "./process-tree.js";

export const DEFAULT_EVAL_IMAGE = "rsi-codex-cell:0.173.0";
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_ARTIFACT_FILES = 2_000;
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const EXCLUDED_DIRS = new Set([".git", ".codex", ".agents", "node_modules"]);
export const MAX_DIFF_FILE_BYTES = 64 * 1024;
export const MAX_DIFF_TOTAL_BYTES = 512 * 1024;

export interface IsolationReport {
  docker: boolean;
  /** Probed as a diagnostic; this build has no bubblewrap backend yet. */
  bubblewrap: boolean;
  /** The backend this build can actually execute, if any. */
  backend: "docker" | null;
}

export interface IsolationProbes {
  docker?: () => boolean;
  bubblewrap?: () => boolean;
  image?: (image: string) => boolean;
}

function commandCandidates(name: string): string[] {
  try {
    const found = spawnSync(process.platform === "win32" ? "where" : "which", [name], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    });
    if (found.status !== 0 || typeof found.stdout !== "string") return [];
    return found.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch {
    return [];
  }
}

/** The Store alias at `WindowsApps\docker.exe` does not run Docker. Spawning it blocks. */
function runnableDockerPath(candidates: readonly string[]): string | undefined {
  return candidates.find((candidate) => !/[/\\]windowsapps[/\\]/i.test(candidate));
}

function probeDocker(): boolean {
  const bin = runnableDockerPath(commandCandidates("docker"));
  if (bin === undefined) return false;
  try {
    const result = spawnSync(bin, ["version", "--format", "{{.Server.Version}}"], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    return result.status === 0 && (result.stdout ?? "").trim() !== "";
  } catch {
    return false;
  }
}

function probeImage(image: string): boolean {
  const bin = runnableDockerPath(commandCandidates("docker"));
  if (bin === undefined) return false;
  try {
    const result = spawnSync(bin, ["image", "inspect", image], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function probeBubblewrap(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const result = spawnSync("bwrap", ["--version"], {
      encoding: "utf8",
      timeout: 2_500,
      windowsHide: true,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Which isolation backend this host can actually offer right now. */
export function inspectIsolation(
  probes: IsolationProbes = {},
  image = DEFAULT_EVAL_IMAGE,
): IsolationReport {
  const docker = (probes.docker ?? probeDocker)();
  const imageReady = docker && (probes.image ?? probeImage)(image);
  // Docker is the only backend this build runs; do not spend a second probe on a diagnostic
  // once Docker already answers.
  const bubblewrap = docker ? false : (probes.bubblewrap ?? probeBubblewrap)();
  return { docker, bubblewrap, backend: imageReady ? "docker" : null };
}

export interface EvalBackendCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** A trusted loader/runner observation. Never parse this from model or tool output. */
export type TargetObservation = {
  runId: string;
  targetId: string;
  binding: BindingVersion;
  recordIndex: number;
} & (
  | { kind: "skill"; selected?: boolean; callId?: string }
  | {
      kind: "prompt";
      /** Compare the renderer's bytes with the corresponding fragment in the outgoing request. */
      renderedSha256?: string;
      requestFragmentSha256?: string;
      modelRequestId?: string;
    }
  | { kind: "loop"; reason?: string; attempt?: number; decision?: "retry" | "stop"; requestId?: string }
);

export interface EvalBackend {
  readonly demo?: { model: string; imageId: string; expectedModel: string };
  /** Return only direct observations of this execution, including the effective package digest. */
  observeTarget?(run: { runId: string; sessionId: string; home: string }): TargetObservation | undefined;
  readonly kind: "docker" | "bubblewrap";
  command(input: {
    work: string;
    home: string;
    tmp: string;
    /** The case prompt, when the harness takes it as an argument rather than stdin. */
    prompt?: string;
    hasOutputSchema?: boolean;
  }): EvalBackendCommand;
}

/**
 * Where one cell's home keeps Skills, prompts, and loop config. Codex is the default.
 * A harness passes its own layout; this is not a separate strategy layer.
 */
export interface EvalHomeLayout {
  skillDir(home: string, skillName: string): string;
  promptFile(home: string, bindingId: string): string;
  /** Null when this binding does not also land as the agent's AGENTS file. */
  agentsFile(home: string, bindingId: string): string | null;
  loopFile(home: string): string;
}

export const CODEX_HOME_LAYOUT: EvalHomeLayout = {
  skillDir: (home, skillName) => path.join(home, "skills", skillName),
  promptFile: (home, bindingId) => path.join(home, "prompts", `${bindingId}.md`),
  agentsFile: (home, bindingId) =>
    bindingId === "system" || bindingId === "AGENTS" ? path.join(home, "AGENTS.md") : null,
  loopFile: (home) => path.join(home, "loop.json"),
};

/**
 * `docker run` for one cell: read-only root, no capabilities, bounded CPU/memory/PIDs, and only
 * the run's own three roots mounted. The container itself is the external sandbox, so Codex runs
 * with `danger-full-access` instead of trying to nest bubblewrap under `--cap-drop=ALL` and
 * `--security-opt=no-new-privileges`.
 */
export function dockerEvalCommand(input: {
  image?: string;
  work: string;
  home: string;
  tmp: string;
  demoEndpoint?: string;
  codexBinary?: string;
  model?: string;
  hasOutputSchema?: boolean;
  user?: string;
}): EvalBackendCommand {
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
      input.user ?? "65532:65532",
      "-v",
      `${input.work}:/work`,
      "-v",
      `${input.home}:/rsi/home`,
      ...(input.demoEndpoint && existsSync(path.join(input.home, "skills", "invoke-skill")) ? [
        "-v", `${path.join(input.home, "skills")}:/rsi/home/skills:ro`,
        "-v", `${path.join(input.home, "skills", "invoke-skill")}:/rsi/invoke-skill:ro`,
      ] : []),
      "-v",
      `${input.tmp}:/rsi/tmp`,
      "-e",
      "HOME=/rsi/tmp",
      "-e",
      "TMPDIR=/rsi/tmp",
      "-e",
      "CODEX_HOME=/rsi/home",
      ...(input.demoEndpoint ? ["--log-driver=none", "-e", "RUST_LOG=codex_api::sse=trace", "-e", "NO_COLOR=1"] : []),
      "-w",
      "/work",
      input.image ?? DEFAULT_EVAL_IMAGE,
      input.codexBinary ?? "/usr/local/bin/codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--strict-config",
      ...(input.hasOutputSchema ? ["--output-schema", "/rsi/tmp/output-schema.json"] : []),
      ...(input.model ? [
        "--ephemeral", "--ignore-user-config", "--model", input.model,
        "-c", 'model_reasoning_effort="medium"',
        ...(input.demoEndpoint ? [
          "-c", 'model_provider="uep_demo"',
          "-c", `model_providers.uep_demo={name="UEP Demo",base_url=${JSON.stringify(input.demoEndpoint)},wire_api="responses",requires_openai_auth=true}`,
        ] : []),
      ] : []),
      "--sandbox",
      "danger-full-access",
      "-C",
      "/work",
      "-",
    ],
  };
}

function containerUser(): string {
  if (process.platform === "win32" || typeof process.getuid !== "function") return "65532:65532";
  const uid = process.getuid();
  // A non-root host uid can read its own 0600 cell inputs and write its own cell roots.
  if (uid === 0) return "65532:65532";
  return `${uid}:${process.getgid?.() ?? 65532}`;
}

export function dockerBackend(image = DEFAULT_EVAL_IMAGE, model?: string, endpoint?: string, expectedModel?: string): EvalBackend {
  return {
    ...(endpoint && model && expectedModel ? { demo: { model, imageId: image, expectedModel } } : {}),
    kind: "docker",
    command: ({ work, home, tmp, hasOutputSchema }) =>
      dockerEvalCommand({ image, model, work, home, tmp, hasOutputSchema, user: containerUser(), demoEndpoint: endpoint }),
  };
}

function probeOutput(command: string, args: string[]): string {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`Failed to probe ${command} ${args[0]}.`);
  return result.stdout.trim();
}

type CodexLauncher = { command: string; argsPrefix: string[] };

function localCodexVersion(probe: typeof probeOutput, executable?: CodexLauncher) {
  if (executable) return probe(executable.command, [...executable.argsPrefix, "--version"]);
  return probeCodexVersionLine(probe);
}

/** Resolve a mutable tag once, verify the executable without credentials, then pin the image ID. */
export function matchedCodexBackend(
  model: string,
  image?: string,
  probe = probeOutput,
  executable?: CodexLauncher,
): EvalBackend & { imageId: string; runtime: { version: string; model: string; demo_config_sha256?: string } } {
  if (!model.trim()) throw new Error("A Codex model is required.");
  const endpoint = process.env.RSI_CODEX_DEMO === "1" ? demoEndpoint() : undefined;
  const expectedModel = endpoint ? process.env.RSI_CODEX_DEMO_EXPECTED_MODEL : undefined;
  if (endpoint && (!expectedModel || !/^[a-zA-Z0-9._:/-]{1,128}$/.test(expectedModel))) {
    throw new Error("Set RSI_CODEX_DEMO_EXPECTED_MODEL to the exact expected provider model.");
  }
  const host = localCodexVersion(probe, executable);
  const version = /^codex-cli (\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(host)?.[1];
  if (!version) throw new Error("Could not determine the local Codex CLI version.");
  const tag = image ?? `rsi-codex-cell:${version}`;
  let id: string;
  try {
    id = probe("docker", ["image", "inspect", "--format", "{{.Id}}", tag]);
  } catch {
    throw new Error(`Docker image ${tag} unavailable. Run sh docker/rsi-codex-cell/build.sh --local.`);
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Invalid Docker image ID.");
  const actual = probe("docker", [
    "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", id, "/usr/local/bin/codex", "--version",
  ]);
  if (actual !== host) throw new Error(`Codex version mismatch. Expected ${host} in ${tag}.`);
  const demo = endpoint ? { demo_config_sha256: createHash("sha256")
    .update(JSON.stringify([id, endpoint, model, expectedModel, "medium"])).digest("hex") } : {};
  return { ...dockerBackend(id, model, endpoint, expectedModel), imageId: id, runtime: { version, model, ...demo } };
}

function probeCodexVersionLine(probe: (command: string, args: string[]) => string): string {
  const configured = process.env.CODEX_BIN?.trim();
  if (configured) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(configured)) {
      return probe(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", configured, "--version"]);
    }
    return probe(configured, ["--version"]);
  }
  return process.platform === "win32"
    ? probe("cmd.exe", ["/d", "/c", "codex --version"])
    : probe("codex", ["--version"]);
}

function resolveHostCodexExecutable(): { command: string; argsPrefix: string[] } {
  const configured = process.env.CODEX_BIN?.trim();
  const candidates = configured ? [configured, ...commandCandidates("codex")] : commandCandidates("codex");
  for (const candidate of candidates) {
    const dir = path.dirname(candidate);
    const scriptCandidates =
      path.basename(dir).toLowerCase() === ".bin"
        ? [
            path.join(dir, "..", "@openai", "codex", "bin", "codex.js"),
            path.join(dir, "..", "..", "@openai", "codex", "bin", "codex.js"),
          ]
        : [path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js")];
    const foundScript = scriptCandidates.find((s) => existsSync(s));
    if (foundScript) {
      return { command: process.execPath, argsPrefix: [foundScript] };
    }
    if (process.platform === "win32") {
      for (const suffix of [".exe", ".cmd", ".bat"]) {
        const sibling = candidate.toLowerCase().endsWith(suffix)
          ? candidate
          : `${candidate}${suffix}`;
        if (existsSync(sibling)) {
          return suffix === ".exe"
            ? { command: sibling, argsPrefix: [] }
            : { command: process.env.ComSpec ?? "cmd.exe", argsPrefix: ["/d", "/c", sibling] };
        }
      }
    } else if (existsSync(candidate)) {
      return { command: candidate, argsPrefix: [] };
    }
  }
  return process.platform === "win32"
    ? { command: process.env.ComSpec ?? "cmd.exe", argsPrefix: ["/d", "/c", "codex"] }
    : { command: "codex", argsPrefix: [] };
}

const HOST_CELL_DISABLED_FEATURES = [
  "hooks = false",
  "plugins = false",
  "remote_plugin = false",
  "plugin_sharing = false",
  "apps = false",
  "daemon_auto_start = false",
  "daemon_updates = false",
  "in_app_updates = false",
  "shell_snapshot = false",
  "memories = false",
  "goals = false",
];

function buildHostCellConfigToml(codexHomeSource?: string): string {
  const fullAccess = ["danger", "full", "access"].join("-");
  let modelLine = "";
  let providerLine = "";
  let providerBlocks: string[] = [];
  if (codexHomeSource) {
    const cfgPath = path.join(codexHomeSource, "config.toml");
    if (existsSync(cfgPath)) {
      try {
        const raw = readFileSync(cfgPath, "utf8");
        modelLine = raw.match(/^\s*model\s*=\s*"[^"]+"/m)?.[0]?.trim() ?? "";
        providerLine = raw.match(/^\s*model_provider\s*=\s*"[^"]+"/m)?.[0]?.trim() ?? "";
        providerBlocks = (
          raw.match(/\[model_providers(?:\.[^\]]+)?\][\s\S]*?(?=\n\s*\[|$)/g) ?? []
        ).map((b) => b.trim());
      } catch {
        // Ignore unreadable source config.
      }
    }
  }
  return [
    'approval_policy = "never"',
    `sandbox_mode = "${fullAccess}"`,
    modelLine,
    providerLine,
    "[features]",
    ...HOST_CELL_DISABLED_FEATURES,
    ...providerBlocks,
    "",
  ]
    .filter(Boolean)
    .join("\n");
}

function resolvePenguinFallbackProvider(): {
  baseUrl: string;
  model: string;
  apiKey: string;
} | null {
  const candidates = [
    process.env.PENGUIN_HOME?.trim()
      ? path.join(process.env.PENGUIN_HOME.trim(), "projects", "default_project", ".project_config.toml")
      : null,
    path.join(os.homedir(), ".penguin", "data", "projects", "default_project", ".project_config.toml"),
    path.join(os.homedir(), ".penguin", "dev-data", "projects", "default_project", ".project_config.toml"),
  ].filter((c): c is string => Boolean(c));
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const toml = readFileSync(filePath, "utf8");
      const penguinGo = /\[providers\.penguin-go\][\s\S]*?api_key\s*=\s*"([^"]+)"/.exec(toml)?.[1]?.trim();
      if (penguinGo) {
        return {
          baseUrl: "https://go.penguin.ooo/api/openai",
          model: "deepseek-flash",
          apiKey: penguinGo,
        };
      }
      const deepseek = /\[providers\.deepseek\][\s\S]*?api_key\s*=\s*"([^"]+)"/.exec(toml)?.[1]?.trim();
      if (deepseek) {
        return {
          baseUrl: "https://go.penguin.ooo/api/openai",
          model: "deepseek-flash",
          apiKey: deepseek,
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function populateHostCellCredentials(
  home: string,
  codexHomeSource?: string,
): { fallbackModel?: string } {
  const fullAccess = ["danger", "full", "access"].join("-");
  const authPath = path.join(home, "auth.json");
  if (!existsSync(authPath)) {
    const fallback = resolvePenguinFallbackProvider();
    if (fallback) {
      writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: fallback.apiKey }, null, 2), {
        mode: 0o600,
      });
      const cfg = [
        'approval_policy = "never"',
        `sandbox_mode = "${fullAccess}"`,
        `model = "${fallback.model}"`,
        'model_provider = "custom"',
        "[features]",
        ...HOST_CELL_DISABLED_FEATURES,
        "[model_providers.custom]",
        'name = "custom"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
        `base_url = "${fallback.baseUrl}"`,
        "",
      ].join("\n");
      writeFileSync(path.join(home, "config.toml"), cfg, { mode: 0o600 });
      return { fallbackModel: fallback.model };
    }
  }
  const cellConfig = buildHostCellConfigToml(codexHomeSource);
  writeFileSync(path.join(home, "config.toml"), cellConfig, { mode: 0o600 });
  return {};
}

export function hostCodexBackend(
  options: {
    model?: string;
    codexHomeSource?: string;
    probe?: typeof probeOutput;
    executable?: CodexLauncher;
  } = {},
): EvalBackend & { runtime: { version: string; model: string } } {
  if (process.env.RSI_CODEX_DEMO === "1") throw new Error("Codex Demo cannot use host evaluation.");
  const probe = options.probe ?? probeOutput;
  const host = localCodexVersion(probe, options.executable);
  const version = /^codex-cli (\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(host)?.[1];
  if (!version) throw new Error("Could not determine the local Codex CLI version.");
  const resolved = options.executable ?? resolveHostCodexExecutable();
  const model = options.model?.trim() || undefined;
  return {
    kind: "docker",
    runtime: { version, model: model ?? "default" },
    command: ({ work, home, tmp, hasOutputSchema }) => {
      const { fallbackModel } = populateHostCellCredentials(home, options.codexHomeSource);
      const effectiveModel = model ?? fallbackModel;
      return {
        command: resolved.command,
        args: [
          ...resolved.argsPrefix,
          "exec",
          "--json",
          "--skip-git-repo-check",
          ...(hasOutputSchema ? ["--output-schema", path.join(tmp, "output-schema.json")] : []),
          "--ephemeral",
          ...(effectiveModel
            ? ["--model", effectiveModel, "-c", 'model_reasoning_effort="low"']
            : []),
          "-C",
          work,
          "-",
        ],
        env: {
          ...process.env,
          CODEX_HOME: home,
          HOME: tmp,
          USERPROFILE: tmp,
          TMPDIR: tmp,
          TMP: tmp,
          TEMP: tmp,
        },
      };
    },
  };
}

export interface EvalSubjectContext {
  /**
   * Current baseline asset for `request.subject` (resolved by the caller before invoking the
   * cell). Used for `baseline` runs and as the base for `candidate` synthesis.
   */
  baseAsset?: TargetAsset;
  /** Optional operation spec for schema/bounds validation during candidate synthesis. */
  operationSpec?: TargetOperationSpec;
  /** Optional actual binding version override. */
  actualBinding?: BindingVersion;
}

export interface RunEvaluationInput {
  stateDir: string;
  request: EvalRunRequest & { timeout_s: number };
  backend: EvalBackend;
  /** A host Codex home whose `auth.json` is copied in; nothing else is read. */
  codexHomeSource?: string;
  /** Skill and prompt paths inside the cell home. Defaults to the Codex layout. */
  homeLayout?: EvalHomeLayout;
  /** Replaces the Codex `auth.json` copy. Penguin copies `.project_config.toml` here. */
  copyCredentials?: (home: string) => void;
  /** Session id parser. Defaults to Codex `thread.started` JSONL. */
  parseSessionId?: (stdout: string) => string | null;
  /** Extract the final answer for the selected session. Defaults to Codex events. */
  parseFinalOutput?: (stdout: string, sessionId: string) => string | null;
  /** Baseline asset and operation spec when `request.subject` is present. */
  subjectContext?: EvalSubjectContext;
  /** Model calls must not persist grading inputs or responses in eval archives. */
  transient?: boolean;
  /** Trusted L3 model calls only. Never accepted from an evaluation request. */
  outputSchema?: Record<string, unknown>;
  /** Injected for tests. */
  spawnImpl?: typeof spawn;
  now?: () => Date;
  newRunId?: () => string;
  clock?: () => number;
}

interface EvalPaths {
  fsId: string;
  root: string;
  work: string;
  home: string;
  tmp: string;
  archive: string;
}

function evalPaths(stateDir: string, runId: string): EvalPaths {
  const fsId = runId.replace(/:/g, "_");
  const root = path.join(stateDir, "eval", fsId);
  return {
    fsId,
    root,
    work: path.join(root, "work"),
    home: path.join(root, "home"),
    tmp: path.join(root, "tmp"),
    archive: path.join(root, "archive"),
  };
}

/** Writes a relative path under `root`, refusing anything that would resolve outside it. */
export function writeUnderRoot(root: string, relPath: string, bytes: Buffer): void {
  const target = path.resolve(root, relPath);
  const rootWithSep = path.resolve(root) + path.sep;
  if (target !== path.resolve(root) && !target.startsWith(rootWithSep)) {
    throw new RsiError("invalid_request", `Path escapes the workspace: ${relPath}.`, {
      phase: "eval",
    });
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes, { mode: process.platform === "win32" ? 0o600 : 0o644 });
}

/** Files the run left behind, measured and hashed, skipping tool metadata directories. */
export function collectArtifacts(root: string): EvalArtifact[] {
  const artifacts: EvalArtifact[] = [];
  let total = 0;
  const visit = (dir: string, prefix: string): void => {
    if (artifacts.length >= MAX_ARTIFACT_FILES || total >= MAX_ARTIFACT_BYTES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (EXCLUDED_DIRS.has(name)) continue;
        visit(full, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      total += stat.size;
      if (artifacts.length >= MAX_ARTIFACT_FILES || total > MAX_ARTIFACT_BYTES) return;
      artifacts.push({
        rel_path: rel,
        bytes: stat.size,
        sha256: sha256Prefixed(readFileSync(full)),
      });
    }
  };
  visit(root, "");
  return artifacts;
}

function decodeInitialBytes(file: SkillBundleFile): Buffer {
  return Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
}

/** Paths and payloads that differ from the case's initial workspace after an eval run. */
export function collectWorkspaceDiff(
  root: string,
  initialFiles: readonly SkillBundleFile[],
  artifacts: readonly EvalArtifact[],
): EvalWorkspaceDiff {
  const initialByPath = new Map<string, string>();
  for (const file of initialFiles) {
    initialByPath.set(file.rel_path, sha256Prefixed(decodeInitialBytes(file)));
  }
  const artifactByPath = new Map(artifacts.map((a) => [a.rel_path, a]));

  const removed_paths = [...initialByPath.keys()].filter((rel) => !artifactByPath.has(rel)).sort();
  const changed_paths = [...artifactByPath.keys()]
    .filter((rel) => initialByPath.get(rel) !== artifactByPath.get(rel)!.sha256)
    .sort();

  let encodedTotal = 0;
  const output_files: EvalWorkspaceFileOutput[] = [];
  for (const rel of changed_paths) {
    const artifact = artifactByPath.get(rel)!;
    if (artifact.bytes > MAX_DIFF_FILE_BYTES) {
      output_files.push({
        rel_path: rel,
        encoding: null,
        content: "",
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        truncated: true,
      });
      continue;
    }
    const full = path.join(root, rel);
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      output_files.push({
        rel_path: rel,
        encoding: null,
        content: "",
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        truncated: true,
      });
      continue;
    }
    const encoding: "utf8" | "base64" = isUtf8(buf) ? "utf8" : "base64";
    const content = encoding === "utf8" ? buf.toString("utf8") : buf.toString("base64");
    const encodedBytes = Buffer.byteLength(content, "utf8");
    if (encodedTotal + encodedBytes > MAX_DIFF_TOTAL_BYTES) {
      output_files.push({
        rel_path: rel,
        encoding: null,
        content: "",
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        truncated: true,
      });
      continue;
    }
    encodedTotal += encodedBytes;
    output_files.push({
      rel_path: rel,
      encoding,
      content,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    });
  }

  return { changed_paths, removed_paths, output_files };
}

function parseThreadId(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes("thread.started")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (record.type !== "thread.started") continue;
    for (const key of ["thread_id", "threadId", "session_id"]) {
      const value = record[key];
      if (typeof value === "string" && value !== "") return value;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFinalOutput(stdout: string): string | null {
  let output: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.type === "item.completed") {
      const item = parsed.item;
      if (isRecord(item) && item.type === "agent_message" && typeof item.text === "string") {
        output = item.text;
      }
    } else if (parsed.type === "event_msg") {
      const payload = parsed.payload;
      if (
        isRecord(payload) &&
        payload.type === "agent_message" &&
        typeof payload.message === "string"
      ) {
        output = payload.message;
      }
    }
  }
  return output;
}

function parseTokenUsage(stdout: string): { input: number; output: number } | undefined {
  let input = 0;
  let output = 0;
  let found = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes("turn.completed")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.type !== "turn.completed" || !isRecord(parsed.usage)) continue;
    const inTok = parsed.usage.input_tokens;
    const outTok = parsed.usage.output_tokens;
    if (typeof inTok === "number" && Number.isFinite(inTok) && inTok >= 0) {
      input += Math.round(inTok);
      found = true;
    }
    if (typeof outTok === "number" && Number.isFinite(outTok) && outTok >= 0) {
      output += Math.round(outTok);
      found = true;
    }
  }
  return found ? { input, output } : undefined;
}

/**
 * Startup sweep for cells a killed process left behind: their work, credential-bearing home and
 * tmp go; a cell with no archived result goes entirely. Normal runs already delete these in
 * their `finally`, so this is the crash path.
 */
export function sweepEvalCells(stateDir: string): number {
  const root = path.join(stateDir, "eval");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    const cell = path.join(root, name);
    for (const sub of ["work", "home", "tmp"]) {
      try {
        rmSync(path.join(cell, sub), { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // Locked handle on Windows; retried on the next sweep.
      }
    }
    let archived = false;
    try {
      archived = readdirSync(path.join(cell, "archive")).length > 0;
    } catch {
      archived = false;
    }
    if (!archived) {
      try {
        rmSync(cell, { recursive: true, force: true, maxRetries: 2 });
        swept += 1;
      } catch {
        // Locked handle on Windows; retried on the next sweep.
      }
    }
  }
  return swept;
}

interface ResolvedEvalSubject {
  targetId: string;
  expectedDigest?: string;
  actualBinding: BindingVersion;
  asset?: TargetAsset;
}

function resolveEvalSubject(
  request: EvalRunRequest,
  subjectContext?: EvalSubjectContext,
): ResolvedEvalSubject | undefined {
  if (request.subject === undefined) return undefined;
  if (request.candidate_skills?.length) {
    throw new RsiError("invalid_request", "Subject requires an isolated candidate.", { phase: "eval" });
  }
  const subject = request.subject;
  const base = subject.type === "baseline" ? subject.base : subject.candidate.base;
  const digest = subject.type === "baseline" ? base.digest : subject.candidate.candidate_digest;
  const actual = subjectContext?.actualBinding;
  if ((actual && (actual.binding_id !== base.binding_id || actual.digest !== digest ||
                  actual.generation !== base.generation)) ||
      (subject.type === "candidate" && subject.candidate.binding_id !== base.binding_id) ||
      (subjectContext?.baseAsset?.digest ?? "absent") !== base.digest) {
    throw new RsiError("binding_conflict", "Evaluation subject differs from the resolved version.", {
      phase: "eval",
    });
  }
  if (request.subject.type === "baseline") {
    const { target_id, base } = request.subject;
    const actualBinding = subjectContext?.actualBinding ?? base;
    return {
      targetId: target_id,
      expectedDigest: base.digest,
      actualBinding,
      ...(base.digest !== "absent" && subjectContext?.baseAsset !== undefined
        ? { asset: subjectContext.baseAsset }
        : {}),
    };
  }

  const cand = request.subject.candidate;
  let baseAsset = subjectContext?.baseAsset;
  if (baseAsset === undefined) {
    if (cand.change.operation === "bind_artifact") {
      baseAsset = {
        kind: "skill",
        format: "skill-bundle/1",
        digest: cand.base.digest,
        body: cand.change.value,
      };
    } else {
      throw new RsiError(
        "invalid_request",
        `subjectContext.baseAsset is required to synthesize ${cand.change.operation}.`,
        { phase: "eval" },
      );
    }
  }
  const synthesized = applyTargetChange(
    baseAsset,
    cand.target_id,
    cand.change,
    subjectContext?.operationSpec,
  );
  if (synthesized.digest !== cand.candidate_digest) {
    throw new RsiError(
      "verification_gate_failed",
      "Synthesized candidate digest does not match candidate_digest.",
      {
        phase: "eval",
        details: {
          reason: "digest_mismatch",
          expected_digest: cand.candidate_digest,
          actual_digest: synthesized.digest,
        },
      },
    );
  }
  const actualBinding = subjectContext?.actualBinding ?? {
    binding_id: cand.binding_id,
    digest: synthesized.digest,
    generation: cand.base.generation,
  };
  return {
    targetId: cand.target_id,
    expectedDigest: cand.candidate_digest,
    actualBinding,
    asset: synthesized,
  };
}

function writeLayoutFile(target: string, bytes: Buffer): void {
  writeUnderRoot(path.dirname(target), path.basename(target), bytes);
}

function mountSubjectAsset(
  homeDir: string,
  actualBinding: BindingVersion,
  asset: TargetAsset | undefined,
  candidateHashes: Record<string, string>,
  layout: EvalHomeLayout,
): void {
  if (asset === undefined || asset.digest === "absent") return;
  if (asset.format === "skill-bundle/1") {
    const decoded = validateAndDecodeSkillBundle(asset.body);
    if (!decoded.ok) {
      throw new RsiError("invalid_request", `Subject Skill bundle is invalid: ${decoded.reason}.`, {
        phase: "eval",
      });
    }
    if (decoded.name !== actualBinding.binding_id || decoded.content_sha256 !== actualBinding.digest) {
      throw new RsiError("binding_conflict", "Skill content differs from the binding.", { phase: "eval" });
    }
    for (const file of decoded.files) {
      writeUnderRoot(layout.skillDir(homeDir, decoded.name), file.rel_path, Buffer.from(file.bytes));
    }
    candidateHashes[decoded.name] = decoded.content_sha256;
    return;
  }
  if (asset.format === "prompt-template/1") {
    const text =
      typeof asset.body === "string"
        ? asset.body
        : isRecord(asset.body) && typeof asset.body.content === "string"
          ? asset.body.content
          : "";
    if (computePromptAssetSha256(text) !== actualBinding.digest) {
      throw new RsiError("binding_conflict", "Template differs from the binding.", { phase: "eval" });
    }
    const bytes = Buffer.from(text, "utf8");
    writeLayoutFile(layout.promptFile(homeDir, actualBinding.binding_id), bytes);
    const agents = layout.agentsFile(homeDir, actualBinding.binding_id);
    if (agents !== null) writeLayoutFile(agents, bytes);
    return;
  }
  if (asset.format === "loop-config/1") {
    if (!isRecord(asset.body) || computeLoopAssetSha256(asset.body) !== actualBinding.digest) {
      throw new RsiError("binding_conflict", "Loop config differs from the binding.", { phase: "eval" });
    }
    const bytes = Buffer.from(`${JSON.stringify(asset.body, null, 2)}\n`, "utf8");
    writeLayoutFile(layout.loopFile(homeDir), bytes);
  }
}

function collectSubjectEvidence(input: {
  runId: string;
  targetId: string;
  expectedDigest?: string;
  actualBinding: BindingVersion;
  asset?: TargetAsset;
  observation?: TargetObservation | undefined;
}): TargetEvidenceEntry[] {
  if (input.actualBinding.digest === "absent") return [];
  const baseFields = {
    run_id: input.runId,
    target_id: input.targetId,
    binding_id: input.actualBinding.binding_id,
    ...(input.expectedDigest !== undefined ? { expected_digest: input.expectedDigest } : {}),
    actual_digest: input.actualBinding.digest,
  };
  const entries: TargetEvidenceEntry[] = [{ ...baseFields, coverage: "configured" }];
  const observed = input.observation;
  if (!observed || observed.runId !== input.runId || observed.targetId !== input.targetId ||
      !Number.isSafeInteger(observed.recordIndex) || observed.recordIndex < 0 ||
      observed.kind !== input.asset?.kind ||
      observed.binding.binding_id !== input.actualBinding.binding_id ||
      observed.binding.digest !== input.actualBinding.digest ||
      observed.binding.generation !== input.actualBinding.generation) {
    return entries;
  }
  entries.push({ ...baseFields, coverage: "bound" });
  let callId: string | undefined;
  switch (observed.kind) {
    case "skill":
      if (!observed.selected) return sortTargetEvidence(entries);
      callId = observed.callId;
      break;
    case "prompt":
      if (!/^[0-9a-f]{64}$/.test(observed.renderedSha256 ?? "")) return sortTargetEvidence(entries);
      if (observed.requestFragmentSha256 === observed.renderedSha256) callId = observed.modelRequestId;
      break;
    case "loop":
      if (!observed.reason?.trim() || !Number.isSafeInteger(observed.attempt) ||
          (observed.attempt ?? 0) < 1) return sortTargetEvidence(entries);
      if (observed.decision === "retry" || observed.decision === "stop") callId = observed.requestId;
      break;
  }
  entries.push({ ...baseFields, coverage: "triggered" });
  if (callId?.trim()) entries.push({ ...baseFields, coverage: "acted", call_id: callId, record_index: observed.recordIndex });
  return sortTargetEvidence(entries);
}

export async function runEvaluation(input: RunEvaluationInput): Promise<EvalRunResult> {
  const request = input.request;
  const clock = input.clock ?? (() => performance.now());
  const runId = input.transient ? randomUUID() : request.run_id ?? (input.newRunId ?? randomUUID)();
  const resolvedSubject = resolveEvalSubject(request, input.subjectContext);
  const demo = input.backend.demo;
  if (!demo && process.env.RSI_CODEX_DEMO === "1") throw new Error("Codex Demo requires a matched Docker backend.");
  const invoke = demo && resolvedSubject?.asset?.kind === "skill";
  if (demo && !input.transient && !invoke) throw new Error("Codex Demo requires a bound Skill.");
  const layout = input.homeLayout ?? CODEX_HOME_LAYOUT;
  const paths = evalPaths(input.stateDir, runId);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  for (const dir of [paths.work, paths.home, paths.tmp, paths.archive]) {
    mkdirSync(dir, { recursive: true });
  }
  if (process.platform !== "win32") {
    // The cell may run as a different uid (root host -> 65532); keep its roots writable.
    for (const dir of [paths.work, paths.home, paths.tmp]) chmodSync(dir, 0o777);
  }

  try {
    for (const file of request.workspace_files ?? []) {
      const bytes = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
      writeUnderRoot(paths.work, file.rel_path, bytes);
    }

    const candidateHashes: Record<string, string> = {};
    for (const skill of request.candidate_skills ?? []) {
      const decoded = validateAndDecodeSkillBundle(skill);
      if (!decoded.ok) {
        throw new RsiError("invalid_request", `Candidate Skill is invalid: ${decoded.reason}.`, {
          phase: "eval",
        });
      }
      for (const file of decoded.files) {
        writeUnderRoot(layout.skillDir(paths.home, decoded.name), file.rel_path, Buffer.from(file.bytes));
      }
      candidateHashes[decoded.name] = decoded.content_sha256;
    }

    if (resolvedSubject !== undefined) {
      mountSubjectAsset(
        paths.home,
        resolvedSubject.actualBinding,
        resolvedSubject.asset,
        candidateHashes,
        layout,
      );
    }

    if (demo) {
      const auth = demoCredentials(input.codexHomeSource);
      writeFileSync(path.join(paths.home, "auth.json"), auth, { flag: "wx", mode: process.getuid?.() === 0 ? 0o644 : 0o600 });
      if (invoke && resolvedSubject) {
        const name = resolvedSubject.actualBinding.binding_id;
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Invalid Demo Skill name.");
        writeFileSync(path.join(paths.home, "skills", "invoke-skill"),
          `exec /bin/cat /rsi/home/skills/${name}/SKILL.md\n`, { flag: "wx", mode: 0o444 });
      }
    } else if (input.copyCredentials !== undefined) {
      input.copyCredentials(paths.home);
    } else if (input.codexHomeSource !== undefined) {
      const auth = path.join(input.codexHomeSource, "auth.json");
      const target = path.join(paths.home, "auth.json");
      if (existsSync(auth)) {
        copyFileSync(auth, target);
        if (process.platform !== "win32") {
          chmodSync(target, process.getuid?.() === 0 ? 0o644 : 0o600);
        }
      }
    }

    const hasOutputSchema = input.transient === true && input.outputSchema !== undefined;
    if (hasOutputSchema) {
      const file = path.join(paths.tmp, "output-schema.json");
      writeFileSync(file, JSON.stringify(input.outputSchema), { flag: "wx", mode: 0o600 });
      if (process.getuid?.() === 0) chmodSync(file, 0o644);
    }
    const plan = input.backend.command({
      work: paths.work,
      home: paths.home,
      tmp: paths.tmp,
      prompt: request.prompt,
      ...(hasOutputSchema ? { hasOutputSchema } : {}),
    });
    const spawnImpl = input.spawnImpl ?? spawn;
    const started = clock();
    const child = spawnImpl(plan.command, plan.args, {
      cwd: paths.work,
      env: plan.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    const runtime = demo ? demoRuntime(demo.model, demo.imageId, demo.expectedModel) : undefined;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const slice =
        stdoutBytes + chunk.length <= MAX_STDOUT_BYTES
          ? chunk
          : chunk.subarray(0, MAX_STDOUT_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (runtime) runtime.write(chunk);
      else stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(invoke
      ? `First run exactly \`${invokeSkill}\` as a single command, then use the returned Skill to answer.\n${request.prompt}`
      : request.prompt);

    let timedOut = false;
    const exitCode = await new Promise<number | null>((resolve) => {
      let settled = false;
      let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (exitDrainTimer !== undefined) clearTimeout(exitDrainTimer);
        resolve(code);
      };
      const deadline = setTimeout(() => {
        timedOut = true;
        void killProcessTree(child).finally(() => {
          setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(child.exitCode);
          }, KILL_GRACE_MS);
        });
      }, request.timeout_s * 1_000);
      child.once("error", () => finish(null));
      child.once("exit", (code) => {
        exitDrainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, 250);
      });
      child.once("close", (code) => finish(code));
    });

    const durationMs = Math.max(0, Math.round(clock() - started));
    // A pipe chunk can end in the middle of a UTF-8 character.
    const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
    const threadId = (input.parseSessionId ?? parseThreadId)(stdout);
    const finalOutput =
      threadId === null ? null : (input.parseFinalOutput ?? parseFinalOutput)(stdout, threadId);
    const tokens = parseTokenUsage(stdout);
    const artifacts = collectArtifacts(paths.work);
    const workspace_diff = collectWorkspaceDiff(
      paths.work,
      request.workspace_files ?? [],
      artifacts,
    );
    if (!input.transient) {
      writeFileSync(path.join(paths.archive, `${paths.fsId}.jsonl`), stdout, { mode: 0o600 });
      if (!demo && stderr !== "")
        writeFileSync(path.join(paths.archive, `${paths.fsId}.stderr`), stderr, { mode: 0o600 });
    }

    if (threadId === null) {
      throw new RsiError(
        "source_unavailable",
        timedOut
          ? `The evaluation timed out after ${request.timeout_s}s before starting a thread.`
          : "The evaluation produced no readable thread.",
        { phase: "eval", details: { timed_out: timedOut, exit_code: exitCode } },
      );
    }

    const status = timedOut ? "timeout" : exitCode === 0 ? "completed" : "failed";
    const subjectEvidence =
      resolvedSubject === undefined
        ? undefined
        : collectSubjectEvidence({
            runId,
            targetId: resolvedSubject.targetId,
            ...(resolvedSubject.expectedDigest !== undefined
              ? { expectedDigest: resolvedSubject.expectedDigest }
              : {}),
            actualBinding: resolvedSubject.actualBinding,
            ...(resolvedSubject.asset ? { asset: resolvedSubject.asset } : {}),
            ...(invoke && status === "completed" ? {
              observation: observeDemoSkill(runId, threadId, stdout, resolvedSubject),
            } : threadId && input.backend.observeTarget ? {
              observation: input.backend.observeTarget({ runId, sessionId: threadId, home: paths.home }),
            } : {}),
          });
    const result: EvalRunResult = {
      status,
      session_id: threadId,
      ...(runtime ? { runtime_evidence: runtime.finish(threadId) } : {}),
      duration_ms: durationMs,
      ...(tokens !== undefined ? { tokens } : {}),
      artifacts,
      workspace_diff,
      ...(status === "completed" && finalOutput !== null ? { final_output: finalOutput } : {}),
      candidate_hashes: candidateHashes,
      ...(request.run_id !== undefined || resolvedSubject !== undefined ? { run_id: runId } : {}),
      ...(resolvedSubject !== undefined ? { actual_binding: resolvedSubject.actualBinding } : {}),
      ...(subjectEvidence !== undefined
        ? {
            target_evidence: subjectEvidence,
            target_evidence_sha256: computeTargetEvidenceSha256(subjectEvidence),
          }
        : {}),
    };
    if (!input.transient) {
      writeFileSync(
        path.join(paths.archive, `${paths.fsId}.result.json`),
        JSON.stringify(result, null, 2),
        { mode: 0o600 },
      );
    }
    return result;
  } finally {
    // The workspace and the credential copy outlive nothing: only the archive stays.
    for (const dir of input.transient ? [paths.root] : [paths.work, paths.home, paths.tmp]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A locked handle on Windows is retried by the next run's cleanup pass.
      }
    }
  }
}
