import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { computeSkillBundleSha256, type TargetAsset, validateAndDecodeSkillBundle, RsiError, type ProjectCatalog, type ProjectExcerpt, type ProjectQuery } from "@prismshadow/rsi-protocol";
import { assetSlot, withAssetLocks } from "../../asset-locks.js";
import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { listInstalledSkillNames, readInstalledSkillBundle } from "../../skills/engine.js";
import { discoverRolloutFiles, listDiscoveredRollouts, readRolloutIncremental } from "./rollout.js";

const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const key = (dir: string) => process.platform === "win32" ? dir.toLowerCase() : dir;
const relative = (root: string, dir: string) => path.relative(root, dir).split(path.sep).join("/") || ".";
const missing = () => new RsiError("session_not_found", "Session is unavailable in this directory.", { phase: "pull_traces" });
function invalid(): never {
  throw new RsiError("invalid_request", "Invalid or out-of-scope project selection.", { phase: "discovery" });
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
  return { root, cwd: relative(root, current), worktreeId: "tree_" + hash(key(root)).slice(0, 32) };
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
      if (!stat.isDirectory() || stat.isSymbolicLink() || existsSync(path.join(current, ".git"))) return false;
    }
    return key(realpathSync.native(dir)) === key(current);
  } catch {
    return false;
  }
}

function queryOf(root: string, body: Record<string, unknown>): ProjectQuery {
  const { cwd, range, page = 1 } = body;
  if (typeof cwd !== "string" || !cwd || cwd.includes("\\") || path.isAbsolute(cwd) ||
      (range !== "tree" && range !== "directory") || typeof page !== "number" ||
      !Number.isSafeInteger(page) || page < 1 || page > 100000) invalid();
  const dir = path.resolve(root, cwd);
  if (!inside(root, dir) || relative(root, dir) !== cwd) invalid();
  return { cwd, range, page };
}

function userText(payload: Record<string, unknown>): string {
  if (payload.type !== "message" || payload.role !== "user" || !Array.isArray(payload.content)) return "";
  const text = payload.content.flatMap(p => p?.type === "input_text" && typeof p.text === "string" ? [p.text] : []).join("\n").trim();
  if (/^(?:<(?:environment_context|permissions instructions|skill|turn_aborted)\b|# AGENTS\.md instructions)/i.test(text)) return "";
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:Bearer\s+\S+|(?:sk-|gh[pousr]_)[\w-]{10,})/gi, "[redacted]")
    .replace(/(\b[\w-]*(?:key|secret|token|password)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]");
}

/** Only relative Skill roots are persisted. Trace discovery and preview never touch the delivery queue. */
export class CodexProject {
  readonly worktreeId: string;

  constructor(private readonly root: string, private readonly config: AdapterConfig, private readonly db: AdapterDatabase) {
    this.worktreeId = "tree_" + hash(key(root)).slice(0, 32);
  }

  scopes() { return this.db.projectScopes(); }

  private scope(dir: string) { return "project_" + hash(this.worktreeId, key(dir)); }

  private safeRoot(dir: string): boolean {
    return inside(this.root, dir) && ![path.join(homedir(), ".agents", "skills"), path.join(this.config.codexHome, "skills")]
      .some(global => key(dir) === key(global));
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
    const md = proposed.files.find(f => f.rel_path === "SKILL.md");
    if (!md || computeSkillBundleSha256(base.files.map(f => f.rel_path === "SKILL.md" ? md : f)) !== after.digest) {
      throw new RsiError("target_write_denied", "Project updates can only change SKILL.md.", { phase: "push" });
    }
  }

  /** Compare the full bundle twice. Only SKILL.md is replaceable in a live project. */
  async replace(scope: string, name: string, expected: string, asset: TargetAsset | null, phase: "push" | "rollback") {
    const dir = this.skillsDir(scope);
    const decoded = validateAndDecodeSkillBundle(asset?.body);
    if (!decoded.ok || decoded.name !== name || decoded.content_sha256 !== asset?.digest ||
        !/^[A-Za-z0-9_-]+$/.test(name)) invalid();
    const next = decoded.files.find(f => f.rel_path === "SKILL.md");
    if (!next) invalid();
    const file = path.join(dir, name, "SKILL.md");
    const check = async () => {
      const live = await readInstalledSkillBundle(this.skillsDir(scope), name, phase, true);
      if (!live || live.bundle.content_sha256 !== expected) {
        throw new RsiError("binding_conflict", "The project Skill changed during review.", { phase });
      }
      this.validateUpdate({ kind: "skill", format: "skill-bundle/1", digest: expected, body: live.bundle }, asset);
      return live.files.find(f => f.rel_path === "SKILL.md")!.bytes;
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
      if (dir !== this.skillsDir(scope) || !inside(this.root, path.dirname(file)) ||
          !lstatSync(file).isFile() || !readFileSync(file).equals(before)) {
        throw new RsiError("binding_conflict", "The project Skill was edited.", { phase });
      }
      renameSync(tmp, file);
    } finally {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
    }
  }

  private safeRollout(file: string) {
    try {
      const stat = lstatSync(file);
      return stat.isFile() && stat.nlink === 1 && key(realpathSync.native(file)) === key(file);
    } catch { return false; }
  }

  async rollouts() {
    const home = this.config.codexHome;
    if (lstatSync(path.join(home, "sessions"), { throwIfNoEntry: false })?.isSymbolicLink()) return [];
    const allowed = new Map<string, boolean>();
    return (await discoverRolloutFiles(home)).filter(({ workspace, filePath }) => {
      if (!workspace) return false;
      if (!allowed.has(workspace)) allowed.set(workspace, inside(this.root, workspace));
      return allowed.get(workspace) && this.safeRollout(filePath);
    });
  }

  async catalog(body: Record<string, unknown>): Promise<ProjectCatalog> {
    const { cwd, range, page } = queryOf(this.root, body);
    const current = path.resolve(this.root, cwd);
    const { items, hasMore } = listDiscoveredRollouts(await this.rollouts(), {
      ...(range === "directory" ? { workspace: current } : {}), page, pageSize: 20,
    });
    const targets: ProjectCatalog["targets"] = [];
    for (let here = current; ; here = path.dirname(here)) {
      const dir = path.join(here, ".agents", "skills");
      if (this.safeRoot(dir)) {
        const scope = this.scope(dir);
        this.db.registerProjectScope(scope, relative(this.root, dir));
        for (const name of await listInstalledSkillNames(dir)) {
          const slot = assetSlot("skill", dir, name);
          const version = await withAssetLocks(this.config.stateDir, [slot], "skills", async () => {
            const installed = await readInstalledSkillBundle(this.skillsDir(scope), name, "skills", true).catch(() => null);
            if (!installed) return null;
            return this.db.targets.reconcileBinding({
              assetId: slot.id, sourceId: this.config.sourceId, agentId: this.config.agentId ?? "default_agent",
              scope, bindingId: name, kind: "skill", actualDigest: installed.bundle.content_sha256,
              nowIso: new Date().toISOString(),
            });
          });
          if (!version) continue;
          targets.push({ scope, target_id: "skill:" + name, path: relative(this.root, path.join(dir, name, "SKILL.md")), version });
        }
      }
      if (key(here) === key(this.root)) break;
    }
    return {
      cwd, targets, has_more: hasMore,
      sessions: items.map(r => ({ session_id: r.sessionId, cwd: relative(this.root, r.workspace!), updated_at: r.updatedAt })),
    };
  }

  async excerpts(body: Record<string, unknown>): Promise<ProjectExcerpt[]> {
    const { cwd, range } = queryOf(this.root, body);
    if (typeof body.session_id !== "string" || !body.session_id) invalid();
    const item = (await this.rollouts()).find(r => r.sessionId === body.session_id);
    if (!item?.workspace) throw missing();
    const directory = relative(this.root, item.workspace);
    if (range === "directory" && cwd !== directory) throw missing();
    const max = 64 * 1024 * 1024;
    if (item.sizeBytes > max) throw new RsiError("payload_too_large", "Session too large to preview.", { phase: "pull_traces" });
    const read = await readRolloutIncremental(item.filePath, undefined, { maxDecompressedBytes: max });
    const head = read.entries[0];
    if (!this.safeRollout(item.filePath) || read.fileIdentity !== item.fileIdentity || head?.type !== "session_meta" ||
        (head.payload.id ?? head.payload.session_id) !== item.sessionId ||
        (head.payload.cwd ?? head.payload.workspace) !== item.workspace || !inside(this.root, item.workspace)) throw missing();
    const result: ProjectExcerpt[] = [];
    for (const entry of read.entries.slice(1)) {
      if (entry.type === "session_meta") throw missing();
      // A resumed thread can move directories. Never attribute later turns to its original cwd.
      if (entry.type === "turn_context" && entry.payload.cwd !== undefined &&
          entry.payload.cwd !== item.workspace) throw missing();
      if (entry.type !== "response_item") continue;
      const text = userText(entry.payload);
      if (!text) continue;
      const turn = result.length + 1;
      result.push({
        session_id: item.sessionId, cwd: directory, turn,
        digest: hash(this.config.sourceId, item.sessionId, directory, String(turn), entry.timestamp, text),
        text: text.slice(0, 2000), truncated: text.length > 2000,
      });
    }
    return result.slice(-50);
  }
}
