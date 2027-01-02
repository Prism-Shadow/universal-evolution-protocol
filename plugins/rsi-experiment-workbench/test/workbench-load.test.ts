import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

it("loads the installed workbench with only Penguin's injected plugin types and Node", async () => {
  // Penguin copies the workbench out of the npm package and supplies these
  // types under /plugin. The repository's devDependencies must not help here.
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsi-workbench-load-"));
  try {
    const source = path.resolve(import.meta.dirname, "../workbenches/rsi-experiment");
    for (const file of ["index.ts", "overview.ts", "projects.ts", "local-sources.ts", "package.json"]) {
      copyFileSync(path.join(source, file), path.join(dir, file));
    }
    const types = path.join(dir, ".harness/plugin.d.ts");
    mkdirSync(path.dirname(types));
    writeFileSync(types, `
      export interface WorkbenchRequest {
        method: string; path: string; query: Record<string, string>;
        headers: Record<string, string>; body: unknown; bytes?: Uint8Array;
      }
      export interface WorkbenchResponse {
        status?: number; headers?: Record<string, string>; body?: unknown;
        bytes?: Uint8Array; stream?: AsyncIterable<Uint8Array | string>;
      }
    `);
    const program = ts.createProgram([path.join(dir, "index.ts")], {
      strict: true,
      noEmitOnError: true,
      rootDir: dir,
      outDir: path.join(dir, ".build"),
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
      typeRoots: [path.resolve(import.meta.dirname, "../node_modules/@types")],
      types: ["node"],
      paths: { "@prismshadow/penguin-server/plugin": [types] },
    });
    const result = program.emit();
    const errors = result.diagnostics.map(
      (d) => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
    );
    expect(errors).toEqual([]);
    expect(result.emitSkipped).toBe(false);
    const entry = pathToFileURL(path.join(dir, ".build/index.js")).href;
    const { default: workbench } = await import(entry);
    expect(workbench.modules.Workbench.create).toBeTypeOf("function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
// This exercises an isolated TypeScript compile and import, including the host types.
}, 30_000);
