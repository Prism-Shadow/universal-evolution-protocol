import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { connectReviewedSources, localSourcePaths, readLocalLaunch, type LocalLaunch } from '../src/http/local-sources.js';
import { writeOwnerOnlyFile } from '../src/service/secure-file.js';

const revision = 'a'.repeat(64);
const confirm = {confirmed:true, revision};
it('carries source paths between launches without forwarding model credentials or executable settings', () => {
  const dir = join(tmpdir(),'profile');
  expect(localSourcePaths({PI_CODING_AGENT_DIR:dir, OPENCODE_DB:':memory:', PATH:'other', API_KEY:'fixture'}))
    .toEqual({PI_CODING_AGENT_DIR:dir, OPENCODE_DB:':memory:'});
});
function review(): LocalLaunch {
  return {
    projectId: 'local', agentId: 'one',
    discovery: {revision, sources: ['codex', 'pi'].map(driver => ({
      driver, name:driver, scope:'global', source_id:driver+'-local',
    }))},
    connect: vi.fn(async () => ({ok:true, connected_sources:['codex-local','pi-local']})),
  };
}

it('uses the exact list shown to the user and consumes a successful approval once', async () => {
  const launch = review();
  for (const body of [null, {}, {revision}, {...confirm, confirmed:false}, {...confirm, revision:'old'},
    {...confirm, driver:'codex'}]) {
    expect((await connectReviewedSources(launch, body)).status).not.toBe(200);
  }
  expect(launch.connect).not.toHaveBeenCalled();
  expect(await connectReviewedSources(launch, confirm)).toEqual({
    status:200, body:{ok:true, connected_sources:['codex-local','pi-local'], unavailable_sources:[]},
  });
  expect(launch.discovery.sources).toHaveLength(0);
  expect((await connectReviewedSources(launch, confirm)).status).toBe(409);
  expect(launch.connect).toHaveBeenCalledExactlyOnceWith(revision);
});

it('requests another review after a changed inventory, without automatically connecting the replacement', async () => {
  const launch = review();
  const changed = {revision:'b'.repeat(64), sources: launch.discovery.sources.slice(0,1)};
  launch.connect = vi.fn(async () => ({ok:false, code:'discovery_changed', discovery:changed}));
  expect(await connectReviewedSources(launch, confirm)).toMatchObject({
    status:409, body:{error:{code:'discovery_changed'}},
  });
  expect(launch.discovery).toEqual(changed);
  expect((await connectReviewedSources(launch, confirm)).status).toBe(409);
  expect(launch.connect).toHaveBeenCalledOnce();
});

it('reports partial results for only reviewed sources and keeps the retry explicit', async () => {
  const launch = review();
  launch.connect = vi.fn(async () => ({ok:true, connected_sources:['codex-local','unrelated']}));
  expect(await connectReviewedSources(launch, confirm)).toEqual({
    status:200, body:{ok:true, connected_sources:['codex-local'], unavailable_sources:['pi-local']},
  });
  expect(launch.discovery.sources).toHaveLength(2);
  expect(launch.connect).toHaveBeenCalledOnce();
  launch.connect = vi.fn(async () => { throw Error('private configuration'); });
  const failure = await connectReviewedSources(launch, confirm);
  expect(failure.status).toBe(409);
  expect(JSON.stringify(failure)).not.toContain('private configuration');
});

it('keeps the launch configuration on the local host, separate from public connection details', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uep-panel-'));
  onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
  const config = JSON.stringify({dir, cli:join(dir,'bin.js')});
  const id = 'd'.repeat(64);
  const origin = 'http://127.0.0.1:7373';
  const launch = review();
  writeOwnerOnlyFile(join(dir, 'workbench-launch-'+id+'.json'), JSON.stringify({
    ...launch, driver:'auto', l3Url:origin, l2Port:7374, handoffFile:join(dir,'workbench-handoff.json'),
    cwd:dir, discovery:{revision, sources:launch.discovery.sources.map(row => ({...row,configDir:dir}))},
  }));
  expect((await readLocalLaunch(id, origin, config)).discovery).toEqual(launch.discovery);
  await expect(readLocalLaunch(id, 'http://127.0.0.1:8000', config)).rejects.toThrow('Mismatched');
});
