# Public RSI Benchmarks

Official benchmark packages live under `benchmarks/public/<benchmark_id>/`. Each package is a self-contained directory that `rsi-server` imports as an **official** benchmark (manifest + `CASE-*` trees). This repository ships only **public** benchmarks and metadata; private holdout rubrics or cases must never be committed here.

## Directory layout

```text
benchmarks/
├── README.md                 # This file
├── catalog.json              # SPDX license, case counts, content_sha256 fingerprints
└── public/
    └── <benchmark_id>/
        ├── benchmark_config.toml
        ├── LICENSE
        ├── PROVENANCE.md
        └── CASE-NNN/
            ├── statement/README.md   # Task prompt shown to the agent
            ├── rubric/README.md      # Deterministic grading criteria (markdown only)
            └── workspace/            # Starter files the agent may edit
```

`benchmark_id` must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` and the `id` field inside `benchmark_config.toml`.

### Manifest (`benchmark_config.toml`)

Required top-level fields for published public benchmarks:

| Field | Notes |
|-------|--------|
| `id` | Must equal the parent directory name |
| `title` / `title_zh` | Short human title (1–200 chars for `title`) |
| `description` / `description_zh` | Optional; max 2000 chars each |
| `version` | Semver string, e.g. `1.0.0` |
| `status` | `draft`, `published`, or `failed` |
| `runs` | Integer 1–1000; RSI experiments require at least 2 runs per case |
| `[author]` | `name` required; `email`, `homepage` optional |
| `[origin]` | `kind` = `builtin` \| `manual` \| `agent` \| `git` \| `zip` |

## What must **not** be committed

| Path | Why |
|------|-----|
| `.rsi/` (e.g. `.rsi/split.json`) | Generated on import into `rsi-server` data dir; diagnostic/holdout split is per deployment |
| `scoreboard.yaml` | Evaluation history; written beside imported benchmarks, not part of source packages |
| Private holdout cases or rubrics | Public repo is for open benchmarks only; import private sets from local disk |

`hashBenchmarkDirectory` / `content_sha256` in `catalog.json` covers `benchmark_config.toml` and files under `CASE-*` only. Sidecars and scoreboards do not change the content hash.

## Public vs private isolation

- **Public** (`benchmarks/public/`): Safe to clone, review, and publish. Grading rubrics here are non-secret diagnostic criteria.
- **Private holdout**: Keep on local disk or a private registry. Import with the same CLI/API paths pointing at your local folder. Never copy private rubrics into this git repository.

Each public benchmark must include:

- **`LICENSE`** — SPDX-compatible license text (see root `LICENSE` for repo default Apache-2.0).
- **`PROVENANCE.md`** — Origin, synthetic vs real data, PII stance, and license pointer.
- **`catalog.json` entry** — Updated via the check script (see below).

## Import into RSI

From the repository root, after starting `rsi-server` for your project:

```bash
# PenguinHarness CLI (when wired to RSI console)
penguin rsi benchmark import benchmarks/public/demo-codex-skill

# UEP RSI CLI equivalent
uep-rsi benchmark import benchmarks/public/demo-codex-skill
```

Import reads the directory tree, validates paths (no executable scripts under `eval/`, no `run_eval.*`), writes `scoreboard.yaml` and `.rsi/split.json` under the server data directory, and returns `content_sha256` for experiment pinning.

## CI validation

```bash
pnpm bench:check
# or
node scripts/check-benchmarks.mjs
```

The checker validates every `benchmarks/public/<id>/` directory:

- Valid `benchmark_id`, manifest TOML, `LICENSE`, `PROVENANCE.md`
- At least one `CASE-*` with non-empty `statement/README.md` and `rubric/README.md`
- No `.rsi/` or `scoreboard.yaml` in source trees
- Path safety via `assertNoExecutableEvaluator`, no symlinks, ≤500 files, official import JSON payload ≤16 MiB
- `content_sha256` via `hashBenchmarkDirectory`
- `benchmarks/catalog.json` matches on-disk benchmarks (`license`, `case_count`, `content_sha256`)

Regenerate the catalog after adding or changing benchmarks:

```bash
node scripts/check-benchmarks.mjs --write-catalog
node scripts/check-benchmarks.mjs
```

---

## 公开 RSI 基准（中文摘要）

- 官方目录：`benchmarks/public/<benchmark_id>/`，含 `benchmark_config.toml`、`LICENSE`、`PROVENANCE.md` 与 `CASE-*`（`statement/`、`rubric/`、`workspace/`）。
- **勿提交** `.rsi/`、`scoreboard.yaml` 或任何私有 holdout 题面/评分细则；导入时由 `rsi-server` 在数据目录生成 sidecar。
- `catalog.json` 记录 SPDX 许可证、`case_count` 与 `content_sha256`（仅 manifest + `CASE-*` 内容）。
- 校验：`pnpm bench:check`；更新目录后先 `node scripts/check-benchmarks.mjs --write-catalog` 再跑校验。
- 导入示例：`penguin rsi benchmark import benchmarks/public/demo-codex-skill` 或 `uep-rsi benchmark import benchmarks/public/demo-codex-skill`。