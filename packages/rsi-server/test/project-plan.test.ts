import { computeSkillBundleSha256, type HarnessInfo, type SkillBundle } from "@prismshadow/rsi-protocol";
import { expect, it } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { handoffFor } from "../src/experiments/handoff.js";
import { ProjectLifetime } from "../src/project/lifecycle.js";
import { ProofKeyStore } from "../src/proof/key-store.js";
import { admin, NOW, openStack } from "./helpers.js";

it.each([false, true])("saves only reviewed references without internal dispatch (shared stack: %s)", async shared => {
  const keys = ProofKeyStore.createEphemeral(() => NOW);
  const source_id = "codex-0123456789abcdef01234567";
  const project_id = "tree_" + "a".repeat(32);
  const scope = "project_" + "b".repeat(64);
  const binding_id = "report";
  const target_id = "skill:report";
  let content = "---\nname: report\ndescription: Summarize\n---\n\nInitial Skill.\n";
  let generation = 1;
  let harnessVersion = "0.180.0";
  let online = true;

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
        source_id, harness_version:harnessVersion,
        extensions: {
          project: { version: "1", worktree_id: project_id },
          student_runtime: {model_id:"fixture-model",thinking:"high",provider:"custom"},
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
    { runner: "external", provider: "custom", model_id: "external", revision: "r1", ready: true },
  );

  const stack = await openStack(() => NOW, {
    proofKeys: keys,
    adapterClient: client as AdapterClient,
    evalConcurrency: 4,
    ...(shared ? { projectRuntime: project.runtime } : { project }),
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
    const preview = (await previewRes.json()) as { plan_id: string; can_start: boolean };
    expect(preview.can_start).toBe(false);
    const budget = {
      dynamic_trials: false, estimated_trials: 8, max_trials: 8, train_runs_per_case:2, runs_per_case:2,
      trial_budget: {estimated_train:4,estimated_test:4,max_train:4,max_test:4},
    };
    expect(preview).toMatchObject({ algorithm: "gepa", algorithm_version: "1", ...budget });
    const implicit = await (await callProject("plan", {...selection,concurrency:undefined})).json() as {plan_id:string};
    expect(implicit).toMatchObject({...budget,concurrency:4});
    expect(implicit.plan_id).not.toBe(preview.plan_id);
    expect(await (await callProject("plan", {...selection,concurrency:4})).json()).toEqual(implicit);
    const catalog = await callProject("catalog");
    expect(await catalog.json()).toMatchObject({ experiment_algorithms: expect.arrayContaining([
      expect.objectContaining({ name: "gepa", execution: "external" }),
    ]) });
    const draft = await callProject("plan", { ...selection, benchmark_id: undefined });
    expect(await draft.json()).toMatchObject({ mode: "draft", algorithm: null, algorithm_version: null });
    const comparison = await callProject("plan", { ...selection, candidate: content + "\nCompare only.\n" });
    expect(await comparison.json()).toMatchObject({ mode: "comparison", algorithm: null, algorithm_version: null });
    const other = await callProject("plan", { ...selection, algorithm: "skillopt" });
    expect(other.status).toBe(200);
    expect((await other.json() as { plan_id: string }).plan_id).not.toBe(preview.plan_id);
    expect((await callProject("plan", { ...selection, algorithm: "invalid name" })).status).toBe(400);
    expect(stack.repo.listExperiments({ projectId: project_id })).toHaveLength(0);
    const roOpen = (await (await callProject("open", { read_only: true })).json()) as { ticket: string };
    const roConnect = (await (await callProject("connect", { ticket: roOpen.ticket }, "")).json()) as { access: string };
    expect((await callProject("save-plan", selection, roConnect.access)).status).toBe(403);
    for (const max_trials of [0, 7, 9, 10, "8"]) {
      expect((await callProject("save-plan", {...selection,plan_id:preview.plan_id,max_trials})).status).toBe(409);
    }
    for (const mismatch of [{train_runs_per_case:3}, {dynamic_trials:true},
      {trial_budget:{...budget.trial_budget,max_train:6,max_test:2}}]) {
      expect((await callProject("save-plan",{...selection,plan_id:preview.plan_id,...mismatch})).status).toBe(409);
    }
    const savedRes = await callProject("save-plan", {...selection,plan_id:preview.plan_id,max_trials:8});
    expect(savedRes.status).toBe(200);
    const saved = (await savedRes.json()) as { exp_id: string; plan_id: string; status: string };
    expect(saved).toMatchObject({
      exp_id: "exp_p_" + preview.plan_id,
      plan_id: preview.plan_id,
      status: "created",
      ...budget,
    });
    const reopened = await callProject("plan", { exp_id: saved.exp_id });
    expect(await reopened.json()).toMatchObject({ plan_id: saved.plan_id, algorithm: "gepa" });
    for (const action of ["start", "pause", "resume", "cancel"]) {
      const disabled = await callProject(action, saved);
      expect(disabled.status).toBe(410);
      expect(await disabled.json()).toMatchObject({ error: { code: "external_execution_required" } });
    }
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
      can_start: false,
    });
    online = true;
    const originalContent = content;
    content = "---\nname: report\ndescription: Summarize\n---\n\nExternally edited.\n";
    generation = 2;
    const conflictRes = await callProject("plan", { exp_id: saved.exp_id });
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
    {
      expect((await consoleRequest("plan", { algorithm: "skillopt" })).status).toBe(409);
      const checked = await consoleRequest("plan", {});
      expect(checked.status).toBe(200);
      const summary = await checked.json();
      expect(summary).toMatchObject({ plan_id: saved.plan_id, concurrency: 3, ...budget });
      expect(summary).not.toHaveProperty("excerpts");
      for (const action of ["start", "verify"]) {
        expect(shared ? [404, 410] : [403]).toContain((await consoleRequest(action, { plan_id: saved.plan_id })).status);
      }
    }
    const input = {plan_id:saved.plan_id,canvas_id:"project-review",concurrency:3};
    generation = 2;
    expect((await consoleRequest("handoff", input)).status).toBe(409);
    generation = 1;
    harnessVersion = "0.181.0";
    expect((await consoleRequest("handoff",input)).status).toBe(409);
    harnessVersion = "0.180.0";
    expect((await consoleRequest("handoff", {...input,concurrency:2})).status).toBe(409);
    const create = await consoleRequest("handoff",input);
    expect(create.status,await create.clone().text()).toBe(200);
    const created = await create.json() as {handoff_id:string};
    expect(created).toMatchObject({...budget,prompt:expect.stringContaining("总计最多 8 次")});
    expect(await (await consoleRequest("handoff",input)).json()).toMatchObject({...budget,handoff_id:created.handoff_id});
    let ref = {plan_id:saved.plan_id,handoff_id:created.handoff_id};
    expect((await consoleRequest("handoff/access",ref)).status).toBe(403);
    expect((await consoleRequest("handoff/authorize",ref)).status).toBe(200);
    let {capability} = await (await consoleRequest("handoff/access",ref)).json() as {capability:string};
    const skill = (action:string, body = {}) => stack.app.request(
      `/console/v1/experiments/${saved.exp_id}/rounds/1/handoff/skill/${action}`, {
      method:"POST", headers:{authorization:"Bearer "+capability,"content-type":"application/json"},
      body:JSON.stringify({...ref,...body}),
    });
    expect((await skill("claim")).status).toBe(200);
    const inputs = await (await skill("inputs")).json() as { inputs: { training_case_ids: string[] } };
    expect(inputs).toMatchObject({inputs:{before:content,student:"fixture-model",thinking:"high",harness_version:"0.180.0",
      algorithm:"gepa",concurrency:3,...budget}});
    expect(JSON.stringify(inputs)).not.toContain("Sensitive transcript excerpt text");
    expect((await skill("report",{report:{kind:"progress",phase:"preparing"}})).status).toBe(200);
    const report = {kind:"trials", split:"train", side:"baseline",
      trials:[{case_id:inputs.inputs.training_case_ids[0],repeat:1,trial_id:"project-1",score:0}]};
    const reports = await Promise.all([skill("report",{report}), skill("report",{report})]);
    expect(reports.map(res => res.status)).toEqual([200,200]);
    const early = await skill("report",{report:{kind:"freeze",side:"baseline"}});
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({error:{code:"plan_mismatch",message:expect.stringContaining("回执")}});
    expect(await (await skill("inputs")).json()).not.toHaveProperty("inputs.test_case_ids");
    const progress = {status:"running",stage:"train",completed:1,max_trials:8,trial_counts:{recorded:1,scored:1},
      trial_progress:{scored:1,planned:6,invalid:0,max_trials:8}};
    expect(await (await callProject("show",{exp_id:saved.exp_id})).json()).toMatchObject(progress);
    const round = await stack.app.request(`/console/v1/experiments/${saved.exp_id}/rounds/1/report`,
      {headers:{authorization:"Bearer "+secret}});
    expect(await round.json()).toMatchObject(progress);
    // Simulate a persisted pre-upgrade claim. No old capability can spend
    // against the refreshed plan, and renewal cannot erase a received score.
    const stored = stack.repo.getExperiment(saved.exp_id)!;
    const old = handoffFor(stored, 1)!;
    delete old.max_trials;
    delete old.trial_budget;
    delete old.dynamic_trials;
    const ledger = old.external!;
    ledger.inputs.dynamic_trials = true;
    delete ledger.inputs.max_trials;
    delete ledger.inputs.trial_budget;
    stack.repo.upsertExperiment(stored);
    expect((await skill("inputs")).status).toBe(409);
    expect((await skill("report",{report})).status).toBe(409);
    expect((await consoleRequest("handoff/access",ref)).status).toBe(409);
    expect(await (await callProject("review",{exp_id:saved.exp_id})).json()).toMatchObject({
      status:"expired",completed:1,max_trials:8,
    });
    const resumed = await (await consoleRequest("handoff",input)).json() as {handoff_id:string};
    expect(resumed).toMatchObject({...budget,status:"pending",resumed:true,
      external_report:{trial_progress:{scored:1,max_trials:8}}});
    expect(resumed.handoff_id).not.toBe(created.handoff_id);
    expect((await skill("inputs")).status).toBe(403);
    ref = {plan_id:saved.plan_id,handoff_id:resumed.handoff_id};
    expect((await consoleRequest("handoff/access",ref)).status).toBe(403);
    expect((await consoleRequest("handoff/authorize",ref)).status).toBe(200);
    capability = (await (await consoleRequest("handoff/access",ref)).json() as {capability:string}).capability;
    expect((await skill("claim")).status).toBe(200);
    expect(await (await skill("inputs",{evaluation:{split:"train",side:"baseline"}})).json()).toMatchObject({
      inputs:{...budget,evaluation:{recorded:[{trial_id:"project-1",scored:true}]}},
    });
    const submit = (report:object) => skill("report",{report});
    const candidate = (candidate_id:string) => ({kind:"candidate",candidate_id,text:content+"\n"+candidate_id});
    const ids = ["V1","V2"];
    const race = await Promise.all(ids.map(id => submit(candidate(id))));
    expect(race.map(response => response.status).sort()).toEqual([200,409]);
    const winner = ids[race.findIndex(response => response.ok)]!;
    const otherId = ids.find(id => id !== winner)!;
    expect((await submit(candidate(winner))).status).toBe(200);
    const arm = {split:"train",side:"candidate",candidate_id:otherId};
    expect((await skill("inputs",{evaluation:arm})).status).toBe(409);
    expect((await submit({...arm,kind:"progress",phase:"dispatching",batch_size:1})).status).toBe(409);
    expect((await submit({...report,...arm})).status).toBe(409);
    if (!shared) {
      const incompatible = stack.repo.getExperiment(saved.exp_id)!;
      handoffFor(incompatible, 1)!.external!.candidates!.push({candidate_id:otherId,text:"old extra version"});
      stack.repo.upsertExperiment(incompatible);
      expect((await skill("inputs")).status).toBe(409);
      expect((await consoleRequest("handoff",input)).status).toBe(409);
      expect(await (await callProject("review",{exp_id:saved.exp_id})).json()).toMatchObject({
        status:"expired",max_trials:8,completed:1,budget_status:"incompatible",
      });
      expect((await consoleRequest("handoff/revoke",ref)).status).toBe(200);
      expect(await (await callProject("show",{exp_id:saved.exp_id})).json()).toMatchObject({status:"cancelled",completed:1,max_trials:8});
      expect((await skill("inputs")).status).toBe(409);
    } else {
      const batch = (split:string,case_id:string,score:number,candidate_id?:string) => ({
        kind:"trials",split,side:candidate_id ? "candidate" : "baseline",candidate_id,
        trials:[1,2].map(repeat => ({case_id,repeat,score,trial_id:[split,candidate_id ?? "V0",repeat].join("-")})),
      });
      const train = inputs.inputs.training_case_ids[0]!;
      expect((await submit({...report,trials:[{case_id:train,repeat:2,trial_id:"project-2",score:10}]})).status).toBe(200);
      expect((await submit(batch("train",train,70,winner))).status).toBe(200);
      expect((await submit(candidate(otherId))).status).toBe(409);
      expect((await submit({kind:"freeze",side:"candidate",candidate_id:winner})).status).toBe(200);
      const frozen = await (await skill("inputs")).json() as {inputs:{test_case_ids:string[]}};
      const test = frozen.inputs.test_case_ids[0]!;
      expect((await submit(batch("test",test,40))).status).toBe(200);
      expect(await (await callProject("review",{exp_id:saved.exp_id})).json()).toMatchObject({
        holdout:{baseline:null,candidate:null},completed:6,max_trials:8,
      });
      expect((await submit(batch("test",test,80,winner))).status).toBe(200);
      for (let copy=0;copy<2;copy++) expect((await submit({kind:"complete"})).status).toBe(200);
      const totals = {
        status:"completed",completed:8,max_trials:8,trial_progress:{scored:8,planned:8,invalid:0,max_trials:8},
        execution:"external",verified:false,trial_counts:{recorded:8,scored:8,invalid:0},
        diagnostic:{baseline:{score:5},candidate:{score:70}}, holdout:{baseline:{score:40},candidate:{score:80}},
      };
      expect(await (await callProject("review",{exp_id:saved.exp_id})).json()).toMatchObject(totals);
      const observer = await (await callProject("show",{exp_id:saved.exp_id},roConnect.access)).json();
      expect(observer).toMatchObject({...totals,can_apply:false,can_rollback:false});
      expect(JSON.stringify(observer)).not.toMatch(/Initial Skill|project-1|Sensitive transcript/);
      // Historical scores stay visible even though the old overrun cannot
      // authorize a new attempt or silently increase the approved limit.
      const over = stack.repo.getExperiment(saved.exp_id)!;
      const oldData = handoffFor(over, 1)!.external!;
      oldData.candidates!.push({candidate_id:otherId,text:"legacy extra candidate"});
      oldData.trials[`train_candidate:${otherId}`] = Object.fromEntries(batch("train",train,90,otherId)
        .trials.map(t=>[JSON.stringify([t.case_id,t.repeat]),t]));
      stack.repo.upsertExperiment(over);
      const historical = {status:"completed",max_trials:8,completed:10,budget_status:"exceeded",
        budget_warning:expect.stringContaining("超过项目批准的 8 次"),trial_counts:{recorded:10}};
      expect(await (await callProject("review",{exp_id:saved.exp_id})).json()).toMatchObject(historical);
      const past = await stack.app.request(`/console/v1/experiments/${saved.exp_id}/rounds/1/report`,
        {headers:{authorization:"Bearer "+secret}});
      expect(await past.json()).toMatchObject(historical);
      expect((await skill("inputs")).status).toBe(409);
      expect((await skill("report",{report})).status).toBe(409);
    }
    expect(stack.repo.listRoundRuns(saved.exp_id, 1)).toHaveLength(0);
  } finally {
    await stack.close();
  }
});
