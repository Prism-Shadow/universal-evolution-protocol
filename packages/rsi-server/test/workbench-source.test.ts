import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { taskDigests } from "../src/project/checks.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { sourceFiles } from "../src/benchmarks/source-files.js";
import { admin, openStack } from "./helpers.js";
import { file, zip } from "./zip-fixture.js";

const official = [file("benchmark_config.toml", 'id = "sample"\ntitle = "Sample"\n'),
  file("CASE-001-a/statement/README.md", "first"), file("CASE-002-b/statement/README.md", "second")];
const preview = {format:"workbench_source",preview:true};

const stacks: Awaited<ReturnType<typeof openStack>>[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (stacks.length) await stacks.pop()!.close();
});

async function consoleFixture() {
  const stack = await openStack();
  stacks.push(stack);
  const response = await admin(stack.app,"/admin/v1/console-tokens",{
    method:"POST", body:JSON.stringify({ project_id:"p1",name:"local-fixture" }),
  });
  const {secret} = await response.json() as {secret:string};
  const post = (body: unknown) => stack.app.request("/console/v1/benchmarks/import",{
    method:"POST", headers:{ authorization:`Bearer ${secret}`, "content-type":"application/json" }, body:JSON.stringify(body),
  });
  return {stack,post};
}

type Preview = Awaited<ReturnType<BenchmarkStore["prepareWorkbenchSource"]>>["preview"];
function confirm(body: object, p: Preview) {
  return {...body,preview:false,snapshot_sha:p.snapshot_sha,expected_content_sha256:p.content_sha256,expected_split_digest:p.split_digest};
}

it("previews without writing and imports only Harbor descriptions with a frozen 30/50 split", async () => {
  const {stack,post} = await consoleFixture();
  const entries = Array.from({length:80},(_,i) => `office-${i}`);
  const files = [file("demo/dataset.toml",'[dataset]\nname = "office"'),
    file("demo/selection/tasks.tsv",["task_id\tsplit",...entries.map((name,i) => `${name}\t${i<30 ? "train":"test"}`)].join("\n")),
    ...entries.flatMap(name => [file(`demo/tasks/office/${name}/task.toml`,`[metadata]\nrsi_task_id = "${name}"`),
      file(`demo/tasks/office/${name}/instruction.md`,`Question ${name}`),
      file(`demo/tasks/office/${name}/tests/test.sh`,"SECRET_VERIFIER"),
      file(`demo/tasks/office/${name}/solution/solve.sh`,"SECRET_SOLUTION"),
      file(`demo/tasks/office/${name}/environment/Dockerfile`,"SECRET_ENVIRONMENT")])];
  const body = {...preview,files};
  const result = await post(body);
  expect(result.status,await result.clone().text()).toBe(200);
  const p = await result.json() as Preview;
  expect(p).toMatchObject({format:"harbor",status:"draft",benchmark_id:"office",diagnostic:30,holdout:50,runtime_verified:false});
  expect(JSON.stringify(p)).not.toMatch(/SECRET|Question/);
  const changed = confirm(body,p);
  expect((await post({...changed,expected_split_digest:"changed"})).status).toBe(409);
  files.at(-1)!.content_base64 = Buffer.from("different").toString("base64");
  expect((await post(changed)).status).toBe(409);
  expect(existsSync(join(stack.dir,"benchmarks","p1","office"))).toBe(false);
  files.at(-1)!.content_base64 = Buffer.from("SECRET_ENVIRONMENT").toString("base64");
  const saved = await post(changed);
  expect(saved.status,await saved.clone().text()).toBe(201);
  expect(await saved.json()).toMatchObject({benchmark:{content_sha256:p.content_sha256, split_digest:p.split_digest,
    manifest:{status:"draft"}, split:p.split,allow_uneven_split:true}});
  const store = new BenchmarkStore(stack.dir);
  expect(await store.readHarborConfig("p1","office")).toBeNull();
  expect(JSON.stringify(await store.getBenchmarkDetail("p1","office"))).not.toContain("SECRET");
});

it("preserves a single JSON manifest and the existing group endpoint", async () => {
  const {post} = await consoleFixture();
  const raw = {benchmark_id:"legacy",name:"Legacy",diagnostic:[{case_id:"one",question:"first",rubric:"yes"}],
    holdout:[{case_id:"two",question:"second",rubric:"yes"}]};
  const body = {...preview,files:[file("legacy/questions.json",JSON.stringify(raw))]};
  const p = await (await post(body)).json() as Preview;
  expect(p).toMatchObject({benchmark_id:"legacy",name:"Legacy",diagnostic:1,holdout:1,status:"published"});
  const previous = await (await post({...raw,preview:true})).json();
  expect(previous).toMatchObject({content_sha256:p.content_sha256,split_digest:p.split_digest});
  expect((await post(confirm(body,p))).status).toBe(201);
  expect(await (await post({...raw,preview:false})).json()).toMatchObject({reused:true});
});

it("imports explicit Harbor text rubrics for scoring and requires the user to declare an absent split", async () => {
  const {post} = await consoleFixture();
  const files = ["a","b","c","d"].flatMap(id => [
    file(`office/${id}/task.toml`, `[metadata]\nrsi_task_id = "${id}"`),
    file(`office/${id}/instruction.md`, `Question ${id}`),
    file(`office/${id}/rubric.md`, `Expected ${id}`),
  ]);
  const body = {...preview,files};
  const draft = await (await post(body)).json() as Preview;
  expect(draft).toMatchObject({needs_split:true,diagnostic:0,holdout:0,case_ids:expect.any(Array)});
  expect((await post(confirm(body,draft))).status).toBe(400);
  const partitioned = {...body,split:{diagnostic:["a"],holdout:["b","c","d"]}};
  const p = await (await post(partitioned)).json() as Preview;
  expect(p).toMatchObject({grading:"text_rubric",status:"published",diagnostic:1,holdout:3,runtime_verified:false});
  expect(JSON.stringify(p)).not.toContain("Expected");
  expect(await (await post(confirm(partitioned,p))).json()).toMatchObject({
    benchmark:{manifest:{status:"published"},split:p.split,allow_uneven_split:true}
  });
  const partial = await (await post({...partitioned,files:files.slice(0,-1)})).json();
  expect(partial).toMatchObject({status:"draft"});
});

it("retains native official contents and checks the supplied partition before committing", async () => {
  const {post} = await consoleFixture();
  const split = {diagnostic:["CASE-002-b"],holdout:["CASE-001-a"]};
  const files = [...official,file("split.json",JSON.stringify(split))];
  const body = {...preview,zip_base64:zip(files).toString("base64")};
  const p = await (await post(body)).json() as Preview;
  expect(p).toMatchObject({format:"official",status:"published",name:"Sample",split});
  expect((await post({...preview,files,split:{diagnostic:split.holdout,holdout:split.diagnostic}})).status).toBe(400);
  expect((await post({...preview,files:[...files,file("CASE-001-a/eval/run_eval.sh","no")]})).status).toBe(400);
  expect((await post({...body,preview:false})).status).toBe(409);
  expect(await (await post(confirm(body,p))).json()).toMatchObject({benchmark:{content_sha256:p.content_sha256,split}});
});

it("pins a public GitHub archive to its preflight SHA without forwarding credentials", async () => {
  const {post} = await consoleFixture();
  const sha = "b".repeat(40);
  const archive = zip([...official.map(f => ({...f,rel_path:"repo-snapshot/"+f.rel_path})),file("repo-snapshot/other","ignore")]);
  const network = vi.fn(async (url:string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    if (url === "https://api.github.com/repos/org/repo/commits/main") return Response.json({sha});
    expect(url).toBe(`https://codeload.github.com/org/repo/zip/${sha}`);
    return new Response(new Uint8Array(archive));
  });
  vi.stubGlobal("fetch",network);
  const body = {...preview,github_url:"https://github.com/org/repo/tree/main",split:{diagnostic:["CASE-001-a"],holdout:["CASE-002-b"]}};
  const p = await (await post(body)).json() as Preview;
  expect(p).toMatchObject({snapshot_sha:sha,diagnostic:1,holdout:1});
  expect((await post({...confirm(body,p),snapshot_sha:undefined})).status).toBe(400);
  expect((await post(confirm(body,p))).status).toBe(201);
  expect(network).toHaveBeenCalledTimes(3);
});

it("fetches just the pinned GitHub folder, even if unrelated files exceed upload limits", async () => {
  const {post} = await consoleFixture();
  const sha = "c".repeat(40);
  const tree = official.map(f => ({path:"sub/"+f.rel_path, type:"blob", mode:"100644", size:Buffer.from(f.content_base64,"base64").length}));
  tree.push({path:"unrelated/large",type:"blob",mode:"100644",size:90_000_000});
  const network = vi.fn(async (url:string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    if (url === "https://api.github.com/repos/org/repo/commits/main") return Response.json({sha});
    if (url === `https://api.github.com/repos/org/repo/git/trees/${sha}?recursive=1`) return Response.json({tree,truncated:false});
    const f = official.find(f => url === `https://raw.githubusercontent.com/org/repo/${sha}/sub/${f.rel_path}`);
    if (!f) throw new Error("Unexpected request");
    return new Response(new Uint8Array(Buffer.from(f.content_base64,"base64")), {
      headers: { "content-encoding":"gzip", "content-length":"256" },
    });
  });
  vi.stubGlobal("fetch",network);
  const body = {...preview,github_url:"https://github.com/org/repo/tree/main/sub",split:{diagnostic:["CASE-001-a"],holdout:["CASE-002-b"]}};
  const p = await (await post(body)).json() as Preview;
  expect(p).toMatchObject({snapshot_sha:sha,diagnostic:1,holdout:1});
  expect((await post(confirm(body,p))).status).toBe(201);
  expect(network).toHaveBeenCalledTimes(9);
  tree.push({path:"sub/link",type:"blob",mode:"120000",size:4});
  expect((await post(body)).status).toBe(400);
  expect(network).toHaveBeenCalledTimes(11);
});

it("rejects unsafe links before fetch and bounds redirect and oversized responses", async () => {
  const network = vi.fn(async () => new Response(null,{status:302,headers:{location:"https://private.invalid"}}));
  vi.stubGlobal("fetch",network);
  for (const github_url of ["http://github.com/org/repo","https://github.com@private.invalid/a/b",
    "https://github.com/org/repo?token=secret","https://github.com/org/repo/tree/main/%2e%2e/dir"]) {
    await expect(sourceFiles({...preview,github_url})).rejects.toMatchObject({status:400});
  }
  expect(network).not.toHaveBeenCalled();
  const body = {...preview,github_url:"https://github.com/org/repo"};
  await expect(sourceFiles(body)).rejects.toMatchObject({status:400});
  network.mockResolvedValueOnce(new Response(new Uint8Array(1024*1024+1)));
  await expect(sourceFiles(body)).rejects.toMatchObject({status:413});
});

it("rejects duplicate paths, traversal, links, CRC damage, forged lengths and expansion bombs", async () => {
  const damaged = zip(official);
  damaged[15] = 0;
  const forged = zip([file("a","a".repeat(4096))]);
  forged.writeUInt32LE(1,22);
  forged.writeUInt32LE(1,forged.readUInt32LE(forged.length-6)+24);
  for (const archive of [zip([file("../escape","x")]),zip([file("a","x"),file("a","y")]),zip([file("a","x")],0xa1ff),
    zip([file("bomb","x".repeat(256*1024))]),damaged,forged,Buffer.from("bad zip")]) {
    await expect(sourceFiles({...preview,zip_base64:archive.toString("base64")})).rejects.toMatchObject({name:"BenchmarkError"});
  }
  for (const files of [[file("/escape","x")],[file("a","x"),file("A","y")],[file("a","x"),file("a/b","y")],
    [file("../escape","x")],[{...file("a","x"),symlink:true}],[file("large","x".repeat(2*1024*1024+1))]]) {
    await expect(sourceFiles({...preview,files})).rejects.toMatchObject({name:"BenchmarkError"});
  }
});

const release = {...preview,github_url:"https://github.com/example/office/releases/tag/v1"};
function releaseFixture(multiple = false, broken = false, verifier = "SECRET_VERIFIER") {
  const files = [file("demo/skills/office-v0/SKILL.md","DO_NOT_INSTALL"),
    ...Array.from({length:5}, (_,i) => {
      const dir = "demo/benchmark/"+(i ? "test" : "train")+"/task-"+i;
      return [file(dir+"/task.toml",'[metadata]\nrsi_task_id = "task-'+i+'"'),
        file(dir+"/instruction.md","Question "+i),file(dir+"/environment/Dockerfile","FROM scratch"),
        file(dir+(i ? "/rubric/README.md" : "/rubric.md"),"Custom rule "+i),
        file(dir+"/tests/test.sh",verifier)];
    }).flat()];
  if (broken) files.pop();
  const bytes = zip(files);
  const asset = {state:"uploaded",id:1,name:"office.zip",size:bytes.length,
    digest:"sha256:"+createHash("sha256").update(bytes).digest("hex")};
  const fetch = vi.fn(async (url:string) => {
    if (url.endsWith("/releases/tags/v1")) return Response.json({tag_name:"v1",
      assets:multiple ? [asset,{...asset,id:2,name:"other.zip"}] : [asset]});
    if (url.endsWith("/releases/assets/1")) return new Response(bytes);
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch",fetch);
  return fetch;
}

type Post = Awaited<ReturnType<typeof consoleFixture>>["post"];
async function waitForRelease(post:Post, request:object) {
  return vi.waitFor(async () => {
    const response = await post(request);
    expect(response.status).not.toBe(202);
    return response;
  },{timeout:5000,interval:20});
}

it("pins the chosen Release ZIP until confirmation and saves only the executable Harbor benchmark", async () => {
  const {post,stack} = await consoleFixture();
  const network = releaseFixture(true);
  expect(await (await post(release)).json()).toMatchObject({status:"select_asset",release_assets:[{id:1},{id:2}]});
  expect(network).toHaveBeenCalledTimes(1);
  expect((await post({...release,asset_id:3})).status).toBe(400);
  const start = await post({...release,asset_id:1});
  expect(start.status).toBe(202);
  const {release_job} = await start.json() as {release_job:string};
  const poll = {...release,release_job};
  expect((await post({...poll,github_url:release.github_url+"2"})).status).toBe(409);
  expect((await post({...poll,asset_id:2})).status).toBe(409);
  const other = await admin(stack.app,"/admin/v1/console-tokens",{
    method:"POST", body:JSON.stringify({project_id:"p1",name:"other"}),
  });
  const {secret} = await other.json() as {secret:string};
  expect((await stack.app.request("/console/v1/benchmarks/import",{method:"POST",body:JSON.stringify(poll),
    headers:{authorization:"Bearer "+secret,"content-type":"application/json"}})).status).toBe(409);
  const ready = await waitForRelease(post,poll);
  expect(ready.status).toBe(200);
  const p = await ready.json() as Preview & {release_asset:{sha256:string}};
  expect(p).toMatchObject({benchmark_id:"office",status:"published",grading:"harbor_ref",runtime_verified:false,
    release_asset:{name:"office.zip",id:1},diagnostic:1,holdout:4,allow_uneven_split:true});
  expect(JSON.stringify(p)).not.toMatch(/SECRET|Question|DO_NOT_INSTALL|task_dir|snapshot_sha/);
  const store = new BenchmarkStore(stack.dir);
  expect(await store.listBenchmarks("p1")).toEqual([]);
  const request = confirm(poll,p);
  expect((await post({...request,expected_content_sha256:"changed"})).status).toBe(409);
  expect((await post({...request,expected_split_digest:"changed"})).status).toBe(409);
  const saved = await post(request);
  expect(saved.status,await saved.clone().text()).toBe(201);
  expect(await saved.json()).toMatchObject({benchmark:{content_sha256:p.content_sha256,split_digest:p.split_digest,
    manifest:{origin:{kind:"zip",ref:p.release_asset.sha256}},allow_uneven_split:true,split:p.split}});
  expect((await post(request)).status).toBe(409);
  expect(network).toHaveBeenCalledTimes(4); // three metadata lookups, one asset download
  const detail = await store.getBenchmarkDetail("p1","office");
  const harbor = (await store.readHarborConfig("p1","office"))!;
  for (const item of detail.cases) {
    expect(item.rubric).toBe("Custom rule "+harbor.tasks[item.case_id]!.task_id.slice(-1));
  }
  expect(Object.keys(await taskDigests(harbor,detail.case_ids,detail.cases))).toEqual(detail.case_ids);
  expect(await readFile(join(harbor.tasks[detail.case_ids[0]!]!.task_dir,"tests/test.sh"),"utf8")).toBe("SECRET_VERIFIER");
  expect(JSON.stringify(detail)).not.toMatch(/SECRET|DO_NOT_INSTALL|task_dir/);
  expect((await readdir(join(stack.dir,"benchmarks","p1"),{recursive:true})).join("\n")).not.toMatch(/SKILL.md|\.tmp-release|asset.zip/);
});

it("rejects mixed sources and incomplete Release tasks, and supports discarding a preview", async () => {
  const {post,stack} = await consoleFixture();
  const network = releaseFixture(false,true);
  for (const extra of [{preview:false},{zip_base64:"abc"},{files:[]},{snapshot_sha:"x"},{split:{}}]) {
    expect((await post({...release,...extra})).status).toBe(400);
  }
  expect(network).not.toHaveBeenCalled();
  const start = async () => {
    const r = await post(release);
    expect(r.status).toBe(202);
    return {...release,release_job:((await r.json()) as {release_job:string}).release_job};
  };
  const response = await waitForRelease(post,await start());
  expect(response.status).toBe(400);
  expect(await response.text()).toMatch(/test\.sh/);
  releaseFixture();
  const request = await start();
  expect((await waitForRelease(post,request)).status).toBe(200);
  expect(await (await post({...request,cancel:true})).json()).toEqual({status:"cancelled"});
  expect((await post(request)).status).toBe(409);
  await vi.waitFor(async () => expect(await readdir(join(stack.dir,"benchmarks","p1"))).toEqual([]));
});

it("reuses an identical Release and refuses to overwrite it when only the verifier changes", async () => {
  const {post,stack} = await consoleFixture();
  async function save(verifier:string) {
    releaseFixture(false,false,verifier);
    const start = await (await post(release)).json() as {release_job:string};
    const request = {...release,release_job:start.release_job};
    const p = await (await waitForRelease(post,request)).json() as Preview;
    return post(confirm(request,p));
  }
  expect((await save("original")).status).toBe(201);
  expect((await save("original")).status).toBe(201);
  expect((await save("changed")).status).toBe(409);
  const store = new BenchmarkStore(stack.dir);
  const config = (await store.readHarborConfig("p1","office"))!;
  expect(await readFile(join(config.source_dir,"train","task-0","tests","test.sh"),"utf8")).toBe("original");
  expect(await readdir(join(stack.dir,"benchmarks","p1"))).toEqual(["office"]);
});
