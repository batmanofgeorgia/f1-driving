---
description: Frontend, Canvas rendering, mobile UX, and WCAG 2.2 AA accessibility rules for index.html, client/*, and tests/ui-a11y.spec.js.
trigger: model_decision
---
# Frontend, Canvas & Accessibility Rules

Apply these rules whenever editing `index.html`, any future `client/` modules, `tests/ui-a11y.spec.js`, or `tests/a11y-baseline.json`:

1. **No `innerHTML`:** Never introduce `innerHTML`, `outerHTML`, or `insertAdjacentHTML`. Clear containers with `replaceChildren()` and build DOM nodes with `document.createElement()` + `textContent`.
2. **Property-test source coupling:** `tests/property.test.js` inspects `index.html` directly (500+ references to `INDEX_HTML` and 70+ `vm` executions). Before renaming DOM IDs, CSS tokens, or helper functions, `Grep` `tests/property.test.js` and update coupled assertions cleanly.
3. **WCAG 2.2 AA & baseline ratchet:**
   - Never add entries to `tests/a11y-baseline.json`.
   - Every visible label on a button/control must appear inside its `aria-label` when `aria-label` is set (`label-content-name-mismatch`).
   - Modals (`<dialog>`) must trap `Tab` / `Shift+Tab` inside the modal and restore focus to the triggering element on `Escape` or close.
   - Maintain high-contrast / `forced-colors` styles and Czech polite screen-reader announcements (`aria-live="polite"`).
4. **Canvas & mobile performance:**
   - Keep `requestAnimationFrame` loops allocation-free where possible (cache gradients, sprites, minimap metrics, and canvas rects on resize).
   - Never break mobile touch layout clearance between steering wheel and gas pedal on 320px–412px viewports.
   - Respect IME composition (`isComposing` / `keyCode === 229`) on text input `Enter` handlers.
5. **Czech UI copy:** All visible labels, error banners, and ARIA strings must be natural Czech.
6. **Verification:** After UI, CSS, ARIA, or control changes, run `npm test` and `npm run test:ui` (plus `npm run test:layout` for viewport/flex changes, or `npm run bench:fog` for fog changes).
