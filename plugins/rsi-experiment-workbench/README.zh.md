# UEP工作台

[English](README.md)

PenguinHarness 插件 `@penguinharness/rsi-experiment-workbench` 内置 **L3 rsi-server** 与 **L2 rsi-adapter**，提供 `penguin rsi` 管理命令、HTTP 栈控制、设置页状态卡片、两份 Agent Skill，以及四阶段 **UEP工作台**（`rsi-experiment`）。

## npm 包内容

- `dist/index.js` — 插件主体（库条目、路由、状态、CLI 绑定）
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — 打包后的栈二进制（`node …/rsi-server-bin.js serve` 等）
- `dist/uep-rsi.js` 及 `workbench/` — 项目命令和同一界面的浏览器入口
- `skills/rsi-workbench/` — 栈与工作台使用说明 Skill
- `skills/uep-benchmark-extract/` — 从已授权会话提取评测题目的 Skill
- `workbenches/rsi-experiment/` — 实验 UI（对接 L3 `/console/v1`）
- `ifaces.json` — 生成的贡献清单（**零**运行时 npm 依赖）

## 用 CLI 安装或更新工作台

加载服务端模块可能中断正在运行的任务。先等任务结束并备份本地定制。若使用非默认项目，可在以下各条命令中用 `--project-id 项目ID` 指定项目。

使用 Penguin CLI 0.2.23 时，将 `./uep.tgz` 换成已核验的发布包路径。替换旧版本时，在安装命令后加 `--overwrite`。

```sh
penguin plugin install ./uep.tgz --json
penguin plugin list --json
```

CLI 0.2.22 直接安装较大的 `.tgz` 时可能返回成功却没有上传。将已核验的发布包解压到空目录，进入该目录执行 `penguin plugin install ./package --json`，升级时加 `--overwrite`。

在 `penguin plugin list --json` 返回的 `library` 中核对实际包版本。UEP 含服务端模块，重复上传同一包版本时，即使加了 `--overwrite`，`installed.unchanged` 也会是 `true`，原文件保持不变。

每个 Agent 都有独立的工作台和 Skill 副本。更新服务端插件库后（包括使用 `penguin plugin link` 开发时），将 `AGENT_ID` 换成目标 Agent 的 ID，逐个执行以下命令。

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id AGENT_ID --json
```

在返回的 `workbenches` 中核对 `rsi-experiment` 的 `pluginVersion`。不同插件版本可能沿用同一个工作台日期版本 `version`。确认 `skills` 同时包含 `rsi-workbench` 和 `uep-benchmark-extract` 后，关闭旧标签并重新打开工作台。桌面入口加载 `desktop.js` 和 `desktop.css`。

浏览器页面由正在运行的本机 RSI 服务提供。如果顶栏提示仍在使用旧版工作台，先等实验结束，再到 Penguin 的 UEP 工作台设置中停止并重新启动本地 RSI 栈。关闭旧页面，从顶栏重新打开。刷新旧链接不会更换服务版本。

## 打开桌面工作台

在 Penguin 中打开 **UEP 工作台**。点击 **在浏览器打开** 可切换到独立页面。外部 Agent 也可以在项目目录执行 `uep-rsi open --cwd .`。不要分享含一次性票据的链接。

首次进入空白画布时，**新手引导** 会依次框出六个操作位置。点 **下一步** 或按左右方向键浏览，点高亮的可用节点开始操作。浏览不会启动扫描、评测或写回。点 **跳过** 或按 Esc 关闭后，下次不会自动弹出。

从侧栏的 **新手引导** 可继续当前步骤。打开 **用户手册** 可查阅四个阶段，点 **在画布上看** 定位到对应节点，也可以从手册顶部重新演示。窄屏时先展开左上角的侧栏。

如果本机服务尚未连接，在 **新手引导** 或 **连接 Agent** 面板点击 **连接本机工作台**。关闭底部提示后，仍可从画布的 **接入 Agent** 进入该面板。

1. 点击 **启动扫描**。工作台自动检查本机已授权的 Codex、Penguin、Claude Code、OpenCode 来源，同步全局目录中的完整 Skill，跳过未变化的版本。在 **选择优化对象** 中，点击名称可选整个 Skill，展开右侧的分段可单选正文或某一节。可选范围由连接器提供。同一版本内切换分段会保留已导入的会话和题库。项目目录只在「其他已授权来源」中手动读取。
2. 点击 **扫描会话**，勾选 1–32 条历史会话后点击 **让 Penguin 提题**，或点击 **导入所选会话** 手动预览并改选用户任务。核对题目和评分规则后，点击 **生成测试题库**。工作台按规则去重并划分训练集与测试集，保存成功后自动绑定。完整会话默认不作为模型证据，只有主动勾选引用的训练会话才会参与归因。请在提交前检查敏感信息。
3. 打开 **自进化引擎**，在实验计划页核对优化范围、算法、训练集、测试集和评测上限。只有点击开始才会启动评测并可能产生费用。运行时可在进度与验证结果间切换，点击 **返回画布** 或按 Esc 可回到原视图。
4. 在验证与应用中核对测试结果、退步题和差异。验证通过不代表已经修改文件。写回与回滚都需要单独确认；任意步骤报错可点击 **让 Penguin 协助排查**。

手工新建题库时，训练集和测试集各需至少一道题，题数最多相差一道。若题干重复，保存按钮上方会标出冲突的组别和题号。

实验计划提示 **执行器未就绪** 时，按提示检查服务端的评测模型和执行器配置。修复后点击 **已修复，重试**，工作台只会重新读取服务能力和来源状态，启动评测仍需单独确认。

刷新后从服务端恢复实验。画布名称和视角只保存在当前浏览器，未提交的草稿不会跨刷新保存。浏览权限不代表当前环境已配置评测运行器。专用项目命令的授权与普通桌面入口分开。

### 核对交付结果

先核对轮次和选中的候选。训练集和测试集分别统计退步题，同一组内每题只计一次。写回或回滚超时后，点击 **超时查单** 或 **回滚查单** 只会查询结果。若仍需重试，请重新核对目标并确认。发生版本冲突时，先检查目标文件的外部修改。

点击 **导出 Proof Bundle** 后，请在浏览器下载列表确认。若没有文件，可点击 **重新下载 Proof Bundle**，也可展开 **查看 Proof Bundle JSON** 手动保存。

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

## 开发

在仓库根目录运行 `pnpm check`。界面和交互取舍见 [Workbench 设计规范](design.md)。
