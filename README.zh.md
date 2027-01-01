# Universal Evolution Protocol（RSI API）

[English](README.md)

**UEP** 是面向不同 Agent Harness 的演化协议栈。独立服务通过 `/v1` 提供 RSI API，内置 Codex CLI、Penguin、OpenCode、Claude Code 和 Pi 五种来源驱动，也可通过只读 Adapter SDK 接入第三方会话。运行时用训练集生成并评测候选，再用测试集决定是否通过门禁。写回需要单独授权。

- [UEP 独立协议栈与兼容性](docs/rsi/protocol-stack.zh.md) · [第三方只读 Adapter 示例](examples/trace-adapter/) · [UEP Skill](skills/uep/SKILL.md) · [本机项目看板](docs/rsi/project-workbench.zh.md)
- **协议规范**：[PRFC-0028：RSI API（中文版）](docs/PRFC-0028-rsi-api.zh.md) · [PRFC-0028: RSI API (English)](docs/PRFC-0028-rsi-api.md)
- **API 参考**：[RSI API v1（中文）](docs/rsi/rsi-api.zh.md) · [RSI API v1 (English)](docs/rsi/rsi-api.md)
- **交互式协议展示页**：[https://prism-shadow.github.io/universal-evolution-protocol/](https://prism-shadow.github.io/universal-evolution-protocol/)（源码位于 [`landing/`](landing/)）
- **相关生态**：[PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) · [AMSP](https://penguin.ooo/amsp)
- **实现参考**：[独立 Codex CLI Adapter](examples/codex-cli-adapter/)包含可运行的契约检查和与 PRFC 的接口差异说明。
- **CLI 参考**：[docs/rsi/cli.md](docs/rsi/cli.md)

---

## 为什么需要 RSI API

让模型直接修改自己的 `SKILL.md` 并不难，难的是**证明改完之后确实更好、且没有在其他场景引入回归**。RSI API 将这一过程固化为「三层架构、六步闭环」：

1. **L1 外部 Harness**：照常运行，观察型 Hook 保持空 `stdout`、`exit 0`，主流程零阻塞。
2. **L2 薄 Adapter 边界**：在来源机上暴露 `/v1` 契约，将原生日志或 RPC 流归一化为版本化 `SessionSnapshot`，维护断网本地持久队列、单调分配 `revision`，并在写回 Skill 前执行 8 步确定性 `VerificationProof` 校验。
3. **L3 协议服务**保存快照、绑定实验输入，提供[外部交接和结果接口](docs/rsi/external-handoff.zh.md)。由外部 Agent 执行所选算法，调度 Student、分析轨迹、产生并选定版本、组织测试。外部成绩用于审阅，不自动签发写回凭证。

### 五条架构不变量

1. **观察型采集永不阻塞**：观察型 Hook 绝不阻塞外部对话轮次，也不因平台离线而影响宿主会话。
2. **单一写者分配与版本仲裁**：`traces.pull` 内部导入与 `traces.push` 共用同一合并路径，按单调 `revision` 与双摘要（`content_sha256`、`metadata_sha256`）仲裁，旧版永不覆写新版。
3. **缺口显式表达而不造假**：五域四态可见性（`available` / `partial` / `unavailable` / `unknown`）；`unknown` 与 `unavailable` 必须省略业务字段并附 `Gap`，严禁派生为 `0` 或 `[]`。
4. **先验后写的原子写回与可回滚**：`skills.push` 强制执行 8 步 `VerificationProof` 校验、`base_hashes` 乐观锁、暂存目录备份与原子 `rename` 替换，并支持 `skills.rollback` 一键原子恢复。
5. **评测隔离与评分细则防泄题**：Benchmark 私有测试用例与评分细则严禁经由 `RsiError`、`repair_hint` 或 `details` 回流给优化或修复 Agent。

## 仓库结构

```text
.
├── packages/
│   ├── rsi-protocol/           # @prismshadow/rsi-protocol — 类型、JCS 哈希、Proof 校验
│   ├── rsi-eval-cell/          # @prismshadow/rsi-eval-cell — Docker codex exec 隔离评测
│   ├── rsi-server/             # @prismshadow/rsi-server — L3 平台（默认 :7373）
│   ├── rsi-adapter/            # @prismshadow/rsi-adapter — L2 多驱动 Adapter（默认 :7374）
│   └── rsi-stack/              # @prismshadow/rsi-stack — 本地编排 + uep-rsi CLI
├── plugins/
│   └── rsi-experiment-workbench/ # @penguinharness/rsi-experiment-workbench — 插件与 penguin rsi
├── benchmarks/
│   ├── public/                 # 公开基准（如 demo-codex-skill）
│   └── catalog.json
├── docker/
│   └── rsi-codex-cell/         # eval.run 使用的 Codex 评测镜像
├── docs/
│   ├── PRFC-0028-rsi-api*.md
│   └── rsi/                    # 架构与 CLI 文档
├── examples/
│   ├── codex-cli-adapter/      # 零依赖 M2 参考实现
│   └── trace-adapter/          # 第三方只读会话 Adapter
├── skills/uep/                 # 外部 Harness 使用的 Skill 和脚本
├── landing/                    # 交互式协议展示页（GitHub Pages）
└── .github/workflows/
    ├── ci.yml
    ├── deploy-pages.yml
    ├── examples-ci.yml
    └── release-plugin.yml
```

## 快速开始

**环境**：Node.js `>= 24`（已在 24 验证）、[pnpm](https://pnpm.io) `9.15.0`。

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 从当前项目改进一份 Skill

在 Penguin 的 **UEP 工作台设置** 中点击 **选择本机项目**。核对本机全局与项目来源，点击 **确认连接全部**。回到画布后，再选择本次使用的来源、检查连接和扫描 Skill。使用已构建的仓库时，可运行 `node skills/uep/scripts/uep.mjs project open --cwd /path/to/project` 获取浏览器链接。只读查看专用 Codex 项目时加 `--read-only`。打开和预览均不会启动评测。详见[项目操作指南](docs/rsi/project-workbench.zh.md)。

### 1. PenguinHarness（UEP工作台）

在 PenguinHarness App Center 安装 `@penguinharness/rsi-experiment-workbench`（开发期可 `penguin plugin link` 指向 `plugins/rsi-experiment-workbench`）。

打开工作台，在原画布上逐步确认来源、连接器、Skill 备份和历史会话。点 **导入 Benchmark**，粘贴 GitHub 链接、选择本地文件或复用已有题库。第⑥步核对模型与预算，生成 Prompt 并授权 Agent 启动。独立测试通过后再决定是否应用结果。可用[合成办公示例](examples/harbor-office)检查导入流程。

详见[工作台操作指南](plugins/rsi-experiment-workbench/README.zh.md)和 [CLI 参数](docs/rsi/cli.md)。

### 2. 独立运行（无需 Penguin 主服务）

在已构建的仓库运行 `node skills/uep/scripts/uep.mjs panel`，面板默认发现本机的全局来源，包括 Codex、Claude Code、OpenCode、Pi 和 Penguin。使用 `project open` 可同时发现项目来源。先核对清单中的全局与项目范围，再点 **确认连接全部**。选 **暂不连接** 仍可使用工作台，之后可点 **查看本机来源**。指定专用 Codex 来源可加 `--codex-home /绝对路径`。连接后仍需分别确认扫描、备份、评测和写回。

构建后可双击 `packages/rsi-stack/UEP Workbench.command`（macOS）或 `UEP Workbench.cmd`（Windows）。也可以在 Penguin 设置中点击 **在浏览器中打开工作台**。独立页面不加载 Penguin 助手。浏览器链接包含一次性凭据，不要分享。详见[选择项目与设置并发](docs/rsi/project-workbench.zh.md)。

[早期独立运行指南（归档）](docs/rsi/archive/standalone-v1.zh.md)包含五个包的独立构建、路由权限、升级和验证步骤。

```bash
pnpm --filter '@prismshadow/rsi-stack...' build
node packages/rsi-stack/dist/bin.js open --choose --concurrency 2
node packages/rsi-stack/dist/bin.js status
```

栈就绪后可执行 `node packages/rsi-stack/dist/bin.js benchmark import benchmarks/public/demo-codex-skill`。在终端运行 `uep-rsi up` 先显示本机来源。核对后，在同一条命令末尾添加 `--confirm-sources <本次清单版本>`，连接全部列出的来源。外部 Harness 可通过 `node skills/uep/scripts/uep.mjs list` 查看本机实验。脚本需要 Node.js 24。显式启动单一驱动时，`--no-install-hooks` 仍允许本机会话同步。

## 工作区包

| 路径 | npm 包名 | 职责 |
| --- | --- | --- |
| `packages/rsi-protocol` | `@prismshadow/rsi-protocol` | 协议类型、RFC 8785 JCS、域分离哈希、8 步 Proof 验证 |
| `packages/rsi-eval-cell` | `@prismshadow/rsi-eval-cell` | Docker `codex exec` 评测 cell 共享逻辑 |
| `packages/rsi-server` | `@prismshadow/rsi-server` | L3 `rsi-server`，`/v1/traces/push`、`/admin/v1/*`、`/console/v1/*` |
| `packages/rsi-adapter` | `@prismshadow/rsi-adapter` | L2 Adapter，Codex、Claude Code、OpenCode、Pi 与 Penguin 驱动，Skill 写回引擎 |
| `packages/rsi-stack` | `@prismshadow/rsi-stack` | `uep-rsi` CLI：`up` / `status` / `down` / `benchmark import` |
| `plugins/rsi-experiment-workbench` | `@penguinharness/rsi-experiment-workbench` | PenguinHarness 插件、`penguin rsi`、工作台 UI |

## 公开基准

官方目录位于 `benchmarks/public/<benchmark_id>/`。本仓库仅收录开放 rubric；私有测试集 勿提交进 git。

```bash
pnpm bench:check
```

栈启动后导入示例：

```bash
node packages/rsi-stack/dist/bin.js benchmark import benchmarks/public/demo-codex-skill
```

详见 [benchmarks/README.md](benchmarks/README.md)。

## Docker 评测 cell

隔离 Codex 评测使用 [`docker/rsi-codex-cell/`](docker/rsi-codex-cell/) 中的镜像。在仓库根目录构建：

```bash
sh docker/rsi-codex-cell/build.sh
```

L2 的 `eval.run` 取决于驱动探测到的评测后端。Codex 默认使用上述镜像，可用 `RSI_EVAL_IMAGE` 覆盖。Penguin 使用独立的 `hiyouga/penguinharness:latest` 镜像，可用 `RSI_PENGUIN_EVAL_IMAGE` 覆盖。Penguin 缺少隔离环境时不会回退到宿主机执行。

外部 Agent 通过独立执行器调度 Harbor 任务。子集导入见 [CLI 指南](docs/rsi/cli.md#harbor-subsets)。

使用本机登录和同版本 Codex CLI 进行隔离评测、评分和提案，请参阅[原生 Codex 驱动](docker/rsi-codex-cell/README.md)。

## 开发检查

快速检查 `pnpm check:fast`，完整检查 `pnpm check`，评测 `pnpm eval:context --help`。

## 落地页本地开发

环境要求与 monorepo 相同（Node 24、pnpm 9.x）。

```bash
cd landing
pnpm install --frozen-lockfile --ignore-workspace
pnpm dev        # http://localhost:7366
pnpm typecheck
pnpm test
pnpm build
```

GitHub Pages 由 [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) 部署。

## 路线图

- **M0 · 规范定稿与展示页（已完成）**：PRFC-0028 v1、JCS 测试向量与交互式 landing。
- **M1 · 独立 L3/L2 运行时（已完成）**：`rsi-protocol`、`rsi-server`、`rsi-adapter`（Penguin 驱动）及一致性测试。
- **M2 · Codex 驱动与评测 cell（已完成）**：Codex L2 驱动、Docker cell、Hook 与队列路径；历史独立参考见 [examples/codex-cli-adapter/](examples/codex-cli-adapter/)。
- **M3 · 实验工作台插件（已交付）**：UEP工作台提供会话提题、Skill 分块选择、实验控制、实时进度和按轮回放。

参阅[当前协议栈与兼容性](docs/rsi/protocol-stack.zh.md)及[早期独立进程设计（归档）](docs/rsi/archive/rsi-api-standalone-design.md)。

## 开源协议

基于 [Apache License 2.0](LICENSE) 开源。
