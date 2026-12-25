---
name: f1-a11y-audit
description: >-
  Runs and interprets the F1 Driving WCAG 2.2 AA Playwright + axe-core accessibility audit
  across all 7 UI states, keyboard/focus traps, contrast, and forced-colors styles.
  Use when auditing accessibility, fixing a11y regressions, or reviewing UI changes.
---
# F1 Driving WCAG 2.2 AA Audit Workflow

Prefer running the deterministic Playwright + axe-core suite over manually guessing accessibility compliance from raw HTML/CSS.

## Steps

1. **Run the full UI & accessibility gate:**
   ```bash
   npm run test:ui
   ```
   This tests all 7 live states (`join`, `lobby_race`, `qr_modal`, `lobby_settings`, `lobby_tracks`, `track_editor`, `race`) on both Desktop (`1280×800`) and Mobile Portrait (`320×568`), plus keyboard focus order, modal focus traps, `forced-colors` rules, and deferred asset loading.
2. **Inspect the generated report:**
   Read `test-results/a11y-report.json` and check `tests/a11y-baseline.json`.
   - Never silence a new violation by adding an exemption to `tests/a11y-baseline.json`.
   - Fix the root cause in `index.html` (or `client/*`).
3. **Common project-specific pitfalls to verify:**
   - **Label-content-name mismatch:** Whenever a control has both visible text (e.g. `1,0×`) and `aria-label`, the visible text must appear verbatim inside `aria-label`.
   - **Native `<dialog>` focus trapping:** Dialogs with only one focusable element (e.g. `#qrModal`) still need a `Tab` / `Shift+Tab` `keydown` trap so focus does not escape to browser chrome.
   - **Czech live announcements:** Verify `aria-live="polite"` announcements are concise, natural Czech and do not spam on every frame.
   - **Forced colors & focus visibility:** Check `:focus-visible` outlines and `@media (forced-colors: active)` border tokens.
4. **Re-verify:** Re-run `npm run test:ui` and `npm test` until both pass with zero new baseline exemptions.
