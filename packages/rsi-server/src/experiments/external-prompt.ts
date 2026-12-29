// Display only approved labels and identifiers. Skill text, task content and credentials stay local.
export function externalPrompt(plan: {
  handoff_id: string; canvas_id: string; exp_id: string; round: number; plan_id: string;
  harness: string; source_id: string; scope: string; target_id: string; digest: string;
  student: string; thinking: string; provider?: string; skill_name?: string;
  benchmark_id: string; benchmark_digest: string; split_digest: string;
  algorithm: unknown; algorithm_version?: unknown; gate_policy: string; concurrency?: number;
  seed_evidence?: readonly unknown[];
  training: number; test: number; train_runs_per_case: number; runs_per_case: number;
}) {
  const { exp_id, round, plan_id, handoff_id, canvas_id, source_id, digest, benchmark_digest,
    split_digest, student, algorithm, gate_policy } = plan;
  const skill = plan.skill_name ? `${plan.skill_name}（${plan.target_id}）` : plan.target_id;
  const model = plan.provider ? `${plan.provider} / ${student}` : student;
  const version = plan.algorithm_version && plan.algorithm_version !== "unversioned" ? `（目录版本 ${plan.algorithm_version}）` : "";
  return [
    "请读取已安装的 UEP Skill，在当前会话担任 Teacher，按以下计划执行 RSI。由你调度独立的 Student，向工作台回传进度和结果。",
    "",
    "实验参数",
    `- 被测 Harness　${plan.harness}（来源 ${source_id}）`,
    `- Student　${model}（${plan.thinking}）`,
    `- 优化目标　${skill}，作用域 ${plan.scope}`,
    `- Benchmark　${plan.benchmark_id}，训练 ${plan.training} 题，测试 ${plan.test} 题`,
    `- RSI 算法　${algorithm}${version}`,
    ...(plan.seed_evidence?.length ? [`- 历史训练证据　${plan.seed_evidence.length} 条，请从 inputs 读取已选会话的引用和统计摘要，仅供 Teacher 参考。`] : []),
    `- 每题每版　训练 ${plan.train_runs_per_case} 次，测试 ${plan.runs_per_case} 次。并发上限 ${plan.concurrency ?? "按授权配置核实"}`,
    "",
    "执行步骤",
    "1. 按 UEP Skill 的交接说明在工作台所在主机查 status。获授权后 claim 一次，用 inputs 核对计划、V0 和训练题 ID。读取所选算法的 Skill 或实现，记录实际版本。缺少算法、题包、隔离执行器或独立评分器时停下说明。",
    "2. 先用 V0 跑完训练集，收集逐题成绩及成功、失败的 Trace。每次独立答题，确认加载指定版本，隔离参考答案、评分脚本和历史成绩。",
    "3. 仅用训练数据优化副本。按所选算法迭代，决定候选数量、复评、停止和选版。逐一上报候选 ID 和完整目标文本，记录选版依据。允许保留 V0。",
    `4. 上报 freeze 锁定选版，再用 inputs 获取测试题 ID。V0 与冻结版在相同的 ${plan.test} 道题上各完整评测 ${plan.runs_per_case} 遍，固定 Student、工具、环境和评分条件。禁止根据测试反馈改版。`,
    "5. 全程每完成一批就用 report 上报。freeze 和 complete 是报告类型。两版测试齐全后上报 complete，用 recheck 核对回执。未同步须说明，授权失效即停。",
    "6. 按 RFC-0002 先算每遍整套测试的均分，再报告跨遍均值、样本标准差、通过率、提升与退化题数。留存版本、Diff、Trace、Token 和耗时。结果由用户审阅，禁止自行写回。",
    "",
    "交接标识与校验摘要",
    JSON.stringify({ exp_id, round, plan_id, handoff_id, canvas_id, source_id, digest, benchmark_digest,
      split_digest, student, algorithm, gate_policy }),
  ].join("\n");
}
