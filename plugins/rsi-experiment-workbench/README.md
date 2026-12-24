# UEP Workbench

[中文](README.zh.md)

Self-contained PenguinHarness plugin (`@penguinharness/rsi-experiment-workbench`) that bundles **L3 `rsi-server`** and **L2 `rsi-adapter`**, exposes `penguin rsi` admin commands, HTTP stack controls, a Settings status card, an Agent Skill, and the four-stage **UEP Workbench** (`rsi-experiment`).

## What ships in the npm package

- `dist/index.js` — plugin module (library, routes, status, CLI bindings)
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — bundled stack binaries (`node …/rsi-server-bin.js serve`, etc.)
- `dist/uep-rsi.js` and `workbench/` — bundled project CLI and optional local browser entry
- `skills/rsi-workbench/` — Agent Skill for stack + workbench usage
- `workbenches/rsi-experiment/` — experiment UI (connects to L3 `/console/v1`)
- `ifaces.json` — generated contribution manifest (zero runtime npm dependencies)

## Open a local project in Penguin

1. Choose **本机项目** in UEP Workbench. Copy the bundled Node 24+ command and run it in the target directory. If a current CLI is already installed, `uep-rsi project open --penguin` also works. Add `--read-only` for progress and scores only.
2. Enter the one-use code on the same machine within 90 seconds. Keep it private. The connection belongs to the redeeming page for up to one hour. Reconnect after a page reload, disconnect or service restart.
3. Match the Skill path and select relevant excerpts. Review the benchmark, runtime and budget. Opening a project and previewing a plan do not start evaluation. Pause or resume the same run under **运行记录**. Resume rechecks the inputs and budget. Unconfirmed work is never replayed automatically.
4. To import an existing benchmark, replace the command suffix with `project import --dir PATH` and refresh. The project service owns the run, history and rollback. The CLI, Penguin and optional local browser page share experiment IDs. Closing a view does not cancel the run.

Project connections are separate from the system diagram's selected Console. The host uses a directory-bound local grant and never forwards project sessions, Skills or grants to the remote Console. A worktree and Codex home identify the shared local instance. See [project mode](../../docs/rsi/cli.md#project-mode).

## Local stack

Run this example from the UEP repository root.

```bash
penguin rsi up          # start / attach (uses Settings defaults)
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # stop when finished
```

Settings → Plugins → **UEP Workbench** controls the same stack (auto-start, driver, ports, project id) and offers **Start / Stop / Refresh** actions.

HTTP (signed-in user): `/api/rsi-workbench/stack/status`, `POST …/stack/up`, `POST …/stack/down`.

## Workbench connection

1. Start the local stack (`penguin rsi up` or **启动本机 RSI** in the workbench).
2. The workbench reads `workbench-handoff.json` (from `penguin rsi up`) or saved `l3-config.json` in the Agent workbench state — **credentials stay server-side**; the iframe never receives tokens.
3. Non-loopback L3 URLs require `https://`.

The workbench renews its lease via `POST /api/rsi-workbench/stack/heartbeat` and releases it via `POST /api/rsi-workbench/stack/release`. With auto-start on, the plugin keeps the local stack running. With auto-start off, L3 shuts the managed stack down five seconds after the last lease is released or detected as expired. It defers shutdown while an experiment is running.

## Choose a target scope

Check the scope in the source's Targets list. Different scopes may contain Skills with the same name. Experiments, deployments and rollbacks retain the selected scope. A repository Skill experiment needs a live source that supports evaluation in that scope. Use cached replicas for inspection only. Never substitute the default Skill when the scoped source is unavailable.

A Codex adapter can expose `$CODEX_HOME/AGENTS.md` in `global`. To register `repo:demo`, an operator can set `RSI_ADAPTER_CODEX_REPOS='{"demo":{"root":"/srv/demo"}}'` on the adapter. This exposes the repository root's `AGENTS.md` to authorized readers and lets L3 store a copy. Check it for sensitive content before registration. To manage repository Skills as well, add `"skills":true` to the entry and provide an existing, non-symlinked `.agents/skills` directory.

`context_memory:AGENTS.md` is read-only. The workbench offers no experiment, deployment or rollback controls for it. When Penguin supplies caller metadata, only a human project owner can operate the workbench. Older hosts that omit this metadata must enforce access at the host boundary.

## Run an experiment from the system diagram

1. Select a connected source in **Harness**. Import or select a **Benchmark** with at least two cases for the training (`diagnostic`) and test (`holdout`) sets.
2. Choose a Skill in **Targets**, check the benchmark, optimizer (`SkillOpt` recommended by default for compatible whole Skills, or switch to `UEPOpt`, `GEPA`, `Reflexion`, or an external driver), repeat count and evaluation environment, then create the experiment. The server chooses the default environment.
3. Whole Skills on current services default to **自动验证与纠错**. Review the training and test set split, optimizer, repeats, reserved trials and extra model retries in the RSI engine. Only confirmation starts potentially billable work. Diagnosis can stop at attribution or propose V1 and one corrective V2. Fixed comparison uses a supplied SKILL.md. Observation and fixed comparison never publish. Older services, Skill sections and other targets retain the manual stage workflow.
4. Compare the training and test set means on a 100-point scale and review regressions and proof in the verification view. Writeback requires separate approval. Edit unlocked splits in the RSI engine. Export proof bundles and roll back deployed versions in the verification view.

The **验证报告** panel in the trajectory and delivery views compares fully paired results and shows individual repeats, sample variance and standard deviation, attribution, repairs, retries, usage by stage and cache split, version differences and proof state. Missing measurements stay unknown. Historical reports use stored evidence without rerunning anything.

Run history groups events by experiment and round. Live events come from `/console/v1/runs/:runId/events`. History comes from `/console/v1/experiments/:expId/rounds/:round/timeline`. When an older L3 lacks the history route, the workbench flags the missing events and retains available stage and verification results.

## Review conversations and ask questions

- In **Traces**, open a session to read the conversation in order, copy messages and expand tool names. Jump between turns using the outline or the narrow-screen picker. Extraction starts with the first question outside project and environment context. Use **选为提题轮次** to choose another turn. Only checked sessions in the current filter are included. Review the prompt and rubric before importing.
- Expand a Skill in **Targets** to browse its `SKILL.md` outline in document order and inspect bundled files. Pick the entire Skill or an available section for an experiment. Reference files are read-only.
- Open **Penguin 助手** in the lower right to check experiment readiness, review the displayed round’s progress and scores, or inspect up to three test set cases with the largest drops. Copy the local brief with **复制简报** or append it to your draft with **插入提问**. The brief excludes case IDs, transcripts and service addresses. Reopen it at any time during a conversation.
- **Agent** is on by default. Click the model name above the composer for Penguin's project model picker. Switching model or mode starts a fresh session and leaves older messages visible. This selects the assistant model only. Evaluations use the experiment environment. Turn Agent off for text-only chat.
- The agent can inspect resources and rounds and create an experiment. Only the user can confirm a verification plan in the workbench. In manual mode the agent can run single stages or the whole round. The page waits up to two minutes. Check progress again if the run continues in the background.
- Tool results can share source, target, experiment and benchmark identifiers, scores and gate summaries with the selected model. The workbench omits credentials, transcripts, case content and raw evaluation output. A question may incur several model calls and evaluation charges. Deploy, override and rollback require a separate confirmation dialog. An override also requires a reason.
- At workbench widths of 1160 px and above, the assistant docks beside the diagram or trace list. Use the expand button for a full conversation view. Enter sends, Shift + Enter inserts a line break and Escape exits the expanded view or minimizes the panel. Minimizing retains the conversation. Reloading resets the panel while the host retains its session history.

This plugin provides only `rsi-experiment`. PenguinHarness distributes the separate `benchmark` workbench through `@penguinharness/rsi-workbench`, with its own installation and data.

## Development

Run `pnpm check` from the repository root. See [Workbench design](design.md) for visual and interaction choices.
