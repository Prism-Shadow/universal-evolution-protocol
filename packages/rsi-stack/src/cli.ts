import { readFileSync } from "node:fs";
import { openBrowser, chooseWorkspace } from "./browser.js";
import { runProjectCommand } from "./project.js";
import type { Command } from "commander";
import {
  importBenchmarkDir,
  type BenchmarkImportOptions,
} from "./benchmark-import.js";
import {
  DEFAULT_MAX_TOOL_CHARS,
  DEFAULT_MAX_TOTAL_CHARS,
  readSession,
  type SessionReadFormat,
  type SessionReadOptions,
} from "./session-read.js";
import {
  isImplementedDriverName,
  parseDriverPreference,
  realEffects,
  rsiDown,
  rsiStatus,
  rsiUp,
  type DriverPreference,
  type RsiDownResult,
  type RsiStackEffects,
  type RsiStatusResult,
  type RsiUpOptions,
  type RsiUpResult,
} from "./stack.js";

export interface RsiStackIo {
  stdout?: { write: (chunk: string) => boolean };
  stderr?: { write: (chunk: string) => boolean };
  exit?: (code: number) => void;
  serverBin?: string;
  adapterBin?: string;
  effects?: RsiStackEffects;
}

function out(io: RsiStackIo | undefined): { write: (chunk: string) => boolean } {
  return io?.stdout ?? process.stdout;
}

function err(io: RsiStackIo | undefined): { write: (chunk: string) => boolean } {
  return io?.stderr ?? process.stderr;
}

function setExit(io: RsiStackIo | undefined, code: number): void {
  if (io?.exit) {
    io.exit(code);
  } else {
    process.exitCode = code;
  }
}

function effects(io: RsiStackIo | undefined): RsiStackEffects {
  return io?.effects ?? realEffects;
}

function parseDriver(
  raw: string | undefined,
  io: RsiStackIo | undefined,
): DriverPreference | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseDriverPreference(raw);
  if (parsed === undefined) {
    err(io).write(`invalid --driver ${raw}; use auto, codex, penguin, claude_code, opencode, or pi\n`);
    return undefined;
  }
  if (parsed !== "auto" && !isImplementedDriverName(parsed)) {
    err(io).write(
      `driver ${parsed} is registered but not implemented; use auto, codex, penguin, claude_code, opencode, or pi\n`,
    );
    return undefined;
  }
  return parsed;
}

function parsePort(
  raw: string | undefined,
  flag: string,
  io: RsiStackIo | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    err(io).write(`invalid ${flag} ${raw}\n`);
    return undefined;
  }
  return port;
}

function stackOptionsFromFlags(
  flags: {
    driver?: string;
    project?: string;
    agent?: string;
    sourceId?: string;
    l3Port?: string;
    l2Port?: string;
    l3DataDir?: string;
    l2StateDir?: string;
    codexHome?: string;
    installHooks?: boolean;
    handoffFile?: string;
  },
  io: RsiStackIo | undefined,
): RsiUpOptions | null {
  const driver = parseDriver(flags.driver, io);
  if (flags.driver !== undefined && driver === undefined) return null;
  const l3Port = flags.l3Port !== undefined ? parsePort(flags.l3Port, "--l3-port", io) : undefined;
  if (flags.l3Port !== undefined && l3Port === undefined) return null;
  const l2Port = flags.l2Port !== undefined ? parsePort(flags.l2Port, "--l2-port", io) : undefined;
  if (flags.l2Port !== undefined && l2Port === undefined) return null;
  return {
    ...(driver !== undefined ? { driver } : {}),
    ...(flags.project !== undefined ? { projectId: flags.project } : {}),
    ...(flags.agent !== undefined ? { agentId: flags.agent } : {}),
    ...(flags.sourceId !== undefined ? { sourceId: flags.sourceId } : {}),
    ...(l3Port !== undefined ? { l3Port } : {}),
    ...(l2Port !== undefined ? { l2Port } : {}),
    ...(flags.l3DataDir !== undefined ? { l3DataDir: flags.l3DataDir } : {}),
    ...(flags.l2StateDir !== undefined ? { l2StateDir: flags.l2StateDir } : {}),
    ...(flags.codexHome !== undefined ? { codexHome: flags.codexHome } : {}),
    ...(flags.installHooks !== undefined ? { installHooks: flags.installHooks } : {}),
    ...(flags.handoffFile !== undefined ? { handoffFile: flags.handoffFile } : {}),
    ...(io?.serverBin !== undefined ? { serverBin: io.serverBin } : {}),
    ...(io?.adapterBin !== undefined ? { adapterBin: io.adapterBin } : {}),
  };
}

function printUpHuman(result: RsiUpResult, io: RsiStackIo | undefined): void {
  if (!result.ok) {
    err(io).write(`RSI stack did not come up: ${result.detail ?? "unknown error"}\n`);
    return;
  }
  out(io).write(`L3 ${result.l3_url} (${result.l3.status})\n`);
  if (result.discovery && !result.l2.healthy) {
    const { sources, revision } = result.discovery;
    if (!sources.length) {
      out(io).write("No local sources discovered. No adapter was started.\n");
      return;
    }
    out(io).write("Discovered local sources (not connected):\n");
    for (const source of sources) {
      out(io).write(`  ${source.name} · ${source.scope}${source.workspace ? " · " + source.workspace : ""}\n`);
    }
    out(io).write(`To connect all listed sources, repeat the same command with --confirm-sources ${revision}\n`);
    return;
  }
  out(io).write(`L2 ${result.l2_url} (${result.l2.status})\n`);
  out(io).write(
    `source ${result.source_id} · project ${result.project_id} · driver ${result.driver}\n`,
  );
  out(io).write(`handoff ${result.handoff_file}\n`);
  if (result.connected_sources) out(io).write(`Connected: ${result.connected_sources.join(", ")}\n`);
  if (result.unavailable_sources?.length) err(io).write(`Unavailable: ${result.unavailable_sources.join(", ")}\n`);
  if (result.hooks) {
    out(io).write(`hooks ${result.hooks.status}`);
    if (result.hooks.detail) out(io).write(` (${result.hooks.detail})`);
    out(io).write("\n");
  }
  if (result.active_skills !== undefined) {
    out(io).write(`active skills ${result.active_skills}\n`);
  }
}

function printStatusHuman(result: RsiStatusResult, io: RsiStackIo | undefined): void {
  out(io).write(
    `L3 ${result.l3.healthy ? "up" : "down"}${result.l3.pid !== null ? ` pid ${result.l3.pid}` : ""}\n`,
  );
  out(io).write(
    `L2 ${result.l2.healthy ? "up" : "down"}${result.l2.pid !== null ? ` pid ${result.l2.pid}` : ""}\n`,
  );
  out(io).write(
    `handoff ${result.handoff.present ? (result.handoff.valid ? "valid" : "invalid") : "missing"}\n`,
  );
  if (result.active_skills !== undefined) {
    out(io).write(`active skills ${result.active_skills}\n`);
  }
  if (result.session_count !== undefined) {
    out(io).write(`sessions ${result.session_count}\n`);
  }
}

function printDownHuman(result: RsiDownResult, io: RsiStackIo | undefined): void {
  if (result.ok) {
    out(io).write("RSI stack stopped\n");
    return;
  }
  err(io).write(`RSI stack stop incomplete: ${result.detail ?? "unknown error"}\n`);
}

const sharedStackOpts = (cmd: Command): Command =>
  cmd
    .option("--driver <kind>", "Adapter driver (auto, codex, penguin, claude_code, opencode, or pi)", "auto")
    .option("--project <id>", "RSI project id", "default_project")
    .option("--agent <id>", "Bound agent id")
    .option("--source-id <id>", "Stable source id (default <driver>-local)")
    .option("--l3-port <port>", "L3 rsi-server port", "7373")
    .option("--l2-port <port>", "L2 rsi-adapter port", "7374")
    .option("--l3-data-dir <dir>", "L3 rsi-server data directory")
    .option("--l2-state-dir <dir>", "L2 rsi-adapter state directory")
    .option("--codex-home <dir>", "Codex CLI home directory")
    .option("--handoff-file <path>", "Workbench handoff JSON path");

type StackFlagAction = (flags: Record<string, unknown>, io: RsiStackIo | undefined) => Promise<void>;

function attachStackSubcommand(
  program: Command,
  name: string,
  description: string,
  extraOpts: ((cmd: Command) => Command) | undefined,
  run: StackFlagAction,
  io: RsiStackIo | undefined,
): void {
  let cmd = sharedStackOpts(program.command(name).description(description).option("--json", "Print JSON", false));
  if (extraOpts) cmd = extraOpts(cmd);
  cmd.action(async (flags: Record<string, unknown>) => {
    await run(flags, io);
  });
}

export function registerRsiStackCommands(program: Command, io?: RsiStackIo): void {
  program.command("legacy")
    .description("Inspect offline legacy databases; optionally archive non-executable history")
    .option("--archive", "Import history only, never old credentials or live bindings")
    .action(async ({ archive }: { archive?: boolean }) => {
      const { legacyProjects } = await import("./legacy.js");
      out(io).write(JSON.stringify(await legacyProjects(effects(io).homedir(), archive)) + "\n");
    });
  attachStackSubcommand(program, "open", "Open the local workbench and review available sources before connecting",
    cmd => cmd.option("--panel-only", "Open the panel without a workspace").option("--cwd <directory>", "Include a local workspace in discovery").option("--choose", "Choose a workspace using the native folder picker")
      .option("--concurrency <count>", "Parallel evaluation trials for new experiments (1..32, default 2)"),
    async (flags, ioRef) => {
      const opts = stackOptionsFromFlags(flags as Parameters<typeof stackOptionsFromFlags>[0], ioRef);
      if (!opts) return setExit(ioRef, 2);
      try {
        if (flags.panelOnly && (flags.choose || flags.cwd)) throw new Error("Panel-only cannot bind a workspace.");
        if (flags.choose && flags.cwd) throw new Error("Choose only one directory source.");
        const concurrency = flags.concurrency === undefined ? undefined : Number(flags.concurrency);
        if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)) {
          err(ioRef).write("--concurrency must be an integer from 1 to 32.\n");
          return setExit(ioRef, 2);
        }
        const cwd = flags.choose ? await chooseWorkspace() : flags.cwd;
        if (flags.choose && !cwd) return;
        const launch = { ...opts, managed: true, panelOnly: true, installHooks: false, ...(typeof cwd === 'string' ? {cwd} : {}) };
        const result = await rsiUp(launch, effects(ioRef));
        await openBrowser(result, concurrency, launch);
        out(ioRef).write(flags.json ? '{"ok":true}\n' : 'Opened the local UEP workbench.\n');
      } catch {
        err(ioRef).write("Unable to open the local UEP workbench. Check the stack status and local handoff.\n");
        setExit(ioRef, 1);
      }
    }, io);
  program.command("project <action>")
    .description("Manage a local project (open, catalog, preview, plan, save-plan, draft, import, status, show, review, apply, rollback, stop)")
    .option("--cwd <directory>", "Invoking workspace", process.cwd())
    .option("--legacy", "Use the dedicated Codex project service")
    .option("--driver <driver>", "Local project source: codex, claude_code, opencode or pi")
    .option("--dir <directory>", "Official or Harbor benchmark directory for import")
    .option("--stdin", "Read the JSON request from stdin")
    .option("--read-only", "Open a metadata and scores-only Workbench link")
    .option("--penguin", "Issue a one-use UEP Workbench pairing code on this computer")
    .action(async (action: string, flags: { cwd: string; legacy?: boolean; driver?: string; dir?: string; stdin?: boolean; readOnly?: boolean; penguin?: boolean }) => {
      try {
        let input: Record<string, unknown> = {};
        if (flags.stdin) {
          try { input = JSON.parse(readFileSync(0, "utf8")); }
          catch { throw new Error("Expected a JSON object on stdin."); }
          if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a JSON object.");
        }
        if (flags.readOnly) {
          if (action !== "open") throw new Error("--read-only requires project open.");
          input.read_only = true;
        }
        const driver = flags.driver;
        if (driver !== undefined && driver !== "codex" && driver !== "claude_code" && driver !== "opencode" && driver !== "pi") throw new Error("Invalid project driver.");
        const result = await runProjectCommand({
          legacy: flags.legacy, driver: driver || undefined,
          action, input, cwd: flags.cwd, penguin: flags.penguin, benchmarkDir: flags.dir,
          serverBin: io?.serverBin, adapterBin: io?.adapterBin,
        }, effects(io));
        out(io).write(JSON.stringify(result) + "\n");
      } catch (error) {
        err(io).write((error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid project state.") + "\n");
        setExit(io, 1);
      }
    });
  attachStackSubcommand(
    program,
    "up",
    "Review all local sources or explicitly start one named driver",
    (cmd) =>
      cmd
        .option("--cwd <directory>", "Include this workspace in the source review")
        .option("--confirm-sources <revision>", "Connect all sources in the reviewed local discovery")
        .option("--install-hooks", "Install Codex hooks for an explicitly selected driver")
        .option("--no-install-hooks", "Skip Codex hook installation"),
    async (flags, ioRef) => {
      const opts = stackOptionsFromFlags(flags as Parameters<typeof stackOptionsFromFlags>[0], ioRef);
      if (opts === null) {
        setExit(ioRef, 2);
        return;
      }
      const review = opts.driver === "auto" || !opts.driver || flags.cwd !== undefined || flags.confirmSources !== undefined;
      if (review && opts.installHooks === true) {
        err(ioRef).write("Automatic discovery never installs hooks. Choose an explicit driver to install hooks.\n");
        return setExit(ioRef, 2);
      }
      if (flags.confirmSources !== undefined && !/^[a-f0-9]{64}$/.test(String(flags.confirmSources))) {
        err(ioRef).write("Use the revision from the reviewed source list.\n");
        return setExit(ioRef, 2);
      }
      const result = await rsiUp({
        ...opts, managed: review,
        ...(review ? { installHooks: false } : {}),
        ...(typeof flags.cwd === "string" ? { cwd: flags.cwd } : {}),
        ...(typeof flags.confirmSources === "string" ? { confirmedDiscovery: flags.confirmSources } : {}),
      }, effects(ioRef));
      if (flags.json) {
        out(ioRef).write(`${JSON.stringify(result)}\n`);
      } else {
        printUpHuman(result, ioRef);
      }
      if (!result.ok) setExit(ioRef, 1);
    },
    io,
  );

  attachStackSubcommand(
    program,
    "status",
    "Report local RSI stack status",
    undefined,
    async (flags, ioRef) => {
      const opts = stackOptionsFromFlags(flags as Parameters<typeof stackOptionsFromFlags>[0], ioRef);
      if (opts === null) {
        setExit(ioRef, 2);
        return;
      }
      const result = await rsiStatus(opts, effects(ioRef));
      if (flags.json) {
        out(ioRef).write(`${JSON.stringify(result)}\n`);
      } else {
        printStatusHuman(result, ioRef);
      }
    },
    io,
  );

  attachStackSubcommand(
    program,
    "down",
    "Stop local RSI adapter and server",
    undefined,
    async (flags, ioRef) => {
      const opts = stackOptionsFromFlags(flags as Parameters<typeof stackOptionsFromFlags>[0], ioRef);
      if (opts === null) {
        setExit(ioRef, 2);
        return;
      }
      const result = await rsiDown(opts, effects(ioRef));
      if (flags.json) {
        out(ioRef).write(`${JSON.stringify(result)}\n`);
      } else {
        printDownHuman(result, ioRef);
      }
      if (!result.ok) setExit(ioRef, 1);
    },
    io,
  );

  const benchmark = program.command("benchmark").description("Benchmark package utilities");
  benchmark
    .command("import <dir>")
    .description("Import an official or Harbor benchmark directory into the L3 console store")
    .option("--json", "Print JSON", false)
    .option("--id <benchmark_id>", "Override imported benchmark_id (useful for Harbor subsets)")
    .option("--tasks <listOrFile>", "Comma-separated Harbor task ids or path to a task list file")
    .option("--runs <n>", "Default runs per case (>= 2)")
    .option("--l3-url <url>", "L3 rsi-server base URL")
    .option("--console-token <token>", "Console API token")
    .option("--handoff-file <path>", "Workbench handoff JSON (for l3_url and console_token)")
    .action(async (dir: string, flags: Record<string, unknown>) => {
      let runs: number | undefined;
      if (typeof flags.runs === "string") {
        const parsed = Number(flags.runs);
        if (!Number.isInteger(parsed) || parsed < 2 || parsed > 1000) {
          err(io).write(`invalid --runs ${flags.runs}; use an integer 2..1000\n`);
          setExit(io, 2);
          return;
        }
        runs = parsed;
      }
      const importOpts: BenchmarkImportOptions = {
        ...(typeof flags.l3Url === "string" ? { l3_url: flags.l3Url } : {}),
        ...(typeof flags.consoleToken === "string" ? { console_token: flags.consoleToken } : {}),
        ...(typeof flags.handoffFile === "string" ? { handoffFile: flags.handoffFile } : {}),
        ...(typeof flags.id === "string" ? { benchmark_id: flags.id } : {}),
        ...(typeof flags.tasks === "string" ? { tasks: flags.tasks } : {}),
        ...(runs !== undefined ? { runs } : {}),
      };
      const fx = effects(io);
      const result = await importBenchmarkDir(dir, importOpts, {
        fetch: fx.fetch,
        readTextFile: fx.readTextFile,
        env: fx.env,
      });
      if (flags.json) {
        out(io).write(`${JSON.stringify(result)}\n`);
      } else if (result.ok) {
        out(io).write(
          `imported ${result.benchmark_id} (${result.case_count ?? "?"} cases) sha ${result.content_sha256}\n`,
        );
      } else {
        err(io).write(`benchmark import failed: ${result.detail ?? "unknown error"}\n`);
      }
      if (!result.ok) setExit(io, 1);
    });

  const session = program.command("session").description("Session inspection utilities");
  session
    .command("read <source_id> <session_id>")
    .description("Read redacted AMSP session records from the L3 console store or live preview")
    .option("--revision <number>", "Read this stored revision without querying the live session")
    .option(
      "--max-tool-chars <chars>",
      "Max characters per tool call argument or output",
      String(DEFAULT_MAX_TOOL_CHARS),
    )
    .option(
      "--max-total-chars <chars>",
      "Max total characters in rendered output",
      String(DEFAULT_MAX_TOTAL_CHARS),
    )
    .option("--format <format>", "Output format (markdown or json)", "markdown")
    .option("--json", "Print JSON (sets format to json)", false)
    .option("--l3-url <url>", "L3 rsi-server base URL")
    .option("--handoff-file <path>", "Workbench handoff JSON path")
    .action(async (sourceId: string, sessionId: string, flags: Record<string, unknown>) => {
      const parsePositiveInt = (raw: unknown, flag: string, fallback: number): number | null => {
        if (raw === undefined) return fallback;
        const text = typeof raw === "string" ? raw.trim() : String(raw);
        if (!/^\d+$/.test(text)) {
          err(io).write(`invalid ${flag} ${text}; use a positive integer\n`);
          return null;
        }
        const n = Number(text);
        if (!Number.isSafeInteger(n) || n < 1) {
          err(io).write(`invalid ${flag} ${text}; use a positive integer\n`);
          return null;
        }
        return n;
      };

      const maxToolChars = parsePositiveInt(
        flags.maxToolChars,
        "--max-tool-chars",
        DEFAULT_MAX_TOOL_CHARS,
      );
      if (maxToolChars === null) {
        setExit(io, 2);
        return;
      }
      const maxTotalChars = parsePositiveInt(
        flags.maxTotalChars,
        "--max-total-chars",
        DEFAULT_MAX_TOTAL_CHARS,
      );
      if (maxTotalChars === null) {
        setExit(io, 2);
        return;
      }
      const rawFormat = typeof flags.format === "string" ? flags.format.trim() : "markdown";
      if (rawFormat !== "markdown" && rawFormat !== "json") {
        err(io).write(`invalid --format ${String(flags.format)}; use markdown or json\n`);
        setExit(io, 2);
        return;
      }
      const format: SessionReadFormat = flags.json === true ? "json" : rawFormat;

      const revision = flags.revision === undefined ? undefined : parsePositiveInt(flags.revision, "--revision", 1);
      if (revision === null) {
        setExit(io, 2);
        return;
      }
      const readOpts: SessionReadOptions = {
        revision,
        maxToolChars,
        maxTotalChars,
        format,
        ...(typeof flags.l3Url === "string" ? { l3_url: flags.l3Url } : {}),
        ...(typeof flags.handoffFile === "string" ? { handoffFile: flags.handoffFile } : {}),
      };
      const fx = effects(io);
      const result = await readSession(sourceId, sessionId, readOpts, {
        fetch: fx.fetch,
        readTextFile: fx.readTextFile,
        env: fx.env,
        homedir: fx.homedir,
      });

      if (!result.ok) {
        if (format === "json") {
          out(io).write(`${JSON.stringify(result)}\n`);
        } else {
          err(io).write(`session read failed: ${result.detail}\n`);
        }
        setExit(io, 1);
        return;
      }

      if (format === "json") {
        out(io).write(
          `${JSON.stringify({
            ok: true,
            untrusted: result.untrusted,
            warning: result.warning,
            session: result.session,
            truncated: result.truncated,
            omitted_records: result.omitted_records,
            skipped_binary_count: result.skipped_binary_count,
            items: result.items,
          })}\n`,
        );
      } else {
        out(io).write(result.markdown);
      }
    });
}
