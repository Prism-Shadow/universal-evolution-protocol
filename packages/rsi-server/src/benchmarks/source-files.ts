import { isUtf8 } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { crc32, inflateRawSync } from "node:zlib";
import { relPathProblem } from "@prismshadow/rsi-protocol";
import { BenchmarkError } from "./format.js";

const MiB = 1024 * 1024;
const MAX_UPLOAD = 10 * MiB;
const MAX_FILE = 2 * MiB;
const MAX_FILES = 1000;
const MAX_EXPANDED = 16 * MiB;

export class SourceInputError extends BenchmarkError {}

export function invalid(message: string): never {
  throw new SourceInputError(400, "invalid_request", message);
}

function tooLarge(): never {
  throw new BenchmarkError(413, "payload_too_large", "题库超限：最多 1000 个文件，单文件 2 MiB，上传 10 MiB，展开 16 MiB。");
}

function decode(value: unknown, limit: number) {
  if (typeof value !== "string") invalid("文件内容需要 Base64 编码。");
  if (value.length > 4 * Math.ceil(limit / 3)) tooLarge();
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > limit) tooLarge();
  if (bytes.toString("base64") !== value) invalid("Base64 编码无效。");
  return bytes;
}

// Detect aliases on case-insensitive volumes as well as file/directory collisions.
function inventory(limit: number) {
  const files = new Map<string, Buffer>();
  const paths = new Map<string, string>();
  const explicit = new Set<string>();
  let total = 0;
  function add(name: unknown, size: number, read?: () => Buffer) {
    if (typeof name !== "string" || Buffer.from(name).toString("utf8") !== name || name.length > 512 || relPathProblem(name) || name.includes(":") ||
        name.split("/").length > 24 || name.split("/").some(part => Buffer.byteLength(part) > 255 ||
          /[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) invalid("文件路径越界或不受支持。");
    if (explicit.has(name)) invalid("文件路径重复。");
    explicit.add(name);
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const part = parts.slice(0,i).join("/");
      const key = part.toLowerCase();
      const prior = paths.get(key);
      if (prior && (prior !== part || files.has(part) || (read && part === name))) invalid("文件或目录名称冲突。");
      paths.set(key,part);
    }
    if (!read) return;
    if (files.size >= MAX_FILES || size > MAX_FILE || (total += size) > limit) tooLarge();
    files.set(name, read());
  }
  return { files, add };
}

function badZip(): never { return invalid("ZIP 目录、数据或文件类型无效，不支持链接、加密或分卷包。"); }

// Validate central and local headers independently. Never extract an archive onto the filesystem.
function unzip(bytes: Buffer) {
  const { files, add } = inventory(MAX_EXPANDED);
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);
  let end = bytes.length - 22;
  while (end >= Math.max(0,bytes.length - 65557) && u32(end) !== 0x06054b50) end--;
  if (end < 0 || u32(end) !== 0x06054b50 || end + 22 + u16(end+20) !== bytes.length || u32(end+4) !== 0 ||
      u16(end+8) !== u16(end+10)) badZip();
  const count = u16(end+10);
  const central = u32(end+16);
  if (central + u32(end+12) !== end || !count) badZip();
  if (count > 3000) tooLarge();
  let at = central;
  const ranges: [number,number][] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || u32(at) !== 0x02014b50 || u16(at+34)) badZip();
    const flags = u16(at+8), method = u16(at+10), crc = u32(at+16), packed = u32(at+20), size = u32(at+24);
    const length = u16(at+28), attrs = u32(at+38), local = u32(at+42);
    const raw = bytes.subarray(at+46,at+46+length);
    at += 46 + length + u16(at+30) + u16(at+32);
    if (at > end || !isUtf8(raw) || flags & ~0x80e || (method !== 0 && method !== 8) ||
        local + 30 > central || u32(local) !== 0x04034b50 || u16(local+6) !== flags || u16(local+8) !== method ||
        u16(local+26) !== length || !raw.equals(bytes.subarray(local+30,local+30+length))) badZip();
    const name = raw.toString("utf8");
    const directory = name.endsWith("/");
    const type = (attrs >>> 16) & 0xf000;
    if ((type && type !== (directory ? 0x4000 : 0x8000)) || (attrs & 0x400) || (!directory && (attrs & 16))) badZip();
    const start = local + 30 + length + u16(local+28);
    let stop = start + packed;
    if (stop > central) badZip();
    if (flags & 8) {
      if (stop + 12 > central) badZip();
      if (u32(stop) === 0x08074b50) stop += 4;
      if (stop + 12 > central || u32(stop) !== crc || u32(stop+4) !== packed || u32(stop+8) !== size) badZip();
      stop += 12;
    } else if (u32(local+14) !== crc || u32(local+18) !== packed || u32(local+22) !== size) badZip();
    ranges.push([local,stop]);
    if (directory) {
      if (size || packed || crc) badZip();
      add(name.slice(0,-1),0);
      continue;
    }
    if (size > Math.max(65536,packed * 200)) tooLarge();
    add(name,size,() => {
      const data = bytes.subarray(start,start+packed);
      const content = method === 0 ? data : inflateRawSync(data,{ maxOutputLength: Math.max(1,size) });
      if (content.length !== size || crc32(content) !== crc) badZip();
      return content;
    });
  }
  ranges.sort((a,b) => a[0]-b[0]);
  if (at !== end || ranges.some(([start],i) => start !== (ranges[i-1]?.[1] ?? 0)) || ranges.at(-1)?.[1] !== central) badZip();
  return files;
}

async function download(url: string, limit: number, signal = AbortSignal.timeout(15000), retries = 2): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", credentials: "omit", signal,
    headers: { "user-agent": "benchmark-import" } });
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    if (!response.redirected && retries && [502,503,504].includes(response.status)) {
      await delay(300 * (3-retries), undefined, {signal});
      return download(url,limit,signal,retries-1);
    }
    invalid("无法读取公开 GitHub 仓库，请检查链接与访问限制。");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    // Content-Length describes the encoded body. Small gzip responses can be larger than their file.
    if (!response.headers.has("content-encoding") && Number(response.headers.get("content-length")) > limit) tooLarge();
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      if ((size += value.length) > limit) tooLarge();
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(chunks);
}

// A GitHub subdirectory can be tiny even when the repository ZIP exceeds the upload limit.
// Use the pinned tree only as an index. Never follow URLs supplied by tree entries.
async function githubFolder(repo: string, sha: string, folder: string) {
  const signal = AbortSignal.timeout(60_000);
  const index = await download(`https://api.github.com/repos/${repo}/git/trees/${sha}?recursive=1`, 4 * MiB, signal);
  const {tree, truncated} = JSON.parse(index.toString("utf8"));
  if (truncated || !Array.isArray(tree)) invalid("无法完整读取 GitHub 文件清单，请选择本地文件。");
  const pending: {path:string; name:string; size:number}[] = [];
  let total = 0;
  for (const entry of tree) {
    if (typeof entry.path !== "string" || !entry.path.startsWith(folder + "/") || entry.type === "tree") continue;
    const name = entry.path.slice(folder.length + 1);
    if (relPathProblem(name) || entry.type !== "blob" || !["100644","100755"].includes(entry.mode) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) invalid("所选目录含无效路径、链接或子模块。");
    // Harbor environments, solutions and executable verifiers are not inputs to the text importer.
    if (/(^|\/)(solution|tests|environment|node_modules)\//.test(name) && !name.startsWith("CASE-")) continue;
    if (pending.length >= MAX_FILES || entry.size > MAX_FILE || (total += entry.size) > MAX_UPLOAD) tooLarge();
    pending.push({path:entry.path, name, size:entry.size});
  }
  if (!pending.length) invalid("GitHub 快照中未找到所选目录。");
  const {files,add} = inventory(MAX_UPLOAD);
  for (let i = 0; i < pending.length; i += 6) {
    await Promise.all(pending.slice(i, i + 6).map(async entry => {
      const path = entry.path.split("/").map(encodeURIComponent).join("/");
      const bytes = await download(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`, entry.size, signal);
      if (bytes.length !== entry.size) invalid("GitHub 文件与固定版本不一致。");
      add(entry.name, bytes.length, () => bytes);
    }));
  }
  return files;
}

async function github(body: Record<string,unknown>) {
  const url = body.github_url;
  const match = typeof url === "string" && url.length < 1024 &&
    /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)(?:\/tree\/([\w.-]+)(?:\/([^?#\\]+))?)?\/?$/.exec(url);
  if (!match || !match[2]!.replace(/\.git$/,"") || match[2]!.includes("..") || match[2] === "." || /^[.]{1,2}$/.test(match[3] ?? "")) {
    invalid("仅支持公开 HTTPS github.com 仓库或 /tree/分支/目录 链接。");
  }
  const repo = `${match[1]}/${match[2]!.replace(/\.git$/,"")}`;
  const folder = decodeURIComponent(match[4] ?? "").replace(/\/$/,"");
  if (folder && relPathProblem(folder)) invalid("GitHub 子目录无效。");
  let sha = body.snapshot_sha;
  if (body.preview === true && sha === undefined) {
    const response = await download(`https://api.github.com/repos/${repo}/commits/${match[3] ?? "HEAD"}`, MiB);
    sha = JSON.parse(response.toString("utf8"))?.sha;
  }
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) invalid("需要预检返回的 GitHub snapshot_sha。");
  if (folder) return { files:await githubFolder(repo,sha,folder), snapshot_sha:sha, repository:repo, folder };
  const files = unzip(await download(`https://codeload.github.com/${repo}/zip/${sha}`, MAX_UPLOAD));
  const selected = new Map<string, Buffer>();
  const roots = new Set<string>();
  for (const [name, bytes] of files) {
    const [root, ...parts] = name.split("/");
    roots.add(root!);
    selected.set(parts.join("/"),bytes);
  }
  if (roots.size !== 1 || !selected.size) invalid("GitHub 快照中未找到所选目录。");
  return { files:selected, snapshot_sha:sha, repository:repo, folder };
}

export async function sourceFiles(body: Record<string,unknown>): Promise<{
  files: Map<string, Buffer>; snapshot_sha?: string; repository?: string; folder?: string;
}> {
  if (typeof body.preview !== "boolean" || [body.files,body.zip_base64,body.github_url].filter(v => v !== undefined).length !== 1) {
    invalid("请明确预检或确认，并只选择一个题库来源。");
  }
  try {
    if (body.github_url !== undefined) return await github(body);
    if (body.zip_base64 !== undefined) return { files: unzip(decode(body.zip_base64,MAX_UPLOAD)) };
    if (!Array.isArray(body.files) || !body.files.length) invalid("本地目录为空。");
    if (body.files.length > MAX_FILES) tooLarge();
    const {files,add} = inventory(MAX_UPLOAD);
    for (const item of body.files) {
      if (!item || Object.keys(item).some(key => !["rel_path","content_base64"].includes(key))) invalid("只允许普通文件。");
      const bytes = decode(item.content_base64,MAX_FILE);
      add(item.rel_path,bytes.length,() => bytes);
    }
    return {files};
  } catch (error) {
    if (error instanceof BenchmarkError) throw error;
    if (body.github_url !== undefined) invalid("GitHub 快照下载失败、超时或格式无效。");
    badZip();
  }
}
