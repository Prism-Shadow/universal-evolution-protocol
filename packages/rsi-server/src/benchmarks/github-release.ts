import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { BenchmarkError } from "./format.js";
import { invalid } from "./source-files.js";

export type ReleaseAsset = { repo: string; tag: string; id: number; name: string; size: number; sha256: string };

const MAX_ASSET = 1024 ** 3;
const MAX_METADATA = 2 * 1024 ** 2;
const CDN = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com"]);
const REPO = /^[a-zA-Z0-9-]+\/[\w.-]+$/;
const zipName = (s: unknown): s is string => typeof s === "string" && /^[^/\\?#\x00-\x1f]{1,251}\.zip$/i.test(s);
const validTag = (tag: unknown): tag is string => typeof tag === "string" && tag.length <= 255 &&
  tag.split("/").every(part => !!part && part !== "." && part !== ".." && !/[\s\\?#\x00-\x1f]/.test(part));

function releaseLink(url: string) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/(latest(?:\/download\/([^/]+))?|tag\/(.+)|download\/(.+)\/([^/]+))$/.exec(url.replace(/\/$/, ""));
  if (!match || url.length > 1024 || /[?#\s]/.test(url) || !REPO.test(match[1]!) || /\/\.+$/.test(match[1]!)) {
    invalid("请提供公开 GitHub Release 页面或 ZIP 附件链接。");
  }
  const encodedTag = match[4] ?? match[5], encodedName = match[3] ?? match[6];
  const tag = encodedTag && decodeURIComponent(encodedTag);
  const name = encodedName && decodeURIComponent(encodedName);
  if ((tag !== undefined && !validTag(tag)) || (name && !zipName(name)) ||
      /gh[pousr]_|github_pat_/i.test([match[1],tag,name].join("/"))) invalid("Release 标签或附件名称无效。");
  return { repo: match[1]!, tag, name };
}

async function* limited(response: Response, limit: number) {
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    invalid("无法读取公开 GitHub Release，请核对链接或稍后重试。");
  }
  let count = 0;
  for await (const chunk of response.body) {
    if ((count += chunk.length) > limit) throw new BenchmarkError(413, "payload_too_large", "Release 数据超过大小限制。");
    yield chunk;
  }
}

// Reconstruct both API URLs. Never use download URLs or credentials supplied by the caller or the Release.
export async function releaseAssets(url: string): Promise<ReleaseAsset[]> {
  try {
    const {repo,tag,name} = releaseLink(url);
    const ref = tag ? "tags/" + encodeURIComponent(tag) : "latest";
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/${ref}`, {
      credentials:"omit", redirect:"error", signal:AbortSignal.timeout(15_000),
      headers:{"user-agent":"benchmark-import", accept:"application/vnd.github+json"},
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of limited(response, MAX_METADATA)) chunks.push(chunk);
    const release = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!validTag(release?.tag_name) || (tag && release.tag_name !== tag) || release.draft || !Array.isArray(release.assets)) {
      invalid("无法核对公开 Release 版本。");
    }
    const choices: ReleaseAsset[] = [];
    for (const a of release.assets) {
      if (a?.state !== "uploaded" || !zipName(a.name) || (name && name !== a.name)) continue;
      if (!Number.isSafeInteger(a.id) || a.id <= 0 || !Number.isSafeInteger(a.size) || a.size <= 0 || a.size > MAX_ASSET ||
          typeof a.digest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(a.digest)) continue;
      choices.push({repo,tag:release.tag_name,id:a.id,name:a.name,size:a.size,sha256:a.digest.slice(7).toLowerCase()});
    }
    if (!choices.length) invalid("未找到可用的 ZIP 附件。请选择已上传、包含 GitHub SHA-256 摘要且不超过 1 GiB 的附件。");
    return choices;
  } catch (error) {
    if (error instanceof BenchmarkError) throw error;
    invalid("GitHub Release 链接或响应无效，或请求已超时。");
  }
}

export async function downloadReleaseAsset(asset: ReleaseAsset, path: string, onBytes: (n:number) => void, signal: AbortSignal): Promise<void> {
  const {repo,id,size,sha256} = asset;
  if (!REPO.test(repo) || /\/\.+$/.test(repo) || !Number.isSafeInteger(id) || id <= 0 ||
      !Number.isSafeInteger(size) || size <= 0 || size > MAX_ASSET) invalid("Release 附件信息无效。");
  let created = false;
  try {
    const options = {
      credentials:"omit", signal:AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
      headers:{"user-agent":"benchmark-import", accept:"application/octet-stream"},
    } as const;
    options.signal.throwIfAborted();
    let response = await fetch(`https://api.github.com/repos/${repo}/releases/assets/${id}`, {...options,redirect:"manual"});
    if (response.status === 302) {
      await response.body?.cancel().catch(() => undefined);
      const cdn = new URL(response.headers.get("location") ?? "");
      if (cdn.protocol !== "https:" || cdn.username || cdn.password || cdn.port || !CDN.has(cdn.hostname)) {
        invalid("Release 附件下载地址无效。");
      }
      response = await fetch(cdn.href, {...options,redirect:"error"});
    }
    const hash = createHash("sha256");
    const file = await open(path, "wx", 0o600);
    created = true;
    let total = 0;
    try {
      for await (const chunk of limited(response, size)) {
        options.signal.throwIfAborted();
        hash.update(chunk);
        await file.writeFile(chunk);
        total += chunk.length;
        onBytes(total);
      }
    } finally { await file.close(); }
    options.signal.throwIfAborted();
    if (total !== size || hash.digest("hex") !== sha256) {
      throw new BenchmarkError(409, "benchmark_changed", "Release 附件大小或 SHA-256 不匹配，请重新预检。");
    }
  } catch (error) {
    if (created) await rm(path, {force:true}).catch(() => undefined);
    if (error instanceof BenchmarkError) throw error;
    invalid("Release 附件下载失败、已取消或超时，请重试。");
  }
}
