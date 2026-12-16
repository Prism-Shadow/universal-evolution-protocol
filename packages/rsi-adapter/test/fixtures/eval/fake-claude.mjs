#!/usr/bin/env node
/**
 * Stand-in for `claude -p --output-format json` in the Claude Code eval cell tests.
 * It checks that the cell home already holds the candidate skill and `.credentials.json`,
 * then prints the print-mode JSON object.
 *
 * argv: node fake-claude.mjs <work> <home>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const work = process.argv[2];
const home = process.argv[3];

await new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", () => undefined);
  rl.on("close", () => resolve(undefined));
});

function hasNeedle(rel, needle) {
  if (home === undefined || rel === undefined || rel === "") return false;
  const file = path.join(home, rel);
  if (!existsSync(file)) return false;
  if (needle === undefined || needle === "") return true;
  return readFileSync(file, "utf8").includes(needle);
}

const skillOk = hasNeedle(process.env.MOCK_CLAUDE_SKILL_REL, process.env.MOCK_CLAUDE_SKILL_NEEDLE);
const credOk = hasNeedle(process.env.MOCK_CLAUDE_CRED_REL, process.env.MOCK_CLAUDE_CRED_NEEDLE);
writeFileSync(path.join(work, "seen.txt"), `skill=${skillOk} cred=${credOk}\n`);

process.stdout.write(
  `${JSON.stringify({
    type: "result",
    session_id: process.env.MOCK_CLAUDE_SESSION ?? "ses_mock_claude",
    result: "mock claude answer",
  })}\n`,
);
process.exit(0);
