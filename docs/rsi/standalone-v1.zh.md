# RSI API v1 独立运行指南

本指南面向直接运行 UEP 或对接 L2/L3 的开发者。无需安装 PenguinHarness，也无需启动任何工作台。以下命令在仓库根目录执行，使用 Node.js 24 和 pnpm 9.15.0。

## 构建与验证

```bash
pnpm install --frozen-lockfile
pnpm --filter '@prismshadow/rsi-stack...' build
pnpm --filter '@prismshadow/rsi-stack...' typecheck
pnpm --filter '@prismshadow/rsi-stack...' test
pnpm bench:check
pnpm standalone:check
```

过滤器选中协议库、评测单元、L2、L3 和编排器。最后一条命令将这五个包分别打包，安装到仓库外的临时目录，检查真实服务的路由鉴权、公开题库导入、重启后读取和停止。安装第三方依赖可能用到网络。检查使用临时用户目录和磁盘读取驱动，不调用真实模型。

## 第一次启动

```bash
node packages/rsi-stack/dist/bin.js up --driver penguin --no-install-hooks --json
node packages/rsi-stack/dist/bin.js status --driver penguin --json
node packages/rsi-stack/dist/bin.js benchmark import benchmarks/public/demo-codex-skill --json
node packages/rsi-stack/dist/bin.js down --driver penguin --json
```

这里选用内置的 Penguin 磁盘读取驱动以验证服务和题库，无宿主数据时不会产生真实会话。Penguin 的 `eval.run` 取决于 L2 的 Docker 隔离环境和评测镜像，启动前请通过来源发现确认实际能力。已安装独立 CLI 时可用 `uep-rsi` 替代 `node packages/rsi-stack/dist/bin.js`。

自定义端口、数据目录、来源、项目或 Agent 时，在 up、status 和 down 中沿用同一组参数。使用自定义 L3 数据目录时，导入命令也要通过 `--handoff-file` 指向该目录的 `workbench-handoff.json`。该文件由独立 CLI 使用，内含令牌，不要提交到版本库。

## 进程与接口

| 服务 | 默认地址 | 凭据和用途 |
| --- | --- | --- |
| L2 Adapter | http://127.0.0.1:7374/v1 | control 令牌，发现、会话读取、资产操作、Hook、评测 |
| L3 Receiver | http://127.0.0.1:7373/v1/traces/push | 来源 ingest 令牌，提交快照与增量 |
| L3 Console | http://127.0.0.1:7373/console/v1 | 按项目授权的 console 令牌，管理题库与实验 |
| L3 Admin | http://127.0.0.1:7373/admin/v1 | 管理令牌，注册来源和签发凭据 |

[HTTP 操作表](../../packages/rsi-protocol/http-v1.json) 随 `@prismshadow/rsi-protocol/http-v1.json` 发布。表中包含 15 个 Adapter 操作和 1 个 Receiver 操作。路径中的花括号表示参数。any_scope 中任一权限即可满足该操作的范围检查，实际执行仍取决于来源能力和业务前置条件。管理接口与 Console 属于 L3 服务接口，未纳入此表。

两个进程均提供 `GET /healthz`。独立 CLI 还会通过持有 control:read 的 `GET /v1/info` 核对协议版本、来源、驱动以及 `extensions.binding` 中的项目和 Agent。未指定 Agent 时，本地编排器传给 L2 的默认值为 `default_agent`。已有进程不会因新调用者指定不同父 PID 而被重新绑定。版本升级前，请先用原版本 CLI 停止旧服务。缺少绑定扩展的活动 Adapter 无法通过新版编排器的身份核验。

## 评测与兼容性

- 官方题库清单按原字节保存。导入时刻记录在 `.rsi/import.json`。运行次数下限在读取时生效。旧题库不会自动改写或重算历史证明。若已有旧版导入结果被实验引用，可在隔离实例中对照新旧摘要。
- 留出评测沿用提案时冻结的 Skill 基线，包括当时不存在的情况。参考驱动核对执行器返回的 Skill 摘要或 Target 绑定摘要。Harbor 驱动要求成功退出、有效奖励、完成标记和包含 Agent 步骤的轨迹。真实零分有效。
- 重跑上游阶段会撤销下游结果的当前有效性。旧候选保存在实验状态的 superseded 中。已部署轮次须另开一轮。新候选必须重新评测，才能导出当前证明或申请覆盖。
- L3 对新签发的 Skill 和 Target 证明执行更严格的检查。空题集、覆盖不完整和两侧观测不对称均阻止签发，人工覆盖也适用。已有 v1 证明的序列化及验签规则保持不变。

更多参数见 [CLI 参考](./cli.md)。[PRFC-0028](../PRFC-0028-rsi-api.zh.md) 保留原提案的历史路由表，独立部署请使用上面的 /v1 绑定。
