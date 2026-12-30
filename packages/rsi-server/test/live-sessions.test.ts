import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { AdapterClient } from '../src/client/adapter-client.js';
import { listLiveSessions, previewSession, supportsPreview } from '../src/client/live-sessions.js';
import { admin, NOW, openStack, recordsOf, sealedHeader, snapshotPush, source } from './helpers.js';

it('requires explicit local, authenticated and matching discovery for mixed Codex sources', async () => {
  const binding = source('a', 'p1', {
    endpointUrl: 'http://127.0.0.1:7374', connectionModes: ['push', 'pull'], controlTokenEnc: 'test',
  });
  const info = {
    source_id: 'a', harness_type: 'codex', connection_modes: ['pull', 'push'],
    capabilities: { traces: { list: true, pull: true } },
  };
  const getInfo = vi.fn();
  const client = { getInfo } as unknown as AdapterClient;
  await expect(supportsPreview(client, { ...binding, controlTokenEnc: null })).resolves.toBe(false);
  await expect(supportsPreview(client, { ...binding, endpointUrl: 'http://example.org:7374' })).resolves.toBe(false);
  expect(getInfo).not.toHaveBeenCalled();
  getInfo.mockResolvedValueOnce(info);
  await expect(supportsPreview(client, binding)).resolves.toBe(false);
  getInfo.mockResolvedValueOnce({ ...info, extensions: { workbench_preview: true } });
  await expect(supportsPreview(client, binding)).resolves.toBe(false);
  getInfo.mockResolvedValueOnce({ ...info, extensions: {
    workbench_preview: true, binding: { project_id: 'p1', agent_id: 'another' },
  } });
  await expect(supportsPreview(client, binding)).rejects.toMatchObject({ code: 'source_unavailable' });
});

it('scans only the selected Codex binding, keeps saved revisions offline and detects a racing push', async () => {
  const homes: Record<string, string[]> = { a: [], b: ['other'] };
  const info = (id: string) => ({
    source_id: id, harness_type: 'codex', connection_modes: ['push', 'pull'],
    capabilities: { traces: { list: true, pull: true } },
    extensions: { workbench_preview: true, binding: { project_id: 'p1', agent_id: 'agent' } },
  });
  const getInfo = vi.fn(async ({ sourceId }) => info(sourceId));
  const listTraces = vi.fn(async ({ sourceId }, { page, page_size, agent_id }) => {
    expect(agent_id).toBe('agent');
    const ids = homes[sourceId]!;
    return {
      sessions: ids.slice((page - 1) * page_size, page * page_size).map(session_id =>
        ({ session_id, source_id: sourceId, harness_type: 'codex' })),
      has_more: page * page_size < ids.length,
    };
  });
  const previewTrace = vi.fn(async ({ sourceId }, session_id: string) =>
    snapshotPush(recordsOf('original'), { source_id: sourceId, session_id }));
  const stack = await openStack(() => NOW, {
    masterKey: randomBytes(32), adapterClient: { getInfo, listTraces, previewTrace } as unknown as AdapterClient,
  });
  try {
    const binding = (id: string) => source(id, 'p1', {
      endpointUrl: 'http://127.0.0.1:7374', agentId: 'agent', connectionModes: ['push', 'pull'], controlTokenEnc: 'test',
    });
    for (const id of Object.keys(homes)) stack.repo.upsertSource(binding(id));
    const res = await admin(stack.app, '/admin/v1/console-tokens', {
      method: 'POST', body: JSON.stringify({
        project_id: 'p1', agent_id: 'agent', name: 'runner', scopes: ['experiment:read', 'experiment:run'],
      }),
    });
    const { secret } = await res.json() as { secret: string };
    const request = (path: string, body?: object) => stack.app.request('/console/v1/' + path, {
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const read = async (path: string) => (await request(path)).json();
    const save = () => request('sessions/materialize', { source_id: 'a', session_ids: ['one', 'one'] });
    const list = 'sessions?source_id=a';

    stack.repo.upsertSource({ ...binding('private'), agentId: 'another' });
    expect((await request('sessions?source_id=private')).status).toBe(403);
    expect(getInfo).not.toHaveBeenCalled();
    expect(await read('sources/a/health')).toMatchObject({ session_scan: { live: true } });
    expect(await read(list)).toMatchObject({ mode: 'live', sessions: [], total: 0 });
    homes.a!.push('one', 'two', 'three');
    const page = await read(list + '&limit=2&offset=0');
    expect(page).toMatchObject({ mode: 'live', has_more: true, sessions: [{ session_id: 'one', on_demand: true }, { session_id: 'two' }] });
    expect(page).not.toHaveProperty('total');
    expect(await read(list + '&offset=50')).not.toHaveProperty('total');
    expect(await read(list + '&limit=2&offset=1')).toMatchObject({ has_more: false, total: 3, sessions: [{ session_id: 'two' }, { session_id: 'three' }] });
    expect(await read('sessions?source_id=b')).toMatchObject({ mode: 'live', sessions: [{ session_id: 'other' }] });
    expect(previewTrace).not.toHaveBeenCalled();

    expect(await read('sessions/a/one')).toHaveProperty('session.preview_digest');
    expect(await read(list + '&stored=1')).toMatchObject({ mode: 'stored', total: 0, sessions: [] });
    expect(await (await save()).json()).toMatchObject({ sessions: [{ session_id: 'one', stored_revision: 1 }] });
    expect(previewTrace).toHaveBeenCalledTimes(2);
    expect(await read('sessions/a/one')).toHaveProperty('session.content_sha256');

    previewTrace.mockImplementationOnce(async () => {
      await stack.ingest.ingestPush(binding('a'), snapshotPush(recordsOf('newer'), { source_id: 'a', session_id: 'one', revision: 2 }));
      return snapshotPush(recordsOf('stale'), { source_id: 'a', session_id: 'one' });
    });
    expect((await save()).status).toBe(409);

    listTraces.mockRejectedValueOnce(new Error('offline'));
    expect((await request(list)).status).toBe(502);
    getInfo.mockRejectedValue(new Error('offline'));
    expect(await read('sources/a/health')).toMatchObject({ ok: false, session_scan: { live: false, reason: 'source_unavailable' } });
    expect((await request(list)).status).toBe(502);
    getInfo.mockClear();
    expect(await read(list + '&stored=1')).toMatchObject({ mode: 'stored', total: 1, sessions: [{ session_id: 'one', stored_revision: 2 }] });
    expect(await read('sessions/a/one?revision=1')).toMatchObject({ records: recordsOf('original') });
    expect(await read('sessions?source_id=b&stored=1')).toMatchObject({ mode: 'stored', total: 0 });
    expect(getInfo).not.toHaveBeenCalled();
  } finally {
    await stack.close();
  }
});

it('lists metadata first and rejects changed, foreign or unsupported previews without using capture', async () => {
  const binding = source('src1', 'p1', { endpointUrl: 'http://127.0.0.1:7374', connectionModes: ['pull'], controlTokenEnc: 'test' });
  let text = 'initial', id = 'src1', enabled = true;
  const previewTrace = vi.fn(async () => ({snapshot: {...sealedHeader(text, {session_id:'one',source_id:id}), records:recordsOf(text)}}));
  const client = {
    getInfo: async () => ({source_id:'src1', extensions:{workbench_preview:enabled}}), previewTrace,
    listTraces: async () => ({sessions:[{session_id:'one',source_id:id,harness_type:'codex',secret:'hidden',workspace:'/private/home/example/'}],has_more:false}),
  } as unknown as AdapterClient;
  const list = await listLiveSessions(client,binding,30,0);
  expect(list.sessions[0]).not.toHaveProperty('secret');
  expect(list.sessions[0]).toHaveProperty('workspace_name','example');
  expect(JSON.stringify(list)).not.toContain('/private/home');
  expect(previewTrace).not.toHaveBeenCalled();
  const first = await previewSession(client,binding,'one');
  expect(first.records).toEqual(recordsOf(text));
  text = 'changed';
  await expect(previewSession(client,binding,'one', first.session.preview_digest)).rejects.toMatchObject({status:409});
  id = 'other';
  await expect(previewSession(client,binding,'one')).rejects.toMatchObject({status:502});
  await expect(listLiveSessions(client,binding,30,0)).rejects.toMatchObject({status:502});
  enabled = false;
  await expect(previewSession(client,binding,'one')).rejects.toMatchObject({status:409});
  expect(previewTrace).toHaveBeenCalledTimes(3);
});

it('passes title, active_skills, skill_evidence, and sanitized workspace_name on list and preview without writing unknown fields', async () => {
  const binding = source('src1', 'p1', { endpointUrl: 'http://127.0.0.1:7374', connectionModes: ['pull'], controlTokenEnc: 'test' });
  const evidence = [{ name: 'sql-audit', layer: 'used' as const, method: 'explicit_invocation' as const, confidence: 'deterministic' as const }];
  const previewTrace = vi.fn(async (_src, sessionId: string) => ({
    snapshot: {
      ...sealedHeader('hello', {
        session_id: sessionId,
        source_id: 'src1',
        title: sessionId === 'titled' ? '  Fix auth bug  ' : '   ',
        workspace: '/Users/alice/projects/demo-repo',
        ...(sessionId === 'titled' ? { active_skills: ['sql-audit'], skill_evidence: evidence } : {}),
      }),
      records: recordsOf('hello'),
    },
  }));
  const client = {
    getInfo: async () => ({ source_id: 'src1', extensions: { workbench_preview: true } }),
    previewTrace,
    listTraces: async () => ({
      sessions: [
        {
          session_id: 'titled',
          source_id: 'src1',
          harness_type: 'codex',
          title: '  Fix auth bug  ',
          workspace: '/Users/alice/projects/demo-repo',
          started_at: '2026-12-25T00:00:00.000Z',
          source_updated_at: '2026-12-25T00:01:00.000Z',
          status: 'completed',
          active_skills: ['sql-audit'],
          skill_evidence: evidence,
        },
        {
          session_id: 'untitled',
          source_id: 'src1',
          harness_type: 'codex',
          title: '   ',
          started_at: '2026-12-25T00:00:00.000Z',
          source_updated_at: '2026-12-25T00:01:00.000Z',
          status: 'idle',
        },
      ],
      has_more: false,
    }),
  } as unknown as AdapterClient;

  const listed = await listLiveSessions(client, binding, 20, 0);
  expect(previewTrace).not.toHaveBeenCalled();
  expect(listed.sessions[0]).toMatchObject({
    session_id: 'titled',
    title: 'Fix auth bug',
    workspace_name: 'demo-repo',
    active_skills: ['sql-audit'],
    skill_evidence: evidence,
    on_demand: true,
  });
  expect(listed.sessions[1]).not.toHaveProperty('title');
  expect(listed.sessions[1]).not.toHaveProperty('active_skills');
  expect(listed.sessions[1]).not.toHaveProperty('skill_evidence');
  expect(JSON.stringify(listed)).not.toContain('/Users/alice');

  const prevTitled = await previewSession(client, binding, 'titled');
  expect(prevTitled.session).toMatchObject({
    session_id: 'titled',
    title: 'Fix auth bug',
    workspace_name: 'demo-repo',
    active_skills: ['sql-audit'],
    skill_evidence: evidence,
  });
  expect(JSON.stringify(prevTitled.session)).not.toContain('/Users/alice');

  const prevUntitled = await previewSession(client, binding, 'untitled');
  expect(prevUntitled.session).not.toHaveProperty('title');
  expect(prevUntitled.session).not.toHaveProperty('active_skills');
});
