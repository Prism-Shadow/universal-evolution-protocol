/**
 * Start the adapter: open `state.db`, build the selected driver(s) and the Skill/Target engines,
 * and listen. Supports both single-source mode and multi-binding, multi-driver managed mode.
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import {
  assertDisjointBindingTokens,
  loadAdapterBindingsFile,
  resolveBindingConfig,
  resolveBindingsList,
  resolveConfig,
  type AdapterBindingOptions,
  type AdapterConfig,
  type AdapterDriverKind,
  type AdapterOptions,
} from "./config.js";
import { openAdapterDatabase, type AdapterDatabase } from "./db.js";
import { createHarnessDriver, type DriverBuildContext } from "./drivers/registry.js";
import type { HarnessDriver } from "./drivers/types.js";
import { createAdapterApp } from "./http/app.js";
import { controlCredential } from "./http/gate.js";
import {
  assertDisjointRouteBindings,
  capabilitiesForSource,
  type AdapterRouteBinding,
} from "./http/routes.js";
import { closeServer, listen } from "./http/listen.js";
import { startCaptureDeliveryLoop, type CaptureDeliveryLoop } from "./queue/daemon.js";
import { createSkillEngine } from "./skills/engine.js";
import { createTargetEngine, type TargetEngine } from "./targets/engine.js";

export interface AdapterBindingSummary {
  sourceId: string;
  driver: AdapterDriverKind;
  projectId: string;
  agentId?: string;
  projectRoot?: string;
  worktreeId?: string;
  stateDir: string;
}

export interface StartedAdapter {
  url: string;
  host: string;
  port: number;
  app: Hono;
  close: () => Promise<void>;
  upsertBinding: (binding: AdapterBindingOptions) => Promise<AdapterBindingSummary>;
  removeBinding: (sourceId: string) => Promise<boolean>;
  listBindings: () => AdapterBindingSummary[];
}

interface MountedBinding {
  config: AdapterConfig;
  fingerprint: string;
  route: AdapterRouteBinding;
  loop?: CaptureDeliveryLoop;
  fromFile?: boolean;
  close: () => Promise<void>;
}

function bindingFingerprint(cfg: AdapterConfig): string {
  return JSON.stringify({
    sourceId: cfg.sourceId,
    driver: cfg.driver,
    projectRoot: cfg.projectRoot ?? null,
    projectId: cfg.projectId,
    agentId: cfg.agentId ?? null,
    stateDir: cfg.stateDir,
    codexHome: cfg.codexHome,
    claudeConfigDir: cfg.claudeConfigDir,
    opencodeDataDir: cfg.opencodeDataDir,
    opencodeConfigDir: cfg.opencodeConfigDir,
    opencodeDbPath: cfg.opencodeDbPath,
    penguinDataDir: cfg.penguinDataDir,
    piAgentDir: cfg.piAgentDir,
    visibility: cfg.visibility,
    controlTokens: cfg.controlTokens,
    ingestToken: cfg.ingestToken ?? null,
    rsiServerUrl: cfg.rsiServerUrl ?? null,
    strictWrites: cfg.strictWrites ?? false,
    trustedProofKeys: cfg.trustedProofKeys ?? null,
    trustedPublisherKeys: cfg.trustedPublisherKeys ?? null,
    requireProofSignature: cfg.requireProofSignature ?? null,
    requirePublishGrant: cfg.requirePublishGrant ?? null,
    backgroundCapture: cfg.backgroundCapture,
    connectionModes: cfg.connectionModes,
  });
}

function summarizeMounted(mounted: MountedBinding): AdapterBindingSummary {
  const worktreeId = mounted.route.driver.project?.worktreeId;
  return {
    sourceId: mounted.config.sourceId,
    driver: mounted.config.driver,
    projectId: mounted.config.projectId,
    ...(mounted.config.agentId !== undefined ? { agentId: mounted.config.agentId } : {}),
    ...(mounted.config.projectRoot !== undefined
      ? { projectRoot: mounted.config.projectRoot }
      : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    stateDir: mounted.config.stateDir,
  };
}

export async function startRsiAdapter(
  options: AdapterOptions &
    Pick<DriverBuildContext, "isolation" | "evalBackend" | "adapterPath"> = {},
): Promise<StartedAdapter> {
  const config = resolveConfig(options);
  const dbsByStateDir = new Map<string, { db: AdapterDatabase; refs: number }>();
  const mountedBySource = new Map<string, MountedBinding>();

  function acquireDb(stateDir: string): AdapterDatabase {
    const key = path.resolve(stateDir);
    const existing = dbsByStateDir.get(key);
    if (existing !== undefined) {
      existing.refs += 1;
      return existing.db;
    }
    const db = openAdapterDatabase(key);
    dbsByStateDir.set(key, { db, refs: 1 });
    return db;
  }

  function releaseDb(stateDir: string): void {
    const key = path.resolve(stateDir);
    const existing = dbsByStateDir.get(key);
    if (existing === undefined) return;
    existing.refs -= 1;
    if (existing.refs <= 0) {
      dbsByStateDir.delete(key);
      existing.db.close();
    }
  }

  async function buildMountedBinding(
    bindingConfig: AdapterConfig,
    fromFile = false,
  ): Promise<MountedBinding> {
    const db = acquireDb(bindingConfig.stateDir);
    let driver: HarnessDriver | undefined;
    let targetsRef: TargetEngine | undefined;
    const closeDriver = (): void => {
      if (!driver) return;
      const closable = driver as HarnessDriver & { close?: () => void };
      closable.close?.();
    };
    try {
      const built = createHarnessDriver(bindingConfig.driver, {
        config: bindingConfig,
        db,
        ...(options.adapterPath !== undefined ? { adapterPath: options.adapterPath } : {}),
        ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
        ...(options.evalBackend !== undefined ? { evalBackend: options.evalBackend } : {}),
        resolveSubjectContext: async (subject) =>
          targetsRef?.resolveEvalSubjectContext(subject, bindingConfig.agentId),
      });
      built.recover?.();
      driver = built.driver;
      const engine = createSkillEngine({
        db,
        sourceId: bindingConfig.sourceId,
        harnessType: driver.harnessType,
        stateDir: bindingConfig.stateDir,
        strictWrites: bindingConfig.strictWrites === true,
        trustedProofKeys: bindingConfig.trustedProofKeys,
        requireProofSignature: bindingConfig.requireProofSignature,
      });
      const targets = createTargetEngine({
        coordinatorDir: bindingConfig.coordinatorDir,
        db,
        driver,
        sourceId: bindingConfig.sourceId,
        stateDir: bindingConfig.stateDir,
        strictWrites: bindingConfig.strictWrites === true,
        ...(bindingConfig.agentId !== undefined ? { defaultAgentId: bindingConfig.agentId } : {}),
        ...(bindingConfig.trustedProofKeys !== undefined
          ? { trustedVerifierKeys: bindingConfig.trustedProofKeys }
          : {}),
        ...(bindingConfig.trustedPublisherKeys !== undefined
          ? { trustedPublisherKeys: bindingConfig.trustedPublisherKeys }
          : {}),
        ...(bindingConfig.requireProofSignature !== undefined
          ? { requireProofSignature: bindingConfig.requireProofSignature }
          : {}),
        ...(bindingConfig.requirePublishGrant !== undefined
          ? { requirePublishGrant: bindingConfig.requirePublishGrant }
          : {}),
      });
      targetsRef = targets;

      if (!bindingConfig.projectRoot) await engine.reconcile();
      await targets.reconcile();

      const priorSourceState = bindingConfig.projectRoot
        ? null
        : db.queue.getSourceState(bindingConfig.sourceId);
      if (
        priorSourceState?.pausedReason === "permission_denied" ||
        priorSourceState?.pausedReason === "unauthorized"
      ) {
        db.queue.setSourcePaused(bindingConfig.sourceId, null, new Date().toISOString());
      }

      const route: AdapterRouteBinding = {
        driver,
        engine,
        targets,
        db,
        sourceId: bindingConfig.sourceId,
        projectId: bindingConfig.projectId,
        agentId: bindingConfig.agentId,
        connectionModes: bindingConfig.connectionModes,
        accessLevel: bindingConfig.accessLevel,
        defaultVisibility: bindingConfig.visibility,
        tokens: bindingConfig.controlTokens.map((token) =>
          controlCredential(token.token, token.scopes),
        ),
        managed: bindingConfig.managed,
      };

      const loop =
        bindingConfig.projectRoot || !bindingConfig.backgroundCapture
          ? undefined
          : startCaptureDeliveryLoop({
              queue: db.queue,
              driver,
              sourceId: bindingConfig.sourceId,
              stateDir: bindingConfig.stateDir,
              assignRevision: (sessionId, content, metadata) =>
                db.assignRevision(bindingConfig.sourceId, sessionId, content, metadata),
              ...(bindingConfig.rsiServerUrl !== undefined
                ? { serverUrl: bindingConfig.rsiServerUrl }
                : {}),
              ...(bindingConfig.ingestToken !== undefined
                ? { ingestToken: bindingConfig.ingestToken }
                : {}),
              connection: {
                harness_type: driver.harnessType,
                ...(driver.harnessVersion !== undefined
                  ? { harness_version: driver.harnessVersion }
                  : {}),
                connection_modes: [...bindingConfig.connectionModes],
                access_level: bindingConfig.accessLevel,
                capabilities: capabilitiesForSource(driver, targets),
                default_visibility: bindingConfig.visibility,
              },
              onError: (err) => {
                console.error("[rsi-adapter] capture/delivery tick failed:", err);
              },
            });

      return {
        config: bindingConfig,
        fingerprint: bindingFingerprint(bindingConfig),
        route,
        loop,
        fromFile,
        close: async () => {
          await loop?.close();
          closeDriver();
          releaseDb(bindingConfig.stateDir);
        },
      };
    } catch (err) {
      closeDriver();
      releaseDb(bindingConfig.stateDir);
      throw err;
    }
  }

  const watchedBindingsFile =
    config.bindingsFile ??
    (config.managed ? path.join(config.stateDir, "bindings.json") : undefined);
  let lastFileSig: string | null = null;
  let reloadPromise: Promise<void> | null = null;

  function currentFileSig(filePath: string): string | null {
    try {
      const stat = lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) return null;
      return `${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  async function syncBindingsFromFile(): Promise<void> {
    if (watchedBindingsFile === undefined) return;
    const sig = currentFileSig(watchedBindingsFile);
    if (sig === lastFileSig) return;
    if (reloadPromise !== null) {
      await reloadPromise;
      return syncBindingsFromFile();
    }
    reloadPromise = Promise.resolve().then(async () => {
      const nextSig = currentFileSig(watchedBindingsFile);
      if (nextSig === null) {
        for (const [sourceId, mounted] of [...mountedBySource.entries()]) {
          if (mounted.fromFile && sourceId !== config.sourceId) {
            mountedBySource.delete(sourceId);
            await mounted.close();
          }
        }
        lastFileSig = null;
        return;
      }
      const parsed = loadAdapterBindingsFile(watchedBindingsFile, watchedBindingsFile);
      if (config.projectInstance === undefined && parsed.projectInstance !== undefined) {
        config.projectInstance = parsed.projectInstance;
      }
      const resolvedList = resolveBindingsList(config, parsed.bindings);
      const fileSourceIds = new Set(resolvedList.map((b) => b.sourceId));

      const combinedConfigs: AdapterConfig[] = [...resolvedList];
      for (const [sourceId, existing] of mountedBySource.entries()) {
        if (!existing.fromFile && !fileSourceIds.has(sourceId)) {
          combinedConfigs.push(existing.config);
        }
      }
      assertDisjointBindingTokens(combinedConfigs);

      for (const nextCfg of resolvedList) {
        const existing = mountedBySource.get(nextCfg.sourceId);
        const nextFp = bindingFingerprint(nextCfg);
        if (existing !== undefined && existing.fingerprint === nextFp) {
          continue;
        }
        const built = await buildMountedBinding(nextCfg, nextCfg.sourceId !== config.sourceId);
        mountedBySource.set(nextCfg.sourceId, built);
        if (existing !== undefined) {
          await existing.close();
        }
      }

      for (const [sourceId, existing] of [...mountedBySource.entries()]) {
        if (existing.fromFile && !fileSourceIds.has(sourceId) && sourceId !== config.sourceId) {
          mountedBySource.delete(sourceId);
          await existing.close();
        }
      }
      lastFileSig = nextSig;
    }).finally(() => { reloadPromise = null; });
    await reloadPromise;
  }

  try {
    const initialConfigs =
      config.bindings && config.bindings.length > 0 ? config.bindings : [config];
    assertDisjointBindingTokens(initialConfigs);
    for (const itemConfig of initialConfigs) {
      const mounted = await buildMountedBinding(
        itemConfig,
        watchedBindingsFile !== undefined && itemConfig.sourceId !== config.sourceId,
      );
      mountedBySource.set(itemConfig.sourceId, mounted);
    }
    if (watchedBindingsFile !== undefined) {
      lastFileSig = currentFileSig(watchedBindingsFile);
    }

    const primaryMounted =
      mountedBySource.get(config.sourceId) ?? mountedBySource.values().next().value!;

    const app = createAdapterApp({
      ...primaryMounted.route,
      ...(config.projectInstance !== undefined
        ? { projectInstance: config.projectInstance }
        : {}),
      getBindings: async () => {
        await syncBindingsFromFile();
        return [...mountedBySource.values()].map((m) => m.route);
      },
    });

    const listening = await listen(app, config.host, config.port);
    let closed = false;

    return {
      url: `http://${config.host}:${listening.port}`,
      host: config.host,
      port: listening.port,
      app,
      upsertBinding: async (input: AdapterBindingOptions): Promise<AdapterBindingSummary> => {
        const nextCfg = resolveBindingConfig({ ...config, managed: true }, input);
        const candidateConfigs = [...mountedBySource.values()]
          .filter((m) => m.config.sourceId !== nextCfg.sourceId)
          .map((m) => m.config);
        candidateConfigs.push(nextCfg);
        assertDisjointBindingTokens(candidateConfigs);

        const existing = mountedBySource.get(nextCfg.sourceId);
        const nextFp = bindingFingerprint(nextCfg);
        if (existing !== undefined && existing.fingerprint === nextFp) {
          existing.fromFile = false;
          return summarizeMounted(existing);
        }
        const mounted = await buildMountedBinding(nextCfg, false);
        const candidateRoutes = [...mountedBySource.values()]
          .filter((m) => m.config.sourceId !== nextCfg.sourceId)
          .map((m) => m.route);
        candidateRoutes.push(mounted.route);
        try {
          assertDisjointRouteBindings(candidateRoutes);
        } catch (err) {
          await mounted.close();
          throw err;
        }
        mountedBySource.set(nextCfg.sourceId, mounted);
        if (existing !== undefined) {
          await existing.close();
        }
        return summarizeMounted(mounted);
      },
      removeBinding: async (sourceId: string): Promise<boolean> => {
        const existing = mountedBySource.get(sourceId);
        if (existing === undefined) return false;
        mountedBySource.delete(sourceId);
        await existing.close();
        return true;
      },
      listBindings: (): AdapterBindingSummary[] => {
        return [...mountedBySource.values()].map(summarizeMounted);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await closeServer(listening.server);
        for (const mounted of [...mountedBySource.values()]) {
          mountedBySource.delete(mounted.config.sourceId);
          await mounted.close();
        }
      },
    };
  } catch (error) {
    for (const mounted of [...mountedBySource.values()]) {
      mountedBySource.delete(mounted.config.sourceId);
      await mounted.close();
    }
    throw error;
  }
}
