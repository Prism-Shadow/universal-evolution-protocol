import { createHmac, timingSafeEqual } from "node:crypto";
import type { Hono, MiddlewareHandler } from "hono";
import { readiness } from "../experiments/reproduction.js";
import { evaluationInputs, externalReport, skipTests, testCandidateIds } from "../experiments/external.js";
import { activeUntil, handoffFor, handoffReport, isExpired, requireActive, type Handoff } from "../experiments/handoff.js";
import { ConsoleError, type ConsoleEnv } from "./console-auth.js";
import type { ConsoleDeps } from "./console-routes.js";
import { projectRound } from "../project/console-round.js";
import { projectPlan, projectTrialBudget } from "../project/evaluation.js";
import { bearerToken } from "./gate.js";
import { readJsonObject } from "./shared.js";

const path = "/experiments/:expId/rounds/:round/handoff";
const terminal = (status?: string) => status === "completed" || status === "failed" ? status : undefined;
function fail(status: number, code: string, message: string): never { throw new ConsoleError(status, code, message); }

export function mountHandoff(app: Hono<ConsoleEnv>, deps: ConsoleDeps, owner: MiddlewareHandler<ConsoleEnv>) {
  const { repo, experiments, now } = deps;
  const capability = (h: Handoff) => createHmac("sha256", deps.masterKey)
    .update(JSON.stringify(["uep-handoff-v1", h.owner, h.exp_id, h.round, h.handoff_id, h.plan_id, h.expires_at])).digest("hex");
  const lookup = (id: string, round: number) => {
    const row = repo.getExperiment(id);
    const item = row && handoffFor(row, round);
    if (!item) fail(404, "not_found", "未找到交接。");
    return item;
  };
  const view = (item: Handoff) => {
    const { owner: _, external, ...fields } = item;
    const run = repo.getRunSummary(item.exp_id, item.round);
    if (!external || !item.handoff_skill) {
      // 旧交接仅提供定位和查单信息，不下发旧指令或补发启动权。
      return { exp_id: item.exp_id, round: item.round, plan_id: item.plan_id, handoff_id: item.handoff_id,
        canvas_id: item.canvas_id, expires_at: item.expires_at, read_only: true, status: run?.status ?? "expired", run_id: run?.run_id };
    }
    const time = now();
    const row = repo.getExperiment(item.exp_id)!;
    const report = handoffReport(row, item, time, true);
    const plan = projectPlan(row);
    const expires_at = activeUntil(item);
    return { ...fields, expires_at,
      ...(plan && {...projectTrialBudget(plan.split,row.runsPerCase),max_trials:plan.limit,
        diagnostic:plan.split.diagnostic.length,holdout:plan.split.holdout.length,
        train_runs_per_case:row.runsPerCase,runs_per_case:row.runsPerCase}),
      ...(report ? {external_report:report} : {}),
      status: terminal(report?.status) ?? run?.status ?? (isExpired(item, time, row) ? "expired" : item.status),
      run_id: run?.run_id };
  };
  app.get("/handoffs/:handoffId", owner, c => {
    const id = c.req.param("handoffId");
    const binding = /^[a-f0-9]{32}$/.test(id) && repo.findHandoffBinding(id, c.get("consoleAuth").token);
    if (!binding) fail(404, "not_found", "未找到交接。");
    c.header("Cache-Control", "no-store");
    return c.json(binding);
  });
  app.get(path, owner, async c => {
    const h = lookup(c.req.param("expId")!, Number(c.req.param("round")));
    if (h.owner !== c.get("consoleAuth").token.tokenId) fail(404, "not_found", "未找到交接。");
    const item = view(h);
    if (!item.run_id) return c.json(item);
    const { stage, gate, trial_progress } = await experiments.roundReport(c.get("consoleAuth"),h.exp_id,h.round);
    return c.json({ ...item, stage, gate, trial_progress });
  });
  for (const action of ["create", "authorize", "revoke", "access"] as const) {
    app.post(path + (action === "create" ? "" : "/" + action), owner, async c => {
      const id = c.req.param("expId")!;
      const round = Number(c.req.param("round"));
      const auth = c.get("consoleAuth");
      const input = await readJsonObject(c, fail);
      if (action === "access") {
        const h = lookup(id, round);
        if (h.owner !== auth.token.tokenId || h.handoff_id !== input.handoff_id || h.plan_id !== input.plan_id ||
            (h.status !== "authorized" && h.status !== "claimed")) fail(403, "permission_denied", "请先授权本次启动。");
        requireActive(h, now(), repo.getExperiment(id)!);
        c.header("Cache-Control", "no-store");
        return c.json({ ...view(h), capability: capability(h) });
      }
      const verifyProject = () => projectRound(deps, auth, id, round);
      return c.json(view(await experiments.updateHandoff(auth, id, round, action, input, verifyProject)));
    });
  }
  app.post(path + "/skill/:action", async c => {
    const action = c.req.param("action");
    const id = c.req.param("expId")!;
    const round = Number(c.req.param("round"));
    const initial = lookup(id, round);
    const supplied = bearerToken(c.req.header("authorization"));
    if (!supplied || !/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(capability(initial)))) {
      fail(403, "permission_denied", "交接身份未核实。");
    }
    const input = await readJsonObject(c, fail);
    // Read slots, budget and authorization together after the request body arrives.
    const row = repo.getExperiment(id);
    const h = row && handoffFor(row, round);
    if (!row || !h || h.handoff_id !== initial.handoff_id) fail(409, "handoff_inactive", "交接已失效。");
    requireActive(h, now(), row);
    const token = repo.getToken(h.owner);
    if (!token || token.revokedAt || (token.expiresAt && Date.parse(token.expiresAt) <= now().getTime()) ||
        !token.scopes.includes(deps.project ? "project:run" : "experiment:run")) fail(403, "permission_denied", "授权已失效。");
    if (input.handoff_id !== h.handoff_id || input.plan_id !== h.plan_id ||
        Object.keys(input).some(k => k !== "handoff_id" && k !== "plan_id" &&
          !(h.external && action === "report" && k === "report") &&
          !(h.external && action === "inputs" && k === "evaluation"))) fail(409, "plan_mismatch", "只能操作已确认的计划。");
    const executor = `skill:${h.handoff_id}`;
    const auth = { token, projectId: token.projectId, agentId: token.agentId ?? null, actor: executor, scopes: ["experiment:observe"] };
    if (h.external && (action === "inputs" || action === "report")) {
      if (h.status !== "claimed" || h.executor !== executor) fail(409, "claim_required", "请先领取交接。");
      const binding = { exp_id:id, round, plan_id:h.plan_id, handoff_id:h.handoff_id };
      c.header("Cache-Control", "no-store");
      if (action === "inputs") {
        const split = row.state.split as { diagnostic:string[]; holdout:string[] };
        return c.json({...binding, inputs:{...h.external.inputs, before:h.external.before,
          ...(input.evaluation !== undefined ? { evaluation: evaluationInputs(row, h.external, input.evaluation) } : {}),
          preflight: readiness(h.external.inputs.student, true, h.external.preflight), training_case_ids:split.diagnostic,
          ...(h.external.final_side ? {...(skipTests(h.external) ? {test_skipped_reason:"no_training_improvement"} : {test_case_ids:split.holdout}),test_candidate_ids:testCandidateIds(h.external), final_side:h.external.final_side,final_candidate_id:h.external.final_candidate_id} : {})}});
      }
      const report = await experiments.recordExternalReport(auth,id,round,h,input.report);
      return c.json({...binding, status:terminal(report.status) ?? h.status, external_report:report});
    }
    if (action !== "claim" && action !== "status" && action !== "recheck") {
      fail(403, "permission_denied", "Execution belongs to the external Agent.");
    }
    const claimed = action === "claim" && h.status !== "claimed"
      ? await experiments.updateHandoff(auth, id, round, "claim", { ...input, executor })
      : h;
    if (!claimed.external) fail(409, "handoff_inactive", "No external handoff.");
    const report = claimed.executor ? externalReport(row,claimed.external) : undefined;
    return c.json({ exp_id:id, round, plan_id:claimed.plan_id, handoff_id:claimed.handoff_id, execution:"external",
      status:terminal(report?.status) ?? claimed.status,
      ...(report ? {external_report:report} : {}) });
  });
}
