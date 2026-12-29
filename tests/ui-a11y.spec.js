'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { createAppServer } = require('../server');

const ROOT_DIR = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(__dirname, 'a11y-baseline.json');
const REPORT_DIR = path.join(ROOT_DIR, 'test-results');
const REPORT_PATH = path.join(REPORT_DIR, 'a11y-report.json');
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const UPDATE_BASELINE = process.env.UPDATE_A11Y_BASELINE === '1';

function loadBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) {
    return { version: 1, exemptions: { axe: [], keyboard: [], contrast: [] } };
  }
  const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  return {
    version: parsed.version || 1,
    exemptions: {
      axe: Array.isArray(parsed.exemptions?.axe) ? parsed.exemptions.axe : [],
      keyboard: Array.isArray(parsed.exemptions?.keyboard) ? parsed.exemptions.keyboard : [],
      contrast: Array.isArray(parsed.exemptions?.contrast) ? parsed.exemptions.contrast : [],
    },
  };
}

function saveBaseline(findings) {
  const uniqueSorted = (arr) => Array.from(new Set(arr)).sort();
  const payload = {
    version: 1,
    description:
      'Tracked baseline ratchet of known pre-existing accessibility findings. New violations outside this file fail CI immediately; remove entries as defects are fixed.',
    exemptions: {
      axe: uniqueSorted(findings.axe.map((f) => f.key)),
      keyboard: uniqueSorted(findings.keyboard.map((f) => f.key)),
      contrast: uniqueSorted(findings.contrast.map((f) => f.key)),
    },
  };
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

async function runAxeAudit(page, stateName) {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const violations = [];
  for (const violation of results.violations) {
    for (const node of violation.nodes) {
      const selector = Array.isArray(node.target) ? node.target.join(' ') : String(node.target || '');
      violations.push({
        key: `axe::${stateName}::${violation.id}::${selector}`,
        state: stateName,
        rule: violation.id,
        impact: violation.impact || 'unknown',
        selector,
        help: violation.help,
        failureSummary: node.failureSummary || violation.description,
      });
    }
  }
  return {
    passesCount: results.passes.length,
    incompleteCount: results.incomplete.length,
    violations,
  };
}

async function runContrastAudit(page, stateName, rootSelector) {
  return page.evaluate(
    ({ state, rootSel }) => {
      function parseRgba(str) {
        if (!str || str === 'transparent' || str === 'none') return null;
        const m = str.match(/rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        return {
          r: Math.max(0, Math.min(255, Number(m[1]))),
          g: Math.max(0, Math.min(255, Number(m[2]))),
          b: Math.max(0, Math.min(255, Number(m[3]))),
          a: m[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(m[4]))),
        };
      }

      function extractGradientColors(bgImage) {
        if (!bgImage || !bgImage.includes('gradient(')) return [];
        const matches = bgImage.match(/rgba?\([^)]+\)/gi) || [];
        return matches.map(parseRgba).filter(Boolean);
      }

      function composite(fg, bg) {
        const a = fg.a + bg.a * (1 - fg.a);
        if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
        return {
          r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
          g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
          b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
          a,
        };
      }

      function luminance({ r, g, b }) {
        const toLin = (c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
      }

      function contrastRatio(c1, c2) {
        const l1 = luminance(c1);
        const l2 = luminance(c2);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      }

      function fmtColor(c) {
        return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
      }

      function getStableSelector(el) {
        if (el.id) return `#${el.id}`;
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && parts.length < 4) {
          if (cur.id) {
            parts.unshift(`#${cur.id}`);
            break;
          }
          let seg = cur.tagName.toLowerCase();
          const dataAttrs = ['data-tab', 'data-preset', 'data-bots', 'data-bot-diff', 'data-mode', 'data-speed', 'data-weather', 'data-biome', 'data-map-size', 'data-qualifying', 'data-sound-preset', 'data-model'];
          let matchedAttr = false;
          for (const attr of dataAttrs) {
            if (cur.hasAttribute(attr)) {
              seg += `[${attr}="${cur.getAttribute(attr)}"]`;
              matchedAttr = true;
              break;
            }
          }
          if (!matchedAttr && cur.classList && cur.classList.length > 0) {
            seg += `.${cur.classList[0]}`;
          }
          parts.unshift(seg);
          cur = cur.parentElement;
        }
        return parts.join(' > ');
      }

      function isVisible(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.classList.contains('sr-only')) return false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function resolveBackgroundCandidates(el) {
        const chain = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
          chain.unshift(cur);
          cur = cur.parentElement;
        }
        let base = { r: 11, g: 15, b: 25, a: 1 }; // #0b0f19 page backdrop
        for (let i = 0; i < chain.length - 1; i++) {
          const cs = getComputedStyle(chain[i]);
          const bg = parseRgba(cs.backgroundColor);
          if (bg && bg.a > 0) base = composite(bg, base);
          const gradColors = extractGradientColors(cs.backgroundImage);
          if (gradColors.length > 0) {
            base = composite(gradColors[0], base);
          }
        }
        const selfCs = getComputedStyle(el);
        const selfBg = parseRgba(selfCs.backgroundColor);
        const baseWithSelfBg = selfBg && selfBg.a > 0 ? composite(selfBg, base) : base;
        const gradColors = extractGradientColors(selfCs.backgroundImage);
        if (gradColors.length > 0) {
          return gradColors.map((stop) => composite(stop, baseWithSelfBg));
        }
        return [baseWithSelfBg];
      }

      function resolveParentSurfaces(el) {
        const chain = [];
        let cur = el.parentElement;
        while (cur && cur.nodeType === 1) {
          chain.unshift(cur);
          cur = cur.parentElement;
        }
        let surfaces = [{ r: 11, g: 15, b: 25, a: 1 }]; // #0b0f19 page backdrop
        for (const node of chain) {
          const cs = getComputedStyle(node);
          const bg = parseRgba(cs.backgroundColor);
          const grads = extractGradientColors(cs.backgroundImage);
          if (grads.length > 0) {
            const next = [];
            for (const base of surfaces) {
              const withBg = bg && bg.a > 0 ? composite(bg, base) : base;
              for (const stop of grads) {
                next.push(composite(stop, withBg));
              }
            }
            surfaces = next;
          } else if (bg && bg.a > 0) {
            surfaces = surfaces.map((base) => composite(bg, base));
          }
        }

        // Floating controls positioned over a sibling <canvas> (e.g. #drawZoomResetChip / .draw-pan-btn over #drawCanvas #163a1e)
        const elRect = el.getBoundingClientRect();
        const canvasWrap = el.closest('.draw-canvas-wrap');
        if (canvasWrap) {
          const canvas = canvasWrap.querySelector('canvas');
          if (canvas && canvas !== el && isVisible(canvas)) {
            const cRect = canvas.getBoundingClientRect();
            const overlaps =
              elRect.right > cRect.left &&
              elRect.left < cRect.right &&
              elRect.bottom > cRect.top &&
              elRect.top < cRect.bottom;
            if (overlaps) {
              const cBg = parseRgba(getComputedStyle(canvas).backgroundColor);
              if (cBg && cBg.a > 0) {
                surfaces = surfaces.map((base) => composite(cBg, base));
              }
            }
          }
        }
        return surfaces;
      }

      const root = document.querySelector(rootSel);
      if (!root) return { checked: [], failures: [] };

      const targetSelector = [
        'button',
        'input[type="text"]',
        'a[href]',
        '[role="tab"]',
        'label',
        '.section-title',
        '.subtitle',
        '.pill',
        '.hud-chip',
        '.hud-bar > span',
        '#gasPedal',
        '#drawDimsLabel',
        '#drawStatusText',
        '#qrUrlLabel',
        '#versionSubtitle',
      ].join(', ');

      const nodes = Array.from(root.querySelectorAll(targetSelector));
      const seen = new Set();
      const checked = [];
      const failures = [];

      for (const el of nodes) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (!isVisible(el)) continue;

        const text = (el.tagName === 'INPUT' ? el.value || el.placeholder : el.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!text) continue;

        const selector = getStableSelector(el);
        if (seen.has(selector)) continue;
        seen.add(selector);

        const cs = getComputedStyle(el);
        const fgRaw = parseRgba(cs.color);
        if (!fgRaw) continue;

        const bgCandidates = resolveBackgroundCandidates(el);
        let worstRatio = Infinity;
        let worstBg = bgCandidates[0];
        let worstFg = fgRaw;

        for (const bg of bgCandidates) {
          const effFg = composite({ ...fgRaw, a: fgRaw.a * parseFloat(cs.opacity || '1') }, bg);
          const ratio = contrastRatio(effFg, bg);
          if (ratio < worstRatio) {
            worstRatio = ratio;
            worstBg = bg;
            worstFg = effFg;
          }
        }

        const fontSize = parseFloat(cs.fontSize) || 14;
        const fontWeight = parseInt(cs.fontWeight, 10) || 400;
        const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
        const required = isLargeText ? 3.0 : 4.5;
        const roundedRatio = Math.round(worstRatio * 100) / 100;
        const pass = worstRatio >= required;

        const entry = {
          key: `contrast::${state}::${selector}`,
          kind: 'text',
          state,
          selector,
          text: text.slice(0, 60),
          ratio: roundedRatio,
          required,
          fg: fmtColor(worstFg),
          bg: fmtColor(worstBg),
          fontSize,
          fontWeight,
          pass,
        };
        checked.push(entry);
        if (!pass) failures.push(entry);

        if (el.tagName === 'INPUT') {
          const placeholderText = (el.placeholder || '').replace(/\s+/g, ' ').trim();
          if (placeholderText) {
            const placeholderCs = getComputedStyle(el, '::placeholder');
            const placeholderFgRaw = parseRgba(placeholderCs.color);
            if (placeholderFgRaw) {
              const elOpacity = parseFloat(cs.opacity);
              const phOpacity = parseFloat(placeholderCs.opacity);
              const effectiveOpacity =
                (Number.isFinite(elOpacity) ? elOpacity : 1) *
                (Number.isFinite(phOpacity) ? phOpacity : 1);
              let worstPlaceholderRatio = Infinity;
              let worstPlaceholderBg = bgCandidates[0];
              let worstPlaceholderFg = placeholderFgRaw;

              for (const bg of bgCandidates) {
                const effPlaceholderFg = composite(
                  { ...placeholderFgRaw, a: placeholderFgRaw.a * effectiveOpacity },
                  bg
                );
                const ratio = contrastRatio(effPlaceholderFg, bg);
                if (ratio < worstPlaceholderRatio) {
                  worstPlaceholderRatio = ratio;
                  worstPlaceholderBg = bg;
                  worstPlaceholderFg = effPlaceholderFg;
                }
              }

              const placeholderFontSize = parseFloat(placeholderCs.fontSize) || fontSize;
              const placeholderFontWeight = parseInt(placeholderCs.fontWeight, 10) || fontWeight;
              const placeholderIsLargeText =
                placeholderFontSize >= 24 || (placeholderFontSize >= 18.66 && placeholderFontWeight >= 700);
              const placeholderRequired = placeholderIsLargeText ? 3.0 : 4.5;
              const roundedPlaceholderRatio = Math.round(worstPlaceholderRatio * 100) / 100;
              const placeholderPass = worstPlaceholderRatio >= placeholderRequired;

              const placeholderEntry = {
                key: `contrast::${state}::${selector}::placeholder`,
                state,
                selector: `${selector}::placeholder`,
                text: placeholderText.slice(0, 60),
                ratio: roundedPlaceholderRatio,
                required: placeholderRequired,
                fg: fmtColor(worstPlaceholderFg),
                bg: fmtColor(worstPlaceholderBg),
                fontSize: placeholderFontSize,
                fontWeight: placeholderFontWeight,
                pass: placeholderPass,
              };
              checked.push(placeholderEntry);
              if (!placeholderPass) failures.push(placeholderEntry);
            }
          }
        }
      }

      // Live WCAG 2.2 SC 1.4.11 non-text boundary contrast pass for active interactive controls
      const boundarySelector = [
        'button',
        'input[type="text"]',
        'a[href]',
        '[role="tab"]',
        'details.settings-details',
      ].join(', ');
      const boundaryNodes = Array.from(root.querySelectorAll(boundarySelector));
      const boundarySeen = new Set();

      for (const el of boundaryNodes) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (!isVisible(el)) continue;

        const selector = getStableSelector(el);
        if (boundarySeen.has(selector)) continue;
        boundarySeen.add(selector);

        const cs = getComputedStyle(el);
        const opacity = parseFloat(cs.opacity || '1');

        const borderSides = [
          { style: cs.borderTopStyle, width: parseFloat(cs.borderTopWidth) || 0, color: parseRgba(cs.borderTopColor) },
          { style: cs.borderRightStyle, width: parseFloat(cs.borderRightWidth) || 0, color: parseRgba(cs.borderRightColor) },
          { style: cs.borderBottomStyle, width: parseFloat(cs.borderBottomWidth) || 0, color: parseRgba(cs.borderBottomColor) },
          { style: cs.borderLeftStyle, width: parseFloat(cs.borderLeftWidth) || 0, color: parseRgba(cs.borderLeftColor) },
        ].filter((side) => side.style !== 'none' && side.width >= 1 && side.color && side.color.a > 0);

        const selfBg = parseRgba(cs.backgroundColor);
        const selfGrads = extractGradientColors(cs.backgroundImage);
        const hasVisibleFill = Boolean((selfBg && selfBg.a > 0) || selfGrads.length > 0);

        // Borderless, transparent-fill controls (e.g. inactive text tabs or inline links) have no box boundary
        if (borderSides.length === 0 && !hasVisibleFill) continue;

        const parentSurfaces = resolveParentSurfaces(el);
        let worstEffectiveRatio = Infinity;
        let worstBorderRatio = 0;
        let worstFillRatio = 0;
        let worstBg = parentSurfaces[0];
        let worstFg = parentSurfaces[0];

        for (const parentBg of parentSurfaces) {
          let bestBorderOnSurf = 0;
          let bestBorderColor = null;
          for (const side of borderSides) {
            const effBorder = composite({ ...side.color, a: side.color.a * opacity }, parentBg);
            const r = contrastRatio(effBorder, parentBg);
            if (r > bestBorderOnSurf) {
              bestBorderOnSurf = r;
              bestBorderColor = effBorder;
            }
          }

          let worstFillOnSurf = 0;
          let worstFillColor = null;
          if (hasVisibleFill) {
            const baseWithSelfBg = selfBg && selfBg.a > 0
              ? composite({ ...selfBg, a: selfBg.a * opacity }, parentBg)
              : parentBg;
            const fillCandidates = selfGrads.length > 0
              ? selfGrads.map((stop) => composite({ ...stop, a: stop.a * opacity }, baseWithSelfBg))
              : [baseWithSelfBg];
            worstFillOnSurf = Infinity;
            for (const fc of fillCandidates) {
              const r = contrastRatio(fc, parentBg);
              if (r < worstFillOnSurf) {
                worstFillOnSurf = r;
                worstFillColor = fc;
              }
            }
          }

          const effective = Math.max(bestBorderOnSurf, worstFillOnSurf);
          if (effective < worstEffectiveRatio) {
            worstEffectiveRatio = effective;
            worstBorderRatio = bestBorderOnSurf;
            worstFillRatio = worstFillOnSurf;
            worstBg = parentBg;
            worstFg = bestBorderOnSurf >= worstFillOnSurf && bestBorderColor ? bestBorderColor : (worstFillColor || parentBg);
          }
        }

        const required = 3.0;
        const roundedRatio = Math.round(worstEffectiveRatio * 100) / 100;
        const pass = worstEffectiveRatio >= required;
        const labelText = (el.tagName === 'INPUT' ? el.value || el.placeholder : el.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 60);

        const entry = {
          key: `contrast::boundary::${state}::${selector}`,
          kind: 'boundary',
          state,
          selector,
          text: labelText,
          ratio: roundedRatio,
          borderRatio: Math.round(worstBorderRatio * 100) / 100,
          fillRatio: Math.round(worstFillRatio * 100) / 100,
          required,
          fg: fmtColor(worstFg),
          bg: fmtColor(worstBg),
          pass,
        };
        checked.push(entry);
        if (!pass) failures.push(entry);
      }

      return { checked, failures };
    },
    { state: stateName, rootSel: rootSelector }
  );
}

async function runBorderContrastAudit(page, stateName, targets) {
  return page.evaluate(
    ({ state, specs }) => {
      function parseRgba(str) {
        if (!str || str === 'transparent' || str === 'none') return null;
        const hex = str.match(/^#([0-9a-f]{6})$/i);
        if (hex) {
          const n = parseInt(hex[1], 16);
          return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
        }
        const m = str.match(/rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        return {
          r: Math.max(0, Math.min(255, Number(m[1]))),
          g: Math.max(0, Math.min(255, Number(m[2]))),
          b: Math.max(0, Math.min(255, Number(m[3]))),
          a: m[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(m[4]))),
        };
      }

      function extractGradientColors(bgImage) {
        if (!bgImage || !bgImage.includes('gradient(')) return [];
        const matches = bgImage.match(/rgba?\([^)]+\)/gi) || [];
        return matches.map(parseRgba).filter(Boolean);
      }

      function composite(fg, bg) {
        const a = fg.a + bg.a * (1 - fg.a);
        if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
        return {
          r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
          g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
          b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
          a,
        };
      }

      function luminance({ r, g, b }) {
        const toLin = (c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
      }

      function contrastRatio(c1, c2) {
        const l1 = luminance(c1);
        const l2 = luminance(c2);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      }

      function fmtColor(c) {
        return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
      }

      function isVisible(el) {
        if (!el || el.nodeType !== 1) return false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function resolveAncestorSurfaces(el) {
        const chain = [];
        let cur = el.parentElement;
        while (cur && cur.nodeType === 1) {
          chain.unshift(cur);
          cur = cur.parentElement;
        }
        let surfaces = [{ r: 11, g: 15, b: 25, a: 1 }]; // #0b0f19 page backdrop
        for (const node of chain) {
          const cs = getComputedStyle(node);
          const bg = parseRgba(cs.backgroundColor);
          const grads = extractGradientColors(cs.backgroundImage);
          if (grads.length > 0) {
            const next = [];
            for (const base of surfaces) {
              const withBg = bg && bg.a > 0 ? composite(bg, base) : base;
              for (const stop of grads) {
                next.push(composite(stop, withBg));
              }
            }
            surfaces = next;
          } else if (bg && bg.a > 0) {
            surfaces = surfaces.map((base) => composite(bg, base));
          }
        }
        return surfaces;
      }

      const checked = [];
      const failures = [];

      for (const spec of specs) {
        const {
          selector,
          mode = 'border',
          minRatio = 3.0,
          extraSurfaces = [],
        } = spec;

        const el = document.querySelector(selector);
        if (!el || !isVisible(el)) {
          const missing = {
            key: `border-contrast::${state}::${selector}`,
            state,
            selector,
            mode,
            ratio: 0,
            required: minRatio,
            color: 'none',
            adjacentSurface: 'element-not-visible',
            surfaceRatios: [],
            pass: false,
          };
          checked.push(missing);
          failures.push(missing);
          continue;
        }

        const cs = getComputedStyle(el);
        const opacity = parseFloat(cs.opacity || '1');
        let boundaryRaw = null;
        if (mode === 'border') {
          const width = parseFloat(cs.borderTopWidth) || 0;
          if (cs.borderTopStyle !== 'none' && width >= 1) {
            boundaryRaw = parseRgba(cs.borderTopColor);
          }
        } else {
          boundaryRaw = parseRgba(cs.backgroundColor);
        }

        if (!boundaryRaw) {
          const missingColor = {
            key: `border-contrast::${state}::${selector}`,
            state,
            selector,
            mode,
            ratio: 0,
            required: minRatio,
            color: 'none',
            adjacentSurface: 'no-visible-border',
            surfaceRatios: [],
            pass: false,
          };
          checked.push(missingColor);
          failures.push(missingColor);
          continue;
        }

        const ancestorSurfaces = resolveAncestorSurfaces(el);
        const candidateSurfaces = ancestorSurfaces.map((c, idx) => ({
          label: `ancestor[${idx}]`,
          color: c,
        }));

        if (mode === 'border') {
          const selfBg = parseRgba(cs.backgroundColor);
          if (selfBg && selfBg.a > 0) {
            for (const anc of ancestorSurfaces) {
              candidateSurfaces.push({
                label: 'inner-fill',
                color: composite(selfBg, anc),
              });
            }
          }
        }

        for (const extra of extraSurfaces) {
          if (extra.color) {
            const parsed = parseRgba(extra.color);
            if (parsed) candidateSurfaces.push({ label: extra.label || extra.color, color: parsed });
          } else if (extra.selector) {
            const refEl = document.querySelector(extra.selector);
            if (refEl) {
              const refBg = parseRgba(getComputedStyle(refEl).backgroundColor);
              if (refBg && refBg.a > 0) {
                candidateSurfaces.push({ label: extra.label || extra.selector, color: refBg });
                if (mode === 'border') {
                  const selfBg = parseRgba(cs.backgroundColor);
                  if (selfBg && selfBg.a > 0) {
                    candidateSurfaces.push({
                      label: `inner-fill-over-${extra.label || extra.selector}`,
                      color: composite(selfBg, refBg),
                    });
                  }
                }
              }
            }
          }
        }

        let worstRatio = Infinity;
        let worstSurface = candidateSurfaces[0];
        let worstBoundary = boundaryRaw;
        const surfaceRatios = [];

        for (const surf of candidateSurfaces) {
          const effBoundary = composite({ ...boundaryRaw, a: boundaryRaw.a * opacity }, surf.color);
          const ratio = contrastRatio(effBoundary, surf.color);
          const rounded = Math.round(ratio * 100) / 100;
          surfaceRatios.push({
            label: surf.label,
            surface: fmtColor(surf.color),
            boundary: fmtColor(effBoundary),
            ratio: rounded,
          });
          if (ratio < worstRatio) {
            worstRatio = ratio;
            worstSurface = surf;
            worstBoundary = effBoundary;
          }
        }

        const roundedWorst = Math.round(worstRatio * 100) / 100;
        const pass = worstRatio >= minRatio;
        const entry = {
          key: `border-contrast::${state}::${selector}`,
          state,
          selector,
          mode,
          ratio: roundedWorst,
          required: minRatio,
          color: fmtColor(worstBoundary),
          adjacentSurface: `${worstSurface.label} (${fmtColor(worstSurface.color)})`,
          surfaceRatios,
          pass,
        };
        checked.push(entry);
        if (!pass) failures.push(entry);
      }

      return { checked, failures };
    },
    { state: stateName, specs: targets }
  );
}

async function checkFocusVisible(page, stateName, selector) {
  const locator = page.locator(selector);
  await expect(locator).toBeVisible();

  // Trigger keyboard modality so :focus-visible matches as in real keyboard navigation
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.blur();
  }, selector);
  await page.keyboard.press('Tab');

  // Ensure the target control receives keyboard-triggered focus
  const isAlreadyTarget = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), selector);
  if (!isAlreadyTarget) {
    // Tab up to 25 times looking for the target within the active screen
    for (let i = 0; i < 25; i++) {
      const hit = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), selector);
      if (hit) break;
      await page.keyboard.press('Tab');
    }
  }

  const info = await page.evaluate((sel) => {
    const target = document.querySelector(sel);
    const active = document.activeElement;
    if (!target) return { found: false };
    if (active !== target) {
      target.focus({ focusVisible: true });
    }
    const cs = getComputedStyle(target);
    const outlineWidth = parseFloat(cs.outlineWidth) || 0;
    const outlineOffset = parseFloat(cs.outlineOffset) || 0;
    const hasOutline = cs.outlineStyle !== 'none' && outlineWidth >= 1;
    const hasBoxShadow = Boolean(cs.boxShadow && cs.boxShadow !== 'none');
    const matchesFocusVisible = typeof target.matches === 'function' ? target.matches(':focus-visible') : false;

    const ringExpand = hasOutline ? Math.max(0, outlineWidth + outlineOffset) : 0;
    const targetRect = target.getBoundingClientRect();
    const ringRect = {
      top: targetRect.top - ringExpand,
      right: targetRect.right + ringExpand,
      bottom: targetRect.bottom + ringExpand,
      left: targetRect.left - ringExpand,
    };

    const clippedByAncestors = [];
    if (ringExpand > 0) {
      let anc = target.parentElement;
      while (anc && anc !== document.documentElement) {
        const acs = getComputedStyle(anc);
        const clipsX = acs.overflowX === 'hidden' || acs.overflowX === 'clip';
        const clipsY = acs.overflowY === 'hidden' || acs.overflowY === 'clip';
        if (clipsX || clipsY) {
          const ar = anc.getBoundingClientRect();
          const clipTop = ar.top + (parseFloat(acs.borderTopWidth) || 0);
          const clipRight = ar.right - (parseFloat(acs.borderRightWidth) || 0);
          const clipBottom = ar.bottom - (parseFloat(acs.borderBottomWidth) || 0);
          const clipLeft = ar.left + (parseFloat(acs.borderLeftWidth) || 0);
          const sides = [];
          if (clipsY && ringRect.top < clipTop - 0.5) sides.push('top');
          if (clipsX && ringRect.right > clipRight + 0.5) sides.push('right');
          if (clipsY && ringRect.bottom > clipBottom + 0.5) sides.push('bottom');
          if (clipsX && ringRect.left < clipLeft - 0.5) sides.push('left');
          if (sides.length > 0) {
            clippedByAncestors.push({
              ancestor: `${anc.tagName.toLowerCase()}${anc.id ? '#' + anc.id : ''}${anc.className && typeof anc.className === 'string' ? '.' + anc.className.trim().split(/\s+/).join('.') : ''}`,
              overflowX: acs.overflowX,
              overflowY: acs.overflowY,
              sides,
            });
          }
        }
        anc = anc.parentElement;
      }
    }

    return {
      found: true,
      reachedViaTab: active === target,
      matchesFocusVisible,
      outlineStyle: cs.outlineStyle,
      outlineWidth,
      outlineOffset,
      outlineColor: cs.outlineColor,
      hasOutline,
      hasBoxShadow,
      clippedByAncestors,
      pass: matchesFocusVisible && (hasOutline || hasBoxShadow) && clippedByAncestors.length === 0,
    };
  }, selector);

  return {
    key: `keyboard::${stateName}::focus-visible::${selector}`,
    state: stateName,
    check: 'focus-visible',
    selector,
    pass: Boolean(info.pass),
    details: info,
  };
}

async function checkFocusInsideContainer(page, stateName, checkName, containerSelector) {
  const info = await page.evaluate((sel) => {
    const container = document.querySelector(sel);
    const active = document.activeElement;
    const activeDesc = active
      ? `${active.tagName.toLowerCase()}${active.id ? '#' + active.id : ''}`
      : 'null';
    return {
      containerFound: Boolean(container),
      inside: Boolean(container && active && container.contains(active)),
      activeElement: activeDesc,
    };
  }, containerSelector);

  return {
    key: `keyboard::${stateName}::${checkName}`,
    state: stateName,
    check: checkName,
    selector: containerSelector,
    pass: Boolean(info.inside),
    details: info,
  };
}

test.describe('F1 Driving UI & Accessibility Gate (7 live states)', () => {
  let app;
  let mockSb;
  let baseUrl;
  let baseline;
  const report = {
    generatedAt: null,
    wcagTags: WCAG_TAGS,
    states: {},
    summary: {
      statesAudited: 0,
      axeViolations: 0,
      keyboardFailures: 0,
      contrastFailures: 0,
      newRegressions: 0,
      exemptedFindings: 0,
      staleExemptions: 0,
    },
    regressions: [],
    exempted: [],
    staleExemptions: [],
  };

  test.beforeAll(async () => {
    baseline = loadBaseline();
    mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    report.generatedAt = new Date().toISOString();
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

    if (app) {
      for (const ws of app.wss.clients) {
        try {
          ws.terminate();
        } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') {
        app.server.closeAllConnections();
      }
      await app.close();
      app = null;
    }
    if (mockSb) {
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
      mockSb = null;
    }
  });

  test('audits all 7 UI states for WCAG 2.2 AA, keyboard/focus behavior, and color contrast', async ({ page }) => {
    const allFindings = { axe: [], keyboard: [], contrast: [] };

    async function auditState(stateName, rootSelector, keyboardChecks) {
      const axe = await runAxeAudit(page, stateName);
      const contrast = await runContrastAudit(page, stateName, rootSelector);
      const keyboard = [];
      for (const fn of keyboardChecks) {
        keyboard.push(await fn());
      }

      const kbFailures = keyboard.filter((k) => !k.pass);
      allFindings.axe.push(...axe.violations);
      allFindings.keyboard.push(...kbFailures);
      allFindings.contrast.push(...contrast.failures);

      report.states[stateName] = {
        rootSelector,
        axe: {
          passes: axe.passesCount,
          incomplete: axe.incompleteCount,
          violationsCount: axe.violations.length,
          violations: axe.violations,
        },
        keyboard: {
          checksCount: keyboard.length,
          failuresCount: kbFailures.length,
          checks: keyboard,
        },
        contrast: {
          checkedCount: contrast.checked.length,
          failuresCount: contrast.failures.length,
          failures: contrast.failures,
          checked: contrast.checked,
        },
      };
    }

    // 1. join
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#joinScreen.active')).toBeVisible();
    await expect(page.locator('#joinBtn')).toBeVisible();
    await auditState('join', '#joinScreen.active', [
      () => checkFocusVisible(page, 'join', '#playerNameInput'),
      () => checkFocusVisible(page, 'join', '#joinBtn'),
    ]);

    // 2. lobby_race
    await page.fill('#playerNameInput', 'A11yHost');
    await page.click('#joinBtn');
    await expect(page.locator('#lobbyScreen.active')).toBeVisible();
    await expect(page.locator('#tabRace.active')).toBeVisible();
    await expect(page.locator('#playersList li').first()).toBeVisible();
    await auditState('lobby_race', '#lobbyScreen.active', [
      () => checkFocusInsideContainer(page, 'lobby_race', 'screen-transition-focus', '#lobbyScreen'),
      () => checkFocusVisible(page, 'lobby_race', '#qrBtn'),
    ]);

    // 3. qr_modal
    await page.click('#qrBtn');
    await expect(page.locator('#qrModal')).toBeVisible();
    await expect(page.locator('#qrContainer svg')).toBeVisible();
    await expect(page.locator('#closeQrBtn')).toBeVisible();
    await auditState('qr_modal', '#qrModal', [
      () => checkFocusInsideContainer(page, 'qr_modal', 'modal-initial-focus', '#qrModal'),
      async () => {
        await page.keyboard.press('Tab');
        const afterTab = await checkFocusInsideContainer(page, 'qr_modal', 'modal-focus-trap', '#qrModal');
        await page.keyboard.press('Shift+Tab');
        const afterShiftTab = await checkFocusInsideContainer(page, 'qr_modal', 'modal-focus-trap', '#qrModal');
        return {
          key: 'keyboard::qr_modal::modal-focus-trap',
          state: 'qr_modal',
          check: 'modal-focus-trap',
          selector: '#qrModal',
          pass: afterTab.pass && afterShiftTab.pass,
          details: { afterTab: afterTab.details, afterShiftTab: afterShiftTab.details },
        };
      },
      () => checkFocusVisible(page, 'qr_modal', '#closeQrBtn'),
      async () => {
        await page.keyboard.press('Escape');
        await expect(page.locator('#qrModal')).toBeHidden();
        const restoredToQrBtn = await page.evaluate(() => document.activeElement === document.getElementById('qrBtn'));
        const activeDesc = await page.evaluate(() => {
          const el = document.activeElement;
          return el ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}` : 'null';
        });
        return {
          key: 'keyboard::qr_modal::escape-dismiss-restore-focus',
          state: 'qr_modal',
          check: 'escape-dismiss-restore-focus',
          selector: '#qrBtn',
          pass: restoredToQrBtn,
          details: { restoredToQrBtn, activeElement: activeDesc },
        };
      },
    ]);

    // 4. lobby_settings
    await page.click('#tabBtnSettings');
    await expect(page.locator('#tabSettings.active')).toBeVisible();
    await auditState('lobby_settings', '#lobbyScreen.active', [
      () => checkFocusVisible(page, 'lobby_settings', '.bot-count-btn[data-bots="0"]'),
      () => checkFocusVisible(page, 'lobby_settings', '#personalPrefsDetails > .settings-details-summary'),
    ]);

    // 5. lobby_tracks
    await page.click('#tabBtnTracks');
    await expect(page.locator('#tabTracks.active')).toBeVisible();
    await expect(page.locator('#favTrackName')).toBeHidden();
    await auditState('lobby_tracks', '#lobbyScreen.active', [
      () => checkFocusVisible(page, 'lobby_tracks', '#tracksGoogleLoginBtn'),
    ]);

    // 6. track_editor (verify default zoom label, then zoom in so #drawZoomResetChip is visible and audited)
    await page.click('#openDrawBtn');
    await expect(page.locator('#drawScreen.active')).toBeVisible();
    await expect(page.locator('#drawCanvas')).toBeVisible();
    const drawScreenInitialFocus = await checkFocusInsideContainer(page, 'track_editor', 'screen-transition-focus', '#drawScreen');

    // Verify #resetZoomBtn aria-label contains its visible textContent at default, zoomed, and reset states (WCAG 2.5.3)
    const resetZoomBtn = page.locator('#resetZoomBtn');
    const defaultZoomText = (await resetZoomBtn.textContent()).trim();
    const defaultZoomAria = await resetZoomBtn.getAttribute('aria-label');
    expect(defaultZoomText).toBe('1,0×');
    expect(defaultZoomAria).toContain(defaultZoomText);

    await page.click('#zoomInBtn');
    await expect(page.locator('#drawZoomResetChip')).toBeVisible();
    await expect(resetZoomBtn).toBeEnabled();
    const zoomedText = (await resetZoomBtn.textContent()).trim();
    const zoomedAria = await resetZoomBtn.getAttribute('aria-label');
    expect(zoomedText).not.toBe('1,0×');
    expect(zoomedAria).toContain(zoomedText);

    await auditState('track_editor', '#drawScreen.active', [
      () => drawScreenInitialFocus,
      () => checkFocusVisible(page, 'track_editor', '.preset-track-btn[data-preset="monza"]'),
    ]);

    await resetZoomBtn.click();
    await expect(resetZoomBtn).toBeDisabled();
    const restoredZoomText = (await resetZoomBtn.textContent()).trim();
    const restoredZoomAria = await resetZoomBtn.getAttribute('aria-label');
    expect(restoredZoomText).toBe('1,0×');
    expect(restoredZoomAria).toContain(restoredZoomText);

    // Select preset circuit, save track, return to lobby, verify transition focus
    await page.click('.preset-track-btn[data-preset="monza"]');
    await expect(page.locator('#saveTrackBtn')).toBeEnabled();
    await page.click('#saveTrackBtn');
    await expect(page.locator('#lobbyScreen.active')).toBeVisible();
    await expect(page.locator('#startRaceBtn')).toBeEnabled();

    // 7. race_hud
    await page.click('#startRaceBtn');
    await expect(page.locator('#raceScreen.active')).toBeVisible();
    await expect(page.locator('#gasPedal')).toBeVisible();
    await expect(page.locator('#hudPos')).toBeVisible();
    await expect(page.locator('#raceMenuBtn')).toBeVisible();
    const raceScreenInitialFocus = await checkFocusInsideContainer(page, 'race_hud', 'screen-transition-focus', '#raceScreen');
    await page.click('#raceMenuBtn');
    await expect(page.locator('#soundToggleBtn')).toBeVisible();
    await auditState('race_hud', '#raceScreen.active', [
      () => raceScreenInitialFocus,
      () => checkFocusVisible(page, 'race_hud', '#raceMenuBtn'),
      async () => {
        if (await page.locator('#soundToggleBtn').isHidden()) {
          await page.click('#raceMenuBtn');
          await expect(page.locator('#soundToggleBtn')).toBeVisible();
        }
        return checkFocusVisible(page, 'race_hud', '#soundToggleBtn');
      },
      () => checkFocusVisible(page, 'race_hud', '#gasPedal'),
    ]);

    // Explicitly verify #gasPedal text contrast and SC 1.4.11 boundary contrast on #personalPrefsDetails & #drawZoomResetChip
    const gasContrast = report.states.race_hud.contrast.checked.find((c) => c.selector === '#gasPedal' && c.kind !== 'boundary');
    expect(gasContrast, '#gasPedal must be evaluated by race_hud contrast audit').toBeTruthy();

    const prefsBoundary = report.states.lobby_settings.contrast.checked.find(
      (c) => c.key === 'contrast::boundary::lobby_settings::#personalPrefsDetails'
    );
    expect(prefsBoundary, '#personalPrefsDetails must be evaluated by lobby_settings boundary contrast audit').toBeTruthy();
    expect(prefsBoundary.ratio).toBeGreaterThanOrEqual(5.71);

    const zoomChipBoundary = report.states.track_editor.contrast.checked.find(
      (c) => c.key === 'contrast::boundary::track_editor::#drawZoomResetChip'
    );
    expect(zoomChipBoundary, '#drawZoomResetChip must be evaluated by track_editor boundary contrast audit').toBeTruthy();
    expect(zoomChipBoundary.ratio).toBeGreaterThanOrEqual(4.94);

    if (UPDATE_BASELINE) {
      saveBaseline(allFindings);
    }

    const activeBaseline = UPDATE_BASELINE ? loadBaseline() : baseline;
    const exemptSets = {
      axe: new Set(activeBaseline.exemptions.axe),
      keyboard: new Set(activeBaseline.exemptions.keyboard),
      contrast: new Set(activeBaseline.exemptions.contrast),
    };

    const currentKeys = {
      axe: new Set(allFindings.axe.map((f) => f.key)),
      keyboard: new Set(allFindings.keyboard.map((f) => f.key)),
      contrast: new Set(allFindings.contrast.map((f) => f.key)),
    };

    for (const category of ['axe', 'keyboard', 'contrast']) {
      for (const finding of allFindings[category]) {
        if (exemptSets[category].has(finding.key)) {
          report.exempted.push({ category, ...finding });
        } else {
          report.regressions.push({ category, ...finding });
        }
      }
      for (const key of exemptSets[category]) {
        if (!currentKeys[category].has(key)) {
          report.staleExemptions.push({ category, key });
        }
      }
    }

    report.summary = {
      statesAudited: Object.keys(report.states).length,
      axeViolations: allFindings.axe.length,
      keyboardFailures: allFindings.keyboard.length,
      contrastFailures: allFindings.contrast.length,
      newRegressions: report.regressions.length,
      exemptedFindings: report.exempted.length,
      staleExemptions: report.staleExemptions.length,
    };

    expect(report.summary.statesAudited).toBe(7);

    if (report.regressions.length > 0) {
      const formatted = report.regressions
        .map((r) => {
          if (r.category === 'axe') {
            return `[axe] [${r.state}] rule=${r.rule} (${r.impact}) selector="${r.selector}": ${r.help}`;
          }
          if (r.category === 'contrast') {
            if (r.kind === 'boundary') {
              return `[contrast:boundary] [${r.state}] selector="${r.selector}" ratio=${r.ratio}:1 < ${r.required}:1 (border=${r.borderRatio}:1, fill=${r.fillRatio}:1, fg=${r.fg}, parentBg=${r.bg})`;
            }
            return `[contrast] [${r.state}] selector="${r.selector}" ratio=${r.ratio}:1 < ${r.required}:1 (fg=${r.fg}, bg=${r.bg}, text="${r.text}")`;
          }
          return `[keyboard] [${r.state}] check=${r.check} selector="${r.selector}": ${JSON.stringify(r.details)}`;
        })
        .join('\n');
      throw new Error(`Accessibility regressions detected (${report.regressions.length}):\n${formatted}`);
    }
  });
});

test.describe('Race screen interactive control keyboard guards & Spacebar gating', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  async function enterRace(page, baseUrl, wasdShortcutsEnabled) {
    await page.addInitScript((enabled) => {
      localStorage.setItem('f1DrivingWasdShortcutsV11', String(enabled));
    }, wasdShortcutsEnabled);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.fill('#playerNameInput', 'KbTester');
    await page.click('#joinBtn');
    await expect(page.locator('#lobbyScreen.active')).toBeVisible();
    if (await page.locator('#startRaceBtn').isDisabled()) {
      await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
    }
    await expect(page.locator('#startRaceBtn')).toBeEnabled();
    await page.click('#startRaceBtn');
    await expect(page.locator('#raceScreen.active')).toBeVisible();
    await expect(page.locator('#gasPedal')).toBeVisible();
    await page.click('#raceMenuBtn');
    await expect(page.locator('#hudExitBtn')).toBeVisible();
  }

  for (const wasdEnabled of [true, false]) {
    test(`Space and Enter operate HUD controls & #gasPedal properly when wasdShortcutsEnabled=${wasdEnabled}`, async ({ page }) => {
      const server = await startFreshServer();
      try {
        await enterRace(page, server.baseUrl, wasdEnabled);

        const hudExitBtn = page.locator('#hudExitBtn');
        const soundToggleBtn = page.locator('#soundToggleBtn');
        const autoGasBtn = page.locator('#autoGasBtn');
        const gasPedal = page.locator('#gasPedal');

        // 1. Space on #hudExitBtn arms confirmation instead of activating #gasPedal
        await hudExitBtn.focus();
        await page.keyboard.press('Space');
        await expect(hudExitBtn).toHaveText('Potvrdit?');
        await expect(hudExitBtn).toHaveClass(/confirming/);
        await expect(gasPedal).not.toHaveClass(/pressed/);
        await page.keyboard.press('Escape');
        if (await hudExitBtn.isHidden()) {
          await page.click('#raceMenuBtn');
          await expect(hudExitBtn).toBeVisible();
        }
        await expect(hudExitBtn).toHaveText('Zpět do lobby');

        // 2. Enter on #hudExitBtn also arms confirmation cleanly
        await hudExitBtn.focus();
        await page.keyboard.press('Enter');
        await expect(hudExitBtn).toHaveText('Potvrdit?');
        await page.keyboard.press('Escape');
        if (await hudExitBtn.isHidden()) {
          await page.click('#raceMenuBtn');
          await expect(hudExitBtn).toBeVisible();
        }
        await expect(hudExitBtn).toHaveText('Zpět do lobby');

        // 3. Space and Enter on #soundToggleBtn toggle aria-pressed without pressing #gasPedal
        await soundToggleBtn.focus();
        await expect(soundToggleBtn).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Space');
        await expect(soundToggleBtn).toHaveAttribute('aria-pressed', 'false');
        await expect(gasPedal).not.toHaveClass(/pressed/);
        await page.keyboard.press('Enter');
        await expect(soundToggleBtn).toHaveAttribute('aria-pressed', 'true');

        // 4. Space and Enter on #autoGasBtn cycle through all 3 control modes (manual -> auto_gas -> one_thumb -> manual)
        //    without binary aria-pressed, while announcing each switch politely in #srActionAnnouncer
        await page.evaluate(() => {
          window.__srAnnouncements = [];
          window.__srObservers = [];
          document.querySelectorAll('[role="status"][aria-live="polite"]').forEach((el) => {
            const obs = new MutationObserver(() => {
              const t = (el.textContent || '').trim();
              if (t) window.__srAnnouncements.push(t);
            });
            obs.observe(el, { childList: true, characterData: true, subtree: true });
            window.__srObservers.push(obs);
          });
        });
        await autoGasBtn.focus();
        await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
        await expect(autoGasBtn).toHaveAttribute('data-state', 'manual');
        await expect(autoGasBtn).toHaveAttribute('data-control-mode', 'manual');
        await expect(autoGasBtn).toHaveAttribute('aria-label', /Manuální/);

        await page.keyboard.press('Space');
        await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
        await expect(autoGasBtn).toHaveAttribute('data-state', 'auto_gas');
        await expect(autoGasBtn).toHaveAttribute('data-control-mode', 'auto_gas');
        await expect(autoGasBtn).toHaveAttribute('aria-label', /Auto-plyn/);
        await expect(autoGasBtn).toBeFocused();
        await expect(gasPedal).not.toHaveClass(/pressed/);
        await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => t.includes('Auto-plyn')))).toBe(true);

        await page.keyboard.press('Enter');
        await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
        await expect(autoGasBtn).toHaveAttribute('data-state', 'one_thumb');
        await expect(autoGasBtn).toHaveAttribute('data-control-mode', 'one_thumb');
        await expect(autoGasBtn).toHaveAttribute('aria-label', /Jedním palcem/);
        await expect(autoGasBtn).toBeFocused();
        await expect(gasPedal).toBeHidden();
        await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => t.includes('Jedním palcem') && /blízko středu volantu řídíš na volnoběh, tahem k okraji přidáváš plyn/i.test(t)))).toBe(true);

        await page.keyboard.press('Space');
        await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
        await expect(autoGasBtn).toHaveAttribute('data-state', 'manual');
        await expect(autoGasBtn).toHaveAttribute('data-control-mode', 'manual');
        await expect(autoGasBtn).toHaveAttribute('aria-label', /Manuální/);
        await expect(autoGasBtn).toBeFocused();
        await expect(gasPedal).toBeVisible();
        await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => t.includes('Manuální')))).toBe(true);

        // 5. Space and Enter on focused #gasPedal activate throttle regardless of wasdShortcutsEnabled
        await gasPedal.focus();
        await page.keyboard.down('Space');
        await expect(gasPedal).toHaveClass(/pressed/);
        await expect(gasPedal).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.up('Space');
        await expect(gasPedal).not.toHaveClass(/pressed/);

        await page.keyboard.down('Enter');
        await expect(gasPedal).toHaveClass(/pressed/);
        await page.keyboard.up('Enter');
        await expect(gasPedal).not.toHaveClass(/pressed/);

        // 6. Global Space throttle on non-interactive race surface obeys wasdShortcutsEnabled
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        await page.keyboard.down('Space');
        if (wasdEnabled) {
          await expect(gasPedal).toHaveClass(/pressed/);
          // Focus shift while holding Space must not leave throttle stuck on after release
          await hudExitBtn.focus();
          await page.keyboard.up('Space');
          await expect(gasPedal).not.toHaveClass(/pressed/);
        } else {
          await expect(gasPedal).not.toHaveClass(/pressed/);
          await page.keyboard.up('Space');

          // Arrow keys must still drive the car when wasdShortcutsEnabled is false (even with focus on #hudExitBtn)
          await hudExitBtn.focus();
          await page.keyboard.down('ArrowUp');
          await expect(gasPedal).toHaveClass(/pressed/);
          await page.keyboard.up('ArrowUp');
          await expect(gasPedal).not.toHaveClass(/pressed/);

          const arrowResults = await page.evaluate(() => {
            const hudBtn = document.getElementById('hudExitBtn');
            hudBtn.focus();
            const leftEv = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', cancelable: true, bubbles: true });
            const rightEv = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', cancelable: true, bubbles: true });
            hudBtn.dispatchEvent(leftEv);
            hudBtn.dispatchEvent(rightEv);
            hudBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', code: 'ArrowLeft', cancelable: true, bubbles: true }));
            hudBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', code: 'ArrowRight', cancelable: true, bubbles: true }));
            return { leftPrevented: leftEv.defaultPrevented, rightPrevented: rightEv.defaultPrevented };
          });
          expect(arrowResults.leftPrevented).toBe(true);
          expect(arrowResults.rightPrevented).toBe(true);
        }
      } finally {
        await server.close();
      }
    });
  }

  test('Race menu disclosure ARIA, forward Tab order, toggle focus retention, and Escape focus restore', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'MenuFocusTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      if (await page.locator('#startRaceBtn').isDisabled()) {
        await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      }
      await expect(page.locator('#startRaceBtn')).toBeEnabled();
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();
      await expect(page.locator('#raceMenuBtn')).toBeVisible();

      const raceMenuBtn = page.locator('#raceMenuBtn');
      const raceMenuPopover = page.locator('#raceMenuPopover');
      const handLayoutBtn = page.locator('#handLayoutBtn');
      const hapticsToggleBtn = page.locator('#hapticsToggleBtn');

      // Disclosure trigger must not declare aria-haspopup for a role="group" popover
      await expect(raceMenuBtn).not.toHaveAttribute('aria-haspopup', /.*/);
      await expect(raceMenuBtn).toHaveAttribute('aria-controls', 'raceMenuPopover');
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(raceMenuPopover).toBeHidden();

      // Enter on #raceMenuBtn opens popover and focuses first button (#soundToggleBtn),
      // and forward Tab visits all five popover buttons before #gasPedal
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#soundToggleBtn')).toBeFocused();

      const expectedTabOrder = [
        'autoGasBtn',
        'steeringModeBtn',
        'hapticsToggleBtn',
        'handLayoutBtn',
        'raceHelpBtn',
        'hudExitBtn',
        'gasPedal',
      ];
      for (const expectedId of expectedTabOrder) {
        await page.keyboard.press('Tab');
        const activeId = await page.evaluate(() => document.activeElement?.id || null);
        expect(activeId).toBe(expectedId);
      }

      // Tabbing past #hudExitBtn to #gasPedal closes #raceMenuPopover without stealing focus
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#gasPedal')).toBeFocused();

      // Re-open #raceMenuPopover before exercising keyboard toggles inside the popover
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');

      // Space and Enter on #handLayoutBtn preserve focus on the button
      await handLayoutBtn.focus();
      await expect(handLayoutBtn).toHaveAttribute('data-state', 'left');
      await page.keyboard.press('Space');
      await expect(handLayoutBtn).toHaveAttribute('data-state', 'right');
      await expect(handLayoutBtn).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(handLayoutBtn).toHaveAttribute('data-state', 'left');
      await expect(handLayoutBtn).toBeFocused();

      // Space and Enter on #hapticsToggleBtn preserve focus on the button
      await hapticsToggleBtn.focus();
      const initialHapticsMode = await hapticsToggleBtn.getAttribute('data-haptics-mode');
      await page.keyboard.press('Space');
      await expect(hapticsToggleBtn).not.toHaveAttribute('data-haptics-mode', initialHapticsMode);
      await expect(hapticsToggleBtn).toBeFocused();
      const secondHapticsMode = await hapticsToggleBtn.getAttribute('data-haptics-mode');
      await page.keyboard.press('Enter');
      await expect(hapticsToggleBtn).not.toHaveAttribute('data-haptics-mode', secondHapticsMode);
      await expect(hapticsToggleBtn).toBeFocused();

      // Escape closes #raceMenuPopover and returns focus to #raceMenuBtn
      await page.keyboard.press('Escape');
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(raceMenuBtn).toBeFocused();

      // Pointer clicks on #raceMenuBtn, #handLayoutBtn, and #hapticsToggleBtn blur the control while keeping popover open
      await raceMenuBtn.click();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await expect(raceMenuBtn).not.toBeFocused();
      await handLayoutBtn.click();
      await expect(handLayoutBtn).not.toBeFocused();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await hapticsToggleBtn.click();
      await expect(hapticsToggleBtn).not.toBeFocused();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
    } finally {
      await server.close();
    }
  });

  test('closes #raceMenuPopover on forward Tab focusout while preserving Escape and pointer click behavior', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'FocusOutTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      if (await page.locator('#startRaceBtn').isDisabled()) {
        await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      }
      await expect(page.locator('#startRaceBtn')).toBeEnabled();
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();

      const raceMenuBtn = page.locator('#raceMenuBtn');
      const raceMenuPopover = page.locator('#raceMenuPopover');
      const soundToggleBtn = page.locator('#soundToggleBtn');
      const hudExitBtn = page.locator('#hudExitBtn');
      const handLayoutBtn = page.locator('#handLayoutBtn');
      const hapticsToggleBtn = page.locator('#hapticsToggleBtn');
      const gasPedal = page.locator('#gasPedal');

      // 1. Forward Tab past #hudExitBtn closes popover and keeps focus on #gasPedal
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await hudExitBtn.focus();
      await expect(raceMenuPopover).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(gasPedal).toBeFocused();
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');

      // 2. Escape still closes popover and restores focus to #raceMenuBtn
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(soundToggleBtn).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(raceMenuBtn).toBeFocused();

      // 3. Pointer clicks on #raceMenuBtn, #handLayoutBtn, and #hapticsToggleBtn keep popover open
      await raceMenuBtn.click();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await handLayoutBtn.click();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await hapticsToggleBtn.click();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
    } finally {
      await server.close();
    }
  });

  test('race popover cycle buttons expose accurate ARIA, polite announcements, and distinct forced-colors styles', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.emulateMedia({ forcedColors: 'active' });
      await enterRace(page, server.baseUrl, true);
      await expect(page.locator('#raceMenuPopover')).toBeVisible();

      await page.evaluate(() => {
        window.__srAnnouncements = [];
        window.__srObservers = [];
        document.querySelectorAll('[role="status"][aria-live="polite"]').forEach((el) => {
          const obs = new MutationObserver(() => {
            const t = (el.textContent || '').trim();
            if (t) window.__srAnnouncements.push(t);
          });
          obs.observe(el, { childList: true, characterData: true, subtree: true });
          window.__srObservers.push(obs);
        });
      });

      const soundBtn = page.locator('#soundToggleBtn');
      const autoGasBtn = page.locator('#autoGasBtn');
      const hapticsBtn = page.locator('#hapticsToggleBtn');
      const handBtn = page.locator('#handLayoutBtn');

      const readStyleSig = (locator) => locator.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          bg: cs.backgroundColor,
          color: cs.color,
          borderStyle: cs.borderTopStyle,
          borderWidth: cs.borderTopWidth,
          borderColor: cs.borderTopColor,
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
        };
      });

      // 1. #soundToggleBtn retains binary aria-pressed with fixed accessible name "Zvuk" and distinct forced-colors styles
      await expect(soundBtn).toHaveAttribute('aria-pressed', 'true');
      const soundOnStyle = await readStyleSig(soundBtn);
      await soundBtn.click();
      await expect(soundBtn).toHaveAttribute('aria-pressed', 'false');
      const soundOffStyle = await readStyleSig(soundBtn);
      expect(JSON.stringify(soundOnStyle)).not.toBe(JSON.stringify(soundOffStyle));
      await soundBtn.click();
      await expect(soundBtn).toHaveAttribute('aria-pressed', 'true');

      // 2. #autoGasBtn omits aria-pressed, cycles 3 modes with distinct forced-colors styles & polite announcements
      await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
      await expect(autoGasBtn).toHaveAttribute('data-state', 'manual');
      const gasManualStyle = await readStyleSig(autoGasBtn);

      await autoGasBtn.click();
      await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
      await expect(autoGasBtn).toHaveAttribute('data-state', 'auto_gas');
      await expect(autoGasBtn).toHaveAttribute('aria-label', /Auto-plyn/);
      await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => t.includes('Auto-plyn')))).toBe(true);
      const gasAutoStyle = await readStyleSig(autoGasBtn);

      await autoGasBtn.click();
      await expect(autoGasBtn).not.toHaveAttribute('aria-pressed');
      await expect(autoGasBtn).toHaveAttribute('data-state', 'one_thumb');
      await expect(autoGasBtn).toHaveAttribute('aria-label', /Jedním palcem/);
      await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => /blízko středu volantu řídíš na volnoběh, tahem k okraji přidáváš plyn/i.test(t)))).toBe(true);
      const gasOneThumbStyle = await readStyleSig(autoGasBtn);

      expect(gasAutoStyle.borderStyle).toBe('solid');
      expect(gasOneThumbStyle.borderStyle).toBe('dashed');
      expect(new Set([
        JSON.stringify(gasManualStyle),
        JSON.stringify(gasAutoStyle),
        JSON.stringify(gasOneThumbStyle),
      ]).size).toBe(3);

      // 3. #hapticsToggleBtn omits aria-pressed, cycles 3 modes (full -> light -> off) with distinct forced-colors styles
      await expect(hapticsBtn).not.toHaveAttribute('aria-pressed');
      await expect(hapticsBtn).toHaveAttribute('data-state', 'full');
      await expect(hapticsBtn).toHaveAttribute('data-haptics-mode', 'full');
      const hapticsFullStyle = await readStyleSig(hapticsBtn);

      await hapticsBtn.click();
      await expect(hapticsBtn).not.toHaveAttribute('aria-pressed');
      await expect(hapticsBtn).toHaveAttribute('data-state', 'light');
      await expect(hapticsBtn).toHaveAttribute('data-haptics-mode', 'light');
      await expect(hapticsBtn).toHaveAttribute('aria-label', /Jemné|Jemná/);
      await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => /Jemné|Jemná/.test(t)))).toBe(true);
      const hapticsLightStyle = await readStyleSig(hapticsBtn);

      await hapticsBtn.click();
      await expect(hapticsBtn).not.toHaveAttribute('aria-pressed');
      await expect(hapticsBtn).toHaveAttribute('data-state', 'off');
      await expect(hapticsBtn).toHaveAttribute('data-haptics-mode', 'off');
      await expect(hapticsBtn).toHaveAttribute('aria-label', /Vypnuto/);
      await expect.poll(() => page.evaluate(() => window.__srAnnouncements.some(t => t.includes('Vypnuto')))).toBe(true);
      const hapticsOffStyle = await readStyleSig(hapticsBtn);

      expect(hapticsFullStyle.borderStyle).toBe('solid');
      expect(hapticsLightStyle.borderStyle).toBe('dashed');
      expect(new Set([
        JSON.stringify(hapticsFullStyle),
        JSON.stringify(hapticsLightStyle),
        JSON.stringify(hapticsOffStyle),
      ]).size).toBe(3);

      // 4. #handLayoutBtn omits aria-pressed, toggles left -> right with distinct forced-colors styles
      await expect(handBtn).not.toHaveAttribute('aria-pressed');
      await expect(handBtn).toHaveAttribute('data-state', 'left');
      await expect(handBtn).toHaveAttribute('aria-label', /Volant vlevo/);
      const handLeftStyle = await readStyleSig(handBtn);

      await handBtn.click();
      await expect(handBtn).not.toHaveAttribute('aria-pressed');
      await expect(handBtn).toHaveAttribute('data-state', 'right');
      await expect(handBtn).toHaveAttribute('aria-label', /Volant vpravo/);
      const handRightStyle = await readStyleSig(handBtn);

      expect(JSON.stringify(handLeftStyle)).not.toBe(JSON.stringify(handRightStyle));

      // 5. :focus-visible outline remains visible in forced-colors mode
      await page.keyboard.press('Tab');
      await autoGasBtn.focus();
      await page.evaluate(() => {
        const el = document.getElementById('autoGasBtn');
        el.focus({ focusVisible: true });
      });
      const focusStyle = await readStyleSig(autoGasBtn);
      expect(focusStyle.outlineStyle).toBe('solid');
      expect(parseFloat(focusStyle.outlineWidth)).toBeGreaterThanOrEqual(3);
    } finally {
      await server.close();
    }
  });

  test('dedicated #srActionAnnouncer isolates user control confirmations from HUD updates and queues same-frame actions', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await enterRace(page, server.baseUrl, true);
      await expect(page.locator('#raceMenuPopover')).toBeVisible();

      // 1. Verify #srActionAnnouncer DOM attributes alongside #srStatusAnnouncer
      const liveRegionMeta = await page.evaluate(() => {
        const status = document.getElementById('srStatusAnnouncer');
        const action = document.getElementById('srActionAnnouncer');
        return {
          hasStatus: Boolean(status),
          hasAction: Boolean(action),
          actionClass: action ? action.className : '',
          actionRole: action ? action.getAttribute('role') : null,
          actionLive: action ? action.getAttribute('aria-live') : null,
          actionAtomic: action ? action.getAttribute('aria-atomic') : null,
          followsStatus: Boolean(status && action && status.nextElementSibling === action),
        };
      });
      expect(liveRegionMeta).toEqual({
        hasStatus: true,
        hasAction: true,
        actionClass: 'sr-only',
        actionRole: 'status',
        actionLive: 'polite',
        actionAtomic: 'true',
        followsStatus: true,
      });

      // Attach observers to both polite live regions
      await page.evaluate(() => {
        window.__statusMutations = [];
        window.__actionMutations = [];
        const statusEl = document.getElementById('srStatusAnnouncer');
        const actionEl = document.getElementById('srActionAnnouncer');
        if (statusEl && statusEl.textContent) window.__statusMutations.push(statusEl.textContent);
        window.__statusObs = new MutationObserver(() => {
          window.__statusMutations.push(statusEl.textContent || '');
        });
        window.__actionObs = new MutationObserver(() => {
          window.__actionMutations.push(actionEl.textContent || '');
        });
        window.__statusObs.observe(statusEl, { childList: true, characterData: true, subtree: true });
        window.__actionObs.observe(actionEl, { childList: true, characterData: true, subtree: true });
      });

      // 2. Same-frame rapid #autoGasBtn + #soundToggleBtn clicks during active countdown
      //    commit both control confirmations in order to #srActionAnnouncer while HUD updates stay on #srStatusAnnouncer
      await page.evaluate(() => {
        window.__actionMutations.length = 0;
        document.getElementById('autoGasBtn').click();
        document.getElementById('soundToggleBtn').click();
      });
      await expect.poll(async () => {
        return page.evaluate(() => window.__actionMutations.filter(Boolean));
      }).toEqual(['Plyn: Auto-plyn', 'Zvuk: VYP']);

      // Confirm live countdown/HUD updates arrived on #srStatusAnnouncer and never leaked into #srActionAnnouncer
      await expect.poll(async () => {
        return page.evaluate(() => window.__statusMutations.some((t) => /Startovní světla|START!/.test(t)));
      }).toBe(true);
      const leakedIntoStatus = await page.evaluate(() =>
        window.__statusMutations.some((t) => t.includes('Auto-plyn') || t.includes('Zvuk: VYP'))
      );
      expect(leakedIntoStatus).toBe(false);

      // 3. Repeating identical control confirmation twice in a row triggers a fresh clear+rewrite DOM mutation each time
      await page.evaluate(() => {
        window.__actionMutations.length = 0;
        const fullBtn = document.querySelector('.haptics-mode-btn[data-haptics-mode="full"]');
        fullBtn.click();
        fullBtn.click();
      });
      await expect.poll(async () => {
        return page.evaluate(() => window.__actionMutations.slice());
      }).toEqual(['Vibrace: Plné', '', 'Vibrace: Plné']);

      // 4. Inline confirm arm/cancel (#hudExitBtn) announces to #srActionAnnouncer reliably across repeated cycles
      await page.evaluate(() => {
        window.__actionMutations.length = 0;
      });
      const hudExitBtn = page.locator('#hudExitBtn');
      const raceMenuBtn = page.locator('#raceMenuBtn');
      await hudExitBtn.click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(120);
      if (!(await hudExitBtn.isVisible())) {
        await raceMenuBtn.click();
        await expect(hudExitBtn).toBeVisible();
      }
      await hudExitBtn.click();
      await page.keyboard.press('Escape');
      await expect.poll(async () => {
        return page.evaluate(() => window.__actionMutations.filter(Boolean).length);
      }).toBeGreaterThanOrEqual(4);
      const repeatLog = await page.evaluate(() => window.__actionMutations.filter(Boolean));
      expect(repeatLog[0]).toBe(repeatLog[2]);
      expect(repeatLog[1]).toBe(repeatLog[3]);
    } finally {
      await server.close();
    }
  });
});

test.describe('Lobby scroll separation, target-size clearance & landscape fallback', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  test('separates scrollable lobby content from static bottom dock with zero overlap and zero focus occlusion', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'ScrollHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      for (const vp of [
        { width: 320, height: 568 },
        { width: 375, height: 667 },
      ]) {
        await page.setViewportSize(vp);

        // Verify .lobby-bottom-dock is static and strictly below #lobbyScrollBody
        const layout = await page.evaluate(() => {
          const scrollBody = document.getElementById('lobbyScrollBody');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          const scrollRect = scrollBody.getBoundingClientRect();
          const dockRect = dock.getBoundingClientRect();
          return {
            dockPosition: getComputedStyle(dock).position,
            scrollOverflowY: getComputedStyle(scrollBody).overflowY,
            scrollBottom: scrollRect.bottom,
            dockTop: dockRect.top,
          };
        });
        expect(layout.dockPosition).toBe('static');
        expect(layout.scrollOverflowY).toBe('auto');
        expect(layout.scrollBottom).toBeLessThanOrEqual(layout.dockTop + 1);

        // Check all 3 lobby tabs scroll to their last interactive control above .lobby-bottom-dock without focus occlusion
        const tabs = [
          { btn: '#tabBtnRace', pane: '#tabRace' },
          { btn: '#tabBtnSettings', pane: '#tabSettings' },
          { btn: '#tabBtnTracks', pane: '#tabTracks' },
        ];
        for (const t of tabs) {
          await page.click(t.btn);
          await expect(page.locator(`${t.pane}.active`)).toBeVisible();

          const focusClearance = await page.evaluate((paneSel) => {
            const pane = document.querySelector(paneSel);
            const scrollBody = document.getElementById('lobbyScrollBody');
            const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
            const controls = Array.from(
              pane.querySelectorAll('button, input, summary, a[href]')
            ).filter((el) => {
              const closedDetails = el.closest('details:not([open])');
              if (closedDetails && !el.closest('summary')) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && !el.disabled;
            });
            const last = controls[controls.length - 1];
            last.scrollIntoView({ block: 'nearest' });
            last.focus({ preventScroll: false });
            const lastRect = last.getBoundingClientRect();
            const dockRect = dock.getBoundingClientRect();
            const scrollRect = scrollBody.getBoundingClientRect();
            return {
              controlCount: controls.length,
              lastBottom: lastRect.bottom,
              lastTop: lastRect.top,
              dockTop: dockRect.top,
              scrollTopEdge: scrollRect.top,
              scrollBottomEdge: scrollRect.bottom,
            };
          }, t.pane);

          expect(focusClearance.controlCount).toBeGreaterThan(0);
          expect(focusClearance.lastBottom).toBeLessThanOrEqual(focusClearance.dockTop + 1);
          expect(focusClearance.lastTop).toBeGreaterThanOrEqual(focusClearance.scrollTopEdge - 1);
        }

        // Specifically verify map-size buttons in lobby_settings have zero overlap with .lobby-bottom-dock and pass axe target-size
        await page.click('#tabBtnSettings');
        await expect(page.locator('#tabSettings.active')).toBeVisible();
        for (const size of ['standard', 'large']) {
          const sel = `button[data-map-size="${size}"]`;
          const btn = page.locator(sel);
          await btn.scrollIntoViewIfNeeded();
          const metrics = await page.evaluate((selector) => {
            const el = document.querySelector(selector);
            const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
            const r = el.getBoundingClientRect();
            const d = dock.getBoundingClientRect();
            return {
              width: r.width,
              height: r.height,
              bottom: r.bottom,
              dockTop: d.top,
            };
          }, sel);
          expect(metrics.width).toBeGreaterThanOrEqual(44);
          expect(metrics.height).toBeGreaterThanOrEqual(44);
          expect(metrics.bottom).toBeLessThanOrEqual(metrics.dockTop + 1);
        }

        const axeResults = await new AxeBuilder({ page }).withTags(['wcag22aa']).analyze();
        const targetSizeViolations = axeResults.violations.filter((v) => v.id === 'target-size');
        expect(targetSizeViolations).toEqual([]);
      }

      // Verify short landscape viewport (max-height: 500px) keeps viewport-bounded card with internal scroll and pinned right-hand side rail
      await page.setViewportSize({ width: 667, height: 375 });
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();
      const landscape = await page.evaluate(() => {
        const lobby = document.getElementById('lobbyScreen');
        const scrollBody = document.getElementById('lobbyScrollBody');
        const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
        const scrollRect = scrollBody.getBoundingClientRect();
        const dockRect = dock.getBoundingClientRect();
        return {
          lobbyOverflowY: getComputedStyle(lobby).overflowY,
          scrollBodyOverflowY: getComputedStyle(scrollBody).overflowY,
          scrollBodyCanScroll: scrollBody.scrollHeight > scrollBody.clientHeight,
          dockTop: dockRect.top,
          dockBottom: dockRect.bottom,
          dockLeft: dockRect.left,
          scrollRight: scrollRect.right,
          viewportHeight: window.innerHeight,
          hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      expect(landscape.lobbyOverflowY).toBe('hidden');
      expect(landscape.scrollBodyOverflowY).toBe('auto');
      expect(landscape.scrollBodyCanScroll).toBe(true);
      expect(landscape.dockTop).toBeGreaterThanOrEqual(0);
      expect(landscape.dockBottom).toBeLessThanOrEqual(landscape.viewportHeight + 1);
      expect(landscape.dockLeft).toBeGreaterThanOrEqual(landscape.scrollRight - 1);
      expect(landscape.hasHorizontalOverflow).toBe(false);
    } finally {
      await server.close();
    }
  });

  test('stacks saved track rows on narrow screens and preserves readability under WCAG 2.2 SC 1.4.12 text spacing', async ({ page }) => {
    const server = await startFreshServer();
    try {
      const myTracks = [
        { id: 't-priv', name: 'Moje Monza GP', map_size: 'standard', biome: 'europe', length: 1420, is_public: false, owner_name: 'Tester' },
        { id: 't-pub', name: 'Monako Večerní', map_size: 'large', biome: 'monaco', length: 1980, is_public: true, owner_name: 'Tester' },
        { id: 't-long', name: 'SuperDlouhyNazevTrateBezMezer1', map_size: 'standard', biome: 'desert', length: 2340, is_public: false, owner_name: 'Tester' },
      ];
      const publicTracks = [
        { id: 't-gal', name: 'Silverstone Sprint', map_size: 'standard', biome: 'europe', length: 1650, is_public: true, owner_name: 'Karel' },
      ];

      await page.addInitScript(() => {
        try { localStorage.setItem('f1DrivingAuthTokenV11', 'test-reflow-token'); } catch {}
      });
      await page.route('**/api/config', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ authEnabled: true }),
        });
      });
      await page.route('**/api/profile', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'user-reflow', display_name: 'Tester' }),
        });
      });
      await page.route('**/api/tracks', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ myTracks, publicTracks }),
        });
      });

      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'ReflowHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible();
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(3);
      await expect(page.locator('#publicTracksList .track-row')).toHaveCount(1);

      const measureRows = async () => page.evaluate(() => {
        const scrollBody = document.getElementById('lobbyScrollBody');
        const rows = Array.from(document.querySelectorAll('#myTracksList .track-row, #publicTracksList .track-row')).map((row) => {
          const rowRect = row.getBoundingClientRect();
          const rowStyle = getComputedStyle(row);
          const padX = parseFloat(rowStyle.paddingLeft) + parseFloat(rowStyle.paddingRight);
          const borderX = parseFloat(rowStyle.borderLeftWidth) + parseFloat(rowStyle.borderRightWidth);
          const innerWidth = rowRect.width - padX - borderX;
          const info = row.querySelector('.track-row-info');
          const name = row.querySelector('.track-row-name');
          const actions = row.querySelector('.track-row-actions');
          const infoRect = info.getBoundingClientRect();
          const actionsRect = actions.getBoundingClientRect();
          const buttons = Array.from(actions.querySelectorAll('button')).map((btn) => {
            const r = btn.getBoundingClientRect();
            return {
              text: btn.textContent.trim(),
              width: r.width,
              height: r.height,
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
            };
          });
          return {
            nameText: name.textContent.trim(),
            rowLeft: rowRect.left,
            rowRight: rowRect.right,
            rowInnerWidth: innerWidth,
            infoWidth: infoRect.width,
            infoBottom: infoRect.bottom,
            actionsTop: actionsRect.top,
            nameScrollWidth: name.scrollWidth,
            nameClientWidth: name.clientWidth,
            buttons,
          };
        });
        return {
          pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
          scrollBodyOverflow: scrollBody.scrollWidth > scrollBody.clientWidth + 1,
          rows,
        };
      });

      const applyTextSpacing = async (enabled) => {
        await page.evaluate((on) => {
          const sheet = document.styleSheets[0];
          const prevCount = window.__wcagTextSpacingRuleCount || 0;
          if (prevCount > 0) {
            for (let i = 0; i < prevCount; i++) {
              sheet.deleteRule(sheet.cssRules.length - 1);
            }
            window.__wcagTextSpacingRuleCount = 0;
          }
          if (!on) return;
          const rules = [
            '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }',
            'p { margin-bottom: 2em !important; }',
          ];
          for (const rule of rules) {
            sheet.insertRule(rule, sheet.cssRules.length);
          }
          window.__wcagTextSpacingRuleCount = rules.length;
        }, enabled);
      };

      for (const vp of [
        { width: 320, height: 568 },
        { width: 375, height: 667 },
      ]) {
        await page.setViewportSize(vp);
        for (const textSpacing of [false, true]) {
          await applyTextSpacing(textSpacing);
          if (textSpacing) {
            const letterSpacingPx = await page.evaluate(() => {
              const el = document.querySelector('#myTracksList .track-row-name');
              return parseFloat(getComputedStyle(el).letterSpacing) || 0;
            });
            expect(letterSpacingPx, 'WCAG 1.4.12 letter-spacing must be active').toBeGreaterThan(1);
          }
          const metrics = await measureRows();
          expect(metrics.pageOverflow, `page overflow at ${vp.width}x${vp.height} textSpacing=${textSpacing}`).toBe(false);
          expect(metrics.scrollBodyOverflow, `scrollBody overflow at ${vp.width}x${vp.height} textSpacing=${textSpacing}`).toBe(false);
          expect(metrics.rows.length).toBe(4);
          for (const row of metrics.rows) {
            expect(row.actionsTop, `${row.nameText} actions stacked below info`).toBeGreaterThanOrEqual(row.infoBottom - 1);
            expect(row.infoWidth, `${row.nameText} full readable width`).toBeGreaterThanOrEqual(row.rowInnerWidth - 2);
            expect(row.nameScrollWidth, `${row.nameText} no horizontal clipping`).toBeLessThanOrEqual(row.nameClientWidth + 1);
            expect(row.buttons.length).toBeGreaterThanOrEqual(1);
            for (const btn of row.buttons) {
              expect(btn.width, `${row.nameText} button ${btn.text} width >= 44`).toBeGreaterThanOrEqual(44);
              expect(btn.height, `${row.nameText} button ${btn.text} height >= 44`).toBeGreaterThanOrEqual(44);
              expect(btn.left, `${row.nameText} button ${btn.text} within row left`).toBeGreaterThanOrEqual(row.rowLeft - 1);
              expect(btn.right, `${row.nameText} button ${btn.text} within row right`).toBeLessThanOrEqual(row.rowRight + 1);
            }
          }
        }
        await applyTextSpacing(false);
      }

      // Desktop layout keeps rows readable with 44x44px touch targets and zero overflow
      await page.setViewportSize({ width: 1280, height: 800 });
      const desktop = await measureRows();
      expect(desktop.pageOverflow).toBe(false);
      expect(desktop.scrollBodyOverflow).toBe(false);
      for (const row of desktop.rows) {
        expect(row.infoWidth).toBeGreaterThanOrEqual(160);
        expect(row.nameScrollWidth).toBeLessThanOrEqual(row.nameClientWidth + 1);
        for (const btn of row.buttons) {
          expect(btn.width).toBeGreaterThanOrEqual(44);
          expect(btn.height).toBeGreaterThanOrEqual(44);
          expect(btn.left).toBeGreaterThanOrEqual(row.rowLeft - 1);
          expect(btn.right).toBeLessThanOrEqual(row.rowRight + 1);
        }
      }
    } finally {
      await server.close();
    }
  });

  test('landscape host side rail and pinned top guest status banner stay above fold across mobile viewports', async ({ browser }) => {
    const server = await startFreshServer();
    const hostContext = await browser.newContext({ viewport: { width: 844, height: 390 } });
    const guestContext = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();
    try {
      await hostPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await hostPage.fill('#playerNameInput', 'RailHost');
      await hostPage.click('#joinBtn');
      await expect(hostPage.locator('#lobbyScreen.active.is-host')).toBeVisible();

      // Host landscape checks at 844x390 and 640x360
      for (const vp of [
        { width: 844, height: 390 },
        { width: 640, height: 360 },
      ]) {
        await hostPage.setViewportSize(vp);
        const hostMetrics = await hostPage.evaluate(() => {
          const scrollBody = document.getElementById('lobbyScrollBody');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          const tabs = document.getElementById('hostTabsBar');
          const controls = document.getElementById('hostLobbyControls');
          const scrollRect = scrollBody.getBoundingClientRect();
          const dockRect = dock.getBoundingClientRect();
          const tabsRect = tabs.getBoundingClientRect();
          const controlsRect = controls.getBoundingClientRect();
          const buttons = ['#tabBtnRace', '#tabBtnSettings', '#openDrawBtn', '#startRaceBtn'].map((sel) => {
            const el = document.querySelector(sel);
            const r = el.getBoundingClientRect();
            return {
              sel,
              width: r.width,
              height: r.height,
              top: r.top,
              bottom: r.bottom,
              right: r.right,
              clipped: el.scrollWidth > el.clientWidth + 1,
            };
          });
          return {
            visibleAboveFold: dockRect.top >= 0 && dockRect.bottom <= window.innerHeight + 1,
            scrollDistanceToSeeDock: Math.max(0, Math.round(dockRect.bottom - window.innerHeight)),
            noOverlap: dockRect.left >= scrollRect.right - 1,
            tabsAboveControls: tabsRect.bottom <= controlsRect.top + 1,
            hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            buttons,
          };
        });
        expect(hostMetrics.visibleAboveFold).toBe(true);
        expect(hostMetrics.scrollDistanceToSeeDock).toBe(0);
        expect(hostMetrics.noOverlap).toBe(true);
        expect(hostMetrics.tabsAboveControls).toBe(true);
        expect(hostMetrics.hasHorizontalOverflow).toBe(false);
        for (const btn of hostMetrics.buttons) {
          expect(btn.height, `${btn.sel} height at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(44);
          expect(btn.bottom, `${btn.sel} above fold at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(hostMetrics.viewportHeight + 1);
          expect(btn.right, `${btn.sel} within viewport at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(hostMetrics.viewportWidth + 1);
          expect(btn.clipped, `${btn.sel} label not clipped at ${vp.width}x${vp.height}`).toBe(false);
        }
      }

      // Guest joins so host #startRaceBtn is enabled, then verify monotonic downward Tab order in landscape dock
      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'BannerGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#guestLobbyNotice')).toBeVisible();

      if (await hostPage.locator('#startRaceBtn').isDisabled()) {
        await hostPage.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      }
      await expect(hostPage.locator('#startRaceBtn')).toBeEnabled();

      const expectedDockOrder = ['tabBtnRace', 'openDrawBtn', 'startRaceBtn'];
      for (const vp of [
        { width: 667, height: 375 },
        { width: 844, height: 390 },
      ]) {
        await hostPage.setViewportSize(vp);
        await hostPage.locator('#tabBtnRace').focus();
        const tabTrace = [];
        for (let step = 0; step < expectedDockOrder.length; step++) {
          const active = await hostPage.evaluate(() => {
            const el = document.activeElement;
            const rect = el ? el.getBoundingClientRect() : null;
            return {
              id: el ? el.id : null,
              top: rect ? rect.top : null,
              bottom: rect ? rect.bottom : null,
            };
          });
          tabTrace.push(active);
          if (step < expectedDockOrder.length - 1) {
            await hostPage.keyboard.press('Tab');
          }
        }
        expect(
          tabTrace.map((item) => item.id),
          `landscape host dock Tab order at ${vp.width}x${vp.height}`
        ).toEqual(expectedDockOrder);
        for (let i = 1; i < tabTrace.length; i++) {
          expect(
            tabTrace[i].top,
            `Tab step ${tabTrace[i - 1].id} -> ${tabTrace[i].id} must not jump upward at ${vp.width}x${vp.height}`
          ).toBeGreaterThanOrEqual(tabTrace[i - 1].top - 1);
        }
        expect(tabTrace[1].top, `#openDrawBtn below #tabBtnRace at ${vp.width}x${vp.height}`).toBeGreaterThan(tabTrace[0].top);
        expect(tabTrace[2].top, `#startRaceBtn below #openDrawBtn at ${vp.width}x${vp.height}`).toBeGreaterThan(tabTrace[1].top);
      }

      // Host opens track editor
      await hostPage.click('#openDrawBtn');
      await expect(hostPage.locator('#drawScreen.active')).toBeVisible();
      await expect(guestPage.locator('#guestLobbyNotice.is-editing-track')).toContainText('Hostitel právě kreslí trať…');

      for (const vp of [
        { width: 360, height: 640 },
        { width: 390, height: 844 },
        { width: 640, height: 360 },
        { width: 844, height: 390 },
      ]) {
        await guestPage.setViewportSize(vp);
        await guestPage.click('#tabBtnRace');
        await expect(guestPage.locator('#tabRace.active')).toBeVisible();
        const isLandscape = vp.width > vp.height && vp.height <= 500;
        const guestMetrics = await guestPage.evaluate(() => {
          const notice = document.getElementById('guestLobbyNotice');
          const scrollBody = document.getElementById('lobbyScrollBody');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          const inviteDock = document.getElementById('lobbyInviteDock');
          const hostTabs = document.getElementById('hostTabsBar');
          const settingsTab = document.getElementById('tabBtnSettings');
          const guestSetupTab = document.getElementById('tabBtnGuestSetup');
          const hostControls = document.getElementById('hostLobbyControls');
          const card = document.querySelector('#lobbyScreen > .card');
          const noticeRect = notice.getBoundingClientRect();
          const scrollRect = scrollBody.getBoundingClientRect();
          const dockRect = dock.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          const inviteRect = inviteDock.getBoundingClientRect();
          return {
            visibleWithoutScroll: noticeRect.height > 0 && noticeRect.top >= 0 && noticeRect.bottom <= window.innerHeight + 1,
            aboveScrollBody: noticeRect.bottom <= scrollRect.top + 1,
            hostControlsHidden: getComputedStyle(hostTabs).display !== 'none'
              && guestSetupTab.hidden === false
              && settingsTab.hidden === true
              && getComputedStyle(hostControls).display === 'none',
            inviteDockInTabRace: !inviteDock.hidden && Boolean(scrollBody.contains(inviteDock)) && inviteRect.height > 0,
            dockBelowScrollBody: scrollRect.bottom <= dockRect.top + 1,
            dockRightOfScrollBody: dockRect.left >= scrollRect.right - 1,
            scrollUsesFullCardWidth: scrollRect.width >= cardRect.width - 40,
            hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
          };
        });
        expect(guestMetrics.visibleWithoutScroll, `guest banner above fold at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.aboveScrollBody, `guest banner above scroll body at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.hostControlsHidden, `guest host controls hidden & guest tabs visible at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.inviteDockInTabRace, `guest invite dock visible inside #tabRace at ${vp.width}x${vp.height}`).toBe(true);
        if (isLandscape) {
          expect(guestMetrics.dockRightOfScrollBody, `guest landscape dock sits in right rail at ${vp.width}x${vp.height}`).toBe(true);
        } else {
          expect(guestMetrics.dockBelowScrollBody, `guest portrait dock sits below scroll body at ${vp.width}x${vp.height}`).toBe(true);
          expect(guestMetrics.scrollUsesFullCardWidth, `guest portrait scroll body full width at ${vp.width}x${vp.height}`).toBe(true);
        }
        expect(guestMetrics.hasHorizontalOverflow, `guest no horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
      }

      // Scrolling #lobbyScrollBody to the bottom on 360x640 keeps #guestLobbyNotice pinned at the top
      await guestPage.setViewportSize({ width: 360, height: 640 });
      const pinnedAfterScroll = await guestPage.evaluate(() => {
        const notice = document.getElementById('guestLobbyNotice');
        const scrollBody = document.getElementById('lobbyScrollBody');
        const beforeTop = notice.getBoundingClientRect().top;
        scrollBody.scrollTop = scrollBody.scrollHeight;
        const afterRect = notice.getBoundingClientRect();
        return {
          didScroll: scrollBody.scrollTop > 0,
          topDelta: Math.abs(afterRect.top - beforeTop),
          stillVisible: afterRect.top >= 0 && afterRect.bottom <= window.innerHeight + 1,
        };
      });
      expect(pinnedAfterScroll.didScroll).toBe(true);
      expect(pinnedAfterScroll.topDelta).toBeLessThanOrEqual(1);
      expect(pinnedAfterScroll.stillVisible).toBe(true);
    } finally {
      await guestContext.close();
      await hostContext.close();
      await server.close();
    }
  });

  test('compacts portrait lobby chrome, promotes #soloAddBotBtn above the fold, and keeps #lobbyInviteDock inline in #tabRace', async ({ page, browser }) => {
    const server = await startFreshServer();
    let guestContext = null;
    try {
      const portraitViewports = [
        { width: 360, height: 640 },
        { width: 390, height: 844 },
      ];

      async function assertInlineInviteAndTargets(targetPage, vp, isHostRole) {
        await targetPage.setViewportSize(vp);
        const metrics = await targetPage.evaluate((hostRole) => {
          const inviteDock = document.getElementById('lobbyInviteDock');
          const tabRace = document.getElementById('tabRace');
          const inviteBtn = document.getElementById('inviteBtn');
          const qrBtn = document.getElementById('qrBtn');
          const scrollBody = document.getElementById('lobbyScrollBody');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          const title = document.getElementById('lobbyTitle');
          const exitBtn = document.getElementById('lobbyExitBtn');
          const pills = document.getElementById('summaryPills');
          const ir = inviteBtn.getBoundingClientRect();
          const qr = qrBtn.getBoundingClientRect();
          const sr = scrollBody.getBoundingClientRect();
          const dr = dock.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          const er = exitBtn.getBoundingClientRect();
          const pillRows = new Set(Array.from(pills.querySelectorAll('.pill')).map((p) => Math.round(p.getBoundingClientRect().top))).size;
          return {
            inviteDockHidden: inviteDock.hidden,
            inviteInTabRace: Boolean(tabRace.contains(inviteDock) && !dock.contains(inviteDock)),
            invite: { width: ir.width, height: ir.height },
            qr: { width: qr.width, height: qr.height },
            exitBtn: { width: er.width, height: er.height },
            titleSingleLine: tr.height <= 46,
            pillRows,
            scrollBottom: sr.bottom,
            dockTop: dr.top,
            dockHeight: dr.height,
            dockDisplay: getComputedStyle(dock).display,
            hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
            hostRole,
          };
        }, isHostRole);
        expect(metrics.inviteDockHidden).toBe(false);
        expect(metrics.inviteInTabRace).toBe(true);
        expect(metrics.titleSingleLine).toBe(true);
        expect(metrics.pillRows).toBe(1);
        expect(metrics.hasHorizontalOverflow).toBe(false);
        for (const btn of [metrics.invite, metrics.qr, metrics.exitBtn]) {
          expect(btn.width).toBeGreaterThanOrEqual(44);
          expect(btn.height).toBeGreaterThanOrEqual(44);
        }
        if (isHostRole) {
          expect(metrics.dockHeight).toBeLessThanOrEqual(120);
          expect(metrics.scrollBottom).toBeLessThanOrEqual(metrics.dockTop + 1);
        } else {
          expect(metrics.dockDisplay).not.toBe('none');
          expect(metrics.dockHeight).toBeLessThanOrEqual(80);
          expect(metrics.scrollBottom).toBeLessThanOrEqual(metrics.dockTop + 1);
        }
        return metrics;
      }

      // 1. Default host lobby (5 players: host + 4 bots)
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'CompactHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      for (const vp of portraitViewports) {
        await assertInlineInviteAndTargets(page, vp, true);
        // Settings tab hides #lobbyInviteDock and keeps compact dock height
        await page.click('#tabBtnSettings');
        await expect(page.locator('#tabSettings.active')).toBeVisible();
        const settingsDock = await page.evaluate(() => {
          const inviteDock = document.getElementById('lobbyInviteDock');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          return {
            inviteDockHidden: inviteDock.hidden,
            dockHeight: dock.getBoundingClientRect().height,
          };
        });
        expect(settingsDock.inviteDockHidden).toBe(true);
        expect(settingsDock.dockHeight).toBeLessThanOrEqual(120);
        await page.click('#tabBtnRace');
        await expect(page.locator('#tabRace.active')).toBeVisible();
      }

      // 2. Solo host lobby (0 bots) at 360x640: #soloAddBotBtn completely above .lobby-bottom-dock at scroll 0
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();
      await page.click('button.bot-count-btn[data-bots="0"]');
      await expect(page.locator('#playerCountLabel')).toHaveText('1');
      await page.click('#tabBtnRace');
      await expect(page.locator('#tabRace.active')).toBeVisible();

      await page.setViewportSize({ width: 360, height: 640 });
      const soloCompact = await page.evaluate(() => {
        const scrollBody = document.getElementById('lobbyScrollBody');
        scrollBody.scrollTop = 0;
        const soloBtn = document.getElementById('soloAddBotBtn');
        const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
        const carGrid = document.getElementById('carModelGrid');
        const sr = soloBtn.getBoundingClientRect();
        const dr = dock.getBoundingClientRect();
        const cr = carGrid.getBoundingClientRect();
        return {
          soloBottom: sr.bottom,
          soloHeight: sr.height,
          soloWidth: sr.width,
          dockTop: dr.top,
          dockHeight: dr.height,
          carGridBottom: cr.bottom,
        };
      });
      expect(soloCompact.soloWidth).toBeGreaterThanOrEqual(44);
      expect(soloCompact.soloHeight).toBeGreaterThanOrEqual(44);
      expect(soloCompact.soloBottom).toBeLessThanOrEqual(soloCompact.dockTop);
      expect(soloCompact.carGridBottom).toBeLessThanOrEqual(soloCompact.dockTop);
      expect(soloCompact.dockHeight).toBeLessThanOrEqual(120);

      // 3. Landscape 844x390 preserves two-column side-rail layout
      await page.setViewportSize({ width: 844, height: 390 });
      const landscapeSolo = await page.evaluate(() => {
        const scrollBody = document.getElementById('lobbyScrollBody');
        const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
        const soloBtn = document.getElementById('soloAddBotBtn');
        return {
          dockRightOfScroll: dock.getBoundingClientRect().left >= scrollBody.getBoundingClientRect().right - 1,
          soloVisible: soloBtn.getBoundingClientRect().height >= 44,
          hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      expect(landscapeSolo.dockRightOfScroll).toBe(true);
      expect(landscapeSolo.soloVisible).toBe(true);
      expect(landscapeSolo.hasHorizontalOverflow).toBe(false);

      // 4. Guest lobby
      guestContext = await browser.newContext({ viewport: portraitViewports[0] });
      const guestPage = await guestContext.newPage();
      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'CompactGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#guestLobbyNotice')).toBeVisible();
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsPanel')).toBeVisible();
      await expect(guestPage.locator('#tabBtnGuestSetup')).toBeVisible();
      await expect(guestPage.locator('#tabBtnRace')).toBeVisible();
      await expect(guestPage.locator('#tabBtnSettings')).toBeHidden();
      await expect(guestPage.locator('#hostLobbyControls')).toBeHidden();

      // Switch guest to Závod tab to verify invite controls in lower-55% thumb zone
      await guestPage.click('#tabBtnRace');
      await expect(guestPage.locator('#tabRace.active')).toBeVisible();

      for (const vp of portraitViewports) {
        await assertInlineInviteAndTargets(guestPage, vp, false);
      }
    } finally {
      if (guestContext) await guestContext.close();
      await server.close();
    }
  });

  test('mirrors landscape host lobby action rail to left column under right-hand steering while keeping guest full-width stacking', async ({ browser }) => {
    const server = await startFreshServer();
    const hostContext = await browser.newContext({ viewport: { width: 844, height: 390 } });
    const guestContext = await browser.newContext({ viewport: { width: 844, height: 390 } });
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();
    try {
      await hostPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await hostPage.fill('#playerNameInput', 'HandHost');
      await hostPage.click('#joinBtn');
      await expect(hostPage.locator('#lobbyScreen.active.is-host')).toBeVisible();

      // Default left-hand steering keeps host dock on the right column
      const defaultOrder = await hostPage.evaluate(() => {
        const scrollRect = document.getElementById('lobbyScrollBody').getBoundingClientRect();
        const dockRect = document.querySelector('#lobbyScreen .lobby-bottom-dock').getBoundingClientRect();
        return {
          hand: document.body.dataset.hand,
          dockRightOfScroll: dockRect.left >= scrollRect.right - 1,
        };
      });
      expect(defaultOrder.hand).toBe('left');
      expect(defaultOrder.dockRightOfScroll).toBe(true);

      // Toggle Volant vpravo in host settings
      await hostPage.click('#tabBtnSettings');
      await expect(hostPage.locator('#tabSettings.active')).toBeVisible();
      await hostPage.click('#personalPrefsDetails summary');
      await hostPage.click('#personalPrefsDetails .hand-layout-btn[data-hand-layout="right"]');
      await expect(hostPage.locator('body')).toHaveAttribute('data-hand', 'right');
      await hostPage.click('#tabBtnRace');
      await expect(hostPage.locator('#tabRace.active')).toBeVisible();

      // Verify mirrored host layout across 844x390 and 640x360 and across all lobby tabs
      for (const vp of [
        { width: 844, height: 390 },
        { width: 640, height: 360 },
      ]) {
        await hostPage.setViewportSize(vp);
        let baselineDockWidth = null;

        for (const tabBtnSel of ['#tabBtnRace', '#tabBtnSettings', '#tabBtnTracks']) {
          const tabBtn = hostPage.locator(tabBtnSel);
          if (!(await tabBtn.isVisible())) continue;
          await tabBtn.click();

          const metrics = await hostPage.evaluate(() => {
            const card = document.querySelector('#lobbyScreen > .card');
            const title = document.getElementById('lobbyTitle');
            const scrollBody = document.getElementById('lobbyScrollBody');
            const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
            const openDrawBtn = document.getElementById('openDrawBtn');
            const startRaceBtn = document.getElementById('startRaceBtn');
            const cardRect = card.getBoundingClientRect();
            const titleRect = title.getBoundingClientRect();
            const scrollRect = scrollBody.getBoundingClientRect();
            const dockRect = dock.getBoundingClientRect();
            const drawRect = openDrawBtn.getBoundingClientRect();
            const startRect = startRaceBtn.getBoundingClientRect();
            const scrollStyle = getComputedStyle(scrollBody);
            return {
              dockWidth: Math.round(dockRect.width),
              dockLeftOfScroll: dockRect.right <= scrollRect.left + 1,
              dockWithinViewport: dockRect.left >= 0 && dockRect.top >= 0 && dockRect.bottom <= window.innerHeight + 1,
              scrollWithinViewport: scrollRect.right <= window.innerWidth + 1,
              titleSpansCard: titleRect.width >= cardRect.width - 32,
              scrollPaddingLeft: parseFloat(scrollStyle.paddingLeft) || 0,
              scrollPaddingRight: parseFloat(scrollStyle.paddingRight) || 0,
              openDrawClipped: openDrawBtn.scrollWidth > openDrawBtn.clientWidth + 1 || drawRect.right > dockRect.right + 1 || drawRect.bottom > window.innerHeight + 1,
              startRaceClipped: startRaceBtn.scrollWidth > startRaceBtn.clientWidth + 1 || startRect.right > dockRect.right + 1 || startRect.bottom > window.innerHeight + 1,
              hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
            };
          });

          expect(metrics.dockLeftOfScroll, `dock left of scroll at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(true);
          expect(metrics.dockWithinViewport, `dock within viewport at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(true);
          expect(metrics.scrollWithinViewport, `scroll within viewport at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(true);
          expect(metrics.titleSpansCard, `title spans card at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(true);
          expect(metrics.scrollPaddingLeft, `mirrored scroll left padding at ${vp.width}x${vp.height}`).toBe(4);
          expect(metrics.scrollPaddingRight, `mirrored scroll right padding at ${vp.width}x${vp.height}`).toBe(0);
          expect(metrics.openDrawClipped, `#openDrawBtn not clipped at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(false);
          expect(metrics.startRaceClipped, `#startRaceBtn not clipped at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(false);
          expect(metrics.hasHorizontalOverflow, `no horizontal overflow at ${vp.width}x${vp.height} (${tabBtnSel})`).toBe(false);

          if (baselineDockWidth === null) {
            baselineDockWidth = metrics.dockWidth;
          } else {
            expect(Math.abs(metrics.dockWidth - baselineDockWidth), `dock width stable across tabs at ${vp.width}x${vp.height} (${tabBtnSel})`).toBeLessThanOrEqual(1);
          }
        }
      }

      // Guest joins and enables Volant vpravo -> guest landscape lobby also mirrors side rail to left column
      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'HandGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#lobbyScreen')).not.toHaveClass(/is-host/);
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await guestPage.click('#guestPersonalPrefsPanel .hand-layout-btn[data-hand-layout="right"]');
      await expect(guestPage.locator('body')).toHaveAttribute('data-hand', 'right');

      for (const vp of [
        { width: 844, height: 390 },
        { width: 640, height: 360 },
      ]) {
        await guestPage.setViewportSize(vp);
        const guestMetrics = await guestPage.evaluate(() => {
          const scrollBody = document.getElementById('lobbyScrollBody');
          const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
          const scrollRect = scrollBody.getBoundingClientRect();
          const dockRect = dock.getBoundingClientRect();
          return {
            dockLeftOfScroll: dockRect.right <= scrollRect.left + 1,
            dockWithinViewport: dockRect.left >= 0 && dockRect.top >= 0 && dockRect.bottom <= window.innerHeight + 1,
            scrollWithinViewport: scrollRect.right <= window.innerWidth + 1,
            hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
          };
        });
        expect(guestMetrics.dockLeftOfScroll, `guest dock left of scroll at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.dockWithinViewport, `guest dock within viewport at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.scrollWithinViewport, `guest scroll within viewport at ${vp.width}x${vp.height}`).toBe(true);
        expect(guestMetrics.hasHorizontalOverflow, `guest no horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
      }

      // Switching host back to Volant vlevo restores dock to right column
      await hostPage.setViewportSize({ width: 844, height: 390 });
      await hostPage.click('#tabBtnSettings');
      await expect(hostPage.locator('#tabSettings.active')).toBeVisible();
      await hostPage.click('#personalPrefsDetails .hand-layout-btn[data-hand-layout="left"]');
      await expect(hostPage.locator('body')).toHaveAttribute('data-hand', 'left');
      const restoredRight = await hostPage.evaluate(() => {
        const scrollRect = document.getElementById('lobbyScrollBody').getBoundingClientRect();
        const dockRect = document.querySelector('#lobbyScreen .lobby-bottom-dock').getBoundingClientRect();
        return dockRect.left >= scrollRect.right - 1;
      });
      expect(restoredRight).toBe(true);
    } finally {
      await guestContext.close();
      await hostContext.close();
      await server.close();
    }
  });

  test('guest lobby defaults to Moje auto a ovládání with above-fold car/control pickers, landscape 2-col dock, ARIA keyboard tabs, and focus-safe host promotion', async ({ browser }) => {
    const server = await startFreshServer();
    const hostContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();
    try {
      await hostPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await hostPage.fill('#playerNameInput', 'RoomHost');
      await hostPage.click('#joinBtn');
      await expect(hostPage.locator('#lobbyScreen.active.is-host')).toBeVisible();

      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'RoomGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();

      const viewports = [
        { width: 360, height: 640 },
        { width: 390, height: 844 },
        { width: 667, height: 375 },
        { width: 844, height: 390 },
      ];

      for (const roomSize of [4, 8]) {
        const botsNeeded = roomSize - 2;
        await hostPage.click('#tabBtnSettings');
        await hostPage.click(`button.bot-count-btn[data-bots="${botsNeeded}"]`);
        await hostPage.click('#tabBtnRace');
        await expect(guestPage.locator('#playerCountLabel')).toHaveText(String(roomSize));

        for (const vp of viewports) {
          await guestPage.setViewportSize(vp);
          await guestPage.click('#tabBtnGuestSetup');
          await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();

          const isLandscape = vp.width > vp.height && vp.height <= 500;
          const m = await guestPage.evaluate(() => {
            const scrollBody = document.getElementById('lobbyScrollBody');
            const carGrid = document.getElementById('carModelGrid');
            const autoGas = document.getElementById('autoGasToggleGuest');
            const dock = document.querySelector('#lobbyScreen .lobby-bottom-dock');
            const sbRect = scrollBody.getBoundingClientRect();
            const visPct = (el) => {
              const r = el.getBoundingClientRect();
              const top = Math.max(r.top, sbRect.top, 0);
              const bot = Math.min(r.bottom, sbRect.bottom, window.innerHeight);
              return r.height > 0 ? Math.round((Math.max(0, bot - top) / r.height) * 100) : 0;
            };
            const interactive = Array.from(document.querySelectorAll('#tabGuestSetup button, #hostTabsBar .tab-btn:not([hidden])'));
            const minTouch = interactive.reduce((acc, el) => {
              const r = el.getBoundingClientRect();
              return Math.min(acc, Math.round(r.height), Math.round(r.width));
            }, 999);
            return {
              scrollBodyH: Math.round(sbRect.height),
              overflowRatio: scrollBody.scrollHeight / Math.max(1, scrollBody.clientHeight),
              carGridVisPct: visPct(carGrid),
              autoGasVisPct: visPct(autoGas),
              dockRightOfScroll: dock.getBoundingClientRect().left >= sbRect.right - 1,
              minTouch,
            };
          });
          expect(m.carGridVisPct, `${roomSize}-car #carModelGrid 100% visible at ${vp.width}x${vp.height}`).toBe(100);
          expect(m.autoGasVisPct, `${roomSize}-car #autoGasToggleGuest 100% visible at ${vp.width}x${vp.height}`).toBe(100);
          expect(m.minTouch, `>=44px touch targets at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(44);
          if (isLandscape) {
            expect(m.dockRightOfScroll, `landscape dock in right rail at ${vp.width}x${vp.height}`).toBe(true);
            expect(m.overflowRatio, `landscape overflow < 1.2x at ${vp.width}x${vp.height}`).toBeLessThan(1.2);
            if (vp.width === 667 && vp.height === 375) {
              expect(m.scrollBodyH, '#lobbyScrollBody > 270px on 667x375').toBeGreaterThan(270);
            }
          }
        }
      }

      // Keyboard navigation (ArrowRight, ArrowLeft, End, Home) + ARIA semantics + scroll reset on Závod
      await guestPage.setViewportSize({ width: 390, height: 844 });
      await guestPage.locator('#tabBtnGuestSetup').focus();
      await guestPage.keyboard.press('ArrowRight');
      await expect(guestPage.locator('#tabBtnRace')).toBeFocused();
      await expect(guestPage.locator('#tabBtnRace')).toHaveAttribute('aria-selected', 'true');
      await expect(guestPage.locator('#tabBtnGuestSetup')).toHaveAttribute('aria-selected', 'false');
      await expect(guestPage.locator('#tabRace.active')).toBeVisible();
      await expect(guestPage.locator('#summaryPills')).toBeVisible();
      await expect(guestPage.locator('#playersList')).toBeVisible();
      await expect(guestPage.locator('#lobbyTrackCanvas')).toBeVisible();
      await expect(guestPage.locator('#lobbyInviteDock')).toBeVisible();

      await guestPage.keyboard.press('Home');
      await expect(guestPage.locator('#tabBtnGuestSetup')).toBeFocused();
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await guestPage.keyboard.press('End');
      await expect(guestPage.locator('#tabBtnRace')).toBeFocused();
      await guestPage.keyboard.press('ArrowLeft');
      await expect(guestPage.locator('#tabBtnGuestSetup')).toBeFocused();

      // Promoting guest to host (host leaves) switches to host tabs cleanly without orphaned pane or lost focus
      await hostPage.click('#lobbyExitBtn');
      await hostPage.click('#lobbyExitBtn');
      await expect(guestPage.locator('#lobbyScreen.active.is-host')).toBeVisible({ timeout: 5000 });
      await expect(guestPage.locator('#tabBtnGuestSetup')).toBeHidden();
      await expect(guestPage.locator('#tabBtnRace')).toBeVisible();
      await expect(guestPage.locator('#tabBtnSettings')).toBeVisible();
      await expect(guestPage.locator('#tabRace.active')).toBeVisible();
      await expect(guestPage.locator('#tabGuestSetup')).toBeHidden();
      await expect(guestPage.locator('#carModelGrid')).toBeVisible();
      const promotedFocusId = await guestPage.evaluate(() => document.activeElement?.id || '');
      expect(['tabBtnRace', 'lobbyTitle']).toContain(promotedFocusId);
    } finally {
      await guestContext.close();
      await hostContext.close();
      await server.close();
    }
  });
});

test.describe('Vector lobby preview & deferred race asset loading', () => {
  test('lobby entry & biome switching fetch 0 biome assets and staggered race load triggers at most 1 post-load rebake', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    const biomeRequests = [];
    let staggeredAssetIndex = 0;

    // Count full-world offscreen canvas bakes (1600x900 or 2400x1350) by observing CanvasRenderingContext2D.fillRect on offscreen canvases
    await page.addInitScript(() => {
      window.__perfCounters = { fullWorldCanvasCreations: 0, fullWorldBakes: 0 };
      const origCreate = document.createElement.bind(document);
      document.createElement = function (tag, opts) {
        const el = origCreate(tag, opts);
        if (String(tag).toLowerCase() === 'canvas') {
          const origGetCtx = el.getContext.bind(el);
          el.getContext = function (type, ctxOpts) {
            const ctx = origGetCtx(type, ctxOpts);
            if (type === '2d' && ctx && !ctx.__bakeHooked) {
              ctx.__bakeHooked = true;
              const origFillRect = ctx.fillRect.bind(ctx);
              ctx.fillRect = function (x, y, w, h) {
                if (!el.isConnected && ((el.width === 1600 && el.height === 900) || (el.width === 2400 && el.height === 1350))) {
                  if (x === 0 && y === 0 && w === el.width && h === el.height && !el.__countedThisFrame) {
                    el.__countedThisFrame = true;
                    window.__perfCounters.fullWorldBakes++;
                    queueMicrotask(() => { el.__countedThisFrame = false; });
                  }
                }
                return origFillRect(x, y, w, h);
              };
            }
            return ctx;
          };
        }
        return el;
      };
    });

    await page.route('**/assets/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/assets/textures/') || url.includes('/assets/props/')) {
        biomeRequests.push(url);
        const delayMs = 100 * (++staggeredAssetIndex);
        await new Promise((r) => setTimeout(r, delayMs));
      }
      await route.continue();
    });

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'PerfTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(150);

      // 1. Lobby entry: 0 biome texture/prop requests & 0 full-world bakes
      expect(biomeRequests).toEqual([]);
      const afterLobby = await page.evaluate(() => ({
        bakes: window.__perfCounters.fullWorldBakes,
        lazyCount: document.querySelectorAll('#carModelGrid img[loading="lazy"]').length,
        eagerCount: document.querySelectorAll('#carModelGrid img[loading="eager"]').length,
        previewAria: document.getElementById('lobbyTrackCanvas').getAttribute('aria-label') || ''
      }));
      expect(afterLobby.bakes).toBe(0);
      expect(afterLobby.lazyCount).toBe(8);
      expect(afterLobby.eagerCount).toBe(0);
      expect(afterLobby.previewAria).toContain('připravena');

      // 2. Switch biomes in lobby (Europe -> Desert -> Monaco): 0 biome requests & 0 full-world bakes
      await page.click('#tabBtnSettings');
      await page.click('.biome-btn[data-biome="desert"]');
      await page.waitForTimeout(80);
      await page.click('.biome-btn[data-biome="monaco"]');
      await page.waitForTimeout(80);
      expect(biomeRequests).toEqual([]);
      const afterSwitchBakes = await page.evaluate(() => window.__perfCounters.fullWorldBakes);
      expect(afterSwitchBakes).toBe(0);

      // 3. Open draw screen: 0 biome requests & 0 full-world bakes
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(80);
      expect(biomeRequests).toEqual([]);
      expect(await page.evaluate(() => window.__perfCounters.fullWorldBakes)).toBe(0);
      await page.click('#cancelDrawBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

      // 4. Start race under 100 ms staggered Monaco asset responses (7 assets => ~700 ms total)
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(1100);

      expect(biomeRequests.length).toBe(7);
      const afterRaceBakes = await page.evaluate(() => window.__perfCounters.fullWorldBakes);
      // Initial fallback bake (1) + at most 1 post-load settled batch rebake => <= 2 total
      expect(afterRaceBakes).toBeGreaterThanOrEqual(1);
      expect(afterRaceBakes).toBeLessThanOrEqual(2);
    } finally {
      await closeServer();
    }
  });

  test('normal race entry performs exactly 1 full-world bake with batched curb strokes and zero world-canvas radial gradients', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    await page.addInitScript(() => {
      window.__bakeMetrics = {
        bakes: [],
        worldRadialGradients: 0,
        floodlightSpriteGradients: 0
      };
      const origCreate = document.createElement.bind(document);
      document.createElement = function (tag, opts) {
        const el = origCreate(tag, opts);
        if (String(tag).toLowerCase() === 'canvas') {
          const origGetCtx = el.getContext.bind(el);
          el.getContext = function (type, ctxOpts) {
            const ctx = origGetCtx(type, ctxOpts);
            if (type === '2d' && ctx && !ctx.__metricsHooked) {
              ctx.__metricsHooked = true;
              let activeBake = null;
              const isWorld = () => !el.isConnected && ((el.width === 1600 && el.height === 900) || (el.width === 2400 && el.height === 1350));
              const origFillRect = ctx.fillRect.bind(ctx);
              ctx.fillRect = function (x, y, w, h) {
                if (isWorld() && x === 0 && y === 0 && w === el.width && h === el.height && !activeBake) {
                  activeBake = { strokes: 0, fills: 0, radialGradients: 0 };
                  queueMicrotask(() => {
                    if (activeBake) {
                      window.__bakeMetrics.bakes.push(activeBake);
                      activeBake = null;
                    }
                  });
                }
                return origFillRect(x, y, w, h);
              };
              const origStroke = ctx.stroke.bind(ctx);
              ctx.stroke = function (...args) {
                if (activeBake) activeBake.strokes++;
                return origStroke(...args);
              };
              const origFill = ctx.fill.bind(ctx);
              ctx.fill = function (...args) {
                if (activeBake) activeBake.fills++;
                return origFill(...args);
              };
              const origCRG = ctx.createRadialGradient.bind(ctx);
              ctx.createRadialGradient = function (...args) {
                if (activeBake) {
                  activeBake.radialGradients++;
                  window.__bakeMetrics.worldRadialGradients++;
                } else if (!el.isConnected && el.width === 164 && el.height === 164) {
                  window.__bakeMetrics.floodlightSpriteGradients++;
                }
                return origCRG(...args);
              };
            }
            return ctx;
          };
        }
        return el;
      };
    });

    try {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'BatchTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });
      await page.click('#tabBtnSettings');
      await page.click('.biome-btn[data-biome="desert"]');
      await page.waitForTimeout(80);
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(1000);

      const metrics = await page.evaluate(() => window.__bakeMetrics);
      expect(metrics.bakes.length).toBe(1);
      expect(metrics.bakes[0].strokes).toBeLessThan(25);
      expect(metrics.bakes[0].radialGradients).toBe(0);
      expect(metrics.worldRadialGradients).toBe(0);
      expect(metrics.floodlightSpriteGradients).toBeLessThanOrEqual(1);
    } finally {
      await closeServer();
    }
  });
});

test.describe('Focus-safe hide and disable handoff across all 5 control families', () => {
  async function startMockedServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  async function readActiveElement(page) {
    return page.evaluate(() => {
      const el = document.activeElement;
      return {
        tagName: el ? el.tagName : null,
        id: el ? el.id : null,
        className: el && typeof el.className === 'string' ? el.className : '',
        dataBots: el && el.dataset ? el.dataset.bots || null : null,
        ariaPressed: el ? el.getAttribute('aria-pressed') : null,
        dataTrackId: el && el.dataset ? el.dataset.trackId || null : null,
      };
    });
  }

  test('Join #logoutBtn and Lobby #addOneBotBtn preserve logical focus on keyboard activation', async ({ page }) => {
    const server = await startMockedServer();
    try {
      await page.addInitScript(() => {
        localStorage.setItem('f1DrivingAuthTokenV11', 'test-jwt-token');
      });
      await page.route('**/api/profile', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { id: 'user-1', email: 'driver@example.com', display_name: 'FocusDriver' },
            prefs: {},
          }),
        });
      });

      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#joinScreen.active')).toBeVisible();
      await expect(page.locator('#authStatusRow')).toBeVisible();
      await expect(page.locator('#logoutBtn')).toBeVisible();

      // 1. #logoutBtn activated with Enter transfers focus to #googleLoginBtn (never BODY)
      await page.locator('#logoutBtn').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#authStatusRow')).toBeHidden();
      await expect(page.locator('#googleLoginBtn')).toBeVisible();
      const afterLogout = await readActiveElement(page);
      expect(afterLogout.tagName).not.toBe('BODY');
      expect(afterLogout.id).toBe('googleLoginBtn');

      // Join lobby as solo host
      await page.fill('#playerNameInput', 'FocusHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Switch to Settings tab and set 0 bots so #soloSettingsBanner and #addOneBotBtn are visible
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();
      await page.click('.bot-count-btn[data-bots="0"]');
      await expect(page.locator('#soloSettingsBanner')).toBeVisible();
      await expect(page.locator('#addOneBotBtn')).toBeVisible();

      // 2. #addOneBotBtn activated with Space hides #soloSettingsBanner and focuses active .bot-count-btn
      await page.locator('#addOneBotBtn').focus();
      await page.keyboard.press('Space');
      await expect(page.locator('#soloSettingsBanner')).toBeHidden();
      const afterAddBot = await readActiveElement(page);
      expect(afterAddBot.tagName).not.toBe('BODY');
      expect(afterAddBot.className).toContain('bot-count-btn');
      expect(afterAddBot.dataBots).toBe('1');
      expect(afterAddBot.ariaPressed).toBe('true');

      // Non-stealing check: resetting bots to 0 and adding a bot while focus is on #tabBtnSettings must not steal focus
      await page.click('.bot-count-btn[data-bots="0"]');
      await expect(page.locator('#soloSettingsBanner')).toBeVisible();
      await page.locator('#tabBtnSettings').focus();
      await page.evaluate(() => {
        const btn = document.querySelector('.bot-count-btn[data-bots="2"]');
        if (btn) btn.click();
      });
      await expect(page.locator('#soloSettingsBanner')).toBeHidden();
      const afterBackgroundHide = await readActiveElement(page);
      expect(afterBackgroundHide.id).toBe('tabBtnSettings');
    } finally {
      await server.close();
    }
  });

  test('Error banners (#joinError, #lobbyError, #drawError) restore linked or screen fallback focus without stealing', async ({ page }) => {
    const server = await startMockedServer();
    try {
      await page.addInitScript(() => {
        localStorage.setItem('f1DrivingAuthTokenV11', 'test-jwt-token');
      });
      await page.route('**/api/profile', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { id: 'user-1', email: 'driver@example.com', display_name: 'BannerDriver' },
            prefs: {},
          }),
        });
      });
      await page.route('**/api/tracks', async (route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Uložení tratě selhalo.' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ myTracks: [], publicTracks: [] }),
        });
      });

      // 1a. #joinError dismissed via Enter moves focus to #playerNameInput (never BODY)
      await page.goto(`${server.baseUrl}/?error=access_denied`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#joinScreen.active')).toBeVisible();
      const joinClose = page.locator('#joinError .error-banner-close');
      await expect(joinClose).toBeVisible();
      await joinClose.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#joinError')).toBeHidden();
      const afterJoinClose = await readActiveElement(page);
      expect(afterJoinClose.tagName).not.toBe('BODY');
      expect(afterJoinClose.id).toBe('playerNameInput');

      // 1b. Non-stealing on #joinError: clearing while focus is on #joinBtn keeps focus on #joinBtn
      await page.goto(`${server.baseUrl}/?error=access_denied`, { waitUntil: 'domcontentloaded' });
      await expect(joinClose).toBeVisible();
      await page.locator('#joinBtn').focus();
      await page.evaluate(() => {
        const btn = document.querySelector('#joinError .error-banner-close');
        if (btn) btn.click();
      });
      await expect(page.locator('#joinError')).toBeHidden();
      expect((await readActiveElement(page)).id).toBe('joinBtn');

      // Reload clean URL so auth token is active, then join lobby as host
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#authStatusRow')).toBeVisible();
      await page.fill('#playerNameInput', 'BannerHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // 2a. #lobbyError without linked field (failed save POST) dismissed via Space moves focus to active lobby tab (never BODY)
      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible();
      await page.fill('#favTrackName', 'Server Error Circuit');
      await page.click('#saveFavBtn');
      const lobbyClose = page.locator('#lobbyError .error-banner-close');
      await expect(lobbyClose).toBeVisible();
      await lobbyClose.focus();
      await page.keyboard.press('Space');
      await expect(page.locator('#lobbyError')).toBeHidden();
      const afterLobbyUnlinked = await readActiveElement(page);
      expect(afterLobbyUnlinked.tagName).not.toBe('BODY');
      expect(['tabBtnTracks', 'lobbyTitle']).toContain(afterLobbyUnlinked.id);

      // 2b. #lobbyError linked to #favTrackName restores focus to #favTrackName on Enter
      await page.fill('#favTrackName', '');
      await page.click('#saveFavBtn');
      await expect(lobbyClose).toBeVisible();
      await lobbyClose.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#lobbyError')).toBeHidden();
      const afterLobbyLinked = await readActiveElement(page);
      expect(afterLobbyLinked.tagName).not.toBe('BODY');
      expect(afterLobbyLinked.id).toBe('favTrackName');

      // 2c. Non-stealing on #lobbyError: clearing while focus is on #openDrawBtn keeps focus on #openDrawBtn
      await page.click('#saveFavBtn');
      await expect(lobbyClose).toBeVisible();
      await page.locator('#openDrawBtn').focus();
      await page.evaluate(() => {
        const btn = document.querySelector('#lobbyError .error-banner-close');
        if (btn) btn.click();
      });
      await expect(page.locator('#lobbyError')).toBeHidden();
      expect((await readActiveElement(page)).id).toBe('openDrawBtn');

      // 3a. #drawError dismissed via Enter moves focus to .preset-track-btn (never BODY)
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      if (await page.locator('#clearTrackBtn').isEnabled()) {
        await page.click('#clearTrackBtn');
        await page.click('#clearTrackBtn');
      }
      await page.evaluate(() => {
        const btn = document.getElementById('saveTrackBtn');
        if (btn) {
          btn.disabled = false;
          btn.click();
        }
      });
      const drawClose = page.locator('#drawError .error-banner-close');
      await expect(drawClose).toBeVisible();
      await drawClose.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#drawError')).toBeHidden();
      const afterDrawClose = await readActiveElement(page);
      expect(afterDrawClose.tagName).not.toBe('BODY');
      expect(afterDrawClose.className).toContain('preset-track-btn');

      // 3b. Non-stealing on #drawError: clearing while focus is on #cancelDrawBtn keeps focus on #cancelDrawBtn
      await page.evaluate(() => {
        const btn = document.getElementById('saveTrackBtn');
        if (btn) {
          btn.disabled = false;
          btn.click();
        }
      });
      await expect(drawClose).toBeVisible();
      await page.locator('#cancelDrawBtn').focus();
      await page.evaluate(() => {
        const btn = document.querySelector('#drawError .error-banner-close');
        if (btn) btn.click();
      });
      await expect(page.locator('#drawError')).toBeHidden();
      expect((await readActiveElement(page)).id).toBe('cancelDrawBtn');
    } finally {
      await server.close();
    }
  });

  test('Track draft recovery banner (#dismissTrackDraftBtn and #restoreTrackDraftBtn) keeps focus inside #lobbyScreen', async ({ page }) => {
    const server = await startMockedServer();
    try {
      const draftPoints = [
        { x: 400, y: 250 }, { x: 800, y: 200 }, { x: 1200, y: 260 },
        { x: 1300, y: 500 }, { x: 1100, y: 720 }, { x: 650, y: 740 },
        { x: 350, y: 560 },
      ];
      await page.addInitScript((pts) => {
        localStorage.setItem('f1DrivingAuthTokenV11', 'test-jwt-token');
        sessionStorage.setItem('f1DrivingOAuthReturnDraftV11', JSON.stringify({
          tab: 'tracks',
          name: 'Draft Monza',
          isPublic: false,
          savedAt: Date.now(),
          track: { points: pts, biome: 'europe', mapSize: 'standard' },
        }));
      }, draftPoints);
      await page.route('**/api/profile', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { id: 'user-1', email: 'driver@example.com', display_name: 'DraftDriver' },
            prefs: {},
          }),
        });
      });
      await page.route('**/api/tracks', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ myTracks: [], publicTracks: [] }),
        });
      });

      // 1. #dismissTrackDraftBtn activated with Space hides banner and keeps focus inside #lobbyScreen
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'DraftHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeVisible();

      await page.locator('#dismissTrackDraftBtn').focus();
      await page.keyboard.press('Space');
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeHidden();
      const afterDismiss = await page.evaluate(() => {
        const el = document.activeElement;
        const lobby = document.getElementById('lobbyScreen');
        return {
          tagName: el ? el.tagName : null,
          id: el ? el.id : null,
          inLobby: Boolean(lobby && el && lobby.contains(el)),
        };
      });
      expect(afterDismiss.tagName).not.toBe('BODY');
      expect(afterDismiss.inLobby).toBe(true);
      expect(['tabBtnRace', 'lobbyTitle']).toContain(afterDismiss.id);

      // 2. #restoreTrackDraftBtn activated with Enter hides banner and keeps focus inside #lobbyScreen
      await page.evaluate((pts) => {
        sessionStorage.clear();
        localStorage.removeItem('f1DrivingSessionTokenV11');
        sessionStorage.setItem('f1DrivingOAuthReturnDraftV11', JSON.stringify({
          tab: 'tracks',
          name: 'Draft Monza',
          isPublic: false,
          savedAt: Date.now(),
          track: { points: pts, biome: 'europe', mapSize: 'standard' },
        }));
      }, draftPoints);
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'DraftHost2');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeVisible();

      await page.locator('#restoreTrackDraftBtn').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeHidden();
      const afterRestore = await page.evaluate(() => {
        const el = document.activeElement;
        const lobby = document.getElementById('lobbyScreen');
        return {
          tagName: el ? el.tagName : null,
          id: el ? el.id : null,
          inLobby: Boolean(lobby && el && lobby.contains(el)),
        };
      });
      expect(afterRestore.tagName).not.toBe('BODY');
      expect(afterRestore.inLobby).toBe(true);

      // 3. Non-stealing: hiding #trackDraftRecoveryBanner while focus is on #openDrawBtn preserves focus
      await page.evaluate((pts) => {
        sessionStorage.clear();
        localStorage.removeItem('f1DrivingSessionTokenV11');
        sessionStorage.setItem('f1DrivingOAuthReturnDraftV11', JSON.stringify({
          tab: 'tracks',
          name: 'Draft Monza',
          isPublic: false,
          savedAt: Date.now(),
          track: { points: pts, biome: 'europe', mapSize: 'standard' },
        }));
      }, draftPoints);
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'DraftHost3');
      await page.click('#joinBtn');
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeVisible();
      await page.locator('#openDrawBtn').focus();
      await page.evaluate(() => {
        const btn = document.getElementById('dismissTrackDraftBtn');
        if (btn) btn.click();
      });
      await expect(page.locator('#trackDraftRecoveryBanner')).toBeHidden();
      expect((await readActiveElement(page)).id).toBe('openDrawBtn');
    } finally {
      await server.close();
    }
  });

  test('Race HUD #audioUnlockPill transfers focus to #raceScreen on Enter/Space without stealing', async ({ page }) => {
    await page.addInitScript(() => {
      window.__allowAudioUnlock = false;
      const NativeAC = window.AudioContext || window.webkitAudioContext;
      if (!NativeAC) return;
      class SuspendedFirstAudioContext extends NativeAC {
        constructor(...args) {
          super(...args);
          this.__locked = true;
        }
        get state() {
          return this.__locked ? 'suspended' : 'running';
        }
        resume() {
          if (window.__allowAudioUnlock) {
            this.__locked = false;
          }
          return Promise.resolve();
        }
      }
      window.AudioContext = SuspendedFirstAudioContext;
      window.webkitAudioContext = SuspendedFirstAudioContext;
    });

    const withLockedRaceAudio = async (name, fn) => {
      const server = await startMockedServer();
      try {
        await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => {
          window.__allowAudioUnlock = false;
          localStorage.removeItem('f1DrivingSessionTokenV11');
        });
        await page.fill('#playerNameInput', name);
        await page.click('#joinBtn');
        await expect(page.locator('#lobbyScreen.active')).toBeVisible();
        await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
        await expect(page.locator('#startRaceBtn')).toBeEnabled();
        await page.click('#startRaceBtn');
        await expect(page.locator('#raceScreen.active')).toBeVisible();
        await expect(page.locator('#audioUnlockPill')).toBeVisible();
        await fn();
      } finally {
        await server.close();
      }
    };

    // 1. Enter on #audioUnlockPill hides pill and moves focus to #raceScreen (never BODY)
    await withLockedRaceAudio('AudioEnter', async () => {
      await page.locator('#audioUnlockPill').focus();
      await page.evaluate(() => { window.__allowAudioUnlock = true; });
      await page.keyboard.press('Enter');
      await expect(page.locator('#audioUnlockPill')).toBeHidden();
      const afterEnter = await readActiveElement(page);
      expect(afterEnter.tagName).not.toBe('BODY');
      expect(afterEnter.id).toBe('raceScreen');
    });

    // 2. Space on #audioUnlockPill hides pill and moves focus to #raceScreen (never BODY)
    await withLockedRaceAudio('AudioSpace', async () => {
      await page.locator('#audioUnlockPill').focus();
      await page.evaluate(() => { window.__allowAudioUnlock = true; });
      await page.keyboard.press('Space');
      await expect(page.locator('#audioUnlockPill')).toBeHidden();
      const afterSpace = await readActiveElement(page);
      expect(afterSpace.tagName).not.toBe('BODY');
      expect(afterSpace.id).toBe('raceScreen');
    });

    // 3. Non-stealing: unlocking audio while focus is on #raceMenuBtn keeps focus on #raceMenuBtn
    await withLockedRaceAudio('AudioBg', async () => {
      await page.locator('#raceMenuBtn').focus();
      await page.evaluate(() => {
        window.__allowAudioUnlock = true;
        const pill = document.getElementById('audioUnlockPill');
        if (pill) pill.click();
      });
      await expect(page.locator('#audioUnlockPill')).toBeHidden();
      expect((await readActiveElement(page)).id).toBe('raceMenuBtn');
    });
  });

  test('Lobby Race tab #soloAddBotBtn preserves logical focus on Enter/Space and does not steal focus on background hide', async ({ page }) => {
    const server = await startMockedServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#joinScreen.active')).toBeVisible();

      // Join lobby as solo host
      await page.fill('#playerNameInput', 'RaceFocusHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      const setSoloOnRaceTab = async () => {
        await page.click('#tabBtnSettings');
        await expect(page.locator('#tabSettings.active')).toBeVisible();
        await page.click('.bot-count-btn[data-bots="0"]');
        await page.click('#tabBtnRace');
        await expect(page.locator('#tabRace.active')).toBeVisible();
        await expect(page.locator('#soloNote')).toBeVisible();
        await expect(page.locator('#soloAddBotBtn')).toBeVisible();
      };

      // 1. Activating #soloAddBotBtn with Enter hides #soloNote and moves focus to #inviteBtn (never BODY)
      await setSoloOnRaceTab();
      await page.locator('#soloAddBotBtn').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#soloNote')).toBeHidden();
      const afterEnter = await readActiveElement(page);
      expect(afterEnter.tagName).not.toBe('BODY');
      expect(afterEnter.id).toBe('inviteBtn');

      // 2. Activating #soloAddBotBtn with Space hides #soloNote and moves focus to #inviteBtn (never BODY)
      await setSoloOnRaceTab();
      await page.locator('#soloAddBotBtn').focus();
      await page.keyboard.press('Space');
      await expect(page.locator('#soloNote')).toBeHidden();
      const afterSpace = await readActiveElement(page);
      expect(afterSpace.tagName).not.toBe('BODY');
      expect(afterSpace.id).toBe('inviteBtn');

      // 3. Background hide while focus is on #tabBtnRace must not steal focus
      await setSoloOnRaceTab();
      await page.locator('#tabBtnRace').focus();
      await page.evaluate(() => {
        const btn = document.querySelector('.bot-count-btn[data-bots="2"]');
        if (btn) btn.click();
      });
      await expect(page.locator('#soloNote')).toBeHidden();
      const afterBackgroundHide = await readActiveElement(page);
      expect(afterBackgroundHide.id).toBe('tabBtnRace');
    } finally {
      await server.close();
    }
  });

  test('Cloud Tracks loadBtn keeps focus during fetch and on error, and moves focus to #tabBtnRace on success', async ({ page }) => {
    const server = await startMockedServer();
    try {
      const samplePoints = [
        { x: 400, y: 250 }, { x: 800, y: 200 }, { x: 1200, y: 260 },
        { x: 1300, y: 500 }, { x: 1100, y: 720 }, { x: 650, y: 740 },
        { x: 350, y: 560 },
      ];
      let resolveFailFetch;
      let resolveOkFetch;
      let failFetchCount = 0;
      let okFetchCount = 0;

      await page.route('**/api/tracks', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            myTracks: [],
            publicTracks: [
              { id: 'track-err', name: 'Broken Circuit', map_size: 'standard', biome: 'europe', length: 2100, owner_name: 'Tester', is_public: true },
              { id: 'track-ok', name: 'Cloud Monza', map_size: 'standard', biome: 'europe', length: 2400, owner_name: 'Tester', is_public: true },
            ],
          }),
        });
      });

      await page.route('**/api/tracks/track-err/load', async (route) => {
        failFetchCount++;
        await new Promise((r) => { resolveFailFetch = r; });
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Server error loading track' }),
        });
      });

      await page.route('**/api/tracks/track-ok/load', async (route) => {
        okFetchCount++;
        await new Promise((r) => { resolveOkFetch = r; });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            track: { id: 'track-ok', name: 'Cloud Monza', map_size: 'standard', biome: 'europe', length: 2400 },
          }),
        });
      });

      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'CloudHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible();

      const errBtn = page.locator('#publicTracksList button[data-action="load"][data-track-id="track-err"]');
      const okBtn = page.locator('#publicTracksList button[data-action="load"][data-track-id="track-ok"]');
      await expect(errBtn).toBeVisible();
      await expect(okBtn).toBeVisible();

      // 3a. Error path: Enter on errBtn keeps focus during fetch with aria-disabled & aria-busy, blocks duplicate fetch, and keeps focus on error
      await errBtn.focus();
      await page.keyboard.press('Enter');
      await expect(errBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(errBtn).toHaveAttribute('aria-busy', 'true');
      expect(await errBtn.evaluate((el) => el.disabled)).toBe(false);
      const duringErrFetch = await readActiveElement(page);
      expect(duringErrFetch.tagName).not.toBe('BODY');
      expect(duringErrFetch.dataTrackId).toBe('track-err');

      // Pressing Enter again while busy must not trigger a second request
      await page.keyboard.press('Enter');
      expect(failFetchCount).toBe(1);

      resolveFailFetch();
      await expect(errBtn).not.toHaveAttribute('aria-disabled', 'true');
      await expect(errBtn).not.toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('#tabTracks.active')).toBeVisible();
      const afterErrFetch = await readActiveElement(page);
      expect(afterErrFetch.tagName).not.toBe('BODY');
      expect(afterErrFetch.dataTrackId).toBe('track-err');

      // 3b. Success path: Space on okBtn keeps focus during fetch and moves focus to #tabBtnRace when #tabTracks closes
      await okBtn.focus();
      await page.keyboard.press('Space');
      await expect(okBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(okBtn).toHaveAttribute('aria-busy', 'true');
      const duringOkFetch = await readActiveElement(page);
      expect(duringOkFetch.tagName).not.toBe('BODY');
      expect(duringOkFetch.dataTrackId).toBe('track-ok');
      expect(okFetchCount).toBe(1);

      resolveOkFetch();
      await expect(page.locator('#tabRace.active')).toBeVisible();
      const afterOkFetch = await readActiveElement(page);
      expect(afterOkFetch.tagName).not.toBe('BODY');
      expect(afterOkFetch.id).toBe('tabBtnRace');
    } finally {
      await server.close();
    }
  });

  test('Track Editor zoom and action buttons hand off focus cleanly when reaching disabled states', async ({ page }) => {
    const server = await startMockedServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'EditorHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      await expect(page.locator('#drawCanvas')).toBeVisible();

      const zoomInBtn = page.locator('#zoomInBtn');
      const zoomOutBtn = page.locator('#zoomOutBtn');
      const resetZoomBtn = page.locator('#resetZoomBtn');
      const drawZoomResetChip = page.locator('#drawZoomResetChip');
      const clearTrackBtn = page.locator('#clearTrackBtn');
      const undoTrackBtn = page.locator('#undoTrackBtn');

      // 4. #zoomInBtn pressed with Enter until max zoom disables it -> moves focus to enabled sibling (#zoomOutBtn)
      await zoomInBtn.focus();
      for (let i = 0; i < 10; i++) {
        if (await zoomInBtn.isDisabled()) break;
        await page.keyboard.press('Enter');
      }
      await expect(zoomInBtn).toBeDisabled();
      const afterMaxZoom = await readActiveElement(page);
      expect(afterMaxZoom.tagName).not.toBe('BODY');
      expect(['zoomOutBtn', 'drawPanModeBtn', 'drawCanvas']).toContain(afterMaxZoom.id);
      expect(afterMaxZoom.id).toBe('zoomOutBtn');

      // 5. #resetZoomBtn activated with Space at max zoom -> moves focus to #zoomInBtn
      await resetZoomBtn.focus();
      await page.keyboard.press('Space');
      await expect(resetZoomBtn).toBeDisabled();
      const afterResetZoom = await readActiveElement(page);
      expect(afterResetZoom.tagName).not.toBe('BODY');
      expect(afterResetZoom.id).toBe('zoomInBtn');

      // 6. #zoomOutBtn activated with Enter at 1.5x -> reaches 1.0x min zoom, disables, moves focus to #zoomInBtn
      await zoomInBtn.focus();
      await page.keyboard.press('Enter');
      await expect(zoomOutBtn).toBeEnabled();
      await zoomOutBtn.focus();
      await page.keyboard.press('Enter');
      await expect(zoomOutBtn).toBeDisabled();
      const afterMinZoom = await readActiveElement(page);
      expect(afterMinZoom.tagName).not.toBe('BODY');
      expect(afterMinZoom.id).toBe('zoomInBtn');

      // Consolidated guard check: #drawZoomResetChip activated with Enter -> moves focus to #zoomInBtn
      await zoomInBtn.focus();
      await page.keyboard.press('Enter');
      await expect(drawZoomResetChip).toBeVisible();
      await drawZoomResetChip.focus();
      await page.keyboard.press('Enter');
      await expect(drawZoomResetChip).toBeHidden();
      const afterChipReset = await readActiveElement(page);
      expect(afterChipReset.tagName).not.toBe('BODY');
      expect(afterChipReset.id).toBe('zoomInBtn');

      // 7. #clearTrackBtn activated with Enter twice (inline confirm) -> disables and moves focus to #undoTrackBtn
      await page.click('.preset-track-btn[data-preset="monza"]');
      await expect(clearTrackBtn).toBeEnabled();
      await clearTrackBtn.focus();
      await page.keyboard.press('Enter');
      await expect(clearTrackBtn).toHaveText('Potvrdit?');
      await page.keyboard.press('Enter');
      await expect(clearTrackBtn).toBeDisabled();
      await expect(undoTrackBtn).toBeEnabled();
      const afterClear = await readActiveElement(page);
      expect(afterClear.tagName).not.toBe('BODY');
      expect(afterClear.id).toBe('undoTrackBtn');

      // 8a. #undoTrackBtn pressed with Space until disabled (with points still on canvas) -> moves focus to #clearTrackBtn or #drawCanvas
      await undoTrackBtn.focus();
      for (let i = 0; i < 10; i++) {
        if (await undoTrackBtn.isDisabled()) break;
        await page.keyboard.press('Space');
      }
      await expect(undoTrackBtn).toBeDisabled();
      const afterUndo = await readActiveElement(page);
      expect(afterUndo.tagName).not.toBe('BODY');
      expect(['clearTrackBtn', 'drawCanvas', 'cancelDrawBtn']).toContain(afterUndo.id);

      // 8b. When both #undoTrackBtn and #clearTrackBtn become disabled simultaneously -> focus moves to #drawCanvas
      if (await clearTrackBtn.isEnabled()) {
        await clearTrackBtn.focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        await expect(clearTrackBtn).toBeDisabled();
      }
      // Undo back to empty canvas if undo is enabled, or draw 1 point via keyboard and undo it
      await page.locator('#drawCanvas').focus();
      await page.keyboard.press('Space');
      await expect(undoTrackBtn).toBeEnabled();
      await undoTrackBtn.focus();
      for (let i = 0; i < 10; i++) {
        if (await undoTrackBtn.isDisabled()) break;
        await page.keyboard.press('Enter');
      }
      await expect(undoTrackBtn).toBeDisabled();
      const afterUndoToEmpty = await readActiveElement(page);
      expect(afterUndoToEmpty.tagName).not.toBe('BODY');
      expect(['clearTrackBtn', 'drawCanvas', 'cancelDrawBtn']).toContain(afterUndoToEmpty.id);
    } finally {
      await server.close();
    }
  });

  test('Track Editor zoom shortcuts (+, =, -, _, 0, Numpad) are scoped to #drawCanvas focus (WCAG 2.2 SC 2.1.4)', async ({ page }) => {
    const server = await startMockedServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'ZoomScopeHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      const drawCanvas = page.locator('#drawCanvas');
      await expect(drawCanvas).toBeVisible();
      await expect(drawCanvas).toHaveAttribute('data-zoom', '1.00');

      const zoomInKeys = [
        { key: '+', code: 'Equal', shiftKey: true },
        { key: '=', code: 'Equal', shiftKey: false },
        { key: '+', code: 'NumpadAdd', shiftKey: false },
      ];
      const zoomOutAndResetKeys = [
        { key: '-', code: 'Minus', shiftKey: false },
        { key: '_', code: 'Minus', shiftKey: true },
        { key: '-', code: 'NumpadSubtract', shiftKey: false },
        { key: '0', code: 'Digit0', shiftKey: false },
        { key: '0', code: 'Numpad0', shiftKey: false },
      ];

      const dispatchKeyOnFocused = (selector, spec) =>
        page.evaluate(({ sel, s }) => {
          const el = document.querySelector(sel);
          el.focus();
          const ev = new KeyboardEvent('keydown', {
            key: s.key,
            code: s.code,
            shiftKey: Boolean(s.shiftKey),
            ctrlKey: Boolean(s.ctrlKey),
            metaKey: Boolean(s.metaKey),
            altKey: Boolean(s.altKey),
            bubbles: true,
            cancelable: true,
          });
          el.dispatchEvent(ev);
          return {
            defaultPrevented: ev.defaultPrevented,
            zoom: document.getElementById('drawCanvas').dataset.zoom,
            activeId: document.activeElement ? document.activeElement.id : '',
          };
        }, { sel: selector, s: spec });

      // 1. Unfocused canvas (#cancelDrawBtn and #zoomInBtn focused): zoom-in keys do not change data-zoom
      for (const btnSel of ['#cancelDrawBtn', '#zoomInBtn']) {
        for (const spec of [...zoomInKeys, ...zoomOutAndResetKeys]) {
          const res = await dispatchKeyOnFocused(btnSel, spec);
          expect(res.defaultPrevented).toBe(false);
          expect(res.zoom).toBe('1.00');
        }
      }

      // Zoom in via toolbar button to 1.50, then verify zoom-out/reset/in keys still do nothing on #cancelDrawBtn and #zoomInBtn
      await page.click('#zoomInBtn');
      await expect(drawCanvas).toHaveAttribute('data-zoom', '1.50');
      for (const btnSel of ['#cancelDrawBtn', '#zoomInBtn']) {
        for (const spec of [...zoomOutAndResetKeys, ...zoomInKeys]) {
          const res = await dispatchKeyOnFocused(btnSel, spec);
          expect(res.defaultPrevented).toBe(false);
          expect(res.zoom).toBe('1.50');
        }
      }

      // Arrow panning on window still works when zoomed and focus is outside #drawCanvas
      const panBefore = await drawCanvas.getAttribute('data-pan-x');
      await page.locator('#cancelDrawBtn').focus();
      await page.keyboard.press('ArrowRight');
      const panAfter = await drawCanvas.getAttribute('data-pan-x');
      expect(panAfter).not.toBe(panBefore);

      // Reset zoom back to 1.00 via toolbar button before testing focused #drawCanvas
      await page.click('#resetZoomBtn');
      await expect(drawCanvas).toHaveAttribute('data-zoom', '1.00');

      // 2. Focused #drawCanvas: all single-character & numpad zoom keys update #drawCanvas[data-zoom]
      // '+' -> 1.50
      let res = await dispatchKeyOnFocused('#drawCanvas', { key: '+', code: 'Equal', shiftKey: true });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('1.50');

      // '=' -> 2.00
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '=', code: 'Equal' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('2.00');

      // NumpadAdd -> 2.50
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '+', code: 'NumpadAdd' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('2.50');

      // '-' -> 2.00
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '-', code: 'Minus' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('2.00');

      // '_' -> 1.50
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '_', code: 'Minus', shiftKey: true });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('1.50');

      // NumpadSubtract -> 1.00
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '-', code: 'NumpadSubtract' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('1.00');

      // Zoom in then reset with '0'
      await dispatchKeyOnFocused('#drawCanvas', { key: '+', code: 'Equal', shiftKey: true });
      await expect(drawCanvas).toHaveAttribute('data-zoom', '1.50');
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '0', code: 'Digit0' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('1.00');

      // Zoom in then reset with 'Numpad0'
      await dispatchKeyOnFocused('#drawCanvas', { key: '=', code: 'Equal' });
      await expect(drawCanvas).toHaveAttribute('data-zoom', '1.50');
      res = await dispatchKeyOnFocused('#drawCanvas', { key: '0', code: 'Numpad0' });
      expect(res.defaultPrevented).toBe(true);
      expect(res.zoom).toBe('1.00');

      // 3. Modifier keys (Ctrl/Meta/Alt) are not hijacked even when #drawCanvas is focused
      for (const modSpec of [
        { key: '+', code: 'Equal', ctrlKey: true },
        { key: '=', code: 'Equal', metaKey: true },
        { key: '-', code: 'Minus', altKey: true },
        { key: '0', code: 'Digit0', ctrlKey: true },
      ]) {
        const modRes = await dispatchKeyOnFocused('#drawCanvas', modSpec);
        expect(modRes.defaultPrevented).toBe(false);
        expect(modRes.zoom).toBe('1.00');
      }
    } finally {
      await server.close();
    }
  });
});

test.describe('WCAG 2.2 SC 1.4.11 Non-text border & divider contrast', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  test('enforces >= 3.0:1 SC 1.4.11 border & divider contrast in Lobby, Track Editor, and Spectator HUD', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'BorderAuditHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // 1. Lobby: expand #personalPrefsDetails (.settings-details + .settings-details-body)
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();
      const prefsSummary = page.locator('#personalPrefsDetails > summary');
      await prefsSummary.scrollIntoViewIfNeeded();
      await prefsSummary.click();
      await expect(page.locator('#personalPrefsDetails')).toHaveAttribute('open', '');
      await expect(page.locator('#personalPrefsDetails .settings-details-body')).toBeVisible();

      const lobbyBorders = await runBorderContrastAudit(page, 'lobby_settings', [
        {
          selector: '#personalPrefsDetails.settings-details',
          mode: 'border',
          minRatio: 3.0,
          extraSurfaces: [
            { label: 'card-top', color: '#1e293b' },
            { label: 'card-bottom', color: '#0f172a' },
            { label: 'details-inner', color: '#0c1220' },
          ],
        },
        {
          selector: '#personalPrefsDetails .settings-details-body',
          mode: 'border',
          minRatio: 3.0,
          extraSurfaces: [
            { label: 'details-inner', color: '#0c1220' },
          ],
        },
      ]);
      expect(lobbyBorders.failures, `Lobby SC 1.4.11 border contrast failures: ${JSON.stringify(lobbyBorders.failures)}`).toEqual([]);
      expect(lobbyBorders.checked[0].ratio).toBeGreaterThanOrEqual(4.28);
      expect(lobbyBorders.checked[1].ratio).toBeGreaterThanOrEqual(3.93);

      const summaryFocus = await checkFocusVisible(page, 'lobby_settings', '#personalPrefsDetails > .settings-details-summary');
      expect(summaryFocus.pass, `Expected :focus-visible on .settings-details-summary: ${JSON.stringify(summaryFocus.details)}`).toBe(true);

      // 2. Track Editor: zoom in to reveal #drawZoomResetChip
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      await expect(page.locator('#drawCanvas')).toBeVisible();
      await page.click('#zoomInBtn');
      await expect(page.locator('#drawZoomResetChip')).toBeVisible();

      const editorBorders = await runBorderContrastAudit(page, 'track_editor', [
        {
          selector: '#drawZoomResetChip',
          mode: 'border',
          minRatio: 3.0,
          extraSurfaces: [
            { label: 'draw-canvas-grass', selector: '#drawCanvas' },
            { label: 'dark-surface', color: '#0f172a' },
          ],
        },
      ]);
      expect(editorBorders.failures, `Track Editor SC 1.4.11 border contrast failures: ${JSON.stringify(editorBorders.failures)}`).toEqual([]);
      expect(editorBorders.checked[0].ratio).toBeGreaterThanOrEqual(4.94);

      const chipFocus = await checkFocusVisible(page, 'track_editor', '#drawZoomResetChip');
      expect(chipFocus.pass, `Expected :focus-visible on #drawZoomResetChip: ${JSON.stringify(chipFocus.details)}`).toBe(true);

      // Return to lobby and start race
      await page.click('#cancelDrawBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      if (await page.locator('#startRaceBtn').isDisabled()) {
        await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      }
      await expect(page.locator('#startRaceBtn')).toBeEnabled();
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();

      // 3. Spectator HUD: activate spectator pill and audit #spectatorPill border contrast
      await page.evaluate(() => {
        const raceScreen = document.getElementById('raceScreen');
        const pill = document.getElementById('spectatorPill');
        const label = document.getElementById('spectatorLabel');
        if (raceScreen) raceScreen.classList.add('spectator-mode');
        if (label) label.textContent = 'P1 · Jezdec 1';
        if (pill) pill.hidden = false;
      });
      await expect(page.locator('#spectatorPill')).toBeVisible();
      await expect(page.locator('#spectatorPill .spectator-sep')).toHaveCount(0);

      const spectatorBorders = await runBorderContrastAudit(page, 'spectator_hud', [
        {
          selector: '#spectatorPill',
          mode: 'border',
          minRatio: 3.0,
          extraSurfaces: [
            { label: 'slate-backdrop', color: '#1e293b' },
            { label: 'pill-inner', color: '#090d16' },
          ],
        },
      ]);
      expect(spectatorBorders.failures, `Spectator HUD SC 1.4.11 border contrast failures: ${JSON.stringify(spectatorBorders.failures)}`).toEqual([]);
      expect(spectatorBorders.checked[0].ratio).toBeGreaterThanOrEqual(5.71);

      const spectatorFocus = await checkFocusVisible(page, 'spectator_hud', '#spectatorOverviewBtn');
      expect(spectatorFocus.pass, `Expected :focus-visible on #spectatorOverviewBtn: ${JSON.stringify(spectatorFocus.details)}`).toBe(true);
    } finally {
      await server.close();
    }
  });
});

test.describe('View title sync, Lobby heading, and Settings h3 hierarchy', () => {
  test('syncs unique Czech document.title across Join, Lobby tabs, Guest Lobby, Draw, Race, and Finish, and nests Settings subsections under h3', async ({ browser }) => {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();

    try {
      // 1. Initial Join screen
      await hostPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(hostPage.locator('#joinScreen.active')).toBeVisible();
      const joinTitle = await hostPage.title();
      expect(joinTitle).toBe('Připojení - F1 Driving');
      const joinH1 = (await hostPage.locator('#joinScreen h1').textContent() || '').trim();
      expect(joinH1).toBe('F1 Driving');

      // 2. Host joins Lobby
      await hostPage.fill('#playerNameInput', 'TitleHost');
      await hostPage.click('#joinBtn');
      await expect(hostPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(hostPage.locator('#tabRace.active')).toBeVisible();

      const lobbyRaceTitle = await hostPage.title();
      expect(lobbyRaceTitle).toBe('Lobby: Závod - F1 Driving');

      const lobbyHeadingInfo = await hostPage.evaluate(() => {
        const titleEl = document.getElementById('lobbyTitle');
        const exitBtn = document.getElementById('lobbyExitBtn');
        const range = document.createRange();
        range.selectNodeContents(titleEl);
        const lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        const textRect = range.getBoundingClientRect();
        const exitRect = exitBtn.getBoundingClientRect();
        return {
          text: (titleEl.textContent || '').trim(),
          isFocused: document.activeElement === titleEl,
          lineCount: lineRects.length,
          overlapsExitBtn: textRect.right > exitRect.left - 1,
        };
      });
      expect(lobbyHeadingInfo.text).toBe('Závodní lobby');
      expect(lobbyHeadingInfo.text).not.toBe(joinH1);
      expect(lobbyHeadingInfo.isFocused).toBe(true);
      expect(lobbyHeadingInfo.lineCount).toBe(1);
      expect(lobbyHeadingInfo.overlapsExitBtn).toBe(false);

      // 3. Host Lobby: Settings tab & h2 -> h3 heading hierarchy
      await hostPage.click('#tabBtnSettings');
      await expect(hostPage.locator('#tabSettings.active')).toBeVisible();
      const lobbySettingsTitle = await hostPage.title();
      expect(lobbySettingsTitle).toBe('Lobby: Nastavení - F1 Driving');

      const settingsPanels = await hostPage.evaluate(() => {
        return Array.from(document.querySelectorAll('#tabSettings section.settings-panel')).map((panel) => {
          const panelH2s = Array.from(panel.querySelectorAll('h2.settings-panel-title')).map((el) => el.id);
          const siblingH2Sections = panel.querySelectorAll('h2.section-title').length;
          const h3Sections = Array.from(panel.querySelectorAll('h3.section-title')).map((el) => ({
            id: el.id,
            hasLinkedGroup: Boolean(panel.querySelector(`[role="group"][aria-labelledby="${el.id}"]`)),
          }));
          return { panelH2s, siblingH2Sections, h3Sections };
        });
      });
      expect(settingsPanels).toHaveLength(2);
      for (const panel of settingsPanels) {
        expect(panel.panelH2s).toHaveLength(1);
        expect(panel.siblingH2Sections).toBe(0);
        expect(panel.h3Sections).toHaveLength(4);
        for (const sub of panel.h3Sections) {
          expect(sub.id).toBeTruthy();
          expect(sub.hasLinkedGroup).toBe(true);
        }
      }

      // 4. Host Lobby: Tracks tab
      await hostPage.click('#tabBtnTracks');
      await expect(hostPage.locator('#tabTracks.active')).toBeVisible();
      const lobbyTracksTitle = await hostPage.title();
      expect(lobbyTracksTitle).toBe('Lobby: Tratě - F1 Driving');

      // 5. Guest joins Lobby (no host tabs)
      await guestPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(guestPage.locator('#joinScreen.active')).toBeVisible();
      expect(await guestPage.title()).toBe('Připojení - F1 Driving');
      await guestPage.fill('#playerNameInput', 'TitleGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      const guestLobbyTitle = await guestPage.title();
      expect(guestLobbyTitle).toBe('Lobby - F1 Driving');
      expect((await guestPage.locator('#lobbyTitle').textContent() || '').trim()).toBe('Závodní lobby');

      // 6. Track Editor (Draw screen)
      await hostPage.click('#openDrawBtn');
      await expect(hostPage.locator('#drawScreen.active')).toBeVisible();
      const drawTitle = await hostPage.title();
      expect(drawTitle).toBe('Editor tratě - F1 Driving');

      // Background lobby update while host is in Draw must not overwrite Draw title
      await guestPage.click('.car-card[data-car-model="ferrari"]');
      await hostPage.waitForTimeout(100);
      expect(await hostPage.title()).toBe('Editor tratě - F1 Driving');

      // Return to Lobby and start Race
      await hostPage.click('#cancelDrawBtn');
      await expect(hostPage.locator('#lobbyScreen.active')).toBeVisible();
      expect(await hostPage.title()).toBe('Lobby: Tratě - F1 Driving');

      await hostPage.click('#startRaceBtn');
      await expect(hostPage.locator('#raceScreen.active')).toBeVisible();
      await expect(guestPage.locator('#raceScreen.active')).toBeVisible();
      const raceTitle = await hostPage.title();
      expect(raceTitle).toBe('Závod - F1 Driving');
      expect(await guestPage.title()).toBe('Závod - F1 Driving');

      // 7. Race Finish via server engine (stops countdown/race ticks cleanly)
      app.engine.finishRace();
      await expect(hostPage.locator('#finishScreen.active')).toBeVisible();
      await expect(guestPage.locator('#finishScreen.active')).toBeVisible();
      await expect(hostPage.locator('#finishTitle')).toContainText('Výsledky závodu');
      const raceFinishTitle = await hostPage.title();
      expect(raceFinishTitle).toBe('Výsledky závodu - F1 Driving');
      expect(await guestPage.title()).toBe('Výsledky závodu - F1 Driving');

      // 8. Qualification Finish (also exercises updateLobbyUI -> activateLobbyTab('race') on guest)
      const qualPayload = JSON.stringify({
        type: 'qualFinish',
        pauseMs: 4000,
        results: [
          { position: 1, name: 'TitleHost', color: '#e11d2e', carModel: 'f1', totalTime: 12.34 },
          { position: 2, name: 'TitleGuest', color: '#2563eb', carModel: 'ferrari', totalTime: 13.45 },
        ],
      });
      for (const client of app.wss.clients) {
        if (client.readyState === 1) client.send(qualPayload);
      }
      await expect(hostPage.locator('#finishTitle')).toContainText('Kvalifikace');
      const qualFinishTitle = await hostPage.title();
      expect(qualFinishTitle).toBe('Kvalifikace, startovní rošt - F1 Driving');
      expect(await guestPage.title()).toBe('Kvalifikace, startovní rošt - F1 Driving');

      // All 9 view titles are distinct
      const allTitles = [
        joinTitle,
        guestLobbyTitle,
        lobbyRaceTitle,
        lobbySettingsTitle,
        lobbyTracksTitle,
        drawTitle,
        raceTitle,
        qualFinishTitle,
        raceFinishTitle,
      ];
      expect(new Set(allTitles).size).toBe(allTitles.length);
    } finally {
      await hostCtx.close();
      await guestCtx.close();
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    }
  });
});

test.describe('Cloud track inline delete confirmation and status announcements', () => {
  test('publish, hide, load, delete arm/cancel/confirm, focus restoration, and silent re-render cleanup', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    const samplePoints = Array.from({ length: 24 }, (_, idx) => {
      const a = (idx / 24) * Math.PI * 2;
      return {
        x: Math.round(700 + Math.cos(a) * 420),
        y: Math.round(480 + Math.sin(a) * 240),
      };
    });
    let myTracks = [
      { id: 'track-1', name: 'Monza Cloud', map_size: 'standard', biome: 'europe', length: 2450, is_public: false, owner_name: 'Tester' },
      { id: 'track-2', name: 'Suzuka Cloud', map_size: 'large', biome: 'desert', length: 3120, is_public: true, owner_name: 'Tester' },
    ];
    const apiCalls = { patch: [], delete: [], getTrack: [] };
    let failNextDelete = false;

    await page.addInitScript(() => {
      try { localStorage.setItem('f1DrivingAuthTokenV11', 'test-cloud-token'); } catch {}
    });

    await page.route('**/api/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ authEnabled: true }),
      });
    });

    await page.route('**/api/profile', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'user-1', display_name: 'Tester' }),
      });
    });

    await page.route('**/api/tracks**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      const loadMatch = url.pathname.match(/^\/api\/tracks\/([^/]+)\/load$/);
      if (loadMatch && method === 'POST') {
        const id = decodeURIComponent(loadMatch[1]);
        apiCalls.getTrack.push(id);
        const found = myTracks.find((t) => t.id === id);
        await route.fulfill({
          status: found ? 200 : 404,
          contentType: 'application/json',
          body: JSON.stringify(found ? { ok: true, track: found } : { error: 'Trať nenalezena.' }),
        });
        return;
      }

      const match = url.pathname.match(/^\/api\/tracks\/([^/]+)$/);

      if (!match && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            myTracks,
            publicTracks: myTracks.filter((t) => t.is_public),
          }),
        });
        return;
      }

      if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === 'GET') {
          apiCalls.getTrack.push(id);
          const found = myTracks.find((t) => t.id === id);
          await route.fulfill({
            status: found ? 200 : 404,
            contentType: 'application/json',
            body: JSON.stringify(found ? { track: { ...found, points: samplePoints } } : { error: 'Trať nenalezena.' }),
          });
          return;
        }
        if (method === 'PATCH') {
          const body = req.postDataJSON() || {};
          apiCalls.patch.push({ id, body });
          myTracks = myTracks.map((t) => (t.id === id ? { ...t, is_public: Boolean(body.is_public) } : t));
          const updated = myTracks.find((t) => t.id === id);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ track: updated }),
          });
          return;
        }
        if (method === 'DELETE') {
          apiCalls.delete.push(id);
          if (failNextDelete) {
            failNextDelete = false;
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Smazání selhalo.' }),
            });
            return;
          }
          myTracks = myTracks.filter((t) => t.id !== id);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          });
          return;
        }
      }
      await route.continue();
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'Tester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(2);

      // 1. Publish private track -> polite action announcement & focus preserved
      const pubBtn1 = page.locator('#myTracksList button[data-track-id="track-1"][data-action="toggle-public"]');
      await pubBtn1.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza Cloud“ zveřejněna.');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Monza Cloud“ zveřejněna.');
      expect(apiCalls.patch).toHaveLength(1);
      await expect(pubBtn1).toHaveText('Skrýt');
      await expect(pubBtn1).toBeFocused();

      // 2. Hide public track -> polite action announcement
      await page.keyboard.press('Enter');
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza Cloud“ skryta.');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Monza Cloud“ skryta.');
      expect(apiCalls.patch).toHaveLength(2);
      await expect(pubBtn1).toHaveText('Zveřejnit');

      // 3. Load track -> switches to Race tab & announces loaded status
      const loadBtn1 = page.locator('#myTracksList button[data-track-id="track-1"][data-action="load"]');
      await loadBtn1.click();
      await expect(page.locator('#tabRace.active')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza Cloud“ načtena.');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Monza Cloud“ načtena.');
      expect(apiCalls.getTrack).toEqual(['track-1']);

      // Return to Tracks tab for delete flows
      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible({ timeout: 5000 });

      // 4. First Enter on Smazat arms confirmation without sending DELETE
      const delBtn1 = page.locator('#myTracksList button[data-track-id="track-1"][data-action="delete"]');
      await delBtn1.focus();
      await page.keyboard.press('Enter');
      expect(apiCalls.delete).toEqual([]);
      await expect(delBtn1).toHaveText('Potvrdit?');
      await expect(delBtn1).toHaveClass(/btn-confirm-danger/);
      await expect(delBtn1).toHaveAttribute('aria-label', 'Potvrdit smazání tratě Monza Cloud');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Potvrď smazání tratě „Monza Cloud“ dalším stiskem, nebo zruš klávesou Escape.');

      // 5. Escape cancels armed confirmation without sending DELETE
      await page.keyboard.press('Escape');
      expect(apiCalls.delete).toEqual([]);
      await expect(delBtn1).toHaveText('Smazat');
      await expect(delBtn1).not.toHaveClass(/btn-confirm-danger/);
      await expect(delBtn1).toHaveAttribute('aria-label', 'Smazat trať Monza Cloud');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Smazání tratě „Monza Cloud“ zrušeno.');

      // 6. Second Enter confirms delete, announces deletion, and restores focus to remaining row's delete button
      await page.keyboard.press('Enter');
      await expect(delBtn1).toHaveText('Potvrdit?');
      await page.keyboard.press('Enter');
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza Cloud“ smazána.');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Monza Cloud“ smazána.');
      expect(apiCalls.delete).toEqual(['track-1']);
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(1);

      const delBtn2 = page.locator('#myTracksList button[data-track-id="track-2"][data-action="delete"]');
      await expect(delBtn2).toBeFocused();

      // 7. Re-rendering while armed cleans up listeners silently without stale cancel announcement
      await page.keyboard.press('Enter');
      await expect(delBtn2).toHaveText('Potvrdit?');
      await page.locator('#myTracksList button[data-track-id="track-2"][data-action="toggle-public"]').click();
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Suzuka Cloud“ skryta.');
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Suzuka Cloud“ skryta.');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(80);
      await expect(page.locator('#srActionAnnouncer')).toHaveText('Trať „Suzuka Cloud“ skryta.');

      // 8. Delete error shows #lobbyError, re-enables button, and does not show success #lobbyInfo
      failNextDelete = true;
      const delBtn2After = page.locator('#myTracksList button[data-track-id="track-2"][data-action="delete"]');
      await delBtn2After.focus();
      await page.keyboard.press('Enter');
      await expect(delBtn2After).toHaveText('Potvrdit?');
      await page.keyboard.press('Enter');
      await expect(page.locator('#lobbyError')).toBeVisible();
      await expect(page.locator('#lobbyError .error-banner-msg')).toHaveText('Server má momentálně potíže. Zkus to prosím za chvíli znovu.');
      await expect(delBtn2After).toBeEnabled();
      await expect(page.locator('#lobbyInfo')).not.toHaveText('Trať „Suzuka Cloud“ smazána.');
    } finally {
      await closeServer();
    }
  });
});

test.describe('Track editor start line, flow chevrons, and reverse direction', () => {
  test('390x844 freehand loop >40 pts renders checkered start line & chevrons, reverses direction keeping start fixed, undoes cleanly, and clears activePresetKey', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    await page.addInitScript(() => {
      window.__drawCanvasStats = { checkerWhiteFills: 0, checkerDarkFills: 0, launchArrowFills: 0, whiteChevronStrokes: 0 };
      window.__sentWsMessages = [];
      const OrigWS = window.WebSocket;
      window.WebSocket = function (...args) {
        const ws = new OrigWS(...args);
        const origSend = ws.send.bind(ws);
        ws.send = function (data) {
          try { window.__sentWsMessages.push(JSON.parse(data)); } catch {}
          return origSend(data);
        };
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      Object.assign(window.WebSocket, { CONNECTING: OrigWS.CONNECTING, OPEN: OrigWS.OPEN, CLOSING: OrigWS.CLOSING, CLOSED: OrigWS.CLOSED });

      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, opts) {
        const ctx = origGetContext.call(this, type, opts);
        if (type === '2d' && this.id === 'drawCanvas' && ctx && !ctx.__directionHooked) {
          ctx.__directionHooked = true;
          const origFillRect = ctx.fillRect.bind(ctx);
          ctx.fillRect = function (x, y, w, h) {
            // Reset per-frame counters on background turf clear
            if (x === 0 && y === 0 && String(ctx.fillStyle).toLowerCase() === '#163a1e') {
              window.__drawCanvasStats = { checkerWhiteFills: 0, checkerDarkFills: 0, launchArrowFills: 0, whiteChevronStrokes: 0 };
            }
            return origFillRect(x, y, w, h);
          };
          const origFill = ctx.fill.bind(ctx);
          ctx.fill = function (...args) {
            const style = String(ctx.fillStyle).toLowerCase();
            if (style === '#f8fafc') window.__drawCanvasStats.checkerWhiteFills++;
            else if (style === '#0f172a') window.__drawCanvasStats.checkerDarkFills++;
            else if (style === '#22c55e') window.__drawCanvasStats.launchArrowFills++;
            return origFill(...args);
          };
          const origStroke = ctx.stroke.bind(ctx);
          ctx.stroke = function (...args) {
            const style = String(ctx.strokeStyle).toLowerCase();
            if (style === '#f8fafc') window.__drawCanvasStats.whiteChevronStrokes++;
            return origStroke(...args);
          };
        }
        return ctx;
      };
    });

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'DrawTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#drawCanvas')).toBeVisible();

      // Clearing the preloaded track disables #reverseTrackBtn
      await page.click('#clearTrackBtn');
      await page.click('#clearTrackBtn');
      await expect(page.locator('#reverseTrackBtn')).toBeDisabled();

      // Verify 5-button toolbar fits cleanly at 390px with >= 44px touch targets
      const toolbarLayout = await page.evaluate(() => {
        const bar = document.querySelector('.draw-zoom-bar');
        const barRect = bar.getBoundingClientRect();
        const btns = Array.from(bar.querySelectorAll('button')).map((b) => {
          const r = b.getBoundingClientRect();
          return { id: b.id, width: r.width, height: r.height, right: r.right };
        });
        return { viewportW: window.innerWidth, barRight: barRect.right, scrollOverflow: bar.scrollWidth > bar.clientWidth + 1, btns };
      });
      expect(toolbarLayout.scrollOverflow).toBe(false);
      expect(toolbarLayout.barRight).toBeLessThanOrEqual(toolbarLayout.viewportW + 1);
      for (const b of toolbarLayout.btns) {
        expect(b.width, `${b.id} width >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(b.height, `${b.id} height >= 44px`).toBeGreaterThanOrEqual(43.5);
      }

      // Draw a freehand oval loop on #drawCanvas with >40 sampled points
      const box = await page.locator('#drawCanvas').boundingBox();
      expect(box).toBeTruthy();
      const cx = box.x + box.width * 0.5;
      const cy = box.y + box.height * 0.5;
      const rx = box.width * 0.36;
      const ry = box.height * 0.34;
      const steps = 64;
      await page.mouse.move(cx + rx, cy);
      await page.mouse.down();
      for (let i = 1; i <= steps; i++) {
        const ang = (i / steps) * Math.PI * 2;
        await page.mouse.move(cx + Math.cos(ang) * rx, cy + Math.sin(ang) * ry);
      }
      await page.mouse.up();

      // Confirm loop validated as Trať OK and reverse button is enabled
      await expect(page.locator('#drawStatusPill')).toHaveClass(/is-valid/, { timeout: 5000 });
      await expect(page.locator('#drawStatusText')).toContainText('Trať OK');
      await expect(page.locator('#reverseTrackBtn')).toBeEnabled();

      // Verify >40 points were sampled and checkered start line + launch arrow + chevrons rendered
      const beforeDraft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(beforeDraft && Array.isArray(beforeDraft.points)).toBe(true);
      expect(beforeDraft.points.length).toBeGreaterThan(40);

      const renderStats = await page.evaluate(() => window.__drawCanvasStats);
      expect(renderStats.checkerWhiteFills).toBe(12);
      expect(renderStats.checkerDarkFills).toBe(12);
      expect(renderStats.launchArrowFills).toBeGreaterThanOrEqual(1);
      expect(renderStats.whiteChevronStrokes).toBeGreaterThanOrEqual(4);

      // Click Otočit směr: rawDrawPoints[0] stays fixed, rawDrawPoints.slice(1) reverses
      await page.click('#reverseTrackBtn');
      const reversedDraft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(reversedDraft.points.length).toBe(beforeDraft.points.length);
      expect(reversedDraft.points[0]).toEqual(beforeDraft.points[0]);
      expect(reversedDraft.points.slice(1)).toEqual([...beforeDraft.points.slice(1)].reverse());
      await expect(page.locator('#drawStatusPill')).toHaveClass(/is-valid/);

      // Click Zpět: restores prior direction
      await page.click('#undoTrackBtn');
      const undoneDraft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(undoneDraft.points).toEqual(beforeDraft.points);

      // Load Monza preset, then reverse -> clears activePresetKey and saves reversed custom points
      const monzaBtn = page.locator('.preset-track-btn[data-preset="monza"]');
      await monzaBtn.click();
      await expect(monzaBtn).toHaveAttribute('aria-pressed', 'true');
      const monzaBefore = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));

      await page.click('#reverseTrackBtn');
      await expect(monzaBtn).toHaveAttribute('aria-pressed', 'false');
      const monzaReversed = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(monzaReversed.points[0]).toEqual(monzaBefore.points[0]);
      expect(monzaReversed.points.slice(1)).toEqual([...monzaBefore.points.slice(1)].reverse());

      await page.click('#saveTrackBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });
      const sentMsgs = await page.evaluate(() => window.__sentWsMessages);
      const drawSaveMsg = [...sentMsgs].reverse().find((m) => m && (m.type === 'draw' || m.type === 'presetTrack'));
      expect(drawSaveMsg && drawSaveMsg.type).toBe('draw');
      expect(Array.isArray(drawSaveMsg.raw) && drawSaveMsg.raw.length).toBe(monzaReversed.points.length);
    } finally {
      await closeServer();
    }
  });
});

test.describe('Spectator mode focus transfer & arrow-key guards', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  async function setupSpectatorRace(page, baseUrl) {
    await page.addInitScript(() => {
      const OrigWS = window.WebSocket;
      const bridge = {
        myId: null,
        players: [],
        freezeIncomingState: false,
        listeners: [],
        inject(msg) {
          const ev = new MessageEvent('message', { data: JSON.stringify(msg) });
          for (const fn of this.listeners.slice()) fn(ev);
        },
      };
      window.__wsTestBridge = bridge;
      window.WebSocket = function (...args) {
        const ws = new OrigWS(...args);
        const origAdd = ws.addEventListener.bind(ws);
        ws.addEventListener = function (type, listener, options) {
          if (type === 'message' && typeof listener === 'function') {
            const wrapped = function (ev) {
              try {
                const parsed = JSON.parse(ev.data);
                if (parsed.type === 'welcome') bridge.myId = parsed.id;
                if (parsed.type === 'raceMeta' && Array.isArray(parsed.players)) {
                  bridge.players = parsed.players;
                }
                if (bridge.freezeIncomingState && parsed.type === 'state') {
                  return;
                }
              } catch {}
              return listener.call(this, ev);
            };
            bridge.listeners.push(listener);
            return origAdd(type, wrapped, options);
          }
          return origAdd(type, listener, options);
        };
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      window.WebSocket.CONNECTING = OrigWS.CONNECTING;
      window.WebSocket.OPEN = OrigWS.OPEN;
      window.WebSocket.CLOSING = OrigWS.CLOSING;
      window.WebSocket.CLOSED = OrigWS.CLOSED;
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.fill('#playerNameInput', 'SpecTester');
    await page.click('#joinBtn');
    await expect(page.locator('#lobbyScreen.active')).toBeVisible();

    // Add 2 bots so we have 2 active spectator targets
    await page.click('#tabBtnSettings');
    await expect(page.locator('#tabSettings.active')).toBeVisible();
    await page.click('.bot-count-btn[data-bots="2"]');
    await page.click('#tabBtnRace');
    await expect(page.locator('#tabRace.active')).toBeVisible();
    if (await page.locator('#startRaceBtn').isDisabled()) {
      await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
    }
    await expect(page.locator('#startRaceBtn')).toBeEnabled();
    await page.click('#startRaceBtn');
    await expect(page.locator('#raceScreen.active')).toBeVisible();
    await expect(page.locator('#gasPedal')).toBeVisible();

    await expect.poll(() => page.evaluate(() => {
      const b = window.__wsTestBridge;
      return b && b.myId !== null && b.players.length >= 3;
    })).toBe(true);

    // Freeze live server state ticks so synthetic transitions are 100% deterministic
    const ids = await page.evaluate(() => {
      window.__wsTestBridge.freezeIncomingState = true;
      const myId = window.__wsTestBridge.myId;
      const botIds = window.__wsTestBridge.players.filter((p) => p.id !== myId).map((p) => p.id);
      return { myId, bot1: botIds[0], bot2: botIds[1] };
    });

    const sendState = async (phase, cars) => {
      await page.evaluate(({ p, c }) => {
        window.__wsTestBridge.inject({
          type: 'state',
          phase: p,
          cd: p === 'countdown' ? 3 : 0,
          isQualifying: false,
          lapsTarget: 3,
          delta: false,
          cars: c,
        });
      }, { p: phase, c: cars });
    };

    const carTuple = (id, flags, rank) => [id, 400 + rank * 20, 300, 0, 0, 1, 10, flags, flags ? 0 : 180, rank, 0];
    return { ids, sendState, carTuple };
  }

  test('transfers focus cleanly across all spectator transitions without dropping to document.body', async ({ page }) => {
    const server = await startFreshServer();
    try {
      const { ids, sendState, carTuple } = await setupSpectatorRace(page, server.baseUrl);
      const FLAG_EXPLODED = 4;

      const gasPedal = page.locator('#gasPedal');
      const spectatorPill = page.locator('#spectatorPill');
      const prevBtn = page.locator('#spectatorPrevBtn');
      const nextBtn = page.locator('#spectatorNextBtn');
      const overviewBtn = page.locator('#spectatorOverviewBtn');
      const raceMenuBtn = page.locator('#raceMenuBtn');

      // Ensure active race phase with local player still driving
      await sendState('race', [
        carTuple(ids.myId, 0, 1),
        carTuple(ids.bot1, 0, 2),
        carTuple(ids.bot2, 0, 3),
      ]);
      await expect(gasPedal).toBeVisible();
      await expect(spectatorPill).toBeHidden();

      // 1. Focus #gasPedal, then enter spectator mode with 2 active bots -> focus transfers to #spectatorPrevBtn
      await gasPedal.focus();
      await expect(gasPedal).toBeFocused();
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, 0, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      await expect(gasPedal).toBeHidden();
      await expect(prevBtn).toBeEnabled();
      await expect(prevBtn).toBeFocused();

      // 2. Active cars drop from 2 to 1 while #spectatorPrevBtn is focused -> focus moves to #spectatorOverviewBtn
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, FLAG_EXPLODED, 2),
      ]);
      await expect(prevBtn).toBeDisabled();
      await expect(nextBtn).toBeDisabled();
      await expect(overviewBtn).toBeFocused();

      // 3. Enter on #spectatorNextBtn from 1-bot overview mode -> returns to follow mode, disables nav buttons, moves focus to #spectatorOverviewBtn
      await page.keyboard.press('Enter');
      await expect(overviewBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(nextBtn).toBeEnabled();
      await nextBtn.focus();
      await expect(nextBtn).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(overviewBtn).toHaveAttribute('aria-pressed', 'false');
      await expect(nextBtn).toBeDisabled();
      await expect(overviewBtn).toBeFocused();

      // 4. Countdown reset while #spectatorOverviewBtn is focused (manual mode) -> moves focus to #gasPedal
      await sendState('countdown', [
        carTuple(ids.myId, 0, 1),
        carTuple(ids.bot1, 0, 2),
        carTuple(ids.bot2, 0, 3),
      ]);
      await expect(spectatorPill).toBeHidden();
      await expect(gasPedal).toBeVisible();
      await expect(gasPedal).toBeFocused();

      // 5. Enter spectator mode with only 1 active bot while #gasPedal is focused -> skips disabled prev/next and focuses #spectatorOverviewBtn
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, FLAG_EXPLODED, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      await expect(prevBtn).toBeDisabled();
      await expect(overviewBtn).toBeFocused();

      // 6. Switch to one_thumb mode while driving (#autoGasBtn is hidden in spectator mode),
      //    re-enter spectator mode with #spectatorOverviewBtn focused, then countdown reset -> falls back to #raceMenuBtn
      await sendState('race', [
        carTuple(ids.myId, 0, 1),
        carTuple(ids.bot1, 0, 2),
        carTuple(ids.bot2, 0, 3),
      ]);
      await expect(spectatorPill).toBeHidden();
      await page.click('#raceMenuBtn');
      await expect(page.locator('#autoGasBtn')).toBeVisible();
      await page.click('#autoGasBtn'); // auto_gas
      await page.click('#autoGasBtn'); // one_thumb
      await expect(page.locator('#autoGasBtn')).toHaveAttribute('data-control-mode', 'one_thumb');
      await page.keyboard.press('Escape');
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, FLAG_EXPLODED, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      await expect(page.locator('#autoGasBtn')).toBeHidden();
      await overviewBtn.focus();
      await expect(overviewBtn).toBeFocused();
      await sendState('countdown', [
        carTuple(ids.myId, 0, 1),
        carTuple(ids.bot1, 0, 2),
        carTuple(ids.bot2, 0, 3),
      ]);
      await expect(spectatorPill).toBeHidden();
      await expect(gasPedal).toBeHidden();
      await expect(raceMenuBtn).toBeFocused();

      // 7. Menu open during background spectator entry does not steal focus from #raceMenuPopover
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#soundToggleBtn')).toBeFocused();
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, 0, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      await expect(page.locator('#soundToggleBtn')).toBeFocused();

      // 8. Entering spectator mode while a driving-only menu button (#autoGasBtn) is focused
      //    transfers focus to #soundToggleBtn instead of dropping to document.body
      await sendState('race', [
        carTuple(ids.myId, 0, 1),
        carTuple(ids.bot1, 0, 2),
        carTuple(ids.bot2, 0, 3),
      ]);
      await expect(spectatorPill).toBeHidden();
      const autoGasBtn = page.locator('#autoGasBtn');
      await expect(autoGasBtn).toBeVisible();
      await autoGasBtn.focus();
      await expect(autoGasBtn).toBeFocused();
      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, 0, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      await expect(autoGasBtn).toBeHidden();
      await expect(page.locator('#soundToggleBtn')).toBeFocused();
    } finally {
      await server.close();
    }
  });

  test('guards global spectator ArrowLeft/ArrowRight when race menu or interactive controls are active', async ({ page }) => {
    const server = await startFreshServer();
    try {
      const { ids, sendState, carTuple } = await setupSpectatorRace(page, server.baseUrl);
      const FLAG_EXPLODED = 4;

      const spectatorPill = page.locator('#spectatorPill');
      const spectatorLabel = page.locator('#spectatorLabel');
      const raceMenuBtn = page.locator('#raceMenuBtn');
      const raceMenuPopover = page.locator('#raceMenuPopover');
      const soundToggleBtn = page.locator('#soundToggleBtn');
      const raceScreen = page.locator('#raceScreen');

      await sendState('race', [
        carTuple(ids.myId, FLAG_EXPLODED, 3),
        carTuple(ids.bot1, 0, 1),
        carTuple(ids.bot2, 0, 2),
      ]);
      await expect(spectatorPill).toBeVisible();
      const initialLabel = await spectatorLabel.textContent();

      const dispatchArrow = (targetSel, key) => page.evaluate(({ sel, k }) => {
        const el = document.querySelector(sel);
        el.focus();
        const ev = new KeyboardEvent('keydown', { key: k, code: k, cancelable: true, bubbles: true });
        el.dispatchEvent(ev);
        return ev.defaultPrevented;
      }, { sel: targetSel, k: key });

      // 1. Blocked while #raceMenuBtn is focused (menu closed)
      expect(await dispatchArrow('#raceMenuBtn', 'ArrowRight')).toBe(false);
      expect(await dispatchArrow('#raceMenuBtn', 'ArrowLeft')).toBe(false);
      await expect(spectatorLabel).toHaveText(initialLabel);

      // 2. Blocked while #raceMenuPopover is open and #soundToggleBtn is focused
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(soundToggleBtn).toBeFocused();
      expect(await dispatchArrow('#soundToggleBtn', 'ArrowRight')).toBe(false);
      expect(await dispatchArrow('#soundToggleBtn', 'ArrowLeft')).toBe(false);
      await expect(spectatorLabel).toHaveText(initialLabel);

      // Escape closes #raceMenuPopover and returns focus to #raceMenuBtn
      await page.keyboard.press('Escape');
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toBeFocused();

      // When menu is opened via pointer click (focus outside #raceQuickMenu),
      // focusing #raceScreen keeps raceMenuOpen true and blocks global arrows until Escape
      await raceMenuBtn.click();
      await expect(raceMenuPopover).toBeVisible();
      expect(await dispatchArrow('#raceScreen', 'ArrowRight')).toBe(false);
      await expect(spectatorLabel).toHaveText(initialLabel);

      // Escape still closes #raceMenuPopover and returns focus to #raceMenuBtn
      await page.keyboard.press('Escape');
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toBeFocused();

      // 3. Blocked when an open <dialog> or [role="dialog"] is active
      const dialogBlocked = await page.evaluate(() => {
        const dlg = document.createElement('dialog');
        dlg.id = 'testSpectatorDialog';
        dlg.tabIndex = -1;
        document.body.appendChild(dlg);
        dlg.showModal();
        dlg.focus();
        const rightEv = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', cancelable: true, bubbles: true });
        dlg.dispatchEvent(rightEv);
        const leftEv = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', cancelable: true, bubbles: true });
        dlg.dispatchEvent(leftEv);
        dlg.close();
        dlg.remove();

        const roleDlg = document.createElement('div');
        roleDlg.setAttribute('role', 'dialog');
        roleDlg.tabIndex = -1;
        document.body.appendChild(roleDlg);
        roleDlg.focus();
        const roleRightEv = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', cancelable: true, bubbles: true });
        roleDlg.dispatchEvent(roleRightEv);
        roleDlg.remove();

        return {
          dialogRightPrevented: rightEv.defaultPrevented,
          dialogLeftPrevented: leftEv.defaultPrevented,
          roleDialogRightPrevented: roleRightEv.defaultPrevented,
        };
      });
      expect(dialogBlocked.dialogRightPrevented).toBe(false);
      expect(dialogBlocked.dialogLeftPrevented).toBe(false);
      expect(dialogBlocked.roleDialogRightPrevented).toBe(false);
      await expect(spectatorLabel).toHaveText(initialLabel);

      // 4. Working when #raceScreen is focused and #raceMenuPopover / dialogs are closed
      expect(await dispatchArrow('#raceScreen', 'ArrowRight')).toBe(true);
      await expect(spectatorLabel).not.toHaveText(initialLabel);
      const afterRightLabel = await spectatorLabel.textContent();
      expect(await dispatchArrow('#raceScreen', 'ArrowLeft')).toBe(true);
      await expect(spectatorLabel).toHaveText(initialLabel);
      expect(afterRightLabel).not.toBe(initialLabel);
      await expect(raceScreen).toBeFocused();

      // 4. Backward Shift+Tab from #soundToggleBtn -> #raceMenuBtn keeps popover open,
      //    then Shift+Tab past #raceMenuBtn closes popover and keeps focus on #spectatorOverviewBtn
      const overviewBtn = page.locator('#spectatorOverviewBtn');
      await raceMenuBtn.focus();
      await page.keyboard.press('Enter');
      await expect(raceMenuPopover).toBeVisible();
      await expect(soundToggleBtn).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(raceMenuBtn).toBeFocused();
      await expect(raceMenuPopover).toBeVisible();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Shift+Tab');
      await expect(overviewBtn).toBeFocused();
      await expect(raceMenuPopover).toBeHidden();
      await expect(raceMenuBtn).toHaveAttribute('aria-expanded', 'false');
    } finally {
      await server.close();
    }
  });

  test('Visual track library on 390x844: search/filters, SVG previews, inline rename, overwrite, verified WS load & activeTrack status', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const app = createAppServer();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const validPoints = [
      { x: 260, y: 260 },
      { x: 640, y: 200 },
      { x: 1120, y: 240 },
      { x: 1260, y: 460 },
      { x: 1100, y: 660 },
      { x: 620, y: 700 },
      { x: 240, y: 540 },
    ];
    let myTracks = [
      { id: 'track-own-1', name: 'Moje Monza', map_size: 'standard', biome: 'europe', length: 2807, is_public: true, owner_name: 'Hostik', preview_path: 'M14 44L20 20L44 14L54 28L42 50Z' },
      { id: 'track-own-2', name: 'Noční okruh', map_size: 'large', biome: 'desert', length: 3410, is_public: false, owner_name: 'Hostik', preview_path: 'M16 18L44 14L48 30L44 50L14 44Z' },
    ];
    const publicOnlyTracks = [
      { id: 'track-pub-bad', name: 'Rozbitá trať', map_size: 'standard', biome: 'monaco', length: 2100, is_public: true, owner_name: 'Petr', preview_path: 'M12 36L38 16L50 36L28 52Z' },
    ];
    const apiLog = { patch: [], post: [] };

    await page.addInitScript(() => {
      try { localStorage.setItem('f1DrivingAuthTokenV11', 'test-visual-lib-token'); } catch {}
    });
    await page.route('**/api/config', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ authEnabled: true }),
    }));
    await page.route('**/api/profile', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'user-host', display_name: 'Hostik' }),
    }));
    await page.route('**/api/tracks**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      const loadMatch = url.pathname.match(/^\/api\/tracks\/([^/]+)\/load$/);
      if (loadMatch && method === 'POST') {
        const id = decodeURIComponent(loadMatch[1]);
        const body = req.postDataJSON() || {};
        if (id === 'track-pub-bad') {
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Trať obsahuje neplatnou geometrii.' }),
          });
        }
        const found = myTracks.find((t) => t.id === id);
        if (!found) {
          return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Trať nenalezena.' }) });
        }
        const loaded = app.engine.loadCloudTrack({
          sessionToken: body.sessionToken || '',
          points: validPoints,
          mapSize: found.map_size,
          biome: found.biome,
          trackMeta: { id: found.id, name: found.name, ownerName: found.owner_name },
        });
        return route.fulfill({
          status: loaded.ok ? 200 : (loaded.status || 400),
          contentType: 'application/json',
          body: JSON.stringify(loaded.ok ? { ok: true, track: { ...found, map_size: loaded.mapSize, biome: loaded.biome, length: loaded.length } } : { error: loaded.error }),
        });
      }
      const match = url.pathname.match(/^\/api\/tracks\/([^/]+)$/);
      if (!match && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            myTracks,
            publicTracks: [...myTracks.filter((t) => t.is_public), ...publicOnlyTracks],
          }),
        });
      }
      if (!match && method === 'POST') {
        const body = req.postDataJSON() || {};
        apiLog.post.push(body);
        const created = { id: `track-new-${apiLog.post.length}`, ...body, length: 2600, owner_name: 'Hostik' };
        myTracks = [created, ...myTracks];
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ track: created }) });
      }
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === 'GET') {
          if (id === 'track-pub-bad') {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ track: { ...publicOnlyTracks[0], points: [{ x: 100, y: 100 }, { x: 105, y: 105 }] } }),
            });
          }
          const found = myTracks.find((t) => t.id === id);
          return route.fulfill({
            status: found ? 200 : 404,
            contentType: 'application/json',
            body: JSON.stringify(found ? { track: { ...found, points: validPoints } } : { error: 'Trať nenalezena.' }),
          });
        }
        if (method === 'PATCH') {
          const body = req.postDataJSON() || {};
          apiLog.patch.push({ id, body });
          myTracks = myTracks.map((t) => (t.id === id ? {
            ...t,
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.is_public !== undefined ? { is_public: Boolean(body.is_public) } : {}),
            ...(body.biome !== undefined ? { biome: body.biome } : {}),
            ...(body.map_size !== undefined ? { map_size: body.map_size } : {}),
          } : t));
          const updated = myTracks.find((t) => t.id === id);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ track: updated }) });
        }
      }
      return route.continue();
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'Hostik');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Default preset active track shown in #trackStatusLabel
      await expect(page.locator('#trackStatusLabel')).toContainText('Monza');
      await expect(page.locator('#trackStatusLabel')).toContainText('F1 Okruh');

      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible();

      // 1. SVG silhouette previews rendered in every row
      await expect(page.locator('#myTracksList .track-row .track-row-preview svg path')).toHaveCount(4);
      await expect(page.locator('#publicTracksList .track-row .track-row-preview svg path')).toHaveCount(4);

      // 2. Filter by biome chip ("Poušť (Noc)") and search, plus empty-filter reset
      await page.click('#trackFilterChips button[data-filter-biome="desert"]');
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(1);
      await expect(page.locator('#myTracksList .track-row-name')).toHaveText('Noční okruh');
      await expect(page.locator('#publicTracksList .track-empty-filter-row')).toBeVisible();

      await page.click('#publicTracksList .track-filter-reset-btn');
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(2);

      await page.fill('#trackSearchInput', 'Monza');
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(1);
      await page.fill('#trackSearchInput', '');
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(2);

      // 3. Inline rename via PATCH /api/tracks/:id and focus restoration
      const renameBtn = page.locator('#myTracksList button[data-track-id="track-own-1"][data-action="rename"]');
      await renameBtn.click();
      const renameInput = page.locator('#myTracksList .track-rename-input');
      await expect(renameInput).toBeFocused();
      await renameInput.fill('Monza GP');
      await renameInput.press('Enter');
      await expect(page.locator('#myTracksList .track-row-name').first()).toHaveText('Monza GP');
      await expect(page.locator('#myTracksList button[data-track-id="track-own-1"][data-action="rename"]')).toBeFocused();
      expect(apiLog.patch.some((p) => p.id === 'track-own-1' && p.body.name === 'Monza GP')).toBe(true);

      // 4. Server trackError on load keeps host on #tabTracks and shows error without loaded confirmation
      await page.click('#publicTracksList button[data-track-id="track-pub-bad"][data-action="load"]');
      await expect(page.locator('#tabTracks.active')).toBeVisible();
      await expect(page.locator('#lobbyError')).toBeVisible();
      await expect(page.locator('#lobbyInfo')).not.toContainText('Rozbitá trať');

      // 5. Verified WS load switches to #tabRace, updates #trackStatusLabel, and marks Aktivní in #tabTracks
      await page.click('#myTracksList button[data-track-id="track-own-1"][data-action="load"]');
      await expect(page.locator('#tabRace.active')).toBeVisible();
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza GP“ načtena.');
      await expect(page.locator('#trackStatusLabel')).toContainText('Monza GP');
      await expect(page.locator('#trackStatusLabel')).toContainText('Hostik');

      await page.click('#tabBtnTracks');
      await expect(page.locator('#myTracksList .track-row.is-active .track-active-badge')).toHaveText('Aktivní');

      // 6. Overwrite active personal track via PATCH /api/tracks/:id without creating duplicate
      await expect(page.locator('#saveTrackModeGroup')).toBeVisible();
      await expect(page.locator('#saveModeOverwriteBtn')).toHaveAttribute('aria-pressed', 'true');
      await page.fill('#favTrackName', 'Monza GP v2');
      await page.click('#saveFavBtn');
      await expect(page.locator('#lobbyInfo')).toHaveText('Trať „Monza GP v2“ přepsána.');
      expect(apiLog.post).toHaveLength(0);
      expect(apiLog.patch.some((p) => p.id === 'track-own-1' && p.body.name === 'Monza GP v2' && Array.isArray(p.body.points))).toBe(true);
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(2);

      // 7. Mobile touch targets & zero horizontal overflow at 390x844
      const layoutMetrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        const buttons = Array.from(document.querySelectorAll('#tabTracks button:not([hidden])')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const minHeight = buttons.reduce((min, el) => Math.min(min, el.getBoundingClientRect().height), Infinity);
        return { overflow, minHeight };
      });
      expect(layoutMetrics.overflow).toBe(false);
      expect(layoutMetrics.minHeight).toBeGreaterThanOrEqual(40);
    } finally {
      for (const client of app.wss.clients) { try { client.terminate(); } catch {} }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    }
  });
});

test.describe('Tap steering, waypoint tap mode, and race help sheet (WCAG 2.2)', () => {
  async function startIsolatedServer() {
    const app = createAppServer();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    return {
      url: `http://127.0.0.1:${port}`,
      close: async () => {
        for (const ws of app.wss.clients) { try { ws.close(); } catch {} }
        if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
        await app.close();
      }
    };
  }

  test('Track editor #resetZoomBtn Label-in-Name and Body single-pointer waypoint drawing pass axe-core', async ({ page }) => {
    const server = await startIsolatedServer();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(server.url);
      await page.fill('#playerNameInput', 'TapDrawer');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();

      // 1. Default and zoomed #resetZoomBtn accessible name starts with visible zoom text
      const resetZoomBtn = page.locator('#resetZoomBtn');
      await expect(resetZoomBtn).toHaveText('1,0×');
      await expect(resetZoomBtn).toHaveAttribute('aria-label', /^1,0×:/);

      await page.click('#zoomInBtn');
      const zoomedText = (await resetZoomBtn.textContent()).trim();
      const zoomedAria = await resetZoomBtn.getAttribute('aria-label');
      expect(zoomedAria.startsWith(zoomedText)).toBe(true);

      // Zero axe violations on #drawScreen (zoomed)
      const zoomedAxe = await new AxeBuilder({ page }).include('#drawScreen').withTags(WCAG_TAGS).analyze();
      expect(zoomedAxe.violations, JSON.stringify(zoomedAxe.violations, null, 2)).toEqual([]);

      await resetZoomBtn.click();
      await expect(resetZoomBtn).toHaveText('1,0×');
      await expect(resetZoomBtn).toHaveAttribute('aria-label', /^1,0×:/);

      // 2. Clear any preloaded track, switch to Body mode, verify >=44x44 target and aria-pressed
      const clearBtn = page.locator('#clearTrackBtn');
      if (await clearBtn.isEnabled()) {
        await clearBtn.click();
        await clearBtn.click();
      }
      const pointsBtn = page.locator('#drawPointsModeBtn');
      const pointsBox = await pointsBtn.boundingBox();
      expect(pointsBox.width).toBeGreaterThanOrEqual(44);
      expect(pointsBox.height).toBeGreaterThanOrEqual(44);
      await pointsBtn.click();
      await expect(pointsBtn).toHaveAttribute('aria-pressed', 'true');

      // 3. Tap 8 waypoints around an oval without dragging to form a valid closed loop
      const canvas = page.locator('#drawCanvas');
      const box = await canvas.boundingBox();
      const waypoints = [
        [0.25, 0.25], [0.50, 0.20], [0.75, 0.25], [0.80, 0.50],
        [0.75, 0.75], [0.50, 0.80], [0.25, 0.75], [0.20, 0.50],
      ];
      for (const [rx, ry] of waypoints) {
        await page.mouse.click(box.x + box.width * rx, box.y + box.height * ry);
      }

      const saveBtn = page.locator('#saveTrackBtn');
      await expect(saveBtn).toBeEnabled();
      await expect(page.locator('#drawStatusPill')).toHaveClass(/is-valid/);

      // Zero axe violations on #drawScreen (Body mode with valid loop)
      const drawAxe = await new AxeBuilder({ page }).include('#drawScreen').withTags(WCAG_TAGS).analyze();
      expect(drawAxe.violations, JSON.stringify(drawAxe.violations, null, 2)).toEqual([]);

      // Save track and return to lobby
      await saveBtn.click();
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
    } finally {
      await server.close();
    }
  });

  test('Race screen tap steering mode, handLayout mirroring, and Nápověda help sheet pass axe-core', async ({ page }) => {
    const server = await startIsolatedServer();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(server.url);
      await page.fill('#playerNameInput', 'TapSteerer');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Select time-trial mode + preset track and start race
      await page.click('#tabBtnSettings');
      await page.click('.mode-btn[data-mode="time"]');
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      await page.click('.preset-track-btn[data-preset="monza"]');
      await page.click('#saveTrackBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#tabBtnRace');
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();

      // 1. Open Ovládání menu and switch to Řízení: Tlačítka
      await page.click('#raceMenuBtn');
      await expect(page.locator('#raceMenuPopover')).toBeVisible();
      const steeringModeBtn = page.locator('#steeringModeBtn');
      await expect(steeringModeBtn).toContainText('Volant');
      await steeringModeBtn.click();
      await expect(steeringModeBtn).toContainText('Tlačítka');
      await expect(page.locator('#raceScreen')).toHaveClass(/tap-steering-active/);

      const leftBtn = page.locator('#steerLeftBtn');
      const rightBtn = page.locator('#steerRightBtn');
      await expect(leftBtn).toBeVisible();
      await expect(rightBtn).toBeVisible();
      await expect(page.locator('#steeringWheel')).toBeHidden();

      // Verify >= 44x44 targets and no overlap with Ovládání pill
      const leftBox = await leftBtn.boundingBox();
      const rightBox = await rightBtn.boundingBox();
      const menuBox = await page.locator('#raceMenuBtn').boundingBox();
      expect(leftBox.width).toBeGreaterThanOrEqual(44);
      expect(leftBox.height).toBeGreaterThanOrEqual(44);
      expect(rightBox.width).toBeGreaterThanOrEqual(44);
      expect(rightBox.height).toBeGreaterThanOrEqual(44);
      expect(rightBox.x + rightBox.width).toBeLessThanOrEqual(menuBox.x + 2);

      // Verify handLayout mirroring moves tapSteeringPad to right side
      await page.click('#handLayoutBtn');
      await expect(page.locator('#raceScreen')).toHaveClass(/controls-swapped/);
      const swappedLeftBox = await leftBtn.boundingBox();
      expect(swappedLeftBox.x).toBeGreaterThan(menuBox.x + menuBox.width - 2);
      // Mirror back to left
      await page.click('#handLayoutBtn');

      // Single-pointer tap on Vpravo → and ← Vlevo updates pressed state / steering without dragging
      await page.click('#raceMenuBtn'); // close popover
      await expect(page.locator('#raceMenuPopover')).toBeHidden();
      await rightBtn.click();
      await leftBtn.click();

      // Space on focused steering button must NOT trigger global gas pedal
      await leftBtn.focus();
      await page.keyboard.down('Space');
      await expect(page.locator('#gasPedal')).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.up('Space');

      // 2. Open Nápověda help sheet from Ovládání
      await page.click('#raceMenuBtn');
      await page.click('#raceHelpBtn');
      const helpSheet = page.locator('#raceHelpSheet');
      await expect(helpSheet).toBeVisible();
      await expect(helpSheet).toContainText('Tlačítka');
      await expect(helpSheet).toContainText('A / D');
      await expect(helpSheet).toContainText('Mezerník');

      // Help sheet must be cleanly above the gas pedal top edge
      const helpBox = await helpSheet.boundingBox();
      const gasBox = await page.locator('#gasPedal').boundingBox();
      expect(helpBox.y + helpBox.height).toBeLessThanOrEqual(gasBox.y);

      // Zero axe violations on #raceScreen with tap steering + help sheet open
      const raceAxe = await new AxeBuilder({ page }).include('#raceScreen').withTags(WCAG_TAGS).analyze();
      expect(raceAxe.violations, JSON.stringify(raceAxe.violations, null, 2)).toEqual([]);

      // 3. Escape closes help sheet and returns focus to #raceMenuBtn
      await page.keyboard.press('Escape');
      await expect(helpSheet).toBeHidden();
      await expect(page.locator('#raceMenuBtn')).toBeFocused();

      // Reopen and close with close button
      await page.click('#raceMenuBtn');
      await page.click('#raceHelpBtn');
      await expect(helpSheet).toBeVisible();
      await page.click('#raceHelpCloseBtn');
      await expect(helpSheet).toBeHidden();

      // 4. Verify disabling WASD shortcuts updates Nápověda sheet instructions
      await page.evaluate(() => {
        localStorage.setItem('f1DrivingWasdShortcutsV11', 'false');
      });
      await page.reload();
      await expect(page.locator('#raceScreen.active')).toBeVisible();
      await page.click('#raceMenuBtn');
      await page.click('#raceHelpBtn');
      await expect(helpSheet).toBeVisible();
      await expect(helpSheet).not.toContainText('A / D');
      await expect(helpSheet).toContainText('← / →');
      await page.keyboard.press('Escape');
      await expect(helpSheet).toBeHidden();
    } finally {
      await server.close();
    }
  });
});

test.describe('Track editor open-stroke continuation and pinch-pause state machine', () => {
  test('360x640 mobile 2x zoom preserves open stroke across Posun pan & pinch-pause, undoes by segment, persists open draft, closes via Uzavřít smyčku, and clears to empty', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    await page.addInitScript(() => {
      window.__openStrokeRenderStats = { closePathCount: 0, cyanHandleStrokes: 0, continuationLabels: 0 };
      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        const ctx = origGetContext.call(this, type, ...args);
        if (type === '2d' && this.id === 'drawCanvas' && ctx && !ctx.__openStrokeHooked) {
          ctx.__openStrokeHooked = true;
          const origFillRect = ctx.fillRect.bind(ctx);
          const origClosePath = ctx.closePath.bind(ctx);
          const origStroke = ctx.stroke.bind(ctx);
          const origFillText = ctx.fillText.bind(ctx);
          ctx.fillRect = function (...fArgs) {
            if (String(this.fillStyle || '').toLowerCase() === '#163a1e') {
              window.__openStrokeRenderStats = { closePathCount: 0, cyanHandleStrokes: 0, continuationLabels: 0 };
            }
            return origFillRect(...fArgs);
          };
          ctx.closePath = function (...cArgs) {
            window.__openStrokeRenderStats.closePathCount++;
            return origClosePath(...cArgs);
          };
          ctx.stroke = function (...sArgs) {
            if (String(this.strokeStyle || '').toLowerCase() === '#22d3ee') {
              window.__openStrokeRenderStats.cyanHandleStrokes++;
            }
            return origStroke(...sArgs);
          };
          ctx.fillText = function (text, ...tArgs) {
            if (text === 'Pokračuj odtud') {
              window.__openStrokeRenderStats.continuationLabels++;
            }
            return origFillText(text, ...tArgs);
          };
        }
        return ctx;
      };
    });

    try {
      await page.setViewportSize({ width: 360, height: 640 });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'MobileHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#drawCanvas')).toBeVisible();

      // Clear any preloaded track so we start in empty state
      if (await page.locator('#clearTrackBtn').isEnabled()) {
        await page.click('#clearTrackBtn');
        await page.click('#clearTrackBtn');
      }
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'empty');

      // Zoom to 2,0x (two clicks of +0.5 from 1.0)
      await page.click('#zoomInBtn');
      await page.click('#zoomInBtn');
      await expect(page.locator('#drawZoomResetLabel')).toHaveText('2,0×');

      const box = await page.locator('#drawCanvas').boundingBox();
      expect(box).toBeTruthy();

      // Helper to dispatch pointer events on #drawCanvas
      const dispatchPointer = async (type, pointerId, clientX, clientY) => {
        await page.evaluate(({ t, id, x, y }) => {
          const canvas = document.getElementById('drawCanvas');
          canvas.dispatchEvent(new PointerEvent(t, {
            pointerId: id,
            pointerType: 'touch',
            isPrimary: id === 1,
            clientX: x,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }));
        }, { t: type, id: pointerId, x: clientX, y: clientY });
      };

      // 1. Draw a 15+ point partial arc at 2.0x zoom (top-left to right-top, away from start)
      const seg1Steps = 18;
      const startX = box.x + box.width * 0.14;
      const startY = box.y + box.height * 0.65;
      await dispatchPointer('pointerdown', 1, startX, startY);
      for (let i = 1; i <= seg1Steps; i++) {
        const t = i / seg1Steps;
        const px = startX + t * (box.width * 0.72);
        const py = startY - Math.sin(t * Math.PI * 0.75) * (box.height * 0.42);
        await dispatchPointer('pointermove', 1, px, py);
      }
      await dispatchPointer('pointerup', 1, startX + box.width * 0.72, startY - Math.sin(Math.PI * 0.75) * (box.height * 0.42));

      // Verify stroke stayed open with >= 15 points, continuation handle rendered, and Uzavřít smyčku visible
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'open');
      await expect(page.locator('#drawStatusText')).toContainText('Otevřená trať');
      await expect(page.locator('#closeLoopBtn')).toBeVisible();
      await expect(page.locator('#saveTrackBtn')).toBeDisabled();

      const draftAfterSeg1 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftAfterSeg1 && draftAfterSeg1.strokeState).toBe('open');
      expect(draftAfterSeg1.points.length).toBeGreaterThanOrEqual(15);

      const openStats = await page.evaluate(() => window.__openStrokeRenderStats);
      expect(openStats.cyanHandleStrokes).toBeGreaterThanOrEqual(1);
      expect(openStats.continuationLabels).toBeGreaterThanOrEqual(1);

      // 2. Switch to Posun mode, pan canvas left, switch back to Kreslit, and append 5+ points
      await page.click('#drawPanModeBtn');
      await expect(page.locator('#drawPanModeBtn')).toHaveText('Posun');
      await dispatchPointer('pointerdown', 2, box.x + box.width * 0.75, box.y + box.height * 0.5);
      await dispatchPointer('pointermove', 2, box.x + box.width * 0.35, box.y + box.height * 0.5);
      await dispatchPointer('pointerup', 2, box.x + box.width * 0.35, box.y + box.height * 0.5);
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'open');

      await page.click('#drawPanModeBtn');
      await expect(page.locator('#drawPanModeBtn')).toHaveText('Kreslit');

      const seg2StartX = box.x + box.width * 0.50;
      const seg2StartY = box.y + box.height * 0.38;
      await dispatchPointer('pointerdown', 3, seg2StartX, seg2StartY);
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        await dispatchPointer('pointermove', 3, seg2StartX + t * (box.width * 0.25), seg2StartY + t * (box.height * 0.38));
      }
      await dispatchPointer('pointerup', 3, seg2StartX + box.width * 0.25, seg2StartY + box.height * 0.38);

      const draftAfterSeg2 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftAfterSeg2.strokeState).toBe('open');
      expect(draftAfterSeg2.points.length).toBeGreaterThanOrEqual(draftAfterSeg1.points.length + 5);
      expect(draftAfterSeg2.points.length).toBeGreaterThanOrEqual(20);
      expect(draftAfterSeg2.points.slice(0, draftAfterSeg1.points.length)).toEqual(draftAfterSeg1.points);

      // 3. Start a 3rd segment, pinch mid-stroke with two fingers, lift both fingers, then drag again
      const seg3StartX = box.x + box.width * 0.72;
      const seg3StartY = box.y + box.height * 0.78;
      await dispatchPointer('pointerdown', 4, seg3StartX, seg3StartY);
      for (let i = 1; i <= 6; i++) {
        await dispatchPointer('pointermove', 4, seg3StartX - i * 14, seg3StartY + i * 2);
      }
      const countBeforePinch = await page.evaluate(() => {
        const d = JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null');
        return d ? d.points.length : 0;
      });
      // Add second finger -> enters pinch-pause
      await dispatchPointer('pointerdown', 5, box.x + box.width * 0.30, box.y + box.height * 0.30);
      await dispatchPointer('pointermove', 5, box.x + box.width * 0.24, box.y + box.height * 0.26);
      await dispatchPointer('pointerup', 5, box.x + box.width * 0.24, box.y + box.height * 0.26);
      await dispatchPointer('pointerup', 4, seg3StartX - 6 * 14, seg3StartY + 6 * 2);

      // Stroke must remain open after lifting pinch fingers (not finalized!)
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'open');
      const draftAfterPinch = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftAfterPinch.strokeState).toBe('open');
      expect(draftAfterPinch.points.length).toBeGreaterThan(draftAfterSeg2.points.length);
      expect(draftAfterPinch.points.length).toBeGreaterThanOrEqual(countBeforePinch);

      // Drag again after pinch -> appends to paused stroke without wiping
      const seg4StartX = box.x + box.width * 0.45;
      const seg4StartY = box.y + box.height * 0.82;
      await dispatchPointer('pointerdown', 6, seg4StartX, seg4StartY);
      for (let i = 1; i <= 6; i++) {
        await dispatchPointer('pointermove', 6, seg4StartX - i * 16, seg4StartY - i * 2);
      }
      await dispatchPointer('pointerup', 6, seg4StartX - 6 * 16, seg4StartY - 6 * 2);

      const draftAfterSeg4 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftAfterSeg4.strokeState).toBe('open');
      expect(draftAfterSeg4.points.length).toBeGreaterThan(draftAfterPinch.points.length);

      // 4. Tap Zpět -> reverts only the last appended segment and preserves open state
      await page.click('#undoTrackBtn');
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'open');
      const draftAfterUndo = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftAfterUndo.strokeState).toBe('open');
      expect(draftAfterUndo.points.length).toBe(draftAfterPinch.points.length);

      // 5. Switching to lobby and back preserves open draft state
      await page.click('#cancelDrawBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'open');
      await expect(page.locator('#closeLoopBtn')).toBeVisible();

      // 6. Tap Uzavřít smyčku -> closes loop, runs closed validation, hides pill
      await page.click('#closeLoopBtn');
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'closed');
      await expect(page.locator('#closeLoopBtn')).toBeHidden();
      const draftClosed = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(draftClosed.strokeState).toBe('closed');

      // 7. Tap Vymazat + confirm -> clears rawDrawPoints and returns to empty state
      await page.click('#clearTrackBtn');
      await expect(page.locator('#clearTrackBtn')).toHaveText('Potvrdit?');
      await page.click('#clearTrackBtn');
      await expect(page.locator('#drawCanvas')).toHaveAttribute('data-stroke-state', 'empty');
      await expect(page.locator('#clearTrackBtn')).toBeDisabled();
      const draftCleared = await page.evaluate(() => sessionStorage.getItem('f1_draw_draft'));
      expect(draftCleared).toBeNull();
    } finally {
      await closeServer();
    }
  });
});

test.describe('Track Editor landscape DOM order & focus order with handedness', () => {
  async function startFreshServer() {
    const app = createAppServer(null, {});
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };
    return { app, baseUrl, close };
  }

  async function collectWorkspaceTabOrder(page) {
    // Reset Chromium's sequential focus starting point to the header before .draw-workspace
    await page.click('#drawScreen .draw-title');
    const visited = [];
    const seen = new Set();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return { outside: true };
        const workspace = document.querySelector('#drawScreen .draw-workspace');
        if (!workspace || !workspace.contains(el)) return { outside: true, id: el.id || '' };
        const inSideRail = Boolean(el.closest('.draw-side-rail'));
        const inMain = Boolean(el.closest('.draw-main'));
        const rect = el.getBoundingClientRect();
        return {
          outside: false,
          id: el.id || el.dataset?.preset || el.textContent?.trim() || el.tagName,
          panel: inSideRail ? 'side-rail' : (inMain ? 'main' : 'other'),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
        };
      });
      if (info.outside) {
        if (visited.length > 0) break;
        continue;
      }
      const key = `${info.panel}:${info.id}`;
      if (seen.has(key)) break;
      seen.add(key);
      visited.push(info);
    }
    return visited;
  }

  async function getWorkspaceLayoutState(page) {
    return page.evaluate(() => {
      const workspace = document.querySelector('#drawScreen .draw-workspace');
      const children = Array.from(workspace.children).map((el) => el.className.trim());
      const mainRect = workspace.querySelector('.draw-main').getBoundingClientRect();
      const sideRailRect = workspace.querySelector('.draw-side-rail').getBoundingClientRect();
      return {
        hand: document.body.dataset.hand,
        children,
        mainRect: { x: mainRect.x, y: mainRect.y, width: mainRect.width, height: mainRect.height },
        sideRailRect: { x: sideRailRect.x, y: sideRailRect.y, width: sideRailRect.width, height: sideRailRect.height },
        activeId: document.activeElement?.id || '',
      };
    });
  }

  function assertLeftToRightPanelTabOrder(visited, expectedFirstPanel, expectedSecondPanel) {
    const firstItems = visited.filter((v) => v.panel === expectedFirstPanel);
    const secondItems = visited.filter((v) => v.panel === expectedSecondPanel);
    expect(firstItems.length).toBeGreaterThan(0);
    expect(secondItems.length).toBeGreaterThan(0);

    const lastFirstIdx = visited.map((v) => v.panel).lastIndexOf(expectedFirstPanel);
    const firstSecondIdx = visited.findIndex((v) => v.panel === expectedSecondPanel);
    expect(lastFirstIdx).toBeLessThan(firstSecondIdx);

    const maxFirstX = Math.max(...firstItems.map((v) => v.x));
    const minSecondX = Math.min(...secondItems.map((v) => v.x));
    expect(maxFirstX).toBeLessThan(minSecondX);
  }

  test('syncs .draw-workspace DOM and Tab order with handedness at 844x390 (1.0x & zoomed) and portrait transitions while preserving focus', async ({ page }) => {
    const server = await startFreshServer();
    try {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'HandTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Switch to right-handed mode via Settings UI before opening Track Editor
      await page.click('#tabBtnSettings');
      await page.click('#personalPrefsDetails > summary');
      await page.click('#tabSettings .hand-layout-btn[data-hand-layout="right"]');
      await expect(page.locator('body')).toHaveAttribute('data-hand', 'right');

      await page.click('#tabBtnRace');
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();

      // 1. Right-handed landscape at 1.0x zoom: .draw-side-rail is first in DOM and visually on the left
      const right1xState = await getWorkspaceLayoutState(page);
      expect(right1xState.hand).toBe('right');
      expect(right1xState.children).toEqual(['draw-side-rail', 'draw-main']);
      expect(right1xState.sideRailRect.x + right1xState.sideRailRect.width).toBeLessThanOrEqual(right1xState.mainRect.x + 1);

      const right1xTab = await collectWorkspaceTabOrder(page);
      assertLeftToRightPanelTabOrder(right1xTab, 'side-rail', 'main');

      // 2. Right-handed landscape at zoomed (>1.0x) state: #drawZoomResetChip and #drawPanPad buttons appear in .draw-main,
      //    yet Tab still visits .draw-side-rail (left) completely before .draw-main (right)
      await page.click('#zoomInBtn');
      await expect(page.locator('#drawZoomResetChip')).toBeVisible();
      await expect(page.locator('#zoomOutBtn')).toBeEnabled();

      const rightZoomTab = await collectWorkspaceTabOrder(page);
      assertLeftToRightPanelTabOrder(rightZoomTab, 'side-rail', 'main');
      expect(rightZoomTab.some((v) => v.id === 'drawZoomResetChip')).toBe(true);
      expect(rightZoomTab.some((v) => v.id === 'drawCanvas')).toBe(true);
      expect(rightZoomTab.some((v) => v.id === 'zoomOutBtn')).toBe(true);

      // 3. Toggle handedness to left while focus is inside .draw-workspace (#zoomInBtn) -> DOM reorders and focus is preserved
      await page.locator('#zoomInBtn').focus();
      await expect(page.locator('#zoomInBtn')).toBeFocused();
      await page.evaluate(() => {
        document.querySelector('#tabSettings .hand-layout-btn[data-hand-layout="left"]').click();
      });

      const leftZoomState = await getWorkspaceLayoutState(page);
      expect(leftZoomState.hand).toBe('left');
      expect(leftZoomState.children).toEqual(['draw-main', 'draw-side-rail']);
      expect(leftZoomState.mainRect.x + leftZoomState.mainRect.width).toBeLessThanOrEqual(leftZoomState.sideRailRect.x + 1);
      expect(leftZoomState.activeId).toBe('zoomInBtn');

      // 4. Left-handed landscape at zoomed (>1.0x) state: Tab visits .draw-main (left) before .draw-side-rail (right)
      const leftZoomTab = await collectWorkspaceTabOrder(page);
      assertLeftToRightPanelTabOrder(leftZoomTab, 'main', 'side-rail');

      // 5. Left-handed landscape at 1.0x zoom
      await page.click('#resetZoomBtn');
      await expect(page.locator('#drawZoomResetChip')).toBeHidden();
      const left1xTab = await collectWorkspaceTabOrder(page);
      assertLeftToRightPanelTabOrder(left1xTab, 'main', 'side-rail');

      // 6. Toggle back to right-handed while #drawCanvas is focused -> focus is preserved
      await page.locator('#drawCanvas').focus();
      await expect(page.locator('#drawCanvas')).toBeFocused();
      await page.evaluate(() => {
        document.querySelector('#tabSettings .hand-layout-btn[data-hand-layout="right"]').click();
      });
      const backToRightState = await getWorkspaceLayoutState(page);
      expect(backToRightState.hand).toBe('right');
      expect(backToRightState.children).toEqual(['draw-side-rail', 'draw-main']);
      expect(backToRightState.activeId).toBe('drawCanvas');

      // 7. Portrait viewport transition (390x844) in right-handed mode: reverts to default DOM order (.draw-main first, stacked above .draw-side-rail) and preserves focus
      await page.locator('#zoomInBtn').focus();
      await expect(page.locator('#zoomInBtn')).toBeFocused();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(async () => (await getWorkspaceLayoutState(page)).children).toEqual(['draw-main', 'draw-side-rail']);

      const portraitRightState = await getWorkspaceLayoutState(page);
      expect(portraitRightState.hand).toBe('right');
      expect(portraitRightState.mainRect.y).toBeLessThan(portraitRightState.sideRailRect.y);
      expect(portraitRightState.activeId).toBe('zoomInBtn');

      // 8. Rotate back to landscape (844x390) in right-handed mode: restores .draw-side-rail first and preserves focus
      await page.setViewportSize({ width: 844, height: 390 });
      await expect.poll(async () => (await getWorkspaceLayoutState(page)).children).toEqual(['draw-side-rail', 'draw-main']);
      const rotatedLandscapeState = await getWorkspaceLayoutState(page);
      expect(rotatedLandscapeState.sideRailRect.x + rotatedLandscapeState.sideRailRect.width).toBeLessThanOrEqual(rotatedLandscapeState.mainRect.x + 1);
      expect(rotatedLandscapeState.activeId).toBe('zoomInBtn');

      // 9. Compact landscape phone viewport (667x375) preserves left-to-right rail-first DOM and Tab order
      await page.setViewportSize({ width: 667, height: 375 });
      const compactRightState = await getWorkspaceLayoutState(page);
      expect(compactRightState.children).toEqual(['draw-side-rail', 'draw-main']);
      expect(compactRightState.sideRailRect.x + compactRightState.sideRailRect.width).toBeLessThanOrEqual(compactRightState.mainRect.x + 1);
      const compactRightTab = await collectWorkspaceTabOrder(page);
      assertLeftToRightPanelTabOrder(compactRightTab, 'side-rail', 'main');
    } finally {
      await server.close();
    }
  });
});

test.describe('Finish screen compact results & pinned self summary', () => {
  test('Finish screen pinned self summary strip, compact expandable rows, and spectator hiding across mobile viewports', async ({ browser }) => {
    const app = createAppServer();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(String(err)));

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'Alex');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await expect(page.locator('#playersList')).toContainText('Alex (ty)');

      const broadcastPayload = (payload) => {
        const raw = JSON.stringify(payload);
        for (const ws of app.wss.clients) {
          if (ws.readyState === 1) ws.send(raw);
        }
      };

      const makeEightCarRaceResults = (localId) => [
        { position: 1, id: 101, name: 'Bot 1', color: '#f43f5e', carModel: 'f1', status: 'finished', totalTime: 62.4, bestLap: 20.6, maxSpeedKmh: 298, offSecondsTotal: 0, gapToWinner: 0, lapTimes: [21.0, 20.8, 20.6] },
        { position: 2, id: 102, name: 'Bot 2', color: '#3b82f6', carModel: 'f1', status: 'finished', totalTime: 64.3, bestLap: 21.2, maxSpeedKmh: 294, offSecondsTotal: 0.4, gapToWinner: 1.9, lapTimes: [21.7, 21.4, 21.2] },
        { position: 3, id: 103, name: 'Bot 3', color: '#10b981', carModel: 'f1', status: 'finished', totalTime: 66.1, bestLap: 21.8, maxSpeedKmh: 290, offSecondsTotal: 0.8, gapToWinner: 3.7, lapTimes: [22.3, 22.0, 21.8] },
        { position: 4, id: 104, name: 'Bot 4', color: '#a855f7', carModel: 'f1', status: 'finished', totalTime: 68.2, bestLap: 22.4, maxSpeedKmh: 285, offSecondsTotal: 1.1, gapToWinner: 5.8, lapTimes: [23.0, 22.8, 22.4] },
        { position: 5, id: 105, name: 'Bot 5', color: '#fb923c', carModel: 'f1', status: 'finished', totalTime: 70.0, bestLap: 23.1, maxSpeedKmh: 281, offSecondsTotal: 0.5, gapToWinner: 7.6, lapTimes: [23.6, 23.3, 23.1] },
        { position: 6, id: localId, name: 'Alex', color: '#22d3ee', carModel: 'gt', status: 'finished', totalTime: 71.7, bestLap: 23.7, maxSpeedKmh: 268, offSecondsTotal: 0.9, gapToWinner: 9.3, lapTimes: [24.2, 23.8, 23.7] },
        { position: 7, id: 107, name: 'Bot 7', color: '#ec4899', carModel: 'f1', status: 'finished', totalTime: 73.5, bestLap: 24.2, maxSpeedKmh: 274, offSecondsTotal: 1.6, gapToWinner: 11.1, lapTimes: [24.8, 24.5, 24.2] },
        { position: 8, id: 108, name: 'Bot 8', color: '#a3e635', carModel: 'f1', status: 'finished', totalTime: 75.8, bestLap: 24.9, maxSpeedKmh: 269, offSecondsTotal: 2.1, gapToWinner: 13.4, lapTimes: [25.6, 25.3, 24.9] },
      ];

      const makeEightCarQualResults = (localId) => makeEightCarRaceResults(localId).map((r) => ({
        position: r.position,
        id: r.id,
        name: r.name,
        color: r.color,
        carModel: r.carModel,
        status: 'finished',
        totalTime: r.bestLap,
      }));

      // 1. Race finish across 360x640, 390x844, 667x375, and 844x390
      broadcastPayload({ type: 'finish', mode: 'race', results: makeEightCarRaceResults(1) });
      await expect(page.locator('#finishScreen.active')).toBeVisible();
      await expect(page.locator('#finishSelfSummary')).toBeVisible();

      const viewports = [
        { width: 390, height: 844, minVisibleRows: 6 },
        { width: 360, height: 640, minVisibleRows: 4 },
        { width: 667, height: 375, minVisibleRows: 3 },
        { width: 844, height: 390, minVisibleRows: 3 },
      ];

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const metrics = await page.evaluate(() => {
          const summary = document.getElementById('finishSelfSummary');
          const summaryRect = summary.getBoundingClientRect();
          const dock = document.getElementById('finishBottomAction');
          const dockRect = dock.getBoundingClientRect();
          const rows = Array.from(document.querySelectorAll('#resultsList .result-row'));
          const visibleLimit = Math.min(window.innerHeight, dockRect.top + 1);
          const rowHeights = rows.map((r) => r.getBoundingClientRect().height);
          const toggleHeights = rows.map((r) => r.querySelector('.result-toggle').getBoundingClientRect().height);
          const expandedAttrs = rows.map((r) => r.querySelector('.result-toggle').getAttribute('aria-expanded'));
          const visibleRows = rows.filter((r) => {
            const rect = r.getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= visibleLimit;
          }).length;
          const selfRow = document.querySelector('#resultsList .result-row.is-self');
          return {
            innerHeight: window.innerHeight,
            summaryBottom: summaryRect.bottom,
            summaryHeight: summaryRect.height,
            summaryText: summary.textContent,
            maxRowHeight: Math.max(...rowHeights),
            minToggleHeight: Math.min(...toggleHeights),
            allCollapsed: expandedAttrs.every((v) => v === 'false'),
            visibleRows,
            selfRowName: selfRow ? selfRow.querySelector('.result-driver-name').textContent : null,
          };
        });

        expect(metrics.summaryBottom).toBeLessThanOrEqual(metrics.innerHeight);
        expect(metrics.summaryHeight).toBeGreaterThanOrEqual(44);
        expect(metrics.summaryText).toContain('6.');
        expect(metrics.summaryText).toContain('Alex (ty)');
        expect(metrics.summaryText).toContain('1:11.7');
        expect(metrics.allCollapsed).toBe(true);
        expect(metrics.maxRowHeight).toBeLessThan(64);
        expect(metrics.minToggleHeight).toBeGreaterThanOrEqual(44);
        expect(metrics.visibleRows).toBeGreaterThanOrEqual(vp.minVisibleRows);
        expect(metrics.selfRowName).toBe('Alex (ty)');
      }

      // 2. Expand a race row on 390x844 and verify telemetry + sticky bottom action stability
      await page.setViewportSize({ width: 390, height: 844 });
      const dockBefore = await page.locator('#finishBottomAction').boundingBox();
      const firstToggle = page.locator('#resultsList .result-row').first().locator('.result-toggle');
      await firstToggle.click();
      await expect(firstToggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#resultsList .result-row').first().locator('.result-metrics')).toBeVisible();
      await expect(page.locator('#resultsList .result-row').first().locator('.result-laps')).toBeVisible();
      const dockAfter = await page.locator('#finishBottomAction').boundingBox();
      expect(Math.abs(dockAfter.y - dockBefore.y)).toBeLessThanOrEqual(2);

      // 3. Click #finishSelfSummary -> opens .result-row.is-self details
      const selfRowToggle = page.locator('#resultsList .result-row.is-self .result-toggle');
      await expect(selfRowToggle).toHaveAttribute('aria-expanded', 'false');
      await page.click('#finishSelfSummary');
      await expect(selfRowToggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#resultsList .result-row.is-self .result-metrics')).toBeVisible();

      // 4. Axe accessibility check on expanded finish screen
      const axeAudit = await runAxeAudit(page, 'finish-race-expanded');
      expect(axeAudit.violations).toEqual([]);

      // 5. Qualifying finish across all 4 viewports resets expanded state and keeps #finishSelfSummary above the fold
      broadcastPayload({ type: 'qualFinish', pauseMs: 6000, results: makeEightCarQualResults(1) });
      await expect(page.locator('#finishTitle')).toContainText('Kvalifikace');
      await expect(page.locator('#qualNote')).toBeVisible();
      await expect(page.locator('#finishSelfSummary')).toBeVisible();
      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const qualMetrics = await page.evaluate(() => {
          const summary = document.getElementById('finishSelfSummary');
          const selfRow = document.querySelector('#resultsList .result-row.is-self');
          return {
            innerHeight: window.innerHeight,
            summaryBottom: summary.getBoundingClientRect().bottom,
            summaryText: summary.textContent,
            selfName: selfRow ? selfRow.querySelector('.result-driver-name').textContent : null,
            detailsCount: document.querySelectorAll('#resultsList .result-details').length,
          };
        });
        expect(qualMetrics.summaryBottom).toBeLessThanOrEqual(qualMetrics.innerHeight);
        expect(qualMetrics.summaryText).toContain('Alex (ty)');
        expect(qualMetrics.selfName).toBe('Alex (ty)');
        expect(qualMetrics.detailsCount).toBe(0);
      }

      // 6. Spectator mode (myId absent from results) hides #finishSelfSummary cleanly
      broadcastPayload({ type: 'finish', mode: 'race', results: makeEightCarRaceResults(999) });
      await expect(page.locator('#finishSelfSummary')).toBeHidden();
      expect(await page.locator('#resultsList .result-row.is-self').count()).toBe(0);
      expect(consoleErrors).toEqual([]);
    } finally {
      await ctx.close();
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    }
  });
});

test.describe('Saved track rows narrow-viewport reflow and WCAG 1.4.12 text spacing', () => {
  test('wraps track titles, metadata, and 44px action buttons cleanly at 320x568 in default and WCAG 1.4.12 modes while preserving focus restoration', async ({ page }) => {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    let myTracks = [
      { id: 'reflow-1', name: 'Monza GP Custom Edition', map_size: 'standard', biome: 'europe', length: 3054, is_public: false, owner_name: 'Tester' },
      { id: 'reflow-2', name: 'SilverstoneVeryLongUnbroken30C', map_size: 'large', biome: 'europe', length: 4120, is_public: true, owner_name: 'Tester' },
    ];
    const extraPublicTracks = [
      { id: 'reflow-pub-1', name: 'Suzuka Technical Figure Eight', map_size: 'large', biome: 'europe', length: 4650, is_public: true, owner_name: 'RacerMaxSuperLongAuthorName' },
    ];

    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => {
      try { localStorage.setItem('f1DrivingAuthTokenV11', 'test-reflow-token'); } catch {}
    });

    await page.route('**/api/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ authEnabled: true }),
      });
    });

    await page.route('**/api/profile', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'user-reflow', display_name: 'Tester' }),
      });
    });

    await page.route('**/api/tracks**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      const match = url.pathname.match(/^\/api\/tracks\/([^/]+)$/);

      if (!match && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            myTracks,
            publicTracks: [...extraPublicTracks, ...myTracks.filter((t) => t.is_public)],
          }),
        });
        return;
      }

      if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === 'PATCH') {
          const body = req.postDataJSON() || {};
          myTracks = myTracks.map((t) => (t.id === id ? { ...t, is_public: Boolean(body.is_public) } : t));
          const updated = myTracks.find((t) => t.id === id);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ track: updated }),
          });
          return;
        }
        if (method === 'DELETE') {
          myTracks = myTracks.filter((t) => t.id !== id);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          });
          return;
        }
      }
      await route.continue();
    });

    const assertNoTrackRowClipping = async (modeLabel) => {
      const metrics = await page.evaluate(() => {
        const scrollBody = document.querySelector('#lobbyScreen .lobby-scroll-body');
        const lists = ['#myTracksList', '#publicTracksList'];
        const rows = [];
        for (const listSel of lists) {
          const rowEls = Array.from(document.querySelectorAll(`${listSel} .track-row`));
          for (const row of rowEls) {
            const rowRect = row.getBoundingClientRect();
            const info = row.querySelector('.track-row-info');
            const name = row.querySelector('.track-row-name');
            const sub = row.querySelector('.track-row-sub');
            const actions = row.querySelector('.track-row-actions');
            const infoRect = info.getBoundingClientRect();
            const actionsRect = actions.getBoundingClientRect();
            const nameCs = getComputedStyle(name);
            const buttons = Array.from(actions.querySelectorAll('button')).map((btn) => {
              const r = btn.getBoundingClientRect();
              return {
                text: btn.textContent.trim(),
                width: r.width,
                height: r.height,
                left: r.left,
                right: r.right,
              };
            });
            rows.push({
              listSel,
              nameText: name.textContent.trim(),
              rowWidth: rowRect.width,
              rowLeft: rowRect.left,
              rowRight: rowRect.right,
              infoWidth: infoRect.width,
              infoBottom: infoRect.bottom,
              actionsTop: actionsRect.top,
              actionsWidth: actionsRect.width,
              nameWhiteSpace: nameCs.whiteSpace,
              nameTextOverflow: nameCs.textOverflow,
              nameScrollWidth: name.scrollWidth,
              nameClientWidth: name.clientWidth,
              subScrollWidth: sub.scrollWidth,
              subClientWidth: sub.clientWidth,
              buttons,
            });
          }
        }
        return {
          docScrollWidth: document.documentElement.scrollWidth,
          docClientWidth: document.documentElement.clientWidth,
          bodyScrollWidth: scrollBody ? scrollBody.scrollWidth : 0,
          bodyClientWidth: scrollBody ? scrollBody.clientWidth : 0,
          rows,
        };
      });

      expect(metrics.docScrollWidth, `${modeLabel}: document horizontal overflow`).toBeLessThanOrEqual(metrics.docClientWidth + 1);
      expect(metrics.bodyScrollWidth, `${modeLabel}: lobby scroll body horizontal overflow`).toBeLessThanOrEqual(metrics.bodyClientWidth + 1);
      expect(metrics.rows.length, `${modeLabel}: expected rendered track rows`).toBeGreaterThanOrEqual(4);

      for (const row of metrics.rows) {
        expect(row.infoWidth, `${modeLabel} ${row.listSel} "${row.nameText}": info width should not be crushed`).toBeGreaterThanOrEqual(row.rowWidth - 24);
        expect(row.nameWhiteSpace, `${modeLabel} ${row.listSel} "${row.nameText}": title must wrap`).not.toBe('nowrap');
        expect(row.nameTextOverflow, `${modeLabel} ${row.listSel} "${row.nameText}": title must not use ellipsis`).not.toBe('ellipsis');
        expect(row.nameScrollWidth, `${modeLabel} ${row.listSel} "${row.nameText}": title horizontal clip`).toBeLessThanOrEqual(row.nameClientWidth + 1);
        expect(row.subScrollWidth, `${modeLabel} ${row.listSel} "${row.nameText}": metadata horizontal clip`).toBeLessThanOrEqual(row.subClientWidth + 1);
        expect(row.actionsTop, `${modeLabel} ${row.listSel} "${row.nameText}": actions must sit below info`).toBeGreaterThanOrEqual(row.infoBottom - 1);
        expect(row.buttons.length, `${modeLabel} ${row.listSel} "${row.nameText}": action buttons present`).toBeGreaterThanOrEqual(1);
        for (const btn of row.buttons) {
          expect(btn.width, `${modeLabel} ${row.listSel} "${row.nameText}" button "${btn.text}" width >= 44px`).toBeGreaterThanOrEqual(44);
          expect(btn.height, `${modeLabel} ${row.listSel} "${row.nameText}" button "${btn.text}" height >= 44px`).toBeGreaterThanOrEqual(44);
          expect(btn.right, `${modeLabel} ${row.listSel} "${row.nameText}" button "${btn.text}" inside row`).toBeLessThanOrEqual(row.rowRight + 1);
          expect(btn.left, `${modeLabel} ${row.listSel} "${row.nameText}" button "${btn.text}" inside row`).toBeGreaterThanOrEqual(row.rowLeft - 1);
        }
      }
    };

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'Tester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

      await page.click('#tabBtnTracks');
      await expect(page.locator('#tabTracks.active')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(2);
      await expect(page.locator('#publicTracksList .track-row')).toHaveCount(2);

      // 1. Default 320x568 viewport
      await assertNoTrackRowClipping('default-320x568');

      // 2. WCAG 1.4.12 Text Spacing overrides at 320x568 (served same-origin to satisfy strict CSP)
      await page.route('**/__test-wcag-text-spacing.css', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/css',
          body: `
            * {
              line-height: 1.5 !important;
              letter-spacing: 0.12em !important;
              word-spacing: 0.16em !important;
            }
            p {
              margin-bottom: 2em !important;
            }
          `,
        });
      });
      await page.addStyleTag({ url: `${baseUrl}/__test-wcag-text-spacing.css` });
      await assertNoTrackRowClipping('wcag-1.4.12-320x568');

      // 3. Focus restoration after toggle-public and delete at 320x568
      const pubBtn = page.locator('#myTracksList .track-row-actions button[data-track-id="reflow-1"][data-action="toggle-public"]');
      await pubBtn.focus();
      await page.keyboard.press('Enter');
      await expect(pubBtn).toHaveText('Skrýt');
      await expect(pubBtn).toBeFocused();

      const delBtn = page.locator('#myTracksList .track-row-actions button[data-track-id="reflow-1"][data-action="delete"]');
      await delBtn.focus();
      await page.keyboard.press('Enter');
      await expect(delBtn).toHaveText('Potvrdit?');
      await page.keyboard.press('Enter');
      await expect(page.locator('#myTracksList .track-row')).toHaveCount(1);
      const nextDelBtn = page.locator('#myTracksList .track-row-actions button[data-track-id="reflow-2"][data-action="delete"]');
      await expect(nextDelBtn).toBeFocused();
    } finally {
      await closeServer();
    }
  });
});

test.describe('Error banner 44px touch targets & responsive layout', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      await new Promise((r) => app.wss.close(() => r()));
      await new Promise((r) => app.server.close(() => r()));
      await new Promise((r) => mockSb.close(() => r()));
    };
    return { app, baseUrl, close };
  }

  async function measureBannerGeometry(page, bannerSelector) {
    return page.evaluate((sel) => {
      const banner = document.querySelector(sel);
      if (!banner) return null;
      const bRect = banner.getBoundingClientRect();
      const bStyle = getComputedStyle(banner);
      const borderTop = parseFloat(bStyle.borderTopWidth) || 0;
      const borderRight = parseFloat(bStyle.borderRightWidth) || 0;
      const borderBottom = parseFloat(bStyle.borderBottomWidth) || 0;
      const borderLeft = parseFloat(bStyle.borderLeftWidth) || 0;
      const inner = {
        top: bRect.top + borderTop,
        right: bRect.right - borderRight,
        bottom: bRect.bottom - borderBottom,
        left: bRect.left + borderLeft,
      };
      const inspectBtn = (btn) => {
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return {
          width: r.width,
          height: r.height,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          left: r.left,
          clippedTop: r.top < inner.top - 0.5,
          clippedRight: r.right > inner.right + 0.5,
          clippedBottom: r.bottom > inner.bottom + 0.5,
          clippedLeft: r.left < inner.left - 0.5,
        };
      };
      const msgEl = banner.querySelector('.error-banner-msg');
      const mRect = msgEl ? msgEl.getBoundingClientRect() : null;
      return {
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        bannerRect: { width: bRect.width, height: bRect.height, left: bRect.left, right: bRect.right },
        bannerOverflowX: banner.scrollWidth > banner.clientWidth + 1,
        docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        close: inspectBtn(banner.querySelector('.error-banner-close')),
        action: inspectBtn(banner.querySelector('.error-banner-action')),
        msgRect: mRect ? { top: mRect.top, bottom: mRect.bottom, height: mRect.height } : null,
      };
    }, bannerSelector);
  }

  test('enforces >= 44x44px touch targets with zero clipping across mobile portrait and landscape viewports', async ({ page }) => {
    const viewports = [
      { name: 'mobile-portrait-390', width: 390, height: 844 },
      { name: 'mobile-portrait-360', width: 360, height: 640 },
      { name: 'mobile-landscape-844', width: 844, height: 390 },
      { name: 'mobile-landscape-640', width: 640, height: 360 },
    ];

    const server = await startFreshServer();
    try {
      let rejectWsOnce = true;
      await page.routeWebSocket(/^wss?:\/\//, (ws) => {
        if (rejectWsOnce) {
          ws.close({ code: 1013, reason: 'server_full' });
          return;
        }
        const upstream = ws.connectToServer();
        ws.onMessage((msg) => upstream.send(msg));
        upstream.onMessage((msg) => ws.send(msg));
        ws.onClose((code, reason) => upstream.close({ code, reason }));
        upstream.onClose((code, reason) => ws.close({ code, reason }));
      });

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        rejectWsOnce = true;
        await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
        await page.fill('#playerNameInput', 'TouchTester');
        await page.click('#joinBtn');

        // 1. #joinError with both dismiss and retry buttons
        const joinError = page.locator('#joinError');
        await expect(joinError).toBeVisible({ timeout: 5000 });
        await expect(joinError.locator('.error-banner-close')).toBeVisible();
        await expect(joinError.locator('.error-banner-action')).toBeVisible();

        const joinGeo = await measureBannerGeometry(page, '#joinError');
        expect(joinGeo.bannerOverflowX, `${vp.name} #joinError horizontal overflow`).toBe(false);
        expect(joinGeo.close.width, `${vp.name} #joinError close width >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(joinGeo.close.height, `${vp.name} #joinError close height >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(joinGeo.close.clippedTop, `${vp.name} #joinError close clippedTop`).toBe(false);
        expect(joinGeo.close.clippedRight, `${vp.name} #joinError close clippedRight`).toBe(false);
        expect(joinGeo.close.clippedBottom, `${vp.name} #joinError close clippedBottom`).toBe(false);
        expect(joinGeo.close.clippedLeft, `${vp.name} #joinError close clippedLeft`).toBe(false);

        expect(joinGeo.action.width, `${vp.name} #joinError action width >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(joinGeo.action.height, `${vp.name} #joinError action height >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(joinGeo.action.clippedTop, `${vp.name} #joinError action clippedTop`).toBe(false);
        expect(joinGeo.action.clippedRight, `${vp.name} #joinError action clippedRight`).toBe(false);
        expect(joinGeo.action.clippedBottom, `${vp.name} #joinError action clippedBottom`).toBe(false);
        expect(joinGeo.action.clippedLeft, `${vp.name} #joinError action clippedLeft`).toBe(false);

        // Long action label wraps cleanly without overflowing narrow viewports
        if (vp.width <= 360) {
          await page.evaluate(() => {
            const btn = document.querySelector('#joinError .error-banner-action');
            if (btn) btn.textContent = 'Zkusit znovu obnovit připojení k hernímu serveru';
          });
          const wrappedGeo = await measureBannerGeometry(page, '#joinError');
          expect(wrappedGeo.bannerOverflowX, `${vp.name} wrapped action overflow`).toBe(false);
          expect(wrappedGeo.action.clippedRight, `${vp.name} wrapped action clippedRight`).toBe(false);
          expect(wrappedGeo.action.height, `${vp.name} wrapped action height >= 44px`).toBeGreaterThanOrEqual(43.5);
        }

        // Dismiss button hides #joinError
        await joinError.locator('.error-banner-close').click();
        await expect(joinError).toBeHidden();

        // Trigger again and verify retry button connects into #lobbyScreen
        await page.click('#joinBtn');
        await expect(joinError).toBeVisible({ timeout: 5000 });
        rejectWsOnce = false;
        await joinError.locator('.error-banner-action').click();
        await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });

        // 2. #lobbyError short single-line message alignment & touch target
        const sendServerError = (message) => {
          for (const ws of server.app.wss.clients) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'error', message }));
            }
          }
        };
        sendServerError('Chyba připojení.');
        const lobbyError = page.locator('#lobbyError');
        await expect(lobbyError).toBeVisible({ timeout: 5000 });
        const lobbyShortGeo = await measureBannerGeometry(page, '#lobbyError');
        expect(lobbyShortGeo.bannerOverflowX, `${vp.name} #lobbyError short overflow`).toBe(false);
        expect(lobbyShortGeo.close.width, `${vp.name} #lobbyError close width >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(lobbyShortGeo.close.height, `${vp.name} #lobbyError close height >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(lobbyShortGeo.close.clippedTop || lobbyShortGeo.close.clippedRight || lobbyShortGeo.close.clippedBottom || lobbyShortGeo.close.clippedLeft,
          `${vp.name} #lobbyError close not clipped`).toBe(false);
        const msgCenterY = (lobbyShortGeo.msgRect.top + lobbyShortGeo.msgRect.bottom) / 2;
        const closeCenterY = (lobbyShortGeo.close.top + lobbyShortGeo.close.bottom) / 2;
        expect(Math.abs(msgCenterY - closeCenterY), `${vp.name} short single-line message centered next to close button`).toBeLessThanOrEqual(4);

        // Long multi-line #lobbyError keeps #lobbyScrollBody visible and scrollable
        sendServerError('Nepodařilo se uložit konfiguraci závodu, protože server dočasně odmítl požadavek. Zkontroluj připojení a zkus operaci zopakovat.');
        await expect(lobbyError).toContainText('Nepodařilo se uložit konfiguraci závodu');
        const lobbyLongState = await page.evaluate(() => {
          const scrollBody = document.getElementById('lobbyScrollBody');
          return {
            clientHeight: scrollBody ? scrollBody.clientHeight : 0,
            scrollHeight: scrollBody ? scrollBody.scrollHeight : 0,
            overflowY: scrollBody ? getComputedStyle(scrollBody).overflowY : '',
          };
        });
        expect(lobbyLongState.clientHeight, `${vp.name} #lobbyScrollBody remains visible`).toBeGreaterThan(40);
        expect(['auto', 'scroll']).toContain(lobbyLongState.overflowY);

        await lobbyError.locator('.error-banner-close').click();
        await expect(lobbyError).toBeHidden();

        // 3. #drawError in track editor portrait & landscape
        await page.click('#openDrawBtn');
        await expect(page.locator('#drawScreen.active')).toBeVisible({ timeout: 5000 });
        sendServerError('Trať se kříží nebo je příliš krátká — uprav tvar smyčky a zkus ji uložit znovu.');
        const drawError = page.locator('#drawError');
        await expect(drawError).toBeVisible({ timeout: 5000 });

        const drawGeo = await measureBannerGeometry(page, '#drawError');
        expect(drawGeo.bannerOverflowX, `${vp.name} #drawError horizontal overflow`).toBe(false);
        expect(drawGeo.close.width, `${vp.name} #drawError close width >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(drawGeo.close.height, `${vp.name} #drawError close height >= 44px`).toBeGreaterThanOrEqual(43.5);
        expect(drawGeo.close.clippedTop, `${vp.name} #drawError close clippedTop`).toBe(false);
        expect(drawGeo.close.clippedRight, `${vp.name} #drawError close clippedRight`).toBe(false);
        expect(drawGeo.close.clippedBottom, `${vp.name} #drawError close clippedBottom`).toBe(false);
        expect(drawGeo.close.clippedLeft, `${vp.name} #drawError close clippedLeft`).toBe(false);

        const canvasBox = await page.locator('#drawCanvas').boundingBox();
        expect(canvasBox, `${vp.name} #drawCanvas remains visible`).toBeTruthy();
        expect(canvasBox.width, `${vp.name} #drawCanvas width > 100`).toBeGreaterThan(100);
        expect(canvasBox.height, `${vp.name} #drawCanvas height > 60`).toBeGreaterThan(60);

        await drawError.locator('.error-banner-close').click();
        await expect(drawError).toBeHidden();
      }
    } finally {
      await server.close();
    }
  });
});

test.describe('WCAG 2.2 SC 2.4.7 Settings disclosure focus ring clipping regression', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  async function tabToSelector(targetPage, selector, maxTabs = 60) {
    await targetPage.evaluate(() => {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
    });
    for (let i = 0; i < maxTabs; i++) {
      await targetPage.keyboard.press('Tab');
      const isTarget = await targetPage.evaluate(
        (sel) => document.activeElement === document.querySelector(sel),
        selector
      );
      if (isTarget) return true;
    }
    return false;
  }

  async function inspectFocusOutlineClipping(targetPage, summarySelector) {
    return targetPage.evaluate((sel) => {
      const summary = document.querySelector(sel);
      if (!summary) return { found: false };
      const details = summary.closest('details');
      const cs = getComputedStyle(summary);
      const outlineWidth = parseFloat(cs.outlineWidth) || 0;
      const outlineOffset = parseFloat(cs.outlineOffset) || 0;
      const reach = outlineWidth + outlineOffset;
      const rect = summary.getBoundingClientRect();
      const outlineBox = {
        top: rect.top - reach,
        right: rect.right + reach,
        bottom: rect.bottom + reach,
        left: rect.left - reach,
      };

      const clippingOverflow = new Set(['hidden', 'clip', 'scroll', 'auto']);
      const clippedAncestors = [];
      let cur = summary.parentElement;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
        const acs = getComputedStyle(cur);
        const aRect = cur.getBoundingClientRect();
        const bLeft = parseFloat(acs.borderLeftWidth) || 0;
        const bTop = parseFloat(acs.borderTopWidth) || 0;
        const clipLeft = aRect.left + bLeft;
        const clipRight = clipLeft + cur.clientWidth;
        const clipTop = aRect.top + bTop;
        const clipBottom = clipTop + cur.clientHeight;

        const clipsX = clippingOverflow.has(acs.overflowX);
        const clipsY = clippingOverflow.has(acs.overflowY);
        const clippedEdges = [];

        if (clipsX) {
          if (outlineBox.left < clipLeft - 0.5) clippedEdges.push(`left(${(clipLeft - outlineBox.left).toFixed(1)}px)`);
          if (outlineBox.right > clipRight + 0.5) clippedEdges.push(`right(${(outlineBox.right - clipRight).toFixed(1)}px)`);
        }
        if (clipsY) {
          if (outlineBox.top < clipTop - 0.5) clippedEdges.push(`top(${(clipTop - outlineBox.top).toFixed(1)}px)`);
          if (outlineBox.bottom > clipBottom + 0.5) clippedEdges.push(`bottom(${(outlineBox.bottom - clipBottom).toFixed(1)}px)`);
        }
        if (acs.clipPath && acs.clipPath !== 'none') {
          clippedEdges.push(`clip-path(${acs.clipPath})`);
        }

        if (clippedEdges.length > 0) {
          const desc = `${cur.tagName.toLowerCase()}${cur.id ? '#' + cur.id : ''}${cur.className && typeof cur.className === 'string' ? '.' + cur.className.trim().split(/\s+/).join('.') : ''}`;
          clippedAncestors.push({
            ancestor: desc,
            overflowX: acs.overflowX,
            overflowY: acs.overflowY,
            clippedEdges,
          });
        }
        cur = cur.parentElement;
      }

      const detailsCs = details ? getComputedStyle(details) : null;
      const heading = summary.querySelector('.settings-details-heading');
      const sub = summary.querySelector('.settings-details-sub');

      return {
        found: true,
        isActive: document.activeElement === summary,
        matchesFocusVisible: summary.matches(':focus-visible'),
        isOpen: Boolean(details && details.open),
        outlineStyle: cs.outlineStyle,
        outlineWidth,
        outlineOffset,
        outlineColor: cs.outlineColor,
        borderTopLeftRadius: cs.borderTopLeftRadius,
        borderTopRightRadius: cs.borderTopRightRadius,
        borderBottomLeftRadius: cs.borderBottomLeftRadius,
        borderBottomRightRadius: cs.borderBottomRightRadius,
        detailsOverflowX: detailsCs ? detailsCs.overflowX : null,
        detailsOverflowY: detailsCs ? detailsCs.overflowY : null,
        clippedAncestors,
        headingOverflowX: heading ? heading.scrollWidth - heading.clientWidth : 0,
        subOverflowX: sub ? sub.scrollWidth - sub.clientWidth : 0,
      };
    }, summarySelector);
  }

  async function assertDisclosureFocusUnclipped(targetPage, detailsSelector, label) {
    const summarySelector = `${detailsSelector} > summary`;
    const details = targetPage.locator(detailsSelector);
    const summary = targetPage.locator(summarySelector);
    await expect(details).toBeVisible();
    await expect(summary).toBeVisible();

    for (const forcedColors of ['none', 'active']) {
      await targetPage.emulateMedia({ forcedColors });

      // Ensure collapsed first
      const initiallyOpen = await details.evaluate((el) => el.open);
      if (initiallyOpen) {
        await details.evaluate((el) => { el.open = false; });
      }

      // 1. Collapsed state via Tab
      const reachedCollapsed = await tabToSelector(targetPage, summarySelector);
      expect(reachedCollapsed, `${label} (${forcedColors}, collapsed): expected Tab to reach ${summarySelector}`).toBe(true);
      const collapsed = await inspectFocusOutlineClipping(targetPage, summarySelector);
      expect(collapsed.matchesFocusVisible, `${label} (${forcedColors}, collapsed): expected :focus-visible`).toBe(true);
      expect(collapsed.isOpen).toBe(false);
      expect(collapsed.outlineStyle).toBe('solid');
      expect(collapsed.outlineWidth).toBeGreaterThanOrEqual(3);
      expect(collapsed.outlineOffset).toBeGreaterThanOrEqual(2);
      expect(collapsed.detailsOverflowX).toBe('visible');
      expect(collapsed.detailsOverflowY).toBe('visible');
      expect(collapsed.borderTopLeftRadius).toBe('13px');
      expect(collapsed.borderTopRightRadius).toBe('13px');
      expect(collapsed.borderBottomLeftRadius).toBe('13px');
      expect(collapsed.borderBottomRightRadius).toBe('13px');
      expect(collapsed.clippedAncestors, `${label} (${forcedColors}, collapsed): outline clipped by ancestors: ${JSON.stringify(collapsed.clippedAncestors)}`).toEqual([]);
      expect(collapsed.headingOverflowX).toBeLessThanOrEqual(1);
      expect(collapsed.subOverflowX).toBeLessThanOrEqual(1);

      // 2. Expanded state via keyboard Enter (retaining focus-visible on summary)
      await targetPage.keyboard.press('Enter');
      await expect(details).toHaveAttribute('open', '');
      const expanded = await inspectFocusOutlineClipping(targetPage, summarySelector);
      expect(expanded.isActive, `${label} (${forcedColors}, expanded): expected focus to remain on summary`).toBe(true);
      expect(expanded.matchesFocusVisible, `${label} (${forcedColors}, expanded): expected :focus-visible`).toBe(true);
      expect(expanded.isOpen).toBe(true);
      expect(expanded.outlineStyle).toBe('solid');
      expect(expanded.outlineWidth).toBeGreaterThanOrEqual(3);
      expect(expanded.outlineOffset).toBeGreaterThanOrEqual(2);
      expect(expanded.detailsOverflowX).toBe('visible');
      expect(expanded.detailsOverflowY).toBe('visible');
      expect(expanded.borderTopLeftRadius).toBe('13px');
      expect(expanded.borderTopRightRadius).toBe('13px');
      expect(expanded.borderBottomLeftRadius).toBe('0px');
      expect(expanded.borderBottomRightRadius).toBe('0px');
      expect(expanded.clippedAncestors, `${label} (${forcedColors}, expanded): outline clipped by ancestors: ${JSON.stringify(expanded.clippedAncestors)}`).toEqual([]);
    }

    await targetPage.emulateMedia({ forcedColors: 'none' });
  }

  test('renders unclipped focus ring on Host Settings and Guest Lobby disclosures across collapsed, expanded, and forced-colors states', async ({ page, browser }, testInfo) => {
    const server = await startFreshServer();
    let guestContext = null;
    try {
      // 1. Host Lobby -> Settings tab -> #personalPrefsDetails > summary
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'FocusRingHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();

      await assertDisclosureFocusUnclipped(page, '#personalPrefsDetails', `Host Settings (${testInfo.project.name})`);

      // 2. Guest Lobby -> expanded #guestPersonalPrefsPanel inside #tabGuestSetup (no collapsed disclosure)
      const viewport = page.viewportSize() || { width: 1280, height: 800 };
      guestContext = await browser.newContext({ viewport });
      const guestPage = await guestContext.newPage();
      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'FocusRingGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsPanel')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsDetails')).toHaveCount(0);

      for (const forcedColors of ['none', 'active']) {
        await guestPage.emulateMedia({ forcedColors });
        const reached = await tabToSelector(guestPage, '#tabBtnGuestSetup');
        expect(reached, `Guest Lobby (${testInfo.project.name}, ${forcedColors}): expected Tab to reach #tabBtnGuestSetup`).toBe(true);
        const tabFocus = await inspectFocusOutlineClipping(guestPage, '#tabBtnGuestSetup');
        expect(tabFocus.matchesFocusVisible).toBe(true);
        expect(tabFocus.outlineStyle).toBe('solid');
        expect(tabFocus.outlineWidth).toBeGreaterThanOrEqual(3);
        expect(tabFocus.clippedAncestors, `Guest Lobby (${testInfo.project.name}, ${forcedColors}): tab outline clipped`).toEqual([]);
      }
      await guestPage.emulateMedia({ forcedColors: 'none' });
    } finally {
      if (guestContext) await guestContext.close();
      await server.close();
    }
  });
});

test.describe('Disclosure focus-visible ring is unclipped across collapsed, expanded, and forced-colors states', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, close };
  }

  async function assertDisclosureFocusUnclipped(page, detailsSelector, stateLabel) {
    const summarySelector = `${detailsSelector} > .settings-details-summary`;
    const summary = page.locator(summarySelector);
    await expect(summary).toBeVisible();
    await summary.scrollIntoViewIfNeeded();

    const focusResult = await checkFocusVisible(page, stateLabel, summarySelector);
    expect(
      focusResult.pass,
      `Expected unclipped :focus-visible on ${summarySelector} (${stateLabel}): ${JSON.stringify(focusResult.details)}`
    ).toBe(true);
    expect(focusResult.details.hasOutline).toBe(true);
    expect(focusResult.details.outlineWidth).toBeGreaterThanOrEqual(3);
    expect(focusResult.details.outlineOffset).toBeGreaterThanOrEqual(2);
    expect(focusResult.details.clippedByAncestors).toEqual([]);

    // Also verify no scroll-container ancestor clips the outward focus ring horizontally or vertically,
    // and that .settings-details itself does not clip overflow and applies matching inner corner radii.
    const geometry = await page.evaluate((detSel) => {
      const details = document.querySelector(detSel);
      const summaryEl = details.querySelector(':scope > .settings-details-summary');
      const bodyEl = details.querySelector(':scope > .settings-details-body');
      const detStyle = getComputedStyle(details);
      const sumStyle = getComputedStyle(summaryEl);
      const bodyStyle = bodyEl ? getComputedStyle(bodyEl) : null;
      const scrollBody = details.closest('.lobby-scroll-body');
      const scrollOverflowX = scrollBody ? scrollBody.scrollWidth - scrollBody.clientWidth : 0;

      const outlineExpand = (parseFloat(sumStyle.outlineWidth) || 0) + (parseFloat(sumStyle.outlineOffset) || 0);
      const sr = summaryEl.getBoundingClientRect();
      const scrollClip = [];
      if (scrollBody) {
        const sbr = scrollBody.getBoundingClientRect();
        if (sr.left - outlineExpand < sbr.left - 0.5) scrollClip.push('left');
        if (sr.right + outlineExpand > sbr.right + 0.5) scrollClip.push('right');
      }

      return {
        isOpen: details.hasAttribute('open'),
        detailsOverflowX: detStyle.overflowX,
        detailsOverflowY: detStyle.overflowY,
        summaryBorderRadius: sumStyle.borderRadius,
        bodyBorderRadius: bodyStyle ? bodyStyle.borderRadius : null,
        scrollOverflowX,
        scrollClip,
      };
    }, detailsSelector);

    expect(geometry.detailsOverflowX).toBe('visible');
    expect(geometry.detailsOverflowY).toBe('visible');
    expect(geometry.scrollOverflowX).toBeLessThanOrEqual(1);
    expect(geometry.scrollClip).toEqual([]);
    if (geometry.isOpen) {
      expect(geometry.summaryBorderRadius).toBe('13px 13px 0px 0px');
      expect(geometry.bodyBorderRadius).toBe('0px 0px 13px 13px');
    } else {
      expect(geometry.summaryBorderRadius).toBe('13px');
    }
  }

  test('host #personalPrefsDetails and guest #guestPersonalPrefsDetails keep focus rings unclipped in default and forced-colors themes', async ({ page, browser }) => {
    const server = await startFreshServer();
    let guestContext;
    try {
      // Host joins and opens Settings tab
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'FocusHost');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#tabBtnSettings');
      await expect(page.locator('#tabSettings.active')).toBeVisible();

      // Host: collapsed & expanded in default theme
      await expect(page.locator('#personalPrefsDetails')).not.toHaveAttribute('open', '');
      await assertDisclosureFocusUnclipped(page, '#personalPrefsDetails', 'host_default_collapsed');

      await page.locator('#personalPrefsDetails > .settings-details-summary').click();
      await expect(page.locator('#personalPrefsDetails')).toHaveAttribute('open', '');
      await assertDisclosureFocusUnclipped(page, '#personalPrefsDetails', 'host_default_expanded');

      // Host: expanded & collapsed in forced-colors mode
      await page.emulateMedia({ forcedColors: 'active' });
      await assertDisclosureFocusUnclipped(page, '#personalPrefsDetails', 'host_forced_colors_expanded');

      await page.locator('#personalPrefsDetails > .settings-details-summary').click();
      await expect(page.locator('#personalPrefsDetails')).not.toHaveAttribute('open', '');
      await assertDisclosureFocusUnclipped(page, '#personalPrefsDetails', 'host_forced_colors_collapsed');

      // Guest joins the same lobby (personal prefs are expanded in #tabGuestSetup, no collapsed disclosure)
      guestContext = await browser.newContext({ viewport: page.viewportSize() });
      const guestPage = await guestContext.newPage();
      await guestPage.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await guestPage.fill('#playerNameInput', 'FocusGuest');
      await guestPage.click('#joinBtn');
      await expect(guestPage.locator('#lobbyScreen.active')).toBeVisible();
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsPanel')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsDetails')).toHaveCount(0);

      const guestTabFocusDefault = await checkFocusVisible(guestPage, 'guest_tab_default', '#tabBtnGuestSetup');
      expect(guestTabFocusDefault.pass, `Expected unclipped :focus-visible on #tabBtnGuestSetup (default): ${JSON.stringify(guestTabFocusDefault.details)}`).toBe(true);
      expect(guestTabFocusDefault.details.clippedByAncestors).toEqual([]);

      await guestPage.emulateMedia({ forcedColors: 'active' });
      const guestTabFocusForced = await checkFocusVisible(guestPage, 'guest_tab_forced_colors', '#tabBtnGuestSetup');
      expect(guestTabFocusForced.pass, `Expected unclipped :focus-visible on #tabBtnGuestSetup (forced-colors): ${JSON.stringify(guestTabFocusForced.details)}`).toBe(true);
      expect(guestTabFocusForced.details.clippedByAncestors).toEqual([]);
      await guestPage.emulateMedia({ forcedColors: 'none' });
    } finally {
      if (guestContext) await guestContext.close();
      await server.close();
    }
  });
});

test.describe('Draw editor rAF coalescing, cached bounds & gesture parity', () => {
  test('freehand draw, pinch-zoom, single-finger pan, wheel zoom, undo, clear, preset & save coalesce renders without per-move layout reads', async ({ page }) => {
    const app = createAppServer(null, {});
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const closeServer = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };

    try {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.addInitScript(() => {
        window.__drawPerf = {
          gbrCalls: 0,
          renderCalls: 0,
          matchMediaCalls: 0,
          reset() {
            this.gbrCalls = 0;
            this.renderCalls = 0;
            this.matchMediaCalls = 0;
          }
        };
        window.__sentWsMessages = [];
        const origSend = window.WebSocket.prototype.send;
        window.WebSocket.prototype.send = function (data) {
          try { window.__sentWsMessages.push(JSON.parse(data)); } catch {}
          return origSend.call(this, data);
        };
        const origGbr = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = function (...args) {
          if (this && this.id === 'drawCanvas') window.__drawPerf.gbrCalls += 1;
          return origGbr.apply(this, args);
        };
        const origMM = window.matchMedia;
        window.matchMedia = function (...args) {
          window.__drawPerf.matchMediaCalls += 1;
          return origMM.apply(this, args);
        };
        const origGetCtx = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
          const ctx = origGetCtx.call(this, type, ...rest);
          if (type === '2d' && this.id === 'drawCanvas' && ctx && !ctx.__perfHooked) {
            ctx.__perfHooked = true;
            const origFillRect = ctx.fillRect.bind(ctx);
            ctx.fillRect = function (...fArgs) {
              if (String(ctx.fillStyle).toLowerCase() === '#163a1e') {
                window.__drawPerf.renderCalls += 1;
              }
              return origFillRect(...fArgs);
            };
          }
          return ctx;
        };
      });

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'PerfTester');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 10000 });
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible({ timeout: 10000 });

      const dismissBtn = page.locator('#dismissHintBtn');
      if (await dismissBtn.isVisible().catch(() => false)) {
        await dismissBtn.click();
      }
      await expect(page.locator('#drawCanvas')).toBeVisible();
      const box = await page.locator('#drawCanvas').boundingBox();
      const cx = box.x + box.width * 0.5;
      const cy = box.y + box.height * 0.5;
      const rx = box.width * 0.34;
      const ry = box.height * 0.34;

      // 1. Freehand 50-move burst stroke: no per-pointermove getBoundingClientRect or renderDrawCanvas
      await page.evaluate(() => window.__drawPerf.reset());
      const strokeStats = await page.evaluate(async ({ cx, cy, rx, ry }) => {
        const el = document.getElementById('drawCanvas');
        const fire = (type, x, y) => el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true,
          clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1
        }));
        fire('pointerdown', cx + rx, cy);
        for (let i = 1; i <= 50; i++) {
          const ang = (i / 50) * Math.PI * 2;
          fire('pointermove', cx + Math.cos(ang) * rx, cy + Math.sin(ang) * ry);
        }
        const midStroke = { ...window.__drawPerf };
        fire('pointerup', cx + rx, cy);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { midStroke, afterStroke: { ...window.__drawPerf } };
      }, { cx, cy, rx, ry });

      expect(strokeStats.midStroke.gbrCalls).toBeLessThanOrEqual(1);
      expect(strokeStats.midStroke.renderCalls).toBe(0);
      expect(strokeStats.afterStroke.gbrCalls).toBeLessThanOrEqual(1);
      expect(strokeStats.afterStroke.renderCalls).toBeLessThanOrEqual(2);
      expect(strokeStats.afterStroke.matchMediaCalls).toBe(0);

      await expect(page.locator('#drawStatusPill')).toHaveClass(/is-valid/);
      await expect(page.locator('#saveTrackBtn')).toBeEnabled();
      await expect(page.locator('#undoTrackBtn')).toBeEnabled();
      await expect(page.locator('#clearTrackBtn')).toBeEnabled();
      const drawnDraft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(drawnDraft && Array.isArray(drawnDraft.points) && drawnDraft.points.length).toBeGreaterThan(30);

      // 2. Two-finger pinch-zoom (20 burst moves): cached bounds, coalesced render, immediate dataset sync on pointerup
      await page.evaluate(() => window.__drawPerf.reset());
      const pinchStats = await page.evaluate(async ({ cx, cy }) => {
        const el = document.getElementById('drawCanvas');
        const fire = (type, id, x, y) => el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch', isPrimary: id === 10,
          clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1
        }));
        fire('pointerdown', 10, cx - 40, cy);
        fire('pointerdown', 11, cx + 40, cy);
        for (let i = 1; i <= 20; i++) {
          const spread = 40 + i * 3;
          fire('pointermove', 10, cx - spread, cy);
          fire('pointermove', 11, cx + spread, cy);
        }
        const midPinch = { ...window.__drawPerf };
        fire('pointerup', 10, cx - 100, cy);
        fire('pointerup', 11, cx + 100, cy);
        const datasetAtEnd = { ...el.dataset };
        await new Promise((r) => requestAnimationFrame(r));
        return { midPinch, afterPinch: { ...window.__drawPerf }, datasetAtEnd };
      }, { cx, cy });

      expect(pinchStats.midPinch.gbrCalls).toBeLessThanOrEqual(2);
      expect(pinchStats.midPinch.renderCalls).toBe(0);
      expect(pinchStats.afterPinch.gbrCalls).toBeLessThanOrEqual(2);
      expect(pinchStats.afterPinch.renderCalls).toBeLessThanOrEqual(2);
      expect(pinchStats.afterPinch.matchMediaCalls).toBe(0);
      expect(Number(pinchStats.datasetAtEnd.zoom)).toBeGreaterThan(1.5);

      // 3. Single-finger pan (20 burst moves): cached bounds, coalesced render, immediate pan dataset sync on pointerup
      await page.click('#drawPanModeBtn');
      await expect(page.locator('#drawPanModeBtn')).toHaveAttribute('aria-pressed', 'true');
      await page.evaluate(() => window.__drawPerf.reset());
      const panStats = await page.evaluate(async ({ cx, cy }) => {
        const el = document.getElementById('drawCanvas');
        const fire = (type, x, y) => el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 20, pointerType: 'touch', isPrimary: true,
          clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1
        }));
        fire('pointerdown', cx, cy);
        for (let i = 1; i <= 20; i++) {
          fire('pointermove', cx + i * 2, cy + i);
        }
        const midPan = { ...window.__drawPerf };
        fire('pointerup', cx + 40, cy + 20);
        const datasetAtEnd = { ...el.dataset };
        await new Promise((r) => requestAnimationFrame(r));
        return { midPan, afterPan: { ...window.__drawPerf }, datasetAtEnd };
      }, { cx, cy });

      expect(panStats.midPan.gbrCalls).toBeLessThanOrEqual(1);
      expect(panStats.midPan.renderCalls).toBe(0);
      expect(panStats.afterPan.renderCalls).toBeLessThanOrEqual(2);
      expect(panStats.afterPan.matchMediaCalls).toBe(0);
      expect(Number(panStats.datasetAtEnd.panX)).toBeGreaterThan(10);

      // 4. Wheel zoom (10 burst events): 0 getBoundingClientRect calls, coalesced to 1 rAF render
      await page.evaluate(() => window.__drawPerf.reset());
      const wheelStats = await page.evaluate(async ({ cx, cy }) => {
        const el = document.getElementById('drawCanvas');
        for (let i = 0; i < 10; i++) {
          el.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true, cancelable: true, clientX: cx, clientY: cy, deltaY: 120
          }));
        }
        const syncCounters = { ...window.__drawPerf };
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { syncCounters, afterRaf: { ...window.__drawPerf }, zoom: el.dataset.zoom };
      }, { cx, cy });

      expect(wheelStats.syncCounters.gbrCalls).toBe(0);
      expect(wheelStats.syncCounters.renderCalls).toBe(0);
      expect(wheelStats.afterRaf.gbrCalls).toBe(0);
      expect(wheelStats.afterRaf.renderCalls).toBe(1);
      expect(wheelStats.afterRaf.matchMediaCalls).toBe(0);
      expect(Number(wheelStats.zoom)).toBeLessThan(Number(pinchStats.datasetAtEnd.zoom));

      // 5. Clear (two-tap), Undo, Preset load & Save produce consistent points and control states
      await page.click('#clearTrackBtn');
      await expect(page.locator('#clearTrackBtn')).toHaveText('Potvrdit?');
      await page.click('#clearTrackBtn');
      await expect(page.locator('#saveTrackBtn')).toBeDisabled();
      await expect(page.locator('#clearTrackBtn')).toBeDisabled();

      await page.click('#undoTrackBtn');
      await expect(page.locator('#saveTrackBtn')).toBeEnabled();
      await expect(page.locator('#drawStatusPill')).toHaveClass(/is-valid/);
      const restoredDraft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('f1_draw_draft') || 'null'));
      expect(restoredDraft.points).toEqual(drawnDraft.points);

      const monzaBtn = page.locator('.preset-track-btn[data-preset="monza"]');
      await monzaBtn.click();
      await expect(monzaBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#saveTrackBtn')).toBeEnabled();

      await page.click('#saveTrackBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });
      const sentMsgs = await page.evaluate(() => window.__sentWsMessages);
      const saveMsg = [...sentMsgs].reverse().find((m) => m && (m.type === 'presetTrack' || m.type === 'draw'));
      expect(saveMsg).toEqual({ type: 'presetTrack', preset: 'monza' });
    } finally {
      await closeServer();
    }
  });
});

test.describe('Off-track and wrong-way arrow live HUD exclusion on mobile viewports', () => {
  async function startFreshServer() {
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    await new Promise((resolve, reject) => {
      mockSb.once('error', reject);
      mockSb.listen(0, '127.0.0.1', () => resolve());
    });
    const sbAddr = mockSb.address();
    const app = createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${sbAddr.port}`,
      SUPABASE_ANON_KEY: 'test-anon-key',
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
      if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
      await new Promise((resolve) => mockSb.close(resolve));
    };
    return { app, baseUrl, wsUrl, close };
  }

  test('Zero arrow or label collisions for Trať 120 m and OTOČ SE across 16 compass angles on 4 mobile viewports', async ({ page }) => {
    const WebSocket = require('ws');
    const server = await startFreshServer();
    const botSockets = [];
    try {
      await page.setViewportSize({ width: 360, height: 640 });
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', 'HostDriver');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Join 7 additional racers so #leaderboard renders an 8-car stack
      for (let i = 0; i < 7; i++) {
        const ws = new WebSocket(server.wsUrl);
        botSockets.push(ws);
        await new Promise((resolve, reject) => {
          ws.once('open', () => {
            ws.send(JSON.stringify({ type: 'join', name: `Racer${i + 2}`, color: '#38bdf8', carModel: 'classic' }));
            resolve();
          });
          ws.once('error', reject);
        });
      }
      await expect.poll(async () => page.locator('#playersList .player-item').count()).toBeGreaterThanOrEqual(8);

      if (await page.locator('#startRaceBtn').isDisabled()) {
        await page.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      }
      await expect(page.locator('#startRaceBtn')).toBeEnabled();
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();
      await expect.poll(async () => page.locator('#leaderboard .lb-row').count()).toBeGreaterThanOrEqual(8);

      const indexSource = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
      const extractFn = (name) => {
        const m = indexSource.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`));
        if (!m) throw new Error(`Missing ${name} in index.html`);
        return m[0];
      };
      const helpers = new Function(`
        ${extractFn('computePortraitBiasPx')}
        ${extractFn('computeClampedOffTrackArrow')}
        return { computePortraitBiasPx, computeClampedOffTrackArrow };
      `)();

      const viewports = [
        { width: 360, height: 640 },
        { width: 390, height: 844 },
        { width: 667, height: 375 },
        { width: 844, height: 390 },
      ];
      const arrowVerts = [[26, 0], [-14, -18], [-6, 0], [-14, 18]];
      const labels = ['Trať 120 m', 'OTOČ SE'];
      const out = { ax: 0, ay: 0, labelX: 0, labelY: 0, flipped: false };

      const verifyLiveViewport = async (vpLabel) => {
        const measurement = await page.evaluate((labelTexts) => {
          const canvas = document.getElementById('raceCanvas');
          const cRect = canvas.getBoundingClientRect();
          const ctx = canvas.getContext('2d');
          ctx.save();
          ctx.font = 'bold 16px sans-serif';
          const textWidths = {};
          for (const t of labelTexts) textWidths[t] = ctx.measureText(t).width;
          ctx.restore();

          const selectors = ['.hud-top', '#minimapCanvas', '#leaderboard', '#raceMenuBtn', '#steeringWheel', '#gasPedal'];
          const rects = [];
          for (const sel of selectors) {
            const el = sel.startsWith('.') ? document.querySelector(`#raceScreen ${sel}`) : document.querySelector(sel);
            if (!el || el.hidden) continue;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
            const r = el.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) continue;
            const left = Math.max(0, r.left - cRect.left);
            const top = Math.max(0, r.top - cRect.top);
            const right = Math.min(cRect.width, r.right - cRect.left);
            const bottom = Math.min(cRect.height, r.bottom - cRect.top);
            if (right > left && bottom > top) {
              rects.push({ name: sel, left, top, right, bottom });
            }
          }
          return { cw: cRect.width, ch: cRect.height, rects, textWidths };
        }, labels);

        expect(measurement.rects.length, `Expected live HUD rects at ${vpLabel}`).toBeGreaterThanOrEqual(4);
        const anchorY = measurement.ch / 2 - helpers.computePortraitBiasPx(measurement.cw, measurement.ch);

        for (const labelTxt of labels) {
          const textW = measurement.textWidths[labelTxt];
          for (let i = 0; i < 16; i++) {
            const ang = (i * 2 * Math.PI) / 16;
            const res = helpers.computeClampedOffTrackArrow(measurement.cw, measurement.ch, anchorY, ang, textW, out, measurement.rects);
            const c = Math.cos(ang), s = Math.sin(ang);
            for (const [vx, vy] of arrowVerts) {
              const px = res.ax + vx * c - vy * s;
              const py = res.ay + vx * s + vy * c;
              for (const ex of measurement.rects) {
                const hitsVert = px >= ex.left && px <= ex.right && py >= ex.top && py <= ex.bottom;
                expect(hitsVert, `${labelTxt} arrow vertex (${px.toFixed(1)},${py.toFixed(1)}) hit ${ex.name} at ${vpLabel} angle=${i * 22.5}°`).toBe(false);
              }
            }
            const lLeft = res.labelX - textW / 2;
            const lRight = res.labelX + textW / 2;
            const lTop = res.labelY - 16;
            const lBottom = res.labelY + 4;
            for (const ex of measurement.rects) {
              const hitsLabel = lRight > ex.left && lLeft < ex.right && lBottom > ex.top && lTop < ex.bottom;
              expect(hitsLabel, `${labelTxt} label hit ${ex.name} at ${vpLabel} angle=${i * 22.5}°`).toBe(false);
            }
          }
        }
        return measurement;
      };

      for (const vp of viewports) {
        await page.setViewportSize(vp);
        await page.waitForTimeout(120);
        await verifyLiveViewport(`${vp.width}x${vp.height}`);
      }

      // Also verify one-thumb-active (hides #gasPedal) and controls-swapped (swaps #steeringWheel/#gasPedal)
      await page.setViewportSize({ width: 360, height: 640 });
      await page.waitForTimeout(100);
      await page.evaluate(() => {
        document.getElementById('raceMenuBtn').click();
        document.getElementById('handLayoutBtn').click();
      });
      await expect(page.locator('#raceScreen')).toHaveClass(/controls-swapped/);
      await page.evaluate(() => document.getElementById('raceMenuBtn').click());
      await verifyLiveViewport('360x640 controls-swapped');

      await page.evaluate(() => {
        document.getElementById('raceMenuBtn').click();
        document.getElementById('autoGasBtn').click(); // manual -> auto_gas
        document.getElementById('autoGasBtn').click(); // auto_gas -> one_thumb
      });
      await expect(page.locator('#raceScreen')).toHaveClass(/one-thumb-active/);
      await page.evaluate(() => document.getElementById('raceMenuBtn').click());
      const oneThumbMeasurement = await verifyLiveViewport('360x640 one-thumb-active');
      expect(oneThumbMeasurement.rects.some((r) => r.name === '#gasPedal')).toBe(false);
    } finally {
      for (const ws of botSockets) {
        try { ws.terminate(); } catch {}
      }
      await server.close();
    }
  });
});

test.describe('Guest lobby scroll preservation & mobile car strip scroll cues', () => {
  async function startFreshServer() {
    const app = createAppServer(null, {});
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };
    return { app, baseUrl, close };
  }

  test('preserves guest vertical scroll on car tap & host updates, resets on host tab switch, and shows mobile car strip fades & slot 5 auto-scroll at 390x844', async ({ browser }) => {
    const server = await startFreshServer();
    const contexts = [];
    const openPlayer = async (name, viewport = { width: 390, height: 844 }) => {
      const ctx = await browser.newContext({ viewport });
      contexts.push(ctx);
      const page = await ctx.newPage();
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.fill('#playerNameInput', name);
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible({ timeout: 5000 });
      return page;
    };

    try {
      // 1. Host joins first, then 3 bots + guest (or 4 players) to make #lobbyScrollBody scrollable
      const hostPage = await openPlayer('Hostitel', { width: 390, height: 844 });
      await expect(hostPage.locator('#lobbyScreen.is-host')).toBeVisible();

      // Host switches to Settings tab, sets 6 bots & picks a preset track so lobby has full scrollable content
      await hostPage.click('#tabBtnSettings');
      await expect(hostPage.locator('#tabSettings.active')).toBeVisible();
      await hostPage.click('.bot-count-btn[data-bots="6"]');
      await hostPage.click('#tabBtnRace');
      await expect(hostPage.locator('#tabRace.active')).toBeVisible();
      await hostPage.click('.lobby-preset-btn[data-lobby-preset="monza"]');
      await expect(hostPage.locator('#trackStatusLabel')).toContainText('Monza');

      // 2. Guest joins at 390x844
      const guestPage = await openPlayer('Karel', { width: 390, height: 844 });
      await expect(guestPage.locator('#guestLobbyNotice')).toBeVisible();
      await expect(guestPage.locator('#carModelGrid .car-card')).toHaveCount(8);

      // Verify initial right edge fade visible at scrollLeft=0, both fades mid-scroll, right fade clears at far right
      const initialCues = await guestPage.evaluate(() => {
        const grid = document.getElementById('carModelGrid');
        const wrap = document.getElementById('carModelGridWrap');
        const track = document.getElementById('carModelScrollTrack');
        grid.scrollLeft = 0;
        grid.dispatchEvent(new Event('scroll'));
        return {
          hasOverflow: wrap.classList.contains('has-overflow'),
          canLeft: wrap.classList.contains('can-scroll-left'),
          canRight: wrap.classList.contains('can-scroll-right'),
          trackDisplay: getComputedStyle(track).display,
          maxScroll: grid.scrollWidth - grid.clientWidth,
        };
      });
      expect(initialCues.hasOverflow).toBe(true);
      expect(initialCues.canLeft).toBe(false);
      expect(initialCues.canRight).toBe(true);
      expect(initialCues.trackDisplay).toBe('block');
      expect(initialCues.maxScroll).toBeGreaterThan(100);

      const midCues = await guestPage.evaluate(() => {
        const grid = document.getElementById('carModelGrid');
        const wrap = document.getElementById('carModelGridWrap');
        grid.scrollLeft = Math.round((grid.scrollWidth - grid.clientWidth) / 2);
        grid.dispatchEvent(new Event('scroll'));
        return {
          canLeft: wrap.classList.contains('can-scroll-left'),
          canRight: wrap.classList.contains('can-scroll-right'),
        };
      });
      expect(midCues.canLeft).toBe(true);
      expect(midCues.canRight).toBe(true);

      const endCues = await guestPage.evaluate(() => {
        const grid = document.getElementById('carModelGrid');
        const wrap = document.getElementById('carModelGridWrap');
        grid.scrollLeft = grid.scrollWidth;
        grid.dispatchEvent(new Event('scroll'));
        return {
          canLeft: wrap.classList.contains('can-scroll-left'),
          canRight: wrap.classList.contains('can-scroll-right'),
        };
      });
      expect(endCues.canLeft).toBe(true);
      expect(endCues.canRight).toBe(false);

      // Reset car strip scroll to 0 and test guest vertical scroll preservation on car card tap
      // Use a shorter mobile viewport (390x568) so #tabGuestSetup overflows #lobbyScrollBody vertically
      await guestPage.setViewportSize({ width: 390, height: 568 });
      await expect(guestPage.locator('#tabGuestSetup.active')).toBeVisible();
      await expect(guestPage.locator('#guestPersonalPrefsPanel')).toBeVisible();
      await guestPage.evaluate(() => {
        const grid = document.getElementById('carModelGrid');
        grid.scrollLeft = 0;
        grid.dispatchEvent(new Event('scroll'));
        const sb = document.getElementById('lobbyScrollBody');
        sb.scrollTop = Math.min(180, Math.max(80, sb.scrollHeight - sb.clientHeight));
      });
      const preTapScrollTop = await guestPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop);
      expect(preTapScrollTop).toBeGreaterThan(40);

      await guestPage.locator('#carModelGrid .car-card[data-car-model="bugatti"]').dispatchEvent('click');
      await expect(guestPage.locator('#carModelGrid .car-card[data-car-model="bugatti"]')).toHaveAttribute('aria-pressed', 'true');
      // Wait for server lobby broadcast reflecting Bugatti Chiron for Karel
      await expect(guestPage.locator('#playersList')).toContainText('Bugatti Chiron');
      const postTapScrollTop = await guestPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop);
      expect(Math.abs(postTapScrollTop - preTapScrollTop)).toBeLessThanOrEqual(1);

      // 3. Scroll #tabGuestSetup to bottom (#guestPersonalPrefsPanel visible), and have host change settings -> guest scrollTop unchanged
      await guestPage.evaluate(() => {
        const sb = document.getElementById('lobbyScrollBody');
        sb.scrollTop = sb.scrollHeight;
      });
      const prefsScrollTop = await guestPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop);
      expect(prefsScrollTop).toBeGreaterThan(60);

      await hostPage.click('#tabBtnSettings');
      await hostPage.click('.weather-btn[data-weather="rain"]');
      await hostPage.click('.biome-btn[data-biome="desert"]');
      await hostPage.click('.bot-diff-btn[data-bot-diff="hard"]');
      await expect(guestPage.locator('#summaryPills')).toContainText('Déšť');
      await expect(guestPage.locator('#summaryPills')).toContainText('Poušť');
      await expect(guestPage.locator('#summaryPills')).toContainText('AI: Těžká');

      const afterHostUpdatesScrollTop = await guestPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop);
      expect(Math.abs(afterHostUpdatesScrollTop - prefsScrollTop)).toBeLessThanOrEqual(1);
      await guestPage.setViewportSize({ width: 390, height: 844 });

      // 4. Host tab switching (settings -> race -> settings) still resets #lobbyScrollBody.scrollTop to 0
      await hostPage.evaluate(() => {
        const sb = document.getElementById('lobbyScrollBody');
        sb.scrollTop = 160;
      });
      expect(await hostPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop)).toBeGreaterThan(50);
      await hostPage.click('#tabBtnRace');
      await expect(hostPage.locator('#tabRace.active')).toBeVisible();
      expect(await hostPage.evaluate(() => document.getElementById('lobbyScrollBody').scrollTop)).toBe(0);

      // 5. Joining as 5th human player on 390x844 automatically scrolls assigned slot-5 car into view without vertical scroll shift
      await openPlayer('Hráč3', { width: 390, height: 844 });
      await openPlayer('Hráč4', { width: 390, height: 844 });
      const player5Page = await openPlayer('Hráč5', { width: 390, height: 844 });

      const slot5State = await player5Page.evaluate(() => {
        const grid = document.getElementById('carModelGrid');
        const selected = grid.querySelector('.car-card[aria-pressed="true"]');
        const gridRect = grid.getBoundingClientRect();
        const cardRect = selected.getBoundingClientRect();
        const wrap = document.getElementById('carModelGridWrap');
        return {
          carModel: selected.dataset.carModel,
          gridScrollLeft: grid.scrollLeft,
          lobbyScrollTop: document.getElementById('lobbyScrollBody').scrollTop,
          cardLeftInView: cardRect.left >= gridRect.left - 1,
          cardRightInView: cardRect.right <= gridRect.right + 1,
          canLeft: wrap.classList.contains('can-scroll-left'),
          cardHeight: cardRect.height,
        };
      });
      expect(['mercedes', 'bmw', 'ferrari', 'porsche']).toContain(slot5State.carModel);
      expect(slot5State.gridScrollLeft).toBeGreaterThan(0);
      expect(slot5State.cardLeftInView).toBe(true);
      expect(slot5State.cardRightInView).toBe(true);
      expect(slot5State.canLeft).toBe(true);
      expect(slot5State.lobbyScrollTop).toBe(0);
      expect(slot5State.cardHeight).toBeGreaterThanOrEqual(44);
    } finally {
      for (const ctx of contexts) {
        try { await ctx.close(); } catch {}
      }
      await server.close();
    }
  });
});

test.describe('Adaptive touch hints and unified race overlay coordinator', () => {
  async function startOverlayServer() {
    const app = createAppServer(null, { PORT: '0' });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = app.server.address();
    const url = `http://127.0.0.1:${addr.port}`;
    const close = async () => {
      for (const ws of app.wss.clients) {
        try { ws.terminate(); } catch {}
      }
      if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
      await app.close();
    };
    return { app, url, close };
  }

  test('Coarse-pointer 390x844 & 640x360 show touch-only countdown/help, hide wheel cues, coordinate menu/help mutual exclusion, reveal keys on keydown, and hide help in spectator mode', async ({ browser }) => {
    const server = await startOverlayServer();
    const contexts = [];
    try {
      // 1. Coarse-pointer mobile portrait context (390x844)
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      contexts.push(mobileCtx);
      const page = await mobileCtx.newPage();

      await page.goto(server.url);
      // Confirm Chromium emulates (pointer: coarse)
      const isCoarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(isCoarse).toBe(true);

      await page.fill('#playerNameInput', 'TouchRacer');
      await page.click('#joinBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();

      // Add a bot + preset track & start race (5-light countdown begins immediately)
      await page.click('#tabBtnSettings');
      await page.click('.bot-count-btn[data-bots="1"]');
      await page.click('#openDrawBtn');
      await expect(page.locator('#drawScreen.active')).toBeVisible();
      await page.click('.preset-track-btn[data-preset="monza"]');
      await page.click('#saveTrackBtn');
      await expect(page.locator('#lobbyScreen.active')).toBeVisible();
      await page.click('#tabBtnRace');
      await page.click('#startRaceBtn');
      await expect(page.locator('#raceScreen.active')).toBeVisible();

      // Countdown hint is visible on one line with touch-only Czech copy and zero keyboard symbols
      const countdownHint = page.locator('#raceCountdownHint');
      const countdownHintText = page.locator('#raceCountdownHintText');
      await expect(countdownHint).toBeVisible();
      const hintText = (await countdownHintText.textContent()).trim();
      expect(hintText).toBe('Ovládání: Volant · PLYN');
      expect(hintText).not.toMatch(/[←→↑]|A \/ D|Mezerník/);
      const singleLineCheck = await page.evaluate(() => {
        const el = document.getElementById('raceCountdownHintText');
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = range.getClientRects();
        const hintRect = document.getElementById('raceCountdownHint').getBoundingClientRect();
        return { lineCount: rects.length, hintWidth: hintRect.width, viewportWidth: window.innerWidth };
      });
      expect(singleLineCheck.lineCount).toBe(1);
      expect(singleLineCheck.hintWidth).toBeLessThanOrEqual(singleLineCheck.viewportWidth - 20);

      // Verify steering & throttle modes update touch-only countdown hint
      await page.click('#raceMenuBtn');
      await expect(page.locator('#raceMenuPopover')).toBeVisible();
      await page.click('#autoGasBtn'); // manual -> auto_gas
      await expect(countdownHintText).toHaveText('Ovládání: Volant · Auto-plyn');
      await page.click('#autoGasBtn'); // auto_gas -> one_thumb
      await expect(countdownHintText).toHaveText('Ovládání: Volant · Jedním palcem');
      await page.click('#steeringModeBtn'); // wheel -> buttons
      await expect(countdownHintText).toHaveText('Ovládání: Tlačítka · PLYN');
      await page.click('#steeringModeBtn'); // buttons -> wheel
      await page.click('#autoGasBtn'); // one_thumb -> manual
      await expect(countdownHintText).toHaveText('Ovládání: Volant · PLYN');

      // 2. Open #raceHelpSheet from #raceMenuPopover -> closes menu, hides wheel cues & keyboard rows, clears controls
      await page.click('#raceHelpBtn');
      const helpSheet = page.locator('#raceHelpSheet');
      await expect(helpSheet).toBeVisible();
      await expect(page.locator('#raceMenuPopover')).toBeHidden();
      await expect(page.locator('#raceScreen')).toHaveClass(/race-help-open/);
      await expect(page.locator('#raceHelpKeysSteerItem')).toBeHidden();
      await expect(page.locator('#raceHelpKeysGasItem')).toBeHidden();
      await expect(page.locator('#raceHelpTouchItem')).toBeVisible();
      await expect(page.locator('#raceHelpTouchGasItem')).toBeVisible();
      await expect(page.locator('#raceHelpTouchMenuItem')).toBeVisible();
      await expect(helpSheet).toContainText('Volant');
      await expect(helpSheet).toContainText('PLYN');
      await expect(helpSheet).toContainText('Ovládání');
      await expect(helpSheet).not.toContainText('Klávesnice', { useInnerText: true });

      // Wheel compass cue and wheel mode cue must be hidden while .race-help-open is active
      const cueVisibility = await page.evaluate(() => {
        const compass = document.getElementById('wheelCompassCue');
        const compassHint = compass ? compass.querySelector('.wheel-compass-hint') : null;
        const modeCue = document.getElementById('wheelModeCue');
        return {
          compassVis: compass ? getComputedStyle(compass).visibility : 'hidden',
          compassHintVis: compassHint ? getComputedStyle(compassHint).visibility : 'hidden',
          modeCueVis: modeCue ? getComputedStyle(modeCue).visibility : 'hidden',
        };
      });
      expect(cueVisibility.compassVis).toBe('hidden');
      expect(cueVisibility.compassHintVis).toBe('hidden');
      expect(cueVisibility.modeCueVis).toBe('hidden');

      // Clearance above wheel & gas pedal on 390x844 portrait + >= 44x44 touch targets
      const portraitGeometry = await page.evaluate(() => {
        const help = document.getElementById('raceHelpSheet').getBoundingClientRect();
        const wheel = document.getElementById('steeringWheel').getBoundingClientRect();
        const gas = document.getElementById('gasPedal').getBoundingClientRect();
        const closeBtn = document.getElementById('raceHelpCloseBtn').getBoundingClientRect();
        const menuBtn = document.getElementById('raceMenuBtn').getBoundingClientRect();
        return {
          helpTop: help.top,
          helpBottom: help.bottom,
          wheelTop: wheel.top,
          gasTop: gas.top,
          closeW: closeBtn.width,
          closeH: closeBtn.height,
          menuW: menuBtn.width,
          menuH: menuBtn.height,
        };
      });
      expect(portraitGeometry.helpTop).toBeGreaterThanOrEqual(0);
      expect(portraitGeometry.helpBottom).toBeLessThanOrEqual(portraitGeometry.wheelTop);
      expect(portraitGeometry.helpBottom).toBeLessThanOrEqual(portraitGeometry.gasTop);
      expect(portraitGeometry.closeW).toBeGreaterThanOrEqual(44);
      expect(portraitGeometry.closeH).toBeGreaterThanOrEqual(44);
      expect(portraitGeometry.menuW).toBeGreaterThanOrEqual(44);
      expect(portraitGeometry.menuH).toBeGreaterThanOrEqual(44);

      // Axe check with touch-only help sheet open
      const portraitAxe = await new AxeBuilder({ page }).include('#raceScreen').withTags(WCAG_TAGS).analyze();
      expect(portraitAxe.violations, JSON.stringify(portraitAxe.violations, null, 2)).toEqual([]);

      // 3. Landscape 640x360 clearance check with help sheet open
      await page.setViewportSize({ width: 640, height: 360 });
      const landscapeGeometry = await page.evaluate(() => {
        const help = document.getElementById('raceHelpSheet').getBoundingClientRect();
        const wheel = document.getElementById('steeringWheel').getBoundingClientRect();
        const gas = document.getElementById('gasPedal').getBoundingClientRect();
        return {
          helpTop: help.top,
          helpBottom: help.bottom,
          wheelTop: wheel.top,
          gasTop: gas.top,
        };
      });
      expect(landscapeGeometry.helpTop).toBeGreaterThanOrEqual(0);
      expect(landscapeGeometry.helpBottom).toBeLessThanOrEqual(landscapeGeometry.wheelTop);
      expect(landscapeGeometry.helpBottom).toBeLessThanOrEqual(landscapeGeometry.gasTop);

      // Switch back to 390x844 portrait for interaction tests
      await page.setViewportSize({ width: 390, height: 844 });

      // 4. Tapping Ovládání while #raceHelpSheet is open closes help and renders #raceMenuPopover unobstructed
      await page.click('#raceMenuBtn');
      await expect(helpSheet).toBeHidden();
      await expect(page.locator('#raceScreen')).not.toHaveClass(/race-help-open/);
      await expect(page.locator('#raceMenuPopover')).toBeVisible();

      // Reopen help and tap outside on canvas -> closes help cleanly
      await page.click('#raceHelpBtn');
      await expect(helpSheet).toBeVisible();
      await page.mouse.click(20, 200);
      await expect(helpSheet).toBeHidden();
      await expect(page.locator('#raceScreen')).not.toHaveClass(/race-help-open/);

      // Reopen help and press #gasPedal -> closes help AND immediately activates gas without blocking
      await page.click('#raceMenuBtn');
      await page.click('#raceHelpBtn');
      await expect(helpSheet).toBeVisible();
      const gasBox = await page.locator('#gasPedal').boundingBox();
      await page.mouse.move(gasBox.x + gasBox.width / 2, gasBox.y + gasBox.height / 2);
      await page.mouse.down();
      await expect(helpSheet).toBeHidden();
      await expect(page.locator('#gasPedal')).toHaveAttribute('aria-pressed', 'true');
      await page.mouse.up();

      // 5. Hybrid keyboard reveal: pressing a hardware key on #raceScreen reveals keyboard bindings
      await page.click('#raceMenuBtn');
      await page.click('#raceHelpBtn');
      await expect(page.locator('#raceHelpKeysSteerItem')).toBeHidden();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#raceHelpKeysSteerItem')).toBeVisible();
      await expect(page.locator('#raceHelpKeysGasItem')).toBeVisible();
      await expect(page.locator('#raceHelpKeysSteerItem')).toContainText('A / D');

      // 6. Late-joining spectator on 390x844 hides #raceHelpBtn and closes any open help sheet
      const spectatorCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      contexts.push(spectatorCtx);
      const specPage = await spectatorCtx.newPage();
      await specPage.goto(server.url);
      await specPage.fill('#playerNameInput', 'Divak');
      await specPage.click('#joinBtn');
      await expect(specPage.locator('#raceScreen.active.spectator-mode')).toBeVisible();
      await specPage.click('#raceMenuBtn');
      await expect(specPage.locator('#raceMenuPopover')).toBeVisible();
      await expect(specPage.locator('#raceHelpBtn')).toBeHidden();
      await expect(specPage.locator('#soundToggleBtn')).toBeVisible();
      await expect(specPage.locator('#hudExitBtn')).toBeVisible();

      // Verify entering spectator mode closes an already-open #raceHelpSheet automatically
      await expect(helpSheet).toBeVisible();
      // Transition human racer to exploded state on the live server engine -> client enters spectator mode
      const engineState = server.app.engine.getState();
      for (const p of engineState.players.values()) {
        if (!p.isBot && p.car) {
          p.car.exploded = true;
          p.car.speed = 0;
        }
      }
      server.app.engine.broadcastState();
      await expect(page.locator('#raceScreen')).toHaveClass(/spectator-mode/);
      await expect(helpSheet).toBeHidden();
      await expect(page.locator('#raceScreen')).not.toHaveClass(/race-help-open/);
      await expect(page.locator('#raceHelpBtn')).toBeHidden();

      // 7. Fine-pointer desktop context still shows keyboard bindings respecting wasdShortcutsEnabled
      const desktopCtx = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        hasTouch: false,
        isMobile: false,
      });
      contexts.push(desktopCtx);
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.goto(server.url);
      const desktopCoarse = await desktopPage.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(desktopCoarse).toBe(false);
      const desktopTextWithWasd = await desktopPage.evaluate(() => ({
        countdown: document.getElementById('raceCountdownHintText').textContent,
        steerHidden: document.getElementById('raceHelpKeysSteerItem').hidden,
        gasHidden: document.getElementById('raceHelpKeysGasItem').hidden,
        steerText: document.getElementById('raceHelpKeysSteerItem').textContent,
        gasText: document.getElementById('raceHelpKeysGasItem').textContent,
      }));
      expect(desktopTextWithWasd.countdown).toContain('A / D');
      expect(desktopTextWithWasd.countdown).toContain('Mezerník');
      expect(desktopTextWithWasd.steerHidden).toBe(false);
      expect(desktopTextWithWasd.gasHidden).toBe(false);
      expect(desktopTextWithWasd.steerText).toContain('A / D');
      expect(desktopTextWithWasd.gasText).toContain('Mezerník');

      // Disabling WASD shortcuts updates desktop countdown hint & help sheet
      await desktopPage.evaluate(() => {
        localStorage.setItem('f1DrivingWasdShortcutsV11', 'false');
      });
      await desktopPage.reload();
      const desktopTextNoWasd = await desktopPage.evaluate(() => ({
        countdown: document.getElementById('raceCountdownHintText').textContent,
        steerText: document.getElementById('raceHelpKeysSteerItem').textContent,
        gasText: document.getElementById('raceHelpKeysGasItem').textContent,
      }));
      expect(desktopTextNoWasd.countdown).not.toContain('A / D');
      expect(desktopTextNoWasd.countdown).toContain('← / →');
      expect(desktopTextNoWasd.steerText).not.toContain('A / D');
      expect(desktopTextNoWasd.gasText).not.toContain('Mezerník');
    } finally {
      for (const ctx of contexts) {
        try { await ctx.close(); } catch {}
      }
      await server.close();
    }
  });
});

