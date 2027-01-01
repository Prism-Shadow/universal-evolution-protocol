# RSI API v1 reference

This page is the `/v1` HTTP contract. Operation ids, methods, paths, services, and scopes come from [`packages/rsi-protocol/http-v1.json`](../../packages/rsi-protocol/http-v1.json). Field names and optionality come from [`packages/rsi-protocol/src/types.ts`](../../packages/rsi-protocol/src/types.ts). Callers look up routes, auth, request fields, and models here. Design history lives in [PRFC-0028](../PRFC-0028-rsi-api.md).

## HTTP endpoints and authentication

Two processes serve `/v1`.

| Process | Default loopback | Role |
| --- | --- | --- |
| L2 adapter | `127.0.0.1:7374` | Serves the 17 adapter operations under `/v1` |
| L3 receiver | `127.0.0.1:7373` | Serves `POST /v1/traces/push` |

L3 also mounts `/console/v1` and `/admin/v1`. Those prefixes are separate from `/v1`. See the [protocol stack notes](protocol-stack.zh.md) and the [CLI reference](cli.md).

Send `Authorization: Bearer <token>`. L2 checks a control token. L3 `traces.push` checks a source-bound ingest token with role `ingest` and scope `traces:push`. Cookies are not read. A missing or invalid token returns `401 unauthorized`. A valid token that lacks every listed scope returns `403 permission_denied`. Any one listed scope is enough for the scope check. The source must still advertise the matching capability.

JSON bodies use `Content-Type: application/json`. A POST body with another media type returns `415` with code `invalid_request`. Every `/v1` failure body is an `RsiErrorEnvelope`. Every L2 `/v1` response sends `Cache-Control: no-store`.

## Operation catalog

The catalog lists 18 operations. Paths in the table are relative to `/v1`. Any one scope in the credential cell is enough.

| Category | Method | Provider | HTTP route (`/v1`) | Success | Required credential | Responsibility |
| --- | --- | --- | --- | --- | --- | --- |
| Discovery | `harness.info` | Adapter | `GET /info` | `200` | `control:read` | Return `HarnessInfo` for the bound source |
| Project | `project.catalog` | Adapter | `GET /project/catalog` | `200` | `control:read` | Optional L2 read of project targets and session metadata |
| Project | `project.excerpts` | Adapter | `GET /project/excerpts` | `200` | `project:preview` | Optional L2 read of user excerpts for one session |
| Traces | `traces.list` | Adapter | `GET /traces` | `200` | `control:read` | Page session summaries |
| Traces | `traces.pull` | Adapter | `GET /traces/{session_id}` | `200` | `control:read` | Return one `SessionSnapshot` |
| Skills | `skills.pull` | Adapter | `GET /skills` | `200` | `control:read` | Return `SkillBundle` directories |
| Skills | `skills.push` | Adapter | `POST /skill-deployments` | `200` | `skills:write` | Deploy one verified Skill bundle |
| Skills | `skills.rollback` | Adapter | `POST /skill-rollbacks` | `200` | `skills:write` | Restore a Skill backup |
| Targets | `targets.list` | Adapter | `GET /targets` | `200` | `targets:read` / `control:read` | Page target descriptors |
| Targets | `targets.pull` | Adapter | `GET /targets/{target_id}` | `200` | `targets:read` / `control:read` | Return one target, asset, and binding |
| Targets | `targets.push` | Adapter | `POST /target-deployments` | `200` | `targets:write` / `skills:write` | Publish a verified target candidate |
| Targets | `targets.rollback` | Adapter | `POST /target-rollbacks` | `200` | `targets:write` / `skills:write` | Restore a target binding |
| Hooks | `hooks.install` | Adapter | `POST /hooks` | `200` | `hooks:manage` | Install an observation hook |
| Hooks | `hooks.status` | Adapter | `GET /hooks` | `200` | `hooks:read` | Return hook runtime and trust state |
| Hooks | `hooks.uninstall` | Adapter | `DELETE /hooks/{hook_id}` | `200` | `hooks:manage` | Remove one hook |
| Eval | `eval.run` | Adapter | `POST /evaluations` | `200` or `202` | `eval:run` | Run one case or queue a job |
| Eval | `eval.jobs.get` | Adapter | `GET /evaluations/{job_id}` | `200` | `eval:run` | Read one evaluation job |
| Traces | `traces.push` | **RSI receiver** | `POST /traces/push` | `200` | `traces:push` | Ingest a snapshot or delta |

## Request rules

- Field names are `snake_case`. Timestamps are UTC ISO 8601.
- `GET` and `DELETE` send no body. A non-empty body returns `400 invalid_request`.
- Encode each path id once as a single path segment. Encode `#` as `%23`.
- Query booleans on public fields are lowercase `true` or `false`.
- Repeat `names` to select several Skills. Omit `names` to select all. Send `names=` to select none.
- Unknown query keys and repeated scalar query keys return `400 invalid_request`.
- L2 `POST` routes reject query parameters with `400 invalid_request`.
- `page`, `page_size`, and `limit` are positive integers. `page_size` maxes out at `200`. `limit` maxes out at `extensions.targets.limits.max_list_page_size`, which is `200` on current adapters. Project `page` maxes out at `100000`.
- A body `protocol_version` other than `"v1"` returns `400 protocol_version_unsupported`.
- An unknown `/v1` method or path returns `404` with code `invalid_request`.
- A capability the source does not offer returns `501 unsupported_capability`.

Public `TracesPullRequest` fields are `agent_id`, `session_id`, and `include_raw_path`. The adapter also accepts query `preview`. That key is an adapter-local extension. It is not a public request field. When `preview` is present, any value other than `1` or `true` returns `400 invalid_request`. If the source does not set `supportsPreviewPull`, the adapter returns `501 unsupported_capability`.

## Discovery

### `harness.info`

- Method and path is `GET /v1/info`
- Provider is L2 adapter
- Scopes are `control:read`
- Required fields are none
- Optional fields are none
- Success is `200` with `HarnessInfo`
- Notable errors are `401 unauthorized`, `403 permission_denied`

Read this operation before calling optional families. Ignore unknown `extensions` keys. Public `extensions` keys are `adapter`, `codex_cell`, `binding`, `project`, and `targets`. A managed Workbench adapter may also return `workbench_preview: true`. That key is adapter-local.

## Project reads

`project.catalog` and `project.excerpts` are optional L2 reads. The adapter serves them only when the driver exposes a project binding. Otherwise the adapter returns `501 unsupported_capability`.

### `project.catalog`

- Method and path is `GET /v1/project/catalog`
- Provider is L2 adapter
- Scopes are `control:read`
- Required query fields are `cwd`, `range`
- Optional query fields are `page`
- Success is `200` with `ProjectCatalog`
- Notable errors are `400 invalid_request`, `501 unsupported_capability`

`cwd` is a worktree-relative path. `range` is `directory` or `tree`. `page` defaults to `1` when omitted.

### `project.excerpts`

- Method and path is `GET /v1/project/excerpts`
- Provider is L2 adapter
- Scopes are `project:preview`
- Required query fields are `cwd`, `range`, `session_id`
- Optional query fields are `page`
- Success is `200` with `ProjectExcerptsResponse`
- Notable errors are `400 invalid_request`, `403 permission_denied`, `404 session_not_found`, `413 payload_too_large`, `501 unsupported_capability`

## Traces

Only `available` and `partial` expose evidence in a given domain. Hidden messages suppress trace titles and block project excerpts with `403 permission_denied`. Hidden subagents suppress parent, child and fork references. Inferred Skill evidence requires visibility of both the input domain and `skill_usage`. When a domain is hidden, the adapter withholds opaque native events that could contain its data.

Hiding `raw_log` suppresses the trace fields `workspace`, `session_meta.workspace` and `raw_path`. Authorized project catalogs and excerpts still identify directories by relative `cwd`. Paths in message text and tool arguments follow the visibility of `messages` and `tool_calls`, respectively.

### `traces.list`

- Method and path is `GET /v1/traces`
- Provider is L2 adapter
- Scopes are `control:read`
- Required fields are none
- Optional query fields are `agent_id`, `workspace`, `page`, `page_size`
- Success is `200` with `TracesListResponse`
- Notable errors are `400 invalid_request`, `501 unsupported_capability`

Omitted `page` defaults to `1`. Omitted `page_size` defaults to `50`. Advance while `has_more` is true.

### `traces.pull`

- Method and path is `GET /v1/traces/{session_id}`
- Provider is L2 adapter
- Scopes are `control:read`
- Required path field is `session_id`
- Optional query fields are `agent_id`, `include_raw_path`, `preview`
- Success is `200` with `TracesPullResponse`
- Notable errors are `400 invalid_request`, `404 session_not_found`, `403 session_unreadable`, `409 not_synced_yet`, `413 payload_too_large`, `422 normalization_failed`, `501 unsupported_capability`, `503 source_unavailable`

Use `preview=1` or `preview=true` to read a snapshot without allocating a revision. Drivers without preview support return `501 unsupported_capability`. Previews, project reads and managed on-demand reads with background capture disabled omit `raw_path`.

For ordinary pulls, Penguin and database-backed OpenCode can return `raw_path` when `include_raw_path=true` and `raw_log` is `available` or `partial`. Codex, Claude Code, Pi and OpenCode's legacy JSON reader omit this field.

### `traces.push`

The workbench connects discovered sources only after user confirmation. Project and pull-only bindings cannot use background push or the adapter's `push-once` command. Push requires the receiver URL and a valid ingest credential. On every push, L3 checks that the current source binding includes `push` in `connection_modes` and enables `capabilities.traces.push`. If either grant is withdrawn, even a previously issued credential receives `403 permission_denied`.

Automatic capture also requires `backgroundCapture`. Background discovery polls up to five sessions per batch, newest first. It skips newly discovered sessions last updated more than an hour ago. Active sessions become eligible for another content check after about 30 seconds, even if the source timestamp stays unchanged.

If visibility narrows on restart, ineligible queued revisions stay local and unacknowledged. Other sessions can still sync. A receiver response of `401 unauthorized` or `403 permission_denied` pauses delivery for the entire source. Restore the required access and restart the adapter to resume queued delivery.

- Method and path is `POST /v1/traces/push`
- Provider is L3 receiver
- Scopes are `traces:push`
- Required body fields are `mode`, `source_id`
- Snapshot mode also requires `snapshot`
- Delta mode also requires `base_revision`, `header`, and `append_records`
- Optional body fields are `strict`, `connection`
- Success is `200` with `TracesPushResponse`
- Notable errors are `400 invalid_request`, `401 unauthorized`, `403 permission_denied`, `409 revision_gap`, `409 revision_conflict`, `409 snapshot_stale`, `413 payload_too_large`

`mode` is `snapshot` or `delta`. `source_id` must match the ingest token. The body limit is 16 MB. `accepted` is `stored`, `duplicate`, or `stale_ignored`. Outbound-only sources send `connection` on the first push. `connection` is a `ConnectionSummary`.

## Skills

`skills.pull` and `skills.push` need `agent_id` unless the adapter is bound to an agent. A missing `agent_id` on an unbound adapter returns `400 invalid_request`. `skills.rollback` may omit `agent_id`. A bound adapter then uses its bound agent and returns `404 backup_not_found` when the backup belongs to another agent. An unbound adapter uses the agent stored on the backup. A present `agent_id` is compared with the backup after the driver resolves that id. Penguin rejects an invalid id with `400 invalid_request` and an id outside the bound agent with `403 permission_denied`. Codex, Claude Code, and OpenCode accept any string, including an empty string, and a mismatch then returns `404 backup_not_found`.

### `skills.pull`

- Method and path is `GET /v1/skills`
- Provider is L2 adapter
- Scopes are `control:read`
- Required fields in `SkillsPullRequest` are none
- Optional query fields are `agent_id`, `names`
- Success is `200` with `SkillsPullResponse`
- Notable errors are `400 invalid_request`, `501 unsupported_capability`

### `skills.push`

- Method and path is `POST /v1/skill-deployments`
- Provider is L2 adapter
- Scopes are `skills:write`
- Required body fields are `mode`, `skills`, `base_hashes`, `request_id`, `verification`, `rollout_stage`, `backup_before_write`
- Optional body fields are `agent_id`, `dry_run`
- Success is `200` with `SkillsPushResponse`
- Notable errors are `400 invalid_request`, `403 target_write_denied`, `409 skill_conflict_detected`, `409 request_id_conflict`, `413 skill_too_large`, `422 verification_gate_failed`, `422 skill_invalid_format`, `501 unsupported_capability`

`mode` is `"merge"`. `backup_before_write` is `true`. `rollout_stage` is `canary` or `full`. `verification` is a `VerificationProof`. Runtime accepts exactly one `SkillBundle` in `skills`. A new Skill uses `base_hashes[name] = "absent"`. The body limit is 20 MB. Strict target writes reject this legacy path with `403 target_write_denied`.

### `skills.rollback`

- Method and path is `POST /v1/skill-rollbacks`
- Provider is L2 adapter
- Scopes are `skills:write`
- Required body fields are `backup_id`, `expected_current_hashes`
- Optional body fields are `agent_id`, `names`
- Success is `200` with `SkillsRollbackResponse`
- Notable errors are `400 invalid_request`, `403 target_write_denied`, `404 backup_not_found`, `409 skill_conflict_detected`, `500 rollback_failed`, `501 unsupported_capability`

## Targets

Target operations require `extensions.targets` on `HarnessInfo`. Without that extension the adapter returns `501 unsupported_capability`. Compatibility mode accepts either listed write scope. Strict writes require `targets:write` for publication and rollback. See [target operations](target-operations.md).

### `targets.list`

- Method and path is `GET /v1/targets`
- Provider is L2 adapter
- Scopes are `targets:read` or `control:read`
- Required fields are none
- Optional query fields are `agent_id`, `kind`, `scope`, `cursor`, `limit`
- Success is `200` with `TargetsListResponse`
- Notable errors are `400 invalid_request`, `501 unsupported_capability`

Pass `next_cursor` unchanged as `cursor` on the next page.

### `targets.pull`

- Method and path is `GET /v1/targets/{target_id}`
- Provider is L2 adapter
- Scopes are `targets:read` or `control:read`
- Required path field is `target_id`
- Optional query fields are `agent_id`, `scope`
- Success is `200` with `TargetsPullResponse`
- Notable errors are `400 invalid_request`, `404 target_not_found`, `501 unsupported_capability`

### `targets.push`

- Method and path is `POST /v1/target-deployments`
- Provider is L2 adapter
- Scopes are `targets:write` or `skills:write`
- Required body fields are `request_id`, `candidate`, `verification`
- Optional body fields are `agent_id`, `scope`, `grant_ref`, `dry_run`
- Success is `200` with `TargetsPushResponse`
- Notable errors are `400 invalid_request`, `403 permission_denied`, `403 target_write_denied`, `404 target_not_found`, `409 binding_conflict`, `409 request_id_conflict`, `410 ref_expired`, `413 skill_too_large`, `422 verification_gate_failed`, `501 unsupported_capability`

`candidate` is a `CandidateBinding`. `verification` is a `ProofRef`. `grant_ref` is an optional `PublishGrant`. The body limit is 20 MB. A non-default `scope` requires `targets:write`.

### `targets.rollback`

- Method and path is `POST /v1/target-rollbacks`
- Provider is L2 adapter
- Scopes are `targets:write` or `skills:write`
- Required body fields are `request_id`, `binding_id`, `expected_current`, `restore_ref`, `reason`
- Optional body fields are `agent_id`, `scope`, `grant_ref`
- Success is `200` with `TargetsRollbackResponse`
- Notable errors are `400 invalid_request`, `403 permission_denied`, `403 target_write_denied`, `404 backup_not_found`, `409 binding_conflict`, `409 request_id_conflict`, `410 ref_expired`, `422 verification_gate_failed`, `500 rollback_failed`, `501 unsupported_capability`

`expected_current` is a `BindingVersion`.

## Hooks

### `hooks.install`

- Method and path is `POST /v1/hooks`
- Provider is L2 adapter
- Scopes are `hooks:manage`
- Required body fields are `hook_id`, `event`, `delivery`
- Optional body fields are `dry_run`
- Success is `200` with `HookInstallResponse`
- Notable errors are `400 invalid_request`, `403 hook_write_denied`, `500 hook_config_corrupted`, `501 unsupported_capability`

`event` is `Stop` or `SessionEnd`. `delivery.mode` is `local_buffer` or `native_log`. Current adapters implement `local_buffer` only. `native_log` returns `400 invalid_request`. When `traces.source_replay` is false, install requires `local_buffer`. `409 hook_trust_pending` is reserved in the protocol; current adapters return `200` with `hook.status: "pending_trust"` instead.

### `hooks.status`

- Method and path is `GET /v1/hooks`
- Provider is L2 adapter
- Scopes are `hooks:read`
- Required fields are none
- Optional query fields are `hook_id`
- Success is `200` with `HookStatusResponse`
- Notable errors are `400 invalid_request`, `404 hook_not_found`, `501 unsupported_capability`

When the status reader cannot read the host hook file, or cannot parse it as a JSON object, current adapters return `200` and mark each reported hook `status: "broken"`. `hooks.install` and `hooks.uninstall` return `500 hook_config_corrupted` for that same file. If the file is a JSON object but `hooks` is not an object, status can report an installed hook as `not_installed`.

### `hooks.uninstall`

- Method and path is `DELETE /v1/hooks/{hook_id}`
- Provider is L2 adapter
- Scopes are `hooks:manage`
- Required path field is `hook_id`
- Optional query fields are `purge_buffer`
- Success is `200` with `HookUninstallResponse`
- Notable errors are `400 invalid_request`, `403 hook_write_denied`, `404 hook_not_found`, `500 hook_config_corrupted`, `501 unsupported_capability`

`purge_buffer` defaults to false. A non-empty body returns `400 invalid_request`. The adapter tells the caller to use the `purge_buffer` query parameter.

## Evaluations

### `eval.run`

- Method and path is `POST /v1/evaluations`
- Provider is L2 adapter
- Scopes are `eval:run`
- Required body fields are `case_id`, `prompt`
- Optional body fields are `workspace_files`, `candidate_skills`, `timeout_s`, `async`, `run_id`, `subject`
- Success is `200` with `EvalRunResult`, or `202` with `EvalJobAccepted` and a `Location` header
- Notable errors are `400 invalid_request`, `409 request_id_conflict`, `501 unsupported_capability`, `503 source_unavailable`

`timeout_s` defaults to `600` and caps at `1800`. Setting `async` to `true` returns `{ job_id, state }` with `state` of `queued` or `running`. Resolve `Location` against the POST URL and poll `eval.jobs.get`. The same `run_id` with a different payload returns `409 request_id_conflict`. The payload comparison ignores `async`. Changing only `async` reuses the existing job. While that job is `queued` or `running`, the replay's `async` flag still chooses the response: `true` returns `202` with `Location`, and `false` waits and returns `200`. A replay after the job has a stored result returns `200` without `Location`. A replay of a failed job returns the stored error.

### `eval.jobs.get`

- Method and path is `GET /v1/evaluations/{job_id}`
- Provider is L2 adapter
- Scopes are `eval:run`
- Required path field is `job_id`
- Optional fields are none
- Success is `200` with `EvalJob`
- Notable errors are `404 job_not_found`, `501 unsupported_capability`

## Core models

### `HarnessInfo`

Required fields are `protocol_version`, `source_id`, `harness_type`, `connection_modes`, `access_level`, `capabilities`, and `default_visibility`. `harness_version` is optional. `extensions` is optional.

`protocol_version` is `"v1"`. `harness_type` is `codex`, `claude_code`, `opencode`, `penguin`, `pi`, or `custom`. `connection_modes` is an array of `push` and `pull`. `access_level` is `white_box`, `gray_box`, or `black_box`.

`capabilities.traces` has `list`, `pull`, `push`, and `source_replay`. `capabilities.skills` has `pull`, `push`, `rollback`, `needs_manual_approval`, `scopes`, and `writable`. `capabilities.hooks` has `install` and `events`. `capabilities.eval` has `run`.

`default_visibility` maps each of `messages`, `tool_calls`, `skill_usage`, `subagents`, and `raw_log` to `available`, `partial`, `unavailable`, or `unknown`.

In the adapter's JSON bindings file or `RSI_ADAPTER_BINDINGS`, set `visibility` on each source that needs its own policy. The aliases `default_visibility` and `defaultVisibility` are also accepted. Omit the field to inherit the adapter's policy. Use one name per binding and specify exactly the five domains above. The adapter rejects nulls, missing or extra domains, invalid states, conflicting field names and a policy placed alongside the `bindings` array.

Public `extensions` members:

| Key | Type | Meaning |
| --- | --- | --- |
| `adapter` | `AdapterExtensionInfo` | Optional implementation identity with `version`, `id`, and `implementation_version` |
| `codex_cell` | `{ version, model }` | Runtime verified at adapter startup for isolated Codex evaluations |
| `binding` | `{ project_id, agent_id }` | Local stack ownership. `agent_id` may be `null` |
| `project` | `{ version, worktree_id }` | Opt-in project discovery. `version` is `"1"` |
| `targets` | `TargetsExtensionInfo` | Target kinds, proof formats, limits, scopes, and `strict_writes` |

### `SessionSnapshot`

`SessionSnapshot` extends `SnapshotHeader` with required `records` of `AmspRecord[]`.

Required header fields are `session_id`, `source_id`, `harness_type`, `started_at`, `started_at_source`, `updated_at`, `status`, `revision`, `content_sha256`, `metadata_sha256`, and `visibility`.

Optional header fields are `harness_version`, `normalization`, `workspace`, `parent_session_id`, `forked_from_id`, `child_sessions`, `ended_at`, `contexts`, `tasks`, `summary`, `active_skills`, `skill_evidence`, `target_evidence`, `gaps`, `sync`, `integrity`, and `raw_path`.

`status` is `running`, `idle`, `completed`, `interrupted`, or `unknown`. `revision` is monotonic and at least `1`. `normalization` is `native`, `normalized`, or `unknown`. `sync` is filled by the receiver. `integrity` has `dropped_lines` and `torn_tail`.

A `delta` push sends `SnapshotHeader` plus `append_records`. It does not send `records` on the header.

### `SkillBundle`

Required fields are `name`, `kind`, `content_sha256`, and `files`. `kind` is `"skill"`. Optional fields are `description` and `version`.

Each `SkillBundleFile` has required `rel_path`, `encoding`, and `content`. `encoding` is `utf8` or `base64`.

### `VerificationProof`

Required fields are `proof_version`, `target`, `benchmark_id`, `benchmark_content_sha256`, `benchmark_status`, `comparison_basis`, `runtime`, `eval_environment`, `evaluator`, `baseline`, `candidate`, `delta`, `gate_policy`, `pareto_improved`, `regressions`, `gate_decision`, `override`, `candidate_hashes`, and `proof_sha256`. `signature` is optional.

`proof_version` is `"1"`. `comparison_basis` is `"same_model_same_runs"`. `eval_environment` is `target_harness` or `platform_mirror`. `gate_policy` is `score_strict` or `pareto`. `gate_decision` is `approved` or `override_by_user`. `override` is a `ProofOverride` or `null`. `signature.alg` is `ed25519` when present.

`skills.push` carries this object in `verification`. Target writes carry a `ProofRef` instead.

### `RsiErrorEnvelope`

The body is `{ error }`. Required `error` fields are `code`, `message`, `phase`, `retryable`, and `repair_hint`. `details` is optional.

`phase` is `discovery`, `pull_traces`, `push_traces`, `hook`, `skills`, `push`, `rollback`, `eval`, or `internal`.

| Code | HTTP status |
| --- | --- |
| `invalid_request` | `400` |
| `protocol_version_unsupported` | `400` |
| `unauthorized` | `401` |
| `permission_denied` | `403` |
| `session_unreadable` | `403` |
| `hook_write_denied` | `403` |
| `target_write_denied` | `403` |
| `session_not_found` | `404` |
| `revision_not_found` | `404` |
| `hook_not_found` | `404` |
| `job_not_found` | `404` |
| `backup_not_found` | `404` |
| `target_not_found` | `404` |
| `hook_trust_pending` | `409` |
| `not_synced_yet` | `409` |
| `revision_gap` | `409` |
| `revision_conflict` | `409` |
| `snapshot_stale` | `409` |
| `revision_pinned` | `409` |
| `skill_conflict_detected` | `409` |
| `request_id_conflict` | `409` |
| `binding_conflict` | `409` |
| `ref_expired` | `410` |
| `payload_too_large` | `413` |
| `skill_too_large` | `413` |
| `normalization_failed` | `422` |
| `verification_gate_failed` | `422` |
| `skill_invalid_format` | `422` |
| `unsupported_data` | `422` |
| `hook_config_corrupted` | `500` |
| `rollback_failed` | `500` |
| `unsupported_capability` | `501` |
| `source_unavailable` | `503` |

Guards may still return HTTP `404` or `415` with code `invalid_request`.

## Built-in sources

Built-in drivers are Codex, Claude Code, OpenCode, Penguin, and Pi. `harness_type` values are `codex`, `claude_code`, `opencode`, `penguin`, and `pi`. Custom sources use the [read-only SDK](../../examples/trace-adapter/) and report `harness_type` `custom`.

Call `GET /v1/info` for the live capability bits. Typical built-in differences:

- Codex and Claude Code can install hooks when the adapter wires a hook installer. Penguin and OpenCode report `hooks.install` as `false`.
- OpenCode reports `traces.source_replay` as `false`.
- Penguin reads native AMSP records and reports `normalization` as `"native"`.
- `eval.run` is true only when that source has a probed evaluation backend.
- The read-only SDK reports pull traces, no push, no Skills, no hooks, and no eval. It fills `extensions.adapter`.

## Machine-readable contracts

[`packages/rsi-protocol/http-v1.json`](../../packages/rsi-protocol/http-v1.json) is the operation catalog. Generate the L2 OpenAPI and JSON Schema files with the following command.

```bash
pnpm --filter @prismshadow/rsi-protocol build
```

The build writes `packages/rsi-protocol/dist/l2.openapi.json` and `packages/rsi-protocol/dist/l2.schema.json`. The OpenAPI document covers the 17 L2 operations. It does not cover `traces.push`. An installed protocol package also exports `@prismshadow/rsi-protocol/l2.openapi.json` and `@prismshadow/rsi-protocol/l2.schema.json`.

Reference a message as `l2.schema.json#/$defs/TracesPullResponse`. Reference errors as `l2.schema.json#/$defs/RsiErrorEnvelope`.
