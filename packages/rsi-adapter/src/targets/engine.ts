/**
 * Unified `targets/1` engine for the RSI L2 adapter.
 *
 * Supports three target kinds (`skill`, `prompt`, `loop`) and three operations
 * (`bind_artifact`, `replace_text`, `set_parameter`) with:
 * - Lazy monotonic `BindingVersion.generation` reconciliation in SQLite (`target_bindings`).
 * - Dual Ed25519 verification (`ProofRef` signed by `verifier` + `PublishGrant` signed by `publisher`).
 * - Single-use `PublishGrant` replay protection (`target_consumed_grants`).
 * - Atomic staging/backup/rename with durable `target_write_receipts` (`pending` -> `completed` | `aborted`).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalSubjectContext } from "@prismshadow/rsi-eval-cell";
import {
  applyTargetChange,
  canonicalize,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  extractMarkdownSections,
  extractTargetValue,
  normalizeTextLf,
  RsiError,
  TARGETS_EXTENSION_LIMITS,
  validateAndDecodeSkillBundle,
  verifyPublishGrant,
  verifyTargetProof,
  type BindingVersion,
  type CandidateBinding,
  type EvalSubject,
  type ProofPublicKeyInput,
  type ProofRef,
  type PublishGrant,
  type RsiErrorPhase,
  type SkillBundle,
  type TargetAsset,
  type TargetCapabilities,
  type TargetChange,
  type TargetDescriptor,
  type TargetKind,
  type TargetOperationSpec,
  type TargetsExtensionInfo,
  type TargetsListResponse,
  type TargetsPullResponse,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import type { AdapterDatabase } from "../db.js";
import type { HarnessDriver, TargetRoots } from "../drivers/types.js";
import {
  listInstalledSkillNames,
  readInstalledSkillBundle,
  resolveSkillRoot,
  withSkillLocks,
} from "../skills/engine.js";
import { toWireWriteReceipt } from "./store.js";

const DEFAULT_SCOPE = "default";
const STAGING_DIR = ".rsi-staging";
const TARGET_BACKUPS_DIR = "target-backups";
const SKILL_NAME = /^[A-Za-z0-9_-]+$/;
const PROMPT_NAME = /^[A-Za-z0-9_-]+$/;

export interface LoopParameterDefinition {
  key: string;
  defaultValue: unknown;
  schema: Record<string, unknown>;
}

export const DEFAULT_LOOP_PARAMETERS: readonly LoopParameterDefinition[] = [
  {
    key: "retry.max_attempts",
    defaultValue: 3,
    schema: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      description: "Maximum retry attempts on transient tool or model failures.",
    },
  },
  {
    key: "retry.base_delay_ms",
    defaultValue: 500,
    schema: {
      type: "integer",
      minimum: 50,
      maximum: 30000,
      description: "Base backoff delay in milliseconds between retries.",
    },
  },
  {
    key: "turn.max_tool_calls",
    defaultValue: 24,
    schema: {
      type: "integer",
      minimum: 1,
      maximum: 128,
      description: "Maximum tool calls permitted in a single agent turn.",
    },
  },
];

export const DEFAULT_SYSTEM_PROMPT_TEMPLATE = [
  "# Agent System Instructions",
  "",
  "## Guardrails",
  "Verify workspace state and run relevant checks before declaring completion.",
  "",
  "## Output Style",
  "Report conclusions first, followed by concise verification evidence.",
  "",
].join("\n");

export interface TargetEngineOptions {
  db: AdapterDatabase;
  driver: HarnessDriver;
  sourceId: string;
  stateDir: string;
  defaultAgentId?: string;
  trustedVerifierKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  trustedPublisherKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  requireProofSignature?: boolean;
  requirePublishGrant?: boolean;
  now?: () => Date;
}

export interface TargetEngine {
  extensionInfo(): TargetsExtensionInfo;
  list(body: unknown, defaultAgentId?: string): Promise<TargetsListResponse>;
  pull(body: unknown, defaultAgentId?: string): Promise<TargetsPullResponse>;
  push(body: unknown, defaultAgentId?: string): Promise<WriteReceipt>;
  rollback(body: unknown, defaultAgentId?: string): Promise<WriteReceipt>;
  resolveEvalSubjectContext(
    subject: EvalSubject | undefined,
    agentId?: string,
    scope?: string,
  ): Promise<EvalSubjectContext | undefined>;
  reconcile(filter?: {
    agentId?: string;
    scope?: string;
    bindingId?: string;
  }): Promise<{ completed: string[]; aborted: string[] }>;
}

type Obj = Record<string, unknown>;

interface DiscoveredBinding {
  kind: TargetKind;
  scope: string;
  bindingId: string;
  locator: string;
  asset: TargetAsset;
  targets: Array<{
    targetId: string;
    locator: string;
    operations: TargetOperationSpec[];
  }>;
}

interface TargetBackupManifest {
  restoreRef: string;
  kind: TargetKind;
  bindingId: string;
  scope: string;
  agentId: string;
  previousVersion: BindingVersion;
  appliedVersion: BindingVersion;
  existedBefore: boolean;
  asset: TargetAsset | null;
}

const notFoundErr = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

function objectBody(body: unknown, phase: RsiErrorPhase): Obj {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RsiError("invalid_request", "The request body must be a JSON object.", { phase });
  }
  return body as Obj;
}

function requireNonEmptyString(
  obj: Obj,
  key: string,
  phase: RsiErrorPhase,
  maxLen = 256,
): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLen) {
    throw new RsiError(
      "invalid_request",
      `${key} must be a non-empty string of at most ${maxLen} characters.`,
      { phase },
    );
  }
  return value;
}

function resolveScope(raw: unknown, phase: RsiErrorPhase, driver: HarnessDriver): string {
  if (driver.project) {
    if (typeof raw === "string" && driver.project.scopes().includes(raw)) return raw;
    throw new RsiError("invalid_request", "Select a discovered project scope.", { phase });
  }
  if (raw === undefined) return DEFAULT_SCOPE;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new RsiError("invalid_request", "scope must be a non-empty string.", { phase });
  }
  if (raw !== DEFAULT_SCOPE) {
    throw new RsiError("invalid_request", `Unsupported target scope ${JSON.stringify(raw)}.`, {
      phase,
    });
  }
  return raw;
}

function resolveAgentId(
  raw: unknown,
  fallback: string | undefined,
  phase: RsiErrorPhase,
): string {
  if (typeof raw === "string" && raw.trim() !== "") return raw;
  if (raw !== undefined) {
    throw new RsiError("invalid_request", "agent_id must be a non-empty string.", { phase });
  }
  return fallback ?? "default_agent";
}

async function resolveRoots(
  driver: HarnessDriver,
  agentId: string,
  scope: string,
  phase: RsiErrorPhase,
): Promise<TargetRoots> {
  if (driver.resolveTargetRoots !== undefined) {
    return driver.resolveTargetRoots(agentId, scope, phase);
  }
  const skillsDir = await driver.resolveSkillsDir(agentId, phase);
  const parent = path.dirname(skillsDir);
  return {
    skillsDir,
    promptsDir: path.join(parent, "prompts"),
    loopFile: path.join(parent, "loop.json"),
  };
}

function targetPayloadHash(payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update("rsi-target-intent-v1\0")
    .update(canonicalize(payload))
    .digest("hex");
}

function capabilitiesFor(driver: HarnessDriver): TargetCapabilities {
  const skills = driver.capabilities().skills;
  const writable = !!driver.project || (skills.push && skills.writable);
  return {
    observe: true,
    experiment: true,
    publish: writable,
    rollback: !!driver.project || (skills.rollback && skills.writable),
  };
}

async function discoverSkillBindings(
  skillsDir: string,
  scope: string,
  phase: RsiErrorPhase,
  project: boolean,
): Promise<DiscoveredBinding[]> {
  const names = await listInstalledSkillNames(skillsDir);

  const bindings: DiscoveredBinding[] = [];
  for (const name of names) {
    let installed: Awaited<ReturnType<typeof readInstalledSkillBundle>>;
    try {
      installed = await readInstalledSkillBundle(skillsDir, name, phase, project);
    } catch {
      continue;
    }
    if (installed === null) continue;
    const skillMdFile = installed.bundle.files.find(
      (f) => f.rel_path === "SKILL.md" && f.encoding === "utf8",
    );
    if (skillMdFile === undefined) continue;

    const sections = extractMarkdownSections(skillMdFile.content, "SKILL.md");
    const asset: TargetAsset = {
      kind: "skill",
      format: "skill-bundle/1",
      digest: installed.bundle.content_sha256,
      body: installed.bundle,
      sections,
    };

    const targets: DiscoveredBinding["targets"] = [
      {
        targetId: `skill:${name}`,
        locator: `skills/${name}`,
        operations: [
          {
            type: "bind_artifact",
            schema: { type: "object", format: "skill-bundle/1" },
          },
        ],
      },
    ];

    for (const sectionId of Object.keys(sections).sort()) {
      targets.push({
        targetId: `skill:${name}#${sectionId}`,
        locator: `skills/${name}/SKILL.md#${sectionId}`,
        operations: [
          {
            type: "replace_text",
            schema: { type: "string", minLength: 1, maxLength: 262144 },
          },
        ],
      });
    }

    bindings.push({
      kind: "skill",
      scope,
      bindingId: name,
      locator: `skills/${name}`,
      asset,
      targets,
    });
  }
  return bindings;
}

async function discoverPromptBindings(
  promptsDir: string | undefined,
  scope: string,
): Promise<DiscoveredBinding[]> {
  if (promptsDir === undefined) return [];
  const entries = await readdir(promptsDir, { withFileTypes: true }).catch((err: unknown) => {
    if (notFoundErr(err)) return [];
    throw err;
  });
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort();

  const bindings: DiscoveredBinding[] = [];
  const seenNames = new Set<string>();

  for (const fileName of mdFiles) {
    const promptName = fileName.slice(0, -3);
    if (!PROMPT_NAME.test(promptName)) continue;
    seenNames.add(promptName);
    const fullPath = path.join(promptsDir, fileName);
    const raw = await readFile(fullPath, "utf8").catch(() => null);
    if (raw === null) continue;
    const normalized = normalizeTextLf(raw);
    const sections = extractMarkdownSections(normalized);
    const asset: TargetAsset = {
      kind: "prompt",
      format: "prompt-template/1",
      digest: computePromptAssetSha256(normalized),
      body: normalized,
      sections,
    };
    const targets: DiscoveredBinding["targets"] = [];
    for (const sectionId of Object.keys(sections).sort()) {
      targets.push({
        targetId: `prompt:${promptName}#${sectionId}`,
        locator: `prompts/${fileName}#${sectionId}`,
        operations: [
          {
            type: "replace_text",
            schema: { type: "string", minLength: 1, maxLength: 262144 },
          },
        ],
      });
    }
    bindings.push({
      kind: "prompt",
      scope,
      bindingId: promptName,
      locator: `prompts/${fileName}`,
      asset,
      targets,
    });
  }

  // If no prompt files exist on disk yet, expose the default `system` prompt template so
  // prompt evolution works out of the box without manual file creation.
  if (!seenNames.has("system")) {
    const normalized = normalizeTextLf(DEFAULT_SYSTEM_PROMPT_TEMPLATE);
    const sections = extractMarkdownSections(normalized);
    const asset: TargetAsset = {
      kind: "prompt",
      format: "prompt-template/1",
      digest: computePromptAssetSha256(normalized),
      body: normalized,
      sections,
    };
    const targets: DiscoveredBinding["targets"] = Object.keys(sections)
      .sort()
      .map((sectionId) => ({
        targetId: `prompt:system#${sectionId}`,
        locator: `prompts/system.md#${sectionId}`,
        operations: [
          {
            type: "replace_text" as const,
            schema: { type: "string", minLength: 1, maxLength: 262144 },
          },
        ],
      }));
    bindings.push({
      kind: "prompt",
      scope,
      bindingId: "system",
      locator: "prompts/system.md",
      asset,
      targets,
    });
  }

  return bindings;
}

async function discoverLoopBinding(
  loopFile: string | undefined,
  scope: string,
): Promise<DiscoveredBinding[]> {
  if (loopFile === undefined) return [];
  const defaults: Record<string, unknown> = {};
  for (const param of DEFAULT_LOOP_PARAMETERS) {
    defaults[param.key] = param.defaultValue;
  }
  let merged: Record<string, unknown> = { ...defaults };
  if (existsSync(loopFile)) {
    try {
      const raw = JSON.parse(await readFile(loopFile, "utf8")) as unknown;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        merged = { ...defaults, ...(raw as Record<string, unknown>) };
      }
    } catch {
      // Keep defaults when loopFile is unreadable.
    }
  }
  const digest = computeLoopAssetSha256(merged);
  const asset: TargetAsset = {
    kind: "loop",
    format: "loop-config/1",
    digest,
    body: merged,
  };
  const targets: DiscoveredBinding["targets"] = DEFAULT_LOOP_PARAMETERS.map((param) => ({
    targetId: `loop:${param.key}`,
    locator: `loop.json#${param.key}`,
    operations: [
      {
        type: "set_parameter",
        schema: param.schema,
      },
    ],
  }));
  for (const key of Object.keys(merged).sort()) {
    if (DEFAULT_LOOP_PARAMETERS.some((p) => p.key === key)) continue;
    const val = merged[key];
    const valType =
      typeof val === "number"
        ? Number.isInteger(val)
          ? "integer"
          : "number"
        : typeof val === "boolean"
          ? "boolean"
          : "string";
    targets.push({
      targetId: `loop:${key}`,
      locator: `loop.json#${key}`,
      operations: [
        {
          type: "set_parameter",
          schema: { type: valType },
        },
      ],
    });
  }
  return [
    {
      kind: "loop",
      scope,
      bindingId: "loop_config",
      locator: "loop.json",
      asset,
      targets,
    },
  ];
}

async function writeSkillBundleToDir(dir: string, bundle: SkillBundle): Promise<void> {
  const decoded = validateAndDecodeSkillBundle(bundle);
  if (!decoded.ok) {
    throw new RsiError(
      "verification_gate_failed",
      `Synthesized Skill bundle is invalid: ${decoded.reason}.`,
      { phase: "push", details: { reason: "schema_invalid" } },
    );
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(dir, { recursive: true });
  for (const file of decoded.files) {
    const dest = path.join(dir, ...file.rel_path.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.bytes, { mode: 0o644 });
  }
}

async function applyAssetToDisk(
  roots: TargetRoots,
  bindingId: string,
  asset: TargetAsset | null,
): Promise<void> {
  if (asset === null || asset.digest === "absent") {
    const effectiveSkillsDir = await resolveSkillRoot(roots.skillsDir, bindingId);
    const skillDir = path.join(effectiveSkillsDir, bindingId);
    await rm(skillDir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  if (asset.format === "skill-bundle/1") {
    const bundle = asset.body as SkillBundle;
    const effectiveSkillsDir = await resolveSkillRoot(roots.skillsDir, bindingId);
    const targetDir = path.join(effectiveSkillsDir, bindingId);
    const stagingDir = path.join(
      effectiveSkillsDir,
      STAGING_DIR,
      `tgt-${randomBytes(8).toString("hex")}`,
      bindingId,
    );
    await writeSkillBundleToDir(stagingDir, bundle);
    await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(effectiveSkillsDir, { recursive: true });
    await rename(stagingDir, targetDir);
    await rm(path.dirname(stagingDir), { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  if (asset.format === "prompt-template/1") {
    if (roots.promptsDir === undefined) {
      throw new RsiError("unsupported_capability", "Prompt targets are not configured.", {
        phase: "push",
      });
    }
    const rawBody =
      typeof asset.body === "string"
        ? asset.body
        : typeof asset.body === "object" &&
            asset.body !== null &&
            typeof (asset.body as { content?: unknown }).content === "string"
          ? (asset.body as { content: string }).content
          : String(asset.body ?? "");
    const text = normalizeTextLf(rawBody);
    await mkdir(roots.promptsDir, { recursive: true });
    const targetFile = path.join(roots.promptsDir, `${bindingId}.md`);
    const tmpFile = path.join(
      roots.promptsDir,
      `.tmp-${bindingId}-${randomBytes(6).toString("hex")}.md`,
    );
    await writeFile(tmpFile, Buffer.from(text, "utf8"), { mode: 0o644 });
    await rename(tmpFile, targetFile);
    return;
  }
  if (asset.format === "loop-config/1") {
    if (roots.loopFile === undefined) {
      throw new RsiError("unsupported_capability", "Loop targets are not configured.", {
        phase: "push",
      });
    }
    await mkdir(path.dirname(roots.loopFile), { recursive: true });
    const tmpFile = `${roots.loopFile}.tmp-${randomBytes(6).toString("hex")}`;
    await writeFile(tmpFile, `${JSON.stringify(asset.body, null, 2)}\n`, { mode: 0o644 });
    await rename(tmpFile, roots.loopFile);
  }
}

export function createTargetEngine(options: TargetEngineOptions): TargetEngine {
  const now = options.now ?? (() => new Date());
  const { db, driver, sourceId, stateDir } = options;
  const requireSignature = driver.project ? true : options.requireProofSignature;
  const requireGrant = driver.project ? true : options.requirePublishGrant ??
    (options.trustedPublisherKeys !== undefined && Object.keys(options.trustedPublisherKeys).length > 0);

  async function discoverAll(
    agentId: string,
    scope: string,
    phase: RsiErrorPhase,
  ): Promise<DiscoveredBinding[]> {
    const roots = await resolveRoots(driver, agentId, scope, phase);
    const [skills, prompts, loops] = await Promise.all([
      discoverSkillBindings(roots.skillsDir, scope, phase, !!driver.project),
      discoverPromptBindings(roots.promptsDir, scope),
      discoverLoopBinding(roots.loopFile, scope),
    ]);
    return [...skills, ...prompts, ...loops];
  }

  function reconcileDiscovered(
    agentId: string,
    binding: DiscoveredBinding,
    nowIso: string,
  ): BindingVersion {
    return db.targets.reconcileBinding({
      sourceId,
      agentId,
      scope: binding.scope,
      bindingId: binding.bindingId,
      kind: binding.kind,
      actualDigest: binding.asset.digest,
      nowIso,
    });
  }

  async function findTargetOrNull(
    agentId: string,
    scope: string,
    targetId: string,
    phase: RsiErrorPhase,
  ): Promise<{
    binding: DiscoveredBinding;
    target: DiscoveredBinding["targets"][number];
    version: BindingVersion;
  } | null> {
    const all = await discoverAll(agentId, scope, phase);
    const nowIso = now().toISOString();
    for (const binding of all) {
      const target = binding.targets.find((t) => t.targetId === targetId);
      if (target !== undefined) {
        const version = reconcileDiscovered(agentId, binding, nowIso);
        return { binding, target, version };
      }
    }
    // Check if it is a new/absent skill target `skill:<name>`
    if (targetId.startsWith("skill:") && !targetId.includes("#")) {
      const skillName = targetId.slice("skill:".length);
      if (SKILL_NAME.test(skillName)) {
        const version = db.targets.reconcileBinding({
          sourceId,
          agentId,
          scope,
          bindingId: skillName,
          kind: "skill",
          actualDigest: "absent",
          nowIso,
        });
        const absentAsset: TargetAsset = {
          kind: "skill",
          format: "skill-bundle/1",
          digest: "absent",
          body: null,
        };
        const target = {
          targetId,
          locator: `skills/${skillName}`,
          operations: [
            {
              type: "bind_artifact" as const,
              schema: { type: "object", format: "skill-bundle/1" },
            },
          ],
        };
        return {
          binding: {
            kind: "skill",
            scope,
            bindingId: skillName,
            locator: `skills/${skillName}`,
            asset: absentAsset,
            targets: [target],
          },
          target,
          version,
        };
      }
    }
    return null;
  }

  function parseCandidateBinding(raw: unknown, phase: RsiErrorPhase): CandidateBinding {
    const c = objectBody(raw, phase);
    const target_id = requireNonEmptyString(c, "target_id", phase);
    const binding_id = requireNonEmptyString(c, "binding_id", phase);
    const baseObj = objectBody(c.base, phase);
    const baseBindingId = requireNonEmptyString(baseObj, "binding_id", phase);
    const baseDigest = requireNonEmptyString(baseObj, "digest", phase);
    const baseGen = baseObj.generation;
    if (typeof baseGen !== "number" || !Number.isSafeInteger(baseGen) || baseGen < 0) {
      throw new RsiError(
        "invalid_request",
        "candidate.base.generation must be a non-negative integer.",
        { phase },
      );
    }
    if (baseBindingId !== binding_id) {
      throw new RsiError(
        "invalid_request",
        "candidate.base.binding_id must equal candidate.binding_id.",
        { phase },
      );
    }
    const changeObj = objectBody(c.change, phase);
    const op = requireNonEmptyString(changeObj, "operation", phase);
    if (op !== "replace_text" && op !== "set_parameter" && op !== "bind_artifact") {
      throw new RsiError("invalid_request", `Unsupported operation ${JSON.stringify(op)}.`, {
        phase,
      });
    }
    if (changeObj.value === undefined) {
      throw new RsiError("invalid_request", "candidate.change.value is required.", { phase });
    }
    const candidate_digest = requireNonEmptyString(c, "candidate_digest", phase);
    if (!/^[0-9a-f]{64}$/.test(candidate_digest)) {
      throw new RsiError(
        "invalid_request",
        "candidate.candidate_digest must be a 64-character lowercase hex sha256.",
        { phase },
      );
    }
    return {
      target_id,
      binding_id,
      base: {
        binding_id: baseBindingId,
        digest: baseDigest,
        generation: baseGen,
      },
      change: {
        operation: op,
        value: changeObj.value,
      } satisfies TargetChange,
      candidate_digest,
    };
  }

  return {
    extensionInfo(): TargetsExtensionInfo {
      return {
        version: "1",
        kinds: driver.project ? ["skill"] : ["skill", "prompt", "loop"],
        proof_formats: ["target-proof/1"],
        eval_bindings: {
          baseline: driver.capabilities().eval.run,
          candidate: driver.capabilities().eval.run,
        },
        limits: { ...TARGETS_EXTENSION_LIMITS },
        scopes: driver.project?.scopes() ?? [DEFAULT_SCOPE],
        default_scope: driver.project ? "" : DEFAULT_SCOPE,
      };
    },

    async list(body, defaultAgentId) {
      const phase = "skills" as const;
      const record = body === undefined ? {} : objectBody(body, phase);
      const agentId = resolveAgentId(
        record.agent_id,
        defaultAgentId ?? options.defaultAgentId,
        phase,
      );
      const scope = resolveScope(record.scope, phase, driver);
      const kindFilter = record.kind;
      if (
        kindFilter !== undefined &&
        kindFilter !== "skill" &&
        kindFilter !== "prompt" &&
        kindFilter !== "loop" &&
        kindFilter !== "context_memory" &&
        kindFilter !== "tool_policy"
      ) {
        throw new RsiError("invalid_request", `Invalid target kind ${JSON.stringify(kindFilter)}.`, {
          phase,
        });
      }
      const limit =
        record.limit === undefined
          ? 50
          : typeof record.limit === "number" &&
              Number.isInteger(record.limit) &&
              record.limit >= 1 &&
              record.limit <= TARGETS_EXTENSION_LIMITS.max_list_page_size
            ? record.limit
            : (() => {
                throw new RsiError(
                  "invalid_request",
                  `limit must be an integer from 1 to ${TARGETS_EXTENSION_LIMITS.max_list_page_size}.`,
                  { phase },
                );
              })();
      const cursor =
        record.cursor === undefined
          ? undefined
          : typeof record.cursor === "string"
            ? record.cursor
            : (() => {
                throw new RsiError("invalid_request", "cursor must be a string.", { phase });
              })();

      const allBindings = await discoverAll(agentId, scope, phase);
      const nowIso = now().toISOString();
      const caps = capabilitiesFor(driver);
      const descriptors: TargetDescriptor[] = [];

      for (const binding of allBindings) {
        if (kindFilter !== undefined && binding.kind !== kindFilter) continue;
        const currentVersion = reconcileDiscovered(agentId, binding, nowIso);
        for (const t of binding.targets) {
          descriptors.push({
            target_id: t.targetId,
            kind: binding.kind,
            scope: binding.scope,
            binding_id: binding.bindingId,
            locator: t.locator,
            contract_version: "1",
            operations: t.operations,
            capabilities: caps,
            current_version: currentVersion,
          });
        }
      }

      descriptors.sort((a, b) =>
        a.target_id < b.target_id ? -1 : a.target_id > b.target_id ? 1 : 0,
      );

      let startIdx = 0;
      if (cursor !== undefined && cursor !== "") {
        const idx = descriptors.findIndex((d) => d.target_id > cursor);
        startIdx = idx === -1 ? descriptors.length : idx;
      }
      const pageItems = descriptors.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < descriptors.length;
      const nextCursor = hasMore ? pageItems.at(-1)?.target_id : undefined;

      return {
        targets: pageItems,
        has_more: hasMore,
        ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
      };
    },

    async pull(body, defaultAgentId) {
      const phase = "skills" as const;
      const record = objectBody(body, phase);
      const agentId = resolveAgentId(
        record.agent_id,
        defaultAgentId ?? options.defaultAgentId,
        phase,
      );
      const targetId = requireNonEmptyString(record, "target_id", phase);
      const scope = resolveScope(record.scope, phase, driver);

      const found = await findTargetOrNull(agentId, scope, targetId, phase);
      if (found === null || found.binding.asset.digest === "absent") {
        throw new RsiError("target_not_found", `Target ${JSON.stringify(targetId)} was not found.`, {
          phase,
          details: { target_id: targetId, scope },
        });
      }

      const caps = capabilitiesFor(driver);
      const descriptor: TargetDescriptor = {
        target_id: found.target.targetId,
        kind: found.binding.kind,
        scope: found.binding.scope,
        binding_id: found.binding.bindingId,
        locator: found.target.locator,
        contract_version: "1",
        operations: found.target.operations,
        capabilities: caps,
        current_version: found.version,
      };
      const targetValue = extractTargetValue(found.binding.asset, targetId);

      return {
        pulled_at: now().toISOString(),
        target: descriptor,
        binding_version: found.version,
        target_value: targetValue,
        asset: found.binding.asset,
      };
    },

    async push(body, defaultAgentId) {
      const phase = "push" as const;
      if (!capabilitiesFor(driver).publish) {
        throw new RsiError("target_write_denied", "This source's targets are read-only.", {
          phase,
        });
      }

      const record = objectBody(body, phase);
      const requestId = requireNonEmptyString(record, "request_id", phase);
      const agentId = resolveAgentId(
        record.agent_id,
        defaultAgentId ?? options.defaultAgentId,
        phase,
      );
      const scope = resolveScope(record.scope, phase, driver);
      const dryRun = record.dry_run === true;
      if (record.dry_run !== undefined && typeof record.dry_run !== "boolean") {
        throw new RsiError("invalid_request", "dry_run must be a boolean.", { phase });
      }
      const candidate = parseCandidateBinding(record.candidate, phase);
      if (record.verification === undefined) {
        throw new RsiError("invalid_request", "verification is required.", { phase });
      }
      const verification = record.verification as ProofRef;
      const grantRef = record.grant_ref as PublishGrant | undefined;

      const intentSha = targetPayloadHash({
        action: "push",
        agent_id: agentId,
        scope,
        candidate,
        verification_digest:
          typeof (verification as unknown as Obj).digest === "string"
            ? (verification as unknown as Obj).digest
            : "",
      });

      const roots = await resolveRoots(driver, agentId, scope, phase);
      return withSkillLocks(
        stateDir,
        roots.skillsDir,
        [`target:${scope}:${candidate.binding_id}`],
        phase,
        async () => {
          await this.reconcile({ agentId, scope, bindingId: candidate.binding_id });
          const existingReceipt = db.targets.getReceipt(sourceId, agentId, scope, requestId);
          if (existingReceipt !== null && existingReceipt.status === "completed") {
            if (existingReceipt.payloadSha256 !== intentSha) {
              throw new RsiError(
                "request_id_conflict",
                "This request_id was already used with a different payload.",
                { phase, details: { request_id: requestId } },
              );
            }
            return toWireWriteReceipt(existingReceipt);
          }

          // Verify TargetProof (ProofRef)
          const proofVerdict = verifyTargetProof(verification, {
            source_id: sourceId,
            agent_id: agentId,
            target_id: candidate.target_id,
            binding_id: candidate.binding_id,
            scope,
            base: candidate.base,
            candidate_digest: candidate.candidate_digest,
            ...(options.trustedVerifierKeys !== undefined
              ? { trusted_keys: options.trustedVerifierKeys }
              : {}),
            ...(requireSignature !== undefined
              ? { require_signature: requireSignature }
              : {}),
            now: now(),
          });
          if (!proofVerdict.ok) {
            throw new RsiError(proofVerdict.code, "Target verification proof is invalid.", {
              phase,
              details: {
                reason: proofVerdict.reason,
                detail_reason: proofVerdict.detail_reason,
                ...proofVerdict.details,
              },
            });
          }

          // Verify PublishGrant when provided or required
          if (requireGrant || grantRef !== undefined) {
            if (grantRef === undefined) {
              throw new RsiError(
                "verification_gate_failed",
                "A signed PublishGrant (grant_ref) is required.",
                { phase, details: { reason: "proof_invalid", detail_reason: "grant_missing" } },
              );
            }
            const grantVerdict = verifyPublishGrant(grantRef, {
              action: "push",
              source_id: sourceId,
              agent_id: agentId,
              scope,
              binding_id: candidate.binding_id,
              expected_current: candidate.base,
              target_digest: candidate.candidate_digest,
              ...(options.trustedPublisherKeys !== undefined
                ? { trusted_keys: options.trustedPublisherKeys }
                : {}),
              ...(requireSignature !== undefined
                ? { require_signature: requireSignature }
                : {}),
              now: now(),
            });
            if (!grantVerdict.ok) {
              throw new RsiError(grantVerdict.code, "PublishGrant verification failed.", {
                phase,
                details: {
                  reason: grantVerdict.reason,
                  detail_reason: grantVerdict.detail_reason,
                },
              });
            }
            const consumed = db.targets.getConsumedGrant(sourceId, grantRef.grant_id);
            if (consumed !== null && consumed.requestId !== requestId) {
              throw new RsiError(
                "verification_gate_failed",
                "PublishGrant has already been consumed.",
                {
                  phase,
                  details: {
                    reason: "proof_invalid",
                    detail_reason: "grant_already_consumed",
                    grant_id: grantRef.grant_id,
                  },
                },
              );
            }
          }

          // Reconcile current binding version under lock
          const found = await findTargetOrNull(agentId, scope, candidate.target_id, phase);
          if (found === null) {
            throw new RsiError(
              "target_not_found",
              `Target ${JSON.stringify(candidate.target_id)} was not found.`,
              { phase, details: { target_id: candidate.target_id } },
            );
          }
          if (found.binding.bindingId !== candidate.binding_id) {
            throw new RsiError(
              "invalid_request",
              `Target ${candidate.target_id} belongs to binding ${found.binding.bindingId}, not ${candidate.binding_id}.`,
              { phase },
            );
          }
          const currentVersion = found.version;
          if (
            currentVersion.digest !== candidate.base.digest ||
            currentVersion.generation !== candidate.base.generation
          ) {
            throw new RsiError(
              "binding_conflict",
              "The target binding changed since it was pulled.",
              {
                phase,
                details: {
                  binding_id: candidate.binding_id,
                  expected: candidate.base,
                  actual: currentVersion,
                },
              },
            );
          }

          const opSpec = found.target.operations.find(
            (o) => o.type === candidate.change.operation,
          );
          if (opSpec === undefined) {
            throw new RsiError(
              "verification_gate_failed",
              `Operation ${candidate.change.operation} is not supported on ${candidate.target_id}.`,
              { phase, details: { reason: "schema_invalid" } },
            );
          }

          const synthesized = applyTargetChange(
            found.binding.asset,
            candidate.target_id,
            candidate.change,
            opSpec,
          );
          if (synthesized.digest !== candidate.candidate_digest) {
            throw new RsiError(
              "verification_gate_failed",
              "Synthesized candidate digest does not match candidate_digest.",
              {
                phase,
                details: {
                  reason: "digest_mismatch",
                  expected_digest: candidate.candidate_digest,
                  actual_digest: synthesized.digest,
                },
              },
            );
          }

          driver.project?.validateUpdate(found.binding.asset, synthesized);
          const appliedVersion: BindingVersion = {
            binding_id: candidate.binding_id,
            digest: synthesized.digest,
            generation:
              synthesized.digest === currentVersion.digest
                ? currentVersion.generation
                : currentVersion.generation + 1,
          };
          const initialEvidence = db.targets.collectEvalUsageEvidence(
            sourceId,
            candidate.binding_id,
            synthesized.digest,
          );

          if (dryRun) {
            return {
              request_id: requestId,
              binding_id: candidate.binding_id,
              previous_version: currentVersion,
              applied_version: appliedVersion,
              restore_ref: "dry_run",
              usage_evidence: initialEvidence,
            };
          }

          const restoreRef = `trst_${randomBytes(12).toString("hex")}`;
          const backupPath = path.join(stateDir, TARGET_BACKUPS_DIR, `${restoreRef}.json`);
          const existedBefore = currentVersion.digest !== "absent";
          const backupManifest: TargetBackupManifest = {
            restoreRef,
            kind: found.binding.kind,
            bindingId: candidate.binding_id,
            scope,
            agentId,
            previousVersion: currentVersion,
            appliedVersion,
            existedBefore,
            asset: existedBefore ? found.binding.asset : null,
          };

          const createdAt = now().toISOString();
          await mkdir(path.dirname(backupPath), { recursive: true });
          await writeFile(backupPath, JSON.stringify(backupManifest, null, 2), { mode: 0o600 });

          db.targets.beginWriteReceipt({
            sourceId,
            agentId,
            scope,
            requestId,
            action: "push",
            payloadSha256: intentSha,
            bindingId: candidate.binding_id,
            previousVersion: currentVersion,
            appliedVersion,
            restoreRef,
            intentJson: JSON.stringify({
              backupPath,
              synthesizedAsset: synthesized,
              ...(grantRef !== undefined ? { grantId: grantRef.grant_id } : {}),
            }),
            usageEvidence: initialEvidence,
            createdAt,
            updatedAt: createdAt,
          });

          try {
            if (driver.project) {
              await driver.project.replace(scope, candidate.binding_id, currentVersion.digest, synthesized, phase);
            } else {
              await applyAssetToDisk(roots, candidate.binding_id, synthesized);
            }
            const committedAt = now().toISOString();
            db.targets.commitWriteReceipt({
              sourceId,
              agentId,
              scope,
              requestId,
              bindingKind: found.binding.kind,
              appliedVersion,
              ...(grantRef !== undefined ? { grantId: grantRef.grant_id } : {}),
              updatedAt: committedAt,
            });
          } catch (err) {
            // Project replacement is atomic. Leave its intent for reconciliation if commit failed.
            if (driver.project) throw err;
            await applyAssetToDisk(
              roots,
              candidate.binding_id,
              existedBefore ? found.binding.asset : null,
            ).catch(() => undefined);
            db.targets.abortWriteReceipt(
              sourceId,
              agentId,
              scope,
              requestId,
              now().toISOString(),
            );
            throw err;
          }

          return {
            request_id: requestId,
            binding_id: candidate.binding_id,
            previous_version: currentVersion,
            applied_version: appliedVersion,
            restore_ref: restoreRef,
            usage_evidence: initialEvidence,
          };
        },
      );
    },

    async rollback(body, defaultAgentId) {
      const phase = "rollback" as const;
      if (!capabilitiesFor(driver).rollback) {
        throw new RsiError("target_write_denied", "Target rollback is not permitted.", { phase });
      }

      const record = objectBody(body, phase);
      const requestId = requireNonEmptyString(record, "request_id", phase);
      const agentId = resolveAgentId(
        record.agent_id,
        defaultAgentId ?? options.defaultAgentId,
        phase,
      );
      const scope = resolveScope(record.scope, phase, driver);
      const bindingId = requireNonEmptyString(record, "binding_id", phase);
      const restoreRef = requireNonEmptyString(record, "restore_ref", phase);
      const reason = requireNonEmptyString(record, "reason", phase, 1024);
      const expectedObj = objectBody(record.expected_current, phase);
      const expectedCurrent: BindingVersion = {
        binding_id: requireNonEmptyString(expectedObj, "binding_id", phase),
        digest: requireNonEmptyString(expectedObj, "digest", phase),
        generation: Number(expectedObj.generation),
      };
      if (
        expectedCurrent.binding_id !== bindingId ||
        !Number.isSafeInteger(expectedCurrent.generation) ||
        expectedCurrent.generation < 0
      ) {
        throw new RsiError("invalid_request", "expected_current is invalid.", { phase });
      }
      const grantRef = record.grant_ref as PublishGrant | undefined;

      const intentSha = targetPayloadHash({
        action: "rollback",
        agent_id: agentId,
        scope,
        binding_id: bindingId,
        expected_current: expectedCurrent,
        restore_ref: restoreRef,
        reason,
      });

      const roots = await resolveRoots(driver, agentId, scope, phase);
      return withSkillLocks(
        stateDir,
        roots.skillsDir,
        [`target:${scope}:${bindingId}`],
        phase,
        async () => {
          await this.reconcile({ agentId, scope, bindingId });
          const existingReceipt = db.targets.getReceipt(sourceId, agentId, scope, requestId);
          if (existingReceipt !== null && existingReceipt.status === "completed") {
            if (existingReceipt.payloadSha256 !== intentSha) {
              throw new RsiError(
                "request_id_conflict",
                "This request_id was already used with a different payload.",
                { phase, details: { request_id: requestId } },
              );
            }
            return toWireWriteReceipt(existingReceipt);
          }

          if (!/^trst_[0-9a-f]{24}$/.test(restoreRef)) {
            throw new RsiError("backup_not_found", `No target backup ${JSON.stringify(restoreRef)}.`, {
              phase,
            });
          }
          const backupPath = path.join(stateDir, TARGET_BACKUPS_DIR, `${restoreRef}.json`);
          const backupStat = await lstat(backupPath).catch(() => null);
          if (backupStat === null || !backupStat.isFile()) {
            throw new RsiError("backup_not_found", `No target backup ${JSON.stringify(restoreRef)}.`, {
              phase,
            });
          }
          const manifest = JSON.parse(
            await readFile(backupPath, "utf8"),
          ) as TargetBackupManifest;
          if (
            manifest.restoreRef !== restoreRef ||
            (manifest.existedBefore && manifest.asset?.digest !== manifest.previousVersion.digest) ||
            manifest.bindingId !== bindingId ||
            manifest.scope !== scope ||
            manifest.agentId !== agentId
          ) {
            throw new RsiError(
              "backup_not_found",
              "The restore_ref does not belong to this binding.",
              { phase },
            );
          }

          const targetDigest = manifest.existedBefore
            ? manifest.previousVersion.digest
            : "absent";

          if (requireGrant || grantRef !== undefined) {
            if (grantRef === undefined) {
              throw new RsiError(
                "verification_gate_failed",
                "A signed PublishGrant (grant_ref) is required for rollback.",
                { phase, details: { reason: "proof_invalid", detail_reason: "grant_missing" } },
              );
            }
            const grantVerdict = verifyPublishGrant(grantRef, {
              action: "rollback",
              source_id: sourceId,
              agent_id: agentId,
              scope,
              binding_id: bindingId,
              expected_current: expectedCurrent,
              target_digest: targetDigest,
              ...(options.trustedPublisherKeys !== undefined
                ? { trusted_keys: options.trustedPublisherKeys }
                : {}),
              ...(requireSignature !== undefined
                ? { require_signature: requireSignature }
                : {}),
              now: now(),
            });
            if (!grantVerdict.ok) {
              throw new RsiError(grantVerdict.code, "PublishGrant verification failed.", {
                phase,
                details: {
                  reason: grantVerdict.reason,
                  detail_reason: grantVerdict.detail_reason,
                },
              });
            }
            const consumed = db.targets.getConsumedGrant(sourceId, grantRef.grant_id);
            if (consumed !== null && consumed.requestId !== requestId) {
              throw new RsiError(
                "verification_gate_failed",
                "PublishGrant has already been consumed.",
                {
                  phase,
                  details: {
                    reason: "proof_invalid",
                    detail_reason: "grant_already_consumed",
                    grant_id: grantRef.grant_id,
                  },
                },
              );
            }
          }

          const allBindings = await discoverAll(agentId, scope, phase);
          const nowIso = now().toISOString();
          const matchedBinding = allBindings.find((b) => b.bindingId === bindingId);
          const currentVersion =
            matchedBinding !== undefined
              ? reconcileDiscovered(agentId, matchedBinding, nowIso)
              : db.targets.reconcileBinding({
                  sourceId,
                  agentId,
                  scope,
                  bindingId,
                  kind: manifest.kind,
                  actualDigest: "absent",
                  nowIso,
                });

          if (
            currentVersion.digest !== expectedCurrent.digest ||
            currentVersion.generation !== expectedCurrent.generation
          ) {
            throw new RsiError(
              "binding_conflict",
              "The target binding changed since push; rollback refused.",
              {
                phase,
                details: {
                  binding_id: bindingId,
                  expected: expectedCurrent,
                  actual: currentVersion,
                },
              },
            );
          }

          const appliedVersion: BindingVersion = {
            binding_id: bindingId,
            digest: targetDigest,
            generation:
              targetDigest === currentVersion.digest
                ? currentVersion.generation
                : currentVersion.generation + 1,
          };

          const createdAt = now().toISOString();
          db.targets.beginWriteReceipt({
            sourceId,
            agentId,
            scope,
            requestId,
            action: "rollback",
            payloadSha256: intentSha,
            bindingId,
            previousVersion: currentVersion,
            appliedVersion,
            restoreRef,
            intentJson: JSON.stringify({
              backupPath,
              synthesizedAsset: manifest.asset,
              ...(grantRef !== undefined ? { grantId: grantRef.grant_id } : {}),
            }),
            usageEvidence: [],
            createdAt,
            updatedAt: createdAt,
          });

          try {
            if (driver.project) {
              await driver.project.replace(scope, bindingId, currentVersion.digest, manifest.asset, phase);
            } else {
              await applyAssetToDisk(roots, bindingId, manifest.asset);
            }
            db.targets.commitWriteReceipt({
              sourceId,
              agentId,
              scope,
              requestId,
              bindingKind: manifest.kind,
              appliedVersion,
              ...(grantRef !== undefined ? { grantId: grantRef.grant_id } : {}),
              updatedAt: now().toISOString(),
            });
          } catch (err) {
            if (driver.project) throw err;
            db.targets.abortWriteReceipt(
              sourceId,
              agentId,
              scope,
              requestId,
              now().toISOString(),
            );
            throw err;
          }

          return {
            request_id: requestId,
            binding_id: bindingId,
            previous_version: currentVersion,
            applied_version: appliedVersion,
            restore_ref: restoreRef,
            usage_evidence: [],
          };
        },
      );
    },

    async resolveEvalSubjectContext(subject, agentId, scope = DEFAULT_SCOPE) {
      if (subject === undefined) return undefined;
      const effectiveAgent = agentId ?? options.defaultAgentId ?? "default_agent";
      const targetId =
        subject.type === "baseline" ? subject.target_id : subject.candidate.target_id;
      const expectedBase =
        subject.type === "baseline" ? subject.base : subject.candidate.base;

      const found = await findTargetOrNull(effectiveAgent, scope, targetId, "eval");
      if (found === null) {
        throw new RsiError(
          "target_not_found",
          `Target ${JSON.stringify(targetId)} was not found for evaluation.`,
          { phase: "eval", details: { target_id: targetId } },
        );
      }
      if (
        found.version.digest !== expectedBase.digest ||
        found.version.generation !== expectedBase.generation
      ) {
        throw new RsiError(
          "binding_conflict",
          "Target baseline version changed before evaluation started.",
          {
            phase: "eval",
            details: {
              binding_id: expectedBase.binding_id,
              expected: expectedBase,
              actual: found.version,
            },
          },
        );
      }
      if (subject.type === "baseline") {
        return {
          baseAsset: found.binding.asset,
          actualBinding: found.version,
        };
      }
      const opSpec = found.target.operations.find(
        (o) => o.type === subject.candidate.change.operation,
      );
      return {
        baseAsset: found.binding.asset,
        ...(opSpec !== undefined ? { operationSpec: opSpec } : {}),
        actualBinding: {
          binding_id: subject.candidate.binding_id,
          digest: subject.candidate.candidate_digest,
          generation: found.version.generation,
        },
      };
    },

    async reconcile(filter) {
      const completed: string[] = [];
      const aborted: string[] = [];
      const pending = db.targets.listPendingReceipts({
        sourceId,
        ...(filter?.agentId !== undefined ? { agentId: filter.agentId } : {}),
      });
      for (const row of pending) {
        if (filter?.scope !== undefined && row.scope !== filter.scope) continue;
        if (filter?.bindingId !== undefined && row.bindingId !== filter.bindingId) continue;
        const allBindings = await discoverAll(row.agentId, row.scope, "push");
        const matched = allBindings.find((b) => b.bindingId === row.bindingId);
        const diskDigest = matched?.asset.digest ?? "absent";
        const kind = matched?.kind ?? "skill";
        if (diskDigest === row.appliedVersion.digest) {
          let grantId: string | undefined;
          if (row.intentJson !== null) {
            try {
              const parsed = JSON.parse(row.intentJson) as { grantId?: string };
              grantId = parsed.grantId;
            } catch {
              grantId = undefined;
            }
          }
          db.targets.commitWriteReceipt({
            sourceId: row.sourceId,
            agentId: row.agentId,
            scope: row.scope,
            requestId: row.requestId,
            bindingKind: kind,
            appliedVersion: row.appliedVersion,
            ...(grantId !== undefined ? { grantId } : {}),
            updatedAt: now().toISOString(),
          });
          completed.push(row.requestId);
        } else {
          db.targets.abortWriteReceipt(
            row.sourceId,
            row.agentId,
            row.scope,
            row.requestId,
            now().toISOString(),
          );
          aborted.push(row.requestId);
        }
      }
      return { completed, aborted };
    },
  };
}
