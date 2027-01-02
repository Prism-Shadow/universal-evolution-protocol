import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { computeBenchmarkContentSha256 } from "@prismshadow/rsi-protocol";
import { BenchmarkError, isValidBenchmarkId, RSI_SIDECAR_DIR, sanitizeBenchmarkId } from "./format.js";
import { downloadReleaseAsset, releaseAssets, type ReleaseAsset } from "./github-release.js";
import { convertHarborRefToOfficial } from "./harbor.js";
import { extractReleaseZip, invalid, SourceInputError } from "./source-files.js";
import { checkedCaseIds, checkSourcePath, harborSource } from "./workbench-source.js";

export function isReleaseImport(body: Record<string,unknown>) {
  return body.format === "workbench_source" && ("release_job" in body || "asset_id" in body ||
    (typeof body.github_url === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\//.test(body.github_url)));
}

// A release may wrap benchmark/ and unrelated material (e.g. skills/) in one directory.
// Only the benchmark subtree is promoted. Read bounded metadata, never load fixtures into memory.
async function inspectPackage(unpacked: string, projectDir: string, id: string, asset: ReleaseAsset) {
  const entries = await readdir(unpacked, {recursive:true, withFileTypes:true});
  const roots = entries.filter(e => e.isDirectory() && e.name === "benchmark" &&
    !relative(unpacked,e.parentPath).includes(sep));
  if (roots.length !== 1) invalid("ZIP 顶层或其一层子目录内应有唯一的 benchmark/ 目录。");
  const folder = join(roots[0]!.parentPath,"benchmark");
  const files = new Map<string,Buffer>();
  const names = new Set<string>();
  let total = 0;
  for (const e of entries) {
    if (!e.isFile()) continue;
    const file = join(e.parentPath,e.name);
    const name = relative(folder,file).split(sep).join("/");
    if (name.startsWith("../")) continue;
    names.add(name);
    checkSourcePath(name);
    if (name === "split.json" || name === ".rsi/split.json") {
      invalid("Release 使用 Harbor 原始分组，请移除额外的 split.json 后重新预检。");
    }
    if (name !== "dataset.toml" && !/^selection\/[^/]+\.tsv$/.test(name) &&
        !/\/(instruction\.md|task\.toml|rubric\.md|rubric\/README\.md)$/.test(name)) continue;
    const {size} = await stat(file);
    if (size > 2 * 1024 ** 2 || (total += size) > 16 * 1024 ** 2) invalid("题库元数据过大。");
    const bytes = await readFile(file);
    if (name.endsWith("/instruction.md") && bytes.toString("utf8",0,3) === "\uFEFF") {
      invalid("Harbor 题面需使用无 BOM 的 UTF-8，以便逐字节核验。");
    }
    files.set(name,bytes);
  }
  const root = join(projectDir,id,RSI_SIDECAR_DIR,"release");
  const payload = harborSource(files,id,id,root);
  for (const task of payload.tasks) {
    const dir = relative(root,task.task_dir).split(sep).join("/");
    if (!names.has(dir+"/tests/test.sh") || !names.has(dir+"/environment/Dockerfile")) {
      invalid("Harbor 任务缺少 tests/test.sh 或 environment/Dockerfile。");
    }
    if (!task.split) invalid("请在题包中明确每道 Harbor 任务的训练或测试划分。");
  }
  const converted = convertHarborRefToOfficial(payload,new Date().toISOString(),true,{
    kind:"zip", url:"https://github.com/"+asset.repo+"/releases/download/"+encodeURIComponent(asset.tag)+"/"+encodeURIComponent(asset.name),
    ref:asset.sha256,
  });
  const split = converted.split!;
  const preview = {
    benchmark_id:id, name:id, format:"harbor", grading:"harbor_ref", status:"published", runtime_verified:false, allow_uneven_split:true,
    case_ids:checkedCaseIds(converted.files), split, diagnostic:split.diagnostic.length, holdout:split.holdout.length,
    content_sha256:computeBenchmarkContentSha256(converted.files),
    split_digest:createHash("sha256").update(JSON.stringify(split)).digest("hex"),
  };
  return {converted,preview,folder};
}

type Prepared = Awaited<ReturnType<typeof inspectPackage>>;
type Job = {
  owner:string; url:string; asset:ReleaseAsset; benchmarkId:string; controller:AbortController;
  status:"downloading"|"extracting"; bytes:number; temp?:string; ready?:Prepared; error?:BenchmarkError;
  expiry?:NodeJS.Timeout;
};

const discard = (job:Job) => job.temp && rm(job.temp,{recursive:true,force:true}).catch(() => undefined);

async function prepare(job:Job, projectDir:string) {
  const signal = job.controller.signal;
  try {
    await mkdir(projectDir,{recursive:true});
    // Recover only abandoned staging trees left behind by a previous process.
    for (const e of await readdir(projectDir,{withFileTypes:true})) {
      if (!e.isDirectory() || !/^\.tmp-release-[A-Za-z0-9]{6}$/.test(e.name)) continue;
      const dir = join(projectDir,e.name);
      const info = await stat(dir).catch(() => null);
      if (info && Date.now()-info.mtimeMs > 3600_000) await rm(dir,{recursive:true,force:true}).catch(() => undefined);
    }
    signal.throwIfAborted();
    job.temp = await mkdtemp(join(projectDir,".tmp-release-"));
    const archive = join(job.temp,"asset.zip"), unpacked = join(job.temp,"unpacked");
    await downloadReleaseAsset(job.asset,archive,n => { job.bytes=n; },signal);
    job.status = "extracting";
    await mkdir(unpacked,{mode:0o700});
    await extractReleaseZip(archive,unpacked,signal);
    await rm(archive);
    signal.throwIfAborted();
    try {
      job.ready = await inspectPackage(unpacked,projectDir,job.benchmarkId,job.asset);
    } catch (error) {
      if (error instanceof SourceInputError) throw error;
      invalid("Release 题库的任务、路径或划分无效，请检查题包。");
    }
  } catch (error) {
    job.error = error instanceof BenchmarkError ? error : new BenchmarkError(400,"invalid_request","无法暂存 Release 题包，请检查存储空间和权限。");
  } finally {
    if (job.error || signal.aborted) await discard(job);
  }
}

// Polling uses the existing authenticated import endpoint, including behind the Penguin proxy.
// A job is scoped to one Project and console token. Confirmation consumes its pinned staging tree once.
export class ReleaseImports {
  private readonly jobs = new Map<string,Job>();

  private forget(key:string, job:Job) {
    clearTimeout(job.expiry);
    this.jobs.delete(key);
    job.controller.abort();
    if (job.ready || job.error) void discard(job);
  }

  async request(projectDir:string, owner:string, body:Record<string,unknown>) {
    const {github_url:url,asset_id,benchmark_id,preview,cancel} = body;
    let key = body.release_job;
    if (typeof preview !== "boolean" || typeof url !== "string" ||
        (benchmark_id !== undefined && (typeof benchmark_id !== "string" || !isValidBenchmarkId(benchmark_id))) ||
        (asset_id !== undefined && !Number.isSafeInteger(asset_id)) ||
        (cancel !== undefined && (cancel !== true || !preview || !key)) ||
        Object.keys(body).some(k => !["format","github_url","asset_id","benchmark_id","preview","release_job","cancel",
          "expected_content_sha256","expected_split_digest"].includes(k))) invalid("Release 导入参数无效。");

    if (key === undefined && preview) {
      const choices = await releaseAssets(url);
      if (choices.length > 1 && asset_id === undefined) {
        return {status:200,body:{status:"select_asset",release_assets:choices}} as const;
      }
      const asset = choices.find(a => asset_id === undefined || a.id === asset_id);
      if (!asset) invalid("所选附件不属于这个 Release。");
      const benchmarkId = benchmark_id ?? sanitizeBenchmarkId(asset.name.replace(/\.zip$/i,""));
      key = [...this.jobs].find(([,j]) => j.owner === owner && j.url === url && j.asset.id === asset.id &&
        j.asset.sha256 === asset.sha256 && j.benchmarkId === benchmarkId)?.[0];
      if (!key) {
        if (this.jobs.size >= 3) throw new BenchmarkError(429,"import_busy","有多个题包正在预检，请先完成或取消已有导入。");
        const job:Job = {owner,url,asset,benchmarkId,status:"downloading",bytes:0,controller:new AbortController()};
        const id = randomUUID();
        key = id;
        this.jobs.set(id,job);
        void prepare(job,projectDir).then(() => {
          if (this.jobs.has(id)) job.expiry = setTimeout(() => this.forget(id,job),15*60_000).unref();
        });
      }
    }
    if (typeof key !== "string") invalid("请先预检 Release 题包。");
    const job = this.jobs.get(key);
    if (!job || job.owner !== owner || job.url !== url || (asset_id !== undefined && asset_id !== job.asset.id) ||
        (benchmark_id !== undefined && benchmark_id !== job.benchmarkId)) {
      throw new BenchmarkError(409,"release_job_expired","Release 预检已失效或参数已变化，请重新预检。");
    }
    if (cancel || job.error) {
      this.forget(key,job);
      if (!cancel) throw job.error;
      return {status:200,body:{status:"cancelled"}} as const;
    }
    const meta = {release_job:key,release_asset:job.asset,downloaded_bytes:job.bytes};
    if (preview) {
      if (!job.ready) return {status:202,body:{...meta,status:job.status}} as const;
      return {status:200,body:{...meta,...job.ready.preview}} as const;
    }
    if (!job.ready || body.expected_content_sha256 !== job.ready.preview.content_sha256 ||
        body.expected_split_digest !== job.ready.preview.split_digest) {
      throw new BenchmarkError(409,"benchmark_changed","请等待预检完成，并确认同一版本和划分。");
    }
    clearTimeout(job.expiry);
    this.jobs.delete(key);
    return {status:201,ready:job.ready,cleanup:() => discard(job)} as const;
  }
}
