export function initSession(boot) {
  const {
    appConfig,
    srAnnounceState,
    announceStatus,
    resetHudAnnouncements,
    attachDescribedBy,
    detachDescribedBy,
    clearBannerFieldError,
    showBannerError,
    isSafeCzechErrorMessage,
    mapApiErrorMessage,
    formatApiErrorMessage,
    apiFetch,
    readLocalPrefs,
    writeLocalPrefs,
    saveProfilePrefs,
    updateAuthUI,
    clearOAuthReturnDraft,
    saveOAuthReturnDraft,
    readOAuthReturnDraft,
    startGoogleOAuthLogin,
    startGoogleLogin,
    loadLobbyStatus,
    startLobbyStatusLoop,
    stopLobbyStatusLoop,
    refreshJoinLobbyStatusIfActive,
    loadQrModule
  } = boot;


      const TAU = Math.PI * 2, ROAD_HALF = 58, RENDER_DELAY_MS = 100, SNAP_BUFFER_MAX = 10, PARTICLE_MAX = 400, SKID_MAX = 1600;
      let WORLD_W = 1600, WORLD_H = 900;
      const $ = (id) => document.getElementById(id);
      const mkEl = (tag, cls, txt) => {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (txt !== undefined) e.textContent = txt;
        return e;
      };
      const mkColorDot = (cls, color) => {
        const dot = mkEl('span', cls);
        dot.setAttribute('aria-hidden', 'true');
        if (color) dot.style.backgroundColor = color;
        return dot;
      };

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
      function getBiomeAssetUrls(biome) {
        const b = BIOME_ASSET_MANIFEST[biome] ? biome : 'europe';
        const manifest = BIOME_ASSET_MANIFEST[b];
        const list = [];
        for (const t of SHARED_TRACK_ASSETS.textures) list.push({ bucket: 'textures', key: t, url: `/assets/textures/${t}.webp` });
        for (const p of SHARED_TRACK_ASSETS.props) list.push({ bucket: 'props', key: p, url: `/assets/props/${p}.webp` });
        for (const t of manifest.textures) list.push({ bucket: 'textures', key: t, url: `/assets/textures/${t}.webp` });
        for (const p of manifest.props) list.push({ bucket: 'props', key: p, url: `/assets/props/${p}.webp` });
        return list;
      }
      function isAssetUsedByBiome(bucket, key, biome) {
        if (bucket !== 'textures' && bucket !== 'props') return false;
        if (SHARED_TRACK_ASSETS[bucket].includes(key)) return true;
        const manifest = BIOME_ASSET_MANIFEST[biome] || BIOME_ASSET_MANIFEST.europe;
        return manifest[bucket].includes(key);
      }
      let raceAssetBatchBiome = null;
      let biomeBatchHasLoadedAsset = false;
      let biomeBatchRegistering = false;
      function hasPendingBiomeAssets(biome) {
        const b = BIOME_ASSET_MANIFEST[biome] ? biome : 'europe';
        const batchAssets = getBiomeAssetUrls(b);
        for (let i = 0; i < batchAssets.length; i++) {
          if (ASSET_LOAD_STATE.get(batchAssets[i].url) === 'loading') return true;
        }
        return false;
      }
      function scheduleTrackRebake(bucket, key, didLoad = true) {
        if (!trackData) return;
        const inRace = Boolean(screens.race && screens.race.classList.contains('active'));
        const b = inRace ? getActiveBiome() : (raceAssetBatchBiome || getActiveBiome());
        if (bucket && key) {
          if (!isAssetUsedByBiome(bucket, key, b)) return;
          if (didLoad !== false) biomeBatchHasLoadedAsset = true;
        }
        if (biomeBatchRegistering) return;
        if (!inRace && raceAssetBatchBiome !== b) return;
        if (hasPendingBiomeAssets(b)) return;
        if (!biomeBatchHasLoadedAsset) return;
        biomeBatchHasLoadedAsset = false;
        if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
        bakedWorldKey = null;
        const w = (raceMeta.weather || lobbyState.weather) || 'sunny';
        bakeRealistic3DTrack(trackData, w, b);
      }
      function preloadImageAsset(bucket, key, url, triggersRebake) {
        if (ASSET_LOAD_STATE.has(url)) return;
        ASSET_LOAD_STATE.set(url, 'loading');
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          ASSET_LOAD_STATE.set(url, 'loaded');
          IMG_ASSETS[bucket][key] = img;
          if (bucket === 'cars' && typeof carSpriteCache !== 'undefined') carSpriteCache.clear();
          if (triggersRebake) scheduleTrackRebake(bucket, key, true);
        };
        img.onerror = () => {
          ASSET_LOAD_STATE.delete(url);
          if (triggersRebake) scheduleTrackRebake(bucket, key, false);
        };
        img.src = url;
      }
      function ensureCarSpritesLoaded() {
        for (const m of CAR_MODELS) preloadImageAsset('cars', m.id, `/assets/cars/${m.id}.webp`, false);
      }
      function ensureBiomeAssetsLoaded(biome) {
        const b = BIOME_ASSET_MANIFEST[biome] ? biome : 'europe';
        if (raceAssetBatchBiome !== b) {
          raceAssetBatchBiome = b;
          biomeBatchHasLoadedAsset = false;
        }
        const batchAssets = getBiomeAssetUrls(b);
        biomeBatchRegistering = true;
        try {
          for (let i = 0; i < batchAssets.length; i++) {
            const a = batchAssets[i];
            preloadImageAsset(a.bucket, a.key, a.url, true);
          }
        } finally {
          biomeBatchRegistering = false;
        }
        if (biomeBatchHasLoadedAsset) scheduleTrackRebake();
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
      const BOT_DIFF_NAMES = { easy: 'Lehká', medium: 'Střední', hard: 'Těžká', mixed: 'Smíšená' };
      const GUEST_LOBBY_DEFAULT_NOTICE = 'Čeká se na hostitele, až nastaví trať a odstartuje závod…';
      const GUEST_LOBBY_EDITING_NOTICE = 'Hostitel právě kreslí trať…';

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
      function applyFocusSafeState(target, mutate, fallbacks = []) {
        const activeBefore = document.activeElement;
        const hadFocus = Boolean(
          target
          && activeBefore
          && activeBefore !== document.body
          && activeBefore !== document.documentElement
          && (activeBefore === target || (typeof target.contains === 'function' && target.contains(activeBefore)))
        );
        if (typeof mutate === 'function') mutate();
        if (!hadFocus || isElementFocusable(activeBefore)) return false;
        const tryFocusCandidate = (candidateOrFn) => {
          const candidate = typeof candidateOrFn === 'function' ? candidateOrFn() : candidateOrFn;
          if (candidate && candidate !== activeBefore && isElementFocusable(candidate)) {
            candidate.focus();
            return true;
          }
          return false;
        };
        if (Array.isArray(fallbacks)) {
          for (const candidateOrFn of fallbacks) {
            if (tryFocusCandidate(candidateOrFn)) return true;
          }
        }
        const attrSelector = target && typeof target.getAttribute === 'function'
          ? target.getAttribute('data-focus-fallback')
          : null;
        if (attrSelector && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
          for (const rawSelector of String(attrSelector).split(',')) {
            const selector = rawSelector.trim();
            if (!selector) continue;
            let candidate = null;
            try { candidate = document.querySelector(selector); } catch {}
            if (tryFocusCandidate(candidate)) return true;
          }
        }
        if (typeof SCREEN_FOCUS_TARGETS !== 'undefined' && SCREEN_FOCUS_TARGETS && typeof getActiveScreenName === 'function') {
          const screenFallback = SCREEN_FOCUS_TARGETS[getActiveScreenName()];
          if (tryFocusCandidate(screenFallback)) return true;
        }
        return false;
      }
      function focusFirstFocusable(candidates) {
        if (!Array.isArray(candidates)) return null;
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          if (isElementFocusable(el)) {
            el.focus({ preventScroll: true });
            return el;
          }
        }
        return null;
      }
      const SCREEN_FOCUS_TARGETS = {
        join: () => $('playerNameInput'),
        lobby: () => screens.lobby.querySelector('h1'),
        draw: () => screens.draw.querySelector('.preset-track-btn'),
        race: () => screens.race,
        finish: () => $('finishTitle')
      };
      const LOBBY_TAB_TITLES = {
        race: 'Lobby: Závod - F1 Driving',
        settings: 'Lobby: Nastavení - F1 Driving',
        tracks: 'Lobby: Tratě - F1 Driving'
      };
      let finishMode = 'race';
      function getActiveScreenName() {
        for (const [key, el] of Object.entries(screens)) {
          if (el && el.classList.contains('active')) return key;
        }
        return 'join';
      }
      function getActiveLobbyTabName() {
        for (const [key, pane] of Object.entries(lobbyTabPanes)) {
          if (pane && pane.classList.contains('active')) return key;
        }
        return 'race';
      }
      function syncDocumentTitle() {
        const activeScreen = getActiveScreenName();
        let title = 'Připojení - F1 Driving';
        if (activeScreen === 'lobby') {
          title = isHost
            ? (LOBBY_TAB_TITLES[getActiveLobbyTabName()] || LOBBY_TAB_TITLES.race)
            : 'Lobby - F1 Driving';
        } else if (activeScreen === 'draw') {
          title = 'Editor tratě - F1 Driving';
        } else if (activeScreen === 'race') {
          title = 'Závod - F1 Driving';
        } else if (activeScreen === 'finish') {
          title = finishMode === 'qual'
            ? 'Kvalifikace, startovní rošt - F1 Driving'
            : 'Výsledky závodu - F1 Driving';
        }
        if (document.title !== title) document.title = title;
      }
      function showScreen(name, focusTarget) {
        if (name !== 'lobby' && qrModal && (qrModal.open || qrModal.classList.contains('open'))) {
          closeQrModal(false);
        }
        if (typeof resetHudExitConfirm === 'function') resetHudExitConfirm();
        if (typeof resetLobbyExitConfirm === 'function') resetLobbyExitConfirm();
        if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
        if (name !== 'race' && typeof closeRaceMenu === 'function') closeRaceMenu(false);
        if (name !== 'race' && typeof closeRaceHelpSheet === 'function') closeRaceHelpSheet(false);
        if (name !== 'race' && typeof syncCountdownHint === 'function') syncCountdownHint(false, false);
        if (name === 'join' || name === 'lobby' || name === 'finish') {
          serverState = null;
          raceAssetBatchBiome = null;
          biomeBatchHasLoadedAsset = false;
        }
        for (const k of Object.keys(screens)) screens[k].classList.toggle('active', k === name);
        syncDocumentTitle();
        if (typeof syncLobbyNoticeAnnouncements === 'function') syncLobbyNoticeAnnouncements(name === 'lobby');
        if (name !== 'race') {
          if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
          if (typeof resetSpectatorState === 'function') resetSpectatorState();
          if (typeof clearDrivingInputs === 'function') clearDrivingInputs();
          if (typeof syncSteeringOnboardingCue === 'function') syncSteeringOnboardingCue();
          if (typeof resetHudAnnouncements === 'function') resetHudAnnouncements();
          if (typeof resetRaceFeelState === 'function') resetRaceFeelState();
          if (typeof Haptics !== 'undefined') Haptics.stop();
          if (typeof resetLeaderboard === 'function') resetLeaderboard();
          if (typeof updateEngineSound === 'function') updateEngineSound(0, false, false);
          if (typeof updateRainSound === 'function') updateRainSound('sunny', false);
          if (typeof scheduleIdleAudioSuspend === 'function') scheduleIdleAudioSuspend();
          if (hudWrongWay) hudWrongWay.style.display = 'none';
        } else {
          if (typeof resetHudCache === 'function') resetHudCache();
          if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
          if (typeof stopSoundPresetPreview === 'function') stopSoundPresetPreview();
          if (typeof soundOn !== 'undefined' && soundOn && typeof audioCtx !== 'undefined' && audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') && typeof ensureAudio === 'function') {
            ensureAudio();
          }
          if (typeof syncSteeringZoneTop === 'function') syncSteeringZoneTop();
          if (typeof raceCountdownHintDismissed !== 'undefined') raceCountdownHintDismissed = false;
          if (typeof syncRaceHelpContent === 'function') syncRaceHelpContent();
        }
        if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
        if (name !== 'draw') {
          drawCanvasFocused = false;
          if (typeof stopDrawPulseLoop === 'function') stopDrawPulseLoop();
          if (typeof cancelClearConfirm === 'function') cancelClearConfirm();
          if (typeof resetDrawTransientGestures === 'function') resetDrawTransientGestures();
          if (typeof clearSinglePanState === 'function') clearSinglePanState();
          if (typeof resetDrawZoom === 'function') resetDrawZoom(false);
        }
        if (name !== 'lobby' && typeof showBannerError === 'function' && typeof lobbyError !== 'undefined') {
          showBannerError(lobbyError, '');
        }
        if (name !== 'finish') {
          finishScreenMode = null;
          if (typeof announceStatus === 'function') announceStatus('', 'polite', { key: 'finishStatus' });
        }
        if (name === 'join') {
          if (typeof loadLobbyStatus === 'function') loadLobbyStatus();
        } else if (name === 'lobby') {
          screens.lobby.scrollTop = 0;
          const lobbyScrollBody = $('lobbyScrollBody');
          if (lobbyScrollBody) lobbyScrollBody.scrollTop = 0;
          carGridNeedsInitialScroll = true;
          renderCarModelGrid();
          if (typeof drawTrackPreview === 'function') drawTrackPreview(lobbyTrackCanvas, trackData);
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              if (screens.lobby && screens.lobby.classList.contains('active') && typeof syncCarGridScrollIndicators === 'function') {
                syncCarGridScrollIndicators();
              }
            });
          }
        } else if (name === 'draw') {
          if (typeof syncDrawWorkspaceOrder === 'function') syncDrawWorkspaceOrder();
          if (typeof clampDrawCursor === 'function') clampDrawCursor();
          if (typeof resizeDrawCanvas === 'function') resizeDrawCanvas();
          if (typeof refreshDrawValidationAndUI === 'function') refreshDrawValidationAndUI();
          if (typeof updateDrawKeyboardStatus === 'function') updateDrawKeyboardStatus();
        } else if (name === 'race') {
          const activeBiome = raceMeta.biome || lobbyState.biome || 'europe';
          const activeWeather = raceMeta.weather || lobbyState.weather || 'sunny';
          ensureBiomeAssetsLoaded(activeBiome);
          ensureCarSpritesLoaded();
          if (trackData && typeof ensureTrackBaked === 'function') ensureTrackBaked(trackData, activeWeather, activeBiome, false);
          resizeRaceCanvas();
          if (typeof resizeMinimapCanvas === 'function') resizeMinimapCanvas();
          if (typeof renderMinimap === 'function') renderMinimap();
          if (typeof updateGasVisual === 'function') updateGasVisual();
          if (typeof syncSteeringOnboardingCue === 'function') syncSteeringOnboardingCue();
          if (typeof refreshSteeringLayoutCache === 'function') refreshSteeringLayoutCache();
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

      const SESSION_TOKEN_KEY = 'f1_session_token';
      const DRAW_DRAFT_KEY = 'f1_draw_draft';
      const MAX_TRACK_RAW_POINTS = 5000;
      const MAX_RECONNECT_ATTEMPTS = 16;
      function saveSessionToken(tok) {
        sessionToken = tok || null;
        try {
          if (sessionToken) sessionStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
          else sessionStorage.removeItem(SESSION_TOKEN_KEY);
        } catch {}
      }
      function loadSessionToken() {
        try {
          const v = sessionStorage.getItem(SESSION_TOKEN_KEY);
          return typeof v === 'string' && v.length > 0 ? v : null;
        } catch { return null; }
      }
      function clearSessionToken() {
        sessionToken = null;
        try { sessionStorage.removeItem(SESSION_TOKEN_KEY); } catch {}
      }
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
            mapSize: lobbyState.mapSize || 'standard',
            points: capped,
            strokeState: (typeof drawStrokeState !== 'undefined' && drawStrokeState === 'open') ? 'open' : 'closed'
          }));
        } catch {}
      }
      function loadDrawDraft() {
        try {
          const raw = sessionStorage.getItem(DRAW_DRAFT_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          const expectedMap = lobbyState.mapSize || 'standard';
          if (!parsed || parsed.mapSize !== expectedMap || !Array.isArray(parsed.points)) return null;
          const pts = [];
          const limit = Math.min(parsed.points.length, MAX_TRACK_RAW_POINTS);
          for (let i = 0; i < limit; i++) {
            const p = parsed.points[i];
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) pts.push({ x: p.x, y: p.y });
          }
          if (pts.length === 0) return null;
          return {
            points: pts,
            strokeState: parsed.strokeState === 'open' ? 'open' : 'closed'
          };
        } catch { return null; }
      }
      function clearDrawDraft() {
        try { sessionStorage.removeItem(DRAW_DRAFT_KEY); } catch {}
      }
      function restoreDrawDraftIfNeeded() {
        if (rawDrawPoints.length === 0) {
          const draft = loadDrawDraft();
          if (draft) {
            rawDrawPoints = draft.points;
            drawStrokeState = draft.strokeState === 'open' ? 'open' : 'closed';
          } else if (
            !drawBackdropSuppressed &&
            lobbyState.hasTrack &&
            trackData &&
            Array.isArray(trackData.center) &&
            trackData.center.length > 0 &&
            trackDataMapSize === (lobbyState.mapSize || 'standard')
          ) {
            const hydrated = [];
            const limit = Math.min(trackData.center.length, MAX_TRACK_RAW_POINTS);
            for (let i = 0; i < limit; i++) {
              const p = trackData.center[i];
              if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                hydrated.push({ x: p.x, y: p.y });
              }
            }
            if (hydrated.length > 0) {
              rawDrawPoints = hydrated;
              drawStrokeState = 'closed';
            }
          }
        }
      }

      let ws = null, myId = null, isHost = false, prevIsHost = null, myColor = '#e11d2e', myCarModel = 'f1', hasExplicitCarModel = false, sessionToken = loadSessionToken();
      let hostGraceDeadlineMs = 0, hostGraceTotalSec = 12, hostGraceTimerId = null, lastAnnouncedHostGraceKey = null;
      let lastHandledHandoffId = 0, hostHandoffBannerState = null;
      let reconnectTimer = null, reconnectAttempts = 0, pendingTrackSave = false, intentionalLeave = false;
      let hudExitConfirm = null;
      let lobbyExitConfirm = null;
      let backToLobbyConfirm = null;
      let finishScreenMode = null;
      let trackData = null, trackDataMapSize = null, showFpsDebug = false;
      let lobbyState = { players: [], mode: 'time', speed: 'normal', weather: 'sunny', biome: null, mapSize: 'standard', hasTrack: false, activePreset: null, activeTrack: null, hostEditingTrack: false, phase: 'lobby' };
      let raceMeta = { mode: 'time', speed: 'normal', weather: 'sunny', biome: null, mapSize: 'standard', worldW: 1600, worldH: 900, isQualifying: false, lapsTarget: 3, players: new Map() };
      const knownCars = new Map();
      let lastStateQual = null;
      let bakedWorldCanvas = null, bakedWorldKey = null, bakedWorldDirty = false, turfPatternCanvas = null, asphaltPatternCanvas = null;
      let bakedTrackCurv = null, bakedKerbIndices = null, bakedTrackCurvSource = null;
      let floodlightGlowCanvas = null, trackBakeFallbackTimer = null, trackBakeFallbackKey = null;
      const TRACK_BAKE_FALLBACK_MS = 500;
      const FLOODLIGHT_GLOW_RADIUS = 82;
      let rawDrawPoints = [], drawStrokeState = 'empty', isDrawingTrack = false, drawBackdropSuppressed = false;
      let drawPointerId = null, pendingDraw = null, drawSegmentStartCount = 0;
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
      let drawFrameRaf = 0;
      let drawNeedsValidationSync = false;
      let drawNeedsZoomUiSync = false;
      let drawNeedsRender = false;
      let drawCanvasRect = null;
      let drawCursor = { x: WORLD_W * 0.5, y: WORLD_H * 0.5 };
      let drawCanvasFocused = false, drawKeyboardUsed = false, activePresetKey = null;
      let serverState = null, renderCars = new Map(), offTrackNearest = null, goBannerUntil = 0;
      const offTrackNearestBuf = { x: 0, y: 0, dist: 0 };
      const CAM_SHAKE_MAX_PX = 10, CAM_TRAUMA_DECAY = 2.6, COLLISION_TRAUMA = 0.45, EXPLOSION_TRAUMA = 0.95, ELIMINATION_TRAUMA = 0.7;
      const EXPLOSION_OFF_THRESHOLD = 0.05;
      let camTrauma = 0, camShakePhase = 0;
      const camShakeOut = { x: 0, y: 0 };
      const camCenterOut = { x: 0, y: 0 };
      const WORLD_BLIT_MARGIN = 2;
      const worldBlitRectOut = { sx: 0, sy: 0, sw: 0, sh: 0 };
      let offTrackVignetteCache = null, offTrackVignetteAlpha = 0;
      const LAP_TOAST_DURATION_MS = 1800;
      const lapTrackState = { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false };
      let lapToastTimer = null;
      const arrowPosOut = { ax: 0, ay: 0, labelX: 0, labelY: 0, flipped: false };
      const arrowObstacleRects = [];
      const arrowObstaclePool = [];
      let wasMyCarOff = false, wasMyCarSlip = false, wasMyCarKerb = false;
      const WRONG_WAY_CUE_INTERVAL_MS = 1500;
      let wasMyCarWrongWay = false, lastWrongWayCueAt = 0;
      const DEFAULT_QUAL_PAUSE_MS = 6000;
      let qualCountdownInterval = null, qualCountdownEndAt = 0;

      // Zero-GC snapshot ring buffer (SNAP_BUFFER_MAX = 10)
      const snapRing = Array.from({ length: SNAP_BUFFER_MAX }, () => ({ t: 0, cars: new Map() }));
      let snapHead = 0, snapCount = 0;
      const snapAt = (i) => snapRing[(snapHead + i) % SNAP_BUFFER_MAX];

      // Zero-GC swap-pop particle pool (PARTICLE_MAX = 400) & batched draw buckets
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

      // Zero-GC skid mark ring buffer (SKID_MAX = 1600) with world-space bounding box for direct culled rendering
      const skidX = new Float32Array(SKID_MAX);
      const skidY = new Float32Array(SKID_MAX);
      const skidOff = new Uint8Array(SKID_MAX);
      let skidHead = 0, skidCount = 0;
      let skidMinX = Infinity, skidMinY = Infinity, skidMaxX = -Infinity, skidMaxY = -Infinity;
      function clearSkidMarks() {
        skidHead = 0; skidCount = 0;
        skidMinX = Infinity; skidMinY = Infinity; skidMaxX = -Infinity; skidMaxY = -Infinity;
      }

      const reducedMotionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
      let prefersReducedMotion = Boolean(reducedMotionQuery && reducedMotionQuery.matches);
      if (reducedMotionQuery) {
        const onReducedMotionChange = (e) => {
          prefersReducedMotion = Boolean(e.matches);
          if (prefersReducedMotion) { particleCount = 0; camTrauma = 0; camShakeOut.x = 0; camShakeOut.y = 0; }
          if (typeof Haptics !== 'undefined') Haptics.onReducedMotionChange(prefersReducedMotion);
          if (typeof syncClientLoops === 'function') syncClientLoops();
          if (screens.draw && screens.draw.classList.contains('active') && typeof renderDrawCanvas === 'function') renderDrawCanvas();
        };
        if (typeof reducedMotionQuery.addEventListener === 'function') {
          reducedMotionQuery.addEventListener('change', onReducedMotionChange);
        } else if (typeof reducedMotionQuery.addListener === 'function') {
          reducedMotionQuery.addListener(onReducedMotionChange);
        }
      }

      const coarsePointerQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
      let isCoarsePointerDevice = Boolean(coarsePointerQuery && coarsePointerQuery.matches);
      if (coarsePointerQuery) {
        const onCoarsePointerChange = (e) => {
          isCoarsePointerDevice = Boolean(e.matches);
          if (screens.draw && screens.draw.classList.contains('active') && typeof updateZoomPillUI === 'function') updateZoomPillUI();
        };
        if (typeof coarsePointerQuery.addEventListener === 'function') {
          coarsePointerQuery.addEventListener('change', onCoarsePointerChange);
        } else if (typeof coarsePointerQuery.addListener === 'function') {
          coarsePointerQuery.addListener(onCoarsePointerChange);
        }
      }

      let lastFrameTime = performance.now(), skidFrameCounter = 0;
      let renderRafId = null, inputTimerId = null;
      let lastFrameFps = 0, stateMsgCount = 0, stateMsgWindowStart = performance.now(), statesPerSecond = 0, debugLastUpdate = 0;
      const rainDrops = Array.from({ length: 140 }, () => ({ x: Math.random() * 1200, y: Math.random() * 900, len: 16 + Math.random() * 14, speed: 650 + Math.random() * 250 }));
      const fogClouds = Array.from({ length: 18 }, () => ({ x: Math.random() * WORLD_W, y: Math.random() * WORLD_H, r: 180 + Math.random() * 220, vx: 8 + Math.random() * 10, vy: -3 + Math.random() * 6, alpha: 0.14 + Math.random() * 0.14 }));

      const STEERING_DEADZONE_PX = 10, STEERING_DEADZONE_SQ = STEERING_DEADZONE_PX * STEERING_DEADZONE_PX, STEERING_NUB_MAX_SVG = 54;
      const ONE_THUMB_COAST_RING_SVG_R = 44, ONE_THUMB_HYSTERESIS_PX = 4;
      const STEERING_CUE_SEEN_KEY = 'f1DrivingSteeringCueSeenV1';
      const AUTO_GAS_KEY = 'f1DrivingAutoGasV11';
      const CONTROL_MODE_KEY = 'f1DrivingControlModeV1';
      const CONTROL_MODES = ['manual', 'auto_gas', 'one_thumb'];
      const CONTROL_MODE_LABELS = { manual: 'Manuální', auto_gas: 'Auto-plyn', one_thumb: 'Jedním palcem' };
      const ONE_THUMB_MODE_GUIDANCE = 'blízko středu volantu řídíš na volnoběh, tahem k okraji přidáváš plyn.';
      const CONTROL_MODE_COPY = {
        oneThumbGuidance: ONE_THUMB_MODE_GUIDANCE,
        lobbyHint: `Řízení: táhni prstem ve směru jízdy (360° kolem volantu). Auto-plyn: pedál se přepne na UBRAT a strana volantu zůstane zachovaná. Jedním palcem: ${ONE_THUMB_MODE_GUIDANCE}`,
        oneThumbCueIdle: 'VOLNOBĚH · TÁHNI VEN = PLYN',
        oneThumbCueCoast: 'VOLNOBĚH · BLÍZKO STŘEDU',
        oneThumbCueThrottle: 'PLYN · STŘED = VOLNOBĚH'
      };
      const HAND_LAYOUT_KEY = 'f1DrivingHandLayoutV1';
      const STEERING_MODE_KEY = 'f1DrivingSteeringModeV11';
      let steeringHeading = 0, gasPressed = false, gasButtonKeyHeld = false, steeringPointerId = null, controlMode = 'manual', autoGasEnabled = false, hapticsEnabled = true, handLayout = 'left', steeringMode = 'wheel', windowBlurred = false;
      let steeringOriginX = null, steeringOriginY = null;
      let oneThumbThrottleActive = false, oneThumbCoastSteering = false, steeringCueSeen = false;
      let raceHelpOpen = false, raceCountdownHintDismissed = false;
      let cachedWheelSize = 140;
      try {
        steeringCueSeen = localStorage.getItem(STEERING_CUE_SEEN_KEY) === '1';
      } catch {}
      try {
        const storedControlMode = localStorage.getItem(CONTROL_MODE_KEY);
        if (storedControlMode === 'manual' || storedControlMode === 'auto_gas' || storedControlMode === 'one_thumb') {
          controlMode = storedControlMode;
        } else {
          const storedAutoGas = localStorage.getItem(AUTO_GAS_KEY);
          if (storedAutoGas === 'true') controlMode = 'auto_gas';
          else if (storedAutoGas === 'false') controlMode = 'manual';
        }
      } catch {}
      autoGasEnabled = controlMode === 'auto_gas';
      try {
        const storedHandLayout = localStorage.getItem(HAND_LAYOUT_KEY);
        if (storedHandLayout === 'right' || storedHandLayout === 'left') handLayout = storedHandLayout;
      } catch {}
      try {
        const storedSteeringMode = localStorage.getItem(STEERING_MODE_KEY);
        if (storedSteeringMode === 'buttons' || storedSteeringMode === 'wheel') steeringMode = storedSteeringMode;
      } catch {}
      let lastSentHeading = null, lastSentGas = null, lastInputSentAt = 0;
      const gasPointerIds = new Set(), keysDown = { left: false, right: false, up: false };
      const tapSteerPointers = { left: new Set(), right: new Set() };
      const tapSteerKeyHeld = { left: false, right: false };
      const tapSteerPointerDownAt = { left: 0, right: 0 };
      const tapSteerRecentPointerUpAt = { left: 0, right: 0 };

      const joinError = $('joinError'), lobbyError = $('lobbyError'), lobbyInfo = $('lobbyInfo'), drawError = $('drawError');
      const playerNameInput = $('playerNameInput'), joinBtn = $('joinBtn');
      const playerCountLabel = $('playerCountLabel'), playersList = $('playersList');
      const trackStatusLabel = $('trackStatusLabel'), lobbyTrackCanvas = $('lobbyTrackCanvas');
      const hostLobbyControls = $('hostLobbyControls'), guestLobbyNotice = $('guestLobbyNotice'), lobbyExitBtn = $('lobbyExitBtn');
      const openDrawBtn = $('openDrawBtn'), startRaceBtn = $('startRaceBtn'), drawCanvas = $('drawCanvas');
      const raceCanvas = $('raceCanvas'), minimapCanvas = $('minimapCanvas'), countdownBanner = $('countdownBanner');
      const steeringZone = $('steeringZone'), steeringWheel = $('steeringWheel'), wheelRotor = $('wheelRotor'), wheelThumbNub = $('wheelThumbNub'), wheelModeCue = $('wheelModeCue'), wheelCompassCue = $('wheelCompassCue'), gasPedal = $('gasPedal');
      const hudBar = $('hudBar'), hudSpectatorTag = $('hudSpectatorTag'), hudPos = $('hudPos'), hudLap = $('hudLap'), hudLapTime = $('hudLapTime');
      const hudSpeed = $('hudSpeed'), hudSpeedFill = $('hudSpeedFill'), hudOffLap = $('hudOffLap'), hudOffWarn = $('hudOffWarn'), hudExplodedWarn = $('hudExplodedWarn'), hudWrongWay = $('hudWrongWay'), hudLapToast = $('hudLapToast'), hudElimStatus = $('hudElimStatus'), hudQual = $('hudQual'), hudSlipBadge = $('hudSlipBadge'), audioUnlockPill = $('audioUnlockPill');
      const leaderboardEl = $('leaderboard'), startLightsEl = $('startLights'), startLightsLabel = $('startLightsLabel'), finishSelfSummary = $('finishSelfSummary'), resultsList = $('resultsList');
      const startLightNodes = startLightsEl ? Array.from(startLightsEl.querySelectorAll('.light')) : [];
      const backToLobbyBtn = $('backToLobbyBtn'), finishGuestWait = $('finishGuestWait'), finishCancelHint = $('finishCancelHint'), finishBottomAction = $('finishBottomAction'), soundToggleBtn = $('soundToggleBtn'), autoGasBtn = $('autoGasBtn'), steeringModeBtn = $('steeringModeBtn'), hapticsToggleBtn = $('hapticsToggleBtn'), handLayoutBtn = $('handLayoutBtn'), raceHelpBtn = $('raceHelpBtn'), hudExitBtn = $('hudExitBtn');
      const raceQuickMenu = $('raceQuickMenu'), raceMenuBtn = $('raceMenuBtn'), raceMenuPopover = $('raceMenuPopover');
      const tapSteeringPad = $('tapSteeringPad'), steerLeftBtn = $('steerLeftBtn'), steerRightBtn = $('steerRightBtn');
      const raceHelpSheet = $('raceHelpSheet'), raceHelpCloseBtn = $('raceHelpCloseBtn'), raceHelpTouchItem = $('raceHelpTouchItem'), raceHelpKeysSteerItem = $('raceHelpKeysSteerItem'), raceHelpKeysGasItem = $('raceHelpKeysGasItem');
      const raceCountdownHint = $('raceCountdownHint'), raceCountdownHintText = $('raceCountdownHintText'), raceCountdownHintCloseBtn = $('raceCountdownHintCloseBtn');
      const spectatorPill = $('spectatorPill'), spectatorPrevBtn = $('spectatorPrevBtn'), spectatorNextBtn = $('spectatorNextBtn'), spectatorOverviewBtn = $('spectatorOverviewBtn'), spectatorLabel = $('spectatorLabel'), spectatorDot = $('spectatorDot');
      const knockoutHoldPill = $('knockoutHoldPill'), knockoutHoldLabel = $('knockoutHoldLabel'), knockoutSkipBtn = $('knockoutSkipBtn');
      const KNOCKOUT_HOLD_MS = 1100;
      const KNOCKOUT_HOLD_REDUCED_MS = 400;
      const lateSpectatorBar = $('lateSpectatorBar'), lateSpectatorText = $('lateSpectatorText'), lateSpectatorLap = $('lateSpectatorLap'), spectatorLeaveBtn = $('spectatorLeaveBtn');
      const finishSpectatorBar = $('finishSpectatorBar'), finishSpectatorText = $('finishSpectatorText'), finishSpectatorLeaveBtn = $('finishSpectatorLeaveBtn');
      let raceMenuOpen = false;
      const spectatorState = { active: false, reason: null, mode: 'follow', targetId: null, camX: null, camY: null, holdUntil: 0, holdTimerId: null, pendingFocusFromGas: false };
      const lateSpectator = { active: false, queued: false, queuePosition: null, roomFull: false };
      const favTrackNameEl = $('favTrackName'), favTrackPublicEl = $('favTrackPublic'), saveFavBtn = $('saveFavBtn');
      const saveTrackModeGroup = $('saveTrackModeGroup'), saveModeNewBtn = $('saveModeNewBtn'), saveModeOverwriteBtn = $('saveModeOverwriteBtn');
      const trackSearchInput = $('trackSearchInput'), trackFilterChipsEl = $('trackFilterChips');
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
      const srAlertAnnouncer = $('srAlertAnnouncer'), srStatusAnnouncer = $('srStatusAnnouncer'), srActionAnnouncer = $('srActionAnnouncer');
      const hudCache = {};
      function resetHudCache() {
        for (const k of Object.keys(hudCache)) delete hudCache[k];
      }

      const busyButtons = new WeakSet();
      function isButtonBusy(button) {
        return Boolean(button && busyButtons.has(button));
      }

      async function runAsyncButtonAction(button, pendingLabel, actionFn, options = {}) {
        const isAriaDisabled = typeof button?.getAttribute === 'function' && button.getAttribute('aria-disabled') === 'true';
        if (!button || busyButtons.has(button) || button.disabled || isAriaDisabled) return undefined;
        const origText = button.textContent;
        const useAriaDisabled = Boolean(options.ariaDisabledOnly);
        busyButtons.add(button);
        if (useAriaDisabled && typeof button.setAttribute === 'function') {
          button.setAttribute('aria-disabled', 'true');
        } else {
          button.disabled = true;
        }
        button.setAttribute('aria-busy', 'true');
        if (pendingLabel) button.textContent = pendingLabel;
        try {
          return await actionFn();
        } finally {
          busyButtons.delete(button);
          if (typeof button.removeAttribute === 'function') {
            button.removeAttribute('aria-busy');
            if (useAriaDisabled) button.removeAttribute('aria-disabled');
          }
          if (!options.preserveLabel) button.textContent = origText;
          if (!useAriaDisabled) {
            button.disabled = typeof options.shouldDisableAfter === 'function'
              ? Boolean(options.shouldDisableAfter())
              : false;
          }
        }
      }

      function createInlineConfirm(config) {
        const button = config && config.button;
        if (!button) return { isArmed: () => false, reset() {}, cancel() {}, destroy() {} };
        let armed = false;
        let destroyed = false;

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

        function onClick() {
          if (destroyed || button.disabled) return;
          if (typeof config.shouldConfirm === 'function' && !config.shouldConfirm()) {
            reset(false);
            if (typeof config.onConfirm === 'function') config.onConfirm();
            return;
          }
          if (!armed) {
            if (typeof config.canArm === 'function' && !config.canArm()) return;
            arm();
            return;
          }
          reset(false);
          if (typeof config.onConfirm === 'function') config.onConfirm();
        }

        function onBlur() {
          if (!destroyed && armed) reset(true);
        }

        function onKeyDown(e) {
          if (!destroyed && armed && e.key === 'Escape') {
            e.preventDefault();
            reset(true);
          }
        }

        function onPointerDown(e) {
          if (!destroyed && armed && e.target && !button.contains(e.target)) {
            reset(true);
          }
        }

        button.addEventListener('click', onClick);
        button.addEventListener('blur', onBlur);
        window.addEventListener('keydown', onKeyDown);
        document.addEventListener('pointerdown', onPointerDown, true);

        function destroy() {
          if (destroyed) return;
          destroyed = true;
          armed = false;
          if (typeof button.removeEventListener === 'function') {
            button.removeEventListener('click', onClick);
            button.removeEventListener('blur', onBlur);
          }
          if (typeof window.removeEventListener === 'function') {
            window.removeEventListener('keydown', onKeyDown);
          }
          if (typeof document.removeEventListener === 'function') {
            document.removeEventListener('pointerdown', onPointerDown, true);
          }
        }

        return {
          isArmed: () => armed,
          reset,
          cancel: () => reset(true),
          destroy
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
        const soloTextEl = soloEl && typeof soloEl.querySelector === 'function' ? soloEl.querySelector('.solo-settings-text') : null;
        announceStatus(guestVisible ? guestEl.textContent : '', 'polite', { key: 'lobbyGuestNotice' });
        announceStatus(soloVisible ? (soloTextEl ? soloTextEl.textContent : soloEl.textContent) : '', 'polite', { key: 'lobbySoloNote' });
      }

      function showLobbyInfo(msg, durationMs = 3000) {
        lobbyInfo.textContent = msg || '';
        lobbyInfo.style.display = msg ? 'block' : 'none';
        if (msg) {
          announceStatus(msg, 'polite', { repeat: true });
          setTimeout(() => { if (lobbyInfo.textContent === msg) lobbyInfo.style.display = 'none'; }, durationMs);
        }
      }
      function clearHostGraceCountdown() {
        if (hostGraceTimerId !== null) {
          clearInterval(hostGraceTimerId);
          hostGraceTimerId = null;
        }
        hostGraceDeadlineMs = 0;
        hostGraceTotalSec = 12;
        if (lastAnnouncedHostGraceKey !== null) {
          lastAnnouncedHostGraceKey = null;
          if (typeof announceStatus === 'function') announceStatus('', 'polite', { key: 'hostGrace' });
        }
      }
      function getHostGraceRemainingSec() {
        const info = lobbyState && lobbyState.hostReconnecting;
        if (!info) return 0;
        if (hostGraceDeadlineMs > 0) {
          return Math.max(0, Math.ceil((hostGraceDeadlineMs - Date.now()) / 1000));
        }
        return Math.max(0, Math.round(Number(info.remainingSec) || 0));
      }
      function formatHostGraceBannerText(remainingSec) {
        const sec = Math.max(0, Math.round(Number(remainingSec) || 0));
        return `Hostitel se znovu připojuje… Role se předá za ${sec} s`;
      }
      function renderHostGraceBanners() {
        const info = lobbyState && lobbyState.hostReconnecting;
        const active = Boolean(info && !isHost);
        const remainingSec = active ? getHostGraceRemainingSec() : 0;
        const totalSec = Math.max(1, Number(info && info.totalSec) || hostGraceTotalSec || 12);
        const pct = active
          ? Math.max(0, Math.min(100, hostGraceDeadlineMs > 0
              ? ((Math.max(0, hostGraceDeadlineMs - Date.now()) / (totalSec * 1000)) * 100)
              : ((remainingSec / totalSec) * 100)))
          : 0;
        const text = active ? formatHostGraceBannerText(remainingSec) : '';
        const lobbyBanner = $('lobbyHostReconnectBanner');
        const lobbyText = $('lobbyHostReconnectText');
        const lobbyFill = $('lobbyHostReconnectFill');
        if (lobbyBanner) lobbyBanner.style.display = active ? 'block' : 'none';
        if (lobbyText && active) lobbyText.textContent = text;
        if (lobbyFill) lobbyFill.style.width = `${pct.toFixed(1)}%`;

        const isQualPause = typeof isQualPauseFinishMode === 'function' && isQualPauseFinishMode();
        const showFinishGrace = active && !isQualPause;
        const finishBanner = $('finishHostReconnectBanner');
        const finishText = $('finishHostReconnectText');
        const finishFill = $('finishHostReconnectFill');
        if (finishBanner) finishBanner.style.display = showFinishGrace ? 'block' : 'none';
        if (finishText && showFinishGrace) finishText.textContent = text;
        if (finishFill) finishFill.style.width = `${pct.toFixed(1)}%`;

        const reconnectingSub = (typeof document !== 'undefined' && typeof document.querySelector === 'function')
          ? document.querySelector('#playersList .player-model[data-host-reconnecting="true"]')
          : null;
        if (reconnectingSub && info) {
          const baseModel = reconnectingSub.dataset.modelName || 'Formula 1';
          reconnectingSub.textContent = `${baseModel} · připojuje se (${remainingSec} s)`;
        }
      }
      function syncHostGraceCountdown(reconnecting) {
        if (!reconnecting || isHost) {
          clearHostGraceCountdown();
          renderHostGraceBanners();
          return;
        }
        const totalSec = Math.max(1, Math.round(Number(reconnecting.totalSec) || 12));
        const remainingSec = Math.max(0, Math.round(Number(reconnecting.remainingSec) || 0));
        hostGraceTotalSec = totalSec;
        hostGraceDeadlineMs = Date.now() + remainingSec * 1000;
        const graceKey = `${reconnecting.hostId || 'host'}:${totalSec}`;
        if (lastAnnouncedHostGraceKey !== graceKey) {
          lastAnnouncedHostGraceKey = graceKey;
          if (typeof announceStatus === 'function') {
            announceStatus(`Hostitel se znovu připojuje. Role se předá za ${remainingSec} s.`, 'polite', { key: 'hostGrace' });
          }
        }
        if (hostGraceTimerId === null) {
          hostGraceTimerId = setInterval(() => {
            if (!lobbyState || !lobbyState.hostReconnecting || isHost) {
              clearHostGraceCountdown();
              renderHostGraceBanners();
              return;
            }
            renderHostGraceBanners();
          }, 250);
        }
        renderHostGraceBanners();
      }
      function buildHostHandoffMessage(kind, handoff) {
        const prevName = handoff && handoff.previousHostName ? String(handoff.previousHostName) : '';
        const newName = (handoff && handoff.newHostName ? String(handoff.newHostName) : '')
          || ((lobbyState && Array.isArray(lobbyState.players) ? lobbyState.players.find(p => p.isHost) : null)?.name || '');
        if (kind === 'promoted') {
          if (handoff && handoff.reason === 'leave' && prevName) {
            return `Jsi nový hostitel (${prevName} odešel). Můžeš upravit závod, odstartovat nebo vrátit hráče do lobby.`;
          }
          if (prevName) {
            return `Jsi nový hostitel — role se předala po odpojení hráče ${prevName}.`;
          }
          return 'Jsi nový hostitel. Můžeš upravit závod, odstartovat nebo vrátit hráče do lobby.';
        }
        if (newName) {
          return `Role hostitele byla předána hráči ${newName}. Pokračuješ jako host.`;
        }
        return 'Role hostitele byla předána jinému hráči. Pokračuješ jako host.';
      }
      function renderHostHandoffBanners() {
        const state = hostHandoffBannerState;
        const targets = [
          { el: $('lobbyHostHandoffBanner'), msg: $('lobbyHostHandoffMsg') },
          { el: $('finishHostHandoffBanner'), msg: $('finishHostHandoffMsg') }
        ];
        for (const t of targets) {
          if (!t.el) continue;
          if (!state || !state.message) {
            t.el.style.display = 'none';
            t.el.classList.remove('is-promoted', 'is-demoted');
            if (t.msg) t.msg.textContent = '';
          } else {
            t.el.classList.toggle('is-promoted', state.kind === 'promoted');
            t.el.classList.toggle('is-demoted', state.kind === 'demoted');
            if (t.msg) t.msg.textContent = state.message;
            t.el.style.display = 'block';
          }
        }
      }
      function dismissHostHandoffBanner() {
        const lobbyBanner = $('lobbyHostHandoffBanner');
        const finishBanner = $('finishHostHandoffBanner');
        const activeBanner = (finishBanner && finishBanner.contains(document.activeElement))
          ? finishBanner
          : lobbyBanner;
        applyFocusSafeState(
          activeBanner,
          () => {
            hostHandoffBannerState = null;
            renderHostHandoffBanners();
          },
          [$('backToLobbyBtn'), $('finishTitle'), $('startRaceBtn'), $('lobbyTitle')]
        );
      }
      function detectAndApplyHostRoleChange(nextIsHost, handoff, options = {}) {
        const normalizedNext = Boolean(nextIsHost);
        const prior = prevIsHost;
        const handoffId = handoff && Number.isFinite(Number(handoff.id)) ? Number(handoff.id) : 0;
        const alreadyHandled = handoffId > 0 && handoffId === lastHandledHandoffId;
        const reconnectedDemotion = Boolean(
          options.reconnected
          && !normalizedNext
          && handoff
          && myId !== null
          && handoff.previousHostId === myId
        );
        let kind = null;
        if (prior === false && normalizedNext === true) {
          kind = 'promoted';
        } else if ((prior === true && normalizedNext === false) || (prior === null && reconnectedDemotion)) {
          kind = 'demoted';
        }
        prevIsHost = normalizedNext;
        isHost = normalizedNext;
        if (kind && !alreadyHandled) {
          if (handoffId > 0) lastHandledHandoffId = handoffId;
          const message = buildHostHandoffMessage(kind, handoff);
          hostHandoffBannerState = { kind, message };
          renderHostHandoffBanners();
          if (typeof announceStatus === 'function') {
            announceStatus(message, 'polite', { repeat: true });
          }
        }
      }
      const lobbyHostHandoffCloseBtn = $('lobbyHostHandoffClose');
      if (lobbyHostHandoffCloseBtn) lobbyHostHandoffCloseBtn.addEventListener('click', dismissHostHandoffBanner);
      const finishHostHandoffCloseBtn = $('finishHostHandoffClose');
      if (finishHostHandoffCloseBtn) finishHostHandoffCloseBtn.addEventListener('click', dismissHostHandoffBanner);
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

      function emitTactileVisual(eventKind, spec, nowMs, reducedMotion, options, mode) {
        const scale = mode === 'light' ? 0.6 : 1;
        const baseDurationMs = reducedMotion ? Math.max(spec.durationMs, 360) : spec.durationMs;
        const durationMs = Math.round(baseDurationMs * scale);
        const basePeakAlpha = reducedMotion ? 0.78 : spec.peakAlpha;
        const peakAlpha = Number((basePeakAlpha * scale).toFixed(3));
        tactileRimState.rimKey = spec.rimKey;
        tactileRimState.rimRgb = spec.rimRgb;
        tactileRimState.borderHex = spec.borderHex;
        tactileRimState.peakAlpha = peakAlpha;
        tactileRimState.alpha = peakAlpha;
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
          }, Math.round(520 * scale));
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
          }, Math.max(durationMs, Math.round(900 * scale)));
        }
      }

      function emitTactileAudio(eventKind, options, mode) {
        const gainScale = mode === 'light' ? 0.55 : 1;
        if (eventKind === 'kerb') {
          if (typeof playNoiseBurst === 'function') playNoiseBurst(0.055, 0.08 * gainScale, 340);
          if (typeof playTone === 'function') playTone(115, 0.05, 'triangle', 0.055 * gainScale, 0);
          return true;
        }
        if (eventKind === 'slipstream') {
          if (typeof playTone === 'function') playTone(520, 0.075, 'sine', 0.05 * gainScale, 0);
          if (typeof playNoiseBurst === 'function') playNoiseBurst(0.07, 0.045 * gainScale, 1600);
          return true;
        }
        if (eventKind === 'finish' && !(options && options.reconnected)) {
          if (typeof playTone === 'function') {
            playTone(880, 0.08, 'triangle', 0.055 * gainScale, 0);
            playTone(1046, 0.11, 'sine', 0.055 * gainScale, 0.06);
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
        const FALLBACK_MODE_LABELS = { off: 'Vypnuto', light: 'Jemná', full: 'Plná' };
        const MODE_ORDER = ['full', 'light', 'off'];
        const EVENTS = {
          explosion:   { priority: 100, cooldownMs: 600,  pattern: [120, 40, 180],     rimKey: 'explosion',   rimRgb: '239,68,68',  borderHex: '#ef4444', peakAlpha: 0.95, durationMs: 560 },
          elimination: { priority: 95,  cooldownMs: 600,  pattern: [90, 45, 130],      rimKey: 'elimination', rimRgb: '220,38,38',  borderHex: '#dc2626', peakAlpha: 0.9,  durationMs: 520 },
          finish:      { priority: 90,  cooldownMs: 1000, pattern: [45, 35, 45, 35, 90], rimKey: 'finish',    rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.88, durationMs: 700 },
          collision:  { priority: 80,  cooldownMs: 250,  pattern: [28],               rimKey: 'collision',  rimRgb: '251,146,60', borderHex: '#fb923c', peakAlpha: 0.82, durationMs: 320 },
          startGo:    { priority: 75,  cooldownMs: 800,  pattern: [70],               rimKey: 'startGo',    rimRgb: '34,197,94',  borderHex: '#22c55e', peakAlpha: 0.75, durationMs: 420 },
          lapRecord:  { priority: 65,  cooldownMs: 500,  pattern: [30, 30, 50],       rimKey: 'lapRecord',  rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.82, durationMs: 480, wheelClass: 'tactile-lap-record' },
          lapFinal:   { priority: 62,  cooldownMs: 500,  pattern: [35, 30, 35],       rimKey: 'lapFinal',   rimRgb: '245,197,24', borderHex: '#f5c518', peakAlpha: 0.78, durationMs: 460, wheelClass: 'tactile-lap-record' },
          lap:        { priority: 60,  cooldownMs: 500,  pattern: [30],               rimKey: 'lap',        rimRgb: '34,197,94',  borderHex: '#22c55e', peakAlpha: 0.75, durationMs: 440, wheelClass: 'tactile-lap' },
          startLight: { priority: 50,  cooldownMs: 150,  pattern: [18],               rimKey: 'startLight', rimRgb: '255,77,90',  borderHex: '#ff4d5a', peakAlpha: 0.65, durationMs: 280 },
          slipstream: { priority: 40,  cooldownMs: 400,  pattern: [18, 24, 18],       rimKey: 'slipstream', rimRgb: '56,189,248', borderHex: '#38bdf8', peakAlpha: 0.68, durationMs: 420, wheelClass: 'tactile-slipstream' },
          wrongWay:   { priority: 35,  cooldownMs: 1400, pattern: [35, 30, 35],       rimKey: 'wrongWay',   rimRgb: '255,77,90',  borderHex: '#ff4d5a', peakAlpha: 0.78, durationMs: 420 },
          offTrack:   { priority: 30,  cooldownMs: 700,  pattern: [22, 20, 14],       rimKey: 'offTrack',   rimRgb: '220,38,38',  borderHex: '#dc2626', peakAlpha: 0.72, durationMs: 380 },
          kerb:       { priority: 20,  cooldownMs: 250,  pattern: [12, 16, 12],       rimKey: 'kerb',       rimRgb: '245,158,11', borderHex: '#f59e0b', peakAlpha: 0.62, durationMs: 240, wheelClass: 'tactile-kerb' }
        };

        function normalizeMode(raw) {
          if (typeof raw !== 'string') return null;
          const v = raw.trim().toLowerCase();
          if (v === 'off' || v === 'vypnuto') return 'off';
          if (v === 'light' || v === 'jemné' || v === 'jemne' || v === 'jemná' || v === 'jemna') return 'light';
          if (v === 'full' || v === 'plné' || v === 'plne' || v === 'plná' || v === 'plna') return 'full';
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
          return mode !== 'off';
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
          lastTriggerAt = -Infinity;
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
          const labels = isSupported() ? MODE_LABELS : FALLBACK_MODE_LABELS;
          return labels[m] || labels.full;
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
              if (onClearVisuals) onClearVisuals();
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
          const skipLightFallbackVisual = !hasNativeVibrate && mode === 'light' && (eventKind === 'kerb' || eventKind === 'slipstream');
          const shouldEmitVisual = (!hasNativeVibrate || reducedMotion || !soundEnabled) && !skipLightFallbackVisual;
          const audioCapable = eventKind === 'kerb' || eventKind === 'slipstream' || (eventKind === 'finish' && !(options && options.reconnected));
          const shouldEmitAudio = Boolean(getAudioActive() && onAudio && audioCapable);

          if (!motorAllowed && !shouldEmitVisual && !shouldEmitAudio) {
            return { fired: false, reason: 'filtered', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
          }

          const inGlobalWindow = (now - lastTriggerAt) < GLOBAL_MIN_SPACING_MS;
          const isActiveWindow = now < activeUntil;
          if ((inGlobalWindow || isActiveWindow) && spec.priority <= activePriority) {
            return { fired: false, reason: 'throttled', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
          }

          const pat = scalePattern(spec.pattern, mode);
          let vibrated = false;
          if (motorAllowed) {
            try {
              nav.vibrate(pat);
              vibrated = true;
            } catch {
              vibrated = false;
            }
          }

          let visual = false;
          if (shouldEmitVisual) {
            visual = true;
            if (onVisual) onVisual(eventKind, spec, now, reducedMotion, options, mode);
          }

          let audio = false;
          if (shouldEmitAudio) {
            audio = Boolean(onAudio(eventKind, options, mode));
          }

          if (!vibrated && !visual && !audio) {
            return { fired: false, reason: 'filtered', event: eventKind, vibrated: false, visual: false, audio: false, reducedMotion };
          }

          const patDuration = patternDuration(pat);
          const visualScale = mode === 'light' ? LIGHT_SCALE : 1;
          const scaledVisualDuration = Math.round((reducedMotion ? Math.max(spec.durationMs, 360) : spec.durationMs) * visualScale);
          const activeHoldMs = vibrated
            ? patDuration
            : (visual ? Math.min(scaledVisualDuration, patDuration) : GLOBAL_MIN_SPACING_MS);
          lastTriggerAt = now;
          activePriority = spec.priority;
          activeUntil = now + activeHoldMs;
          lastEventAt[eventKind] = now;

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
        wasMyCarOff = false;
        wasMyCarSlip = false;
        wasMyCarKerb = false;
        wasMyCarWrongWay = false;
        lastWrongWayCueAt = 0;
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
        return { fired: false, reason: 'disabled', event, vibrated: false, visual: false, audio: false, reducedMotion: Boolean(prefersReducedMotion) };
      }

      const SOUND_PRESET_LABELS = { f1: 'F1', v8: 'V8', electro: 'Elektro' };

      function getHapticsCopy(mode) {
        const m = mode || (typeof Haptics !== 'undefined' ? Haptics.getMode() : 'full');
        const supported = typeof Haptics !== 'undefined' && typeof Haptics.isSupported === 'function'
          ? Haptics.isSupported()
          : (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');
        const prefix = supported ? 'Vibrace' : 'Odezva';
        const modeLabels = supported
          ? { full: 'Plné', light: 'Jemné', off: 'Vypnuto' }
          : { full: 'Plná', light: 'Jemná', off: 'Vypnuto' };
        const label = modeLabels[m] || modeLabels.full;
        return {
          mode: m,
          supported,
          prefix,
          label,
          modeLabels,
          fullLabel: `${prefix}: ${label}`
        };
      }

      function syncHapticsToggleUI(mode) {
        const copy = getHapticsCopy(mode);
        const m = copy.mode;
        hapticsEnabled = m !== 'off';
        const sectionHeading = copy.supported ? 'Vibrace a odezva (jen pro tebe)' : 'Odezva (jen pro tebe)';
        ['hostHapticsModeTitle', 'guestHapticsModeTitle'].forEach(id => {
          const el = $(id);
          if (el) el.textContent = sectionHeading;
        });
        document.querySelectorAll('.haptics-mode-btn').forEach(btn => {
          const btnMode = btn.dataset && btn.dataset.hapticsMode;
          const active = btnMode === m;
          if (btnMode && copy.modeLabels[btnMode]) btn.textContent = copy.modeLabels[btnMode];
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
        if (hapticsToggleBtn) {
          syncCycleButtonState(hapticsToggleBtn, {
            state: m,
            stateAttr: 'data-haptics-mode',
            text: copy.fullLabel,
            ariaLabel: `${copy.fullLabel} — přepnout intenzitu`
          });
        }
        if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
      }

      const Haptics = createHapticsManager({
        isReducedMotion: () => prefersReducedMotion,
        isSoundOn: () => soundOn,
        isAudioActive: () => Boolean(soundOn && audioCtx && audioCtx.state === 'running'),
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

      function syncCycleButtonState(btn, config) {
        if (!btn || !config) return;
        if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-pressed');
        if (typeof btn.setAttribute === 'function') {
          if (config.state != null) btn.setAttribute('data-state', String(config.state));
          if (config.stateAttr && config.state != null) btn.setAttribute(config.stateAttr, String(config.state));
          if (config.ariaLabel) btn.setAttribute('aria-label', config.ariaLabel);
        }
        if (typeof config.stateText === 'string' && typeof btn.querySelector === 'function') {
          const stateEl = btn.querySelector('.hud-toggle-state');
          if (stateEl) stateEl.textContent = config.stateText;
          else if (typeof config.text === 'string') btn.textContent = config.text;
        } else if (typeof config.text === 'string') {
          btn.textContent = config.text;
        }
      }

      const lobbyTabButtons = Array.from(document.querySelectorAll('#hostTabsBar .tab-btn'));
      const lobbyTabPanes = { guestSetup: $('tabGuestSetup'), race: $('tabRace'), settings: $('tabSettings'), tracks: $('tabTracks') };
      let lastLobbyRole = null;

      function activateLobbyTab(tabName, moveFocus = false) {
        const hostMode = typeof isHost === 'undefined' ? true : Boolean(isHost);
        let target = Object.prototype.hasOwnProperty.call(lobbyTabPanes, tabName) ? tabName : (hostMode ? 'race' : 'guestSetup');
        if (!hostMode && target !== 'guestSetup' && target !== 'race') target = 'guestSetup';
        if (hostMode && target === 'guestSetup') target = 'race';
        if (target === 'tracks' && !appConfig.authEnabled) target = 'race';
        const targetPane = lobbyTabPanes[target];
        let activeBtn = null;
        for (const b of lobbyTabButtons) {
          const isActive = b.dataset.tab === target;
          b.classList.toggle('active', isActive);
          b.setAttribute('aria-selected', String(isActive));
          b.setAttribute('tabindex', isActive ? '0' : '-1');
          if (isActive) activeBtn = b;
        }
        const losingPane = Object.entries(lobbyTabPanes).find(([key, pane]) => (
          key !== target && pane && pane.classList && pane.classList.contains('active')
        ))?.[1] || null;
        const wasAlreadyActive = Boolean(
          targetPane && targetPane.classList && targetPane.classList.contains('active') && !losingPane
        );
        const togglePanes = () => {
          for (const [key, pane] of Object.entries(lobbyTabPanes)) {
            if (pane) pane.classList.toggle('active', key === target);
          }
        };
        if (losingPane && typeof applyFocusSafeState === 'function') {
          applyFocusSafeState(losingPane, togglePanes, [activeBtn, $('lobbyTitle')]);
        } else {
          togglePanes();
        }
        if (typeof screens !== 'undefined' && screens.lobby && screens.lobby.classList.contains('active') && typeof syncDocumentTitle === 'function') {
          syncDocumentTitle();
        }
        const lobbyInviteDock = $('lobbyInviteDock');
        if (lobbyInviteDock) lobbyInviteDock.hidden = (target !== 'race');
        const lobbyScrollBody = $('lobbyScrollBody');
        if (lobbyScrollBody && !wasAlreadyActive) lobbyScrollBody.scrollTop = 0;
        if (target === 'race' && typeof syncCarGridScrollIndicators === 'function') {
          syncCarGridScrollIndicators();
        }
        if (moveFocus && activeBtn && isElementFocusable(activeBtn)) activeBtn.focus();
        if (target === 'tracks') {
          const authKey = (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser) ? (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).id : '';
          const isFresh = cloudTracksLoadedAt > 0
            && cloudTracksLoadedAuthKey === authKey
            && (Date.now() - cloudTracksLoadedAt) < CLOUD_TRACKS_MIN_REFRESH_MS;
          if (!isFresh) fetchCloudTracks();
        }
      }

      function syncLobbyTabSemantics(hostMode = isHost) {
        const guestSetupPane = lobbyTabPanes.guestSetup || $('tabGuestSetup');
        const racePane = lobbyTabPanes.race || $('tabRace');
        const settingsPane = lobbyTabPanes.settings || $('tabSettings');
        const tracksPane = lobbyTabPanes.tracks || $('tabTracks');
        const guestSetupBtn = $('tabBtnGuestSetup');
        const settingsBtn = $('tabBtnSettings');
        const tracksBtn = $('tabBtnTracks');
        const authEnabled = typeof appConfig !== 'undefined' && Boolean(appConfig && appConfig.authEnabled);
        if (guestSetupPane) {
          guestSetupPane.setAttribute('role', 'tabpanel');
          guestSetupPane.setAttribute('aria-labelledby', 'tabBtnGuestSetup');
          guestSetupPane.hidden = Boolean(hostMode);
        }
        if (racePane) {
          racePane.setAttribute('role', 'tabpanel');
          racePane.setAttribute('aria-labelledby', 'tabBtnRace');
        }
        if (settingsPane) {
          settingsPane.setAttribute('role', 'tabpanel');
          settingsPane.setAttribute('aria-labelledby', 'tabBtnSettings');
          settingsPane.hidden = !hostMode;
        }
        if (tracksPane) {
          tracksPane.setAttribute('role', 'tabpanel');
          tracksPane.setAttribute('aria-labelledby', 'tabBtnTracks');
          tracksPane.hidden = !(hostMode && authEnabled);
        }
        if (guestSetupBtn) {
          guestSetupBtn.hidden = Boolean(hostMode);
          if (guestSetupBtn.style) guestSetupBtn.style.display = hostMode ? 'none' : '';
        }
        if (settingsBtn) {
          settingsBtn.hidden = !hostMode;
          if (settingsBtn.style) settingsBtn.style.display = hostMode ? '' : 'none';
        }
        if (tracksBtn) {
          const showTracks = Boolean(hostMode && authEnabled);
          tracksBtn.hidden = !showTracks;
          if (tracksBtn.style) tracksBtn.style.display = showTracks ? '' : 'none';
        }
      }

      function syncCarModelSectionPlacement(hostMode = isHost) {
        const carSection = $('carModelSection');
        const targetSlot = hostMode ? $('hostCarModelSlot') : $('guestCarModelSlot');
        if (!carSection || !targetSlot || carSection.parentElement === targetSlot) return;
        targetSlot.appendChild(carSection);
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

      function updatePersonalPrefsSummary() {
        const targets = [$('personalPrefsSummary'), $('guestPersonalPrefsSummary')].filter(Boolean);
        if (!targets.length) return;
        let curSound = 'f1';
        try { if (typeof soundPreset === 'string') curSound = soundPreset; } catch {}
        let curSoundOn = true;
        try { if (typeof soundOn === 'boolean') curSoundOn = soundOn; } catch {}
        const soundLabel = SOUND_PRESET_LABELS[curSound] || 'F1';
        const soundPart = curSoundOn ? `Zvuk: ZAP (${soundLabel})` : 'Zvuk: VYP';
        let curHand = 'left';
        try { if (typeof handLayout === 'string') curHand = handLayout; } catch {}
        const parts = [soundPart, curHand === 'right' ? 'Volant vpravo' : 'Volant vlevo'];
        parts.push(getHapticsCopy().fullLabel);
        const curMode = (typeof controlMode === 'string' && CONTROL_MODE_LABELS[controlMode]) ? controlMode : (autoGasEnabled ? 'auto_gas' : 'manual');
        parts.push(CONTROL_MODE_LABELS[curMode] || 'Manuální');
        const text = parts.join(' · ');
        targets.forEach(el => { el.textContent = text; });
      }

      function scrollPrefsDetailsIntoView(detailsEl) {
        if (!detailsEl || !detailsEl.open) return;
        const lobbyEl = (typeof screens !== 'undefined' && screens && screens.lobby) || $('lobbyScreen');
        if (!lobbyEl || (lobbyEl.classList && !lobbyEl.classList.contains('active'))) return;
        const reduced = (typeof prefersReducedMotion !== 'undefined' && Boolean(prefersReducedMotion)) ||
          Boolean(typeof reducedMotionQuery !== 'undefined' && reducedMotionQuery && reducedMotionQuery.matches);
        let target = detailsEl;
        if (typeof lobbyEl.getBoundingClientRect === 'function' && typeof detailsEl.getBoundingClientRect === 'function') {
          const lobbyRect = lobbyEl.getBoundingClientRect();
          const detailsRect = detailsEl.getBoundingClientRect();
          let scrollPadBottom = 0;
          if (typeof getComputedStyle === 'function') {
            scrollPadBottom = parseFloat(getComputedStyle(lobbyEl).scrollPaddingBottom) || 0;
          }
          const availableHeight = lobbyRect.height - scrollPadBottom;
          if (availableHeight > 0 && detailsRect.height > availableHeight) {
            const controlGroup = typeof detailsEl.querySelector === 'function'
              ? detailsEl.querySelector('#autoGasToggleHost, #autoGasToggleGuest')
              : null;
            if (controlGroup && typeof controlGroup.getBoundingClientRect === 'function' && controlGroup.getBoundingClientRect().height > 0) {
              target = controlGroup;
            }
          }
        }
        if (typeof target.scrollIntoView === 'function') {
          try {
            target.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
          } catch {
            target.scrollIntoView({ block: 'nearest' });
          }
        }
      }

      [$('personalPrefsDetails'), $('guestPersonalPrefsDetails')].filter(Boolean).forEach((detailsEl) => {
        detailsEl.addEventListener('toggle', () => {
          scrollPrefsDetailsIntoView(detailsEl);
        });
      });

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
        if (!wasdShortcutsEnabled) clearDrivingInputs();
        if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
        if (typeof syncRaceHelpContent === 'function') syncRaceHelpContent();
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
        if (isOneThumb) {
          if (typeof gasPointerIds !== 'undefined' && gasPointerIds) gasPointerIds.clear();
          if (typeof gasButtonKeyHeld !== 'undefined') gasButtonKeyHeld = false;
        }
        if (typeof gasPedal !== 'undefined' && gasPedal) {
          const isSpectating = typeof spectatorState !== 'undefined' && Boolean(spectatorState && spectatorState.active);
          const usingTapButtons = typeof steeringMode === 'string' && steeringMode === 'buttons';
          gasPedal.hidden = (isOneThumb && !usingTapButtons) || isSpectating;
        }
        if (autoGasBtn) {
          syncCycleButtonState(autoGasBtn, {
            state: mode,
            stateAttr: 'data-control-mode',
            stateText: `: ${modeLabel}`,
            ariaLabel: `Plyn: ${modeLabel} — přepnout režim plynu`
          });
        }
        updateGasVisual();
        if (typeof refreshArrowObstacleRects === 'function') refreshArrowObstacleRects();
        if (typeof syncRaceHelpContent === 'function') syncRaceHelpContent();
        if (typeof refreshSteeringLayoutCache === 'function') refreshSteeringLayoutCache();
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
          announceStatus(getHapticsCopy().fullLabel, 'polite', { repeat: true });
        }
      }
      document.querySelectorAll('.haptics-mode-btn').forEach(btn => btn.addEventListener('click', () => {
        const nextMode = btn.dataset && btn.dataset.hapticsMode;
        if (nextMode === 'full' || nextMode === 'light' || nextMode === 'off') {
          applyHapticsPref(nextMode, true, true);
        }
      }));
      applyHapticsPref(null, false, false);

      const drawLandscapeQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(orientation: landscape) and (max-height: 500px)')
        : null;
      function syncDrawWorkspaceOrder() {
        const workspace = screens.draw
          ? screens.draw.querySelector('.draw-workspace')
          : (typeof document !== 'undefined' ? document.querySelector('#drawScreen .draw-workspace') : null);
        if (!workspace) return;
        const drawMain = workspace.querySelector('.draw-main');
        const drawSideRail = workspace.querySelector('.draw-side-rail');
        if (!drawMain || !drawSideRail) return;
        const shouldRailLead = handLayout === 'right' && Boolean(drawLandscapeQuery && drawLandscapeQuery.matches);
        const railLeadsNow = workspace.firstElementChild === drawSideRail;
        if (shouldRailLead === railLeadsNow) return;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const focusInMain = Boolean(active && drawMain.contains(active));
        const focusInRail = Boolean(active && drawSideRail.contains(active));
        if (shouldRailLead) {
          if (focusInRail && !focusInMain) {
            workspace.appendChild(drawMain);
          } else {
            workspace.insertBefore(drawSideRail, drawMain);
          }
        } else {
          if (focusInRail && !focusInMain) {
            workspace.insertBefore(drawMain, drawSideRail);
          } else {
            workspace.appendChild(drawSideRail);
          }
        }
        if ((focusInMain || focusInRail) && active && document.activeElement !== active && typeof active.focus === 'function') {
          try {
            active.focus({ preventScroll: true });
          } catch {
            active.focus();
          }
        }
      }
      if (drawLandscapeQuery) {
        const onDrawLandscapeChange = () => syncDrawWorkspaceOrder();
        if (typeof drawLandscapeQuery.addEventListener === 'function') {
          drawLandscapeQuery.addEventListener('change', onDrawLandscapeChange);
        } else if (typeof drawLandscapeQuery.addListener === 'function') {
          drawLandscapeQuery.addListener(onDrawLandscapeChange);
        }
      }

      function applyHandLayoutPref(persist = false, resetSteering = false) {
        handLayout = handLayout === 'right' ? 'right' : 'left';
        const isRight = handLayout === 'right';
        if (document.body) {
          document.body.dataset.hand = handLayout;
        }
        syncDrawWorkspaceOrder();
        if (screens.race) {
          screens.race.classList.toggle('controls-swapped', isRight);
          screens.race.dataset.hand = handLayout;
        }
        document.querySelectorAll('.hand-layout-btn').forEach(b => {
          setPressedState(b, b.dataset.handLayout === handLayout);
        });
        if (handLayoutBtn) {
          const handLabel = isRight ? 'Volant vpravo' : 'Volant vlevo';
          syncCycleButtonState(handLayoutBtn, {
            state: handLayout,
            text: handLabel,
            ariaLabel: `${handLabel} — přepnout stranu`
          });
        }
        if (resetSteering && typeof resetSteeringInput === 'function') {
          resetSteeringInput();
        }
        if (typeof refreshArrowObstacleRects === 'function') refreshArrowObstacleRects();
        if (typeof refreshSteeringLayoutCache === 'function') refreshSteeringLayoutCache();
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

      function syncRaceHelpContent() {
        const isTapButtons = typeof steeringMode === 'string' && steeringMode === 'buttons';
        const mode = typeof controlMode === 'string' ? controlMode : 'manual';
        const wasdOn = typeof wasdShortcutsEnabled === 'boolean' ? wasdShortcutsEnabled : true;
        const gasTouchDesc = mode === 'auto_gas'
          ? 'UBRAT pro volnoběh (auto-plyn)'
          : (mode === 'one_thumb' && !isTapButtons ? 'táhni dál od středu pro PLYN' : 'PLYN pro zrychlení');
        if (typeof raceHelpTouchItem !== 'undefined' && raceHelpTouchItem) {
          raceHelpTouchItem.textContent = isTapButtons
            ? `Dotyk (Tlačítka): ← Vlevo / Vpravo → řízení, ${gasTouchDesc}`
            : `Dotyk (Volant): táhni volant pro řízení, ${gasTouchDesc}`;
        }
        if (typeof raceHelpKeysSteerItem !== 'undefined' && raceHelpKeysSteerItem) {
          raceHelpKeysSteerItem.textContent = wasdOn
            ? 'Klávesnice: ← / → nebo A / D řízení'
            : 'Klávesnice: ← / → řízení';
        }
        if (typeof raceHelpKeysGasItem !== 'undefined' && raceHelpKeysGasItem) {
          raceHelpKeysGasItem.textContent = wasdOn
            ? 'Klávesnice: ↑ / W / Mezerník plyn'
            : 'Klávesnice: ↑ plyn';
        }
        if (typeof raceCountdownHintText !== 'undefined' && raceCountdownHintText) {
          const steerShort = isTapButtons ? '← Vlevo / Vpravo →' : 'Volant';
          const keysShort = wasdOn ? '← / →, A / D · ↑ / W / Mezerník' : '← / → · ↑';
          raceCountdownHintText.textContent = `Ovládání: ${steerShort} · ${keysShort}`;
        }
      }

      function syncCountdownHint(isCountdown, isSpectating) {
        if (typeof raceCountdownHint === 'undefined' || !raceCountdownHint) return;
        const show = Boolean(isCountdown && !isSpectating && !raceCountdownHintDismissed && !raceHelpOpen);
        raceCountdownHint.hidden = !show;
      }

      function openRaceHelpSheet(focusClose = false) {
        if (typeof raceHelpSheet === 'undefined' || !raceHelpSheet) return;
        syncRaceHelpContent();
        raceHelpOpen = true;
        raceHelpSheet.hidden = false;
        if (typeof raceHelpBtn !== 'undefined' && raceHelpBtn) {
          raceHelpBtn.setAttribute('aria-expanded', 'true');
        }
        if (typeof raceCountdownHint !== 'undefined' && raceCountdownHint) {
          raceCountdownHint.hidden = true;
        }
        if (focusClose && typeof raceHelpCloseBtn !== 'undefined' && raceHelpCloseBtn && isElementFocusable(raceHelpCloseBtn)) {
          raceHelpCloseBtn.focus();
        }
      }

      function closeRaceHelpSheet(restoreFocus = false) {
        if (typeof raceHelpSheet === 'undefined' || !raceHelpSheet) return;
        const wasOpen = raceHelpOpen || !raceHelpSheet.hidden;
        if (!wasOpen) return;
        const hadFocusInside = Boolean(document.activeElement && raceHelpSheet.contains(document.activeElement));
        raceHelpOpen = false;
        raceHelpSheet.hidden = true;
        if (typeof raceHelpBtn !== 'undefined' && raceHelpBtn) {
          raceHelpBtn.setAttribute('aria-expanded', 'false');
        }
        if ((restoreFocus || hadFocusInside) && screens.race && screens.race.classList.contains('active') && raceMenuBtn && isElementFocusable(raceMenuBtn)) {
          raceMenuBtn.focus();
        }
      }

      function applySteeringModePref(persist = false, announce = false) {
        steeringMode = steeringMode === 'buttons' ? 'buttons' : 'wheel';
        const isButtons = steeringMode === 'buttons';
        const isSpectating = typeof spectatorState !== 'undefined' && Boolean(spectatorState && spectatorState.active);
        if (screens.race) {
          screens.race.classList.toggle('tap-steering-active', isButtons);
          if (screens.race.dataset) screens.race.dataset.steeringMode = steeringMode;
        }
        if (typeof tapSteeringPad !== 'undefined' && tapSteeringPad) {
          const hadPadFocus = Boolean(!isButtons && document.activeElement && tapSteeringPad.contains(document.activeElement));
          tapSteeringPad.hidden = !isButtons || isSpectating;
          if (hadPadFocus && raceMenuBtn && isElementFocusable(raceMenuBtn)) {
            raceMenuBtn.focus();
          }
        }
        if (typeof gasPedal !== 'undefined' && gasPedal) {
          const isOneThumb = typeof controlMode === 'string' && controlMode === 'one_thumb';
          gasPedal.hidden = (isOneThumb && !isButtons) || isSpectating;
        }
        if (typeof steeringModeBtn !== 'undefined' && steeringModeBtn) {
          const modeLabel = isButtons ? 'Tlačítka' : 'Volant';
          syncCycleButtonState(steeringModeBtn, {
            state: steeringMode,
            stateAttr: 'data-steering-mode',
            stateText: `: ${modeLabel}`,
            ariaLabel: isButtons ? 'Řízení: Tlačítka — přepnout na volant' : 'Řízení: Volant — přepnout na tlačítka'
          });
        }
        if (typeof resetSteeringInput === 'function') resetSteeringInput();
        if (typeof clearTapSteeringInputs === 'function') clearTapSteeringInputs();
        if (typeof updateGasVisual === 'function') updateGasVisual();
        syncRaceHelpContent();
        if (persist) {
          try { localStorage.setItem(STEERING_MODE_KEY, steeringMode); } catch {}
        }
        if (announce && typeof announceStatus === 'function') {
          announceStatus(
            isButtons ? 'Řízení: Tlačítka — klepni nebo podrž Vlevo a Vpravo' : 'Řízení: Volant',
            'polite',
            { repeat: true }
          );
        }
      }
      applySteeringModePref(false, false);

      // Cloud tracks (myTracks + publicTracks gallery)
      const trackPointsCache = new Map();
      const trackPreviewPathCache = new Map();
      const trackPreviewRequested = new Set();
      const trackPreviewQueue = [];
      let trackPreviewInFlight = 0;
      const CLOUD_TRACKS_MIN_REFRESH_MS = 15000;
      let cloudMyTracks = [];
      let cloudPublicTracks = [];
      let cloudTracksLoadedAt = 0;
      let cloudTracksLoadedAuthKey = null;
      let cloudTracksInFlight = null;
      const trackFilterState = { query: '', biome: '', mapSize: '' };
      let renamingTrackId = null;
      let saveTrackMode = 'new';
      let lastLoadedPersonalTrack = null;
      let pendingCloudTrackLoad = null;

      function normalizeTrackSearchText(val) {
        return String(val || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      }

      function hasActiveTrackFilters() {
        return Boolean(trackFilterState.query.trim() || trackFilterState.biome || trackFilterState.mapSize);
      }

      function filterCloudTracks(list) {
        if (!Array.isArray(list)) return [];
        const q = normalizeTrackSearchText(trackFilterState.query);
        const biome = trackFilterState.biome;
        const mapSize = trackFilterState.mapSize;
        if (!q && !biome && !mapSize) return list;
        return list.filter((t) => {
          if (!t) return false;
          if (biome && t.biome !== biome) return false;
          if (mapSize && t.map_size !== mapSize) return false;
          if (q) {
            const haystack = normalizeTrackSearchText([
              t.name,
              t.owner_name,
              BIOME_NAMES[t.biome] || '',
              MAP_NAMES[t.map_size] || ''
            ].join(' '));
            if (!haystack.includes(q)) return false;
          }
          return true;
        });
      }

      function syncTrackFilterChipsUI() {
        if (typeof trackFilterChipsEl === 'undefined' || !trackFilterChipsEl) return;
        const chips = trackFilterChipsEl.querySelectorAll('.track-filter-chip');
        const noChipFilter = !trackFilterState.biome && !trackFilterState.mapSize;
        chips.forEach((chip) => {
          let active = false;
          if (chip.dataset.filterReset === 'all') active = noChipFilter;
          else if (chip.dataset.filterBiome) active = trackFilterState.biome === chip.dataset.filterBiome;
          else if (chip.dataset.filterSize) active = trackFilterState.mapSize === chip.dataset.filterSize;
          chip.classList.toggle('active', active);
          chip.setAttribute('aria-pressed', String(active));
        });
      }

      function resetTrackFilters(focusSearch = false) {
        trackFilterState.query = '';
        trackFilterState.biome = '';
        trackFilterState.mapSize = '';
        if (typeof trackSearchInput !== 'undefined' && trackSearchInput) trackSearchInput.value = '';
        syncTrackFilterChipsUI();
        renderCloudTracksState();
        if (focusSearch && typeof trackSearchInput !== 'undefined' && trackSearchInput && isElementFocusable(trackSearchInput)) trackSearchInput.focus();
      }

      if (typeof trackSearchInput !== 'undefined' && trackSearchInput) {
        trackSearchInput.addEventListener('input', () => {
          trackFilterState.query = trackSearchInput.value || '';
          renderCloudTracksState();
        });
      }
      if (typeof trackFilterChipsEl !== 'undefined' && trackFilterChipsEl) {
        trackFilterChipsEl.addEventListener('click', (ev) => {
          const btn = ev.target && ev.target.closest ? ev.target.closest('.track-filter-chip') : null;
          if (!btn) return;
          if (btn.dataset.filterReset === 'all') {
            trackFilterState.biome = '';
            trackFilterState.mapSize = '';
          } else if (btn.dataset.filterBiome) {
            trackFilterState.biome = trackFilterState.biome === btn.dataset.filterBiome ? '' : btn.dataset.filterBiome;
          } else if (btn.dataset.filterSize) {
            trackFilterState.mapSize = trackFilterState.mapSize === btn.dataset.filterSize ? '' : btn.dataset.filterSize;
          }
          syncTrackFilterChipsUI();
          renderCloudTracksState();
        });
      }

      function buildClientTrackPreviewPath(points, targetCount = 28) {
        if (!Array.isArray(points) || points.length < 3) return '';
        const valid = [];
        for (let i = 0; i < points.length; i++) {
          const p = points[i];
          const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
          const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
          if (Number.isFinite(x) && Number.isFinite(y)) valid.push({ x, y });
        }
        if (valid.length < 3) return '';
        const count = Math.max(24, Math.min(36, targetCount));
        const n = valid.length;
        const sampleLen = Math.min(n, count);
        const sampled = [];
        for (let i = 0; i < sampleLen; i++) sampled.push(valid[Math.floor((i * n) / sampleLen)]);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of sampled) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        const spanX = maxX - minX, spanY = maxY - minY, span = Math.max(spanX, spanY, 1);
        const pad = 8, inner = 48, scale = inner / span;
        const ox = pad + (inner - spanX * scale) * 0.5;
        const oy = pad + (inner - spanY * scale) * 0.5;
        let d = '';
        for (let i = 0; i < sampled.length; i++) {
          const sx = Math.round(ox + (sampled[i].x - minX) * scale);
          const sy = Math.round(oy + (sampled[i].y - minY) * scale);
          d += (i === 0 ? 'M' : 'L') + sx + ' ' + sy;
        }
        return d + 'Z';
      }

      const FALLBACK_SILHOUETTE_PATHS = [
        'M14 44L10 36L16 24L26 16L40 15L52 21L53 31L43 36L45 47L33 50L21 48Z',
        'M15 20L42 15L52 23L46 32L35 35L47 45L39 51L19 48L13 38L19 30L13 24Z',
        'M13 36L17 22L31 15L47 18L53 30L46 42L35 39L28 49L15 46Z',
        'M15 46L14 26L26 16L46 16L54 28L47 42L34 38L24 49Z'
      ];

      function getFallbackPreviewPath(track) {
        const key = String((track && (track.id || track.name)) || '');
        let hash = 0;
        for (let i = 0; i < key.length; i++) hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
        return FALLBACK_SILHOUETTE_PATHS[hash % FALLBACK_SILHOUETTE_PATHS.length];
      }

      function pumpTrackPreviewQueue() {
        while (trackPreviewInFlight < 3 && trackPreviewQueue.length > 0) {
          const job = trackPreviewQueue.shift();
          if (!job || !job.id) continue;
          trackPreviewInFlight++;
          apiFetch(`/api/tracks/${encodeURIComponent(job.id)}/preview`).then((data) => {
            const p = data && typeof data.preview_path === 'string' ? data.preview_path : '';
            if (p) {
              trackPreviewPathCache.set(job.id, p);
              for (const el of job.pathEls) {
                if (el && el.isConnected) el.setAttribute('d', p);
              }
            }
          }).catch(() => {}).finally(() => {
            trackPreviewInFlight--;
            pumpTrackPreviewQueue();
          });
        }
      }

      function buildTrackPreviewBox(track) {
        if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') return null;
        const box = mkEl('div', 'track-row-preview');
        box.setAttribute('aria-hidden', 'true');
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 64 64');
        svg.setAttribute('fill', 'none');
        let pathD = '';
        if (track && typeof track.preview_path === 'string' && track.preview_path) {
          pathD = track.preview_path;
          if (track.id) trackPreviewPathCache.set(String(track.id), pathD);
        } else if (track && track.id && trackPreviewPathCache.has(String(track.id))) {
          pathD = trackPreviewPathCache.get(String(track.id));
        } else if (track && track.id && trackPointsCache.has(track.id)) {
          pathD = buildClientTrackPreviewPath(trackPointsCache.get(track.id));
          if (pathD) trackPreviewPathCache.set(String(track.id), pathD);
        }
        const needsFetch = !pathD && track && typeof track.id === 'string' && /^[0-9a-f-]{36}$/i.test(track.id) && !trackPreviewRequested.has(track.id);
        if (!pathD) pathD = getFallbackPreviewPath(track);

        const glowPath = document.createElementNS(svgNS, 'path');
        glowPath.setAttribute('d', pathD);
        glowPath.setAttribute('stroke', '#2d6df6');
        glowPath.setAttribute('stroke-width', '5');
        glowPath.setAttribute('stroke-linecap', 'round');
        glowPath.setAttribute('stroke-linejoin', 'round');
        glowPath.setAttribute('opacity', '0.45');

        const strokePath = document.createElementNS(svgNS, 'path');
        strokePath.setAttribute('d', pathD);
        strokePath.setAttribute('stroke', '#ffffff');
        strokePath.setAttribute('stroke-width', '2.2');
        strokePath.setAttribute('stroke-linecap', 'round');
        strokePath.setAttribute('stroke-linejoin', 'round');

        svg.appendChild(glowPath);
        svg.appendChild(strokePath);
        box.appendChild(svg);

        if (needsFetch) {
          trackPreviewRequested.add(track.id);
          trackPreviewQueue.push({ id: track.id, pathEls: [glowPath, strokePath] });
          pumpTrackPreviewQueue();
        }
        return box;
      }

      function getOverwriteTargetTrack() {
        if (!(typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser)) return null;
        const activeId = lobbyState && lobbyState.activeTrack && lobbyState.activeTrack.id
          ? String(lobbyState.activeTrack.id)
          : (lastLoadedPersonalTrack && lastLoadedPersonalTrack.id ? String(lastLoadedPersonalTrack.id) : '');
        if (!activeId) return null;
        return cloudMyTracks.find((item) => item && String(item.id) === activeId) || null;
      }

      function syncSaveTrackModeUI(preferOverwrite = false) {
        if (typeof saveTrackModeGroup === 'undefined' || !saveTrackModeGroup || typeof saveModeNewBtn === 'undefined' || !saveModeNewBtn || typeof saveModeOverwriteBtn === 'undefined' || !saveModeOverwriteBtn || typeof saveFavBtn === 'undefined' || !saveFavBtn) return;
        const target = getOverwriteTargetTrack();
        if (!target) {
          saveTrackMode = 'new';
          saveTrackModeGroup.hidden = true;
          saveFavBtn.textContent = 'Uložit trať';
          return;
        }
        if (preferOverwrite) saveTrackMode = 'overwrite';
        saveTrackModeGroup.hidden = false;
        const labelName = String(target.name || 'trať').trim();
        saveModeOverwriteBtn.textContent = `Přepsat „${labelName}“`;
        const isOverwrite = saveTrackMode === 'overwrite';
        saveModeNewBtn.classList.toggle('active', !isOverwrite);
        saveModeNewBtn.setAttribute('aria-pressed', String(!isOverwrite));
        saveModeOverwriteBtn.classList.toggle('active', isOverwrite);
        saveModeOverwriteBtn.setAttribute('aria-pressed', String(isOverwrite));
        saveFavBtn.textContent = isOverwrite ? 'Uložit změny' : 'Uložit trať';
      }

      if (typeof saveModeNewBtn !== 'undefined' && saveModeNewBtn && typeof saveModeOverwriteBtn !== 'undefined' && saveModeOverwriteBtn) {
        saveModeNewBtn.addEventListener('click', () => {
          saveTrackMode = 'new';
          syncSaveTrackModeUI(false);
        });
        saveModeOverwriteBtn.addEventListener('click', () => {
          const target = getOverwriteTargetTrack();
          if (!target) return;
          saveTrackMode = 'overwrite';
          if (favTrackNameEl && !favTrackNameEl.value.trim()) favTrackNameEl.value = target.name || '';
          if (favTrackPublicEl) favTrackPublicEl.checked = Boolean(target.is_public);
          syncSaveTrackModeUI(false);
        });
      }

      function settlePendingCloudTrackLoad(ok, errorMessage) {
        const pending = pendingCloudTrackLoad;
        if (!pending) return false;
        pendingCloudTrackLoad = null;
        if (pending.timer) clearTimeout(pending.timer);
        if (ok) {
          pending.resolve();
        } else {
          pending.reject(new Error(errorMessage || 'Server odmítl načtení tratě.'));
        }
        return true;
      }

      function failPendingCloudTrackLoad(errorMessage) {
        return settlePendingCloudTrackLoad(false, errorMessage);
      }

      function getTracksAuthErrorBannerOptions(err) {
        if (err && err.status === 401 && typeof startGoogleOAuthLogin === 'function') {
          return {
            actionLabel: 'Přihlásit se přes Google',
            onAction: () => startGoogleOAuthLogin({ fromTracksTab: true })
          };
        }
        return null;
      }

      function showTracksBannerError(msg, err) {
        if (typeof showBannerError !== 'function' || typeof lobbyError === 'undefined' || !lobbyError) return;
        const bannerOpts = getTracksAuthErrorBannerOptions(err);
        if (bannerOpts) showBannerError(lobbyError, msg, bannerOpts);
        else showBannerError(lobbyError, msg);
      }

      function renderCloudTracksState() {
        renderTrackList(myTracksListEl, cloudMyTracks, true);
        renderTrackList(publicTracksListEl, cloudPublicTracks, false);
        syncSaveTrackModeUI(false);
      }

      function upsertTrackById(list, track) {
        if (!track || !track.id) return list;
        const idx = list.findIndex((item) => item && item.id === track.id);
        if (idx === -1) return [track, ...list].slice(0, 50);
        const next = list.slice();
        next[idx] = { ...next[idx], ...track };
        return next;
      }

      function removeTrackById(list, trackId) {
        return list.filter((item) => !item || item.id !== trackId);
      }

      function applyCloudTrackUpsert(track) {
        if (!track || !track.id) return;
        cloudMyTracks = upsertTrackById(cloudMyTracks, track);
        if (track.is_public) {
          cloudPublicTracks = upsertTrackById(cloudPublicTracks, track);
        } else {
          cloudPublicTracks = removeTrackById(cloudPublicTracks, track.id);
        }
        cloudTracksLoadedAt = Date.now();
        cloudTracksLoadedAuthKey = (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser) ? (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).id : '';
        renderCloudTracksState();
      }

      function applyCloudTrackDelete(trackId) {
        cloudMyTracks = removeTrackById(cloudMyTracks, trackId);
        cloudPublicTracks = removeTrackById(cloudPublicTracks, trackId);
        if (lastLoadedPersonalTrack && String(lastLoadedPersonalTrack.id) === String(trackId)) {
          lastLoadedPersonalTrack = null;
        }
        if (renamingTrackId && String(renamingTrackId) === String(trackId)) {
          renamingTrackId = null;
        }
        cloudTracksLoadedAt = Date.now();
        cloudTracksLoadedAuthKey = (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser) ? (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).id : '';
        renderCloudTracksState();
      }

      async function fetchCloudTracks() {
        const cloudSec = typeof $ === 'function' ? $('cloudTracksSection') : null;
        const offlineNote = typeof $ === 'function' ? $('cloudTracksOfflineNote') : null;
        const destroyConfirms = (container) => {
          if (container && Array.isArray(container._inlineConfirms)) {
            for (const ctrl of container._inlineConfirms) {
              if (ctrl && typeof ctrl.destroy === 'function') ctrl.destroy();
            }
            container._inlineConfirms = [];
          }
        };
        const renderLoadingRow = (container) => {
          destroyConfirms(container);
          const li = mkEl('li', 'track-row-sub track-loading-row', 'Načítám tratě…');
          li.setAttribute('aria-busy', 'true');
          container.replaceChildren(li);
        };
        const renderErrorRow = (container, message) => {
          destroyConfirms(container);
          const li = mkEl('li', 'track-row track-error-row');
          const msgEl = mkEl('span', 'track-error-text', message);
          const retryBtn = mkEl('button', 'btn btn-secondary btn-sm track-retry-btn', 'Zkusit znovu');
          retryBtn.type = 'button';
          retryBtn.addEventListener('click', () => { fetchCloudTracks(); });
          li.append(msgEl, retryBtn);
          container.replaceChildren(li);
        };
        if (!appConfig.authEnabled) {
          if (cloudSec) { cloudSec.hidden = true; cloudSec.style.display = 'none'; }
          if (offlineNote) { offlineNote.hidden = false; offlineNote.style.display = 'block'; }
          if (typeof cloudMyTracks !== 'undefined') cloudMyTracks = [];
          if (typeof cloudPublicTracks !== 'undefined') cloudPublicTracks = [];
          if (typeof cloudTracksLoadedAt !== 'undefined') cloudTracksLoadedAt = 0;
          destroyConfirms(myTracksListEl);
          destroyConfirms(publicTracksListEl);
          if (typeof destroyTrackListConfirms === 'function') {
            destroyTrackListConfirms(myTracksListEl);
            destroyTrackListConfirms(publicTracksListEl);
          }
          myTracksListEl.replaceChildren();
          publicTracksListEl.replaceChildren();
          return;
        }
        if (cloudSec) { cloudSec.hidden = false; cloudSec.style.display = 'flex'; }
        if (offlineNote) { offlineNote.hidden = true; offlineNote.style.display = 'none'; }
        if (typeof cloudTracksInFlight !== 'undefined' && cloudTracksInFlight) {
          return cloudTracksInFlight;
        }
        renderLoadingRow(myTracksListEl);
        renderLoadingRow(publicTracksListEl);
        const run = (async () => {
          try {
            const data = await apiFetch('/api/tracks');
            const myList = Array.isArray(data && data.myTracks) ? data.myTracks : [];
            const pubList = Array.isArray(data && data.publicTracks) ? data.publicTracks : [];
            if (typeof cloudMyTracks !== 'undefined') cloudMyTracks = myList;
            if (typeof cloudPublicTracks !== 'undefined') cloudPublicTracks = pubList;
            if (typeof cloudTracksLoadedAt !== 'undefined') cloudTracksLoadedAt = Date.now();
            if (typeof cloudTracksLoadedAuthKey !== 'undefined') cloudTracksLoadedAuthKey = (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser) ? (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).id : '';
            renderTrackList(myTracksListEl, myList, true);
            renderTrackList(publicTracksListEl, pubList, false);
            if (typeof syncSaveTrackModeUI === 'function') syncSaveTrackModeUI(false);
          } catch (err) {
            if (typeof destroyTrackListConfirms === 'function') {
              destroyTrackListConfirms(myTracksListEl);
              destroyTrackListConfirms(publicTracksListEl);
            }
            const errDetail = typeof formatApiErrorMessage === 'function' ? formatApiErrorMessage(err) : '';
            renderErrorRow(myTracksListEl, errDetail ? `Nepodařilo se načíst tvoje uložené tratě. ${errDetail}` : 'Nepodařilo se načíst tvoje uložené tratě.');
            renderErrorRow(publicTracksListEl, errDetail ? `Nepodařilo se načíst veřejnou galerii. ${errDetail}` : 'Nepodařilo se načíst veřejnou galerii.');
            if (err && err.status === 401) {
              showTracksBannerError(errDetail || 'Přihlášení vypršelo. Přihlas se prosím znovu.', err);
            }
          } finally {
            if (typeof cloudTracksInFlight !== 'undefined') cloudTracksInFlight = null;
          }
        })();
        if (typeof cloudTracksInFlight !== 'undefined') cloudTracksInFlight = run;
        return run;
      }

      const trackListConfirmControllers = new WeakMap();
      const pendingTrackListFocus = new WeakMap();

      function destroyTrackListConfirms(container) {
        if (!container) return;
        const controllers = trackListConfirmControllers.get(container);
        if (!controllers) return;
        for (const ctrl of controllers) {
          try { ctrl.destroy(); } catch {}
        }
        trackListConfirmControllers.delete(container);
      }

      function renderTrackList(container, list, isOwnerList) {
        const captureButtonFocus = (btn) => {
          if (!container || !btn || !btn.dataset || !btn.dataset.trackId) return null;
          const rows = Array.from(container.querySelectorAll('.track-row'));
          const rowEl = btn.closest('.track-row');
          return {
            trackId: btn.dataset.trackId,
            action: btn.dataset.action || '',
            rowIndex: rowEl ? rows.indexOf(rowEl) : -1
          };
        };
        const activeEl = document.activeElement;
        let prevFocus = null;
        if (activeEl && container.contains(activeEl) && activeEl.dataset && activeEl.dataset.trackId) {
          prevFocus = captureButtonFocus(activeEl);
        } else if (container._pendingFocus) {
          prevFocus = container._pendingFocus;
        }
        container._pendingFocus = null;
        if (Array.isArray(container._inlineConfirms)) {
          for (const ctrl of container._inlineConfirms) {
            if (ctrl && typeof ctrl.destroy === 'function') ctrl.destroy();
          }
          container._inlineConfirms = [];
        }
        if (typeof destroyTrackListConfirms === 'function') destroyTrackListConfirms(container);
        container.replaceChildren();
        const rowConfirms = [];
        const filteredList = typeof filterCloudTracks === 'function' ? filterCloudTracks(list) : list;
        const filtersActive = typeof hasActiveTrackFilters === 'function' && hasActiveTrackFilters();
        if (isOwnerList && !(typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser)) {
          container.appendChild(mkEl('li', 'track-row-sub', 'Přihlas se na úvodní obrazovce přes Google pro ukládání vlastních tratí.'));
        } else if (!list.length) {
          container.appendChild(mkEl('li', 'track-row-sub', isOwnerList ? 'Zatím nemáš žádné uložené tratě.' : 'Veřejná galerie je zatím prázdná.'));
        } else if (!filteredList.length && filtersActive) {
          const emptyRow = mkEl('li', 'track-row track-empty-filter-row');
          const emptyMsg = mkEl('span', 'track-error-text', 'Žádná trať neodpovídá filtru.');
          const resetBtn = mkEl('button', 'btn btn-secondary btn-sm track-filter-reset-btn', 'Zrušit filtry');
          resetBtn.type = 'button';
          resetBtn.addEventListener('click', () => {
            if (typeof resetTrackFilters === 'function') resetTrackFilters(true);
          });
          emptyRow.append(emptyMsg, resetBtn);
          container.appendChild(emptyRow);
        } else {
          const activeTrackId = (lobbyState && lobbyState.activeTrack && lobbyState.activeTrack.id)
            ? String(lobbyState.activeTrack.id)
            : '';
          for (const t of filteredList) {
            const trackName = t.name == null ? '' : String(t.name).trim();
            const trackActionLabel = (verb) => trackName ? `${verb} trať ${trackName}` : `${verb} trať`;
            const trackStatusMsg = (state) => trackName ? `Trať „${trackName}“ ${state}.` : `Trať ${state}.`;
            const isActiveRow = Boolean(activeTrackId && String(t.id) === activeTrackId);
            const rowClass = isActiveRow
              ? (isOwnerList ? 'track-row is-active' : 'track-row track-row-public is-active')
              : (isOwnerList ? 'track-row' : 'track-row track-row-public');
            const row = mkEl('li', rowClass);
            const mainWrap = mkEl('div', 'track-row-main');
            const previewEl = typeof buildTrackPreviewBox === 'function' ? buildTrackPreviewBox(t) : null;
            if (previewEl) mainWrap.appendChild(previewEl);
            const info = mkEl('div', 'track-row-info');
            const headEl = mkEl('div', 'track-row-head');
            headEl.appendChild(mkEl('div', 'track-row-name', t.name));
            if (isActiveRow) {
              headEl.appendChild(mkEl('span', 'track-active-badge', 'Aktivní'));
            }
            info.append(
              headEl,
              mkEl('div', 'track-row-sub', `${MAP_NAMES[t.map_size] || t.map_size} · ${BIOME_NAMES[t.biome] || 'Evropa'} · ${Math.round(t.length)} m${isOwnerList ? (t.is_public ? ' · Veřejná' : ' · Soukromá') : ' · od ' + t.owner_name}`)
            );
            mainWrap.appendChild(info);
            row.appendChild(mainWrap);

            const loadBtn = mkEl('button', 'btn btn-blue btn-sm', 'Načíst');
            loadBtn.type = 'button';
            loadBtn.dataset.trackId = String(t.id);
            loadBtn.dataset.action = 'load';
            loadBtn.setAttribute('aria-label', trackActionLabel('Načíst'));
            loadBtn.addEventListener('click', async () => {
              if (!isHost || loadBtn.getAttribute('aria-disabled') === 'true' || loadBtn.disabled) return;
              if (typeof pendingCloudTrackLoad !== 'undefined' && pendingCloudTrackLoad) return;
              showBannerError(lobbyError, '');
              const loadTrack = async () => {
                if (!sessionToken) throw new Error('Relace vypršela. Připoj se znovu.');
                return apiFetch(`/api/tracks/${encodeURIComponent(t.id)}/load`, {
                  method: 'POST',
                  body: JSON.stringify({ sessionToken })
                });
              };
              try {
                const res = typeof runAsyncButtonAction === 'function'
                  ? await runAsyncButtonAction(loadBtn, 'Načítám…', loadTrack, { ariaDisabledOnly: true })
                  : await (async () => {
                      loadBtn.setAttribute('aria-disabled', 'true');
                      loadBtn.setAttribute('aria-busy', 'true');
                      try { return await loadTrack(); }
                      finally {
                        loadBtn.removeAttribute('aria-disabled');
                        loadBtn.removeAttribute('aria-busy');
                      }
                    })();
                if (!res || !isHost) return;
                if (typeof lastLoadedPersonalTrack !== 'undefined') {
                  if (isOwnerList) {
                    lastLoadedPersonalTrack = { id: t.id, name: t.name, is_public: Boolean(t.is_public) };
                    if (favTrackNameEl) favTrackNameEl.value = t.name || '';
                    if (favTrackPublicEl) favTrackPublicEl.checked = Boolean(t.is_public);
                    if (typeof syncSaveTrackModeUI === 'function') syncSaveTrackModeUI(true);
                  } else {
                    lastLoadedPersonalTrack = null;
                    if (typeof syncSaveTrackModeUI === 'function') syncSaveTrackModeUI(false);
                  }
                }
                showBannerError(lobbyError, '');
                activateLobbyTab('race');
                if (typeof showLobbyInfo === 'function') showLobbyInfo(trackStatusMsg('načtena'));
              } catch (e) {
                const msg = typeof formatApiErrorMessage === 'function'
                  ? formatApiErrorMessage(e)
                  : ((e && e.message) || 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.');
                if (typeof showTracksBannerError === 'function') showTracksBannerError(msg, e);
                else showBannerError(lobbyError, msg);
              }
            });

            if (!isOwnerList) {
              const actionsWrap = mkEl('div', 'track-row-actions');
              actionsWrap.appendChild(loadBtn);
              row.appendChild(actionsWrap);
            } else {
              const actionsWrap = mkEl('div', 'track-row-actions');
              const captureFocusIntent = (btn, actionOverride) => {
                if (document.activeElement === btn || actionOverride) {
                  const rows = Array.from(container.querySelectorAll('.track-row'));
                  container._pendingFocus = {
                    trackId: String(t.id),
                    action: actionOverride || (btn && btn.dataset ? btn.dataset.action || '' : ''),
                    rowIndex: rows.indexOf(row)
                  };
                }
              };

              const isRenaming = typeof renamingTrackId !== 'undefined' && renamingTrackId === String(t.id);
              if (isRenaming) {
                const renameForm = mkEl('form', 'track-rename-form');
                const renameInput = mkEl('input', 'track-rename-input');
                renameInput.type = 'text';
                renameInput.maxLength = 30;
                renameInput.value = t.name || '';
                renameInput.setAttribute('aria-label', trackActionLabel('Přejmenovat'));
                const saveRenameBtn = mkEl('button', 'btn btn-blue btn-sm', 'Uložit');
                saveRenameBtn.type = 'submit';
                saveRenameBtn.dataset.trackId = String(t.id);
                saveRenameBtn.dataset.action = 'rename-save';
                const cancelRenameBtn = mkEl('button', 'btn btn-secondary btn-sm', 'Zrušit');
                cancelRenameBtn.type = 'button';
                cancelRenameBtn.dataset.trackId = String(t.id);
                cancelRenameBtn.dataset.action = 'rename-cancel';

                const exitRename = () => {
                  renamingTrackId = null;
                  captureFocusIntent(null, 'rename');
                  if (typeof renderCloudTracksState === 'function') renderCloudTracksState();
                  else renderTrackList(container, list, isOwnerList);
                };

                cancelRenameBtn.addEventListener('click', exitRename);
                renameInput.addEventListener('keydown', (ev) => {
                  if (ev.key === 'Escape') {
                    ev.preventDefault();
                    exitRename();
                  }
                });
                renameForm.addEventListener('submit', (ev) => {
                  ev.preventDefault();
                  const nextName = String(renameInput.value || '').trim();
                  if (!nextName) {
                    showBannerError(lobbyError, 'Zadej název tratě.');
                    if (isElementFocusable(renameInput)) renameInput.focus();
                    return;
                  }
                  if (nextName === trackName) {
                    showBannerError(lobbyError, '');
                    exitRename();
                    return;
                  }
                  showBannerError(lobbyError, '');
                  const doRename = async () => {
                    try {
                      const updated = await apiFetch(`/api/tracks/${t.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ name: nextName })
                      });
                      const patchedTrack = updated && updated.track && updated.track.id ? updated.track : { ...t, name: nextName };
                      renamingTrackId = null;
                      captureFocusIntent(null, 'rename');
                      if (lastLoadedPersonalTrack && String(lastLoadedPersonalTrack.id) === String(t.id)) {
                        lastLoadedPersonalTrack = { ...lastLoadedPersonalTrack, name: patchedTrack.name };
                        if (favTrackNameEl && saveTrackMode === 'overwrite') favTrackNameEl.value = patchedTrack.name;
                      }
                      if (lobbyState && lobbyState.activeTrack && String(lobbyState.activeTrack.id) === String(t.id)) {
                        sendMsg({
                          type: 'trackMeta',
                          trackMeta: {
                            id: String(patchedTrack.id),
                            name: patchedTrack.name,
                            ownerName: patchedTrack.owner_name || ''
                          }
                        });
                      }
                      showBannerError(lobbyError, '');
                      if (typeof showLobbyInfo === 'function') showLobbyInfo(`Trať přejmenována na „${patchedTrack.name}“.`);
                      if (typeof applyCloudTrackUpsert === 'function') {
                        applyCloudTrackUpsert(patchedTrack);
                      } else {
                        fetchCloudTracks();
                      }
                    } catch (e) {
                      container._pendingFocus = null;
                      const msg = typeof formatApiErrorMessage === 'function'
                        ? formatApiErrorMessage(e)
                        : ((e && e.message) || 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.');
                      showBannerError(lobbyError, msg);
                    }
                  };
                  return typeof runAsyncButtonAction === 'function'
                    ? runAsyncButtonAction(saveRenameBtn, 'Ukládám…', doRename)
                    : doRename();
                });

                renameForm.append(renameInput, saveRenameBtn, cancelRenameBtn);
                actionsWrap.appendChild(renameForm);
                if (typeof queueMicrotask === 'function') {
                  queueMicrotask(() => {
                    if (renameInput.isConnected && isElementFocusable(renameInput)) {
                      renameInput.focus();
                      if (typeof renameInput.select === 'function') renameInput.select();
                    }
                  });
                }
              } else {
                const renameBtn = mkEl('button', 'btn btn-secondary btn-sm', 'Přejmenovat');
                renameBtn.type = 'button';
                renameBtn.dataset.trackId = String(t.id);
                renameBtn.dataset.action = 'rename';
                renameBtn.setAttribute('aria-label', trackActionLabel('Přejmenovat'));
                renameBtn.addEventListener('click', () => {
                  showBannerError(lobbyError, '');
                  renamingTrackId = String(t.id);
                  if (typeof renderCloudTracksState === 'function') renderCloudTracksState();
                  else renderTrackList(container, list, isOwnerList);
                });

                const pubLabel = t.is_public ? 'Skrýt' : 'Zveřejnit';
                const pubBtn = mkEl('button', 'btn btn-secondary btn-sm', pubLabel);
                pubBtn.type = 'button';
                pubBtn.dataset.trackId = String(t.id);
                pubBtn.dataset.action = 'toggle-public';
                pubBtn.setAttribute('aria-label', trackActionLabel(pubLabel));
                pubBtn.addEventListener('click', () => {
                  showBannerError(lobbyError, '');
                  const doToggle = async () => {
                    try {
                      const nextPublic = !t.is_public;
                      const updated = await apiFetch(`/api/tracks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ is_public: nextPublic }) });
                      const patchedTrack = updated && updated.track && updated.track.id ? updated.track : { ...t, is_public: nextPublic };
                      const isNowPublic = Boolean(patchedTrack.is_public);
                      if (lastLoadedPersonalTrack && String(lastLoadedPersonalTrack.id) === String(t.id)) {
                        lastLoadedPersonalTrack = { ...lastLoadedPersonalTrack, is_public: isNowPublic };
                      }
                      showBannerError(lobbyError, '');
                      if (typeof showLobbyInfo === 'function') showLobbyInfo(trackStatusMsg(isNowPublic ? 'zveřejněna' : 'skryta'));
                      if (typeof applyCloudTrackUpsert === 'function') {
                        applyCloudTrackUpsert(patchedTrack);
                      } else {
                        fetchCloudTracks();
                      }
                    } catch (e) {
                      container._pendingFocus = null;
                      const msg = typeof formatApiErrorMessage === 'function'
                        ? formatApiErrorMessage(e)
                        : ((e && e.message) || 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.');
                      if (typeof showTracksBannerError === 'function') showTracksBannerError(msg, e);
                      else showBannerError(lobbyError, msg);
                    }
                  };
                  captureFocusIntent(pubBtn);
                  return typeof runAsyncButtonAction === 'function'
                    ? runAsyncButtonAction(pubBtn, 'Ukládám…', doToggle)
                    : doToggle();
                });

                const delBtn = mkEl('button', 'btn btn-secondary btn-sm btn-track-del', 'Smazat');
                delBtn.type = 'button';
                delBtn.dataset.trackId = String(t.id);
                delBtn.dataset.action = 'delete';
                delBtn.setAttribute('aria-label', trackActionLabel('Smazat'));
                const runDelete = () => {
                  showBannerError(lobbyError, '');
                  const doDelete = async () => {
                    try {
                      await apiFetch(`/api/tracks/${t.id}`, { method: 'DELETE' });
                      trackPointsCache.delete(t.id);
                      if (typeof trackPreviewPathCache !== 'undefined') trackPreviewPathCache.delete(String(t.id));
                      showBannerError(lobbyError, '');
                      if (typeof showLobbyInfo === 'function') showLobbyInfo(trackStatusMsg('smazána'));
                      if (typeof applyCloudTrackDelete === 'function') {
                        applyCloudTrackDelete(t.id);
                      } else {
                        fetchCloudTracks();
                      }
                    } catch (e) {
                      container._pendingFocus = null;
                      const msg = typeof formatApiErrorMessage === 'function'
                        ? formatApiErrorMessage(e)
                        : ((e && e.message) || 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.');
                      if (typeof showTracksBannerError === 'function') showTracksBannerError(msg, e);
                      else showBannerError(lobbyError, msg);
                    }
                  };
                  captureFocusIntent(delBtn);
                  return typeof runAsyncButtonAction === 'function'
                    ? runAsyncButtonAction(delBtn, 'Mažu…', doDelete)
                    : doDelete();
                };
                if (typeof createInlineConfirm === 'function') {
                  const ctrl = createInlineConfirm({
                    button: delBtn,
                    armedClass: 'btn-confirm-danger',
                    armedText: 'Potvrdit?',
                    getDefaultText: () => 'Smazat',
                    getDefaultAriaLabel: () => trackActionLabel('Smazat'),
                    getArmedAriaLabel: () => (trackName ? `Potvrdit smazání tratě ${trackName}` : 'Potvrdit smazání tratě'),
                    getArmAnnouncement: () => (trackName
                      ? `Potvrď smazání tratě „${trackName}“ dalším stiskem, nebo zruš klávesou Escape.`
                      : 'Potvrď smazání tratě dalším stiskem, nebo zruš klávesou Escape.'),
                    getCancelAnnouncement: () => (trackName
                      ? `Smazání tratě „${trackName}“ zrušeno.`
                      : 'Smazání tratě zrušeno.'),
                    canArm: () => !delBtn.disabled,
                    onConfirm: runDelete
                  });
                  (container._inlineConfirms ||= []).push(ctrl);
                  rowConfirms.push(ctrl);
                } else {
                  delBtn.addEventListener('click', runDelete);
                }
                actionsWrap.append(loadBtn, renameBtn, pubBtn, delBtn);
              }
              row.appendChild(actionsWrap);
            }
            container.appendChild(row);
          }
        }
        if (typeof trackListConfirmControllers !== 'undefined' && rowConfirms.length > 0) {
          trackListConfirmControllers.set(container, rowConfirms);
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
        if (!(typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser)) return showBannerError(lobbyError, 'Pro uložení tratě do cloudu se přihlas přes Google.');
        if (!trackData || !trackData.center) return showBannerError(lobbyError, 'Nejprve nakresli nebo vyber trať.');
        const name = (favTrackNameEl.value || '').trim();
        if (!name) return showBannerError(lobbyError, 'Zadej název tratě.', { field: favTrackNameEl, focus: true });
        const overwriteTarget = saveTrackMode === 'overwrite' ? getOverwriteTargetTrack() : null;
        showBannerError(lobbyError, '');
        const doSave = async () => {
          try {
            let savedTrack = null;
            if (overwriteTarget) {
              const updated = await apiFetch(`/api/tracks/${encodeURIComponent(overwriteTarget.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                  name,
                  map_size: lobbyState.mapSize || 'standard',
                  biome: lobbyState.biome || 'europe',
                  points: trackData.center,
                  is_public: Boolean(favTrackPublicEl.checked)
                })
              });
              savedTrack = updated && updated.track && updated.track.id ? updated.track : {
                ...overwriteTarget,
                name,
                map_size: lobbyState.mapSize || 'standard',
                biome: lobbyState.biome || 'europe',
                length: trackData.length,
                is_public: Boolean(favTrackPublicEl.checked)
              };
              showBannerError(lobbyError, '');
              showLobbyInfo(`Trať „${name}“ přepsána.`);
            } else {
              const created = await apiFetch('/api/tracks', {
                method: 'POST',
                body: JSON.stringify({
                  name,
                  map_size: lobbyState.mapSize || 'standard',
                  biome: lobbyState.biome || 'europe',
                  points: trackData.center,
                  is_public: Boolean(favTrackPublicEl.checked),
                  owner_name: (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).display_name || playerNameInput.value || 'Hráč'
                })
              });
              savedTrack = created && created.track && created.track.id ? created.track : null;
              favTrackNameEl.value = '';
              showBannerError(lobbyError, '');
              showLobbyInfo(`Trať „${name}“ uložena.`);
            }
            if (savedTrack && savedTrack.id) {
              trackPointsCache.set(savedTrack.id, trackData.center);
              const previewPath = buildClientTrackPreviewPath(trackData.center);
              if (previewPath) {
                trackPreviewPathCache.set(String(savedTrack.id), previewPath);
                if (!savedTrack.preview_path) savedTrack = { ...savedTrack, preview_path: previewPath };
              }
              lastLoadedPersonalTrack = { id: savedTrack.id, name: savedTrack.name, is_public: Boolean(savedTrack.is_public) };
              sendMsg({
                type: 'trackMeta',
                trackMeta: {
                  id: String(savedTrack.id),
                  name: savedTrack.name,
                  ownerName: savedTrack.owner_name || (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser).display_name || playerNameInput.value || 'Hráč'
                }
              });
              applyCloudTrackUpsert(savedTrack);
            } else {
              fetchCloudTracks();
            }
          } catch (err) {
            const msg = typeof formatApiErrorMessage === 'function'
              ? formatApiErrorMessage(err)
              : ((err && err.message) || 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.');
            showTracksBannerError(msg, err);
          }
        };
        if (typeof runAsyncButtonAction === 'function') {
          await runAsyncButtonAction(saveFavBtn, 'Ukládám…', doSave);
        } else {
          await doSave();
        }
      });

      async function openQrModal() {
        const url = window.location.origin + '/';
        const qrMod = await loadQrModule();
        $('qrContainer').replaceChildren(qrMod.buildQrSvg(url));
        $('qrUrlLabel').textContent = url;
        restoreQrFocus = true;
        qrModal.classList.add('open');
        if (typeof qrModal.showModal === 'function' && !qrModal.open) {
          qrModal.showModal();
        }
        closeQrBtn.focus();
      }
      qrBtn.addEventListener('click', openQrModal);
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
      const QR_MODAL_FOCUSABLE_SELECTOR = 'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      qrModal.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
        if (!qrModal.open && !qrModal.classList.contains('open')) return;
        const focusables = Array.from(qrModal.querySelectorAll(QR_MODAL_FOCUSABLE_SELECTOR))
          .filter((el) => isElementFocusable(el));
        if (focusables.length === 0) {
          e.preventDefault();
          if (document.activeElement !== qrModal) {
            if (!qrModal.hasAttribute('tabindex')) qrModal.setAttribute('tabindex', '-1');
            qrModal.focus();
          }
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (focusables.length === 1) {
          e.preventDefault();
          first.focus();
          return;
        }
        if (e.shiftKey) {
          if (active === first || !focusables.includes(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !focusables.includes(active)) {
          e.preventDefault();
          first.focus();
        }
      });

      // WebAudio synthesizer
      const SOUND_PRESETS = {
        f1: { base: 55, speedCoeff: 0.85, gasBoost: 25, filterBase: 400, filterCoeff: 4, gainGas: 0.22, gainIdle: 0.10, dist: 2.5, gears: true, w: ['sawtooth', 'sawtooth', 'square'] },
        v8: { base: 38, speedCoeff: 0.55, gasBoost: 18, filterBase: 250, filterCoeff: 2.5, gainGas: 0.24, gainIdle: 0.12, dist: 3.5, gears: true, w: ['sawtooth', 'square', 'square'] },
        electro: { base: 80, speedCoeff: 1.1, gasBoost: 30, filterBase: 600, filterCoeff: 5, gainGas: 0.14, gainIdle: 0.05, dist: 0, gears: false, w: ['sine', 'sine', 'triangle'] }
      };
      let soundPreset = 'f1', soundOn = true, lastCountdownNum = null;
      let audioCtx = null, engineOscs = null, engineGain = null, engineFilter = null, engineShaper = null, rainGain = null, rainFilter = null, rainSrc = null;
      let sharedNoiseBuffer = null, sharedNoiseBufferCtx = null;
      let rainStopTimer = null, audioIdleSuspendTimer = null;
      const AUDIO_IDLE_SUSPEND_MS = 400;
      let lastEngineFreq = null, lastEngineFilterFreq = null, lastEngineGain = null, lastRainGain = null;
      let soundPreviewTimer = null, soundPreviewActive = false;
      const playedExplodedIds = new Set(), playedEliminatedIds = new Set(), lastCollisionSoundAt = {};

      function resetAudioTargetCache(engineGainVal = null, rainGainVal = null) {
        lastEngineFreq = null;
        lastEngineFilterFreq = null;
        lastEngineGain = engineGainVal;
        lastRainGain = rainGainVal;
      }
      function cancelIdleAudioSuspend() {
        if (audioIdleSuspendTimer !== null) {
          clearTimeout(audioIdleSuspendTimer);
          audioIdleSuspendTimer = null;
        }
      }
      function suspendAudioContextSafely() {
        if (audioCtx && audioCtx.state !== 'suspended' && audioCtx.state !== 'closed' && typeof audioCtx.suspend === 'function') {
          try {
            const p = audioCtx.suspend();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {}
        }
      }
      function scheduleIdleAudioSuspend(delayMs = AUDIO_IDLE_SUSPEND_MS) {
        cancelIdleAudioSuspend();
        if (!audioCtx || audioCtx.state === 'suspended' || audioCtx.state === 'closed') return;
        if (typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('active')) return;
        if (typeof soundPreviewActive !== 'undefined' && soundPreviewActive) return;
        audioIdleSuspendTimer = setTimeout(() => {
          audioIdleSuspendTimer = null;
          if (typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('active')) return;
          if (typeof soundPreviewActive !== 'undefined' && soundPreviewActive) return;
          suspendAudioContextSafely();
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
        }, delayMs);
      }
      function getSharedNoiseBuffer() {
        if (!audioCtx || typeof audioCtx.createBuffer !== 'function') return null;
        if (sharedNoiseBuffer && sharedNoiseBufferCtx === audioCtx) return sharedNoiseBuffer;
        const sampleRate = audioCtx.sampleRate || 48000;
        const len = Math.max(1, Math.floor(sampleRate * 2));
        const buf = audioCtx.createBuffer(1, len, sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        sharedNoiseBuffer = buf;
        sharedNoiseBufferCtx = audioCtx;
        return buf;
      }
      function stopRainSource(immediate = false) {
        if (rainStopTimer !== null) {
          clearTimeout(rainStopTimer);
          rainStopTimer = null;
        }
        if (!rainSrc) return;
        const stopNow = () => {
          if (!rainSrc) return;
          const src = rainSrc;
          rainSrc = null;
          try { if (typeof src.stop === 'function') src.stop(); } catch {}
          try { if (typeof src.disconnect === 'function') src.disconnect(); } catch {}
        };
        if (immediate) {
          stopNow();
        } else {
          rainStopTimer = setTimeout(() => {
            rainStopTimer = null;
            stopNow();
          }, 1000);
        }
      }

      function makeDistortionCurve(k = 2.5) {
        const curve = new Float32Array(256);
        for (let i = 0; i < 256; i++) { const x = (i * 2 / 255) - 1; curve[i] = k === 0 ? x : Math.tanh(k * x); }
        return curve;
      }
      function applySoundPreset() {
        const p = SOUND_PRESETS[soundPreset] || SOUND_PRESETS.f1;
        if (engineOscs) engineOscs.forEach((o, idx) => { o.type = p.w[idx]; });
        if (engineShaper && audioCtx) engineShaper.curve = makeDistortionCurve(p.dist);
        if (typeof resetAudioTargetCache === 'function') resetAudioTargetCache(null, typeof lastRainGain !== 'undefined' ? lastRainGain : null);
        document.querySelectorAll('.sound-preset-btn').forEach(b => setPressedState(b, b.dataset.soundPreset === soundPreset));
        if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
      }
      let audioGestureResumeArmed = false;
      const AUDIO_RESUME_EVENTS = ['pointerdown', 'touchstart', 'keydown'];
      function isRaceAudioActivePhase() {
        return Boolean(
          typeof screens !== 'undefined' &&
          screens &&
          screens.race &&
          screens.race.classList &&
          screens.race.classList.contains('active') &&
          typeof serverState !== 'undefined' &&
          serverState &&
          (serverState.phase === 'countdown' || serverState.phase === 'race')
        );
      }
      function isRaceAudioLocked() {
        const raceScreenActive = Boolean(
          typeof screens !== 'undefined' &&
          screens &&
          screens.race &&
          screens.race.classList &&
          screens.race.classList.contains('active')
        );
        return Boolean(soundOn && raceScreenActive && (!audioCtx || audioCtx.state !== 'running'));
      }
      function shouldShowAudioUnlockPill() {
        return Boolean(
          soundOn &&
          isRaceAudioActivePhase() &&
          (!audioCtx || audioCtx.state !== 'running')
        );
      }
      function syncActiveRaceAudio() {
        if (!soundOn || !audioCtx || audioCtx.state !== 'running') return;
        if (!isRaceAudioActivePhase()) return;
        const activeWeather = (typeof raceMeta !== 'undefined' && raceMeta && raceMeta.weather) || (typeof lobbyState !== 'undefined' && lobbyState && lobbyState.weather) || 'sunny';
        if (typeof updateRainSound === 'function') updateRainSound(activeWeather, true);
        if (typeof updateEngineSound === 'function' && Array.isArray(serverState.cars)) {
          const myCar = serverState.cars.find(c => c && c.id === myId) || serverState.cars[0];
          if (myCar) {
            updateEngineSound(
              myCar.speedKmh,
              Boolean(typeof gasPressed !== 'undefined' && gasPressed),
              serverState.phase === 'race' && !myCar.finished && !myCar.exploded && !myCar.eliminated
            );
          }
        }
      }
      function syncAudioUnlockUI() {
        const showPill = shouldShowAudioUnlockPill();
        if (typeof audioUnlockPill !== 'undefined' && audioUnlockPill) {
          const mutate = () => {
            audioUnlockPill.hidden = !showPill;
          };
          if (typeof applyFocusSafeState === 'function') {
            applyFocusSafeState(audioUnlockPill, mutate, [
              typeof soundToggleBtn !== 'undefined' ? soundToggleBtn : null,
              typeof screens !== 'undefined' && screens ? screens.race : null
            ]);
          } else {
            mutate();
          }
        }
        if (typeof soundToggleBtn !== 'undefined' && soundToggleBtn) {
          const stateEl = soundToggleBtn.querySelector('.hud-toggle-state');
          const audioLockedOnRace = isRaceAudioLocked();
          if (!soundOn) {
            if (stateEl) stateEl.textContent = ': VYP';
            soundToggleBtn.setAttribute('aria-pressed', 'false');
            if (typeof soundToggleBtn.removeAttribute === 'function') soundToggleBtn.removeAttribute('data-audio-locked');
          } else if (audioLockedOnRace) {
            if (stateEl) stateEl.textContent = ': Čeká na klepnutí';
            soundToggleBtn.setAttribute('aria-pressed', 'false');
            soundToggleBtn.setAttribute('data-audio-locked', 'true');
          } else {
            if (stateEl) stateEl.textContent = ': ZAP';
            soundToggleBtn.setAttribute('aria-pressed', 'true');
            if (typeof soundToggleBtn.removeAttribute === 'function') soundToggleBtn.removeAttribute('data-audio-locked');
          }
        }
      }
      function clearAudioGestureResume() {
        if (!audioGestureResumeArmed) return;
        audioGestureResumeArmed = false;
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          AUDIO_RESUME_EVENTS.forEach(ev => window.removeEventListener(ev, onAudioResumeGesture, true));
        }
      }
      function onAudioResumeGesture(e) {
        const target = e && e.target;
        if (
          target &&
          (
            (
              typeof audioUnlockPill !== 'undefined' &&
              audioUnlockPill &&
              !audioUnlockPill.hidden &&
              typeof audioUnlockPill.contains === 'function' &&
              audioUnlockPill.contains(target)
            ) ||
            (
              typeof soundToggleBtn !== 'undefined' &&
              soundToggleBtn &&
              typeof soundToggleBtn.contains === 'function' &&
              soundToggleBtn.contains(target)
            )
          )
        ) {
          return;
        }
        clearAudioGestureResume();
        if (!soundOn) {
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
          return;
        }
        if (!audioCtx) {
          if (typeof ensureAudio === 'function') ensureAudio();
          if (soundOn && (!audioCtx || audioCtx.state !== 'running')) armAudioGestureResume();
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
          return;
        }
        if ((audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') && typeof audioCtx.resume === 'function') {
          try {
            const p = audioCtx.resume();
            if (p && typeof p.then === 'function') {
              p.then(() => {
                if (audioCtx && audioCtx.state === 'running') {
                  if (typeof syncActiveRaceAudio === 'function') syncActiveRaceAudio();
                } else if (soundOn && (!audioCtx || audioCtx.state !== 'running')) {
                  armAudioGestureResume();
                }
                if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
              }).catch(() => {
                if (soundOn && (!audioCtx || audioCtx.state !== 'running')) armAudioGestureResume();
                if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
              });
            }
          } catch {
            if (soundOn && (!audioCtx || audioCtx.state !== 'running')) armAudioGestureResume();
          }
        } else if (audioCtx.state === 'running') {
          if (typeof syncActiveRaceAudio === 'function') syncActiveRaceAudio();
        } else {
          armAudioGestureResume();
        }
        if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
      }
      function armAudioGestureResume() {
        if (audioGestureResumeArmed || !soundOn || (audioCtx && audioCtx.state === 'running')) return;
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
        audioGestureResumeArmed = true;
        AUDIO_RESUME_EVENTS.forEach(ev => window.addEventListener(ev, onAudioResumeGesture, { capture: true, passive: true }));
      }
      function ensureAudio() {
        if (!soundOn) return;
        if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
        if (!audioCtx) {
          try {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            if (audioCtx && typeof audioCtx.addEventListener === 'function') {
              audioCtx.addEventListener('statechange', () => {
                if (audioCtx && audioCtx.state === 'running') {
                  if (typeof clearAudioGestureResume === 'function') clearAudioGestureResume();
                  if (typeof syncActiveRaceAudio === 'function') syncActiveRaceAudio();
                } else if (soundOn && (typeof isRaceAudioActivePhase !== 'function' || isRaceAudioActivePhase()) && typeof armAudioGestureResume === 'function') {
                  armAudioGestureResume();
                }
                if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
              });
            }
          } catch { return; }
        }
        if ((audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') && typeof audioCtx.resume === 'function') {
          try {
            const p = audioCtx.resume();
            if (p && typeof p.then === 'function') {
              p.then(() => {
                if (audioCtx && audioCtx.state === 'running') {
                  if (typeof clearAudioGestureResume === 'function') clearAudioGestureResume();
                  if (typeof syncActiveRaceAudio === 'function') syncActiveRaceAudio();
                } else if (soundOn && (!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
                  armAudioGestureResume();
                }
                if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
              }).catch(() => {
                if (soundOn && (!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
                  armAudioGestureResume();
                }
                if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
              });
            }
          } catch {
            if (soundOn && (!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
              armAudioGestureResume();
            }
          }
        } else if (audioCtx.state === 'running' && typeof clearAudioGestureResume === 'function') {
          clearAudioGestureResume();
        }
        if (!engineOscs && audioCtx) {
          const p = SOUND_PRESETS[soundPreset] || SOUND_PRESETS.f1;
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
          rainFilter = audioCtx.createBiquadFilter();
          rainFilter.type = 'lowpass';
          rainFilter.frequency.value = 1400;
          rainGain = audioCtx.createGain();
          rainGain.gain.value = 0;
          rainFilter.connect(rainGain);
          rainGain.connect(audioCtx.destination);
          rainSrc = null;
          if (typeof resetAudioTargetCache === 'function') resetAudioTargetCache(0, 0);
        }
        if (audioCtx && audioCtx.state === 'running' && typeof syncActiveRaceAudio === 'function') {
          syncActiveRaceAudio();
        }
        if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
      }
      function playTone(freq, dur, type = 'sine', vol = 0.15, delay = 0) {
        if (!soundOn || !audioCtx) return;
        if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
        const t0 = audioCtx.currentTime + delay, osc = audioCtx.createOscillator(), g = audioCtx.createGain();
        osc.type = type; osc.frequency.value = freq;
        g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
        osc.connect(g); g.connect(audioCtx.destination); osc.start(t0); osc.stop(t0 + dur + 0.05);
        if (typeof scheduleIdleAudioSuspend === 'function' && !(typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('active'))) {
          scheduleIdleAudioSuspend(Math.max(AUDIO_IDLE_SUSPEND_MS, Math.ceil((delay + dur + 0.1) * 1000)));
        }
      }
      function playNoiseBurst(dur, vol = 0.2, filterFreq = 800) {
        if (!soundOn || !audioCtx) return;
        const safeDur = Math.max(0.005, Number(dur) || 0.05);
        if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
        const buf = typeof getSharedNoiseBuffer === 'function' ? getSharedNoiseBuffer() : null;
        if (!buf) return;
        const t0 = audioCtx.currentTime;
        const bufDur = buf.duration || (buf.length / (audioCtx.sampleRate || 48000));
        const src = audioCtx.createBufferSource(), f = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
        src.buffer = buf;
        let offset = 0;
        if (safeDur >= bufDur) {
          src.loop = true;
          offset = bufDur > 0 ? Math.random() * bufDur : 0;
        } else {
          const maxOffset = Math.max(0, bufDur - safeDur);
          offset = maxOffset > 0 ? Math.random() * maxOffset : 0;
        }
        f.type = 'lowpass'; f.frequency.value = filterFreq;
        if (typeof g.gain.setValueAtTime === 'function' && typeof g.gain.linearRampToValueAtTime === 'function') {
          g.gain.setValueAtTime(vol, t0);
          g.gain.linearRampToValueAtTime(0.0001, t0 + safeDur);
        } else {
          g.gain.value = vol;
        }
        src.connect(f); f.connect(g); g.connect(audioCtx.destination);
        src.start(t0, offset, safeDur);
        if (typeof scheduleIdleAudioSuspend === 'function' && !(typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('active'))) {
          scheduleIdleAudioSuspend(Math.max(AUDIO_IDLE_SUSPEND_MS, Math.ceil((safeDur + 0.1) * 1000)));
        }
      }
      function playCollisionSound() { playNoiseBurst(0.15, 0.22, 700); playTone(90, 0.15, 'sine', 0.18, 0); }
      function playExplosionSound() { playNoiseBurst(0.6, 0.32, 500); playTone(60, 0.5, 'sine', 0.25, 0); playTone(45, 0.6, 'sine', 0.2, 0.1); }
      function playEliminationSound() {
        if (!soundOn || !audioCtx) return;
        playTone(440, 0.16, 'triangle', 0.18, 0);
        playTone(330, 0.18, 'triangle', 0.18, 0.13);
        playTone(220, 0.30, 'sawtooth', 0.16, 0.27);
      }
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
        const offRace = !(screens.race && screens.race.classList.contains('active'));
        if (audioCtx && engineGain && offRace) {
          const t = audioCtx.currentTime;
          if (typeof engineGain.gain.cancelScheduledValues === 'function') engineGain.gain.cancelScheduledValues(t);
          engineGain.gain.setTargetAtTime(0, t, 0.02);
          if (typeof resetAudioTargetCache === 'function') resetAudioTargetCache(0, typeof lastRainGain !== 'undefined' ? lastRainGain : null);
          if (soundOn && typeof scheduleIdleAudioSuspend === 'function') scheduleIdleAudioSuspend();
        }
      }
      function playSoundPresetPreview(presetId) {
        stopSoundPresetPreview();
        if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
        if (!soundOn || !audioCtx || !engineOscs || !engineGain || !engineFilter) return;
        if (screens.race && screens.race.classList.contains('active')) return;
        if ((audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') && typeof audioCtx.resume === 'function') {
          try {
            const p = audioCtx.resume();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {}
        }
        if (typeof resetAudioTargetCache === 'function') resetAudioTargetCache(null, typeof lastRainGain !== 'undefined' ? lastRainGain : null);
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
          if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
          if (typeof clearAudioGestureResume === 'function') clearAudioGestureResume();
          stopSoundPresetPreview();
          if (audioCtx && audioCtx.state === 'running' && typeof audioCtx.suspend === 'function') {
            try {
              const p = audioCtx.suspend();
              if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {}
          }
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
        } else if (soundOn) {
          if (!audioCtx) {
            if (typeof armAudioGestureResume === 'function') armAudioGestureResume();
            if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
            return;
          }
          if ((audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') && typeof audioCtx.resume === 'function') {
            try {
              const p = audioCtx.resume();
              if (p && typeof p.then === 'function') {
                p.then(() => {
                  if (audioCtx && audioCtx.state === 'running') {
                    if (typeof clearAudioGestureResume === 'function') clearAudioGestureResume();
                    if (typeof syncActiveRaceAudio === 'function') syncActiveRaceAudio();
                  } else if (soundOn && (!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
                    armAudioGestureResume();
                  }
                  if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
                }).catch(() => {
                  if (soundOn && (!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
                    armAudioGestureResume();
                  }
                  if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
                });
              }
            } catch {
              if (typeof armAudioGestureResume === 'function') armAudioGestureResume();
            }
          }
          if (audioCtx.state !== 'running' && typeof armAudioGestureResume === 'function') {
            armAudioGestureResume();
          }
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
        }
      }
      function addCameraTrauma(amount) {
        if (prefersReducedMotion || !Number.isFinite(amount) || amount <= 0) return;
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
        if (variant === 'elimination' && typeof hudExplodedWarn !== 'undefined' && hudExplodedWarn && hudExplodedWarn.style && hudExplodedWarn.style.display !== 'none') {
          return;
        }
        if (lapToastTimer !== null) {
          clearTimeout(lapToastTimer);
          lapToastTimer = null;
        }
        hudLapToast.textContent = text;
        hudLapToast.classList.remove('final', 'record', 'elimination', 'explosion');
        if (variant === 'record' || variant === 'final-record') hudLapToast.classList.add('record');
        if (variant === 'final' || variant === 'final-record') hudLapToast.classList.add('final');
        if (variant === 'elimination') hudLapToast.classList.add('elimination');
        if (variant === 'explosion') hudLapToast.classList.add('explosion');
        hudLapToast.classList.add('visible');
        if (variant === 'elimination' || variant === 'explosion') {
          announceStatus(text, 'assertive', { repeat: true });
        } else {
          announceStatus(text, 'polite', { repeat: true });
        }
        lapToastTimer = setTimeout(() => {
          lapToastTimer = null;
          hudLapToast.classList.remove('visible', 'final', 'record', 'elimination', 'explosion');
          hudLapToast.textContent = '';
        }, LAP_TOAST_DURATION_MS);
      }
      function formatExplosionToast(newlyExploded, explosionEventsById, localId, carsList) {
        if (!Array.isArray(newlyExploded) || newlyExploded.length === 0) return '';
        const findDriverName = (id) => {
          if (id === null || id === undefined) return null;
          if (Array.isArray(carsList)) {
            const c = carsList.find(item => item && item.id === id);
            if (c && c.name) return c.name;
          }
          if (typeof knownCars !== 'undefined' && knownCars && typeof knownCars.get === 'function') {
            const kc = knownCars.get(id);
            if (kc && kc.name) return kc.name;
          }
          if (typeof raceMeta !== 'undefined' && raceMeta && Array.isArray(raceMeta.players)) {
            const p = raceMeta.players.find(item => item && item.id === id);
            if (p && p.name) return p.name;
          }
          return `#${id}`;
        };
        const localVictim = newlyExploded.find(sc => sc && sc.id === localId) || null;
        if (localVictim) {
          const ev = explosionEventsById && typeof explosionEventsById.get === 'function' ? explosionEventsById.get(localVictim.id) : null;
          const rivalName = ev && ev.survivorId !== undefined && ev.survivorId !== null ? findDriverName(ev.survivorId) : null;
          return rivalName ? `VYBOUCHL JSI! Srážka s ${rivalName}` : 'VYBOUCHL JSI!';
        }
        if (newlyExploded.length === 1) {
          const victim = newlyExploded[0];
          const victimName = victim.name || `#${victim.id}`;
          const ev = explosionEventsById && typeof explosionEventsById.get === 'function' ? explosionEventsById.get(victim.id) : null;
          const rivalName = ev && ev.survivorId !== undefined && ev.survivorId !== null ? findDriverName(ev.survivorId) : null;
          return rivalName ? `VYBOUCHL: ${victimName} (${rivalName})` : `VYBOUCHL: ${victimName}`;
        }
        const expNames = newlyExploded.map(sc => (sc && sc.name) ? sc.name : `#${sc ? sc.id : '?'}`);
        return `VYBOUCHLI: ${expNames.join(', ')}`;
      }
      function formatQualNoteText(remainingMs) {
        const ms = (typeof remainingMs === 'number' && Number.isFinite(remainingMs)) ? remainingMs : DEFAULT_QUAL_PAUSE_MS;
        const secs = Math.max(0, Math.ceil(ms / 1000));
        return `Hlavní závod startuje za ${secs} s se startovním roštem podle kvalifikace…`;
      }
      function clearQualCountdown() {
        if (qualCountdownInterval !== null) {
          clearInterval(qualCountdownInterval);
          qualCountdownInterval = null;
        }
        qualCountdownEndAt = 0;
      }
      function startQualCountdown(pauseMs) {
        clearQualCountdown();
        const durationMs = (typeof pauseMs === 'number' && Number.isFinite(pauseMs) && pauseMs >= 0) ? pauseMs : DEFAULT_QUAL_PAUSE_MS;
        qualCountdownEndAt = Date.now() + durationMs;
        const qualNoteEl = $('qualNote');
        const updateText = () => {
          const remaining = Math.max(0, qualCountdownEndAt - Date.now());
          if (qualNoteEl) qualNoteEl.textContent = formatQualNoteText(remaining);
          if (remaining <= 0) clearQualCountdown();
        };
        updateText();
        if (durationMs > 0) {
          qualCountdownInterval = setInterval(updateText, 200);
        }
      }
      function resetRaceFeelState() {
        clearQualCountdown();
        wasMyCarWrongWay = false;
        lastWrongWayCueAt = 0;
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
          hudLapToast.classList.remove('visible', 'final', 'record', 'elimination', 'explosion');
          hudLapToast.textContent = '';
        }
        camTrauma = 0;
        camShakeOut.x = 0;
        camShakeOut.y = 0;
        offTrackVignetteAlpha = 0;
        lastStartLightsOn = 0;
        for (const k in lastCollisionSoundAt) delete lastCollisionSoundAt[k];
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
        const t = audioCtx.currentTime;
        if (!soundOn || !racing) {
          if (lastEngineGain === 0) return;
          if (typeof engineGain.gain.cancelScheduledValues === 'function') engineGain.gain.cancelScheduledValues(t);
          engineGain.gain.setTargetAtTime(0, t, 0.1);
          lastEngineGain = 0;
          lastEngineFreq = null;
          lastEngineFilterFreq = null;
          return;
        }
        const p = SOUND_PRESETS[soundPreset] || SOUND_PRESETS.f1, spd = Math.max(0, Number(speedKmh) || 0);
        const f = p.gears ? p.base + ((spd % 35) / 35) * 90 + (gas ? p.gasBoost : 0) : p.base + spd * p.speedCoeff + (gas ? p.gasBoost : 0);
        const filterFreq = p.filterBase + spd * p.filterCoeff;
        const targetGain = gas ? p.gainGas : p.gainIdle;
        if (lastEngineFreq === null || Math.abs(f - lastEngineFreq) >= 0.05) {
          if (typeof engineOscs[0].frequency.cancelScheduledValues === 'function') engineOscs[0].frequency.cancelScheduledValues(t);
          if (typeof engineOscs[1].frequency.cancelScheduledValues === 'function') engineOscs[1].frequency.cancelScheduledValues(t);
          if (typeof engineOscs[2].frequency.cancelScheduledValues === 'function') engineOscs[2].frequency.cancelScheduledValues(t);
          engineOscs[0].frequency.setTargetAtTime(f, t, 0.08);
          engineOscs[1].frequency.setTargetAtTime(f * 2, t, 0.08);
          engineOscs[2].frequency.setTargetAtTime(f * 0.5, t, 0.08);
          lastEngineFreq = f;
        }
        if (engineFilter && (lastEngineFilterFreq === null || Math.abs(filterFreq - lastEngineFilterFreq) >= 0.5)) {
          if (typeof engineFilter.frequency.cancelScheduledValues === 'function') engineFilter.frequency.cancelScheduledValues(t);
          engineFilter.frequency.setTargetAtTime(filterFreq, t, 0.08);
          lastEngineFilterFreq = filterFreq;
        }
        if (lastEngineGain === null || Math.abs(targetGain - lastEngineGain) >= 0.0005) {
          if (typeof engineGain.gain.cancelScheduledValues === 'function') engineGain.gain.cancelScheduledValues(t);
          engineGain.gain.setTargetAtTime(targetGain, t, 0.08);
          lastEngineGain = targetGain;
        }
      }
      function updateRainSound(weather, active) {
        if (!audioCtx || !rainGain) return;
        const wantRain = Boolean(soundOn && active && weather === 'rain');
        const target = wantRain ? 0.10 : 0;
        if (wantRain) {
          if (typeof rainStopTimer !== 'undefined' && rainStopTimer !== null) {
            clearTimeout(rainStopTimer);
            rainStopTimer = null;
          }
          if (!rainSrc && typeof audioCtx.createBufferSource === 'function') {
            const buf = typeof getSharedNoiseBuffer === 'function' ? getSharedNoiseBuffer() : null;
            if (buf) {
              const src = audioCtx.createBufferSource();
              src.buffer = buf;
              src.loop = true;
              src.connect(rainFilter || rainGain);
              src.start();
              rainSrc = src;
            }
          }
        } else if (rainSrc && (typeof rainStopTimer === 'undefined' || rainStopTimer === null) && typeof stopRainSource === 'function') {
          stopRainSource(false);
        }
        if (lastRainGain !== null && Math.abs(target - lastRainGain) < 0.0005) return;
        const t = audioCtx.currentTime;
        if (typeof rainGain.gain.cancelScheduledValues === 'function') rainGain.gain.cancelScheduledValues(t);
        rainGain.gain.setTargetAtTime(target, t, 0.3);
        lastRainGain = target;
      }
      let wheelModeCuePulseTimer = null;
      function triggerWheelModeCueHighlight() {
        if (typeof wheelModeCue === 'undefined' || !wheelModeCue || !wheelModeCue.classList) return;
        if (wheelModeCuePulseTimer) { clearTimeout(wheelModeCuePulseTimer); wheelModeCuePulseTimer = null; }
        wheelModeCue.classList.remove('cue-highlight');
        if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          return;
        }
        void wheelModeCue.offsetWidth;
        wheelModeCue.classList.add('cue-highlight');
        wheelModeCuePulseTimer = setTimeout(() => {
          wheelModeCuePulseTimer = null;
          if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.classList) {
            wheelModeCue.classList.remove('cue-highlight');
          }
        }, 700);
      }
      function closeRaceMenu(restoreFocus = false) {
        const hasOpenClass = typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('race-menu-open');
        if (!raceMenuOpen && (!raceMenuPopover || raceMenuPopover.hidden) && !hasOpenClass) return;
        const shouldRestoreFocus = Boolean(
          restoreFocus &&
          typeof screens !== 'undefined' && screens && screens.race &&
          screens.race.classList.contains('active') &&
          raceMenuBtn &&
          isElementFocusable(raceMenuBtn)
        );
        raceMenuOpen = false;
        if (raceMenuPopover) raceMenuPopover.hidden = true;
        if (raceMenuBtn) raceMenuBtn.setAttribute('aria-expanded', 'false');
        if (typeof screens !== 'undefined' && screens && screens.race && screens.race.classList) {
          screens.race.classList.remove('race-menu-open');
        }
        resetHudExitConfirm();
        if (typeof controlMode === 'string' && controlMode === 'one_thumb' && typeof screens !== 'undefined' && screens && screens.race && screens.race.classList && screens.race.classList.contains('active')) {
          triggerWheelModeCueHighlight();
        }
        if (shouldRestoreFocus) raceMenuBtn.focus();
      }
      function openRaceMenu(focusFirst = false) {
        raceMenuOpen = true;
        if (raceMenuPopover) raceMenuPopover.hidden = false;
        if (raceMenuBtn) raceMenuBtn.setAttribute('aria-expanded', 'true');
        if (typeof screens !== 'undefined' && screens && screens.race && screens.race.classList) {
          screens.race.classList.add('race-menu-open');
        }
        if (wheelModeCuePulseTimer) { clearTimeout(wheelModeCuePulseTimer); wheelModeCuePulseTimer = null; }
        if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.classList) {
          wheelModeCue.classList.remove('cue-highlight');
        }
        if (focusFirst && raceMenuPopover) {
          const firstBtn = Array.from(raceMenuPopover.querySelectorAll('button')).find((btn) => isElementFocusable(btn));
          if (firstBtn) firstBtn.focus();
        }
      }
      if (raceQuickMenu) {
        raceQuickMenu.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
        raceQuickMenu.addEventListener('focusout', (e) => {
          if (!raceMenuOpen) return;
          if (!(e.relatedTarget instanceof Node) || raceQuickMenu.contains(e.relatedTarget)) return;
          closeRaceMenu(false);
        });
      }
      if (raceMenuBtn) {
        raceMenuBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (raceMenuOpen) closeRaceMenu(false);
          else openRaceMenu(e.detail === 0);
          if (e.detail > 0) raceMenuBtn.blur();
        });
      }
      document.addEventListener('pointerdown', (e) => {
        if (!raceMenuOpen) return;
        if (raceQuickMenu && !raceQuickMenu.contains(e.target)) closeRaceMenu(false);
      });

      function applySoundPref(persist = false, { unlock = false, announce = false } = {}) {
        soundOn = Boolean(soundOn);
        if (soundToggleBtn) {
          const stateEl = soundToggleBtn.querySelector('.hud-toggle-state');
          if (stateEl) stateEl.textContent = soundOn ? ': ZAP' : ': VYP';
          soundToggleBtn.setAttribute('aria-pressed', String(soundOn));
        }
        document.querySelectorAll('.sound-toggle-input').forEach(cb => {
          cb.checked = soundOn;
        });
        if (!soundOn) {
          if (typeof cancelIdleAudioSuspend === 'function') cancelIdleAudioSuspend();
          if (typeof clearAudioGestureResume === 'function') clearAudioGestureResume();
          stopSoundPresetPreview();
          if (audioCtx) {
            if (engineGain) engineGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
            if (rainGain) rainGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
            if (typeof stopRainSource === 'function') stopRainSource(true);
            if (typeof resetAudioTargetCache === 'function') resetAudioTargetCache(0, 0);
            if (typeof audioCtx.suspend === 'function') {
              try {
                const p = audioCtx.suspend();
                if (p && typeof p.catch === 'function') p.catch(() => {});
              } catch {}
            }
          }
        } else if (unlock) {
          ensureAudio();
        } else if ((!audioCtx || audioCtx.state !== 'running') && typeof armAudioGestureResume === 'function') {
          armAudioGestureResume();
        }
        if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
        if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
        if (persist && typeof writeLocalPrefs === 'function') writeLocalPrefs();
        if (announce && typeof announceStatus === 'function') {
          announceStatus(soundOn ? 'Zvuk: ZAP' : 'Zvuk: VYP', 'polite', { repeat: true });
        }
      }
      if (audioUnlockPill) {
        audioUnlockPill.addEventListener('touchstart', (e) => {
          e.stopPropagation();
        }, { passive: true });
        audioUnlockPill.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          ensureAudio();
          syncAudioUnlockUI();
        });
        audioUnlockPill.addEventListener('click', (e) => {
          e.stopPropagation();
          ensureAudio();
          syncAudioUnlockUI();
        });
      }
      document.querySelectorAll('.sound-toggle-input').forEach(cb => cb.addEventListener('change', (e) => {
        soundOn = Boolean(e.target.checked);
        applySoundPref(true, { unlock: soundOn, announce: true });
      }));
      soundToggleBtn.addEventListener('click', () => {
        if (isRaceAudioLocked()) {
          applySoundPref(false, { unlock: true, announce: true });
          return;
        }
        soundOn = !soundOn;
        applySoundPref(true, { unlock: soundOn, announce: true });
      });
      applySoundPref(false);
      autoGasBtn.addEventListener('click', () => {
        const nextMode = cycleControlMode();
        ensureAudio();
        applyAutoGasPref(true);
        const modeLabel = CONTROL_MODE_LABELS[nextMode] || 'Manuální';
        const announcement = nextMode === 'one_thumb'
          ? `Plyn: ${modeLabel} — ${CONTROL_MODE_COPY.oneThumbGuidance}`
          : `Plyn: ${modeLabel}`;
        announceStatus(announcement, 'polite', { repeat: true });
      });
      if (steeringModeBtn) {
        steeringModeBtn.addEventListener('click', () => {
          steeringMode = steeringMode === 'buttons' ? 'wheel' : 'buttons';
          ensureAudio();
          applySteeringModePref(true, true);
        });
      }
      if (raceHelpBtn) {
        raceHelpBtn.addEventListener('click', () => {
          const willOpen = !raceHelpOpen;
          if (willOpen) {
            closeRaceMenu(false);
            openRaceHelpSheet(true);
            announceStatus('Nápověda ovládání otevřena', 'polite', { repeat: true });
          } else {
            closeRaceHelpSheet(false);
            announceStatus('Nápověda ovládání zavřena', 'polite', { repeat: true });
          }
        });
      }
      if (raceHelpCloseBtn) {
        raceHelpCloseBtn.addEventListener('click', () => {
          closeRaceHelpSheet(true);
          announceStatus('Nápověda ovládání zavřena', 'polite', { repeat: true });
        });
      }
      if (raceCountdownHintCloseBtn) {
        raceCountdownHintCloseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          raceCountdownHintDismissed = true;
          const hadFocus = document.activeElement === raceCountdownHintCloseBtn;
          if (raceCountdownHint) raceCountdownHint.hidden = true;
          if (hadFocus && raceMenuBtn && isElementFocusable(raceMenuBtn)) raceMenuBtn.focus();
          announceStatus('Tip ovládání zavřen', 'polite', { repeat: true });
        });
      }
      if (raceHelpSheet) {
        raceHelpSheet.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      }
      if (raceCountdownHint) {
        raceCountdownHint.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      }
      handLayoutBtn.addEventListener('click', (e) => {
        handLayout = handLayout === 'right' ? 'left' : 'right';
        ensureAudio();
        applyHandLayoutPref(true, true);
        if (e.detail > 0) handLayoutBtn.blur();
      });
      if (hapticsToggleBtn) {
        hapticsToggleBtn.addEventListener('click', (e) => {
          Haptics.cycleMode();
          if (typeof updatePersonalPrefsSummary === 'function') updatePersonalPrefsSummary();
          announceStatus(getHapticsCopy().fullLabel, 'polite', { repeat: true });
          if (e.detail > 0) hapticsToggleBtn.blur();
        });
      }

      let lastWelcomeReconnected = false;
      const trackDraftRecoveryBannerEl = $('trackDraftRecoveryBanner');
      const restoreTrackDraftBtnEl = $('restoreTrackDraftBtn');
      const dismissTrackDraftBtnEl = $('dismissTrackDraftBtn');

      function hideTrackDraftRecoveryBanner() {
        if (!trackDraftRecoveryBannerEl) return;
        const mutate = () => {
          trackDraftRecoveryBannerEl.hidden = true;
          trackDraftRecoveryBannerEl.style.display = 'none';
        };
        if (typeof applyFocusSafeState === 'function') {
          const activeLobbyTabBtn = () => (
            typeof lobbyTabButtons !== 'undefined' && Array.isArray(lobbyTabButtons)
              ? lobbyTabButtons.find((b) => b && b.classList && b.classList.contains('active')) || null
              : null
          );
          applyFocusSafeState(trackDraftRecoveryBannerEl, mutate, [
            activeLobbyTabBtn,
            () => (typeof $ === 'function' ? $('lobbyTitle') : null)
          ]);
        } else {
          mutate();
        }
      }

      function showTrackDraftRecoveryBanner(draft) {
        if (!trackDraftRecoveryBannerEl || !draft || !draft.track || !Array.isArray(draft.track.points) || draft.track.points.length < 6) return;
        const textEl = $('trackDraftRecoveryText');
        if (textEl) {
          const nameSuffix = draft.name ? ` („${draft.name}“)` : '';
          textEl.textContent = `Rozpracovaná trať${nameSuffix} z předchozí relace je připravena k obnovení.`;
        }
        trackDraftRecoveryBannerEl.hidden = false;
        trackDraftRecoveryBannerEl.style.display = 'flex';
      }

      function applyDraftFormFields(draft) {
        if (!draft) return;
        if (typeof draft.name === 'string' && draft.name && favTrackNameEl && !favTrackNameEl.value) {
          favTrackNameEl.value = draft.name.slice(0, 30);
        }
        if (typeof draft.isPublic === 'boolean' && favTrackPublicEl) {
          favTrackPublicEl.checked = draft.isPublic;
        }
      }

      function tryApplyOAuthReturnInLobby(opts = {}) {
        const draft = readOAuthReturnDraft();
        if (!draft || draft.tab !== 'tracks') {
          hideTrackDraftRecoveryBanner();
          return;
        }
        if (!appConfig.authEnabled || !(typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser)) return;
        if (myId === null || !isHost || !screens.lobby || !screens.lobby.classList.contains('active')) return;
        const reconnected = opts.reconnected !== undefined ? Boolean(opts.reconnected) : lastWelcomeReconnected;
        if (reconnected) {
          applyDraftFormFields(draft);
          clearOAuthReturnDraft();
          hideTrackDraftRecoveryBanner();
          cloudTracksLoadedAt = 0;
          activateLobbyTab('tracks');
          return;
        }
        if (draft.track && Array.isArray(draft.track.points) && draft.track.points.length >= 6) {
          showTrackDraftRecoveryBanner(draft);
        } else {
          applyDraftFormFields(draft);
          clearOAuthReturnDraft();
          hideTrackDraftRecoveryBanner();
          cloudTracksLoadedAt = 0;
          activateLobbyTab('tracks');
        }
      }

      if (restoreTrackDraftBtnEl) {
        restoreTrackDraftBtnEl.addEventListener('click', () => {
          const draft = readOAuthReturnDraft();
          hideTrackDraftRecoveryBanner();
          clearOAuthReturnDraft();
          if (!isHost || !draft || !draft.track || !Array.isArray(draft.track.points) || draft.track.points.length < 6) return;
          showBannerError(lobbyError, '');
          if (draft.track.biome && draft.track.biome !== lobbyState.biome) {
            sendMsg({ type: 'biome', biome: draft.track.biome });
          }
          const drawPayload = { type: 'draw', raw: draft.track.points };
          if (draft.track.mapSize) drawPayload.mapSize = draft.track.mapSize;
          sendMsg(drawPayload);
          applyDraftFormFields(draft);
          if (appConfig.authEnabled && (typeof boot !== 'undefined' && boot ? boot.getAuthUser() : authUser)) {
            cloudTracksLoadedAt = 0;
            activateLobbyTab('tracks');
          }
          showLobbyInfo('Rozpracovaná trať obnovena.');
        });
      }
      if (dismissTrackDraftBtnEl) {
        dismissTrackDraftBtnEl.addEventListener('click', () => {
          hideTrackDraftRecoveryBanner();
          clearOAuthReturnDraft();
        });
      }

      function resetHudExitConfirm(announce = false) {
        if (hudExitConfirm) hudExitConfirm.reset(announce);
      }
      function leaveMultiplayerSession() {
        releaseJoinPending();
        releaseStartRacePending();
        releaseTrackSavePending();
        Haptics.stop();
        intentionalLeave = true;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempts = 0;
        sendMsg({ type: 'leave' });
        clearSessionToken();
        lastWelcomeReconnected = false;
        hideTrackDraftRecoveryBanner();
        myId = null;
        isHost = false;
        if (typeof resetLateSpectatorState === 'function') resetLateSpectatorState();
        if (typeof resetSpectatorState === 'function') resetSpectatorState();
        lobbyState.biome = null;
        lobbyState.hostEditingTrack = false;
        raceMeta.biome = null;
        knownCars.clear();
        lastStateQual = null;
        serverState = null;
        renderCars.clear();
        updateEngineSound(0, false, false);
        updateRainSound('sunny', false);
        setReconnectStatusVisible(false);
        const sockToClose = ws;
        ws = null;
        if (sockToClose && (sockToClose.readyState === WebSocket.OPEN || sockToClose.readyState === WebSocket.CONNECTING)) {
          sockToClose.close(1000, 'Player left');
        }
        showBannerError(joinError, '');
        showScreen('join');
        if (typeof loadLobbyStatus === 'function') loadLobbyStatus();
      }
      function resetLobbyExitConfirm(announce = false) {
        if (lobbyExitConfirm) lobbyExitConfirm.reset(announce);
      }
      lobbyExitConfirm = createInlineConfirm({
        button: lobbyExitBtn,
        armedClass: 'confirming',
        armedText: 'Potvrdit?',
        getDefaultText: () => 'Odejít',
        getDefaultAriaLabel: () => 'Odejít z lobby',
        getArmedAriaLabel: () => 'Potvrdit odchod z lobby',
        getArmAnnouncement: () => 'Potvrď odchod z lobby dalším stiskem, nebo zruš klávesou Escape.',
        getCancelAnnouncement: () => 'Odchod z lobby zrušen.',
        onConfirm: () => { leaveMultiplayerSession(); }
      });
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
            leaveMultiplayerSession();
          }
        }
      });
      function isQualPauseFinishMode() {
        return finishScreenMode === 'qualPause' || Boolean(lobbyState && lobbyState.phase === 'qualPause');
      }
      function resetBackToLobbyConfirm(announce = false) {
        if (backToLobbyConfirm) backToLobbyConfirm.reset(announce);
      }
      backToLobbyConfirm = createInlineConfirm({
        button: backToLobbyBtn,
        armedClass: 'btn-confirm-danger',
        armedText: 'Potvrdit?',
        shouldConfirm: () => isQualPauseFinishMode(),
        canArm: () => isHost && isQualPauseFinishMode(),
        getDefaultText: () => (isQualPauseFinishMode() ? 'Zrušit závod' : 'Zpět do lobby'),
        getDefaultAriaLabel: () => (isQualPauseFinishMode() ? 'Zrušit závod' : 'Zpět do lobby'),
        getArmedAriaLabel: () => 'Potvrdit zrušení závodu',
        getArmAnnouncement: () => 'Potvrď zrušení závodu dalším stiskem, nebo zruš klávesou Escape.',
        getCancelAnnouncement: () => 'Zrušení závodu zrušeno.',
        onConfirm: () => { if (isHost) sendMsg({ type: 'toLobby' }); }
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
      let trackSavePendingResolve = null;
      let trackSavePendingTimer = null;
      const WS_ACTION_TIMEOUT_MS = 10000;
      const wsPendingActions = {
        join: { resolve: null, timer: null },
        startRace: { resolve: null, timer: null }
      };

      function isWsPending(key) {
        return Boolean(wsPendingActions[key] && wsPendingActions[key].resolve);
      }

      function releaseWsPending(key) {
        const slot = wsPendingActions[key];
        if (!slot) return false;
        if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
        const resolve = slot.resolve;
        slot.resolve = null;
        if (typeof resolve === 'function') {
          resolve();
          return true;
        }
        return false;
      }

      function releaseJoinPending() {
        return releaseWsPending('join');
      }

      function releaseStartRacePending() {
        return releaseWsPending('startRace');
      }

      function closeSocketSilently(sockToClose) {
        if (!sockToClose) return;
        if (ws === sockToClose) ws = null;
        if (sockToClose.readyState === undefined || sockToClose.readyState === WebSocket.OPEN || sockToClose.readyState === WebSocket.CONNECTING) {
          try { sockToClose.close(); } catch {}
        }
      }

      function runWsPendingAction(key, button, pendingLabel, actionFn, options = {}) {
        const slot = wsPendingActions[key];
        if (!slot || !button || isButtonBusy(button) || slot.resolve) return undefined;
        return runAsyncButtonAction(button, pendingLabel, () => new Promise((resolve) => {
          slot.resolve = resolve;
          clearTimeout(slot.timer);
          slot.timer = setTimeout(() => {
            slot.timer = null;
            if (!releaseWsPending(key)) return;
            if (typeof options.onTimeout === 'function') options.onTimeout();
          }, options.timeoutMs || WS_ACTION_TIMEOUT_MS);
          try {
            actionFn();
          } catch (err) {
            releaseWsPending(key);
            throw err;
          }
        }), options);
      }

      function releaseTrackSavePending() {
        if (trackSavePendingTimer) { clearTimeout(trackSavePendingTimer); trackSavePendingTimer = null; }
        pendingTrackSave = false;
        const resolve = trackSavePendingResolve;
        trackSavePendingResolve = null;
        if (typeof resolve === 'function') resolve();
      }

      function exitDrawEditorOnHostDemotion() {
        if (!screens.draw || !screens.draw.classList.contains('active')) return false;
        if (typeof saveDrawDraft === 'function' && Array.isArray(rawDrawPoints) && rawDrawPoints.length > 0) {
          saveDrawDraft();
        }
        releaseTrackSavePending();
        if (typeof cancelClearConfirm === 'function') cancelClearConfirm();
        isDrawingTrack = false;
        drawPointerId = null;
        pendingDraw = null;
        drawStrokePausedByPinch = false;
        if (typeof clearSinglePanState === 'function') clearSinglePanState();
        showBannerError(drawError, '');
        showScreen('lobby');
        if (typeof showLobbyInfo === 'function') {
          showLobbyInfo('Oprávnění hostitele převzal jiný hráč. Rozpracovaná trať zůstala uložená jako koncept.', 6000);
        }
        return true;
      }

      function canStartRace() {
        const list = lobbyState.players || [];
        return Boolean(isHost && list.length >= 1 && lobbyState.hasTrack && (list.length >= 2 || lobbyState.mode === 'time'));
      }

      function resetSessionToJoin(errorMsg) {
        releaseJoinPending();
        releaseStartRacePending();
        releaseTrackSavePending();
        clearQualCountdown();
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempts = 0;
        const oldWs = ws;
        ws = null;
        myId = null; isHost = false; prevIsHost = null; lastLobbyRole = null;
        if (typeof resetLateSpectatorState === 'function') resetLateSpectatorState();
        if (typeof resetSpectatorState === 'function') resetSpectatorState();
        lastWelcomeReconnected = false;
        lastHandledHandoffId = 0;
        hostHandoffBannerState = null;
        clearHostGraceCountdown();
        renderHostGraceBanners();
        renderHostHandoffBanners();
        hideTrackDraftRecoveryBanner();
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
      function formatWs1013Message(reason) {
        const text = String(reason || '').toLowerCase();
        if (text.includes('ip') || text.includes('too many')) {
          return 'Z tvé sítě nebo zařízení je otevřeno příliš mnoho spojení. Zavři nepotřebné záložky a zkus to znovu.';
        }
        return 'Server je momentálně plný spojení. Zkus to za chvíli znovu.';
      }
      function openSocket(isReconnect) {
        if (!isReconnect) intentionalLeave = false;
        const isJoinScreenReconnect = Boolean(isReconnect && sessionToken && screens && screens.join && screens.join.classList.contains('active'));
        const canGuardJoinReconnect = Boolean(
          isJoinScreenReconnect
          && typeof runWsPendingAction === 'function'
          && typeof joinBtn !== 'undefined'
          && joinBtn
        );
        if (canGuardJoinReconnect && ((typeof isButtonBusy === 'function' && isButtonBusy(joinBtn)) || (typeof isWsPending === 'function' && isWsPending('join')))) {
          return;
        }
        if (isJoinScreenReconnect) {
          if (typeof joinError !== 'undefined' && typeof showBannerError === 'function') showBannerError(joinError, '');
          setReconnectStatusVisible(true);
        }
        const startSocket = () => {
          const url = (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host;
          const sock = new WebSocket(url);
          ws = sock;
          sock.addEventListener('open', () => {
            if (ws !== sock) { try { sock.close(); } catch {} return; }
            reconnectAttempts = 0;
            if (!isReconnect) setReconnectStatusVisible(false);
            if (isReconnect && sessionToken) {
              sock.send(JSON.stringify({ type: 'reconnect', sessionToken }));
            } else {
              const rawName = (playerNameInput.value || '').trim().slice(0, 20) || 'Hráč';
              const joinPayload = { type: 'join', name: rawName };
              if (hasExplicitCarModel && myCarModel && CAR_MODEL_BY_ID[myCarModel]) {
                joinPayload.carModel = myCarModel;
              }
              sock.send(JSON.stringify(joinPayload));
            }
            syncClientLoops();
          });
          sock.addEventListener('message', (ev) => {
            if (ws !== sock) return;
            try { handleServerMessage(JSON.parse(ev.data)); } catch {}
          });
          sock.addEventListener('close', (ev) => {
            if (ws !== sock || intentionalLeave) return;
            releaseJoinPending();
            releaseStartRacePending();
            if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
            if (typeof failPendingCloudTrackLoad === 'function') {
              failPendingCloudTrackLoad('Spojení se serverem bylo přerušeno. Zkus trať načíst znovu.');
            }
            clearQualCountdown();
            syncClientLoops();
            const canReconnect = isInSessionScreen() && Boolean(sessionToken);
            if (canReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
              reconnectAttempts++;
              setReconnectStatusVisible(true);
              clearTimeout(reconnectTimer);
              const delayMs = Math.min(5000, Math.round(600 * Math.pow(1.5, reconnectAttempts - 1)));
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                if (sessionToken && isInSessionScreen()) openSocket(true);
              }, delayMs);
            } else if (myId !== null || sessionToken) {
              resetSessionToJoin('Spojení se serverem bylo ukončeno.');
            } else if (ev && ev.code === 1013 && screens.join && screens.join.classList.contains('active')) {
              showBannerError(joinError, formatWs1013Message(ev.reason), {
                actionLabel: 'Zkusit znovu',
                onAction: () => { connectAndJoin(); }
              });
              if (typeof loadLobbyStatus === 'function') loadLobbyStatus();
            }
          });
          sock.addEventListener('error', () => {
            if (ws !== sock) return;
            releaseJoinPending();
            releaseStartRacePending();
            if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
            if (typeof failPendingCloudTrackLoad === 'function') {
              failPendingCloudTrackLoad('Spojení se serverem selhalo. Zkus trať načíst znovu.');
            }
            if (screens.join.classList.contains('active')) {
              setReconnectStatusVisible(false);
              showBannerError(joinError, 'Nepodařilo se připojit k serveru.', {
                actionLabel: 'Zkusit znovu',
                onAction: () => { connectAndJoin(); }
              });
            }
          });
        };
        if (canGuardJoinReconnect) {
          runWsPendingAction('join', joinBtn, 'Obnovuji spojení…', startSocket, {
            onTimeout: () => {
              if (typeof closeSocketSilently === 'function') closeSocketSilently(ws);
              else if (ws) { const hungWs = ws; ws = null; try { hungWs.close(); } catch {} }
              setReconnectStatusVisible(false);
              showBannerError(joinError, 'Obnovení spojení vypršelo. Zkus to znovu nebo se připoj jako nový hráč.', {
                actionLabel: 'Zkusit znovu',
                onAction: () => {
                  if (sessionToken) openSocket(true);
                  else connectAndJoin();
                }
              });
            }
          });
        } else {
          startSocket();
        }
      }
      function recoverConnectionIfNeeded() {
        if (!sessionToken) return;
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
        if (isButtonBusy(joinBtn) || isWsPending('join')) return;
        runWsPendingAction('join', joinBtn, 'Připojuji…', () => {
          showBannerError(joinError, '');
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
          reconnectAttempts = 0;
          clearSessionToken();
          closeSocketSilently(ws);
          saveProfilePrefs();
          openSocket(false);
        }, {
          onTimeout: () => {
            closeSocketSilently(ws);
            setReconnectStatusVisible(false);
            showBannerError(joinError, 'Připojení k serveru vypršelo. Zkus to znovu.', {
              actionLabel: 'Zkusit znovu',
              onAction: () => { connectAndJoin(); }
            });
          }
        });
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

      function spawnExplosionBurst(x, y) {
        if (prefersReducedMotion) return;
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
        if (prefersReducedMotion) return;
        for (let k = 0; k < 10; k++) {
          const a = Math.random() * TAU, sp = 60 + Math.random() * 120;
          spawnParticle(x, y, Math.cos(a) * sp, Math.sin(a) * sp, 2.2 + Math.random() * 2, 0.95, '254,240,138', 0.25, -4);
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
          isBot: Boolean(meta.isBot),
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
          liveGap: entry.length > 10 ? entry[10] : 0,
          offSecondsLap: entry.length > 11 ? entry[11] : 0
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
          if (typeof releaseJoinPending === 'function') releaseJoinPending();
          if (typeof releaseStartRacePending === 'function') releaseStartRacePending();
          if (typeof resetLateSpectatorState === 'function') resetLateSpectatorState();
          if (typeof resetSpectatorState === 'function') resetSpectatorState();
          if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
          myId = msg.id; myColor = msg.color || '#e11d2e';
          lastWelcomeReconnected = Boolean(msg.reconnected);
          if (typeof detectAndApplyHostRoleChange === 'function') {
            detectAndApplyHostRoleChange(Boolean(msg.isHost), msg.hostHandoff || null, { reconnected: lastWelcomeReconnected });
          } else {
            isHost = Boolean(msg.isHost);
          }
          if (msg.carModel) myCarModel = msg.carModel;
          if (msg.sessionToken) saveSessionToken(msg.sessionToken);
          setReconnectStatusVisible(false);
          updateLobbyUI();
          if (screens.join.classList.contains('active') || screens.race.classList.contains('active') || screens.finish.classList.contains('active')) {
            serverState = null;
            updateEngineSound(0, false, false);
            updateRainSound('sunny', false);
            showScreen('lobby');
          } else if (screens.draw.classList.contains('active')) {
            if (!isHost) {
              if (typeof exitDrawEditorOnHostDemotion === 'function') exitDrawEditorOnHostDemotion();
            } else {
              restoreDrawDraftIfNeeded();
              if (typeof refreshDrawValidationAndUI === 'function') refreshDrawValidationAndUI();
              else renderDrawCanvas();
            }
          }
          tryApplyOAuthReturnInLobby({ reconnected: lastWelcomeReconnected });
        } else if (msg.type === 'spectatorWelcome') {
          if (typeof releaseJoinPending === 'function') releaseJoinPending();
          if (typeof releaseStartRacePending === 'function') releaseStartRacePending();
          myId = null;
          isHost = false;
          lateSpectator.active = true;
          lateSpectator.queued = Boolean(msg.queued);
          lateSpectator.queuePosition = Number.isFinite(msg.queuePosition) ? msg.queuePosition : null;
          lateSpectator.roomFull = Boolean(msg.roomFull || !msg.queued);
          if (msg.sessionToken) saveSessionToken(msg.sessionToken);
          setReconnectStatusVisible(false);
          showBannerError(joinError, '');
          if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
          if ((msg.phase === 'countdown' || msg.phase === 'race') && !screens.race.classList.contains('active')) {
            finishScreenMode = null;
            showScreen('race');
            if (typeof syncSpectatorMode === 'function') syncSpectatorMode(serverState);
          }
          syncClientLoops();
        } else if (msg.type === 'spectatorStatus') {
          if (!lateSpectator.active) return;
          lateSpectator.queued = Boolean(msg.queued);
          lateSpectator.queuePosition = Number.isFinite(msg.queuePosition) ? msg.queuePosition : null;
          lateSpectator.roomFull = Boolean(msg.roomFull || !msg.queued);
          if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
          if (msg.phase === 'lobby' && lateSpectator.roomFull && myId === null) {
            resetSessionToJoin('Lobby je plná (maximálně 8 hráčů).');
            if (typeof loadLobbyStatus === 'function') loadLobbyStatus();
          }
        } else if (msg.type === 'error') {
          if (typeof releaseJoinPending === 'function') releaseJoinPending();
          if (typeof releaseStartRacePending === 'function') releaseStartRacePending();
          if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
          const isExpired = msg.code === 'session_expired' || /relace vypršela|session expired/i.test(String(msg.message || ''));
          if (isExpired) {
            const savedDraft = readOAuthReturnDraft();
            const hasSavedTrack = Boolean(savedDraft && savedDraft.track && Array.isArray(savedDraft.track.points) && savedDraft.track.points.length >= 6);
            const expiredMsg = hasSavedTrack
              ? 'Relace vypršela. Připoj se znovu — rozpracovaná trať zůstala uložená pro obnovení.'
              : (msg.message || 'Relace vypršela. Připoj se znovu.');
            resetSessionToJoin(expiredMsg);
            return;
          }
          if (myId === null && typeof setReconnectStatusVisible === 'function') setReconnectStatusVisible(false);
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
          if (typeof ensureCarSpritesLoaded === 'function') ensureCarSpritesLoaded();
          clearSkidMarks();
          resetRaceFeelState();
          if (trackData) ensureTrackBaked(trackData, raceMeta.weather, raceMeta.biome, false);
        } else if (msg.type === 'lobby') {
          if (msg.phase && msg.phase !== 'lobby' && typeof releaseStartRacePending === 'function') releaseStartRacePending();
          const prevWeather = lobbyState.weather, prevBiome = lobbyState.biome, prevW = WORLD_W, prevH = WORLD_H;
          const prevActiveTrackId = lobbyState.activeTrack && lobbyState.activeTrack.id ? String(lobbyState.activeTrack.id) : '';
          lobbyState = msg;
          if (!lobbyState.weather) lobbyState.weather = 'sunny';
          if (!lobbyState.biome) lobbyState.biome = 'europe';
          if (lobbyState.activePreset) lastLoadedPersonalTrack = null;
          const nextActiveTrackId = lobbyState.activeTrack && lobbyState.activeTrack.id ? String(lobbyState.activeTrack.id) : '';
          if (prevActiveTrackId !== nextActiveTrackId && (cloudMyTracks.length > 0 || cloudPublicTracks.length > 0)) {
            renderCloudTracksState();
          } else if (typeof syncSaveTrackModeUI === 'function') {
            syncSaveTrackModeUI(false);
          }
          for (const p of (msg.players || [])) raceMeta.players.set(p.id, p);
          if (msg.worldW && msg.worldH && (msg.worldW !== prevW || msg.worldH !== prevH)) {
            WORLD_W = msg.worldW; WORLD_H = msg.worldH;
            drawCursor = { x: Math.round(WORLD_W * 0.5), y: Math.round(WORLD_H * 0.5) };
            if (typeof clampDrawCursor === 'function') clampDrawCursor();
            if (!msg.hasTrack) {
              if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
              trackData = null; trackDataMapSize = null; bakedWorldCanvas = null; bakedWorldKey = null; bakedWorldDirty = false; bakedTrackCurv = null; bakedKerbIndices = null; bakedTrackCurvSource = null;
              rawDrawPoints = []; drawStrokeState = 'empty'; drawSegmentStartCount = 0; drawUndoStack = []; drawBackdropSuppressed = false; cancelClearConfirm(); setDrawInteractionMode('draw'); resetDrawZoom(false);
              if (typeof setActivePreset === 'function') setActivePreset(null);
              clearDrawDraft(); clearSkidMarks(); drawTrackPreview(lobbyTrackCanvas, null);
            } else if (trackData) {
              if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
              trackDataMapSize = lobbyState.mapSize || 'standard';
              bakedWorldCanvas = null; bakedWorldKey = null; bakedWorldDirty = false; bakedTrackCurv = null; bakedKerbIndices = null; bakedTrackCurvSource = null;
              drawTrackPreview(lobbyTrackCanvas, trackData);
              renderMinimap();
            }
            if (typeof updateDrawKeyboardStatus === 'function') {
              updateDrawKeyboardStatus(`Svět změněn na ${WORLD_W} × ${WORLD_H}`);
            }
            if (screens.draw.classList.contains('active')) { resizeDrawCanvas(); refreshDrawValidationAndUI(); }
          }
          $('drawDimsLabel').textContent = `Mapa: ${MAP_NAMES[lobbyState.mapSize] || (WORLD_W > 1800 ? MAP_NAMES.large : MAP_NAMES.standard)}`;
          const me = (msg.players || []).find(p => p.id === myId);
          if (me) {
            if (typeof detectAndApplyHostRoleChange === 'function') {
              detectAndApplyHostRoleChange(Boolean(me.isHost), msg.hostHandoff || null, { reconnected: false });
            } else {
              isHost = Boolean(me.isHost);
            }
            if (me.carModel) myCarModel = me.carModel;
            if (me.color) myColor = me.color;
          }
          if (msg.phase === 'countdown' || msg.phase === 'race') {
            if (typeof hostHandoffBannerState !== 'undefined') hostHandoffBannerState = null;
            if (typeof renderHostHandoffBanners === 'function') renderHostHandoffBanners();
          }
          if ((prevWeather !== lobbyState.weather || prevBiome !== lobbyState.biome) && trackData) {
            if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
            bakedWorldCanvas = null; bakedWorldKey = null; bakedWorldDirty = false;
            drawTrackPreview(lobbyTrackCanvas, trackData);
          }
          if (msg.phase === 'qualPause') {
            finishScreenMode = 'qualPause';
          } else if (msg.phase === 'finish') {
            finishScreenMode = 'finish';
            if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
          } else {
            finishScreenMode = null;
            if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
          }
          updateLobbyUI();
          if (!isHost && screens.draw && screens.draw.classList.contains('active')) {
            if (typeof exitDrawEditorOnHostDemotion === 'function') exitDrawEditorOnHostDemotion();
          }
          if (msg.phase === 'lobby') {
            if (typeof lateSpectator !== 'undefined' && lateSpectator && lateSpectator.active && myId === null) {
              if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
              return;
            }
            if (typeof clearQualCountdown === 'function') clearQualCountdown();
            serverState = null;
            if (typeof resetSpectatorState === 'function') resetSpectatorState();
            if (typeof resetLeaderboard === 'function') resetLeaderboard();
            if (screens.race.classList.contains('active') || screens.finish.classList.contains('active')) {
              updateEngineSound(0, false, false);
              updateRainSound('sunny', false);
              showScreen('lobby');
            }
          }
          syncClientLoops();
        } else if (msg.type === 'track') {
          trackData = decodeTrackPayload(msg); trackDataMapSize = lobbyState.mapSize || 'standard'; lobbyState.hasTrack = true;
          drawBackdropSuppressed = false;
          showBannerError(drawError, '');
          clearSkidMarks();
          if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
          bakedWorldCanvas = null; bakedWorldKey = null; bakedWorldDirty = false; bakedTrackCurv = null; bakedKerbIndices = null; bakedTrackCurvSource = null;
          if (screens.race && screens.race.classList.contains('active')) {
            const activeWeather = raceMeta.weather || lobbyState.weather || 'sunny';
            const activeBiome = raceMeta.biome || lobbyState.biome || 'europe';
            if (typeof ensureCarSpritesLoaded === 'function') ensureCarSpritesLoaded();
            ensureBiomeAssetsLoaded(activeBiome);
            ensureTrackBaked(trackData, activeWeather, activeBiome, false);
          }
          drawTrackPreview(lobbyTrackCanvas, trackData);
          renderMinimap();
          updateLobbyUI();
          if (typeof settlePendingCloudTrackLoad === 'function') settlePendingCloudTrackLoad(true);
          if (pendingTrackSave) {
            if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
            else pendingTrackSave = false;
            rawDrawPoints = [];
            drawStrokeState = 'empty';
            drawSegmentStartCount = 0;
            if (typeof setActivePreset === 'function') setActivePreset(null);
            clearDrawDraft();
            if (screens.draw.classList.contains('active')) showScreen('lobby', openDrawBtn);
          } else if (screens.draw.classList.contains('active')) {
            if (msg.reconnected || rawDrawPoints.length > 0 || isDrawingTrack || drawStrokeState === 'open') {
              renderDrawCanvas();
            } else {
              showScreen('lobby', openDrawBtn);
            }
          }
        } else if (msg.type === 'trackError') {
          if (typeof releaseJoinPending === 'function') releaseJoinPending();
          if (typeof releaseStartRacePending === 'function') releaseStartRacePending();
          if (typeof releaseTrackSavePending === 'function') releaseTrackSavePending();
          else pendingTrackSave = false;
          const errText = Array.isArray(msg.errors) ? msg.errors.join(' ') : 'Neplatná trať.';
          const handledByCloudLoad = typeof settlePendingCloudTrackLoad === 'function' && settlePendingCloudTrackLoad(false, errText);
          if (!handledByCloudLoad) {
            const errTarget = screens.draw.classList.contains('active') ? drawError : lobbyError;
            showBannerError(errTarget, errText);
          }
        } else if (msg.type === 'lobbyInfo') {
          if (msg.message) showLobbyInfo(msg.message);
        } else if (msg.type === 'state') {
          if (msg.phase && msg.phase !== 'lobby' && typeof releaseStartRacePending === 'function') releaseStartRacePending();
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
          const isRacePhase = msg.phase === 'countdown' || msg.phase === 'race';
          if (isRacePhase) {
            ensureBiomeAssetsLoaded(activeBiome);
            if (typeof ensureCarSpritesLoaded === 'function') ensureCarSpritesLoaded();
          }
          const isPhaseTransition = (msg.phase === 'countdown' && prevPhase !== 'countdown') || curQual !== prevQual || msg.phase === 'lobby';
          if ((msg.phase === 'countdown' && prevPhase !== 'countdown') || curQual !== prevQual || msg.phase === 'lobby') {
            playedExplodedIds.clear();
            if (typeof playedEliminatedIds !== 'undefined') playedEliminatedIds.clear();
            clearSkidMarks();
            if (typeof resetSpectatorState === 'function') resetSpectatorState();
            if (typeof resetLeaderboard === 'function') resetLeaderboard();
          }
          if (trackData && isRacePhase) ensureTrackBaked(trackData, activeWeather, activeBiome, isPhaseTransition);

          if ((prevPhase === 'countdown' || prevPhase === 'race') && msg.phase !== 'countdown' && msg.phase !== 'race') {
            clearDrivingInputs();
          }
          if ((msg.phase === 'countdown' || msg.phase === 'race') && !screens.race.classList.contains('active')) {
            finishScreenMode = null;
            if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
            if (typeof clearQualCountdown === 'function') clearQualCountdown();
            renderCars.clear(); particleCount = 0; clearSkidMarks(); wasMyCarOff = false; wasMyCarSlip = false; wasMyCarKerb = false; wasMyCarWrongWay = false; lastWrongWayCueAt = 0; showScreen('race');
            if (trackData && trackData.center && trackData.center.length >= 2) {
              const pPrev = trackData.center[trackData.center.length - 1], pNext = trackData.center[1];
              steeringHeading = Math.atan2(pNext.y - pPrev.y, pNext.x - pPrev.x);
              updateWheelVisual();
            }
          }
          if (typeof syncSteeringOnboardingCue === 'function') syncSteeringOnboardingCue();
          if (prevPhase === 'countdown' && msg.phase === 'race') { goBannerUntil = performance.now() + 900; playTone(880, 0.4, 'sine', 0.2, 0); if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('startGo'); }

          pushSnapshot(cars, prevPhase !== null && prevPhase !== msg.phase);
          if (isPhaseTransition) resetRaceFeelState();
          if (prevPhase === null && myId !== null) {
            const mySc = cars.find(c => c.id === myId);
            if (mySc) { steeringHeading = mySc.heading; updateWheelVisual(); }
          }

          if (myId !== null) {
            const myLapCar = cars.find(c => c.id === myId);
            if (myLapCar) processLapFeedback(myLapCar, serverState.lapsTarget, msg.phase);
          }

          if (msg.phase === 'race') {
            const nowMs = performance.now();
            const explosionEventsById = new Map();
            if (Array.isArray(msg.exp)) {
              for (let i = 0; i < msg.exp.length; i++) {
                const ev = msg.exp[i];
                if (Array.isArray(ev) && ev.length >= 2) {
                  explosionEventsById.set(ev[0], { explodedId: ev[0], survivorId: ev[1], reason: ev[2] || 'off_track_collision' });
                } else if (ev && typeof ev === 'object' && ev.explodedId !== undefined) {
                  explosionEventsById.set(ev.explodedId, { explodedId: ev.explodedId, survivorId: ev.survivorId, reason: ev.reason || 'off_track_collision' });
                }
              }
            }
            const newlyExploded = [];
            const newlyEliminated = [];
            for (let i = 0; i < cars.length; i++) {
              const sc = cars[i];
              if (sc.exploded && !playedExplodedIds.has(sc.id)) {
                playedExplodedIds.add(sc.id);
                newlyExploded.push(sc);
                playExplosionSound();
                spawnExplosionBurst(sc.x, sc.y);
                if (sc.id === myId) { if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('explosion'); addCameraTrauma(EXPLOSION_TRAUMA); }
              }
              if (sc.eliminated && !playedEliminatedIds.has(sc.id)) {
                playedEliminatedIds.add(sc.id);
                newlyEliminated.push(sc);
              }
            }
            if (newlyExploded.length > 0) {
              const expToastText = formatExplosionToast(newlyExploded, explosionEventsById, myId, cars);
              if (expToastText) showLapToast(expToastText, 'explosion');
              lastHudUpdate = 0;
            }
            if (newlyEliminated.length > 0) {
              playEliminationSound();
              const myEliminated = newlyEliminated.some(sc => sc.id === myId);
              if (myEliminated) {
                if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('elimination');
                addCameraTrauma(ELIMINATION_TRAUMA);
              }
              const elimNames = newlyEliminated.map(sc => sc.name || `#${sc.id}`);
              const toastText = myEliminated
                ? (elimNames.length > 1 ? `VYŘAZEN! Vypadli: ${elimNames.join(', ')}` : 'VYŘAZEN Z KOLA!')
                : (elimNames.length > 1 ? `VYŘAZENI: ${elimNames.join(', ')}` : `VYŘAZEN: ${elimNames[0]}`);
              if (!myEliminated) {
                showLapToast(toastText, 'elimination');
              }
              lastHudUpdate = 0;
            }
            if (Array.isArray(msg.col)) {
              for (let i = 0; i < msg.col.length; i++) {
                const ev = msg.col[i];
                if (!Array.isArray(ev) || ev.length < 4) continue;
                const idA = ev[0], idB = ev[1], cx = ev[2], cy = ev[3];
                if (!Number.isFinite(idA) || !Number.isFinite(idB) || !Number.isFinite(cx) || !Number.isFinite(cy)) continue;
                const key = Math.min(idA, idB) + '-' + Math.max(idA, idB);
                if (!lastCollisionSoundAt[key] || nowMs - lastCollisionSoundAt[key] > 500) {
                  lastCollisionSoundAt[key] = nowMs;
                  playCollisionSound();
                  spawnSparkBurst(cx, cy);
                  if (idA === myId || idB === myId) { if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('collision'); addCameraTrauma(COLLISION_TRAUMA); }
                }
              }
            }
          }
          if (typeof syncSpectatorMode === 'function') syncSpectatorMode(serverState);
          if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();
          updateHUD();
          syncClientLoops();
        } else if (msg.type === 'qualFinish') {
          finishScreenMode = 'qualPause';
          if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
          updateEngineSound(0, false, false); updateRainSound('sunny', false);
          finishMode = 'qual';
          $('finishTitle').textContent = 'F1 Driving — Kvalifikace, startovní rošt';
          const qualNoteEl = $('qualNote');
          if (qualNoteEl) {
            qualNoteEl.style.display = 'block';
            if (typeof formatQualNoteText === 'function') qualNoteEl.textContent = formatQualNoteText(msg.pauseMs);
          }
          updateLobbyUI();
          renderResultsList(msg.results || [], true);
          serverState = null;
          showScreen('finish');
          if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
          if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
          if (typeof syncDocumentTitle === 'function') syncDocumentTitle();
          if (typeof startQualCountdown === 'function') startQualCountdown(msg.pauseMs);
          syncClientLoops();
        } else if (msg.type === 'finish') {
          finishScreenMode = 'finish';
          if (typeof resetBackToLobbyConfirm === 'function') resetBackToLobbyConfirm();
          if (typeof clearQualCountdown === 'function') clearQualCountdown();
          finishMode = 'race';
          $('finishTitle').textContent = 'F1 Driving — Výsledky závodu';
          $('qualNote').style.display = 'none';
          updateEngineSound(0, false, false); updateRainSound('sunny', false);
          if (!msg.reconnected) {
            if (!msg.spectating) {
              [[523, 0.25, 0], [659, 0.25, 0.15], [784, 0.3, 0.3], [1046, 0.5, 0.45]].forEach(([f, d, dl]) => playTone(f, d, 'sine', 0.18, dl));
            }
          }
          updateLobbyUI();
          renderResultsList(msg.results || [], false);
          serverState = null;
          showScreen('finish');
          if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
          if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
          if (typeof syncDocumentTitle === 'function') syncDocumentTitle();
          if (typeof triggerTactileFeedback === 'function') triggerTactileFeedback('finish', { reconnected: Boolean(msg.reconnected) });
          syncClientLoops();
        }
      }

      let lastScrolledCarModel = null;
      let carGridNeedsInitialScroll = true;
      let carGridScrollBound = false;

      function syncCarGridScrollIndicators() {
        const grid = $('carModelGrid');
        const wrap = $('carModelGridWrap');
        if (!grid || !wrap) return;
        const maxScroll = Math.max(0, grid.scrollWidth - grid.clientWidth);
        const hasOverflow = grid.clientWidth > 0 && maxScroll > 2;
        const canScrollLeft = hasOverflow && grid.scrollLeft > 2;
        const canScrollRight = hasOverflow && grid.scrollLeft < maxScroll - 2;
        wrap.classList.toggle('has-overflow', hasOverflow);
        wrap.classList.toggle('can-scroll-left', canScrollLeft);
        wrap.classList.toggle('can-scroll-right', canScrollRight);
        const thumb = $('carModelScrollThumb');
        if (thumb && hasOverflow) {
          const visibleRatio = Math.max(0.18, Math.min(1, grid.clientWidth / grid.scrollWidth));
          const progress = Math.max(0, Math.min(1, grid.scrollLeft / maxScroll));
          thumb.style.width = `${(visibleRatio * 100).toFixed(2)}%`;
          thumb.style.transform = `translateX(${(progress * ((1 / visibleRatio) - 1) * 100).toFixed(2)}%)`;
        }
      }

      function renderCarModelGrid() {
        const grid = $('carModelGrid');
        if (!grid) return;
        if (!carGridScrollBound) {
          grid.addEventListener('scroll', syncCarGridScrollIndicators, { passive: true });
          carGridScrollBound = true;
        }
        if (grid.childElementCount !== CAR_MODELS.length) {
          grid.replaceChildren();
          for (const m of CAR_MODELS) {
            const btn = mkEl('button', 'car-card');
            btn.type = 'button';
            btn.dataset.carModel = m.id;
            const dot = mkEl('i', 'car-card-color-dot');
            dot.setAttribute('aria-hidden', 'true');
            const img = document.createElement('img');
            img.src = `/assets/cars/${m.id}.webp`;
            img.alt = '';
            img.loading = 'lazy';
            img.decoding = 'async';
            btn.append(dot, img, mkEl('span', '', m.name));
            btn.addEventListener('click', () => {
              myCarModel = m.id;
              hasExplicitCarModel = true;
              renderCarModelGrid();
              sendMsg({ type: 'carModel', carModel: m.id });
              saveProfilePrefs();
            });
            grid.appendChild(btn);
          }
        }
        let selectedBtn = null;
        for (const btn of grid.children) {
          const isSelected = btn.dataset.carModel === myCarModel;
          setPressedState(btn, isSelected);
          if (isSelected) selectedBtn = btn;
          const dot = btn.querySelector('.car-card-color-dot');
          if (dot) dot.style.backgroundColor = isSelected ? myColor : '';
        }
        const shouldAlign = carGridNeedsInitialScroll || lastScrolledCarModel !== myCarModel;
        if (shouldAlign && selectedBtn && grid.clientWidth > 0) {
          if (grid.scrollWidth > grid.clientWidth + 2 && typeof selectedBtn.scrollIntoView === 'function') {
            const lobbyScrollBody = $('lobbyScrollBody');
            const prevScrollTop = lobbyScrollBody ? lobbyScrollBody.scrollTop : 0;
            selectedBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
            if (lobbyScrollBody && lobbyScrollBody.scrollTop !== prevScrollTop) {
              lobbyScrollBody.scrollTop = prevScrollTop;
            }
          }
          lastScrolledCarModel = myCarModel;
          carGridNeedsInitialScroll = false;
        }
        syncCarGridScrollIndicators();
      }

      function formatCzechCount(count, one, few, many) {
        const n = Number.isFinite(Number(count)) ? Number(count) : 0;
        const abs = Math.abs(n);
        const word = abs === 1 ? one : (Number.isInteger(abs) && abs >= 2 && abs <= 4 ? few : many);
        return `${n} ${word}`;
      }

      function updateLobbyUI() {
        const list = lobbyState.players || [];
        const humanCount = list.filter(p => !p.isBot).length;
        const maxBotsAllowed = Math.max(0, 8 - humanCount);
        const currentBotCount = typeof lobbyState.botCount === 'number' ? lobbyState.botCount : list.filter(p => p.isBot).length;
        const isSingleCar = list.length === 1;

        const hostReconnecting = lobbyState.hostReconnecting || null;
        playerCountLabel.textContent = String(list.length);
        playersList.replaceChildren();
        for (const p of list) {
          const item = mkEl('li', p.disconnected ? 'player-item player-disconnected' : 'player-item');
          const dot = mkColorDot('color-dot', p.color);
          const meta = mkEl('div', 'player-meta');
          const modelName = (CAR_MODEL_BY_ID[p.carModel] || CAR_MODELS[0]).name;
          const isReconnectingHost = Boolean(p.isHost && p.disconnected && hostReconnecting && hostReconnecting.hostId === p.id);
          const modelText = isReconnectingHost
            ? `${modelName} · připojuje se (${getHostGraceRemainingSec()} s)`
            : (p.disconnected ? `${modelName} · odpojen` : modelName);
          const modelEl = mkEl('span', 'player-model', modelText);
          if (isReconnectingHost) {
            modelEl.dataset.hostReconnecting = 'true';
            modelEl.dataset.modelName = modelName;
          }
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
          mkEl('span', 'pill', typeof formatCzechCount === 'function' ? formatCzechCount(currentBotCount, 'bot', 'boti', 'botů') : `${currentBotCount} botů`)
        ];
        if (currentBotCount > 0) {
          summaryPillEls.push(mkEl('span', 'pill', `AI: ${BOT_DIFF_NAMES[lobbyState.botDifficulty] || 'Střední'}`));
        }
        if (lobbyState.qualifying && list.length >= 2) {
          summaryPillEls.push(mkEl('span', 'pill', 'Kvalifikace (1 kolo)'));
        }
        pills.replaceChildren(...summaryPillEls);

        document.querySelectorAll('.host-only').forEach(el => {
          if (!el.classList.contains('tab-pane') && !el.classList.contains('tab-btn')) {
            el.style.display = isHost ? ((el.classList.contains('lobby-tabs') || el.classList.contains('lobby-preset-row')) ? 'grid' : 'block') : 'none';
          }
        });
        document.querySelectorAll('.guest-only').forEach(el => {
          if (!el.classList.contains('tab-pane') && !el.classList.contains('tab-btn')) {
            el.style.display = isHost ? 'none' : 'block';
          }
        });
        const focusWasOnGuestTab = document.activeElement === $('tabBtnGuestSetup');
        const focusWasOnHostOnlyTab = document.activeElement === $('tabBtnSettings') || document.activeElement === $('tabBtnTracks');
        syncCarModelSectionPlacement(isHost);
        syncLobbyTabSemantics(isHost);
        const activeTab = getActiveLobbyTabName();
        const roleKey = isHost ? 'host' : 'guest';
        const roleChanged = lastLobbyRole !== roleKey;
        if (!isHost) {
          if (roleChanged || (activeTab !== 'guestSetup' && activeTab !== 'race')) {
            activateLobbyTab('guestSetup', focusWasOnHostOnlyTab);
          }
        } else if (roleChanged || activeTab === 'guestSetup') {
          activateLobbyTab('race', focusWasOnGuestTab);
        }
        lastLobbyRole = roleKey;

        const syncSeg = (sel, isSel, isDis) => document.querySelectorAll(sel).forEach(b => {
          setPressedState(b, isSel(b)); b.disabled = isDis(b);
        });
        syncSeg('.bot-count-btn', b => Number(b.dataset.bots) === currentBotCount, b => !isHost || Number(b.dataset.bots) > maxBotsAllowed);
        syncSeg('.bot-diff-btn', b => b.dataset.botDiff === (lobbyState.botDifficulty || 'medium'), () => !isHost || currentBotCount === 0);
        syncSeg('.mode-btn', b => b.dataset.mode === lobbyState.mode, b => !isHost || (isSingleCar && b.dataset.mode !== 'time'));
        syncSeg('.speed-btn', b => b.dataset.speed === lobbyState.speed, () => !isHost);
        syncSeg('.weather-btn', b => b.dataset.weather === (lobbyState.weather || 'sunny'), () => !isHost);
        syncSeg('.biome-btn', b => b.dataset.biome === (lobbyState.biome || 'europe'), () => !isHost);
        syncSeg('.sound-preset-btn', b => b.dataset.soundPreset === soundPreset, () => false);
        syncSeg('.hand-layout-btn', b => b.dataset.handLayout === handLayout, () => false);
        syncSeg('.map-size-btn', b => b.dataset.mapSize === (lobbyState.mapSize || 'standard'), () => !isHost);
        syncSeg('.qual-btn', b => (b.dataset.qualifying === 'true') === Boolean(lobbyState.qualifying), () => !isHost || isSingleCar);
        syncSeg('.lobby-preset-btn', b => b.dataset.lobbyPreset === lobbyState.activePreset, () => !isHost);

        if (screens.lobby && screens.lobby.classList.contains('active')) {
          renderCarModelGrid();
          syncDocumentTitle();
        }
        if (lobbyState.hasTrack && trackData) {
          const activeMeta = lobbyState.activeTrack;
          if (activeMeta && activeMeta.name) {
            const authorPart = activeMeta.ownerName ? ` (${activeMeta.ownerName})` : '';
            trackStatusLabel.textContent = `${activeMeta.name}${authorPart} · ${Math.round(trackData.length)} m`;
          } else {
            trackStatusLabel.textContent = `připravena, ${Math.round(trackData.length)} m`;
          }
        } else {
          trackStatusLabel.textContent = 'nenakreslena';
        }
        hostLobbyControls.style.display = isHost ? 'flex' : 'none';
        if (screens.lobby) screens.lobby.classList.toggle('is-host', isHost);
        const isHostEditingTrack = Boolean(lobbyState.hostEditingTrack);
        const showHostGraceBanner = Boolean(hostReconnecting && !isHost);
        guestLobbyNotice.textContent = isHostEditingTrack ? GUEST_LOBBY_EDITING_NOTICE : GUEST_LOBBY_DEFAULT_NOTICE;
        guestLobbyNotice.classList.toggle('is-editing-track', isHostEditingTrack);
        guestLobbyNotice.style.display = (isHost || showHostGraceBanner) ? 'none' : 'block';
        syncHostGraceCountdown(hostReconnecting);
        renderHostHandoffBanners();
        const soloNoteEl = $('soloNote');
        if (soloNoteEl) {
          applyFocusSafeState(
            soloNoteEl,
            () => { soloNoteEl.style.display = (isHost && isSingleCar) ? 'flex' : 'none'; },
            [$('inviteBtn'), $('tabBtnRace'), $('lobbyTitle')]
          );
        }
        const soloSettingsBannerEl = $('soloSettingsBanner');
        if (soloSettingsBannerEl) {
          applyFocusSafeState(
            soloSettingsBannerEl,
            () => { soloSettingsBannerEl.style.display = (isHost && isSingleCar) ? 'flex' : 'none'; },
            [
              () => document.querySelector('.bot-count-btn[aria-pressed="true"]'),
              () => document.querySelector('.bot-count-btn'),
              $('lobbyTitle')
            ]
          );
        }
        const qualSoloNoteEl = $('qualSoloNote');
        if (qualSoloNoteEl) qualSoloNoteEl.style.display = (isHost && isSingleCar) ? 'block' : 'none';
        const modeRuleCaptionEl = $('modeRuleCaption');
        if (modeRuleCaptionEl) {
          modeRuleCaptionEl.textContent = isSingleCar
            ? SOLO_MODE_RULE_CAPTION
            : (MODE_RULE_CAPTIONS[lobbyState.mode] || MODE_RULE_CAPTIONS.time);
        }
        syncLobbyNoticeAnnouncements();
        startRaceBtn.disabled = isButtonBusy(startRaceBtn) || !canStartRace();
        const isQualPauseFinish = isQualPauseFinishMode();
        backToLobbyBtn.style.display = isHost ? 'inline-flex' : 'none';
        backToLobbyBtn.classList.toggle('btn-secondary', isQualPauseFinish);
        backToLobbyBtn.classList.toggle('btn-green', !isQualPauseFinish);
        if (finishCancelHint) finishCancelHint.style.display = (isHost && isQualPauseFinish) ? 'block' : 'none';
        finishGuestWait.style.display = (!isHost && !isQualPauseFinish) ? 'block' : 'none';
        if (showHostGraceBanner || (typeof lateSpectator !== 'undefined' && lateSpectator.active)) finishGuestWait.style.display = 'none';
        if (finishBottomAction) finishBottomAction.style.display = (isHost || !isQualPauseFinish || (typeof lateSpectator !== 'undefined' && lateSpectator.active)) ? '' : 'none';
        if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
        if (!isQualPauseFinish || !backToLobbyConfirm || !backToLobbyConfirm.isArmed()) resetBackToLobbyConfirm();
        if (typeof syncFinishStatusAnnouncement === 'function') syncFinishStatusAnnouncement();
        if (!hudExitConfirm || !hudExitConfirm.isArmed()) resetHudExitConfirm();
      }

      const bindHostBtns = (sel, build) => document.querySelectorAll(sel).forEach(b => b.addEventListener('click', () => {
        if (isHost) {
          showBannerError(lobbyError, '');
          sendMsg(build(b));
        }
      }));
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
      if (addOneBotBtn) addOneBotBtn.addEventListener('click', () => { if (isHost) showBannerError(lobbyError, ''); });
      if (addOneBotBtn) addOneBotBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'bots', count: 1 }); });
      const soloAddBotBtn = $('soloAddBotBtn');
      if (soloAddBotBtn) soloAddBotBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'bots', count: 1 }); });

      document.querySelectorAll('.sound-preset-btn').forEach(b => b.addEventListener('click', () => {
        soundPreset = b.dataset.soundPreset; ensureAudio(); applySoundPreset(); playSoundPresetPreview(soundPreset); saveProfilePrefs();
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
        if (isHost) {
          showBannerError(drawError, '');
          cancelClearConfirm();
          drawBackdropSuppressed = false;
          setDrawInteractionMode('draw');
          resetDrawZoom(false);
          restoreDrawDraftIfNeeded();
          sendMsg({ type: 'editingTrack', editing: true });
          showScreen('draw');
        }
      });
      function triggerStartRace() {
        if (!isHost || isButtonBusy(startRaceBtn) || startRaceBtn.disabled || isWsPending('startRace')) return;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          showBannerError(lobbyError, 'Spojení se serverem není aktivní. Obnovuji spojení, zkus to za okamžik znovu.');
          recoverConnectionIfNeeded();
          return;
        }
        showBannerError(lobbyError, '');
        runWsPendingAction('startRace', startRaceBtn, 'Spouštím…', () => {
          stopSoundPresetPreview();
          ensureAudio();
          sendMsg({ type: 'start' });
        }, {
          shouldDisableAfter: () => !canStartRace(),
          onTimeout: () => {
            showBannerError(lobbyError, 'Spuštění závodu vypršelo. Zkus to znovu.', {
              actionLabel: 'Zkusit znovu',
              onAction: () => {
                if (canStartRace()) triggerStartRace();
              }
            });
          }
        });
      }
      startRaceBtn.addEventListener('click', triggerStartRace);

      // 4 Preset F1 Circuits (normalized [0..1] coordinates scaled to WORLD_W x WORLD_H)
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
      const closeLoopBtn = $('closeLoopBtn');
      const drawCanvasWrap = drawCanvas ? drawCanvas.closest('.draw-canvas-wrap') : null;
      const zoomOutBtn = $('zoomOutBtn');
      const resetZoomBtn = $('resetZoomBtn');
      const drawZoomResetChip = $('drawZoomResetChip');
      const drawZoomResetLabel = $('drawZoomResetLabel');
      const zoomInBtn = $('zoomInBtn');
      const drawPanModeBtn = $('drawPanModeBtn');
      const drawPointsModeBtn = $('drawPointsModeBtn');
      const reverseTrackBtn = $('reverseTrackBtn');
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
        const nextKey = presetKey || null;
        if (setActivePreset._initialized && activePresetKey === nextKey) return;
        setActivePreset._initialized = true;
        activePresetKey = nextKey;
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

      function pushDrawUndo(pointsSnapshot, strokeStateSnapshot = drawStrokeState) {
        const snapPoints = cloneDrawPoints(pointsSnapshot);
        const snapState = snapPoints.length === 0 ? 'empty' : (strokeStateSnapshot === 'open' ? 'open' : 'closed');
        const top = drawUndoStack.length > 0 ? drawUndoStack[drawUndoStack.length - 1] : null;
        if (top && top.points.length === 0 && snapPoints.length === 0) return;
        drawUndoStack.push({ points: snapPoints, strokeState: snapState });
        if (drawUndoStack.length > DRAW_UNDO_MAX) drawUndoStack.shift();
      }

      function popDrawUndoEntry() {
        const entry = drawUndoStack.pop();
        if (!entry) return null;
        if (Array.isArray(entry)) {
          return { points: entry, strokeState: entry.length === 0 ? 'empty' : 'closed' };
        }
        const pts = Array.isArray(entry.points) ? entry.points : [];
        return { points: pts, strokeState: pts.length === 0 ? 'empty' : (entry.strokeState === 'open' ? 'open' : 'closed') };
      }

      function cancelClearConfirm(announce = false) {
        if (clearTrackConfirm) clearTrackConfirm.reset(announce);
      }

      function getDrawViewportMetrics(refreshRect = false) {
        let rect = drawCanvasRect;
        if (refreshRect || !rect || rect.width <= 0 || rect.height <= 0) {
          const measured = drawCanvas.getBoundingClientRect();
          rect = { width: measured.width, height: measured.height, left: measured.left, top: measured.top };
          if (rect.width > 0 && rect.height > 0) drawCanvasRect = rect;
        }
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
        drawInteractionMode = mode === 'pan' ? 'pan' : (mode === 'points' ? 'points' : 'draw');
        if (drawInteractionMode === 'pan') {
          isDrawingTrack = false;
          drawStrokePausedByPinch = false;
          pendingDraw = null;
          drawPointerId = null;
        } else {
          clearSinglePanState();
          if (drawInteractionMode === 'points') {
            isDrawingTrack = false;
            drawStrokePausedByPinch = false;
            pendingDraw = null;
            drawPointerId = null;
          }
        }
        if (drawCanvas) {
          drawCanvas.classList.toggle('is-pan-mode', drawInteractionMode === 'pan');
          drawCanvas.classList.toggle('is-points-mode', drawInteractionMode === 'points');
          if (drawInteractionMode !== 'pan') drawCanvas.classList.remove('is-panning');
        }
        updateZoomPillUI();
        if (shouldRender && screens.draw.classList.contains('active')) renderDrawCanvas();
      }

      function updateZoomPillUI() {
        const cache = updateZoomPillUI._cache || (updateZoomPillUI._cache = {});
        const zoomed = drawZoom > 1.01 || Math.abs(drawPanX) > 1 || Math.abs(drawPanY) > 1;
        const canPan = drawZoom > 1.01;
        const label = drawZoom.toFixed(1).replace('.', ',') + '×';
        const disableResetZoom = !zoomed;
        const disableZoomOut = drawZoom <= DRAW_MIN_ZOOM + 0.001;
        const disableZoomIn = drawZoom >= DRAW_MAX_ZOOM - 0.001;
        const isCoarsePointer = typeof isCoarsePointerDevice !== 'undefined'
          ? isCoarsePointerDevice
          : Boolean(typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
        let hasKeyboardFocus = false;
        if (canPan && isCoarsePointer) {
          try {
            hasKeyboardFocus = Boolean(drawCanvas && typeof drawCanvas.matches === 'function' && drawCanvas.matches(':focus-visible'))
              || Boolean(drawPanPad && typeof drawPanPad.matches === 'function' && drawPanPad.matches(':focus-within'));
          } catch {
            hasKeyboardFocus = false;
          }
        }
        const showPanPad = canPan && (!isCoarsePointer || hasKeyboardFocus);
        const chipHidden = !zoomed;
        const panPadHidden = !showPanPad;

        if (resetZoomBtn && !disableResetZoom && cache.disableResetZoom !== false) {
          resetZoomBtn.disabled = false;
          cache.disableResetZoom = false;
        }
        if (zoomOutBtn && !disableZoomOut && cache.disableZoomOut !== false) {
          zoomOutBtn.disabled = false;
          cache.disableZoomOut = false;
        }
        if (zoomInBtn && !disableZoomIn && cache.disableZoomIn !== false) {
          zoomInBtn.disabled = false;
          cache.disableZoomIn = false;
        }

        const needResetDisable = Boolean(resetZoomBtn) && disableResetZoom && cache.disableResetZoom !== true;
        const needChipHide = Boolean(drawZoomResetChip) && chipHidden && cache.chipHidden !== true;
        const needZoomOutDisable = Boolean(zoomOutBtn) && disableZoomOut && cache.disableZoomOut !== true;
        const needZoomInDisable = Boolean(zoomInBtn) && disableZoomIn && cache.disableZoomIn !== true;
        const needPanPadHide = Boolean(drawPanPad) && panPadHidden && cache.panPadHidden !== true;
        const zoomToolbarFallbacks = (needResetDisable || needChipHide || needZoomOutDisable || needZoomInDisable || needPanPadHide)
          ? [
              disableZoomIn ? null : zoomInBtn,
              disableZoomOut ? null : zoomOutBtn,
              drawPanModeBtn,
              drawCanvas
            ].filter(Boolean)
          : null;

        const labelChanged = cache.label !== label;
        if (resetZoomBtn) {
          if (labelChanged) resetZoomBtn.textContent = label;
          const resetAriaLabel = zoomed ? `${label}: obnovit na 1,0×` : `${label}: výchozí přiblížení`;
          if (cache.resetAriaLabel !== resetAriaLabel) {
            resetZoomBtn.setAttribute('aria-label', resetAriaLabel);
            cache.resetAriaLabel = resetAriaLabel;
          }
          if (needResetDisable) {
            applyFocusSafeState(resetZoomBtn, () => { resetZoomBtn.disabled = true; }, zoomToolbarFallbacks);
            cache.disableResetZoom = true;
          }
        }
        if (drawZoomResetChip) {
          if (drawZoomResetLabel && labelChanged) drawZoomResetLabel.textContent = label;
          const chipAriaLabel = `${label} — obnovit přiblížení na 1×`;
          if (cache.chipAriaLabel !== chipAriaLabel) {
            drawZoomResetChip.setAttribute('aria-label', chipAriaLabel);
            cache.chipAriaLabel = chipAriaLabel;
          }
          if (cache.chipHidden !== chipHidden) {
            if (!chipHidden) {
              drawZoomResetChip.hidden = false;
            } else {
              applyFocusSafeState(drawZoomResetChip, () => { drawZoomResetChip.hidden = true; }, zoomToolbarFallbacks);
            }
            cache.chipHidden = chipHidden;
          }
        }
        if (labelChanged) cache.label = label;
        if (needZoomOutDisable) {
          applyFocusSafeState(zoomOutBtn, () => { zoomOutBtn.disabled = true; }, zoomToolbarFallbacks);
          cache.disableZoomOut = true;
        }
        if (needZoomInDisable) {
          applyFocusSafeState(zoomInBtn, () => { zoomInBtn.disabled = true; }, zoomToolbarFallbacks);
          cache.disableZoomIn = true;
        }
        if (drawPanModeBtn) {
          const isPan = drawInteractionMode === 'pan';
          if (cache.isPan !== isPan) {
            drawPanModeBtn.textContent = isPan ? 'Posun' : 'Kreslit';
            drawPanModeBtn.setAttribute('aria-pressed', isPan ? 'true' : 'false');
            drawPanModeBtn.setAttribute('aria-label', isPan ? 'Posun — aktivní, klepnutím přepnout na Kreslit' : 'Kreslit — klepnutím přepnout na Posun');
            cache.isPan = isPan;
          }
        }
        if (typeof drawPointsModeBtn !== 'undefined' && drawPointsModeBtn) {
          const isPoints = drawInteractionMode === 'points';
          if (cache.isPoints !== isPoints) {
            drawPointsModeBtn.setAttribute('aria-pressed', isPoints ? 'true' : 'false');
            drawPointsModeBtn.setAttribute('aria-label', isPoints ? 'Body — aktivní, klepnutím přepnout na Kreslit' : 'Body — přepnout na klepání bodů');
            cache.isPoints = isPoints;
          }
        }
        if (cache.panPadHidden !== panPadHidden) {
          if (drawPanPad) {
            if (!panPadHidden) {
              drawPanPad.hidden = false;
              for (const btn of [panUpBtn, panDownBtn, panLeftBtn, panRightBtn]) {
                if (btn) btn.disabled = false;
              }
            } else {
              applyFocusSafeState(
                drawPanPad,
                () => {
                  drawPanPad.hidden = true;
                  for (const btn of [panUpBtn, panDownBtn, panLeftBtn, panRightBtn]) {
                    if (btn) btn.disabled = true;
                  }
                },
                zoomToolbarFallbacks
              );
            }
          } else {
            for (const btn of [panUpBtn, panDownBtn, panLeftBtn, panRightBtn]) {
              if (btn) btn.disabled = panPadHidden;
            }
          }
          cache.panPadHidden = panPadHidden;
        }
        if (typeof drawCanvasWrap !== 'undefined' && drawCanvasWrap && cache.hasPanPad !== showPanPad) {
          drawCanvasWrap.classList.toggle('has-pan-pad', showPanPad);
          cache.hasPanPad = showPanPad;
        }
        if (drawCanvas) {
          const datasetZoom = drawZoom.toFixed(2);
          const datasetPanX = drawPanX.toFixed(1);
          const datasetPanY = drawPanY.toFixed(1);
          const strokeStateVal = (typeof drawStrokeState !== 'undefined') ? drawStrokeState : undefined;
          if (cache.datasetZoom !== datasetZoom) {
            drawCanvas.dataset.zoom = datasetZoom;
            cache.datasetZoom = datasetZoom;
          }
          if (cache.datasetPanX !== datasetPanX) {
            drawCanvas.dataset.panX = datasetPanX;
            cache.datasetPanX = datasetPanX;
          }
          if (cache.datasetPanY !== datasetPanY) {
            drawCanvas.dataset.panY = datasetPanY;
            cache.datasetPanY = datasetPanY;
          }
          if (strokeStateVal !== undefined && cache.strokeState !== strokeStateVal) {
            drawCanvas.dataset.strokeState = strokeStateVal;
            cache.strokeState = strokeStateVal;
          }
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
        if (typeof cancelScheduledDrawFrame === 'function') cancelScheduledDrawFrame();
        drawNeedsValidationSync = false;
        drawNeedsZoomUiSync = false;
        drawNeedsRender = false;
        if (drawCanvas) drawCanvas.classList.remove('is-panning');
        if (typeof syncClientLoops === 'function') syncClientLoops();
      }

      if (screens.draw) {
        screens.draw.addEventListener('scroll', () => {
          drawCanvasRect = null;
        }, { passive: true });
      }

      function resizeDrawCanvas() {
        if (!drawCanvas) return;
        const rect = drawCanvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        drawCanvasRect = { width: rect.width, height: rect.height, left: rect.left, top: rect.top };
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

      function getCanvasWorldCoords(canvas, clientX, clientY, refreshRect = false) {
        const { rect, viewW, viewH, scale } = getDrawViewportMetrics(refreshRect);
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

      const openStrokeCache = {
        rawPoints: null,
        worldW: 0,
        worldH: 0,
        count: 0,
        firstPt: null,
        firstX: 0,
        firstY: 0,
        lastPt: null,
        lastX: 0,
        lastY: 0,
        arcAt: null,
        badRawSegs: null,
        crossesSelf: false,
        tooClose: false,
        gCols: 0,
        gRows: 0,
        head: null,
        nextNode: null,
        nodeSeg: null,
        seen: null,
        seenStamp: 0,
        ptr: 0
      };

      function resetOpenStrokeCache() {
        openStrokeCache.rawPoints = null;
        openStrokeCache.worldW = 0;
        openStrokeCache.worldH = 0;
        openStrokeCache.count = 0;
        openStrokeCache.firstPt = null;
        openStrokeCache.lastPt = null;
        openStrokeCache.crossesSelf = false;
        openStrokeCache.tooClose = false;
        openStrokeCache.ptr = 0;
      }

      function validateDrawTrack(rawPoints, worldW, worldH, isOpenStroke, isActivelyDrawing = isOpenStroke) {
        if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
          resetOpenStrokeCache();
          return { ok: false, empty: true, drawing: false, length: 0, reason: 'Nakresli smyčku nebo vyber okruh', crossesSelf: false, tooClose: false, tooShort: false, badRawSegs: null, smoothCenter: null, badSmoothSegs: null };
        }

        if (isOpenStroke) {
          const M = rawPoints.length;
          const segCount = Math.max(0, M - 1);
          const gCols = Math.max(1, (worldW >> 7) + 3);
          const gRows = Math.max(1, (worldH >> 7) + 3);
          const gridSize = gCols * gRows;
          const prevCount = openStrokeCache.count;
          const canReuse =
            openStrokeCache.rawPoints === rawPoints &&
            openStrokeCache.worldW === worldW &&
            openStrokeCache.worldH === worldH &&
            prevCount > 0 &&
            M >= prevCount &&
            openStrokeCache.firstPt === rawPoints[0] &&
            openStrokeCache.firstX === rawPoints[0].x &&
            openStrokeCache.firstY === rawPoints[0].y &&
            openStrokeCache.lastPt === rawPoints[prevCount - 1] &&
            openStrokeCache.lastX === rawPoints[prevCount - 1].x &&
            openStrokeCache.lastY === rawPoints[prevCount - 1].y;

          let startPt;
          let startSeg;
          if (!canReuse) {
            startPt = 0;
            startSeg = 0;
            openStrokeCache.rawPoints = rawPoints;
            openStrokeCache.worldW = worldW;
            openStrokeCache.worldH = worldH;
            openStrokeCache.gCols = gCols;
            openStrokeCache.gRows = gRows;
            openStrokeCache.crossesSelf = false;
            openStrokeCache.tooClose = false;
            openStrokeCache.ptr = 0;

            if (!openStrokeCache.arcAt || openStrokeCache.arcAt.length < M) {
              let cap = Math.max(256, openStrokeCache.arcAt ? openStrokeCache.arcAt.length : 256);
              while (cap < M) cap *= 2;
              openStrokeCache.arcAt = new Float64Array(cap);
            }
            if (!openStrokeCache.badRawSegs || openStrokeCache.badRawSegs.length < segCount) {
              let cap = Math.max(256, openStrokeCache.badRawSegs ? openStrokeCache.badRawSegs.length : 256);
              while (cap < segCount) cap *= 2;
              openStrokeCache.badRawSegs = new Uint8Array(cap);
            } else if (segCount > 0) {
              openStrokeCache.badRawSegs.fill(0, 0, segCount);
            }
            if (!openStrokeCache.seen || openStrokeCache.seen.length < segCount) {
              let cap = Math.max(256, openStrokeCache.seen ? openStrokeCache.seen.length : 256);
              while (cap < segCount) cap *= 2;
              openStrokeCache.seen = new Int32Array(cap);
            }
            if (!openStrokeCache.head || openStrokeCache.head.length !== gridSize) {
              openStrokeCache.head = new Int32Array(gridSize).fill(-1);
            } else {
              openStrokeCache.head.fill(-1);
            }
            if (!openStrokeCache.nextNode || !openStrokeCache.nodeSeg) {
              const nodeCap = Math.max(1024, segCount * 4);
              openStrokeCache.nextNode = new Int32Array(nodeCap);
              openStrokeCache.nodeSeg = new Int32Array(nodeCap);
            }
          } else {
            startPt = prevCount;
            startSeg = Math.max(0, prevCount - 1);
            if (openStrokeCache.arcAt.length < M) {
              let cap = openStrokeCache.arcAt.length;
              while (cap < M) cap *= 2;
              const grown = new Float64Array(cap);
              grown.set(openStrokeCache.arcAt.subarray(0, prevCount));
              openStrokeCache.arcAt = grown;
            }
            if (openStrokeCache.badRawSegs.length < segCount) {
              let cap = openStrokeCache.badRawSegs.length;
              while (cap < segCount) cap *= 2;
              const grown = new Uint8Array(cap);
              grown.set(openStrokeCache.badRawSegs.subarray(0, startSeg));
              openStrokeCache.badRawSegs = grown;
            } else if (segCount > startSeg) {
              openStrokeCache.badRawSegs.fill(0, startSeg, segCount);
            }
            if (openStrokeCache.seen.length < segCount) {
              let cap = openStrokeCache.seen.length;
              while (cap < segCount) cap *= 2;
              openStrokeCache.seen = new Int32Array(cap);
            }
          }

          const arcAt = openStrokeCache.arcAt;
          if (startPt === 0) {
            arcAt[0] = 0;
            startPt = 1;
          }
          for (let i = startPt; i < M; i++) {
            arcAt[i] = arcAt[i - 1] + Math.hypot(rawPoints[i].x - rawPoints[i - 1].x, rawPoints[i].y - rawPoints[i - 1].y);
          }

          const badRawSegs = openStrokeCache.badRawSegs;
          const head = openStrokeCache.head;
          let nextNode = openStrokeCache.nextNode;
          let nodeSeg = openStrokeCache.nodeSeg;
          const seen = openStrokeCache.seen;
          let seenStamp = openStrokeCache.seenStamp;
          let ptr = openStrokeCache.ptr;
          let crossesSelf = openStrokeCache.crossesSelf;
          let tooClose = openStrokeCache.tooClose;
          const minArcSep = Math.max(DRAW_MIN_SELF_DIST * 1.65, 165);
          const maxCol = gCols - 1;
          const maxRow = gRows - 1;

          for (let j = startSeg; j < segCount; j++) {
            const b1 = rawPoints[j], b2 = rawPoints[j + 1];
            const minBx = b1.x < b2.x ? b1.x : b2.x, maxBx = b1.x > b2.x ? b1.x : b2.x;
            const minBy = b1.y < b2.y ? b1.y : b2.y, maxBy = b1.y > b2.y ? b1.y : b2.y;

            if (j >= 2) {
              seenStamp++;
              if (seenStamp >= 0x7fffffff) {
                seen.fill(0);
                seenStamp = 1;
              }
              const qx0 = Math.max(0, Math.min(maxCol, Math.floor(minBx - DRAW_MIN_SELF_DIST) >> 7));
              const qx1 = Math.max(0, Math.min(maxCol, Math.floor(maxBx + DRAW_MIN_SELF_DIST) >> 7));
              const qy0 = Math.max(0, Math.min(maxRow, Math.floor(minBy - DRAW_MIN_SELF_DIST) >> 7));
              const qy1 = Math.max(0, Math.min(maxRow, Math.floor(maxBy + DRAW_MIN_SELF_DIST) >> 7));

              for (let gy = qy0; gy <= qy1; gy++) {
                const rowOff = gy * gCols;
                for (let gx = qx0; gx <= qx1; gx++) {
                  for (let e = head[rowOff + gx]; e !== -1; e = nextNode[e]) {
                    const i = nodeSeg[e];
                    if (j - i < 2 || seen[i] === seenStamp) continue;
                    seen[i] = seenStamp;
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
              }
            }

            const ix0 = Math.max(0, Math.min(maxCol, Math.floor(minBx) >> 7));
            const ix1 = Math.max(0, Math.min(maxCol, Math.floor(maxBx) >> 7));
            const iy0 = Math.max(0, Math.min(maxRow, Math.floor(minBy) >> 7));
            const iy1 = Math.max(0, Math.min(maxRow, Math.floor(maxBy) >> 7));
            for (let gy = iy0; gy <= iy1; gy++) {
              const rowOff = gy * gCols;
              for (let gx = ix0; gx <= ix1; gx++) {
                const cell = rowOff + gx;
                if (ptr >= nextNode.length) {
                  const nodeCap = nextNode.length * 2;
                  const nextGrown = new Int32Array(nodeCap); nextGrown.set(nextNode); nextNode = nextGrown;
                  const segGrown = new Int32Array(nodeCap); segGrown.set(nodeSeg); nodeSeg = segGrown;
                }
                nodeSeg[ptr] = j; nextNode[ptr] = head[cell]; head[cell] = ptr++;
              }
            }
          }

          openStrokeCache.nextNode = nextNode;
          openStrokeCache.nodeSeg = nodeSeg;
          openStrokeCache.seenStamp = seenStamp;
          openStrokeCache.ptr = ptr;
          openStrokeCache.crossesSelf = crossesSelf;
          openStrokeCache.tooClose = tooClose;
          openStrokeCache.count = M;
          openStrokeCache.firstPt = rawPoints[0];
          openStrokeCache.firstX = rawPoints[0].x;
          openStrokeCache.firstY = rawPoints[0].y;
          openStrokeCache.lastPt = rawPoints[M - 1];
          openStrokeCache.lastX = rawPoints[M - 1].x;
          openStrokeCache.lastY = rawPoints[M - 1].y;

          const totalLen = arcAt[M - 1];
          const nearStart = M >= 6 && Math.hypot(rawPoints[M - 1].x - rawPoints[0].x, rawPoints[M - 1].y - rawPoints[0].y) <= DRAW_SNAP_RADIUS;
          let reason = isActivelyDrawing
            ? (nearStart ? 'Pusť pro uzavření smyčky' : `Kreslení · ${Math.round(totalLen).toLocaleString('cs-CZ')} m`)
            : `Otevřená trať · ${Math.round(totalLen).toLocaleString('cs-CZ')} m`;
          if (crossesSelf) reason = 'Trať kříží sama sebe';
          else if (tooClose) reason = `Překryv silnice (< ${DRAW_MIN_SELF_DIST} m)`;
          return {
            ok: false, empty: false, drawing: true, length: totalLen, reason,
            crossesSelf, tooClose, tooShort: totalLen < DRAW_MIN_TRACK_LENGTH,
            nearStart, badRawSegs: badRawSegs.subarray(0, segCount), smoothCenter: null, badSmoothSegs: null
          };
        }

        resetOpenStrokeCache();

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
        const cache = syncDrawControls._cache || (syncDrawControls._cache = {});
        const disableUndo = drawUndoStack.length === 0;
        const disableClear = rawDrawPoints.length === 0;
        const disableReverse = isDrawingTrack || drawStrokeState !== 'closed' || rawDrawPoints.length < 6;
        const showCloseLoop = drawStrokeState === 'open' && rawDrawPoints.length >= 6;
        const cancelDrawBtn = $('cancelDrawBtn');
        if (undoTrackBtn && !disableUndo && cache.disableUndo !== false) {
          undoTrackBtn.disabled = false;
          cache.disableUndo = false;
        }
        if (clearTrackBtn && !disableClear && cache.disableClear !== false) {
          clearTrackBtn.disabled = false;
          cache.disableClear = false;
        }
        if (reverseTrackBtn && !disableReverse && cache.disableReverse !== false) {
          reverseTrackBtn.disabled = false;
          cache.disableReverse = false;
        }
        if (closeLoopBtn && showCloseLoop && cache.showCloseLoop !== true) {
          closeLoopBtn.hidden = false;
          closeLoopBtn.disabled = false;
          cache.showCloseLoop = true;
        }
        const needUndoDisable = Boolean(undoTrackBtn) && disableUndo && cache.disableUndo !== true;
        const needClearDisable = Boolean(clearTrackBtn) && disableClear && cache.disableClear !== true;
        const needReverseDisable = Boolean(reverseTrackBtn) && disableReverse && cache.disableReverse !== true;
        const needCloseLoopHide = Boolean(closeLoopBtn) && !showCloseLoop && cache.showCloseLoop !== false;
        if (needUndoDisable || needClearDisable || needReverseDisable || needCloseLoopHide) {
          const cancelBtn = cancelDrawBtn;
          if (needUndoDisable) {
            applyFocusSafeState(
              undoTrackBtn,
              () => { undoTrackBtn.disabled = true; },
              disableClear ? [drawCanvas, cancelBtn] : [clearTrackBtn, drawCanvas, cancelBtn]
            );
            cache.disableUndo = true;
          }
          if (needClearDisable) {
            applyFocusSafeState(
              clearTrackBtn,
              () => { clearTrackBtn.disabled = true; },
              disableUndo ? [drawCanvas, cancelBtn] : [undoTrackBtn, drawCanvas, cancelBtn]
            );
            cache.disableClear = true;
          }
          if (needReverseDisable) {
            applyFocusSafeState(
              reverseTrackBtn,
              () => { reverseTrackBtn.disabled = true; },
              [undoTrackBtn, clearTrackBtn, drawCanvas, cancelBtn]
            );
            cache.disableReverse = true;
          }
          if (needCloseLoopHide) {
            applyFocusSafeState(
              closeLoopBtn,
              () => {
                closeLoopBtn.hidden = true;
                closeLoopBtn.disabled = true;
              },
              [saveTrackBtn, undoTrackBtn, clearTrackBtn, drawCanvas, cancelBtn]
            );
            cache.showCloseLoop = false;
          }
        }
        if (saveTrackBtn) {
          const saveDisabled = !drawValidation.ok || isButtonBusy(saveTrackBtn);
          if (cache.saveDisabled !== saveDisabled) {
            saveTrackBtn.disabled = saveDisabled;
            cache.saveDisabled = saveDisabled;
          }
          const saveTitle = drawValidation.ok ? 'Uložit nakreslenou trať' : drawValidation.reason;
          if (cache.saveTitle !== saveTitle) {
            saveTrackBtn.title = saveTitle;
            cache.saveTitle = saveTitle;
          }
        }
        if (drawStatusPill && drawStatusText) {
          const statusText = drawValidation.reason;
          if (cache.statusText !== statusText) {
            drawStatusText.textContent = statusText;
            cache.statusText = statusText;
          }
          const statusClass = drawValidation.ok
            ? 'is-valid'
            : ((drawValidation.empty || (drawValidation.drawing && !drawValidation.crossesSelf && !drawValidation.tooClose)) ? 'is-neutral' : 'is-invalid');
          if (cache.statusClass !== statusClass) {
            drawStatusPill.classList.remove('is-valid', 'is-invalid', 'is-neutral');
            drawStatusPill.classList.add(statusClass);
            cache.statusClass = statusClass;
          }
        }
        updateZoomPillUI();
      }

      function cancelScheduledDrawFrame() {
        if (drawFrameRaf) {
          cancelAnimationFrame(drawFrameRaf);
          drawFrameRaf = 0;
        }
      }

      function flushDrawFrame() {
        const needsValidation = drawNeedsValidationSync;
        const needsZoomUi = drawNeedsZoomUiSync;
        const needsRender = drawNeedsRender;
        drawNeedsValidationSync = false;
        drawNeedsZoomUiSync = false;
        drawNeedsRender = false;
        if (needsValidation) {
          const hasStrokeState = typeof drawStrokeState !== 'undefined';
          if (hasStrokeState) {
            if (rawDrawPoints.length === 0) drawStrokeState = 'empty';
            else if (drawStrokeState === 'empty') drawStrokeState = 'closed';
          }
          const isOpenStroke = hasStrokeState ? drawStrokeState === 'open' : isDrawingTrack;
          drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, isOpenStroke, isDrawingTrack);
          syncDrawControls();
        } else if (needsZoomUi) {
          updateZoomPillUI();
        }
        if (needsRender && screens.draw && screens.draw.classList.contains('active')) {
          renderDrawCanvas();
        }
      }

      function scheduleDrawFrame(options = {}) {
        if (options.validate) drawNeedsValidationSync = true;
        if (options.zoomUi) drawNeedsZoomUiSync = true;
        if (options.render !== false) drawNeedsRender = true;
        if (drawPulseRaf) return;
        if (drawFrameRaf) return;
        drawFrameRaf = requestAnimationFrame(() => {
          drawFrameRaf = 0;
          flushDrawFrame();
        });
      }

      function refreshDrawValidationAndUI() {
        cancelScheduledDrawFrame();
        drawNeedsValidationSync = false;
        drawNeedsZoomUiSync = false;
        drawNeedsRender = false;
        const hasStrokeState = typeof drawStrokeState !== 'undefined';
        if (hasStrokeState) {
          if (rawDrawPoints.length === 0) drawStrokeState = 'empty';
          else if (drawStrokeState === 'empty') drawStrokeState = 'closed';
        }
        const isOpenStroke = hasStrokeState ? drawStrokeState === 'open' : isDrawingTrack;
        drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, isOpenStroke, isDrawingTrack);
        syncDrawControls();
        renderDrawCanvas();
      }

      function startDrawPulseLoop() {
        const hasOpenStroke = (typeof drawStrokeState !== 'undefined' && drawStrokeState === 'open') || Boolean(typeof isDrawingTrack !== 'undefined' && isDrawingTrack);
        if (
          drawPulseRaf ||
          prefersReducedMotion ||
          document.hidden ||
          !screens.draw ||
          !screens.draw.classList.contains('active') ||
          !hasOpenStroke ||
          rawDrawPoints.length === 0
        ) return;
        if (typeof cancelScheduledDrawFrame === 'function') cancelScheduledDrawFrame();
        const tick = () => {
          const stillOpen = (typeof drawStrokeState !== 'undefined' && drawStrokeState === 'open') || Boolean(typeof isDrawingTrack !== 'undefined' && isDrawingTrack);
          if (
            !screens.draw ||
            !screens.draw.classList.contains('active') ||
            !stillOpen ||
            rawDrawPoints.length === 0 ||
            document.hidden ||
            prefersReducedMotion
          ) {
            drawPulseRaf = 0;
            return;
          }
          if (typeof drawNeedsValidationSync !== 'undefined' && drawNeedsValidationSync) {
            drawNeedsValidationSync = false;
            drawNeedsZoomUiSync = false;
            drawNeedsRender = false;
            const hasStrokeState = typeof drawStrokeState !== 'undefined';
            if (hasStrokeState) {
              if (rawDrawPoints.length === 0) drawStrokeState = 'empty';
              else if (drawStrokeState === 'empty') drawStrokeState = 'closed';
            }
            const isOpenStroke = hasStrokeState ? drawStrokeState === 'open' : isDrawingTrack;
            drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, isOpenStroke, isDrawingTrack);
            syncDrawControls();
          } else if (typeof drawNeedsZoomUiSync !== 'undefined' && drawNeedsZoomUiSync) {
            drawNeedsZoomUiSync = false;
            drawNeedsRender = false;
            updateZoomPillUI();
          } else if (typeof drawNeedsRender !== 'undefined') {
            drawNeedsRender = false;
          }
          renderDrawCanvas();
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
          pushDrawUndo(rawDrawPoints, drawStrokeState);
          rawDrawPoints = buildPresetPoints(btn.dataset.preset);
          drawStrokeState = 'closed';
          drawSegmentStartCount = 0;
          drawBackdropSuppressed = false;
          isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
          setActivePreset(btn.dataset.preset);
          saveDrawDraft();
          showBannerError(drawError, '');
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus(`Načten okruh ${btn.textContent.trim()}`);
        });
      });

      drawCanvas.addEventListener('focus', () => {
        drawCanvasFocused = true;
        drawKeyboardUsed = true;
        clampDrawCursor();
        updateDrawKeyboardStatus();
        updateZoomPillUI();
        renderDrawCanvas();
      });

      drawCanvas.addEventListener('blur', (e) => {
        drawCanvasFocused = false;
        if (!(e.relatedTarget && drawPanPad && drawPanPad.contains(e.relatedTarget))) {
          queueMicrotask(() => updateZoomPillUI());
        }
        renderDrawCanvas();
      });

      if (drawPanPad) {
        drawPanPad.addEventListener('focusout', (e) => {
          if (e.relatedTarget && (drawPanPad.contains(e.relatedTarget) || e.relatedTarget === drawCanvas)) return;
          queueMicrotask(() => updateZoomPillUI());
        });
      }

      drawCanvas.addEventListener('keydown', (e) => {
        if (!screens.draw.classList.contains('active')) return;
        const key = e.key;
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          if (key === '+' || key === '=' || e.code === 'NumpadAdd') {
            e.preventDefault();
            e.stopPropagation();
            stepDrawZoom(DRAW_ZOOM_STEP, true);
            return;
          }
          if (key === '-' || key === '_' || e.code === 'NumpadSubtract') {
            e.preventDefault();
            e.stopPropagation();
            stepDrawZoom(-DRAW_ZOOM_STEP, true);
            return;
          }
          if (key === '0' || e.code === 'Numpad0') {
            e.preventDefault();
            e.stopPropagation();
            resetDrawZoom(true);
            return;
          }
        }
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
          pushDrawUndo(rawDrawPoints, drawStrokeState);
          isDrawingTrack = false; drawPointerId = null; pendingDraw = null;
          rawDrawPoints.push({ x: Math.round(pt.x), y: Math.round(pt.y) });
          if (drawStrokeState === 'empty') drawStrokeState = 'open';
          if (drawStrokeState === 'open' && rawDrawPoints.length >= 6) {
            const first = rawDrawPoints[0];
            const tail = rawDrawPoints[rawDrawPoints.length - 1];
            if (Math.hypot(tail.x - first.x, tail.y - first.y) <= DRAW_SNAP_RADIUS) {
              rawDrawPoints[rawDrawPoints.length - 1] = { x: first.x, y: first.y };
              drawStrokeState = 'closed';
            }
          }
          saveDrawDraft();
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus();
          return;
        }

        if (isUndoKey) {
          if (rawDrawPoints.length === 0) return;
          cancelClearConfirm();
          setActivePreset(null);
          showBannerError(drawError, '');
          pushDrawUndo(rawDrawPoints, drawStrokeState);
          isDrawingTrack = false; drawPointerId = null; pendingDraw = null;
          rawDrawPoints.pop();
          if (rawDrawPoints.length === 0) drawStrokeState = 'empty';
          saveDrawDraft();
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus();
        }
      });

      if (zoomOutBtn) {
        zoomOutBtn.addEventListener('click', () => stepDrawZoom(-DRAW_ZOOM_STEP, true));
      }
      if (resetZoomBtn) {
        resetZoomBtn.addEventListener('click', () => resetDrawZoom(true));
      }
      if (drawZoomResetChip) {
        drawZoomResetChip.addEventListener('click', () => resetDrawZoom(true));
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
      if (drawPointsModeBtn) {
        drawPointsModeBtn.addEventListener('click', () => {
          cancelClearConfirm();
          const nextMode = drawInteractionMode === 'points' ? 'draw' : 'points';
          setDrawInteractionMode(nextMode, true);
          announceStatus(
            nextMode === 'points' ? 'Režim Body: klepni na plátno pro přidání bodu' : 'Režim Kreslit: táhni po plátně',
            'polite',
            { repeat: true }
          );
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
        if (drawZoom > 1.01) {
          if (e.key === 'ArrowUp') { e.preventDefault(); panDrawBy(0, -1); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); panDrawBy(0, 1); }
          else if (e.key === 'ArrowLeft') { e.preventDefault(); panDrawBy(-1, 0); }
          else if (e.key === 'ArrowRight') { e.preventDefault(); panDrawBy(1, 0); }
        }
      });

      function pauseOpenDrawStroke() {
        isDrawingTrack = false;
        drawStrokePausedByPinch = false;
        drawPointerId = null;
        drawStrokeState = rawDrawPoints.length > 0 ? 'open' : 'empty';
        saveDrawDraft();
        refreshDrawValidationAndUI();
        if (typeof syncClientLoops === 'function') syncClientLoops();
        if (typeof updateDrawKeyboardStatus === 'function') updateDrawKeyboardStatus();
      }

      function finalizeDrawStroke() {
        isDrawingTrack = false;
        drawStrokePausedByPinch = false;
        drawPointerId = null;
        drawStrokeState = rawDrawPoints.length > 0 ? 'closed' : 'empty';
        if (rawDrawPoints.length >= 6) {
          const first = rawDrawPoints[0];
          const last = rawDrawPoints[rawDrawPoints.length - 1];
          if (Math.hypot(last.x - first.x, last.y - first.y) <= DRAW_SNAP_RADIUS) {
            rawDrawPoints[rawDrawPoints.length - 1] = { x: first.x, y: first.y };
          }
        }
        saveDrawDraft();
        refreshDrawValidationAndUI();
        if (typeof syncClientLoops === 'function') syncClientLoops();
        if (typeof updateDrawKeyboardStatus === 'function') updateDrawKeyboardStatus();
      }

      function beginPinchZoom() {
        const pts = Array.from(drawActivePointers.values());
        if (pts.length < 2) return;
        const a = pts[0], b = pts[1];
        const { rect, viewW, viewH, scale } = getDrawViewportMetrics(true);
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
          } else if (isDrawingTrack && (rawDrawPoints.length - drawSegmentStartCount) < 4) {
            // Cancel accidental 1-3pt stroke start and restore previous track/segment
            if (drawSegmentStartCount > 0 && rawDrawPoints.length >= drawSegmentStartCount) {
              rawDrawPoints.length = drawSegmentStartCount;
              if (drawUndoStack.length > 0) drawUndoStack.pop();
              drawStrokeState = 'open';
            } else {
              const prev = popDrawUndoEntry();
              if (prev) {
                rawDrawPoints = prev.points;
                drawStrokeState = prev.strokeState;
              } else {
                rawDrawPoints = [];
                drawStrokeState = 'empty';
              }
            }
            isDrawingTrack = false;
            drawStrokePausedByPinch = false;
            drawPointerId = null;
            refreshDrawValidationAndUI();
            if (typeof syncClientLoops === 'function') syncClientLoops();
          } else if (isDrawingTrack && rawDrawPoints.length >= 4) {
            // Pause active stroke without discarding points so user can pinch-zoom/pan mid-stroke
            drawStrokePausedByPinch = true;
            drawStrokeState = 'open';
            drawPointerId = null;
          }
          beginPinchZoom();
          return;
        }

        if (drawActivePointers.size > 2 || isPinchingDraw) return;

        if (drawStrokePausedByPinch) {
          drawStrokePausedByPinch = false;
        }

        if (drawInteractionMode === 'pan') {
          cancelClearConfirm();
          getDrawViewportMetrics(true);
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
          startWorldPt: getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY, true),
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
          const { rect, viewW, viewH, baseScale } = getDrawViewportMetrics(false);
          const midX = (a.clientX + b.clientX) * 0.5 - rect.left;
          const midY = (a.clientY + b.clientY) * 0.5 - rect.top;
          const dist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
          drawZoom = Math.max(DRAW_MIN_ZOOM, Math.min(DRAW_MAX_ZOOM, drawPinchStart.startZoom * (dist / drawPinchStart.dist)));
          const newScale = baseScale * drawZoom;
          drawPanX = midX - viewW * 0.5 - (drawPinchStart.worldMidX - WORLD_W * 0.5) * newScale;
          drawPanY = midY - viewH * 0.5 - (drawPinchStart.worldMidY - WORLD_H * 0.5) * newScale;
          clampDrawPan();
          scheduleDrawFrame({ zoomUi: true, render: true });
          return;
        }

        if (isSinglePanningDraw && drawPanStart && e.pointerId === drawPanPointerId) {
          e.preventDefault();
          drawPanX = drawPanStart.startPanX + (e.clientX - drawPanStart.startClientX);
          drawPanY = drawPanStart.startPanY + (e.clientY - drawPanStart.startClientY);
          clampDrawPan();
          scheduleDrawFrame({ zoomUi: true, render: true });
          return;
        }

        if (drawStrokePausedByPinch) return;
        if (e.pointerId !== drawPointerId) return;

        if (pendingDraw) {
          if (drawInteractionMode === 'points') return;
          const moved = Math.hypot(e.clientX - pendingDraw.startClientX, e.clientY - pendingDraw.startClientY);
          if (moved < pendingDraw.thresholdPx) return;
          e.preventDefault();
          const curPt = getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY);
          if (drawStrokeState === 'open' && rawDrawPoints.length > 0) {
            pushDrawUndo(rawDrawPoints, 'open');
            drawSegmentStartCount = rawDrawPoints.length;
            let last = rawDrawPoints[rawDrawPoints.length - 1];
            if (rawDrawPoints.length < DRAW_MAX_RAW_POINTS && (pendingDraw.startWorldPt.x - last.x) ** 2 + (pendingDraw.startWorldPt.y - last.y) ** 2 >= 64) {
              rawDrawPoints.push(pendingDraw.startWorldPt);
              last = pendingDraw.startWorldPt;
            }
            if (rawDrawPoints.length < DRAW_MAX_RAW_POINTS && (curPt.x - last.x) ** 2 + (curPt.y - last.y) ** 2 >= 64) {
              rawDrawPoints.push(curPt);
            }
          } else {
            pushDrawUndo(rawDrawPoints, drawStrokeState);
            drawSegmentStartCount = 0;
            rawDrawPoints = [pendingDraw.startWorldPt];
            if ((curPt.x - pendingDraw.startWorldPt.x) ** 2 + (curPt.y - pendingDraw.startWorldPt.y) ** 2 >= 64) {
              rawDrawPoints.push(curPt);
            }
          }
          drawStrokeState = 'open';
          pendingDraw = null;
          isDrawingTrack = true;
          setActivePreset(null);
          showBannerError(drawError, '');
          if (typeof syncClientLoops === 'function') syncClientLoops();
          scheduleDrawFrame({ validate: true, render: true });
          updateDrawKeyboardStatus();
          return;
        }

        if (!isDrawingTrack) return;
        e.preventDefault();
        if (rawDrawPoints.length >= DRAW_MAX_RAW_POINTS) return;
        const pt = getCanvasWorldCoords(drawCanvas, e.clientX, e.clientY), last = rawDrawPoints[rawDrawPoints.length - 1];
        if (!last || (pt.x - last.x) ** 2 + (pt.y - last.y) ** 2 >= 64) {
          rawDrawPoints.push(pt);
          scheduleDrawFrame({ validate: true, render: true });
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
            pauseOpenDrawStroke();
          } else if (!isPinchingDraw && (drawNeedsZoomUiSync || drawNeedsRender || drawNeedsValidationSync)) {
            cancelScheduledDrawFrame();
            flushDrawFrame();
          }
          return;
        }

        if (drawStrokePausedByPinch) {
          if (drawActivePointers.size === 0) {
            pauseOpenDrawStroke();
          }
          return;
        }

        if (isSinglePanningDraw && e.pointerId === drawPanPointerId) {
          clearSinglePanState();
          if (drawNeedsZoomUiSync || drawNeedsRender || drawNeedsValidationSync) {
            cancelScheduledDrawFrame();
            flushDrawFrame();
          }
          return;
        }

        if (e.pointerId !== drawPointerId) return;

        if (pendingDraw) {
          const tapWorldPt = pendingDraw.startWorldPt;
          pendingDraw = null;
          drawPointerId = null;
          if (drawInteractionMode === 'points' && e.type === 'pointerup' && tapWorldPt) {
            cancelClearConfirm();
            setActivePreset(null);
            showBannerError(drawError, '');
            if (rawDrawPoints.length < DRAW_MAX_RAW_POINTS) {
              const pt = clampDrawWorldPoint(tapWorldPt.x, tapWorldPt.y);
              const last = rawDrawPoints[rawDrawPoints.length - 1];
              if (last && (pt.x - last.x) ** 2 + (pt.y - last.y) ** 2 < 4) {
                updateDrawKeyboardStatus('Klepni jinam pro další bod');
              } else {
                pushDrawUndo(rawDrawPoints);
                isDrawingTrack = false;
                const roundedPt = { x: Math.round(pt.x), y: Math.round(pt.y) };
                rawDrawPoints.push(roundedPt);
                drawCursor.x = roundedPt.x;
                drawCursor.y = roundedPt.y;
                saveDrawDraft();
                refreshDrawValidationAndUI();
                if (typeof syncClientLoops === 'function') syncClientLoops();
                updateDrawKeyboardStatus();
                renderDrawCanvas();
              }
            }
          }
          return;
        }

        if (isDrawingTrack) {
          const canSnapClose = rawDrawPoints.length >= 6 &&
            Math.hypot(
              rawDrawPoints[rawDrawPoints.length - 1].x - rawDrawPoints[0].x,
              rawDrawPoints[rawDrawPoints.length - 1].y - rawDrawPoints[0].y
            ) <= DRAW_SNAP_RADIUS;
          if (canSnapClose) {
            finalizeDrawStroke();
          } else {
            pauseOpenDrawStroke();
          }
        }
      };
      drawCanvas.addEventListener('pointerup', handleDrawPointerEnd);
      drawCanvas.addEventListener('pointercancel', handleDrawPointerEnd);

      drawCanvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const { rect, viewW, viewH, baseScale, scale } = getDrawViewportMetrics(false);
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
        scheduleDrawFrame({ zoomUi: true, render: true });
      }, { passive: false });

      if (undoTrackBtn) {
        undoTrackBtn.addEventListener('click', () => {
          if (drawUndoStack.length === 0) return;
          cancelClearConfirm();
          const prev = popDrawUndoEntry();
          rawDrawPoints = prev ? prev.points : [];
          drawStrokeState = prev ? prev.strokeState : 'empty';
          drawSegmentStartCount = 0;
          isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
          setActivePreset(null);
          saveDrawDraft();
          showBannerError(drawError, '');
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus();
        });
      }

      if (closeLoopBtn) {
        closeLoopBtn.addEventListener('click', () => {
          if (drawStrokeState !== 'open' || rawDrawPoints.length < 6) return;
          cancelClearConfirm();
          pushDrawUndo(rawDrawPoints, 'open');
          finalizeDrawStroke();
          announceStatus('Smyčka tratě uzavřena', 'polite', { key: 'drawCloseLoop', repeat: true });
        });
      }

      if (reverseTrackBtn) {
        reverseTrackBtn.addEventListener('click', () => {
          if (isDrawingTrack || drawStrokeState !== 'closed' || rawDrawPoints.length < 6) return;
          cancelClearConfirm();
          pushDrawUndo(rawDrawPoints, 'closed');
          rawDrawPoints = [rawDrawPoints[0], ...rawDrawPoints.slice(1).reverse()];
          drawStrokeState = 'closed';
          setActivePreset(null);
          saveDrawDraft();
          showBannerError(drawError, '');
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus('Směr jízdy otočen');
          announceStatus('Směr jízdy tratě otočen', 'polite', { key: 'drawReverse', repeat: true });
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
          pushDrawUndo(rawDrawPoints, drawStrokeState);
          rawDrawPoints = [];
          drawStrokeState = 'empty';
          drawSegmentStartCount = 0;
          drawBackdropSuppressed = true;
          isDrawingTrack = false; drawPointerId = null; pendingDraw = null; drawStrokePausedByPinch = false; clearSinglePanState();
          setActivePreset(null);
          clearDrawDraft();
          showBannerError(drawError, '');
          refreshDrawValidationAndUI();
          if (typeof syncClientLoops === 'function') syncClientLoops();
          updateDrawKeyboardStatus('Trať vymazána');
        }
      });

      $('cancelDrawBtn').addEventListener('click', () => {
        cancelClearConfirm();
        releaseTrackSavePending();
        if (isHost) sendMsg({ type: 'editingTrack', editing: false });
        showScreen('lobby', openDrawBtn);
      });

      saveTrackBtn.addEventListener('click', () => {
        if ((typeof isButtonBusy === 'function' && isButtonBusy(saveTrackBtn)) || (typeof trackSavePendingResolve !== 'undefined' && trackSavePendingResolve)) return;
        if (typeof isHost !== 'undefined' && !isHost) {
          return showBannerError(drawError, 'Oprávnění hostitele převzal jiný hráč. Trať teď nemůžeš uložit.');
        }
        if (typeof drawStrokeState !== 'undefined' && drawStrokeState === 'open' && rawDrawPoints.length >= 6 && typeof finalizeDrawStroke === 'function') {
          finalizeDrawStroke();
        } else {
          drawValidation = validateDrawTrack(rawDrawPoints, WORLD_W, WORLD_H, false);
          syncDrawControls();
        }
        if (!drawValidation.ok) {
          return showBannerError(drawError, drawValidation.reason || 'Nejprve nakresli platnou trať nebo vyber některý z F1 okruhů.');
        }
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          recoverConnectionIfNeeded();
          return showBannerError(drawError, 'Spojení se serverem se obnovuje, zkus trať uložit za okamžik.');
        }
        showBannerError(drawError, '');
        const dispatchTrackSave = () => {
          pendingTrackSave = true;
          if (activePresetKey) {
            sendMsg({ type: 'presetTrack', preset: activePresetKey });
          } else {
            sendMsg({ type: 'draw', raw: rawDrawPoints });
          }
        };
        if (typeof runAsyncButtonAction !== 'function') {
          dispatchTrackSave();
          return;
        }
        runAsyncButtonAction(saveTrackBtn, 'Ukládám…', () => new Promise((resolve) => {
          trackSavePendingResolve = resolve;
          clearTimeout(trackSavePendingTimer);
          trackSavePendingTimer = setTimeout(() => {
            trackSavePendingTimer = null;
            releaseTrackSavePending();
            const errTarget = screens.draw && screens.draw.classList.contains('active') ? drawError : lobbyError;
            showBannerError(errTarget, 'Uložení tratě vypršelo. Zkus to znovu.');
          }, WS_ACTION_TIMEOUT_MS);
          dispatchTrackSave();
        }), { shouldDisableAfter: () => !drawValidation.ok || rawDrawPoints.length === 0 });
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

        if (rawDrawPoints.length === 0 && !drawBackdropSuppressed) {
          if (bakedWorldCanvas) {
            ctx.drawImage(bakedWorldCanvas, 0, 0, WORLD_W, WORLD_H);
          } else if (trackData && trackData.center && trackData.center.length >= 3 && typeof drawVectorTrack === 'function') {
            drawVectorTrack(ctx, trackData, lobbyState.weather || 'sunny', lobbyState.biome || 'europe');
          }
        }

        if (rawDrawPoints.length > 0) {
          const isOpenStroke = typeof drawStrokeState !== 'undefined' ? drawStrokeState === 'open' : Boolean(isDrawingTrack);
          const isClosedLoop = (typeof drawStrokeState !== 'undefined' ? drawStrokeState === 'closed' : !isDrawingTrack) && rawDrawPoints.length > 3;
          if (rawDrawPoints.length > 1) {
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.strokeStyle = '#262d38';
            ctx.lineWidth = ROAD_HALF * 2;
            ctx.beginPath();
            ctx.moveTo(rawDrawPoints[0].x, rawDrawPoints[0].y);
            for (let i = 1; i < rawDrawPoints.length; i++) ctx.lineTo(rawDrawPoints[i].x, rawDrawPoints[i].y);
            if (isClosedLoop) ctx.closePath();
            ctx.stroke();

            // Centerline (amber-red if short completed track, golden yellow otherwise)
            const shortOnly = isClosedLoop && drawValidation.tooShort && !drawValidation.crossesSelf && !drawValidation.tooClose;
            ctx.strokeStyle = shortOnly ? '#f87171' : '#eab308';
            ctx.lineWidth = Math.max(4, 3.2 / scale);
            ctx.setLineDash([16, 12]);
            ctx.stroke();
            ctx.setLineDash([]);

            // Highlight crossing / overlapping segments in vivid red
            if (isClosedLoop && drawValidation.smoothCenter && drawValidation.badSmoothSegs) {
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
            } else if (isOpenStroke && drawValidation.badRawSegs) {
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

          // Directional flow chevrons along loop or active stroke
          const flowPts = (isClosedLoop && drawValidation && Array.isArray(drawValidation.smoothCenter) && drawValidation.smoothCenter.length >= 2)
            ? drawValidation.smoothCenter
            : rawDrawPoints;

          const findForwardTangent = (pts) => {
            if (!Array.isArray(pts) || pts.length < 2) return null;
            const origin = pts[0];
            for (let i = 1; i < pts.length; i++) {
              const dx = pts[i].x - origin.x;
              const dy = pts[i].y - origin.y;
              const len = Math.hypot(dx, dy);
              if (len > 1e-4) return { tx: dx / len, ty: dy / len };
            }
            return null;
          };

          const drawFlowChevron = (px, py, tx, ty, size, strokeColor, backingColor, lw) => {
            const nx = -ty, ny = tx;
            const tipX = px + tx * size;
            const tipY = py + ty * size;
            const backX = px - tx * size * 0.62;
            const backY = py - ty * size * 0.62;
            const wing = size * 0.82;
            const lx = backX + nx * wing, ly = backY + ny * wing;
            const rx = backX - nx * wing, ry = backY - ny * wing;
            if (backingColor) {
              ctx.beginPath();
              ctx.moveTo(lx, ly);
              ctx.lineTo(tipX, tipY);
              ctx.lineTo(rx, ry);
              ctx.strokeStyle = backingColor;
              ctx.lineWidth = lw + Math.max(3, 2.4 / scale);
              ctx.stroke();
            }
            ctx.beginPath();
            ctx.moveTo(lx, ly);
            ctx.lineTo(tipX, tipY);
            ctx.lineTo(rx, ry);
            ctx.strokeStyle = strokeColor;
            ctx.lineWidth = lw;
            ctx.stroke();
          };

          if (flowPts.length >= 2) {
            const CHEVRON_STEP = 240;
            const startClearanceSq = 95 * 95;
            const tipClearanceSq = 36 * 36;
            const startRef = flowPts[0];
            const tipRef = flowPts[flowPts.length - 1];
            const segCount = isClosedLoop ? flowPts.length : flowPts.length - 1;
            const chevSize = Math.max(13, Math.min(20, 15 / Math.max(0.75, Math.min(1.4, scale))));
            const chevLw = Math.max(3.5, 3 / scale);
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            let accDist = 0;
            let nextDist = CHEVRON_STEP * 0.5;
            for (let i = 0; i < segCount; i++) {
              const a = flowPts[i];
              const b = flowPts[(i + 1) % flowPts.length];
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const segLen = Math.hypot(dx, dy);
              if (segLen < 1e-4) continue;
              const tx = dx / segLen;
              const ty = dy / segLen;
              while (accDist + segLen >= nextDist) {
                const t = (nextDist - accDist) / segLen;
                const px = a.x + dx * t;
                const py = a.y + dy * t;
                const dStartSq = (px - startRef.x) ** 2 + (py - startRef.y) ** 2;
                const dTipSq = isClosedLoop ? Infinity : ((px - tipRef.x) ** 2 + (py - tipRef.y) ** 2);
                if (dStartSq >= startClearanceSq && dTipSq >= tipClearanceSq) {
                  if (isClosedLoop) {
                    drawFlowChevron(px, py, tx, ty, chevSize, '#f8fafc', 'rgba(15, 23, 42, 0.78)', chevLw);
                  } else {
                    drawFlowChevron(px, py, tx, ty, chevSize * 0.85, 'rgba(248, 250, 252, 0.75)', 'rgba(15, 23, 42, 0.45)', Math.max(2.6, 2.2 / scale));
                  }
                }
                nextDist += CHEVRON_STEP;
              }
              accDist += segLen;
            }
            ctx.restore();
          }

          // Start/finish checkered line + launch arrow for closed loops, or start dot & snap ring while sketching
          const p0 = rawDrawPoints[0];
          const startTan = isClosedLoop ? findForwardTangent(flowPts) : null;
          if (isClosedLoop && startTan) {
            const s0 = flowPts[0];
            const tx = startTan.tx, ty = startTan.ty;
            const nx = -ty, ny = tx;
            const roadWidth = ROAD_HALF * 2;
            const cells = 12;
            const cellH = roadWidth / cells;
            const cellW = 8;

            ctx.save();
            // Two-row checkered start line perpendicular to initial tangent (matches drawVectorTrack)
            for (let r = 0; r < cells; r++) {
              const v0 = -roadWidth * 0.5 + r * cellH;
              const v1 = v0 + cellH + 0.5;
              for (let c = 0; c < 2; c++) {
                const u0 = -cellW + c * cellW;
                const u1 = u0 + cellW;
                ctx.fillStyle = (r + c) % 2 === 0 ? '#f8fafc' : '#0f172a';
                ctx.beginPath();
                ctx.moveTo(s0.x + u0 * tx + v0 * nx, s0.y + u0 * ty + v0 * ny);
                ctx.lineTo(s0.x + u1 * tx + v0 * nx, s0.y + u1 * ty + v0 * ny);
                ctx.lineTo(s0.x + u1 * tx + v1 * nx, s0.y + u1 * ty + v1 * ny);
                ctx.lineTo(s0.x + u0 * tx + v1 * nx, s0.y + u0 * ty + v1 * ny);
                ctx.closePath();
                ctx.fill();
              }
            }

            // High-contrast launch direction arrow just ahead of start line
            const arrowBase = 20;
            const arrowTip = 68;
            const arrowHalfW = 24;
            const notch = 30;
            ctx.beginPath();
            ctx.moveTo(s0.x + arrowTip * tx, s0.y + arrowTip * ty);
            ctx.lineTo(s0.x + arrowBase * tx + arrowHalfW * nx, s0.y + arrowBase * ty + arrowHalfW * ny);
            ctx.lineTo(s0.x + notch * tx, s0.y + notch * ty);
            ctx.lineTo(s0.x + arrowBase * tx - arrowHalfW * nx, s0.y + arrowBase * ty - arrowHalfW * ny);
            ctx.closePath();
            ctx.strokeStyle = '#0f172a';
            ctx.lineWidth = Math.max(5, 3.2 / scale);
            ctx.lineJoin = 'round';
            ctx.stroke();
            ctx.fillStyle = '#22c55e';
            ctx.fill();
            ctx.restore();
          } else {
            const pulse = prefersReducedMotion ? 0.5 : (Math.sin(performance.now() * 0.005) + 1) * 0.5;
            if (isOpenStroke) {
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
              ctx.save();
              ctx.beginPath();
              ctx.arc(p0.x, p0.y, 28, 0, TAU);
              ctx.strokeStyle = 'rgba(248, 113, 113, 0.65)';
              ctx.lineWidth = Math.max(4, 2.5 / scale);
              ctx.stroke();
              ctx.restore();
            }

            ctx.fillStyle = '#ef4444';
            ctx.beginPath();
            ctx.arc(p0.x, p0.y, 13, 0, TAU);
            ctx.fill();
          }

          // Numbered waypoint markers for sparse / keyboard-placed points
          if (rawDrawPoints.length > 1 && rawDrawPoints.length <= 40) {
            ctx.save();
            const markerR = Math.max(12, Math.min(18, 14 / Math.max(0.75, Math.min(1.4, scale))));
            const fontSize = Math.round(markerR * 0.95);
            ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const wpLimit = isOpenStroke ? rawDrawPoints.length - 1 : rawDrawPoints.length;
            for (let i = 1; i < wpLimit; i++) {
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

          // Glowing cyan continuation handle at tail point while stroke is open
          if (isOpenStroke && rawDrawPoints.length >= 2) {
            const pTail = rawDrawPoints[rawDrawPoints.length - 1];
            const pulse = prefersReducedMotion ? 0.5 : (Math.sin(performance.now() * 0.005) + 1) * 0.5;
            const invScale = 1 / Math.max(0.25, scale);
            ctx.save();
            // Outer cyan pulse halo
            ctx.beginPath();
            ctx.arc(pTail.x, pTail.y, Math.max(22, (16 + pulse * 5) * invScale), 0, TAU);
            ctx.fillStyle = `rgba(34, 211, 238, ${0.18 + pulse * 0.16})`;
            ctx.fill();
            // Crisp cyan ring
            ctx.beginPath();
            ctx.arc(pTail.x, pTail.y, Math.max(14, 10 * invScale), 0, TAU);
            ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
            ctx.fill();
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = Math.max(3.5, 2.6 * invScale);
            ctx.stroke();
            // Inner bright cyan core
            ctx.beginPath();
            ctx.arc(pTail.x, pTail.y, Math.max(6.5, 4.8 * invScale), 0, TAU);
            ctx.fillStyle = '#cffafe';
            ctx.fill();

            // Inline label "Pokračuj odtud" when paused between gestures
            if (!isDrawingTrack) {
              const label = 'Pokračuj odtud';
              const fontPx = 11.5 * invScale;
              const padX = 9 * invScale;
              const pillH = 22 * invScale;
              const offsetY = 26 * invScale;
              ctx.font = `700 ${fontPx}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
              const textW = ctx.measureText(label).width;
              const pillW = textW + padX * 2;
              const margin = 8 * invScale;
              const visMinX = WORLD_W * 0.5 + (-viewW * 0.5 - drawPanX) / scale;
              const visMaxX = WORLD_W * 0.5 + (viewW * 0.5 - drawPanX) / scale;
              const visMinY = WORLD_H * 0.5 + (-viewH * 0.5 - drawPanY) / scale;
              const minLabelX = Math.max(ROAD_HALF, visMinX) + pillW * 0.5 + margin;
              const maxLabelX = Math.min(WORLD_W - ROAD_HALF, visMaxX) - pillW * 0.5 - margin;
              const placeBelow = pTail.y - offsetY - pillH < Math.max(ROAD_HALF, visMinY + margin);
              const cxLabel = minLabelX <= maxLabelX
                ? Math.max(minLabelX, Math.min(maxLabelX, pTail.x))
                : (visMinX + visMaxX) * 0.5;
              const cyLabel = placeBelow ? (pTail.y + offsetY + pillH * 0.5) : (pTail.y - offsetY - pillH * 0.5);
              const rx = cxLabel - pillW * 0.5;
              const ry = cyLabel - pillH * 0.5;
              const rad = pillH * 0.5;

              ctx.beginPath();
              ctx.moveTo(rx + rad, ry);
              ctx.lineTo(rx + pillW - rad, ry);
              ctx.arcTo(rx + pillW, ry, rx + pillW, ry + rad, rad);
              ctx.arcTo(rx + pillW, ry + pillH, rx + pillW - rad, ry + pillH, rad);
              ctx.lineTo(rx + rad, ry + pillH);
              ctx.arcTo(rx, ry + pillH, rx, ry + rad, rad);
              ctx.arcTo(rx, ry, rx + rad, ry, rad);
              ctx.closePath();
              ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
              ctx.fill();
              ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
              ctx.lineWidth = Math.max(1.5, 1.4 * invScale);
              ctx.stroke();

              ctx.fillStyle = '#e0f2fe';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(label, cxLabel, cyLabel + 0.5 * invScale);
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

      function getTurfPatternTile() {
        if (turfPatternCanvas) return turfPatternCanvas;
        turfPatternCanvas = document.createElement('canvas'); turfPatternCanvas.width = 256; turfPatternCanvas.height = 256;
        const c = turfPatternCanvas.getContext('2d');
        for (let i = 0; i < 36; i++) {
          const gx = (i * 73) % 256, gy = (i * 137) % 256, rad = 18 + (i % 28);
          const g = c.createRadialGradient(gx, gy, 1, gx, gy, rad);
          g.addColorStop(0, i % 2 === 0 ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.04)');
          g.addColorStop(1, 'rgba(0,0,0,0)');
          c.fillStyle = g; c.beginPath(); c.arc(gx, gy, rad, 0, TAU); c.fill();
        }
        return turfPatternCanvas;
      }

      function getAsphaltPatternTile() {
        if (asphaltPatternCanvas) return asphaltPatternCanvas;
        asphaltPatternCanvas = document.createElement('canvas'); asphaltPatternCanvas.width = 128; asphaltPatternCanvas.height = 128;
        const c = asphaltPatternCanvas.getContext('2d');
        for (let i = 0; i < 260; i++) {
          const x = (i * 53) % 128, y = (i * 97) % 128;
          c.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.09)';
          c.fillRect(x, y, 2, 2);
        }
        return asphaltPatternCanvas;
      }

      function getFloodlightGlowSprite() {
        if (floodlightGlowCanvas) return floodlightGlowCanvas;
        const r = FLOODLIGHT_GLOW_RADIUS;
        const size = r * 2;
        floodlightGlowCanvas = document.createElement('canvas');
        floodlightGlowCanvas.width = size;
        floodlightGlowCanvas.height = size;
        const c = floodlightGlowCanvas.getContext('2d');
        const lg = c.createRadialGradient(r, r, 4, r, r, r);
        lg.addColorStop(0, 'rgba(254,243,199,0.34)');
        lg.addColorStop(1, 'rgba(254,243,199,0)');
        c.fillStyle = lg;
        c.beginPath();
        c.arc(r, r, r, 0, TAU);
        c.fill();
        return floodlightGlowCanvas;
      }

      function ensureTrackCurvature(td) {
        if (!td || !td.center || td.center.length < 3) return null;
        const center = td.center, N = center.length;
        if (bakedTrackCurvSource === td && bakedTrackCurv && bakedTrackCurv.length === N && bakedKerbIndices) {
          return bakedTrackCurv;
        }
        const curv = new Float32Array(N);
        let kerbCount = 0;
        for (let i = 0; i < N; i++) {
          const p0 = center[(i + N - 5) % N], p1 = center[i], p2 = center[(i + 5) % N];
          const a1 = Math.atan2(p1.y - p0.y, p1.x - p0.x), a2 = Math.atan2(p2.y - p1.y, p2.x - p1.x);
          curv[i] = normalizeAngle(a2 - a1);
          if (Math.abs(curv[i]) >= KERB_CURV_THRESH) kerbCount++;
        }
        bakedTrackCurv = curv;
        bakedKerbIndices = new Uint16Array(kerbCount);
        for (let i = 0, k = 0; i < N; i++) {
          if (Math.abs(curv[i]) >= KERB_CURV_THRESH) bakedKerbIndices[k++] = i;
        }
        bakedTrackCurvSource = td;
        return curv;
      }

      function cancelTrackBakeFallbackTimer() {
        if (trackBakeFallbackTimer !== null) {
          clearTimeout(trackBakeFallbackTimer);
          trackBakeFallbackTimer = null;
        }
        trackBakeFallbackKey = null;
      }

      function scheduleDeferredTrackBake(td, weather, biome) {
        if (!td || !td.center || td.center.length < 3) return;
        const w = weather || 'sunny', b = biome || 'europe';
        const key = `${w}|${b}|${WORLD_W}`;
        if (trackBakeFallbackTimer !== null && trackBakeFallbackKey === key) return;
        cancelTrackBakeFallbackTimer();
        trackBakeFallbackKey = key;
        trackBakeFallbackTimer = setTimeout(() => {
          trackBakeFallbackTimer = null;
          const expectedKey = trackBakeFallbackKey;
          trackBakeFallbackKey = null;
          if (!trackData || !trackData.center || trackData.center.length < 3) return;
          const inRaceScreen = Boolean(screens.race && screens.race.classList.contains('active'));
          const inRacePhase = Boolean(serverState && (serverState.phase === 'countdown' || serverState.phase === 'race'));
          if (!inRaceScreen && !inRacePhase && raceAssetBatchBiome !== b) return;
          const curW = (raceMeta.weather || lobbyState.weather) || w;
          const curB = (inRaceScreen ? getActiveBiome() : (raceMeta.biome || raceAssetBatchBiome || lobbyState.biome)) || b;
          const curKey = `${curW}|${curB}|${WORLD_W}`;
          if (expectedKey && curKey !== expectedKey) return;
          if (bakedWorldCanvas && bakedWorldKey === curKey && !bakedWorldDirty) return;
          bakeRealistic3DTrack(trackData, curW, curB);
        }, TRACK_BAKE_FALLBACK_MS);
      }

      function ensureTrackBaked(td, weather, biome, clearSkids = false) {
        if (!td || !td.center || td.center.length < 3) return false;
        if (typeof ensureTrackCurvature === 'function') ensureTrackCurvature(td);
        const w = weather || 'sunny', b = biome || 'europe';
        const key = `${w}|${b}|${WORLD_W}`;
        if (!bakedWorldCanvas || bakedWorldKey !== key || (clearSkids && bakedWorldDirty)) {
          if (typeof hasPendingBiomeAssets === 'function' && hasPendingBiomeAssets(b) && !(bakedWorldCanvas && bakedWorldKey === key && clearSkids && bakedWorldDirty)) {
            if (typeof scheduleDeferredTrackBake === 'function') scheduleDeferredTrackBake(td, w, b);
            return false;
          }
          if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
          bakeRealistic3DTrack(td, w, b);
          return true;
        }
        return false;
      }

      // Bake realistic 3D track with 3 Biomes (europe / desert / monaco), photographic textures, curvature curbs, gravel traps, real top-down props
      function bakeRealistic3DTrack(td, weather, biome) {
        if (!td || !td.center || td.center.length < 3) return;
        if (!bakedWorldCanvas || bakedWorldCanvas.width !== WORLD_W || bakedWorldCanvas.height !== WORLD_H) {
          bakedWorldCanvas = document.createElement('canvas');
          bakedWorldCanvas.width = WORLD_W; bakedWorldCanvas.height = WORLD_H;
        }
        const w = weather || 'sunny', b = biome || 'europe';
        bakedWorldKey = `${w}|${b}|${WORLD_W}`;
        bakedWorldDirty = false;
        if (typeof cancelTrackBakeFallbackTimer === 'function') cancelTrackBakeFallbackTimer();
        const ctx = bakedWorldCanvas.getContext('2d'), center = td.center, N = center.length;
        const tex = IMG_ASSETS.textures, props = IMG_ASSETS.props;
        const ready = img => img && img.complete && img.naturalWidth > 0;

        // 1. Biome background (photographic seamless tile + weather grading)
        const baseTex = b === 'desert' ? tex.sand : (b === 'monaco' ? tex.plaza : tex.grass);
        if (ready(baseTex)) {
          const pat = ctx.createPattern(baseTex, 'repeat');
          if (pat) { ctx.fillStyle = pat; ctx.fillRect(0, 0, WORLD_W, WORLD_H); }
          // Weather & biome color grading
          if (b === 'europe') {
            ctx.fillStyle = w === 'rain' ? 'rgba(8, 22, 16, 0.42)' : (w === 'foggy' ? 'rgba(22, 36, 30, 0.30)' : 'rgba(10, 24, 10, 0.14)');
            ctx.fillRect(0, 0, WORLD_W, WORLD_H);
          } else if (b === 'desert') {
            ctx.fillStyle = w === 'rain' ? 'rgba(30, 22, 14, 0.48)' : 'rgba(26, 20, 14, 0.22)';
            ctx.fillRect(0, 0, WORLD_W, WORLD_H);
          } else if (b === 'monaco') {
            ctx.fillStyle = w === 'rain' ? 'rgba(15, 23, 36, 0.46)' : 'rgba(18, 26, 38, 0.22)';
            ctx.fillRect(0, 0, WORLD_W, WORLD_H);
          }
        } else {
          let bgStops;
          if (b === 'desert') bgStops = w === 'rain' ? ['#4a3723', '#3b2b1a', '#291d11'] : ['#8c6d46', '#735736', '#543f26'];
          else if (b === 'monaco') bgStops = w === 'rain' ? ['#27313d', '#1e2733', '#151c26'] : ['#3a4654', '#2e3845', '#232b36'];
          else bgStops = w === 'rain' ? ['#132a1c', '#0f2317', '#09180f'] : w === 'foggy' ? ['#223829', '#1d3124', '#16271c'] : ['#214d26', '#1b4020', '#122e16'];
          const bgGrad = ctx.createLinearGradient(0, 0, WORLD_W, WORLD_H);
          bgGrad.addColorStop(0, bgStops[0]); bgGrad.addColorStop(0.5, bgStops[1]); bgGrad.addColorStop(1, bgStops[2]);
          ctx.fillStyle = bgGrad; ctx.fillRect(0, 0, WORLD_W, WORLD_H);
          const turfPat = ctx.createPattern(getTurfPatternTile(), 'repeat');
          if (turfPat) { ctx.fillStyle = turfPat; ctx.fillRect(0, 0, WORLD_W, WORLD_H); }
        }

        if (b === 'monaco') {
          // Mediterranean harbor strip along bottom with real water texture & stone quay wall
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(0, WORLD_H * 0.78);
          ctx.quadraticCurveTo(WORLD_W * 0.55, WORLD_H * 0.65, WORLD_W, WORLD_H * 0.72);
          ctx.lineTo(WORLD_W, WORLD_H); ctx.lineTo(0, WORLD_H); ctx.closePath();
          ctx.save();
          ctx.clip();
          if (ready(tex.water)) {
            const wPat = ctx.createPattern(tex.water, 'repeat');
            if (wPat) { ctx.fillStyle = wPat; ctx.fillRect(0, WORLD_H * 0.62, WORLD_W, WORLD_H * 0.40); }
            ctx.fillStyle = w === 'rain' ? 'rgba(8, 28, 48, 0.38)' : 'rgba(6, 36, 60, 0.14)';
            ctx.fillRect(0, WORLD_H * 0.62, WORLD_W, WORLD_H * 0.40);
          } else {
            const seaGrad = ctx.createLinearGradient(0, WORLD_H * 0.62, WORLD_W, WORLD_H);
            seaGrad.addColorStop(0, '#0c4a6e'); seaGrad.addColorStop(1, '#082f49');
            ctx.fillStyle = seaGrad; ctx.fill();
          }
          ctx.restore();
          // Concrete quay seawall border
          ctx.strokeStyle = 'rgba(0,0,0,0.45)'; ctx.lineWidth = 14; ctx.stroke();
          ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 7; ctx.stroke();
          ctx.restore();
        } else if (b === 'europe') {
          // Subtle mowed racetrack lawn stripes (batched into a single fill pass)
          ctx.fillStyle = w === 'sunny' ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.02)';
          ctx.beginPath();
          for (let x = -WORLD_H; x < WORLD_W + WORLD_H; x += 96) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x + 48, 0);
            ctx.lineTo(x + 48 - WORLD_H * 0.35, WORLD_H);
            ctx.lineTo(x - WORLD_H * 0.35, WORLD_H);
            ctx.closePath();
          }
          ctx.fill();
        }

        // Compute or reuse local curvature per point for smart curbs, kerb haptics & gravel traps
        const curv = ensureTrackCurvature(td);

        // 2. Photographic gravel traps on outer side of sharp corners (batched into two paths)
        if (td.left && td.right) {
          const gravPat = ready(tex.gravel) ? ctx.createPattern(tex.gravel, 'repeat') : null;
          const rimPath = new Path2D();
          const gravelPath = new Path2D();
          let hasGravel = false;
          for (let i = 0; i < N; i += 2) {
            if (Math.abs(curv[i]) < 0.16) continue;
            const edge = curv[i] > 0 ? td.right[i] : td.left[i];
            const dx = edge.x - center[i].x, dy = edge.y - center[i].y, dl = Math.hypot(dx, dy) || 1;
            const gx = edge.x + (dx / dl) * 26, gy = edge.y + (dy / dl) * 26;
            rimPath.moveTo(gx + 29, gy);
            rimPath.arc(gx, gy, 29, 0, TAU);
            gravelPath.moveTo(gx + 26, gy);
            gravelPath.arc(gx, gy, 26, 0, TAU);
            hasGravel = true;
          }
          if (hasGravel) {
            ctx.save();
            // Soft dark recessed rim under gravel bed
            ctx.fillStyle = 'rgba(0,0,0,0.28)';
            ctx.fill(rimPath);
            ctx.fillStyle = gravPat || (b === 'monaco' ? 'rgba(71,85,105,0.65)' : (b === 'desert' ? 'rgba(217,179,130,0.45)' : 'rgba(194,178,128,0.52)'));
            ctx.fill(gravelPath);
            ctx.restore();
          }
        }

        const centerPath = new Path2D();
        centerPath.moveTo(center[0].x, center[0].y);
        for (let i = 1; i < N; i++) centerPath.lineTo(center[i].x, center[i].y);
        centerPath.closePath();

        const strokeTrack = (ox, oy, style, width, dash) => {
          ctx.strokeStyle = style;
          ctx.lineWidth = width;
          if (dash) ctx.setLineDash(dash);
          if (ox !== 0 || oy !== 0) {
            ctx.save();
            ctx.translate(ox, oy);
            ctx.stroke(centerPath);
            ctx.restore();
          } else {
            ctx.stroke(centerPath);
          }
          if (dash) ctx.setLineDash([]);
        };

        ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        // Outer barrier shadow & runoff shoulder
        strokeTrack(6, 8, 'rgba(0,0,0,0.52)', (ROAD_HALF + 14) * 2);
        strokeTrack(0, 0, b === 'monaco' ? '#475569' : (b === 'desert' ? '#574635' : '#2d3a31'), (ROAD_HALF + 12) * 2);
        // Continuous barrier rail
        strokeTrack(0, 0, b === 'monaco' ? '#cbd5e1' : '#64748b', (ROAD_HALF + 11.5) * 2);
        strokeTrack(0, 0, b === 'desert' ? '#3f3429' : '#1e293b', (ROAD_HALF + 8.5) * 2);

        // Curvature-aware curbs only in corners (batched into two Path2D strokes)
        const curbA = b === 'monaco' ? '#2563eb' : '#dc2626';
        const curbB = '#f8fafc';
        const curbPathA = new Path2D();
        const curbPathB = new Path2D();
        let hasCurbA = false, hasCurbB = false;
        for (let i = 0; i < N; i++) {
          if (Math.abs(curv[i]) < 0.11) continue;
          const next = (i + 1) % N;
          const useA = ((i >> 1) & 1) === 0;
          const path = useA ? curbPathA : curbPathB;
          if (td.left) {
            path.moveTo(td.left[i].x, td.left[i].y);
            path.lineTo(td.left[next].x, td.left[next].y);
            if (useA) hasCurbA = true; else hasCurbB = true;
          }
          if (td.right) {
            path.moveTo(td.right[i].x, td.right[i].y);
            path.lineTo(td.right[next].x, td.right[next].y);
            if (useA) hasCurbA = true; else hasCurbB = true;
          }
        }
        ctx.lineWidth = 10;
        if (hasCurbA) { ctx.strokeStyle = curbA; ctx.stroke(curbPathA); }
        if (hasCurbB) { ctx.strokeStyle = curbB; ctx.stroke(curbPathB); }

        // Main asphalt base + photographic tarmac texture + rubbered racing groove
        const asphaltBase = w === 'rain' ? '#171d27' : (w === 'foggy' ? '#293140' : (b === 'desert' ? '#1e222b' : '#232936'));
        strokeTrack(0, 0, asphaltBase, ROAD_HALF * 2);
        const aspPat = ready(tex.asphalt) ? ctx.createPattern(tex.asphalt, 'repeat') : ctx.createPattern(getAsphaltPatternTile(), 'repeat');
        if (aspPat) strokeTrack(0, 0, aspPat, ROAD_HALF * 1.98);
        if (w === 'rain') strokeTrack(0, 0, 'rgba(10,16,28,0.34)', ROAD_HALF * 1.98);
        strokeTrack(-2, -2, w === 'rain' ? 'rgba(148,163,184,0.16)' : 'rgba(255,255,255,0.045)', ROAD_HALF * 1.32);
        strokeTrack(0, 0, 'rgba(8,12,20,0.40)', ROAD_HALF * 0.60);
        if (w === 'rain') strokeTrack(6, -4, 'rgba(186,230,253,0.18)', ROAD_HALF * 0.38, [45, 70]);

        // Crisp white track limits
        if (td.left && td.right && td.left.length > 2) {
          ctx.strokeStyle = w === 'rain' ? 'rgba(226,232,240,0.65)' : 'rgba(248,250,252,0.86)';
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          for (const edge of [td.left, td.right]) {
            ctx.moveTo(edge[0].x, edge[0].y);
            for (let i = 1; i < edge.length; i++) ctx.lineTo(edge[i].x, edge[i].y);
            ctx.closePath();
          }
          ctx.stroke();
        }

        // Starting grid boxes painted on asphalt behind start line (batched into 1 stroke)
        if (td.left && td.right) {
          const rowBehind = (N - 16) % N;
          const lats = [-42, -14, 14, 42];
          ctx.strokeStyle = 'rgba(248,250,252,0.75)'; ctx.lineWidth = 2;
          ctx.beginPath();
          for (const rowIdx of [0, rowBehind]) {
            const cPt = center[rowIdx], nPt = center[(rowIdx + 1) % N];
            const ang = Math.atan2(nPt.y - cPt.y, nPt.x - cPt.x);
            const tx = Math.cos(ang), ty = Math.sin(ang);
            for (const lat of lats) {
              const bx = cPt.x - ty * lat - tx * 8, by = cPt.y + tx * lat - ty * 8;
              ctx.moveTo(bx + 10 * tx + 8 * ty, by + 10 * ty - 8 * tx);
              ctx.lineTo(bx + 14 * tx + 8 * ty, by + 14 * ty - 8 * tx);
              ctx.lineTo(bx + 14 * tx - 8 * ty, by + 14 * ty + 8 * tx);
              ctx.lineTo(bx + 10 * tx - 8 * ty, by + 10 * ty + 8 * tx);
            }
          }
          ctx.stroke();
        }

        // Start/finish checkered line & gantry
        if (td.left && td.right && td.left[0] && td.right[0]) {
          const l0 = td.left[0], r0 = td.right[0], c0 = center[0], c1 = center[1];
          const roadWidth = Math.hypot(r0.x - l0.x, r0.y - l0.y), cellH = roadWidth / 16;
          ctx.save(); ctx.translate(c0.x, c0.y); ctx.rotate(Math.atan2(c1.y - c0.y, c1.x - c0.x));
          for (let r = 0; r < 16; r++) for (let c = 0; c < 2; c++) {
            ctx.fillStyle = (r + c) % 2 === 0 ? '#f8fafc' : '#0f172a';
            ctx.fillRect(-7 + c * 7, -roadWidth / 2 + r * cellH, 7, cellH + 0.5);
          }
          ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.fillRect(-14, -roadWidth / 2 - 8, 12, roadWidth + 16);
          ctx.fillStyle = '#334155'; ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 1.5;
          for (const py of [-roadWidth / 2 - 14, roadWidth / 2 + 2]) { ctx.fillRect(-8, py, 16, 12); ctx.strokeRect(-8, py, 16, 12); }
          const bg = ctx.createLinearGradient(-7, 0, 7, 0);
          bg.addColorStop(0, '#1e293b'); bg.addColorStop(0.5, '#64748b'); bg.addColorStop(1, '#0f172a');
          ctx.fillStyle = bg; ctx.fillRect(-6, -roadWidth / 2 - 10, 12, roadWidth + 20);
          ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.strokeRect(-6, -roadWidth / 2 - 10, 12, roadWidth + 20);
          for (let k = -2; k <= 2; k++) {
            ctx.fillStyle = '#090d16'; ctx.fillRect(-4, k * 14 - 4, 8, 8);
            ctx.fillStyle = '#e11d2e'; ctx.beginPath(); ctx.arc(1, k * 14, 2.5, 0, TAU); ctx.fill();
          }
          ctx.restore();
        }

        // Biome decorations (photographic top-down trees, palms, floodlights, yachts & rooftops)
        // Precompute coarse spatial grid for O(1) exact prop-to-road proximity checks (cellSize 150 > sqrt(21500))
        const propCellSize = 150;
        const propGridCols = Math.ceil(WORLD_W / propCellSize);
        const propGridRows = Math.ceil(WORLD_H / propCellSize);
        const propRoadGrid = new Array(propGridCols * propGridRows);
        for (let ci = 0; ci < N; ci += 3) {
          const cx = Math.max(0, Math.min(propGridCols - 1, Math.floor(center[ci].x / propCellSize)));
          const cy = Math.max(0, Math.min(propGridRows - 1, Math.floor(center[ci].y / propCellSize)));
          const cellIdx = cy * propGridCols + cx;
          if (!propRoadGrid[cellIdx]) propRoadGrid[cellIdx] = [ci];
          else propRoadGrid[cellIdx].push(ci);
        }

        const floodlightGlowSprite = b === 'desert' ? getFloodlightGlowSprite() : null;
        const floodlightPolePath = b === 'desert' ? new Path2D() : null;
        const floodlightBulbPath = b === 'desert' ? new Path2D() : null;
        const propShadowPath = (b === 'europe' || b === 'desert') ? new Path2D() : null;
        const deferredProps = (b === 'europe' || b === 'desert') ? [] : null;
        let hasFloodlights = false;
        let hasPropShadows = false;

        const step = b === 'europe' ? 92 : 112;
        for (let gx = 58; gx < WORLD_W - 58; gx += step) {
          for (let gy = 58; gy < WORLD_H - 58; gy += step) {
            const h = Math.abs((gx * 73856093) ^ (gy * 19349663));
            const threshold = b === 'europe' ? 38 : 30;
            if (h % 100 >= threshold) continue;
            // Deterministic organic jitter so props never look grid-aligned
            const px = gx + (((h >> 3) % 44) - 22);
            const py = gy + (((h >> 8) % 44) - 22);
            let nearRoad = false;
            const pcx = Math.max(0, Math.min(propGridCols - 1, Math.floor(px / propCellSize)));
            const pcy = Math.max(0, Math.min(propGridRows - 1, Math.floor(py / propCellSize)));
            const minNy = pcy > 0 ? pcy - 1 : 0;
            const maxNy = pcy < propGridRows - 1 ? pcy + 1 : propGridRows - 1;
            const minNx = pcx > 0 ? pcx - 1 : 0;
            const maxNx = pcx < propGridCols - 1 ? pcx + 1 : propGridCols - 1;
            for (let ny = minNy; ny <= maxNy && !nearRoad; ny++) {
              const rowBase = ny * propGridCols;
              for (let nx = minNx; nx <= maxNx && !nearRoad; nx++) {
                const cell = propRoadGrid[rowBase + nx];
                if (!cell) continue;
                for (let k = 0; k < cell.length; k++) {
                  const pt = center[cell[k]];
                  const dx = pt.x - px, dy = pt.y - py;
                  if (dx * dx + dy * dy < 21500) { nearRoad = true; break; }
                }
              }
            }
            if (nearRoad) continue;
            const rot = ((h >> 12) % 360) * (Math.PI / 180);
            const scale = 0.78 + ((h >> 6) % 42) / 100;

            if (b === 'europe') {
              const treeImg = ((h & 3) === 0 ? props.tree2 : props.tree1);
              const sz = 66 * scale;
              // Soft directional ground shadow (batched into single fill pass)
              const sx = px + 7 * scale, sy = py + 9 * scale, rx = sz * 0.42, ry = sz * 0.36;
              propShadowPath.moveTo(sx + rx * Math.cos(0.25), sy + rx * Math.sin(0.25));
              propShadowPath.ellipse(sx, sy, rx, ry, 0.25, 0, TAU);
              hasPropShadows = true;
              deferredProps.push({ img: ready(treeImg) ? treeImg : null, px, py, rot, sz, scale });
            } else if (b === 'desert') {
              if ((h & 3) === 0 && ready(props.palm)) {
                const sz = 62 * scale;
                const sx = px + 8 * scale, sy = py + 10 * scale, rx = sz * 0.38, ry = sz * 0.30;
                propShadowPath.moveTo(sx + rx * Math.cos(0.3), sy + rx * Math.sin(0.3));
                propShadowPath.ellipse(sx, sy, rx, ry, 0.3, 0, TAU);
                hasPropShadows = true;
                deferredProps.push({ img: props.palm, px, py, rot, sz, scale });
              } else {
                // Stadium floodlight tower & warm pool of light (cached glow sprite + batched poles/bulbs)
                ctx.drawImage(floodlightGlowSprite, px - FLOODLIGHT_GLOW_RADIUS, py - FLOODLIGHT_GLOW_RADIUS);
                floodlightPolePath.moveTo(px + 5.5, py);
                floodlightPolePath.arc(px, py, 5.5, 0, TAU);
                floodlightBulbPath.moveTo(px + 3, py);
                floodlightBulbPath.arc(px, py, 3, 0, TAU);
                hasFloodlights = true;
              }
            } else if (b === 'monaco') {
              if (py > WORLD_H * 0.77) {
                const yw = 70 * scale, yh = 35 * scale;
                const yRot = 0.08 + (((h >> 5) % 24) - 12) * 0.015;
                if (ready(props.yacht)) {
                  ctx.save(); ctx.translate(px, py); ctx.rotate(yRot);
                  ctx.fillStyle = 'rgba(2, 18, 36, 0.42)';
                  ctx.beginPath(); ctx.ellipse(4, 6, yw * 0.48, yh * 0.42, 0, 0, TAU); ctx.fill();
                  ctx.drawImage(props.yacht, -yw / 2, -yh / 2, yw, yh);
                  ctx.restore();
                } else {
                  ctx.fillStyle = '#f8fafc'; ctx.beginPath(); ctx.ellipse(px, py, 20, 7, 0.15, 0, TAU); ctx.fill();
                }
              } else if ((h & 3) === 0 && ready(props.palm)) {
                const sz = 54 * scale;
                ctx.fillStyle = 'rgba(0,0,0,0.34)';
                ctx.beginPath(); ctx.ellipse(px + 6, py + 8, sz * 0.36, sz * 0.30, 0.2, 0, TAU); ctx.fill();
                ctx.save(); ctx.translate(px, py); ctx.rotate(rot);
                ctx.drawImage(props.palm, -sz / 2, -sz / 2, sz, sz);
                ctx.restore();
              } else if (ready(props.building)) {
                const bsz = 76 * scale;
                const bRot = ((h >> 10) & 3) * (Math.PI / 2);
                ctx.save(); ctx.translate(px, py); ctx.rotate(bRot);
                ctx.fillStyle = 'rgba(0,0,0,0.42)';
                ctx.fillRect(-bsz * 0.39 + 8, -bsz * 0.33 + 10, bsz * 0.78, bsz * 0.66);
                ctx.drawImage(props.building, -bsz / 2, -bsz / 2, bsz, bsz);
                ctx.restore();
              } else {
                ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(px - 18, py - 12, 42, 30);
                ctx.fillStyle = '#64748b'; ctx.fillRect(px - 22, py - 16, 42, 30);
              }
            }
          }
        }

        if (hasPropShadows) {
          ctx.fillStyle = b === 'europe' ? 'rgba(0,0,0,0.38)' : 'rgba(0,0,0,0.34)';
          ctx.fill(propShadowPath);
          let fallbackTreePath = null;
          for (let i = 0; i < deferredProps.length; i++) {
            const p = deferredProps[i];
            if (p.img) {
              ctx.save(); ctx.translate(p.px, p.py); ctx.rotate(p.rot);
              ctx.drawImage(p.img, -p.sz / 2, -p.sz / 2, p.sz, p.sz);
              ctx.restore();
            } else {
              if (!fallbackTreePath) fallbackTreePath = new Path2D();
              const tr = 20 * p.scale;
              fallbackTreePath.moveTo(p.px + tr, p.py);
              fallbackTreePath.arc(p.px, p.py, tr, 0, TAU);
            }
          }
          if (fallbackTreePath) {
            ctx.fillStyle = '#14532d';
            ctx.fill(fallbackTreePath);
          }
        }

        if (hasFloodlights) {
          ctx.fillStyle = '#e2e8f0';
          ctx.fill(floodlightPolePath);
          ctx.fillStyle = '#fef08a';
          ctx.fill(floodlightBulbPath);
        }

        // Desert night vignette
        if (b === 'desert') {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
          ctx.fillRect(0, 0, WORLD_W, WORLD_H);
        }
        ctx.restore();
      }

      function drawVectorTrack(ctx, td, weather, biome) {
        if (!ctx) return;
        const w = weather || 'sunny', b = biome || 'europe';
        let bgStops;
        if (b === 'desert') bgStops = w === 'rain' ? ['#4a3723', '#3b2b1a', '#291d11'] : ['#8c6d46', '#735736', '#543f26'];
        else if (b === 'monaco') bgStops = w === 'rain' ? ['#27313d', '#1e2733', '#151c26'] : ['#3a4654', '#2e3845', '#232b36'];
        else bgStops = w === 'rain' ? ['#132a1c', '#0f2317', '#09180f'] : w === 'foggy' ? ['#223829', '#1d3124', '#16271c'] : ['#214d26', '#1b4020', '#122e16'];
        const bgGrad = ctx.createLinearGradient(0, 0, WORLD_W, WORLD_H);
        bgGrad.addColorStop(0, bgStops[0]);
        bgGrad.addColorStop(0.5, bgStops[1]);
        bgGrad.addColorStop(1, bgStops[2]);
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, WORLD_W, WORLD_H);

        if (b === 'monaco') {
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(0, WORLD_H * 0.78);
          ctx.quadraticCurveTo(WORLD_W * 0.55, WORLD_H * 0.65, WORLD_W, WORLD_H * 0.72);
          ctx.lineTo(WORLD_W, WORLD_H);
          ctx.lineTo(0, WORLD_H);
          ctx.closePath();
          const seaGrad = ctx.createLinearGradient(0, WORLD_H * 0.62, WORLD_W, WORLD_H);
          seaGrad.addColorStop(0, w === 'rain' ? '#0a3a56' : '#0c4a6e');
          seaGrad.addColorStop(1, '#082f49');
          ctx.fillStyle = seaGrad;
          ctx.fill();
          ctx.strokeStyle = 'rgba(0,0,0,0.45)'; ctx.lineWidth = 14; ctx.stroke();
          ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 7; ctx.stroke();
          ctx.restore();
        } else if (b === 'europe') {
          ctx.fillStyle = w === 'sunny' ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.02)';
          ctx.beginPath();
          for (let x = -WORLD_H; x < WORLD_W + WORLD_H; x += 96) {
            ctx.moveTo(x, 0); ctx.lineTo(x + 48, 0);
            ctx.lineTo(x + 48 - WORLD_H * 0.35, WORLD_H); ctx.lineTo(x - WORLD_H * 0.35, WORLD_H);
            ctx.closePath();
          }
          ctx.fill();
        }

        const center = td && td.center;
        if (!center || center.length < 3) return;
        const N = center.length;
        const strokeTrack = (ox, oy, style, width) => {
          ctx.beginPath();
          ctx.moveTo(center[0].x + ox, center[0].y + oy);
          for (let i = 1; i < N; i++) ctx.lineTo(center[i].x + ox, center[i].y + oy);
          ctx.closePath();
          ctx.strokeStyle = style;
          ctx.lineWidth = width;
          ctx.stroke();
        };

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // Outer barrier shadow & runoff shoulder
        strokeTrack(6, 8, 'rgba(0,0,0,0.45)', (ROAD_HALF + 14) * 2);
        strokeTrack(0, 0, b === 'monaco' ? '#cbd5e1' : '#64748b', (ROAD_HALF + 11.5) * 2);
        strokeTrack(0, 0, b === 'desert' ? '#3f3429' : '#1e293b', (ROAD_HALF + 8.5) * 2);

        // Curvature-aware curbs in corners (batched into 2 strokes)
        if (td.left && td.right && td.left.length === N && td.right.length === N) {
          const curbA = b === 'monaco' ? '#2563eb' : '#dc2626';
          const curbB = '#f8fafc';
          const hasPath2D = typeof Path2D === 'function';
          const curbPathA = hasPath2D ? new Path2D() : null;
          const curbPathB = hasPath2D ? new Path2D() : null;
          let hasCurbA = false, hasCurbB = false;
          ctx.lineWidth = 10;
          for (let i = 0; i < N; i++) {
            const p0 = center[(i + N - 5) % N], p1 = center[i], p2 = center[(i + 5) % N];
            const a1 = Math.atan2(p1.y - p0.y, p1.x - p0.x), a2 = Math.atan2(p2.y - p1.y, p2.x - p1.x);
            let da = a2 - a1;
            while (da > Math.PI) da -= TAU;
            while (da < -Math.PI) da += TAU;
            if (Math.abs(da) < 0.11) continue;
            const next = (i + 1) % N;
            const useA = ((i >> 1) & 1) === 0;
            if (hasPath2D) {
              const path = useA ? curbPathA : curbPathB;
              path.moveTo(td.left[i].x, td.left[i].y); path.lineTo(td.left[next].x, td.left[next].y);
              path.moveTo(td.right[i].x, td.right[i].y); path.lineTo(td.right[next].x, td.right[next].y);
              if (useA) hasCurbA = true; else hasCurbB = true;
            } else {
              ctx.strokeStyle = useA ? curbA : curbB;
              ctx.beginPath(); ctx.moveTo(td.left[i].x, td.left[i].y); ctx.lineTo(td.left[next].x, td.left[next].y); ctx.stroke();
              ctx.beginPath(); ctx.moveTo(td.right[i].x, td.right[i].y); ctx.lineTo(td.right[next].x, td.right[next].y); ctx.stroke();
            }
          }
          if (hasPath2D) {
            if (hasCurbA) { ctx.strokeStyle = curbA; ctx.stroke(curbPathA); }
            if (hasCurbB) { ctx.strokeStyle = curbB; ctx.stroke(curbPathB); }
          }
        }

        // Main asphalt road & racing groove
        const asphaltBase = w === 'rain' ? '#171d27' : (w === 'foggy' ? '#293140' : (b === 'desert' ? '#1e222b' : '#232936'));
        strokeTrack(0, 0, asphaltBase, ROAD_HALF * 2);
        strokeTrack(0, 0, 'rgba(8,12,20,0.34)', ROAD_HALF * 0.6);

        // White track limits
        if (td.left && td.right && td.left.length > 2) {
          ctx.strokeStyle = w === 'rain' ? 'rgba(226,232,240,0.65)' : 'rgba(248,250,252,0.86)';
          ctx.lineWidth = 2.6;
          for (const edge of [td.left, td.right]) {
            ctx.beginPath();
            ctx.moveTo(edge[0].x, edge[0].y);
            for (let i = 1; i < edge.length; i++) ctx.lineTo(edge[i].x, edge[i].y);
            ctx.closePath();
            ctx.stroke();
          }
        }

        // Start/finish checkered line
        const c0 = center[0], c1 = center[1];
        const roadWidth = (td.left && td.right && td.left[0] && td.right[0])
          ? Math.hypot(td.right[0].x - td.left[0].x, td.right[0].y - td.left[0].y)
          : ROAD_HALF * 2;
        const cells = 12, cellH = roadWidth / cells;
        ctx.save();
        ctx.translate(c0.x, c0.y);
        ctx.rotate(Math.atan2(c1.y - c0.y, c1.x - c0.x));
        for (let r = 0; r < cells; r++) {
          for (let c = 0; c < 2; c++) {
            ctx.fillStyle = (r + c) % 2 === 0 ? '#f8fafc' : '#0f172a';
            ctx.fillRect(-8 + c * 8, -roadWidth / 2 + r * cellH, 8, cellH + 0.5);
          }
        }
        ctx.restore();

        if (b === 'desert') {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
          ctx.fillRect(0, 0, WORLD_W, WORLD_H);
        }
        ctx.restore();
      }

      function drawTrackPreview(canvas, td) {
        const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Number(window.devicePixelRatio) : 1;
        const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, 2) : 1;
        const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
        const cssW = (rect && rect.width > 0) ? rect.width : (canvas.clientWidth > 0 ? canvas.clientWidth : 340);
        const cssH = (rect && rect.height > 0) ? rect.height : (canvas.clientHeight > 0 ? canvas.clientHeight : Math.round(cssW * 9 / 16));
        const targetW = Math.max(1, Math.round(cssW * dpr));
        const targetH = Math.max(1, Math.round(cssH * dpr));
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#14361d'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (!td || !td.center) {
          const emptyLabel = 'Náhled závodní tratě: trať zatím není nakreslena';
          canvas.setAttribute('aria-label', emptyLabel);
          canvas.textContent = emptyLabel;
          return;
        }
        if (typeof drawVectorTrack === 'function') {
          ctx.save();
          ctx.scale(canvas.width / WORLD_W, canvas.height / WORLD_H);
          drawVectorTrack(ctx, td, lobbyState.weather || 'sunny', lobbyState.biome || 'europe');
          ctx.restore();
        }
        const biomeName = BIOME_NAMES[lobbyState.biome] || 'Evropa';
        const lenPart = Number.isFinite(td.length) ? `, délka ${Math.round(td.length)} m` : '';
        const readyLabel = `Náhled závodní tratě: připravena, biom ${biomeName}${lenPart}`;
        canvas.setAttribute('aria-label', readyLabel);
        canvas.textContent = readyLabel;
      }
      drawTrackPreview(lobbyTrackCanvas, null);

      // Steering & Gas input (send only on change + 4 Hz keepalive)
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
      var steeringLayoutCache = {
        valid: false,
        wheelSize: 140,
        wheelLeft: 0,
        wheelTop: 0,
        hudBottom: 0,
        cueLeft: 0,
        cueTop: 0,
        cueWidth: 0,
        cueHeight: 0,
        compassLeft: 0,
        compassTop: 0
      };
      function clearSteeringTransforms() {
        if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.style) {
          steeringWheel.style.transform = '';
        }
        if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.style) {
          wheelModeCue.style.transform = '';
        }
        if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && wheelCompassCue.style) {
          wheelCompassCue.style.transform = '';
        }
      }
      function getHudBarBottom() {
        const bar = (screens && screens.race && typeof screens.race.querySelector === 'function')
          ? screens.race.querySelector('.hud-bar')
          : (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('#raceScreen .hud-bar') : null);
        if (!bar || typeof bar.getBoundingClientRect !== 'function') return 0;
        const rect = bar.getBoundingClientRect();
        return (Number.isFinite(rect.bottom) && rect.bottom > 0) ? rect.bottom : 0;
      }
      function refreshArrowObstacleRects() {
        if (typeof arrowObstacleRects === 'undefined') return [];
        if (typeof screens === 'undefined' || !screens || !screens.race || !screens.race.classList || !screens.race.classList.contains('active')) {
          arrowObstacleRects.length = 0;
          return arrowObstacleRects;
        }
        const canvasEl = typeof raceCanvas !== 'undefined'
          ? raceCanvas
          : (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById('raceCanvas') : null);
        if (!canvasEl || typeof canvasEl.getBoundingClientRect !== 'function') {
          arrowObstacleRects.length = 0;
          return arrowObstacleRects;
        }
        const canvasRect = canvasEl.getBoundingClientRect();
        if (!canvasRect || !Number.isFinite(canvasRect.width) || !Number.isFinite(canvasRect.height) || canvasRect.width <= 0 || canvasRect.height <= 0) {
          arrowObstacleRects.length = 0;
          return arrowObstacleRects;
        }
        const cw = canvasRect.width;
        const ch = canvasRect.height;
        const hudTopEl = typeof screens.race.querySelector === 'function'
          ? screens.race.querySelector('.hud-top')
          : (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('#raceScreen .hud-top') : null);
        const byId = (id) => (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null);
        const minimapEl = typeof minimapCanvas !== 'undefined' ? minimapCanvas : byId('minimapCanvas');
        const lbEl = typeof leaderboardEl !== 'undefined' ? leaderboardEl : byId('leaderboard');
        const menuBtnEl = typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : byId('raceMenuBtn');
        const wheelEl = typeof steeringWheel !== 'undefined' ? steeringWheel : byId('steeringWheel');
        const gasEl = typeof gasPedal !== 'undefined' ? gasPedal : byId('gasPedal');
        const candidates = [hudTopEl, minimapEl, lbEl, menuBtnEl, wheelEl, gasEl];
        const getStyle = typeof getComputedStyle === 'function' ? getComputedStyle : null;
        let count = 0;
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          if (!el || el.hidden || typeof el.getBoundingClientRect !== 'function') continue;
          if (getStyle) {
            const cs = getStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue;
          }
          const rect = el.getBoundingClientRect();
          if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) continue;
          const left = Math.max(0, rect.left - canvasRect.left);
          const top = Math.max(0, rect.top - canvasRect.top);
          const right = Math.min(cw, rect.right - canvasRect.left);
          const bottom = Math.min(ch, rect.bottom - canvasRect.top);
          if (!(right > left) || !(bottom > top)) continue;
          let slot = arrowObstaclePool[count];
          if (!slot) {
            slot = { left: 0, top: 0, right: 0, bottom: 0 };
            arrowObstaclePool[count] = slot;
          }
          slot.left = left;
          slot.top = top;
          slot.right = right;
          slot.bottom = bottom;
          arrowObstacleRects[count++] = slot;
        }
        arrowObstacleRects.length = count;
        return arrowObstacleRects;
      }
      function refreshSteeringLayoutCache() {
        if (!steeringLayoutCache) return null;
        if (screens && screens.race && screens.race.classList && !screens.race.classList.contains('active')) {
          steeringLayoutCache.valid = false;
          return steeringLayoutCache;
        }
        clearSteeringTransforms();
        if (typeof steeringWheel !== 'undefined' && steeringWheel && typeof steeringWheel.getBoundingClientRect === 'function') {
          const wheelRect = steeringWheel.getBoundingClientRect();
          if (wheelRect && wheelRect.width > 0) {
            cachedWheelSize = wheelRect.width;
            steeringLayoutCache.wheelSize = wheelRect.width;
            steeringLayoutCache.wheelLeft = Number.isFinite(wheelRect.left) ? wheelRect.left : 0;
            steeringLayoutCache.wheelTop = Number.isFinite(wheelRect.top) ? wheelRect.top : 0;
            steeringLayoutCache.valid = true;
          }
        }
        steeringLayoutCache.hudBottom = getHudBarBottom();
        if (typeof wheelModeCue !== 'undefined' && wheelModeCue && typeof wheelModeCue.getBoundingClientRect === 'function') {
          const cueRect = wheelModeCue.getBoundingClientRect();
          if (cueRect && Number.isFinite(cueRect.width) && cueRect.width > 0 && Number.isFinite(cueRect.height) && cueRect.height > 0) {
            steeringLayoutCache.cueWidth = cueRect.width;
            steeringLayoutCache.cueHeight = cueRect.height;
            steeringLayoutCache.cueLeft = Number.isFinite(cueRect.left) ? cueRect.left : 0;
            steeringLayoutCache.cueTop = Number.isFinite(cueRect.top) ? cueRect.top : 0;
          } else {
            steeringLayoutCache.cueWidth = 0;
            steeringLayoutCache.cueHeight = 0;
            steeringLayoutCache.cueLeft = steeringLayoutCache.wheelLeft;
            steeringLayoutCache.cueTop = steeringLayoutCache.wheelTop;
          }
        }
        if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && typeof wheelCompassCue.getBoundingClientRect === 'function') {
          const compassRect = wheelCompassCue.getBoundingClientRect();
          if (compassRect && Number.isFinite(compassRect.left) && Number.isFinite(compassRect.top) && (compassRect.width > 0 || compassRect.height > 0)) {
            steeringLayoutCache.compassLeft = compassRect.left;
            steeringLayoutCache.compassTop = compassRect.top;
          } else {
            steeringLayoutCache.compassLeft = steeringLayoutCache.wheelLeft;
            steeringLayoutCache.compassTop = steeringLayoutCache.wheelTop;
          }
        } else {
          steeringLayoutCache.compassLeft = steeringLayoutCache.wheelLeft;
          steeringLayoutCache.compassTop = steeringLayoutCache.wheelTop;
        }
        return steeringLayoutCache;
      }
      let lastSteeringZoneTopPx = -1;
      function syncSteeringZoneTop() {
        if (!screens || !screens.race || !screens.race.classList.contains('active')) return;
        const hudBottom = getHudBarBottom();
        const nextTopPx = Math.ceil(hudBottom);
        if (nextTopPx > 0 && nextTopPx !== lastSteeringZoneTopPx) {
          lastSteeringZoneTopPx = nextTopPx;
          screens.race.style.setProperty('--steering-zone-top', `${nextTopPx}px`);
        }
        if (typeof refreshArrowObstacleRects === 'function') refreshArrowObstacleRects();
        if (steeringLayoutCache) {
          steeringLayoutCache.hudBottom = hudBottom;
        }
      }
      if (typeof ResizeObserver === 'function' && screens.race) {
        const hudBarObserveTarget = screens.race.querySelector('.hud-bar');
        const hudTopObserveTarget = screens.race.querySelector('.hud-top');
        const lbObserveTarget = typeof leaderboardEl !== 'undefined' ? leaderboardEl : null;
        if (hudBarObserveTarget || hudTopObserveTarget || lbObserveTarget) {
          const lastHudBlockSizes = new WeakMap();
          let lastHudBarBlockSize = -1;
          const hudBarResizeObserver = new ResizeObserver((entries) => {
            let changed = false;
            for (let i = 0; i < entries.length; i++) {
              const entry = entries[i];
              let nextBlockSize = -1;
              if (entry.borderBoxSize && entry.borderBoxSize.length > 0) {
                nextBlockSize = Math.round(entry.borderBoxSize[0].blockSize);
              } else if (entry.contentRect) {
                nextBlockSize = Math.round(entry.contentRect.height);
              }
              const target = entry.target || hudBarObserveTarget;
              const prevSize = target ? (lastHudBlockSizes.has(target) ? lastHudBlockSizes.get(target) : -1) : lastHudBarBlockSize;
              if (nextBlockSize > 0 && nextBlockSize === prevSize) continue;
              if (nextBlockSize > 0) {
                if (target) lastHudBlockSizes.set(target, nextBlockSize);
                if (!target || target === hudBarObserveTarget) lastHudBarBlockSize = nextBlockSize;
              }
              changed = true;
            }
            if (!changed) return;
            syncSteeringZoneTop();
            if (typeof refreshArrowObstacleRects === 'function') refreshArrowObstacleRects();
            if (steeringPointerId === null) refreshSteeringLayoutCache();
          });
          if (hudBarObserveTarget) hudBarResizeObserver.observe(hudBarObserveTarget);
          if (hudTopObserveTarget) hudBarResizeObserver.observe(hudTopObserveTarget);
          if (lbObserveTarget) hudBarResizeObserver.observe(lbObserveTarget);
        }
      }
      function positionFloatingWheel(cx, cy) {
        if (!steeringLayoutCache.valid) {
          refreshSteeringLayoutCache();
        }
        const wheelSize = cachedWheelSize > 0 ? cachedWheelSize : (steeringLayoutCache.wheelSize > 0 ? steeringLayoutCache.wheelSize : 140);
        const half = wheelSize / 2, margin = 8;
        const { width: viewW, height: viewH } = getActiveViewportSize();
        const hudBottom = steeringLayoutCache.hudBottom;
        const safeTop = Math.max(margin, hudBottom + margin);
        const oneThumbActive = Boolean(screens && screens.race && screens.race.classList.contains('one-thumb-active'));
        const cueHeight = steeringLayoutCache.cueHeight;
        const cueWidth = steeringLayoutCache.cueWidth;
        const cueOffset = cueHeight > 0 ? Math.ceil(cueHeight) + 6 : 30;
        const cueHalfW = cueWidth > 0 ? Math.max(60, cueWidth / 2 + 8) : 96;
        const minWheelTop = oneThumbActive ? (safeTop + cueOffset) : safeTop;
        const minY = minWheelTop + half;
        const maxX = Math.max(half + margin, viewW - half - margin);
        const maxY = Math.max(minY, viewH - half - margin);
        const clampedX = Math.min(maxX, Math.max(half + margin, cx));
        const clampedY = Math.min(maxY, Math.max(minY, cy));
        const leftPx = Number((clampedX - half).toFixed(1));
        const topPx = Number((clampedY - half).toFixed(1));
        const wheelDx = Number((leftPx - steeringLayoutCache.wheelLeft).toFixed(1));
        const wheelDy = Number((topPx - steeringLayoutCache.wheelTop).toFixed(1));
        steeringWheel.style.transform = `translate3d(${wheelDx.toFixed(1)}px, ${wheelDy.toFixed(1)}px, 0)`;
        if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.style) {
          const cueTop = Math.max(safeTop, topPx - cueOffset);
          const cueMinX = Math.min(viewW / 2, cueHalfW + margin);
          const cueMaxX = Math.max(viewW / 2, viewW - cueHalfW - margin);
          const cueCenterX = Math.min(cueMaxX, Math.max(cueMinX, clampedX));
          const effectiveCueW = cueWidth > 0 ? cueWidth : cueHalfW * 2;
          const desiredCueLeft = cueCenterX - effectiveCueW / 2;
          const cueDx = Number((desiredCueLeft - steeringLayoutCache.cueLeft).toFixed(1));
          const cueDy = Number((cueTop - steeringLayoutCache.cueTop).toFixed(1));
          wheelModeCue.style.transform = `translate3d(${cueDx.toFixed(1)}px, ${cueDy.toFixed(1)}px, 0)`;
        }
        if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && wheelCompassCue.style) {
          const compassDx = Number((leftPx - steeringLayoutCache.compassLeft).toFixed(1));
          const compassDy = Number((topPx - steeringLayoutCache.compassTop).toFixed(1));
          wheelCompassCue.style.transform = `translate3d(${compassDx.toFixed(1)}px, ${compassDy.toFixed(1)}px, 0)`;
        }
        return { x: leftPx + half, y: topPx + half };
      }
      function getOneThumbCoastRadiusPx(wheelSize) {
        const size = (Number.isFinite(wheelSize) && wheelSize > 0) ? wheelSize : 140;
        const svgR = typeof ONE_THUMB_COAST_RING_SVG_R === 'number' ? ONE_THUMB_COAST_RING_SVG_R : 44;
        return Math.max(STEERING_DEADZONE_PX + 12, (svgR / 160) * size);
      }
      function resolveOneThumbThrottle(dist, prevThrottleActive, wheelSize) {
        if (!Number.isFinite(dist) || dist <= STEERING_DEADZONE_PX) return false;
        const boundary = getOneThumbCoastRadiusPx(wheelSize);
        const hyst = typeof ONE_THUMB_HYSTERESIS_PX === 'number' ? ONE_THUMB_HYSTERESIS_PX : 4;
        return prevThrottleActive ? (dist > (boundary - hyst)) : (dist >= (boundary + hyst));
      }
      function isTouchSteeringDevice() {
        try {
          if (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) return true;
          if (typeof window !== 'undefined' && 'ontouchstart' in window) return true;
          if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return true;
        } catch {}
        return false;
      }
      function syncSteeringOnboardingCue() {
        if (typeof wheelCompassCue === 'undefined' || !wheelCompassCue || !wheelCompassCue.classList) return;
        const raceScreenActive = Boolean(screens.race && screens.race.classList.contains('active'));
        const phaseReady = !serverState || serverState.phase === 'countdown' || serverState.phase === 'race';
        const spectating = (typeof isLocalSpectating === 'function' && isLocalSpectating()) || Boolean(typeof spectatorState !== 'undefined' && spectatorState && spectatorState.active);
        const shouldShow = raceScreenActive && phaseReady && !steeringCueSeen && !spectating && isTouchSteeringDevice();
        wheelCompassCue.classList.toggle('visible', shouldShow);
        wheelCompassCue.classList.toggle('dismissed', Boolean(steeringCueSeen));
      }
      function dismissSteeringOnboardingCue() {
        if (!steeringCueSeen) {
          steeringCueSeen = true;
          try { localStorage.setItem(STEERING_CUE_SEEN_KEY, '1'); } catch {}
        }
        if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && wheelCompassCue.classList) {
          wheelCompassCue.classList.remove('visible');
          wheelCompassCue.classList.add('dismissed');
        }
      }
      function resetSteeringInput() {
        const activePointerId = steeringPointerId;
        steeringPointerId = null;
        steeringOriginX = null;
        steeringOriginY = null;
        oneThumbThrottleActive = false;
        oneThumbCoastSteering = false;
        steeringWheel.classList.remove('held');
        steeringWheel.style.transform = '';
        if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.style) {
          wheelModeCue.style.transform = '';
        }
        if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && wheelCompassCue.style) {
          wheelCompassCue.style.transform = '';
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
          if (controlMode === 'one_thumb' && (oneThumbThrottleActive || oneThumbCoastSteering)) {
            oneThumbThrottleActive = false;
            oneThumbCoastSteering = false;
            if (typeof updateGasVisual === 'function') updateGasVisual();
          }
          return;
        }
        const dist = Math.sqrt(distSq);
        steeringHeading = Math.atan2(dy, dx);
        updateWheelVisual();
        if (typeof dismissSteeringOnboardingCue === 'function') dismissSteeringOnboardingCue();
        const wheelSize = cachedWheelSize > 0 ? cachedWheelSize : 140;
        const svgScale = 160 / wheelSize;
        const maxClientDist = STEERING_NUB_MAX_SVG / svgScale;
        const clampedDist = Math.min(dist, maxClientDist);
        setThumbNubOffset((dx / dist) * clampedDist * svgScale, (dy / dist) * clampedDist * svgScale);
        if (controlMode === 'one_thumb') {
          const nextThrottle = resolveOneThumbThrottle(dist, oneThumbThrottleActive, wheelSize);
          const nextCoastSteering = !nextThrottle;
          if (nextThrottle !== oneThumbThrottleActive || nextCoastSteering !== oneThumbCoastSteering) {
            oneThumbThrottleActive = nextThrottle;
            oneThumbCoastSteering = nextCoastSteering;
            if (typeof updateGasVisual === 'function') updateGasVisual();
          }
        }
      }
      steeringZone.addEventListener('pointerdown', (e) => {
        if (steeringPointerId !== null) return;
        if (typeof isLocalSpectating === 'function' && isLocalSpectating()) return;
        windowBlurred = false;
        ensureAudio();
        e.preventDefault();
        steeringPointerId = e.pointerId;
        oneThumbThrottleActive = false;
        oneThumbCoastSteering = false;
        steeringWheel.classList.add('held');
        steeringOriginX = e.clientX;
        steeringOriginY = e.clientY;
        positionFloatingWheel(steeringOriginX, steeringOriginY);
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
        if (
          (typeof windowBlurred !== 'undefined' && windowBlurred) ||
          (typeof document !== 'undefined' && document && document.hidden)
        ) {
          return false;
        }
        if (!(
          screens.race &&
          screens.race.classList.contains('active') &&
          serverState &&
          (serverState.phase === 'countdown' || serverState.phase === 'race')
        )) {
          return false;
        }
        if (typeof isLocalSpectating === 'function') {
          if (isLocalSpectating(serverState)) return false;
        } else if (serverState.phase === 'race' && typeof myId !== 'undefined' && myId !== null && Array.isArray(serverState.cars)) {
          const myCar = serverState.cars.find(c => c && c.id === myId);
          if (myCar && (myCar.finished || myCar.eliminated || myCar.exploded)) return false;
        }
        return true;
      }
      function updateGasVisual() {
        const raceActive = isRaceInputActive();
        const pedalHeld = gasPointerIds.size > 0 || gasButtonKeyHeld;
        const mode = typeof controlMode === 'string'
          ? ((controlMode === 'auto_gas' || controlMode === 'one_thumb') ? controlMode : 'manual')
          : (autoGasEnabled ? 'auto_gas' : 'manual');
        const usingTapButtons = typeof steeringMode === 'string' && steeringMode === 'buttons';
        if (mode === 'one_thumb' && !usingTapButtons) {
          const steeringHeld = typeof steeringPointerId !== 'undefined' && steeringPointerId !== null;
          const radialThrottle = steeringHeld && typeof oneThumbThrottleActive !== 'undefined' && Boolean(oneThumbThrottleActive);
          const radialCoastSteering = steeringHeld && !radialThrottle && typeof oneThumbCoastSteering !== 'undefined' && Boolean(oneThumbCoastSteering);
          gasPressed = raceActive && (radialThrottle || keysDown.up);
          const coastSteeringVisual = !gasPressed && radialCoastSteering;
          const coastIdleVisual = !gasPressed && !coastSteeringVisual;
          gasPedal.classList.toggle('coast-mode', false);
          gasPedal.classList.toggle('coasting', false);
          gasPedal.classList.toggle('pressed', false);
          if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
            steeringWheel.classList.toggle('throttle-active', gasPressed);
            steeringWheel.classList.toggle('coast-steering', coastSteeringVisual);
            steeringWheel.classList.toggle('coast-idle', coastIdleVisual);
          }
          if (typeof wheelModeCue !== 'undefined' && wheelModeCue) {
            if (wheelModeCue.classList) {
              wheelModeCue.classList.toggle('throttle-active', gasPressed);
              wheelModeCue.classList.toggle('coast-steering', coastSteeringVisual);
            }
            const cueText = gasPressed
              ? (typeof CONTROL_MODE_COPY !== 'undefined' ? CONTROL_MODE_COPY.oneThumbCueThrottle : 'PLYN · STŘED = VOLNOBĚH')
              : (coastSteeringVisual
                ? (typeof CONTROL_MODE_COPY !== 'undefined' ? CONTROL_MODE_COPY.oneThumbCueCoast : 'VOLNOBĚH · BLÍZKO STŘEDU')
                : (typeof CONTROL_MODE_COPY !== 'undefined' ? CONTROL_MODE_COPY.oneThumbCueIdle : 'VOLNOBĚH · TÁHNI VEN = PLYN'));
            if (wheelModeCue.textContent !== cueText) {
              wheelModeCue.textContent = cueText;
              if (!steeringHeld && typeof refreshSteeringLayoutCache === 'function') {
                refreshSteeringLayoutCache();
              }
            }
          }
        } else {
          if (typeof oneThumbThrottleActive !== 'undefined') oneThumbThrottleActive = false;
          if (typeof oneThumbCoastSteering !== 'undefined') oneThumbCoastSteering = false;
          if (typeof steeringWheel !== 'undefined' && steeringWheel && steeringWheel.classList) {
            steeringWheel.classList.toggle('throttle-active', false);
            steeringWheel.classList.toggle('coast-steering', false);
            steeringWheel.classList.toggle('coast-idle', false);
          }
          if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.classList) {
            wheelModeCue.classList.toggle('throttle-active', false);
            wheelModeCue.classList.toggle('coast-steering', false);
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
      function syncTapSteeringVisual(dir) {
        if (typeof tapSteerPointers === 'undefined' || typeof tapSteerKeyHeld === 'undefined') return;
        const btn = dir === 'left' ? (typeof steerLeftBtn !== 'undefined' ? steerLeftBtn : null) : (typeof steerRightBtn !== 'undefined' ? steerRightBtn : null);
        const active = tapSteerPointers[dir].size > 0 || tapSteerKeyHeld[dir];
        if (btn) {
          if (btn.classList) btn.classList.toggle('pressed', active);
          if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(active));
        }
      }
      function applyTapSteeringNudge(dir) {
        if (!isRaceInputActive()) return;
        const delta = dir === 'left' ? -0.22 : 0.22;
        steeringHeading = normalizeAngle(steeringHeading + delta);
        updateWheelVisual();
      }
      function clearTapSteeringInputs() {
        if (typeof tapSteerPointers === 'undefined' || typeof tapSteerKeyHeld === 'undefined') return;
        for (const dir of ['left', 'right']) {
          const btn = dir === 'left' ? (typeof steerLeftBtn !== 'undefined' ? steerLeftBtn : null) : (typeof steerRightBtn !== 'undefined' ? steerRightBtn : null);
          if (btn && tapSteerPointers[dir].size > 0 && typeof btn.releasePointerCapture === 'function') {
            for (const pointerId of Array.from(tapSteerPointers[dir])) {
              try {
                if (typeof btn.hasPointerCapture !== 'function' || btn.hasPointerCapture(pointerId)) {
                  btn.releasePointerCapture(pointerId);
                }
              } catch {}
            }
          }
          tapSteerPointers[dir].clear();
          tapSteerKeyHeld[dir] = false;
          syncTapSteeringVisual(dir);
        }
      }
      function bindTapSteerButton(btn, dir) {
        if (!btn) return;
        const releasePointer = (e, isComplete) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          let removed = false;
          if (e && e.pointerId !== undefined && e.pointerId !== null) {
            removed = tapSteerPointers[dir].delete(e.pointerId);
          } else if (tapSteerPointers[dir].size > 0) {
            tapSteerPointers[dir].clear();
            removed = true;
          }
          if (!removed) return;
          const heldMs = performance.now() - tapSteerPointerDownAt[dir];
          if (isComplete) {
            tapSteerRecentPointerUpAt[dir] = performance.now();
            if (heldMs < 180) applyTapSteeringNudge(dir);
          }
          keysDown[dir] = tapSteerPointers[dir].size > 0 || tapSteerKeyHeld[dir];
          syncTapSteeringVisual(dir);
        };
        btn.addEventListener('pointerdown', (e) => {
          ensureAudio();
          e.preventDefault();
          e.stopPropagation();
          tapSteerPointers[dir].add(e.pointerId);
          tapSteerPointerDownAt[dir] = performance.now();
          try { btn.setPointerCapture(e.pointerId); } catch {}
          keysDown[dir] = true;
          syncTapSteeringVisual(dir);
        });
        btn.addEventListener('pointerup', (e) => releasePointer(e, true));
        btn.addEventListener('pointercancel', (e) => releasePointer(e, false));
        btn.addEventListener('lostpointercapture', (e) => releasePointer(e, false));
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (performance.now() - tapSteerRecentPointerUpAt[dir] < 120) return;
          ensureAudio();
          applyTapSteeringNudge(dir);
        });
        btn.addEventListener('keydown', (e) => {
          if (!screens.race.classList.contains('active')) return;
          if (e.key === 'Enter' || e.code === 'Space' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            ensureAudio();
            if (!tapSteerKeyHeld[dir]) {
              tapSteerKeyHeld[dir] = true;
              keysDown[dir] = true;
              syncTapSteeringVisual(dir);
              applyTapSteeringNudge(dir);
            }
          }
        });
        btn.addEventListener('keyup', (e) => {
          if (e.key === 'Enter' || e.code === 'Space' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            tapSteerKeyHeld[dir] = false;
            keysDown[dir] = tapSteerPointers[dir].size > 0;
            syncTapSteeringVisual(dir);
          }
        });
        btn.addEventListener('blur', () => {
          tapSteerPointers[dir].clear();
          tapSteerKeyHeld[dir] = false;
          keysDown[dir] = false;
          syncTapSteeringVisual(dir);
        });
      }
      if (typeof tapSteeringPad !== 'undefined' && tapSteeringPad) {
        tapSteeringPad.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      }
      if (typeof steerLeftBtn !== 'undefined' && steerLeftBtn) bindTapSteerButton(steerLeftBtn, 'left');
      if (typeof steerRightBtn !== 'undefined' && steerRightBtn) bindTapSteerButton(steerRightBtn, 'right');

      function clearDrivingInputs() {
        keysDown.left = false;
        keysDown.right = false;
        keysDown.up = false;
        gasButtonKeyHeld = false;
        if (typeof clearTapSteeringInputs === 'function') clearTapSteeringInputs();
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
        if (wasdShortcutsEnabled) {
          if (e.code === 'KeyA' || e.key === 'a' || e.key === 'A') return 'left';
          if (e.code === 'KeyD' || e.key === 'd' || e.key === 'D') return 'right';
          if (e.code === 'KeyW' || e.key === 'w' || e.key === 'W' || e.code === 'Space' || e.key === ' ') return 'up';
        }
        return null;
      }
      gasPedal.addEventListener('pointerdown', (e) => {
        windowBlurred = false;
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
          windowBlurred = false;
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
        if (e.key === 'Escape' && raceHelpOpen) {
          e.preventDefault();
          closeRaceHelpSheet(true);
          return;
        }
        if (e.key === 'Escape' && raceMenuOpen) {
          e.preventDefault();
          closeRaceMenu(true);
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (isTextInputFocused(e.target) || isTextInputFocused(document.activeElement)) return;
        if (typeof isLocalSpectating === 'function' && isLocalSpectating(serverState)) {
          const inRaceMenu = Boolean(
            raceMenuOpen ||
            (raceMenuPopover && (
              (e.target instanceof Node && raceMenuPopover.contains(e.target)) ||
              (document.activeElement instanceof Node && raceMenuPopover.contains(document.activeElement))
            ))
          );
          const inOpenDialog = Boolean(
            (e.target instanceof Element && e.target.closest('dialog[open], [role="dialog"]:not(dialog):not([hidden])')) ||
            (document.activeElement instanceof Element && document.activeElement.closest('dialog[open], [role="dialog"]:not(dialog):not([hidden])')) ||
            document.querySelector('dialog[open]')
          );
          if (inRaceMenu || inOpenDialog || isInteractiveControl(e.target) || isInteractiveControl(document.activeElement)) {
            return;
          }
          if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') {
            e.preventDefault();
            if (!e.repeat) cycleSpectatorTarget(-1);
            return;
          }
          if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
            e.preventDefault();
            if (!e.repeat) cycleSpectatorTarget(1);
            return;
          }
          return;
        }
        if ((isInteractiveControl(e.target) || isInteractiveControl(document.activeElement)) && isSingleCharacterDrivingKey(e)) return;
        const action = getDrivingAction(e);
        if (!action) return;
        const wasBlurred = windowBlurred;
        windowBlurred = false;
        e.preventDefault();
        if (action === 'left') { keysDown.left = true; if (wasBlurred) updateGasVisual(); }
        else if (action === 'right') { keysDown.right = true; if (wasBlurred) updateGasVisual(); }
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
      window.addEventListener('blur', () => {
        windowBlurred = true;
        clearDrivingInputs();
        sendInputTick();
        syncClientLoops();
      });
      window.addEventListener('focus', () => {
        windowBlurred = false;
        updateGasVisual();
        syncClientLoops();
        sendInputTick();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          windowBlurred = true;
          clearDrivingInputs();
          sendInputTick();
          handleAudioLifecycle(true);
          Haptics.stop();
        } else {
          windowBlurred = false;
          updateGasVisual();
          handleAudioLifecycle(false);
          recoverConnectionIfNeeded();
          refreshJoinLobbyStatusIfActive();
        }
        syncClientLoops();
        if (!document.hidden) sendInputTick();
      });
      window.addEventListener('pagehide', () => {
        windowBlurred = true;
        clearDrivingInputs();
        sendInputTick();
        handleAudioLifecycle(true);
        Haptics.stop();
        syncClientLoops();
      });

      function updateLateSpectatorBar() {
        const isLate = typeof lateSpectator !== 'undefined' && Boolean(lateSpectator && lateSpectator.active);
        const onRace = Boolean(screens && screens.race && screens.race.classList.contains('active'));
        const onFinish = Boolean(screens && screens.finish && screens.finish.classList.contains('active'));
        const isWatchOnly = isLate && !lateSpectator.queued;
        const baseText = isWatchOnly
          ? 'Lobby je plná (pouze sledování)'
          : (lateSpectator.queuePosition && lateSpectator.queuePosition > 1
            ? `Ve frontě na další závod (#${lateSpectator.queuePosition})`
            : 'Ve frontě na další závod');
        if (screens && screens.race && screens.race.classList) {
          screens.race.classList.toggle('late-spectator-mode', isLate && onRace);
        }
        if (typeof lateSpectatorBar !== 'undefined' && lateSpectatorBar) {
          lateSpectatorBar.hidden = !(isLate && onRace);
          if (lateSpectatorBar.classList) lateSpectatorBar.classList.toggle('is-watch-only', isWatchOnly);
          if (typeof lateSpectatorText !== 'undefined' && lateSpectatorText && lateSpectatorText.textContent !== baseText) {
            lateSpectatorText.textContent = baseText;
          }
          if (typeof lateSpectatorLap !== 'undefined' && lateSpectatorLap) {
            let lapText = '';
            if (isLate && onRace && serverState) {
              if (serverState.phase === 'countdown') {
                lapText = '· Start';
              } else if (serverState.phase === 'race' && Array.isArray(serverState.cars) && serverState.cars.length > 0) {
                const lapsTarget = (raceMeta && raceMeta.lapsTarget) || serverState.lapsTarget || 3;
                const leader = serverState.cars.find(c => c && c.rank === 1) || serverState.cars[0];
                if (leader) lapText = `· Kolo ${Math.min(lapsTarget, Math.max(1, leader.lap || 1))}/${lapsTarget}`;
              }
            }
            lateSpectatorLap.hidden = !lapText;
            if (lateSpectatorLap.textContent !== lapText) lateSpectatorLap.textContent = lapText;
          }
        }
        if (typeof finishSpectatorBar !== 'undefined' && finishSpectatorBar) {
          finishSpectatorBar.hidden = !(isLate && onFinish);
          if (finishSpectatorBar.classList) finishSpectatorBar.classList.toggle('is-watch-only', isWatchOnly);
          if (typeof finishSpectatorText !== 'undefined' && finishSpectatorText) {
            const finishText = isWatchOnly
              ? 'Lobby je plná (pouze sledování)'
              : `${baseText} — čeká se na návrat do lobby`;
            if (finishSpectatorText.textContent !== finishText) finishSpectatorText.textContent = finishText;
          }
        }
      }

      function resetLateSpectatorState() {
        if (typeof lateSpectator !== 'undefined' && lateSpectator) {
          lateSpectator.active = false;
          lateSpectator.queued = false;
          lateSpectator.queuePosition = null;
          lateSpectator.roomFull = false;
        }
        updateLateSpectatorBar();
      }

      function getLocalSpectatorReason(state, localId) {
        if (typeof lateSpectator !== 'undefined' && lateSpectator && lateSpectator.active) {
          if (!state || state.phase === 'race' || state.phase === 'countdown') return 'late_join';
        }
        if (!state || state.phase !== 'race' || !Array.isArray(state.cars)) return null;
        const id = localId !== undefined ? localId : myId;
        if (id === null || id === undefined) return null;
        const myCar = state.cars.find(c => c && c.id === id);
        if (!myCar) return null;
        if (myCar.exploded) return 'exploded';
        if (myCar.eliminated) return 'eliminated';
        if (myCar.finished) return 'finished';
        return null;
      }

      function isLocalSpectating(state) {
        return Boolean(getLocalSpectatorReason(state !== undefined ? state : serverState, myId));
      }

      function isKnockoutHoldActive(nowMs) {
        if (!spectatorState.active) return false;
        if (spectatorState.reason !== 'exploded' && spectatorState.reason !== 'eliminated') return false;
        const t = nowMs !== undefined ? nowMs : performance.now();
        return Number.isFinite(spectatorState.holdUntil) && spectatorState.holdUntil > t;
      }

      function clearKnockoutHoldTimer() {
        if (spectatorState.holdTimerId !== null && spectatorState.holdTimerId !== undefined) {
          if (typeof clearTimeout === 'function') clearTimeout(spectatorState.holdTimerId);
          spectatorState.holdTimerId = null;
        }
      }

      function updateKnockoutHoldPillUI(carsCollection) {
        const holdPill = typeof knockoutHoldPill !== 'undefined' ? knockoutHoldPill : null;
        if (!holdPill) return;
        const activeHold = Boolean(isKnockoutHoldActive() && screens.race && screens.race.classList.contains('active'));
        if (!activeHold) {
          holdPill.hidden = true;
          return;
        }
        const activeCars = getActiveSpectatorCars(carsCollection || (serverState && serverState.cars));
        const nextTarget = activeCars.length > 0 ? activeCars[0] : null;
        if (!nextTarget) {
          holdPill.hidden = true;
          return;
        }
        const holdLabel = typeof knockoutHoldLabel !== 'undefined' ? knockoutHoldLabel : null;
        if (holdLabel) {
          const nextText = `Přepínám na sledování · P${nextTarget.rank || '?'} ${nextTarget.name || 'Jezdec'}`;
          if (holdLabel.textContent !== nextText) holdLabel.textContent = nextText;
        }
        holdPill.hidden = false;
      }

      function endKnockoutHold(options) {
        const wasHolding = Boolean(spectatorState.holdUntil > 0 || spectatorState.holdTimerId !== null);
        clearKnockoutHoldTimer();
        spectatorState.holdUntil = 0;
        const holdPill = typeof knockoutHoldPill !== 'undefined' ? knockoutHoldPill : null;
        const hadHoldFocus = Boolean(holdPill && typeof holdPill.contains === 'function' && holdPill.contains(document.activeElement));
        if (holdPill) holdPill.hidden = true;
        const shouldRestoreFocus = Boolean(spectatorState.pendingFocusFromGas || hadHoldFocus || (options && options.fromSkip));
        spectatorState.pendingFocusFromGas = false;
        if (!spectatorState.active) return;
        if (wasHolding || shouldRestoreFocus) {
          updateSpectatorPillUI(serverState && serverState.cars);
          if (typeof updateHUD === 'function') updateHUD(true);
          if (shouldRestoreFocus && typeof focusFirstFocusable === 'function') {
            focusFirstFocusable([spectatorPrevBtn, spectatorNextBtn, spectatorOverviewBtn, typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null, screens.race]);
          }
        }
      }

      function getActiveSpectatorCars(carsCollection) {
        if (!carsCollection) return [];
        const list = [];
        const iter = typeof carsCollection.values === 'function' ? carsCollection.values() : carsCollection;
        for (const car of iter) {
          if (!car || car.finished || car.eliminated || car.exploded) continue;
          list.push(car);
        }
        list.sort((a, b) => {
          const rankDiff = (a.rank || 999) - (b.rank || 999);
          if (rankDiff !== 0) return rankDiff;
          return String(a.id).localeCompare(String(b.id));
        });
        return list;
      }

      function resolveSpectatorTarget(carsCollection) {
        const activeCars = getActiveSpectatorCars(carsCollection);
        if (activeCars.length === 0) {
          spectatorState.targetId = null;
          return null;
        }
        if (spectatorState.targetId !== null) {
          const existing = activeCars.find(c => c.id === spectatorState.targetId);
          if (existing) return existing;
        }
        spectatorState.targetId = activeCars[0].id;
        return activeCars[0];
      }

      function updateSpectatorPillUI(carsCollection) {
        if (!spectatorPill) return;
        const inHold = typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive();
        const isActive = Boolean(spectatorState.active && !inHold && screens.race && screens.race.classList.contains('active'));
        if (!isActive) {
          const hadPillFocus = Boolean(typeof spectatorPill.contains === 'function' && spectatorPill.contains(document.activeElement));
          if (hadPillFocus && screens.race && screens.race.classList.contains('active') && typeof focusFirstFocusable === 'function') {
            focusFirstFocusable([typeof gasPedal !== 'undefined' ? gasPedal : null, typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null, screens.race]);
          }
          spectatorPill.hidden = true;
          if (typeof updateKnockoutHoldPillUI === 'function') updateKnockoutHoldPillUI(carsCollection);
          return;
        }
        if (typeof updateKnockoutHoldPillUI === 'function') updateKnockoutHoldPillUI(carsCollection);
        spectatorPill.hidden = false;

        const activeCars = getActiveSpectatorCars(carsCollection || (serverState && serverState.cars));
        const target = resolveSpectatorTarget(activeCars);
        const isOverview = spectatorState.mode === 'overview' || !target;

        if (spectatorOverviewBtn) {
          spectatorOverviewBtn.setAttribute('aria-pressed', String(spectatorState.mode === 'overview'));
        }
        if (spectatorLabel) {
          const nextLabel = isOverview
            ? (activeCars.length > 0 ? `Přehled (${activeCars.length})` : 'Přehled')
            : `P${target.rank || '?'} · ${target.name || 'Jezdec'}`;
          if (spectatorLabel.textContent !== nextLabel) spectatorLabel.textContent = nextLabel;
        }
        if (spectatorDot) {
          spectatorDot.hidden = isOverview;
          if (!isOverview && target && target.color) {
            spectatorDot.style.backgroundColor = target.color;
          }
        }
        const canCycle = activeCars.length > 1 || (activeCars.length === 1 && spectatorState.mode === 'overview');
        if (!canCycle && (document.activeElement === spectatorPrevBtn || document.activeElement === spectatorNextBtn) && typeof focusFirstFocusable === 'function') {
          focusFirstFocusable([spectatorOverviewBtn, typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null, screens.race]);
        }
        if (spectatorPrevBtn) spectatorPrevBtn.disabled = !canCycle;
        if (spectatorNextBtn) spectatorNextBtn.disabled = !canCycle;
      }

      function cycleSpectatorTarget(delta) {
        if (!spectatorState.active) return null;
        if (typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive()) {
          if (typeof clearKnockoutHoldTimer === 'function') clearKnockoutHoldTimer();
          spectatorState.holdUntil = 0;
          spectatorState.pendingFocusFromGas = false;
          if (typeof knockoutHoldPill !== 'undefined' && knockoutHoldPill) knockoutHoldPill.hidden = true;
        }
        const carsSource = (serverState && Array.isArray(serverState.cars)) ? serverState.cars : renderCars;
        const activeCars = getActiveSpectatorCars(carsSource);
        if (activeCars.length === 0) {
          updateSpectatorPillUI(activeCars);
          return null;
        }
        const curIdx = activeCars.findIndex(c => c.id === spectatorState.targetId);
        let nextIdx;
        if (spectatorState.mode === 'overview' || curIdx < 0) {
          nextIdx = delta < 0 ? activeCars.length - 1 : 0;
        } else {
          nextIdx = (curIdx + (delta < 0 ? -1 : 1) + activeCars.length) % activeCars.length;
        }
        const nextTarget = activeCars[nextIdx];
        spectatorState.mode = 'follow';
        spectatorState.targetId = nextTarget.id;
        updateSpectatorPillUI(activeCars);
        if (typeof updateHUD === 'function') updateHUD(true);
        announceStatus(`Sleduješ: P${nextTarget.rank || '?'} ${nextTarget.name || 'Jezdec'}`, 'polite', { key: 'spectatorTarget', repeat: true });
        return nextTarget;
      }

      function toggleSpectatorOverview() {
        if (!spectatorState.active) return;
        if (typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive()) {
          if (typeof clearKnockoutHoldTimer === 'function') clearKnockoutHoldTimer();
          spectatorState.holdUntil = 0;
          spectatorState.pendingFocusFromGas = false;
          if (typeof knockoutHoldPill !== 'undefined' && knockoutHoldPill) knockoutHoldPill.hidden = true;
        }
        const carsSource = (serverState && Array.isArray(serverState.cars)) ? serverState.cars : renderCars;
        const activeCars = getActiveSpectatorCars(carsSource);
        if (spectatorState.mode === 'overview') {
          spectatorState.mode = 'follow';
          const target = resolveSpectatorTarget(activeCars);
          updateSpectatorPillUI(activeCars);
          if (typeof updateHUD === 'function') updateHUD(true);
          if (target) {
            announceStatus(`Sleduješ: P${target.rank || '?'} ${target.name || 'Jezdec'}`, 'polite', { key: 'spectatorTarget', repeat: true });
          }
        } else {
          spectatorState.mode = 'overview';
          updateSpectatorPillUI(activeCars);
          if (typeof updateHUD === 'function') updateHUD(true);
          announceStatus('Celá trať — přehled všech aktivních vozů', 'polite', { key: 'spectatorTarget', repeat: true });
        }
      }

      function syncSpectatorMenuItems(isSpectating) {
        const hideDriving = Boolean(isSpectating);
        const drivingBtns = [
          typeof autoGasBtn !== 'undefined' ? autoGasBtn : null,
          typeof steeringModeBtn !== 'undefined' ? steeringModeBtn : null,
          typeof hapticsToggleBtn !== 'undefined' ? hapticsToggleBtn : null,
          typeof handLayoutBtn !== 'undefined' ? handLayoutBtn : null
        ];
        let hadFocusedDrivingBtn = false;
        for (const btn of drivingBtns) {
          if (!btn) continue;
          if (hideDriving && typeof document !== 'undefined' && document.activeElement === btn) {
            hadFocusedDrivingBtn = true;
          }
          btn.hidden = hideDriving;
        }
        if (typeof tapSteeringPad !== 'undefined' && tapSteeringPad) {
          tapSteeringPad.hidden = hideDriving || (typeof steeringMode !== 'string' || steeringMode !== 'buttons');
        }
        if (hadFocusedDrivingBtn && typeof focusFirstFocusable === 'function') {
          focusFirstFocusable([
            typeof soundToggleBtn !== 'undefined' ? soundToggleBtn : null,
            typeof hudExitBtn !== 'undefined' ? hudExitBtn : null,
            typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null,
            typeof screens !== 'undefined' && screens && screens.race ? screens.race : null
          ]);
        }
      }

      function resetSpectatorState() {
        const wasActive = spectatorState.active;
        const holdPill = typeof knockoutHoldPill !== 'undefined' ? knockoutHoldPill : null;
        const hadPillFocus = Boolean(
          (spectatorPill && typeof spectatorPill.contains === 'function' && spectatorPill.contains(document.activeElement)) ||
          (holdPill && typeof holdPill.contains === 'function' && holdPill.contains(document.activeElement))
        );
        if (typeof clearKnockoutHoldTimer === 'function') clearKnockoutHoldTimer();
        spectatorState.active = false;
        spectatorState.reason = null;
        spectatorState.mode = 'follow';
        spectatorState.targetId = null;
        spectatorState.camX = null;
        spectatorState.camY = null;
        spectatorState.holdUntil = 0;
        spectatorState.pendingFocusFromGas = false;
        if (holdPill) holdPill.hidden = true;
        if (screens.race && screens.race.classList) screens.race.classList.remove('spectator-mode');
        if (typeof hudBar !== 'undefined' && hudBar && hudBar.classList) {
          hudBar.classList.remove('spectator-telemetry');
          hudBar.classList.remove('spectator-overview');
        }
        if (typeof hudSpectatorTag !== 'undefined' && hudSpectatorTag) hudSpectatorTag.hidden = true;
        if (typeof hudPos !== 'undefined' && hudPos) hudPos.hidden = false;
        if (typeof syncSpectatorMenuItems === 'function') syncSpectatorMenuItems(false);
        if (hudExplodedWarn) {
          hudExplodedWarn.classList.remove('finished-banner');
          hudExplodedWarn.style.display = 'none';
        }
        if (typeof resetHudCache === 'function') resetHudCache();
        if (wasActive && typeof gasPedal !== 'undefined' && gasPedal) {
          const isOneThumb = typeof controlMode === 'string' && controlMode === 'one_thumb';
          const usingTapButtons = typeof steeringMode === 'string' && steeringMode === 'buttons';
          gasPedal.hidden = isOneThumb && !usingTapButtons;
        }
        if (typeof syncSteeringOnboardingCue === 'function') syncSteeringOnboardingCue();
        if (hadPillFocus && screens.race && screens.race.classList.contains('active') && typeof focusFirstFocusable === 'function') {
          focusFirstFocusable([typeof gasPedal !== 'undefined' ? gasPedal : null, typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null, screens.race]);
        }
        if (spectatorPill) spectatorPill.hidden = true;
        if (typeof announceStatus === 'function') {
          announceStatus('', 'polite', { key: 'spectatorTarget' });
          announceStatus('', 'polite', { key: 'hudExplodedWarn' });
        }
      }

      function syncSpectatorMode(state) {
        const reason = getLocalSpectatorReason(state, myId);
        const nowActive = Boolean(reason && screens.race && screens.race.classList.contains('active'));
        const wasActive = spectatorState.active;
        let hadGasFocus = false;
        spectatorState.active = nowActive;
        spectatorState.reason = reason;

        if (screens.race && screens.race.classList) {
          screens.race.classList.toggle('spectator-mode', nowActive);
          screens.race.classList.toggle('late-spectator-mode', nowActive && reason === 'late_join');
        }
        if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
        if (typeof syncSpectatorMenuItems === 'function') syncSpectatorMenuItems(nowActive);

        if (nowActive && !wasActive) {
          spectatorState.mode = 'follow';
          spectatorState.targetId = null;
          spectatorState.camX = null;
          spectatorState.camY = null;
          hadGasFocus = Boolean(typeof gasPedal !== 'undefined' && gasPedal && document.activeElement === gasPedal);
          clearDrivingInputs();
          if (reason === 'exploded' || reason === 'eliminated') {
            if (typeof clearKnockoutHoldTimer === 'function') clearKnockoutHoldTimer();
            const holdMs = (typeof prefersReducedMotion !== 'undefined' && prefersReducedMotion)
              ? (typeof KNOCKOUT_HOLD_REDUCED_MS === 'number' ? KNOCKOUT_HOLD_REDUCED_MS : 400)
              : (typeof KNOCKOUT_HOLD_MS === 'number' ? KNOCKOUT_HOLD_MS : 1100);
            spectatorState.holdUntil = performance.now() + holdMs;
            spectatorState.pendingFocusFromGas = hadGasFocus;
            if (typeof setTimeout === 'function') {
              spectatorState.holdTimerId = setTimeout(() => {
                spectatorState.holdTimerId = null;
                if (typeof endKnockoutHold === 'function') endKnockoutHold();
              }, holdMs);
            }
          } else {
            if (typeof clearKnockoutHoldTimer === 'function') clearKnockoutHoldTimer();
            spectatorState.holdUntil = 0;
            spectatorState.pendingFocusFromGas = false;
          }
          if (typeof syncSteeringOnboardingCue === 'function') syncSteeringOnboardingCue();
        } else if (!nowActive && wasActive) {
          resetSpectatorState();
          return;
        } else if (typeof syncSteeringOnboardingCue === 'function') {
          syncSteeringOnboardingCue();
        }

        if (nowActive) {
          const inHold = typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive();
          updateSpectatorPillUI(state && state.cars);
          if (!wasActive && typeof updateHUD === 'function') updateHUD(true);
          if (!inHold && hadGasFocus && typeof focusFirstFocusable === 'function') {
            focusFirstFocusable([spectatorPrevBtn, spectatorNextBtn, spectatorOverviewBtn, typeof raceMenuBtn !== 'undefined' ? raceMenuBtn : null, screens.race]);
          }
          if (!wasActive && typeof gasPedal !== 'undefined' && gasPedal) {
            gasPedal.hidden = true;
          }
        }
      }

      if (knockoutHoldPill) {
        knockoutHoldPill.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      }
      if (knockoutSkipBtn) {
        knockoutSkipBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          endKnockoutHold({ fromSkip: true });
          if (e.detail > 0) knockoutSkipBtn.blur();
        });
      }

      if (spectatorPill) {
        spectatorPill.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      }
      if (spectatorPrevBtn) {
        spectatorPrevBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          cycleSpectatorTarget(-1);
          if (e.detail > 0) spectatorPrevBtn.blur();
        });
      }
      if (spectatorNextBtn) {
        spectatorNextBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          cycleSpectatorTarget(1);
          if (e.detail > 0) spectatorNextBtn.blur();
        });
      }
      if (spectatorOverviewBtn) {
        spectatorOverviewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSpectatorOverview();
          if (e.detail > 0) spectatorOverviewBtn.blur();
        });
      }
      if (spectatorLeaveBtn) {
        spectatorLeaveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          leaveMultiplayerSession();
        });
      }
      if (finishSpectatorLeaveBtn) {
        finishSpectatorLeaveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          leaveMultiplayerSession();
        });
      }

      function sendInputTick() {
        if (!screens.race.classList.contains('active') || !serverState || (serverState.phase !== 'countdown' && serverState.phase !== 'race')) return;
        if (typeof isLocalSpectating === 'function') {
          if (isLocalSpectating(serverState)) return;
        } else if (serverState.phase === 'race' && typeof myId !== 'undefined' && myId !== null && Array.isArray(serverState.cars)) {
          const myCar = serverState.cars.find(c => c && c.id === myId);
          if (myCar && (myCar.finished || myCar.eliminated || myCar.exploded)) return;
        }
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

      function syncClientLoops() {
        const raceActive = Boolean(screens.race && screens.race.classList.contains('active'));
        if (raceActive && !document.hidden) {
          startRenderLoop();
        } else {
          stopRenderLoop();
        }
        const phaseActive = Boolean(serverState && (serverState.phase === 'countdown' || serverState.phase === 'race'));
        const wsOpen = Boolean(ws && ws.readyState === WebSocket.OPEN);
        const isSpectating = typeof isLocalSpectating === 'function'
          ? isLocalSpectating(serverState)
          : Boolean(serverState && serverState.phase === 'race' && typeof myId !== 'undefined' && myId !== null && Array.isArray(serverState.cars) && serverState.cars.some(c => c && c.id === myId && (c.finished || c.eliminated || c.exploded)));
        if (raceActive && phaseActive && wsOpen && !isSpectating && !document.hidden) {
          startInputLoop();
        } else {
          stopInputLoop();
        }
        const joinActive = Boolean(screens.join && screens.join.classList.contains('active'));
        if (joinActive && !document.hidden) {
          if (typeof startLobbyStatusLoop === 'function') startLobbyStatusLoop();
        } else if (typeof stopLobbyStatusLoop === 'function') {
          stopLobbyStatusLoop();
        }
        const drawActive = Boolean(
          screens.draw &&
          screens.draw.classList.contains('active') &&
          ((typeof drawStrokeState !== 'undefined' && drawStrokeState === 'open') || (typeof isDrawingTrack !== 'undefined' && isDrawingTrack)) &&
          typeof rawDrawPoints !== 'undefined' && rawDrawPoints.length > 0 &&
          !document.hidden &&
          !(typeof prefersReducedMotion !== 'undefined' && prefersReducedMotion)
        );
        if (drawActive) {
          if (typeof startDrawPulseLoop === 'function') startDrawPulseLoop();
        } else if (typeof stopDrawPulseLoop === 'function') {
          stopDrawPulseLoop();
        }
      }

      const leaderboardRowPool = [];
      let leaderboardActiveCount = 0;
      const leaderboardSortBuf = [];
      let leaderboardListEl = null;
      let leaderboardCutlineEl = null;

      function computeEliminationContext(cars, lapsTarget, mode, isQualifying) {
        const dropIds = new Set();
        if (mode !== 'elimination' || isQualifying || !Array.isArray(cars) || cars.length === 0) {
          return { active: false, victimCount: 0, activeCount: 0, safeCount: 0, nextCutLap: 1, activeCars: [], dropIds };
        }
        const activeCars = [];
        let anyFinished = false;
        let maxActiveLap = 1;
        for (let i = 0; i < cars.length; i++) {
          const c = cars[i];
          if (!c) continue;
          if (c.finished) { anyFinished = true; continue; }
          if (c.eliminated || c.exploded) continue;
          activeCars.push(c);
          const lapNum = Math.max(1, Number(c.lap) || 1);
          if (lapNum > maxActiveLap) maxActiveLap = lapNum;
        }
        if (anyFinished || activeCars.length <= 1) {
          return { active: false, victimCount: 0, activeCount: activeCars.length, safeCount: activeCars.length, nextCutLap: maxActiveLap, activeCars, dropIds };
        }
        activeCars.sort((a, b) => (a.rank || 99) - (b.rank || 99));
        const actLen = activeCars.length;
        const targetLaps = Math.max(1, Number(lapsTarget) || 3);
        const nextCutLap = Math.min(targetLaps, maxActiveLap);
        const victimCount = Math.min(actLen - 1, Math.ceil((actLen - 1) / Math.max(1, targetLaps - nextCutLap + 1)));
        const safeCount = actLen - victimCount;
        for (let i = safeCount; i < actLen; i++) {
          dropIds.add(activeCars[i].id);
        }
        return { active: victimCount > 0, victimCount, activeCount: actLen, safeCount, nextCutLap, activeCars, dropIds };
      }

      function computeExplosionThreat(myCar, cars) {
        if (!myCar || myCar.finished || myCar.eliminated || myCar.exploded || !Array.isArray(cars)) {
          return { tier: 'safe', myOff: 0, vulnerableToCount: 0, activeRivalCount: 0 };
        }
        const offThresh = typeof EXPLOSION_OFF_THRESHOLD === 'number' ? EXPLOSION_OFF_THRESHOLD : 0.05;
        const myOff = Math.max(0, Number(myCar.offSecondsLap) || 0);
        let activeRivalCount = 0;
        let vulnerableToCount = 0;
        let maxRivalOff = 0;
        for (let i = 0; i < cars.length; i++) {
          const r = cars[i];
          if (!r || r.id === myCar.id || r.finished || r.eliminated || r.exploded) continue;
          activeRivalCount++;
          const rOff = Math.max(0, Number(r.offSecondsLap) || 0);
          if (rOff > maxRivalOff) maxRivalOff = rOff;
          if (myOff - rOff > offThresh) vulnerableToCount++;
        }
        let tier = 'safe';
        if (activeRivalCount > 0 && vulnerableToCount > 0) {
          if (vulnerableToCount === activeRivalCount || (myOff - maxRivalOff) > offThresh) {
            tier = 'danger';
          } else {
            tier = 'warn';
          }
        }
        return { tier, myOff, vulnerableToCount, activeRivalCount };
      }

      function ensureLeaderboardCutline() {
        if (!leaderboardCutlineEl) {
          leaderboardCutlineEl = mkEl('li', 'lb-cutline');
          leaderboardCutlineEl.setAttribute('aria-hidden', 'true');
          leaderboardCutlineEl.appendChild(mkEl('span', '', 'VYŘAZENÍ'));
        }
        return leaderboardCutlineEl;
      }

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

      function stripBotPrefix(name) {
        return String(name || 'Hráč').replace(/^\[BOT\]\s*/i, '').trim() || 'Hráč';
      }

      function buildDriverCodeMap(cars) {
        const groups = new Map();
        const usedCodes = new Set();
        const codeMap = new Map();
        for (let i = 0; i < cars.length; i++) {
          const car = cars[i];
          const clean = stripBotPrefix(car.name);
          const ascii = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
          const alnum = ascii.replace(/[^A-Z0-9]/g, '');
          const base = alnum.length > 0 ? alnum.slice(0, 3) : 'HRA';
          let list = groups.get(base);
          if (!list) { list = []; groups.set(base, list); }
          list.push(car);
        }
        groups.forEach((list, base) => {
          if (list.length === 1) {
            codeMap.set(list[0].id, base);
            usedCodes.add(base);
          }
        });
        groups.forEach((list, base) => {
          if (list.length <= 1) return;
          const ordered = list.slice().sort((a, b) => {
            const na = Number(a.id), nb = Number(b.id);
            if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
            return String(a.id).localeCompare(String(b.id));
          });
          const prefix = (base.length >= 2 ? base.slice(0, 2) : (base + 'X').slice(0, 2));
          let seq = 1;
          for (let i = 0; i < ordered.length; i++) {
            let candidate = prefix + String(seq);
            while (usedCodes.has(candidate) && seq < 99) {
              seq++;
              candidate = prefix + String(seq);
            }
            usedCodes.add(candidate);
            codeMap.set(ordered[i].id, candidate);
            seq++;
          }
        });
        return codeMap;
      }

      function formatLiveGap(car, isLeader) {
        if (isLeader) return 'VED';
        const gap = Number(car.liveGap) || 0;
        if (gap < 0) return '+' + Math.abs(Math.round(gap)) + 'K';
        return '+' + Math.max(0, gap).toFixed(1) + 's';
      }

      function updateLeaderboard() {
        if (!leaderboardEl || !serverState || !serverState.cars) return;
        const lbList = ensureLeaderboardList();
        if (!lbList) return;
        const cars = serverState.cars;
        const meta = typeof raceMeta !== 'undefined' && raceMeta ? raceMeta : null;
        const lobby = typeof lobbyState !== 'undefined' && lobbyState ? lobbyState : null;
        const activeMode = (meta && meta.mode) || (lobby && lobby.mode) || 'time';
        const isQualifying = Boolean(serverState.isQualifying);
        const lapsTarget = serverState.lapsTarget || (meta && meta.lapsTarget) || 3;
        const isLivePhase = serverState.phase === 'countdown' || serverState.phase === 'race';
        const elimCtx = isLivePhase ? computeEliminationContext(cars, lapsTarget, activeMode, isQualifying) : null;
        const showElimCutline = Boolean(elimCtx && elimCtx.active && elimCtx.victimCount > 0);
        const isExplosionMode = activeMode === 'explosion' && !isQualifying;
        const offThresh = typeof EXPLOSION_OFF_THRESHOLD === 'number' ? EXPLOSION_OFF_THRESHOLD : 0.05;
        const myCar = cars.find(c => c.id === myId) || null;
        const myCarActive = Boolean(myCar && !myCar.finished && !myCar.eliminated && !myCar.exploded);
        const myOff = myCarActive ? Math.max(0, Number(myCar.offSecondsLap) || 0) : 0;
        const expThreat = isExplosionMode ? computeExplosionThreat(myCar, cars) : null;
        const codeMap = buildDriverCodeMap(cars);

        leaderboardSortBuf.length = cars.length;
        for (let i = 0; i < cars.length; i++) leaderboardSortBuf[i] = cars[i];
        leaderboardSortBuf.sort((a, b) => (a.rank || 99) - (b.rank || 99));

        const count = leaderboardSortBuf.length;
        while (leaderboardRowPool.length < count) {
          const row = mkEl('li', 'lb-row');
          const rankEl = mkEl('span', 'lb-rank', '');
          const dot = mkColorDot('lb-dot', '');
          const nameEl = mkEl('span', 'lb-name');
          const codeEl = mkEl('span', 'lb-code', '');
          const fullEl = mkEl('span', 'lb-full', '');
          nameEl.append(codeEl, fullEl);
          const aiEl = mkEl('span', 'lb-ai', 'AI');
          aiEl.hidden = true;
          const statusEl = mkEl('span', 'lb-status', '');
          row.append(rankEl, dot, nameEl, aiEl, statusEl);
          leaderboardRowPool.push({
            row, rankEl, dot, nameEl, codeEl, fullEl, aiEl, statusEl,
            rankText: '', codeText: '', fullText: '', isBot: false,
            statusText: '', color: '', isMe: false, isDropZone: false, isRivalVuln: false, isExploded: false, statusMod: ''
          });
        }

        const prevCount = leaderboardActiveCount;
        const hadCutline = Boolean(leaderboardCutlineEl && leaderboardCutlineEl.parentNode);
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

        let firstDropRow = null;
        for (let i = 0; i < count; i++) {
          const car = leaderboardSortBuf[i];
          const entry = leaderboardRowPool[i];
          const isCarActive = !car.finished && !car.eliminated && !car.exploded;
          const isLeader = i === 0;
          const offSec = Math.max(0, Number(car.offSecondsLap) || 0);
          const status = car.finished
            ? 'DOJEL'
            : car.eliminated
              ? 'VYŘAZEN'
              : car.exploded
                ? 'VYBOUCHL'
                : isExplosionMode
                  ? `${offSec.toFixed(1)}s`
                  : formatLiveGap(car, isLeader);
          const rankText = String(car.rank || '?');
          const cleanName = stripBotPrefix(car.name);
          const codeText = codeMap.get(car.id) || 'HRA';
          const fullText = `${cleanName}${car.id === myId ? ' (ty)' : ''}`;
          const isBot = Boolean(car.isBot);
          const color = car.color || '#fff';
          const isMe = car.id === myId;
          const isDropZone = Boolean(showElimCutline && isCarActive && elimCtx.dropIds.has(car.id));
          if (isDropZone && !firstDropRow) firstDropRow = entry.row;
          const isRivalVuln = Boolean(isExplosionMode && isCarActive && !isMe && (myCarActive ? (offSec - myOff > offThresh) : (offSec > offThresh)));
          const statusMod = !isCarActive
            ? 'is-terminal'
            : isRivalVuln
              ? 'is-off-target'
              : (isExplosionMode && isMe && expThreat && expThreat.tier === 'danger')
                ? 'is-off-self-danger'
                : (!isExplosionMode && isLeader ? 'is-leader' : '');

          if (entry.rankText !== rankText) {
            entry.rankEl.textContent = rankText;
            entry.rankText = rankText;
          }
          if (entry.codeText !== codeText) {
            entry.codeEl.textContent = codeText;
            entry.codeText = codeText;
          }
          if (entry.fullText !== fullText) {
            entry.fullEl.textContent = fullText;
            entry.fullText = fullText;
          }
          if (entry.isBot !== isBot) {
            entry.aiEl.hidden = !isBot;
            entry.isBot = isBot;
          }
          if (entry.statusText !== status) {
            entry.statusEl.textContent = status;
            entry.statusText = status;
          }
          if (entry.color !== color) {
            entry.dot.style.backgroundColor = color;
            entry.color = color;
          }
          if (entry.isMe !== isMe) {
            entry.row.style.fontWeight = isMe ? '900' : '';
            if (entry.row.classList) entry.row.classList.toggle('is-me', isMe);
            entry.isMe = isMe;
          }
          if (entry.isDropZone !== isDropZone) {
            if (entry.row.classList) entry.row.classList.toggle('is-drop-zone', isDropZone);
            entry.isDropZone = isDropZone;
          }
          if (entry.isRivalVuln !== isRivalVuln) {
            if (entry.row.classList) entry.row.classList.toggle('is-rival-vulnerable', isRivalVuln);
            entry.isRivalVuln = isRivalVuln;
          }
          const isExploded = Boolean(car.exploded);
          if (entry.isExploded !== isExploded) {
            if (entry.row.classList) entry.row.classList.toggle('is-exploded', isExploded);
            entry.isExploded = isExploded;
          }
          if (entry.statusMod !== statusMod) {
            if (entry.statusEl.classList) {
              entry.statusEl.classList.remove('is-off-target', 'is-off-self-danger', 'is-leader', 'is-terminal');
              if (statusMod) entry.statusEl.classList.add(statusMod);
            }
            entry.statusMod = statusMod;
          }
        }

        if (firstDropRow) {
          const cutEl = ensureLeaderboardCutline();
          if (cutEl.parentNode !== lbList || cutEl.nextSibling !== firstDropRow) {
            lbList.insertBefore(cutEl, firstDropRow);
          }
        } else if (leaderboardCutlineEl && leaderboardCutlineEl.parentNode) {
          leaderboardCutlineEl.remove();
        }
        const hasCutline = Boolean(leaderboardCutlineEl && leaderboardCutlineEl.parentNode);
        if ((count !== prevCount || hasCutline !== hadCutline || (typeof arrowObstacleRects !== 'undefined' && arrowObstacleRects.length === 0)) && typeof refreshArrowObstacleRects === 'function') {
          refreshArrowObstacleRects();
        }
      }

      let lastHudUpdate = 0, lastStartLightsOn = 0;
      function updateHUD(force = false) {
        if (!serverState || !serverState.cars) return;
        const hudNow = performance.now();
        if (!force && hudNow - lastHudUpdate < 100) return;
        lastHudUpdate = hudNow;
        const cars = serverState.cars, myCar = cars.find(c => c.id === myId) || cars[0];
        if (!myCar) return;

        const hc = (typeof hudCache !== 'undefined' && hudCache) ? hudCache : (updateHUD._cache || (updateHUD._cache = {}));
        const spectatorReason = getLocalSpectatorReason(serverState, myId);
        const spectating = Boolean(spectatorReason);
        const lapsTarget = raceMeta.lapsTarget || 3;
        const showOffLap = (raceMeta.mode || lobbyState.mode) === 'explosion' && !serverState.isQualifying;
        const hudQualEl = (typeof hudQual !== 'undefined' && hudQual) ? hudQual : $('hudQual');
        const showQual = Boolean(serverState.isQualifying);
        if (hc.showQual !== showQual) {
          hc.showQual = showQual;
          hudQualEl.style.display = showQual ? 'block' : 'none';
          announceStatus(showQual ? hudQualEl.textContent : '', 'polite', { key: 'hudQual' });
        }
        const hudSlipEl = (typeof hudSlipBadge !== 'undefined' && hudSlipBadge) ? hudSlipBadge : $('hudSlipBadge');
        const lightNodes = (typeof startLightNodes !== 'undefined' && startLightNodes)
          ? startLightNodes
          : (startLightsEl && typeof startLightsEl.querySelectorAll === 'function' ? startLightsEl.querySelectorAll('.light') : []);

        if (spectating) {
          const inKnockoutHold = typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive(hudNow);
          const activeCars = getActiveSpectatorCars(cars);
          const followedCar = spectatorState.mode === 'overview' ? null : resolveSpectatorTarget(activeCars);
          const isOverviewHud = !inKnockoutHold && (spectatorState.mode === 'overview' || !followedCar);

          if (typeof hudElimStatus !== 'undefined' && hudElimStatus) {
            if (hc.elimDisplay !== 'none') {
              hc.elimDisplay = 'none';
              hudElimStatus.style.display = 'none';
            }
            if (hc.elimZone !== '') {
              hc.elimZone = '';
              if (hudElimStatus.classList) hudElimStatus.classList.remove('elim-danger', 'elim-safe');
              if (hudElimStatus.dataset) delete hudElimStatus.dataset.elimZone;
              announceStatus('', 'assertive', { key: 'hudElimStatus' });
            }
          }
          if (hc.offLapTier !== 'safe') {
            hc.offLapTier = 'safe';
            if (hudOffLap.classList) hudOffLap.classList.remove('off-tier-warn', 'off-tier-danger');
            if (hudOffLap.dataset) hudOffLap.dataset.threatTier = 'safe';
            announceStatus('', 'assertive', { key: 'hudOffLapThreat' });
          }

          const barSpectatorTelemetry = !inKnockoutHold && !isOverviewHud;
          const barSpectatorOverview = !inKnockoutHold && isOverviewHud;
          if (typeof hudBar !== 'undefined' && hudBar && hudBar.classList) {
            if (hc.barSpectatorTelemetry !== barSpectatorTelemetry) {
              hc.barSpectatorTelemetry = barSpectatorTelemetry;
              hudBar.classList.toggle('spectator-telemetry', barSpectatorTelemetry);
            }
            if (hc.barSpectatorOverview !== barSpectatorOverview) {
              hc.barSpectatorOverview = barSpectatorOverview;
              hudBar.classList.toggle('spectator-overview', barSpectatorOverview);
            }
          }
          const nextSpectatorTagHidden = inKnockoutHold;
          if (typeof hudSpectatorTag !== 'undefined' && hudSpectatorTag && hc.spectatorTagHidden !== nextSpectatorTagHidden) {
            hc.spectatorTagHidden = nextSpectatorTagHidden;
            hudSpectatorTag.hidden = nextSpectatorTagHidden;
          }

          if (inKnockoutHold) {
            if (hc.posHidden !== false) { hc.posHidden = false; hudPos.hidden = false; }
            const nextPosText = cars.length === 1 ? 'Sólo' : `P${myCar.rank}/${cars.length}`;
            const nextLapText = `Kolo ${Math.min(lapsTarget, myCar.lap)}/${lapsTarget}`;
            const nextLapTimeText = formatRaceTime(myCar.lapTime);
            const nextSpeedText = `${myCar.speedKmh} km/h`;
            const speedPct = Math.max(0, Math.min(100, Math.round(((Number(myCar.speedKmh) || 0) / 200) * 100)));
            const nextOffLapDisplay = 'none';
            if (hc.posText !== nextPosText) { hc.posText = nextPosText; hudPos.textContent = nextPosText; }
            if (hc.lapText !== nextLapText) { hc.lapText = nextLapText; hudLap.textContent = nextLapText; }
            if (hc.lapTimeText !== nextLapTimeText) { hc.lapTimeText = nextLapTimeText; hudLapTime.textContent = nextLapTimeText; }
            if (hc.speedText !== nextSpeedText) { hc.speedText = nextSpeedText; hudSpeed.textContent = nextSpeedText; }
            if (hc.speedPct !== speedPct) { hc.speedPct = speedPct; hudSpeedFill.style.transform = `scaleX(${speedPct / 100})`; }
            if (hc.offLapDisplay !== nextOffLapDisplay) { hc.offLapDisplay = nextOffLapDisplay; hudOffLap.style.display = nextOffLapDisplay; }
          } else if (isOverviewHud) {
            if (hc.posHidden !== true) { hc.posHidden = true; hudPos.hidden = true; }
            const nextPosText = '';
            const nextLapText = activeCars.length > 0 ? `Aktivní: ${activeCars.length}/${cars.length}` : 'Závod dojíždí';
            const nextLapTimeText = '—';
            const nextSpeedText = '—';
            const speedPct = 0;
            if (hc.posText !== nextPosText) { hc.posText = nextPosText; hudPos.textContent = nextPosText; }
            if (hc.lapText !== nextLapText) { hc.lapText = nextLapText; hudLap.textContent = nextLapText; }
            if (hc.lapTimeText !== nextLapTimeText) { hc.lapTimeText = nextLapTimeText; hudLapTime.textContent = nextLapTimeText; }
            if (hc.speedText !== nextSpeedText) { hc.speedText = nextSpeedText; hudSpeed.textContent = nextSpeedText; }
            if (hc.speedPct !== speedPct) { hc.speedPct = speedPct; hudSpeedFill.style.transform = `scaleX(${speedPct / 100})`; }
            if (hc.offLapDisplay !== 'none') { hc.offLapDisplay = 'none'; hudOffLap.style.display = 'none'; }
          } else {
            if (hc.posHidden !== false) { hc.posHidden = false; hudPos.hidden = false; }
            const nextPosText = cars.length === 1 ? 'Sólo' : `P${followedCar.rank}/${cars.length}`;
            const nextLapText = `Kolo ${Math.min(lapsTarget, followedCar.lap)}/${lapsTarget}`;
            const nextLapTimeText = formatRaceTime(followedCar.lapTime);
            const nextSpeedText = `${followedCar.speedKmh} km/h`;
            const speedPct = Math.max(0, Math.min(100, Math.round(((Number(followedCar.speedKmh) || 0) / 200) * 100)));
            const nextOffLapDisplay = showOffLap ? 'block' : 'none';
            if (hc.posText !== nextPosText) { hc.posText = nextPosText; hudPos.textContent = nextPosText; }
            if (hc.lapText !== nextLapText) { hc.lapText = nextLapText; hudLap.textContent = nextLapText; }
            if (hc.lapTimeText !== nextLapTimeText) { hc.lapTimeText = nextLapTimeText; hudLapTime.textContent = nextLapTimeText; }
            if (hc.speedText !== nextSpeedText) { hc.speedText = nextSpeedText; hudSpeed.textContent = nextSpeedText; }
            if (hc.speedPct !== speedPct) { hc.speedPct = speedPct; hudSpeedFill.style.transform = `scaleX(${speedPct / 100})`; }
            if (hc.offLapDisplay !== nextOffLapDisplay) { hc.offLapDisplay = nextOffLapDisplay; hudOffLap.style.display = nextOffLapDisplay; }
            if (showOffLap) {
              const nextOffLapText = `Mimo trať (výbuch): ${(followedCar.offSecondsLap || 0).toFixed(1)} s`;
              if (hc.offLapText !== nextOffLapText) { hc.offLapText = nextOffLapText; hudOffLap.textContent = nextOffLapText; }
            }
          }

          lastWrongWayCueAt = 0;
          wasMyCarWrongWay = false;
          if (hc.showWrongWay !== false) {
            hc.showWrongWay = false;
            hudWrongWay.style.display = 'none';
            announceStatus('', 'assertive', { key: 'hudWrongWay' });
          }
          wasMyCarSlip = false;
          if (hc.showSlip !== false) {
            hc.showSlip = false;
            hudSlipEl.style.display = 'none';
            announceStatus('', 'polite', { key: 'hudSlipBadge' });
          }
          wasMyCarOff = false;
          if (hc.isOffNow !== false) {
            hc.isOffNow = false;
            hudOffWarn.style.display = 'none';
            announceStatus('', 'assertive', { key: 'hudOffWarn' });
          }

          if (spectatorReason === 'late_join') {
            if (hc.explodedText !== '') {
              hc.explodedText = '';
              if (hudExplodedWarn.textContent !== '') hudExplodedWarn.textContent = '';
              announceStatus('', 'polite', { key: 'hudExplodedWarn' });
            }
            if (hc.explodedFinished !== false) {
              hc.explodedFinished = false;
              hudExplodedWarn.classList.remove('finished-banner');
            }
            if (hc.explodedDisplay !== 'none') {
              hc.explodedDisplay = 'none';
              hudExplodedWarn.style.display = 'none';
            }
            if (typeof updateLateSpectatorBar === 'function') updateLateSpectatorBar();
          } else {
            const nextSpectatorText = spectatorReason === 'exploded'
              ? 'VYBOUCHL JSI'
              : (spectatorReason === 'eliminated' ? 'VYŘAZEN' : 'DOJEL JSI');
            const nextExplodedFinished = spectatorReason === 'finished';
            const nextExplodedDisplay = nextExplodedFinished ? 'inline-flex' : 'block';
            if (hc.explodedText !== nextSpectatorText) {
              hc.explodedText = nextSpectatorText;
              if (hudExplodedWarn.textContent !== nextSpectatorText) hudExplodedWarn.textContent = nextSpectatorText;
              announceStatus(nextSpectatorText, 'polite', { key: 'hudExplodedWarn' });
            }
            if (hc.explodedFinished !== nextExplodedFinished) {
              hc.explodedFinished = nextExplodedFinished;
              hudExplodedWarn.classList.toggle('finished-banner', nextExplodedFinished);
            }
            if (hc.explodedDisplay !== nextExplodedDisplay) {
              hc.explodedDisplay = nextExplodedDisplay;
              hudExplodedWarn.style.display = nextExplodedDisplay;
            }
          }
          if (typeof hudLapToast !== 'undefined' && hudLapToast && hudLapToast.classList && hudLapToast.classList.contains('elimination')) {
            if (typeof lapToastTimer !== 'undefined' && lapToastTimer !== null) {
              clearTimeout(lapToastTimer);
              lapToastTimer = null;
            }
            hudLapToast.classList.remove('visible', 'final', 'record', 'elimination');
            hudLapToast.textContent = '';
          }
          updateSpectatorPillUI(cars);
        } else {
          if (typeof hudBar !== 'undefined' && hudBar && hudBar.classList) {
            if (hc.barSpectatorTelemetry !== false) {
              hc.barSpectatorTelemetry = false;
              hudBar.classList.remove('spectator-telemetry');
            }
            if (hc.barSpectatorOverview !== false) {
              hc.barSpectatorOverview = false;
              hudBar.classList.remove('spectator-overview');
            }
          }
          if (typeof hudSpectatorTag !== 'undefined' && hudSpectatorTag && hc.spectatorTagHidden !== true) {
            hc.spectatorTagHidden = true;
            hudSpectatorTag.hidden = true;
          }
          if (hc.posHidden !== false) { hc.posHidden = false; hudPos.hidden = false; }

          const nextPosText = cars.length === 1 ? 'Sólo' : `P${myCar.rank}/${cars.length}`;
          const nextLapText = `Kolo ${Math.min(lapsTarget, myCar.lap)}/${lapsTarget}`;
          if (hc.posText !== nextPosText) { hc.posText = nextPosText; hudPos.textContent = nextPosText; }
          if (hc.lapText !== nextLapText) { hc.lapText = nextLapText; hudLap.textContent = nextLapText; }
          const showWrongWay = Boolean(myCar.wrongWay && serverState.phase === 'race' && !myCar.finished && !myCar.exploded && !myCar.eliminated);
          if (showWrongWay) {
            if (!wasMyCarWrongWay || (hudNow - lastWrongWayCueAt) >= WRONG_WAY_CUE_INTERVAL_MS) {
              lastWrongWayCueAt = hudNow;
              playTone(320, 0.12, 'sawtooth', 0.14, 0);
              playTone(240, 0.16, 'sawtooth', 0.14, 0.12);
              triggerTactileFeedback('wrongWay', { now: hudNow });
            }
          } else {
            lastWrongWayCueAt = 0;
          }
          wasMyCarWrongWay = showWrongWay;
          if (hc.showWrongWay !== showWrongWay) {
            hc.showWrongWay = showWrongWay;
            hudWrongWay.style.display = showWrongWay ? 'block' : 'none';
            announceStatus(showWrongWay ? hudWrongWay.textContent : '', 'assertive', { key: 'hudWrongWay' });
          }
          const nextLapTimeText = formatRaceTime(myCar.lapTime);
          const nextSpeedText = `${myCar.speedKmh} km/h`;
          const speedPct = Math.max(0, Math.min(100, Math.round(((Number(myCar.speedKmh) || 0) / 200) * 100)));
          if (hc.lapTimeText !== nextLapTimeText) { hc.lapTimeText = nextLapTimeText; hudLapTime.textContent = nextLapTimeText; }
          if (hc.speedText !== nextSpeedText) { hc.speedText = nextSpeedText; hudSpeed.textContent = nextSpeedText; }
          if (hc.speedPct !== speedPct) { hc.speedPct = speedPct; hudSpeedFill.style.transform = `scaleX(${speedPct / 100})`; }
          const showSlip = Boolean(myCar.slip && !myCar.finished && !myCar.exploded && !myCar.eliminated);
          if (showSlip && !wasMyCarSlip && serverState.phase === 'race' && !myCar.finished) {
            triggerTactileFeedback('slipstream', { now: hudNow });
          }
          wasMyCarSlip = showSlip;
          if (hc.showSlip !== showSlip) {
            hc.showSlip = showSlip;
            hudSlipEl.style.display = showSlip ? 'block' : 'none';
            announceStatus(showSlip ? hudSlipEl.textContent : '', 'polite', { key: 'hudSlipBadge' });
          }

          const activeMode = raceMeta.mode || lobbyState.mode;
          const isLivePhase = serverState.phase === 'countdown' || serverState.phase === 'race';
          const elimCtx = (isLivePhase && typeof computeEliminationContext === 'function')
            ? computeEliminationContext(cars, lapsTarget, activeMode, Boolean(serverState.isQualifying))
            : null;
          if (typeof hudElimStatus !== 'undefined' && hudElimStatus) {
            const showElimChip = Boolean(elimCtx && elimCtx.active && elimCtx.victimCount > 0 && !myCar.finished && !myCar.eliminated && !myCar.exploded);
            if (showElimChip) {
              const myActiveIdx = elimCtx.activeCars.findIndex(c => c.id === myCar.id);
              const inDropZone = elimCtx.dropIds.has(myCar.id);
              const nextElimText = inDropZone
                ? `ZÓNA VYŘAZENÍ · P${myCar.rank || (myActiveIdx + 1)}/${elimCtx.activeCount}`
                : `BEZPEČÍ +${Math.max(1, elimCtx.safeCount - Math.max(0, myActiveIdx))}`;
              const nextElimZone = inDropZone ? 'danger' : 'safe';
              if (hc.elimText !== nextElimText) {
                hc.elimText = nextElimText;
                if (hudElimStatus.textContent !== nextElimText) hudElimStatus.textContent = nextElimText;
              }
              if (hc.elimZone !== nextElimZone) {
                hc.elimZone = nextElimZone;
                if (hudElimStatus.classList) {
                  hudElimStatus.classList.toggle('elim-danger', inDropZone);
                  hudElimStatus.classList.toggle('elim-safe', !inDropZone);
                }
                if (hudElimStatus.dataset) hudElimStatus.dataset.elimZone = nextElimZone;
                announceStatus(inDropZone ? 'ZÓNA VYŘAZENÍ' : '', 'assertive', { key: 'hudElimStatus' });
              }
              if (hc.elimDisplay !== 'block') {
                hc.elimDisplay = 'block';
                hudElimStatus.style.display = 'block';
              }
            } else {
              if (hc.elimDisplay !== 'none') {
                hc.elimDisplay = 'none';
                hudElimStatus.style.display = 'none';
              }
              if (hc.elimZone !== '') {
                hc.elimZone = '';
                if (hudElimStatus.classList) hudElimStatus.classList.remove('elim-danger', 'elim-safe');
                if (hudElimStatus.dataset) delete hudElimStatus.dataset.elimZone;
                announceStatus('', 'assertive', { key: 'hudElimStatus' });
              }
            }
          }

          const expThreat = (showOffLap && typeof computeExplosionThreat === 'function')
            ? computeExplosionThreat(myCar, cars)
            : null;
          const nextOffLapDisplay = showOffLap ? 'block' : 'none';
          if (hc.offLapDisplay !== nextOffLapDisplay) {
            hc.offLapDisplay = nextOffLapDisplay;
            hudOffLap.style.display = nextOffLapDisplay;
          }
          if (showOffLap && expThreat) {
            const baseOffLapText = `Mimo trať (výbuch): ${(myCar.offSecondsLap || 0).toFixed(1)} s`;
            const tierSuffix = expThreat.tier === 'danger' ? ' · NEBEZPEČÍ' : (expThreat.tier === 'warn' ? ' · RIZIKO' : '');
            const nextOffLapText = baseOffLapText + tierSuffix;
            if (hc.offLapText !== nextOffLapText) {
              hc.offLapText = nextOffLapText;
              if (hudOffLap.textContent !== nextOffLapText) hudOffLap.textContent = nextOffLapText;
            }
            if (hc.offLapTier !== expThreat.tier) {
              hc.offLapTier = expThreat.tier;
              if (hudOffLap.classList) {
                hudOffLap.classList.toggle('off-tier-warn', expThreat.tier === 'warn');
                hudOffLap.classList.toggle('off-tier-danger', expThreat.tier === 'danger');
              }
              if (hudOffLap.dataset) hudOffLap.dataset.threatTier = expThreat.tier;
              if (expThreat.tier === 'danger') {
                announceStatus('Nebezpečí výbuchu při kolizi', 'assertive', { key: 'hudOffLapThreat' });
              } else if (expThreat.tier === 'warn') {
                announceStatus('Zvýšené riziko výbuchu při kolizi', 'polite', { key: 'hudOffLapThreat' });
              } else {
                announceStatus('', 'assertive', { key: 'hudOffLapThreat' });
              }
            }
          } else {
            if (showOffLap) {
              const nextOffLapText = `Mimo trať (výbuch): ${(myCar.offSecondsLap || 0).toFixed(1)} s`;
              if (hc.offLapText !== nextOffLapText) { hc.offLapText = nextOffLapText; hudOffLap.textContent = nextOffLapText; }
            }
            if (hc.offLapTier !== 'safe') {
              hc.offLapTier = 'safe';
              if (hudOffLap.classList) hudOffLap.classList.remove('off-tier-warn', 'off-tier-danger');
              if (hudOffLap.dataset) hudOffLap.dataset.threatTier = 'safe';
              announceStatus('', 'assertive', { key: 'hudOffLapThreat' });
            }
          }

          const isOffNow = Boolean(myCar.off && !myCar.finished && !myCar.exploded && !myCar.eliminated);
          if (isOffNow && !wasMyCarOff && serverState.phase === 'race' && !myCar.finished) {
            triggerTactileFeedback('offTrack', { now: hudNow });
          }
          wasMyCarOff = isOffNow;

          if (hc.isOffNow !== isOffNow) {
            hc.isOffNow = isOffNow;
            hudOffWarn.style.display = isOffNow ? 'block' : 'none';
            announceStatus(isOffNow ? 'MIMO TRAŤ' : '', 'assertive', { key: 'hudOffWarn' });
          }
          const nextOffWarnText = (isOffNow && offTrackNearest && offTrackNearest.dist > 80) ? `MIMO TRAŤ – ${Math.round(offTrackNearest.dist)} m` : 'MIMO TRAŤ';
          if (hc.offWarnText !== nextOffWarnText) {
            hc.offWarnText = nextOffWarnText;
            if (hudOffWarn.textContent !== nextOffWarnText) hudOffWarn.textContent = nextOffWarnText;
          }

          if (hc.explodedFinished !== false) {
            hc.explodedFinished = false;
            hudExplodedWarn.classList.remove('finished-banner');
          }
          if (hc.explodedDisplay !== 'none') {
            hc.explodedDisplay = 'none';
            hudExplodedWarn.style.display = 'none';
          }
          if (hc.explodedText !== '') {
            hc.explodedText = '';
            announceStatus('', 'polite', { key: 'hudExplodedWarn' });
          }
        }

        const activeWeather = raceMeta.weather || lobbyState.weather || 'sunny';
        updateLeaderboard();
        if (spectating) {
          updateEngineSound(0, false, false);
        } else {
          updateEngineSound(myCar.speedKmh, gasPressed, serverState.phase === 'race' && !myCar.finished && !myCar.exploded && !myCar.eliminated);
        }
        updateRainSound(activeWeather, serverState.phase === 'countdown' || serverState.phase === 'race');
        if (typeof syncAudioUnlockUI === 'function') syncAudioUnlockUI();

        if (serverState.phase === 'countdown') {
          if (typeof syncCountdownHint === 'function') syncCountdownHint(true, spectating);
          if (hc.startLightsDisplay !== 'flex') {
            hc.startLightsDisplay = 'flex';
            startLightsEl.style.display = 'flex';
          }
          const lightsOn = Math.min(5, Math.floor(Math.max(0, 3.2 - (serverState.countdownT || 0)) / 0.64) + 1);
          if (hc.lightsOn !== lightsOn) {
            hc.lightsOn = lightsOn;
            for (let i = 0; i < lightNodes.length; i++) lightNodes[i].classList.toggle('on', i < lightsOn);
          }
          if (lightsOn !== lastStartLightsOn) {
            lastStartLightsOn = lightsOn;
            const lightsText = `Startovní světla ${lightsOn} z 5`;
            if (startLightsLabel) startLightsLabel.textContent = lightsText;
            startLightsEl.setAttribute('aria-label', lightsText);
            hc.startLightsAnnounced = lightsText;
            announceStatus(lightsText, 'polite', { key: 'startLights' });
            triggerTactileFeedback('startLight', { lightsOn, now: hudNow });
          }
          if (hc.countdownDisplay !== 'none') {
            hc.countdownDisplay = 'none';
            countdownBanner.style.display = 'none';
          }
          if (hc.countdownText !== '') {
            hc.countdownText = '';
            if (countdownBanner.textContent !== '') countdownBanner.textContent = '';
            announceStatus('', 'polite', { key: 'countdownBanner' });
          }
          const cdNum = Math.ceil(serverState.countdownT);
          if (cdNum !== lastCountdownNum) { lastCountdownNum = cdNum; playTone(cdNum <= 1 ? 880 : 440, 0.18, 'sine', 0.15, 0); }
        } else if (hudNow < goBannerUntil) {
          if (typeof syncCountdownHint === 'function') syncCountdownHint(false, spectating);
          if (hc.startLightsDisplay !== 'none') {
            hc.startLightsDisplay = 'none';
            startLightsEl.style.display = 'none';
          }
          hc.lightsOn = 0;
          if (lastStartLightsOn !== 0) {
            lastStartLightsOn = 0;
            if (startLightsLabel) startLightsLabel.textContent = '';
            startLightsEl.removeAttribute('aria-label');
          }
          if (hc.startLightsAnnounced !== '') {
            hc.startLightsAnnounced = '';
            announceStatus('', 'polite', { key: 'startLights' });
          }
          if (hc.countdownDisplay !== 'block') {
            hc.countdownDisplay = 'block';
            countdownBanner.style.display = 'block';
          }
          if (hc.countdownText !== 'START!') {
            hc.countdownText = 'START!';
            if (countdownBanner.textContent !== 'START!') countdownBanner.textContent = 'START!';
            announceStatus('START!', 'polite', { key: 'countdownBanner' });
          }
        } else {
          if (typeof syncCountdownHint === 'function') syncCountdownHint(false, spectating);
          if (hc.startLightsDisplay !== 'none') {
            hc.startLightsDisplay = 'none';
            startLightsEl.style.display = 'none';
          }
          hc.lightsOn = 0;
          if (lastStartLightsOn !== 0) {
            lastStartLightsOn = 0;
            if (startLightsLabel) startLightsLabel.textContent = '';
            startLightsEl.removeAttribute('aria-label');
          }
          if (hc.startLightsAnnounced !== '') {
            hc.startLightsAnnounced = '';
            announceStatus('', 'polite', { key: 'startLights' });
          }
          if (hc.countdownDisplay !== 'none') {
            hc.countdownDisplay = 'none';
            countdownBanner.style.display = 'none';
          }
          if (hc.countdownText !== '') {
            hc.countdownText = '';
            if (countdownBanner.textContent !== '') countdownBanner.textContent = '';
            announceStatus('', 'polite', { key: 'countdownBanner' });
          }
        }
      }

      // Sprite-cached 8 distinct top-down car models + dynamic steerable front wheels
      const CAR_SPRITE_W = 96, CAR_SPRITE_H = 64, CAR_SPRITE_CX = 48, CAR_SPRITE_CY = 32;
      const carSpriteCache = new Map(), labelWidthCache = new Map(), carLightGradientCache = new WeakMap();
      function getCarLightGradients(ctx, needHeadlight = false, needRearRain = false) {
        let entry = carLightGradientCache.get(ctx);
        if (!entry) {
          entry = { headlightBeam: null, rearRainGlow: null };
          carLightGradientCache.set(ctx, entry);
        }
        if (needHeadlight && !entry.headlightBeam) {
          const beam = ctx.createLinearGradient(20, 0, 62, 0);
          beam.addColorStop(0, 'rgba(254, 249, 195, 0.28)');
          beam.addColorStop(1, 'rgba(254, 249, 195, 0)');
          entry.headlightBeam = beam;
        }
        if (needRearRain && !entry.rearRainGlow) {
          const rg = ctx.createRadialGradient(-21.5, 0, 1, -21.5, 0, 11);
          rg.addColorStop(0, 'rgba(255,30,30,0.82)');
          rg.addColorStop(1, 'rgba(255,30,30,0)');
          entry.rearRainGlow = rg;
        }
        return entry;
      }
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

      function paintSkidMark(car) {
        if (!car || car.exploded || car.eliminated || car.finished) return;
        const sliding = (Math.abs(car.steer || 0) > 0.38 && car.speedKmh > 75) || (car.off && car.speedKmh > 40);
        if (!sliding) return;
        const cH = Math.cos(car.heading), sH = Math.sin(car.heading);
        const bx = car.x - cH * 12, by = car.y - sH * 12;
        const off = car.off ? 1 : 0;
        const dx = sH * 8.5, dy = cH * 8.5;
        const x0 = Math.fround(bx + dx), y0 = Math.fround(by - dy);
        skidX[skidHead] = x0; skidY[skidHead] = y0; skidOff[skidHead] = off;
        skidHead = (skidHead + 1) % SKID_MAX;
        if (skidCount < SKID_MAX) skidCount++;
        const x1 = Math.fround(bx - dx), y1 = Math.fround(by + dy);
        skidX[skidHead] = x1; skidY[skidHead] = y1; skidOff[skidHead] = off;
        skidHead = (skidHead + 1) % SKID_MAX;
        if (skidCount < SKID_MAX) skidCount++;
        if (x0 < skidMinX) skidMinX = x0;
        if (x0 > skidMaxX) skidMaxX = x0;
        if (y0 < skidMinY) skidMinY = y0;
        if (y0 > skidMaxY) skidMaxY = y0;
        if (x1 < skidMinX) skidMinX = x1;
        if (x1 > skidMaxX) skidMaxX = x1;
        if (y1 < skidMinY) skidMinY = y1;
        if (y1 > skidMaxY) skidMaxY = y1;
      }

      function renderSkidMarks(ctx, camC, hw, hh) {
        if (skidCount === 0) return;
        let minX = -Infinity, maxX = Infinity, minY = -Infinity, maxY = Infinity;
        if (camC) {
          minX = camC.x - hw - 3;
          maxX = camC.x + hw + 3;
          minY = camC.y - hh - 3;
          maxY = camC.y + hh + 3;
          if (skidMaxX < minX || skidMinX > maxX || skidMaxY < minY || skidMinY > maxY) return;
        }

        let hasOn = false;
        for (let i = 0; i < skidCount; i++) {
          if (skidOff[i] !== 0) continue;
          const x = skidX[i], y = skidY[i];
          if (camC && (x < minX || x > maxX || y < minY || y > maxY)) continue;
          if (!hasOn) { ctx.beginPath(); hasOn = true; }
          ctx.moveTo(x + 2.3, y);
          ctx.arc(x, y, 2.3, 0, TAU);
        }
        if (hasOn) {
          ctx.fillStyle = 'rgba(9, 13, 22, 0.22)';
          ctx.fill();
        }

        let hasOff = false;
        for (let i = 0; i < skidCount; i++) {
          if (skidOff[i] === 0) continue;
          const x = skidX[i], y = skidY[i];
          if (camC && (x < minX || x > maxX || y < minY || y > maxY)) continue;
          if (!hasOff) { ctx.beginPath(); hasOff = true; }
          ctx.moveTo(x + 2.3, y);
          ctx.arc(x, y, 2.3, 0, TAU);
        }
        if (hasOff) {
          ctx.fillStyle = 'rgba(60, 42, 22, 0.24)';
          ctx.fill();
        }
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

        const rainLightOn = (!prefersReducedMotion && (weather === 'rain' || weather === 'foggy')) ? (Math.floor(performance.now() / 160) % 2 === 0) : true;
        ctx.save(); ctx.rotate(car.heading);

        if (hasPhoto) {
          // Headlight beams in rain, fog, or desert night
          if (!car.exploded && !car.eliminated && modelId !== 'f1' && (weather === 'rain' || weather === 'foggy' || raceMeta.biome === 'desert')) {
            ctx.fillStyle = getCarLightGradients(ctx, true, false).headlightBeam;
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
              ctx.fillStyle = getCarLightGradients(ctx, false, true).rearRainGlow; ctx.beginPath(); ctx.arc(-21.5, 0, 11, 0, TAU); ctx.fill();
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
        if (prefersReducedMotion) {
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
        if (prefersReducedMotion) {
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
        const reducedMotion = typeof prefersReducedMotion !== 'undefined' && prefersReducedMotion;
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
      let minimapCtx = null;
      let minimapMetrics = null;
      const MINIMAP_REDRAW_INTERVAL_MS = 80;
      let lastMinimapRenderMs = -Infinity;
      let lastMinimapStateKey = '';

      function resizeMinimapCanvas() {
        if (!minimapCanvas) return null;
        const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Number(window.devicePixelRatio) : 1;
        const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, 2) : 1;
        const rect = typeof minimapCanvas.getBoundingClientRect === 'function' ? minimapCanvas.getBoundingClientRect() : null;
        const cssW = (rect && rect.width > 0) ? rect.width : (minimapCanvas.clientWidth > 0 ? minimapCanvas.clientWidth : 136);
        const cssH = (rect && rect.height > 0) ? rect.height : (minimapCanvas.clientHeight > 0 ? minimapCanvas.clientHeight : 77);
        const targetW = Math.max(1, Math.round(cssW * dpr));
        const targetH = Math.max(1, Math.round(cssH * dpr));
        if (minimapCanvas.width !== targetW) minimapCanvas.width = targetW;
        if (minimapCanvas.height !== targetH) minimapCanvas.height = targetH;
        minimapMetrics = { cssW, cssH, dpr, targetW, targetH };
        return minimapMetrics;
      }

      function getMinimapViewState() {
        const myMapCar = renderCars.get(myId) || null;
        const myDead = Boolean(myMapCar && (myMapCar.eliminated || myMapCar.exploded));
        const myFinished = Boolean(myMapCar && myMapCar.finished);
        const hasSpectatorState = typeof spectatorState !== 'undefined' && spectatorState !== null;
        const spectatorActive = Boolean(hasSpectatorState && spectatorState.active);
        const lateSpectatorActive = Boolean(typeof lateSpectator !== 'undefined' && lateSpectator && lateSpectator.active);
        const isSpectating = Boolean(myDead || myFinished || spectatorActive || lateSpectatorActive);
        const weather = raceMeta.weather || lobbyState.weather || 'sunny';
        const fogMinimap = weather === 'foggy' && !isSpectating;
        const spectatorMode = isSpectating
          ? (hasSpectatorState && spectatorState.mode === 'overview' ? 'overview' : 'follow')
          : 'none';

        let highlightCar = null;
        if (isSpectating) {
          if (spectatorMode === 'follow' && hasSpectatorState && spectatorState.targetId !== null && spectatorState.targetId !== undefined) {
            const candidate = renderCars.get(spectatorState.targetId);
            if (candidate && !candidate.eliminated && !candidate.exploded && !candidate.finished) {
              highlightCar = candidate;
            }
          }
        } else if (myMapCar) {
          highlightCar = myMapCar;
        }

        return {
          myMapCar,
          myDead,
          myFinished,
          isSpectating,
          spectatorMode,
          fogMinimap,
          highlightCar,
          highlightId: highlightCar ? highlightCar.id : null
        };
      }

      function getMinimapStateKey() {
        const view = getMinimapViewState();
        const myStatus = !view.myMapCar ? 0 : (view.myDead ? 3 : (view.myFinished ? 2 : 1));
        let deadMask = 0;
        let finishedMask = 0;
        let idx = 0;
        for (const car of renderCars.values()) {
          if (car.eliminated || car.exploded) deadMask |= (1 << idx);
          if (car.finished) finishedMask |= (1 << idx);
          idx++;
        }
        const hlKey = view.highlightId !== null && view.highlightId !== undefined ? String(view.highlightId) : '';
        return `${view.fogMinimap ? 1 : 0}|${myStatus}|${view.isSpectating ? 1 : 0}|${view.spectatorMode}|${hlKey}|${renderCars.size}|${deadMask}|${finishedMask}`;
      }

      function renderMinimap() {
        if (typeof resizeMinimapCanvas === 'function') {
          if (!minimapMetrics || minimapMetrics.targetW <= 0 || minimapMetrics.targetH <= 0) {
            resizeMinimapCanvas();
          }
        } else {
          const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Number(window.devicePixelRatio) : 1;
          const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, 2) : 1;
          const rect = typeof minimapCanvas.getBoundingClientRect === 'function' ? minimapCanvas.getBoundingClientRect() : null;
          const cssW = (rect && rect.width > 0) ? rect.width : (minimapCanvas.clientWidth > 0 ? minimapCanvas.clientWidth : 136);
          const cssH = (rect && rect.height > 0) ? rect.height : (minimapCanvas.clientHeight > 0 ? minimapCanvas.clientHeight : 77);
          const targetW = Math.max(1, Math.round(cssW * dpr));
          const targetH = Math.max(1, Math.round(cssH * dpr));
          if (minimapCanvas.width !== targetW) minimapCanvas.width = targetW;
          if (minimapCanvas.height !== targetH) minimapCanvas.height = targetH;
        }
        const ctx = (typeof minimapCtx !== 'undefined')
          ? (minimapCtx || (minimapCtx = minimapCanvas.getContext('2d')))
          : minimapCanvas.getContext('2d');
        const w = minimapCanvas.width, h = minimapCanvas.height;
        if (typeof lastMinimapRenderMs !== 'undefined') {
          lastMinimapRenderMs = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
        }
        if (typeof lastMinimapStateKey !== 'undefined' && typeof getMinimapStateKey === 'function') {
          lastMinimapStateKey = getMinimapStateKey();
        }
        if (!trackData || !trackData.center || trackData.center.length === 0) { ctx.fillStyle = '#090d16'; ctx.fillRect(0, 0, w, h); return; }
        if (!minimapBase || minimapBase.track !== trackData || minimapBase.w !== w || minimapBase.h !== h || minimapBase.worldW !== WORLD_W || minimapBase.worldH !== WORLD_H) {
          const bc = document.createElement('canvas'); bc.width = w; bc.height = h;
          const b = bc.getContext('2d');
          b.fillStyle = '#090d16'; b.fillRect(0, 0, w, h);
          b.save(); b.scale(w / WORLD_W, h / WORLD_H);
          b.strokeStyle = '#64748b'; b.lineWidth = ROAD_HALF * 1.6; b.lineCap = 'round'; b.lineJoin = 'round';
          b.beginPath(); b.moveTo(trackData.center[0].x, trackData.center[0].y);
          for (let i = 1; i < trackData.center.length; i++) b.lineTo(trackData.center[i].x, trackData.center[i].y);
          b.closePath(); b.stroke();
          if (trackData.center.length >= 2) {
            const c0 = trackData.center[0], c1 = trackData.center[1];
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
          minimapBase = { track: trackData, w, h, worldW: WORLD_W, worldH: WORLD_H, canvas: bc };
        }
        ctx.drawImage(minimapBase.canvas, 0, 0);
        ctx.save(); ctx.scale(w / WORLD_W, h / WORLD_H);
        const view = (typeof getMinimapViewState === 'function') ? getMinimapViewState() : (() => {
          const myMapCar = renderCars.get(myId) || null;
          const myDead = Boolean(myMapCar && (myMapCar.eliminated || myMapCar.exploded));
          const myFinished = Boolean(myMapCar && myMapCar.finished);
          const hasSpectatorState = typeof spectatorState !== 'undefined' && spectatorState !== null;
          const lateSpectatorActive = Boolean(typeof lateSpectator !== 'undefined' && lateSpectator && lateSpectator.active);
          const isSpectating = Boolean(myDead || myFinished || (hasSpectatorState && spectatorState.active) || lateSpectatorActive);
          const fogMinimap = (raceMeta.weather || lobbyState.weather || 'sunny') === 'foggy' && !isSpectating;
          const spectatorMode = isSpectating
            ? (hasSpectatorState && spectatorState.mode === 'overview' ? 'overview' : 'follow')
            : 'none';
          let highlightCar = null;
          if (isSpectating) {
            if (spectatorMode === 'follow' && hasSpectatorState && spectatorState.targetId !== null && spectatorState.targetId !== undefined) {
              const candidate = renderCars.get(spectatorState.targetId);
              if (candidate && !candidate.eliminated && !candidate.exploded && !candidate.finished) highlightCar = candidate;
            }
          } else if (myMapCar) {
            highlightCar = myMapCar;
          }
          return { fogMinimap, highlightCar };
        })();
        const { fogMinimap, highlightCar } = view;
        if (!fogMinimap) {
          const prevAlpha = typeof ctx.globalAlpha === 'number' ? ctx.globalAlpha : 1;
          let drewInactive = false;
          for (const car of renderCars.values()) {
            if (!car || (!car.eliminated && !car.exploded && !car.finished)) continue;
            if (!drewInactive) {
              ctx.save();
              ctx.globalAlpha = 0.42;
              drewInactive = true;
            }
            ctx.fillStyle = car.color; ctx.beginPath(); ctx.arc(car.x, car.y, 22, 0, TAU); ctx.fill();
            ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 6; ctx.stroke();
          }
          if (drewInactive) {
            ctx.restore();
            ctx.globalAlpha = prevAlpha;
          }
          for (const car of renderCars.values()) {
            if (!car || car.eliminated || car.exploded || car.finished) continue;
            if (highlightCar && car.id === highlightCar.id) continue;
            ctx.fillStyle = car.color; ctx.beginPath(); ctx.arc(car.x, car.y, 34, 0, TAU); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 10; ctx.stroke();
          }
        }
        if (highlightCar) {
          ctx.beginPath(); ctx.arc(highlightCar.x, highlightCar.y, 58, 0, TAU);
          ctx.strokeStyle = '#090d16'; ctx.lineWidth = 16; ctx.stroke();
          ctx.fillStyle = highlightCar.color; ctx.beginPath(); ctx.arc(highlightCar.x, highlightCar.y, 48, 0, TAU); ctx.fill();
          ctx.strokeStyle = '#f5c518'; ctx.lineWidth = 14; ctx.stroke();
        }
        ctx.restore();
      }

      function renderMinimapThrottled(now) {
        const ts = Number.isFinite(now) ? now : ((typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now());
        const stateKey = getMinimapStateKey();
        const baseStale = !minimapBase || minimapBase.track !== trackData || minimapBase.worldW !== WORLD_W || minimapBase.worldH !== WORLD_H;
        const needsMetrics = !minimapMetrics || minimapMetrics.targetW <= 0 || minimapMetrics.targetH <= 0;
        const stateChanged = stateKey !== lastMinimapStateKey;
        if (baseStale || needsMetrics || stateChanged || (ts - lastMinimapRenderMs) >= MINIMAP_REDRAW_INTERVAL_MS || ts < lastMinimapRenderMs - 1000) {
          renderMinimap();
          lastMinimapRenderMs = ts;
          lastMinimapStateKey = stateKey;
          return true;
        }
        return false;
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
          resizeMinimapCanvas();
          renderMinimap();
          syncSteeringZoneTop();
          refreshSteeringLayoutCache();
          if (steeringPointerId !== null && steeringOriginX !== null && steeringOriginY !== null) {
            positionFloatingWheel(steeringOriginX, steeringOriginY);
          } else {
            steeringWheel.style.transform = '';
            if (typeof wheelModeCue !== 'undefined' && wheelModeCue && wheelModeCue.style) wheelModeCue.style.transform = '';
            if (typeof wheelCompassCue !== 'undefined' && wheelCompassCue && wheelCompassCue.style) wheelCompassCue.style.transform = '';
          }
          if (typeof refreshArrowObstacleRects === 'function') refreshArrowObstacleRects();
        }
        if (screens.draw.classList.contains('active')) { resizeDrawCanvas(); renderDrawCanvas(); }
        if (screens.lobby.classList.contains('active')) {
          if (typeof drawTrackPreview === 'function') drawTrackPreview(lobbyTrackCanvas, trackData);
          if (typeof syncCarGridScrollIndicators === 'function') syncCarGridScrollIndicators();
        }
      }
      window.addEventListener('resize', handleRaceViewportResize);
      window.addEventListener('orientationchange', handleRaceViewportResize);
      if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
        window.visualViewport.addEventListener('resize', handleRaceViewportResize);
      }

      function computeCameraViewSpan(cw, ch, activeWeather, isDeadSpectator, activeSpeed) {
        const isPhone = Math.min(cw, ch) < 500;
        if (!isPhone) {
          const baseSpan = 920;
          if (activeWeather === 'foggy' && !isDeadSpectator) {
            return baseSpan * 0.5;
          }
          return baseSpan / 1.15;
        }
        const speedScale = activeSpeed === 'fast' ? 1.15 : 1;
        const clearSpan = 700 * speedScale;
        if (activeWeather === 'foggy' && !isDeadSpectator) {
          return clearSpan * 0.77;
        }
        return clearSpan;
      }

      function computeCameraZoom(cw, ch, viewSpan) {
        const shortAxis = Math.min(cw, ch);
        const effectiveSpanPx = shortAxis < 500
          ? shortAxis
          : Math.max(cw, Math.min(ch, cw * 1.15));
        return (effectiveSpanPx / viewSpan) * 0.72;
      }

      function computePortraitBiasPx(cw, ch) {
        if (ch <= cw) return 0;
        const desired = Math.min(76, Math.max(44, ch * 0.085));
        return Math.max(0, Math.min(desired, ch / 2 - 120));
      }

      function clampCameraCenter(camX, camY, cw, ch, zoom, anchorY, worldW, worldH, out) {
        const res = out || { x: 0, y: 0 };
        if (!(zoom > 0) || !Number.isFinite(zoom)) {
          res.x = camX;
          res.y = camY;
          return res;
        }
        const halfW = (cw / 2) / zoom;
        if (cw / zoom >= worldW) {
          res.x = worldW / 2;
        } else {
          res.x = Math.max(halfW, Math.min(worldW - halfW, camX));
        }
        const topSpan = anchorY / zoom;
        const bottomSpan = (ch - anchorY) / zoom;
        if (ch / zoom >= worldH) {
          res.y = worldH / 2;
        } else {
          res.y = Math.max(topSpan, Math.min(worldH - bottomSpan, camY));
        }
        return res;
      }

      const overviewCamOut = { x: 0, y: 0, zoom: 1 };
      function computeOverviewCamera(trackCenter, cw, ch, worldW, worldH, roadHalf, out) {
        const res = out || { x: 0, y: 0, zoom: 1 };
        const wW = (Number.isFinite(worldW) && worldW > 0) ? worldW : 1600;
        const wH = (Number.isFinite(worldH) && worldH > 0) ? worldH : 900;
        const trackPad = (Number.isFinite(roadHalf) && roadHalf > 0 ? roadHalf : 58) + 34;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, found = false;
        if (Array.isArray(trackCenter) && trackCenter.length > 0) {
          for (let i = 0; i < trackCenter.length; i++) {
            const pt = trackCenter[i];
            if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
            found = true;
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
          }
        }
        if (found) {
          minX -= trackPad;
          maxX += trackPad;
          minY -= trackPad;
          maxY += trackPad;
        } else {
          minX = 0;
          maxX = wW;
          minY = 0;
          maxY = wH;
        }
        const spanW = Math.max(1, maxX - minX);
        const spanH = Math.max(1, maxY - minY);
        const isPortrait = ch > cw;
        const isShortLandscape = !isPortrait && ch <= 500;
        const marginLeft = isPortrait ? 12 : (isShortLandscape ? 16 : 20);
        const marginRight = marginLeft;
        const marginTop = isPortrait ? 108 : (isShortLandscape ? 68 : 84);
        const marginBottom = isPortrait ? 128 : (isShortLandscape ? 72 : 128);
        const safeW = Math.max(80, cw - marginLeft - marginRight);
        const safeH = Math.max(80, ch - marginTop - marginBottom);
        const overviewZoom = Math.min(safeW / spanW, safeH / spanH);
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        const safeCenterX = (marginLeft + (cw - marginRight)) / 2;
        const safeCenterY = (marginTop + (ch - marginBottom)) / 2;
        res.zoom = overviewZoom;
        res.x = overviewZoom > 0 ? cx - (safeCenterX - cw / 2) / overviewZoom : cx;
        res.y = overviewZoom > 0 ? cy - (safeCenterY - ch / 2) / overviewZoom : cy;
        return res;
      }

      function computeTrackForwardAngle(centerPts, x, y) {
        if (!Array.isArray(centerPts) || centerPts.length < 2) return null;
        let bestDSq = Infinity, bestIdx = -1;
        for (let i = 0; i < centerPts.length; i++) {
          const dx = centerPts[i].x - x, dy = centerPts[i].y - y;
          const dSq = dx * dx + dy * dy;
          if (dSq < bestDSq) { bestDSq = dSq; bestIdx = i; }
        }
        if (bestIdx < 0) return null;
        const n = centerPts.length;
        const prev = centerPts[(bestIdx - 1 + n) % n];
        const next = centerPts[(bestIdx + 1) % n];
        let tx = next.x - prev.x, ty = next.y - prev.y;
        if (tx === 0 && ty === 0) {
          tx = next.x - centerPts[bestIdx].x;
          ty = next.y - centerPts[bestIdx].y;
        }
        if (tx === 0 && ty === 0) return null;
        return Math.atan2(ty, tx);
      }

      function computeClampedWorldRect(cx, cy, halfW, halfH, worldW, worldH, out) {
        const target = out || worldBlitRectOut;
        if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(halfW) || !Number.isFinite(halfH) || halfW <= 0 || halfH <= 0 || !Number.isFinite(worldW) || !Number.isFinite(worldH) || worldW <= 0 || worldH <= 0) {
          target.sx = 0;
          target.sy = 0;
          target.sw = 0;
          target.sh = 0;
          return target;
        }
        const sx = Math.max(0, Math.min(worldW, Math.floor(cx - halfW)));
        const sy = Math.max(0, Math.min(worldH, Math.floor(cy - halfH)));
        const ex = Math.max(0, Math.min(worldW, Math.ceil(cx + halfW)));
        const ey = Math.max(0, Math.min(worldH, Math.ceil(cy + halfH)));
        target.sx = sx;
        target.sy = sy;
        target.sw = Math.max(0, ex - sx);
        target.sh = Math.max(0, ey - sy);
        return target;
      }

      function computeCameraBlitRect(cullX, cullY, cw, ch, camZ, shake, worldW, worldH, out) {
        const target = out || worldBlitRectOut;
        if (!Number.isFinite(camZ) || camZ <= 0 || !Number.isFinite(cw) || cw <= 0 || !Number.isFinite(ch) || ch <= 0) {
          target.sx = 0;
          target.sy = 0;
          target.sw = 0;
          target.sh = 0;
          return target;
        }
        const shakePadX = (shake && Number.isFinite(shake.x)) ? Math.abs(shake.x) / camZ : 0;
        const shakePadY = (shake && Number.isFinite(shake.y)) ? Math.abs(shake.y) / camZ : 0;
        const halfW = cw / (2 * camZ) + shakePadX + WORLD_BLIT_MARGIN;
        const halfH = ch / (2 * camZ) + shakePadY + WORLD_BLIT_MARGIN;
        return computeClampedWorldRect(cullX, cullY, halfW, halfH, worldW, worldH, target);
      }

      function computeClampedOffTrackArrow(cw, ch, anchorY, ang, textWidth, out, exclusions) {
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
        const hasExclusions = Array.isArray(exclusions) && exclusions.length > 0;
        if (hasExclusions && r > 0) {
          const ARROW_PAD = 28;
          for (let i = 0; i < exclusions.length; i++) {
            const e = exclusions[i];
            if (!e || !(e.right > e.left) || !(e.bottom > e.top)) continue;
            const el = e.left - ARROW_PAD;
            const et = e.top - ARROW_PAD;
            const er = e.right + ARROW_PAD;
            const eb = e.bottom + ARROW_PAD;
            let txMin, txMax;
            if (Math.abs(dx) < 1e-6) {
              if (originX <= el || originX >= er) continue;
              txMin = -Infinity;
              txMax = Infinity;
            } else {
              const t1 = (el - originX) / dx;
              const t2 = (er - originX) / dx;
              txMin = t1 < t2 ? t1 : t2;
              txMax = t1 < t2 ? t2 : t1;
            }
            let tyMin, tyMax;
            if (Math.abs(dy) < 1e-6) {
              if (originY <= et || originY >= eb) continue;
              tyMin = -Infinity;
              tyMax = Infinity;
            } else {
              const t1 = (et - originY) / dy;
              const t2 = (eb - originY) / dy;
              tyMin = t1 < t2 ? t1 : t2;
              tyMax = t1 < t2 ? t2 : t1;
            }
            const tEnter = txMin > tyMin ? txMin : tyMin;
            const tExit = txMax < tyMax ? txMax : tyMax;
            if (tExit > 0 && tEnter < r && tEnter <= tExit) {
              r = tEnter <= 0 ? 0 : tEnter;
              if (r <= 0) break;
            }
          }
        }
        if (r < 0) r = 0;
        let ax = Math.max(minX, Math.min(maxX, originX + dx * r));
        let ay = Math.max(minY, Math.min(maxY, originY + dy * r));
        const flipThreshold = isPortrait ? 178 : (isCompactLandscape ? minY + 48 : 76);
        let flipped = ay < flipThreshold;
        const halfTextW = Math.ceil(textWidth / 2) + 8;
        const minLabelX = Math.min(halfTextW, cw / 2);
        const rightLabelBound = isCompactLandscape ? Math.max(0, cw - 146) : cw;
        const maxLabelX = Math.max(minLabelX, Math.min(cw - halfTextW, rightLabelBound - halfTextW));
        let labelX = Math.max(minLabelX, Math.min(maxLabelX, ax));
        let labelY = flipped ? Math.min(ch - 10, ay + 44) : Math.max(20, ay - 30);

        if (hasExclusions) {
          const hitExclusion = (lx, ly) => {
            const lLeft = lx - halfTextW;
            const lRight = lx + halfTextW;
            const lTop = ly - 16;
            const lBottom = ly + 4;
            for (let i = 0; i < exclusions.length; i++) {
              const e = exclusions[i];
              if (!e || !(e.right > e.left) || !(e.bottom > e.top)) continue;
              if (lRight >= e.left && lLeft <= e.right && lBottom >= e.top && lTop <= e.bottom) {
                return i;
              }
            }
            return -1;
          };

          const tryResolveLabel = (candAx, candAy) => {
            const baseFlipped = candAy < flipThreshold;
            const baseLx = Math.max(minLabelX, Math.min(maxLabelX, candAx));
            const baseLy = baseFlipped ? Math.min(ch - 10, candAy + 44) : Math.max(20, candAy - 30);
            if (hitExclusion(baseLx, baseLy) < 0) {
              ax = candAx; ay = candAy; labelX = baseLx; labelY = baseLy; flipped = baseFlipped;
              return true;
            }
            const altFlipped = !baseFlipped;
            const altLy = altFlipped ? Math.min(ch - 10, candAy + 44) : Math.max(20, candAy - 30);
            if (hitExclusion(baseLx, altLy) < 0) {
              ax = candAx; ay = candAy; labelX = baseLx; labelY = altLy; flipped = altFlipped;
              return true;
            }
            let bestDist = Infinity;
            let bestLx = baseLx, bestLy = baseLy, bestFlipped = baseFlipped;
            let found = false;
            const maxIters = exclusions.length + 1;
            for (let side = 0; side < 2; side++) {
              const candLy = side === 0 ? baseLy : altLy;
              const candFl = side === 0 ? baseFlipped : altFlipped;
              // Shift left
              let lx = baseLx;
              for (let iter = 0; iter < maxIters; iter++) {
                const hit = hitExclusion(lx, candLy);
                if (hit < 0) {
                  const d = Math.abs(lx - candAx) + side * 0.01;
                  if (d < bestDist) { bestDist = d; bestLx = lx; bestLy = candLy; bestFlipped = candFl; found = true; }
                  break;
                }
                const nextLx = exclusions[hit].left - halfTextW - 1;
                if (nextLx < minLabelX || nextLx >= lx) break;
                lx = nextLx;
              }
              // Shift right
              lx = baseLx;
              for (let iter = 0; iter < maxIters; iter++) {
                const hit = hitExclusion(lx, candLy);
                if (hit < 0) {
                  const d = Math.abs(lx - candAx) + side * 0.01;
                  if (d < bestDist) { bestDist = d; bestLx = lx; bestLy = candLy; bestFlipped = candFl; found = true; }
                  break;
                }
                const nextLx = exclusions[hit].right + halfTextW + 1;
                if (nextLx > maxLabelX || nextLx <= lx) break;
                lx = nextLx;
              }
            }
            if (found) {
              ax = candAx; ay = candAy; labelX = bestLx; labelY = bestLy; flipped = bestFlipped;
              return true;
            }
            return false;
          };

          if (!tryResolveLabel(ax, ay) && r > 0) {
            const steps = 8;
            for (let s = steps - 1; s >= 0; s--) {
              const rStep = r * (s / steps);
              const candAx = Math.max(minX, Math.min(maxX, originX + dx * rStep));
              const candAy = Math.max(minY, Math.min(maxY, originY + dy * rStep));
              if (tryResolveLabel(candAx, candAy)) break;
            }
          }
        }

        out.ax = ax;
        out.ay = ay;
        out.labelX = Math.max(0, Math.min(cw, labelX));
        out.labelY = Math.max(0, Math.min(ch, labelY));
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

        if (screens.race.classList.contains('active') && trackData) {
          if (raceCanvasCssW <= 0 || raceCanvasCssH <= 0) resizeRaceCanvas();
          const dpr = raceCanvasDpr || 1;
          const cw = raceCanvasCssW || (raceCanvas.width / dpr);
          const ch = raceCanvasCssH || (raceCanvas.height / dpr);
          if (cw <= 0 || ch <= 0) { requestAnimationFrame(renderLoop); return; }
          const ctx = raceCanvas.getContext('2d');
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const activeWeather = raceMeta.weather || lobbyState.weather || 'sunny';
          const activeBiome = raceMeta.biome || lobbyState.biome || 'europe';
          const activeSpeed = raceMeta.speed || lobbyState.speed || 'normal';

          if (snapCount > 0) {
            const renderT = now - RENDER_DELAY_MS;
            let snapA = snapAt(snapCount - 1), snapB = snapA;
            if (renderT <= snapAt(0).t) { snapA = snapB = snapAt(0); }
            else {
              for (let i = 0; i < snapCount - 1; i++) {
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

          const myFocusCar = renderCars.get(myId);
          const isLateSpec = typeof lateSpectator !== 'undefined' && Boolean(lateSpectator && lateSpectator.active);
          const isSpectating = Boolean(isLateSpec || (serverState && serverState.phase === 'race' && myFocusCar && (myFocusCar.finished || myFocusCar.eliminated || myFocusCar.exploded)));
          const inKnockoutHold = Boolean(!isLateSpec && isSpectating && myFocusCar && (myFocusCar.eliminated || myFocusCar.exploded) && typeof isKnockoutHoldActive === 'function' && isKnockoutHoldActive(now));
          const spectateTargetCar = (isSpectating && !inKnockoutHold) ? resolveSpectatorTarget(renderCars) : null;
          const isOverviewSpectator = Boolean(isSpectating && !inKnockoutHold && (spectatorState.mode === 'overview' || !spectateTargetCar));
          const focusCar = inKnockoutHold
            ? myFocusCar
            : (isSpectating
              ? (isOverviewSpectator ? null : spectateTargetCar)
              : (myFocusCar || (renderCars.size > 0 ? renderCars.values().next().value : null)));
          let hasSpectate = false, spectateX = 0, spectateY = 0, spectateZoom = 1;

          offTrackNearest = null;
          let isMyCarOnKerb = false;
          const needKerbScan = Boolean(!isSpectating && myFocusCar && !myFocusCar.off && !myFocusCar.finished && serverState && serverState.phase === 'race' && (Number(myFocusCar.speedKmh) || 0) >= KERB_MIN_SPEED_KMH && bakedTrackCurv && trackData.center && bakedTrackCurv.length === trackData.center.length);
          if (!isSpectating && myFocusCar && trackData.center && (myFocusCar.off || needKerbScan)) {
            let bestDSq = Infinity, bestIdx = -1;
            const centerPts = trackData.center;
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
              } else if (isKerbAtPoint(bestIdx, bestDSq, bakedTrackCurv)) {
                isMyCarOnKerb = true;
              }
            }
          }
          if (isMyCarOnKerb && !wasMyCarKerb) {
            triggerTactileFeedback('kerb', { now });
          }
          wasMyCarKerb = isMyCarOnKerb;

          const viewSpan = computeCameraViewSpan(cw, ch, activeWeather, isSpectating, activeSpeed);
          const zoom = computeCameraZoom(cw, ch, viewSpan);
          const portraitBiasPx = (!isSpectating && focusCar) ? computePortraitBiasPx(cw, ch) : 0;
          const anchorY = ch / 2 - portraitBiasPx;

          if (isOverviewSpectator) {
            const ov = computeOverviewCamera(trackData && trackData.center, cw, ch, WORLD_W, WORLD_H, ROAD_HALF, overviewCamOut);
            spectateZoom = ov.zoom;
            spectateX = ov.x;
            spectateY = ov.y;
            hasSpectate = true;
            spectatorState.camX = null;
            spectatorState.camY = null;
          }

          let camCenterX = 0, camCenterY = 0;
          if (focusCar) {
            clampCameraCenter(focusCar.x, focusCar.y, cw, ch, zoom, anchorY, WORLD_W, WORLD_H, camCenterOut);
            camCenterX = camCenterOut.x;
            camCenterY = camCenterOut.y;
          }

          if (prefersReducedMotion) {
            camTrauma = 0;
          } else if (camTrauma > 0) {
            camTrauma = Math.max(0, camTrauma - CAM_TRAUMA_DECAY * dt);
            camShakePhase += dt;
          }
          computeCameraShake(camTrauma, camShakePhase, prefersReducedMotion, camShakeOut);

          ctx.save();
          if (camShakeOut.x !== 0 || camShakeOut.y !== 0) ctx.translate(camShakeOut.x, camShakeOut.y);
          if (hasSpectate) { ctx.translate(cw / 2, ch / 2); ctx.scale(spectateZoom, spectateZoom); ctx.translate(-spectateX, -spectateY); }
          else if (focusCar) { ctx.translate(cw / 2, anchorY); ctx.scale(zoom, zoom); ctx.translate(-camCenterX, -camCenterY); }
          else { const fs = Math.min(cw / WORLD_W, ch / WORLD_H); ctx.scale(fs, fs); }

          const expectedBakeKey = `${activeWeather}|${activeBiome}|${WORLD_W}`;
          if (!bakedWorldCanvas || bakedWorldKey !== expectedBakeKey) {
            if (typeof ensureTrackCurvature === 'function') ensureTrackCurvature(trackData);
            if (typeof hasPendingBiomeAssets === 'function' && hasPendingBiomeAssets(activeBiome)) {
              if (typeof scheduleDeferredTrackBake === 'function') scheduleDeferredTrackBake(trackData, activeWeather, activeBiome);
            } else {
              bakeRealistic3DTrack(trackData, activeWeather, activeBiome);
            }
          }
          const hasCam = hasSpectate || Boolean(focusCar);
          const camZ = hasSpectate ? spectateZoom : zoom;
          const cullX = hasSpectate ? spectateX : camCenterX;
          const cullY = hasSpectate ? spectateY : (camCenterY + (camZ > 0 ? portraitBiasPx / camZ : 0));
          const camC = hasCam ? { x: cullX, y: cullY } : null;
          const shakePadX = (hasCam && camZ > 0 && Number.isFinite(camShakeOut.x)) ? Math.abs(camShakeOut.x) / camZ : 0;
          const shakePadY = (hasCam && camZ > 0 && Number.isFinite(camShakeOut.y)) ? Math.abs(camShakeOut.y) / camZ : 0;
          const hw = hasCam ? cw / 2 / camZ + shakePadX + 60 : 1e9, hh = hasCam ? ch / 2 / camZ + shakePadY + 60 : 1e9;
          if ((++skidFrameCounter & 1) === 0 && serverState && serverState.phase === 'race') {
            for (const car of renderCars.values()) paintSkidMark(car);
          }
          if (bakedWorldCanvas) {
            if (bakedWorldKey === expectedBakeKey) {
              if (camC) {
                const blitRect = computeCameraBlitRect(cullX, cullY, cw, ch, camZ, camShakeOut, WORLD_W, WORLD_H, worldBlitRectOut);
                if (blitRect.sw > 0 && blitRect.sh > 0) {
                  ctx.drawImage(bakedWorldCanvas, blitRect.sx, blitRect.sy, blitRect.sw, blitRect.sh, blitRect.sx, blitRect.sy, blitRect.sw, blitRect.sh);
                }
              } else {
                ctx.drawImage(bakedWorldCanvas, 0, 0);
              }
            } else if (typeof drawVectorTrack === 'function') {
              drawVectorTrack(ctx, trackData, activeWeather, activeBiome);
            }
          } else if (typeof drawVectorTrack === 'function') {
            drawVectorTrack(ctx, trackData, activeWeather, activeBiome);
          }
          renderSkidMarks(ctx, camC, hw, hh);
          ctx.strokeStyle = 'rgba(226,232,240,0.35)'; ctx.lineWidth = 8; ctx.strokeRect(0, 0, WORLD_W, WORLD_H);
          updateAndRenderTireParticles(ctx, dt, activeWeather, camC, hw, hh);
          const fogHalfSq = (viewSpan / 2) ** 2;
          let ownCarToDraw = null;
          for (const car of renderCars.values()) {
            if (hasCam && (Math.abs(car.x - cullX) > hw || Math.abs(car.y - cullY) > hh)) continue;
            if (activeWeather === 'foggy' && !isSpectating && focusCar && car.id !== focusCar.id) {
              if ((car.x - focusCar.x) ** 2 + (car.y - focusCar.y) ** 2 > fogHalfSq) continue;
            }
            if (car.id === myId) {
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

          const isMyCarOffActive = Boolean(!isSpectating && myFocusCar && myFocusCar.off && !myFocusCar.finished && !myFocusCar.exploded && !myFocusCar.eliminated && serverState && serverState.phase === 'race');
          if (isMyCarOffActive) {
            offTrackVignetteAlpha = prefersReducedMotion ? 0.85 : Math.min(1, offTrackVignetteAlpha + dt * 5.5);
          } else if (isSpectating || !myFocusCar || myFocusCar.finished || myFocusCar.exploded || myFocusCar.eliminated || !serverState || serverState.phase !== 'race') {
            offTrackVignetteAlpha = 0;
          } else {
            offTrackVignetteAlpha = Math.max(0, offTrackVignetteAlpha - dt * 8.5);
          }
          if (offTrackVignetteAlpha > 0.005 && cw > 0 && ch > 0) {
            const vigPulse = prefersReducedMotion ? 1 : (0.82 + 0.18 * Math.sin(now * 0.008));
            ctx.save();
            ctx.globalAlpha = Math.min(1, offTrackVignetteAlpha * vigPulse);
            ctx.drawImage(getOffTrackVignetteCanvas(cw, ch), 0, 0);
            ctx.restore();
          }

          renderTactileRimOverlay(ctx, cw, ch, now);

          if (!isSpectating && offTrackNearest && offTrackNearest.dist > 80 && focusCar) {
            const ang = Math.atan2(offTrackNearest.y - focusCar.y, offTrackNearest.x - focusCar.x);
            const distTxt = `Trať ${Math.round(offTrackNearest.dist)} m`;
            ctx.save(); ctx.font = 'bold 16px sans-serif';
            const arrowPos = computeClampedOffTrackArrow(cw, ch, anchorY, ang, ctx.measureText(distTxt).width, arrowPosOut, arrowObstacleRects);
            ctx.save(); ctx.translate(arrowPos.ax, arrowPos.ay); ctx.rotate(ang);
            ctx.fillStyle = '#f5c518'; ctx.strokeStyle = '#090d16'; ctx.lineWidth = 3;
            poly(ctx, [[26, 0], [-14, -18], [-6, 0], [-14, 18]]); ctx.fill(); ctx.stroke(); ctx.restore();
            ctx.textAlign = 'center'; ctx.lineWidth = 4;
            ctx.strokeStyle = '#090d16'; ctx.fillStyle = '#fff';
            ctx.strokeText(distTxt, arrowPos.labelX, arrowPos.labelY); ctx.fillText(distTxt, arrowPos.labelX, arrowPos.labelY); ctx.restore();
          } else if (!isSpectating && focusCar && focusCar.wrongWay && serverState && serverState.phase === 'race' && !focusCar.finished && !focusCar.exploded && !focusCar.eliminated && trackData && trackData.center && trackData.center.length >= 2) {
            const fwdAng = computeTrackForwardAngle(trackData.center, focusCar.x, focusCar.y);
            if (fwdAng !== null) {
              const turnTxt = 'OTOČ SE';
              ctx.save(); ctx.font = 'bold 16px sans-serif';
              const arrowPos = computeClampedOffTrackArrow(cw, ch, anchorY, fwdAng, ctx.measureText(turnTxt).width, arrowPosOut, arrowObstacleRects);
              ctx.save(); ctx.translate(arrowPos.ax, arrowPos.ay); ctx.rotate(fwdAng);
              ctx.fillStyle = '#ff4d5a'; ctx.strokeStyle = '#090d16'; ctx.lineWidth = 3;
              poly(ctx, [[26, 0], [-14, -18], [-6, 0], [-14, 18]]); ctx.fill(); ctx.stroke(); ctx.restore();
              ctx.textAlign = 'center'; ctx.lineWidth = 4;
              ctx.strokeStyle = '#090d16'; ctx.fillStyle = '#fff';
              ctx.strokeText(turnTxt, arrowPos.labelX, arrowPos.labelY); ctx.fillText(turnTxt, arrowPos.labelX, arrowPos.labelY); ctx.restore();
            }
          }

          renderMinimapThrottled(now);
          updateHUD();
          if (now - debugLastUpdate > 500) {
            statesPerSecond = Math.round(stateMsgCount * 1000 / Math.max(1, now - stateMsgWindowStart));
            stateMsgCount = 0; stateMsgWindowStart = now; debugLastUpdate = now;
            if (showFpsDebug) $('hudDebug').textContent = `${Math.round(lastFrameFps)} FPS · ${statesPerSecond} stavů/s`;
          }
        }
        if (screens.race.classList.contains('active') && !document.hidden) {
          renderRafId = requestAnimationFrame(renderLoop);
        }
      }

      let finishSelfJumpHandler = null;
      function formatResultStatus(r, isQual) {
        if (isQual) {
          return { text: r.totalTime ? formatRaceTime(r.totalTime) : 'nedojel', cls: r.totalTime ? '' : 'is-unfinished' };
        }
        if (r.status === 'exploded') return { text: 'vybouchl', cls: 'is-exploded' };
        if (r.status === 'eliminated') return { text: 'vyřazen', cls: 'is-eliminated' };
        if (r.status === 'unfinished') return { text: 'nedojel', cls: 'is-unfinished' };
        return { text: r.totalTime ? formatRaceTime(r.totalTime) : '—', cls: '' };
      }

      function renderFinishSelfSummary(selfResult, isQual, selfRowEl, expandSelfRow) {
        if (!finishSelfSummary) return;
        if (finishSelfJumpHandler && typeof finishSelfSummary.removeEventListener === 'function') {
          finishSelfSummary.removeEventListener('click', finishSelfJumpHandler);
          finishSelfJumpHandler = null;
        }
        finishSelfSummary.replaceChildren();
        if (!selfResult) {
          finishSelfSummary.hidden = true;
          return;
        }
        const identity = mkEl('span', 'result-identity');
        const rankSpan = mkEl('span', 'result-rank', `${selfResult.position}.`);
        const dot = mkColorDot('color-dot', selfResult.color);
        const mName = (CAR_MODEL_BY_ID[selfResult.carModel] || CAR_MODELS[0]).name;
        const driverBox = mkEl('span', 'result-driver');
        driverBox.appendChild(mkEl('span', 'result-driver-name', `${selfResult.name || 'Jezdec'} (ty)`));
        if (!isQual) {
          const gapTxt = (selfResult.gapToWinner === null || selfResult.gapToWinner === undefined || !Number.isFinite(selfResult.gapToWinner))
            ? '—'
            : ('+' + formatRaceTime(selfResult.gapToWinner));
          const bestLapTxt = selfResult.bestLap ? formatRaceTime(selfResult.bestLap) : '—';
          driverBox.appendChild(mkEl('span', 'result-driver-model', `Mezera ${gapTxt} · Nej. kolo ${bestLapTxt}`));
        } else {
          driverBox.appendChild(mkEl('span', 'result-driver-model', mName));
        }
        identity.append(rankSpan, dot, driverBox);
        const st = formatResultStatus(selfResult, isQual);
        const statusSpan = mkEl('span', st.cls ? `result-status ${st.cls}` : 'result-status', st.text);
        finishSelfSummary.append(identity, statusSpan);
        finishSelfSummary.hidden = false;

        if (selfRowEl && typeof finishSelfSummary.addEventListener === 'function') {
          finishSelfJumpHandler = () => {
            if (typeof selfRowEl.scrollIntoView === 'function') {
              const reduced = typeof prefersReducedMotion !== 'undefined' && prefersReducedMotion;
              selfRowEl.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
            }
            if (!isQual && typeof expandSelfRow === 'function') {
              expandSelfRow(true);
            }
          };
          finishSelfSummary.addEventListener('click', finishSelfJumpHandler);
        }
      }

      function renderResultsList(results, isQual) {
        resultsList.replaceChildren();
        const localId = typeof myId !== 'undefined' ? myId : null;
        let selfResult = null;
        let selfRowEl = null;
        let expandSelfRow = null;
        for (let idx = 0; idx < results.length; idx++) {
          const r = results[idx];
          const isSelf = localId !== null && r.id !== undefined && r.id === localId;
          const isRetired = !isQual && (r.status === 'exploded' || r.status === 'eliminated' || r.status === 'unfinished');
          const podiumCls = (!isRetired && r.position >= 1 && r.position <= 3) ? ` podium-${r.position}` : '';
          const selfCls = isSelf ? ' is-self' : '';
          const row = mkEl('li', `result-row${podiumCls}${selfCls}`);
          const main = mkEl(isQual ? 'div' : 'button', isQual ? 'result-main' : 'result-main result-toggle');
          if (!isQual) main.type = 'button';
          const identity = mkEl('span', 'result-identity');
          const rankSpan = mkEl('span', 'result-rank', `${r.position}.`);
          const dot = mkColorDot('color-dot', r.color);
          const mName = (CAR_MODEL_BY_ID[r.carModel] || CAR_MODELS[0]).name;
          const driverBox = mkEl('span', 'result-driver');
          driverBox.append(
            mkEl('span', 'result-driver-name', `${r.name || 'Jezdec'}${isSelf ? ' (ty)' : ''}`),
            mkEl('span', 'result-driver-model', mName)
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
          if (!isQual) {
            const chevron = mkEl('span', 'result-chevron');
            if (typeof chevron.setAttribute === 'function') chevron.setAttribute('aria-hidden', 'true');
            main.appendChild(chevron);
          }
          row.appendChild(main);

          let setExpanded = null;
          if (!isQual) {
            const detailsId = `resultDetails-${idx}`;
            const detailsWrap = mkEl('div', 'result-details');
            detailsWrap.id = detailsId;
            detailsWrap.hidden = true;
            if (typeof main.setAttribute === 'function') {
              main.setAttribute('aria-expanded', 'false');
              main.setAttribute('aria-controls', detailsId);
            }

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
            detailsWrap.appendChild(metricsGrid);

            if (Array.isArray(r.lapTimes) && r.lapTimes.length > 0) {
              const lapsWrap = mkEl('div', 'result-laps');
              for (let i = 0; i < r.lapTimes.length; i++) {
                const t = r.lapTimes[i];
                const isBest = Boolean(r.bestLap) && t === r.bestLap;
                lapsWrap.appendChild(
                  mkEl('span', isBest ? 'result-lap-chip is-best' : 'result-lap-chip', `K${i + 1} ${formatRaceTime(t)}`)
                );
              }
              detailsWrap.appendChild(lapsWrap);
            }
            row.appendChild(detailsWrap);

            setExpanded = (nextOpen) => {
              const open = Boolean(nextOpen);
              detailsWrap.hidden = !open;
              if (typeof main.setAttribute === 'function') main.setAttribute('aria-expanded', open ? 'true' : 'false');
              if (row.classList && typeof row.classList.toggle === 'function') row.classList.toggle('is-expanded', open);
            };
            if (typeof main.addEventListener === 'function') {
              main.addEventListener('click', () => {
                setExpanded(detailsWrap.hidden);
              });
            }
          }
          if (isSelf) {
            selfResult = r;
            selfRowEl = row;
            expandSelfRow = setExpanded;
          }
          resultsList.appendChild(row);
        }
        if (typeof renderFinishSelfSummary === 'function') {
          renderFinishSelfSummary(selfResult, isQual, selfRowEl, expandSelfRow);
        }
      }

      const initPrefs = boot.getInitialPrefs ? boot.getInitialPrefs() : null;
      if (initPrefs) {
        if (initPrefs.myCarModel && CAR_MODEL_BY_ID[initPrefs.myCarModel]) myCarModel = initPrefs.myCarModel;
        if (typeof initPrefs.hasExplicitCarModel === 'boolean') hasExplicitCarModel = initPrefs.hasExplicitCarModel;
        if (initPrefs.soundPreset && SOUND_PRESETS[initPrefs.soundPreset]) soundPreset = initPrefs.soundPreset;
        if (typeof initPrefs.soundOn === 'boolean') soundOn = initPrefs.soundOn;
      }
      applySoundPref(false);
      applySoundPreset();
      syncDocumentTitle();
      syncClientLoops();
      return {
        joinFromBootstrap() {
          ensureAudio();
          connectAndJoin();
        },
        autoReconnect() {
          if (sessionToken) openSocket(true);
        },
        getIsHost() {
          return isHost;
        },
        isButtonBusy(btn) {
          return isButtonBusy(btn);
        },
        resetHudCache() {
          resetHudCache();
        },
        getScreenFocusFallback() {
          if (typeof SCREEN_FOCUS_TARGETS !== 'undefined' && SCREEN_FOCUS_TARGETS && typeof getActiveScreenName === 'function') {
            return SCREEN_FOCUS_TARGETS[getActiveScreenName()];
          }
          return null;
        },
        clearCachedPrivateTracks() {
          try {
            cloudMyTracks = [];
            cloudTracksLoadedAuthKey = null;
            trackPointsCache.clear();
            if (typeof renderTrackList === 'function' && typeof myTracksListEl !== 'undefined' && myTracksListEl) {
              renderTrackList(myTracksListEl, [], true);
            }
          } catch {}
        },
        onLogout() {
          trackPointsCache.clear();
          cloudMyTracks = [];
          cloudPublicTracks = [];
          cloudTracksLoadedAt = 0;
          cloudTracksLoadedAuthKey = null;
          if (typeof hideTrackDraftRecoveryBanner === 'function') hideTrackDraftRecoveryBanner();
        },
        activateLobbyTab,
        onDrawBannerToggled() {
          if (screens.draw && screens.draw.classList.contains('active')) {
            if (typeof resizeDrawCanvas === 'function') resizeDrawCanvas();
            if (typeof renderDrawCanvas === 'function') renderDrawCanvas();
          }
        },
        buildTracksOAuthReturnDraft() {
          const nameEl = typeof favTrackNameEl !== 'undefined' ? favTrackNameEl : $('favTrackName');
          const pubEl = typeof favTrackPublicEl !== 'undefined' ? favTrackPublicEl : $('favTrackPublic');
          const name = nameEl && typeof nameEl.value === 'string' ? nameEl.value.trim().slice(0, 30) : '';
          const isPublic = Boolean(pubEl && pubEl.checked);
          let track = null;
          if (typeof trackData !== 'undefined' && trackData && Array.isArray(trackData.center) && trackData.center.length >= 6) {
            const pts = trackData.center.map((p) => ({
              x: Math.round(Number(p.x) * 10) / 10,
              y: Math.round(Number(p.y) * 10) / 10
            }));
            const biome = (typeof lobbyState !== 'undefined' && lobbyState && lobbyState.biome) ? lobbyState.biome : 'europe';
            const mapSize = (typeof lobbyState !== 'undefined' && lobbyState && lobbyState.mapSize) ? lobbyState.mapSize : 'standard';
            track = { points: pts, biome, mapSize };
          }
          return { tab: 'tracks', name, isPublic, track };
        },
        tryApplyOAuthReturnInLobby,
        getPrefs() {
          return { myCarModel, hasExplicitCarModel, soundPreset, soundOn };
        },
        syncPrefsFromBootstrap(p) {
          if (!p) return;
          if (p.myCarModel && CAR_MODEL_BY_ID[p.myCarModel]) myCarModel = p.myCarModel;
          if (typeof p.hasExplicitCarModel === 'boolean') hasExplicitCarModel = p.hasExplicitCarModel;
          if (p.soundPreset && SOUND_PRESETS[p.soundPreset]) soundPreset = p.soundPreset;
          if (typeof p.soundOn === 'boolean') soundOn = p.soundOn;
          applySoundPref(false);
          applySoundPreset();
        }
      };
}
