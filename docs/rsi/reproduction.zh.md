# 第六步 · 外部 RSI 复现联调

工作台请求计划和 Prompt，外部 Agent 执行优化并上报。保留前五步选择的来源、目标、会话证据和题库。第七步仍按[人工审阅与写回](./external-handoff.zh.md)处理。

| 模式 | 创建请求 | 训练与选版 |
| --- | --- | --- |
| 普通 | 省略 `reproduction` | 按外部算法选版，无强制严格提分或预检上报。 |
| 严格复现 | 提供 `reproduction` | 先核对执行环境，再完整评测基线与每个候选。Agent 决定何时停止，UEP 校验已约定的严格提分规则。 |

## 1. 连接和模型

旧部署同时更新 Adapter、服务端、Penguin 代理与 UEP Skill。代理和执行 Skill 的进程使用相同的 `PENGUIN_RSI_HANDOFF_FILE` 绝对路径，重新生成交接并授权。用新实验编号执行 Skill 的 `status`，确认命中同一计划。请勿把连接文件或凭据放入 Prompt。

下文接口相对 `/console/v1`。`R` 表示 `/experiments/{exp_id}/rounds/{round}`。

- `GET /session` 检查 `features.execution="external"`、`features.reproduction.version=1`。算法目录见 `features.external_algorithms`，目录有名称不代表执行端已安装。
- `GET /sources/{source_id}/health` 在 `ok=true`、`mode="pull"` 时读 `info.extensions.student_runtime` 的 `model_id`、`provider`、`thinking` 和 `info.harness_version`。若提供 `info.extensions.codex_cell`，优先使用其 `model`、`version`。仅推送来源可能没有 `info`。
- UI 优先展示被测 Agent 的配置。`features.experiment_runtime.student_model` 是服务端默认值。未显式改选时让服务端解析，以计划的 `runtime` 为准。模型未配置或为 `external` 时生成交接返回 `409 student_unresolved`。普通模式缺少思考强度可提示「未配置」，严格模式需确认模型、思考强度和并发数。

## 2. 创建、导出与导入

`POST /verifications` 沿用画布请求。以下是**模拟增量字段**，省略已有画布、来源、目标、会话和题库字段。真实运行须核实版本、实现参数、执行环境和两项 SHA-256，不可直接使用示例值。Teacher 要求只放在 `reproduction` 内，每轮更新独立上下文。

```json
{
  "verification_mode": "evolve", "execution": "external", "eval_environment": "target_harness",
  "algorithm": "skillopt", "train_runs_per_case": 1, "runs_per_case": 3, "concurrency": 24,
  "runtime": {"provider": "demo", "model_id": "demo-student", "thinking": "medium"},
  "reproduction": {
    "schema_version": 1, "harness_version": "0.1.0",
    "teacher_model": "demo-teacher", "teacher_thinking": "high", "teacher_context": "isolated_per_update",
    "implementation": "demo-skillopt", "implementation_version": "1.0",
    "implementation_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "adaptation": "demo-office", "parameters": {"batch_size": 8},
    "executor": "demo-runner", "grader": "demo-grader",
    "environment_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "max_updates": 2, "selection": "strict_train_improvement", "test_versions": "final"
  }
}
```

1. 首次创建不填 `bindings`。用 `experiment.exp_id` 调 `POST R/plan`。导出时只保存计划（交接后也可从轮次报告获取）中的 `reproduction`，含服务端生成的 `bindings`。其中固定 Harness、Student 运行参数、Skill 和题库标识与摘要、划分摘要、算法及目录版本、重复次数和并发。`implementation_version` 是算法实现包的版本。
2. 导入时沿用新画布的资源选择，把完整预设作为 `reproduction` 传入，按 `bindings` 核对并恢复 `runtime`、`algorithm`、两种重复次数和 `concurrency`。重新创建并预览计划。`400 invalid_reproduction` 表示配置无效，`409 reproduction_mismatch` 表示绑定不一致。不要删除绑定绕过核对。
3. 用计划的 `plan_id`、原 `canvas_id` 和相同并发调用 `POST R/handoff`，再用 `plan_id`、`handoff_id` 调 `POST R/handoff/authorize`。Penguin 代理回执可带顶层 `service_binding`，`failed` 时先检查本机连接，`unknown` 或缺失时用 Skill 的 `status` 核对。

## 3. 执行端预检与上报

计划读 `preflight`，领取后分别读 `inputs.preflight` 和 `external_report.preflight`。计划阶段的示例为

```json
{"ready":false,"checks":{"service_binding":"unknown","student_model":"configured","teacher":"unknown","algorithm":"unknown","benchmark":"ready","executor":"unknown","grader":"unknown"}}
```

`unknown` 表示待执行端核对，`configured` 表示已有配置，`unresolved` 表示尚缺模型。`benchmark=ready` 只说明服务端已核对题库。**不能用计划阶段的 `ready=false` 拦截领取**。普通模式不要求提交预检。

严格模式下，Agent 领取并读取 `inputs` 后，实测被测 Agent、Teacher、算法包、题库、执行器和评分器。向 `POST R/handoff/skill/report` 提交 `report.kind="preflight"`、`report.executor_ready=true` 和 `report.grader_ready=true`。按实测结果填入 `report.observed`，结构须与 `inputs.reproduction` 一致，含 `bindings`。不可直接回显计划。全部匹配后 `ready=true`，`reported` 表示执行端自报一致，报告仍为 `verified=false`。

- 严格模式预检失败时可上报 `{"kind":"preflight","failed_checks":["algorithm","executor"]}`，对应项显示 `failed`。修复后再上报完整预检。失败期间不能登记成绩。
- 算法为 Skill 时，执行端可将 `UEP_ALGORITHM_DIR` 指向已授权的算法 Skill 目录（含 `SKILL.md`）。CLI 的 `inputs` 命令在顶层返回 `local_algorithm`，按 UEP Skill bundle v1 计算摘要，版本另查插件清单。执行环境的摘要取双方约定的不可变环境清单原始字节的 SHA-256，清单应涵盖镜像、依赖、执行器和评分器。GitHub Release 题包如有固定来源，核对 `inputs.benchmark_release` 中的 URL 与 ZIP 摘要。其他题库按原导入清单定位，迁移时需自行准备相同材料。

沿用[上报格式](./external-handoff.zh.md#取数和回传)，严格模式另有以下约束。

- 每条训练和测试记录带唯一 `trial_id` 和 `trace_filepath`。补齐 V0 训练后才可登记候选，例 `{"kind":"candidate","candidate_id":"V1","parent_id":"V0","text":"完整候选文本"}`。可选 `reason` 简述修改。每次更新基于当前已接纳版本，最多 `max_updates` 次，平分或退步保留父版本。
- Agent 显式 `freeze` 最后接纳的候选或保留 V0。冻结前无测试题 ID，冻结后重取 `inputs.test_case_ids` 和 `test_candidate_ids`。`final` 测 V0 和最终版，`accepted` 还测中间接纳版。候选成绩带 `candidate_id`。保留 V0 时也独立测两组，第二组用 `side="candidate"` 且省略 ID。
- 全部约定成绩齐全后提交 `complete`。`GET R/report` 读取 `external_report`。进度用 `trial_progress.scored/planned`，按实际候选数更新。`candidates[]` 含父版、训练成绩、`accepted` 和 `decision_reason`，未判定时不显示淘汰。最终 Diff 以冻结版本为准，完成后才显示测试成绩。

## 4. 模拟验收

- 同一预设重新导入应得到一致的 `bindings`。更换题库摘要或 Student 后应拒绝复现。执行端版本不符或未预检，上报训练应被拒绝。
- 30 训、50 测，训练一次、测试三次。V0、V1、V2 训练均分分别为 60、75、65 时，严格模式拒绝冻结 V2，允许冻结 V1。两种测试策略均计 390 次。若 V2 为 80，`final` 计 390 次，`accepted` 计 540 次。
- 冻结后追加训练、测试传第四次、漏测任一约定版本就完成均应失败。普通模式仍允许由算法自主选版，且不自动写回。
