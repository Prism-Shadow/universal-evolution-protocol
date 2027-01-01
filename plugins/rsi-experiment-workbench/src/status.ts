import type { PluginConfiguration, SettingsGroupStatus } from "@prismshadow/penguin-server/plugin";
import { chooseWorkspace, openBrowser, type RsiStatusResult } from "@prismshadow/rsi-stack";
import type { RsiWorkbenchStack } from "./config.js";
import { isLegacyWorkbench } from "./stack-service.js";
function tierHealthy(healthy: boolean): "ok" | "action" {
  return healthy ? "ok" : "action";
}

function healthSummary(status: RsiStatusResult | null, notice?: { text: string; textZh: string }): { state: "ready" | "attention" | "unknown"; text: string; textZh: string } {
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
  if (l3 === "ok" && handoffOk) {
    if (notice) return { state: "attention", ...notice };
    if (l2 !== "ok") return {
      state: "ready",
      text: "The local workbench is ready. Review and confirm sources to connect an adapter.",
      textZh: "本机工作台已就绪。请在工作台核对并确认要连接的来源。",
    };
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

export function createRsiWorkbenchStatus(
  getStack: () => RsiWorkbenchStack,
  desktop = { chooseWorkspace, openBrowser },
): SettingsGroupStatus {
  return {
    report() {
      const stack = getStack();
      const status = stack.cachedStatus();
      const summary = healthSummary(status, stack.workbenchNotice?.());
      const active = status?.l2.healthy === true;
      const driver = active ? status.driver : stack.settings().driver;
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
            state: status === null || (!status.l2.healthy && summary.state === "ready")
              ? "unknown" : tierHealthy(status.l2.healthy),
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
            label: active ? "Primary driver" : "Discovery preference",
            labelZh: active ? "主驱动" : "发现范围",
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
      const summary = healthSummary(status, stack.workbenchNotice?.());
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
          text: "Auto-start launches the local workbench. You choose when to connect sources.",
          textZh: "已开启自动启动。插件只启动本机工作台，确认清单后才连接来源。",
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
          description: "Start or reuse the local L3 server. Review sources in the workbench before connecting.",
          descriptionZh: "启动或复用本机 L3 服务。在工作台核对来源清单后再连接。",
        },
        {
          id: "choose-workspace",
          title: "Choose a local project",
          titleZh: "选择本机项目",
          description: "Choose a local folder and review the proposed sources in your browser before connecting.",
          descriptionZh: "选择本机目录，在浏览器核对待连接的来源。确认后才连接。",
        },
        {
          id: "open-browser",
          title: "Open in browser",
          titleZh: "在浏览器中打开工作台",
          description: "Open a private workbench session on this desktop.",
          descriptionZh: "在本机默认浏览器打开独立工作台。",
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
      if (action === "choose-workspace" || action === "open-browser") {
        try {
          const cwd = action === "choose-workspace" ? await desktop.chooseWorkspace() : undefined;
          if (action === "choose-workspace" && !cwd) {
            return { ok: true, message: "No project selected.", messageZh: "未选择项目。" };
          }
          const options = stack.mergeOptions({ installHooks: false, ...(cwd ? { cwd } : {}) });
          const result = await stack.up(options);
          if (!result.ok) throw new Error("Stack unavailable.");
          if (await isLegacyWorkbench(result)) {
            return {
              ok: false,
              message: "The local server still serves the old workbench. Once all runs finish, restart the local RSI stack and try again.",
              messageZh: "本机服务仍在提供旧版工作台。请在实验结束后重启本地 RSI 栈，再打开浏览器。",
            };
          }
          await desktop.openBrowser(result, stack.settings().concurrency, options);
          await stack.refreshStatus();
          const notice = stack.workbenchNotice?.(result.l3_url);
          if (notice) return { ok: true, message: notice.text, messageZh: notice.textZh };
          return cwd ? { ok: true, message: "Review the project sources in your browser.", messageZh: "请在浏览器中核对项目来源并确认连接。" }
            : { ok: true, message: "Workbench opened.", messageZh: "已打开独立工作台。" };
        } catch {
          return { ok: false, message: "Check your local desktop and stack.", messageZh: "请检查本机桌面与服务状态。" };
        }
      }
      if (action === "start") {
        const result = await stack.up();
        await stack.refreshStatus();
        const notice = result.ok && stack.workbenchNotice?.(result.l3_url);
        if (notice) return { ok: true, message: notice.text, messageZh: notice.textZh };
        return result.ok
          ? { ok: true, message: "Open the local workbench to review sources.", messageZh: "本机服务已启动，请打开工作台核对来源。" }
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
