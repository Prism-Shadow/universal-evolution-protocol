/**
 * Claude Code eval wiring with a fake executable. A real `claude -p` inside a container
 * is not executed here.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import type { EvalBackend } from "@prismshadow/rsi-eval-cell";
import { resolveConfig } from "../src/config.js";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import { claudeDockerCommand, parseClaudeFinalOutput, parseClaudeSessionId } from "../src/drivers/claude-code/eval.js";
import { createClaudeCodeStack } from "../src/drivers/claude-code/setup.js";

const FAKE = path.resolve(import.meta.dirname, "fixtures", "eval", "fake-claude.mjs");
const SKILL = "mock-skill";
const SKILL_REL = `skills/${SKILL}/SKILL.md`;
const CRED_REL = ".credentials.json";

const dirs: string[] = [];
const dbs: AdapterDatabase[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-claude-eval-"));
  dirs.push(dir);
  return dir;
}

function skillBundle() {
  const content = "---\nname: mock-skill\ndescription: mock\n---\n\nmock-skill-marker\n";
  const bundle = {
    name: SKILL,
    kind: "skill" as const,
    content_sha256: "",
    files: [{ rel_path: "SKILL.md", encoding: "utf8" as const, content }],
  };
  bundle.content_sha256 = computeSkillBundleSha256(
    bundle.files.map((file) => ({
      rel_path: file.rel_path,
      bytes: Buffer.from(file.content, "utf8"),
    })),
  );
  return bundle;
}

function fakeBackend(): EvalBackend {
  return {
    kind: "docker",
    command: ({ work, home }) => ({
      command: process.execPath,
      args: [FAKE, work, home],
      env: {
        ...process.env,
        MOCK_CLAUDE_SKILL_REL: SKILL_REL,
        MOCK_CLAUDE_SKILL_NEEDLE: "mock-skill-marker",
        MOCK_CLAUDE_CRED_REL: CRED_REL,
        MOCK_CLAUDE_CRED_NEEDLE: "sk-mock-claude",
        MOCK_CLAUDE_SESSION: "ses_mock_claude",
      },
    }),
  };
}

describe("Claude Code eval", () => {
  it("parses print-mode JSON and builds the documented docker command", () => {
    const stdout = '{"type":"result","session_id":"ses-1","result":"hello"}\n';
    expect(parseClaudeSessionId(stdout)).toBe("ses-1");
    expect(parseClaudeFinalOutput(stdout)).toBe("hello");
    expect(parseClaudeSessionId('{"sessionId":"ses-camel"}\n')).toBe("ses-camel");
    const command = claudeDockerCommand({
      image: "example.invalid/claude-code:test",
      work: "/work",
      home: "/home",
      tmp: "/tmp",
      user: "1000:1000",
      env: {},
    });
    expect(command.command).toBe("docker");
    expect(command.args).toContain("example.invalid/claude-code:test");
    expect(command.args).toContain("CLAUDE_CONFIG_DIR=/rsi/home");
    expect(command.args).toContain("/home:/rsi/home");
    expect(command.args).toContain("/work:/work");
    expect(command.args).not.toContain("ANTHROPIC_API_KEY");
    const claudeAt = command.args.indexOf("claude");
    expect(command.args.slice(claudeAt, claudeAt + 5)).toEqual([
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
    ]);
    expect(command.args).toContain("bypassPermissions");
    expect(command.args.at(-1)).toBe("bypassPermissions");
    expect(command.args).toContain("-i");
  });

  it("places the candidate skill and credentials, then returns the fake session", async () => {
    const root = scratch();
    const stateDir = path.join(root, "state");
    const configDir = path.join(root, "claude");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, ".credentials.json"), '{"token":"sk-mock-claude"}\n', {
      mode: 0o600,
    });
    const db = openAdapterDatabase(stateDir);
    dbs.push(db);
    const config = resolveConfig({
      driver: "claude_code",
      stateDir,
      claudeConfigDir: configDir,
      sourceId: "src-claude-eval",
    });
    const { driver } = createClaudeCodeStack(config, db, {
      isolation: { docker: true, bubblewrap: false, backend: "docker" },
      evalBackend: fakeBackend(),
    });
    expect(driver.capabilities().eval.run).toBe(true);
    expect(driver.capabilities().hooks.install).toBe(true);
    const result = await driver.evalRun?.({
      case_id: "case-1",
      prompt: "--model test\nsay hello",
      candidate_skills: [skillBundle()],
    });
    expect(result).toMatchObject({
      status: "completed",
      session_id: "ses_mock_claude",
      final_output: "mock claude answer",
    });
  });

  it("keeps eval.run false when no isolated image is configured", async () => {
    const root = scratch();
    const db = openAdapterDatabase(path.join(root, "state"));
    dbs.push(db);
    const config = resolveConfig({
      driver: "claude_code",
      stateDir: path.join(root, "state"),
      claudeConfigDir: path.join(root, "claude"),
      sourceId: "src-claude-eval",
    });
    const { driver } = createClaudeCodeStack(config, db, {
      isolation: { docker: false, bubblewrap: false, backend: null },
    });
    expect(driver.capabilities().eval.run).toBe(false);
    await expect(driver.evalRun?.({ case_id: "case-1", prompt: "say hello" })).rejects.toMatchObject({
      code: "unsupported_capability",
    });
  });
});
