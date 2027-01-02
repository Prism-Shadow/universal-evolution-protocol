/**
 * Wires the Penguin driver for `serve`: the shared eval job runner over the Penguin cell,
 * offered only when an isolated backend was probed. Hooks stay absent.
 */
import {
  inspectIsolation,
  runEvaluation,
  type EvalBackend,
  type EvalSubjectContext,
  type IsolationReport,
} from "@prismshadow/rsi-eval-cell";
import type { EvalSubject } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { createEvalRunner, type EvalRunner } from "../codex/eval-runner.js";
import { PenguinDriver } from "./driver.js";
import {
  DEFAULT_PENGUIN_EVAL_IMAGE,
  copyPenguinProjectConfig,
  parsePenguinFinalOutput,
  parsePenguinSessionId,
  penguinContainerUser,
  penguinDockerBackend,
  penguinHomeLayout,
} from "./eval.js";

export interface PenguinStack {
  driver: PenguinDriver;
  evalRunner: EvalRunner;
  isolation: IsolationReport;
}

export interface PenguinStackOptions {
  isolation?: IsolationReport;
  evalBackend?: EvalBackend;
  resolveSubjectContext?: (
    subject: EvalSubject | undefined,
  ) => Promise<EvalSubjectContext | undefined>;
}

export function createPenguinStack(
  config: AdapterConfig,
  db: AdapterDatabase,
  options: PenguinStackOptions = {},
): PenguinStack {
  const projectId = config.projectId;
  const agentId = config.agentId ?? "default_agent";
  const image = config.penguinEvalImage ?? DEFAULT_PENGUIN_EVAL_IMAGE;
  const isolation = options.isolation ?? inspectIsolation({}, image);
  const { loosenCredential } = penguinContainerUser();
  const backend =
    options.evalBackend ??
    (isolation.backend === "docker" ? penguinDockerBackend({ image, projectId, agentId }) : null);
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
        homeLayout: penguinHomeLayout(projectId, agentId),
        parseSessionId: parsePenguinSessionId,
        parseFinalOutput: parsePenguinFinalOutput,
        copyCredentials: (home) =>
          copyPenguinProjectConfig({
            penguinDataDir: config.penguinDataDir,
            projectId,
            cellHome: home,
            loosenCredential,
          }),
      }),
  });
  const driver = new PenguinDriver({
    penguinDataDir: config.penguinDataDir,
    sourceId: config.sourceId,
    projectId,
    ...(config.agentId !== undefined ? { agentId: config.agentId } : {}),
    harnessVersion: config.harnessVersion,
    visibility: config.visibility,
    serverUrl: config.penguinServerUrl,
    statusOverlay: config.statusOverlay,
    managed: config.managed,
    connectionModes: config.connectionModes,
    backgroundCapture: config.backgroundCapture,
    evalRunner,
    evalAvailable: backend !== null,
  });
  return { driver, evalRunner, isolation };
}
