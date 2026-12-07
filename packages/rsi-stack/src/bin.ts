import { Command } from "commander";
import { registerRsiStackCommands } from "./cli.js";

const program = new Command("uep-rsi")
  .description("Universal Evolution Protocol local RSI stack (L3 + L2)")
  .version("0.2.20");

registerRsiStackCommands(program);

await program.parseAsync(process.argv);