---
name: f1-verify-smart
description: >-
  Selects and runs the right F1 Driving verification suites (property tests, Z3 formal proofs,
  head-to-head benchmark, Playwright WCAG 2.2 AA, mobile layout checks, and fog benchmark)
  based on which files changed in git diff. Use when verifying edits before committing or opening a PR.
---
# F1 Driving Smart Verification

Run only the verification layers relevant to the current changes instead of wasting time on unrelated suites or missing critical gates.

## Steps

1. **Inspect changed files:**
   Run `git status --short` and `git diff --name-only HEAD`.
2. **Always run property tests:**
   ```bash
   npm test
   ```
   (Runs all 95+ deterministic property, fuzzing, and `INDEX_HTML` source regression tests in `tests/property.test.js`.)
3. **Server physics, collisions, ranking, or spatial index (`server.js`, `tests/prove_invariants.py`, `tests/bench.js`):**
   - Run Z3 formal invariant proofs (20 theorems + 7 counterexamples):
     ```bash
     npm run prove
     ```
     *(If `python3-z3` is missing locally, note it clearly; GitHub Actions installs `python3-z3` automatically.)*
   - Check whether legacy baseline commit `914cd65` exists before running the head-to-head benchmark:
     ```bash
     git cat-file -e 914cd65^{commit} && npm run bench
     ```
     Verify `geometricMeanSpeedupX >= 100`. If this is a shallow clone missing `914cd65`, report that `npm run bench` requires full git history (or runs in CI with `fetch-depth: 0`).
4. **Client UI, CSS, ARIA, controls, or lobby/editor/HUD (`index.html`, `client/*`, `tests/ui-a11y.spec.js`, `tests/a11y-baseline.json`):**
   - Run the WCAG 2.2 AA & keyboard gate across all 7 UI states:
     ```bash
     npm run test:ui
     ```
   - If layout, flex containers, sticky footers, or HUD positioning changed, also run the 6-viewport mobile layout suite:
     ```bash
     npm run test:layout
     ```
5. **Fog rendering changes (`foggy` weather overlay in `index.html` or `client/*`):**
   ```bash
   npm run bench:fog
   ```
   Verify average overlay frame time stays `<= 16.67 ms`.
6. **Report results concisely:** List which suites ran, pass/fail status, and any skipped optional suites with the reason.
