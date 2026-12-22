import http from "node:http";
import { randomBytes } from "node:crypto";
import https from "node:https";
import type { LookupFunction } from "node:net";
import {
  RSI_ERROR_META, projectServiceProof,
  type ProjectQuery, type ProjectCatalog, type ProjectExcerpt,
  RsiError,
  type EvalJob,
  type EvalJobAccepted,
  type EvalRunRequest,
  type EvalRunResult,
  type HarnessInfo,
  type RsiErrorCode,
  type RsiErrorPhase,
  type SkillsPullRequest,
  type SkillsPullResponse,
  type SkillsPushResponse,
  type SkillsRollbackResponse,
  type TargetsListRequest,
  type TargetsListResponse,
  type TargetsPullRequest,
  type TargetsPullResponse,
  type TargetsPushRequest,
  type TargetsRollbackRequest,
  type TracesListRequest,
  type TracesListResponse,
  type TracesPullRequest,
  type TracesPullResponse,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import { decryptControlToken } from "../service/crypto.js";
import type { RsiSourceRow } from "../store/types.js";
import {
  resolveAndValidateHost,
  SsrfError,
  validateAdapterUrl,
  type HostLookupFn,
  type ResolvedAddress,
  type SsrfPolicy,
} from "./ssrf.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const TRACE_PULL_MAX_RESPONSE_BYTES = 68 * 1024 * 1024;
const EVAL_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function queryPath(
  path: string,
  fields: Record<string, string | number | boolean | string[] | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (!value.length) query.append(name, "");
      for (const item of value) query.append(name, item);
    } else {
      query.set(name, String(value));
    }
  }
  return query.size ? path + "?" + query : path;
}

function resourceId(value: string, phase: RsiErrorPhase): string {
  if (!value || value === "." || value === "..") {
    throw new RsiError("invalid_request", "Invalid adapter resource id.", { phase });
  }
  return encodeURIComponent(value);
}

export async function getBoundAdapterInfo(client: Pick<AdapterClient, "getInfo">, source: RsiSourceRow) {
  const info = await client.getInfo(source);
  const binding = info?.extensions?.binding;
  if (
    info?.source_id !== source.sourceId ||
    (info.protocol_version !== undefined && info.protocol_version !== "v1") ||
    (info.harness_type !== undefined && info.harness_type !== source.harnessType) ||
    (binding !== undefined && (
      binding?.project_id !== source.projectId ||
      (binding.agent_id !== source.agentId &&
        !(source.agentId === null && binding.agent_id === "default_agent"))
    ))
  ) {
    throw new RsiError("source_unavailable", "Adapter discovery did not match the registered source.", {
      phase: "discovery",
    });
  }
  return info;
}

export interface AdapterClientOptions {
  masterKey: Buffer;
  projectInstance?: string;
  ssrfPolicy?: SsrfPolicy;
  caCert?: string | Buffer;
  timeoutMs?: number;
  lookup?: HostLookupFn;
}

export class AdapterClient {
  private readonly masterKey: Buffer;
  private readonly projectInstance?: string;
  private readonly ssrfPolicy: SsrfPolicy;
  private readonly caCert?: string | Buffer;
  private readonly timeoutMs: number;
  private readonly lookup?: HostLookupFn;

  constructor(options: AdapterClientOptions) {
    this.masterKey = options.masterKey;
    this.projectInstance = options.projectInstance;
    this.ssrfPolicy = options.ssrfPolicy ?? {};
    this.caCert = options.caCert;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.lookup = options.lookup;
  }

  async getInfo(source: RsiSourceRow): Promise<HarnessInfo> {
    return this.request<HarnessInfo>(source, "GET", "/v1/info", "discovery");
  }

  async projectCatalog(source: RsiSourceRow, body: ProjectQuery) {
    return this.request<ProjectCatalog>(
      source, "GET", queryPath("/v1/project/catalog", { ...body }), "discovery",
    );
  }

  async projectExcerpts(source: RsiSourceRow, query: ProjectQuery, sessionId: string) {
    return this.request<{ excerpts: ProjectExcerpt[] }>(
      source, "GET", queryPath("/v1/project/excerpts", { ...query, session_id: sessionId }), "pull_traces",
    );
  }

  async listTraces(source: RsiSourceRow, args: TracesListRequest = {}): Promise<TracesListResponse> {
    const { agent_id, page, page_size, workspace } = args;
    const path = queryPath("/v1/traces", { agent_id, page, page_size, workspace });
    return this.request(source, "GET", path, "pull_traces");
  }

  async pullTrace(source: RsiSourceRow, args: TracesPullRequest): Promise<TracesPullResponse> {
    const { session_id, agent_id, include_raw_path } = args;
    const path = queryPath("/v1/traces/" + resourceId(session_id, "pull_traces"), {
      agent_id,
      include_raw_path,
    });
    return this.request(source, "GET", path, "pull_traces", undefined, TRACE_PULL_MAX_RESPONSE_BYTES);
  }

  async pullSkills(
    source: RsiSourceRow,
    { agent_id, names }: SkillsPullRequest = {},
  ): Promise<SkillsPullResponse> {
    return this.request(source, "GET", queryPath("/v1/skills", { agent_id, names }), "skills");
  }

  async pushSkills(
    source: RsiSourceRow,
    body: Record<string, unknown>,
  ): Promise<SkillsPushResponse> {
    return this.request<SkillsPushResponse>(source, "POST", "/v1/skill-deployments", "push", body);
  }

  async rollbackSkills(
    source: RsiSourceRow,
    body: Record<string, unknown>,
  ): Promise<SkillsRollbackResponse> {
    return this.request<SkillsRollbackResponse>(
      source,
      "POST",
      "/v1/skill-rollbacks",
      "rollback",
      body,
    );
  }

  async listTargets(
    source: RsiSourceRow,
    body: TargetsListRequest = {},
  ): Promise<TargetsListResponse> {
    const { agent_id, scope, kind, cursor, limit } = body;
    const path = queryPath("/v1/targets", { agent_id, scope, kind, cursor, limit });
    return this.request(source, "GET", path, "skills");
  }

  async pullTarget(
    source: RsiSourceRow,
    body: TargetsPullRequest,
  ): Promise<TargetsPullResponse> {
    const { target_id, agent_id, scope } = body;
    const path = queryPath("/v1/targets/" + resourceId(target_id, "skills"), { agent_id, scope });
    return this.request(source, "GET", path, "skills");
  }

  async pushTarget(
    source: RsiSourceRow,
    body: TargetsPushRequest,
  ): Promise<WriteReceipt> {
    return this.request<WriteReceipt>(source, "POST", "/v1/target-deployments", "push", body);
  }

  async rollbackTarget(
    source: RsiSourceRow,
    body: TargetsRollbackRequest,
  ): Promise<WriteReceipt> {
    return this.request<WriteReceipt>(source, "POST", "/v1/target-rollbacks", "rollback", body);
  }

  async runEval(
    source: RsiSourceRow,
    body: EvalRunRequest,
  ): Promise<EvalRunResult | EvalJobAccepted> {
    return this.request<EvalRunResult | EvalJobAccepted>(
      source,
      "POST",
      "/v1/evaluations",
      "eval",
      body,
      EVAL_MAX_RESPONSE_BYTES,
      { requireControlToken: true, requireEvalCapability: true },
    );
  }

  async getEvalJob(source: RsiSourceRow, jobId: string): Promise<EvalJob> {
    return this.request<EvalJob>(
      source,
      "GET",
      `/v1/evaluations/${resourceId(jobId, "eval")}`,
      "eval",
      undefined,
      EVAL_MAX_RESPONSE_BYTES,
      { requireControlToken: true, requireEvalCapability: true },
    );
  }

  private async request<T>(
    source: RsiSourceRow,
    method: "GET" | "POST",
    routePath: string,
    phase: RsiErrorPhase,
    body?: unknown,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    options: { requireControlToken?: boolean; requireEvalCapability?: boolean } = {},
  ): Promise<T> {
    if (!source.connectionModes.includes("pull")) {
      throw new RsiError(
        "unsupported_capability",
        `Source ${source.sourceId} is configured as push-only.`,
        { phase },
      );
    }
    if (source.endpointUrl === null || source.endpointUrl === "") {
      throw new RsiError(
        "source_unavailable",
        `Source ${source.sourceId} has no endpoint_url configured.`,
        { phase },
      );
    }
    if (
      options.requireControlToken === true &&
      (source.controlTokenEnc === null || source.controlTokenEnc === undefined)
    ) {
      throw new RsiError(
        "unauthorized",
        `Source ${source.sourceId} has no control token for ${phase}.`,
        { phase },
      );
    }
    if (options.requireEvalCapability === true && !source.capabilities.eval.run) {
      throw new RsiError(
        "unsupported_capability",
        `Source ${source.sourceId} does not offer eval.run.`,
        { phase },
      );
    }

    const baseUrl = validateAdapterUrl(source.endpointUrl, this.ssrfPolicy);
    const resolved = await resolveAndValidateHost(baseUrl, this.ssrfPolicy, this.lookup);
    const targetUrl = new URL(routePath.replace(/^\//, ""), ensureTrailingSlash(baseUrl));
    // Check a freshly challenged listener before disclosing a token after an adapter restart.
    if (this.projectInstance) {
      const nonce = randomBytes(16).toString("hex");
      const response = await dispatchPinnedRequest({
        url: new URL("/healthz", baseUrl), pinned: resolved, method: "GET",
        headers: { "x-uep-nonce": nonce }, caCert: this.caCert, timeoutMs: 2000, maxBytes: 4096, phase,
      });
      let proof: unknown;
      try { proof = JSON.parse(response.bodyText).project_instance; } catch { /* fail closed */ }
      if (response.statusCode !== 200 || proof !== projectServiceProof(this.projectInstance, "rsi-adapter", nonce)) {
        throw new RsiError("source_unavailable", "Reconnect the project adapter.", { phase });
      }
    }
    const authToken =
      source.controlTokenEnc !== null && source.controlTokenEnc !== undefined
        ? decryptControlToken(this.masterKey, source.sourceId, source.controlTokenEnc)
        : null;

    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
    }

    const res = await dispatchPinnedRequest({
      url: targetUrl,
      pinned: resolved,
      method,
      headers,
      payload,
      caCert: this.caCert,
      timeoutMs: this.timeoutMs,
      maxBytes,
      phase,
    });

    if (res.statusCode >= 300 && res.statusCode < 400) {
      throw new SsrfError(
        "redirect_disallowed",
        `Adapter responded with disallowed HTTP ${res.statusCode} redirect.`,
      );
    }
    if (res.statusCode >= 400) {
      throw errorFromAdapterResponse(res.statusCode, res.bodyText, phase);
    }
    try {
      return JSON.parse(res.bodyText) as T;
    } catch {
      throw new RsiError("source_unavailable", "Adapter returned malformed JSON.", { phase });
    }
  }
}

function ensureTrailingSlash(url: URL): URL {
  const copy = new URL(url.toString());
  if (!copy.pathname.endsWith("/")) copy.pathname = `${copy.pathname}/`;
  return copy;
}

function pinnedLookup(pinned: ResolvedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
}

function dispatchPinnedRequest(args: {
  url: URL;
  pinned: ResolvedAddress;
  method: "GET" | "POST";
  headers: Record<string, string>;
  payload?: string;
  caCert?: string | Buffer;
  timeoutMs: number;
  maxBytes: number;
  phase: RsiErrorPhase;
}): Promise<{ statusCode: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = args.url.protocol === "https:";
    const lookup = pinnedLookup(args.pinned);
    const req = isHttps
      ? https.request(args.url, {
          method: args.method,
          headers: args.headers,
          lookup,
          ...(args.caCert !== undefined ? { ca: args.caCert } : {}),
        })
      : http.request(args.url, {
          method: args.method,
          headers: args.headers,
          lookup,
        });

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    req.setTimeout(args.timeoutMs, () => {
      fail(
        new RsiError(
          "source_unavailable",
          `Adapter request timed out after ${args.timeoutMs} ms.`,
          {
            phase: args.phase,
            retryable: true,
          },
        ),
      );
    });

    req.on("error", (err) => {
      fail(
        new RsiError("source_unavailable", `Adapter request failed: ${err.message}`, {
          phase: args.phase,
          retryable: true,
        }),
      );
    });

    req.on("response", (res) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        res.resume();
        if (!settled) {
          settled = true;
          resolve({ statusCode, bodyText: "" });
        }
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > args.maxBytes) {
          fail(
            new RsiError("payload_too_large", "Adapter response exceeded the size limit.", {
              phase: args.phase,
            }),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({ statusCode, bodyText: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", (err) => {
        fail(
          new RsiError("source_unavailable", `Adapter response stream failed: ${err.message}`, {
            phase: args.phase,
            retryable: true,
          }),
        );
      });
    });

    if (args.payload !== undefined) req.write(args.payload, "utf8");
    req.end();
  });
}

function errorFromAdapterResponse(
  statusCode: number,
  bodyText: string,
  fallbackPhase: RsiErrorPhase,
): RsiError {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        code?: unknown;
        message?: unknown;
        phase?: unknown;
        retryable?: unknown;
        repair_hint?: unknown;
        details?: unknown;
      };
    };
    const err = parsed?.error;
    if (
      err !== undefined &&
      typeof err.code === "string" &&
      Object.hasOwn(RSI_ERROR_META, err.code) &&
      typeof err.message === "string"
    ) {
      const details =
        typeof err.details === "object" && err.details !== null && !Array.isArray(err.details)
          ? (err.details as Record<string, string>)
          : undefined;
      return new RsiError(err.code as RsiErrorCode, err.message, {
        phase: typeof err.phase === "string" ? (err.phase as RsiErrorPhase) : fallbackPhase,
        ...(typeof err.retryable === "boolean" ? { retryable: err.retryable } : {}),
        ...(typeof err.repair_hint === "string" ? { repair_hint: err.repair_hint } : {}),
        ...(details !== undefined ? { details } : {}),
      });
    }
  } catch {
    // Non-JSON or unexpected error body falls through to source_unavailable.
  }
  return new RsiError("source_unavailable", `Adapter responded with HTTP ${statusCode}.`, {
    phase: fallbackPhase,
    retryable: statusCode >= 500,
  });
}
