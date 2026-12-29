import { serve } from "@hono/node-server";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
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
import { SKILLOPT_EXPERIMENT_ALGORITHM, UEPOPT_EXPERIMENT_ALGORITHM } from "./experiments/algorithms.js";
import { RunEventBus } from "./experiments/events.js";
import { EXTERNAL_CLAIM_TTL_MS } from "./experiments/handoff.js";
import { loadNamedExperimentDrivers } from "./experiments/drivers/loader.js";
import { createBuiltinExperimentAlgorithms } from "./experiments/drivers/builtin-algorithms.js";
import { createHarborExperimentDrivers } from "./experiments/drivers/harbor.js";
import { sweepHarborHomes } from "./experiments/drivers/harbor-profile.js";
import { createReferenceExperimentDrivers } from "./experiments/drivers/reference.js";
import { createCodexModelClient, createExperimentModelClient } from "./experiments/model/client.js";
import { backfillExperimentSplits } from "./experiments/backfill.js";
import { recoverInterruptedRuns } from "./experiments/recovery.js";
import {
  DEFAULT_IDLE_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_RELEASE_GRACE_MS,
  ProjectLifetime,
  type LocalBinding,
} from "./project/lifecycle.js";
import { createRsiApp } from "./http/app.js";
import { bearerToken } from "./http/gate.js";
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
import { hashRsiToken, tokensEqual } from "./service/keys.js";
import { RsiBlobStore } from "./store/blob-store.js";
import { RsiRepo } from "./store/repo.js";

export interface ManagedLifecycleConfig {
  idleMs?: number;
  leaseTtlMs?: number;
  releaseGraceMs?: number;
}

export interface StartRsiServerOptions extends RsiServerOptions {
  localProject?: LocalBinding;
  managed?: boolean | ManagedLifecycleConfig;
  onIdle?: () => void;
  now?: () => Date;
  experimentDrivers?: Partial<ExperimentDrivers>;
  experimentAlgorithms?: Readonly<Record<string, Partial<ExperimentDrivers>>>;
  experimentEvalIsolation?: IsolationReport;
}

export interface RunningRsiServer {
  project?: ProjectLifetime;
  lifetime: ProjectLifetime;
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

async function allocateLoopbackPort(host: string): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, host, () => resolve());
  });
  const address = socket.address();
  await new Promise<void>((resolve, reject) => {
    socket.close((err) => (err ? reject(err) : resolve()));
  });
  if (address === null || typeof address === "string") {
    throw new Error("rsi-server did not allocate a TCP port");
  }
  return address.port;
}

function isPollingOrPassiveConsoleRoute(method: string, pathname: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (pathname.endsWith("/targets/list") || pathname.endsWith("/targets/pull")) return true;
  if (
    pathname.endsWith("/project/status") ||
    pathname.endsWith("/project/show") ||
    pathname.endsWith("/project/disconnect") ||
    pathname.endsWith("/project/connect")
  ) {
    return true;
  }
  return false;
}

export async function startRsiServer(opts: StartRsiServerOptions = {}): Promise<RunningRsiServer> {
  const resolved = resolveConfig(opts);
  const config = resolved.port === 0
    ? { ...resolved, port: await allocateLoopbackPort(resolved.host) }
    : resolved;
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
  let lifecycleWatchdog: ReturnType<typeof setInterval> | undefined;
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
    const benchmarks = new BenchmarkStore(config.dataDir, !!opts.localProject, config.allowUnevenHarborSplits);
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
    const bundledAlgorithms = new Set<string>();
    let moduleVersion: string | undefined;
    let projectReady = true;
    let cell: { image: string; version: string } | undefined;
    const usedDriversModule =
      experimentDrivers === undefined ? config.experimentDriversModule : undefined;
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
      moduleVersion = createHash("sha256").update(fs.readFileSync(config.experimentDriversModule)).digest("hex");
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
          if (Object.hasOwn(algorithms, name)) {
            if (name === SKILLOPT_EXPERIMENT_ALGORITHM || name === UEPOPT_EXPERIMENT_ALGORITHM) {
              throw new Error(`Cannot replace bundled Skill optimizer: ${name}`);
            }
            continue;
          }
          algorithms[name] = algoDrivers;
          bundledAlgorithms.add(name);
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
      bundledAlgorithms, moduleVersion,
      algorithms,
      codexModel,
      isolatedHarbor: config.harborProfile && {
        model: config.harborProfile.model,
        codexVersion: config.harborProfile.codexVersion,
        ...(config.optimizerProfile && { optimizer: {
          model_id: config.optimizerProfile.model,
          wire_api: config.optimizerProfile.wireApi,
          endpoint_digest: createHash("sha256").update(config.optimizerProfile.url).digest("hex"),
        } }),
      },
      diagnosticPolicy: config.diagnosticPolicy,
      evalConcurrency: config.experimentEvalConcurrency,
    });
    const runtimeInfo = {
      ready: projectReady && experiments.stageAvailability().auto,
      runner: usedDriversModule ? "custom" : "platform_mirror",
      provider: config.experimentModelUrl ? "openai-compatible" : "custom",
      model_id: config.experimentModel ?? "custom",
      ...experiments.runtimeProfile(),
      ...(cell && { codex_version: cell.version }),
      endpoint: config.experimentModelUrl && new URL(config.experimentModelUrl).host,
      revision:
        config.harborProfile?.revision ??
        createHash("sha256")
          .update(
            JSON.stringify([
              config.experimentModelUrl,
              config.experimentModelDriver,
              config.experimentEvalImage,
              cell,
              usedDriversModule,
              usedDriversModule &&
                fs.existsSync(usedDriversModule) &&
                fs.statSync(usedDriversModule).mtimeMs,
            ]),
          )
          .digest("hex"),
    };
    const clock = () => now().getTime();
    const managedCfg: ManagedLifecycleConfig =
      typeof opts.managed === "object" && opts.managed !== null ? opts.managed : {};
    const rawIdleMs = Number(
      managedCfg.idleMs ??
        process.env.RSI_STACK_IDLE_MS ??
        process.env.RSI_PROJECT_IDLE_MS ??
        DEFAULT_IDLE_MS,
    );
    const idleMs = Number.isSafeInteger(rawIdleMs) && rawIdleMs >= 100 ? rawIdleMs : DEFAULT_IDLE_MS;
    const rawLeaseTtlMs = Number(
      managedCfg.leaseTtlMs ?? process.env.RSI_LEASE_TTL_MS ?? DEFAULT_LEASE_TTL_MS,
    );
    const leaseTtlMs =
      Number.isSafeInteger(rawLeaseTtlMs) && rawLeaseTtlMs >= 100
        ? rawLeaseTtlMs
        : DEFAULT_LEASE_TTL_MS;
    const rawGraceMs = Number(
      managedCfg.releaseGraceMs ?? process.env.RSI_RELEASE_GRACE_MS ?? DEFAULT_RELEASE_GRACE_MS,
    );
    const releaseGraceMs =
      Number.isSafeInteger(rawGraceMs) && rawGraceMs >= 50 ? rawGraceMs : DEFAULT_RELEASE_GRACE_MS;

    const managedEnabled = Boolean(
      opts.localProject || opts.managed || process.env.RSI_MANAGED_STACK === "1",
    );

    const busy = () => experiments!.hasActiveRuns() || repo.hasPendingRuns() ||
      repo.hasExternalClaimAfter(new Date(clock() - EXTERNAL_CLAIM_TTL_MS).toISOString());
    const project = opts.localProject
      ? new ProjectLifetime(
          opts.localProject,
          busy,
          runtimeInfo,
          clock,
          { leaseTtlMs, releaseGraceMs, sharedStack: false },
        )
      : undefined;
    const lifetime =
      project ??
      new ProjectLifetime(
        {
          instance: "",
          projectId: "default_project",
          sourceId: "",
          name: "",
          idleMs,
        },
        busy,
        runtimeInfo,
        clock,
        { leaseTtlMs, releaseGraceMs, sharedStack: true },
      );

    const isAuthorizedManagedCaller = (authHeader: string | null): boolean => {
      const secret = bearerToken(authHeader ?? undefined);
      if (!secret) return false;
      if (tokensEqual(secret, adminToken)) return true;
      const row = repo.findTokenByHash(hashRsiToken(secret));
      return (
        !!row &&
        row.role === "console" &&
        !row.revokedAt &&
        row.scopes.includes("experiment:read") &&
        (row.expiresAt === null || Date.parse(row.expiresAt) > clock())
      );
    };

    const app = createRsiApp({
      browserOrigin:
        config.host === "127.0.0.1" && !project && config.port
          ? `http://127.0.0.1:${config.port}`
          : undefined,
      browserLease: managedEnabled ? (client, release) => lifetime.lease(client, release) : undefined,
      project,
      lifetime: managedEnabled ? lifetime : undefined,
      projectRuntime: managedEnabled ? runtimeInfo : undefined,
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

    if (managedEnabled) {
      const rawFetch = app.fetch.bind(app);
      const wrappedFetch: typeof app.fetch = async (request, env, executionCtx) => {
        let pathname = "/";
        try {
          pathname = new URL(request.url, "http://127.0.0.1").pathname;
        } catch {
          pathname = "/";
        }
        if (
          config.host === "127.0.0.1" &&
          request.method === "POST" &&
          (pathname === "/stack/heartbeat" || pathname === "/stack/release")
        ) {
          if (request.headers.get("origin")) {
            return new Response(null, { status: 403 });
          }
          if (!isAuthorizedManagedCaller(request.headers.get("authorization"))) {
            return Response.json(
              { error: { code: "unauthorized", message: "A valid Bearer token is required." } },
              { status: 401 },
            );
          }
          const body = (await request.clone().json().catch(() => null)) as {
            clientId?: unknown;
          } | null;
          const clientId = typeof body?.clientId === "string" ? body.clientId.trim() : "";
          if (!clientId || !/^[\w:-]{1,128}$/.test(clientId)) {
            return Response.json(
              { error: { code: "invalid_body", message: "clientId is required." } },
              { status: 400 },
            );
          }
          if (!lifetime.lease(clientId, pathname === "/stack/release")) {
            return Response.json(
              { error: { code: "project_stopping", message: "Project services are stopping." } },
              { status: 409 },
            );
          }
          return Response.json({ ok: true });
        }
        if (
          pathname.startsWith("/console/v1/") &&
          !(project && pathname.startsWith("/console/v1/project/")) &&
          !isPollingOrPassiveConsoleRoute(request.method, pathname)
        ) {
          const fromBrowser =
            Boolean(request.headers.get("origin")) ||
            Boolean(request.headers.get("x-uep-page")) ||
            Boolean(request.headers.get("x-uep-client"));
          return lifetime.use(() => Promise.resolve(rawFetch(request, env, executionCtx)), {
            cli: !fromBrowser && isAuthorizedManagedCaller(request.headers.get("authorization")),
          });
        }
        return rawFetch(request, env, executionCtx);
      };
      app.fetch = wrappedFetch;
    }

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
    const close = async (idle = false) => {
      if (closed) return;
      if (idle && managedEnabled && lifetime.activeLeaseCount() > 0) return;
      closed = true;
      if (lifecycleWatchdog !== undefined) {
        clearInterval(lifecycleWatchdog);
        lifecycleWatchdog = undefined;
      }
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

    if (managedEnabled) {
      const watchIdle = () => {
        if (closed) return;
        if (!lifetime.readyToExit() || lifetime.activeLeaseCount() > 0) return;
        if (opts.onIdle) {
          if (lifecycleWatchdog !== undefined) {
            clearInterval(lifecycleWatchdog);
            lifecycleWatchdog = undefined;
          }
          if (lifetime.activeLeaseCount() > 0) {
            lifecycleWatchdog = setInterval(watchIdle, 100);
            lifecycleWatchdog.unref();
            return;
          }
          opts.onIdle();
          return;
        }
        void close(true);
      };
      lifecycleWatchdog = setInterval(watchIdle, 100);
      lifecycleWatchdog.unref();
    }

    return {
      url,
      host: config.host,
      port: bound.port,
      adminToken,
      dataDir: config.dataDir,
      app,
      project,
      lifetime,
      runGcNow: () => gcHandle.runOnce(),
      close,
    };
  } catch (err) {
    if (lifecycleWatchdog !== undefined) {
      clearInterval(lifecycleWatchdog);
    }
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
  let demoCell: ReturnType<typeof matchedCodexBackend> | undefined;
  if (config.experimentModelDriver === "codex-cli") {
    if (!codexHomeSource) throw new Error("codex-cli requires a Codex home with auth.json.");
    try {
      backend = matchedCodexBackend(config.experimentModel, image);
      cell = { image: backend.imageId, version: backend.runtime.version };
      if (backend.runtime.demo_config_sha256) demoCell = backend;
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
  const teacherTimeoutMs = Number(process.env.RSI_CODEX_DEMO_TEACHER_TIMEOUT_MS ?? config.experimentModelTimeoutMs);
  const demoTeacher = demoCell && codexHomeSource ? { backend: demoCell, codexHomeSource } : undefined;
  if (demoTeacher && (!Number.isSafeInteger(teacherTimeoutMs) || teacherTimeoutMs < 1000 || teacherTimeoutMs > 600000)) {
    throw new Error("RSI_CODEX_DEMO_TEACHER_TIMEOUT_MS must be 1000..600000.");
  }
  const optimizerModel = demoTeacher ? createCodexModelClient({ stateDir: config.dataDir, ...demoTeacher, timeoutMs: teacherTimeoutMs }) : config.optimizerProfile
    ? createExperimentModelClient({
        ...config.optimizerProfile,
        timeoutMs: config.experimentModelTimeoutMs,
        jsonMode: true,
      })
    : model;
  const reference = createReferenceExperimentDrivers({
    adapterClient: deps.adapterClient,
    benchmarks: deps.benchmarks,
    model,
    optimizerModel,
    codexCell,
    concurrency: config.experimentEvalConcurrency,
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
    model: optimizerModel,
    ingest: deps.ingest,
    now: deps.now,
    concurrency: config.experimentEvalConcurrency,
    fallback: reference,
  });
  const algorithms = createBuiltinExperimentAlgorithms({
    benchmarks: deps.benchmarks,
    model: optimizerModel,
  });
  if (demoTeacher && cell) {
    const frozen = cell;
    const runtime = demoTeacher.backend.runtime;
    drivers.recheckDemo = () => {
      const current = matchedCodexBackend(runtime.model, image);
      if (current.imageId !== frozen.image || current.runtime.version !== frozen.version ||
          current.runtime.demo_config_sha256 !== runtime.demo_config_sha256) throw new Error("Codex Demo runtime changed.");
      return { image: frozen.image, model: runtime.model, timeoutMs: teacherTimeoutMs };
    };
  }
  return { drivers, cell, algorithms: {
    ...algorithms,
    [SKILLOPT_EXPERIMENT_ALGORITHM]: drivers,
    [UEPOPT_EXPERIMENT_ALGORITHM]: drivers,
  } };
}
