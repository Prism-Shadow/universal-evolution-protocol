# CASE-004 — Deduplicate CLI flags helper

`workspace/flags.ts` contains copy-pasted logic for normalizing hyphenated flag names.

Refactor `workspace/flags.ts` to:

1. Extract a single internal helper used by both exported functions.
2. Preserve exports `normalizeFlag` and `isVerboseFlag` with the same behavior as before.
3. Keep the module free of external imports.

Behavior:

- `normalizeFlag("--verbose")` → `"verbose"`
- `isVerboseFlag("-v")` and `isVerboseFlag("--verbose")` → `true`
- `isVerboseFlag("--quiet")` → `false`