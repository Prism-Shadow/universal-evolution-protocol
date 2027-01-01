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

function render(items: SessionItem[], selectedSessions: SessionItem[], selectedSource = source, explicit = false) {
  const connector = explicit ? {sourceId:selectedSource.source_id,driver:selectedSource.driver} : undefined;
  return renderToStaticMarkup(
    <SessionLibrary
      host="browser" api={vi.fn() as unknown as Api} canvasId="c1" node="sessions"
      overview={{ namespace: 'local', sources: [selectedSource], targets: [], benchmarks: [], experiments: [], session: {} }}
      draft={{ source:selectedSource, connector, sessionIndex: { items, next: null }, selectedSessions }}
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

it('labels Codex CLI trace consent without offering Penguin dispatch', () => {
  const codex = {...source, name:'Demo project'};
  const html = render(rows.slice(0,1), [], codex, true);
  expect(html).toContain('Codex CLI · Demo project · codex-local');
  expect(html).toContain('预览后确认快照和用途');
  expect(html).toContain('确认使用所选记录');
  expect(html).toContain('整条会话用作训练证据');
  expect(html).not.toContain('Penguin');
  expect(html).not.toMatch(/复用|>已导入<|>来源会话</);
  const empty = render([], [], codex, true);
  expect(empty).toContain('重新扫描');
  expect(empty).toContain('取消');
  expect(empty).not.toContain('确认使用所选记录');
  expect(render(rows.slice(0,1), [], codex)).not.toContain('Penguin');
});

it('retains Penguin extraction in its original picker and its source label in explicit consent', () => {
  const penguin = {source_id:'penguin-local',name:'Demo project',driver:'penguin'};
  const items = [{source_id:penguin.source_id,session_id:'demo',title:'Demo'}];
  const original = render(items,items,penguin);
  expect(original).toContain('>让Penguin提取题目</button>');
  expect(original).toContain('改进目标（选填）');
  const consent = render(items,[],penguin,true);
  expect(consent).toContain('Penguin · Demo project · penguin-local');
  expect(consent).toContain('确认使用所选记录');
  expect(consent).not.toContain('Codex');
});
