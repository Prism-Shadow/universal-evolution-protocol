# 外部批量评测

将已领取的一组实验输入分成独立试次，在一台可信执行机上调用已配置的 Student 执行器和独立评分器。外部 Agent 按算法登记候选、选版、冻结和完成。UEP 保存授权、计划和成绩。适用于 Node.js 24 的仓库检出版本。

## 运行

先按[交接说明](../../docs/rsi/external-handoff.zh.md)完成领取。严格模式还须通过实测预检。在绑定工作台的同机同账号运行工具。管理员用绝对路径预先配置执行环境，禁止从题包、候选文本或对话参数加载模块。

| 环境变量 | 内容 |
| --- | --- |
| `UEP_HANDOFF_FILE` | 可选。显式指定本机私有连接文件，省略时沿用 UEP Skill 的工作台绑定 |
| `UEP_EVALUATION_DIR` | 独占、持久、权限 0700 的本地数据目录，所有批次和续期使用同一目录 |
| `UEP_EVALUATOR_MODULE` | 预先安装的可信执行器模块，负责对接本地 Harbor 或已有 Adapter 和评分器 |

以下命令从仓库根目录运行。`H` 为第六步的实验编号。每次 `run` 运行到本批结束或遇到错误。运行中可在另一终端用 `status` 查询。

```sh
tool=examples/external-evaluator/evaluate.mjs
node "$tool" run "$H" train baseline
node "$tool" status "$H" train baseline
node "$tool" status "$H" train baseline | jq '.training[0]'
node "$tool" regrade "$H" train baseline
# 外部 Agent 已登记 V2 后
node "$tool" run "$H" train candidate V2
# 外部 Agent 已冻结 V2 后
node "$tool" run "$H" test baseline
node "$tool" run "$H" test candidate V2
```

若冻结 V0，最后一行省略 V2，仍需独立测两组。只有冻结计划明确允许的中间版本可加入测试。最后由 Agent 登记 `complete`。已过期的授权需先在原计划下重新授权和领取，用新编号继续。

- `total` 是计划次数，`queued` 等待派发，`running` 正在答题，`unresolved` 表示中断后作答结果待核对。累计 `answered` 含已交付产物，`graded` 有有效成绩，`missing` 缺分，`reported` 为已登记试次（含缺分）。累计值有重叠。
- 训练组可查该版本已登记的分数、用量和脱敏事件。事件只保留动作与状态。只将当前父版的训练材料交给 Teacher。测试组只返回计数。隐藏评分器、答案、原始日志及连接文件由执行端隔离，禁止把整份计划、执行机账号、题库或 Docker 控制权交给模型。
- 每批按计划并发上限分组，每组派发前重新核对授权，撤销后停止派发后续组。已在途的任务需执行器管理。画布统计已上报成绩，执行机上用 `status` 查实际队列。
- 同一计划只运行一个写入进程。不要再手工上报相同的试次。稳定 ID 绑定实验、轮次、计划、分组、版本、题号和重复序号。断点续跑使用同一条 `run`，缺分不会触发重新答题。评分异常记为 `null` 和 `grading_failed`，用 `regrade` 复评同一产物，保留原耗时、用量和试次 ID。原始异常由驱动私下保留。已登记记录与本地不符时停下核对。
- 数据目录按计划保存 SQLite 检查点，`traces/<trial_id>` 是对应试次的逻辑引用。保留检查点和原产物直到完成审阅。每个计划固定一台执行机，未提供跨机互斥、跨实验基线复用或独立认证，外部成绩仍为 `verified:false`。

## 执行器模块

按执行环境接入一次，可跨实验复用。模块导出异步 `prepare(inputs)`，核对本机题包、分组、运行时、指令、评分器和隔离能力，不匹配时抛错。返回以下对象。

| 成员 | 契约 |
| --- | --- |
| `identity` | 非空字符串，绑定执行环境和评分器的稳定摘要。各组及复评须完全一致 |
| `answer({case_id, repeat, trial_id, skill_text})` | 按试次 ID 去重，在独立环境注入该版本，返回不可变产物引用 `artifact` 和实际观测的 `evidence`、用量、耗时、训练 `trace`。不向 Student 传入评分器等私有内容 |
| `recover({case_id, repeat, trial_id})` | 可选。只找回同一试次的原始结果，返回与 answer 相同的对象。找不到时停止核对 |
| `grade({case_id, repeat, trial_id, artifact})` | 用原评分器独立判分，返回 0–100 的 `score` 及可选布尔值 `passed`。空值、非法分数或异常均记作缺分 |

试次证据格式见 [UEP Skill](../../skills/uep/SKILL.md)。训练轨迹事件格式为 `{action,status}`，动作取 `read_skill`、`read_input`、`tool`、`write_output`、`check_output`，状态取 `ok`、`error`、`timeout`，每次至多 256 条。完整证据由执行器私存。

[端到端用例](../../packages/rsi-server/test/external-skill-flow.test.ts)包含可运行的模拟模块及真实 Skill CLI 调用。[批次用例](../../packages/rsi-server/test/external-evaluator.test.ts)覆盖 30 训、50 测、各三次，模拟断点、丢失回执和原产物复评。

```sh
pnpm --dir packages/rsi-server exec vitest run test/external-evaluator.test.ts test/external-skill-flow.test.ts
```
