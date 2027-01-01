import { isDeepStrictEqual } from "node:util";
import { parseAlgorithmConfig } from "./reproduction.js";
import { ConsoleError } from "../http/console-auth.js";
import { MAX_EVAL_CONCURRENCY } from "./verification.js";

export type DefaultSchedule = {epochs:number; estimated_train_versions:number; max_train_versions:number};
type Limits = {executor_concurrency:number; default_schedule?:DefaultSchedule};

// Optional, operator-supplied settings for a dedicated evaluator.
// This is an early rejection only. It cannot authorize work or change a plan.
export function evaluatorGuard(raw = process.env.RSI_EXTERNAL_EVALUATOR_PROFILE) {
  if (raw === undefined) return;
  const invalid = new Error("Invalid RSI_EXTERNAL_EVALUATOR_PROFILE.");
  let profile;
  try { profile = JSON.parse(raw); } catch { throw invalid; }
  const valid = (n: unknown, min: number, max: number) => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
  if (!profile || ![profile.project_id, profile.source_id, profile.benchmark_id].every(
      v => typeof v === "string" && v.trim() && v === v.trim()) ||
      typeof profile.benchmark_digest !== "string" || !/^[0-9a-f]{64}$/.test(profile.benchmark_digest) ||
      !valid(profile.train_runs_per_case, 1, 50) || !valid(profile.runs_per_case, 2, 50) ||
      !valid(profile.concurrency, 1, MAX_EVAL_CONCURRENCY)) throw invalid;

  const dynamic = profile.schedule === "bounded";
  if (profile.schedule !== undefined && !dynamic) throw invalid;
  if (dynamic && (typeof profile.algorithm !== "string" || !profile.algorithm.trim() ||
      !Array.isArray(profile.implementations))) throw invalid;
  const schedule:DefaultSchedule | undefined = profile.default_schedule;
  if (schedule !== undefined && (!dynamic || !schedule || !valid(schedule.epochs,1,50) ||
      !valid(schedule.max_train_versions,2,1000) ||
      !valid(schedule.estimated_train_versions,2,schedule.max_train_versions) || Object.keys(schedule).length !== 3)) throw invalid;
  const implementations = dynamic ? profile.implementations.map(parseAlgorithmConfig) : [];
  const {train_runs_per_case: train, runs_per_case: test, concurrency} = profile;
  return (scope: {projectId: string; sourceId: string; benchmarkId: string; benchmarkContentSha256: string},
          plan: {train_runs_per_case?: unknown; runs_per_case?: unknown; concurrency?: unknown;
            algorithm?: unknown; reproduction?: unknown; algorithm_config?:unknown}):Limits | undefined => {
    if (profile.project_id !== scope.projectId || profile.source_id !== scope.sourceId ||
        profile.benchmark_id !== scope.benchmarkId) return;
    if (scope.benchmarkContentSha256 !== profile.benchmark_digest) {
      throw new ConsoleError(409, "benchmark_changed", "题库版本与专用评测器不一致，请重新核对题库。");
    }
    if (dynamic) {
      if (plan.algorithm !== profile.algorithm || plan.reproduction ||
          (plan.algorithm_config && !implementations.some((entry:unknown) => isDeepStrictEqual(entry,plan.algorithm_config)))) {
        throw new ConsoleError(409,"unsupported_capability","专用评测器不支持所选算法实现、参数或复现模式。");
      }
      if (!valid(plan.train_runs_per_case,1,train) || !valid(plan.runs_per_case,2,test) ||
          !valid(plan.concurrency,1,MAX_EVAL_CONCURRENCY)) {
        throw new ConsoleError(409,"unsupported_capability",`每题训练最多 ${train} 次，测试最多 ${test} 次。`);
      }
      return {executor_concurrency:Math.min(concurrency,Number(plan.concurrency)),
        ...(!plan.algorithm_config && schedule ? {default_schedule:schedule} : {})};
    }
    if (plan.algorithm_config) throw new ConsoleError(409,"unsupported_capability","此固定入口不支持自定义算法配置。");
    if (plan.train_runs_per_case !== train || plan.runs_per_case !== test || plan.concurrency !== concurrency) {
      throw new ConsoleError(409, "unsupported_capability",
        "这套题的专用评测器只支持每题训练 " + train + " 次、测试 " + test + " 次、并发 " + concurrency +
        "。请调整设置后重新生成任务说明。系统不会自动修改设置。");
    }
  };
}
