/**
 * Deterministic target section slicing, placeholder conservation, and candidate asset synthesis
 * for the `targets/1` protocol extension.
 */
import { createHash } from "node:crypto";
import { RsiError } from "./errors.js";
import {
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computeSkillBundleSha256,
} from "./hash.js";
import { SKILL_LIMITS, validateAndDecodeSkillBundle } from "./skill-bundle.js";
import type {
  AssetSectionSlice,
  SkillBundle,
  SkillBundleFile,
  TargetAsset,
  TargetChange,
  TargetOperationSpec,
  TargetsExtensionLimits,
} from "./types.js";

export const TARGETS_EXTENSION_LIMITS: TargetsExtensionLimits = {
  max_inline_asset_bytes: SKILL_LIMITS.maxTotalBytes,
  max_list_page_size: 200,
  max_operations_per_target: 16,
};

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Normalize CRLF (`\r\n`) to LF (`\n`) before any byte-offset or digest computation. */
export function normalizeTextLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Raw SHA-256 hex digest of a UTF-8 byte slice (`AssetSectionSlice.section_sha256`). */
export function computeSectionSliceSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Extract sorted unique `{{var}}` placeholder names from a template string. */
export function extractTemplatePlaceholders(text: string): string[] {
  const normalized = normalizeTextLf(text);
  const found = new Set<string>();
  for (const match of normalized.matchAll(PLACEHOLDER_REGEX)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found].sort();
}

function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function stripFrontmatterOffset(norm: string): number {
  if (!norm.startsWith("---\n")) return 0;
  const closeIdx = norm.indexOf("\n---\n", 4);
  if (closeIdx === -1) return 0;
  let after = closeIdx + "\n---\n".length;
  while (after < norm.length && norm[after] === "\n") after += 1;
  return Buffer.byteLength(norm.slice(0, after), "utf8");
}

/**
 * Extract named byte-range sections from a Markdown or Prompt template string after LF
 * normalization. Supports both explicit `<!-- rsi:target:<id> -->...<!-- /rsi:target:<id> -->`
 * markers and Markdown ATX headings (`## Heading`), plus a fallback `body` section covering the
 * post-frontmatter content.
 */
export function extractMarkdownSections(
  markdown: string,
  relPath?: string,
): Record<string, AssetSectionSlice> {
  const norm = normalizeTextLf(markdown);
  const buf = Buffer.from(norm, "utf8");
  const sections: Record<string, AssetSectionSlice> = {};

  const makeSlice = (startByte: number, endByte: number): AssetSectionSlice => ({
    ...(relPath !== undefined ? { rel_path: relPath } : {}),
    start_byte: startByte,
    end_byte: endByte,
    section_sha256: computeSectionSliceSha256(buf.subarray(startByte, endByte)),
  });

  // 1. Explicit HTML comment pairs: <!-- rsi:target:id -->...<!-- /rsi:target:id -->
  const markerRegex =
    /<!--\s*rsi:target:([A-Za-z0-9._:-]+)\s*-->([\s\S]*?)<!--\s*\/rsi:target:\1\s*-->/g;
  for (const match of norm.matchAll(markerRegex)) {
    const id = match[1]!;
    const fullMatch = match[0];
    const inner = match[2]!;
    const matchCharStart = match.index ?? 0;
    const openTagEndChar = matchCharStart + fullMatch.indexOf(inner);
    const startByte = Buffer.byteLength(norm.slice(0, openTagEndChar), "utf8");
    const endByte = startByte + Buffer.byteLength(inner, "utf8");
    sections[id] = makeSlice(startByte, endByte);
  }

  // 2. Markdown ATX headings (## Heading)
  const headingRegex = /^(#{1,6})\s+([^\n]+)\n/gm;
  const headings: Array<{
    id: string;
    level: number;
    headingStartByte: number;
    bodyStartByte: number;
  }> = [];
  for (const match of norm.matchAll(headingRegex)) {
    const level = match[1]!.length;
    const slug = slugifyHeading(match[2]!);
    if (!slug) continue;
    const charIdx = match.index ?? 0;
    const headingStartByte = Buffer.byteLength(norm.slice(0, charIdx), "utf8");
    const bodyStartByte = headingStartByte + Buffer.byteLength(match[0], "utf8");
    headings.push({ id: slug, level, headingStartByte, bodyStartByte });
  }

  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i]!;
    if (sections[cur.id] !== undefined) continue;
    let endByte = buf.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= cur.level) {
        endByte = headings[j]!.headingStartByte;
        break;
      }
    }
    // Trim trailing newline(s) at the boundary so the section slice covers the clean paragraph body.
    while (endByte > cur.bodyStartByte && buf[endByte - 1] === 0x0a) {
      endByte -= 1;
    }
    sections[cur.id] = makeSlice(cur.bodyStartByte, endByte);
  }

  // 3. Always expose a `body` section covering the post-frontmatter body if not already defined.
  if (sections.body === undefined) {
    const bodyStart = stripFrontmatterOffset(norm);
    let bodyEnd = buf.length;
    while (bodyEnd > bodyStart && buf[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 1;
    }
    sections.body = makeSlice(bodyStart, bodyEnd);
  }

  return sections;
}

export function sectionKeyFromTargetId(targetId: string): string {
  const hashIdx = targetId.indexOf("#");
  if (hashIdx !== -1) return targetId.slice(hashIdx + 1);
  const colonIdx = targetId.indexOf(":");
  if (colonIdx !== -1) return targetId.slice(colonIdx + 1);
  return targetId;
}

export function parameterKeyFromTargetId(targetId: string): string {
  if (targetId.startsWith("loop:")) return targetId.slice("loop:".length);
  return targetId;
}

function resolveSectionEntry(
  sections: Readonly<Record<string, AssetSectionSlice>> | undefined,
  targetId: string,
): { key: string; slice: AssetSectionSlice } | null {
  if (!sections) return null;
  if (Object.hasOwn(sections, targetId)) {
    return { key: targetId, slice: sections[targetId]! };
  }
  const shortKey = sectionKeyFromTargetId(targetId);
  if (Object.hasOwn(sections, shortKey)) {
    return { key: shortKey, slice: sections[shortKey]! };
  }
  return null;
}

function gateFailed(reason: string, message: string, extra: Record<string, unknown> = {}): RsiError {
  return new RsiError("verification_gate_failed", message, {
    phase: "push",
    details: { reason, ...extra },
  });
}

function shiftSectionsAfterReplace(
  sections: Readonly<Record<string, AssetSectionSlice>>,
  modifiedKey: string,
  targetRelPath: string | undefined,
  oldSlice: AssetSectionSlice,
  replacementBytes: Buffer,
): Record<string, AssetSectionSlice> {
  const delta = replacementBytes.byteLength - (oldSlice.end_byte - oldSlice.start_byte);
  const nextSectionSha = computeSectionSliceSha256(replacementBytes);
  const updated: Record<string, AssetSectionSlice> = {};
  for (const [key, entry] of Object.entries(sections)) {
    const sameFile = (entry.rel_path ?? "SKILL.md") === (targetRelPath ?? "SKILL.md");
    if (key === modifiedKey) {
      updated[key] = {
        ...(entry.rel_path !== undefined ? { rel_path: entry.rel_path } : {}),
        start_byte: oldSlice.start_byte,
        end_byte: oldSlice.start_byte + replacementBytes.byteLength,
        section_sha256: nextSectionSha,
      };
    } else if (
      sameFile &&
      entry.start_byte <= oldSlice.start_byte &&
      entry.end_byte >= oldSlice.end_byte &&
      (entry.start_byte < oldSlice.start_byte ||
        entry.end_byte > oldSlice.end_byte ||
        oldSlice.start_byte === oldSlice.end_byte)
    ) {
      // Enclosing section (e.g. `body`); adjust its end_byte; its sha256 will be refreshed by caller.
      updated[key] = {
        ...entry,
        end_byte: Math.max(entry.start_byte, entry.end_byte + delta),
      };
    } else if (sameFile && entry.start_byte >= oldSlice.end_byte) {
      updated[key] = {
        ...entry,
        start_byte: entry.start_byte + delta,
        end_byte: entry.end_byte + delta,
      };
    } else if (
      sameFile &&
      entry.start_byte >= oldSlice.start_byte &&
      entry.end_byte <= oldSlice.end_byte
    ) {
      // Child section inside the replaced range; re-extracted or omitted.
      continue;
    } else {
      updated[key] = { ...entry };
    }
  }
  return updated;
}

function refreshEnclosingSectionHashes(
  sections: Record<string, AssetSectionSlice>,
  fullBytes: Buffer,
  targetRelPath: string | undefined,
): void {
  for (const entry of Object.values(sections)) {
    const sameFile = (entry.rel_path ?? "SKILL.md") === (targetRelPath ?? "SKILL.md");
    if (!sameFile) continue;
    if (entry.start_byte >= 0 && entry.end_byte >= entry.start_byte && entry.end_byte <= fullBytes.length) {
      entry.section_sha256 = computeSectionSliceSha256(
        fullBytes.subarray(entry.start_byte, entry.end_byte),
      );
    }
  }
}

function validateParameterAgainstSchema(
  value: unknown,
  schema: Readonly<Record<string, unknown>> | undefined,
  targetId: string,
): void {
  if (!schema) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw gateFailed("schema_invalid", `Parameter ${targetId} must be a safe integer.`, {
        target_id: targetId,
      });
    }
    return;
  }
  const expectedType = schema.type;
  if (expectedType === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw gateFailed("schema_invalid", `Parameter ${targetId} must be a safe integer.`, {
        target_id: targetId,
      });
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      throw gateFailed(
        "schema_invalid",
        `Parameter ${targetId} (${value}) is below minimum ${schema.minimum}.`,
        { target_id: targetId, minimum: schema.minimum, actual: value },
      );
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      throw gateFailed(
        "schema_invalid",
        `Parameter ${targetId} (${value}) exceeds maximum ${schema.maximum}.`,
        { target_id: targetId, maximum: schema.maximum, actual: value },
      );
    }
  } else if (expectedType === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw gateFailed("schema_invalid", `Parameter ${targetId} must be a finite number.`, {
        target_id: targetId,
      });
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      throw gateFailed(
        "schema_invalid",
        `Parameter ${targetId} (${value}) is below minimum ${schema.minimum}.`,
        { target_id: targetId, minimum: schema.minimum, actual: value },
      );
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      throw gateFailed(
        "schema_invalid",
        `Parameter ${targetId} (${value}) exceeds maximum ${schema.maximum}.`,
        { target_id: targetId, maximum: schema.maximum, actual: value },
      );
    }
  } else if (expectedType === "string") {
    if (typeof value !== "string") {
      throw gateFailed("schema_invalid", `Parameter ${targetId} must be a string.`, {
        target_id: targetId,
      });
    }
  } else if (expectedType === "boolean") {
    if (typeof value !== "boolean") {
      throw gateFailed("schema_invalid", `Parameter ${targetId} must be a boolean.`, {
        target_id: targetId,
      });
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw gateFailed(
      "schema_invalid",
      `Parameter ${targetId} must be one of ${JSON.stringify(schema.enum)}.`,
      { target_id: targetId },
    );
  }
}

/**
 * Pure deterministic function that applies a `TargetChange` (`replace_text`, `set_parameter`, or
 * `bind_artifact`) to a `baseAsset` and returns the synthesized `TargetAsset`.
 *
 * Throws `RsiError("verification_gate_failed", ..., { details: { reason: "schema_invalid" } })`
 * when any byte boundary, section digest, template placeholder, or parameter schema check fails.
 */
export function applyTargetChange(
  baseAsset: TargetAsset,
  targetId: string,
  change: TargetChange,
  operationSpec?: TargetOperationSpec,
): TargetAsset {
  if (baseAsset.kind === "context_memory" || baseAsset.kind === "tool_policy") {
    throw gateFailed("schema_invalid", "Target has no supported changes.", { target_id: targetId });
  }
  if (operationSpec !== undefined && operationSpec.type !== change.operation) {
    throw gateFailed(
      "schema_invalid",
      `Operation ${change.operation} does not match spec ${operationSpec.type}.`,
      { target_id: targetId },
    );
  }

  if (change.operation === "replace_text") {
    if (typeof change.value !== "string") {
      throw gateFailed("schema_invalid", "replace_text value must be a string.", {
        target_id: targetId,
      });
    }
    const resolved = resolveSectionEntry(baseAsset.sections, targetId);
    if (resolved === null) {
      throw gateFailed("schema_invalid", `Section for ${targetId} not found in asset.sections.`, {
        target_id: targetId,
      });
    }
    const { key: sectionKey, slice } = resolved;
    const replacementNorm = normalizeTextLf(change.value);
    const replacementBytes = Buffer.from(replacementNorm, "utf8");

    if (baseAsset.kind === "prompt" && baseAsset.format === "prompt-template/1") {
      const rawText =
        typeof baseAsset.body === "string"
          ? baseAsset.body
          : isPlainRecord(baseAsset.body) && typeof baseAsset.body.content === "string"
            ? baseAsset.body.content
            : null;
      if (rawText === null) {
        throw gateFailed("schema_invalid", "Prompt asset body must be a UTF-8 string.", {
          target_id: targetId,
        });
      }
      const normText = normalizeTextLf(rawText);
      const buf = Buffer.from(normText, "utf8");
      if (
        !Number.isSafeInteger(slice.start_byte) ||
        !Number.isSafeInteger(slice.end_byte) ||
        slice.start_byte < 0 ||
        slice.end_byte < slice.start_byte ||
        slice.end_byte > buf.length
      ) {
        throw gateFailed("schema_invalid", "Prompt section byte offsets are out of bounds.", {
          target_id: targetId,
        });
      }
      const currentSliceBytes = buf.subarray(slice.start_byte, slice.end_byte);
      const actualSliceSha = computeSectionSliceSha256(currentSliceBytes);
      if (actualSliceSha !== slice.section_sha256) {
        throw gateFailed("schema_invalid", "Prompt section_sha256 does not match slice bytes.", {
          target_id: targetId,
          expected: slice.section_sha256,
          actual: actualSliceSha,
        });
      }
      const originalSliceText = currentSliceBytes.toString("utf8");
      const origPlaceholders = extractTemplatePlaceholders(originalSliceText);
      const nextPlaceholders = extractTemplatePlaceholders(replacementNorm);
      if (
        origPlaceholders.length !== nextPlaceholders.length ||
        origPlaceholders.some((v, idx) => v !== nextPlaceholders[idx])
      ) {
        throw gateFailed(
          "schema_invalid",
          "Prompt replace_text must conserve all {{var}} template placeholders.",
          {
            target_id: targetId,
            expected_placeholders: origPlaceholders,
            actual_placeholders: nextPlaceholders,
          },
        );
      }

      const nextBuf = Buffer.concat([
        buf.subarray(0, slice.start_byte),
        replacementBytes,
        buf.subarray(slice.end_byte),
      ]);
      const nextText = nextBuf.toString("utf8");
      const nextDigest = computePromptAssetSha256(nextText);
      const nextSections = shiftSectionsAfterReplace(
        baseAsset.sections ?? {},
        sectionKey,
        slice.rel_path,
        slice,
        replacementBytes,
      );
      refreshEnclosingSectionHashes(nextSections, nextBuf, slice.rel_path);
      const nextBody =
        typeof baseAsset.body === "string"
          ? nextText
          : { ...(baseAsset.body as Record<string, unknown>), content: nextText };
      return {
        kind: "prompt",
        format: "prompt-template/1",
        digest: nextDigest,
        body: nextBody,
        sections: nextSections,
      };
    }

    if (baseAsset.kind === "skill" && baseAsset.format === "skill-bundle/1") {
      if (!isPlainRecord(baseAsset.body) || !Array.isArray(baseAsset.body.files)) {
        throw gateFailed("schema_invalid", "Skill asset body must be a SkillBundle.", {
          target_id: targetId,
        });
      }
      const bundle = baseAsset.body as unknown as SkillBundle;
      const targetRelPath = slice.rel_path ?? "SKILL.md";
      const fileIdx = bundle.files.findIndex((f) => f.rel_path === targetRelPath);
      if (fileIdx === -1) {
        throw gateFailed(
          "schema_invalid",
          `Skill file ${targetRelPath} not found in SkillBundle.`,
          { target_id: targetId, rel_path: targetRelPath },
        );
      }
      const targetFile = bundle.files[fileIdx]!;
      if (targetFile.encoding !== "utf8") {
        throw gateFailed("schema_invalid", `Skill file ${targetRelPath} must use utf8 encoding.`, {
          target_id: targetId,
        });
      }
      const normContent = normalizeTextLf(targetFile.content);
      const buf = Buffer.from(normContent, "utf8");
      if (
        !Number.isSafeInteger(slice.start_byte) ||
        !Number.isSafeInteger(slice.end_byte) ||
        slice.start_byte < 0 ||
        slice.end_byte < slice.start_byte ||
        slice.end_byte > buf.length
      ) {
        throw gateFailed("schema_invalid", "Skill section byte offsets are out of bounds.", {
          target_id: targetId,
        });
      }
      const currentSliceBytes = buf.subarray(slice.start_byte, slice.end_byte);
      const actualSliceSha = computeSectionSliceSha256(currentSliceBytes);
      if (actualSliceSha !== slice.section_sha256) {
        throw gateFailed("schema_invalid", "Skill section_sha256 does not match slice bytes.", {
          target_id: targetId,
          expected: slice.section_sha256,
          actual: actualSliceSha,
        });
      }

      const nextFileBuf = Buffer.concat([
        buf.subarray(0, slice.start_byte),
        replacementBytes,
        buf.subarray(slice.end_byte),
      ]);
      const nextFileContent = nextFileBuf.toString("utf8");
      const nextFiles: SkillBundleFile[] = bundle.files.map((f, idx) =>
        idx === fileIdx ? { ...f, content: nextFileContent } : f,
      );
      const rawFiles = nextFiles.map((f) => ({
        rel_path: f.rel_path,
        bytes: Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8"),
      }));
      const nextDigest = computeSkillBundleSha256(rawFiles);
      const nextBundle: SkillBundle = {
        ...bundle,
        content_sha256: nextDigest,
        files: nextFiles,
      };
      const decoded = validateAndDecodeSkillBundle(nextBundle);
      if (!decoded.ok) {
        throw gateFailed("schema_invalid", `Synthesized SkillBundle invalid: ${decoded.reason}.`, {
          target_id: targetId,
        });
      }
      const nextSections = shiftSectionsAfterReplace(
        baseAsset.sections ?? {},
        sectionKey,
        targetRelPath,
        slice,
        replacementBytes,
      );
      refreshEnclosingSectionHashes(nextSections, nextFileBuf, targetRelPath);
      return {
        kind: "skill",
        format: "skill-bundle/1",
        digest: nextDigest,
        body: nextBundle,
        sections: nextSections,
      };
    }

    throw gateFailed(
      "schema_invalid",
      `replace_text is not supported on asset kind ${baseAsset.kind} (${baseAsset.format}).`,
      { target_id: targetId },
    );
  }

  if (change.operation === "set_parameter") {
    if (baseAsset.kind !== "loop" || baseAsset.format !== "loop-config/1") {
      throw gateFailed("schema_invalid", "set_parameter requires a loop-config/1 asset.", {
        target_id: targetId,
      });
    }
    if (!isPlainRecord(baseAsset.body)) {
      throw gateFailed("schema_invalid", "Loop asset body must be a JSON object.", {
        target_id: targetId,
      });
    }
    validateParameterAgainstSchema(change.value, operationSpec?.schema, targetId);
    const paramKey = parameterKeyFromTargetId(targetId);
    const nextConfig: Record<string, unknown> = {
      ...baseAsset.body,
      [paramKey]: change.value,
    };
    const nextDigest = computeLoopAssetSha256(nextConfig);
    return {
      kind: "loop",
      format: "loop-config/1",
      digest: nextDigest,
      body: nextConfig,
    };
  }

  if (change.operation === "bind_artifact") {
    if (baseAsset.kind !== "skill" || baseAsset.format !== "skill-bundle/1") {
      throw gateFailed("schema_invalid", "bind_artifact requires a skill-bundle/1 asset.", {
        target_id: targetId,
      });
    }
    const decoded = validateAndDecodeSkillBundle(change.value);
    if (!decoded.ok) {
      throw gateFailed("schema_invalid", `Invalid SkillBundle in bind_artifact: ${decoded.reason}.`, {
        target_id: targetId,
      });
    }
    const bundle = change.value as SkillBundle;
    const skillMd = bundle.files.find((f) => f.rel_path === "SKILL.md" && f.encoding === "utf8");
    const sections = skillMd ? extractMarkdownSections(skillMd.content, "SKILL.md") : undefined;
    return {
      kind: "skill",
      format: "skill-bundle/1",
      digest: decoded.content_sha256,
      body: bundle,
      ...(sections !== undefined ? { sections } : {}),
    };
  }

  throw gateFailed("schema_invalid", `Unsupported target operation: ${String(change.operation)}.`, {
    target_id: targetId,
  });
}

/** Read the current logical value of a `targetId` from a `TargetAsset`. */
export function extractTargetValue(asset: TargetAsset, targetId: string): unknown {
  if (asset.kind === "loop" && isPlainRecord(asset.body)) {
    const key = parameterKeyFromTargetId(targetId);
    return asset.body[key];
  }
  const resolved = resolveSectionEntry(asset.sections, targetId);
  if (resolved !== null) {
    const { slice } = resolved;
    if (asset.kind === "prompt") {
      const rawText =
        typeof asset.body === "string"
          ? asset.body
          : isPlainRecord(asset.body) && typeof asset.body.content === "string"
            ? asset.body.content
            : "";
      const buf = Buffer.from(normalizeTextLf(rawText), "utf8");
      return buf.subarray(slice.start_byte, slice.end_byte).toString("utf8");
    }
    if (asset.kind === "skill" && isPlainRecord(asset.body) && Array.isArray(asset.body.files)) {
      const bundle = asset.body as unknown as SkillBundle;
      const relPath = slice.rel_path ?? "SKILL.md";
      const file = bundle.files.find((f) => f.rel_path === relPath);
      if (file && file.encoding === "utf8") {
        const buf = Buffer.from(normalizeTextLf(file.content), "utf8");
        return buf.subarray(slice.start_byte, slice.end_byte).toString("utf8");
      }
    }
  }
  return asset.body;
}
