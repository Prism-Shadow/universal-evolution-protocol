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
      tail: " records with built-in Codex CLI and Penguin drivers. Connect other sources through the read-only SDK.",
    },
    browseContract: "Browse protocol contract",
    copyPrompt: "Copy adapter prompt",
    copied: "Copied",
    agentPrompt: (specUrl: string) =>
      `Read the PRFC-0028 RSI API v1 specification at ${specUrl}, then implement a thin adapter exposing /v1 for the target agent harness.\n\nRequirements:\n1. Start with @prismshadow/rsi-adapter/sdk for read-only GET /v1/info, GET /v1/traces and GET /v1/traces/{session_id}. Advertise only supported capabilities. Add traces.push, hooks, skills, targets/1 or asynchronous evaluation as needed.\n2. Authenticate with Bearer Token + JSON only (separate control and ingest scopes). The L3 server binds 127.0.0.1:7373 and the L2 adapter binds 127.0.0.1:7374.\n3. Use a restart-stable source_id (never cwd), assign monotonic revision numbers from a single writer, and compute content_sha256 and metadata_sha256.\n4. Enforce five-domain, four-state visibility (available / partial / unavailable / unknown); omit unavailable or unknown fields with a Gap entry and never coerce unknown to 0 or [].\n5. If writeback is supported, restrict skills.push to mode="merge" and backup_before_write=true, running the 8-step VerificationProof check and base_hashes optimistic lock before staging backup and atomic rename.`,

    player: {
      label: "Protocol loop replay",
      scenarios: {
        verified_push: "Verified writeback",
        partial_gaps: "Partial data",
        conflict_rollback: "Conflict & rollback",
      },
      pause: "Pause",
      play: "Play",
      wireLabel: "Wire (/v1)",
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
        "External harnesses run without blocking while a thin adapter translates to /v1. The RSI platform stores snapshots in isolated rsi_* tables, pins frozen benchmarks, iterates v1 offline, and signs a VerificationProof before any writeback.",
      perspectiveLabel: "Access-level perspective",
      accessLevels: {
        white_box: "White box (white_box)",
        gray_box: "Gray box (gray_box)",
        black_box: "Black box (black_box)",
      },
      lanes: {
        harness: {
          title: "L1 External Harness",
          subtitle: "Codex CLI / Penguin / Custom",
          note: "Observation hooks emit empty stdout and exit 0 with zero blocking",
        },
        adapter: {
          title: "L2 Thin Adapter Boundary",
          subtitle: "Exposes /v1 contract",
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
          line: "Codex CLI / Penguin / HTTP",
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
        "Browse 18 HTTP operations and 4 core models. Check /v1/info for capabilities. Where multiple scopes appear, any one suffices.",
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
      exampleLabel: "JSON excerpt",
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
            protocol_version: 'Protocol version, fixed to "v1" matching /v1.',
            source_id:
              "Restart-stable adapter instance identifier (host + home + profile), never cwd.",
            harness_type: "Closed harness enum: codex, claude_code, opencode, penguin, pi, or custom.",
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
              "Stable hook identifier used for idempotent install and precise uninstall.",
            "request.event": "Native event to observe: Stop or SessionEnd.",
            "request.delivery": "Delivery mode; the current implementation supports local_buffer.",
            "request.dry_run":
              "When true, validate and preview config changes without writing files.",
            "response.changed": "Whether this call actually changed the host configuration.",
            "response.dry_run": "Whether this response is a dry_run preview.",
            "response.hook.hook_id": "Identifier of the installed hook.",
            "response.hook.status":
              "RSI protocol hook state: not_installed, pending_trust, active, or broken.",
            "response.hook.trust_status":
              "Native trust state reported by the adapter: managed, trusted, untrusted, modified, or unknown.",
            "response.hook.delivery":
              "Adapter buffer progress (source_revision, pending_count, buffer_bytes).",
            "response.changes": "Redacted list of configuration changes.",
          },
        },
        "hooks.status": {
          summary:
            "Return hook protocol state, external native trust state, definition hashes, and local delivery buffer progress.",
          fields: {
            "hooks[].hook_id": "Hook identifier.",
            "hooks[].status":
              "Protocol runtime state; enters pending_trust whenever native trust is untrusted or modified.",
            "hooks[].trust_status":
              "Native trust state reported by the adapter: managed, trusted, untrusted, modified, or unknown.",
            "hooks[].current_hash": "SHA-256 hash of the hook definition currently on disk.",
            "hooks[].trusted_hash": "Last definition hash approved by the user or host policy.",
            "hooks[].is_managed":
              "Whether host/enterprise management exempts the hook from manual trust prompts.",
            "hooks[].delivery":
              "Adapter buffer progress (source_revision, pending_count, buffer_bytes).",
            "hooks[].action_required":
              "Explicit user action hint when intervention is needed (for example trust_hook).",
          },
        },
        "hooks.uninstall": {
          summary:
            "Remove the hook named by the DELETE route parameter and restore backed-up config files, with only purge_buffer in the request body and buffered events preserved by default.",
          fields: {
            "request.purge_buffer": "Whether to discard unsent buffered events; defaults to false.",
            "response.hook_id": "Identifier of the removed hook, matching the route parameter.",
            "response.removed": "Whether the hook definition was removed.",
            "response.purged_count": "Number of unsent buffered notifications purged.",
          },
        },
        "traces.list": {
          summary:
            "Discover external session summaries ordered by source_updated_at DESC with page-based pagination, optional workspace filtering, and no public cursor.",
          fields: {
            "request.page": "1-based page number.",
            "request.page_size": "Items per page (1..200, default 50).",
            "request.workspace": "Filter sessions by workspace path.",
            "response.sessions": "Ordered list of TraceListItem summaries.",
            "response.sessions[].session_id":
              "Opaque session identifier from the external harness.",
            "response.sessions[].source_id": "Restart-stable adapter identifier.",
            "response.sessions[].harness_type": "External harness type enum.",
            "response.sessions[].status":
              "Session state: running, idle, completed, interrupted, or unknown.",
            "response.sessions[].started_at":
              "Origin of the start time, such as rollout or session_index.",
            "response.sessions[].source_updated_at":
              "Last update time recorded by the source (UTC ISO 8601).",
            "response.sessions[].workspace":
              "Session workspace path, present only when the source reports it.",
            "response.sessions[].parent_session_id":
              "Parent session ID; null or omitted when there is no fork or subagent lineage.",
            "response.page": "Current page number.",
            "response.page_size": "Item count on the current page.",
            "response.has_more": "Whether more pages are available.",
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
            "request.source_id":
              "Stable source_id of the sending adapter, bound to the credential.",
            "request.strict":
              "When true, older revisions return 409 snapshot_stale instead of stale_ignored.",
            "request.snapshot": "Full SessionSnapshot in snapshot mode.",
            "request.base_revision":
              "Required in delta mode; must equal the receiver's current stored_revision.",
            "request.header": "SnapshotHeader in delta mode (identity, revision, and visibility).",
            "request.append_records": "AmspRecord[] appended in delta mode.",
            "request.connection": "Optional ConnectionSummary of the sending adapter.",
            "response.accepted": "Arbitration outcome: stored, duplicate, or stale_ignored.",
            "response.stored_revision": "Highest revision currently persisted on the receiver.",
            "response.sync":
              "Receiver-reported delivery sync state (synced, pending, or stale with stored_revision).",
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
            "request.agent_id": "Optional target agent identifier.",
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
            "request.dry_run":
              "When true, preview the diff without writing or consuming the request_id.",
            "response.backup_id":
              "Backup identifier passed to skills.rollback if recovery is needed.",
            "response.applied": "List of skill names written atomically.",
            "response.skipped":
              "Skill names skipped because no write was needed or policy excluded them.",
            "response.conflicts":
              "Skills that conflict with current disk state (name, base_hash, current_hash).",
            "response.diffs": "Per-skill file-level change details.",
            "response.diffs[].name": "Skill name the diff belongs to.",
            "response.diffs[].added": "Relative paths added.",
            "response.diffs[].modified": "Relative paths modified.",
            "response.diffs[].removed": "Relative paths removed.",
            "response.bundle_hashes": "Post-write map of skill names to bundle digests.",
            "response.trust_state":
              "Host effective state for the updated skill: active, pending_trust, or rejected.",
            "response.already_applied":
              "True when an idempotent request_id replay returns the prior receipt.",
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
            "response.removed": "Skill names removed because the backup does not contain them.",
            "response.current_hashes":
              "Post-rollback map of skill names to current bundle digests.",
            "response.trust_state":
              "Host effective state after rollback: active, pending_trust, or rejected.",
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
            "request.candidate_skills":
              "Candidate SkillBundle objects mounted for this isolated run.",
            "request.timeout_s": "Per-case timeout in seconds.",
            "request.run_id": "Reuse for identical requests on drivers with deduplication.",
            "request.async":
              "When true, return 202 with a job_id immediately and poll eval.jobs.get for the result.",
            "response.status": "Execution outcome: completed, failed, or timeout.",
            "response.session_id": "Generated session ID fetched later via traces.pull.",
            "response.duration_ms": "Elapsed case duration in milliseconds.",
            "response.cost_usd": "Optional estimated execution cost in USD.",
            "response.artifacts": "Files left in the evaluation workspace with their digests.",
            "response.artifacts[].rel_path": "Artifact relative path.",
            "response.artifacts[].bytes": "Artifact size in bytes.",
            "response.artifacts[].sha256": "Artifact content digest.",
            "response.candidate_hashes": "Applied candidate skill names mapped to bundle digests.",
            "response.job_id": "Job identifier returned by an asynchronous 202 response.",
            "response.state": "Initial state queued or running for an asynchronous job.",
          },
        },
        "project.catalog": {
          summary: "List local Skills and session metadata on a project adapter.",
          fields: {
            "request.cwd": "Worktree-relative directory.",
            "request.range": "Sessions in this directory or the entire tree.",
            "request.page": "One-based page number.",
            "response.targets": "Skill paths and binding versions.",
            "response.sessions": "Session metadata only.",
            "response.has_more": "Whether another page exists.",
          },
        },
        "project.excerpts": {
          summary: "Preview user excerpts with separate permission. The full transcript stays local.",
          fields: {
            "request.cwd": "Worktree-relative directory.",
            "request.range": "Sessions in this directory or the entire tree.",
            "request.session_id": "Choose a session from the catalog.",
            "response.excerpts": "User messages available for selection.",
          },
        },
        "targets.list": {
          summary: "Page through targets in scope. Check each descriptor before evaluation or publication.",
          fields: {
            "request.kind": "Filter by target kind.",
            "response.targets": "Descriptors on this page.",
            "response.has_more": "Whether another page exists.",
          },
        },
        "targets.pull": {
          summary: "Read an asset by target ID. Keep its binding version as the candidate base.",
          fields: {
            "request.target_id": "ID from targets.list.",
            "response.binding_version": "Binding ID, digest and generation.",
          },
        },
        "targets.push": {
          summary: "Publish a candidate with signed proof. Include grant_ref when policy requires it. Signatures and asset bodies are omitted here.",
          fields: {
            "request.request_id": "Reuse on identical retries.",
            "request.candidate": "Base binding, change and candidate digest.",
            "request.verification": "Signed target proof.",
            "response.restore_ref": "Keep for rollback.",
          },
        },
        "targets.rollback": {
          summary: "Check the current binding before restoring. Supply a rollback grant when required.",
          fields: {
            "request.request_id": "Rollback request ID.",
            "request.binding_id": "Binding to restore.",
            "request.expected_current": "Must match the current version.",
            "request.restore_ref": "Restore reference from the write receipt.",
            "request.reason": "Reason for rollback.",
          },
        },
        "eval.jobs.get": {
          summary: "Poll with the job_id from asynchronous eval.run. At completed, failed or timeout, inspect result or error.",
          fields: {
            "response.job_id": "Job ID from the path.",
            "response.state": "Queued, running or terminal state.",
            "response.created_at": "Creation time.",
            "response.updated_at": "Last update.",
          },
        },
        SessionSnapshot: {
          summary:
            "Versioned session snapshot with five-domain visibility, explicit gaps, and single-writer revision ordering.",
          fields: {
            session_id: "Opaque session identifier from the external harness.",
            source_id: "Restart-stable adapter identifier.",
            harness_type: "External harness type enum.",
            harness_version: "Harness version, separate from the adapter version.",
            workspace: "Session workspace path, present only when the source reports it.",
            forked_from_id:
              "Session this one was forked from. Null or omitted when there is no fork.",
            started_at_source: "Origin of the start time, such as rollout or session_index.",
            child_sessions:
              "Child session references. Omit the field and record a Gap when the domain is unknown or unavailable.",
            "child_sessions[].source_id": "source_id of the adapter that owns the child session.",
            "child_sessions[].relation": "Relation to the parent session, for example subagent.",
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
            proof_sha256: "RFC 8785 JCS canonical SHA-256 computed after omitting proof_sha256 and signature.",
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
            "baseline.bundle_sha256":
              "Baseline skill bundle digest; null when the skill does not exist yet.",
            "candidate.bundle_sha256": "Candidate skill bundle digest.",
            "baseline.metrics.tokens":
              "Baseline input and output token counts. They are part of the evaluation_id fingerprint.",
            "candidate.metrics.tokens":
              "Candidate input and output token counts. They are part of the evaluation_id fingerprint.",
            "baseline.data_coverage.sessions":
              "Benchmark sessions the baseline covered. Auto-approval requires each domain's available count to equal sessions.",
            "candidate.data_coverage.sessions":
              "Benchmark sessions the candidate covered. The count must match the baseline.",
            delta: "Metric differences between candidate and baseline.",
            pareto_improved:
              "True only when no comparable metric regresses and at least one strictly improves.",
            regressions: "Per-case regressions; must be [] for automatic approval.",
            gate_policy: "Gate policy: score_strict or pareto.",
            gate_decision: "Decision: approved or override_by_user.",
            override:
              "Manual approval metadata when overridden, or null when approved automatically.",
            candidate_hashes: "Map of skill name to bundle hash matching the skills[] request.",
            signature:
              "Optional L3 Ed25519 signature block; adapters must verify it when trusted keys are configured.",
            "signature.key_id": "Stable identifier of the L3 public key used to sign.",
            "signature.value":
              'Base64url Ed25519 signature over "rsi-proof-sig-v1\\0" || proof_sha256.',
          },
        },
        RsiError: {
          summary:
            "Uniform error envelope pairing closed error codes and phase with redacted repair_hint guidance.",
          fields: {
            "error.code": "Closed snake_case error code.",
            "error.message": "Redacted human-readable error message.",
            "error.phase":
              "Error phase: discovery, pull_traces, push_traces, hook, skills, push, rollback, eval, or internal.",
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
            detail: "Recompute RFC 8785 JCS SHA-256 excluding proof_sha256 and signature",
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
              "Require excluded_sessions == 0, messages and tool_calls available counts equal to sessions, and symmetric runs_per_case >= 2",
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
          "The L3 RSI server binds 127.0.0.1:7373 and the L2 adapter binds 127.0.0.1:7374, using Bearer Token + JSON. Cross-host links must use a TLS reverse proxy or SSH tunnel.",
        modesLabel: "Connection modes",
        bindLabel: "Default bind",
        securityNote:
          "Use ingest tokens for L3 pushes and control tokens for L2 access. The read-only SDK supports pull only. Set a dedicated RSI_CONTROL_TOKEN and leave port 7374 free for the SDK example.",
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
        title: "Probe a running adapter or start a read-only SDK source",
        label: "Choose example",
        curl: "HTTP curl",
        typescript: "Read-only SDK",
        response: "Full driver response excerpts",
      },
    },

    links: {
      title: "Read on",
      items: {
        spec: {
          name: "PRFC-0028",
          text: "Standalone routes, targets, asynchronous evaluation and writeback proofs",
        },
        cli: { name: "CLI", text: "Start the local stack and import benchmarks or Harbor subsets" },
        sdk: { name: "Adapter SDK", text: "Connect a custom source with a read-only trace adapter" },
        workbench: { name: "UEP Workbench", text: "Extract cases from sessions, run, pause and replay experiments" },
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
          name: "UEP repository",
          text: "Browse the source code and specification docs on GitHub",
        },
      },
    },
  },
};
