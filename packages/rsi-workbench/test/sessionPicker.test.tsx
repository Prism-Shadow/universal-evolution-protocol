import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Api, SessionItem } from '../src/contract';
import SessionLibrary from '../src/SessionLibrary';
import { formatSessionDate } from '../src/sessionTasks';

const source = { source_id: 'codex-local', driver: 'codex', name: 'Codex' };
const rows = Array.from({ length: 36 }, (_, index) => ({
  source_id: source.source_id, session_id: 'session-2026-12-' + String(index).padStart(8, '0'),
  workspace_name: 'orders', started_at: '2026-12-26T03:00:00Z',
}));

function render(items: SessionItem[], selectedSessions: SessionItem[]) {
  return renderToStaticMarkup(
    <SessionLibrary
      host="browser" api={vi.fn() as unknown as Api} canvasId="c1" node="sessions"
      overview={{ namespace: 'local', sources: [source], targets: [], benchmarks: [], experiments: [], session: {} }}
      draft={{ source, sessionIndex: { items, next: null }, selectedSessions }}
      setDraft={vi.fn()} bind={vi.fn()} round={1} setRound={vi.fn()} open={vi.fn()} refresh={vi.fn()}
    />,
  );
}

it('disambiguates untitled sessions with matching workspace and minute', () => {
  const html = render(rows.slice(0, 2), []);
  const fallback = 'orders · ' + formatSessionDate(rows[0]!);
  expect(html).toContain('<strong title="' + fallback + '">' + fallback + '</strong>');
  expect(html).toContain('>…00000000</small>');
  expect(html).toContain('>…00000001</small>');
  expect(html).not.toContain('>' + fallback + '</small>');
  expect(render([{ ...rows[0]!, title: 'Invoice' }], [])).toContain('>' + fallback + '</small>');
});

it('names the bulk action according to available space and keeps hidden selections visible', () => {
  expect(render(rows.slice(0, 2), [])).toContain('全选当前结果');
  expect(render(rows, [])).toContain('选择前 32 条');
  expect(render(rows, rows.slice(0, 30))).toContain('再选 2 条');
  expect(render(rows, rows.slice(0, 32))).toContain('取消当前结果的勾选');
  const hidden = render(rows.slice(32), rows.slice(0, 32));
  expect(hidden).toMatch(/<button[^>]*disabled=""[^>]*>已达选择上限<\/button>/);
  expect(hidden).toContain('32 条不在当前结果中');
  expect(render(rows.slice(0, 2), rows.slice(0, 2))).toContain('取消全选');
});
