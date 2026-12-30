import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { downloadReleaseAsset, releaseAssets } from "../src/benchmarks/github-release.js";

const base = "https://github.com/example/bench/releases/";
const api = "https://api.github.com/repos/example/bench/releases/";
const asset = {repo:"example/bench", tag:"v1", id:42, name:"office.zip", size:6,
  sha256:createHash("sha256").update("office").digest("hex")};
const file = {state:"uploaded", id:42, name:"office.zip", size:6, digest:"sha256:" + asset.sha256};
const metadata = (name = "v1") => Response.json({tag_name:name, assets:[
  file, {...file,id:43,name:"other.zip"}, {...file,id:44,name:"notes.md"},
  {...file,id:45,digest:null}, {...file,id:46,state:"starter"}, {...file,id:47,size:1024 ** 3 + 1},
]});
const stub = () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
async function tempFile() {
  const dir = await mkdtemp(join(tmpdir(),"uep-release-"));
  onTestFinished(() => rm(dir,{recursive:true,force:true}));
  return join(dir,"test.zip");
}
afterEach(() => vi.unstubAllGlobals());

it("resolves public Release pages and exact ZIP links without forwarding credentials", async () => {
  const fetch = stub().mockResolvedValueOnce(metadata()).mockResolvedValueOnce(metadata())
    .mockResolvedValueOnce(metadata("archive/v1")).mockResolvedValueOnce(metadata());
  expect(await releaseAssets(base+"latest")).toEqual([asset,{...asset,id:43,name:"other.zip"}]);
  expect(await releaseAssets(base+"download/v1/office.zip")).toEqual([asset]);
  expect((await releaseAssets(base+"tag/archive%2Fv1/"))[0]?.tag).toBe("archive/v1");
  expect(await releaseAssets(base+"latest/download/office.zip")).toEqual([asset]);
  expect(fetch.mock.calls.map(([url])=>url)).toEqual([api+"latest",api+"tags/v1",api+"tags/archive%2Fv1",api+"latest"]);
  for (const [,opts] of fetch.mock.calls) {
    expect(opts).toMatchObject({redirect:"error",credentials:"omit"});
    expect(new Headers(opts?.headers).has("authorization")).toBe(false);
  }
});

it("rejects unsupported links, tag mismatches, oversized metadata and missing ZIPs", async () => {
  const fetch = stub();
  for (const url of [base+"tag/v1?key=abc",base+"tag/..",base+"download/v1/x.txt",base+"tag/ghp_example",
    base.replace("github.com","example.org")+"latest",base.replace("github.com","user@github.com")+"latest"]) {
    await expect(releaseAssets(url)).rejects.toMatchObject({status:400});
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(metadata("changed")).mockResolvedValueOnce(new Response(Buffer.alloc(2*1024**2+1)))
    .mockResolvedValueOnce(metadata());
  await expect(releaseAssets(base+"tag/v1")).rejects.toMatchObject({status:400});
  await expect(releaseAssets(base+"latest")).rejects.toMatchObject({status:413});
  await expect(releaseAssets(base+"download/v1/missing.zip")).rejects.toMatchObject({status:400});
});

it.each([false,true])("streams a verified asset, redirected = %s", async redirected => {
  const fetch = stub();
  const cdn = "https://release-assets.githubusercontent.com/data?signature=private";
  if (redirected) fetch.mockResolvedValueOnce(Response.redirect(cdn));
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from("off")); c.enqueue(Buffer.from("ice")); c.close(); },
  })));
  const path = await tempFile(), progress:number[] = [];
  await downloadReleaseAsset(asset,path,n => progress.push(n),new AbortController().signal);
  expect(progress).toEqual([3,6]);
  expect(await readFile(path,"utf8")).toBe("office");
  expect(fetch).toHaveBeenNthCalledWith(1,api+"assets/42",expect.objectContaining({
    credentials:"omit",redirect:"manual",headers:expect.objectContaining({accept:"application/octet-stream"}),
  }));
  if (redirected) expect(fetch).toHaveBeenNthCalledWith(2,cdn,expect.objectContaining({credentials:"omit",redirect:"error"}));
});

it("never leaves mismatched or cancelled files and never relays network errors", async () => {
  const fetch = stub().mockResolvedValueOnce(Response.redirect("https://example.org/wrong"))
    .mockResolvedValueOnce(new Response("bad")).mockResolvedValueOnce(new Response("office!"))
    .mockResolvedValueOnce(new Response("abcdef")).mockRejectedValueOnce(new Error("private-url"));
  const path = await tempFile();
  for (const status of [400,409,413,409,400]) {
    const attempt = downloadReleaseAsset(asset,path,()=>{},new AbortController().signal);
    await expect(attempt).rejects.toMatchObject({status});
    await expect(attempt).rejects.not.toThrow("private-url");
    await expect(readFile(path)).rejects.toMatchObject({code:"ENOENT"});
  }
  await expect(downloadReleaseAsset(asset,path,()=>{},AbortSignal.abort())).rejects.toMatchObject({status:400});
  expect(fetch).toHaveBeenCalledTimes(5);
  fetch.mockResolvedValueOnce(new Response("office"));
  const cancelled = new AbortController();
  await expect(downloadReleaseAsset(asset,path,()=>cancelled.abort(),cancelled.signal)).rejects.toMatchObject({status:400});
  await expect(readFile(path)).rejects.toMatchObject({code:"ENOENT"});
});
