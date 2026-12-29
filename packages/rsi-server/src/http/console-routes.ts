import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  RsiError,
  TARGET_KINDS,
  TARGET_OPERATION_TYPES,
  computeSessionContentSha256,
  computeSessionMetadataSha256,
  validateAndDecodeSkillBundle,
  type BindingVersion,
  type EvalEnvironment,
  type GatePolicy,
  type ProofRuntime,
  type SkillBundle,
  type SnapshotHeader,
  type TargetKind,
  type TargetOperationType,
} from "@prismshadow/rsi-protocol";
import type { AmspRecord } from "@prismshadow/amsp/records";
import { BenchmarkError } from "../benchmarks/format.js";
import type { BenchmarkStore } from "../benchmarks/store.js";
import {
  listLiveSessions,
  normalizeTitle,
  previewSession,
  pullValidatedPreview,
  supportsPreview,
  type PreviewRef,
} from "../client/live-sessions.js";
import { getBoundAdapterInfo, type AdapterClient } from "../client/adapter-client.js";
import { SsrfError, type SsrfPolicy } from "../client/ssrf.js";
import { parseEvalConcurrency } from "../experiments/verification.js";
import { isAlgorithmName } from "../experiments/algorithms.js";
import type { ExperimentEngine, ExperimentState } from "../experiments/engine.js";
import { formatProgressEvent, formatSseEvent, type RunEventBus, type RunEventRecord } from "../experiments/events.js";
import { mountHandoff } from "./handoff.js";
import { rollbackTarget } from "./rollback.js";
import type { ProofKeyStore } from "../proof/key-store.js";
import type { RsiIngestService } from "../service/ingest.js";
import { parseShortStrings } from "../service/validate.js";
import type { RsiRepo } from "../store/repo.js";
import type { RsiRevisionRow, RsiSourceRow } from "../store/types.js";
import {
  assertConsoleSourceAccess,
  ConsoleError,
  requireConsoleAuth,
  type ConsoleEnv,
} from "./console-auth.js";
import {
  MAX_PAGE,
  NAME_ID_PATTERN,
  TARGET_ID_PATTERN,
  errorCodeOf,
  nameId,
  parseNonNegativeInt,
  pinView,
  readJsonObject,
  recordAudit,
  requireEnum,
  requireString,
  revisionView,
  sessionView,
  sourceIdValue,
  sourceView,
  targetReplicaView,
  targetVersionView,
  upsertValidatedSource,
} from "./shared.js";
import { importSkillTarget, previewSkillTargets } from "./target-import.js";

import type { ProjectLifetime } from "../project/lifecycle.js";
import { projectRound } from "../project/console-round.js";
import { mountProjectRoutes } from "../project/routes.js";

export interface ConsoleDeps {
  project?: ProjectLifetime;
  lifetime?: ProjectLifetime;
  projectRuntime?: ProjectLifetime["runtime"];
  repo: RsiRepo;
  ingest: Pick<RsiIngestService, "readSessionRecords" | "deleteUnreferencedBlobs" | "ingestPush">;
  adapterClient: AdapterClient;
  benchmarks: BenchmarkStore;
  experiments: ExperimentEngine;
  proofKeys: ProofKeyStore;
  eventBus: RunEventBus;
  masterKey: Buffer;
  ssrfPolicy: SsrfPolicy;
  now: () => Date;
}

const EVAL_ENVIRONMENTS: readonly EvalEnvironment[] = ["target_harness", "platform_mirror"];
const GATE_POLICIES: readonly GatePolicy[] = ["score_strict", "pareto", "holdout_mean_gt_3pp_v1"];
const ROLLOUT_STAGES = ["canary", "full"] as const;
const JSON_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const limitJsonBody = bodyLimit({
  maxSize: JSON_BODY_LIMIT_BYTES,
  onError: () => {
    throw new ConsoleError(413, "payload_too_large", "The request body must not exceed 2 MiB.");
  },
});

function fail(status: number, code: string, message: string): never {
  throw new ConsoleError(status, code, message);
}

export function consoleRoutes(deps: ConsoleDeps): Hono<ConsoleEnv> {
  const app = new Hono<ConsoleEnv>();
  const { repo } = deps;
  const gateDeps = {
    findTokenByHash: (hash: string) => repo.findTokenByHash(hash),
    touchToken: (tokenId: string, at: string) => repo.touchToken(tokenId, at),
    now: deps.now,
  };

  app.onError((err, c) => {
    if (err instanceof ConsoleError || err instanceof BenchmarkError) {
      return c.json(
        { error: { code: err.code, message: err.message } },
        err.status as ContentfulStatusCode,
      );
    }
    if (err instanceof SsrfError) {
      return c.json({ error: { code: err.code, message: err.message } }, 400);
    }
    if (err instanceof RsiError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        err.status as ContentfulStatusCode,
      );
    }
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[rsi-server] Unhandled exception under /console/v1: ${text}`);
    return c.json({ error: { code: "internal", message: "Internal error." } }, 500);
  });

  if (deps.project || deps.projectRuntime) mountProjectRoutes(app, deps, deps.project);
  if (deps.project) {
    // Dedicated local services only need session verification, benchmark import and project operations.
    app.use("*", async (c, next) => {
      if ((c.req.method === "GET" &&
            (["/console/v1/session", "/console/v1/sessions"].includes(c.req.path) ||
             /^\/console\/v1\/sessions\/[^/]+\/[^/]+$/.test(c.req.path))) ||
          (c.req.method === "POST" &&
            ["/console/v1/benchmarks/import", "/console/v1/sessions/materialize"].includes(c.req.path))) {
        return next();
      }
      throw new ConsoleError(403, "permission_denied", "Use the project interface.");
    });
  }

  if (!deps.project) {
    app.use("/experiments/:expId/rounds/:round/handoff/*", limitJsonBody);
    app.post("/experiments/:expId/rounds/:round/handoff", limitJsonBody);
    mountHandoff(app, deps, requireConsoleAuth(gateDeps, { scope: "experiment:run" }));
  }

  const recordsOf = async (row: RsiRevisionRow) => {
    const records = await deps.ingest.readSessionRecords(row.blobSha256);
    if (records === null) {
      fail(500, "records_missing", "The stored records of this revision are gone.");
    }
    return records;
  };

  app.get("/session", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), (c) => {
    const auth = c.get("consoleAuth");
    return c.json({
      token_id: auth.token.tokenId,
      project_id: auth.projectId,
      agent_id: auth.agentId,
      scopes: [...auth.scopes],
      proof_keys: deps.proofKeys.listPublicKeys(),
      publisher_keys: deps.proofKeys.listPublisherPublicKeys(),
      features: {
        experiment_stages: deps.experiments.stageAvailability(),
        experiment_algorithms: deps.experiments.listAlgorithms(),
        external_algorithms: deps.experiments.listExternalAlgorithms(),
        experiment_runtime: deps.experiments.runtimeProfile(),
        verification: { version: 1, diagnostic_policy: deps.experiments.diagnosticPolicy() },
      },
    });
  });

  app.get("/sources", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), (c) => {
    const auth = c.get("consoleAuth");
    const sources = repo.listSources({
      projectId: auth.projectId,
      ...(auth.agentId !== null ? { agentId: auth.agentId } : {}),
    });
    return c.json({ sources: sources.map(sourceView) });
  });

  app.put(
    "/sources/:sourceId",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "sources:manage" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const sourceId = sourceIdValue(c.req.param("sourceId") ?? "", fail);
      const body = await readJsonObject(c, fail);
      if (body.project_id !== undefined) {
        const reqProjectId = nameId(
          requireString(body, "project_id", fail, 128),
          "project_id",
          fail,
        );
        if (reqProjectId !== auth.projectId) {
          fail(
            403,
            "permission_denied",
            "This console token cannot manage sources in another Project.",
          );
        }
      }
      const existing = repo.getSource(sourceId);
      if (existing !== null) {
        if (existing.projectId !== auth.projectId) {
          fail(409, "source_id_taken", "That source_id belongs to another Project.");
        }
        if (auth.agentId !== null && existing.agentId !== auth.agentId) {
          fail(403, "permission_denied", "This console token is bound to another Agent.");
        }
      }

      let agentId: string | null;
      if (auth.agentId !== null) {
        if (body.agent_id !== undefined) {
          if (body.agent_id === null) {
            fail(403, "permission_denied", "An agent-bound console token cannot clear agent_id.");
          }
          const reqAgent = nameId(requireString(body, "agent_id", fail, 128), "agent_id", fail);
          if (reqAgent !== auth.agentId) {
            fail(403, "permission_denied", "This console token is bound to another Agent.");
          }
        }
        agentId = auth.agentId;
      } else {
        agentId =
          body.agent_id === undefined
            ? (existing?.agentId ?? null)
            : body.agent_id === null
              ? null
              : nameId(requireString(body, "agent_id", fail, 128), "agent_id", fail);
      }

      const stored = upsertValidatedSource({
        repo,
        sourceId,
        projectId: auth.projectId,
        agentId,
        existing,
        body,
        masterKey: deps.masterKey,
        ssrfPolicy: deps.ssrfPolicy,
        nowIso: deps.now().toISOString(),
        makeError: (status, code, message) => new ConsoleError(status, code, message),
        fail,
      });
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: stored.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "source.upsert",
        proofSha256: null,
        backupId: null,
        result: existing === null ? "created" : "updated",
        details: { has_control_token: stored.controlTokenEnc !== null },
      });
      return c.json({ source: sourceView(stored) }, existing === null ? 201 : 200);
    },
  );

  app.delete(
    "/sources/:sourceId",
    requireConsoleAuth(gateDeps, { scope: "sources:manage" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const sourceId = sourceIdValue(c.req.param("sourceId") ?? "", fail);
      const source = repo.getSource(sourceId);
      assertConsoleSourceAccess(auth, source);
      const result = repo.deleteSource(source.sourceId);
      if (!result.ok) fail(409, "revision_pinned", "A Benchmark pins a revision of this source.");
      await deps.ingest.deleteUnreferencedBlobs(result.unreferencedBlobs);
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "source.delete",
        proofSha256: null,
        backupId: null,
        result: "deleted",
        details: null,
      });
      return c.body(null, 204);
    },
  );

  app.get(
    "/sources/:sourceId/health",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(c.req.param("sourceId") ?? "");
      assertConsoleSourceAccess(auth, source);
      return c.json(await checkSourceHealth(source, deps.adapterClient, repo));
    },
  );

  app.post(
    "/sources/:sourceId/skills/rollback",
    limitJsonBody,
    requireConsoleAuth(gateDeps, {
      scope: "skills:rollback",
      onDenied: ({ token }) => {
        recordAudit(repo, deps.now, {
          projectId: token.projectId,
          sourceId: null,
          actor: `token:${token.tokenId}`,
          tokenId: token.tokenId,
          action: "skill.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "permission_denied", scope: "skills:rollback" },
        });
      },
    }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      if (!source.connectionModes.includes("pull")) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: source.sourceId,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "skill.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "push_only_source" },
        });
        fail(
          409,
          "push_only_source",
          "This source is push-only; run rollback directly on the host adapter.",
        );
      }
      let backupId: string;
      let expected: Record<string, string>;
      let names: string[] | undefined;
      try {
        const body = await readJsonObject(c, fail);
        backupId = requireString(body, "backup_id", fail, 256);
        expected = requireStringMap(body, "expected_current_hashes");
        names =
          body.names === undefined
            ? undefined
            : parseShortStrings(
                body.names,
                "names",
                (message) => new ConsoleError(400, "invalid_request", message),
              );
      } catch (err) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: source.sourceId,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "skill.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: errorCodeOf(err) },
        });
        throw err;
      }
      let res: Awaited<ReturnType<AdapterClient["rollbackSkills"]>>;
      try {
        res = await deps.adapterClient.rollbackSkills(source, {
          ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
          backup_id: backupId,
          expected_current_hashes: expected,
          ...(names !== undefined ? { names } : {}),
        });
      } catch (err) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: source.sourceId,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "skill.rollback",
          proofSha256: null,
          backupId,
          result: "failed",
          details: { code: errorCodeOf(err) },
        });
        throw err;
      }
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "skill.rollback",
        proofSha256: null,
        backupId,
        result: "rolled_back",
        details: { restored: res.restored, removed: res.removed },
      });
      const rbAt = deps.now().toISOString();
      for (const skillName of res.restored) {
        const appliedDigest = res.current_hashes?.[skillName];
        if (typeof appliedDigest === "string") {
          const existing = repo.getTarget(source.sourceId, "default", `skill:${skillName}`);
          repo.markTargetRolledBack({
            sourceId: source.sourceId,
            scope: "default",
            bindingId: skillName,
            kind: "skill",
            agentId: source.agentId ?? "default_agent",
            restoreRef: backupId,
            appliedDigest,
            harnessGeneration: (existing?.liveGeneration ?? 1) + 1,
            at: rbAt,
          });
        }
      }
      return c.json(res);
    },
  );

  app.get(
    "/sources/:sourceId/targets",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      const kindRaw = c.req.query("kind");
      const kind =
        kindRaw === undefined || kindRaw === ""
          ? undefined
          : (TARGET_KINDS as readonly string[]).includes(kindRaw)
            ? (kindRaw as TargetKind)
            : fail(400, "invalid_request", `kind must be one of ${TARGET_KINDS.join(", ")}.`);
      const scopeRaw = c.req.query("scope");
      const scope = scopeRaw !== undefined && scopeRaw !== "" ? scopeRaw : undefined;
      const storedTargets = repo.listTargets({
        projectId: auth.projectId,
        sourceId: source.sourceId,
        ...(kind !== undefined ? { kind } : {}),
        ...(scope !== undefined ? { scope } : {}),
      });
      const targets = storedTargets.map((t) => {
        const versions = repo.listTargetVersions(t.sourceId, t.scope, t.targetId);
        return {
          ...targetReplicaView(t, versions),
          versions: versions.map((v) => targetVersionView(v, t)),
        };
      });
      return c.json({ targets });
    },
  );

  const handleTargetVersions = (c: {
    get: (key: "consoleAuth") => ConsoleEnv["Variables"]["consoleAuth"];
    req: { param: (k: string) => string | undefined; query: (k: string) => string | undefined };
    json: (body: unknown) => Response;
  }) => {
    const auth = c.get("consoleAuth");
    const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
    assertConsoleSourceAccess(auth, source);
    const rawTargetId = c.req.param("targetId") ?? c.req.query("target_id") ?? "";
    let targetId = rawTargetId;
    try {
      targetId = decodeURIComponent(rawTargetId);
    } catch {
      targetId = rawTargetId;
    }
    if (!TARGET_ID_PATTERN.test(targetId)) {
      fail(400, "invalid_request", "target_id has an invalid format.");
    }
    const scope = c.req.query("scope") || "default";
    const target = repo.getTarget(source.sourceId, scope, targetId);
    if (target === null) {
      fail(404, "target_not_found", `No stored target replica for ${targetId}.`);
    }
    const versions = repo.listTargetVersions(source.sourceId, scope, targetId);
    const versionTag = c.req.param("versionTag") ?? c.req.query("version_tag");
    if (versionTag === undefined || versionTag === "") {
      return c.json({
        target: targetReplicaView(target, versions),
        versions: versions.map((v) => targetVersionView(v, target)),
      });
    }
    const version = repo.getTargetVersion(source.sourceId, scope, targetId, versionTag);
    if (version === null) {
      fail(404, "version_not_found", `No stored version ${versionTag} for ${targetId}.`);
    }
    const compareTo = c.req.query("compare_to");
    let comparison: Record<string, unknown> | undefined;
    if (compareTo !== undefined && compareTo !== "") {
      const baseVer = repo.getTargetVersion(source.sourceId, scope, targetId, compareTo);
      if (baseVer === null) {
        fail(404, "version_not_found", `No stored compare_to version ${compareTo}.`);
      }
      comparison = {
        base_version_num: baseVer.versionNum,
        base_version_tag: baseVer.versionTag,
        target_version_num: version.versionNum,
        target_version_tag: version.versionTag,
        base_digest: baseVer.assetDigest,
        target_digest: version.assetDigest,
        changed: baseVer.assetDigest !== version.assetDigest,
        base_value: baseVer.targetValue,
        target_value: version.targetValue,
        change: version.change,
        rationale: version.rationale,
        delta_score: version.deltaScore,
      };
    }
    return c.json({
      target: targetReplicaView(target, versions),
      version: targetVersionView(version, target, { includeAsset: true }),
      ...(comparison !== undefined ? { comparison } : {}),
    });
  };

  app.get(
    "/sources/:sourceId/target-versions",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => handleTargetVersions(c),
  );

  app.get(
    "/sources/:sourceId/targets/:targetId/versions",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => handleTargetVersions(c),
  );

  app.get(
    "/sources/:sourceId/targets/:targetId/versions/:versionTag",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => handleTargetVersions(c),
  );

  app.post(
    "/sources/:sourceId/targets/list",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      if (!source.connectionModes.includes("pull")) {
        fail(
          409,
          "push_only_source",
          "This source is push-only; targets cannot be listed online.",
        );
      }
      const contentType = c.req.header("content-type");
      const body =
        contentType !== undefined && contentType !== "" ? await readJsonObject(c, fail) : {};
      const kind =
        body.kind === undefined ? undefined : requireEnum(body, "kind", TARGET_KINDS, fail);
      const scope =
        body.scope === undefined ? undefined : requireString(body, "scope", fail, 128);
      const cursor =
        body.cursor === undefined ? undefined : requireString(body, "cursor", fail, 256);
      const limit =
        body.limit === undefined
          ? undefined
          : typeof body.limit === "number" && Number.isSafeInteger(body.limit) && body.limit >= 1
            ? body.limit
            : fail(400, "invalid_request", "limit must be a positive integer.");
      const res = await deps.adapterClient.listTargets(source, {
        ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const nowIso = deps.now().toISOString();
      const canPull = typeof deps.adapterClient.pullTarget === "function";
      const enrichedTargets = [];
      for (const descriptor of res.targets) {
        const effScope = descriptor.scope || "default";
        if (effScope !== (scope ?? "default")) {
          fail(409, "binding_conflict", "Adapter returned a target in another scope.");
        }
        const existingLive = repo.getTargetVersion(
          source.sourceId,
          effScope,
          descriptor.target_id,
          "live",
        );
        let pulledAsset: Awaited<ReturnType<AdapterClient["pullTarget"]>> | null = null;
        if (
          canPull &&
          (existingLive === null ||
            existingLive.asset === null ||
            existingLive.assetDigest !== descriptor.current_version.digest)
        ) {
          pulledAsset = await deps.adapterClient
            .pullTarget(source, {
              ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
              target_id: descriptor.target_id,
              scope: effScope,
            })
            .catch(() => null);
        }
        if (pulledAsset && (pulledAsset.target.scope !== effScope ||
            pulledAsset.target.target_id !== descriptor.target_id)) {
          fail(409, "binding_conflict", "Adapter returned a different target.");
        }
        const synced = repo.syncTargetFromHarness({
          sourceId: source.sourceId,
          projectId: auth.projectId,
          agentId: source.agentId,
          descriptor,
          ...(pulledAsset !== null
            ? { asset: pulledAsset.asset, targetValue: pulledAsset.target_value }
            : {}),
          at: nowIso,
        });
        const versions = repo.listTargetVersions(source.sourceId, effScope, descriptor.target_id);
        enrichedTargets.push({
          ...descriptor,
          ...targetReplicaView(synced.target, versions),
        });
      }
      return c.json({
        ...res,
        targets: enrichedTargets,
      });
    },
  );

  app.post(
    "/sources/:sourceId/targets/preview",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      const contentType = c.req.header("content-type");
      const body =
        contentType !== undefined && contentType !== "" ? await readJsonObject(c, fail) : {};
      if (body.kind !== undefined && body.kind !== "skill") {
        fail(409, "unsupported_capability", "Only Skill targets are supported.");
      }
      if (body.include_sections !== undefined && typeof body.include_sections !== "boolean") {
        fail(400, "invalid_request", "include_sections must be a boolean.");
      }
      const scope =
        body.scope === undefined ? undefined : requireString(body, "scope", fail, 128);
      if (body.target_id !== undefined) {
        return c.json(await importSkillTarget({
          repo, adapterClient: deps.adapterClient, source, projectId: auth.projectId, preview: true,
          targetId: requireString(body, "target_id", fail, 192), scope: scope ?? "default",
          version: requireString(body, "version", fail, 256), at: deps.now().toISOString(),
        }));
      }
      return c.json(
        await previewSkillTargets({
          adapterClient: deps.adapterClient,
          source,
          includeSections: body.include_sections === true,
          ...(scope !== undefined ? { scope } : {}),
        }),
      );
    },
  );

  app.post(
    "/sources/:sourceId/targets/import",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      const body = await readJsonObject(c, fail);
      const targetId = requireString(body, "target_id", fail, 192);
      const scope = requireString(body, "scope", fail, 128);
      const version = requireString(body, "version", fail, 256);
      const result = await importSkillTarget({
        backup: body.backup === true, repo,
        adapterClient: deps.adapterClient,
        source,
        projectId: auth.projectId,
        targetId,
        scope,
        version,
        at: deps.now().toISOString(),
      });
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "target.import",
        proofSha256: null,
        backupId: null,
        result: "imported",
        details: {
          target_id: result.target.target_id,
          scope: result.target.scope,
          version: result.target.version,
          binding_id: result.target.binding_id,
        },
      });
      return c.json(result, 201);
    },
  );

  app.post(
    "/sources/:sourceId/targets/pull",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      if (!source.connectionModes.includes("pull")) {
        fail(
          409,
          "push_only_source",
          "This source is push-only; targets cannot be pulled online.",
        );
      }
      const body = await readJsonObject(c, fail);
      const targetId = requireString(body, "target_id", fail, 192);
      if (!TARGET_ID_PATTERN.test(targetId)) {
        fail(400, "invalid_request", "target_id has an invalid format.");
      }
      const scope =
        body.scope === undefined ? undefined : requireString(body, "scope", fail, 128);
      const res = await deps.adapterClient.pullTarget(source, {
        ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
        target_id: targetId,
        ...(scope !== undefined ? { scope } : {}),
      });
      if (res.target.scope !== (scope ?? "default") || res.target.target_id !== targetId) {
        fail(409, "binding_conflict", "Adapter returned a different target.");
      }
      const synced = repo.syncTargetFromHarness({
        sourceId: source.sourceId,
        projectId: auth.projectId,
        agentId: source.agentId,
        descriptor: res.target,
        asset: res.asset,
        targetValue: res.target_value,
        at: deps.now().toISOString(),
      });
      const versions = repo.listTargetVersions(
        source.sourceId,
        synced.target.scope,
        synced.target.targetId,
      );
      return c.json({
        ...res,
        target: {
          ...res.target,
          ...targetReplicaView(synced.target, versions),
        },
        replica: {
          ...targetReplicaView(synced.target, versions),
          versions: versions.map((v) => targetVersionView(v, synced.target)),
        },
      });
    },
  );

  app.post(
    "/sources/:sourceId/targets/rollback",
    limitJsonBody,
    requireConsoleAuth(gateDeps, {
      scope: "skills:rollback",
      onDenied: ({ token }) => {
        recordAudit(repo, deps.now, {
          projectId: token.projectId,
          sourceId: null,
          actor: `token:${token.tokenId}`,
          tokenId: token.tokenId,
          action: "target.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "permission_denied", scope: "skills:rollback" },
        });
      },
    }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      if (!source.connectionModes.includes("pull")) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: source.sourceId,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "target.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "push_only_source" },
        });
        fail(
          409,
          "push_only_source",
          "This source is push-only; run rollback directly on the host adapter.",
        );
      }

      let bindingId: string;
      let restoreRef: string;
      let expectedCurrent: BindingVersion;
      let targetDigest: string;
      let scope: string;
      let reason: string;
      let requestId: string | undefined;
      try {
        const body = await readJsonObject(c, fail);
        bindingId = requireString(body, "binding_id", fail, 128);
        restoreRef = requireString(body, "restore_ref", fail, 256);
        scope = body.scope === undefined ? "default" : requireString(body, "scope", fail, 128);
        if (bindingId === "context_memory:AGENTS.md") {
          fail(409, "unsupported_capability", "AGENTS.md is read-only.");
        }
        reason =
          body.reason === undefined
            ? "console_rollback"
            : requireString(body, "reason", fail, 1024);
        requestId =
          body.request_id === undefined
            ? undefined
            : requireString(body, "request_id", fail, 256);
        const expCurRaw = body.expected_current;
        if (typeof expCurRaw !== "object" || expCurRaw === null || Array.isArray(expCurRaw)) {
          fail(400, "invalid_request", "expected_current must be an object.");
        }
        const expCurObj = expCurRaw as Record<string, unknown>;
        const expBindingId =
          expCurObj.binding_id === undefined
            ? bindingId
            : requireString(expCurObj, "binding_id", fail, 128);
        if (expBindingId !== bindingId) {
          fail(400, "invalid_request", "expected_current.binding_id must match binding_id.");
        }
        const expDigest = requireString(expCurObj, "digest", fail, 128);
        const expGen = expCurObj.generation;
        if (typeof expGen !== "number" || !Number.isSafeInteger(expGen) || expGen < 0) {
          fail(400, "invalid_request", "expected_current.generation must be a non-negative integer.");
        }
        expectedCurrent = {
          binding_id: expBindingId,
          digest: expDigest,
          generation: expGen,
        };

        // Discover previous_version.digest from any experiment round that produced restoreRef.
        let discovered: string | undefined;
        const exps = repo.listExperiments({
          projectId: auth.projectId,
          sourceId: source.sourceId,
        });
        for (const exp of exps) {
          if ((exp.scope ?? "default") !== scope || exp.agentId !== source.agentId ||
              (exp.bindingId ?? exp.skillName) !== bindingId) continue;
          const st = exp.state as Partial<ExperimentState>;
          for (const r of Object.values(st.rounds ?? {})) {
            if (r.write_receipt?.restore_ref === restoreRef && r.write_receipt.binding_id === bindingId) {
              discovered = r.write_receipt.previous_version.digest;
              break;
            }
          }
          if (discovered !== undefined) break;
        }
        if (discovered !== undefined && body.target_digest !== undefined && body.target_digest !== discovered) {
          fail(400, "invalid_request", "target_digest does not match the recorded restore_ref.");
        }
        targetDigest = discovered ?? (typeof body.target_digest === "string" && body.target_digest !== ""
          ? body.target_digest : "absent");
      } catch (err) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: source.sourceId,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "target.rollback",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: errorCodeOf(err) },
        });
        throw err;
      }

      return c.json(await rollbackTarget(deps, auth, source, {
        scope, bindingId, restoreRef, expectedCurrent, targetDigest, reason, requestId,
      }));
    },
  );

  app.get("/sessions", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), async (c) => {
    const auth = c.get("consoleAuth");
    const sourceId = c.req.query("source_id");
    if (sourceId !== undefined) {
      sourceIdValue(sourceId, fail);
      const source = repo.getSource(sourceId);
      assertConsoleSourceAccess(auth, source);
    }
    const rawLimit = c.req.query("limit");
    const rawOffset = c.req.query("offset");
    const limit = rawLimit === undefined ? 50 : parseNonNegativeInt(rawLimit);
    const offset = rawOffset === undefined ? 0 : parseNonNegativeInt(rawOffset);
    if (limit === null || limit < 1 || limit > MAX_PAGE) {
      fail(400, "invalid_request", `limit must be an integer between 1 and ${MAX_PAGE}.`);
    }
    if (offset === null) fail(400, "invalid_request", "offset must be a non-negative integer.");
    const stored = c.req.query("stored");
    if (stored !== undefined && (stored !== "1" || !sourceId)) {
      fail(400, "invalid_request", "Stored sessions require stored=1 and source_id.");
    }
    const live = sourceId && !stored ? repo.getSource(sourceId) : null;
    if (!deps.project && live && await supportsPreview(deps.adapterClient, live)) {
      return c.json(await listLiveSessions(deps.adapterClient, live, limit, offset));
    }
    const page = repo.listSessions({
      projectId: auth.projectId,
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(auth.agentId !== null ? { agentId: auth.agentId } : {}),
      limit,
      offset,
    });
    const sessions = page.items.map(sessionView);
    if (stored) {
      // The picker only needs display metadata and a stable snapshot reference.
      return c.json({ total: page.total, limit, offset, sessions: sessions.map(({
        source_id, session_id, stored_revision, content_sha256, metadata_sha256,
        title, started_at, updated_at, workspace_name, status,
      }) => ({
        source_id, session_id, stored_revision, content_sha256, metadata_sha256,
        title, started_at, updated_at, workspace_name, status,
      })) });
    }
    return c.json({ sessions, total: page.total, limit, offset });
  });

  app.post(
    "/sessions/import",
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    bodyLimit({
      maxSize: 16 * 1024 * 1024,
      onError: () => {
        throw new ConsoleError(
          413,
          "payload_too_large",
          "The request body must not exceed 16 MiB.",
        );
      },
    }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const body = await readJsonObject(c, fail);
      const sourceId = sourceIdValue(requireString(body, "source_id", fail, 128), fail);
      const source = repo.getSource(sourceId);
      assertConsoleSourceAccess(auth, source);
      let pushPayload: unknown = body;
      const shorthandRecords: AmspRecord[] | null = Array.isArray(body.records)
        ? (body.records as AmspRecord[])
        : Array.isArray(body.messages)
          ? ((body.messages as Array<Record<string, unknown>>)
              .filter((m) => m && typeof m === "object")
              .map((m, idx) => ({
                id: typeof m.id === "string" && m.id ? m.id : `msg_${idx + 1}`,
                seq: idx + 1,
                ts: typeof m.ts === "string" && m.ts ? m.ts : deps.now().toISOString(),
                type: "model_msg",
                payload: {
                  role: m.role === "assistant" ? "assistant" : "user",
                  type: "text",
                  text:
                    typeof m.text === "string"
                      ? m.text
                      : typeof m.content === "string"
                        ? m.content
                        : "",
                },
              })) as unknown as AmspRecord[])
          : null;
      if (body.mode === undefined && shorthandRecords !== null) {
        const sessionId =
          typeof body.session_id === "string" && body.session_id.trim() !== ""
            ? requireString(body, "session_id", fail, 256)
            : `ses_${randomBytes(8).toString("hex")}`;
        const records = shorthandRecords;
        const nowIso = deps.now().toISOString();
        const existing = repo.getSession(source.sourceId, sessionId);
        const revision =
          typeof body.revision === "number" && Number.isInteger(body.revision) && body.revision >= 1
            ? body.revision
            : (existing?.storedRevision ?? 0) + 1;
        const startedAt =
          typeof body.started_at === "string" && body.started_at !== "" ? body.started_at : nowIso;
        const updatedAt =
          typeof body.updated_at === "string" && body.updated_at !== "" ? body.updated_at : nowIso;
        const status =
          typeof body.status === "string" && body.status !== "" ? body.status : "completed";
        const baseHeader = {
          session_id: sessionId,
          source_id: source.sourceId,
          harness_type: source.harnessType,
          normalization: "normalized" as const,
          started_at: startedAt,
          started_at_source: "inferred" as const,
          updated_at: updatedAt,
          status: status as SnapshotHeader["status"],
          revision,
          visibility: source.defaultVisibility,
          ...(typeof body.title === "string" && body.title.trim() !== ""
            ? { title: body.title.trim().slice(0, 512) }
            : {}),
          ...(typeof body.workspace === "string" ? { workspace: body.workspace } : {}),
          ...(typeof body.summary === "object" && body.summary !== null ? { summary: body.summary as SnapshotHeader["summary"] } : {}),
          ...(Array.isArray(body.active_skills) ? { active_skills: body.active_skills as string[] } : {}),
        };
        const contentSha256 = computeSessionContentSha256(records);
        const metadataSha256 = computeSessionMetadataSha256({
          ...baseHeader,
          content_sha256: contentSha256,
          metadata_sha256: "0".repeat(64),
        });
        pushPayload = {
          protocol_version: "v1",
          mode: "snapshot",
          source_id: source.sourceId,
          snapshot: {
            ...baseHeader,
            content_sha256: contentSha256,
            metadata_sha256: metadataSha256,
            records,
          },
        };
      }
      const ack = await deps.ingest.ingestPush(source, pushPayload);
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "session.import",
        proofSha256: null,
        backupId: null,
        result: ack.accepted,
        details: { session_id: ack.session_id, stored_revision: ack.stored_revision },
      });
      return c.json(ack, 201);
    },
  );

  app.post(
    "/sessions/materialize",
    limitJsonBody,
    requireConsoleAuth(gateDeps, {
      scope: "experiment:run",
      onDenied: ({ token }) => {
        recordAudit(repo, deps.now, {
          projectId: token.projectId,
          sourceId: null,
          actor: `token:${token.tokenId}`,
          tokenId: token.tokenId,
          action: "session.materialize",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "permission_denied", scope: "experiment:run" },
        });
      },
    }),
    async (_c, next) => (deps.project ? deps.project.use(next) : next()),
    async (c) => {
      const auth = c.get("consoleAuth");
      let source: RsiSourceRow;
      let sessionIds: string[];
      try {
        const body = await readJsonObject(c, fail);
        const sourceId = sourceIdValue(requireString(body, "source_id", fail, 128), fail);
        const candidate = repo.getSource(sourceId);
        assertConsoleSourceAccess(auth, candidate);
        source = candidate;
        if (!Array.isArray(body.session_ids) || body.session_ids.length < 1 || body.session_ids.length > 32) {
          fail(400, "invalid_request", "session_ids must be an array of 1 to 32 session IDs.");
        }
        const seen = new Set<string>();
        const parsedIds: string[] = [];
        for (const rawId of body.session_ids) {
          if (typeof rawId !== "string") {
            fail(400, "invalid_request", "Each session_id must be a non-empty string.");
          }
          const trimmed = rawId.trim();
          if (
            trimmed === "" ||
            trimmed.length > 256 ||
            trimmed === "." ||
            trimmed === ".." ||
            /[\0\r\n]/.test(trimmed)
          ) {
            fail(400, "invalid_request", "Each session_id must be a valid non-empty string of at most 256 characters.");
          }
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            parsedIds.push(trimmed);
          }
        }
        sessionIds = parsedIds;
      } catch (err) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: null,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "session.materialize",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: errorCodeOf(err) },
        });
        throw err;
      }

      const live = await supportsPreview(deps.adapterClient, source);
      const sessions: Array<ReturnType<typeof sessionView>> = [];
      const failed: Array<{ source_id: string; session_id: string; code: string; message: string; status: number }> = [];

      for (const sessionId of sessionIds) {
        try {
          if (live) {
            const snapshot = await pullValidatedPreview(deps.adapterClient, source, sessionId);
            const nextTitle = normalizeTitle(snapshot.title) ?? null;
            const nextActiveSkills = snapshot.active_skills ?? null;
            const nextSkillEvidence = snapshot.skill_evidence ?? null;
            const existing = repo.getSession(source.sourceId, sessionId);
            if (
              existing !== null &&
              existing.contentSha256 === snapshot.content_sha256 &&
              existing.metadataSha256 === snapshot.metadata_sha256
            ) {
              const displayChanged =
                (existing.title ?? null) !== nextTitle ||
                JSON.stringify(existing.activeSkills) !== JSON.stringify(nextActiveSkills) ||
                JSON.stringify(existing.skillEvidence) !== JSON.stringify(nextSkillEvidence);
              const refreshed = displayChanged
                ? repo.refreshSessionDisplayMetadata({
                    sourceId: source.sourceId,
                    sessionId,
                    title: nextTitle,
                    activeSkills: nextActiveSkills,
                    skillEvidence: nextSkillEvidence,
                    updatedAt: snapshot.updated_at,
                  })
                : existing;
              sessions.push(sessionView(refreshed ?? existing));
            } else {
              const revision = (existing?.storedRevision ?? 0) + 1;
              const snapshotPayload: Record<string, unknown> = {
                ...snapshot,
                revision,
              };
              if (nextTitle !== null) snapshotPayload.title = nextTitle;
              else delete snapshotPayload.title;
              await deps.ingest.ingestPush(source, {
                protocol_version: "v1",
                mode: "snapshot",
                source_id: source.sourceId,
                snapshot: snapshotPayload,
              });
              const stored = repo.getSession(source.sourceId, sessionId);
              if (stored === null) {
                throw new ConsoleError(500, "internal", "Materialized session could not be loaded.");
              }
              sessions.push(sessionView(stored));
            }
          } else {
            const stored = repo.getSession(source.sourceId, sessionId);
            if (stored === null) {
              throw new ConsoleError(404, "session_not_found", "No such Session stored.");
            }
            sessions.push(sessionView(stored));
          }
        } catch (err) {
          if (err instanceof ConsoleError) {
            failed.push({
              source_id: source.sourceId,
              session_id: sessionId,
              code: err.code,
              message: err.message,
              status: err.status,
            });
          } else if (err instanceof RsiError) {
            failed.push({
              source_id: source.sourceId,
              session_id: sessionId,
              code: err.code,
              message: err.message,
              status: err.status,
            });
          } else {
            failed.push({
              source_id: source.sourceId,
              session_id: sessionId,
              code: "source_unavailable",
              message: err instanceof Error ? err.message : "Failed to materialize session.",
              status: 502,
            });
          }
        }
      }

      const publicFailed = failed.map(({ status: _status, ...entry }) => entry);
      const result =
        sessions.length === 0 ? "failed" : publicFailed.length > 0 ? "partial" : "materialized";
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: source.sourceId,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "session.materialize",
        proofSha256: null,
        backupId: null,
        result,
        details: {
          count: sessions.length,
          failed_count: publicFailed.length,
          session_ids: sessionIds,
          ...(publicFailed.length > 0 ? { failed_ids: publicFailed.map((f) => f.session_id) } : {}),
        },
      });

      if (sessions.length === 0) {
        const first = failed[0]!;
        return c.json(
          {
            error: {
              code: first.code,
              message: first.message,
              details: { failed: publicFailed },
            },
            sessions: [],
            failed: publicFailed,
          },
          first.status as ContentfulStatusCode,
        );
      }

      return c.json({
        sessions,
        ...(publicFailed.length > 0 ? { failed: publicFailed } : {}),
      });
    },
  );

  app.get(
    "/sessions/:sourceId/:sessionId",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      const requested = c.req.query("revision");
      if (requested !== undefined) {
        // Never substitute a live preview (or the latest revision) for a saved selection.
        if (!auth.scopes.includes("experiment:run")) {
          fail(403, "permission_denied", "Missing preview permission.");
        }
        const revision = parseNonNegativeInt(requested);
        if (!revision) fail(400, "invalid_request", "revision must be a positive integer.");
        const saved = repo.getRevision(source.sourceId, c.req.param("sessionId") ?? "", revision);
        if (!saved) fail(404, "revision_not_found", "The selected session revision is no longer available.");
        return c.json({
          session: {
            source_id: saved.sourceId, session_id: saved.sessionId, stored_revision: saved.revision,
            content_sha256: saved.contentSha256, metadata_sha256: saved.metadataSha256,
            title: saved.header.title, status: saved.header.status,
            started_at: saved.header.started_at, updated_at: saved.header.updated_at,
            active_skills: saved.header.active_skills, skill_evidence: saved.header.skill_evidence,
          },
          records: await recordsOf(saved),
        });
      }
      if (await supportsPreview(deps.adapterClient, source)) {
        if (!auth.scopes.includes("experiment:run")) {
          fail(403, "permission_denied", "Missing preview permission.");
        }
        const sessionId = c.req.param("sessionId") ?? "";
        const preview = await previewSession(deps.adapterClient, source, sessionId);
        const stored = repo.getSession(source.sourceId, sessionId);
        if (
          stored !== null &&
          preview.session.preview_digest === `${stored.contentSha256}:${stored.metadataSha256}`
        ) {
          return c.json({
            ...preview,
            session: { ...preview.session, stored_revision: stored.storedRevision },
          });
        }
        return c.json(preview);
      }
      const session = repo.getSession(source.sourceId, c.req.param("sessionId") ?? "");
      if (session === null) fail(404, "session_not_found", "No such Session stored.");
      const latest = repo.getRevision(session.sourceId, session.sessionId, session.storedRevision);
      if (latest === null)
        fail(500, "records_missing", "The stored revision of this Session is gone.");
      return c.json({
        session: sessionView(session),
        revision: revisionView(latest),
        records: await recordsOf(latest),
      });
    },
  );

  app.get(
    "/sessions/:sourceId/:sessionId/revisions",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => {
      const auth = c.get("consoleAuth");
      const source = repo.getSource(sourceIdValue(c.req.param("sourceId") ?? "", fail));
      assertConsoleSourceAccess(auth, source);
      const sessionId = c.req.param("sessionId") ?? "";
      if (repo.getSession(source.sourceId, sessionId) === null) {
        fail(404, "session_not_found", "No such Session stored.");
      }
      const revisions = repo.listRevisions(source.sourceId, sessionId).map((r) => ({
        ...revisionView(r),
        pins: repo.listPinsByRevision(source.sourceId, sessionId, r.revision).map(pinView),
      }));
      return c.json({ revisions });
    },
  );

  app.get("/benchmarks", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), async (c) => {
    const auth = c.get("consoleAuth");
    return c.json({ benchmarks: await deps.benchmarks.listBenchmarks(auth.projectId) });
  });

  app.post(
    "/benchmarks/import",
    requireConsoleAuth(gateDeps, { scope: deps.project ? "project:run" : "experiment:run" }),
    async (_c, next) => deps.project ? deps.project.use(next) : next(),
    bodyLimit({
      maxSize: 16 * 1024 * 1024,
      onError: () => {
        throw new ConsoleError(
          413,
          "payload_too_large",
          "The request body must not exceed 16 MiB.",
        );
      },
    }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const body = await readJsonObject(c, fail);
      if (body.format === undefined && !deps.project && ("diagnostic" in body || "holdout" in body)) {
        return c.json(await deps.benchmarks.importGroups(auth.projectId, body, deps.now().toISOString()));
      }
      const at = deps.now().toISOString();
      const source = body.format === "workbench_source" ? await deps.benchmarks.prepareWorkbenchSource(body,at) : undefined;
      if (source && body.preview === true) return c.json(source.preview);
      const summary = await deps.benchmarks.importBenchmark(
        auth.projectId,
        source?.payload ?? body,
        at,
        repo.hasExperimentsForBenchmark.bind(repo),
      );
      recordAudit(repo, deps.now, {
        projectId: auth.projectId,
        sourceId: null,
        actor: auth.actor,
        tokenId: auth.token.tokenId,
        action: "benchmark.import",
        proofSha256: null,
        backupId: null,
        result: "imported",
        details: { benchmark_id: summary.benchmark_id, content_sha256: summary.content_sha256 },
      });
      return c.json({ benchmark: summary }, 201);
    },
  );

  app.get(
    "/benchmarks/:benchmarkId",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const detail = await deps.benchmarks.getBenchmarkDetail(
        auth.projectId,
        c.req.param("benchmarkId") ?? "",
      );
      return c.json({ benchmark: detail });
    },
  );

  app.get(
    "/benchmarks/:benchmarkId/cases/:caseId",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const benchmarkId = c.req.param("benchmarkId") ?? "";
      const caseId = c.req.param("caseId") ?? "";
      const detail = await deps.benchmarks.getCaseDetail(auth.projectId, benchmarkId, caseId);
      const expId = c.req.query("exp_id");
      if (expId === undefined || expId === "") {
        return c.json(detail);
      }
      const roundRaw = c.req.query("round");
      let round: number | undefined;
      if (roundRaw !== undefined && roundRaw !== "") {
        if (!/^\d+$/.test(roundRaw)) {
          fail(400, "invalid_request", "round must be a positive integer.");
        }
        const n = Number(roundRaw);
        if (!Number.isSafeInteger(n) || n < 1) {
          fail(400, "invalid_request", "round must be a positive integer.");
        }
        round = n;
      }
      const splitRaw = c.req.query("split");
      let split: "diagnostic" | "holdout" | undefined;
      if (splitRaw !== undefined && splitRaw !== "") {
        if (splitRaw !== "diagnostic" && splitRaw !== "holdout") {
          fail(400, "invalid_request", 'split must be "diagnostic" or "holdout".');
        }
        split = splitRaw;
      }
      const sideRaw = c.req.query("side");
      let side: "baseline" | "candidate" | undefined;
      if (sideRaw !== undefined && sideRaw !== "") {
        if (sideRaw !== "baseline" && sideRaw !== "candidate") {
          fail(400, "invalid_request", 'side must be "baseline" or "candidate".');
        }
        side = sideRaw;
      }
      const runIndexRaw = c.req.query("run_index");
      let runIndex: number | undefined;
      if (runIndexRaw !== undefined && runIndexRaw !== "") {
        const parsed = parseNonNegativeInt(runIndexRaw);
        if (parsed === null) {
          fail(400, "invalid_request", "run_index must be a non-negative integer.");
        }
        runIndex = parsed;
      }
      const workspace_diff = deps.experiments.getCaseRunDiff(auth, expId, benchmarkId, caseId, {
        ...(round !== undefined ? { round } : {}),
        ...(split !== undefined ? { split } : {}),
        ...(side !== undefined ? { side } : {}),
        ...(runIndex !== undefined ? { runIndex } : {}),
      });
      const diagnostic_eval =
        split !== "holdout"
          ? deps.experiments.getDiagnosticCaseEval(auth, expId, benchmarkId, caseId, round)
          : null;
      const holdout_eval =
        split !== "diagnostic"
          ? deps.experiments.getHoldoutCaseEval(auth, expId, benchmarkId, caseId, round)
          : null;
      return c.json({
        ...detail,
        workspace_diff,
        ...(diagnostic_eval !== null ? { diagnostic_eval } : {}),
        ...(holdout_eval !== null ? { holdout_eval } : {}),
      });
    },
  );

  app.get("/experiments", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), (c) => {
    const auth = c.get("consoleAuth");
    return c.json({ experiments: deps.experiments.listExperiments(auth) });
  });

  // Old servers must not silently drop verification settings from a create request.
  app.on(
    "POST",
    ["/experiments", "/verifications"],
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const body = await readJsonObject(c, fail);
      const sourceId = sourceIdValue(requireString(body, "source_id", fail, 128), fail);
      const benchmarkId = requireString(body, "benchmark_id", fail, 128);
      const skillName =
        body.skill_name === undefined
          ? undefined
          : nameId(requireString(body, "skill_name", fail, 128), "skill_name", fail);
      const targetId =
        body.target_id === undefined ? undefined : requireString(body, "target_id", fail, 192);
      if (targetId !== undefined && !TARGET_ID_PATTERN.test(targetId)) {
        fail(400, "invalid_request", "target_id has an invalid format.");
      }
      if (skillName === undefined && targetId === undefined) {
        fail(400, "invalid_request", "Either skill_name or target_id must be provided.");
      }
      const targetKind: TargetKind | undefined =
        body.target_kind === undefined
          ? undefined
          : requireEnum(body, "target_kind", TARGET_KINDS, fail);
      const bindingId =
        body.binding_id === undefined ? undefined : requireString(body, "binding_id", fail, 128);
      const scope =
        body.scope === undefined ? undefined : requireString(body, "scope", fail, 128);
      const operation: TargetOperationType | undefined =
        body.operation === undefined
          ? undefined
          : requireEnum(body, "operation", TARGET_OPERATION_TYPES, fail);
      const evalEnv =
        body.eval_environment === undefined
          ? undefined
          : requireEnum(body, "eval_environment", EVAL_ENVIRONMENTS, fail);
      const gatePolicy =
        body.gate_policy === undefined
          ? undefined
          : requireEnum(body, "gate_policy", GATE_POLICIES, fail);
      const concurrency = parseEvalConcurrency(body.concurrency === undefined ? body.eval_concurrency : body.concurrency);
      const runsPerCase =
        body.runs_per_case === undefined
          ? undefined
          : typeof body.runs_per_case === "number"
            ? body.runs_per_case
            : fail(400, "invalid_request", "runs_per_case must be an integer.");
      const runtime = parseRuntime(body.runtime);
      const algorithm =
        body.algorithm === undefined ? undefined : requireString(body, "algorithm", fail, 64);
      if (algorithm !== undefined && !isAlgorithmName(algorithm)) {
        fail(400, "invalid_request", "algorithm must be a name of at most 64 characters.");
      }
      let skillBundle: SkillBundle | undefined;
      if (body.skill_bundle !== undefined) {
        const checked = validateAndDecodeSkillBundle(body.skill_bundle);
        if (!checked.ok) {
          fail(
            checked.kind === "skill_too_large" ? 413 : 422,
            checked.kind,
            `Invalid skill_bundle (${checked.reason}${checked.rel_path ? `: ${checked.rel_path}` : ""}).`,
          );
        }
        if (skillName !== undefined && checked.name !== skillName) {
          fail(400, "invalid_request", "skill_bundle.name must match skill_name.");
        }
        skillBundle = body.skill_bundle as SkillBundle;
      }
      const seedSessionIds =
        body.seed_session_ids === undefined
          ? undefined
          : parseShortStrings(
              body.seed_session_ids,
              "seed_session_ids",
              (message) => new ConsoleError(400, "invalid_request", message),
            );
      let seedPreviews: PreviewRef[] | undefined;
      if (body.seed_previews !== undefined) {
        if (!Array.isArray(body.seed_previews) || body.seed_previews.length !== seedSessionIds?.length || body.seed_previews.length > 32) {
          fail(400, "invalid_request", "Provide one reviewed preview per session.");
        }
        seedPreviews = body.seed_previews.map((ref, i) => {
          if (!ref || ref.session_id !== seedSessionIds?.[i] || typeof ref.digest !== "string" || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(ref.digest)) {
            fail(400, "invalid_request", "Invalid session reference.");
          }
          const revision = ref.stored_revision;
          if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
            fail(400, "invalid_request", "Invalid stored evidence revision.");
          }
          return { session_id: ref.session_id as string, digest: ref.digest as string,
            ...(revision !== undefined ? { stored_revision: revision as number } : {}) };
        });
      }
      const managed = c.req.path.endsWith("/verifications");
      if (!managed && body.verification_mode !== undefined) fail(400, "invalid_request", "Use /verifications.");
      const verification_mode = managed
        ? requireEnum(body, "verification_mode", ["evolve", "observe", "comparison"] as const, fail) : undefined;
      const canvas = body.canvas_id === undefined ? undefined : requireString(body, "canvas_id", fail, 160);
      if (canvas && (verification_mode !== "evolve" || !/^[\w.:-]+$/.test(canvas))) {
        fail(400, "invalid_request", "A canvas binding requires an evolution plan.");
      }
      const external = body.execution === "external";
      if (external ? (!canvas || verification_mode !== "evolve" || body.teacher_model !== undefined ||
          typeof body.train_runs_per_case !== "number" || !Number.isInteger(body.train_runs_per_case) ||
          body.train_runs_per_case < 1 || body.train_runs_per_case > 50) :
          (body.execution !== undefined || body.train_runs_per_case !== undefined)) {
        fail(400, "invalid_request", "External RSI requires a canvas and 1–50 repetitions per training case.");
      }
      if (body.student_model !== undefined || body.teacher_model !== undefined) {
        const runtime = deps.experiments.runtimeProfile();
        if (!runtime || body.student_model !== runtime.model_id ||
            (!external && body.teacher_model !== ("optimizer_model_id" in runtime ? runtime.optimizer_model_id : runtime.model_id))) {
          fail(409, "runtime_mismatch", "教师或学生模型与当前运行配置不一致，请重新核对。");
        }
      }
      const created = await deps.experiments.createExperiment(auth, {
        ...(external ? {execution: "external", train_runs_per_case: Number(body.train_runs_per_case)} : {}),
        ...(canvas ? { canvas_id: canvas } : {}),
        ...(canvas && body.target_version !== undefined ? { target_version: requireString(body, "target_version", fail, 192) } : {}),
        ...(canvas && body.benchmark_digest !== undefined ? { benchmark_digest: requireString(body, "benchmark_digest", fail, 64) } : {}),
        ...(verification_mode ? { verification_mode } : {}),
        source_id: sourceId,
        benchmark_id: benchmarkId,
        ...(skillName !== undefined ? { skill_name: skillName } : {}),
        ...(targetId !== undefined ? { target_id: targetId } : {}),
        ...(targetKind !== undefined ? { target_kind: targetKind } : {}),
        ...(bindingId !== undefined ? { binding_id: bindingId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(operation !== undefined ? { operation } : {}),
        ...(evalEnv !== undefined ? { eval_environment: evalEnv } : {}),
        ...(gatePolicy !== undefined ? { gate_policy: gatePolicy } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(runsPerCase !== undefined ? { runs_per_case: runsPerCase } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(algorithm !== undefined ? { algorithm } : {}),
        ...(skillBundle !== undefined ? { skill_bundle: skillBundle } : {}),
        ...(seedPreviews ? { seed_previews: seedPreviews } : {}),
        ...(seedSessionIds !== undefined ? { seed_session_ids: seedSessionIds } : {}),
      });
      return c.json({ experiment: created }, 201);
    },
  );

  app.get(
    "/experiments/:expId",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const { etag, overview } = await deps.experiments.getExperimentOverview(
        auth,
        c.req.param("expId") ?? "",
      );
      const ifNoneMatch = c.req.header("if-none-match");
      if (ifNoneMatch !== undefined && ifNoneMatch.trim() === etag) {
        return c.body(null, 304, { etag });
      }
      return c.json({ experiment: { ...overview, etag } }, 200, { etag });
    },
  );

  app.patch(
    "/experiments/:expId/split",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const body = await readJsonObject(c, fail);
      const split = await deps.experiments.updateSplit(auth, c.req.param("expId") ?? "", {
        diagnostic: body.diagnostic,
        holdout: body.holdout,
      });
      return c.json({ split });
    },
  );

  app.post(
    "/experiments/:expId/rounds/next",
    limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      // Older clients send an empty POST or {}.
      const body = (await c.req.text()) ? await readJsonObject(c, fail) : {};
      const round = body.expected_current_round;
      if (round !== undefined && (typeof round !== "number" || !Number.isSafeInteger(round) || round < 1)) {
        fail(400, "invalid_request", "expected_current_round must be a positive integer.");
      }
      const source = body.expected_source_id === undefined ? undefined :
        sourceIdValue(requireString(body, "expected_source_id", fail), fail);
      const experiment = await deps.experiments.startNextRound(auth, c.req.param("expId") ?? "", round, source);
      return c.json({ experiment });
    },
  );

  app.get(
    "/experiments/:expId/rounds/:round/timeline",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      return c.json(deps.experiments.getRoundTimeline(auth, c.req.param("expId"), round));
    },
  );

  app.get(
    "/experiments/:expId/rounds/:round/attempts",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      return c.json(deps.experiments.getSupersededAttempts(auth, c.req.param("expId"), round));
    },
  );

  app.get("/experiments/:expId/rounds/:round/report", requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async c => {
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (!round) fail(400, "invalid_request", "Expected a positive round.");
      return c.json(await deps.experiments.roundReport(c.get("consoleAuth"), c.req.param("expId"), round));
    });

  // 独立的所有者操作，不转发给浏览器插件或交接 capability。
  if (!deps.project) app.post("/experiments/:expId/rounds/:round/repair", limitJsonBody,
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }), async c => {
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (!round) fail(400, "invalid_request", "Expected a positive round.");
      return c.json(await deps.experiments.controlProject(c.get("consoleAuth"), c.req.param("expId"), "repair",
        round, await readJsonObject(c, fail)), 202);
    });

  for (const action of ["plan", "verify", "resume", "cancel"] as const) {
    app.post("/experiments/:expId/rounds/:round/" + action, limitJsonBody,
      requireConsoleAuth(gateDeps, { scope: "experiment:run" }), async c => {
        const auth = c.get("consoleAuth");
        const id = c.req.param("expId") ?? "";
        const round = parseNonNegativeInt(c.req.param("round") ?? "");
        if (!round) fail(400, "invalid_request", "Expected a positive round.");
        if (repo.getExperiment(id)?.state.project) {
          const input = action === "plan" || action === "verify" ? await readJsonObject(c, fail) : {};
          return c.json(await projectRound(deps, auth, id, round, action, input), action === "verify" ? 202 : 200);
        }
        if (action === "resume" || action === "cancel") {
          return c.json(await deps.experiments.controlProject(auth, id, action, round));
        }
        const input = await readJsonObject(c, fail);
        if (action === "plan") return c.json(await deps.experiments.previewVerification(auth, id, round, input));
        return c.json(await deps.experiments.startStageRun(auth, id, round, "auto", "first_start", input), 202);
      });
  }

  // A distinct path fails closed on older servers that would ignore a new flag.
  app.on(
    "POST",
    ["/experiments/:expId/rounds/:round/start", "/experiments/:expId/rounds/:round/stages/:stage/run"],
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      const stage = c.req.param("stage");
      if (repo.getExperiment(c.req.param("expId") ?? "")?.state.project) {
        fail(409, "plan_required", "Confirm the saved project plan before starting.");
      }
      const queued = await deps.experiments.startStageRun(
        auth,
        c.req.param("expId") ?? "",
        round,
        stage ?? "auto",
        stage === undefined ? "first_start" : "allow_rerun",
      );
      return c.json(queued, 202);
    },
  );

  app.post(
    "/experiments/:expId/rounds/:round/pause",
    requireConsoleAuth(gateDeps, { scope: "experiment:run" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      const id = c.req.param("expId") ?? "";
      if (repo.getExperiment(id)?.state.project) return c.json(await projectRound(deps, auth, id, round, "pause"));
      if (repo.getExperiment(id)?.state.verification_mode) {
        return c.json(await deps.experiments.controlProject(auth, id, "pause", round));
      }
      const res = deps.experiments.pauseStageRun(
        auth,
        c.req.param("expId") ?? "",
        round,
      );
      return c.json(res, 200);
    },
  );

  const subscribe = (format: (ev: RunEventRecord) => string) => (c: Context<ConsoleEnv>) => {
    const auth = c.get("consoleAuth");
    const runId = c.req.param("runId") ?? "";
    const { run, events } = deps.experiments.getRunForSubscriber(auth, runId);
    const last = c.req.header("last-event-id")?.trim() ?? "";
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    function dispose() {
      closed = true;
      clearInterval(timer);
      unsubscribe?.();
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const close = () => {
          if (closed) return;
          dispose();
          try { controller.close(); } catch { /* Client already disconnected. */ }
        };
        const send = (event?: RunEventRecord) => {
          if (closed) return;
          try {
            // Initial replay is synchronous with request authentication. Recheck live subscribers.
            if (unsubscribe) {
              const token = repo.getToken(auth.token.tokenId);
              if (!token || token.revokedAt || (token.expiresAt && Date.parse(token.expiresAt) <= deps.now().getTime())) {
                return close();
              }
            }
            if (!event && (controller.desiredSize ?? 0) <= 0) return;
            const frame = event ? format(event) : ": keepalive\n\n";
            if (frame) controller.enqueue(encoder.encode(frame));
          } catch {
            // Subscriber failures must never interrupt the experiment or other observers.
            close();
          }
        };
        unsubscribe = deps.eventBus.subscribe({
          runId,
          initialEvents: events,
          alreadyTerminal: run.status === "completed" || run.status === "failed",
          afterSeq: /^\d+$/.test(last) ? Number(last) : 0,
          onEvent: send,
          onClose: close,
        });
        // A terminal replay can close synchronously during subscribe.
        if (closed) return unsubscribe();
        timer = setInterval(send, 20_000);
        timer.unref();
      },
      cancel: dispose,
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  };

  app.get("/runs/:runId/events", requireConsoleAuth(gateDeps, { scope: "experiment:read" }), subscribe(formatSseEvent));
  app.get("/runs/:runId/progress", requireConsoleAuth(gateDeps, { scope: "experiment:observe" }), subscribe(formatProgressEvent));

  app.post(
    "/experiments/:expId/rounds/:round/deploy",
    limitJsonBody,
    requireConsoleAuth(gateDeps, {
      scope: "skills:deploy_approved",
      onDenied: ({ token }) => {
        recordAudit(repo, deps.now, {
          projectId: token.projectId,
          sourceId: null,
          actor: `token:${token.tokenId}`,
          tokenId: token.tokenId,
          action: "experiment.deploy",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { code: "permission_denied", scope: "skills:deploy_approved" },
        });
      },
    }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      const expId = c.req.param("expId") ?? "";
      let parsed: {
        candidateHash: string;
        rolloutStage?: "canary" | "full";
        requestId?: string;
        override?: ReturnType<typeof parseDeployOverride>;
      };
      try {
        const body = await readJsonObject(c, fail);
        parsed = {
          candidateHash: requireString(body, "candidate_hash", fail, 128),
          ...(body.rollout_stage === undefined
            ? {}
            : { rolloutStage: requireEnum(body, "rollout_stage", ROLLOUT_STAGES, fail) }),
          ...(body.request_id === undefined
            ? {}
            : { requestId: requireString(body, "request_id", fail, 256) }),
          ...(body.override === undefined ? {} : { override: parseDeployOverride(body.override) }),
        };
      } catch (err) {
        recordAudit(repo, deps.now, {
          projectId: auth.projectId,
          sourceId: null,
          actor: auth.actor,
          tokenId: auth.token.tokenId,
          action: "experiment.deploy",
          proofSha256: null,
          backupId: null,
          result: "denied",
          details: { exp_id: expId, round, code: errorCodeOf(err) },
        });
        throw err;
      }

      const res = await deps.experiments.deployRound(auth, expId, round, {
        candidate_hash: parsed.candidateHash,
        ...(parsed.rolloutStage !== undefined ? { rollout_stage: parsed.rolloutStage } : {}),
        ...(parsed.requestId !== undefined ? { request_id: parsed.requestId } : {}),
        ...(parsed.override !== undefined ? { override: parsed.override } : {}),
      });
      return c.json(res);
    },
  );

  app.post(
    "/experiments/:expId/rounds/:round/proof-bundle",
    requireConsoleAuth(gateDeps, { scope: "experiment:read" }),
    async (c) => {
      const auth = c.get("consoleAuth");
      const round = parseNonNegativeInt(c.req.param("round") ?? "");
      if (round === null || round < 1) {
        fail(400, "invalid_request", "round must be a positive integer.");
      }
      const bundle = await deps.experiments.exportProofBundle(
        auth,
        c.req.param("expId") ?? "",
        round,
      );
      return c.json(bundle);
    },
  );

  app.all("*", (c) => {
    const queryProject = c.req.query("project_id");
    if (queryProject !== undefined && !NAME_ID_PATTERN.test(queryProject)) {
      fail(400, "invalid_request", "project_id is invalid.");
    }
    fail(404, "not_found", "No such console endpoint.");
  });

  return app;
}

function requireStringMap(body: Record<string, unknown>, key: string): Record<string, string> {
  const val = body[key];
  if (
    typeof val !== "object" ||
    val === null ||
    Array.isArray(val) ||
    !Object.values(val).every((item) => typeof item === "string")
  ) {
    fail(400, "invalid_request", `${key} must be an object of strings.`);
  }
  return val as Record<string, string>;
}

function parseRuntime(raw: unknown): Partial<ProofRuntime> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail(400, "invalid_request", "runtime must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<ProofRuntime> = {};
  if (obj.provider !== undefined) out.provider = requireString(obj, "provider", fail, 128);
  if (obj.model_id !== undefined) out.model_id = requireString(obj, "model_id", fail, 128);
  if (obj.thinking !== undefined) out.thinking = requireString(obj, "thinking", fail, 64);
  return out;
}

function parseDeployOverride(
  raw: unknown,
): { reason: string; acknowledged_regressions?: string[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    fail(400, "invalid_request", "override must be an object with a non-empty reason.");
  }
  const obj = raw as Record<string, unknown>;
  const reason = requireString(obj, "reason", fail, 1000).trim();
  if (reason === "") fail(400, "invalid_request", "override.reason cannot be blank.");
  const acknowledged =
    obj.acknowledged_regressions === undefined
      ? undefined
      : parseShortStrings(
          obj.acknowledged_regressions,
          "override.acknowledged_regressions",
          (message) => new ConsoleError(400, "invalid_request", message),
        );
  return {
    reason,
    ...(acknowledged !== undefined ? { acknowledged_regressions: acknowledged } : {}),
  };
}

async function checkSourceHealth(
  source: RsiSourceRow,
  adapterClient: AdapterClient,
  repo: RsiRepo,
) {
  if (!source.connectionModes.includes("pull")) {
    const latest = repo.listSessions({ sourceId: source.sourceId, limit: 1, offset: 0 }).items[0];
    return {
      ok: true,
      mode: "push" as const,
      last_synced_at: latest?.updatedAt ?? null,
      sync_state: latest?.syncState ?? null,
    };
  }
  if (source.endpointUrl === null) {
    return {
      ok: false,
      mode: "pull" as const,
      error: {
        code: "source_unavailable",
        message: "Source is configured for pull but has no endpoint_url.",
      },
    };
  }
  let info;
  try {
    info = await getBoundAdapterInfo(adapterClient, source);
  } catch (err) {
    return healthError("pull", err);
  }
  return { ok: true, mode: "pull" as const, info };
}

function healthError(mode: "pull", err: unknown) {
  const code =
    err instanceof RsiError || err instanceof SsrfError ? err.code : "source_unavailable";
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, mode, error: { code, message } };
}
