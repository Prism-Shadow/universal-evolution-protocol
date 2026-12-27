# RSI stack CLI reference

English reference for bringing up the local L3 `rsi-server` + L2 `rsi-adapter` pair, checking status, tearing down, and importing public benchmarks. A short 中文速查 section is at the end.

Both entry points manage the local stack. The plugin uses Settings defaults. Only the standalone CLI exposes Harbor subset flags.
Project mode is available through the standalone CLI.

| Context | Command prefix | Package |
| --- | --- | --- |
| **PenguinHarness** (App Center plugin installed) | `penguin rsi …` | `@penguinharness/rsi-experiment-workbench` |
| **Standalone UEP** (no Penguin server required) | `uep-rsi …` | `@prismshadow/rsi-stack` |

Install the PenguinHarness plugin from the App Center or link `plugins/rsi-experiment-workbench` during development. For standalone use, build the monorepo and invoke the binary:

```bash
pnpm install --frozen-lockfile
pnpm build
node packages/rsi-stack/dist/bin.js --help
```

In a source checkout, use `node packages/rsi-stack/dist/bin.js` wherever the examples use `uep-rsi`.

Default loopback URLs: L3 `http://127.0.0.1:7373`, L2 `http://127.0.0.1:7374`. Data dirs default to `~/.penguin/rsi-server` and `~/.penguin/rsi-adapter/<source_id>`.

---

## Local workbench

```sh
uep-rsi open --choose --concurrency 2
uep-rsi open --cwd /path/to/project
```

`open` starts or reuses the loopback stack and opens the default browser. Use `--choose` to ask the desktop for a directory. The standalone page omits the Penguin assistant. The launch link expires after 90 seconds and is single-use. Do not log or share it.

Set `--concurrency` to an integer from 1 to 32. The default is 2. The limit applies across both sides of the same blind comparison. Each side still runs every repeat. A runner can impose a lower resource limit. Server operators can set `RSI_EXPERIMENT_CONCURRENCY` before launch.

`uep-rsi legacy` inventories stopped project databases in the default home without starting services. `uep-rsi legacy --archive` stores non-executable historical snapshots in the existing offline default server database. The archive excludes the token table and source credentials. It does not grant access, resume runs, or activate old write receipts. Keep the original projects.

## Project mode

Use Node 24+ and a build containing `uep-rsi project`. Run from the target directory or pass `--cwd PATH`. With an uninstalled checkout, replace `uep-rsi` with `node /absolute/path/to/uep/packages/rsi-stack/dist/bin.js`. The [external Skill](../../skills/uep/SKILL.md) uses the same implementation. [中文操作指南](project-workbench.zh.md).

```sh
uep-rsi project open
uep-rsi project open --read-only
uep-rsi project catalog
uep-rsi project import --dir ./suite
uep-rsi project status
```

The first command returns a one-use local link valid for 90 seconds. A normal link allows preview, execution and reviewed publication. An observer can see metadata, progress and scores only. The browser exchanges the fragment for a one-hour project handle and clears the URL. Do not forward the link or log it. The server and adapter bind to loopback on separate ports. Use `--driver claude_code` or `--driver opencode` for an authorized non-Codex workspace. Existing dedicated Codex projects and `--legacy` retain the original project service. A project adapter has no background capture, legacy Skill push or automatic hook installation.

For Penguin, choose **选择本机项目** in UEP Workbench settings and load the source under **其他已授权来源**. The legacy `project open --penguin` command issues a single-use `connection_code` for clients that support dedicated Codex project pairing on the same computer and OS account. It expires in 90 seconds. The desktop canvas has no code entry field. Use `project open` for a browser link.

Pass a JSON object via `--stdin` for structured input. The CLI supplies the actual working directory. Benchmark paths resolve against that directory.

| Action | Input and effect |
| --- | --- |
| `open`, `catalog`, `status` | Start or reuse services for open and catalog. Status probes existing services only. Catalog defaults to exact directory, supports `range=tree` and one-based `page`. |
| `preview` | Supply `session_id` and the same range. Inspect locally before selecting any text. |
| `plan`, `draft` | Supply `scope`, `target_id`, the catalog `version` to reject changes since selection, up to 12 `excerpts` references, and optional `benchmark_id`, `runs_per_case` (2–50), `candidate` text. A draft cannot start. Candidate text requests comparison only. For a generated, read-only benchmark run, request `"diagnostic_policy": "observe"` in both plan and start. |
| `save-plan` | Save a runnable selection for review without dispatching trials or storing excerpt text. `concurrency` is independent of `runs_per_case`. |
| `start` | Submit the saved `exp_id` or the identical selection plus the approved `plan_id` and `max_trials`. The latter caps scored trials, excluding model calls for diagnosis and generation. Repeating the same confirmed plan returns its existing run. |
| `show`, `pause`, `resume`, `cancel`, `review` | Supply `exp_id`. Cancel permanently ends only a paused run, preserving all finished scores. Resume checks the frozen inputs and completed trial count before continuing. Unknown outcomes after a crash are never replayed automatically. |
| `apply`, `rollback` | Submit `exp_id` and the corresponding `confirm` from a fresh review after separate user approval. Only the selected project's `SKILL.md` can change. |
| `stop` | Request shutdown when idle or paused. Closing a tab leaves active work running. Idle services normally retire after ten minutes. |

### Diagnostic feedback in project review

For a single Skill, choose an `algorithm` from `catalog.experiment_algorithms`. The bundled service recommends `skillopt`. Use `uepopt` for the previous strict repair algorithm. Use `gepa` or `reflexion` only when listed. Keep the same selection through preview and confirmation. A fixed comparison needs no optimizer.

The default project flow combines training scores with verifier checks and bounded execution excerpts. Only training cases are used for initial and corrective inference. A trial reference identifies a version, case and ordinal within that case. Matching ordinals across versions do not imply matching random seeds.

- `review` adds `findings`, optional `other_findings` for an archived attempt, `baseline_evidence` and per-attempt `evidence`. Evidence includes the scores, sample variance and standard deviation, check results and feedback quality. With fewer than two scores the variance and standard deviation are null. These fields are omitted from `show`.
- A classified finding cites training trial references and separates the observed mismatch, hypothesized cause and behaviors to preserve. UEPOpt requests edits only for `skill_gap`. SkillOpt can also test a concrete `experiment` supported by a non-conflicting execution trace. Earlier unclassified clusters keep their existing behavior.
- `diagnosis_only` means the diagnosis found no supported Skill change. No new proposal or proof is produced. An observation plan may still compare the fully evaluated first candidate when the corrective diagnosis yields no repair. Scores, evaluation limits and eligibility checks are unchanged.

### Project attempts and limits

A new evolution plan reserves one corrective attempt. With D training cases, H test cases and R repeats, the first pass through the test set costs `2 × (D + H) × R` scored trials. The confirmed `max_trials` includes another `retry_trials = D × R`. An early success leaves this allowance unused. Old plans and fixed comparisons retain their original limits.

- Related defects may share a fix. Each repair must cite a known cluster and describe the change and expected behavior. SkillOpt accepts a higher training mean and reports individual losses. Strict selection also rejects per-case losses and requires improvement on at least one identified imperfect case when present.
- On a performance miss the engine reuses the frozen baseline, gives the model the earlier proposal and diagnostic feedback, regroups the failures and evaluates one different proposal. A second miss retains the baseline and skips the test set by default. Only one candidate ever reaches the test set.
- Invalid JSON, invalid groups, invalid repairs and invalid Skill output allow up to two corrections each. An unchanged or repeated Skill gets one correction. Transient model outages allow three retries with backoff. These share `max_model_retries = 4` additional requests across the plan. Diagnosis and proposal calls are separate from scored trials. No scored task is automatically resubmitted.
- `observe` runs are read-only even if the scores improve. When correction fails, the highest training mean among valid evaluated candidates wins, with the earlier candidate winning ties. No valid candidate means no test evaluation. Missing or inconsistent results cannot qualify for observation. Set `RSI_DIAGNOSTIC_POLICY=observe` before launching the project server to use this mode by default. The server setting `require_improvement` disallows an observation request. Fixed comparisons skip generation and correction.
- `show` and `review` report `attempt`, `attempts`, `selected_attempt`, `retries` and any `retry_exhausted` reason. Only review includes proposed text. If a submitted evaluation times out with an unknown outcome, `pause_reason` is `evaluation_unconfirmed`. Inspect the runner records and end the paused run with `cancel` after reconciliation. Resume cannot safely resend that task.

### Paired project statistics

Both `show` and `review` return a read-only `statistics` object. This projection never enters prompts, candidate selection, score checks or proof issuance.

- `diagnostic.versions` reports coverage by attempt (0 for the baseline). Its whole-version `summary` is null until every planned case is complete. `diagnostic.comparisons` compares each candidate with the baseline on the same completed cases. Check `paired_cases` against `planned_cases`. The paired sets may differ across attempts.
- `holdout` is null before evaluation. It compares only the frozen candidate with the baseline, even if observation selected the earlier attempt. A partial comparison is descriptive and cannot authorize a write.
- Rates are fractions. `full_rate` averages per-case full-credit fractions with equal case weights. `full_rate_delta_pp` is the candidate minus baseline in percentage points. `all_perfect_rate` and `all_zero_rate` count cases with every repeat at full credit or zero. `pooled_stddev` combines within-case sample variances weighted by their degrees of freedom. A zero deviation is compatible with repeated failure.
- The built-in runners record `unrounded_score` on a 0–100 scale before display rounding. When a stored 100 cannot be confirmed as exact, dependent rates are null and `unknown_full_cases` reports the gap. The original score fields retain their precision and gate semantics.
- Only `review` includes `statistics.*.cases`. Per-version scores, failures, sample variance, standard deviation, delta and pre-proposal findings are grouped by case. An incomplete case can have scores and null statistics. Undispatched test case IDs are omitted.
- `resources` separates answering and grading on each split from diagnosis and proposal calls by attempt. Totals include measured retries and failed calls. Cached input is part of input. Durations are cumulative milliseconds across calls, including concurrent work.

### Trial accounting and execution evidence

- `show` and `review` include `trial_counts` (recorded, scored, invalid, interrupted and unconfirmed). A valid zero is a score. Failed trials have a null score. Only a complete, validated case for one version increments `completed` by the repeat count. Partial observations never stand in for complete scoring or proof data.
- `evaluation_failure` reports the cause independently of `stop_requested` and any runner `exit_code`. A confirmed setup timeout, execution error or grading failure terminates the evaluation. An uncertain submission stays paused pending reconciliation.
- `token_usage.trials` covers the evaluated agent, `grader` covers separate grading calls and `model` covers diagnosis and proposal, including invalid and exhausted requests. Input includes cached tokens. Cache splits cover only requests with a valid breakdown. Check `missing_usage` and `missing_cache_split` before comparing totals. Missing amounts are null. Older records are never reconstructed from averages.
- With preview permission, `review` adds `trials`, `evaluation_failure_scope` and `model_calls` when available. The initial request has `retry: 0`. The request ledger records outcome, duration and usage without copying prompts or raw replies. Scoring and model limits remain independent.

Project writes require trusted execution evidence for both versions on the training and test sets. The isolated Harbor runner can corroborate a successful direct Skill read by matching the Codex session, ATIF command and output, normalized tool record and the bytes of every bundled file. Confirmed observations are rechecked at job completion. Scores, ordinary tool use and deployment of the files alone cannot authorize publication. Missing evidence can yield `target_execution_unconfirmed` even when scores improved.

Project state lives under `~/.penguin/rsi-projects/<worktree>/<source>/`. Selected excerpts, run state and file backups remain local after shutdown. Approved execution may send the selected content and evaluation evidence to the configured model. The current adapter supports Codex projects. The legacy stack below retains its own state and synchronization behavior.

## Verification through the portable Skill

The local Console helper `node skills/uep/scripts/uep.mjs` and Penguin use the same experiments and rounds. For a whole Skill, `create SOURCE_ID SKILL_NAME BENCHMARK_ID --verification evolve` selects planned execution. Use `observe` for read-only results or `comparison` for a fixed candidate. Omitting the option retains the existing stage-based API.

- `plan EXP_ID ROUND` previews the exact target and scored-trial budget. Fixed comparison requires `--candidate PATH` to a complete SKILL.md in both calls.
- Only after approval, `verify EXP_ID ROUND --plan-id ID --max-trials N` dispatches the reviewed plan once. After an uncertain response, use `show EXP_ID` to inspect the existing run.
- `pause`, `resume` and `cancel` take the experiment ID and round. Cancel only ends a paused run. `report EXP_ID ROUND` returns aggregate paired results without raw trial records. Open the same round in Penguin for detailed review.

The Console advertises `features.verification.version = 1` at `GET /console/v1/session`. Create planned experiments with `POST /console/v1/verifications`. Use `POST` for `plan`, `verify`, `pause`, `resume` and `cancel` below `/console/v1/experiments/:expId/rounds/:round/`. `GET report` also supports saved manual rounds. `experiment:read` gives aggregate access. `experiment:run` enables plan operations and detailed reports. The independent project service continues to use its own directory-scoped permissions.

To open the next round, send the reviewed round and source to `POST /console/v1/experiments/:expId/rounds/next`, for example `{"expected_current_round":2,"expected_source_id":"src-1"}`. A stale round or source returns HTTP 409 without creating a round. On conflict or a lost response, read the experiment again before deciding whether to proceed. Never retry automatically. Legacy clients may still send an empty request or `{}`. Upgrade the server before using multiple windows because older servers may ignore the preconditions.

## Commands

### `up`

Start or attach to the local RSI stack (idempotent). Brings up L3, registers the L2 source, mints scoped tokens, writes the workbench **handoff** JSON, and starts L2 when needed.

```bash
penguin rsi up
uep-rsi up
```

The standalone stack checks the existing L2 through authenticated `GET /v1/info` before registration. Its v1 reply must match the requested `source_id`, `harness_type`, `extensions.binding.project_id` and `extensions.binding.agent_id`. The default local agent is `default_agent`. A conflicting or unverifiable live adapter blocks both startup and shutdown. For upgrades, stop older daemons with their matching CLI before replacing the packages. Parent watching applies only to newly started daemons.

Human output includes L3/L2 URLs, `source_id`, `project_id`, resolved `driver`, `handoff_file`, optional Codex hook status, and optional `active_skills` count from the console API.

Exit codes: `0` success, `1` stack did not come up, `2` invalid flags.

### `status`

Report L3 health and the verified L2 binding, whether the handoff file is present and valid, and optional session/skill counts.

```bash
penguin rsi status
uep-rsi status
```

### `down`

Stop local L2 and L3 processes tracked via lock files under the configured data directories.

```bash
penguin rsi down
uep-rsi down
```

Exit codes: `0` stopped cleanly, `1` stop incomplete, `2` invalid flags.

### `benchmark import <dir>`

Both clients import official and Harbor benchmarks into the L3 console store. A directory containing `benchmark_config.toml` uses the official format. Otherwise the importer looks for Harbor tasks. Requires a running L3 and a **console** token (from the handoff file or flags).

```bash
penguin rsi benchmark import benchmarks/public/demo-codex-skill
uep-rsi benchmark import benchmarks/public/demo-codex-skill
```

Benchmark-specific flags:

| Flag | Description |
| --- | --- |
| `--json` | Print the import result as JSON |
| `--l3-url <url>` | L3 base URL (default from handoff or `http://127.0.0.1:7373`) |
| `--console-token <token>` | Console API bearer token |
| `--handoff-file <path>` | Read `l3_url` and `console_token` from workbench handoff JSON |

#### Harbor subsets

Use the standalone CLI to select tasks, change the benchmark ID or set the default runs per case. Replace the path and task IDs with values from your dataset.

```bash
uep-rsi benchmark import ./harbor-dataset \
  --id sql-subset --tasks sql-1,sql-2 --runs 2
```

`--tasks` accepts comma-separated IDs or a task list file. `--runs` accepts integers from 2 to 1000. Official benchmarks reject all three options. To import a full Harbor dataset with its defaults, use either client without these flags.

---

## Shared flags (`up`, `status`, `down`)

| Flag | Default | Description |
| --- | --- | --- |
| `--driver <kind>` | `auto` | L2 harness driver: `auto`, `codex`, `penguin`, `claude_code`, or `opencode` |
| `--project <id>` | `default_project` | RSI project id registered on L3 |
| `--agent <id>` | _(unset)_ | Bound agent id (optional opaque label) |
| `--source-id <id>` | `<driver>-local` | Stable L2 source id |
| `--l3-port <port>` | `7373` | L3 listen port |
| `--l2-port <port>` | `7374` | L2 listen port |
| `--l3-data-dir <dir>` | `~/.penguin/rsi-server` or `RSI_SERVER_HOME` | L3 data directory (`rsi.db`, `blobs/`, `admin-token`) |
| `--l2-state-dir <dir>` | `~/.penguin/rsi-adapter/<source_id>` | L2 state directory (`state.db`, credentials) |
| `--codex-home <dir>` | _(driver default)_ | Codex CLI home when driver is `codex` |
| `--handoff-file <path>` | `<l3-data-dir>/workbench-handoff.json` or `PENGUIN_RSI_HANDOFF_FILE` | Workbench handoff JSON path |
| `--json` | off | Print machine-readable JSON on stdout |

### `up` only

| Flag | Default | Description |
| --- | --- | --- |
| `--install-hooks` | on when driver is `codex` | Install Codex Stop hooks after L2 starts |
| `--no-install-hooks` | — | Skip Codex hook installation |

---

## Driver selection (`--driver`)

| Value | Behavior |
| --- | --- |
| `penguin` | L2 uses the Penguin disk reader (`web.db` + JSONL + Skill dirs under `~/.penguin/data` or `PENGUIN_HOME`). |
| `codex` | L2 uses the Codex CLI driver (`codex` on `PATH`, `~/.codex` or `--codex-home`). |
| `auto` | Probes `codex --version` (3s timeout). If the probe succeeds, selects `codex`; otherwise selects `penguin`. |

With `auto`, a machine without Codex CLI still gets a full Penguin-backed stack. Force `penguin` on mixed environments when you do not want Codex hooks or the Codex adapter profile.

When the resolved driver is `codex`, `up` defaults to installing observation hooks unless you pass `--no-install-hooks`. Skipping hooks still allows discovery and synchronization of recent sessions from the configured Codex home to local L3.

---

## Secret files and ACLs

Token and handoff files are written **owner-only**:

- **POSIX**: mode `0600`; group/other bits must be clear.
- **Windows**: `icacls` strips inheritance and grants full control only to the current user (removes `Everyone`, Users, Authenticated Users, and broad admin SIDs).

Applies to L3 `admin-token`, encrypted credential material under the L3 data dir, L2 ingest/control token files, workbench handoff JSON, and plugin-side `l3-config.json` when saved from the experiment workbench. The stack fails closed if an existing secret file is world- or group-readable.

Override L3 admin token for automation with `RSI_ADMIN_TOKEN` (still prefer owner-only files for interactive use).

---

## Workbench handoff

After a successful `up`, the CLI writes a versioned JSON handoff (default `~/.penguin/rsi-server/workbench-handoff.json`) containing `l3_url`, scoped `console_token`, `project_id`, `agent_id`, `source_id`, `driver`, and `updated_at`. UEP Workbench resolves this file after saved `l3-config.json` and `PENGUIN_RSI_L3_URL` / `PENGUIN_RSI_CONSOLE_TOKEN`.

From an external harness, use [UEP Skill](../../skills/uep/SKILL.md) or run `node skills/uep/scripts/uep.mjs list` in the repository root. Set `PENGUIN_RSI_HANDOFF_FILE` in both clients for a custom handoff path. The helper reads the credential locally and reports only experiment summaries. If a running service or its credentials do not match, check service ports and the project, source, agent and driver settings before retrying.

The CLI preserves scoped credentials. If the L3 URL, project, agent, source or driver changes, choose a separate `--handoff-file` for the new binding. An invalid or revoked credential will stop startup instead of being replaced with full permissions.

In PenguinHarness, choose **启动本地 RSI 栈** (Start RSI Stack) in the plugin settings to run the same orchestration as `penguin rsi up`.

---

## Examples

**PenguinHarness, Codex driver, default ports**

```bash
penguin rsi up --driver codex --project my_project --agent my_agent
```

**Standalone, auto driver, JSON for scripts**

```bash
pnpm build
node packages/rsi-stack/dist/bin.js up --json
```

**Import the public demo benchmark after `up`**

```bash
uep-rsi benchmark import benchmarks/public/demo-codex-skill
# or explicitly:
uep-rsi benchmark import benchmarks/public/demo-codex-skill \
  --handoff-file ~/.penguin/rsi-server/workbench-handoff.json
```

**Custom data dirs (CI or multiple profiles)**

```bash
uep-rsi up \
  --l3-data-dir /tmp/rsi-l3 \
  --l2-state-dir /tmp/rsi-l2/codex-local \
  --source-id ci-codex
```

Validate benchmark packages in git without a running server:

```bash
pnpm bench:check
```

---

## Environment variables (common)

| Variable | Used for |
| --- | --- |
| `RSI_SERVER_HOME` | Default L3 data directory |
| `RSI_ADMIN_TOKEN` | L3 admin bearer (else read `admin-token` file) |
| `PENGUIN_HOME` | Penguin data root for the `penguin` driver |
| `PENGUIN_RSI_HANDOFF_FILE` | Override handoff JSON path |
| `PENGUIN_RSI_L3_URL` / `PENGUIN_RSI_CONSOLE_TOKEN` | Workbench manual L3 connection |
| `PENGUIN_RSI_SERVER_BIN` / `PENGUIN_RSI_ADAPTER_BIN` | Override `penguin-rsi-server` / `penguin-rsi-adapter` binaries |

---

## 中文速查

| 操作 | PenguinHarness | 独立 UEP |
| --- | --- | --- |
| 启动栈 | `penguin rsi up` | `uep-rsi up`（需先 `pnpm build`） |
| 状态 | `penguin rsi status` | `uep-rsi status` |
| 停止 | `penguin rsi down` | `uep-rsi down` |
| 导入基准 | `penguin rsi benchmark import <目录>` | `uep-rsi benchmark import <目录>` |

- **`--driver auto`**：执行 `codex --version`，成功用 `codex`，否则回退 **`penguin`**。
- **默认端口**：L3 `7373`，L2 `7374`；数据目录 `~/.penguin/rsi-server` 与 `~/.penguin/rsi-adapter/<source_id>`。
- **密钥文件**：POSIX `0600`；Windows 用 `icacls` 仅当前用户可读写。
- **公开示例基准**：`benchmarks/public/demo-codex-skill`；仓库内校验 `pnpm bench:check`。
- **Harbor 子集**：仅独立 CLI 支持 `--id`、`--tasks` 和 `--runs`（2–1000）。官方格式题库不接受这三个参数。
- 从源码运行时，用 `node packages/rsi-stack/dist/bin.js` 替代 `uep-rsi`。协议与权限见[当前协议栈](protocol-stack.zh.md)。
