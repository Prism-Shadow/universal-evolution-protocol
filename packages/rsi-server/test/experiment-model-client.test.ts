/**
 * OpenAI-compatible experiment model client:
 * - Given a JSON chat completion, completeJson returns the parsed object and sends model/messages.
 * - Given fenced JSON content, it still parses; given non-2xx, non-JSON, or invalid content, it fails.
 * - Given both model settings, serve loads the reference drivers and reports every stage; given only
 *   one of URL/model, configuration fails.
 * - The platform mirror eval image and Codex home come from their env vars, with CODEX_HOME as the
 *   fallback for the latter.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import { createExperimentModelClient } from "../src/experiments/model/client.js";
import { startRsiServer } from "../src/server.js";
import { admin } from "./helpers.js";

function response(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("optimizer endpoint", () => {
  const config = { model: "teacher", apiKey: "fixture", url: "https://teacher.invalid/v1/", jsonMode: true, timeoutMs: 1000 };
  const prompt = { system: "Return JSON", user: "Training traces only" };
  it.each(["chat", "responses"] as const)("uses only the selected %s protocol and counts cached tokens", async wireApi => {
    const isResponses = wireApi === "responses";
    let requests = 0;
    const teacher = createExperimentModelClient({ ...config, wireApi }, { fetch: async (url, init) => {
      requests++;
      expect(url).toBe(config.url + (isResponses ? "responses" : "chat/completions"));
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture");
      expect(init.redirect).toBe("error");
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("teacher");
      expect(body.temperature).toBeUndefined();
      expect(body.stream).toBe(false);
      if (isResponses) {
        expect(body).toMatchObject({ instructions: prompt.system, input: prompt.user, store: false,
          text: { format: { type: "json_object" } } });
        return Response.json({ status: "completed", output: [{ type: "reasoning" }, {
          type: "message", role: "assistant", content: [{ type: "output_text", text: '{"ok":true}' }],
        }], usage: { input_tokens: 20, output_tokens: 5, input_tokens_details: { cached_tokens: 8 } } });
      }
      expect(body.messages.map((m: { content: string }) => m.content)).toEqual([prompt.system, prompt.user]);
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } } });
    } });
    expect(await teacher.completeJsonDetailed!(prompt)).toMatchObject({
      value: { ok: true }, metrics: { tokens: { input: 20, output: 5, cached_input: 8 } },
    });
    expect(requests).toBe(1);
  });

  it("never treats a truncated response or a refusal as a candidate", async () => {
    for (const status of ["incomplete", "failed", "completed"]) {
      const teacher = createExperimentModelClient({ ...config, wireApi: "responses" }, {
        fetch: async () => Response.json({ status, output: [{ type: "message", role: "assistant",
          content: [{ type: status === "completed" ? "refusal" : "output_text", text: '{"ok":true}' }],
        }] }),
      });
      await expect(teacher.completeJson(prompt)).rejects.toMatchObject({ reason: "invalid_json" });
    }
  });
});

describe("experiment model client", () => {
  it("opts into JSON mode without following redirects or exposing provider errors", async () => {
    const client = createExperimentModelClient(
      { url: "https://example.invalid/openai", model: "test", timeoutMs: 1_000, jsonMode: true },
      { fetch: async (url, init) => {
        expect(url).toBe("https://example.invalid/openai/chat/completions");
        expect(init.redirect).toBe("error");
        expect(JSON.parse(String(init.body)).response_format).toEqual({ type: "json_object" });
        return new Response("sensitive provider error", { status: 403 });
      } },
    );
    await expect(client.completeJson({ system: "JSON", user: "u" }))
      .rejects.toThrow(/^Experiment model responded with HTTP 403\.$/);
  });

  it("posts the model and messages and parses JSON content", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return response('{"score":80,"reason":"ok"}');
    });
    const client = createExperimentModelClient({
      url: "http://model.local/v1",
      model: "judge",
      apiKey: "secret",
      timeoutMs: 5_000,
    });

    await expect(
      client.completeJson<{ score: number; reason: string }>({
        system: "grade",
        user: "case",
      }),
    ).resolves.toEqual({ score: 80, reason: "ok" });
    await expect(
      client.completeJsonDetailed?.({ system: "grade", user: "case" }),
    ).resolves.toEqual({
      value: { score: 80, reason: "ok" },
      raw: '{"score":80,"reason":"ok"}',
      metrics: { duration_ms: expect.any(Number) },
    });

    expect(requests[0]?.url).toBe("http://model.local/v1/chat/completions");
    expect(requests[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(requests[0]?.init.body))).toMatchObject({
      model: "judge",
      messages: [
        { role: "system", content: "grade" },
        { role: "user", content: "case" },
      ],
    });
  });

  it("does not append chat/completions twice", async () => {
    let calledUrl = "";
    vi.stubGlobal("fetch", async (url: string) => {
      calledUrl = url;
      return response('{"score":90}');
    });
    const client = createExperimentModelClient({
      url: "http://model.local/v1/chat/completions",
      model: "judge",
      timeoutMs: 5_000,
    });
    await client.completeJson({ system: "s", user: "u" });
    expect(calledUrl).toBe("http://model.local/v1/chat/completions");
  });

  it("accepts fenced JSON content", async () => {
    vi.stubGlobal("fetch", async () => response('```json\n{"score":90}\n```'));
    const client = createExperimentModelClient({
      url: "http://model.local",
      model: "judge",
      timeoutMs: 5_000,
    });
    await expect(client.completeJson({ system: "s", user: "u" })).resolves.toEqual({ score: 90 });
  });

  it("fails on a non-2xx response", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 502 }));
    const client = createExperimentModelClient({
      url: "http://model.local",
      model: "judge",
      timeoutMs: 5_000,
    });
    await expect(client.completeJson({ system: "s", user: "u" })).rejects.toThrow(/HTTP 502/);
  });

  it("fails on a non-JSON HTTP body", async () => {
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 200 }));
    const client = createExperimentModelClient({
      url: "http://model.local",
      model: "judge",
      timeoutMs: 5_000,
    });
    await expect(client.completeJson({ system: "s", user: "u" })).rejects.toThrow(
      /non-JSON HTTP body/,
    );
  });

  it("fails on invalid JSON content", async () => {
    vi.stubGlobal("fetch", async () => response("not json"));
    const client = createExperimentModelClient({
      url: "http://model.local",
      model: "judge",
      timeoutMs: 5_000,
    });
    await expect(client.completeJson({ system: "s", user: "u" })).rejects.toThrow(
      /invalid JSON content/,
    );
  });

  it("fails when the completion has no message content", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    );
    const client = createExperimentModelClient({
      url: "http://model.local",
      model: "judge",
      timeoutMs: 5_000,
    });
    await expect(client.completeJson({ system: "s", user: "u" })).rejects.toThrow(
      /no message content/,
    );
  });

  it("reads model settings from env and rejects a sub-second timeout", () => {
    const previous = {
      url: process.env.RSI_EXPERIMENT_MODEL_URL,
      key: process.env.RSI_EXPERIMENT_MODEL_API_KEY,
      model: process.env.RSI_EXPERIMENT_MODEL,
    };
    process.env.RSI_EXPERIMENT_MODEL_URL = "http://model.local/v1";
    process.env.RSI_EXPERIMENT_MODEL_API_KEY = "env-secret";
    process.env.RSI_EXPERIMENT_MODEL = "env-judge";
    try {
      expect(resolveConfig({})).toMatchObject({
        experimentModelUrl: "http://model.local/v1",
        experimentModelApiKey: "env-secret",
        experimentModel: "env-judge",
      });
      expect(() => resolveConfig({ experimentModelTimeoutMs: 10 })).toThrow(/>= 1000/);
    } finally {
      if (previous.url === undefined) delete process.env.RSI_EXPERIMENT_MODEL_URL;
      else process.env.RSI_EXPERIMENT_MODEL_URL = previous.url;
      if (previous.key === undefined) delete process.env.RSI_EXPERIMENT_MODEL_API_KEY;
      else process.env.RSI_EXPERIMENT_MODEL_API_KEY = previous.key;
      if (previous.model === undefined) delete process.env.RSI_EXPERIMENT_MODEL;
      else process.env.RSI_EXPERIMENT_MODEL = previous.model;
    }
  });

  it("keeps Codex isolated from HTTP credentials and requires a model", () => {
    const options = { experimentModelDriver: "codex-cli" as const, experimentModel: "local" };
    expect(resolveConfig(options)).toMatchObject(options);
    expect(() => resolveConfig({ ...options, experimentModel: "" })).toThrow(/codex-cli/);
    expect(() => resolveConfig({ ...options, experimentModelApiKey: "unused" })).toThrow(/codex-cli/);
    expect(() => resolveConfig({ ...options, experimentModelUrl: "http://model" })).toThrow(/codex-cli/);
  });

  it("requires the model URL and model together", () => {
    const previousUrl = process.env.RSI_EXPERIMENT_MODEL_URL;
    const previousModel = process.env.RSI_EXPERIMENT_MODEL;
    delete process.env.RSI_EXPERIMENT_MODEL_URL;
    delete process.env.RSI_EXPERIMENT_MODEL;
    try {
      expect(() => resolveConfig({ experimentModelUrl: "http://model.local/v1" })).toThrow(
        /set together/,
      );
      expect(() => resolveConfig({ experimentModel: "judge" })).toThrow(/set together/);
    } finally {
      if (previousUrl === undefined) delete process.env.RSI_EXPERIMENT_MODEL_URL;
      else process.env.RSI_EXPERIMENT_MODEL_URL = previousUrl;
      if (previousModel === undefined) delete process.env.RSI_EXPERIMENT_MODEL;
      else process.env.RSI_EXPERIMENT_MODEL = previousModel;
    }
  });

  it("reads the platform mirror eval image and Codex home from env", () => {
    const previous = {
      image: process.env.RSI_EXPERIMENT_EVAL_IMAGE,
      codexHome: process.env.RSI_EXPERIMENT_CODEX_HOME,
      fallback: process.env.CODEX_HOME,
    };
    process.env.RSI_EXPERIMENT_EVAL_IMAGE = "rsi-codex-cell:test";
    process.env.RSI_EXPERIMENT_CODEX_HOME = "relative/codex-home";
    delete process.env.CODEX_HOME;
    try {
      expect(resolveConfig({})).toMatchObject({
        experimentEvalImage: "rsi-codex-cell:test",
        experimentEvalCodexHome: path.resolve("relative/codex-home"),
      });

      delete process.env.RSI_EXPERIMENT_CODEX_HOME;
      process.env.CODEX_HOME = "fallback-codex-home";
      expect(resolveConfig({}).experimentEvalCodexHome).toBe(path.resolve("fallback-codex-home"));
    } finally {
      if (previous.image === undefined) delete process.env.RSI_EXPERIMENT_EVAL_IMAGE;
      else process.env.RSI_EXPERIMENT_EVAL_IMAGE = previous.image;
      if (previous.codexHome === undefined) delete process.env.RSI_EXPERIMENT_CODEX_HOME;
      else process.env.RSI_EXPERIMENT_CODEX_HOME = previous.codexHome;
      if (previous.fallback === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous.fallback;
    }
  });

  it("starts reference drivers when the model settings are present", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rsi-model-drivers-"));
    const started = await startRsiServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      adminToken: "model-admin",
      experimentModelUrl: "http://model.local/v1",
      experimentModel: "judge",
      experimentEvalIsolation: { docker: false, bubblewrap: false, backend: null },
    });
    try {
      const minted = await admin(
        started.app,
        "/admin/v1/console-tokens",
        {
          method: "POST",
          body: JSON.stringify({ project_id: "p1", name: "model-wb" }),
        },
        "model-admin",
      );
      const secret = ((await minted.json()) as { secret: string }).secret;
      const session = await started.app.request("/console/v1/session", {
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(await session.json()).toMatchObject({
        features: {
          experiment_algorithms: expect.arrayContaining([
            expect.objectContaining({ name: "skillopt", display_name: "SkillOpt", recommended: true, version: "1" }),
            expect.objectContaining({ name: "uepopt", display_name: "UEPOpt", recommended: false }),
            expect.objectContaining({ name: "default", recommended: false }),
          ]),
          experiment_stages: {
            diagnose_eval: true,
            diagnose: true,
            propose: true,
            holdout_eval: true,
            auto: true,
          },
        },
      });
      await admin(started.app, "/admin/v1/sources", { method: "POST", body: JSON.stringify({
        source_id: "src-opt", project_id: "p1", harness_type: "codex", connection_modes: ["push"],
      }) }, "model-admin");
      const post = (route: string, body: unknown) => started.app.request("/console/v1/" + route, {
        method: "POST", body: JSON.stringify(body),
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      });
      const benchmark_id = "bench-opt";
      expect((await post("benchmarks/import", { format: "official", benchmark_id, files: [
        { rel_path: "benchmark_config.toml", content: 'id = "bench-opt"\ntitle = "Opt"\nstatus = "published"\nruns = 2\n' },
        { rel_path: "CASE-001-a/statement/README.md", content: "A\n" },
        { rel_path: "CASE-002-b/statement/README.md", content: "B\n" },
      ] })).status).toBe(201);
      const input = { source_id: "src-opt", benchmark_id };
      for (const algorithm of [undefined, "default", "skillopt", "uepopt", "gepa", "reflexion"]) {
        const response = await post("experiments", { ...input, skill_name: "review", algorithm });
        expect(response.status, await response.clone().text()).toBe(201);
        expect(await response.json()).toMatchObject({ experiment: {
          algorithm: !algorithm || algorithm === "default" ? "skillopt" : algorithm, algorithm_version: "1",
        } });
      }
      for (const algorithm of ["skillopt", "uepopt"]) {
        const response = await post("experiments", { ...input, target_id: "loop:max_retries", algorithm });
        expect(response.status, await response.clone().text()).toBe(409);
      }
    } finally {
      await started.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
