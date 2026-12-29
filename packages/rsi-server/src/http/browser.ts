import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getCookie, setCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import type { Hono } from 'hono';
import { bearerToken } from './gate.js';

interface Bridge {
  handle(request: { method: string; path: string; query: Record<string, string>; headers: Record<string, string>;
    body: unknown }): Promise<{ status: number; body?: unknown; stream?: AsyncGenerator<Uint8Array>; headers?: Record<string,string> }>;
}
interface Options {
  origin: string;
  valid: (token: string) => boolean;
  canConnect?: (token: string, projectId: string, agentId: string | null) => boolean;
  lease?: (client: string, release: boolean) => void;
  now: () => Date;
}
const bundle = new URL(import.meta.url.endsWith('.ts') ? '../../dist/browser/' : './browser/', import.meta.url);
const secret = () => randomBytes(32).toString('hex');
const types: Record<string, string> = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', html: 'text/html' };
const assets = new Set(['index.html', 'icon.svg', 'desktop.css', 'desktop.js']);

export function mountBrowser(app: Hono, opts: Options, root = bundle) {
  const { origin, now } = opts;
  const panel = process.env.RSI_PANEL_CODEX ? JSON.parse(process.env.RSI_PANEL_CODEX) as {
    cli: string; source_id: string; project_id: string; agent_id: string | null; codex_home: string;
    l2Port: number; l3Port: number; l3DataDir: string; l2StateDir: string; handoff: string;
  } : null;
  let connecting: Promise<unknown> | undefined;
  const host = new URL(origin).host;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Expected loopback workbench origin');
  const prune = () => {
    const at = now().getTime();
    for (const map of [tickets, sessions]) for (const [key, grant] of map) {
      if (grant.expires <= at) map.delete(key);
    }
  };
  const tickets = new Map<string, { token: string; expires: number; concurrency?: number }>();
  const sessions = new Map<string, { token: string; expires: number; key: string; bridge: Bridge }>();
  app.use('/workbench/*', async (c, next) => {
    const from = c.req.header('origin');
    if (c.req.header('host') !== host || (from && from !== origin)) return c.body(null, 403);
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    prune();
    await next();
  });
  app.get('/workbench', c => c.redirect('/workbench/'));
  app.post('/workbench/ticket', c => {
    const token = bearerToken(c.req.header('authorization'));
    if (!token || !opts.valid(token)) return c.body(null, 403);
    if (tickets.size >= 128) return c.body(null, 429);
    const value = c.req.header('x-uep-concurrency');
    const concurrency = value === undefined ? undefined : Number(value);
    if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)) return c.body(null, 400);
    const ticket = secret();
    tickets.set(ticket, { token, concurrency, expires: now().getTime() + 90_000 });
    return c.json({ ticket });
  });
  // Identify the desktop that was present at startup without issuing a browser ticket.
  const desktopHash = readFile(new URL('desktop.js', root))
    .then(bytes => createHash('sha256').update(bytes).digest('hex')).catch(() => undefined);
  app.get('/workbench/', async c => {
    const hash = await desktopHash;
    if (hash) c.header('X-UEP-Desktop-SHA256', hash);
    return c.html('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>UEP 工作台</title><link rel="icon" href="data:,"><p>请从本机启动入口打开工作台。</p><script src="./launch.js"></script></html>');
  });
  app.get('/workbench/launch.js', c => c.body(`const ticket = location.hash.slice(1);
    history.replaceState(null, '', location.pathname);
    if (/^[a-f0-9]{64}$/.test(ticket)) fetch('./redeem', {method:'POST', headers:{'x-uep-ticket': ticket}})
      .then(async r => { if (r.ok) location.replace('./' + (await r.json()).page + '/'); });`, 200, {'Content-Type':'text/javascript'}));
  app.post('/workbench/redeem', async c => {
    const ticket = c.req.header('x-uep-ticket') ?? '';
    const grant = tickets.get(ticket);
    if (c.req.header('origin') !== origin || !grant || !opts.valid(grant.token)) return c.body(null, 403);
    if (sessions.size >= 64) return c.body(null, 429);
    const page = secret(), key = secret();
    const plugin = (await import(new URL('bridge.js', root).href)).default;
    const bridge: Bridge = plugin.modules.Workbench.create({ use: { host: {
      dataPaths: () => ({ stateDir: '' }), concurrency: grant.concurrency, localConsole: { l3_url: origin, console_token: grant.token },
    } } }).api.main;
    tickets.delete(ticket);
    sessions.set(page, { token: grant.token, expires: now().getTime() + 3600_000, key, bridge });
    setCookie(c, 'uep', key, { path: `/workbench/${page}/`, httpOnly: true, sameSite: 'Strict', maxAge: 3600 });
    return c.json({ page });
  });
  app.use('/workbench/:page/*', async (c, next) => {
    const session = sessions.get(c.req.param('page')!);
    if (!session || getCookie(c, 'uep') !== session.key || !opts.valid(session.token)) return c.body(null, 401);
    if (c.req.method !== 'GET' && c.req.header('origin') !== origin) return c.body(null, 403);
    await next();
  });
  app.get('/workbench/:page/', async c => c.html(await readFile(new URL('index.html', root), 'utf8')));
  app.get('/workbench/:page/:asset', async c => {
    const file = c.req.param('asset') || 'index.html';
    if (!assets.has(file)) return c.notFound();
    const type = types[file.split('.').pop()!]!;
    return c.body(await readFile(new URL(file, root)), 200, { 'Content-Type': type + '; charset=utf-8' });
  });
  app.all('/workbench/:page/api/main/workbench/*', bodyLimit({ maxSize: 16 * 1024 * 1024 }), async c => {
    const page = c.req.param('page')!;
    const session = sessions.get(page);
    if (!session || !opts.valid(session.token)) return c.body(null, 401);
    const route = c.req.path.slice(`/workbench/${page}/api/main/workbench`.length);
    let body: unknown = null;
    if (c.req.method !== 'GET') {
      try { body = JSON.parse((await c.req.text()) || 'null'); } catch { return c.body(null, 400); }
    }
    const local = panel && opts.canConnect?.(session.token, panel.project_id, panel.agent_id) ? panel : null;
    if (local && route === `/sources/${encodeURIComponent(local.source_id)}/connect` && c.req.method === 'POST') {
      const args = [local.cli, 'up', '--no-install-hooks', '--driver', 'codex', '--project', local.project_id,
        '--source-id', local.source_id, '--codex-home', local.codex_home, '--l3-port', String(local.l3Port),
        '--l2-port', String(local.l2Port), '--l3-data-dir', local.l3DataDir, '--l2-state-dir', local.l2StateDir,
        '--handoff-file', local.handoff, ...(local.agent_id ? ['--agent', local.agent_id] : [])];
      try {
        connecting ??= promisify(execFile)(process.execPath, args, { timeout: 60_000 }).finally(() => { connecting = undefined; });
        await connecting;
        return c.json({ ok: true });
      } catch {
        return c.json({ error: { code: 'connection_failed', message: '连接未确认，请检查本机 Adapter 状态和端口。' } }, 409);
      }
    }
    const client = c.req.header('x-uep-client') ?? '';
    if (/^\/stack\/(heartbeat|release|up)$/.test(route) && c.req.method === 'POST') {
      const id = (body as { clientId?: string } | null)?.clientId;
      if (!id || !/^[\w-]{8,96}$/.test(id)) return c.body(null, 400);
      opts.lease?.(`${page.slice(0, 16)}-${id}`, route === '/stack/release');
      return c.json({ ok: true });
    }
    const res = await session.bridge.handle({ path: route, method: c.req.method, body, query: c.req.query(), headers: {
      'x-uep-client': /^[\w-]{8,96}$/.test(client) ? client : page,
      'x-uep-page': c.req.header('x-uep-page') ?? '', 'last-event-id': c.req.header('last-event-id') ?? '',
    } });
    if (local && route === '/canvas/overview' && res.status === 200) {
      const overview = res.body as { sources?: Array<Record<string, unknown>>; session?: { authorized?: boolean } };
      if (overview.session?.authorized && overview.sources && !overview.sources.some(s => s.source_id === local.source_id)) {
        const { source_id, project_id, agent_id, codex_home } = local;
        overview.sources.push({ source_id, project_id, agent_id, codex_home, driver: 'codex', name: 'Codex CLI', pending_connection: true });
      }
    }
    if (res.stream) {
      const events = res.stream;
      return new Response(new ReadableStream({ async pull(controller) {
        if (session.expires <= now().getTime() || !opts.valid(session.token)) {
          await events.return(undefined); controller.close(); return;
        }
        const event = await events.next();
        if (event.done) controller.close(); else controller.enqueue(event.value);
      }, async cancel() { await events.return(undefined); } }), { status: res.status, headers: res.headers });
    }
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } });
  });
}
