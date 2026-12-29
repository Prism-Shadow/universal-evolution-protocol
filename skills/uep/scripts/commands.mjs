import { parseArgs } from "node:util";

function command(args, options = {}, readOnly = false) {
  return { args, options: { "handoff-file": "PATH", ...options }, readOnly };
}

export const commands = {
  list: command([], {}, true),
  show: command(["EXP_ID"], {}, true),
  panel: { args: [], options: { "codex-home": "DIR" }, readOnly: false },
  "preview-bench": command(["GITHUB_URL"], {}, true),
  handoff: command(["EXP_ID", "ROUND"], { "plan-id":"ID", "handoff-id":"ID",
    action:["status","claim","start","recheck","inputs","report"], "report-file":"PATH" }),
  "bind-source": command(["SOURCE_ID", "ENDPOINT_URL"], {
    driver: ["custom", "codex", "penguin", "claude_code", "opencode"], "credentials-file": "PATH",
  }),
  "import-session": command(["SOURCE_ID", "FILE"]),
  "import-bench": command(["BENCHMARK_ID", "PATH"]),
  create: command(["SOURCE_ID", "SKILL_NAME", "BENCHMARK_ID"], {
    algorithm: "NAME", runs: { min: 2, max: 50 }, concurrency: { min: 1, max: 32 }, "skill-dir": "DIR", "seed-session": "ID[,ID...]",
    verification: ["evolve", "observe", "comparison"],
    gate: ["score_strict", "pareto"], provider: "NAME", model: "ID", thinking: "LEVEL",
  }),
  plan: command(["EXP_ID", "ROUND"], { candidate: "SKILL.md", concurrency: { min: 1, max: 32 } }, true),
  verify: command(["EXP_ID", "ROUND"], { "plan-id": "ID", "max-trials": "N", candidate: "SKILL.md", concurrency: { min: 1, max: 32 } }),
  report: command(["EXP_ID", "ROUND"], {}, true),
  pause: command(["EXP_ID", "ROUND"]),
  resume: command(["EXP_ID", "ROUND"]),
  cancel: command(["EXP_ID", "ROUND"]),
  start: command(["EXP_ID", "ROUND"]),
  deploy: command(["EXP_ID", "ROUND"]),
};

const options = Object.fromEntries(Object.values(commands).flatMap((cmd) =>
  Object.keys(cmd.options).map((key) => [key, { type: "string" }])));

export function parseCommand(args) {
  const parsed = parseArgs({ args, allowPositionals: true, options });
  const [action, ...params] = parsed.positionals;
  if (!Object.hasOwn(commands, action)) throw new Error("Use --help to list UEP commands.");
  const spec = commands[action];
  if (params.length !== spec.args.length) throw new Error("Use " + [action, ...spec.args].join(" "));
  for (const [key, value] of Object.entries(parsed.values)) {
    if (!Object.hasOwn(spec.options, key)) throw new Error("Unexpected --" + key + " for " + action + ".");
    const rule = spec.options[key];
    if (Array.isArray(rule)) {
      if (!rule.includes(value)) throw new Error("Expected --" + key + " " + rule.join("|") + ".");
    } else if (typeof rule === "object") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < rule.min || n > rule.max) {
        throw new Error("Specify " + rule.min + " to " + rule.max + " " + key + " per case.");
      }
      parsed.values[key] = n;
    }
  }
  if (action === "handoff") {
    if (parsed.values.action === "report") {
      if (!parsed.values["report-file"]?.trim()) throw new Error("Specify --report-file PATH for --action report.");
    } else if ("report-file" in parsed.values) throw new Error("Use --report-file only with --action report.");
  }
  return parsed;
}
