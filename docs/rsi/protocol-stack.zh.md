# UEP 独立协议栈

UEP 让不同的 Agent Harness 共享经验采集、候选评测、验证和受控写回流程。最小接入只需要提供一项有用的能力，例如读取会话。本文说明当前实现和兼容性约定。文末单列尚未实现的扩展。

## 组件边界

| 层 | 已有交付物 | 责任 |
| --- | --- | --- |
| Protocol | `@prismshadow/rsi-protocol`、[PRFC-0028](../PRFC-0028-rsi-api.zh.md) | 定义版本化快照、可见性、摘要、错误、目标和证明 |
| Runtime | `rsi-adapter`、`rsi-eval-cell`、`rsi-server`、`rsi-stack` | L2 在来源端提供授权操作，L3 保存数据、校验交接并汇总结果。CLI 连接本地服务 |
| Adapter SDK | `@prismshadow/rsi-adapter/sdk` | 将第三方会话读取函数接入 L2，复用鉴权、可见性过滤、摘要和持久化 revision |

[独立运行指南](archive/standalone-v1.zh.md)不依赖桌面应用。Workbench、CLI 和其他客户端共享 L3 的 `/console/v1`。外部实现也可以直接使用 HTTP，无需安装 SDK。

## 用外部 Harness 运行实验

默认打开工作台会列出本机来源。用户核对全局与项目范围并确认后，工作台连接清单中的全部可用来源。用户再选择本次使用的 Harness、检查连接、选定并备份 Skill、选择会话和导入题库。第六步由工作台生成[外部 Agent 交接 Prompt](external-handoff.zh.md)。接收方在自己的 Harness 中执行所选算法、调度被测 Agent、选择并冻结版本、组织测试。L3 不调用模型，也不启动评测容器。关闭外部 Agent 后，L3 不会接手剩余工作。

### 项目模式

[当前项目工作流](project-workbench.zh.md)由 UEP Skill 启动，独立的本机 Workbench 与 Skill 共享 L3。L2 的 `extensions.project.version = "1"` 表示可按工作树查询。共享工作台支持 Codex、Claude Code、OpenCode 和 Pi 项目来源。Penguin 仅提供全局来源。未声明能力的适配器继续使用原接口。

| 操作 | 权限与用途 |
| --- | --- |
| `GET /v1/project/catalog` | L2 的 `control:read`。请求包含工作树相对目录 `cwd`、`directory` 或 `tree` 范围和可选页码。返回可见目标、绑定版本和会话元数据。 |
| `GET /v1/project/excerpts` | L2 的 `project:preview`。另传 `session_id`，在源端重新核对归属，返回用户消息、轮次、摘要与截断标识。 |
| `POST /console/v1/project/{action}` | 仅限本机项目服务。L3 校验 `experiment:read` 以及按操作所需的 `project:preview`、`project:run`、`project:publish`。浏览器只持有绑定当前目录的短期凭据。 |
| `targets/1` | 每个项目 Skill 目录有独立的 `scope`。证明与发布授权绑定原版、目标和候选，仍由 L2 复核。 |

`source_id` 继续标识 Harness 配置，工作树身份独立存放。外部发起方可以只使用一个 Skill，其他来源可按需实现项目查询能力。第三方只读 SDK 不会自动获得本机发布权限。

### 领取已授权的交接

将整个 [`skills/uep` 目录](../../skills/uep/) 放入支持 Skill 的 Harness 的技能目录，保留 `SKILL.md` 和 `scripts/` 的相对位置。也可以直接在仓库根目录用 Node.js 24 调用脚本。以下操作需要本机已有 CLI 创建的连接文件。

先在工作台或 Console 核对并授权计划，再将生成的 Prompt 交给可信主机上的外部 Agent。以下命令只查看状态，把 `HANDOFF_ID` 替换为 Prompt 实验参数中的「实验编号」即可。

```bash
node skills/uep/scripts/uep.mjs handoff HANDOFF_ID --action status
```

授权后用 `claim` 领取一次，`inputs` 获取原版 Skill 和训练题 ID，`report --report-file PATH` 分批提交记录。用 `recheck` 核对回执。CLI 自动读取本机凭据，不要在 Prompt 中传递令牌或连接文件。命令详见 [CLI 指南](cli.md#external-evaluation-through-the-portable-skill)。

启动或同步本机会话前确认授权。`--no-install-hooks` 仍允许同步。自定义连接请保持 `--handoff-file` 一致，详见 [CLI 指南](cli.md#workbench-handoff)。

### 直接调用 Console API

以下路径都以 `/console/v1` 开头。计划与授权需要 `experiment:run`。交接命令使用绑定本次交接的独立凭据。完整字段和请求示例见[外部交接协议](external-handoff.zh.md)。

1. 用 `GET /session` 查看可用权限和算法目录。向 `POST /verifications` 提交选定来源、Skill、题库、画布、具名算法和 `verification_mode: "evolve"`。执行方式固定为 `external`。
2. 在 `/experiments/{exp_id}/rounds/{round}` 下先 `POST /plan` 预览，再 `POST /handoff` 生成 Prompt。所有者单独调用 `POST /handoff/authorize`，完成前可调用 `POST /handoff/revoke` 撤销。完成后撤销返回 `409 handoff_inactive`，保留结果和写回记录。
3. 客户端通过 `POST /handoff/access` 取得受限凭据后，向 `POST /handoff/skill/{action}` 发起操作。仅支持 `status`、`claim`、`inputs`、`report` 和 `recheck`。一次交接可登记多个候选，由外部 Agent 依据训练数据选版。
4. 提交 `freeze` 记录锁定最终版本后，`inputs` 才返回测试题 ID。原版和最终版按相同条件分别测完整测试集，默认各三遍。两版齐全后提交 `complete`，通过 `GET /report` 读取结果。外部回执的 `verified` 为 `false`，可由用户[审阅后单独确认写回](external-handoff.zh.md)，无需再跑一遍测试。

第三方只读 Adapter 需要单独启动和注册。当前 CLI 不支持 `--driver custom`。

## 第三方 HTTP 接入

在仓库根目录执行 `pnpm --filter @prismshadow/rsi-protocol build`，从 `packages/rsi-protocol/dist/` 取出 `l2.openapi.json` 和 `l2.schema.json`。使用包含这两个文件的协议包时，也可直接通过 `@prismshadow/rsi-protocol/l2.openapi.json` 和 `@prismshadow/rsi-protocol/l2.schema.json` 读取。前者为独立的 OpenAPI 3.1 文档，覆盖 17 个 L2 操作。后者为 JSON Schema 2020-12 定义集，校验时按消息名引用，例如 `l2.schema.json#/$defs/TracesPullResponse`。

请求使用 control Bearer，满足操作的 `x-any-scope` 中任一权限。通过 `GET /v1/info` 确认能力，只读来源可从[示例](../../examples/trace-adapter/README.md)的三个 GET 接口开始。路径 ID 只编码一次，尤其要编码目标中的 `#`。GET 和 DELETE 不带请求体。除了 `names`，查询参数不能重复。布尔值使用 `true` 或 `false`。读取 Skill 时省略 `names` 获取全部，`names=` 获取空集。未绑定 Agent 时读取和部署 Skill 需传 `agent_id`。异步评测收到 202 后按 `Location` 轮询。错误响应使用 `RsiErrorEnvelope`。

旧动作路由已移除。切换时同步升级适配器与调用方，并实际执行一次列表和会话读取。仅验证 `protocol_version: "v1"` 无法区分新旧接口。

## 从第三方会话到演化

1. **发现**。为一个稳定来源分配 `source_id`。内置 Driver 沿用原有类型，外部实现使用 `harness_type: "custom"`。[只读示例](../../examples/trace-adapter/README.md)在 `GET /v1/info` 的可选 `extensions.adapter` 中声明 `version: "1"`、实现标识 `id` 与版本 `implementation_version`。同一实现可以服务多个不同来源。实现标识不用于授权。
2. **回填**。经授权的导入方按页调用 L2 的 `GET /v1/traces` 和 `GET /v1/traces/{session_id}`，再通过 L3 的 `POST /admin/v1/sessions/import` 导入快照。注册来源只建立连接，不自动导入。仅出站来源使用 `POST /v1/traces/push` 和独立的 ingest token。两条路径复用 L3 的 `ingestPush`，相同来源、会话、revision 和摘要的重试不会重复入库。
3. **评测**。外部 Agent 需自行准备执行器和独立评分器。若 L2 声明 `eval.run` 并授权 `eval:run`，接收方可以直接使用 `POST /v1/evaluations` 和 `GET /v1/evaluations/{job_id}`。Harbor 由外部执行器管理。只读会话接入不授予评测权限。
4. **写回**。历史实验已有的受信证明仍须通过来源端校验，并经用户单独授权。回滚使用备份和期望的当前版本。外部结果的人工写回要求 Adapter 声明 `manual-skill/1`，校验人工批准和独立发布授权。

## 客户端与权限

客户端先读取 `GET /console/v1/session` 的作用域、执行方式和算法目录，再结合来源健康检查返回的实时能力、目标描述和实验状态展示操作。显式声明 `skills.pull: false` 的来源可正常在线，此时不返回 `active_skills`。旧实现未声明时仍执行原有探测。仅出站来源显示同步状态。

| 意图 | L3 Console scope | L2 控制 scope（按实际操作） |
| --- | --- | --- |
| 仅跟踪已知运行 | `experiment:observe` | 无 |
| 浏览 | `experiment:read` | `control:read` 或特定目标读取权限 |
| 创建计划及交接 | 加 `experiment:run` | 远端评测另需 `eval:run` |
| 部署 | 加 `skills:deploy_approved` | `skills:write` 或目标写权限 |
| 外部结果人工写回 | 在交接所有者的运行和部署权限上加 `skills:override` | 可发布并可回滚的 Skill 目标 |
| 回滚 | 加 `skills:rollback` | 对应写权限 |

这些是现有权限的组合示例。每层分别校验凭证，界面隐藏按钮不能代替授权。管理来源与人工覆盖门禁是独立权限。只读指不修改来源资产，查询仍可能同步 L3 副本。管理员签发 Console token 时应显式指定 scopes。现有本地 Stack 默认凭证权限较宽，勿将其提供给第三方。只读 SDK 单独绑定回环地址，只接收 `control:read`，不会继承 Stack 的写权限。运行外部代码仍需可信进程环境，HTTP scope 不限制本地代码的文件系统权限。

### 查看实验进度

新交接通过轮次的 `GET /handoff` 或 `GET /report` 读取 `external_report.trial_progress`。训练阶段的 `planned` 随实际上报的候选评测更新。交接不会创建内部 `run_id`。

对于已保存 `run_id` 的历史记录，读取完整流 `GET /console/v1/runs/{run_id}/events` 需要 `experiment:read`。独立观察者可用 `experiment:observe` 读取精简流 `GET /console/v1/runs/{run_id}/progress`，其中不含题号、分数、候选、错误正文或操作人。

完整 Workbench 和 Skill 的 `list`、`show` 仍需 `experiment:read`。完整流 `/events` 和精简流 `/progress` 都支持 `Last-Event-ID`，客户端应忽略 SSE 注释心跳。精简流保留原事件序号，允许跳号。凭证撤销或到期后，下一次推送或心跳关闭连接。

## v1 兼容性

- L2 的 `/v1` 路由、快照和 `targets/1` 保持不变。L3 移除了内部执行入口。旧的启动、阶段运行和恢复命令不能用于外部交接。
- 保留原快照与 Proof 的散列输入。向已签名 Proof 补字段会改变摘要，禁止以回填方式改写历史证明。新增独立扩展不要求重跑历史实验。修改候选注入、评分或关键环境后，应重新检查受影响的对照。
- 契约测试覆盖来源身份、能力缺失、可见性、重复拉取、重启后的 revision、鉴权和写入拒绝。新 Driver 还应验证其声明的每项能力，例如从原生输出恢复最终回答。

## 后续扩展提案（尚未开放）

| 扩展 | 最小契约和信任边界 |
| --- | --- |
| 执行记录 | 以实验、轮次和 run ID 关联独立记录，区分声明、实际观测、历史重建与未知。记录 Harness、Runner、镜像、模型和评分器版本。重建记录不享有原 Proof 的签名保证 |
| 反馈和内部回填 | 用来源、会话、目标、反馈 ID 关联奖励、偏好对或纠正。保留生产、实验、合成、人工来源及 split。导入后继续限制测试集用途 |
| 细粒度授权 | 按项目、Agent、Target 和操作计算授权。预设必须在两层实际生效，降权时不得复用旧的高权限凭证 |
