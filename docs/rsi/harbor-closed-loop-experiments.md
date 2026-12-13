# Harbor 基准集 RSI 闭环实验记录

本文档记录在 VPS 环境 `vps9.dev.qying.site` 基于 `rsi-office-bench-v1` 的 SQLite 子集完成的两组 Harbor 闭环实验。实验一（`exp_VuGJkSFMpdPyqw`，4 题）验证门禁拦截与数据库留档分支 `gate_rejected`。实验二（`exp_BEIqB-ZC7IYzCQ`，8 题分层随机训练集与盲抽保留集）在同步上游 `#11` 机制、删除全部领域先验提示并加入纯去泄漏约束后，验证跨库泛化能力、无回退验证与签发落盘分支 `deployed`。

架构设计见 [rsi-api-standalone-design.md](rsi-api-standalone-design.md)。组件验收记录见 [rsi-api-verification.md](rsi-api-verification.md)。

## 1. 验证范围

本次实验覆盖六个边界：

1. **Harbor 格式基准集导入与映射。** `uep-rsi benchmark import` 读取 Harbor 任务目录下的 `task.toml`、`instruction.md`、`environment/Dockerfile` 与 `tests/test.sh`，向 L3 `rsi-server` 写入冻结的 `benchmark_config.toml`、用例清单与 `.rsi/harbor.json` 路径映射。
2. **容器内免沙箱评测与轨迹采集。** `harbor run` 为每个 trial 启动独立 Docker 容器，容器内运行 `codex exec --dangerously-bypass-approvals-and-sandbox`，模型为 `deepseek-flash`，思考档位 `thinking` 设为 `"low"`。每次运行结束后，驱动将 `agent/trajectory.json` 转换为 AMSP 会话快照写入 `rsi_sessions` 与 `rsi_revisions`，并通过 `rsi_revision_pins` 锁定引用。
3. **无领域先验的纯抽象诊断与改写。** `diagnose` 阶段仅接收诊断集 `diagnostic` 的题面、得分、工具调用摘要与判分日志，不接触参考答案与保留集 `holdout` 题目。`DIAGNOSE_SYSTEM_PROMPT` 与 `PROPOSE_SKILL_SYSTEM_PROMPT` 不含任何 SQL 或特定任务规则暗示，同时禁止在诊断输出、`repairs` 与候选 `SKILL.md` 中出现具体标识符、字段名、文件名、领域实体名词或字面值。
4. **诊断集候选回归校验。** 根据上游 `#11` 机制，Stage 3 `propose` 生成候选 `SKILL.md` 后会在 `diagnostic` 集上立即执行一次候选评测，验证候选版本确实改善诊断集表现。
5. **门禁拦截与留档机制。** 当候选版本在保留集上未取得净提升，即 `delta.score <= 0` 时，`score_strict` 门禁判定 `rejected`，不签发 `VerificationProof`。调用 `/deploy` 接口返回 HTTP `422 verification_gate_failed`，磁盘上的基线 `SKILL.md` 保持不变，候选版本以 `rejected` 状态留存在数据库中。
6. **门禁放行、签名验签与原子替换。** 当候选版本在保留集上取得净提升，即 `delta.score > 0` 且 `regressions` 为空时，L3 签发 Ed25519 签名的 `VerificationProof`。调用 `/deploy` 后，L2 `rsi-adapter` 校验签名，先将原版 `SKILL.md` 备份至 `state/l2/backups/<backup_id>`，再原子写入新版 `SKILL.md`，并将版本状态更新为 `deployed`。

## 2. 选题策略与随机实验设计

`rsi-office-bench-v1` 全量包含 120 道任务，其中 SQL 类别共 26 道题（官方在 `selection/OFFICE_TRAIN_60.tsv` 与 `selection/OFFICE_TEST_60.tsv` 中划分为 13 道 `train` 与 13 道 `test`）。两轮实验采用不同的抽样策略：

1. **实验一（定向基准集，4 题）。** 从 SQL 子集挑选 `spider2-local007`、`spider2-local017`、`spider2-local018`、`spider2-local021`（每题 2 次，共 16 个 trial），用于观察高分基准下 `delta.score = 0` 的门禁拦截路径。
2. **实验二（`train` 分层抽样 + `test` 盲抽，8 题）。** 先前预实验显示，对全量 26 题做无分层随机抽样（`Random(42)` 取 6 题或 8 题）时，基线 `v0` 在抽中的 `train` 子集上全部得 `100` 分，无法产生可供诊断的失败样本。因此实验二在固定随机种子 `random.Random(42)` 下采用标准分层抽样设计，共 8 题、每题 2 次、四个评测阶段合计 32 个容器 trial：
   - **诊断集 `diagnostic`（从 `OFFICE_TRAIN_60.tsv` 按历史基线表现分层随机抽取 4 题）。** 从 5 道 `agent_reward = 0` 的 `train` 题中随机抽取 3 题，并从 8 道 `agent_reward = 1` 的 `train` 题中随机抽取 1 题，保证存在真实基线错误可供诊断同时保留回归锚点。
   - **保留集 `holdout`（从 `OFFICE_TEST_60.tsv` 全量 13 道 `test` 题无条件盲抽 4 题）。** 完全不参考任何先验得分或陷阱类型，纯随机抽取并保持与诊断集数据库零重合。

### 2.1 实验二题目分布与跨库隔离结构

| 所属切分 | 任务 ID | 抽样来源 | 所属数据库 | 题目考察内容 | 设计检验目标 |
| --- | --- | --- | --- | --- | --- |
| `diagnostic` | `spider2-local007` | `train` 失败池 | `baseball` 棒球统计 | 计算所有球员单段职业生涯的平均年数（按年、月、日分量分别取绝对值与舍入） | 诊断集时间分量与舍入顺序缺陷样本。 |
| `diagnostic` | `spider2-local022` | `train` 成功池 | `cricket` 板球比赛 | 检索在败方球队中单场得分不少于 100 分的球员名单 | 诊断集高分防回退锚点。 |
| `diagnostic` | `spider2-local025` | `train` 失败池 | `cricket` 板球比赛 | 统计每场比赛最高单局回合总分及对应投球手，并求各场均值 | 诊断集多表总体限定、并列消歧与输出粒度样本。 |
| `diagnostic` | `spider2-local059` | `train` 失败池 | `hardware_sales` 硬件销售 | 计算 2021 年各部门销量前三产品的平均销量 | 诊断集分组粒度和输出投影形态样本。 |
| `holdout` | `spider2-local018` | `test` 全池盲抽 | `california_traffic_collision` 交通事故 | 计算 2021 年最常见主因类别占比相较 2011 年的下降百分点 | 未知库输出投影与字段对齐检验题。 |
| `holdout` | `spider2-local028` | `test` 全池盲抽 | `olist` 巴西电商 | 生成 2016 至 2018 年各月已送达订单量交叉透视表 | 未知库未见陷阱边界对照题（诊断集无同类事件时间戳歧义）。 |
| `holdout` | `spider2-local030` | `test` 全池盲抽 | `olist` 巴西电商 | 统计已送达订单总支付额最低的 5 个城市的平均支付额与平均订单数 | 未知库多指标聚合防回退题。 |
| `holdout` | `spider2-local065` | `test` 全池盲抽 | `pizza_runner` 外卖订单 | 计算排除取消订单后指定披萨与加料的总收入 | 未知库条件过滤与合计防回退题。 |

两组数据库完全不相交：诊断集仅接触 `baseball`、`cricket` 与 `hardware_sales`；保留集仅接触 `california_traffic_collision`、`olist` 与 `pizza_runner`。

## 3. 实验环境与基线资产

### 3.1 运行拓扑

- **主机环境。** Debian 13 `Linux 6.12.118+deb13-cloud-amd64`、Docker Engine、Node.js `v24.24.0`、Codex CLI `0.177.3` 与 Harbor CLI `/home/chasen/rsi-exp/venv-harbor/bin/harbor`。
- **L3 服务端 `rsi-server`。** 监听 `http://127.0.0.1:7373`，状态目录为 `/home/chasen/rsi-exp/state/l3`，SQLite 数据库路径为 `/home/chasen/rsi-exp/state/l3/rsi.db`。因实验二诊断集扩展至 4 题 8 条轨迹，`RSI_EXPERIMENT_MODEL_TIMEOUT_MS` 设为 `300000`。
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

1. Look at the tables in the database.
2. Write a query that answers the question.
3. Run it and report the result.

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

## 5. 驱动层诊断证据、技能加载与去先验提示词改造

在两轮实验之间，针对 `packages/rsi-server/src/experiments/drivers/harbor.ts` 与 `reference.ts` 实施了三项底层改进：

1. **在 `tool_calls` 证据中保留命令与输出片段，对应提交 `ace35bd`。** 新增 `formatToolCallSummary` 提取 `call.arguments.cmd` 与 `obs.content` 前 350 个字符，并增加 `verifier/evaluation.log` 作为判分器日志回退源。
2. **注入 `developer_instructions` 确保容器内读取挂载的 Skill，对应提交 `7615de1`。** 在 `harbor.ts` 生成 `job-config.json` 时写入 `agents[0].kwargs.config.developer_instructions`，确保在 `thinking = "low"` 档位下容器每次运行都在第一步读取 `/root/.agents/skills/<skillName>/SKILL.md`。
3. **同步上游 `#11` 并实施纯领域无关去泄漏提示词。** 同步 `15c2cee` 引入的 `repairs` 一一对应校验、诊断集候选回归评测以及 `holdout` 冻结证据保护后，在 `reference.ts`（`DIAGNOSE_SYSTEM_PROMPT`、`PROPOSE_SKILL_SYSTEM_PROMPT`、`PROPOSE_TEXT_SYSTEM_PROMPT`）与 `harbor.ts` 中加入纯抽象去泄漏约束：不含任何 `SQL`、`CTE`、时间戳或主键等特定领域暗示，仅要求将缺陷提炼为可迁移的高阶原则与校验流程，并严禁引用输入中的任何标识符、字段名、文件名、实体名词或字面值。

## 6. 实验二 `exp_BEIqB-ZC7IYzCQ` 严格随机盲测与跨库泛化落盘

### 6.1 实验配置与分层随机导入

运行以下命令按 `random.Random(42)` 从 `OFFICE_TRAIN_60.tsv` 分层抽样 4 题、从 `OFFICE_TEST_60.tsv` 盲抽 4 题并导入为 `office-sql-strat42-k8`：

```bash
TASKS=$(python3 - <<'PY'
import csv, random
with open("/home/chasen/rsi-exp/repos/rsi-coding-benchmark/rsi-office-bench-v1/selection/OFFICE_TRAIN_60.tsv") as f:
    tr_rows = [r for r in csv.DictReader(f, delimiter="\t") if r["category"] == "sql"]
with open("/home/chasen/rsi-exp/repos/rsi-coding-benchmark/rsi-office-bench-v1/selection/OFFICE_TEST_60.tsv") as f:
    te_rows = [r for r in csv.DictReader(f, delimiter="\t") if r["category"] == "sql"]

train_fail = sorted(r["task_id"] for r in tr_rows if r["agent_reward"] == "0")
train_pass = sorted(r["task_id"] for r in tr_rows if r["agent_reward"] != "0")
test_all = sorted(r["task_id"] for r in te_rows)

rng = random.Random(42)
diag = rng.sample(train_fail, 3) + rng.sample(train_pass, 1)
hold = rng.sample(test_all, 4)
print(",".join(sorted(diag + hold)))
PY
)

node packages/rsi-stack/dist/bin.js benchmark import \
	/home/chasen/rsi-exp/repos/rsi-coding-benchmark/rsi-office-bench-v1 \
	--id office-sql-strat42-k8 \
	--tasks "$TASKS" \
	--runs 2 \
	--handoff-file /home/chasen/rsi-exp/state/handoff.json
```

创建实验 `exp_BEIqB-ZC7IYzCQ`（`gate_policy = "score_strict"`、`runs_per_case = 2`），沿用题库原生 `train`/`test` 切分：

- **诊断集 `diagnostic`。** `CASE-001-spider2-local007`、`CASE-003-spider2-local022`、`CASE-004-spider2-local025` 与 `CASE-007-spider2-local059`。
- **保留集 `holdout`。** `CASE-002-spider2-local018`、`CASE-005-spider2-local028`、`CASE-006-spider2-local030` 与 `CASE-008-spider2-local065`。

### 6.2 Stage 1 `diagnose_eval` 与 Stage 2 `diagnose`

Stage 1 `run_gDDCaB0dO0phNA` 的诊断集基线得分为 `37.5`：

- `CASE-001-spider2-local007`: `0, 0`（均分 `0`）。
- `CASE-003-spider2-local022`: `100, 100`（均分 `100`）。
- `CASE-004-spider2-local025`: `0, 0`（均分 `0`）。
- `CASE-007-spider2-local059`: `0, 100`（均分 `50`；其中一次将分部门均值错误压缩为单一全局均值 `217,478.67`）。

Stage 2 `run_M9oG7soJiJePaw` 在无任何领域暗示的提示词约束下输出了 5 个纯抽象故障簇，全程未泄露任何表名、列名、实体词或数字常量：

1. `cluster-r1-1`（`local007`）：日历感知的时间间隔分解与指定阶段舍入语义。
2. `cluster-r1-2`（`local025`、`local059`）：聚合粒度与输出投影契约对齐（单标量、单行或分组多行）。
3. `cluster-r1-3`（`local025`）：排序与聚合前先以权威父集合限定有效总体，排除孤立子记录。
4. `cluster-r1-4`（`local025`）：需要单胜者时在平局条件下采用确定性排序与唯一选取。
5. `cluster-r1-5`（全局失败样本）：基于题目契约的独立不变量检查，而非仅凭语句跑通或自洽下结论。

### 6.3 Stage 3 `propose` 生成的泛化 Skill `v2` 与诊断集验证

Stage 3 `run_NbKzG6ktVvAaUw` 基于上述 5 个簇生成候选版本 `v2`，Bundle 摘要为 `b633b588d8ec0e6f7378ef6cf355698003e56b612d160f1e99595e433fef6a48`。生成的 `SKILL.md` 全文不含任何数据集表名、列名、实体名词或具体举例：

```markdown
---
name: office-sql-analysis-v0
description: Answer a business question from a database with SQL.
---

# SQL analysis

## Operating principles

- Treat the question as a contract. Before writing SQL, restate the required output grain, exact projection, filters, ordering, limit, rounding stage, tie policy, and handling of missing or unmatched values.
- Identify the authoritative population from the question. Restrict to that population before ranking, aggregation, or final projection; do not let dependent-only records change the answer unless the contract explicitly includes them.
- Match the output shape exactly. Decide whether the result must be a single aggregate value, a single row, one row per partition, or detail rows; aggregate and rank at the required level and return only the requested columns and rows.
- Use calendar-aware interval arithmetic for temporal values. Derive higher and lower components from whole-value distance, preserve the required rounding order, and test boundary and reversed-component endpoints.
- When a single winner is required, define an explicit total ordering and deterministic tie-breaker. Select exactly one record per required partition and verify uniqueness.
- Make validation independent of implementation. Derive expected invariants from the question, including output shape, partition cardinality, uniqueness, membership, missing-value handling, ordering, and rounding, then test those invariants directly.

## Workflow

- Inspect available schema and data definitions to understand value types, relationships, and missing-value behavior.
- Write the contract as concrete checks before querying.
- Build the query in stages: population restriction, required ranking or filtering, aggregation at the requested grain, final projection.
- Run the query and check row count, partition cardinality, uniqueness, missing and unmatched counts, and boundary cases against the contract.
- If a check fails, revise the logic and re-run the independent checks; do not rely on a stable result as evidence of correctness.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

Stage 3 随后在诊断集 4 题上执行候选评测，总均分由 `37.5` 升至 `75.0`：

- `CASE-001-spider2-local007`: `100, 0`（`50`，由 `0` 提升）。
- `CASE-003-spider2-local022`: `100, 100`（`100`，零回退）。
- `CASE-004-spider2-local025`: `100, 100`（`100`，权威总体过滤与确定性 tie-breaker 生效，由 `0` 升至满分）。
- `CASE-007-spider2-local059`: `0, 100`（`50`，持平）。

### 6.4 Stage 4 `holdout_eval` 盲测跨库迁移与边界对比

Stage 4 `run_DI0zhESLm7DyxA` 在 4 道零数据库交集的盲抽保留题上对比基线 `v0` 与候选 `v2`：

| 保留集用例 | 所属数据库 | 基线 `v0` 得分 | 候选 `v2` 得分 | 净变化 `delta` | 关键行为与科学对照观察 |
| --- | --- | --- | --- | --- | --- |
| `CASE-002-spider2-local018` | `california_traffic_collision` | `0`（`0, 0`） | `100`（`100, 100`） | `+100` | 基线一次多输出 5 个诊断列违背输出形状契约，另一次错选 `primary_collision_factor` 列；候选 `v2` 按题目契约准确对齐 `pcf_violation_category` 并只投影单个标量差值 `-0.55`，两次均拿满分。 |
| `CASE-005-spider2-local028` | `olist` | `0`（`0, 0`） | `0`（`0, 0`） | `0` | 因诊断集未包含订单时间语义陷阱且系统提示词已去除 SQL 先验，候选 `v2` 未凭空猜测送达时间规则，如实反映边界。 |
| `CASE-006-spider2-local030` | `olist` | `100`（`100, 100`） | `100`（`100, 100`） | `0` | 两次均准确返回 `22.404` 与 `1.0`，零回退。 |
| `CASE-008-spider2-local065` | `pizza_runner` | `100`（`100, 100`） | `100`（`100, 100`） | `0` | 两次均准确过滤取消订单并输出 `142`，零回退。 |
| **保留集总均分** | 全 3 库 | **`50`** | **`75`** | **`+25`** | 满足 `delta.score > 0` 且 `regressions = []`。 |

门禁判定 `gate_status = "approved"`，L3 自动签发 Ed25519 `VerificationProof`，其 `proof_sha256` 为 `"5c176dfeb57bb01c54421fcb307616817782ff2e8c4f58568d3c78810f0ee278"`，实验状态进入 `awaiting_deploy`。

### 6.5 部署落盘与备份验证

调用部署接口完成候选版本 `v2` 写回：

```bash
curl -s -X POST http://127.0.0.1:7373/console/v1/experiments/exp_BEIqB-ZC7IYzCQ/rounds/1/deploy \
	-H "Authorization: Bearer $TOKEN" \
	-H "Content-Type: application/json" \
	-d '{"candidate_hash":"b633b588d8ec0e6f7378ef6cf355698003e56b612d160f1e99595e433fef6a48"}'
```

落盘核验结果如下：

- 原版 `v0` 已自动备份至 `/home/chasen/rsi-exp/state/l2/backups/bak_5dc9350eaef70f31f0f98346/office-sql-analysis-v0/SKILL.md`。
- 线上路径 `/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 文件 SHA-256 由 `fa64adb9d9bac3c1717ecb3cb6338eff6c8c59a8f8745ede6d9c3830e0706542` 更新为 `ffc394d7fc344f8dc086e9d81a8604842d351e29c4691aed43e10c709ec9b351`。

## 7. 数据库最终状态汇总

核验 `/home/chasen/rsi-exp/state/l3/rsi.db` 中的实验与版本账本：

### 7.1 `rsi_experiments` 表

| `exp_id` | `benchmark_id` | `status` | `current_round` | 说明 |
| --- | --- | --- | --- | --- |
| `exp_VuGJkSFMpdPyqw` | `office-sql-mini` | `gate_rejected` | `1` | 保留集 `75` 对 `75`，`delta` 为 `0`，门禁拦截，未覆盖线上 Skill。 |
| `exp_BEIqB-ZC7IYzCQ` | `office-sql-strat42-k8` | `deployed` | `1` | 分层随机训练集 + 盲抽保留集（`Random(42)`），保留集 `50` 对 `75`，`delta` 为 `+25`，门禁放行并完成落盘替换。 |

### 7.2 `rsi_target_versions` 表

目标 `target_id` 为 `skill:office-sql-analysis-v0`：

| `version_num` | `version_tag` | `origin` | `status` | `exp_id` | `baseline_score` | `candidate_score` | `delta_score` | `proof_sha256` | `restore_ref` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `0` | `v0` | `harness_baseline` | `baseline` | `null` | `null` | `null` | `null` | `null` | `null` |
| `1` | `v1` | `rsi_experiment` | `rejected` | `exp_VuGJkSFMpdPyqw` | `75` | `75` | `0` | `null` | `null` |
| `2` | `v2` | `rsi_experiment` | `deployed` | `exp_BEIqB-ZC7IYzCQ` | `50` | `75` | `25` | `5c176dfe...` | `bak_5dc9350eaef70f31f0f98346` |
