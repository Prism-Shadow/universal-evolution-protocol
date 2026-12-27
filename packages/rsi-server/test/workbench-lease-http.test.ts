import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startRsiServer } from '../src/server.js';
import { ProjectLifetime } from '../src/project/lifecycle.js';

afterEach(() => { vi.useRealTimers(); });

it('protects managed leases and only releases the exact authenticated client', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'uep-lease-'));
  let now = Date.now();
  const server = await startRsiServer({ dataDir, port:0, managed:true, now:()=>new Date(now) });
  try {
    const call = (action:string, clientId:string, token?:string, origin?:string) => fetch(`${server.url}/stack/${action}`, {
      method:'POST', headers:{'content-type':'application/json',...(token ? { authorization:`Bearer ${token}` } : {}),
        ...(origin ? { origin } : {})},body:JSON.stringify({clientId}),
    });
    const token = server.adminToken;
    expect((await call('heartbeat','page')).status).toBe(401);
    expect((await call('heartbeat','page',token,'https://example.org')).status).toBe(403);
    for (const id of ['page','other-page']) expect((await call('heartbeat',id,token)).ok).toBe(true);
    expect(server.lifetime.activeLeaseCount()).toBe(2);
    await call('release','page',token);
    await call('release','page',token);
    expect(server.lifetime.activeLeaseCount()).toBe(1);
    now += 599_999;
    expect(server.lifetime.readyToExit()).toBe(false);
    now += 1;
    expect(server.lifetime.activeLeaseCount()).toBe(0);
    expect(server.lifetime.readyToExit()).toBe(false);
    now += 5000;
    expect(server.lifetime.readyToExit()).toBe(true);
  } finally { await server.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

it('mounts the standalone workbench when the server binds an ephemeral port', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'uep-port0-'));
  const server = await startRsiServer({ dataDir, port:0, managed:true });
  try {
    expect(server.port).toBeGreaterThan(0);
    expect((await fetch(`${server.url}/workbench/`)).status).toBe(200);
  } finally { await server.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

it('does not report a shared project stop that left the stack running', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'uep-stop-shared-'));
  const server = await startRsiServer({ dataDir, port:0, managed:true });
  try {
    const source = await fetch(`${server.url}/admin/v1/sources`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ source_id:'codex:demo:abcdef', project_id:'default_project', harness_type:'codex',
        connection_modes:['pull'], endpoint_url:'http://127.0.0.1:9/' }),
    });
    expect(source.ok).toBe(true);
    const minted = await fetch(`${server.url}/admin/v1/console-tokens`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ project_id:'default_project', name:'stop', scopes:['experiment:read','project:preview','project:run'] }),
    });
    const { secret } = await minted.json() as { secret: string };
    await fetch(`${server.url}/stack/heartbeat`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ clientId:'page-lease' }),
    });
    const stop = await fetch(`${server.url}/console/v1/project/stop`, {
      method:'POST', headers:{ authorization:`Bearer ${secret}`, 'content-type':'application/json' },
      body: JSON.stringify({ cwd:'/tmp', source_id:'codex:demo:abcdef' }),
    });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stopping:false });
    expect(server.lifetime.activeLeaseCount()).toBe(1);
    expect(server.lifetime.readyToExit()).toBe(false);
    expect((await fetch(`${server.url}/healthz`)).ok).toBe(true);
  } finally { await server.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

it('stops a dedicated project even while a managed lease is held', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const dataDir = mkdtempSync(join(tmpdir(),'uep-stop-dedicated-'));
  const projectId = 'tree_' + 'a'.repeat(32);
  const sourceId = 'codex-' + 'b'.repeat(24);
  const server = await startRsiServer({
    dataDir, port:0,
    localProject: { instance:'11111111-1111-1111-1111-111111111111', projectId, sourceId, name:'demo', idleMs:600000 },
  });
  try {
    const source = await fetch(`${server.url}/admin/v1/sources`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ source_id:sourceId, project_id:projectId, harness_type:'codex',
        connection_modes:['pull'], endpoint_url:'http://127.0.0.1:9/' }),
    });
    expect(source.ok).toBe(true);
    const minted = await fetch(`${server.url}/admin/v1/console-tokens`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ project_id:projectId, name:'stop', scopes:['experiment:read','project:preview','project:run'] }),
    });
    const { secret } = await minted.json() as { secret: string };
    const heartbeat = () => fetch(`${server.url}/stack/heartbeat`, {
      method:'POST', headers:{ authorization:`Bearer ${server.adminToken}`, 'content-type':'application/json' },
      body: JSON.stringify({ clientId:'page-lease' }),
    });
    expect((await heartbeat()).ok).toBe(true);
    expect(server.lifetime.activeLeaseCount()).toBe(1);
    const stop = await fetch(`${server.url}/console/v1/project/stop`, {
      method:'POST', headers:{ authorization:`Bearer ${secret}`, 'content-type':'application/json' },
      body: JSON.stringify({ cwd:'/tmp' }),
    });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stopping:true });
    expect(server.project?.readyToExit()).toBe(true);
    expect((await heartbeat()).status).toBe(409);
    expect(server.lifetime.activeLeaseCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(existsSync(join(dataDir, 'server.lock'))).toBe(false));
  } finally { await server.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

it('leaves the dedicated project lease intact when active work blocks a stop', () => {
  const project = new ProjectLifetime(
    { instance:'demo', projectId:'project', sourceId:'codex', name:'demo', idleMs:600000 },
    () => true, { runner:'local', provider:'custom', model_id:'demo', revision:'1' },
  );
  project.acquireLease('page');
  expect(() => project.requestStop()).toThrow(/active work/);
  expect(project.activeLeaseCount()).toBe(1);
  expect(project.readyToExit()).toBe(false);
});

it('keeps a managed stack alive when a lease arrives after the idle exit decision', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'uep-lease-race-'));
  let now = Date.now();
  let idle = 0;
  // Drive the watchdog explicitly so the HTTP roundtrip cannot race a wall-clock tick.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const server = await startRsiServer({
    dataDir, port:0, managed:{ idleMs:1000, leaseTtlMs:1000, releaseGraceMs:50 },
    now:()=>new Date(now), onIdle:()=>{ idle += 1; },
  });
  try {
    const token = server.adminToken;
    const call = (action:string, clientId:string) => fetch(`${server.url}/stack/${action}`, {
      method:'POST', headers:{ authorization:`Bearer ${token}`, 'content-type':'application/json' },
      body: JSON.stringify({ clientId }),
    });
    await call('heartbeat','page-one');
    await call('release','page-one');
    now += 60;
    expect(server.lifetime.readyToExit()).toBe(true);
    expect((await call('heartbeat','page-two')).ok).toBe(true);
    vi.advanceTimersByTime(250);
    expect(idle).toBe(0);
    expect(server.lifetime.activeLeaseCount()).toBe(1);
    expect((await fetch(`${server.url}/healthz`)).ok).toBe(true);
    await call('release','page-two');
    now += 60;
    vi.advanceTimersByTime(100);
    expect(idle).toBe(1);
  } finally { await server.close(); rmSync(dataDir,{recursive:true,force:true}); }
});
