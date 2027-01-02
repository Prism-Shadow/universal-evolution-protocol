import { createHash } from "node:crypto";
import type { WorkbenchResponse } from "@prismshadow/penguin-server/plugin";

export interface OverviewSource {
  source_id: string;
  name: string;
  driver: string;
  global_skills?: boolean;
}

export interface OverviewTarget {
  source_id: string;
  target_id: string;
  scope: string;
  binding_id?: string;
  version?: string;
}

export interface OverviewBenchmark {
  draft_only?: true;
  content_sha256?: string;
  split_digest?: string;
  benchmark_id: string;
  name: string;
  diagnostic?: number;
  holdout?: number;
}

export interface OverviewExperiment {
  exp_id: string;
  canvas_id?: string;
  source_id: string;
  target_id?: string;
  scope?: string;
  benchmark_id?: string;
  current_round: number;
  name: string;
  status: string;
  run_id?: string;
}

export interface Overview {
  namespace: string;
  sources: OverviewSource[];
  targets: OverviewTarget[];
  benchmarks: OverviewBenchmark[];
  experiments: OverviewExperiment[];
  session: Record<string, unknown>;
}

export interface OverviewConnection {
  l3_url: string;
  console_token: string;
}

export interface OverviewResolvedConfig {
  config: OverviewConnection | null;
  source: "saved" | "env" | "local_handoff" | null;
  error: string | null;
  disconnected?: boolean;
  handoff_available?: boolean;
}

export type OverviewHostKind = "browser" | "penguin";

export type CallL3Read = (
  cfg: OverviewConnection,
  consolePath: string,
  timeoutMs?: number,
) => Promise<{ status: number; payload: unknown }>;

export interface OverviewDegradedResource {
  resource: "sources" | "targets" | "benchmarks" | "experiments";
  source_id?: string;
  status?: number;
  code: string;
  message: string;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_TARGET_CONCURRENCY = 4;
const SAFE_SOURCE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SENSITIVE_KEY = /(?:^|_)(?:token|secret|password|authorization|cookie)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function hashNamespace(parts: readonly (string | null)[]): string {
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex").slice(0, 24);
}

function sanitizeErrorText(raw: string): string {
  const scrubbed = raw
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\brsi_(?:con|ing|ctl)_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .trim();
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 297)}...` : scrubbed;
}

function sanitizeUrlForPublic(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function extractErrorDetail(
  payload: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string } {
  if (isPlainObject(payload) && isPlainObject(payload.error)) {
    const code = nonEmptyString(payload.error.code) ?? fallbackCode;
    const message = nonEmptyString(payload.error.message) ?? fallbackMessage;
    return { code, message: sanitizeErrorText(message) };
  }
  return { code: fallbackCode, message: sanitizeErrorText(fallbackMessage) };
}

function stripSensitiveKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeys(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(k)) continue;
    out[k] = stripSensitiveKeys(v);
  }
  return out;
}

function sanitizeFeatures(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const features: Record<string, unknown> = {};
  if (raw.execution === "external") features.execution = "external";
  if (isPlainObject(raw.experiment_stages)) {
    const stages: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(raw.experiment_stages)) {
      if (typeof v === "boolean") stages[k] = v;
    }
    features.experiment_stages = stages;
  }
  for (const key of ["experiment_algorithms", "external_algorithms"]) {
    const list = raw[key];
    if (Array.isArray(list)) features[key] = list.filter(isPlainObject).map(stripSensitiveKeys);
  }
  for (const key of ["experiment_runtime", "verification", "reproduction"]) {
    if (isPlainObject(raw[key])) features[key] = stripSensitiveKeys(raw[key]);
  }
  return features;
}

function permissionsForScopes(scopes: readonly string[]): Record<string, boolean> {
  const set = new Set(scopes);
  const has = (scope: string) => set.has(scope);
  return {
    experiment_read: has("experiment:read"),
    experiment_observe: has("experiment:observe") || has("experiment:read"),
    experiment_run: has("experiment:run"),
    skills_deploy_approved: has("skills:deploy_approved"),
    skills_override: has("skills:override"),
    skills_rollback: has("skills:rollback"),
    sources_manage: has("sources:manage"),
    project_preview: has("project:preview"),
    project_run: has("project:run"),
    project_publish: has("project:publish"),
    tokens_manage: has("tokens:manage"),
  };
}

type ReadOutcome =
  | { ok: true; status: number; payload: unknown }
  | { ok: false; message: string };

async function safeRead(
  callL3Read: CallL3Read,
  cfg: OverviewConnection,
  consolePath: string,
  timeoutMs: number,
): Promise<ReadOutcome> {
  try {
    const res = await callL3Read(cfg, consolePath, timeoutMs);
    return { ok: true, status: res.status, payload: res.payload };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: sanitizeErrorText(msg) };
  }
}

function recordDegraded(
  list: OverviewDegradedResource[],
  resource: OverviewDegradedResource["resource"],
  outcome: ReadOutcome,
  sourceId?: string,
): boolean {
  if (!outcome.ok) {
    list.push({
      resource,
      ...(sourceId !== undefined ? { source_id: sourceId } : {}),
      code: "l3_unreachable",
      message: outcome.message,
    });
    return false;
  }
  if (outcome.status < 200 || outcome.status >= 300) {
    const detail = extractErrorDetail(
      outcome.payload,
      outcome.status === 403
        ? "permission_denied"
        : outcome.status === 401
          ? "unauthorized"
          : "l3_error",
      `L3 returned HTTP ${outcome.status}.`,
    );
    list.push({
      resource,
      ...(sourceId !== undefined ? { source_id: sourceId } : {}),
      status: outcome.status,
      code: detail.code,
      message: detail.message,
    });
    return detail.message.includes("Use the project interface.");
  }
  return false;
}

function mapSources(
  payload: unknown,
  projectId: string | undefined,
  agentId: string | null,
  activeLocalSourceIds?: ReadonlySet<string> | null,
): OverviewSource[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.sources)) return [];
  const seen = new Set<string>();
  const out: OverviewSource[] = [];
  for (const item of payload.sources) {
    if (!isPlainObject(item)) continue;
    const sourceId = nonEmptyString(item.source_id);
    if (!sourceId || seen.has(sourceId)) continue;
    if (
      activeLocalSourceIds &&
      /^(?:codex|claude_code|penguin|opencode|pi|custom)-local$/.test(sourceId) &&
      !activeLocalSourceIds.has(sourceId)
    ) {
      continue;
    }
    const itemProjectId = nonEmptyString(item.project_id);
    if (projectId && itemProjectId && itemProjectId !== projectId) continue;
    const itemAgentId = nonEmptyString(item.agent_id);
    if (agentId !== null && itemAgentId && itemAgentId !== agentId) continue;
    seen.add(sourceId);
    // A managed project binding only grants access to the worktree. Keep
    // connection details in the bridge and expose just the local pull capability.
    const skills = isPlainObject(item.capabilities) ? item.capabilities.skills : undefined;
    const globalSkills = Array.isArray(item.connection_modes) && item.connection_modes.includes("pull") &&
      typeof item.endpoint_url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(item.endpoint_url) &&
      item.has_control_token === true && isPlainObject(skills) && skills.pull === true;
    out.push({
      source_id: sourceId,
      name: nonEmptyString(item.name) ?? sourceId,
      driver: nonEmptyString(item.driver) ?? nonEmptyString(item.harness_type) ?? "custom",
      ...(Array.isArray(item.connection_modes) ? { global_skills: globalSkills } : {}),
    });
  }
  return out;
}

function mapTargetsForSource(payload: unknown, sourceId: string): OverviewTarget[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.targets)) return [];
  const seen = new Set<string>();
  const out: OverviewTarget[] = [];
  for (const item of payload.targets) {
    if (!isPlainObject(item)) continue;
    const targetId = nonEmptyString(item.target_id);
    if (!targetId) continue;
    const itemSourceId = nonEmptyString(item.source_id);
    if (itemSourceId && itemSourceId !== sourceId) continue;
    if (Array.isArray(item.versions) && item.versions.length > 0) {
      const matchingVersions = item.versions.filter(
        (v) => isPlainObject(v) && (!nonEmptyString(v.source_id) || nonEmptyString(v.source_id) === sourceId),
      );
      if (matchingVersions.length === 0) continue;
    }
    const scope = nonEmptyString(item.scope) ?? "default";
    const key = `${sourceId}\0${scope}\0${targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const currentVersion = isPlainObject(item.current_version) ? item.current_version : null;
    const bindingId =
      nonEmptyString(item.binding_id) ?? nonEmptyString(currentVersion?.binding_id);
    const version =
      (targetId.startsWith("skill:") && currentVersion && nonEmptyString(currentVersion.digest) &&
        Number.isSafeInteger(currentVersion.generation) ? `${currentVersion.digest}:${currentVersion.generation}` : undefined) ??
      nonEmptyString(item.version) ??
      nonEmptyString(item.live_version) ??
      nonEmptyString(item.latest_rsi_version) ??
      nonEmptyString(item.baseline_version);

    out.push({
      source_id: sourceId,
      target_id: targetId,
      scope,
      ...(bindingId !== undefined ? { binding_id: bindingId } : {}),
      ...(version !== undefined ? { version } : {}),
    });
  }
  return out;
}

function mapBenchmarks(payload: unknown, projectId: string | undefined): OverviewBenchmark[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.benchmarks)) return [];
  const seen = new Set<string>();
  const out: OverviewBenchmark[] = [];
  for (const item of payload.benchmarks) {
    if (!isPlainObject(item)) continue;
    const benchmarkId = nonEmptyString(item.benchmark_id);
    if (!benchmarkId || seen.has(benchmarkId)) continue;
    const itemProjectId = nonEmptyString(item.project_id);
    if (projectId && itemProjectId && itemProjectId !== projectId) continue;
    seen.add(benchmarkId);

    const manifest = isPlainObject(item.manifest) ? item.manifest : null;
    const name =
      nonEmptyString(item.name) ??
      nonEmptyString(manifest?.title) ??
      nonEmptyString(manifest?.titleZh) ??
      benchmarkId;
    const split = isPlainObject(item.split) ? item.split : null;
    const diagnostic = Array.isArray(split?.diagnostic)
      ? split.diagnostic.length
      : typeof item.diagnostic === "number" && Number.isFinite(item.diagnostic)
        ? item.diagnostic
        : undefined;
    const holdout = Array.isArray(split?.holdout)
      ? split.holdout.length
      : typeof item.holdout === "number" && Number.isFinite(item.holdout)
        ? item.holdout
        : undefined;

    out.push({
      benchmark_id: benchmarkId,
      name,
      ...(manifest?.status === "draft" || manifest?.status === "failed" ? { draft_only: true as const } : {}),
      ...(typeof item.content_sha256 === "string" && /^[a-f0-9]{64}$/.test(item.content_sha256) ? { content_sha256: item.content_sha256 } : {}),
      ...(typeof item.split_digest === "string" && /^[a-f0-9]{64}$/.test(item.split_digest) ? { split_digest: item.split_digest } : {}),
      ...(diagnostic !== undefined ? { diagnostic } : {}),
      ...(holdout !== undefined ? { holdout } : {}),
    });
  }
  return out;
}

function mapExperiments(
  payload: unknown,
  projectId: string | undefined,
  agentId: string | null,
  allowedSourceIds: ReadonlySet<string> | null,
): OverviewExperiment[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.experiments)) return [];
  const seen = new Set<string>();
  const out: OverviewExperiment[] = [];
  for (const item of payload.experiments) {
    if (!isPlainObject(item)) continue;
    const expId = nonEmptyString(item.exp_id);
    const sourceId = nonEmptyString(item.source_id);
    if (!expId || !sourceId || seen.has(expId)) continue;
    const itemProjectId = nonEmptyString(item.project_id);
    if (projectId && itemProjectId && itemProjectId !== projectId) continue;
    const itemAgentId = nonEmptyString(item.agent_id);
    if (agentId !== null && itemAgentId && itemAgentId !== agentId) continue;
    if (allowedSourceIds !== null && !allowedSourceIds.has(sourceId)) continue;
    seen.add(expId);

    const currentRound =
      typeof item.current_round === "number" && Number.isFinite(item.current_round)
        ? item.current_round
        : 1;
    const name =
      nonEmptyString(item.name) ??
      nonEmptyString(item.skill_name) ??
      nonEmptyString(item.target_id) ??
      expId;
    const stageStatus = nonEmptyString(item.status) ?? "unknown";
    const activeRun = nonEmptyString(item.active_run_id);
    // Between stages the experiment can be ready while the same run is
    // still processing. Keep the canvas live until the run releases it.
    const status = activeRun && (stageStatus === "ready" || stageStatus === "created") ? "running" : stageStatus;
    const runId = activeRun ?? nonEmptyString(item.run_id);

    out.push({
      exp_id: expId,
      ...(nonEmptyString(item.canvas_id) ? { canvas_id: nonEmptyString(item.canvas_id) } : {}),
      source_id: sourceId,
      ...(nonEmptyString(item.target_id) ? { target_id: nonEmptyString(item.target_id) } : {}),
      ...(nonEmptyString(item.scope) ? { scope: nonEmptyString(item.scope) } : {}),
      ...(nonEmptyString(item.benchmark_id) ? { benchmark_id: nonEmptyString(item.benchmark_id) } : {}),
      current_round: currentRound,
      name,
      status,
      ...(runId !== undefined ? { run_id: runId } : {}),
    });
  }
  return out;
}

export async function buildCanvasOverview(opts: {
  resolved: OverviewResolvedConfig;
  workbenchNotice?: string;
  hostKind: OverviewHostKind;
  hostCaller?: {sessionId?:string; projectId?:string; agentId?:string};
  callL3Read: CallL3Read;
  timeoutMs?: number;
  activeLocalSourceIds?: ReadonlySet<string> | null;
}): Promise<WorkbenchResponse> {
  const { resolved, hostKind, callL3Read } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (resolved.config === null) {
    const status = resolved.disconnected ? "disconnected" : "unconfigured";
    const body: Overview = {
      namespace: resolved.disconnected ? "uep:disconnected" : "uep:unconfigured",
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: false,
        authorized: false,
        status,
        disconnected: Boolean(resolved.disconnected),
        handoff_available: Boolean(resolved.handoff_available),
        host: hostKind,
        source: resolved.source,
        l3_url: null,
        scopes: [],
        permissions: permissionsForScopes([]),
        degraded: false,
        ...(resolved.error ? { error: sanitizeErrorText(resolved.error) } : {}),
      },
    };
    return { status: 200, body };
  }

  const cfg = resolved.config;
  const publicUrl = sanitizeUrlForPublic(cfg.l3_url);
  const sessionOutcome = await safeRead(callL3Read, cfg, "/session", timeoutMs);

  if (!sessionOutcome.ok) {
    const body: Overview = {
      namespace: `uep:error:${hashNamespace([cfg.l3_url])}`,
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: true,
        authorized: false,
        status: "error",
        code: "l3_unreachable",
        disconnected: Boolean(resolved.disconnected),
        handoff_available: Boolean(resolved.handoff_available),
        host: hostKind,
        source: resolved.source,
        l3_url: publicUrl,
        scopes: [],
        permissions: permissionsForScopes([]),
        degraded: true,
        error: sanitizeErrorText(`Unable to reach L3 Server: ${sessionOutcome.message}`),
      },
    };
    return { status: 200, body };
  }

  if (
    sessionOutcome.status < 200 ||
    sessionOutcome.status >= 300 ||
    !isPlainObject(sessionOutcome.payload)
  ) {
    const isUnauthorized = sessionOutcome.status === 401;
    const isForbidden = sessionOutcome.status === 403;
    const code = isUnauthorized
      ? "unauthorized"
      : isForbidden
        ? "permission_denied"
        : "session_failed";
    const detail = extractErrorDetail(
      sessionOutcome.payload,
      code,
      `L3 /console/v1/session returned HTTP ${sessionOutcome.status}.`,
    );
    const body: Overview = {
      namespace: `uep:fault:${hashNamespace([cfg.l3_url, code])}`,
      sources: [],
      targets: [],
      benchmarks: [],
      experiments: [],
      session: {
        connected: false,
        configured: true,
        authorized: false,
        status: isUnauthorized ? "disconnected" : "error",
        code: detail.code,
        http_status: sessionOutcome.status,
        disconnected: Boolean(resolved.disconnected),
        handoff_available: Boolean(resolved.handoff_available),
        host: hostKind,
        source: resolved.source,
        l3_url: publicUrl,
        scopes: [],
        permissions: permissionsForScopes([]),
        degraded: true,
        error: detail.message,
      },
    };
    return { status: 200, body };
  }

  const rawSession = sessionOutcome.payload;
  const tokenId = nonEmptyString(rawSession.token_id);
  const projectId = nonEmptyString(rawSession.project_id);
  const agentId = nonEmptyString(rawSession.agent_id) ?? null;
  // Only a human host request can supply a chat identity. Never adopt a query or L3 session field.
  const caller = opts.hostCaller;
  const chatId = hostKind === "penguin" && typeof caller?.sessionId === "string" &&
    /^[\w-][\w.:-]{0,159}$/.test(caller.sessionId) && (!caller.projectId || caller.projectId === projectId) &&
    (!caller.agentId || !agentId || caller.agentId === agentId) ? caller.sessionId : undefined;
  const hasScopeList = Array.isArray(rawSession.scopes);
  const scopes = hasScopeList
    ? (rawSession.scopes as unknown[])
        .map((s) => nonEmptyString(s))
        .filter((s): s is string => s !== undefined)
    : [];
  const canReadExperiments = !hasScopeList || scopes.includes("experiment:read");
  const features = sanitizeFeatures(rawSession.features);
  const namespace = `uep:${hashNamespace([cfg.l3_url, projectId ?? "", agentId ?? ""])}`;

  const degradedResources: OverviewDegradedResource[] = [];
  let projectInterfaceOnly = false;
  let sources: OverviewSource[] = [];
  let targets: OverviewTarget[] = [];
  let benchmarks: OverviewBenchmark[] = [];
  let experiments: OverviewExperiment[] = [];

  if (!canReadExperiments) {
    for (const resource of ["sources", "benchmarks", "experiments"] as const) {
      degradedResources.push({
        resource,
        status: 403,
        code: "permission_denied",
        message: "The console token lacks the experiment:read scope.",
      });
    }
  } else {
    const [sourcesOutcome, benchmarksOutcome, experimentsOutcome] = await Promise.all([
      safeRead(callL3Read, cfg, "/sources", timeoutMs),
      safeRead(callL3Read, cfg, "/benchmarks", timeoutMs),
      safeRead(callL3Read, cfg, "/experiments", timeoutMs),
    ]);

    const sourcesOk = sourcesOutcome.ok && sourcesOutcome.status >= 200 && sourcesOutcome.status < 300;
    const benchmarksOk =
      benchmarksOutcome.ok && benchmarksOutcome.status >= 200 && benchmarksOutcome.status < 300;
    const experimentsOk =
      experimentsOutcome.ok && experimentsOutcome.status >= 200 && experimentsOutcome.status < 300;

    if (!sourcesOk) {
      projectInterfaceOnly =
        recordDegraded(degradedResources, "sources", sourcesOutcome) || projectInterfaceOnly;
    } else {
      sources = mapSources(sourcesOutcome.payload, projectId, agentId, opts.activeLocalSourceIds);
    }

    if (!benchmarksOk) {
      projectInterfaceOnly =
        recordDegraded(degradedResources, "benchmarks", benchmarksOutcome) || projectInterfaceOnly;
    } else {
      benchmarks = mapBenchmarks(benchmarksOutcome.payload, projectId);
    }

    const allowedSourceIds = sourcesOk ? new Set(sources.map((s) => s.source_id)) : null;
    if (!experimentsOk) {
      projectInterfaceOnly =
        recordDegraded(degradedResources, "experiments", experimentsOutcome) || projectInterfaceOnly;
    } else {
      experiments = mapExperiments(
        experimentsOutcome.payload,
        projectId,
        agentId,
        allowedSourceIds,
      );
    }

    if (sources.length > 0) {
      const validSources = sources.filter((s) => SAFE_SOURCE_SEGMENT.test(s.source_id));
      const perSourceTargets: OverviewTarget[][] = Array.from(
        { length: validSources.length },
        () => [],
      );
      let nextIdx = 0;
      const workerCount = Math.min(MAX_TARGET_CONCURRENCY, validSources.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIdx < validSources.length) {
            const idx = nextIdx++;
            const src = validSources[idx]!;
            const targetOutcome = await safeRead(
              callL3Read,
              cfg,
              `/sources/${encodeURIComponent(src.source_id)}/targets`,
              timeoutMs,
            );
            if (!targetOutcome.ok || targetOutcome.status < 200 || targetOutcome.status >= 300) {
              projectInterfaceOnly =
                recordDegraded(degradedResources, "targets", targetOutcome, src.source_id) ||
                projectInterfaceOnly;
            } else {
              perSourceTargets[idx] = mapTargetsForSource(targetOutcome.payload, src.source_id);
            }
          }
        }),
      );
      targets = perSourceTargets.flat();
    }
  }

  const degraded = degradedResources.length > 0;
  const body: Overview = {
    namespace,
    sources,
    targets,
    benchmarks,
    experiments,
    session: {
      connected: true,
      ...(opts.workbenchNotice && { workbench_notice: opts.workbenchNotice }),
      configured: true,
      authorized: canReadExperiments,
      ...(canReadExperiments && chatId ? { host_session_id: chatId } : {}),
      status: degraded ? "degraded" : "ready",
      disconnected: Boolean(resolved.disconnected),
      handoff_available: Boolean(resolved.handoff_available),
      host: hostKind,
      source: resolved.source,
      l3_url: publicUrl,
      ...(tokenId !== undefined ? { token_id: tokenId } : {}),
      ...(projectId !== undefined ? { project_id: projectId } : {}),
      agent_id: agentId,
      scopes,
      permissions: permissionsForScopes(scopes),
      features,
      degraded,
      ...(projectInterfaceOnly ? { project_interface_only: true } : {}),
      ...(degradedResources.length > 0 ? { degraded_resources: degradedResources } : {}),
    },
  };
  return { status: 200, body };
}
