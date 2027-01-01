import { builtinModules } from "node:module";
import { defineConfig } from "tsup";

const shared = {
  format: ["esm"] as const,
  target: "node24",
  platform: "node" as const,
  sourcemap: true,
  splitting: false,
  external: [/^node:/, ...builtinModules],
  noExternal: [/^@prismshadow\//, "hono", "@hono/node-server", "commander", "smol-toml"],
};

export default defineConfig([
  {
    ...shared,
    entry: { index: "src/index.ts" },
    clean: true,
  },
  {
    ...shared,
    entry: { "rsi-server-bin": "src/server-bin.ts" },
    clean: false,
    treeshake: false,
    esbuildOptions(options) {
      options.ignoreAnnotations = true;
    },
    banner: { js: "#!/usr/bin/env node" },
  },
  {
    ...shared,
    entry: { "uep-rsi": "src/project-bin.ts" },
    clean: false,
    // Bundled Commander uses CommonJS imports for Node builtins.
    banner: { js: '#!/usr/bin/env node\nimport { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' },
  },
  {
    ...shared,
    entry: { "rsi-adapter-bin": "src/adapter-bin.ts" },
    clean: false,
    treeshake: false,
    esbuildOptions(options) {
      options.ignoreAnnotations = true;
    },
    banner: { js: "#!/usr/bin/env node" },
  },
]);
