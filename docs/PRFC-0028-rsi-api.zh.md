# PRFC-0028 RSI API

[English](PRFC-0028-rsi-api.md)

- Feature Name: `rsi-api`
- Start Date: 2026-11-27
- 实现：[协议库](../packages/rsi-protocol/) · [独立服务与 CLI](rsi/cli.md)

> 独立服务使用 `/v1`。调用前对照 [HTTP 操作与权限表](../packages/rsi-protocol/http-v1.json)，并用 `GET /v1/info` 确认来源能力。

## Summary
[summary]: #summary

RSI API（Recursive Self-Improvement API，路由前缀 `/v1`）连接外部 Agent Harness 与独立的 RSI 服务。协议不让 Agent 直接盲改自身 Skill，而是固化「四阶段、六步闭环」：通过基于 AMSP 记录（[PRFC-0018](https://github.com/Prism-Shadow/penguin-harness/blob/main/rfcs/PRFC-0018-amsp.zh.md)）的双路径版本化 `SessionSnapshot` 采集（`traces.pull` + `traces.push`）将真实交互沉淀至物理隔离的 `rsi_*` 存储；将快照冻结并 pin 为可复现 Benchmark；在隔离环境中基于基线 `v0` 离线迭代候选 Skill 包 `v1`；仅当密码学签名的 `VerificationProof` 通过 8 步确定性校验闸门后，才允许通过 `skills.push` 备份并原子写回（异常时由 `skills.rollback` 原子恢复）。面对不同外部系统的信息边界，协议通过五域四态可见性、显式 `gaps`、拆分 `SyncState` 与 `DeliveryStatus`，以及三层 `SkillEvidence` 把「看到了什么、缺了什么」作为一等公民纳入契约。

L2 资源路由在同一 `/v1` 前缀下直接替换旧动作路由。适配器和调用方需同步升级，仅靠发现接口无法识别旧实现。L3 接收、管理和控制台接口保持不变。参阅[第三方 HTTP 接入与机器可读契约](rsi/protocol-stack.zh.md#第三方-http-接入)。

## Motivation
[motivation]: #motivation

### 让模型改 Skill 容易，证明改完更好很难

现代 Agent 的表现高度依赖 Harness 层配置（Skill、Hook、指令文件与工具定义）。让模型直接修改 `SKILL.md` 在技术上已无门槛，但在工程落地中面临两个核心痛点：

1. **缺乏客观的基线对照尺子。** 仅凭个别会话样例调整 Skill 极易过拟合：一次改动可能修好眼前用例，却在高频场景引入回归。若不在同一冻结 Benchmark 上以相同模型、思考等级与对称运行次数对照基线 `v0` 与候选 `v1`，优化结论便缺乏依据。
2. **外部 Harness 信息天然不完整。** 日志可能被截断、企业策略可能屏蔽工具调用或子会话、一次性运行可能未完整落盘，部分来源甚至不支持重读历史。若把「没读到」当成「确实没有」（记为 `0` 或空数组 `[]`），Benchmark 取样与 Skill 归因都会失真。

### 跨 Harness 的统一薄适配边界

PenguinHarness 已经通过 AMSP（[PRFC-0018](https://github.com/Prism-Shadow/penguin-harness/blob/main/rfcs/PRFC-0018-amsp.zh.md)）定义了统一的会话记录信封，并通过 RSI Toolkits（[PRFC-0019](https://github.com/Prism-Shadow/penguin-harness/blob/main/rfcs/PRFC-0019-rsi-toolkits.zh.md)）定义了优化算法与评测契约。系统缺少的是连接外部运行环境与内部平台之间的标准协议边界：既能让各类外部 Harness 以极低成本接入同一套离线自进化闭环，又能守住「不阻塞宿主运行、不伪造缺失数据、未经验证不写回线上目录」的工程底线。

## Guide-level explanation
[guide-level-explanation]: #guide-level-explanation

### 三层解耦架构与 6 步闭环

系统按职责划分为三层：

1. **L1 外部 Harness** — 照常运行（Codex CLI、Claude Code、OpenCode、Penguin 原生或自定义 Agent）。可选的观察型 Hook 必须保持空 `stdout` 并返回 `exit 0`，绝不阻塞主流程或干预 Agent 行为。
2. **L2 薄 Adapter 边界** — 运行在外部 Harness 所在的来源机器上。除 `traces.push` 由 RSI 接收端暴露外，Adapter 提供其余 `/v1` 接口，负责将原生日志或 RPC 流归一化为 `SessionSnapshot`、维护本地持久队列、为每个 `(source_id, session_id)` 单调分配 `revision`，并在写回前执行确定性校验。
3. **L3 RSI 内部平台** — 包括 RSI 接收端、物理隔离的 `rsi_*` 表空间（`rsi_sources`、`rsi_sessions`、`rsi_revisions`）、Benchmark 冻结与 pin 管理、离线优化器、`VerificationProof` 闸门以及工作台。

全流程围绕四个阶段顺时针串联 1 至 6 步闭环：

| 闭环阶段 | 协议步骤（1–6） | 解决的核心工程问题 | 关键产出 | 对应工作台位置 |
|---|---|---|---|---|
| **1. 本地数据沉淀** | 1. `harness.info` 探测能力<br>2. `traces.list` + `traces.pull` 读取历史<br>3. `hooks.*` + `traces.push` 增量推送 | 非阻塞采集真实交互，断网本地缓冲不丢数据，显式记录可见性与缺口 | 隔离表空间 `rsi_*`、`visibility`、`gaps` | Harness / Traces |
| **2. 生成量化基准集** | 4. 清洗聚类并按 `(source_id, session_id, revision, content_sha256)` 冻结 pin | 锁定评测尺子，外部继续对话或清理历史不影响已冻结 Benchmark | Benchmark 包与冻结快照 pin | Benchmark |
| **3. Skill 离线优化** | 5. `skills.pull` 拉取完整包锁定 `v0`，在隔离 Runner 中基于 Benchmark 迭代 `v1` | 物理隔离实验区与线上目录，防止边改边测污染生产环境 | 候选 `SkillBundle` `v1` 与多维指标 | Targets / RSI 进化引擎 |
| **4. 验证写回与回滚** | 6. 签发 `VerificationProof`；`skills.push` 校验凭证与 `base_hashes` 后备份替换；异常调 `skills.rollback` | 落地先验后写硬闸门，拦截并发外部改动，支持一键原子回滚 | `VerificationProof`、`backup_id`、`trust_state` | 验证与交付 |

**双路径采集统一性（`pull` + `push`）。** `traces.pull`（平台按 ID 读取历史）与 `traces.push`（Adapter 运行中主动推送）共用同一读取器、`AmspRecord` 归一化逻辑与 `revision` 分配规则。Adapter 侧的 `traces.pull` 严格只读；平台拉回快照后在进程内交由 RSI 接收端走内部导入路径，直接复用 `traces.push` 的合并仲裁与事务提交逻辑，避免形成两套互相覆盖的历史。

**单条 Trace 与 Benchmark 的边界。** 单条 Trace 仅用于还原任务上下文、Skill 证据链与单次执行结果，**绝不证明优化效果**；优化是否有效必须以同一冻结 Benchmark 上 `v0` 与 `v1` 的对照数据为准。

### 接入分级：白盒、灰盒与黑盒

外部系统开放的信息深度各不相同。`access_level` 仅作接入层级摘要，真实可调方法由 `connection_modes` 与 `capabilities` 逐项交集决定：

| 接入层级 | 可读遥测内容 | 可写资产 | 协议可用性特征 | 工作台与评测边界 |
|---|---|---|---|---|
| **白盒**（`white_box`） | 完整对话、工具调用、Skill 证据、子会话、原始日志 | Skill、Hook、回滚 | 全方法可用（`eval.run` 可选）；核心域通常为 `available` | 展示完整会话树、工具链、Skill 证据徽标与自动化写回 |
| **灰盒**（`gray_box`） | 部分对话、工具或 Skill 证据，子会话可能不全 | 部分 Skill 或需人工确认 | `harness.info` + `traces.*` 必备；`hooks.*` / `skills.*` 按能力位开放 | 对 `partial` 域标注覆盖度；写回仍强制校验 `VerificationProof` |
| **黑盒**（`black_box`） | 仅有输入输出或外部评测分数 | 通常不可写 | 仅 `harness.info` + `traces.*`（或外部录入 scoreboard）；Hook 与写回返回 `501` | 隐藏 Hook 与写回操作；仅做输入输出评分，严禁声称 Skill 归因 |

### 三大正交状态模型

为避免把「尚未同步」「无权读取」与「已检查确实未用」混为一谈，协议划分三个互不覆盖的正交模型：

1. **五域四态可见性（`visibility` + `gaps`）。** 每个 `SessionSnapshot` 必须声明 `messages`、`tool_calls`、`skill_usage`、`subagents`、`raw_log` 五个域的四态之一：
   - `available`：已确认持有全部可读内容；只有在此状态下 `active_skills: []` 才合法（代表已检查且未使用）。
   - `partial`：仅读到一部分，必须附带至少一个内容 `Gap`（记录 `{returned, total_known?}` 或 `{lost_from, lost_to}`）。
   - `unavailable`：来源确定不提供或权限拒绝，必须省略对应业务字段并附一个 `Gap`（`unsupported`、`policy` 或 `denied`）。
   - `unknown`：Adapter 无法判断是否提供或是否读到，必须省略对应字段并附一个 `Gap`（`unreported` 或 `source_error`）。缺少整个 `visibility` 对象返回 `400`；对象内缺某域键按 `unknown` 处理（fail-closed）。
2. **交付状态拆分（`SyncState` vs. `DeliveryStatus`）。** `SyncState`（`synced` / `pending` / `stale`）仅由 RSI 接收端填写，描述数据库入库新鲜度；`DeliveryStatus`（`source_revision`、`pending_count`、`buffer_bytes`）仅由 Adapter 填写，描述本地待发队列。传输延迟记为 `sync.state = "pending"` 或 `"stale"`，绝不降级 `visibility = "available"` 或伪造内容 `Gap`。本地缓冲达到上限（建议 `2 GB` / `14 天`）后停止采集并记录 `not_captured` gap，禁止静默覆盖最旧数据。
3. **Skill 三层证据（`skill_evidence`）。** 「装了什么 Skill」不等于「用了什么 Skill」：
   - 层 1（**已安装 Installed**）：通过 `skills.pull` 扫描资产清单，绝不写入 `active_skills`。
   - 层 2（**已加载 Loaded**）：确定性声明/观察（`source_metadata`、`prompt_roster`、`use_skills_marker`、`tool_read`）或启发式推测（`shell_read`）。
   - 层 3（**有使用证据 Invoked**）：来源显式记录的调用（`explicit_invocation`）。
   仅层 2 与层 3 可进入 `active_skills`（且 `set(active_skills) == set(skill_evidence.name)`）。仅依赖 `shell_read` 启发式时 `skill_usage` 最多为 `partial`，此时无证据必须省略 `active_skills`，严禁写 `[]`。

### 离线五档持久化保证

| 数据状态 | 持久化与一致性保证 | 恢复方式 | 协议表达 |
|---|---|---|---|
| **1. RSI 已入库** | 数据库事务提交后才返回 ack；`(source_id, session_id, revision)` 唯一 | 无需恢复；ack 丢失重推按 `(revision, content_sha256, metadata_sha256)` 幂等去重 | `accepted: "stored" \| "duplicate"`，`sync.state = "synced"` |
| **2. 外围已采集未送达** | Adapter 本地持久队列重启不丢，采集零阻塞，未 ack 保留 | 重连后自 `last_acked_revision` 起 at-least-once 重推，或平台按 ID `traces.pull` | `hooks.status.delivery`，`sync.state = "pending"`，`409 not_synced_yet` |
| **3. 来源从未开放** | 协议内永久记录缺口，严禁自动重试伪装成功 | 标 `unsupported` / `policy` / `denied` 并停止自动重试 | `visibility = "unavailable"` + `Gap`，省略对应字段 |
| **4. 一次性事件** | 仅已落盘部分可重发，未落盘区间诚实报告丢失 | `source_replay = false` 强制 `local_buffer`；恢复后上报丢失区间 | `gaps: [{domain, reason: "not_captured", detail: {lost_from, lost_to}}]` |
| **5. 旧快照晚到** | 严格按 `revision` 仲裁，不受网络顺序与跨机时钟偏差影响 | 响应返回最新 `stored_revision`，发送方刷新并推进更高 `revision` | `accepted: "stale_ignored"`（`strict: true` 返回 `409 snapshot_stale`） |

若外部 Harness 清理了本地历史，后续 `traces.pull` 返回 `404 session_not_found`，而 RSI 平台保留已入库快照并标注「截至 `revision N`」。

### 工作台流程与六类异常恢复

[UEP工作台](../plugins/rsi-experiment-workbench/README.zh.md)（`@penguinharness/rsi-experiment-workbench`）通过 L3 的 `/console/v1` 操作实验。在系统图选择来源和目标，导入题库或从会话提题。实验可暂停、继续和按轮回放。门禁通过后仍需单独批准写回。

所有 `RsiError` 按 `code`、`phase`、`retryable` 与脱敏 `repair_hint` 收敛为**六类确定性恢复动作**：**补拉**（`source_unavailable`、`not_synced_yet`）、**重推/重建**（`revision_gap`）、**重新授权**（`unauthorized`、`permission_denied`）、**人工处置**（`hook_trust_pending`、`verification_gate_failed`、`revision_pinned`、`rollback_failed`）、**接受降级**（`unsupported_capability`、`hook_write_denied`、`target_write_denied`）以及**人工合并**（`revision_conflict`、`skill_conflict_detected`、`request_id_conflict`）。

## Reference-level explanation
[reference-level-explanation]: #reference-level-explanation

### 标准方法、HTTP 路由与鉴权约定

当前 `/v1` 有 18 个 HTTP 操作。L3 接收 `traces.push`，L2 提供其余 17 项。表中路径相对 `/v1`，多个权限满足其一即可。字段使用 `snake_case`，时间采用 UTC ISO 8601。

#### L2 客户端迁移

旧动作路径直接下线。按下表的方法名切换路由，方法名仍可用于 SDK 和日志。`protocol_version` 保持 `v1`。升级时先用只读请求验证新路径，再启用写回。L3 的接收端、Console 和 Admin 路由保持原样。

- `GET` 和 `DELETE` 不传 JSON 正文。把 `session_id`、`target_id`、`job_id` 或要删除的 `hook_id` 放在对应路径段中，单独做一次 URL 编码。例如 `prompt:system#body` 的路径段为 `prompt%3Asystem%23body`。
- 会话列表使用 `agent_id`、`workspace`、`page` 和 `page_size`，详情使用 `agent_id` 和 `include_raw_path`。目标列表使用 `agent_id`、`scope`、`kind`、`cursor` 和 `limit`，详情只接收 `agent_id` 和 `scope`。传递下一页时原样保留 `next_cursor` 并编码一次。
- `GET /skills?agent_id=demo&names=a&names=b` 选择两个 Skill。省略 `names` 拉取全部，`names=` 拉取空集。查询 Hook 可带 `hook_id`。删除时仅 `?purge_buffer=true` 清除缓冲。布尔参数使用 `true` 或 `false`。未知过滤器和重复的单值参数返回 `400`。
- 发布、回滚和评测通过 `POST` 创建资源，沿用现有 JSON 消息。L2 的 `POST` 请求携带查询参数时返回 `400`。支持 `dry_run` 等选项的接口通过 JSON 请求体接收这些选项。评测任务受理后返回 `202` 与 `Location`，直接返回结果时使用 `200`。读取使用 `Cache-Control: no-store`。鉴权信息仅放在请求头中。

[第三方 HTTP 接入](rsi/protocol-stack.zh.md)提供 OpenAPI、JSON Schema 和只读 Adapter 示例。验收时使用同一凭据依次读取能力、列表和一个资源，核对分页、范围过滤、保留字符与无权限响应。

| 类别 | 标准方法 | 提供方 | HTTP 路由（`/v1`） | 幂等性 | 凭据要求 | 核心职责 |
|---|---|---|---|---|---|---|
| 能力发现 | `harness.info` | Adapter | `GET /info` | 幂等 | `control:read` | 返回 `source_id`、`harness_type`、方向、`access_level`、能力位与默认可见性 |
| Hook 管理 | `hooks.install` | Adapter | `POST /hooks` | 按 `hook_id` | `hooks:manage` | 备份原配置后增量安装非阻塞观察型 Hook |
| Hook 管理 | `hooks.status` | Adapter | `GET /hooks` | 幂等 | `hooks:read` | 返回四态 `status`、原生 `trust_status`、`DeliveryStatus` 与 `action_required` |
| Hook 管理 | `hooks.uninstall` | Adapter | `DELETE /hooks/{hook_id}` | 幂等 | `hooks:manage` | 按 `hook_id` 摘除并恢复配置；默认保留本地缓冲，显式 `purge_buffer: true` 才清空 |
| 轨迹发现 | `traces.list` | Adapter | `GET /traces` | 幂等 | `control:read` | 按 `(source_updated_at DESC, source_id ASC, session_id ASC)` 页码分页（无公开 cursor） |
| 项目 | `project.catalog` | Adapter | `GET /project/catalog` | 幂等 | `control:read` | 按相对路径 `cwd` 和范围 `range`（directory 或 tree）列出项目 Skill 版本和会话元数据，可传 `page` |
| 项目 | `project.excerpts` | Adapter | `GET /project/excerpts` | 幂等 | `project:preview` | 在相同目录或工作树范围内按 `session_id` 预览用户选段，不导入整段会话 |
| 轨迹读取 | `traces.pull` | Adapter | `GET /traces/{session_id}` | 幂等 | `control:read` | 按 `{session_id}` 纯读返回完整 `SessionSnapshot` |
| 轨迹写入 | `traces.push` | **RSI 接收端** | `POST /traces/push` | `revision` + 双摘要 | `traces:push` | 接收 `delta` 或 `snapshot`，事务提交后返回 ack |
| Skill 拉取 | `skills.pull` | Adapter | `GET /skills` | 幂等 | `control:read` | 拉取完整目录包 `SkillBundle[]` 锁定基线 `v0` |
| Skill 推送 | `skills.push` | Adapter | `POST /skill-deployments` | 按 `request_id` | `skills:write` | 校验 `VerificationProof` 与 `base_hashes` 后备份并原子替换目录 |
| 可选扩展 | `skills.rollback` | Adapter | `POST /skill-rollbacks` | 按 `backup_id` | `skills:write` | 校验 `expected_current_hashes` 后按备份原子恢复 |
| 可选扩展 | `eval.run` | Adapter | `POST /evaluations` | `run_id` 可选 | `eval:run` | 同步执行单题或提交异步任务 |
| 可选扩展 | `eval.jobs.get` | Adapter | `GET /evaluations/{job_id}` | 幂等 | `eval:run` | 查询任务状态、结果或错误 |
| 可选扩展 | `targets.list` | Adapter | `GET /targets` | 幂等 | `targets:read` / `control:read` | 分页发现目标和操作能力 |
| 可选扩展 | `targets.pull` | Adapter | `GET /targets/{target_id}` | 幂等 | `targets:read` / `control:read` | 读取目标、资产和绑定版本 |
| 可选扩展 | `targets.push` | Adapter | `POST /target-deployments` | `request_id` | `targets:write` / `skills:write` | 验证候选和凭证，返回写入回执 |
| 可选扩展 | `targets.rollback` | Adapter | `POST /target-rollbacks` | `request_id` | `targets:write` / `skills:write` | 核对当前绑定并恢复备份 |

**鉴权与拦截规则。** 服务端通信仅使用 `Bearer` Token + JSON（不接受 Cookie，不开通配 CORS）。缺少 scope 返回 `403 permission_denied`，调用未声明能力返回 `501 unsupported_capability`，`protocol_version` 非 `"v1"` 返回 `400 protocol_version_unsupported`。工作台列出「已入库会话」直接查询 RSI 内部存储，不走 Adapter 的 `traces.list`。L3 使用绑定来源的 `ingest` 令牌接收推送，L2 使用 `control` 令牌鉴权。工作台使用独立的 `console` 令牌。

### 能力发现与 Hook 生命周期（`HarnessInfo` 与 `HookStatus`）

`HarnessInfo` 是连接能力的唯一事实来源：

- 必填字段：`protocol_version: "v1"`、`source_id`（机器 + Harness home + profile 的稳定标识，跨重启不变，严禁使用 `cwd`）、`harness_type`（`"codex" | "claude_code" | "opencode" | "penguin" | "pi" | "custom"`）、`connection_modes`（`Array<"push" | "pull">`）、`access_level`（`"white_box" | "gray_box" | "black_box"`）、`capabilities`（含 `traces.{list,pull,push,source_replay}`、`skills.{pull,push,rollback,needs_manual_approval,scopes,writable}`、`hooks.{install,events}`、`eval.run`）以及 `default_visibility`。可选：`harness_version`。
- 可选的 `extensions` 包含实现标识 `adapter`、本地绑定 `binding`、评测环境 `codex_cell` 和目标能力 `targets`。未知扩展可忽略。
- 连接在平台侧直接绑定 Project（及可选 Workspace/Agent），协议不设 `supported_scopes`；仅出站（`["push"]`）模式首次推送须在 `traces.push` 中携带 `connection` 能力摘要。
- 当 `traces.source_replay === false` 时，`hooks.install` 传 `delivery.mode: "native_log"` 返回 `400 invalid_request`，强制使用 `"local_buffer"`。

`HookStatus` 严格区分协议态与原生信任态：

- `status`：`"not_installed" | "pending_trust" | "active" | "broken"`（禁止用布尔值掩盖）。
- `trust_status`：`"managed" | "trusted" | "untrusted" | "modified" | "unknown"`。只要原生信任态为 `untrusted` 或 `modified`，或 `current_hash !== trusted_hash`，协议 `status` 即进入 `pending_trust` 并附 `action_required`（如 `"trust_hook"`）。
- `hooks.install` 修改前必须生成配置备份（`config_backup_paths`）并支持 `dry_run: true`；`hooks.uninstall` 精准摘除目标并恢复备份，默认保留本地待发缓冲。

### 版本化快照、归一化与 `revision` 仲裁（`SessionSnapshot`）

`SessionSnapshot` 表示 `(source_id, session_id)` 在某个单调整数 `revision >= 1` 下的完整快照；`SnapshotHeader` 省略 `records`，仅用于 `delta` 推送或同可见性下的元数据更新。

- **核心字段：** `session_id`、`source_id`、`harness_type`、`harness_version?`、`normalization?`（`"native" | "normalized" | "unknown"`）、`workspace?`、`parent_session_id?`、`forked_from_id?`、`child_sessions?`（`ChildRef[]`）、`started_at`、`started_at_source`、`updated_at`、`ended_at?`、`status`（`"running" | "idle" | "completed" | "interrupted" | "unknown"`，不设 `"failed"`）、`revision`、`content_sha256`、`metadata_sha256`、`records`（`AmspRecord[]`）、`contexts?`、`tasks?`、`summary?`、`active_skills?`、`skill_evidence?`、`visibility`、`gaps?`、`sync?`（仅接收端填写）、`integrity?`（`{dropped_lines, torn_tail}`）及 `raw_path?`（仅在请求 `include_raw_path: true` 且 `raw_log` 可见时返回，平台永不直接打开）。
- **顺序与容量上限：** Adapter 按分片索引升序与文件内行序拼接 `records`，严禁按时间戳重排；流式 `partial_*` 片段、展开的 `origin` 子记录与内部索引不入快照。单会话上限 `<= 50,000` 条可见记录 / `<= 64 MB`，单次 `traces.push` 请求体 `<= 16 MB`（超限报 `413 payload_too_large`）。
- **`ChildRef` 递归拉取：** 父快照仅列直接子引用（`{session_id, source_id?, relation, readable, reason?}`），工作台按 `child_sessions` 递归调 `traces.pull`（带 `visited` 集合与默认深度上限 `8`）。跨来源子会话标记 `readable: false, reason: "cross_source"`；父子同时入选 Benchmark 时统计 token 须去重并显式声明。
- **`NormalizedSessionMeta` 与五域过滤：** `always-retained` 始终保留 `session_meta` 最小五字段（`session_id`、`provider`、`model_id`、`model_context_window`、`source`）与结构化 `event_msg`（`task_*`、`request_*`、`compaction_*`、`session_update`、`abort`）。`messages` 过滤对话与 `system_prompt`、`token_usage`、Hook；`tool_calls` 过滤工具调用与输出、`tool_list_ready`、`mcp_connect_*`、`approval_decision`；`subagents` 过滤 `subagent` 指针；`skill_usage` 过滤 Skill 证据；`raw_log` 过滤 `raw_path`、`agent_state` 与 `workspace`。不可见域须在计算 `content_sha256` 前剔除并记 gap，严禁补 `""` 或 `0`。

**接收端 `revision` 三分支合并仲裁（通用于 `traces.push` 与 `traces.pull` 内部导入）：**

1. `revision < stored_revision`：默认返回 `accepted: "stale_ignored"` 与 `stored_revision`（`strict: true` 返回 `409 snapshot_stale`），旧快照永不覆写新版。
2. `revision == stored_revision`：校验 `content_sha256` 与 `metadata_sha256`；全同返回 `accepted: "duplicate"`，任一不同返回 `409 revision_conflict`。
3. `revision > stored_revision`：`mode: "snapshot"` 直接原子整包替换（**可见性升降级必走此路径**）；`mode: "delta"` 须满足 `base_revision == stored_revision`（否则 `409 revision_gap`）且拼接重算 `content_sha256` 一致（否则 `409 revision_conflict`）。

**保留与 Pin 策略：** 最新 `revision` 长期保留；非 pin 历史版本默认保留 30 天（可配置）；被 Benchmark 引用的版本持续 pin 至引用对象删除；显式清理命中已 pin 版本返回 `409 revision_pinned`。

### Skill 传输包、原子写回与回滚（`SkillBundle`）

`SkillBundle` 承载自包含 Skill 目录：`name`（`^[A-Za-z0-9_-]+$`）、`kind: "skill"`（`InstructionBundle` 留待后续版本）、`description?`、`version?`、`content_sha256` 以及 `files: Array<{rel_path, encoding: "utf8" | "base64", content}>`。

- **格式与大小上限：** 必含根 `SKILL.md` 及合法 YAML `name`；`rel_path` 使用 POSIX `/` 与 Unicode NFC，拒绝对路径、`..`、符号链接、反斜杠与大小写/NFC 冲突；普通文件按字节原样以 `0644` 权限落盘（禁止改换行或编码）。解码后总大小 `<= 14 MB`、`<= 200` 文件、单文件 `<= 5 MB`、JSON 请求体 `<= 20 MB`（超限报 `413 skill_too_large`，格式错误报 `422 skill_invalid_format`）。
- **`skills.pull`：** `{agent_id?, names?}` 返回 `{pulled_at, skills: SkillBundle[]}`，强校验并返回完整目录包锁定 `v0`。
- **`skills.push`：** `{agent_id?, mode: "merge", skills: [SkillBundle], base_hashes, request_id, verification, rollout_stage, backup_before_write: true, dry_run?}`。协议 `v1` 规定**每次限推 1 个包**、强制集合级 `mode: "merge"`（只新增或更新本次提交的 Skill，不动宿主机其他目录，不支持删除或改名；新增 Skill 的 `base_hashes[name]` 填 `"absent"`），且 `backup_before_write: true`（`canary` 与 `full` 均仅作审计观测阶段标记，不切分流量）。响应返回 `{backup_id?, applied, skipped, conflicts, diffs, bundle_hashes, trust_state, already_applied?}`。
- **五步写回保护链：** ① 包格式与 `content_sha256` 自洽校验 → ② 8 步 `VerificationProof` 校验 → ③ `(connection, agent_id, request_id)` 幂等重放（同 key 异 payload 报 `409 request_id_conflict`；磁盘已等于候选摘要返回 `already_applied: true`） → ④ `base_hashes` 乐观锁校验（不匹配报 `409 skill_conflict_detected`） → ⑤ 按 Skill 加锁、写入 staging、原目录原子 `rename` 为备份、staging 原子 `rename` 到目标并记录 manifest（中途异常把备份 `rename` 恢复）。
- **`skills.rollback`：** `{backup_id, names?, expected_current_hashes}` 校验当前目录摘要防止覆盖后续人工修改（不匹配报 `409 skill_conflict_detected`；已等于目标备份幂等返回 `already_restored: true`），随后原子恢复旧版（新建 Skill 则删除该目录），并递增 epoch 使旧 `request_id` 失效。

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
Proof 完整性摘要:  hex(SHA-256("rsi-proof-v1\0" || JCS(proof_without_proof_sha256_and_signature)))
```

配置受信公钥后，Adapter 默认要求 Ed25519 签名。签名输入为 `"rsi-proof-sig-v1\0" || proof_sha256` 的 UTF-8 字节，摘要使用小写十六进制。下方未签名向量用于验证摘要。

`metadata_subset` 固定包含 `session_id`、`source_id`、`harness_type`、`harness_version`、`normalization`、`workspace`、`parent_session_id`、`forked_from_id`、`child_sessions`（按 `session_id` 排序）、`started_at`、`started_at_source`、`ended_at`、`status`、`visibility`、`gaps`（按 `domain`/`reason` 排序）与 `raw_path`，明确排除 `revision`、`content_sha256`、`metadata_sha256`、`records`、`contexts`、`tasks`、`summary`、`integrity`、`active_skills`、`skill_evidence`、`sync` 与 `updated_at`，保证重试时 `metadata_sha256` 稳定不变。

**标准测试向量（6 个用例，13 个文件）：**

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

**Adapter 8 步确定性校验清单**（任一步失败返回 `422 verification_gate_failed`，Adapter 不重跑评测）：

1. **版本兼容**：校验 `proof_version === "1"` 且结构受当前 Adapter 支持。
2. **整块防篡改**：剔除 `proof_sha256` 和 `signature` 后按 RFC 8785 JCS 规范化重算并比对摘要。
3. **尺子锁定**：确认 `benchmark_status === "published"`，且两侧 `benchmark_content_sha256` 与顶层一致。
4. **门禁达标**：`score_strict` 要求 `delta.score > 0` 且 `regressions == []`；`pareto` 要求 `pareto_improved === true`（所有可比非空维度不退化且至少一维严格更好）且 `regressions == []`；或 `gate_decision === "override_by_user"` 且 `override` 字段齐全（`approved_by`、`approved_at`、`reason`、`acknowledged_regressions`）。
5. **覆盖与对称**：自动放行 `approved` 须满足 `excluded_sessions === 0`、`messages` 与 `tool_calls` 全量 `available`（`available === sessions`），以及所有用例对称的 `runs_per_case >= 2`。
6. **目标匹配**：`target`（`agent_id`、`source_id`、`harness_type`）与当前连接完全一致。
7. **资产对齐**：`candidate_hashes` 与请求 `skills[]` 名称及重算摘要匹配，每个名称均在 `base_hashes` 中，且与 `baseline`/`candidate` 两侧 `bundle_sha256` 配对。
8. **结果自洽**：重算并核对 `baseline.evaluation_id` 与 `candidate.evaluation_id`。

### 目标扩展（`targets/1`）

当 `extensions.targets.version === "1"` 时，先查 `kinds`、`scopes` 和 `eval_bindings`，再按目标能力操作。`targets.pull` 返回的 `binding_version` 包含 `binding_id`、`digest` 和 `generation`。发布时提交 `request_id`、`candidate` 和签名证明 `verification`（`ProofRef`）。按策略附上独立签发的 `grant_ref`（`PublishGrant`）。回滚时提交 `request_id`、`binding_id`、`expected_current`、`restore_ref` 和 `reason`。详见[请求与回执类型](../packages/rsi-protocol/src/types.ts)。

操作表列出兼容模式接受的令牌权限。严格模式要求 `targets:write`，拒绝旧 Skill 写入，并校验来源绑定的 Agent。令牌权限与请求中的资产 `scope` 分开核对。严格发布要求可信验收方签发的 `pass` 证明和可信发布方签发的 `action=push` 授权，两者均须有效。严格回滚使用独立的 `action=rollback` 授权，绑定当前版本和恢复内容摘要。L2 另行核对 `restore_ref` 的归属及备份完整性。

同一来源、Agent 和 `scope` 内，`request_id` 标识一次操作。发布预检（`dry_run: true`）记录结果，不消费授权。正式发布换新键。同键改参返回 HTTP 409 `request_id_conflict`。每次成功的正式 Target 发布或回滚将整项资产的 `generation` 增加一次，即使内容相同。原请求重放只返回已完成的回执。

使用 `subject` 时，`candidate_skills` 必须省略或为空数组。缺少必要的运行证据时，L3 将统一 Target 验收标为 `inconclusive`，不签发上线证明。新回执的 `usage_evidence` 为空，仅由发布后的可信生产事件补充。详见 [Target 写入与恢复](rsi/target-operations.zh.md)和[运行证据](rsi-target-evidence.zh.md)。

同一来源和 Agent 内，目标由 `(scope, target_id)` 标识。省略 scope 沿用 `default`。列举、拉取、发布、回滚及证明和授权须使用同一 scope。非默认评测要求 `extensions.targets.scoped_subjects: true`，基线和候选均传 `subject.scope`。不支持的 scope 不得回退到默认值。

Codex 的 `global` 对应 `$CODEX_HOME/AGENTS.md`。管理员可以配置 `RSI_ADAPTER_CODEX_REPOS='{"demo":{"root":"/srv/demo","skills":true}}'` 注册 `repo:demo`。默认仅查看仓库根 AGENTS.md，显式启用 Skills 才使用已存在且未链接的 `.agents/skills` 目录，非默认范围的发布和回滚要求 `targets:write`，并受宿主权限和凭证策略约束。实验固定来源、Agent、目标、绑定以及基线的代次和摘要。请求方不得指定文件系统路径。Penguin 保留原有的默认 Agent 目录。

非默认范围的证明包仅公开匹配的 `target_proof_ref`。导出时校验签名、有效期、来源、Agent、范围、目标、绑定及其基线版本和候选摘要。证明缺失或无效时返回 HTTP 409 `proof_not_available`。历史轮次和人工覆盖审批的轮次也不得导出缺少范围的 `verification_proof`。默认范围的 Skill、提示词和循环参数即使在 L2 声明 `eval.run: false` 时，也可通过 `capabilities.experiment` 支持平台镜像实验。本机评测仍需 L2 提供评测能力。完整的空列表表示没有目标，发现失败时展示的副本只供查看。

`context_memory:AGENTS.md` 在每个支持的 scope 下单独列出，仅供查看。`agents-md/1` 的 body 与目标值均为原始 UTF-8 文本。摘要为 ASCII 前缀 `rsi-agents-md-v1`、一个 NUL 字节和文件原始字节拼接后的 SHA-256。缺失、链接、非 UTF-8 或超限的文件不列出。不支持修改、实验、发布和回滚。Console 可像其他目标一样存储已拉取的副本。`tool_policy` 仅保留枚举。

### 真机评测扩展（`eval.run`）与统一错误信封（`RsiError`）

当 `capabilities.eval.run === true` 时，`POST /evaluations` 接收`{case_id, prompt, workspace_files?, candidate_skills?, timeout_s?, subject?, run_id?, async?}`。

同步结果包含 `status`、`session_id`、`duration_ms`、`artifacts` 和 `candidate_hashes`。支持去重的驱动按 `run_id` 复用相同请求。异步请求（`async: true`）对应的任务排队或运行中时，返回 HTTP 202、`job_id` 和 `state`。以原 POST 请求的 URL 为基准解析相对地址 `Location`，保留代理路径前缀。任务完成后，使用相同 `run_id` 重试相同请求时，可能直接返回 HTTP 200 和已保存的结果，不含 `Location`。使用 `GET /evaluations/{job_id}` 查询，直到状态为 `completed`、`failed` 或 `timeout`，检查 `result` 或 `error`。

所有错误统一返回 `{error: {code, message, phase, retryable, repair_hint, details}}`，其中 `phase` 取值闭合为 `discovery`、`pull_traces`、`push_traces`、`hook`、`skills`、`push`、`rollback`、`eval`、`internal`。`details` 与 `repair_hint` 严禁包含 Benchmark 私有评分细则：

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

内置驱动为 Codex、Claude Code、OpenCode、Penguin 和 Pi。自定义来源使用[只读 SDK](../examples/trace-adapter/) 做会话发现和读取。下表中的 Codex 版本对应首轮验证。

| 外部 Harness | Hook 流派 | 会话读取路径 | 核心适配约束 |
|---|---|---|---|
| **Codex CLI**（`0.172.0`） | Command（`hooks.json`） | 优先 App Server JSON-RPC（`thread/read`、`thread/turns/list` 设 `itemsView: "full"` 与 `sortDirection: "asc"`、`sourceKinds`）；transcript 回退 | 19 种 `ThreadItem` 逐项映射 AMSP 或记入 `omitted_items` 诊断日志；新改 Hook 进 `pending_trust` 须 `/hooks` 放行；`Stop` 为 turn 级而 `SessionEnd` 仅主线程 |
| **Claude Code** | Command（`settings.json`） | 原生 transcript / 会话存储 | 严禁返回 `exit 2`（阻断执行）；企业 `allowManagedHooksOnly` 返回 `403 hook_write_denied` |
| **OpenCode** | 无 Hook（`hooks.install: false`） | SQLite `opencode.db` | 从 `opencode.db` 读取并归一化，`traces.source_replay: false`、`harness_type: "opencode"`，不安装会话结束 Hook |
| **通用 HTTP Adapter** | 按 `capabilities` 可选 | 实现 `/v1` | 必须保证稳定 `source_id`、五域可见性与幂等语义 |
| **Penguin（原生）** | 无 Hook | 直读原生 AMSP 记录 | `normalization: "native"`、`harness_type: "penguin"`，不伪造 `pending_trust` |
| **Pi** | 无 Hook（`hooks.install: false`） | Agent 会话目录下的 JSONL v3 | 解析会话树，报告 `harness_type: "pi"`，非活动分支保留为 `pi_record` 事件 |

**部署拓扑**：默认回环地址为 L3 `127.0.0.1:7373` 和 L2 `127.0.0.1:7374`，跨机通信使用 TLS 反代或 SSH 隧道。**双向可达（`push` + `pull`）**日常增量走 `traces.push`，补拉历史、拉写 Skill 与 `eval.run` 走平台入站调用；**仅出站（`["push"]`，collection-only）**穿透 NAT 持续推送并在首次 push 携带 `connection` 摘要，平台主动拉取与自动写回按钮在工作台保持隐藏。

**首轮 Codex CLI 0.172.0 验证契约：** 在隔离工作区完成预置失败 TypeScript 测试修复任务，以合成 `review-helper` Skill 为目标，在 `6–8` 个 Benchmark 用例（`3 dev + 3 held-out + 2 negative`，对称 `runs_per_case >= 2`，启动优化前冻结盲测集与阈值）上完成六大验证场景：（1）按 ID 发现与纯读 `traces.pull`；（2）App Server 通知流（B1）与 command Hook + `/hooks` 信任流转（B2）；（3）幂等重发、`409 revision_conflict`、`stale_ignored`、`409 revision_gap` 与已 pin 版本读取；（4）`partial`/`unknown` 缺口不补 `0`、不可读 `ChildRef` 与父子 token 去重；（5）`skills.pull`、`skills.push` 凭证与基线冲突校验、`skills.rollback` 与 `trust_state`；（6）同一 Benchmark 下 `v0`/`v1` 计分板、覆盖度与 `VerificationProof` 三者一致。

## Invariants
[invariants]: #invariants

### 观察型采集永不阻塞

> 无论外部 Harness 如何运行，[RSI 能力模型](./PRFC-0028-rsi-api.zh.md#guide-level-explanation)下的观察型 Hook 仍须保持空标准输出、无阻塞退出，且绝不因 RSI 平台离线而导致外部会话失败。

这一约束绑定跨 Harness 的全部 Hook 与本地采集器：观察机制必须保持完全被动，并通过本地持久队列与平台可达性解耦。一旦观察型 Hook 阻塞对话轮次或向宿主注入控制指令，自进化遥测就会演变为影响日常编码可靠性的故障点。

### 单一写者分配与版本仲裁

> 无论经由拉取导入还是主动推送，由来源与会话标识的同一逻辑轨迹仍只由来源侧单一写者分配严格单调的[版本化快照](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)版本号，且旧版本永不覆写新状态。

平台发起的历史导入与 Adapter 主动推送共用同一套按版本号与内容、元数据双摘要仲裁的合并路径，并在事务提交后才确认应答。若允许跨机时钟或并发双路各自改写版本号，网络乱序或并发拉推就会直接损坏历史轨迹。

### 缺口显式表达而不造假

> 在[会话快照](./PRFC-0028-rsi-api.zh.md#guide-level-explanation)的全部五个遥测域中，不可用或未知域仍须省略对应业务字段并附带显式缺口记录，绝不派生为零值或空列表。

可见性严格区分「已检查确认没有」与「无权读取或无法判断」，同时将交付延迟拆分至同步遥测，并区分 Skill 的已安装清单与已加载或已调用证据。把未观测到的域伪造成空值会直接污染 Benchmark 采样，并误导后续归因判断。

### 先验后写的原子写回与可回滚

> 在修改任何线上 Skill 目录前，[写回链路](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)仍须验证八步确定性凭证、匹配基线目录摘要、创建可恢复备份，并在冲突时拒绝静默覆盖。

即使人工选择覆盖回归指标放行写回，基线摘要匹配、候选包摘要核对以及先写入暂存目录再备份并原子替换的提交链依然不可跳过。缺乏强制凭证闸门与乐观锁保护，自动化优化就可能把未验证的回归写回宿主机，或静默覆盖用户并发修改的 Skill。

### 评测隔离与评分细则防泄题

> 在任何失败信封与修复建议中，[Benchmark 评分细则](./PRFC-0028-rsi-api.zh.md#reference-level-explanation)仍对优化与修复 Agent 保持隔离。

统一错误信封提供发生阶段、闭合错误码与脱敏摘要信息以支持用户与修复 Agent 断点续跑，但严禁把私有评测用例与评分规则带入错误信道。一旦私有评判细则回流至优化闭环，盲测集与对照组验证就会因刷分过拟合而失效。

## Drawbacks
[drawbacks]: #drawbacks

- **跨 Harness 适配成本**：每种外部 Harness 都需单独维护归一化映射、Hook 安装逻辑与 Golden 测试集（例如 Codex 的 19 种 `ThreadItem`）。
- **$O(n)$ 全量摘要开销**：单次推送对最多 50,000 条有效记录重算 `content_sha256`，以一定的 CPU 开销换取 `v1` 协议与去重逻辑的简洁性。
- **整包替换与单包推送限制**：强制整包 `SkillBundle` 与单请求单包 `merge` 避免了补丁残留，但在多 Skill 同时更新时需拆分为多次推送且请求体更大。
- **本地队列满额停采**：到达 `2 GB` / `14 天` 上限后停采并记录 `not_captured` gap 可杜绝静默丢数，但长时间离线将按预期留下数据缺口。

## Rationale and alternatives
[rationale-and-alternatives]: #rationale-and-alternatives

- **版本化 `SessionSnapshot` 替代裸记录流**：单条 `AmspRecord` 仅含 `{timestamp, type, payload, origin?}` 且无全局持久主键，跨重连与压缩场景下逐条去重极不可靠；快照加单调 `revision` 与双摘要使合并仲裁具备确定性。
- **非对称双路径（`pull` + `push`）替代纯推或纯拉**：补齐既有历史只能靠平台按 ID 拉取，运行中无轮询同步只能靠来源侧推送；共用读取器与内部导入路径既避免双份历史，也让仅出站部署自然降级。
- **Adapter 确定性校验替代写前重跑评测**：在 `skills.push` 时让 Adapter 重跑 Benchmark 会重复消耗高昂的模型评测开销并迫使 Adapter 耦合评分器；仅校验 JCS 摘要、发布状态、对称性与基线哈希可保持 Adapter 轻量与无状态。
- **集合级 `mode: "merge"` 替代 `v1` 开放 `replace`/prune**：在 `v1` 开放自动删除或改名一旦配置失误会误删宿主机已有 Skill；将 `replace`/prune 与 `InstructionBundle`（如 `AGENTS.md`）后置至后续版本可保证首版可逆性。

## Prior art
[prior-art]: #prior-art

- **AMSP（[PRFC-0018](https://github.com/Prism-Shadow/penguin-harness/blob/main/rfcs/PRFC-0018-amsp.zh.md)）与 MMSP**：提供标准化的会话事件信封（`session_meta`、`model_msg`、`event_msg`），`SessionSnapshot` 直接复用其作为跨 Harness 轨迹载荷模型。
- **RSI Toolkits（[PRFC-0019](https://github.com/Prism-Shadow/penguin-harness/blob/main/rfcs/PRFC-0019-rsi-toolkits.zh.md)）**：确立了 `scoreboard.yaml`、`benchmark_config.toml` 与各优化算法的隔离评测契约，本协议通过 `VerificationProof` 将该契约延伸至外部 Harness。
- **乐观并发控制（`ETag` / CAS）与暂存原子替换**：主流包管理器与配置系统普遍采用前置摘要锁（`base_hashes`）配合 staging 目录原子 `rename`，以实现崩溃安全更新与回滚。

## Unresolved questions
[unresolved-questions]: #unresolved-questions

- **AMCP 映射**：外部 AMCP 样例到 `AmspRecord` 的字段映射尚未最终确认，确认后可能影响核心记录归一化细节。
- **一致性覆盖**：扩展跨实现测试时，沿用[现有 JCS 与哈希测试向量](../packages/rsi-protocol/test/jcs-and-hash.test.ts)。
- **保留期与数据治理细则**：非 pin 历史 `revision` 的可配置 TTL（默认 30 天）、显式 purge 流程及跨 Project 治理策略尚待在生产上线前指派责任人并定稿。

## Future possibilities
[future-possibilities]: #future-possibilities

- **链式增量快照摘要**：在超过 50,000 条记录的超长会话中用链式或 Merkle 摘要替代全量 $O(n)$ 重算。
- **Token 级流式采集与多会话批量推送**：在更细粒度实时监控就绪后将 `traces.push` 从 turn 级延伸至增量流与批处理。
- **`InstructionBundle` 与 `replace`/prune 支持**：为 `AGENTS.md` 等指令文件的受管区块定义独立模型，并在明确删除清单、逐目录摘要与 dry-run 保护的前提下支持多包写回与清理。
- **仅出站反向命令通道与黑盒评分接口**：支持经由出站隧道下发 Skill 拉写指令，以及为黑盒评测 Runner 提供协议化的 `eval.result` / `eval.submit` 接口。

---

## Changes

### v1 文档同步

- 补齐独立路由、权限、目标扩展和异步评测查询。保留原始哈希向量。

### v1.0.0

- Initial version
