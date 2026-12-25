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
