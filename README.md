# Universal Evolution Protocol (RSI API)

[中文版](README.zh.md)

**RSI API** (*Recursive Self-Improvement API*, `/api/rsi/v1`) is a cross-harness protocol for verifiable self-improvement of coding agents. It connects external agent harnesses (Codex CLI, Claude Code, OpenCode, and custom HTTP adapters) to an offline optimization and evaluation platform so Skills are only written back after objective benchmark proof clears a deterministic gate.

- **Specification**: [PRFC-0028: RSI API (English)](docs/PRFC-0028-rsi-api.md) · [PRFC-0028: RSI API (中文)](docs/PRFC-0028-rsi-api.zh.md)
- **Interactive Protocol Showcase**: [https://prism-shadow.github.io/universal-evolution-protocol/](https://prism-shadow.github.io/universal-evolution-protocol/) *(source in [`landing/`](landing/))*
- **Related Ecosystem**: [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) · [AMSP](https://penguin.ooo/amsp)
- **Implementation example**: [standalone Codex CLI Adapter](examples/codex-cli-adapter/) with a runnable contract check and PRFC alignment notes.

---

## Why RSI API

Letting an AI agent edit its own `SKILL.md` is easy; proving the edit actually improved performance without regressing other workflows is hard. RSI API formalizes a three-layer, six-step closed loop:

1. **L1 External Harness** — runs normally with non-blocking observation hooks (`stdout` empty, `exit 0`).
2. **L2 Thin Adapter** — exposes `/api/rsi/v1` alongside the harness, normalizes native logs/RPC streams into versioned `SessionSnapshot` payloads, persists a local outbound buffer, assigns monotonic `revision` numbers, and enforces an 8-step deterministic `VerificationProof` check before writing Skills.
3. **L3 RSI Platform** — stores snapshots in physically isolated `rsi_*` tables, freezes and pins Benchmarks, iterates candidate Skill bundle `v1` against baseline `v0` in isolation, and issues cryptographic `VerificationProof` records.

### Five Architectural Invariants

1. **Non-blocking observation** — observation hooks never block host turns or fail sessions when the RSI platform is offline.
2. **Single-writer revision arbitration** — pull and push share one merge path keyed by monotonic `revision` and dual digests (`content_sha256`, `metadata_sha256`); older revisions never overwrite newer state.
3. **Explicit gaps without fabrication** — five-domain, four-state visibility (`available` / `partial` / `unavailable` / `unknown`); `unknown` and `unavailable` omit fields with explicit `Gap` entries and are never coerced to `0` or `[]`.
4. **Proof-gated atomic writeback and rollback** — `skills.push` enforces 8-step `VerificationProof` validation, `base_hashes` optimistic locking, staging backup, and atomic directory `rename` (with one-step `skills.rollback`).
5. **Isolated evaluation rubrics** — private benchmark cases and grading criteria never leak back through `RsiError`, `repair_hint`, or `details`.

## Repository Layout

```text
.
├── docs/
│   ├── PRFC-0028-rsi-api.md        # RSI API v1 specification (English)
│   └── PRFC-0028-rsi-api.zh.md     # RSI API v1 specification (Chinese)
├── landing/                        # Standalone interactive protocol showcase (React 19 + Vite + Tailwind CSS 4)
│   ├── public/og-rsi-api.png       # Open Graph share card (1200x630)
│   ├── src/                        # Protocol types, replay engine, architecture diagram, contract browser
│   └── test/                       # Vitest suites for demo fixtures and replay state machine
└── .github/workflows/
    └── deploy-pages.yml            # CI (typecheck, test, build) and GitHub Pages deployment
```

## Landing Page Development

Prerequisites: Node.js `>= 22` (tested on `24`) and `pnpm` `9.x`.

```bash
cd landing
pnpm install
pnpm dev        # Start local dev server on http://localhost:7366
```

Run checks and production build:

```bash
cd landing
pnpm typecheck
pnpm test
pnpm build
```

## Roadmap

- **M0 — Specification & Showcase (current)**: Freeze PRFC-0028 v1 wire contract, canonical JCS SHA-256 formulas, and interactive protocol showcase.
- **M1 — Core Protocol SDK & Conformance Suite**: TypeScript schema, canonical JCS hashing, 8-step `VerificationProof` verifier, golden test vectors, and receiver merge/pin engine.
- **M2 — Reference Adapters**: Thin `/api/rsi/v1` adapter SDK and first-round Codex CLI (`0.172.0`) end-to-end validation.
- **M3 — Workbench & Multi-Harness Expansion**: Claude Code, OpenCode, and custom HTTP adapters plus workbench integration.

## License

Licensed under the [Apache License 2.0](LICENSE).
