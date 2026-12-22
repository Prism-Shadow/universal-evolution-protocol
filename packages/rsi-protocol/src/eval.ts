/**
 * Runtime validation of `eval.run` (PRFC-0028 §eval). The request decides what runs in an
 * isolated cell, so every path and size is checked here, before a directory or a process exists:
 * `case_id` never becomes a path, workspace files obey the Skill-bundle path rules, and candidate
 * Skills go through the real bundle validation (digest included) with duplicate names refused.
 */
import { TARGET_OPERATION_TYPES } from "./constants.js";
import { RsiError } from "./errors.js";
import {
  relPathProblem,
  SKILL_LIMITS,
  validateAndDecodeSkillBundle,
  WINDOWS_RESERVED,
} from "./skill-bundle.js";
import type {
  BindingVersion,
  CandidateBinding,
  EvalRunRequest,
  EvalSubject,
  SkillBundle,
  SkillBundleFile,
  TargetOperationType,
} from "./types.js";

export const EVAL_LIMITS = {
  /** The prompt is passed on stdin, not spliced into a shell command. */
  maxPromptBytes: 256 * 1024,
  /** Workspace files obey the same layout and size budget as a Skill bundle. */
  maxWorkspaceFiles: SKILL_LIMITS.maxFiles,
  maxWorkspaceFileBytes: SKILL_LIMITS.maxFileBytes,
  maxWorkspaceBytes: SKILL_LIMITS.maxTotalBytes,
  defaultTimeoutS: 600,
  maxTimeoutS: 1800,
} as const;

const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_OR_ABSENT = /^(?:[0-9a-f]{64}|absent)$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function invalid(reason: string, details: Record<string, unknown> = {}): RsiError {
  return new RsiError("invalid_request", reason, { phase: "eval", details });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodedBytes(content: string, encoding: "utf8" | "base64"): Buffer {
  return Buffer.from(content, encoding === "base64" ? "base64" : "utf8");
}

function validateWorkspaceFiles(value: unknown): SkillBundleFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid("workspace_files must be an array.");
  if (value.length > EVAL_LIMITS.maxWorkspaceFiles) {
    throw invalid(`workspace_files exceeds ${EVAL_LIMITS.maxWorkspaceFiles} files.`);
  }
  const seen = new Set<string>();
  const files: SkillBundleFile[] = [];
  let total = 0;
  for (const entry of value) {
    if (!isRecord(entry)) throw invalid("Each workspace file must be an object.");
    const { rel_path, encoding, content } = entry;
    if (typeof rel_path !== "string") throw invalid("workspace file rel_path must be a string.");
    const problem = relPathProblem(rel_path);
    if (problem !== null) {
      throw invalid(`workspace file path is not allowed: ${problem}.`, { rel_path });
    }
    const segments = rel_path.split("/");
    // A new workspace file must be portable to Windows, the same creation-time rule a bundle obeys.
    if (segments.some((segment) => WINDOWS_RESERVED.test(segment))) {
      throw invalid("workspace file path is not allowed: path_reserved_name.", { rel_path });
    }
    // The Skill home is a whole `skills` segment; a file named `skills` or a `foo-skills`
    // directory is fine.
    if (segments.slice(0, -1).some((segment) => segment.toLowerCase() === "skills")) {
      throw invalid("workspace files may not write into the Skill home.", { rel_path });
    }
    if (encoding !== "utf8" && encoding !== "base64") {
      throw invalid("workspace file encoding must be utf8 or base64.", { rel_path });
    }
    if (typeof content !== "string") throw invalid("workspace file content must be a string.");
    if (encoding === "base64" && (content.length % 4 !== 0 || !BASE64.test(content))) {
      throw invalid("workspace file content is not valid base64.", { rel_path });
    }
    const bytes = decodedBytes(content, encoding === "base64" ? "base64" : "utf8");
    if (bytes.length > EVAL_LIMITS.maxWorkspaceFileBytes) {
      throw invalid(`workspace file exceeds ${EVAL_LIMITS.maxWorkspaceFileBytes} bytes.`, {
        rel_path,
      });
    }
    total += bytes.length;
    if (total > EVAL_LIMITS.maxWorkspaceBytes) {
      throw invalid(`workspace files exceed ${EVAL_LIMITS.maxWorkspaceBytes} bytes total.`);
    }
    const key = rel_path.toLowerCase();
    if (seen.has(key)) throw invalid("Two workspace files share a path.", { rel_path });
    seen.add(key);
    files.push({ rel_path, encoding, content });
  }
  return files;
}

function validateCandidateSkills(value: unknown): SkillBundle[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid("candidate_skills must be an array.");
  const skills: SkillBundle[] = [];
  const names = new Set<string>();
  for (const entry of value) {
    const result = validateAndDecodeSkillBundle(entry);
    if (!result.ok) {
      throw invalid(`Candidate Skill is not a valid bundle: ${result.reason}.`);
    }
    if (names.has(result.name)) {
      throw invalid(`Two candidate Skills share the name ${JSON.stringify(result.name)}.`);
    }
    names.add(result.name);
    skills.push(entry as SkillBundle);
  }
  return skills;
}

function validateBindingVersion(value: unknown, label: string): BindingVersion {
  if (!isRecord(value)) throw invalid(`${label} must be an object.`);
  const { binding_id, digest, generation } = value;
  if (typeof binding_id !== "string" || binding_id.trim() === "") {
    throw invalid(`${label}.binding_id must be a non-empty string.`);
  }
  if (typeof digest !== "string" || !SHA256_OR_ABSENT.test(digest)) {
    throw invalid(`${label}.digest must be a 64-character lowercase hex sha256 or "absent".`);
  }
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    throw invalid(`${label}.generation must be a non-negative integer.`);
  }
  return { binding_id, digest, generation };
}

function validateEvalSubject(value: unknown): EvalSubject | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("subject must be an object.");
  if (value.scope !== undefined && (typeof value.scope !== "string" || !value.scope.trim())) {
    throw invalid("subject.scope must be a non-empty string.");
  }
  const scoped = value.scope === undefined ? {} : { scope: value.scope };
  if (value.type === "baseline") {
    if (typeof value.target_id !== "string" || value.target_id.trim() === "") {
      throw invalid("subject.target_id must be a non-empty string.");
    }
    return {
      type: "baseline",
      ...scoped,
      target_id: value.target_id,
      base: validateBindingVersion(value.base, "subject.base"),
    };
  }
  if (value.type === "candidate") {
    if (!isRecord(value.candidate)) throw invalid("subject.candidate must be an object.");
    const c = value.candidate;
    // Older clients sometimes included a redundant default scope on the candidate.
    if (c.scope !== undefined && c.scope !== (value.scope ?? "default")) {
      throw invalid("Candidate scope conflicts with subject.scope.");
    }
    if (typeof c.target_id !== "string" || c.target_id.trim() === "") {
      throw invalid("subject.candidate.target_id must be a non-empty string.");
    }
    if (typeof c.binding_id !== "string" || c.binding_id.trim() === "") {
      throw invalid("subject.candidate.binding_id must be a non-empty string.");
    }
    const base = validateBindingVersion(c.base, "subject.candidate.base");
    if (base.binding_id !== c.binding_id) {
      throw invalid("subject.candidate.base.binding_id must match subject.candidate.binding_id.");
    }
    if (!isRecord(c.change)) throw invalid("subject.candidate.change must be an object.");
    const op = c.change.operation;
    if (
      typeof op !== "string" ||
      !(TARGET_OPERATION_TYPES as readonly string[]).includes(op)
    ) {
      throw invalid("subject.candidate.change.operation is invalid.");
    }
    if (c.change.value === undefined) {
      throw invalid("subject.candidate.change.value is required.");
    }
    if (typeof c.candidate_digest !== "string" || !/^[0-9a-f]{64}$/.test(c.candidate_digest)) {
      throw invalid("subject.candidate.candidate_digest must be a 64-character hex sha256.");
    }
    const candidate: CandidateBinding = {
      target_id: c.target_id,
      binding_id: c.binding_id,
      base,
      change: {
        operation: op as TargetOperationType,
        value: c.change.value,
      },
      candidate_digest: c.candidate_digest,
    };
    return { type: "candidate", ...scoped, candidate };
  }
  throw invalid('subject.type must be "baseline" or "candidate".');
}

/** A normalized request: `timeout_s` and `async` are always present. */
export function validateEvalRunRequest(body: unknown): EvalRunRequest & {
  timeout_s: number;
  async: boolean;
} {
  if (!isRecord(body)) throw invalid("The eval.run body must be a JSON object.");
  const { case_id, prompt, timeout_s, async, run_id } = body;
  if (typeof case_id !== "string" || !CASE_ID.test(case_id)) {
    throw invalid(
      "case_id must be 1-128 characters of letters, digits, dot, dash or underscore, starting with a letter or digit.",
    );
  }
  if (run_id !== undefined && (typeof run_id !== "string" || !RUN_ID.test(run_id))) {
    throw invalid(
      "run_id must be 1-128 characters of letters, digits, dot, colon, dash or underscore, starting with a letter or digit.",
    );
  }
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw invalid("prompt must be a non-empty string.");
  }
  if (Buffer.byteLength(prompt, "utf8") > EVAL_LIMITS.maxPromptBytes) {
    throw invalid(`prompt exceeds ${EVAL_LIMITS.maxPromptBytes} bytes.`);
  }
  if (
    timeout_s !== undefined &&
    (typeof timeout_s !== "number" ||
      !Number.isInteger(timeout_s) ||
      timeout_s < 1 ||
      timeout_s > EVAL_LIMITS.maxTimeoutS)
  ) {
    throw invalid(`timeout_s must be an integer from 1 to ${EVAL_LIMITS.maxTimeoutS}.`);
  }
  if (async !== undefined && typeof async !== "boolean") {
    throw invalid("async must be a boolean.");
  }
  if (body.scope !== undefined && body.scope !== "default") {
    throw invalid("Use subject.scope for scoped evaluation.");
  }
  const subject = validateEvalSubject(body.subject);
  const skills = validateCandidateSkills(body.candidate_skills);
  if (subject !== undefined && skills.length > 0) {
    throw invalid("subject cannot be combined with non-empty candidate_skills.");
  }
  return {
    case_id,
    prompt,
    timeout_s: timeout_s ?? EVAL_LIMITS.defaultTimeoutS,
    async: async ?? false,
    workspace_files: validateWorkspaceFiles(body.workspace_files),
    candidate_skills: skills,
    ...(run_id !== undefined ? { run_id } : {}),
    ...(subject !== undefined ? { subject } : {}),
  };
}
