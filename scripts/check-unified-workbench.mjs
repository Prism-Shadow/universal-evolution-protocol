/** Exercise the built launcher with a disposable HOME and a fake desktop opener. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform === 'win32') throw new Error('This smoke test requires a POSIX desktop launcher stub.');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'uep-desktop-')));
const cwd = join(home,'project');
const cli = fileURLToPath(new URL('../packages/rsi-stack/dist/bin.js', import.meta.url));
const ports = await Promise.all([0,1].map(async () => {
  const socket = createServer();
  socket.listen(0,'127.0.0.1');
  await once(socket,'listening');
  return socket;
}));
const [l3,l2] = ports.map(s=>String(s.address().port));
const origin = `http://127.0.0.1:${l3}`;
await Promise.all(ports.map(s => new Promise(resolve => s.close(resolve))));
const env = { HOME:home, USERPROFILE:home, TMPDIR:home, XDG_DATA_HOME:join(home,'.local','share'),
  XDG_CONFIG_HOME:join(home,'.config'), CODEX_HOME:join(home,'.codex'), CLAUDE_CONFIG_DIR:join(home,'.claude'),
  PATH:home+delimiter+process.env.PATH, RSI_SERVER_PORT:l3, RSI_ADAPTER_PORT:l2, RSI_STACK_IDLE_MS:'60000' };
const run = (action,...args) => execFileSync(process.execPath,[cli,action,'--json','--driver','auto',
  '--l3-port',l3,'--l2-port',l2,...args],{cwd,env,timeout:45000,encoding:'utf8',stdio:'pipe'});
mkdirSync(join(cwd,'.git'),{recursive:true});
for (const dir of ['.agents','.claude','.opencode']) {
  const skill = join(cwd,dir,'skills','report');
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'helper.txt'),'preserved');
  writeFileSync(join(skill,'SKILL.md'),'---\nname: report\ndescription: Summarize results\n---\nLocal instructions\n');
}
for (const dir of [env.CODEX_HOME,env.CLAUDE_CONFIG_DIR,join(env.XDG_DATA_HOME,'opencode'),
  join(home,'.pi','agent'), join(home,'.penguin','data')]) mkdirSync(dir,{recursive:true});
writeFileSync(join(home,'codex'), '#!/bin/sh\n[ "$1" = "--version" ] && echo codex-fixture\n',{mode:0o700});
writeFileSync(join(home,'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && echo claude-fixture\n',{mode:0o700});
const globalSkill = join(env.CODEX_HOME,'skills','orders','SKILL.md');
mkdirSync(join(env.CODEX_HOME,'skills','orders'),{recursive:true});
const originalSkill = '---\nname: orders\ndescription: Reconcile orders\n---\n## Rules\nCheck totals\n\n## Output format\nKeep report files unchanged.\n';
writeFileSync(globalSkill, originalSkill);
writeFileSync(join(home,process.platform === 'darwin' ? 'open':'xdg-open'), '#!/bin/sh\numask 077\nprintf %s "$1" > "$HOME/url"\n',{mode:0o700});
const primaryHome = env.CODEX_HOME;
const serverLock = join(home,'.penguin','rsi-server','server.lock');
try {
  // A failed first probe would otherwise look like a handoff error on reopen.
  assert.equal(execFileSync('codex',['--version'],{cwd,env,encoding:'utf8',timeout:10000}).trim(),'codex-fixture');
  env.RSI_RELEASE_GRACE_MS = '250';
  assert.deepEqual(JSON.parse(run('open')), {ok:true});
  const handoff = () => JSON.parse(readFileSync(join(home,'.penguin','rsi-server','workbench-handoff.json'),'utf8'));
  const firstBinding = handoff();
  const registration = join(home,'.penguin','rsi-server','adapter-bindings.json');
  const adapterLock = join(home,'.penguin','rsi-adapter',firstBinding.source_id,'adapter.lock');
  assert(!existsSync(registration) && !existsSync(adapterLock), 'Opening a panel must not connect any adapter');
  assert.equal(firstBinding.driver,'codex','Auto-detection must select the fixture on the first launch');
  assert.equal(firstBinding.l3_url,origin);
  const launch = new URL(readFileSync(join(home,'url'),'utf8'));
  const access = await fetch(origin+'/workbench/redeem',{method:'POST',headers:{origin,'x-uep-ticket':launch.hash.slice(1)}});
  const leaseRoot = `${origin}/workbench/${(await access.json()).page}/api/main/workbench/stack/`;
  const lease = async (action,clientId) => {
    const response = await fetch(leaseRoot+action,{method:'POST',headers:{origin,cookie:access.headers.get('set-cookie').split(';')[0],
      'content-type':'application/json'},body:JSON.stringify({clientId})});
    assert.equal(response.status,200);
  };
  await lease('heartbeat','client-one');
  await lease('heartbeat','client-two');
  await lease('release','client-one');
  await lease('release','client-one');
  await delay(500);
  assert.ok(existsSync(serverLock));
  await lease('release','client-two');
  for (let i=0;i<120 && (existsSync(serverLock)||existsSync(adapterLock));i++) await delay(100);
  assert(!existsSync(serverLock) && !existsSync(adapterLock),'Both managed processes must exit after the final lease');
  delete env.RSI_RELEASE_GRACE_MS;
  assert.deepEqual(JSON.parse(run('open','--cwd',cwd,'--concurrency','2')), {ok:true});
  const reopened = handoff();
  for (const key of ['driver','source_id','l3_url','agent_id','project_id']) {
    assert.equal(reopened[key],firstBinding[key],`Unexpected ${key} change on reopen`);
  }
  const url = new URL(readFileSync(join(home,'url'),'utf8'));
  assert.equal(url.origin,origin);
  const redeem = () => fetch(origin+'/workbench/redeem',{method:'POST',headers:{origin,'x-uep-ticket':url.hash.slice(1)}});
  const auth = await redeem();
  assert.equal(auth.status,200);
  assert.equal((await redeem()).status,403);
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  const root = `${origin}/workbench/${(await auth.json()).page}/`;
  // Synchronous CLI calls can outlast the server's keep-alive timeout between requests.
  const headers = {cookie,origin,connection:'close','x-uep-client':'check-desktop'};
  const html = await (await fetch(root,{headers})).text();
  assert.match(html,/<link[^>]*data-workbench-base[^>]*href="\.\/desktop\.css"/);
  assert.match(html,/<script[^>]*src="\.\/desktop\.js"/);
  assert.doesNotMatch(html,/id="assistant"|agent\.js|diagram\.js|workbench\.js/);
  assert.equal((await fetch(origin+'/workbench-ui.css',{method:'HEAD'})).status,404);
  for (const file of ['desktop.js','desktop.css']) {
    const asset = await fetch(root+file,{headers});
    assert.equal(asset.status,200,file);
    const built = readFileSync(new URL('../packages/rsi-workbench/dist/'+file,import.meta.url));
    assert.ok(built.equals(Buffer.from(await asset.arrayBuffer())), 'Stale browser asset: '+file);
  }
  const api = root+'api/main/workbench/';
  const call = async (path, body) => {
    const response = await fetch(api+path, body === undefined ? {headers} : {
      method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body),
    });
    const data = await response.json();
    assert.ok(response.ok, path+' failed ('+response.status+'): '+data.error?.code);
    return data;
  };
  assert.equal((await fetch(api+'state')).status,401);
  // A valid page session does not approve a list the user has not yet seen.
  assert.equal((await fetch(api+'sources/connect',{method:'POST',
    headers:{...headers,'content-type':'application/json'},body:JSON.stringify({confirmed:true,revision:'a'.repeat(64)})})).status,403);
  assert(!existsSync(registration) && !existsSync(adapterLock));
  const state = async () => (await fetch(api+'state',{headers})).json();
  // Exercise the desktop routes before legacy /state, which syncs the active targets.
  const pending = await call('canvas/overview');
  assert.deepEqual(pending.sources, []);
  const {revision, sources} = pending.local_discovery;
  const drivers = ['claude_code','codex','opencode','penguin','pi'];
  assert.deepEqual(sources.filter(s => s.scope === 'global').map(s => s.driver).sort(),drivers);
  assert.deepEqual(sources.filter(s => s.scope === 'project').map(s => s.driver).sort(),drivers.filter(d => d !== 'penguin'));
  assert(!JSON.stringify(pending.local_discovery).includes(home));
  assert(!existsSync(registration) && !existsSync(adapterLock));
  // A second launch on the same L3 must never replace the first tab's reviewed scope.
  const otherWorkspace = join(home,'another-worktree');
  mkdirSync(join(otherWorkspace,'.git'),{recursive:true});
  assert.deepEqual(JSON.parse(run('open','--cwd',otherWorkspace)),{ok:true});
  const otherUrl = new URL(readFileSync(join(home,'url'),'utf8'));
  const otherAccess = await fetch(origin+'/workbench/redeem',{method:'POST',headers:{
    origin,'x-uep-ticket':otherUrl.hash.slice(1),
  }});
  assert.equal(otherAccess.status,200);
  const otherApi = `${origin}/workbench/${(await otherAccess.json()).page}/api/main/workbench/`;
  const otherHeaders = {...headers,cookie:otherAccess.headers.get('set-cookie').split(';')[0]};
  const otherList = (await (await fetch(otherApi+'canvas/overview',{headers:otherHeaders})).json()).local_discovery;
  assert.notEqual(otherList.revision,revision);
  assert.deepEqual([...new Set(otherList.sources.filter(s=>s.scope==='project').map(s=>s.workspace))],['another-worktree']);
  assert.deepEqual((await call('canvas/overview')).local_discovery,pending.local_discovery);
  assert(!existsSync(registration) && !existsSync(adapterLock));
  const confirmStatus = async body => (await fetch(api+'sources/connect',{
    method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body),
  })).status;
  assert.equal(await confirmStatus({confirmed:false,revision}),400);
  assert.equal(await confirmStatus({confirmed:true,revision:otherList.revision}),409);
  assert(!existsSync(registration) && !existsSync(adapterLock));
  const connected = await call('sources/connect',{confirmed:true,revision});
  assert.equal(connected.ok,true);
  assert.deepEqual(connected.unavailable_sources,[]);
  assert.deepEqual(connected.connected_sources.sort(),sources.map(s => s.source_id).sort());
  assert(existsSync(registration) && existsSync(adapterLock));
  assert.equal(await confirmStatus({confirmed:true,revision}),409);
  const otherView = await (await fetch(otherApi+'canvas/overview',{headers:otherHeaders})).json();
  assert.deepEqual(otherView.local_discovery,otherList);
  assert(!otherList.sources.some(s=>s.scope==='project' && otherView.sources.some(row=>row.source_id===s.source_id)));
  console.log('Kept two simultaneous project reviews separate and left the unconfirmed worktree disconnected.');
  const overview = await call('canvas/overview');
  assert.deepEqual(overview.local_discovery.sources,[]);
  const globalSources = overview.sources.filter(s => s.global_skills);
  assert.deepEqual(globalSources.map(s => s.driver).sort(), drivers);
  const globalId = encodeURIComponent(globalSources.find(s => s.driver === 'codex').source_id);
  console.log('Discovered all five local drivers, confirmed five global and four project sources, and refused obsolete or missing confirmation.');
  const prefix = 'sources/'+globalId+'/targets/';
  assert.deepEqual(overview.targets,[]);
  const {targets} = await call(prefix+'preview',{scope:'default',kind:'skill',include_sections:true});
  assert.deepEqual(targets.map(t => [t.scope,t.target_id]), [['default','skill:orders']]);
  assert.deepEqual(targets[0].sections, ['body','output_format','rules']);
  const {scope:globalScope,target_id:globalTarget,version} = targets[0];
  const {target} = await call(prefix+'import',{scope:globalScope,target_id:globalTarget,version});
  assert.equal(target.version,version);
  assert.equal((await call('canvas/overview')).targets.find(t=>t.target_id===globalTarget)?.version,version);
  assert.equal(readFileSync(globalSkill,'utf8'),originalSkill);
  assert.deepEqual((await call('sessions?source_id='+globalId)).sessions,[]);
  const first = await state();
  assert.equal(first.configured,true);
  assert(!/"(console_token|control_token|ingest_token)":/.test(JSON.stringify(first)), 'A secret field reached the page');
  for (const driver of ['codex','claude_code','opencode']) {
    const binding = first.sources.find(item=>item.source_id.startsWith(driver+':'));
    assert.ok(binding, `No ${driver} binding in local catalog`);
    const selection = await fetch(api+'selection',{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify({selected_source_id:binding.source_id,selected_exp_id:null})});
    assert.equal(selection.status,200);
    const selected = await state();
    assert.equal(selected.selection.selected_source_id,binding.source_id);
    assert.deepEqual(selected.recent_sessions,[]);
    assert.equal(selected.recent_sessions_error,null);
    assert.ok(JSON.stringify(selected.active_source_targets).includes('skill:report'), `No project Skill for ${driver}`);
  }
  const skill = fileURLToPath(new URL('../skills/uep/scripts/uep.mjs',import.meta.url));
  const project = (action, input = {}, ...args) => JSON.parse(execFileSync(process.execPath,
    [skill,'project',action,'--stdin',...args], { cwd, env:{...env,UEP_RSI_BIN:cli}, input:JSON.stringify(input),
      encoding:'utf8', timeout:45000, stdio:'pipe' }));
  const sessions = join(env.CODEX_HOME,'sessions');
  mkdirSync(sessions,{recursive:true});
  writeFileSync(join(sessions,'local.jsonl'),[
    {type:'session_meta',payload:{id:'local',cwd}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Keep totals'}]}},
  ].map(item=>JSON.stringify(item)).join('\n')+'\n');
  const metadata = (await call('sessions?source_id='+globalId)).sessions;
  assert.equal(metadata.length,1);
  assert.equal(metadata[0].on_demand,true);
  assert.ok(!JSON.stringify(metadata).includes('Keep totals'));
  const preview = await call('sessions/'+globalId+'/'+encodeURIComponent(metadata[0].session_id));
  assert.ok(JSON.stringify(preview.records).includes('Keep totals'));
  assert.ok(preview.session.preview_digest);
  const catalog = project('catalog');
  const primary = env.CODEX_HOME;
  env.CODEX_HOME = join(home,'.codex-alt');
  mkdirSync(env.CODEX_HOME);
  const other = project('catalog');
  assert.notEqual(other.source_id,catalog.source_id);
  assert.deepEqual(other.sessions,[]);
  assert.throws(()=>project('preview',{session_id:'local'}));
  env.CODEX_HOME = primary;
  assert.equal(project('catalog').source_id,catalog.source_id);
  for (const driver of ['claude_code','opencode']) {
    const local = project('catalog',{},'--driver',driver);
    assert.equal(local.source_id, first.sources.find(item=>item.source_id.startsWith(driver+':')).source_id);
  }
  const nextRoot = join(home,'second','project');
  mkdirSync(join(nextRoot,'.git'),{recursive:true});
  const second = project('catalog',{},'--cwd',nextRoot);
  assert.notEqual(second.source_id,catalog.source_id);
  assert.deepEqual(second.sessions,[]);
  assert.equal((await state()).sources.filter(item=>item.source_id.startsWith('codex:')).length,3);
  assert.equal(catalog.source_id, first.sources.find(item=>item.source_id.startsWith('codex:')).source_id);
  const {scope,target_id} = catalog.targets[0];
  const {session_id,turn,digest} = project('preview',{session_id:'local'}).excerpts[0];
  project('import',{},'--dir',fileURLToPath(new URL('../benchmarks/public/demo-codex-skill',import.meta.url)));
  const saved = project('save-plan',{scope,target_id,excerpts:[{session_id,turn,digest}],
    benchmark_id:'demo-codex-skill',runs_per_case:3,concurrency:2});
  assert.equal(project('show',{exp_id:saved.exp_id}).run_id,null);
  assert.ok(JSON.stringify(await state()).includes(saved.exp_id));
  const round = async (action,body) => {
    const response = await fetch(`${api}experiments/${saved.exp_id}/rounds/1/${action}`,{
      method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
    if (action === 'verify') return {status:response.status,code:(await response.json()).error?.code};
    const data = await response.json();
    assert.equal(response.status,200,JSON.stringify(data.error));
    return data;
  };
  const plan = await round('plan',{});
  assert.equal(plan.plan_id,saved.plan_id);
  assert.equal(plan.runs_per_case,3);
  assert.equal(plan.concurrency,2);
  assert.equal(plan.max_trials,saved.max_trials);
  assert(!JSON.stringify(plan).includes('Keep totals'));
  const retired = await round('verify',{plan_id:plan.plan_id,max_trials:plan.max_trials});
  assert.deepEqual(retired,{status:501,code:'unsupported_capability'});
  assert.equal(project('show',{exp_id:saved.exp_id}).run_id,null);
  console.log('Verified three catalogs, plan identity and removal of internal execution.');
} finally {
  env.CODEX_HOME = primaryHome;
  try { run('down'); } catch { /* A failed launch may not own both processes. */ }
  if (!existsSync(join(home,'.penguin','rsi-server','server.lock'))) rmSync(home,{recursive:true,force:true});
  else console.error('Temporary stack still active; retained fixture at',home);
}
