import { afterEach, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";

afterEach(() => vi.unstubAllEnvs());

it("does not load an internal driver, endpoint, model key or Codex home", () => {
  vi.stubEnv("RSI_EXPERIMENT_ENV_FILE", "missing-student.env");
  vi.stubEnv("RSI_OPTIMIZER_ENV_FILE", "missing-teacher.env");
  vi.stubEnv("RSI_EXPERIMENT_MODEL", "external-student");
  vi.stubEnv("RSI_EXPERIMENT_DRIVERS_MODULE", "missing-module.mjs");
  vi.stubEnv("RSI_EXPERIMENT_MODEL_DRIVER", "unused-driver");
  vi.stubEnv("RSI_EXPERIMENT_MODEL_URL", "https://example.invalid");
  vi.stubEnv("RSI_EXPERIMENT_MODEL_API_KEY", "unused");
  vi.stubEnv("RSI_EXPERIMENT_CODEX_HOME", "unused-home");
  const config = resolveConfig();
  expect(config.experimentModel).toBe("external-student");
  for (const key of [
    "harborProfile", "optimizerProfile", "experimentDriversModule", "experimentModelDriver",
    "experimentModelUrl", "experimentModelApiKey", "experimentEvalCodexHome",
  ]) {
    expect(config).not.toHaveProperty(key);
  }
});
