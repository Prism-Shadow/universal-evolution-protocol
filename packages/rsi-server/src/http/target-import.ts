import {
  RsiError,
  validateAndDecodeSkillBundle,
  type BindingVersion,
  type HarnessType,
  type TargetDescriptor,
} from "@prismshadow/rsi-protocol";
import { getBoundAdapterInfo, type AdapterClient } from "../client/adapter-client.js";
import type { RsiRepo } from "../store/repo.js";
import type { RsiSourceRow } from "../store/types.js";
import { saveSkillBackup } from "../service/skill-backup.js";
import { ConsoleError } from "./console-auth.js";
import { TARGET_ID_PATTERN } from "./shared.js";

export const TARGET_SCOPE_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const WHOLE_SKILL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
// The four built-in adapters. Each resolves a user Skill directory for the
// default scope. `authorizeSkillTargetSource` still checks the live capability.
const SKILL_TARGET_HARNESSES: readonly HarnessType[] = ["codex", "claude_code", "opencode", "penguin"];
const MAX_PREVIEW_PAGES = 64;

export interface SkillTargetPreviewItem {
  source_id: string;
  target_id: string;
  scope: string;
  version: string;
  binding_id?: string;
  path?: string;
  sections?: string[];
}

export interface SkillTargetImportItem {
  source_id: string;
  target_id: string;
  scope: string;
  version: string;
  binding_id?: string;
}

export function formatTargetVersion(version: BindingVersion): string {
  return `${version.digest}:${version.generation}`;
}

export function parseWholeSkillTargetId(targetId: string): string {
  if (!TARGET_ID_PATTERN.test(targetId)) {
    throw new ConsoleError(400, "invalid_request", "target_id has an invalid format.");
  }
  if (!targetId.startsWith("skill:") || targetId.includes("#")) {
    throw new ConsoleError(
      409,
      "unsupported_capability",
      "Only whole Skill targets are supported.",
    );
  }
  const bindingId = targetId.slice("skill:".length);
  if (!WHOLE_SKILL_NAME_PATTERN.test(bindingId)) {
    throw new ConsoleError(400, "invalid_request", "target_id has an invalid Skill name.");
  }
  return bindingId;
}

function assertSupportedSkillSource(source: RsiSourceRow): void {
  if (!source.connectionModes.includes("pull")) {
    throw new ConsoleError(
      409,
      "push_only_source",
      "This source is push-only; targets cannot be accessed online.",
    );
  }
  if (!SKILL_TARGET_HARNESSES.includes(source.harnessType)) {
    throw new ConsoleError(
      409,
      "unsupported_capability",
      "Target preview and import only support built-in harness sources.",
    );
  }
}

async function authorizeSkillTargetSource(
  adapterClient: Pick<AdapterClient, "getInfo">,
  source: RsiSourceRow,
  requestedScope?: string,
): Promise<{ authorizedScopes: string[] }> {
  assertSupportedSkillSource(source);
  if (requestedScope !== undefined && !TARGET_SCOPE_PATTERN.test(requestedScope)) {
    throw new ConsoleError(400, "invalid_request", "scope has an invalid format.");
  }

  const info = await getBoundAdapterInfo(adapterClient, source);
  const managed = info.extensions?.project !== undefined && "workbench_preview" in info.extensions && info.extensions.workbench_preview === true &&
    info.extensions.targets?.scoped_subjects === true;
  if (info.extensions?.project !== undefined && !managed) {
    throw new ConsoleError(409, "unsupported_capability", "Use the project interface.");
  }
  if (!managed && info.capabilities?.skills?.pull === false) {
    throw new ConsoleError(
      409,
      "unsupported_capability",
      "This source does not support Skill pull.",
    );
  }

  const ext = info.extensions?.targets;
  if (ext !== undefined) {
    if (ext.version !== "1") {
      throw new ConsoleError(409, "unsupported_capability", "Target extension v1 is required.");
    }
    if (Array.isArray(ext.kinds) && !ext.kinds.includes("skill")) {
      throw new ConsoleError(
        409,
        "unsupported_capability",
        "Skill targets are not supported by this source.",
      );
    }
  }

  const rawScopes = ext !== undefined && Array.isArray(ext.scopes) ? ext.scopes : ["default"];
  const authorizedScopes: string[] = [];
  for (const s of rawScopes) {
    if (typeof s === "string" && TARGET_SCOPE_PATTERN.test(s) && !authorizedScopes.includes(s)) {
      authorizedScopes.push(s);
    }
  }

  if (requestedScope !== undefined) {
    if (!authorizedScopes.includes(requestedScope)) {
      throw new ConsoleError(
        403,
        "permission_denied",
        `Scope ${JSON.stringify(requestedScope)} is not authorized for this source.`,
      );
    }
    if (requestedScope !== "default" && ext !== undefined && ext.scoped_subjects === false) {
      throw new ConsoleError(
        409,
        "unsupported_capability",
        "Scoped targets are not supported by this source.",
      );
    }
  }

  return { authorizedScopes };
}

function isWholeSkillDescriptor(descriptor: TargetDescriptor): boolean {
  if (descriptor.kind !== "skill") return false;
  if (
    typeof descriptor.target_id !== "string" ||
    !descriptor.target_id.startsWith("skill:") ||
    descriptor.target_id.includes("#")
  ) {
    return false;
  }
  if (
    typeof descriptor.binding_id !== "string" ||
    descriptor.target_id !== `skill:${descriptor.binding_id}` ||
    !WHOLE_SKILL_NAME_PATTERN.test(descriptor.binding_id)
  ) {
    return false;
  }
  if (descriptor.capabilities?.observe === false) return false;
  if (
    !Array.isArray(descriptor.operations) ||
    !descriptor.operations.some((op) => op.type === "bind_artifact")
  ) {
    return false;
  }
  const cv = descriptor.current_version;
  if (
    !cv ||
    cv.binding_id !== descriptor.binding_id ||
    typeof cv.digest !== "string" ||
    cv.digest === "" ||
    cv.digest === "absent" ||
    !Number.isSafeInteger(cv.generation) ||
    cv.generation < 1
  ) {
    return false;
  }
  return true;
}

export async function previewSkillTargets(args: {
  adapterClient: Pick<AdapterClient, "getInfo" | "listTargets">;
  source: RsiSourceRow;
  scope?: string;
  includeSections?: boolean;
}): Promise<{ targets: SkillTargetPreviewItem[] }> {
  const { adapterClient, source, scope: requestedScope } = args;
  const { authorizedScopes } = await authorizeSkillTargetSource(
    adapterClient,
    source,
    requestedScope,
  );
  const scopesToScan = requestedScope !== undefined ? [requestedScope] : authorizedScopes;
  const seen = new Map<string, SkillTargetPreviewItem>();
  // Descriptors for one bundle may span pages. Only associate editable
  // sections with the exact source, scope and version of their parent.
  const sections = new Map<string, Set<string>>();

  for (const scope of scopesToScan) {
    const cursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PREVIEW_PAGES; page++) {
      let res: Awaited<ReturnType<AdapterClient["listTargets"]>>;
      try {
        res = await adapterClient.listTargets(source, {
          ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
          kind: "skill",
          scope,
          ...(cursor !== undefined ? { cursor } : {}),
        });
      } catch (err) {
        if (
          requestedScope === undefined &&
          err instanceof RsiError &&
          err.code === "target_not_found"
        ) {
          break;
        }
        throw err;
      }

      for (const descriptor of res.targets) {
        const effScope = descriptor.scope || "default";
        if (effScope !== scope) {
          throw new ConsoleError(
            409,
            "binding_conflict",
            "Adapter returned a target in another scope.",
          );
        }
        if (!isWholeSkillDescriptor(descriptor)) {
          if (!args.includeSections || descriptor.kind !== "skill" ||
              !descriptor.capabilities?.observe || !descriptor.capabilities.experiment ||
              !Array.isArray(descriptor.operations) || !descriptor.operations.some(op => op.type === "replace_text") ||
              typeof descriptor.target_id !== "string" || !TARGET_ID_PATTERN.test(descriptor.target_id)) continue;
          const match = /^skill:([\w-]+)#([\w.:-]+)$/.exec(descriptor.target_id);
          const version = descriptor.current_version;
          if (!match || match[1] !== descriptor.binding_id || version?.binding_id !== descriptor.binding_id ||
              !version.digest || !Number.isSafeInteger(version.generation) || version.generation < 1) continue;
          const key = JSON.stringify([scope, descriptor.binding_id, formatTargetVersion(version)]);
          const ids = sections.get(key) ?? new Set<string>();
          ids.add(match[2]!);
          sections.set(key, ids);
          continue;
        }

        const version = formatTargetVersion(descriptor.current_version);
        const key = `${effScope}\0${descriptor.target_id}`;
        const existing = seen.get(key);
        if (existing !== undefined && existing.version !== version) {
          throw new ConsoleError(
            409,
            "binding_conflict",
            "Adapter returned conflicting versions for the same target.",
          );
        }
        seen.set(key, {
          source_id: source.sourceId,
          target_id: descriptor.target_id,
          scope: effScope,
          version,
          binding_id: descriptor.binding_id,
          ...(typeof descriptor.locator === "string" && descriptor.locator !== ""
            ? { path: descriptor.locator }
            : {}),
        });
      }

      if (res.has_more !== true) break;
      const next = res.next_cursor;
      if (typeof next !== "string" || next === "" || next.length > 256 || cursors.has(next)) {
        break;
      }
      cursors.add(next);
      cursor = next;
    }
  }

  if (args.includeSections) {
    for (const item of seen.values()) {
      const key = JSON.stringify([item.scope, item.binding_id, item.version]);
      item.sections = [...(sections.get(key) ?? [])];
    }
  }
  return { targets: [...seen.values()] };
}

export async function importSkillTarget(args: {
  repo: RsiRepo;
  adapterClient: Pick<AdapterClient, "getInfo" | "pullTarget">;
  source: RsiSourceRow;
  projectId: string;
  targetId: string;
  scope: string;
  version: string;
  at: string;
  preview?: boolean;
  backup?: boolean;
  dataDir?: string;
}): Promise<{ target: SkillTargetImportItem & { backup_ref?: string; backup_path?: string; path?: string; markdown?: string; files?: string[] } }> {
  const {
    repo,
    adapterClient,
    source,
    projectId,
    targetId,
    scope,
    version: requestedVersion,
    at,
  } = args;

  const expectedBindingId = parseWholeSkillTargetId(targetId);
  await authorizeSkillTargetSource(adapterClient, source, scope);

  const pulled = await adapterClient.pullTarget(source, {
    ...(source.agentId !== null ? { agent_id: source.agentId } : {}),
    target_id: targetId,
    scope,
  });

  const { target, binding_version: base, asset } = pulled;
  const pulledScope = target?.scope || "default";
  if (
    !target ||
    pulledScope !== scope ||
    target.target_id !== targetId ||
    target.binding_id !== expectedBindingId ||
    target.kind !== "skill"
  ) {
    throw new ConsoleError(409, "binding_conflict", "Adapter returned a different target or scope.");
  }
  if (
    target.capabilities?.observe === false ||
    !Array.isArray(target.operations) ||
    !target.operations.some((op) => op.type === "bind_artifact")
  ) {
    throw new ConsoleError(
      409,
      "unsupported_capability",
      "Only whole Skill targets with bind_artifact are supported.",
    );
  }
  if (!asset || asset.kind !== "skill" || asset.format !== "skill-bundle/1") {
    throw new ConsoleError(409, "binding_conflict", "Pulled target is not a valid Skill bundle.");
  }

  const decoded = validateAndDecodeSkillBundle(asset.body);
  if (!decoded.ok || decoded.name !== expectedBindingId || decoded.content_sha256 !== asset.digest) {
    throw new ConsoleError(
      409,
      "binding_conflict",
      "Pulled Skill bundle failed identity or digest verification.",
    );
  }
  if (
    !base ||
    base.binding_id !== expectedBindingId ||
    base.digest !== asset.digest ||
    !Number.isSafeInteger(base.generation) ||
    base.generation < 1 ||
    !target.current_version ||
    target.current_version.binding_id !== base.binding_id ||
    target.current_version.digest !== base.digest ||
    target.current_version.generation !== base.generation
  ) {
    throw new ConsoleError(
      409,
      "binding_conflict",
      "Pulled Skill version metadata is inconsistent.",
    );
  }

  const actualVersion = formatTargetVersion(base);
  if (actualVersion !== requestedVersion) {
    throw new ConsoleError(
      409,
      "binding_conflict",
      "Target version drifted since preview; preview again before importing.",
    );
  }

  const identity = { source_id: source.sourceId, target_id: targetId, scope, version: actualVersion, binding_id: base.binding_id };
  if (args.preview) {
    const body = asset.body as import("@prismshadow/rsi-protocol").SkillBundle;
    const markdown = body.files.find(f => f.rel_path === "SKILL.md" && f.encoding === "utf8")?.content;
    return { target: { ...identity, path: target.locator, markdown, files: body.files.map(f => f.rel_path) } };
  }
  const backup_ref = `target:${source.sourceId}/${scope}/${targetId}@${actualVersion}`;
  const backup = async () => ({
    backup_ref,
    backup_path: await saveSkillBackup(args.dataDir, {
      projectId, ref: backup_ref, name: decoded.name, generation: base.generation, files: decoded.files,
    }),
  });
  const existing = repo.getTarget(source.sourceId, scope, targetId);
  if (existing !== null) {
    const versions = repo.listTargetVersions(source.sourceId, scope, targetId);
    if (
      versions.some(
        (v) =>
          v.asset !== null &&
          v.assetDigest === base.digest &&
          v.harnessGeneration === base.generation,
      )
    ) {
      if (args.backup && existing.liveAssetDigest === base.digest && existing.liveGeneration === base.generation) {
        return { target: { ...identity, ...await backup() } };
      }
      throw new ConsoleError(
        409,
        "target_already_imported",
        "This Skill target version is already imported.",
      );
    }
  }

  // Do not mark the target imported if creating the requested file backup fails.
  const saved = args.backup ? await backup() : {};
  const synced = repo.syncTargetFromHarness({
    sourceId: source.sourceId,
    projectId,
    agentId: source.agentId,
    descriptor: { ...target, scope },
    asset,
    targetValue: pulled.target_value ?? asset.body,
    at,
  });

  return {
    target: {
      source_id: source.sourceId,
      target_id: synced.target.targetId,
      scope: synced.target.scope,
      version: actualVersion,
      binding_id: synced.target.bindingId,
      ...saved,
    },
  };
}
