import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Board } from '../src/board';
import { computeNodeContent, createCanvas } from '../src/canvasState';
import { NODE_ORDER } from '../src/canvasGeometry';

it('keeps the benchmark step visible when no bank exists', () => {
  const overview = { namespace: 'local', sources: [], benchmarks: [], experiments: [], targets: [], session: {} };
  expect(computeNodeContent(createCanvas(), overview, 'bench').action).toBe('新建题库');
});

it('shows the driver and whole Skill without exposing identifiers on the canvas', () => {
  const source = { source_id: 'local', name: 'codex:workspace:0123456789', driver: 'codex' };
  const target = { source_id: 'local', scope: 'default', target_id: 'skill:SQL', version: 'digest:1' };
  const overview = { namespace: 'local', sources: [source], benchmarks: [], experiments: [], targets: [target], session: {} };
  const canvas = createCanvas('SQL', { source, target });
  expect(computeNodeContent(canvas, overview, 'agent').title).toBe('Codex');
  expect(computeNodeContent(canvas, overview, 'skill')).toMatchObject({ title: 'SQL', detail: '整个 Skill' });
});

it('positions every action on the pointer-enabled node layer', () => {
  const overview = { namespace: 'local', sources: [], benchmarks: [], experiments: [], targets: [], session: {} };
  const html = renderToStaticMarkup(<Board canvas={createCanvas()} overview={overview}
    onCameraChange={() => {}} open={() => {}} quiet />);
  for (const id of NODE_ORDER) {
    const node = html.match(new RegExp(`<[^>]+data-node="${id}"[^>]*>`))?.[0];
    expect(node, id).toMatch(/class="node /);
    expect(node, id).toContain('left:');
  }
});
