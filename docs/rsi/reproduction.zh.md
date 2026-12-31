# 第六步 · 外部 RSI 复现联调

工作台请求计划和 Prompt，外部 Agent 执行优化并上报。保留前五步选择的来源、目标、会话证据和题库。第七步仍按[人工审阅与写回](./external-handoff.zh.md)处理。

| 模式 | 创建请求 | 训练与选版 |
| --- | --- | --- |
| 普通 | 省略 `reproduction` | 默认由算法选版。提供 `algorithm_config` 时，按授权的提分和停止规则验收。 |
| 严格复现 | 提供 `reproduction` | 先核对执行环境，再完整评测基线与每个候选。UEP 校验严格提分规则和约定的停止条件。 |

## 1. 连接和模型

旧部署同时更新 Adapter、服务端、Penguin 代理与 UEP Skill。代理和执行 Skill 的进程使用相同的 `PENGUIN_RSI_HANDOFF_FILE` 绝对路径，重新生成交接并授权。用新实验编号执行 Skill 的 `status`，确认命中同一计划。请勿把连接文件或凭据放入 Prompt。

下文接口相对 `/console/v1`。`R` 表示 `/experiments/{exp_id}/rounds/{round}`。

- `GET /session` 检查 `features.execution="external"`、`features.reproduction.version=1`。算法目录见 `features.external_algorithms`，目录有名称不代表执行端已安装。
- `GET /sources/{source_id}/health` 在 `ok=true`、`mode="pull"` 时读 `info.extensions.student_runtime` 的 `model_id`、`provider`、`thinking` 和 `info.harness_version`。若提供 `info.extensions.codex_cell`，优先使用其 `model`、`version`。仅推送来源可能没有 `info`。
- UI 优先展示被测 Agent 的配置。`features.experiment_runtime.student_model` 是服务端默认值。未显式改选时让服务端解析，以计划的 `runtime` 为准。模型未配置或为 `external` 时生成交接返回 `409 student_unresolved`。普通模式缺少思考强度可提示「未配置」，严格模式需确认模型、思考强度和并发数。

## 按算法配置优化流程

协调 Agent 负责核对授权、组织评测和回传结果。执行器调度 Student 独立作答并评分。独立 Teacher 只接收目标 Skill、算法和获准的脱敏训练材料。普通模式的 Teacher 与接收 Prompt 的会话使用同一服务商、模型和思考强度，委派前须核对实际配置。严格模式按授权的 `reproduction` 配置执行。

当 `GET /session` 返回 `features.algorithm_config.version=1` 时，可在 `POST /verifications` 中加入以下普通模式配置。严格模式将同名设置放入 `reproduction`，两种对象不可同时提交。已有交接沿用原计划。

```json
{
  "algorithm": "skillopt",
  "algorithm_config": {
    "implementation": "skillopt-office-single",
    "implementation_version": "1",
    "parameters": {"max_rules": 8},
    "max_updates": 2,
    "teacher_context": "isolated_per_experiment",
    "stop_condition": "first_improvement",
    "on_no_improvement": "skip_test"
  }
}
```

| 字段 | 约定 |
| --- | --- |
| `implementation`、`implementation_version` | 由执行端核对已安装的方法和版本。找不到就停止，禁止改跑默认流程。 |
| `parameters` | 最多 32 个数值或布尔参数。示例的八条规则由该算法检查。 |
| `max_updates` | 1–50 次。V0 是基线，每份淘汰的候选也占一次机会。 |
| `teacher_context` | `isolated_per_update` 每次新建独立会话。`isolated_per_experiment` 在同一实验中复用一个独立 Teacher，恢复时须能核实原会话。 |
| `stop_condition` | `first_improvement` 首次严格提分即停，`max_updates` 用完更新次数再停。严格模式省略时由算法决定是否提前停。 |
| `on_no_improvement` | `test_both` 保留 V0 仍独立测两组。`skip_test` 用完更新次数且从未提分时保留 V0，跳过测试。 |

示例先测完 V0，再登记 C1（`parent_id="V0"`）并测完全部训练重复。若 C1 未提分，把新增脱敏训练轨迹交给原 Teacher，仍从 V0 修订 C2。训练总分首次严格提高就冻结该候选并独立测试两版。两次均未提分时冻结 V0，核对 `test_skipped_reason="no_training_improvement"` 后上报 `complete`。此时不下发测试题，不显示测试分或分差。

计划中的 `trial_budget` 分开返回训练和测试的预计值（`estimated_train`、`estimated_test`）和上限（`max_train`、`max_test`）。总数对应 `estimated_trials` 和 `max_trials`，只计算 Student 作答。首次提分策略按第一份候选成功估计。并发只影响排队，独立测试按原版和冻结版分别计数。

| 示例 | 第一份提分（预计） | 第二份提分（最多） | 两份都未提分 |
| --- | --- | --- | --- |
| 2 道训练各 2 次，2 道测试各 3 次 | 8 训 + 12 测 = 20 | 12 训 + 12 测 = 24 | 12 训，跳过测试 |
| 30 道训练、50 道测试，各 3 次 | 180 训 + 300 测 = 480 | 270 训 + 300 测 = 570 | 270 训，跳过测试 |

## 2. 创建、导出与导入

`POST /verifications` 沿用画布请求。以下是**模拟增量字段**，省略已有画布、来源、目标、会话和题库字段。真实运行须核实版本、实现参数、执行环境和两项 SHA-256，不可直接使用示例值。严格模式在 `reproduction` 内指定 Teacher 模型和思考强度。示例选择每次更新新建独立会话，也可以改为 `isolated_per_experiment`。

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

### Office 80 可选预设

1. 在前五步选择 Codex CLI、备份 `office-v0` 并确认历史会话和 `office80-1229`（30 训、50 测）。不要用同题量的旧版题库替代。历史摘要留在协调端。
2. 第六步选 **SkillOpt**，在高级设置导入 [reproduction.json](../../examples/office80-skillopt/reproduction.json)。首次导入不含 `bindings`，核对 DeepSeek Flash（medium）、训练 1 次、测试 3 次，并发按机器余量设置，参考上限 24。预览后从工作台导出含当前资源绑定的配置供后续重用。
3. 将 [environment.json](../../examples/office80-skillopt/environment.json) 原样提供给执行端。它记录本例要求，包含题包文件清单、初始 Skill 和答题模板的摘要。它不包含镜像、题库、算法或凭据，也不能代替环境实测。题包清单的计算方法和两层提示词见 [UEP Skill](../../skills/uep/SKILL.md#optional-skillopt-adaptation-office-fast-v1)。执行端需按清单核对原始文件、工具版本、挂载和评分能力，记录本次实际镜像摘要。没有这些材料时报告缺项。
4. 将画布生成的 Prompt 交给可以调用指定优化模型的 Agent。打开新对话只预填文本。执行端需另备 Penguin `skillopt-rsi-toolkit` 0.2.19-rc.2，`UEP_ALGORITHM_DIR` 指向包含方法 `SKILL.md` 和四份参考文档的目录。复现配置不能安装算法或切换聊天模型。

`office-fast-v1` 代表最多两次独立快速更新，复用父版训练记录，关闭跨轮慢更新。每次针对全部训练题选版，冻结后才测 V0 和所有已接纳版本。若 V1 提分、V2 退步，共计 390 次计分。若两版都提分，共计 540 次。这个预设复用实验方法，不能保证相同增益。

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
- Agent 显式 `freeze` 最后接纳的候选或保留 V0。冻结前无测试题 ID，冻结后重取 `inputs.test_case_ids` 和 `test_candidate_ids`。`final` 测 V0 和最终版，`accepted` 还测中间接纳版。候选成绩带 `candidate_id`。默认保留 V0 时也独立测两组，第二组用 `side="candidate"` 且省略 ID。仅在授权 `skip_test` 且用完机会仍保留 V0 时，确认跳过原因后直接上报完成。
- 全部约定成绩齐全后提交 `complete`。`GET R/report` 读取 `external_report`。进度用 `trial_progress.scored/planned`，按实际候选数更新。`candidates[]` 含父版、训练成绩、`accepted` 和 `decision_reason`，未判定时不显示淘汰。最终 Diff 以冻结版本为准，完成后才显示测试成绩。

## 4. 答题证据

第六步继续使用短 Prompt 和实验编号。[UEP Skill](../../skills/uep/SKILL.md#external-rsi-handoff) 提供协调流程及 Teacher、Student 模板。外部执行器负责隔离、挂载、注入、读取观测与独立评分。工作台无需增加 Prompt 配置。

可在严格复现预设中声明 `reproduction.required_skill_access`。值为 `mounted` 时接受已挂载或有读取证据，值为 `read` 时只接受后者。两种设置都要求每条非空成绩（含 0 分）提供完整的六项证据。预检时把这个执行要求也纳入核对。没有声明时仍可省略证据，缺失按未确认统计。

下面是 `--report-file` 的模拟输入。摘要对应第 5 节示例中的 V0 文本和 Student 模板。实际执行时重新计算。

```json
{
  "kind":"trials", "split":"train", "side":"baseline",
  "trials":[{
    "case_id":"CASE-001-a", "repeat":1, "trial_id":"trial-1", "trace_filepath":"trial-1.json",
    "score":0, "passed":false, "duration_ms":25, "n_input_tokens":10, "n_cache_tokens":0, "n_output_tokens":1,
    "evidence":{
      "skill_access":"read", "model_id":"mock-student", "thinking":"medium", "harness_version":"1.0",
      "skill_text_sha256":"0113d535c5c4005e84b93d83e301aaca2ce56962b0339492d9e2d28decf9ff1b",
      "instruction_sha256":"a9223797b3261c4281d1c8eaa99e09be39a3870607f0aae55288419d88c4f47f"
    }
  }]
}
```

- `skill_text_sha256` 取本次挂载的目标文本原始 UTF-8 字节。V0 对应 `inputs.before`，候选对应登记的 `text`。完整 Skill 包的摘要另在预检中核对。挂载和读取均需文本摘要，读取还需本次成功读取的脱敏轨迹引用。
- `instruction_sha256` 取替换变量前的固定 Student 模板，示例使用 LF 换行且末尾无换行。所有版本及重复使用同一模板。仅在确认后上报运行时字段，无法观测时不要用计划值代填。
- 字段或摘要格式错误返回 `400 invalid_request`。版本、模型、指令模板冲突或未达到约定要求返回 `409 plan_mismatch`。拒收整批，先核对本地台账。未获评分可按 `score:null` 和 `error_reason` 报告，不计入证据统计。重传原批次不会重复计数。
- `external_report.skill_access` 仅汇总已计分项，三项互斥，合计等于 `trial_progress.scored`。旧服务可能省略汇总。仅在有数据时展示「有读取证据」「仅确认挂载」「未确认」。UEP 核对声明的一致性，不读取外部轨迹。读取过也不能证明已遵循，`verified` 仍为 `false`。写回仍需另行审阅与人工确认。

## 5. 模拟验收

在已安装依赖、构建过的仓库根目录运行以下命令。

```sh
pnpm --filter @prismshadow/rsi-server exec vitest run test/external-skill-flow.test.ts
```

[可运行示例](../../packages/rsi-server/test/external-skill-flow.test.ts) 使用临时回环服务、真实 CLI 和模拟的外部执行端。覆盖授权、算法缺失与恢复、训练、丢失回执后对账重传、错版拒收、登记候选、冻结、独立测试、完成和复查。每次答题使用新进程和临时目录。示例只用于协议联调，不运行真实 SkillOpt 或模型。生产环境仍须另行提供隔离执行器与评分器。

1 训 1 测，V0 和 V1 各训练一次、各测试两次。`recheck` 和工作台轮次报告有以下共同字段。

```json
{"external_report":{"status":"completed","verified":false,"final_candidate_id":"V1",
  "trial_progress":{"scored":6,"planned":6,"invalid":0},
  "skill_access":{"read":6,"mounted":0,"unconfirmed":0},
  "test":{"baseline":{"score_by_attempt":[0,0]},"candidate":{"score_by_attempt":[100,100]}}}}
```

### 其他回归场景

- 同一预设重新导入应得到一致的 `bindings`。更换题库摘要或 Student 后应拒绝复现。执行端版本不符或未预检，上报训练应被拒绝。
- 30 训、50 测，训练一次、测试三次。V0、V1、V2 训练均分分别为 60、75、65 时，严格模式拒绝冻结 V2，允许冻结 V1。两种测试策略均计 390 次。若 V2 为 80，`final` 计 390 次，`accepted` 计 540 次。
- 冻结后追加训练、测试传第四次、漏测任一约定版本就完成均应失败。未指定 `algorithm_config` 的普通模式仍允许由算法自主选版，且不自动写回。
