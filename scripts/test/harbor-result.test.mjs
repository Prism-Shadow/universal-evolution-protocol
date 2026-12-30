import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readAttempt, readGrade } from "../../examples/external-evaluator/harbor-result.mjs";

const save = (file, value) => writeFileSync(file, JSON.stringify(value));
const sha = text => createHash("sha256").update(text).digest("hex");

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),"uep-harbor-")));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const jobDir = join(root,"job"), taskDir = join(root,"task"), trial = join(jobDir,"one");
  const agent = join(trial,"agent"), sessions = join(agent,"sessions"), verifier = join(trial,"verifier");
  for (const path of [taskDir,sessions,verifier]) mkdirSync(path,{recursive:true});
  const input = {jobDir, taskDir, model:"mock", provider:"local", thinking:"medium", version:"1.0",
    skillName:"review", skillText:"Read the document.\n", instruction:"Read {skill_ref}.", training:true};
  const result = {task_id:{path:taskDir}, started_at:"2026-01-02T00:00:00Z", finished_at:"2026-01-02T00:00:01.345Z",
    agent_result:{n_input_tokens:80,n_cache_tokens:50,n_output_tokens:4,cost_usd:0.01},
    verifier_result:{rewards:{reward:0.875}},reward_valid:true};
  save(join(jobDir,"result.json"), {reward_valid:true,verifier_result:{rewards:{reward:1}}});
  const resultPath = join(trial,"result.json"), rewardPath = join(verifier,"reward.txt");
  save(resultPath,result);
  writeFileSync(rewardPath,"0.875\n");
  const call = {function_name:"exec_command",tool_call_id:"c",arguments:{cmd:"cat /root/.agents/skills/review/SKILL.md"}};
  const step = {tool_calls:[call],observation:{results:[{source_call_id:"c",content:input.skillText}]},
    extra:{tool_call_details:{c:{metadata:{exit_code:0}}}}};
  const trajectory = {session_id:"thread",agent:{name:"codex",version:"1.0",model_name:"mock"},steps:[step]};
  const trajectoryPath = join(agent,"trajectory.json");
  save(trajectoryPath,trajectory);
  const session = {type:"session_meta",payload:{id:"thread",cli_version:"1.0",model_provider:"local"}};
  const turn = {type:"turn_context",payload:{model:"mock",effort:"medium"}};
  const rollout = (...events) => writeFileSync(join(sessions,"rollout-1.jsonl"),events.map(x=>JSON.stringify(x)).join("\n"));
  rollout(session,turn);
  return {input,trial,resultPath,result,rewardPath,trajectory,trajectoryPath,step,session,turn,rollout};
}

test("Harbor uses the child result, preserves timed-out scores and withholds test trajectories", async t => {
  const {input,result,resultPath,trajectory,trial,rewardPath} = fixture(t);
  assert.deepEqual(await readAttempt(input), {
    duration_ms:1345,n_input_tokens:80,n_cache_tokens:50,n_output_tokens:4,cost:0.01,trajectory,
    evidence:{skill_access:"read",skill_text_sha256:sha(input.skillText),instruction_sha256:sha(input.instruction),
      model_id:"mock",harness_version:"1.0",thinking:"medium"},
  });
  assert.deepEqual(await readGrade(input),{score:87.5,passed:false});
  delete result.task_id;
  save(join(trial,"config.json"),{task:{path:input.taskDir}});
  save(resultPath,{...result,exception_info:{exception_type:"AgentTimeoutError"}});
  const timed = await readAttempt({...input,training:false});
  assert.equal(timed.timed_out,true);
  assert.ok(!("trajectory" in timed));
  assert.deepEqual(await readGrade(input),{score:87.5,passed:false});
  rmSync(rewardPath);
  for (const value of [0,1]) {
    save(resultPath,{...result,verifier_result:{rewards:{reward:value}}});
    assert.deepEqual(await readGrade(input),{score:value*100,passed:value === 1});
  }
});

test("a missing trajectory requires a matched, finished exception and no native reward", async t => {
  const {input,resultPath,result,trajectoryPath} = fixture(t);
  renameSync(trajectoryPath,trajectoryPath+".pending");
  const failed = {...result,exception_info:{exception_type:"private failure"},verifier_result:null,reward_valid:false};
  for (const change of [{finished_at:null},{task_id:"other"},{exception_info:null},{verifier_result:result.verifier_result}]) {
    save(resultPath,{...failed,...change});
    await assert.rejects(readAttempt(input),/could not be confirmed/);
  }
  save(resultPath,failed);
  assert.deepEqual(await readAttempt(input),{failure:"execution_failed"});
});

test("Harbor requires the requested Skill, a matching call and a successful full read", async t => {
  const {input,trajectory,trajectoryPath,step} = fixture(t);
  const check = async (change, expected = "unconfirmed") => {
    const item = structuredClone(step);
    change(item);
    save(trajectoryPath,{...trajectory,steps:[item]});
    assert.equal((await readAttempt(input)).evidence.skill_access,expected);
  };
  await check(s => s.tool_calls[0].arguments.cmd = "cat /other/SKILL.md");
  await check(s => s.observation.results[0].source_call_id = "other");
  await check(s => s.observation.results[0].content = "Read");
  await check(s => s.extra.tool_call_details.c.metadata.exit_code = 1);
  await check(s => delete s.extra);
  await check(s => s.extra = {tool_metadata:{exit_code:0}}, "read");
  await check(s => {
    delete s.extra;
    s.observation.results[0].content = "Process exited with code 0\nOutput:\n" + input.skillText;
  },"read");
});

test("a leading cat can succeed before a later command fails, without accepting unrelated output", async t => {
  const {input,trajectory,trajectoryPath,step} = fixture(t);
  const cat = step.tool_calls[0].arguments.cmd;
  const chain = cat + " && printf '---' && ls -l && file work";
  const read = async (cmd, output, exit = 127, call = "c") => {
    const content = "Chunk ID: abc\nProcess exited with code " + exit + "\nOriginal token count: 22\nOutput:\n" + output;
    step.tool_calls[0].arguments.cmd = cmd;
    step.observation.results = [{source_call_id:call,content}];
    step.extra = {tool_call_details:{c:{status:"completed"}}};
    save(trajectoryPath,trajectory);
    return (await readAttempt({...input,training:false})).evidence.skill_access;
  };
  const output = input.skillText + "---\nwork\nbash: line 1: file: command not found\n";
  assert.equal(await read(chain,output),"read");
  assert.equal(await read(chain,input.skillText+"extra",0),"read");
  for (const cmd of [cat, "pwd && "+chain, cat+" | head", cat+" && echo x || file", cat+" && ls",
    chain.replace("/review/","/other/"), cat+" > out && file"]) {
    assert.equal(await read(cmd,output),"unconfirmed");
  }
  assert.equal(await read(chain,"x"+output),"unconfirmed");
  assert.equal(await read(chain,output.slice(1)),"unconfirmed");
  assert.equal(await read(chain,output,127,"other"),"unconfirmed");
  assert.equal(await read(chain,output,1),"unconfirmed");
  assert.equal(await read(cat,input.skillText,127),"unconfirmed");
});

test("every native rollout must confirm the same model, effort, provider and CLI", async t => {
  const {input,session,turn,rollout} = fixture(t);
  for (const field of ["model","provider","version","thinking"]) {
    await assert.rejects(readAttempt({...input,[field]:"different"}),/could not be confirmed/);
  }
  for (const events of [[turn],[session],[{...session,payload:{...session.payload,id:"other"}},turn],
    [session,turn,{type:"turn_context",payload:{model:"other",effort:"medium"}}]]) {
    rollout(...events);
    await assert.rejects(readAttempt(input),/could not be confirmed/);
  }
});

test("invalid, absent or inconsistent Harbor rewards are missing, never a zero", async t => {
  const {input,result,resultPath,rewardPath} = fixture(t);
  for (const value of [""," ",null,false,"NaN","1x","0x1",-1,2,"1e999"]) {
    writeFileSync(rewardPath,String(value));
    save(resultPath,{...result,verifier_result:{rewards:{reward:value}}});
    assert.deepEqual(await readGrade(input),{score:null});
  }
  writeFileSync(rewardPath,"0.875");
  save(resultPath,{...result,reward_valid:false});
  assert.deepEqual(await readGrade(input),{score:null});
  save(resultPath,result);
  for (const value of ["0.5","", "0.875".padEnd(257)]) {
    writeFileSync(rewardPath,value);
    assert.deepEqual(await readGrade(input),{score:null});
  }
});

test("ambiguous trials and conflicting task identities fail closed", async t => {
  const {input,trial} = fixture(t);
  const denied = async () => {
    await assert.rejects(readAttempt(input),/could not be confirmed/);
    assert.deepEqual(await readGrade(input),{score:null});
  };
  save(join(trial,"config.json"),{task:{path:input.jobDir}});
  await denied();
  save(join(trial,"config.json"),{task:{path:input.taskDir}});
  mkdirSync(join(input.jobDir,"second"));
  await denied();
});

test("symlinked verifier and agent directories are not read", {skip:process.platform === "win32"}, async t => {
  const {input,trial} = fixture(t);
  for (const name of ["agent","verifier"]) {
    const path = join(trial,name);
    const elsewhere = join(input.taskDir,name);
    renameSync(path,elsewhere);
    symlinkSync(elsewhere,path,"dir");
  }
  await assert.rejects(readAttempt(input),/could not be confirmed/);
  assert.deepEqual(await readGrade(input),{score:null});
});
