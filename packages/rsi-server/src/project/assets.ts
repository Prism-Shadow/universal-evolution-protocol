import { readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync } from "node:fs";

export function projectAssets(app: Hono) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Source modules live in src/project. Both bundled entry points live in dist.
  const root = path.join(here, existsSync(path.join(here, "../workbench")) ? ".." : "../..", "workbench");
  for (const [url, file, type] of [
    ["/workbench", "index.html", "text/html"],
    ["/workbench/app.js", "app.js", "text/javascript"],
    ["/workbench/style.css", "style.css", "text/css"],
  ] as const) {
    app.get(url, async c => {
      c.header("Content-Security-Policy", "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Cache-Control", "no-store");
      return c.body(await readFile(path.join(root, file), "utf8"), 200, { "Content-Type": type + "; charset=utf-8" });
    });
  }
}
