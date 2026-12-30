import {
  computeSkillBundleSha256,
  RsiError,
  validateAndDecodeSkillBundle,
  type SkillBundle,
} from "@prismshadow/rsi-protocol";

export function buildValidatedSkillBundle(
  skillName: string,
  rawFiles: unknown,
  baseBundle: SkillBundle | null,
): SkillBundle {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new RsiError("skill_invalid_format", "No Skill files were provided.", {
      phase: "push",
    });
  }
  const files = rawFiles.map((entry) => {
    const file = (typeof entry === "object" && entry !== null ? entry : {}) as {
      rel_path?: unknown;
      content?: unknown;
      encoding?: unknown;
    };
    if (typeof file.rel_path !== "string" || typeof file.content !== "string") {
      throw new RsiError("skill_invalid_format", "Invalid Skill file.", {
        phase: "push",
      });
    }
    const encoding: "utf8" | "base64" = file.encoding === "base64" ? "base64" : "utf8";
    return { rel_path: file.rel_path, content: file.content, encoding };
  });
  const content_sha256 = computeSkillBundleSha256(
    files.map((file) => ({
      rel_path: file.rel_path,
      bytes: Buffer.from(file.content, file.encoding),
    })),
  );
  const skillBundle: SkillBundle = {
    name: skillName,
    kind: "skill",
    content_sha256,
    files,
  };
  const decoded = validateAndDecodeSkillBundle(skillBundle);
  if (!decoded.ok) {
    throw new RsiError(
      "skill_invalid_format",
      `The proposed Skill bundle is invalid: ${decoded.reason}.`,
      { phase: "push" },
    );
  }
  if (content_sha256 === baseBundle?.content_sha256) {
    throw new RsiError("skill_invalid_format", "The proposed Skill is unchanged.", { phase: "push", details: { reason: "unchanged_skill" } });
  }
  return skillBundle;
}
