// Lazy-loaded Session, Lobby, WebSocket, Cloud Tracks, Audio, Haptics & Finish module
const TAU = Math.PI * 2, ROAD_HALF = 58, RENDER_DELAY_MS = 100, SNAP_BUFFER_MAX = 10;
const MAX_RECONNECT_ATTEMPTS = 16;

export function initSession(boot) {
  const $ = boot.$;
  const mkEl = boot.mkEl;
  const announceStatus = boot.announceStatus;
  const resetHudAnnouncements = boot.resetHudAnnouncements;
  const clearBannerFieldError = boot.clearBannerFieldError;
  const showBannerError = boot.showBannerError;
  const saveSessionToken = boot.saveSessionToken;
  const clearSessionToken = boot.clearSessionToken;
  const apiFetch = boot.apiFetch;
  const writeLocalPrefs = boot.writeLocalPrefs;
  const saveProfilePrefs = boot.saveProfilePrefs;
  const updateAuthUI = boot.updateAuthUI;
  const loadLobbyStatus = boot.loadLobbyStatus;
  const startLobbyStatusLoop = boot.startLobbyStatusLoop;
  const stopLobbyStatusLoop = boot.stopLobbyStatusLoop;
  let WORLD_W = 1600, WORLD_H = 900;
  const mkColorDot = (cls, color) => {
    const dot = mkEl('span', cls);
    dot.setAttribute('aria-hidden', 'true');
    if (color) dot.style.backgroundColor = color;
    return dot;
  };

  let trackBaker = null, trackBakerPromise = null;
  let drawEditor = null, drawEditorPromise = null;
  let raceRenderer = null, raceRendererPromise = null;
  let qrPromise = null;

  const CAR_MODELS = [
    { id: 'f1', name: 'Formula 1', color: '#e11d2e' },
    { id: 'apollo', name: 'Apollo IE', color: '#a855f7' },
    { id: 'bugatti', name: 'Bugatti Chiron', color: '#2563eb' },
    { id: 'koenigsegg', name: 'Koenigsegg Jesko', color: '#f97316' },
    { id: 'mercedes', name: 'Mercedes-AMG GT', color: '#06b6d4' },
    { id: 'bmw', name: 'BMW M4 GT3', color: '#3b82f6' },
    { id: 'ferrari', name: 'Ferrari SF90', color: '#dc2626' },
    { id: 'porsche', name: 'Porsche 911 GT3', color: '#22c55e' }
  ];
  const CAR_MODEL_BY_ID = Object.fromEntries(CAR_MODELS.map(m => [m.id, m]));
  const IMG_ASSETS = { cars: {}, textures: {}, props: {} };
  const ASSET_LOAD_STATE = new Map();
  const SHARED_TRACK_ASSETS = { textures: ['asphalt', 'gravel'], props: [] };
  const BIOME_ASSET_MANIFEST = {
    europe: { textures: ['grass'], props: ['tree1', 'tree2'] },
    desert: { textures: ['sand'], props: ['palm'] },
    monaco: { textures: ['plaza', 'water'], props: ['yacht', 'palm', 'building'] }
  };
  function getActiveBiome() {
    const inRace = screens.race && screens.race.classList.contains('active');
    return (inRace ? (raceMeta.biome || lobbyState.biome) : lobbyState.biome) || 'europe';
  }
  function isAssetUsedByBiome(bucket, key, biome) {
    if (bucket !== 'textures' && bucket !== 'props') return false;
    if (SHARED_TRACK_ASSETS[bucket].includes(key)) return true;
    const manifest = BIOME_ASSET_MANIFEST[biome] || BIOME_ASSET_MANIFEST.europe;
    return manifest[bucket].includes(key);
  }
  let rebakeAssetsTimer = null;
  const pendingRebakeAssets = [];
  function scheduleTrackRebake(bucket, key) {
    if (!trackData) return;
    if (bucket && key) {
      if (!isAssetUsedByBiome(bucket, key, getActiveBiome())) return;
      pendingRebakeAssets.push([bucket, key]);
    }
    if (rebakeAssetsTimer) return;
    rebakeAssetsTimer = setTimeout(() => {
      rebakeAssetsTimer = null;
      const queued = pendingRebakeAssets.splice(0);
      if (!trackData) return;
      const b = getActiveBiome();
      if (queued.length > 0 && !queued.some(([bk, k]) => isAssetUsedByBiome(bk, k, b))) return;
      if (trackBaker) {
        trackBaker.invalidateBakedWorld();
        const inRace = screens.race && screens.race.classList.contains('active');
        const w = (inRace ? (raceMeta.weather || lobbyState.weather) : lobbyState.weather) || 'sunny';
        trackBaker.bakeRealistic3DTrack(trackData, w, b);
        if (!inRace) trackBaker.drawTrackPreview(lobbyTrackCanvas, trackData);
      }
    }, 50);
  }
  function preloadImageAsset(bucket, key, url, triggersRebake) {
    if (ASSET_LOAD_STATE.has(url)) return;
    ASSET_LOAD_STATE.set(url, 'loading');
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      ASSET_LOAD_STATE.set(url, 'loaded');
      IMG_ASSETS[bucket][key] = img;
      if (bucket === 'cars' && raceRenderer) raceRenderer.clearCarSpriteCache();
      if (triggersRebake) scheduleTrackRebake(bucket, key);
    };
    img.onerror = () => {
      ASSET_LOAD_STATE.delete(url);
    };
    img.src = url;
  }
  function ensureCarSpritesLoaded() {
    for (const m of CAR_MODELS) preloadImageAsset('cars', m.id, `/assets/cars/${m.id}.webp`, false);
  }
  function ensureBiomeAssetsLoaded(biome) {
    const b = BIOME_ASSET_MANIFEST[biome] ? biome : 'europe';
    const manifest = BIOME_ASSET_MANIFEST[b];
    for (const t of SHARED_TRACK_ASSETS.textures) preloadImageAsset('textures', t, `/assets/textures/${t}.webp`, true);
    for (const p of SHARED_TRACK_ASSETS.props) preloadImageAsset('props', p, `/assets/props/${p}.webp`, true);
    for (const t of manifest.textures) preloadImageAsset('textures', t, `/assets/textures/${t}.webp`, true);
    for (const p of manifest.props) preloadImageAsset('props', p, `/assets/props/${p}.webp`, true);
  }
  const MODE_NAMES = { time: 'Časovka', elimination: 'Vyřazování', explosion: 'Výbuch' };
  const MODE_RULE_CAPTIONS = {
    time: 'Časovka: 3 kola na nejlepší celkový čas.',
    elimination: 'Vyřazování: po každém kole vypadávají poslední auta, dokud nezůstane vítěz.',
    explosion: 'Výbuch: při srážce dvou aut vybouchne to, které bylo v aktuálním kole déle mimo trať.'
  };
  const SOLO_MODE_RULE_CAPTION = 'Časovka: 3 kola na nejlepší celkový čas (Vyřazování a Výbuch odemkneš přidáním botů).';
  const SPEED_NAMES = { slow: 'Pomalé', normal: 'Normální', fast: 'Rychlé' };
  const WEATHER_NAMES = { sunny: 'Slunečno', rain: 'Déšť', foggy: 'Mlha' };
  const BIOME_NAMES = { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' };
  const MAP_NAMES = { standard: 'Standardní', large: 'Velká' };
  
  const screens = { join: $('joinScreen'), lobby: $('lobbyScreen'), draw: $('drawScreen'), race: $('raceScreen'), finish: $('finishScreen') };
  const qrModal = $('qrModal');
  const qrBtn = $('qrBtn');
  const closeQrBtn = $('closeQrBtn');
  let restoreQrFocus = false;
  function closeQrModal(shouldRestoreFocus = true) {
    if (!qrModal) return;
    restoreQrFocus = shouldRestoreFocus;
    qrModal.classList.remove('open');
    if (typeof qrModal.close === 'function' && qrModal.open) {
      qrModal.close();
    } else if (shouldRestoreFocus && screens.lobby.classList.contains('active') && isElementFocusable(qrBtn)) {
      qrBtn.focus();
      restoreQrFocus = false;
    }
  }
  function isElementFocusable(el) {
    if (!el || !el.isConnected || el.disabled) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  }
  const SCREEN_FOCUS_TARGETS = {
    join: () => $('playerNameInput'),
    lobby: () => screens.lobby.querySelector('h1'),
    draw: () => screens.draw.querySelector('.preset-track-btn'),
    race: () => screens.race,
    finish: () => $('finishTitle')
  };
  function showScreen(name, focusTarget) {
    if (name !== 'lobby' && qrModal && (qrModal.open || qrModal.classList.contains('open'))) {
      closeQrModal(false);
    }
    if (typeof resetHudExitConfirm === 'function') resetHudExitConfirm();
    if (name !== 'race' && typeof closeRaceMenu === 'function') closeRaceMenu(false);
    if (name === 'join' || name === 'lobby' || name === 'finish') {
      serverState = null;
    }
    for (const k of Object.keys(screens)) screens[k].classList.toggle('active', k === name);
    if (typeof syncLobbyNoticeAnnouncements === 'function') syncLobbyNoticeAnnouncements(name === 'lobby');
    if (name !== 'race') {
      if (raceRenderer) raceRenderer.clearDrivingInputs();
      if (typeof resetHudAnnouncements === 'function') resetHudAnnouncements();
      if (typeof resetRaceFeelState === 'function') resetRaceFeelState();
      if (typeof Haptics !== 'undefined') Haptics.stop();
      if (raceRenderer) raceRenderer.resetLeaderboard();
      if (typeof updateEngineSound === 'function') updateEngineSound(0, false, false);
      if (typeof updateRainSound === 'function') updateRainSound('sunny', false);
      if (hudWrongWay) hudWrongWay.style.display = 'none';
    } else if (typeof stopSoundPresetPreview === 'function') {
      stopSoundPresetPreview();
    }
    if (name !== 'draw') {
      if (drawEditor) drawEditor.onLeaveDrawScreen();
    }
    if (name !== 'finish') {
      if (typeof announceStatus === 'function') announceStatus('', 'polite', { key: 'finishStatus' });
    }
    if (name === 'join') {
      if (typeof loadLobbyStatus === 'function') loadLobbyStatus();
    } else if (name === 'lobby') {
      screens.lobby.scrollTop = 0;
      ensureCarSpritesLoaded();
      renderCarModelGrid();
      if (lobbyState.biome) ensureBiomeAssetsLoaded(lobbyState.biome);
      requestTrackPreview(trackData);
    } else if (name === 'draw') {
      if (drawEditor) drawEditor.onEnterDrawScreen();
    } else if (name === 'race') {
      ensureCarSpritesLoaded();
      ensureBiomeAssetsLoaded(raceMeta.biome || lobbyState.biome || 'europe');
      if (raceRenderer) { raceRenderer.resizeRaceCanvas(); } else { loadRaceRendererModule().then((rr) => { rr.resizeRaceCanvas(); rr.updateGasVisual(); syncClientLoops(); }).catch(() => {}); }
      if (raceRenderer) raceRenderer.updateGasVisual();
    } else if (name === 'finish') {
      screens.finish.scrollTop = 0;
    }
    syncClientLoops();
    const activeScreen = screens[name];
    if (!activeScreen) return;
    const explicitTarget = (focusTarget && activeScreen.contains(focusTarget) && isElementFocusable(focusTarget)) ? focusTarget : null;
    const defaultTarget = SCREEN_FOCUS_TARGETS[name] ? SCREEN_FOCUS_TARGETS[name]() : null;
    const target = explicitTarget || (isElementFocusable(defaultTarget) ? defaultTarget : null);
    if (target) target.focus({ preventScroll: true });
  }

  let ws = null, myId = null, isHost = false, myColor = '#e11d2e';
  let reconnectTimer = null, reconnectAttempts = 0, pendingTrackSave = false, intentionalLeave = false;
  let hudExitConfirm = null;
  let trackData = null, trackDataMapSize = null, showFpsDebug = false;
  let lobbyState = { players: [], mode: 'time', speed: 'normal', weather: 'sunny', biome: null, mapSize: 'standard', hasTrack: false, activePreset: null, phase: 'lobby' };
  let raceMeta = { mode: 'time', speed: 'normal', weather: 'sunny', biome: null, mapSize: 'standard', worldW: 1600, worldH: 900, isQualifying: false, lapsTarget: 3, players: new Map() };
  const knownCars = new Map();
  let lastStateQual = null;
  let serverState = null, renderCars = new Map(), goBannerUntil = 0;
  const CAM_SHAKE_MAX_PX = 10, CAM_TRAUMA_DECAY = 2.6, COLLISION_TRAUMA = 0.45, EXPLOSION_TRAUMA = 0.95;
  let camTrauma = 0, camShakePhase = 0;
  const LAP_TOAST_DURATION_MS = 1800;
  const lapTrackState = { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false };
  let lapToastTimer = null;
  const snapRing = Array.from({ length: SNAP_BUFFER_MAX }, () => ({ t: 0, cars: new Map() }));
  let snapHead = 0, snapCount = 0;
  const snapAt = (i) => snapRing[(snapHead + i) % SNAP_BUFFER_MAX];
  let stateMsgCount = 0, stateMsgWindowStart = performance.now(), statesPerSecond = 0;

  const AUTO_GAS_KEY = 'f1DrivingAutoGasV11';
  const CONTROL_MODE_KEY = 'f1DrivingControlModeV1';
  const CONTROL_MODES = ['manual', 'auto_gas', 'one_thumb'];
  const CONTROL_MODE_LABELS = { manual: 'Manuální', auto_gas: 'Auto-plyn', one_thumb: 'Jedním palcem' };
  const HAND_LAYOUT_KEY = 'f1DrivingHandLayoutV1';
  let controlMode = 'manual', autoGasEnabled = false, hapticsEnabled = true, handLayout = 'left';
  let cachedWheelSize = 140;
  const joinError = $('joinError'), lobbyError = $('lobbyError'), lobbyInfo = $('lobbyInfo'), drawError = $('drawError');
  const playerNameInput = $('playerNameInput'), joinBtn = $('joinBtn');
  const playerCountLabel = $('playerCountLabel'), playersList = $('playersList');
  const trackStatusLabel = $('trackStatusLabel'), lobbyTrackCanvas = $('lobbyTrackCanvas');
  const hostLobbyControls = $('hostLobbyControls'), guestLobbyNotice = $('guestLobbyNotice');
  const openDrawBtn = $('openDrawBtn'), startRaceBtn = $('startRaceBtn');
  const countdownBanner = $('countdownBanner'), steeringWheel = $('steeringWheel'), wheelModeCue = $('wheelModeCue'), gasPedal = $('gasPedal');
  const hudWrongWay = $('hudWrongWay'), hudLapToast = $('hudLapToast');
  const startLightsEl = $('startLights'), resultsList = $('resultsList');
  const backToLobbyBtn = $('backToLobbyBtn'), finishGuestWait = $('finishGuestWait'), soundToggleBtn = $('soundToggleBtn'), autoGasBtn = $('autoGasBtn'), hapticsToggleBtn = $('hapticsToggleBtn'), handLayoutBtn = $('handLayoutBtn'), hudExitBtn = $('hudExitBtn');
  const raceQuickMenu = $('raceQuickMenu'), raceMenuBtn = $('raceMenuBtn'), raceMenuPopover = $('raceMenuPopover');
  let raceMenuOpen = false;
  const favTrackNameEl = $('favTrackName'), favTrackPublicEl = $('favTrackPublic'), saveFavBtn = $('saveFavBtn');
  const myTracksListEl = $('myTracksList'), publicTracksListEl = $('publicTracksList');

  function normalizeAngle(a) {
    if (!Number.isFinite(a)) return 0;
    a %= TAU;
    if (a > Math.PI) a -= TAU; else if (a < -Math.PI) a += TAU;
    return a === 0 ? 0 : a;
  }
  function lerpAngle(from, to, t) { return normalizeAngle(from + normalizeAngle(to - from) * t); }
  function formatRaceTime(sec) {
    const s = Math.max(0, Number(sec) || 0), mins = Math.floor(s / 60), rem = (s % 60).toFixed(1);
    return mins + ':' + (rem < 10 ? '0' + rem : rem);
  }

  function createInlineConfirm(config) {
    const button = config && config.button;
    if (!button) return { isArmed: () => false, reset() {}, cancel() {} };
    let armed = false;
  
    function applyDefaultState() {
      button.textContent = typeof config.getDefaultText === 'function' ? config.getDefaultText() : '';
      if (config.armedClass) button.classList.remove(config.armedClass);
      const defaultAria = typeof config.getDefaultAriaLabel === 'function' ? config.getDefaultAriaLabel() : null;
      if (defaultAria) button.setAttribute('aria-label', defaultAria);
      else button.removeAttribute('aria-label');
    }
  
    function reset(announce = false) {
      const wasArmed = armed;
      armed = false;
      applyDefaultState();
      if (wasArmed && announce) {
        const msg = typeof config.getCancelAnnouncement === 'function' ? config.getCancelAnnouncement() : '';
        if (msg) announceStatus(msg, 'polite', { repeat: true });
      }
    }
  
    function arm() {
      armed = true;
      button.textContent = typeof config.getArmedText === 'function' ? config.getArmedText() : (config.armedText || 'Potvrdit?');
      if (config.armedClass) button.classList.add(config.armedClass);
      const armedAria = typeof config.getArmedAriaLabel === 'function' ? config.getArmedAriaLabel() : null;
      if (armedAria) button.setAttribute('aria-label', armedAria);
      const msg = typeof config.getArmAnnouncement === 'function' ? config.getArmAnnouncement() : '';
      if (msg) announceStatus(msg, 'polite', { repeat: true });
    }
  
    button.addEventListener('click', () => {
      if (!armed) {
        if (typeof config.canArm === 'function' && !config.canArm()) return;
        arm();
        return;
      }
      reset(false);
      if (typeof config.onConfirm === 'function') config.onConfirm();
    });
  
    button.addEventListener('blur', () => {
      if (armed) reset(true);
    });
  
    window.addEventListener('keydown', (e) => {
      if (armed && e.key === 'Escape') {
        e.preventDefault();
        reset(true);
      }
    });
  
    document.addEventListener('pointerdown', (e) => {
      if (armed && e.target && !button.contains(e.target)) {
        reset(true);
      }
    }, true);
  
    return {
      isArmed: () => armed,
      reset,
      cancel: () => reset(true)
    };
  }
  
  function syncFinishStatusAnnouncement() {
    const finishActive = Boolean(screens && screens.finish && screens.finish.classList && screens.finish.classList.contains('active'));
    if (finishActive) {
      const qualNoteEl = $('qualNote');
      if (qualNoteEl && qualNoteEl.style.display !== 'none') {
        return announceStatus(qualNoteEl.textContent, 'polite', { key: 'finishStatus' });
      }
      if (!isHost && finishGuestWait && finishGuestWait.style.display !== 'none') {
        return announceStatus(finishGuestWait.textContent, 'polite', { key: 'finishStatus' });
      }
    }
    return announceStatus('', 'polite', { key: 'finishStatus' });
  }
  
  function syncLobbyNoticeAnnouncements(lobbyActive = Boolean(screens.lobby && screens.lobby.classList.contains('active'))) {
    const guestEl = guestLobbyNotice || $('guestLobbyNotice');
    const soloEl = $('soloNote');
    const guestVisible = Boolean(lobbyActive && guestEl && guestEl.style.display !== 'none');
    const soloVisible = Boolean(lobbyActive && soloEl && soloEl.style.display !== 'none');
    announceStatus(guestVisible ? guestEl.textContent : '', 'polite', { key: 'lobbyGuestNotice' });
    announceStatus(soloVisible ? soloEl.textContent : '', 'polite', { key: 'lobbySoloNote' });
  }
  

  function showLobbyInfo(msg) {
    lobbyInfo.textContent = msg || '';
    lobbyInfo.style.display = msg ? 'block' : 'none';
    if (msg) {
      announceStatus(msg, 'polite', { repeat: true });
      setTimeout(() => { if (lobbyInfo.textContent === msg) lobbyInfo.style.display = 'none'; }, 3000);
    }
  }
  const HAPTICS_STORAGE_KEY = 'f1DrivingHapticsV1';
  const HAPTICS_LEGACY_STORAGE_KEY = 'f1DrivingHapticsV11';
  const KERB_CURV_THRESH = 0.11;
  const KERB_INNER_SQ = (ROAD_HALF - 14) * (ROAD_HALF - 14);
  const KERB_OUTER_SQ = (ROAD_HALF + 10) * (ROAD_HALF + 10);
  const KERB_MIN_SPEED_KMH = 25;
  
  function isKerbAtPoint(bestIdx, bestDSq, curv) {
    if (!curv || bestIdx < 0 || bestIdx >= curv.length) return false;
    if (Math.abs(curv[bestIdx]) < KERB_CURV_THRESH) return false;
    return bestDSq >= KERB_INNER_SQ && bestDSq <= KERB_OUTER_SQ;
  }
  
  function detectKerbContact(x, y, speedKmh, isOff, center, curv) {
    if (isOff || (Number(speedKmh) || 0) < KERB_MIN_SPEED_KMH || !center || !curv || center.length === 0 || curv.length !== center.length) return false;
    let bestDSq = Infinity, bestIdx = -1;
    for (let i = 0; i < center.length; i++) {
      const dx = center[i].x - x, dy = center[i].y - y;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDSq) { bestDSq = dSq; bestIdx = i; }
    }
    return isKerbAtPoint(bestIdx, bestDSq, curv);
  }
  
  const tactileRimState = { rimKey: null, rimRgb: '', borderHex: '', alpha: 0, peakAlpha: 0, startedAt: 0, durationMs: 0 };
  const tactileRimCache = new Map();
  let tactileWheelTimer = null, tactileStartTimer = null, tactileGoTimer = null, tactileFinishTimer = null;
  
  function clearTactileVisuals() {
    tactileRimState.rimKey = null;
    tactileRimState.alpha = 0;
    tactileRimState.durationMs = 0;
    if (tactileWheelTimer !== null) { clearTimeout(tactileWheelTimer); tactileWheelTimer = null; }
    if (tactileStartTimer !== null) { clearTimeout(tactileStartTimer); tactileStartTimer = null; }
    if (tactileGoTimer !== null) { clearTimeout(tactileGoTimer); tactileGoTimer = null; }
    if (tactileFinishTimer !== null) { clearTimeout(tactileFinishTimer); tactileFinishTimer = null; }
    if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
      steeringWheel.classList.remove('tactile-kerb', 'tactile-slipstream', 'tactile-lap', 'tactile-lap-record');
    }
    if (typeof startLightsEl !== 'undefined' && startLightsEl && startLightsEl.classList) startLightsEl.classList.remove('tactile-pulse');
    if (typeof countdownBanner !== 'undefined' && countdownBanner && countdownBanner.classList) countdownBanner.classList.remove('tactile-go');
    if (typeof screens !== 'undefined' && screens && screens.finish && screens.finish.classList) screens.finish.classList.remove('tactile-finish');
  }
  
  function emitTactileVisual(eventKind, spec, nowMs, reducedMotion) {
    const durationMs = reducedMotion ? Math.max(spec.durationMs, 360) : spec.durationMs;
    tactileRimState.rimKey = spec.rimKey;
    tactileRimState.rimRgb = spec.rimRgb;
    tactileRimState.borderHex = spec.borderHex;
    tactileRimState.peakAlpha = reducedMotion ? 0.78 : spec.peakAlpha;
    tactileRimState.alpha = tactileRimState.peakAlpha;
    tactileRimState.startedAt = nowMs;
    tactileRimState.durationMs = durationMs;
  
    if (spec.wheelClass && typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
      steeringWheel.classList.remove('tactile-kerb', 'tactile-slipstream', 'tactile-lap', 'tactile-lap-record');
      steeringWheel.classList.add(spec.wheelClass);
      if (tactileWheelTimer !== null) clearTimeout(tactileWheelTimer);
      tactileWheelTimer = setTimeout(() => {
        tactileWheelTimer = null;
        if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
          steeringWheel.classList.remove('tactile-kerb', 'tactile-slipstream', 'tactile-lap', 'tactile-lap-record');
        }
      }, durationMs);
    }
  
    if (eventKind === 'startGo' && typeof countdownBanner !== 'undefined' && countdownBanner && countdownBanner.classList) {
      countdownBanner.classList.add('tactile-go');
      if (tactileGoTimer !== null) clearTimeout(tactileGoTimer);
      tactileGoTimer = setTimeout(() => {
        tactileGoTimer = null;
        if (typeof countdownBanner !== 'undefined' && countdownBanner && countdownBanner.classList) countdownBanner.classList.remove('tactile-go');
      }, 520);
    } else if (eventKind === 'startLight' && typeof startLightsEl !== 'undefined' && startLightsEl && startLightsEl.classList) {
      startLightsEl.classList.add('tactile-pulse');
      if (tactileStartTimer !== null) clearTimeout(tactileStartTimer);
      tactileStartTimer = setTimeout(() => {
        tactileStartTimer = null;
        if (typeof startLightsEl !== 'undefined' && startLightsEl && startLightsEl.classList) startLightsEl.classList.remove('tactile-pulse');
      }, durationMs);
    } else if (eventKind === 'finish' && typeof screens !== 'undefined' && screens && screens.finish && screens.finish.classList) {
      screens.finish.classList.add('tactile-finish');
      if (tactileFinishTimer !== null) clearTimeout(tactileFinishTimer);
      tactileFinishTimer = setTimeout(() => {
        tactileFinishTimer = null;
        if (typeof screens !== 'undefined' && screens && screens.finish && screens.finish.classList) screens.finish.classList.remove('tactile-finish');
      }, Math.max(durationMs, 900));
    }
  }
  
  function emitTactileAudio(eventKind, options) {
    if (eventKind === 'kerb') {
      if (typeof playNoiseBurst === 'function') playNoiseBurst(0.055, 0.08, 340);
      if (typeof playTone === 'function') playTone(115, 0.05, 'triangle', 0.055, 0);
      return true;
    }
    if (eventKind === 'slipstream') {
      if (typeof playTone === 'function') playTone(520, 0.075, 'sine', 0.05, 0);
      if (typeof playNoiseBurst === 'function') playNoiseBurst(0.07, 0.045, 1600);
      return true;
    }
    if (eventKind === 'finish' && !(options && options.reconnected)) {
      if (typeof playTone === 'function') {
        playTone(880, 0.08, 'triangle', 0.055, 0);
        playTone(1046, 0.11, 'sine', 0.055, 0.06);
      }
      return true;
    }
    return false;
  }
  
  function createHapticsManager(opts = {}) {
    const nav = opts.navigatorRef !== undefined ? opts.navigatorRef : (typeof navigator !== 'undefined' ? navigator : null);
    const storage = opts.storageRef !== undefined ? opts.storageRef : (typeof localStorage !== 'undefined' ? localStorage : null);
    const getNow = typeof opts.getNow === 'function' ? opts.getNow : () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const storageKey = opts.storageKey || HAPTICS_STORAGE_KEY;
    const legacyStorageKey = opts.legacyStorageKey !== undefined ? opts.legacyStorageKey : HAPTICS_LEGACY_STORAGE_KEY;
    const onModeChange = typeof opts.onModeChange === 'function' ? opts.onModeChange : null;
    const getSoundOn = typeof opts.isSoundOn === 'function' ? opts.isSoundOn : () => false;
    const getAudioActive = typeof opts.isAudioActive === 'function' ? opts.isAudioActive : () => false;
    const onVisual = typeof opts.onVisual === 'function' ? opts.onVisual : null;
    const onAudio = typeof opts.onAudio === 'function' ? opts.onAudio : null;
    const onClearVisuals = typeof opts.onClearVisuals === 'function' ? opts.onClearVisuals : null;
    const GLOBAL_MIN_SPACING_MS = 120;
    const LIGHT_SCALE = 0.6;
    const MODE_LABELS = { off: 'Vypnuto', light: 'Jemné', full: 'Plné' };
    const MODE_ORDER = ['full', 'light', 'off'];
    const EVENTS = {
      explosion:  { priority: 100, cooldownMs: 600,  pattern: [120, 40, 180],     rimKey: 'explosion',  rimRgb: '239,68,68',  borderHex: '#ef4444', peakAlpha: 0.95, durationMs: 560 },
      finish:     { priority: 90,  cooldownMs: 1000, pattern: [45, 35, 45, 35, 90], rimKey: 'finish',    rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.88, durationMs: 700 },
      collision:  { priority: 80,  cooldownMs: 250,  pattern: [28],               rimKey: 'collision',  rimRgb: '251,146,60', borderHex: '#fb923c', peakAlpha: 0.82, durationMs: 320 },
      startGo:    { priority: 75,  cooldownMs: 800,  pattern: [70],               rimKey: 'startGo',    rimRgb: '34,197,94',  borderHex: '#22c55e', peakAlpha: 0.75, durationMs: 420 },
      lapRecord:  { priority: 65,  cooldownMs: 500,  pattern: [30, 30, 50],       rimKey: 'lapRecord',  rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.82, durationMs: 480, wheelClass: 'tactile-lap-record' },
      lapFinal:   { priority: 62,  cooldownMs: 500,  pattern: [35, 30, 35],       rimKey: 'lapFinal',   rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.78, durationMs: 460, wheelClass: 'tactile-lap-record' },
      lap:        { priority: 60,  cooldownMs: 500,  pattern: [30],               rimKey: 'lap',        rimRgb: '34,197,94',  borderHex: '#22c55e', peakAlpha: 0.75, durationMs: 440, wheelClass: 'tactile-lap' },
      startLight: { priority: 50,  cooldownMs: 150,  pattern: [18],               rimKey: 'startLight', rimRgb: '255,77,90',  borderHex: '#ff4d5a', peakAlpha: 0.65, durationMs: 280 },
      slipstream: { priority: 40,  cooldownMs: 400,  pattern: [18, 24, 18],       rimKey: 'slipstream', rimRgb: '56,189,248', borderHex: '#38bdf8', peakAlpha: 0.68, durationMs: 420, wheelClass: 'tactile-slipstream' },
      offTrack:   { priority: 30,  cooldownMs: 700,  pattern: [22, 20, 14],       rimKey: 'offTrack',   rimRgb: '220,38,38',  borderHex: '#dc2626', peakAlpha: 0.72, durationMs: 380 },
      kerb:       { priority: 20,  cooldownMs: 250,  pattern: [12, 16, 12],       rimKey: 'kerb',       rimRgb: '245,158,11', borderHex: '#f59e0b', peakAlpha: 0.62, durationMs: 240, wheelClass: 'tactile-kerb' }
    };
  
    function normalizeMode(raw) {
      if (typeof raw !== 'string') return null;
      const v = raw.trim().toLowerCase();
      if (v === 'off' || v === 'vypnuto') return 'off';
      if (v === 'light' || v === 'jemné' || v === 'jemne') return 'light';
      if (v === 'full' || v === 'plné' || v === 'plne') return 'full';
      return null;
    }
  
    function resolveEventKind(event, options) {
      if (event === 'startLight' && options && options.kind === 'go') return 'startGo';
      if (event === 'lap' && options && options.cue === 'record') return 'lapRecord';
      if (event === 'lap' && options && options.cue === 'final') return 'lapFinal';
      return event;
    }
  
    let reducedMotion = Boolean(typeof opts.isReducedMotion === 'function' ? opts.isReducedMotion() : opts.isReducedMotion);
    let hasExplicitPref = false;
    let mode = reducedMotion ? 'off' : 'full';
    let lastActiveMode = 'full';
    try {
      if (storage && typeof storage.getItem === 'function') {
        const saved = normalizeMode(storage.getItem(storageKey));
        if (saved) {
          mode = saved;
          hasExplicitPref = true;
          if (saved === 'full' || saved === 'light') lastActiveMode = saved;
        } else if (legacyStorageKey) {
          const legacy = storage.getItem(legacyStorageKey);
          if (legacy === 'false') {
            mode = 'off';
            hasExplicitPref = true;
            if (typeof storage.setItem === 'function') storage.setItem(storageKey, 'off');
          } else if (legacy === 'true') {
            mode = 'full';
            lastActiveMode = 'full';
            hasExplicitPref = true;
            if (typeof storage.setItem === 'function') storage.setItem(storageKey, 'full');
          }
        }
      }
    } catch {}
  
    let lastTriggerAt = -Infinity;
    let activeUntil = 0;
    let activePriority = 0;
    const lastEventAt = Object.create(null);
  
    function isSupported() {
      return Boolean(nav && typeof nav.vibrate === 'function');
    }
  
    function isMotorEnabled() {
      return mode !== 'off';
    }
  
    function isVisualEnabled() {
      return mode !== 'off' || (reducedMotion && !hasExplicitPref);
    }
  
    function scalePattern(base, curMode) {
      if (curMode !== 'light') return base.slice();
      const out = new Array(base.length);
      for (let i = 0; i < base.length; i++) {
        out[i] = Math.max(8, Math.round(base[i] * LIGHT_SCALE));
      }
      return out;
    }
  
    function patternDuration(pat) {
      let total = 0;
      for (let i = 0; i < pat.length; i++) total += pat[i];
      return total;
    }
  
    function stop() {
      const wasActive = activeUntil > 0;
      activeUntil = 0;
      activePriority = 0;
      if (wasActive && isSupported()) {
        try { nav.vibrate(0); } catch {}
      }
    }
  
    function reset() {
      stop();
      lastTriggerAt = -Infinity;
      for (const k of Object.keys(lastEventAt)) delete lastEventAt[k];
      if (onClearVisuals) onClearVisuals();
    }
  
    function getMode() {
      return mode;
    }
  
    function getLastActiveMode() {
      return lastActiveMode;
    }
  
    function getLabel(m = mode) {
      return MODE_LABELS[m] || MODE_LABELS.full;
    }
  
    function setMode(nextRaw, persist = true) {
      const next = normalizeMode(nextRaw);
      if (!next) return mode;
      mode = next;
      if (mode === 'full' || mode === 'light') lastActiveMode = mode;
      if (persist) {
        hasExplicitPref = true;
        try {
          if (storage && typeof storage.setItem === 'function') storage.setItem(storageKey, mode);
        } catch {}
      }
      if (mode === 'off') {
        stop();
        if (!isVisualEnabled() && onClearVisuals) onClearVisuals();
      }
      if (onModeChange) onModeChange(mode);
      return mode;
    }
  
    function setEnabled(enabled, persist = true) {
      if (enabled) {
        const target = mode !== 'off' ? mode : (lastActiveMode === 'light' ? 'light' : 'full');
        return setMode(target, persist);
      }
      return setMode('off', persist);
    }
  
    function cycleMode() {
      const idx = MODE_ORDER.indexOf(mode);
      const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
      return setMode(next, true);
    }
  
    function onReducedMotionChange(isReduced) {
      reducedMotion = Boolean(isReduced);
      if (reducedMotion) {
        stop();
        if (!hasExplicitPref && mode !== 'off') {
          mode = 'off';
          if (onModeChange) onModeChange(mode);
        }
      } else if (!hasExplicitPref && mode === 'off') {
        mode = lastActiveMode === 'light' ? 'light' : 'full';
        if (onModeChange) onModeChange(mode);
      }
    }
  
    function dispatch(event, options = {}) {
      const eventKind = resolveEventKind(event, options);
      const spec = EVENTS[eventKind];
      if (!spec) {
        return { fired: false, reason: 'unknown', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
      }
      if (!isVisualEnabled()) {
        return { fired: false, reason: 'disabled', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
      }
  
      const now = (options && typeof options.now === 'number' && Number.isFinite(options.now)) ? options.now : getNow();
      const prevEventAt = lastEventAt[eventKind];
      if (prevEventAt !== undefined && (now - prevEventAt) < spec.cooldownMs) {
        return { fired: false, reason: 'throttled', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
      }
  
      const hasNativeVibrate = isSupported();
      const motorAllowed = isMotorEnabled() && hasNativeVibrate;
      const soundEnabled = Boolean(getSoundOn());
      const shouldEmitVisual = !hasNativeVibrate || reducedMotion || !soundEnabled;
      let vibrated = false;
      let motorBlocked = false;
  
      if (motorAllowed) {
        const inGlobalWindow = (now - lastTriggerAt) < GLOBAL_MIN_SPACING_MS;
        const isMotorBusy = now < activeUntil;
        if ((inGlobalWindow || isMotorBusy) && spec.priority <= activePriority) {
          motorBlocked = true;
        } else {
          const pat = scalePattern(spec.pattern, mode);
          try {
            nav.vibrate(pat);
            vibrated = true;
            lastTriggerAt = now;
            activePriority = spec.priority;
            activeUntil = now + patternDuration(pat);
          } catch {
            vibrated = false;
          }
        }
      }
  
      if (motorBlocked && !shouldEmitVisual) {
        return { fired: false, reason: 'throttled', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
      }
  
      lastEventAt[eventKind] = now;
  
      let visual = false;
      if (shouldEmitVisual) {
        visual = true;
        if (onVisual) onVisual(eventKind, spec, now, reducedMotion, options);
      }
  
      let audio = false;
      if (getAudioActive() && onAudio) {
        audio = Boolean(onAudio(eventKind, options));
      }
  
      return { fired: true, event: eventKind, vibrated, visual, audio, reducedMotion };
    }
  
    function trigger(eventKind, nowOverride) {
      const optsArg = typeof nowOverride === 'number' ? { now: nowOverride } : undefined;
      return dispatch(eventKind, optsArg).vibrated;
    }
  
    return {
      dispatch,
      trigger,
      setMode,
      setEnabled,
      getMode,
      getLastActiveMode,
      getLabel,
      cycleMode,
      isSupported,
      isMotorEnabled,
      isVisualEnabled,
      stop,
      reset,
      onReducedMotionChange,
      EVENTS,
      GLOBAL_MIN_SPACING_MS
    };
  }
  
  function resetTactileFeedbackState() {
    if (raceRenderer) raceRenderer.resetRaceRenderState();
    if (typeof Haptics !== 'undefined' && Haptics && typeof Haptics.reset === 'function') {
      Haptics.reset();
    } else {
      clearTactileVisuals();
    }
  }
  
  function triggerTactileFeedback(event, options = {}) {
    if (typeof Haptics !== 'undefined' && Haptics && typeof Haptics.dispatch === 'function') {
      return Haptics.dispatch(event, options);
    }
    return { fired: false, reason: 'disabled', event, vibrated: false, visual: false, audio: false, reducedMotion: Boolean(boot.getPrefersReducedMotion()) };
  }
  
  function syncHapticsToggleUI(mode) {
    const m = mode || (typeof Haptics !== 'undefined' ? Haptics.getMode() : 'full');
    const label = m === 'off' ? 'Vypnuto' : (m === 'light' ? 'Jemné' : 'Plné');
    hapticsEnabled = m !== 'off';
    document.querySelectorAll('.haptics-mode-btn').forEach(btn => {
      const active = btn.dataset && btn.dataset.hapticsMode === m;
      if (typeof setPressedState === 'function') setPressedState(btn, active);
      else {
        if (btn.classList) btn.classList.toggle('selected', active);
        if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(active));
      }
    });
    const visualsAllowed = typeof Haptics !== 'undefined' && typeof Haptics.isVisualEnabled === 'function'
      ? Haptics.isVisualEnabled()
      : hapticsEnabled;
    if (!visualsAllowed && typeof clearTactileVisuals === 'function') clearTactileVisuals();
    if (!hapticsToggleBtn) return;
    hapticsToggleBtn.textContent = `Vibrace: ${label}`;
    hapticsToggleBtn.setAttribute('aria-pressed', String(hapticsEnabled));
    hapticsToggleBtn.setAttribute('aria-label', `Vibrace: ${label} — přepnout intenzitu`);
    hapticsToggleBtn.dataset.hapticsMode = m;
  }
  
  const Haptics = createHapticsManager({
    isReducedMotion: () => boot.getPrefersReducedMotion(),
    isSoundOn: () => soundOn,
    isAudioActive: () => Boolean(soundOn && audioCtx && audioCtx.state !== 'suspended'),
    onVisual: emitTactileVisual,
    onAudio: emitTactileAudio,
    onClearVisuals: clearTactileVisuals,
    onModeChange: syncHapticsToggleUI
  });
  syncHapticsToggleUI(Haptics.getMode());
  function shadeHexColor(hex, pct) {
    const n = parseInt((hex || '#e11d2e').replace('#', ''), 16);
    const c = (sh) => Math.min(255, Math.max(0, ((n >> sh) & 0xff) + pct));
    return `rgb(${c(16)}, ${c(8)}, ${c(0)})`;
  }
  
  // Shared ARIA helpers for lobby controls
  function setPressedState(btn, pressed) {
    const isPressed = Boolean(pressed);
    btn.classList.toggle('selected', isPressed);
    btn.setAttribute('aria-pressed', String(isPressed));
  }
  
  const lobbyTabButtons = Array.from(document.querySelectorAll('#hostTabsBar .tab-btn'));
  const lobbyTabPanes = { race: $('tabRace'), settings: $('tabSettings'), tracks: $('tabTracks') };
  
  function activateLobbyTab(tabName, moveFocus = false) {
    let target = Object.prototype.hasOwnProperty.call(lobbyTabPanes, tabName) ? tabName : 'race';
    if (target === 'tracks' && !boot.getAppConfig().authEnabled) target = 'race';
    let activeBtn = null;
    for (const b of lobbyTabButtons) {
      const isActive = b.dataset.tab === target;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-selected', String(isActive));
      b.setAttribute('tabindex', isActive ? '0' : '-1');
      if (isActive) activeBtn = b;
    }
    for (const [key, pane] of Object.entries(lobbyTabPanes)) {
      if (pane) pane.classList.toggle('active', key === target);
    }
    if (moveFocus && activeBtn) activeBtn.focus();
    if (target === 'tracks') fetchCloudTracks();
  }
  
  function syncLobbyTabSemantics(hostMode = isHost) {
    const racePane = lobbyTabPanes.race || $('tabRace');
    if (!racePane) return;
    if (hostMode) {
      racePane.setAttribute('role', 'tabpanel');
      racePane.setAttribute('aria-labelledby', 'tabBtnRace');
    } else {
      racePane.removeAttribute('role');
      racePane.removeAttribute('aria-labelledby');
    }
  }
  
  lobbyTabButtons.forEach((btn) => {
    btn.addEventListener('click', () => activateLobbyTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      const visibleTabs = lobbyTabButtons.filter(b => !b.hidden);
      const idx = visibleTabs.indexOf(btn);
      if (idx === -1 || !visibleTabs.length) return;
      let nextIdx = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = visibleTabs.length - 1;
      if (nextIdx !== null) {
        e.preventDefault();
        activateLobbyTab(visibleTabs[nextIdx].dataset.tab, true);
      }
    });
  });
  
  const SOUND_PRESET_LABELS = { f1: 'F1', v8: 'V8', electro: 'Elektro' };
  function updatePersonalPrefsSummary() {
    const targets = [$('personalPrefsSummary'), $('guestPersonalPrefsSummary')].filter(Boolean);
    if (!targets.length) return;
    let curSound = 'f1';
    try { if (typeof boot.getSoundPreset() === 'string') curSound = boot.getSoundPreset(); } catch {}
    const soundLabel = SOUND_PRESET_LABELS[curSound] || 'F1';
    let curHand = 'left';
    try { if (typeof handLayout === 'string') curHand = handLayout; } catch {}
    const parts = [`Zvuk motoru: ${soundLabel}`, curHand === 'right' ? 'Volant vpravo' : 'Volant vlevo'];
    let curHapticsMode = (typeof hapticsEnabled === 'boolean' && hapticsEnabled) ? 'full' : 'off';
    try { if (typeof Haptics !== 'undefined' && typeof Haptics.getMode === 'function') curHapticsMode = Haptics.getMode(); } catch {}
    if (curHapticsMode === 'full') parts.push('Vibrace: Plné');
    else if (curHapticsMode === 'light') parts.push('Vibrace: Jemné');
    const curMode = (typeof controlMode === 'string' && CONTROL_MODE_LABELS[controlMode]) ? controlMode : (autoGasEnabled ? 'auto_gas' : 'manual');
    parts.push(CONTROL_MODE_LABELS[curMode] || 'Manuální');
    const text = parts.join(' · ');
    targets.forEach(el => { el.textContent = text; });
  }
  
  showFpsDebug = new URLSearchParams(window.location.search).get('debug') === '1';
  if ($('hudDebug')) $('hudDebug').style.display = showFpsDebug ? 'block' : 'none';
  
  const WASD_SHORTCUTS_KEY = 'f1DrivingWasdShortcutsV11';
  let wasdShortcutsEnabled = true;
  try {
    const storedWasd = localStorage.getItem(WASD_SHORTCUTS_KEY);
    if (storedWasd === 'false') wasdShortcutsEnabled = false;
    else if (storedWasd === 'true') wasdShortcutsEnabled = true;
  } catch {}
  
  function applyWasdShortcutsPref(persist = false) {
    if (!wasdShortcutsEnabled && raceRenderer) raceRenderer.clearDrivingInputs();
    if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
    if (persist) {
      try { localStorage.setItem(WASD_SHORTCUTS_KEY, String(wasdShortcutsEnabled)); } catch {}
    }
  }
  applyWasdShortcutsPref(false);
  
  function cycleControlMode() {
    const cur = (typeof controlMode === 'string' && CONTROL_MODES.includes(controlMode)) ? controlMode : (autoGasEnabled ? 'auto_gas' : 'manual');
    const nextIdx = (CONTROL_MODES.indexOf(cur) + 1) % CONTROL_MODES.length;
    controlMode = CONTROL_MODES[nextIdx];
    autoGasEnabled = controlMode === 'auto_gas';
    return controlMode;
  }
  function applyAutoGasPref(persist = false) {
    const mode = typeof controlMode === 'string'
      ? ((controlMode === 'auto_gas' || controlMode === 'one_thumb') ? controlMode : 'manual')
      : (autoGasEnabled ? 'auto_gas' : 'manual');
    autoGasEnabled = mode === 'auto_gas';
    const isOneThumb = mode === 'one_thumb';
    const modeLabel = mode === 'one_thumb' ? 'Jedním palcem' : (mode === 'auto_gas' ? 'Auto-plyn' : 'Manuální');
    document.querySelectorAll('.control-mode-btn').forEach(btn => {
      const active = btn.dataset && btn.dataset.controlMode === mode;
      if (typeof setPressedState === 'function') setPressedState(btn, active);
      else {
        if (btn.classList) btn.classList.toggle('selected', active);
        if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(active));
      }
    });
    if (screens.race) {
      screens.race.classList.toggle('auto-gas-active', autoGasEnabled);
      screens.race.classList.toggle('one-thumb-active', isOneThumb);
      if (screens.race.dataset) screens.race.dataset.controlMode = mode;
    }
    if (isOneThumb && raceRenderer) {
      raceRenderer.clearGasPointers();
    }
    if (typeof gasPedal !== 'undefined' && gasPedal) {
      gasPedal.hidden = isOneThumb;
    }
    if (autoGasBtn) {
      const stateEl = autoGasBtn.querySelector('.hud-toggle-state');
      if (stateEl) stateEl.textContent = `: ${modeLabel}`;
      autoGasBtn.setAttribute('aria-pressed', String(mode !== 'manual'));
      autoGasBtn.setAttribute('data-control-mode', mode);
      autoGasBtn.setAttribute('aria-label', `Plyn: ${modeLabel} — přepnout režim plynu`);
    }
    if (raceRenderer) raceRenderer.updateGasVisual();
    if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
    if (persist) {
      try {
        localStorage.setItem(AUTO_GAS_KEY, String(autoGasEnabled));
        if (typeof CONTROL_MODE_KEY === 'string') localStorage.setItem(CONTROL_MODE_KEY, mode);
      } catch {}
    }
  }
  document.querySelectorAll('.control-mode-btn').forEach(btn => btn.addEventListener('click', () => {
    const nextMode = btn.dataset.controlMode;
    if (nextMode === 'manual' || nextMode === 'auto_gas' || nextMode === 'one_thumb') {
      controlMode = nextMode;
      autoGasEnabled = controlMode === 'auto_gas';
      applyAutoGasPref(true);
    }
  }));
  applyAutoGasPref(false);
  
  function applyHapticsPref(modeOrPersist = false, persistOrAnnounce = false, announceArg = false) {
    let nextMode = null;
    let persist = false;
    let announce = false;
    if (typeof modeOrPersist === 'string') {
      nextMode = modeOrPersist;
      persist = Boolean(persistOrAnnounce);
      announce = Boolean(announceArg);
    } else {
      persist = Boolean(modeOrPersist);
      announce = Boolean(persistOrAnnounce);
    }
    if (typeof Haptics !== 'undefined') {
      if (nextMode) {
        Haptics.setMode(nextMode, persist);
      } else if (persist) {
        Haptics.setEnabled(hapticsEnabled, true);
      } else {
        syncHapticsToggleUI(Haptics.getMode());
      }
    } else {
      syncHapticsToggleUI(nextMode || (hapticsEnabled ? 'full' : 'off'));
    }
    if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
    if (announce) {
      const label = typeof Haptics !== 'undefined' ? Haptics.getLabel() : (hapticsEnabled ? 'Plné' : 'Vypnuto');
      announceStatus(`Vibrace: ${label}`, 'polite', { repeat: true });
    }
  }
  document.querySelectorAll('.haptics-mode-btn').forEach(btn => btn.addEventListener('click', () => {
    const nextMode = btn.dataset.hapticsMode;
    if (nextMode === 'full' || nextMode === 'light' || nextMode === 'off') {
      applyHapticsPref(nextMode, true, true);
    }
  }));
  applyHapticsPref(false);
  
  function applyHandLayoutPref(persist = false, resetSteering = false) {
    handLayout = handLayout === 'right' ? 'right' : 'left';
    const isRight = handLayout === 'right';
    if (screens.race) {
      screens.race.classList.toggle('controls-swapped', isRight);
      screens.race.dataset.hand = handLayout;
    }
    document.querySelectorAll('.hand-layout-btn').forEach(b => {
      setPressedState(b, b.dataset.handLayout === handLayout);
    });
    if (handLayoutBtn) {
      const handLabel = isRight ? 'Volant vpravo' : 'Volant vlevo';
      handLayoutBtn.textContent = handLabel;
      handLayoutBtn.setAttribute('aria-label', `${handLabel} — přepnout stranu`);
      handLayoutBtn.setAttribute('aria-pressed', String(isRight));
    }
    if (resetSteering && typeof resetSteeringInput === 'function') {
      resetSteeringInput();
    }
    if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
    if (persist) {
      try { localStorage.setItem(HAND_LAYOUT_KEY, handLayout); } catch {}
    }
  }
  document.querySelectorAll('.hand-layout-btn').forEach(b => b.addEventListener('click', () => {
    handLayout = b.dataset.handLayout === 'right' ? 'right' : 'left';
    applyHandLayoutPref(true, true);
  }));
  applyHandLayoutPref(false, false);

  // Cloud tracks (myTracks + publicTracks gallery)
  const trackPointsCache = new Map();
  async function fetchCloudTracks() {
    const cloudSec = typeof $ === 'function' ? $('cloudTracksSection') : null;
    const offlineNote = typeof $ === 'function' ? $('cloudTracksOfflineNote') : null;
    if (!boot.getAppConfig().authEnabled) {
      if (cloudSec) { cloudSec.hidden = true; cloudSec.style.display = 'none'; }
      if (offlineNote) { offlineNote.hidden = false; offlineNote.style.display = 'block'; }
      myTracksListEl.replaceChildren();
      publicTracksListEl.replaceChildren();
      return;
    }
    if (cloudSec) { cloudSec.hidden = false; cloudSec.style.display = 'flex'; }
    if (offlineNote) { offlineNote.hidden = true; offlineNote.style.display = 'none'; }
    try {
      const data = await apiFetch('/api/tracks');
      renderTrackList(myTracksListEl, data.myTracks || [], true);
      renderTrackList(publicTracksListEl, data.publicTracks || [], false);
    } catch (err) {
      myTracksListEl.replaceChildren(mkEl('li', 'track-row-sub', err.message));
    }
  }
  
  function renderTrackList(container, list, isOwnerList) {
    const activeEl = document.activeElement;
    let prevFocus = null;
    if (activeEl && container.contains(activeEl) && activeEl.dataset && activeEl.dataset.trackId) {
      const rows = Array.from(container.querySelectorAll('.track-row'));
      const rowEl = activeEl.closest('.track-row');
      prevFocus = {
        trackId: activeEl.dataset.trackId,
        action: activeEl.dataset.action || '',
        rowIndex: rowEl ? rows.indexOf(rowEl) : -1
      };
    }
    container.replaceChildren();
    if (isOwnerList && !boot.getAuthUser()) {
      container.appendChild(mkEl('li', 'track-row-sub', 'Přihlas se na úvodní obrazovce přes Google pro ukládání vlastních tratí.'));
    } else if (!list.length) {
      container.appendChild(mkEl('li', 'track-row-sub', isOwnerList ? 'Zatím nemáš žádné uložené tratě.' : 'Veřejná galerie je zatím prázdná.'));
    } else {
      for (const t of list) {
        const trackName = t.name == null ? '' : String(t.name).trim();
        const trackActionLabel = (verb) => trackName ? `${verb} trať ${trackName}` : `${verb} trať`;
        const row = mkEl('li', 'track-row');
        const info = mkEl('div', 'track-row-info');
        info.append(
          mkEl('div', 'track-row-name', t.name),
          mkEl('div', 'track-row-sub', `${MAP_NAMES[t.map_size] || t.map_size} · ${BIOME_NAMES[t.biome] || 'Evropa'} · ${Math.round(t.length)} m${isOwnerList ? (t.is_public ? ' · Veřejná' : ' · Soukromá') : ' · od ' + t.owner_name}`)
        );
        const loadBtn = mkEl('button', 'btn btn-blue btn-sm', 'Načíst');
        loadBtn.type = 'button';
        loadBtn.dataset.trackId = String(t.id);
        loadBtn.dataset.action = 'load';
        loadBtn.setAttribute('aria-label', trackActionLabel('Načíst'));
        loadBtn.addEventListener('click', async () => {
          if (!isHost || loadBtn.disabled) return;
          let points = trackPointsCache.get(t.id);
          if (!points) {
            loadBtn.disabled = true;
            try {
              const data = await apiFetch(`/api/tracks/${encodeURIComponent(t.id)}`);
              points = data && data.track && data.track.points;
              if (!Array.isArray(points) || !points.length) throw new Error('Trať neobsahuje platnou geometrii.');
              trackPointsCache.set(t.id, points);
            } catch (e) {
              showBannerError(lobbyError, e.message);
              return;
            } finally {
              loadBtn.disabled = false;
            }
          }
          if (!isHost) return;
          showBannerError(lobbyError, '');
          if (t.biome && t.biome !== lobbyState.biome) sendMsg({ type: 'biome', biome: t.biome });
          const doDraw = () => sendMsg({ type: 'draw', raw: points });
          if (t.map_size && t.map_size !== (lobbyState.mapSize || 'standard')) {
            sendMsg({ type: 'mapSize', mapSize: t.map_size });
            setTimeout(doDraw, 350);
          } else doDraw();
          activateLobbyTab('race');
        });
        row.append(info, loadBtn);
        if (isOwnerList) {
          const pubLabel = t.is_public ? 'Skrýt' : 'Zveřejnit';
          const pubBtn = mkEl('button', 'btn btn-secondary btn-sm', pubLabel);
          pubBtn.type = 'button';
          pubBtn.dataset.trackId = String(t.id);
          pubBtn.dataset.action = 'toggle-public';
          pubBtn.setAttribute('aria-label', trackActionLabel(pubLabel));
          pubBtn.addEventListener('click', async () => {
            try {
              await apiFetch(`/api/tracks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ is_public: !t.is_public }) });
              fetchCloudTracks();
            } catch (e) { showBannerError(lobbyError, e.message); }
          });
          const delBtn = mkEl('button', 'btn btn-secondary btn-sm', 'Smazat');
          delBtn.type = 'button';
          delBtn.dataset.trackId = String(t.id);
          delBtn.dataset.action = 'delete';
          delBtn.setAttribute('aria-label', trackActionLabel('Smazat'));
          delBtn.addEventListener('click', async () => {
            try {
              await apiFetch(`/api/tracks/${t.id}`, { method: 'DELETE' });
              trackPointsCache.delete(t.id);
              fetchCloudTracks();
            } catch (e) { showBannerError(lobbyError, e.message); }
          });
          row.append(pubBtn, delBtn);
        }
        container.appendChild(row);
      }
    }
    if (prevFocus) {
      const btns = Array.from(container.querySelectorAll('button[data-track-id]'));
      let restoreTarget = btns.find(b => b.dataset.trackId === prevFocus.trackId && b.dataset.action === prevFocus.action) || null;
      if (!restoreTarget) {
        const newRows = Array.from(container.querySelectorAll('.track-row'));
        if (newRows.length > 0) {
          const idx = Math.min(Math.max(0, prevFocus.rowIndex), newRows.length - 1);
          const rowBtns = Array.from(newRows[idx].querySelectorAll('button[data-track-id]'));
          restoreTarget = rowBtns.find(b => b.dataset.action === prevFocus.action) || rowBtns[0] || null;
        }
      }
      if (!restoreTarget) {
        restoreTarget = isElementFocusable(saveFavBtn) ? saveFavBtn : (isElementFocusable(favTrackNameEl) ? favTrackNameEl : null);
      }
      if (restoreTarget && isElementFocusable(restoreTarget)) restoreTarget.focus();
    }
  }
  
  saveFavBtn.addEventListener('click', async () => {
    if (!isHost) return showBannerError(lobbyError, 'Trať může uložit jen hostitel.');
    if (!boot.getAuthUser()) return showBannerError(lobbyError, 'Pro uložení tratě do cloudu se přihlas přes Google.');
    if (!trackData || !trackData.center) return showBannerError(lobbyError, 'Nejprve nakresli nebo vyber trať.');
    const name = (favTrackNameEl.value || '').trim();
    if (!name) return showBannerError(lobbyError, 'Zadej název tratě.', { field: favTrackNameEl, focus: true });
    try {
      await apiFetch('/api/tracks', {
        method: 'POST',
        body: JSON.stringify({
          name,
          map_size: lobbyState.mapSize || 'standard',
          biome: lobbyState.biome || 'europe',
          points: trackData.center,
          is_public: Boolean(favTrackPublicEl.checked),
          owner_name: boot.getAuthUser().display_name || playerNameInput.value || 'Hráč'
        })
      });
      favTrackNameEl.value = '';
      showBannerError(lobbyError, '');
      showLobbyInfo(`Trať „${name}“ uložena.`);
      fetchCloudTracks();
    } catch (err) {
      showBannerError(lobbyError, err.message);
    }
  });

  function loadQrModule() {
    if (!qrPromise) qrPromise = import(boot.assets.qr).catch((err) => { qrPromise = null; throw err; });
    return qrPromise;
  }
  function loadTrackBakerModule() {
    if (trackBaker) return Promise.resolve(trackBaker);
    if (!trackBakerPromise) {
      trackBakerPromise = import(boot.assets.trackBaker).then((mod) => {
        trackBaker = mod.initTrackBaker({
          IMG_ASSETS,
          getWorldW: () => WORLD_W,
          getWorldH: () => WORLD_H,
          getLobbyState: () => lobbyState
        });
        return trackBaker;
      }).catch((err) => { trackBakerPromise = null; throw err; });
    }
    return trackBakerPromise;
  }
  function loadDrawEditorModule() {
    if (drawEditor) return Promise.resolve(drawEditor);
    if (!drawEditorPromise) {
      drawEditorPromise = import(boot.assets.drawEditor).then((mod) => {
        drawEditor = mod.initDrawEditor({
          $, screens, showScreen, sendMsg, showBannerError, showLobbyInfo, activateLobbyTab,
          announceStatus, createInlineConfirm, recoverConnectionIfNeeded,
          getWorldW: () => WORLD_W,
          getWorldH: () => WORLD_H,
          getLobbyState: () => lobbyState,
          getTrackData: () => trackData,
          getTrackDataMapSize: () => trackDataMapSize,
          getIsHost: () => isHost,
          getWs: () => ws,
          getPrefersReducedMotion: () => boot.getPrefersReducedMotion(),
          setPendingTrackSave: (v) => { pendingTrackSave = v; }
        });
        return drawEditor;
      }).catch((err) => { drawEditorPromise = null; throw err; });
    }
    return drawEditorPromise;
  }
  function loadRaceRendererModule() {
    if (raceRenderer) return Promise.resolve(raceRenderer);
    if (!raceRendererPromise) {
      raceRendererPromise = import(boot.assets.raceRenderer).then((mod) => {
        raceRenderer = mod.initRaceRenderer({
          $, mkEl, mkColorDot, screens, IMG_ASSETS, CAR_MODEL_BY_ID, renderCars, snapAt,
          sendMsg, announceStatus, formatRaceTime, normalizeAngle, lerpAngle, shadeHexColor,
          ensureAudio, playTone, updateEngineSound, updateRainSound, processLapFeedback, detectKerbContact,
          triggerTactileFeedback, Haptics, computeCameraShake, closeRaceMenu,
          tactileRimState, tactileRimCache, MODE_NAMES, SPEED_NAMES, WEATHER_NAMES,
          getWorldW: () => WORLD_W,
          getWorldH: () => WORLD_H,
          getServerState: () => serverState,
          getLobbyState: () => lobbyState,
          getRaceMeta: () => raceMeta,
          getTrackData: () => trackData,
          getMyId: () => myId,
          getControlMode: () => controlMode,
          getHandLayout: () => handLayout,
          getWasdShortcutsEnabled: () => wasdShortcutsEnabled,
          getShowFpsDebug: () => showFpsDebug,
          getGoBannerUntil: () => goBannerUntil,
          getStatesPerSecond: () => statesPerSecond,
          sampleStatesPerSecond: (now) => {
            statesPerSecond = Math.round(stateMsgCount * 1000 / Math.max(1, now - stateMsgWindowStart));
            stateMsgCount = 0;
            stateMsgWindowStart = now;
            return statesPerSecond;
          },
          getPrefersReducedMotion: () => boot.getPrefersReducedMotion(),
          getSnapCount: () => snapCount,
          getRaceMenuOpen: () => raceMenuOpen,
          getCamTrauma: () => camTrauma,
          setCamTrauma: (v) => { camTrauma = v; },
          getCamShakePhase: () => camShakePhase,
          setCamShakePhase: (v) => { camShakePhase = v; },
          getWs: () => ws,
          getTrackBaker: () => trackBaker,
          onDrawResize: () => { if (drawEditor) drawEditor.resizeDrawCanvas(); },
          onLobbyTrackResize: () => { if (trackBaker) trackBaker.requestTrackPreview(trackData); }
        });
        return raceRenderer;
      }).catch((err) => { raceRendererPromise = null; throw err; });
    }
    return raceRendererPromise;
  }
  function syncWorldSize(w, h) {
    WORLD_W = w; WORLD_H = h;
    if (trackBaker) trackBaker.setWorldSize(w, h);
    if (drawEditor) drawEditor.setWorldSize(w, h);
    if (raceRenderer) raceRenderer.setWorldSize(w, h);
  }
  function requestTrackPreview(td) {
    if (trackBaker) { trackBaker.drawTrackPreview(lobbyTrackCanvas, td); return; }
    loadTrackBakerModule().then((tb) => tb.drawTrackPreview(lobbyTrackCanvas, td)).catch(() => {});
  }
  function requestTrackBake(td, weather, biome, clearSkids = false) {
    if (trackBaker) { trackBaker.ensureTrackBaked(td, weather, biome, clearSkids); return; }
    loadTrackBakerModule().then((tb) => tb.ensureTrackBaked(td, weather, biome, clearSkids)).catch(() => {});
  }

  qrBtn.addEventListener('click', () => {
    loadQrModule().then((mod) => mod.openQrModal({ setRestoreQrFocus: (v) => { restoreQrFocus = v; } })).catch(() => {});
  });
  closeQrBtn.addEventListener('click', () => closeQrModal(true));
  qrModal.addEventListener('cancel', () => {
    restoreQrFocus = true;
    qrModal.classList.remove('open');
  });
  qrModal.addEventListener('close', () => {
    qrModal.classList.remove('open');
    if (restoreQrFocus && screens.lobby.classList.contains('active') && isElementFocusable(qrBtn)) {
      qrBtn.focus();
    }
    restoreQrFocus = false;
  });
  qrModal.addEventListener('click', (e) => { if (e.target === qrModal) closeQrModal(true); });
  

  // WebAudio synthesizer
  const SOUND_PRESETS = {
    f1: { base: 55, speedCoeff: 0.85, gasBoost: 25, filterBase: 400, filterCoeff: 4, gainGas: 0.22, gainIdle: 0.10, dist: 2.5, gears: true, w: ['sawtooth', 'sawtooth', 'square'] },
    v8: { base: 38, speedCoeff: 0.55, gasBoost: 18, filterBase: 250, filterCoeff: 2.5, gainGas: 0.24, gainIdle: 0.12, dist: 3.5, gears: true, w: ['sawtooth', 'square', 'square'] },
    electro: { base: 80, speedCoeff: 1.1, gasBoost: 30, filterBase: 600, filterCoeff: 5, gainGas: 0.14, gainIdle: 0.05, dist: 0, gears: false, w: ['sine', 'sine', 'triangle'] }
  };
  let soundOn = true, lastCountdownNum = null;
  let audioCtx = null, engineOscs = null, engineGain = null, engineFilter = null, engineShaper = null, rainGain = null;
  let soundPreviewTimer = null, soundPreviewActive = false;
  const playedExplodedIds = new Set(), lastCollisionSoundAt = {};
  
  function makeDistortionCurve(k = 2.5) {
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) { const x = (i * 2 / 255) - 1; curve[i] = k === 0 ? x : Math.tanh(k * x); }
    return curve;
  }
  function applySoundPreset() {
    const p = SOUND_PRESETS[boot.getSoundPreset()] || SOUND_PRESETS.f1;
    if (engineOscs) engineOscs.forEach((o, idx) => { o.type = p.w[idx]; });
    if (engineShaper && audioCtx) engineShaper.curve = makeDistortionCurve(p.dist);
    document.querySelectorAll('.sound-preset-btn').forEach(b => setPressedState(b, b.dataset.soundPreset === boot.getSoundPreset()));
    if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
  }
  function ensureAudio() {
    if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return; } }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (!engineOscs && audioCtx) {
      const p = SOUND_PRESETS[boot.getSoundPreset()] || SOUND_PRESETS.f1;
      engineShaper = audioCtx.createWaveShaper(); engineShaper.curve = makeDistortionCurve(p.dist);
      engineFilter = audioCtx.createBiquadFilter(); engineFilter.type = 'lowpass'; engineFilter.frequency.value = 500;
      engineGain = audioCtx.createGain(); engineGain.gain.value = 0;
      const comp = audioCtx.createDynamicsCompressor(); comp.threshold.value = -18; comp.ratio.value = 6;
      engineOscs = [0.6, 0.35, 0.5].map((gv, i) => {
        const osc = audioCtx.createOscillator(), g = audioCtx.createGain();
        osc.type = p.w[i]; g.gain.value = gv; osc.connect(g); g.connect(engineShaper); osc.start();
        return osc;
      });
      engineShaper.connect(engineFilter); engineFilter.connect(engineGain); engineGain.connect(comp); comp.connect(audioCtx.destination);
      const len = audioCtx.sampleRate * 2, buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      const rainSrc = audioCtx.createBufferSource(), rf = audioCtx.createBiquadFilter();
      rainSrc.buffer = buf; rainSrc.loop = true; rf.type = 'lowpass'; rf.frequency.value = 1400;
      rainGain = audioCtx.createGain(); rainGain.gain.value = 0;
      rainSrc.connect(rf); rf.connect(rainGain); rainGain.connect(audioCtx.destination); rainSrc.start();
    }
  }
  function playTone(freq, dur, type = 'sine', vol = 0.15, delay = 0) {
    if (!soundOn || !audioCtx) return;
    const t0 = audioCtx.currentTime + delay, osc = audioCtx.createOscillator(), g = audioCtx.createGain();
    osc.type = type; osc.frequency.value = freq;
    g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    osc.connect(g); g.connect(audioCtx.destination); osc.start(t0); osc.stop(t0 + dur + 0.05);
  }
  function playNoiseBurst(dur, vol = 0.2, filterFreq = 800) {
    if (!soundOn || !audioCtx) return;
    const len = Math.max(1, Math.floor(audioCtx.sampleRate * dur)), buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = audioCtx.createBufferSource(), f = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    src.buffer = buf; f.type = 'lowpass'; f.frequency.value = filterFreq; g.gain.value = vol;
    src.connect(f); f.connect(g); g.connect(audioCtx.destination); src.start();
  }
  function playCollisionSound() { playNoiseBurst(0.15, 0.22, 700); playTone(90, 0.15, 'sine', 0.18, 0); }
  function playExplosionSound() { playNoiseBurst(0.6, 0.32, 500); playTone(60, 0.5, 'sine', 0.25, 0); playTone(45, 0.6, 'sine', 0.2, 0.1); }
  function playLapCue(kind) {
    if (!soundOn || !audioCtx) return;
    if (kind === 'record') {
      playTone(880, 0.15, 'triangle', 0.16, 0);
      playTone(1174.66, 0.28, 'sine', 0.19, 0.10);
    } else if (kind === 'final') {
      playTone(784, 0.16, 'triangle', 0.16, 0);
      playTone(1046.5, 0.28, 'sine', 0.18, 0.11);
    } else {
      playTone(660, 0.14, 'triangle', 0.14, 0);
      playTone(880, 0.18, 'sine', 0.14, 0.08);
    }
  }
  function stopSoundPresetPreview() {
    if (soundPreviewTimer !== null) {
      clearTimeout(soundPreviewTimer);
      soundPreviewTimer = null;
    }
    soundPreviewActive = false;
    if (audioCtx && engineGain && !(screens.race && screens.race.classList.contains('active'))) {
      const t = audioCtx.currentTime;
      if (typeof engineGain.gain.cancelScheduledValues === 'function') engineGain.gain.cancelScheduledValues(t);
      engineGain.gain.setTargetAtTime(0, t, 0.02);
    }
  }
  function playSoundPresetPreview(presetId) {
    stopSoundPresetPreview();
    if (!soundOn || !audioCtx || !engineOscs || !engineGain || !engineFilter) return;
    if (screens.race && screens.race.classList.contains('active')) return;
    const p = SOUND_PRESETS[presetId] || SOUND_PRESETS.f1;
    const t = audioCtx.currentTime;
    const fStart = p.base + 15;
    const fPeak = p.base + (p.gears ? 95 : 110) + p.gasBoost;
    const fEnd = p.base + 25;
    soundPreviewActive = true;
    engineOscs.forEach((osc, idx) => {
      const mult = idx === 1 ? 2 : (idx === 2 ? 0.5 : 1);
      if (typeof osc.frequency.cancelScheduledValues === 'function') osc.frequency.cancelScheduledValues(t);
      osc.frequency.setValueAtTime(fStart * mult, t);
      osc.frequency.linearRampToValueAtTime(fPeak * mult, t + 0.22);
      osc.frequency.linearRampToValueAtTime(fEnd * mult, t + 0.45);
    });
    if (typeof engineFilter.frequency.cancelScheduledValues === 'function') engineFilter.frequency.cancelScheduledValues(t);
    engineFilter.frequency.setValueAtTime(p.filterBase, t);
    engineFilter.frequency.linearRampToValueAtTime(p.filterBase + p.filterCoeff * 120, t + 0.22);
    engineFilter.frequency.linearRampToValueAtTime(p.filterBase, t + 0.45);
    if (typeof engineGain.gain.cancelScheduledValues === 'function') engineGain.gain.cancelScheduledValues(t);
    engineGain.gain.setValueAtTime(0, t);
    engineGain.gain.linearRampToValueAtTime(p.gainGas, t + 0.05);
    engineGain.gain.linearRampToValueAtTime(p.gainGas * 0.85, t + 0.24);
    engineGain.gain.linearRampToValueAtTime(0, t + 0.45);
    soundPreviewTimer = setTimeout(() => { stopSoundPresetPreview(); }, 470);
  }
  function handleAudioLifecycle(hidden) {
    if (hidden) {
      stopSoundPresetPreview();
      if (audioCtx && audioCtx.state === 'running' && typeof audioCtx.suspend === 'function') {
        audioCtx.suspend().catch(() => {});
      }
    } else if (soundOn && audioCtx && audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      audioCtx.resume().catch(() => {});
    }
  }
  function addCameraTrauma(amount) {
    if (boot.getPrefersReducedMotion() || !Number.isFinite(amount) || amount <= 0) return;
    camTrauma = Math.min(1, camTrauma + amount);
  }
  function computeCameraShake(trauma, phase, reducedMotion, out) {
    if (reducedMotion || !Number.isFinite(trauma) || trauma <= 0.001) {
      out.x = 0;
      out.y = 0;
      return out;
    }
    const t = Math.min(1, trauma);
    const mag = Math.min(CAM_SHAKE_MAX_PX, t * t * CAM_SHAKE_MAX_PX);
    out.x = Math.max(-CAM_SHAKE_MAX_PX, Math.min(CAM_SHAKE_MAX_PX, Math.sin(phase * 37.3) * mag));
    out.y = Math.max(-CAM_SHAKE_MAX_PX, Math.min(CAM_SHAKE_MAX_PX, Math.cos(phase * 43.7) * mag));
    return out;
  }
  function showLapToast(text, variant) {
    if (!hudLapToast) return;
    if (lapToastTimer !== null) {
      clearTimeout(lapToastTimer);
      lapToastTimer = null;
    }
    hudLapToast.textContent = text;
    hudLapToast.classList.remove('final', 'record');
    if (variant === 'record' || variant === 'final-record') hudLapToast.classList.add('record');
    if (variant === 'final' || variant === 'final-record') hudLapToast.classList.add('final');
    hudLapToast.classList.add('visible');
    announceStatus(text, 'polite', { repeat: true });
    lapToastTimer = setTimeout(() => {
      lapToastTimer = null;
      hudLapToast.classList.remove('visible', 'final', 'record');
      hudLapToast.textContent = '';
    }, LAP_TOAST_DURATION_MS);
  }
  function resetRaceFeelState() {
    lapTrackState.carId = null;
    lapTrackState.lap = null;
    lapTrackState.bestLap = null;
    lapTrackState.lastLapTime = 0;
    lapTrackState.finished = false;
    if (lapToastTimer !== null) {
      clearTimeout(lapToastTimer);
      lapToastTimer = null;
    }
    if (hudLapToast) {
      hudLapToast.classList.remove('visible', 'final', 'record');
      hudLapToast.textContent = '';
    }
    camTrauma = 0;
    if (raceRenderer) raceRenderer.resetCamShakeAndVignette();
    if (typeof Haptics !== 'undefined') Haptics.stop();
    if (typeof resetTactileFeedbackState === 'function') resetTactileFeedbackState();
    stopSoundPresetPreview();
  }
  function evaluateLapTransition(state, myCar, lapsTarget, phase) {
    if (!myCar || phase === 'lobby') return null;
    const explicitBest = (typeof myCar.bestLap === 'number' && Number.isFinite(myCar.bestLap)) ? myCar.bestLap : null;
    if (phase === 'countdown') {
      state.carId = myCar.id;
      state.lap = myCar.lap;
      state.bestLap = explicitBest;
      state.lastLapTime = Number.isFinite(myCar.lapTime) ? myCar.lapTime : 0;
      state.finished = Boolean(myCar.finished);
      return null;
    }
    if (phase !== 'race') return null;
    if (state.carId !== myCar.id || state.lap === null) {
      state.carId = myCar.id;
      state.lap = myCar.lap;
      state.bestLap = explicitBest;
      state.lastLapTime = Number.isFinite(myCar.lapTime) ? myCar.lapTime : 0;
      state.finished = Boolean(myCar.finished);
      return null;
    }
    const curLap = myCar.lap;
    const curFinished = Boolean(myCar.finished);
    const lapAdvanced = curLap > state.lap;
    const justFinished = curFinished && !state.finished;
    let isPersonalBest = false;
    let bestTimeVal = null;
    if (explicitBest !== null) {
      if (state.bestLap !== null && explicitBest < state.bestLap) {
        isPersonalBest = true;
        bestTimeVal = explicitBest;
      }
      if (state.bestLap === null || explicitBest < state.bestLap) {
        state.bestLap = explicitBest;
      }
    } else if ((lapAdvanced || justFinished) && state.lastLapTime > 0) {
      const completedTime = state.lastLapTime;
      if (state.bestLap !== null && completedTime < state.bestLap) {
        isPersonalBest = true;
        bestTimeVal = completedTime;
      }
      if (state.bestLap === null || completedTime < state.bestLap) {
        state.bestLap = completedTime;
      }
    }
    const isFinalLap = lapAdvanced && curLap === lapsTarget;
    state.lap = curLap;
    state.finished = curFinished;
    state.lastLapTime = Number.isFinite(myCar.lapTime) ? myCar.lapTime : 0;
    if (isFinalLap && isPersonalBest) {
      return { cue: 'record', variant: 'final-record', text: `POSLEDNÍ KOLO! · NOVÝ REKORD ${formatRaceTime(bestTimeVal)}` };
    }
    if (isPersonalBest) {
      return { cue: 'record', variant: 'record', text: `NOVÝ REKORD · ${formatRaceTime(bestTimeVal)}` };
    }
    if (isFinalLap) {
      return { cue: 'final', variant: 'final', text: 'POSLEDNÍ KOLO!' };
    }
    if (lapAdvanced) {
      return { cue: 'lap', variant: 'lap', text: `KOLO ${Math.min(lapsTarget, curLap)}/${lapsTarget}` };
    }
    return null;
  }
  function processLapFeedback(myCar, lapsTarget, phase) {
    const evt = evaluateLapTransition(lapTrackState, myCar, lapsTarget, phase);
    if (!evt) return;
    playLapCue(evt.cue);
    showLapToast(evt.text, evt.variant);
    const lapEvent = evt.cue === 'record' ? 'lapRecord' : (evt.cue === 'final' ? 'lapFinal' : 'lap');
    if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback(lapEvent);
  }
  function updateEngineSound(speedKmh, gas, racing) {
    if (!audioCtx || !engineGain || !engineOscs) return;
    if (!soundOn || !racing) { engineGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.1); return; }
    const p = SOUND_PRESETS[boot.getSoundPreset()] || SOUND_PRESETS.f1, spd = Math.max(0, Number(speedKmh) || 0);
    const f = p.gears ? p.base + ((spd % 35) / 35) * 90 + (gas ? p.gasBoost : 0) : p.base + spd * p.speedCoeff + (gas ? p.gasBoost : 0);
    const t = audioCtx.currentTime;
    engineOscs[0].frequency.setTargetAtTime(f, t, 0.08);
    engineOscs[1].frequency.setTargetAtTime(f * 2, t, 0.08);
    engineOscs[2].frequency.setTargetAtTime(f * 0.5, t, 0.08);
    engineFilter.frequency.setTargetAtTime(p.filterBase + spd * p.filterCoeff, t, 0.08);
    engineGain.gain.setTargetAtTime(gas ? p.gainGas : p.gainIdle, t, 0.08);
  }
  function updateRainSound(weather, active) {
    if (audioCtx && rainGain) rainGain.gain.setTargetAtTime(soundOn && active && weather === 'rain' ? 0.10 : 0, audioCtx.currentTime, 0.3);
  }
  function closeRaceMenu(restoreFocus = false) {
    if (!raceMenuOpen && raceMenuPopover && raceMenuPopover.hidden) return;
    raceMenuOpen = false;
    if (raceMenuPopover) raceMenuPopover.hidden = true;
    if (raceMenuBtn) raceMenuBtn.setAttribute('aria-expanded', 'false');
    resetHudExitConfirm();
    if (restoreFocus && raceMenuBtn && isElementFocusable(raceMenuBtn)) raceMenuBtn.focus();
  }
  function openRaceMenu() {
    raceMenuOpen = true;
    if (raceMenuPopover) raceMenuPopover.hidden = false;
    if (raceMenuBtn) raceMenuBtn.setAttribute('aria-expanded', 'true');
  }
  if (raceQuickMenu) {
    raceQuickMenu.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  }
  if (raceMenuBtn) {
    raceMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (raceMenuOpen) closeRaceMenu(false);
      else openRaceMenu();
      if (e.detail > 0) raceMenuBtn.blur();
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!raceMenuOpen) return;
    if (raceQuickMenu && !raceQuickMenu.contains(e.target)) closeRaceMenu(false);
  });
  
  soundToggleBtn.addEventListener('click', () => {
    soundOn = !soundOn;
    const stateEl = soundToggleBtn.querySelector('.hud-toggle-state');
    if (stateEl) stateEl.textContent = soundOn ? ': ZAP' : ': VYP';
    soundToggleBtn.setAttribute('aria-pressed', String(soundOn));
    if (!soundOn && audioCtx) {
      stopSoundPresetPreview();
      if (engineGain) engineGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
      if (rainGain) rainGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
    }
  });
  autoGasBtn.addEventListener('click', () => {
    cycleControlMode();
    ensureAudio();
    applyAutoGasPref(true);
  });
  handLayoutBtn.addEventListener('click', () => {
    handLayout = handLayout === 'right' ? 'left' : 'right';
    ensureAudio();
    applyHandLayoutPref(true, true);
    handLayoutBtn.blur();
  });
  if (hapticsToggleBtn) {
    hapticsToggleBtn.addEventListener('click', () => {
      Haptics.cycleMode();
      if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
      announceStatus(`Vibrace: ${Haptics.getLabel()}`, 'polite', { repeat: true });
      hapticsToggleBtn.blur();
    });
  }
  
  function resetHudExitConfirm(announce = false) {
    if (hudExitConfirm) hudExitConfirm.reset(announce);
  }
  hudExitConfirm = createInlineConfirm({
    button: hudExitBtn,
    armedClass: 'confirming',
    armedText: 'Potvrdit?',
    getDefaultText: () => (isHost ? 'Zpět do lobby' : 'Odejít'),
    getDefaultAriaLabel: () => (isHost ? 'Zpět do lobby' : 'Odejít ze závodu'),
    getArmedAriaLabel: () => (isHost ? 'Potvrdit návrat do lobby' : 'Potvrdit odchod ze závodu'),
    getArmAnnouncement: () => (isHost
      ? 'Potvrď návrat do lobby dalším stiskem, nebo zruš klávesou Escape.'
      : 'Potvrď odchod ze závodu dalším stiskem, nebo zruš klávesou Escape.'),
    getCancelAnnouncement: () => (isHost ? 'Návrat do lobby zrušen.' : 'Odchod ze závodu zrušen.'),
    onConfirm: () => {
      Haptics.stop();
      if (isHost) {
        sendMsg({ type: 'toLobby' });
      } else {
        intentionalLeave = true;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempts = 0;
        sendMsg({ type: 'leave' });
        clearSessionToken();
        myId = null;
        isHost = false;
        lobbyState.biome = null;
        raceMeta.biome = null;
        knownCars.clear();
        lastStateQual = null;
        serverState = null;
        renderCars.clear();
        updateEngineSound(0, false, false);
        updateRainSound('sunny', false);
        $('hudReconnect').style.display = 'none';
        announceStatus('', 'assertive', { key: 'hudReconnect' });
        const sockToClose = ws;
        ws = null;
        if (sockToClose && (sockToClose.readyState === WebSocket.OPEN || sockToClose.readyState === WebSocket.CONNECTING)) {
          sockToClose.close(1000, 'Player left');
        }
        showBannerError(joinError, '');
        showScreen('join');
      }
    }
  });
  
  // WebSocket + Auto-Reconnect
  function sendMsg(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
  function isInSessionScreen() {
    return screens.lobby.classList.contains('active')
      || screens.draw.classList.contains('active')
      || screens.race.classList.contains('active')
      || screens.finish.classList.contains('active');
  }
  function setReconnectStatusVisible(visible) {
    const reconnectEl = $('hudReconnect');
    const bannerEl = $('reconnectBanner');
    if (visible) {
      if (screens.race.classList.contains('active')) {
        if (bannerEl) bannerEl.style.display = 'none';
        reconnectEl.style.display = 'block';
        announceStatus(reconnectEl.textContent, 'assertive', { key: 'hudReconnect' });
      } else {
        reconnectEl.style.display = 'none';
        if (bannerEl) {
          bannerEl.style.display = 'block';
          announceStatus(bannerEl.textContent, 'assertive', { key: 'hudReconnect' });
        }
      }
    } else {
      reconnectEl.style.display = 'none';
      if (bannerEl) bannerEl.style.display = 'none';
      announceStatus('', 'assertive', { key: 'hudReconnect' });
    }
  }
  function resetSessionToJoin(errorMsg) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempts = 0;
    pendingTrackSave = false;
    const oldWs = ws;
    ws = null;
    myId = null; isHost = false;
    clearSessionToken();
    lobbyState.biome = null; raceMeta.biome = null;
    knownCars.clear(); lastStateQual = null;
    setReconnectStatusVisible(false);
    updateEngineSound(0, false, false); updateRainSound('sunny', false);
    if (oldWs && (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING)) {
      try { oldWs.close(); } catch {}
    }
    showScreen('join');
    if (errorMsg) showBannerError(joinError, errorMsg);
  }
  function openSocket(isReconnect) {
    if (!isReconnect) intentionalLeave = false;
    const url = (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host;
    const sock = new WebSocket(url);
    ws = sock;
    sock.addEventListener('open', () => {
      if (ws !== sock) { try { sock.close(); } catch {} return; }
      reconnectAttempts = 0;
      if (!isReconnect) setReconnectStatusVisible(false);
      else {
        $('hudReconnect').style.display = 'none';
        announceStatus('', 'assertive', { key: 'hudReconnect' });
      }
      if (isReconnect && boot.getSessionToken()) {
        sock.send(JSON.stringify({ type: 'reconnect', sessionToken: boot.getSessionToken() }));
      } else {
        const rawName = (playerNameInput.value || '').trim().slice(0, 20) || 'Hráč';
        sock.send(JSON.stringify({ type: 'join', name: rawName, carModel: boot.getMyCarModel() }));
      }
      syncClientLoops();
    });
    sock.addEventListener('message', (ev) => {
      if (ws !== sock) return;
      try { handleServerMessage(JSON.parse(ev.data)); } catch {}
    });
    sock.addEventListener('close', () => {
      if (ws !== sock || intentionalLeave) return;
      syncClientLoops();
      const canReconnect = isInSessionScreen() && Boolean(boot.getSessionToken());
      if (canReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        setReconnectStatusVisible(true);
        clearTimeout(reconnectTimer);
        const delayMs = Math.min(5000, Math.round(600 * Math.pow(1.5, reconnectAttempts - 1)));
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (boot.getSessionToken() && isInSessionScreen()) openSocket(true);
        }, delayMs);
      } else if (myId !== null || boot.getSessionToken()) {
        resetSessionToJoin('Spojení se serverem bylo ukončeno.');
      }
    });
    sock.addEventListener('error', () => {
      if (ws !== sock) return;
      if (screens.join.classList.contains('active')) showBannerError(joinError, 'Nepodařilo se připojit k serveru.');
    });
  }
  function recoverConnectionIfNeeded() {
    if (!boot.getSessionToken()) return;
    if (!isInSessionScreen() && myId === null) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempts = 0;
    setReconnectStatusVisible(true);
    openSocket(true);
  }

  window.addEventListener('pageshow', recoverConnectionIfNeeded);
  window.addEventListener('online', recoverConnectionIfNeeded);
  function connectAndJoin() {
    showBannerError(joinError, '');
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempts = 0;
    clearSessionToken();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      const oldWs = ws;
      ws = null;
      try { oldWs.close(); } catch {}
    }
    saveProfilePrefs();
    openSocket(false);
  }

  function pushSnapshot(carsArr, resetAll) {
    if (resetAll) { snapHead = 0; snapCount = 0; renderCars.clear(); }
    let slotIdx;
    if (snapCount < SNAP_BUFFER_MAX) { slotIdx = (snapHead + snapCount) % SNAP_BUFFER_MAX; snapCount++; }
    else { slotIdx = snapHead; snapHead = (snapHead + 1) % SNAP_BUFFER_MAX; }
    const slot = snapRing[slotIdx];
    slot.t = performance.now();
    slot.cars.clear();
    for (let i = 0; i < carsArr.length; i++) {
      const sc = carsArr[i];
      const meta = raceMeta.players.get(sc.id) || {};
      sc.name = sc.name || meta.name || 'Hráč';
      sc.color = sc.color || meta.color || '#e11d2e';
      sc.carModel = sc.carModel || meta.carModel || 'f1';
      slot.cars.set(sc.id, sc);
      if (resetAll) renderCars.set(sc.id, { ...sc });
    }
  }
  

  function decodeCarTuple(entry) {
    if (!Array.isArray(entry)) return entry;
    const id = entry[0];
    const flags = entry[7] | 0;
    const meta = raceMeta.players.get(id) || {};
    return {
      id,
      name: meta.name || 'Hráč',
      color: meta.color || '#e11d2e',
      carModel: meta.carModel || 'f1',
      x: entry[1],
      y: entry[2],
      heading: entry[3],
      steer: entry[4],
      lap: entry[5],
      lapTime: entry[6],
      finished: Boolean(flags & 1),
      eliminated: Boolean(flags & 2),
      exploded: Boolean(flags & 4),
      off: Boolean(flags & 8),
      slip: Boolean(flags & 16),
      wrongWay: Boolean(flags & 32),
      speedKmh: entry[8],
      rank: entry[9],
      offSecondsLap: entry.length > 10 ? entry[10] : 0
    };
  }
  
  function decodeTrackPayload(msg) {
    let center = null;
    if (Array.isArray(msg.c) && msg.c.length >= 6) {
      const n = Math.floor(msg.c.length / 2);
      center = new Array(n);
      for (let i = 0; i < n; i++) {
        center[i] = { x: msg.c[i * 2], y: msg.c[i * 2 + 1] };
      }
    } else if (Array.isArray(msg.center)) {
      center = msg.center;
    }
    if (!center || center.length === 0) return msg;
    let left = Array.isArray(msg.left) && msg.left.length === center.length ? msg.left : null;
    let right = Array.isArray(msg.right) && msg.right.length === center.length ? msg.right : null;
    if (!left || !right) {
      const n = center.length;
      left = new Array(n);
      right = new Array(n);
      for (let i = 0; i < n; i++) {
        const c = center[i], pPrev = center[(i + n - 1) % n], pNext = center[(i + 1) % n];
        const dx = pNext.x - pPrev.x, dy = pNext.y - pPrev.y, len = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / len, uy = dy / len;
        left[i] = { x: Math.round((c.x - uy * ROAD_HALF) * 10) / 10, y: Math.round((c.y + ux * ROAD_HALF) * 10) / 10 };
        right[i] = { x: Math.round((c.x + uy * ROAD_HALF) * 10) / 10, y: Math.round((c.y - ux * ROAD_HALF) * 10) / 10 };
      }
    }
    const decoded = { type: 'track', center, left, right, length: msg.length };
    if (msg.reconnected) decoded.reconnected = true;
    return decoded;
  }
  
  function handleServerMessage(msg) {
    if (msg.type === 'welcome') {
      myId = msg.id; isHost = Boolean(msg.isHost); myColor = msg.color || '#e11d2e';
      if (msg.carModel) boot.setMyCarModel(msg.carModel);
      if (msg.sessionToken) saveSessionToken(msg.sessionToken);
      setReconnectStatusVisible(false);
      updateLobbyUI();
      if (screens.join.classList.contains('active')) showScreen('lobby');
      else if (screens.draw.classList.contains('active') && drawEditor) {
        drawEditor.onEnterDrawScreen();
      }
    } else if (msg.type === 'error') {
      const isExpired = msg.code === 'session_expired' || /relace vypršela|session expired/i.test(String(msg.message || ''));
      if (isExpired) {
        resetSessionToJoin(msg.message || 'Relace vypršela. Připoj se znovu.');
        return;
      }
      const target = myId === null ? joinError : (screens.draw.classList.contains('active') ? drawError : lobbyError);
      showBannerError(target, msg.message);
      if (myId === null || screens.join.classList.contains('active')) loadLobbyStatus();
    } else if (msg.type === 'raceMeta') {
      raceMeta.mode = msg.mode || lobbyState.mode;
      raceMeta.speed = msg.speed || lobbyState.speed;
      raceMeta.weather = msg.weather || lobbyState.weather || 'sunny';
      raceMeta.biome = msg.biome || lobbyState.biome || 'europe';
      raceMeta.mapSize = msg.mapSize || lobbyState.mapSize || 'standard';
      raceMeta.worldW = msg.worldW || WORLD_W;
      raceMeta.worldH = msg.worldH || WORLD_H;
      raceMeta.isQualifying = Boolean(msg.isQualifying);
      raceMeta.lapsTarget = msg.lapsTarget || (msg.isQualifying ? 1 : 3);
      raceMeta.players.clear();
      for (const p of (msg.players || [])) raceMeta.players.set(p.id, p);
      ensureBiomeAssetsLoaded(raceMeta.biome);
      if (trackBaker) trackBaker.clearSkidMarks();
      resetRaceFeelState();
      if (trackData) requestTrackBake(trackData, raceMeta.weather, raceMeta.biome, false);
    } else if (msg.type === 'lobby') {
      const prevWeather = lobbyState.weather, prevBiome = lobbyState.biome, prevW = WORLD_W, prevH = WORLD_H;
      lobbyState = msg;
      if (!lobbyState.weather) lobbyState.weather = 'sunny';
      if (!lobbyState.biome) lobbyState.biome = 'europe';
      ensureBiomeAssetsLoaded(lobbyState.biome);
      for (const p of (msg.players || [])) raceMeta.players.set(p.id, p);
      if (msg.worldW && msg.worldH && (msg.worldW !== prevW || msg.worldH !== prevH)) {
        syncWorldSize(msg.worldW, msg.worldH);
        if (!msg.hasTrack) {
          trackData = null; trackDataMapSize = null;
          if (trackBaker) { trackBaker.resetBakedWorld(); trackBaker.clearSkidMarks(); }
          requestTrackPreview(null);
        } else if (trackData) {
          trackDataMapSize = lobbyState.mapSize || 'standard';
          requestTrackBake(trackData, lobbyState.weather, lobbyState.biome, false);
          requestTrackPreview(trackData);
          if (raceRenderer) raceRenderer.renderMinimap();
        }
        if (drawEditor) drawEditor.onWorldSizeChanged(Boolean(msg.hasTrack));
      }
      $('drawDimsLabel').textContent = `Mapa: ${MAP_NAMES[lobbyState.mapSize] || (WORLD_W > 1800 ? MAP_NAMES.large : MAP_NAMES.standard)}`;
      const me = (msg.players || []).find(p => p.id === myId);
      if (me) { isHost = Boolean(me.isHost); if (me.carModel) boot.setMyCarModel(me.carModel); }
      if ((prevWeather !== lobbyState.weather || prevBiome !== lobbyState.biome) && trackData) {
        requestTrackBake(trackData, lobbyState.weather, lobbyState.biome, false);
        requestTrackPreview(trackData);
      }
      updateLobbyUI();
      if (msg.phase === 'lobby') {
        serverState = null;
        if (raceRenderer) raceRenderer.resetLeaderboard();
        if (screens.race.classList.contains('active') || screens.finish.classList.contains('active')) {
          updateEngineSound(0, false, false);
          updateRainSound('sunny', false);
          showScreen('lobby');
        }
      }
      syncClientLoops();
    } else if (msg.type === 'track') {
      trackData = decodeTrackPayload(msg); trackDataMapSize = lobbyState.mapSize || 'standard'; lobbyState.hasTrack = true;
      if (drawEditor) drawEditor.onTrackSaved();
      showBannerError(drawError, '');
      if (lobbyState.biome) ensureBiomeAssetsLoaded(lobbyState.biome);
      if (trackBaker) trackBaker.clearSkidMarks();
      requestTrackBake(trackData, lobbyState.weather || 'sunny', lobbyState.biome || 'europe', false);
      requestTrackPreview(trackData);
      if (raceRenderer) raceRenderer.renderMinimap();
      updateLobbyUI();
      if (pendingTrackSave) {
        pendingTrackSave = false;
        if (drawEditor) drawEditor.resetForMapSizeChange();
        if (screens.draw.classList.contains('active')) showScreen('lobby', openDrawBtn);
      } else if (screens.draw.classList.contains('active')) {
        if (msg.reconnected || (drawEditor && drawEditor.hasActiveDrawing())) {
          if (drawEditor) drawEditor.renderDrawCanvas();
        } else {
          showScreen('lobby', openDrawBtn);
        }
      }
    } else if (msg.type === 'trackError') {
      pendingTrackSave = false;
      const errTarget = screens.draw.classList.contains('active') ? drawError : lobbyError;
      showBannerError(errTarget, Array.isArray(msg.errors) ? msg.errors.join(' ') : 'Neplatná trať.');
    } else if (msg.type === 'lobbyInfo') {
      if (msg.message) showLobbyInfo(msg.message);
    } else if (msg.type === 'state') {
      const prevPhase = serverState ? serverState.phase : null;
      const prevQual = lastStateQual;
      const curQual = msg.isQualifying !== undefined ? Boolean(msg.isQualifying) : Boolean(raceMeta.isQualifying);
      lastStateQual = curQual;
      const cdVal = msg.cd !== undefined ? msg.cd : (msg.countdownT !== undefined ? msg.countdownT : 0);
  
      let cars;
      if (Array.isArray(msg.cars)) {
        if (!msg.delta) {
          knownCars.clear();
          cars = new Array(msg.cars.length);
          for (let i = 0; i < msg.cars.length; i++) {
            const car = decodeCarTuple(msg.cars[i]);
            knownCars.set(car.id, car);
            cars[i] = car;
          }
        } else {
          for (let i = 0; i < msg.cars.length; i++) {
            const car = decodeCarTuple(msg.cars[i]);
            knownCars.set(car.id, car);
          }
          cars = Array.from(knownCars.values());
        }
      } else {
        cars = Array.from(knownCars.values());
      }
  
      serverState = {
        type: 'state',
        phase: msg.phase,
        countdownT: cdVal,
        isQualifying: curQual,
        lapsTarget: msg.lapsTarget || raceMeta.lapsTarget || 3,
        cars
      };
      stateMsgCount++;
      const activeWeather = raceMeta.weather || lobbyState.weather || 'sunny';
      const activeBiome = raceMeta.biome || lobbyState.biome || 'europe';
      ensureBiomeAssetsLoaded(activeBiome);
      const isPhaseTransition = (msg.phase === 'countdown' && prevPhase !== 'countdown') || curQual !== prevQual || msg.phase === 'lobby';
      if ((msg.phase === 'countdown' && prevPhase !== 'countdown') || curQual !== prevQual || msg.phase === 'lobby') {
        playedExplodedIds.clear();
        if (trackBaker) trackBaker.clearSkidMarks();
        if (raceRenderer) raceRenderer.resetLeaderboard();
      }
      if (trackData) requestTrackBake(trackData, activeWeather, activeBiome, isPhaseTransition);
  
      if ((prevPhase === 'countdown' || prevPhase === 'race') && msg.phase !== 'countdown' && msg.phase !== 'race') {
        if (raceRenderer) raceRenderer.clearDrivingInputs();
      }
      if ((msg.phase === 'countdown' || msg.phase === 'race') && !screens.race.classList.contains('active')) {
        renderCars.clear();
        if (raceRenderer) raceRenderer.resetRaceRenderState();
        if (trackBaker) trackBaker.clearSkidMarks();
        const initHeading = (trackData && trackData.center && trackData.center.length >= 2)
          ? Math.atan2(trackData.center[1].y - trackData.center[trackData.center.length - 1].y, trackData.center[1].x - trackData.center[trackData.center.length - 1].x)
          : null;
        Promise.all([loadTrackBakerModule(), loadRaceRendererModule()]).then(([tb, rr]) => {
          if (trackData) tb.ensureTrackBaked(trackData, activeWeather, activeBiome, isPhaseTransition);
          rr.resetRaceRenderState();
          if (initHeading !== null) rr.setSteeringHeading(initHeading);
          showScreen('race');
        }).catch(() => showScreen('race'));
      }
      if (prevPhase === 'countdown' && msg.phase === 'race') { goBannerUntil = performance.now() + 900; playTone(880, 0.4, 'sine', 0.2, 0); if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('startGo'); }
  
      pushSnapshot(cars, prevPhase !== null && prevPhase !== msg.phase);
      if (isPhaseTransition) resetRaceFeelState();
      if (prevPhase === null && myId !== null) {
        const mySc = cars.find(c => c.id === myId);
        if (mySc && raceRenderer) raceRenderer.setSteeringHeading(mySc.heading);
      }
  
      if (myId !== null) {
        const myLapCar = cars.find(c => c.id === myId);
        if (myLapCar) processLapFeedback(myLapCar, serverState.lapsTarget, msg.phase);
      }
  
      if (msg.phase === 'race') {
        const nowMs = performance.now();
        for (let i = 0; i < cars.length; i++) {
          const sc = cars[i];
          if (sc.exploded && !playedExplodedIds.has(sc.id)) {
            playedExplodedIds.add(sc.id);
            playExplosionSound();
            if (raceRenderer) raceRenderer.spawnExplosionBurst(sc.x, sc.y);
            if (sc.id === myId) { if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('explosion'); addCameraTrauma(EXPLOSION_TRAUMA); }
          }
        }
        for (let i = 0; i < cars.length; i++) {
          const a = cars[i];
          if (a.exploded || a.eliminated || a.finished) continue;
          for (let j = i + 1; j < cars.length; j++) {
            const b = cars[j];
            if (b.exploded || b.eliminated || b.finished) continue;
            if ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 < 676) {
              const key = Math.min(a.id, b.id) + '-' + Math.max(a.id, b.id);
              if (!lastCollisionSoundAt[key] || nowMs - lastCollisionSoundAt[key] > 500) {
                lastCollisionSoundAt[key] = nowMs;
                playCollisionSound();
                if (raceRenderer) raceRenderer.spawnSparkBurst((a.x + b.x) * 0.5, (a.y + b.y) * 0.5);
                if (a.id === myId || b.id === myId) { if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('collision'); addCameraTrauma(COLLISION_TRAUMA); }
              }
            }
          }
        }
      }
      updateHUD();
      syncClientLoops();
    } else if (msg.type === 'qualFinish') {
      updateEngineSound(0, false, false); updateRainSound('sunny', false);
      $('finishTitle').textContent = 'F1 Driving — Kvalifikace, startovní rošt';
      $('qualNote').style.display = 'block';
      updateLobbyUI();
      renderResultsList(msg.results || [], true);
      serverState = null;
      showScreen('finish');
      if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
      syncClientLoops();
    } else if (msg.type === 'finish') {
      $('finishTitle').textContent = 'F1 Driving — Výsledky závodu';
      $('qualNote').style.display = 'none';
      updateEngineSound(0, false, false); updateRainSound('sunny', false);
      if (!msg.reconnected) {
        [[523, 0.25, 0], [659, 0.25, 0.15], [784, 0.3, 0.3], [1046, 0.5, 0.45]].forEach(([f, d, dl]) => playTone(f, d, 'sine', 0.18, dl));
      }
      updateLobbyUI();
      renderResultsList(msg.results || [], false);
      serverState = null;
      showScreen('finish');
      if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
      if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('finish', { reconnected: Boolean(msg.reconnected) });
      syncClientLoops();
    }
  }
  
  function renderCarModelGrid() {
    const grid = $('carModelGrid');
    if (!grid) return;
    if (grid.childElementCount !== CAR_MODELS.length) {
      grid.replaceChildren();
      for (const m of CAR_MODELS) {
        const btn = mkEl('button', 'car-card');
        btn.type = 'button';
        btn.dataset.carModel = m.id;
        const img = document.createElement('img');
        img.src = `/assets/cars/${m.id}.webp`;
        img.alt = '';
        img.loading = 'eager';
        img.decoding = 'async';
        btn.append(img, mkEl('span', '', m.name));
        btn.addEventListener('click', () => {
          boot.setMyCarModel(m.id);
          renderCarModelGrid();
          sendMsg({ type: 'carModel', carModel: m.id });
          saveProfilePrefs();
        });
        grid.appendChild(btn);
      }
    }
    for (const btn of grid.children) {
      setPressedState(btn, btn.dataset.carModel === boot.getMyCarModel());
    }
  }
  
  function updateLobbyUI() {
    showBannerError(lobbyError, '');
    const list = lobbyState.players || [];
    const humanCount = list.filter(p => !p.isBot).length;
    const maxBotsAllowed = Math.max(0, 8 - humanCount);
    const currentBotCount = typeof lobbyState.botCount === 'number' ? lobbyState.botCount : list.filter(p => p.isBot).length;
    const isSingleCar = list.length === 1;
  
    playerCountLabel.textContent = String(list.length);
    playersList.replaceChildren();
    for (const p of list) {
      const item = mkEl('li', p.disconnected ? 'player-item player-disconnected' : 'player-item');
      const dot = mkColorDot('color-dot', p.color);
      const meta = mkEl('div', 'player-meta');
      const modelName = (CAR_MODEL_BY_ID[p.carModel] || CAR_MODELS[0]).name;
      const modelEl = mkEl('span', 'player-model', p.disconnected ? `${modelName} · odpojen` : modelName);
      if (p.disconnected) modelEl.style.color = '#fbbf24';
      meta.append(
        mkEl('span', 'player-name', p.name + (p.id === myId ? ' (ty)' : '')),
        modelEl
      );
      item.append(dot, meta);
      if (p.isHost) item.appendChild(mkEl('span', 'host-badge', 'HOSTITEL'));
      else if (p.isBot) {
        const b = mkEl('span', 'host-badge', 'AI');
        b.style.background = 'linear-gradient(180deg, #38bdf8, #0284c7)'; b.style.color = '#090d16';
        item.appendChild(b);
      }
      playersList.appendChild(item);
    }
  
    const pills = $('summaryPills');
    const summaryPillEls = [
      mkEl('span', 'pill', MODE_NAMES[lobbyState.mode] || 'Časovka'),
      mkEl('span', 'pill', SPEED_NAMES[lobbyState.speed] || 'Normální'),
      mkEl('span', 'pill', WEATHER_NAMES[lobbyState.weather] || 'Slunečno'),
      mkEl('span', 'pill', BIOME_NAMES[lobbyState.biome] || 'Evropa'),
      mkEl('span', 'pill', MAP_NAMES[lobbyState.mapSize] || 'Standardní'),
      mkEl('span', 'pill', `${currentBotCount} botů`)
    ];
    if (lobbyState.qualifying && list.length >= 2) {
      summaryPillEls.push(mkEl('span', 'pill', 'Kvalifikace (1 kolo)'));
    }
    pills.replaceChildren(...summaryPillEls);
  
    document.querySelectorAll('.host-only').forEach(el => {
      if (!el.classList.contains('tab-pane')) {
        el.style.display = isHost ? ((el.classList.contains('lobby-tabs') || el.classList.contains('lobby-preset-row')) ? 'grid' : 'block') : 'none';
      }
    });
    document.querySelectorAll('.guest-only').forEach(el => { el.style.display = isHost ? 'none' : 'block'; });
    syncLobbyTabSemantics(isHost);
    if (!isHost) activateLobbyTab('race');
  
    const syncSeg = (sel, isSel, isDis) => document.querySelectorAll(sel).forEach(b => {
      setPressedState(b, isSel(b)); b.disabled = isDis(b);
    });
    syncSeg('.bot-count-btn', b => Number(b.dataset.bots) === currentBotCount, b => !isHost || Number(b.dataset.bots) > maxBotsAllowed);
    syncSeg('.bot-diff-btn', b => b.dataset.botDiff === (lobbyState.botDifficulty || 'medium'), () => !isHost || currentBotCount === 0);
    syncSeg('.mode-btn', b => b.dataset.mode === lobbyState.mode, b => !isHost || (isSingleCar && b.dataset.mode !== 'time'));
    syncSeg('.speed-btn', b => b.dataset.speed === lobbyState.speed, () => !isHost);
    syncSeg('.weather-btn', b => b.dataset.weather === (lobbyState.weather || 'sunny'), () => !isHost);
    syncSeg('.biome-btn', b => b.dataset.biome === (lobbyState.biome || 'europe'), () => !isHost);
    syncSeg('.sound-preset-btn', b => b.dataset.soundPreset === boot.getSoundPreset(), () => false);
    syncSeg('.hand-layout-btn', b => b.dataset.handLayout === handLayout, () => false);
    syncSeg('.map-size-btn', b => b.dataset.mapSize === (lobbyState.mapSize || 'standard'), () => !isHost);
    syncSeg('.qual-btn', b => (b.dataset.qualifying === 'true') === Boolean(lobbyState.qualifying), () => !isHost || isSingleCar);
    syncSeg('.lobby-preset-btn', b => b.dataset.lobbyPreset === lobbyState.activePreset, () => !isHost);
  
    if (screens.lobby && screens.lobby.classList.contains('active')) {
      ensureCarSpritesLoaded();
      renderCarModelGrid();
    }
    trackStatusLabel.textContent = lobbyState.hasTrack && trackData ? `připravena, ${Math.round(trackData.length)} m` : 'nenakreslena';
    hostLobbyControls.style.display = isHost ? 'flex' : 'none';
    if (screens.lobby) screens.lobby.classList.toggle('is-host', isHost);
    guestLobbyNotice.style.display = isHost ? 'none' : 'block';
    $('soloNote').style.display = (isHost && isSingleCar) ? 'block' : 'none';
    const soloSettingsBannerEl = $('soloSettingsBanner');
    if (soloSettingsBannerEl) soloSettingsBannerEl.style.display = (isHost && isSingleCar) ? 'flex' : 'none';
    const qualSoloNoteEl = $('qualSoloNote');
    if (qualSoloNoteEl) qualSoloNoteEl.style.display = (isHost && isSingleCar) ? 'block' : 'none';
    const modeRuleCaptionEl = $('modeRuleCaption');
    if (modeRuleCaptionEl) {
      modeRuleCaptionEl.textContent = isSingleCar
        ? SOLO_MODE_RULE_CAPTION
        : (MODE_RULE_CAPTIONS[lobbyState.mode] || MODE_RULE_CAPTIONS.time);
    }
    syncLobbyNoticeAnnouncements();
    startRaceBtn.disabled = !(isHost && list.length >= 1 && lobbyState.hasTrack && (list.length >= 2 || lobbyState.mode === 'time'));
    backToLobbyBtn.style.display = isHost ? 'inline-flex' : 'none';
    finishGuestWait.style.display = isHost ? 'none' : 'block';
    if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
    if (!hudExitConfirm || !hudExitConfirm.isArmed()) resetHudExitConfirm();
  }
  
  const bindHostBtns = (sel, build) => document.querySelectorAll(sel).forEach(b => b.addEventListener('click', () => { if (isHost) sendMsg(build(b)); }));
  bindHostBtns('.bot-count-btn', b => ({ type: 'bots', count: Number(b.dataset.bots) }));
  bindHostBtns('.bot-diff-btn', b => ({ type: 'botDifficulty', difficulty: b.dataset.botDiff }));
  bindHostBtns('.mode-btn', b => ({ type: 'mode', mode: b.dataset.mode }));
  bindHostBtns('.speed-btn', b => ({ type: 'speed', speed: b.dataset.speed }));
  bindHostBtns('.weather-btn', b => ({ type: 'weather', weather: b.dataset.weather }));
  bindHostBtns('.biome-btn', b => ({ type: 'biome', biome: b.dataset.biome }));
  bindHostBtns('.map-size-btn', b => ({ type: 'mapSize', mapSize: b.dataset.mapSize }));
  bindHostBtns('.qual-btn', b => ({ type: 'qualifying', qualifying: b.dataset.qualifying === 'true' }));
  bindHostBtns('#lobbyPresetRow .lobby-preset-btn', b => ({ type: 'presetTrack', preset: b.dataset.lobbyPreset }));
  const addOneBotBtn = $('addOneBotBtn');
  if (addOneBotBtn) addOneBotBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'bots', count: 1 }); });
  
  document.querySelectorAll('.sound-preset-btn').forEach(b => b.addEventListener('click', () => {
    boot.setSoundPreset(b.dataset.soundPreset); ensureAudio(); applySoundPreset(); playSoundPresetPreview(boot.getSoundPreset()); saveProfilePrefs();
  }));
  
  const inviteBtn = $('inviteBtn');
  const inviteStatus = $('inviteStatus');
  let inviteStatusTimer = null;
  inviteBtn.addEventListener('click', async () => {
    const shareUrl = window.location.origin + '/';
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: 'F1 Driving', text: 'Pojď si zazávodit v F1 Driving!', url: shareUrl });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    let copied = false;
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(shareUrl); copied = true; } } catch {}
    if (!copied) {
      const ta = mkEl('textarea'); ta.value = shareUrl; ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
      document.body.appendChild(ta); ta.select();
      try { copied = document.execCommand('copy'); } catch {}
      ta.remove();
      if (isElementFocusable(inviteBtn)) inviteBtn.focus();
    }
    inviteStatus.textContent = copied ? 'Odkaz zkopírován!' : `Zkopíruj odkaz ručně: ${shareUrl}`;
    clearTimeout(inviteStatusTimer);
    inviteStatusTimer = setTimeout(() => { inviteStatus.textContent = ''; }, 2600);
  });
  

  openDrawBtn.addEventListener('click', () => {
    if (!isHost) return;
    loadDrawEditorModule().then((ed) => ed.openDrawScreen()).catch(() => {
      showBannerError(lobbyError, 'Nepodařilo se načíst editor tratě.');
    });
  });
  document.querySelectorAll('#lobbyPresetsSection .lobby-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!isHost) return;
      loadDrawEditorModule().then((ed) => ed.applyLobbyPreset(btn.dataset.preset, btn.textContent.trim())).catch(() => {});
    });
  });
  startRaceBtn.addEventListener('click', () => { if (isHost) { stopSoundPresetPreview(); ensureAudio(); sendMsg({ type: 'start' }); } });
  backToLobbyBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'toLobby' }); });
  

  function syncClientLoops() {
    const raceActive = Boolean(screens.race && screens.race.classList.contains('active'));
    if (raceRenderer) {
      if (raceActive && !document.hidden) raceRenderer.startRenderLoop();
      else raceRenderer.stopRenderLoop();
      const phaseActive = Boolean(serverState && (serverState.phase === 'countdown' || serverState.phase === 'race'));
      const wsOpen = Boolean(ws && ws.readyState === WebSocket.OPEN);
      if (raceActive && phaseActive && wsOpen) raceRenderer.startInputLoop();
      else raceRenderer.stopInputLoop();
    }
    const joinActive = Boolean(screens.join && screens.join.classList.contains('active'));
    if (joinActive && !document.hidden) startLobbyStatusLoop();
    else stopLobbyStatusLoop();
  }

  function renderResultsList(results, isQual) {
    resultsList.replaceChildren();
    for (const r of results) {
      const isRetired = !isQual && (r.status === 'exploded' || r.status === 'eliminated' || r.status === 'unfinished');
      const podiumCls = (!isRetired && r.position >= 1 && r.position <= 3) ? ` podium-${r.position}` : '';
      const row = mkEl('li', `result-row${podiumCls}`);
      const main = mkEl('div', 'result-main');
      const identity = mkEl('div', 'result-identity');
      const rankSpan = mkEl('span', 'result-rank', `${r.position}.`);
      const dot = mkColorDot('color-dot', r.color);
      const mName = (CAR_MODEL_BY_ID[r.carModel] || CAR_MODELS[0]).name;
      const driverBox = mkEl('div', 'result-driver');
      driverBox.append(
        mkEl('div', 'result-driver-name', r.name || 'Jezdec'),
        mkEl('div', 'result-driver-model', mName)
      );
      identity.append(rankSpan, dot, driverBox);
  
      const statusSpan = mkEl('span', 'result-status');
      if (isQual) {
        statusSpan.textContent = r.totalTime ? formatRaceTime(r.totalTime) : 'nedojel';
        if (!r.totalTime) statusSpan.classList.add('is-unfinished');
      } else if (r.status === 'exploded') {
        statusSpan.textContent = 'vybouchl';
        statusSpan.classList.add('is-exploded');
      } else if (r.status === 'eliminated') {
        statusSpan.textContent = 'vyřazen';
        statusSpan.classList.add('is-eliminated');
      } else if (r.status === 'unfinished') {
        statusSpan.textContent = 'nedojel';
        statusSpan.classList.add('is-unfinished');
      } else {
        statusSpan.textContent = r.totalTime ? formatRaceTime(r.totalTime) : '—';
      }
      main.append(identity, statusSpan);
      row.appendChild(main);
  
      if (!isQual) {
        const metricsGrid = mkEl('div', 'result-metrics');
        const gapTxt = (r.gapToWinner === null || r.gapToWinner === undefined || !Number.isFinite(r.gapToWinner))
          ? '—'
          : ('+' + formatRaceTime(r.gapToWinner));
        const maxSpeedTxt = `${Number.isFinite(r.maxSpeedKmh) ? Math.round(r.maxSpeedKmh) : (r.maxSpeedKmh || 0)} km/h`;
        const offTrackTxt = `${r.offSecondsTotal || 0} s`;
        const bestLapTxt = r.bestLap ? formatRaceTime(r.bestLap) : '—';
        const metricItems = [
          ['Nejlepší kolo', bestLapTxt],
          ['Max rychlost', maxSpeedTxt],
          ['Mimo trať', offTrackTxt],
          ['Mezera', gapTxt]
        ];
        for (const [label, value] of metricItems) {
          const cell = mkEl('div', 'result-metric');
          cell.append(
            mkEl('div', 'result-metric-label', label),
            mkEl('div', 'result-metric-value', value)
          );
          metricsGrid.appendChild(cell);
        }
        row.appendChild(metricsGrid);
  
        if (Array.isArray(r.lapTimes) && r.lapTimes.length > 0) {
          const lapsWrap = mkEl('div', 'result-laps');
          for (let i = 0; i < r.lapTimes.length; i++) {
            const t = r.lapTimes[i];
            const isBest = Boolean(r.bestLap) && t === r.bestLap;
            lapsWrap.appendChild(
              mkEl('span', isBest ? 'result-lap-chip is-best' : 'result-lap-chip', `K${i + 1} ${formatRaceTime(t)}`)
            );
          }
          row.appendChild(lapsWrap);
        }
      }
      resultsList.appendChild(row);
    }
  }

  applySoundPreset();
  applyAutoGasPref(false);
  applyHapticsPref(false);
  applyHandLayoutPref(false);
  applyWasdShortcutsPref(false);
  updateAuthUI();
  syncClientLoops();

  return {
    ensureAudio,
    connectAndJoin,
    openSocket,
    applySoundPreset,
    activateLobbyTab,
    onLogout: () => { trackPointsCache.clear(); },
    onVisibilityChange: () => {
      handleAudioLifecycle(document.hidden);
      if (document.hidden && raceRenderer) raceRenderer.clearDrivingInputs();
      syncClientLoops();
      if (!document.hidden) recoverConnectionIfNeeded();
    }
  };
}
