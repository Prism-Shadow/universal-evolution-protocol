import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase } from "../src/db.js";
import { PiDriver } from "../src/drivers/pi/driver.js";
import { normalizePiTranscript } from "../src/drivers/pi/normalize.js";
import { resolvePiTree } from "../src/drivers/pi/tree.js";
import { discoverPiSessions, isPiSessionId, readPiSession } from "../src/drivers/pi/transcript.js";
import { piStudentRuntime } from "../src/drivers/pi/settings.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-pi-"));
  dirs.push(dir);
  return dir;
}

describe("pi driver", () => {
  it("resolves the active branch and maps tool errors to fatal", () => {
    const entries = [
      { type: "session", id: "sess-1", cwd: "/tmp/work", timestamp: "2026-12-30T00:00:00.000Z" },
      { type: "message", id: "a", parentId: "sess-1", timestamp: "2026-12-30T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      { type: "message", id: "b", parentId: "a", timestamp: "2026-12-30T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { cmd: "false" } }] } },
      { type: "message", id: "c", parentId: "b", timestamp: "2026-12-30T00:00:03.000Z", message: { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "fail" }] } },
      { type: "message", id: "d", parentId: "a", timestamp: "2026-12-30T00:00:01.500Z", message: { role: "assistant", content: [{ type: "text", text: "inactive" }] } },
    ];
    const tree = resolvePiTree(entries);
    expect(tree.active.map((node) => node.id)).toEqual(["a", "b", "c"]);
    const normalized = normalizePiTranscript(entries, "sess-1", { droppedLines: 0, tornTail: false });
    const output = normalized.records.find((record) => record.type === "model_msg" && (record.payload as { type?: string }).type === "tool_call_output");
    expect((output?.payload as { status?: string }).status).toBe("fatal");
    expect(normalized.visibility.messages).toBe("partial");
  });

  it("reads settings without leaking secrets and lists/pulls a session", async () => {
    const root = scratch();
    const agentDir = path.join(root, "agent");
    mkdirSync(path.join(agentDir, "skills", "demo"), { recursive: true });
    mkdirSync(path.join(agentDir, "sessions", "--tmp-work--"), { recursive: true });
    writeFileSync(path.join(agentDir, "skills", "demo", "SKILL.md"), "---\nname: demo\n---\nDemo\n");
    writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
      defaultModel: "deepseek/deepseek-v4.1-flash",
      defaultProvider: "zenmux",
      defaultThinkingLevel: "low",
      apiKey: "sk-secret",
    }));
    const sessionId = "11111111-1111-4111-8111-111111111111";
    writeFileSync(
      path.join(agentDir, "sessions", "--tmp-work--", `2026-12-30T00-00-00-000Z_${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", id: sessionId, cwd: "/tmp/work", timestamp: "2026-12-30T00:00:00.000Z" }),
        JSON.stringify({ type: "message", id: "u1", parentId: sessionId, timestamp: "2026-12-30T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "ping" }] } }),
        JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-30T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "pong" }], usage: { input: 3, output: 1 } } }),
      ].join("\n") + "\n",
    );
    expect(await piStudentRuntime(agentDir)).toEqual({
      model_id: "deepseek/deepseek-v4.1-flash",
      provider: "zenmux",
      thinking: "low",
    });
    const stateDir = path.join(root, "state");
    const db = openAdapterDatabase(stateDir);
    const config = resolveConfig({ driver: "pi", piAgentDir: agentDir, stateDir, sourceId: "pi-local" });
    const driver = new PiDriver({ config, db });
    const listed = await driver.listTraces({});
    expect(listed.sessions.map((item) => item.session_id)).toEqual([sessionId]);
    const pulled = await driver.pullTrace({ session_id: sessionId, preview: true }, () => 1);
    expect(pulled.snapshot.records.some((record) => record.type === "model_msg")).toBe(true);
    expect(JSON.stringify(await driver.studentRuntime())).not.toMatch(/sk-secret/);
    db.close();
  });
});

function piProject() {
  const home = realpathSync.native(scratch());
  const root = path.join(home, "tree");
  const work = path.join(root, "src");
  const other = path.join(home, "tree-other");
  const agentDir = path.join(home, "agent");
  const stateDir = path.join(home, "state");
  for (const dir of [work, other, agentDir, path.join(root, ".git")]) mkdirSync(dir, { recursive: true });
  const db = openAdapterDatabase(stateDir);
  const config = resolveConfig({
    driver: "pi", stateDir, projectRoot: root, piAgentDir: agentDir, sourceId: "pi-test", managed: true,
  });
  const driver = new PiDriver({ config, db });
  const write = (name: string, cwd: string, entries: unknown[], id = "review.demo") => {
    const dir = path.join(agentDir, "sessions", name);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "2026-12-25T00-00-00-000Z_" + id + ".jsonl");
    const header = { type: "session", version: 3, id, cwd, timestamp: "2026-12-25T00:00:00.000Z" };
    writeFileSync(file, [header, ...entries].map((row) => JSON.stringify(row)).join("\n") + "\n");
    return file;
  };
  return { home, root, work, other, agentDir, db, config, driver, write };
}

const prompt = (id: string, parentId: string | null, content: string) =>
  ({ type: "message", id, parentId, message: { role: "user", content } });
const query = { session_id: "review.demo", cwd: ".", range: "tree" };

describe("Pi native session evidence", () => {
  it("derives partial skill evidence only from permitted active messages and successful reads", async () => {
    const { work, db, config, write } = piProject();
    try {
      const call = (id: string) => ({
        type: "toolCall", id, name: "read", arguments: { path: work + "/.pi/skills/" + id + "/SKILL.md" },
      });
      write("selected", work, [
        prompt("a", null, "Run $prompt-sample"),
        prompt("discarded", "a", "Run $discarded-sample"),
        { type: "message", id: "b", parentId: "a", message: {
          role: "assistant", content: [
            { type: "text", text: "Assistant prose" }, call("tool-sample"), call("failed-sample"),
          ],
        } },
        { type: "message", id: "c", parentId: "b", message: {
          role: "toolResult", toolCallId: "tool-sample", content: "Ok",
        } },
        { type: "message", id: "d", parentId: "c", message: {
          role: "toolResult", toolCallId: "failed-sample", isError: true, content: "Failure",
        } },
      ]);
      const pull = async (policy: Partial<typeof FULL_VISIBILITY>) => {
        const driver = new PiDriver({
          db, config: { ...config, visibility: { ...FULL_VISIBILITY, ...policy } },
        });
        return (await driver.pullTrace({ session_id: query.session_id, preview: true }, () => 1)).snapshot;
      };
      const full = await pull({});
      expect(full.visibility.skill_usage).toBe("partial");
      expect(full.gaps).toContainEqual({ domain: "skill_usage", reason: "heuristic_only" });
      expect(full.active_skills).toEqual(["prompt-sample", "tool-sample"]);
      expect(full.skill_evidence).toMatchObject([
        { name: "prompt-sample", method: "explicit_invocation", confidence: "heuristic" },
        { name: "tool-sample", method: "tool_read", confidence: "deterministic" },
      ]);
      const tools = await pull({ messages: "unavailable" });
      expect(tools.active_skills).toEqual(["tool-sample"]);
      expect(JSON.stringify(tools)).toContain("Ok");
      expect(JSON.stringify(tools)).not.toMatch(/prompt-sample|discarded-sample|Assistant prose/);
      const messages = await pull({ tool_calls: "unknown" });
      expect(messages.active_skills).toEqual(["prompt-sample"]);
      expect(JSON.stringify(messages)).not.toContain("tool-sample");
      for (const hidden of [
        await pull({ messages: "unknown", tool_calls: "unavailable" }),
        await pull({ skill_usage: "unavailable" }), await pull({ skill_usage: "unknown" }),
      ]) {
        expect(hidden.active_skills).toBeUndefined();
        expect(hidden.skill_evidence).toBeUndefined();
      }
    } finally { db.close(); }
  });

  it("uses append order for v3 branches in traces and excerpts even with a clock correction", async () => {
    const { work, db, config, driver, write } = piProject();
    try {
      write("selected", work, [
        { type: "model_change", id: "m", parentId: null, provider: "acme", modelId: "project-model" },
        prompt("a", "m", "Start"),
        { type: "message", id: "b", parentId: "a", message: {
          role: "assistant", content: [{ type: "text", text: "Ready" }],
          usage: { input: 7, cacheRead: 2, cacheWrite: 1, output: 2 },
        } },
        { ...prompt("c", "b", "Discarded branch"), timestamp: "2026-12-25T00:03:00.000Z" },
        { ...prompt("d", "b", "New branch"), timestamp: "2026-12-25T00:02:00.000Z" },
        { type: "message", id: "e", parentId: "d", message: {
          role: "assistant", content: "Done", usage: { input: 3, output: 1 },
        } },
      ]);
      const selected = await driver.pullTrace({ session_id: query.session_id }, () => { throw Error("preview"); });
      expect(selected.snapshot.records[0]).toMatchObject({
        type: "session_meta", payload: { model_id: "project-model", provider: "acme" },
      });
      const chat = selected.snapshot.records.filter((r) => r.type === "model_msg");
      expect(chat.map((r) => (r.payload as { text?: string }).text)).toEqual(["Start", "Ready", "New branch", "Done"]);
      const usage = selected.snapshot.records.filter((r) => (r.payload as { type?: string }).type === "token_usage");
      expect(usage).toMatchObject([
        { payload: { session: { total: 12 }, request: { total: 12 } } },
        { payload: { session: { total: 16, cache_read: 2, cache_write: 1 }, request: { total: 4 } } },
      ]);
      expect(selected.snapshot.records).toContainEqual(expect.objectContaining({
        payload: expect.objectContaining({ type: "pi_record", branch: "inactive" }),
      }));
      expect((await driver.project!.excerpts(query)).map((row) => [row.turn, row.text])).toEqual([
        [1, "Start"], [2, "New branch"],
      ]);
      await expect(driver.project!.excerpts({ ...query, range: "directory" })).rejects.toMatchObject({
        code: "session_not_found",
      });
      const restricted = new PiDriver({
        db, config: { ...config, visibility: { ...FULL_VISIBILITY, messages: "unavailable" } },
      });
      const { snapshot } = await restricted.pullTrace({ session_id: query.session_id }, () => 1);
      expect(JSON.stringify(snapshot)).not.toMatch(/Start|Discarded branch|New branch|Ready|Done/);
      expect(snapshot.visibility.raw_log).toBe("partial");
      expect(snapshot.gaps).toContainEqual(expect.objectContaining({ domain: "raw_log", reason: "not_captured" }));
      expect(db.queue.getSession(config.sourceId, query.session_id)).toBeNull();
    } finally { db.close(); }
  });

  it("keeps a dotted id inside its worktree and refuses ambiguous copies within that tree", async () => {
    const { root, work, other, agentDir, db, config, driver, write } = piProject();
    try {
      write("selected", work, [prompt("a", null, "Inside")]);
      write("other", other, [prompt("b", null, "Outside")]);
      mkdirSync(path.join(root, "nested", ".git"), { recursive: true });
      write("nested", path.join(root, "nested"), [prompt("c", null, "Subrepo")], "nested");
      for (const workspace of [".", root, "src", work]) {
        const { sessions } = await driver.listTraces({ workspace });
        expect(sessions.map((session) => session.session_id)).toEqual([query.session_id]);
      }
      for (const workspace of ["..", other, "nested"]) {
        expect((await driver.listTraces({ workspace })).sessions).toEqual([]);
      }
      expect(await discoverPiSessions(agentDir)).toMatchObject([{ sessionId: "nested" }]);
      expect((await driver.project!.catalog(query)).sessions).toMatchObject([{ session_id: query.session_id }]);
      expect((await driver.project!.excerpts(query)).map((row) => row.text)).toEqual(["Inside"]);
      expect(JSON.stringify(await driver.pullTrace({ session_id: query.session_id }, () => 1))).not.toContain("Outside");
      const hidden = new PiDriver({ db, config: { ...config, visibility: { ...FULL_VISIBILITY, raw_log: "unavailable" } } });
      expect((await hidden.listTraces({})).sessions[0]).not.toHaveProperty("workspace");
      write("ambiguous", root, [prompt("c", null, "Second")]);
      expect((await driver.listTraces({})).sessions).toEqual([]);
      await expect(driver.pullTrace({ session_id: query.session_id }, () => 1)).rejects.toMatchObject({
        code: "session_not_found",
      });
      await expect(driver.project!.excerpts(query)).rejects.toMatchObject({ code: "session_not_found" });
    } finally { db.close(); }
  });

  it("rechecks file identity and rejects broken, mixed, or linked project transcripts", async () => {
    const { root, other, agentDir, db, driver, write } = piProject();
    try {
      const file = write("selected", root, [prompt("a", null, "One")]);
      const [before] = await discoverPiSessions(agentDir);
      write("selected", root, [prompt("b", null, "Replacement")]);
      expect(await readPiSession(before!, true)).toBeNull();
      for (const invalid of [
        [prompt("b", "missing", "orphan")],
        [prompt("c", "c", "cycle")],
        [prompt("d", null, "first"), prompt("d", null, "duplicate")],
        [{ type: "session", cwd: other, id: "second" }, prompt("f", null, "mixed")],
        [{ ...prompt("g", null, "moved"), cwd: other }],
      ]) {
        write("selected", root, invalid);
        await expect(driver.project!.excerpts(query)).rejects.toMatchObject({ code: "session_not_found" });
        await expect(driver.pullTrace({ session_id: query.session_id }, () => 1)).rejects.toMatchObject({
          code: "session_not_found",
        });
      }
      linkSync(file, path.join(other, "link.jsonl"));
      expect((await driver.listTraces({})).sessions).toEqual([]);
    } finally { db.close(); }
  });

  it("recognizes safe native ids and preserves linear v1 messages without modifying their source", () => {
    expect(["x", "review.demo", "abc-2026_n", "a".repeat(128)].every(isPiSessionId)).toBe(true);
    expect([".", "..", "a/", "a.", "_b", "a".repeat(129)].some(isPiSessionId)).toBe(false);
    const entries = [
      { type: "session", version: 1, id: "demo" },
      { type: "message", message: { role: "user", content: "One" } },
      { type: "message", message: { role: "assistant", content: "Two", model: "actual", provider: "acme" } },
    ];
    const normalized = normalizePiTranscript(entries, "demo", { droppedLines: 0, tornTail: false });
    expect(normalized.records).toMatchObject([
      { payload: { model_id: "actual", provider: "acme" } },
      { payload: { text: "One" } }, { payload: { text: "Two" } },
    ]);
    expect(entries[1]).not.toHaveProperty("id");
    expect(normalized.visibility.messages).toBe("partial");
  });

  it("uses only a bound project's nearest saved trust decision and whitelists model fields", async () => {
    const { home, root, agentDir, db, driver } = piProject();
    try {
      const settings = { defaultModel: "global-model", defaultProvider: "acme", defaultThinkingLevel: "high" };
      writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
      const local = path.join(root, ".pi");
      mkdirSync(local);
      writeFileSync(path.join(local, "settings.json"), JSON.stringify({
        defaultModel: "project-model", defaultThinkingLevel: "low", auth: "fixture-confidential",
      }));
      const trust = (obj: unknown) => writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify(obj));
      const expected = { model_id: "project-model", provider: "acme", thinking: "low" };
      expect(await driver.studentRuntime()).toMatchObject({ model_id: "global-model" });
      trust({ [home]: true });
      expect(await driver.studentRuntime()).toEqual(expected);
      trust({ [home]: true, [root]: false });
      expect(await driver.studentRuntime()).toMatchObject({ model_id: "global-model" });
      trust({ [root]: "true" });
      expect(await driver.studentRuntime()).toMatchObject({ model_id: "global-model" });
      trust({ [root]: true });
      expect(await driver.studentRuntime()).toEqual(expected);
      expect(await piStudentRuntime(agentDir)).toMatchObject({ model_id: "global-model" });
      if (process.platform !== "win32") {
        const outside = path.join(home, "untrusted");
        mkdirSync(outside);
        writeFileSync(path.join(outside, "settings.json"), JSON.stringify({ defaultModel: "untrusted" }));
        rmSync(local, { recursive: true });
        symlinkSync(outside, local, "dir");
        expect(await driver.studentRuntime()).toMatchObject({ model_id: "global-model" });
      }
    } finally { db.close(); }
  });
});
