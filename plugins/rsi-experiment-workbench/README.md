# RSI Experiment Workbench

[中文](README.zh.md)

Self-contained PenguinHarness plugin (`@penguinharness/rsi-experiment-workbench`) that bundles **L3 `rsi-server`** and **L2 `rsi-adapter`**, exposes `penguin rsi` admin commands, HTTP stack controls, a Settings status card, an Agent Skill, and the four-stage **RSI Experiment Workbench** (`rsi-experiment`).

## What ships in the npm package

- `dist/index.js` — plugin module (library, routes, status, CLI bindings)
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — bundled stack binaries (`node …/rsi-server-bin.js serve`, etc.)
- `skills/rsi-workbench/` — Agent Skill for stack + workbench usage
- `workbenches/rsi-experiment/` — experiment UI (connects to L3 `/console/v1`)
- `ifaces.json` — generated contribution manifest (zero runtime npm dependencies)

## Local stack

Run this example from the UEP repository root.

```bash
penguin rsi up          # start / attach (uses Settings defaults)
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # stop when finished
```

Settings → Plugins → **RSI Experiment Workbench** controls the same stack (auto-start, driver, ports, project id) and offers **Start / Stop / Refresh** actions.

HTTP (signed-in user): `/api/rsi-workbench/stack/status`, `POST …/stack/up`, `POST …/stack/down`.

## Workbench connection

1. Start the local stack (`penguin rsi up` or **启动本机 RSI** in the workbench).
2. The workbench reads `workbench-handoff.json` (from `penguin rsi up`) or saved `l3-config.json` in the Agent workbench state — **credentials stay server-side**; the iframe never receives tokens.
3. Non-loopback L3 URLs require `https://`.

The workbench renews its lease via `POST /api/rsi-workbench/stack/heartbeat` and releases it via `POST /api/rsi-workbench/stack/release`. With auto-start off, the plugin checks for idle shutdown five seconds after the last lease is released or detected as expired. It defers shutdown while an experiment is running.

## Choose a target scope

Check the scope in the source's Targets list. Different scopes may contain Skills with the same name. Experiments, deployments and rollbacks retain the selected scope. A repository Skill experiment needs a live source that supports evaluation in that scope. Use cached replicas for inspection only. Never substitute the default Skill when the scoped source is unavailable.

A Codex adapter can expose `$CODEX_HOME/AGENTS.md` in `global`. To register `repo:demo`, an operator can set `RSI_ADAPTER_CODEX_REPOS='{"demo":{"root":"/srv/demo"}}'` on the adapter. This exposes the repository root's `AGENTS.md` to authorized readers and lets L3 store a copy. Check it for sensitive content before registration. To manage repository Skills as well, add `"skills":true` to the entry and provide an existing, non-symlinked `.agents/skills` directory.

`context_memory:AGENTS.md` is read-only. The workbench offers no experiment, deployment or rollback controls for it. When Penguin supplies caller metadata, only a human project owner can operate the workbench. Older hosts that omit this metadata must enforce access at the host boundary.

## Run an experiment from the system diagram

1. Select a connected source in **Harness**. Import or select a **Benchmark** with at least two cases for the diagnostic and holdout splits.
2. Choose a Skill in **Targets**, check the benchmark, repeat count and evaluation environment, then create the experiment. The server chooses the default environment.
3. Open the **RSI engine** and run the entire round or one stage at a time. Runs can incur model charges. Choose **暂停运行** (Pause) and wait for **已暂停** (Paused). Completed stages retain their results. Choose **继续** (Continue) to resume the current stage. Inspecting an earlier event leaves the experiment running. Return to the current step to resume following it.
4. Compare the diagnostic and holdout means on a 100-point scale and review regressions and proof in the verification view. Writeback requires separate approval. Edit unlocked splits in the RSI engine. Export proof bundles and roll back deployed versions in the verification view.

Run history groups events by experiment and round. Live events come from `/console/v1/runs/:runId/events`. History comes from `/console/v1/experiments/:expId/rounds/:round/timeline`. When an older L3 lacks the history route, the workbench flags the missing events and retains available stage and verification results.

## Review conversations and ask questions

- In **Traces**, open a session to read the conversation in order, copy messages and expand tool names. Jump between turns using the outline or the narrow-screen picker. Extraction starts with the first question outside project and environment context. Use **选为提题轮次** to choose another turn. Only checked sessions in the current filter are included. Review the prompt and rubric before importing.
- Expand a Skill in **Targets** to browse its `SKILL.md` outline in document order and inspect bundled files. Pick the entire Skill or an available section for an experiment. Reference files are read-only.
- Open **Penguin 助手** in the lower right to check experiment readiness, review the displayed round’s progress and scores, or inspect up to three holdout cases with the largest drops. Copy the local brief with **复制简报** or append it to your draft with **插入提问**. The brief excludes case IDs, transcripts and service addresses. Reopen it at any time during a conversation.
- **Agent** is on by default. Click the model name above the composer for Penguin's project model picker. Switching model or mode starts a fresh session and leaves older messages visible. This selects the assistant model only. Evaluations use the experiment environment. Turn Agent off for text-only chat.
- Try “Create an experiment for skill:review with benchmark demo, run the full evaluation and analyze regressions.” The agent can inspect the displayed round, create and select an experiment, and run a single stage or a full evaluation. Creation defaults to the strict gate, two runs per case and the default algorithm. Keep the page open for tool calls. After two minutes an unfinished evaluation continues in the background. Ask again for its status.
- Tool results can share source, target, experiment and benchmark identifiers, scores and gate summaries with the selected model. The workbench omits credentials, transcripts, case content and raw evaluation output. A question may incur several model calls and evaluation charges. Deploy, override and rollback require a separate confirmation dialog. An override also requires a reason.
- At workbench widths of 1160 px and above, the assistant docks beside the diagram or trace list. Use the expand button for a full conversation view. Enter sends, Shift + Enter inserts a line break and Escape exits the expanded view or minimizes the panel. Minimizing retains the conversation. Reloading resets the panel while the host retains its session history.

This plugin provides only `rsi-experiment`. PenguinHarness distributes the separate `benchmark` workbench through `@penguinharness/rsi-workbench`, with its own installation and data.

## Development

Run `pnpm check` from the repository root. See [Workbench design](design.md) for visual and interaction choices.
