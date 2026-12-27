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

The running local RSI server supplies the browser UI. If Penguin reports a legacy workbench, wait for active runs to finish, then stop and start the local RSI stack in Penguin's UEP Workbench settings. Close the old page and open a new one from the toolbar. Reloading an existing link keeps using the same server.

## Open the desktop workbench

Open **UEP Workbench** in Penguin. Use **在浏览器打开** to open the same workspace in a browser. External agents can run `uep-rsi open --cwd .` from the project directory. Keep links containing one-time tickets private.

If the local service is disconnected, click **连接本机工作台** in the guide or the **连接 Agent** panel. After dismissing the desktop notice, use **接入 Agent** on the canvas to reopen the panel.

1. Click **启动扫描** to discover authorized local Codex, Penguin, Claude Code and OpenCode sources and sync their global Skills. Unchanged versions are reused. Select a name to optimize the whole Skill or expand its sections to choose one editable target advertised by the adapter. Switching sections within the same version keeps imported tasks and the saved benchmark. Scanning other authorized directories is a separate action.
2. Click **扫描会话**, select 1–32 sessions, and use **让 Penguin 提题** or **导入所选会话** to preview and choose which user request to extract. Review the tasks and scoring rules, then click **生成测试题库**. Local rules deduplicate and split the tasks into training and test sets. Saving the benchmark binds it to the draft. Full sessions are excluded from attribution unless you explicitly select a training session as evidence. Check for sensitive content before saving.
3. Open **自进化引擎** and check the target, optimizer, split and budget on the plan page. Only starting the run dispatches evaluations and may incur costs. Switch between progress and results, or use **返回画布** or Esc to return to the canvas without stopping the run.
4. Review regressions, independent test results and the diff before confirming a write. Rollback requires separate confirmation. When any step fails, use **让 Penguin 协助排查** to inspect or dispatch diagnostics.

When creating a benchmark manually, add at least one question to each split and keep the counts within one of each other. Duplicate warnings above the save button identify both questions by split and number.

If the plan shows **执行器未就绪**, check the evaluation model and runner configuration on the server. Click **已修复，重试** to refresh service capabilities and source health. Starting an evaluation still requires separate confirmation.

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
