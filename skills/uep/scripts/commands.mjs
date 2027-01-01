import { parseArgs } from "node:util";

function command(args, options = {}, readOnly = false) {
  return { args, options: { "handoff-file": "PATH", ...options }, readOnly };
}

export const commands = {
  list: command([], {}, true),
  show: command(["EXP_ID"], {}, true),
  panel: { args: [], options: { "codex-home": "DIR" }, readOnly: false },
  "preview-bench": command(["GITHUB_URL"], {}, true),
  "penguin-teacher": { args: [], options: {}, readOnly: true },
  handoff: command(["HANDOFF_ID"], {
    action:["status","claim","inputs","report","recheck"], "report-file":"PATH",
    split:["train","test"], side:["baseline","candidate"], "candidate-id":"ID" }),
  "bind-source": command(["SOURCE_ID", "ENDPOINT_URL"], {
    driver: ["custom", "codex", "penguin", "claude_code", "opencode", "pi"], "credentials-file": "PATH",
  }),
  "import-session": command(["SOURCE_ID", "FILE"]),
  "import-bench": command(["BENCHMARK_ID", "PATH"]),
  create: command(["SOURCE_ID", "SKILL_NAME", "BENCHMARK_ID"], {
    algorithm: "NAME", runs: { min: 2, max: 50 }, concurrency: { min: 1, max: 32 }, "skill-dir": "DIR", "seed-session": "ID[,ID...]",
    "canvas-id": "ID", "train-runs": { min: 1, max: 50 },
    provider: "NAME", model: "ID", thinking: "LEVEL",
  }),
  plan: command(["EXP_ID", "ROUND"], { concurrency: { min: 1, max: 32 } }, true),
  report: command(["EXP_ID", "ROUND"], {}, true),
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
  if (action === "create") {
    if (!/^[\w.:-]{1,160}$/.test(parsed.values["canvas-id"] ?? "")) throw new Error("Specify --canvas-id ID.");
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(parsed.values.algorithm ?? "")) throw new Error("Specify --algorithm NAME.");
  }
  if (action === "handoff") {
    if (parsed.values.action === "report") {
      if (!parsed.values["report-file"]?.trim()) throw new Error("Specify --report-file PATH for --action report.");
    } else if ("report-file" in parsed.values) throw new Error("Use --report-file only with --action report.");
    const { split, side, "candidate-id": candidate } = parsed.values;
    if (split || side || candidate !== undefined) {
      if (parsed.values.action !== "inputs" || !split || !side) {
        throw new Error("Use --split and --side together with --action inputs.");
      }
      if (candidate !== undefined && (side !== "candidate" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(candidate))) {
        throw new Error("Use a valid --candidate-id only with --side candidate.");
      }
    }
  }
  return parsed;
}
