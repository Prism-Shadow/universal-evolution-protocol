# PRFC-0028 RSI API

[English](PRFC-0028-rsi-api.md)

- Feature Name: `rsi-api`
- Start Date: 2026-11-27
- PRFC PR: none yet (native to this repository)
- Implementation PR: —（协议展示页在 `feat/rsi-api-landing` 分支；运行时按三个里程碑 M1–M3 分阶段实现）

## Summary
[summary]: #summary

RSI API（Recursive Self-Improvement API，路由前缀 `/api/rsi/v1`）是一套面向外部编码 Agent 的自进化协议，用来把 Codex CLI、Claude Code、OpenCode 或自定义 HTTP Adapter 接入 PenguinHarness 内部自进化平台。协议禁止 Agent 在运行中直接修改线上 Skill，所有更新都须按四个阶段、六个步骤完成。系统先通过主动推送（`traces.push`）和按需拉取（`traces.pull`）两条路径，把符合 AMSP 格式（[PRFC-0018](./PRFC-0018-amsp.zh.md#amsp)）的真实会话打包为带版本号的 `SessionSnapshot`，存入物理隔离的 `rsi_*` 表空间，再将快照冻结并锁定（pin）为可复现的评测基准集（Benchmark）。随后，平台在隔离环境中以线上基线 `v0` 为对照，离线迭代候选 Skill 包 `v1`。只有当带 SHA-256 完整性摘要的验证凭证（`VerificationProof`）通过 8 步确定性校验后，Adapter 才能通过 `skills.push` 备份原目录并原子写回，若写回或上线后出现异常，则由 `skills.rollback` 原子恢复。由于不同外部系统开放的日志深度不一样，协议在接口契约中显式记录五个遥测域的四态可见性与缺口（`gaps`），拆分入库状态（`SyncState`）和本地待发状态（`DeliveryStatus`），并用三层 Skill 证据（`skill_evidence`）区分已安装、已加载和已调用，防止下游把没读到的数据误当作「确实没有」。

## Motivation
[motivation]: #motivation

### Skill 自进化的两个工程难题

现代 Agent 的表现高度依赖 Harness 层配置，包括 Skill、Hook、指令文件与工具定义。让模型直接改写 Skill 定义文件（`SKILL.md`）在技术上已经没有门槛，但要在工程中可靠落地，必须先解决两个问题：

1. **缺乏可复现的基线对照。** 仅凭个别失败会话去改 Skill 很容易过拟合，一次改动可能修好了眼前这个用例，却在高频场景里引入回归。如果不把线上基线 `v0` 和候选版本 `v1` 放到同一份冻结的 Benchmark 上，用相同的模型、思考等级和相同的每题运行次数做对照评测，就无法判断改动究竟提升了整体表现，还是把其他场景改坏了。
2. **外部 Harness 提供的数据天然不完整。** 日志可能被截断，企业策略可能屏蔽工具调用或子会话，一次性运行也可能没有完整落盘，部分来源甚至不支持重读历史。如果系统把「没读到」记为 `0` 或空数组 `[]`，就会把数据缺失当成「确实没有发生」，从而抽到有偏差的 Benchmark 样本，也会低估某个 Skill 的实际触发比例或错判它的作用。

### 跨 Harness 的统一适配协议边界

PenguinHarness 已经通过 AMSP（[PRFC-0018](./PRFC-0018-amsp.zh.md#amsp)）定义了统一的会话事件记录格式，并通过 RSI Toolkits（[PRFC-0019](./PRFC-0019-rsi-toolkits.zh.md#评测契约)）定义了优化算法与评测契约。但系统目前缺少连接外部运行环境与内部平台的标准协议边界。RSI API 要补上这一层，让各类外部 Harness 以较低的适配成本接入同一套离线自进化闭环，同时守住三条工程底线：不阻塞宿主运行、不伪造缺失数据、未经验证不写回线上目录。

## Guide-level explanation
[guide-level-explanation]: #guide-level-explanation

### 三层架构与 6 步闭环

系统按职责划分为三层：

1. **L1 外部 Harness** — 照常运行日常任务（包括 Codex CLI、Claude Code、OpenCode、Penguin 原生或自定义 Agent）。外部可选装的观察型 Hook 必须保持空 `stdout` 并返回 `exit 0`，绝不阻塞主流程或干预 Agent 行为，因为部分宿主会把 Hook 输出当成控制指令，或把非零退出码当成阻断信号，直接打断当前会话。
2. **L2 轻量化 Adapter 边界** — 运行在外部 Harness 所在的来源机器上。除了 `traces.push` 需要接收推送而部署在 RSI 接收端外，其余 `/api/rsi/v1` 接口均由 Adapter 提供。Adapter 负责把原生日志或 RPC 事件流转换为统一格式的 `SessionSnapshot`，用本地持久队列缓冲待发数据，为每条 `(source_id, session_id)` 轨迹单调递增分配版本号 `revision`，并在写回 Skill 前执行确定性校验。
3. **L3 RSI 内部平台** — 负责汇聚、评测和优化。平台包含 RSI 接收端、物理隔离的 `rsi_*` 表空间（`rsi_sources`、`rsi_sessions`、`rsi_revisions`）、Benchmark 冻结与版本锁定（pin）管理、离线优化器、`VerificationProof` 校验闸门以及面向用户的 RSI 工作台。

全流程围绕四个阶段顺时针串联 1 至 6 步闭环：

| 闭环阶段 | 协议步骤（1–6） | 解决的核心工程问题 | 关键产出 | 对应工作台位置 |
|---|---|---|---|---|
| **1. 本地数据沉淀** | 1. `harness.info` 探测能力<br>2. `traces.list` + `traces.pull` 读取历史<br>3. `hooks.*` + `traces.push` 增量推送 | 非阻塞采集真实交互，断网本地缓冲不丢数据，显式记录可见性与缺口 | 隔离表空间 `rsi_*`、`visibility`、`gaps` | 平台前置（接入与采集） |
| **2. 生成量化基准集** | 4. 清洗聚类并按 `(source_id, session_id, revision, content_sha256)` 冻结 pin | 锁定评测尺子，外部继续对话或清理历史不影响已冻结 Benchmark | Benchmark 包与冻结快照 pin | 「出题」+「评估」标签 |
| **3. Skill 离线优化** | 5. `skills.pull` 拉取完整包锁定 `v0`，在隔离 Runner 中基于 Benchmark 迭代 `v1` | 物理隔离实验区与线上目录，防止边改边测污染生产环境 | 候选 `SkillBundle` `v1` 与多维指标 | 「优化」标签 |
| **4. 验证写回与回滚** | 6. 签发 `VerificationProof`；`skills.push` 校验凭证与 `base_hashes` 后备份替换；异常调 `skills.rollback` | 落实先验后写闸门，拦截并发外部改动，支持一键原子回滚 | `VerificationProof`、`backup_id`、`trust_state` | 「优化」标签（上线收尾） |

**双路径采集统一性（`pull` + `push`）。** 平台按 ID 补拉历史（`traces.pull`）和 Adapter 运行中主动推送（`traces.push`）共用同一套日志读取器、`AmspRecord` 归一化逻辑和 `revision` 分配规则。为了防止补拉历史时意外改动本地队列状态，Adapter 侧的 `traces.pull` 必须保持严格只读。平台拉回快照后，会在进程内把它交给 RSI 接收端走内部导入路径，直接复用 `traces.push` 按版本号与摘要比对的合并入库逻辑，避免两条路径写出互相覆盖的历史。

**单条 Trace 与 Benchmark 的边界。** 单条 Trace 只能还原某一次任务的上下文、Skill 证据链和执行结果。因为单个会话的成败带有偶然性，所以要判断候选版本 `v1` 是否真的优于基线 `v0`，必须以同一份冻结 Benchmark 上的对照评测数据为准。

### 接入分级：白盒、灰盒与黑盒

外部系统开放的信息深度各不相同，因此协议用 `access_level` 提供接入层级摘要。不过客户端判断某个接口能否调用时，不能只看 `access_level`，必须确认目标通信方向在 `connection_modes` 中，且 `capabilities` 里对应的能力位为真：

| 接入层级 | 可读遥测内容 | 可写资产 | 协议可用性特征 | 工作台与评测边界 |
|---|---|---|---|---|
| **白盒**（`white_box`） | 完整对话、工具调用、Skill 证据、子会话、原始日志 | Skill、Hook、回滚 | 全方法可用（`eval.run` 可选）；核心域通常为 `available` | 展示完整会话树、工具链、Skill 证据徽标与自动化写回 |
| **灰盒**（`gray_box`） | 部分对话、工具或 Skill 证据，子会话可能不全 | 部分 Skill 或需人工确认 | `harness.info` + `traces.*` 必备；`hooks.*` / `skills.*` 按能力位开放 | 对 `partial` 域标注覆盖度；写回须强制校验 `VerificationProof` |
| **黑盒**（`black_box`） | 仅有输入输出或外部评测分数 | 通常不可写 | 仅 `harness.info` + `traces.*`（或外部录入 scoreboard）；Hook 与写回返回 `501` | 隐藏 Hook 与写回操作；仅做输入输出评分，严禁声称 Skill 归因 |

### 三大正交状态模型

为了避免把「尚未同步」「无权读取」和「已检查确实未用」混为一谈，协议用三个独立的状态模型分别描述：

1. **五域四态可见性（`visibility` + `gaps`）。** 每个 `SessionSnapshot` 都必须声明 `messages`、`tool_calls`、`skill_usage`、`subagents`、`raw_log` 五个域的四态之一：
   - `available`：已确认持有全部可读内容；只有在此状态下，代表本次会话已使用 Skill 列表的 `active_skills: []` 才合法（表示已检查且确实未使用）。
   - `partial`：仅读到一部分内容，必须附带至少一条内容 `Gap`（记录 `{returned, total_known?}` 或 `{lost_from, lost_to}`），说明读到了多少或漏了哪一段。
   - `unavailable`：来源确定不提供或权限拒绝，此时必须省略对应的业务字段并附一条 `Gap`（原因为 `unsupported`、`policy` 或 `denied`）。
   - `unknown`：Adapter 无法判断来源是否提供或是否读全，此时也必须省略对应字段并附一条 `Gap`（原因为 `unreported` 或 `source_error`）。接收端校验 `visibility` 时默认按 fail-closed 处理，漏掉某个域的键会自动归为 `unknown`；如果连整个 `visibility` 对象都缺失，则直接返回 `400` 拒绝该快照。
2. **交付状态拆分（`SyncState` 与 `DeliveryStatus`）。** 网络传输延迟只影响同步进度，不应污染内容可见性，因此协议单独定义了两个状态字段。`SyncState`（`synced` / `pending` / `stale`）专用于记录平台数据库的入库状态，且只能由 RSI 接收端填写，遇到延迟时标为 `"pending"` 或 `"stale"`，不得降级 `visibility = "available"` 或伪造内容 `Gap`。与此同时，Adapter 通过 `DeliveryStatus`（包含 `source_revision`、`pending_count`、`buffer_bytes`）暴露本地待发队列的积压量。当本地缓冲达到上限（建议 `2 GB` 或 `14 天`）后，Adapter 必须停止采集并记录 `not_captured` gap，禁止静默覆盖最旧数据，以免未同步的旧轨迹悄无声息丢失。
3. **Skill 三层证据（`skill_evidence`）。** 宿主机上安装的 Skill 往往只有一部分在某次会话里真正被用到，因此协议把 Skill 证据分成三层：
   - 层 1（**已安装 Installed**）：通过 `skills.pull` 扫描宿主机目录得到的资产清单。这些 Skill 未必参与本次会话，因此绝不写入 `active_skills`。
   - 层 2（**已加载 Loaded**）：会话通过确定性方式声明或读取了该 Skill（包括 `source_metadata`、`prompt_roster`、`use_skills_marker`、`tool_read`），或通过读取文件的 Shell 命令启发式推测出已加载（`shell_read`）。
   - 层 3（**有使用证据 Invoked**）：来源显式记录了该 Skill 的调用（`explicit_invocation`）。
   只有层 2 和层 3 的记录可以进入 `active_skills`，且要求 `set(active_skills) == set(skill_evidence.name)`。如果某个来源只能靠 `shell_read` 启发式推测加载情况，就可能漏掉通过其他方式读取的 Skill，因此此时 `skill_usage` 最多只能标为 `partial`；当没有扫到任何证据时，也必须省略 `active_skills`，严禁填写空数组 `[]`。

### 离线五档持久化保证

| 数据状态 | 持久化与一致性保证 | 恢复方式 | 协议表达 |
|---|---|---|---|
| **1. RSI 已入库** | 数据库事务提交后才返回 ack；`(source_id, session_id, revision)` 唯一 | 无需恢复；ack 丢失重推按 `(revision, content_sha256, metadata_sha256)` 幂等去重 | `accepted: "stored" \| "duplicate"`，`sync.state = "synced"` |
| **2. 外围已采集未送达** | Adapter 本地持久队列重启不丢，采集零阻塞，未 ack 保留 | 重连后自 `last_acked_revision` 起 at-least-once 重推，或平台按 ID `traces.pull` | `hooks.status.delivery`，`sync.state = "pending"`，`409 not_synced_yet` |
| **3. 来源从未开放** | 协议内永久记录缺口，严禁自动重试伪装成功 | 标 `unsupported` / `policy` / `denied` 并停止自动重试 | `visibility = "unavailable"` + `Gap`，省略对应字段 |
| **4. 一次性事件** | 仅已落盘部分可重发，未落盘区间诚实报告丢失 | `source_replay = false` 强制 `local_buffer`；恢复后上报丢失区间 | `gaps: [{domain, reason: "not_captured", detail: {lost_from, lost_to}}]` |
| **5. 旧快照晚到** | 严格按 `revision` 仲裁，不受网络顺序与跨机时钟偏差影响 | 响应返回最新 `stored_revision`，发送方刷新并推进更高 `revision` | `accepted: "stale_ignored"`（`strict: true` 返回 `409 snapshot_stale`） |

如果外部 Harness 清理了本地历史，平台后续调用 `traces.pull` 时会收到 `404 session_not_found`。不过 RSI 平台会继续保留此前已入库的快照，并在界面上标注数据只截至 `revision N`。

### 工作台三标签映射与六类异常恢复

外部系统的接入、历史补拉与增量采集都在平台前置流程中完成，工作台（`@penguinharness/rsi-workbench`）通过两个核心功能区承接后续闭环。其中「**出题 + 评估**」标签对应阶段 2，用于冻结 Benchmark 和评测基线 `v0`；当不同批次的数据覆盖度不一致时，界面会显示不可比警告，并禁止将它们连成同一条趋势线。进入阶段 3 和阶段 4 后，用户切换到「**优化**」标签，查看离线迭代出的候选版本 `v1`，结合多维指标的帕累托图和逐题回归结果判断是否达标，最后确认推送或一键回滚。

接口失败时统一返回 `RsiError` 结构，包含错误码 `code`、所属阶段 `phase`、是否可重试标记 `retryable`，以及剔除了私有评分细则的修复提示 `repair_hint`。客户端可根据这些字段把异常收敛为六类确定性恢复动作：

- **补拉历史或等待同步**：对应 `source_unavailable`、`not_synced_yet`。
- **重推完整快照**：对应 `revision_gap`。
- **重新授权**：对应 `unauthorized`、`permission_denied`。
- **人工处置**：对应 `hook_trust_pending`、`verification_gate_failed`、`revision_pinned`、`rollback_failed`。
- **接受降级**：对应 `unsupported_capability`、`hook_write_denied`、`target_write_denied`。
- **人工合并冲突**：对应 `revision_conflict`、`skill_conflict_detected`、`request_id_conflict`。

## Reference-level explanation
[reference-level-explanation]: #reference-level-explanation

### 标准方法、HTTP 路由与鉴权约定

协议 `v1` 定义了 11 个 `<domain>.<action>` 标准方法（9 个核心方法与 2 个可选扩展），路由统一挂在 `/api/rsi/v1` 下，字段名与错误码采用 `snake_case`，时间戳采用 UTC ISO 8601。除了 `traces.push` 由 **RSI 接收端**暴露外，其余 10 个方法都由 **Adapter** 提供：

| 类别 | 标准方法 | 提供方 | HTTP 路由（`/api/rsi/v1`） | 幂等性 | 凭据要求 | 核心职责 |
|---|---|---|---|---|---|---|
| 能力发现 | `harness.info` | Adapter | `GET /info` | 幂等 | `control:read` | 返回 `source_id`、`harness_type`、方向、`access_level`、能力位与默认可见性 |
| Hook 管理 | `hooks.install` | Adapter | `POST /hooks` | 按 `hook_id` | `control` + `hooks:manage` | 备份原配置后增量安装非阻塞观察型 Hook |
| Hook 管理 | `hooks.status` | Adapter | `GET /hooks/status` | 幂等 | `control` + `hooks:read` | 返回四态 `status`、原生 `trust_status`、`DeliveryStatus` 与 `action_required` |
| Hook 管理 | `hooks.uninstall` | Adapter | `DELETE /hooks/:hook_id` | 幂等 | `control` + `hooks:manage` | 按 `hook_id` 摘除并恢复配置；默认保留本地缓冲，显式 `purge_buffer: true` 才清空 |
| 轨迹发现 | `traces.list` | Adapter | `POST /traces/list` | 幂等 | `control:read` | 按 `(source_updated_at DESC, source_id ASC, session_id ASC)` 页码分页（无公开 cursor） |
| 轨迹读取 | `traces.pull` | Adapter | `POST /traces/pull` | 幂等 | `control:read` | 按 `{session_id}` 纯读返回完整 `SessionSnapshot` |
| 轨迹写入 | `traces.push` | **RSI 接收端** | `POST /traces/push` | `revision` + 双摘要 | `ingest` token（绑定 `source_id`） | 接收 `delta` 或 `snapshot`，事务提交后返回 ack |
| Skill 拉取 | `skills.pull` | Adapter | `POST /skills/pull` | 幂等 | `control:read` | 拉取完整目录包 `SkillBundle[]` 锁定基线 `v0` |
| Skill 推送 | `skills.push` | Adapter | `POST /skills/push` | 按 `request_id` | `control` + `skills:write` | 校验 `VerificationProof` 与 `base_hashes` 后备份并原子替换目录 |
| 可选扩展 | `skills.rollback` | Adapter | `POST /skills/rollback` | 按 `backup_id` | `control` + `skills:write` | 校验 `expected_current_hashes` 后按备份原子恢复 |
| 可选扩展 | `eval.run` | Adapter | `POST /eval/run` | 非幂等 | `control` + `eval:run` | 在隔离真机环境运行单个用例并返回 `session_id` 供 `traces.pull` 读取 |

工作台展示「已入库会话」时直接查询 RSI 内部存储，不调用 Adapter 的 `traces.list`。

**鉴权与拦截规则。** 服务端接口只接受 `Bearer` Token 和 JSON 请求体，不接受 Cookie，也不开放通配符 CORS。收到请求后，服务端须校验三类前置条件：缺少所需 scope 时返回 `403 permission_denied`，调用未声明的能力时返回 `501 unsupported_capability`，遇到非 `"v1"` 的 `protocol_version` 时返回 `400 protocol_version_unsupported`。在令牌分权方面，协议规划了按连接隔离的 `ingest` 与 `control` 两类令牌（草案标记为 `v1-draft`）。目前代码暂用管理员令牌加每 Agent API Key 过渡，细粒度的签发与轮换将在首个实现里程碑（M1）中补齐。

### 能力发现与 Hook 生命周期（`HarnessInfo` 与 `HookStatus`）

`HarnessInfo` 是判断外部连接能力的唯一依据：

- **必填字段**：包含 `protocol_version`（固定为 `"v1"`）、`source_id`、`harness_type`（`"codex" | "claude_code" | "opencode" | "penguin" | "custom"`）、`connection_modes`（`Array<"push" | "pull">`）、`access_level`（`"white_box" | "gray_box" | "black_box"`）、`capabilities` 与 `default_visibility`，可选提供 `harness_version`。其中 `source_id` 必须由机器、Harness home 与 profile 共同生成，并在重启后保持不变；严禁使用当前工作目录 `cwd`，因为用户在多个目录启动同一个 Agent 时，`cwd` 会不断变化，导致同一来源的历史被拆散。`capabilities` 细分为四组能力位：`traces.{list,pull,push,source_replay}`、`skills.{pull,push,rollback,needs_manual_approval,scopes,writable}`、`hooks.{install,events}` 与 `eval.run`。
- **连接绑定与仅出站上报**：每条连接在平台侧直接绑定到一个 Project（以及可选的 Workspace 或 Agent）。当连接只支持出站推送（`connection_modes` 为 `["push"]`）时，Adapter 必须在首次调用 `traces.push` 时附带 `connection` 能力摘要，让平台得知它的能力边界。
- **不可重放来源的缓冲限制**：当 `traces.source_replay === false` 时，说明来源无法在事后重新读取历史日志，断网或日志清理都会导致永久丢数。因此调用 `hooks.install` 时必须使用 `"local_buffer"` 本地缓冲模式；若传入 `delivery.mode: "native_log"`，Adapter 应返回 `400 invalid_request`。

`HookStatus` 将协议运行状态与宿主原生信任状态分开表达：

- `status` 取 `"not_installed" | "pending_trust" | "active" | "broken"` 四态，禁止用布尔值掩盖「已安装但尚未被宿主信任」或「配置已损坏」等中间状态。
- `trust_status` 取 `"managed" | "trusted" | "untrusted" | "modified" | "unknown"`。只要宿主原生信任态为 `untrusted` 或 `modified`，或者 Hook 配置的当前摘要 `current_hash` 与已信任摘要 `trusted_hash` 不一致，协议 `status` 就必须进入 `pending_trust`，并附带 `action_required`（例如 `"trust_hook"`）提示用户确认。
- 安装 Hook（`hooks.install`）前，Adapter 必须先备份原有配置文件（返回 `config_backup_paths`），并支持 `dry_run: true` 预演变更。
- 卸载 Hook（`hooks.uninstall`）时，Adapter 应精准摘除指定 `hook_id` 的配置并恢复备份，同时默认保留本地待发缓冲，避免未送达的轨迹随卸载丢失。

### 版本化快照、归一化与 `revision` 仲裁（`SessionSnapshot`）

`SessionSnapshot` 表示 `(source_id, session_id)` 在某个单调递增版本号（`revision >= 1`）下的完整快照。只传元数据更新或增量推送（`delta`）时，可以改用省略了 `records` 字段的 `SnapshotHeader`。

- **核心字段**：一份快照包含四类信息。身份与拓扑字段包括 `session_id`、`source_id`、`harness_type`、`harness_version?`、`normalization?`（`"native" | "normalized" | "unknown"`）、`workspace?`、`parent_session_id?`、`forked_from_id?` 与直接子会话引用 `child_sessions?`（`ChildRef[]`）。时间与生命周期字段包括 `started_at`、`started_at_source`、`updated_at`、`ended_at?` 和 `status`（取 `"running" | "idle" | "completed" | "interrupted" | "unknown"`；会话状态只反映运行生命周期，不设 `"failed"`，以免把单次工具报错混同为整条会话异常）。版本与内容字段包括 `revision`、`content_sha256`、`metadata_sha256`、`records`（`AmspRecord[]`）、`contexts?`、`tasks?`、`summary?`、`active_skills?` 与 `skill_evidence?`。可观测与完整性字段包括 `visibility`、`gaps?`、`sync?`（仅由接收端填写）、`integrity?`（`{dropped_lines, torn_tail}`）以及 `raw_path?`。其中 `raw_path` 只有在请求显式传了 `include_raw_path: true` 且 `raw_log` 域可见时才返回，而且平台严禁直接打开该路径，因为它是来源机器的本地文件路径，跨机既不可达也存在越权读取风险。
- **顺序与容量上限**：Adapter 必须按日志文件分片序号升序和文件内行序拼接 `records`，严禁按时间戳重新排序，因为同一毫秒内的多条事件或跨进程时钟偏差会打乱真实先后顺序，并破坏 `content_sha256` 的稳定性。流式输出产生的中间片段（`partial_*`）、已展开的 `origin` 子记录与内部索引都不写入快照。单条会话上限为 `<= 50,000` 条可见记录且总大小 `<= 64 MB`，单次 `traces.push` 请求体上限为 `<= 16 MB`，超限时服务端应返回 `413 payload_too_large`。
- **`ChildRef` 递归拉取**：父快照只在 `child_sessions` 中列出直接子会话引用（`{session_id, source_id?, relation, readable, reason?}`），工作台按这些引用递归调用 `traces.pull`，同时维护 `visited` 集合防止循环，并将默认递归深度限制为 `8`。跨来源的子会话标为 `readable: false, reason: "cross_source"`。当父会话与子会话同时入选同一份 Benchmark 时，统计 token 消耗必须先去重并显式声明口径，否则子会话开销会被重复计入，拉高整体成本读数。
- **`NormalizedSessionMeta` 与五域过滤**：无论其余遥测域是否可见，归一化后的会话基础元数据（`NormalizedSessionMeta` 中的 `always-retained` 字段）都必须始终保留，包括 `session_meta` 的五个核心字段（`session_id`、`provider`、`model_id`、`model_context_window`、`source`）以及结构化生命周期事件 `event_msg`（`task_*`、`request_*`、`compaction_*`、`session_update`、`abort`）。其余字段按五个可见性域分别过滤：`messages` 控制对话内容、`system_prompt`、`token_usage` 与 Hook 记录；`tool_calls` 控制工具调用与输出、`tool_list_ready`、`mcp_connect_*` 与 `approval_decision`；`subagents` 控制 `subagent` 指针；`skill_usage` 控制 Skill 证据；`raw_log` 控制 `raw_path`、`agent_state` 与 `workspace`。遇到不可见域时，Adapter 必须在计算 `content_sha256` 之前把对应字段彻底剔除并记录 `Gap`，严禁填入 `""` 或 `0`。

**接收端 `revision` 三分支合并仲裁（通用于 `traces.push` 与 `traces.pull` 内部导入）：**

1. `revision < stored_revision`：旧快照永不覆写新版本。默认返回 `accepted: "stale_ignored"` 与最新的 `stored_revision`；若请求开启了 `strict: true`，则返回 `409 snapshot_stale`。
2. `revision == stored_revision`：接收端比对 `content_sha256` 与 `metadata_sha256`。两者完全一致时按幂等重推处理，返回 `accepted: "duplicate"`；只要任一摘要不同，就返回 `409 revision_conflict`。
3. `revision > stored_revision`：接收端按提交模式执行入库。增量提交（`mode: "delta"`）要求请求携带的 `base_revision` 等于当前 `stored_revision`，并在拼接记录后重算 `content_sha256` 校验一致性；版本号断层时返回 `409 revision_gap`，摘要不符时返回 `409 revision_conflict`。全量提交（`mode: "snapshot"`）会直接原子替换整份快照。遇到可见性升降级时，增量追加无法补回旧记录里被剔除的字段，也无法抹去新近屏蔽的内容，所以必须改用全量 `snapshot` 提交。

**保留与锁定（Pin）策略：** 每条会话的最新 `revision` 会长期保留，未被锁定的历史版本默认保留 30 天（支持配置调整）。一旦某个版本被 Benchmark 引用，系统就会持续锁定它，直到所有引用它的 Benchmark 都被删除；在此期间如果显式发起清理请求，服务端必须拒绝并返回 `409 revision_pinned`。

### Skill 传输包、原子写回与回滚（`SkillBundle`）

`SkillBundle` 用来传输自包含的 Skill 目录，包含名称 `name`（须匹配 `^[A-Za-z0-9_-]+$`）、类型 `kind`（`v1` 固定为 `"skill"`）、可选的 `description` 与 `version`、整包摘要 `content_sha256`，以及文件列表 `files`（每项为 `{rel_path, encoding: "utf8" | "base64", content}`）。

- **格式与大小上限**：包根目录必须包含 `SKILL.md` 且其 YAML frontmatter 中的 `name` 合法。文件路径 `rel_path` 统一使用 POSIX `/` 分隔符和 Unicode NFC 规范化形式，Adapter 须拒绝绝对路径、`..` 路径穿越、符号链接、反斜杠以及大小写或 NFC 冲突。普通文件按原始字节以 `0644` 权限落盘，禁止修改换行符或字符编码，因为任何字节变动都会导致 `content_sha256` 校验失败。体积限制为解码后总大小 `<= 14 MB`、文件数 `<= 200`、单文件 `<= 5 MB` 且 JSON 请求体 `<= 20 MB`；超出体积限制返回 `413 skill_too_large`，格式或路径非法返回 `422 skill_invalid_format`。
- **`skills.pull`**：接收 `{agent_id?, names?}`，对目标目录做强格式校验后返回 `{pulled_at, skills: SkillBundle[]}`，用于在离线优化前锁定基线 `v0`。
- **`skills.push`**：接收 `{agent_id?, mode: "merge", skills: [SkillBundle], base_hashes, request_id, verification, rollout_stage, backup_before_write: true, dry_run?}`，响应返回 `{backup_id?, applied, skipped, conflicts, diffs, bundle_hashes, trust_state, already_applied?}`。`v1` 规定每次请求最多推送 1 个包，强制启用 `backup_before_write: true`，且只允许集合级 `mode: "merge"`——即仅新增或覆盖本次提交的 Skill，不动宿主机其他目录，不支持删除或改名（新增 Skill 时在 `base_hashes[name]` 填 `"absent"`）。请求中的 `rollout_stage`（`"canary"` 或 `"full"`）目前只用作审计与观测阶段标记，并不会切分实际流量。
- **五步写回保护链**：Adapter 收到 `skills.push` 后按以下顺序执行校验与原子替换：
  1. 校验 `SkillBundle` 格式，并重算 `content_sha256` 确认包内文件与声明一致。
  2. 执行 8 步 `VerificationProof` 确定性校验。
  3. 按 `(connection, agent_id, request_id)` 检查幂等重放：同一 `request_id` 携带不同载荷时返回 `409 request_id_conflict`；若宿主机磁盘内容已经等于候选包摘要，则直接幂等返回 `already_applied: true`。
  4. 比对 `base_hashes` 乐观锁：若线上目录已被外部并发修改，返回 `409 skill_conflict_detected` 拒绝覆写。
  5. 对目标 Skill 加锁后，先把新文件写入同分区的暂存（staging）目录，再将原目录原子 `rename` 为备份，接着把暂存目录原子 `rename` 到目标位置并写入备份 manifest；中途任一步失败都会把备份 `rename` 恢复。
- **`skills.rollback`**：接收 `{backup_id, names?, expected_current_hashes}`。Adapter 会先核对线上当前目录的摘要是否匹配 `expected_current_hashes`，防止回滚操作覆盖掉上线后的人工修改（不匹配时返回 `409 skill_conflict_detected`；若磁盘内容已经等于目标备份，则幂等返回 `already_restored: true`）。校验通过后，Adapter 原子恢复旧版目录（若是回滚新创建的 Skill，则删除该目录），并递增本地代次计数器 `epoch`，使回滚前签发的旧 `request_id` 失效，防止延迟重试的旧推送请求把刚回滚的版本再次写回。

### 规范化哈希公式、测试向量与 `VerificationProof`

所有协议摘要均采用显式域分离前缀（含 `\0` 分隔符）与 RFC 8785（JCS）规范化 JSON：

```text
会话内容摘要:      hex(SHA-256("rsi-session-v1\0" || JCS(effective_records)))
会话元数据摘要:    hex(SHA-256("rsi-metadata-v1\0" || JCS(metadata_subset)))
Skill 目录摘要:    hex(SHA-256("rsi-skill-v1\0" || concat_sorted_by_utf8(rel_path)(
                     UTF8(rel_path) || "\0" || ASCII(byte_len) || "\0" || raw_bytes || "\0")))
Benchmark 摘要:    hex(SHA-256("rsi-benchmark-v1\0" || concat_sorted_by_utf8(rel_path)(...)))
                   （包含 benchmark_config.toml 与 CASE-*/* 普通文件；排除 scoreboard.yaml、.jobs/**、dotfiles）
评测记录指纹:      hex(SHA-256("rsi-eval-v1\0" || benchmark_content_sha256 || "\0" ||
                     (bundle_sha256 or "absent") || "\0" || agent_state_version || "\0" ||
                     ASCII(runs_per_case) || "\0" || JCS(metrics)))
Proof 完整性摘要:  hex(SHA-256("rsi-proof-v1\0" || JCS(proof_without_proof_sha256)))
```

计算会话元数据摘要时，`metadata_subset` 固定纳入 16 个稳定字段：`session_id`、`source_id`、`harness_type`、`harness_version`、`normalization`、`workspace`、`parent_session_id`、`forked_from_id`、`child_sessions`（按 `session_id` 排序）、`started_at`、`started_at_source`、`ended_at`、`status`、`visibility`、`gaps`（按 `domain` 和 `reason` 排序）以及 `raw_path`。其余会随重试或同步推进而变化的字段（`revision`、`updated_at`、`sync`、`integrity`）以及已有独立摘要或派生出的内容字段（`content_sha256`、`metadata_sha256`、`records`、`contexts`、`tasks`、`summary`、`active_skills`、`skill_evidence`）均排除在外，以确保同一版本的快照在网络重试时算出完全相同的 `metadata_sha256`。

**标准测试向量（对应下方 6 个用例、13 个文件的 Benchmark 示例）：**

- `benchmark_content_sha256`：`69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f`
- `baseline.evaluation_id`：`b4e93e41db7fb9de7a77eafc02c22ae779a224e25ddbd1bfb0a9f788718f787a`
- `candidate.evaluation_id`：`7083dc6bb4a8c256e766382f3125b83f06ec6f3ed480c1f33633ee24d836f34c`
- `proof_sha256`：`85a28ed42a5d44b4bf9e6a267cd0dbde85cad04e5fe235fed844a654213ebbbf`

**完整合法 `VerificationProof` JSON 示例：**

```json
{
  "proof_version": "1",
  "target": { "agent_id": "default_agent", "source_id": "codex-dev-laptop", "harness_type": "codex" },
  "benchmark_id": "code-review-basic",
  "benchmark_content_sha256": "69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f",
  "benchmark_status": "published",
  "comparison_basis": "same_model_same_runs",
  "runtime": { "provider": "openai", "model_id": "gpt-5.1-codex", "thinking": "medium" },
  "eval_environment": "target_harness",
  "evaluator": { "kind": "codex_exec", "version": "0.172.0", "isolation": "temporary_codex_home" },
  "baseline": {
    "evaluation_id": "b4e93e41db7fb9de7a77eafc02c22ae779a224e25ddbd1bfb0a9f788718f787a",
    "time": "2026-11-26T16:02:00.000Z",
    "agent_state_version": "as-20261126-01",
    "benchmark_content_sha256": "69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f",
    "bundle_sha256": "dc13b8f4e01a12f4c8704891efce9465b2cddd89dbdd3853a192a71ffb822047",
    "metrics": { "score": 62.5, "cost_usd": 0.012, "duration_ms": 8300, "tokens": { "input": 18000, "output": 4200 } },
    "runs_per_case": 2,
    "data_coverage": {
      "sessions": 6,
      "excluded_sessions": 0,
      "domains": {
        "messages": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "tool_calls": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "skill_usage": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "subagents": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "raw_log": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 }
      }
    }
  },
  "candidate": {
    "evaluation_id": "7083dc6bb4a8c256e766382f3125b83f06ec6f3ed480c1f33633ee24d836f34c",
    "time": "2026-11-26T16:21:00.000Z",
    "agent_state_version": "as-20261126-02",
    "benchmark_content_sha256": "69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f",
    "bundle_sha256": "9bc35cd58a69564b3c124abda141f2504606a247e33b5a7ab88d306f3f04aae4",
    "metrics": { "score": 81, "cost_usd": 0.01, "duration_ms": 7100, "tokens": { "input": 17200, "output": 3900 } },
    "runs_per_case": 2,
    "data_coverage": {
      "sessions": 6,
      "excluded_sessions": 0,
      "domains": {
        "messages": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "tool_calls": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "skill_usage": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "subagents": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 },
        "raw_log": { "available": 6, "partial": 0, "unavailable": 0, "unknown": 0 }
      }
    }
  },
  "delta": { "score": 18.5, "cost_usd": -0.002, "duration_ms": -1200 },
  "gate_policy": "score_strict",
  "pareto_improved": true,
  "regressions": [],
  "gate_decision": "approved",
  "override": null,
  "candidate_hashes": {
    "review-helper": "9bc35cd58a69564b3c124abda141f2504606a247e33b5a7ab88d306f3f04aae4"
  },
  "proof_sha256": "85a28ed42a5d44b4bf9e6a267cd0dbde85cad04e5fe235fed844a654213ebbbf"
}
```

**Adapter 8 步确定性校验清单**（任一步失败均返回 `422 verification_gate_failed`，Adapter 不会重跑评测）：

1. **版本兼容**：校验 `proof_version === "1"` 且结构受当前 Adapter 支持。
2. **整块防篡改**：剔除 `proof_sha256` 后按 RFC 8785 JCS 规范化重算并比对摘要。
3. **尺子锁定**：确认 `benchmark_status === "published"`，且两侧 `benchmark_content_sha256` 与顶层一致。
4. **门禁达标**：验证结果须满足对应门禁策略且 `regressions` 为空。具体来说，`score_strict` 策略要求 `delta.score > 0`，`pareto` 策略要求 `pareto_improved === true`（所有可比非空维度均不退化，且至少一个维度严格更优）。若未达自动放行门槛，只有当 `gate_decision === "override_by_user"` 且 `override` 下的 `approved_by`、`approved_at`、`reason`、`acknowledged_regressions` 全部齐全时，才允许继续。
5. **覆盖与对称**：自动放行（`gate_decision === "approved"`）必须满足 `excluded_sessions === 0`、`messages` 与 `tool_calls` 两域全量 `available`（即 `available === sessions`），并且基线与候选在每个用例上都对称运行了至少 2 次（`runs_per_case >= 2`）。
6. **目标匹配**：`target`（`agent_id`、`source_id`、`harness_type`）与当前连接完全一致。
7. **资产对齐**：`candidate_hashes` 与请求 `skills[]` 名称及重算摘要匹配，每个名称均在 `base_hashes` 中，且与 `baseline`/`candidate` 两侧 `bundle_sha256` 配对。
8. **结果自洽**：按上文的「评测记录指纹」公式重算并核对 `baseline.evaluation_id` 与 `candidate.evaluation_id`。

### 真机评测扩展（`eval.run`）与统一错误信封（`RsiError`）

当 `capabilities.eval.run === true` 时，`POST /eval/run` 接收 `{case_id, prompt, workspace_files?, candidate_skills?, timeout_s?}`，在隔离的真机环境中执行单个用例，完成后只返回 `{status: "completed" | "failed" | "timeout", session_id, duration_ms, cost_usd?}`。返回体不包含完整对话，平台拿到 `session_id` 后再调用 `traces.pull(session_id)` 拉取完整轨迹。

所有错误统一返回 `{error: {code, message, phase, retryable, repair_hint, details}}`，其中 `phase` 固定取自 `discovery`、`pull_traces`、`push_traces`、`hook`、`skills`、`push`、`rollback`、`eval`、`internal`。`details` 与 `repair_hint` 严禁包含 Benchmark 的私有评分细则，防止优化或修复 Agent 从报错信息中逆向获知盲测标准而过拟合刷分：

| 阶段 | 错误码 | HTTP | 可重试 | 默认恢复动作 |
|---|---|---|---|---|
| 通用 | `invalid_request`、`protocol_version_unsupported` | `400` | 否 | 修正缺失字段或协议版本 |
| 通用 | `unauthorized`、`permission_denied` | `401` / `403` | 否 | 重新授权 Bearer Token 或补充 scope |
| 通用 | `unsupported_capability` | `501` | 否 | 接受降级（禁用对应操作） |
| 通用 | `payload_too_large`、`skill_too_large` | `413` | 否 | 遵守会话（50k/64 MB）、push（16 MB）、Skill（14 MB/200 文件）上限 |
| 资源 | `session_not_found`、`revision_not_found`、`hook_not_found`、`backup_not_found` | `404` | 否 | 补拉或接受资源缺失（仅显式开启配置返回 `403 session_unreadable`） |
| `hook` | `hook_trust_pending`、`hook_write_denied`、`hook_config_corrupted` | `409`/`403`/`500` | 是/否/是 | 宿主机 `/hooks` 确认信任、接受策略拒绝或修复配置文件 |
| `pull_traces` | `source_unavailable`、`normalization_failed`、`not_synced_yet` | `503`/`422`/`409` | 是 | 补拉历史或修复格式映射 |
| `push_traces` | `revision_gap`、`revision_conflict`、`snapshot_stale`、`revision_pinned` | `409` | 是/否 | 改推完整 `snapshot`、人工合并或解除 Benchmark pin |
| `push` / `skills` | `verification_gate_failed`、`skill_invalid_format`、`unsupported_data` | `422` | 否 | 修复 Proof 或包格式，或人工 `override_by_user` |
| `push` | `skill_conflict_detected`、`request_id_conflict`、`target_write_denied` | `409`/`409`/`403` | 是/否/否 | 人工合并（`skills.pull` 对照 diff）、更换 `request_id` 或接受只读 |
| `rollback` | `rollback_failed` | `500` | 是 | 人工处置或接受降级 |

### 多系统 Adapter 边界、部署拓扑与首轮验证契约

**多系统适配总表：**

| 外部 Harness | Hook 流派 | 会话读取路径 | 核心适配约束 |
|---|---|---|---|
| **Codex CLI**（`0.172.0`） | Command（`hooks.json`） | 优先 App Server JSON-RPC（`thread/read`、`thread/turns/list` 设 `itemsView: "full"` 与 `sortDirection: "asc"`、`sourceKinds`）；transcript 回退 | 19 种 `ThreadItem` 逐项映射 AMSP 或记入 `omitted_items` 诊断日志；新改 Hook 进 `pending_trust` 须 `/hooks` 放行；`Stop` 为 turn 级而 `SessionEnd` 仅主线程 |
| **Claude Code** | Command（`settings.json`） | 原生 transcript / 会话存储 | 严禁返回 `exit 2`（阻断执行）；企业 `allowManagedHooksOnly` 返回 `403 hook_write_denied` |
| **OpenCode** | 进程内 JS/TS 插件 | 插件事件流写入本地缓冲 | 无子进程开销；保持空 `stdout` 且不改变 Agent 行为 |
| **通用 HTTP Adapter** | 按 `capabilities` 可选 | 实现 `/api/rsi/v1` | 必须保证稳定 `source_id`、五域可见性与幂等语义 |
| **Penguin（原生）** | 原生 AMSP | 直读原生 AMSP 记录 | `normalization: "native"`、`harness_type: "penguin"`，不伪造 `pending_trust` |

**部署拓扑：** RSI 平台默认运行在本机或容器内，Compose 仅监听 `127.0.0.1:7364`，严禁直接暴露到公网；跨机器通信必须经过 TLS 反向代理或 SSH 隧道。协议支持两种网络连通方式：

- **双向可达（`["push", "pull"]`）**：日常增量通过 `traces.push` 上报，平台在需要补拉历史、拉写 Skill 或执行 `eval.run` 时主动向 Adapter 发起入站调用。
- **仅出站（`["push"]`，仅采集模式）**：适合位于 NAT 之后、无法接受平台入站请求的机器。Adapter 持续向外推送数据，并在首次推送时附带 `connection` 能力摘要；工作台会自动隐藏平台主动拉取与自动写回操作。

**首轮 Codex CLI 0.172.0 验证契约：** 协议的首个端到端验证在隔离工作区进行，任务是修复预置失败的 TypeScript 测试用例，优化目标为合成的 `review-helper` Skill。验证基准集包含 6–8 个用例（3 个开发集用例、3 个盲测集用例和 2 个防回归负例），每个用例在基线与候选下对称运行至少 2 次（`runs_per_case >= 2`），并在启动优化前冻结盲测集与门禁阈值。整个验证覆盖六个场景：

1. 按 ID 发现会话并执行只读的 `traces.pull`。
2. 分别验证 App Server 通知流采集路径（通道 B1）与 command Hook 配合 `/hooks` 信任流转的采集路径（通道 B2）。
3. 验证幂等重发、`409 revision_conflict`、`stale_ignored`、`409 revision_gap` 以及已锁定（pin）版本的读取。
4. 验证 `partial` 与 `unknown` 缺口不补 `0`、不可读的 `ChildRef` 标记以及父子会话 token 去重。
5. 验证 `skills.pull`、`skills.push` 的凭证与基线冲突校验、`skills.rollback` 以及 `trust_state` 更新。
6. 核对同一 Benchmark 下 `v0` 与 `v1` 的计分板、数据覆盖度与 `VerificationProof` 三者完全一致。

## Invariants
[invariants]: #invariants

### 观察型采集永不阻塞

> 无论外部 Harness 如何运行，[RSI 能力模型](./PRFC-0028-rsi-api.zh.md#guide-level-explanation)下的观察型 Hook 都必须保持空标准输出、无阻塞退出，且绝不因 RSI 平台离线而导致外部会话失败。

这一约束适用于跨 Harness 的全部 Hook 与本地采集器：观察机制必须保持完全被动，并通过本地持久队列把采集与平台可达性解耦。一旦观察型 Hook 阻塞对话轮次或向宿主注入控制指令，自进化遥测就会变成拖垮日常编码稳定性的故障点。

### 单一写者分配与版本仲裁

> 无论经由拉取导入还是主动推送，同一 `(source_id, session_id)` 轨迹都只由来源侧单一写者分配严格单调的[版本化快照](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)版本号，且旧版本永不覆写新状态。

平台发起的历史导入与 Adapter 主动推送共用同一套按版本号和双摘要仲裁的合并路径，并且只有在数据库事务提交后才返回确认应答。如果允许跨机时钟或并发双路各自改写版本号，网络乱序或并发拉推就会直接损坏历史轨迹。

### 缺口显式表达而不造假

> 在[会话快照](./PRFC-0028-rsi-api.zh.md#guide-level-explanation)的全部五个遥测域中，不可用或未知域必须省略对应业务字段并附带显式缺口记录，绝不派生为零值或空列表。

协议把「已检查确认没有」与「无权读取或无法判断」严格分开，同时将交付延迟拆分至同步状态字段，并把 Skill 的已安装清单与已加载、已调用证据分开记录。如果把未观测到的域填成空值或零值，就会污染 Benchmark 采样，并误导后续归因判断。

### 先验后写的原子写回与可回滚

> 在修改任何线上 Skill 目录前，[写回链路](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)必须验证八步确定性凭证、匹配基线目录摘要、创建可恢复备份，并在检测到冲突时拒绝静默覆盖。

即使人工决定忽略回归指标并强制放行写回，Adapter 也必须完成基线摘要比对、候选包摘要核对，以及先写暂存目录再备份并原子替换的提交流程。缺乏强制凭证闸门和乐观锁保护时，自动化优化就会把未经验证的回归写回宿主机，或者静默覆盖用户并发修改的 Skill。

### 评测隔离与评分细则防泄题

> 在任何失败信封与修复建议中，[Benchmark 评分细则](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)都必须对优化与修复 Agent 保持隔离。

统一错误信封只提供发生阶段、闭合错误码和脱敏摘要信息，帮助用户与修复 Agent 断点续跑，严禁把私有评测用例和评分规则带入错误信道。一旦私有评判细则回流到优化闭环，盲测集与对照组验证就会因刷分过拟合而失效。

## Drawbacks
[drawbacks]: #drawbacks

- **跨 Harness 适配成本**：每种外部 Harness 都需要单独维护归一化映射、Hook 安装逻辑与回归测试集（例如 Codex CLI 就有 19 种 `ThreadItem` 需要逐项映射）。
- **$O(n)$ 全量摘要开销**：单次推送最多要对 50,000 条有效记录重新计算整包 `content_sha256`，长会话高频推送时会带来明显的 CPU 开销。
- **整包替换与单包推送限制**：强制传输完整 `SkillBundle` 且每次请求只允许推送单个 Skill，导致单次请求体偏大；需要同时更新多个 Skill 时，也必须拆分成多次请求依次推送。
- **本地队列满额停采**：当外部机器长时间离线、本地缓冲达到 `2 GB` 或 `14 天` 上限时，Adapter 会停止采集新数据并留下 `not_captured` 缺口，离线超期期间的交互无法事后补回。

## Rationale and alternatives
[rationale-and-alternatives]: #rationale-and-alternatives

- **版本化 `SessionSnapshot` 替代裸记录流**：单条 `AmspRecord` 只有 `{timestamp, type, payload, origin?}` 而没有全局持久主键，跨重连或日志压缩时逐条去重极容易出错，因此协议改用整份快照配合单调 `revision` 与双摘要，让服务端能够确定性地仲裁合并结果。
- **非对称双路径（`pull` + `push`）替代纯推或纯拉**：运行期间的实时同步需要来源侧通过 `traces.push` 主动推送，这样才能避免高频轮询并兼容 NAT 后的仅出站部署；但仅靠推送无法让平台在接入后按 ID 补齐既有历史，所以协议补充了只读的 `traces.pull`，并让两者在平台侧复用同一套内部导入逻辑，避免写出互相覆盖的双份历史。
- **Adapter 确定性校验替代写前重跑评测**：如果让 Adapter 在 `skills.push` 时重跑整套 Benchmark，不仅会重复消耗高昂的模型评测费用，还会把评分器逻辑耦合进来源机器的 Adapter。因此写回阶段改为只做 JCS 摘要、发布状态、对称性与基线哈希的确定性校验，使 Adapter 无须维护评测运行环境和评分器状态。
- **集合级 `mode: "merge"` 替代在 `v1` 开放 `replace`/prune**：在 `v1` 就开放自动删除或改名的话，一旦配置出错就会误删宿主机上已有的 Skill。因此首版只支持增量覆盖的 `merge` 模式，将删除清理（`replace`/prune）与 `AGENTS.md` 等指令文件包（`InstructionBundle`）留到后续版本，以保证首版写回始终可逆。

## Prior art
[prior-art]: #prior-art

- **AMSP（[PRFC-0018](./PRFC-0018-amsp.zh.md#amsp)）与多模态扩展 MMSP**：提供标准化的会话事件格式（`session_meta`、`model_msg`、`event_msg`），`SessionSnapshot` 直接复用它作为跨 Harness 的轨迹载荷模型。
- **RSI Toolkits（[PRFC-0019](./PRFC-0019-rsi-toolkits.zh.md#评测契约)）**：确立了评测计分板（`scoreboard.yaml`）、基准集配置（`benchmark_config.toml`）与各优化算法的隔离评测契约，本协议通过 `VerificationProof` 将这套契约延伸到外部 Harness。
- **乐观并发控制（`ETag` / CAS）与暂存原子替换**：主流包管理器与配置系统普遍采用前置摘要锁（`base_hashes`）配合 staging 目录原子 `rename`，以实现崩溃安全更新与回滚。

## Unresolved questions
[unresolved-questions]: #unresolved-questions

- **AMCP 字段映射（前置里程碑 M0 阻塞项）**：外部代理消息协议 AMCP 的样例到 `AmspRecord` 的字段映射尚未最终确认，定稿后可能微调核心记录的归一化细节。
- **标准一致性测试向量**：`benchmark_content_sha256`、`SessionSnapshot` 双摘要与 `SkillBundle` 的完整输入样例及预期哈希，将在首个实现里程碑（M1）中补齐到一致性测试套件。
- **保留期与数据治理细则**：未锁定历史 `revision` 的可配置过期时间（TTL，默认 30 天）、显式清理（purge）流程以及跨 Project 的数据治理策略，须在生产上线前敲定细则。
- **连接级令牌分权迁移**：如何从现有的管理员令牌加每 Agent API Key 平滑迁移到草案阶段（`v1-draft`）的 `ingest` / `control` 分权模型，其签发与轮换机制将在 M1 落地。
- **工作台包导出对齐**：`@penguinharness/rsi-workbench` 的精确导出路径与界面交互细节，需在工作台联调里程碑（M3）前对照代码包核实。

## Future possibilities
[future-possibilities]: #future-possibilities

- **链式增量快照摘要**：针对超过 50,000 条记录的超长会话，改用链式哈希或 Merkle 摘要替代全量 $O(n)$ 重算，降低高频推送时的 CPU 负担。
- **Token 级流式采集与多会话批量推送**：待更细粒度的实时监控就绪后，将 `traces.push` 从对话轮次（turn）级延伸到增量流与多会话批处理。
- **`InstructionBundle` 与 `replace`/prune 支持**：为 `AGENTS.md` 等指令文件中由协议托管的区块定义独立模型，并在具备明确删除清单、逐目录摘要与 `dry_run` 保护的前提下，支持多包写回与过期目录清理。
- **仅出站反向命令通道与黑盒评分接口**：允许平台通过出站隧道反向发送 Skill 拉写指令，并为黑盒评测 Runner 提供协议化的 `eval.result` 与 `eval.submit` 接口。

---

## Changes

### v1.0.0

- Initial version
