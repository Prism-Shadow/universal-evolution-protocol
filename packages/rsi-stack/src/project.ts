import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { locateProject } from "@prismshadow/rsi-adapter";
import { importBenchmarkDir } from "./benchmark-import.js";
import { realEffects, rsiStatus, rsiUp, type LocalRsiHandoff, type RsiStackEffects, type RsiUpOptions } from "./stack.js";

type ProjectOptions = Pick<RsiUpOptions, "adapterBin" | "serverBin"> & {
  cwd: string;
  action: string;
  input?: Record<string, unknown>;
  benchmarkDir?: string;
  penguin?: boolean;
};

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close();
      if (!addr || typeof addr === "string") reject(new Error("No local TCP port."));
      else resolve(addr.port);
    });
  });
}

/** The SQLite lock is released by the OS even if a launcher crashes during startup. */
async function locked<T>(dir: string, fx: RsiStackEffects, work: () => Promise<T>) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path.join(dir, "launcher.db"));
  try {
    const deadline = Date.now() + 40_000;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() > deadline) throw error;
        await fx.sleep(80);
      }
    }
    return await work();
  } finally {
    db.close();
  }
}

const actions = new Set(["open", "catalog", "preview", "plan", "start", "show", "pause", "resume", "cancel",
  "review", "apply", "rollback", "stop", "status", "import", "draft"]);
const offline = { online: false, detail: "Open the local project first." };

/** Both the standalone Skill and host integration use this entry point. */
export async function runProjectCommand(options: ProjectOptions, fx = realEffects): Promise<unknown> {
  const { cwd, action, input = {} } = options;
  if (options.penguin && action !== "open") throw new Error("--penguin requires project open.");
  if (!actions.has(action)) throw new Error("Unknown UEP project action.");
  if (action === "import" && !options.benchmarkDir?.trim()) throw new Error("Specify the local benchmark directory with --dir.");
  if (["show", "pause", "resume", "cancel", "review", "apply", "rollback"].includes(action) &&
      (typeof input.exp_id !== "string" || !/^exp_p_[a-f0-9]{64}$/.test(input.exp_id))) {
    throw new Error("Provide a project experiment ID on stdin.");
  }
  if (["plan", "draft", "start"].includes(action) &&
      (typeof input.scope !== "string" || typeof input.target_id !== "string")) {
    throw new Error("Select a project target and scope first.");
  }
  function unavailable() {
    if (["status", "show", "stop"].includes(action)) return offline;
    throw new Error("Project action was not performed. Reopen the local project and check its status.");
  }
  const project = locateProject(cwd);
  const home = fx.homedir();
  const codex = path.resolve(fx.env.CODEX_HOME || path.join(home, ".codex"));
  const codexHome = existsSync(codex) ? realpathSync.native(codex) : codex;
  const identity = fx.platform === "win32" ? codexHome.toLowerCase() : codexHome;
  const sourceId = "codex-" + createHash("sha256").update(identity).digest("hex").slice(0, 24);
  const dir = path.join(home, ".penguin", "rsi-projects", project.worktreeId, sourceId);
  const start = ["open", "catalog", "plan", "import", "resume"].includes(action);
  if (!start && !existsSync(dir)) return unavailable();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== "win32" &&
      (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0))) {
    throw new Error("The private UEP project state directory must be owned by the current user.");
  }
  const session = await locked(dir, fx, async () => {
    const file = path.join(dir, "instance.json");
    const saved = await fx.readTextFile(file);
    if (!saved && !start) return null;
    const instance: { id: string; server: number; adapter: number } = saved ? JSON.parse(saved)
      : { id: randomUUID(), server: await freePort(), adapter: await freePort() };
    if (!saved) {
      while (instance.server === instance.adapter) instance.adapter = await freePort();
      await fx.writeFileAtomic(file, JSON.stringify(instance));
    }
    if (!/^[a-f0-9-]{36}$/.test(instance.id) || instance.server === instance.adapter ||
        [instance.server, instance.adapter].some(p => !Number.isInteger(p) || p < 1 || p > 65535)) {
      throw new Error("Invalid local project registry.");
    }
    // Reading or stopping a verified instance must work from a shell without the original model profile.
    const needsAdapter = !["stop", "show", "review", "status", "pause", "cancel"].includes(action);
    const env: NodeJS.ProcessEnv = needsAdapter ? { ...fx.env } : {};
    for (const key of ["RSI_ADMIN_TOKEN", "RSI_MASTER_KEY", "RSI_ADAPTER_PROFILE", "RSI_CONTROL_TOKEN",
      "RSI_INGEST_TOKEN", "PENGUIN_RSI_HANDOFF_FILE", "RSI_SERVER_HOME", "RSI_ADAPTER_HOME",
      "RSI_ADAPTER_TRUSTED_PROOF_KEYS", "RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS",
      "RSI_ADAPTER_TRUSTED_PROOF_KEYS_FILE", "RSI_ADAPTER_TRUSTED_PUBLISHER_KEYS_FILE"]) delete env[key];
    Object.assign(env, {
      RSI_LOCAL_PROJECT_INSTANCE: instance.id, RSI_LOCAL_PROJECT_ID: project.worktreeId,
      RSI_LOCAL_PROJECT_SOURCE: sourceId, RSI_LOCAL_PROJECT_NAME: path.basename(project.root),
      RSI_ADAPTER_PROJECT_ROOT: project.root, CODEX_HOME: codexHome,
      RSI_LOCAL_PROJECT_SERVER_LOCK: path.join(dir, "l3", "server.lock"),
    });
    const effects = { ...fx, env };
    const handoffFile = path.join(dir, "project-handoff.json");
    const opts: RsiUpOptions = {
      driver: "codex", codexHome, projectId: project.worktreeId, agentId: "default_agent", sourceId,
      l3DataDir: path.join(dir, "l3"), l2StateDir: path.join(dir, "l2"), handoffFile,
      l3Port: instance.server, l2Port: instance.adapter, installHooks: false,
      adapterBin: options.adapterBin, serverBin: options.serverBin,
    };
    const status = await rsiStatus(opts, effects);
    async function waitForExit(server: boolean) {
      const until = Date.now() + 8_000;
      for (;;) {
        const adapter = await fx.readTextFile(path.join(dir, "l2", "adapter.lock"));
        const pid = Number(adapter?.split("\n")[0]);
        if ((!adapter || !Number.isSafeInteger(pid) || pid <= 0 || !fx.isPidAlive(pid)) &&
            (!server || !await fx.readTextFile(env.RSI_LOCAL_PROJECT_SERVER_LOCK!))) return;
        if (Date.now() >= until) throw new Error("UEP shutdown has not completed. Check project status.");
        await fx.sleep(80);
      }
    }
    if (start && !status.l3.pid && status.l2.pid) await waitForExit(false);
    if (!status.l3.healthy || (needsAdapter && !status.l2.healthy) || !status.handoff.valid) {
      if (!start) return null;
      const up = await rsiUp(opts, effects);
      if (!up.ok) throw new Error(up.detail || "Cannot connect the local UEP project.");
    }
    const handoff = JSON.parse((await fx.readTextFile(handoffFile)) ?? "null") as LocalRsiHandoff | null;
    if (!handoff || handoff.l3_url !== status.l3_url || handoff.project_id !== project.worktreeId ||
        handoff.source_id !== sourceId || handoff.driver !== "codex" || handoff.agent_id !== opts.agentId) {
      throw new Error("Local project handoff mismatch.");
    }
    if (action === "stop") {
      await request(fx, handoff, action, input, project.cwd);
      await waitForExit(true);
      return "stopped" as const;
    }
    return handoff;
  });
  if (session === "stopped") return { online: false, stopped: true };
  if (!session) return unavailable();
  if (action === "import") {
    const result = await importBenchmarkDir(path.resolve(cwd, options.benchmarkDir!), session, fx);
    if (!result.ok) throw new Error("Cannot import the benchmark. Check its manifest, split and permissions.");
    return result;
  }
  const result = await request(fx, session, action, input, project.cwd);
  if (!options.penguin || !result || !("workbench" in result)) return result;
  // Exchange a single local ticket, never the long-lived Console handoff. Neither
  // URLs nor arbitrary filesystem paths are accepted from the Penguin webview.
  const ticket = new URL(result.workbench).hash.slice(1);
  const links = path.join(home, ".penguin", "rsi-projects", "pairing");
  mkdirSync(links, { mode: 0o700, recursive: true });
  const parent = lstatSync(links);
  if (!parent.isDirectory() || (fx.platform !== "win32" &&
      (parent.uid !== process.getuid!() || (parent.mode & 0o077)))) {
    throw new Error("The Penguin pairing directory must be private.");
  }
  const now = fx.now().getTime();
  for (const name of await readdir(links)) {
    const expired = /^(\d{13})-[a-f0-9]{32}\.json$/.exec(name);
    if (expired && Number(expired[1]) <= now) await unlink(path.join(links, name)).catch(() => {});
  }
  const code = String(now + 90_000) + "-" + randomBytes(16).toString("hex");
  await writeFile(path.join(links, code + ".json"), JSON.stringify({
    project_id: project.worktreeId, source_id: sourceId, ticket,
  }), { mode: 0o600, flag: "wx" });
  return { connection_code: code, expires_in_seconds: 90, read_only: input.read_only === true };
}

async function request(
  fx: RsiStackEffects, session: LocalRsiHandoff, action: string, input: Record<string, unknown>, cwd: string,
) {
  const res = await fx.fetch(session.l3_url + "/console/v1/project/" + action, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json", authorization: "Bearer " + session.console_token },
    body: JSON.stringify({ ...input, cwd }),
  });
  const data = await res.json().catch(() => null) as { error?: { code?: string }; ticket?: string } | null;
  if (!res.ok || !data) {
    const code = data?.error?.code ?? "";
    throw new Error(`UEP project ${action} failed (HTTP ${res.status}${/^[a-z_]{1,60}$/.test(code) ? ", " + code : ""}). Check status before retrying.`);
  }
  if (action === "open") {
    if (!data.ticket || !/^[\w-]{40,60}$/.test(data.ticket)) throw new Error("Missing Workbench link.");
    return { workbench: session.l3_url + "/workbench#" + data.ticket, expires_in_seconds: 90, cwd };
  }
  return data;
}
