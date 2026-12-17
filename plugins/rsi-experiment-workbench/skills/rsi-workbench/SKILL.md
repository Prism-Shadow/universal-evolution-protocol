---
name: rsi-workbench
description: Operate the bundled local RSI stack (L3 rsi-server + L2 rsi-adapter), ingest conversation history and local Targets/Skills into the RSI Experiment Workbench, and run four-stage Target/Skill evolution experiments.
version: 2026.12.16.1
---

# RSI Experiment Workbench

This plugin ships a self-contained local RSI stack (`rsi-server` + `rsi-adapter`) and the **RSI Experiment Workbench** (`rsi-experiment`).

For a request to improve a Skill in the current working directory, use the **uep** skill or `uep-rsi project open` from that directory. This opens the project-specific Workbench with local Codex metadata only. Do not start the bulk workflow below for a project request. If the project command is unavailable, explain that it requires the standalone project-capable UEP runtime.

When a user asks you to connect to the RSI workbench, start the local RSI stack, upload the current conversation and local Skills, or run a four-stage Target/Skill improvement experiment, follow the workflow below directly without asking the user to manually copy tokens or configure URLs.

## 1. Ensure the Local RSI Stack is Up

1. Check if L3 is already healthy at `http://127.0.0.1:7373/healthz`.
2. If not running, start the stack idempotently:
   ```bash
   penguin exec rsi.up -- --json
   ```
   - This starts or attaches to L3 (`127.0.0.1:7373`) and L2 (`127.0.0.1:7374`), registers the default source, installs Codex hooks when applicable, and writes `~/.penguin/rsi-server/workbench-handoff.json` (`0600` / owner-only ACL) so the Workbench UI auto-connects without token copy-paste.
   - Other CLI commands: `penguin exec rsi.status -- --json`, `penguin exec rsi.down`, `penguin exec rsi.benchmark.import <dir>`.

## 2. Upload Conversation & Local Skills (External Agent Self-Onboarding)

When the user asks to upload the recent conversation and local Skills into the RSI Workbench (or when you are running in Claude Code, Codex CLI, OpenCode, or another harness and want your session and Skills visible in the Workbench):

1. **Discover local Skills**: scan `.claude/skills/*/SKILL.md`, `~/.claude/skills/*/SKILL.md`, `.agents/skills/*/SKILL.md`, or `~/.codex/skills/*/SKILL.md`.
   - If the target execution source is `codex-local`, copy any non-Codex Skill directories you want to evolve into `~/.codex/skills/<skill-name>/` so L2 `rsi-adapter` can pull, evaluate, and write back the evolved Skill.
2. **Push the conversation snapshot & active Skills to L3**:
   - Write `/tmp/rsi-agent-upload.json` (or `os.tmpdir()`) with `{ source_id, harness_type, workspace, session_id, active_skills, messages: [{ role, text }] }`.
   - Or POST directly to the Workbench bridge endpoint `POST /workbench/sessions/ingest` with:
     ```json
     {
       "source_id": "codex-local",
       "harness_type": "codex",
       "workspace": "/path/to/workspace",
       "session_id": "sess-1733616000000",
       "active_skills": ["my-skill"],
       "messages": [
         { "role": "user", "text": "User prompt from this conversation" },
         { "role": "assistant", "text": "Assistant execution summary and response" }
       ]
     }
     ```
   - Or trigger `POST /workbench/sync` to pull and ingest existing rollout sessions from the local L2 adapter (`127.0.0.1:7374`).

## 3. Run the 4-Stage Target/Skill Evolution Loop

Once the stack is up and sessions/Targets are visible in the Workbench:

1. **Benchmark**:
   - Open **Traces** on the system diagram. In **查看对话**, choose a turn for each selected session. Click **从已选会话提取题库**, review the prompts and rubrics, then click **导入题库** (or import an official benchmark directory via `penguin exec rsi.benchmark.import <dir>`).
2. **Create Experiment**:
   - Pick the target `source_id`, `benchmark_id`, target kind (`skill` / `prompt` / `loop`) and target/skill id (auto-discovered from adapter health, targets list, and session `active_skills`), `eval_environment` (`target_harness` or `platform_mirror`), and `gate_policy` (`score_strict` or `pareto`).
3. **Execute the 4 Stages** (`POST /console/v1/experiments/:expId/rounds/:round/stages/:stage/run` or via Workbench UI):
   - Stage 1 `diagnose_eval`: Baseline evaluation on the diagnostic split (first 50%). Locks the diagnostic/holdout split.
   - Stage 2 `diagnose`: Clusters failure traces and evidence into actionable defects.
   - Stage 3 `propose`: Generates a candidate target/skill bundle, records diffs (`candidate_diff` / value diff), and re-evaluates on the diagnostic split.
   - Stage 4 `holdout_eval`: Blind evaluation on the holdout split (remaining 50%) and issues Ed25519-signed `VerificationProof`.
   - Or run `auto` to execute all 4 stages in sequence while streaming progress from `GET /console/v1/runs/:runId/events` (SSE).
   - Note: Stage execution requires L3 experiment drivers (`RSI_EXPERIMENT_MODEL_URL` + `RSI_EXPERIMENT_MODEL` or `--experiment-drivers`).
4. **Deploy / Override / Rollback**:
   - When `gate_status === "approved"`, deploy the candidate back to the L2 source (`POST .../deploy`).
   - When `gate_status === "rejected"`, human owners can review regressions and either start the next round or submit an audited override (`override.reason` + `acknowledged_regressions`).
   - Any deployed round with a `backup_id` or `restore_ref` can be rolled back via `/sources/:sourceId/skills/rollback` or `/sources/:sourceId/targets/rollback`.
