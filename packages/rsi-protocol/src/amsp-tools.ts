/**
 * Shared AMSP tool-call identity and outcome classification.
 * L3 seed evidence, CLI session-read, and harness normalizers must agree on
 * what counts as a tool error so `recent_tool_errors` is never silently zero.
 */

export type AmspToolStatus = "completed" | "aborted" | "fatal" | "unknown";

export interface AmspToolOutcome {
  callId?: string;
  status: AmspToolStatus;
  isError: boolean;
  exitCode?: number;
  signal?: string;
}

const EXIT_CODE = /^\[exit code: (-?\d+)\]$/;
const SIGNAL = /^\[terminated by signal ([A-Za-z0-9]+)\]$/;
const LEGAL_STATUS = new Set<AmspToolStatus>(["completed", "aborted", "fatal", "unknown"]);

export function toolCallIdOf(payload: Record<string, unknown>): string | undefined {
  for (const key of ["tool_call_id", "call_id", "id"] as const) {
    const value = payload[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function lastLine(output: unknown): string | undefined {
  if (typeof output !== "string" || output === "") return undefined;
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (line !== "") return line;
  }
  return undefined;
}

function statusOf(payload: Record<string, unknown>): AmspToolStatus {
  const raw = payload.status;
  if (typeof raw === "string" && LEGAL_STATUS.has(raw as AmspToolStatus)) {
    return raw as AmspToolStatus;
  }
  return "completed";
}

/**
 * Classify one `tool_call_output` / `tool_result` payload.
 * Hits stop at the first matching rule, in this order:
 * `is_error`, `fatal`, `aborted`, non-zero `[exit code: N]`, signal marker.
 */
export function classifyAmspToolOutput(payload: Record<string, unknown>): AmspToolOutcome {
  const callId = toolCallIdOf(payload);
  const status = statusOf(payload);
  const line = lastLine(payload.output);
  const exit = line !== undefined ? EXIT_CODE.exec(line) : null;
  const signal = line !== undefined ? SIGNAL.exec(line) : null;
  const exitCode = exit !== null ? Number(exit[1]) : undefined;
  const signalName = signal !== null ? signal[1] : undefined;

  if (payload.is_error === true) {
    return {
      ...(callId !== undefined ? { callId } : {}),
      status: status === "completed" || status === "unknown" ? "fatal" : status,
      isError: true,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signalName !== undefined ? { signal: signalName } : {}),
    };
  }
  if (payload.status === "fatal") {
    return {
      ...(callId !== undefined ? { callId } : {}),
      status: "fatal",
      isError: true,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signalName !== undefined ? { signal: signalName } : {}),
    };
  }
  if (payload.status === "aborted") {
    return {
      ...(callId !== undefined ? { callId } : {}),
      status: "aborted",
      isError: true,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signalName !== undefined ? { signal: signalName } : {}),
    };
  }
  if (exitCode !== undefined && exitCode !== 0) {
    return {
      ...(callId !== undefined ? { callId } : {}),
      status,
      isError: true,
      exitCode,
    };
  }
  if (signalName !== undefined) {
    return {
      ...(callId !== undefined ? { callId } : {}),
      status,
      isError: true,
      signal: signalName,
    };
  }
  return {
    ...(callId !== undefined ? { callId } : {}),
    status,
    isError: false,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}
