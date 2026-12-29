import { expect, it, vi } from 'vitest';
import type { ConsoleAuthContext } from '../src/http/console-auth.js';
import type { ConsoleDeps } from '../src/http/console-routes.js';
import { projectRound } from '../src/project/console-round.js';
import { projectOperation } from '../src/project/operations.js';
import { source } from './helpers.js';

vi.mock('../src/project/operations.js', () => ({ projectOperation: vi.fn() }));

it('does not trust Console directory, budget or evidence overrides when previewing a saved plan', async () => {
  const operation = vi.mocked(projectOperation);
  const project = { id: 'v1', cwd: 'child', range: 'tree', limit: 12, target: {scope:'scope',target_id:'skill:report'},
    excerpts: [{session_id:'s',turn:1,digest:'digest',text:'should not be forwarded'}] };
  const exp = { projectId:'p1',sourceId:'src1',agentId:null,currentRound:1,runsPerCase:3,state:{project} };
  const deps = { repo:{getExperiment:()=>exp,getSource:()=>source()},projectRuntime:{} } as unknown as ConsoleDeps;
  const auth = { projectId:'p1',agentId:null,scopes:['experiment:run','project:preview','project:run'] } as unknown as ConsoleAuthContext;
  const confirm = {plan_id:'v1',max_trials:12,cwd:'elsewhere',excerpts:[]};
  await expect(projectRound(deps,{...auth,scopes:['experiment:run']},'exp',1,confirm)).rejects.toMatchObject({status:403});
  expect(operation).not.toHaveBeenCalled();
  const preview = {plan_id:'v1',max_trials:12,can_start:false,excerpts:project.excerpts};
  operation.mockResolvedValueOnce({...preview,plan_id:'other'});
  await expect(projectRound(deps,auth,'exp',1,confirm)).rejects.toMatchObject({status:409});
  operation.mockResolvedValueOnce({...preview,max_trials:20});
  await expect(projectRound(deps,auth,'exp',1,confirm)).rejects.toMatchObject({status:409});
  operation.mockResolvedValueOnce(preview);
  expect(await projectRound(deps,auth,'exp',1,confirm)).not.toHaveProperty('excerpts');
  expect(operation).toHaveBeenLastCalledWith(expect.objectContaining({query:{cwd:'child',range:'tree'}}), 'plan',
    expect.objectContaining({runs_per_case:3,excerpts:[{session_id:'s',turn:1,digest:'digest'}]}));
});
