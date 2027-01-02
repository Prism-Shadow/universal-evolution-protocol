/**
 * Unified `targets/1` engine for the RSI L2 adapter.
 *
 * Supports three target kinds (`skill`, `prompt`, `loop`) and three operations
 * (`bind_artifact`, `replace_text`, `set_parameter`) with:
 * - Lazy monotonic `BindingVersion.generation` reconciliation in SQLite (`target_asset_versions`).
 * - Dual Ed25519 verification (`ProofRef` signed by `verifier` + `PublishGrant` signed by `publisher`).
 * - Single-use `PublishGrant` replay protection (`target_consumed_grants`).
 * - Verified staging/backup/rename with durable `target_write_receipts` (`pending` -> `completed` | `aborted`).
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { EvalSubjectContext } from "@prismshadow/rsi-eval-cell";
import {
  applyTargetChange,
  canonicalize,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  distinctProofKeys,
  extractMarkdownSections,
  extractTargetValue,
  normalizeTextLf,
  RsiError,
  TARGETS_EXTENSION_LIMITS,
  verifyManualApproval,
  verifyPublishGrant,
  verifyTargetProof,
  type BindingVersion,
  type CandidateBinding,
  type EvalSubject,
  type ProofPublicKeyInput,
  type PublishGrant,
  type RsiErrorPhase,
  type TargetAsset,
  type TargetCapabilities,
  type TargetChange,
  type TargetDescriptor,
  type TargetKind,
  type TargetOperationSpec,
  type TargetsExtensionInfo,
  type TargetsListResponse,
  type TargetsPullResponse,
  type TargetsPushRequest,
  type WriteReceipt,
} from "@prismshadow/rsi-protocol";
import type { AdapterDatabase } from "../db.js";
import type { HarnessDriver, TargetRoots } from "../drivers/types.js";
import {
  listInstalledSkillNames,
  readInstalledSkillBundle,
} from "../skills/engine.js";
import { assetSlot, withAssetLocks, type AssetSlot } from "../asset-locks.js";
import { createTargetJournal, receiptKind, resolveSlot } from "./journal.js";
import { AGENTS_ID, OBSERVE_ONLY, readAgentsFile } from "./context-memory.js";
import { toWireWriteReceipt } from "./store.js";

const DEFAULT_SCOPE = "default";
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
  coordinatorDir?: string;
  defaultAgentId?: string;
  trustedVerifierKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  trustedPublisherKeys?: Readonly<Record<string, ProofPublicKeyInput>>;
  requireProofSignature?: boolean;
  requirePublishGrant?: boolean;
  strictWrites?: boolean;
  now?: () => Date;
}

export interface TargetEngine {
  readonly strictWrites?: boolean;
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
  }): Promise<{ completed: string[]; aborted: string[]; unresolved?: string[] }>;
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

function additionalScopes(driver: HarnessDriver): readonly string[] {
  return driver.resolveTargetRoots ? driver.targetScopes ?? [] : [];
}

function resolveScope(driver: HarnessDriver, raw: unknown, phase: RsiErrorPhase): string {
  if (driver.project && (typeof raw !== "string" || !driver.project.scopes().includes(raw))) {
    throw new RsiError("invalid_request", "Select a discovered project scope.", { phase });
  }
  if (raw === undefined) return DEFAULT_SCOPE;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new RsiError("invalid_request", "scope must be a non-empty string.", { phase });
  }
  if (raw !== DEFAULT_SCOPE && !additionalScopes(driver).includes(raw)) {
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
  if (scope !== DEFAULT_SCOPE) {
    throw new RsiError("unsupported_capability", "No resolver for this target scope.", { phase });
  }
  const skillsDir = await driver.resolveSkillsDir(agentId, phase);
  const parent = path.dirname(skillsDir);
  return {
    skillsDir,
    promptsDir: path.join(parent, "prompts"),
    loopFile: path.join(parent, "loop.json"),
  };
}

function targetPayloadHash(payload: Record<string, unknown>, version = 2): string {
  return createHash("sha256")
    .update(`rsi-target-intent-v${version}\0`)
    .update(canonicalize(payload))
    .digest("hex");
}

function capabilitiesFor(driver: HarnessDriver, options: TargetEngineOptions, scope?: string): TargetCapabilities {
  const { skills, eval: evaluation } = driver.capabilities();
  const publisher = !options.strictWrites || Object.keys(options.trustedPublisherKeys ?? {}).length > 0;
  const verifier = !options.strictWrites || Object.keys(options.trustedVerifierKeys ?? {}).length > 0;
  const writable = (driver.project || (skills.push && skills.writable)) && publisher && verifier;
  return {
    observe: true,
    // Default targets can also run in L3's platform mirror without an L2 runner.
    experiment: !!driver.project || scope === "default" || evaluation.run,
    publish: writable,
    rollback: (!!driver.project || (skills.rollback && skills.writable)) && publisher,
  };
}

async function discoverSkillBindings(
  skillsDir: string,
  scope: string,
  phase: RsiErrorPhase,
  project: boolean,
): Promise<DiscoveredBinding[]> {
  const names = await listInstalledSkillNames(skillsDir, { includeCandidateRoots: !project });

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

async function readTargetText(file: string): Promise<string> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid target file");
  return readFile(file, "utf8");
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
    const raw = await readTargetText(fullPath).catch(() => null);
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
  const merged = await readLoopConfig(loopFile);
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

async function readLoopConfig(file: string): Promise<Record<string, unknown>> {
  const defaults = Object.fromEntries(DEFAULT_LOOP_PARAMETERS.map(({ key, defaultValue }) => [key, defaultValue]));
  try {
    const raw = JSON.parse(await readTargetText(file)) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid loop object");
    return { ...defaults, ...raw };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw new RsiError("source_unavailable", "The Loop configuration cannot be verified.", { phase: "skills" });
  }
}

async function readDigest(slot: AssetSlot): Promise<string> {
  if (slot.kind === "skill") {
    const installed = await readInstalledSkillBundle(slot.root, slot.name, "skills");
    return installed?.bundle.content_sha256 ?? "absent";
  }
  const file = path.join(slot.root, slot.name);
  if (slot.kind === "loop") return computeLoopAssetSha256(await readLoopConfig(file));
  if (slot.kind === "prompt") {
    try {
      return computePromptAssetSha256(normalizeTextLf(await readTargetText(file)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return slot.name === "system.md" ? computePromptAssetSha256(DEFAULT_SYSTEM_PROMPT_TEMPLATE) : "absent";
      }
    }
  }
  throw new RsiError("source_unavailable", "The target cannot be verified.", { phase: "skills" });
}

export function createTargetEngine(options: TargetEngineOptions): TargetEngine {
  const now = options.now ?? (() => new Date());
  const { db, driver, sourceId, stateDir, coordinatorDir = stateDir } = options;
  if (driver.project) options = { ...options, strictWrites: true };
  const requireSignature = options.strictWrites ? true : options.requireProofSignature;
  const requireGrant = options.strictWrites || (options.requirePublishGrant ??
    Object.keys(options.trustedPublisherKeys ?? {}).length > 0);
  const manualKeys = Object.values(options.trustedVerifierKeys ?? {}).some(verifier =>
    Object.values(options.trustedPublisherKeys ?? {}).some(publisher => distinctProofKeys(verifier, publisher)));
  function checkAgent(agentId: string, phase: RsiErrorPhase): void {
    if (options.strictWrites && options.defaultAgentId !== undefined && agentId !== options.defaultAgentId) {
      throw new RsiError("target_write_denied", "This agent is outside the source binding.", { phase });
    }
  }

  const journal = createTargetJournal(db, stateDir, sourceId, now, readDigest, driver.project, coordinatorDir);

  function replay(
    agentId: string,
    scope: string,
    requestId: string,
    slot: AssetSlot,
    action: "push" | "rollback",
    hash: string,
    legacyHash: string,
    grant: PublishGrant | undefined,
    dryRun: boolean,
  ): WriteReceipt | null {
    const row = db.targets.getReceipt(sourceId, agentId, scope, requestId);
    if (row === null) return null;
    // v1 never persisted previews. Its grant identity survives in the intent,
    // but its hash only covered the proof digest and operation parameters.
    const matches = row.payloadVersion === 1
      ? !dryRun && row.payloadSha256 === legacyHash && row.intentJson !== null &&
        (JSON.parse(row.intentJson) as { grantId?: string }).grantId === grant?.grant_id
      : row.payloadSha256 === hash && row.assetId === slot.id;
    if (!matches || row.action !== action) {
      throw new RsiError("request_id_conflict", "This request_id carried another payload.", {
        phase: action, details: { request_id: requestId },
      });
    }
    return row.status === "completed" ? toWireWriteReceipt(row) : null;
  }

  function checkScopedAgent(scope: string, agentId: string, phase: RsiErrorPhase) {
    if (scope !== DEFAULT_SCOPE && agentId !== (options.defaultAgentId ?? "default_agent")) {
      throw new RsiError("permission_denied", "Scope belongs to another agent.", { phase });
    }
  }

  async function discoverAll(
    agentId: string,
    scope: string,
    phase: RsiErrorPhase,
    kind?: string,
  ): Promise<DiscoveredBinding[]> {
    checkScopedAgent(scope, agentId, phase);
    const roots = await resolveRoots(driver, agentId, scope, phase);
    const agents = driver.supportsAgentsFile && roots.agentsRoot && (!kind || kind === "context_memory")
      ? await readAgentsFile(roots.agentsRoot, scope) : [];
    if (roots.agentsOnly) return agents;
    const [skills, prompts, loops] = await Promise.all([
      kind && kind !== "skill" ? [] : discoverSkillBindings(roots.skillsDir, scope, phase, !!driver.project),
      kind && kind !== "prompt" ? [] : discoverPromptBindings(roots.promptsDir, scope),
      kind && kind !== "loop" ? [] : discoverLoopBinding(roots.loopFile, scope),
    ]);
    return [...skills, ...prompts, ...loops, ...agents];
  }

  async function observe(
    agentId: string,
    scope: string,
    kind: TargetKind,
    bindingId: string,
    actualDigest: string,
    nowIso: string,
    held?: AssetSlot,
  ): Promise<BindingVersion> {
    const roots = await resolveRoots(driver, agentId, scope, "skills");
    // Instruction files participate in observation and versioning only.
    // Never admit them to the write journal's resolver.
    const slot = kind === "context_memory" && bindingId === AGENTS_ID && roots.agentsRoot
      ? assetSlot(kind, roots.agentsRoot, "AGENTS.md")
      : await resolveSlot(roots, kind, bindingId, "skills");
    const read = async () => {
      journal.assertNoPendingSkill(slot);
      const observed = kind === "context_memory"
        ? (await readAgentsFile(slot.root, scope))[0]?.asset.digest
        : await readDigest(slot);
      if (observed !== actualDigest) {
        throw new RsiError("binding_conflict", "The target changed during discovery.", { phase: "skills" });
      }
      return db.targets.reconcileBinding({
        sourceId, agentId, scope, kind, bindingId, assetId: slot.id, actualDigest, nowIso,
      });
    };
    if (held === undefined) return withAssetLocks(coordinatorDir, [slot], "skills", read);
    if (held.id !== slot.id) {
      throw new RsiError("binding_conflict", "Physical binding changed during the operation.", { phase: "push" });
    }
    return read();
  }

  function reconcileDiscovered(
    agentId: string,
    binding: DiscoveredBinding,
    nowIso: string,
    held?: AssetSlot,
  ): Promise<BindingVersion> {
    return observe(agentId, binding.scope, binding.kind, binding.bindingId, binding.asset.digest, nowIso, held);
  }

  async function findTargetOrNull(
    agentId: string,
    scope: string,
    targetId: string,
    phase: RsiErrorPhase,
    held?: AssetSlot,
  ): Promise<{
    binding: DiscoveredBinding;
    target: DiscoveredBinding["targets"][number];
    version: BindingVersion;
  } | null> {
    const all = await discoverAll(agentId, scope, phase, targetId.split(":", 1)[0]);
    const nowIso = now().toISOString();
    for (const binding of all) {
      const target = binding.targets.find((t) => t.targetId === targetId);
      if (target !== undefined) {
        const version = await reconcileDiscovered(agentId, binding, nowIso, held);
        return { binding, target, version };
      }
    }
    // Check if it is a new/absent skill target `skill:<name>`
    if (scope === DEFAULT_SCOPE && targetId.startsWith("skill:") && !targetId.includes("#")) {
      const skillName = targetId.slice("skill:".length);
      if (SKILL_NAME.test(skillName)) {
        const version = await observe(agentId, scope, "skill", skillName, "absent", nowIso, held);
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
    strictWrites: options.strictWrites === true,
    extensionInfo(): TargetsExtensionInfo {
      const scopes = additionalScopes(driver);
      return {
        version: "1",
        kinds: driver.project ? ["skill"] : driver.supportsAgentsFile && driver.resolveTargetRoots ? ["skill", "prompt", "loop", "context_memory"] : ["skill", "prompt", "loop"],
        ...(options.strictWrites ? { strict_writes: true } : {}),
        proof_formats: manualKeys && capabilitiesFor(driver, options).publish
          ? ["target-proof/1", "manual-skill/1"] : ["target-proof/1"],
        eval_bindings: {
          baseline: driver.capabilities().eval.run,
          candidate: driver.capabilities().eval.run,
        },
        limits: { ...TARGETS_EXTENSION_LIMITS },
        scopes: driver.project ? [...scopes] : [DEFAULT_SCOPE, ...scopes],
        default_scope: driver.project ? "" : DEFAULT_SCOPE,
        ...(scopes.length ? { scoped_subjects: true } : {}),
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
      checkAgent(agentId, phase);
      const scope = resolveScope(driver, record.scope, phase);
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

      const allBindings = await discoverAll(agentId, scope, phase, kindFilter);
      const nowIso = now().toISOString();
      const caps = capabilitiesFor(driver, options, scope);
      const descriptors: TargetDescriptor[] = [];

      for (const binding of allBindings) {
        if (kindFilter !== undefined && binding.kind !== kindFilter) continue;
        const currentVersion = await reconcileDiscovered(agentId, binding, nowIso);
        for (const t of binding.targets) {
          descriptors.push({
            target_id: t.targetId,
            kind: binding.kind,
            scope: binding.scope,
            binding_id: binding.bindingId,
            locator: t.locator,
            contract_version: "1",
            operations: t.operations,
            capabilities: binding.kind === "context_memory" ? OBSERVE_ONLY : caps,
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
      checkAgent(agentId, phase);
      const scope = resolveScope(driver, record.scope, phase);

      const found = await findTargetOrNull(agentId, scope, targetId, phase);
      if (found === null || found.binding.asset.digest === "absent") {
        throw new RsiError("target_not_found", `Target ${JSON.stringify(targetId)} was not found.`, {
          phase,
          details: { target_id: targetId, scope },
        });
      }

      const caps = capabilitiesFor(driver, options, scope);
      const descriptor: TargetDescriptor = {
        target_id: found.target.targetId,
        kind: found.binding.kind,
        scope: found.binding.scope,
        binding_id: found.binding.bindingId,
        locator: found.target.locator,
        contract_version: "1",
        operations: found.target.operations,
        capabilities: found.binding.kind === "context_memory" ? OBSERVE_ONLY : caps,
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
      if (!capabilitiesFor(driver, options).publish) {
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
      checkAgent(agentId, phase);
      const scope = resolveScope(driver, record.scope, phase);
      checkScopedAgent(scope, agentId, phase);
      const requested = record.candidate as Partial<CandidateBinding> | null;
      if (requested?.target_id === AGENTS_ID || requested?.binding_id === AGENTS_ID) {
        throw new RsiError("target_write_denied", "AGENTS.md is read-only.", { phase });
      }
      const dryRun = record.dry_run === true;
      if (record.dry_run !== undefined && typeof record.dry_run !== "boolean") {
        throw new RsiError("invalid_request", "dry_run must be a boolean.", { phase });
      }
      const candidate = parseCandidateBinding(record.candidate, phase);
      if (record.verification === undefined) {
        throw new RsiError("invalid_request", "verification is required.", { phase });
      }
      const verification = record.verification as TargetsPushRequest["verification"];
      const manual = verification?.format === "manual-skill/1";
      if (manual && (!manualKeys || candidate.change.operation !==
          (candidate.target_id.includes("#") ? "replace_text" : "bind_artifact"))) {
        throw new RsiError("target_write_denied", "Manual Skill publication is unavailable for this binding.", { phase });
      }
      const grantRef = record.grant_ref as PublishGrant | undefined;

      const payload = { action: "push", agent_id: agentId, scope, candidate };
      const intentSha = targetPayloadHash({
        ...payload, verification, grant_ref: grantRef ?? null, dry_run: dryRun,
      });
      const legacySha = targetPayloadHash({
        ...payload, verification_digest: verification?.digest ?? "",
      }, 1);
      const roots = await resolveRoots(driver, agentId, scope, phase);
      const kind = candidate.target_id.split(":", 1)[0] as TargetKind;
      const slot = await resolveSlot(roots, kind, candidate.binding_id, phase);
      return withAssetLocks(coordinatorDir, [slot], phase, async () => {
        await journal.recoverSlot(slot, candidate.binding_id);
        const cached = replay(agentId, scope, requestId, slot, phase, intentSha, legacySha, grantRef, dryRun);
        if (cached !== null) return cached;

        const checkAuthorization = () => {
          const context = {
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
          };
          const proofVerdict = manual
            ? verifyManualApproval(verification, { ...context, request_id: requestId })
            : verifyTargetProof(verification, context);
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
          if (manual || requireGrant || grantRef !== undefined) {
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
              require_signature: manual ? true : requireSignature,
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
            if ("approval" in proofVerdict && !distinctProofKeys(
              options.trustedVerifierKeys![proofVerdict.approval.signature.key_id]!,
              options.trustedPublisherKeys![grantVerdict.grant.signature.key_id]!,
            )) {
              throw new RsiError("verification_gate_failed", "Manual approval and publication require independent keys.", { phase });
            }
            const consumed = db.targets.getConsumedGrant(sourceId, grantRef.grant_id);
            if (consumed !== null) {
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

        };
        checkAuthorization();

        // Reconcile current binding version under lock
        const found = await findTargetOrNull(agentId, scope, candidate.target_id, phase, slot);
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
        driver.project?.validateUpdate(found.binding.asset, synthesized);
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

        const appliedVersion: BindingVersion = {
          binding_id: candidate.binding_id,
          digest: synthesized.digest,
          generation: currentVersion.generation + 1,
        };
        return journal.write(slot, {
          action: phase, agentId, scope, requestId, targetId: candidate.target_id,
          previousVersion: currentVersion, appliedVersion, payloadSha256: intentSha,
          grantId: grantRef?.grant_id ?? null, dryRun, checkAuthorization, asset: synthesized,
          previousAsset: currentVersion.digest === "absent" ? null : found.binding.asset,
        });
      });
    },

    async rollback(body, defaultAgentId) {
      const phase = "rollback" as const;
      if (!capabilitiesFor(driver, options).rollback) {
        throw new RsiError("target_write_denied", "Target rollback is not permitted.", { phase });
      }

      const record = objectBody(body, phase);
      const requestId = requireNonEmptyString(record, "request_id", phase);
      const agentId = resolveAgentId(
        record.agent_id,
        defaultAgentId ?? options.defaultAgentId,
        phase,
      );
      checkAgent(agentId, phase);
      const scope = resolveScope(driver, record.scope, phase);
      checkScopedAgent(scope, agentId, phase);
      const bindingId = requireNonEmptyString(record, "binding_id", phase);
      if (bindingId === AGENTS_ID) {
        throw new RsiError("target_write_denied", "AGENTS.md is read-only.", { phase });
      }
      const restoreRef = requireNonEmptyString(record, "restore_ref", phase);
      const reason = requireNonEmptyString(record, "reason", phase, 1024);
      if (record.dry_run !== undefined) {
        throw new RsiError("invalid_request", "Rollback does not support dry_run.", { phase });
      }
      const expectedObj = objectBody(record.expected_current, phase);
      const expectedCurrent: BindingVersion = {
        binding_id: requireNonEmptyString(expectedObj, "binding_id", phase),
        digest: requireNonEmptyString(expectedObj, "digest", phase),
        generation: expectedObj.generation as number,
      };
      if (
        expectedCurrent.binding_id !== bindingId ||
        !Number.isSafeInteger(expectedCurrent.generation) ||
        expectedCurrent.generation < 0
      ) {
        throw new RsiError("invalid_request", "expected_current is invalid.", { phase });
      }
      const grantRef = record.grant_ref as PublishGrant | undefined;

      const payload = {
        action: "rollback", agent_id: agentId, scope, binding_id: bindingId,
        expected_current: expectedCurrent, restore_ref: restoreRef, reason,
      };
      const intentSha = targetPayloadHash({ ...payload, grant_ref: grantRef ?? null, dry_run: false });
      const legacySha = targetPayloadHash(payload, 1);
      const original = db.targets.receiptForRestore(sourceId, restoreRef);
      if (original === null || original.agentId !== agentId || original.scope !== scope ||
        original.bindingId !== bindingId) {
        const used = db.targets.getReceipt(sourceId, agentId, scope, requestId);
        if (used !== null) throw new RsiError("request_id_conflict", "This request_id was already used.", { phase });
        throw new RsiError("backup_not_found", "No restore point for this binding.", { phase });
      }
      const roots = await resolveRoots(driver, agentId, scope, phase);
      const slot = await resolveSlot(roots, receiptKind(original), bindingId, phase);
      return withAssetLocks(coordinatorDir, [slot], phase, async () => {
        await journal.recoverSlot(slot, bindingId);
        const cached = replay(agentId, scope, requestId, slot, phase, intentSha, legacySha, grantRef, false);
        if (cached !== null) return cached;
        const manifest = await journal.readBackup(slot, original);
        const targetDigest = original.previousVersion.digest;
        const checkAuthorization = () => {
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
            if (consumed !== null) {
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

        };
        checkAuthorization();
        const currentVersion = await observe(
          agentId, scope, manifest.kind, bindingId, await readDigest(slot), now().toISOString(), slot,
        );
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
          generation: currentVersion.generation + 1,
        };
        return journal.write(slot, {
          action: phase, agentId, scope, requestId, previousVersion: currentVersion, appliedVersion,
          payloadSha256: intentSha, grantId: grantRef?.grant_id ?? null, dryRun: false,
          restoreRef, asset: manifest.asset, checkAuthorization,
        });
      });
    },

    async resolveEvalSubjectContext(subject, agentId, scope = subject?.scope ?? DEFAULT_SCOPE) {
      resolveScope(driver, scope, "eval");
      if (subject === undefined) return undefined;
      const effectiveAgent = agentId ?? options.defaultAgentId ?? "default_agent";
      const targetId =
        subject.type === "baseline" ? subject.target_id : subject.candidate.target_id;
      const expectedBase =
        subject.type === "baseline" ? subject.base : subject.candidate.base;

      if (targetId === AGENTS_ID || expectedBase.binding_id === AGENTS_ID ||
          (subject.scope !== undefined && subject.scope !== scope) ||
          (scope !== DEFAULT_SCOPE && !driver.capabilities().eval.run)) {
        throw new RsiError("unsupported_capability", "Invalid evaluation target or scope.", { phase: "eval" });
      }
      const found = await findTargetOrNull(effectiveAgent, scope, targetId, "eval");
      if (found === null) {
        throw new RsiError(
          "target_not_found",
          `Target ${JSON.stringify(targetId)} was not found for evaluation.`,
          { phase: "eval", details: { target_id: targetId } },
        );
      }
      if (
        found.version.binding_id !== expectedBase.binding_id ||
        (subject.type === "candidate" && subject.candidate.binding_id !== expectedBase.binding_id) ||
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
      const unresolved: string[] = [];
      const pending = db.targets.listPendingReceipts({
        sourceId,
        ...(filter?.agentId !== undefined ? { agentId: filter.agentId } : {}),
      });
      for (const row of pending) {
        if (filter?.scope !== undefined && row.scope !== filter.scope) continue;
        if (filter?.bindingId !== undefined && row.bindingId !== filter.bindingId) continue;
        try {
          const roots = await resolveRoots(driver, row.agentId, row.scope, row.action);
          const slot = await resolveSlot(roots, receiptKind(row), row.bindingId, row.action, row.assetId);
          const result = await withAssetLocks(coordinatorDir, [slot], row.action, () => journal.recover(slot, row));
          if (result === "completed") completed.push(row.requestId);
          if (result === "aborted") aborted.push(row.requestId);
        } catch {
          // Keep ambiguous writes pending. Other assets and trace collection remain available.
          unresolved.push(row.requestId);
        }
      }
      return { completed, aborted, ...(unresolved.length ? { unresolved } : {}) };
    },
  };
}
