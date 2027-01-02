import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProjectExcerpt, ProjectQuery, SkillBundle } from "@prismshadow/rsi-protocol";
import { getBoundAdapterInfo } from "../client/adapter-client.js";
import type { ExperimentState } from "../experiments/engine.js";
import { handoffFor, handoffReport } from "../experiments/handoff.js";
import type { RunEventRecord } from "../experiments/events.js";
import { studentDefaults } from "../experiments/reproduction.js";
import { parseEvalConcurrency } from "../experiments/verification.js";
import { externalProjectScores, verificationReport } from "./report.js";
import { ConsoleError, type ConsoleAuthContext } from "../http/console-auth.js";
import type { ConsoleDeps } from "../http/console-routes.js";
import { rollbackTarget } from "../http/rollback.js";
import type { RsiSourceRow } from "../store/types.js";
import { conflict, markdown, projectBundle, projectComplete, projectPlan, projectTrialBudget, type ProjectPlan } from "./evaluation.js";
import type { ProjectLifetime } from "./lifecycle.js";
import { overlapsHoldout, taskDigests } from "./checks.js";

interface Context {
  deps: ConsoleDeps;
  auth: ConsoleAuthContext;
  source: RsiSourceRow;
  query: ProjectQuery;
  checkSession?: () => void;
  runtime: ProjectLifetime["runtime"];
}

type Body = Record<string, unknown>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function invalid(): never {
  throw new ConsoleError(400, "invalid_request", "Invalid project selection or action.");
}

function bindingConflict(): never {
  throw new ConsoleError(409, "binding_conflict", "Scoped Skill identity or baseline changed.");
}

async function worktreeOf(ctx: Context, expected?: string) {
  if (typeof ctx.deps.adapterClient.getInfo !== "function") return {worktreeId:expected, student:studentDefaults()};
  const info = await getBoundAdapterInfo(ctx.deps.adapterClient, ctx.source);
  const worktreeId = info.extensions?.project?.worktree_id;
  if (typeof worktreeId !== "string" || !worktreeId.trim() ||
      (ctx.deps.project && worktreeId !== ctx.deps.project.binding.projectId) ||
      (expected && worktreeId !== expected)) {
    throw new ConsoleError(409, "binding_conflict", "Project adapter identity changed.");
  }
  return {worktreeId, student:studentDefaults(info)};
}

/** Re-read every selected turn at confirmation. Never accept caller-supplied transcript text. */
async function selected(ctx: Context, refs: unknown) {
  if (!Array.isArray(refs) || refs.length > 12) invalid();
  const bySession = new Map<string, ProjectExcerpt[]>();
  const result: ProjectExcerpt[] = [];
  for (const ref of refs) {
    if (!ref || typeof ref.session_id !== "string" || !Number.isSafeInteger(ref.turn) ||
        typeof ref.digest !== "string" || result.some(e => e.digest === ref.digest)) invalid();
    let excerpts = bySession.get(ref.session_id);
    if (!excerpts) {
      ({ excerpts } = await ctx.deps.adapterClient.projectExcerpts(ctx.source, ctx.query, ref.session_id));
      bySession.set(ref.session_id, excerpts);
    }
    const item = excerpts.find(e => e.turn === ref.turn && e.digest === ref.digest && e.session_id === ref.session_id);
    if (!item) conflict();
    result.push(item);
  }
  return result;
}

async function prepare(ctx: Context, action: string, body: Body) {
  const savedId = typeof body.exp_id === "string"
    ? body.exp_id
    : typeof body.plan_id === "string" ? "exp_p_" + body.plan_id : undefined;
  const savedExp = savedId ? ctx.deps.repo.getExperiment(savedId) : undefined;
  const savedPlan = savedExp ? projectPlan(savedExp) : undefined;
  if (typeof body.exp_id === "string" || savedPlan) {
    if (!savedExp || !savedPlan || savedExp.projectId !== ctx.auth.projectId ||
        savedExp.sourceId !== ctx.source.sourceId ||
        (ctx.auth.agentId !== null && savedExp.agentId !== ctx.auth.agentId) ||
        savedPlan.cwd !== ctx.query.cwd) conflict();
    if (typeof body.exp_id === "string" && body.scope === undefined && body.target_id === undefined) {
      ctx = { ...ctx, query: { ...ctx.query, range: savedPlan.range ?? ctx.query.range } };
      body = {
        ...body,
        scope: savedPlan.target.scope,
        target_id: savedPlan.target.target_id,
        version: savedPlan.target.version,
        excerpts: (savedPlan.excerptRefs ?? savedPlan.excerpts).map(({ session_id, turn, digest: d }) => ({ session_id, turn, digest: d })),
        benchmark_id: savedExp.benchmarkId,
        runs_per_case: savedExp.runsPerCase,
        ...(savedPlan.comparison !== undefined ? { candidate: savedPlan.comparison } : {}),
        ...(savedPlan.recovery?.policy === "observe" ? { diagnostic_policy: "observe" } : {}),
        ...(savedPlan.concurrency !== undefined ? { concurrency: savedPlan.concurrency } : {}),
      };
    }
  }
  const { deps, auth, source, query } = ctx;
  const { worktreeId, student } = await worktreeOf(ctx, savedPlan?.worktreeId);
  // Bind the advertised Student to the reviewed project plan, including CLI drift.
  const runtime = { ...ctx.runtime,
    ...(student.model_id && { model_id: student.model_id, provider: student.provider ?? ctx.runtime.provider,
      thinking: student.thinking ?? "unresolved" }),
    ...(student.harness_version && {codex_version: student.harness_version}),
  };
  const { targets } = await deps.adapterClient.projectCatalog(source, query);
  const target = targets.find(t => t.scope === body.scope && t.target_id === body.target_id);
  const unstartedSaved = savedExp && !deps.repo.listRoundRuns(savedExp.expId, 1).length ? savedPlan : undefined;
  const expectedVersion = (body.version as Partial<ProjectPlan["target"]["version"]> | undefined) ??
    unstartedSaved?.target.version;
  if (!target) {
    if (expectedVersion) bindingConflict();
    conflict();
  }
  if (expectedVersion !== undefined) {
    if (expectedVersion?.digest !== target.version.digest || expectedVersion.generation !== target.version.generation ||
        expectedVersion.binding_id !== target.version.binding_id) {
      bindingConflict();
    }
  }
  const live = await deps.adapterClient.pullTarget(source, { target_id: target.target_id, scope: target.scope });
  const version = live.binding_version;
  if (live.target.target_id !== target.target_id || live.target.scope !== target.scope ||
      version.digest !== target.version.digest || version.generation !== target.version.generation ||
      version.binding_id !== target.version.binding_id || live.asset.digest !== version.digest ||
      live.asset.format !== "skill-bundle/1") {
    if (expectedVersion) bindingConflict();
    conflict();
  }
  const bundle = live.asset.body as SkillBundle;
  const before = markdown(bundle);
  if (!before || bundle.content_sha256 !== version.digest) conflict();
  const candidate = body.candidate;
  if (candidate !== undefined) {
    if (typeof candidate !== "string" || !candidate.trim()) invalid();
    projectBundle(bundle, candidate);
  }
  const excerpts = await selected(ctx, body.excerpts ?? []);
  const runs = body.runs_per_case ?? 3;
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < 2 || runs > 50) invalid();
  const requestedConcurrency = parseEvalConcurrency(body.concurrency ?? body.eval_concurrency);
  const name = body.benchmark_id;
  if (name !== undefined && (typeof name !== "string" || !/^[\w.-]{1,128}$/.test(name) || name.startsWith("."))) invalid();
  const bench = name ? await deps.benchmarks.getBenchmarkDetail(auth.projectId, name) : undefined;
  const diagnostic = bench?.split.diagnostic ?? [];
  const holdout = bench?.split.holdout ?? [];
  const requestedAlgorithm = body.algorithm;
  if (requestedAlgorithm !== undefined && typeof requestedAlgorithm !== "string") invalid();
  const legacyPlan = savedPlan && !savedPlan.algorithm;
  const savedName = savedPlan?.algorithm ?? (typeof savedExp?.state.algorithm === "string" ? savedExp.state.algorithm : "default");
  if (savedPlan) {
    if (!!savedPlan.comparison !== !!candidate) conflict();
    if (requestedAlgorithm !== undefined && (candidate ||
        (requestedAlgorithm !== savedName && requestedAlgorithm !== savedPlan.requestedAlgorithm))) conflict();
  }
  const requestedName = requestedAlgorithm ?? savedPlan?.algorithm;
  const optimizer = !bench || candidate || action === "draft" || !requestedName
    ? undefined : deps.experiments.resolveOptimizer(requestedName);
  if (savedPlan?.algorithm && (!optimizer || optimizer.name !== savedName || optimizer.version !== savedPlan.algorithmVersion)) {
    conflict();
  }
  const split = { diagnostic, holdout };
  const budget = projectTrialBudget(split, runs);
  const limit = budget.max_trials;
  const harbor = bench && await deps.benchmarks.readHarborConfig(auth.projectId, bench.benchmark_id);
  const reason = action === "draft" ? "draft_only" : !diagnostic.length || !holdout.length ? "missing_checks"
    : !candidate && bench && overlapsHoldout(bench, excerpts.map(e => e.text)) ? "overlapping_checks"
    : !candidate && !bench?.allow_uneven_split && Math.abs(diagnostic.length - holdout.length) > 1 ? "comparison_only" : null;
  // Include the effective concurrency in new plan identities. Previously saved
  // IDs that omitted it must remain addressable, including after a restart.
  const effectiveConcurrency = !reason && !candidate ? savedPlan?.concurrency ??
    (savedExp && handoffFor(savedExp, 1)?.concurrency) ?? requestedConcurrency ??
    deps.experiments.defaultEvalConcurrency() : requestedConcurrency;
  if (requestedConcurrency !== undefined && requestedConcurrency !== effectiveConcurrency) conflict();
  const concurrency = savedPlan ? savedPlan.concurrency : effectiveConcurrency;
  const tasks = !reason && harbor && bench ? await taskDigests(harbor, bench.case_ids, bench.cases) : undefined;
  const id = digest([auth.projectId, source.sourceId, query.cwd, query.range, target, excerpts.map(e => e.digest),
    name, bench?.content_sha256, tasks, diagnostic, holdout, runs, runtime, candidate,
    ...(!candidate ? [limit] : []),
    ...(!candidate && !legacyPlan && optimizer ? [optimizer.name, optimizer.version] : []),
    ...(concurrency !== undefined ? [concurrency] : [])]);
  const refs = excerpts.map(({ session_id, turn, digest: d }) => ({ session_id, turn, digest: d }));
  const plan: ProjectPlan = {
    id, ...(worktreeId ? { worktreeId } : {}), range: query.range,
    ...(concurrency !== undefined ? { concurrency } : {}),
    taskDigests: tasks, benchmarkDigest: bench?.content_sha256 ?? "", split, cwd: query.cwd,
    ...(!legacyPlan && optimizer ? {
      algorithm: optimizer.name,
      algorithmVersion: optimizer.version,
      requestedAlgorithm: savedPlan?.requestedAlgorithm ?? requestedAlgorithm,
    } : {}),
    target, ...(action === "save-plan" ? { excerptRefs: refs, excerpts: [] } : { excerpts }),
    runtime, limit, completed: 0, trials: [], comparison: candidate,
  };
  const preview = {
    plan_id: id, mode: reason ? "draft" : candidate ? "comparison" : "evolve",
    algorithm: candidate ? null : legacyPlan ? savedName : optimizer?.name ?? null,
    algorithm_version: candidate || legacyPlan ? null : optimizer?.version ?? null,
    target, before, candidate, excerpts, runtime, can_start: false, reason, execution: "external",
    benchmark_id: name, diagnostic: diagnostic.length, holdout: holdout.length,
    runs_per_case: runs, ...(concurrency !== undefined ? { concurrency } : {}),
    ...(!reason && !candidate && { ...budget, train_runs_per_case:runs, concurrency:effectiveConcurrency }),
    max_trials: reason ? 0 : limit, retry_trials: 0,
  };
  if (action === "plan" || action === "draft") return preview;
  if (reason || !bench ||
      (body.plan_id !== undefined && body.plan_id !== id) ||
      (!candidate && ((body.train_runs_per_case !== undefined && body.train_runs_per_case !== runs) ||
        (body.dynamic_trials !== undefined && body.dynamic_trials !== false) ||
        (body.trial_budget !== undefined && !isDeepStrictEqual(body.trial_budget, budget.trial_budget)))) ||
      (body.max_trials !== undefined && body.max_trials !== limit)) {
    conflict();
  }
  const expId = "exp_p_" + id;
  if (!deps.repo.getExperiment(expId)) {
    await deps.experiments.createExperiment(auth, {
      source_id: source.sourceId, benchmark_id: bench.benchmark_id,
      target_id: target.target_id, scope: target.scope, binding_id: version.binding_id,
      eval_environment: runtime.runner === "platform_mirror" ? "platform_mirror" : "target_harness",
      runtime: { provider: runtime.provider, model_id: runtime.model_id, thinking:runtime.thinking ?? "unresolved" },
      runs_per_case: runs,
      ...(optimizer ? { algorithm: optimizer.name } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
    }, plan);
  }
  return { ...preview, exp_id: expId, status: deps.repo.getExperiment(expId)?.status ?? "created" };
}

function current(ctx: Context, id: unknown, requireRun = true) {
  if (typeof id !== "string") invalid();
  const exp = ctx.deps.repo.getExperiment(id);
  if (!exp || exp.projectId !== ctx.auth.projectId || exp.sourceId !== ctx.source.sourceId ||
      (ctx.auth.agentId !== null && exp.agentId !== ctx.auth.agentId)) conflict();
  const plan = projectPlan(exp);
  const round = (exp.state as unknown as ExperimentState).rounds["1"];
  const run = ctx.deps.repo.listRoundRuns(id, 1)[0];
  if (!plan || !round || (requireRun && !run) || plan.cwd !== ctx.query.cwd) conflict();
  return { exp, plan, round, run };
}

function view(ctx: Context, id: string, review = false) {
  const { exp, plan, round, run } = current(ctx, id, false);
  const events = (run?.events ?? []) as RunEventRecord[];
  const task = handoffFor(exp, 1);
  const external = task && handoffReport(exp, task, ctx.deps.now(), false);
  const completed = external?.trial_progress.scored ?? events.filter(e => e.event === "case.completed").length * exp.runsPerCase;
  const write = ctx.auth.scopes.includes("project:publish") && ctx.auth.scopes.includes("project:preview");
  const rolledBack = !!plan.rolledBack || !!(external && round.write_receipt &&
    ctx.deps.repo.hasTargetRollback(exp, 1, round.write_receipt.restore_ref));
  const applied = !!round.write_receipt && !rolledBack;
  const canRollback = !!run && write && applied;
  const gate = plan.comparison ? null : round.gate_status ?? null;
  const blockers = round.target_proof_ref && !round.deployed
    ? ctx.deps.experiments.projectBlockers(exp) : [];
  const proofValid = !!round.target_proof_ref &&
    Date.parse(round.target_proof_ref.proof.expires_at) > ctx.deps.now().getTime();
  const canApply = !!run && write && gate === "approved" && proofValid && !round.deployed &&
    plan.recovery?.policy !== "observe" && !plan.rolledBack && run.status === "completed" &&
    completed === plan.completed && projectComplete(plan, exp.runsPerCase) &&
    (exp.gatePolicy === "holdout_mean_gt_3pp_v1" || !round.regressions?.length) && !blockers.length;
  const action = canApply ? "apply" : canRollback ? "rollback" : null;
  const stage = events.findLast(e => e.event === "stage.started")?.data;
  const expState = exp.state as unknown as ExperimentState;
  const archived = run ? expState.superseded?.[run.runId] : undefined;
  return {
    exp_id: id, plan_id: plan.id, run_id: run?.runId ?? null, benchmark_id: exp.benchmarkId, target: plan.target,
    runtime: plan.runtime, mode: plan.comparison ? "comparison" : "evolve",
    algorithm: plan.comparison ? null : plan.algorithm ?? expState.algorithm ?? "default",
    algorithm_version: plan.comparison ? null : plan.algorithmVersion ?? expState.algorithm_version ?? null,
    status: run?.status ?? external?.status ?? exp.status,
    stage: external?.stage ?? stage?.stage ?? null, attempt: stage?.attempt ?? null,
    pause_reason: run?.status === "paused" ? events.at(-1)?.data.reason : null,
    result: rolledBack ? "rolled_back" : exp.status, error: run?.error?.code ?? null, max_trials: plan.limit, completed,
    ...(external && { trial_progress: external.trial_progress }),
    runs_per_case: exp.runsPerCase, ...(plan.concurrency !== undefined ? { concurrency: plan.concurrency } : {}),
    gate, reasons: round.gate_reasons ?? [],
    ...(!run ? { can_start: false } : {}),
    ...verificationReport(plan, round, archived, exp.runsPerCase, review ? "review" : "scores"),
    ...(external && externalProjectScores(external, plan.split)),
    blockers, proof_issued: !!round.target_proof_ref, proof_valid: proofValid,
    applied, rolled_back: rolledBack, can_apply: canApply, can_rollback: canRollback,
    ...(review ? {
      confirm: action && digest([action, plan.id, plan.target, round.candidate_hash, round.write_receipt]),
    } : {}),
  };
}

const transitions = new WeakMap<ConsoleDeps["repo"], Map<string, Promise<void>>>();

async function serializeOperation<T>(ctx: Context, work: () => Promise<T>): Promise<T> {
  const { repo } = ctx.deps;
  const source = ctx.source.sourceId;
  const locks = transitions.get(repo) ?? new Map<string, Promise<void>>();
  transitions.set(repo, locks);
  const next = (locks.get(source) ?? Promise.resolve()).then(() => {
    const { auth } = ctx;
    ctx.checkSession?.();
    const token = repo.getToken(auth.token.tokenId);
    if (!token || token.revokedAt || (token.expiresAt !== null && !(Date.parse(token.expiresAt) > ctx.deps.now().getTime())) ||
        token.projectId !== auth.projectId || (token.agentId ?? null) !== auth.agentId ||
        !auth.scopes.every(scope => token.scopes.includes(scope))) {
      throw new ConsoleError(403, "permission_denied", "Reopen with current permissions.");
    }
    return work();
  });
  const tail = next.then(() => {}, () => {});
  locks.set(source, tail);
  try { return await next; }
  finally { if (locks.get(source) === tail) locks.delete(source); }
}

export async function projectOperation(ctx: Context, action: string, body: Body): Promise<Body> {
  const normalized = action === "save" || action === "save_plan" ? "save-plan" : action;
  if (normalized === "plan" || normalized === "draft") return prepare(ctx, normalized, body);
  if (["start", "pause", "resume", "cancel"].includes(normalized)) {
    throw new ConsoleError(410, "external_execution_required", "RSI execution belongs to the external Agent.");
  }
  if (normalized === "save-plan") {
    return serializeOperation(ctx, () => prepare(ctx, normalized, body));
  }
  const isView = normalized === "show" || normalized === "review";
  if (isView) {
    const { exp } = current(ctx, body.exp_id, false);
    return view(ctx, exp.expId, normalized === "review");
  }
  return serializeOperation(ctx, async () => {
    const { deps, auth, source } = ctx;
    const { exp, plan, round } = current(ctx, body.exp_id, true);
    const id = exp.expId;
    if (normalized === "apply" || normalized === "rollback") {
      await worktreeOf(ctx, plan.worktreeId);
      const review = view(ctx, id, true);
      if (!review.confirm || review.confirm !== body.confirm) conflict();
      if (normalized === "apply") {
        if (!review.can_apply || !round.candidate_hash) conflict();
        await deps.experiments.deployRound(auth, id, 1, { candidate_hash: round.candidate_hash });
      } else {
        const receipt = round.write_receipt;
        if (!review.can_rollback || !receipt) conflict();
        await rollbackTarget(deps, auth, source, {
          scope: plan.target.scope, bindingId: receipt.binding_id, restoreRef: receipt.restore_ref,
          expectedCurrent: receipt.applied_version, targetDigest: receipt.previous_version.digest,
          reason: "project_user_rollback", requestId: "rbk-" + plan.id,
        });
        await deps.experiments.markProjectRolledBack(exp);
      }
    } else invalid();
    return view(ctx, id, false);
  });
}
