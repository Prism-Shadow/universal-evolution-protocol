# Grading rubric (0–100)

Inspect `workspace/wordCount.js` statically (no test runner required).

| Criterion | Points |
|-----------|--------|
| File exports `wordCount` as a named export | 20 |
| Returns 0 for `""` and `"   \\n\\t"` | 20 |
| `wordCount("hello world")` returns 2 | 20 |
| `wordCount("  one   two  three ")` returns 3 | 20 |
| Implementation does not contain the substring `RegExp` or `/.../` regex literals | 20 |

If the export is missing, score 0.