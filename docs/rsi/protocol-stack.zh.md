# UEP 独立协议栈

UEP 让不同的 Agent Harness 共享经验采集、候选评测、验证和受控写回流程。最小接入只需要提供一项有用的能力，例如读取会话。本文说明当前实现和兼容性约定。文末单列尚未实现的扩展。

## 组件边界

| 层 | 已有交付物 | 责任 |
| --- | --- | --- |
| Protocol | `@prismshadow/rsi-protocol`、[PRFC-0028](../PRFC-0028-rsi-api.zh.md) | 定义版本化快照、可见性、摘要、错误、目标和证明 |
| Runtime | `rsi-adapter`、`rsi-eval-cell`、`rsi-server`、`rsi-stack` | L2 在来源端执行操作，L3 保存经验、编排实验和签发证明。CLI 负责本地编排 |
| Adapter SDK | `@prismshadow/rsi-adapter/sdk` | 将第三方会话读取函数接入 L2，复用鉴权、可见性过滤、摘要和持久化 revision |

[独立运行指南](standalone-v1.zh.md)不依赖桌面应用。Workbench、CLI 和其他客户端共享 L3 的 `/console/v1`。外部实现也可以直接使用 HTTP，无需安装 SDK。

## 从外部 Harness 启动，随时接入进度

外部 Harness 可以通过提示词或 Skill 调用本地 CLI。一次 `up` 启动或复用两个独立进程，L2 连接来源，L3 负责执行并保存实验状态。Workbench 只需连接同一个 L3，即使中途打开也能查看进度。进程存活只能说明服务在线，实验进度以 L3 的事件为准。

以下提示词适用于已安装 CLI、配置好评测环境并已创建实验的本机。将尖括号内的参数换成已授权的值。示例中的 `codex` 指受评来源，发起命令的 Harness 可以不同。使用源码构建时，可以用 `node packages/rsi-stack/dist/bin.js` 替换 `uep-rsi`。

```text
请在本机运行 UEP 实验 <exp_id> 的第 <round> 轮，只评测，不部署。
用 uep-rsi up --driver codex --no-install-hooks --json 启动或复用服务，
再用 uep-rsi status --driver codex --json 核对连接。沿用已有项目、来源、Agent 和端口参数。
确认 up.ok、status.l2.healthy、status.l3.healthy 和 status.handoff.valid 均为 true。
用本地脚本读取 up 返回的 handoff_file，核对文件中的 l3_url 与 up 返回的本机回环地址一致。
只向该地址发送 Console 凭证，不要打印凭证或将其放入提示词。
先检查权限、实验来源和轮次。已有运行就报告进度，已有结果就汇报结果，不自动重跑。
仅在目标轮次尚未开始且已获授权时启动 auto，返回 exp_id、round 和 run_id。
报告当前阶段、评分和门禁结论。配置不全或来源不符时停止并说明原因。不要覆盖门禁或写回。
```

对应的 Console 请求均以 `/console/v1` 为前缀，使用 Bearer 鉴权。

1. 查看 `GET /session` 和 `GET /experiments/{exp_id}`。未知实验 ID 时先用 `GET /experiments` 列出实验，再从详情的 `experiment.active_run` 获取运行信息。列表摘要不含该字段。
2. 运行方调用 `POST /experiments/{exp_id}/rounds/{round}/stages/auto/run` 获取 `run_id`。观察方只需读取权限，不能因断线而重新提交运行。
3. 用 `GET /runs/{run_id}/events` 订阅 SSE。自动运行期间用 `stage.started` 判断实际阶段。断线重连时，在同一运行上用 `Last-Event-ID` 传最后处理的事件编号。用 `GET /experiments/{exp_id}/rounds/{round}/timeline` 回放整轮。

Workbench 优先使用已保存的连接，其次是环境变量，最后才读取本机的 `workbench-handoff.json`。自定义数据目录或 handoff 路径时，可在 Workbench 进程中设置 `PENGUIN_RSI_HANDOFF_FILE` 指向同一文件。手动断开后不会自动重连。当前界面跟踪选中的实验，外部启动新实验时可能需要手动切换。

默认 handoff 含高权限令牌，勿转发给外部服务。独立观察客户端应使用仅含 `experiment:read` 的 Console 令牌。

上述流程复用内置驱动。第三方只读 Adapter 需要单独启动和注册，不能直接用 `--driver custom` 运行评测。

## 从第三方会话到演化

1. **发现**。为一个稳定来源分配 `source_id`。内置 Driver 沿用原有类型，外部实现使用 `harness_type: "custom"`。[只读示例](../../examples/trace-adapter/README.md)在 `GET /v1/info` 的可选 `extensions.adapter` 中声明 `version: "1"`、实现标识 `id` 与版本 `implementation_version`。同一实现可以服务多个不同来源。实现标识不用于授权。
2. **回填**。经授权的导入方按页调用 L2 的 `POST /v1/traces/list` 和 `POST /v1/traces/pull`，再通过 L3 的 `POST /admin/v1/sessions/import` 导入快照。注册来源只建立连接，不自动导入。仅出站来源使用 `POST /v1/traces/push` 和独立的 ingest token。两条路径与 Harbor 轨迹都复用 L3 的 `ingestPush`，相同来源、会话、revision 和摘要的重试不会重复入库。
3. **评测**。独立检查目标读取、候选注入、执行环境和评分器支持。只读会话接入本身不提供评测。当前 Harbor 路径只支持 Codex Skill 的 `bind_artifact`，由 L3 调度 Docker。L2 的 `eval.run` 是另一条路径。明确标为 `reward_valid: false` 的试次会阻止本轮计分，即使有数值奖励文件。有效的零分仍是零分。
4. **写回**。实验先冻结基线和题目划分，随后在诊断集生成并测试候选，用保留集决定门禁。通过门禁后仍须单独发起部署，由来源端校验证明、当前基线和写入范围。回滚使用备份和期望的当前版本。

## 客户端与权限

客户端先读取 `GET /console/v1/session` 的作用域、算法和阶段列表，再结合来源健康检查返回的实时能力、目标描述和实验状态展示操作。显式声明 `skills.pull: false` 的来源可正常在线，此时不返回 `active_skills`。旧实现未声明时仍执行原有探测。仅出站来源显示同步状态。

| 意图 | L3 Console scope | L2 控制 scope（按实际操作） |
| --- | --- | --- |
| 浏览 | `experiment:read` | `control:read` 或特定目标读取权限 |
| 运行 | 加 `experiment:run` | 远端评测另需 `eval:run` |
| 部署 | 加 `skills:deploy_approved` | `skills:write` 或目标写权限 |
| 回滚 | 加 `skills:rollback` | 对应写权限 |

这些是现有权限的组合示例。每层分别校验凭证，界面隐藏按钮不能代替授权。管理来源与人工覆盖门禁是独立权限。只读指不修改来源资产，查询仍可能同步 L3 副本。管理员签发 Console token 时应显式指定 scopes。现有本地 Stack 默认凭证权限较宽，勿将其提供给第三方。只读 SDK 单独绑定回环地址，只接收 `control:read`，不会继承 Stack 的写权限。运行外部代码仍需可信进程环境，HTTP scope 不限制本地代码的文件系统权限。

## v1 兼容性

- 保留 `/v1` 路由、已有必填字段、`codex_cell`、`targets/1`、旧算法选择和默认执行路径。忽略不理解的可选扩展，依赖扩展的操作在缺失或版本不兼容时应拒绝。
- 保留原快照与 Proof 的散列输入。向已签名 Proof 补字段会改变摘要，禁止以回填方式改写历史证明。新增独立扩展不要求重跑历史实验。修改候选注入、评分或关键环境后，应重新检查受影响的对照。
- 契约测试覆盖来源身份、能力缺失、可见性、重复拉取、重启后的 revision、鉴权和写入拒绝。新 Driver 还应验证其声明的每项能力，例如从原生输出恢复最终回答。

## 后续扩展提案（尚未开放）

| 扩展 | 最小契约和信任边界 |
| --- | --- |
| 执行记录 | 以实验、轮次和 run ID 关联独立记录，区分声明、实际观测、历史重建与未知。记录 Harness、Runner、镜像、模型和评分器版本。重建记录不享有原 Proof 的签名保证 |
| 反馈和内部回填 | 用来源、会话、目标、反馈 ID 关联奖励、偏好对或纠正。保留生产、实验、合成、人工来源及 split。导入后继续限制保留集用途 |
| 外部优化器 | 输入限于获准的诊断证据和反馈，输出为候选或资产引用。RLHF 训练由外部系统完成。现有实验模块可接触数据库及密钥，仅供可信运维代码使用 |
| 细粒度授权 | 按项目、Agent、Target 和操作计算授权。预设必须在两层实际生效，降权时不得复用旧的高权限凭证 |
