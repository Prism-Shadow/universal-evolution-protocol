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
