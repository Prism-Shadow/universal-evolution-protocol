import { computeSkillBundleSha256, type HarnessInfo, type SkillBundle } from "@prismshadow/rsi-protocol";
import { expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { ProjectLifetime } from "../src/project/lifecycle.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, fakeExperimentDrivers, NOW, openStack } from "./helpers.js";

it.each([false, true])("saves only reviewed references and admits one run (shared stack: %s)", async shared => {
  const keys = ProofKeyStore.createEphemeral(() => NOW);
  const source_id = "codex-0123456789abcdef01234567";
  const project_id = "tree_" + "a".repeat(32);
  const scope = "project_" + "b".repeat(64);
  const binding_id = "report";
  const target_id = "skill:report";
  let content = "---\nname: report\ndescription: Summarize\n---\n\nInitial Skill.\n";
  let generation = 1;
  let online = true;
  let baselineRuns = 0;

  const currentBundle = (): SkillBundle => ({
    kind: "skill",
    name: binding_id,
    content_sha256: computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]),
    files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
  });
  const currentVersion = () => ({
    binding_id,
    digest: currentBundle().content_sha256,
    generation,
  });
  const currentTarget = () => ({
    scope,
    target_id,
    path: ".agents/skills/report/SKILL.md",
    version: currentVersion(),
  });

  const client: Partial<AdapterClient> = {
    async getInfo() {
      if (!online) throw new Error("L2 offline");
      return {
        source_id,
        extensions: {
          project: { version: "1", worktree_id: project_id },
          targets: {
            version: "1",
            scoped_subjects: true,
            strict_writes: true,
            kinds: ["skill"],
            scopes: [scope],
            proof_formats: ["target-proof/1"],
            eval_bindings: { baseline: true, candidate: true },
          },
        },
      } as HarnessInfo;
    },
    async projectCatalog() {
      if (!online) throw new Error("L2 offline");
      return { cwd: ".", targets: [currentTarget()], sessions: [], has_more: false };
    },
    async projectExcerpts() {
      if (!online) throw new Error("L2 offline");
      return {
        excerpts: [
          {
            session_id: "sess-1",
            cwd: ".",
            turn: 1,
            digest: "d1",
            text: "Sensitive transcript excerpt text",
            truncated: false,
          },
        ],
      };
    },
    async pullTarget() {
      if (!online) throw new Error("L2 offline");
      const bundle = currentBundle();
      const version = currentVersion();
      return {
        pulled_at: NOW.toISOString(),
        binding_version: version,
        target_value: bundle,
        asset: { kind: "skill", format: "skill-bundle/1", digest: version.digest, body: bundle },
        target: {
          target_id,
          binding_id,
          kind: "skill",
          locator: ".agents/skills/report/SKILL.md",
          contract_version: "1",
          scope,
          current_version: version,
          operations: [{ type: "bind_artifact", schema: { type: "object" } }],
          capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        },
      };
    },
  };

  const project = new ProjectLifetime(
    {
      instance: "00000000-0000-4000-8000-000000000001",
      projectId: project_id,
      sourceId: source_id,
      name: "demo",
      idleMs: 60_000,
    },
    () => false,
    { runner: "platform_mirror", provider: "custom", model_id: "default-model", revision: "r1", ready: true },
  );

  const propose = vi.fn(fakeExperimentDrivers().proposeCandidate);
  const stack = await openStack(() => NOW, {
    proofKeys: keys,
    adapterClient: client as AdapterClient,
    ...(shared ? { projectRuntime: project.runtime } : { project }),
    experimentAlgorithms: { gepa: { proposeCandidate: propose } },
    experimentDrivers: {
      ...fakeExperimentDrivers(),
      async evaluateSide(ctx) {
        if (ctx.splitName === "diagnostic" && ctx.side === "baseline") baselineRuns++;
        const out = await fakeExperimentDrivers().evaluateSide(ctx);
        const actual = ctx.candidateBinding?.candidate_digest ?? currentVersion().digest;
        out.agent_state_version = actual;
        out.data_coverage.sessions = ctx.experiment.runsPerCase;
        for (const counts of Object.values(out.data_coverage.domains)) counts.available = ctx.experiment.runsPerCase;
        for (const c of out.case_scores) {
          for (const r of c.runs) {
            r.session_id += "-" + actual;
            ctx.onTrial?.({ trial_id: r.session_id, session_id: r.session_id, score: r.score });
          }
        }
        return out;
      },
    },
  });

  try {
    await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id,
        project_id,
        harness_type: "codex",
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const issued = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({
        project_id,
        name: "project-token",
        scopes: ["experiment:read", "project:preview", "project:run", "project:publish", ...(shared ? ["experiment:run"] : [])],
      }),
    });
    const { secret } = (await issued.json()) as { secret: string };

    const callProject = (action: string, body: Record<string, unknown> = {}, token = secret) =>
      stack.app.request("/console/v1/project/" + action, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ cwd: ".", ...body }),
      });

    const imported = await stack.app.request("/console/v1/benchmarks/import", {
      method: "POST",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify({
        format: "official",
        benchmark_id: "bench-plan",
        files: [
          { rel_path: "benchmark_config.toml", content: 'id = "bench-plan"\ntitle = "Plan"\nstatus = "published"\nruns = 2\n' },
          { rel_path: "CASE-001-a/statement/README.md", content: "Task A\n" },
          { rel_path: "CASE-002-b/statement/README.md", content: "Task B\n" },
        ],
      }),
    });
    expect(imported.status).toBe(201);

    const selection = {
      scope,
      target_id,
      version: currentVersion(),
      excerpts: [{ session_id: "sess-1", turn: 1, digest: "d1" }],
      algorithm: "gepa",
      benchmark_id: "bench-plan",
      runs_per_case: 2,
      concurrency: 3,
    };
    const previewRes = await callProject("plan", selection);
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { plan_id: string; max_trials: number; can_start: boolean };
    expect(preview.can_start).toBe(true);
    expect(preview).toMatchObject({ algorithm: "gepa", algorithm_version: "unversioned" });
    const catalog = await callProject("catalog");
    expect(await catalog.json()).toMatchObject({ experiment_algorithms: expect.arrayContaining([
      expect.objectContaining({ name: "gepa", stages: expect.objectContaining({ auto: true }) }),
    ]) });
    const draft = await callProject("plan", { ...selection, benchmark_id: undefined });
    expect(await draft.json()).toMatchObject({ mode: "draft", algorithm: null, algorithm_version: null });
    const comparison = await callProject("plan", { ...selection, candidate: content + "\nCompare only.\n" });
    expect(await comparison.json()).toMatchObject({ mode: "comparison", algorithm: null, algorithm_version: null });
    const other = await callProject("plan", { ...selection, algorithm: "default" });
    expect((await other.json() as { plan_id: string }).plan_id).not.toBe(preview.plan_id);
    expect((await callProject("plan", { ...selection, algorithm: "missing" })).status).toBe(400);
    expect(stack.repo.listExperiments({ projectId: project_id })).toHaveLength(0);
    const roOpen = (await (await callProject("open", { read_only: true })).json()) as { ticket: string };
    const roConnect = (await (await callProject("connect", { ticket: roOpen.ticket }, "")).json()) as { access: string };
    expect((await callProject("save-plan", selection, roConnect.access)).status).toBe(403);
    expect((await callProject("start", { ...selection, plan_id: preview.plan_id, max_trials: preview.max_trials }, roConnect.access)).status).toBe(403);
    const savedRes = await callProject("save-plan", selection);
    expect(savedRes.status).toBe(200);
    const saved = (await savedRes.json()) as { exp_id: string; plan_id: string; status: string; max_trials: number };
    expect(saved).toMatchObject({
      exp_id: "exp_p_" + preview.plan_id,
      plan_id: preview.plan_id,
      status: "created",
      max_trials: preview.max_trials,
    });
    const reopened = await callProject("plan", { exp_id: saved.exp_id });
    expect(await reopened.json()).toMatchObject({ plan_id: saved.plan_id, algorithm: "gepa" });
    expect((await callProject("start", { ...saved, algorithm: "default" })).status).toBe(409);
    const storedRow = stack.repo.getExperiment(saved.exp_id)!;
    expect(JSON.stringify(storedRow.state)).not.toContain("Sensitive transcript excerpt text");
    expect(stack.repo.listRoundRuns(saved.exp_id, 1)).toHaveLength(0);
    online = false;
    expect((await callProject("status")).status).toBe(200);
    const offlineShow = await callProject("show", { exp_id: saved.exp_id });
    expect(offlineShow.status).toBe(200);
    expect(await offlineShow.json()).toMatchObject({
      exp_id: saved.exp_id,
      plan_id: saved.plan_id,
      status: "created",
      run_id: null,
      can_start: true,
    });
    online = true;
    const originalContent = content;
    content = "---\nname: report\ndescription: Summarize\n---\n\nExternally edited.\n";
    generation = 2;
    const conflictRes = await callProject("start", {
      exp_id: saved.exp_id,
      plan_id: saved.plan_id,
      max_trials: saved.max_trials,
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({ error: { code: "binding_conflict" } });
    expect(stack.repo.listRoundRuns(saved.exp_id, 1)).toHaveLength(0);
    content = originalContent;
    generation = 1;
    const consoleRequest = (route: string, body: object) => stack.app.request(
      `/console/v1/experiments/${saved.exp_id}/rounds/1/${route}`, {
        method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    if (shared) {
      expect((await consoleRequest("plan", { algorithm: "default" })).status).toBe(409);
      const checked = await consoleRequest("plan", {});
      expect(checked.status).toBe(200);
      const summary = await checked.json();
      expect(summary).toMatchObject({ plan_id: saved.plan_id, concurrency: 3, max_trials: saved.max_trials });
      expect(summary).not.toHaveProperty("excerpts");
      expect((await consoleRequest("start", {})).status).toBe(409);
    }
    const confirmations = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        shared && i % 2 === 0 ? consoleRequest("verify", {plan_id: saved.plan_id, max_trials: saved.max_trials}) : callProject("start", {
          exp_id: saved.exp_id,
          plan_id: saved.plan_id,
          max_trials: saved.max_trials,
        }),
      ),
    );
    expect(confirmations.every(r => r.ok)).toBe(true);
    const bodies = await Promise.all(confirmations.map((r) => r.json() as Promise<{ run_id: string }>));
    expect(new Set(bodies.map((b) => b.run_id)).size).toBe(1);
    expect(stack.repo.listRoundRuns(saved.exp_id, 1)).toHaveLength(1);
    await vi.waitFor(() => expect(stack.repo.getExperimentRun(bodies[0]!.run_id)?.status).toBe("completed"), { timeout: 5000 });
    expect(baselineRuns).toBe(1);
    expect(propose).toHaveBeenCalledOnce();
    for (const action of ["show", "review"]) {
      const response = await callProject(action, { exp_id: saved.exp_id });
      expect(await response.json()).toMatchObject({ algorithm: "gepa", algorithm_version: "unversioned" });
    }
  } finally {
    await stack.close();
  }
});
