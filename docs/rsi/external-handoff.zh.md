# 第六步与第七步 · 交接、审阅和写回

参见[画布与执行 Agent 的 API 分工、报告和进度](./experiment-api.zh.md)。

外部 Agent 负责 RSI 优化，调度被测 Agent 做题，根据训练轨迹修改 Skill 副本并选版。UEP 绑定计划、接收进度并统计结果。题库、算法文件和独立评分器须在执行环境中可用。

**唯一执行方是外部 Agent。** L3 不加载模型、执行算法、调度任务或决定候选版本。工作台负责生成交接 Prompt，用户将其交给自己的 Agent。旧的内部启动、分阶段执行、恢复命令均已移除。旧记录可以查阅，尚未执行的旧计划需要重新创建交接。

## 绑定本地评测入口

工作台与执行机分离时，可在工作台主机的 `workbench-handoff.json` 同目录配置仅当前用户可读写的 `uep-evaluators.json`。自定义交接文件时使用该文件的目录。每个项目、来源和题库只配置一个入口。

```json
[{
  "project_id": "my-project", "source_id": "codex-local", "benchmark_id": "suite",
  "benchmark_digest": "<题库内容 SHA-256>", "path": "/opt/uep/evaluator",
  "sha256": "<入口文件 SHA-256>"
}]
```

入口文件由部署方提供，使用绝对路径，支持 `help`。领取后，UEP Skill 的 `inputs` 命令在本机校验路径和摘要，返回顶层 `local_evaluator`。匹配时返回 `status=matched` 和 `path`，配置冲突或摘要不一致时返回 `status=unavailable` 并停止派题。未配置匹配项时沿用原流程。入口路径不进入 Prompt 或服务端 API。

## 创建交接

如需固定模型、算法实现、执行环境和选版规则，参见[第六步复现联调](./reproduction.zh.md)。普通模式可省略 `reproduction`。

- 从 `GET /console/v1/session` 的 `features.external_algorithms` 选择算法，也可提供目录外的合法名称。目录只含元数据。`skillopt` 等名称用于选择 Teacher 执行的算法，第三步的目标 Skill 保持不变。Teacher 须核实实际安装的工具包和版本。
- 在已有的 `POST /console/v1/verifications` 画布请求中保留来源、目标、题库、`canvas_id`，采用以下字段。训练允许每题 1–50 次，测试允许每题 2–50 次，默认 3 次。答题模型优先从已连接的 Harness 获取，缺失时使用服务端的默认模型。可通过 `runtime` 显式指定。Teacher 由外部 Agent 提供，服务拒绝顶层 `teacher_model`。可省略 `execution`，默认且只接受 `external`。

```json
{
  "verification_mode": "evolve", "eval_environment": "target_harness",
  "execution": "external", "algorithm": "skillopt",
  "train_runs_per_case": 1, "runs_per_case": 3
}
```

工作台从所选来源的 `info.extensions.student_runtime` 获取模型，服务端默认值在 `features.experiment_runtime.student_model`。两者均缺失时，请用户确认 `runtime.model_id` 后提交。创建时返回 `409 student_unresolved` 表示尚未保存实验。实验列表和详情返回原始 `canvas_id`，从 CLI 同步实验时沿用该值。普通模式并发优先使用计划指定值，再使用服务端配置，默认 2。严格复现须显式指定并发。

下文路径相对 `/console/v1/experiments/{exp_id}/rounds/{round}`。用 `POST /plan` 预览计划，再用 `POST /handoff` 传相同的 `canvas_id`、`plan_id`、`execution` 和选定的并发数。用户授权后，由绑定的 UEP Skill 在本机执行 `status → claim → inputs`。30 分钟内领取，领取后最多可回传 24 小时，撤销或授权失效时停止。未完成的交接到期后，列表、详情和报告显示 `expired`，保留已上报的分数。已完成的结果仍可审阅。有 `trial_budget` 时，授权前核对[算法配置、预计和最大作答次数](./reproduction.zh.md#按算法配置优化流程)。未指定方法配置且执行端未声明默认预算时，按原版和一个候选估算。运行前须另行核对实际流程。

专用执行器可由运维在服务启动时设置 `RSI_EXTERNAL_EVALUATOR_PROFILE`（JSON）。用 `project_id`、`source_id`、`benchmark_id` 和 `benchmark_digest` 绑定题库。固定入口逐项匹配训练次数、测试次数和并发。`schedule="bounded"` 的入口按 `algorithm`、`implementations` 核对方法，将两种重复次数作为上限，用 `executor_concurrency` 展示授权和机器上限中的较小值，超出的任务分批运行。默认流程可用 `default_schedule` 声明 `epochs`、`estimated_train_versions` 和 `max_train_versions`。执行时仍要检查身份、资源和授权。

- 到期后，所有者用原 `canvas_id`、`plan_id` 和并发数重新提交 `POST /handoff`。新编号需重新授权、领取，原编号失效。已领取的实验沿用原候选、分数和冻结选择。完成后撤销返回 `409 handoff_inactive`。
- 交接创建后，使用同一控制台凭据读取题库时，`GET /console/v1/benchmarks/{id}` 保留分组信息，仅返回可见的题目，隐藏历史成绩，并标记 `holdout_locked: true`。直接读取受限单题返回 `403 holdout_locked`。同一凭据下所有涉及该题的交接均冻结或撤销后恢复。执行器应单独隔离本机题包和训练环境。

### 固定项目预算

专用项目的 `dynamic_trials=false` 表示固定预算。`max_trials` 等于 `trial_budget.max_train + trial_budget.max_test`。训练只允许登记一个候选，独立测试的份额保留给原版与冻结版本。具体次数见[核对项目评测次数](project-workbench.zh.md#核对项目评测次数)。Console 动态计划和严格复现按各自的授权配置执行。

## 取数和回传

专用项目中选定的对话轮次仅供本地预览和计划核对。保存时只保留引用，交接前重新校验所选内容。选中一个轮次不授予执行端读取整段会话的权限。下表中的 `seed_evidence` 仅用于明确选定训练会话的流程。

Prompt 在实验参数首行显示「实验编号」，对应本次交接的 `handoff_id`。UEP Skill 使用本机连接调用 `GET /console/v1/handoffs/{handoff_id}`，仅交接所有者持有 `experiment:run` 权限时可获取 `exp_id`、`round`、`plan_id` 和对应的 `handoff_id`。查询不会授权或启动实验。后续请求仍校验计划与交接的绑定，取数和回传均需携带 `plan_id` 和 `handoff_id`。

| 请求 | 用途 |
| --- | --- |
| `POST /handoff/skill/inputs` | 取基线文本、配置与训练题 ID。已选作训练证据的会话通过 `seed_evidence` 提供固定引用、记录数及最近 20 次工具调用的统计，不发送对话原文或工具输出。冻结后按计划取测试题 ID。跳过测试时不下发。 |
| `POST /handoff/skill/report` | 每次在 `report` 字段提交一个下表中的对象。CLI 使用 `--action report --report-file PATH`，文件只写该对象。 |

批量派题时，在 `inputs` 请求中附加 `"evaluation":{"split":"train","side":"candidate","candidate_id":"V2"}`。通过预检、阶段和版本校验后，`inputs.evaluation` 返回该组的 `skill_text`、`case_ids`、`repetitions` 及 `recorded[]`（题号、重复序号、可选试次 ID、是否已计分）。省略 `evaluation` 时返回原有输入。查询不会启动任务。由[外部批量评测工具](../../examples/external-evaluator/README.md)控制并发、调用执行器与评分器并统一登记 `trials`。工作台继续展示登记进度。

| 顺序 | 对象示例 |
| --- | --- |
| 环境准备 | `{"kind":"progress","phase":"preparing"}`。派题和生成候选见[阶段与进度](experiment-api.zh.md#阶段与进度) |
| 原版训练 | `{"kind":"trials","split":"train","side":"baseline","trials":[{"case_id":"A","repeat":1,"score":81,"passed":true}]}` |
| 登记候选 | `{"kind":"candidate","candidate_id":"V1","text":"完整候选文本"}`。固定项目只登记一个候选。允许多次更新的计划须遵守已授权的版本数。在候选训练上报中设置 `"side":"candidate","candidate_id":"V1"` |
| 冻结一次 | `{"kind":"freeze","side":"candidate","candidate_id":"V1"}`，保留原版用 `{"kind":"freeze","side":"baseline"}` |
| 独立测试 | 分别提交 `test` 的 `baseline` 和 `candidate`。后者代表冻结版本。仅在授权跳过且确认 `test_skipped_reason="no_training_improvement"` 时省略这一步。 |
| 完成 | `{"kind":"complete"}`，可附 `teacher` 实际配置与用量、`summary` 脱敏小结。见[完成上报及服务端计时](experiment-api.zh.md#完成上报) |

每次独立执行使用不同的 `trial_id`。每批最多 1000 条，`repeat` 从 1 开始，`score` 取 0–100。缺分时传 `null` 和 `error_reason`，所有约定的测试均需补齐才能完成。每个候选的 ID 和文本绑定，冻结后禁止改变版本或追加训练。相同阶段可原样重传，已计分记录不能覆盖。训练和选版不得使用测试反馈。

用 `recheck` 或工作台的 `GET /report` 读取 `external_report`。两版测试齐全并完成后，按 [RFC-0002](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 先取每遍整套题的均分，再计算跨遍均值和样本标准差。单遍标准差为 `null`。完整提供 `passed` 才统计通过率及 `pass@k`。外部上报始终标记为 `verified=false`，不签发评测通过证明。

## 第七步 · 用户审阅后应用

工作台读取同一轮的 `GET /report`。用 `external_report.before` 和 `candidate` 展示最终版本的 Diff，显示 `final_candidate_id` 及两版测试成绩，并提示用户成绩由外部 Agent 提交。保留 V0 时无须写回。历史验证字段 `can_apply`、`proof_valid` 仍为 `false`。

计划或服务端的诊断策略为 `observe` 时禁止写回。只有报告顶层返回 `manual_apply` 时才提供「确认写回」操作。需由交接所有者持有 `experiment:read`、`experiment:run`、`skills:deploy_approved`、`skills:override`，且计划未撤销、测试完整、已冻结有效变更、尚未应用。Adapter 必须支持发布、回滚及 `manual-skill/1`，创建交接时保存原始绑定和 Skill 包。旧交接和只读来源仍可查看。交接授权本身只允许领取、取数和上报。

用户明确同意后，原样将**审阅时**的 `manual_apply` 作为 `POST /deploy` 的请求体。不要自动用刷新后的值代替。

```json
{"candidate_hash":"<整包摘要>","manual_confirmation":"<本次审阅摘要>"}
```

- 手动确认与所有者、计划、绑定版本、冻结候选和逐次结果绑定。控制台权限与确认缺一不可。确认摘要只用于核对内容，不能代替用户认证。不要把所有者凭据交给 Teacher。
- 服务端只替换选定的 `SKILL.md` 或章节，其余文件保持不变。Adapter 校验人工批准签名和独立签发的一次性发布授权，在写锁内核对版本并备份。不会重跑评测或生成 `target-proof/1`。
- 上次写回结果未确定时，报告顶层返回 `pending_manual_apply`，含原 `request_id` 和两项确认值。用户确认恢复后原样提交至 `POST /deploy`。先核对原回执，仅在 Adapter 明确拒收过期请求后，原所有者才可续签重试。若原凭据已吊销或到期，同项目、同 Agent 且具备同等权限的新凭据仅可在原签名过期后核对该次写回。
- 成功返回 `gate_decision: "manual"`、`verified: false` 和 `write_receipt`。同一请求可原样重试。版本冲突时停止，重新审阅。已应用的报告包含 `applied` 和回执。
- 用户另行确认后，具有 `skills:rollback` 的调用方可使用现有 `POST /console/v1/sources/{source_id}/targets/rollback`，传入原作用域、回执的 `binding_id`、`restore_ref`，以及以 `applied_version` 为值的 `expected_current`。
