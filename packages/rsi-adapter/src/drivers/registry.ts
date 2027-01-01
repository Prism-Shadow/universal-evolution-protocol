/**
 * Name-to-driver registry for the adapter, stack and Workbench.
 */
import type { EvalBackend, EvalSubjectContext, IsolationReport } from "@prismshadow/rsi-eval-cell";
import { HOOK_EVENTS, type EvalSubject, type HarnessCapabilities } from "@prismshadow/rsi-protocol";
import type { AdapterConfig } from "../config.js";
import type { AdapterDatabase } from "../db.js";
import { ClaudeCodeDriver } from "./claude-code/driver.js";
import { createClaudeCodeStack } from "./claude-code/setup.js";
import { CodexDriver } from "./codex/driver.js";
import { probeCodexVersion } from "./codex/executable.js";
import { createCodexStack } from "./codex/setup.js";
import {
  type HarnessDriverName,
  type ImplementedDriverName,
  isImplementedDriverName,
} from "./names.js";
import { OpenCodeDriver } from "./opencode/driver.js";
import { createOpenCodeStack } from "./opencode/setup.js";
import { createPenguinStack } from "./penguin/setup.js";
import { PiDriver } from "./pi/driver.js";
import { createPiStack } from "./pi/setup.js";
import type { HarnessDriver } from "./types.js";

export interface DriverBuildContext {
  config: AdapterConfig;
  db: AdapterDatabase;
  adapterPath?: string;
  isolation?: IsolationReport;
  evalBackend?: EvalBackend;
  resolveSubjectContext?: (
    subject: EvalSubject | undefined,
  ) => Promise<EvalSubjectContext | undefined>;
}

export interface BuiltHarness {
  driver: HarnessDriver;
  /** Marks jobs this process never finished. Absent for an unimplemented slot. */
  recover?: () => void;
}

interface DriverSlot {
  implemented: boolean;
  title: string;
  titleZh: string;
  supportsHooks: boolean;
  usesCodexHome: boolean;
  dataDir?: (config: AdapterConfig) => string;
  create?: (ctx: DriverBuildContext) => BuiltHarness;
}

const SLOTS: Record<HarnessDriverName, DriverSlot> = {
  penguin: {
    implemented: true,
    title: "PenguinHarness",
    titleZh: "PenguinHarness",
    supportsHooks: false,
    usesCodexHome: false,
    dataDir: (config) => config.penguinDataDir,
    create: (ctx) => {
      const stack = createPenguinStack(ctx.config, ctx.db, {
        ...(ctx.isolation !== undefined ? { isolation: ctx.isolation } : {}),
        ...(ctx.evalBackend !== undefined ? { evalBackend: ctx.evalBackend } : {}),
        ...(ctx.resolveSubjectContext !== undefined
          ? { resolveSubjectContext: ctx.resolveSubjectContext }
          : {}),
      });
      return { driver: stack.driver, recover: () => stack.evalRunner.recover() };
    },
  },
  codex: {
    implemented: true,
    title: "Codex CLI",
    titleZh: "Codex CLI",
    supportsHooks: true,
    usesCodexHome: true,
    dataDir: (config) => config.codexHome,
    create: (ctx) => {
      if (ctx.config.projectRoot) {
        const harnessVersion = ctx.config.harnessVersion ?? probeCodexVersion(ctx.config.codexHome);
        return { driver: new CodexDriver({ config: { ...ctx.config, harnessVersion }, db: ctx.db, evalAvailable: false }) };
      }
      const stack = createCodexStack(ctx.config, ctx.db, {
        ...(ctx.adapterPath !== undefined ? { adapterPath: ctx.adapterPath } : {}),
        ...(ctx.isolation !== undefined ? { isolation: ctx.isolation } : {}),
        ...(ctx.evalBackend !== undefined ? { evalBackend: ctx.evalBackend } : {}),
        ...(ctx.resolveSubjectContext !== undefined
          ? { resolveSubjectContext: ctx.resolveSubjectContext }
          : {}),
      });
      return { driver: stack.driver, recover: () => stack.evalRunner.recover() };
    },
  },
  claude_code: {
    implemented: true,
    title: "Claude Code",
    titleZh: "Claude Code",
    supportsHooks: true,
    usesCodexHome: false,
    dataDir: (config) => config.claudeConfigDir,
    create: (ctx) => {
      if (ctx.config.projectRoot) {
        return {
          driver: new ClaudeCodeDriver({ config: ctx.config, db: ctx.db, evalAvailable: false }),
        };
      }
      const stack = createClaudeCodeStack(ctx.config, ctx.db, {
        ...(ctx.adapterPath !== undefined ? { adapterPath: ctx.adapterPath } : {}),
        ...(ctx.isolation !== undefined ? { isolation: ctx.isolation } : {}),
        ...(ctx.evalBackend !== undefined ? { evalBackend: ctx.evalBackend } : {}),
        ...(ctx.resolveSubjectContext !== undefined
          ? { resolveSubjectContext: ctx.resolveSubjectContext }
          : {}),
      });
      return { driver: stack.driver, recover: () => stack.evalRunner.recover() };
    },
  },
  opencode: {
    implemented: true,
    title: "OpenCode",
    titleZh: "OpenCode",
    supportsHooks: false,
    usesCodexHome: false,
    dataDir: (config) => config.opencodeDataDir,
    create: (ctx) => {
      if (ctx.config.projectRoot) {
        return {
          driver: new OpenCodeDriver({
            config: ctx.config,
            db: ctx.db,
            dbPath: ctx.config.opencodeDbPath,
            dataDir: ctx.config.opencodeDataDir,
            configDir: ctx.config.opencodeConfigDir,
            skillsDir: ctx.config.opencodeSkillsDir,
            sourceId: ctx.config.sourceId,
            harnessVersion: ctx.config.harnessVersion,
            visibility: ctx.config.visibility,
            evalAvailable: false,
          }),
        };
      }
      const stack = createOpenCodeStack(ctx.config, ctx.db, {
        ...(ctx.isolation !== undefined ? { isolation: ctx.isolation } : {}),
        ...(ctx.evalBackend !== undefined ? { evalBackend: ctx.evalBackend } : {}),
        ...(ctx.resolveSubjectContext !== undefined
          ? { resolveSubjectContext: ctx.resolveSubjectContext }
          : {}),
      });
      return { driver: stack.driver, recover: () => stack.evalRunner.recover() };
    },
  },
  pi: {
    implemented: true,
    title: "Pi",
    titleZh: "Pi",
    supportsHooks: false,
    usesCodexHome: false,
    dataDir: (config) => config.piAgentDir,
    create: (ctx) => {
      if (ctx.config.projectRoot) {
        return { driver: new PiDriver({ config: ctx.config, db: ctx.db }) };
      }
      return { driver: createPiStack(ctx.config, ctx.db).driver };
    },
  },
};

export function createHarnessDriver(name: HarnessDriverName, ctx: DriverBuildContext): BuiltHarness {
  const slot = SLOTS[name];
  if (!slot.implemented || slot.create === undefined) {
    throw new Error(`Driver ${JSON.stringify(name)} is registered but not implemented.`);
  }
  return slot.create(ctx);
}

export function driverSupportsHooks(name: HarnessDriverName): boolean {
  return SLOTS[name].supportsHooks;
}

export function driverUsesCodexHome(name: HarnessDriverName): boolean {
  return SLOTS[name].usesCodexHome;
}

export function driverDataDir(config: AdapterConfig): string {
  const slot = SLOTS[config.driver];
  if (slot.dataDir === undefined) {
    throw new Error(`Driver ${JSON.stringify(config.driver)} is registered but not implemented.`);
  }
  return slot.dataDir(config);
}

/** Workbench and CLI choices: auto, then each implemented driver. Slots stay out of the list. */
export function driverSettingOptions(): { value: string; title: string; titleZh: string }[] {
  const order: HarnessDriverName[] = ["codex", "penguin", "claude_code", "opencode", "pi"];
  return [
    {
      value: "auto",
      title: "Auto (discover all local sources, connect after confirmation)",
      titleZh: "自动（发现全部本机来源，确认后连接）",
    },
    ...order
      .filter((name) => SLOTS[name].implemented)
      .map((name) => ({
        value: name,
        title: SLOTS[name].title,
        titleZh: SLOTS[name].titleZh,
      })),
  ];
}

/**
 * Conservative claim used before the live adapter reports its probed capabilities.
 * `eval.run` stays false here; the running process is the source of that bit.
 */
export function staticCapabilities(driver: ImplementedDriverName): HarnessCapabilities {
  return {
    traces: {
      list: true,
      pull: true,
      push: true,
      source_replay: driver === "codex" || driver === "claude_code" || driver === "pi",
    },
    skills: {
      pull: true,
      push: true,
      rollback: true,
      needs_manual_approval: false,
      scopes: [],
      writable: true,
    },
    hooks: driverSupportsHooks(driver)
      ? { install: true, events: [...HOOK_EVENTS] }
      : { install: false, events: [] },
    eval: { run: false },
  };
}

export function assertImplementedDriver(name: HarnessDriverName): ImplementedDriverName {
  if (!isImplementedDriverName(name)) {
    throw new Error(`Driver ${JSON.stringify(name)} is registered but not implemented.`);
  }
  return name;
}
