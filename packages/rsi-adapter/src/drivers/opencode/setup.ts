/**
 * Wires the OpenCode driver for `serve`: the shared eval job runner over `opencode run`,
 * offered only when an isolated backend was probed. Hooks stay absent.
 */
import { runEvaluation, type EvalBackend, type EvalSubjectContext, type IsolationReport } from "@prismshadow/rsi-eval-cell";
import type { EvalSubject } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { createEvalRunner, type EvalRunner } from "../codex/eval-runner.js";
import { OpenCodeDriver } from "./driver.js";
import {
  copyOpenCodeAuth,
  inspectOpenCodeIsolation,
  opencodeContainerUser,
  opencodeDockerBackend,
  opencodeHomeLayout,
  parseOpenCodeFinalOutput,
  parseOpenCodeSessionId,
} from "./eval.js";

export interface OpenCodeStack {
  driver: OpenCodeDriver;
  evalRunner: EvalRunner;
  isolation: IsolationReport;
}

export interface OpenCodeStackOptions {
  isolation?: IsolationReport;
  evalBackend?: EvalBackend;
  resolveSubjectContext?: (
    subject: EvalSubject | undefined,
  ) => Promise<EvalSubjectContext | undefined>;
}

export function createOpenCodeStack(
  config: AdapterConfig,
  db: AdapterDatabase,
  options: OpenCodeStackOptions = {},
): OpenCodeStack {
  const image = config.opencodeEvalImage;
  const isolation = options.isolation ?? inspectOpenCodeIsolation(image);
  const { loosenCredential } = opencodeContainerUser();
  const backend =
    options.evalBackend ??
    (isolation.backend === "docker" && image !== undefined ? opencodeDockerBackend(image) : null);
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
        homeLayout: opencodeHomeLayout(),
        parseSessionId: parseOpenCodeSessionId,
        parseFinalOutput: parseOpenCodeFinalOutput,
        copyCredentials: (home) =>
          copyOpenCodeAuth({
            dataDir: config.opencodeDataDir,
            cellHome: home,
            loosenCredential,
          }),
      }),
  });
  const driver = new OpenCodeDriver({
    config,
    db,
    dbPath: config.opencodeDbPath,
    dataDir: config.opencodeDataDir,
    configDir: config.opencodeConfigDir,
    skillsDir: config.opencodeSkillsDir,
    sourceId: config.sourceId,
    harnessVersion: config.harnessVersion,
    visibility: config.visibility,
    evalRunner,
    evalAvailable: backend !== null,
  });
  return { driver, evalRunner, isolation };
}
