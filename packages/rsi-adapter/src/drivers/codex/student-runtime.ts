import { realpathSync } from "node:fs";
import path from "node:path";
import { safeReadTextFile } from "../../util/safe-read.js";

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
    const resolved = realpathSync.native(home);
    const expected = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const given = process.platform === "win32" ? path.resolve(home).toLowerCase() : path.resolve(home);
    if (expected !== given && resolved !== home) return;
    const text = await safeReadTextFile(path.join(resolved, "config.toml"));
    if (text === undefined) return;
    return defaults(text);
  } catch {
    return undefined;
  }
}
