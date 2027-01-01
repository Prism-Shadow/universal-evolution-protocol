import { assertConsoleSourceAccess, ConsoleError, type ConsoleAuthContext } from '../http/console-auth.js';
import type { ConsoleDeps } from '../http/console-routes.js';
import { conflict, projectPlan } from './evaluation.js';
import { projectOperation } from './operations.js';

/** Console requests never supply a directory, selected turns, target or execution environment. */
export async function projectRound(deps: ConsoleDeps, auth: ConsoleAuthContext, id: string, round: number,
  input: Record<string, unknown> = {}) {
  const exp = deps.repo.getExperiment(id);
  if (!exp || exp.projectId !== auth.projectId || (auth.agentId !== null && auth.agentId !== exp.agentId)) {
    throw new ConsoleError(404, 'not_found', 'No such experiment.');
  }
  const plan = projectPlan(exp);
  const runtime = deps.project?.runtime ?? deps.projectRuntime;
  if (!plan || !runtime || round !== 1 || exp.currentRound !== 1 ||
      (deps.project && (exp.sourceId !== deps.project.binding.sourceId || exp.projectId !== deps.project.binding.projectId))) conflict();
  const source = deps.repo.getSource(exp.sourceId);
  assertConsoleSourceAccess(auth, source);
  if (!auth.scopes.includes('project:preview')) {
    throw new ConsoleError(403, 'permission_denied', 'Project access is required for this operation.');
  }
  const ctx = { deps, auth, source, runtime, query: { cwd: plan.cwd, range: plan.range ?? 'directory' as const } };
  if (input.candidate !== undefined && input.candidate !== plan.comparison) conflict();
  const refs = plan.excerptRefs ?? plan.excerpts;
  const body = {
    exp_id: id, algorithm: input.algorithm, scope: plan.target.scope, target_id: plan.target.target_id, version: plan.target.version,
    excerpts: refs.map(({ session_id, turn, digest }) => ({ session_id, turn, digest })),
    benchmark_id: exp.benchmarkId, runs_per_case: exp.runsPerCase, candidate: plan.comparison,
    concurrency: plan.concurrency,
  };
  const preview = await projectOperation(ctx, 'plan', body);
  if (preview.reason || preview.plan_id !== plan.id || preview.max_trials !== plan.limit) conflict();
  const { excerpts, ...details } = preview;
  return { ...details, excerpt_count: refs.length };
}
