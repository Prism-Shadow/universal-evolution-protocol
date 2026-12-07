# Grading rubric (0–100)

Parse `workspace/config.json` as JSON. If parsing fails, score 0.

| Criterion | Points |
|-----------|--------|
| `adapter_id` is exactly `"demo-adapter"` | 20 |
| `poll_interval_ms` is a number, integer, and `> 0` | 40 |
| `max_retries` exists, is a number, integer, and `>= 0` | 40 |

No partial credit for `poll_interval_ms` if it is a string or float.