import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { handoffCommand, launch, serveRequests, snapshotSkill } from '../lib/codex-launch.mjs';

const files = ['SKILL.md','scripts/handoff.mjs'];
const pin = { source:'skills/uep', version:'1', files, digest:'63efc42dc4b0b83e384ed29d75bae746b220c539cfb70cd6362d98217a1dac24' };
const secret = 'a'.repeat(64);
function grant(skill = pin) {
  const summary = { handoff_skill:skill, plan_id:'plan', handoff_id:'handoff', exp_id:'exp_1', round:1 };
  return { ...summary, capability:secret, prompt:`UEP\n${JSON.stringify(summary)}\nstatus` };
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'uep-handoff-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const source = join(root,'source');
  mkdirSync(join(source,'scripts'),{recursive:true});
  for (const name of files) copyFileSync(new URL(`../../skills/uep/${name}`,import.meta.url),join(source,name));
  return {root,source};
}

test('only the verified two-file snapshot is mounted, independent of subsequent release edits', t => {
  const {root,source} = fixture(t);
  writeFileSync(join(source,'private'),secret);
  const {snapshot,digest} = snapshotSkill(grant(),root,source);
  assert.equal(digest,pin.digest);
  const original = readFileSync(join(source,files[1]));
  writeFileSync(join(source,files[1]),'changed');
  assert.deepEqual(readFileSync(join(snapshot,files[1])),original);
  assert.deepEqual(readdirSync(snapshot).sort(),['SKILL.md','scripts']);
  assert.deepEqual(readdirSync(join(snapshot,'scripts')),['handoff.mjs']);
  const cmd = handoffCommand({command:'docker',args:['run','image']},'req','receipts',snapshot);
  assert.deepEqual(cmd.args,['run','-v','req:/uep-request','-v','receipts:/uep-receipt:ro','-v',`${snapshot}:/uep:ro`,'image']);
  assert.ok(!JSON.stringify(cmd).includes(secret));
});

test('refuses a substituted L3 pin before any runtime or broker initialization', async t => {
  const {root} = fixture(t);
  await assert.rejects(launch({root,grant:grant({...pin,digest:'0'.repeat(64)})}),/交接 Skill/);
  assert.deepEqual(readdirSync(root),['source']);
});

test('rejects substituted, missing or unbound Skill inputs before mounting', t => {
  const {root,source} = fixture(t);
  const invalid = item => {
    assert.throws(() => snapshotSkill(item,root,source), error => !error.message.includes(secret) && /交接 Skill/.test(error.message));
    assert.equal(existsSync(join(root,'skill')),false);
  };
  for (const change of [{source:'other'}, {version:'2'}, {digest:'f'.repeat(64)}, {files:['SKILL.md']}]) invalid(grant({...pin,...change}));
  invalid({...grant(),handoff_skill:undefined});
  invalid({...grant(),plan_id:'other'});
  invalid({...grant(),prompt:grant().prompt + secret});
  writeFileSync(join(source,files[1]),'modified');
  invalid(grant());
  rmSync(join(source,files[1]));
  invalid(grant());
});

for (const status of ['authorized','running','unconfirmed']) test(`broker restricts ${status} to allowed actions and redacts receipts`, async t => {
  const {root} = fixture(t);
  const requests = join(root,'requests');
  const receipts = join(root,'receipts');
  mkdirSync(requests); mkdirSync(receipts);
  for (const action of ['status','claim','start','recheck','deploy']) mkdirSync(join(requests,action));
  const calls = [];
  await serveRequests(requests,receipts,async action => {
    calls.push(action);
    if (status === 'unconfirmed' && action === 'status') throw new Error(secret);
    return {status:action === 'claim' ? 'claimed' : status, capability:secret, trial_progress:{scored:3,raw:secret},
      run_id:status === 'running' ? 'run' : undefined};
  },() => existsSync(join(receipts,'recheck.json')));
  assert.deepEqual(calls,status === 'authorized' ? ['status','claim','start','recheck'] : ['status','recheck']);
  assert.equal(existsSync(join(receipts,'deploy.json')),false);
  for (const name of readdirSync(receipts)) assert.ok(!readFileSync(join(receipts,name),'utf8').includes(secret));
});
