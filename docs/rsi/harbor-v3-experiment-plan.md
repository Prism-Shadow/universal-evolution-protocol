# Harbor 真机实验方案（自研算法主线 + 办公 30 题重跑 + 跨领域 8+8 扩展）

本文档记录 UEP 合入算法注册表（PR #19）与 RSI 实验工作台统一视图（PR #18）后的真机实验执行方案。核心策略：**先聚焦自研 `default`（Cluster-Contract Repair）算法跑通端到端真机实验与 Workbench 可视化呈现**；内置的 `reflexion` 与 `gepa` 算法留在注册表备选，不分散首轮真机算力。

---

## 1. 实验主线与阶段目标

| 阶段 | 实验范围 | 运行算法 | 题量与重复次数 | 核心验收目标 |
| --- | --- | --- | --- | --- |
| **阶段一：办公场景 30 题重跑（真机基线刷新）** | `rsi-office-bench-v1`（SQL 8 + Doc 10 + PPT 8 + XLS 4） | `default`（UEP 自研聚类契约修复） | 30 题（15 Train + 15 Test）× 3 次 = **180 trials**（`concurrency = 6`） | 在新版 UEP（含完整诊断/提案原始轨迹落盘、被覆盖尝试记录与新 RSI 实验工作台界面）上重跑办公 30 题，产出可直接展示的真机运行轨迹、均值 $\mu \pm \sigma$、方差 $\sigma^2$ 与 $\text{pass}@3$。 |
| **阶段二：跨领域 8 + 8 深度实验（Office + Coding）** | 5 大领域：`sql`、`document`、`presentation`、`bugfix`、`implementation` | 主跑 `default`（可选对比 `reflexion` / `gepa`） | 每领域 8 Train（高难/坑多题为主）+ 8 Test（`Random(42)` 盲抽）= 16 题 × 3 次 = **96 trials / 领域** | 验证自研算法在高密度陷阱训练集（5~6 道 `0` 分难题 + 2~3 道 `100` 分防回退锚点）下的提分幅度与零回退门禁表现。 |

---

## 2. 统计指标与严谨性规范（对齐 RFC-0002）

- **独立重复次数**：每题固定运行 `runs_per_case = 3` 次，隔离容器并发 `concurrency = 6`。
- **核心统计量**：
  1. **均值与标准差（$\text{score\_mean} \pm \text{score\_std}$）**：跨 3 次独立 attempt 计算样本均值 $\mu$、样本方差 $\sigma^2$ 与标准差 $\sigma$。
  2. **$\text{pass}@3$**：3 次独立运行中至少 1 次拿到满分的题目占比。
  3. **单题回退（`regressions`）**：测试集上任何单题候选均分低于基线均分即触发 `score_strict` 门禁拦截。
  4. **轨迹可审计性**：每轮自动保存 `diagnose_input_summary`、`diagnose_raw_reply`、`propose_input_summary`、`propose_raw_reply` 与 `propose_repairs`，在 RSI 实验工作台 中可直接点开核查。

---

## 3. 五大领域「8 + 8」真机实验选题表

> 选题规则：前 8 道训练集题目（`diagnostic`）专门挑选基线 `0` 分（或部分分）的深坑难题（5~6 道）搭配 2~3 道 `100` 分防回退锚点题；后 8 道测试集题目（`holdout`）使用确定性种子 `Mulberry32(42)` 从官方 `TEST_60` 池纯随机盲抽。

### 3.1 `sql` 领域（目标 Skill：`office-sql-analysis-v0`，8 Train + 8 Test = 16 题）

| 划分 | 题号 (`task_id`) | 基线参考分 | 核心陷阱与考察点 |
| --- | --- | --- | --- |
| **Diagnostic (8)** | `spider2-local007` | `0` | 棒球生涯跨度：年月日分量拆解与指定阶段四舍五入（直接除 365.25 必错） |
| | `spider2-local021` | `0` | 板球单场破 50 分球员生涯均分：资格筛选粒度（单场）与聚合粒度（全生涯）分离 |
| | `spider2-local025` | `0` | 板球最高单局回合均分：孤立比赛 ID 过滤 + 并列最高分确定性平局消歧 |
| | `spider2-local056` | `0` | 数字音乐库多表聚合与空值/边界过滤陷阱 |
| | `spider2-local059` | `0` | 硬件销售部门 Top3 均值：`product_code` vs `product` 粒度混淆 + 输出列形状 |
| | `spider2-local004` | `100` | 防回退锚点（巴西电商客单价 Top3 客户活跃周数） |
| | `spider2-local019` | `100` | 防回退锚点（摔跤赛事胜率统计） |
| | `spider2-local024` | `100` | 防回退锚点（板球综合统计） |
| **Holdout (8)**<br>`Random(42)` | `spider2-local017`、`spider2-local028`、`spider2-local032`、`spider2-local034`、`spider2-local037`、`spider2-local049`、`spider2-local054`、`spider2-local065` | 测试集 (`-`) | 跨加州交通、巴西电商、独角兽投资、音乐与外卖库的未见测试集题目 |

### 3.2 `document` 领域（目标 Skill：`office-document-v0`，8 Train + 8 Test = 16 题）

| 划分 | 题号 (`task_id`) | 基线参考分 | 核心陷阱与考察点 |
| --- | --- | --- | --- |
| **Diagnostic (8)** | `docops-848be3232121` | `0` | DocOps 复杂文档结构重排与多级样式契约失败 |
| | `docops-c10d8ff0ebd0` | `0` | DocOps 表格/段落精确格式与内容提取失败 |
| | `osworld-bb83cab4` | `0` | OSWorld 跨段落排版与属性保持失败 |
| | `osworld-ecc2413d` | `0` | OSWorld 文档转换与特定节属性丢失 |
| | `tac-90c83d413678` | `66.7` | TheAgentCompany 企业文档多步生成（部分检查项漏失） |
| | `osworld-4bcb1253` | `95.9` | 边界细节题（95.9 分，仅差最后一项细微样式校验） |
| | `docops-dce2495cbaee` | `100` | 防回退锚点（DocOps 标准文档编辑） |
| | `osworld-00fa164e` | `100` | 防回退锚点（OSWorld 标准文档操作） |
| **Holdout (8)**<br>`Random(42)` | `docops-9057db265b66`、`docops-cabb4dd2c4fa`、`docops-cb91d5149a37`、`docops-cfd1b39ca485`、`docops-dca37e0b0b20`、`docops-e9eb9ae9f9d4`、`osworld-6a33f9b9`、`osworld-8472fece` | 测试集验证 | 含 4 道硬题（`0`）与 4 道未测试集题目（`-`） |

### 3.3 `presentation` 领域（目标 Skill：`office-presentation-v0`，8 Train + 8 Test = 16 题）

| 划分 | 题号 (`task_id`) | 基线参考分 | 核心陷阱与考察点 |
| --- | --- | --- | --- |
| **Diagnostic (8)** | `osworld-05dd4c1d` | `0` | 幻灯片批量布局调整与元素对齐坐标偏差 |
| | `osworld-08aced46` | `0` | 多页 PPT 形状属性、字体字号与颜色 RGB 精确匹配 |
| | `osworld-39be0d19` | `0` | 演示文稿图表/表格嵌入与原有占位符保留 |
| | `osworld-73c99fb9` | `0` | 跨页幻灯片顺序、动画/切换或备注栏修改遗漏 |
| | `osworld-9cf05d24` | `0` | 复杂文本框嵌套样式与段落缩进丢失 |
| | `osworld-eb303e01` | `0` | 模板替换时误删非目标装饰元素 |
| | `osworld-0a211154` | `100` | 防回退锚点 |
| | `osworld-70bca0cc` | `100` | 防回退锚点 |
| **Holdout (8)**<br>`Random(42)` | `osworld-3161d64e`、`osworld-358aa0a7`、`osworld-550ce7e7`、`osworld-5cfb9197`、`osworld-7dbc52a6`、`osworld-9ec204e4`、`osworld-af2d657a`、`osworld-ce88f674` | 测试集 (`-`) | 8 道未见 OSWorld PPT 测试集题目 |

### 3.4 `bugfix` 领域（目标 Skill：`coding-bugfix-v0`，8 Train + 8 Test = 16 题）

| 划分 | 题号 (`task_id`) | 基线参考分 | 核心陷阱与考察点 |
| --- | --- | --- | --- |
| **Diagnostic (8)** | `swe-bench-live--cyclotruc__gitingest-115` | `0` | 路径过滤与树结构遍历边界条件回归 |
| | `swe-bench-live--jlowin__fastmcp-279` | `0` | MCP 协议异步会话生命周期与序列化异常 |
| | `swe-bench-live--pdm-project__pdm-3109` | `0` | Python 包管理依赖锁定与版本约束冲突解析 |
| | `swe-bench-live--pdm-project__pdm-3435` | `0` | 虚拟环境构建钩子与元数据回退失败 |
| | `swe-bench-live--yt-dlp__yt-dlp-12714` | `0` | 复杂正则提取器与回退分支破坏既有站点解析 |
| | `swe-gym--conan-io__conan-13326` | `0` | Conan 构建配置继承与交叉编译工具链传播缺陷 |
| | `swe-bench-live--piskvorky__smart_open-833` | `100` | 防回退锚点（流式 I/O 包装器修复） |
| | `swe-gym--facebookresearch__hydra-2290` | `100` | 防回退锚点（Hydra 配置覆盖解析） |
| **Holdout (8)**<br>`Random(42)` | `swe-bench-live--koxudaxi__datamodel-code-generator-2257`、`swe-bench-live--koxudaxi__datamodel-code-generator-2260`、`swe-bench-live--kozea__radicale-1766`、`swe-bench-live--pypa__twine-1188`、`swe-bench-live--yt-dlp__yt-dlp-11425`、`swe-gym--dask__dask-7138`、`swe-gym--getmoto__moto-5321`、`swe-gym--iterative__dvc-2231` | 测试集 (`-`) | 8 道跨仓库真实 Issue 修复题（测试集） |

### 3.5 `implementation` 领域（目标 Skill：`coding-implementation-v0`，8 Train + 8 Test = 16 题）

| 划分 | 题号 (`task_id`) | 基线参考分 | 核心陷阱与考察点 |
| --- | --- | --- | --- |
| **Diagnostic (8)** | `swe-bench-live--aiogram__aiogram-1670` | `0` | 异步 Bot 框架新增方法参数签名与类型注解遗漏 |
| | `swe-bench-live--instructlab__instructlab-2540` | `0` | CLI 新增子命令选项与配置文件 schema 联动校验 |
| | `swe-bench-live--instructlab__instructlab-3125` | `0` | 多模块流水线特性扩展时漏改下游调用方 |
| | `swe-bench-live--jupyterlab__jupyter-ai-962` | `0` | 插件接口扩展与默认配置兼容回退失败 |
| | `swe-gym--conan-io__conan-13729` | `0` | 新增图依赖查询能力时未处理循环/空节点边界 |
| | `swe-gym--facebookresearch__hydra-2014` | `0` | 配置实例化新语法支持与错误提示格式不符 |
| | `swe-gym--dask__dask-7688` | `100` | 防回退锚点（Dask 分布式计算算子实现） |
| | `swe-gym--pandas-dev__pandas-57102` | `100` | 防回退锚点（Pandas DataFrame 新特性实现） |
| **Holdout (8)**<br>`Random(42)` | `swe-bench-live--aiogram__aiogram-1575`、`swe-bench-live--deepset-ai__haystack-9242`、`swe-bench-live--falconry__falcon-2248`、`swe-bench-live--instructlab__instructlab-2789`、`swe-bench-live--projectmesa__mesa-2418`、`swe-bench-live--sissbruecker__linkding-984`、`swe-gym--conan-io__conan-12854`、`swe-gym--pandas-dev__pandas-50844` | 测试集 (`-`) | 8 道跨仓库真实新特性测试集题目 |
