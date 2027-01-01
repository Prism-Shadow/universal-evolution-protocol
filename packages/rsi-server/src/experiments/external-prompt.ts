import { configured, type AlgorithmConfig, type Reproduction } from "./reproduction.js";
import { ALGORITHM_CATALOG } from "./algorithms.js";

const harnessNames = new Map([
  ["codex", "Codex CLI"], ["claude_code", "Claude Code"], ["opencode", "OpenCode"], ["penguin", "PenguinHarness"], ["pi", "Pi"],
]);

// Display labels only. The authorized inputs retain the exact IDs, versions and digests.
export function externalPrompt(plan: {
  handoff_id: string;
  harness: string; scope: string; target_id: string; skill_name?: string;
  reproduction?: Reproduction; algorithm_config?: AlgorithmConfig;
  executor_concurrency?: number;
  default_schedule?: import("./evaluator-profile.js").DefaultSchedule;
  dynamic_trials?: boolean;
  max_trials?: number;
  trial_budget?: {estimated_train:number;estimated_test:number;max_train:number;max_test:number};
  student: string; thinking: string; benchmark_id: string; algorithm: unknown;
  concurrency?: number; seed_evidence?: readonly unknown[];
  training: number; test: number; train_runs_per_case: number; runs_per_case: number;
}) {
  const harness = harnessNames.get(plan.harness) ?? plan.harness;
  const model = plan.student === "deepseek-flash" ? "DeepSeek Flash" : plan.student;
  const target = plan.skill_name && plan.target_id === "skill:" + plan.skill_name ? plan.skill_name : plan.target_id;
  const scope = plan.scope === "default" ? "" : `（作用域 ${plan.scope}）`;
  const benchmark = plan.benchmark_id.replace(/^([a-z])([a-z]+)(\d+)$/, (_, first, rest, count) =>
    `${first.toUpperCase()}${rest} ${count}`);
  const name = String(plan.algorithm);
  const algorithm = Object.hasOwn(ALGORITHM_CATALOG, name)
    ? ALGORITHM_CATALOG[name as keyof typeof ALGORITHM_CATALOG].display_name : name;
  const policy = plan.reproduction ?? plan.algorithm_config;
  const budget = plan.trial_budget;
  const parameters = Object.entries(policy?.parameters ?? {}).map(([key, value]) => key + "=" + value);
  const stop = policy?.stop_condition === "first_improvement" ? "首次提分即停止" :
    policy?.stop_condition === "max_updates" ? "达到更新上限后停止" : "按算法约定提前停止";
  return [
    "请阅读 UEP Skill，并根据以下实验参数，负责本次 RSI 优化实验。",
    "",
    "实验参数",
    `- 实验编号　${plan.handoff_id}`,
    `- 被测 Agent　${harness} + ${model}（${configured(plan.thinking) ? plan.thinking : "思考强度待确认"}）`,
    `- 优化目标　${target}${scope}`,
    `- Benchmark　${benchmark}（${plan.training} 道训练，${plan.test} 道测试）`,
    `- RSI 算法　${algorithm}${plan.reproduction ? `（${plan.reproduction.adaptation}）` : ""}`,
    `- 重复次数　训练 ${plan.train_runs_per_case} 次，测试 ${plan.runs_per_case} 次`,
    `- 并发上限　${plan.concurrency ?? "按授权配置核实"}`,
    ...(plan.executor_concurrency ? [`- 执行器实际并发上限　${plan.executor_concurrency}`] : []),
    ...(plan.default_schedule ? [`- 默认流程　${plan.default_schedule.epochs} 个 Epoch，最多评测 ${plan.default_schedule.max_train_versions} 组训练版本（含原版和复测）`] : []),
    ...(policy ? [
      `- 算法实现　${policy.implementation} @ ${policy.implementation_version}${parameters.length ? "　" + parameters.join("、") : ""}`,
      `- 选版　最多更新 ${policy.max_updates} 次，训练总分严格提高才接纳，${stop}`,
      `- Teacher 会话　${policy.teacher_context === "isolated_per_experiment" ? "本实验复用一个独立会话" : "每次更新新建独立会话"}`,
    ] : []),
    ...(budget ? [`- 作答预算　预计训练 ${budget.estimated_train} 次、测试 ${budget.estimated_test} 次，最多训练 ${budget.max_train} 次、测试 ${budget.max_test} 次`] : []),
    ...(plan.dynamic_trials === false ? [`- 项目上限　总计最多 ${plan.max_trials} 次。训练只允许原版和一个候选，测试预算不可挪用。缺分只能复评原作答，追加作答须重新确认计划。`] : []),
    ...(plan.seed_evidence?.length ? [`- 历史训练证据　${plan.seed_evidence.length} 条摘要，${plan.reproduction ? "不传入独立优化会话" : "仅供优化时参考"}`] : []),
    "",
    "实验要求",
    "- 你是协调 Agent，在当前会话持续组织训练。核对授权和本地评测入口，获授权后领取一次，已领取时先查回执，禁止重复作答。预检受阻时上报。",
    "- 执行器负责调度 Student 作答和评分。独立 Teacher 仅用训练数据和脱敏训练轨迹优化 Skill，禁止使用测试数据。",
    plan.reproduction
      ? `- 按授权复现配置指定 Teacher 模型 ${plan.reproduction.teacher_model}、思考强度 ${plan.reproduction.teacher_thinking}，核对实测值并上报预检。`
      : "- Teacher 必须与接收任务的当前会话使用相同的服务商、模型和思考强度。委派前读取实际设置，显式指定并核对，无法确认时停止。",
    "- 按授权算法实现和停止条件生成、验证候选。每题重复次数与优化轮数分开计算。",
    (policy?.on_no_improvement === "skip_test" ? "- 用完更新次数仍未提分时冻结原版并直接完成，跳过测试。其余情况，" : "- ") +
      (plan.reproduction?.test_versions === "accepted"
        ? "冻结选版后，在相同条件下独立评测原版及所有接纳版本的完整测试集。"
        : "冻结最终版本后，在相同条件下分别用原版和冻结版独立评测完整测试集。"),
    "- 持续回传进度、版本、分数、Token、费用和耗时。未经用户确认不得写回。",
  ].join("\n");
}
