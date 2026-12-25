# F1 Driving v11 — Workspace Agent Guide

Multiplayer top-down F1 racing game (1–8 players + AI bots) built as a zero-build Node.js + WebSocket server with a single-file browser client.

## Architecture & File Map
- `index.html` (~8,750 lines): Single-file client (CSS `~L10–717`, HTML screens `~L719–1205`, inline `<script>` `~L1206–8751`). Use `Grep` and targeted line ranges instead of reading the whole file.
  - *Future-proofing:* If static client assets are ever split into `client/` + `scripts/build-assets.js` (e.g. PR #138), inspect `package.json` for a build script and edit source files under `client/` rather than generated bundles.
- `server.js` (~3,400 lines): Single-file HTTP + WebSocket server, 60 Hz physics, 30 Hz drift-compensated broadcast, O(1) Voronoi track spatial index, AI bots, RAM Brotli/Gzip + ETag cache, and optional Supabase REST/Auth proxy (`/api/*`).
- `tests/property.test.js` (~14,000 lines, 95+ `node:test` tests): Deterministic property, fuzzing, and source-level regression suite (`INDEX_HTML` + `vm`). Use `Grep` to locate tests.
- `tests/ui-a11y.spec.js` & `tests/a11y-baseline.json`: Playwright + axe-core WCAG 2.2 AA gate across 7 live UI states (Desktop 1280×800 & Mobile 320×568).
- `tests/prove_invariants.py`: Z3 SMT formal invariant proofs (20 theorems, 7 legacy counterexamples).
- `tests/verify_layout.py`: Mobile viewport layout regression suite (Python Playwright).
- `tests/bench.js` & `tests/bench_fog.py`: Performance benchmarks (head-to-head vs legacy v9.6 commit `914cd65`, and fog overlay frame time).
- `supabase/schema.sql`: Optional PostgreSQL schema & RLS policies (`profiles`, `tracks`).

## Hard Invariants
- **Zero-build & minimal deps:** Keep `ws` as the only runtime dependency in `package.json`. Must run directly on Node.js 22 (and Termux) without a mandatory bundler.
- **Language:** Write all source code, identifiers, comments, tests, and commits in **English**. Keep all player-facing UI copy and screen-reader announcements in **Czech**.
- **No `innerHTML`:** Always use `replaceChildren()` / `document.createElement()` / `textContent` (enforced by `PROP-11..15`).
- **Single-instance Cloud Run:** All lobby/race state lives in RAM. Deployments MUST keep `--max-instances=1` in `europe-central2`.
- **Accessibility ratchet:** Never add new exemptions to `tests/a11y-baseline.json`; fix violations in code instead.
- **No always-on MCP servers:** Prefer native tools, `gh`, `gcloud`, and the test scripts below over adding redundant Filesystem/Git/GitHub/GCP/Context7/browser MCP servers.

## Verification Commands
- `npm test` — Fast property & regression suite (`tests/property.test.js`). Run after every code change.
- `npm run prove` — Z3 formal invariant proofs (`tests/prove_invariants.py`). Run after physics, collision, ranking, or geometry changes.
- `npm run bench` — Head-to-head speedup check vs v9.6 (`>= 100×` geometric mean; requires full git history with commit `914cd65`).
- `npm run test:ui` — Playwright + axe-core WCAG 2.2 AA audit across all 7 UI states.
- `npm run test:layout` — Python Playwright layout checks across 6 mobile viewports.
- `npm run bench:fog` — Fog rendering frame-time regression check (`<= 16.67 ms/frame`).
