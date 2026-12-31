/**
 * The isolated evaluation cell.
 *
 * - `inspectIsolation` offers Docker only when both the daemon and the eval image are present;
 *   bubblewrap is a diagnostic only, and there is no host fallback.
 * - The Docker plan is read-only, capability-free, bounded and mounts only the run's own roots.
 * - Given a working CLI that writes a file and reports `thread.started`, a run returns the
 *   session id, the final agent message, the artifact digest and the candidate Skill hashes,
 *   archives the raw JSONL, and deletes the workspace and the credential copy.
 * - Given the final message arrives as `event_msg`, it is still returned; given no agent message,
 *   `final_output` is omitted.
 * - Given a non-zero exit the status is failed; given no thread at all it throws
 *   `source_unavailable` instead of inventing an id.
 * - Given a deadline it kills the process tree, reports timeout, and still archives what it saw.
 * - A workspace path that resolves outside its root is refused.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { demoRuntime, observeDemoSkill, invokeSkill } from "../src/codex-demo.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyTargetChange,
  computeLoopAssetSha256,
  computePromptAssetSha256,
  computeSkillBundleSha256,
  computeTargetEvidenceSha256,
  extractMarkdownSections,
  RsiError,
  type TargetAsset,
} from "@prismshadow/rsi-protocol";
import {
  collectArtifacts,
  collectWorkspaceDiff,
  DEFAULT_EVAL_IMAGE,
  dockerBackend,
  dockerEvalCommand,
  inspectIsolation,
  hostCodexBackend,
  matchedCodexBackend,
  MAX_DIFF_FILE_BYTES,
  MAX_DIFF_TOTAL_BYTES,
  runEvaluation,
  sweepEvalCells,
  writeUnderRoot,
} from "../src/eval.js";
import { fixtureBackend } from "./fixtures/eval-fixture.js";
const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-eval-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function request(overrides: Record<string, unknown> = {}) {
  return {
    case_id: "case-1",
    prompt: "Fix the test.",
    timeout_s: 10,
    async: false,
    workspace_files: [{ rel_path: "src/a.ts", encoding: "utf8" as const, content: "export {};" }],
    candidate_skills: [],
    ...overrides,
  };
}

describe("isolation probing", () => {
  it("pins the checked image ID and refuses a different Codex executable", () => {
    const id = "sha256:" + "a".repeat(64);
    const host = "codex-cli 0.177.3";
    const probe = (command: string, args: string[]) => {
      if (command !== "docker") return host;
      if (args[0] === "image") {
        expect(args.at(-1)).toBe("rsi-codex-cell:0.177.3");
        return id;
      }
      expect(args).toContain(id);
      expect(args).not.toContain("-v");
      expect(args).toContain("--network=none");
      return host;
    };
    const cell = matchedCodexBackend("local-model", undefined, probe);
    expect(cell.imageId).toBe(id);
    const bound = {command:"bound-node",argsPrefix:["custom/codex.js"]};
    const boundProbe = vi.fn(probe);
    expect(matchedCodexBackend("local-model", undefined, boundProbe, bound).runtime.version).toBe("0.177.3");
    expect(boundProbe).toHaveBeenCalledWith("bound-node", ["custom/codex.js", "--version"]);
    expect(hostCodexBackend({model:"local-model",probe:boundProbe,executable:bound}).runtime.version).toBe("0.177.3");
    expect(boundProbe).toHaveBeenLastCalledWith("bound-node", ["custom/codex.js", "--version"]);
    const { args } = cell.command({ work: "work", home: "fresh", tmp: "tmp" });
    expect(args).toEqual(expect.arrayContaining([
      id, "--ephemeral", "--ignore-user-config", "--model", "local-model",
    ]));
    expect(() => matchedCodexBackend("local-model", undefined, (cmd, args) =>
      args[0] === "run" ? "codex-cli 0.173.0" : probe(cmd, args),
    )).toThrow(/version mismatch/);
  });

  it("fails closed before Docker probes and passes only explicit Demo configuration", () => {
    const home = scratch();
    const probe = vi.fn((_cmd: string, args: string[]) => args[0] === "image" ? "sha256:" + "a".repeat(64) : "codex-cli 0.180.0");
    try {
      vi.stubEnv("RSI_CODEX_DEMO", "1");
      vi.stubEnv("RSI_CODEX_DEMO_HOME", home);
      vi.stubEnv("RSI_CODEX_DEMO_BASE_URL", "https://demo.invalid/api");
      vi.stubEnv("RSI_ALLOW_HOST_CODEX_EVAL", "false");
      writeFileSync(path.join(home, "auth.json"), "{}");
      expect(() => matchedCodexBackend("deepseek-flash", undefined, probe)).toThrow(/OPENAI_API_KEY/);
      expect(probe).not.toHaveBeenCalled();
      writeFileSync(path.join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture-only" }));
      vi.stubEnv("RSI_CODEX_DEMO_EXPECTED_MODEL", "");
      expect(() => matchedCodexBackend("deepseek-flash", undefined, probe)).toThrow(/EXPECTED_MODEL/);
      vi.stubEnv("RSI_CODEX_DEMO_EXPECTED_MODEL", "provider-release");
      const cell = matchedCodexBackend("deepseek-flash", undefined, probe);
      vi.stubEnv("RSI_CODEX_DEMO_EXPECTED_MODEL", "different-release");
      expect(matchedCodexBackend("deepseek-flash", undefined, probe).runtime.demo_config_sha256)
        .not.toBe(cell.runtime.demo_config_sha256);
      const { args } = cell.command({ work: "work", home: "cell", tmp: "tmp" });
      expect(args).toEqual(expect.arrayContaining(["deepseek-flash", 'model_reasoning_effort="medium"',
        'model_provider="uep_demo"', expect.stringContaining('base_url="https://demo.invalid/api"')]));
      expect(args.join(" ")).not.toContain("fixture-only");
      expect(args).toEqual(expect.arrayContaining(["--log-driver=none", "RUST_LOG=codex_api::sse=trace", "NO_COLOR=1"]));
      expect(dockerEvalCommand({ work: "work", home: "cell", tmp: "tmp" }).args.join(" ")).not.toContain("RUST_LOG");
      vi.stubEnv("RSI_CODEX_DEMO_BASE_URL", "");
      expect(() => matchedCodexBackend("deepseek-flash", undefined, probe)).toThrow(/BASE_URL/);
    } finally { vi.unstubAllEnvs(); }
  });

  it("takes only complete, consistent provider records from the trusted diagnostic stream", () => {
    const prefix = "2026-12-28T16:18:42.889411Z TRACE codex_api::sse::responses: SSE event: ";
    const completed = (id: string, model = "provider-release", effort = "medium") => prefix + JSON.stringify({
      type: "response.completed", response: { id, status: "completed", model, reasoning: { effort } },
    });
    const read = (...lines: string[]) => {
      const parser = demoRuntime("deepseek-flash", "image", "provider-release");
      const bytes = Buffer.from(lines.join("\r\n"));
      for (let offset = 0; offset < bytes.length; offset += 7) parser.write(bytes.subarray(offset, offset + 7));
      return parser.finish("thread");
    };
    const first = completed("resp_1");
    expect(read(first, completed("resp_2"))).toMatchObject({ source: "response.completed", observed_effort: "medium",
      observed_model: "provider-release", requested_model: "deepseek-flash", session_id: "thread" });
    expect(read(first, completed("resp_2", "other"))).toMatchObject({ observed_model: "mixed" });
    expect(read(first, completed("resp_2", "provider-release", "low"))).toMatchObject({ observed_effort: "mixed" });
    for (const lines of [["noise " + first], [first, first], [first, prefix + "{"], [first, completed("resp_2", "other", "")],
      [first, prefix + JSON.stringify({ type: "response.created", response: { id: "unfinished" } })],
      [prefix + JSON.stringify({ type: "response.output_text.delta", delta: first })]]) {
      expect(read(...lines)).toMatchObject({ source: "unconfirmed", observed_model: null, observed_effort: null });
    }
  });

  it("keeps CLI diagnostics out of all archives and ignores stdout identity claims", async () => {
    const stateDir = scratch();
    const home = scratch();
    const content = "---\nname: review\ndescription: Review\n---\nReview the result.\n";
    const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
    const base = { binding_id: "review", digest, generation: 1 };
    const baseAsset: TargetAsset = { kind: "skill", format: "skill-bundle/1", digest,
      body: { name: "review", kind: "skill", content_sha256: digest, files: [{ rel_path: "SKILL.md", encoding: "utf8", content }] } };
    writeFileSync(path.join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture-only" }));
    try {
      vi.stubEnv("RSI_CODEX_DEMO_HOME", home);
      for (const mode of ["demo-stderr", "demo-spoof"]) {
        const backend = { ...fixtureBackend(mode), demo: { model: "alias", expectedModel: "fixture-exact-model-1", imageId: "image" } };
        const result = await runEvaluation({ stateDir, codexHomeSource: home, backend, subjectContext: { baseAsset },
          request: request({ run_id: mode, subject: { type: "baseline", target_id: "skill:review", base } }) });
        expect(result.runtime_evidence).toMatchObject(mode === "demo-stderr"
          ? { observed_model: "fixture-exact-model-1", observed_effort: "medium", session_id: "thr_mock" }
          : { source: "unconfirmed", observed_model: null });
        const archive = path.join(stateDir, "eval", mode, "archive");
        const names = readdirSync(archive);
        expect(names.sort()).toEqual([`${mode}.jsonl`, `${mode}.result.json`]);
        for (const name of names) expect(readFileSync(path.join(archive, name), "utf8"))
          .not.toMatch(/sentinel|SSE event:|fixture-only/);
        const teacher = await runEvaluation({ stateDir, codexHomeSource: home, backend, transient: true, request: request() });
        expect(teacher.runtime_evidence).toEqual(result.runtime_evidence);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("ties the Skill invocation to its thread, exact bytes and a subsequent answer", () => {
    const content = "---\nname: review\ndescription: Review\n---\nReview the result.\n";
    const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
    const binding = { binding_id: "review", digest, generation: 1 };
    const asset: TargetAsset = { kind: "skill", format: "skill-bundle/1", digest,
      body: { name: "review", kind: "skill", content_sha256: digest, files: [{ rel_path: "SKILL.md", encoding: "utf8", content }] } };
    const observe = (command: string, output: string, session = "one") => observeDemoSkill("run", session, [
      { type: "thread.started", thread_id: "one" },
      { type: "item.completed", item: { type: "command_execution", id: "call", command,
        exit_code: 0, status: "completed", aggregated_output: output } },
      { type: "item.completed", item: { type: "agent_message", text: invokeSkill } },
    ].map(event => JSON.stringify(event)).join("\n"), { targetId: "skill:review", actualBinding: binding, asset });
    expect(observe(invokeSkill, content)).toMatchObject({ callId: "call", recordIndex: 1, binding });
    expect(observe("cat SKILL.md", content)).toBeUndefined();
    expect(observe(invokeSkill, "other")).toBeUndefined();
    expect(observe(invokeSkill, content, "wrong")).toBeUndefined();
  });

  it("prefers Docker and skips the bubblewrap probe once Docker answers", () => {
    expect(
      inspectIsolation({
        docker: () => true,
        bubblewrap: () => {
          throw new Error("the bubblewrap probe must not run");
        },
        image: () => true,
      }),
    ).toEqual({
      docker: true,
      bubblewrap: false,
      backend: "docker",
    });
    // Bubblewrap is reported as a diagnostic but this build has no backend for it.
    expect(inspectIsolation({ docker: () => false, bubblewrap: () => true })).toEqual({
      docker: false,
      bubblewrap: true,
      backend: null,
    });
    expect(inspectIsolation({ docker: () => false, bubblewrap: () => false })).toEqual({
      docker: false,
      bubblewrap: false,
      backend: null,
    });
  });

  it("does not offer Docker when the eval image is missing", () => {
    expect(inspectIsolation({ docker: () => true, image: () => false })).toEqual({
      docker: true,
      bubblewrap: false,
      backend: null,
    });
  });
});

describe("eval image configuration", () => {
  it("keeps the built-in image version in sync with the build version file", () => {
    const version = readFileSync(
      path.resolve(process.cwd(), "../../docker/rsi-codex-cell/VERSION"),
      "utf8",
    ).trim();
    expect(DEFAULT_EVAL_IMAGE).toBe(`rsi-codex-cell:${version}`);
  });

  it("uses the host uid on non-root POSIX and 65532 otherwise", () => {
    const plan = dockerBackend("img").command({ work: "w", home: "h", tmp: "t" });
    const userIndex = plan.args.indexOf("--user");
    const expected =
      process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0
        ? `${process.getuid()}:${process.getgid?.() ?? 65532}`
        : "65532:65532";
    expect(plan.args[userIndex + 1]).toBe(expected);
    expect(dockerEvalCommand({ work: "w", home: "h", tmp: "t", user: "1000:1001" }).args).toContain(
      "1000:1001",
    );
  });
});

describe("docker plan", () => {
  it("locks down the container and mounts only the run's roots", () => {
    const plan = dockerEvalCommand({
      work: "C:\\state\\eval\\r1\\work",
      home: "C:\\state\\eval\\r1\\home",
      tmp: "C:\\state\\eval\\r1\\tmp",
    });
    expect(plan.command).toBe("docker");
    for (const flag of [
      "-i",
      "--rm",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=192",
    ]) {
      expect(plan.args).toContain(flag);
    }
    expect(plan.args.join(" ")).toContain("-v C:\\state\\eval\\r1\\work:/work");
    expect(plan.args.join(" ")).toContain("CODEX_HOME=/rsi/home");
    expect(plan.args.slice(-9)).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--strict-config",
      "--sandbox",
      "danger-full-access",
      "-C",
      "/work",
      "-",
    ]);
  });
});

describe("a run", () => {
  it("uses a fixed, transient output schema outside the task workspace", async () => {
    const stateDir = scratch();
    const fixture = fixtureBackend();
    const outputSchema = { type: "object", additionalProperties: false };
    const result = await runEvaluation({
      stateDir,
      request: request({ workspace_files: [] }),
      transient: true,
      outputSchema,
      backend: {
        kind: "docker",
        command(paths) {
          expect(readdirSync(paths.work)).toEqual([]);
          expect(JSON.parse(readFileSync(path.join(paths.tmp, "output-schema.json"), "utf8"))).toEqual(outputSchema);
          const { args } = dockerBackend("img").command(paths);
          expect(args[args.indexOf("--output-schema") + 1]).toBe("/rsi/tmp/output-schema.json");
          return fixture.command(paths);
        },
      },
    });
    expect(result.status).toBe("completed");
    expect(readdirSync(path.join(stateDir, "eval"))).toEqual([]);
  });

  it("copies only auth into a transient model home and removes all model output", async () => {
    const stateDir = scratch();
    const source = scratch();
    for (const name of ["auth.json", "AGENTS.md", "config.toml", "skills/private/SKILL.md"]) {
      writeUnderRoot(source, name, Buffer.from("sentinel"));
    }
    const fixture = fixtureBackend();
    const result = await runEvaluation({
      stateDir,
      request: request({ workspace_files: [] }),
      transient: true,
      codexHomeSource: source,
      backend: {
        kind: "docker",
        command(paths) {
          expect(readdirSync(paths.home)).toEqual(["auth.json"]);
          expect(readdirSync(paths.work)).toEqual([]);
          expect(readdirSync(paths.tmp)).toEqual([]);
          return fixture.command(paths);
        },
      },
    });
    expect(result.status).toBe("completed");
    expect(readdirSync(path.join(stateDir, "eval"))).toEqual([]);
    expect(readFileSync(path.join(source, "auth.json"), "utf8")).toBe("sentinel");
  });

  it("returns the session, final output, artifacts and candidate hashes, then deletes the cell", async () => {
    const stateDir = scratch();
    const bundle = {
      name: "review-helper",
      kind: "skill" as const,
      content_sha256: "",
      files: [
        {
          rel_path: "SKILL.md",
          encoding: "utf8" as const,
          content: "---\nname: review-helper\n---\nbody\n",
        },
      ],
    };
    bundle.content_sha256 = computeSkillBundleSha256(
      bundle.files.map((f) => ({ rel_path: f.rel_path, bytes: Buffer.from(f.content, "utf8") })),
    );

    const result = await runEvaluation({
      stateDir,
      request: request({ candidate_skills: [bundle] }),
      backend: fixtureBackend("ok"),
      newRunId: () => "run-1",
    });

    expect(result).toMatchObject({
      status: "completed",
      session_id: "thr_mock",
      final_output: "mock final answer",
      candidate_hashes: { "review-helper": bundle.content_sha256 },
    });
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
    const artifact = result.artifacts.find((a) => a.rel_path === "out.txt");
    expect(artifact).toBeDefined();
    expect(artifact?.sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(artifact?.bytes).toBeGreaterThan(0);
    expect(result.workspace_diff?.changed_paths).toContain("out.txt");
    expect(result.workspace_diff?.removed_paths).toEqual([]);
    expect(result.workspace_diff?.output_files[0]).toMatchObject({
      rel_path: "out.txt",
      encoding: "utf8",
    });

    const root = path.join(stateDir, "eval", "run-1");
    expect(existsSync(path.join(root, "archive", "run-1.jsonl"))).toBe(true);
    expect(existsSync(path.join(root, "archive", "run-1.result.json"))).toBe(true);
    expect(existsSync(path.join(root, "work"))).toBe(false);
    expect(existsSync(path.join(root, "home"))).toBe(false);
  });

  it("extracts an event_msg final answer", async () => {
    const result = await runEvaluation({
      stateDir: scratch(),
      request: request(),
      backend: fixtureBackend("event-msg"),
      newRunId: () => "run-event",
    });
    expect(result.final_output).toBe("event final answer");
  });

  it("omits final_output when the harness emits no agent message", async () => {
    const result = await runEvaluation({
      stateDir: scratch(),
      request: request(),
      backend: fixtureBackend("no-output"),
      newRunId: () => "run-no-output",
    });
    expect(result.final_output).toBeUndefined();
  });

  it("reports failed on a non-zero exit", async () => {
    const result = await runEvaluation({
      stateDir: scratch(),
      request: request(),
      backend: fixtureBackend("fail"),
      newRunId: () => "run-fail",
    });
    expect(result.status).toBe("failed");
    expect(result.session_id).toBe("thr_mock");
    expect(result.final_output).toBeUndefined();
  });

  it("refuses to invent a session id when no thread started", async () => {
    await expect(
      runEvaluation({
        stateDir: scratch(),
        request: request(),
        backend: fixtureBackend("no-thread"),
        newRunId: () => "run-none",
      }),
    ).rejects.toMatchObject({ code: "source_unavailable", phase: "eval" });
  });

  it("kills the tree at the deadline and reports timeout", async () => {
    const started = Date.now();
    const result = await runEvaluation({
      stateDir: scratch(),
      request: request({ timeout_s: 1 }),
      backend: fixtureBackend("hang"),
      newRunId: () => "run-hang",
    });
    expect(result.status).toBe("timeout");
    expect(result.session_id).toBe("thr_mock");
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("startup sweep", () => {
  it("removes a crashed cell's credential roots but keeps its archive", () => {
    const stateDir = scratch();
    const cell = path.join(stateDir, "eval", "r1");
    writeUnderRoot(cell, "work/out.txt", Buffer.from("x"));
    writeUnderRoot(cell, "home/auth.json", Buffer.from("{}"));
    writeUnderRoot(cell, "tmp/a", Buffer.from("x"));
    mkdirSync(path.join(cell, "archive"), { recursive: true });
    writeFileSync(path.join(cell, "archive", "r1.jsonl"), "{}\n");

    const orphan = path.join(stateDir, "eval", "r2");
    writeUnderRoot(orphan, "work/a.txt", Buffer.from("x"));

    expect(sweepEvalCells(stateDir)).toBe(1);
    expect(existsSync(path.join(cell, "work"))).toBe(false);
    expect(existsSync(path.join(cell, "home"))).toBe(false);
    expect(existsSync(path.join(cell, "tmp"))).toBe(false);
    expect(existsSync(path.join(cell, "archive", "r1.jsonl"))).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  });
});

describe("workspace and artifact safety", () => {
  it("refuses a path that resolves outside the root", () => {
    const root = scratch();
    expect(() => writeUnderRoot(root, "../escape.txt", Buffer.from("x"))).toThrow(RsiError);
    expect(existsSync(path.join(root, "..", "escape.txt"))).toBe(false);
  });

  it("hashes files and skips tool metadata directories", () => {
    const root = scratch();
    writeUnderRoot(root, "a.txt", Buffer.from("hello"));
    writeUnderRoot(root, ".git/HEAD", Buffer.from("ref"));
    const artifacts = collectArtifacts(root);
    expect(artifacts.map((a) => a.rel_path)).toEqual(["a.txt"]);
    const expected = `sha256:${createHash("sha256").update("hello").digest("hex")}`;
    expect(artifacts[0]).toMatchObject({ bytes: 5, sha256: expected });
  });
});

describe("collectWorkspaceDiff", () => {
  const initial = (
    files: Array<{ rel_path: string; content: string; encoding?: "utf8" | "base64" }>,
  ) =>
    files.map((f) => ({
      rel_path: f.rel_path,
      encoding: f.encoding ?? ("utf8" as const),
      content: f.content,
    }));

  it("lists added, modified, and deleted paths with unchanged files omitted", () => {
    const root = scratch();
    const init = initial([
      { rel_path: "keep.txt", content: "same" },
      { rel_path: "gone.txt", content: "bye" },
      { rel_path: "edit.txt", content: "v1" },
    ]);
    writeUnderRoot(root, "keep.txt", Buffer.from("same"));
    writeUnderRoot(root, "edit.txt", Buffer.from("v2"));
    writeUnderRoot(root, "new.txt", Buffer.from("fresh"));
    const artifacts = collectArtifacts(root);
    const diff = collectWorkspaceDiff(root, init, artifacts);
    expect(diff.removed_paths).toEqual(["gone.txt"]);
    expect(diff.changed_paths).toEqual(["edit.txt", "new.txt"].sort());
    expect(diff.output_files.map((f) => f.rel_path).sort()).toEqual(["edit.txt", "new.txt"]);
    expect(diff.output_files.find((f) => f.rel_path === "edit.txt")).toMatchObject({
      encoding: "utf8",
      content: "v2",
    });
  });

  it("emits base64 for binary outputs", () => {
    const root = scratch();
    const bytes = Buffer.from([0xff, 0x00, 0xab]);
    writeUnderRoot(root, "bin.dat", bytes);
    const artifacts = collectArtifacts(root);
    const diff = collectWorkspaceDiff(root, [], artifacts);
    expect(diff.output_files[0]).toMatchObject({
      rel_path: "bin.dat",
      encoding: "base64",
      content: bytes.toString("base64"),
    });
  });

  it("truncates a single file above the per-file cap", () => {
    const root = scratch();
    const big = Buffer.alloc(MAX_DIFF_FILE_BYTES + 1, 0x61);
    writeUnderRoot(root, "big.bin", big);
    const artifacts = collectArtifacts(root);
    const diff = collectWorkspaceDiff(root, [], artifacts);
    expect(diff.output_files[0]).toMatchObject({
      rel_path: "big.bin",
      encoding: null,
      content: "",
      truncated: true,
      bytes: MAX_DIFF_FILE_BYTES + 1,
    });
  });

  it("truncates when the total encoded budget would be exceeded", () => {
    const root = scratch();
    const chunk = "a".repeat(40 * 1024);
    const paths = Array.from({ length: 14 }, (_, i) => `f${i + 1}.txt`);
    for (const rel of paths) writeUnderRoot(root, rel, Buffer.from(chunk));
    const artifacts = collectArtifacts(root);
    const diff = collectWorkspaceDiff(root, [], artifacts);
    const truncated = diff.output_files.filter((f) => f.truncated === true);
    const full = diff.output_files.filter((f) => f.truncated !== true);
    expect(full.length).toBeGreaterThan(0);
    expect(truncated.length).toBeGreaterThan(0);
    const encodedSum = full.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);
    expect(encodedSum).toBeLessThanOrEqual(MAX_DIFF_TOTAL_BYTES);
  });

  it("adds less than 50 ms latency on a 200-file fixture", () => {
    const root = scratch();
    const init = initial(
      Array.from({ length: 200 }, (_, i) => ({ rel_path: `files/${i}.txt`, content: `seed-${i}` })),
    );
    for (const file of init) {
      writeUnderRoot(
        root,
        file.rel_path,
        Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8"),
      );
    }
    writeUnderRoot(root, "files/50.txt", Buffer.from("mutated"));
    writeUnderRoot(root, "files/199.txt", Buffer.from("mutated-too"));
    const artifacts = collectArtifacts(root);
    const started = performance.now();
    const diff = collectWorkspaceDiff(root, init, artifacts);
    const elapsed = performance.now() - started;
    expect(diff.changed_paths).toContain("files/50.txt");
    expect(elapsed).toBeLessThan(50);
  });
});

describe("targets/1 subject evaluation and 4-stage evidence", () => {
  it("synthesizes a prompt replace_text candidate in isolation and does not infer usage from a thread or output", async () => {
    const promptMd = "## Rules\nVerify {{repo}} before finishing.\n";
    const baseAsset: TargetAsset = {
      kind: "prompt",
      format: "prompt-template/1",
      digest: computePromptAssetSha256(promptMd),
      body: promptMd,
      sections: extractMarkdownSections(promptMd),
    };
    const change = {
      operation: "replace_text" as const,
      value: "Audit {{repo}} and run unit tests before finishing.",
    };
    const synthesized = applyTargetChange(baseAsset, "prompt:system#rules", change);

    const result = await runEvaluation({
      stateDir: scratch(),
      request: request({
        run_id: "run-prompt-cand-1",
        subject: {
          type: "candidate",
          candidate: {
            target_id: "prompt:system#rules",
            binding_id: "system",
            base: {
              binding_id: "system",
              digest: baseAsset.digest,
              generation: 3,
            },
            change,
            candidate_digest: synthesized.digest,
          },
        },
      }),
      subjectContext: { baseAsset },
      backend: fixtureBackend("ok"),
    });

    expect(result.run_id).toBe("run-prompt-cand-1");
    expect(result.actual_binding).toEqual({
      binding_id: "system",
      digest: synthesized.digest,
      generation: 3,
    });
    expect(result.target_evidence?.map((e) => e.coverage)).toEqual([
      "configured",
    ]);
    expect(result.target_evidence_sha256).toBe(
      computeTargetEvidenceSha256(result.target_evidence ?? []),
    );
  });

  it("requires the rendered prompt fragment to reach the actual model request", async () => {
    const text = "Use the active instructions.";
    const digest = computePromptAssetSha256(text);
    const base = { binding_id: "system", digest, generation: 8 };
    const targetId = "prompt:system";
    const baseAsset: TargetAsset = {
      kind: "prompt", format: "prompt-template/1", digest, body: text,
    };
    const fragment = "a".repeat(64);
    for (const [sent, generation, coverage] of [
      [fragment, 7, ["configured"]],
      [undefined, 8, ["configured", "bound", "triggered"]],
      ["b".repeat(64), 8, ["configured", "bound", "triggered"]],
      [fragment, 8, ["configured", "bound", "triggered", "acted"]],
    ] as const) {
      const result = await runEvaluation({
        stateDir: scratch(),
        request: request({ subject: { type: "baseline", target_id: targetId, base } }),
        subjectContext: { baseAsset },
        backend: {
          ...fixtureBackend("ok"),
          observeTarget: ({ runId }) => ({
            runId, kind: "prompt", targetId, binding: { ...base, generation }, recordIndex: 1,
            renderedSha256: fragment, requestFragmentSha256: sent, modelRequestId: "request",
          }),
        },
      });
      expect(result.target_evidence?.map((entry) => entry.coverage)).toEqual([...coverage].sort());
    }
  });

  it("requires an observed retry or stop decision tied to a Loop request", async () => {
    const body = { "retry.max_attempts": 3 };
    const digest = computeLoopAssetSha256(body);
    const base = { binding_id: "loop_config", digest, generation: 9 };
    const targetId = "loop:retry.max_attempts";
    const baseAsset: TargetAsset = { kind: "loop", format: "loop-config/1", digest, body };
    for (const [reason, attempt, decision, coverage] of [
      ["", 1, undefined, ["configured", "bound"]],
      ["busy", 0, "retry", ["configured", "bound"]],
      ["busy", 1, undefined, ["configured", "bound", "triggered"]],
      ["busy", 2, "retry", ["configured", "bound", "triggered", "acted"]],
    ] as const) {
      const result = await runEvaluation({
        stateDir: scratch(),
        request: request({ subject: { type: "baseline", target_id: targetId, base } }),
        subjectContext: { baseAsset },
        backend: {
          ...fixtureBackend("ok"),
          observeTarget: ({ runId }) => ({
            runId, kind: "loop", targetId, binding: base, recordIndex: 2,
            reason, attempt, decision, requestId: "request",
          }),
        },
      });
      expect(result.target_evidence?.map((entry) => entry.coverage)).toEqual([...coverage].sort());
    }
  });

  it("synthesizes a loop set_parameter candidate and rejects binding_conflict or digest_mismatch", async () => {
    const baseConfig = { "retry.max_attempts": 3, "retry.base_delay_ms": 500 };
    const baseAsset: TargetAsset = {
      kind: "loop",
      format: "loop-config/1",
      digest: computeLoopAssetSha256(baseConfig),
      body: baseConfig,
    };
    const nextConfig = { "retry.max_attempts": 5, "retry.base_delay_ms": 500 };
    const nextDigest = computeLoopAssetSha256(nextConfig);

    const okResult = await runEvaluation({
      stateDir: scratch(),
      request: request({
        run_id: "run-loop-cand-1",
        subject: {
          type: "candidate",
          candidate: {
            target_id: "loop:retry.max_attempts",
            binding_id: "loop_config",
            base: {
              binding_id: "loop_config",
              digest: baseAsset.digest,
              generation: 1,
            },
            change: { operation: "set_parameter", value: 5 },
            candidate_digest: nextDigest,
          },
        },
      }),
      subjectContext: {
        baseAsset,
        operationSpec: {
          type: "set_parameter",
          schema: { type: "integer", minimum: 1, maximum: 10 },
        },
      },
      backend: fixtureBackend("ok"),
    });
    expect(okResult.actual_binding?.digest).toBe(nextDigest);
    expect(okResult.target_evidence?.map((e) => e.coverage)).toEqual(["configured"]);

    // Stale base digest -> 409 binding_conflict
    await expect(
      runEvaluation({
        stateDir: scratch(),
        request: request({
          subject: {
            type: "baseline",
            target_id: "loop:retry.max_attempts",
            base: {
              binding_id: "loop_config",
              digest: "0".repeat(64),
              generation: 1,
            },
          },
        }),
        subjectContext: { baseAsset },
        backend: fixtureBackend("ok"),
      }),
    ).rejects.toMatchObject({ code: "binding_conflict" });

    // Wrong candidate_digest -> 422 verification_gate_failed (reason: digest_mismatch)
    await expect(
      runEvaluation({
        stateDir: scratch(),
        request: request({
          subject: {
            type: "candidate",
            candidate: {
              target_id: "loop:retry.max_attempts",
              binding_id: "loop_config",
              base: {
                binding_id: "loop_config",
                digest: baseAsset.digest,
                generation: 1,
              },
              change: { operation: "set_parameter", value: 5 },
              candidate_digest: "f".repeat(64),
            },
          },
        }),
        subjectContext: { baseAsset },
        backend: fixtureBackend("ok"),
      }),
    ).rejects.toMatchObject({
      code: "verification_gate_failed",
      details: { reason: "digest_mismatch" },
    });
  });
});

