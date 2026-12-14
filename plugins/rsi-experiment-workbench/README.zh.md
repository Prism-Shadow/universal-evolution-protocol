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

```bash
penguin rsi up          # 启动或附着（遵循设置页默认值）
penguin rsi status
penguin rsi down
penguin rsi benchmark import ./path/to/official-benchmark
```

设置 → 插件 → **RSI 实验工作台** 可配置自动启动、驱动、端口、默认 Project，并提供**启动 / 停止 / 刷新**操作。

HTTP（已登录用户）：`/api/rsi-workbench/stack/status`、`POST …/stack/up`、`POST …/stack/down`。

## 工作台连接

1. 启动本机栈（`penguin rsi up` 或工作台内 **一键启动本机 RSI**）。
2. 工作台从 `workbench-handoff.json`（由 `penguin rsi up` 写入）或 Agent 工作台 state 中已保存的 `l3-config.json` 读取配置 — **凭据仅留在服务端**，iframe 不接触 Token。
3. 非本机 L3 地址须使用 `https://`。

## 从系统图运行实验

1. 在 **Harness** 选中已连接的 Codex。在 **Benchmark** 导入题库或选择已有题库。题库至少需要两题，分别用于诊断和盲测。
2. 在 **Targets** 选择 Skill，核对题库、每题运行次数和评测环境，再创建实验。默认环境由服务端选择。
3. 在 **RSI 进化引擎** 运行完整实验或逐阶段执行。运行可能产生模型费用。单击轨迹事件可以检查中间结果，选择 **回到当前步骤** 恢复跟随。查看历史事件时实验会继续执行。
4. 在 **验证与交付** 比较诊断集和盲测集的百分制均分，查看回归和凭证。写回需要单独审核。右上角的详细控制台保留分组编辑、证明包导出和回滚操作。

**运行记录** 支持按实验和轮次回看。实时事件来自 `/console/v1/runs/:runId/events`，历史事件来自 `/console/v1/experiments/:expId/rounds/:round/timeline`。连接缺少历史接口的旧版 L3 时，工作台会标明历史事件不可用，保留已有的阶段和验证结果。

## 构建（monorepo）

```bash
pnpm --filter @penguinharness/rsi-experiment-workbench build
pnpm --filter @penguinharness/rsi-experiment-workbench test
node ../../scripts/pack-check.mjs
```

开发依赖仅用于从 workspace 打包 `@prismshadow/rsi-*`；发布 tarball **不含**运行时 `dependencies`。
