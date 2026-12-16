/**
 * Penguin eval wiring with a fake executable. A real `penguin run` inside the official
 * image is not executed here.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import type { EvalBackend } from "@prismshadow/rsi-eval-cell";
import { resolveConfig } from "../src/config.js";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import {
  parsePenguinSessionId,
  penguinDockerCommand,
} from "../src/drivers/penguin/eval.js";
import { createPenguinStack } from "../src/drivers/penguin/setup.js";

const FAKE = path.resolve(import.meta.dirname, "fixtures", "eval", "fake-penguin.mjs");
const PROJECT = "mock_project";
const AGENT = "mock_agent";
const SKILL = "mock-skill";
const SKILL_REL = `projects/${PROJECT}/agents/${AGENT}/agent_state/skills/${SKILL}/SKILL.md`;
const CRED_REL = `projects/${PROJECT}/.project_config.toml`;

const dirs: string[] = [];
const dbs: AdapterDatabase[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-penguin-eval-"));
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
        MOCK_PENGUIN_SKILL_REL: SKILL_REL,
        MOCK_PENGUIN_SKILL_NEEDLE: "mock-skill-marker",
        MOCK_PENGUIN_CRED_REL: CRED_REL,
        MOCK_PENGUIN_CRED_NEEDLE: "sk-mock-penguin",
        MOCK_PENGUIN_SESSION: "ses_mock_penguin",
      },
    }),
  };
}

describe("Penguin eval", () => {
  it("parses penguin run --json and builds the documented docker command", () => {
    expect(parsePenguinSessionId('noise\n{"sessionId":"ses-1","status":"completed","text":"hi"}\n')).toBe(
      "ses-1",
    );
    const command = penguinDockerCommand({
      work: "/work",
      home: "/home",
      tmp: "/tmp",
      prompt: "grade this",
      projectId: PROJECT,
      agentId: AGENT,
      user: "1000:1000",
    });
    expect(command.command).toBe("docker");
    expect(command.args).toContain("hiyouga/penguinharness:latest");
    expect(command.args).toContain("PENGUIN_HOME=/data");
    expect(command.args).toContain("/home:/data");
    expect(command.args).toContain("/work:/work");
    const penguinAt = command.args.indexOf("penguin");
    expect(command.args.slice(penguinAt, penguinAt + 3)).toEqual(["penguin", "run", "--json"]);
    expect(command.args).toContain("--approve");
    expect(command.args).toContain("allow-all");
    expect(command.args).toContain("--workspace");
    expect(command.args).toContain("/work");
    expect(command.args).toContain("--project-id");
    expect(command.args).toContain(PROJECT);
    expect(command.args).toContain("--agent-id");
    expect(command.args).toContain(AGENT);
    expect(command.args).toContain("-m");
    expect(command.args.at(-1)).toBe("grade this");
  });

  it("places the candidate skill and project credential, then returns the fake session", async () => {
    const root = scratch();
    const stateDir = path.join(root, "state");
    const dataDir = path.join(root, "data");
    mkdirSync(path.join(dataDir, "projects", PROJECT), { recursive: true });
    writeFileSync(
      path.join(dataDir, "projects", PROJECT, ".project_config.toml"),
      'api_key = "sk-mock-penguin"\n',
      { mode: 0o600 },
    );
    const db = openAdapterDatabase(stateDir);
    dbs.push(db);
    const config = resolveConfig({
      driver: "penguin",
      stateDir,
      penguinDataDir: dataDir,
      projectId: PROJECT,
      agentId: AGENT,
      sourceId: "src-penguin-eval",
    });
    const { driver } = createPenguinStack(config, db, {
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
    expect(result).toMatchObject({ status: "completed", session_id: "ses_mock_penguin" });
    if (result === undefined || !("workspace_diff" in result)) {
      throw new Error("expected a completed eval result");
    }
    const seen = result.workspace_diff?.output_files.find((file) => file.rel_path === "seen.txt");
    expect(seen?.content).toBe("skill=true cred=true\n");
  });

  it("keeps eval.run false and answers unsupported when no isolated backend is probed", async () => {
    const root = scratch();
    const db = openAdapterDatabase(path.join(root, "state"));
    dbs.push(db);
    const config = resolveConfig({
      driver: "penguin",
      stateDir: path.join(root, "state"),
      penguinDataDir: path.join(root, "data"),
      projectId: PROJECT,
      agentId: AGENT,
      sourceId: "src-penguin-eval",
    });
    const { driver } = createPenguinStack(config, db, {
      isolation: { docker: false, bubblewrap: false, backend: null },
    });
    expect(driver.capabilities().eval.run).toBe(false);
    await expect(
      driver.evalRun?.({ case_id: "case-1", prompt: "say hello" }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });
});
