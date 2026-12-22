/**
 * Stop and SessionEnd observation hooks in Claude Code's user `settings.json`.
 *
 * Claude Code runs command hooks from the `hooks` object in `~/.claude/settings.json`
 * (or `$CLAUDE_CONFIG_DIR/settings.json`). The handler is exec form: `command` is Node and
 * `args` is the adapter shim, which reads the hook JSON (`session_id`, `transcript_path`) and
 * exits 0. Stop treats exit 0 with empty stdout as "let Claude stop", so the hook only observes.
 *
 * Other settings keys and other hook handlers are left in place. There is no documented
 * trust-hash file, so a handler that is on disk stays `pending_trust` until Claude Code
 * accepts the settings change in its own UI.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  RsiError,
  validateHookInstallRequest,
  type HookEventName,
  type HookInstallRequest,
  type HookInstallResponse,
  type HookRunStatus,
  type HookStatus,
  type HookTrustStatus,
  type HookUninstallResponse,
} from "@prismshadow/rsi-protocol";
import type { AdapterDatabase } from "../../db.js";
import { sha256Prefixed } from "../../hash.js";
import type { HookRow } from "../../queue/store.js";
import { hasHookMarker, resolveHookNodeExecutable, shimHandlerCommand } from "../codex/hooks.js";
import { claudeSettingsPath } from "./paths.js";

export interface ClaudeHookHandler {
  command: string;
  args?: string[];
}

export interface ClaudeHooksOptions {
  db: AdapterDatabase;
  sourceId: string;
  stateDir: string;
  configDir: string;
  buildHandler: (hookId: string) => ClaudeHookHandler;
  now?: () => Date;
}

export interface ClaudeHooks {
  install(body: unknown): Promise<HookInstallResponse>;
  status(hookId?: string): Promise<{ hooks: HookStatus[] }>;
  remove(hookId: string, purgeBuffer: boolean): Promise<HookUninstallResponse>;
}

export function claudeHookHandler(input: {
  nodePath: string;
  adapterPath: string;
  stateDir: string;
  hookId: string;
  sourceId: string;
  runAsNode?: boolean;
}): ClaudeHookHandler {
  if (input.runAsNode) {
    return {
      command: shimHandlerCommand({
        nodePath: input.nodePath,
        adapterPath: input.adapterPath,
        stateDir: input.stateDir,
        hookId: input.hookId,
        sourceId: input.sourceId,
        runAsNode: true,
      }).command,
    };
  }
  return {
    command: input.nodePath,
    args: [
      input.adapterPath,
      "hook",
      "--hook-id",
      input.hookId,
      "--source-id",
      input.sourceId,
      "--state-dir",
      input.stateDir,
      "--driver",
      "claude_code",
    ],
  };
}

export function createClaudeHooks(options: ClaudeHooksOptions): ClaudeHooks {
  const { db, sourceId, stateDir, configDir } = options;
  const now = options.now ?? (() => new Date());
  const configPath = claudeSettingsPath(configDir);
  const backupDir = path.join(stateDir, "backups", "hooks");

  function readDocument(): { bytes: Buffer | null; doc: Record<string, unknown> } {
    let bytes: Buffer;
    try {
      bytes = readFileSync(configPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: null, doc: {} };
      throw new RsiError("hook_write_denied", "Claude Code settings.json cannot be read.", {
        phase: "hook",
      });
    }
    try {
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (!isRecord(parsed)) throw new Error("not an object");
      return { bytes, doc: parsed };
    } catch {
      throw new RsiError("hook_config_corrupted", "Claude Code settings.json is not a JSON object.", {
        phase: "hook",
      });
    }
  }

  function readDocumentSafe(): Record<string, unknown> | null {
    try {
      return readDocument().doc;
    } catch {
      return null;
    }
  }

  function writeDocument(doc: Record<string, unknown>): void {
    try {
      writeFileAtomic(configPath, `${JSON.stringify(doc, null, 2)}\n`);
    } catch (error) {
      throw new RsiError("hook_write_denied", "Claude Code settings.json cannot be written.", {
        phase: "hook",
        details: { reason: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  function withHandler(
    doc: Record<string, unknown>,
    request: HookInstallRequest,
    handler: ClaudeHookHandler,
  ): { next: Record<string, unknown>; changes: string[] } {
    const next = structuredClone(doc);
    if (next.hooks === undefined) next.hooks = {};
    if (!isRecord(next.hooks)) {
      throw new RsiError("hook_config_corrupted", "hooks must be an object.", { phase: "hook" });
    }
    const hooks = next.hooks as Record<string, unknown>;
    if (hooks[request.event] === undefined) hooks[request.event] = [];
    if (!Array.isArray(hooks[request.event])) {
      throw new RsiError("hook_config_corrupted", `hooks.${request.event} is not an array.`, {
        phase: "hook",
      });
    }
    (hooks[request.event] as unknown[]).push({
      hooks: [handlerEntry(handler)],
    });
    return {
      next,
      changes: [`hooks.${request.event}: append command handler for ${request.hook_id}`],
    };
  }

  function withoutHandler(
    doc: Record<string, unknown>,
    row: HookRow,
  ): { next: Record<string, unknown>; removed: boolean } {
    const found = findPosition(doc, row.event, row.hookId, row.sourceId);
    if (found === null) return { next: doc, removed: false };
    const next = structuredClone(doc);
    const groups = (next.hooks as Record<string, unknown>)[row.event] as unknown[];
    const group = groups[found.groupIndex] as Record<string, unknown>;
    const handlers = group.hooks as unknown[];
    handlers.splice(found.handlerIndex, 1);
    if (handlers.length === 0) groups.splice(found.groupIndex, 1);
    if (Array.isArray(groups) && groups.length === 0 && isRecord(next.hooks)) {
      delete (next.hooks as Record<string, unknown>)[row.event];
      if (Object.keys(next.hooks as object).length === 0) delete next.hooks;
    }
    return { next, removed: true };
  }

  function reconcile(): void {
    const pending = db.queue.listHooks(sourceId).filter((row) => row.stage === "pending");
    if (pending.length === 0) return;
    let read: { bytes: Buffer | null; doc: Record<string, unknown> } | null = null;
    try {
      read = readDocument();
    } catch {
      read = null;
    }
    for (const row of pending) {
      const landed = read !== null && findPosition(read.doc, row.event, row.hookId, row.sourceId) !== null;
      db.queue.upsertHook({
        ...row,
        stage: landed ? "installed" : "removed",
        configAfterSha256:
          landed && read?.bytes !== null && read?.bytes !== undefined
            ? sha256Prefixed(read.bytes)
            : row.configAfterSha256,
        updatedAt: now().toISOString(),
      });
    }
  }

  function describe(row: HookRow, doc: Record<string, unknown> | null): HookStatus {
    const delivery = {
      source_revision: 0,
      pending_count: db.queue.countPendingSpoolForHook(row.hookId),
      buffer_bytes: db.queue.queueUsage(sourceId).totalBytes,
    };
    const backups = row.backupPath === null ? [] : [row.backupPath];
    if (doc === null) {
      return broken(row.hookId, delivery, backups, "Repair settings.json, then retry.");
    }
    const found = findPosition(doc, row.event, row.hookId, row.sourceId);
    if (found === null) {
      return {
        hook_id: row.hookId,
        status: "not_installed",
        trust_status: "unknown",
        current_hash: "",
        is_managed: false,
        installed_paths: [],
        config_backup_paths: backups,
        delivery,
      };
    }
    const currentHash = sha256Prefixed(JSON.stringify(found.entry));
    if (doc.disableAllHooks === true) {
      return broken(
        row.hookId,
        delivery,
        backups,
        'settings.json sets "disableAllHooks": true, so Claude Code will not run this hook.',
        currentHash,
        configPath,
      );
    }
    return {
      hook_id: row.hookId,
      status: "pending_trust" satisfies HookRunStatus,
      trust_status: "unknown" satisfies HookTrustStatus,
      current_hash: currentHash,
      is_managed: false,
      installed_paths: [configPath],
      config_backup_paths: backups,
      delivery,
      action_required:
        "Approve the settings.json change in Claude Code. No trust-hash file is documented for these hooks.",
    };
  }

  async function install(body: unknown): Promise<HookInstallResponse> {
    const request = validateHookInstallRequest(body);
    reconcile();
    const existing = db.queue.getHook(request.hook_id);
    if (existing !== null && existing.stage !== "removed" && existing.event !== request.event) {
      throw new RsiError(
        "invalid_request",
        `Hook ${request.hook_id} is already installed for ${existing.event}.`,
        { phase: "hook" },
      );
    }
    const { bytes, doc } = readDocument();
    const handler = options.buildHandler(request.hook_id);
    const createdAt = existing?.createdAt ?? now().toISOString();
    const baseRow: HookRow = {
      hookId: request.hook_id,
      sourceId,
      event: request.event,
      configPath,
      marker: `--hook-id ${request.hook_id} --source-id ${sourceId}`,
      trustKey: null,
      command: handler.command,
      configBeforeSha256: bytes === null ? null : sha256Prefixed(bytes),
      configBeforeAbsent: bytes === null,
      configAfterSha256: null,
      backupPath: null,
      stage: "pending",
      isManaged: false,
      createdAt,
      updatedAt: now().toISOString(),
    };
    const existingPos = findPosition(doc, request.event, request.hook_id, sourceId);
    if (existingPos !== null && sameHandler(existingPos.entry, handler)) {
      const row: HookRow =
        existing !== null && existing.stage !== "removed"
          ? existing
          : {
              ...baseRow,
              configAfterSha256: bytes === null ? null : sha256Prefixed(bytes),
              stage: "installed",
            };
      if (row !== existing && !request.dry_run) db.queue.upsertHook(row);
      return {
        changed: false,
        dry_run: request.dry_run === true,
        hook: describe(row, doc),
        changes: [],
      };
    }
    const proposed =
      existingPos !== null
        ? replaceHandler(doc, request.event, existingPos, handler, request.hook_id)
        : withHandler(doc, request, handler);
    if (request.dry_run === true) {
      return {
        changed: true,
        dry_run: true,
        hook: describe(baseRow, proposed.next),
        changes: proposed.changes,
      };
    }
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(backupDir, `${request.hook_id}-${stamp}.json`);
    const pendingRow: HookRow = { ...baseRow, backupPath: bytes === null ? null : backupPath };
    let wroteIntent = false;
    try {
      db.queue.upsertHook(pendingRow);
      wroteIntent = true;
      if (bytes !== null) {
        mkdirSync(backupDir, { recursive: true });
        writeFileSync(backupPath, bytes, { mode: 0o600 });
      }
      writeDocument(proposed.next);
      const afterBytes = readFileSync(configPath);
      const installed: HookRow = {
        ...pendingRow,
        configAfterSha256: sha256Prefixed(afterBytes),
        stage: "installed",
        updatedAt: now().toISOString(),
      };
      db.queue.upsertHook(installed);
      return {
        changed: true,
        dry_run: false,
        hook: describe(installed, proposed.next),
        changes: proposed.changes,
      };
    } catch (error) {
      if (wroteIntent && bytes !== null) {
        try {
          writeFileAtomic(configPath, bytes);
        } catch {
          // The backup remains for recovery.
        }
      }
      throw error;
    }
  }

  async function status(hookId?: string): Promise<{ hooks: HookStatus[] }> {
    reconcile();
    const rows = db.queue.listHooks(sourceId).filter((row) => hookId === undefined || row.hookId === hookId);
    if (hookId !== undefined && rows.length === 0) {
      throw new RsiError("hook_not_found", `No hook ${JSON.stringify(hookId)} is installed.`, {
        phase: "hook",
      });
    }
    const doc = readDocumentSafe();
    return { hooks: rows.map((row) => describe(row, doc)) };
  }

  async function remove(hookId: string, purgeBuffer: boolean): Promise<HookUninstallResponse> {
    const row = db.queue.getHook(hookId);
    if (row === null || row.sourceId !== sourceId) {
      throw new RsiError("hook_not_found", `No hook ${JSON.stringify(hookId)} is installed.`, {
        phase: "hook",
      });
    }
    if (row.stage === "removed") return { hook_id: hookId, removed: false, purged_count: 0 };
    const { bytes, doc } = readDocument();
    const stripped = withoutHandler(doc, row);
    if (stripped.removed) {
      if (row.configBeforeAbsent && Object.keys(stripped.next).length === 0) rmSync(configPath, { force: true });
      else writeDocument(stripped.next);
    } else if (bytes === null) {
      // The file disappeared; the ledger still records the removal.
    }
    db.queue.upsertHook({ ...row, stage: "removed", updatedAt: now().toISOString() });
    const purged = purgeBuffer ? db.queue.purgeSpoolForHook(hookId) : 0;
    return { hook_id: hookId, removed: stripped.removed, purged_count: purged };
  }

  return { install, status, remove };
}

function handlerEntry(handler: ClaudeHookHandler): Record<string, unknown> {
  return {
    type: "command",
    command: handler.command,
    ...(handler.args !== undefined ? { args: handler.args } : {}),
    timeout: 10,
  };
}

function sameHandler(entry: Record<string, unknown>, handler: ClaudeHookHandler): boolean {
  if (entry.command !== handler.command) return false;
  const args = Array.isArray(entry.args) ? entry.args : undefined;
  if (handler.args === undefined) return args === undefined;
  return JSON.stringify(args) === JSON.stringify(handler.args);
}

function replaceHandler(
  doc: Record<string, unknown>,
  event: HookEventName,
  found: Position,
  handler: ClaudeHookHandler,
  hookId: string,
): { next: Record<string, unknown>; changes: string[] } {
  const next = structuredClone(doc);
  const groups = (next.hooks as Record<string, unknown>)[event] as unknown[];
  const group = groups[found.groupIndex] as Record<string, unknown>;
  const handlers = group.hooks as unknown[];
  handlers[found.handlerIndex] = handlerEntry(handler);
  return { next, changes: [`hooks.${event}: update command handler for ${hookId}`] };
}

interface Position {
  groupIndex: number;
  handlerIndex: number;
  entry: Record<string, unknown>;
}

function findPosition(
  doc: Record<string, unknown>,
  event: HookEventName,
  hookId: string,
  sourceId: string,
): Position | null {
  const groups = isRecord(doc.hooks) ? doc.hooks[event] : undefined;
  if (!Array.isArray(groups)) return null;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (let j = 0; j < group.hooks.length; j++) {
      const entry = group.hooks[j];
      if (!isRecord(entry)) continue;
      if (owns(entry, hookId, sourceId)) return { groupIndex: i, handlerIndex: j, entry };
    }
  }
  return null;
}

function owns(entry: Record<string, unknown>, hookId: string, sourceId: string): boolean {
  if (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string")) {
    const args = entry.args as string[];
    if (hasPair(args, "--hook-id", hookId) && hasPair(args, "--source-id", sourceId)) return true;
  }
  return typeof entry.command === "string" && hasHookMarker(entry.command, hookId, sourceId);
}

function hasPair(args: readonly string[], flag: string, value: string): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

function broken(
  hookId: string,
  delivery: HookStatus["delivery"],
  backups: string[],
  action: string,
  currentHash = "",
  installed?: string,
): HookStatus {
  return {
    hook_id: hookId,
    status: "broken",
    trust_status: "unknown",
    current_hash: currentHash,
    is_managed: false,
    installed_paths: installed === undefined ? [] : [installed],
    config_backup_paths: backups,
    delivery,
    action_required: action,
  };
}

function writeFileAtomic(target: string, bytes: string | Uint8Array): void {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    if (typeof bytes === "string") writeFileSync(tmp, bytes, { encoding: "utf8", mode: 0o600 });
    else writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
