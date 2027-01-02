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

### 完成上报

向 `POST R/handoff/skill/report` 提交以下正文。示例数值仅展示格式。UEP Skill 的 `--report-file` 使用其中的 `report` 对象。旧请求 `{"kind":"complete"}` 仍有效。

```json
{
  "plan_id": "<plan_id>",
  "handoff_id": "<handoff_id>",
  "report": {
    "kind": "complete",
    "teacher": {
      "provider": "example", "model_id": "example-teacher", "thinking": "xhigh",
      "n_input_tokens": 1200, "n_cache_tokens": 200, "n_output_tokens": 210,
      "duration_ms": 9800, "cost": 0.03
    },
    "summary": "保留 V1 的输出格式检查，两遍独立测试均已完成。"
  }
}
```

| `external_report` 字段 | 来源与约束 |
| --- | --- |
| `started_at` | 服务端首次领取时间，UTC ISO 8601。续期和重新领取保留原值 |
| `completed_at`、`elapsed_ms` | 服务端首次接受完成上报的时间，以及从首次领取到完成的实际毫秒数。包括等待和暂停。旧记录缺少起点时耗时未知 |
| `teacher?` | 执行端上报。提供时必须含实际 `model_id`、`thinking`，可带 `provider`。严格模式校验与配方一致。多种模型或等级混用时省略，在本地按轮记录 |
| `teacher` 的五个用量字段 | 全部优化调用的合计，校验规则与单次成绩一致。统计不全的字段省略，回执以 `null` 表示，零值保留。费用单位美元，缓存已包含在输入内 |
| `summary?` | 执行端提供的脱敏单行纯文本，最多 512 字符。仅写选版理由和限制，禁止凭据、路径、题面、原始轨迹、HTML |

除开始时间外，上述字段只在完成后展示。原样重传保留首次回执，变更已确认的内容返回 409。画布通过 `GET R/report` 读取，执行端通过 `recheck` 核对。Student 用量仍取各组 `usage_by_attempt`，与 Teacher 分开列出。并发任务的累计时长与实际耗时分别展示。完整 Markdown 留在实验目录，画布以纯文本展示摘要。

## 阶段与进度

生成 Prompt 依次使用 `POST /console/v1/verifications`、`POST R/plan`、`POST R/handoff`。前两步绑定配置、核对 Skill、题库与历史证据。交接时重新核对版本和计划摘要，返回待授权的 Prompt。正常路径可直接使用创建回执，回执不明时才查询交接。生成期间显示当前操作，领取后开始实验计时。

上报阶段使用原有的 `POST R/handoff/skill/report`。上报方不能指定分数、百分比或时间。服务端返回的 `external_report.activity` 含最近一次报告的 `phase` 和时间 `at`，派题时另带分组和首批数量。它是阶段通知，不能证明任务持续运行。尚无更新时显示领取时间和等待时长。

| 上报方 | `report` 示例 | 含义 |
| --- | --- | --- |
| 协调 Agent | `{"kind":"progress","phase":"preparing"}` | 首次领取后开始检查环境，可早于严格预检 |
| 协调 Agent | `{"kind":"preflight","failed_checks":["executor"]}` | 普通和严格模式在首次派题前均可上报。返回 `activity.phase=blocked` 和 `preflight.checks.executor=failed`。交接保持已领取，计分不变 |
| 批量评测器 | `{"kind":"progress","phase":"dispatching","split":"train","side":"baseline","batch_size":2}` | 该组首次派发新作答前上报，候选需按 `inputs` 附带对应 ID。数量不能超过并发和未登记数 |
| 协调 Agent | `{"kind":"progress","phase":"optimizing"}` | 原版训练计分齐全后，冻结前，开始委派优化 |

阻塞项限于 `student_model`、`teacher`、`algorithm`、`benchmark`、`executor`、`grader`。恢复时上报 `preparing`，重新检查。严格模式仍须通过原有的完整预检。收到成绩、登记新候选或冻结版本后以新状态为准。已计分数只来自 `trials`。

以阶段为主，计分比例为辅。数据集、评测侧、版本、题号和重复序号共同确定一次计分。原版和候选即便内容相同也分开计。相同位置的重传或复评不重复计入。缺分时保留为待处理。

| 时点 | 建议显示 |
| --- | --- |
| 领取前 | 待授权、待领取或已过期 |
| 动态优化中 | 当前阶段与已计分次数，例如“原版训练 2/2，正在生成候选”。候选数还未定，预计总量单独标注 |
| 冻结后 | 显示“独立测试 4/8，累计计分 8/12（66%）” |
| 计分齐全 | 显示“已计分 12/12，等待完成确认” |
| 收到完成回执 | 实验完成 100%。失败、撤销和过期优先显示实际状态 |

当前 `trial_progress` 提供 `scored`、`planned` 和 `invalid`。冻结前 `planned` 可随候选和训练记录变化。冻结后按已确定的训练量与测试版本计算。计分百分比取 `floor(100 × scored / planned)`，分母未知或为零时仅显示阶段。若画布使用“实验进度”作为标题，收到完成回执前最多显示 99%。

普通模式下，候选训练首次派发或收到首条成绩时，按该版本完整训练量计入分母。四题示例中，起始 10 次包括原版训练 2 次和两组测试各 4 次。V1 开始训练时增加 2 次，共 12 次。重复派发通知不增加分母。严格模式按已登记的候选计算。

冻结原版时，`final_side=baseline`，测试分组 `candidate` 表示独立复测原版。此时差值表示复测波动。授权审阅通过 `before` 和 `candidates[].text` 比对历史版本，顶层 `candidate` 缺省。审阅不授予写回权限。

## 七步调用流程

表中工作台短路径以 `/console/v1` 开头。Adapter 的 `/v1` 使用独立授权。连接、审核与回滚由画布发起，交接授权只供本次实验执行。

| 步骤 | 用户操作和对应调用 |
| --- | --- |
| ① 连接 Agent | 打开面板，通过 `GET /session`、`GET /sources` 读取可选来源，选定后保存到画布 |
| ② 连接适配器 | 用户点击连接或检查，`GET /sources/{source_id}/health` 查看连接和扫描能力。需要采集 Hook 时，经单独确认后才使用 `POST /v1/hooks` 安装，`GET /v1/hooks` 查看状态 |
| ③ 选择优化目标 | 用 `POST /sources/{source_id}/targets/preview` 列出并预览 Skill。确认后向 `POST /sources/{source_id}/targets/import` 传 `backup=true`。返回的 `target.backup_path` 是服务器上 `SKILL.md` 的绝对路径，`target.backup_ref` 是版本标识 |
| ④ 选择历史对话 | 扫描时用 `GET /sessions?source_id={source_id}` 列出对话，`GET /sessions/{source_id}/{session_id}` 预览，确认后 `POST /sessions/materialize`。导入文件时直接在本地预览，确认后每个文件只调用一次 `POST /sessions/import` 上传用户请求，再按返回的版本核对内容 |
| ⑤ 选择题库 | 从对话生成或导入新题库都用 `POST /benchmarks/import`。已有题库用 `GET /benchmarks` 列出，`GET /benchmarks/{benchmark_id}` 核对版本和划分 |
| ⑥ 启动优化 | 上层创建计划与交接，用户发送 Prompt。下层领取、取数、评测、委派、登记候选、冻结和测试，再上报完成。上层查询进度和结果 |
| ⑦ 应用结果 | `GET R/report` 审阅测试分数、用量及 Diff，用户确认后 `POST R/deploy`。返回②复核连接和当前版本，必要时使用 `POST /sources/{source_id}/targets/rollback` |
