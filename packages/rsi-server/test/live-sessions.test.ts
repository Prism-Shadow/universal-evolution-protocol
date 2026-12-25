import { expect, it, vi } from 'vitest';
import type { AdapterClient } from '../src/client/adapter-client.js';
import { listLiveSessions, previewSession } from '../src/client/live-sessions.js';
import { recordsOf, sealedHeader, source } from './helpers.js';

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
