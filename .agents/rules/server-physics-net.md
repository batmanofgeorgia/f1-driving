---
description: Server physics, O(1) Voronoi spatial index, WebSocket protocol, caching, and Z3 invariant rules for server.js and server tests.
trigger: model_decision
---
# Server, Physics & Network Rules

Apply these rules whenever editing `server.js`, `tests/property.test.js`, `tests/prove_invariants.py`, or `tests/bench.js`:

1. **Physics & tick architecture:**
   - Simulation runs at `TICK_HZ = 60` and broadcasts at `BROADCAST_HZ = 30` on a single drift-compensated scheduler.
   - Keep `compareCars` strictly transitive (no epsilon cycles) and enforce world-bounds + max-speed clamps *after* collision impulse resolution (proven by Z3 theorems `THM-01..THM-20`).
   - Normalize angles in O(1) without unbounded `while` loops (avoid float64 ULP hang on large finite inputs).
2. **Spatial index & track validation:**
   - Maintain bit-for-bit parity between the O(1) Voronoi spatial index (`buildTrackSpatialIndex` / `nearestTrackIdx`) and brute-force reference across both `standard` (`1600×900`) and `large` (`2400×1350`) worlds.
   - Keep `cellList` strictly row-major and preserve `>= 100×` geometric mean speedup in `npm run bench`.
3. **HTTP, WebSocket & Termux compatibility:**
   - Keep `ws` as the sole runtime dependency.
   - Preserve dual-layout serving (`./index.html` and `./public/index.html`) for Termux compatibility, plus encoding-specific ETag/304 and Brotli/Gzip parity.
   - Preserve WebSocket connection caps, per-IP caps, payload limits, and token-bucket rate limiters.
4. **Test style:**
   - Use Node's built-in `node:test` + `node:assert/strict` with the deterministic `makeRng()` (`mulberry32`) helper — do not introduce Jest/Vitest/Mocha.
   - After physics, collision, ranking, or spatial index changes, run `npm test`, `npm run prove`, and `npm run bench`.
