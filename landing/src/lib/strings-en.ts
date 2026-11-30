import type { Strings } from "./strings";

export const en: Strings = {
  nav: {
    architecture: "Architecture",
    contract: "Contract",
    quickstart: "Quickstart",
    readOn: "Read on",
    spec: "Spec",
    github: "GitHub repository",
  },
  theme: {
    label: "Theme",
    light: "Light",
    dark: "Dark",
    system: "System",
  },
  lang: {
    label: "Language",
    zh: "中文",
    en: "English",
    system: "System",
  },
  copy: {
    copy: "Copy",
    copied: "Copied to clipboard",
  },
  hero: {
    externalLink: {
      title: "Leaving this site",
      body: "This link opens an external destination:",
      cancel: "Cancel",
      open: "Open link",
    },
  },
  footer: {
    tagline: "RSI API v1 — Verifiable self-improvement across agent harnesses",
    spec: "PRFC-0028 Spec",
    penguin: "PenguinHarness",
    github: "GitHub",
  },

  rsiApi: {
    title: "RSI API: Recursive Self-Improvement API",
    description:
      "Verifiable self-improvement across agent harnesses: capture traces, surface data gaps honestly, and write back skills only after benchmark proof clears the gate.",
    markName: "Recursive Self-Improvement API",
    headline: "Verifiable self-improvement across agent harnesses",
    subline:
      "Capture real runs, surface every data gap honestly, and write back skills only after a benchmark proof clears the gate.",
    lineage: {
      lead: "Built on ",
      link: "AMSP",
      tail: " records, bridging Codex CLI, Claude Code, OpenCode, and custom agents through a thin adapter.",
    },
    browseContract: "Browse protocol contract",
    copyPrompt: "Copy adapter prompt",
    copied: "Copied",
    agentPrompt: (specUrl: string) =>
      `Read the PRFC-0028 RSI API v1 specification at ${specUrl}, then implement a thin adapter exposing /api/rsi/v1 for the target agent harness.\n\nRequirements:\n1. Implement GET /info, POST /traces/list, POST /traces/pull, POST /skills/pull, POST /skills/push (plus optional POST /skills/rollback, POST /hooks, GET /hooks/status, DELETE /hooks/:hook_id, POST /eval/run), and push incremental SessionSnapshot payloads to POST /traces/push.\n2. Authenticate with Bearer Token + JSON only (separate control and ingest scopes), binding 127.0.0.1:7364 by default.\n3. Use a restart-stable source_id (never cwd), assign monotonic revision numbers from a single writer, and compute content_sha256 and metadata_sha256.\n4. Enforce five-domain, four-state visibility (available / partial / unavailable / unknown); omit unavailable or unknown fields with a Gap entry and never coerce unknown to 0 or [].\n5. Restrict skills.push to mode="merge" and backup_before_write=true, running the 8-step VerificationProof check and base_hashes optimistic lock before staging backup and atomic rename.`,

    player: {
      label: "Protocol loop replay",
      scenarios: {
        verified_push: "Verified writeback",
        partial_gaps: "Partial data",
        conflict_rollback: "Conflict & rollback",
      },
      pause: "Pause",
      play: "Play",
      wireLabel: "Wire (/api/rsi/v1)",
      stateLabel: "Live state & gate outcome",
      sourceLabel: "Source capability",
      accessLevels: {
        white_box: "White box",
        gray_box: "Gray box",
        black_box: "Black box",
      },
      domainsLabel: "Trace data completeness",
      domains: {
        messages: "Messages",
        tool_calls: "Tool calls",
        skill_usage: "Skill usage",
        subagents: "Subagents",
        raw_log: "Raw log",
      },
      visibility: {
        available: "available",
        partial: "partial",
        unavailable: "unavailable",
        unknown: "unknown",
      },
      unknownRule: "Unknown domains omit their fields rather than fabricating 0 or []",
      omittedLabel: "Omitted fields",
      gapsLabel: "Content gaps",
      syncLabel: "Sync & hook queue",
      syncStates: {
        synced: "synced",
        pending: "pending",
        stale: "stale",
      },
      pendingLabel: (count: number) => `${count} pending in buffer`,
      proofLabel: "VerificationProof gate",
      proofStepsCount: (passed: number, total: number) => `8-step check ${passed}/${total}`,
      scoreCompare: (v0: number, v1: number, delta: number) =>
        `v0 ${v0.toFixed(1)} -> v1 ${v1.toFixed(1)} (+${delta.toFixed(1)})`,
      conflictLabel: "Optimistic lock conflict",
      conflictDetail: (expected: string, actual: string) =>
        `expected ${expected}, actual ${actual}`,
      refreshedLabel: (hash: string) => `Refreshed baseline ${hash}`,
      receiptLabel: "Atomic writeback & rollback receipt",
      backupLabel: "Backup ID",
      restoredLabel: "Atomically restored",
      legend: {
        discovery: "Discovery",
        traces: "Traces",
        hooks: "Hook queue",
        skills: "Gate & write",
        error: "Conflict",
      },
    },

    architecture: {
      title: "Three-layer architecture and 6-step loop",
      subtitle:
        "External harnesses run without blocking while a thin adapter translates to /api/rsi/v1. The RSI platform stores snapshots in isolated rsi_* tables, pins frozen benchmarks, iterates v1 offline, and signs a VerificationProof before any writeback.",
      perspectiveLabel: "Access-level perspective",
      accessLevels: {
        white_box: "White box (white_box)",
        gray_box: "Gray box (gray_box)",
        black_box: "Black box (black_box)",
      },
      lanes: {
        harness: {
          title: "L1 External Harness",
          subtitle: "Codex CLI / Claude Code / OpenCode / Custom",
          note: "Observation hooks emit empty stdout and exit 0 with zero blocking",
        },
        adapter: {
          title: "L2 Thin Adapter Boundary",
          subtitle: "Exposes /api/rsi/v1 contract",
          note: "Persists local buffer, assigns monotonic revision, runs 8-step Proof checks",
        },
        platform: {
          title: "L3 RSI Platform",
          subtitle: "Isolated rsi_* tables & eval runner",
          note: "Pins Benchmark, iterates v1 offline, signs VerificationProof",
        },
      },
      steps: {
        1: {
          title: "1. Capability discovery",
          detail: "Probe source_id, connection modes, capabilities, and default visibility",
        },
        2: {
          title: "2. History pull",
          detail: "List sessions by page and pull SessionSnapshot through shared merge logic",
        },
        3: {
          title: "3. Live push & hooks",
          detail: "Buffer events locally and push delta or snapshot with four-state hook trust",
        },
        4: {
          title: "4. Benchmark freeze pin",
          detail: "Pin snapshots by (source_id, session_id, revision, content_sha256)",
        },
        5: {
          title: "5. Pull baseline & iterate",
          detail: "Pull complete directory bundle v0 and optimize v1 offline against the Benchmark",
        },
        6: {
          title: "6. Verify before write & rollback",
          detail: "Validate 8-step Proof and base_hashes lock, back up, and replace atomically",
        },
      },
      availability: {
        available: "available",
        conditional: "capability-gated",
        unsupported_501: "501 unsupported",
      },
      domainsLabel: "Trace data completeness",
      domains: {
        messages: "Messages",
        tool_calls: "Tool calls",
        skill_usage: "Skill usage",
        subagents: "Subagents",
        raw_log: "Raw log",
      },
      visibility: {
        available: "available",
        partial: "partial",
        unavailable: "unavailable",
        unknown: "unknown",
      },
      boxNotes: {
        white_box:
          "All methods are supported, five domains are typically available, and automated writeback is enabled.",
        gray_box:
          "harness.info and traces.* are required while hooks and skills follow capability flags; partial domains attach Gap entries and writeback still enforces VerificationProof.",
        black_box:
          "Hook installation and Skill writeback return 501 unsupported_capability; score input/output only and never claim Skill attribution.",
      },
      attributionLabel: "Skill attribution",
      attributionAllowed: "Allowed (deterministic or labeled heuristic evidence)",
      attributionBlocked: "Blocked (input/output scoring only)",
      writebackLabel: "Automated Skill writeback",
      writebackAllowed: "Allowed (requires VerificationProof and baseline hash match)",
      writebackBlocked: "Disabled (returns 501)",
      focusStepHint: "Select any step to highlight its path in the diagram",
      clearFocus: "Show all paths",
      diagram: {
        ariaLabel: "RSI API v1 three-layer decoupled architecture and 6-step loop diagram",
        pause: "Pause flow",
        play: "Play flow",
        l1Title: "L1 External Harness",
        l1Badge: "Non-blocking runtime",
        l2Title: "L2 Thin Adapter",
        l2Badge: "Translate only, never rewrite",
        l3Title: "L3 RSI Platform",
        l3Badge: "Collect, freeze, optimize, verify",
        harnessRuntime: {
          title: "Harness runtime",
          line: "Codex / Claude Code / OpenCode / HTTP",
        },
        observerHook: {
          title: "Observation hook",
          line: "Empty stdout, exit 0, zero blocking",
        },
        sessionsLogs: {
          title: "Sessions & logs",
          line: "Messages, tools, subagents, Skill proof",
        },
        liveSkills: {
          title: "Live Skill directory",
          line: "SKILL.md + scripts + references",
        },
        unifiedReader: {
          title: "Unified reader + local queue",
          line: "Monotonic revision, offline buffer",
        },
        tracesPush: {
          title: "3. traces.push",
          line: "delta / snapshot, ingest token",
        },
        tracesPull: {
          title: "1. harness.info / 2. traces.pull",
          line: "Discover and pull full snapshots",
        },
        skillsOps: {
          title: "5. skills.pull / 6. push & rollback",
          line: "Backup and atomic bundle replace",
        },
        receiver: {
          title: "3. Receiver",
          line: "Arbitrate revision + hashes before ack",
        },
        historyImport: {
          title: "1 & 2. History import",
          line: "Pull by ID via shared merge path",
        },
        rsiStore: {
          title: "Isolated rsi_* store",
          line: "rsi_sources / sessions / revisions",
        },
        frozenBenchmark: {
          title: "4. Frozen Benchmark",
          line: "Pinned by revision + content sha256",
        },
        offlineOpt: {
          title: "Isolated optimizer",
          line: "Iterate v0 -> v1, symmetric runs >= 2",
        },
        proofGate: {
          title: "6. VerificationProof gate",
          line: "8-step check, regressions = []",
        },
        realtimeEvents: "Live events",
        historyRead: "History read",
        pushEdge: "3. Push",
        pullEdge: "1 & 2. Pull",
        ackEdge: "ack",
        sameMerge: "Shared merge",
        freezeEdge: "4. Freeze",
        optimizeEdge: "Same benchmark",
        candidateEdge: "v1 + metrics",
        proofEdge: "6. Proof + base_hashes",
        skillIoEdge: "5. Read v0 / 6. Write v1",
        redlinesTitle: "Five architecture redlines",
        redlines: [
          "Non-blocking capture",
          "Single-writer revision",
          "Explicit gaps",
          "Verify before write",
          "Isolated eval rubric",
        ],
        collectFlow: "Capture & push",
        optimizeFlow: "Freeze & optimize",
        writebackFlow: "Verify & write back",
        inboundPull: "Platform pull",
        pulseNote: "Pulses show data direction",
      },
    },

    contract: {
      title: "Protocol contract and core models",
      subtitle:
        "All 11 standard methods and 4 core data models. Select an item to inspect its route metadata, valid JSON example, field specifications, 8-step Proof checklist, and recovery mapping.",
      choose: "Choose a contract item",
      families: {
        discovery: "Discovery",
        hooks: "Hooks",
        traces: "Traces",
        skills: "Skills",
        extension: "Extension",
        model: "Core models",
      },
      kinds: {
        method: "Method",
        model: "Data model",
      },
      providers: {
        adapter: "Served by Adapter",
        rsi_receiver: "Served by RSI receiver",
        shared: "Shared model",
      },
      meta: {
        provider: "Provider",
        idempotency: "Idempotency",
        scope: "Scope",
      },
      exampleLabel: "Valid JSON example",
      fieldsLabel: "Fields",
      head: {
        field: "Field",
        type: "Type",
        required: "Required",
        meaning: "Meaning",
        example: "Example",
      },
      required: "required",
      optional: "optional",
      items: {
        "harness.info": {
          summary:
            "Report external harness identity, stable source_id, connection modes, access level, capabilities, and default visibility.",
          fields: {
            protocol_version: 'Protocol version, fixed to "v1" matching /api/rsi/v1.',
            source_id:
              "Restart-stable adapter instance identifier (host + home + profile), never cwd.",
            harness_type: "Closed harness enum: codex, claude_code, opencode, penguin, or custom.",
            harness_version:
              "External harness version, tracked separately from the adapter version.",
            connection_modes: 'Supported directions; outbound-only deployments report ["push"].',
            access_level: "Access tier summary: white_box, gray_box, or black_box.",
            capabilities:
              "Per-domain capability flags; callable endpoints follow connection_modes x capabilities.",
            default_visibility:
              "Five-domain baseline; individual snapshots may narrow visibility but never widen it.",
          },
        },
        "hooks.install": {
          summary:
            "Back up existing host config and incrementally install an observation hook by hook_id, with optional dry_run.",
          fields: {
            "request.hook_id":
              "Optional stable hook identifier for idempotent install and uninstall.",
            "request.agent_id": "Target agent identifier.",
            "request.events":
              "Lifecycle hook events to observe (for example session_start, post_tool_use, stop).",
            "request.delivery":
              "Delivery mode: native_log or local_buffer (native_log disabled when source_replay=false).",
            "request.dry_run":
              "When true, validate and preview config changes without writing files.",
            "response.status":
              "RSI protocol hook state: not_installed, pending_trust, active, or broken.",
            "response.config_backup_paths":
              "Backup file paths created before modifying host hook configs.",
            "response.delivery_limits":
              "Local buffer size and retention bounds (recommended 2 GB / 14 days).",
          },
        },
        "hooks.status": {
          summary:
            "Return hook protocol state, external native trust state, definition hashes, and local delivery buffer progress.",
          fields: {
            hook_id: "Hook identifier; omit the query parameter to receive a hooks array.",
            status:
              "Protocol runtime state; enters pending_trust whenever native trust is untrusted or modified.",
            trust_status:
              "Native trust state reported by the adapter: managed, trusted, untrusted, modified, or unknown.",
            current_hash: "SHA-256 hash of the hook definition currently on disk.",
            trusted_hash: "Last definition hash approved by the user or host policy.",
            is_managed:
              "Whether host/enterprise management exempts the hook from manual trust prompts.",
            delivery: "Adapter buffer progress (source_revision, pending_count, buffer_bytes).",
            action_required:
              "Explicit user action hint when intervention is needed (for example trust_hook).",
          },
        },
        "hooks.uninstall": {
          summary:
            "Remove the specified hook_id and restore backed-up config files while preserving buffered events by default.",
          fields: {
            "request.hook_id": "Target hook identifier in the route path.",
            "request.purge_buffer": "Whether to discard unsent buffered events; defaults to false.",
            "response.uninstalled": "Whether the hook definition was removed.",
            "response.restored_paths": "Host config paths restored from backup.",
          },
        },
        "traces.list": {
          summary:
            "Discover external session summaries ordered by source_updated_at DESC with page-based pagination and no public cursor.",
          fields: {
            "request.from": "Lower-bound update timestamp filter (UTC ISO 8601).",
            "request.to": "Upper-bound update timestamp filter (UTC ISO 8601).",
            "request.page": "1-based page number.",
            "request.page_size": "Items per page (1..200, default 50).",
            "request.include_subagents": "Whether to include child sessions, defaulting to true.",
            "response.items": "Ordered list of TraceListItem summaries.",
          },
        },
        "traces.pull": {
          summary:
            "Read a complete SessionSnapshot by session_id; the platform imports pulled snapshots through the same merge path as traces.push.",
          fields: {
            "request.session_id": "Native opaque session ID on the external harness.",
            "request.include_raw_path":
              "Request raw_path when raw_log is available (platform never opens it directly).",
            "response.snapshot": "Full versioned SessionSnapshot payload.",
          },
        },
        "traces.push": {
          summary:
            "Exposed by the RSI receiver to ingest delta or snapshot payloads with monotonic revision arbitration and dual-hash idempotency.",
          fields: {
            "request.mode":
              "Use delta for strict prefix appends; use snapshot whenever turns change, compact, or visibility shifts.",
            "request.base_revision":
              "Required for delta mode; must equal stored_revision or returns 409 revision_gap.",
            "request.strict":
              "When true, older revisions return 409 snapshot_stale instead of stale_ignored.",
            "request.snapshot": "Full SessionSnapshot or SnapshotHeader when pushing a delta.",
            "request.delivery": "Optional adapter delivery buffer telemetry.",
            "response.accepted": "Arbitration outcome: stored, duplicate, or stale_ignored.",
            "response.stored_revision": "Highest revision currently persisted on the receiver.",
            "response.content_sha256": "Confirmed content hash on the stored revision.",
          },
        },
        "skills.pull": {
          summary:
            "Pull complete SkillBundle directories to pin the baseline v0 prior to isolated offline optimization.",
          fields: {
            "request.agent_id": "Optional target agent identifier.",
            "request.names": "Specific skill names to pull; omit to pull all readable scopes.",
            "response.pulled_at": "UTC ISO 8601 timestamp when the bundles were read.",
            "response.skills":
              "Array of complete SkillBundle objects with canonical content_sha256.",
          },
        },
        "skills.push": {
          summary:
            'Restricted to 1 bundle per request, mode="merge", and backup_before_write=true; enforces 8-step Proof and base_hashes lock before atomic rename.',
          fields: {
            "request.mode":
              'Fixed to "merge": adds or updates only the submitted skill without pruning other host skills.',
            "request.skills":
              "Single-element array of SkillBundle; replaces the target skill directory atomically.",
            "request.base_hashes":
              'Baseline hashes pinned during skills.pull (use "absent" for a new skill); mismatches return 409.',
            "request.request_id":
              "Writeback idempotency key; same key + different payload returns 409.",
            "request.verification":
              "Platform-issued VerificationProof checked by the adapter in 8 deterministic steps.",
            "request.rollout_stage": "Rollout observation stage tag (for example canary).",
            "request.backup_before_write":
              "Must be true in v1; backs up the existing directory to staging before rename.",
            "response.backup_id":
              "Backup identifier passed to skills.rollback if recovery is needed.",
            "response.applied": "List of skill names written atomically.",
            "response.trust_state":
              "Host effective state for the updated skill: active, pending_trust, or rejected.",
          },
        },
        "skills.rollback": {
          summary:
            "Verify expected_current_hashes to avoid clobbering manual edits, then atomically restore a prior backup_id.",
          fields: {
            "request.backup_id": "Backup identifier returned by skills.push.",
            "request.names": "Optional subset of skill names to restore.",
            "request.expected_current_hashes":
              "Expected current directory hashes on disk before restoring.",
            "response.restored": "Skill names restored atomically.",
            "response.restored_at": "UTC ISO 8601 timestamp of rollback completion.",
            "response.already_restored":
              "Idempotently returns true when disk contents already match the backup.",
          },
        },
        "eval.run": {
          summary:
            "Optional extension to run one isolated evaluation case on the target harness and return session_id for traces.pull.",
          fields: {
            "request.case_id": "Benchmark case identifier.",
            "request.prompt": "Prompt input for the case.",
            "request.candidate_skills": "Candidate skill names mounted for this isolated run.",
            "request.timeout_s": "Per-case timeout in seconds.",
            "response.status": "Execution outcome: completed, failed, or timeout.",
            "response.session_id": "Generated session ID fetched later via traces.pull.",
            "response.duration_ms": "Elapsed case duration in milliseconds.",
            "response.cost_usd": "Optional estimated execution cost in USD.",
          },
        },
        SessionSnapshot: {
          summary:
            "Versioned session snapshot with five-domain visibility, explicit gaps, and single-writer revision ordering.",
          fields: {
            session_id: "Opaque session identifier from the external harness.",
            source_id: "Restart-stable adapter identifier.",
            harness_type: "External harness type enum.",
            normalization:
              "native for Penguin sessions or normalized for external harnesses (omit unknown fields with a gap).",
            status:
              "Session state: running, idle, completed, interrupted, or unknown (no failed state).",
            revision: "Monotonic persisted revision integer (>= 1) assigned by the adapter.",
            content_sha256: "Digest over visibility-filtered records.",
            metadata_sha256:
              "Digest over stable identity, time bounds, status, lineage, visibility, and gaps.",
            records: "AmspRecord[] ordered by shard and line order; never re-sort by timestamp.",
            visibility:
              "Five-domain visibility map across messages, tool_calls, skill_usage, subagents, and raw_log.",
            gaps: "Structured GapEntry[] for partial, unavailable, or unknown domains without raw secrets.",
            active_skills: "Deduplicated names backed by layer 2 or layer 3 skill_evidence.",
            skill_evidence:
              "Deterministic or heuristic evidence chain for loaded and invoked skills.",
            sync: "Receiver-populated delivery sync state (synced, pending, or stale).",
            integrity: "Read integrity counters such as dropped_lines and torn_tail.",
          },
        },
        SkillBundle: {
          summary:
            "Self-contained skill directory archive hashed over NFC-normalized, UTF-8-sorted rel_path entries.",
          fields: {
            name: "Skill directory name (^[A-Za-z0-9_-]+$).",
            kind: 'Asset kind; v1 supports "skill" only.',
            description: "Human-readable skill description.",
            version: "Self-reported version string (not used as content identity).",
            content_sha256: "Bundle SHA-256 computed over sorted canonical rel_path entries.",
            files:
              "Regular files including root SKILL.md (no absolute paths, .., or symlinks; <= 14 MB / 200 files).",
            "files[].rel_path": "Forward-slash relative path normalized to Unicode NFC.",
            "files[].encoding": "File encoding: utf8 or base64.",
            "files[].content": "Raw file text or base64-encoded bytes.",
          },
        },
        VerificationProof: {
          summary:
            "Mandatory writeback proof demonstrating candidate v1 beats baseline v0 on the same published Benchmark.",
          fields: {
            proof_version: 'Schema version, fixed to "1".',
            proof_sha256: "RFC 8785 JCS canonical SHA-256 computed after omitting proof_sha256.",
            target:
              "Target triple { agent_id, source_id, harness_type } matching the active connection.",
            benchmark_id: "Benchmark identifier.",
            benchmark_content_sha256:
              "Pinned Benchmark hash matching both baseline and candidate sides.",
            benchmark_status: 'Must be "published".',
            comparison_basis: 'Fixed to "same_model_same_runs".',
            runtime: "Model runtime settings (provider, model_id, thinking).",
            eval_environment: "Execution environment: target_harness or platform_mirror.",
            evaluator: "Runner kind, version, and isolation mode.",
            baseline:
              "Baseline v0 evaluation fingerprint, metrics, symmetric runs_per_case (>= 2), and coverage.",
            candidate:
              "Candidate v1 evaluation fingerprint, metrics, symmetric runs_per_case, and coverage.",
            delta: "Metric differences between candidate and baseline.",
            pareto_improved:
              "True only when no comparable metric regresses and at least one strictly improves.",
            regressions: "Per-case regressions; must be [] for automatic approval.",
            gate_policy: "Gate policy: score_strict or pareto.",
            gate_decision: "Decision: approved or override_by_user.",
            override:
              "Manual approval metadata when overridden, or null when approved automatically.",
            candidate_hashes: "Map of skill name to bundle hash matching the skills[] request.",
          },
        },
        RsiError: {
          summary:
            "Uniform error envelope pairing closed error codes and phase with redacted repair_hint guidance.",
          fields: {
            "error.code": "Closed snake_case error code.",
            "error.message": "Redacted human-readable error message.",
            "error.phase": "Protocol phase where the error occurred.",
            "error.retryable": "Whether retrying or backfilling can succeed.",
            "error.repair_hint":
              "Deterministic recovery hint without leaking private benchmark rubrics.",
            "error.details": "Redacted diagnostic details such as expected vs actual hashes.",
          },
        },
      },

      proofChecklist: {
        title: "Adapter 8-step deterministic verification checklist",
        subtitle:
          "The adapter never re-runs benchmarks; any failed step rejects with 422 verification_gate_failed.",
        steps: {
          version_compatible: {
            title: "Version compatible",
            detail: "Confirm proof_version and schema are supported",
          },
          proof_integrity: {
            title: "Tamper check",
            detail: "Recompute RFC 8785 JCS SHA-256 excluding proof_sha256",
          },
          benchmark_locked: {
            title: "Benchmark locked",
            detail: "Verify benchmark_status is published and hashes match both sides",
          },
          gate_satisfied: {
            title: "Gate satisfied",
            detail: "Enforce score_strict or pareto with regressions == [], or complete override",
          },
          coverage_and_symmetry: {
            title: "Coverage & symmetry",
            detail:
              "Require excluded_sessions == 0, full messages/tool_calls, and symmetric runs_per_case >= 2",
          },
          target_matched: {
            title: "Target matched",
            detail: "Match target agent_id, source_id, and harness_type to the connection",
          },
          assets_aligned: {
            title: "Assets aligned",
            detail: "Verify candidate_hashes match submitted skills[] and base_hashes entries",
          },
          evaluation_ids_consistent: {
            title: "Evaluation IDs",
            detail: "Recompute and verify baseline and candidate evaluation_id fingerprints",
          },
        },
      },

      revisionMerge: {
        title: "Three-branch revision arbitration for traces.push and pull imports",
        subtitle:
          "Single-writer revision numbers eliminate clock skew and out-of-order overwrites.",
        head: {
          relation: "Relation",
          snapshot: "snapshot mode",
          delta: "delta mode",
          note: "Error code",
        },
        branches: {
          revision_lt_stored:
            "Returns stale_ignored by default (or 409 snapshot_stale when strict); older snapshots never overwrite newer state.",
          revision_eq_stored:
            "Matches both content_sha256 and metadata_sha256: returns duplicate when equal, or 409 revision_conflict on mismatch.",
          revision_gt_stored:
            "snapshot replaces atomically (required on visibility shifts); delta enforces base_revision == stored and hash match.",
        },
      },

      errorRecovery: {
        title: "Six deterministic RsiError recovery actions",
        subtitle:
          "Map every error code and phase to a concrete recovery path for users and repair agents.",
        actors: { agent: "Repair agent", user: "User action", shared: "Shared" },
        head: {
          action: "Action",
          actor: "Actor",
          codes: "Error codes",
          guidance: "Recovery guidance",
        },
        actions: {
          pull_backfill: {
            label: "Pull backfill",
            guidance: "Resume from last_acked_revision or invoke traces.pull by session_id.",
          },
          repush_rebuild: {
            label: "Repush or rebuild",
            guidance: "Fetch stored_revision and advance with a full snapshot payload.",
          },
          reauthorize: {
            label: "Reauthorize",
            guidance: "Refresh control or ingest Bearer tokens and verify required scopes.",
          },
          manual_handle: {
            label: "Manual action",
            guidance: "Confirm /hooks trust, inspect pinned revisions, or review an override.",
          },
          accept_degradation: {
            label: "Accept degradation",
            guidance: "Record unsupported capability or policy denial and halt automatic retries.",
          },
          manual_merge: {
            label: "Manual merge",
            guidance: "Call skills.pull to refresh baseline v0, inspect diffs, and reconcile.",
          },
        },
      },
    },

    quickstart: {
      title: "Connect an external adapter in two steps",
      step1: {
        title: "Choose deployment topology and declare capabilities",
        subtitle:
          "Bind 127.0.0.1:7364 by default with Bearer Token + JSON. Cross-host links must use a TLS reverse proxy or SSH tunnel.",
        modesLabel: "Connection modes",
        bindLabel: "Default bind",
        securityNote:
          "Separate ingest tokens (traces) from control tokens (reads and skill writeback).",
        topologies: {
          bidirectional: {
            name: "Bidirectional (push + pull)",
            summary:
              "Stream incremental traces via traces.push while the platform calls traces.pull, skills.*, and eval.run.",
          },
          outbound_only: {
            name: "Outbound-only (push-only across NAT)",
            summary:
              "Push snapshots outbound with initial connection metadata; inbound pull and writeback stay disabled.",
          },
        },
      },
      step2: {
        title: "Verify the minimal /api/rsi/v1 contract",
        label: "Choose example",
        curl: "HTTP curl",
        typescript: "TypeScript skeleton",
        response: "Sample responses",
      },
    },

    links: {
      title: "Read on",
      items: {
        spec: {
          name: "PRFC-0028",
          text: "RSI API specification: full contract, Codex CLI 0.172.0 verification plan, and v1 boundaries",
        },
        amsp: {
          name: "AMSP protocol page",
          text: "The underlying session stream and record envelope reused by SessionSnapshot",
        },
        prfc18: {
          name: "PRFC-0018",
          text: "AMSP: standardized agent message and trace stream protocol",
        },
        prfc19: {
          name: "PRFC-0019",
          text: "RSI Toolkits: self-improvement workbench and optimizer design",
        },
        repo: {
          name: "PenguinHarness repository",
          text: "Browse the source code and specification docs on GitHub",
        },
      },
    },
  },
};
