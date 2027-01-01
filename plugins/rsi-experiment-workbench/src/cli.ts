import type {
  CliCommandCode,
  CliCommandContext,
  CliCommandProgram,
} from "@prismshadow/penguin-core/cli";
import type { Command } from "commander";
import {
  DEFAULT_MAX_TOOL_CHARS,
  DEFAULT_MAX_TOTAL_CHARS,
  isImplementedDriverName,
  parseDriverPreference,
  type BenchmarkImportOptions,
  type DriverPreference,
  type RsiUpOptions,
  type SessionReadFormat,
  type SessionReadOptions,
} from "@prismshadow/rsi-stack";
import type { RsiWorkbenchStack } from "./config.js";
import { sanitizeStackJson } from "./routes.js";

type StackGetter = () => RsiWorkbenchStack;

export interface RsiCliTestHooks {
  stack?: RsiWorkbenchStack;
}

function parseDriver(
  raw: string | undefined,
  ctx: CliCommandContext,
): DriverPreference | undefined | null {
  if (raw === undefined) return undefined;
  const parsed = parseDriverPreference(raw);
  if (parsed === undefined) {
    ctx.stderr.write(`invalid --driver ${raw}; use auto, codex, penguin, claude_code, opencode, or pi\n`);
    return null;
  }
  if (parsed !== "auto" && !isImplementedDriverName(parsed)) {
    ctx.stderr.write(
      `driver ${parsed} is registered but not implemented; use auto, codex, penguin, claude_code, opencode, or pi\n`,
    );
    return null;
  }
  return parsed;
}

function parsePort(
  raw: string | undefined,
  flag: string,
  ctx: CliCommandContext,
): number | undefined | null {
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    ctx.stderr.write(`invalid ${flag} ${raw}\n`);
    return null;
  }
  return port;
}

function stackOptionsFromCommand(
  opts: Record<string, unknown>,
  ctx: CliCommandContext,
): Partial<RsiUpOptions> | null {
  const driverRaw = typeof opts.driver === "string" ? opts.driver : undefined;
  let driver: DriverPreference | undefined;
  if (driverRaw !== undefined) {
    const parsed = parseDriver(driverRaw, ctx);
    if (parsed === null) return null;
    driver = parsed;
  }
  let l3Port: number | undefined;
  if (opts.l3Port !== undefined) {
    const parsed = parsePort(typeof opts.l3Port === "string" ? opts.l3Port : String(opts.l3Port), "--l3-port", ctx);
    if (parsed === null) return null;
    l3Port = parsed;
  }
  let l2Port: number | undefined;
  if (opts.l2Port !== undefined) {
    const parsed = parsePort(typeof opts.l2Port === "string" ? opts.l2Port : String(opts.l2Port), "--l2-port", ctx);
    if (parsed === null) return null;
    l2Port = parsed;
  }

  const out: Partial<RsiUpOptions> = {};
  if (driver !== undefined) out.driver = driver;
  return {
    ...out,
    ...(typeof opts.project === "string" ? { projectId: opts.project } : {}),
    ...(typeof opts.agent === "string" ? { agentId: opts.agent } : {}),
    ...(typeof opts.sourceId === "string" ? { sourceId: opts.sourceId } : {}),
    ...(l3Port !== undefined ? { l3Port } : {}),
    ...(l2Port !== undefined ? { l2Port } : {}),
    ...(typeof opts.l3DataDir === "string" ? { l3DataDir: opts.l3DataDir } : {}),
    ...(typeof opts.l2StateDir === "string" ? { l2StateDir: opts.l2StateDir } : {}),
    ...(typeof opts.codexHome === "string" ? { codexHome: opts.codexHome } : {}),
    ...(opts.installHooks === false ? { installHooks: false } : {}),
    ...(typeof opts.handoffFile === "string" ? { handoffFile: opts.handoffFile } : {}),
  };
}

function asCommand(program: CliCommandProgram): Command {
  return program as Command;
}

function attachStackOptions(cmd: Command): Command {
  return cmd
    .option("--driver <kind>", "Adapter driver (auto, codex, penguin, claude_code, opencode, or pi)")
    .option("--project <id>", "RSI project id")
    .option("--agent <id>", "Bound agent id")
    .option("--source-id <id>", "Stable source id")
    .option("--l3-port <port>", "L3 rsi-server port")
    .option("--l2-port <port>", "L2 rsi-adapter port")
    .option("--l3-data-dir <dir>", "L3 rsi-server data directory")
    .option("--l2-state-dir <dir>", "L2 rsi-adapter state directory")
    .option("--codex-home <dir>", "Codex CLI home directory")
    .option("--handoff-file <path>", "Workbench handoff JSON path")
    .option("--json", "Print JSON", false);
}

export function createRsiUpCommand(getStack: StackGetter, hooks?: RsiCliTestHooks): CliCommandCode {
  return {
    register(command, ctx) {
      attachStackOptions(asCommand(command))
        .option("--install-hooks", "Unsupported for managed workbench connections")
        .option("--no-install-hooks", "Skip Codex hook installation")
        .action(async (opts: Record<string, unknown>) => {
          const partial = stackOptionsFromCommand(opts, ctx);
          if (partial === null) {
            ctx.exit(2);
            return;
          }
          if (opts.installHooks === true) {
            ctx.stderr.write("The managed workbench does not install hooks. Review connections in UEP Workbench.\n");
            ctx.exit(2);
            return;
          }
          const stack = hooks?.stack ?? getStack();
          const result = await stack.up({ watchParentPid: undefined, ...partial });
          if (opts.json === true) {
            ctx.stdout.write(`${JSON.stringify(sanitizeStackJson(result))}\n`);
          } else if (!result.ok) {
            ctx.stderr.write(`RSI stack did not come up: ${result.detail ?? "unknown error"}\n`);
          } else {
            ctx.stdout.write(`L3 ${result.l3_url} (${result.l3.status})\n`);
            if (result.discovery && !result.l2.healthy) {
              ctx.stdout.write("Review and confirm the local sources in UEP Workbench.\n");
              return;
            }
            ctx.stdout.write(`L2 ${result.l2_url} (${result.l2.status})\n`);
            ctx.stdout.write(
              `source ${result.source_id} · project ${result.project_id} · driver ${result.driver}\n`,
            );
            ctx.stdout.write(`handoff ${result.handoff_file}\n`);
          }
          if (!result.ok) ctx.exit(1);
        });
    },
  };
}

export function createRsiStatusCommand(
  getStack: StackGetter,
  hooks?: RsiCliTestHooks,
): CliCommandCode {
  return {
    register(command, ctx) {
      attachStackOptions(asCommand(command)).action(async (opts: Record<string, unknown>) => {
        const partial = stackOptionsFromCommand(opts, ctx);
        if (partial === null) {
          ctx.exit(2);
          return;
        }
        const stack = hooks?.stack ?? getStack();
        const result = await stack.status(partial);
        if (opts.json === true) {
          ctx.stdout.write(`${JSON.stringify(result)}\n`);
        } else {
          ctx.stdout.write(
            `L3 ${result.l3.healthy ? "up" : "down"}${result.l3.pid !== null ? ` pid ${result.l3.pid}` : ""}\n`,
          );
          ctx.stdout.write(
            `L2 ${result.l2.healthy ? "up" : "down"}${result.l2.pid !== null ? ` pid ${result.l2.pid}` : ""}\n`,
          );
          ctx.stdout.write(
            `handoff ${result.handoff.present ? (result.handoff.valid ? "valid" : "invalid") : "missing"}\n`,
          );
        }
      });
    },
  };
}

export function createRsiDownCommand(getStack: StackGetter, hooks?: RsiCliTestHooks): CliCommandCode {
  return {
    register(command, ctx) {
      attachStackOptions(asCommand(command)).action(async (opts: Record<string, unknown>) => {
        const partial = stackOptionsFromCommand(opts, ctx);
        if (partial === null) {
          ctx.exit(2);
          return;
        }
        const stack = hooks?.stack ?? getStack();
        const result = await stack.down(partial);
        if (opts.json === true) {
          ctx.stdout.write(`${JSON.stringify(result)}\n`);
        } else if (result.ok) {
          ctx.stdout.write("RSI stack stopped\n");
        } else {
          ctx.stderr.write(`RSI stack stop incomplete: ${result.detail ?? "unknown error"}\n`);
        }
        if (!result.ok) ctx.exit(1);
      });
    },
  };
}

export function createRsiBenchmarkImportCommand(
  getStack: StackGetter,
  hooks?: RsiCliTestHooks,
): CliCommandCode {
  return {
    register(command, ctx) {
      asCommand(command)
        .argument("<dir>", "Official benchmark directory")
        .option("--json", "Print JSON", false)
        .option("--l3-url <url>", "L3 rsi-server base URL")
        .option("--console-token <token>", "Console API token")
        .option("--handoff-file <path>", "Workbench handoff JSON (for l3_url and console_token)")
        .action(async (dir: string, opts: Record<string, unknown>) => {
          const importOpts: BenchmarkImportOptions = {
            ...(typeof opts.l3Url === "string" ? { l3_url: opts.l3Url } : {}),
            ...(typeof opts.consoleToken === "string" ? { console_token: opts.consoleToken } : {}),
            ...(typeof opts.handoffFile === "string" ? { handoffFile: opts.handoffFile } : {}),
          };
          const stack = hooks?.stack ?? getStack();
          const result = await stack.importBenchmarkDir(dir, importOpts);
          if (opts.json === true) {
            ctx.stdout.write(`${JSON.stringify(result)}\n`);
          } else if (result.ok) {
            ctx.stdout.write(
              `imported ${result.benchmark_id} (${result.case_count ?? "?"} cases) sha ${result.content_sha256}\n`,
            );
          } else {
            ctx.stderr.write(`benchmark import failed: ${result.detail ?? "unknown error"}\n`);
          }
          if (!result.ok) ctx.exit(1);
        });
    },
  };
}

function parsePositiveInt(
  raw: unknown,
  flag: string,
  fallback: number,
  ctx: CliCommandContext,
): number | null {
  if (raw === undefined) return fallback;
  const text = typeof raw === "string" ? raw.trim() : String(raw);
  if (!/^\d+$/.test(text)) {
    ctx.stderr.write(`invalid ${flag} ${text}; use a positive integer\n`);
    return null;
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) {
    ctx.stderr.write(`invalid ${flag} ${text}; use a positive integer\n`);
    return null;
  }
  return n;
}

export function createRsiSessionReadCommand(
  getStack: StackGetter,
  hooks?: RsiCliTestHooks,
): CliCommandCode {
  return {
    register(command, ctx) {
      asCommand(command)
        .argument("<source_id>", "Source ID")
        .argument("<session_id>", "Session ID")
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
        .action(async (sourceId: string, sessionId: string, opts: Record<string, unknown>) => {
          const maxToolChars = parsePositiveInt(
            opts.maxToolChars,
            "--max-tool-chars",
            DEFAULT_MAX_TOOL_CHARS,
            ctx,
          );
          if (maxToolChars === null) {
            ctx.exit(2);
            return;
          }
          const maxTotalChars = parsePositiveInt(
            opts.maxTotalChars,
            "--max-total-chars",
            DEFAULT_MAX_TOTAL_CHARS,
            ctx,
          );
          if (maxTotalChars === null) {
            ctx.exit(2);
            return;
          }
          const rawFormat = typeof opts.format === "string" ? opts.format.trim() : "markdown";
          if (rawFormat !== "markdown" && rawFormat !== "json") {
            ctx.stderr.write(`invalid --format ${String(opts.format)}; use markdown or json\n`);
            ctx.exit(2);
            return;
          }
          const format: SessionReadFormat = opts.json === true ? "json" : rawFormat;

          const revision = opts.revision === undefined ? undefined : parsePositiveInt(opts.revision, "--revision", 1, ctx);
          if (revision === null) {
            ctx.exit(2);
            return;
          }
          const readOpts: SessionReadOptions = {
            ...(revision !== undefined ? { revision } : {}),
            maxToolChars,
            maxTotalChars,
            format,
            ...(typeof opts.l3Url === "string" ? { l3_url: opts.l3Url } : {}),
            ...(typeof opts.handoffFile === "string" ? { handoffFile: opts.handoffFile } : {}),
          };
          const stack = hooks?.stack ?? getStack();
          const result = await stack.readSession(sourceId, sessionId, readOpts);

          if (!result.ok) {
            if (format === "json") {
              ctx.stdout.write(`${JSON.stringify(result)}\n`);
            } else {
              ctx.stderr.write(`session read failed: ${result.detail}\n`);
            }
            ctx.exit(1);
            return;
          }

          if (format === "json") {
            ctx.stdout.write(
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
            ctx.stdout.write(result.markdown);
          }
        });
    },
  };
}
