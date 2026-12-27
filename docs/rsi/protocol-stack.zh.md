# UEP 独立协议栈

UEP 让不同的 Agent Harness 共享经验采集、候选评测、验证和受控写回流程。最小接入只需要提供一项有用的能力，例如读取会话。本文说明当前实现和兼容性约定。文末单列尚未实现的扩展。

## 组件边界

| 层 | 已有交付物 | 责任 |
| --- | --- | --- |
| Protocol | `@prismshadow/rsi-protocol`、[PRFC-0028](../PRFC-0028-rsi-api.zh.md) | 定义版本化快照、可见性、摘要、错误、目标和证明 |
| Runtime | `rsi-adapter`、`rsi-eval-cell`、`rsi-server`、`rsi-stack` | L2 在来源端执行操作，L3 保存经验、编排实验和签发证明。CLI 负责本地编排 |
| Adapter SDK | `@prismshadow/rsi-adapter/sdk` | 将第三方会话读取函数接入 L2，复用鉴权、可见性过滤、摘要和持久化 revision |

[独立运行指南](archive/standalone-v1.zh.md)不依赖桌面应用。Workbench、CLI 和其他客户端共享 L3 的 `/console/v1`。外部实现也可以直接使用 HTTP，无需安装 SDK。

## 用外部 Harness 运行实验

用一个熟悉的 Harness 发出指令。L2 连接受评来源，L3 执行并保存实验，Workbench 订阅同一 L3。发指令的客户端退出后，两个服务可以继续运行。打开 Workbench 即可跟进进度，也可以始终只用命令行。

### 项目模式

[当前项目工作流](project-workbench.zh.md)由 UEP Skill 启动，独立的本机 Workbench 与 Skill 共享 L3。L2 的 `extensions.project.version = "1"` 表示可按工作树查询。只有本机 Codex 项目模式实现此能力。未声明能力的适配器继续使用原接口。

| 操作 | 权限与用途 |
| --- | --- |
| `GET /v1/project/catalog` | L2 的 `control:read`。请求包含工作树相对目录 `cwd`、`directory` 或 `tree` 范围和可选页码。返回可见目标、绑定版本和会话元数据。 |
| `GET /v1/project/excerpts` | L2 的 `project:preview`。另传 `session_id`，在源端重新核对归属，返回用户消息、轮次、摘要与截断标识。 |
| `POST /console/v1/project/{action}` | 仅限本机项目服务。L3 校验 `experiment:read` 以及按操作所需的 `project:preview`、`project:run`、`project:publish`。浏览器只持有绑定当前目录的短期凭据。 |
| `targets/1` | 每个项目 Skill 目录有独立的 `scope`。证明与发布授权绑定原版、目标和候选，仍由 L2 复核。 |

`source_id` 继续标识 Harness 配置，工作树身份独立存放。外部发起方可以只使用一个 Skill，其他来源可按需实现项目查询能力。第三方只读 SDK 不会自动获得本机发布权限。

### 既有连接与 V0 命令

将整个 [`skills/uep` 目录](../../skills/uep/) 放入支持 Skill 的 Harness 的技能目录，保留 `SKILL.md` 和 `scripts/` 的相对位置。也可以直接在仓库根目录用 Node.js 24 调用脚本。以下操作需要本机已有 CLI 创建的连接文件。

```text
用 $uep 查看当前项目里 office-sql 的实验。只启动我授权的第 1 轮。
如果已经启动就跟进原运行，报告训练集得分、测试集得分和门禁结果，不部署。
```

```bash
node skills/uep/scripts/uep.mjs list
node skills/uep/scripts/uep.mjs show EXP_ID
node skills/uep/scripts/uep.mjs start EXP_ID 1
```

`list` 和 `show` 只读。用 `node skills/uep/scripts/uep.mjs --help` 查看命令和参数。`create` 只创建实验，`start` 才会启动评测。运行完成、门禁通过和实际写回是三个不同的状态。`deploy` 需要单独授权和已通过门禁的候选。

启动或同步本机会话前确认授权。`--no-install-hooks` 仍允许同步。自定义连接请保持 `--handoff-file` 一致，详见 [CLI 指南](cli.md#workbench-handoff)。

### 直接调用 Console API

以下请求使用 `/console/v1` 前缀和 Bearer 鉴权。默认连接文件含高权限令牌，不要转发给外部服务。列出实验、读取详情和订阅完整事件流需要 `experiment:read`。若已知 `run_id` 且只需跟踪进度，可用 `experiment:observe` 订阅 `GET /runs/{run_id}/progress`。

1. 查看 `GET /session` 和 `GET /experiments`。列表里的 `active_run_id` 指向正在排队或运行的任务。`GET /experiments/{exp_id}` 返回实验的 `active_run` 和当前轮次的 `latest_run`，后者包括已完成或失败的运行。
2. 首次启动使用 `POST /experiments/{exp_id}/rounds/{round}/start`。仅允许当前未启动的轮次。内置驱动在入队前检查已知的能力和环境限制。并发冲突或响应丢失时重读详情，复用原 `run_id`。旧版 L3 缺少该接口时先升级。原 `/stages/auto/run` 支持手动重跑，不能作为自动重试的后备接口。
3. 用 `GET /runs/{run_id}/events` 订阅 SSE，按 `stage.started` 判断当前阶段。重连时用 `Last-Event-ID` 传最后处理的编号。`GET /experiments/{exp_id}/rounds/{round}/timeline` 可回放整轮。
4. 开启下一轮时向 `POST /experiments/{exp_id}/rounds/next` 发送核对过的轮次和来源，如 `{"expected_current_round":2,"expected_source_id":"src-1"}`。轮次或来源已变时返回 409，不再创建新轮次。遇到冲突或响应不明时，重新读取实验详情，切勿自动重发。旧客户端仍可发送空请求或 `{}`。旧版服务端可能忽略上述条件，多窗口操作前请先升级服务端。

Workbench 未固定实验时会跟随唯一正在运行的实验。有多个运行、已手动选定实验或正在回放时，使用运行提示选择要查看的实验。观察和重连不会触发评测或写回。

第三方只读 Adapter 需要单独启动和注册。当前 CLI 不支持 `--driver custom`。

## 第三方 HTTP 接入

在仓库根目录执行 `pnpm --filter @prismshadow/rsi-protocol build`，从 `packages/rsi-protocol/dist/` 取出 `l2.openapi.json` 和 `l2.schema.json`。使用包含这两个文件的协议包时，也可直接通过 `@prismshadow/rsi-protocol/l2.openapi.json` 和 `@prismshadow/rsi-protocol/l2.schema.json` 读取。前者为独立的 OpenAPI 3.1 文档，覆盖 17 个 L2 操作。后者为 JSON Schema 2020-12 定义集，校验时按消息名引用，例如 `l2.schema.json#/$defs/TracesPullResponse`。

请求使用 control Bearer，满足操作的 `x-any-scope` 中任一权限。通过 `GET /v1/info` 确认能力，只读来源可从[示例](../../examples/trace-adapter/README.md)的三个 GET 接口开始。路径 ID 只编码一次，尤其要编码目标中的 `#`。GET 和 DELETE 不带请求体。除了 `names`，查询参数不能重复。布尔值使用 `true` 或 `false`。读取 Skill 时省略 `names` 获取全部，`names=` 获取空集。未绑定 Agent 时读取和部署 Skill 需传 `agent_id`。异步评测收到 202 后按 `Location` 轮询。错误响应使用 `RsiErrorEnvelope`。

旧动作路由已移除。切换时同步升级适配器与调用方，并实际执行一次列表和会话读取。仅验证 `protocol_version: "v1"` 无法区分新旧接口。

## 从第三方会话到演化

1. **发现**。为一个稳定来源分配 `source_id`。内置 Driver 沿用原有类型，外部实现使用 `harness_type: "custom"`。[只读示例](../../examples/trace-adapter/README.md)在 `GET /v1/info` 的可选 `extensions.adapter` 中声明 `version: "1"`、实现标识 `id` 与版本 `implementation_version`。同一实现可以服务多个不同来源。实现标识不用于授权。
2. **回填**。经授权的导入方按页调用 L2 的 `GET /v1/traces` 和 `GET /v1/traces/{session_id}`，再通过 L3 的 `POST /admin/v1/sessions/import` 导入快照。注册来源只建立连接，不自动导入。仅出站来源使用 `POST /v1/traces/push` 和独立的 ingest token。两条路径与 Harbor 轨迹都复用 L3 的 `ingestPush`，相同来源、会话、revision 和摘要的重试不会重复入库。
3. **评测**。独立检查目标读取、候选注入、执行环境和评分器支持。只读会话接入本身不提供评测。当前 Harbor 路径只支持 Codex Skill 的 `bind_artifact`，由 L3 调度 Docker。L2 的 `eval.run` 是另一条路径。明确标为 `reward_valid: false` 的试次会阻止本轮计分，即使有数值奖励文件。有效的零分仍是零分。
4. **写回**。实验先冻结基线和题目划分，随后在训练集生成并测试候选，用测试集决定门禁。通过门禁后仍须单独发起部署，由来源端校验证明、当前基线和写入范围。回滚使用备份和期望的当前版本。

## 客户端与权限

客户端先读取 `GET /console/v1/session` 的作用域、算法和阶段列表，再结合来源健康检查返回的实时能力、目标描述和实验状态展示操作。显式声明 `skills.pull: false` 的来源可正常在线，此时不返回 `active_skills`。旧实现未声明时仍执行原有探测。仅出站来源显示同步状态。

| 意图 | L3 Console scope | L2 控制 scope（按实际操作） |
| --- | --- | --- |
| 仅跟踪已知运行 | `experiment:observe` | 无 |
| 浏览 | `experiment:read` | `control:read` 或特定目标读取权限 |
| 运行 | 加 `experiment:run` | 远端评测另需 `eval:run` |
| 部署 | 加 `skills:deploy_approved` | `skills:write` 或目标写权限 |
| 回滚 | 加 `skills:rollback` | 对应写权限 |

这些是现有权限的组合示例。每层分别校验凭证，界面隐藏按钮不能代替授权。管理来源与人工覆盖门禁是独立权限。只读指不修改来源资产，查询仍可能同步 L3 副本。管理员签发 Console token 时应显式指定 scopes。现有本地 Stack 默认凭证权限较宽，勿将其提供给第三方。只读 SDK 单独绑定回环地址，只接收 `control:read`，不会继承 Stack 的写权限。运行外部代码仍需可信进程环境，HTTP scope 不限制本地代码的文件系统权限。

### 只看运行进度

外部 Harness 启动后，将 `run_id` 交给已有独立观察凭证的进程。仅持有 `experiment:observe` 的客户端直接订阅 `GET /console/v1/runs/:runId/progress`。L3 校验项目和 Agent 绑定，按阶段发送开始、逐题完成和终态事件。每个 `case.completed` 表示这一侧的一道题已完成所有重复执行。观察者可以计数，无法读取题号、分数、候选、错误正文和操作人。作用域覆盖绑定范围内已知 ID 的运行。

完整 Workbench 和 Skill 的 `list`、`show` 仍需 `experiment:read`。完整流 `/events` 和精简流 `/progress` 都支持 `Last-Event-ID`，客户端应忽略 SSE 注释心跳。精简流保留原事件序号，允许跳号。凭证撤销或到期后，下一次推送或心跳关闭连接。

## v1 兼容性

- 保留 `/v1` 路由、已有必填字段、`codex_cell`、`targets/1`、旧算法选择和默认执行路径。忽略不理解的可选扩展，依赖扩展的操作在缺失或版本不兼容时应拒绝。
- 保留原快照与 Proof 的散列输入。向已签名 Proof 补字段会改变摘要，禁止以回填方式改写历史证明。新增独立扩展不要求重跑历史实验。修改候选注入、评分或关键环境后，应重新检查受影响的对照。
- 契约测试覆盖来源身份、能力缺失、可见性、重复拉取、重启后的 revision、鉴权和写入拒绝。新 Driver 还应验证其声明的每项能力，例如从原生输出恢复最终回答。

## 后续扩展提案（尚未开放）

| 扩展 | 最小契约和信任边界 |
| --- | --- |
| 执行记录 | 以实验、轮次和 run ID 关联独立记录，区分声明、实际观测、历史重建与未知。记录 Harness、Runner、镜像、模型和评分器版本。重建记录不享有原 Proof 的签名保证 |
| 反馈和内部回填 | 用来源、会话、目标、反馈 ID 关联奖励、偏好对或纠正。保留生产、实验、合成、人工来源及 split。导入后继续限制测试集用途 |
| 外部优化器 | 输入限于获准的诊断证据和反馈，输出为候选或资产引用。RLHF 训练由外部系统完成。现有实验模块可接触数据库及密钥，仅供可信运维代码使用 |
| 细粒度授权 | 按项目、Agent、Target 和操作计算授权。预设必须在两层实际生效，降权时不得复用旧的高权限凭证 |
