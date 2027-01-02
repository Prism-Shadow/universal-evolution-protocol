import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY, resolveConfig } from "../src/config.js";
import { openAdapterDatabase } from "../src/db.js";
import { OpenCodeDriver } from "../src/drivers/opencode/driver.js";
import { checkOpenCodeSize } from "../src/drivers/opencode/reader.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function fixture() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "rsi-opencode-evidence-")));
  const work = path.join(root, "project");
  const outside = path.join(root, "other");
  const data = path.join(root, "data");
  const dbPath = path.join(data, "opencode.db");
  for (const dir of [work, outside, data]) mkdirSync(dir);
  const state = openAdapterDatabase(path.join(root, "state"));
  const sql = new DatabaseSync(dbPath);
  cleanup.push(() => {
    sql.close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  sql.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,title TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
  `);
  function write(name: string, body: unknown) {
    const file = path.join(data, "storage", name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(body));
    return file;
  }
  function legacy(id: string, directory = work) {
    write("session/project/" + id + ".json", { id, directory, title: "legacy title" });
    write("message/" + id + "/msg_" + id + ".json", { role: "user", sessionID: id });
    return write("part/msg_" + id + "/prt.json", {
      type: "text", sessionID: id, messageID: "msg_" + id, text: "legacy user API_KEY=private-example",
    });
  }
  function session(id: string, directory = work, parent: string | null = null) {
    sql.prepare("INSERT INTO session VALUES (?, ?, ?, ?, 1, 2)").run(id, directory, "stored title", parent);
  }
  function driver(db = dbPath, visibility = FULL_VISIBILITY) {
    const config = resolveConfig({
      driver: "opencode", opencodeDataDir: data, opencodeConfigDir: data, opencodeDbPath: db,
      managed: true, projectRoot: work, sourceId: "local", visibility, stateDir: path.join(root, "state"),
    }, {});
    return new OpenCodeDriver({
      dbPath: config.opencodeDbPath, config, dataDir: data, sourceId: "local", db: state,
      skillsDir: config.opencodeSkillsDir, visibility,
    });
  }
  return { data, work, outside, dbPath, sql, write, legacy, session, driver, state };
}

const query = { cwd: ".", range: "tree" };
const missing = { code: "session_not_found" };
const read = (driver: OpenCodeDriver, session_id: string) =>
  driver.pullTrace({ session_id, preview: true }, () => { throw Error("Unexpected preview revision"); });
const excerpts = (driver: OpenCodeDriver, session_id: string) =>
  driver.project!.excerpts({ ...query, session_id });

describe("OpenCode project evidence", () => {
  it("aligns 1.x parts and leftover JSON with the project catalog and redacted excerpts", async () => {
    const { session, legacy, sql, driver, state } = fixture();
    legacy("legacy");
    session("sqlite");
    sql.exec(`
      INSERT INTO message VALUES ('msg_1','sqlite',1,'{"role":"user","model":{"providerID":"local","modelID":"demo"}}');
      INSERT INTO message VALUES ('msg_2','sqlite',2,'{"role":"assistant","finish":"tool-calls"}');
      INSERT INTO part VALUES ('prt_1','msg_1','sqlite',1,'{"type":"text","text":"human question"}');
      INSERT INTO part VALUES ('prt_2','msg_1','sqlite',2,'{"type":"text","text":"human continuation"}');
      INSERT INTO part VALUES ('prt_3','msg_1','sqlite',3,'{"type":"text","text":"harness context","synthetic":true}');
      INSERT INTO part VALUES ('prt_4','msg_2','sqlite',4,'{"type":"tool","tool":"read","id":"prt_4","callID":"native_call","state":{"status":"completed","output":"native result"}}');
    `);
    const d = driver();
    const ids = (await d.listTraces({})).sessions.map((s) => s.session_id);
    expect(ids.sort()).toEqual(["legacy", "sqlite"]);
    expect((await d.project!.catalog(query)).sessions.map((s) => s.session_id).sort()).toEqual(ids);
    expect(await excerpts(d, "sqlite")).toMatchObject([{ text: "human question\nhuman continuation" }]);
    expect(await excerpts(d, "legacy")).toMatchObject([{ text: "legacy user API_KEY=[redacted]" }]);
    const { snapshot } = await read(d, "sqlite");
    expect(snapshot.records[0]?.payload).toMatchObject({ provider: "local", model_id: "demo" });
    expect(snapshot.visibility).toMatchObject({ messages: "available", tool_calls: "available" });
    expect(snapshot.records.filter((r) => r.type === "model_msg").map((r) => r.payload)).toMatchObject([
      { type: "text", role: "user", text: "human question\nhuman continuation" },
      { type: "text", sender: "harness", text: "harness context" },
      { type: "tool_call", name: "read", tool_call_id: "native_call" },
      { type: "tool_call_output", output: "native result", status: "completed", tool_call_id: "native_call" },
    ]);
    const old = (await read(d, "legacy")).snapshot;
    expect(old.started_at_source).toBe("opencode.json");
    expect(old.raw_path).toBeUndefined();
    expect(old.visibility.raw_log).toBe("partial");
    expect(old.records).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ text: "legacy user API_KEY=private-example" }) }));
    expect(state.queue.getSession("local", "legacy")).toBeNull();
    expect(state.queue.getSession("local", "sqlite")).toBeNull();
  });

  it.each([":memory:", "explicit-empty.db"])("does not add unrelated JSON to %s", async (name) => {
    const { legacy, driver } = fixture();
    legacy("old");
    const d = driver(name);
    expect((await d.listTraces({})).sessions).toEqual([]);
    expect((await d.project!.catalog(query)).sessions).toEqual([]);
    await expect(read(d, "old")).rejects.toMatchObject(missing);
    await expect(excerpts(d, "old")).rejects.toMatchObject(missing);
  });

  it("follows only local legacy relationships and preserves each native call ID", async () => {
    const { work, outside, legacy, write, driver } = fixture();
    legacy("parent");
    legacy("child");
    legacy("foreign", outside);
    write("session/project/child.json", { id: "child", directory: work, parentID: "parent" });
    write("session/project/foreign.json", { id: "foreign", directory: outside, parentID: "parent" });
    write("message/child/msg_answer.json", { role: "assistant", sessionID: "child", time: { created: 2 } });
    write("part/msg_answer/prt_result.json", {
      id: "prt_result", sessionID: "child", messageID: "msg_answer", type: "tool",
      callID: "actual_call", tool: "read", state: { status: "completed", output: "actual result" },
    });
    const d = driver();
    expect((await read(d, "parent")).snapshot.child_sessions).toMatchObject([{ session_id: "child" }]);
    const child = (await read(d, "child")).snapshot;
    expect(child.parent_session_id).toBe("parent");
    expect(child.records.map((r) => r.payload)).toContainEqual(expect.objectContaining({
      type: "tool_call_output", output: "actual result", tool_call_id: "actual_call",
    }));
  });

  it("resolves SQLite ownership before considering JSON or returning related IDs", async () => {
    const { legacy, session, outside, work, driver } = fixture();
    legacy("collision");
    session("collision", outside);
    session("same", work, "collision");
    session("other", outside, "same");
    const d = driver();
    expect((await d.project!.catalog(query)).sessions.map((s) => s.session_id)).toEqual(["same"]);
    const listed = await d.listTraces({});
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).not.toHaveProperty("parent_session_id");
    const { snapshot } = await read(d, "same");
    expect(snapshot.parent_session_id).toBeUndefined();
    expect(snapshot.child_sessions).toEqual([]);
    await expect(read(d, "collision")).rejects.toMatchObject(missing);
    await expect(excerpts(d, "collision")).rejects.toMatchObject(missing);
  });

  it("checks ownership again if a native message path or part association changes", async () => {
    const { session, sql, work, outside, driver } = fixture();
    session("here");
    const insert = sql.prepare("INSERT INTO message VALUES ('msg','here',1,?)");
    insert.run(JSON.stringify({ role: "user", path: { cwd: work } }));
    sql.exec(`INSERT INTO part VALUES ('prt','msg','here',1,'{"type":"text","text":"here"}')`);
    const d = driver();
    expect(await excerpts(d, "here")).toMatchObject([{ text: "here" }]);
    const update = sql.prepare("UPDATE message SET data=? WHERE id='msg'");
    update.run(JSON.stringify({ role: "user", path: { cwd: outside } }));
    await expect(read(d, "here")).rejects.toMatchObject(missing);
    await expect(excerpts(d, "here")).rejects.toMatchObject(missing);
    update.run(JSON.stringify({ role: "user", path: { cwd: work } }));
    sql.exec(`UPDATE part SET data='{"type":"text","text":"other","sessionID":"unrelated"}'`);
    await expect(read(d, "here")).rejects.toMatchObject(missing);
    await expect(excerpts(d, "here")).rejects.toMatchObject(missing);
  });

  it("excludes linked, duplicate and incorrectly associated legacy records", async () => {
    const { data, outside, work, legacy, write, driver } = fixture();
    legacy("duplicate");
    write("session/other/duplicate.json", { id: "duplicate", directory: outside });
    const part = legacy("linked");
    linkSync(part, path.join(outside, "extra-link"));
    legacy("part");
    write("part/msg_part/prt.json", { type: "text", text: "misplaced", messageID: "other" });
    write("session/project/redirect.json", { id: "redirect", directory: work });
    symlinkSync(outside, path.join(data, "storage", "message", "redirect"), "junction");
    const d = driver();
    for (const id of ["linked", "duplicate", "part", "redirect"]) {
      await expect(read(d, id)).rejects.toMatchObject(missing);
      await expect(excerpts(d, id)).rejects.toMatchObject(missing);
    }
  });

  it("keeps implicit source metadata and tools out of a restricted list and snapshot", async () => {
    const { session, sql, work, driver, dbPath } = fixture();
    session("p");
    session("child", work, "p");
    sql.exec(`
      INSERT INTO message VALUES ('u','child',1,'{"role":"user","text":"private question $private-skill","skills":[{"name":"metadata-skill"}]}');
      INSERT INTO message VALUES ('a','child',2,'{"role":"assistant"}');
      INSERT INTO part VALUES ('t','a','child',2,'{"type":"tool","tool":"read","callID":"c","state":{"status":"completed","output":"private answer"}}');
    `);
    const d = driver(dbPath, {
      ...FULL_VISIBILITY, messages: "unavailable", tool_calls: "unknown", raw_log: "unavailable", subagents: "unknown",
    });
    const listed = await d.listTraces({});
    const snapshot = (await read(d, "child")).snapshot;
    for (const item of [listed.sessions.find((s) => s.session_id === "child")!, snapshot]) {
      expect(item).not.toHaveProperty("parent_session_id");
      expect(item).not.toHaveProperty("workspace");
      expect(item).not.toHaveProperty("title");
    }
    expect(JSON.stringify(snapshot)).not.toMatch(/private question|private answer|private-skill|metadata-skill/);
    const open = await read(driver(dbPath, FULL_VISIBILITY), "child");
    expect(open.snapshot.active_skills).toEqual(["metadata-skill","private-skill"]);
  });

  it("does not expose native extension bodies through a restricted domain", async () => {
    const { session, sql, driver, dbPath } = fixture();
    session("native");
    sql.exec(`
      INSERT INTO message VALUES ('m','native',1,'{"role":"assistant"}');
      INSERT INTO part VALUES ('a','m','native',2,'{"type":"extension","text":"private extension"}');
      INSERT INTO part VALUES ('b','m','native',3,'{"type":"task_begin","text":"private metadata"}');
    `);
    const d = driver(dbPath, { ...FULL_VISIBILITY, messages: "unavailable" });
    const { snapshot } = await read(d, "native");
    expect(snapshot.visibility.raw_log).toBe("partial");
    expect(JSON.stringify(snapshot)).not.toMatch(/private extension|private metadata/);
    expect(snapshot.gaps).toContainEqual(expect.objectContaining({
      domain: "raw_log", detail: { note: "restricted_native_events" },
    }));
  });

  it("never stitches a v1 body onto a v2 header with the same session ID", async () => {
    const { work, outside, session, sql, driver } = fixture();
    session("shared", outside);
    sql.exec(`
      INSERT INTO message VALUES ('foreign','shared',1,'{"role":"user","text":"different worktree"}');
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, version TEXT, title TEXT, parent_id TEXT,
        fork_session_id TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER,
        time_busy INTEGER, time_idle INTEGER, time_archived INTEGER);
    `);
    sql.prepare("INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('shared', ?, 1, 2)").run(work);
    const d = driver();
    expect(await excerpts(d, "shared")).toEqual([]);
    const { snapshot } = await read(d, "shared");
    expect(snapshot.visibility.messages).toBe("unknown");
    expect(JSON.stringify(snapshot)).not.toContain("different worktree");
  });

  it("enforces byte and row limits on the selected session", () => {
    expect(() => checkOpenCodeSize(50_000, 64 * 1024 * 1024)).not.toThrow();
    expect(() => checkOpenCodeSize(50_001, 0)).toThrow();
    expect(() => checkOpenCodeSize(1, 64 * 1024 * 1024 + 1)).toThrow();
  });
});
