import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { admin, NOW, openStack } from './helpers.js';

it('previews and imports same-name project Skills independently through both managed adapters', async () => {
  const { startRsiAdapter } = await import(pathToFileURL(join(import.meta.dirname, '../../rsi-adapter/dist/index.js')).href);
  const stack = await openStack(() => NOW, {masterKey: randomBytes(32)});
  const bindings = ['codex','claude_code'].map(driver => ({
    driver, sourceId: `${driver}-desktop`, projectId: 'p1', agentId: 'default_agent',
    projectRoot: join(stack.dir,driver), codexHome: join(stack.dir,'codex-home'),
    claudeConfigDir: join(stack.dir,'claude-config'), controlToken: randomUUID(),
    controlScopes: ['control:read','project:preview'],
  }));
  function skill(driver:string) {
    return join(stack.dir,driver,driver==='codex'?'.agents':'.claude','skills','audit');
  }
  for (const {driver} of bindings) {
    await mkdir(skill(driver),{recursive:true});
    await writeFile(join(skill(driver),'SKILL.md'),`---\nname: audit\ndescription: SQL\n---\nPrivate ${driver}\n`);
  }
  const adapter = await startRsiAdapter({bindings,managed:true,port:0,host:'127.0.0.1',
    stateDir:join(stack.dir,'state'),backgroundCapture:false,isolation:{docker:false,bubblewrap:false,backend:null}});
  try {
    const token = await admin(stack.app,'/admin/v1/console-tokens',{method:'POST',body:JSON.stringify({project_id:'p1',name:'test'})});
    const {secret}=await token.json() as {secret:string};
    for (const {sourceId,driver,controlToken} of bindings) {
      const registered = await admin(stack.app,'/admin/v1/sources',{method:'POST',body:JSON.stringify({
        source_id:sourceId,harness_type:driver,agent_id:'default_agent',project_id:'p1',
        connection_modes:['pull'],endpoint_url:adapter.url,control_token:controlToken,
      })});
      expect(registered.status).toBe(201);
      const call=(action:string,body={})=>stack.app.request(`/console/v1/sources/${sourceId}/targets/${action}`,{
        method:'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},body:JSON.stringify(body),
      });
      const p=await call('preview');
      const data=await p.json() as {targets:{scope:string;version:string;target_id:string}[]};
      expect(data).toMatchObject({targets:[{source_id:sourceId,target_id:'skill:audit'}]});
      expect(JSON.stringify(data)).not.toContain('Private');
      expect(stack.repo.listTargets({projectId:'p1',sourceId})).toHaveLength(0);
      const {target_id,scope,version}=data.targets[0]!;
      const file=join(skill(driver),'SKILL.md');
      const before=await readFile(file,'utf8');
      const imported=await call('import',{target_id,scope,version});
      expect(await imported.json()).toMatchObject({target:{target_id,scope,version}});
      expect(stack.repo.listTargetVersions(sourceId,scope,target_id)).toHaveLength(1);
      expect(await readFile(file,'utf8')).toEqual(before);
      await writeFile(file,before+'changed\n');
      expect((await call('import',{target_id,scope,version})).status).toBe(409);
      expect(stack.repo.listTargetVersions(sourceId,scope,target_id)).toHaveLength(1);
    }
  } finally {
    await adapter.close();
    await stack.close();
  }
});

it('confirms a plan for a whole global Skill on the default non-strict managed adapter', async () => {
  const { startRsiAdapter } = await import(pathToFileURL(join(import.meta.dirname, '../../rsi-adapter/dist/index.js')).href);
  const stack = await openStack(() => NOW, {masterKey: randomBytes(32)});
  const sourceId = 'codex-global';
  const controlToken = randomUUID();
  const skillDir = join(stack.dir,'codex-home','skills','audit');
  await mkdir(skillDir,{recursive:true});
  await writeFile(join(skillDir,'SKILL.md'),'---\nname: audit\ndescription: SQL\n---\nReview the query.\n');
  await writeFile(join(stack.dir,'codex-home','config.toml'),'model = "mock-student"\n');
  const adapter = await startRsiAdapter({bindings:[{driver:'codex',sourceId,projectId:'p1',agentId:'default_agent',
    codexHome:join(stack.dir,'codex-home'),controlToken,controlScopes:['control:read','project:preview']}],
    managed:true,port:0,host:'127.0.0.1',stateDir:join(stack.dir,'state'),backgroundCapture:false,
    isolation:{docker:false,bubblewrap:false,backend:null}});
  try {
    const token = await admin(stack.app,'/admin/v1/console-tokens',{method:'POST',body:JSON.stringify({project_id:'p1',name:'test'})});
    const {secret}=await token.json() as {secret:string};
    expect((await admin(stack.app,'/admin/v1/sources',{method:'POST',body:JSON.stringify({
      source_id:sourceId,harness_type:'codex',agent_id:'default_agent',project_id:'p1',
      connection_modes:['pull'],endpoint_url:adapter.url,control_token:controlToken,
    })})).status).toBe(201);
    const call = async (path:string,body:unknown={}) => {
      const res = await stack.app.request(`/console/v1/${path}`,{method:'POST',
        headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},body:JSON.stringify(body)});
      const json = await res.json() as any;
      expect(res.status,JSON.stringify(json)).toBeLessThan(300);
      return json;
    };
    const [found] = (await call(`sources/${sourceId}/targets/preview`)).targets;
    expect(found).toMatchObject({target_id:'skill:audit',scope:'default'});
    await call(`sources/${sourceId}/targets/import`,{target_id:found.target_id,scope:found.scope,version:found.version});
    await call('benchmarks/import',{format:'official',benchmark_id:'bench',files:[
      {rel_path:'benchmark_config.toml',content:'id = "bench"\ntitle = "Bench"\nstatus = "published"\nruns = 2\n'},
      {rel_path:'CASE-001-a/statement/README.md',content:'Task A\n'},
      {rel_path:'CASE-002-b/statement/README.md',content:'Task B\n'},
    ]});
    const {experiment} = await call('verifications',{verification_mode:'evolve',source_id:sourceId,benchmark_id:'bench',
      canvas_id:'desktop',execution:'external',algorithm:'skillopt',train_runs_per_case:1,
      target_id:found.target_id,scope:found.scope,skill_name:'audit',eval_environment:'target_harness'});
    const plan = await call(`experiments/${experiment.exp_id}/rounds/1/plan`);
    // The UI compares this pair with the scanned version and refuses to start when they differ.
    expect(`${plan.target.version.digest}:${plan.target.version.generation}`).toBe(found.version);
  } finally {
    await adapter.close();
    await stack.close();
  }
});
