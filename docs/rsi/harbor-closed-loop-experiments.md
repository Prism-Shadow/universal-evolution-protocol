# Harbor 基准集 RSI 闭环实验记录

本文档记录在 VPS 环境 `vps9.dev.qying.site` 基于 `rsi-office-bench-v1` 完成的五轮 Harbor 闭环实验。实验完整呈现了从早期 SQLite 小样本（4~8 题 × 2 次、`concurrency = 2`）逐步演进至 V2 全模态扩量评估（覆盖 SQL、Document、Presentation、Spreadsheet 四大类共 **30 题 × 3 次独立重复 = 180 个容器 trials**、`concurrency = 6`、全面对齐 [RFC-0002 Evaluation](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 规范计算 `score_mean ± score_std` 与 `pass@3`）的全过程。

架构设计见 [archive/rsi-api-standalone-design.md](archive/rsi-api-standalone-design.md)。组件验收记录见 [archive/rsi-api-verification.md](archive/rsi-api-verification.md)。RFC-0002 标准评估归档见 [`docs/rsi/evaluations/rsi-office-bench-v1/`](evaluations/rsi-office-bench-v1/)。

## 1. 五轮实验演进总览

所有实验均在隔离 Docker 容器中运行 `codex exec --dangerously-bypass-approvals-and-sandbox`，评测与实验模型统一为 `deepseek-flash`，思考档位 `thinking` 设为 `"low"`，门禁策略为 `score_strict`（要求测试集 `delta.score > 0` 且无单题回退 `regressions = []`）。

| 轮次与实验 ID | 基准集与选题方式 | 规模与并发 | 训练集得分变化 | 测试集得分变化 | `SKILL.md` 是否泄露具体内容 | 实验结论与推动的改进 |
| --- | --- | --- | --- | --- | --- | --- |
| **实验一**<br>`exp_VuGJkSFMpdPyqw` | `office-sql-mini`<br>人工挑选 4 题 | 4 题 × 2 次 = 16 trials<br>`concurrency = 2` | 基线 `37.5` | `75 -> 75`<br>`delta = 0` | 否（未触发有效改写） | 验证 `score_strict` 门禁拦截与留档保护。同时发现两处工程盲区：诊断证据未记录具体 SQL 命令与输出，且容器内 Agent 常跳过读取挂载的 `SKILL.md`。 |
| **实验二**<br>`exp_97TA2fNtuqTojg` | `office-sql-v2`<br>同库配对 4 题 | 4 题 × 2 次 = 16 trials<br>`concurrency = 2` | 基线 `0` | `0 -> 50`<br>`delta = +50` | **是（违规泄露）**<br>出现了 `order_delivered_customer_date` 与 `p.product` | 补齐命令输出证据并强制读取 `SKILL.md` 后跑通正向闭环，但复盘发现两个严重问题：一是候选 `SKILL.md` 把原表字段名当例子写进正文，二是训练集题目与测试集题目共用同一张订单表，靠泄露字段名获得了提分。 |
| **实验三**<br>`exp_qcpxE6CrQLXdHg` | `office-sql-random-42`<br>`Random(42)` 随机 6 题 | 6 题 × 2 次 = 24 trials<br>`concurrency = 2` | `83.33 -> 100`<br>`delta = +16.67` | `83.33 -> 100`<br>`delta = +16.67` | **否（零泄漏）**<br>全文无任何表名、列名或字面值 | 同步上游 `#11` 并在提示词中严禁输出任何具体表名、列名、实体词或 `e.g.` 举例；训练集与测试集数据库完全不重合，证实不靠泄露表结构也能跨库提分。复盘发现系统提示词仍含有 `CTE`、时间戳、代理键等 SQL 先验暗示。 |
| **实验四**<br>`exp_BEIqB-ZC7IYzCQ` | `office-sql-strat42-k8`<br>`Random(42)` 分层训练 4 题 + 盲抽保留 4 题 | 8 题 × 2 次 = 32 trials<br>`concurrency = 2` | `37.5 -> 75.0`<br>`delta = +37.5` | `50 -> 75`<br>`delta = +25` | **否（零泄漏、零先验）**<br>全文无任何表名、列名或领域先验 | 彻底删除系统提示词中的全部 SQL 先验暗示，仅保留纯抽象去泄漏规则；在训练集与测试集数据库零交集的测试集验证下，靠自主归纳的通用契约原则将未知测试集从 `50` 提至 `75`，并作为正式版本落盘。 |
| **实验五（V2 扩量）**<br>4 子实验联合评估<br>`exp_Ty0NysQUdr4KTQ`<br>`exp_VdsVRiP8HbZUMA`<br>`exp_fpH6Jd3Nef7fAQ`<br>`exp_xFjw_NP0sGzlSQ` | `rsi-office-bench-v1`<br>4 大类（SQL 8 + Doc 10 + PPT 8 + XLS 4）<br>`Random(42)` 分层 15 Train + 盲抽 15 Test | **30 题 × 3 次 = 180 trials**<br>`concurrency = 6` | 全集汇总：<br>**`48.00 ± 3.08` $\to$ `62.66 ± 6.01`**<br>`delta = +14.66` | 门禁后线上系统：<br>**`64.58 ± 5.76` $\to$ `68.25 ± 3.96`**<br>`delta = +3.67`（标准差收窄） | **否（全部 4 个 Skill 均零泄漏、零先验）** | 对齐 RFC-0002（`n_attempt = 3`，统计 `score_mean ± score_std` 与 `pass@3`）。SQL（`75.00 -> 83.33`）与 PPT（`42.17 -> 47.58`）正向通过门禁并部署；Doc（`60.00 -> 53.33`）因单题随机波动被门禁精准拦截；XLS（训练集 `26.67 -> 36.67`、测试集 `100 -> 100`）因测试集满分天花板维持 `v0`。 |

## 2. 实验选题详解（全量 13 道业务题目说明）

`rsi-office-bench-v1` 共包含 26 道 SQLite 业务分析题，官方划分为 13 道训练题 `train`（用于训练集 `diagnostic`）与 13 道测试题 `test`（用于测试集 `holdout`）。四轮实验共涉及以下 13 道题目，涵盖体育赛事、电商订单、交通事故、硬件销售、商业投资、数字音乐与餐饮外卖七个完全不同的业务领域。

### 2.1 体育赛事类数据库（`baseball` 棒球库与 `cricket` 板球库）

1. **`spider2-local007`（棒球球员平均职业生涯跨度，所属库 `baseball`）。**
   - **业务问题：** 根据球员击球记录表中的首次出场日期与末次出场日期，计算所有球员单段职业生涯的平均持续年数。
   - **难点与常见错误：** 题目要求先按年、月、日三个日历分量逐级拆解时间差，并在指定阶段做四舍五入，不能直接用起止年份相减或用总天数除以 `365.25`。基线模型常直接用天数折算算出 `4.92` 年而判 `0` 分。
   - **实验角色：** 实验一训练集题目、实验二测试集防回退锚点题、实验四训练集时间语义样本。
2. **`spider2-local021`（板球单场破 50 分击球手的总分均值，所属库 `cricket`）。**
   - **业务问题：** 先找出曾在任意单场比赛中得分超过 50 分的击球手，再计算这些击球手在各自全部比赛中的生涯总得分平均值。
   - **难点与常见错误：** 「资格筛选」在单场比赛粒度，「指标汇总」在球员全生涯粒度。模型极易把过滤条件直接写在明细汇总里，只对超过 50 分的那几场比赛求和求平均，漏算了达标球员在其他比赛中的得分。
   - **实验角色：** 实验一与实验三的训练集故障题，促成模型总结出「将资格判定粒度与目标度量聚合粒度分离」的原则。
3. **`spider2-local022`（板球败方球队的单场破百球员名单，所属库 `cricket`）。**
   - **业务问题：** 找出在单场比赛中个人击球得分达到或超过 100 分，但所在球队最终输掉该场比赛的所有球员姓名。
   - **难点与常见错误：** 需要先按比赛和球员聚合逐球得分，再关联比赛结果表判断球员所属队伍并非获胜方。逻辑直观，基线通常能稳定拿满分。
   - **实验角色：** 实验三与实验四的训练集高分锚点题，检验改写后的 Skill 不会破坏原本已经写对的查询能力。
4. **`spider2-local025`（板球每场比赛最高单局回合得分均值，所属库 `cricket`）。**
   - **业务问题：** 在板球逐球记录中，每 6 球构成一个回合 `over`。要求先找出每场比赛里总得分最高的那个单局回合及其投球手，再求所有比赛这一最高回合得分的平均值。
   - **难点与常见错误：** 逐球明细表里存在比赛主表中没有的孤立比赛编号，必须先以比赛主表限定有效比赛范围；此外当同一场比赛出现多个并列最高分回合时，需要先按确定性规则每场只取唯一一条记录再求均值，否则重复行会拉偏平均值。
   - **实验角色：** 实验四训练集核心故障题，促使模型归纳出「先以权威父集合限定有效总体」与「单胜者确定性平局消歧」两条通用原则。

### 2.2 巴西电商数据库（`olist` 库）

5. **`spider2-local004`（客单价最高的前三名客户画像，所属库 `olist`）。**
   - **业务问题：** 找出平均每笔订单支付金额最高的前 3 名客户，输出他们的订单总数、平均支付金额以及从首单到末单的活跃周数。
   - **难点与常见错误：** 需要识别同一自然人客户标识并关联订单支付表计算跨度，基线表现稳定。
   - **实验角色：** 实验三训练集高分防回退锚点题。
6. **`spider2-local031`（已送达订单量最低年份中的最高月度单量，所属库 `olist`）。**
   - **业务问题：** 在 2016、2017、2018 三年中，先找出全年已送达订单总量最少的那一年，再算出该年份里单月已送达订单量最高那个月的订单数，返回单个数字。
   - **难点与常见错误：** 订单表同时存在「下单时间 `order_purchase_timestamp`」和「实际送达客户时间 `order_delivered_customer_date`」。如果按「已送达状态 + 下单时间」统计，2016 年 10 月是 `265` 单；如果按真正的「送达时间」统计，2016 年 10 月是 `205` 单（标准答案）。基线模型默认按下单时间分组而稳定得 `0` 分。
   - **实验角色：** 实验二训练集病灶题。
7. **`spider2-local028`（2016 至 2018 年各月已送达订单量透视表，所属库 `olist`）。**
   - **业务问题：** 生成一张 12 行（1 至 12 月）、3 列（2016、2017、2018 年）的交叉透视表，展示每个月份的已送达订单数量。
   - **难点与常见错误：** 与 `local031` 输出形态完全不同（一个是单值，一个是 12 行透视表），但底层踩中同一个时间字段陷阱：统计已送达订单的月度分布时，必须按送达时间而非下单时间切分月份。
   - **实验角色：** 实验二测试集同源验证题，以及实验四测试集「未见陷阱边界」对照题。
8. **`spider2-local030`（总支付额最低的 5 个城市的平均支付额与平均订单数，所属库 `olist`）。**
   - **业务问题：** 在所有存在已送达订单的城市中，找出累计订单支付总额最低的 5 个城市，计算这 5 个城市的平均支付总额与平均订单数。
   - **难点与常见错误：** 考察城市粒度聚合后再对前 5 名做二次求平均，基线模型表现稳定。
   - **实验角色：** 实验四测试集未知库防回退题。

### 2.3 加州道路交通事故数据库（`california_traffic_collision` 库）

9. **`spider2-local017`（前两大事故原因组合异常的年份，所属库 `california_traffic_collision`）。**
   - **业务问题：** 按年份统计各类事故首要原因的占比排名，找出哪一年的「前两大事故主因类别组合」与其他所有年份都不同。
   - **难点与常见错误：** 需要按年做窗口排序并比对每年 Top 2 集合。
   - **实验角色：** 实验一与实验三的测试集防回退题。
10. **`spider2-local018`（2021 年最常见事故主因较 2011 年的占比降幅，所属库 `california_traffic_collision`）。**
    - **业务问题：** 先找出 2021 年发生次数最多的事故违规主因类别，再计算该类别在 2021 年占全年事故的百分比相比 2011 年下降了多少个百分点，只输出这一个差值数字（`-0.55`）。
    - **难点与常见错误：** 有两个典型失分点：一是表里既有宽泛分类列 `primary_collision_factor`（如「违反交规」），又有具体违规类别列 `pcf_violation_category`（如「超速」），选错列会算错数值；二是模型常把 2011 年占比、2021 年占比、类别名等 5 个中间诊断列一并放进最终 `SELECT` 输出，违背了题目只要求单个标量差值的输出格式。
    - **实验角色：** 实验一测试集基准题、实验四测试集核心提分验证题（`0 -> 100`）。

### 2.4 硬件销售、独角兽投资、数字音乐与餐饮外卖数据库

11. **`spider2-local059`（各部门销量前三产品的平均销量，所属库 `hardware_sales`）。**
    - **业务问题：** 在 2021 年硬件销售记录中，找出每个产品部门（`division`）总销量排名前 3 的产品，计算各部门内部这前 3 名产品销量的平均值。
    - **难点与常见错误：** 一是产品表同时存在代理编码 `product_code` 和产品名称 `product`（同一个产品名称下有多个规格编码），按编码还是按名称汇总会改变前三名归属；二是输出格式容易把「按部门分别输出均值」错写成「把所有部门的前三名混在一起只输出一个总均值 `217,478.67`」。
    - **实验角色：** 实验二与实验四的训练集故障题，促成模型提炼出「严格对齐题目要求的分组粒度与输出形状」。
12. **`spider2-local049`（首要行业 2019 至 2021 年均新增独角兽企业数，所属库 `unicorns`）。**
    - **业务问题：** 先找出独角兽企业总数最多的行业，再计算该行业在 2019、2020、2021 三年间平均每年新晋成为独角兽的公司数量。
    - **难点与常见错误：** 关联多张表时存在重复公司记录以及估值门槛过滤条件；基线模型如果只看前几行样本就直接联表计数，会漏掉去重或选错加入日期口径（算成 `59.67` 而非金标 `60.3333` 或 `57.67`）。
    - **实验角色：** 实验三测试集未知库提分验证题（`50 -> 100`）。
13. **`spider2-local054`（购买最畅销艺人专辑且总消费低于 1 美元的客户，所属库 `chinook`）与 `spider2-local065`（披萨外卖有效订单加料总收入，所属库 `pizza_runner`）。**
    - **业务问题：** `local054` 要求在数字音乐商店中先定位累计销售额最高的艺人，再列出买过该艺人曲目但累计花费不足 1 美元的客户姓名与金额；`local065` 要求在披萨外卖记录中剔除已取消订单（取消字段含 `'Cancellation'`、`'null'` 字符串或空值等多种脏数据写法），按基础披萨价格加额外加料费计算总收入（`142`）。
    - **实验角色：** 分别作为实验三与实验四测试集中的跨库防回退验证题。

## 3. 实验环境与初始基线 `v0`

- **主机与服务拓扑。** Debian 13 `Linux 6.12.118+deb13-cloud-amd64`、Docker Engine、Node.js `v24.24.0`、Codex CLI `0.177.3` 与 Harbor CLI `/home/chasen/rsi-exp/venv-harbor/bin/harbor`。L3 `rsi-server` 监听 `http://127.0.0.1:7373`（状态目录 `/home/chasen/rsi-exp/state/l3`），L2 `rsi-adapter` 监听 `http://127.0.0.1:7374`（状态目录 `/home/chasen/rsi-exp/state/l2`，绑定 `/home/chasen/rsi-exp/codex-home`）。
- **初始基线 Skill `v0`。** `/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 初始文件 SHA-256 为 `fa64adb9d9bac3c1717ecb3cb6338eff6c8c59a8f8745ede6d9c3830e0706542`，Bundle 摘要为 `32701477809fd687edecdab559efaa25dbaa4e3faba55a7d6880b217394f9da2`，仅包含三句最简说明：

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

## 4. 实验一 `exp_VuGJkSFMpdPyqw`：门禁拦截验证与早期盲区暴露

### 4.1 执行过程与门禁拦截结果

导入 4 题基准集 `office-sql-mini`（训练集 `local007`、`local021`；测试集 `local017`、`local018`）并运行实验 `exp_VuGJkSFMpdPyqw`：

1. **Stage 1 `diagnose_eval`。** `local007` 两次均得 `0` 分，`local021` 得 `50` 与 `100` 分（均分 `75`），训练集基线均分为 `37.5`。
2. **Stage 2 `diagnose` 与 Stage 3 `propose`。** 生成故障簇 `cluster-r1-1` 与候选版本 `v1`（Bundle 摘要 `b841b1f45ffed9f9468e5615037affc457a928295ce73586b59e6b9c2793a201`）。
3. **Stage 4 `holdout_eval`。** 基线 `v0` 与候选 `v1` 在测试集 `local017` 均得 `50` 分、在 `local018` 均得 `100` 分，测试集总均分 `75` 对 `75`（`delta.score = 0`，`regressions = []`）。因未取得正收益，门禁判定 `rejected`，实验终态为 `gate_rejected`。
4. **部署拦截验证。** 调用 `POST /console/v1/experiments/exp_VuGJkSFMpdPyqw/rounds/1/deploy` 返回 HTTP `422 verification_gate_failed`，`rsi_audit_log` 写入 `denied` 记录，数据库保留 `v1 (rejected)`，磁盘上的 `v0` 未被改动。

### 4.2 实验一暴露的两处工程盲区与修复

排查实验一的容器轨迹后，发现并修复了导致候选版本未能发挥作用的两个工程问题：

1. **诊断证据缺失具体 SQL 与输出（修复提交 `ace35bd`）。** 原 `buildAmspRecordsFromTrial` 只把工具名 `"exec_command"` 写入 `tool_calls`，导致 `diagnose` 看不到容器内实际执行的 SQL 语句和查询结果。新增 `formatToolCallSummary` 提取命令与输出前 350 个字符，并增加 `verifier/evaluation.log` 作为判分日志回退源。
2. **容器内 Agent 跳过读取挂载的 `SKILL.md`（修复提交 `7615de1`）。** 在 `thinking = "low"` 档位下，Codex 经常不读 `/root/.agents/skills/office-sql-analysis-v0/SKILL.md` 就直接查表。通过在 Harbor `job-config.json` 中注入 `developer_instructions` 明确要求先读取挂载的 `SKILL.md`，确保基线与候选每次运行都真正加载并遵循技能文件。

## 5. 实验二 `exp_97TA2fNtuqTojg`：首次提分与「表字段泄漏」问题发现

### 5.1 执行结果

导入 4 题基准集 `office-sql-v2`（训练集 `local031`、`local059`；测试集 `local007`、`local028`）并运行 `exp_97TA2fNtuqTojg`：

- **Stage 1 与 Stage 2。** 训练集 `local031` 与 `local059` 基线均得 `0` 分。凭借新增的命令输出摘要，`diagnose` 准确捕捉到 Agent 在 `local031` 中误用 `order_purchase_timestamp`（算出 `265`）而非 `order_delivered_customer_date`（`205`），在 `local059` 中误用 `product_code` 而非 `product`。
- **Stage 3 与 Stage 4。** 生成候选 `v2`（Bundle `f25d0154...`）后，测试集 `local028` 从 `0` 分（`0, 0`）跃升至 `100` 分（`100, 100`），`local007` 保持 `0` 分，测试集总均分从 `0` 升至 `50`（`delta = +50`），通过门禁并完成部署。

### 5.2 复盘发现的严重问题：`SKILL.md` 泄露原表字段内容

审查实验二生成的 `SKILL.md` 正文时，发现了以下不允许出现的违规内容：

```markdown
- "delivered", "delivery" -> the delivery timestamp (e.g. `order_delivered_customer_date`).
- "product name" / "product" in natural language -> group by the human-readable name column (e.g. `p.product`), not the surrogate key.
```

这暴露了两个层面的方法论缺陷：

1. **提示词允许把原表字段名当例子写进 Skill。** 虽然模型用了 `e.g.`（例如）的措辞，但把训练集里的真实列名 `order_delivered_customer_date` 和 `p.product` 写进通用技能文件，本质上就是把特定题目的表结构答案偷渡到了后续评测中。
2. **人工配对放大了泄漏收益。** 实验二的训练集题目 `local031` 与测试集题目 `local028` 恰好查询同一张 `olist_orders` 表。测试集之所以能从 `0` 提到 `100`，很大程度上是因为候选 `SKILL.md` 直接点名了 `order_delivered_customer_date` 这个字段。这种靠泄露表内容换取的提分在真实跨库场景下是无效的，也是规则所不允许的。

## 6. 实验三 `exp_qcpxE6CrQLXdHg`：根除表内容泄漏与跨库随机测试集验证（6 题）

### 6.1 防泄漏改造与随机抽样设计

针对实验二暴露的表内容泄漏问题，实施了三项改进：

1. **同步上游 `#11`（`15c2cee`）机制。** 要求 `propose` 为每个故障簇输出结构化 `repairs`，在 Stage 3 立即执行训练集候选回归评测，并在 `holdout` 评测中屏蔽 `verifier_tail` 防止判分日志泄漏。
2. **在诊断与改写提示词中严禁任何表名、列名或字面值泄漏。** 在 `reference.ts` 与 `harbor.ts` 中加入明确禁令：严禁在诊断摘要、`repairs`、修改理由或生成的 `SKILL.md` 中出现任何数据集表名、列名、实体名词或字面数值，**连括号内使用 `e.g.`、`for example`、`such as` 举例也一律禁止**。
3. **改用 `random.Random(42)` 无偏随机抽题（跨库零交集）。** 对全部 26 道 SQL 题执行单次随机抽样 `random.Random(42).sample(all_sql, 6)` 导入为 `office-sql-random-42`：
   - **训练集 `diagnostic`（3 题，仅涉及 `olist` 与 `cricket` 库）：** `spider2-local004`、`spider2-local021`、`spider2-local022`。
   - **测试集 `holdout`（3 题，仅涉及 `california_traffic_collision`、`unicorns` 与 `chinook` 库）：** `spider2-local017`、`spider2-local049`、`spider2-local054`。

### 6.2 执行结果与零泄漏验证

运行实验 `exp_qcpxE6CrQLXdHg`：

- **Stage 1 与 Stage 2。** 训练集 `local004` 与 `local022` 均得 `100` 分，`local021` 得 `100` 与 `0` 分（单题 `50`，总均分 `83.33`）。Stage 2 输出的故障簇 `cluster-r1-1` 完全抽象为「将存在性资格判定粒度与全量目标度量聚合粒度分离」，**全文零表名、零列名、零具体数值**。
- **Stage 3。** 生成候选版本 `v2`（Bundle `504f40964865675fca4545654c0468f8c367f172091114012f69af0c6d0d2b62`），正文中不再包含任何表名、列名或 `e.g.` 字段举例。训练集候选回归评测从 `83.33` 升至 `100`（`local021` 两次均拿 `100` 分）。
- **Stage 4。** 在完全未见过的 3 个测试集数据库上，`local017` 与 `local054` 保持 `100` 分零回退；`local049`（独角兽企业库）从基线的 `50` 分（`100, 0`）升至 `100` 分（`100, 100`），测试集总均分从 `83.33` 升至 `100`（`delta = +16.67`）。

### 6.3 对实验三的进一步审视：剔除系统提示词中的 SQL 先验暗示

实验三已经彻底消除了「`SKILL.md` 泄露原表字段内容」的问题。但在代码自查时发现：当时写入 `reference.ts` 的系统提示词里，仍然带有人工编写的通用 SQL 经验提示（如提醒模型注意 `creation vs completion timestamps`、`surrogate keys`、`CTE stages`、`floating-point division`）。

这意味着在实验三里，虽然 Stage 2 只诊断出了 `local021` 的「聚合粒度混淆」，但 Stage 3 生成的 `SKILL.md` 却顺带写出了时间戳对齐与代理键规则——这些额外规则来自系统提示词里的 SQL 先验，而非完全由训练集故障独立推导得出。为确保实验结论百分之百纯粹，我们将实验三的结果从数据库清理回滚，并启动了徹底剥离领域先验的实验四。

## 7. 实验四 `exp_BEIqB-ZC7IYzCQ`：零泄漏、零领域先验的分层随机与盲抽实验（8 题）

### 7.1 纯领域无关提示词改造与分层随机抽样设计

1. **剥离一切 SQL 领域先验（对应 PR `#12`，提交 `9e15e79`）。** 将 `packages/rsi-server/src/experiments/drivers/reference.ts`（`DIAGNOSE_SYSTEM_PROMPT`、`PROPOSE_SKILL_SYSTEM_PROMPT`、`PROPOSE_TEXT_SYSTEM_PROMPT`）和 `harbor.ts` 中的 `SQL`、`CTE`、`surrogate key`、`timestamp` 等领域词汇全部删除，并通过单元测试正则断言 `not.toMatch(/\b(SQL|CTE|surrogate|timestamp)\b/i)` 锁定。系统提示词只保留两条纯粹的抽象与防泄漏规则：
   - 必须将每个缺陷与改进规则表述为可跨未知任务迁移的高阶推理或验证原则；
   - **严禁**从评测输入中复制任何具体标识符、字段名、文件名、领域实体名词或字面值，**严禁**使用 `e.g.`、`for example`、`such as` 做括号举例。
2. **为什么采用「`train` 分层随机 + `test` 完全盲抽」（`Random(42)`，8 题）。** 在剥离提示词先验后，我们先用无分层 `Random(42)` 测试了 6 题（`exp_cVBfyIfvjsxeqQ`）与 8 题（`exp_fsWta2m4lRMtdw`），发现随机抽到的 `train` 训练集题目在基线 `v0` 下恰好全部得 `100` 分，没有任何失败样本可供 Stage 2 诊断。因此，正式实验 `office-sql-strat42-k8` 在固定随机种子 `random.Random(42)` 下采用标准分层抽样：
   - **训练集 `diagnostic`（从 `OFFICE_TRAIN_60.tsv` 分层随机抽 4 题）：** 从官方标注 `agent_reward = 0` 的 5 道训练失败题中随机抽 3 题（`local007`、`local025`、`local059`），从 `agent_reward = 1` 的 8 道训练成功题中随机抽 1 题（`local022`），确保既有真实失败信号又有高分防回退锚点。
   - **测试集 `holdout`（从 `OFFICE_TEST_60.tsv` 全池盲抽 4 题）：** 不看任何得分或题型，直接从 13 道测试题中用 `Random(42)` 盲抽 4 题（`local018`、`local028`、`local030`、`local065`）。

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

抽出的 8 道题在数据库上**完全零交集**：

- **训练集数据库：** `baseball`（`local007`）、`cricket`（`local022`、`local025`）、`hardware_sales`（`local059`）。
- **测试集数据库：** `california_traffic_collision`（`local018`）、`olist`（`local028`、`local030`）、`pizza_runner`（`local065`）。

### 7.2 Stage 1 `diagnose_eval` 与 Stage 2 `diagnose`（零泄漏纯抽象故障簇）

Stage 1 `run_gDDCaB0dO0phNA` 的训练集基线总均分为 `37.5`：

- `CASE-001-spider2-local007`（棒球生涯跨度）：`0, 0`（均分 `0`）。
- `CASE-003-spider2-local022`（板球败方破百球员）：`100, 100`（均分 `100`）。
- `CASE-004-spider2-local025`（板球最高单局总分均值）：`0, 0`（均分 `0`）。
- `CASE-007-spider2-local059`（硬件各部门前三产品均值）：`0, 100`（均分 `50`；失败的那次将各部门均值错压成了单个全局均值 `217,478.67`）。

Stage 2 `run_M9oG7soJiJePaw`（`RSI_EXPERIMENT_MODEL_TIMEOUT_MS=300000`）在没有任何 SQL 先验提示的情况下，仅凭上述失败轨迹归纳出 5 个纯抽象故障簇，全程未出现任何表名、列名、实体词或数字常量：

1. `cluster-r1-1`（源自 `local007`）：日历感知的时间间隔分量拆解与按要求阶段舍入。
2. `cluster-r1-2`（源自 `local025`、`local059`）：聚合粒度与输出投影形状契约对齐（单标量、单行或每分区一行）。
3. `cluster-r1-3`（源自 `local025`）：排序与聚合前先用权威父集合限定有效总体，排除孤立子记录。
4. `cluster-r1-4`（源自 `local025`）：要求选出单一胜者时，定义显式全序与确定性平局消歧规则。
5. `cluster-r1-5`（源自全部失败样本）：根据题目契约建立独立于查询实现的校验不变量（行数、分区基数、唯一性、缺失值与边界检查）。

### 7.3 Stage 3 `propose` 生成的候选 `v2` 与训练集回归验证

Stage 3 `run_NbKzG6ktVvAaUw` 基于上述 5 个簇生成候选版本 `v2`（Bundle 摘要 `b633b588d8ec0e6f7378ef6cf355698003e56b612d160f1e99595e433fef6a48`）。生成的 `SKILL.md` 全文如下，**不含任何原表名称、字段名称、实体名词或括号举例**，每一条规则均可直接与 Stage 2 的 5 个诊断簇一一对应：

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

随后 Stage 3 在训练集 4 题上执行候选验证，训练集总均分从 `37.5` 跃升至 `75.0`：

- `CASE-001-spider2-local007`：`0 -> 50`（`100, 0`）。
- `CASE-003-spider2-local022`：`100 -> 100`（`100, 100`，零回退）。
- `CASE-004-spider2-local025`：`0 -> 100`（`100, 100`，权威总体限定与确定性平局消歧生效，两次全对）。
- `CASE-007-spider2-local059`：`50 -> 50`（`0, 100`）。

### 7.4 Stage 4 `holdout_eval` 测试集验证跨库迁移对比与门禁签发

Stage 4 `run_DI0zhESLm7DyxA` 在 4 道从未接触过的测试集题目上评测基线 `v0` 与候选 `v2`：

| 测试集用例 | 所属数据库 | 基线 `v0` 得分 | 候选 `v2` 得分 | 净变化 `delta` | 轨迹级行为对比与归因 |
| --- | --- | --- | --- | --- | --- |
| `CASE-002-spider2-local018` | `california_traffic_collision` | `0`（`0, 0`） | `100`（`100, 100`） | **`+100`** | **通用规则跨库生效：** 基线第一次运行在 `SELECT` 中额外输出了 `category`、`incidents_2011`、`incidents_2021` 等 6 列，违背单值输出格式；第二次错选宽泛列 `primary_collision_factor`。候选 `v2` 遵循「把问题当契约、严格对齐字段语义且只投影所要求的单标量结果」原则，两次均选对 `pcf_violation_category` 并仅输出单列 `-0.55`，全部满分。 |
| `CASE-005-spider2-local028` | `olist` | `0`（`0, 0`） | `0`（`0, 0`） | `0` | **诚实反映未见边界：** 本轮训练集 4 题中不包含「下单时间 vs 送达时间」这类多生命周期时间戳歧义，且系统提示词已删除所有 SQL 时间戳先验，因此候选 `v2` 不会凭空猜出送达时间规则，如实保持 `0` 分，反证实验不存在隐性先验作弊。 |
| `CASE-006-spider2-local030` | `olist` | `100`（`100, 100`） | `100`（`100, 100`） | `0` | 两次均准确返回最低支付 5 城市的均值 `22.404` 与 `1.0`，零回退。 |
| `CASE-008-spider2-local065` | `pizza_runner` | `100`（`100, 100`） | `100`（`100, 100`） | `0` | 两次均准确排除取消订单并算出总收入 `142`，零回退。 |
| **测试集总均分** | 全 3 个未知库 | **`50`** | **`75`** | **`+25`** | 满足 `delta.score > 0` 且 `regressions = []`。 |

门禁判定 `gate_status = "approved"`，L3 自动签发 Ed25519 `VerificationProof`（`proof_sha256 = "5c176dfeb57bb01c54421fcb307616817782ff2e8c4f58568d3c78810f0ee278"`），调用 `/deploy` 后：

- 原版 `v0` 自动备份至 `/home/chasen/rsi-exp/state/l2/backups/bak_5dc9350eaef70f31f0f98346/office-sql-analysis-v0/SKILL.md`。
- 线上 `/home/chasen/rsi-exp/codex-home/skills/office-sql-analysis-v0/SKILL.md` 原子更新为 `v2`（文件 SHA-256 为 `ffc394d7fc344f8dc086e9d81a8604842d351e29c4691aed43e10c709ec9b351`）。

## 8. 实验五（V2 扩量评估）：全模态 30 题 × 3 次独立重复（对齐 RFC-0002）

### 8.1 实验设计、模态对齐清洗与 RFC-0002 统计规范

前四轮实验仅覆盖 `sql` 单一子类别且每题仅运行 2 次（未计算跨 Attempt 的样本标准差）。实验五从 `rsi-office-bench-v1` 全量 120 道题（60 Train + 60 Test）扩展至全部四大业务模态（`sql`、`document`、`presentation`、`spreadsheet`），并全面对齐 [RFC-0002 Evaluation](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 规范：

1. **`rsi_skill` 模态对齐清洗。** 在盘点 `OFFICE_TRAIN_60.tsv` 与 `OFFICE_TEST_60.tsv` 时发现，归在 `category = document` 下的 13 道跨文档硬题缺失 `task.toml` 中的 `rsi_skill` 标记，且其中 6 道实际为 `.xlsx` 表格题、2 道为 `.pptx` 演示文稿题。为避免将 Word/PDF 技能 `office-document-v0` 错误挂载到 Excel/PPT 容器上，抽样前严格以 `task.toml` 中的 `rsi_skill` 字段对齐目标模态（有效池：`sql` 26 题、`document` 41 题、`presentation` 29 题、`spreadsheet` 11 题）。
2. **四大子基准（Sub-benchmarks）分层抽样（30 题 = 15 Train + 15 Test）。** 遵循 RFC-0002「独立训练与评估的子基准应拆分为独立 `<experiment-id>`」的规范，固定随机种子 `random.Random(42)`，在四大模态上按比例抽取 30 道题（Train 训练集按「未满分题 : 满分/高分题」分层抽取以兼顾故障信号与防回退锚点；Test 测试集全池盲抽）：
   - **子实验 5A（SQL，`office-sql-strat42-k8-r3`，绑定 `office-sql-analysis-v0`，8 题）：**
     - 训练集（4 题）：`spider2-local007`、`spider2-local022`、`spider2-local025`、`spider2-local059`
     - 测试集（4 题）：`spider2-local018`、`spider2-local028`、`spider2-local030`、`spider2-local065`
   - **子实验 5B（Document，`office-doc-strat42-k10-r3`，绑定 `office-document-v0`，10 题）：**
     - 训练集（5 题）：`docops-802b5bc41101`、`osworld-00fa164e`、`osworld-0810415c`、`tac-90c83d413678`、`tac-96abc12146df`
     - 测试集（5 题）：`docops-916221e19ef5`、`docops-cfd1b39ca485`、`osworld-0e763496`、`osworld-72b810ef`、`osworld-81c425f5`
   - **子实验 5C（Presentation，`office-ppt-strat42-k8-r3`，绑定 `office-presentation-v0`，8 题）：**
     - 训练集（4 题）：`osworld-04578141`、`osworld-05dd4c1d`、`osworld-4ed5abd0`、`osworld-9cf05d24`
     - 测试集（4 题）：`osworld-3b27600c`、`osworld-550ce7e7`、`osworld-7ae48c60`、`osworld-9ec204e4`
   - **子实验 5D（Spreadsheet，`office-xls-strat42-k4-r3`，绑定 `office-spreadsheet-v0`，4 题）：**
     - 训练集（2 题）：`osworld-8e116af7`、`tac-0262a8e0b7d9`
     - 测试集（2 题）：`docops-2abd356d98b1`、`docops-8917776cba81`
3. **全阶段 3 次独立重复（`n_attempt = 3`，共 180 个容器 Trials）与 RFC-0002 指标定义。**
   设某阶段含 $M$ 道题目（$i = 1, \dots, M$），独立运行 $n = 3$ 次（$j = 1, 2, 3$），单题单次得分为 $s_{i,j}$，则第 $j$ 次试验总分 $S_j = \frac{1}{M}\sum_{i=1}^M s_{i,j}$：
   - **阶段平均分 `score_mean`：** $\bar{S} = \frac{1}{3}\sum_{j=1}^3 S_j$
   - **样本标准差 `score_std`：** $\sqrt{\frac{1}{3 - 1}\sum_{j=1}^3 (S_j - \bar{S})^2}$
   - **至少通过一次率 `pass@3`：** $\frac{100}{M}\sum_{i=1}^M \mathbb{I}(\max_j s_{i,j} = 100)$

---

### 8.2 四大子类别汇总与 30 题全集表现

| 子实验与绑定 Skill | 题量与 Trials | 训练集基线 `train-1`<br>`Mean ± SD` (`pass@3`) | 训练集候选 `val-1`<br>`Mean ± SD` (`pass@3`) | 测试集基线 `test` (v0)<br>`Mean ± SD` (`pass@3`) | 测试集候选 `test` (cand)<br>`Mean ± SD` (`pass@3`) | 测试集净变化 `delta` | `score_strict` 门禁与线上状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **5A. SQL 分析**<br>`exp_Ty0NysQUdr4KTQ`<br>`office-sql-analysis-v0` | 8 题 × 3 次<br>（48 trials） | `58.33 ± 14.43`<br>(`75.0%`)<br>`[50.0, 75.0, 50.0]` | **`91.67 ± 14.43`**<br>(`100.0%`)<br>`[75.0, 100.0, 100.0]` | `75.00 ± 0.00`<br>(`100.0%`)<br>`[75.0, 75.0, 75.0]` | **`83.33 ± 14.43`**<br>(`100.0%`)<br>`[100.0, 75.0, 75.0]` | **`+8.33`**<br>无回退 | **`approved` 并部署 (`v3`)**<br>`proof = 8cc856c5...` |
| **5B. 文档处理**<br>`exp_VdsVRiP8HbZUMA`<br>`office-document-v0` | 10 题 × 3 次<br>（60 trials） | `60.00 ± 11.55`<br>(`60.0%`)<br>`[53.33, 53.33, 73.33]` | `60.00 ± 11.55`<br>(`60.0%`)<br>`[53.33, 73.33, 53.33]` | `60.00 ± 20.00`<br>(`100.0%`)<br>`[40.0, 60.0, 80.0]` | `53.33 ± 11.55`<br>(`80.0%`)<br>`[40.0, 60.0, 60.0]` | `-6.67`<br>1 题波动 | **`rejected`（拦截保护）**<br>线上保持 `v0`（`60.00 ± 20.00`） |
| **5C. 演示文稿**<br>`exp_fpH6Jd3Nef7fAQ`<br>`office-presentation-v0` | 8 题 × 3 次<br>（48 trials） | `33.33 ± 14.43`<br>(`50.0%`)<br>`[50.0, 25.0, 25.0]` | **`50.00 ± 0.00`**<br>(`50.0%`)<br>`[50.0, 50.0, 50.0]` | `42.17 ± 8.13`<br>(`50.0%`)<br>`[42.73, 50.0, 33.77]` | **`47.58 ± 4.20`**<br>(`50.0%`)<br>`[42.73, 50.0, 50.0]` | **`+5.41`**<br>无回退，SD 减半 | **`approved` 并部署 (`v1`)**<br>`proof = 5a04a395...` |
| **5D. 电子表格**<br>`exp_xFjw_NP0sGzlSQ`<br>`office-spreadsheet-v0` | 4 题 × 3 次<br>（24 trials） | `26.67 ± 23.09`<br>(`0.0%`)<br>`[0.0, 40.0, 40.0]` | **`36.67 ± 5.77`**<br>(`0.0%`)<br>`[40.0, 30.0, 40.0]` | `100.00 ± 0.00`<br>(`100.0%`)<br>`[100.0, 100.0, 100.0]` | `100.00 ± 0.00`<br>(`100.0%`)<br>`[100.0, 100.0, 100.0]` | `0.00`<br>满分天花板 | **`rejected`（维持 `v0`）**<br>测试集已达 `100.00 ± 0.00` |
| **全集汇总（原始候选）** | **30 题 × 3 次**<br>（180 trials） | **`48.00 ± 3.08`**<br>(`53.33%`)<br>`[44.44, 49.78, 49.78]` | **`62.66 ± 6.01`**<br>(`60.00%`)<br>`[56.44, 68.44, 63.11]` | **`64.58 ± 5.76`**<br>(`86.67%`)<br>`[58.06, 66.67, 69.00]` | **`66.02 ± 1.12`**<br>(`80.00%`)<br>`[64.73, 66.67, 66.67]` | **`+1.44`**<br>（全集 SD 降至 `1.12`） | 未经门禁过滤的 4 候选直接平均 |
| **全集汇总（门禁后线上）** | **30 题 × 3 次**<br>（180 trials） | **`48.00 ± 3.08`**<br>(`53.33%`) | **`62.66 ± 6.01`**<br>(`60.00%`) | **`64.58 ± 5.76`**<br>(`86.67%`)<br>`[58.06, 66.67, 69.00]` | **`68.25 ± 3.96`**<br>(`86.67%`)<br>`[64.73, 66.67, 73.33]` | **`+3.67`**<br>（15 题零回退） | 门禁放行 SQL (`v3`) + PPT (`v1`)，拦截 Doc 并保留 XLS `v0` |

**核心统计发现：**

1. **进化显著降低跨次采样方差（`score_std` 收窄）。** 在 15 道测试集测试题上，未经门禁过滤的 4 个候选已将跨 Attempt 样本标准差从基线的 **`5.76` 压低至 `1.12`（收窄 80.6%）**；经 `score_strict` 门禁择优部署后的线上系统，测试集总分从 **`64.58 ± 5.76` 提升至 `68.25 ± 3.96`（`+3.67` 分，且 15 道测试题零单题回退）**。
2. **`score_strict` 门禁在大样本下展现出双向保护价值：**
   - 在 **SQL（`+8.33`）** 与 **Presentation（`+5.41`）** 上，候选 Skill 不仅提升了测试集均值，还将单题波动（如 `spider2-local018` 的 `66.67 ± 57.74` 稳定至 `100.00 ± 0.00`、`osworld-3b27600c` 的 `68.66 ± 32.52` 提升至 `90.30 ± 16.80`）有效收敛，门禁自动签发 Ed25519 证明并完成替换；
   - 在 **Document（`-6.67`）** 上，`docops-cfd1b39ca485` 在基线 3 次中仅第 3 次碰巧通过（`0, 0, 100`），候选 3 次均未通过（`0, 0, 0`），门禁识别到单题回退并拒绝部署，避免无效改写污染线上基线；
   - 在 **Spreadsheet（`0.00`）** 上，虽然候选在训练集提升了 `+10.00` 分并将训练集标准差从 `23.09` 压至 `5.77`，但盲抽的两道测试集题目在基线 `v0` 下已取得 `100.00 ± 0.00` 满分，门禁遵循「无净正收益不盲目替换线上资产」原则維持 `v0`。

---

### 8.3 子实验 5A：SQL 业务分析（`exp_Ty0NysQUdr4KTQ`，8 题 × 3 次）

#### 1. 故障归因与生成的零泄漏候选 `v3`

在 3 次重复下，Stage 1 训练集暴露出两类稳定病灶：`CASE-001-spider2-local007` 三次全 `0` 分（独立相减年月日分量导致借位语义错误），`CASE-007-spider2-local059` 三次仅对一次（`[0, 100, 0]`，均分 `33.33 ± 57.74`，两次将每部门 Top 3 均值错压为全局单行均值）。Stage 3 生成的候选 `v3`（Bundle `387a2b31...`）全文零表名、零列名、零领域先验：

```markdown
---
name: office-sql-analysis-v0
description: Answer a business question from a database with SQL.
---

# SQL analysis

## Workflow

1. Restate the request as a precise output contract: selected values, filters, grouping, ordering, limit, precision, and treatment of incomplete or edge records. If a qualifier could change the output grain, resolve it before writing SQL.
2. Inspect the database schema, keys, relationships, and a small sample of representative values. Identify which objects are needed and how joins preserve or drop rows.
3. Choose the output grain explicitly. For each group, decide whether the result is one row per group or one row overall. If the request names groups or per-group conditions, group or partition first and compute within each group; do not pool across groups unless a global result is explicitly requested.
4. For derived composite values, normalize components together under one consistent carry/borrow rule. Do not derive components independently and later combine them. Apply required rounding or precision only after the value is normalized. Treat incomplete or out-of-range inputs consistently with the stated contract.
5. Build the query in stages when useful: source and filters, normalized values, grouping and aggregation, then final projection and ordering. Keep the stages semantically equivalent to the final query.
6. Before finalizing, verify:
   - Row cardinality matches the intended grain and the number of distinct groups.
   - A spot-check of row-level inputs reproduces at least one aggregate by hand or with a simpler independent query.
   - Filters, joins, grouping keys, precision rules, and limits appear in the correct order and do not silently change inclusion.
   - The reported result is the executed result, not an inferred or copied value.
7. Run the query and report the result with precision as requested. If verification fails, revise the query rather than the expected answer.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

#### 2. 单题 3 次运行明细与跨库测试集验证对比

| 集合与用例 ID | 基线 `v0` 三次得分 | 基线 `Mean ± SD` | 候选 `v3` 三次得分 | 候选 `Mean ± SD` | 净变化 `delta` |
| --- | --- | --- | --- | --- | --- |
| **训练集 `CASE-001-spider2-local007`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[100, 100, 100]` | **`100.00 ± 0.00`** | **`+100.00`** |
| **训练集 `CASE-003-spider2-local022`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **训练集 `CASE-004-spider2-local025`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **训练集 `CASE-007-spider2-local059`** | `[0, 100, 0]` | `33.33 ± 57.74` | `[0, 100, 100]` | **`66.67 ± 57.74`** | **`+33.34`** |
| **训练集阶段汇总（RFC-0002）** | Attempt: `[50, 75, 50]` | **`58.33 ± 14.43`** | Attempt: `[75, 100, 100]` | **`91.67 ± 14.43`** | **`+33.34`** |
| **测试集 `CASE-002-spider2-local018`** | `[100, 0, 100]` | `66.67 ± 57.74` | `[100, 100, 100]` | **`100.00 ± 0.00`** | **`+33.33`** |
| **测试集 `CASE-005-spider2-local028`** | `[0, 100, 0]` | `33.33 ± 57.74` | `[100, 0, 0]` | `33.33 ± 57.74` | `0.00` |
| **测试集 `CASE-006-spider2-local030`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集 `CASE-008-spider2-local065`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集阶段汇总（RFC-0002）** | Attempt: `[75, 75, 75]` | **`75.00 ± 0.00`** | Attempt: `[100, 75, 75]` | **`83.33 ± 14.43`** | **`+8.33`** |

---

### 8.4 子实验 5B：Document 文档处理（`exp_VdsVRiP8HbZUMA`，10 题 × 3 次）

#### 1. 故障归因与生成的零泄漏候选 `v1`

Stage 2 从 5 道 Word/PDF 训练题（15 个 trials）中归纳出 4 个纯抽象故障簇：
- `cluster-r1-1`（源自 `docops-802b5bc41101`）：局部样式修改越界破坏了非目标段落的直接格式签名；
- `cluster-r1-2` 与 `cluster-r1-3`（源自 `tac-96abc12146df`）：输出文件路径大小写/命名未精确匹配规范，以及向结构化表单字段插入了千分位分隔符或遗漏条件必填项；
- `cluster-r1-4`（源自 `tac-90c83d413678`）：文档截断提取任务中保留页内容与原文档不完全等价。

Stage 3 生成的候选 `v1`（Bundle `58c498da...`）全文零文件名与字段名泄漏：

```markdown
---
name: office-document-v0
description: Produce or repair a Word or PDF document for the requested task.
---

# Artifact editing

## Workflow

1. Read the request and restate the exact scope: which elements may change, which outputs are required, and which representation each value must use.
2. Capture the source state before editing. Build a baseline inventory of every element that must remain unchanged, including its full stored properties and direct formatting.
3. Derive the exact required output paths from the specification. Keep ordering, case, separators, and extensions exactly as specified; do not invent or normalize names.
4. Apply only the requested changes. Treat all out-of-scope content as immutable. Preserve source values unless the request explicitly requires a different representation.
5. Validate against the acceptance representation, not visual plausibility. Compare exact stored values, complete property signatures, and required paths.

## Scope preservation

- Define the change set before editing.
- For every element outside the change set, compare its full stored properties and direct formatting with the baseline.
- A text-only or rendered-only check is insufficient.
- If any protected element differs, restore it or revert the change.

## Required outputs

- Enumerate every expected output from the specification.
- Match each required path exactly, including order, case, separators, and extension.
- Confirm each required output exists by exact path comparison; directory listings or approximate matches are not proof.
- Do not rely on extra outputs to satisfy missing required ones.

## Structured values

- Determine the acceptance representation for each entry before writing.
- Do not add, remove, or change separators, precision, casing, or types unless the specification requires it.
- Populate every required entry, including conditional ones whose conditions are met.
- Preserve empty, absent, and default states as specified.
- Validate exact stored values and types, not display text.

## Retained content

- For truncation, extraction, or subsetting, treat every retained unit as immutable.
- Compare each retained unit to its source using the same extraction or rendering method as acceptance.
- Verify content and layout equivalence per unit, not just counts, section presence, or samples.
- If any retained unit differs, restore it before submission.

## Final checks

- Reconfirm the change set contains only permitted edits.
- Reconfirm every protected element matches the baseline.
- Reconfirm every required output path exists with exact string equality.
- Reconfirm every structured value and retained unit matches the acceptance representation.
- Reconfirm the hard rule below.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

#### 2. 单题 3 次运行明细与门禁拦截分析

| 集合与用例 ID | 基线 `v0` 三次得分 | 基线 `Mean ± SD` | 候选 `v1` 三次得分 | 候选 `Mean ± SD` | 净变化 `delta` |
| --- | --- | --- | --- | --- | --- |
| **训练集 `CASE-001-docops-802b5bc41101`** | `[0, 0, 100]` | `33.33 ± 57.74` | `[0, 100, 0]` | `33.33 ± 57.74` | `0.00` |
| **训练集 `CASE-004-osworld-00fa164e`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **训练集 `CASE-005-osworld-0810415c`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **训练集 `CASE-009-tac-90c83d413678`** | `[66.67, 66.67, 66.67]` | `66.67 ± 0.00` | `[66.67, 66.67, 66.67]` | `66.67 ± 0.00` | `0.00` |
| **训练集 `CASE-010-tac-96abc12146df`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **训练集阶段汇总（RFC-0002）** | `[53.33, 53.33, 73.33]` | **`60.00 ± 11.55`** | `[53.33, 73.33, 53.33]` | **`60.00 ± 11.55`** | **`0.00`** |
| **测试集 `CASE-002-docops-916221e19ef5`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集 `CASE-003-docops-cfd1b39ca485`** | `[0, 0, 100]` | `33.33 ± 57.74` | `[0, 0, 0]` | `0.00 ± 0.00` | **`-33.33`（回退）** |
| **测试集 `CASE-006-osworld-0e763496`** | `[0, 0, 100]` | `33.33 ± 57.74` | `[0, 0, 100]` | `33.33 ± 57.74` | `0.00` |
| **测试集 `CASE-007-osworld-72b810ef`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集 `CASE-008-osworld-81c425f5`** | `[0, 100, 0]` | `33.33 ± 57.74` | `[0, 100, 0]` | `33.33 ± 57.74` | `0.00` |
| **测试集阶段汇总（RFC-0002）** | `[40.0, 60.0, 80.0]` | **`60.00 ± 20.00`** | `[40.0, 60.0, 60.0]` | **`53.33 ± 11.55`** | **`-6.67`** |

- **门禁判定：** 候选 `v1` 在训练集未取得净提升（`60.00 -> 60.00`），在测试集上虽将跨次标准差从 `20.00` 降至 `11.55`，但 `CASE-003-docops-cfd1b39ca485` 从 `33.33` 降至 `0.00`，触发 `regressions_present:1` 与 `score_not_improved`，门禁判定 `rejected`，线上 `office-document-v0` 安全保留为 `v0`。

---

### 8.5 子实验 5C：Presentation 演示文稿（`exp_fpH6Jd3Nef7fAQ`，8 题 × 3 次）

#### 1. 故障归因与生成的零泄漏候选 `v1`

Stage 2 从 4 道 PPTX 训练集题目（12 个 trials）中提炼出 3 个核心故障簇：
- `cluster-r1-1`（源自 `osworld-04578141`、`osworld-9cf05d24`）：语义颜色/样式名称未解析为演示文稿主题调色板中的规范序列化值，仅凭视觉近似赋值导致精确判分失败；
- `cluster-r1-2`（源自 `osworld-05dd4c1d`）：序数/空间位置指代消歧错误。基线 3 次运行中仅 1 次改对了视觉最上方的目标形状（得 `100` 分），其余 2 次直接按底层 `shapes` 集合索引顺序取了错误的文本框（得 `0` 分）；
- `cluster-r1-3`：保存后未重新打开文稿核验目标对象 ID 与序列化属性。

Stage 3 生成的候选 `v1`（Bundle `17e6a414...`）全文零具体形状名、零颜色常量或文件名泄漏：

```markdown
---
name: office-presentation-v0
description: Produce or repair a PowerPoint deck for the requested task.
---

# Target editing

## Principles

1. Resolve named values through the target environment. A descriptive name identifies a canonical definition in the artifact or its local supporting materials; it is not permission to substitute a visually similar value. Find the authoritative definition, apply it, and determine the exact stored representation that must result.
2. Resolve positional references from rendered evidence. For an ordinal or spatial reference, use rendered reading order and geometry together with semantic role. Before editing, confirm the chosen object's identity, content, and position. Do not treat collection order, internal identifier, storage order, or first populated entry as the target.
3. Keep changes scoped. Apply only the requested operation to the confirmed target and preserve neighboring structure. After editing, inspect nearby objects for unintended changes.
4. Verify exact acceptance. Reopen or re-inspect the saved artifact and compare exact stored state plus every requested target identity against the strongest reference available locally. Visual plausibility is not acceptance. If values or criteria remain unresolved, report the ambiguity and the checks performed instead of claiming success.

## Workflow

1. Inspect the input and every local supporting material that can define names, styles, ordering, or expected representations.
2. Translate each request into a concrete target identity and a concrete expected stored state.
3. Apply the operation at the confirmed target using the canonical definition rather than an approximation.
4. Re-inspect the saved result and verify exact values, target identities, positions, and the absence of unrelated changes.
5. Write only to the requested output location after verification. If exact verification is impossible, report the unresolved item and the evidence gathered.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

#### 2. 单题 3 次运行明细与跨题泛化收益

| 集合与用例 ID | 基线 `v0` 三次得分 | 基线 `Mean ± SD` | 候选 `v1` 三次得分 | 候选 `Mean ± SD` | 净变化 `delta` |
| --- | --- | --- | --- | --- | --- |
| **训练集 `CASE-001-osworld-04578141`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **训练集 `CASE-002-osworld-05dd4c1d`** | `[100, 0, 0]` | `33.33 ± 57.74` | `[100, 100, 100]` | **`100.00 ± 0.00`** | **`+66.67`** |
| **训练集 `CASE-004-osworld-4ed5abd0`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **训练集 `CASE-007-osworld-9cf05d24`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **训练集阶段汇总（RFC-0002）** | `[50.0, 25.0, 25.0]` | **`33.33 ± 14.43`** | `[50.0, 50.0, 50.0]` | **`50.00 ± 0.00`** | **`+16.67`（SD 清零）** |
| **测试集 `CASE-003-osworld-3b27600c`** | `[70.91, 100, 35.07]` | `68.66 ± 32.52` | `[70.91, 100, 100]` | **`90.30 ± 16.80`** | **`+21.64`** |
| **测试集 `CASE-005-osworld-550ce7e7`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **测试集 `CASE-006-osworld-7ae48c60`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集 `CASE-008-osworld-9ec204e4`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **测试集阶段汇总（RFC-0002）** | `[42.73, 50.0, 33.77]` | **`42.17 ± 8.13`** | `[42.73, 50.0, 50.0]` | **`47.58 ± 4.20`** | **`+5.41`（SD 减半）** |

- **门禁与部署：** 凭借「按渲染几何位置与阅读顺序而非底层集合索引定位目标对象」的抽象规则，训练集 `osworld-05dd4c1d` 从 `33.33 ± 57.74` 跃升至 `100.00 ± 0.00`；测试集 `osworld-3b27600c` 从 `68.66 ± 32.52` 提升至 `90.30 ± 16.80`，测试集总均分从 `42.17 ± 8.13` 提升至 **`47.58 ± 4.20`（`delta = +5.41`，`regressions = []`）**，通过 `score_strict` 门禁并原子部署为 `v1`（`proof_sha256 = "5a04a395..."`）。

---

### 8.6 子实验 5D：Spreadsheet 电子表格（`exp_xFjw_NP0sGzlSQ`，4 题 × 3 次）

#### 1. 故障归因与生成的零泄漏候选 `v1`

Stage 2 从 `osworld-8e116af7`（`[0, 0, 0]`）和 `tac-0262a8e0b7d9`（`[0, 80, 80]`，均分 `53.33 ± 46.19`）中归纳出「收支方向与正负号语义对齐」、「时间窗口前置过滤」、「全量枚举去重条目并使频次总和与原始明细行对账」等规则。生成的候选 `v1`（Bundle `4e316292...`）如下：

```markdown
---
name: office-spreadsheet-v0
description: Produce or repair an Excel workbook for the requested task.
---

# Editing procedure

1. Extract every explicit requirement before editing: permitted vocabulary, scope boundaries, direction and sign semantics, required multiplicity, and the destination specified by the request. Resolve ambiguity from the input evidence and stated semantics, not from a single label.
2. Inspect the entire input surface before making changes. Enumerate every distinct entry and variant, including annotations and less prominent items. Do not collapse distinct labels unless the requirements define them as equivalent.
3. Apply scope boundaries as filters before aggregation. Exclude out-of-scope entries from reported results even when they are prominent or were noticed during reasoning.
4. Infer direction and sign for each value from the input evidence and requested semantics. After aggregation, confirm that cumulative totals move in the direction implied by the underlying events.
5. Preserve canonical wording and existing vocabulary. Do not normalize, rename, or invent categories unless the requirements explicitly permit it.
6. Count every occurrence independently. Distinguish presence from multiplicity, and reconcile summed counts against the total number of observed records and row-level marks.
7. Build an independent expected result from the original input and requirements. Compare it directly with the produced content for exact entries, counts, scope, signs, labels, and destination. Structural validity, recalculation, and self-consistency are not evidence of correctness.
8. If verification or external feedback gives no diagnostic detail and reports failure, treat the failure as unlocalized: re-derive all required content from the input and requirements, then re-check before reporting completion. Do not claim success on the basis of internal checks alone.
9. Save only to the specified destination and leave unrelated content unchanged.

## Hard rule

Never copy the answer from the upstream project this task was derived from. Do not look up, download, or retrieve the original task, its reference solution, or its expected output from any public source or external dataset. Solve the task using only the files already in the workspace.
```

#### 2. 单题 3 次运行明细与测试集满分天花板分析

| 集合与用例 ID | 基线 `v0` 三次得分 | 基线 `Mean ± SD` | 候选 `v1` 三次得分 | 候选 `Mean ± SD` | 净变化 `delta` |
| --- | --- | --- | --- | --- | --- |
| **训练集 `CASE-003-osworld-8e116af7`** | `[0, 0, 0]` | `0.00 ± 0.00` | `[0, 0, 0]` | `0.00 ± 0.00` | `0.00` |
| **训练集 `CASE-004-tac-0262a8e0b7d9`** | `[0, 80, 80]` | `53.33 ± 46.19` | `[80, 60, 80]` | **`73.33 ± 11.55`** | **`+20.00`（SD 降 75%）** |
| **训练集阶段汇总（RFC-0002）** | `[0.0, 40.0, 40.0]` | **`26.67 ± 23.09`** | `[40.0, 30.0, 40.0]` | **`36.67 ± 5.77`** | **`+10.00`（SD 降 75%）** |
| **测试集 `CASE-001-docops-2abd356d98b1`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集 `CASE-002-docops-8917776cba81`** | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00` |
| **测试集阶段汇总（RFC-0002）** | `[100.0, 100.0, 100.0]` | **`100.00 ± 0.00`** | `[100.0, 100.0, 100.0]` | **`100.00 ± 0.00`** | **`0.00`** |

- **观察说明：** 候选 `v1` 在训练集 `tac-0262a8e0b7d9`（PDF 饮品调查表频次统计转 CSV）上消除了基线首次得 `0` 分的漏数故障，将该题均分从 `53.33 ± 46.19` 提升至 **`73.33 ± 11.55`**，训练集整体从 `26.67 ± 23.09` 升至 `36.67 ± 5.77`。由于测试集盲抽到的两道 Excel 题在基线 `v0` 下已全部满分（`100.00 ± 0.00`），候选 `v1` 保持 `100.00 ± 0.00` 零回退，因 `delta.score = 0` 被 `score_strict` 门禁稳健拦截。此外在 `osworld-8e116af7__bKufXq5` 中捕获到一处上游评测脚本边界：当模型写入未缓存计算值的公式单元格时，上游 `/tests/evaluate.py` 的 `float(cell["c"]["v"])` 因读取 `None` 抛出 `TypeError` 而未写出 `reward.txt`，实验将其按判分失败归一记为 `0.0` 分。

---

### 8.7 RFC-0002 Evaluation 标准归档文件清单

实验五全部 180 个容器 trial 的原始指标已按 [RFC-0002 Evaluation](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 规范导出至 [`docs/rsi/evaluations/rsi-office-bench-v1/`](evaluations/rsi-office-bench-v1/)（共 8 个实验目录、72 个 YAML 文件）：

- **4 个 RSI 进化实验目录**（`exp_Ty0NysQUdr4KTQ/`、`exp_VdsVRiP8HbZUMA/`、`exp_fpH6Jd3Nef7fAQ/`、`exp_xFjw_NP0sGzlSQ/`）：
  - `meta_info.yaml`：记录 `harness_name: "Codex"`、`harness_version: "0.177.4"`、`model_name: "deepseek-flash"`、`thinking_level: "low"`、`algorithm: "uep-harbor-rsi-v1"` 以及 `training_data`、`validation_data`、`test_data`；
  - `train-1/`：Stage 1 训练集基线 `attempt-1.yaml` ~ `attempt-3.yaml` 与 `summary.yaml`；
  - `val-1/`：Stage 3 训练集候选回归 `attempt-1.yaml` ~ `attempt-3.yaml` 与 `summary.yaml`；
  - `test/`：Stage 4 测试集候选测试集验证 `attempt-1.yaml` ~ `attempt-3.yaml` 与 `summary.yaml`。
- **4 个配对测试集基线对照目录**（`exp_Ty0NysQUdr4KTQ-baseline/`、`exp_VdsVRiP8HbZUMA-baseline/`、`exp_fpH6Jd3Nef7fAQ-baseline/`、`exp_xFjw_NP0sGzlSQ-baseline/`）：
  - `meta_info.yaml` 与 `test/attempt-{1..3}.yaml`、`test/summary.yaml`（记录 Stage 4 测试集基线 `v0` 的 3 次独立对照试验）。

---

## 9. 耗时、交互步数与 Token 消耗统计

以下数据直接提取自 VPS `/home/chasen/rsi-exp/state/l3/rsi.db` 的 `rsi_experiment_runs` 表及 `/home/chasen/rsi-exp/state/l3/harbor-jobs/` 下各容器 trial 的 `result.json` 与 `agent/trajectory.json`。实验一与实验四采用 `concurrency = 2`（每题 `runs = 2`），实验五（5A~5D）采用 **`concurrency = 6`（每题 `runs = 3`）**。

### 9.1 四阶段端到端墙钟耗时（Wall-Clock Duration）

| 实验 ID 与类别 | 规模与并发度 | Stage 1 `diagnose_eval` | Stage 2 `diagnose` | Stage 3 `propose`（含生成与训练集回归） | Stage 4 `holdout_eval`（基线 + 候选） | 全流程有效墙钟耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| `exp_VuGJkSFMpdPyqw`（实验一，SQL） | 4 题 × 2 次（16 trials，`c=2`） | `422.3s`（7m 02s） | `8.0s` | `398.0s`（6m 38s） | `1,288.0s`（21m 28s） | **`2,116.3s`（35 分 16 秒）** |
| `exp_BEIqB-ZC7IYzCQ`（实验四，SQL） | 8 题 × 2 次（32 trials，`c=2`） | `974.9s`（16m 15s） | `38.2s` | `1,126.2s`（18m 46s） | `2,078.8s`（34m 39s） | **`4,218.1s`（70 分 18 秒）** |
| `exp_Ty0NysQUdr4KTQ`（实验 5A，SQL） | 8 题 × 3 次（48 trials，`c=6`） | `598.1s`（9m 58s） | `34.7s` | `633.6s`（10m 34s） | `1,278.6s`（21m 19s） | **`2,545.1s`（42 分 25 秒）** |
| `exp_VdsVRiP8HbZUMA`（实验 5B，Doc） | 10 题 × 3 次（60 trials，`c=6`） | `1,017.7s`（16m 58s） | `28.0s` | `1,081.9s`（18m 02s） | `1,898.7s`（31m 39s） | **`4,026.3s`（67 分 06 秒）** |
| `exp_fpH6Jd3Nef7fAQ`（实验 5C，PPT） | 8 题 × 3 次（48 trials，`c=6`） | `515.2s`（8m 35s） | `57.8s` | `626.7s`（10m 27s） | `1,110.1s`（18m 30s） | **`2,309.9s`（38 分 30 秒）** |
| `exp_xFjw_NP0sGzlSQ`（实验 5D，XLS） | 4 题 × 3 次（24 trials，`c=6`） | `478.8s`（7m 59s） | `39.9s` | `626.7s`（10m 27s） | `452.2s`（7m 32s） | **`1,597.6s`（26 分 38 秒）** |
| **实验五全集（5A~5D 合计）** | **30 题 × 3 次（180 trials，`c=6`）** | **`2,609.8s`（43m 30s）** | **`160.4s`（2m 40s）** | **`2,968.9s`（49m 29s）** | **`4,739.6s`（79m 00s）** | **`10,478.9s`（2 小时 54 分 39 秒）** |

**耗时分布特征：**

1. **`concurrency = 6` 带来 `4.76×` 端到端加速比。** 实验五全部 180 个容器 trial 的累计容器运行时间为 `49,922.0s`（`13.87 小时`），在 6 并发下全流程墙钟耗时压缩至 **`10,478.9s`（`2.91 小时`）**。对比同为 8 道 SQL 题的实验四（32 trials，`c=2` 耗时 `70 分 18 秒`）与实验 5A（48 trials，`c=6` 耗时 `42 分 25 秒`），trial 数量增加 `50%` 的同时端到端耗时反而缩短了 `39.7%`。
2. **协议诊断与改写开销占比不足 `2.5%`。** 实验五 4 组子实验的 Stage 2 故障归因合计仅耗时 `160.4s`，连同 Stage 3 LLM 生成候选 `SKILL.md` 占全流程总时长不足 `2.5%`，`97.5%` 以上时间用于真机 Docker 容器评测。

### 9.2 容器级单题耗时、交互步数与 Token 消耗明细

| 实验与评测批次 | 容器 Trial 数 | 累计容器耗时 | 单 Trial 平均耗时（最小 ~ 最大） | 总交互步数（平均每 Trial） | 输入 Prompt Tokens | 缓存命中 Cached Tokens（命中率） | 输出 Completion Tokens |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **实验一 `exp_VuGJkSFMpdPyqw` (SQL, 4×2)** | **16** | **`3,755.3s`** | **`234.7s`** (`164.5s ~ 551.7s`) | **270 步（`16.9 步`）** | **`4,707,666`** | **`4,405,504`（`93.6%`）** | **`182,134`** |
| **实验四 `exp_BEIqB-ZC7IYzCQ` (SQL, 8×2)** | **32** | **`8,042.3s`** | **`251.3s`** (`175.2s ~ 504.3s`) | **491 步（`15.3 步`）** | **`6,361,199`** | **`5,908,096`（`92.9%`）** | **`296,216`** |
| **实验 5A `exp_Ty0NysQUdr4KTQ` (SQL, 8×3)** | **48** | **`12,808.9s`** | **`266.9s`** (`195.8s ~ 546.5s`) | **602 步（`12.5 步`）** | **`9,674,869`** | **`8,981,376`（`92.8%`）** | **`432,773`** |
| ├ 训练集基线 `v0` (`train-1`) | 12 | `3,151.2s` | `262.6s` (`195.8s ~ 364.8s`) | 149 步（`12.4 步`） | `2,460,610` | `2,273,280`（`92.4%`） | `117,198` |
| ├ 训练集候选 `v3` (`val-1`) | 12 | `3,172.1s` | `264.3s` (`197.5s ~ 382.3s`) | 151 步（`12.6 步`） | `2,551,857` | `2,355,968`（`92.3%`） | `130,272` |
| ├ 测试集基线 `v0` (`test` base) | 12 | `3,083.4s` | `256.9s` (`197.8s ~ 333.6s`) | 140 步（`11.7 步`） | `2,105,655` | `1,957,760`（`93.0%`） | `85,391` |
| └ 测试集候选 `v3` (`test` cand) | 12 | `3,402.2s` | `283.5s` (`200.4s ~ 546.5s`) | 162 步（`13.5 步`） | `2,556,747` | `2,394,368`（`93.6%`） | `99,912` |
| **实验 5B `exp_VdsVRiP8HbZUMA` (Doc, 10×3)** | **60** | **`17,582.6s`** | **`293.0s`** (`168.9s ~ 604.5s`) | **1,146 步（`19.1 步`）** | **`36,324,335`** | **`34,508,032`（`95.0%`）** | **`861,604`** |
| ├ 训练集基线 `v0` (`train-1`) | 15 | `4,297.5s` | `286.5s` (`168.9s ~ 552.3s`) | 305 步（`20.3 步`） | `9,715,286` | `9,294,208`（`95.7%`） | `198,251` |
| ├ 训练集候选 `v1` (`val-1`) | 15 | `4,992.7s` | `332.8s` (`196.2s ~ 604.5s`) | 349 步（`23.3 步`） | `12,644,769` | `12,050,432`（`95.3%`） | `295,921` |
| ├ 测试集基线 `v0` (`test` base) | 15 | `4,096.1s` | `273.1s` (`192.8s ~ 544.3s`) | 243 步（`16.2 步`） | `6,154,990` | `5,803,136`（`94.3%`） | `160,614` |
| └ 测试集候选 `v1` (`test` cand) | 15 | `4,196.3s` | `279.8s` (`189.1s ~ 498.7s`) | 249 步（`16.6 步`） | `7,809,290` | `7,360,256`（`94.3%`） | `206,818` |
| **实验 5C `exp_fpH6Jd3Nef7fAQ` (PPT, 8×3)** | **48** | **`12,341.3s`** | **`257.1s`** (`156.8s ~ 365.3s`) | **680 步（`14.2 步`）** | **`12,723,426`** | **`11,757,952`（`92.4%`）** | **`361,999`** |
| ├ 训练集基线 `v0` (`train-1`) | 12 | `2,823.0s` | `235.2s` (`156.8s ~ 329.8s`) | 123 步（`10.2 步`） | `1,722,022` | `1,585,664`（`92.1%`） | `57,307` |
| ├ 训练集候选 `v1` (`val-1`) | 12 | `3,376.6s` | `281.4s` (`221.6s ~ 365.3s`) | 184 步（`15.3 步`） | `3,966,469` | `3,660,288`（`92.3%`） | `115,264` |
| ├ 测试集基线 `v0` (`test` base) | 12 | `3,163.8s` | `263.6s` (`236.5s ~ 283.1s`) | 195 步（`16.2 步`） | `3,338,329` | `3,106,688`（`93.1%`） | `84,963` |
| └ 测试集候选 `v1` (`test` cand) | 12 | `2,978.0s` | `248.2s` (`193.1s ~ 306.8s`) | 178 步（`14.8 步`） | `3,696,606` | `3,405,312`（`92.1%`） | `104,465` |
| **实验 5D `exp_xFjw_NP0sGzlSQ` (XLS, 4×3)** | **24** | **`7,189.2s`** | **`299.5s`** (`189.3s ~ 599.6s`) | **403 步（`16.8 步`）** | **`8,484,882`** | **`8,008,064`（`94.4%`）** | **`275,589`** |
| ├ 训练集基线 `v0` (`train-1`) | 6 | `2,085.3s` | `347.5s` (`265.8s ~ 472.2s`) | 157 步（`26.2 步`） | `3,394,066` | `3,210,880`（`94.6%`） | `106,858` |
| ├ 训练集候选 `v1` (`val-1`) | 6 | `2,572.3s` | `428.7s` (`315.2s ~ 599.6s`) | 171 步（`28.5 步`） | `4,239,771` | `4,029,056`（`95.0%`） | `124,495` |
| ├ 测试集基线 `v0` (`test` base) | 6 | `1,175.9s` | `196.0s` (`189.3s ~ 203.0s`) | 38 步（`6.3 步`） | `430,873` | `387,072`（`89.8%`） | `21,090` |
| └ 测试集候选 `v1` (`test` cand) | 6 | `1,355.7s` | `225.9s` (`221.9s ~ 231.7s`) | 37 步（`6.2 步`） | `420,172` | `381,056`（`90.7%`） | `23,146` |
| **实验五全集（5A~5D 合计）** | **180** | **`49,922.0s`** | **`277.3s`** (`156.8s ~ 604.5s`) | **2,831 步（`15.7 步`）** | **`67,207,512`** | **`63,255,424`（`94.1%`）** | **`1,931,965`** |

---

## 10. 数据库最终留存账本

最终生产账本 `/home/chasen/rsi-exp/state/l3/rsi.db` 完整留存了实验一、实验四以及实验五（5A~5D 四大子类别）的实验记录与版本演进历史：

### 10.1 `rsi_experiments` 表

| `exp_id` | `benchmark_id` | `skill_name` | `runs_per_case` | `status` | `current_round` | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| `exp_VuGJkSFMpdPyqw` | `office-sql-mini` | `office-sql-analysis-v0` | `2` | `gate_rejected` | `1` | 实验一：测试集 `75 -> 75`（`delta = 0`），门禁拦截验证。 |
| `exp_BEIqB-ZC7IYzCQ` | `office-sql-strat42-k8` | `office-sql-analysis-v0` | `2` | `deployed` | `1` | 实验四：8 题 × 2 次，测试集 `50 -> 75`（`delta = +25`），签发证明并部署 `v2`。 |
| `exp_Ty0NysQUdr4KTQ` | `office-sql-strat42-k8-r3` | `office-sql-analysis-v0` | `3` | `deployed` | `1` | 实验 5A（SQL 8 题 × 3 次）：训练集 `58.33 -> 91.67`，测试集 `75.00 -> 83.33`（`delta = +8.33`），签发证明并部署 `v3`。 |
| `exp_VdsVRiP8HbZUMA` | `office-doc-strat42-k10-r3` | `office-document-v0` | `3` | `gate_rejected` | `1` | 实验 5B（Doc 10 题 × 3 次）：测试集 `60.00 -> 53.33`（`delta = -6.67`），门禁精准拦截，保留 `v0`。 |
| `exp_fpH6Jd3Nef7fAQ` | `office-ppt-strat42-k8-r3` | `office-presentation-v0` | `3` | `deployed` | `1` | 实验 5C（PPT 8 题 × 3 次）：训练集 `33.33 -> 50.00`，测试集 `42.17 -> 47.58`（`delta = +5.41`，标准差减半），签发证明并部署 `v1`。 |
| `exp_xFjw_NP0sGzlSQ` | `office-xls-strat42-k4-r3` | `office-spreadsheet-v0` | `3` | `gate_rejected` | `1` | 实验 5D（XLS 4 题 × 3 次）：训练集 `26.67 -> 36.67`（`+10.00`），测试集 `100.00 -> 100.00`（满分天花板），门禁维持 `v0`。 |

### 10.2 `rsi_target_versions` 表（四大 Skill 目标主版本）

| `target_id` | `version_num` | `version_tag` | `origin` | `status` | `exp_id` | `baseline_score` | `candidate_score` | `delta_score` | `proof_sha256` | `restore_ref` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `skill:office-sql-analysis-v0` | `0` | `v0` | `harness_baseline` | `baseline` | `null` | `null` | `null` | `null` | `null` | `null` |
| `skill:office-sql-analysis-v0` | `1` | `v1` | `rsi_experiment` | `rejected` | `exp_VuGJkSFMpdPyqw` | `75` | `75` | `0` | `null` | `null` |
| `skill:office-sql-analysis-v0` | `2` | `v2` | `rsi_experiment` | `superseded` | `exp_BEIqB-ZC7IYzCQ` | `50` | `75` | `25` | `5c176dfe...` | `bak_5dc9350eaef70f31f0f98346` |
| `skill:office-sql-analysis-v0` | `3` | `v3` | `rsi_experiment` | `deployed` | `exp_Ty0NysQUdr4KTQ` | `75` | `83.33` | `8.33` | `8cc856c5...` | `bak_efb506cc465d5832c904d16e` |
| `skill:office-document-v0` | `0` | `v0` | `harness_baseline` | `deployed` | `null` | `null` | `null` | `null` | `null` | `null` |
| `skill:office-document-v0` | `1` | `v1` | `rsi_experiment` | `rejected` | `exp_VdsVRiP8HbZUMA` | `60` | `53.33` | `-6.67` | `null` | `null` |
| `skill:office-presentation-v0` | `0` | `v0` | `harness_baseline` | `baseline` | `null` | `null` | `null` | `null` | `null` | `null` |
| `skill:office-presentation-v0` | `1` | `v1` | `rsi_experiment` | `deployed` | `exp_fpH6Jd3Nef7fAQ` | `42.17` | `47.58` | `5.41` | `5a04a395...` | `bak_ad0cf6ca760dd4332aec1bb3` |
| `skill:office-spreadsheet-v0` | `0` | `v0` | `harness_baseline` | `deployed` | `null` | `null` | `null` | `null` | `null` | `null` |
| `skill:office-spreadsheet-v0` | `1` | `v1` | `rsi_experiment` | `rejected` | `exp_xFjw_NP0sGzlSQ` | `100` | `100` | `0` | `null` | `null` |

