export interface UpdatePolicy {
  teacher_context: 'isolated_per_experiment' | 'isolated_per_update';
  max_updates: number;
  stop_condition: 'first_improvement' | 'max_updates';
  on_no_improvement: 'skip_test' | 'test_both';
}

export interface AlgorithmConfig extends UpdatePolicy {
  implementation: string;
  implementation_version: string;
  parameters: Record<string, number | boolean>;
}

export type AlgorithmForm = Omit<AlgorithmConfig, 'parameters'> & { parameters: string; custom?: true };
export type StrictPolicy = Partial<UpdatePolicy> & { teacher_model: string; teacher_thinking: string };

export interface BudgetReceipt {
  dynamic_trials?: boolean;
  diagnostic?: number;
  holdout?: number;
  runs_per_case?: number;
  train_runs_per_case?: number;
  executor_concurrency?: number;
  default_schedule?: {epochs:number; estimated_train_versions:number; max_train_versions:number};
  concurrency?: number;
  algorithm_config?: AlgorithmConfig;
  trial_budget?: { estimated_train: number; estimated_test: number; max_train: number; max_test: number };
  estimated_trials?: number;
  max_trials?: number;
}

export const officePreset: AlgorithmConfig = {
  implementation: 'skillopt-office-single', implementation_version: '1', parameters: {max_rules:8},
  max_updates: 2, teacher_context: 'isolated_per_experiment', stop_condition: 'first_improvement',
  on_no_improvement: 'skip_test',
};

const id = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9_.+-]{0,127}$/i.test(v) && !/^(?:sk-|gh[pousr]_|github_pat_|bearer|(?:external|unknown|default(-model)?|unconfigured|auto|unresolved|null|undefined)$)/i.test(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function isConfig(value: unknown): value is AlgorithmConfig {
  if (!object(value) || Object.keys(value).length !== 7 || !id(value.implementation) || !id(value.implementation_version) ||
      !count(value.max_updates) || value.max_updates < 1 || value.max_updates > 50 ||
      (value.teacher_context !== 'isolated_per_experiment' && value.teacher_context !== 'isolated_per_update') ||
      (value.stop_condition !== 'first_improvement' && value.stop_condition !== 'max_updates') ||
      (value.on_no_improvement !== 'skip_test' && value.on_no_improvement !== 'test_both')) return false;
  const p = value.parameters;
  return object(p) && Object.keys(p).length <= 32 && Object.entries(p).every(([key,v]) =>
    /^[a-z][a-z0-9_]{0,47}$/.test(key) && !/token_secret|api_key|password|credential/i.test(key) &&
    (typeof v === 'boolean' || Number.isFinite(v)));
}

export function toForm(config: AlgorithmConfig): AlgorithmForm {
  return {...config, parameters:JSON.stringify(config.parameters)};
}

export function readConfig(form?: AlgorithmForm) {
  if (!form || typeof form.parameters !== 'string') return;
  try {
    const {custom: _custom, parameters, ...fields} = form;
    const config = {...fields, parameters:JSON.parse(parameters)};
    if (isConfig(config)) return config;
  } catch { /* Keep incomplete input editable without sending it. */ }
}

export function validBudget(receipt: BudgetReceipt) {
  const b = receipt.trial_budget;
  const {runs_per_case:runs, train_runs_per_case:trainRuns, diagnostic, holdout} = receipt;
  return !!b && count(receipt.max_trials) && count(receipt.estimated_trials) &&
    count(b.estimated_train) && count(b.estimated_test) && count(b.max_train) && count(b.max_test) &&
    (receipt.dynamic_trials !== false || (b.max_train === b.estimated_train && b.max_test === b.estimated_test &&
      count(runs) && runs >= 2 && runs <= 50 && trainRuns === runs &&
      count(diagnostic) && diagnostic > 0 && b.max_train === 2 * diagnostic * runs &&
      count(holdout) && holdout > 0 && b.max_test === 2 * holdout * runs)) &&
    b.estimated_train <= b.max_train && b.estimated_test <= b.max_test &&
    b.estimated_train + b.estimated_test === receipt.estimated_trials && b.max_train + b.max_test === receipt.max_trials;
}

export function matchesConfig(request: AlgorithmConfig | undefined, receipt: BudgetReceipt) {
  const cfg = receipt.algorithm_config;
  if (!request) return cfg === undefined &&
    ((receipt.trial_budget === undefined && receipt.dynamic_trials !== false) || validBudget(receipt));
  return isConfig(cfg) && validBudget(receipt) &&
    Object.keys(request).every(key => key === 'parameters' || request[key as keyof AlgorithmConfig] === cfg[key as keyof AlgorithmConfig]) &&
    Object.keys(request.parameters).length === Object.keys(cfg.parameters).length &&
    Object.entries(request.parameters).every(([key,v]) => cfg.parameters[key] === v);
}

export function skippedTest(report?: {status?: string; test_skipped_reason?: string}) {
  return report?.status === 'completed' && report.test_skipped_reason === 'no_training_improvement';
}

export function reviewable(receipt: BudgetReceipt, recipe?: StrictPolicy) {
  if (receipt.algorithm_config && (recipe || !isConfig(receipt.algorithm_config))) return false;
  return (receipt.dynamic_trials !== false && !receipt.trial_budget && !receipt.algorithm_config && !recipe?.stop_condition && !recipe?.on_no_improvement)
    || validBudget(receipt);
}
