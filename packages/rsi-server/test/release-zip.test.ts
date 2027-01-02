import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { extractReleaseZip, sourceFiles } from "../src/benchmarks/source-files.js";
import { file, zip } from "./zip-fixture.js";

async function stage(bytes: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "uep-release-zip-"));
  onTestFinished(() => rm(dir, { recursive:true, force:true }));
  const archive = join(dir, "asset.zip"), dest = join(dir, "unpacked");
  await writeFile(archive, bytes);
  await mkdir(dest);
  return { dest, extract: () => extractReleaseZip(archive,dest) };
}

it("streams large Release files under the original root and keeps only private executable permissions", async () => {
  const contents = randomBytes(2 * 1024 ** 2 + 1);
  const name = "office/train/测试/tests/test.sh";
  const bytes = zip([{rel_path:name, content_base64:contents.toString("base64")}], 0x8fff);
  await expect(sourceFiles({preview:true,zip_base64:bytes.toString("base64")})).rejects.toMatchObject({status:413});
  const {dest,extract} = await stage(bytes);
  await extract();
  const path = join(dest,name);
  expect((await readFile(path)).equals(contents)).toBe(true);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o7777).toBe(0o700);
  await expect(extract()).rejects.toMatchObject({status:400});
});

it.each([
  ["traversal", zip([file("a",""),file("../outside","")]), 400],
  ["symlink", zip([file("a","../outside")],0xa1ff), 400],
  ["duplicate", zip([file("a",""),file("a","")]), 400],
  ["case alias", zip([file("a/b",""),file("A/c","")]), 400],
  ["directory collision", zip([file("a/b",""),file("a","")]), 400],
  ["excessive expansion", zip([file("a","x".repeat(100000))]), 413],
] as const)("rejects %s before writing any Release file", async (_label,bytes,status) => {
  const {dest,extract} = await stage(bytes);
  await expect(extract()).rejects.toMatchObject({status});
  expect(await readdir(dest)).toEqual([]);
});

it.each(["crc", "size", "deflate"])("checks %s while streaming, even when both ZIP headers agree", async field => {
  const bytes = zip([file("a","payload")]);
  const central = bytes.readUInt32LE(bytes.length - 6);
  if (field === "deflate") bytes[31] = 7; // Reserved block type.
  else {
    const offset = field === "crc" ? 14 : 22;
    bytes.writeUInt32LE(1, offset);
    bytes.writeUInt32LE(1, central + offset + 2);
  }
  const {extract} = await stage(bytes);
  await expect(extract()).rejects.toMatchObject({status:400});
});
