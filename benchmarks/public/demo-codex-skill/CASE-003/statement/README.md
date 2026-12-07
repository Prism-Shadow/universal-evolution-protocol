# CASE-003 — Implement word-count helper

Implement `workspace/wordCount.js` exporting a function `wordCount(text)` that:

- Returns `0` for empty or whitespace-only strings.
- Splits on whitespace runs and returns the count of non-empty tokens.
- Does not use regular expressions (use string splits / loops only).

The file must use ESM: `export function wordCount(text) { ... }`.