# UEP Workbench

[中文](README.zh.md)

Self-contained PenguinHarness plugin (`@penguinharness/rsi-experiment-workbench`) that bundles **L3 `rsi-server`** and **L2 `rsi-adapter`**, exposes `penguin rsi` admin commands, HTTP stack controls, a Settings status card, two Agent Skills, and the four-stage **UEP Workbench** (`rsi-experiment`).

## What ships in the npm package

- `dist/index.js` — plugin module (library, routes, status, CLI bindings)
- `dist/rsi-server-bin.js` / `dist/rsi-adapter-bin.js` — bundled stack binaries (`node …/rsi-server-bin.js serve`, etc.)
- `dist/uep-rsi.js` and `workbench/` — bundled project CLI and optional local browser entry
- `skills/rsi-workbench/` — Agent Skill for stack + workbench usage
- `skills/uep-benchmark-extract/` — Agent Skill for extracting benchmark cases from authorized sessions
- `workbenches/rsi-experiment/` — experiment UI (connects to L3 `/console/v1`)
- `ifaces.json` — generated contribution manifest (zero runtime npm dependencies)

## Install or update from the CLI

Installing server modules can interrupt running tasks. Wait for tasks to finish and back up local customizations. For a non-default project, pass `--project-id PROJECT_ID` to each command.

With Penguin CLI 0.2.23, replace `./uep.tgz` with the path to the verified release archive. To replace an older version, add `--overwrite` to the install command.

```sh
penguin plugin install ./uep.tgz --json
penguin plugin list --json
```

CLI 0.2.22 can exit successfully without uploading a large `.tgz`. Extract the verified archive into an empty directory and run `penguin plugin install ./package --json` there, adding `--overwrite` for an upgrade.

Check the package version in the `library` array from `penguin plugin list --json`. UEP includes server modules, so uploading the same package version again sets `installed.unchanged` to `true` and keeps the existing files even with `--overwrite`.

Each Agent has a separate copy of the workbench and Skills. After updating the server library, including via `penguin plugin link`, run the following command for each target Agent. Replace `AGENT_ID` with its ID.

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id AGENT_ID --json
```

In `workbenches`, check `pluginVersion` for `rsi-experiment`. Its calendar `version` can stay the same across plugin releases. Check that `skills` includes both `rsi-workbench` and `uep-benchmark-extract`, then close and reopen the workbench tab. The desktop entry loads `desktop.js` and `desktop.css`.

The running local RSI server supplies the browser UI. If Penguin reports a legacy workbench, wait for active runs to finish, then stop and start the local RSI stack in Penguin's UEP Workbench settings. Close the old page and open a new one from the toolbar. Reloading an existing link keeps using the same server.

## Open the desktop workbench

Open **UEP Workbench** in Penguin. Use **在浏览器打开** to open the same workspace in a browser. External agents can run `uep-rsi open --cwd .` from the project directory. Keep links containing one-time tickets private.

1. Click **启动扫描** to discover authorized local Codex, Penguin, Claude Code and OpenCode sources and sync their global Skills. Unchanged versions are reused. Select a name to optimize the whole Skill or expand its sections to choose one editable target advertised by the adapter. Switching sections within the same version keeps imported tasks and the saved benchmark. Scanning other authorized directories is a separate action.
2. Click **扫描会话**, select 1–32 sessions, and use **让 Penguin 提题** or **导入所选会话** to preview and choose which user request to extract. Review the tasks and scoring rules, then click **生成测试题库**. Local rules deduplicate and split the tasks into training and test sets. Saving the benchmark binds it to the draft. Full sessions are excluded from attribution unless you explicitly select a training session as evidence. Check for sensitive content before saving.
3. Open **自进化引擎** and check the target, optimizer, split and budget on the plan page. Only starting the run dispatches evaluations and may incur costs. Switch between progress and results, or use **返回画布** or Esc to return to the canvas without stopping the run.
4. Review regressions, independent test results and the diff before confirming a write. Rollback requires separate confirmation. When any step fails, use **让 Penguin 协助排查** to inspect or dispatch diagnostics.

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
