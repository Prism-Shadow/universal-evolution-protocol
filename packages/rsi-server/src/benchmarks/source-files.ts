import { isUtf8 } from "node:buffer";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { crc32, createInflateRaw, inflateRawSync } from "node:zlib";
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

function tooLarge(release = false): never {
  if (release) throw new BenchmarkError(413, "payload_too_large", "Release ZIP 最多 1 GiB、5000 个文件，展开后最多 2 GiB。");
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
function inventory<T = Buffer>(limit: number, release = false) {
  const files = new Map<string, T>();
  const paths = new Map<string, string>();
  const explicit = new Set<string>();
  let total = 0;
  function add(name: unknown, size: number, read?: () => T) {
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
    if (files.size >= (release ? 5000 : MAX_FILES) || (!release && size > MAX_FILE) ||
        (total += size) > limit) tooLarge(release);
    files.set(name, read());
  }
  return { files, add };
}

function badZip(): never { return invalid("ZIP 目录、数据或文件类型无效，不支持链接、加密或分卷包。"); }

type ZipEntry = { start: number; packed: number; size: number; method: number; crc: number; executable: boolean };
type ReadRange = (offset: number, length: number) => Promise<Buffer>;

// Validate the entire directory and local headers before decoding any files.
async function zipEntries(sizeOnDisk: number, read: ReadRange, release = false) {
  const { files, add } = inventory<ZipEntry>(release ? 2048 * MiB : MAX_EXPANDED, release);
  const offset = Math.max(0, sizeOnDisk - 65557);
  const tail = await read(offset, sizeOnDisk - offset);
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || end + 22 + tail.readUInt16LE(end+20) !== tail.length || tail.readUInt32LE(end+4) ||
      tail.readUInt16LE(end+8) !== tail.readUInt16LE(end+10)) badZip();
  const count = tail.readUInt16LE(end+10);
  const central = tail.readUInt32LE(end+16), lengthOnDisk = tail.readUInt32LE(end+12);
  if (central + lengthOnDisk !== offset + end || !count) badZip();
  if (count > (release ? 10000 : 3000) || lengthOnDisk > MAX_UPLOAD) tooLarge(release);
  const bytes = await read(central, lengthOnDisk);
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);
  let at = 0;
  const ranges: [number,number][] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || u32(at) !== 0x02014b50 || u16(at+34)) badZip();
    const flags = u16(at+8), method = u16(at+10), crc = u32(at+16), packed = u32(at+20), size = u32(at+24);
    const length = u16(at+28), attrs = u32(at+38), local = u32(at+42);
    const raw = bytes.subarray(at+46,at+46+length);
    at += 46 + length + u16(at+30) + u16(at+32);
    if (at > bytes.length || !isUtf8(raw) || flags & ~0x80e || (method !== 0 && method !== 8) ||
        local + 30 + length > central || (method === 0 && packed !== size)) badZip();
    const header = await read(local, 30+length);
    if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags || header.readUInt16LE(8) !== method ||
        header.readUInt16LE(26) !== length || !raw.equals(header.subarray(30))) badZip();
    const name = raw.toString("utf8");
    const directory = name.endsWith("/");
    const type = (attrs >>> 16) & 0xf000;
    if ((type && type !== (directory ? 0x4000 : 0x8000)) || (attrs & 0x400) || (!directory && (attrs & 16))) badZip();
    const start = local + 30 + length + header.readUInt16LE(28);
    let stop = start + packed;
    if (stop > central) badZip();
    if (flags & 8) {
      if (stop + 12 > central) badZip();
      const desc = await read(stop,Math.min(16,central-stop));
      const pos = desc.readUInt32LE(0) === 0x08074b50 ? 4 : 0;
      if (pos+12 > desc.length || desc.readUInt32LE(pos) !== crc || desc.readUInt32LE(pos+4) !== packed ||
          desc.readUInt32LE(pos+8) !== size) badZip();
      stop += pos + 12;
    } else if (header.readUInt32LE(14) !== crc || header.readUInt32LE(18) !== packed || header.readUInt32LE(22) !== size) badZip();
    ranges.push([local,stop]);
    if (directory) {
      if (size || packed || crc) badZip();
      add(name.slice(0,-1),0);
      continue;
    }
    if (size > Math.max(65536,packed * 200)) tooLarge(release);
    add(name,size,() => ({ start, packed, size, crc, method, executable: !!((attrs >>> 16) & 0o111) }));
  }
  ranges.sort((a,b) => a[0]-b[0]);
  if (at !== bytes.length || ranges.some(([start],i) => start !== (ranges[i-1]?.[1] ?? 0)) || ranges.at(-1)?.[1] !== central) badZip();
  return files;
}

async function unzip(bytes: Buffer) {
  const entries = await zipEntries(bytes.length, async (at,len) => bytes.subarray(at,at+len));
  const files = new Map<string,Buffer>();
  for (const [name, {start, packed, method, size, crc}] of entries) {
    const data = bytes.subarray(start,start+packed);
    const content = method === 0 ? data : inflateRawSync(data,{ maxOutputLength: Math.max(1,size) });
    if (content.length !== size || crc32(content) !== crc) badZip();
    files.set(name,content);
  }
  return files;
}

// Only for a private, empty staging directory. The caller publishes it after validation or discards it.
export async function extractReleaseZip(archive: string, dest: string, signal?: AbortSignal): Promise<void> {
  if (!(await lstat(dest)).isDirectory() || (await readdir(dest)).length) badZip();
  const handle = await open(archive, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) badZip();
    if (stat.size > 1024 * MiB) tooLarge(true);
    const read: ReadRange = async (at,len) => {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(len);
      let pos = 0;
      while (pos < len) {
        const { bytesRead } = await handle.read(buffer, pos, len-pos, at+pos);
        if (!bytesRead) badZip();
        pos += bytesRead;
      }
      return buffer;
    };
    const entries = await zipEntries(stat.size, read, true);
    for (const [name,entry] of entries) {
      const target = join(dest, name);
      await mkdir(dirname(target), { recursive:true, mode:0o700 });
      const inflater = entry.method === 8 ? createInflateRaw() : undefined;
      let size = 0, crc = 0;
      await pipeline(async function* () {
        for (let pos = 0; pos < entry.packed; pos += 65536) {
          yield await read(entry.start + pos, Math.min(65536, entry.packed - pos));
        }
      }, inflater ?? new PassThrough(), new Transform({
        transform(chunk: Buffer, _encoding, next) {
          size += chunk.length;
          if (size > entry.size) return next(new Error("invalid size"));
          crc = crc32(chunk, crc);
          next(null,chunk);
        }
      }), createWriteStream(target, { flags:"wx", mode:entry.executable ? 0o700 : 0o600 }), {signal});
      if (size !== entry.size || crc !== entry.crc || (inflater && inflater.bytesWritten !== entry.packed)) badZip();
    }
  } catch (error) {
    if (error instanceof BenchmarkError) throw error;
    badZip();
  } finally {
    await handle.close();
  }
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
  const files = await unzip(await download(`https://codeload.github.com/${repo}/zip/${sha}`, MAX_UPLOAD));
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
    if (body.zip_base64 !== undefined) return { files: await unzip(decode(body.zip_base64,MAX_UPLOAD)) };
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
