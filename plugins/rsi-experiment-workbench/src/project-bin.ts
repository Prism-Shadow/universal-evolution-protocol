import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { registerRsiStackCommands } from "@prismshadow/rsi-stack";
import pkg from "../package.json" with { type: "json" };

// Run in the user's shell so cwd and Codex profile never come from a web request.
const program = new Command("uep-rsi").version(pkg.version);
registerRsiStackCommands(program, {
  serverBin: fileURLToPath(new URL("./rsi-server-bin.js", import.meta.url)),
  adapterBin: fileURLToPath(new URL("./rsi-adapter-bin.js", import.meta.url)),
});
await program.parseAsync(process.argv);
