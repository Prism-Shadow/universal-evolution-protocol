# Changelog

All notable changes to the Universal Evolution Protocol (`@prismshadow/rsi-*` and `@penguinharness/rsi-experiment-workbench`) are documented in this file.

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
