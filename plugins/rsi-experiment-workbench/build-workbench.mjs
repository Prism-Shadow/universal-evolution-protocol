import { copyFileSync, mkdirSync } from "node:fs";

// Keep both entry points on a single report and project UI implementation.
mkdirSync(new URL("./workbench", import.meta.url), { recursive: true });
for (const [name, dest] of [["index.html"], ["app.js", "uep.js"], ["style.css", "uep.css"]]) {
  const source = new URL("../../packages/rsi-server/workbench/" + name, import.meta.url);
  copyFileSync(source, new URL("./workbench/" + name, import.meta.url));
  if (!dest) continue;
  copyFileSync(
    source,
    new URL("./workbenches/rsi-experiment/ui/" + dest, import.meta.url),
  );
}
