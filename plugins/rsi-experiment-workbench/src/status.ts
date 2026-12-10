import type { PluginConfiguration, SettingsGroupStatus } from "@prismshadow/penguin-server/plugin";
import type { RsiStatusResult } from "@prismshadow/rsi-stack";
import type { RsiWorkbenchStack } from "./config.js";
function tierHealthy(healthy: boolean): "ok" | "action" {
  return healthy ? "ok" : "action";
}

function healthSummary(status: RsiStatusResult | null): { state: "ready" | "attention" | "unknown"; text: string; textZh: string } {
  if (status === null) {
    return {
      state: "unknown",
      text: "Refreshing local RSI stack status…",
      textZh: "正在刷新本地 RSI 栈状态…",
    };
  }
  const l3 = tierHealthy(status.l3.healthy);
  const l2 = tierHealthy(status.l2.healthy);
  const handoffOk = status.handoff.present && status.handoff.valid;
  if (l3 === "ok" && l2 === "ok" && handoffOk) {
    return {
      state: "ready",
      text: "Local L3/L2 RSI stack is up and handoff is valid.",
      textZh: "本机 L3/L2 RSI 栈已运行，交接文件有效。",
    };
  }
  const missing: string[] = [];
  const missingZh: string[] = [];
  if (l3 !== "ok") {
    missing.push("L3 down");
    missingZh.push("L3 未运行");
  }
  if (l2 !== "ok") {
    missing.push("L2 down");
    missingZh.push("L2 未运行");
  }
  if (!handoffOk) {
    missing.push(status.handoff.present ? "handoff invalid" : "handoff missing");
    missingZh.push(status.handoff.present ? "交接文件失效" : "交接文件缺失");
  }
  return {
    state: "attention",
    text: `Local RSI stack needs attention (${missing.join(", ")}).`,
    textZh: `本地 RSI 栈需要处理（${missingZh.join("、")}）。`,
  };
}

export function createRsiWorkbenchStatus(getStack: () => RsiWorkbenchStack): SettingsGroupStatus {
  return {
    report() {
      const stack = getStack();
      const status = stack.cachedStatus();
      const summary = healthSummary(status);
      const driver = status?.driver ?? stack.settings().driver;
      return {
        summary,
        checks: [
          {
            id: "l3",
            label: "L3 rsi-server",
            labelZh: "L3 rsi-server",
            state: status === null ? "unknown" : tierHealthy(status.l3.healthy),
            ...(status?.l3.port !== null && status?.l3.port !== undefined
              ? { details: `port ${status.l3.port}`, detailsZh: `端口 ${status.l3.port}` }
              : {}),
          },
          {
            id: "l2",
            label: "L2 rsi-adapter",
            labelZh: "L2 rsi-adapter",
            state: status === null ? "unknown" : tierHealthy(status.l2.healthy),
            ...(status?.l2.port !== null && status?.l2.port !== undefined
              ? { details: `port ${status.l2.port}`, detailsZh: `端口 ${status.l2.port}` }
              : {}),
          },
          {
            id: "handoff",
            label: "Workbench handoff",
            labelZh: "工作台交接",
            state:
              status === null
                ? "unknown"
                : status.handoff.present
                  ? status.handoff.valid
                    ? "ok"
                    : "action"
                  : "action",
          },
          {
            id: "driver",
            label: "Active driver",
            labelZh: "当前驱动",
            state: "ok",
            details: driver,
            detailsZh: driver,
          },
        ],
        recheck: "refresh",
      };
    },

    notices(
      _stored: Record<string, unknown>,
      _configuration: PluginConfiguration,
    ) {
      const stack = getStack();
      const status = stack.cachedStatus();
      const summary = healthSummary(status);
      const notices: Array<{
        tone: "attention" | "muted" | "progress";
        text: string;
        textZh?: string;
      }> = [
        {
          tone: (summary.state === "ready" ? "muted" : "attention") as "muted" | "attention",
          text: summary.text,
          textZh: summary.textZh,
        },
      ];
      const settings = stack.settings();
      if (settings.autoStart) {
        notices.push({
          tone: "muted" as const,
          text: "Auto-start is on: the plugin starts the local RSI stack when settings are saved.",
          textZh: "已开启自动启动：保存设置后插件会在后台启动本地 RSI 栈。",
        });
      }
      return notices;
    },

    actions() {
      return [
        {
          id: "start",
          title: "Start RSI Stack",
          titleZh: "启动本地 RSI 栈",
          description: "Starts or attaches to bundled L3 rsi-server and L2 rsi-adapter on this machine.",
          descriptionZh: "在本机启动或附着到内置 L3 rsi-server 与 L2 rsi-adapter。",
        },
        {
          id: "stop",
          title: "Stop RSI Stack",
          titleZh: "停止本地 RSI 栈",
          description: "Stops local L2 and L3 processes started by the RSI stack orchestrator.",
          descriptionZh: "停止由 RSI 栈编排器启动的本机 L2 与 L3 进程。",
        },
        {
          id: "refresh",
          title: "Refresh status",
          titleZh: "刷新状态",
          description: "Re-reads L3/L2 health and handoff status.",
          descriptionZh: "重新读取 L3/L2 健康状态与交接文件。",
        },
      ];
    },

    async run(action: string) {
      const stack = getStack();
      if (action === "start") {
        const result = await stack.up();
        await stack.refreshStatus();
        return result.ok
          ? { ok: true, message: "Local RSI stack is up.", messageZh: "本地 RSI 栈已启动。" }
          : {
              ok: false,
              message: result.detail ?? "Failed to start local RSI stack.",
              messageZh: result.detail ?? "启动本地 RSI 栈失败。",
            };
      }
      if (action === "stop") {
        const result = await stack.down();
        await stack.refreshStatus();
        return result.ok
          ? { ok: true, message: "Local RSI stack stopped.", messageZh: "本地 RSI 栈已停止。" }
          : {
              ok: false,
              message: result.detail ?? "Failed to stop local RSI stack.",
              messageZh: result.detail ?? "停止本地 RSI 栈失败。",
            };
      }
      if (action === "refresh") {
        await stack.refreshStatus();
        return { ok: true, message: "Status refreshed.", messageZh: "状态已刷新。" };
      }
      return { ok: false, message: `Unknown action ${action}.`, messageZh: `未知操作 ${action}。` };
    },

    async saved() {
      const stack = getStack();
      await stack.handleSaved();
    },
  };
}