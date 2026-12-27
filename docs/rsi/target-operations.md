# Target operations and recovery

[PRFC-0028](../PRFC-0028-rsi-api.md) · [中文](target-operations.zh.md)

## Enable strict writes one source at a time

1. Upgrade L3 first and retain its database. Verify that interrupted publications and rollbacks can replay the original request. For a pre-upgrade timeout without the original grant, check L2 receipts and disk state before considering another write.
2. Pause writes to the source. Back up the L2 `stateDir`, assets and staging directories together. Inventory legacy Skill clients and rehearse restoration on copies. Keep old and new writers from running concurrently.
3. Configure separate Ed25519 verifier and publisher public key sets on L2. Grant the caller `targets:write`. Check the source agent and advertised asset scopes. Each example file below contains a JSON object mapping key IDs to public keys. Substitute local paths.

```sh
export RSI_ADAPTER_TRUSTED_PROOF_KEYS_FILE=/etc/rsi/verifiers.json
export RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS_FILE=/etc/rsi/publishers.json
export RSI_ADAPTER_STRICT_WRITES=true
```

4. Restart the adapter and inspect discovery and per-target capabilities. On a test asset, verify rejection of invalid signatures, grant reuse after preview, single execution on replay and a higher generation after rollback. Keep automatic publication disabled wherever the host lacks required evidence.

The `strictWrites` option takes precedence over the environment variable and defaults to off. The variable accepts `true`, `false`, `1` and `0`. Strict mode disables publication without verifier keys and both publication and rollback without publisher keys. It rejects legacy Skill writes. Reads and collection retain their own permissions. Separate key sets alone cannot establish separation of approvers or services.

Compatibility mode accepts either `skills:write` or `targets:write` for Target writes. Signature verification depends on trusted keys and `requireProofSignature`. A nonempty publisher key set requires a grant by default unless overridden by `requirePublishGrant`. Requiring a grant alone does not ensure trusted signature verification. Target reads accept `targets:read` or `control:read`. Select an advertised asset `scope`. The default is `default`.

Strict adapters advertise `extensions.targets.strict_writes: true`. For a whole Skill in `default`, L3 selects the Target flow before diagnosis and keeps that choice for the experiment. It checks the live binding at proposal, test evaluation and first publication. A policy change requires a new experiment. Platform mirror evaluation can run on L3 without an L2 evaluator. The same evidence requirements apply.

## Writes and retries

| Situation | Action |
| --- | --- |
| Successful preview | Publish with a fresh `request_id`. The unconsumed grant can be reused while valid. Preview creates no backup and switches no asset. Rollback has no preview. |
| Timeout, lost response or incomplete receipt | Retry the original operation with the same key, candidate or restore parameters, proof, grant and preview flag. L3 persists the signed request before sending and blocks another write for the same source, agent, scope and binding while pending. |
| HTTP 409 `request_id_conflict` | Check for changes under the same key or an unresolved write. Never switch keys while the result is unknown. |
| HTTP 409 `binding_conflict` | Pull the current binding, rebuild, reevaluate and authorize again. For rollback, recheck the current version. |
| Missing original request, expired credentials or ambiguous state | Pause writes to the asset. Compare the L3 request, L2 receipt, grant consumption, disk and backups. Preserve pending records for operator review. |

A rollback grant covers the action, source, agent, scope, binding, expected current version and restored digest. The signature does not specify an individual operator or a particular `restore_ref`. L2 checks the restore point against the original publication and validates backup contents. Each successful Target publication or rollback advances the generation once even if the digest stays the same. Legacy Skill clients only supply hashes and cannot detect a change followed by a return to the original content.

For a legacy Skill deployment, L3 stores the successful push receipt with the experiment round. Repeating a completed request can return the historical receipt with `push.already_applied` without writing again. Check the current round report before assuming that version is still live.

L3 returns HTTP 409 when replaying a rolled-back or superseded request ID or an older deployment without a stored receipt. Changing the rollout stage or approval under the same key also conflicts. Omitting `request_id` reuses the default key for that candidate and round. After confirming the rollback and reviewing the target again, an intentional deployment of the same candidate requires a fresh explicit `request_id` or a new round.

L3 validates both binding IDs before reserving a rollback. A definitive `invalid_request` from L2 releases the reservation. A missing or invalid receipt keeps it pending. Only the first completed response can update replicas, in the same transaction as the receipt. The recorded deployment identifies which kind of asset to refresh. When the kind is unknown or ambiguous, fetch the live target again. A newer observation on any section prevents a late response from changing that binding.

## Single-host coordination and recovery

All writers must use the same host and `stateDir` on a local filesystem with SQLite locking. Asset type, resolved parent and name identify a shared lock and generation. Whole packages, sections and agents referring to the same asset share that lock. Authorization remains per caller. The persistent `.rsi-staging/.owner-*` marker under the asset root identifies the coordinator. Stop writes and investigate ownership before moving hosts or directories. Preserve markers, locks and staging data during recovery.

Use the exact spelling of each asset. On case-insensitive volumes a persistent spelling marker in `.rsi-staging` also protects an asset during replacement. On restart the adapter checks configured alternate Skill roots and vault links against the recorded physical slot. If the link has moved, reconcile the original location manually.

Multi-host writes are unsupported. Direct file edits bypass locks. A digest comparison cannot detect content changed and restored between observations. Skill directory replacement uses two renames, so readers outside the lock may briefly see a missing path. Disable automatic publication if writers cannot coordinate.

On startup L2 reconciles legacy Skill operations before pending Target writes. After confirming the switch and validating the publication backup, L2 commits the receipt, generation and grant consumption together. It can abort an intent when the switch provably did not happen. Conflicting evidence or a damaged backup requires operator review. Legacy bindings migrate on observation. Conflicting histories require a fresh pull at a higher generation. Old receipts retain their original hashing rules and historical evaluation entries remain available only for audit.

## Evaluation and production use

The optional top-level `target_trigger_cases` list in `benchmark_config.toml` identifies trigger cases. L3 freezes it at experiment creation and defaults to all cases. Each of the training and test sets needs at least one trigger case. Regression cases still require matching versions. Each trigger run on both sides needs the full chain of host evidence, except an absent baseline only requires version confirmation. A mounted file establishes `configured`. The loader must confirm the effective binding for `bound`. For `triggered` and `acted`, link Skill selection to its call, a rendered template digest to its model request, or a Loop trigger and attempt to its retry or stop decision and request. Missing evidence produces `inconclusive` even with a manual override. Recreate older experiments without a frozen list before automatic publication.

Only a trusted host action recorder can call `TargetStore.appendUsageEvidence` for a new production task started strictly after publication. Match the source, agent, scope, physical asset, target, actual digest and current generation. Evaluation jobs, old sessions and a matching digest from a different generation do not qualify. Hosts lacking these observations leave the list empty. L3 accepts only production actions with both a call ID and a non-negative record index on a deployment receipt. Rollback receipts carry no usage evidence. Replay the authorized original request at L2 for the latest receipt. L3 refreshes only the usage evidence for the current deployment when the original request and grant remain valid and no write is pending. A saved receipt alone cannot prove recent use.

For Prompt targets the trusted backend compares the rendered fragment with the corresponding bytes in the outgoing model request. Supply `renderedSha256`, `requestFragmentSha256` and `modelRequestId` on the same observation. An absent or different request fragment cannot count as `acted`. For Loop targets include the trigger reason, attempt number, retry or stop decision and request ID. Standalone installation of an asset yields only `configured`.
