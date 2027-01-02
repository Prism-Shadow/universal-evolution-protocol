/**
 * Claude Code adapter over a temporary config directory. No claude process and no Docker:
 * list, pull, and skills pull read the documented on-disk layout.
 */
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionSnapshot } from "@prismshadow/rsi-protocol";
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

  async function fixture() {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "claude-session-")));
    dirs.push(root);
    const work = path.join(root, "work");
    const other = path.join(root, "other");
    const project = path.join(root, "projects", "selected");
    const agents = path.join(project, "main", "subagents");
    const childFile = path.join(agents, "agent-abc.jsonl");
    for (const dir of [work, other, agents]) await mkdir(dir, { recursive: true });
    const entry = {
      type: "user", sessionId: "main", cwd: work, timestamp: "2026-12-30T00:00:01.000Z",
      message: { role: "user", content: "Parent question" },
    };
    await writeFile(path.join(project, "main.jsonl"), JSON.stringify({
      ...entry, toolUseResult: { agentId: "abc" },
    }) + "\n");
    const child = { ...entry, agentId: "abc", isSidechain: true, message: { role: "user", content: "Child task" } };
    const options = {
      driver: "claude_code" as const, host: "127.0.0.1", port: 0, backgroundCapture: false,
      harnessVersion: "2.1.358", stateDir: path.join(root, "state"), claudeConfigDir: root, sourceId: "src-test",
      controlTokens: [{ token: TOKEN, scopes: CONTROL_SCOPES }],
      isolation: { docker: false, bubblewrap: false, backend: null },
    };
    const fetchPath = (url: string, endpoint: string) =>
      fetch(url + "/v1/" + endpoint, { headers: { authorization: "Bearer " + TOKEN } });
    const pull = async (url: string, id: string) => {
      const res = await fetchPath(url, "traces/" + id);
      expect(res.status).toBe(200);
      return ((await res.json()) as { snapshot: SessionSnapshot }).snapshot;
    };
    return { root, work, other, project, agents, child, childFile, options, fetchPath, pull };
  }

  it("refreshes an unchanged parent on child creation, replacement and removal without self-references", async () => {
    const { child, childFile, options, pull } = await fixture();
    const server = await startRsiAdapter(options);
    try {
      const first = await pull(server.url, "main");
      expect(first.child_sessions).toMatchObject([{ session_id: "agent-abc", readable: false }]);
      await writeFile(childFile, JSON.stringify(child) + "\n");
      const preview = await pull(server.url, "main?preview=1");
      const updated = await pull(server.url, "main");
      expect(updated.child_sessions).toEqual(preview.child_sessions);
      expect(updated.child_sessions).toMatchObject([{ session_id: "agent-abc", readable: true }]);
      expect(updated.revision).toBe(first.revision + 1);
      expect((await pull(server.url, "main")).revision).toBe(updated.revision);
      for (const id of ["agent-abc?preview=1", "agent-abc"]) {
        const snapshot = await pull(server.url, id);
        expect(snapshot.parent_session_id).toBe("main");
        expect(snapshot.child_sessions).toBeUndefined();
        expect(JSON.stringify(snapshot)).toContain("Child task");
      }
      await writeFile(childFile, JSON.stringify({ ...child, sessionId: "another-session" }) + "\n");
      const changed = await pull(server.url, "main");
      expect(changed.child_sessions).toEqual(first.child_sessions);
      expect(changed.revision).toBe(updated.revision + 1);
      await writeFile(childFile, JSON.stringify(child) + "\n");
      expect((await pull(server.url, "main")).child_sessions).toEqual(preview.child_sessions);
      await rm(childFile);
      expect((await pull(server.url, "main")).child_sessions).toEqual(first.child_sessions);
    } finally { await server.close(); }
  });

  it("keeps unrelated child files and child tasks out of the bound project's prompt list", async () => {
    const { work, other, child, childFile, agents, options, fetchPath, pull } = await fixture();
    await writeFile(childFile, JSON.stringify(child) + "\n");
    await writeFile(path.join(agents, "agent-elsewhere.jsonl"), JSON.stringify({
      ...child, cwd: other, agentId: "elsewhere",
    }) + "\n");
    const server = await startRsiAdapter({ ...options, projectRoot: work, managed: true });
    try {
      const parent = await pull(server.url, "main?preview=1");
      expect(parent.child_sessions).toMatchObject([{ session_id: "agent-abc", readable: true }]);
      expect(JSON.stringify(parent)).not.toContain("elsewhere");
      expect((await fetchPath(server.url, "traces/agent-elsewhere?preview=1")).status).toBe(404);
      const endpoint = "project/excerpts?cwd=.&range=tree&session_id=";
      expect((await fetchPath(server.url, endpoint + "agent-abc")).status).toBe(404);
      expect(await (await fetchPath(server.url, endpoint + "main")).json()).toMatchObject({
        excerpts: [{ text: "Parent question" }],
      });
      expect((await pull(server.url, "agent-abc?preview=1")).parent_session_id).toBe("main");
    } finally { await server.close(); }
  });

  it("hides opaque user events and subagent relationships with a restricted source", async () => {
    const { project, child, childFile, options, fetchPath, pull } = await fixture();
    await writeFile(childFile, JSON.stringify(child) + "\n");
    await writeFile(path.join(project, "main.jsonl"), JSON.stringify({
      ...child, type: "future-message", text: "Opaque content", toolUseResult: { agentId: "abc" },
    }) + "\n");
    const server = await startRsiAdapter({
      ...options, visibility: { ...FULL_VISIBILITY, messages: "unavailable", subagents: "unavailable" },
    });
    try {
      const parent = await pull(server.url, "main");
      expect(parent.child_sessions).toBeUndefined();
      expect(parent.visibility.raw_log).toBe("partial");
      expect(JSON.stringify(parent)).not.toMatch(/Opaque content|Child task|agent-abc/);
      expect((await fetchPath(server.url, "traces/agent-abc?preview=1")).status).toBe(404);
    } finally { await server.close(); }
  });

  it("derives skill names from permitted Claude text and tool blocks only", async () => {
    const { work, project, options, pull } = await fixture();
    const common = { sessionId: "main", cwd: work, timestamp: "2026-12-30T00:00:01.000Z" };
    await writeFile(path.join(project, "main.jsonl"), [
      { ...common, type: "user", message: { role: "user", content: "Request $prompt-sample" } },
      { ...common, type: "assistant", message: { role: "assistant", id: "a", content: [
        { type: "text", text: "Assistant prose" },
        { type: "tool_use", id: "call", name: "Read", input: { path: "skills/tool-sample/SKILL.md" } },
      ] } },
      { ...common, type: "user", message: { role: "user", content: [
        { type: "text", text: "Other prose" }, { type: "tool_result", tool_use_id: "call", content: "Read ok" },
      ] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const examine = async (policy: Partial<typeof FULL_VISIBILITY>) => {
      const server = await startRsiAdapter({ ...options, visibility: { ...FULL_VISIBILITY, ...policy } });
      try { return await pull(server.url, "main"); }
      finally { await server.close(); }
    };
    expect((await examine({})).active_skills).toEqual(["prompt-sample", "tool-sample"]);
    const tools = await examine({ messages: "unavailable" });
    expect(tools.active_skills).toEqual(["tool-sample"]);
    expect(JSON.stringify(tools)).toContain("Read ok");
    expect(JSON.stringify(tools)).not.toMatch(/Request|prompt-sample|Assistant prose|Other prose/);
    const messages = await examine({ tool_calls: "unknown" });
    expect(messages.active_skills).toEqual(["prompt-sample"]);
    expect(JSON.stringify(messages)).not.toMatch(/tool-sample|Read ok/);
    for (const skill_usage of ["unknown", "unavailable"] as const) {
      const hidden = await examine({ skill_usage });
      expect(hidden.active_skills).toBeUndefined();
      expect(hidden.skill_evidence).toBeUndefined();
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
