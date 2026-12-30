# RSI 实验 API 分工与进度

画布提交被测 Agent、目标 Skill、Benchmark 和 RSI 算法，获取冻结的 Skill、相对原版的差异和评测报告。执行 Agent 从同一份授权计划取数，组织训练、改版、选版和独立测试。两层按调用方划分，共用实验编号和成绩记录。

下文以 `R` 表示 `/console/v1/experiments/{exp_id}/rounds/{round}`。具体请求见[交接与写回](./external-handoff.zh.md)。

## 上层 · 画布

| 操作 | 现有 HTTP 接口 | 输入或输出 |
| --- | --- | --- |
| 创建 | `POST /console/v1/verifications` | 来源、Harness 和模型、Skill 版本、题库与划分、算法、重复次数和并发。返回实验 ID |
| 确认计划 | `POST R/plan` | 核对实际配置、预检和预计评测次数 |
| 交接 | `POST R/handoff`、`POST R/handoff/authorize` | 生成短 Prompt，按计划授权。宿主打开对话，用户发送 |
| 观察或撤销 | `GET R/handoff`、`POST R/handoff/revoke` | 查询交接状态和计分进度。撤销后停止接收新上报 |
| 查看成果 | `GET R/report` | 读取 `external_report` 的原版、冻结版本、训练和测试成绩、用量与访问证据 |
| 确认写回 | `POST R/deploy` | 用户核对原版和候选差异后单独授权，执行时校验当前版本 |

报告中以 `final_side` 和 `final_candidate_id` 为准。用 `before` 和 `candidate` 计算最终 Diff。保留原版时展示原版。测试反馈在完成前保持隔离。外部上报保留 `verified=false`。

## 下层 · 执行 Agent

| 顺序 | 调用方与入口 | 职责 |
| --- | --- | --- |
| 1 | UEP Skill 调用 `GET /console/v1/handoffs/{handoff_id}`、`POST R/handoff/access` | 解析编号，获取限定本轮的访问权 |
| 2 | 协调 Agent 经 Skill 调用 `POST R/handoff/skill/{action}` | 依次使用 `status`、`claim`、`inputs`，重连用 `recheck`。严格复现时先上报预检 |
| 3 | 评测器调用 `inputs` 并指定 `evaluation` | 按阶段、版本取得题号、重复次数、Skill 文本和已登记记录 |
| 4 | [批量评测器](../../examples/external-evaluator/README.md)的 `run`、`status`、`evidence` | 由执行端负责并发、隔离、评分、检查点和成绩登记。只向优化会话提供脱敏训练证据 |
| 5 | 协调 Agent 调用宿主的委派工具 | 普通模式按接收对话绑定优化模型。Penguin 使用 `penguin-teacher` 解析设置，再显式传给 `run_subagent`。严格复现按配方 |
| 6 | 协调 Agent 和评测器共用 `POST R/handoff/skill/report` | 协调者登记候选、冻结版本和确认完成。评测器上报逐次成绩。按计划完成原版和所有约定版本的独立测试 |

Adapter 的 `POST /v1/evaluations` 单次执行一道题。异步时用 `GET /v1/evaluations/{job_id}` 查询。Harbor 可由评测器直接调用原生执行与评分。Adapter 的 `GET /v1/traces/{session_id}` 需要单独的读取授权。批量实验按训练试次取证，交接授权不授予浏览全部历史会话的权限。

## 回传数据与 Markdown

| 条目 | 数据来源 | 汇总方式 |
| --- | --- | --- |
| 成绩 | `trials` 的 `split`、`side`、`candidate_id`、`case_id`、`repeat`、`trial_id`、`score`、`passed` | 每遍先取题均分，再计算跨遍均值和样本标准差。缺分传 `null` 和原因，零分正常计入 |
| 用量 | `n_input_tokens`、`n_cache_tokens`、`n_output_tokens`、`cost`、`duration_ms` | 按数据集、版本和重复序号汇总至 `usage_by_attempt`。缓存已含在输入内。费用以美元计，缺报保留 `null` |
| 证据 | `evidence`、`trace_filepath` | 统计读取、仅挂载和未确认次数。原始轨迹保留在受控执行端 |
| 版本 | `candidate`、`freeze` | 提交完整候选文本。严格复现另含父版和修改依据，按约定校验选择。冻结后禁止再改版 |
| 结论 | `complete`、`recheck` | 核对两侧成绩、分差和改善、退化、持平题数，确认完成状态 |

Agent 按版本在本地 `report.md` 记录配置、训练观察、修改依据、选版原因、异常和结论。以已确认的结构化回执生成数字表格。画布直接读取同一份结构化统计，无需解析 Markdown。

**待议扩展**。当前 `complete` 只接受 `kind`。如需在画布展示优化 Agent 的实际模型与用量、实验起止和脱敏小结，建议在现有上报中增加可选的完成摘要，由服务端校验后随报告返回。费用分开列出 Student 与优化 Agent，并保留币种和缺失状态。并发任务的时长之和是累计工作量，实验耗时按起止时间差计算。完整 Markdown 留在实验目录，画布只展示经过过滤的摘要。

## 进度显示建议

以阶段为主，计分比例为辅。数据集、评测侧、版本、题号和重复序号共同确定一次计分。原版和候选即便内容相同也分开计。相同位置的重传或复评不重复计入。缺分时保留为待处理。

| 时点 | 建议显示 |
| --- | --- |
| 领取前 | 待授权、待领取或已过期 |
| 动态优化中 | 当前阶段与已计分次数，例如“原版训练 2/2，正在生成候选”。候选数还未定，预计总量单独标注 |
| 冻结后 | 显示“独立测试 4/8，累计计分 8/12（66%）” |
| 计分齐全 | 显示“已计分 12/12，等待完成确认” |
| 收到完成回执 | 实验完成 100%。失败、撤销和过期优先显示实际状态 |

当前 `trial_progress` 提供 `scored`、`planned` 和 `invalid`。冻结前 `planned` 可随候选和训练记录变化。冻结后按已确定的训练量与测试版本计算。计分百分比取 `floor(100 × scored / planned)`，分母未知或为零时仅显示阶段。若画布使用“实验进度”作为标题，收到完成回执前最多显示 99%。

四题示例中，原版与 V1 各训练 2 题、每题 1 遍，共 4 次。冻结后两版各测试 2 题、每题 2 遍，共 8 次。合计 12 次，并发 2 不改变分母。若额外完整评测一个训练候选，最终只测试原版与冻结版，则合计 14 次。
