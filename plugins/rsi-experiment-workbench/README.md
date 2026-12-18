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

```bash
penguin rsi up          # start / attach (uses Settings defaults)
penguin rsi status
penguin rsi down
penguin rsi benchmark import ./path/to/official-benchmark
```

Settings → Plugins → **RSI Experiment Workbench** controls the same stack (auto-start, driver, ports, project id) and offers **Start / Stop / Refresh** actions.

HTTP (signed-in user): `/api/rsi-workbench/stack/status`, `POST …/stack/up`, `POST …/stack/down`.

## Workbench connection

1. Start the local stack (`penguin rsi up` or **启动本机 RSI** in the workbench).
2. The workbench reads `workbench-handoff.json` (from `penguin rsi up`) or saved `l3-config.json` in the Agent workbench state — **credentials stay server-side**; the iframe never receives tokens.
3. Non-loopback L3 URLs require `https://`.

## Run an experiment from the system diagram

1. Select a connected Codex source in **Harness**. Import or select a **Benchmark** with at least two cases for the diagnostic and holdout splits.
2. Choose a Skill in **Targets**, check the benchmark, repeat count and evaluation environment, then create the experiment. The server chooses the default environment.
3. Open the **RSI engine** and run the entire round or one stage at a time. Runs can incur model charges. Inspecting an earlier event leaves the experiment running. Return to the current step to resume following it.
4. Compare the diagnostic and holdout means on a 100-point scale and review regressions and proof in the verification view. Writeback requires separate approval. Edit unlocked splits in the RSI engine. Export proof bundles and roll back deployed versions in the verification view.

Run history groups events by experiment and round. Live events come from `/console/v1/runs/:runId/events`. History comes from `/console/v1/experiments/:expId/rounds/:round/timeline`. When an older L3 lacks the history route, the workbench flags the missing events and retains available stage and verification results.

## Review conversations and ask questions

- In **Traces**, open a session to read the conversation in order, copy messages and expand tool names. Jump between turns using the outline or the narrow-screen picker. Extraction starts with the first question outside project and environment context. Use **选为提题轮次** to choose another turn. Only checked sessions in the current filter are included. Review the prompt and rubric before importing.
- Expand a Skill in **Targets** to browse its `SKILL.md` outline in document order and inspect bundled files. Pick the entire Skill or an available section for an experiment. Reference files are read-only.
- Open **Penguin 助手** in the lower right. At workbench widths of 1160 px and above, the assistant docks beside the diagram or trace list. Use the expand button for a full conversation view. Enter sends, Shift + Enter inserts a line break and Escape exits the expanded view or minimizes the panel. Sending uses the project's default model and may incur charges. The host creates a text-only session with tools denied. The workbench does not automatically attach experiments or trace data. Minimizing retains the conversation. Reloading resets the panel while the host retains its session history.

This plugin provides only `rsi-experiment`. PenguinHarness distributes the separate `benchmark` workbench through `@penguinharness/rsi-workbench`, with its own installation and data.

## Build (monorepo)

For UI changes, follow the [Workbench design guidelines](design.md) for colors, component states, layout, and motion.

```bash
pnpm --filter @penguinharness/rsi-experiment-workbench build
pnpm --filter @penguinharness/rsi-experiment-workbench test
node ../../scripts/pack-check.mjs
```

DevDependencies pull workspace `@prismshadow/rsi-*` sources for bundling only; the published tarball has **no** runtime `dependencies`.
