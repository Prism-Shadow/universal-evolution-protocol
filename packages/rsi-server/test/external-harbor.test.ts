// Real UEP import, batch, evidence and ledger. Only the OS process boundary is simulated.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSkillBundleSha256 } from "@prismshadow/rsi-protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { evaluationInputs, externalReport, recordExternal, type ExternalRecord } from "../src/experiments/external.js";

const script = (name:string) => new URL("../../../examples/external-evaluator/"+name+".mjs", import.meta.url).href;
const {evaluate} = await import(script("evaluate"));
const {prepare,checkDeployment} = await import(script("harbor"));
const {fingerprint} = await import(script("harbor-benchmark"));
const sha = (text:string) => createHash("sha256").update(text).digest("hex");
const save = (path:string,value:unknown) => writeFileSync(path,JSON.stringify(value),{mode:0o600});

async function fixture() {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(),"uep-native-")));
  onTestFinished(() => {vi.unstubAllEnvs(); rmSync(temp,{recursive:true,force:true});});
  const root = join(temp,"benchmark"), directory = join(temp,"workers");
  mkdirSync(directory,{mode:0o700});
  const tasks = (["train","test"] as const).map(split => {
    const task_id = split+"-office", task_dir = join(root,split,task_id);
    const task_toml = '[metadata]\nrsi_task_id = "'+task_id+'"\nrsi_split = "'+split+'"\n';
    const instruction = split === "train" ? "Make a table." : "Sealed exercise.";
    for (const dir of ["tests","environment"]) mkdirSync(join(task_dir,dir),{recursive:true});
    writeFileSync(join(task_dir,"instruction.md"),instruction);
    writeFileSync(join(task_dir,"task.toml"),task_toml);
    writeFileSync(join(task_dir,"tests","test.sh"),"private scoring rules");
    writeFileSync(join(task_dir,"environment","Dockerfile"),"FROM scratch\n");
    return {task_dir,task_id,task_toml,instruction,split};
  });
  vi.stubEnv("RSI_HARBOR_ROOTS",root);
  const summary = await new BenchmarkStore(temp).importBenchmark("p",
    {format:"harbor_ref",benchmark_id:"mock",source_dir:root,tasks},new Date().toISOString(),()=>false);
  const host = {UEP_EVALUATION_DIR:directory,UEP_HARBOR_CONFIG:join(temp,"driver.json"),
    UEP_HARBOR_AUTH_FILE:join(temp,"dummy.json"),DOCKER_HOST:"unix:///fake.sock", UNRELATED:"private"};
  save(host.UEP_HARBOR_AUTH_FILE,{});
  const before = "V0 instructions\n";
  const digest = computeSkillBundleSha256([{rel_path:"SKILL.md",bytes:Buffer.from(before)}]);
  const profile = {...JSON.parse(readFileSync(new URL("../../../examples/office80-skillopt/environment.json",import.meta.url),"utf8")),
    benchmark_id:"mock",benchmark_files_sha256:await fingerprint(root),training:1,test:1,runs_per_case:1,skill_digest:digest};
  const config = {benchmark_dir:join(temp,"benchmarks","p","mock"),harbor_bin:join(temp,"harbor"),
    environment_file:join(temp,"environment.json"),base_url:"https://example.invalid/api",max_concurrency:1};
  save(config.environment_file,profile);
  save(host.UEP_HARBOR_CONFIG,config);
  const plan = {before,digest,harness:"codex",harness_version:profile.harness_version,skill_name:"office-v0",
    target_id:"skill:office-v0",provider:profile.runtime.provider,student:profile.runtime.model_id,thinking:"medium",
    concurrency:1,benchmark_id:"mock",benchmark_digest:summary.content_sha256,split_digest:summary.split_digest,
    training:1,test:1,train_runs_per_case:1,runs_per_case:1,training_case_ids:summary.split.diagnostic,
    preflight:{ready:true},reproduction:{executor:"harbor",grader:"harbor-verifier",max_updates:1,
      selection:"strict_train_improvement",test_versions:"final",required_skill_access:"read",environment_sha256:sha(JSON.stringify(profile))}};
  const row = {state:{split:summary.split,train_runs_per_case:1},runsPerCase:1,status:"running"};
  const data:ExternalRecord = {before,trials:{},inputs:plan,preflight:{matched:true}};
  const state = {calls:0, regrades:0, failGrade:false, mismatch:false, rootless:true, downloadError:false};
  function result(dir:string,path:string,score:number|null) {
    mkdirSync(join(dir,"verifier"),{recursive:true});
    save(join(dir,"result.json"),{task_id:{path},started_at:"2026-01-01T00:00:00Z",finished_at:"2026-01-01T00:00:01Z",
      reward_valid:score!==null,verifier_result:{rewards:{reward:score}},agent_result:{n_input_tokens:10,n_output_tokens:5}});
    if (score!==null) save(join(dir,"verifier","reward.txt"),score);
  }
  async function run(bin:string,args:string[],{env,probe,cwd}:{env:Record<string,string>,probe:boolean,cwd:string}) {
    expect(env.UNRELATED).toBeUndefined();
    if (probe) {
      if (bin === config.harbor_bin) return profile.harbor_version;
      if (args[0] === "info") return JSON.stringify(state.rootless ? ["name=rootless"] : []);
      return args[0] === "compose" ? "v"+profile.compose_version : profile.docker_version;
    }
    expect(bin).toBe(config.harbor_bin);
    if (args[0] === "trial") {
      state.regrades++;
      expect(args[1]).toBe("regrade");
      expect(env.CODEX_AUTH_JSON_PATH).toBeUndefined();
      expect(args[8]).toBe("recheck-"+cwd.slice(-64,-40));
      result(join(args[6]!,args[8]!),args[4]!,0.45);
      return;
    }
    expect(args[0]).toBe("run");
    state.calls++;
    const job = JSON.parse(readFileSync(args[2]!,"utf8"));
    expect(job).toMatchObject({n_attempts:1,n_concurrent_trials:1,retry:{max_retries:0},environment:{force_build:true,delete:true,override_gpus:0}});
    expect(env.CODEX_AUTH_JSON_PATH).toBe(host.UEP_HARBOR_AUTH_FILE);
    expect(JSON.stringify(job)).not.toContain("dummy.json");
    const agent = job.agents[0], path = job.tasks[0].path;
    expect(agent.skip_model_parsing).toBe(true);
    const skill = readFileSync(join(agent.skills[0],"SKILL.md"),"utf8");
    const ref = "/root/.agents/skills/office-v0/SKILL.md";
    expect(agent.kwargs.config.developer_instructions).toContain(ref);
    const dir = join(job.jobs_dir,job.job_name,"attempt"), logs = join(dir,"agent");
    mkdirSync(logs,{recursive:true});
    if (state.downloadError) {
      save(join(dir,"result.json"),{task_id:{path},finished_at:"2026-01-01T00:00:01Z",
        exception_info:{exception_type:"DownloadVerifierDirError",exception_message:"private docker logs"}});
      return;
    }
    writeFileSync(join(logs,"rollout-session.jsonl"),[
      {type:"session_meta",payload:{id:"s",cli_version:agent.kwargs.version,model_provider:agent.kwargs.config.model_provider}},
      {type:"turn_context",payload:{model:state.mismatch?"wrong":agent.model_name,effort:agent.kwargs.reasoning_effort}},
    ].map(event=>JSON.stringify(event)).join("\n"));
    save(join(logs,"trajectory.json"),{session_id:"s",steps:[
      {source:"agent",tool_calls:[{tool_call_id:"c",function_name:"exec_command",arguments:{cmd:"cat "+ref}}],
        observation:{results:[{source_call_id:"c",content:skill,exit_code:0}]}},
      {source:"agent",tool_calls:[{tool_call_id:"d",function_name:"exec_command",arguments:{cmd:"python hidden.py"}}],
        observation:{results:[{source_call_id:"d",content:"ValueError: private",exit_code:1}]}},
      {source:"agent",message:"Table created."}]});
    mkdirSync(join(dir,"artifacts"));
    save(join(dir,"artifacts","manifest.json"),[]);
    result(dir,path,state.failGrade ? null : skill===before ? 0.5 : 0.8);
  }
  const report = (body:unknown) => recordExternal(row,data,body);
  const batch = (split="train",candidate_id?:string) => ({
    directory,report,prepare:(inputs:unknown)=>prepare(inputs,{run,host}),
    load:()=>({exp_id:"mock",round:1,plan_id:"fixed",inputs:{...plan,...(data.final_side && {
      final_side:data.final_side,test_case_ids:summary.split.holdout}),
      evaluation:evaluationInputs(row,data,{split,side:candidate_id?"candidate":"baseline",candidate_id})}}),
  });
  return {plan,host,run,batch,state,report,data,view:()=>externalReport(row,data)};
}

it("checks local prerequisites before authorization to dispatch and runs the full synthetic Harbor flow",async()=>{
  const {plan,host,run,batch,state,report,data,view} = await fixture();
  await expect(checkDeployment({...plan,preflight:{ready:false}},{host,run})).resolves.toMatchObject({executor:"harbor"});
  expect(state.calls).toBe(0);
  const base = await evaluate("run",batch());
  const id = base.training[0].trial_id;
  const evidence = await evaluate("status",{...batch(),evidenceId:id});
  expect(evidence).toMatchObject({score:50,evidence:{task:"Make a table.",final_answer:"Table created.",
    events:[{action:"read_skill",status:"ok"},{tool:"python",result_summary:"exit=1 invalid_data"}]}});
  expect(JSON.stringify(evidence)).not.toMatch(/private|hidden.py|instructions|Sealed/);
  expect(JSON.stringify(data.trials)).not.toMatch(/Table created|Make a table/);
  const driver = await batch().prepare(batch().load().inputs);
  await expect(driver.recover(base.training[0])).resolves.toMatchObject({artifact:expect.stringContaining(id+":"),evidence:{skill_access:"read"}});
  await evaluate("run",batch());
  expect(state.calls).toBe(1);
  report({kind:"candidate",candidate_id:"V1",parent_id:"V0",text:"Revised."});
  await evaluate("run",batch("train","V1"));
  await expect(evaluate("status",{...batch("train","V1"),evidenceId:id})).rejects.toThrow();
  report({kind:"freeze",side:"candidate",candidate_id:"V1"});
  const test = await evaluate("run",batch("test"));
  expect(test).not.toHaveProperty("training");
  await expect(evaluate("status",{...batch("test"),evidenceId:id})).rejects.toThrow();
  await evaluate("run",batch("test","V1"));
  report({kind:"complete"});
  expect(view()).toMatchObject({verified:false,mean_delta:30});
  expect(state.calls).toBe(4);
});

it("reports a finished Harbor failure without a trajectory and never repeats the model call",async()=>{
  const {state,batch,view,data} = await fixture();
  state.downloadError=true;
  await expect(evaluate("run",batch())).rejects.toThrow(/without a recoverable artifact/);
  expect(view()).toMatchObject({status:"failed",trial_progress:{scored:0,invalid:1}});
  expect(JSON.stringify(data.trials)).not.toContain("private");
  await expect(evaluate("run",batch())).rejects.toThrow(/without a recoverable artifact/);
  for (const mode of ["status","regrade"]) {
    expect(await evaluate(mode,batch())).toMatchObject({reported:1,missing:1,answered:0,unresolved:0,
      training:[{score:null,error_reason:"verifier_download_failed",trace:[]}]});
  }
  expect(state).toMatchObject({calls:1,regrades:0});
});

it("regrades saved artifacts without a model and fails closed on deployment or observed model drift",async()=>{
  const {plan,batch,state,view} = await fixture();
  state.rootless=false;
  await expect(evaluate("run",batch())).rejects.toThrow();
  state.rootless=true;
  plan.concurrency=2;
  await expect(evaluate("run",batch())).rejects.toThrow();
  plan.concurrency=1;
  expect(state.calls).toBe(0);
  state.failGrade=true;
  const failed = await evaluate("run",batch());
  expect(failed).toMatchObject({missing:1});
  expect(view()).toMatchObject({status:"running",trial_progress:{invalid:1}});
  const outputs = join(batch().directory,"harbor",failed.training[0].trial_id,"job","attempt","artifacts","manifest.json");
  save(outputs,["changed"]);
  expect(await evaluate("regrade",batch())).toMatchObject({missing:1});
  expect(state.regrades).toBe(0);
  save(outputs,[]);
  expect(await evaluate("regrade",batch())).toMatchObject({graded:1,training:[{score:45}]});
  expect(state).toMatchObject({calls:1,regrades:1});
  const other = await fixture();
  other.state.mismatch=true;
  await expect(evaluate("run",other.batch())).rejects.toThrow(/Unresolved/);
  await expect(evaluate("run",other.batch())).rejects.toThrow(/Unresolved/);
  expect(other.state.calls).toBe(1);
});

it("keeps the local Harbor cap when an existing authorization allows four slots",async()=>{
  const {plan,host,run,state} = await fixture();
  const file=host.UEP_HARBOR_CONFIG;
  save(file,{...JSON.parse(readFileSync(file,"utf8")),max_concurrency:2});
  const approved = {...plan,reproduction:undefined,train_runs_per_case:2,runs_per_case:3,concurrency:4};
  await expect(checkDeployment(approved,{host,run})).rejects.toThrow();
  // A fixed environment profile still rejects repeat drift. Ordinary Harbor pins only benchmark assets.
  const config=JSON.parse(readFileSync(file,"utf8"));
  const {benchmark_files_sha256}=JSON.parse(readFileSync(config.environment_file,"utf8"));
  save(file,{...config,environment_file:undefined,benchmark_files_sha256});
  for (const concurrency of [1,4,30]) {
    expect(await checkDeployment({...approved,concurrency},{host,run})).toMatchObject({executor_concurrency:Math.min(2,concurrency)});
  }
  expect(approved.concurrency).toBe(4);
  expect(state.calls).toBe(0);
});
