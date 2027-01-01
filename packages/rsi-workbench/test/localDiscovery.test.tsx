import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Api, LocalDiscovery, Overview } from '../src/contract';
import { LocalSourceDialog, useLocalSources } from '../src/LocalSources';
import { localDiscovery, submitReview } from '../src/localDiscovery';

const globalSource = { source_id: 'global-1', driver: 'claude_code', name: 'Claude Code' };
const projectSource = { source_id: 'project-2', driver: 'codex', name: 'Codex CLI' };
const list: LocalDiscovery = {
  revision: 'a'.repeat(64),
  sources: [
    { ...globalSource, scope: 'global' },
    { ...projectSource, scope: 'project', workspace: '示例项目' },
  ],
};
const empty = { revision: list.revision, sources: [] };
const session = {
  source: 'local_handoff', host: 'penguin', connected: true, authorized: true,
  scopes: ['experiment:read', 'sources:manage'],
};
const overview: Overview = {
  namespace: 'home', local_discovery: list, session,
  sources: [], targets: [], experiments: [], benchmarks: [],
};
const review = { namespace: overview.namespace, list };
const success = { ok: true, connected_sources: ['global-1', 'project-2'], unavailable_sources: [] };
const connected = { ...overview, sources: [globalSource, projectSource], local_discovery: empty };

function render(input: Overview | null, host: 'browser' | 'penguin' = 'browser', paused = false) {
  const api = vi.fn();
  const refresh = vi.fn();
  function Harness() {
    const { dialog, banner, actions } = useLocalSources(api, host, input, refresh, paused);
    return <>{dialog}{banner}{actions}</>;
  }
  const html = renderToStaticMarkup(<Harness/>);
  expect(api).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  return html;
}

it('shows all pending global and project sources without connection, reading or draft selection', () => {
  const html = render(overview);
  expect(html.match(/data-testid="local-discovery-source"/g)).toHaveLength(2);
  expect(html).toMatch(/Claude Code.*全局.*Codex CLI.*示例项目.*项目/);
  expect(html).toContain('保存连接配置和凭据');
  expect(html).toContain('按需读取 Skill 和会话');
  expect(html).toContain('不会授权写回');
  expect(html).toContain('暂不连接');
  expect(html).toContain('确认连接全部');
  expect(html).not.toContain('选择项目目录');
  expect(html).not.toContain(list.revision);
  expect(overview.sources).toEqual([]);
});

it('does not offer local actions for a remote or restricted session or infer them from existing sources', () => {
  for (const change of [
    { source: 'saved' }, { source: 'env' }, { authorized: false }, { connected: false },
    { project_interface_only: true }, { scopes: ['experiment:read'] }, { scopes: ['sources:manage'] },
  ]) expect(render({ ...overview, session: { ...session, ...change } }, 'penguin')).toBe('');
  expect(render({ ...connected, local_discovery: undefined }, 'penguin')).toBe('');
  expect(render(null)).toBe('');
  expect(render(connected)).toBe('');
  expect(render(overview, 'browser', true)).not.toContain('<dialog');
});

it('makes the directory picker available only to a local Penguin host, even when there is no pending list', () => {
  expect(render(connected, 'penguin')).toContain('选择项目目录');
  expect(render(connected, 'penguin')).not.toContain('<dialog');
  expect(render({ ...connected, session: { ...session, host: 'browser' } }, 'penguin')).toBe('');
  expect(localDiscovery({ ...overview, local_discovery: { ...list, revision: '' } })).toBeUndefined();
});

it('points older local Penguin hosts to settings without granting a picker or a connection action', () => {
  const hint = '请到「设置 → 插件 → UEP工作台」选择本机项目。';
  const legacy = { ...overview, local_discovery: undefined,
    session: { ...session, local_discovery_notice: hint } };
  expect(render(legacy, 'penguin')).toContain(hint);
  expect(render(legacy, 'penguin')).not.toContain('<button');
  expect(render(legacy)).toBe('');
  expect(render({ ...legacy, session: { ...legacy.session, source: null } }, 'penguin')).toContain(hint);
  for (const change of [{ disconnected: true }, { source: 'saved' }, { source: 'env' }]) {
    expect(render({ ...legacy, session: { ...legacy.session, ...change } }, 'penguin')).toBe('');
  }
});

it('submits only an explicit confirmation and the reviewed revision, then refreshes once', async () => {
  const api = vi.fn().mockResolvedValue(success);
  const refresh = vi.fn().mockResolvedValue(connected);
  const result = await submitReview(api, refresh, review);
  expect(api.mock.calls).toEqual([['/sources/connect', { confirmed: true, revision: list.revision }]]);
  expect(refresh).toHaveBeenCalledExactlyOnceWith();
  expect(api).toHaveBeenCalledBefore(refresh);
  expect(result.list).toBeUndefined();
  expect(result.message).toContain('已连接 2 个');
  expect(connected.targets).toEqual([]);
  expect(connected.experiments).toEqual([]);
});

it('reports partial success against the refreshed list and marks each unavailable source without retrying', async () => {
  const api = vi.fn().mockResolvedValue({ ok: true, connected_sources: ['global-1'], unavailable_sources: ['project-2'] });
  const refresh = vi.fn().mockResolvedValue({ ...overview, sources: [globalSource] });
  const result = await submitReview(api, refresh, review);
  expect(result.message).toContain('已连接 1 个来源，1 个暂不可用');
  expect(result.unavailable).toEqual(['project-2']);
  const html = renderToStaticMarkup(<LocalSourceDialog list={result.list!} unavailable={result.unavailable}
    connected={[globalSource]} busy={false} refreshOnly={false} onSkip={vi.fn()} onSubmit={vi.fn()}/>);
  expect(html).toMatch(/Claude Code.*已登记，将重新核对.*Codex CLI.*暂不可用/);
  expect(api).toHaveBeenCalledOnce();
});

it('requires a new decision after a stale list and never sends a replacement revision on its own', async () => {
  const api = vi.fn().mockRejectedValue({ status: 409, code: 'discovery_changed' });
  const updated = { ...list, revision: 'b'.repeat(64), sources: list.sources.slice(1) };
  const refresh = vi.fn().mockResolvedValue({ ...overview, local_discovery: updated });
  const result = await submitReview(api, refresh, review);
  expect(result.message).toContain('清单已变化');
  expect(result.list).toEqual(updated);
  expect(api.mock.calls).toEqual([['/sources/connect', { confirmed: true, revision: list.revision }]]);
});

it('retries a failed refresh with a read only, without repeating a successful connection', async () => {
  const api = vi.fn().mockResolvedValue(success);
  const refresh = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(connected);
  const failed = await submitReview(api, refresh, review);
  expect(failed.refreshOnly).toBe(true);
  const html = renderToStaticMarkup(<LocalSourceDialog list={failed.list!} connected={[]} busy={false}
    refreshOnly={true} onSkip={vi.fn()} onSubmit={vi.fn()}/>);
  expect(html).toContain('刷新清单');
  expect(html).not.toContain('确认连接全部');
  expect((await submitReview(api, refresh, failed)).list).toBeUndefined();
  expect(api).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('allows a fresh decision on connection failure without showing the raw host error or reusing a changed namespace', async () => {
  const api = vi.fn().mockRejectedValue(Object.assign(new Error('fixture-private-details'), {status:409, code:'connection_failed'}));
  const refresh = vi.fn().mockResolvedValueOnce(overview).mockResolvedValueOnce({ ...overview, namespace: 'other' });
  const failed = await submitReview(api, refresh, review);
  expect(failed.message).toContain('请检查本机服务后重试');
  expect(failed.message).not.toContain('fixture-private-details');
  expect(failed.list).toEqual(list);
  expect(await submitReview(api, refresh, failed)).toEqual({ namespace: 'home' });
});

it('issues no calls for a missing or empty batch', async () => {
  const api = vi.fn() as Api;
  const refresh = vi.fn();
  await submitReview(api, refresh, { namespace: 'home' });
  await submitReview(api, refresh, { namespace: 'home', list: empty });
  expect(api).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
