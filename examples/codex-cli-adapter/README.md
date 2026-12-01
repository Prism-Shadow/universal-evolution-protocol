# Codex CLI Adapter reference

This is the standalone Codex task runner used by the [rsi-agent experiment workbench](https://github.com/lzh368/vps5-work/tree/50b57a148ae918b5c3c6df900a390d43030d98fe/rsi-agent). It is a review reference for PRFC-0028 M2. Benchmark selection, private grading, Skill diagnosis and promotion policy belong to the caller.

## What it does

Each evaluation uses a fresh task workspace and a selected Skill snapshot. The Docker backend runs `codex exec`, retains the native rollout and returns artifacts together with the session ID and applied Skill hash. The caller can submit a single case or use the job API to poll and recover keyed requests. The adapter installs a local Stop collector and can return Codex JSONL or normalized AMSP records. A verified local Skill update checks the base hash, keeps a backup and writes the new version atomically.

The implementation is a workbench-facing prototype. Its `v1` prefix predates complete PRFC conformance. Compare [PRFC-0028](../../docs/PRFC-0028-rsi-api.md) and the [M1 reference runtime](https://github.com/Prism-Shadow/penguin-harness/pull/1985).

| API under `/api/rsi/v1` | Current adapter | Alignment for M2 |
| --- | --- | --- |
| `GET /info` | Codex version, available isolation, applied execution configuration revision and flat capability flags | Use the standard source identity and capability objects, retaining runner diagnostics as extensions |
| `POST /hooks`, `GET /hooks/status`, `DELETE /hooks/:id` | Manage a local Stop collector and report its state | Reuse PRFC Hook trust states and keep the source hook lifecycle specific to the supported Codex version |
| `POST /eval/run`, `GET /eval/jobs/:job_id` | Synchronous single case or asynchronous batch. Returns artifacts, session and Skill hash. Keyed jobs can be queried across restarts | Keep per-case dispatch and result identity. Define optional async polling and an artifact receipt shared by callers and adapters |
| `POST /traces/pull` | Cursor or `session_ids` lookup with an `items` response and optional raw events | Standard single-session `SessionSnapshot`, with raw or bulk retrieval as negotiated extensions. Reuse M1 revision and digest handling for ingestion |
| `POST /skills/pull`, `POST /skills/push`, `POST /skills/rollback` | One active `SKILL.md`, content/base hashes, caller gate evidence, backup and rollback | Reuse the shared `SkillBundle`, JCS hashes, request receipt and full PRFC Proof validation. The example's local evidence is insufficient for the PRFC gate |
| `POST /traces/list`, `POST /traces/push` | Historical observation is local and read through pull; this process acts as a source, without a platform receiver | Use the platform as the receiver and map source discovery/ingestion to PRFC |

The prototype uses one operator token scoped to its local experiment. The M1 control/ingest permission model and complete Proof verification should be shared with the production implementation before external integration.

## Verify locally

Use Node.js 24. The contract test runs against a deterministic fixture, with no credential or paid model call.

```sh
cd examples/codex-cli-adapter
npm ci --ignore-scripts
npm test
```

A live Docker run additionally needs the task image and a dedicated Codex provider home, plus a Skill seed folder.

```sh
docker build -t rsi-codex-cell:0.144.1 docker
export RSI_CODEX_SOURCE_HOME=/absolute/path/to/dedicated/provider
export RSI_INITIAL_SKILLS_DIR=/absolute/path/to/seed-skills
npm start
```

By default the service binds `127.0.0.1:17420` and stores the operator token, jobs, backups and transcripts under the ignored `.rsi/` directory. Keep provider files and private evaluation data outside the tracked tree.
