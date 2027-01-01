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

## Update in Penguin

Open **设置 → 插件与更新** in the workbench sidebar and select **检查更新**. A dot on Settings indicates an available update or missing Agent components. Select **在 Penguin 中查看更新** to open the current Agent's plugin details. For v0.3.3 and earlier, go directly to **Agents → your Agent → Plugins → UEP Workbench** in Penguin. Check that the package name is `@penguinharness/rsi-experiment-workbench`.

1. **Update the server package.** Save drafts, back up customizations and wait for tasks to finish. Projects on the machine share the package. When a release is available, an administrator on that machine can confirm **Update to v…**. If the index is unavailable or does not list UEP, retry later or use a verified archive with the CLI below. Development links keep using their local directory.
2. **Check the Agent copy.** Penguin prompts separately for each Agent that needs an update. Back up edits to its workbench and Skills before confirming an overwrite. A server-only change can leave all component versions unchanged. In that case, keep the existing copy.
3. **Verify the update.** Close the old tab, reopen the workbench and select **检查更新** again. After an upgrade from v0.3.3, Penguin may still be running the old module, which cannot report its version. If prompted, wait for tasks to finish, restart Penguin and check again. The workbench checks the RSI server, adapter and desktop script only for a local stack connection. If it still prompts you, stop and start the stack in Penguin's UEP settings, then open a fresh browser page.

Checking versions only reads status. Installation, overwrites and restarts require separate actions. The standalone browser page never calls Penguin's plugin APIs.

## Install or update from the CLI

Installing server modules can interrupt running tasks. Wait for tasks to finish and back up local customizations. For a non-default project, pass `--project-id PROJECT_ID` to each command.

With Penguin CLI 0.2.23, replace `./uep.tgz` with the path to the verified release archive. To replace an older version, add `--overwrite` to the install command.

```sh
penguin plugin install ./uep.tgz --json
penguin plugin list --json
```

CLI 0.2.22 can exit successfully without uploading a large `.tgz`. Extract the verified archive into an empty directory and run `penguin plugin install ./package --json` there, adding `--overwrite` for an upgrade.

Check the package version in the `library` array from `penguin plugin list --json`. UEP includes server modules, so uploading the same package version again sets `installed.unchanged` to `true` and keeps the existing files even with `--overwrite`.

Each Agent has a separate copy of the workbench and Skills. On first install or when a copy needs replacing, including during development with `penguin plugin link`, run the following command for each target Agent. Replace `AGENT_ID` with its ID.

```sh
penguin agent plugin add @penguinharness/rsi-experiment-workbench --agent-id AGENT_ID --json
```

In `workbenches`, `pluginVersion` for `rsi-experiment` records the package version at copy time. Its calendar `version` can stay the same across plugin releases. Check that `skills` includes both `rsi-workbench` and `uep-benchmark-extract`, then close and reopen the workbench tab.

## Open the desktop workbench

Open **UEP Workbench** in Penguin. Use **在浏览器打开** to open a private page in your local browser. You can also run `uep-rsi open --cwd .` from the project directory. Keep links containing one-time tickets private.

On the first visit, choose **查看本机来源** and check each driver's scope. Global sources can include content outside the current project. To include a local project, use **选择项目目录** in Penguin. Alternatively, **Choose a local project** in the plugin settings opens the system folder picker and then displays a new review in your local browser. Cancelling the picker leaves connections unchanged.

Choose **确认连接全部** to store local connection settings and credentials, connect the listed sources and recheck existing connections. Choose **暂不连接** to keep using the workbench without connecting them. Confirmation never installs hooks, scans Skills or sessions, starts evaluations or authorizes writes. Refresh and review again if the list changes. If some sources are unavailable, check those drivers and folders before retrying.

In Penguin, the project owner must confirm on the same local page with `experiment:read` and `sources:manage` permissions. A review cannot be transferred to another tab, a saved connection or an environment-configured server. If an older host cannot supply the caller identity, update Penguin or use the local browser entry in the plugin settings.

On your first visit to an empty canvas, **新手引导** highlights seven controls in turn. Click **下一步** or use the arrow keys to browse. Click an available highlighted node to act on it. Browsing alone never starts a scan, evaluation, or write. Click **跳过** or press Esc to dismiss the tour and prevent it from reopening automatically.

Choose **新手引导** in the sidebar to resume at the current step. Open **用户手册** to read about all four stages, click **在画布上看** to locate a stage, or restart the tour from the top of the manual. On narrow screens, expand the sidebar from the upper left.

If the local service is disconnected, click **连接本机工作台** in the guide or the **连接 Agent** panel. After dismissing the desktop notice, use **接入 Agent** on the canvas to reopen the panel.

1. Open **选择 Harness** and select one of the connected sources for this experiment.
2. Check the Adapter and read permissions for the selected source in the connector step.
3. Open **选择优化目标** and click **开始扫描**. Once the scan finishes, click **查看目标** to preview the Skill and confirm its backup.
4. Open **选择历史会话**. Scan on demand or reuse approved snapshots. Preview and save only selected records. Training evidence needs separate consent. Saving unlocks step 5.
5. Open **导入 Benchmark**. Choose a saved suite, paste a public GitHub repository or folder URL under **手动导入**, or pick a local ZIP or folder. **让 Agent 导入** copies a prompt for Penguin to preview the source. Confirm the counts and split before saving. Harbor tasks with a `task.toml`, `instruction.md` and `rubric.md` support text grading. Incomplete rubrics produce a draft. Import never executes repository scripts.
6. In **自进化引擎**, review the target, models, optimizer and budget. Generate the prompt and authorize the launch separately. Use the trusted UEP Skill to claim and monitor it. The canvas shows scored trials. Open the report for independent test results, regressions and the Skill diff.
7. In **应用结果**, review the target, baseline, backup and proof before confirming. An external edit blocks the write. A verified receipt animates the return to step 2 once. Rollback requires separate confirmation.

The new gate requires a mean gain strictly greater than three percentage points across the independent test set. Individual regressions remain visible. Training and test groups may have different sizes.

If the plan shows **执行器未就绪**, check the evaluation model and runner configuration on the server. Click **已修复，重试** to refresh service capabilities and source health. Starting an evaluation still requires separate confirmation.

Each canvas represents one experiment. This browser keeps settings and references to session revisions and benchmarks per service, project and agent. Reloading restores those references. Opening the session panel reads the saved versions. The goal, manual task and rubric edits, unfinished benchmark editor and candidate text stay in the current tab. Save any benchmark you need before closing it. Reloading never resends extraction requests, restores unsubmitted evidence consent or starts evaluations.

You can edit separate canvases in different tabs. If two tabs change the same experiment settings and a conflict appears, copy the current draft to a new canvas before refreshing. Enter the goal and candidate again after changing the Skill or its version. When you opt into full-session evidence, the workbench checks the version you reviewed.

**复制草稿为新画布** reuses the inputs without copying the experiment ID, execution state or evidence consent. Removing a canvas leaves shared resources and server experiments intact. Older snapshots follow the server retention policy. Select a replacement if a revision has expired. Use the lower-right **同步到画布** prompt or **运行记录** to open experiments created by other clients within your current authorization. Dedicated project commands use separate grants.

### Verify a delivery

Check the selected candidate and round. The report counts each regressed case once per split. If a write or rollback times out, use **超时查单** or **回滚查单** to check the result without repeating the write. Review the target and confirm again before retrying. For a version conflict, review the external changes first.

After **导出 Proof Bundle**, check the browser's downloads. If no file appears, click **重新下载 Proof Bundle** or expand **查看 Proof Bundle JSON** to save the generated content manually.

## Local stack

Run this example from the UEP repository root.

```bash
penguin rsi up          # start or reuse the local L3 workbench service
penguin rsi status
penguin rsi benchmark import benchmarks/public/demo-codex-skill
penguin rsi down        # stop when finished
```

Settings → Plugins → **UEP Workbench** controls auto-start, driver, ports and project ID. Auto mode discovers all available local sources. Selecting a driver limits discovery to that driver. Auto-start, the Start action and `penguin rsi up` start or reuse the local L3 service. It is normal for L2 to remain stopped until the first connection is confirmed. Existing adapters can continue running. Refresh checks service and handoff status without scanning local sessions.

For signed-in users, `GET /api/rsi-workbench/version` returns just the `plugin_version` loaded by Penguin. `GET /api/rsi-workbench/stack/status` also checks local services. Older processes may omit `l3.version` or `l2.version`. Start and stop the stack with `POST …/stack/up` and `POST …/stack/down`. These lifecycle routes cannot confirm a source list.

## Development

Run `pnpm check` from the repository root. See [Workbench design](design.md) for visual and interaction choices.

Each GitHub Release includes a generated `manifest.toml` alongside the archive. Submit it to the [official plugin index](https://github.com/Prism-Shadow/penguin-harness-plugins) at the new version path in its first line. After the index publishes, verify the package name, version and `integrity` returned by Penguin.
