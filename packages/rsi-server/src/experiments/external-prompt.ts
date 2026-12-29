// This JSON identifies the authorized inputs. It contains no capability, task content or traces.
export function externalPrompt(plan: {
  handoff_id: string; exp_id: string; round: number; plan_id: string; algorithm: unknown;
  training: number; test: number; train_runs_per_case: number; runs_per_case: number;
}) {
  return [
    "你是本次 RSI 的外部 Teacher。请在自己的 Harness 中执行所选算法，使用独立 Student 答题。以下 JSON 仅标识计划，授权由用户单独确认。",
    JSON.stringify(plan),
    "1. 核对被测 Harness 和 Student、目标 Skill 及其摘要、Benchmark 和题目划分摘要、所选算法和版本。",
    `本轮算法为 ${plan.algorithm}。读取用户确认的算法文件，核对适用范围，记录实际的算法、Teacher、Student 和工具版本。缺少算法、题库、执行器或独立评分器时先报告缺口，禁止擅自替换。`,
    "2. 在已绑定工作台的受信任本机运行 UEP Skill 的命令。将 ACTION 替换为相应动作。",
    `node scripts/uep.mjs handoff ${plan.exp_id} ${plan.round} --plan-id ${plan.plan_id} --handoff-id ${plan.handoff_id} --action ACTION`,
    "先 status，获授权后在交接生成 30 分钟内 claim 一次，再用 inputs 读取原版 Skill 和训练题 ID。领取后最多可上报 24 小时。撤销或授权过期即停止。已有进度时先 recheck 核对已接收的记录。",
    `3. 在 ${plan.training} 道训练题范围内按所选算法优化 Skill 副本。训练评测每题每版 ${plan.train_runs_per_case} 次。你负责调度 Student、分析训练轨迹、生成候选和选版。训练轮次、候选数、是否复评和停止条件均由所选算法决定。estimated_trials 仅供估算。先核对实际开销，遵守授权预算及并发限制。`,
    "答题时确认实际加载指定 Skill。将 Student 与评分脚本、参考答案、历史成绩及其他任务隔离。若另获 Adapter eval:run 授权，可用 POST /v1/evaluations 评测并用 GET /v1/evaluations/{job_id} 查询。Harbor 题使用对应隔离执行器。",
    `4. 仅用训练数据选版。用 freeze 锁定最终版本后再用 inputs 取得测试题 ID。在相同的 ${plan.test} 道测试题上对原版和最终版各完整评测 ${plan.runs_per_case} 遍，固定 Student、参数和评分条件，每题每遍独立会话和环境。允许复用由独立评测器隔离预跑的原版成绩。测试反馈不得进入优化。`,
    "5. 过程中分批执行 --action report --report-file PATH，每个文件只写一个 JSON 对象。以下是格式示例，替换示例值并按实际工作上报。",
    '{"kind":"trials","split":"train","side":"baseline","trials":[{"case_id":"训练题ID","repeat":1,"score":85,"passed":true}]}',
    '{"kind":"candidate","candidate_id":"V1","text":"完整的候选 Skill 文本"}',
    '{"kind":"trials","split":"train","side":"candidate","candidate_id":"V1","trials":[{"case_id":"训练题ID","repeat":1,"score":89}]}',
    '{"kind":"freeze","side":"candidate","candidate_id":"V1"}',
    '{"kind":"trials","split":"test","side":"candidate","trials":[{"case_id":"测试题ID","repeat":1,"score":84}]}',
    '{"kind":"complete"}',
    "每版候选用不同的 candidate_id（如 V1、V2），先登记文本再关联该版训练成绩或选版。保留原版时 freeze 的 side 填 baseline 并省略 candidate_id。冻结后仅上报测试，分别用 baseline 表示原版、candidate 表示冻结版。两版测试齐全后再 complete。",
    "repeat 从 1 开始，score 取 0–100，缺分填 null 和 error_reason。按题库明确定义填写 passed。每次独立执行使用唯一 trial_id，逐题记录 duration_ms、n_input_tokens（含缓存）、n_cache_tokens、n_output_tokens、cost（美元）和 trace_filepath。",
    "6. 在独立目录留存配置、轨迹、版本、Diff、选版依据、优化开销和原始成绩。禁止上报密钥和私有答案，禁止自行写回。用 recheck 核对回执，回传失败标为未同步。按 RFC-0002 报告整套测试各遍均分的均值及样本标准差、提升和退化。若保留原版，差异仅反映重复测量波动。",
  ].join("\n");
}
