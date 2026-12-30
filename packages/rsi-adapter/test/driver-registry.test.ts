/**
 * All four drivers are selectable. Auto still prefers Codex.
 */
import { describe, expect, it } from "vitest";
import { HARNESS_DRIVER_NAMES, resolveAutoDriver } from "../src/drivers/names.js";
import {
  assertImplementedDriver,
  driverSettingOptions,
  driverSupportsHooks,
} from "../src/drivers/registry.js";

describe("driver registry", () => {
  it("lists all implemented drivers and their hook support", () => {
    expect(HARNESS_DRIVER_NAMES).toEqual(["penguin", "codex", "claude_code", "opencode", "pi"]);
    expect(driverSettingOptions().map((option) => option.value)).toEqual([
      "auto",
      "codex",
      "penguin",
      "claude_code",
      "opencode",
      "pi",
    ]);
    expect(driverSupportsHooks("codex")).toBe(true);
    expect(driverSupportsHooks("penguin")).toBe(false);
    expect(driverSupportsHooks("claude_code")).toBe(true);
    expect(driverSupportsHooks("opencode")).toBe(false);
    expect(driverSupportsHooks("pi")).toBe(false);
    for (const name of HARNESS_DRIVER_NAMES) expect(assertImplementedDriver(name)).toBe(name);
  });

  it("selects Codex when it is present, then Claude Code, and Penguin otherwise", () => {
    expect(resolveAutoDriver(true)).toBe("codex");
    expect(resolveAutoDriver(true, true)).toBe("codex");
    expect(resolveAutoDriver(false, true)).toBe("claude_code");
    expect(resolveAutoDriver(false, false)).toBe("penguin");
    expect(resolveAutoDriver(false)).toBe("penguin");
  });
});
