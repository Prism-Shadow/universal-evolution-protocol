import { cpSync, copyFileSync, mkdirSync } from "node:fs";

for (const asset of ["desktop.js", "desktop.css"]) {
  copyFileSync(new URL("../../packages/rsi-workbench/dist/" + asset, import.meta.url),
    new URL("./workbenches/rsi-experiment/ui/" + asset, import.meta.url));
}

// Dedicated project grants use a different protocol than the desktop bridge.
mkdirSync(new URL("./workbench", import.meta.url), { recursive: true });
for (const name of ["index.html", "app.js", "style.css"]) {
  copyFileSync(new URL("../../packages/rsi-server/workbench/" + name, import.meta.url),
    new URL("./workbench/" + name, import.meta.url));
}

cpSync(new URL('../../packages/rsi-server/dist/browser/', import.meta.url), new URL('./dist/browser/', import.meta.url), { recursive: true });
