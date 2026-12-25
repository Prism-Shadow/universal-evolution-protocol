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

## Update an installed workbench

`penguin plugin link` updates the server library. Each agent uses a separate workbench copy. Once tasks are idle and local customizations are backed up, sync the plugin on each agent using it, then close and reopen the workbench tab.

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id <agent-id>
```

The desktop entry loads `desktop.js` and `desktop.css`. A running library module alone does not verify the agent copy.

## Open the desktop workbench

Open **UEP Workbench** in Penguin. Use the Agent node to select a registered source or authorize a project directory. Use **在浏览器打开** to open the same workspace in a browser. External agents can run `uep-rsi open --cwd .` from the project directory. Keep links containing one-time tickets private.

1. Choose Codex or Claude Code. Scan the authorized project and check the scope and version before importing a whole Skill.
2. Choose a benchmark or edit training questions from session prompts and add independent test cases. Extracting a question does not select the session as evidence. Selected evidence may reach the model.
3. Check the optimizer, split and budget. Only starting the run dispatches evaluations and may incur costs. Switching canvases does not stop a run.
4. Review regressions, independent test results and the diff before confirming a write. Rollback requires separate confirmation.

The server owns experiment history. This browser remembers canvas labels and views, but not unsent drafts. Read access alone does not provide an evaluation runner. Dedicated project commands use separate grants.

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

## Development

Run `pnpm check` from the repository root. See [Workbench design](design.md) for visual and interaction choices.
