import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { projectServiceProof } from "@prismshadow/rsi-protocol";
import { BenchmarkStore } from "../benchmarks/store.js";
import { AdapterClient } from "../client/adapter-client.js";
import type { SsrfPolicy } from "../client/ssrf.js";
import { ExperimentEngine, type ExperimentDrivers } from "../experiments/engine.js";
import { RunEventBus } from "../experiments/events.js";
import { ProofKeyStore } from "../proof/key-store.js";
import type { RsiIngestService } from "../service/ingest.js";
import type { RsiRepo } from "../store/repo.js";
import type { ProjectLifetime } from "../project/lifecycle.js";
import { projectAssets } from "../project/assets.js";
import { adminRoutes } from "./admin-routes.js";
import { consoleRoutes } from "./console-routes.js";
import { EdgeRefusal, inferPhase, v1ErrorResponse } from "./edge.js";
import { receiverRoutes } from "./receiver-routes.js";

export interface RsiAppDeps {
  project?: ProjectLifetime;
  repo: RsiRepo;
  ingest: RsiIngestService;
  adminToken: string;
  dataDir?: string;
  masterKey?: Buffer;
  ssrfPolicy?: SsrfPolicy;
  adapterClient?: AdapterClient;
  proofKeys?: ProofKeyStore;
  benchmarks?: BenchmarkStore;
  eventBus?: RunEventBus;
  experiments?: ExperimentEngine;
  experimentDrivers?: Partial<ExperimentDrivers>;
  experimentAlgorithms?: Readonly<Record<string, Partial<ExperimentDrivers>>>;
  codexModel?: string;
  harborProfileRevision?: string;
  now?: () => Date;
}

export function createRsiApp(deps: RsiAppDeps): Hono {
  const now = deps.now ?? (() => new Date());
  const masterKey = deps.masterKey ?? randomBytes(32);
  const ssrfPolicy: SsrfPolicy = deps.ssrfPolicy ?? {};
  const adapterClient = deps.adapterClient ?? new AdapterClient({ masterKey, ssrfPolicy });
  const proofKeys = deps.proofKeys ?? ProofKeyStore.createEphemeral(now);
  const benchmarks =
    deps.benchmarks ??
    new BenchmarkStore(deps.dataDir ?? path.join(os.tmpdir(), "rsi-server-ephemeral"));
  const eventBus = deps.eventBus ?? new RunEventBus();
  const experiments =
    deps.experiments ??
    new ExperimentEngine({
      repo: deps.repo,
      ingest: deps.ingest,
      benchmarks,
      proofKeys,
      adapterClient,
      eventBus,
      now,
      drivers: deps.experimentDrivers,
      algorithms: deps.experimentAlgorithms,
    });

  const app = new Hono();
  app.onError((err, c) => {
    if (c.req.path === "/v1" || c.req.path.startsWith("/v1/")) return v1ErrorResponse(err, c);
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[rsi-server] Unhandled exception: ${text}`);
    return c.json({ error: { code: "internal", message: "Internal error." } }, 500);
  });
  if (deps.project) projectAssets(app);
  app.get("/healthz", (c) => c.json({
    project_instance: deps.project && projectServiceProof(deps.project.binding.instance, "rsi-server", c.req.header("x-uep-nonce")),
    ok: true, service: "rsi-server", protocol_version: "v1", codex_model: deps.codexModel,
    harbor_profile_revision: deps.harborProfileRevision,
    diagnostic_policy: experiments.diagnosticPolicy() === "auto" ? undefined : experiments.diagnosticPolicy(),
  }));
  app.route("/v1", receiverRoutes({ repo: deps.repo, ingest: deps.ingest, now }));
  app.route(
    "/admin/v1",
    adminRoutes({
      repo: deps.repo,
      ingest: deps.ingest,
      adminToken: deps.adminToken,
      masterKey,
      ssrfPolicy,
      proofKeys,
      now,
    }),
  );
  app.route(
    "/console/v1",
    consoleRoutes({
      project: deps.project,
      repo: deps.repo,
      ingest: deps.ingest,
      adapterClient,
      benchmarks,
      experiments,
      proofKeys,
      eventBus,
      masterKey,
      ssrfPolicy,
      now,
    }),
  );
  app.notFound((c) => {
    if (c.req.path === "/v1" || c.req.path.startsWith("/v1/")) {
      return v1ErrorResponse(
        new EdgeRefusal(
          404,
          "invalid_request",
          `No RSI endpoint ${c.req.method} ${c.req.path}.`,
          inferPhase(c.req.path),
        ),
        c,
      );
    }
    return c.json({ error: { code: "not_found", message: "Not found." } }, 404);
  });
  return app;
}
