# Harbor 基准集 RSI 最小闭环实验记录

本文档记录在 VPS 环境 `vps9.dev.qying.site` 基于 `rsi-office-bench-v1` 的 SQLite 子集完成的两组最小闭环实验。两组实验均采用 4 题规模，每题运行 2 次，`runs_per_case` 为 `2`。实验一验证门禁拦截与数据库留档分支 `gate_rejected`。实验二验证门禁放行、签名验签与磁盘文件替换分支 `deployed`。

架构设计见 [rsi-api-standalone-design.md](rsi-api-standalone-design.md)。组件验收记录见 [rsi-api-verification.md](rsi-api-verification.md)。

## 1. 验证范围

本次实验覆盖五个边界：

1. **Harbor 格式基准集导入与映射。** `uep-rsi benchmark import` 读取 Harbor 任务目录下的 `task.toml`、`instruction.md`、`environment/Dockerfile` 与 `tests/test.sh`，向 L3 `rsi-server` 写入冻结的 `benchmark_config.toml`、用例清单与 `.rsi/harbor.json` 路径映射。
2. **容器内免沙箱评测与轨迹采集。** `harbor run` 为每个 trial 启动独立 Docker 容器，容器内运行 `codex exec --dangerously-bypass-approvals-and-sandbox`，模型为 `deepseek-flash`，思考档位 `thinking` 设为 `"low"`。每次运行结束后，驱动将 `agent/trajectory.json` 转换为 AMSP 会话快照写入 `rsi_sessions` 与 `rsi_revisions`，并通过 `rsi_revision_pins` 锁定引用。
3. **两阶段盲诊断与候选改写。** `diagnose` 阶段仅接收诊断集 `diagnostic` 的题面、得分、工具调用摘要与判分日志，不接触参考答案与保留集 `holdout` 题目。`propose` 阶段根据故障簇 `clusters` 生成候选 `SKILL.md` 并写入 `rsi_target_versions`。
4. **门禁拦截与留档机制。** 当候选版本在保留集上未取得净提升，即 `delta.score <= 0` 时，`score_strict` 门禁判定 `rejected`，不签发 `VerificationProof`。调用 `/deploy` 接口返回 HTTP `422 verification_gate_failed`，磁盘上的基线 `SKILL.md` 保持不变，候选版本以 `rejected` 状态留存在数据库中。
5. **门禁放行、签名验签与原子替换。** 当候选版本在保留集上取得净提升，即 `delta.score > 0` 且 `regressions` 为空时，L3 签发 Ed25519 签名的 `VerificationProof`。调用 `/deploy` 后，L2 `rsi-adapter` 校验签名，先将原版 `SKILL.md` 备份至 `state/l2/backups/<backup_id>`，再原子写入新版 `SKILL.md`，并将版本状态更新为 `deployed`。

## 2. 选题策略与经典题目分析

`rsi-office-bench-v1` 全量包含 120 道任务，其中 SQL 类别共 26 道题，单次容器评测耗时约 2 至 3 分钟。为在最小算力开销内验证协议闭环与跨题泛化能力，每次实验仅挑选 4 道代表性 SQL 题目，其中诊断集 2 题、保留集 2 题，每题执行 2 次，单次实验共运行 16 个容器 trial。

### 2.1 经典题目职责划分

下表列出两组实验选用的 6 道不重复 SQL 题目及其实验角色：

| 任务 ID | 所属数据库 | 题目考察内容 | 基线 `v0` 表现 | 选入理由与实验角色 |
| --- | --- | --- | --- | --- |
| `spider2-local017` | `california_traffic_collision` | 统计特定道路条件下的年度事故排名变化 | `50` 至 `100` 分 | 实验一保留集天花板对照题。基线已具备高得分能力，用于构造保留集无净提升、`delta.score = 0` 的门禁拦截场景。 |
| `spider2-local018` | `california_traffic_collision` | 统计 2021 与 2011 年特定原因事故占比差值 | `100` 分 | 实验一保留集高分基准题。用于检验候选 Skill 修改后是否引发已有高分题目的分数回退 `regressions`。 |
| `spider2-local021` | `matches`, `ball_by_ball` | 汇总单场得分超过 50 分的击球手总分均值 | `50` 至 `100` 分 | 实验一诊断集波动题。用于观察模型在窗口聚合与子查询颗粒度上的偶发失误。 |
| `spider2-local007` | `batting` | 计算球员首个与末个出场日期的平均职业跨度 | 稳定 `0` 分 | 实验一诊断集题，实验二保留集零分锚点题。该题在年份相减与精确天数折算上存在口径歧义，基线稳定得 `0` 分，放入实验二保留集可作为无回退基准锚点。 |
| `spider2-local031` | `olist_orders` | 求 2016、2017、2018 中年度已送达订单量最低年份里的最高单月已送达订单量，输出单个标量数值 | 稳定 `0` 分 | 实验二诊断集病灶题。表中同时存在下单时间 `order_purchase_timestamp` 与送达时间 `order_delivered_customer_date`，基线误用下单时间算出 `265` 单而得 `0` 分，正确送达口径为 `205` 单。 |
| `spider2-local028` | `olist_orders` | 生成 2016、2017、2018 三年 1 至 12 月已送达订单量的月度透视表，输出 12 行 3 列表格 | 稳定 `0` 分 | 实验二保留集跨题泛化验证题。与 `local031` 问题形式和输出结构不同，但共享同一个时间戳口径陷阱，用于检验从 `local031` 归纳出的字段选择规则能否泛化到未见过的透视表任务。 |
| `spider2-local059` | `hardware_sales` | 按销售大区统计销量前三产品的平均销售额 | `0` 至 `50` 分 | 实验二诊断集同名列消歧题。表中同时存在代理键 `product_code` 与名称列 `product`，基线误按代理键分组导致排名变化，与 `local031` 共同促成字段语义匹配规范。 |

### 2.2 采用 `local031` 与 `local028` 配对验证泛化的原因

在最小规模的 RSI 实验中，如果保留集题目与诊断集题目毫无关联，仅凭 2 道诊断题总结的规则难以在保留集上产生确定性提分。反之，如果把同一道题同时放入诊断集和保留集，又会造成数据泄漏。

`spider2-local031` 与 `spider2-local028` 构成同源异构验证对：

1. **输出契约不同。** `local031` 要求先找年度订单量最小的年份，再返回该年份下最大月度订单量的单个整数 `205`。`local028` 要求返回 1 至 12 月在 2016、2017、2018 三年的 12 行交叉透视表。
2. **底层语义缺陷一致。** 在 `olist_orders` 表中，状态为 `delivered` 的订单共有 96,478 条。按 `order_purchase_timestamp` 统计，2016 年 10 月有 `265` 单。按 `order_delivered_customer_date` 统计，2016 年 10 月有 `205` 单。基线 `v0` 在两道题上均默认使用 `order_purchase_timestamp`，导致两题在基线下全部得 `0` 分。
3. **检验规则迁移而非答案背诵。** `diagnose` 和 `propose` 只读取 `local031`，不接触 `local028`。只有当 `propose` 在 `SKILL.md` 中写入通用的业务事件时间戳匹配规则，且容器内 Agent 在执行 `local028` 时遵循该规则，才能让 `local028` 在保留集上得分。

## 3. 实验环境与基线资产

### 3.1 运行拓扑

- **主机环境。** Debian 13 `Linux 6.12.118+deb13-cloud-amd64`、Docker Engine、Node.js `v24.24.0`、Codex CLI `0.177.3` 与 Harbor CLI `/home/chasen/rsi-exp/venv-harbor/bin/harbor`。
- **L3 服务端 `rsi-server`。** 监听 `http://127.0.0.1:7373`，状态目录为 `/home/chasen/rsi-exp/state/l3`，SQLite 数据库路径为 `/home/chasen/rsi-exp/state/l3/rsi.db`。
- **L2 适配器 `rsi-adapter`。** 监听 `http://127.0.0.1:7374`，状态目录为 `/home/chasen/rsi-exp/state/l2`，绑定源 `codex-local` 与 `/home/chasen/rsi-exp/codex-home`。
- **实验与评测模型。** OpenAI 兼容端点 `https://go.penguin.ooo/api/openai`，模型为 `deepseek-flash`，思考档位 `thinking` 为 `"low"`。

### 3.2 初始基线 Skill `v0`

实验开始前，`/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 的文件 SHA-256 为 `fa64adb9d9bac3c1717ecb3cb6338eff6c8c59a8f8745ede6d9c3830e0706542`，Bundle 摘要为 `32701477809fd687edecdab559efaa25dbaa4e3faba55a7d6880b217394f9da2`，初始内容如下：

```markdown
---
name: office-sql-analysis-v0
description: Answer a business question from a database with SQL.
---

# SQL analysis

1. Inspect the schema first: list the tables and columns before writing a query.
2. Write the query in CTEs so each step is easy to check.
3. Run the query and verify the output is non-empty and makes sense for the question.
4. Report the SQL you ran and the answer it produced.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

## 4. 实验一 `exp_VuGJkSFMpdPyqw` 门禁拦截与留档验证

### 4.1 实验配置与数据集切分

运行以下命令导入 4 题基准集 `office-sql-mini`：

```bash
node packages/rsi-stack/dist/bin.js benchmark import \
	/home/chasen/rsi-exp/repos/rsi-coding-benchmark/rsi-office-bench-v1 \
	--id office-sql-mini \
	--tasks spider2-local007,spider2-local017,spider2-local018,spider2-local021 \
	--runs 2 \
	--handoff-file /home/chasen/rsi-exp/state/handoff.json
```

创建实验 `exp_VuGJkSFMpdPyqw` 后，数据集切分如下：

- **诊断集 `diagnostic`。** `CASE-001-spider2-local007` 与 `CASE-004-spider2-local021`。
- **保留集 `holdout`。** `CASE-002-spider2-local017` 与 `CASE-003-spider2-local018`。

### 4.2 四阶段执行过程与结果

1. **Stage 1 `diagnose_eval`。** `CASE-001-spider2-local007` 两次运行均得 `0` 分。`CASE-004-spider2-local021` 两次运行得分为 `50` 与 `100`，单题均分 `75`。诊断集基线总均分为 `37.5`。
2. **Stage 2 `diagnose`。** 模型将失败原因归结为复杂分组聚合与空结果校验不足，生成故障簇 `cluster-r1-1`。
3. **Stage 3 `propose`。** 模型生成候选版本 `v1`，Bundle 摘要为 `b841b1f45ffed9f9468e5615037affc457a928295ce73586b59e6b9c2793a201`，增加了查询分步自检指令。
4. **Stage 4 `holdout_eval`。** 保留集基线 `v0` 在 `local017` 得 `50` 分，在 `local018` 得 `100` 分，保留集基线均分为 `75`。保留集候选 `v1` 在 `local017` 得 `50` 分，在 `local018` 得 `100` 分，保留集候选均分为 `75`。对比结果为 `delta.score = 0` 且 `regressions = []`。因 `score_strict` 要求 `delta.score > 0`，门禁裁决为 `rejected`，实验状态更新为 `gate_rejected`，未签发 `VerificationProof`。

### 4.3 部署拦截与数据库留存验证

对未通过门禁的 `exp_VuGJkSFMpdPyqw` 调用部署接口：

```bash
curl -i -X POST http://127.0.0.1:7373/console/v1/experiments/exp_VuGJkSFMpdPyqw/rounds/1/deploy \
	-H "Authorization: Bearer $TOKEN" \
	-H "Content-Type: application/json" \
	-d '{"candidate_hash":"b841b1f45ffed9f9468e5615037affc457a928295ce73586b59e6b9c2793a201"}'
```

核验结果如下：

- 接口返回 HTTP `422 Unprocessable Entity`，错误码为 `verification_gate_failed`，错误消息为 `"Round 1 has not passed the verification gate."`。
- `rsi_audit_log` 写入两条 `action = 'experiment.deploy'`、`result = 'denied'` 审计记录。
- `rsi_target_versions` 留存了 `version_num = 1`，即 `v1`，其 `status` 为 `'rejected'`，`baseline_score` 为 `75`，`candidate_score` 为 `75`，`delta_score` 为 `0`。
- 磁盘上的 `/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 保持 `v0` 原文未变。

## 5. 驱动层诊断证据与技能加载改进

在准备实验二的过程中，通过排查容器轨迹定位并修复了 `packages/rsi-server/src/experiments/drivers/harbor.ts` 中的两个问题：

1. **在 `tool_calls` 证据中保留命令与输出片段，对应提交 `ace35bd`。** 原 `buildAmspRecordsFromTrial` 仅将函数名 `"exec_command"` 推入 `toolCalls` 数组，`diagnoseDefects` 只能看到工具名，看不到 Agent 在容器内执行的具体 SQL 与数据库探查输出。新增 `formatToolCallSummary` 函数后，驱动提取 `call.arguments.cmd` 与 `obs.content` 的前 350 个字符拼接为 `"exec_command: <cmd> => <output>"`，并增加 `verifier/evaluation.log` 作为判分器日志回退源。
2. **注入 `developer_instructions` 确保容器内读取挂载的 Skill，对应提交 `7615de1`。** Codex CLI `0.177.3` 的系统提示 `<skills_instructions>` 仅列出技能文件名 `- office-sql-analysis-v0: (file: r0/office-sql-analysis-v0/SKILL.md)`，不展示 YAML frontmatter 中的 `description`。在 `thinking = "low"` 档位下，模型经常直接开始查表而跳过读取 `SKILL.md`。在 `harbor.ts` 生成 `job-config.json` 时，若当前评测挂载了目标 Skill，驱动在 `agents[0].kwargs.config.developer_instructions` 中写入 `"Before starting the task, always read and follow the skill instructions at /root/.agents/skills/<skillName>/SKILL.md."`。Harbor 将该字段与 `openai_base_url` 合并写入容器内 `$CODEX_HOME/config.toml`，使基线与候选的每次运行都在第一步执行 `cat /root/.agents/skills/office-sql-analysis-v0/SKILL.md`。

## 6. 实验二 `exp_97TA2fNtuqTojg` 门禁通过与正式替换落盘

### 6.1 实验配置与数据集切分

运行以下命令导入 4 题基准集 `office-sql-v2`：

```bash
node packages/rsi-stack/dist/bin.js benchmark import \
	/home/chasen/rsi-exp/repos/rsi-coding-benchmark/rsi-office-bench-v1 \
	--id office-sql-v2 \
	--tasks spider2-local007,spider2-local028,spider2-local031,spider2-local059 \
	--runs 2 \
	--handoff-file /home/chasen/rsi-exp/state/handoff.json
```

创建实验 `exp_97TA2fNtuqTojg` 并调用 `PATCH /console/v1/experiments/exp_97TA2fNtuqTojg/split` 配置切分：

- **诊断集 `diagnostic`。** `CASE-003-spider2-local031` 与 `CASE-004-spider2-local059`。
- **保留集 `holdout`。** `CASE-001-spider2-local007` 与 `CASE-002-spider2-local028`。

### 6.2 Stage 1 `diagnose_eval` 与 Stage 2 `diagnose` 详情

Stage 1 `run_in6fiq_p9f__gQ` 中，`CASE-003-spider2-local031` 与 `CASE-004-spider2-local059` 均得 `0` 分。在 `local031` 的容器轨迹中，Agent 在探表阶段同时打印了两种时间戳口径的月度计数：

```text
delivered orders by purchase month in 2016:
('2016-09', 1)
('2016-10', 265)
('2016-12', 1)

delivered orders by delivered month in 2016:
('2016-10', 205)
('2016-11', 58)
('2016-12', 4)
```

随后基线 Agent 选择 `order_purchase_timestamp` 写入 `/workspace/solution.sql`，输出 `265` 并被判 `0` 分。

Stage 2 `run_6v3kRSEjtg-jvg` 通过 `formatToolCallSummary` 捕获到上述对比证据，在不查看标准答案的前提下输出以下诊断结论：

```text
Both failures are semantic SQL mismatches rather than execution failures. In CASE-003 the agents consistently used purchase timestamps for delivered-order volume, despite finding a materially different result when bucketing by delivery timestamp. In CASE-004 the agents ranked products by product_code even though they observed that grouping by product name changes the top-selling products and therefore the final average.
```

### 6.3 Stage 3 `propose` 生成的候选 Skill `v2`

Stage 3 `run_SYgZGyjNBkKesQ` 基于上述病因生成候选版本 `v2`，Bundle 摘要为 `f25d0154cab25046bacc1868d4d7f6e30f75794cae5b8e6a6db8e125a2cbf743`。修改理由 `propose_rationale` 指出原版 Skill 未要求将题面动词与具体列语义对齐，导致模型默认选用主时间戳或代理主键。生成的 `SKILL.md` 全文如下：

```markdown
---
name: office-sql-analysis-v0
description: Answer a business question from a database with SQL.
---

# SQL analysis

## Steps

1. Inspect the schema: list tables, columns, and a few sample rows. Flag columns that look alike (multiple timestamps, code vs. name identifiers).
2. Parse the question literally. For each noun/verb that maps to data, name the exact column it refers to before writing SQL.
3. Write the query.
4. Check the result against the likely alternative interpretation, then run it and report.

## Resolving ambiguous columns

Date columns — match the event the question names, not the table's primary timestamp:

- "placed", "ordered", "purchased" → the purchase/created timestamp.
- "delivered", "delivery" → the delivery timestamp (e.g. `order_delivered_customer_date`). Delivered-order volume means counting orders by their delivery date, and undelivered orders (NULL delivery date) must be excluded.
- If multiple date columns exist, group by the one whose event matches the wording, and filter out rows where that column is NULL.

Identifier columns — match the entity the question names:

- "product name" / "product" in natural language → group by the human-readable name column (e.g. `p.product`), not the surrogate key.
- "product code", "SKU", "id" → group by the code column.
- Never silently fall back to the key column just because it is first or unique.

Ambiguity protocol: if two candidate columns could satisfy the question, compute the result both ways. If they disagree, re-read the wording and choose the one it names; state which interpretation you used.

## Final check

- Does the time column correspond to the event being counted?
- Does the grouping key correspond to the entity named in the question?
- Are NULLs (undelivered orders, unknown products) handled the way the wording implies?

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

### 6.4 Stage 4 `holdout_eval` 保留集对比与门禁签发

Stage 4 `run_Wu2nIskyYxWjQg` 在保留集 `CASE-001-spider2-local007` 与 `CASE-002-spider2-local028` 上对比评测基线 `v0` 与候选 `v2`：

| 保留集用例 | 基线 `v0` 得分 | 候选 `v2` 得分 | 净变化 `delta` | 关键行为差异 |
| --- | --- | --- | --- | --- |
| `CASE-001-spider2-local007` | `0`，两次均为 `0` | `0`，两次均为 `0` | `0`，无回退 | 基线与候选均稳定输出 `4.92`，未发生回退。 |
| `CASE-002-spider2-local028` | `0`，两次均为 `0` | `100`，两次均为 `100` | `+100` | 基线按 `order_purchase_timestamp` 聚合，2016 年 10 月为 `265`，得 `0` 分。候选第一步读取 `SKILL.md` 后改按 `order_delivered_customer_date` 聚合，2016 年 10 月为 `205`，两次运行均拿满分 `100`。 |
| **保留集总均分** | **`0`** | **`50`** | **`+50`** | 满足 `delta.score > 0` 且 `regressions = []`。 |

门禁判定 `gate_status = "approved"`，L3 自动签发 Ed25519 `VerificationProof`，其 `proof_sha256` 为 `"e9bf1717453f02acfd8efcd3cd6303ee4cfab392b312cc8d3ac7ec6f5128b01b"`，实验状态进入 `awaiting_deploy`。

### 6.5 部署落盘与备份验证

运行以下命令部署候选版本 `v2`：

```bash
curl -s -X POST http://127.0.0.1:7373/console/v1/experiments/exp_97TA2fNtuqTojg/rounds/1/deploy \
	-H "Authorization: Bearer $TOKEN" \
	-H "Content-Type: application/json" \
	-d '{"candidate_hash":"f25d0154cab25046bacc1868d4d7f6e30f75794cae5b8e6a6db8e125a2cbf743"}'
```

接口返回如下响应：

```json
{
  "push": {
    "backup_id": "bak_a0b937625f7e7c0987a3d985",
    "applied": ["office-sql-analysis-v0"],
    "skipped": [],
    "conflicts": [],
    "diffs": [
      {
        "name": "office-sql-analysis-v0",
        "added": [],
        "modified": ["SKILL.md"],
        "removed": []
      }
    ],
    "bundle_hashes": {
      "office-sql-analysis-v0": "f25d0154cab25046bacc1868d4d7f6e30f75794cae5b8e6a6db8e125a2cbf743"
    },
    "trust_state": "active"
  },
  "proof_sha256": "e9bf1717453f02acfd8efcd3cd6303ee4cfab392b312cc8d3ac7ec6f5128b01b",
  "gate_decision": "approved"
}
```

落盘核验结果如下：

- 原版 `v0` 已自动备份至 `/home/chasen/rsi-exp/state/l2/backups/bak_a0b937625f7e7c0987a3d985/office-sql-analysis-v0/SKILL.md`。
- 线上路径 `/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 文件 SHA-256 由 `fa64adb9d9bac3c1717ecb3cb6338eff6c8c59a8f8745ede6d9c3830e0706542` 更新为 `e8be9c55ea3dcebfe7143ed82419a41e25ae2c2e26a0128f140841ac0d306502`。

## 7. 数据库最终状态汇总

运行以下命令核验 `/home/chasen/rsi-exp/state/l3/rsi.db` 中的实验与版本账本：

```bash
node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/home/chasen/rsi-exp/state/l3/rsi.db");
console.log(db.prepare("SELECT exp_id, benchmark_id, status FROM rsi_experiments ORDER BY created_at").all());
console.log(db.prepare("SELECT version_num, version_tag, status, exp_id, baseline_score, candidate_score, delta_score, proof_sha256, restore_ref FROM rsi_target_versions ORDER BY version_num").all());
'
```

### 7.1 `rsi_experiments` 表

| `exp_id` | `benchmark_id` | `status` | `current_round` | 说明 |
| --- | --- | --- | --- | --- |
| `exp_VuGJkSFMpdPyqw` | `office-sql-mini` | `gate_rejected` | `1` | 保留集 `75` 对 `75`，`delta` 为 `0`，门禁拦截，未覆盖线上 Skill。 |
| `exp_97TA2fNtuqTojg` | `office-sql-v2` | `deployed` | `1` | 保留集 `0` 对 `50`，`delta` 为 `+50`，门禁放行并完成落盘替换。 |

### 7.2 `rsi_target_versions` 表

目标 `target_id` 为 `skill:office-sql-analysis-v0`：

| `version_num` | `version_tag` | `origin` | `status` | `exp_id` | `baseline_score` | `candidate_score` | `delta_score` | `proof_sha256` | `restore_ref` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `0` | `v0` | `harness_baseline` | `baseline` | `null` | `null` | `null` | `null` | `null` | `null` |
| `1` | `v1` | `rsi_experiment` | `rejected` | `exp_VuGJkSFMpdPyqw` | `75` | `75` | `0` | `null` | `null` |
| `2` | `v2` | `rsi_experiment` | `deployed` | `exp_97TA2fNtuqTojg` | `0` | `50` | `50` | `e9bf1717...` | `bak_a0b937625f7e7c0987a3d985` |
