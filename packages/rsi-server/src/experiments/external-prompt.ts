// The JSON line contains public plan references, never credentials, task texts or traces.
export function externalPrompt(plan: {
  handoff_id: string; exp_id: string; round: number; plan_id: string; algorithm: unknown;
  training: number; test: number; train_runs_per_case: number; runs_per_case: number;
}) {
  return [
    "你是本次 RSI 的外部 Teacher。请亲自执行所选算法，用独立 Student 答题。以下 JSON 只标识已选配置，不授予权限。",
    JSON.stringify(plan),
    "1. 核对四项输入。harness 和 student 指定被测端，target_id 和 digest 指定基线 Skill，benchmark_id 和 split_digest 指定题库与划分，algorithm 指定优化算法。",
    `本轮选择 ${plan.algorithm}。读取用户确认的算法文件，核对版本和适用范围。algorithm_version 标识目录版本，另记实际算法、Teacher、Student 和工具版本。若缺少算法、题库或独立评分器，先说明缺口，不可擅自替换。`,
    "2. 在已绑定工作台的受信任本机，用 UEP Skill 的脚本调用下列命令。将 ACTION 替换为具体动作。",
    `node scripts/uep.mjs handoff ${plan.exp_id} ${plan.round} --plan-id ${plan.plan_id} --handoff-id ${plan.handoff_id} --action ACTION`,
    "先 status，获授权后在交接生成 30 分钟内 claim 一次，再 inputs 读取 V0 和训练题清单。领取后最多可上报 24 小时，撤销或原授权过期即停止。已有进度先 recheck，不重复运行。不要启动内部进化或写回。",
    "核对隔离执行器、评分与通过规则、实际加载的 Skill 和可改范围。先列出各阶段预计答题次数，遵守计划并发和预算。若已单独授权 Adapter 的 eval:run，可用 POST /v1/evaluations 逐题评测，异步任务用 GET /v1/evaluations/{job_id} 查询。Harbor 题使用对应隔离执行器。",
    `3. 用 V0 跑 ${plan.training} 道训练题，每题 ${plan.train_runs_per_case} 次。只用训练轨迹按所选算法诊断、修改 Skill 副本，提交一个候选并同条件复评。按算法选版，未接受则冻结 V0。`,
    `4. 冻结后再调用 inputs 取得测试题 ID。用同一套 ${plan.test} 道测试题对 V0 和 Final 各完整评测 ${plan.runs_per_case} 遍。固定 Student、参数和评分条件，每题每遍独立会话和环境。若独立评测器已隔离预跑 V0 测试，冻结后复用其成绩。`,
    "测试题、轨迹和分数不得影响训练或选版。由独立评测器评分，Student 只接收本题公开输入与指定 Skill，隔离评分脚本、答案及其他记录。",
    "5. 每批用 report --report-file PATH 发送一个 JSON 对象。按照训练基线、候选文本、候选训练、冻结、两版测试、完成的顺序上报。",
    '{"kind":"trials","split":"train","side":"baseline","trials":[{"case_id":"题目ID","repeat":1,"score":85,"passed":true}]}',
    '{"kind":"candidate","text":"完整的候选 Skill 文本"}',
    '{"kind":"freeze","side":"candidate"}',
    '{"kind":"complete"}',
    "示例值请替换。split 为 train 或 test，side 为 baseline 或 candidate。测试时 candidate 表示冻结的 Final。无修改可跳过候选并 freeze baseline。repeat 从 1 开始，score 取 0–100，缺分用 null 并填写 error_reason。只按题库明确定义填写 passed。",
    "在独立目录保存每批进度、版本摘要、Diff、选版理由和原始报告。逐题记录 trial_id、duration_ms、n_input_tokens（含缓存）、n_cache_tokens、n_output_tokens、cost（按 MMSP 目录价计美元）和 trace_filepath，另记优化开销。禁止上传密钥和私有答案。回传失败标为未同步。",
    "6. 用 recheck 核对结果。工作台按 RFC-0002 对整套测试各遍均分计算均值和样本标准差。报告提升、持平、退化和缺失。若 Final 等于 V0，差异仅代表重复测量波动。外部成绩不能直接授权写回。",
  ].join("\n");
}
