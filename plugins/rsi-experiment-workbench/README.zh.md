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

## 在 Penguin 中更新

在工作台侧栏打开 **设置 → 插件与更新**，点 **检查更新**。设置旁的圆点表示 Penguin 发现了新版或 Agent 副本需要核对。点 **在 Penguin 中查看更新** 打开当前 Agent 的插件详情。v0.3.3 及更早的工作台没有这个入口，请从 Penguin 的 **智能体 → 目标 Agent → 插件 → UEP工作台** 进入，核对包名为 `@penguinharness/rsi-experiment-workbench`。

1. **更新服务端插件包**。保存草稿，备份定制，等任务结束。服务端包由同一台机器的项目共享。有可用发行版时，在该机器上由管理员确认 **更新到 v…**。索引未收录或暂不可用时，可稍后重试或用下方 CLI 安装已核验的包。开发链接继续使用本地目录。
2. **核对 Agent 副本**。Penguin 会单独提示需要更新的 Agent。确认覆盖前先备份该 Agent 的工作台和 Skill 修改。仅服务端变动时，副本版本可能已经一致，无需覆盖。
3. **检查生效情况**。关闭旧标签并重新打开工作台，再点 **检查更新**。从 v0.3.3 升级后，Penguin 可能仍在运行无法报告版本的旧模块。若出现提示，等任务结束后重启 Penguin，再检查一次。只有当前连接使用本机 RSI 栈时，才核对它的服务端、适配器和工作台脚本。若仍有提示，在 Penguin 的 UEP 设置中停止并重新启动本地 RSI 栈，然后重新打开浏览器页面。

版本检查只读取状态，不会安装、覆盖或重启。独立浏览器页面不访问 Penguin 插件接口。

## 用 CLI 安装或更新工作台

加载服务端模块可能中断正在运行的任务。先等任务结束并备份本地定制。若使用非默认项目，可在以下各条命令中用 `--project-id 项目ID` 指定项目。

使用 Penguin CLI 0.2.23 时，将 `./uep.tgz` 换成已核验的发布包路径。替换旧版本时，在安装命令后加 `--overwrite`。

```sh
penguin plugin install ./uep.tgz --json
penguin plugin list --json
```

CLI 0.2.22 直接安装较大的 `.tgz` 时可能返回成功却没有上传。将已核验的发布包解压到空目录，进入该目录执行 `penguin plugin install ./package --json`，升级时加 `--overwrite`。

在 `penguin plugin list --json` 返回的 `library` 中核对实际包版本。UEP 含服务端模块，重复上传同一包版本时，即使加了 `--overwrite`，`installed.unchanged` 也会是 `true`，原文件保持不变。

每个 Agent 都有独立的工作台和 Skill 副本。首次安装或确实需要替换副本时（包括使用 `penguin plugin link` 开发时），将 `AGENT_ID` 换成目标 Agent 的 ID，逐个执行以下命令。

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id AGENT_ID --json
```

在返回的 `workbenches` 中核对 `rsi-experiment` 的 `pluginVersion`，它记录的是复制时的包版本。不同插件版本可能沿用同一个工作台日期版本 `version`。确认 `skills` 同时包含 `rsi-workbench` 和 `uep-benchmark-extract` 后，关闭旧标签并重新打开工作台。

## 打开桌面工作台

在 Penguin 中打开 **UEP 工作台**。点击 **在浏览器打开** 可在本机使用独立页面。也可以在项目目录执行 `uep-rsi open --cwd .`。不要分享含一次性票据的链接。

首次打开本机工作台时，先点 **查看本机来源**，核对清单中的驱动及范围。全局来源可包含当前项目之外的内容。要添加本机项目，可点 **选择项目目录**，或在 Penguin 的插件设置中点 **选择本机项目**。设置页会打开系统目录选择器，再在本机浏览器展示新的清单。取消选择不会连接来源。

点 **确认连接全部** 后，工作台会在本机保存连接配置和凭据，连接清单中的来源，并重新核对已连接的来源。点 **暂不连接** 可继续使用工作台。确认连接不会安装 Hook、扫描 Skill 或会话、启动评测或授权写回。清单变化时，请刷新后重新核对。部分来源暂不可用时，先检查相应驱动和目录，再决定是否重试。

Penguin 内的连接确认仅向已授权的本机项目所有者页面开放，需要当前控制台具备 `experiment:read` 和 `sources:manage` 权限。切换到保存的连接、环境变量配置或其他标签页后，不能沿用原页面的待确认清单。旧版宿主无法提供用户身份时，请更新 Penguin，或从本机插件设置打开浏览器页面。

首次进入空白画布时，**新手引导** 会依次框出七个操作位置。点 **下一步** 或按左右方向键浏览，点高亮的可用节点开始操作。浏览不会启动扫描、评测或写回。点 **跳过** 或按 Esc 关闭后，下次不会自动弹出。

从侧栏的 **新手引导** 可继续当前步骤。打开 **用户手册** 可查阅四个阶段，点 **在画布上看** 定位到对应节点，也可以从手册顶部重新演示。窄屏时先展开左上角的侧栏。

如果本机服务尚未连接，在 **新手引导** 或 **连接 Agent** 面板点击 **连接本机工作台**。关闭底部提示后，仍可从画布的 **接入 Agent** 进入该面板。

1. 打开 **选择 Harness**，在已连接的来源中选定本次实验使用的来源。
2. 在连接器步骤检查该来源的 Adapter 和读取权限。
3. 打开 **选择优化目标**，点 **开始扫描**。扫描结束后点 **查看目标**，预览 Skill 并确认备份。
4. 打开 **选择历史会话**，主动扫描或复用已授权快照。预览后只保存所选记录。用于训练需单独授权。保存后才解锁⑤。
5. 打开 **导入 Benchmark**，选择已有题库，或在 **手动导入** 中粘贴公开 GitHub 仓库或子目录链接、选择本地 ZIP 或文件夹。也可以通过 **让 Agent 导入** 复制 Prompt 给 Penguin 做预检。核对题量和划分后确认。Harbor 题库每题提供 `task.toml`、`instruction.md` 和 `rubric.md` 时可用文本评分。缺少评分标准时只能保存草稿。导入不运行仓库脚本。
6. 在 **自进化引擎** 核对目标、模型、算法与预算。点 **生成实验 Prompt**，单独授权启动。用已绑定的 UEP Skill 领取并跟踪。画布显示真实计分进度，详情显示独立测试、单题变化和 Skill 差异。
7. 打开 **应用结果**，核对路径、原版、备份和凭证后确认。原文件已变化会阻止写回。回读成功后画布沿⑦到②回流一次。回滚需要再次确认。

新流程要求独立测试集均分绝对提升严格超过 3 个百分点，允许个别题退步。训练与独立测试须分开，保留已有的非均衡划分。

实验计划提示 **执行器未就绪** 时，按提示检查服务端的评测模型和执行器配置。修复后点击 **已修复，重试**，工作台只会重新读取服务能力和来源状态，启动评测仍需单独确认。

每张画布对应一个实验。当前浏览器按服务、项目和 Agent 保存画布、设置及会话版本和题库的引用。刷新后按引用恢复，打开历史会话时才读取相应快照。改进目标、手改的题目和评分规则、未保存的新题库和候选文本只在当前标签页保留。关闭标签页前请保存需要的题库。刷新不会重新发送提题任务、恢复未提交的证据授权或自动启动评测。

多个标签页可以分别编辑不同画布。若同时更改同一实验的设置，出现冲突提示时，先将当前草稿复制为新画布，再刷新核对。切换 Skill 或其版本后，请重新填写改进目标和候选文本。使用整段会话作为证据时，工作台会核对你确认过的版本。

**复制草稿为新画布** 沿用会话和题库引用，排除实验编号、执行进度及证据授权。移除画布不会删除共享资源或服务端实验。旧快照仍遵守服务端保留策略，过期后需重新选择。其他客户端创建的实验可从右下角点击 **同步到画布**，或从 **运行记录** 打开。只能看到当前连接获准访问的实验。专用项目命令使用独立授权。

### 核对交付结果

先核对轮次和选中的候选。训练集和测试集分别统计退步题，同一组内每题只计一次。写回或回滚超时后，点击 **超时查单** 或 **回滚查单** 只会查询结果。若仍需重试，请重新核对目标并确认。发生版本冲突时，先检查目标文件的外部修改。

点击 **导出 Proof Bundle** 后，请在浏览器下载列表确认。若没有文件，可点击 **重新下载 Proof Bundle**，也可展开 **查看 Proof Bundle JSON** 手动保存。

## 本机栈

以下示例在 UEP 仓库根目录运行。

```bash
penguin rsi up          # 启动或复用本机 L3 工作台服务
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # 用完后再停止
```

设置 → 插件 → **UEP工作台** 可配置自动启动、驱动、端口和默认项目。自动模式发现所有可用的本机来源，指定驱动时仅展示该驱动。自动启动、手动启动和 `penguin rsi up` 都只启动或复用本机 L3 服务。首次确认连接前，L2 适配器未启动是正常状态。已有适配器可继续运行。刷新状态只检查服务和交接文件，不扫描本机会话。

登录后，`GET /api/rsi-workbench/version` 只返回 Penguin 已加载的 `plugin_version`。`GET /api/rsi-workbench/stack/status` 还会检查本机服务，旧进程可能没有 `l3.version` 或 `l2.version`。启动和停止分别使用 `POST …/stack/up` 和 `POST …/stack/down`。这些通用接口不会代替工作台页面确认来源。

## 开发

在仓库根目录运行 `pnpm check`。界面和交互取舍见 [Workbench 设计规范](design.md)。

每次 GitHub Release 会随安装包生成 `manifest.toml`。将它提交到[官方插件索引](https://github.com/Prism-Shadow/penguin-harness-plugins)中清单首行指定的新版本目录。合并并发布索引后，核对 Penguin 返回的包名、版本与 `integrity`。
