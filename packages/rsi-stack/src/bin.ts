import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { registerRsiStackCommands } from "./cli.js";

const program = new Command("uep-rsi")
  .description("Universal Evolution Protocol local RSI stack (L3 + L2)")
  .version(pkg.version);

registerRsiStackCommands(program);

await program.parseAsync(process.argv);