// Read one completed Harbor job on the trusted executor. Never return raw logs or native errors.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

const sha = text => createHash("sha256").update(text).digest("hex");
const same = (a, b) => typeof a === "string" && isAbsolute(a) && relative(a, b) === "";
const present = v => typeof v === "string" && v.trim().length > 0;
function check(ok) {
  if (!ok) throw new Error("Invalid Harbor trial");
}

async function directory(path) {
  check(isAbsolute(path) && (await lstat(path)).isDirectory() && same(await realpath(path), path));
}

async function optionalStat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function file(path, read, optional = false) {
  const stat = await optionalStat(path);
  if (!stat && optional) return;
  check(stat?.isFile() && stat.nlink === 1 && same(await realpath(path), path));
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    check(actual.dev === stat.dev && actual.ino === stat.ino);
    return await read(handle, stat.size);
  } finally {
    await handle.close();
  }
}

const parse = text => JSON.parse(text.replace(/^\uFEFF/, ""));
const json = (path, optional) => file(path, async f => parse(await f.readFile("utf8")), optional);

export async function trial({jobDir, taskDir}) {
  await directory(jobDir);
  await directory(taskDir);
  // job/result.json is an aggregate. Only a single child trial may supply the result.
  const entries = await readdir(jobDir, {withFileTypes:true});
  const dirs = entries.filter(e => e.isDirectory());
  check(dirs.length === 1 && !entries.some(e => e.isSymbolicLink()));
  const dir = join(jobDir, dirs[0].name);
  const result = await json(join(dir, "result.json"));
  const config = await json(join(dir, "config.json"), true);
  const id = typeof result.task_id === "string" ? result.task_id : result.task_id?.path;
  const paths = [config?.task?.path, result.config?.task?.path, id].filter(v => v != null);
  check(paths.length && paths.every(p => same(p, taskDir)));
  const timedOut = /time[_-]?out/i.test(result.exception_info?.exception_type ?? "");
  return {dir, result, timedOut};
}

// Every native Codex session must independently confirm its CLI and runtime settings.
async function verifyRollouts(agent, {model, provider, thinking, version}, sessionId) {
  const folders = [agent];
  let found = false;
  while (folders.length) {
    const folder = folders.pop();
    await directory(folder);
    for (const entry of await readdir(folder, {withFileTypes:true})) {
      const path = join(folder, entry.name);
      check(!entry.isSymbolicLink());
      if (entry.isDirectory()) folders.push(path);
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
      await file(path, async f => {
        let session = false, turn = false;
        for await (const line of f.readLines()) {
          if (!line.trim()) continue;
          const {type, payload} = parse(line);
          if (type === "session_meta") {
            check(payload.cli_version === version && payload.model_provider === provider);
            if (!sessionId || sessionId === payload.id) found = true;
            session = true;
          } else if (type === "turn_context") {
            check(payload.model === model && payload.effort === thinking);
            turn = true;
          }
        }
        check(session && turn);
      });
    }
  }
  check(found);
}

function readSkill(steps, name, text) {
  const path = "/root/.agents/skills/" + name + "/SKILL.md";
  return steps.some(step => step.tool_calls?.some(call => {
    const cmd = call.arguments?.cmd ?? call.arguments?.command ?? call.arguments;
    if (typeof cmd !== "string" || !present(call.tool_call_id) ||
        !["exec_command", "shell_command", "shell"].includes(call.function_name)) return false;
    const [first, ...rest] = cmd.trim().split(/[ \t]+&&[ \t]+/);
    const target = first.replace(/^cat[ \t]+(?:--[ \t]+)?/, "");
    if (target === first || ![path, "'" + path + "'", '"' + path + '"'].includes(target)) return false;
    // Only simple AND lists with an unredirected, exact cat as the first command.
    if (rest.some(part => !/^[\w./-]+(?:[ \t]+[^;&|<>\r\n`$]*)?$/.test(part))) return false;
    return step.observation?.results?.some(item => {
      if (item.source_call_id !== call.tool_call_id || item.is_error || item.error || !present(item.content)) return false;
      // Harbor puts metadata on the step or, for bundled calls, under this exact call ID.
      const details = step.extra?.tool_call_details?.[call.tool_call_id];
      const code = item.exit_code ?? details?.metadata?.exit_code ?? step.extra?.tool_metadata?.exit_code;
      const status = item.status ?? details?.status ?? step.extra?.status;
      if (status != null && !["completed","ok","success"].includes(status)) return false;
      const boundary = /\r?\nOutput:\r?\n/.exec(item.content);
      const header = boundary && /^Process exited with code (-?\d+)\r?$/m.exec(item.content.slice(0, boundary.index));
      if (header && code != null && code !== Number(header[1])) return false;
      const exit = header ? Number(header[1]) : code;
      const value = header ? item.content.slice(boundary.index + boundary[0].length) : item.content;
      if (rest.length) {
        // A later missing executable (127) does not undo an already completed read.
        // Require all bytes of the mounted file at the output boundary, never a substring.
        if (!text.endsWith("\n") || !value.startsWith(text) || !present(text)) return false;
        if (exit === 0) return true;
        const missing = /(?:^|: )([\w./-]+): command not found\s*$/.exec(value.slice(text.length));
        return exit === 127 && !!missing && rest.some(part => part.split(/[ \t]/,1)[0] === missing[1]);
      }
      if (exit !== 0 && (exit != null || !status)) return false;
      return value.replace(/\r?\n$/, "") === text.replace(/\r?\n$/, "");
    });
  }));
}

export async function readAttempt(input) {
  try {
    const {model, provider, thinking, version, skillName, skillText, instruction, training} = input;
    check([model,provider,thinking,version,skillName,skillText,instruction].every(present));
    check(/^[a-zA-Z0-9][\w.-]*$/.test(skillName));
    const {dir, result, timedOut} = await trial(input);
    const agent = join(dir, "agent");
    // Harbor can finish with an exception before it exports logs or a reward.
    // An absent trajectory alone is never proof that a model call has ended.
    const type = result.exception_info?.exception_type;
    if (present(type) && present(result.finished_at) && Number.isFinite(Date.parse(result.finished_at)) &&
        !result.verifier_result?.rewards && !await optionalStat(join(agent, "trajectory.json"))) {
      return {failure:type === "DownloadVerifierDirError" ? "verifier_download_failed" : "execution_failed"};
    }
    await directory(agent);
    const trajectory = await json(join(agent, "trajectory.json"));
    check(Array.isArray(trajectory.steps) && trajectory.steps.length);
    if (trajectory.agent) check(trajectory.agent.name === "codex" && trajectory.agent.version === version &&
      (!trajectory.agent.model_name || trajectory.agent.model_name === model));
    await verifyRollouts(agent, input, trajectory.session_id);
    const duration_ms = Date.parse(result.finished_at) - Date.parse(result.started_at);
    check(Number.isSafeInteger(duration_ms) && duration_ms >= 0);
    const usage = result.agent_result ?? {};
    const info = {duration_ms, ...(timedOut && {timed_out:true}), ...(training === true && {trajectory}),
      evidence: {
        skill_access:readSkill(trajectory.steps, skillName, skillText) ? "read" : "unconfirmed",
        model_id:model, thinking, harness_version:version,
        skill_text_sha256:sha(skillText), instruction_sha256:sha(instruction),
      }};
    for (const key of ["n_input_tokens", "n_output_tokens", "n_cache_tokens"]) {
      if (usage[key] == null) continue;
      check(Number.isSafeInteger(usage[key]) && usage[key] >= 0);
      info[key] = usage[key];
    }
    if (info.n_input_tokens != null && info.n_cache_tokens != null) check(info.n_cache_tokens <= info.n_input_tokens);
    if (usage.cost_usd != null) {
      check(Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0);
      info.cost = usage.cost_usd;
    }
    return info;
  } catch {
    throw new Error("Harbor trial, runtime or evidence could not be confirmed.");
  }
}

function reward(value) {
  if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) {
    value = Number(value);
  }
  check(Number.isFinite(value) && value >= 0 && value <= 1);
  return value;
}

export async function readGrade(input) {
  try {
    const {dir, result, timedOut} = await trial(input);
    check(result.reward_valid === true && (!result.exception_info || timedOut));
    const rewards = result.verifier_result?.rewards;
    check(rewards && typeof rewards === "object" && !Array.isArray(rewards));
    const values = Object.values(rewards);
    const raw = reward(values.length === 1 ? values[0] : rewards.reward);
    const verifier = join(dir, "verifier");
    if (await optionalStat(verifier)) {
      await directory(verifier);
      await file(join(verifier, "reward.txt"), async (f, size) => {
        check(size <= 256 && reward(await f.readFile("utf8")) === raw);
      }, true);
    }
    return {score:100 * raw, passed:raw === 1};
  } catch {
    return {score:null};
  }
}
