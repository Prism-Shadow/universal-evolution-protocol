# UEP 工程协作与验证指南 (`AGENTS.md`)

本文件定义 Universal Evolution Protocol (UEP) 仓库的架构边界、验证门禁、统一发版与跨会话协作约定。

## 1. 包分层与依赖边界

`scripts/check-source.mjs` 在 `pnpm lint` 阶段静态强制检查单向依赖（严禁跨包相对导入或引入 `@prismshadow/penguin-*` 至核心包）：

- **基础层（无内部依赖）**：`packages/rsi-protocol`、`packages/rsi-workbench`
- **评测单元层**：`packages/rsi-eval-cell` -> `rsi-protocol`
- **双端运行层**：`packages/rsi-adapter`（L2）与 `packages/rsi-server`（L3）-> `rsi-protocol`、`rsi-eval-cell`
- **本地编排层**：`packages/rsi-stack` -> `rsi-adapter`、`rsi-server`
- **宿主插件与独立站点**：`plugins/rsi-experiment-workbench`（零运行时依赖自包含打包）、`landing/`（独立锁文件与构建）

## 2. 验证与无头浏览器门禁

提交或交付前按改动范围执行以下门禁：

- **快速静态门禁**：`pnpm check:fast`（依赖层级、未处理 Promise、版本一致性、工作流安全与脚本单测）
- **无头浏览器验证**：在 Linux 或 macOS 上运行，需要 Chrome 或 Chromium。默认重新构建，只有刚构建完同一份代码时才加 `--no-build`。
  - 工作台与凭据边界：`pnpm check:browser`（基于本机 Chrome CDP 真实核验一次性票据兑换、`HttpOnly; SameSite=Strict` 会话 Cookie、CSRF 跨源拒绝、DOM 零凭据泄露及新手引导交互）
  - 官网：`pnpm check:browser --landing`（检查桌面和手机布局，在 `/rsi-api` 切换接口并核对详情）。改验证脚本时再跑 `node --test scripts/test/browser-landing.e2e.mjs`，确认错误页面会被拒绝。
- **全量发布门禁**：`pnpm check`（依次执行 `check:fast`、`build` 产物稳定性检查、`typecheck`、`test`、`pack:check` 含 tarball 密钥扫描、`bench:check`、`standalone:check`）

## 3. 统一版本控制与发版流程

- **Lockstep SemVer (`X.Y.Z`)**：根 `package.json`、`packages/*/package.json` 与 `plugins/rsi-experiment-workbench/package.json` 严格保持同一版本号；CLI 版本统一从 `package.json` 构建期注入，禁止硬编码。
- **CalVer (`YYYY.MM.DD.N`)**：`workbenches/rsi-experiment/package.json` 的 `penguin.version` 与 `plugins/rsi-experiment-workbench/skills/*/SKILL.md` 的 `version` 按内容变更自动递增。
- **三步发版命令**：
  1. 预览发版计划：`pnpm release <patch|minor|major|X.Y.Z> --dry-run`
  2. 写入版本、更新 `CHANGELOG.md` 并执行全量检查：`pnpm release <patch|minor|major|X.Y.Z> --prepare`
  3. 合入后在干净的目标提交运行 `pnpm release --tag`。它只创建本地附注标签。核对提交后，单独推送该标签才会触发 Release 工作流。

## 4. 跨会话计划留痕 (`docs/plan/<slug>.zh.md`)

涉及跨包改造或多阶段任务时，在 `docs/plan/<slug>.zh.md` 维护极简四段记录，方便跨会话续接：

```markdown
# <任务标题>
- **目标与边界**：一句话说明要解决的问题与不改动范围。
- **数据与接口变更**：涉及的包、路由或版本字段。
- **当前进度与待办**：[x] 已完成项 / [ ] 待办项。
- **验证证据**：已通过的命令（如 `pnpm check`、`pnpm check:browser`）及关键输出。
```
