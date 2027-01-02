import type { CliCommandCode } from "@prismshadow/penguin-core/cli";
import { Bind, Component, Use } from "@prismshadow/penguin-core/plugin";
import type { ClassCtx, Plugin } from "@prismshadow/penguin-core/plugin";
import type { Hono } from "hono";
import type { AppEnv, SettingsGroupStatus } from "@prismshadow/penguin-server/plugin";
import {
  createRsiBenchmarkImportCommand,
  createRsiDownCommand,
  createRsiSessionReadCommand,
  createRsiStatusCommand,
  createRsiUpCommand,
} from "./cli.js";
import { RsiWorkbenchConfigReader } from "./config.js";
import { createRsiWorkbenchRoutes } from "./routes.js";
import { createRsiWorkbenchStatus } from "./status.js";
import { RSI_WORKBENCH_GROUP, stackServiceFor } from "./stack-service.js";

export { RsiWorkbenchConfigReader } from "./config.js";
export { resolveBundledBinary, stackServiceFor } from "./stack-service.js";

@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "rsi-experiment-workbench.card",
        title: "UEP Workbench",
        titleZh: "UEP工作台",
        descriptionZh:
          "管理本机项目和已连接的实验服务。选择 Skill 与会话，核对预算，查看诊断归因、自动纠错、逐题统计与验证凭证，确认后写回或回滚。",
        shortDescription: "Diagnose, verify and review Skill improvements across projects.",
        shortDescriptionZh: "在同一工作台管理 Skill 诊断、纠错、验证与交付。",
        category: "rsi",
        icon: "icon.svg",
        quickStart: {
          prompt:
            "Set up a Skill improvement experiment in the UEP Workbench against my local RSI stack, and walk me through the four stages.",
          promptZh: "在 UEP工作台里针对本机 RSI 栈搭一个 Skill 进化实验，并带我走完四个阶段。",
          skills: ["rsi-workbench"],
        },
      },
    ],
    "PluginLibraryModule.skills": [
      {
        id: "rsi-experiment-workbench.skill.rsi-workbench",
        name: "rsi-workbench",
        path: "skills/rsi-workbench",
      },
      {
        id: "rsi-experiment-workbench.skill.uep-benchmark-extract",
        name: "uep-benchmark-extract",
        path: "skills/uep-benchmark-extract",
      },
    ],
    "PluginLibraryModule.workbenches": [
      {
        id: "rsi-experiment-workbench.workbench.rsi-experiment",
        name: "rsi-experiment",
        path: "workbenches/rsi-experiment",
      },
    ],
    "PluginConfigProvider.groups": [
      {
        id: "rsi-workbench",
        title: "UEP Workbench",
        titleZh: "UEP工作台",
        description:
          "Bundled local L3 rsi-server and L2 rsi-adapter controls, plus defaults for `penguin rsi` and the experiment workbench handoff file.",
        descriptionZh:
          "内置本机 L3 rsi-server 与 L2 rsi-adapter 控制，以及 `penguin rsi` 与实验工作台交接文件的默认项。",
        properties: {
          autoStart: {
            type: "boolean",
            title: "Auto-start local stack",
            titleZh: "自动启动本地栈",
            description:
              "Starts the local workbench in the background on save and plugin startup. Sources connect after you review and confirm them.",
            descriptionZh: "开启后，保存设置或启动插件时会在后台启动本机工作台。来源须经你核对确认后才会连接。",
            default: false,
          },
          driver: {
            type: "enum",
            // Written out because the host reads this contribution without running the package.
            // plugin.test.ts checks these values against driverSettingOptions().
            options: [
              {
                value: "auto",
                title: "Auto (discover all local sources, connect after confirmation)",
                titleZh: "自动（发现全部本机来源，确认后连接）",
              },
              { value: "codex", title: "Codex CLI", titleZh: "Codex CLI" },
              { value: "penguin", title: "PenguinHarness", titleZh: "PenguinHarness" },
              { value: "claude_code", title: "Claude Code", titleZh: "Claude Code" },
              { value: "opencode", title: "OpenCode", titleZh: "OpenCode" },
              { value: "pi", title: "Pi", titleZh: "Pi" },
            ],
            title: "Harness driver",
            titleZh: "Harness 驱动",
            description: "Default driver preference for `penguin rsi up` and HTTP stack controls.",
            descriptionZh: "`penguin rsi up` 与 HTTP 栈控制的默认驱动偏好。",
            default: "auto",
          },
          concurrency: {
            type: "number",
            title: "Evaluation concurrency",
            titleZh: "评测并发数",
            description: "Maximum simultaneous trials for new local experiments. This does not change the repeat count.",
            descriptionZh: "新建本机实验时同时执行的评测次数上限，不改变每题重复次数和预算。",
            default: 2,
            minimum: 1,
            maximum: 32,
          },
          l3Port: {
            type: "number",
            title: "L3 port",
            titleZh: "L3 端口",
            default: 7373,
            minimum: 1,
            maximum: 65535,
            advanced: true,
          },
          l2Port: {
            type: "number",
            title: "L2 port",
            titleZh: "L2 端口",
            default: 7374,
            minimum: 1,
            maximum: 65535,
            advanced: true,
          },
          projectId: {
            type: "string",
            title: "Default project id",
            titleZh: "默认 Project ID",
            default: "default_project",
          },
        },
      },
    ],
    "PluginCliCommandsProvider.commands": [
      {
        id: "rsi-experiment-workbench.cli.up",
        key: "rsi.up",
        summary: {
          en: "Start the local workbench. Review and confirm sources there to connect.",
          zh: "启动本机工作台，在工作台核对来源并确认连接。",
        },
        access: "member",
        requiresProjectListing: true,
      },
      {
        id: "rsi-experiment-workbench.cli.status",
        key: "rsi.status",
        summary: {
          en: "Report local RSI stack status",
          zh: "查看本机 RSI 栈状态",
        },
        access: "member",
        requiresProjectListing: true,
      },
      {
        id: "rsi-experiment-workbench.cli.down",
        key: "rsi.down",
        summary: {
          en: "Stop local RSI adapter and server",
          zh: "停止本机 RSI 适配器与服务",
        },
        access: "member",
        requiresProjectListing: true,
      },
      {
        id: "rsi-experiment-workbench.cli.benchmark-import",
        key: "rsi.benchmark.import",
        summary: {
          en: "Import an official benchmark directory into the L3 console store",
          zh: "将官方 Benchmark 目录导入 L3 控制台存储",
        },
        access: "member",
        requiresProjectListing: true,
      },
      {
        id: "rsi-experiment-workbench.cli.session-read",
        key: "rsi.session.read",
        summary: {
          en: "Read redacted AMSP session records from L3 or live preview",
          zh: "从 L3 或实时预览读取脱敏后的 AMSP 会话记录",
        },
        access: "member",
        requiresProjectListing: true,
      },
    ],
  },
})
export class RsiWorkbenchPlugin {
  @Use() private readonly config!: RsiWorkbenchConfigReader;

  @Bind("rsi-experiment-workbench.cli.up") upCli!: CliCommandCode;
  @Bind("rsi-experiment-workbench.cli.status") statusCli!: CliCommandCode;
  @Bind("rsi-experiment-workbench.cli.down") downCli!: CliCommandCode;
  @Bind("rsi-experiment-workbench.cli.benchmark-import") benchmarkImportCli!: CliCommandCode;
  @Bind("rsi-experiment-workbench.cli.session-read") sessionReadCli!: CliCommandCode;

  setup(ctx: ClassCtx) {
    const stack = stackServiceFor(this.config);
    void stack.refreshStatus();
    stack.startInBackgroundIfNeeded();
    ctx.effect(
      this.config.watch(RSI_WORKBENCH_GROUP, () => {
        void stack.handleSaved();
      }),
    );
    ctx.effect(() => {
      // Hot reload / dispose must not stop detached L3/L2 processes.
    });
    const getStack = () => stack;
    this.upCli = createRsiUpCommand(getStack);
    this.statusCli = createRsiStatusCommand(getStack);
    this.downCli = createRsiDownCommand(getStack);
    this.benchmarkImportCli = createRsiBenchmarkImportCommand(getStack);
    this.sessionReadCli = createRsiSessionReadCommand(getStack);
  }
}

@Component({
  contributes: {
    "HttpModule.routes": [
      {
        id: "rsi-experiment-workbench.routes",
        prefix: "/api/rsi-workbench",
        auth: "user",
        order: 300,
      },
    ],
  },
})
export class RsiWorkbenchRoutes {
  @Use() private readonly config!: RsiWorkbenchConfigReader;
  @Bind("rsi-experiment-workbench.routes") routes!: Hono<AppEnv>;

  setup() {
    this.routes = createRsiWorkbenchRoutes(stackServiceFor(this.config));
  }
}

@Component({
  contributes: {
    "PluginConfigPage.status": [
      {
        id: "rsi-experiment-workbench.status",
        group: "rsi-workbench",
      },
    ],
  },
})
export class RsiWorkbenchStatusModule {
  @Use() private readonly config!: RsiWorkbenchConfigReader;
  @Bind("rsi-experiment-workbench.status") status!: SettingsGroupStatus;

  setup() {
    this.status = createRsiWorkbenchStatus(() => stackServiceFor(this.config));
  }
}

export default {
  modules: [RsiWorkbenchPlugin, RsiWorkbenchRoutes, RsiWorkbenchStatusModule],
} satisfies Plugin;
