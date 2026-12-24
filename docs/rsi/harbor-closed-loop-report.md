# Harbor 基准集 RSI 闭环实验报告：五轮迭代与规模化验证

> 数据来源：VPS 
>
> `vps9.dev.qying.site`
>
>  的 
>
> `rsi.db`
>
> 、Harbor 
>
> `result.json`
>
>  与容器轨迹。原始逐轮记录见同目录 
>
> `harbor-closed-loop-experiments.md`
>
> ，架构设计见 
>
> `archive/rsi-api-standalone-design.md`
>
> ，组件验收见 
>
> `archive/rsi-api-verification.md`
>
> ，RFC-0002 归档见 
>
> `evaluations/rsi-office-bench-v1/`
>
> 。

## 目录



* 摘要

*

1. 方法与判定标准

*

1. 五轮演进：从门禁验证到零污染测试集验证

*

1. 实验五：30 题 × 3 次规模化结果

*

1. 成本与效率

*

1. 结论、局限与下一步

* 附录 A. SQL 用例索引

* 附录 B. 候选 Skill 全文

* 附录 C. 实验五逐题明细与归档

* 附录 D. 数据库账本与审计信息

* 附录 E. 环境与复现信息

## 摘要

RSI 闭环让系统根据评测失败自动改写技能文件，再用未见过的测试集题目决定新版本能否上线。本实验在隔离 Docker 容器中运行这套流程，从 4 道 SQL 题的小样本开始，经过五轮迭代扩展到 SQL、文档、演示文稿和电子表格四个模态。实验五共使用 30 道题，每题独立运行 3 次，产生 180 个容器 trial。

实验得到四方面结果。



1. 门禁按同一套标准处理所有候选。只有测试集均分提升且没有单题回退的版本才能上线，因此 SQL 和演示文稿的新版本完成部署，出现单题回退的文档候选和没有净收益的电子表格候选都被拦下，线上技能继续使用旧版。门禁择优后，15 道测试集题目的总分从 `64.58 ± 5.76` 变为 `68.25 ± 3.96`，标准差收窄，且没有任何一道题回退。

2. 实验逐步排除了答案泄漏和人工先验。实验二的候选把真实字段名写进技能文件，训练集题目和测试集题目还共用同一张表；实验三禁止输出表名、列名和字面值，并把训练集数据库与测试集数据库拆开。代码自查发现提示词仍残留人工 SQL 经验，该轮结果随后回滚；实验四彻底删除预置的领域经验。在数据库完全不重合的测试集验证中，测试集均分从 `50` 提升到 `75`。

3. 容器评测占用了绝大部分机时。实验五的 180 个 trial 累计运行 13.87 小时，在 6 并发下端到端墙钟为 2.91 小时；故障诊断和候选生成等模型调用只占很小比例，实验四这部分合计约占墙钟的 `1.42%`。

4. 样本量决定了结论的强度边界。每个模态的题量和重复次数都有限，电子表格测试集还全部是满分，因此 `+3.67` 等数字只能作为描述性结果，不能当作统计显著的提升。

## 1. 方法与判定标准

### 1.1 四阶段闭环

每个实验依次运行四个阶段。



1. 诊断评测 `diagnose_eval` 在训练集上运行当前线上技能文件（Skill），保存每道题的得分和容器轨迹。

2. 故障归因 `diagnose` 让模型阅读失败轨迹，把同类错误归纳成可以迁移到其他题目的故障簇，归纳时不能引用具体表名、字段或字面值。

3. 候选生成与诊断回归 `propose` 根据故障簇写出新版技能，并立刻在训练集上重跑，确认候选修复了已经出现的失败。

4. 测试集验证与门禁 `holdout_eval` 在测试集上同时运行基线和候选，再由 `score_strict` 门禁决定是否部署。

只有门禁通过，负责评测与实验管理的 L3 服务（`rsi-server`）才签发 Ed25519 `VerificationProof`，负责部署的 L2 适配器（`rsi-adapter`）才用新文件原子替换线上技能并自动备份旧版本。未通过的候选不会改动线上文件，L3 审计库会留下 `denied` 记录。

训练集来自基准的官方 `train` 划分，测试集来自 `test` 划分。实验三开始，两侧使用的数据库完全不重合；实验四开始，归因提示词中也不再预置目标领域的经验。

### 1.2 门禁策略 `score_strict`

候选必须同时满足两个条件才能通过：测试集均分净变化 `delta.score > 0`，并且不存在任何单题回退，即 `regressions = []`。

实验一的测试集均分为 `75 -> 75`，净变化为 0，因此门禁判定 `rejected`。直接调用部署接口会返回 HTTP `422 verification_gate_failed`，审计日志写入 `denied`，磁盘上的 `v0` 文件保持不变，拦截链路和审计留档由此得到验证。

### 1.3 统计口径对齐 RFC-0002

实验五按 [RFC-0002 Evaluation](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/) 执行，每题独立运行 `n = 3` 次。设某阶段有 $M$ 道题，第 $j$ 次试验总分为 $S_j = \frac{1}{M}\sum_{i=1}^{M}s_{i,j}$，报告三个指标：



* 阶段平均分：$\bar{S} = \frac{1}{3}\sum_{j=1}^{3}S_j$；

* 样本标准差：$\text{score\_std} = \sqrt{\frac{1}{3-1}\sum_{j=1}^{3}(S_j-\bar{S})^2}$；

* 至少通过一次率：$\text{pass@3} = \frac{100}{M}\sum_{i=1}^{M}\mathbb{I}(\max_j s_{i,j}=100)$。

实验一与实验四每题运行 2 次，只报告均分，不计算跨次样本标准差。

### 1.4 基准、模型与模态清洗

所有 trial 都在隔离 Docker 容器中运行 `codex exec --dangerously-bypass-approvals-and-sandbox`。评测模型和实验模型统一为 `deepseek-flash`，思考档位为 `low`；并发度在实验一、四中为 2，实验五提升到 6。

本文中的一个 trial 指一道题在一个隔离容器中的一次完整运行。实验五覆盖 `rsi-office-bench-v1` 的四个模态。盘点题目时发现，部分标为 `document` 的题实际要求操作表格或演示文稿，直接按原分类挂载技能会把错误的技能文件放进容器。抽样前因此以 `task.toml` 中的 `rsi_skill` 字段为准重新对齐模态，对齐后的有效题池为 SQL 26 题、文档 41 题、演示文稿 29 题、电子表格 11 题。

## 2. 五轮演进：从门禁验证到零污染测试集验证



| 轮次与实验 ID               | 规模                    | 训练集变化                             | 测试集变化                              | 污染控制                 | 核心结论                                         |
| ---------------------- | --------------------- | --------------------------------- | ---------------------------------- | -------------------- | -------------------------------------------- |
| 一 `exp_VuGJkSFMpdPyqw` | 4 题 × 2 次，16 trials   | 基线 `37.5`                         | `75 -> 75`，`delta = 0`             | 未触发有效改写              | 门禁拦截零收益候选；暴露诊断证据缺失与 Agent 不读 Skill 两个工程问题。   |
| 二 `exp_97TA2fNtuqTojg` | 4 题 × 2 次，16 trials   | 两题基线均为 `0`                        | `0 -> 50`，`delta = +50`            | **违规泄漏字段名**，且诊断与保留同库 | 正向闭环首次跑通，但提分依赖抄写真实字段与同表配对，不能作为跨库能力证据。        |
| 三 `exp_qcpxE6CrQLXdHg` | 6 题 × 2 次，24 trials   | `83.33 -> 100`                    | `83.33 -> 100`，`delta = +16.67`    | 零表名、零列名、零字面值         | 禁止具体标识符并跨库随机抽题后仍有提升；随后自查发现提示词残留 SQL 先验，主动回滚。 |
| 四 `exp_BEIqB-ZC7IYzCQ` | 8 题 × 2 次，32 trials   | `37.5 -> 75.0`                    | `50 -> 75`，`delta = +25`           | 零泄漏、零领域先验            | 分层抽样保证失败信号与防回退锚点，测试集验证未知库通过门禁并部署。               |
| 五 四个子实验                | 30 题 × 3 次，180 trials | 全集 `48.00 ± 3.08 -> 62.66 ± 6.01` | 门禁后 `64.58 ± 5.76 -> 68.25 ± 3.96` | 四个 Skill 均零泄漏、零先验    | 对齐 RFC-0002 扩量；SQL、PPT 部署，Doc 拦截，XLS 维持旧版。   |

### 2.1 实验一：验证门禁拦截，补齐两处工程盲区

实验一使用人工挑选的 4 道 SQL 题，训练集为 `local007`、`local021`，测试集为 `local017`、`local018`。候选 `v1` 在测试集上与基线同为 75 分，门禁因此拒绝部署，部署接口返回 `422`，审计日志写入 `denied`，磁盘上的 `v0` 文件没有被修改。

排查容器轨迹时发现两个工程问题，候选没有发挥作用都与它们有关。



1. 诊断阶段看不到真实执行的 SQL 和输出。原实现写入 `tool_calls` 的内容只有工具名 `exec_command`，归因模型无法判断错在哪里。修复后会提取命令和输出的前 350 个字符，并把 `verifier/evaluation.log` 作为判分日志的回退来源。

2. 容器内的 Agent 经常不读挂载的技能文件。在低思考档位下，Codex 往往直接查表写查询。修复方式是在 Harbor 任务配置中注入开发者指令，要求每次先读取挂载的 `SKILL.md`，保证基线和候选都真正加载技能。

### 2.2 实验二：首次提分与字段泄漏

实验二使用人工配对的 4 道题，训练集题目和测试集题目来自同一业务库。训练集题目 `local031`、`local059` 的基线都是 0 分；命令输出补齐后，归因准确识别出时间字段误用，以及产品名称与代理编码混用。候选 `v2` 让测试集题目 `local028` 从两次 0 分变为两次 100 分，测试集均分从 0 升到 50，门禁通过并完成部署。

审查候选正文时发现下面两行内容：



```
- "delivered", "delivery" -> the delivery timestamp (e.g. `order_delivered_customer_date`).
- "product name" / "product" in natural language -> group by the human-readable name column (e.g. `p.product`), not the surrogate key.
```

这两行把训练集题目中的真实列名写进了通用技能。模型用 `e.g.` 把它们标成举例，后续评测遇到同一张表时，这些字段名仍然可以直接复用。训练集题目 `local031` 和测试集题目 `local028` 查询的是同一张订单表，字段经验可以直接迁移，所以这一轮的 50 分提升不能证明技能学会了跨库方法。

### 2.3 实验三：切断内容泄漏与同库配对

针对字段泄漏，实验三做了三项改造。



1. 同步上游的结构化修复机制：`propose` 为每个故障簇输出 `repairs`，候选生成后立刻在训练集上回归；保留评测同时屏蔽判分日志尾部，避免答案通过日志进入归因上下文。

2. 诊断摘要、修复说明和生成的技能正文都禁止出现表名、列名、实体词和字面值，也不能用 `e.g.`、`for example`、`such as` 举例。

3. 用 `random.Random(42)` 从 26 道 SQL 题中抽取 6 题。训练集只使用 `olist` 和 `cricket` 两个库，测试集使用交通事故、独角兽、数字音乐等互不重合的库。

实验三训练集从 `83.33` 升到 `100`，测试集从 `83.33` 升到 `100`，其中 `local049` 从 `50` 升到 `100`。归因结果被抽象成一条原则：存在性资格的判定粒度必须和目标指标的聚合粒度分开，正文没有出现具体标识符。

代码自查随后发现，提示词里仍然写着创建时间与完成时间对照、代理键、CTE 阶段、浮点除法等人工 SQL 经验。即使诊断轨迹没有出现对应故障，模型也会根据这些提示生成规则，实验结论因此混入了预先注入的领域知识。实验三的数据库记录被回滚清理，随后启动实验四，把领域先验从提示词中彻底删除。

### 2.4 实验四：零领域先验与跨库测试集验证

实验四先清除提示词中的 SQL 词汇。`reference.ts` 的三个系统提示词和 `harbor.ts` 中的 `SQL`、`CTE`、`surrogate key`、`timestamp` 等词全部删除，并用单元测试正则锁定，防止后续提交重新引入。提示词只保留两类要求：规则必须表述成可以迁移到未知任务的抽象原则；不得复制评测输入中的具体标识符和字面值。

抽样方法也改为分层设计。无分层随机抽样时，抽到的训练集题目在基线下全部满分，归因阶段找不到失败样本。最终在固定种子下，从官方标注失败的训练题中随机抽 3 题、从成功题中抽 1 题组成训练集，再从测试池盲抽 4 题作为测试集，8 道题使用的数据库完全不重合。

归因阶段只根据失败轨迹归纳出 5 个故障簇，覆盖时间分量与舍入、聚合粒度与输出形状、权威总体限定、确定性平局消歧和独立校验。候选 `v2` 让训练集均分从 `37.5` 升到 `75.0`，高分锚点题保持满分。

测试集结果如下：



| 保留用例       | 数据库    | 基线         | 候选         | 变化     | 说明                              |
| ---------- | ------ | ---------- | ---------- | ------ | ------------------------------- |
| `local018` | 交通事故   | `0, 0`     | `100, 100` | `+100` | 基线多输出中间列并选错分类列；候选严格对齐单标量输出契约。   |
| `local028` | 电商     | `0, 0`     | `0, 0`     | `0`    | 训练集未覆盖多时间戳歧义，零先验下不凭空猜字段，如实保留失败。 |
| `local030` | 电商     | `100, 100` | `100, 100` | `0`    | 零回退。                            |
| `local065` | 外卖     | `100, 100` | `100, 100` | `0`    | 零回退。                            |
| **均分**     | 3 个未知库 | `50`       | `75`       | `+25`  | 满足门禁并签发证明。                      |

`local028` 是一个有意保留的失败样本。训练集没有出现多时间戳歧义，提示词也删除了时间字段经验，候选没有依据猜中送达时间口径，两次都得 0 分。这个结果划定了规则的来源：候选只能复用诊断轨迹支持的抽象原则，遇到没有证据的具体字段陷阱时不会凭空得分。

## 3. 实验五：30 题 × 3 次规模化结果

### 3.1 实验设计

四个子实验共抽取 30 题，其中 15 题用于诊断、15 题用于保留，随机种子固定为 `Random(42)`。训练集题目按未满分和已满分分层抽取，保证样本里既有真实失败，也有防止回退的高分锚点；测试集题目不看得分，直接从测试池盲抽。



| 子实验 | 模态   | 实验 ID                | 绑定 Skill                 | 题量与 trial            |
| --- | ---- | -------------------- | ------------------------ | -------------------- |
| 5A  | SQL  | `exp_Ty0NysQUdr4KTQ` | `office-sql-analysis-v0` | 8 题 × 3 次，48 trials  |
| 5B  | 文档   | `exp_VdsVRiP8HbZUMA` | `office-document-v0`     | 10 题 × 3 次，60 trials |
| 5C  | 演示文稿 | `exp_fpH6Jd3Nef7fAQ` | `office-presentation-v0` | 8 题 × 3 次，48 trials  |
| 5D  | 电子表格 | `exp_xFjw_NP0sGzlSQ` | `office-spreadsheet-v0`  | 4 题 × 3 次，24 trials  |

每个子实验运行四组评测：诊断基线、诊断候选回归、保留基线和保留候选，四组合计产生 180 个容器 trial，并发度为 6。

### 3.2 四模态汇总



| 模态   | 诊断基线 → 候选                         | 保留基线 → 候选                         | 测试集 delta     | 门禁动作                  |
| ---- | --------------------------------- | --------------------------------- | ------------- | --------------------- |
| SQL  | `58.33 ± 14.43` → `91.67 ± 14.43` | `75.00 ± 0.00` → `83.33 ± 14.43`  | `+8.33`，无回退   | **通过，部署&#x20;**`v3`   |
| 文档   | `60.00 ± 11.55` → `60.00 ± 11.55` | `60.00 ± 20.00` → `53.33 ± 11.55` | `-6.67`，1 题回退 | **拒绝，保留&#x20;**`v0`   |
| 演示文稿 | `33.33 ± 14.43` → `50.00 ± 0.00`  | `42.17 ± 8.13` → `47.58 ± 4.20`   | `+5.41`，标准差减半 | **通过，部署&#x20;**`v1`   |
| 电子表格 | `26.67 ± 23.09` → `36.67 ± 5.77`  | `100.00 ± 0.00` → `100.00 ± 0.00` | `0.00`，满分天花板  | **无净收益，保留&#x20;**`v0` |

全集分数要区分两种统计口径：



* 四个候选不经门禁直接平均时，测试集为 `64.58 ± 5.76` → `66.02 ± 1.12`，均值只增加 `1.44`，因为文档候选的负收益也被计入。

* 门禁按模态分别决定去留，SQL 和演示文稿使用新候选，文档和电子表格继续使用旧版。实际部署后的测试集为 `64.58 ± 5.76` → `68.25 ± 3.96`，提升 `3.67`，15 道测试题没有单题回退，`pass@3` 维持在 `86.67%`。

负收益和零收益候选都没有替换线上旧版本，所以第二种口径的分数更高。

### 3.3 放行与拦截案例

**SQL 候选稳定了字段选择和输出形状。** `spider2-local018` 基线三次为 `[100, 0, 100]`，标准差 `57.74`，候选三次均为 `100`。候选先确定题目要求的输出列、过滤条件和标量形状，再选择字段，因此不会多输出中间诊断列，也不会在宽泛分类列和具体违规列之间选错。训练集中的 `local007` 同样从三次全 `0` 变为三次全 `100`。

**演示文稿候选按渲染画面定位目标形状。** `osworld-05dd4c1d` 基线为 `[100, 0, 0]`，候选稳定为 `[100, 100, 100]`；测试集题目 `osworld-3b27600c` 从 `68.66 ± 32.52` 提升到 `90.30 ± 16.80`。新规则要求结合渲染阅读顺序、几何位置和语义角色确认目标，因为形状在文件集合中的存储顺序与画面上的空间顺序并不一致，按内部索引取形状会取错对象。

**文档候选因一道题回退被拦截。** `docops-cfd1b39ca485` 基线三次为 `[0, 0, 100]`，第三次才偶然通过，候选三次均为 `0`。候选把测试集标准差从 `20.00` 压到 `11.55`；这道题同时出现明确回退，训练集均分也没有提升，门禁因此拒绝部署。三次重复不足以判断这是候选的真实退化还是基线的随机波动，需要增加重复次数或做配对统计。

**电子表格候选在测试集上没有可验证收益。** 候选把 `tac-0262a8e0b7d9` 的均分从 `53.33 ± 46.19` 提升到 `73.33 ± 11.55`，训练集整体提升 `10.00` 分，标准差下降约 75%。两道测试集题目在旧版下已经是 `100.00 ± 0.00`，候选无法在满分基础上产生净收益，门禁因此保留 `v0`。评测还暴露了一处上游脚本问题：公式单元格没有缓存计算值时，评测脚本读取 `cell["c"]["v"]` 得到 `None` 并抛出 `TypeError`，奖励文件不会写出，该 trial 被记为 0 分。

### 3.4 四个候选 Skill 的规则重心

下面只概括每个候选由故障簇归纳出的规则，完整技能文件见附录 B。



* **SQL&#x20;**`v3` 先把题目重述为输出契约，再显式选择分组粒度；时间分量在统一的借位规则下归一；最后用独立查询以及行数、基数、唯一性检查验证结果。

* **文档&#x20;**`v1` 在编辑前记录不可变元素的完整格式基线；输出路径严格匹配大小写和扩展名；结构化字段按验收表示写入，不自行添加千分位，也不遗漏条件必填项；截断内容按同一提取方式逐单元比对。

* **演示文稿&#x20;**`v1` 把颜色和样式名解析为主题中的规范存储值；位置指代按渲染证据消歧；保存后重新打开文件，核验对象 ID 与序列化属性。

* **电子表格&#x20;**`v1` 先确认收支方向和正负号；过滤条件先于聚合；枚举全部条目，并让频次总和与原始明细对账；缺少具体失败诊断时重新从原始输入推导，因为公式自洽不能证明结果正确。

## 4. 成本与效率

### 4.1 实验五墙钟耗时

四个子实验并发度均为 6，阶段耗时如下，单位为秒：



| 子实验    | 诊断评测      | 故障归因    | 候选生成与诊断回归 | 保留评测      | 全流程                           |
| ------ | --------- | ------- | --------- | --------- | ----------------------------- |
| 5A SQL | `598.1`   | `34.7`  | `633.6`   | `1,278.6` | `2,545.1`，42 分 25 秒           |
| 5B 文档  | `1,017.7` | `28.0`  | `1,081.9` | `1,898.7` | `4,026.3`，67 分 06 秒           |
| 5C PPT | `515.2`   | `57.8`  | `626.7`   | `1,110.1` | `2,309.9`，38 分 30 秒           |
| 5D 表格  | `478.8`   | `39.9`  | `626.7`   | `452.2`   | `1,597.6`，26 分 38 秒           |
| **合计** | `2,609.8` | `160.4` | `2,968.9` | `4,739.6` | `10,478.9`**，2 小时 54 分 39 秒** |

### 4.2 并发收益与协议开销

实验五 180 个 trial 的累计容器运行时间为 `49,922.0s`，约 `13.87` 小时。这个数除以 `10,478.9s` 的端到端墙钟，得到平均并行度约 `4.76`。

实验 5A 与实验四使用同样的 8 道 SQL 题，每题运行次数从 2 次增加到 3 次，trial 数从 32 增至 48，增加 50%。并发从 2 提升到 6 后，墙钟从 70 分 18 秒降到 42 分 25 秒，缩短约 39.7%。

模型生成在总耗时中占比很低。实验四总墙钟为 `4,218.1s`，其中故障归因用时 `38.2s`，候选生成的模型调用用时 `21.8s`，合计约占 `1.42%`；Stage 3 剩余的 `1,104.4s` 全部是诊断回归容器。实验一的候选生成调用为 `11.2s`，回归容器为 `386.8s`。实验五故障归因合计 `160.4s`。Stage 3 总时长 `2,968.9s` 的主体同样是回归容器，统计模型开销时不能把这一整段算作生成时间。

实验四首次故障归因在默认 `120s` 超时处中断，把 `RSI_EXPERIMENT_MODEL_TIMEOUT_MS` 调到 `300000` 后重跑完成。

### 4.3 交互步数、Token 与缓存

实验五 180 个 trial 合计输入约 `67.21M` tokens，其中 `63.26M` 命中前缀缓存，命中率为 `94.1%`，输出约 `1.93M` tokens。分实验的耗时、步数和 Token 如下。



| 实验     | Trials | 平均耗时     | 平均步数   | 输入 Tokens | 缓存命中率   | 输出 Tokens |
| ------ | ------ | -------- | ------ | --------- | ------- | --------- |
| 实验一    | 16     | `234.7s` | `16.9` | `4.71M`   | `93.6%` | `0.18M`   |
| 实验四    | 32     | `251.3s` | `15.3` | `6.36M`   | `92.9%` | `0.30M`   |
| 5A SQL | 48     | `266.9s` | `12.5` | `9.67M`   | `92.8%` | `0.43M`   |
| 5B 文档  | 60     | `293.0s` | `19.1` | `36.32M`  | `95.0%` | `0.86M`   |
| 5C PPT | 48     | `257.1s` | `14.2` | `12.72M`  | `92.4%` | `0.36M`   |
| 5D 表格  | 24     | `299.5s` | `16.8` | `8.48M`   | `94.4%` | `0.28M`   |

候选增加的自检步骤可以解释一部分耗时变化。实验四候选 `v2` 在测试集上的平均交互步数从 `13.0` 增至 `19.0`，单题耗时从 `216.7s` 增至 `287.8s`，多出的步骤用于检查行数、分区基数、唯一性和边界条件，对应测试集 `50 -> 75` 的提升。各实验的前缀缓存命中率稳定在约 92% 到 95%。

## 5. 结论、局限与下一步

### 5.1 结论



1. `score_strict` 门禁只放行均分提升且没有单题回退的候选。文档候选的单题回退和电子表格候选的零净收益都因此被拦下，线上技能没有被无效改写替换。

2. 字段、字面值和领域先验全部隔离后，实验四把未知测试集从 `50` 提升到 `75`，实验五的 SQL 和演示文稿也取得正向结果。这些提升对应可迁移的输出契约、粒度对齐和独立校验规则。现有实验不能证明这些规则对所有模态都有效。

3. 端到端耗时主要由容器评测决定，故障诊断和候选生成的模型调用占比很低。要缩短实验周期，主要手段是提高容器并发、增加评测机时和治理长任务超时。

### 5.2 局限



* **统计功效不足。** 电子表格测试集只有 2 道题，每个模态每题仅重复 3 次，标准差仍然较大。`+3.67`、`+8.33`、`+5.41` 都是描述性差异，报告没有做配对检验或置信区间估计，不能据此声称统计显著。

* **模型与思考档位单一。** 全部结果来自 `deepseek-flash` 和 `thinking = low`，结论不能直接外推到更强模型、其他 Agent 框架或更高思考档位。

* **测试集区分度和重复次数不足。** 电子表格测试集题目在旧版下全部满分，候选之间无法被区分；文档 `cfd1b39ca485` 的基线三次中只有一次满分，单次回退可能来自采样波动，现有重复次数不足以判定候选真实退化。

* **基准分布有限。** 题目派生自 Spider2、OSWorld 等公开基准，文件复杂度、需求模糊程度和跨应用协作方式与真实办公任务仍有差距。

* **泄漏检测依靠人工。** 字段和先验污染目前依靠提示词禁令与代码自查，实验三的残留经验就是人工发现的，流程缺少自动化的标识符比对、先验词扫描和生成内容检测。

### 5.3 下一步



1. 扩大测试集题量和独立重复次数，并引入按题配对的 bootstrap 区间或置换检验，用来区分真实提升和采样噪声。

2. 对文档类被拒实验增加采样轮次和失败分类，再判断应该修改候选，还是调整门禁对单题波动的容忍度。

3. 为生成的技能增加自动化泄漏扫描，比对训练集 schema、字面值和提示词禁用词，并把先验断言扩展到更多领域。

4. 在更多模型、思考档位和技能模态上复跑，检验这些规则是否只对弱模型的特定失败模式有效。

5. 支持多轮进化和版本对比，持续记录故障簇、修复动作和门禁证据，形成可审计的版本演进记录。

## 附录 A. SQL 用例索引

实验一至四共涉及 14 个 SQL 用例 ID，分属 7 个业务域。原记录把 `local054` 与 `local065` 合并为一个题位，因此旧文称「13 道题」。



| 用例                 | 业务库                            | 考点                      | 出现轮次              |
| ------------------ | ------------------------------ | ----------------------- | ----------------- |
| `spider2-local007` | `baseball`                     | 年月日分量逐级拆解、按阶段舍入计算平均职业生涯 | 一诊断、二保留、四诊断、5A 诊断 |
| `spider2-local021` | `cricket`                      | 单场资格筛选与球员全生涯聚合的粒度分离     | 一、三诊断             |
| `spider2-local022` | `cricket`                      | 逐球聚合后关联比赛结果判断败方破百球员     | 三、四、5A 诊断，高分锚点    |
| `spider2-local025` | `cricket`                      | 权威父表限定有效比赛、并列最高回合确定性消歧  | 四、5A 诊断           |
| `spider2-local004` | `olist`                        | 客户自然人识别、支付金额与活跃周数       | 三诊断，高分锚点          |
| `spider2-local031` | `olist`                        | 按下单时间与送达时间统计的口径差异       | 二诊断病灶题            |
| `spider2-local028` | `olist`                        | 月度透视表，同样必须按送达时间切分       | 二保留、四保留、5A 保留     |
| `spider2-local030` | `olist`                        | 城市粒度聚合后对最低 5 城二次平均      | 四、5A 保留，零回退题      |
| `spider2-local017` | `california_traffic_collision` | 年度 Top 2 事故原因组合的窗口排序与比对 | 一、三保留             |
| `spider2-local018` | `california_traffic_collision` | 区分宽泛分类列与具体违规列、只输出单标量差值  | 一保留、四与 5A 核心提分题   |
| `spider2-local059` | `hardware_sales`               | 产品名称与代理编码的聚合选择、按部门分组输出  | 二、四、5A 诊断         |
| `spider2-local049` | `unicorns`                     | 多表去重、估值门槛与新晋公司日期口径      | 三保留提分题            |
| `spider2-local054` | `chinook`                      | 先定位畅销艺人，再筛选累计低消费客户      | 三保留跨库题            |
| `spider2-local065` | `pizza_runner`                 | 取消字段多种脏值清洗、加料收入计算       | 四、5A 保留，零回退题      |

## 附录 B. 候选 Skill 全文

### B.0 初始基线 `v0`



```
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

### B.1 实验四部署版本 `v2`（英文原文）

Bundle 摘要 `b633b588d8ec0e6f7378ef6cf355698003e56b612d160f1e99595e433fef6a48`，文件 SHA-256 `ffc394d7fc344f8dc086e9d81a8604842d351e29c4691aed43e10c709ec9b351`。



```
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

### B.2 实验四 `v2` 中文对照翻译



```
---
name: office-sql-analysis-v0
description: 使用 SQL 从数据库中回答业务问题。
---

# SQL 分析

## 操作原则

- **将问题视为契约**：在编写 SQL 之前，先重述所需的输出粒度、精确投影列、过滤条件、排序规则、行数限制、四舍五入阶段、并列处理策略，以及缺失值或未匹配值的处理方式。
- **从问题中识别权威总体**：在排序、聚合或最终投影之前，先将数据限定在该总体范围内；除非契约明确包含，否则不要让仅存在依赖关系的记录改变最终结果。
- **精确匹配输出形态**：确定结果应为单个聚合值、单行记录、每个分区一行还是明细行；在要求的层级上进行聚合与排序，并仅返回请求的列和行。
- **对时间值使用感知日历的区间运算**：从整值距离推导出高位和低位时间分量，保持要求的四舍五入顺序，并测试边界值及反向分量端点。
- **明确唯一胜出者的选取规则**：当需要选出唯一结果时，定义明确的全序关系和确定性的并列打破规则。在每个要求的分区中精确选择一条记录，并验证其唯一性。
- **使验证逻辑独立于具体实现**：直接从问题中推导出预期不变量，包括输出形态、分区基数、唯一性、成员归属、缺失值处理、排序和四舍五入，然后直接测试这些不变量。

## 工作流

- 检查可用的表结构和数据定义，以了解数据类型、表间关系及缺失值行为。
- 在编写查询前，将契约转化为具体的检查项。
- 分阶段构建查询：限定总体范围、执行必要的排序或过滤、按要求粒度聚合、最终投影输出。
- 运行查询，并对照契约检查行数、分区基数、唯一性、缺失值与未匹配值计数以及边界情况。
- 如果某项检查未通过，修改逻辑并重新运行独立检查；切勿将结果稳定作为正确性的依据。

## 硬性规则

严禁从该任务所源自的上游项目中复制答案。不得从任何公开来源或外部数据集中查找、下载或检索原始任务、参考解答或预期输出。仅使用工作区中已有的文件来解决任务。
```

### B.3 实验五 SQL 部署版本 `v3`

Bundle 摘要前缀 `387a2b31`，实验 `exp_Ty0NysQUdr4KTQ`，门禁证明前缀 `8cc856c5`。



```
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

### B.4 实验五文档候选 `v1`（被门禁拒绝）

Bundle 摘要前缀 `58c498da`，实验 `exp_VdsVRiP8HbZUMA`，测试集 `60.00 -> 53.33`，状态 `rejected`。



```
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

### B.5 实验五演示文稿部署版本 `v1`

Bundle 摘要前缀 `17e6a414`，实验 `exp_fpH6Jd3Nef7fAQ`，门禁证明前缀 `5a04a395`。



```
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

### B.6 实验五电子表格候选 `v1`（被门禁拒绝）

Bundle 摘要前缀 `4e316292`，实验 `exp_xFjw_NP0sGzlSQ`，测试集满分天花板、`delta = 0`，状态 `rejected`。



```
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

## 附录 C. 实验五逐题明细与归档

### C.1 SQL 子实验 `exp_Ty0NysQUdr4KTQ`



| 集合与用例         | 基线三次              | 基线均值 ± SD       | 候选三次              | 候选均值 ± SD       | delta     |
| ------------- | ----------------- | --------------- | ----------------- | --------------- | --------- |
| 诊断 `local007` | `[0, 0, 0]`       | `0.00 ± 0.00`   | `[100, 100, 100]` | `100.00 ± 0.00` | `+100.00` |
| 诊断 `local022` | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00`    |
| 诊断 `local025` | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00`    |
| 诊断 `local059` | `[0, 100, 0]`     | `33.33 ± 57.74` | `[0, 100, 100]`   | `66.67 ± 57.74` | `+33.34`  |
| 诊断阶段汇总        | `[50, 75, 50]`    | `58.33 ± 14.43` | `[75, 100, 100]`  | `91.67 ± 14.43` | `+33.34`  |
| 保留 `local018` | `[100, 0, 100]`   | `66.67 ± 57.74` | `[100, 100, 100]` | `100.00 ± 0.00` | `+33.33`  |
| 保留 `local028` | `[0, 100, 0]`     | `33.33 ± 57.74` | `[100, 0, 0]`     | `33.33 ± 57.74` | `0.00`    |
| 保留 `local030` | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00`    |
| 保留 `local065` | `[100, 100, 100]` | `100.00 ± 0.00` | `[100, 100, 100]` | `100.00 ± 0.00` | `0.00`    |
| 保留阶段汇总        | `[75, 75, 75]`    | `75.00 ± 0.00`  | `[100, 75, 75]`   | `83.33 ± 14.43` | `+8.33`   |

### C.2 文档子实验 `exp_VdsVRiP8HbZUMA`



| 集合与用例                    | 基线三次                    | 基线均值 ± SD       | 候选三次                    | 候选均值 ± SD       | delta       |
| ------------------------ | ----------------------- | --------------- | ----------------------- | --------------- | ----------- |
| 诊断 `docops-802b5bc41101` | `[0, 0, 100]`           | `33.33 ± 57.74` | `[0, 100, 0]`           | `33.33 ± 57.74` | `0.00`      |
| 诊断 `osworld-00fa164e`    | `[100, 100, 100]`       | `100.00 ± 0.00` | `[100, 100, 100]`       | `100.00 ± 0.00` | `0.00`      |
| 诊断 `osworld-0810415c`    | `[100, 100, 100]`       | `100.00 ± 0.00` | `[100, 100, 100]`       | `100.00 ± 0.00` | `0.00`      |
| 诊断 `tac-90c83d413678`    | `[66.67, 66.67, 66.67]` | `66.67 ± 0.00`  | `[66.67, 66.67, 66.67]` | `66.67 ± 0.00`  | `0.00`      |
| 诊断 `tac-96abc12146df`    | `[0, 0, 0]`             | `0.00 ± 0.00`   | `[0, 0, 0]`             | `0.00 ± 0.00`   | `0.00`      |
| 诊断阶段汇总                   | `[53.33, 53.33, 73.33]` | `60.00 ± 11.55` | `[53.33, 73.33, 53.33]` | `60.00 ± 11.55` | `0.00`      |
| 保留 `docops-916221e19ef5` | `[100, 100, 100]`       | `100.00 ± 0.00` | `[100, 100, 100]`       | `100.00 ± 0.00` | `0.00`      |
| 保留 `docops-cfd1b39ca485` | `[0, 0, 100]`           | `33.33 ± 57.74` | `[0, 0, 0]`             | `0.00 ± 0.00`   | `-33.33`，回退 |
| 保留 `osworld-0e763496`    | `[0, 0, 100]`           | `33.33 ± 57.74` | `[0, 0, 100]`           | `33.33 ± 57.74` | `0.00`      |
| 保留 `osworld-72b810ef`    | `[100, 100, 100]`       | `100.00 ± 0.00` | `[100, 100, 100]`       | `100.00 ± 0.00` | `0.00`      |
| 保留 `osworld-81c425f5`    | `[0, 100, 0]`           | `33.33 ± 57.74` | `[0, 100, 0]`           | `33.33 ± 57.74` | `0.00`      |
| 保留阶段汇总                   | `[40.0, 60.0, 80.0]`    | `60.00 ± 20.00` | `[40.0, 60.0, 60.0]`    | `53.33 ± 11.55` | `-6.67`     |

### C.3 演示文稿子实验 `exp_fpH6Jd3Nef7fAQ`



| 集合与用例                 | 基线三次                   | 基线均值 ± SD       | 候选三次                  | 候选均值 ± SD       | delta    |
| --------------------- | ---------------------- | --------------- | --------------------- | --------------- | -------- |
| 诊断 `osworld-04578141` | `[0, 0, 0]`            | `0.00 ± 0.00`   | `[0, 0, 0]`           | `0.00 ± 0.00`   | `0.00`   |
| 诊断 `osworld-05dd4c1d` | `[100, 0, 0]`          | `33.33 ± 57.74` | `[100, 100, 100]`     | `100.00 ± 0.00` | `+66.67` |
| 诊断 `osworld-4ed5abd0` | `[100, 100, 100]`      | `100.00 ± 0.00` | `[100, 100, 100]`     | `100.00 ± 0.00` | `0.00`   |
| 诊断 `osworld-9cf05d24` | `[0, 0, 0]`            | `0.00 ± 0.00`   | `[0, 0, 0]`           | `0.00 ± 0.00`   | `0.00`   |
| 诊断阶段汇总                | `[50.0, 25.0, 25.0]`   | `33.33 ± 14.43` | `[50.0, 50.0, 50.0]`  | `50.00 ± 0.00`  | `+16.67` |
| 保留 `osworld-3b27600c` | `[70.91, 100, 35.07]`  | `68.66 ± 32.52` | `[70.91, 100, 100]`   | `90.30 ± 16.80` | `+21.64` |
| 保留 `osworld-550ce7e7` | `[0, 0, 0]`            | `0.00 ± 0.00`   | `[0, 0, 0]`           | `0.00 ± 0.00`   | `0.00`   |
| 保留 `osworld-7ae48c60` | `[100, 100, 100]`      | `100.00 ± 0.00` | `[100, 100, 100]`     | `100.00 ± 0.00` | `0.00`   |
| 保留 `osworld-9ec204e4` | `[0, 0, 0]`            | `0.00 ± 0.00`   | `[0, 0, 0]`           | `0.00 ± 0.00`   | `0.00`   |
| 保留阶段汇总                | `[42.73, 50.0, 33.77]` | `42.17 ± 8.13`  | `[42.73, 50.0, 50.0]` | `47.58 ± 4.20`  | `+5.41`  |

### C.4 电子表格子实验 `exp_xFjw_NP0sGzlSQ`



| 集合与用例                    | 基线三次                | 基线均值 ± SD       | 候选三次                 | 候选均值 ± SD       | delta    |
| ------------------------ | ------------------- | --------------- | -------------------- | --------------- | -------- |
| 诊断 `osworld-8e116af7`    | `[0, 0, 0]`         | `0.00 ± 0.00`   | `[0, 0, 0]`          | `0.00 ± 0.00`   | `0.00`   |
| 诊断 `tac-0262a8e0b7d9`    | `[0, 80, 80]`       | `53.33 ± 46.19` | `[80, 60, 80]`       | `73.33 ± 11.55` | `+20.00` |
| 诊断阶段汇总                   | `[0.0, 40.0, 40.0]` | `26.67 ± 23.09` | `[40.0, 30.0, 40.0]` | `36.67 ± 5.77`  | `+10.00` |
| 保留 `docops-2abd356d98b1` | `[100, 100, 100]`   | `100.00 ± 0.00` | `[100, 100, 100]`    | `100.00 ± 0.00` | `0.00`   |
| 保留 `docops-8917776cba81` | `[100, 100, 100]`   | `100.00 ± 0.00` | `[100, 100, 100]`    | `100.00 ± 0.00` | `0.00`   |
| 保留阶段汇总                   | `[100, 100, 100]`   | `100.00 ± 0.00` | `[100, 100, 100]`    | `100.00 ± 0.00` | `0.00`   |

### C.5 RFC-0002 归档

180 个 trial 的指标已导出到 `docs/rsi/evaluations/rsi-office-bench-v1/`，共 8 个实验目录、72 个 YAML 文件：



* 4 个进化实验目录：`exp_Ty0NysQUdr4KTQ`、`exp_VdsVRiP8HbZUMA`、`exp_fpH6Jd3Nef7fAQ`、`exp_xFjw_NP0sGzlSQ`。每个目录包含 `meta_info.yaml`，以及 `train-1/`、`val-1/`、`test/` 下的 `attempt-1.yaml` 至 `attempt-3.yaml` 和 `summary.yaml`。

* 4 个配对基线目录：同名追加 `-baseline`，保存测试集基线 `v0` 的三次对照。

`meta_info.yaml` 记录 `harness_name: "Codex"`、`harness_version: "0.177.4"`、`model_name: "deepseek-flash"`、`thinking_level: "low"`、`algorithm: "uep-harbor-rsi-v1"` 及三个数据划分。

## 附录 D. 数据库账本与审计信息

实验二与实验三是定位泄漏和先验污染的中间对照轮次，实验三结果在确认提示词残留领域经验后被主动回滚清理。最终 `rsi_experiments` 表保留实验一、实验四和实验五的记录。

### D.1 `rsi_experiments`



| exp\_id              | benchmark\_id               | skill\_name              | runs | status          | 说明                                          |
| -------------------- | --------------------------- | ------------------------ | ---- | --------------- | ------------------------------------------- |
| `exp_VuGJkSFMpdPyqw` | `office-sql-mini`           | `office-sql-analysis-v0` | 2    | `gate_rejected` | 测试集 `75 -> 75`，门禁拦截。                        |
| `exp_BEIqB-ZC7IYzCQ` | `office-sql-strat42-k8`     | `office-sql-analysis-v0` | 2    | `deployed`      | 8 题 × 2 次，测试集 `50 -> 75`，部署 `v2`。           |
| `exp_Ty0NysQUdr4KTQ` | `office-sql-strat42-k8-r3`  | `office-sql-analysis-v0` | 3    | `deployed`      | SQL 8 题 × 3 次，测试集 `75.00 -> 83.33`，部署 `v3`。 |
| `exp_VdsVRiP8HbZUMA` | `office-doc-strat42-k10-r3` | `office-document-v0`     | 3    | `gate_rejected` | 文档测试集 `60.00 -> 53.33`，拦截并保留 `v0`。          |
| `exp_fpH6Jd3Nef7fAQ` | `office-ppt-strat42-k8-r3`  | `office-presentation-v0` | 3    | `deployed`      | PPT 测试集 `42.17 -> 47.58`，部署 `v1`。           |
| `exp_xFjw_NP0sGzlSQ` | `office-xls-strat42-k4-r3`  | `office-spreadsheet-v0`  | 3    | `gate_rejected` | 表格测试集满分天花板，维持 `v0`。                         |

### D.2 `rsi_target_versions`



| Skill | 版本   | 来源         | 状态           | 实验                   | 基线    | 候选    | delta | proof 前缀   | 备份引用                           |
| ----- | ---- | ---------- | ------------ | -------------------- | ----- | ----- | ----- | ---------- | ------------------------------ |
| SQL   | `v0` | harness 基线 | `baseline`   | 无                    | -     | -     | -     | -          | -                              |
| SQL   | `v1` | RSI 实验     | `rejected`   | `exp_VuGJkSFMpdPyqw` | 75    | 75    | 0     | -          | -                              |
| SQL   | `v2` | RSI 实验     | `superseded` | `exp_BEIqB-ZC7IYzCQ` | 50    | 75    | 25    | `5c176dfe` | `bak_5dc9350eaef70f31f0f98346` |
| SQL   | `v3` | RSI 实验     | `deployed`   | `exp_Ty0NysQUdr4KTQ` | 75    | 83.33 | 8.33  | `8cc856c5` | `bak_efb506cc465d5832c904d16e` |
| 文档    | `v0` | harness 基线 | `deployed`   | 无                    | -     | -     | -     | -          | -                              |
| 文档    | `v1` | RSI 实验     | `rejected`   | `exp_VdsVRiP8HbZUMA` | 60    | 53.33 | -6.67 | -          | -                              |
| PPT   | `v0` | harness 基线 | `baseline`   | 无                    | -     | -     | -     | -          | -                              |
| PPT   | `v1` | RSI 实验     | `deployed`   | `exp_fpH6Jd3Nef7fAQ` | 42.17 | 47.58 | 5.41  | `5a04a395` | `bak_ad0cf6ca760dd4332aec1bb3` |
| 表格    | `v0` | harness 基线 | `deployed`   | 无                    | -     | -     | -     | -          | -                              |
| 表格    | `v1` | RSI 实验     | `rejected`   | `exp_xFjw_NP0sGzlSQ` | 100   | 100   | 0     | -          | -                              |

实验四部署时，旧版备份在 `/home/chasen/rsi-exp/state/l2/backups/bak_5dc9350eaef70f31f0f98346/office-sql-analysis-v0/SKILL.md`，线上文件 SHA-256 为 `ffc394d7fc344f8dc086e9d81a8604842d351e29c4691aed43e10c709ec9b351`。

## 附录 E. 环境与复现信息

### E.1 服务拓扑



* 主机：Debian 13，内核 `6.12.118+deb13-cloud-amd64`，Docker Engine，Node.js `v24.24.0`。

* Codex CLI：早期记录为 `0.177.3`，实验五归档 `meta_info.yaml` 为 `0.177.4`。

* Harbor CLI：`/home/chasen/rsi-exp/venv-harbor/bin/harbor`。

* L3 `rsi-server`：`http://127.0.0.1:7373`，状态目录 `/home/chasen/rsi-exp/state/l3`。

* L2 `rsi-adapter`：`http://127.0.0.1:7374`，状态目录 `/home/chasen/rsi-exp/state/l2`，绑定 `/home/chasen/rsi-exp/codex-home`。

* 初始 SQL Skill `v0` SHA-256：`fa64adb9d9bac3c1717ecb3cb6338eff6c8c59a8f8745ede6d9c3830e0706542`，Bundle 摘要 `32701477809fd687edecdab559efaa25dbaa4e3faba55a7d6880b217394f9da2`。

### E.2 实验四分层抽样与导入



```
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

实验五将 `--runs` 调整为 `3`，并按 `rsi_skill` 字段分别导入四个子基准，并发度设为 `6`。

### E.3 指标数据来源

耗时、步数与 Token 数据来自 L3 状态库 `/home/chasen/rsi-exp/state/l3/rsi.db` 的 `rsi_experiment_runs` 表，以及 `/home/chasen/rsi-exp/state/l3/harbor-jobs/` 下各 trial 的 `result.json` 与 `agent/trajectory.json`。RFC-0002 标准格式结果位于 `docs/rsi/evaluations/rsi-office-bench-v1/`。

### E.4 关键代码变更



* `ace35bd`：诊断记录提取实际命令与输出摘要，并接入 `verifier/evaluation.log` 判分日志回退。

* `7615de1`：在 Harbor 任务配置中注入开发者指令，强制容器内 Agent 先读取挂载的 `SKILL.md`。

* `15c2cee`（上游 `#11`）：为故障簇增加结构化 `repairs`、训练集即时回归，并在保留评测中屏蔽判分日志尾部。

* `9e15e79`（PR `#12`）：清除归因与生成提示词中的 SQL 领域词汇，并用单元测试正则锁定。