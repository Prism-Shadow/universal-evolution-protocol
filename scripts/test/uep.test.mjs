import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { commands, parseCommand } from "../../skills/uep/scripts/commands.mjs";

const script = fileURLToPath(new URL("../../skills/uep/scripts/uep.mjs", import.meta.url));
const create = ["create", "s", "one", "suite", "--canvas-id", "canvas-1", "--algorithm", "skillopt"];
const bind = ["bind-source", "source", "http://127.0.0.1:7337"];

test("help needs no stack and lists only read-only commands as such", () => {
  const help = JSON.parse(execFileSync(process.execPath, [script, "--help"], { encoding: "utf8" }));
  assert.deepEqual(help, commands);
  assert.deepEqual(Object.keys(help).filter((name) => help[name].readOnly), ["list", "show", "preview-bench", "penguin-teacher", "plan", "report"]);
  assert.equal(help.panel.readOnly, false);
  assert.equal(help.handoff.readOnly, false);
  assert.deepEqual(help.handoff.args, ["HANDOFF_ID"]);
  const command = ["handoff", "1".repeat(32), "--action"];
  assert.throws(() => parseCommand(["handoff", "exp_1", "1"]), /HANDOFF_ID/);
  assert.throws(() => parseCommand([...command, "deploy"]), /--action/);
  assert.throws(() => parseCommand([...command, "report"]), /--report-file/);
  assert.throws(() => parseCommand([...command, "status", "--report-file", "unused"]), /--report-file/);
  assert.throws(() => parseCommand(["panel","--handoff-file","untrusted"]), /Unexpected/);
  assert.deepEqual(help.handoff.options.action, ["status", "claim", "inputs", "report", "recheck"]);
  assert.throws(() => parseCommand([...command, "start"]), /--action/);
  for (const name of ["start", "verify", "pause", "resume", "cancel", "repair"]) {
    assert.throws(() => parseCommand([name, "exp_1", "1"]), /--help/);
    assert.throws(() => execFileSync(process.execPath, [script, "project", name], { stdio: "pipe" }), /Unknown UEP project action/);
  }
  for (const name of ["import-session", "import-bench", "bind-source", "create", "deploy"]) {
    assert.equal(help[name].readOnly, false, name);
  }
});

test("Penguin binds only the receiving session and preserves exact optimization settings", () => {
  const row = {sessionId:"parent", provider:"openai", modelId:"astra", thinkingLevel:"xhigh", title:"private"};
  const read = input => execFileSync(process.execPath, [script,"penguin-teacher"], {
    input, encoding:"utf8", stdio:"pipe", env:{...process.env,PENGUIN_SESSION_ID:"parent"},
  });
  assert.deepEqual(JSON.parse(read(JSON.stringify([{...row,sessionId:"other",thinkingLevel:"high"},row]))),
    {provider:"openai",model_id:"astra",thinking_level:"xhigh"});
  for (const input of ["private", "[]", ...[[row,row],[{...row,provider:""}],[{...row,modelId:"external"}],
    [{...row,thinkingLevel:null}]].map(rows => JSON.stringify(rows))]) {
    assert.throws(() => read(input), e => !e.stdout && !e.stderr.includes("private"));
  }
});

test("handoff evaluation selectors apply only to a complete inputs request", () => {
  const args = ["handoff", "1".repeat(32), "--action"];
  const inputs = [...args, "inputs"];
  const target = ["--split", "train", "--side", "candidate"];
  assert.equal(parseCommand([...inputs, ...target, "--candidate-id", "V2"]).values["candidate-id"], "V2");
  assert.equal(parseCommand([...inputs, "--split=test", "--side=baseline"]).values.side, "baseline");
  for (const flags of [["--split", "train"], ["--side", "candidate"], ["--candidate-id", "V2"]]) {
    assert.throws(() => parseCommand([...inputs, ...flags]), /--split and --side/);
  }
  for (const op of ["claim", "recheck", "status", "report"]) {
    const report = op === "report" ? ["--report-file", "batch.json"] : [];
    assert.throws(() => parseCommand([...args, op, ...report, ...target]), /--action inputs/);
  }
  assert.throws(() => parseCommand([...inputs, "--split=test", "--side=baseline", "--candidate-id=V2"]), /--candidate-id/);
  assert.throws(() => parseCommand([...inputs, ...target, "--candidate-id=bad/path"]), /--candidate-id/);
});

test("command options cannot silently carry over to another operation", () => {
  for (const key of ["driver", "credentials-file"]) {
    assert.throws(() => parseCommand([...create, "--" + key, "custom"]), /Unexpected/);
  }
  for (const key of ["canvas-id", "train-runs", "runs", "skill-dir", "seed-session", "model", "provider", "algorithm", "thinking"]) {
    assert.throws(() => parseCommand(["--" + key, "2", ...bind]), /Unexpected/);
  }
  assert.throws(() => parseCommand(["list", "--driver=custom"]), /Unexpected/);
  assert.throws(() => parseCommand([...create, "--gate", "pass"]), /--gate/);
  assert.throws(() => parseCommand([...create, "--verification", "skip"]), /--verification/);
  assert.throws(() => parseCommand(["plan", "exp_1", "1", "--candidate", "private"]), /--candidate/);
  assert.throws(() => parseCommand(create.slice(0,4)), /--canvas-id/);
  assert.throws(() => parseCommand(create.slice(0,6)), /--algorithm/);
  assert.throws(() => parseCommand([...create.slice(0,-1), "bad:name"]), /--algorithm/);
  assert.equal(parseCommand([...create, "--train-runs", "1"]).values["train-runs"], 1);
  assert.throws(() => parseCommand([...create, "--train-runs", "0"]), /1 to 50/);
  assert.throws(() => parseCommand(["constructor"]), /--help/);
  assert.throws(() => parseCommand(["deploy", "exp_1"]), /ROUND/);
  for (const n of ["1", "51", "2.5", "NaN"]) assert.throws(() => parseCommand([...create, "--runs", n]), /2 to 50/);
  for (const n of [2, 50]) assert.equal(parseCommand([...create, "--runs=" + n]).values.runs, n);
  assert.equal(parseCommand(["--driver", "custom", ...bind]).values.driver, "custom");
});

test("status never writes or prints credentials and deploy requires an approved candidate", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "uep-helper-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binding = { project_id: "p", agent_id: null, source_id: "s" };
  const token = "fake-private-token";
  const round = { round: 1, stages: {}, regressions: [], gate_status: "rejected", candidate_hash: "hash" };
  const exp = { ...binding, exp_id: "exp_1", rounds: [round], current_round: 1, private_details: token };
  const writes = [];
  const session = { ...binding, scopes: ["experiment:read", "skills:deploy_approved"] };
  const plan_id = "f".repeat(64);
  const handoff_id = "1".repeat(32);
  const hash = createHash("sha256").update("rsi-skill-v1\0");
  const files = ["SKILL.md", "scripts/commands.mjs", "scripts/uep.mjs"];
  for (const file of files) {
    const bytes = readFileSync(new URL("../../skills/uep/" + file, import.meta.url));
    hash.update(file).update("\0").update(String(bytes.length)).update("\0").update(bytes).update("\0");
  }
  const ref = {exp_id:"exp_1",round:1,plan_id,handoff_id};
  const extraInputs = {};
  const task = {...ref,status:"pending",prompt:token,
    execution:"external",handoff_skill:{source:"skills/uep",version:"1",files,digest:hash.digest("hex")}};
  const root = "/experiments/exp_1/rounds/1/handoff";
  const plan = { plan_id, estimated_trials: 20, dynamic_trials: true, train_runs_per_case: 1, before: token,
    max_trials:24, executor_concurrency:2, trial_budget:{estimated_train:8, estimated_test:12, max_train:12, max_test:12},
    algorithm_config:{implementation:"demo",implementation_version:"1",max_updates:2},
    target: { target_id: "skill:one", version: { digest: "base" } } };
  const server = createServer(async (req, res) => {
    const route = req.url.replace(/^\/console\/v1/, "");
    const data = {
      "/healthz": { ok: true, service: "rsi-server", protocol_version: "v1" },
      "/session": session,
      "/benchmarks/import": {format:"harbor",diagnostic:30,holdout:50,question:token,
        benchmark:{benchmark_id:"suite",case_ids:["one","two"],split:{diagnostic:["one"],holdout:["two"]}}},
      ["/handoffs/" + handoff_id]: ref,
      [root]: task,
      [root+"/access"]:{...task,capability:"a".repeat(64)},
      [root+"/skill/claim"]:{...task,status:"claimed"},
      [root+"/skill/status"]:task,
      [root+"/skill/inputs"]:{...task,inputs:{before:"baseline",training_case_ids:["t1"],algorithm:"skillopt",
        provider:"custom",student:"alias",skill_name:"office",binding_id:"office",generation:7,seed_evidence:[{session_id:"chosen",record_count:2}],
        train_runs_per_case:1,runs_per_case:3,test_case_ids:[token],...extraInputs}},
      [root+"/skill/report"]:{...ref,status:task.status,external_report:task.external_report},
      [root+"/skill/recheck"]:task,
      "/sources": { sources: [{ ...binding, harness_type: "codex" }] },
      "/verifications": { experiment: exp },
      "/experiments/exp_1/rounds/1/plan": plan,
      "/experiments/exp_1/rounds/1/report": { ...task, candidate: token, trials: [{ session_id: token }] },
      "/experiments": { experiments: [exp] },
      "/benchmarks": { benchmarks: [] },
      "/experiments/exp_1": { experiment: exp },
      "/experiments/exp_1/rounds/1/deploy": { gate_decision: "approved", backup_id: "backup" },
    }[route];
    if (req.method !== "GET") {
      let body = "";
      for await (const chunk of req) body += chunk;
      writes.push([req.method, route, body]);
      if (route.startsWith(root+"/skill/")) assert.equal(req.headers.authorization,"Bearer "+"a".repeat(64));
    }
    res.writeHead(data ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(data ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const handoff = join(dir, "handoff.json");
  writeFileSync(handoff, JSON.stringify({
    ...binding, version: 1, driver: "codex", console_token: token,
    l3_url: "http://127.0.0.1:" + server.address().port,
  }), { mode: 0o600 });
  const run = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...args, "--handoff-file", handoff],
      { timeout: 10000, env: { ...process.env, RSI_SERVER_HOME: dir } });
    assert.ok(!(stdout + stderr).includes(token));
    return JSON.parse(stdout);
  };
  assert.equal((await run("list")).experiments[0].exp_id, "exp_1");
  assert.equal((await run("show", "exp_1")).gate_status, "rejected");
  const deploy = () => run("deploy", "exp_1", "1");
  await assert.rejects(deploy, /not approved/);
  round.gate_status = "approved";
  round.candidate_hash = "";
  await assert.rejects(deploy, /not approved/);
  assert.deepEqual(writes, []);
  round.candidate_hash = "hash";
  assert.equal((await deploy()).gate_decision, "approved");
  assert.deepEqual(writes, [["POST", "/experiments/exp_1/rounds/1/deploy",
    JSON.stringify({ candidate_hash: "hash", rollout_stage: "canary" })]]);

  session.scopes.push("experiment:run");
  await assert.rejects(() => run(...create), /Update UEP/);
  assert.equal(writes.length, 1);
  session.features = { external_algorithms: [{ name: "skillopt" }] };
  exp.verification_mode = "evolve";
  exp.execution = "external";
  assert.deepEqual((await run("list")).algorithms, ["skillopt"]);
  assert.equal((await run(...create)).execution, "external");
  assert.equal(writes.at(-1)[1], "/verifications");
  assert.deepEqual(JSON.parse(writes.at(-1)[2]), {
    verification_mode: "evolve", execution: "external", canvas_id: "canvas-1",
    source_id: "s", skill_name: "one", benchmark_id: "suite", algorithm: "skillopt",
    train_runs_per_case: 1, runs_per_case: 3, runtime: {},
  });
  const args = ["exp_1", "1"];
  await assert.rejects(deploy, /cannot authorize deployment/);
  assert.equal(writes.length, 2);
  const preview = await run("plan", ...args);
  assert.equal(preview.plan_id, plan_id);
  assert.equal(preview.estimated_trials, 20);
  assert.equal(preview.dynamic_trials, true);
  assert.equal(preview.executor_concurrency, 2);
  assert.equal(preview.max_trials, 24);
  assert.deepEqual(preview.trial_budget, plan.trial_budget);
  assert.deepEqual(preview.algorithm_config, plan.algorithm_config);
  assert.equal("before" in preview, false);
  assert.equal((await run("report", ...args)).execution, "external");
  assert.equal(writes.length, 3);
  const link = "https://github.com/owner/repo/tree/main/office";
  await assert.rejects(() => run("preview-bench",link+"?token=secret"), /public GitHub URL/);
  assert.deepEqual(await run("preview-bench",link), {format:"harbor",diagnostic:30,holdout:50,saved:false});
  assert.deepEqual(JSON.parse(writes.at(-1)[2]),{format:"workbench_source",github_url:link,preview:true});
  const call = (op, ...opts) => run("handoff", handoff_id, "--action",op,...opts);
  await assert.rejects(() => run("handoff", "invalid"), /Use the handoff ID/);
  await assert.rejects(() => run("handoff", "2".repeat(32)), /HTTP 404/);
  ref.handoff_id = "2".repeat(32);
  await assert.rejects(() => call("claim"), /Invalid handoff reference/);
  ref.handoff_id = handoff_id;
  ref.plan_id = "a".repeat(64);
  await assert.rejects(() => call("claim"), /does not match this plan/);
  ref.plan_id = plan_id;
  assert.equal((await call("status")).status, "pending");
  await assert.rejects(() => call("claim"), /not authorized/);
  assert.equal(writes.length, 4);
  await t.test("local Harbor import preserves task rubric text", async () => {
    const suite = join(dir,"suite");
    for (const id of ["one","two"]) {
      const taskDir = join(suite,"tasks",id);
      mkdirSync(join(taskDir,"rubric"),{recursive:true});
      writeFileSync(join(taskDir,"instruction.md"),"Question "+id);
      writeFileSync(join(taskDir,"task.toml"),"[metadata]\n");
      writeFileSync(join(taskDir,id === "one" ? "rubric.md" : "rubric/README.md"),"Rule "+id);
    }
    assert.equal((await run("import-bench","suite",suite)).case_count,2);
    const {tasks} = JSON.parse(writes.at(-1)[2]);
    assert.deepEqual(tasks.map(t => t.rubric).sort(),["Rule one","Rule two"]);
  });
  await t.test("external Teacher can read approved training inputs and report multiple candidates", async () => {
    const file = join(dir,"report.json");
    const submit = () => call("report","--report-file",file);
    task.status = "authorized";
    await assert.rejects(() => call("inputs"), /claimed external/);
    await assert.rejects(submit, /claimed external/);
    task.handoff_skill.files = ["SKILL.md"];
    await assert.rejects(() => call("claim"), /Unexpected handoff Skill files/);
    task.handoff_skill.files = files;
    assert.equal((await call("claim")).status,"claimed");
    task.status = "claimed";
    assert.deepEqual((await call("inputs")).inputs, {before:"baseline",training_case_ids:["t1"],algorithm:"skillopt",
      provider:"custom",student:"alias",skill_name:"office",binding_id:"office",generation:7,seed_evidence:[{session_id:"chosen",record_count:2}],
      train_runs_per_case:1,runs_per_case:3});
    assert.deepEqual(JSON.parse(writes.at(-1)[2]),{plan_id,handoff_id});
    const query = {split:"train",side:"candidate",candidate_id:"V2"};
    const trial = {case_id:"t1",repeat:1,trial_id:"t0",scored:true};
    const evaluation = {...query,skill_text:"candidate text",case_ids:["t1"],repetitions:1,recorded:[trial]};
    extraInputs.evaluation = {...evaluation, private:token, recorded:[{...trial,trace_filepath:token}]};
    const plain = await call("inputs");
    assert.equal(plain.plan_id,undefined);
    assert.equal(plain.inputs.evaluation,undefined);
    const batch = await call("inputs","--split=train","--side=candidate","--candidate-id=V2");
    assert.deepEqual(JSON.parse(writes.at(-1)[2]),{plan_id,handoff_id,evaluation:query});
    assert.equal(batch.plan_id,plan_id);
    assert.deepEqual(batch.inputs.evaluation,evaluation);
    await assert.rejects(() => call("inputs","--split=train","--side=baseline"),/mismatched evaluation/);
    delete extraInputs.evaluation;
    const previous = writes.length;
    for (const value of [token, "[]", JSON.stringify({kind:"deploy"}), " ".repeat(1024*1024+1)]) {
      writeFileSync(file,value);
      await assert.rejects(submit, e => /JSON report file/.test(e.stderr) && !e.stderr.includes(token));
    }
    assert.equal(writes.length,previous);
    const report = {kind:"trials",split:"train",side:"baseline",trials:[{case_id:"t1",repeat:1,score:83}]};
    writeFileSync(file,JSON.stringify(report));
    Object.assign(task,{max_trials:8,dynamic_trials:false,
      trial_budget:{estimated_train:4,max_train:4,estimated_test:4,max_test:4,private:token}});
    task.external_report = {stage:"train",status:"running",trial_progress:{scored:1,recorded:3,planned:8,max_trials:8,invalid:2},
      train:{baseline:{score_mean:83,score_std:null,n_attempt:1,raw:token,
        usage_by_attempt:[{n_input_tokens:32,n_output_tokens:10,cost:token,private:token,duration_ms:123}]}},
      teacher:{model_id:"teacher",thinking:"xhigh",raw:token,cost:0},summary:"note",
      test:{baseline:{score_mean:71}},before:token,candidate:token,verified:false};
    const receipt = await submit();
    assert.equal(writes.at(-1)[1],root+"/skill/report");
    assert.deepEqual(JSON.parse(writes.at(-1)[2]),{plan_id,handoff_id,report});
    assert.deepEqual(receipt.external_report.trial_progress,{scored:1,recorded:3,planned:8,max_trials:8,invalid:2});
    assert.equal(receipt.max_trials,8);
    assert.equal(receipt.dynamic_trials,false);
    assert.deepEqual(receipt.trial_budget,{estimated_train:4,max_train:4,estimated_test:4,max_test:4});
    assert.equal(receipt.external_report.train.baseline.score_mean,83);
    assert.deepEqual(receipt.external_report.train.baseline.usage_by_attempt,
      [{duration_ms:123,n_input_tokens:32,n_output_tokens:10,n_cache_tokens:null,cost:null}]);
    assert.equal(receipt.external_report.test,undefined);
    assert.equal(receipt.external_report.teacher,undefined);
    assert.equal(receipt.external_report.summary,undefined);
    assert.deepEqual(await call("recheck"),receipt);
    Object.assign(task.external_report,{budget_status:"exceeded",budget_warning:token,
      trial_progress:{scored:10,recorded:10,planned:8,max_trials:8,invalid:0}});
    const historical = (await call("status")).external_report;
    assert.equal(historical.budget_status,"exceeded");
    assert.match(historical.budget_warning,/exceed the approved budget/);
    assert.equal(historical.trial_progress.recorded,10);
    assert.equal(JSON.stringify(historical).includes(token),false);
    delete task.external_report.budget_status;
    delete task.external_report.budget_warning;
    Object.assign(task.external_report, {
      status: "completed", final_side: "candidate", final_candidate_id: "V1",
      candidates: [
        { candidate_id: "V1", train: {score_mean: 86, raw: token}, text: token },
        { candidate_id: "V2", text: token },
      ],
    });
    const completed = (await run("report", ...args)).external_report;
    assert.equal(completed.final_candidate_id, "V1");
    assert.equal(completed.summary,"note");
    assert.deepEqual(completed.teacher,{model_id:"teacher",thinking:"xhigh",cost:0,duration_ms:null,
      n_input_tokens:null,n_output_tokens:null,n_cache_tokens:null});
    assert.deepEqual(completed.candidates, [
      { candidate_id: "V1", train: {score_mean: 86} }, { candidate_id: "V2" },
    ]);
    task.status = "completed";
    assert.equal((await call("recheck")).external_report.test.baseline.score_mean,71);
    await assert.rejects(submit,/not authorized/);
  });

  await t.test("resolves a Penguin service by experiment ID and never falls back from an invalid binding", async t => {
    let staleHits = 0;
    const stale = createServer((_req,res) => { staleHits++; res.writeHead(404).end(); });
    await new Promise(resolve => stale.listen(0,"127.0.0.1",resolve));
    t.after(() => stale.close());
    const oldUrl = "http://127.0.0.1:"+stale.address().port;
    const old = join(dir,"old.json");
    const config_file = join(dir,"l3-config.json");
    const l3_url = "http://127.0.0.1:"+server.address().port;
    const folder = join(dir,"handoff-bindings");
    const pointer = join(folder,handoff_id+".json");
    const save = (file,value) => writeFileSync(file,JSON.stringify(value),{mode:0o600});
    mkdirSync(folder,{mode:0o700});
    save(old,{...binding,version:1,driver:"codex",l3_url:oldUrl,console_token:token});
    save(config_file,{l3_url,console_token:token+"-saved"});
    const sessions = [];
    server.on("request",req => {
      if (req.url === "/console/v1/session") sessions.push(req.headers.authorization);
    });
    const target = {version:1,config_file,l3_url,expires_at:new Date(Date.now()+3600000).toISOString()};
    save(pointer,target);
    const algorithm = join(dir,"toolkit");
    mkdirSync(algorithm);
    writeFileSync(join(algorithm,"SKILL.md"),"Mock algorithm");
    const invoke = async (action,...args) => {
      const {stdout,stderr} = await promisify(execFile)(process.execPath,
        [script,"handoff",handoff_id,"--action",action,...args],
        {timeout:10000,env:{...process.env,RSI_SERVER_HOME:dir,PENGUIN_RSI_HANDOFF_FILE:old,UEP_ALGORITHM_DIR:algorithm}});
      assert.ok(!(stdout+stderr).includes(token));
      return JSON.parse(stdout);
    };
    task.status = "claimed";
    delete task.external_report;
    const reproduction = {
      schema_version:1,harness_version:"0.180.0",teacher_model:"teacher",teacher_thinking:"xhigh",
      teacher_context:"isolated_per_update",implementation:"skillopt",implementation_version:"0.2.19-rc.2",
      implementation_sha256:"c".repeat(64),adaptation:"office",parameters:{edit_budget:4},
      executor:"harbor",grader:"native",environment_sha256:"d".repeat(64),
      max_updates:2,selection:"strict_train_improvement",test_versions:"accepted",
    };
    const preflight = {ready:false,checks:{service_binding:"ready",student_model:"configured",
      teacher:"unknown",algorithm:"unknown",benchmark:"ready",executor:"unknown",grader:"unknown"}};
    Object.assign(extraInputs,{reproduction,preflight,harness_version:"0.180.0",test_candidate_ids:[token]});
    assert.equal((await invoke("status")).status,"claimed");
    assert.equal(sessions.at(-1),"Bearer "+token+"-saved");
    const standard = join(dir,"workbench-handoff.json");
    save(standard,{...binding,version:1,driver:"codex",l3_url:oldUrl,console_token:token});
    assert.equal((await invoke("status","--handoff-file",standard)).status,"claimed");
    assert.equal(sessions.at(-1),"Bearer "+token+"-saved");
    const registry = join(dir,"uep-evaluators.json");
    const path = join(dir,"evaluator");
    const contents = "#!/bin/sh\nexit 1\n";
    writeFileSync(path,contents,{mode:0o700});
    const entry = {project_id:"p",source_id:"s",benchmark_id:"mini",benchmark_digest:"1".repeat(64),
      path,sha256:createHash("sha256").update(contents).digest("hex")};
    Object.assign(extraInputs,{source_id:"s",benchmark_id:"mini",benchmark_digest:entry.benchmark_digest,
      local_evaluator:{path:"/untrusted"}});
    assert.equal((await invoke("inputs")).local_evaluator,undefined);
    save(registry,[entry]);
    assert.deepEqual((await invoke("inputs")).local_evaluator,{status:"matched",path});
    save(registry,[{...entry,project_id:"another"}]);
    assert.equal((await invoke("inputs")).local_evaluator,undefined);
    for (const entries of [[entry,entry],[{...entry,benchmark_digest:"0".repeat(64)}],[{...entry,path:"relative"}]]) {
      save(registry,entries);
      assert.deepEqual((await invoke("inputs")).local_evaluator,{status:"unavailable"});
    }
    save(registry,[entry]);
    writeFileSync(path,contents+"# changed");
    assert.deepEqual((await invoke("inputs")).local_evaluator,{status:"unavailable"});
    rmSync(registry);
    const {inputs, local_algorithm} = await invoke("inputs");
    assert.equal(local_algorithm.status,"mismatch");
    assert.match(local_algorithm.implementation_sha256,/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(local_algorithm).includes("Mock algorithm"));
    reproduction.implementation_sha256 = local_algorithm.implementation_sha256;
    assert.equal((await invoke("inputs")).local_algorithm.status,"matched");
    assert.equal(inputs.reproduction.implementation_sha256,"c".repeat(64));
    assert.deepEqual(inputs.preflight,preflight);
    assert.equal(inputs.harness_version,"0.180.0");
    assert.equal(inputs.test_candidate_ids,undefined);
    const report = {kind:"preflight",observed:reproduction,executor_ready:true,grader_ready:true};
    const file = join(dir,"preflight.json");
    save(file,report);
    await invoke("report","--report-file",file);
    assert.deepEqual(JSON.parse(writes.at(-1)[2]),{plan_id,handoff_id,report});
    Object.assign(extraInputs,{final_side:"candidate",final_candidate_id:"V2",test_case_ids:["q1"],test_candidate_ids:["V1","V2"]});
    assert.deepEqual((await invoke("inputs")).inputs.test_candidate_ids,["V1","V2"]);

    const reject = () => assert.rejects(() => invoke("status"), e =>
      e.code === 1 && !(e.stdout+e.stderr).includes(token));
    save(pointer,{...target,expires_at:new Date(0).toISOString()});
    await reject();
    await assert.rejects(() => invoke("status","--handoff-file",standard), /Invalid or expired Workbench binding/);
    assert.equal((await invoke("status","--handoff-file",handoff)).status,"claimed");
    assert.equal(sessions.at(-1),"Bearer "+token);
    save(pointer,{...target,l3_url:oldUrl});
    await reject();
    save(pointer,target);
    if (process.platform !== "win32") {
      for (const path of [folder,pointer,config_file]) {
        const mode = path === folder ? 0o700 : 0o600;
        chmodSync(path,mode | 0o044);
        await reject();
        chmodSync(path,mode);
      }
    }
    assert.equal(staleHits,0);
  });
});
