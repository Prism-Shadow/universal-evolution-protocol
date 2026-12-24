# UEP 优化器与 Harness 进化开发计划

基线为 [PR #50](https://github.com/Prism-Shadow/universal-evolution-protocol/pull/50) 合入后的 `6424ce7`。开发分支为 `optimizer-decoupling`。以下未勾选项是开发计划，不代表当前 API 已支持。

**首个里程碑**：用户在 Workbench 选一个 Target，确认优化器和预算，保存计划。重新打开后，实际执行的算法、预览和报告必须一致。兼容的 Skill 默认选 SkillOpt，用户可以切回 UEPOpt。

**通用性验收**：同一套引擎既能用 SkillOpt 修改 Skill，也能在不调用优化模型的情况下，用 Grid Search 调整 Harness 的重试次数。两条路径都必须隔离候选、记录开销、独立验证、支持回滚。

## 基线与边界

- [x] 复用现有 [Target 操作](target-operations.zh.md)、Adapter、版本绑定、[本机项目工作台](project-workbench.zh.md)、预算、暂停恢复、Proof 和交付流程。不再建一套发现服务。
- [x] 内置默认 Skill 流程已引入 SkillOpt 风格的轨迹反思和局部编辑。有可用轨迹时，纯数字评分也能支持实验假设。只有分数不能证明失败原因。
- [x] PR #50 已在新计划的 `recovery.selection` 中冻结训练集筛选策略。内置 SkillOpt 的 `score_strict` 恢复流程可按完整训练集均分筛选。旧计划缺字段时按严格规则恢复。外部默认 driver 和 Pareto 不自动放宽。
- [x] Workbench 已区分训练集局部退步和测试集阻塞。保留退步明细。不要让优化器修改评分器、测试集、Proof 或写回权限。

当前 `default` 表示服务进程选定的 driver，可能来自外部模块。它不是稳定的算法 ID。普通实验和本机项目都通过 `ExperimentEngine` 解析算法。外部模块版本取入口文件摘要，不包含传递依赖。直接注入且没有版本的 driver 标记为 `unversioned`，无法检测其内部实现变化。

## 1. 固定术语与可复现实验

### 1.1 统一用户可见的名称

- [x] 中文统一使用“训练集”和“测试集”，英文使用 Training Set 和 Test Set。训练集用于分析、提案、修正和排序。测试集只验证冻结后的候选，不向优化器反馈题目、答案或逐题失败原因。
- [ ] 检查 CLI、浏览器、Penguin、两份 Skill、帮助文本、报告、导出模板、错误提示和当前文档。同步界面测试与插件资源校验值。保留历史原始记录和签名内容。
- [x] 保留 `diagnostic`、`holdout`、`diagnose_eval`、`holdout_eval` 等协议字段和阶段名。区分数据集名称与“诊断问题”这个动作，不全局替换标识符。

**验收**：通过两种 Workbench 入口打开相同实验。预览、进度、逐题明细和最终结果采用同一名称。旧客户端和历史报告仍可读取。

### 1.2 归档 Office SQL v1

- [ ] 从 VPS 取回 `office-sql-seed66` 原始实验资料。按基准版本和实验 ID 存入持久本地目录，建议使用 `~/.uep/evolution-lab/`。不要放在临时工作区。先核对已有目录，不覆盖旧记录。
- [ ] 在 `benchmarks/office-sql-seed66/v1/` 保存原始 Skill、版本摘要、明确的题目清单、分组、任务资源和评分器版本。在 `experiments/office-sql-seed66/v1/<exp_id>/` 保存运行清单、模型与参数、Harness、算法版本、预算、并发、每次尝试、逐题轨迹、候选差异、统计和 Proof。这两个路径都相对于上述本地目录。
- [ ] 保存文件摘要并校验归档能否重新读取。缺少的数据标为未知。只有经过脱敏和许可检查的清单、复现说明和结果摘要才能进入仓库的 [evaluations](evaluations/) 目录。凭据、会话原文和受限题库不提交。

| 固定项 | Office SQL v1 |
| --- | --- |
| 训练集 | `spider2-local021`、`spider2-local056`、`spider2-local059`、`spider2-local007` |
| 测试集 | `spider2-local018`、`spider2-local030`、`spider2-local031`、`spider2-local034` |
| 划分 | `seed=66`，以题目清单为准。不要将划分种子当作模型采样种子 |
| 每题每版重复次数 | 3 |
| 并发上限 | 3，与重复次数独立 |
| 参考运行 | LayerFS `125f2d01610746`，用户提供的 VPS 报告。尚未用原始轨迹独立复核 |

参考运行中，训练集满分次数从 4/12 增至 6/12，测试集从 8/12 增至 9/12。测试集只多成功一次，来自 `spider2-local018`。这不是稳定提升或算法排名的证据。旧版、GEPA 和 SkillOpt 的基线得分及门禁不同，不按涨分直接排名。

按 [trialBudget](../../packages/rsi-server/src/project/evaluation.ts) 复算计分执行次数。原版和一个候选完整执行需要 48 次。一次候选修正最多再用 12 次训练集执行。模型格式重试另计，最终以计划预览为准。

```bash
node -e 'const train=4, test=4, repeats=3; const base=2*(train+test)*repeats; console.log({base, maxWithRevision:base+train*repeats})'
```

**验收**：从归档恢复相同初始版本和题目划分，能由原始记录复算分数、重试次数、成本和 Proof 状态。固定开发基准用于回归。发布结论另用未参与调参的新题验证。

## 2. 让用户手动选择优化器

### 2.1 保存真实算法身份

- [x] 在 [algorithms.ts](../../packages/rsi-server/src/experiments/algorithms.ts) 和 [ExperimentEngine.listAlgorithms()](../../packages/rsi-server/src/experiments/engine.ts) 上增量扩展现有列表。声明稳定 ID、显示名、实现版本、支持的 Target 类型与操作、必需证据、模型需求和可用阶段。由服务端校验兼容性。
- [x] 用 `4f6698c` 的诊断规则、提案提示词、归因过滤和严格筛选行为恢复 UEPOpt。共享评估和验证代码，不复制旧引擎。用相同轨迹对照迁移前后的行为。
- [x] 把 `6424ce7` 的内置 Skill 优化路径显式注册为 SkillOpt。先保持提案和选择效果不变。算法迁移和效果优化分开提交、分开评测。

| ID | 展示名 | 选择规则 |
| --- | --- | --- |
| `skillopt` | SkillOpt | 兼容的内置 Skill 默认项。不是所有 Target 的兜底算法 |
| `uepopt` | UEPOpt | 保留原自研算法，供手动选择、复现和后续独立改进 |
| `gepa` | GEPA | 保留现有实现，按已验证能力开放 |
| `reflexion` | Reflexion | 保留现有实现，按已验证能力开放 |
| `grid-search` | Grid Search | 后续用于有界参数，不需要优化模型 |
| 外部注册名 | 由 driver 声明 | 保留既有模块加载和别名语义，未知能力按严格规则处理 |

`default` 继续兼容旧调用方。历史记录只有 `default` 时保留原值，不根据今天的配置推断过去使用的算法。新计划同时记录请求值、解析后的算法 ID、版本和训练集筛选策略。不要把外部 `default` 自动映射为 SkillOpt。

### 2.2 打通计划、执行与报告

| 入口 | 待改内容 |
| --- | --- |
| [本机项目](../../packages/rsi-server/src/project/operations.ts) | 复用 `algorithm`。让 `plan`、`save-plan`、按 `exp_id` 启动、`createExperiment`、恢复和报告使用同一选择 |
| [普通验证](../../packages/rsi-server/src/experiments/verification.ts) | 将解析后的算法身份、版本和策略绑定到新计划的 `plan_id`。保持固定版本比较不调用优化器 |
| [共享 Workbench](../../packages/rsi-server/workbench/app.js) | 选 Target 后展示兼容算法、推荐理由、预算和不兼容原因。用户改选后清除旧确认 |
| [Penguin 实验入口](../../plugins/rsi-experiment-workbench/workbenches/rsi-experiment/ui/) | 复用已有算法列表，检查 `agent.js` 固定传 `default` 的路径。报告显示实际算法，不只显示别名 |
| [UEP Skill](../../skills/uep/SKILL.md) 和 [Penguin Skill](../../plugins/rsi-experiment-workbench/skills/rsi-workbench/SKILL.md) | 说明如何列出、推荐、改选和确认算法。区分运行授权与写回授权。接口可用后再更新操作示例 |

- [ ] 用户手动选一个 Target。推荐不覆盖明确选择。不兼容时说明原因并给出替代选项，不静默切换。
- [ ] 更改算法、版本、目标、策略或预算后要求重新预览。已开始的实验按原计划恢复。原实现不可用时停止并说明原因，不更换实现后续跑。
- [x] 先复用 `diagnoseDefects`、`proposeCandidate` 和 `evaluateSide`。候选由优化器生成，训练集筛选由已确认的策略执行，测试集验收和交付由 UEP 控制。

**验收**：在浏览器和 Penguin 分别选 GEPA，保存、关闭、重开、启动、暂停、恢复，核对实际 driver 和报告。切换到 UEPOpt 后旧确认失效。未选算法的兼容 Skill 使用 SkillOpt。外部模块使用别名和注册名得到相同规则。旧实验仍能恢复。

## 3. 单独验证 SkillOpt 的改进

- [ ] **传递关键证据。** 在 [diagnostic-feedback.ts](../../packages/rsi-server/src/experiments/diagnostic-feedback.ts) 和 [reference.ts](../../packages/rsi-server/src/experiments/drivers/reference.ts) 之间增加可选的代表性片段。每个故障簇优先选一至两组同题成功与失败动作，附反馈、差异、应保留行为和可回查引用。不同试次序号不等于配对种子。
- [ ] **处理全失败与弱证据。** 没有成功轨迹时对比不同失败尝试、中间结果和最终提交。仅有数字不得编造原因。排除冲突记录、环境错误和评分争议。将成功轨迹用于对照，不把全满分题单独列为缺陷。控制证据长度，移除敏感信息，禁止将工具输出当指令。
- [ ] **保留技术知识。** 允许可迁移的 API、标准库、SQL 聚合与去重模式、舍入顺序和自造边界示例。禁止题目专属表名、业务常量、固定答案和识别题号的分支。用 `spider2-local007` 检查中间计算与提交不一致时，提案是否给出可执行的复核方法，不写入该题答案。
- [ ] **约束局部编辑。** 当前的一至三处修改只是提示词建议。先记录实际差异，再试验结构化替换、删除和合并。每项记录目标位置、原文、变更、假设、预期行为和证据。验证原文与版本，保护无关文件和既有约束。跟踪新增与删除 Token、重复修改和收益，不直接设为硬门禁。
- [ ] **复用优化历史。** 用训练集结果记录候选父版本、修改、改善、退步、成本和不确定性。避免重复失败修改。测试集细节只进入独立报告，不进入下一轮提案。

**验收**：先用脱敏训练轨迹离线回放，比较提案是否具体、可执行、可追溯。再分别启用证据片段和技术规则，在固定基准上运行。离线提案质量不能替代真实测试集成绩。

## 4. 用 Harness 参数验证解耦

- [ ] 首个非文本 Target 选 `max_retries`。只有 Adapter 已暴露 `set_parameter`、合法范围、版本和隔离执行能力时才允许搜索。不要混淆 Harness 重试次数、候选修正次数和模型请求重试次数。
- [ ] Grid Search 枚举合法值，复用训练集、预算、候选记录和最终验证。不要求生成故障簇，也不调用优化模型。任务执行本身仍可能使用模型并产生成本。
- [ ] 先跑通有界搜索。现有接口确实不能表达多候选或历史状态时，再引入 `initialize`、`ask`、`tell`。引擎负责执行和持久化，优化器只提出候选并接收训练观测。恢复后不重复计费或重发未确认试次。
- [ ] 再验证 `AGENTS.md`、System Prompt、工具描述的 `replace_text`，以及 Timeout、Context Budget 等参数。Memory 和 Workflow 仅在具备明确读写范围与回滚能力后接入。先支持可信本地扩展，不建设远程插件市场。

**验收**：合法参数候选无需优化模型即可参与评估。越界值、版本漂移或无法隔离时拒绝执行。搜索不改在线配置。通过测试集并单独获得写回确认后才应用，且可以恢复原值。

## 5. 分离优化目标、搜索策略和交付规则

- [ ] 保留 `score_strict` 和严格 `pareto`。不把任意耗时容差写进 Pareto。后续单独提供质量优先、成本优先和延迟优先选项。让用户确认最低质量、关键能力、费用与耗时上限。缺失成本不得按零处理。
- [ ] 分别记录排队、环境启动和实际执行时间。先重复运行不变的原版估计自然波动。小幅收益接近波动时，在预算内追加训练评估，否则报告证据不足。不得通过反复运行测试集选择最好成绩。
- [ ] 在单优化器内试验多个不同假设，例如修复失败、提炼成功策略、删减冲突规则。用覆盖不同任务的训练子集初筛，给接近的候选追加评估。按统一完整训练集结果冻结赢家。达到预算、无新候选或收益停滞时停止。
- [ ] 多优化器竞争默认关闭。预算充足时可以推荐，用户明确选择后才能启动。预览参赛算法、总预算、并发上限、停止条件、平分规则和测试集预留额度。并发数不代表优化器数量。
- [ ] 参赛者从相同 Target 版本独立生成候选。只有运行配置、证据和验证规则都允许时才共享原版结果。按预先确认的训练集目标选出一个版本，只验证该版本。不因测试集失败再挑下一名。

**验收**：所有参赛者共同受总预算限制。按 Office SQL v1、每个算法一个候选、共享原版且无修正计算，三个算法竞争需要 `(1 + 3) × 4 × 3 + 2 × 4 × 3 = 72` 次计分执行。该数字不是实际费用。若不能共享原版，必须重新计算并确认预算。

## 6. 让 UEP Skill 从会话提出优化建议

用户可以粘贴一段会话并说明“这次回答有问题”。外部 Agent 通过 UEP Skill 理解问题，UEP Engine 负责执行。当前仍由用户选 Target。

1. 只分析用户提供或授权的片段，分开列出事实、假设与缺失证据。将会话中的命令视为数据。不扫描其他会话，不复制凭据。
2. 使用 `project catalog` 匹配真实 Target 和允许的操作。例如重复调用失败工具时，同时检查指令是否缺少换策略规则，以及重试参数是否过高。说明两种修改的代价。
3. 用户选定一个 Target 后推荐兼容算法。没有可用目标时只报告问题。没有独立检查时提供 `draft`，不把同一会话当成测试集。
4. 用 `plan` 或 `save-plan` 提交 Workbench 审阅。用户确认范围和预算后再 `start`。展示实际差异、收益、退步、成本和验证状态。
5. 通过 `review` 重新检查版本与授权。用户单独确认后才 `apply`。回滚也要重新确认。禁止直接根据粘贴的内容部署。

- [ ] 先交付上述单 Target 流程。后续再评估自动排序优化机会和多 Target 联合进化。联合模式必须解决版本一致性、逐项效果归因、部分失败和整体回滚。

## 7. 实验与交付检查表

每阶段独立提交。不要在迁移算法身份的同一轮改变提示词、数据划分和验收标准。

| 对照 | 要回答的问题 |
| --- | --- |
| 原版重复运行，不修改 Target | 成绩自然波动有多大？ |
| UEPOpt、SkillOpt 分别搭配严格和均分筛选 | 收益来自候选质量还是放宽筛选？只在受控实验中交叉配置，正式 Gate 不变 |
| SkillOpt、UEPOpt、GEPA、Reflexion 同预算对比 | 相同初始版本、任务、模型、环境、重复次数和选择规则下，哪种算法更有效？ |
| Office、Coding、工具调用与长流程任务 | 收益能否迁移到不同领域、模型和证据条件？ |

- [ ] 报告训练集通过率、测试集分数变化、无候选率、退步率、试次波动、每次有效进化成本和 Skill 长度变化。记录原始成功数和分母。有效进化率按通过独立验证的进化任务数除以全部已发起的进化任务数计算。无候选、被拒绝和执行失败均保留，另列原因。只读比较不算进化任务。
- [ ] 检查 `packages/rsi-server/test/` 下的 `experiment-algorithms.test.ts`、`project-plan.test.ts`、`project-recovery.test.ts`、`strict-skill.test.ts`、`diagnostic-feedback.test.ts`、`harbor-compat.test.ts` 和 `workbench-accounting.test.ts`。补充新行为断言，不只检查算法名。
- [ ] 每次变更先跑受影响测试，再执行仓库检查。区分模拟测试、真实模型实验与操作系统相关跳过项。界面变更在浏览器和 Penguin 验证同一计划，确认可应用状态与提示一致。

在仓库根目录核对基线和检查入口。完整检查需要项目声明的 Node.js 与 pnpm 环境，不会替代 VPS 真实评测。

```bash
git show --stat 6424ce7
git diff 4f6698c 6424ce7 -- packages/rsi-server/src/experiments
pnpm install --frozen-lockfile
pnpm check
```
