      const $ = (id) => document.getElementById(id);
      const mkEl = (tag, cls, txt) => {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (txt !== undefined) e.textContent = txt;
        return e;
      };

      const VALID_CAR_MODELS = new Set(['f1', 'apollo', 'bugatti', 'koenigsegg', 'mercedes', 'bmw', 'ferrari', 'porsche']);
      const VALID_SOUND_PRESETS = new Set(['v10', 'v6turbo', 'electric']);
      const SESSION_TOKEN_KEY = 'f1_session_token';

      const metaAssetsEl = document.querySelector('meta[name="f1-assets"]');
      let assetMap = {};
      try {
        if (metaAssetsEl && metaAssetsEl.content) assetMap = JSON.parse(metaAssetsEl.content);
      } catch {}

      const joinScreen = $('joinScreen');
      const playerNameInput = $('playerNameInput');
      const joinBtn = $('joinBtn');
      const joinError = $('joinError');
      const srAlertAnnouncer = $('srAlertAnnouncer');
      const srStatusAnnouncer = $('srStatusAnnouncer');

      const prefersReducedMotionMq = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
      let prefersReducedMotion = Boolean(prefersReducedMotionMq && prefersReducedMotionMq.matches);
      if (prefersReducedMotionMq) {
        const onRmChange = (e) => { prefersReducedMotion = Boolean(e.matches); };
        if (typeof prefersReducedMotionMq.addEventListener === 'function') prefersReducedMotionMq.addEventListener('change', onRmChange);
        else if (typeof prefersReducedMotionMq.addListener === 'function') prefersReducedMotionMq.addListener(onRmChange);
      }

      const appConfig = { authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' };
      let authToken = null;
      let authUser = null;
      let myCarModel = 'f1';
      let soundPreset = 'v10';
      let soundOn = true;
      let sessionApi = null;
      let sessionPromise = null;
      let appCssPromise = null;
      let qrModulePromise = null;

      function loadSessionToken() {
        try {
          const v = sessionStorage.getItem(SESSION_TOKEN_KEY);
          return typeof v === 'string' && v.length > 0 ? v : null;
        } catch { return null; }
      }

      const srAnnounceState = new Map();
      const srAnnounceRaf = { assertive: 0, polite: 0 };
      const HUD_ANNOUNCE_KEYS = ['hudWrongWay', 'hudQual', 'hudSlipBadge', 'hudOffWarn', 'hudExplodedWarn', 'hudReconnect', 'startLights', 'countdownBanner', 'spectatorTarget'];

      function announceStatus(msg, politeness = 'polite', options = {}) {
        const opts = options || {};
        const level = politeness === 'assertive' ? 'assertive' : 'polite';
        const target = level === 'assertive' ? srAlertAnnouncer : srStatusAnnouncer;
        const text = msg == null ? '' : String(msg).trim();
        const hasKey = typeof opts.key === 'string' && opts.key.length > 0;
        if (!text) {
          if (hasKey) srAnnounceState.delete(opts.key);
          return false;
        }
        if (hasKey) {
          if (!opts.repeat && srAnnounceState.get(opts.key) === text) return false;
          srAnnounceState.set(opts.key, text);
        }
        if (!target) return false;
        if (srAnnounceRaf[level] && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(srAnnounceRaf[level]);
          srAnnounceRaf[level] = 0;
        }
        if (opts.repeat || target.textContent === text) {
          target.textContent = '';
          if (typeof requestAnimationFrame === 'function') {
            srAnnounceRaf[level] = requestAnimationFrame(() => {
              srAnnounceRaf[level] = 0;
              target.textContent = text;
            });
          } else {
            target.textContent = text;
          }
        } else {
          target.textContent = text;
        }
        return true;
      }

      function resetHudAnnouncements() {
        for (const k of HUD_ANNOUNCE_KEYS) srAnnounceState.delete(k);
      }

      const bannerErrorFields = new WeakMap();
      function attachDescribedBy(field, bannerId) {
        if (!field || !bannerId) return;
        const raw = field.getAttribute('aria-describedby') || '';
        const tokens = raw.split(/\s+/).filter(Boolean);
        if (!tokens.includes(bannerId)) {
          tokens.push(bannerId);
          field.setAttribute('aria-describedby', tokens.join(' '));
        }
      }
      function detachDescribedBy(field, bannerId) {
        if (!field || !bannerId) return;
        const raw = field.getAttribute('aria-describedby') || '';
        const tokens = raw.split(/\s+/).filter((t) => t && t !== bannerId);
        if (tokens.length > 0) field.setAttribute('aria-describedby', tokens.join(' '));
        else field.removeAttribute('aria-describedby');
      }
      function clearBannerFieldError(el) {
        if (!el) return;
        const linked = bannerErrorFields.get(el);
        if (!linked) return;
        bannerErrorFields.delete(el);
        const { field, onInput } = linked;
        if (field) {
          field.removeAttribute('aria-invalid');
          if (el.id) detachDescribedBy(field, el.id);
          if (onInput && typeof field.removeEventListener === 'function') {
            field.removeEventListener('input', onInput);
          }
        }
      }
      function showBannerError(el, msg, options = {}) {
        if (!el) return;
        const wasVisible = el.style.display !== 'none' && el.style.display !== '';
        clearBannerFieldError(el);
        el.textContent = msg || '';
        el.style.display = msg ? 'block' : 'none';
        const isDrawBanner = (typeof drawError !== 'undefined' && el === drawError) || el.id === 'drawError';
        const isVisible = Boolean(msg);
        if (isDrawBanner && (wasVisible || isVisible)) {
          if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.onDrawBannerToggled === 'function') {
            sessionApi.onDrawBannerToggled();
          } else if (typeof screens !== 'undefined' && screens.draw && screens.draw.classList.contains('active')) {
            if (typeof resizeDrawCanvas === 'function') resizeDrawCanvas();
            if (typeof renderDrawCanvas === 'function') renderDrawCanvas();
          }
        }
        if (!msg) return;
        announceStatus(msg, 'assertive', { repeat: true });
        const opts = options || {};
        const field = opts.field || null;
        if (field) {
          field.setAttribute('aria-invalid', 'true');
          if (el.id) attachDescribedBy(field, el.id);
          const onInput = () => {
            showBannerError(el, '');
          };
          if (typeof field.addEventListener === 'function') {
            field.addEventListener('input', onInput);
          }
          bannerErrorFields.set(el, { field, onInput });
          if (opts.focus && typeof field.focus === 'function') {
            try { field.focus({ preventScroll: true }); } catch { field.focus(); }
          }
        }
        if (typeof el.scrollIntoView === 'function') {
          const reduced = Boolean(prefersReducedMotion);
          try {
            el.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
          } catch {
            el.scrollIntoView({ block: 'nearest' });
          }
        }
      }

      // Supabase Google OAuth (PKCE S256 + state validation, zero external SDK)
      const AUTH_TOKEN_KEY = 'f1DrivingAuthTokenV11';
      const PKCE_VERIFIER_KEY = 'f1DrivingOAuthPkceVerifierV11';
      const OAUTH_STATE_KEY = 'f1DrivingOAuthStateV11';
      function base64UrlEncode(bytes) {
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      }

      function randomBase64Url(byteLength = 32) {
        const bytes = new Uint8Array(byteLength);
        crypto.getRandomValues(bytes);
        return base64UrlEncode(bytes);
      }

      async function sha256Base64Url(input) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
        return base64UrlEncode(new Uint8Array(digest));
      }

      function clearOAuthSessionState() {
        try {
          sessionStorage.removeItem(PKCE_VERIFIER_KEY);
          sessionStorage.removeItem(OAUTH_STATE_KEY);
        } catch {}
      }

      function stripAuthHash() {
        if (!window.location.hash) return;
        if (/(?:^|[#&])(access_token|refresh_token|provider_token|error|error_description)=/i.test(window.location.hash)) {
          try { window.history.replaceState(null, '', window.location.pathname + window.location.search); } catch {}
        }
      }

      function clearOAuthQueryParams() {
        try {
          const url = new URL(window.location.href);
          for (const k of ['code', 'state', 'error', 'error_description', 'error_code']) {
            url.searchParams.delete(k);
          }
          const qs = url.searchParams.toString();
          window.history.replaceState(null, '', url.pathname + (qs ? `?${qs}` : '') + url.hash);
        } catch {}
      }

      async function handleOAuthCallback() {
        const params = new URLSearchParams(window.location.search);
        const oauthError = params.get('error');
        const code = params.get('code');
        const returnedState = params.get('state');

        if (oauthError) {
          clearOAuthSessionState();
          clearOAuthQueryParams();
          return 'error';
        }
        if (!code && !returnedState) return 'none';

        let expectedState = null, codeVerifier = null;
        try {
          expectedState = sessionStorage.getItem(OAUTH_STATE_KEY);
          codeVerifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
        } catch {}
        clearOAuthSessionState();
        clearOAuthQueryParams();

        if (!code || !returnedState || !expectedState || !codeVerifier || returnedState !== expectedState) {
          return 'rejected';
        }
        if (!appConfig.authEnabled || !appConfig.supabaseUrl || !appConfig.supabaseAnonKey) {
          return 'rejected';
        }

        try {
          const res = await fetch(`${appConfig.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              apikey: appConfig.supabaseAnonKey
            },
            body: JSON.stringify({ auth_code: code, code_verifier: codeVerifier })
          });
          if (!res.ok) return 'rejected';
          const data = await res.json().catch(() => ({}));
          if (data && typeof data.access_token === 'string' && data.access_token) {
            authToken = data.access_token;
            try { localStorage.setItem(AUTH_TOKEN_KEY, authToken); } catch {}
            return 'exchanged';
          }
        } catch {}
        return 'rejected';
      }

      function updateAuthUI() {
        const loginBtn = $('googleLoginBtn'), row = $('authStatusRow');
        const tracksBtn = $('tabBtnTracks'), tracksPane = $('tabTracks');
        const cloudSec = $('cloudTracksSection'), offlineNote = $('cloudTracksOfflineNote');
        const enabled = Boolean(appConfig.authEnabled);
        if (tracksBtn) {
          tracksBtn.hidden = !enabled;
          if (tracksBtn.style) tracksBtn.style.display = enabled ? '' : 'none';
        }
        if (tracksPane) {
          tracksPane.hidden = !enabled;
          if (!enabled && tracksPane.classList && tracksPane.classList.contains('active') && sessionApi && typeof sessionApi.activateLobbyTab === 'function') {
            sessionApi.activateLobbyTab('race');
          }
        }
        if (cloudSec) {
          cloudSec.hidden = !enabled;
          if (cloudSec.style) cloudSec.style.display = enabled ? 'flex' : 'none';
        }
        if (offlineNote) {
          offlineNote.hidden = enabled;
          if (offlineNote.style) offlineNote.style.display = enabled ? 'none' : 'block';
        }
        if (!enabled) { loginBtn.style.display = 'none'; row.style.display = 'none'; return; }
        if (authUser) {
          loginBtn.style.display = 'none';
          row.style.display = 'flex';
          $('authStatusText').textContent = `Účet: ${authUser.display_name || authUser.email}`;
        } else {
          loginBtn.style.display = 'inline-flex';
          row.style.display = 'none';
        }
      }

      async function apiFetch(url, opts = {}) {
        const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        const res = await fetch(url, { ...opts, headers });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
      }

      const GUEST_PREFS_KEY = 'f1DrivingGuestPrefsV11';
      function readLocalPrefs() {
        try {
          const raw = localStorage.getItem(GUEST_PREFS_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object') return null;
          return {
            ...parsed,
            sound_enabled: typeof parsed.sound_enabled === 'boolean' ? parsed.sound_enabled : true
          };
        } catch {
          return null;
        }
      }

      function writeLocalPrefs() {
        const display_name = (playerNameInput.value || '').trim().slice(0, 20) || 'Hráč';
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.getPrefs === 'function') {
          const p = sessionApi.getPrefs();
          if (p) {
            if (p.myCarModel) myCarModel = p.myCarModel;
            if (p.soundPreset) soundPreset = p.soundPreset;
            if (typeof p.soundOn === 'boolean') soundOn = p.soundOn;
          }
        }
        let sound_enabled = true;
        try { if (typeof soundOn === 'boolean') sound_enabled = soundOn; } catch {}
        try {
          localStorage.setItem(GUEST_PREFS_KEY, JSON.stringify({
            display_name,
            car_model: myCarModel,
            sound_preset: soundPreset,
            sound_enabled
          }));
        } catch {}
      }

      async function saveProfilePrefs() {
        writeLocalPrefs();
        if (!authToken || !appConfig.authEnabled) return;
        try {
          await apiFetch('/api/profile', {
            method: 'PUT',
            body: JSON.stringify({ display_name: (playerNameInput.value || 'Hráč').trim().slice(0, 20), car_model: myCarModel, sound_preset: soundPreset })
          });
        } catch {}
      }

      async function initConfigAndAuth() {
        const localPrefs = readLocalPrefs();
        if (localPrefs) {
          if (typeof localPrefs.display_name === 'string' && localPrefs.display_name.trim()) {
            playerNameInput.value = localPrefs.display_name.trim().slice(0, 20);
          }
          if (typeof localPrefs.car_model === 'string' && ((typeof CAR_MODEL_BY_ID !== 'undefined' && CAR_MODEL_BY_ID[localPrefs.car_model]) || VALID_CAR_MODELS.has(localPrefs.car_model))) {
            myCarModel = localPrefs.car_model;
          }
          if (typeof localPrefs.sound_preset === 'string' && ((typeof SOUND_PRESETS !== 'undefined' && SOUND_PRESETS[localPrefs.sound_preset]) || VALID_SOUND_PRESETS.has(localPrefs.sound_preset))) {
            soundPreset = localPrefs.sound_preset;
          }
          if (typeof localPrefs.sound_enabled === 'boolean') {
            try { if (typeof soundOn === 'boolean') soundOn = localPrefs.sound_enabled; } catch {}
          }
        }
        if (typeof applySoundPref === 'function') applySoundPref(false);
        if (typeof applySoundPreset === 'function') applySoundPreset();
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') {
          sessionApi.syncPrefsFromBootstrap({ myCarModel, soundPreset, soundOn });
        }
        stripAuthHash();
        const searchParams = new URLSearchParams(window.location.search);
        const hasOAuthParams = Boolean(searchParams.get('code') || searchParams.get('state') || searchParams.get('error'));
        let initialToken = authToken;
        if (!initialToken && !hasOAuthParams) {
          try { initialToken = localStorage.getItem(AUTH_TOKEN_KEY); } catch {}
        }
        const configPromise = apiFetch('/api/config');
        let profilePromise = null;
        if (!hasOAuthParams && initialToken) {
          profilePromise = apiFetch('/api/profile', {
            headers: { Authorization: `Bearer ${initialToken}` }
          }).then(
            (prof) => ({ ok: true, prof }),
            (err) => ({ ok: false, err })
          );
        }
        try { const cfg = await configPromise; if (cfg && typeof cfg === 'object') Object.assign(appConfig, cfg); } catch {}
        const callbackStatus = await handleOAuthCallback();
        if (!authToken && callbackStatus !== 'error') {
          if (initialToken) {
            authToken = initialToken;
          } else {
            try { authToken = localStorage.getItem(AUTH_TOKEN_KEY); } catch {}
          }
        }
        if (appConfig.authEnabled && authToken) {
          try {
            let prof;
            if (profilePromise && authToken === initialToken) {
              const result = await profilePromise;
              if (!result.ok) throw result.err;
              prof = result.prof;
            } else {
              prof = await apiFetch('/api/profile');
            }
            authUser = prof;
            if (prof.display_name) playerNameInput.value = prof.display_name;
            if (prof.car_model && ((typeof CAR_MODEL_BY_ID !== 'undefined' && CAR_MODEL_BY_ID[prof.car_model]) || VALID_CAR_MODELS.has(prof.car_model))) myCarModel = prof.car_model;
            if (prof.sound_preset && ((typeof SOUND_PRESETS !== 'undefined' && SOUND_PRESETS[prof.sound_preset]) || VALID_SOUND_PRESETS.has(prof.sound_preset))) { soundPreset = prof.sound_preset; if (typeof applySoundPreset === 'function') applySoundPreset(); }
          } catch {
            authToken = null; authUser = null;
            try { localStorage.removeItem(AUTH_TOKEN_KEY); } catch {}
          }
        }
        updateAuthUI();
        if (typeof applySoundPreset === 'function') applySoundPreset();
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') {
          sessionApi.syncPrefsFromBootstrap({ myCarModel, soundPreset, soundOn });
        }
      }

      const LOBBY_PHASE_LABELS = {
        lobby: 'Lobby',
        countdown: 'Start závodu',
        race: 'Probíhá závod',
        qualPause: 'Po kvalifikaci',
        finish: 'Výsledky závodu'
      };

      function formatLobbyStatus(status) {
        if (!status || typeof status !== 'object') return null;
        const maxPlayers = Number.isFinite(status.maxPlayers) && status.maxPlayers > 0 ? status.maxPlayers : 8;
        const humanCount = Number.isFinite(status.humanCount) && status.humanCount >= 0 ? status.humanCount : 0;
        const totalPlayers = Number.isFinite(status.totalPlayers) && status.totalPlayers >= humanCount ? status.totalPlayers : humanCount;
        const botCount = Math.max(0, totalPlayers - humanCount);
        const phase = typeof status.phase === 'string' ? status.phase : 'lobby';
        const phaseLabel = LOBBY_PHASE_LABELS[phase] || 'Lobby';
        const canJoin = Boolean(status.canJoin);
        const countLabel = botCount > 0
          ? `${humanCount}/${maxPlayers} hráčů (+${botCount} AI)`
          : `${humanCount}/${maxPlayers} hráčů`;
        const availLabel = canJoin
          ? 'Volno k připojení'
          : (phase === 'lobby' ? 'Lobby je plná' : 'Připojení po dojezdu');
        const stateClass = canJoin ? '' : (phase === 'lobby' ? 'is-full' : 'is-busy');
        return { text: `${phaseLabel} · ${countLabel} · ${availLabel}`, stateClass };
      }

      let lobbyStatusInFlight = false;
      let lobbyStatusLastFetchedAt = 0;
      const LOBBY_STATUS_COOLDOWN_MS = 2000;
      async function loadLobbyStatus() {
        const pill = $('lobbyStatusPill');
        if (!pill || lobbyStatusInFlight) return;
        lobbyStatusInFlight = true;
        try {
          const res = await fetch('/api/lobby-status', { cache: 'no-cache' });
          if (!res.ok) return;
          const data = await res.json();
          lobbyStatusLastFetchedAt = Date.now();
          const formatted = formatLobbyStatus(data);
          if (!formatted) return;
          const dot = mkEl('span', 'lobby-status-dot');
          dot.setAttribute('aria-hidden', 'true');
          pill.classList.remove('is-busy', 'is-full');
          if (formatted.stateClass) pill.classList.add(formatted.stateClass);
          pill.replaceChildren(dot, mkEl('span', '', formatted.text));
          pill.hidden = false;
          announceStatus(formatted.text, 'polite', { key: 'lobbyStatusPill' });
        } catch {} finally {
          lobbyStatusInFlight = false;
        }
      }

      $('googleLoginBtn').addEventListener('click', async () => {
        if (!appConfig.supabaseUrl || !window.crypto || !window.crypto.subtle) return;
        try {
          const codeVerifier = randomBase64Url(32);
          const state = randomBase64Url(24);
          const codeChallenge = await sha256Base64Url(codeVerifier);
          sessionStorage.setItem(PKCE_VERIFIER_KEY, codeVerifier);
          sessionStorage.setItem(OAUTH_STATE_KEY, state);
          const authorizeUrl = new URL(`${appConfig.supabaseUrl}/auth/v1/authorize`);
          authorizeUrl.searchParams.set('provider', 'google');
          authorizeUrl.searchParams.set('redirect_to', window.location.origin + '/');
          authorizeUrl.searchParams.set('code_challenge', codeChallenge);
          authorizeUrl.searchParams.set('code_challenge_method', 'S256');
          authorizeUrl.searchParams.set('state', state);
          window.location.href = authorizeUrl.toString();
        } catch {}
      });

      $('logoutBtn').addEventListener('click', () => {
        authToken = null;
        authUser = null;
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.onLogout === 'function') sessionApi.onLogout();
        try { localStorage.removeItem(AUTH_TOKEN_KEY); } catch {}
        clearOAuthSessionState();
        updateAuthUI();
      });

      // Cloud tracks (managed in lazy-loaded session.js)

      let lobbyStatusTimerId = null;
      const LOBBY_STATUS_POLL_MS = 5000;
      function startLobbyStatusLoop() {
        if (lobbyStatusTimerId !== null) return;
        lobbyStatusTimerId = setInterval(loadLobbyStatus, LOBBY_STATUS_POLL_MS);
      }
      function stopLobbyStatusLoop() {
        if (lobbyStatusTimerId !== null) {
          clearInterval(lobbyStatusTimerId);
          lobbyStatusTimerId = null;
        }
      }
      function refreshJoinLobbyStatusIfActive() {
        const joinEl = (typeof screens !== 'undefined' && screens && screens.join) ? screens.join : joinScreen;
        if (!joinEl || !joinEl.classList.contains('active') || document.hidden) return;
        if (Date.now() - lobbyStatusLastFetchedAt < LOBBY_STATUS_COOLDOWN_MS) return;
        loadLobbyStatus();
      }
      window.addEventListener('pageshow', (e) => {
        if (e && e.persisted) refreshJoinLobbyStatusIfActive();
      });
      window.addEventListener('online', refreshJoinLobbyStatusIfActive);
      window.addEventListener('focus', refreshJoinLobbyStatusIfActive);

      function loadAppCss() {
        if (!assetMap.appCss) return Promise.resolve();
        if (appCssPromise) return appCssPromise;
        appCssPromise = new Promise((resolve) => {
          const existing = document.querySelector(`link[rel="stylesheet"][href="${assetMap.appCss}"]`);
          if (existing) { resolve(); return; }
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = assetMap.appCss;
          link.onload = () => resolve();
          link.onerror = () => resolve();
          document.head.appendChild(link);
        });
        return appCssPromise;
      }

      function loadQrModule() {
        if (!qrModulePromise) {
          qrModulePromise = import(assetMap.qr);
        }
        return qrModulePromise;
      }

      const bootBridge = {
        appConfig,
        getAppConfig: () => appConfig,
        getAuthToken: () => authToken,
        getAuthUser: () => authUser,
        getInitialPrefs: () => ({ myCarModel, soundPreset, soundOn }),
        srAnnounceState,
        announceStatus,
        resetHudAnnouncements,
        attachDescribedBy,
        detachDescribedBy,
        clearBannerFieldError,
        showBannerError,
        apiFetch,
        readLocalPrefs,
        writeLocalPrefs,
        saveProfilePrefs,
        updateAuthUI,
        loadLobbyStatus,
        startLobbyStatusLoop,
        stopLobbyStatusLoop,
        loadQrModule
      };

      function loadSessionModule() {
        if (sessionApi) return Promise.resolve(sessionApi);
        if (!sessionPromise) {
          sessionPromise = Promise.all([loadAppCss(), import(assetMap.session)]).then(([, mod]) => {
            sessionApi = mod.initSession(bootBridge);
            return sessionApi;
          });
        }
        return sessionPromise;
      }

      async function triggerJoin() {
        if (joinBtn) joinBtn.disabled = true;
        try {
          const api = await loadSessionModule();
          if (joinBtn) joinBtn.disabled = false;
          api.joinFromBootstrap();
        } catch {
          if (joinBtn) joinBtn.disabled = false;
          showBannerError(joinError, 'Nepodařilo se načíst herní modul. Zkus to prosím znovu.');
        }
      }

      joinBtn.addEventListener('click', () => { triggerJoin(); });
      playerNameInput.addEventListener('input', writeLocalPrefs);
      playerNameInput.addEventListener('change', writeLocalPrefs);
      playerNameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { triggerJoin(); }
      });

      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshJoinLobbyStatusIfActive();
        if (sessionApi) return;
        if (joinScreen && joinScreen.classList.contains('active') && !document.hidden) {
          startLobbyStatusLoop();
        } else {
          stopLobbyStatusLoop();
        }
      });

      initConfigAndAuth();
      loadLobbyStatus();
      if (joinScreen && joinScreen.classList.contains('active') && !document.hidden) {
        startLobbyStatusLoop();
      }
      if (loadSessionToken()) {
        loadSessionModule().then((api) => api.autoReconnect()).catch(() => {});
      }
