# Universal Evolution Protocol (RSI API)

[中文版](README.zh.md)

**UEP** is a protocol stack for evaluating and improving agent behavior across harnesses. Its standalone RSI API uses `/v1`. Codex CLI, Penguin, OpenCode, Claude Code and Pi are built-in sources. The read-only Adapter SDK accepts traces from custom sources. The runtime tests candidates on the training and test sets, records the gate decision and requires separate authorization for writeback.

- [Protocol stack and compatibility (中文)](docs/rsi/protocol-stack.zh.md) · [Read-only Adapter SDK example](examples/trace-adapter/) · [UEP Skill](skills/uep/SKILL.md) · [Local project Workbench](docs/rsi/cli.md#project-mode)
- **Specification**: [PRFC-0028: RSI API (English)](docs/PRFC-0028-rsi-api.md) · [PRFC-0028: RSI API (中文)](docs/PRFC-0028-rsi-api.zh.md)
- **API reference**: [RSI API v1 (English)](docs/rsi/rsi-api.md) · [RSI API v1 (中文)](docs/rsi/rsi-api.zh.md)
- **Interactive Protocol Showcase**: [https://prism-shadow.github.io/universal-evolution-protocol/](https://prism-shadow.github.io/universal-evolution-protocol/) *(source in [`landing/`](landing/))*
- **Related Ecosystem**: [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) · [AMSP](https://penguin.ooo/amsp)
- **Implementation example**: [standalone Codex CLI Adapter](examples/codex-cli-adapter/) with a runnable contract check and PRFC alignment notes.
- **CLI reference**: [`docs/rsi/cli.md`](docs/rsi/cli.md)

---

## Why RSI API

Letting an AI agent edit its own `SKILL.md` is easy; proving the edit actually improved performance without regressing other workflows is hard. RSI API formalizes a three-layer, six-step closed loop:

1. **L1 External Harness** — runs normally with non-blocking observation hooks (`stdout` empty, `exit 0`).
2. **L2 Thin Adapter** — exposes `/v1` alongside the harness, normalizes native logs/RPC streams into versioned `SessionSnapshot` payloads, persists a local outbound buffer, assigns monotonic `revision` numbers, and enforces an 8-step deterministic `VerificationProof` check before writing Skills.
3. **L3 protocol service** stores snapshots, pins inputs and provides [handoff and reporting APIs](docs/rsi/external-handoff.zh.md). An external Agent runs the chosen algorithm, dispatches the Student, analyzes traces, selects a revision and runs tests. Self-reported results do not grant write access.

### Five Architectural Invariants

1. **Non-blocking observation** — observation hooks never block host turns or fail sessions when the RSI platform is offline.
2. **Single-writer revision arbitration** — pull and push share one merge path keyed by monotonic `revision` and dual digests (`content_sha256`, `metadata_sha256`); older revisions never overwrite newer state.
3. **Explicit gaps without fabrication** — five-domain, four-state visibility (`available` / `partial` / `unavailable` / `unknown`); `unknown` and `unavailable` omit fields with explicit `Gap` entries and are never coerced to `0` or `[]`.
4. **Proof-gated atomic writeback and rollback** — `skills.push` enforces 8-step `VerificationProof` validation, `base_hashes` optimistic locking, staging backup, and atomic directory `rename` (with one-step `skills.rollback`).
5. **Isolated evaluation rubrics** — private benchmark cases and grading criteria never leak back through `RsiError`, `repair_hint`, or `details`.

## Repository Layout

```text
.
├── packages/
│   ├── rsi-protocol/           # @prismshadow/rsi-protocol — shared types, JCS hashing, Proof verification
│   ├── rsi-eval-cell/          # @prismshadow/rsi-eval-cell — Docker codex exec isolation helpers
│   ├── rsi-server/             # @prismshadow/rsi-server — L3 platform (default :7373)
│   ├── rsi-adapter/            # @prismshadow/rsi-adapter — L2 multi-driver adapter (default :7374)
│   └── rsi-stack/              # @prismshadow/rsi-stack — local orchestration + uep-rsi CLI
├── plugins/
│   └── rsi-experiment-workbench/ # @penguinharness/rsi-experiment-workbench — Penguin plugin + penguin rsi
├── benchmarks/
│   ├── public/                 # Official open benchmarks (e.g. demo-codex-skill)
│   └── catalog.json
├── docker/
│   └── rsi-codex-cell/         # Pinned Codex eval image for eval.run
├── docs/
│   ├── PRFC-0028-rsi-api*.md
│   └── rsi/                    # Architecture + CLI docs
├── examples/
│   ├── codex-cli-adapter/      # Zero-dependency M2 reference adapter
│   └── trace-adapter/          # Read-only third-party trace adapter
├── skills/uep/                 # Skill and helper for external harnesses
├── landing/                    # Interactive protocol showcase (GitHub Pages)
└── .github/workflows/
    ├── ci.yml                  # Monorepo build / test / bench / pack checks
    ├── deploy-pages.yml        # Landing CI and Pages deploy
    ├── examples-ci.yml         # examples/codex-cli-adapter contract test
    └── release-plugin.yml      # Plugin tarball GitHub Release + manifest
```

## Quick Start

**Requirements**: Node.js `>= 24` (tested on 24), [pnpm](https://pnpm.io) `9.15.0`.

```bash
pnpm install --frozen-lockfile
pnpm build
```

### Improve one project Skill

In Penguin, open UEP Workbench settings and choose **选择本机项目** (Choose a local project). Review the global and project sources, click **确认连接全部** (Connect all), then select the source for this experiment and check its connection before scanning Skills. For a browser link from a built checkout, run `node skills/uep/scripts/uep.mjs project open --cwd /path/to/project`. For read-only access to a dedicated Codex project, add `--read-only`. Opening and planning never start evaluation. See the [project guide (中文)](docs/rsi/project-workbench.zh.md).

### 1. PenguinHarness (UEP Workbench)

Install `@penguinharness/rsi-experiment-workbench` from the PenguinHarness App Center (or link `plugins/rsi-experiment-workbench` while developing).

Open the canvas and confirm the source, Adapter, Skill backup and selected session snapshots. Choose **导入 Benchmark** to paste a GitHub link, upload a local suite or reuse a saved version. At step 6, review the models and budget, generate the prompt and authorize the Agent to start the run. Review the independent test and diff before applying the result. Try the [synthetic office sample](examples/harbor-office).

See the [Workbench guide](plugins/rsi-experiment-workbench/README.md) and [CLI reference](docs/rsi/cli.md).

### 2. Standalone (no Penguin server)

From a built checkout, `node skills/uep/scripts/uep.mjs panel` discovers available global Codex, Claude Code, OpenCode, Pi and Penguin sources. Review their scopes and choose **确认连接全部** to connect them. Choose **暂不连接** to defer and **查看本机来源** to reopen the list. Use `--codex-home /absolute/path` to limit the panel to a dedicated Codex installation. Scanning, backup, evaluation and publication remain separate actions.

```bash
pnpm --filter '@prismshadow/rsi-stack...' build
node packages/rsi-stack/dist/bin.js open --choose
node packages/rsi-stack/dist/bin.js status
```

Use `node packages/rsi-stack/dist/bin.js benchmark import benchmarks/public/demo-codex-skill` after the stack is up. For terminal use, `uep-rsi up` displays the available sources. Review the list and repeat that command with `--confirm-sources <revision>` to connect them. From an external harness, run `node skills/uep/scripts/uep.mjs list` to inspect the local stack. The helper requires Node 24. With an explicit single-driver launch, `--no-install-hooks` still allows local session synchronization.

## Workspace packages

| Package | npm name | Role |
| --- | --- | --- |
| `packages/rsi-protocol` | `@prismshadow/rsi-protocol` | Protocol types, RFC 8785 JCS, domain-separated hashes, 8-step Proof verifier |
| `packages/rsi-eval-cell` | `@prismshadow/rsi-eval-cell` | Shared Docker `codex exec` eval cell helpers |
| `packages/rsi-server` | `@prismshadow/rsi-server` | L3 `rsi-server` (`penguin-rsi-server`), `/v1/traces/push`, `/admin/v1/*`, `/console/v1/*` |
| `packages/rsi-adapter` | `@prismshadow/rsi-adapter` | L2 adapter (`penguin-rsi-adapter`), Codex, Claude Code, OpenCode, Pi, and Penguin drivers, Skill writeback engine |
| `packages/rsi-stack` | `@prismshadow/rsi-stack` | `uep-rsi` CLI: `up` / `status` / `down` / `benchmark import` |
| `plugins/rsi-experiment-workbench` | `@penguinharness/rsi-experiment-workbench` | PenguinHarness plugin: `penguin rsi`, workbench UI, agent skill |

## Public benchmarks

Official packages live under `benchmarks/public/<benchmark_id>/`. This repository ships open rubrics only; private test sets stay on disk outside git.

```bash
pnpm bench:check    # validate manifests, CASE trees, catalog.json hashes
```

Import after starting the stack:

```bash
node packages/rsi-stack/dist/bin.js benchmark import benchmarks/public/demo-codex-skill
```

See [`benchmarks/README.md`](benchmarks/README.md) for layout, `catalog.json`, and CI rules.

## Docker eval cell

Isolated Codex evaluations use the image defined in [`docker/rsi-codex-cell/`](docker/rsi-codex-cell/). Build from the repo root:

```bash
sh docker/rsi-codex-cell/build.sh
```

L2 advertises `eval.run` according to the backend detected by each driver. Codex uses the image above by default (`RSI_EVAL_IMAGE`). Penguin uses a separate image, `hiyouga/penguinharness:latest` (`RSI_PENGUIN_EVAL_IMAGE`), with no host fallback.

The external Agent schedules Harbor tasks using its own executor. See [importing a Harbor subset](docs/rsi/cli.md#harbor-subsets).

To run tasks, grading and proposals with the same Codex CLI version as your host, see the [isolated Codex driver](docker/rsi-codex-cell/README.md).

## Development checks

Run `pnpm check:fast` or `pnpm check`. For experiments, see `pnpm eval:context --help`.

## Landing page development

Prerequisites match the monorepo (Node 24, pnpm 9.x).

```bash
cd landing
pnpm install --frozen-lockfile --ignore-workspace
pnpm dev        # http://localhost:7366
pnpm typecheck
pnpm test
pnpm build
```

GitHub Pages deploy runs via [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml).

## Roadmap

- **M0 — Specification and showcase (shipped)**: PRFC-0028 v1, JCS hash vectors, and the interactive landing page.
- **M1 — Standalone L3/L2 runtime (shipped)**: `@prismshadow/rsi-protocol`, `rsi-server`, `rsi-adapter` with the Penguin driver, conformance tests, and merge/pin engine.
- **M2 — Codex driver and eval cell (shipped)**: Codex L2 driver, Docker eval cell, hooks, and queue paths; see [`examples/codex-cli-adapter/`](examples/codex-cli-adapter/) for the historical standalone reference.
- **M3 — Experiment workbench plugin (shipped)**: UEP Workbench supports case extraction from sessions, Skill section selection, run controls, live progress and round history.

See [current architecture and compatibility (中文)](docs/rsi/protocol-stack.zh.md) and the [archived standalone design](docs/rsi/archive/rsi-api-standalone-design.md).

## License

Licensed under the [Apache License 2.0](LICENSE).
