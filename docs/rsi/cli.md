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

`open` starts or reuses the local L3 workbench server and opens the default browser. Use `--choose` to ask the desktop for a directory. The standalone page omits the Penguin assistant. The launch link expires after 90 seconds and is single-use. Do not log or share it.

With the default `--driver auto`, the panel lists every detected local source. Global sources may cover directories outside the selected project. A chosen workspace adds the supported project bindings. Review the list and select **确认连接全部** to connect the batch, or **暂不连接** to defer. Reopen it with **查看本机来源**. Selecting a directory, opening a page and refreshing it never confirm a connection. Skill scans, session previews, evaluation and publication require separate actions.

Set `--concurrency` to an integer from 1 to 32. The default is 2. The external Agent must honor the requested concurrency and any lower limit imposed by the executor. The repeat count is independent. Server operators can set `RSI_EXPERIMENT_CONCURRENCY` before launch.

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

In the shared workbench, the first command returns a one-use local link valid for 90 seconds. Review the detected sources before connecting. The link alone grants no permission to start a new adapter or publish a result. An observer can see metadata, progress and scores only. The browser exchanges the fragment for a one-hour project handle and clears the URL. Do not forward the link or log it. The server and adapter bind to loopback on separate ports. Use `--driver claude_code`, `--driver opencode` or `--driver pi` for an authorized non-Codex workspace. Existing dedicated Codex projects, `--read-only` and `--legacy` use the separate Codex project service. Its database can differ from the shared one. A project adapter has no background capture, legacy Skill push or automatic hook installation.

For Penguin, choose **选择本机项目** in UEP Workbench settings. Confirm the reviewed list in the browser, then select a source for this experiment. The legacy `project open --penguin` command issues a single-use `connection_code` for clients that support dedicated Codex project pairing on the same computer and OS account. It expires in 90 seconds. The desktop canvas has no code entry field. Use `project open` for a browser link.

Pass a JSON object via `--stdin` for structured input. The CLI supplies the actual working directory. Benchmark paths resolve against that directory.

| Action | Input and effect |
| --- | --- |
| `open`, `catalog`, `status` | Shared `open` opens a source review. Only run `catalog`, `import`, `plan` or `save-plan` after approval of the specific project source. These commands can start the selected project adapter directly (default Codex). Status probes existing services only. Catalog defaults to exact directory, supports `range=tree` and one-based `page`. |
| `preview` | Supply `session_id` and the same range. Inspect locally before selecting any text. |
| `plan`, `draft` | Supply `scope`, `target_id`, the catalog `version`, up to 12 `excerpts` references and optional `benchmark_id`, `algorithm`, `runs_per_case` (2–50) or `candidate` text. A fixed candidate requests a comparison preview. |
| `save-plan` | Store reviewed references without copying excerpt text. A saved project plan has `can_start: false`. Use a Console handoff for external execution. |
| `show`, `review` | Supply `exp_id` to inspect the saved plan or historical results. |
| `apply`, `rollback` | Supply `exp_id` and the corresponding `confirm` from a fresh review after separate user approval. Only an eligible, verified project result may change the selected project's `SKILL.md`. |
| `stop` | Request shutdown of idle local services. The external Agent manages its own process. |

Dedicated project handoffs have a fixed budget (`dynamic_trials=false`). The baseline and one candidate share the training allocation. Independent tests reserve two sides. The approved maximum is `2 × (training cases + test cases) × runs_per_case`. A missing grade consumes one answer. Regrade the original artifact with the same trial ID. A second answer requires a new plan. Preserve the original machine's checkpoints when upgrading, then review and authorize a fresh handoff. Check `trial_progress.recorded`, `scored` and `max_trials` independently. A historical `budget_status` of `exceeded` or `incompatible` stops further evaluation and new writes.

The project service exposes selection, preview and review. Project `start`, `pause`, `resume` and `cancel` no longer dispatch work. An authorized call returns HTTP 410 (`external_execution_required`). Use the [external handoff](external-handoff.zh.md) for a new experiment.

### Reading historical project results

Both `show` and `review` return a read-only `statistics` object. This projection never enters prompts, candidate selection, score checks or proof issuance.

- `diagnostic.versions` reports coverage by attempt (0 for the baseline). Its whole-version `summary` is null until every planned case is complete. `diagnostic.comparisons` compares each candidate with the baseline on the same completed cases. Check `paired_cases` against `planned_cases`. The paired sets may differ across attempts.
- `holdout` is null before evaluation. It compares the frozen candidate with the baseline. A partial comparison is descriptive and cannot authorize a write.
- Rates are fractions. `full_rate` averages per-case full-credit fractions with equal case weights. `full_rate_delta_pp` is the candidate minus baseline in percentage points. `all_perfect_rate` and `all_zero_rate` count cases with every repeat at full credit or zero. `pooled_stddev` combines within-case sample variances weighted by their degrees of freedom. A zero deviation is compatible with repeated failure.
- Earlier runs may contain `unrounded_score` on a 0–100 scale before display rounding. When a stored 100 cannot be confirmed as exact, dependent rates are null and `unknown_full_cases` reports the gap. The original score fields retain their precision and gate semantics.
- Only `review` includes `statistics.*.cases`. Per-version scores, failures, sample variance, standard deviation, delta and pre-proposal findings are grouped by case. An incomplete case can have scores and null statistics. Undispatched test case IDs are omitted.
- `resources` separates answering and grading on each split from diagnosis and proposal calls by attempt. Totals include measured retries and failed calls. Cached input is part of input. Durations are cumulative milliseconds across calls, including concurrent work.

### Trial accounting and execution evidence

- `show` and `review` include `trial_counts` (recorded, scored, invalid, interrupted and unconfirmed). A valid zero is a score. Failed trials have a null score. Only a complete, validated case for one version increments `completed` by the repeat count. Partial observations never stand in for complete scoring or proof data.
- `evaluation_failure` records the cause separately from `stop_requested` and the runner's `exit_code`.
- `token_usage.trials` covers the evaluated agent, `grader` covers separate grading calls and `model` covers diagnosis and proposal, including invalid and exhausted requests. Input includes cached tokens. Cache splits cover only requests with a valid breakdown. Check `missing_usage` and `missing_cache_split` before comparing totals. Missing amounts are null. Older records are never reconstructed from averages.
- With preview permission, `review` adds `trials`, `evaluation_failure_scope` and `model_calls` when available. The initial request has `retry: 0`. The request ledger records outcome, duration and usage without copying prompts or raw replies. Scoring and model limits remain independent.

Project state lives under `~/.penguin/rsi-projects/<worktree>/<source>/`. Preserve the original evidence for approved historical results. A new external score report cannot authorize publication.

## External evaluation through the portable Skill

The local [UEP Skill](../../skills/uep/SKILL.md) connects an external Agent to the Console. The first five steps still select the Harness, confirm adapter installation, select the Skill and authorized sessions, and import the benchmark. The Agent receiving the step-six prompt runs the selected algorithm, schedules the Student, chooses the final version and reports the results. The server stores and validates records. It never runs an optimizer or calls a Teacher model.

1. Inspect `GET /console/v1/session` for `features.execution` and `features.external_algorithms`. Choose a named algorithm available to the external Agent. The catalog describes algorithms. It does not install them.
2. Use the selected canvas, or create and preview an external plan from the repository root. Substitute your own identifiers.

```bash
node skills/uep/scripts/uep.mjs create SOURCE_ID SKILL_NAME BENCHMARK_ID --canvas-id CANVAS_ID --algorithm skillopt --train-runs 1 --runs 3
node skills/uep/scripts/uep.mjs plan EXP_ID 1
```

3. Review the plan and generate the handoff in Workbench or via the [Console API](external-handoff.zh.md). Creating a plan or copying a prompt does not grant access. Only the owner can authorize the handoff.
4. On the trusted host, pass the value labeled `实验编号` in the prompt as `HANDOFF_ID`. The CLI resolves the experiment, round and plan through the authenticated Console API. Start with `status`. After authorization use `claim` once, then `inputs`. The CLI obtains the scoped capability locally. Never put credentials in a prompt.

```bash
node skills/uep/scripts/uep.mjs handoff HANDOFF_ID --action status
```

5. Use `--action report --report-file PATH` to send one JSON record at a time. Record the training trials and the candidates chosen by the algorithm. Freeze the final version before requesting test IDs through `inputs`. Report both complete test series and finish with `complete`. Use `recheck` after a lost response. The default is one attempt per training case and three per test case for each version. The actual training count depends on the algorithm.
6. Inspect the receipt with `node skills/uep/scripts/uep.mjs report EXP_ID 1`. An external result is unverified and grants no write access. The handoff creates no internal run ID.

### External evaluation batches

On the trusted host, configure the [external evaluator and grader](../../examples/external-evaluator/README.md) once. After claiming the handoff and passing any required preflight, run the baseline and inspect its first redacted training trace.

```bash
tool=examples/external-evaluator/evaluate.mjs
node "$tool" run "$HANDOFF_ID" train baseline
node "$tool" status "$HANDOFF_ID" train baseline | jq '.training[0]'
```

The tool reads the approved version, split, repeats and concurrency through `--action inputs --split train --side baseline`. It alone reports these trials. Repeat `run` to resume an interruption or use `regrade` on saved outputs with missing scores. For a registered candidate replace `baseline` with `candidate V2` using its actual ID. After freezing, use `test` for the two independent arms. Test status exposes counts only.

## Commands

### `up`

The standalone default starts or reuses the local L3 server and prints the discovered sources. Review the list before repeating the command with its revision. Only the confirmed batch registers sources and starts L2. A changed list requires a fresh review.

```bash
penguin rsi up
uep-rsi up
# After reviewing the listed sources, paste the revision when prompted.
read -r REVIEWED_REVISION
uep-rsi up --confirm-sources "$REVIEWED_REVISION"
```

The standalone stack checks the existing L2 through authenticated `GET /v1/info` before registration. Its v1 reply must match the requested `source_id`, `harness_type`, `extensions.binding.project_id` and `extensions.binding.agent_id`. The default local agent is `default_agent`. A conflicting or unverifiable live adapter blocks both startup and shutdown. For upgrades, stop older daemons with their matching CLI before replacing the packages. Parent watching applies only to newly started daemons.

For a noninteractive review, `up --json` returns `discovery.sources` and `discovery.revision`. A successful preview reports `l2.status = "not_started"` and does not confirm connections. Use the same flags and the reviewed revision to connect. Check `connected_sources` and `unavailable_sources` in the result. Keep human approval separate from the command that reads the list.

After connection, human output includes L3/L2 URLs, `source_id`, `project_id`, resolved `driver`, `handoff_file`, optional Codex hook status, and optional `active_skills` count from the console API.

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

### `session read <source_id> <session_id>`

Read a redacted session through the authorized console. Add `--revision <positive integer>` to read a specific imported snapshot without contacting the live source. This requires both `experiment:read` and `experiment:run`. If the revision is missing or does not match, the command fails. Omitting the flag keeps the usual live preview behavior on supported sources.

```bash
penguin rsi session read codex-local example-session --revision 2 --format markdown
uep-rsi session read codex-local example-session --revision 2 --format markdown
```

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

Local `harbor_ref` imports reference files on the server host. Set `RSI_HARBOR_ROOTS` **before starting the server** to the absolute paths of trusted dataset directories, separated by `:` on Unix or `;` on Windows. Use only directories the operator controls. The CLI, Penguin and UEP Skill use the same policy. For example, on a stopped standalone stack:

```bash
RSI_HARBOR_ROOTS="$PWD/harbor-dataset" uep-rsi up
uep-rsi benchmark import ./harbor-dataset \
  --id sql-subset --tasks sql-1,sql-2 --runs 2
```

The server checks directory boundaries at import and whenever it loads an existing reference. An empty list disables local references (`403 harbor_root_not_allowed`). Restart the server to change the list. Workbench uploads and server-managed GitHub Releases work without this setting.

Include either `rubric.md` or `rubric/README.md` per task to preserve its UTF-8 grading instructions in the snapshot. Without either file the snapshot describes the Harbor verifier. Harbor still uses the task's own verifier for scoring.

`--tasks` accepts comma-separated IDs or a task list file. `--runs` accepts integers from 2 to 1000. Official benchmarks reject all three options. To import a full Harbor dataset with its defaults, use either client without these flags.

---

## Shared flags (`up`, `status`, `down`)

| Flag | Default | Description |
| --- | --- | --- |
| `--driver <kind>` | `auto` | L2 harness driver, one of `auto`, `codex`, `penguin`, `claude_code`, `opencode`, or `pi` |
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
| `--cwd <directory>` | unset | Include workspace bindings in the review |
| `--confirm-sources <revision>` | unset | Connect exactly the batch approved by the user |
| `--install-hooks` | on for explicit single-driver Codex startup | Install Codex Stop hooks after L2 starts |
| `--no-install-hooks` | — | Skip Codex hook installation |

---

## Driver selection (`--driver`)

| Value | Behavior |
| --- | --- |
| `penguin` | L2 uses the Penguin disk reader (`web.db` + JSONL + Skill dirs under `~/.penguin/data` or `PENGUIN_HOME`). |
| `codex` | L2 uses the Codex CLI driver (`codex` on `PATH`, `~/.codex` or `--codex-home`). |
| `claude_code`, `opencode`, `pi` | Use the matching installed harness and its configured data directory. |
| `auto` | Discover available local drivers, show their scopes and wait for confirmation. |

The workbench offers up to five global drivers. Project bindings are available for Codex, Claude Code, OpenCode and Pi. An empty list leaves the panel usable. Managed connections are pull-only and install no hooks. An explicit `uep-rsi up --driver NAME` without a workspace is a direct request for that single adapter. Use `open --driver NAME` for a browser review first.

For an explicit single-driver `up --driver codex`, the CLI defaults to installing observation hooks unless you pass `--no-install-hooks`. Skipping hooks still allows discovery and synchronization of recent sessions from the configured Codex home to local L3.

---

## Secret files and ACLs

Token and handoff files are written **owner-only**:

- **POSIX**: mode `0600`; group/other bits must be clear.
- **Windows**: `icacls` strips inheritance and grants full control only to the current user (removes `Everyone`, Users, Authenticated Users, and broad admin SIDs).

Applies to L3 `admin-token`, encrypted credential material under the L3 data dir, L2 ingest/control token files, workbench handoff JSON, and plugin-side `l3-config.json` when saved from the experiment workbench. The stack fails closed if an existing secret file is world- or group-readable.

Override L3 admin token for automation with `RSI_ADMIN_TOKEN` (still prefer owner-only files for interactive use).

---

## Workbench handoff

After a successful `up`, the CLI writes a versioned JSON handoff (default `~/.penguin/rsi-server/workbench-handoff.json`) containing `l3_url`, scoped `console_token`, `project_id`, `agent_id`, `source_id`, `driver`, and `updated_at`. The file can exist before any adapter starts. Use `connected_sources` to check which sources just connected. The primary driver may already be serving an earlier approved binding. UEP Workbench resolves this file after saved `l3-config.json` and `PENGUIN_RSI_L3_URL` / `PENGUIN_RSI_CONSOLE_TOKEN`.

From an external harness, use [UEP Skill](../../skills/uep/SKILL.md) or run `node skills/uep/scripts/uep.mjs list` in the repository root. Set `PENGUIN_RSI_HANDOFF_FILE` in both clients for a custom handoff path. The helper reads the credential locally and reports only experiment summaries. If a running service or its credentials do not match, check service ports and the project, source, agent and driver settings before retrying.

The CLI preserves scoped credentials. Managed sources on the same project and agent can share a handoff. If the L3 URL, project, agent or a dedicated single-source binding changes, choose a separate `--handoff-file` for the new binding. An invalid or revoked credential will stop startup instead of being replaced with full permissions.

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

- **`--driver auto`** 默认发现全部可用来源。核对清单后点 **确认连接全部**。独立 CLI 在同一条 `up` 命令后加 `--confirm-sources <清单版本>`。变更范围后需重新确认。
- **默认端口**：L3 `7373`，L2 `7374`；数据目录 `~/.penguin/rsi-server` 与 `~/.penguin/rsi-adapter/<source_id>`。
- **密钥文件**：POSIX `0600`；Windows 用 `icacls` 仅当前用户可读写。
- **公开示例基准**：`benchmarks/public/demo-codex-skill`；仓库内校验 `pnpm bench:check`。
- 导入本地 Harbor 目录前，在服务端启动时指定受信题库，例如 `RSI_HARBOR_ROOTS="$PWD/harbor-dataset" uep-rsi up`。未配置时本地引用默认关闭。变更配置后需重启服务，工作台上传和 Release 导入不受影响。
- 仅独立 CLI 支持 Harbor 子集参数 `--id`、`--tasks` 和 `--runs`（2–1000）。官方格式题库不接受这三个参数。
- 从源码运行时，用 `node packages/rsi-stack/dist/bin.js` 替代 `uep-rsi`。协议与权限见[当前协议栈](protocol-stack.zh.md)。
