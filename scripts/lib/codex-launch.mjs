import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const skill = fileURLToPath(new URL('../../skills/uep', import.meta.url));
const actions = ['status','claim','start','recheck'];
const files = ['SKILL.md','scripts/handoff.mjs'];

export function snapshotSkill(grant, session, source = skill) {
  const expected = grant.handoff_skill;
  const fail = () => { throw new Error('UEP 交接 Skill 的来源、版本或摘要与本发行构建不符。'); };
  if (expected?.source !== 'skills/uep' || expected.version !== '1' || !isDeepStrictEqual(expected.files,files) ||
      typeof grant.prompt !== 'string' || !/^[a-f0-9]{64}$/.test(grant.capability) || grant.prompt.includes(grant.capability)) fail();
  let summary;
  try { summary = JSON.parse(grant.prompt.split('\n')[1]); } catch { fail(); }
  if (!isDeepStrictEqual(summary?.handoff_skill,expected) || summary.handoff_id !== grant.handoff_id ||
      summary.plan_id !== grant.plan_id || summary.exp_id !== grant.exp_id || summary.round !== grant.round) fail();
  const hash = createHash('sha256').update('rsi-skill-v1\0');
  const bytes = files.map(name => {
    try {
      const path = join(source,name);
      const stat = lstatSync(path);
      if (!lstatSync(source).isDirectory() || !lstatSync(join(source,'scripts')).isDirectory() ||
          !stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) fail();
      const data = readFileSync(path);
      hash.update(name).update('\0').update(String(data.length)).update('\0').update(data).update('\0');
      return data;
    } catch { fail(); }
  });
  const digest = hash.digest('hex');
  const metadata = bytes[0].toString('utf8').split('\n---\n')[0];
  if (!/^---\nname: uep\n/.test(metadata) || !/^metadata:\n  version: "1"$/m.test(metadata) ||
      digest !== expected.digest || digest !== '94fca69a95d0d5e1c1363c184c3f4908614b51ac13b78c99de0223be1543a7e7') fail();
  const snapshot = join(session,'skill');
  mkdirSync(snapshot);
  mkdirSync(join(snapshot,'scripts'));
  files.forEach((name,i) => writeFileSync(join(snapshot,name),bytes[i],{flag:'wx',mode:0o444}));
  return { snapshot, digest };
}

export function handoffCommand(cmd, requests, receipts, snapshot) {
  if (cmd.command !== 'docker' || cmd.args[0] !== 'run') throw new Error('需要已核实的 Docker 执行器。');
  cmd.args.splice(1,0,'-v',`${requests}:/uep-request`,'-v',`${receipts}:/uep-receipt:ro`,
    '-v',`${snapshot}:/uep:ro`);
  return cmd;
}

function publicReceipt(reply) {
  const { exp_id, round, plan_id, handoff_id, status, run_id, seq, stage, gate, issue, trial_progress } = reply;
  const progress = trial_progress && Object.fromEntries(['recorded','scored','invalid','interrupted','unconfirmed','planned','max_trials','retry_trials']
    .filter(k => Number.isSafeInteger(trial_progress[k])).map(k => [k,trial_progress[k]]));
  return { exp_id, round, plan_id, handoff_id, status, run_id, seq, stage, gate, issue, trial_progress:progress };
}

export async function serveRequests(requests, receipts, send, stopped) {
  const done = new Set();
  let next = 'status';
  while (!stopped()) {
    for (const action of actions) {
      if (done.has(action) || !existsSync(join(requests,action))) continue;
      done.add(action);
      const reply = action === next || action === 'recheck'
        ? await send(action).then(publicReceipt).catch(() => ({error:'unconfirmed'}))
        : {error:'action_not_allowed'};
      next = action === 'status' && reply.status === 'authorized' && !reply.run_id ? 'claim'
        : action === 'claim' && reply.status === 'claimed' && !reply.run_id ? 'start' : 'recheck';
      const file = join(receipts, action + '.json');
      writeFileSync(file + '.tmp', JSON.stringify(reply), {flag:'wx'});
      renameSync(file + '.tmp',file);
    }
    await wait(100);
  }
}

export async function launch({ origin, path, grant, env, runtime, model, codexHome, root }) {
  const {handoff_id, plan_id, capability} = grant;
  async function send(action) {
    const response = await fetch(`${origin}/console/v1${path}/skill/${action}`, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(45000),
      headers:{authorization:`Bearer ${capability}`, 'content-type':'application/json'},
      body:JSON.stringify({handoff_id,plan_id}),
    });
    if (!response.ok) throw new Error(`交接失败，HTTP ${response.status}，请核对原任务。`);
    const receipt = await response.json().catch(() => { throw new Error('交接回执无效。'); });
    if (receipt.handoff_id !== handoff_id || receipt.plan_id !== plan_id || receipt.exp_id !== grant.exp_id ||
        receipt.round !== grant.round || JSON.stringify(receipt).includes(capability)) throw new Error('交接身份不符。');
    return publicReceipt(receipt);
  }
  const session = mkdtempSync(join(root,'launcher-'));
  let stopped = false;
  let broker;
  try {
    const {snapshot,digest} = snapshotSkill(grant,session);
    // The parent holds the plan capability. The child cannot supply a body or URL.
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env,env);
    const { matchedCodexBackend, runEvaluation } = await import('../../packages/rsi-eval-cell/dist/index.js');
    const cell = matchedCodexBackend(model,runtime.image);
    if (!cell.demo || cell.imageId !== runtime.id) throw new Error('发起容器与预检不一致。');
    const requests = join(session,'requests');
    const receipts = join(session,'receipts');
    mkdirSync(requests); mkdirSync(receipts);
    const backend = { ...cell, command: input => handoffCommand(cell.command(input),requests,receipts,snapshot) };
    broker = serveRequests(requests,receipts,send,() => stopped);
    const result = await runEvaluation({ stateDir:session, backend, codexHomeSource:codexHome, transient:true,
      request:{case_id:'uep-launcher',candidate_skills:[],timeout_s:180,prompt:[
        '这是专用的 UEP 任务交接会话。先读取 /uep/SKILL.md 中的受限交接流程。',
        '只允许下述受限命令。失败即停，不运行其他命令。',
        grant.prompt,
      ].join('\n')} });
    const current = await send('status');
    console.log(JSON.stringify({launcher_session:result.session_id, launcher_status:result.status,
      skill_digest:digest, skill_version:grant.handoff_skill.version, skill_source:grant.handoff_skill.source, runtime_evidence:result.runtime_evidence, ...current}));
    if (!current.run_id) throw new Error('未确认启动，请查单，不要盲目重发。');
  } finally {
    stopped = true;
    try { await broker; } finally { rmSync(session,{recursive:true,force:true}); }
  }
}
