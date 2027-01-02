import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { hashBenchmarkDirectory } from "../src/benchmarks/format.js";
import { convertHarborRefToOfficial } from "../src/benchmarks/harbor.js";
import { BenchmarkStore } from "../src/benchmarks/store.js";

const {bindBenchmark,fingerprint} = await import(new URL("../../../examples/external-evaluator/harbor-benchmark.mjs",import.meta.url).href);

function tempDir() {
  const top = realpathSync.native(mkdtempSync(join(tmpdir(),"harbor-bind-")));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(top,{recursive:true,force:true});
  });
  return top;
}

async function fixture() {
  const top = tempDir(), raw = join(top,"benchmark"), db = join(top,"store"), work = join(top,"work");
  const tasks = (["train","test"] as const).map((split,i) => {
    const task_id = i ? "b" : "a", task_dir = join(raw,split,"sample-" + task_id);
    const task_toml = "[metadata]\nrsi_task_id = '" + task_id + "'\nrsi_split = \"" + split + "\" # hint\n";
    const instruction = i ? "Synthetic B\n" : "Synthetic A";
    mkdirSync(join(task_dir,"tests"),{recursive:true});
    mkdirSync(join(task_dir,"environment"));
    writeFileSync(join(task_dir,"task.toml"),task_toml);
    writeFileSync(join(task_dir,"instruction.md"),instruction);
    writeFileSync(join(task_dir,"tests","test.sh"),"echo 1");
    writeFileSync(join(task_dir,"environment","Dockerfile"),"FROM scratch");
    return {task_id,task_dir,split,task_toml,instruction};
  });
  vi.stubEnv("RSI_HARBOR_ROOTS",raw);
  const store = new BenchmarkStore(db);
  const {content_sha256,split_digest,split} = await store.importBenchmark("p",{
    format:"harbor_ref",benchmark_id:"mock",source_dir:raw,tasks,
  },new Date().toISOString(),()=>false);
  const dir = join(db,"benchmarks","p","mock");
  const config = {benchmark_dir:dir,benchmark_files_sha256:await fingerprint(raw)};
  const plan = {
    benchmark_id:"mock",benchmark_digest:content_sha256,split_digest,
    training:1,test:1,training_case_ids:split.diagnostic,
    evaluation:{split:"train",case_ids:split.diagnostic},
  };
  return {top,raw,work,dir,config,plan,split,tasks};
}

it("hashes binary and hidden files in bytewise UTF-8 path order including benchmark/ and LF", async () => {
  const root = tempDir();
  const hash = (data:Buffer|string) => createHash("sha256").update(data).digest("hex");
  let manifest = "";
  for (const name of [".hidden","a-","a/z","\uE000","\u{10000}"]) {
    if (name === "a/z") mkdirSync(join(root,"a"));
    const bytes = Buffer.from([0,255,1]);
    writeFileSync(join(root,name),bytes);
    manifest += hash(bytes) + "  benchmark/" + name + "\n";
  }
  expect(await fingerprint(root)).toBe(hash(manifest));
});

it("binds an actual import, returns only the requested group, and can relocate the raw files", async () => {
  const {top,raw,plan,config,work,tasks,split} = await fixture();
  const train = await bindBenchmark(plan,config,work);
  expect(train.hash).toBe(config.benchmark_files_sha256);
  expect([...train.tasks]).toEqual([[split.diagnostic[0],{taskDir:tasks[0]!.task_dir,task:"Synthetic A"}]]);
  const task_root = join(top,"copy");
  renameSync(raw,task_root);
  const test = await bindBenchmark({...plan,test_case_ids:split.holdout,evaluation:{split:"test",case_ids:split.holdout}},
    {...config,task_root},work);
  expect([...test.tasks]).toEqual([[split.holdout[0],{taskDir:join(task_root,"test","sample-b"),task:"Synthetic B\n"}]]);
});

it("binds the promoted Release benchmark/ subtree with the same original manifest and pinned ZIP", async () => {
  const {raw,dir,tasks,work,config,plan,split} = await fixture();
  const release = join(dir,".rsi","release");
  const benchmark_release = {url:"https://github.com/mock/mock/releases/download/v1/tasks.zip",sha256:"a".repeat(64)};
  renameSync(raw,release);
  const {files,harborConfig} = convertHarborRefToOfficial({
    format:"harbor_ref",benchmark_id:"mock",source_dir:release,
    tasks:tasks.map(t => ({...t,task_dir:t.task_dir.replace(raw,release),rubric:"Custom rule"})),
  },new Date().toISOString(),true,{kind:"zip",url:benchmark_release.url,ref:benchmark_release.sha256});
  for (const file of files) writeFileSync(join(dir,file.rel_path),file.bytes);
  writeFileSync(join(dir,".rsi","harbor.json"),JSON.stringify(harborConfig));
  const input = {...plan,benchmark_release,benchmark_digest:await hashBenchmarkDirectory(dir)};
  const result = await bindBenchmark(input,config,work);
  expect(result.hash).toBe(config.benchmark_files_sha256);
  expect(result.tasks.get(split.diagnostic[0]).taskDir).toBe(join(release,"train","sample-a"));
  input.benchmark_release.sha256 = "b".repeat(64);
  await expect(bindBenchmark(input,config,work)).rejects.toThrow();
});

it("rejects a different task with identical instructions even when its directory and ID agree", async () => {
  const {raw,dir,plan,config,work,split,tasks} = await fixture();
  const task = tasks[0]!;
  writeFileSync(join(task.task_dir,"task.toml"),task.task_toml.replace("'a'","'other'"));
  const sidecar = join(dir,".rsi","harbor.json");
  const refs = JSON.parse(readFileSync(sidecar,"utf8"));
  refs.tasks[split.diagnostic[0]!].task_id = "other";
  writeFileSync(sidecar,JSON.stringify(refs));
  config.benchmark_files_sha256 = await fingerprint(raw);
  await expect(bindBenchmark(plan,config,work)).rejects.toThrow();
});

it("rejects a changed snapshot, split, requested group, verifier or mismatched task identity", async () => {
  const {plan,config,work,split,raw,tasks,dir} = await fixture();
  const change = (patch:object) => expect(bindBenchmark({...plan,...patch},config,work)).rejects.toThrow();
  await change({benchmark_id:"other"});
  await change({split_digest:"unbound"});
  await change({evaluation:{split:"train",case_ids:split.holdout}});
  await change({evaluation:{split:"test",case_ids:split.holdout}});
  const task = tasks[0]!;
  writeFileSync(join(task.task_dir,"tests","test.sh"),"echo 0");
  await change({});
  const repin = async () => {
    config.benchmark_files_sha256 = await fingerprint(raw);
    await change({});
  };
  writeFileSync(join(task.task_dir,"task.toml"),task.task_toml.replace("'a'","'x'"));
  await repin();
  writeFileSync(join(task.task_dir,"task.toml"),task.task_toml);
  writeFileSync(join(task.task_dir,"instruction.md"),"Other");
  await repin();
  writeFileSync(join(task.task_dir,"instruction.md"),task.instruction);
  writeFileSync(join(dir,split.holdout[0]!,"rubric","README.md"),"Changed");
  await repin();
});

it("rejects overlapping workspaces, stale references and task paths outside the source", async () => {
  const {top,plan,config,work,split,raw,dir} = await fixture();
  for (const cwd of [top,raw,join(dir,"queue"),join(raw,"queue")]) {
    await expect(bindBenchmark(plan,config,cwd)).rejects.toThrow();
  }
  const sidecar = join(dir,".rsi","harbor.json");
  const refs = JSON.parse(readFileSync(sidecar,"utf8"));
  const train = refs.tasks[split.diagnostic[0]!];
  for (const task_dir of [top,refs.tasks[split.holdout[0]!].task_dir]) {
    train.task_dir = task_dir;
    writeFileSync(sidecar,JSON.stringify(refs));
    await expect(bindBenchmark(plan,config,work)).rejects.toThrow();
  }
});

it.skipIf(process.platform === "win32")("refuses symlinks in a task package and sidecar", async () => {
  const {plan,config,work,raw,dir} = await fixture();
  const file = join(dir,".rsi","harbor.json");
  renameSync(file,file+".actual");
  symlinkSync(file+".actual",file);
  await expect(bindBenchmark(plan,config,work)).rejects.toThrow();
  symlinkSync(dir,join(raw,"link"));
  await expect(fingerprint(raw)).rejects.toThrow();
});
