/**
 * User settings.json hooks keep unrelated keys and only remove this source's handler.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import { claudeHookHandler, createClaudeHooks } from "../src/drivers/claude-code/hooks.js";
import { claudeSettingsPath } from "../src/drivers/claude-code/paths.js";

const dirs: string[] = [];
const dbs: AdapterDatabase[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Claude Code settings.json hooks", () => {
  it("appends Stop and leaves the rest of user settings in place", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rsi-claude-hooks-"));
    dirs.push(root);
    const configDir = path.join(root, "claude");
    const stateDir = path.join(root, "state");
    const db = openAdapterDatabase(stateDir);
    dbs.push(db);
    const settings = claudeSettingsPath(configDir);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      settings,
      `${JSON.stringify({
        theme: "dark",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }],
        },
      })}\n`,
    );
    const hooks = createClaudeHooks({
      db,
      sourceId: "src-hooks",
      stateDir,
      configDir,
      buildHandler: (hookId) =>
        claudeHookHandler({
          nodePath: process.execPath,
          adapterPath: "/adapter.js",
          stateDir,
          hookId,
          sourceId: "src-hooks",
        }),
    });
    const original = readFileSync(settings, "utf8");
    const invalid = '{"hooks":["keep"]}';
    writeFileSync(settings, invalid);
    await expect(hooks.install({
      hook_id: "stop", event: "Stop", delivery: { mode: "local_buffer" },
    })).rejects.toMatchObject({ code: "hook_config_corrupted" });
    expect(readFileSync(settings, "utf8")).toBe(invalid);
    writeFileSync(settings, original);
    const installed = await hooks.install({
      hook_id: "stop",
      event: "Stop",
      delivery: { mode: "local_buffer" },
    });
    expect(installed.changed).toBe(true);
    expect(installed.hook.status).toBe("pending_trust");
    expect(installed.hook.trust_status).toBe("unknown");
    const doc = JSON.parse(readFileSync(settings, "utf8")) as {
      theme: string;
      hooks: { PreToolUse: unknown[]; Stop: { hooks: { command: string; args: string[] }[] }[] };
    };
    expect(doc.theme).toBe("dark");
    expect(doc.hooks.PreToolUse).toHaveLength(1);
    expect(doc.hooks.Stop[0]?.hooks[0]?.command).toBe(process.execPath);
    expect(doc.hooks.Stop[0]?.hooks[0]?.args).toContain("--hook-id");
    expect(doc.hooks.Stop[0]?.hooks[0]?.args).toContain("stop");

    const removed = await hooks.remove("stop", false);
    expect(removed.removed).toBe(true);
    const after = JSON.parse(readFileSync(settings, "utf8")) as {
      theme: string;
      hooks: { PreToolUse?: unknown[]; Stop?: unknown[] };
    };
    expect(after.theme).toBe("dark");
    expect(after.hooks.PreToolUse).toHaveLength(1);
    expect(after.hooks.Stop).toBeUndefined();
  });
});
