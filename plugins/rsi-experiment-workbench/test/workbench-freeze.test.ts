import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ui = new URL('../workbenches/rsi-experiment/ui/', import.meta.url);
const project = new URL('../../../packages/rsi-server/workbench/', import.meta.url);
it('uses the same Fold icon for the plugin and the workbench favicon', () => {
  expect(readFileSync(new URL('icon.svg', ui), 'utf8')).toBe(
    readFileSync(new URL('../icon.svg', import.meta.url), 'utf8'),
  );
});

it('locks both UI trees, including generated copies on a clean checkout', () => {
  const actual: Record<string, string> = {};
  for (const [prefix, root] of [['ui', ui], ['project', project]] as const) {
    for (const name of readdirSync(root)) {
      if (prefix === 'ui' && ['uep.js', 'uep.css'].includes(name)) continue;
      if (prefix === "ui" && ["desktop.js", "desktop.css"].includes(name)) {
        expect(readFileSync(new URL(name, root))).toEqual(readFileSync(new URL("../../../packages/rsi-workbench/dist/" + name, import.meta.url)));
        continue;
      }
      actual[`${prefix}/${name}`] = createHash('sha256').update(readFileSync(new URL(name, root))).digest('hex');
    }
  }
  expect(actual).toEqual(JSON.parse(readFileSync(fileURLToPath(new URL('./workbench.sha256.json', import.meta.url)), 'utf8')));
});
