import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { posix, resolve } from "node:path";
import { convertPr48BenchmarkToOfficial, type DecodedBenchmarkFile } from "./converter.js";
import {
  assertNoExecutableEvaluator, BENCHMARK_MANIFEST, BenchmarkError, extractTopLevelTomlId,
  isValidBenchmarkId, parseBenchmarkManifestToml, sanitizeBenchmarkId, serializeBenchmarkManifestToml,
} from "./format.js";
import { convertHarborRefToOfficial, parseHarborDatasetToml, parseHarborTaskToml } from "./harbor.js";
import { invalid, sourceFiles, SourceInputError } from "./source-files.js";

type Source = Awaited<ReturnType<typeof sourceFiles>>;
type Side = "diagnostic" | "holdout";

function text(bytes?: Buffer) {
  if (!bytes || !isUtf8(bytes) || bytes.includes(0)) invalid("缺少必需文本文件，或文件不是 UTF-8。");
  return bytes.toString("utf8").replace(/^\uFEFF/, "");
}

function side(value?: string): Side | undefined {
  if (!value) return;
  if (value === "train" || value === "diagnostic") return "diagnostic";
  if (value === "test" || value === "holdout") return "holdout";
  invalid("Harbor 划分必须为 train/test 或 diagnostic/holdout。");
}

function selection(files: Source["files"]) {
  const selected = new Map<string,Side>();
  for (const [name,bytes] of files) {
    if (!/^selection\/[^/]+\.tsv$/.test(name)) continue;
    const [header,...rows] = text(bytes).split(/\r?\n/).filter(line => line.trim());
    const columns = header?.split("\t").map(key => key.trim()) ?? [];
    const id = columns.indexOf("task_id"), split = columns.indexOf("split");
    if (id < 0 || split < 0) continue;
    for (const row of rows) {
      const fields = row.split("\t");
      const key = fields[id]?.trim(), value = side(fields[split]?.trim());
      if (!key || !value || selected.has(key)) invalid("Harbor selection 任务重复或划分缺失。");
      selected.set(key,value);
    }
  }
  return selected;
}

export function harborSource(files: Source["files"], fallback: string, requested: string | undefined, root: string) {
  const dataset = files.has("dataset.toml") ? text(files.get("dataset.toml")) : undefined;
  const benchmarkId = requested ?? sanitizeBenchmarkId(parseHarborDatasetToml(dataset ?? "").name ?? fallback);
  const selected = selection(files);
  const rubrics = new Map<string, Buffer>();
  const dirs = new Set<string>();
  for (const name of files.keys()) {
    if (!/(^|\/)(task\.toml|instruction\.md)$/.test(name) ||
        name.split("/").some(s => s.startsWith(".") || ["solution","tests","environment","node_modules"].includes(s))) continue;
    dirs.add(posix.dirname(name));
  }
  if (dirs.size < 2 || dirs.size > 200) invalid("请选择包含 2–200 个 Harbor 任务的目录，每题需 task.toml 和 instruction.md。");
  const tasks = [...dirs].sort().map(dir => {
    const task_toml = text(files.get(`${dir}/task.toml`));
    const instruction = text(files.get(`${dir}/instruction.md`));
    if (!task_toml.trim() || !instruction.trim()) invalid("Harbor 任务配置和题面不能为空。");
    const parsed = parseHarborTaskToml(task_toml);
    const name = posix.basename(dir);
    const task_id = parsed.task_id ?? name;
    // Only a complete set of declarative rubrics can use the existing text grader.
    const rules = [`${dir}/rubric.md`, `${dir}/rubric/README.md`].filter(path => files.has(path));
    if (rules.length > 1) invalid("同一道题发现了两份评分标准。");
    if (rules[0]) {
      const rubric = text(files.get(rules[0]));
      if (!rubric.trim()) invalid("Harbor 评分标准不能为空。");
      rubrics.set(task_id,Buffer.from(rubric));
    }
    const hints = new Set<Side>();
    for (const hint of [side(parsed.split),selected.get(task_id),selected.get(name)]) if (hint) hints.add(hint);
    selected.delete(task_id);
    selected.delete(name);
    for (const part of dir.split("/").slice(0,-1)) {
      if (["train","test","diagnostic","holdout"].includes(part)) hints.add(side(part)!);
    }
    if (hints.size > 1) invalid("Harbor 目录与任务划分冲突。");
    return { task_id, task_dir: resolve(root,dir), task_toml, instruction, split: [...hints][0] };
  });
  if (selected.size) invalid("Harbor selection 引用了未知任务。");
  return { payload:{ format:"harbor_ref" as const, source_dir:root, benchmark_id:benchmarkId, dataset_toml:dataset, tasks }, rubrics };
}

function harbor(files: Source["files"], fallback: string, requested: string | undefined, now: string) {
  // Text imports use a virtual converter root. Never persist or dispatch these task directories.
  const {payload,rubrics} = harborSource(files,fallback,requested,resolve("/harbor-snapshot"));
  const {benchmark_id:benchmarkId,tasks} = payload;
  const converted = convertHarborRefToOfficial(payload,now,true);
  const aliases = new Map(Object.entries(converted.harborConfig.tasks).map(([id,entry]) => [entry.task_id,id]));
  for (const file of converted.files) {
    if (file.rel_path.endsWith("/rubric/README.md")) {
      const ref = converted.harborConfig.tasks[file.rel_path.split("/")[0]!]!;
      file.bytes = rubrics.get(ref.task_id) ?? Buffer.from(text(file.bytes).replace(/^Evaluated by Harbor .*$/m,
        "Harbor verifier not imported. Only task instructions and rubric metadata were inspected."));
    }
  }
  return { benchmarkId, decoded:converted.files, hints:converted.split, aliases, complete:rubrics.size === tasks.length };
}

export function convertExplicitGroups(body: Record<string,unknown>, at: string) {
  const ids = new Set<string>();
  const questions = new Set<string>();
  const group = (name: "diagnostic" | "holdout") => {
    const items = body[name];
    if (!Array.isArray(items) || !items.length || items.length > 200) {
      throw new BenchmarkError(400, "invalid_request", `Expected 1–200 cases in ${name}.`);
    }
    return items.map((item, i) => {
      const id = item?.case_id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,96}$/.test(id) || ids.has(id) ||
          typeof item.question !== "string" || !item.question.trim() || typeof item.rubric !== "string" || !item.rubric.trim()) {
        throw new BenchmarkError(400, "invalid_request", `Invalid or duplicate case at ${name}[${i}].`);
      }
      const text = item.question.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
      if (questions.has(text)) throw new BenchmarkError(400, "overlapping_checks", `Duplicate question at ${name}[${i}].`);
      questions.add(text);
      ids.add(id);
      return { id, statement: item.question.trim(), rubric: item.rubric.trim() };
    });
  };
  const training = group("diagnostic");
  const payload = { format: "pr48_legacy", benchmark: { id: body.benchmark_id, title: body.name },
    cases: [...training, ...group("holdout")] };
  const { files, benchmarkId, manifest } = convertPr48BenchmarkToOfficial(payload, at);
  const all = files.filter(f => f.rel_path.endsWith("/statement/README.md")).map(f => f.rel_path.split("/")[0]!);
  const split = { diagnostic: all.slice(0, training.length), holdout: all.slice(training.length) };
  return { files,benchmarkId,manifest,split,all,payload };
}

function official(files: Source["files"], fallback: string, requested?: string) {
  const manifest = text(files.get(BENCHMARK_MANIFEST));
  if (!manifest.trim()) invalid("官方题库的配置不能为空。");
  const benchmarkId = requested ?? extractTopLevelTomlId(manifest) ?? fallback;
  const decoded: DecodedBenchmarkFile[] = [];
  const cases = new Set<string>();
  for (const [rel_path,bytes] of files) {
    assertNoExecutableEvaluator(rel_path);
    if (rel_path !== BENCHMARK_MANIFEST && !rel_path.startsWith("CASE-")) continue;
    if (rel_path.split("/").some(part => part.startsWith("."))) invalid("官方题库不允许隐藏文件。");
    if (rel_path !== BENCHMARK_MANIFEST) cases.add(rel_path.split("/")[0]!);
    decoded.push({rel_path,bytes});
  }
  if (decoded.length > 500) invalid("官方目录最多包含 500 个文件。");
  for (const id of cases) {
    if (id.length <= 5 || !files.has(`${id}/statement/README.md`)) invalid("官方题目缺少 statement/README.md。");
  }
  return { benchmarkId, decoded, aliases:new Map<string,string>(), hints:undefined, complete:true };
}

export function checkedCaseIds(decoded: DecodedBenchmarkFile[]) {
  const cases = decoded.filter(file => /^CASE-[^/]+\/statement\/README\.md$/.test(file.rel_path));
  if (cases.length < 2 || cases.length > 200) invalid("题库需包含 2–200 道题。");
  const questions = new Set<string>();
  return cases.map(file => {
    const question = text(file.bytes).normalize("NFKC").replace(/\s+/g," ").trim().toLowerCase();
    if (!question || questions.has(question)) invalid("题面为空或重复。");
    questions.add(question);
    return file.rel_path.split("/")[0]!;
  }).sort();
}

export function checkSourcePath(name: string) {
  if (/(^|\/)(?:\.env(?:\..*)?|auth\.json|credentials\.json|\.npmrc|id_rsa|[^/]+\.(?:pem|key))$/i.test(name)) {
    invalid("目录含私密配置文件，请选择不含凭据的题库目录。");
  }
}

function inspect(input: Source, body: Record<string,unknown>, now: string) {
  const requested = body.benchmark_id;
  if (requested !== undefined && (typeof requested !== "string" || !isValidBenchmarkId(requested))) invalid("题库 ID 无效。");
  const names = [...input.files.keys()].sort();
  let prefix = "";
  while (names.length && names[0]!.slice(prefix.length).includes("/")) {
    const next = names[0]!.slice(0,names[0]!.indexOf("/",prefix.length)+1);
    if (!names.every(name => name.startsWith(next))) break;
    prefix = next;
  }
  const files = new Map(names.map(name => [name.slice(prefix.length),input.files.get(name)!]));
  const source = createHash("sha256").update(JSON.stringify([input.repository,input.folder,input.snapshot_sha]));
  for (const [name,bytes] of files) {
    checkSourcePath(name);
    source.update(name).update("\0").update(String(bytes.length)).update("\0").update(bytes).update("\0");
  }
  const sha = source.digest("hex");
  const fallback = posix.basename(prefix || input.folder || input.repository || "") || `benchmark-${sha.slice(0,12)}`;
  if (files.size === 1 && [...files.keys()][0]!.endsWith(".json")) {
    const raw = JSON.parse(text([...files.values()][0]));
    if (requested && requested !== raw?.benchmark_id) invalid("清单题库 ID 与指定 ID 冲突。");
    const grouped = convertExplicitGroups(raw,now);
    files.clear();
    for (const file of grouped.files) files.set(file.rel_path,file.bytes);
    files.set("split.json", Buffer.from(JSON.stringify(grouped.split)));
  }
  const format = files.has(BENCHMARK_MANIFEST) ? "official" : "harbor";
  const { benchmarkId, decoded, hints, aliases, complete } = format === "official"
    ? official(files,fallback,requested) : harbor(files,fallback,requested,now);
  const config = decoded.find(f => f.rel_path === BENCHMARK_MANIFEST)!;
  if (config.bytes.length > 256 * 1024) invalid("题库清单过大。");
  const manifest = parseBenchmarkManifestToml(text(config.bytes),benchmarkId);
  if (format === "harbor") {
    manifest.status = complete ? "published" : "draft";
    manifest.origin = {kind:input.snapshot_sha ? "git" : "manual", path:`harbor-snapshot/${sha}`,
      ...(input.snapshot_sha ? {ref:input.snapshot_sha} : {})};
    config.bytes = Buffer.from(serializeBenchmarkManifestToml(manifest));
  } else if (input.snapshot_sha) {
    config.bytes = Buffer.concat([config.bytes,Buffer.from(`\n# GitHub snapshot ${input.snapshot_sha} ${sha}\n`)]);
  }
  const case_ids = checkedCaseIds(decoded);
  if (manifest.targetTriggerCases?.some(id => !case_ids.includes(id))) invalid("题库声明了不存在的触发任务。");
  if (files.has("split.json") && files.has(".rsi/split.json")) invalid("目录中只能包含一份 split.json。");
  const partitions = [body.split,hints].filter(value => value !== undefined);
  for (const key of ["split.json",".rsi/split.json"]) if (files.has(key)) partitions.push(JSON.parse(text(files.get(key))));
  const splits = partitions.map(raw => {
    if (!raw || typeof raw !== "object") invalid("划分格式无效。");
    const ids = (key: Side) => {
      const list = (raw as Record<string,unknown>)[key];
      if (!Array.isArray(list) || list.some(id => typeof id !== "string")) invalid("划分必须使用题号数组。");
      if (list.length > case_ids.length) invalid("划分题量超过题库总数。");
      return list.map(id => {
        if (case_ids.includes(id)) return id;
        const alias = aliases.get(id);
        if (!alias) invalid("划分中包含未知题号。");
        return alias;
      });
    };
    return { diagnostic:ids("diagnostic"), holdout:ids("holdout") };
  });
  return { benchmarkId, name:manifest.title, status:manifest.status, format, case_ids, decoded, splits, snapshot_sha:input.snapshot_sha };
}

export async function inspectWorkbenchSource(body: Record<string,unknown>, now: string) {
  const input = await sourceFiles(body);
  try { return inspect(input,body,now); }
  catch (error) {
    // Manifest parsers may include untrusted lines or paths in diagnostics.
    if (error instanceof SourceInputError) throw error;
    invalid("题库配置、题目路径或划分无效，请检查格式与重复项。");
  }
}
