// Lazy-loaded Track Editor & Preset Circuits module
const TAU = Math.PI * 2;
const ROAD_HALF = 58;
const DRAW_DRAFT_KEY = 'f1_draw_draft';
const MAX_TRACK_RAW_POINTS = 5000;
function setPressedState(btn, pressed) {
  if (!btn) return;
  const isPressed = Boolean(pressed);
  btn.classList.toggle('selected', isPressed);
  btn.setAttribute('aria-pressed', String(isPressed));
}

export function initDrawEditor(host) {
  const $ = host.$;
  const screens = host.screens;
  const openDrawBtn = $('openDrawBtn');
  const drawCanvas = $('drawCanvas');
  const drawError = $('drawError');
  const lobbyError = $('lobbyError');
  const showScreen = host.showScreen;
  const sendMsg = host.sendMsg;
  const showBannerError = host.showBannerError;
  const showLobbyInfo = host.showLobbyInfo;
  const activateLobbyTab = host.activateLobbyTab;
  const announceStatus = host.announceStatus;
  const createInlineConfirm = host.createInlineConfirm;
  const recoverConnectionIfNeeded = host.recoverConnectionIfNeeded;
  let WORLD_W = host.getWorldW();
  let WORLD_H = host.getWorldH();

  function saveDrawDraft() {
    try {
      if (!Array.isArray(rawDrawPoints) || rawDrawPoints.length === 0) {
        sessionStorage.removeItem(DRAW_DRAFT_KEY);
        return;
      }
      const capped = rawDrawPoints.slice(0, MAX_TRACK_RAW_POINTS).map(p => ({
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10
      }));
      sessionStorage.setItem(DRAW_DRAFT_KEY, JSON.stringify({
        mapSize: host.getLobbyState().mapSize || 'standard',
        points: capped
      }));
    } catch {}
  }
  function loadDrawDraft() {
    try {
      const raw = sessionStorage.getItem(DRAW_DRAFT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const expectedMap = host.getLobbyState().mapSize || 'standard';
      if (!parsed || parsed.mapSize !== expectedMap || !Array.isArray(parsed.points)) return null;
      const pts = [];
      const limit = Math.min(parsed.points.length, MAX_TRACK_RAW_POINTS);
      for (let i = 0; i < limit; i++) {
        const p = parsed.points[i];
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) pts.push({ x: p.x, y: p.y });
      }
      return pts.length > 0 ? pts : null;
    } catch { return null; }
  }
  function clearDrawDraft() {
    try { sessionStorage.removeItem(DRAW_DRAFT_KEY); } catch {}
  }
  function restoreDrawDraftIfNeeded() {
    if (rawDrawPoints.length === 0) {
      const draft = loadDrawDraft();
      if (draft) {
        rawDrawPoints = draft;
      } else if (
        !drawBackdropSuppressed &&
        host.getLobbyState().hasTrack &&
        host.getTrackData() &&
        Array.isArray(host.getTrackData().center) &&
        host.getTrackData().center.length > 0 &&
        host.getTrackDataMapSize() === (host.getLobbyState().mapSize || 'standard')
      ) {
        const hydrated = [];
        const limit = Math.min(host.getTrackData().center.length, MAX_TRACK_RAW_POINTS);
        for (let i = 0; i < limit; i++) {
          const p = host.getTrackData().center[i];
          if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
            hydrated.push({ x: p.x, y: p.y });
          }
        }
        if (hydrated.length > 0) rawDrawPoints = hydrated;
      }
    }
  }

  let rawDrawPoints = [], isDrawingTrack = false, drawBackdropSuppressed = false;
  let drawPointerId = null, pendingDraw = null;
  const drawActivePointers = new Map();
  let isPinchingDraw = false, drawPinchStart = null, drawStrokePausedByPinch = false;
  let drawInteractionMode = 'draw';
  let isSinglePanningDraw = false, drawPanPointerId = null, drawPanStart = null;
  let drawZoom = 1, drawPanX = 0, drawPanY = 0;
  const DRAW_MIN_ZOOM = 1, DRAW_MAX_ZOOM = 3, DRAW_ZOOM_STEP = 0.5;
  const DRAW_SNAP_RADIUS = 68;
  const DRAW_UNDO_MAX = 25;
  const DRAW_TRACK_N = 360, DRAW_MIN_TRACK_LENGTH = 700, DRAW_MIN_SELF_DIST = 96, DRAW_MIN_SELF_DIST_SQ = DRAW_MIN_SELF_DIST * DRAW_MIN_SELF_DIST, DRAW_MAX_RAW_POINTS = 5000;
  let drawUndoStack = [];
  let clearTrackConfirm = null;
  let drawValidation = { ok: false, empty: true, length: 0, reason: 'Nakresli smyčku nebo vyber okruh', badPolylines: [], smoothCenter: null, badSmoothSegs: null };
  let drawPulseRaf = 0;
  let drawCursor = { x: WORLD_W * 0.5, y: WORLD_H * 0.5 };
  let drawCanvasFocused = false, drawKeyboardUsed = false, activePresetKey = null;

  const PRESET_CIRCUITS = {
    monza: [
      [0.20, 0.78], [0.76, 0.78], [0.85, 0.72], [0.86, 0.56], [0.78, 0.48],
      [0.72, 0.36], [0.78, 0.20], [0.68, 0.14], [0.46, 0.22], [0.30, 0.22],
      [0.16, 0.30], [0.14, 0.52], [0.16, 0.70]
    ],
    monaco: [
      [0.22, 0.80], [0.58, 0.80], [0.72, 0.72], [0.84, 0.72], [0.88, 0.56],
      [0.80, 0.44], [0.86, 0.26], [0.74, 0.15], [0.56, 0.18], [0.48, 0.34],
      [0.36, 0.20], [0.20, 0.20], [0.14, 0.38], [0.22, 0.54], [0.15, 0.68]
    ],
    silverstone: [
      [0.24, 0.76], [0.60, 0.78], [0.82, 0.68], [0.86, 0.48], [0.74, 0.36],
      [0.80, 0.20], [0.64, 0.14], [0.46, 0.26], [0.36, 0.16], [0.18, 0.24],
      [0.14, 0.44], [0.24, 0.56], [0.16, 0.68]
    ],
    redbull: [
      [0.20, 0.82], [0.80, 0.82], [0.87, 0.62], [0.78, 0.34], [0.64, 0.14],
      [0.42, 0.14], [0.22, 0.24], [0.30, 0.44], [0.14, 0.60], [0.14, 0.74]
    ]
  };
  
  function buildPresetPoints(key) {
    const ctrl = PRESET_CIRCUITS[key] || PRESET_CIRCUITS.monza;
    const pts = [];
    const M = ctrl.length;
    for (let i = 0; i < M; i++) {
      const p0 = ctrl[i], p1 = ctrl[(i + 1) % M];
      for (let s = 0; s < 8; s++) {
        const t = s / 8;
        pts.push({ x: (p0[0] + (p1[0] - p0[0]) * t) * WORLD_W, y: (p0[1] + (p1[1] - p0[1]) * t) * WORLD_H });
      }
    }
    return pts;
  }
  
  const undoTrackBtn = $('undoTrackBtn');
  const clearTrackBtn = $('clearTrackBtn');
  const cancelDrawBtn = $('cancelDrawBtn');
  const saveTrackBtn = $('saveTrackBtn');
  const zoomOutBtn = $('zoomOutBtn');
  const resetZoomBtn = $('resetZoomBtn');
  const zoomInBtn = $('zoomInBtn');
  const drawPanModeBtn = $('drawPanModeBtn');
  const drawPanPad = $('drawPanPad');
  const panUpBtn = $('panUpBtn');
  const panDownBtn = $('panDownBtn');
  const panLeftBtn = $('panLeftBtn');
  const panRightBtn = $('panRightBtn');
  const drawStatusPill = $('drawStatusPill');
  const drawStatusText = $('drawStatusText');
  const drawKeyboardStatus = $('drawKeyboardStatus');
  const presetTrackBtns = Array.from(document.querySelectorAll('.preset-track-btn'));
  const orientationHint = $('orientationHint');
  const dismissHintBtn = $('dismissHintBtn');
  
  function clampDrawWorldPoint(x, y) {
    return {
      x: Math.max(ROAD_HALF + 10, Math.min(WORLD_W - ROAD_HALF - 10, x)),
      y: Math.max(ROAD_HALF + 10, Math.min(WORLD_H - ROAD_HALF - 10, y))
    };
  }
  
  function clampDrawCursor() {
    const clamped = clampDrawWorldPoint(drawCursor.x, drawCursor.y);
    drawCursor.x = Math.round(clamped.x);
    drawCursor.y = Math.round(clamped.y);
  }
  
  function getDrawKeyboardStep(fine) {
    const baseStep = Math.max(24, Math.round(WORLD_W / 25));
    return fine ? Math.max(6, Math.round(baseStep / 4)) : baseStep;
  }
  
  function setActivePreset(presetKey) {
    activePresetKey = presetKey || null;
    for (const btn of presetTrackBtns) {
      setPressedState(btn, Boolean(activePresetKey && btn.dataset.preset === activePresetKey));
    }
  }
  
  function updateDrawKeyboardStatus(prefixText) {
    if (!drawKeyboardStatus) return;
    const cx = Math.round(drawCursor.x);
    const cy = Math.round(drawCursor.y);
    const ptsCount = rawDrawPoints.length;
    const summary = `Kurzor: ${cx}, ${cy} · Body: ${ptsCount} (min. 6)`;
    drawKeyboardStatus.textContent = prefixText ? `${prefixText} · ${summary}` : summary;
  }
  
  if (dismissHintBtn && orientationHint) {
    dismissHintBtn.addEventListener('click', () => {
      if (document.activeElement && orientationHint.contains(document.activeElement)) {
        let nextFocus = [resetZoomBtn, undoTrackBtn, clearTrackBtn, cancelDrawBtn, saveTrackBtn]
          .find((el) => isElementFocusable(el));
        if (!nextFocus) {
          const fallback = SCREEN_FOCUS_TARGETS.draw();
          if (isElementFocusable(fallback)) nextFocus = fallback;
        }
        if (nextFocus) nextFocus.focus();
      }
      orientationHint.classList.add('dismissed');
      announceStatus('Nápověda k orientaci zavřena', 'polite', { key: 'orientationHint', repeat: true });
      if (screens.draw.classList.contains('active')) {
        resizeDrawCanvas();
        renderDrawCanvas();
      }
    });
  }
  
  function cloneDrawPoints(pts) {
    return Array.isArray(pts) ? pts.map(p => ({ x: p.x, y: p.y })) : [];
  }
  
  function pushDrawUndo(pointsSnapshot) {
    const snap = cloneDrawPoints(pointsSnapshot);
    const top = drawUndoStack.length > 0 ? drawUndoStack[drawUndoStack.length - 1] : null;
    if (top && top.length === 0 && snap.length === 0) return;
    drawUndoStack.push(snap);
    if (drawUndoStack.length > DRAW_UNDO_MAX) drawUndoStack.shift();
  }
  
  function cancelClearConfirm(announce = false) {
    if (clearTrackConfirm) clearTrackConfirm.reset(announce);
  }
  
  function getDrawViewportMetrics() {
    const rect = drawCanvas.getBoundingClientRect();
    const viewW = rect.width || drawCanvas.clientWidth || 320;
    const viewH = rect.height || drawCanvas.clientHeight || 180;
    const baseScale = Math.min(viewW / WORLD_W, viewH / WORLD_H);
    const scale = baseScale * drawZoom;
    return { rect, viewW, viewH, baseScale, scale };
  }
  
  function clampDrawPan() {
    const { viewW, viewH, scale } = getDrawViewportMetrics();
    if (drawZoom <= 1.001) {
      drawPanX = 0; drawPanY = 0;
      return;
    }
    const maxPanX = Math.max(0, (WORLD_W * scale - viewW) * 0.5 + 36);
    const maxPanY = Math.max(0, (WORLD_H * scale - viewH) * 0.5 + 36);
    drawPanX = Math.max(-maxPanX, Math.min(maxPanX, drawPanX));
    drawPanY = Math.max(-maxPanY, Math.min(maxPanY, drawPanY));
  }
  
  function clearSinglePanState() {
    isSinglePanningDraw = false;
    drawPanPointerId = null;
    drawPanStart = null;
    if (drawCanvas) drawCanvas.classList.remove('is-panning');
  }
  
  function setDrawInteractionMode(mode, shouldRender = false) {
    drawInteractionMode = mode === 'pan' ? 'pan' : 'draw';
    if (drawInteractionMode === 'draw') {
      clearSinglePanState();
    } else {
      pendingDraw = null;
      drawPointerId = null;
    }
    if (drawCanvas) {
      drawCanvas.classList.toggle('is-pan-mode', drawInteractionMode === 'pan');
      if (drawInteractionMode !== 'pan') drawCanvas.classList.remove('is-panning');
    }
    updateZoomPillUI();
    if (shouldRender && screens.draw.classList.contains('active')) renderDrawCanvas();
  }
  
  function updateZoomPillUI() {
    const zoomed = drawZoom > 1.01 || Math.abs(drawPanX) > 1 || Math.abs(drawPanY) > 1;
    const canPan = drawZoom > 1.01;
    const label = drawZoom.toFixed(1).replace('.', ',') + '×';
    if (resetZoomBtn) {
      resetZoomBtn.textContent = label;
      resetZoomBtn.disabled = !zoomed;
      resetZoomBtn.setAttribute('aria-label', zoomed ? `Přiblížení ${label}, klepnutím obnovit na 1×` : 'Přiblížení 1×');
    }
    if (zoomOutBtn) zoomOutBtn.disabled = drawZoom <= DRAW_MIN_ZOOM + 0.001;
    if (zoomInBtn) zoomInBtn.disabled = drawZoom >= DRAW_MAX_ZOOM - 0.001;
    if (drawPanModeBtn) {
      const isPan = drawInteractionMode === 'pan';
      drawPanModeBtn.textContent = isPan ? 'Posun' : 'Kreslit';
      drawPanModeBtn.setAttribute('aria-pressed', isPan ? 'true' : 'false');
      drawPanModeBtn.setAttribute('aria-label', isPan ? 'Režim Posun aktivní, klepnutím přepnout na Kreslit' : 'Režim Kreslit aktivní, klepnutím přepnout na Posun');
    }
    if (drawPanPad) {
      const panFocusHeld = !canPan && drawPanPad.contains(document.activeElement);
      if (panFocusHeld && zoomInBtn && screens.draw && screens.draw.classList.contains('active')) {
        zoomInBtn.focus();
      }
      drawPanPad.hidden = !canPan;
    }
    for (const btn of [panUpBtn, panDownBtn, panLeftBtn, panRightBtn]) {
      if (btn) btn.disabled = !canPan;
    }
    if (drawCanvas) {
      drawCanvas.dataset.zoom = drawZoom.toFixed(2);
      drawCanvas.dataset.panX = drawPanX.toFixed(1);
      drawCanvas.dataset.panY = drawPanY.toFixed(1);
    }
  }
  
  function stepDrawZoom(delta, shouldRender = true) {
    const prevZoom = drawZoom;
    const nextZoom = Math.max(DRAW_MIN_ZOOM, Math.min(DRAW_MAX_ZOOM, Math.round((drawZoom + delta) * 10) / 10));
    if (prevZoom > 0 && nextZoom !== prevZoom) {
      const ratio = nextZoom / prevZoom;
      drawZoom = nextZoom;
      drawPanX *= ratio;
      drawPanY *= ratio;
    } else {
      drawZoom = nextZoom;
    }
    clampDrawPan();
    if (drawZoom <= DRAW_MIN_ZOOM + 0.001 && drawInteractionMode === 'pan') {
      drawInteractionMode = 'draw';
      clearSinglePanState();
      if (drawCanvas) drawCanvas.classList.remove('is-pan-mode');
    }
    updateZoomPillUI();
    if (shouldRender && screens.draw && screens.draw.classList.contains('active')) renderDrawCanvas();
  }
  
  function panDrawBy(dx, dy) {
    if (drawZoom <= 1.01) return;
    const { viewW, viewH } = getDrawViewportMetrics();
    drawPanX -= dx * viewW * 0.2;
    drawPanY -= dy * viewH * 0.2;
    clampDrawPan();
    updateZoomPillUI();
    if (screens.draw && screens.draw.classList.contains('active')) renderDrawCanvas();
  }
  
  function resetDrawZoom(shouldRender = true) {
    drawZoom = 1; drawPanX = 0; drawPanY = 0;
    if (drawInteractionMode === 'pan') {
      drawInteractionMode = 'draw';
      clearSinglePanState();
      if (drawCanvas) drawCanvas.classList.remove('is-pan-mode');
    }
    updateZoomPillUI();
    if (shouldRender && screens.draw.classList.contains('active')) renderDrawCanvas();
  }
  
  function resetDrawTransientGestures() {
    isDrawingTrack = false;
    drawPointerId = null;
    pendingDraw = null;
    clearSinglePanState();
    isPinchingDraw = false;
    drawPinchStart = null;
    drawStrokePausedByPinch = false;
    drawActivePointers.clear();
    if (drawCanvas) drawCanvas.classList.remove('is-panning');
  }
  
  function resizeDrawCanvas() {
    if (!drawCanvas) return;
    const rect = drawCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (drawCanvas.width !== targetW || drawCanvas.height !== targetH) {
      drawCanvas.width = targetW;
      drawCanvas.height = targetH;
    }
    clampDrawPan();
    updateZoomPillUI();
  }
  
  function getCanvasWorldCoords(canvas, clientX, clientY) {
    const { rect, viewW, viewH, scale } = getDrawViewportMetrics();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    const wx = WORLD_W * 0.5 + (cx - viewW * 0.5 - drawPanX) / scale;
    const wy = WORLD_H * 0.5 + (cy - viewH * 0.5 - drawPanY) / scale;
    return {
      x: Math.max(ROAD_HALF + 10, Math.min(WORLD_W - ROAD_HALF - 10, wx)),
      y: Math.max(ROAD_HALF + 10, Math.min(WORLD_H - ROAD_HALF - 10, wy))
    };
  }
  
  function drawDistPointToSegSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const ex = px - (ax + t * dx), ey = py - (ay + t * dy);
    return ex * ex + ey * ey;
  }
  
  function drawOnSegment(ax, ay, bx, by, px, py) {
    return px >= Math.min(ax, bx) - 1e-9 && px <= Math.max(ax, bx) + 1e-9 &&
           py >= Math.min(ay, by) - 1e-9 && py <= Math.max(ay, by) + 1e-9;
  }
  
  function drawSegmentsIntersect(a, b, c, d) {
    const ax = a.x, ay = a.y, bx = b.x, by = b.y, cx = c.x, cy = c.y, dx = d.x, dy = d.y;
    if (Math.max(ax, bx) < Math.min(cx, dx) - 1e-9 || Math.max(cx, dx) < Math.min(ax, bx) - 1e-9 ||
        Math.max(ay, by) < Math.min(cy, dy) - 1e-9 || Math.max(cy, dy) < Math.min(ay, by) - 1e-9) return false;
    const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    if (((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
        ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) return true;
    return (Math.abs(d1) <= 1e-9 && drawOnSegment(cx, cy, dx, dy, ax, ay)) ||
           (Math.abs(d2) <= 1e-9 && drawOnSegment(cx, cy, dx, dy, bx, by)) ||
           (Math.abs(d3) <= 1e-9 && drawOnSegment(ax, ay, bx, by, cx, cy)) ||
           (Math.abs(d4) <= 1e-9 && drawOnSegment(ax, ay, bx, by, dx, dy));
  }
  
  function drawResampleClosedLoop(pts, N) {
    const M = pts.length, cumLen = new Float64Array(M + 1);
    let totalLen = 0;
    for (let i = 0; i < M; i++) {
      const p1 = pts[i], p2 = pts[(i + 1) % M];
      totalLen += Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
      cumLen[i + 1] = totalLen;
    }
    if (totalLen < 1e-3) return { points: [], length: 0 };
    const out = new Array(N);
    let segIdx = 0;
    for (let k = 0; k < N; k++) {
      const target = (k * totalLen) / N;
      while (segIdx < M - 1 && cumLen[segIdx + 1] < target) segIdx++;
      const segStart = cumLen[segIdx], segLen = cumLen[segIdx + 1] - segStart;
      const t = segLen > 1e-6 ? (target - segStart) / segLen : 0;
      const p1 = pts[segIdx], p2 = pts[(segIdx + 1) % M];
      out[k] = { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
    }
    return { points: out, length: totalLen };
  }
  
  function validateDrawTrack(rawPoints, worldW, worldH, isOpenStroke) {
    if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
      return { ok: false, empty: true, drawing: false, length: 0, reason: 'Nakresli smyčku nebo vyber okruh', crossesSelf: false, tooClose: false, tooShort: false, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
  
    if (isOpenStroke) {
      const M = rawPoints.length;
      const arcAt = new Float64Array(M);
      for (let i = 1; i < M; i++) {
        arcAt[i] = arcAt[i - 1] + Math.hypot(rawPoints[i].x - rawPoints[i - 1].x, rawPoints[i].y - rawPoints[i - 1].y);
      }
      const totalLen = arcAt[M - 1];
      const segCount = Math.max(0, M - 1);
      const badRawSegs = new Uint8Array(segCount);
      const minArcSep = Math.max(DRAW_MIN_SELF_DIST * 1.65, 165);
      let crossesSelf = false, tooClose = false;
      for (let j = 2; j < segCount; j++) {
        const b1 = rawPoints[j], b2 = rawPoints[j + 1];
        for (let i = 0; i < j - 1; i++) {
          const a1 = rawPoints[i], a2 = rawPoints[i + 1];
          if (drawSegmentsIntersect(a1, a2, b1, b2)) {
            crossesSelf = true;
            badRawSegs[i] = 2; badRawSegs[j] = 2;
          } else if (arcAt[j] - arcAt[i] >= minArcSep) {
            const dSq = Math.min(
              (a1.x - b1.x) ** 2 + (a1.y - b1.y) ** 2,
              drawDistPointToSegSq(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y),
              drawDistPointToSegSq(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y)
            );
            if (dSq < DRAW_MIN_SELF_DIST_SQ) {
              tooClose = true;
              if (badRawSegs[i] < 1) badRawSegs[i] = 1;
              if (badRawSegs[j] < 1) badRawSegs[j] = 1;
            }
          }
        }
      }
      const nearStart = M >= 6 && Math.hypot(rawPoints[M - 1].x - rawPoints[0].x, rawPoints[M - 1].y - rawPoints[0].y) <= DRAW_SNAP_RADIUS;
      let reason = nearStart ? 'Pusť pro uzavření smyčky' : `Kreslení · ${Math.round(totalLen).toLocaleString('cs-CZ')} m`;
      if (crossesSelf) reason = 'Trať kříží sama sebe';
      else if (tooClose) reason = `Překryv silnice (< ${DRAW_MIN_SELF_DIST} m)`;
      return {
        ok: false, empty: false, drawing: true, length: totalLen, reason,
        crossesSelf, tooClose, tooShort: totalLen < DRAW_MIN_TRACK_LENGTH,
        nearStart, badRawSegs, smoothCenter: null, badSmoothSegs: null
      };
    }
  
    if (rawPoints.length < 6) {
      return { ok: false, empty: false, drawing: false, length: 0, reason: 'Příliš málo bodů (nakresli delší smyčku)', crossesSelf: false, tooClose: false, tooShort: true, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
    if (rawPoints.length > DRAW_MAX_RAW_POINTS) {
      return { ok: false, empty: false, drawing: false, length: 0, reason: `Příliš mnoho bodů (max. ${DRAW_MAX_RAW_POINTS})`, crossesSelf: false, tooClose: false, tooShort: false, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
  
    // Exact mirror of server.js:buildAndValidateTrackForWorld
    const minXB = ROAD_HALF + 8, maxXB = worldW - ROAD_HALF - 8;
    const minYB = ROAD_HALF + 8, maxYB = worldH - ROAD_HALF - 8;
    const cleaned = [];
    for (let i = 0; i < rawPoints.length; i++) {
      const pt = rawPoints[i];
      if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number' || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      const x = Math.max(minXB, Math.min(maxXB, pt.x)), y = Math.max(minYB, Math.min(maxYB, pt.y));
      const prev = cleaned[cleaned.length - 1];
      if (!prev || (x - prev.x) ** 2 + (y - prev.y) ** 2 >= 4) cleaned.push({ x, y });
    }
    while (cleaned.length > 3 && (cleaned[cleaned.length - 1].x - cleaned[0].x) ** 2 + (cleaned[cleaned.length - 1].y - cleaned[0].y) ** 2 < 25) {
      cleaned.pop();
    }
    if (cleaned.length < 4) {
      return { ok: false, empty: false, drawing: false, length: 0, reason: `Příliš krátká (min. ${DRAW_MIN_TRACK_LENGTH} m)`, crossesSelf: false, tooClose: false, tooShort: true, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
  
    const resampled = drawResampleClosedLoop(cleaned, DRAW_TRACK_N);
    if (resampled.points.length !== DRAW_TRACK_N || resampled.length < 100) {
      return { ok: false, empty: false, drawing: false, length: resampled.length, reason: `Příliš krátká (${Math.round(resampled.length)} / ${DRAW_MIN_TRACK_LENGTH} m)`, crossesSelf: false, tooClose: false, tooShort: true, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
  
    let sx = new Float64Array(DRAW_TRACK_N), sy = new Float64Array(DRAW_TRACK_N);
    let nxB = new Float64Array(DRAW_TRACK_N), nyB = new Float64Array(DRAW_TRACK_N);
    for (let i = 0; i < DRAW_TRACK_N; i++) { sx[i] = resampled.points[i].x; sy[i] = resampled.points[i].y; }
    const loX = ROAD_HALF + 6, hiX = worldW - ROAD_HALF - 6, loY = ROAD_HALF + 6, hiY = worldH - ROAD_HALF - 6;
    for (let pass = 0; pass < 10; pass++) {
      for (let i = 0; i < DRAW_TRACK_N; i++) {
        const i0 = (i + 358) % 360, i1 = (i + 359) % 360, i3 = (i + 1) % 360, i4 = (i + 2) % 360;
        const vx = 0.1 * sx[i0] + 0.225 * sx[i1] + 0.35 * sx[i] + 0.225 * sx[i3] + 0.1 * sx[i4];
        const vy = 0.1 * sy[i0] + 0.225 * sy[i1] + 0.35 * sy[i] + 0.225 * sy[i3] + 0.1 * sy[i4];
        nxB[i] = vx < loX ? loX : (vx > hiX ? hiX : vx);
        nyB[i] = vy < loY ? loY : (vy > hiY ? hiY : vy);
      }
      let t = sx; sx = nxB; nxB = t; t = sy; sy = nyB; nyB = t;
    }
  
    const smoothPts = new Array(DRAW_TRACK_N);
    for (let i = 0; i < DRAW_TRACK_N; i++) smoothPts[i] = { x: sx[i], y: sy[i] };
    const finalResampled = drawResampleClosedLoop(smoothPts, DRAW_TRACK_N);
    if (finalResampled.points.length !== DRAW_TRACK_N || finalResampled.length < 1e-3) {
      return { ok: false, empty: false, drawing: false, length: finalResampled.length, reason: `Příliš krátká (${Math.round(finalResampled.length)} / ${DRAW_MIN_TRACK_LENGTH} m)`, crossesSelf: false, tooClose: false, tooShort: true, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
    }
  
    const center = finalResampled.points, totalLength = finalResampled.length;
    const arcAt = new Float64Array(DRAW_TRACK_N + 1);
    for (let i = 0; i < DRAW_TRACK_N; i++) {
      const p1 = center[i], p2 = center[(i + 1) % DRAW_TRACK_N];
      arcAt[i + 1] = arcAt[i] + Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
    }
  
    const tooShort = totalLength < DRAW_MIN_TRACK_LENGTH;
    let crossesSelf = false, tooClose = false;
    const badSmoothSegs = new Uint8Array(DRAW_TRACK_N);
    const minArcSep = Math.max(DRAW_MIN_SELF_DIST * 1.65, 165);
    const gCols = (worldW >> 7) + 3, gRows = (worldH >> 7) + 3;
    const head = new Int32Array(gCols * gRows).fill(-1);
    let nodeCap = DRAW_TRACK_N * 4;
    let nextNode = new Int32Array(nodeCap), nodeSeg = new Int16Array(nodeCap);
    const seen = new Int16Array(DRAW_TRACK_N).fill(-1);
    let ptr = 0;
  
    for (let j = 0; j < DRAW_TRACK_N; j++) {
      const b1 = center[j], b2 = center[(j + 1) % DRAW_TRACK_N];
      const minBx = b1.x < b2.x ? b1.x : b2.x, maxBx = b1.x > b2.x ? b1.x : b2.x;
      const minBy = b1.y < b2.y ? b1.y : b2.y, maxBy = b1.y > b2.y ? b1.y : b2.y;
      const cx0 = Math.max(0, (minBx - DRAW_MIN_SELF_DIST) >> 7), cx1 = Math.min(gCols - 1, (maxBx + DRAW_MIN_SELF_DIST) >> 7);
      const cy0 = Math.max(0, (minBy - DRAW_MIN_SELF_DIST) >> 7), cy1 = Math.min(gRows - 1, (maxBy + DRAW_MIN_SELF_DIST) >> 7);
  
      for (let gy = cy0; gy <= cy1; gy++) {
        for (let gx = cx0; gx <= cx1; gx++) {
          for (let e = head[gy * gCols + gx]; e !== -1; e = nextNode[e]) {
            const i = nodeSeg[e];
            if (seen[i] === j || j - i < 2 || (i === 0 && j === DRAW_TRACK_N - 1)) continue;
            seen[i] = j;
            const a1 = center[i], a2 = center[(i + 1) % DRAW_TRACK_N];
            if (drawSegmentsIntersect(a1, a2, b1, b2)) {
              crossesSelf = true;
              badSmoothSegs[i] = 2; badSmoothSegs[j] = 2;
            }
            const dArc = arcAt[j] - arcAt[i];
            const loopArc = dArc <= totalLength - dArc ? dArc : totalLength - dArc;
            if (loopArc >= minArcSep) {
              const dSq = Math.min(
                (a1.x - b1.x) ** 2 + (a1.y - b1.y) ** 2,
                drawDistPointToSegSq(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y),
                drawDistPointToSegSq(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y)
              );
              if (dSq < DRAW_MIN_SELF_DIST_SQ) {
                tooClose = true;
                if (badSmoothSegs[i] < 1) badSmoothSegs[i] = 1;
                if (badSmoothSegs[j] < 1) badSmoothSegs[j] = 1;
              }
            }
          }
        }
      }
      for (let gy = Math.max(0, minBy >> 7); gy <= Math.min(gRows - 1, maxBy >> 7); gy++) {
        for (let gx = Math.max(0, minBx >> 7); gx <= Math.min(gCols - 1, maxBx >> 7); gx++) {
          const cell = gy * gCols + gx;
          if (ptr >= nodeCap) {
            nodeCap *= 2;
            const nextGrown = new Int32Array(nodeCap); nextGrown.set(nextNode); nextNode = nextGrown;
            const segGrown = new Int16Array(nodeCap); segGrown.set(nodeSeg); nodeSeg = segGrown;
          }
          nodeSeg[ptr] = j; nextNode[ptr] = head[cell]; head[cell] = ptr++;
        }
      }
    }
  
    const ok = !tooShort && !crossesSelf && !tooClose;
    let reason = `Trať OK · ${Math.round(totalLength).toLocaleString('cs-CZ')} m`;
    if (crossesSelf) reason = 'Trať kříží sama sebe';
    else if (tooClose) reason = `Překryv silnice (< ${DRAW_MIN_SELF_DIST} m)`;
    else if (tooShort) reason = `Příliš krátká (${Math.round(totalLength)} / ${DRAW_MIN_TRACK_LENGTH} m)`;
  
    return { ok, empty: false, drawing: false, length: totalLength, reason, crossesSelf, tooClose, tooShort, badRawSegs: null, smoothCenter: center, badSmoothSegs };
  }
  
  function syncDrawControls() {
    if (undoTrackBtn) undoTrackBtn.disabled = drawUndoStack.length === 0;
    if (clearTrackBtn) clearTrackBtn.disabled = rawDrawPoints.length === 0;
    if (saveTrackBtn) {
      saveTrackBtn.disabled = !drawValidation.ok;
      saveTrackBtn.title = drawValidation.ok ? 'Uložit nakreslenou trať' : drawValidation.reason;
    }
    if (drawStatusPill && drawStatusText) {
      drawStatusText.textContent = drawValidation.reason;
      drawStatusPill.classList.remove('is-valid', 'is-invalid', 'is-neutral');
      if (drawValidation.ok) drawStatusPill.classList.add('is-valid');
      else if (drawValidation.empty || (drawValidation.drawing && !drawValidation.crossesSelf && !drawValidation.tooClose)) drawStatusPill.classList.add('is-neutral');
      else drawStatusPill.classList.add('is-invalid');
    }
    updateZoomPillUI();
  }
  
  function refreshDrawValidationAndUI() {
    drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, isDrawingTrack);
    syncDrawControls();
    renderDrawCanvas();
  }
  
  function startDrawPulseLoop() {
    if (host.getPrefersReducedMotion() || drawPulseRaf) return;
    const tick = () => {
      if (!screens.draw.classList.contains('active') || host.getPrefersReducedMotion()) {
        drawPulseRaf = 0;
        return;
      }
      if (rawDrawPoints.length > 0) renderDrawCanvas();
      drawPulseRaf = requestAnimationFrame(tick);
    };
    drawPulseRaf = requestAnimationFrame(tick);
  }
  
  function stopDrawPulseLoop() {
    if (drawPulseRaf) {
      cancelAnimationFrame(drawPulseRaf);
      drawPulseRaf = 0;
    }
  }
  
  presetTrackBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      cancelClearConfirm();
      pushDrawUndo(rawDrawPoints);
      rawDrawPoints = buildPresetPoints(btn.dataset.preset);
      drawBackdropSuppressed = false;
      isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
      setActivePreset(btn.dataset.preset);
      saveDrawDraft();
      showBannerError(drawError, '');
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus(`Načten okruh ${btn.textContent.trim()}`);
    });
  });

  drawCanvas.addEventListener('focus', () => {
    drawCanvasFocused = true;
    drawKeyboardUsed = true;
    clampDrawCursor();
    updateDrawKeyboardStatus();
    renderDrawCanvas();
  });
  
  drawCanvas.addEventListener('blur', () => {
    drawCanvasFocused = false;
    renderDrawCanvas();
  });
  
  drawCanvas.addEventListener('keydown', (e) => {
    if (!screens.draw.classList.contains('active')) return;
    const key = e.key;
    const isArrow = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight';
    const isPlace = e.code === 'Space' || key === ' ' || key === 'Enter';
    const isUndoKey = key === 'Backspace' || key === 'z' || key === 'Z';
    if (!isArrow && !isPlace && !isUndoKey) return;
    if (e.altKey || ((e.ctrlKey || e.metaKey) && !isUndoKey)) return;
  
    e.preventDefault();
    e.stopPropagation();
    drawKeyboardUsed = true;
    clampDrawCursor();
  
    if (isArrow) {
      const step = getDrawKeyboardStep(e.shiftKey);
      let nx = drawCursor.x, ny = drawCursor.y;
      if (key === 'ArrowLeft') nx -= step;
      else if (key === 'ArrowRight') nx += step;
      else if (key === 'ArrowUp') ny -= step;
      else if (key === 'ArrowDown') ny += step;
      const clamped = clampDrawWorldPoint(nx, ny);
      drawCursor.x = Math.round(clamped.x);
      drawCursor.y = Math.round(clamped.y);
      updateDrawKeyboardStatus();
      renderDrawCanvas();
      return;
    }
  
    if (isPlace) {
      cancelClearConfirm();
      setActivePreset(null);
      showBannerError(drawError, '');
      if (rawDrawPoints.length >= DRAW_MAX_RAW_POINTS) return;
      const pt = clampDrawWorldPoint(drawCursor.x, drawCursor.y);
      const last = rawDrawPoints[rawDrawPoints.length - 1];
      if (last && (pt.x - last.x) ** 2 + (pt.y - last.y) ** 2 < 4) {
        updateDrawKeyboardStatus('Posuň kurzor pro další bod');
        return;
      }
      pushDrawUndo(rawDrawPoints);
      isDrawingTrack = false; drawPointerId = null; pendingDraw = null;
      rawDrawPoints.push({ x: Math.round(pt.x), y: Math.round(pt.y) });
      saveDrawDraft();
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus();
      return;
    }
  
    if (isUndoKey) {
      if (rawDrawPoints.length === 0) return;
      cancelClearConfirm();
      setActivePreset(null);
      showBannerError(drawError, '');
      pushDrawUndo(rawDrawPoints);
      isDrawingTrack = false; drawPointerId = null; pendingDraw = null;
      rawDrawPoints.pop();
      saveDrawDraft();
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus();
    }
  });
  
  if (zoomOutBtn) {
    zoomOutBtn.addEventListener('click', () => stepDrawZoom(-DRAW_ZOOM_STEP, true));
  }
  if (resetZoomBtn) {
    resetZoomBtn.addEventListener('click', () => resetDrawZoom(true));
  }
  if (zoomInBtn) {
    zoomInBtn.addEventListener('click', () => stepDrawZoom(DRAW_ZOOM_STEP, true));
  }
  if (drawPanModeBtn) {
    drawPanModeBtn.addEventListener('click', () => {
      if (drawInteractionMode === 'pan') {
        setDrawInteractionMode('draw');
        return;
      }
      cancelClearConfirm();
      if (drawZoom <= 1.01) {
        stepDrawZoom(1.5 - drawZoom, false);
      }
      setDrawInteractionMode('pan', true);
    });
  }
  if (panUpBtn) {
    panUpBtn.addEventListener('click', () => panDrawBy(0, -1));
  }
  if (panDownBtn) {
    panDownBtn.addEventListener('click', () => panDrawBy(0, 1));
  }
  if (panLeftBtn) {
    panLeftBtn.addEventListener('click', () => panDrawBy(-1, 0));
  }
  if (panRightBtn) {
    panRightBtn.addEventListener('click', () => panDrawBy(1, 0));
  }
  
  window.addEventListener('keydown', (e) => {
    if (!screens.draw || !screens.draw.classList.contains('active')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTextInputFocused(e.target) || isTextInputFocused(document.activeElement)) return;
    if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') {
      e.preventDefault();
      stepDrawZoom(DRAW_ZOOM_STEP, true);
    } else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') {
      e.preventDefault();
      stepDrawZoom(-DRAW_ZOOM_STEP, true);
    } else if (e.key === '0' || e.code === 'Numpad0') {
      e.preventDefault();
      resetDrawZoom(true);
    } else if (drawZoom > 1.01) {
      if (e.key === 'ArrowUp') { e.preventDefault(); panDrawBy(0, -1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); panDrawBy(0, 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); panDrawBy(-1, 0); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); panDrawBy(1, 0); }
    }
  });
  
  function finalizeDrawStroke() {
    isDrawingTrack = false;
    drawStrokePausedByPinch = false;
    drawPointerId = null;
    if (rawDrawPoints.length >= 6) {
      const first = rawDrawPoints[0];
      const last = rawDrawPoints[rawDrawPoints.length - 1];
      if (Math.hypot(last.x - first.x, last.y - first.y) <= DRAW_SNAP_RADIUS) {
        rawDrawPoints[rawDrawPoints.length - 1] = { x: first.x, y: first.y };
      }
    }
    saveDrawDraft();
    refreshDrawValidationAndUI();
    if (typeof updateDrawKeyboardStatus === 'function') updateDrawKeyboardStatus();
  }
  
  function beginPinchZoom() {
    const pts = Array.from(drawActivePointers.values());
    if (pts.length < 2) return;
    const a = pts[0], b = pts[1];
    const { rect, viewW, viewH, scale } = getDrawViewportMetrics();
    const midX = (a.clientX + b.clientX) * 0.5 - rect.left;
    const midY = (a.clientY + b.clientY) * 0.5 - rect.top;
    const dist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
    const worldMidX = WORLD_W * 0.5 + (midX - viewW * 0.5 - drawPanX) / scale;
    const worldMidY = WORLD_H * 0.5 + (midY - viewH * 0.5 - drawPanY) / scale;
    isPinchingDraw = true;
    drawPinchStart = { dist, startZoom: drawZoom, worldMidX, worldMidY };
  }
  
  drawCanvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { drawCanvas.setPointerCapture(e.pointerId); } catch {}
    drawActivePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
  
    // Two fingers down -> pause active stroke (if any) and enter pinch-zoom/pan
    if (drawActivePointers.size === 2) {
      if (isSinglePanningDraw) {
        clearSinglePanState();
      }
      if (pendingDraw) {
        pendingDraw = null;
        drawPointerId = null;
      } else if (isDrawingTrack && rawDrawPoints.length < 4) {
        // Cancel accidental 1-3pt stroke start and restore previous track
        if (drawUndoStack.length > 0) rawDrawPoints = drawUndoStack.pop();
        else rawDrawPoints = [];
        isDrawingTrack = false;
        drawStrokePausedByPinch = false;
        drawPointerId = null;
        refreshDrawValidationAndUI();
      } else if (isDrawingTrack && rawDrawPoints.length >= 4) {
        // Pause active stroke without discarding points so user can pinch-zoom/pan mid-stroke
        drawStrokePausedByPinch = true;
        drawPointerId = null;
      }
      beginPinchZoom();
      return;
    }
  
    if (drawActivePointers.size > 2 || isPinchingDraw) return;
  
    if (drawStrokePausedByPinch) {
      finalizeDrawStroke();
    }
  
    if (drawInteractionMode === 'pan') {
      cancelClearConfirm();
      isSinglePanningDraw = true;
      drawPanPointerId = e.pointerId;
      drawPanStart = {
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: drawPanX,
        startPanY: drawPanY
      };
      drawCanvas.classList.add('is-panning');
      return;
    }
  
    // First pointer down: stage as pendingDraw until drag threshold is crossed
    cancelClearConfirm();
    drawPointerId = e.pointerId;
    pendingDraw = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startWorldPt: getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY),
      thresholdPx: rawDrawPoints.length > 0 ? 14 : 6
    };
  });
  
  drawCanvas.addEventListener('pointermove', (e) => {
    if (drawActivePointers.has(e.pointerId)) {
      drawActivePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    }
  
    if (isPinchingDraw && drawPinchStart && drawActivePointers.size >= 2) {
      e.preventDefault();
      const pts = Array.from(drawActivePointers.values());
      const a = pts[0], b = pts[1];
      const { rect, viewW, viewH, baseScale } = getDrawViewportMetrics();
      const midX = (a.clientX + b.clientX) * 0.5 - rect.left;
      const midY = (a.clientY + b.clientY) * 0.5 - rect.top;
      const dist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
      drawZoom = Math.max(DRAW_MIN_ZOOM, Math.min(DRAW_MAX_ZOOM, drawPinchStart.startZoom * (dist / drawPinchStart.dist)));
      const newScale = baseScale * drawZoom;
      drawPanX = midX - viewW * 0.5 - (drawPinchStart.worldMidX - WORLD_W * 0.5) * newScale;
      drawPanY = midY - viewH * 0.5 - (drawPinchStart.worldMidY - WORLD_H * 0.5) * newScale;
      clampDrawPan();
      updateZoomPillUI();
      renderDrawCanvas();
      return;
    }
  
    if (isSinglePanningDraw && drawPanStart && e.pointerId === drawPanPointerId) {
      e.preventDefault();
      drawPanX = drawPanStart.startPanX + (e.clientX - drawPanStart.startClientX);
      drawPanY = drawPanStart.startPanY + (e.clientY - drawPanStart.startClientY);
      clampDrawPan();
      updateZoomPillUI();
      renderDrawCanvas();
      return;
    }
  
    if (drawStrokePausedByPinch) return;
    if (e.pointerId !== drawPointerId) return;
  
    if (pendingDraw) {
      const moved = Math.hypot(e.clientX - pendingDraw.startClientX, e.clientY - pendingDraw.startClientY);
      if (moved < pendingDraw.thresholdPx) return;
      e.preventDefault();
      pushDrawUndo(rawDrawPoints);
      const curPt = getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY);
      rawDrawPoints = [pendingDraw.startWorldPt];
      if ((curPt.x - pendingDraw.startWorldPt.x) ** 2 + (curPt.y - pendingDraw.startWorldPt.y) ** 2 >= 64) {
        rawDrawPoints.push(curPt);
      }
      pendingDraw = null;
      isDrawingTrack = true;
      setActivePreset(null);
      showBannerError(drawError, '');
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus();
      return;
    }
  
    if (!isDrawingTrack) return;
    e.preventDefault();
    if (rawDrawPoints.length >= DRAW_MAX_RAW_POINTS) return;
    const pt = getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY), last = rawDrawPoints[rawDrawPoints.length - 1];
    if (!last || (pt.x - last.x) ** 2 + (pt.y - last.y) ** 2 >= 64) {
      rawDrawPoints.push(pt);
      refreshDrawValidationAndUI();
    }
  });
  const handleDrawPointerEnd = (e) => {
    drawActivePointers.delete(e.pointerId);
    try { if (drawCanvas.hasPointerCapture(e.pointerId)) drawCanvas.releasePointerCapture(e.pointerId); } catch {}
  
    if (isPinchingDraw) {
      if (drawActivePointers.size < 2) {
        isPinchingDraw = false;
        drawPinchStart = null;
      }
      if (drawActivePointers.size === 0 && drawStrokePausedByPinch) {
        finalizeDrawStroke();
      }
      return;
    }
  
    if (drawStrokePausedByPinch) {
      if (drawActivePointers.size === 0) {
        finalizeDrawStroke();
      }
      return;
    }
  
    if (isSinglePanningDraw && e.pointerId === drawPanPointerId) {
      clearSinglePanState();
      return;
    }
  
    if (e.pointerId !== drawPointerId) return;
  
    if (pendingDraw) {
      pendingDraw = null;
      drawPointerId = null;
      return;
    }
  
    if (isDrawingTrack) {
      finalizeDrawStroke();
    }
  };
  drawCanvas.addEventListener('pointerup', handleDrawPointerEnd);
  drawCanvas.addEventListener('pointercancel', handleDrawPointerEnd);
  
  drawCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { rect, viewW, viewH, baseScale, scale } = getDrawViewportMetrics();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const wx = WORLD_W * 0.5 + (cx - viewW * 0.5 - drawPanX) / scale;
    const wy = WORLD_H * 0.5 + (cy - viewH * 0.5 - drawPanY) / scale;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    drawZoom = Math.max(DRAW_MIN_ZOOM, Math.min(DRAW_MAX_ZOOM, drawZoom * factor));
    const newScale = baseScale * drawZoom;
    drawPanX = cx - viewW * 0.5 - (wx - WORLD_W * 0.5) * newScale;
    drawPanY = cy - viewH * 0.5 - (wy - WORLD_H * 0.5) * newScale;
    clampDrawPan();
    if (drawZoom <= DRAW_MIN_ZOOM + 0.001 && drawInteractionMode === 'pan') {
      drawInteractionMode = 'draw';
      clearSinglePanState();
      if (drawCanvas) drawCanvas.classList.remove('is-pan-mode');
    }
    updateZoomPillUI();
    renderDrawCanvas();
  }, { passive: false });
  
  if (undoTrackBtn) {
    undoTrackBtn.addEventListener('click', () => {
      if (drawUndoStack.length === 0) return;
      cancelClearConfirm();
      rawDrawPoints = drawUndoStack.pop();
      isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
      setActivePreset(null);
      saveDrawDraft();
      showBannerError(drawError, '');
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus();
    });
  }
  
  clearTrackConfirm = createInlineConfirm({
    button: clearTrackBtn,
    armedClass: 'btn-confirm-danger',
    armedText: 'Potvrdit?',
    getDefaultText: () => 'Vymazat',
    getDefaultAriaLabel: () => null,
    getArmedAriaLabel: () => 'Potvrdit vymazání tratě',
    getArmAnnouncement: () => 'Potvrď vymazání tratě dalším stiskem, nebo zruš klávesou Escape.',
    getCancelAnnouncement: () => 'Vymazání tratě zrušeno.',
    canArm: () => rawDrawPoints.length > 0,
    onConfirm: () => {
      pushDrawUndo(rawDrawPoints);
      rawDrawPoints = [];
      drawBackdropSuppressed = true;
      isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
      setActivePreset(null);
      clearDrawDraft();
      showBannerError(drawError, '');
      refreshDrawValidationAndUI();
      updateDrawKeyboardStatus('Trať vymazána');
    }
  });
  
  $('cancelDrawBtn').addEventListener('click', () => {
    cancelClearConfirm();
    showScreen('lobby', openDrawBtn);
  });
  
  saveTrackBtn.addEventListener('click', () => {
    drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, false);
    syncDrawControls();
    if (!drawValidation.ok) {
      return showBannerError(drawError, drawValidation.reason || 'Nejprve nakresli platnou trať nebo vyber některý z F1 okruhů.');
    }
    if (!host.getWs() || host.getWs().readyState !== WebSocket.OPEN) {
      recoverConnectionIfNeeded();
      return showBannerError(drawError, 'Spojení se serverem se obnovuje, zkus trať uložit za okamžik.');
    }
    host.setPendingTrackSave(true);
    sendMsg({ type: 'draw', raw: rawDrawPoints });
  });
  
  function renderDrawCanvas() {
    const ctx = drawCanvas.getContext('2d');
    const { viewW, viewH, scale } = getDrawViewportMetrics();
    const dpr = drawCanvas.width / Math.max(1, viewW);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  
    // Background turf
    ctx.fillStyle = '#163a1e';
    ctx.fillRect(0, 0, viewW, viewH);
  
    // Apply world-to-viewport zoom & pan transform
    ctx.translate(viewW * 0.5 + drawPanX, viewH * 0.5 + drawPanY);
    ctx.scale(scale, scale);
    ctx.translate(-WORLD_W * 0.5, -WORLD_H * 0.5);
  
    // World playable bounds
    ctx.fillStyle = '#183f22';
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = Math.max(2, 2 / scale);
    ctx.strokeRect(ROAD_HALF, ROAD_HALF, WORLD_W - ROAD_HALF * 2, WORLD_H - ROAD_HALF * 2);
  
    if (rawDrawPoints.length === 0 && bakedWorldCanvas && !drawBackdropSuppressed) {
      ctx.drawImage(bakedWorldCanvas, 0, 0, WORLD_W, WORLD_H);
    }
  
    if (rawDrawPoints.length > 0) {
      if (rawDrawPoints.length > 1) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#262d38';
        ctx.lineWidth = ROAD_HALF * 2;
        ctx.beginPath();
        ctx.moveTo(rawDrawPoints[0].x, rawDrawPoints[0].y);
        for (let i = 1; i < rawDrawPoints.length; i++) ctx.lineTo(rawDrawPoints[i].x, rawDrawPoints[i].y);
        if (!isDrawingTrack && rawDrawPoints.length > 3) ctx.closePath();
        ctx.stroke();
  
        // Centerline (amber-red if short completed track, golden yellow otherwise)
        const shortOnly = !isDrawingTrack && drawValidation.tooShort && !drawValidation.crossesSelf && !drawValidation.tooClose;
        ctx.strokeStyle = shortOnly ? '#f87171' : '#eab308';
        ctx.lineWidth = Math.max(4, 3.2 / scale);
        ctx.setLineDash([16, 12]);
        ctx.stroke();
        ctx.setLineDash([]);
  
        // Highlight crossing / overlapping segments in vivid red
        if (!isDrawingTrack && drawValidation.smoothCenter && drawValidation.badSmoothSegs) {
          const pts = drawValidation.smoothCenter;
          const bad = drawValidation.badSmoothSegs;
          const N = pts.length;
          ctx.beginPath();
          let hasBad = false;
          for (let i = 0; i < N; i++) {
            if (bad[i] > 0) {
              const p1 = pts[i], p2 = pts[(i + 1) % N];
              ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
              hasBad = true;
            }
          }
          if (hasBad) {
            ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
            ctx.lineWidth = ROAD_HALF * 2;
            ctx.stroke();
            ctx.strokeStyle = '#f87171';
            ctx.lineWidth = Math.max(8, 6 / scale);
            ctx.stroke();
          }
        } else if (isDrawingTrack && drawValidation.badRawSegs) {
          const bad = drawValidation.badRawSegs;
          ctx.beginPath();
          let hasBad = false;
          for (let i = 0; i < bad.length; i++) {
            if (bad[i] > 0) {
              const p1 = rawDrawPoints[i], p2 = rawDrawPoints[i + 1];
              ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
              hasBad = true;
            }
          }
          if (hasBad) {
            ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
            ctx.lineWidth = ROAD_HALF * 2;
            ctx.stroke();
            ctx.strokeStyle = '#f87171';
            ctx.lineWidth = Math.max(8, 6 / scale);
            ctx.stroke();
          }
        }
        ctx.restore();
      }
  
      // Start dot & loop-closure snap ring
      const p0 = rawDrawPoints[0];
      const pulse = host.getPrefersReducedMotion() ? 0.5 : (Math.sin(performance.now() * 0.005) + 1) * 0.5;
      if (isDrawingTrack) {
        const snapReady = Boolean(drawValidation.nearStart);
        ctx.save();
        ctx.beginPath();
        ctx.arc(p0.x, p0.y, DRAW_SNAP_RADIUS, 0, TAU);
        ctx.fillStyle = snapReady ? 'rgba(34, 197, 94, 0.24)' : 'rgba(248, 113, 113, 0.12)';
        ctx.fill();
        ctx.strokeStyle = snapReady ? '#22c55e' : `rgba(248, 113, 113, ${0.55 + pulse * 0.35})`;
        ctx.lineWidth = Math.max(4, 3 / scale);
        ctx.setLineDash([12, 8]);
        ctx.stroke();
        ctx.restore();
      } else {
        const ringR = 24 + pulse * 14;
        ctx.save();
        ctx.beginPath();
        ctx.arc(p0.x, p0.y, ringR, 0, TAU);
        ctx.strokeStyle = `rgba(248, 113, 113, ${0.85 - pulse * 0.5})`;
        ctx.lineWidth = Math.max(4, 2.5 / scale);
        ctx.stroke();
        ctx.restore();
      }
  
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(p0.x, p0.y, 13, 0, TAU);
      ctx.fill();
  
      // Numbered waypoint markers for sparse / keyboard-placed points
      if (rawDrawPoints.length > 1 && rawDrawPoints.length <= 40) {
        ctx.save();
        const markerR = Math.max(12, Math.min(18, 14 / Math.max(0.75, Math.min(1.4, scale))));
        const fontSize = Math.round(markerR * 0.95);
        ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (let i = 1; i < rawDrawPoints.length; i++) {
          const wp = rawDrawPoints[i];
          ctx.fillStyle = '#1e293b';
          ctx.strokeStyle = '#f8fafc';
          ctx.lineWidth = Math.max(2, 2.5 / Math.max(0.75, Math.min(1.5, scale)));
          ctx.beginPath();
          ctx.arc(wp.x, wp.y, markerR, 0, TAU);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(String(i), wp.x, wp.y + 0.5);
        }
        ctx.restore();
      }
    }
  
    // Keyboard cursor crosshair reticle (visible when canvas is focused or keyboard mode used)
    if (drawCanvasFocused || drawKeyboardUsed) {
      const cx = drawCursor.x, cy = drawCursor.y;
      ctx.save();
      ctx.translate(cx, cy);
      // Outer gold glow ring
      ctx.beginPath();
      ctx.arc(0, 0, 24, 0, TAU);
      ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
      ctx.fill();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = Math.max(3, 2.5 / scale);
      ctx.stroke();
      // Inner cyan ring
      ctx.beginPath();
      ctx.arc(0, 0, 11, 0, TAU);
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = Math.max(2.5, 2 / scale);
      ctx.stroke();
      // Crosshair ticks
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = Math.max(3, 2.5 / scale);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-34, 0); ctx.lineTo(-14, 0);
      ctx.moveTo(14, 0); ctx.lineTo(34, 0);
      ctx.moveTo(0, -34); ctx.lineTo(0, -14);
      ctx.moveTo(0, 14); ctx.lineTo(0, 34);
      ctx.stroke();
      // Center precision dot
      ctx.beginPath();
      ctx.arc(0, 0, 3.5, 0, TAU);
      ctx.fillStyle = '#fbbf24';
      ctx.fill();
      ctx.restore();
    }
  
    ctx.restore();
  }
  

  function applyLobbyPreset(presetKey, labelText) {
    if (!host.getIsHost()) return;
    const pts = buildPresetPoints(presetKey);
    rawDrawPoints = pts;
    saveDrawDraft();
    showBannerError(lobbyError, '');
    sendMsg({ type: 'draw', raw: pts });
    showLobbyInfo(`Okruh ${labelText} načten.`);
    activateLobbyTab('race');
  }

  function openDrawScreen() {
    showBannerError(drawError, '');
    const ls = host.getLobbyState();
    $('drawDimsLabel').textContent = `${ls.mapSize === 'large' ? 'Velká mapa' : 'Standardní mapa'}`;
    resetDrawZoom(false);
    setDrawInteractionMode('draw', false);
    restoreDrawDraftIfNeeded();
    showScreen('draw');
  }

  function onEnterDrawScreen() {
    clampDrawCursor();
    resizeDrawCanvas();
    refreshDrawValidationAndUI();
    updateDrawKeyboardStatus();
    startDrawPulseLoop();
  }

  function onLeaveDrawScreen() {
    drawCanvasFocused = false;
    stopDrawPulseLoop();
    cancelClearConfirm();
    resetDrawTransientGestures();
    clearSinglePanState();
  }

  function resetForMapSizeChange() {
    rawDrawPoints = [];
    drawUndoStack = [];
    drawBackdropSuppressed = false;
    setActivePreset(null);
    clearDrawDraft();
  }

  function onTrackSaved() {
    clearDrawDraft();
    drawBackdropSuppressed = false;
  }

  function onWorldSizeChanged(hasTrack) {
    drawCursor = { x: Math.round(WORLD_W * 0.5), y: Math.round(WORLD_H * 0.5) };
    clampDrawCursor();
    if (!hasTrack) {
      rawDrawPoints = [];
      drawUndoStack = [];
      drawBackdropSuppressed = false;
      cancelClearConfirm();
      setDrawInteractionMode('draw');
      resetDrawZoom(false);
      setActivePreset(null);
      clearDrawDraft();
    }
    updateDrawKeyboardStatus(`Svět změněn na ${WORLD_W} × ${WORLD_H}`);
    if (screens.draw.classList.contains('active')) {
      resizeDrawCanvas();
      refreshDrawValidationAndUI();
    }
  }

  function hasActiveDrawing() {
    return rawDrawPoints.length > 0 || isDrawingTrack;
  }

  return {
    openDrawScreen,
    onEnterDrawScreen,
    onLeaveDrawScreen,
    applyLobbyPreset,
    resetForMapSizeChange,
    onWorldSizeChanged,
    onTrackSaved,
    hasActiveDrawing,
    renderDrawCanvas,
    clearDrawDraft,
    resizeDrawCanvas,
    setWorldSize: (w, h) => { WORLD_W = w; WORLD_H = h; }
  };
}
