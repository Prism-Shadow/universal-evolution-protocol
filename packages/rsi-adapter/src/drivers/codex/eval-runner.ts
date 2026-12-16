/**
 * `eval.run` dispatch: synchronous by default, a durable job when `async: true`.
 *
 * A job row is committed before the background run starts, so the caller can poll
 * `eval.job` immediately and still find the result after a restart. A bounded in-memory FIFO
 * starts at most `maxConcurrentJobs` runs and holds at most `maxQueuedJobs` behind them; a
 * caller over capacity is refused before a row exists. A job interrupted by a
 * restart cannot be resumed (its process is gone), so it is reported failed rather than left
 * `running` forever; its archived transcript and session id remain pullable when they exist.
 */
import { createHash, randomUUID } from "node:crypto";
import type { EvalSubjectContext } from "@prismshadow/rsi-eval-cell";
import {
  canonicalize,
  RsiError,
  validateEvalRunRequest,
  type EvalJob,
  type EvalJobAccepted,
  type EvalRunResult,
  type EvalSubject,
} from "@prismshadow/rsi-protocol";
import type { AdapterDatabase } from "../../db.js";
import type { EvalJobRecord } from "../../queue/store.js";
import { runEvaluation, sweepEvalCells, type EvalBackend, type RunEvaluationInput } from "./eval.js";

export interface EvalRunnerOptions {
  db: AdapterDatabase;
  sourceId: string;
  stateDir: string;
  /** null when no isolation backend is available: every run answers unsupported. */
  backend: EvalBackend | null;
  codexHomeSource?: string;
  resolveSubjectContext?: (subject: EvalSubject | undefined) => Promise<EvalSubjectContext | undefined>;
  /**
   * Cell implementation. Defaults to the Codex `runEvaluation`. Penguin passes the same
   * function with its home layout, credential copy, and session parser applied.
   */
  evaluate?: (input: RunEvaluationInput) => Promise<EvalRunResult>;
  spawnImpl?: typeof import("node:child_process").spawn;
  now?: () => Date;
  newJobId?: () => string;
  newRunId?: () => string;
  /** Awaited hook for tests: resolves when a background job settles. */
  onJobSettled?: (jobId: string) => void;
  /** How many asynchronous jobs may execute at once. Defaults to 2. */
  maxConcurrentJobs?: number;
  /** How many asynchronous jobs may wait behind the running ones. Defaults to 32. */
  maxQueuedJobs?: number;
}

export interface EvalRunner {
  run(body: unknown): Promise<EvalRunResult | EvalJobAccepted>;
  job(jobId: string): Promise<EvalJob>;
  /** Marks jobs this process never finished as failed. Call once at startup. */
  recover(): number;
}

const INTERRUPTED_ERROR = JSON.stringify({
  code: "source_unavailable",
  message: "The adapter restarted before the job finished.",
});

const DEFAULT_MAX_CONCURRENT_JOBS = 2;
const DEFAULT_MAX_QUEUED_JOBS = 32;

interface QueuedJob {
  jobId: string;
  request: ReturnType<typeof validateEvalRunRequest>;
}

function jobOf(row: EvalJobRecord): EvalJob {
  return {
    job_id: row.jobId,
    state: row.state,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    ...(row.resultJson === null ? {} : { result: JSON.parse(row.resultJson) as EvalJob["result"] }),
    ...(row.errorJson === null ? {} : { error: JSON.parse(row.errorJson) as EvalJob["error"] }),
  };
}

function computeEvalRequestSha256(request: ReturnType<typeof validateEvalRunRequest>): string {
  const { async: _async, ...rest } = request;
  return createHash("sha256")
    .update("rsi-eval-request-v1\0")
    .update(canonicalize(rest))
    .digest("hex");
}

function isTerminalState(state: EvalJobRecord["state"]): boolean {
  return state === "completed" || state === "failed" || state === "timeout";
}

export function createEvalRunner(options: EvalRunnerOptions): EvalRunner {
  const now = options.now ?? (() => new Date());
  const newJobId = options.newJobId ?? randomUUID;
  const newRunId = options.newRunId ?? randomUUID;
  const backend = options.backend;
  const maxConcurrentJobs = options.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
  const maxQueuedJobs = options.maxQueuedJobs ?? DEFAULT_MAX_QUEUED_JOBS;
  /** Jobs that have a row but no execution slot yet, in arrival order. */
  const queuedJobs: QueuedJob[] = [];
  const activeJobs = new Set<string>();
  /** In-flight promises keyed by jobId so synchronous callers with a duplicate `run_id` can await them. */
  const inFlightByJobId = new Map<string, Promise<EvalRunResult>>();
  const resolversByJobId = new Map<
    string,
    { resolve: (res: EvalRunResult) => void; reject: (err: unknown) => void }
  >();

  /** One place that assembles the run input, shared by the sync and async paths. */
  async function launch(
    request: ReturnType<typeof validateEvalRunRequest>,
  ): Promise<EvalRunResult> {
    if (backend === null) {
      throw new RsiError("unsupported_capability", "No isolation backend is available.", {
        phase: "eval",
      });
    }
    const subjectContext =
      request.subject !== undefined && options.resolveSubjectContext !== undefined
        ? await options.resolveSubjectContext(request.subject)
        : undefined;
    const evaluate = options.evaluate ?? runEvaluation;
    const result = await evaluate({
      stateDir: options.stateDir,
      request,
      backend,
      ...(options.codexHomeSource !== undefined
        ? { codexHomeSource: options.codexHomeSource }
        : {}),
      ...(subjectContext !== undefined ? { subjectContext } : {}),
      ...(options.spawnImpl !== undefined ? { spawnImpl: options.spawnImpl } : {}),
      newRunId,
    });
    if (result.target_evidence !== undefined && result.target_evidence.length > 0) {
      options.db.targets?.appendUsageEvidence(
        options.sourceId,
        result.target_evidence,
        now().toISOString(),
      );
    }
    return result;
  }

  async function execute(
    jobId: string,
    request: ReturnType<typeof validateEvalRunRequest>,
  ): Promise<void> {
    const at = now().toISOString();
    options.db.queue.updateEvalJob(jobId, { state: "running", updatedAt: at });
    const deferred = resolversByJobId.get(jobId);
    try {
      const result = await launch(request);
      options.db.queue.updateEvalJob(jobId, {
        state: result.status,
        sessionId: result.session_id,
        resultJson: JSON.stringify(result),
        ...(result.actual_binding !== undefined
          ? { actualBindingJson: JSON.stringify(result.actual_binding) }
          : {}),
        updatedAt: now().toISOString(),
      });
      deferred?.resolve(result);
    } catch (error) {
      const code = error instanceof RsiError ? error.code : "source_unavailable";
      const message =
        error instanceof RsiError ? error.message : "The evaluation failed unexpectedly.";
      options.db.queue.updateEvalJob(jobId, {
        state: "failed",
        errorJson: JSON.stringify({ code, message }),
        updatedAt: now().toISOString(),
      });
      deferred?.reject(error);
    } finally {
      inFlightByJobId.delete(jobId);
      resolversByJobId.delete(jobId);
      options.onJobSettled?.(jobId);
    }
  }

  /** Starts queued jobs while a slot is free; each settle frees its slot and pumps again. */
  function pump(): void {
    while (activeJobs.size < maxConcurrentJobs && queuedJobs.length > 0) {
      const next = queuedJobs.shift()!;
      activeJobs.add(next.jobId);
      void execute(next.jobId, next.request).finally(() => {
        activeJobs.delete(next.jobId);
        pump();
      });
    }
  }

  return {
    async run(body) {
      if (backend === null) {
        throw new RsiError("unsupported_capability", "No isolation backend is available.", {
          phase: "eval",
        });
      }
      const request = validateEvalRunRequest(body);
      const requestSha256 =
        request.run_id !== undefined ? computeEvalRequestSha256(request) : undefined;

      if (request.run_id !== undefined && requestSha256 !== undefined) {
        const existing = options.db.queue.getEvalJobByRunId(options.sourceId, request.run_id);
        if (existing !== null) {
          if (existing.requestSha256 !== null && existing.requestSha256 !== requestSha256) {
            throw new RsiError(
              "request_id_conflict",
              `run_id ${JSON.stringify(request.run_id)} was already used with a different request payload.`,
              { phase: "eval", details: { run_id: request.run_id } },
            );
          }
          if (isTerminalState(existing.state)) {
            if (existing.resultJson !== null) {
              return JSON.parse(existing.resultJson) as EvalRunResult;
            }
            if (existing.errorJson !== null) {
              const parsed = JSON.parse(existing.errorJson) as { code?: string; message?: string };
              throw new RsiError(
                (parsed.code as RsiError["code"]) ?? "source_unavailable",
                parsed.message ?? "Previous evaluation failed.",
                { phase: "eval" },
              );
            }
            throw new RsiError(
              "source_unavailable",
              "Previous evaluation ended without a recorded payload.",
              { phase: "eval" },
            );
          }
          // In-flight (`queued` or `running`):
          if (request.async) {
            return { job_id: existing.jobId, state: existing.state as "queued" | "running" };
          }
          const inFlight = inFlightByJobId.get(existing.jobId);
          if (inFlight !== undefined) {
            return await inFlight;
          }
          throw new RsiError(
            "source_unavailable",
            "Previous evaluation was interrupted before completion.",
            { phase: "eval" },
          );
        }
      }

      if (!request.async) {
        if (request.run_id === undefined) {
          return launch(request);
        }
        // Synchronous call with `run_id`: record in `eval_jobs` and `inFlightByJobId` so concurrent
        // or subsequent callers with the same `run_id` share the run.
        const jobId = newJobId();
        const at = now().toISOString();
        options.db.queue.createEvalJob({
          jobId,
          sourceId: options.sourceId,
          runId: request.run_id,
          requestSha256: requestSha256 ?? null,
          requestJson: JSON.stringify(request),
          state: "running",
          sessionId: null,
          resultJson: null,
          errorJson: null,
          createdAt: at,
          updatedAt: at,
        });
        const runPromise = launch(request);
        inFlightByJobId.set(jobId, runPromise);
        try {
          const result = await runPromise;
          options.db.queue.updateEvalJob(jobId, {
            state: result.status,
            sessionId: result.session_id,
            resultJson: JSON.stringify(result),
            ...(result.actual_binding !== undefined
              ? { actualBindingJson: JSON.stringify(result.actual_binding) }
              : {}),
            updatedAt: now().toISOString(),
          });
          return result;
        } catch (error) {
          const code = error instanceof RsiError ? error.code : "source_unavailable";
          const message =
            error instanceof RsiError ? error.message : "The evaluation failed unexpectedly.";
          options.db.queue.updateEvalJob(jobId, {
            state: "failed",
            errorJson: JSON.stringify({ code, message }),
            updatedAt: now().toISOString(),
          });
          throw error;
        } finally {
          inFlightByJobId.delete(jobId);
        }
      }

      if (activeJobs.size + queuedJobs.length >= maxConcurrentJobs + maxQueuedJobs) {
        throw new RsiError("source_unavailable", "Too many eval jobs are queued; retry later.", {
          phase: "eval",
          retryable: true,
        });
      }

      const jobId = newJobId();
      const at = now().toISOString();
      let resolveDeferred!: (res: EvalRunResult) => void;
      let rejectDeferred!: (err: unknown) => void;
      const deferredPromise = new Promise<EvalRunResult>((res, rej) => {
        resolveDeferred = res;
        rejectDeferred = rej;
      });
      // Prevent unhandled rejection when no synchronous caller awaits this async job.
      deferredPromise.catch(() => undefined);
      inFlightByJobId.set(jobId, deferredPromise);
      resolversByJobId.set(jobId, { resolve: resolveDeferred, reject: rejectDeferred });

      options.db.queue.createEvalJob({
        jobId,
        sourceId: options.sourceId,
        runId: request.run_id ?? null,
        requestSha256: requestSha256 ?? null,
        requestJson: JSON.stringify(request),
        state: "queued",
        sessionId: null,
        resultJson: null,
        errorJson: null,
        createdAt: at,
        updatedAt: at,
      });
      queuedJobs.push({ jobId, request });
      pump();
      return { job_id: jobId, state: "queued" };
    },

    async job(jobId) {
      const row = options.db.queue.getEvalJob(jobId);
      if (row === null || row.sourceId !== options.sourceId) {
        throw new RsiError("job_not_found", `No eval job ${JSON.stringify(jobId)}.`, {
          phase: "eval",
        });
      }
      return jobOf(row);
    },

    recover() {
      // No in-memory job survives the restart; the durable rows are settled just below.
      queuedJobs.length = 0;
      activeJobs.clear();
      inFlightByJobId.clear();
      resolversByJobId.clear();
      const failed = options.db.queue.failInterruptedEvalJobs(
        options.sourceId,
        now().toISOString(),
        INTERRUPTED_ERROR,
      );
      // A killed process leaves its cell (including the credential copy) behind.
      sweepEvalCells(options.stateDir);
      return failed;
    },
  };
}
