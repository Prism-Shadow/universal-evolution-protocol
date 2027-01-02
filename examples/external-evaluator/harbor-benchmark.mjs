// Bind the imported UEP snapshot and the original executable Harbor files independently.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { computeBenchmarkContentSha256 } from "../../packages/rsi-protocol/dist/index.js";

function check(ok) {
  if (!ok) throw new Error("Harbor benchmark does not match the authorized plan");
}

function outside(rel, separator = sep) {
  return rel === ".." || rel.startsWith(".." + separator) || isAbsolute(rel);
}

async function directory(path, allowMissing = false) {
  check(isAbsolute(path));
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (allowMissing && error.code === "ENOENT" && dirname(path) !== path) return directory(dirname(path), true);
    throw error;
  }
  check(info.isDirectory() && relative(path, await realpath(path)) === "");
}

async function files(root, snapshot = false) {
  await directory(root);
  const names = [];
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, {withFileTypes:true})) {
      const name = entry.name;
      if (snapshot && (name.startsWith(".") || !prefix && name !== "benchmark_config.toml" && !name.startsWith("CASE-"))) continue;
      check(!/[\\\r\n]/.test(name) && !entry.isSymbolicLink());
      if (entry.isDirectory()) await walk(join(dir,name), prefix + name + "/");
      else {
        check(entry.isFile());
        names.push(prefix + name);
      }
    }
  }
  await walk(root, "");
  check(names.length);
  return names;
}

// SKILL.md specifies bytewise UTF-8 path order, including fixtures and hidden files.
export async function fingerprint(root) {
  const paths = (await files(root)).map(name => Buffer.from(name)).sort(Buffer.compare);
  const manifest = createHash("sha256");
  for (const path of paths) {
    const file = createHash("sha256");
    const stream = createReadStream(join(root,path.toString()), {flags:constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)});
    for await (const chunk of stream) file.update(chunk);
    manifest.update(file.digest("hex") + "  benchmark/").update(path).update("\n");
  }
  return manifest.digest("hex");
}

async function sidecar(dir, name) {
  const path = join(dir,name);
  check((await lstat(path)).isFile());
  return JSON.parse(await readFile(path,"utf8"));
}

// Only the single-line [metadata] fields used by the Harbor importer.
function metadata(toml) {
  const fields = {};
  let active = false;
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) active = /^\s*\[metadata\]\s*(?:#.*)?$/.test(line);
    if (!active || !/^\s*(rsi_task_id|rsi_split|split)\s*=/.test(line)) continue;
    const match = line.match(/^\s*(\w+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    check(match);
    fields[match[1]] = match[2][0] === '"' ? JSON.parse(match[2]) : match[2].slice(1,-1);
  }
  return fields;
}

export async function bindBenchmark(inputs, config, workDir) {
  const dir = config.benchmark_dir;
  await directory(workDir,true);
  check(outside(relative(dir,workDir)) && outside(relative(workDir,dir)));
  const snapshot = new Map();
  for (const name of await files(dir,true)) snapshot.set(name,await readFile(join(dir,name)));
  const digest = computeBenchmarkContentSha256(Array.from(snapshot, ([rel_path,bytes]) => ({rel_path,bytes})));
  const manifest = snapshot.get("benchmark_config.toml")?.toString();
  check(digest === inputs.benchmark_digest && manifest?.startsWith("id = " + JSON.stringify(inputs.benchmark_id) + "\n"));

  const info = join(dir,".rsi");
  await directory(info);
  const {format, source_dir, tasks:refs} = await sidecar(info,"harbor.json");
  const {diagnostic,holdout} = await sidecar(info,"split.json");
  const {split,case_ids} = inputs.evaluation;
  check(format === "harbor_ref" && diagnostic.length && holdout.length);
  check(createHash("sha256").update(JSON.stringify({diagnostic,holdout})).digest("hex") === inputs.split_digest);
  check(inputs.training === diagnostic.length && inputs.test === holdout.length && equal(inputs.training_case_ids,diagnostic));
  check(split === "train" ? equal(case_ids,diagnostic) :
    split === "test" && equal(inputs.test_case_ids,holdout) && equal(case_ids,holdout));
  const ids = [...diagnostic,...holdout];
  check(new Set(ids).size === ids.length && equal(Object.keys(refs).sort(),ids.slice().sort()));

  const release = join(info,"release");
  const zip = manifest.includes('\n[origin]\nkind = "zip"\n');
  if (!zip) check(manifest.includes('\n[origin]\nkind = "manual"\npath = ' + JSON.stringify(source_dir) + "\n"));
  if (inputs.benchmark_release) {
    const {url,sha256} = inputs.benchmark_release;
    check(zip && manifest.includes("\nurl = " + JSON.stringify(url) + "\nref = " + JSON.stringify(sha256) + "\n"));
  }
  const root = config.task_root ?? (zip ? release : source_dir);
  check(outside(relative(root,workDir)) && outside(relative(workDir,root)));
  check(zip && relative(release,root) === "" || outside(relative(root,dir)) && outside(relative(dir,root)));
  const hash = await fingerprint(root);
  check(hash === config.benchmark_files_sha256);

  // Remap only relative paths from the original host. Never follow its absolute task paths.
  const paths = source_dir.startsWith("/") ? posix : win32;
  const tasks = new Map(), seen = new Set(), slugs = new Set(), requested = new Set(case_ids);
  for (const id of ids) {
    const ref = refs[id];
    check(/^CASE-\d+-[A-Za-z0-9_-]+$/.test(id) && paths.isAbsolute(source_dir) && paths.isAbsolute(ref.task_dir));
    const rel = paths.relative(source_dir,ref.task_dir);
    check(rel && !paths.isAbsolute(rel) && !outside(rel,paths.sep));
    const parts = rel.split(paths.sep);
    const taskDir = join(root,...parts);
    check(!outside(relative(root,taskDir)) && !seen.has(ref.task_id));
    seen.add(ref.task_id);
    const meta = metadata(await readFile(join(taskDir,"task.toml"),"utf8"));
    check((meta.rsi_task_id ?? basename(taskDir)) === ref.task_id);
    // The sidecar itself isn't hashed. Bind its task ID to the hashed verifier
    // header, or to the importer's unique case suffix for custom rubrics.
    const header = snapshot.get(id + "/rubric/README.md")?.toString().match(/^# Harbor Task Verification: (.+)$/m);
    if (header) check(header[1] === ref.task_id);
    else {
      const slug = ref.task_id.replace(/[^A-Za-z0-9_-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,48) || "case";
      check(id.replace(/^CASE-\d+-/,"") === slug && !slugs.has(slug));
      slugs.add(slug);
    }
    const group = diagnostic.includes(id) ? ["train","diagnostic"] : ["test","holdout"];
    const hints = parts.slice(0,-1).filter(p => ["train","test","diagnostic","holdout"].includes(p));
    for (const hint of [ref.split,meta.rsi_split,meta.split,...hints]) check(hint === undefined || group.includes(hint));
    const task = await readFile(join(taskDir,"instruction.md"),"utf8");
    check(task.trim() && snapshot.get(id + "/statement/README.md")?.toString() === (task.endsWith("\n") ? task : task + "\n"));
    check((await lstat(join(taskDir,"tests","test.sh"))).isFile() && (await lstat(join(taskDir,"environment","Dockerfile"))).isFile());
    if (requested.has(id)) tasks.set(id,{taskDir,task});
  }
  return {hash,tasks};
}
