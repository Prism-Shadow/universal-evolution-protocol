# UEP 工程协作指南 (`AGENTS.md`)

依赖边界、版本一致性与工作流安全由 `pnpm check:fast` 和 CI 强制执行。

验证按改动范围从 `package.json` 选取相关测试。
改动工作台鉴权或官网时，在 Linux 或 macOS 且本机可用 Chrome/Chromium 时运行 `pnpm check:browser`。
只有刚构建完同一份代码时才给 `pnpm check:browser` 加 `--no-build`。

发版使用 `pnpm release`：先 `--dry-run` 预览，再 `--prepare` 写入版本。
合入干净的 `main` 后运行 `--tag`。核对提交后，单独推送目标版本标签以触发 Release。
