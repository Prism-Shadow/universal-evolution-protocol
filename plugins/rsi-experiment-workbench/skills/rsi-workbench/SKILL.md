---
name: rsi-workbench
description: Connect PenguinHarness to UEP Workbench, import authorized conversations and Skills, and run local Target or Skill experiments.
version: 2026.12.23.1
---

# UEP Workbench

Check `penguin exec rsi.status --json` first. Reuse the existing stack and binding. For a status request, stop after inspection. Start with `penguin exec rsi.up --json` only when authorized, since startup may install hooks or synchronize sessions. Keep credentials in the local handoff.

For a Skill in the current directory, open **本机项目** and use the bundled command in that directory or ask the **uep** skill for `project open --penguin`. Add `--read-only` for progress and scores. Share the short-lived code privately with the requesting user only. Never copy it into logs, issues or reports. The project service retains the same runs and history for the CLI, the optional browser and Penguin. Use project operations for this workflow. Never sync unrelated sessions to the selected Console.

## Import only the requested data

Use the selected source and authorized session. The Workbench bridge accepts `POST /workbench/sessions/ingest` with `source_id`, `harness_type`, `session_id`, `workspace`, `active_skills` and `messages` containing `role` and `text`. Use `POST /workbench/sync` only if broader synchronization was requested. Do not copy Skills between harnesses or upload unrelated history without authorization.

## Run and review

Select the intended turns in Traces or import a benchmark with `penguin exec rsi.benchmark.import <dir>`. Verify the source, target, benchmark split, environment, repetition count, allocated retries and gate policy before starting a paid run. For automatic Skill verification, leave plan confirmation to the user in the workbench. Fixed comparison and observation are read-only. If a request is interrupted, inspect the existing round before retrying.

Report diagnostic attribution, retry reasons, complete paired coverage, repeat variance and recorded token usage. Keep diagnostic and holdout results separate from the gate decision and actual write-back. Stop on rejection or failure. Deploy an approved candidate only on explicit request. Leave overrides to an authorized human. Retain the backup or restore reference for a requested rollback.
