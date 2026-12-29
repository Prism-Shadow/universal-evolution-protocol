import { trialBudget, type EvaluationPlan } from "../project/evaluation.js";
import { trialCounts } from "../project/trial-ledger.js";

export function trialProgress(plan: EvaluationPlan, repeats: number, retry: boolean) {
  const budget = trialBudget(plan.split, repeats, retry);
  const counts = trialCounts(plan.trials ?? []);
  if (!Number.isSafeInteger(budget.max_trials) || budget.max_trials <= 0 ||
      budget.max_trials > plan.limit || counts.scored > budget.max_trials) return undefined;
  return { ...counts, planned: budget.max_trials, max_trials: plan.limit, retry_trials: budget.retry_trials };
}
