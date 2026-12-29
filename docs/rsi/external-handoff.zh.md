# 第六步 · 外部 Agent 执行 RSI

外部 Teacher 读取所选算法，用独立 Student 做题，根据训练轨迹修改 Skill 副本并选版。UEP 绑定计划、接收进度并统计结果。题库、算法文件和独立评分器须在执行环境中可用。保留原有内部执行方式，只有显式选择 `external` 才启用本流程。

## 创建交接

- 从 `GET /console/v1/session` 的 `features.external_algorithms` 选择具名算法。目录版本用于核对计划，Teacher 还需记录实际运行的版本。
- 在已有的 `POST /console/v1/verifications` 画布请求中保留来源、目标、题库、`canvas_id`，采用以下字段。训练允许每题 1–50 次，测试允许每题 2–50 次，默认 3 次。可传与运行环境匹配的 `student_model`，省略 `teacher_model`。

```json
{
  "verification_mode": "evolve", "eval_environment": "target_harness",
  "execution": "external", "algorithm": "skillopt",
  "train_runs_per_case": 1, "runs_per_case": 3
}
```

下文路径相对 `/console/v1/experiments/{exp_id}/rounds/{round}`。用 `POST /plan` 预览计划，再用 `POST /handoff` 传相同的 `canvas_id`、`plan_id`、`execution` 和选定的并发数。用户授权后，由绑定的 UEP Skill 在本机执行 `status → claim → inputs`。30 分钟内领取，领取后最多可回传 24 小时，撤销或授权失效时停止。此模式禁用内部 `start`。

## 取数和回传

两个动作均使用本轮交接授权，请求体均携带 `plan_id` 和 `handoff_id`。CLI 由绑定的 Skill 处理授权，提示词中只含计划引用。

| 请求 | 用途 |
| --- | --- |
| `POST /handoff/skill/inputs` | 取基线文本、配置与训练题 ID。冻结后再取测试题 ID。 |
| `POST /handoff/skill/report` | 每次在 `report` 字段提交一个下表中的对象。CLI 使用 `--action report --report-file PATH`，文件只写该对象。 |

| 顺序 | 对象示例 |
| --- | --- |
| 原版训练 | `{"kind":"trials","split":"train","side":"baseline","trials":[{"case_id":"A","repeat":1,"score":81,"passed":true}]}` |
| 有候选时提交并复评 | `{"kind":"candidate","text":"完整候选文本"}`，然后按上例提交 `train` 的 `candidate` 成绩 |
| 冻结一次 | `{"kind":"freeze","side":"candidate"}`，保留原版时填 `baseline` |
| 独立测试 | 分别提交 `test` 的 `baseline` 和 `candidate`。后者代表冻结版本，即使选回原版也要独立测量。 |
| 完成 | `{"kind":"complete"}` |

每批最多 1000 条，`repeat` 从 1 开始，`score` 取 0–100。缺分时传 `null` 和 `error_reason`，补齐后才能推进。相同阶段可原样重传，已计分记录不能覆盖。训练和选版不得使用测试反馈。

用 `recheck` 或工作台的 `GET /report` 读取 `external_report`。两版测试齐全并完成后，按 [RFC-0002](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 先取每遍整套题的均分，再计算跨遍均值和样本标准差。单遍标准差为 `null`。完整提供 `passed` 才统计通过率及 `pass@k`。外部上报只供审阅，`verified=false`，不签发写回凭证。
