import { createHash } from "node:crypto";
import type { ProjectExcerpt, ProjectQuery, SkillBundle } from "@prismshadow/rsi-protocol";
import type { ExperimentState, SideEvalOutput } from "../experiments/engine.js";
import type { RunEventRecord } from "../experiments/events.js";
import { diagnosticCase } from "../experiments/diagnostic-feedback.js";
import { ConsoleError, type ConsoleAuthContext } from "../http/console-auth.js";
import type { ConsoleDeps } from "../http/console-routes.js";
import { rollbackTarget } from "../http/rollback.js";
import type { RsiSourceRow } from "../store/types.js";
import { conflict, markdown, projectBundle, projectComplete, projectLosses, projectPlan, trialBudget, type ProjectPlan } from "./evaluation.js";
import type { ProjectLifetime } from "./lifecycle.js";
import { overlapsHoldout, taskDigests } from "./checks.js";
import { MAX_MODEL_RETRIES } from "./recovery.js";
import { trialCounts } from "./trial-ledger.js";
import { usageTotals } from "../experiments/usage.js";
import { projectStatistics } from "./statistics.js";

interface Context {
  deps: ConsoleDeps;
  auth: ConsoleAuthContext;
  source: RsiSourceRow;
  query: ProjectQuery;
  runtime: ProjectLifetime["runtime"];
}

type Body = Record<string, unknown>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function invalid(): never {
  throw new ConsoleError(400, "invalid_request", "Invalid project selection or action.");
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
  const { deps, auth, source, query, runtime } = ctx;
  const { targets } = await deps.adapterClient.projectCatalog(source, query);
  const target = targets.find(t => t.scope === body.scope && t.target_id === body.target_id);
  if (!target) conflict();
  if (body.version !== undefined) {
    const selected = body.version as Partial<typeof target.version> | null;
    if (selected?.digest !== target.version.digest || selected.generation !== target.version.generation ||
        selected.binding_id !== target.version.binding_id) conflict();
  }
  const live = await deps.adapterClient.pullTarget(source, { target_id: target.target_id, scope: target.scope });
  const version = live.binding_version;
  if (live.target.target_id !== target.target_id || live.target.scope !== target.scope ||
      version.digest !== target.version.digest || version.generation !== target.version.generation ||
      version.binding_id !== target.version.binding_id || live.asset.digest !== version.digest ||
      live.asset.format !== "skill-bundle/1") conflict();
  const bundle = live.asset.body as SkillBundle;
  const before = markdown(bundle);
  if (!before || bundle.content_sha256 !== version.digest) conflict();
  const candidate = body.candidate;
  if (candidate !== undefined) {
    if (typeof candidate !== "string" || !candidate.trim()) invalid();
    projectBundle(bundle, candidate);
  }
  const excerpts = await selected(ctx, body.excerpts ?? []);
  const runs = body.runs_per_case ?? 2;
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < 2 || runs > 50) invalid();
  const name = body.benchmark_id;
  if (name !== undefined && (typeof name !== "string" || !/^[\w.-]{1,128}$/.test(name) || name.startsWith("."))) invalid();
  const bench = name ? await deps.benchmarks.getBenchmarkDetail(auth.projectId, name) : undefined;
  const diagnostic = bench?.split.diagnostic ?? [];
  const holdout = bench?.split.holdout ?? [];
  const configured = deps.experiments.diagnosticPolicy();
  const requested = body.diagnostic_policy;
  if (requested !== undefined && requested !== "observe" && requested !== "auto") invalid();
  if (requested === "observe" && (candidate || configured === "require_improvement")) invalid();
  const policy = requested === "observe" ? "observe" : configured;
  const split = { diagnostic, holdout };
  const { max_trials: limit, retry_trials } = trialBudget(split, runs, !candidate);
  const harbor = bench && await deps.benchmarks.readHarborConfig(auth.projectId, bench.benchmark_id);
  const reason = action === "draft" ? "draft_only" : !diagnostic.length || !holdout.length ? "missing_checks"
    : !candidate && bench && overlapsHoldout(bench, excerpts.map(e => e.text)) ? "overlapping_checks"
    : !candidate && Math.abs(diagnostic.length - holdout.length) > 1 ? "comparison_only"
    : runtime.ready === false || !deps.experiments.stageAvailability().auto ? "missing_runner"
    : !!harbor !== (runtime.runner === "harbor") ? "runner_mismatch" : null;
  const tasks = !reason && harbor && bench ? await taskDigests(harbor, bench.case_ids, bench.cases) : undefined;
  const id = digest([auth.projectId, source.sourceId, query.cwd, query.range, target, excerpts.map(e => e.digest),
    name, bench?.content_sha256, tasks, diagnostic, holdout, runs, runtime, candidate,
    ...(!candidate ? [policy, limit] : [])]);
  const plan: ProjectPlan = {
    id, taskDigests: tasks, benchmarkDigest: bench?.content_sha256 ?? "", split, cwd: query.cwd,
    recovery: candidate ? undefined : { policy, attempts: [], retries: [] },
    target, excerpts, runtime, limit, completed: 0, trials: [], comparison: candidate,
  };
  if (action !== "start") {
    return {
      plan_id: id, mode: reason ? "draft" : candidate ? "comparison" : "evolve",
      target, before, candidate, excerpts, runtime, can_start: !reason, reason,
      benchmark_id: name, diagnostic: diagnostic.length, holdout: holdout.length,
      runs_per_case: runs, max_trials: reason ? 0 : limit, retry_trials: reason ? 0 : retry_trials,
      diagnostic_policy: plan.recovery?.policy,
      max_model_retries: !reason && plan.recovery ? MAX_MODEL_RETRIES : 0,
    };
  }
  if (reason || !bench || body.plan_id !== id || body.max_trials !== limit) conflict();
  const expId = "exp_p_" + id;
  if (!deps.repo.getExperiment(expId)) {
    await deps.experiments.createExperiment(auth, {
      source_id: source.sourceId, benchmark_id: bench.benchmark_id,
      target_id: target.target_id, scope: target.scope, binding_id: version.binding_id,
      eval_environment: runtime.runner === "harbor" ? "target_harness" : "platform_mirror",
      runtime: { provider: runtime.provider, model_id: runtime.model_id }, runs_per_case: runs,
    }, plan);
  }
  if (!deps.repo.listRoundRuns(expId, 1).length) {
    await deps.experiments.startStageRun(auth, expId, 1, "auto", "first_start");
  }
  return view(ctx, expId);
}

function scores(side?: SideEvalOutput) {
  if (!side) return null;
  return {
    score: side.metrics.score, tokens: side.metrics.tokens, excluded: side.data_coverage.excluded_sessions,
    tool_calls: side.case_scores.every(c => c.tool_calls !== undefined)
      ? side.case_scores.reduce((total, c) => total + c.tool_calls!, 0) : null,
    cases: side.case_scores.map(c => ({ case_id: c.case_id, score: c.score, runs: c.runs.map(r => r.score) })),
  };
}

/** Review exposes scores and opaque checks, never tool arguments, responses or raw verifier messages. */
function reviewEvidence(side: SideEvalOutput | undefined, version: "baseline" | "candidate") {
  return side?.case_scores.map(item => {
    const { case_id, statistics, trials } = diagnosticCase(item, version);
    return { case_id, statistics, trials: trials.map(({ ref, score, feedback, omitted_tools }) => ({
      ref, score, quality: feedback.quality, checks: feedback.checks, issues: feedback.issues, omitted_tools,
    })) };
  });
}

function current(ctx: Context, id: unknown) {
  if (typeof id !== "string") invalid();
  const exp = ctx.deps.repo.getExperiment(id);
  if (!exp || exp.projectId !== ctx.auth.projectId || exp.sourceId !== ctx.source.sourceId ||
      (ctx.auth.agentId !== null && exp.agentId !== ctx.auth.agentId)) conflict();
  const plan = projectPlan(exp);
  const round = (exp.state as unknown as ExperimentState).rounds["1"];
  const run = ctx.deps.repo.listRoundRuns(id, 1)[0];
  if (!plan || !round || !run || plan.cwd !== ctx.query.cwd) conflict();
  return { exp, plan, round, run };
}

function view(ctx: Context, id: string, review = false) {
  const { exp, plan, round, run } = current(ctx, id);
  const events = run.events as RunEventRecord[];
  const completed = events.filter(e => e.event === "case.completed").length * exp.runsPerCase;
  const write = ctx.auth.scopes.includes("project:publish") && ctx.auth.scopes.includes("project:preview");
  const applied = !!round.write_receipt && !plan.rolledBack;
  const canRollback = write && applied;
  const gate = plan.comparison ? null : round.gate_status ?? null;
  const blockers = round.target_proof_ref && !round.deployed
    ? ctx.deps.experiments.projectBlockers(exp) : [];
  const proofValid = !!round.target_proof_ref &&
    Date.parse(round.target_proof_ref.proof.expires_at) > ctx.deps.now().getTime();
  const canApply = write && gate === "approved" && proofValid && !round.deployed &&
    plan.recovery?.policy !== "observe" && !plan.rolledBack && run.status === "completed" &&
    completed === plan.completed && projectComplete(plan, exp.runsPerCase) &&
    !round.regressions?.length && !blockers.length;
  const action = canApply ? "apply" : canRollback ? "rollback" : null;
  const stage = events.findLast(e => e.event === "stage.started")?.data;
  const attempts = plan.recovery?.attempts ?? [];
  const selected = attempts.findIndex(a => a.candidate_hash === round.candidate_hash);
  const archived = (exp.state as unknown as ExperimentState).superseded?.[run.runId];
  return {
    exp_id: id, run_id: run.runId, benchmark_id: exp.benchmarkId, target: plan.target,
    runtime: plan.runtime, mode: plan.comparison ? "comparison" : "evolve",
    status: ctx.deps.experiments.isPausing(id) ? "pausing" : run.status,
    stage: stage?.stage ?? null, attempt: stage?.attempt ?? null,
    pause_reason: run.status === "paused" ? events.at(-1)?.data.reason : null,
    result: exp.status, error: run.error?.code ?? null, max_trials: plan.limit, completed,
    runs_per_case: exp.runsPerCase, gate, reasons: round.gate_reasons ?? [],
    statistics: projectStatistics(plan, round, archived, exp.runsPerCase, review),
    trial_counts: plan.trials ? trialCounts(plan.trials) : null,
    token_usage: {
      trials: plan.trials ? usageTotals(plan.trials) : null,
      grader: plan.trials ? usageTotals(plan.trials.flatMap(t =>
        t.grader_tokens === undefined ? [] : [{ tokens: t.grader_tokens }])) : null,
      model: plan.recovery?.calls ? usageTotals(plan.recovery.calls) : null,
    },
    evaluation_failure: plan.evaluationFailure && {
      reason: plan.evaluationFailure.reason, stop_requested: plan.evaluationFailure.stop_requested,
      exit_code: plan.evaluationFailure.exit_code,
    },
    diagnostic_policy: plan.recovery?.policy,
    retry_trials: trialBudget(plan.split, exp.runsPerCase, !!plan.recovery).retry_trials,
    retries: plan.recovery?.retries ?? [], max_model_retries: plan.recovery ? MAX_MODEL_RETRIES : 0,
    retry_exhausted: plan.recovery?.exhausted, selected_attempt: selected < 0 ? null : selected + 1,
    attempts: attempts.map((attempt, i) => {
      const saved = i === selected ? round : archived;
      return review && saved?.candidate_hash === attempt.candidate_hash
        ? { ...attempt, diagnosis: saved.diagnosis_summary, rationale: saved.propose_rationale,
            evidence: reviewEvidence(saved.diagnostic_candidate, "candidate"),
            ...(i !== selected ? { candidate: markdown(saved.candidate_bundle) } : {}) }
        : attempt;
    }),
    diagnostic: { baseline: scores(round.diagnostic_baseline), candidate: scores(round.diagnostic_candidate) },
    holdout: { baseline: scores(round.holdout_baseline), candidate: scores(round.holdout_candidate) },
    regressions: projectLosses(round, plan), blockers, proof_issued: !!round.target_proof_ref, proof_valid: proofValid,
    applied, rolled_back: !!plan.rolledBack, can_apply: canApply, can_rollback: canRollback,
    ...(review ? {
      before: markdown(round.base_bundle), candidate: markdown(round.candidate_bundle),
      trials: plan.trials, evaluation_failure_scope: plan.evaluationFailure,
      model_calls: plan.recovery?.calls,
      ...(plan.recovery ? {
        findings: round.clusters ?? [], other_findings: archived?.clusters,
        baseline_evidence: reviewEvidence(round.diagnostic_baseline, "baseline"),
      } : {}),
      confirm: action && digest([action, plan.id, plan.target, round.candidate_hash, round.write_receipt]),
    } : {}),
  };
}

export async function projectOperation(ctx: Context, action: string, body: Body): Promise<Body> {
  if (["plan", "draft", "start"].includes(action)) return prepare(ctx, action, body);
  const { deps, auth, source } = ctx;
  const { exp, plan, round } = current(ctx, body.exp_id);
  const id = exp.expId;
  if (action === "pause" || action === "resume" || action === "cancel") {
    if (action === "resume" && digest(ctx.runtime) !== digest(plan.runtime)) conflict();
    await deps.experiments.controlProject(auth, id, action);
  } else if (action === "apply" || action === "rollback") {
    const review = view(ctx, id, true);
    if (!review.confirm || review.confirm !== body.confirm) conflict();
    if (action === "apply") {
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
  } else if (action !== "show" && action !== "review") invalid();
  return view(ctx, id, action === "review");
}
