/**
 * Wires the Claude Code driver: user-settings hooks, and `claude -p` only when an
 * operator-named Docker image is present.
 */
import { inspectIsolation, runEvaluation, type EvalBackend, type EvalSubjectContext, type IsolationReport } from "@prismshadow/rsi-eval-cell";
import type { EvalSubject } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { createEvalRunner, type EvalRunner } from "../codex/eval-runner.js";
import { resolveHookNodeExecutable } from "../codex/hooks.js";
import { ClaudeCodeDriver } from "./driver.js";
import {
  claudeContainerUser,
  claudeDockerBackend,
  claudeHomeLayout,
  copyClaudeCredentials,
  parseClaudeFinalOutput,
  parseClaudeSessionId,
} from "./eval.js";
import { claudeHookHandler, createClaudeHooks, type ClaudeHooks } from "./hooks.js";

export interface ClaudeCodeStack {
  driver: ClaudeCodeDriver;
  hooks: ClaudeHooks;
  evalRunner: EvalRunner;
  isolation: IsolationReport;
}

export interface ClaudeCodeStackOptions {
  adapterPath?: string;
  isolation?: IsolationReport;
  evalBackend?: EvalBackend;
  resolveSubjectContext?: (subject: EvalSubject | undefined) => Promise<EvalSubjectContext | undefined>;
}

export function createClaudeCodeStack(
  config: AdapterConfig,
  db: AdapterDatabase,
  options: ClaudeCodeStackOptions = {},
): ClaudeCodeStack {
  const image = config.claudeEvalImage;
  const isolation =
    options.isolation ??
    (image !== undefined
      ? inspectIsolation({}, image)
      : { docker: false, bubblewrap: false, backend: null });
  const hooks = createClaudeHooks({
    db,
    sourceId: config.sourceId,
    stateDir: config.stateDir,
    configDir: config.claudeConfigDir,
    buildHandler: (hookId) => {
      const runtime = resolveHookNodeExecutable();
      return claudeHookHandler({
        nodePath: runtime.nodePath,
        runAsNode: runtime.runAsNode,
        adapterPath: options.adapterPath ?? process.argv[1] ?? "penguin-rsi-adapter",
        stateDir: config.stateDir,
        hookId,
        sourceId: config.sourceId,
      });
    },
  });
  const backend =
    options.evalBackend ??
    (isolation.backend === "docker" && image !== undefined ? claudeDockerBackend({ image }) : null);
  const { loosenCredential } = claudeContainerUser();
  const evalRunner = createEvalRunner({
    db,
    sourceId: config.sourceId,
    stateDir: config.stateDir,
    backend,
    ...(options.resolveSubjectContext !== undefined
      ? { resolveSubjectContext: options.resolveSubjectContext }
      : {}),
    evaluate: (input) =>
      runEvaluation({
        ...input,
        homeLayout: claudeHomeLayout(),
        parseSessionId: parseClaudeSessionId,
        parseFinalOutput: parseClaudeFinalOutput,
        copyCredentials: (home) =>
          copyClaudeCredentials({
            configDir: config.claudeConfigDir,
            cellHome: home,
            loosenCredential,
          }),
      }),
  });
  const driver = new ClaudeCodeDriver({
    config,
    db,
    hooks,
    evalRunner,
    evalAvailable: backend !== null,
  });
  return { driver, hooks, evalRunner, isolation };
}
