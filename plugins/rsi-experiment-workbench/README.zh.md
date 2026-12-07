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

## 构建（monorepo）

```bash
pnpm --filter @penguinharness/rsi-experiment-workbench build
pnpm --filter @penguinharness/rsi-experiment-workbench test
node ../../scripts/pack-check.mjs
```

开发依赖仅用于从 workspace 打包 `@prismshadow/rsi-*`；发布 tarball **不含**运行时 `dependencies`。