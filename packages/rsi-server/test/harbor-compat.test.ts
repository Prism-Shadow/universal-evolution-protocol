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
import { openRsiDatabase } from "../src/db.js";
import { createHarborExperimentDrivers, type HarborJobRunInput } from "../src/experiments/drivers/harbor.js";
import { ExperimentEngine } from "../src/experiments/engine.js";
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

  it.each(["legacy", "isolated", "require_improvement", "failed_holdout", "project", "fixed_project", "unconfirmed_project"])("enforces Harbor gates in %s mode", async (mode) => {
    const isolated = mode !== "legacy";
    const local = mode.endsWith("project");
    const comparison = mode === "fixed_project";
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
    let proposalCount = 0;
    const model: ExperimentModelClient = {
      completeJson: vi.fn(async (args) => {
        if (args.system.includes("diagnose")) {
          diagnosePrompts.push(args.user);
          return {
            summary: "SQL tasks fail on integer division and schema mismatch.",
            clusters: [
              {
                label: "Schema & precision",
                severity: "high",
                case_ids: ["CASE-001-sql-diag-fail"],
                evidence_summary: "Expected 12.5 got 12",
              },
            ],
          } as never;
        }
        proposalCount += 1;
        const picked = proposalCount === 1 ? v1 : v2;
        return {
          rationale: proposalCount === 1 ? "Round 1 attempt" : "Round 2 verified fix",
          files: picked.files,
        } as never;
      }),
    };

    let trialSeq = 0;
    const profile = isolated ? {
      model: "deepseek-flash", codexVersion: "0.178.0", apiKey: "test-only-key",
      url: "https://provider.invalid/openai", revision: "test",
    } : undefined;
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
          if (taskId === "sql-diag-pass") reward = 1;
          else if (taskId === "sql-hold-pass") reward = isV1 ? 0 : 1;
          else if (taskId === "sql-diag-fail") reward = isV2 ? 1 : 0;
          else if (taskId === "sql-hold-fail") reward = isV1 || isV2 ? 1 : 0;

          writeHarborTrial({
            jobDir: input.jobDir,
            taskDir: t.path,
            trialName: `${taskId}__attempt${a + 1}`,
            sessionId: `harbor-sess-${trialSeq}`,
            reward,
            verifierOutput: reward === 1 ? "PASS: exact match" : "FAIL: Expected 12.5 got 12",
            modelName: input.config.agents[0]!.model_name,
          });
        }
      }
      await input.onPoll?.();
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
        proposeCandidate: async () => {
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
    const activeSides = new Set<string>();
    if (mode === "failed_holdout") {
      const evaluate = drivers.evaluateSide!;
      const gate = new Promise<void>((resolve) => { releaseCandidate = resolve; });
      drivers.evaluateSide = async (ctx) => {
        if (ctx.splitName === "diagnostic") return evaluate(ctx);
        activeSides.add(ctx.side);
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
    };
    const engine = new ExperimentEngine({
      ...deps, isolatedHarbor: profile,
      diagnosticPolicy: mode === "require_improvement" ? mode : "auto",
    });

    if (local) {
      const scope = "project_" + "a".repeat(64);
      const target_id = "skill:" + v0.name;
      const version = { digest: v0.content_sha256, binding_id: v0.name, generation: 1 };
      const target = { scope, target_id, path: ".agents/skills/" + v0.name + "/SKILL.md", version };
      // Harbor scores alone cannot prove Skill usage. Only this synthetic runner supplies
      // action records. The unmodified runner must keep the project read-only.
      if (mode === "project") {
        const evaluate = drivers.evaluateSide!;
        drivers.evaluateSide = async ctx => {
          const output = await evaluate(ctx);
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
      const selection = { scope, target_id, benchmark_id: "office-sql-smoke" };
      if (comparison) {
        expect(await projectOperation(ctx, "plan", selection)).toMatchObject({ can_start: false, reason: "comparison_only" });
        await expect(engine.createExperiment(auth, {
          source_id: "codex-local", benchmark_id: selection.benchmark_id, skill_name: v0.name,
        })).rejects.toMatchObject({ code: "comparison_only" });
      } else proposalCount = 1;
      const input = comparison ? { ...selection, candidate: v1.files[0]!.content } : selection;
      const instruction = path.join(taskDirs["sql-hold-pass"]!, "instruction.md");
      const original = fs.readFileSync(instruction);
      fs.copyFileSync(path.join(taskDirs["sql-diag-pass"]!, "instruction.md"), instruction);
      await expect(projectOperation(ctx, "plan", input)).rejects.toMatchObject({ code: "benchmark_drift" });
      fs.writeFileSync(instruction, original);
      expect(await projectOperation({ ...ctx, runtime: { ...ctx.runtime, ready: false } }, "plan", input))
        .toMatchObject({ can_start: false, reason: "missing_runner" });
      const preview = await projectOperation(ctx, "plan", input);
      expect(preview).toMatchObject({ diagnostic: comparison ? 3 : 2, holdout: comparison ? 1 : 2,
        can_start: true, max_trials: 16 });
      const request = { ...input, max_trials: 16, plan_id: preview.plan_id };
      const grader = path.join(taskDirs["sql-hold-pass"]!, "verifier.py");
      fs.writeFileSync(grader, "# changed after planning");
      await expect(projectOperation(ctx, "start", request)).rejects.toMatchObject({ code: "project_changed" });
      fs.unlinkSync(grader);
      const { exp_id } = await projectOperation(ctx, "start", request);
      await engine.flushActiveRuns();
      const result = await projectOperation(ctx, "review", { exp_id });
      expect(repo.listRoundRuns(String(exp_id), 1)[0]?.error).toBeFalsy();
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
        await vi.waitFor(() => expect(activeSides).toEqual(new Set(["baseline", "candidate"])));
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
