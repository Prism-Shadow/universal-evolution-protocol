/**
 * OpenCode eval wiring with a fake executable. A real `opencode run` inside an image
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
import { opencodeDockerCommand, parseOpenCodeFinalOutput, parseOpenCodeSessionId } from "../src/drivers/opencode/eval.js";
import { createOpenCodeStack } from "../src/drivers/opencode/setup.js";

const FAKE = path.resolve(import.meta.dirname, "fixtures", "eval", "fake-opencode.mjs");
const SKILL = "mock-skill";
const SKILL_REL = `config/opencode/skills/${SKILL}/SKILL.md`;
const CRED_REL = "data/opencode/auth.json";

const dirs: string[] = [];
const dbs: AdapterDatabase[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-opencode-eval-"));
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
        MOCK_OPENCODE_SKILL_REL: SKILL_REL,
        MOCK_OPENCODE_SKILL_NEEDLE: "mock-skill-marker",
        MOCK_OPENCODE_CRED_REL: CRED_REL,
        MOCK_OPENCODE_CRED_NEEDLE: "sk-mock-opencode",
        MOCK_OPENCODE_SESSION: "ses_mock_opencode",
      },
    }),
  };
}

describe("OpenCode eval", () => {
  it("parses sessionID from opencode run --format json and builds the standalone command", () => {
    expect(
      parseOpenCodeSessionId(
        'noise\n{"type":"text","timestamp":1,"sessionID":"ses_from_run","part":{"text":"hi"}}\n',
      ),
    ).toBe("ses_from_run");
    expect(parseOpenCodeSessionId('{"type":"error","sessionID":"","error":{"message":"no"}}\n')).toBe(
      null,
    );
    const command = opencodeDockerCommand({
      image: "opencode-cell:test",
      work: "/work",
      home: "/home",
      tmp: "/tmp",
      user: "1000:1000",
    });
    expect(command.command).toBe("docker");
    expect(command.args).toContain("opencode-cell:test");
    expect(command.args).toContain("XDG_CONFIG_HOME=/rsi/home/config");
    expect(command.args).toContain("XDG_DATA_HOME=/rsi/home/data");
    expect(command.args).toContain("/home:/rsi/home");
    expect(command.args).toContain("/work:/work");
    const at = command.args.indexOf("opencode");
    expect(command.args.slice(at)).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--format",
      "json",
      "--auto",
    ]);
  });

  it("keeps the last answer for the selected session only", () => {
    const lines = [
      '{"type":"text","sessionID":"a","part":{"text":"first"}}',
      '{"type":"text","sessionID":"a","part":{"text":"last"}}',
      '{"type":"text","sessionID":"b","part":{"text":"other"}}',
      '{"type":"tool_use","sessionID":"a","part":{"text":"ignored"}}',
      "noise",
    ].join("\n");
    expect(parseOpenCodeFinalOutput(lines, "a")).toBe("last");
    expect(parseOpenCodeFinalOutput(lines, "missing")).toBeNull();
  });

  it("places the candidate skill and auth.json, then returns the fake session", async () => {
    const root = scratch();
    const stateDir = path.join(root, "state");
    const dataDir = path.join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "auth.json"), '{"key":"sk-mock-opencode"}\n', { mode: 0o600 });
    const db = openAdapterDatabase(stateDir);
    dbs.push(db);
    const config = resolveConfig({
      driver: "opencode",
      stateDir,
      opencodeDataDir: dataDir,
      opencodeConfigDir: path.join(root, "config"),
      sourceId: "src-opencode-eval",
    });
    const { driver } = createOpenCodeStack(config, db, {
      isolation: { docker: true, bubblewrap: false, backend: "docker" },
      evalBackend: fakeBackend(),
    });
    expect(driver.capabilities().hooks).toEqual({ install: false, events: [] });
    expect(driver.capabilities().eval.run).toBe(true);
    const result = await driver.evalRun?.({
      case_id: "case-1",
      prompt: "say hello",
      candidate_skills: [skillBundle()],
    });
    expect(result).toMatchObject({ status: "completed", session_id: "ses_mock_opencode", final_output: "mock opencode answer" });
    if (result === undefined || !("workspace_diff" in result)) {
      throw new Error("expected a completed eval result");
    }
    const seen = result.workspace_diff?.output_files.find((file) => file.rel_path === "seen.txt");
    expect(seen?.content).toBe("skill=true cred=true\n");
  });

  it("keeps eval.run false when no isolated backend is probed", async () => {
    const root = scratch();
    const db = openAdapterDatabase(path.join(root, "state"));
    dbs.push(db);
    const config = resolveConfig({
      driver: "opencode",
      stateDir: path.join(root, "state"),
      opencodeDataDir: path.join(root, "data"),
      opencodeConfigDir: path.join(root, "config"),
      sourceId: "src-opencode-eval",
    });
    const { driver } = createOpenCodeStack(config, db, {
      isolation: { docker: false, bubblewrap: false, backend: null },
    });
    expect(driver.capabilities().eval.run).toBe(false);
    await expect(driver.evalRun?.({ case_id: "case-1", prompt: "say hello" })).rejects.toMatchObject({
      code: "unsupported_capability",
    });
  });
});
