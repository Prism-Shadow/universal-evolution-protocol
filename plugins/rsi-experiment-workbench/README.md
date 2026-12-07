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

1. Start the local stack (`penguin rsi up` or **一键启动本机 RSI** in the workbench).
2. The workbench reads `workbench-handoff.json` (from `penguin rsi up`) or saved `l3-config.json` in the Agent workbench state — **credentials stay server-side**; the iframe never receives tokens.
3. Non-loopback L3 URLs require `https://`.

## Build (monorepo)

```bash
pnpm --filter @penguinharness/rsi-experiment-workbench build
pnpm --filter @penguinharness/rsi-experiment-workbench test
node ../../scripts/pack-check.mjs
```

DevDependencies pull workspace `@prismshadow/rsi-*` sources for bundling only; the published tarball has **no** runtime `dependencies`.