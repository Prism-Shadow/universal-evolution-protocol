/**
 * Wires the Codex driver for `serve`: the hook manager (with a short-lived app-server for live
 * trust state), the evaluation runner over whichever isolation backend was probed, and the
 * driver itself. Both `bin.ts` and `server.ts` build the stack here so the CLI and the HTTP
 * surface cannot drift.
 */
import {
  hostCodexBackend,
  matchedCodexBackend,
  type EvalSubjectContext,
} from "@prismshadow/rsi-eval-cell";
import type { EvalSubject } from "@prismshadow/rsi-protocol";
import { CodexAppServerClient } from "./app-server.js";
import { CodexDriver } from "./driver.js";
import { createEvalRunner, type EvalRunner } from "./eval-runner.js";
import { findCodexExecutable, probeCodexVersion, resolveCodexCommand } from "./executable.js";
import {
  dockerBackend,
  inspectIsolation,
  type EvalBackend,
  type IsolationReport,
} from "./eval.js";
import {
  createCodexHooks,
  resolveHookNodeExecutable,
  shimHandlerCommand,
  type CodexHooks,
} from "./hooks.js";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";

export interface CodexStack {
  driver: CodexDriver;
  hooks: CodexHooks;
  evalRunner: EvalRunner;
  isolation: IsolationReport;
}

export interface CodexStackOptions {
  /** This adapter's entry point, for the hook shim command. Defaults to `process.argv[1]`. */
  adapterPath?: string;
  isolation?: IsolationReport;
  evalBackend?: EvalBackend;
  resolveSubjectContext?: (
    subject: EvalSubject | undefined,
  ) => Promise<EvalSubjectContext | undefined>;
}

export function createCodexStack(
  config: AdapterConfig,
  db: AdapterDatabase,
  options: CodexStackOptions = {},
): CodexStack {
  const image = config.evalImage;
  if (process.env.RSI_CODEX_DEMO === "1" && (!config.codexEvalModel ||
      config.codexHome !== process.env.RSI_CODEX_DEMO_HOME || process.env.RSI_ALLOW_HOST_CODEX_EVAL === "true")) {
    throw new Error("Codex Demo requires an explicit model, isolated home and Docker-only evaluation.");
  }
  const allowHostEval = process.env.RSI_ALLOW_HOST_CODEX_EVAL === "true";
  let matched: (EvalBackend & { runtime: { version: string; model: string } }) | undefined;
  // Use the same launcher as app-server, including npm shims on Windows.
  const launcher = () => resolveCodexCommand(findCodexExecutable(undefined));
  if (config.codexEvalModel !== undefined) {
    const executable = launcher();
    try {
      matched = matchedCodexBackend(config.codexEvalModel, image, undefined, executable);
    } catch (err) {
      if (allowHostEval) {
        matched = hostCodexBackend({
          model: config.codexEvalModel, executable,
          codexHomeSource: config.codexHome,
        });
      } else {
        throw err;
      }
    }
  }
  const isolation: IsolationReport = matched
    ? { docker: true, bubblewrap: false, backend: "docker" }
    : options.isolation ?? inspectIsolation({}, image);
  let fallbackHost: EvalBackend | null = null;
  if (
    !matched &&
    options.evalBackend === undefined &&
    options.isolation === undefined &&
    isolation.backend === null &&
    allowHostEval
  ) {
    try {
      fallbackHost = hostCodexBackend({ codexHomeSource: config.codexHome, executable: launcher() });
    } catch {
      fallbackHost = null;
    }
  }
  const hooks = createCodexHooks({
    db,
    sourceId: config.sourceId,
    stateDir: config.stateDir,
    codexHome: config.codexHome,
    buildHandler: (hookId) => {
      const runtime = resolveHookNodeExecutable();
      return shimHandlerCommand({
        nodePath: runtime.nodePath,
        runAsNode: runtime.runAsNode,
        adapterPath: options.adapterPath ?? process.argv[1] ?? "penguin-rsi-adapter",
        stateDir: config.stateDir,
        hookId,
        sourceId: config.sourceId,
      });
    },
    appServer: async () => {
      const client = new CodexAppServerClient({
        env: { ...process.env, CODEX_HOME: config.codexHome },
      });
      try {
        await client.initialize();
        return client;
      } catch {
        await client.close().catch(() => undefined);
        return null;
      }
    },
  });
  const backend =
    matched ??
    options.evalBackend ??
    (isolation.backend === "docker" ? dockerBackend(image) : fallbackHost);
  const cap = Number(process.env.RSI_EXPERIMENT_CONCURRENCY ?? process.env.RSI_EVAL_CONCURRENCY ?? 2);
  if (!Number.isInteger(cap) || cap < 1 || cap > 32) throw new Error("Expected evaluation concurrency from 1 to 32.");
  const evalRunner = createEvalRunner({
    maxConcurrentJobs: cap,
    db,
    sourceId: config.sourceId,
    stateDir: config.stateDir,
    // Bubblewrap is probed but not implemented in this PR; only Docker is an execution backend.
    backend,
    codexHomeSource: config.codexHome,
    ...(options.resolveSubjectContext !== undefined
      ? { resolveSubjectContext: options.resolveSubjectContext }
      : {}),
  });
  const harnessVersion = config.harnessVersion ?? matched?.runtime.version ?? probeCodexVersion(config.codexHome);
  const driver = new CodexDriver({
    config: { ...config, harnessVersion },
    db,
    hooks,
    evalRunner,
    evalAvailable: backend !== null,
    codexCell: matched?.runtime,
  });
  return { driver, hooks, evalRunner, isolation };
}
