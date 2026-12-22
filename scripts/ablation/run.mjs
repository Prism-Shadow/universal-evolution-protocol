import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildImage, plan, prepare, randomId, sha } from "./prepare.mjs";
import { cell, checkImage, here, imageId, tag } from "./docker.mjs";
import { grade } from "./grade.mjs";
import { scorecard } from "./score.mjs";
import { auditRun } from "./audit.mjs";

const [action, path] = process.argv.slice(2);
if (!path || !["build", "register", "solve", "grade", "audit", "report"].includes(action)) {
  console.log("pnpm eval:context <build|register|solve|grade|audit|report> <private-directory-outside-checkout>");
  console.log("Run stages in order. Build needs Docker, solve and grade use Codex login and model quota.");
  console.log("Register pins the image and writes an isolated copy of the runner under frozen/.");
  process.exit(action === "--help" ? 0 : 1);
}
const root = resolve(path);
const rel = relative(process.cwd(), root);
assert(rel.startsWith(".." + sep) || isAbsolute(rel), "Keep model output outside the source tree");
mkdirSync(root, { recursive: true });
const read = path => JSON.parse(readFileSync(path, "utf8"));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const receipt = join(root, "registration.json");
const fingerprints = Object.fromEntries(readdirSync(here).filter(file => /\.(mjs|sh|json)$|^Dockerfile$/.test(file))
  .sort().map(file => [file, sha(readFileSync(join(here, file)))]));
if (action === "audit") {
  const audit = auditRun(root);
  writeFileSync(join(root, "audit.json"), JSON.stringify(audit, null, 2) + "\n");
  console.log(audit.sessions, "sessions,", audit.neverAccessed.length, "files without read events");
  const flagged = audit.evidence.filter(e => e.review.length);
  if (flagged.length) throw new Error("Inspect flagged commands in audit.json before interpreting results");
} else if (action === "build") {
  buildImage(root, tag);
  checkImage(imageId());
} else if (action === "register") {
  assert(!existsSync(receipt), "Use a new directory for a new experiment");
  const image = imageId();
  checkImage(image);
  const { inputs, jobs } = prepare(root);
  mkdirSync(join(root, "frozen"));
  for (const file of Object.keys(fingerprints)) copyFileSync(join(here, file), join(root, "frozen", file));
  save(receipt, { at: new Date().toISOString(), plan, fingerprints, image, inputs, jobs });
  console.log("Frozen", sha(readFileSync(receipt)), jobs.length, "replicates");
} else {
  const reg = read(receipt);
  assert.deepEqual(reg.fingerprints, fingerprints, "Runner changed since registration");
  const { inputs, jobs, image } = reg;
  const resultPath = (id, mode) => join(root, id, mode + ".json");
  function getTar(task, condition) {
    const input = inputs[task][condition];
    const tar = join(root, input.tar);
    assert.equal(sha(readFileSync(tar)), input.sha256);
    return tar;
  }
  async function processJob({ id, task, condition }) {
    const result = resultPath(id, action);
    if (existsSync(result)) return;
    const attempt = randomId();
    const dir = join(root, id, attempt);
    if (action === "solve") {
      const meta = await cell({ image, dir, mode: "solve", tar: getTar(task, condition),
        prompt: plan.tasks[task] + "\n" + plan.constraints });
      const evidence = read(join(dir, "prompt.json"));
      assert.deepEqual(evidence.models, [plan.solver]);
      assert.deepEqual(evidence.efforts, [plan.effort]);
      assert(evidence.messages > 0);
      const allowed = inputs[task][condition].docs;
      assert(Object.keys(evidence.hits).every(path => allowed.includes(path)), "Unexpected prompt input");
      const opened = new Set(), accessed = new Set();
      for (const line of readFileSync(join(dir, "opens.log"), "utf8").trim().split("\n")) {
        const [operation, ...parts] = line.split(" ");
        const file = parts.join(" ");
        if (file === "package.json") continue;
        assert(inputs[task][condition].docs.includes(file), "Unregistered input " + file);
        (operation === "ACCESS" ? accessed : opened).add(file);
      }
      const patch = readFileSync(join(dir, "candidate.patch"));
      const files = readFileSync(join(dir, "paths"), "utf8").split("\0").filter(Boolean);
      assert(files.every(path => !/\.(md|mdc|txt)$/.test(path)), "Separate agent notes before grading");
      save(result, { attempt, meta, evidence, opened: [...opened], accessed: [...accessed], files, patch: sha(patch) });
    } else {
      const source = read(resultPath(id, "solve"));
      const patch = join(root, id, source.attempt, "candidate.patch");
      assert.equal(sha(readFileSync(patch)), source.patch);
      // Every grader sees the same complete release fixtures, irrespective of agent input.
      const verdict = source.meta.timeout ? { score: 0, timeout: true } :
        await grade({ dir, task, image, tar: getTar(task, "A"), patch });
      save(result, { attempt, ...verdict });
    }
    console.log(action, "completed", id);
  }
  if (action !== "report") {
    const queue = action === "solve" ? jobs.slice() : jobs.toSorted((a,b) => sha(a.id).localeCompare(sha(b.id)));
    if (action === "grade") assert(queue.every(job => existsSync(resultPath(job.id, "solve"))), "Finish all solves first");
    const errors = [];
    const worker = async () => {
      while (queue.length && !errors.length) {
        const job = queue.shift();
        try { await processJob(job); } catch (err) { errors.push(err); }
      }
    };
    await Promise.all([worker(), worker()]);
    if (errors.length) throw new AggregateError(errors, "Incomplete cells. Inspect attempts before resuming.");
  } else {
    const rows = jobs.map(job => {
      const solve = read(resultPath(job.id, "solve"));
      const review = read(resultPath(job.id, "grade"));
      return { ...job, ...solve, score: review.score, auto: review.auto, manual: review.manual, checks: review.checks,
        judgeThread: review.meta?.thread, critical: !!solve.critical };
    });
    const threads = rows.filter(r => !r.meta.timeout).flatMap(r => [r.meta.thread, r.judgeThread]);
    assert(threads.every(Boolean), "Missing session identity");
    assert.equal(new Set(threads).size, threads.length);
    const card = { registration: sha(readFileSync(receipt)), ...scorecard(rows), rows };
    writeFileSync(join(root, "scorecard.json"), JSON.stringify(card, null, 2) + "\n");
    console.log(scorecard(rows));
  }
}
