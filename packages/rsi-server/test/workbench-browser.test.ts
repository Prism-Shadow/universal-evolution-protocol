import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { expect, it, vi, onTestFinished } from 'vitest';
import { mountBrowser } from '../src/http/browser.js';

it('requires one-time loopback authorization, excludes the host widget and isolates selections', async () => {
  // Other server tests rebuild and clean dist in parallel.
  const dir = mkdtempSync(join(tmpdir(), 'uep-browser-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, ['build-browser.mjs', dir]);
  const app = new Hono();
  const origin = 'http://127.0.0.1:7373', host = '127.0.0.1:7373';
  let ms = Date.now(), enabled = true;
  const lease = vi.fn();
  mountBrowser(app, { origin, valid: token => enabled && token === 'secret', lease, now: () => new Date(ms) }, pathToFileURL(dir + '/'));
  const probe = await app.request(origin + '/workbench/', { method: 'HEAD', headers: { host } });
  expect(probe.headers.get('x-uep-desktop-sha256')).toBe(createHash('sha256').update(readFileSync(join(dir, 'desktop.js'))).digest('hex'));
  expect(probe.headers.has('set-cookie')).toBe(false);
  expect(lease).not.toHaveBeenCalled();
  const post = async (path: string, headers: Record<string, string>, body = {}) => app.request(origin + path, {
    method: 'POST', headers: { host, origin, ...headers }, body: JSON.stringify(body),
  });
  expect((await post('/workbench/ticket', {})).status).toBe(403);
  const issue = () => post('/workbench/ticket', { authorization: 'Bearer secret' }).then(r => r.json() as Promise<{ticket: string}>);
  const redeem = (ticket: string) => post('/workbench/redeem', { 'x-uep-ticket': ticket });
  const stale = await issue();
  ms += 91_000;
  expect((await redeem(stale.ticket)).status).toBe(403);
  const { ticket } = await issue();
  const access = await redeem(ticket);
  expect((await redeem(ticket)).status).toBe(403);
  const cookie = access.headers.get('set-cookie')!.split(';')[0]!;
  const root = `/workbench/${(await access.json() as { page: string }).page}/`;
  const get = (path: string) => app.request(origin + root + path, { headers: { host, cookie } });
  const index = await get('');
  expect(index.status).toBe(200);
  const html = await index.text();
  expect(html).not.toContain('id="assistant"');
  expect(html).not.toContain('agent.js');
  expect(html).not.toContain('open-browser');
  expect(html).toContain('./desktop.js');
  expect(html).toContain('./desktop.css');
  expect((await get('app.js')).status).toBe(404);
  for (const [, file] of html.matchAll(/(?:src|href)="\.\/([\w.-]+)"/g)) expect((await get(file!)).status, file).toBe(200);
  expect((await get('bridge.js')).status).toBe(404);
  expect((await get('agent.js')).status).toBe(404);
  const api = 'api/main/workbench/';
  const path = root + api + 'selection';
  expect((await post(path, {})).status).toBe(401);
  expect((await post(path, { cookie, origin: 'https://example.org' })).status).toBe(403);
  expect((await post(path, { cookie, host: 'example.org' })).status).toBe(403);
  const select = (id: string, body: object) => post(path, { cookie, 'x-uep-client': id }, body).then(r => r.json());
  await select('client-1', {selected_source_id: 'alpha'});
  await select('client-2', {selected_source_id: 'beta'});
  expect(await select('client-1', {})).toEqual({ok:true, selection:{selected_source_id:'alpha'}});
  expect((await post(root + api + 'stack/open-browser', { cookie })).status).toBe(403);
  expect((await post(root + api + 'sources/connect', { cookie }, { confirmed: true, revision: 'a'.repeat(64) })).status).toBe(403);
  expect((await post(root + api + 'assistant/send', { cookie })).status).toBe(403);
  expect((await post(root + api + 'connection/save', { cookie })).status).toBe(403);
  expect((await post(root + api + 'stack/heartbeat', {cookie}, {clientId:'client-1'})).status).toBe(200);
  expect(lease).toHaveBeenCalledWith(expect.stringContaining('client-1'), false);
  enabled = false;
  expect((await get(api + 'state')).status).toBe(401);
  enabled = true;
  ms += 3600_001;
  expect((await get(api + 'state')).status).toBe(401);
});

it('keeps a one-time ticket when redeem cannot create a session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uep-browser-cap-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, ['build-browser.mjs', dir]);
  const app = new Hono();
  const origin = 'http://127.0.0.1:7373', host = '127.0.0.1:7373';
  mountBrowser(app, { origin, valid: token => token === 'secret', now: () => new Date() }, pathToFileURL(dir + '/'));
  const post = async (path: string, headers: Record<string, string>) => app.request(origin + path, {
    method: 'POST', headers: { host, origin, ...headers },
  });
  const issue = () => post('/workbench/ticket', { authorization: 'Bearer secret' }).then(r => r.json() as Promise<{ticket: string}>);
  const redeem = (ticket: string) => post('/workbench/redeem', { 'x-uep-ticket': ticket });
  for (let i = 0; i < 64; i++) {
    const { ticket } = await issue();
    expect((await redeem(ticket)).status).toBe(200);
  }
  const extra = await issue();
  expect((await redeem(extra.ticket)).status).toBe(429);
  expect((await redeem(extra.ticket)).status).toBe(429);
});
