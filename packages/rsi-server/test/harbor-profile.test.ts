import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import { readHarborProfile, sweepHarborHomes, withHarborHome } from "../src/experiments/drivers/harbor-profile.js";
import { startRsiServer } from "../src/server.js";
import { writeOwnerOnlyFile } from "../src/service/secure-file.js";

describe("operator-selected Harbor credentials", () => {
  let dir: string;
  let file: string;
  const model = "local-flash";
  const contents = "apikey=private-value\nbase_url=https://example.invalid/openai/\nPATH=/untrusted\n";
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "rsi-profile-"));
    file = path.join(dir, "settings");
    writeFileSync(file, contents, { mode: 0o600 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { force: true, recursive: true });
  });

  it("selects a single provider without inheriting the host login or running dotenv commands", async () => {
    vi.stubEnv("OPENAI_API_KEY", "host");
    vi.stubEnv("CODEX_HOME", "personal");
    vi.stubEnv("RSI_EXPERIMENT_ENV_FILE", file);
    vi.stubEnv("RSI_EXPERIMENT_MODEL", model);
    vi.stubEnv("RSI_HARBOR_CODEX_VERSION", "0.178.0");
    const config = resolveConfig();
    expect(config.experimentEvalCodexHome).toBeUndefined();
    expect(config.harborProfile).toMatchObject({
      url: "https://example.invalid/openai", model, apiKey: "private-value", codexVersion: "0.178.0",
    });
    const homes: string[] = [];
    const run = () => withHarborHome(dir, config.harborProfile!, async (env, home) => {
      homes.push(home);
      expect(env.HOME).toBe(home);
      expect(env.CODEX_HOME).toBe(path.join(home, ".codex"));
      expect(env.OPENAI_BASE_URL).toBe(config.experimentModelUrl);
      expect(env.PYTHON_DOTENV_DISABLED).toBe("1");
      expect(env.PATH).not.toBe("/untrusted");
      expect(JSON.stringify(env)).not.toMatch(/private-value|personal/);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      const auth = env.CODEX_AUTH_JSON_PATH!;
      if (process.platform !== "win32") expect(statSync(auth).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(auth, "utf8"))).toEqual({ OPENAI_API_KEY: "private-value" });
    });
    await Promise.all([run(), run()]);
    await expect(withHarborHome(dir, config.harborProfile!, async (_, home) => {
      homes.push(home);
      throw new Error("job failed");
    })).rejects.toThrow("job failed");
    expect(new Set(homes).size).toBe(3);
    expect(homes.some((home) => existsSync(home))).toBe(false);
    expect(process.env.OPENAI_API_KEY).toBe("host");
    expect(process.env.CODEX_HOME).toBe("personal");
  });

  it("recovers only stale per-job homes, and recognizes uppercase OpenAI keys", async () => {
    writeFileSync(file, "OPENAI_API_KEY=private-value\nOPENAI_BASE_URL=https://example.invalid/v1");
    const profile = readHarborProfile(file, model);
    expect(profile.url).toBe("https://example.invalid/v1");
    const root = path.join(dir, ".rsi-harbor-homes");
    mkdirSync(root);
    const stale = mkdtempSync(path.join(root, "job-"));
    const unrelated = mkdtempSync(path.join(dir, "harbor-home-"));
    const ordinaryFile = path.join(root, "job-backup");
    writeFileSync(ordinaryFile, "keep");
    sweepHarborHomes(dir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(ordinaryFile)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it.each([
    "apikey=private-value\nbase_url=http://example.invalid",
    "apikey=private-value\nbase_url=https://private-value@example.invalid",
    "apikey=private-value\nbase_url=https://example.invalid/?key=private-value",
    "apikey=private-value\nbase_url=https://example.invalid/chat/completions",
    "apikey=private-value\nOPENAI_BASE_URL=https://example.invalid",
    contents + "OPENAI_API_KEY=other",
    "apikey=private-value",
  ])("rejects invalid or ambiguous inputs without echoing them (%#)", (bad) => {
    writeFileSync(file, bad);
    const read = () => readHarborProfile(file, model);
    expect(read).toThrow(/RSI_EXPERIMENT_ENV_FILE/);
    expect(read).not.toThrow(/private-value/);
  });

  it("keeps the optimizer key and endpoint out of Codex and invalidates a stale Harbor listener", async () => {
    const teacher = path.join(dir, "optimizer.env");
    writeOwnerOnlyFile(teacher, "OPENAI_BASE_URL=https://teacher.invalid/v1\nOPENAI_API_KEY=teacher-fixture\nOPENAI_MODEL=reasoning-model\n");
    const opts = { experimentEnvFile: file, experimentModel: model };
    const single = resolveConfig(opts);
    expect(single.optimizerProfile).toBeUndefined();
    vi.stubEnv("RSI_OPTIMIZER_ENV_FILE", teacher);
    const config = resolveConfig(opts);
    expect(config.optimizerProfile).toEqual({
      model: "reasoning-model", apiKey: "teacher-fixture", url: "https://teacher.invalid/v1", wireApi: "responses",
    });
    expect(config.harborProfile!.revision).not.toBe(single.harborProfile!.revision);
    await withHarborHome(dir, config.harborProfile!, async env => {
      expect(env.OPENAI_BASE_URL).toBe("https://example.invalid/openai");
      expect(JSON.stringify(env)).not.toMatch(/teacher-fixture|optimizer\.env|teacher\.invalid/);
      expect(JSON.parse(readFileSync(env.CODEX_AUTH_JSON_PATH!, "utf8"))).toEqual({ OPENAI_API_KEY: "private-value" });
    });
    expect(() => resolveConfig({})).toThrow(/RSI_EXPERIMENT_ENV_FILE/);
  });

  it.each(["", "OPENAI_MODEL=gpt\nOPENAI_WIRE_API=other", "OPENAI_MODEL=bad model"])(
    "fails closed instead of falling back to the student on invalid optimizer settings (%#)", extra => {
      const teacher = path.join(dir, "optimizer.env");
      writeOwnerOnlyFile(teacher, "OPENAI_BASE_URL=https://sensitive.invalid/v1\nOPENAI_API_KEY=teacher-fixture\n" + extra);
      const resolve = () => resolveConfig({ experimentEnvFile: file, experimentModel: model, optimizerEnvFile: teacher });
      expect(resolve).toThrow(/RSI_OPTIMIZER_ENV_FILE/);
      expect(resolve).not.toThrow(/sensitive|teacher-fixture|optimizer\.env/);
    });

  it("rejects ambiguous runner configuration before listening", async () => {
    const opts = { experimentEnvFile: file, experimentModel: model };
    expect(() => resolveConfig({ ...opts, experimentModelDriver: "codex-cli" })).toThrow();
    expect(() => resolveConfig({ ...opts, experimentModelUrl: "https://other.invalid" })).toThrow();
    expect(() => resolveConfig({ ...opts, experimentModelApiKey: "other" })).toThrow();
    expect(() => resolveConfig({ ...opts, experimentModel: "vendor/flash" })).toThrow();
    expect(() => resolveConfig({ ...opts, harborCodexVersion: "latest" })).toThrow();
    await expect(startRsiServer({ ...opts, dataDir: dir, experimentDrivers: {} })).rejects.toThrow(/custom/);
    vi.stubEnv("RSI_DIAGNOSTIC_POLICY", "invalid");
    expect(() => resolveConfig(opts)).toThrow(/RSI_DIAGNOSTIC_POLICY/);
  });
});
