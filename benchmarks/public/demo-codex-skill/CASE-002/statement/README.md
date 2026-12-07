# CASE-002 — Validate JSON config schema

`workspace/config.json` describes RSI adapter polling settings but uses the wrong type for `poll_interval_ms` and omits required field `max_retries`.

Fix `workspace/config.json` so that:

- `poll_interval_ms` is a positive integer (milliseconds).
- `max_retries` is present and a non-negative integer.
- `adapter_id` remains the string `demo-adapter`.

Keep the file valid JSON with two-space indentation.