---
name: rsi-workbench
description: Connect PenguinHarness to RSI Workbench, import authorized conversations and Skills, and run local Target or Skill experiments.
version: 2026.12.16.1
---

# RSI Experiment Workbench

Check `penguin exec rsi.status --json` first. Reuse the existing stack and binding. For a status request, stop after inspection. Start with `penguin exec rsi.up --json` only when authorized, since startup may install hooks or synchronize sessions. Keep credentials in the local handoff.

For a request to improve a Skill in the current working directory, use the **uep** skill or `uep-rsi project open` from that directory. This opens the project-specific Workbench with local Codex metadata only. Do not start the bulk workflow below for a project request. If the project command is unavailable, explain that it requires the standalone project-capable UEP runtime.

## Import only the requested data

Use the selected source and authorized session. The Workbench bridge accepts `POST /workbench/sessions/ingest` with `source_id`, `harness_type`, `session_id`, `workspace`, `active_skills` and `messages` containing `role` and `text`. Use `POST /workbench/sync` only if broader synchronization was requested. Do not copy Skills between harnesses or upload unrelated history without authorization.

## Run and review

Select the intended turns in Traces or import a benchmark with `penguin exec rsi.benchmark.import <dir>`. Verify the source, target, benchmark split, environment and gate policy before starting a paid run. If a request is interrupted, inspect the existing round before retrying.

Report diagnostic and holdout results separately from the gate decision and actual write-back. Stop on rejection or failure. Deploy an approved candidate only on explicit request. Leave overrides to an authorized human. Retain the backup or restore reference for a requested rollback.
