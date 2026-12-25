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

## 更新已安装的工作台

`penguin plugin link` 更新服务器插件库。Agent 使用独立的工作台副本。确认没有运行中的任务、已备份本地定制后，在使用该工作台的 Agent 上同步新版，并关闭旧标签重新打开。

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id <agent-id>
```

新版入口加载 `desktop.js` 和 `desktop.css`。插件库显示 running 不能证明 Agent 已更新。

## 打开桌面工作台

在 Penguin 中打开 **UEP 工作台**，点击 Agent 节点，选择已授权的来源或使用系统目录选择器。点击 **在浏览器打开** 可切换到独立页面。外部 Agent 也可以在项目目录执行 `uep-rsi open --cwd .`。不要分享含一次性票据的链接。

1. 选择 Codex 或 Claude Code，扫描已授权的 Skill。核对作用域和版本后，只导入选中的完整 Skill。
2. 选择已有题库，或在历史会话中选择用户问题、填写评分规则，另选独立测试题。提题不会自动将会话作为归因证据。证据会发送给模型，不要选择含敏感信息的会话。
3. 核对算法、训练集、测试集和评测上限。只有点击开始才会启动评测并可能产生费用。运行时可以切换实验或暂停。
4. 在验证与应用中核对测试结果、退步题和差异。验证通过不代表已经修改文件。写回与回滚都需要单独确认。

刷新后从服务端恢复实验。画布名称和视角只保存在当前浏览器，未提交的草稿不会跨刷新保存。浏览权限不代表当前环境已配置评测运行器。专用项目命令的授权与普通桌面入口分开。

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
