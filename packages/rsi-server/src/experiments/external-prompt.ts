import { ALGORITHM_CATALOG } from "./algorithms.js";

const harnessNames = new Map([
  ["codex", "Codex CLI"], ["claude_code", "Claude Code"], ["opencode", "OpenCode"], ["penguin", "PenguinHarness"],
]);

// Display labels only. The authorized inputs retain the exact IDs, versions and digests.
export function externalPrompt(plan: {
  handoff_id: string; exp_id: string; round: number; plan_id: string;
  harness: string; scope: string; target_id: string; skill_name?: string;
  student: string; thinking: string; benchmark_id: string; algorithm: unknown;
  concurrency?: number; seed_evidence?: readonly unknown[];
  training: number; test: number; train_runs_per_case: number; runs_per_case: number;
}) {
  const { exp_id, round, plan_id, handoff_id } = plan;
  const harness = harnessNames.get(plan.harness) ?? plan.harness;
  const model = plan.student === "deepseek-flash" ? "DeepSeek Flash" : plan.student;
  const target = plan.skill_name && plan.target_id === "skill:" + plan.skill_name ? plan.skill_name : plan.target_id;
  const scope = plan.scope === "default" ? "" : `（作用域 ${plan.scope}）`;
  const benchmark = plan.benchmark_id.replace(/^([a-z])([a-z]+)(\d+)$/, (_, first, rest, count) =>
    `${first.toUpperCase()}${rest} ${count}`);
  const name = String(plan.algorithm);
  const algorithm = Object.hasOwn(ALGORITHM_CATALOG, name)
    ? ALGORITHM_CATALOG[name as keyof typeof ALGORITHM_CATALOG].display_name : name;
  return [
    "请在当前会话担任 Teacher，使用 UEP Skill 领取已授权的实验，按以下计划执行 RSI。",
    "",
    "实验参数",
    `- 被测 Agent　${harness} + ${model}（${plan.thinking}）`,
    `- 优化目标　${target}${scope}`,
    `- Benchmark　${benchmark}（${plan.training} 道训练，${plan.test} 道测试）`,
    `- RSI 算法　${algorithm}`,
    `- 重复次数　训练 ${plan.train_runs_per_case} 次，测试 ${plan.runs_per_case} 次`,
    `- 并发上限　${plan.concurrency ?? "按授权配置核实"}`,
    ...(plan.seed_evidence?.length ? [`- 历史训练证据　${plan.seed_evidence.length} 条摘要，仅供 Teacher 参考`] : []),
    "",
    "执行步骤",
    "1. 让被测 Agent 用原版 Skill 跑训练集，记录成绩和 Trace。",
    "2. 仅用训练数据，按所选算法优化 Skill 副本、复评并冻结最终版本。可以保留原版。",
    "3. 在相同条件下，用原版和冻结版分别跑完整测试集，对比成绩和 Skill 改动。",
    "",
    "通过 UEP Skill 同步进度和结果，写回由用户确认。",
    "",
    JSON.stringify({ exp_id, round, plan_id, handoff_id }),
  ].join("\n");
}
