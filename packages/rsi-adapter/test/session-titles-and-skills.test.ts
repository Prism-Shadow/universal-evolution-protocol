/**
 * Behavioral coverage for native session titles and skill evidence across all 4 drivers,
 * `cleanSessionTitle` / `ClaudeTitleTracker`, `CaptureQueue`, and `createTraceDriver`:
 * - Title cleaning: whitespace/control collapse, system tag & `[use_skills]` stripping, unclosed
 *   system prefix rejection, surrogate-safe 240-char cap, empty -> undefined.
 * - CaptureQueue & TraceDriver: preserves cleaned `title`, omits empty, advances revision when
 *   only `title` changes, validates `TraceData.title` / `TraceSummary.title`.
 * - Codex: `state_<n>.sqlite` version priority (`name` > `title`), missing `name` fallback,
 *   locked/corrupt/missing SQLite fallback to `session_index.jsonl`, symlink skipping, fast-path
 *   cache refresh when title changes, `[use_skills]` & completed `Skill` tool calls.
 * - Claude Code: `custom-title` > `ai-title` > `summary` priority & latest-wins across head +
 *   bounded tail (>64 KiB complete lines), `attributionSkill` (`available`) vs `Read`/`Bash`/
 *   `Skill`/`[use_skills]`/`$skill` (`partial` + `heuristic_only`) vs empty (`unknown`).
 * - OpenCode: `session_v2.title` on list & pull, missing `title` column hardening, native
 *   `skill`/`user.skills` (`available`) + `tool_read`/`shell_read`, `partial` vs `unknown`.
 * - Penguin: `sessions.title` on list & pull, missing `title` column hardening, `[use_skills]` /
 *   `tool_read` / `shell_read` under `partial`, suppressed under `unknown`, checked-empty
 *   `active_skills: []` when `visibility.skill_usage === "available"`.
 */
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AmspRecord, VisibilityMap } from "@prismshadow/rsi-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import { ClaudeCodeDriver } from "../src/drivers/claude-code/driver.js";
import { normalizeClaudeTranscript } from "../src/drivers/claude-code/normalize.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { readClaudeSessionHead } from "../src/drivers/codex/project.js";
import { discoverRolloutFiles, resolveCodexTitles } from "../src/drivers/codex/rollout.js";
import { collectSkillEvidence, combineSkillEvidence } from "../src/drivers/codex/skill-evidence.js";
import { OpenCodeDriver } from "../src/drivers/opencode/driver.js";
import { normalizeOpenCodeSession } from "../src/drivers/opencode/normalize.js";
import {
  findOpenCodeSession,
  listOpenCodeSessions,
  openOpenCodeDb,
} from "../src/drivers/opencode/reader.js";
import { PenguinDriver } from "../src/drivers/penguin/driver.js";
import { findPenguinSession, listPenguinSessions, openWebDb } from "../src/drivers/penguin/reader.js";
import { cleanSessionTitle, ClaudeTitleTracker, MAX_SESSION_TITLE_CHARS } from "../src/drivers/title.js";
import { createTraceDriver } from "../src/drivers/trace.js";
import { CaptureQueue, previewSessionSnapshot } from "../src/queue/capture.js";
import { reconstructPushPayload } from "../src/queue/deliver.js";
import type { TraceData } from "../src/sdk.js";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

describe("session titles and skill evidence", () => {
  const dirs: string[] = [];
  const dbs: AdapterDatabase[] = [];
  const closables: { close(): void }[] = [];

  afterEach(async () => {
    for (const item of closables.splice(0)) item.close();
    for (const db of dbs.splice(0)) db.close();
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTmp(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  describe("cleanSessionTitle and ClaudeTitleTracker", () => {
    it("strips system prefixes and [use_skills] blocks, collapses control chars, and caps at 240 chars", () => {
      expect(cleanSessionTitle(undefined)).toBeUndefined();
      expect(cleanSessionTitle(null)).toBeUndefined();
      expect(cleanSessionTitle(42)).toBeUndefined();
      expect(cleanSessionTitle("   \n\t\u0007  ")).toBeUndefined();

      expect(
        cleanSessionTitle(
          "[use_skills]\nskills: alpha, beta\n[/use_skills]\n<environment_context><cwd>/tmp</cwd></environment_context>\n  Fix\t\tbuild\nnow\u0001  ",
        ),
      ).toBe("Fix build now");

      expect(cleanSessionTitle("<system-reminder>keep out</system-reminder>")).toBeUndefined();
      expect(cleanSessionTitle("<turn_aborted>aborted</turn_aborted> Real title")).toBe("Real title");
      expect(cleanSessionTitle("<command-name>/review</command-name>  PR check")).toBe("PR check");
      expect(cleanSessionTitle("# AGENTS.md instructions for /repo\nDo things")).toBeUndefined();
      expect(cleanSessionTitle("# CLAUDE.md instructions\nRule")).toBeUndefined();
      expect(cleanSessionTitle("<environment_context>unclosed body")).toBeUndefined();

      const long = "a".repeat(239) + "\u{1F600}" + "b".repeat(10);
      const capped = cleanSessionTitle(long);
      expect(capped).toBeDefined();
      expect(capped!.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_CHARS);
      expect(capped).toBe("a".repeat(239));
    });

    it("resolves Claude titles by custom-title > ai-title > summary and latest wins per priority", () => {
      const tracker = new ClaudeTitleTracker();
      tracker.absorb({ type: "summary", summary: "First summary" });
      tracker.absorb({ type: "summary", summary: "Second summary" });
      expect(tracker.resolve()).toBe("Second summary");

      tracker.absorb({ type: "ai-title", aiTitle: "AI draft" });
      tracker.absorb({ type: "summary", summary: "Later summary" });
      expect(tracker.resolve()).toBe("AI draft");

      tracker.absorb({ type: "ai-title", aiTitle: "<system-reminder>ignored</system-reminder>" });
      expect(tracker.resolve()).toBe("AI draft");

      tracker.absorb({ type: "custom-title", customTitle: "Manual 1" });
      tracker.absorb({ type: "custom-title", title: "  Manual 2\n" });
      tracker.absorb({ type: "ai-title", aiTitle: "Later AI" });
      expect(tracker.resolve()).toBe("Manual 2");
    });
  });

  describe("CaptureQueue and TraceDriver title propagation", () => {
    it("preserves cleaned title in preview/capture and detects title-only revision changes", async () => {
      const root = await makeTmp("rsi-cap-title-");
      const db = openAdapterDatabase(path.join(root, "state"));
      dbs.push(db);
      const queue = new CaptureQueue(db.queue);
      const records: AmspRecord[] = [
        {
          timestamp: "2026-12-01T00:00:00.000Z",
          type: "model_msg",
          payload: { type: "text", role: "user", text: "hello" },
        },
      ];
      const base = {
        sourceId: "src-1",
        sessionId: "ses-title",
        harnessType: "codex" as const,
        normalization: "normalized" as const,
        startedAt: "2026-12-01T00:00:00.000Z",
        startedAtSource: "transcript" as const,
        updatedAt: "2026-12-01T00:00:01.000Z",
        status: "idle" as const,
        visibility: FULL_VISIBILITY,
        records,
        homeRef: root,
        rolloutPath: path.join(root, "rollout.jsonl"),
        fileIdentity: "1:1:1:1",
        byteOffset: 10,
      };

      const previewEmpty = previewSessionSnapshot({
        ...base,
        title: "  <system-reminder>x</system-reminder>  ",
      });
      expect(previewEmpty).not.toHaveProperty("title");

      const previewNamed = previewSessionSnapshot({ ...base, title: "  First\nTitle  " });
      expect(previewNamed.title).toBe("First Title");

      const first = await queue.captureSession({ ...base, title: "First Title" });
      expect(first).toMatchObject({ status: "captured", revision: 1 });
      const rev1Row = db.queue.getRevision("src-1", "ses-title", 1)!;
      const push1 = reconstructPushPayload(db.queue, rev1Row);
      expect(push1.mode).toBe("snapshot");
      if (push1.mode === "snapshot") {
        expect(push1.snapshot.title).toBe("First Title");
      }

      const same = await queue.captureSession({ ...base, title: "First   Title" });
      expect(same).toMatchObject({ status: "unchanged", revision: 1 });

      const renamed = await queue.captureSession({ ...base, title: "Renamed Title" });
      expect(renamed).toMatchObject({ status: "captured", revision: 2 });
      const rev2Row = db.queue.getRevision("src-1", "ses-title", 2)!;
      const push2 = reconstructPushPayload(db.queue, rev2Row);
      expect(push2.mode).toBe("snapshot");
      if (push2.mode === "snapshot") {
        expect(push2.snapshot.title).toBe("Renamed Title");
      }
    });

    it("cleans and forwards title on TraceDriver list and pull and rejects non-string titles", async () => {
      let currentTitle: unknown = "  SDK\tSession  ";
      const visibility: VisibilityMap = {
        messages: "available",
        tool_calls: "unknown",
        raw_log: "unknown",
        skill_usage: "unknown",
        subagents: "unknown",
      };
      const driver = createTraceDriver(
        {
          id: "sdk.test",
          version: "1",
          visibility,
          list: async () => ({
            sessions: [
              {
                session_id: "s1",
                status: "completed",
                started_at: "2026-12-01T00:00:00.000Z",
                source_updated_at: "2026-12-01T00:00:01.000Z",
                title: currentTitle as string,
              },
            ],
            hasMore: false,
          }),
          read: async (): Promise<TraceData> => ({
            status: "completed",
            started_at: "2026-12-01T00:00:00.000Z",
            started_at_source: "transcript",
            updated_at: "2026-12-01T00:00:01.000Z",
            title: currentTitle as string,
            records: [
              {
                timestamp: "2026-12-01T00:00:00.000Z",
                type: "model_msg",
                payload: { type: "text", role: "user", text: "hi" },
              },
            ],
          }),
        },
        "src-sdk",
      );

      const listed = await driver.listTraces({});
      expect(listed.sessions[0]?.title).toBe("SDK Session");

      const pulled = await driver.pullTrace({ session_id: "s1" }, () => 1);
      expect(pulled.snapshot.title).toBe("SDK Session");

      currentTitle = "<environment_context>hidden</environment_context>";
      const strippedList = await driver.listTraces({});
      expect(strippedList.sessions[0]).not.toHaveProperty("title");
      const strippedPull = await driver.pullTrace({ session_id: "s1" }, () => 2);
      expect(strippedPull.snapshot).not.toHaveProperty("title");

      currentTitle = 12345;
      await expect(driver.listTraces({})).rejects.toMatchObject({ code: "source_unavailable" });
      await expect(driver.pullTrace({ session_id: "s1" }, () => 3)).rejects.toMatchObject({
        code: "source_unavailable",
      });
    });
  });

  describe("Codex titles and skill evidence", () => {
    it("prefers highest state_<n>.sqlite version (name > title), falls back on missing column/corrupt db to session_index.jsonl, and skips symlinks", async () => {
      const codexHome = await makeTmp("rsi-codex-titles-");

      // state_3.sqlite has older title; state_10.sqlite has higher version and missing `name` column.
      const db3 = new sqlite.DatabaseSync(path.join(codexHome, "state_3.sqlite"));
      db3.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT);");
      db3.prepare("INSERT INTO threads (id, name, title) VALUES (?, ?, ?)").run(
        "s1",
        "Older v3",
        "v3 fallback",
      );
      db3.close();

      const db10 = new sqlite.DatabaseSync(path.join(codexHome, "state_10.sqlite"));
      db10.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT);");
      db10.prepare("INSERT INTO threads (id, title) VALUES (?, ?)").run("s1", "From v10 title");
      db10.close();

      // Corrupt state_99.sqlite should be ignored safely and fall through to state_10 / state_3.
      await writeFile(path.join(codexHome, "state_99.sqlite"), "not a sqlite file");

      await writeFile(
        path.join(codexHome, "session_index.jsonl"),
        jsonLine({ id: "s1", thread_name: "Index should lose to sqlite" }) +
          jsonLine({ id: "s2", thread_name: "Initial index" }) +
          jsonLine({ id: "s2", title: "  Latest index title  " }),
      );

      const resolved = await resolveCodexTitles(codexHome, ["s1", "s2", "s3"]);
      expect(resolved.get("s1")).toBe("From v10 title");
      expect(resolved.get("s2")).toBe("Latest index title");
      expect(resolved.has("s3")).toBe(false);

      // Symlinked state.sqlite and session_index.jsonl are ignored.
      const symHome = await makeTmp("rsi-codex-sym-");
      const targetDb = path.join(codexHome, "state_10.sqlite");
      const targetIdx = path.join(codexHome, "session_index.jsonl");
      let linked = false;
      try {
        await symlink(targetDb, path.join(symHome, "state.sqlite"));
        await symlink(targetIdx, path.join(symHome, "session_index.jsonl"));
        linked = true;
      } catch {
        linked = false;
      }
      if (linked) {
        const symResolved = await resolveCodexTitles(symHome, ["s1", "s2"]);
        expect(symResolved.size).toBe(0);
      }
    });

    it("refreshes Codex fast-path snapshot when SQLite thread name updates and extracts [use_skills] + Skill tool evidence", async () => {
      const root = await makeTmp("rsi-codex-drv-");
      const codexHome = path.join(root, "codex");
      const day = path.join(codexHome, "sessions", "2026", "12", "10");
      await mkdir(day, { recursive: true });

      const sqlitePath = path.join(codexHome, "state_5.sqlite");
      const stateDb = new sqlite.DatabaseSync(sqlitePath);
      stateDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT);");
      stateDb
        .prepare("INSERT INTO threads (id, name, title) VALUES (?, ?, ?)")
        .run("sess-codex", "Initial Thread Name", "Fallback Title");
      stateDb.close();

      await writeFile(
        path.join(day, "rollout-1.jsonl"),
        jsonLine({
          timestamp: "2026-12-10T00:00:00.000Z",
          type: "session_meta",
          payload: { id: "sess-codex", cwd: "/proj/codex", timestamp: "2026-12-10T00:00:00.000Z" },
        }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:01.000Z",
            type: "event_msg",
            payload: {
              type: "user_message",
              message: "[use_skills]\nskills: loaded-alpha, loaded-beta\n[/use_skills]\nPlease run $used-gamma",
            },
          }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:02.000Z",
            type: "response_item",
            payload: {
              type: "function_call",
              name: "functions.Skill",
              call_id: "call_sk_1",
              arguments: JSON.stringify({ skill: "used-gamma" }),
            },
          }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:03.000Z",
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: "call_sk_1",
              output: "done",
            },
          }),
      );

      const rollouts = await discoverRolloutFiles(codexHome);
      expect(rollouts[0]?.title).toBe("Initial Thread Name");

      const config = resolveConfig({
        driver: "codex",
        codexHome,
        stateDir: path.join(root, "state"),
        sourceId: "src-codex",
      });
      const db = openAdapterDatabase(config.stateDir);
      dbs.push(db);
      const driver = new CodexDriver({ config, db, evalAvailable: false });

      const listed = await driver.listTraces({});
      expect(listed.sessions[0]?.title).toBe("Initial Thread Name");

      const first = await driver.pullTrace({ session_id: "sess-codex" }, (id, c, m) =>
        db.assignRevision(config.sourceId, id, c, m),
      );
      expect(first.snapshot.title).toBe("Initial Thread Name");
      expect(first.snapshot.active_skills).toEqual(["loaded-alpha", "loaded-beta", "used-gamma"]);
      expect(first.snapshot.skill_evidence).toEqual([
        {
          name: "loaded-alpha",
          layer: "loaded",
          method: "use_skills_marker",
          confidence: "deterministic",
        },
        {
          name: "loaded-beta",
          layer: "loaded",
          method: "use_skills_marker",
          confidence: "deterministic",
        },
        {
          name: "used-gamma",
          layer: "used",
          method: "explicit_invocation",
          confidence: "deterministic",
        },
      ]);

      // Update SQLite thread title without touching the rollout JSONL; cache fast-path must refresh.
      const reopen = new sqlite.DatabaseSync(sqlitePath);
      reopen.prepare("UPDATE threads SET name = ? WHERE id = ?").run("Renamed Thread", "sess-codex");
      reopen.close();

      const second = await driver.pullTrace({ session_id: "sess-codex" }, (id, c, m) =>
        db.assignRevision(config.sourceId, id, c, m),
      );
      expect(second.snapshot.title).toBe("Renamed Thread");
      expect(second.snapshot.revision).toBe(first.snapshot.revision + 1);
    });

    it("ignores incomplete Skill tool calls and preserves $skill heuristic when not backed by Skill tool", () => {
      const records: AmspRecord[] = [
        {
          timestamp: "2026-12-10T00:00:00.000Z",
          type: "model_msg",
          payload: { type: "text", role: "user", text: "Use $only-heuristic and $aborted-skill" },
        },
        {
          timestamp: "2026-12-10T00:00:01.000Z",
          type: "model_msg",
          payload: {
            type: "tool_call",
            role: "assistant",
            name: "Skill",
            tool_call_id: "c_fail",
            arguments: JSON.stringify({ name: "aborted-skill" }),
          },
        },
        {
          timestamp: "2026-12-10T00:00:02.000Z",
          type: "model_msg",
          payload: {
            type: "tool_call_output",
            role: "user",
            tool_call_id: "c_fail",
            output: "err",
            status: "fatal",
          },
        },
      ];
      const evidence = collectSkillEvidence(records);
      expect(evidence).toEqual([
        {
          name: "aborted-skill",
          layer: "used",
          method: "explicit_invocation",
          confidence: "heuristic",
        },
        {
          name: "only-heuristic",
          layer: "used",
          method: "explicit_invocation",
          confidence: "heuristic",
        },
      ]);
      const combined = combineSkillEvidence(["meta-skill"], records);
      expect(combined.hasMetadataSkill).toBe(true);
      expect(combined.activeSkills).toEqual(["aborted-skill", "meta-skill", "only-heuristic"]);
      expect(combined.skillEvidence).toContainEqual({
        name: "meta-skill",
        layer: "used",
        method: "source_metadata",
        confidence: "deterministic",
      });
    });
  });

  describe("Claude Code titles and skill evidence", () => {
    it("reads head + >64 KiB tail complete lines for custom-title > ai-title > summary and pulls skill evidence", async () => {
      const root = await makeTmp("rsi-claude-titles-");
      const claudeDir = path.join(root, "claude");
      const projectDir = path.join(claudeDir, "projects", "-tmp-proj");
      await mkdir(projectDir, { recursive: true });

      const bigSessionPath = path.join(projectDir, "ses-big.jsonl");
      const filler = "x".repeat(4096);
      const bigLines = [
        jsonLine({
          type: "user",
          timestamp: "2026-12-12T00:00:00.000Z",
          sessionId: "ses-big",
          cwd: "/tmp/proj",
          message: { role: "user", content: "[use_skills]\nplan-skill\n[/use_skills]\nStart" },
        }),
        jsonLine({ type: "summary", summary: "Early summary" }),
        ...Array.from({ length: 20 }, (_, i) =>
          jsonLine({
            type: "assistant",
            timestamp: `2026-12-12T00:00:0${i % 9}.000Z`,
            message: { id: `m_${i}`, role: "assistant", content: [{ type: "text", text: filler }] },
          }),
        ),
        jsonLine({
          type: "assistant",
          timestamp: "2026-12-12T00:01:00.000Z",
          message: {
            id: "m_read",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "tool_r1",
                name: "Read",
                input: { file_path: "/home/u/.claude/skills/read-skill/SKILL.md" },
              },
            ],
          },
        }),
        jsonLine({
          type: "user",
          timestamp: "2026-12-12T00:01:01.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_r1", content: "ok", is_error: false }],
          },
        }),
        jsonLine({ type: "ai-title", aiTitle: "Late AI Title" }),
        jsonLine({ type: "custom-title", customTitle: "  Tail Custom Title  " }),
      ];
      await writeFile(bigSessionPath, bigLines.join(""));

      const info = await stat(bigSessionPath);
      const head = await readClaudeSessionHead({
        sessionId: "ses-big",
        filePath: bigSessionPath,
        projectDir,
        mtimeMs: info.mtimeMs,
        size: info.size,
        identity: `${info.dev}:${info.ino}`,
        kind: "main",
      });
      expect(head).not.toBeNull();
      expect(head?.workspace).toBe("/tmp/proj");
      expect(head?.title).toBe("Tail Custom Title");

      const config = resolveConfig({
        driver: "claude_code",
        claudeConfigDir: claudeDir,
        stateDir: path.join(root, "state"),
        sourceId: "src-claude",
      });
      const db = openAdapterDatabase(config.stateDir);
      dbs.push(db);
      const driver = new ClaudeCodeDriver({ config, db, evalAvailable: false });

      const listed = await driver.listTraces({});
      expect(listed.sessions[0]?.title).toBe("Tail Custom Title");

      const pulled = await driver.pullTrace({ session_id: "ses-big" }, (id, c, m) =>
        db.assignRevision(config.sourceId, id, c, m),
      );
      expect(pulled.snapshot.title).toBe("Tail Custom Title");
      expect(pulled.snapshot.visibility.skill_usage).toBe("partial");
      expect(pulled.snapshot.gaps).toContainEqual({
        domain: "skill_usage",
        reason: "heuristic_only",
      });
      expect(pulled.snapshot.active_skills).toEqual(["plan-skill", "read-skill"]);
      expect(pulled.snapshot.skill_evidence).toEqual([
        {
          name: "plan-skill",
          layer: "loaded",
          method: "use_skills_marker",
          confidence: "deterministic",
        },
        {
          name: "read-skill",
          layer: "loaded",
          method: "tool_read",
          confidence: "deterministic",
        },
      ]);
    });

    it("distinguishes attributionSkill (available) vs empty (unknown)", () => {
      const withMeta = normalizeClaudeTranscript(
        [
          {
            type: "assistant",
            timestamp: "2026-12-12T00:00:00.000Z",
            attributionSkill: "review-pr",
            message: { role: "assistant", content: [{ type: "text", text: "reviewing" }] },
          },
          {
            type: "ai-title",
            aiTitle: "Review PR",
          },
        ],
        "ses-meta",
      );
      expect(withMeta.title).toBe("Review PR");
      expect(withMeta.visibility.skill_usage).toBe("available");
      expect(withMeta.gaps.some((g) => g.domain === "skill_usage")).toBe(false);
      expect(withMeta.activeSkills).toEqual(["review-pr"]);
      expect(withMeta.skillEvidence).toEqual([
        {
          name: "review-pr",
          layer: "used",
          method: "source_metadata",
          confidence: "deterministic",
        },
      ]);

      const withoutSkills = normalizeClaudeTranscript(
        [
          {
            type: "user",
            timestamp: "2026-12-12T00:00:00.000Z",
            message: { role: "user", content: "plain question" },
          },
        ],
        "ses-empty",
      );
      expect(withoutSkills.visibility.skill_usage).toBe("unknown");
      expect(withoutSkills.gaps).toContainEqual({ domain: "skill_usage", reason: "unreported" });
      expect(withoutSkills.activeSkills).toBeUndefined();
      expect(withoutSkills.skillEvidence).toBeUndefined();
    });
  });

  describe("OpenCode titles and skill evidence", () => {
    it("reads session_v2.title, tolerates older schema missing title column, and merges native + read skill evidence", async () => {
      const root = await makeTmp("rsi-oc-titles-");
      const legacyDbPath = path.join(root, "legacy.db");
      const legacyDb = new sqlite.DatabaseSync(legacyDbPath);
      legacyDb.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          directory TEXT NOT NULL,
          version TEXT NOT NULL,
          parent_id TEXT,
          fork_session_id TEXT,
          model TEXT,
          tokens_input INTEGER NOT NULL DEFAULT 0,
          tokens_output INTEGER NOT NULL DEFAULT 0,
          tokens_reasoning INTEGER NOT NULL DEFAULT 0,
          tokens_cache_read INTEGER NOT NULL DEFAULT 0,
          tokens_cache_write INTEGER NOT NULL DEFAULT 0,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_busy INTEGER,
          time_idle INTEGER,
          time_archived INTEGER
        );
        INSERT INTO session_v2 (id, directory, version, time_created, time_updated)
        VALUES ('ses_legacy', '/tmp/legacy', '1.0.0', 1000, 2000);
      `);
      legacyDb.close();

      const openedLegacy = openOpenCodeDb(legacyDbPath)!;
      closables.push(openedLegacy);
      expect(listOpenCodeSessions(openedLegacy)[0]?.title).toBe("");
      expect(findOpenCodeSession(openedLegacy, "ses_legacy")?.title).toBe("");

      const dbPath = path.join(root, "opencode.db");
      const db = new sqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          directory TEXT NOT NULL,
          title TEXT,
          version TEXT NOT NULL,
          parent_id TEXT,
          fork_session_id TEXT,
          model TEXT,
          tokens_input INTEGER NOT NULL DEFAULT 0,
          tokens_output INTEGER NOT NULL DEFAULT 0,
          tokens_reasoning INTEGER NOT NULL DEFAULT 0,
          tokens_cache_read INTEGER NOT NULL DEFAULT 0,
          tokens_cache_write INTEGER NOT NULL DEFAULT 0,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_busy INTEGER,
          time_idle INTEGER,
          time_archived INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_part (
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          type TEXT NOT NULL,
          call_id TEXT,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY (message_id, ordinal)
        );
      `);
      db.prepare(
        `INSERT INTO session_v2 (id, directory, title, version, time_created, time_updated, time_idle)
         VALUES (?, '/tmp/oc', ?, '2.5.1', 1000, 2000, 2000)`,
      ).run("ses_native", "  OpenCode\nNative Title  ");
      db.prepare(
        `INSERT INTO session_v2 (id, directory, title, version, time_created, time_updated, time_idle)
         VALUES (?, '/tmp/oc', ?, '2.5.1', 1000, 1500, 1500)`,
      ).run("ses_heur", "<system-reminder>noise</system-reminder> Heuristic Session");

      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("m1", "ses_native", "skill", 0, 1000, JSON.stringify({ name: "native-sk" }));
      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        "m2",
        "ses_native",
        "user",
        1,
        1100,
        JSON.stringify({ text: "run", skills: [{ name: "user-sk" }] }),
      );
      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        "m3",
        "ses_native",
        "shell",
        2,
        1200,
        JSON.stringify({
          shellID: "sh1",
          command: "cat ~/.config/opencode/skills/shell-sk/SKILL.md",
          status: "exited",
          output: "content",
        }),
      );

      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("m4", "ses_heur", "assistant", 0, 1100, JSON.stringify({ content: [], finish: "stop" }));
      db.prepare(
        `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "m4",
        "ses_heur",
        0,
        "tool",
        "t1",
        1100,
        JSON.stringify({
          type: "tool",
          id: "t1",
          name: "read",
          state: {
            status: "completed",
            input: { path: "skills/part-sk/SKILL.md" },
            content: [{ type: "text", text: "ok" }],
          },
        }),
      );
      db.close();

      const driver = new OpenCodeDriver({
        dbPath,
        skillsDir: path.join(root, "skills"),
        sourceId: "src-oc",
        visibility: FULL_VISIBILITY,
      });
      closables.push(driver);

      const listed = await driver.listTraces({});
      expect(listed.sessions.find((s) => s.session_id === "ses_native")?.title).toBe(
        "OpenCode Native Title",
      );
      expect(listed.sessions.find((s) => s.session_id === "ses_heur")?.title).toBe(
        "Heuristic Session",
      );

      const nativePull = await driver.pullTrace({ session_id: "ses_native" }, () => 1);
      expect(nativePull.snapshot.title).toBe("OpenCode Native Title");
      expect(nativePull.snapshot.visibility.skill_usage).toBe("available");
      expect(nativePull.snapshot.active_skills).toEqual(["native-sk", "shell-sk", "user-sk"]);
      expect(nativePull.snapshot.skill_evidence).toEqual([
        {
          name: "native-sk",
          layer: "used",
          method: "source_metadata",
          confidence: "deterministic",
        },
        {
          name: "shell-sk",
          layer: "loaded",
          method: "shell_read",
          confidence: "deterministic",
        },
        {
          name: "user-sk",
          layer: "used",
          method: "source_metadata",
          confidence: "deterministic",
        },
      ]);

      const heurPull = await driver.pullTrace({ session_id: "ses_heur" }, () => 1);
      expect(heurPull.snapshot.visibility.skill_usage).toBe("partial");
      expect(heurPull.snapshot.gaps).toContainEqual({
        domain: "skill_usage",
        reason: "heuristic_only",
      });
      expect(heurPull.snapshot.active_skills).toEqual(["part-sk"]);
      expect(heurPull.snapshot.skill_evidence).toEqual([
        {
          name: "part-sk",
          layer: "loaded",
          method: "tool_read",
          confidence: "deterministic",
        },
      ]);

      // Empty session normalizes to skill_usage: "unknown" with no active_skills/skill_evidence.
      const normEmpty = normalizeOpenCodeSession({
        session: {
          id: "s0",
          directory: "/tmp",
          version: "2.5.1",
          title: "",
          parentId: null,
          forkSessionId: null,
          model: null,
          tokensInput: 0,
          tokensOutput: 0,
          tokensReasoning: 0,
          tokensCacheRead: 0,
          tokensCacheWrite: 0,
          timeCreated: 1000,
          timeUpdated: 1000,
          timeBusy: null,
          timeIdle: 1000,
          timeArchived: null,
        },
        messages: [],
        parts: [],
        childIds: [],
      });
      expect(normEmpty.visibility.skill_usage).toBe("unknown");
      expect(normEmpty.activeSkills).toEqual([]);
      expect(normEmpty.skillEvidence).toEqual([]);
    });
  });

  describe("Penguin titles and skill evidence", () => {
    it("reads legacy and current titles, respects unknown skill policy, and keeps checked-empty available", async () => {
      const root = await makeTmp("rsi-penguin-ts-");
      const legacyDir = path.join(root, "legacy");
      await mkdir(legacyDir, { recursive: true });
      const legacyDb = new sqlite.DatabaseSync(path.join(legacyDir, "web.db"));
      legacyDb.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_active_at TEXT
        );
        INSERT INTO sessions (session_id, project_id, agent_id, workspace, created_at, last_active_at)
        VALUES ('p-old', 'proj', 'ag', '/tmp', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      `);
      legacyDb.close();
      const openedLegacy = openWebDb(legacyDir)!;
      closables.push(openedLegacy);
      expect(listPenguinSessions(openedLegacy, "proj", "ag")[0]?.title).toBeUndefined();
      expect(findPenguinSession(openedLegacy, "p-old")?.title).toBeUndefined();

      const dataDir = path.join(root, "data");
      await mkdir(path.join(dataDir, "projects", "proj", "agents", "ag", "agent_state"), {
        recursive: true,
      });
      await mkdir(
        path.join(dataDir, "projects", "proj", "agents", "ag", "traces", "2026-12-10"),
        { recursive: true },
      );
      await writeFile(
        path.join(dataDir, "projects", "proj", "agents", "ag", "agent_state", "system_config.yaml"),
        "name: ag\n",
      );

      const web = new sqlite.DatabaseSync(path.join(dataDir, "web.db"));
      web.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          title TEXT,
          created_at TEXT NOT NULL,
          last_active_at TEXT
        );
        CREATE TABLE trace_files (
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          file_index INTEGER NOT NULL,
          date TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          PRIMARY KEY (project_id, agent_id, session_id, file_index)
        );
      `);
      web
        .prepare(
          `INSERT INTO sessions (session_id, project_id, agent_id, workspace, title, created_at, last_active_at)
           VALUES (?, 'proj', 'ag', '/tmp/w', ?, '2026-12-10T00:00:00.000Z', '2026-12-10T00:01:00.000Z')`,
        )
        .run("s-with-skills", "  Penguin\nTitle  ");
      web
        .prepare(
          `INSERT INTO sessions (session_id, project_id, agent_id, workspace, title, created_at, last_active_at)
           VALUES (?, 'proj', 'ag', '/tmp/w', ?, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:30.000Z')`,
        )
        .run("s-empty", "");
      web
        .prepare(
          `INSERT INTO trace_files (project_id, agent_id, session_id, file_index, date, size_bytes)
           VALUES ('proj', 'ag', ?, 1, '2026-12-10', 100)`,
        )
        .run("s-with-skills");
      web
        .prepare(
          `INSERT INTO trace_files (project_id, agent_id, session_id, file_index, date, size_bytes)
           VALUES ('proj', 'ag', ?, 1, '2026-12-10', 100)`,
        )
        .run("s-empty");
      web.close();

      await writeFile(
        path.join(
          dataDir,
          "projects",
          "proj",
          "agents",
          "ag",
          "traces",
          "2026-12-10",
          "s-with-skills_001.jsonl",
        ),
        jsonLine({
          timestamp: "2026-12-10T00:00:00.000Z",
          type: "model_msg",
          payload: {
            type: "text",
            role: "user",
            text: "[use_skills]\nalpha\n[/use_skills]\nDo work",
          },
        }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:01.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call",
              role: "assistant",
              name: "read_file",
              tool_call_id: "c1",
              arguments: JSON.stringify({ path: "agent_state/skills/beta/SKILL.md" }),
            },
          }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:02.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call_output",
              role: "tool",
              tool_call_id: "c1",
              output: "ok",
              status: "completed",
            },
          }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:03.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call",
              role: "assistant",
              name: "bash",
              tool_call_id: "c2",
              arguments: JSON.stringify({ command: "cat skills/gamma/SKILL.md" }),
            },
          }) +
          jsonLine({
            timestamp: "2026-12-10T00:00:04.000Z",
            type: "model_msg",
            payload: {
              type: "tool_call_output",
              role: "tool",
              tool_call_id: "c2",
              output: "ok",
              status: "completed",
            },
          }),
      );
      await writeFile(
        path.join(
          dataDir,
          "projects",
          "proj",
          "agents",
          "ag",
          "traces",
          "2026-12-10",
          "s-empty_001.jsonl",
        ),
        jsonLine({
          timestamp: "2026-12-10T00:00:00.000Z",
          type: "model_msg",
          payload: { type: "text", role: "user", text: "hello" },
        }),
      );

      const unknownVis: VisibilityMap = { ...FULL_VISIBILITY, skill_usage: "unknown" };
      const drvUnknown = new PenguinDriver({
        penguinDataDir: dataDir,
        sourceId: "src-p",
        projectId: "proj",
        agentId: "ag",
        visibility: unknownVis,
        statusOverlay: false,
      });
      closables.push(drvUnknown);

      const listed = await drvUnknown.listTraces({});
      expect(listed.sessions.find((s) => s.session_id === "s-with-skills")?.title).toBe(
        "Penguin Title",
      );
      expect(listed.sessions.find((s) => s.session_id === "s-empty")).not.toHaveProperty("title");

      const restricted = await drvUnknown.pullTrace({ session_id: "s-with-skills" }, () => 1);
      expect(restricted.snapshot.visibility.skill_usage).toBe("unknown");
      expect(restricted.snapshot.active_skills).toBeUndefined();
      expect(restricted.snapshot.skill_evidence).toBeUndefined();
      const drvPartial = new PenguinDriver({
        penguinDataDir: dataDir, sourceId: "src-p", projectId: "proj", agentId: "ag",
        visibility: { ...FULL_VISIBILITY, skill_usage: "partial" }, statusOverlay: false,
      });
      closables.push(drvPartial);
      const withSkills = await drvPartial.pullTrace({ session_id: "s-with-skills" }, () => 1);
      expect(withSkills.snapshot.title).toBe("Penguin Title");
      expect(withSkills.snapshot.visibility.skill_usage).toBe("partial");
      expect(withSkills.snapshot.gaps).toContainEqual({
        domain: "skill_usage",
        reason: "heuristic_only",
      });
      expect(withSkills.snapshot.active_skills).toEqual(["alpha", "beta", "gamma"]);
      expect(withSkills.snapshot.skill_evidence).toEqual([
        { name: "alpha", layer: "loaded", method: "use_skills_marker", confidence: "deterministic" },
        { name: "beta", layer: "loaded", method: "tool_read", confidence: "deterministic" },
        { name: "gamma", layer: "loaded", method: "shell_read", confidence: "deterministic" },
      ]);

      const emptyUnknown = await drvUnknown.pullTrace({ session_id: "s-empty" }, () => 1);
      expect(emptyUnknown.snapshot.visibility.skill_usage).toBe("unknown");
      expect(emptyUnknown.snapshot.gaps).toContainEqual({
        domain: "skill_usage",
        reason: "unreported",
      });
      expect(emptyUnknown.snapshot).not.toHaveProperty("active_skills");
      expect(emptyUnknown.snapshot).not.toHaveProperty("skill_evidence");

      const drvAvail = new PenguinDriver({
        penguinDataDir: dataDir,
        sourceId: "src-p",
        projectId: "proj",
        agentId: "ag",
        visibility: FULL_VISIBILITY,
        statusOverlay: false,
      });
      closables.push(drvAvail);

      const emptyAvail = await drvAvail.pullTrace({ session_id: "s-empty" }, () => 1);
      expect(emptyAvail.snapshot.visibility.skill_usage).toBe("available");
      expect(emptyAvail.snapshot.active_skills).toEqual([]);
      expect(emptyAvail.snapshot).not.toHaveProperty("skill_evidence");
    });
  });
});
