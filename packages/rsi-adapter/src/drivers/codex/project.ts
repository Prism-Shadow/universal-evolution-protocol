import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  computeSkillBundleSha256,
  RsiError,
  validateAndDecodeSkillBundle,
  type ProjectCatalog,
  type ProjectExcerpt,
  type ProjectQuery,
  type TargetAsset,
} from "@prismshadow/rsi-protocol";
import { assetSlot, withAssetLocks } from "../../asset-locks.js";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { listInstalledSkillNames, readInstalledSkillBundle } from "../../skills/engine.js";
import { claudeProjectsDir } from "../claude-code/paths.js";
import {
  claudeEntryMatchesSession,
  discoverClaudeSessions,
  readClaudeTranscript,
  type ClaudeSessionFile,
} from "../claude-code/transcript.js";
import { rolloutEvents } from "./rollout-messages.js";
import { groupOpenCodeParts, iso, openCodeUserText } from "../opencode/normalize.js";
import { ClaudeTitleTracker } from "../title.js";
import { domainVisible } from "../trace-visibility.js";
import { openCodeHeads, openCodeTranscript } from "../opencode/store.js";
import { discoverPiSessions, readPiSession } from "../pi/transcript.js";
import { piMessageText } from "../pi/normalize.js";
import {
  discoverRolloutFiles,
  listDiscoveredRollouts,
  readRolloutIncremental,
  type DiscoveredRollout,
  type RolloutRawEntry,
} from "./rollout.js";

const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
const CLAUDE_HEAD_MAX_BYTES = 64 * 1024;
const CLAUDE_HEAD_MAX_LINES = 16;
const MAX_DATE_MS = 8.64e15;
const EPOCH = new Date(0).toISOString();

const hash = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const key = (dir: string) => (process.platform === "win32" ? dir.toLowerCase() : dir);
const relative = (root: string, dir: string) =>
  path.relative(root, dir).split(path.sep).join("/") || ".";
const missing = () =>
  new RsiError("session_not_found", "Session is unavailable in this directory.", {
    phase: "pull_traces",
  });

function invalid(): never {
  throw new RsiError("invalid_request", "Invalid or out-of-scope project selection.", {
    phase: "discovery",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve the nearest worktree, including linked worktrees whose .git is a file. */
export function locateProject(cwd: string) {
  const current = realpathSync.native(cwd);
  if (!statSync(current).isDirectory()) invalid();
  let root = current;
  while (!existsSync(path.join(root, ".git"))) {
    const up = path.dirname(root);
    if (root === up) {
      root = current;
      break;
    }
    root = up;
  }
  return {
    root,
    cwd: relative(root, current),
    worktreeId: "tree_" + hash(key(root)).slice(0, 32),
  };
}

/** Check components, not string prefixes. Reject junctions, nested repos and missing paths. */
function inside(root: string, dir: string): boolean {
  if (!path.isAbsolute(dir)) return false;
  const rel = path.relative(root, dir);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return false;
  let current = root;
  try {
    if (key(realpathSync.native(root)) !== key(root)) return false;
    for (const part of rel ? rel.split(path.sep) : []) {
      if (part.toLowerCase() === ".git") return false;
      current = path.join(current, part);
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || existsSync(path.join(current, ".git"))) {
        return false;
      }
    }
    return key(realpathSync.native(dir)) === key(current);
  } catch {
    return false;
  }
}

export function insideWorktree(root: string, dir: string): boolean {
  return inside(root, dir);
}

export function safeTranscriptFile(file: string, baseDir?: string): boolean {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
    if (baseDir !== undefined) {
      const realBase = realpathSync.native(baseDir);
      const expected = path.join(realBase, path.relative(baseDir, file));
      return key(realpathSync.native(file)) === key(expected);
    }
    const realParent = realpathSync.native(path.dirname(file));
    return key(realpathSync.native(file)) === key(path.join(realParent, path.basename(file)));
  } catch {
    return false;
  }
}

export function matchesWorkspaceFilter(
  filterWorkspace: string,
  sessionWorkspace: string | null | undefined,
): boolean {
  if (!sessionWorkspace) return false;
  if (key(path.resolve(sessionWorkspace)) === key(path.resolve(filterWorkspace))) return true;
  try {
    const resolvedFilter = realpathSync.native(filterWorkspace);
    return inside(resolvedFilter, sessionWorkspace);
  } catch {
    return false;
  }
}

function queryOf(root: string, body: Record<string, unknown>): ProjectQuery {
  const { cwd, range, page = 1 } = body;
  if (
    typeof cwd !== "string" ||
    !cwd ||
    cwd.includes("\\") ||
    path.isAbsolute(cwd) ||
    (range !== "tree" && range !== "directory") ||
    typeof page !== "number" ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000
  ) {
    invalid();
  }
  const dir = path.resolve(root, cwd);
  if (!inside(root, dir) || relative(root, dir) !== cwd) invalid();
  return { cwd, range, page };
}

function cleanUserText(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  if (
    /^(?:<(?:environment_context|permissions instructions|skill|turn_aborted|command-name|local-command-|system-reminder)\b|# (?:AGENTS|CLAUDE)\.md instructions)/i.test(
      text,
    )
  ) {
    return "";
  }
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/\b(?:Bearer\s+\S+|(?:sk-|gh[pousr]_)[\w-]{10,})/gi, "[redacted]")
    .replace(
      /(\b[\w-]*(?:key|secret|token|password)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    );
}

function claudeUserText(entry: Record<string, unknown>): string {
  if (entry.type !== "user" || entry.isMeta === true || entry.promptSource === "system") return "";
  const message = isRecord(entry.message) ? entry.message : undefined;
  const content = message?.content;
  if (typeof content === "string") return cleanUserText(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return cleanUserText(parts.join("\n"));
}

function claudeTimestamp(entry: Record<string, unknown>): string | undefined {
  const raw = entry.timestamp;
  if (typeof raw === "string" && raw !== "") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS) {
      return new Date(parsed).toISOString();
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = Math.abs(raw) < 10_000_000_000 ? raw * 1000 : raw;
    if (Math.abs(ms) <= MAX_DATE_MS) return new Date(ms).toISOString();
  }
  return undefined;
}

export interface ClaudeSessionHead {
  session: ClaudeSessionFile;
  workspace: string | null;
  startedAt: string;
  updatedAt: string;
  title?: string;
}

export function uniqueClaudeHeads(heads: ClaudeSessionHead[]): ClaudeSessionHead[] {
  const counts = new Map<string, number>();
  for (const { session } of heads) counts.set(session.sessionId, (counts.get(session.sessionId) ?? 0) + 1);
  return heads.filter(({ session }) => counts.get(session.sessionId) === 1);
}

async function readWindow(
  handle: Awaited<ReturnType<typeof open>>,
  start: number,
  length: number,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

/**
 * Bounded metadata reader for Claude Code transcripts: reads the head window (`<= 64 KiB`, with
 * `startedAt`/`workspace` from the first 16 lines) and, for larger files, a bounded tail window
 * (`<= 64 KiB`, complete lines only) to pick up appended `custom-title` / `ai-title` / `summary`.
 */
export async function readClaudeSessionHead(
  session: ClaudeSessionFile,
): Promise<ClaudeSessionHead | null> {
  if (!safeTranscriptFile(session.filePath)) return null;
  const handle = await open(session.filePath, "r").catch(() => null);
  if (handle === null) return null;
  try {
    const stat = await handle.stat({ bigint: true });
    const fileSize = Number(stat.size);
    const cap = Math.min(fileSize, CLAUDE_HEAD_MAX_BYTES);
    const mtimeMs = Number(stat.mtimeMs);
    const mtimeIso = new Date(mtimeMs).toISOString();
    if (cap <= 0) {
      return { session, workspace: null, startedAt: mtimeIso, updatedAt: mtimeIso };
    }
    const headBuf = await readWindow(handle, 0, cap);
    const text = headBuf.toString("utf8");
    const lines = text.split("\n");
    if (fileSize > CLAUDE_HEAD_MAX_BYTES && !text.endsWith("\n")) {
      lines.pop();
    }
    let workspace: string | null = null;
    let startedAt: string | undefined;
    const titleTracker = new ClaudeTitleTracker();
    const absorbLine = (rawLine: string, allowHeadFields: boolean): boolean => {
      const line = rawLine.trim();
      if (!line) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return true;
      }
      if (!isRecord(parsed)) return true;
      const entrySessionId =
        typeof parsed.sessionId === "string" && parsed.sessionId !== ""
          ? parsed.sessionId
          : typeof parsed.session_id === "string" && parsed.session_id !== ""
            ? parsed.session_id
            : undefined;
      if (!claudeEntryMatchesSession(session, entrySessionId)) {
        return false;
      }
      if (allowHeadFields) {
        if (startedAt === undefined) {
          startedAt = claudeTimestamp(parsed);
        }
        if (workspace === null && typeof parsed.cwd === "string" && parsed.cwd !== "") {
          workspace = parsed.cwd;
        }
      }
      titleTracker.absorb(parsed);
      return true;
    };

    for (let i = 0; i < lines.length; i++) {
      if (!absorbLine(lines[i] ?? "", i < CLAUDE_HEAD_MAX_LINES)) {
        return null;
      }
    }

    if (fileSize > CLAUDE_HEAD_MAX_BYTES) {
      const tailStart = fileSize - CLAUDE_HEAD_MAX_BYTES;
      const tailWithPrev = await readWindow(handle, tailStart - 1, CLAUDE_HEAD_MAX_BYTES + 1);
      if (tailWithPrev.length > 1) {
        const startsOnLineBoundary = tailWithPrev[0] === 0x0a;
        let tailText = tailWithPrev.subarray(1).toString("utf8");
        if (!startsOnLineBoundary) {
          const firstNl = tailText.indexOf("\n");
          tailText = firstNl === -1 ? "" : tailText.slice(firstNl + 1);
        }
        if (tailText !== "") {
          for (const tailLine of tailText.split("\n")) {
            if (!absorbLine(tailLine, false)) {
              return null;
            }
          }
        }
      }
    }

    const title = titleTracker.resolve();
    const resolvedStarted = startedAt ?? mtimeIso;
    const startedMs = Date.parse(resolvedStarted);
    const updatedAt =
      Number.isFinite(startedMs) && mtimeMs <= startedMs ? resolvedStarted : mtimeIso;
    return {
      session,
      workspace,
      startedAt: resolvedStarted,
      updatedAt,
      ...(title !== undefined ? { title } : {}),
    };
  } finally {
    await handle.close();
  }
}

export interface VerifiedClaudeSession {
  session: ClaudeSessionFile;
  entries: unknown[];
  droppedLines: number;
  tornTail: boolean;
  byteOffset: number;
  identity: string;
  workspace: string | null;
  moved: boolean;
  invalidSessionId: boolean;
  startedAt: string;
  updatedAt: string;
}

/**
 * Full ownership and attribution re-verification for the preview / pull path.
 * Checks every entry for session-id consistency and mid-session `cwd` drift.
 */
export async function verifyClaudeSessionFull(
  session: ClaudeSessionFile,
): Promise<VerifiedClaudeSession | null> {
  if (!safeTranscriptFile(session.filePath) || session.size > MAX_PREVIEW_BYTES) return null;
  let read;
  try {
    read = await readClaudeTranscript(session.filePath, session.identity);
  } catch {
    return null;
  }
  if (!safeTranscriptFile(session.filePath) || read.identity !== session.identity) return null;
  let workspace: string | null = null;
  let moved = false;
  let invalidSessionId = false;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  for (const entry of read.entries) {
    if (!isRecord(entry)) continue;
    const entrySessionId =
      typeof entry.sessionId === "string" && entry.sessionId !== ""
        ? entry.sessionId
        : typeof entry.session_id === "string" && entry.session_id !== ""
          ? entry.session_id
          : undefined;
    if (!claudeEntryMatchesSession(session, entrySessionId)) {
      invalidSessionId = true;
      break;
    }
    if (typeof entry.cwd === "string" && entry.cwd !== "") {
      if (workspace === null) workspace = entry.cwd;
      else if (entry.cwd !== workspace) moved = true;
    }
    const ts = claudeTimestamp(entry);
    if (ts !== undefined) {
      if (startedAt === undefined || ts < startedAt) startedAt = ts;
      if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    }
  }
  const fallbackIso = new Date(session.mtimeMs).toISOString();
  return {
    session,
    entries: read.entries,
    droppedLines: read.droppedLines,
    tornTail: read.tornTail,
    byteOffset: read.byteOffset,
    identity: read.identity,
    workspace,
    moved,
    invalidSessionId,
    startedAt: startedAt ?? fallbackIso,
    updatedAt: updatedAt ?? fallbackIso,
  };
}

export function codexEntriesMovedOrInvalid(
  entries: readonly RolloutRawEntry[],
  sessionId: string,
  workspace: string,
): boolean {
  const head = entries[0];
  if (
    head?.type !== "session_meta" ||
    (head.payload.id ?? head.payload.session_id) !== sessionId ||
    (head.payload.cwd ?? head.payload.workspace) !== workspace
  ) {
    return true;
  }
  const parentId =
    typeof head.payload.parent_thread_id === "string" ? head.payload.parent_thread_id : undefined;
  for (const entry of entries.slice(1)) {
    if (entry.type === "session_meta" || entry.type === "turn_context") {
      const cwd = entry.payload.cwd ?? entry.payload.workspace;
      if (cwd !== undefined && cwd !== workspace) return true;
    }
    if (entry.type === "session_meta") {
      const id = entry.payload.id ?? entry.payload.session_id;
      if (id === sessionId || (parentId !== undefined && id === parentId)) continue;
      return true;
    }
  }
  return false;
}

export function opencodeMessageMoved(data: unknown, expectedDir: string): boolean {
  if (!isRecord(data)) return false;
  const cwd = isRecord(data.path) ? data.path.cwd : undefined;
  if (typeof cwd === "string" && cwd && cwd !== expectedDir) return true;
  if (typeof data.cwd === "string" && data.cwd !== "" && data.cwd !== expectedDir) return true;
  if (typeof data.directory === "string" && data.directory !== "" && data.directory !== expectedDir) {
    return true;
  }
  return false;
}

/** Only relative Skill roots are persisted. Trace discovery and preview never touch the delivery queue. */
export class WorktreeProject {
  readonly worktreeId: string;

  constructor(
    readonly root: string,
    private readonly config: AdapterConfig,
    private readonly db: AdapterDatabase,
  ) {
    this.worktreeId = "tree_" + hash(key(root)).slice(0, 32);
  }

  containsWorkspace(workspace: string | null | undefined): boolean {
    return Boolean(workspace && inside(this.root, workspace));
  }

  safeFile(file: string): boolean {
    return safeTranscriptFile(file);
  }

  scopes(): string[] {
    // A new workspace may contain Skills before any catalog request or transcript exists.
    if (this.config.managed) {
      for (const relativeRoot of this.skillSubdirs()) {
        const dir = path.join(this.root, relativeRoot);
        if (this.safeRoot(dir)) this.db.registerProjectScope(this.scope(dir), relativeRoot);
      }
    }
    return this.db.projectScopes().filter((scope) => {
      const rel = this.db.projectDirectory(scope);
      if (!rel) return false;
      const dir = path.resolve(this.root, rel);
      return scope === this.scope(dir) && this.safeRoot(dir);
    });
  }

  private scope(dir: string): string {
    return "project_" + hash(this.worktreeId, key(dir));
  }

  private safeRoot(dir: string): boolean {
    const globals = [
      path.join(homedir(), ".agents", "skills"),
      path.join(homedir(), ".claude", "skills"),
      path.join(homedir(), ".config", "opencode", "skills"),
      path.join(this.config.codexHome, "skills"),
      path.join(this.config.claudeConfigDir, "skills"),
      this.config.opencodeSkillsDir,
      path.join(homedir(), ".pi", "agent", "skills"),
      ...(this.config.piAgentDir ? [path.join(this.config.piAgentDir, "skills")] : []),
    ];
    return inside(this.root, dir) && !globals.some((global) => key(dir) === key(global));
  }

  private skillSubdirs(): readonly string[] {
    if (this.config.driver === "claude_code") return [".claude/skills", ".agents/skills"];
    if (this.config.driver === "opencode") {
      return [".opencode/skills", ".claude/skills", ".agents/skills"];
    }
    if (this.config.driver === "pi") return [".pi/skills", ".agents/skills"];
    return [".codex/skills", ".agents/skills"];
  }

  skillsDir(scope: string): string {
    const rel = this.db.projectDirectory(scope);
    if (!rel) invalid();
    const dir = path.resolve(this.root, rel);
    if (scope !== this.scope(dir) || !this.safeRoot(dir)) invalid();
    return dir;
  }

  validateUpdate(before: TargetAsset, after: TargetAsset): void {
    const base = validateAndDecodeSkillBundle(before.body);
    const proposed = validateAndDecodeSkillBundle(after.body);
    if (!base.ok || !proposed.ok || base.name !== proposed.name) invalid();
    const md = proposed.files.find((f) => f.rel_path === "SKILL.md");
    if (
      !md ||
      computeSkillBundleSha256(base.files.map((f) => (f.rel_path === "SKILL.md" ? md : f))) !==
        after.digest
    ) {
      throw new RsiError("target_write_denied", "Project updates can only change SKILL.md.", {
        phase: "push",
      });
    }
  }

  /** Compare the full bundle twice. Only SKILL.md is replaceable in a live project. */
  async replace(
    scope: string,
    name: string,
    expected: string,
    asset: TargetAsset | null,
    phase: "push" | "rollback",
  ) {
    const dir = this.skillsDir(scope);
    const decoded = validateAndDecodeSkillBundle(asset?.body);
    if (
      !decoded.ok ||
      decoded.name !== name ||
      decoded.content_sha256 !== asset?.digest ||
      !/^[A-Za-z0-9_-]+$/.test(name)
    ) {
      invalid();
    }
    const next = decoded.files.find((f) => f.rel_path === "SKILL.md");
    if (!next) invalid();
    const file = path.join(dir, name, "SKILL.md");
    const check = async () => {
      const live = await readInstalledSkillBundle(this.skillsDir(scope), name, phase, true);
      if (!live || live.bundle.content_sha256 !== expected) {
        throw new RsiError("binding_conflict", "The project Skill changed during review.", {
          phase,
        });
      }
      this.validateUpdate(
        { kind: "skill", format: "skill-bundle/1", digest: expected, body: live.bundle },
        asset,
      );
      return live.files.find((f) => f.rel_path === "SKILL.md")!.bytes;
    };
    await check();
    const tmp = path.join(dir, ".uep-" + randomUUID());
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(next.bytes);
      await handle.chmod(lstatSync(file).mode & 0o777);
      await handle.sync();
      await handle.close();
      const before = await check();
      // No event-loop yield between observing the editor's latest bytes and replacement.
      if (
        dir !== this.skillsDir(scope) ||
        !inside(this.root, path.dirname(file)) ||
        !lstatSync(file).isFile() ||
        !readFileSync(file).equals(before)
      ) {
        throw new RsiError("binding_conflict", "The project Skill was edited.", { phase });
      }
      renameSync(tmp, file);
    } finally {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
    }
  }

  async rollouts(): Promise<DiscoveredRollout[]> {
    const home = this.config.codexHome;
    if (lstatSync(path.join(home, "sessions"), { throwIfNoEntry: false })?.isSymbolicLink()) {
      return [];
    }
    const allowed = new Map<string, boolean>();
    return (await discoverRolloutFiles(home)).filter(({ workspace, filePath }) => {
      if (!workspace) return false;
      if (!allowed.has(workspace)) allowed.set(workspace, inside(this.root, workspace));
      return allowed.get(workspace) && safeTranscriptFile(filePath, home);
    });
  }

  /** Discovery path: reads bounded head metadata only (`<= 64 KiB`). */
  async claudeSessionHeads(sessionId?: string, includeChildren = false): Promise<ClaudeSessionHead[]> {
    const projectsRoot = claudeProjectsDir(this.config.claudeConfigDir);
    if (lstatSync(projectsRoot, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
    const discovered = await discoverClaudeSessions(this.config.claudeConfigDir, {
      sessionId, mainOnly: !includeChildren,
    });
    const allowed = new Map<string, boolean>();
    const out: ClaudeSessionHead[] = [];
    for (const session of discovered) {
      if (!safeTranscriptFile(session.filePath, projectsRoot)) continue;
      const head = await readClaudeSessionHead(session);
      if (head === null || head.workspace === null) continue;
      if (!allowed.has(head.workspace)) {
        allowed.set(head.workspace, inside(this.root, head.workspace));
      }
      if (allowed.get(head.workspace)) {
        out.push(head);
      }
    }
    out.sort((a, b) => {
      const aMs = Date.parse(a.updatedAt);
      const bMs = Date.parse(b.updatedAt);
      if (aMs !== bMs) return aMs > bMs ? -1 : 1;
      return a.session.sessionId < b.session.sessionId
        ? -1
        : a.session.sessionId > b.session.sessionId
          ? 1
          : 0;
    });
    return uniqueClaudeHeads(out);
  }

  /** Read session metadata only. A catalog request never loads transcript bodies. */
  opencodeSessionHeads() {
    const allowed = new Map<string, boolean>();
    const rows = openCodeHeads({
      dbPath: this.config.opencodeDbPath,
      dataDir: this.config.opencodeDataDir,
      accepts: (row) => {
        if (!allowed.has(row.directory)) allowed.set(row.directory, inside(this.root, row.directory));
        return allowed.get(row.directory)!;
      },
    });
    return rows.map((row) => ({
      sessionId: row.id,
      workspace: row.directory,
      startedAt: iso(row.timeCreated),
      updatedAt: iso(row.timeUpdated),
    })).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
      (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  }

  private async listProjectSessions(
    current: string,
    range: "directory" | "tree",
    page: number,
  ): Promise<{
    items: Array<{ sessionId: string; workspace: string; updatedAt: string }>;
    hasMore: boolean;
  }> {
    if (this.config.driver === "claude_code") {
      const all = await this.claudeSessionHeads();
      const filtered = all.filter(
        (item) =>
          range === "tree" ||
          (item.workspace !== null && key(path.resolve(item.workspace)) === key(current)),
      );
      const start = (page - 1) * 20;
      const slice = filtered.slice(start, start + 20);
      return {
        items: slice.map((s) => ({
          sessionId: s.session.sessionId,
          workspace: s.workspace!,
          updatedAt: s.updatedAt,
        })),
        hasMore: start + slice.length < filtered.length,
      };
    }
    if (this.config.driver === "pi") {
      const all = await discoverPiSessions(this.config.piAgentDir, (dir) => this.containsWorkspace(dir));
      const filtered = all.filter(
        (item) => range === "tree" || key(path.resolve(item.cwd!)) === key(current),
      );
      const start = (page - 1) * 20;
      const slice = filtered.slice(start, start + 20);
      return {
        items: slice.map((s) => ({
          sessionId: s.sessionId,
          workspace: s.cwd!,
          updatedAt: new Date(s.mtimeMs).toISOString(),
        })),
        hasMore: start + slice.length < filtered.length,
      };
    }
    if (this.config.driver === "opencode") {
      const all = this.opencodeSessionHeads();
      const filtered = all.filter(
        (item) => range === "tree" || key(path.resolve(item.workspace)) === key(current),
      );
      const start = (page - 1) * 20;
      const slice = filtered.slice(start, start + 20);
      return {
        items: slice,
        hasMore: start + slice.length < filtered.length,
      };
    }
    const { items, hasMore } = listDiscoveredRollouts(await this.rollouts(), {
      ...(range === "directory" ? { workspace: current } : {}),
      page,
      pageSize: 20,
    });
    return {
      items: items.map((r) => ({
        sessionId: r.sessionId,
        workspace: r.workspace!,
        updatedAt: r.updatedAt,
      })),
      hasMore,
    };
  }

  async catalog(body: Record<string, unknown>): Promise<ProjectCatalog> {
    const { cwd, range, page } = queryOf(this.root, body);
    const current = path.resolve(this.root, cwd);
    const { items, hasMore } = await this.listProjectSessions(current, range, page!);
    const targets: ProjectCatalog["targets"] = [];
    const seenScopes = new Set<string>();
    for (let here = current; ; here = path.dirname(here)) {
      for (const relSubdir of this.skillSubdirs()) {
        const dir = path.join(here, ...relSubdir.split("/"));
        if (this.safeRoot(dir)) {
          const scope = this.scope(dir);
          if (seenScopes.has(scope)) continue;
          seenScopes.add(scope);
          this.db.registerProjectScope(scope, relative(this.root, dir));
          for (const name of await listInstalledSkillNames(dir, { includeCandidateRoots: false })) {
            const slot = assetSlot("skill", dir, name);
            const version = await withAssetLocks(
              this.config.coordinatorDir ?? this.config.stateDir,
              [slot],
              "skills",
              async () => {
                const installed = await readInstalledSkillBundle(
                  this.skillsDir(scope),
                  name,
                  "skills",
                  true,
                ).catch(() => null);
                if (!installed) return null;
                return this.db.targets.reconcileBinding({
                  assetId: slot.id,
                  sourceId: this.config.sourceId,
                  agentId: this.config.agentId ?? "default_agent",
                  scope,
                  bindingId: name,
                  kind: "skill",
                  actualDigest: installed.bundle.content_sha256,
                  nowIso: new Date().toISOString(),
                });
              },
            );
            if (!version) continue;
            targets.push({
              scope,
              target_id: "skill:" + name,
              path: relative(this.root, path.join(dir, name, "SKILL.md")),
              version,
            });
          }
        }
      }
      if (key(here) === key(this.root)) break;
    }
    return {
      cwd,
      targets,
      has_more: hasMore,
      sessions: items.map((r) => ({
        session_id: r.sessionId,
        cwd: relative(this.root, r.workspace),
        updated_at: r.updatedAt,
      })),
    };
  }

  async excerpts(body: Record<string, unknown>): Promise<ProjectExcerpt[]> {
    if (!domainVisible(this.config.visibility, "messages")) {
      throw new RsiError("permission_denied", "This source does not expose messages.", {
        phase: "pull_traces",
      });
    }
    const { cwd, range } = queryOf(this.root, body);
    if (typeof body.session_id !== "string" || !body.session_id) invalid();
    if (this.config.driver === "claude_code") {
      return this.claudeExcerpts(body.session_id, cwd, range);
    }
    if (this.config.driver === "opencode") {
      return this.opencodeExcerpts(body.session_id, cwd, range);
    }
    if (this.config.driver === "pi") {
      return this.piExcerpts(body.session_id, cwd, range);
    }
    return this.codexExcerpts(body.session_id, cwd, range);
  }

  private async codexExcerpts(
    sessionId: string,
    cwd: string,
    range: "directory" | "tree",
  ): Promise<ProjectExcerpt[]> {
    const item = (await this.rollouts()).find((r) => r.sessionId === sessionId);
    if (!item?.workspace) throw missing();
    const directory = relative(this.root, item.workspace);
    if (range === "directory" && cwd !== directory) throw missing();
    if (item.sizeBytes > MAX_PREVIEW_BYTES) {
      throw new RsiError("payload_too_large", "Session too large to preview.", {
        phase: "pull_traces",
      });
    }
    const read = await readRolloutIncremental(item.filePath, undefined, {
      maxDecompressedBytes: MAX_PREVIEW_BYTES,
    });
    if (
      !safeTranscriptFile(item.filePath) ||
      read.fileIdentity !== item.fileIdentity ||
      !inside(this.root, item.workspace) ||
      codexEntriesMovedOrInvalid(read.entries, item.sessionId, item.workspace)
    ) {
      throw missing();
    }
    const result: ProjectExcerpt[] = [];
    for (const { entry, prompt } of rolloutEvents(read.entries)) {
      if (!prompt) continue;
      const text = cleanUserText(prompt);
      if (!text) continue;
      const turn = result.length + 1;
      result.push({
        session_id: item.sessionId,
        cwd: directory,
        turn,
        digest: hash(
          this.config.sourceId,
          item.sessionId,
          directory,
          String(turn),
          entry.timestamp,
          text,
        ),
        text: text.slice(0, 2000),
        truncated: text.length > 2000,
      });
    }
    return result.slice(-50);
  }

  private async claudeExcerpts(
    sessionId: string,
    cwd: string,
    range: "directory" | "tree",
  ): Promise<ProjectExcerpt[]> {
    const projectsRoot = claudeProjectsDir(this.config.claudeConfigDir);
    if (lstatSync(projectsRoot, { throwIfNoEntry: false })?.isSymbolicLink()) throw missing();
    const session = (await this.claudeSessionHeads(sessionId))[0]?.session;
    if (!session || !safeTranscriptFile(session.filePath, projectsRoot)) throw missing();
    if (session.size > MAX_PREVIEW_BYTES) {
      throw new RsiError("payload_too_large", "Session too large to preview.", {
        phase: "pull_traces",
      });
    }
    const verified = await verifyClaudeSessionFull(session);
    if (
      verified === null ||
      verified.invalidSessionId ||
      verified.moved ||
      verified.workspace === null ||
      !inside(this.root, verified.workspace)
    ) {
      throw missing();
    }
    const directory = relative(this.root, verified.workspace);
    if (range === "directory" && cwd !== directory) throw missing();
    const result: ProjectExcerpt[] = [];
    for (const entry of verified.entries) {
      if (!isRecord(entry)) continue;
      const text = claudeUserText(entry);
      if (!text) continue;
      const ts = claudeTimestamp(entry) ?? EPOCH;
      const turn = result.length + 1;
      result.push({
        session_id: session.sessionId,
        cwd: directory,
        turn,
        digest: hash(this.config.sourceId, session.sessionId, directory, String(turn), ts, text),
        text: text.slice(0, 2000),
        truncated: text.length > 2000,
      });
    }
    return result.slice(-50);
  }

  private opencodeExcerpts(
    sessionId: string,
    cwd: string,
    range: "directory" | "tree",
  ): ProjectExcerpt[] {
    const transcript = openCodeTranscript({
      dbPath: this.config.opencodeDbPath,
      dataDir: this.config.opencodeDataDir,
      accepts: (row) => inside(this.root, row.directory) &&
        (range !== "directory" || cwd === relative(this.root, row.directory)),
    }, sessionId);
    if (!transcript) throw missing();
    const { row, messages, parts } = transcript;
    if (parts.some((part) => part.dropped)) throw missing();
    const directory = relative(this.root, row.directory);
    const partsByMessage = groupOpenCodeParts(parts);
    const result: ProjectExcerpt[] = [];
    for (const msg of messages) {
      if (msg.dropped || opencodeMessageMoved(msg.data, row.directory)) throw missing();
      if (msg.type !== "user") continue;
      const prompt = openCodeUserText(msg.data, partsByMessage.get(msg.id) ?? []);
      const text = cleanUserText(prompt.text);
      if (!text) continue;
      const ts = iso(msg.timeCreated);
      const turn = result.length + 1;
      result.push({
        session_id: row.id,
        cwd: directory,
        turn,
        digest: hash(this.config.sourceId, row.id, directory, String(turn), ts, text),
        text: text.slice(0, 2000),
        truncated: text.length > 2000,
      });
    }
    return result.slice(-50);
  }

  private async piExcerpts(
    sessionId: string,
    cwd: string,
    range: "directory" | "tree",
  ): Promise<ProjectExcerpt[]> {
    const sessions = await discoverPiSessions(this.config.piAgentDir, (dir) => this.containsWorkspace(dir));
    const item = sessions.find((row) => row.sessionId === sessionId);
    if (item === undefined || item.cwd === null || !inside(this.root, item.cwd)) throw missing();
    const directory = relative(this.root, item.cwd);
    if (range === "directory" && cwd !== directory) throw missing();
    if (item.size > MAX_PREVIEW_BYTES) {
      throw new RsiError("payload_too_large", "Session too large to preview.", { phase: "pull_traces" });
    }
    const read = await readPiSession(item, true);
    if (!read || !this.containsWorkspace(item.cwd)) throw missing();
    const result: ProjectExcerpt[] = [];
    for (const { record: entry } of read.tree.active) {
      if (entry.type !== "message") continue;
      const message = isRecord(entry.message) ? entry.message : entry;
      if (message.role !== "user") continue;
      const cleaned = cleanUserText(piMessageText(message));
      if (!cleaned) continue;
      const ts = typeof entry.timestamp === "string" ? entry.timestamp : EPOCH;
      const turn = result.length + 1;
      result.push({
        session_id: sessionId,
        cwd: directory,
        turn,
        digest: hash(this.config.sourceId, sessionId, directory, String(turn), ts, cleaned),
        text: cleaned.slice(0, 2000),
        truncated: cleaned.length > 2000,
      });
    }
    return result.slice(-50);
  }
}

export { WorktreeProject as CodexProject };
