import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { computeSkillBundleSha256, type ProjectCatalog, type SkillBundle, type TargetAsset } from "@prismshadow/rsi-protocol";
import { createAdapterApp, createSkillEngine, createTargetEngine, controlCredential, CONTROL_SCOPES, FULL_VISIBILITY, locateProject, openAdapterDatabase, resolveConfig } from "../src/index.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";

const clean: Array<() => void> = [];
afterEach(() => { for (const remove of clean.splice(0)) remove(); });

const markdown = (text: string) => `---\nname: demo\ndescription: Example\n---\n${text}\n`;
function fixture(messages: "available" | "unavailable" | "unknown" = "available") {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "uep-project-")));
  const root = path.join(base, "app");
  const sub = path.join(root, "src");
  const other = root + "-two";
  const home = path.join(base, "home");
  const inner = path.join(sub, "other");
  for (const dir of [root, other, inner]) mkdirSync(path.join(dir, ".git"), { recursive: true });
  function skill(dir: string, label: string) {
    const folder = path.join(dir, ".agents", "skills", "demo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), markdown(label));
    writeFileSync(path.join(folder, "script.txt"), "unchanged");
  }
  skill(root, "root");
  skill(sub, "sub");
  skill(other, "outside");
  mkdirSync(path.join(home, "sessions"), { recursive: true });
  function add(id: string, cwd?: string) {
    const lines = [
      { type: "session_meta", payload: { id, cwd } },
      { type: "response_item", payload: { role: "user", type: "message", content: [
        { type: "input_text", text: "change report API_KEY=unwanted" },
      ] } },
      { type: "response_item", payload: { role: "assistant", type: "message", content: [
        { type: "output_text", text: "tool output" },
      ] } },
    ];
    writeFileSync(path.join(home, "sessions", id + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  }
  add("root", root); add("child", sub); add("sibling", other); add("nested", inner); add("unknown");
  const config = resolveConfig({ driver: "codex", projectRoot: root, codexHome: home, stateDir: path.join(base, "state"),
    visibility: { ...FULL_VISIBILITY, messages } }, {});
  const db = openAdapterDatabase(config.stateDir);
  clean.push(() => { db.close(); rmSync(base, { recursive: true, force: true }); });
  const driver = new CodexDriver({ config, db, evalAvailable: false });
  const common = { db, driver, stateDir: config.stateDir, sourceId: config.sourceId };
  const app = createAdapterApp({
    ...common, engine: createSkillEngine({ ...common, harnessType: "codex" }),
    targets: createTargetEngine(common), connectionModes: config.connectionModes,
    accessLevel: "white_box", defaultVisibility: config.visibility,
    tokens: [controlCredential("all", CONTROL_SCOPES), controlCredential("read", ["control:read"])],
  });
  const get = (api: string, body: Record<string, string> = {}, token = "all") =>
    app.request("/v1/" + api + "?" + new URLSearchParams(body), {
      headers: { authorization: "Bearer " + token },
    });
  return { root, sub, other, get, add, db, config, project: driver.project! };
}
const here = { cwd: "src", range: "directory" };

it.each(["unavailable", "unknown"] as const)("withholds %s messages even for a preview credential", async (state) => {
  const { config, db, get, project } = fixture(state);
  const request = { ...here, session_id: "child" };
  const response = await get("project/excerpts", request);
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("change report");
  await expect(project.excerpts(request)).rejects.toMatchObject({ code: "permission_denied" });
  expect((await get("project/catalog", here)).status).toBe(200);
  expect(db.queue.getSession(config.sourceId, "child")).toBeNull();
});

it("discovers metadata and separate local targets without capturing a trace", async () => {
  const { root, sub, get, db, config } = fixture();
  expect(locateProject(sub)).toMatchObject({ root, cwd: "src" });
  const res = await get("project/catalog", here, "read");
  const catalog = await res.json() as ProjectCatalog;
  expect(catalog.sessions.map(s => s.session_id)).toEqual(["child"]);
  expect(JSON.stringify(catalog)).not.toContain("change report");
  expect(catalog.targets.map(t => t.path)).toEqual(["src/.agents/skills/demo/SKILL.md", ".agents/skills/demo/SKILL.md"]);
  expect(catalog.targets[0]!.scope).not.toBe(catalog.targets[1]!.scope);
  expect(catalog.targets[0]!.version.digest).not.toBe(catalog.targets[1]!.version.digest);
  const tree = await (await get("project/catalog", { ...here, range: "tree" })).json() as ProjectCatalog;
  expect(tree.sessions.map(s => s.session_id).sort()).toEqual(["child", "root"]);
  for (const op of ["skills", "traces", "traces/child", "evaluations/job", "hooks", "targets/skill%3Ademo"]) {
    expect((await get(op)).ok).toBe(false);
  }
  expect((await get("project/catalog", { ...here, unknown: "x" })).status).toBe(400);
  expect(db.queue.getSession(config.sourceId, "child")).toBeNull();
});

it("requires separate permission, rechecks the selected session and never stores a preview", async () => {
  const { get, add, other, config, db } = fixture();
  const query = { ...here, session_id: "child" };
  expect((await get("project/excerpts", query, "read")).status).toBe(403);
  expect((await get("project/excerpts", here)).status).toBe(400);
  const text = await (await get("project/excerpts", query)).text();
  expect(text).toContain("change report");
  expect(text).not.toMatch(/unwanted|tool output/);
  expect(db.queue.getSession(config.sourceId, "child")).toBeNull();
  appendFileSync(path.join(config.codexHome, "sessions/child.jsonl"),
    JSON.stringify({ type: "turn_context", payload: { cwd: other } }) + "\n");
  expect((await get("project/excerpts", query)).status).toBe(404);
  add("child", other);
  for (const session_id of ["child", "sibling", "unknown", "root", "nested"]) {
    expect((await get("project/excerpts", { ...query, session_id })).status).toBe(404);
  }
  for (const cwd of ["../app-two", "src/other", "src/..", "/"]) {
    expect((await get("project/catalog", { ...here, cwd })).ok).toBe(false);
  }
});

it("excludes multiply linked transcripts from both discovery and preview", async () => {
  const { config, project } = fixture();
  linkSync(path.join(config.codexHome, "sessions/child.jsonl"), path.join(config.codexHome, "copy"));
  expect((await project.catalog(here)).sessions).toEqual([]);
  await expect(project.excerpts({ ...here, session_id: "child" })).rejects.toMatchObject({ code: "session_not_found" });
});

it("never packages nested repositories or non-Skill folders, including through targets.pull", async () => {
  const { project, sub, get } = fixture();
  const t = (await project.catalog(here)).targets[0]!;
  const skills = path.join(sub, ".agents/skills");
  mkdirSync(path.join(skills, "empty"));
  writeFileSync(path.join(skills, "demo/.git"), "gitdir: ../private");
  expect((await project.catalog(here)).targets).toHaveLength(1);
  expect((await get("targets/" + encodeURIComponent(t.target_id), { scope: t.scope })).ok).toBe(false);
});

it("rejects junctions and revalidates a registered root after discovery", async () => {
  const { project, sub, other } = fixture();
  const target = (await project.catalog(here)).targets[0]!;
  const folder = path.join(sub, ".agents");
  rmSync(folder, { recursive: true });
  symlinkSync(path.join(other, ".agents"), folder, "junction");
  expect(() => project.skillsDir(target.scope)).toThrow();
  expect((await project.catalog(here)).targets).toHaveLength(1);
});

it("replaces only the chosen SKILL.md and refuses changed baselines and sibling files", async () => {
  const { project, sub, root } = fixture();
  const t = (await project.catalog(here)).targets[0]!;
  const asset = (content: string): TargetAsset => {
    const files: SkillBundle["files"] = [
      { rel_path: "SKILL.md", content: markdown("new"), encoding: "utf8" },
      { rel_path: "script.txt", content, encoding: "utf8" },
    ];
    const digest = computeSkillBundleSha256(files.map(f => ({ rel_path: f.rel_path, bytes: Buffer.from(f.content) })));
    return { kind: "skill", format: "skill-bundle/1", digest, body: { kind: "skill", name: "demo", files, content_sha256: digest } };
  };
  const replace = (value: string) => project.replace(t.scope, "demo", t.version.digest, asset(value), "push");
  await expect(replace("different")).rejects.toMatchObject({ code: "target_write_denied" });
  await replace("unchanged");
  expect(readFileSync(path.join(root, t.path), "utf8")).toBe(markdown("new"));
  expect(readFileSync(path.join(root, ".agents/skills/demo/SKILL.md"), "utf8")).toBe(markdown("root"));
  expect(readFileSync(path.join(sub, ".agents/skills/demo/script.txt"), "utf8")).toBe("unchanged");
  await expect(replace("unchanged")).rejects.toMatchObject({ code: "binding_conflict" });
});

it("isolates multi-binding multi-driver managed sources by credential across codex, claude_code, and opencode", async () => {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "uep-managed-")));
  clean.push(() => rmSync(base, { recursive: true, force: true }));

  const codexTree = path.join(base, "tree-codex");
  const claudeTree = path.join(base, "tree-claude");
  const opencodeTree = path.join(base, "tree-opencode");
  const outsideTree = path.join(base, "tree-outside");
  for (const dir of [codexTree, claudeTree, opencodeTree, outsideTree]) {
    mkdirSync(path.join(dir, ".git"), { recursive: true });
  }

  // Codex skill & sessions
  const codexHome = path.join(base, "codex-home");
  mkdirSync(path.join(codexTree, ".agents", "skills", "codex-skill"), { recursive: true });
  writeFileSync(path.join(codexTree, ".agents", "skills", "codex-skill", "SKILL.md"), markdown("codex-body"));
  mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  writeFileSync(
    path.join(codexHome, "sessions", "c-in.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { id: "c-in", cwd: codexTree } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          role: "user",
          type: "message",
          content: [{ type: "input_text", text: "codex prompt token=secret123" }],
        },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(codexHome, "sessions", "c-out.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "c-out", cwd: outsideTree } }) + "\n",
  );

  // Claude Code skill & sessions
  const claudeConfigDir = path.join(base, "claude-config");
  mkdirSync(path.join(claudeTree, ".claude", "skills", "claude-skill"), { recursive: true });
  writeFileSync(path.join(claudeTree, ".claude", "skills", "claude-skill", "SKILL.md"), markdown("claude-body"));
  const claudeProjDir = path.join(claudeConfigDir, "projects", "proj-1");
  mkdirSync(claudeProjDir, { recursive: true });
  writeFileSync(
    path.join(claudeProjDir, "cl-in.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-20T01:00:00.000Z",
        sessionId: "cl-in",
        cwd: claudeTree,
        message: { role: "user", content: "claude prompt sk-1234567890abcdef" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-20T01:00:01.000Z",
        sessionId: "cl-in",
        cwd: claudeTree,
        message: { id: "m1", role: "assistant", model: "claude", content: [{ type: "text", text: "reply" }] },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(claudeProjDir, "cl-moved.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-20T01:00:00.000Z",
        sessionId: "cl-moved",
        cwd: claudeTree,
        message: { role: "user", content: "first turn" },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-20T01:00:02.000Z",
        sessionId: "cl-moved",
        cwd: outsideTree,
        message: { role: "user", content: "moved turn" },
      }),
    ].join("\n") + "\n",
  );

  // OpenCode skill & sessions
  const opencodeDataDir = path.join(base, "opencode-data");
  const opencodeConfigDir = path.join(base, "opencode-config");
  const opencodeDbPath = path.join(opencodeDataDir, "opencode.db");
  mkdirSync(opencodeDataDir, { recursive: true });
  mkdirSync(path.join(opencodeTree, ".opencode", "skills", "oc-skill"), { recursive: true });
  writeFileSync(path.join(opencodeTree, ".opencode", "skills", "oc-skill", "SKILL.md"), markdown("oc-body"));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const ocDb = new DatabaseSync(opencodeDbPath);
  ocDb.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      directory TEXT NOT NULL,
      version TEXT NOT NULL,
      title TEXT,
      parent_id TEXT,
      fork_session_id TEXT,
      model TEXT,
      tokens_input INTEGER NOT NULL DEFAULT 0,
      tokens_output INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_busy INTEGER,
      time_idle INTEGER,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  ocDb
    .prepare(
      `INSERT INTO session_v2 (id, directory, version, title, time_created, time_updated, time_idle)
       VALUES (?, ?, '1.0.0', 'oc', 1700000000000, 1700000005000, 1700000005000)`,
    )
    .run("oc-in", opencodeTree);
  ocDb
    .prepare(
      `INSERT INTO session_v2 (id, directory, version, title, time_created, time_updated, time_idle)
       VALUES (?, ?, '1.0.0', 'oc-out', 1700000000000, 1700000005000, 1700000005000)`,
    )
    .run("oc-out", outsideTree);
  ocDb
    .prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
       VALUES ('m_oc_1', 'oc-in', 'user', 0, 1700000001000, ?)`,
    )
    .run(JSON.stringify({ text: "opencode user turn password=hidden" }));
  ocDb.close();

  const bindingsFile = path.join(base, "bindings.json");
  writeFileSync(
    bindingsFile,
    JSON.stringify({
      version: 1,
      bindings: [
        {
          source_id: "codex:tree:000000000000000000000001",
          driver: "codex",
          project_root: codexTree,
          codex_home: codexHome,
          control_token: "tok-codex",
          control_scopes: ["control:read", "project:preview", "targets:write"],
        },
        {
          source_id: "claude_code:tree:000000000000000000000002",
          driver: "claude_code",
          project_root: claudeTree,
          claude_config_dir: claudeConfigDir,
          control_token: "tok-claude",
          control_scopes: ["control:read", "project:preview", "targets:write"],
        },
        {
          source_id: "opencode:tree:000000000000000000000003",
          driver: "opencode",
          project_root: opencodeTree,
          opencode_data_dir: opencodeDataDir,
          opencode_config_dir: opencodeConfigDir,
          opencode_db_path: opencodeDbPath,
          control_tokens: [
            { token: "tok-opencode", scopes: ["control:read", "project:preview", "targets:write"] },
            { token: "tok-opencode-preview-only", scopes: ["project:preview"] },
          ],
        },
      ],
    }),
    { mode: 0o600 },
  );

  const { startRsiAdapter } = await import("../src/server.js");
  const started = await startRsiAdapter({
    host: "127.0.0.1",
    port: 0,
    stateDir: path.join(base, "state"),
    managed: true,
    bindingsFile,
    isolation: { docker: false, bubblewrap: false, backend: null },
  });
  clean.push(() => {
    void started.close();
  });

  const req = (route: string, token: string) =>
    fetch(`${started.url}/v1/${route}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  // 1. /v1/info per-credential isolation & workbench_preview extension
  const codexInfo = (await (await req("info", "tok-codex")).json()) as {
    source_id: string;
    harness_type: string;
    extensions: { workbench_preview?: boolean; project?: { worktree_id: string } };
  };
  expect(codexInfo.source_id).toBe("codex:tree:000000000000000000000001");
  expect(codexInfo.harness_type).toBe("codex");
  expect(codexInfo.extensions.workbench_preview).toBe(true);
  expect(codexInfo.extensions.project?.worktree_id).toBe(locateProject(codexTree).worktreeId);

  const claudeInfo = (await (await req("info", "tok-claude")).json()) as typeof codexInfo;
  expect(claudeInfo.source_id).toBe("claude_code:tree:000000000000000000000002");
  expect(claudeInfo.harness_type).toBe("claude_code");
  expect(claudeInfo.extensions.workbench_preview).toBe(true);
  expect(claudeInfo.extensions.project?.worktree_id).toBe(locateProject(claudeTree).worktreeId);

  const ocInfo = (await (await req("info", "tok-opencode")).json()) as typeof codexInfo;
  expect(ocInfo.source_id).toBe("opencode:tree:000000000000000000000003");
  expect(ocInfo.harness_type).toBe("opencode");
  expect(ocInfo.extensions.workbench_preview).toBe(true);
  expect(ocInfo.extensions.project?.worktree_id).toBe(locateProject(opencodeTree).worktreeId);

  const registry = JSON.parse(readFileSync(bindingsFile, "utf8"));
  writeFileSync(bindingsFile, JSON.stringify(registry) + "\n");
  expect((await req("info", "tok-codex")).status).toBe(200);
  registry.bindings.push({ ...registry.bindings[0], source_id: "codex:other:000000000000000000000004",
    control_token: "tok-other" });
  writeFileSync(bindingsFile, JSON.stringify(registry));
  expect((await req("info", "tok-other")).status).toBe(200);
  registry.bindings.pop();
  writeFileSync(bindingsFile, JSON.stringify(registry));
  expect((await req("info", "tok-other")).status).toBe(401);

  // 2. Catalog, excerpts, traces list, and preview=1 across all three drivers with worktree filtering
  const codexCatalog = (await (await req("project/catalog?cwd=.&range=tree", "tok-codex")).json()) as ProjectCatalog;
  expect(codexCatalog.sessions.map((s) => s.session_id)).toEqual(["c-in"]);
  expect(codexCatalog.targets.map((t) => t.path)).toEqual([".agents/skills/codex-skill/SKILL.md"]);

  const claudeCatalog = (await (await req("project/catalog?cwd=.&range=tree", "tok-claude")).json()) as ProjectCatalog;
  expect(claudeCatalog.targets.map((t) => t.path)).toEqual([".claude/skills/claude-skill/SKILL.md"]);
  const claudeExcerptsRes = await req("project/excerpts?cwd=.&range=tree&session_id=cl-in", "tok-claude");
  expect(claudeExcerptsRes.status).toBe(200);
  const claudeExcerptsText = await claudeExcerptsRes.text();
  expect(claudeExcerptsText).toContain("claude prompt");
  expect(claudeExcerptsText).not.toContain("sk-1234567890abcdef");
  // Moved session is rejected on preview and pullTrace?preview=1
  expect((await req("project/excerpts?cwd=.&range=tree&session_id=cl-moved", "tok-claude")).status).toBe(404);
  expect((await req("traces/cl-moved?preview=1", "tok-claude")).status).toBe(404);

  const ocCatalog = (await (await req("project/catalog?cwd=.&range=tree", "tok-opencode")).json()) as ProjectCatalog;
  expect(ocCatalog.sessions.map((s) => s.session_id)).toEqual(["oc-in"]);
  expect(ocCatalog.targets.map((t) => t.path)).toEqual([".opencode/skills/oc-skill/SKILL.md"]);
  const ocExcerptsText = await (await req("project/excerpts?cwd=.&range=tree&session_id=oc-in", "tok-opencode")).text();
  expect(ocExcerptsText).toContain("opencode user turn");
  expect(ocExcerptsText).not.toContain("hidden");

  // 3. Whole-session non-persistent preview GET /v1/traces/:id?preview=1
  // Requires control:read (project:preview alone is rejected with 403)
  expect((await req("traces/oc-in?preview=1", "tok-opencode-preview-only")).status).toBe(403);
  expect((await req("traces/oc-out?preview=1", "tok-opencode")).status).toBe(404);
  expect((await req("traces/c-out?preview=1", "tok-codex")).status).toBe(404);
  // Cross-credential isolation: tok-codex cannot preview claude or opencode sessions
  expect((await req("traces/cl-in?preview=1", "tok-codex")).status).toBe(404);
  expect((await req("targets?scope=" + encodeURIComponent(claudeCatalog.targets[0]!.scope), "tok-codex")).status).toBe(400);

  for (const [sid, tok] of [
    ["c-in", "tok-codex"],
    ["cl-in", "tok-claude"],
    ["oc-in", "tok-opencode"],
  ] as const) {
    const previewRes = await req(`traces/${sid}?preview=1`, tok);
    expect(previewRes.status).toBe(200);
    const body = (await previewRes.json()) as { snapshot: { session_id: string; revision: number } };
    expect(body.snapshot.session_id).toBe(sid);
    expect(body.snapshot.revision).toBe(1);
  }

  // Verify zero persistence side-effects in state.db for all bound sources
  for (const summary of started.listBindings()) {
    const checkDb = openAdapterDatabase(summary.stateDir);
    try {
      expect(checkDb.queue.getSession(summary.sourceId, "c-in")).toBeNull();
      expect(checkDb.queue.getSession(summary.sourceId, "cl-in")).toBeNull();
      expect(checkDb.queue.getSession(summary.sourceId, "oc-in")).toBeNull();
    } finally {
      checkDb.close();
    }
  }
  await started.close();
});

it('separates profiles and projects without reusing an Agent identity or a duplicated source key', () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'uep-identities-')));
  clean.push(() => rmSync(root, {recursive:true,force:true}));
  const inputs = ['a','b','c'].map((token,i) => ({ driver:'codex' as const, projectRoot: root,
    projectId:i===2 ? 'other' : 'same', codexHome:path.join(root,i===1?'second':'first'),
    agentId:'authorized',controlToken:token }));
  const options = { managed:true, host:'127.0.0.1', stateDir:path.join(root,'adapter') };
  const config = resolveConfig({...options,bindings:inputs}, {});
  expect(new Set(config.bindings!.map(item=>item.sourceId)).size).toBe(3);
  expect(new Set(config.bindings!.map(item=>item.stateDir)).size).toBe(3);
  expect(config.bindings!.every(item=>item.coordinatorDir===options.stateDir)).toBe(true);
  expect(config.bindings!.every(item=>item.agentId==='authorized')).toBe(true);
  expect(()=>resolveConfig({...options,bindings:inputs.map(item=>({...item,sourceId:'duplicate'}))},{})).toThrow(/Duplicate source/);
  expect(()=>resolveConfig({...options,bindings:inputs.map(item=>({...item,controlToken:'shared'}))},{})).toThrow(/multiple sources/);
});

it('gives primary project-root adapters distinct source ids for different worktrees', () => {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'uep-source-')));
  clean.push(() => rmSync(base, {recursive:true,force:true}));
  const home = path.join(base, 'home');
  const first = path.join(base, 'one');
  const second = path.join(base, 'two');
  mkdirSync(home, {recursive:true});
  mkdirSync(path.join(first, '.git'), {recursive:true});
  mkdirSync(path.join(second, '.git'), {recursive:true});
  const left = resolveConfig({ driver:'codex', projectRoot:first, codexHome:home, stateDir:path.join(base,'state-one') }, {});
  const right = resolveConfig({ driver:'codex', projectRoot:second, codexHome:home, stateDir:path.join(base,'state-two') }, {});
  expect(left.sourceId).not.toBe(right.sourceId);
});

it("lists a project Skill only under the directory that actually contains it", async () => {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "uep-skill-root-")));
  const root = path.join(base, "app");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(path.join(root, ".claude", "skills"), { recursive: true });
  mkdirSync(path.join(root, ".agents", "skills", "demo"), { recursive: true });
  writeFileSync(path.join(root, ".agents", "skills", "demo", "SKILL.md"), markdown("real"));
  const config = resolveConfig({
    driver: "claude_code", projectRoot: root, claudeConfigDir: path.join(base, "claude"),
    stateDir: path.join(base, "state"),
  }, {});
  const db = openAdapterDatabase(config.stateDir);
  clean.push(() => { db.close(); rmSync(base, { recursive: true, force: true }); });
  const { ClaudeCodeDriver } = await import("../src/drivers/claude-code/driver.js");
  const driver = new ClaudeCodeDriver({ config, db, evalAvailable: false });
  const catalog = await driver.project!.catalog({ cwd: ".", range: "directory" });
  expect(catalog.targets.map((item) => item.path)).toEqual([".agents/skills/demo/SKILL.md"]);
});
