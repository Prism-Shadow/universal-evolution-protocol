import { describe, expect, it } from "vitest";
import { classifyAmspToolOutput, toolCallIdOf } from "../src/amsp-tools.js";

describe("classifyAmspToolOutput", () => {
  it("reads tool_call_id, then call_id, then id", () => {
    expect(toolCallIdOf({ tool_call_id: "a", call_id: "b", id: "c" })).toBe("a");
    expect(toolCallIdOf({ call_id: "b", id: "c" })).toBe("b");
    expect(toolCallIdOf({ id: "c" })).toBe("c");
    expect(toolCallIdOf({})).toBeUndefined();
  });

  it("counts fatal, aborted, is_error, non-zero exit, and signal as errors", () => {
    expect(classifyAmspToolOutput({ status: "fatal" }).isError).toBe(true);
    expect(classifyAmspToolOutput({ status: "aborted" }).isError).toBe(true);
    expect(classifyAmspToolOutput({ is_error: true }).isError).toBe(true);
    expect(classifyAmspToolOutput({ status: "completed", output: "ok\n[exit code: 1]" }).isError).toBe(true);
    expect(classifyAmspToolOutput({ output: "done\n[terminated by signal SIGTERM]" }).isError).toBe(true);
  });

  it("does not count a zero exit or a completed status without markers", () => {
    expect(classifyAmspToolOutput({ status: "completed", output: "ok\n[exit code: 0]" }).isError).toBe(false);
    expect(classifyAmspToolOutput({ status: "completed", output: "ok" }).isError).toBe(false);
    expect(classifyAmspToolOutput({ output: "see [exit code: 1] in the log\nok" }).isError).toBe(false);
  });
});
