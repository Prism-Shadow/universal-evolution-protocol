# Isolated Codex experiments

## Match the local CLI

Run these commands from the repository root with Docker running and Codex logged in.
Use a fresh stack or stop the previous one before changing the model or CLI version.

```sh
pnpm build
sh docker/rsi-codex-cell/build.sh --local
export RSI_EXPERIMENT_MODEL_DRIVER=codex-cli
export RSI_EXPERIMENT_MODEL=gpt-6-luna
node packages/rsi-stack/dist/bin.js up --driver codex --no-install-hooks
```

The build reads `codex --version` and installs that exact npm release into
`rsi-codex-cell:<version>`. Only the Dockerfile directory is used as build context.
At startup each service resolves the local Docker image ID and checks the executable
inside that image against the host CLI. The check runs offline without credentials.
The service pins the ID until restart. Rebuild with `--local` and restart both services
after updating Codex. A missing image or version mismatch prevents startup.

The CLI driver requires a file-based Codex login. L3 reads `auth.json` from
`RSI_EXPERIMENT_CODEX_HOME`, the stack's `--codex-home`, or the default Codex home.
L2 uses its configured adapter home. Login refreshes inside a cell are discarded.
Leave `RSI_EXPERIMENT_MODEL_URL`, `RSI_EXPERIMENT_MODEL_API_KEY` and
`RSI_EXPERIMENT_DRIVERS_MODULE` unset. Model calls use the account's quota.

## Isolation boundary

Every task, grade, diagnosis and proposal gets a new container, workspace, HOME and
CODEX_HOME. The runner copies only the login file from the credential source.
It mounts no host home, repositories, hooks, MCP configuration, memories, sessions
or unrelated Skills. The CLI can still include built-in capabilities. Task cells
receive the benchmark workspace and the explicitly selected baseline or candidate.
Model calls receive their JSON input via stdin and retain no cell archive.
Evaluation archives remain under the service's private data directory.
Containers need network access for inference and can read their temporary login copy.
Use a trusted image and a dedicated test account for untrusted workloads.

The adapter still reads the configured source to discover targets and apply approved
changes. For a disposable test, pick a separate `--codex-home` containing only a copy
of `auth.json` and a test Skill. Use separate service data directories and ports when
another stack is running. The `--no-install-hooks` option leaves the source hooks alone.

## Experiment settings

Omit `runtime` and `eval_environment` to use the configured model with medium reasoning
in L3's `platform_mirror`. For `target_harness`, L3 checks the authenticated
`/v1/info` extension `codex_cell` for a matching L2 model and version before sending
cases. Harbor runs through its own runner and requires the existing HTTP model path.

Only diagnostic runs pass bounded model output, grader feedback and observed asset
information to diagnosis. Skill proposals must supply a change and expected behavior
for each cluster. Under `score_strict`, reference evaluations must improve diagnosed
cases below 100 without diagnostic regressions before the private holdout runs.
The holdout still determines approval.

## Existing HTTP model deployments

The default driver remains `openai-compatible`. Running
`sh docker/rsi-codex-cell/build.sh` without arguments builds the release pinned
in `VERSION`. Override the adapter image with `--eval-image` or `RSI_EVAL_IMAGE`
and the L3 mirror image with `RSI_EXPERIMENT_EVAL_IMAGE`. In CLI mode L3 also
accepts `RSI_EVAL_IMAGE` as its fallback. Use only images you trust.

## Isolated Harbor jobs

For a Codex Skill and a trusted Harbor benchmark, L3 can share one explicitly
selected provider with the Docker task agent. The provider must serve both
`/chat/completions` with JSON mode for L3 and `/responses` for Codex. Give the
base URL including its API prefix. Do not append either method path.

Create an owner-only file outside the task directory containing `apikey` and
`base_url`, or the pair `OPENAI_API_KEY` and `OPENAI_BASE_URL`. Use a dedicated
experiment key. The server parses the file as data and ignores unrelated fields.
Leave other L3 model URLs, keys and external driver modules unset.

The optional Python base below preinstalls the CLI for compatible tasks. Use a
reviewed copy of the task with this base in its Dockerfile before importing it.
Keep the same task image, network policy and verifier on both sides.

```sh
sh docker/rsi-codex-cell/build.sh --local
version=$(codex --version | cut -d ' ' -f 2)
docker build --build-arg CODEX_VERSION="$version" \
  -f docker/rsi-codex-cell/Dockerfile.harbor \
  -t "rsi-office-codex:$version" docker/rsi-codex-cell

export RSI_EXPERIMENT_ENV_FILE="$HOME/.env-rsi"
export RSI_EXPERIMENT_MODEL=deepseek-flash
export RSI_HARBOR_CODEX_VERSION="$version"
export RSI_HARBOR_CONCURRENCY=1
export RSI_HARBOR_BIN="$(command -v harbor)"
node packages/rsi-stack/dist/bin.js up --driver codex --no-install-hooks \
  --codex-home "$HOME/uep-test/skill-source"
```

Use a fresh source directory with only the selected Skills under `skills/`.
Choose separate data directories and ports for concurrent stacks. Restart L3
after changing the file or model. New experiments check the runner and model
before accepting work. Each completed trial must report the configured model
and, if pinned, the requested Codex version. Concurrency applies per Harbor job.
The two frozen holdout jobs run concurrently, so allow capacity for both.

With Harbor 0.27.0 the installed Codex agent uses
`--dangerously-bypass-approvals-and-sandbox` inside the Docker task container.
Review the benchmark, run only trusted tasks and restrict network access.
L3 creates a separate temporary home per job. Harbor passes a temporary
`auth.json` and provider settings to the agent. Container code can access this
key. Keep personal credentials, source repositories and the Docker socket out
of task mounts. Job homes are removed on exit and stale ones on L3 restart.
Treat Harbor logs, traces and benchmark artifacts as private.
