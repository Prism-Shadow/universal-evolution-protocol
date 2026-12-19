#!/bin/bash
set -euo pipefail
umask 077
mkdir -p "$CODEX_HOME"
cp /login "$CODEX_HOME/auth.json"
tar --warning=no-unknown-keyword -xf /input.tar
if [[ "$1" == solve ]]; then
  for dir in /deps/node_modules /deps/{packages,plugins}/*/node_modules; do
    cp -a "$dir" "${dir#/deps/}"
  done
  git update-index -q --refresh
  test -z "$(git status --porcelain)"
  base=$(git rev-parse HEAD)
  mapfile -t docs < <(git ls-files '*.md' '*.mdc' '*/agents/openai.yaml' '.cursorrules')
  touch /tmp/inotify
  # A control read proves that access monitoring actually worked, even in a text-free cell.
  inotifywait -m -e access -e open --format '%e %w%f' package.json "${docs[@]}" > /result/opens.log 2> /tmp/inotify &
  monitor=$!
  for _ in {1..100}; do
    grep -q 'Watches established' /tmp/inotify && break
    sleep 0.02
  done
  grep -q 'Watches established' /tmp/inotify
  cat package.json >/dev/null
fi
set +e
timeout --kill-after=10 "$2" codex exec --json --ignore-user-config --no-subagents \
  --skip-git-repo-check --model "$3" -c "model_reasoning_effort=$4" \
  -c approval_policy=never -c web_search=disabled --sandbox danger-full-access \
  -o /result/final.txt -
status=$?
set -e
if [[ "$1" == solve ]]; then
  kill "$monitor"
  wait "$monitor" || true
  grep -q '^ACCESS package.json$' /result/opens.log
  test "$(git rev-parse HEAD)" = "$base"
  git add -A
  git diff --cached --no-ext-diff --no-renames --binary "$base" > /result/candidate.patch
  git diff --cached --name-only -z "$base" > /result/paths
fi
node --input-type=module <<'JS'
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const home = process.env.CODEX_HOME;
const logs = globSync("sessions/**/*.jsonl", { cwd: home });
if (logs.length !== 1) throw new Error("Expected one fresh session");
const records = readFileSync(home + "/" + logs[0], "utf8").trim().split("\n").map(JSON.parse);
const contexts = records.filter(x => x.type === "turn_context").map(x => x.payload);
const messages = [];
const fields = new Set();
for (const {type, payload} of records) {
  if (type !== "response_item") continue;
  if (payload.role === "assistant" || payload.type === "function_call") break;
  if (["system","developer","user"].includes(payload.role)) {
    for (const key of Object.keys(payload)) fields.add(key);
    const content = payload.content ?? payload.text ?? payload.message;
    if (typeof content === "string") messages.push(content);
    else if (Array.isArray(content)) messages.push(content.map(x => x.text || "").join("\n"));
  }
}
const prompt = messages.join("\n");
const docs = globSync(["**/*.md", "**/*.mdc", "**/agents/openai.yaml"], {exclude:["**/node_modules/**",".git/**"]});
const hits = {};
for (const file of docs) {
  const text = readFileSync(file, "utf8").trim();
  const lines = text.split("\n").map(s=>s.trim()).filter(s=>s.length >= 64);
  const match = text.length > 0 && prompt.includes(text) ? "body" :
    lines.some(s=>prompt.includes(s)) ? "excerpt" : prompt.includes(file) ? "path" : null;
  if (match) hits[file] = match;
}
writeFileSync("/result/prompt.json", JSON.stringify({
  messages: messages.length, bytes: Buffer.byteLength(prompt), hits, fields: [...fields],
  digest: createHash("sha256").update(prompt).digest("hex"),
  models: [...new Set(contexts.map(c => c.model))],
  efforts: [...new Set(contexts.map(c => c.effort ?? c.reasoning_effort ?? c.collaboration_mode?.settings?.reasoning_effort))],
}));
JS
exit "$status"
