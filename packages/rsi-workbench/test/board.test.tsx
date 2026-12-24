import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Board } from '../src/board';
import { computeNodeContent, createCanvas } from '../src/canvasState';
import { NODE_ORDER } from '../src/canvasGeometry';

it('keeps the benchmark step visible when no bank exists', () => {
  const overview = { namespace: 'local', sources: [], benchmarks: [], experiments: [], targets: [], session: {} };
  expect(computeNodeContent(createCanvas(), overview, 'bench').action).toBe('新建题库');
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
