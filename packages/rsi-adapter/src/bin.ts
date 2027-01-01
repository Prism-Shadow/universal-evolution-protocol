import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { RsiError } from "@prismshadow/rsi-protocol";
import {
  parseAdapterBindingsJson,
  parseStrictBoolean,
  parseTrustedProofKeysJson,
  resolveConfig,
  type AdapterConfig,
  type AdapterDriverKind,
  type AdapterOptions,
} from "./config.js";
import { openAdapterDatabase, type AdapterDatabase } from "./db.js";
import { createHarnessDriver, driverDataDir, driverSupportsHooks } from "./drivers/registry.js";
import type { HarnessDriver } from "./drivers/types.js";
import { runHookShim } from "./drivers/codex/shim.js";
import { acquireAdapterLock, pidAlive } from "./lock.js";
import { pushAllSessions } from "./push/client.js";
import { ingestSpoolFiles } from "./queue/spool.js";
import { startRsiAdapter } from "./server.js";

const USAGE = `penguin-rsi-adapter <serve|push-once|status|hook|spool-once|install-hooks|uninstall-hooks> [options]

Options:
  --driver                   Harness driver (penguin|codex|claude_code|opencode|pi, default penguin)
  --pi-agent-dir             Pi agent directory (default ~/.pi/agent)
  --harness-version          Override reported harness_version
  --opencode-data-dir        OpenCode data directory (default ~/.local/share/opencode)
  --opencode-config-dir      OpenCode config directory (default ~/.config/opencode)
  --opencode-db              OpenCode database file (default <data>/opencode.db, or OPENCODE_DB)
  --opencode-eval-image      OpenCode isolation image (eval.run stays off unless this image is present)
  --penguin-eval-image       Penguin isolation image (default hiyouga/penguinharness:latest)
  --profile                  Profile subdirectory for state isolation
  --codex-home               Codex CLI home directory (default ~/.codex)
  --claude-config-dir        Claude Code config directory (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --claude-eval-image        Docker image that contains claude; eval.run stays off without one
  --eval-image               Isolated eval cell image (default: the built-in cell image)
  --host                     Listen address (default 127.0.0.1)
  --port                     Listen port (default 7374)
  --state-dir                Adapter state directory
  --data-dir                 Penguin data directory
  --project                  Penguin project id (default default_project)
  --project-root             Local project worktree root
  --worktree                 Alias for --project-root
  --project-instance         Local project instance proof secret
  --managed                  Run in managed multi-binding mode (disables background capture by default)
  --background-capture       Enable or disable background capture loop (true|false)
  --bindings                 JSON array or object of source bindings
  --bindings-file            Path to JSON file of source bindings (live-reloaded)
  --agent                    Bound agent id
  --source-id                Stable source id
  --server-url               RSI server base URL
  --penguin-url              Penguin server base URL for the status overlay
  --trusted-proof-keys       JSON map or {"keys":[...]} of trusted Ed25519 proof keys
  --trusted-proof-keys-file  Path to JSON file of trusted Ed25519 proof keys
  --require-proof-signature  Require Ed25519 proof signature (true|false)
  --hook-id                  Hook id for "hook"; a single target for install/uninstall
  --event                    Event for a single-hook install (Stop|SessionEnd)
  --dry-run                  install-hooks: report the change without writing
  --purge-buffer             uninstall-hooks: drop that hook's unconsumed notifications
  --watch-parent-pid         serve: exit cleanly when the given parent PID is no longer alive
`;

/** The hook pair every install targets unless one id is named. */
const DEFAULT_HOOKS = [
  { id: "stop", event: "Stop" as const },
  { id: "session-end", event: "SessionEnd" as const },
];

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "serve") {
    await serve(flags);
    return;
  }
  if (command === "push-once") {
    await pushOnce(flags);
    return;
  }
  if (command === "status") {
    await status(flags);
    return;
  }
  if (command === "hook") {
    await hook(flags);
    return;
  }
  if (command === "spool-once") {
    await spoolOnce(flags);
    return;
  }
  if (command === "install-hooks") {
    await installHooks(flags);
    return;
  }
  if (command === "uninstall-hooks") {
    await uninstallHooks(flags);
    return;
  }
  process.stderr.write(USAGE);
  process.exitCode = 1;
}

/** One id with `--hook-id`, else the default Stop + SessionEnd pair. */
function hookTargets(flags: Flags): { id: string; event: "Stop" | "SessionEnd" }[] {
  const hookId = flags["hook-id"];
  if (hookId === undefined || hookId === "") return DEFAULT_HOOKS;
  const event = flags.event ?? (hookId === "session-end" ? "SessionEnd" : "Stop");
  return [{ id: hookId, event: event as "Stop" | "SessionEnd" }];
}

/** The hook manager for the CLI; no isolation probe, because the CLI never runs a cell. */
function codexHooksFor(config: AdapterConfig, db: AdapterDatabase) {
  if (!driverSupportsHooks(config.driver)) {
    throw new Error(`Hooks are not supported for driver ${JSON.stringify(config.driver)}.`);
  }
  const built = createHarnessDriver(config.driver, {
    config,
    db,
    adapterPath: process.argv[1] ?? "penguin-rsi-adapter",
    isolation: { docker: false, bubblewrap: false, backend: null },
  });
  const hooks = built.driver.hooks;
  if (hooks === undefined) {
    throw new Error(`Hooks are not supported for driver ${JSON.stringify(config.driver)}.`);
  }
  return hooks;
}

async function installHooks(flags: Flags): Promise<void> {
  const config = resolveConfig(optionsFrom(flags));
  const release = acquireAdapterLock(config.stateDir);
  try {
    const db = openAdapterDatabase(config.stateDir);
    try {
      const hooks = codexHooksFor(config, db);
      const results = [];
      for (const target of hookTargets(flags)) {
        results.push(
          await hooks.install({
            hook_id: target.id,
            event: target.event,
            delivery: { mode: "local_buffer" },
            ...(flags["dry-run"] === "true" ? { dry_run: true } : {}),
          }),
        );
      }
      process.stdout.write(`${JSON.stringify(results)}\n`);
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

async function uninstallHooks(flags: Flags): Promise<void> {
  const config = resolveConfig(optionsFrom(flags));
  const release = acquireAdapterLock(config.stateDir);
  try {
    const db = openAdapterDatabase(config.stateDir);
    try {
      const hooks = codexHooksFor(config, db);
      const purge = flags["purge-buffer"] === "true";
      const results = [];
      for (const target of hookTargets(flags)) {
        try {
          results.push(await hooks.remove(target.id, purge));
        } catch (error) {
          if (error instanceof RsiError && error.code === "hook_not_found") {
            results.push({ hook_id: target.id, removed: false, purged_count: 0 });
          } else {
            throw error;
          }
        }
      }
      process.stdout.write(`${JSON.stringify(results)}\n`);
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

async function hook(flags: Flags): Promise<void> {
  const hookId = flags["hook-id"];
  if (hookId === undefined || hookId === "") {
    process.stderr.write("hook needs --hook-id.\n");
    return;
  }
  const config = resolveConfig(optionsFrom(flags));
  const result = await runHookShim({
    hookId,
    sourceId: config.sourceId,
    stateDir: config.stateDir,
    stdin: process.stdin,
  });
  if (result.dropped !== null) {
    process.stderr.write(
      `hook event dropped: ${result.dropped}${result.detail ? ` (${result.detail})` : ""}\n`,
    );
  }
}

async function spoolOnce(flags: Flags): Promise<void> {
  const config = resolveConfig(optionsFrom(flags));
  const release = acquireAdapterLock(config.stateDir);
  try {
    const db = openAdapterDatabase(config.stateDir);
    try {
      process.stdout.write(
        `${JSON.stringify(ingestSpoolFiles({ queue: db.queue, sourceId: config.sourceId, stateDir: config.stateDir }))}\n`,
      );
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

async function serve(flags: Flags): Promise<void> {
  let watchParentPid: number | undefined;
  if (flags["watch-parent-pid"] !== undefined) {
    const parsedPid = Number(flags["watch-parent-pid"]);
    if (!Number.isInteger(parsedPid) || parsedPid <= 0) {
      throw new Error(
        `--watch-parent-pid must be a positive integer, got ${flags["watch-parent-pid"]}.`,
      );
    }
    watchParentPid = parsedPid;
  }
  const options = optionsFrom(flags);
  const config = resolveConfig(options);
  const parentFile = config.projectRoot || config.managed ? process.env.RSI_LOCAL_PROJECT_SERVER_LOCK : undefined;
  const readParent = () => {
    if (!parentFile) return undefined;
    const parent = JSON.parse(readFileSync(parentFile, "utf8"));
    if (parent.pid !== watchParentPid || typeof parent.startedAt !== "string") throw new Error("Unexpected L3 instance.");
    return parent.startedAt;
  };
  const parentStartedAt = readParent();
  const release = acquireAdapterLock(config.stateDir, watchParentPid);
  try {
    const started = await startRsiAdapter(options);
    process.stdout.write(`${started.url}\n`);
    await new Promise<void>((resolve) => {
      let stopping = false;
      let watchdog: ReturnType<typeof setInterval> | undefined;
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        if (watchdog !== undefined) clearInterval(watchdog);
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        void started.close().then(() => {
          release();
          resolve();
        });
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      if (watchParentPid !== undefined) {
        watchdog = setInterval(() => {
          if (!pidAlive(watchParentPid)) return stop();
          if (parentFile) {
            try {
              if (readParent() !== parentStartedAt) stop();
            } catch {
              stop();
            }
          }
        }, 1_000);
        watchdog.unref();
      }
    });
    process.exit(0);
  } catch (error) {
    release();
    throw error;
  }
}

async function pushOnce(flags: Flags): Promise<void> {
  const base = resolveConfig(optionsFrom(flags));
  const config = base.bindings === undefined
    ? base
    : base.bindings.find((binding) => binding.sourceId === base.sourceId);
  if (!config || config.projectRoot || !config.connectionModes.includes("push")) {
    throw new RsiError("permission_denied", "push-once requires a push-enabled, non-project source.", {
      phase: "push_traces",
    });
  }
  if (config.rsiServerUrl === undefined || config.ingestToken === undefined) {
    throw new Error("push-once needs RSI_SERVER_URL and RSI_INGEST_TOKEN.");
  }
  const release = acquireAdapterLock(config.stateDir);
  try {
    const db = openAdapterDatabase(config.stateDir);
    const driver = createHarnessDriver(config.driver, { config, db }).driver;
    const closable = driver as HarnessDriver & { close?: () => void };
    try {
      const results = await pushAllSessions({
        serverUrl: config.rsiServerUrl,
        ingestToken: config.ingestToken,
        driver,
        assignRevision: (sessionId, content, metadata) =>
          db.assignRevision(config.sourceId, sessionId, content, metadata),
        connection: {
          harness_type: driver.harnessType,
          ...(driver.harnessVersion !== undefined
            ? { harness_version: driver.harnessVersion }
            : {}),
          connection_modes: [...config.connectionModes],
          access_level: config.accessLevel,
          capabilities: driver.capabilities(),
          default_visibility: config.visibility,
        },
      });
      process.stdout.write(`${JSON.stringify(results)}\n`);
    } finally {
      closable.close?.();
      db.close();
    }
  } finally {
    release();
  }
}

async function status(flags: Flags): Promise<void> {
  const config = resolveConfig(optionsFrom(flags));
  const base = `http://${config.host}:${config.port}`;
  let healthy = false;
  try {
    const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) });
    healthy = response.ok;
  } catch {
    healthy = false;
  }
  let queue: Record<string, unknown> | undefined;
  if (existsSync(path.join(config.stateDir, "state.db"))) {
    const db = openAdapterDatabase(config.stateDir);
    try {
      const usage = db.queue.queueUsage(config.sourceId);
      const sourceState = db.queue.getSourceState(config.sourceId);
      queue = {
        pending_revisions: usage.pendingRevisions,
        total_bytes: usage.totalBytes,
        oldest_unacked_at: usage.oldestUnackedAt,
        paused_reason: sourceState?.pausedReason ?? null,
        quota_halted_at: sourceState?.quotaHaltedAt ?? null,
        loss_intervals: sourceState?.lossIntervals ?? [],
      };
    } finally {
      db.close();
    }
  }
  process.stdout.write(
    `${JSON.stringify({
      service: "rsi-adapter",
      driver: config.driver,
      ...(config.profile !== undefined ? { profile: config.profile } : {}),
      source_id: config.sourceId,
      url: base,
      state_dir: config.stateDir,
      data_dir: driverDataDir(config),
      healthy,
      ...(queue !== undefined ? { queue } : {}),
    })}\n`,
  );
}

type Flags = Record<string, string>;

function optionsFrom(flags: Flags): AdapterOptions {
  const port = flags.port === undefined ? undefined : readPort(flags.port);
  const trustedProofKeys =
    flags["trusted-proof-keys"] === undefined
      ? undefined
      : parseTrustedProofKeysJson(flags["trusted-proof-keys"], "--trusted-proof-keys");
  const trustedPublisherKeys =
    flags["trusted-publisher-keys"] === undefined
      ? undefined
      : parseTrustedProofKeysJson(flags["trusted-publisher-keys"], "--trusted-publisher-keys");
  const requireProofSignature =
    flags["require-proof-signature"] === undefined
      ? undefined
      : parseStrictBoolean(flags["require-proof-signature"], "--require-proof-signature");
  const managed =
    flags.managed === undefined ? undefined : parseStrictBoolean(flags.managed, "--managed");
  const backgroundCapture =
    flags["background-capture"] === undefined
      ? undefined
      : parseStrictBoolean(flags["background-capture"], "--background-capture");
  const parsedBindings =
    flags.bindings === undefined
      ? undefined
      : parseAdapterBindingsJson(flags.bindings, "--bindings");
  const projectRoot = flags["project-root"] ?? flags.worktree;
  const projectInstance = flags["project-instance"] ?? parsedBindings?.projectInstance;
  return {
    ...(flags.driver !== undefined ? { driver: flags.driver as AdapterDriverKind } : {}),
    ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
    ...(flags["codex-home"] !== undefined ? { codexHome: flags["codex-home"] } : {}),
    ...(flags["claude-config-dir"] !== undefined
      ? { claudeConfigDir: flags["claude-config-dir"] }
      : {}),
    ...(flags["claude-eval-image"] !== undefined
      ? { claudeEvalImage: flags["claude-eval-image"] }
      : {}),
    ...(flags["eval-image"] !== undefined ? { evalImage: flags["eval-image"] } : {}),
    ...(flags["penguin-eval-image"] !== undefined
      ? { penguinEvalImage: flags["penguin-eval-image"] }
      : {}),
    ...(flags["opencode-data-dir"] !== undefined
      ? { opencodeDataDir: flags["opencode-data-dir"] }
      : {}),
    ...(flags["opencode-config-dir"] !== undefined
      ? { opencodeConfigDir: flags["opencode-config-dir"] }
      : {}),
    ...(flags["opencode-db"] !== undefined ? { opencodeDbPath: flags["opencode-db"] } : {}),
    ...(flags["opencode-eval-image"] !== undefined
      ? { opencodeEvalImage: flags["opencode-eval-image"] }
      : {}),
    ...(flags["pi-agent-dir"] !== undefined ? { piAgentDir: flags["pi-agent-dir"] } : {}),
    ...(flags["harness-version"] !== undefined ? { harnessVersion: flags["harness-version"] } : {}),
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(flags["state-dir"] !== undefined ? { stateDir: flags["state-dir"] } : {}),
    ...(flags["data-dir"] !== undefined ? { penguinDataDir: flags["data-dir"] } : {}),
    ...(flags.project !== undefined ? { projectId: flags.project } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    ...(projectInstance !== undefined ? { projectInstance } : {}),
    ...(managed !== undefined ? { managed } : {}),
    ...(backgroundCapture !== undefined ? { backgroundCapture } : {}),
    ...(parsedBindings !== undefined ? { bindings: parsedBindings.bindings } : {}),
    ...(flags["bindings-file"] !== undefined ? { bindingsFile: flags["bindings-file"] } : {}),
    ...(flags.agent !== undefined ? { agentId: flags.agent } : {}),
    ...(flags["source-id"] !== undefined ? { sourceId: flags["source-id"] } : {}),
    ...(flags["server-url"] !== undefined ? { rsiServerUrl: flags["server-url"] } : {}),
    ...(flags["penguin-url"] !== undefined ? { penguinServerUrl: flags["penguin-url"] } : {}),
    ...(trustedProofKeys !== undefined ? { trustedProofKeys } : {}),
    ...(flags["trusted-proof-keys-file"] !== undefined
      ? { trustedProofKeysFile: flags["trusted-proof-keys-file"] }
      : {}),
    ...(trustedPublisherKeys !== undefined ? { trustedPublisherKeys } : {}),
    ...(flags["trusted-publisher-keys-file"] !== undefined
      ? { trustedPublisherKeysFile: flags["trusted-publisher-keys-file"] }
      : {}),
    ...(requireProofSignature !== undefined ? { requireProofSignature } : {}),
  };
}

function readPort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be an integer from 0 to 65535, got ${value}.`);
  }
  return port;
}

function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const [command = "serve", ...rest] = argv;
  const flags: Flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = "true";
      continue;
    }
    flags[key] = next;
    i += 1;
  }
  return { command, flags };
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
