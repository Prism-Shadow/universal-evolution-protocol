---
name: rsi-workbench
description: Operate the bundled local RSI stack (L3 rsi-server + L2 rsi-adapter) and open the RSI Experiment Workbench for four-stage Target/Skill evolution.
version: 2026.12.10.1
---

# RSI Experiment Workbench

This plugin ships a self-contained local RSI stack and the **RSI Experiment Workbench** (`rsi-experiment`).

## Local stack CLI

Run these from the project machine:

- `penguin exec rsi.up` — start or attach to bundled L3/L2 (idempotent). Optional: `--driver`, `--project`, `--l3-port`, `--l2-port`, `--json`.
- `penguin exec rsi.status` — L3/L2 health, handoff validity, driver, skills/sessions when available.
- `penguin exec rsi.down` — stop local adapter and server processes owned by the stack.
- `penguin exec rsi.benchmark.import <dir>` — import an official on-disk benchmark tree into L3 (`--l3-url`, `--console-token`, or `--handoff-file`).

Settings → Plugins → **RSI Experiment Workbench** mirror these controls (status card actions and HTTP `/api/rsi-workbench/stack/*`).

## Workbench

Open the **RSI Experiment Workbench** workbench to connect to L3 `/console/v1`, pick Targets (`skill` / `prompt` / `loop`), extract benchmarks from sessions, and run the four stages (diagnose eval → diagnose → propose → holdout eval) with SSE and Ed25519 proofs.

When unconfigured, prefer `penguin exec rsi.up` (or the workbench **一键启动本机 RSI** button) so the handoff file supplies `l3_url` without pasting tokens into the UI.