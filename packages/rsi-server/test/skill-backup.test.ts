import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { saveSkillBackup } from "../src/service/skill-backup.js";

const backup = {projectId:"test",ref:"target:codex/default/skill:demo@v1",name:"demo",generation:1,
  files:[{rel_path:"SKILL.md",bytes:Buffer.from("原始内容\n")},{rel_path:"assets/nested/binary.dat",bytes:Buffer.from([0,255,7])}]};
let root:string;
beforeEach(async () => {root=await mkdtemp(join(tmpdir(),"uep-backups-"));});
afterEach(async () => {await rm(root,{recursive:true,force:true});});

it("publishes the whole original tree once, rechecks repeats and separates versions and owners", async () => {
  const paths=await Promise.all(Array.from({length:4},()=>saveSkillBackup(root,backup)));
  expect(new Set(paths).size).toBe(1);
  const file=paths[0]!;
  expect(await readFile(file,"utf8")).toBe("原始内容\n");
  expect(await readFile(join(dirname(file),"assets/nested/binary.dat"))).toEqual(backup.files[1]!.bytes);
  expect(await readdir(join(root,"skill-backups"))).toHaveLength(1);
  if (process.platform!=="win32") {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
  }
  expect(await saveSkillBackup(root,{...backup,projectId:"other"})).not.toBe(file);
  expect(await saveSkillBackup(root,{...backup,ref:"v2",generation:2})).not.toBe(file);
  await writeFile(file,"changed");
  await expect(saveSkillBackup(root,backup)).rejects.toMatchObject({code:"backup_failed"});
  expect(await readFile(file,"utf8")).toBe("changed");
  await rm(dirname(file),{recursive:true});
  expect(await saveSkillBackup(root,backup)).toBe(file);
  expect(await readFile(file,"utf8")).toBe("原始内容\n");
});

it("rejects a failed write without publishing partial backups", async () => {
  await expect(saveSkillBackup(root,{...backup,files:[...backup.files,backup.files[0]!]}))
    .rejects.toMatchObject({code:"backup_failed"});
  expect(await readdir(join(root,"skill-backups"))).toEqual([]);
});

it.skipIf(process.platform==="win32")("does not follow redirected backup directories", async () => {
  await symlink(root,join(root,"skill-backups"));
  await expect(saveSkillBackup(root,backup)).rejects.toMatchObject({code:"backup_failed"});
  expect(await readdir(root)).toEqual(["skill-backups"]);
});
