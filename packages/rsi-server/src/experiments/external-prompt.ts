import { ALGORITHM_CATALOG } from "./algorithms.js";

const harnessNames = new Map([
  ["codex", "Codex CLI"], ["claude_code", "Claude Code"], ["opencode", "OpenCode"], ["penguin", "PenguinHarness"],
]);

// Display labels only. The authorized inputs retain the exact IDs, versions and digests.
export function externalPrompt(plan: {
  handoff_id: string;
  harness: string; scope: string; target_id: string; skill_name?: string;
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
  return [
    "请阅读 UEP Skill，并根据以下实验参数，负责本次 RSI 优化实验。",
    "",
    "实验参数",
    `- 被测 Agent　${harness} + ${model}（${plan.thinking}）`,
    `- 优化目标　${target}${scope}`,
    `- Benchmark　${benchmark}（${plan.training} 道训练，${plan.test} 道测试）`,
    `- RSI 算法　${algorithm}`,
    `- 重复次数　训练 ${plan.train_runs_per_case} 次，测试 ${plan.runs_per_case} 次`,
    `- 并发上限　${plan.concurrency ?? "按授权配置核实"}`,
    ...(plan.seed_evidence?.length ? [`- 历史训练证据　${plan.seed_evidence.length} 条摘要，仅供优化时参考`] : []),
    "",
    "实验要求",
    "- 读取并遵循所选 RSI 算法，仅用训练数据优化目标 Skill。",
    "- 冻结最终版本后，在相同条件下分别用原版和冻结版评测完整测试集。",
    "- 通过 UEP Skill 同步进度、评测结果和 Skill 改动。保留原版，未经用户确认不得写回。",
    "",
    JSON.stringify({ handoff_id: plan.handoff_id }),
  ].join("\n");
}
