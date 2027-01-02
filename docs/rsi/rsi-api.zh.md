# RSI API v1 参考

本文是 `/v1` HTTP 契约。操作 id、方法、路径、服务和权限来自 [`packages/rsi-protocol/http-v1.json`](../../packages/rsi-protocol/http-v1.json)。字段名和是否可选来自 [`packages/rsi-protocol/src/types.ts`](../../packages/rsi-protocol/src/types.ts)。调用方在此查阅路由、鉴权、请求字段和模型。设计沿革见 [PRFC-0028](../PRFC-0028-rsi-api.zh.md)。

## HTTP 端点与鉴权

两个进程提供 `/v1`。

| 进程 | 默认回环地址 | 职责 |
| --- | --- | --- |
| L2 Adapter | `127.0.0.1:7374` | 在 `/v1` 下提供 17 个 Adapter 操作 |
| L3 接收端 | `127.0.0.1:7373` | 提供 `POST /v1/traces/push` |

L3 还挂载 `/console/v1` 和 `/admin/v1`。这两个前缀与 `/v1` 分开。见[协议栈说明](protocol-stack.zh.md)和 [CLI 参考](cli.md)。

请求发送 `Authorization: Bearer <token>`。L2 校验 control 令牌。L3 的 `traces.push` 校验绑定来源的 ingest 令牌，角色为 `ingest`，权限为 `traces:push`。服务端不读取 Cookie。令牌缺失或无效时返回 `401 unauthorized`。令牌有效但不含所列任一权限时返回 `403 permission_denied`。权限检查满足所列任一 scope 即可。来源仍须声明对应能力。

JSON 正文使用 `Content-Type: application/json`。POST 正文使用其他媒体类型时返回 `415`，错误码为 `invalid_request`。所有 `/v1` 失败正文都是 `RsiErrorEnvelope`。L2 的每个 `/v1` 响应都带 `Cache-Control: no-store`。

## 操作目录

目录列出 18 个操作。表中路径相对 `/v1`。凭据单元格中的任一权限即可通过范围检查。

| 类别 | 标准方法 | 提供方 | HTTP 路由（`/v1`） | 成功状态 | 凭据要求 | 核心职责 |
| --- | --- | --- | --- | --- | --- | --- |
| 发现 | `harness.info` | Adapter | `GET /info` | `200` | `control:read` | 返回绑定来源的 `HarnessInfo` |
| 项目 | `project.catalog` | Adapter | `GET /project/catalog` | `200` | `control:read` | 可选的 L2 读取，列出项目目标和会话元数据 |
| 项目 | `project.excerpts` | Adapter | `GET /project/excerpts` | `200` | `project:preview` | 可选的 L2 读取，预览一个会话的用户选段 |
| 轨迹 | `traces.list` | Adapter | `GET /traces` | `200` | `control:read` | 分页列出会话摘要 |
| 轨迹 | `traces.pull` | Adapter | `GET /traces/{session_id}` | `200` | `control:read` | 返回一个 `SessionSnapshot` |
| Skill | `skills.pull` | Adapter | `GET /skills` | `200` | `control:read` | 返回 `SkillBundle` 目录 |
| Skill | `skills.push` | Adapter | `POST /skill-deployments` | `200` | `skills:write` | 部署一个已验证的 Skill 包 |
| Skill | `skills.rollback` | Adapter | `POST /skill-rollbacks` | `200` | `skills:write` | 按备份恢复 Skill |
| 目标 | `targets.list` | Adapter | `GET /targets` | `200` | `targets:read` / `control:read` | 分页列出目标描述 |
| 目标 | `targets.pull` | Adapter | `GET /targets/{target_id}` | `200` | `targets:read` / `control:read` | 返回一个目标、资产和绑定 |
| 目标 | `targets.push` | Adapter | `POST /target-deployments` | `200` | `targets:write` / `skills:write` | 发布已验证的目标候选 |
| 目标 | `targets.rollback` | Adapter | `POST /target-rollbacks` | `200` | `targets:write` / `skills:write` | 恢复目标绑定 |
| Hook | `hooks.install` | Adapter | `POST /hooks` | `200` | `hooks:manage` | 安装观察型 Hook |
| Hook | `hooks.status` | Adapter | `GET /hooks` | `200` | `hooks:read` | 返回 Hook 运行态和信任态 |
| Hook | `hooks.uninstall` | Adapter | `DELETE /hooks/{hook_id}` | `200` | `hooks:manage` | 移除一个 Hook |
| 评测 | `eval.run` | Adapter | `POST /evaluations` | `200` 或 `202` | `eval:run` | 同步执行一题或提交任务 |
| 评测 | `eval.jobs.get` | Adapter | `GET /evaluations/{job_id}` | `200` | `eval:run` | 读取一个评测任务 |
| 轨迹 | `traces.push` | **RSI 接收端** | `POST /traces/push` | `200` | `traces:push` | 接收 snapshot 或 delta |

## 请求规则

- 字段名使用 `snake_case`。时间使用 UTC ISO 8601。
- `GET` 和 `DELETE` 不带正文。非空正文返回 `400 invalid_request`。
- 路径中的每个 id 作为单独一段，只编码一次。`#` 编码为 `%23`。
- 公开布尔查询参数使用小写 `true` 或 `false`。
- 选择多个 Skill 时重复 `names`。省略 `names` 表示全部。发送 `names=` 表示空集。
- 未知查询键和重复的单值查询键返回 `400 invalid_request`。
- L2 的 `POST` 路由拒绝查询参数，返回 `400 invalid_request`。
- `page`、`page_size` 和 `limit` 为正整数。`page_size` 上限为 `200`。`limit` 上限为 `extensions.targets.limits.max_list_page_size`，当前 Adapter 上该值为 `200`。项目 `page` 上限为 `100000`。
- 正文中的 `protocol_version` 不是 `"v1"` 时返回 `400 protocol_version_unsupported`。
- 未知的 `/v1` 方法或路径返回 `404`，错误码为 `invalid_request`。
- 来源未提供的能力返回 `501 unsupported_capability`。

公开的 `TracesPullRequest` 字段是 `agent_id`、`session_id` 和 `include_raw_path`。Adapter 还接受查询参数 `preview`。该键是 Adapter 本地扩展，不是公开请求字段。出现 `preview` 时，除 `1` 或 `true` 以外的任何取值都返回 `400 invalid_request`。若来源未设置 `supportsPreviewPull`，Adapter 返回 `501 unsupported_capability`。

## 发现

### `harness.info`

- 方法和路径是 `GET /v1/info`
- 提供方是 L2 Adapter
- 权限是 `control:read`
- 必填字段为无
- 可选字段为无
- 成功状态是 `200`，正文为 `HarnessInfo`
- 常见错误包括 `401 unauthorized`、`403 permission_denied`

调用可选操作族之前先读此接口。忽略未知的 `extensions` 键。公开的 `extensions` 键是 `adapter`、`codex_cell`、`binding`、`project` 和 `targets`。受管 Workbench Adapter 还可能返回 `workbench_preview: true`。该键是 Adapter 本地扩展。

## 项目读取

`project.catalog` 和 `project.excerpts` 是可选的 L2 读取。仅当驱动暴露项目绑定时 Adapter 才提供它们。否则返回 `501 unsupported_capability`。

### `project.catalog`

- 方法和路径是 `GET /v1/project/catalog`
- 提供方是 L2 Adapter
- 权限是 `control:read`
- 必填查询字段是 `cwd`、`range`
- 可选查询字段是 `page`
- 成功状态是 `200`，正文为 `ProjectCatalog`
- 常见错误包括 `400 invalid_request`、`501 unsupported_capability`

`cwd` 是相对工作树的路径。`range` 为 `directory` 或 `tree`。省略 `page` 时默认为 `1`。

### `project.excerpts`

- 方法和路径是 `GET /v1/project/excerpts`
- 提供方是 L2 Adapter
- 权限是 `project:preview`
- 必填查询字段是 `cwd`、`range`、`session_id`
- 可选查询字段是 `page`
- 成功状态是 `200`，正文为 `ProjectExcerptsResponse`
- 常见错误包括 `400 invalid_request`、`403 permission_denied`、`404 session_not_found`、`413 payload_too_large`、`501 unsupported_capability`

## 轨迹

只有 `available` 和 `partial` 允许显示对应域的证据。消息不可见时省略轨迹标题，项目选段返回 `403 permission_denied`。子代理不可见时省略父、子和分叉关系。根据消息或工具推断的 Skill 证据同时受输入域和 `skill_usage` 限制。若某个域不可见，Adapter 会过滤可能含有该域数据且无法识别的原生事件。

隐藏 `raw_log` 会省略轨迹中的 `workspace`、`session_meta.workspace` 和 `raw_path`。已获授权的项目目录清单和选段仍以相对路径 `cwd` 标识所在目录。消息正文和工具参数中出现的路径分别受 `messages` 和 `tool_calls` 控制。

### `traces.list`

- 方法和路径是 `GET /v1/traces`
- 提供方是 L2 Adapter
- 权限是 `control:read`
- 必填字段为无
- 可选查询字段是 `agent_id`、`workspace`、`page`、`page_size`
- 成功状态是 `200`，正文为 `TracesListResponse`
- 常见错误包括 `400 invalid_request`、`501 unsupported_capability`

省略 `page` 时默认为 `1`。省略 `page_size` 时默认为 `50`。在 `has_more` 为 true 时继续翻页。

### `traces.pull`

- 方法和路径是 `GET /v1/traces/{session_id}`
- 提供方是 L2 Adapter
- 权限是 `control:read`
- 必填路径字段是 `session_id`
- 可选查询字段是 `agent_id`、`include_raw_path`、`preview`
- 成功状态是 `200`，正文为 `TracesPullResponse`
- 常见错误包括 `400 invalid_request`、`404 session_not_found`、`403 session_unreadable`、`409 not_synced_yet`、`413 payload_too_large`、`422 normalization_failed`、`501 unsupported_capability`、`503 source_unavailable`

使用 `preview=1` 或 `preview=true` 可预览快照，不分配新修订号。不支持预览的驱动返回 `501 unsupported_capability`。预览、项目读取以及关闭后台捕获的托管按需读取都会省略 `raw_path`。

普通拉取时，若 `include_raw_path=true` 且 `raw_log` 为 `available` 或 `partial`，Penguin 和使用数据库的 OpenCode 可以返回 `raw_path`。Codex、Claude Code、Pi 和读取旧版 JSON 的 OpenCode 会省略该字段。

### `traces.push`

工作台发现来源后，只有用户确认才会连接。项目绑定和仅拉取的绑定均不支持后台推送或 Adapter 的 `push-once` 命令。推送需要接收地址和有效的 ingest 凭据。每次推送时，L3 都会确认当前来源的 `connection_modes` 包含 `push`，且 `capabilities.traces.push` 已开启。撤销其中任一项后，使用此前签发的凭据也会收到 `403 permission_denied`。

自动捕获还需开启 `backgroundCapture`。后台按更新时间从新到旧分批轮询，每批最多 5 个会话。新发现的会话若距上次更新已超过一小时，不会自动纳入。活跃会话约 30 秒后可再次核对内容，即使来源时间戳未变也能补录。

若重启时收紧可见性，队列中不再符合条件的修订留在本地，不标为已确认。其他会话仍可同步。若接收端返回 `401 unauthorized` 或 `403 permission_denied`，整个来源的投递都会暂停。恢复所需权限后，重启 Adapter 即可恢复队列投递。

- 方法和路径是 `POST /v1/traces/push`
- 提供方是 L3 接收端
- 权限是 `traces:push`
- 必填正文字段是 `mode`、`source_id`
- snapshot 模式还要求 `snapshot`
- delta 模式还要求 `base_revision`、`header` 和 `append_records`
- 可选正文字段是 `strict`、`connection`
- 成功状态是 `200`，正文为 `TracesPushResponse`
- 常见错误包括 `400 invalid_request`、`401 unauthorized`、`403 permission_denied`、`409 revision_gap`、`409 revision_conflict`、`409 snapshot_stale`、`413 payload_too_large`

`mode` 为 `snapshot` 或 `delta`。`source_id` 必须与 ingest 令牌一致。正文上限为 16 MB。`accepted` 为 `stored`、`duplicate` 或 `stale_ignored`。仅出站来源在首次推送时发送 `connection`。`connection` 是 `ConnectionSummary`。

## Skill

`skills.pull` 和 `skills.push` 在 Adapter 未绑定 Agent 时需要 `agent_id`。未绑定且缺少 `agent_id` 时返回 `400 invalid_request`。`skills.rollback` 可以省略 `agent_id`。已绑定的 Adapter 此时使用其绑定的 Agent，备份属于其他 Agent 时返回 `404 backup_not_found`。未绑定的 Adapter 使用备份上记录的 Agent。提供 `agent_id` 时，驱动先解析该 id，再与备份比较。Penguin 对无效 id 返回 `400 invalid_request`，对绑定范围外的 id 返回 `403 permission_denied`。Codex、Claude Code 和 OpenCode 接受任意字符串，包括空字符串，不匹配时返回 `404 backup_not_found`。

### `skills.pull`

- 方法和路径是 `GET /v1/skills`
- 提供方是 L2 Adapter
- 权限是 `control:read`
- `SkillsPullRequest` 中的必填字段为无
- 可选查询字段是 `agent_id`、`names`
- 成功状态是 `200`，正文为 `SkillsPullResponse`
- 常见错误包括 `400 invalid_request`、`501 unsupported_capability`

### `skills.push`

- 方法和路径是 `POST /v1/skill-deployments`
- 提供方是 L2 Adapter
- 权限是 `skills:write`
- 必填正文字段是 `mode`、`skills`、`base_hashes`、`request_id`、`verification`、`rollout_stage`、`backup_before_write`
- 可选正文字段是 `agent_id`、`dry_run`
- 成功状态是 `200`，正文为 `SkillsPushResponse`
- 常见错误包括 `400 invalid_request`、`403 target_write_denied`、`409 skill_conflict_detected`、`409 request_id_conflict`、`413 skill_too_large`、`422 verification_gate_failed`、`422 skill_invalid_format`、`501 unsupported_capability`

`mode` 为 `"merge"`。`backup_before_write` 为 `true`。`rollout_stage` 为 `canary` 或 `full`。`verification` 是 `VerificationProof`。运行时要求 `skills` 恰好包含一个 `SkillBundle`。新 Skill 使用 `base_hashes[name] = "absent"`。正文上限为 20 MB。严格目标写入会拒绝这条旧路径，返回 `403 target_write_denied`。

### `skills.rollback`

- 方法和路径是 `POST /v1/skill-rollbacks`
- 提供方是 L2 Adapter
- 权限是 `skills:write`
- 必填正文字段是 `backup_id`、`expected_current_hashes`
- 可选正文字段是 `agent_id`、`names`
- 成功状态是 `200`，正文为 `SkillsRollbackResponse`
- 常见错误包括 `400 invalid_request`、`403 target_write_denied`、`404 backup_not_found`、`409 skill_conflict_detected`、`500 rollback_failed`、`501 unsupported_capability`

## 目标

目标操作要求 `HarnessInfo` 带有 `extensions.targets`。缺少该扩展时 Adapter 返回 `501 unsupported_capability`。兼容模式接受所列任一写入权限。严格写入在发布和回滚时要求 `targets:write`。见[目标操作](target-operations.zh.md)。

### `targets.list`

- 方法和路径是 `GET /v1/targets`
- 提供方是 L2 Adapter
- 权限是 `targets:read` 或 `control:read`
- 必填字段为无
- 可选查询字段是 `agent_id`、`kind`、`scope`、`cursor`、`limit`
- 成功状态是 `200`，正文为 `TargetsListResponse`
- 常见错误包括 `400 invalid_request`、`501 unsupported_capability`

下一页把 `next_cursor` 原样作为 `cursor` 传入。

### `targets.pull`

- 方法和路径是 `GET /v1/targets/{target_id}`
- 提供方是 L2 Adapter
- 权限是 `targets:read` 或 `control:read`
- 必填路径字段是 `target_id`
- 可选查询字段是 `agent_id`、`scope`
- 成功状态是 `200`，正文为 `TargetsPullResponse`
- 常见错误包括 `400 invalid_request`、`404 target_not_found`、`501 unsupported_capability`

### `targets.push`

- 方法和路径是 `POST /v1/target-deployments`
- 提供方是 L2 Adapter
- 权限是 `targets:write` 或 `skills:write`
- 必填正文字段是 `request_id`、`candidate`、`verification`
- 可选正文字段是 `agent_id`、`scope`、`grant_ref`、`dry_run`
- 成功状态是 `200`，正文为 `TargetsPushResponse`
- 常见错误包括 `400 invalid_request`、`403 permission_denied`、`403 target_write_denied`、`404 target_not_found`、`409 binding_conflict`、`409 request_id_conflict`、`410 ref_expired`、`413 skill_too_large`、`422 verification_gate_failed`、`501 unsupported_capability`

`candidate` 是 `CandidateBinding`。`verification` 是 `ProofRef`。`grant_ref` 是可选的 `PublishGrant`。正文上限为 20 MB。非默认 `scope` 要求 `targets:write`。

### `targets.rollback`

- 方法和路径是 `POST /v1/target-rollbacks`
- 提供方是 L2 Adapter
- 权限是 `targets:write` 或 `skills:write`
- 必填正文字段是 `request_id`、`binding_id`、`expected_current`、`restore_ref`、`reason`
- 可选正文字段是 `agent_id`、`scope`、`grant_ref`
- 成功状态是 `200`，正文为 `TargetsRollbackResponse`
- 常见错误包括 `400 invalid_request`、`403 permission_denied`、`403 target_write_denied`、`404 backup_not_found`、`409 binding_conflict`、`409 request_id_conflict`、`410 ref_expired`、`422 verification_gate_failed`、`500 rollback_failed`、`501 unsupported_capability`

`expected_current` 是 `BindingVersion`。

## Hook

### `hooks.install`

- 方法和路径是 `POST /v1/hooks`
- 提供方是 L2 Adapter
- 权限是 `hooks:manage`
- 必填正文字段是 `hook_id`、`event`、`delivery`
- 可选正文字段是 `dry_run`
- 成功状态是 `200`，正文为 `HookInstallResponse`
- 常见错误包括 `400 invalid_request`、`403 hook_write_denied`、`500 hook_config_corrupted`、`501 unsupported_capability`

`event` 为 `Stop` 或 `SessionEnd`。`delivery.mode` 为 `local_buffer` 或 `native_log`。当前 Adapter 只实现 `local_buffer`。`native_log` 返回 `400 invalid_request`。当 `traces.source_replay` 为 false 时，安装要求 `local_buffer`。`409 hook_trust_pending` 为协议保留错误码；当前 Adapter 改为返回 `200` 并在正文中标记 `hook.status: "pending_trust"`。

### `hooks.status`

- 方法和路径是 `GET /v1/hooks`
- 提供方是 L2 Adapter
- 权限是 `hooks:read`
- 必填字段为无
- 可选查询字段是 `hook_id`
- 成功状态是 `200`，正文为 `HookStatusResponse`
- 常见错误包括 `400 invalid_request`、`404 hook_not_found`、`501 unsupported_capability`

当状态读取无法读取宿主 Hook 文件，或无法把它解析为 JSON 对象时，当前 Adapter 返回 `200`，并把每个已报告的 Hook 标为 `status: "broken"`。同一文件上的 `hooks.install` 和 `hooks.uninstall` 返回 `500 hook_config_corrupted`。若文件是 JSON 对象但 `hooks` 不是对象，状态读取可以把已安装的 Hook 报为 `not_installed`。

### `hooks.uninstall`

- 方法和路径是 `DELETE /v1/hooks/{hook_id}`
- 提供方是 L2 Adapter
- 权限是 `hooks:manage`
- 必填路径字段是 `hook_id`
- 可选查询字段是 `purge_buffer`
- 成功状态是 `200`，正文为 `HookUninstallResponse`
- 常见错误包括 `400 invalid_request`、`403 hook_write_denied`、`404 hook_not_found`、`500 hook_config_corrupted`、`501 unsupported_capability`

`purge_buffer` 默认为 false。非空正文返回 `400 invalid_request`。Adapter 要求调用方使用 `purge_buffer` 查询参数。

## 评测

### `eval.run`

- 方法和路径是 `POST /v1/evaluations`
- 提供方是 L2 Adapter
- 权限是 `eval:run`
- 必填正文字段是 `case_id`、`prompt`
- 可选正文字段是 `workspace_files`、`candidate_skills`、`timeout_s`、`async`、`run_id`、`subject`
- 成功状态是 `200` 且正文为 `EvalRunResult`，或 `202` 且正文为 `EvalJobAccepted` 并带 `Location` 头
- 常见错误包括 `400 invalid_request`、`409 request_id_conflict`、`501 unsupported_capability`、`503 source_unavailable`

`timeout_s` 默认为 `600`，上限为 `1800`。把 `async` 设为 `true` 时返回 `{ job_id, state }`，其中 `state` 为 `queued` 或 `running`。相对 POST URL 解析 `Location`，再轮询 `eval.jobs.get`。相同 `run_id` 配不同正文时返回 `409 request_id_conflict`。正文比较忽略 `async`。只改 `async` 会复用已有任务。任务仍为 `queued` 或 `running` 时，重放请求自己的 `async` 仍决定响应：`true` 返回 `202` 和 `Location`，`false` 等待并返回 `200`。任务已有保存结果后，重放返回 `200`，不带 `Location`。失败任务的重放返回当时保存的错误。

### `eval.jobs.get`

- 方法和路径是 `GET /v1/evaluations/{job_id}`
- 提供方是 L2 Adapter
- 权限是 `eval:run`
- 必填路径字段是 `job_id`
- 可选字段为无
- 成功状态是 `200`，正文为 `EvalJob`
- 常见错误包括 `404 job_not_found`、`501 unsupported_capability`

## 核心模型

### `HarnessInfo`

必填字段是 `protocol_version`、`source_id`、`harness_type`、`connection_modes`、`access_level`、`capabilities` 和 `default_visibility`。`harness_version` 可选。`extensions` 可选。

`protocol_version` 为 `"v1"`。`harness_type` 为 `codex`、`claude_code`、`opencode`、`penguin`、`pi` 或 `custom`。`connection_modes` 是由 `push` 和 `pull` 组成的数组。`access_level` 为 `white_box`、`gray_box` 或 `black_box`。

`capabilities.traces` 含 `list`、`pull`、`push` 和 `source_replay`。`capabilities.skills` 含 `pull`、`push`、`rollback`、`needs_manual_approval`、`scopes` 和 `writable`。`capabilities.hooks` 含 `install` 和 `events`。`capabilities.eval` 含 `run`。

`default_visibility` 把 `messages`、`tool_calls`、`skill_usage`、`subagents` 和 `raw_log` 各自映射为 `available`、`partial`、`unavailable` 或 `unknown`。

在 Adapter 的 JSON 绑定文件或 `RSI_ADAPTER_BINDINGS` 中，需要单独设置策略的来源可在自己的绑定项内填写 `visibility`。也可以使用别名 `default_visibility` 或 `defaultVisibility`。省略该字段时继承 Adapter 的策略。每个绑定只能使用一个字段名，且必须完整填写上述五个域。若值为 `null`、域有缺漏或多余、状态无效、同时使用多个字段名，或把策略放在与 `bindings` 数组同级的位置，Adapter 会拒绝该配置。

公开的 `extensions` 成员如下。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `adapter` | `AdapterExtensionInfo` | 可选实现标识，含 `version`、`id` 和 `implementation_version` |
| `codex_cell` | `{ version, model }` | Adapter 启动时为隔离 Codex 评测核验的运行时 |
| `binding` | `{ project_id, agent_id }` | 本地栈归属。`agent_id` 可为 `null` |
| `project` | `{ version, worktree_id }` | 选择加入的项目发现。`version` 为 `"1"` |
| `targets` | `TargetsExtensionInfo` | 目标种类、证明格式、限额、权限和 `strict_writes` |

### `SessionSnapshot`

`SessionSnapshot` 在 `SnapshotHeader` 上增加必填的 `records`，类型为 `AmspRecord[]`。

必填头字段是 `session_id`、`source_id`、`harness_type`、`started_at`、`started_at_source`、`updated_at`、`status`、`revision`、`content_sha256`、`metadata_sha256` 和 `visibility`。

可选头字段是 `harness_version`、`normalization`、`workspace`、`parent_session_id`、`forked_from_id`、`child_sessions`、`ended_at`、`contexts`、`tasks`、`summary`、`active_skills`、`skill_evidence`、`target_evidence`、`gaps`、`sync`、`integrity` 和 `raw_path`。

`status` 为 `running`、`idle`、`completed`、`interrupted` 或 `unknown`。`revision` 单调递增且至少为 `1`。`normalization` 为 `native`、`normalized` 或 `unknown`。`sync` 由接收端填写。`integrity` 含 `dropped_lines` 和 `torn_tail`。

`delta` 推送发送 `SnapshotHeader` 加 `append_records`。头上不带 `records`。

### `SkillBundle`

必填字段是 `name`、`kind`、`content_sha256` 和 `files`。`kind` 为 `"skill"`。可选字段是 `description` 和 `version`。

每个 `SkillBundleFile` 的必填字段是 `rel_path`、`encoding` 和 `content`。`encoding` 为 `utf8` 或 `base64`。

### `VerificationProof`

必填字段是 `proof_version`、`target`、`benchmark_id`、`benchmark_content_sha256`、`benchmark_status`、`comparison_basis`、`runtime`、`eval_environment`、`evaluator`、`baseline`、`candidate`、`delta`、`gate_policy`、`pareto_improved`、`regressions`、`gate_decision`、`override`、`candidate_hashes` 和 `proof_sha256`。`signature` 可选。

`proof_version` 为 `"1"`。`comparison_basis` 为 `"same_model_same_runs"`。`eval_environment` 为 `target_harness` 或 `platform_mirror`。`gate_policy` 为 `score_strict` 或 `pareto`。`gate_decision` 为 `approved` 或 `override_by_user`。`override` 是 `ProofOverride` 或 `null`。存在签名时 `signature.alg` 为 `ed25519`。

`skills.push` 把该对象放在 `verification` 中。目标写入改用 `ProofRef`。

### `RsiErrorEnvelope`

正文是 `{ error }`。`error` 的必填字段是 `code`、`message`、`phase`、`retryable` 和 `repair_hint`。`details` 可选。

`phase` 为 `discovery`、`pull_traces`、`push_traces`、`hook`、`skills`、`push`、`rollback`、`eval` 或 `internal`。

| 错误码 | HTTP 状态 |
| --- | --- |
| `invalid_request` | `400` |
| `protocol_version_unsupported` | `400` |
| `unauthorized` | `401` |
| `permission_denied` | `403` |
| `session_unreadable` | `403` |
| `hook_write_denied` | `403` |
| `target_write_denied` | `403` |
| `session_not_found` | `404` |
| `revision_not_found` | `404` |
| `hook_not_found` | `404` |
| `job_not_found` | `404` |
| `backup_not_found` | `404` |
| `target_not_found` | `404` |
| `hook_trust_pending` | `409` |
| `not_synced_yet` | `409` |
| `revision_gap` | `409` |
| `revision_conflict` | `409` |
| `snapshot_stale` | `409` |
| `revision_pinned` | `409` |
| `skill_conflict_detected` | `409` |
| `request_id_conflict` | `409` |
| `binding_conflict` | `409` |
| `ref_expired` | `410` |
| `payload_too_large` | `413` |
| `skill_too_large` | `413` |
| `normalization_failed` | `422` |
| `verification_gate_failed` | `422` |
| `skill_invalid_format` | `422` |
| `unsupported_data` | `422` |
| `hook_config_corrupted` | `500` |
| `rollback_failed` | `500` |
| `unsupported_capability` | `501` |
| `source_unavailable` | `503` |

守卫仍可能返回 HTTP `404` 或 `415`，错误码为 `invalid_request`。

## 内置来源

内置驱动是 Codex、Claude Code、OpenCode、Penguin 和 Pi。`harness_type` 取值为 `codex`、`claude_code`、`opencode`、`penguin` 和 `pi`。自定义来源使用[只读 SDK](../../examples/trace-adapter/)，并报告 `harness_type` 为 `custom`。

调用 `GET /v1/info` 读取实时能力位。内置驱动的常见差异如下。

- 当 Adapter 接入 Hook 安装器时，Codex 和 Claude Code 可以安装 Hook。Penguin 和 OpenCode 报告 `hooks.install` 为 `false`。
- OpenCode 报告 `traces.source_replay` 为 `false`。
- Penguin 读取原生 AMSP 记录，并报告 `normalization` 为 `"native"`。
- 仅当该来源探测到评测后端时，`eval.run` 才为 true。
- 只读 SDK 报告可拉取轨迹，不提供 push、Skill、Hook 和评测。它填写 `extensions.adapter`。

## 机器可读契约

[`packages/rsi-protocol/http-v1.json`](../../packages/rsi-protocol/http-v1.json) 是操作目录。用下面的命令生成 L2 的 OpenAPI 和 JSON Schema。

```bash
pnpm --filter @prismshadow/rsi-protocol build
```

构建写出 `packages/rsi-protocol/dist/l2.openapi.json` 和 `packages/rsi-protocol/dist/l2.schema.json`。OpenAPI 文档覆盖 17 个 L2 操作，不覆盖 `traces.push`。已安装的协议包还导出 `@prismshadow/rsi-protocol/l2.openapi.json` 和 `@prismshadow/rsi-protocol/l2.schema.json`。

按 `l2.schema.json#/$defs/TracesPullResponse` 引用消息。按 `l2.schema.json#/$defs/RsiErrorEnvelope` 引用错误。
