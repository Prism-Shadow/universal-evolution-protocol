import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  TARGETS_EXTENSION_LIMITS,
  type TargetCapabilities,
} from "@prismshadow/rsi-protocol";

export const AGENTS_ID = "context_memory:AGENTS.md";
export const OBSERVE_ONLY: TargetCapabilities = {
  observe: true,
  experiment: false,
  publish: false,
  rollback: false,
};

/** Only the literal file in a host-registered directory. Never walk parent or child trees. */
export async function readAgentsFile(root: string, scope: string) {
  try {
    if (await realpath(root) !== root) return [];
    const filename = path.join(root, "AGENTS.md");
    // Some hosts have no O_NOFOLLOW. Check the directory entry before opening
    // and match it to the descriptor before reading any bytes.
    const entry = await lstat(filename);
    const limit = TARGETS_EXTENSION_LIMITS.max_inline_asset_bytes;
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit) return [];
    const file = await open(filename,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit ||
          stat.dev !== entry.dev || stat.ino !== entry.ino) return [];
      const bytes = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
        if (bytesRead === 0) break;
        used += bytesRead;
      }
      const after = await file.stat();
      if (used !== stat.size || after.nlink !== 1 || after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return [];
      const data = bytes.subarray(0, used);
      const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
      const digest = createHash("sha256").update("rsi-agents-md-v1\0").update(data).digest("hex");
      return [{
        kind: "context_memory" as const,
        scope,
        bindingId: AGENTS_ID,
        locator: "AGENTS.md",
        asset: { kind: "context_memory" as const, format: "agents-md/1" as const, digest, body },
        targets: [{ targetId: AGENTS_ID, locator: "AGENTS.md", operations: [] }],
      }];
    } finally {
      await file.close();
    }
  } catch {
    // Missing, unreadable, invalid UTF-8 and symlinked files are deliberately undiscoverable.
    return [];
  }
}
