/**
 * Claude Code adapter over a temporary config directory. No claude process and no Docker:
 * list, pull, and skills pull read the documented on-disk layout.
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_SCOPES, FULL_VISIBILITY } from "../src/config.js";
import { claudeProjectDirName } from "../src/drivers/claude-code/paths.js";
import { startRsiAdapter } from "../src/server.js";

const SESSION = "ses-mock-hello";
const OTHER = "ses-mock-other";
const TOKEN = "mock-token";
const WORKSPACE = "/tmp/mock-work";

describe("Claude Code mock HTTP pull", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("refreshes same-size edits and respects visibility changes across restarts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "claude-cache-"));
    dirs.push(root);
    const project = path.join(root, "projects", "mock");
    await mkdir(project, { recursive: true });
    const file = path.join(project, SESSION + ".jsonl");
    await writeFile(file, sessionLines());
    const options = {
      driver: "claude_code" as const, host: "127.0.0.1", port: 0,
      stateDir: path.join(root, "state"), claudeConfigDir: root, sourceId: "src-cache",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
      isolation: { docker: false, bubblewrap: false, backend: null },
    };
    const pull = async (url: string) => {
      const res = await fetch(`${url}/v1/traces/${SESSION}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    const first = await startRsiAdapter(options);
    try {
      expect(await pull(first.url)).toContain("mock-target-hello");
      await writeFile(file, sessionLines().replace("mock-target-hello", "mock-target-world"));
      await utimes(file, new Date(0), new Date(0));
      expect(await pull(first.url)).toContain("mock-target-world");
    } finally {
      await first.close();
    }
    const second = await startRsiAdapter({
      ...options, visibility: { ...FULL_VISIBILITY, messages: "unavailable", raw_log: "unavailable" },
    });
    try {
      const body = await pull(second.url);
      expect(body).not.toContain("mock-target-world");
      expect(body).not.toContain("future-widget");
      expect(JSON.parse(body).snapshot.visibility.messages).toBe("unavailable");
    } finally {
      await second.close();
    }
  });

  it("returns the mock session, the known string, and the mock skill", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rsi-claude-http-"));
    dirs.push(root);
    const configDir = path.join(root, "claude");
    const stateDir = path.join(root, "state");
    const project = claudeProjectDirName(WORKSPACE);
    expect(project).toBe(path.resolve(WORKSPACE).replace(/[^A-Za-z0-9]/g, "-"));
    const projectDir = path.join(configDir, "projects", project!);
    const skillDir = path.join(configDir, "skills", "mock-skill");
    await mkdir(projectDir, { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: mock-skill\ndescription: mock skill\n---\n\nmock-skill-marker\n",
    );

    const sessionFile = path.join(projectDir, `${SESSION}.jsonl`);
    const otherFile = path.join(projectDir, `${OTHER}.jsonl`);
    await writeFile(sessionFile, sessionLines());
    await writeFile(
      otherFile,
      `${JSON.stringify({
        type: "user",
        timestamp: "2026-12-15T00:00:00.000Z",
        sessionId: OTHER,
        cwd: WORKSPACE,
        message: { role: "user", content: "other-session" },
      })}\n`,
    );
    const newer = new Date("2026-12-15T02:00:00.000Z");
    const older = new Date("2026-12-15T00:30:00.000Z");
    await utimes(sessionFile, newer, newer);
    await utimes(otherFile, older, older);

    const started = await startRsiAdapter({
      driver: "claude_code",
      host: "127.0.0.1",
      port: 0,
      stateDir,
      claudeConfigDir: configDir,
      agentId: "mock_agent",
      sourceId: "src-mock",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
      isolation: { docker: false, bubblewrap: false, backend: null },
    });
    try {
      const headers = {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      };
      const info = await fetch(`${started.url}/v1/info`, { headers });
      expect(info.status).toBe(200);
      const infoBody = (await info.json()) as {
        harness_type: string;
        capabilities: { eval: { run: boolean }; hooks: { install: boolean } };
      };
      expect(infoBody.harness_type).toBe("claude_code");
      expect(infoBody.capabilities.hooks.install).toBe(true);
      expect(infoBody.capabilities.eval.run).toBe(false);

      const listed = await fetch(`${started.url}/v1/traces?page=1&page_size=50`, { headers });
      expect(listed.status).toBe(200);
      const listBody = (await listed.json()) as { sessions: { session_id: string }[] };
      expect(listBody.sessions.map((item) => item.session_id)).toEqual([SESSION, OTHER]);

      const page = await fetch(`${started.url}/v1/traces?page=2&page_size=1`, { headers });
      expect(await page.json()).toMatchObject({ sessions: [{ session_id: OTHER }], has_more: false });

      const pulled = await fetch(`${started.url}/v1/traces/${encodeURIComponent(SESSION)}`, { headers });
      expect(pulled.status).toBe(200);
      const pullBody = (await pulled.json()) as {
        snapshot: {
          session_id: string;
          records: { type?: string; payload?: Record<string, unknown> }[];
        };
      };
      expect(pullBody.snapshot.session_id).toBe(SESSION);
      const texts = pullBody.snapshot.records.map((record) => record.payload?.text);
      expect(texts).toContain("mock-target-hello");
      expect(
        pullBody.snapshot.records.some(
          (record) => record.payload?.type === "tool_call" && record.payload.name === "Read",
        ),
      ).toBe(true);
      expect(
        pullBody.snapshot.records.some(
          (record) =>
            record.payload?.type === "tool_call_output" && record.payload.output === "file body",
        ),
      ).toBe(true);
      expect(
        pullBody.snapshot.records.some((record) => {
          const request = record.payload?.request as { output?: number } | undefined;
          return record.payload?.type === "token_usage" && request?.output === 5;
        }),
      ).toBe(true);
      expect(
        pullBody.snapshot.records.some(
          (record) =>
            record.payload?.type === "claude_code_record" &&
            record.payload.claude_type === "future-widget",
        ),
      ).toBe(true);

      const empty = await fetch(`${started.url}/v1/skills?names=`, { headers });
      expect(await empty.json()).toMatchObject({ skills: [] });

      const skills = await fetch(`${started.url}/v1/skills?names=mock-skill`, { headers });
      expect(skills.status).toBe(200);
      const skillsBody = (await skills.json()) as {
        skills: { name: string; files: { rel_path: string; content: string }[] }[];
      };
      expect(skillsBody.skills.map((skill) => skill.name)).toEqual(["mock-skill"]);
      expect(
        skillsBody.skills[0]?.files.find((file) => file.rel_path === "SKILL.md")?.content,
      ).toContain("mock-skill-marker");
    } finally {
      await started.close();
    }
  });
});

function sessionLines(): string {
  const lines = [
    {
      type: "user",
      timestamp: "2026-12-15T01:00:00.000Z",
      sessionId: SESSION,
      cwd: WORKSPACE,
      version: "2.1.0",
      message: { role: "user", content: "please say mock-target-hello" },
    },
    {
      type: "assistant",
      timestamp: "2026-12-15T01:00:01.000Z",
      sessionId: SESSION,
      cwd: WORKSPACE,
      version: "2.1.0",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "claude-test",
        content: [
          { type: "text", text: "mock-target-hello" },
          { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.txt" } },
        ],
        usage: {
          input_tokens: 3,
          output_tokens: 5,
          cache_read_input_tokens: 1,
          cache_creation_input_tokens: 2,
        },
      },
    },
    {
      type: "user",
      timestamp: "2026-12-15T01:00:02.000Z",
      sessionId: SESSION,
      cwd: WORKSPACE,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file body", is_error: false }],
      },
    },
    {
      type: "future-widget",
      timestamp: "2026-12-15T01:00:03.000Z",
      sessionId: SESSION,
      widget: "kept",
    },
  ];
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}
