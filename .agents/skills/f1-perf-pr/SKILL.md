---
name: f1-perf-pr
description: >-
  Guides performance optimization changes in F1 Driving (Canvas rendering, spatial index,
  HTTP/WS caching, asset loading) with baseline measurement, targeted PROP regression tests,
  and before/after verification. Use when optimizing performance or opening a perf PR.
---
# F1 Driving Performance PR Workflow

Follow this disciplined sequence so every optimization is measurable, regression-proof, and compatible with the zero-build architecture.

## Steps

1. **Establish a baseline before editing:**
   - Server/physics/spatial/HTTP work: run `npm run bench` (if full git history is present) or write a minimal one-off microbenchmark via `node -e`.
   - Fog overlay work: run `npm run bench:fog`.
   - Client/Canvas/asset loading work: note frame time, request count, or payload size before changing code.
2. **Implement the optimization cleanly:**
   - Preserve the zero-build single-runtime-dependency (`ws`) setup unless explicitly working on a build-split branch.
   - Keep `requestAnimationFrame` hot paths free of per-frame object/gradient/canvas allocations.
   - Preserve bit-for-bit parity with existing geometry/physics behavior (no shortcuts that break Z3 invariants).
   - Never introduce `innerHTML` or break mobile control geometry.
3. **Add a regression test in `tests/property.test.js`:**
   - Use `node:test` + `node:assert/strict` (and `makeRng()` for randomized checks).
   - Verify **both** behavioral correctness (e.g. clamped bounds, cache invalidation on resize/biome change, ETag/304 parity) and the structural performance guarantee (e.g. no uncropped full-world blit, throttled redraws, lazy loading).
4. **Verify after editing:**
   - Run `npm test`.
   - If `server.js` changed: run `npm run prove` and `npm run bench`.
   - If `index.html` / `client/*` changed: run `npm run test:ui` to confirm zero accessibility regressions.
5. **Summarize impact:** Present before/after measurements and the exact `PROP-*` test name(s) added.
