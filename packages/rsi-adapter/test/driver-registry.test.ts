/**
 * The name-to-driver registry: Codex, Penguin, and OpenCode are implemented, Claude Code
 * is still a slot, and auto still prefers Codex when it is present.
 */
import { describe, expect, it } from "vitest";
import { HARNESS_DRIVER_NAMES, resolveAutoDriver } from "../src/drivers/names.js";
import {
  createHarnessDriver,
  driverSettingOptions,
  driverSupportsHooks,
  type DriverBuildContext,
} from "../src/drivers/registry.js";

describe("driver registry", () => {
  it("keeps a slot for claude_code and lists the implemented drivers", () => {
    expect(HARNESS_DRIVER_NAMES).toEqual(["penguin", "codex", "claude_code", "opencode"]);
    expect(driverSettingOptions().map((option) => option.value)).toEqual([
      "auto",
      "codex",
      "penguin",
      "opencode",
    ]);
    expect(driverSupportsHooks("codex")).toBe(true);
    expect(driverSupportsHooks("penguin")).toBe(false);
    expect(driverSupportsHooks("claude_code")).toBe(false);
    expect(driverSupportsHooks("opencode")).toBe(false);
    expect(() => createHarnessDriver("claude_code", {} as DriverBuildContext)).toThrow(
      /not implemented/,
    );
  });

  it("selects Codex when it is present and Penguin otherwise", () => {
    expect(resolveAutoDriver(true)).toBe("codex");
    expect(resolveAutoDriver(false)).toBe("penguin");
  });
});
