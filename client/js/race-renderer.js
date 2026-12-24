// Lazy-loaded Race Renderer, Controls, HUD, Leaderboard, Particles & Weather module
const TAU = Math.PI * 2;
const ROAD_HALF = 58;
const RENDER_DELAY_MS = 100;
const PARTICLE_MAX = 400;
const CAM_SHAKE_MAX_PX = 10, CAM_TRAUMA_DECAY = 2.6;

export function initRaceRenderer(host) {
  const $ = host.$;
  const mkEl = host.mkEl;
  const mkColorDot = host.mkColorDot;
  const screens = host.screens;
  const IMG_ASSETS = host.IMG_ASSETS;
  const CAR_MODEL_BY_ID = host.CAR_MODEL_BY_ID;
  const renderCars = host.renderCars;
  const snapAt = host.snapAt;
  const sendMsg = host.sendMsg;
  const announceStatus = host.announceStatus;
  const formatRaceTime = host.formatRaceTime;
  const normalizeAngle = host.normalizeAngle;
  const lerpAngle = host.lerpAngle;
  const shadeHexColor = host.shadeHexColor;
  const ensureAudio = host.ensureAudio;
  const playTone = host.playTone;
  const updateEngineSound = host.updateEngineSound;
  const updateRainSound = host.updateRainSound;
  const processLapFeedback = host.processLapFeedback;
  const detectKerbContact = host.detectKerbContact;
  const triggerTactileFeedback = host.triggerTactileFeedback;
  const Haptics = host.Haptics;
  const computeCameraShake = host.computeCameraShake;
  const closeRaceMenu = host.closeRaceMenu;
  const tactileRimState = host.tactileRimState;
  const tactileRimCache = host.tactileRimCache;
  const MODE_NAMES = host.MODE_NAMES;
  const SPEED_NAMES = host.SPEED_NAMES;
  const WEATHER_NAMES = host.WEATHER_NAMES;
  const raceCanvas = $('raceCanvas'), minimapCanvas = $('minimapCanvas'), countdownBanner = $('countdownBanner');
  const steeringZone = $('steeringZone'), steeringWheel = $('steeringWheel'), wheelRotor = $('wheelRotor'), wheelThumbNub = $('wheelThumbNub'), wheelModeCue = $('wheelModeCue'), gasPedal = $('gasPedal');
  const hudPos = $('hudPos'), hudLap = $('hudLap'), hudLapTime = $('hudLapTime');
  const hudSpeed = $('hudSpeed'), hudSpeedFill = $('hudSpeedFill'), hudOffLap = $('hudOffLap'), hudOffWarn = $('hudOffWarn'), hudExplodedWarn = $('hudExplodedWarn'), hudWrongWay = $('hudWrongWay');
  const leaderboardEl = $('leaderboard'), startLightsEl = $('startLights'), startLightsLabel = $('startLightsLabel');
  const raceQuickMenu = $('raceQuickMenu');
  let WORLD_W = host.getWorldW();
  let WORLD_H = host.getWorldH();
  let offTrackNearest = null;
  const offTrackNearestBuf = { x: 0, y: 0, dist: 0 };
  const camShakeOut = { x: 0, y: 0 };
  let offTrackVignetteCache = null, offTrackVignetteAlpha = 0;
  const arrowPosOut = { ax: 0, ay: 0, labelX: 0, labelY: 0, flipped: false };
  let wasMyCarOff = false, wasMyCarSlip = false, wasMyCarKerb = false;

  const PARTICLE_ALPHA_BUCKETS = 8;
  const PARTICLE_ALPHA_VALUES = Float32Array.from({ length: PARTICLE_ALPHA_BUCKETS }, (_, i) => (i + 0.5) / PARTICLE_ALPHA_BUCKETS);
  const particleColorIds = new Map();
  const particleColorStyles = [];
  let particleBucketHead = new Int16Array(8 * PARTICLE_ALPHA_BUCKETS).fill(-1);
  const particleNext = new Int16Array(PARTICLE_MAX);
  const particleActiveBuckets = new Int16Array(PARTICLE_MAX);
  function getParticleColorId(color) {
    let id = particleColorIds.get(color);
    if (id !== undefined) return id;
    id = particleColorStyles.length;
    particleColorIds.set(color, id);
    particleColorStyles.push(`rgb(${color})`);
    const needed = (id + 1) * PARTICLE_ALPHA_BUCKETS;
    if (needed > particleBucketHead.length) {
      const nextHead = new Int16Array(Math.max(needed, particleBucketHead.length * 2));
      nextHead.fill(-1);
      nextHead.set(particleBucketHead);
      particleBucketHead = nextHead;
    }
    return id;
  }
  for (const c of ['200,225,255', '120,95,65', '148,163,184', '251,146,60', '239,68,68', '100,116,139', '254,240,138']) {
    getParticleColorId(c);
  }
  const particlePool = Array.from({ length: PARTICLE_MAX }, () => ({ x: 0, y: 0, vx: 0, vy: 0, r: 0, alpha: 0, life: 0, maxLife: 1, color: '', colorId: 0, grow: 14 }));
  let particleCount = 0;

  let lastFrameTime = performance.now(), skidFrameCounter = 0;
  let renderRafId = null, inputTimerId = null;
  let lastFrameFps = 0, debugLastUpdate = 0;
  const rainDrops = Array.from({ length: 140 }, () => ({ x: Math.random() * 1200, y: Math.random() * 900, len: 16 + Math.random() * 14, speed: 650 + Math.random() * 250 }));
  const fogClouds = Array.from({ length: 18 }, () => ({ x: Math.random() * WORLD_W, y: Math.random() * WORLD_H, r: 180 + Math.random() * 220, vx: 8 + Math.random() * 10, vy: -3 + Math.random() * 6, alpha: 0.14 + Math.random() * 0.14 }));
  
  const STEERING_DEADZONE_PX = 10, STEERING_DEADZONE_SQ = STEERING_DEADZONE_PX * STEERING_DEADZONE_PX, STEERING_NUB_MAX_SVG = 42;
  let steeringHeading = 0, gasPressed = false, gasButtonKeyHeld = false, steeringPointerId = null;
  let steeringOriginX = null, steeringOriginY = null;
  let cachedWheelSize = 140;
  let lastSentHeading = null, lastSentGas = null, lastInputSentAt = 0;
  const gasPointerIds = new Set(), keysDown = { left: false, right: false, up: false };

  function spawnExplosionBurst(x, y) {
    if (host.getPrefersReducedMotion()) return;
    for (let k = 0; k < 24; k++) {
      const a = Math.random() * TAU, sp = 35 + Math.random() * 130;
      spawnParticle(x, y, Math.cos(a) * sp, Math.sin(a) * sp, 5 + Math.random() * 7, 0.9, k % 2 === 0 ? '251,146,60' : '239,68,68', 0.6, 22);
    }
    for (let k = 0; k < 12; k++) {
      const a = Math.random() * TAU, sp = 10 + Math.random() * 45;
      spawnParticle(x, y, Math.cos(a) * sp, Math.sin(a) * sp, 8 + Math.random() * 8, 0.55, '100,116,139', 0.9, 18);
    }
  }
  function spawnSparkBurst(x, y) {
    if (host.getPrefersReducedMotion()) return;
    for (let k = 0; k < 10; k++) {
      const a = Math.random() * TAU, sp = 60 + Math.random() * 120;
      spawnParticle(x, y, Math.cos(a) * sp, Math.sin(a) * sp, 2.2 + Math.random() * 2, 0.95, '254,240,138', 0.25, -4);
    }
  }
  

  function updateWheelVisual() { wheelRotor.setAttribute('transform', `rotate(${(steeringHeading * 180) / Math.PI} 80 80)`); }
  function setThumbNubOffset(nx, ny) {
    if (wheelThumbNub) wheelThumbNub.setAttribute('transform', `translate(${nx.toFixed(2)} ${ny.toFixed(2)})`);
  }
  function getActiveViewportSize() {
    const vv = window.visualViewport;
    const width = (vv && Number.isFinite(vv.width) && vv.width > 0) ? vv.width : window.innerWidth;
    const height = (vv && Number.isFinite(vv.height) && vv.height > 0) ? vv.height : window.innerHeight;
    return { width, height };
  }
  function positionFloatingWheel(cx, cy) {
    const wheelRect = steeringWheel.getBoundingClientRect();
    if (wheelRect.width > 0) cachedWheelSize = wheelRect.width;
    const wheelSize = cachedWheelSize > 0 ? cachedWheelSize : 140;
    const half = wheelSize / 2, margin = 8;
    const { width: viewW, height: viewH } = getActiveViewportSize();
    const maxX = Math.max(half + margin, viewW - half - margin);
    const maxY = Math.max(half + margin, viewH - half - margin);
    const clampedX = Math.min(maxX, Math.max(half + margin, cx));
    const clampedY = Math.min(maxY, Math.max(half + margin, cy));
    const leftPx = Number((clampedX - half).toFixed(1));
    const topPx = Number((clampedY - half).toFixed(1));
    steeringWheel.style.left = `${leftPx.toFixed(1)}px`;
    steeringWheel.style.right = 'auto';
    steeringWheel.style.top = `${topPx.toFixed(1)}px`;
    steeringWheel.style.bottom = 'auto';
    if (typeof wheelModeCue !== 'undefined' && wheelModeCue) {
      const cueTop = Math.max(8, clampedY - half - 30);
      const cueCenterX = Math.min(viewW - 96, Math.max(96, clampedX));
      wheelModeCue.style.left = `${cueCenterX.toFixed(1)}px`;
      wheelModeCue.style.right = 'auto';
      wheelModeCue.style.top = `${cueTop.toFixed(1)}px`;
      wheelModeCue.style.bottom = 'auto';
      wheelModeCue.style.transform = 'translateX(-50%)';
    }
    return { x: leftPx + half, y: topPx + half };
  }
  function resetSteeringInput() {
    const activePointerId = steeringPointerId;
    steeringPointerId = null;
    steeringOriginX = null;
    steeringOriginY = null;
    steeringWheel.classList.remove('held');
    steeringWheel.style.left = '';
    steeringWheel.style.right = '';
    steeringWheel.style.top = '';
    steeringWheel.style.bottom = '';
    if (typeof wheelModeCue !== 'undefined' && wheelModeCue) {
      wheelModeCue.style.left = '';
      wheelModeCue.style.right = '';
      wheelModeCue.style.top = '';
      wheelModeCue.style.bottom = '';
      wheelModeCue.style.transform = '';
    }
    setThumbNubOffset(0, 0);
    if (activePointerId !== null && typeof steeringZone.releasePointerCapture === 'function') {
      try {
        if (typeof steeringZone.hasPointerCapture !== 'function' || steeringZone.hasPointerCapture(activePointerId)) {
          steeringZone.releasePointerCapture(activePointerId);
        }
      } catch {}
    }
    if (typeof updateGasVisual === 'function') updateGasVisual();
  }
  function updateSteeringFromClientPoint(cx, cy) {
    if (steeringOriginX === null || steeringOriginY === null) return;
    const dx = cx - steeringOriginX, dy = cy - steeringOriginY;
    const distSq = dx * dx + dy * dy;
    if (distSq <= STEERING_DEADZONE_SQ) {
      setThumbNubOffset(0, 0);
      return;
    }
    const dist = Math.sqrt(distSq);
    steeringHeading = Math.atan2(dy, dx);
    updateWheelVisual();
    const wheelSize = cachedWheelSize > 0 ? cachedWheelSize : 140;
    const svgScale = 160 / wheelSize;
    const maxClientDist = STEERING_NUB_MAX_SVG / svgScale;
    const clampedDist = Math.min(dist, maxClientDist);
    setThumbNubOffset((dx / dist) * clampedDist * svgScale, (dy / dist) * clampedDist * svgScale);
  }
  steeringZone.addEventListener('pointerdown', (e) => {
    if (steeringPointerId !== null) return;
    ensureAudio();
    e.preventDefault();
    steeringPointerId = e.pointerId;
    steeringWheel.classList.add('held');
    const origin = positionFloatingWheel(e.clientX, e.clientY);
    steeringOriginX = origin.x;
    steeringOriginY = origin.y;
    setThumbNubOffset(0, 0);
    try { steeringZone.setPointerCapture(e.pointerId); } catch {}
    updateGasVisual();
  });
  const endSteering = (e) => { if (e.pointerId === steeringPointerId) resetSteeringInput(); };
  steeringZone.addEventListener('pointerup', endSteering);
  steeringZone.addEventListener('pointercancel', endSteering);
  steeringZone.addEventListener('lostpointercapture', (e) => {
    if (steeringPointerId !== null && (e.pointerId === undefined || e.pointerId === steeringPointerId)) {
      resetSteeringInput();
    }
  });
  window.addEventListener('pointermove', (e) => { if (e.pointerId === steeringPointerId) { e.preventDefault(); updateSteeringFromClientPoint(e.clientX, e.clientY); } });
  window.addEventListener('pointerup', endSteering);
  window.addEventListener('pointercancel', endSteering);
  
  function isRaceInputActive() {
    return Boolean(
      screens.race &&
      screens.race.classList.contains('active') &&
      host.getServerState() &&
      (host.getServerState().phase === 'countdown' || host.getServerState().phase === 'race')
    );
  }
  function updateGasVisual() {
    const raceActive = isRaceInputActive();
    const pedalHeld = gasPointerIds.size > 0 || gasButtonKeyHeld;
    const mode = typeof host.getControlMode() === 'string'
      ? ((host.getControlMode() === 'auto_gas' || host.getControlMode() === 'one_thumb') ? host.getControlMode() : 'manual')
      : (host.getControlMode() === 'auto_gas' ? 'auto_gas' : 'manual');
    if (mode === 'one_thumb') {
      const steeringHeld = typeof steeringPointerId !== 'undefined' && steeringPointerId !== null;
      gasPressed = raceActive && (steeringHeld || keysDown.up);
      gasPedal.classList.toggle('coast-mode', false);
      gasPedal.classList.toggle('coasting', false);
      gasPedal.classList.toggle('pressed', false);
      if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
        steeringWheel.classList.toggle('throttle-active', gasPressed);
        steeringWheel.classList.toggle('coast-idle', !gasPressed);
      }
      if (typeof wheelModeCue !== 'undefined' && wheelModeCue) {
        if (wheelModeCue.classList) wheelModeCue.classList.toggle('throttle-active', gasPressed);
        const cueText = gasPressed ? 'PLYN · PUSŤ = VOLNOBĚH' : 'VOLNOBĚH · DRŽ = PLYN';
        if (wheelModeCue.textContent !== cueText) wheelModeCue.textContent = cueText;
      }
    } else {
      if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
        steeringWheel.classList.toggle('throttle-active', false);
        steeringWheel.classList.toggle('coast-idle', false);
      }
      if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.classList) {
        wheelModeCue.classList.toggle('throttle-active', false);
      }
      if (mode === 'auto_gas') {
        const coastActive = raceActive && pedalHeld;
        gasPressed = raceActive && !pedalHeld;
        gasPedal.classList.toggle('coast-mode', true);
        gasPedal.classList.toggle('coasting', coastActive);
        gasPedal.classList.toggle('pressed', false);
        if (gasPedal.textContent !== 'UBRAT') gasPedal.textContent = 'UBRAT';
        gasPedal.setAttribute('aria-label', coastActive ? 'Ubrat plyn — volnoběh aktivní' : 'Ubrat plyn (volnoběh při podržení)');
        gasPedal.setAttribute('aria-pressed', String(coastActive));
      } else {
        gasPressed = pedalHeld || keysDown.up;
        gasPedal.classList.toggle('coast-mode', false);
        gasPedal.classList.toggle('coasting', false);
        gasPedal.classList.toggle('pressed', gasPressed);
        if (gasPedal.textContent !== 'PLYN') gasPedal.textContent = 'PLYN';
        gasPedal.setAttribute('aria-label', 'Plyn');
        gasPedal.setAttribute('aria-pressed', String(gasPressed));
      }
    }
  }
  function clearDrivingInputs() {
    keysDown.left = false;
    keysDown.right = false;
    keysDown.up = false;
    gasButtonKeyHeld = false;
    if (gasPointerIds.size > 0 && typeof gasPedal.releasePointerCapture === 'function') {
      for (const pointerId of Array.from(gasPointerIds)) {
        try {
          if (typeof gasPedal.hasPointerCapture !== 'function' || gasPedal.hasPointerCapture(pointerId)) {
            gasPedal.releasePointerCapture(pointerId);
          }
        } catch {}
      }
    }
    gasPointerIds.clear();
    resetSteeringInput();
    updateGasVisual();
  }
  function isTextInputFocused(target) {
    const el = target || document.activeElement;
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
  }
  function isInteractiveControl(target) {
    return target instanceof Element && Boolean(target.closest('button, a[href], input, select, textarea, [contenteditable="true"], [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"]'));
  }
  function isSingleCharacterDrivingKey(e) {
    return e.code === 'Space' || e.key === ' ' ||
      e.code === 'KeyW' || e.key === 'w' || e.key === 'W' ||
      e.code === 'KeyA' || e.key === 'a' || e.key === 'A' ||
      e.code === 'KeyD' || e.key === 'd' || e.key === 'D';
  }
  function getDrivingAction(e) {
    if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') return 'left';
    if (e.code === 'ArrowRight' || e.key === 'ArrowRight') return 'right';
    if (e.code === 'ArrowUp' || e.key === 'ArrowUp') return 'up';
    if (host.getWasdShortcutsEnabled()) {
      if (e.code === 'KeyA' || e.key === 'a' || e.key === 'A') return 'left';
      if (e.code === 'KeyD' || e.key === 'd' || e.key === 'D') return 'right';
      if (e.code === 'KeyW' || e.key === 'w' || e.key === 'W' || e.code === 'Space' || e.key === ' ') return 'up';
    }
    return null;
  }
  gasPedal.addEventListener('pointerdown', (e) => {
    ensureAudio(); e.preventDefault(); e.stopPropagation(); gasPointerIds.add(e.pointerId);
    try { gasPedal.setPointerCapture(e.pointerId); } catch {}
    updateGasVisual();
  });
  const endGas = (e) => { if (gasPointerIds.delete(e.pointerId)) updateGasVisual(); };
  gasPedal.addEventListener('pointerup', (e) => { e.stopPropagation(); endGas(e); });
  gasPedal.addEventListener('pointercancel', (e) => { e.stopPropagation(); endGas(e); });
  gasPedal.addEventListener('lostpointercapture', (e) => {
    if (e.pointerId !== undefined && e.pointerId !== null) {
      if (gasPointerIds.delete(e.pointerId)) updateGasVisual();
    } else if (gasPointerIds.size > 0) {
      gasPointerIds.clear();
      updateGasVisual();
    }
  });
  window.addEventListener('pointerup', endGas);
  window.addEventListener('pointercancel', endGas);
  gasPedal.addEventListener('keydown', (e) => {
    if (!screens.race.classList.contains('active')) return;
    if (e.key === 'Enter' || e.code === 'Space' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      ensureAudio();
      gasButtonKeyHeld = true;
      updateGasVisual();
    }
  });
  gasPedal.addEventListener('keyup', (e) => {
    if (e.key === 'Enter' || e.code === 'Space' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      gasButtonKeyHeld = false;
      updateGasVisual();
    }
  });
  gasPedal.addEventListener('blur', () => {
    if (gasButtonKeyHeld) {
      gasButtonKeyHeld = false;
      updateGasVisual();
    }
  });
  
  window.addEventListener('keydown', (e) => {
    if (!screens.race.classList.contains('active')) return;
    if (e.key === 'Escape' && host.getRaceMenuOpen()) {
      e.preventDefault();
      closeRaceMenu(true);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTextInputFocused(e.target) || isTextInputFocused(document.activeElement)) return;
    if ((isInteractiveControl(e.target) || isInteractiveControl(document.activeElement)) && isSingleCharacterDrivingKey(e)) return;
    const action = getDrivingAction(e);
    if (!action) return;
    e.preventDefault();
    if (action === 'left') keysDown.left = true;
    else if (action === 'right') keysDown.right = true;
    else if (action === 'up') { ensureAudio(); keysDown.up = true; updateGasVisual(); }
  });
  window.addEventListener('keyup', (e) => {
    const action = getDrivingAction(e);
    if (!action) return;
    const interactiveSingleChar = (isInteractiveControl(e.target) || isInteractiveControl(document.activeElement)) && isSingleCharacterDrivingKey(e);
    if (screens.race.classList.contains('active') && !isTextInputFocused(e.target) && !isTextInputFocused(document.activeElement) && !interactiveSingleChar) {
      e.preventDefault();
    }
    if (action === 'left' && keysDown.left) keysDown.left = false;
    else if (action === 'right' && keysDown.right) keysDown.right = false;
    else if (action === 'up' && keysDown.up) { keysDown.up = false; updateGasVisual(); }
  });
  window.addEventListener('blur', clearDrivingInputs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearDrivingInputs();
      handleAudioLifecycle(true);
      Haptics.stop();
    } else {
      handleAudioLifecycle(false);
      recoverConnectionIfNeeded();
      refreshJoinLobbyStatusIfActive();
    }
    syncClientLoops();
  });
  window.addEventListener('pagehide', () => {
    clearDrivingInputs();
    handleAudioLifecycle(true);
    Haptics.stop();
  });
  
  function sendInputTick() {
    if (!screens.race.classList.contains('active') || !host.getServerState() || (host.getServerState().phase !== 'countdown' && host.getServerState().phase !== 'race')) return;
    const ws = host.getWs();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    const changed = lastSentHeading === null || Math.abs(steeringHeading - lastSentHeading) > 0.008 || gasPressed !== lastSentGas;
    if (changed || now - lastInputSentAt > 250) {
      lastSentHeading = steeringHeading; lastSentGas = gasPressed; lastInputSentAt = now;
      sendMsg({ type: 'input', heading: steeringHeading, gas: gasPressed });
    }
  }
  
  function startRenderLoop() {
    if (renderRafId !== null) return;
    lastFrameTime = performance.now();
    lastFrameFps = 0;
    renderRafId = requestAnimationFrame(renderLoop);
  }
  
  function stopRenderLoop() {
    if (renderRafId !== null) {
      cancelAnimationFrame(renderRafId);
      renderRafId = null;
    }
  }
  
  function startInputLoop() {
    if (inputTimerId !== null) return;
    lastSentHeading = null;
    lastSentGas = null;
    lastInputSentAt = 0;
    sendInputTick();
    inputTimerId = setInterval(sendInputTick, 1000 / 30);
  }
  
  function stopInputLoop() {
    if (inputTimerId !== null) {
      clearInterval(inputTimerId);
      inputTimerId = null;
    }
  }

  const leaderboardRowPool = [];
  let leaderboardActiveCount = 0;
  const leaderboardSortBuf = [];
  let leaderboardListEl = null;
  
  function ensureLeaderboardList() {
    if (!leaderboardEl) return null;
    if (!leaderboardListEl || leaderboardListEl.parentNode !== leaderboardEl) {
      leaderboardListEl = leaderboardEl.querySelector('ol.lb-list');
      if (!leaderboardListEl) {
        leaderboardListEl = mkEl('ol', 'lb-list');
        leaderboardListEl.setAttribute('role', 'list');
        leaderboardEl.replaceChildren(leaderboardListEl);
      }
    }
    return leaderboardListEl;
  }
  
  function resetLeaderboard() {
    if (leaderboardEl) {
      const lbList = ensureLeaderboardList();
      if (lbList && lbList.childNodes.length > 0) lbList.replaceChildren();
    }
    leaderboardActiveCount = 0;
    leaderboardRowPool.length = 0;
  }
  
  function updateLeaderboard() {
    if (!leaderboardEl || !host.getServerState() || !host.getServerState().cars) return;
    const lbList = ensureLeaderboardList();
    if (!lbList) return;
    const cars = host.getServerState().cars;
    leaderboardSortBuf.length = cars.length;
    for (let i = 0; i < cars.length; i++) leaderboardSortBuf[i] = cars[i];
    leaderboardSortBuf.sort((a, b) => (a.rank || 99) - (b.rank || 99));
  
    const count = leaderboardSortBuf.length;
    while (leaderboardRowPool.length < count) {
      const row = mkEl('li', 'lb-row');
      const dot = mkColorDot('lb-dot', '');
      const label = mkEl('span', '', '');
      row.append(dot, label);
      leaderboardRowPool.push({ row, dot, label, text: '', color: '', isMe: false });
    }
  
    if (count > leaderboardActiveCount) {
      for (let i = leaderboardActiveCount; i < count; i++) {
        lbList.appendChild(leaderboardRowPool[i].row);
      }
    } else if (count < leaderboardActiveCount) {
      for (let i = leaderboardActiveCount - 1; i >= count; i--) {
        leaderboardRowPool[i].row.remove();
      }
    }
    leaderboardActiveCount = count;
  
    for (let i = 0; i < count; i++) {
      const car = leaderboardSortBuf[i];
      const entry = leaderboardRowPool[i];
      const status = car.finished ? 'DOJEL' : car.eliminated ? 'VYŘAZEN' : car.exploded ? 'VYBOUCHL' : 'K' + Math.min(3, car.lap || 1);
      const lbText = `${car.rank || '?'}. ${car.name}${car.id === host.getMyId() ? ' (ty)' : ''} · ${status}`;
      const color = car.color || '#fff';
      const isMe = car.id === host.getMyId();
      if (entry.text !== lbText) {
        entry.label.textContent = lbText;
        entry.text = lbText;
      }
      if (entry.color !== color) {
        entry.dot.style.backgroundColor = color;
        entry.color = color;
      }
      if (entry.isMe !== isMe) {
        entry.row.style.fontWeight = isMe ? '900' : '';
        entry.isMe = isMe;
      }
    }
  }
  
  let lastHudUpdate = 0, lastStartLightsOn = 0, lastCountdownNum = null;
  function updateHUD() {
    if (!host.getServerState() || !host.getServerState().cars) return;
    const hudNow = performance.now();
    if (hudNow - lastHudUpdate < 100) return;
    lastHudUpdate = hudNow;
    const cars = host.getServerState().cars, myCar = cars.find(c => c.id === host.getMyId()) || cars[0];
    if (!myCar) return;
  
    hudPos.textContent = cars.length === 1 ? 'Sólo' : `P${myCar.rank}/${cars.length}`;
    const lapsTarget = host.getRaceMeta().lapsTarget || 3;
    hudLap.textContent = `Kolo ${Math.min(lapsTarget, myCar.lap)}/${lapsTarget}`;
    const showWrongWay = Boolean(myCar.wrongWay && host.getServerState().phase === 'race' && !myCar.finished && !myCar.exploded && !myCar.eliminated);
    hudWrongWay.style.display = showWrongWay ? 'block' : 'none';
    announceStatus(showWrongWay ? hudWrongWay.textContent : '', 'assertive', { key: 'hudWrongWay' });
    const hudQualEl = $('hudQual');
    const showQual = Boolean(host.getServerState().isQualifying);
    hudQualEl.style.display = showQual ? 'block' : 'none';
    announceStatus(showQual ? hudQualEl.textContent : '', 'polite', { key: 'hudQual' });
    hudLapTime.textContent = formatRaceTime(myCar.lapTime);
    hudSpeed.textContent = `${myCar.speedKmh} km/h`;
    hudSpeedFill.style.width = `${Math.min(100, Math.round((myCar.speedKmh / 200) * 100))}%`;
    const hudSlipEl = $('hudSlipBadge');
    const showSlip = Boolean(myCar.slip && !myCar.exploded && !myCar.eliminated);
    if (showSlip && !wasMyCarSlip && host.getServerState().phase === 'race' && !myCar.finished) {
      triggerTactileFeedback('slipstream', { now: hudNow });
    }
    wasMyCarSlip = showSlip;
    hudSlipEl.style.display = showSlip ? 'block' : 'none';
    announceStatus(showSlip ? hudSlipEl.textContent : '', 'polite', { key: 'hudSlipBadge' });
  
    const showOffLap = (host.getRaceMeta().mode || host.getLobbyState().mode) === 'explosion';
    hudOffLap.style.display = showOffLap ? 'block' : 'none';
    if (showOffLap) hudOffLap.textContent = `Mimo trať (výbuch): ${(myCar.offSecondsLap || 0).toFixed(1)} s`;
  
    const isOffNow = Boolean(myCar.off && !myCar.exploded && !myCar.eliminated);
    if (isOffNow && !wasMyCarOff && host.getServerState().phase === 'race' && !myCar.finished) {
      triggerTactileFeedback('offTrack', { now: hudNow });
    }
    wasMyCarOff = isOffNow;
  
    hudOffWarn.style.display = isOffNow ? 'block' : 'none';
    const nextOffWarnText = (isOffNow && offTrackNearest && offTrackNearest.dist > 80) ? `MIMO TRAŤ – ${Math.round(offTrackNearest.dist)} m` : 'MIMO TRAŤ';
    if (hudOffWarn.textContent !== nextOffWarnText) hudOffWarn.textContent = nextOffWarnText;
    announceStatus(isOffNow ? 'MIMO TRAŤ' : '', 'assertive', { key: 'hudOffWarn' });
    if (myCar.exploded || myCar.eliminated) {
      const nextExplodedText = myCar.exploded ? 'VYBOUCHL JSI — sleduješ mapu' : 'VYŘAZEN — sleduješ mapu';
      if (hudExplodedWarn.textContent !== nextExplodedText) hudExplodedWarn.textContent = nextExplodedText;
      hudExplodedWarn.style.display = 'block';
      announceStatus(nextExplodedText, 'assertive', { key: 'hudExplodedWarn' });
    } else {
      hudExplodedWarn.style.display = 'none';
      announceStatus('', 'assertive', { key: 'hudExplodedWarn' });
    }
  
    const activeWeather = host.getRaceMeta().weather || host.getLobbyState().weather || 'sunny';
    updateLeaderboard();
    updateEngineSound(myCar.speedKmh, gasPressed, host.getServerState().phase === 'race' && !myCar.finished && !myCar.exploded && !myCar.eliminated);
    updateRainSound(activeWeather, host.getServerState().phase === 'countdown' || host.getServerState().phase === 'race');
  
    if (host.getServerState().phase === 'countdown') {
      startLightsEl.style.display = 'flex';
      const lightsOn = Math.min(5, Math.floor(Math.max(0, 3.2 - (host.getServerState().countdownT || 0)) / 0.64) + 1);
      startLightsEl.querySelectorAll('.light').forEach((l, i) => l.classList.toggle('on', i < lightsOn));
      if (lightsOn !== lastStartLightsOn) {
        lastStartLightsOn = lightsOn;
        const lightsText = `Startovní světla ${lightsOn} z 5`;
        if (startLightsLabel) startLightsLabel.textContent = lightsText;
        startLightsEl.setAttribute('aria-label', lightsText);
        announceStatus(lightsText, 'polite', { key: 'startLights' });
        triggerTactileFeedback('startLight', { lightsOn, now: hudNow });
      }
      countdownBanner.style.display = 'none';
      if (countdownBanner.textContent !== '') countdownBanner.textContent = '';
      announceStatus('', 'polite', { key: 'countdownBanner' });
      const cdNum = Math.ceil(host.getServerState().countdownT);
      if (cdNum !== lastCountdownNum) { lastCountdownNum = cdNum; playTone(cdNum <= 1 ? 880 : 440, 0.18, 'sine', 0.15, 0); }
    } else if (hudNow < host.getGoBannerUntil()) {
      startLightsEl.style.display = 'none';
      if (lastStartLightsOn !== 0) {
        lastStartLightsOn = 0;
        if (startLightsLabel) startLightsLabel.textContent = '';
        startLightsEl.removeAttribute('aria-label');
      }
      announceStatus('', 'polite', { key: 'startLights' });
      countdownBanner.style.display = 'block';
      if (countdownBanner.textContent !== 'START!') countdownBanner.textContent = 'START!';
      announceStatus('START!', 'polite', { key: 'countdownBanner' });
    } else {
      startLightsEl.style.display = 'none';
      if (lastStartLightsOn !== 0) {
        lastStartLightsOn = 0;
        if (startLightsLabel) startLightsLabel.textContent = '';
        startLightsEl.removeAttribute('aria-label');
      }
      announceStatus('', 'polite', { key: 'startLights' });
      countdownBanner.style.display = 'none';
      if (countdownBanner.textContent !== '') countdownBanner.textContent = '';
      announceStatus('', 'polite', { key: 'countdownBanner' });
    }
  }
  
  // Sprite-cached 8 distinct top-down car models + dynamic steerable front wheels
  const CAR_SPRITE_W = 96, CAR_SPRITE_H = 64, CAR_SPRITE_CX = 48, CAR_SPRITE_CY = 32;
  const carSpriteCache = new Map(), labelWidthCache = new Map();
  const poly = (c, pts) => { c.beginPath(); c.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]); c.closePath(); };
  
  function paintWheel(c, x, y, w, h) {
    c.save(); c.translate(x, y);
    c.fillStyle = '#0f172a'; c.beginPath(); c.roundRect(-w / 2, -h / 2, w, h, 1.8); c.fill();
    c.strokeStyle = '#334155'; c.lineWidth = 0.8; c.stroke();
    c.restore();
  }
  
  function paintCarModelBody(c, modelId, color, weather, lightOn, exploded) {
    const lightCol = shadeHexColor(color, 55), darkCol = shadeHexColor(color, -65);
    const bg = c.createLinearGradient(0, -10, 0, 10);
    bg.addColorStop(0, darkCol); bg.addColorStop(0.3, color); bg.addColorStop(0.5, lightCol); bg.addColorStop(0.7, color); bg.addColorStop(1, darkCol);
  
    if (modelId === 'f1') {
      // Open-wheel Formula 1
      c.fillStyle = '#0f172a'; poly(c, [[-15, -8.5], [6, -8], [11, -3.5], [11, 3.5], [6, 8], [-15, 8.5]]); c.fill();
      c.strokeStyle = '#64748b'; c.lineWidth = 1.5; c.beginPath();
      for (const [x0, y0, x1, y1] of [[-11, -4, -10, -10], [-7, -4, -10, -10], [-11, 4, -10, 10], [-7, 4, -10, 10], [6, -2.5, 9.5, -9.5], [6, 2.5, 9.5, 9.5]]) { c.moveTo(x0, y0); c.lineTo(x1, y1); }
      c.stroke();
      paintWheel(c, -10.5, -10.8, 9.2, 5.4); paintWheel(c, -10.5, 10.8, 9.2, 5.4);
      c.fillStyle = bg; poly(c, [[-14, -3.2], [-6, -7.8], [2.5, -7.2], [5.5, -4], [18.5, -1.6], [19.5, 0], [18.5, 1.6], [5.5, 4], [2.5, 7.2], [-6, 7.8], [-14, 3.2]]); c.fill();
      c.fillStyle = color; poly(c, [[14.5, -11.2], [18.2, -10.2], [19.2, 0], [18.2, 10.2], [14.5, 11.2], [15.5, 0]]); c.fill();
      c.fillStyle = darkCol; c.fillRect(-17.4, -9.8, 4.2, 19.6);
      c.fillStyle = '#090d16'; c.beginPath(); c.ellipse(-1, 0, 5.2, 3, 0, 0, TAU); c.fill();
      c.fillStyle = '#f5c518'; c.beginPath(); c.arc(-1.8, 0, 2.4, 0, TAU); c.fill();
      c.strokeStyle = '#cbd5e1'; c.lineWidth = 1.2; c.beginPath(); c.moveTo(-2.5, -2.5); c.quadraticCurveTo(3.5, -2.2, 4.2, 0); c.quadraticCurveTo(3.5, 2.2, -2.5, 2.5); c.stroke();
    } else if (modelId === 'apollo') {
      // Apollo IE: extreme sculpted hypercar with sharp nose & massive wing
      paintWheel(c, -10, -10.5, 8.5, 4.2); paintWheel(c, -10, 10.5, 8.5, 4.2);
      c.fillStyle = bg;
      poly(c, [[-16, -9.5], [-6, -11], [6, -10.5], [16, -7], [20, 0], [16, 7], [6, 10.5], [-6, 11], [-16, 9.5]]); c.fill();
      c.strokeStyle = '#1e1b4b'; c.lineWidth = 1; c.stroke();
      // Central shark fin & teardrop cockpit
      c.fillStyle = '#090d16'; poly(c, [[-5, -4.5], [5, -5.2], [11, 0], [5, 5.2], [-5, 4.5]]); c.fill();
      c.strokeStyle = '#e879f9'; c.lineWidth = 1.4; c.beginPath(); c.moveTo(-16, 0); c.lineTo(-4, 0); c.stroke();
      // Huge rear wing
      c.fillStyle = '#090d16'; c.fillRect(-18.5, -11.5, 4.2, 23);
      c.strokeStyle = lightCol; c.lineWidth = 1; c.strokeRect(-18.5, -11.5, 4.2, 23);
    } else if (modelId === 'bugatti') {
      // Bugatti Chiron: wide rounded two-tone hypercar with C-line
      paintWheel(c, -10, -10.2, 8.5, 4); paintWheel(c, -10, 10.2, 8.5, 4);
      c.fillStyle = bg;
      c.beginPath(); c.roundRect(-17.5, -10.5, 36.5, 21, 9); c.fill();
      // Rear dark carbon half
      c.fillStyle = '#0f172a'; c.beginPath(); c.roundRect(-17.5, -10.2, 16, 20.4, [8, 0, 0, 8]); c.fill();
      // Windshield & center spine
      c.fillStyle = '#1e293b'; poly(c, [[-2, -6], [7, -5.5], [11, 0], [7, 5.5], [-2, 6]]); c.fill();
      c.strokeStyle = '#93c5fd'; c.lineWidth = 1.4; c.beginPath(); c.moveTo(-16, 0); c.lineTo(18, 0); c.stroke();
      // Signature full-width red rear light bar
      c.strokeStyle = '#ef4444'; c.lineWidth = 1.6; c.beginPath(); c.moveTo(-17.2, -7.5); c.lineTo(-17.2, 7.5); c.stroke();
    } else if (modelId === 'koenigsegg') {
      // Koenigsegg Jesko: low wedge + wraparound visor + top-mounted wing
      paintWheel(c, -10, -10.2, 8.4, 4); paintWheel(c, -10, 10.2, 8.4, 4);
      c.fillStyle = bg;
      poly(c, [[-17, -9.5], [-5, -10.8], [9, -9.8], [18.5, -5.5], [19.5, 0], [18.5, 5.5], [9, 9.8], [-5, 10.8], [-17, 9.5]]); c.fill();
      // Carbon center racing stripe
      c.fillStyle = '#0f172a'; c.fillRect(-16, -2.5, 34, 5);
      // Wraparound fighter-jet canopy
      c.fillStyle = '#020617'; c.beginPath(); c.ellipse(2, 0, 7.5, 5.5, 0, 0, TAU); c.fill();
      c.fillStyle = '#38bdf8'; c.beginPath(); c.ellipse(4.5, 0, 3.5, 4.2, 0, -1.2, 1.2); c.fill();
      // Swept boomerang wing
      c.fillStyle = '#090d16'; poly(c, [[-18.5, -11], [-14.5, -9], [-14.5, 9], [-18.5, 11], [-16.5, 0]]); c.fill();
    } else if (modelId === 'mercedes') {
      // Mercedes-AMG GT: long hood, rear-set cabin, cyan-silver livery
      paintWheel(c, -10, -10, 8, 3.8); paintWheel(c, -10, 10, 8, 3.8);
      c.fillStyle = bg; c.beginPath(); c.roundRect(-17.5, -9.8, 36, 19.6, 6); c.fill();
      // Long hood vents
      c.fillStyle = '#0f172a'; c.fillRect(6, -6, 6, 2.2); c.fillRect(6, 3.8, 6, 2.2);
      // Rear-set cabin
      c.fillStyle = '#090d16'; c.beginPath(); c.roundRect(-10, -6.5, 13, 13, 4); c.fill();
      // Twin AMG stripes
      c.fillStyle = '#e2e8f0'; c.fillRect(-16, -2, 34, 1.2); c.fillRect(-16, 0.8, 34, 1.2);
      c.fillStyle = '#0f172a'; c.fillRect(-17.8, -9.5, 3, 19);
    } else if (modelId === 'bmw') {
      // BMW M4 GT3: muscular coupe + M tricolor diagonal stripe + GT wing
      paintWheel(c, -10, -10.2, 8.2, 4); paintWheel(c, -10, 10.2, 8.2, 4);
      c.fillStyle = '#f1f5f9'; c.beginPath(); c.roundRect(-17.5, -10, 35.5, 20, 5); c.fill();
      // M-Sport diagonal stripes (light blue, dark blue, red)
      const stripes = [['#38bdf8', -4], ['#1d4ed8', 0], ['#e11d2e', 4]];
      for (const [col, off] of stripes) {
        c.fillStyle = col; poly(c, [[off - 2, -10], [off + 1.5, -10], [off + 8, 10], [off + 4.5, 10]]); c.fill();
      }
      c.fillStyle = '#0f172a'; c.beginPath(); c.roundRect(-8, -6.5, 13, 13, 3.5); c.fill();
      c.fillStyle = '#090d16'; c.fillRect(-18.2, -10.8, 3.4, 21.6);
    } else if (modelId === 'ferrari') {
      // Ferrari SF90: red sculpted body, black roof, engine cover
      paintWheel(c, -10, -10.2, 8.4, 4); paintWheel(c, -10, 10.2, 8.4, 4);
      c.fillStyle = bg;
      poly(c, [[-17, -9.5], [-4, -10.5], [10, -9.5], [18.5, -6], [19.2, 0], [18.5, 6], [10, 9.5], [-4, 10.5], [-17, 9.5]]); c.fill();
      // Black roof & glass engine bay
      c.fillStyle = '#090d16'; c.beginPath(); c.roundRect(-4, -5.8, 12, 11.6, 4); c.fill();
      c.fillStyle = '#1e293b'; c.fillRect(-14.5, -4, 9, 8);
      // Yellow Scuderia stripe accent on nose
      c.fillStyle = '#facc15'; c.fillRect(10, -1.6, 7.5, 3.2);
    } else {
      // Porsche 911 GT3 RS: rounded nose, wide rear hips, swan-neck wing
      paintWheel(c, -10, -10.4, 8.5, 4.2); paintWheel(c, -10, 10.4, 8.5, 4.2);
      c.fillStyle = bg;
      poly(c, [[-17, -10.5], [-6, -10.8], [6, -9.2], [16, -7.8], [19, -4], [19, 4], [16, 7.8], [6, 9.2], [-6, 10.8], [-17, 10.5]]); c.fill();
      // Black hood & roof
      c.fillStyle = '#0f172a'; c.beginPath(); c.roundRect(-7, -6, 14, 12, 5); c.fill();
      c.fillStyle = '#1e293b'; c.fillRect(8, -5.5, 8.5, 11);
      // Round Porsche headlights
      c.fillStyle = '#fef9c3'; c.beginPath(); c.arc(16.8, -6, 1.8, 0, TAU); c.arc(16.8, 6, 1.8, 0, TAU); c.fill();
      // Wide GT3 RS wing
      c.fillStyle = '#090d16'; c.fillRect(-18.5, -11.2, 3.8, 22.4);
    }
  
    // Front headlights for all non-F1 models
    if (modelId !== 'f1' && modelId !== 'porsche') {
      c.fillStyle = '#fef9c3';
      c.fillRect(16.2, -7.5, 2.4, 3); c.fillRect(16.2, 4.5, 2.4, 3);
    }
    // Rain/fog rear light
    if (lightOn && !exploded) {
      c.fillStyle = '#ff1e1e'; c.beginPath(); c.arc(-17.8, 0, 1.6, 0, TAU); c.fill();
      if (weather === 'rain' || weather === 'foggy') {
        const rg = c.createRadialGradient(-18, 0, 1, -18, 0, 10);
        rg.addColorStop(0, 'rgba(255,30,30,0.75)'); rg.addColorStop(1, 'rgba(255,30,30,0)');
        c.fillStyle = rg; c.beginPath(); c.arc(-18, 0, 10, 0, TAU); c.fill();
      }
    }
  }
  
  function getCarSprite(modelId, color, weather, lightOn, exploded) {
    const key = `${modelId}|${color}|${weather}|${lightOn ? 1 : 0}|${exploded ? 1 : 0}`;
    let cv = carSpriteCache.get(key);
    if (!cv) {
      cv = document.createElement('canvas'); cv.width = CAR_SPRITE_W; cv.height = CAR_SPRITE_H;
      const c = cv.getContext('2d'); c.translate(CAR_SPRITE_CX, CAR_SPRITE_CY);
      paintCarModelBody(c, modelId || 'f1', color, weather, lightOn, exploded);
      carSpriteCache.set(key, cv);
    }
    return cv;
  }

  function drawRealistic3DFormula1Car(ctx, car, weather, isOwnCar = false) {
    const modelId = car.carModel || 'f1';
    const carImg = IMG_ASSETS.cars[modelId];
    const hasPhoto = carImg && carImg.complete && carImg.naturalWidth > 0;
    const accentColor = car.color || '#f5c518';
    ctx.save(); ctx.translate(car.x, car.y);
    if (car.eliminated || car.exploded) ctx.globalAlpha = 0.45;
    if (isOwnCar && !car.eliminated && !car.exploded) {
      ctx.save();
      ctx.rotate(car.heading);
      ctx.globalAlpha = 0.24;
      ctx.fillStyle = accentColor;
      ctx.beginPath(); ctx.ellipse(0, 0, 32, 20.5, 0, 0, TAU); ctx.fill();
      ctx.globalAlpha = 0.92;
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.ellipse(0, 0, 30.5, 19, 0, 0, TAU); ctx.stroke();
      ctx.globalAlpha = 0.55;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.0;
      ctx.beginPath(); ctx.ellipse(0, 0, 28.8, 17.4, 0, 0, TAU); ctx.stroke();
      ctx.restore();
    }
    ctx.save();
    ctx.translate(weather === 'sunny' ? 4.5 : 2.5, weather === 'sunny' ? 5.5 : 3.0);
    ctx.rotate(car.heading);
    ctx.fillStyle = weather === 'sunny' ? 'rgba(0,0,0,0.56)' : 'rgba(0,0,0,0.40)';
    ctx.beginPath(); ctx.ellipse(0, 0, hasPhoto ? 22.5 : 20, hasPhoto ? 12.2 : 12.5, 0, 0, TAU); ctx.fill();
    ctx.restore();
  
    const rainLightOn = (!host.getPrefersReducedMotion() && (weather === 'rain' || weather === 'foggy')) ? (Math.floor(performance.now() / 160) % 2 === 0) : true;
    ctx.save(); ctx.rotate(car.heading);
  
    if (hasPhoto) {
      // Headlight beams in rain, fog, or desert night
      if (!car.exploded && !car.eliminated && modelId !== 'f1' && (weather === 'rain' || weather === 'foggy' || host.getRaceMeta().biome === 'desert')) {
        const beam = ctx.createLinearGradient(20, 0, 62, 0);
        beam.addColorStop(0, 'rgba(254, 249, 195, 0.28)');
        beam.addColorStop(1, 'rgba(254, 249, 195, 0)');
        ctx.fillStyle = beam;
        for (const hy of [-7, 7]) {
          ctx.beginPath(); ctx.moveTo(20, hy - 2); ctx.lineTo(62, hy - 10); ctx.lineTo(62, hy + 10); ctx.lineTo(20, hy + 2); ctx.closePath(); ctx.fill();
        }
      }
      // Draw photorealistic top-down car sprite (256x144 aspect -> 48x27 world units)
      ctx.drawImage(carImg, -24, -13.5, 48, 27);
      // Flashing rear rain/fog light
      if (rainLightOn && !car.exploded) {
        ctx.fillStyle = '#ff1e1e'; ctx.beginPath(); ctx.arc(-21.5, 0, 1.7, 0, TAU); ctx.fill();
        if (weather === 'rain' || weather === 'foggy') {
          const rg = ctx.createRadialGradient(-21.5, 0, 1, -21.5, 0, 11);
          rg.addColorStop(0, 'rgba(255,30,30,0.82)'); rg.addColorStop(1, 'rgba(255,30,30,0)');
          ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(-21.5, 0, 11, 0, TAU); ctx.fill();
        }
      }
    } else {
      // Steerable front wheels (vector fallback while image loads)
      const wheelAngle = (car.steer || 0) * 0.42;
      const fy = modelId === 'f1' ? 9.8 : 9.6;
      for (const sy of [-fy, fy]) {
        ctx.save(); ctx.translate(9.5, sy); ctx.rotate(wheelAngle);
        ctx.fillStyle = '#090d16'; ctx.beginPath(); ctx.roundRect(-4, -2.2, 8, 4.4, 1.5); ctx.fill();
        ctx.strokeStyle = '#475569'; ctx.lineWidth = 0.7; ctx.stroke();
        ctx.restore();
      }
      ctx.drawImage(getCarSprite(modelId, car.color, weather, rainLightOn, car.exploded), -CAR_SPRITE_CX, -CAR_SPRITE_CY);
    }
  
    // Slipstream aero streaks
    if (car.slip && !car.exploded && !car.eliminated) {
      ctx.strokeStyle = 'rgba(103, 232, 249, 0.72)'; ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(14, -12); ctx.lineTo(-16, -15);
      ctx.moveTo(14, 12); ctx.lineTo(-16, 15);
      ctx.stroke();
    }
    ctx.restore();
  
    const label = car.name + (car.eliminated ? ' [VYŘAZEN]' : car.exploded ? ' [VYBOUCHL]' : '');
    const fontSpec = isOwnCar ? '800 12px system-ui, sans-serif' : '600 10.5px system-ui, sans-serif';
    const cacheKey = (isOwnCar ? '1:' : '0:') + label;
    ctx.font = fontSpec; ctx.textAlign = 'center';
    let textW = labelWidthCache.get(cacheKey);
    if (textW === undefined) { textW = ctx.measureText(label).width; labelWidthCache.set(cacheKey, textW); }
    ctx.save();
    if (!isOwnCar) ctx.globalAlpha *= 0.68;
    const padX = isOwnCar ? 7 : 5;
    const boxH = isOwnCar ? 18 : 15;
    const boxY = isOwnCar ? -32 : -28;
    ctx.fillStyle = isOwnCar ? 'rgba(9,13,22,0.94)' : 'rgba(9,13,22,0.72)';
    ctx.beginPath(); ctx.roundRect(-textW / 2 - padX, boxY, textW + padX * 2, boxH, isOwnCar ? 5 : 4); ctx.fill();
    ctx.strokeStyle = accentColor; ctx.lineWidth = isOwnCar ? 2.2 : 1.0; ctx.stroke();
    if (isOwnCar) {
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 0.8;
      ctx.beginPath(); ctx.roundRect(-textW / 2 - padX + 1.2, boxY + 1.2, textW + padX * 2 - 2.4, boxH - 2.4, 4); ctx.stroke();
    }
    ctx.fillStyle = car.exploded || car.eliminated ? '#fca5a5' : (isOwnCar ? '#ffffff' : '#cbd5e1');
    ctx.fillText(label, 0, isOwnCar ? -18.5 : -17);
    ctx.restore();
    ctx.restore();
  }
  
  function spawnParticle(x, y, vx, vy, r, alpha, color, life = 0.45, grow = 14) {
    if (particleCount >= PARTICLE_MAX) return;
    const p = particlePool[particleCount++];
    p.x = x; p.y = y; p.vx = vx; p.vy = vy; p.r = r; p.alpha = alpha; p.life = life; p.maxLife = life; p.color = color; p.colorId = getParticleColorId(color); p.grow = grow;
  }
  
  function updateAndRenderTireParticles(ctx, dt, weather, camC = null, hw = 1e9, hh = 1e9) {
    if (host.getPrefersReducedMotion()) {
      particleCount = 0;
      return;
    }
    const hasCam = camC !== null && camC !== undefined;
    const cx = hasCam ? camC.x : 0;
    const cy = hasCam ? camC.y : 0;
    for (const car of renderCars.values()) {
      if (hasCam && (Math.abs(car.x - cx) > hw || Math.abs(car.y - cy) > hh)) continue;
      if (car.exploded && Math.random() < 0.28) {
        spawnParticle(car.x + (Math.random() - 0.5) * 10, car.y + (Math.random() - 0.5) * 10, (Math.random() - 0.5) * 12, -15 - Math.random() * 15, 5, 0.35, '148,163,184', 0.85, 16);
      } else if (car.speedKmh > 35 && !car.exploded && !car.eliminated && !car.finished && (weather === 'rain' || car.off)) {
        const cH = Math.cos(car.heading), sH = Math.sin(car.heading);
        const bx = car.x - cH * 15, by = car.y - sH * 15;
        for (const side of [-1, 1]) {
          spawnParticle(
            bx - sH * (side * 8) + (Math.random() - 0.5) * 3,
            by + cH * (side * 8) + (Math.random() - 0.5) * 3,
            -cH * (20 + Math.random() * 25) + (Math.random() - 0.5) * 14,
            -sH * (20 + Math.random() * 25) + (Math.random() - 0.5) * 14,
            weather === 'rain' ? (4 + Math.random() * 4) : (3 + Math.random() * 3),
            weather === 'rain' ? 0.42 : 0.35,
            car.off ? '120,95,65' : '200,225,255'
          );
        }
      }
    }
    let activeBucketCount = 0;
    let i = 0;
    while (i < particleCount) {
      const p = particlePool[i];
      p.life -= dt;
      if (p.life <= 0) {
        particleCount--;
        if (i < particleCount) { const last = particlePool[particleCount]; particlePool[particleCount] = p; particlePool[i] = last; }
        continue;
      }
      p.x += p.vx * dt; p.y += p.vy * dt; p.r = Math.max(1, p.r + p.grow * dt);
      if (!hasCam || (Math.abs(p.x - cx) <= hw + p.r && Math.abs(p.y - cy) <= hh + p.r)) {
        const a = (p.life / p.maxLife) * p.alpha;
        if (a > 0) {
          const alphaIdx = Math.min(PARTICLE_ALPHA_BUCKETS - 1, Math.max(0, (a * PARTICLE_ALPHA_BUCKETS) | 0));
          const bid = p.colorId * PARTICLE_ALPHA_BUCKETS + alphaIdx;
          const head = particleBucketHead[bid];
          if (head === -1) particleActiveBuckets[activeBucketCount++] = bid;
          particleNext[i] = head;
          particleBucketHead[bid] = i;
        }
      }
      i++;
    }
    if (activeBucketCount > 0) {
      for (let k = 0; k < activeBucketCount; k++) {
        const bid = particleActiveBuckets[k];
        const colorId = (bid / PARTICLE_ALPHA_BUCKETS) | 0;
        const alphaIdx = bid - colorId * PARTICLE_ALPHA_BUCKETS;
        ctx.fillStyle = particleColorStyles[colorId];
        ctx.globalAlpha = PARTICLE_ALPHA_VALUES[alphaIdx];
        ctx.beginPath();
        let idx = particleBucketHead[bid];
        particleBucketHead[bid] = -1;
        while (idx !== -1) {
          const p = particlePool[idx];
          ctx.moveTo(p.x + p.r, p.y);
          ctx.arc(p.x, p.y, p.r, 0, TAU);
          idx = particleNext[idx];
        }
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
  }
  
  let weatherOverlayCache = null;
  let fogLayersCache = null;
  const fogLayerScroll = [
    { u: 0, v: 0, vx: 10, vy: -1.8 },
    { u: 0, v: 0, vx: 16.5, vy: 2.2 }
  ];
  
  function getOffTrackVignetteCanvas(cw, ch) {
    if (offTrackVignetteCache && offTrackVignetteCache.cw === cw && offTrackVignetteCache.ch === ch) return offTrackVignetteCache.canvas;
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const c = cv.getContext('2d');
    c.save();
    c.translate(cw / 2, ch / 2);
    c.scale(cw / 2, ch / 2);
    const g = c.createRadialGradient(0, 0, 0.58, 0, 0, 1.12);
    g.addColorStop(0, 'rgba(220,38,38,0)');
    g.addColorStop(0.55, 'rgba(220,38,38,0.16)');
    g.addColorStop(1, 'rgba(220,38,38,0.68)');
    c.fillStyle = g;
    c.fillRect(-1.2, -1.2, 2.4, 2.4);
    c.restore();
    offTrackVignetteCache = { cw, ch, canvas: cv };
    return cv;
  }
  
  function getTactileRimCanvas(rimKey, rimRgb, cw, ch) {
    const key = `${rimKey}|${cw}x${ch}`;
    const cached = tactileRimCache.get(key);
    if (cached) return cached;
    if (tactileRimCache.size > 16) tactileRimCache.clear();
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const c = cv.getContext('2d');
    c.save();
    c.translate(cw / 2, ch / 2);
    c.scale(cw / 2, ch / 2);
    const g = c.createRadialGradient(0, 0, 0.66, 0, 0, 1.08);
    g.addColorStop(0, `rgba(${rimRgb},0)`);
    g.addColorStop(0.68, `rgba(${rimRgb},0.18)`);
    g.addColorStop(1, `rgba(${rimRgb},0.72)`);
    c.fillStyle = g;
    c.fillRect(-1.2, -1.2, 2.4, 2.4);
    c.restore();
    tactileRimCache.set(key, cv);
    return cv;
  }
  
  function renderTactileRimOverlay(ctx, cw, ch, nowMs) {
    if (!tactileRimState.rimKey || tactileRimState.durationMs <= 0 || cw <= 0 || ch <= 0) return;
    const elapsed = Math.max(0, nowMs - tactileRimState.startedAt);
    if (elapsed >= tactileRimState.durationMs) {
      tactileRimState.rimKey = null;
      tactileRimState.alpha = 0;
      tactileRimState.durationMs = 0;
      return;
    }
    ctx.save();
    if (host.getPrefersReducedMotion()) {
      ctx.globalAlpha = tactileRimState.peakAlpha;
      ctx.strokeStyle = tactileRimState.borderHex || '#f5c518';
      ctx.lineWidth = 8;
      ctx.strokeRect(4, 4, Math.max(0, cw - 8), Math.max(0, ch - 8));
    } else {
      const progress = elapsed / tactileRimState.durationMs;
      const alpha = Math.max(0, tactileRimState.peakAlpha * (1 - progress));
      tactileRimState.alpha = alpha;
      if (alpha > 0.01) {
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.drawImage(getTactileRimCanvas(tactileRimState.rimKey, tactileRimState.rimRgb, cw, ch), 0, 0);
      }
    }
    ctx.restore();
  }
  
  function getWeatherOverlayCanvas(weather, cw, ch) {
    if (weatherOverlayCache && weatherOverlayCache.weather === weather && weatherOverlayCache.cw === cw && weatherOverlayCache.ch === ch) return weatherOverlayCache.canvas;
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const c = cv.getContext('2d');
    if (weather === 'sunny') {
      const g = c.createRadialGradient(cw * 0.15, ch * 0.12, 10, cw * 0.15, ch * 0.12, Math.max(cw, ch) * 0.75);
      g.addColorStop(0, 'rgba(254,240,138,0.14)'); g.addColorStop(0.35, 'rgba(253,224,71,0.05)'); g.addColorStop(1, 'rgba(0,0,0,0)');
      c.fillStyle = g; c.fillRect(0, 0, cw, ch);
    } else if (weather === 'foggy') {
      const g = c.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.22, cw / 2, ch / 2, Math.max(cw, ch) * 0.72);
      g.addColorStop(0, 'rgba(203,213,225,0.08)'); g.addColorStop(1, 'rgba(148,163,184,0.34)');
      c.fillStyle = g; c.fillRect(0, 0, cw, ch);
    }
    weatherOverlayCache = { weather, cw, ch, canvas: cv };
    return cv;
  }
  
  function getFogLayerCanvases(cw, ch) {
    if (cw <= 0 || ch <= 0) return [];
    if (fogLayersCache && fogLayersCache.cw === cw && fogLayersCache.ch === ch) return fogLayersCache.layers;
    const mid = Math.ceil(fogClouds.length / 2);
    const groups = [fogClouds.slice(0, mid), fogClouds.slice(mid)];
    const radiusScale = Math.max(cw, ch) / 1100;
    const layers = groups.map((group) => {
      const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
      const c = cv.getContext('2d');
      for (const cl of group) {
        const sx = (((cl.x / WORLD_W) * cw) % cw + cw) % cw;
        const sy = (((cl.y / WORLD_H) * ch) % ch + ch) % ch;
        const sr = cl.r * radiusScale;
        const maxOx = Math.ceil(sr / cw);
        const maxOy = Math.ceil(sr / ch);
        for (let dx = -maxOx; dx <= maxOx; dx++) {
          const px = sx + dx * cw;
          if (px + sr <= 0 || px - sr >= cw) continue;
          for (let dy = -maxOy; dy <= maxOy; dy++) {
            const py = sy + dy * ch;
            if (py + sr <= 0 || py - sr >= ch) continue;
            const fg = c.createRadialGradient(px, py, sr * 0.1, px, py, sr);
            fg.addColorStop(0, `rgba(226,232,240,${cl.alpha})`); fg.addColorStop(1, 'rgba(226,232,240,0)');
            c.fillStyle = fg; c.beginPath(); c.arc(px, py, sr, 0, TAU); c.fill();
          }
        }
      }
      return cv;
    });
    fogLayersCache = { cw, ch, layers };
    return layers;
  }
  
  function drawTiledLayer(ctx, layer, cw, ch, ox, oy) {
    const rightW = cw - ox, bottomH = ch - oy;
    ctx.drawImage(layer, 0, 0, rightW, bottomH, ox, oy, rightW, bottomH);
    if (ox > 0) ctx.drawImage(layer, rightW, 0, ox, bottomH, 0, oy, ox, bottomH);
    if (oy > 0) ctx.drawImage(layer, 0, bottomH, rightW, oy, ox, 0, rightW, oy);
    if (ox > 0 && oy > 0) ctx.drawImage(layer, rightW, bottomH, ox, oy, 0, 0, ox, oy);
  }
  
  function renderWeatherOverlay(ctx, cw, ch, dt, weather) {
    if (cw <= 0 || ch <= 0) return;
    const reducedMotion = typeof host.getPrefersReducedMotion() !== 'undefined' && host.getPrefersReducedMotion();
    if (weather === 'sunny') {
      ctx.drawImage(getWeatherOverlayCanvas(weather, cw, ch), 0, 0);
    } else if (weather === 'rain') {
      ctx.fillStyle = 'rgba(15,23,42,0.22)'; ctx.fillRect(0, 0, cw, ch);
      if (reducedMotion) return;
      ctx.save(); ctx.strokeStyle = 'rgba(186,230,253,0.42)'; ctx.lineWidth = 1.4; ctx.beginPath();
      for (const d of rainDrops) {
        d.y += d.speed * dt; d.x -= d.speed * 0.22 * dt;
        if (d.y > ch + 30) { d.y = -20; d.x = Math.random() * (cw + 200); }
        if (d.x < -30) d.x = cw + 20;
        ctx.moveTo(d.x, d.y); ctx.lineTo(d.x - d.len * 0.22, d.y + d.len);
      }
      ctx.stroke(); ctx.restore();
    } else if (weather === 'foggy') {
      if (!reducedMotion) {
        const layers = getFogLayerCanvases(cw, ch);
        for (let i = 0; i < layers.length; i++) {
          const s = fogLayerScroll[i];
          s.u = ((s.u + (s.vx / WORLD_W) * dt) % 1 + 1) % 1;
          s.v = ((s.v + (s.vy / WORLD_H) * dt) % 1 + 1) % 1;
          const ox = ((Math.floor(s.u * cw) % cw) + cw) % cw;
          const oy = ((Math.floor(s.v * ch) % ch) + ch) % ch;
          drawTiledLayer(ctx, layers[i], cw, ch, ox, oy);
        }
      }
      ctx.drawImage(getWeatherOverlayCanvas(weather, cw, ch), 0, 0);
    }
  }
  
  let minimapBase = null;
  function renderMinimap() {
    const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Number(window.devicePixelRatio) : 1;
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, 2) : 1;
    const rect = typeof minimapCanvas.getBoundingClientRect === 'function' ? minimapCanvas.getBoundingClientRect() : null;
    const cssW = (rect && rect.width > 0) ? rect.width : (minimapCanvas.clientWidth > 0 ? minimapCanvas.clientWidth : 136);
    const cssH = (rect && rect.height > 0) ? rect.height : (minimapCanvas.clientHeight > 0 ? minimapCanvas.clientHeight : 77);
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (minimapCanvas.width !== targetW) minimapCanvas.width = targetW;
    if (minimapCanvas.height !== targetH) minimapCanvas.height = targetH;
    const ctx = minimapCanvas.getContext('2d'), w = minimapCanvas.width, h = minimapCanvas.height;
    if (!host.getTrackData() || !host.getTrackData().center || host.getTrackData().center.length === 0) { ctx.fillStyle = '#090d16'; ctx.fillRect(0, 0, w, h); return; }
    if (!minimapBase || minimapBase.track !== host.getTrackData() || minimapBase.w !== w || minimapBase.h !== h || minimapBase.worldW !== WORLD_W || minimapBase.worldH !== WORLD_H) {
      const bc = document.createElement('canvas'); bc.width = w; bc.height = h;
      const b = bc.getContext('2d');
      b.fillStyle = '#090d16'; b.fillRect(0, 0, w, h);
      b.save(); b.scale(w / WORLD_W, h / WORLD_H);
      b.strokeStyle = '#64748b'; b.lineWidth = ROAD_HALF * 1.6; b.lineCap = 'round'; b.lineJoin = 'round';
      b.beginPath(); b.moveTo(host.getTrackData().center[0].x, host.getTrackData().center[0].y);
      for (let i = 1; i < host.getTrackData().center.length; i++) b.lineTo(host.getTrackData().center[i].x, host.getTrackData().center[i].y);
      b.closePath(); b.stroke();
      if (host.getTrackData().center.length >= 2) {
        const c0 = host.getTrackData().center[0], c1 = host.getTrackData().center[1];
        const startSpan = ROAD_HALF * 2.2;
        const stripeCount = 5;
        const stripeH = startSpan / stripeCount;
        const barW = 28;
        b.save();
        b.translate(c0.x, c0.y);
        b.rotate(Math.atan2(c1.y - c0.y, c1.x - c0.x));
        b.fillStyle = '#090d16';
        b.fillRect(-barW / 2 - 6, -startSpan / 2 - 6, barW + 12, startSpan + 12);
        for (let s = 0; s < stripeCount; s++) {
          b.fillStyle = s % 2 === 0 ? '#ffffff' : '#0f172a';
          b.fillRect(-barW / 2, -startSpan / 2 + s * stripeH, barW, stripeH);
        }
        b.restore();
      }
      b.restore();
      minimapBase = { track: host.getTrackData(), w, h, worldW: WORLD_W, worldH: WORLD_H, canvas: bc };
    }
    ctx.drawImage(minimapBase.canvas, 0, 0);
    ctx.save(); ctx.scale(w / WORLD_W, h / WORLD_H);
    const myMapCar = renderCars.get(host.getMyId());
    const fogMinimap = (host.getRaceMeta().weather || host.getLobbyState().weather || 'sunny') === 'foggy' && !(myMapCar && (myMapCar.eliminated || myMapCar.exploded));
    if (!fogMinimap) {
      for (const car of renderCars.values()) {
        if (car.id === host.getMyId()) continue;
        ctx.fillStyle = car.color; ctx.beginPath(); ctx.arc(car.x, car.y, 34, 0, TAU); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 10; ctx.stroke();
      }
    }
    if (myMapCar && !myMapCar.eliminated && !myMapCar.exploded) {
      ctx.beginPath(); ctx.arc(myMapCar.x, myMapCar.y, 58, 0, TAU);
      ctx.strokeStyle = '#090d16'; ctx.lineWidth = 16; ctx.stroke();
      ctx.fillStyle = myMapCar.color; ctx.beginPath(); ctx.arc(myMapCar.x, myMapCar.y, 48, 0, TAU); ctx.fill();
      ctx.strokeStyle = '#f5c518'; ctx.lineWidth = 14; ctx.stroke();
    }
    ctx.restore();
  }
  
  const RACE_CANVAS_MAX_DPR = 2;
  let raceCanvasCssW = 0, raceCanvasCssH = 0, raceCanvasDpr = 1;
  
  function computeRaceCanvasMetrics(visualViewport, innerWidth, innerHeight, devicePixelRatio) {
    const cssW = (visualViewport && Number.isFinite(visualViewport.width) && visualViewport.width > 0)
      ? visualViewport.width
      : innerWidth;
    const cssH = (visualViewport && Number.isFinite(visualViewport.height) && visualViewport.height > 0)
      ? visualViewport.height
      : innerHeight;
    const rawDpr = Number(devicePixelRatio);
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, RACE_CANVAS_MAX_DPR) : 1;
    const pixelW = Math.round(cssW * dpr);
    const pixelH = Math.round(cssH * dpr);
    if (!Number.isFinite(pixelW) || !Number.isFinite(pixelH) || pixelW <= 0 || pixelH <= 0) return null;
    return { cssW, cssH, dpr, pixelW, pixelH };
  }
  
  function resizeRaceCanvas() {
    const metrics = computeRaceCanvasMetrics(
      window.visualViewport,
      window.innerWidth,
      window.innerHeight,
      window.devicePixelRatio
    );
    if (!metrics) return;
    raceCanvasCssW = metrics.cssW;
    raceCanvasCssH = metrics.cssH;
    raceCanvasDpr = metrics.dpr;
    if (raceCanvas.width !== metrics.pixelW) raceCanvas.width = metrics.pixelW;
    if (raceCanvas.height !== metrics.pixelH) raceCanvas.height = metrics.pixelH;
  }
  
  function handleRaceViewportResize() {
    if (screens.race.classList.contains('active')) {
      resizeRaceCanvas();
      renderMinimap();
      if (steeringPointerId !== null && steeringOriginX !== null && steeringOriginY !== null) {
        const origin = positionFloatingWheel(steeringOriginX, steeringOriginY);
        steeringOriginX = origin.x;
        steeringOriginY = origin.y;
      } else {
        steeringWheel.style.left = '';
        steeringWheel.style.right = '';
        steeringWheel.style.top = '';
        steeringWheel.style.bottom = '';
        const wheelRect = steeringWheel.getBoundingClientRect();
        if (wheelRect.width > 0) cachedWheelSize = wheelRect.width;
      }
    }
    if (screens.draw.classList.contains('active')) { resizeDrawCanvas(); renderDrawCanvas(); }
    if (screens.lobby.classList.contains('active')) host.onLobbyTrackResize();
  }
  window.addEventListener('resize', handleRaceViewportResize);
  window.addEventListener('orientationchange', handleRaceViewportResize);
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', handleRaceViewportResize);
  }
  
  function computeCameraViewSpan(cw, ch, activeWeather, isDeadSpectator) {
    const isPortrait = ch > cw;
    const isNarrowPortrait = isPortrait && cw < 500;
    const baseSpan = Math.min(cw, ch) < 500 ? 760 : 920;
    if (activeWeather === 'foggy' && !isDeadSpectator) return baseSpan * (isNarrowPortrait ? 0.65 : 0.5);
    return baseSpan / 1.15;
  }
  
  function computeCameraZoom(cw, ch, viewSpan) {
    const effectiveSpanPx = Math.max(cw, Math.min(ch, cw * 1.15));
    return (effectiveSpanPx / viewSpan) * 0.72;
  }
  
  function computePortraitBiasPx(cw, ch) {
    if (ch <= cw) return 0;
    const desired = Math.min(76, Math.max(44, ch * 0.085));
    return Math.max(0, Math.min(desired, ch / 2 - 120));
  }
  
  function computeClampedOffTrackArrow(cw, ch, anchorY, ang, textWidth, out) {
    const isPortrait = ch > cw;
    const isCompactLandscape = !isPortrait && ch <= 500;
    const minX = Math.min(36, cw / 2);
    const rightPad = isCompactLandscape ? 176 : 36;
    const maxX = Math.max(minX, cw - rightPad);
    const topPad = isPortrait ? 138 : (isCompactLandscape ? 102 : 44);
    const minY = Math.min(topPad, ch / 2);
    const bottomPad = isPortrait ? Math.max(210, Math.min(235, ch * 0.32)) : 44;
    const maxY = Math.max(minY, ch - bottomPad);
    const originX = Math.max(minX, Math.min(maxX, cw / 2));
    const originY = Math.max(minY, Math.min(maxY, anchorY));
    const dx = Math.cos(ang), dy = Math.sin(ang);
    let r = Math.min(160, Math.min(cw, ch) * 0.38);
    if (dx > 1e-6) r = Math.min(r, (maxX - originX) / dx);
    else if (dx < -1e-6) r = Math.min(r, (minX - originX) / dx);
    if (dy > 1e-6) r = Math.min(r, (maxY - originY) / dy);
    else if (dy < -1e-6) r = Math.min(r, (minY - originY) / dy);
    if (r < 0) r = 0;
    const ax = Math.max(minX, Math.min(maxX, originX + dx * r));
    const ay = Math.max(minY, Math.min(maxY, originY + dy * r));
    const flipThreshold = isPortrait ? 178 : (isCompactLandscape ? minY + 48 : 76);
    const flipped = ay < flipThreshold;
    const halfTextW = Math.ceil(textWidth / 2) + 8;
    const minLabelX = Math.min(halfTextW, cw / 2);
    const rightLabelBound = isCompactLandscape ? Math.max(0, cw - 146) : cw;
    const maxLabelX = Math.max(minLabelX, Math.min(cw - halfTextW, rightLabelBound - halfTextW));
    out.ax = ax;
    out.ay = ay;
    out.labelX = Math.max(minLabelX, Math.min(maxLabelX, ax));
    out.labelY = flipped ? Math.min(ch - 10, ay + 44) : Math.max(20, ay - 30);
    out.flipped = flipped;
    return out;
  }
  
  function renderLoop(now) {
    renderRafId = null;
    if (!screens.race.classList.contains('active') || document.hidden) return;
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
    lastFrameTime = now;
    const instFps = dt > 0 ? 1 / dt : 0;
    lastFrameFps = lastFrameFps === 0 ? instFps : lastFrameFps * 0.9 + instFps * 0.1;
  
    if (keysDown.left) { steeringHeading = normalizeAngle(steeringHeading - 3.2 * dt); updateWheelVisual(); }
    if (keysDown.right) { steeringHeading = normalizeAngle(steeringHeading + 3.2 * dt); updateWheelVisual(); }
  
    if (screens.race.classList.contains('active') && host.getTrackData()) {
      if (raceCanvasCssW <= 0 || raceCanvasCssH <= 0) resizeRaceCanvas();
      const dpr = raceCanvasDpr || 1;
      const cw = raceCanvasCssW || (raceCanvas.width / dpr);
      const ch = raceCanvasCssH || (raceCanvas.height / dpr);
      if (cw <= 0 || ch <= 0) { requestAnimationFrame(renderLoop); return; }
      const ctx = raceCanvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const activeWeather = host.getRaceMeta().weather || host.getLobbyState().weather || 'sunny';
      const activeBiome = host.getRaceMeta().biome || host.getLobbyState().biome || 'europe';
  
      if (host.getSnapCount() > 0) {
        const renderT = now - RENDER_DELAY_MS;
        let snapA = snapAt(host.getSnapCount() - 1), snapB = snapA;
        if (renderT <= snapAt(0).t) { snapA = snapB = snapAt(0); }
        else {
          for (let i = 0; i < host.getSnapCount() - 1; i++) {
            const nextS = snapAt(i + 1);
            if (renderT <= nextS.t) { snapA = snapAt(i); snapB = nextS; break; }
          }
        }
        const alpha = snapB.t > snapA.t ? Math.max(0, Math.min(1, (renderT - snapA.t) / (snapB.t - snapA.t))) : 0;
        for (const [id, sc] of snapB.cars) {
          let rc = renderCars.get(id);
          if (!rc) { rc = { ...sc }; renderCars.set(id, rc); }
          const pc = snapA.cars.get(id);
          if (!pc || snapA === snapB || sc.finished) { rc.x = sc.x; rc.y = sc.y; rc.heading = sc.heading; }
          else { rc.x = pc.x + (sc.x - pc.x) * alpha; rc.y = pc.y + (sc.y - pc.y) * alpha; rc.heading = lerpAngle(pc.heading, sc.heading, alpha); }
          rc.name = sc.name; rc.color = sc.color; rc.carModel = sc.carModel; rc.steer = sc.steer || 0; rc.slip = Boolean(sc.slip);
          rc.lap = sc.lap; rc.lapTime = sc.lapTime;
          rc.finished = sc.finished; rc.eliminated = sc.eliminated; rc.exploded = sc.exploded;
          rc.off = sc.off; rc.offSecondsLap = sc.offSecondsLap; rc.speedKmh = sc.speedKmh; rc.rank = sc.rank; rc.wrongWay = Boolean(sc.wrongWay);
        }
        for (const existingId of renderCars.keys()) if (!snapB.cars.has(existingId)) renderCars.delete(existingId);
      }
  
      ctx.fillStyle = activeBiome === 'desert' ? '#291d11' : activeBiome === 'monaco' ? '#082f49' : (activeWeather === 'rain' ? '#0b1911' : '#142f18');
      ctx.fillRect(0, 0, cw, ch);
  
      const myFocusCar = renderCars.get(host.getMyId());
      const isDeadSpectator = Boolean(myFocusCar && (myFocusCar.eliminated || myFocusCar.exploded));
      const focusCar = isDeadSpectator ? null : (myFocusCar || (renderCars.size > 0 ? renderCars.values().next().value : null));
      let hasSpectate = false, spectateX = 0, spectateY = 0, spectateZoom = 1;
  
      offTrackNearest = null;
      let isMyCarOnKerb = false;
      const needKerbScan = Boolean(!isDeadSpectator && myFocusCar && !myFocusCar.off && !myFocusCar.finished && host.getServerState() && host.getServerState().phase === 'race' && (Number(myFocusCar.speedKmh) || 0) >= KERB_MIN_SPEED_KMH && (host.getTrackBaker() && host.getTrackBaker().getBakedTrackCurv()) && host.getTrackData().center && (host.getTrackBaker() && host.getTrackBaker().getBakedTrackCurv()).length === host.getTrackData().center.length);
      if (!isDeadSpectator && myFocusCar && host.getTrackData().center && (myFocusCar.off || needKerbScan)) {
        let bestDSq = Infinity, bestIdx = -1;
        const centerPts = host.getTrackData().center;
        const carX = myFocusCar.x, carY = myFocusCar.y;
        for (let i = 0; i < centerPts.length; i++) {
          const dx = centerPts[i].x - carX, dy = centerPts[i].y - carY;
          const dSq = dx * dx + dy * dy;
          if (dSq < bestDSq) { bestDSq = dSq; bestIdx = i; }
        }
        if (bestIdx >= 0) {
          if (myFocusCar.off) {
            const bestPt = centerPts[bestIdx];
            offTrackNearestBuf.x = bestPt.x;
            offTrackNearestBuf.y = bestPt.y;
            offTrackNearestBuf.dist = Math.sqrt(bestDSq);
            offTrackNearest = offTrackNearestBuf;
          } else if (isKerbAtPoint(bestIdx, bestDSq, (host.getTrackBaker() && host.getTrackBaker().getBakedTrackCurv()))) {
            isMyCarOnKerb = true;
          }
        }
      }
      if (isMyCarOnKerb && !wasMyCarKerb) {
        triggerTactileFeedback('kerb', { now });
      }
      wasMyCarKerb = isMyCarOnKerb;
  
      const viewSpan = computeCameraViewSpan(cw, ch, activeWeather, isDeadSpectator);
      const zoom = computeCameraZoom(cw, ch, viewSpan);
      const portraitBiasPx = (!isDeadSpectator && focusCar) ? computePortraitBiasPx(cw, ch) : 0;
      const anchorY = ch / 2 - portraitBiasPx;
  
      if (isDeadSpectator) {
        let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, actFound = false;
        for (const cc of renderCars.values()) {
          if (cc.exploded || cc.eliminated || cc.finished) continue;
          actFound = true;
          if (cc.x < minX) minX = cc.x; if (cc.x > maxX) maxX = cc.x;
          if (cc.y < minY) minY = cc.y; if (cc.y > maxY) maxY = cc.y;
        }
        if (actFound) {
          spectateZoom = Math.min(cw / (maxX - minX + 400), ch / (maxY - minY + 400), zoom);
          spectateX = (minX + maxX) / 2;
          spectateY = (minY + maxY) / 2;
          hasSpectate = true;
        }
      }
  
      const camCenterX = focusCar ? focusCar.x : 0;
      const camCenterY = focusCar ? focusCar.y : 0;
  
      if (host.getPrefersReducedMotion()) {
        host.setCamTrauma(0);
      } else if (host.getCamTrauma() > 0) {
        host.setCamTrauma(Math.max(0, host.getCamTrauma() - CAM_TRAUMA_DECAY * dt));
        host.setCamShakePhase(host.getCamShakePhase() + dt);
      }
      computeCameraShake(host.getCamTrauma(), host.getCamShakePhase(), host.getPrefersReducedMotion(), camShakeOut);
  
      ctx.save();
      if (camShakeOut.x !== 0 || camShakeOut.y !== 0) ctx.translate(camShakeOut.x, camShakeOut.y);
      if (hasSpectate) { ctx.translate(cw / 2, ch / 2); ctx.scale(spectateZoom, spectateZoom); ctx.translate(-spectateX, -spectateY); }
      else if (focusCar) { ctx.translate(cw / 2, anchorY); ctx.scale(zoom, zoom); ctx.translate(-camCenterX, -camCenterY); }
      else { const fs = Math.min(cw / WORLD_W, ch / WORLD_H); ctx.scale(fs, fs); }
  
      if (host.getTrackBaker()) host.getTrackBaker().ensureTrackBaked(host.getTrackData(), activeWeather, activeBiome, false);
      const hasCam = hasSpectate || Boolean(focusCar);
      const camZ = hasSpectate ? spectateZoom : zoom;
      const cullX = hasSpectate ? spectateX : camCenterX;
      const cullY = hasSpectate ? spectateY : (camCenterY + (camZ > 0 ? portraitBiasPx / camZ : 0));
      const camC = hasCam ? { x: cullX, y: cullY } : null;
      const hw = hasCam ? cw / 2 / camZ + 60 : 1e9, hh = hasCam ? ch / 2 / camZ + 60 : 1e9;
      if ((++skidFrameCounter & 1) === 0 && host.getServerState() && host.getServerState().phase === 'race') {
        for (const car of renderCars.values()) if (host.getTrackBaker()) host.getTrackBaker().paintSkidMark(car);
      }
      if ((host.getTrackBaker() && host.getTrackBaker().getBakedWorldCanvas())) ctx.drawImage((host.getTrackBaker() && host.getTrackBaker().getBakedWorldCanvas()), 0, 0);
      if (host.getTrackBaker()) host.getTrackBaker().renderSkidMarks(ctx, camC, hw, hh);
      ctx.strokeStyle = 'rgba(226,232,240,0.35)'; ctx.lineWidth = 8; ctx.strokeRect(0, 0, WORLD_W, WORLD_H);
      updateAndRenderTireParticles(ctx, dt, activeWeather, camC, hw, hh);
      const fogHalfSq = (viewSpan / 2) ** 2;
      let ownCarToDraw = null;
      for (const car of renderCars.values()) {
        if (hasCam && (Math.abs(car.x - cullX) > hw || Math.abs(car.y - cullY) > hh)) continue;
        if (activeWeather === 'foggy' && !isDeadSpectator && focusCar && car.id !== focusCar.id) {
          if ((car.x - focusCar.x) ** 2 + (car.y - focusCar.y) ** 2 > fogHalfSq) continue;
        }
        if (car.id === host.getMyId()) {
          ownCarToDraw = car;
          continue;
        }
        drawRealistic3DFormula1Car(ctx, car, activeWeather, false);
      }
      if (ownCarToDraw) {
        drawRealistic3DFormula1Car(ctx, ownCarToDraw, activeWeather, true);
      }
      ctx.restore();
  
      renderWeatherOverlay(ctx, cw, ch, dt, activeWeather);
  
      const isMyCarOffActive = Boolean(myFocusCar && myFocusCar.off && !myFocusCar.exploded && !myFocusCar.eliminated && host.getServerState() && host.getServerState().phase === 'race');
      if (isMyCarOffActive) {
        offTrackVignetteAlpha = host.getPrefersReducedMotion() ? 0.85 : Math.min(1, offTrackVignetteAlpha + dt * 5.5);
      } else if (!myFocusCar || myFocusCar.exploded || myFocusCar.eliminated || !host.getServerState() || host.getServerState().phase !== 'race') {
        offTrackVignetteAlpha = 0;
      } else {
        offTrackVignetteAlpha = Math.max(0, offTrackVignetteAlpha - dt * 8.5);
      }
      if (offTrackVignetteAlpha > 0.005 && cw > 0 && ch > 0) {
        const vigPulse = host.getPrefersReducedMotion() ? 1 : (0.82 + 0.18 * Math.sin(now * 0.008));
        ctx.save();
        ctx.globalAlpha = Math.min(1, offTrackVignetteAlpha * vigPulse);
        ctx.drawImage(getOffTrackVignetteCanvas(cw, ch), 0, 0);
        ctx.restore();
      }
  
      renderTactileRimOverlay(ctx, cw, ch, now);
  
      if (!isDeadSpectator && offTrackNearest && offTrackNearest.dist > 80 && focusCar) {
        const ang = Math.atan2(offTrackNearest.y - focusCar.y, offTrackNearest.x - focusCar.x);
        const distTxt = `Trať ${Math.round(offTrackNearest.dist)} m`;
        ctx.save(); ctx.font = 'bold 16px sans-serif';
        const arrowPos = computeClampedOffTrackArrow(cw, ch, anchorY, ang, ctx.measureText(distTxt).width, arrowPosOut);
        ctx.save(); ctx.translate(arrowPos.ax, arrowPos.ay); ctx.rotate(ang);
        ctx.fillStyle = '#f5c518'; ctx.strokeStyle = '#090d16'; ctx.lineWidth = 3;
        poly(ctx, [[26, 0], [-14, -18], [-6, 0], [-14, 18]]); ctx.fill(); ctx.stroke(); ctx.restore();
        ctx.textAlign = 'center'; ctx.lineWidth = 4;
        ctx.strokeStyle = '#090d16'; ctx.fillStyle = '#fff';
        ctx.strokeText(distTxt, arrowPos.labelX, arrowPos.labelY); ctx.fillText(distTxt, arrowPos.labelX, arrowPos.labelY); ctx.restore();
      }
  
      renderMinimap();
      updateHUD();
      if (now - debugLastUpdate > 500) {
        const sps = host.sampleStatesPerSecond(now);
        debugLastUpdate = now;
        if (host.getShowFpsDebug()) $('hudDebug').textContent = `${Math.round(lastFrameFps)} FPS · ${sps} stavů/s`;
      }
    }
    if (screens.race.classList.contains('active') && !document.hidden) {
      renderRafId = requestAnimationFrame(renderLoop);
    }
  }
  

  function resetRaceRenderState() {
    particleCount = 0;
    wasMyCarOff = false; wasMyCarSlip = false; wasMyCarKerb = false;
    offTrackNearest = null;
    offTrackVignetteAlpha = 0;
  }

  function setSteeringHeading(h) {
    steeringHeading = h;
    updateWheelVisual();
  }

  function clearGasPointers() {
    gasPointerIds.clear();
  }

  function resetCamShakeAndVignette() {
    camShakeOut.x = 0;
    camShakeOut.y = 0;
    offTrackVignetteAlpha = 0;
    lastStartLightsOn = 0;
    lastCountdownNum = null;
  }

  return {
    startRenderLoop,
    stopRenderLoop,
    startInputLoop,
    stopInputLoop,
    resetLeaderboard,
    clearDrivingInputs,
    resetSteeringInput,
    updateGasVisual,
    updateWheelVisual,
    setSteeringHeading,
    clearGasPointers,
    resetCamShakeAndVignette,
    renderMinimap,
    resizeRaceCanvas,
    handleRaceViewportResize,
    clearCarSpriteCache: () => carSpriteCache.clear(),
    resetRaceRenderState,
    spawnExplosionBurst,
    spawnSparkBurst,
    setWorldSize: (w, h) => { WORLD_W = w; WORLD_H = h; }
  };
}
