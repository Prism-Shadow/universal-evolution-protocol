import { copyFileSync, mkdirSync } from 'node:fs';
import { build } from 'tsup';

const root = '../../plugins/rsi-experiment-workbench/workbenches/rsi-experiment';
const out = process.argv[2] || 'dist/browser';
mkdirSync(out, { recursive: true });
await build({ entry: { bridge: `${root}/index.ts` }, outDir: out, config: false, clean: false,
  format: ['esm'], target: 'node24', platform: 'node', splitting: false, dts: false });
for (const asset of ['desktop.js', 'desktop.css']) {
  copyFileSync(`../rsi-workbench/dist/${asset}`, `${out}/${asset}`);
}
for (const asset of ['index.html', 'icon.svg']) {
  copyFileSync(`${root}/ui/${asset}`, `${out}/${asset}`);
}
