import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { toolCall, toolCallOutput } from "@prismshadow/amsp/records";
import { computeBenchmarkContentSha256, computeSkillBundleSha256, type HarnessInfo, type SkillBundle } from "@prismshadow/rsi-protocol";
import { expect, it } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { splitDigest } from "../src/experiments/reproduction.js";
import { admin, NOW, openStack, snapshotPush } from "./helpers.js";

const run = promisify(execFile);
const sha = (text:string) => createHash("sha256").update(text).digest("hex");
const bundleHash = (text:string) => computeSkillBundleSha256([{rel_path:"SKILL.md",bytes:Buffer.from(text)}]);
const skill = join(import.meta.dirname, "../../../skills/uep");
const source_id = "mock-source", target_id = "skill:review", scope = "default";
const content = "---\nname: review\ndescription: Test\n---\nCopy the input.\n";
const digest = bundleHash(content);
const current_version = {binding_id:"review",digest,generation:1};
const bundle:SkillBundle = {kind:"skill",name:"review",content_sha256:digest,
  files:[{rel_path:"SKILL.md",encoding:"utf8",content}]};
const runtime = {provider:"custom",model_id:"mock-student",thinking:"medium"};
const adapter:Partial<AdapterClient> = {
  async getInfo() {
    return {source_id, harness_version:"1.0", extensions:{student_runtime:runtime,targets:{
      version:"1",strict_writes:true,kinds:["skill"],scopes:[scope],proof_formats:["target-proof/1"],
      eval_bindings:{baseline:true,candidate:true},
    }}} as HarnessInfo;
  },
  async pullTarget() {
    return {pulled_at:NOW.toISOString(),binding_version:current_version,target_value:bundle,
      asset:{kind:"skill",format:"skill-bundle/1",digest,body:bundle},
      target:{target_id,...current_version,kind:"skill",locator:"skills/review",contract_version:"1",scope,
        current_version,operations:[{type:"bind_artifact",schema:{type:"object"}}],
        capabilities:{observe:true,experiment:true,publish:true,rollback:true}}};
  },
};

// The API, Skill CLI and external batch CLI are real. Processes below use fixed mock logic,
// separate working directories and no inherited credentials. This is not an OS sandbox.
it.each(["recovery","execution_failed","verifier_download_failed"])("runs a private external handoff through the shipped UEP Skill: %s", async scenario => {
  let discoveries = 0;
  const stack = await openStack(() => NOW,{adapterClient:{
    ...adapter, getInfo:async source => { discoveries++; return adapter.getInfo!(source); },
  } as AdapterClient});
  const {dir,app} = stack;
  const server = serve({hostname:"127.0.0.1",port:0,fetch:app.fetch});
  try {
    if (!server.listening) await once(server,"listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const post = (body:unknown) => ({method:"POST",body:JSON.stringify(body)});
    expect((await admin(app,"/admin/v1/sources",post({source_id,project_id:"p1",harness_type:"codex",
      connection_modes:["push","pull"],endpoint_url:"http://127.0.0.1:7374"}))).ok).toBe(true);
    const token = await admin(app,"/admin/v1/console-tokens",post({project_id:"p1",name:"test"}));
    const {secret} = await token.json() as {secret:string};
    const request = async (path:string,body?:unknown) => {
      const res = await app.request("/console/v1/"+path,{
        headers:{authorization:"Bearer "+secret,"content-type":"application/json"},
        ...(body === undefined ? {} : post(body)),
      });
      expect(res.ok,await res.clone().text()).toBe(true);
      return JSON.parse(await res.text());
    };
    const benchmark_id = "mock-bench", canvas_id = "demo", algorithm = "skillopt";
    const train = "CASE-001-a", test = "CASE-002-b";
    const tasks = new Map([[train,"alpha"],[test,"bravo"]]);
    const files = [
      {rel_path:"benchmark_config.toml",content:'id = "mock-bench"\ntitle = "Mock"\nstatus = "published"\nruns = 2\n'},
      ...Array.from(tasks,([id,word]) => ({rel_path:id+"/statement/README.md",content:word})),
    ];
    await request("benchmarks/import",{format:"official",benchmark_id,files});
    await stack.ingest.ingestPush(stack.repo.getSource(source_id)!, snapshotPush([
      toolCall({name:"inspect",arguments:"{}",toolCallId:"call-1"}),
      toolCallOutput({toolCallId:"call-1",output:"private history",status:"fatal"}),
    ], {source_id,session_id:"selected"}));
    const method = "Mock update: correct case errors.";
    const environment = {executor:"mock-node",grader:"mock-exact",harness_version:"1.0",
      teacher_model:"mock-teacher",teacher_thinking:"high"};
    const policy = {schema_version:1,teacher_context:"isolated_per_update",implementation:"mock-update",
      implementation_version:"1",adaptation:"demo",parameters:{},selection:"strict_train_improvement",
      max_updates:1,test_versions:"final",required_skill_access:"read"};
    const settings = {train_runs_per_case:1,runs_per_case:2,concurrency:1};
    const reproduction = {...policy,...environment,implementation_sha256:bundleHash(method),
      environment_sha256:sha(JSON.stringify(environment))};
    const beforePlan = discoveries;
    const {experiment} = await request("verifications",{canvas_id,source_id,benchmark_id,algorithm,
      verification_mode:"evolve",execution:"external",eval_environment:"target_harness",skill_name:"review",
      target_version:digest+":1",seed_session_ids:["selected"],runtime,reproduction,...settings});
    const root = "experiments/"+experiment.exp_id+"/rounds/1/";
    const {plan_id} = await request(root+"plan",{});
    const {prompt,handoff_id} = await request(root+"handoff",{canvas_id,plan_id});
    // Create, preview, then independently revalidate at handoff. No duplicate discovery within a request.
    expect(discoveries - beforePlan).toBe(3);
    expect(prompt).toContain(handoff_id);

    // Each invocation starts from the short prompt's ID. Only this client has a console binding.
    const local = join(dir,"local.json"), algorithmDir = join(dir,"algorithm");
    await writeFile(local,JSON.stringify({version:1,l3_url:"http://127.0.0.1:"+address.port,console_token:secret,
      project_id:"p1",source_id,agent_id:null,driver:"codex"}),{mode:0o600});
    async function cli(action:string, file?:string, ...options:string[]) {
      const args = [join(skill,"scripts/uep.mjs"),"handoff",handoff_id,"--action",action,"--handoff-file",local,...options];
      if (file) args.push("--report-file",file);
      const {stdout} = await run(process.execPath,args,{cwd:dir,env:{UEP_ALGORITHM_DIR:algorithmDir}});
      return JSON.parse(stdout);
    }
    const evaluation = (split:string, candidate?:string) => cli("inputs",undefined,"--split",split,"--side",
      ...(candidate ? ["candidate","--candidate-id",candidate] : ["baseline"]));
    const report = async (body:unknown,file = join(dir,"report.json")) => {
      await writeFile(file,JSON.stringify(body),{mode:0o600});
      return (await cli("report",file)).external_report;
    };
    expect(await cli("status")).toMatchObject({status:"pending"});
    const bank = "benchmarks/" + benchmark_id;
    const testPath = bank + "/cases/" + test;
    const protectedBank = await request(bank);
    expect(protectedBank.benchmark).toMatchObject({holdout_locked:true,cases:[{case_id:train}]});
    expect(JSON.stringify(protectedBank)).not.toContain("bravo");
    await request(root+"handoff/authorize",{plan_id,handoff_id});
    const claim = await cli("claim");
    expect(claim).toMatchObject({status:"claimed",external_report:{started_at:expect.any(String)}});
    expect(await report({kind:"progress",phase:"preparing"})).toMatchObject({
      activity:{phase:"preparing"},trial_progress:{scored:0}});
    expect(await request(root+"handoff")).toMatchObject({external_report:{activity:{phase:"preparing"}}});
    expect((await request(bank + "/cases/" + train)).case.statement.trim()).toBe("alpha");
    const hidden = await app.request("/console/v1/" + testPath, {headers:{authorization:"Bearer "+secret}});
    expect(hidden.status).toBe(403);
    expect(await hidden.json()).toMatchObject({error:{code:"holdout_locked"}});
    expect((await cli("inputs")).local_algorithm.status).toBe("unavailable");
    await expect(evaluation("train")).rejects.toThrow(/HTTP 409/);
    expect(await report({kind:"preflight",failed_checks:["algorithm"]})).toMatchObject({
      preflight:{ready:false,checks:{algorithm:"failed"}}});
    await expect(report({kind:"candidate",candidate_id:"V1",parent_id:"V0",text:"early"})).rejects.toThrow(/409/);

    // Resolve the installation and compute actual bindings from local fixtures, not by echoing inputs.
    await mkdir(algorithmDir);
    await writeFile(join(algorithmDir,"SKILL.md"),method);
    const {inputs,local_algorithm} = await cli("inputs");
    expect(local_algorithm.status).toBe("matched");
    expect(inputs).toMatchObject({before:content,training_case_ids:[train],seed_evidence:[{
      session_id:"selected",recent_tool_calls:1,recent_tool_errors:1,
    }]});
    expect(JSON.stringify(inputs)).not.toMatch(/CASE-002-b|bravo|private history/);
    const observed = {...policy,...environment,environment_sha256:sha(JSON.stringify(environment)),
      implementation_sha256:local_algorithm.implementation_sha256,bindings:{
        harness:"codex",runtime,target_id,skill_digest:bundleHash(inputs.before),algorithm,algorithm_version:"1",
        benchmark_id,benchmark_digest:computeBenchmarkContentSha256(files.map(f=>({rel_path:f.rel_path,bytes:Buffer.from(f.content)}))),
        split_digest:splitDigest({diagnostic:[train],holdout:[test]}),...settings,
      }};
    expect(observed).toEqual(inputs.reproduction);
    const script = join(import.meta.dirname,"../../../examples/external-evaluator/evaluate.mjs");
    const module = join(dir,"mock.mjs"), calls = join(dir,"answers.log");
    const options = {cwd:dir,env:{UEP_HANDOFF_FILE:local,UEP_ALGORITHM_DIR:algorithmDir,
      UEP_EVALUATION_DIR:join(dir,"queue"),UEP_EVALUATOR_MODULE:module}};
    await writeFile(module,`
      export async function checkDeployment(plan) {
        if (plan.evaluation || plan.test_case_ids || plan.preflight.ready) throw Error();
        return {executor:"mock"};
      }
    `);
    const probe = await run(process.execPath,[script,"check",handoff_id],options);
    expect(JSON.parse(probe.stdout)).toEqual({executor:"mock"});
    await expect(evaluation("train")).rejects.toThrow(/HTTP 409/);
    expect((await report({kind:"preflight",observed,executor_ready:true,grader_ready:true})).preflight.ready).toBe(true);
    await expect(evaluation("test")).rejects.toThrow(/HTTP 409/);
    await expect(evaluation("train","V1")).rejects.toThrow(/HTTP 409/);
    expect(await evaluation("train")).toMatchObject({plan_id,inputs:{evaluation:{
      split:"train",side:"baseline",skill_text:content,case_ids:[train],repetitions:1,recorded:[],
    }}});

    if (scenario !== "recovery") {
      const failure = {status:"failed",trial_progress:{scored:0,invalid:1}};
      const evidence = {skill_access:"read",skill_text_sha256:sha(content),instruction_sha256:sha("template"),
        model_id:runtime.model_id,thinking:runtime.thinking,harness_version:"1.0"};
      await writeFile(module,`
        import { appendFileSync, existsSync } from "node:fs";
        export function prepare() {
          return {identity:"mock", answer({trial_id}) {
            const first = !existsSync("answers.log");
            appendFileSync("answers.log",trial_id+"\\n");
            return first ? {failure:"${scenario}"} : {artifact:"answer",evidence:${JSON.stringify(evidence)}};
          }, grade() { return {score:0}; }};
        }
      `);
      const batch = (mode:string,approved?:string) => run(process.execPath,[script,mode,handoff_id,"train","baseline"],
        {...options,env:{...options.env,UEP_APPROVED_RETRY_TRIAL_ID:approved}});
      await expect(batch("run")).rejects.toThrow();
      expect(await cli("recheck")).toMatchObject({status:"failed",external_report:failure});
      expect(await request(root+"handoff")).toMatchObject({status:"failed",external_report:failure});
      expect(await request(root+"report")).toMatchObject({status:"failed",external_report:failure,can_apply:false});
      const original = (await readFile(calls,"utf8")).trim();
      await expect(batch("run")).rejects.toThrow();
      await expect(batch("retry",sha("wrong"))).rejects.toThrow();
      expect((await readFile(calls,"utf8")).trim()).toBe(original);
      await expect(report({kind:"candidate",candidate_id:"V1",text:"early"})).rejects.toThrow();
      await expect(evaluation("test")).rejects.toThrow();
      const result = JSON.parse((await batch("retry",original)).stdout);
      expect(result.training[0].score).toBe(0);
      expect(result.training[0].trial_id).not.toBe(original);
      expect((await cli("recheck")).external_report).toMatchObject({status:"running",trial_progress:{scored:1,invalid:0}});
      await expect(batch("retry",original)).rejects.toThrow();
      expect((await readFile(calls,"utf8")).trim().split("\n")).toHaveLength(2);
      return;
    }
    const instructions = await readFile(join(skill,"SKILL.md"),"utf8");
    const [teacher,student] = Array.from(instructions.matchAll(/```text\n([\s\S]*?)\n```/g),m=>m[1]!);
    if (!teacher || !student) throw new Error("Missing UEP Skill templates");
    const prompts = new Map<string,string>();
    let attempts = 0;
    async function answer(case_id:string,repeat:number,text:string) {
      const task = tasks.get(case_id)!;
      const workspace = await mkdtemp(join(dir,"student-"));
      const rendered = student!.replace("{skill_ref}","SKILL.md").replace("{output_path}","output").replace("{task}",task);
      expect(rendered).toBe(prompts.get(case_id) ?? rendered);
      prompts.set(case_id,rendered);
      await writeFile(join(workspace,"SKILL.md"),text);
      await writeFile(join(workspace,"prompt"),rendered);
      // The mock Student reads only its task and Skill. No answer key or grader in its working directory.
      const start = Date.now();
      const {stdout} = await run(process.execPath,["-e",`
        const fs = require("node:fs");
        const prompt = fs.readFileSync("prompt","utf8");
        const word = prompt.split("\\n").at(-1);
        const bytes = fs.readFileSync("SKILL.md");
        fs.writeFileSync("output",bytes.includes("UPPERCASE") ? word.toUpperCase() : word);
        console.log(require("node:crypto").createHash("sha256").update(bytes).digest("hex"));
      `],{cwd:workspace,env:{}});
      expect(stdout.trim()).toBe(sha(text));
      const output = await readFile(join(workspace,"output"),"utf8");
      const passed = output === task.toUpperCase();
      const trial_id = "trial-"+(++attempts), trace_filepath = trial_id+".json";
      const trace = {trial_id,read_sha256:stdout.trim(),result:passed ? "ok" : "case mismatch"};
      await writeFile(join(dir,trace_filepath),JSON.stringify(trace));
      return {case_id,repeat,trial_id,trace_filepath,score:passed ? 100 : 0,passed,duration_ms:Date.now()-start,
        n_input_tokens:10,n_cache_tokens:0,n_output_tokens:1,cost:0,
        evidence:{skill_access:"read",skill_text_sha256:trace.read_sha256,instruction_sha256:sha(student!),
          model_id:runtime.model_id,thinking:runtime.thinking,harness_version:environment.harness_version}};
    }
    const base = await answer(inputs.training_case_ids[0],1,inputs.before);
    const baseline = {kind:"trials",split:"train",side:"baseline",trials:[base]};
    await expect(report({...baseline,trials:[{...base,evidence:undefined}]})).rejects.toThrow(/409 plan_mismatch/);
    const ledger = join(dir,"baseline.json");
    await report(baseline,ledger); // Simulate losing the receipt. Reconcile and resend without answering again.
    expect((await cli("recheck")).external_report.trial_progress.scored).toBe(1);
    expect((await cli("report",ledger)).external_report.trial_progress.scored).toBe(1);
    expect((await evaluation("train")).inputs.evaluation.recorded).toEqual([
      {case_id:train,repeat:1,trial_id:base.trial_id,scored:true},
    ]);

    // One fresh Teacher context. Only the parent's sanitized training feedback crosses this boundary.
    const trace = JSON.parse(await readFile(join(dir,base.trace_filepath),"utf8"));
    const update = teacher.replace("{method_and_adaptation}",method+" / "+policy.adaptation)
      .replace("{parent_skill}",inputs.before)
      .replace("{training_evidence}",JSON.stringify({result:trace.result,score:base.score}));
    expect(update).not.toMatch(/selected|private history|CASE-002-b|bravo|trial-1/);
    const teacherDir = await mkdtemp(join(dir,"teacher-"));
    await writeFile(join(teacherDir,"prompt"),update);
    const {stdout:text} = await run(process.execPath,["-e",`
      const prompt = require("node:fs").readFileSync("prompt","utf8");
      if (!prompt.includes("correct case errors") || !prompt.includes("case mismatch")) process.exit(1);
      process.stdout.write(prompt.split("父版 Skill：")[1].split("\\n仅该父版")[0]+"Use UPPERCASE.\\n");
    `],{cwd:teacherDir,env:{}});
    expect(text).toBe(content+"Use UPPERCASE.\n");
    const arm = {side:"candidate",candidate_id:"V1"};
    await report({kind:"candidate",candidate_id:"V1",parent_id:"V0",text,reason:"Normalize case"});
    const proposal = await answer(train,1,text);
    const next = {kind:"trials",split:"train",...arm};
    await expect(report({...next,trials:[{...proposal,evidence:base.evidence}]})).rejects.toThrow(/409 plan_mismatch/);
    const training = await report({...next,trials:[proposal]});
    expect(training.candidates[0].accepted).toBe(true);
    expect((await cli("inputs")).inputs).not.toHaveProperty("test_case_ids");
    expect(proposal.score).toBeGreaterThan(base.score);
    await report({kind:"freeze",...arm});
    await expect(evaluation("train")).rejects.toThrow(/HTTP 409/);
    await expect(evaluation("test","V2")).rejects.toThrow(/HTTP 409/);
    expect((await request(testPath)).case.statement.trim()).toBe("bravo");
    expect((await request(bank)).benchmark.cases).toHaveLength(2);
    const frozen = (await cli("inputs")).inputs;
    expect(frozen).toMatchObject({test_case_ids:[test],test_candidate_ids:["V1"]});
    // Only the trusted executor sees the test fixture, private artifact and grading rule.
    await writeFile(module,`
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { appendFileSync } from "node:fs";
      export async function prepare(plan) {
        assert.deepEqual(plan.reproduction,${JSON.stringify(observed)});
        assert.equal(plan.preflight.ready,true);
        assert.deepEqual(plan.evaluation.case_ids,["CASE-002-b"]);
        assert.equal(plan.evaluation.repetitions,2);
        return {
          identity:"mock-executor-and-grader-v1",
          async answer({case_id,repeat,trial_id,skill_text}) {
            assert.equal(case_id,"CASE-002-b");
            assert.ok([1,2].includes(repeat) && trial_id);
            assert.equal(skill_text,plan.evaluation.skill_text);
            appendFileSync(${JSON.stringify(calls)},trial_id+"\\n");
            const artifact = skill_text.includes("UPPERCASE") ? "BRAVO" : "bravo";
            return {artifact,duration_ms:10,n_input_tokens:10,n_cache_tokens:0,n_output_tokens:1,cost:0,
              evidence:{skill_access:"read",skill_text_sha256:createHash("sha256").update(skill_text).digest("hex"),
                instruction_sha256:"${sha(student)}",model_id:"mock-student",thinking:"medium",harness_version:"1.0"}};
          },
          async grade({artifact}) {
            assert.ok(artifact === "BRAVO" || artifact === "bravo");
            const passed = artifact === "BRAVO";
            return {score:passed ? 100 : 0,passed};
          },
        };
      }
    `);
    async function batch(action:string, ...version:string[]) {
      const {stdout,stderr} = await run(process.execPath,[script,action,handoff_id,"test",...version],options);
      expect(stdout+stderr).not.toContain(secret);
      expect(stdout+stderr).not.toMatch(/bravo|CASE-002-b|UPPERCASE|"score"|artifact|trace_filepath/i);
      expect(JSON.parse(stdout)).toMatchObject({total:2,queued:0,running:0,answered:2,graded:2,missing:0,reported:2});
    }
    await batch("run","baseline");
    await batch("run","baseline"); // A repeated request must not dispatch either completed repeat.
    await batch("run","candidate","V1");
    await batch("status","candidate","V1");
    await expect(run(process.execPath,[script,"evidence",handoff_id,"test","baseline","a".repeat(64)],options))
      .rejects.toThrow(/Usage/);
    expect((await cli("recheck")).external_report).not.toHaveProperty("test");
    const dispatched = (await readFile(calls,"utf8")).trim().split("\n");
    expect(new Set(dispatched).size).toBe(4);
    const expected = {status:"completed",verified:false,final_candidate_id:"V1",mean_delta:100,
      trial_progress:{scored:6,planned:6,invalid:0},skill_access:{read:6,mounted:0,unconfirmed:0},
      test:{baseline:{score_by_attempt:[0,0]},candidate:{score_by_attempt:[100,100],
        usage_by_attempt:[1,2].map(()=>({duration_ms:10,n_input_tokens:10,n_cache_tokens:0,n_output_tokens:1,cost:0}))}}};
    expect(attempts + dispatched.length).toBe(6);
    const teacherUsage = {provider:"mock",model_id:"mock-teacher",thinking:"high",n_input_tokens:42,cost:0.1};
    const finish = {kind:"complete",teacher:teacherUsage,summary:"Retained V1."};
    await expect(report({...finish,teacher:{...teacherUsage,thinking:"xhigh"}})).rejects.toThrow();
    const receipt = await report(finish);
    const {started_at,completed_at,elapsed_ms} = receipt;
    expect(started_at).toEqual(claim.external_report.started_at);
    expect(elapsed_ms).toBe(Date.parse(completed_at)-Date.parse(started_at));
    const result = {...expected,teacher:{...teacherUsage,n_output_tokens:null},summary:finish.summary,started_at,completed_at,elapsed_ms};
    expect(receipt).toMatchObject(result);
    expect((await cli("recheck")).external_report).toMatchObject(result);
    expect(await request(root+"handoff")).toMatchObject({external_report:result});
    expect(await request(root+"report")).toMatchObject({external_report:{...result,before:content,candidate:text},
      proof_valid:false,can_apply:false});
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await stack.close();
  }
},90_000);
