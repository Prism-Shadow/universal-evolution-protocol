import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ui = new URL('../workbenches/rsi-experiment/ui/', import.meta.url);
const project = new URL('../../../packages/rsi-server/workbench/', import.meta.url);
it('shares a tintable Fold icon across Penguin tiles and the workbench favicon', () => {
  const icon = readFileSync(new URL('icon.svg', ui), 'utf8');
  expect(icon).toBe(readFileSync(new URL('../icon.svg', import.meta.url), 'utf8'));
  // Penguin falls back to generic artwork when a monochrome icon sets a fixed paint.
  expect(icon).toContain('fill="currentColor"');
  expect(icon).not.toMatch(/#[a-f0-9]{3,8}\b/i);
});

it('declares the same icon for the installed app and the App Center', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', ui), 'utf8'));
  expect(manifest.penguin).toMatchObject({
    icon: 'ui/icon.svg',
    appCenter: { icon: 'ui/icon.svg' },
  });
});

it('locks both UI trees, including generated copies on a clean checkout', () => {
  const actual: Record<string, string> = {};
  for (const [prefix, root] of [['ui', ui], ['project', project]] as const) {
    for (const name of readdirSync(root)) {
      if (prefix === 'ui' && ['uep.js', 'uep.css'].includes(name)) continue;
      if (prefix === "ui" && ["desktop.js", "desktop.css"].includes(name)) {
        const expected = readFileSync(new URL("../../../packages/rsi-workbench/dist/" + name, import.meta.url));
        expect(readFileSync(new URL(name, root)).equals(expected), name).toBe(true);
        continue;
      }
      actual[`${prefix}/${name}`] = createHash('sha256').update(readFileSync(new URL(name, root))).digest('hex');
    }
  }
  expect(actual).toEqual(JSON.parse(readFileSync(fileURLToPath(new URL('./workbench.sha256.json', import.meta.url)), 'utf8')));
});
