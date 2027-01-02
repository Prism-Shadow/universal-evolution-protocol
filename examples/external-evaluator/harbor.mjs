// Operator-installed Linux driver for Harbor 0.27 single-step Codex tasks.
// No model call, Docker command or code from the task is run by the UEP service.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { computeSkillBundleSha256 } from "../../packages/rsi-protocol/dist/index.js";
import { bindBenchmark, fingerprint } from "./harbor-benchmark.mjs";
import { readAttempt, readGrade, trial } from "./harbor-result.mjs";
import { trainingEvidence } from "./training-evidence.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const template = "Before starting the task, read {skill_ref} with cat and follow it. Use only the supplied task and inputs.";
const write = (path, value) => writeFile(path, value, {mode:0o600,flag:"wx"});
function check(ok) {
  if (!ok) throw new Error("Harbor deployment or trial does not match the authorized plan");
}

async function command(bin, args, {cwd, env, probe}) {
  if (probe) {
    const {stdout} = await promisify(execFile)(bin, args, {cwd, env, timeout:30000, maxBuffer:65536});
    return stdout.trim();
  }
  // A nonzero exit may still leave a valid native reward (e.g. a scored timeout).
  // Require the finished trial on disk. Never stream process output to the caller.
  await new Promise((resolve, reject) => {
    spawn(bin, args, {cwd, env, stdio:"ignore"}).once("error", reject).once("close", resolve);
  });
}

// Pin the original saved outputs, including the manifest. A task with no
// exported artifacts still has a native grade but cannot be replayed.
async function artifactRef(id, dir) {
  const root = join(dir,"artifacts");
  const manifest = join(root,"manifest.json");
  try {
    check((await lstat(manifest)).isFile() && await realpath(manifest) === manifest);
  } catch (error) {
    if (error.code === "ENOENT") return id;
    throw error;
  }
  return id + ":" + await fingerprint(root);
}

function jobConfig(plan, config, cwd, taskDir, skillDir) {
  const {provider, student, thinking, harness_version, skill_name} = plan;
  const ref = "/root/.agents/skills/" + skill_name + "/SKILL.md";
  return {
    schema_version:1, job_name:"job", jobs_dir:cwd, n_attempts:1, n_concurrent_trials:1,
    quiet:true, retry:{max_retries:0},
    environment:{type:"docker", force_build:true, delete:true, override_gpus:0,
      override_cpus:config.cpus, override_memory_mb:config.memory_mb},
    agents:[{name:"codex", model_name:student, skip_model_parsing:true, skills:[skillDir], kwargs:{
      version:harness_version, web_search:"disabled", reasoning_effort:thinking,
      config:{developer_instructions:template.replace("{skill_ref}",ref), model_provider:provider,
        model_providers:{[provider]:{name:provider,base_url:config.base_url,wire_api:"responses",
          requires_openai_auth:true,supports_websockets:false}}},
    }}],
    tasks:[{path:taskDir}],
  };
}

async function deployment(plan, config, root, run, env) {
  const {provider, student, thinking, harness_version, skill_name, reproduction:recipe} = plan;
  check(plan.harness === "codex" && /^[a-zA-Z0-9][\w.-]*$/.test(skill_name) && plan.target_id === "skill:"+skill_name);
  check([provider,student,thinking,harness_version].every(s => typeof s === "string" &&
    /^[a-zA-Z0-9][\w.-]*$/.test(s) && !/^(external|unknown|default|auto)$/i.test(s)));
  check(plan.digest === computeSkillBundleSha256([{rel_path:"SKILL.md",bytes:Buffer.from(plan.before)}]));
  const cap = config.max_concurrency ?? 2;
  check(Number.isSafeInteger(cap) && cap > 0 && Number.isSafeInteger(plan.concurrency) &&
    plan.concurrency >= 1 && plan.concurrency <= 32);
  // Fixed reproduction environments must match exactly. Ordinary plans authorize an upper bound.
  if (recipe || config.environment_file) check(plan.concurrency <= cap);
  if (plan.executor_concurrency !== undefined) check(plan.executor_concurrency === Math.min(cap,plan.concurrency));
  check([config.cpus,config.memory_mb].every(v => v === undefined || Number.isSafeInteger(v) && v > 0));
  const url = new URL(config.base_url);
  check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash);
  check(isAbsolute(config.harbor_bin) && env.DOCKER_HOST?.startsWith("unix:///"));
  if (recipe) check(recipe.executor === "harbor" && recipe.grader === "harbor-verifier");
  const file = config.environment_file;
  if (recipe || file) check(isAbsolute(file));
  const bytes = file && await readFile(file);
  if (recipe) check(sha(bytes) === recipe.environment_sha256);
  const profile = bytes && JSON.parse(bytes);
  const pin = profile?.benchmark_files_sha256 ?? config.benchmark_files_sha256;
  check(/^[a-f0-9]{64}$/.test(pin) && (!config.benchmark_files_sha256 || pin === config.benchmark_files_sha256));
  const {hash,tasks} = await bindBenchmark(plan, {...config,benchmark_files_sha256:pin}, root);
  const probe = (bin,...args) => run(bin,args,{env,cwd:root,probe:true});
  const harbor = await probe(config.harbor_bin,"--version");
  const docker = await probe("docker","version","--format","{{.Server.Version}}");
  const compose = (await probe("docker","compose","version","--short")).replace(/^v/,"");
  const security = JSON.parse(await probe("docker","info","--format","{{json .SecurityOptions}}"));
  check(harbor === "0.27.0" && docker && compose && Array.isArray(security) && security.includes("name=rootless"));
  const measured = {
    benchmark_id:plan.benchmark_id,benchmark_files_sha256:hash,training:plan.training,test:plan.test,
    train_runs_per_case:plan.train_runs_per_case,runs_per_case:plan.runs_per_case,
    target_id:plan.target_id,skill_digest:plan.digest,harness:plan.harness,harness_version,
    runtime:{provider,model_id:student,thinking},web_search:"disabled",instruction_sha256:sha(template),
    executor:"harbor",harbor_version:harbor,container:"rootless-docker",docker_version:docker,compose_version:compose,
    image_source:"environment/Dockerfile",grader:"harbor-verifier",timeout_source:"task.toml",max_retries:0,
  };
  if (profile) check(isDeepStrictEqual(profile,measured));
  const overlay = config.compose_file;
  if (overlay) check(isAbsolute(overlay));
  const identity = sha(JSON.stringify(["harbor-codex-v1",measured,config,env.DOCKER_HOST,overlay && sha(await readFile(overlay))]));
  return {identity,tasks};
}

async function connect(plan, {run=command, host=process.env}={}) {
  const {UEP_EVALUATION_DIR:root, UEP_HARBOR_CONFIG:path, UEP_HARBOR_AUTH_FILE:auth} = host;
  check(isAbsolute(path) && isAbsolute(root) && await realpath(root) === root);
  const config = JSON.parse(await readFile(path,"utf8"));
  check(isAbsolute(auth));
  const stat = await lstat(auth);
  check(stat.isFile() && (process.platform === "win32" || stat.uid === process.getuid() && !(stat.mode & 0o077)));
  const env = {LANG:"C.UTF-8",HOME:root,TMPDIR:root,PYTHON_DOTENV_DISABLED:"1",PYTHONDONTWRITEBYTECODE:"1",
    LITELLM_MODE:"PRODUCTION",LITELLM_LOCAL_MODEL_COST_MAP:"True"};
  for (const key of ["PATH","DOCKER_HOST","DOCKER_CONFIG","XDG_RUNTIME_DIR"]) if (host[key]) env[key]=host[key];
  const {identity,tasks} = await deployment(plan,config,root,run,env);
  return {identity,tasks,config,root,run,env,auth};
}

// Before strict preflight the service only releases the training partition.
// Never report a successful preflight on behalf of the external coordinator.
export async function checkDeployment(plan, options) {
  const evaluation = {split:"train",case_ids:plan.training_case_ids,repetitions:plan.train_runs_per_case};
  const {identity,config} = await connect({...plan,evaluation},options);
  return {executor:"harbor",deployment_sha256:identity,executor_concurrency:Math.min(plan.concurrency,config.max_concurrency ?? 2)};
}

export async function prepare(plan, options) {
  check(!plan.reproduction || plan.preflight?.ready === true);
  check(plan.evaluation.skill_text && (plan.evaluation.candidate_id || plan.evaluation.skill_text === plan.before));
  const {identity,tasks,config,root,run,env,auth} = await connect(plan,options);
  const {skill_name:skillName,evaluation:batch} = plan;
  const training = batch.split === "train";
  const locate = ({trial_id,case_id}) => {
    check(/^[a-f0-9]{64}$/.test(trial_id) && tasks.has(case_id));
    const cwd = join(root,"harbor",trial_id);
    const {taskDir,task} = tasks.get(case_id);
    const skillDir = join(cwd,"skills",skillName);
    const job = JSON.stringify(jobConfig(plan,config,cwd,taskDir,skillDir));
    return {cwd,job,task,jobDir:join(cwd,"job"),taskDir,skillFile:join(skillDir,"SKILL.md")};
  };
  async function recover(slot) {
    const {cwd,job,task,jobDir,taskDir,skillFile} = locate(slot);
    check(await realpath(cwd) === cwd && await readFile(join(cwd,"job.json"),"utf8") === job &&
      await readFile(skillFile,"utf8") === batch.skill_text);
    const {trajectory,timed_out,...result} = await readAttempt({jobDir,taskDir,training,skillName,
      skillText:batch.skill_text,instruction:template,model:plan.student,provider:plan.provider,
      version:plan.harness_version,thinking:plan.thinking});
    if (result.failure) return result;
    if (plan.reproduction?.required_skill_access) check(result.evidence.skill_access === "read");
    const summary = training && trainingEvidence({task,trajectory,timed_out});
    const {dir} = await trial({jobDir,taskDir});
    const artifact = await artifactRef(slot.trial_id,dir);
    return {artifact,...result,...(summary && {training_evidence:summary,trace:summary.events})};
  }
  return {identity,recover,maxConcurrency:config.max_concurrency ?? 2,
    async answer(slot) {
      check(slot.skill_text === batch.skill_text);
      const {cwd,job,skillFile} = locate(slot);
      const store = join(root,"harbor");
      await mkdir(store,{recursive:true,mode:0o700});
      check(await realpath(store) === store);
      await mkdir(cwd,{mode:0o700}); // exclusive per trial, including after a crash
      await mkdir(join(cwd,"skills",skillName),{recursive:true,mode:0o700});
      await write(skillFile,slot.skill_text);
      const file = join(cwd,"job.json");
      await write(file,job);
      const overlay = config.compose_file ? ["--extra-docker-compose",config.compose_file] : [];
      await run(config.harbor_bin,["run","-c",file,"-q",...overlay],{cwd,env:{...env,HOME:cwd,TMPDIR:cwd,
        CODEX_HOME:join(cwd,".codex"),CODEX_AUTH_JSON_PATH:auth,OPENAI_BASE_URL:config.base_url}});
      return recover(slot);
    },
    async grade(slot) {
      const {cwd,jobDir,taskDir} = locate(slot);
      const {dir} = await trial({jobDir,taskDir});
      check(slot.artifact === await artifactRef(slot.trial_id,dir));
      const first = await readGrade({jobDir,taskDir});
      if (!slot.regrade || first.score !== null) return first;
      // Harbor verifies artifact manifests and requires a separate-mode verifier.
      // This invocation has no model credential and never re-runs the Student.
      if (slot.artifact === slot.trial_id) return first;
      const out = join(cwd,"regrade");
      await mkdir(out,{recursive:true,mode:0o700});
      check(await realpath(out) === out);
      const previous = await readGrade({jobDir:out,taskDir});
      if (previous.score !== null) return previous;
      // Harbor derives the Docker Compose project from the trial name across all working directories.
      const name = "recheck-" + slot.trial_id.slice(0,24);
      await run(config.harbor_bin,["trial","regrade",dir,"--task-path",taskDir,
        "--trials-dir",out,"--trial-name",name],{cwd,env:{...env,HOME:out,TMPDIR:out}});
      return readGrade({jobDir:out,taskDir});
    },
  };
}

if (import.meta.main) {
  check(process.argv.length === 4 && process.argv[2] === "fingerprint" && isAbsolute(process.argv[3]));
  console.log(await fingerprint(process.argv[3]));
}
