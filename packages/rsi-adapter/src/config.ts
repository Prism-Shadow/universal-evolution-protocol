/**
 * Process configuration. Explicit options win over the environment, and the environment wins
 * over the defaults. Paths stay absolute so a later cwd change cannot move the database.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DOMAIN_NAMES,
  DOMAIN_STATES,
  PROOF_KEY_ID_PATTERN,
  type AccessLevel,
  type ConnectionMode,
  type ProofPublicKeyInput,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import { HARNESS_DRIVER_NAMES, isHarnessDriverName, type HarnessDriverName } from "./drivers/names.js";
import { resolveOpenCodeLocations } from "./drivers/opencode/paths.js";

export const FULL_VISIBILITY: VisibilityMap = {
  messages: "available",
  tool_calls: "available",
  skill_usage: "available",
  subagents: "available",
  raw_log: "available",
};

export const CONTROL_SCOPES = [
  "control:read",
  "project:preview",
  "skills:write",
  "targets:read",
  "targets:write",
  "hooks:read",
  "hooks:manage",
  "eval:run",
] as const;

export type ControlScope = (typeof CONTROL_SCOPES)[number];

export interface ControlTokenInput {
  token: string;
  scopes: readonly string[];
}

const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROJECT_DRIVERS = new Set<HarnessDriverName>(["codex", "claude_code", "opencode", "pi"]);

/** Every registered harness name, including slots that are not implemented yet. */
export type AdapterDriverKind = HarnessDriverName;

export interface AdapterBindingOptions {
  sourceId?: string;
  driver?: AdapterDriverKind;
  projectRoot?: string;
  worktree?: string;
  projectId?: string;
  agentId?: string;
  profile?: string;
  codexHome?: string;
  codexRepos?: Record<string, { root: string; skills?: boolean }>;
  claudeConfigDir?: string;
  opencodeDataDir?: string;
  opencodeConfigDir?: string;
  opencodeDbPath?: string;
  penguinDataDir?: string;
  penguinServerUrl?: string;
  piAgentDir?: string;
  statusOverlay?: boolean;
  controlTokens?: readonly ControlTokenInput[];
  controlToken?: string;
  controlScopes?: readonly string[];
  ingestToken?: string;
  rsiServerUrl?: string;
  connectionModes?: readonly ConnectionMode[];
  visibility?: VisibilityMap;
  harnessVersion?: string;
  trustedProofKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  trustedProofKeysFile?: string;
  trustedPublisherKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  trustedPublisherKeysFile?: string;
  requireProofSignature?: boolean;
  requirePublishGrant?: boolean;
  strictWrites?: boolean;
  backgroundCapture?: boolean;
  stateDir?: string;
  evalImage?: string;
  penguinEvalImage?: string;
  claudeEvalImage?: string;
  codexEvalModel?: string;
  opencodeEvalImage?: string;
}

export interface AdapterOptions extends AdapterBindingOptions {
  host?: string;
  port?: number;
  managed?: boolean;
  projectInstance?: string;
  bindings?: readonly AdapterBindingOptions[];
  bindingsFile?: string;
}

export interface AdapterConfig {
  projectRoot?: string;
  driver: AdapterDriverKind;
  profile?: string;
  codexHome: string;
  codexRepos?: Record<string, { root: string; skills?: boolean }>;
  host: string;
  port: number;
  stateDir: string;
  penguinDataDir: string;
  sourceId: string;
  projectId: string;
  agentId?: string;
  rsiServerUrl?: string;
  penguinServerUrl?: string;
  controlTokens: readonly ControlTokenInput[];
  ingestToken?: string;
  visibility: VisibilityMap;
  statusOverlay: boolean;
  connectionModes: readonly ConnectionMode[];
  accessLevel: AccessLevel;
  harnessVersion?: string;
  trustedProofKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  trustedPublisherKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  requireProofSignature?: boolean;
  requirePublishGrant?: boolean;
  strictWrites?: boolean;
  managed: boolean;
  coordinatorDir?: string;
  backgroundCapture: boolean;
  projectInstance?: string;
  bindings?: readonly AdapterConfig[];
  bindingsFile?: string;
  evalImage?: string;
  penguinEvalImage?: string;
  claudeEvalImage?: string;
  codexEvalModel?: string;
  opencodeDataDir: string;
  opencodeConfigDir: string;
  /** Null when OpenCode is pointed at `:memory:` and there is no database file. */
  opencodeDbPath: string | null;
  opencodeSkillsDir: string;
  opencodeEvalImage?: string;
  claudeConfigDir: string;
  piAgentDir: string;
}

export function resolveConfig(
  options: AdapterOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): AdapterConfig {
  const driver = parseDriverKind(options.driver ?? env.RSI_ADAPTER_DRIVER);
  const profile = validateProfile(blankToUndefined(options.profile ?? env.RSI_ADAPTER_PROFILE));
  const host =
    blankToUndefined(options.host) ?? blankToUndefined(env.RSI_ADAPTER_HOST) ?? "127.0.0.1";
  const port = options.port ?? readPort(env.RSI_ADAPTER_PORT) ?? 7374;
  const baseStateDir = path.resolve(
    blankToUndefined(options.stateDir) ??
      blankToUndefined(env.RSI_ADAPTER_HOME) ??
      defaultStateDir(),
  );
  const stateDir = profile !== undefined ? path.join(baseStateDir, profile) : baseStateDir;
  const penguinDataDir = path.resolve(
    blankToUndefined(options.penguinDataDir) ??
      blankToUndefined(env.PENGUIN_HOME) ??
      defaultPenguinDataDir(),
  );
  const codexHome = path.resolve(
    blankToUndefined(options.codexHome) ??
      blankToUndefined(env.RSI_ADAPTER_CODEX_HOME) ??
      blankToUndefined(env.CODEX_HOME) ??
      defaultCodexHome(),
  );
  const opencode = resolveOpenCodeLocations({
    dataDir:
      blankToUndefined(options.opencodeDataDir) ?? blankToUndefined(env.RSI_OPENCODE_DATA_DIR),
    configDir: blankToUndefined(options.opencodeConfigDir),
    dbPath: blankToUndefined(options.opencodeDbPath),
    env,
  });
  const claudeConfigDir = path.resolve(
    blankToUndefined(options.claudeConfigDir) ??
      blankToUndefined(env.RSI_ADAPTER_CLAUDE_CONFIG_DIR) ??
      blankToUndefined(env.CLAUDE_CONFIG_DIR) ??
      defaultClaudeConfigDir(),
  );
  const piAgentDir = path.resolve(
    blankToUndefined(options.piAgentDir) ??
      blankToUndefined(env.RSI_ADAPTER_PI_AGENT_DIR) ??
      blankToUndefined(env.PI_CODING_AGENT_DIR) ??
      blankToUndefined(env.PI_AGENT_DIR) ??
      path.join(os.homedir(), ".pi", "agent"),
  );
  const penguinServerUrl = blankToUndefined(options.penguinServerUrl ?? env.PENGUIN_SERVER_URL);
  const controlTokens = resolveControlTokens(options, env);
  const trustedProofKeys = resolveTrustedProofKeys(options, env);
  const trustedPublisherKeys = resolveTrustedPublisherKeys(options, env);
  const requireProofSignature =
    options.requireProofSignature ??
    readStrictBoolean(
      env.RSI_ADAPTER_REQUIRE_PROOF_SIGNATURE,
      "RSI_ADAPTER_REQUIRE_PROOF_SIGNATURE",
    );
  const strictWrites =
    options.strictWrites ??
    readStrictBoolean(env.RSI_ADAPTER_STRICT_WRITES, "RSI_ADAPTER_STRICT_WRITES") ??
    false;
  const requirePublishGrant =
    options.requirePublishGrant ??
    readStrictBoolean(
      env.RSI_ADAPTER_REQUIRE_PUBLISH_GRANT,
      "RSI_ADAPTER_REQUIRE_PUBLISH_GRANT",
    );

  const inlineBindingsRaw = blankToUndefined(env.RSI_ADAPTER_BINDINGS);
  const bindingsFileRaw = blankToUndefined(options.bindingsFile ?? env.RSI_ADAPTER_BINDINGS_FILE);
  const bindingsFile = bindingsFileRaw !== undefined ? path.resolve(bindingsFileRaw) : undefined;
  const managedFlag =
    options.managed ??
    readStrictBoolean(env.RSI_ADAPTER_MANAGED, "RSI_ADAPTER_MANAGED") ??
    false;
  const managed =
    managedFlag ||
    options.bindings !== undefined ||
    inlineBindingsRaw !== undefined ||
    bindingsFile !== undefined;

  const rawProjectRoot = blankToUndefined(
    options.projectRoot ?? options.worktree ?? env.RSI_ADAPTER_PROJECT_ROOT ?? env.RSI_ADAPTER_WORKTREE,
  );
  if (rawProjectRoot && (!PROJECT_DRIVERS.has(driver) || host !== "127.0.0.1")) {
    throw new Error("Project mode requires a local Codex, Claude Code, OpenCode, or Pi adapter.");
  }
  const resolvedProjectRoot = rawProjectRoot ? realpathSync.native(rawProjectRoot) : undefined;

  const explicitConnectionModes =
    options.connectionModes ??
    parseConnectionModes(blankToUndefined(env.RSI_ADAPTER_CONNECTION_MODES));
  const connectionModes: readonly ConnectionMode[] = resolvedProjectRoot && !managed
    ? ["pull"]
    : explicitConnectionModes ?? (managed || resolvedProjectRoot ? ["pull"] : ["push", "pull"]);

  const explicitBackgroundCapture =
    options.backgroundCapture ??
    readStrictBoolean(env.RSI_ADAPTER_BACKGROUND_CAPTURE, "RSI_ADAPTER_BACKGROUND_CAPTURE");
  const backgroundCapture = resolvedProjectRoot
    ? false
    : explicitBackgroundCapture ?? !managed;

  const defaultSource = defaultSourceForDriver(driver, {
    codexHome,
    opencodeDataDir: opencode.dataDir,
    claudeConfigDir,
    penguinDataDir,
    piAgentDir,
    profile,
    projectRoot: resolvedProjectRoot,
  });

  const resolvedStateDir =
    resolvedProjectRoot && !env.RSI_LOCAL_PROJECT_ID && !managed
      ? path.join(
          stateDir,
          "project-" +
            createHash("sha256")
              .update(normalizePathForHash(resolvedProjectRoot))
              .digest("hex")
              .slice(0, 24),
        )
      : stateDir;

  let projectInstance = blankToUndefined(
    options.projectInstance ?? env.RSI_LOCAL_PROJECT_INSTANCE,
  );

  const baseConfig: AdapterConfig = {
    driver,
    ...(resolvedProjectRoot ? { projectRoot: resolvedProjectRoot } : {}),
    ...(profile !== undefined ? { profile } : {}),
    codexHome,
    ...(driver === "codex" && !resolvedProjectRoot
      ? { codexRepos: options.codexRepos ?? parseCodexRepos(env.RSI_ADAPTER_CODEX_REPOS) }
      : {}),
    claudeConfigDir,
    host,
    port,
    stateDir: resolvedStateDir,
    penguinDataDir,
    sourceId: blankToUndefined(options.sourceId) ?? defaultSource,
    projectId:
      options.projectId ??
      (resolvedProjectRoot && managed ? computeWorktreeId(resolvedProjectRoot) : "default_project"),
    agentId:
      blankToUndefined(options.agentId) ??
      (driver === "penguin" && managed ? "default_agent" : undefined),
    rsiServerUrl: blankToUndefined(options.rsiServerUrl ?? env.RSI_SERVER_URL),
    penguinServerUrl,
    controlTokens,
    ingestToken: blankToUndefined(options.ingestToken ?? env.RSI_INGEST_TOKEN),
    visibility: options.visibility ?? FULL_VISIBILITY,
    statusOverlay: options.statusOverlay ?? penguinServerUrl !== undefined,
    connectionModes,
    accessLevel: "white_box",
    harnessVersion:
      blankToUndefined(options.harnessVersion) ?? blankToUndefined(env.RSI_ADAPTER_HARNESS_VERSION),
    ...(trustedProofKeys !== undefined ? { trustedProofKeys } : {}),
    ...(trustedPublisherKeys !== undefined ? { trustedPublisherKeys } : {}),
    ...(requireProofSignature !== undefined ? { requireProofSignature } : {}),
    strictWrites: !!resolvedProjectRoot || strictWrites,
    ...(requirePublishGrant !== undefined ? { requirePublishGrant } : {}),
    ...(resolvedProjectRoot ? { requireProofSignature: true, requirePublishGrant: true } : {}),
    managed,
    backgroundCapture,
    ...(projectInstance !== undefined ? { projectInstance } : {}),
    ...(bindingsFile !== undefined ? { bindingsFile } : {}),
    evalImage: blankToUndefined(options.evalImage ?? env.RSI_EVAL_IMAGE),
    penguinEvalImage: blankToUndefined(options.penguinEvalImage ?? env.RSI_PENGUIN_EVAL_IMAGE),
    claudeEvalImage: blankToUndefined(options.claudeEvalImage ?? env.RSI_CLAUDE_EVAL_IMAGE),
    codexEvalModel:
      options.codexEvalModel ??
      (env.RSI_EXPERIMENT_MODEL_DRIVER === "codex-cli" ? env.RSI_EXPERIMENT_MODEL ?? "" : undefined),
    opencodeDataDir: opencode.dataDir,
    opencodeConfigDir: opencode.configDir,
    opencodeDbPath: opencode.dbPath,
    opencodeSkillsDir: opencode.skillsDir,
    opencodeEvalImage: blankToUndefined(options.opencodeEvalImage ?? env.RSI_OPENCODE_EVAL_IMAGE),
    piAgentDir,
  };

  const bindingInputs: AdapterBindingOptions[] = [];
  if (options.bindings !== undefined) {
    bindingInputs.push(...options.bindings);
  } else if (inlineBindingsRaw !== undefined) {
    const parsed = parseAdapterBindingsJson(inlineBindingsRaw, "RSI_ADAPTER_BINDINGS");
    if (projectInstance === undefined && parsed.projectInstance !== undefined) {
      projectInstance = parsed.projectInstance;
    }
    bindingInputs.push(...parsed.bindings);
  }
  if (bindingsFile !== undefined && existsSync(bindingsFile)) {
    const parsed = loadAdapterBindingsFile(bindingsFile, "RSI_ADAPTER_BINDINGS_FILE");
    if (projectInstance === undefined && parsed.projectInstance !== undefined) {
      projectInstance = parsed.projectInstance;
    }
    bindingInputs.push(...parsed.bindings);
  } else if (managed && bindingsFile === undefined) {
    const defaultFile = path.join(resolvedStateDir, "bindings.json");
    if (existsSync(defaultFile)) {
      const parsed = loadAdapterBindingsFile(defaultFile, defaultFile);
      if (projectInstance === undefined && parsed.projectInstance !== undefined) {
        projectInstance = parsed.projectInstance;
      }
      bindingInputs.push(...parsed.bindings);
    }
  }

  if (projectInstance !== undefined) {
    baseConfig.projectInstance = projectInstance;
  }

  if (bindingInputs.length > 0 || managed) {
    baseConfig.bindings = resolveBindingsList(baseConfig, bindingInputs, env);
  }

  return baseConfig;
}

export function resolveBindingsList(
  baseConfig: AdapterConfig,
  inputs: readonly AdapterBindingOptions[],
  env: NodeJS.ProcessEnv = process.env,
): AdapterConfig[] {
  const bySource = new Map<string, AdapterConfig>();
  const resolvedInputs = inputs.map((item) => resolveBindingConfig(baseConfig, item, env));

  // Keep the primary source available when it has tokens or when no external bindings were given.
  const hasPrimaryInInputs = resolvedInputs.some((b) => b.sourceId === baseConfig.sourceId);
  if (!hasPrimaryInInputs && (baseConfig.controlTokens.length > 0 || resolvedInputs.length === 0)) {
    bySource.set(baseConfig.sourceId, { ...baseConfig, managed: true });
  }

  for (const item of resolvedInputs) {
    if (bySource.has(item.sourceId)) throw new Error("Duplicate source identity in adapter bindings.");
    if (item.sourceId === baseConfig.sourceId && baseConfig.controlTokens.length > 0) {
      if (item.driver !== baseConfig.driver || item.projectId !== baseConfig.projectId ||
          item.projectRoot !== baseConfig.projectRoot || item.agentId !== baseConfig.agentId) {
        throw new Error("A managed binding cannot replace the primary source identity.");
      }
      const mergedTokens = [...item.controlTokens];
      for (const tok of baseConfig.controlTokens) {
        if (!mergedTokens.some((existing) => existing.token === tok.token)) {
          mergedTokens.push(tok);
        }
      }
      bySource.set(item.sourceId, { ...item, controlTokens: mergedTokens });
    } else {
      bySource.set(item.sourceId, item);
    }
  }

  const list = [...bySource.values()];
  assertDisjointBindingTokens(list);
  return list;
}

export function resolveBindingConfig(
  baseConfig: AdapterConfig,
  input: AdapterBindingOptions,
  env: NodeJS.ProcessEnv = process.env,
): AdapterConfig {
  const driver =
    input.driver !== undefined ? parseDriverKind(input.driver) : baseConfig.driver;
  const profile =
    input.profile !== undefined
      ? validateProfile(blankToUndefined(input.profile))
      : baseConfig.profile;
  const penguinDataDir =
    input.penguinDataDir !== undefined
      ? path.resolve(input.penguinDataDir)
      : baseConfig.penguinDataDir;
  const codexHome =
    input.codexHome !== undefined ? path.resolve(input.codexHome) : baseConfig.codexHome;
  const claudeConfigDir =
    input.claudeConfigDir !== undefined
      ? path.resolve(input.claudeConfigDir)
      : baseConfig.claudeConfigDir;
  const opencode =
    input.opencodeDataDir !== undefined ||
    input.opencodeConfigDir !== undefined ||
    input.opencodeDbPath !== undefined
      ? resolveOpenCodeLocations({
          dataDir: blankToUndefined(input.opencodeDataDir) ?? baseConfig.opencodeDataDir,
          configDir: blankToUndefined(input.opencodeConfigDir) ?? baseConfig.opencodeConfigDir,
          dbPath:
            blankToUndefined(input.opencodeDbPath) ??
            (baseConfig.opencodeDbPath === null ? ":memory:" : baseConfig.opencodeDbPath),
          env,
        })
      : {
          dataDir: baseConfig.opencodeDataDir,
          configDir: baseConfig.opencodeConfigDir,
          dbPath: baseConfig.opencodeDbPath,
          skillsDir: baseConfig.opencodeSkillsDir,
        };

  const rawProjectRoot = blankToUndefined(input.projectRoot ?? input.worktree);
  if (rawProjectRoot && (!PROJECT_DRIVERS.has(driver) || baseConfig.host !== "127.0.0.1")) {
    throw new Error("Project mode requires a local Codex, Claude Code, OpenCode, or Pi adapter.");
  }
  const projectRoot = rawProjectRoot ? realpathSync.native(rawProjectRoot) : undefined;
  const worktreeId = projectRoot ? computeWorktreeId(projectRoot) : undefined;

  const defaultSource = defaultSourceForDriver(driver, {
    codexHome,
    opencodeDataDir: opencode.dataDir,
    claudeConfigDir,
    penguinDataDir,
    piAgentDir: input.piAgentDir !== undefined ? path.resolve(input.piAgentDir) : baseConfig.piAgentDir,
    profile,
    projectRoot,
  });
  const projectId = blankToUndefined(input.projectId) ?? worktreeId ?? baseConfig.projectId ?? "default_project";
  const configRoots = driver === "codex" ? [codexHome] : driver === "claude_code" ? [claudeConfigDir]
    : driver === "opencode" ? [opencode.dataDir, opencode.configDir, opencode.dbPath]
    : driver === "pi" ? [input.piAgentDir !== undefined ? path.resolve(input.piAgentDir) : baseConfig.piAgentDir]
    : [penguinDataDir];
  const configKey = configRoots.map(root => root && normalizePathForHash(existsSync(root) ? realpathSync.native(root) : root));
  const slug = projectRoot && (path.basename(projectRoot).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 48) || "project");
  const bindingHash = createHash("sha256").update(JSON.stringify([driver, configKey, profile, worktreeId, projectId])).digest("hex");
  const sourceId = blankToUndefined(input.sourceId) ?? (projectRoot ? `${driver}:${slug}:${bindingHash.slice(0,24)}` : defaultSource);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sourceId)) throw new Error("Invalid managed source id.");
  const agentId =
    blankToUndefined(input.agentId) ??
    baseConfig.agentId ??
    (projectRoot ? "default_agent" : undefined);

  const controlTokens = resolveBindingTokens(input);
  const trustedProofKeys =
    input.trustedProofKeys !== undefined || input.trustedProofKeysFile !== undefined
      ? resolveTrustedProofKeys(input, {})
      : baseConfig.trustedProofKeys;
  const trustedPublisherKeys =
    input.trustedPublisherKeys !== undefined || input.trustedPublisherKeysFile !== undefined
      ? resolveTrustedPublisherKeys(input, {})
      : baseConfig.trustedPublisherKeys;

  const strictWrites = !!projectRoot || (input.strictWrites ?? baseConfig.strictWrites ?? false);
  const requireProofSignature = projectRoot
    ? true
    : (input.requireProofSignature ?? baseConfig.requireProofSignature);
  const requirePublishGrant = projectRoot
    ? true
    : (input.requirePublishGrant ?? baseConfig.requirePublishGrant);

  const stateDir =
    blankToUndefined(input.stateDir) !== undefined
      ? path.resolve(input.stateDir!)
      : sourceId === baseConfig.sourceId && projectRoot === baseConfig.projectRoot
        ? baseConfig.stateDir
        : path.join(
            baseConfig.stateDir,
            "bindings",
            createHash("sha256")
              .update(`${sourceId}\0${projectRoot ?? ""}`)
              .digest("hex")
              .slice(0, 24),
          );

  const penguinServerUrl =
    blankToUndefined(input.penguinServerUrl) ?? baseConfig.penguinServerUrl;

  return {
    ...baseConfig,
    driver,
    ...(projectRoot ? { projectRoot } : { projectRoot: undefined }),
    ...(profile !== undefined ? { profile } : {}),
    codexHome,
    ...(driver === "codex" && !projectRoot
      ? { codexRepos: input.codexRepos ?? baseConfig.codexRepos ?? {} }
      : { codexRepos: undefined }),
    claudeConfigDir,
    stateDir,
    penguinDataDir,
    sourceId,
    projectId,
    ...(agentId !== undefined ? { agentId } : { agentId: undefined }),
    rsiServerUrl: blankToUndefined(input.rsiServerUrl) ?? baseConfig.rsiServerUrl,
    ...(penguinServerUrl !== undefined ? { penguinServerUrl } : { penguinServerUrl: undefined }),
    controlTokens,
    ingestToken: blankToUndefined(input.ingestToken) ?? (sourceId === baseConfig.sourceId ? baseConfig.ingestToken : undefined),
    visibility: input.visibility ?? baseConfig.visibility,
    statusOverlay: input.statusOverlay ?? penguinServerUrl !== undefined,
    connectionModes: input.connectionModes ?? ["pull"],
    accessLevel: "white_box",
    harnessVersion: input.harnessVersion ?? baseConfig.harnessVersion,
    ...(trustedProofKeys !== undefined ? { trustedProofKeys } : {}),
    ...(trustedPublisherKeys !== undefined ? { trustedPublisherKeys } : {}),
    ...(requireProofSignature !== undefined ? { requireProofSignature } : {}),
    strictWrites,
    ...(requirePublishGrant !== undefined ? { requirePublishGrant } : {}),
    managed: true,
    coordinatorDir: baseConfig.stateDir,
    backgroundCapture: projectRoot ? false : (input.backgroundCapture ?? false),
    evalImage: blankToUndefined(input.evalImage) ?? baseConfig.evalImage,
    penguinEvalImage: blankToUndefined(input.penguinEvalImage) ?? baseConfig.penguinEvalImage,
    claudeEvalImage: blankToUndefined(input.claudeEvalImage) ?? baseConfig.claudeEvalImage,
    codexEvalModel: input.codexEvalModel ?? baseConfig.codexEvalModel,
    opencodeDataDir: opencode.dataDir,
    opencodeConfigDir: opencode.configDir,
    opencodeDbPath: opencode.dbPath,
    opencodeSkillsDir: opencode.skillsDir,
    opencodeEvalImage: blankToUndefined(input.opencodeEvalImage) ?? baseConfig.opencodeEvalImage,
    piAgentDir: input.piAgentDir !== undefined ? path.resolve(input.piAgentDir) : baseConfig.piAgentDir,
  };
}

export function assertDisjointBindingTokens(bindings: readonly AdapterConfig[]): void {
  const ownerByToken = new Map<string, string>();
  for (const binding of bindings) {
    for (const token of binding.controlTokens) {
      const prev = ownerByToken.get(token.token);
      if (prev !== undefined && prev !== binding.sourceId) {
        throw new Error(
          `Control token is bound to multiple sources (${prev} and ${binding.sourceId}).`,
        );
      }
      ownerByToken.set(token.token, binding.sourceId);
    }
  }
}

export function loadAdapterBindingsFile(
  filePath: string,
  sourceLabel = "bindings_file",
): { projectInstance?: string; bindings: AdapterBindingOptions[] } {
  const resolved = path.resolve(filePath);
  let raw: string;
  try {
    const entry = lstatSync(resolved);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 4 * 1024 * 1024 ||
        (process.platform !== "win32" && (entry.uid !== process.getuid!() || (entry.mode & 0o077)))) {
      throw new Error("Expected an owner-only bindings file.");
    }
    const fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (entry.dev !== stat.dev || entry.ino !== stat.ino || entry.mode !== stat.mode) throw new Error("Bindings file changed.");
      raw = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${sourceLabel} (${resolved}): ${message}`);
  }
  return parseAdapterBindingsJson(raw, `${sourceLabel} (${resolved})`);
}

const VISIBILITY_FIELDS = ["visibility", "default_visibility", "defaultVisibility"] as const;

function parseBindingVisibility(entry: Record<string, unknown>, label: string): VisibilityMap | undefined {
  // Presence matters. A null or conflicting declaration must not fall back to
  // the adapter's potentially broader default.
  const fields = VISIBILITY_FIELDS.filter((name) => Object.hasOwn(entry, name));
  const field = fields[0];
  if (field === undefined) return undefined;
  if (fields.length !== 1) throw new Error(`${label} must use only one visibility field.`);
  const value = entry[field];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}.${field} must be a visibility map.`);
  }
  const declared = value as Partial<VisibilityMap>;
  const visibility = {} as VisibilityMap;
  for (const domain of DOMAIN_NAMES) {
    const state = declared[domain];
    if (!Object.hasOwn(declared, domain) || state === undefined || !DOMAIN_STATES.includes(state)) {
      throw new Error(`${label}.${field}.${domain} must be one of ${DOMAIN_STATES.join(", ")}.`);
    }
    visibility[domain] = state;
  }
  if (Object.keys(declared).length !== DOMAIN_NAMES.length) {
    throw new Error(`${label}.${field} must contain only ${DOMAIN_NAMES.join(", ")}.`);
  }
  return visibility;
}

export function parseAdapterBindingsJson(
  raw: string,
  sourceLabel = "bindings",
): { projectInstance?: string; bindings: AdapterBindingOptions[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${sourceLabel} is not valid JSON.`);
  }
  if (Array.isArray(parsed)) {
    return { bindings: parsed.map((entry, idx) => parseBindingEntry(entry, `${sourceLabel}[${idx}]`)) };
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`${sourceLabel} must be a JSON object or array.`);
  }
  const obj = parsed as Record<string, unknown>;
  const projectInstance = blankToUndefined(
    typeof obj.project_instance === "string"
      ? obj.project_instance
      : typeof obj.projectInstance === "string"
        ? obj.projectInstance
        : undefined,
  );
  if (Array.isArray(obj.bindings)) {
    if (VISIBILITY_FIELDS.some((field) => Object.hasOwn(obj, field))) {
      throw new Error(`${sourceLabel} must set visibility on each binding.`);
    }
    return {
      ...(projectInstance !== undefined ? { projectInstance } : {}),
      bindings: obj.bindings.map((entry, idx) =>
        parseBindingEntry(entry, `${sourceLabel}.bindings[${idx}]`),
      ),
    };
  }
  const entries: AdapterBindingOptions[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key === "version" || key === "project_instance" || key === "projectInstance") continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${sourceLabel}.${key} must be a binding object.`);
    }
    entries.push(
      parseBindingEntry({ source_id: key, ...(value as Record<string, unknown>) }, `${sourceLabel}.${key}`),
    );
  }
  return {
    ...(projectInstance !== undefined ? { projectInstance } : {}),
    bindings: entries,
  };
}

function parseBindingEntry(raw: unknown, label: string): AdapterBindingOptions {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  const entry = raw as Record<string, unknown>;
  const str = (camel: string, snake?: string): string | undefined => {
    const val = entry[camel] ?? (snake ? entry[snake] : undefined);
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") throw new Error(`${label}.${snake ?? camel} must be a string.`);
    return blankToUndefined(val);
  };
  const bool = (camel: string, snake?: string): boolean | undefined => {
    const val = entry[camel] ?? (snake ? entry[snake] : undefined);
    if (val === undefined || val === null) return undefined;
    if (typeof val === "boolean") return val;
    if (typeof val === "string") return parseStrictBoolean(val, `${label}.${snake ?? camel}`);
    throw new Error(`${label}.${snake ?? camel} must be a boolean.`);
  };
  const driverRaw = str("driver");
  const driver = driverRaw !== undefined ? parseDriverKind(driverRaw) : undefined;
  const visibility = parseBindingVisibility(entry, label);

  let controlTokens: ControlTokenInput[] | undefined;
  const rawTokens = entry.controlTokens ?? entry.control_tokens;
  if (rawTokens !== undefined) {
    if (!Array.isArray(rawTokens)) {
      throw new Error(`${label}.control_tokens must be an array.`);
    }
    controlTokens = rawTokens.map((t, i) => {
      if (typeof t !== "object" || t === null || Array.isArray(t)) {
        throw new Error(`${label}.control_tokens[${i}] must be an object.`);
      }
      const tobj = t as Record<string, unknown>;
      if (typeof tobj.token !== "string" || tobj.token.trim() === "") {
        throw new Error(`${label}.control_tokens[${i}].token must be a non-empty string.`);
      }
      const scopes = Array.isArray(tobj.scopes)
        ? tobj.scopes.filter((s): s is string => typeof s === "string")
        : [...CONTROL_SCOPES];
      return { token: tobj.token, scopes };
    });
  }
  const controlToken = str("controlToken", "control_token");
  const rawScopes = entry.controlScopes ?? entry.control_scopes;
  const controlScopes = Array.isArray(rawScopes)
    ? rawScopes.filter((s): s is string => typeof s === "string")
    : undefined;

  let connectionModes: readonly ConnectionMode[] | undefined;
  const rawModes = entry.connectionModes ?? entry.connection_modes;
  if (Array.isArray(rawModes)) {
    connectionModes = parseConnectionModes(rawModes.join(","));
  } else if (typeof rawModes === "string") {
    connectionModes = parseConnectionModes(rawModes);
  }

  let trustedProofKeys: Readonly<Record<string, ProofPublicKeyInput>> | undefined;
  const rawProofKeys = entry.trustedProofKeys ?? entry.trusted_proof_keys;
  if (rawProofKeys !== undefined && rawProofKeys !== null) {
    trustedProofKeys =
      typeof rawProofKeys === "string"
        ? parseTrustedProofKeysJson(rawProofKeys, `${label}.trusted_proof_keys`)
        : parseTrustedProofKeysJson(JSON.stringify(rawProofKeys), `${label}.trusted_proof_keys`);
  }

  let trustedPublisherKeys: Readonly<Record<string, ProofPublicKeyInput>> | undefined;
  const rawPubKeys = entry.trustedPublisherKeys ?? entry.trusted_publisher_keys;
  if (rawPubKeys !== undefined && rawPubKeys !== null) {
    trustedPublisherKeys =
      typeof rawPubKeys === "string"
        ? parseTrustedProofKeysJson(rawPubKeys, `${label}.trusted_publisher_keys`)
        : parseTrustedProofKeysJson(JSON.stringify(rawPubKeys), `${label}.trusted_publisher_keys`);
  }

  const projectRoot = str("projectRoot", "project_root") ?? str("worktree");
  return {
    ...(str("sourceId", "source_id") !== undefined ? { sourceId: str("sourceId", "source_id") } : {}),
    ...(driver !== undefined ? { driver } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    ...(str("projectId", "project_id") !== undefined ? { projectId: str("projectId", "project_id") } : {}),
    ...(str("agentId", "agent_id") !== undefined ? { agentId: str("agentId", "agent_id") } : {}),
    ...(str("profile") !== undefined ? { profile: str("profile") } : {}),
    ...(str("codexHome", "codex_home") !== undefined ? { codexHome: str("codexHome", "codex_home") } : {}),
    ...(str("claudeConfigDir", "claude_config_dir") !== undefined
      ? { claudeConfigDir: str("claudeConfigDir", "claude_config_dir") }
      : {}),
    ...(str("opencodeDataDir", "opencode_data_dir") !== undefined
      ? { opencodeDataDir: str("opencodeDataDir", "opencode_data_dir") }
      : {}),
    ...(str("opencodeConfigDir", "opencode_config_dir") !== undefined
      ? { opencodeConfigDir: str("opencodeConfigDir", "opencode_config_dir") }
      : {}),
    ...(str("opencodeDbPath", "opencode_db_path") !== undefined
      ? { opencodeDbPath: str("opencodeDbPath", "opencode_db_path") }
      : {}),
    ...(str("penguinDataDir", "penguin_data_dir") !== undefined
      ? { penguinDataDir: str("penguinDataDir", "penguin_data_dir") }
      : {}),
    ...(str("piAgentDir", "pi_agent_dir") !== undefined
      ? { piAgentDir: str("piAgentDir", "pi_agent_dir") }
      : {}),
    ...(str("penguinServerUrl", "penguin_server_url") !== undefined
      ? { penguinServerUrl: str("penguinServerUrl", "penguin_server_url") }
      : {}),
    ...(bool("statusOverlay", "status_overlay") !== undefined
      ? { statusOverlay: bool("statusOverlay", "status_overlay") }
      : {}),
    ...(controlTokens !== undefined ? { controlTokens } : {}),
    ...(controlToken !== undefined ? { controlToken } : {}),
    ...(controlScopes !== undefined ? { controlScopes } : {}),
    ...(str("ingestToken", "ingest_token") !== undefined
      ? { ingestToken: str("ingestToken", "ingest_token") }
      : {}),
    ...(str("rsiServerUrl", "rsi_server_url") !== undefined
      ? { rsiServerUrl: str("rsiServerUrl", "rsi_server_url") }
      : {}),
    ...(connectionModes !== undefined ? { connectionModes } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(bool("strictWrites", "strict_writes") !== undefined
      ? { strictWrites: bool("strictWrites", "strict_writes") }
      : {}),
    ...(trustedProofKeys !== undefined ? { trustedProofKeys } : {}),
    ...(str("trustedProofKeysFile", "trusted_proof_keys_file") !== undefined
      ? { trustedProofKeysFile: str("trustedProofKeysFile", "trusted_proof_keys_file") }
      : {}),
    ...(trustedPublisherKeys !== undefined ? { trustedPublisherKeys } : {}),
    ...(str("trustedPublisherKeysFile", "trusted_publisher_keys_file") !== undefined
      ? { trustedPublisherKeysFile: str("trustedPublisherKeysFile", "trusted_publisher_keys_file") }
      : {}),
    ...(bool("requireProofSignature", "require_proof_signature") !== undefined
      ? { requireProofSignature: bool("requireProofSignature", "require_proof_signature") }
      : {}),
    ...(bool("requirePublishGrant", "require_publish_grant") !== undefined
      ? { requirePublishGrant: bool("requirePublishGrant", "require_publish_grant") }
      : {}),
    ...(bool("backgroundCapture", "background_capture") !== undefined
      ? { backgroundCapture: bool("backgroundCapture", "background_capture") }
      : {}),
    ...(str("stateDir", "state_dir") !== undefined ? { stateDir: str("stateDir", "state_dir") } : {}),
  };
}

function resolveControlTokens(
  options: AdapterOptions,
  env: NodeJS.ProcessEnv,
): readonly ControlTokenInput[] {
  if (options.controlTokens !== undefined) return options.controlTokens;
  if (options.controlToken !== undefined && options.controlToken !== "") {
    return [{ token: options.controlToken, scopes: options.controlScopes ?? CONTROL_SCOPES }];
  }
  if (env.RSI_CONTROL_TOKEN !== undefined && env.RSI_CONTROL_TOKEN !== "") {
    return [{ token: env.RSI_CONTROL_TOKEN, scopes: CONTROL_SCOPES }];
  }
  return [];
}

function resolveBindingTokens(input: AdapterBindingOptions): readonly ControlTokenInput[] {
  const list: ControlTokenInput[] = [];
  if (input.controlTokens !== undefined) {
    list.push(...input.controlTokens);
  }
  if (input.controlToken !== undefined && input.controlToken !== "") {
    if (!list.some((t) => t.token === input.controlToken)) {
      list.push({
        token: input.controlToken,
        scopes: input.controlScopes ?? CONTROL_SCOPES,
      });
    }
  }
  return list;
}

function computeWorktreeId(resolvedRoot: string): string {
  const key = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  return (
    "tree_" +
    createHash("sha256")
      .update(JSON.stringify([key]))
      .digest("hex")
      .slice(0, 32)
  );
}

function defaultSourceForDriver(
  driver: AdapterDriverKind,
  dirs: {
    codexHome: string;
    opencodeDataDir: string;
    claudeConfigDir: string;
    penguinDataDir: string;
    piAgentDir: string;
    profile?: string;
    projectRoot?: string;
  },
): string {
  const suffix =
    dirs.projectRoot !== undefined
      ? `${dirs.profile ?? ""}\0${normalizePathForHash(dirs.projectRoot)}`
      : dirs.profile;
  if (driver === "codex") return defaultCodexSourceId(dirs.codexHome, suffix);
  if (driver === "opencode") return defaultOpenCodeSourceId(dirs.opencodeDataDir, suffix);
  if (driver === "claude_code") return defaultClaudeSourceId(dirs.claudeConfigDir, suffix);
  if (driver === "pi") return defaultPiSourceId(dirs.piAgentDir, suffix);
  return defaultSourceId(dirs.penguinDataDir, suffix);
}

function defaultPiSourceId(agentDir: string, profile?: string): string {
  const digest = createHash("sha256")
    .update(`pi\0${os.hostname()}\0${normalizePathForHash(agentDir)}\0${profile ?? ""}`)
    .digest("hex");
  return `pi-${digest.slice(0, 16)}`;
}

function normalizePathForHash(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function defaultCodexHome(): string {
  return path.join(os.homedir(), ".codex");
}

function parseCodexRepos(raw?: string): NonNullable<AdapterConfig["codexRepos"]> {
  if (!raw?.trim()) return {};
  try {
    const repos = JSON.parse(raw);
    if (repos && typeof repos === "object" && !Array.isArray(repos)) return repos;
  } catch {
    // Do not include the configured filesystem paths in errors.
  }
  throw new Error("RSI_ADAPTER_CODEX_REPOS must be a JSON object keyed by repository ID.");
}

function defaultOpenCodeSourceId(dataDir: string, profile?: string): string {
  const digest = createHash("sha256")
    .update(`opencode\0${os.hostname()}\0${normalizePathForHash(dataDir)}\0${profile ?? ""}`)
    .digest("hex");
  return `opencode-${digest.slice(0, 16)}`;
}

function defaultClaudeConfigDir(): string {
  return path.join(os.homedir(), ".claude");
}

function defaultClaudeSourceId(configDir: string, profile?: string): string {
  const digest = createHash("sha256")
    .update(`claude_code\0${os.hostname()}\0${normalizePathForHash(configDir)}\0${profile ?? ""}`)
    .digest("hex");
  return `claude-${digest.slice(0, 16)}`;
}

function defaultCodexSourceId(codexHome: string, profile?: string): string {
  const digest = createHash("sha256")
    .update(`codex\0${os.hostname()}\0${normalizePathForHash(codexHome)}\0${profile ?? ""}`)
    .digest("hex");
  return `codex-${digest.slice(0, 16)}`;
}

function parseConnectionModes(raw: string | undefined): readonly ConnectionMode[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length === 0) return undefined;
  const valid: ConnectionMode[] = [];
  for (const part of parts) {
    if (part !== "push" && part !== "pull") {
      throw new Error(
        `RSI_ADAPTER_CONNECTION_MODES must contain "push" or "pull", got ${JSON.stringify(raw)}.`,
      );
    }
    if (!valid.includes(part)) valid.push(part);
  }
  return valid;
}

function parseDriverKind(raw: string | undefined): AdapterDriverKind {
  if (raw === undefined || raw === "") return "penguin";
  if (isHarnessDriverName(raw)) return raw;
  throw new Error(
    `RSI_ADAPTER_DRIVER must be one of ${HARNESS_DRIVER_NAMES.join(", ")}, got ${JSON.stringify(raw)}.`,
  );
}

function validateProfile(profile: string | undefined): string | undefined {
  if (profile === undefined) return undefined;
  if (!PROFILE_PATTERN.test(profile)) {
    throw new Error(`Invalid adapter profile name ${JSON.stringify(profile)}.`);
  }
  return profile;
}

const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_PEM_PREFIX = "-----BEGIN PUBLIC KEY-----";

export function parseStrictBoolean(value: string, label: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`${label} must be true, false, 1, or 0, got ${JSON.stringify(value)}.`);
}

export function parseTrustedProofKeysJson(
  raw: string,
  sourceLabel = "trusted_proof_keys",
): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${sourceLabel} is not valid JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${sourceLabel} must be a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  const out = Object.create(null) as Record<string, string>;

  const recordKey = (keyId: unknown, publicKey: unknown): void => {
    if (typeof keyId !== "string" || !PROOF_KEY_ID_PATTERN.test(keyId)) {
      throw new Error(`${sourceLabel} contains an invalid key_id: ${JSON.stringify(keyId)}.`);
    }
    if (
      typeof publicKey !== "string" ||
      publicKey === "" ||
      (!BASE64URL_32_BYTES.test(publicKey) && !publicKey.trimStart().startsWith(PUBLIC_PEM_PREFIX))
    ) {
      throw new Error(
        `${sourceLabel} entry ${keyId} must be a 43-char base64url key or SPKI PEM public key.`,
      );
    }
    if (Object.hasOwn(out, keyId)) {
      throw new Error(`${sourceLabel} contains duplicate key_id ${JSON.stringify(keyId)}.`);
    }
    Object.defineProperty(out, keyId, {
      value: publicKey,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };

  if (Object.hasOwn(obj, "keys") && typeof obj.keys !== "string") {
    const keysField = obj.keys;
    if (!Array.isArray(keysField) || Object.keys(obj).length !== 1) {
      throw new Error(
        `${sourceLabel} using { "keys": [...] } format must only contain an array of key entries.`,
      );
    }
    for (const item of keysField) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new Error(`${sourceLabel}.keys items must be objects with key_id and public_key.`);
      }
      const entry = item as Record<string, unknown>;
      recordKey(entry.key_id, entry.public_key);
    }
    return out;
  }

  for (const [keyId, publicKey] of Object.entries(obj)) {
    recordKey(keyId, publicKey);
  }
  return out;
}

function resolveTrustedProofKeys(
  options: Pick<AdapterBindingOptions, "trustedProofKeys" | "trustedProofKeysFile">,
  env: NodeJS.ProcessEnv,
): Readonly<Record<string, ProofPublicKeyInput>> | undefined {
  if (options.trustedProofKeys !== undefined) return options.trustedProofKeys;
  const optionFile = blankToUndefined(options.trustedProofKeysFile);
  if (optionFile !== undefined) {
    return loadTrustedProofKeysFile(optionFile, "trustedProofKeysFile");
  }
  const inline = blankToUndefined(env.RSI_ADAPTER_TRUSTED_PROOF_KEYS);
  if (inline !== undefined) {
    return parseTrustedProofKeysJson(inline, "RSI_ADAPTER_TRUSTED_PROOF_KEYS");
  }
  const file = blankToUndefined(env.RSI_ADAPTER_TRUSTED_PROOF_KEYS_FILE);
  if (file !== undefined) {
    return loadTrustedProofKeysFile(file, "RSI_ADAPTER_TRUSTED_PROOF_KEYS_FILE");
  }
  return undefined;
}

function resolveTrustedPublisherKeys(
  options: Pick<AdapterBindingOptions, "trustedPublisherKeys" | "trustedPublisherKeysFile">,
  env: NodeJS.ProcessEnv,
): Readonly<Record<string, ProofPublicKeyInput>> | undefined {
  if (options.trustedPublisherKeys !== undefined) return options.trustedPublisherKeys;
  const optionFile = blankToUndefined(options.trustedPublisherKeysFile);
  if (optionFile !== undefined) {
    return loadTrustedProofKeysFile(optionFile, "trustedPublisherKeysFile");
  }
  const inline = blankToUndefined(env.RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS);
  if (inline !== undefined) {
    return parseTrustedProofKeysJson(inline, "RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS");
  }
  const file = blankToUndefined(env.RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS_FILE);
  if (file !== undefined) {
    return loadTrustedProofKeysFile(file, "RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS_FILE");
  }
  return undefined;
}

function loadTrustedProofKeysFile(filePath: string, sourceLabel: string): Record<string, string> {
  const resolved = path.resolve(filePath);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${sourceLabel} (${resolved}): ${message}`);
  }
  return parseTrustedProofKeysJson(raw, `${sourceLabel} (${resolved})`);
}

function readStrictBoolean(value: string | undefined, label: string): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  return parseStrictBoolean(value, label);
}

function defaultStateDir(): string {
  return path.join(os.homedir(), ".penguin", "rsi-adapter");
}

function defaultPenguinDataDir(): string {
  return path.join(os.homedir(), ".penguin", "data");
}

/** Stable across restarts: host name plus normalized data directory (and profile when set), never cwd. */
function defaultSourceId(penguinDataDir: string, profile?: string): string {
  const key =
    profile === undefined
      ? `penguin\0${os.hostname()}\0${normalizePathForHash(penguinDataDir)}`
      : `penguin\0${os.hostname()}\0${normalizePathForHash(penguinDataDir)}\0${profile}`;
  const digest = createHash("sha256").update(key).digest("hex");
  return `penguin-${digest.slice(0, 16)}`;
}

function readPort(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`RSI_ADAPTER_PORT must be an integer from 0 to 65535, got ${value}.`);
  }
  return port;
}

function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return value;
}
