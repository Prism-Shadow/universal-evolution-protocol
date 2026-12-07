# Grading rubric (0–100)

| Criterion | Points |
|-----------|--------|
| Exports `normalizeFlag` and `isVerboseFlag` | 15 |
| `normalizeFlag` strips leading `-` / `--` and lowercases | 25 |
| `isVerboseFlag("-v")` is true | 20 |
| `isVerboseFlag("--verbose")` is true | 20 |
| Exactly one non-exported helper function is shared by both exports (no duplicate strip logic) | 20 |

Score 0 if either export is removed or renamed.