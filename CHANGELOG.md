# Changelog

All notable changes to the Universal Evolution Protocol (`@prismshadow/rsi-*` and `@penguinharness/rsi-experiment-workbench`) are documented in this file.

## [v0.3.5] - 2026-12-29

### Workbench

- Keep the v0.3.4 canvas and scan animations. Choose the Harness, connect its Adapter, then scan and back up the selected Skill and sessions separately. Each action returns to the canvas. (#90)
- Import a public GitHub repository or folder, a local archive or an existing suite. Review the training and test split before saving. Harbor tasks with complete text rubrics can use the text grader. The importer never runs repository scripts.
- Use the UEP Skill to preview a source or hand off an authorized plan. Verify the Penguin destination before sending and explicitly opt into a new chat. Reopening a canvas keeps the same experiment and run.

### Evaluation and application

- Follow actual scored trials below the engine node. Compare paired scores and individual regressions before applying a Skill. The new gate requires complete evidence and a mean gain of more than three percentage points on the independent test set.
- Check the reviewed Skill version before applying a change. A verified write returns to the connector once. Rollback requires separate confirmation.

## [v0.3.4] - 2026-12-28

### Workbench

- Follow the six-step tour on a new canvas or open the full user guide from the sidebar. Browsing the guide does not start a scan or experiment. (#84)
- Reuse saved session snapshots and benchmarks across canvases in the same project. Drafts survive reloads, and evidence stays tied to the session revision you reviewed. Check for sensitive information before saving a session. (#85)
- Open **设置 → 插件与更新** in Penguin to check the installed package, Agent copies, active tab and local RSI services. The check is read-only. The extraction and troubleshooting buttons now say **让Penguin提取题目** and **发给Penguin帮忙**. (#88)

### Harbor experiments

- Set `RSI_ALLOW_UNEVEN_HARBOR_SPLITS=true` before starting L3 to use unequal training and test set sizes. Both sets must still be nonempty, disjoint and cover every case. The option is off by default. (#86)
- Set `RSI_OPTIMIZER_ENV_FILE` to use a separate provider for diagnosis and Skill edits in isolated Harbor experiments. The optimizer receives training evidence and Skill content. Its credentials stay in L3. Without this option the existing single-model setup is unchanged. (#87)

### Updating the Penguin plugin

For v0.3.3 and earlier, open **智能体 → 目标 Agent → 插件 → UEP工作台** in Penguin. For manual installation, download `penguinharness-rsi-experiment-workbench-0.3.4.tgz` and verify it against `SHA512SUMS.txt`.

Save drafts, back up local customizations and wait for active work to finish. Update the server package, then check each Agent’s workbench and Skills before replacing its copies. Reopen the workbench and check the loaded versions. The workbench and `uep-benchmark-extract` advance to `2026.12.28.1`. The unchanged `rsi-workbench` Skill stays at `2026.12.27.1`.

[Installation guide](https://github.com/Prism-Shadow/universal-evolution-protocol/blob/v0.3.4/plugins/rsi-experiment-workbench/README.md) · [中文安装说明](https://github.com/Prism-Shadow/universal-evolution-protocol/blob/v0.3.4/plugins/rsi-experiment-workbench/README.zh.md) · [Harbor 配置说明](https://github.com/Prism-Shadow/universal-evolution-protocol/blob/v0.3.4/docs/rsi/project-workbench.zh.md)

## [v0.3.3] - 2026-12-27

### Penguin sessions

- When you open the workbench from a chat, extraction and troubleshooting show the selected destination and check the project, machine and chat before sending. You can queue work in a busy chat or explicitly choose a new one. Standalone sends still start fresh chats. (#68, #78)
- On Penguin 0.2.22 and 0.2.23, open the app from the target chat’s shortcuts or App Center. The running-app shortcut can return to the original chat. If a receipt is missing, check that chat and its queue before retrying. These hosts do not deduplicate replayed requests by ID.

### Workbench and local services

- Restore the local connection action, keep canvas selections across source changes, and retry a failed source or session read without rescanning. Manual task edits and scoring notes survive selection changes. (#66, #67, #70, #79)
- Keep experiment controls, progress and results on the selected round. Failed reads can recover without overwriting newer updates. Delivery and rollback retries require fresh confirmation, and an old confirmation can no longer undo a rollback. (#69, #73, #74, #80)
- Recover from brief Windows file locks, support long Skill paths, and release stale workbench leases when stopping a dedicated project. (#71, #75, #76)
- Restore the UEP Fold icon in the app center, sidebar and installed web app. Warn when a running local server still serves an older UI. (#77, #81)

### Installation and verification

Download `penguinharness-rsi-experiment-workbench-0.3.3.tgz` and verify it against `SHA512SUMS.txt`. The release includes a GitHub-channel `manifest.toml`. The release workflow checks the repository, browser session boundaries and packaged files before uploading. (#64, #65)

Wait for active tasks to finish. On Penguin 0.2.23, install the verified archive with `penguin plugin install ./penguinharness-rsi-experiment-workbench-0.3.3.tgz --overwrite --json`. On 0.2.22, unpack into an empty directory first and run `penguin plugin install ./package --overwrite --json` there.

For each Agent, run `penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id AGENT_ID --json` with its actual ID. Confirm `pluginVersion` is `0.3.3`, verify both Skills and reopen the workbench. If the old-UI warning remains, restart the local RSI stack when idle. (#72)

[Installation guide](https://github.com/Prism-Shadow/universal-evolution-protocol/blob/v0.3.3/plugins/rsi-experiment-workbench/README.md) · [中文安装说明](https://github.com/Prism-Shadow/universal-evolution-protocol/blob/v0.3.3/plugins/rsi-experiment-workbench/README.zh.md)

## [v0.3.2] - 2026-12-26

### Added
- **Unified Lockstep Versioning & Staged Release (`pnpm release`)**: Align root, all six `@prismshadow/rsi-*` workspace packages, and `@penguinharness/rsi-experiment-workbench` to lockstep SemVer `0.3.2` with automated CalVer (`YYYY.MM.DD.N`) governance for Workbench and bundled Agent Skills.
- **Headless Browser & Security Boundary Suite (`pnpm check:browser`)**: Zero-dependency CDP headless Chrome verification covering one-time launch ticket redemption, `HttpOnly; SameSite=Strict` session cookies, replay/CSRF rejection, token non-exposure in DOM/storage, and onboarding guide interaction.
- **Multi-Harness Discovery & Onboarding Guide**: Automatic detection and selection of installed local harnesses (`codex`, `claude_code`, `opencode`, `penguin`) via `registerGlobalBindings`, plus a four-stage interactive onboarding guide on fresh canvases.
- **AMSP Phase 1 Session Extraction (`uep-benchmark-extract`)**: Authorized AMSP session reading (`penguin rsi session read`), right-dock session targeting, and 4-case (`2 diagnostic` + `2 holdout`) benchmark extraction workflow.

### Fixed
- **Release & CI Supply-Chain Gates**: Enforce tag-to-commit SHA parity and `CHANGELOG.md` release notes in `release-plugin.yml`, tarball secret/credential boundary scanning in `pack-check.mjs`, and Linux headless browser verification in `ci.yml`.
- **CLI Version Parity**: Read `uep-rsi` and `penguin-rsi-adapter` versions directly from package manifests at build time instead of hardcoded string literals.
