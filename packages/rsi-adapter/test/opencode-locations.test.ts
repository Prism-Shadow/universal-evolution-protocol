import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveOpenCodeLocations } from "../src/drivers/opencode/paths.js";

it("uses channel discovery only when the operator did not specify an OpenCode database", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "uep-opencode-selection-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const channel = join(dataDir, "opencode-dev.db");
  const chosen = join(dataDir, "new-profile.db");
  writeFileSync(channel, "");
  expect(resolveOpenCodeLocations({ dataDir }).dbPath).toBe(channel);
  expect(resolveOpenCodeLocations({ dataDir, dbPath: chosen }).dbPath).toBe(chosen);
  writeFileSync(join(dataDir, "opencode.db"), "");
  expect(resolveOpenCodeLocations({ dataDir, env: { OPENCODE_DB: "new-profile.db" } }).dbPath).toBe(chosen);
  expect(resolveOpenCodeLocations({ dataDir, env: { OPENCODE_DB: ":memory:" } }).dbPath).toBeNull();
  expect(resolveOpenCodeLocations({ dataDir }).dbPath).toBe(join(dataDir, "opencode.db"));
});
