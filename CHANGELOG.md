# Changelog

All notable changes to the Universal Evolution Protocol (`@prismshadow/rsi-*` and `@penguinharness/rsi-experiment-workbench`) are documented in this file.

## [v0.3.2] - 2026-12-26

### Added
- **Unified Lockstep Versioning & Staged Release (`pnpm release`)**: Align root, all six `@prismshadow/rsi-*` workspace packages, and `@penguinharness/rsi-experiment-workbench` to lockstep SemVer `0.3.2` with automated CalVer (`YYYY.MM.DD.N`) governance for Workbench and bundled Agent Skills.
- **Headless Browser & Security Boundary Suite (`pnpm check:browser`)**: Zero-dependency CDP headless Chrome verification covering one-time launch ticket redemption, `HttpOnly; SameSite=Strict` session cookies, replay/CSRF rejection, token non-exposure in DOM/storage, and onboarding guide interaction.
- **Multi-Harness Discovery & Onboarding Guide**: Automatic detection and selection of installed local harnesses (`codex`, `claude_code`, `opencode`, `penguin`) via `registerGlobalBindings`, plus a four-stage interactive onboarding guide on fresh canvases.
- **AMSP Phase 1 Session Extraction (`uep-benchmark-extract`)**: Authorized AMSP session reading (`penguin rsi session read`), right-dock session targeting, and 4-case (`2 diagnostic` + `2 holdout`) benchmark extraction workflow.

### Fixed
- **Release & CI Supply-Chain Gates**: Enforce tag-to-commit SHA parity and `CHANGELOG.md` release notes in `release-plugin.yml`, tarball secret/credential boundary scanning in `pack-check.mjs`, and Linux headless browser verification in `ci.yml`.
- **CLI Version Parity**: Read `uep-rsi` and `penguin-rsi-adapter` versions directly from package manifests at build time instead of hardcoded string literals.
