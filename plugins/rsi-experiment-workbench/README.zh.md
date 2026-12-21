# RSI 实验工作台

[English](README.md)

自包含 PenguinHarness 插件（`@penguinharness/rsi-experiment-workbench`）：内置 **L3 rsi-server** 与 **L2 rsi-adapter**，提供 `penguin rsi` 管理命令、HTTP 栈控制、设置页状态卡片、Agent Skill，以及四阶段 **RSI 实验工作台**（`rsi-experiment`）。

## npm 包内容

- `dist/index.js` — 插件主体（库条目、路由、状态、CLI 绑定）
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — 打包后的栈二进制（`node …/rsi-server-bin.js serve` 等）
- `skills/rsi-workbench/` — 栈与工作台使用说明 Skill
- `workbenches/rsi-experiment/` — 实验 UI（对接 L3 `/console/v1`）
- `ifaces.json` — 生成的贡献清单（**零**运行时 npm 依赖）

## 本机栈

以下示例在 UEP 仓库根目录运行。

```bash
penguin rsi up          # 启动或附着（遵循设置页默认值）
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # 用完后再停止
```

设置 → 插件 → **RSI 实验工作台** 可配置自动启动、驱动、端口、默认 Project，并提供**启动 / 停止 / 刷新**操作。

HTTP（已登录用户）：`/api/rsi-workbench/stack/status`、`POST …/stack/up`、`POST …/stack/down`。

## 工作台连接

1. 启动本机栈（`penguin rsi up` 或工作台内 **启动本机 RSI**）。
2. 工作台从 `workbench-handoff.json`（由 `penguin rsi up` 写入）或 Agent 工作台 state 中已保存的 `l3-config.json` 读取配置 — **凭据仅留在服务端**，iframe 不接触 Token。
3. 非本机 L3 地址须使用 `https://`。

工作台通过 `POST /api/rsi-workbench/stack/heartbeat` 续租，退出时通过 `POST /api/rsi-workbench/stack/release` 释放租约。关闭自动启动后，最后一个客户端释放租约或租约到期时，插件会等待 5 秒再检查。若仍有实验运行，会推迟停栈。

## 选择目标范围

在来源的 Targets 列表中先查看 scope。不同范围可以有同名 Skill。实验、发布和回滚都沿用选中的范围。只有支持该范围且允许实验的在线来源才能为仓库 Skill 创建实验。副本仅供查看，来源不可用时不要切换到同名的默认目标。

Codex 适配器可以公开 `global` 范围的 `$CODEX_HOME/AGENTS.md`。管理员可在适配器上用 `RSI_ADAPTER_CODEX_REPOS='{"demo":{"root":"/srv/demo"}}'` 登记 `repo:demo`。这会让有读取权限的用户看到仓库根目录的 `AGENTS.md`，L3 也会保存拉取的内容。登记前检查文件中的敏感信息。需要管理仓库 Skill 时，在该条配置中添加 `"skills":true`，并准备好未链接的 `.agents/skills` 目录。

`context_memory:AGENTS.md` 仅供查看。工作台不会向它提供实验、发布或回滚操作。宿主提供调用者信息时，工作台仅接受项目所有者本人的界面请求。旧宿主未附带此信息时，须由宿主控制工作台访问。

## 从系统图运行实验

1. 在 **Harness** 选中已连接的来源。在 **Benchmark** 导入题库或选择已有题库。题库至少需要两题，分别用于诊断和盲测。
2. 在 **Targets** 选择 Skill，核对题库、每题运行次数和评测环境，再创建实验。默认环境由服务端选择。
3. 在 **RSI 进化引擎** 运行完整实验或逐阶段执行。运行可能产生模型费用。点击 **暂停运行** 后，等待状态变为 **已暂停**。已完成阶段的结果会保留，点击 **继续** 执行当前阶段。单击轨迹事件可以检查中间结果，选择 **回到当前步骤** 恢复跟随。查看历史事件时实验会继续执行。
4. 在 **验证与交付** 比较诊断集和盲测集的百分制均分，查看回归和凭证。写回需要单独审核。可在 **RSI 进化引擎** 中调整尚未锁定的分组，在 **验证与交付** 中导出证明包或回滚已写回的版本。

**运行记录** 支持按实验和轮次回看。实时事件来自 `/console/v1/runs/:runId/events`，历史事件来自 `/console/v1/experiments/:expId/rounds/:round/timeline`。连接缺少历史接口的旧版 L3 时，工作台会标明历史事件不可用，保留已有的阶段和验证结果。

## 查看会话和提问

- 打开 **Traces**，点击会话行查看整段对话、复制消息或展开工具调用名称。通过目录跳转轮次，窄屏使用下拉框。默认从首个非项目指令、非环境信息的提问开始，可点击 **选为提题轮次** 指定题干。提取题库只使用当前筛选范围内已勾选的会话，导入前可以修改题干和评分标准。
- 在 **Targets** 展开 Skill，按原文顺序浏览 `SKILL.md` 章节和随附文件。选择整个 Skill 或某个可用分块来创建实验。参考文件仅提供只读预览。
- 点击右下角的 **Penguin 助手**，可在本地检查实验准备情况、查看当前所选轮次的进度和分数，或打开降幅最大的三道盲测题查看证据。点击「复制简报」可复制摘要，点击「插入提问」会把摘要追加到草稿。摘要不含题目 ID、会话原文或服务地址。发送后可再次展开简报。
- **Agent** 默认开启。点击输入框上方的模型名，使用 Penguin 的项目模型选择器。切换模型或 Agent 模式会开启新会话，旧消息留在面板里供查阅。模型选择仅用于助手，评测沿用实验环境的配置。关闭 Agent 可仅聊天。
- 可以说「用当前来源的 skill:review 和题库 demo 创建实验，运行完整评测，再分析退步」。助手可查询资源和当前显示轮次、创建并选中实验、执行单阶段或完整评测。创建默认使用严格门禁、每题两次和默认算法。页面最多等待评测两分钟，超时后任务继续在后台运行，可再次询问进度。保持页面打开以继续工具调用。
- Agent 调用工具时，所选模型会收到来源、目标、实验和题库标识、分数及门禁摘要。工作台不自动附带凭据、会话原文、题目内容或原始评测输出。一次提问可能触发多次模型调用及付费评测。写回、强制覆盖或回滚都需要在独立弹窗中确认，覆盖还需填写理由。
- 工作台宽度达到 1160 像素时，助手停靠在右侧，可与系统图或会话记录并排查看。点击助手顶部的展开按钮可切换到宽屏对话。回车发送，Shift + 回车换行，Esc 先退出展开模式，再收起助手。收起面板可保留当前对话，刷新页面会重置面板，宿主仍会保留会话记录。

本插件仅提供 `rsi-experiment`。PenguinHarness 的 `@penguinharness/rsi-workbench` 单独提供 `benchmark`，有独立的安装和数据目录。

## 开发

在仓库根目录运行 `pnpm check`。界面和交互取舍见 [Workbench 设计规范](design.md)。
