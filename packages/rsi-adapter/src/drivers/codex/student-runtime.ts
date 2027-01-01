import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

// Only unambiguous top-level defaults. Never infer an active profile or read history/auth files.
function defaults(text: string) {
  const fields = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const item = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
    if (!item || item[1] === "profile" || /"""|'''/.test(line)) return;
    const key = item[1]!;
    if (!["model", "model_provider", "model_reasoning_effort"].includes(key)) continue;
    const value = /^(["'])([A-Za-z0-9][\w.:/-]{0,127})\1\s*(?:#.*)?$/.exec(item[2]!)?.[2];
    if (!value || fields.has(key) || /^(?:sk-|github_pat_|gh[pousr]_)/i.test(value)) return;
    fields.set(key, value);
  }
  const model_id = fields.get("model");
  if (!model_id || /^(?:external|default(?:-model)?|unknown|auto)$/i.test(model_id)) return;
  const provider = fields.get("model_provider");
  const thinking = fields.get("model_reasoning_effort");
  if (thinking && !/^(none|minimal|low|medium|high|xhigh)$/.test(thinking)) return;
  return { model_id, ...(provider ? { provider } : {}), ...(thinking ? { thinking } : {}) };
}

export async function codexStudentRuntime(home: string) {
  try {
    if ((await realpath(home)) !== home) return;
    const name = path.join(home, "config.toml");
    const entry = await lstat(name);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 64 * 1024) return;
    const file = await open(
      name,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev ||
        stat.ino !== entry.ino || stat.size !== entry.size) return;
      const bytes = Buffer.alloc(stat.size + 1);
      if ((await file.read(bytes)).bytesRead !== stat.size) return;
      return defaults(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size)));
    } finally {
      await file.close();
    }
  } catch {
    // Missing, unreadable or malformed defaults leave the runtime unresolved.
    return undefined;
  }
}
