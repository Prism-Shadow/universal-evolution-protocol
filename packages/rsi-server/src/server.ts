import { serve } from "@hono/node-server";
import { createHash } from "node:crypto";
import {
  dockerBackend,
  hostCodexBackend,
  inspectIsolation,
  matchedCodexBackend,
  sweepEvalCells,
  type IsolationReport,
} from "@prismshadow/rsi-eval-cell";
import fs, { mkdirSync } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { BenchmarkStore } from "./benchmarks/store.js";
import { AdapterClient } from "./client/adapter-client.js";
import type { SsrfPolicy } from "./client/ssrf.js";
import { resolveConfig, type RsiServerConfig, type RsiServerOptions } from "./config.js";
import { openRsiDatabase, type SqliteDatabase } from "./db.js";
import { ExperimentEngine, type ExperimentDrivers } from "./experiments/engine.js";
import { RunEventBus } from "./experiments/events.js";
import { loadNamedExperimentDrivers } from "./experiments/drivers/loader.js";
import { createBuiltinExperimentAlgorithms } from "./experiments/drivers/builtin-algorithms.js";
import { createHarborExperimentDrivers } from "./experiments/drivers/harbor.js";
import { sweepHarborHomes } from "./experiments/drivers/harbor-profile.js";
import { createReferenceExperimentDrivers } from "./experiments/drivers/reference.js";
import { createCodexModelClient, createExperimentModelClient } from "./experiments/model/client.js";
import { backfillExperimentSplits } from "./experiments/backfill.js";
import { recoverInterruptedRuns } from "./experiments/recovery.js";
import { ProjectLifetime, type LocalBinding } from "./project/lifecycle.js";
import { createRsiApp } from "./http/app.js";
import {
  acquireServerLock,
  loadOrCreateAdminToken,
  releaseServerLock,
  updateServerLock,
} from "./lock.js";
import { ProofKeyStore } from "./proof/key-store.js";
import { loadOrCreateMasterKey } from "./service/crypto.js";
import { startRevisionGc, type GcRunResult, type RevisionGcHandle } from "./service/gc.js";
import { RsiIngestService } from "./service/ingest.js";
import { RsiBlobStore } from "./store/blob-store.js";
import { RsiRepo } from "./store/repo.js";

export interface StartRsiServerOptions extends RsiServerOptions {
  localProject?: LocalBinding;
  now?: () => Date;
  experimentDrivers?: Partial<ExperimentDrivers>;
  experimentAlgorithms?: Readonly<Record<string, Partial<ExperimentDrivers>>>;
  experimentEvalIsolation?: IsolationReport;
}

export interface RunningRsiServer {
  project?: ProjectLifetime;
  url: string;
  host: string;
  port: number;
  adminToken: string;
  dataDir: string;
  app: Hono;
  runGcNow: () => Promise<GcRunResult>;
  close: () => Promise<void>;
}

interface ListeningServer {
  listening: boolean;
  address(): string | { port: number } | null;
  close(callback?: (err?: Error) => void): void;
  closeAllConnections?: () => void;
  once(event: "error", listener: (err: Error) => void): void;
  once(event: "listening", listener: () => void): void;
  off(event: "error", listener: (err: Error) => void): void;
  off(event: "listening", listener: () => void): void;
}

function listen(server: ListeningServer): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
}

export async function startRsiServer(opts: StartRsiServerOptions = {}): Promise<RunningRsiServer> {
  const config = resolveConfig(opts);
  if (opts.localProject && config.host !== "127.0.0.1") throw new Error("Local projects require loopback.");
  if (config.harborProfile && opts.experimentDrivers) {
    throw new Error("The isolated Harbor runner cannot use custom experiment drivers.");
  }
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(path.join(config.dataDir, "blobs"), { recursive: true });
  acquireServerLock(config.dataDir, { host: config.host, port: config.port });
  let db: SqliteDatabase | undefined;
  let http: ListeningServer | undefined;
  let gc: RevisionGcHandle | undefined;
  let eventBus: RunEventBus | undefined;
  let experiments: ExperimentEngine | undefined;
  try {
    sweepHarborHomes(config.dataDir);
    db = openRsiDatabase(path.join(config.dataDir, "rsi.db"));
    const adminToken = loadOrCreateAdminToken(config.dataDir, config.adminToken);
    const masterKey = loadOrCreateMasterKey(config.dataDir, config.masterKey);
    const caCert =
      config.adapterCaCertPath !== undefined
        ? fs.readFileSync(config.adapterCaCertPath)
        : undefined;
    const ssrfPolicy: SsrfPolicy = {
      requireHttpsForRemote: config.requireHttpsForRemote,
      allowLoopback: config.allowLoopbackAdapter,
      allowedCidrs: config.allowedAdapterCidrs,
      allowedHosts: config.allowedAdapterHosts,
    };
    const now = opts.now ?? (() => new Date());
    const adapterClient = new AdapterClient({ masterKey, ssrfPolicy, caCert, projectInstance: opts.localProject?.instance });
    const proofKeys = ProofKeyStore.loadOrCreate(config.dataDir, now);
    const benchmarks = new BenchmarkStore(config.dataDir, !!opts.localProject);
    eventBus = new RunEventBus();
    const repo = new RsiRepo(db);
    const ingest = new RsiIngestService({
      repo,
      blobs: new RsiBlobStore(config.dataDir),
      now,
    });
    const algorithms: Record<string, Partial<ExperimentDrivers>> = {
      ...(opts.experimentAlgorithms ?? {}),
    };
    let experimentDrivers = opts.experimentDrivers;
    let projectReady = true;
    let cell: { image: string; version: string } | undefined;
    if (experimentDrivers === undefined && config.experimentDriversModule !== undefined) {
      const named = await loadNamedExperimentDrivers(config.experimentDriversModule, {
        dataDir: config.dataDir,
        repo,
        benchmarks,
        adapterClient,
        proofKeys,
        now,
      });
      experimentDrivers = named.drivers;
      if (algorithms[named.name] === undefined) algorithms[named.name] = named.drivers;
    } else if (experimentDrivers === undefined) {
      const defaults = createDefaultExperimentDrivers(
        config,
        { adapterClient, benchmarks, ingest, now },
        opts.experimentEvalIsolation,
      );
      experimentDrivers = defaults?.drivers;
      cell = defaults?.cell;
      // A plain HTTP grader does not identify the model actually used by an unpinned mirror.
      projectReady = !!config.harborProfile || !!cell;
      if (defaults?.algorithms) {
        for (const [name, algoDrivers] of Object.entries(defaults.algorithms)) {
          if (algorithms[name] === undefined) algorithms[name] = algoDrivers;
        }
      }
    }
    await backfillExperimentSplits(repo, benchmarks, now().toISOString());
    recoverInterruptedRuns(
      repo,
      now().toISOString(),
      "server_restarted",
      "Experiment run was interrupted because the server restarted while it was queued or running.",
    );
    const codexModel = config.experimentModelDriver === "codex-cli" ? config.experimentModel : undefined;
    experiments = new ExperimentEngine({
      repo,
      ingest,
      benchmarks,
      proofKeys,
      adapterClient,
      eventBus,
      now,
      drivers: experimentDrivers,
      algorithms,
      codexModel,
      isolatedHarbor: config.harborProfile && {
        model: config.harborProfile.model,
        codexVersion: config.harborProfile.codexVersion,
      },
      diagnosticPolicy: config.diagnosticPolicy,
    });
    const project = opts.localProject
      ? new ProjectLifetime(opts.localProject, () => experiments!.hasActiveRuns(),
        {
          ready: projectReady && experiments.stageAvailability().auto,
          runner: config.experimentDriversModule ? "custom" : "platform_mirror",
          provider: config.experimentModelUrl ? "openai-compatible" : "custom",
          model_id: config.experimentModel ?? "custom",
          ...experiments.runtimeProfile(),
          ...(cell && { codex_version: cell.version }),
          endpoint: config.experimentModelUrl && new URL(config.experimentModelUrl).host,
          revision: config.harborProfile?.revision ?? createHash("sha256").update(JSON.stringify([
            config.experimentModelUrl, config.experimentModelDriver, config.experimentEvalImage, cell,
            config.experimentDriversModule, config.experimentDriversModule && fs.statSync(config.experimentDriversModule).mtimeMs,
          ])).digest("hex"),
        })
      : undefined;
    const app = createRsiApp({
      project,
      codexModel,
      harborProfileRevision: config.harborProfile?.revision,
      repo,
      ingest,
      adminToken,
      dataDir: config.dataDir,
      masterKey,
      ssrfPolicy,
      adapterClient,
      proofKeys,
      benchmarks,
      eventBus,
      experiments,
      now,
    });
    gc = startRevisionGc({
      repo,
      ingest,
      now,
      ttlDays: config.gcTtlDays,
      intervalMs: config.gcIntervalMs,
    });
    http = serve({ fetch: app.fetch, hostname: config.host, port: config.port }) as ListeningServer;
    await listen(http);
    const bound = http.address();
    if (bound === null || typeof bound === "string") {
      throw new Error("rsi-server did not bind a TCP port");
    }
    if (bound.port !== config.port) updateServerLock(config.dataDir, { port: bound.port });
    const url = `http://${config.host}:${bound.port}`;
    let closed = false;
    const database = db;
    const server = http;
    const gcHandle = gc;
    const bus = eventBus;
    const expEngine = experiments;
    const close = async () => {
      if (closed) return;
      closed = true;
      gcHandle.stop();
      bus.closeAll();
      await expEngine.flushActiveRuns();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        database.close();
      } catch {
        // Already closed.
      }
      releaseServerLock(config.dataDir);
    };
    return {
      url,
      host: config.host,
      port: bound.port,
      adminToken,
      dataDir: config.dataDir,
      app,
      project,
      runGcNow: () => gcHandle.runOnce(),
      close,
    };
  } catch (err) {
    gc?.stop();
    eventBus?.closeAll();
    if (http !== undefined) {
      http.closeAllConnections?.();
      http.close();
    }
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    releaseServerLock(config.dataDir);
    throw err;
  }
}

function createDefaultExperimentDrivers(
  config: RsiServerConfig,
  deps: {
    adapterClient: AdapterClient;
    benchmarks: BenchmarkStore;
    ingest: RsiIngestService;
    now: () => Date;
  },
  isolationOverride?: IsolationReport,
):
  | {
      cell?: { image: string; version: string };
      drivers: Partial<ExperimentDrivers>;
      algorithms: Record<string, Partial<ExperimentDrivers>>;
    }
  | undefined {
  if (config.experimentModel === undefined) return undefined;
  // A killed process may leave a cell (including its credential copy) behind.
  sweepEvalCells(config.dataDir);
  const image = config.experimentEvalImage;
  // The cell's only credential input is this auth copy; without it platform runs cannot succeed.
  const allowHostEval = process.env.RSI_ALLOW_HOST_CODEX_EVAL === "true";
  const codexHomeSource =
    config.experimentEvalCodexHome !== undefined &&
    (fs.existsSync(path.join(config.experimentEvalCodexHome, "auth.json")) ||
      (allowHostEval && fs.existsSync(path.join(config.experimentEvalCodexHome, "config.toml"))))
      ? config.experimentEvalCodexHome
      : undefined;
  let backend, model, codexCell, cell;
  if (config.experimentModelDriver === "codex-cli") {
    if (!codexHomeSource) throw new Error("codex-cli requires a Codex home with auth.json.");
    try {
      backend = matchedCodexBackend(config.experimentModel, image);
      cell = { image: backend.imageId, version: backend.runtime.version };
    } catch (err) {
      if (allowHostEval) {
        backend = hostCodexBackend({
          model: config.experimentModel,
          codexHomeSource,
        });
      } else {
        throw err;
      }
    }
    codexCell = backend.runtime;
    model = createCodexModelClient({
      stateDir: config.dataDir,
      backend,
      codexHomeSource,
      timeoutMs: config.experimentModelTimeoutMs,
    });
  } else {
    const isolation = isolationOverride ?? inspectIsolation({}, image);
    let fallbackHost = null;
    if (
      isolation.backend !== "docker" &&
      isolationOverride === undefined &&
      allowHostEval &&
      codexHomeSource !== undefined
    ) {
      try {
        fallbackHost = hostCodexBackend({ codexHomeSource });
      } catch {
        fallbackHost = null;
      }
    }
    backend = isolation.backend === "docker" ? dockerBackend(image) : fallbackHost;
    model = createExperimentModelClient({
      url: config.experimentModelUrl!,
      model: config.experimentModel,
      apiKey: config.experimentModelApiKey,
      jsonMode: !!config.harborProfile,
      timeoutMs: config.experimentModelTimeoutMs,
    });
  }
  const reference = createReferenceExperimentDrivers({
    adapterClient: deps.adapterClient,
    benchmarks: deps.benchmarks,
    model,
    codexCell,
    platformMirror: {
      stateDir: config.dataDir,
      backend,
      ...(codexHomeSource !== undefined ? { codexHomeSource } : {}),
    },
  });
  const drivers = createHarborExperimentDrivers({
    dataDir: config.dataDir,
    profile: config.harborProfile,
    benchmarks: deps.benchmarks,
    adapterClient: deps.adapterClient,
    model,
    ingest: deps.ingest,
    now: deps.now,
    fallback: reference,
  });
  const algorithms = createBuiltinExperimentAlgorithms({
    benchmarks: deps.benchmarks,
    model,
  });
  return { drivers, algorithms, cell };
}
