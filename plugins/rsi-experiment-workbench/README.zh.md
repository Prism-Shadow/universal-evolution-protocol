# UEP工作台

[English](README.md)

自包含 PenguinHarness 插件（`@penguinharness/rsi-experiment-workbench`）：内置 **L3 rsi-server** 与 **L2 rsi-adapter**，提供 `penguin rsi` 管理命令、HTTP 栈控制、设置页状态卡片、Agent Skill，以及四阶段 **UEP工作台**（`rsi-experiment`）。

## npm 包内容

- `dist/index.js` — 插件主体（库条目、路由、状态、CLI 绑定）
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — 打包后的栈二进制（`node …/rsi-server-bin.js serve` 等）
- `dist/uep-rsi.js` 及 `workbench/` — 项目命令和同一界面的浏览器入口
- `skills/rsi-workbench/` — 栈与工作台使用说明 Skill
- `workbenches/rsi-experiment/` — 实验 UI（对接 L3 `/console/v1`）
- `ifaces.json` — 生成的贡献清单（**零**运行时 npm 依赖）

## 在 Penguin 中接入本机项目

在 **UEP工作台 → 本机项目** 点击 **选择本机项目目录**，用系统目录选择器授权。点击项目下的 Codex、Claude Code 或 OpenCode 即可查看对应来源的 Skill 和会话。取消选择不会新增授权。

### 使用旧版接入码

1. 在 **本机项目 → 使用接入码连接（兼容模式）** 复制命令，在目标目录执行。插件内置 Node.js 24+ 使用的项目命令。已有新版 UEP CLI 时也可以执行 `uep-rsi project open --penguin`。只查看进度和分数时添加 `--read-only`。
2. 将 90 秒内有效的一次性接入码粘贴回同一台机器上的工作台。接入码只交给请求人，不写进日志、工单或报告。连接绑定到兑换它的页面，最长一小时。断开、刷新页面或项目服务重启后需重新接入。
3. 按相对路径选择 Skill 和参考片段，核对题集、执行环境及预算。打开项目和预览计划均不会启动评测。可在 **运行记录** 中按目录查看、暂停或继续同一条记录。恢复前会重新核对版本和预算，结果未确认的调用不会重发。
4. 如需导入已有题集，在目标目录将命令末尾的 `project open --penguin` 改为 `project import --dir 题集目录`，回到工作台刷新。项目进度、记录和回滚由本机项目服务保存。CLI、Penguin 和可选的浏览器入口使用相同实验编号。断开连接不会取消任务。

项目接入独立于系统图选中的服务。工作台通过本机回环连接已授权的项目，使用接入目录和权限。接入时不向远程 L3 同步项目会话、Skill 或项目凭据。只有当前工作树和 Codex 主目录相同的调用才共享实例。详见[项目操作指南](../../docs/rsi/project-workbench.zh.md)。

## 本机栈

以下示例在 UEP 仓库根目录运行。

```bash
penguin rsi up          # 启动或附着（遵循设置页默认值）
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # 用完后再停止
```

设置 → 插件 → **UEP工作台** 可配置自动启动、驱动、端口、默认 Project，并提供**启动 / 停止 / 刷新**操作。

HTTP（已登录用户）：`/api/rsi-workbench/stack/status`、`POST …/stack/up`、`POST …/stack/down`。

## 工作台连接

1. 启动本机栈（`penguin rsi up` 或工作台内 **启动本机 RSI**）。
2. 工作台从 `workbench-handoff.json`（由 `penguin rsi up` 写入）或 Agent 工作台 state 中已保存的 `l3-config.json` 读取配置 — **凭据仅留在服务端**，iframe 不接触 Token。
3. 非本机 L3 地址须使用 `https://`。

工作台通过 `POST /api/rsi-workbench/stack/heartbeat` 续租，退出时通过 `POST /api/rsi-workbench/stack/release` 释放租约。开启自动启动时，插件会保持本机栈运行。关闭自动启动后，最后一个客户端释放租约或租约到期时，L3 会等待 5 秒再停止托管栈。若仍有实验运行，会推迟停栈。

## 选择目标范围

在来源的 Targets 列表中先查看 scope。不同范围可以有同名 Skill。实验、发布和回滚都沿用选中的范围。只有支持该范围且允许实验的在线来源才能为仓库 Skill 创建实验。副本仅供查看，来源不可用时不要切换到同名的默认目标。

Codex 适配器可以公开 `global` 范围的 `$CODEX_HOME/AGENTS.md`。管理员可在适配器上用 `RSI_ADAPTER_CODEX_REPOS='{"demo":{"root":"/srv/demo"}}'` 登记 `repo:demo`。这会让有读取权限的用户看到仓库根目录的 `AGENTS.md`，L3 也会保存拉取的内容。登记前检查文件中的敏感信息。需要管理仓库 Skill 时，在该条配置中添加 `"skills":true`，并准备好未链接的 `.agents/skills` 目录。

`context_memory:AGENTS.md` 仅供查看。工作台不会向它提供实验、发布或回滚操作。宿主提供调用者信息时，工作台仅接受项目所有者本人的界面请求。旧宿主未附带此信息时，须由宿主控制工作台访问。

## 从系统图运行实验

1. 在 **Harness** 选中已连接的来源。在 **Benchmark** 导入题库或选择已有题库。题库至少需要两题，分别用于训练集和测试集。
2. 在 **Targets** 选择 Skill，核对题库、优化算法（兼容的完整 Skill 默认推荐 SkillOpt，也可手动改选 UEPOpt、GEPA、Reflexion 等可用算法）、每题运行次数和评测环境，再创建实验。默认环境由服务端选择。
3. 新版服务的完整 Skill 默认使用 **自动验证与纠错**。在 **RSI 进化引擎 → 核对验证计划** 检查训练集与测试集分组、优化器、重复次数、纠错预留和额外模型重试上限。确认后才会启动，执行可能产生费用。诊断可能仅保留归因，也可能产生 V1 和一次 V2 纠错。固定复验使用粘贴的完整候选，不生成新版本。只观测和固定复验均不写回。旧服务、Skill 分块和其他目标保留手动分阶段流程。
4. 在 **验证与交付** 比较训练集和测试集的百分制均分，查看回归和凭证。写回需要单独审核。可在 **RSI 进化引擎** 中调整尚未锁定的分组，在 **验证与交付** 中导出证明包或回滚已写回的版本。

**验证报告** 位于运行轨迹和验证与交付页。总览只对完整配对题统计提升与退化，逐题对照列出每次得分、样本方差与标准差。诊断与纠错展示反馈、归因、修复依据和重试。资源用量区分答题、评分、诊断与生成及缓存拆分。版本与交付列出文件变化和凭证状态。缺失数据保留为未知。历史轮次使用已保存的分数，不补造明细或重新评测。

**运行记录** 支持按实验和轮次回看。实时事件来自 `/console/v1/runs/:runId/events`，历史事件来自 `/console/v1/experiments/:expId/rounds/:round/timeline`。连接缺少历史接口的旧版 L3 时，工作台会标明历史事件不可用，保留已有的阶段和验证结果。

## 查看会话和提问

- 打开 **Traces**，点击会话行查看整段对话、复制消息或展开工具调用名称。通过目录跳转轮次，窄屏使用下拉框。默认从首个非项目指令、非环境信息的提问开始，可点击 **选为提题轮次** 指定题干。提取题库只使用当前筛选范围内已勾选的会话，导入前可以修改题干和评分标准。
- 在 **Targets** 展开 Skill，按原文顺序浏览 `SKILL.md` 章节和随附文件。选择整个 Skill 或某个可用分块来创建实验。参考文件仅提供只读预览。
- 点击右下角的 **Penguin 助手**，可在本地检查实验准备情况、查看当前所选轮次的进度和分数，或打开降幅最大的三道测试集题目查看证据。点击「复制简报」可复制摘要，点击「插入提问」会把摘要追加到草稿。摘要不含题目 ID、会话原文或服务地址。发送后可再次展开简报。
- **Agent** 默认开启。点击输入框上方的模型名，使用 Penguin 的项目模型选择器。切换模型或 Agent 模式会开启新会话，旧消息留在面板里供查阅。模型选择仅用于助手，评测沿用实验环境的配置。关闭 Agent 可仅聊天。
- 助手可查询资源和轮次、创建并选中实验。自动验证需要用户在工作台核对并确认计划，助手不能代为确认。手动模式支持单阶段和完整评测，页面最多等待两分钟。超时后可再次询问进度。
- Agent 调用工具时，所选模型会收到来源、目标、实验和题库标识、分数及门禁摘要。工作台不自动附带凭据、会话原文、题目内容或原始评测输出。一次提问可能触发多次模型调用及付费评测。写回、强制覆盖或回滚都需要在独立弹窗中确认，覆盖还需填写理由。
- 工作台宽度达到 1160 像素时，助手停靠在右侧，可与系统图或会话记录并排查看。点击助手顶部的展开按钮可切换到宽屏对话。回车发送，Shift + 回车换行，Esc 先退出展开模式，再收起助手。收起面板可保留当前对话，刷新页面会重置面板，宿主仍会保留会话记录。

本插件仅提供 `rsi-experiment`。PenguinHarness 的 `@penguinharness/rsi-workbench` 单独提供 `benchmark`，有独立的安装和数据目录。

## 开发

在仓库根目录运行 `pnpm check`。界面和交互取舍见 [Workbench 设计规范](design.md)。
