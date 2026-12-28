import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeSkillBundleSha256, computeTargetEvidenceSha256,
  type SkillBundle,
  type HarnessInfo,
} from "@prismshadow/rsi-protocol";
import {
  parseHarborDatasetToml,
  parseHarborTaskToml,
} from "../src/benchmarks/harbor.js";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { resolveConfig } from "../src/config.js";
import { openRsiDatabase } from "../src/db.js";
import { createHarborExperimentDrivers, type HarborJobRunInput } from "../src/experiments/drivers/harbor.js";
import { ExperimentEngine } from "../src/experiments/engine.js";
import { createReferenceExperimentDrivers } from "../src/experiments/drivers/reference.js";
import { projectPlan } from "../src/project/evaluation.js";
import { projectOperation } from "../src/project/operations.js";
import type { ConsoleDeps } from "../src/http/console-routes.js";
import { RunEventBus } from "../src/experiments/events.js";
import type { ExperimentModelClient } from "../src/experiments/model/client.js";
import type { ConsoleAuthContext } from "../src/http/console-auth.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { RsiIngestService } from "../src/service/ingest.js";
import { RsiBlobStore } from "../src/store/blob-store.js";
import { RsiRepo } from "../src/store/repo.js";
import { AVAILABLE, NOW, source } from "./helpers.js";

function skillBundle(name: string, body: string): SkillBundle {
  const content = `---\nname: ${name}\ndescription: sql helper\n---\n\n${body}\n`;
  return {
    name,
    kind: "skill",
    content_sha256: computeSkillBundleSha256([
      { rel_path: "SKILL.md", bytes: Buffer.from(content, "utf8") },
    ]),
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  };
}

function makeAuth(): ConsoleAuthContext {
  return {
    actor: "tester",
    projectId: "p1",
    agentId: null,
    scopes: ["experiment:read", "experiment:run", "skills:deploy"],
    token: {
      tokenId: "tok-1",
      sourceId: null,
      projectId: "p1",
      agentId: null,
      role: "console",
      scopes: ["experiment:read", "experiment:run", "skills:deploy"],
      prefix: "tok",
      name: "test-console",
      createdBy: "tester",
      createdAt: NOW.toISOString(),
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
    },
  };
}

function writeFakeHarborTasks(root: string): Record<string, string> {
  const dirs: Record<string, string> = {};
  const specs = [
    { id: "sql-diag-fail", split: "train" as const },
    { id: "sql-diag-pass", split: "train" as const },
    { id: "sql-hold-fail", split: "test" as const },
    { id: "sql-hold-pass", split: "test" as const },
  ];
  for (const spec of specs) {
    const tDir = path.join(root, "tasks", "sql", spec.id);
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(
      path.join(tDir, "task.toml"),
      `[metadata]\nrsi_task_id = "${spec.id}"\nrsi_category = "sql"\nrsi_split = "${spec.split}"\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(tDir, "instruction.md"), `Write query for ${spec.id}\n`, "utf8");
    dirs[spec.id] = tDir;
  }
  return dirs;
}

function writeHarborTrial(args: {
  jobDir: string;
  taskDir: string;
  trialName: string;
  sessionId: string;
  reward: number;
  verifierOutput: string;
  modelName: string;
}): void {
  const trialDir = path.join(args.jobDir, args.trialName);
  fs.mkdirSync(path.join(trialDir, "agent", "sessions", "2026", "12"), { recursive: true });
  fs.mkdirSync(path.join(trialDir, "verifier"), { recursive: true });
  fs.writeFileSync(
    path.join(trialDir, "config.json"),
    JSON.stringify({ task: { path: args.taskDir } }),
    "utf8",
  );
  fs.writeFileSync(path.join(trialDir, "verifier", "reward.txt"), `${args.reward}\n`, "utf8");
  fs.writeFileSync(
    path.join(trialDir, "verifier", "test-stdout.txt"),
    `${args.verifierOutput}\n`,
    "utf8",
  );
  const rolloutPath = path.join(
    trialDir,
    "agent",
    "sessions",
    "2026",
    "12",
    `rollout-${args.sessionId}.jsonl`,
  );
  fs.writeFileSync(rolloutPath, '{"type":"session_meta"}\n', "utf8");
  fs.writeFileSync(
    path.join(trialDir, "agent", "trajectory.json"),
    JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: args.sessionId,
      agent: { name: "codex", version: "0.178.0", model_name: args.modelName, extra: { cwd: "/workspace" } },
      steps: [
        {
          step_id: 1,
          timestamp: "2026-12-11T10:00:00.000Z",
          source: "user",
          message: "Solve the SQL task",
        },
        {
          step_id: 2,
          timestamp: "2026-12-11T10:00:05.000Z",
          source: "agent",
          reasoning_content: "Inspect schema first",
          message: "Checked tables and wrote solution.sql",
          tool_calls: [
            {
              tool_call_id: "call_1",
              function_name: "exec_command",
              arguments: { cmd: "sqlite3 /workspace/database.sqlite .tables" },
            },
          ],
          observation: {
            results: [{ source_call_id: "call_1", content: "orders\ncustomers" }],
          },
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(trialDir, "result.json"),
    JSON.stringify({
      started_at: "2026-12-11T10:00:00.000Z",
      finished_at: "2026-12-11T10:00:12.000Z",
      agent_result: {
        n_input_tokens: 1200,
        n_cache_tokens: 800,
        n_output_tokens: 150,
        cost_usd: 0.002,
      },
      verifier_result: {
        rewards: { reward: args.reward },
      },
    }),
    "utf8",
  );
}

describe("harbor compatibility layer", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("opts in to unequal Harbor splits without relaxing partition checks or reshuffling on restart", async () => {
    const data = mkTemp("rsi-splits-");
    const root = mkTemp("rsi-split-tasks-");
    const tasks = Object.entries(writeFakeHarborTasks(root)).map(([task_id, task_dir], i) => ({
      task_id, task_dir, instruction: task_id, task_toml: "[metadata]\n",
      split: i === 0 ? "train" as const : "test" as const,
    }));
    const payload = { format: "harbor_ref" as const, benchmark_id: "uneven", source_dir: root, tasks };
    const now = NOW.toISOString();
    const standard = new BenchmarkStore(data);
    await expect(standard.importBenchmark("p1", payload, now, () => false)).rejects.toThrow(/balanced/);
    vi.stubEnv("RSI_ALLOW_UNEVEN_HARBOR_SPLITS", "true");
    try {
      const enabled = new BenchmarkStore(data, false, resolveConfig({}).allowUnevenHarborSplits);
      const summary = await enabled.importBenchmark("p1", payload, now, () => false);
      expect(summary.allow_uneven_split).toBe(true);
      const { diagnostic, holdout } = summary.split;
      expect(diagnostic).toHaveLength(1);
      expect(holdout).toHaveLength(3);
      for (const invalid of [
        { diagnostic: [], holdout: [...diagnostic, ...holdout] },
        { diagnostic, holdout: [...diagnostic, ...holdout] },
        { diagnostic, holdout: holdout.slice(1) },
        { diagnostic, holdout: [...holdout, ...holdout] },
      ]) {
        await expect(enabled.validateSplitFor("p1", "uneven", invalid, now)).rejects.toMatchObject({ name: "BenchmarkError" });
      }
      const reopened = await standard.getBenchmarkDetail("p1", "uneven");
      expect(reopened.allow_uneven_split).toBeUndefined();
      expect(reopened.split).toEqual(summary.split);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("imports harbor_ref safely and rejects path traversal or under-sized task lists", async () => {
    const dataDir = mkTemp("rsi-harbor-store-");
    const harborRoot = mkTemp("rsi-harbor-src-");
    const taskDirs = writeFakeHarborTasks(harborRoot);
    const store = new BenchmarkStore(dataDir);

    const summary = await store.importBenchmark(
      "p1",
      {
        format: "harbor_ref",
        benchmark_id: "office-sql-smoke",
        source_dir: harborRoot,
        tasks: Object.entries(taskDirs).map(([task_id, task_dir]) => ({
          task_id,
          task_dir,
          category: "sql",
          split: task_id.includes("diag") ? "train" : "test",
          instruction: `Write query for ${task_id}`,
          task_toml: `[metadata]\nrsi_task_id = "${task_id}"\n`,
        })),
      },
      NOW.toISOString(),
      () => false,
    );

    expect(summary.benchmark_id).toBe("office-sql-smoke");
    expect(summary.case_ids).toHaveLength(4);
    expect(summary.split.diagnostic).toHaveLength(2);
    expect(summary.split.holdout).toHaveLength(2);

    const harborCfg = await store.readHarborConfig("p1", "office-sql-smoke");
    expect(harborCfg?.format).toBe("harbor_ref");
    expect(Object.keys(harborCfg?.tasks ?? {})).toHaveLength(4);

    await expect(
      store.importBenchmark(
        "p1",
        {
          format: "harbor_ref",
          benchmark_id: "bad-escape",
          source_dir: harborRoot,
          tasks: [
            {
              task_id: "t1",
              task_dir: path.resolve(harborRoot, "..", "outside"),
              instruction: "x",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "t2",
              task_dir: taskDirs["sql-diag-pass"]!,
              instruction: "y",
              task_toml: "[metadata]\n",
            },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toMatchObject({ name: "BenchmarkError" });
  });

  it.each([
    "legacy", "isolated", "require_improvement", "failed_holdout", "project", "fixed_project", "unconfirmed_project",
    "recovered_project", "rejected_project", "observe_project", "duplicate_project", "invalid_project",
    "uncertain_project", "incomplete_project", "env_observe_project", "partial_project", "invalid_rediagnosis_project",
    "insufficient_project", "uncertain_revision_project", "mixed_attribution_project", "skillopt_project", "uepopt_project",
    "setup_timeout_project", "bad_grading_project", "exec_failure_project", "interrupted_project", "missing_session_project",
    "recorded_read_project", "altered_read_project", "rewritten_trace_project", "rewritten_log_project",
  ])("enforces Harbor gates in %s mode", async (mode) => {
    const isolated = mode !== "legacy";
    const local = mode.endsWith("project");
    const comparison = mode === "fixed_project";
    const observe = ["observe_project", "uncertain_revision_project", "duplicate_project", "invalid_rediagnosis_project"].includes(mode);
    const repair = observe || mode === "recovered_project" || mode === "rejected_project";
    const regression = mode === "observe_project" || mode === "rejected_project";
    const dataDir = mkTemp("rsi-harbor-e2e-");
    const harborRoot = mkTemp("rsi-harbor-bench-");
    const taskDirs = writeFakeHarborTasks(harborRoot);

    const db = openRsiDatabase(path.join(dataDir, "rsi.db"));
    try {
      const repo = new RsiRepo(db);
      const blobs = new RsiBlobStore(dataDir);
    const ingest = new RsiIngestService({ repo, blobs, now: () => NOW });
    const proofKeys = ProofKeyStore.loadOrCreate(dataDir, () => NOW);
    const benchmarks = new BenchmarkStore(dataDir, local);
    const eventBus = new RunEventBus();
    const auth = makeAuth();

    repo.upsertSource(
      source("codex-local", "p1", {
        connectionModes: ["push", "pull"],
        endpointUrl: "http://127.0.0.1:19999",
        defaultVisibility: { ...AVAILABLE },
      }),
    );

    await benchmarks.importBenchmark(
      "p1",
      {
        format: "harbor_ref",
        benchmark_id: "office-sql-smoke",
        source_dir: harborRoot,
        runs: 2,
        tasks: Object.entries(taskDirs).map(([task_id, task_dir]) => ({
          task_id,
          task_dir,
          category: "sql",
          split: task_id.includes("diag") || (comparison && task_id === "sql-hold-fail") ? "train" : "test",
          instruction: `Write query for ${task_id}`,
          task_toml: `[metadata]\nrsi_task_id = "${task_id}"\n`,
        })),
      },
      NOW.toISOString(),
      () => false,
    );

    const v0 = skillBundle("office-sql-analysis-v0", "1. Look at tables.\n2. Write query.");
    const v1 = skillBundle("office-sql-analysis-v0", "Overfitted bad v1 rule.");
    const v2 = skillBundle(
      "office-sql-analysis-v0",
      "1. Inspect sqlite_master schema.\n2. Cast floats with 1.0*.\n3. Verify /workspace/solution.sql.",
    );

    let liveSkill = v0;
    const pushedSkills: string[] = [];
    const adapterClient: Pick<
      AdapterClient,
      "getInfo" | "pullSkills" | "pushSkills" | "runEval" | "getEvalJob" | "pullTarget" | "pushTarget"
    > = {
      getInfo: async () => ({ source_id: "codex-local", capabilities: { eval: { run: false } } } as HarnessInfo),
      pullSkills: vi.fn(async () => ({
        skills: [liveSkill],
        hashes: { [liveSkill.name]: liveSkill.content_sha256 },
        pulled_at: NOW.toISOString(),
      })),
      pushSkills: vi.fn(async (_src, body) => {
        const applied = body.skills[0]!;
        liveSkill = applied;
        pushedSkills.push(applied.content_sha256);
        return {
          backup_id: `bak-${pushedSkills.length}`,
          applied: [applied.name],
          skipped: [],
          conflicts: [],
          diffs: [{ name: applied.name, added: [], modified: ["SKILL.md"], removed: [] }],
          bundle_hashes: { [applied.name]: applied.content_sha256 },
          trust_state: "active" as const,
        };
      }),
      runEval: vi.fn(),
      getEvalJob: vi.fn(),
      pullTarget: vi.fn(),
      pushTarget: vi.fn(),
    };

    const diagnosePrompts: string[] = [];
    const proposePrompts: string[] = [];
    let proposalCount = 0;
    const model: ExperimentModelClient = {
      completeJson: vi.fn(async (args) => {
        if (Array.isArray(JSON.parse(args.user).cases)) {
          diagnosePrompts.push(args.user);
          if (mode === "skillopt_project" || mode === "uepopt_project") {
            expect(args.system.includes("SkillOpt")).toBe(mode === "skillopt_project");
            return {
              summary: "Explore a verification step",
              clusters: [{
                label: "Check outputs", severity: "low", case_ids: ["CASE-001-sql-diag-fail"],
                evidence_summary: "The trace ends without validation.",
                attribution: { kind: "insufficient_evidence", evidence_refs: ["baseline:CASE-001-sql-diag-fail:1"],
                  hypothesis: "Cause unknown", preserve: [],
                  experiment: mode === "skillopt_project" && diagnosePrompts.length === 1 ? { edit: "Check the output" } : "Check the output before submission." },
              }],
            } as never;
          }
          if (mode === "insufficient_project" || (mode === "uncertain_revision_project" && diagnosePrompts.length === 2)) {
            const trial = JSON.parse(args.user).cases.find((c: { score: number }) => c.score < 100)?.trials?.[0];
            return {
              summary: "No confirmed rule defect",
              clusters: [{
                label: "Ambiguous feedback", severity: "low", case_ids: ["CASE-001-sql-diag-fail"],
                evidence_summary: "No independent reason to edit the instructions.",
                attribution: { kind: "insufficient_evidence", evidence_refs: [trial?.ref],
                  hypothesis: "The evaluator might be underspecified.", preserve: ["Preserve valid outputs."] },
              }],
            } as never;
          }
          if ((mode === "partial_project" && diagnosePrompts.length === 1) ||
              (mode === "invalid_rediagnosis_project" && diagnosePrompts.length > 1)) {
            return { clusters: [], summary: "Not classified" } as never;
          }
          return {
            summary: "SQL tasks fail on integer division and schema mismatch.",
            clusters: [
              {
                label: "Schema & precision",
                severity: "high",
                case_ids: ["CASE-001-sql-diag-fail"],
                evidence_summary: "Expected 12.5 got 12",
              },
              ...(mode === "mixed_attribution_project" ? [{
                label: "Audit", severity: "low", case_ids: ["CASE-002-sql-diag-pass"], evidence_summary: "Prior success.",
                attribution: { kind: "execution_lapse", evidence_refs: ["baseline:CASE-002-sql-diag-pass:1"],
                  hypothesis: "No missing instruction.", preserve: ["Keep successful verification."] },
              }] : []),
              ...(mode === "partial_project" ? [{
                label: "Checks", severity: "medium", case_ids: ["CASE-002-sql-diag-pass"], evidence_summary: "Missing check",
              }] : []),
            ],
          } as never;
        }
        proposePrompts.push(args.user);
        proposalCount += 1;
        const picked = proposalCount === 1 || mode === "duplicate_project" ? v1 : v2;
        return {
          rationale: proposalCount === 1 ? "Round 1 attempt" : "Round 2 verified fix",
          repairs: [{ cluster_id: mode === "invalid_project" ? "unknown" : "cluster-r1-1",
            change: "Review the calculation", expected_behavior: "Consistent totals" }],
          files: picked.files,
        } as never;
      }),
    };

    if (mode === "invalid_project") {
      model.completeJsonDetailed = async <T>(args: Parameters<ExperimentModelClient["completeJson"]>[0]) => ({
        value: await model.completeJson<T>(args), raw: "sensitive model content",
        metrics: { tokens: { input: 100, output: 5, cached_input: 70 } },
      });
    }

    let trialSeq = 0;
    const profile = isolated ? {
      model: "deepseek-flash", codexVersion: "0.178.0", apiKey: "test-only-key",
      url: "https://provider.invalid/openai", revision: "test",
    } : undefined;
    const broken = ({
      setup_timeout_project: "agent_setup_timeout", bad_grading_project: "grading_failed",
      missing_session_project: "missing_trajectory",
      exec_failure_project: "execution_failed", interrupted_project: "execution_failed",
    } as Record<string, string>)[mode];
    const rewritten = mode === "rewritten_trace_project" || mode === "rewritten_log_project";
    const hostReads = mode === "recorded_read_project" || mode === "altered_read_project" || rewritten;
    let recordedLog = "";
    const runHarborJob = vi.fn(async (input: HarborJobRunInput) => {
      expect(input.config.agents[0]?.kwargs.version).toBe(profile?.codexVersion);
      expect(JSON.stringify(input.config)).not.toMatch(/test-only-key|provider\.invalid/);
      const hasSkill = Boolean(input.config.agents[0]?.skills?.[0]);
      const skillMd = hasSkill
        ? fs.readFileSync(path.join(input.config.agents[0]!.skills![0]!, "SKILL.md"), "utf8")
        : "";
      const isV2 = skillMd.includes("Cast floats");
      const isV1 = skillMd.includes("Overfitted");

      for (const t of input.config.tasks) {
        const taskId = path.basename(t.path);
        for (let a = 0; a < input.config.n_attempts; a += 1) {
          trialSeq += 1;
          let reward = 0;
          if (mode === "skillopt_project" && taskId === "sql-diag-pass" && isV2) reward = 0.5;
          else if (taskId === "sql-diag-pass") reward = mode === "partial_project" || (regression && isV2) ? 0 : 1;
          else if (taskId === "sql-hold-pass") reward = isV1 && !observe ? 0 : 1;
          else if (taskId === "sql-diag-fail") reward = isV2 && !regression ? 1 : 0;
          else if (taskId === "sql-hold-fail") reward = isV1 || isV2 ? 1 : 0;

          writeHarborTrial({
            jobDir: input.jobDir,
            taskDir: t.path,
            trialName: `${taskId}__attempt${a + 1}`,
            sessionId: (mode === "legacy" || mode === "missing_session_project") && trialSeq === 1 ? "" : `harbor-sess-${trialSeq}`,
            reward: mode === "fixed_project" && reward === 1 && a === 0 ? 0.99996 : reward,
            verifierOutput: mode === "skillopt_project" ? String(reward) : reward === 1 ? "PASS: exact match" : "FAIL: Expected 12.5 got 12",
            modelName: input.config.agents[0]!.model_name,
          });
          const trial = path.join(input.jobDir, taskId + "__attempt" + (a + 1));
          if (broken && broken !== "missing_trajectory" && a === 0) {
            const file = path.join(trial, "result.json");
            const result = JSON.parse(fs.readFileSync(file, "utf8"));
            if (broken === "grading_failed") result.reward_valid = false;
            else {
              result.exception_info = { exception_type: broken === "agent_setup_timeout" ? "AgentSetupTimeoutError" : "RuntimeError",
                exception_message: "do-not-persist" };
              fs.unlinkSync(path.join(trial, "agent", "trajectory.json"));
            }
            fs.writeFileSync(file, JSON.stringify(result));
          }
          if (hostReads) {
            const file = path.join(trial, "agent", "trajectory.json");
            const trace = JSON.parse(fs.readFileSync(file, "utf8"));
            const args = { cmd: "cat /root/.agents/skills/" + v0.name + "/SKILL.md" + (a === 1 ? " && printf '\\n---\\n' && ls" : "") };
            const output = "Chunk ID: 5\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 30\nOutput:\n" +
              (mode === "altered_read_project" && isV2 && taskId === "sql-hold-fail" && a === 1 ? "wrong version\n" : skillMd) +
              (a === 1 ? "\n---\nworkspace\n" : "");
            trace.steps[1].tool_calls[0].arguments = args;
            trace.steps[1].observation.results[0].content = output;
            fs.writeFileSync(file, JSON.stringify(trace));
            const log = path.join(trial, "agent", "sessions", "2026", "12", "rollout-" + trace.session_id + ".jsonl");
            recordedLog = log;
            fs.writeFileSync(log, [
              { type: "session_meta", payload: { id: trace.session_id } },
              { type: "response_item", payload: { type: "function_call", name: "exec_command", status: "completed",
                call_id: "call_1", arguments: JSON.stringify(args) } },
              { type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output } },
            ].map(item => JSON.stringify(item)).join("\n") + "\n");
          }
          if (mode === "recovered_project") {
            const dir = path.join(input.jobDir, taskId + "__attempt" + (a + 1), "verifier");
            fs.writeFileSync(path.join(dir, "breakdown.json"), JSON.stringify([
              { name: "grade_checkpoint4", result: reward * 2, total: 2, reference: "never-forward-this" },
            ]));
          }
        }
      }
      if (mode === "interrupted_project") {
        await engine.controlProject(auth, path.basename(path.dirname(input.jobDir)), "pause");
        return { exitCode: 130, stdout: "", stderr: "not-for-review" };
      }
      await input.onPoll?.();
      if (mode === "rewritten_log_project") fs.writeFileSync(recordedLog, "{}\n");
      if (mode === "rewritten_trace_project") {
        const file = path.resolve(path.dirname(recordedLog), "../../../trajectory.json");
        const trace = JSON.parse(fs.readFileSync(file, "utf8"));
        trace.steps[1].tool_calls[0].arguments = { cmd: "pwd" };
        fs.writeFileSync(file, JSON.stringify(trace));
      }
      if (broken) {
        await input.onPoll?.();
        const current = repo.getExperiment(path.basename(path.dirname(input.jobDir)))!;
        expect(current.state.project).toMatchObject({
          trials: broken === "missing_trajectory" ? [expect.objectContaining({ status: "scored" })] : [expect.anything(), expect.anything()],
        });
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const fallbackEvaluate = vi.fn();
    const drivers = createHarborExperimentDrivers({
      dataDir,
      benchmarks,
      adapterClient,
      model,
      ingest,
      now: () => NOW,
      runHarborJob,
      profile,
      fallback: {
        evaluateSide: fallbackEvaluate,
        proposeCandidate: local ? createReferenceExperimentDrivers({
          adapterClient, benchmarks, model,
        }).proposeCandidate : async () => {
          const reply = await model.completeJson<{
            rationale: string;
            files: SkillBundle["files"];
          }>({ system: "propose", user: "{}" });
          const bundle = reply.files[0]!.content.includes("Overfitted") ? v1 : v2;
          return { skill_bundle: bundle, rationale: reply.rationale };
        },
      },
    });

    let releaseCandidate!: () => void;
    let bothStarted!: () => void;
    const holdoutStarted = new Promise<void>(resolve => { bothStarted = resolve; });
    const activeSides = new Set<string>();
    if (mode === "failed_holdout") {
      const evaluate = drivers.evaluateSide!;
      const gate = new Promise<void>((resolve) => { releaseCandidate = resolve; });
      drivers.evaluateSide = async (ctx) => {
        if (ctx.splitName === "diagnostic") return evaluate(ctx);
        activeSides.add(ctx.side);
        if (activeSides.size === 2) bothStarted();
        if (ctx.side === "baseline") throw new Error("baseline job failed");
        await gate;
        return evaluate(ctx);
      };
    }
    const deps = {
      repo,
      benchmarks,
      proofKeys,
      adapterClient: adapterClient as unknown as AdapterClient,
      eventBus,
      now: () => NOW,
      drivers,
      algorithms: { skillopt: drivers, uepopt: drivers },
      bundledAlgorithms: new Set(["skillopt", "uepopt"]),
    };
    const engine = new ExperimentEngine({
      ...deps, isolatedHarbor: profile,
      diagnosticPolicy: mode === "env_observe_project" ? "observe" : mode === "require_improvement" ? mode : "auto",
    });

    if (local) {
      auth.scopes = [...auth.scopes, "project:publish", "project:preview", "project:run"];
      repo.insertToken({ ...auth.token, scopes: [...auth.scopes], tokenHash: "fixture-token-hash" });
      const scope = "project_" + "a".repeat(64);
      const target_id = "skill:" + v0.name;
      const version = { digest: v0.content_sha256, binding_id: v0.name, generation: 1 };
      const target = { scope, target_id, path: ".agents/skills/" + v0.name + "/SKILL.md", version };
      // The host-read fixtures use actual parser output without injecting target evidence. The original
      // unconfirmed fixture still proves a score and ordinary tool use are insufficient.
      if (!comparison && !hostReads && !broken && mode !== "unconfirmed_project") {
        const evaluate = drivers.evaluateSide!;
        drivers.evaluateSide = async ctx => {
          if (ctx.side === "candidate" && mode === "uncertain_project") {
            throw new DOMException("No response", "TimeoutError");
          }
          const output = await evaluate(ctx);
          if ((mode === "recovered_project" && trialSeq === 10) ||
              (mode === "observe_project" && ctx.splitName === "holdout" && ctx.side === "baseline" && trialSeq <= 16)) {
            await engine.controlProject(auth, ctx.experiment.expId, "pause");
          }
          if (ctx.side === "candidate" && mode === "incomplete_project") {
            output.case_scores[0]!.runs[1]!.session_id = output.case_scores[0]!.runs[0]!.session_id;
          }
          const digest = output.agent_state_version;
          for (const item of output.case_scores) for (const run of item.runs) {
            const run_id = run.session_id;
            const entries = (["configured", "bound", "triggered", "acted"] as const).map(coverage => ({
              run_id, target_id, binding_id: version.binding_id, actual_digest: digest, expected_digest: digest,
              coverage, ...(coverage === "acted" ? { call_id: "fixture", record_index: 0 } : {}),
            }));
            run.run_id = run_id;
            run.target_run = {
              actual_binding: { ...version, digest }, target_evidence: entries,
              target_evidence_sha256: computeTargetEvidenceSha256(entries),
            };
          }
          return output;
        };
      }
      Object.assign(adapterClient, {
        getInfo: async () => ({
          source_id: "codex-local", capabilities: { eval: { run: false } },
          extensions: {
            project: { version: "1", worktree_id: auth.projectId },
            targets: { version: "1", scoped_subjects: true, scopes: [scope], kinds: ["skill"] },
          },
        }),
        projectCatalog: async () => ({ targets: [target] }),
        pullTarget: async () => ({
          target: { ...target, kind: "skill", locator: "skills/" + v0.name, contract_version: "1", binding_id: v0.name, current_version: version,
            capabilities: { observe: true, experiment: true }, operations: [{ type: "bind_artifact", schema: {} }] },
          asset: { kind: "skill", format: "skill-bundle/1", body: v0, digest: v0.content_sha256 },
          binding_version: version,
        }),
      });
      const ctx = {
        deps: { ...deps, experiments: engine, ingest, masterKey: Buffer.alloc(32), ssrfPolicy: {} } as ConsoleDeps,
        auth, source: repo.getSource("codex-local")!, query: { cwd: ".", range: "directory" as const },
        runtime: { runner: "harbor", provider: "openai", model_id: "deepseek-flash", revision: "test" },
      };
      const selection = { scope, target_id, benchmark_id: "office-sql-smoke",
        ...(mode === "uepopt_project" || mode === "rejected_project" || mode === "observe_project" ? { algorithm: "uepopt" } : {}),
        ...(observe ? { diagnostic_policy: "observe" } : {}) };
      if (comparison) {
        const optedIn = new BenchmarkStore(dataDir, true, true);
        const enabled = { ...ctx, deps: { ...ctx.deps, benchmarks: optedIn } };
        expect(await projectOperation(enabled, "plan", selection))
          .toMatchObject({ can_start: true, diagnostic: 3, holdout: 1 });
        expect(await projectOperation(ctx, "plan", selection)).toMatchObject({ can_start: false, reason: "comparison_only" });
        await expect(engine.createExperiment(auth, {
          source_id: "codex-local", benchmark_id: selection.benchmark_id, skill_name: v0.name,
        })).rejects.toMatchObject({ code: "comparison_only" });
      } else if (!repair) proposalCount = 1;
      const input = comparison ? { ...selection, candidate: v1.files[0]!.content } : selection;
      const instruction = path.join(taskDirs["sql-hold-pass"]!, "instruction.md");
      const original = fs.readFileSync(instruction);
      fs.copyFileSync(path.join(taskDirs["sql-diag-pass"]!, "instruction.md"), instruction);
      await expect(projectOperation(ctx, "plan", input)).rejects.toMatchObject({ code: "benchmark_drift" });
      fs.writeFileSync(instruction, original);
      expect(await projectOperation({ ...ctx, runtime: { ...ctx.runtime, ready: false } }, "plan", input))
        .toMatchObject({ can_start: false, reason: "missing_runner" });
      if (mode === "project") {
        const locked = new ExperimentEngine({ ...deps, isolatedHarbor: profile, diagnosticPolicy: "require_improvement" });
        await expect(projectOperation({ ...ctx, deps: { ...ctx.deps, experiments: locked } }, "plan",
          { ...input, diagnostic_policy: "observe" })).rejects.toMatchObject({ code: "invalid_request" });
      }
      const preview = await projectOperation(ctx, "plan", input);
      expect(preview).toMatchObject({ diagnostic: comparison ? 3 : 2, holdout: comparison ? 1 : 2,
        can_start: true, max_trials: comparison ? 16 : 20, retry_trials: comparison ? 0 : 4 });
      const request = { ...input, max_trials: preview.max_trials, plan_id: preview.plan_id };
      if (mode === "skillopt_project") {
        const custom = new ExperimentEngine({ ...deps, isolatedHarbor: profile, algorithms: {}, bundledAlgorithms: new Set() });
        const external = { ...ctx, deps: { ...ctx.deps, experiments: custom } };
        await expect(projectOperation(external, "start", request)).rejects.toMatchObject({ code: "project_changed" });
      }
      if (!comparison) {
        await expect(projectOperation(ctx, "start", { ...request, max_trials: 16 }))
          .rejects.toMatchObject({ code: "project_changed" });
        if (mode !== "env_observe_project") {
          await expect(projectOperation(ctx, "start", { ...request, diagnostic_policy: observe ? "auto" : "observe" }))
            .rejects.toMatchObject({ code: "project_changed" });
        }
      }
      const grader = path.join(taskDirs["sql-hold-pass"]!, "verifier.py");
      fs.writeFileSync(grader, "# changed after planning");
      await expect(projectOperation(ctx, "start", request)).rejects.toMatchObject({ code: "project_changed" });
      fs.unlinkSync(grader);
      const { exp_id } = await projectOperation(ctx, "start", request);
      await engine.flushActiveRuns();
      if (mode === "observe_project") {
        const paused = await projectOperation(ctx, "show", { exp_id });
        expect(paused).toMatchObject({ status: "paused", stage: "holdout_eval" });
        const legacy = repo.getExperiment(String(exp_id))!;
        const recovery = projectPlan(legacy)!.recovery!;
        delete recovery.selection;
        recovery.attempts[0]!.reason = "diagnosed_cases_not_improved";
        repo.upsertExperiment(legacy);
        const upgraded = new ExperimentEngine({ ...deps, isolatedHarbor: profile });
        await upgraded.controlProject(auth, String(exp_id), "resume");
        await upgraded.flushActiveRuns();
      }
      if (mode === "recovered_project") {
        const paused = await projectOperation(ctx, "show", { exp_id });
        expect(paused).toMatchObject({ status: "paused", stage: "propose", attempt: 2, completed: 10 });
        expect(paused.attempts).toHaveLength(1);
        expect(paused.statistics).toMatchObject({ diagnostic: { comparisons: [
          { attempt: 1, paired_cases: 2 }, { attempt: 2, paired_cases: 1 },
        ] }, holdout: null });
        expect(JSON.stringify(paused)).not.toContain("Overfitted");
        const unavailable = new ExperimentEngine({ ...deps, isolatedHarbor: profile, algorithms: {}, bundledAlgorithms: new Set() });
        await expect(unavailable.controlProject(auth, String(exp_id), "resume"))
          .rejects.toMatchObject({ code: "unsupported_capability" });
        const restarted = new ExperimentEngine({ ...deps, isolatedHarbor: profile });
        const resumed = await restarted.controlProject(auth, String(exp_id), "resume");
        expect(resumed.run_id).toBe(paused.run_id);
        await restarted.flushActiveRuns();
      }
      const result = await projectOperation(ctx, "review", { exp_id });
      const summary = await projectOperation(ctx, "show", { exp_id });
      expect(JSON.stringify(summary)).not.toMatch(/Overfitted|Inspect sqlite_master|Expected 12.5|test-only-key/);
      expect(summary).not.toHaveProperty("findings");
      expect(summary).not.toHaveProperty("model_calls");
      expect(summary).not.toHaveProperty("trials");
      expect(summary).not.toHaveProperty("baseline_evidence");
      expect(summary.statistics).toHaveProperty("diagnostic.planned_cases", preview.diagnostic);
      if (comparison) {
        expect(result.trials).toContainEqual(expect.objectContaining({ score: 100, unrounded_score: 99.996 }));
        expect(result.statistics).toMatchObject({
          diagnostic: { comparisons: [{ attempt: 1, paired_cases: 3, baseline: { perfect_trials: 1 } }] },
          holdout: { comparisons: [{ attempt: 1, paired_cases: 1 }] },
        });
      }
      expect(summary.statistics).not.toHaveProperty("diagnostic.cases");
      expect(summary.statistics).not.toHaveProperty("holdout.cases");
      expect(JSON.stringify(summary.statistics)).not.toMatch(/sql-diag|sql-hold|harbor-sess|never-forward-this/);
      expect(JSON.stringify(result.baseline_evidence ?? [])).not.toMatch(/verifier_tail|tool_calls|exec_command|never-forward-this/);
      if (broken) {
        expect(result.statistics).toMatchObject({ diagnostic: {
          versions: [{ attempt: 0, scored_trials: 1, complete_cases: 0 }], comparisons: [],
          cases: expect.arrayContaining([expect.objectContaining({ versions: [
            expect.objectContaining({ scores: [0], failures: [broken], statistics: null }),
          ] })]),
        }, holdout: null });
        expect(result).toMatchObject({ completed: 0, proof_issued: false, can_apply: false,
          trial_counts: { recorded: 2, scored: 1, invalid: mode === "interrupted_project" ? 0 : 1 },
          trials: expect.arrayContaining([expect.objectContaining({ failure: broken, score: null }),
            expect.objectContaining({ status: "scored", score: 0 })]),
          evaluation_failure: { reason: broken, stop_requested: mode === "interrupted_project" } });
        expect(summary).not.toHaveProperty("trials");
        expect(JSON.stringify(result)).not.toMatch(/do-not-persist|not-for-review/);
        expect(trialSeq).toBe(2);
        if (mode === "interrupted_project") {
          expect(result).toMatchObject({ status: "paused", pause_reason: "evaluation_unconfirmed",
            trial_counts: { interrupted: 1 }, evaluation_failure: { exit_code: 130 } });
          await expect(projectOperation(ctx, "resume", { exp_id })).rejects.toMatchObject({ code: "project_changed" });
          expect(await projectOperation(ctx, "cancel", { exp_id })).toMatchObject({ status: "cancelled",
            trial_counts: { recorded: 2, scored: 1 }, evaluation_failure: { stop_requested: true } });
        } else expect(result.status).toBe("failed");
        return;
      }
      if (rewritten) {
        expect(result.statistics).toMatchObject({ diagnostic: {
          versions: [{ scored_trials: 2, complete_cases: 0 }], comparisons: [],
        } });
        expect(result).toMatchObject({ status: "failed", completed: 0, trial_counts: { recorded: 2, scored: 2 },
          evaluation_failure: { reason: "incomplete_result" }, proof_issued: false, can_apply: false });
        expect(adapterClient.pushTarget).not.toHaveBeenCalled();
        return;
      }
      if (hostReads) {
        expect(result).toMatchObject({ trial_counts: { recorded: 16, scored: 16 }, completed: 16 });
        if (mode === "recorded_read_project") {
          expect(result).toMatchObject({ gate: "approved", proof_issued: true, can_apply: true });
          expect(await engine.exportProofBundle(auth, String(exp_id), 1)).toBeTruthy();
        } else {
          expect(result).toMatchObject({ gate: "inconclusive", reasons: ["target_execution_unconfirmed"],
            proof_issued: false, can_apply: false });
          await expect(engine.exportProofBundle(auth, String(exp_id), 1)).rejects.toMatchObject({ code: "proof_not_available" });
        }
        expect(adapterClient.pushTarget).not.toHaveBeenCalled();
        return;
      }
      if (repair) {
        const archive = engine.getSupersededAttempts(auth, String(exp_id), 1).attempts;
        expect(archive).toHaveLength(1);
        expect(archive[0]).toMatchObject({ status: "diagnostic_rejected", stages: { holdout_eval: { status: "skipped" } } });
        expect(repo.listRoundRuns(String(exp_id), 1)[0]?.events.filter(
          e => (e as { event: string }).event === "diagnostic.retry")).toHaveLength(1);
      }
      if (observe || mode === "env_observe_project") {
        expect(repo.listRoundRuns(String(exp_id), 1)[0]?.events).not.toContainEqual(expect.objectContaining({ event: "proof.issued" }));
        await expect(engine.deployRound(auth, String(exp_id), 1, {
          candidate_hash: (observe ? v1 : v2).content_sha256,
        })).rejects.toMatchObject({ code: "project_changed" });
        expect(adapterClient.pushTarget).not.toHaveBeenCalled();
      }
      if (mode === "skillopt_project") {
        expect(result).toMatchObject({ status: "completed", completed: 16, gate: "approved", proof_issued: true,
          retries: [{ stage: "diagnose", reason: "invalid_clusters" }], can_apply: true,
          diagnostic: { baseline: { score: 50 }, candidate: { score: 75 } },
          regressions: [{ split: "diagnostic", baseline_score: 100, candidate_score: 50 }] });
        expect(JSON.parse(proposePrompts[0]!).clusters[0].attribution.experiment).toContain("Check the output");
        expect(result.baseline_evidence).toEqual(expect.arrayContaining([
          expect.objectContaining({ trials: [expect.objectContaining({ quality: "score_only" }), expect.anything()] }),
        ]));
        return;
      }
      if (mode === "uepopt_project") {
        expect(result).toMatchObject({ algorithm: "uepopt", result: "diagnosis_only", completed: 4, proof_issued: false });
        expect(proposePrompts).toHaveLength(0);
        return;
      }
      if (mode === "insufficient_project") {
        expect(result).toMatchObject({ status: "completed", result: "diagnosis_only", completed: 4,
          gate: null, retries: [], attempts: [], proof_issued: false, can_apply: false,
          holdout: { baseline: null, candidate: null } });
        expect(result.findings).toMatchObject([{ attribution: { kind: "insufficient_evidence" } }]);
        expect(JSON.parse(diagnosePrompts[0]!).current_skill).toEqual(v0.files[0]!.content);
        expect(result.baseline_evidence).toEqual(expect.arrayContaining([
          expect.objectContaining({ case_id: "CASE-001-sql-diag-fail", trials: [
            expect.objectContaining({ score: 0, quality: "text" }),
            expect.objectContaining({ score: 0, quality: "text" }),
          ] }),
        ]));
        expect(adapterClient.pushTarget).not.toHaveBeenCalled();
        expect(proposePrompts).toHaveLength(0);
        expect(trialSeq).toBe(4);
        return;
      }
      if (mode === "uncertain_revision_project") {
        expect(result).toMatchObject({ status: "completed", selected_attempt: 1, completed: 16,
          retries: [], proof_issued: false, can_apply: false, holdout: { candidate: { score: 100 } } });
        expect(proposePrompts).toHaveLength(1);
        return;
      }
      if (mode === "mixed_attribution_project") {
        expect(result.findings).toHaveLength(2);
        const proposal = JSON.parse(proposePrompts[0]!);
        expect(proposal.clusters).toHaveLength(1);
        expect(proposal.preserve).toContain("Keep successful verification.");
        expect(result).toMatchObject({ status: "completed", completed: 16, retries: [] });
        return;
      }
      if (mode === "env_observe_project") {
        expect(result).toMatchObject({ status: "completed", completed: 16, diagnostic_policy: "observe",
          reasons: ["observation_only"], proof_issued: false, can_apply: false, gate: null, result: "compared" });
        expect(trialSeq).toBe(16);
        return;
      }
      if (mode === "partial_project") {
        expect(result).toMatchObject({ status: "completed", completed: 16, proof_issued: true,
          retries: [{ stage: "diagnose", attempt: 1, reason: "invalid_clusters" }],
          attempts: [{ score: 50 }], diagnostic: { baseline: { score: 0 } } });
        expect(diagnosePrompts).toHaveLength(2);
        expect(proposePrompts).toHaveLength(1);
        expect(JSON.parse(proposePrompts[0]!).clusters).toHaveLength(2);
        expect(trialSeq).toBe(16);
        return;
      }
      if (mode === "invalid_rediagnosis_project") {
        expect(result).toMatchObject({ completed: 16, gate: "rejected", retry_exhausted: "invalid_clusters",
          proof_issued: false, can_apply: false, candidate: v1.files[0]!.content, selected_attempt: 1 });
        expect(diagnosePrompts).toHaveLength(4);
        expect(proposePrompts).toHaveLength(1);
        return;
      }
      if (mode === "uncertain_project") {
        expect(result).toMatchObject({ status: "paused", pause_reason: "evaluation_unconfirmed", completed: 4 });
        await expect(projectOperation(ctx, "resume", { exp_id })).rejects.toMatchObject({ code: "project_changed" });
        expect(await projectOperation(ctx, "cancel", { exp_id })).toMatchObject({ status: "cancelled" });
        expect(proposePrompts).toHaveLength(1);
        return;
      }
      if (mode === "incomplete_project") {
        expect(result).toMatchObject({ status: "failed", completed: 8, proof_issued: false });
        expect(proposePrompts).toHaveLength(1);
        return;
      }
      expect(repo.listRoundRuns(String(exp_id), 1)[0]?.error).toBeFalsy();
      if (mode === "invalid_project") {
        expect(proposePrompts).toHaveLength(3);
        expect(proposePrompts[1]).toContain("cluster_id");
        expect(result).toMatchObject({ status: "completed", result: "gate_rejected", completed: 4,
          proof_issued: false, can_apply: false, reasons: ["invalid_repairs"],
          model_calls: [{ stage: "diagnose", outcome: "ok" },
            ...[0, 1, 2].map(retry => ({ stage: "propose", attempt: 1, retry, outcome: "invalid_repairs" }))] });
        expect(summary).toMatchObject({ token_usage: { model: { count: 4, input: 400, cached_input: 280,
          uncached_input: 120, output: 20, missing_usage: 0, missing_cache_split: 0 } } });
        expect(JSON.stringify(result)).not.toContain("sensitive model content");
        expect(result.statistics).toMatchObject({
          diagnostic: { versions: [{ attempt: 0 }], comparisons: [] }, holdout: null,
          resources: expect.arrayContaining([
            expect.objectContaining({ stage: "diagnose", attempt: 1, count: 1, input: 100 }),
            expect.objectContaining({ stage: "propose", attempt: 1, count: 3, cached_input: 210, output: 15 }),
          ]),
        });
        return;
      }
      if (repair) {
        expect(diagnosePrompts).toHaveLength(2);
        expect(proposePrompts).toHaveLength(mode === "duplicate_project" ? 3 : 2);
        expect(repo.listRoundRuns(String(exp_id), 1)).toHaveLength(1);
        for (const prompt of [diagnosePrompts[1]!, proposePrompts[1]!]) {
          const feedback = JSON.parse(prompt).retry_feedback;
          if (mode === "recovered_project") {
            const candidate = feedback.previous.cases.find((c: { candidate: number }) => c.candidate === 0);
            expect(candidate.trials).toHaveLength(2);
            expect(candidate.trials[1].feedback.checks[0]).toMatchObject({ id: "grade_checkpoint4", earned: 0, possible: 2 });
            expect(candidate.statistics.sample_variance).toBe(0);
            expect(prompt).not.toContain("never-forward-this");
            expect(JSON.parse(diagnosePrompts[0]!).cases[0].trials[0].feedback.quality).toBe("structured");
          }
          expect(feedback.previous.skill).toContain("Overfitted");
          expect(feedback.previous.cases).toHaveLength(2);
          expect(feedback.previous.cases).toContainEqual(expect.objectContaining({
            baseline: 0, candidate: 0, grader_feedback: expect.arrayContaining([expect.stringContaining("Expected 12.5 got 12")]),
          }));
          expect(prompt).not.toContain("sql-hold");
        }
        expect(result.attempts).toHaveLength(mode === "duplicate_project" ? 1 : 2);
        expect(result).toMatchObject({ status: "completed", max_trials: 20 });
        expect((await projectOperation(ctx, "start", request)).run_id).toBe(result.run_id);
        if (mode === "recovered_project") {
          expect(result).toMatchObject({ completed: 20, gate: "approved", proof_issued: true, can_apply: true,
            selected_attempt: 2, candidate: v2.files[0]!.content,
            attempts: [{ candidate: v1.files[0]!.content, score: 50 }, { score: 100 }] });
          expect(trialSeq).toBe(20);
          expect(result.statistics).toMatchObject({
            diagnostic: { comparisons: [
              { attempt: 1, paired_cases: 2, unchanged: 2 },
              { attempt: 2, paired_cases: 2, improved: 1, unchanged: 1, regressed: 0, full_rate_delta_pp: 50 },
            ] },
            holdout: { comparisons: [{ attempt: 2, paired_cases: 2, full_rate_delta_pp: 50 }] },
          });
          expect(result.trial_counts).toEqual({ recorded: 20, scored: 20, interrupted: 0, invalid: 0, unconfirmed: 0 });
          expect(new Set((result.trials as Array<{trial_id: string}>).map(t => t.trial_id)).size).toBe(20);
        } else if (observe) {
          expect(result).toMatchObject({ gate: "rejected", proof_issued: false, can_apply: false,
            selected_attempt: 1, candidate: v1.files[0]!.content, holdout: { baseline: { score: 50 }, candidate: { score: 100 } } });
          expect(trialSeq).toBe(mode === "duplicate_project" ? 16 : 20);
          if (mode === "observe_project") {
            expect(result.reasons).toEqual(["diagnosed_cases_not_improved"]);
            expect(result.statistics).toMatchObject({
              diagnostic: { comparisons: [{ attempt: 1, unchanged: 2 }, { attempt: 2, regressed: 1 }] },
              holdout: { comparisons: [{ attempt: 1, paired_cases: 2 }] },
            });
            expect(result.attempts).toMatchObject([{ score: 50 }, { score: 0, candidate: v2.files[0]!.content }]);
          } else {
            expect(result).toMatchObject({ retry_exhausted: "unchanged_skill",
              retries: [{ stage: "propose", attempt: 2, reason: "unchanged_skill" }] });
          }
          expect(repo.listTargetVersions("codex-local", scope, target_id).find(v => v.expId === exp_id)?.assetDigest)
            .toBe(v1.content_sha256);
          await expect(engine.exportProofBundle(auth, String(exp_id), 1)).rejects.toMatchObject({ code: "proof_not_available" });
          await expect(projectOperation(ctx, "apply", { exp_id })).rejects.toMatchObject({ code: "project_changed" });
        } else {
          expect(result).toMatchObject({ completed: 12, gate: "rejected", reasons: ["diagnostic_regression"],
            holdout: { baseline: null, candidate: null }, proof_issued: false, can_apply: false });
          expect(trialSeq).toBe(12);
        }
        return;
      }
      if (mode === "unconfirmed_project") {
        expect(result).toMatchObject({ status: "completed", completed: 16, gate: "inconclusive",
          proof_issued: false, can_apply: false, reasons: ["target_execution_unconfirmed"] });
        expect(trialSeq).toBe(16);
        return;
      }
      expect(result).toMatchObject({ status: "completed", completed: 16, proof_issued: !comparison,
        gate: comparison ? null : "approved", candidate: (comparison ? v1 : v2).files[0]!.content });
      expect(adapterClient.pullSkills).not.toHaveBeenCalled();
      expect(trialSeq).toBe(16);
      if (comparison) {
        expect(model.completeJson).not.toHaveBeenCalled();
        expect(result).toMatchObject({ can_apply: false, result: "compared", regressions: [{ split: "holdout" }] });
      } else {
        expect(diagnosePrompts[0]).toContain("Expected 12.5 got 12");
        expect(diagnosePrompts[0]).not.toContain("sql-hold");
      }
      return;
    }
    const created = await engine.createExperiment(auth, {
      source_id: "codex-local",
      benchmark_id: "office-sql-smoke",
      skill_name: "office-sql-analysis-v0",
      runs_per_case: 2,
      runtime: { provider: "openai", model_id: "deepseek-flash", thinking: "low" },
    });
    const expId = String(created.exp_id);
    if (isolated) {
      expect(JSON.stringify(repo.getExperiment(expId))).not.toMatch(/test-only-key|provider\.invalid/);
      await expect(engine.createExperiment(auth, {
        source_id: "codex-local", benchmark_id: "office-sql-smoke", skill_name: v0.name,
        runtime: { model_id: "wrong-model" },
      })).rejects.toMatchObject({ code: "invalid_request" });
    }

    // Round 1: candidate v1 causes regression on sql-hold-pass -> gate_rejected
    const r1Run = await engine.startStageRun(auth, expId, 1, "auto", "first_start");
    if (mode === "failed_holdout") {
      try {
        // The diagnostic work before holdout can exceed the polling timeout on Windows.
        // Fail promptly if the run exits before both sides have actually been dispatched.
        await Promise.race([holdoutStarted, engine.flushActiveRuns()]);
        expect(activeSides).toEqual(new Set(["baseline", "candidate"]));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(engine.getRunForSubscriber(auth, r1Run.run_id).run.status).toBe("running");
      } finally {
        releaseCandidate();
        await engine.flushActiveRuns();
      }
      const { run, events } = engine.getRunForSubscriber(auth, r1Run.run_id);
      expect(run).toMatchObject({ status: "failed", error: { message: "baseline job failed" } });
      expect(events.at(-1)?.event).toBe("run.failed");
      expect(events.some((e) => e.event === "proof.issued")).toBe(false);
      return;
    }
    await engine.flushActiveRuns();

    const r1Overview = (await engine.getExperimentOverview(auth, expId)).overview as {
      status: string;
      rounds: Array<{ round: number; status: string; gate_status: string; gate_reasons: string[] }>;
    };
    const r1 = r1Overview.rounds.find((r) => r.round === 1)!;
    if (mode === "require_improvement") {
      expect(r1Overview.status).toBe("failed");
      expect(r1).toMatchObject({ stages: { propose: { status: "failed" }, holdout_eval: { status: "pending" } } });
      expect(runHarborJob).toHaveBeenCalledTimes(2);
      expect(engine.getRunForSubscriber(auth, r1Run.run_id).run.error).toMatchObject({
        code: "stage_precondition_failed", message: expect.stringContaining("did not improve"),
      });
      return;
    }
    expect(r1Overview.status).toBe("gate_rejected");
    expect(r1.gate_status).toBe("rejected");
    if (isolated) {
      await expect(new ExperimentEngine(deps).startStageRun(auth, expId, 1, "propose"))
        .rejects.toMatchObject({ code: "unsupported_capability" });
      await expect(new ExperimentEngine({ ...deps, isolatedHarbor: { model: "deepseek-flash" } })
        .startStageRun(auth, expId, 1, "propose")).rejects.toMatchObject({ code: "unsupported_capability" });
    }
    expect(r1.gate_reasons.some((reason) => reason.startsWith("regressions_present"))).toBe(true);
    expect(fallbackEvaluate).not.toHaveBeenCalled();

    // Verifier stdout & tool calls reached diagnosis prompt
    expect(diagnosePrompts[0]).toContain("Expected 12.5 got 12");
    expect(diagnosePrompts[0]).toContain("exec_command");

    // Harbor case.completed events were emitted
    const r1Events = engine.getRunForSubscriber(auth, r1Run.run_id).events;
    expect(r1Events.some((e) => e.event === "case.completed")).toBe(true);

    // Trials were persisted into rsi_sessions + blobs + pins
    const sessions = repo.listSessions({ projectId: "p1" });
    expect(sessions.items.length).toBeGreaterThanOrEqual(10);
    if (mode === "legacy") expect(sessions.items.some(s => s.sessionId.startsWith("harbor-" + expId + "-r1-"))).toBe(true);
    const pins = db.prepare("SELECT COUNT(*) AS c FROM rsi_revision_pins").get() as { c: number };
    expect(pins.c).toBeGreaterThanOrEqual(4);

    // Rejected v1 cannot be deployed and live skill stays v0
    await expect(
      engine.deployRound(auth, expId, 1, { candidate_hash: v1.content_sha256 }),
    ).rejects.toMatchObject({ code: "verification_gate_failed" });
    expect(liveSkill.content_sha256).toBe(v0.content_sha256);
    expect(pushedSkills).toHaveLength(0);

    // Round 2: candidate v2 improves holdout without regression -> approved & deployed
    await engine.startNextRound(auth, expId);
    await engine.startStageRun(auth, expId, 2, "auto");
    await engine.flushActiveRuns();

    const r2Overview = (await engine.getExperimentOverview(auth, expId)).overview as {
      status: string;
      rounds: Array<{ round: number; status: string; gate_status: string }>;
    };
    const r2 = r2Overview.rounds.find((r) => r.round === 2)!;
    expect(r2Overview.status).toBe("awaiting_deploy");
    expect(r2.gate_status).toBe("approved");

    const deployed = await engine.deployRound(auth, expId, 2, {
      candidate_hash: v2.content_sha256,
    });
    expect(deployed.gate_decision).toBe("approved");
    expect(liveSkill.content_sha256).toBe(v2.content_sha256);
    expect(pushedSkills).toEqual([v2.content_sha256]);

    // Both v1 (rejected) and v2 (deployed) remain in rsi_target_versions
    const versions = repo.listTargetVersions("codex-local", "default", "skill:office-sql-analysis-v0");
    expect(versions.map((v) => v.assetDigest)).toEqual(
      expect.arrayContaining([v0.content_sha256, v1.content_sha256, v2.content_sha256]),
    );
    } finally {
      db.close();
    }
  });

  it("falls back for non-Harbor benchmarks and scales fractional Harbor rewards", async () => {
    const dataDir = mkTemp("rsi-harbor-fallback-");
    const harborRoot = mkTemp("rsi-harbor-frac-");
    const taskDirs = writeFakeHarborTasks(harborRoot);
    const benchmarks = new BenchmarkStore(dataDir);
    await benchmarks.importBenchmark(
      "p1",
      {
        format: "harbor_ref",
        benchmark_id: "frac-bench",
        source_dir: harborRoot,
        tasks: Object.entries(taskDirs)
          .slice(0, 2)
          .map(([task_id, task_dir]) => ({
            task_id,
            task_dir,
            instruction: `Solve ${task_id}`,
            task_toml: `[metadata]\nrsi_task_id = "${task_id}"\n`,
          })),
      },
      NOW.toISOString(),
      () => false,
    );

    const fallbackEval = vi.fn(async () => ({
      agent_state_version: "absent",
      case_scores: [],
      metrics: { score: 0, cost_usd: 0, duration_ms: 0, tokens: { input: 0, output: 0 } },
      data_coverage: {
        sessions: 0,
        excluded_sessions: 0,
        domains: {
          messages: { available: 0, partial: 0, unavailable: 0, unknown: 0 },
          tool_calls: { available: 0, partial: 0, unavailable: 0, unknown: 0 },
          skill_usage: { available: 0, partial: 0, unavailable: 0, unknown: 0 },
          subagents: { available: 0, partial: 0, unavailable: 0, unknown: 0 },
          raw_log: { available: 0, partial: 0, unavailable: 0, unknown: 0 },
        },
      },
    }));

    let fault = "";
    const drivers = createHarborExperimentDrivers({
      dataDir,
      benchmarks,
      adapterClient: { pullSkills: vi.fn() } as unknown as Pick<AdapterClient, "pullSkills">,
      model: { completeJson: vi.fn() },
      now: () => NOW,
      runHarborJob: async (input) => {
        const rewards = [0.959, 1];
        let i = 0;
        for (const t of input.config.tasks) {
          for (let a = 0; a < input.config.n_attempts; a += 1) {
            writeHarborTrial({
              jobDir: input.jobDir,
              taskDir: t.path,
              trialName: `${path.basename(t.path)}__${a}`,
              sessionId: `frac-${i}`,
              reward: rewards[i % 2]!,
              verifierOutput: "ok",
              modelName: "deepseek-flash",
            });
            const trial = path.join(input.jobDir, `${path.basename(t.path)}__${a}`);
            const resultFile = path.join(trial, "result.json");
            const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
            if (fault === "missing") {
              fs.unlinkSync(path.join(trial, "verifier", "reward.txt"));
              delete result.verifier_result;
            }
            if (fault === "invalid") result.reward_valid = false;
            if (fault === "exception") result.exception_info = { exception_message: "private" };
            if (fault === "unfinished") result.finished_at = null;
            if (fault === "trajectory") fs.unlinkSync(path.join(trial, "agent", "trajectory.json"));
            fs.writeFileSync(resultFile, JSON.stringify(result));
            if (fault === "extra" && a === 0) fs.cpSync(trial, trial + "-extra", { recursive: true });
            i += 1;
          }
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      fallback: { evaluateSide: fallbackEval },
    });

    const expStub = {
      expId: "exp-frac",
      projectId: "p1",
      sourceId: "src-1",
      agentId: null,
      benchmarkId: "official-other",
      benchmarkContentSha256: "a".repeat(64),
      skillName: "s",
      evalEnvironment: "target_harness" as const,
      runsPerCase: 2,
      runtime: { provider: "openai", model_id: "deepseek-flash", thinking: "low" },
      gatePolicy: "score_strict" as const,
      splitLocked: false,
      currentRound: 1,
      status: "created",
      state: {},
      etag: "",
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    };

    await expect(drivers.checkEvaluation!({
      experiment: { ...expStub, benchmarkId: "frac-bench" },
      source: source("src-1", "p1"),
    })).rejects.toThrow("push-only");
    await expect(drivers.checkEvaluation!({
      experiment: { ...expStub, benchmarkId: "frac-bench", evalEnvironment: "platform_mirror",
        runtime: { ...expStub.runtime, model_id: "default-model" } },
      source: source("src-1", "p1"),
    })).rejects.toThrow("explicit evaluation model");
    await drivers.evaluateSide!({
      experiment: expStub,
      source: source("src-1", "p1"),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [],
      skillBundle: null,
    });
    expect(fallbackEval).toHaveBeenCalledTimes(1);

    const evaluate = () => drivers.evaluateSide!({
      experiment: { ...expStub, benchmarkId: "frac-bench", evalEnvironment: "platform_mirror" },
      source: source("src-1", "p1"),
      round: 1,
      splitName: "diagnostic",
      side: "baseline",
      cases: [
        { case_id: "CASE-001-sql-diag-fail", statement: "x", rubric: "r", workspace_files: [] },
      ],
      skillBundle: null,
    });
    const out = await evaluate();
    expect(out.case_scores[0]?.score).toBe(97.95);
    expect(out.metrics.tokens).toEqual({ input: 2400, output: 300 });

    for (fault of ["missing", "invalid", "exception", "unfinished", "extra", "trajectory"]) {
      await expect(evaluate(), fault).rejects.toMatchObject({ code: "source_unavailable" });
    }

    const datasetMeta = parseHarborDatasetToml(
      [
        "[dataset]",
        "name = 'office #1'",
        "description = 'Fix C# bug #12'",
        "[[tasks]]",
        'digest = "sha256:abc"',
        'name = "rsi-office/t1"',
      ].join("\n"),
    );
    expect(datasetMeta.name).toBe("office #1");
    expect(datasetMeta.description).toBe("Fix C# bug #12");
    expect(datasetMeta.digests["rsi-office/t1"]).toBe("sha256:abc");

    const taskMeta = parseHarborTaskToml("[metadata]\nrsi_task_id = 'id-#1'\n");
    expect(taskMeta.task_id).toBe("id-#1");

    await expect(
      benchmarks.importBenchmark(
        "p1",
        {
          format: "harbor_ref",
          benchmark_id: "asym-split",
          source_dir: harborRoot,
          tasks: [
            {
              task_id: "sql-diag-fail",
              task_dir: taskDirs["sql-diag-fail"]!,
              split: "train",
              instruction: "a",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-diag-pass",
              task_dir: taskDirs["sql-diag-pass"]!,
              split: "test",
              instruction: "b",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-hold-fail",
              task_dir: taskDirs["sql-hold-fail"]!,
              split: "test",
              instruction: "c",
              task_toml: "[metadata]\n",
            },
            {
              task_id: "sql-hold-pass",
              task_dir: taskDirs["sql-hold-pass"]!,
              split: "test",
              instruction: "d",
              task_toml: "[metadata]\n",
            },
          ],
        },
        NOW.toISOString(),
        () => false,
      ),
    ).rejects.toMatchObject({ name: "BenchmarkError" });

    await expect(
      drivers.evaluateSide!({
        experiment: { ...expStub, benchmarkId: "frac-bench", evalEnvironment: "target_harness" },
        source: source("src-push-only", "p1", { connectionModes: ["push"] }),
        round: 1,
        splitName: "diagnostic",
        side: "baseline",
        cases: [
          { case_id: "CASE-001-sql-diag-fail", statement: "x", rubric: "r", workspace_files: [] },
        ],
        skillBundle: null,
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
  });
});
