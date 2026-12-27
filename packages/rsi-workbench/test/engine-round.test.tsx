import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/contract';
import Panel from '../src/Panel';
import EngineDashboard from '../src/engine-dashboard';
import { parseSession } from '../src/engine-metrics';

const experiment = { exp_id: 'exp', source_id: 's', name: '测试', status: 'paused', current_round: 3 };

it('keeps an engine instance for refresh and isolates it across round changes', () => {
  const props: PanelProps = {
    node: 'engine', canvasId: 'canvas', draft: {}, experiment, round: 3,
    overview: { namespace: 'ns', session: {}, sources: [], targets: [], benchmarks: [], experiments: [experiment] },
    api: vi.fn(), setDraft: vi.fn(), bind: vi.fn(), setRound: vi.fn(), open: vi.fn(), refresh: vi.fn(),
  };
  const current = Panel(props)?.key;
  expect(current).toBeTruthy();
  expect(Panel({ ...props, refreshKey: 2 })?.key).toBe(current);
  expect(Panel({ ...props, round: 1 })?.key).not.toBe(current);
});

it.each(['running', 'paused'])('prevents %s controls on historical or unrelated reports', status => {
  const dashboard = (round: number, exp_id = 'exp') => renderToStaticMarkup(
    <EngineDashboard
      api={vi.fn()} session={parseSession({ scopes: ['experiment:read', 'experiment:run'] })}
      experiment={{ ...experiment, status }}
      report={{ exp_id, round, status, runs_per_case: 2, completed: 0 }}
      events={[]} connectionState="idle" observeOnly={false} onSync={vi.fn()} onRefresh={vi.fn()}
    />,
  );
  const controls = />(暂停|继续验证|结束任务|确认结束)<\/button>/;
  expect(dashboard(3)).toMatch(controls);
  expect(dashboard(1)).not.toMatch(controls);
  expect(dashboard(3, 'other')).not.toMatch(controls);
});
