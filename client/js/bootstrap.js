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
      const srActionAnnouncer = $('srActionAnnouncer');

      const prefersReducedMotionMq = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
      let prefersReducedMotion = Boolean(prefersReducedMotionMq && prefersReducedMotionMq.matches);
      if (prefersReducedMotionMq) {
        const onRmChange = (e) => { prefersReducedMotion = Boolean(e.matches); };
        if (typeof prefersReducedMotionMq.addEventListener === 'function') prefersReducedMotionMq.addEventListener('change', onRmChange);
        else if (typeof prefersReducedMotionMq.addListener === 'function') prefersReducedMotionMq.addListener(onRmChange);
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
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.getScreenFocusFallback === 'function') {
          const screenFallback = sessionApi.getScreenFocusFallback();
          if (tryFocusCandidate(screenFallback)) return true;
        }
        return false;
      }

      const appConfig = { authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' };
      let authToken = null;
      let authUser = null;
      let myCarModel = 'f1';
      let hasExplicitCarModel = false;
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
      const srAnnounceRaf = { assertive: 0, status: 0, action: 0 };
      const srAnnounceQueue = { assertive: [], status: [] };
      const SR_ACTION_QUEUE_MAX = 8;
      const SR_ACTION_DELAY_MS = 50;
      const srActionQueue = [];
      const HUD_ANNOUNCE_KEYS = ['hudWrongWay', 'hudQual', 'hudSlipBadge', 'hudOffWarn', 'hudOffLapThreat', 'hudElimStatus', 'hudExplodedWarn', 'hudReconnect', 'startLights', 'countdownBanner', 'spectatorTarget'];

      function pumpActionAnnouncer(target) {
        if (!target || srActionQueue.length === 0) {
          srAnnounceRaf.action = 0;
          return;
        }
        const nextText = srActionQueue.shift();
        const commit = () => {
          target.textContent = nextText;
          if (typeof setTimeout === 'function') {
            srAnnounceRaf.action = setTimeout(() => {
              srAnnounceRaf.action = 0;
              if (srActionQueue.length > 0) pumpActionAnnouncer(target);
            }, SR_ACTION_DELAY_MS);
          } else {
            srAnnounceRaf.action = 0;
            if (srActionQueue.length > 0) pumpActionAnnouncer(target);
          }
        };
        if (target.textContent === nextText) {
          target.textContent = '';
          if (typeof setTimeout === 'function') {
            srAnnounceRaf.action = setTimeout(commit, SR_ACTION_DELAY_MS);
          } else {
            commit();
          }
          return;
        }
        commit();
      }

      function scheduleSrAnnouncement(channel, target, text) {
        srAnnounceRaf[channel] = requestAnimationFrame(() => {
          srAnnounceRaf[channel] = 0;
          target.textContent = text;
          const queue = srAnnounceQueue[channel];
          if (queue && queue.length > 0) {
            const nextText = queue.shift();
            scheduleSrAnnouncement(channel, target, nextText);
          }
        });
      }

      function announceStatus(msg, politeness = 'polite', options = {}) {
        const opts = options || {};
        const level = politeness === 'assertive' ? 'assertive' : 'polite';
        const hasDedicatedActionTarget = typeof srActionAnnouncer !== 'undefined' && Boolean(srActionAnnouncer);
        const channel = level === 'assertive'
          ? 'assertive'
          : (opts.channel === 'status'
              ? 'status'
              : (opts.channel === 'action' || (opts.repeat && hasDedicatedActionTarget) ? 'action' : 'status'));
        const actionTarget = hasDedicatedActionTarget ? srActionAnnouncer : srStatusAnnouncer;
        const target = channel === 'assertive'
          ? srAlertAnnouncer
          : (channel === 'action' ? actionTarget : srStatusAnnouncer);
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
        if (channel === 'action') {
          if (srActionQueue.length >= SR_ACTION_QUEUE_MAX) srActionQueue.shift();
          srActionQueue.push(text);
          if (!srAnnounceRaf.action) pumpActionAnnouncer(target);
          return true;
        }
        if (srAnnounceRaf[channel] && typeof requestAnimationFrame === 'function') {
          const queue = srAnnounceQueue[channel];
          if (queue && queue[queue.length - 1] !== text) {
            if (queue.length >= 4) queue.shift();
            queue.push(text);
          }
          return true;
        }
        if (opts.repeat || target.textContent === text) {
          target.textContent = '';
          if (typeof requestAnimationFrame === 'function') {
            scheduleSrAnnouncement(channel, target, text);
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
        if (typeof hudCache !== 'undefined' && hudCache) {
          for (const k of Object.keys(hudCache)) delete hudCache[k];
        } else if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.resetHudCache === 'function') {
          sessionApi.resetHudCache();
        }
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
        const prevLinkedField = (typeof bannerErrorFields !== 'undefined' && bannerErrorFields && bannerErrorFields.get(el)?.field) || null;
        clearBannerFieldError(el);
        const text = msg ? String(msg) : '';
        const opts = options || {};
        const canBuildDom = typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof el.replaceChildren === 'function';
        const isDrawBanner = (typeof drawError !== 'undefined' && el === drawError) || el.id === 'drawError';
        const isJoinBanner = (typeof joinError !== 'undefined' && el === joinError) || el.id === 'joinError';
        const isLobbyBanner = (typeof lobbyError !== 'undefined' && el === lobbyError) || el.id === 'lobbyError';
        if (!text) {
          const clearAndHide = () => {
            if (canBuildDom) {
              el.replaceChildren();
            } else {
              el.textContent = '';
            }
            el.style.display = 'none';
          };
          if (typeof applyFocusSafeState === 'function') {
            const fallbacks = [prevLinkedField];
            if (isJoinBanner) {
              fallbacks.push(() => (typeof $ === 'function' ? $('playerNameInput') : null));
            } else if (isLobbyBanner) {
              fallbacks.push(
                () => (typeof document !== 'undefined' && document.querySelector ? document.querySelector('#lobbyScreen .tab-btn.active') : null),
                () => (typeof $ === 'function' ? $('lobbyTitle') : null)
              );
            } else if (isDrawBanner) {
              fallbacks.push(() => (typeof $ === 'function' && $('drawScreen') ? $('drawScreen').querySelector('.preset-track-btn') : null));
            }
            applyFocusSafeState(el, clearAndHide, fallbacks);
          } else {
            clearAndHide();
          }
        } else {
          if (canBuildDom) {
            const row = document.createElement('div');
            row.className = 'error-banner-row';
            const msgEl = document.createElement('p');
            msgEl.className = 'error-banner-msg';
            msgEl.textContent = text;
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'error-banner-close';
            closeBtn.setAttribute('aria-label', 'Zavřít upozornění');
            closeBtn.textContent = '×';
            closeBtn.addEventListener('click', () => {
              showBannerError(el, '');
            });
            row.append(msgEl, closeBtn);
            if (opts.actionLabel && typeof opts.onAction === 'function') {
              const actions = document.createElement('div');
              actions.className = 'error-banner-actions';
              const actionBtn = document.createElement('button');
              actionBtn.type = 'button';
              actionBtn.className = 'error-banner-action';
              actionBtn.textContent = String(opts.actionLabel);
              actionBtn.addEventListener('click', () => {
                opts.onAction();
              });
              actions.appendChild(actionBtn);
              el.replaceChildren(row, actions);
            } else {
              el.replaceChildren(row);
            }
          } else {
            el.textContent = text;
          }
          el.style.display = 'block';
        }
        const isVisible = Boolean(text);
        if (isDrawBanner && (wasVisible || isVisible)) {
          if (typeof screens !== 'undefined' && screens.draw && screens.draw.classList.contains('active')) {
            if (typeof resizeDrawCanvas === 'function') resizeDrawCanvas();
            if (typeof renderDrawCanvas === 'function') renderDrawCanvas();
          } else if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.onDrawBannerToggled === 'function') {
            sessionApi.onDrawBannerToggled();
          }
        }
        if (!text) return;
        announceStatus(msg, 'assertive', { repeat: true });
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
          const reduced = typeof prefersReducedMotion !== 'undefined' && Boolean(prefersReducedMotion);
          try {
            el.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
          } catch {
            el.scrollIntoView({ block: 'nearest' });
          }
        }
      }

      // Supabase Google OAuth (PKCE S256 + state validation, zero external SDK)
      const AUTH_TOKEN_KEY = 'f1DrivingAuthTokenV11';
      const AUTH_REFRESH_TOKEN_KEY = 'f1DrivingAuthRefreshTokenV11';
      const AUTH_EXPIRES_AT_KEY = 'f1DrivingAuthExpiresAtV11';
      const PKCE_VERIFIER_KEY = 'f1DrivingOAuthPkceVerifierV11';
      const OAUTH_STATE_KEY = 'f1DrivingOAuthStateV11';
      const OAUTH_RETURN_DRAFT_KEY = 'f1DrivingOAuthReturnDraftV11';
      const OAUTH_RETURN_DRAFT_TTL_MS = 15 * 60 * 1000;
      let authRefreshToken = null;
      let authExpiresAt = 0;
      let authRefreshInFlight = null;
      let lastAuthRefreshTransient = false;

      function readStoredAuthToken() {
        try {
          const val = localStorage.getItem(AUTH_TOKEN_KEY);
          return typeof val === 'string' && val ? val : null;
        } catch {
          return null;
        }
      }

      function readStoredRefreshToken() {
        try {
          const val = localStorage.getItem(AUTH_REFRESH_TOKEN_KEY);
          return typeof val === 'string' && val ? val : null;
        } catch {
          return null;
        }
      }

      function readStoredAuthExpiresAt() {
        try {
          const raw = Number(localStorage.getItem(AUTH_EXPIRES_AT_KEY));
          return Number.isFinite(raw) && raw > 0 ? raw : 0;
        } catch {
          return 0;
        }
      }

      function computeAuthExpiresAt(data) {
        if (!data || typeof data !== 'object') return 0;
        const expAt = Number(data.expires_at);
        if (Number.isFinite(expAt) && expAt > 0) {
          return expAt > 1e12 ? Math.floor(expAt) : Math.floor(expAt * 1000);
        }
        const expIn = Number(data.expires_in);
        if (Number.isFinite(expIn) && expIn > 0) {
          return Math.floor(Date.now() + expIn * 1000);
        }
        return 0;
      }

      function persistAuthSession(data, options = {}) {
        if (!data || typeof data.access_token !== 'string' || !data.access_token) return false;
        const replaceRefreshIfMissing = Boolean(options && options.replaceRefreshIfMissing);
        authToken = data.access_token;
        try { localStorage.setItem(AUTH_TOKEN_KEY, authToken); } catch {}
        if (typeof data.refresh_token === 'string' && data.refresh_token) {
          authRefreshToken = data.refresh_token;
          try { localStorage.setItem(AUTH_REFRESH_TOKEN_KEY, authRefreshToken); } catch {}
        } else if (replaceRefreshIfMissing) {
          authRefreshToken = null;
          try { localStorage.removeItem(AUTH_REFRESH_TOKEN_KEY); } catch {}
        }
        const nextExpiresAt = computeAuthExpiresAt(data);
        if (nextExpiresAt > 0) {
          authExpiresAt = nextExpiresAt;
          try { localStorage.setItem(AUTH_EXPIRES_AT_KEY, String(nextExpiresAt)); } catch {}
        } else {
          authExpiresAt = 0;
          try { localStorage.removeItem(AUTH_EXPIRES_AT_KEY); } catch {}
        }
        return true;
      }

      function clearStoredAuthCredentials() {
        authToken = null;
        authRefreshToken = null;
        authExpiresAt = 0;
        try {
          localStorage.removeItem(AUTH_TOKEN_KEY);
          localStorage.removeItem(AUTH_REFRESH_TOKEN_KEY);
          localStorage.removeItem(AUTH_EXPIRES_AT_KEY);
        } catch {}
      }

      function clearCachedPrivateTracks() {
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.clearCachedPrivateTracks === 'function') {
          sessionApi.clearCachedPrivateTracks();
          return;
        }
        try {
          if (typeof cloudMyTracks !== 'undefined') cloudMyTracks = [];
          if (typeof cloudTracksLoadedAuthKey !== 'undefined') cloudTracksLoadedAuthKey = null;
          if (typeof trackPointsCache !== 'undefined' && trackPointsCache && typeof trackPointsCache.clear === 'function') {
            trackPointsCache.clear();
          }
          if (typeof renderTrackList === 'function' && typeof myTracksListEl !== 'undefined' && myTracksListEl) {
            renderTrackList(myTracksListEl, [], true);
          }
        } catch {}
      }

      function handleExpiredAuthSession() {
        clearStoredAuthCredentials();
        authUser = null;
        clearCachedPrivateTracks();
        if (typeof updateAuthUI === 'function') updateAuthUI();
      }

      async function refreshAuthSession(failedAccessToken = null) {
        lastAuthRefreshTransient = false;
        if (!appConfig || !appConfig.authEnabled || !appConfig.supabaseUrl || !appConfig.supabaseAnonKey) {
          return false;
        }
        if (authRefreshInFlight) {
          return authRefreshInFlight;
        }
        const run = (async () => {
          const storedAccess = readStoredAuthToken();
          const storedRefresh = readStoredRefreshToken();
          const storedExpiresAt = readStoredAuthExpiresAt();
          if (failedAccessToken && storedAccess && storedAccess !== failedAccessToken) {
            authToken = storedAccess;
            if (storedRefresh) authRefreshToken = storedRefresh;
            authExpiresAt = storedExpiresAt;
            return true;
          }
          if (failedAccessToken && authToken && authToken !== failedAccessToken) {
            return true;
          }
          const refreshToken = storedRefresh || authRefreshToken;
          if (!refreshToken) {
            return false;
          }
          let res;
          try {
            res = await fetch(`${appConfig.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                apikey: appConfig.supabaseAnonKey
              },
              body: JSON.stringify({ refresh_token: refreshToken })
            });
          } catch {
            lastAuthRefreshTransient = true;
            return false;
          }
          if (!res.ok) {
            if (res.status >= 500 || res.status === 0) {
              lastAuthRefreshTransient = true;
              return false;
            }
            const latestAccess = readStoredAuthToken();
            const latestRefresh = readStoredRefreshToken();
            if (failedAccessToken && latestAccess && latestAccess !== failedAccessToken) {
              authToken = latestAccess;
              if (latestRefresh) authRefreshToken = latestRefresh;
              authExpiresAt = readStoredAuthExpiresAt();
              return true;
            }
            return false;
          }
          const data = await res.json().catch(() => ({}));
          if (persistAuthSession(data, { replaceRefreshIfMissing: false })) {
            return true;
          }
          return false;
        })();
        authRefreshInFlight = run;
        try {
          return await run;
        } finally {
          if (authRefreshInFlight === run) authRefreshInFlight = null;
        }
      }

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('storage', (ev) => {
          if (!ev || (ev.key !== null && ev.key !== AUTH_TOKEN_KEY && ev.key !== AUTH_REFRESH_TOKEN_KEY && ev.key !== AUTH_EXPIRES_AT_KEY)) {
            return;
          }
          const nextAccess = readStoredAuthToken();
          const nextRefresh = readStoredRefreshToken();
          const nextExpiresAt = readStoredAuthExpiresAt();
          if (!nextAccess) {
            authToken = null;
            authRefreshToken = null;
            authExpiresAt = 0;
            if (authUser) {
              authUser = null;
              clearCachedPrivateTracks();
              if (typeof updateAuthUI === 'function') updateAuthUI();
            }
          } else {
            authToken = nextAccess;
            authRefreshToken = nextRefresh;
            authExpiresAt = nextExpiresAt;
          }
        });
      }

      function clearOAuthReturnDraft() {
        try { sessionStorage.removeItem(OAUTH_RETURN_DRAFT_KEY); } catch {}
      }

      function saveOAuthReturnDraft(draft) {
        if (!draft || typeof draft !== 'object') return;
        try {
          sessionStorage.setItem(OAUTH_RETURN_DRAFT_KEY, JSON.stringify({
            ...draft,
            savedAt: Date.now()
          }));
        } catch {}
      }

      function readOAuthReturnDraft() {
        try {
          const raw = sessionStorage.getItem(OAUTH_RETURN_DRAFT_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object') {
            clearOAuthReturnDraft();
            return null;
          }
          const savedAt = Number(parsed.savedAt);
          if (!Number.isFinite(savedAt) || (Date.now() - savedAt) > OAUTH_RETURN_DRAFT_TTL_MS) {
            clearOAuthReturnDraft();
            return null;
          }
          return parsed;
        } catch {
          clearOAuthReturnDraft();
          return null;
        }
      }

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
          clearOAuthReturnDraft();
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
          clearOAuthReturnDraft();
          return 'rejected';
        }
        if (!appConfig.authEnabled || !appConfig.supabaseUrl || !appConfig.supabaseAnonKey) {
          clearOAuthReturnDraft();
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
          if (!res.ok) {
            clearOAuthReturnDraft();
            return 'rejected';
          }
          const data = await res.json().catch(() => ({}));
          if (persistAuthSession(data, { replaceRefreshIfMissing: true })) {
            return 'exchanged';
          }
        } catch {}
        clearOAuthReturnDraft();
        return 'rejected';
      }

      function updateAuthUI() {
        const loginBtn = $('googleLoginBtn'), row = $('authStatusRow');
        const tracksBtn = $('tabBtnTracks'), tracksPane = $('tabTracks');
        const cloudSec = $('cloudTracksSection'), offlineNote = $('cloudTracksOfflineNote');
        const tracksSignInCard = $('tracksSignInCard');
        const cloudTrackSaveBlock = $('cloudTrackSaveBlock');
        const myTracksBlock = $('myTracksBlock');
        const enabled = Boolean(appConfig.authEnabled);
        const hostMode = typeof isHost !== 'undefined' ? Boolean(isHost) : (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.getIsHost === 'function' ? Boolean(sessionApi.getIsHost()) : true);
        if (tracksBtn) {
          const showTracks = enabled && hostMode;
          tracksBtn.hidden = !showTracks;
          if (tracksBtn.style) tracksBtn.style.display = showTracks ? '' : 'none';
        }
        if (tracksPane) {
          const showTracks = enabled && hostMode;
          tracksPane.hidden = !showTracks;
          if (!showTracks && tracksPane.classList && tracksPane.classList.contains('active')) {
            if (typeof activateLobbyTab === 'function') activateLobbyTab(hostMode ? 'race' : 'guestSetup');
            else if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.activateLobbyTab === 'function') sessionApi.activateLobbyTab(hostMode ? 'race' : 'guestSetup');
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
        if (!enabled) {
          if (tracksSignInCard) { tracksSignInCard.hidden = true; if (tracksSignInCard.style) tracksSignInCard.style.display = 'none'; }
          if (cloudTrackSaveBlock) { cloudTrackSaveBlock.hidden = true; if (cloudTrackSaveBlock.style) cloudTrackSaveBlock.style.display = 'none'; }
          if (myTracksBlock) { myTracksBlock.hidden = true; if (myTracksBlock.style) myTracksBlock.style.display = 'none'; }
          applyFocusSafeState(
            row,
            () => {
              loginBtn.style.display = 'none';
              row.style.display = 'none';
            },
            [loginBtn, $('playerNameInput')]
          );
          return;
        }
        if (authUser) {
          if (tracksSignInCard) { tracksSignInCard.hidden = true; if (tracksSignInCard.style) tracksSignInCard.style.display = 'none'; }
          if (cloudTrackSaveBlock) { cloudTrackSaveBlock.hidden = false; if (cloudTrackSaveBlock.style) cloudTrackSaveBlock.style.display = ''; }
          if (myTracksBlock) { myTracksBlock.hidden = false; if (myTracksBlock.style) myTracksBlock.style.display = ''; }
          applyFocusSafeState(
            loginBtn,
            () => {
              loginBtn.style.display = 'none';
              row.style.display = 'flex';
              $('authStatusText').textContent = `Účet: ${authUser.display_name || authUser.email}`;
            },
            [$('logoutBtn'), $('playerNameInput')]
          );
        } else {
          if (tracksSignInCard) { tracksSignInCard.hidden = false; if (tracksSignInCard.style) tracksSignInCard.style.display = 'flex'; }
          if (cloudTrackSaveBlock) { cloudTrackSaveBlock.hidden = true; if (cloudTrackSaveBlock.style) cloudTrackSaveBlock.style.display = 'none'; }
          if (myTracksBlock) { myTracksBlock.hidden = true; if (myTracksBlock.style) myTracksBlock.style.display = 'none'; }
          applyFocusSafeState(
            row,
            () => {
              loginBtn.style.display = 'inline-flex';
              row.style.display = 'none';
            },
            [loginBtn, $('playerNameInput')]
          );
        }
      }

      const TECHNICAL_ERROR_RE = /\b(?:HTTP\s*\d{3}|Supabase|API\s+endpoint|PostgREST|PGRST\w*|TypeError|SyntaxError|ReferenceError|Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ERR_[A-Z_]+|AbortError|TimeoutError|Bad Gateway|Service Unavailable|Internal Server Error|Gateway Timeout|Unauthorized|Forbidden|Not Found|Too Many Requests)\b|<\/?[a-z][\s\S]*>/i;

      function isSafeCzechErrorMessage(msg) {
        if (typeof msg !== 'string') return false;
        const trimmed = msg.trim();
        if (!trimmed || trimmed.length > 240) return false;
        return !TECHNICAL_ERROR_RE.test(trimmed);
      }

      function mapApiErrorMessage(errOrMessage, status) {
        const isObj = errOrMessage && typeof errOrMessage === 'object';
        const errName = isObj && typeof errOrMessage.name === 'string' ? errOrMessage.name : '';
        const rawMsg = isObj
          ? (typeof errOrMessage.message === 'string' ? errOrMessage.message.trim() : '')
          : (typeof errOrMessage === 'string' ? errOrMessage.trim() : '');
        let code = Number.isInteger(status) ? status : (isObj && Number.isInteger(errOrMessage.status) ? errOrMessage.status : 0);
        if (!code && rawMsg) {
          const httpMatch = rawMsg.match(/^HTTP\s+(\d{3})\b/i);
          if (httpMatch) code = Number(httpMatch[1]);
        }

        if (errName === 'AbortError' || errName === 'TimeoutError' || /\b(?:timeout|timed out|aborted)\b/i.test(rawMsg)) {
          return 'Požadavek vypršel. Zkontroluj připojení a zkus to znovu.';
        }

        if (!code) {
          const isNetworkErr =
            errName === 'TypeError' ||
            /(?:Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND|ERR_NETWORK|ERR_INTERNET_DISCONNECTED)/i.test(rawMsg) ||
            (typeof navigator !== 'undefined' && navigator && navigator.onLine === false);
          if (isNetworkErr) {
            return 'Nepodařilo se připojit k serveru. Zkontroluj připojení a zkus to znovu.';
          }
          return isSafeCzechErrorMessage(rawMsg)
            ? rawMsg
            : 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.';
        }

        if (code === 401) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Přihlášení vypršelo. Přihlas se prosím znovu.';
        }
        if (code === 403) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'K této akci nemáš oprávnění.';
        }
        if (code === 404) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Požadovaná položka nebyla nalezena.';
        }
        if (code === 429) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Příliš mnoho požadavků. Zkus to prosím za chvíli znovu.';
        }
        if (code === 503) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Cloudové ukládání tratí je momentálně nedostupné. Zkus to prosím později.';
        }
        if (code >= 500) {
          return 'Server má momentálně potíže. Zkus to prosím za chvíli znovu.';
        }
        if (code >= 400 && code < 500) {
          return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Požadavek se nepodařilo zpracovat. Zkontroluj zadané údaje a zkus to znovu.';
        }
        return isSafeCzechErrorMessage(rawMsg) ? rawMsg : 'Nepodařilo se dokončit požadavek. Zkus to prosím znovu.';
      }

      function formatApiErrorMessage(err) {
        if (err && err.isUserMessage === true && typeof err.message === 'string' && err.message.trim()) {
          return err.message.trim();
        }
        return mapApiErrorMessage(err, err && err.status);
      }

      async function apiFetch(url, opts = {}) {
        const {
          skipAuthRefresh = false,
          skipExpiredAuthHandler = false,
          ...fetchOpts
        } = opts || {};
        const baseHeaders = { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) };
        const explicitAuth = baseHeaders.Authorization || baseHeaders.authorization || '';
        let requestToken = null;
        if (explicitAuth) {
          const bearerMatch = String(explicitAuth).match(/^Bearer\s+(.+)$/i);
          requestToken = bearerMatch ? bearerMatch[1].trim() : null;
        } else if (authToken) {
          requestToken = authToken;
          baseHeaders.Authorization = `Bearer ${authToken}`;
        }
        const isAuthenticated = Boolean(explicitAuth || authToken);
        const executeRequest = async (headers) => {
          let res;
          try {
            res = await fetch(url, { ...fetchOpts, headers });
          } catch (err) {
            const mapped = new Error(mapApiErrorMessage(err, 0));
            mapped.status = 0;
            mapped.isUserMessage = true;
            throw mapped;
          }
          const data = await res.json().catch(() => ({}));
          return { res, data };
        };

        let { res, data } = await executeRequest(baseHeaders);
        if (!res.ok && res.status === 401 && isAuthenticated) {
          if (!skipAuthRefresh && typeof refreshAuthSession === 'function') {
            const refreshed = await refreshAuthSession(requestToken);
            if (refreshed && authToken) {
              const retryHeaders = { ...baseHeaders };
              delete retryHeaders.authorization;
              retryHeaders.Authorization = `Bearer ${authToken}`;
              ({ res, data } = await executeRequest(retryHeaders));
              if (res.ok) return data;
              if (res.status === 401 && !skipExpiredAuthHandler && typeof handleExpiredAuthSession === 'function') {
                handleExpiredAuthSession();
              }
            } else {
              const isTransientRefreshFailure = typeof lastAuthRefreshTransient !== 'undefined' && Boolean(lastAuthRefreshTransient);
              if (!isTransientRefreshFailure && !skipExpiredAuthHandler && typeof handleExpiredAuthSession === 'function') {
                handleExpiredAuthSession();
              }
            }
          } else if (!skipExpiredAuthHandler && typeof handleExpiredAuthSession === 'function') {
            handleExpiredAuthSession();
          }
        }
        if (!res.ok) {
          const mapped = new Error(mapApiErrorMessage(data && data.error, res.status));
          mapped.status = res.status;
          mapped.isUserMessage = true;
          throw mapped;
        }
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
        let sound_enabled = true;
        try { if (typeof soundOn === 'boolean') sound_enabled = soundOn; } catch {}
        let explicitCar = true;
        try { if (typeof hasExplicitCarModel === 'boolean') explicitCar = hasExplicitCarModel; } catch {}
        const prefs = {
          display_name,
          sound_preset: soundPreset,
          sound_enabled
        };
        if (explicitCar && myCarModel && (typeof CAR_MODEL_BY_ID !== 'undefined' ? Boolean(CAR_MODEL_BY_ID[myCarModel]) : VALID_CAR_MODELS.has(myCarModel))) {
          prefs.car_model = myCarModel;
        }
        try {
          localStorage.setItem(GUEST_PREFS_KEY, JSON.stringify(prefs));
        } catch {}
      }

      async function saveProfilePrefs() {
        writeLocalPrefs();
        if (!authToken || !appConfig.authEnabled) return;
        try {
          let explicitCar = true;
          try { if (typeof hasExplicitCarModel === 'boolean') explicitCar = hasExplicitCarModel; } catch {}
          const body = { display_name: (playerNameInput.value || 'Hráč').trim().slice(0, 20), sound_preset: soundPreset };
          if (explicitCar && myCarModel && (typeof CAR_MODEL_BY_ID !== 'undefined' ? Boolean(CAR_MODEL_BY_ID[myCarModel]) : VALID_CAR_MODELS.has(myCarModel))) body.car_model = myCarModel;
          await apiFetch('/api/profile', {
            method: 'PUT',
            body: JSON.stringify(body)
          });
        } catch {}
      }

      async function initConfigAndAuth() {
        const localPrefs = readLocalPrefs();
        if (localPrefs) {
          if (typeof localPrefs.display_name === 'string' && localPrefs.display_name.trim()) {
            playerNameInput.value = localPrefs.display_name.trim().slice(0, 20);
          }
          if (typeof localPrefs.car_model === 'string' && (typeof CAR_MODEL_BY_ID !== 'undefined' ? Boolean(CAR_MODEL_BY_ID[localPrefs.car_model]) : VALID_CAR_MODELS.has(localPrefs.car_model))) {
            myCarModel = localPrefs.car_model;
            try { if (typeof hasExplicitCarModel === 'boolean') hasExplicitCarModel = true; } catch {}
          }
          if (typeof localPrefs.sound_preset === 'string' && (typeof SOUND_PRESETS !== 'undefined' ? Boolean(SOUND_PRESETS[localPrefs.sound_preset]) : VALID_SOUND_PRESETS.has(localPrefs.sound_preset))) {
            soundPreset = localPrefs.sound_preset;
          }
          if (typeof localPrefs.sound_enabled === 'boolean') {
            try { if (typeof soundOn === 'boolean') soundOn = localPrefs.sound_enabled; } catch {}
          }
        }
        if (typeof applySoundPref === 'function') if (typeof applySoundPreset === 'function') applySoundPreset(); if (typeof applySoundPref === 'function') applySoundPref(false); if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') sessionApi.syncPrefsFromBootstrap({ myCarModel, hasExplicitCarModel, soundPreset, soundOn });
        if (typeof applySoundPreset === 'function') applySoundPreset(); if (typeof applySoundPref === 'function') applySoundPref(false); if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') sessionApi.syncPrefsFromBootstrap({ myCarModel, hasExplicitCarModel, soundPreset, soundOn });
        stripAuthHash();
        const searchParams = new URLSearchParams(window.location.search);
        const hasOAuthParams = Boolean(searchParams.get('code') || searchParams.get('state') || searchParams.get('error'));
        let initialToken = authToken;
        if (!initialToken && !hasOAuthParams) {
          initialToken = readStoredAuthToken();
        }
        const configPromise = apiFetch('/api/config');
        let profilePromise = null;
        if (!hasOAuthParams && initialToken) {
          profilePromise = apiFetch('/api/profile', {
            headers: { Authorization: `Bearer ${initialToken}` },
            skipAuthRefresh: true,
            skipExpiredAuthHandler: true
          }).then(
            (prof) => ({ ok: true, prof }),
            (err) => ({ ok: false, err })
          );
        }
        try { Object.assign(appConfig, await configPromise); } catch {}
        const callbackStatus = await handleOAuthCallback();
        if (!authToken && callbackStatus !== 'error') {
          if (initialToken) {
            authToken = initialToken;
          } else {
            authToken = readStoredAuthToken();
          }
        }
        if (!authRefreshToken && callbackStatus !== 'error') {
          authRefreshToken = readStoredRefreshToken();
        }
        if (!authExpiresAt && callbackStatus !== 'error') {
          authExpiresAt = readStoredAuthExpiresAt();
        }
        if (appConfig.authEnabled && (authToken || authRefreshToken)) {
          try {
            let prof = null;
            if (!authToken && authRefreshToken) {
              const refreshed = await refreshAuthSession(null);
              if (refreshed && authToken) {
                prof = await apiFetch('/api/profile', {
                  skipAuthRefresh: true,
                  skipExpiredAuthHandler: true
                });
              } else if (!lastAuthRefreshTransient) {
                handleExpiredAuthSession();
              }
            } else if (profilePromise && authToken === initialToken) {
              const result = await profilePromise;
              if (!result.ok) throw result.err;
              prof = result.prof;
            } else {
              prof = await apiFetch('/api/profile', {
                skipAuthRefresh: true,
                skipExpiredAuthHandler: true
              });
            }
            if (prof) {
              authUser = prof;
              if (prof.display_name) playerNameInput.value = prof.display_name;
              if (prof.car_model && (typeof CAR_MODEL_BY_ID !== 'undefined' ? Boolean(CAR_MODEL_BY_ID[prof.car_model]) : VALID_CAR_MODELS.has(prof.car_model))) {
                myCarModel = prof.car_model;
                try { if (typeof hasExplicitCarModel === 'boolean') hasExplicitCarModel = true; } catch {}
              }
              if (prof.sound_preset && (typeof SOUND_PRESETS !== 'undefined' ? Boolean(SOUND_PRESETS[prof.sound_preset]) : VALID_SOUND_PRESETS.has(prof.sound_preset))) { soundPreset = prof.sound_preset; if (typeof applySoundPreset === 'function') applySoundPreset(); if (typeof applySoundPref === 'function') applySoundPref(false); if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') sessionApi.syncPrefsFromBootstrap({ myCarModel, hasExplicitCarModel, soundPreset, soundOn }); }
            }
          } catch (err) {
            const errStatus = err && Number.isInteger(err.status) ? err.status : 0;
            if (errStatus === 401) {
              const refreshed = await refreshAuthSession(authToken);
              if (refreshed && authToken) {
                try {
                  const prof = await apiFetch('/api/profile', {
                    skipAuthRefresh: true,
                    skipExpiredAuthHandler: true
                  });
                  authUser = prof;
                  if (prof.display_name) playerNameInput.value = prof.display_name;
                  if (prof.car_model && (typeof CAR_MODEL_BY_ID !== 'undefined' ? Boolean(CAR_MODEL_BY_ID[prof.car_model]) : VALID_CAR_MODELS.has(prof.car_model))) {
                    myCarModel = prof.car_model;
                    try { if (typeof hasExplicitCarModel === 'boolean') hasExplicitCarModel = true; } catch {}
                  }
                  if (prof.sound_preset && (typeof SOUND_PRESETS !== 'undefined' ? Boolean(SOUND_PRESETS[prof.sound_preset]) : VALID_SOUND_PRESETS.has(prof.sound_preset))) { soundPreset = prof.sound_preset; if (typeof applySoundPreset === 'function') applySoundPreset(); if (typeof applySoundPref === 'function') applySoundPref(false); if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') sessionApi.syncPrefsFromBootstrap({ myCarModel, hasExplicitCarModel, soundPreset, soundOn }); }
                } catch (retryErr) {
                  const retryStatus = retryErr && Number.isInteger(retryErr.status) ? retryErr.status : 0;
                  if (retryStatus === 401) {
                    handleExpiredAuthSession();
                  } else {
                    authUser = null;
                  }
                }
              } else if (!lastAuthRefreshTransient) {
                handleExpiredAuthSession();
              } else {
                authUser = null;
              }
            } else {
              // Preserve stored tokens on transient network (status 0) or 5xx startup failures
              authUser = null;
            }
          }
        }
        updateAuthUI();
        if (typeof applySoundPreset === 'function') applySoundPreset(); if (typeof applySoundPref === 'function') applySoundPref(false); if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.syncPrefsFromBootstrap === 'function') sessionApi.syncPrefsFromBootstrap({ myCarModel, hasExplicitCarModel, soundPreset, soundOn });
        if (typeof tryApplyOAuthReturnInLobby === 'function') {
          tryApplyOAuthReturnInLobby();
        }
        if (callbackStatus === 'error' || callbackStatus === 'rejected') {
          const errEl = typeof joinError !== 'undefined' ? joinError : $('joinError');
          const oauthMsg = callbackStatus === 'error'
            ? 'Přihlášení přes Google bylo zrušeno nebo se nezdařilo. Zkus to znovu, nebo pokračuj jako host.'
            : 'Přihlášení přes Google se nepodařilo ověřit. Zkus to znovu.';
          if (typeof showBannerError === 'function' && errEl) {
            showBannerError(errEl, oauthMsg, {
              actionLabel: 'Zkusit znovu',
              onAction: () => { startGoogleLogin(); }
            });
          }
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
        const queuedCount = Number.isFinite(status.queuedCount) && status.queuedCount >= 0 ? status.queuedCount : 0;
        const phase = typeof status.phase === 'string' ? status.phase : 'lobby';
        const phaseLabel = LOBBY_PHASE_LABELS[phase] || 'Lobby';
        const canJoin = Boolean(status.canJoin);
        const canSpectate = Boolean(status.canSpectate);
        const canQueueNext = phase !== 'lobby' && (humanCount + queuedCount) < maxPlayers;
        const countLabel = botCount > 0
          ? `${humanCount}/${maxPlayers} hráčů (+${botCount} AI)`
          : `${humanCount}/${maxPlayers} hráčů`;
        let availLabel;
        let joinBtnText = 'Připojit se do lobby';
        if (phase === 'lobby') {
          availLabel = canJoin ? 'Volno k připojení' : 'Lobby je plná';
        } else if (canSpectate) {
          availLabel = canQueueNext ? 'Sledovat živě + fronta' : 'Pouze sledování (lobby plná)';
          joinBtnText = canQueueNext ? 'Sledovat a zařadit se' : 'Sledovat závod';
        } else {
          availLabel = 'Připojení po dojezdu';
        }
        const stateClass = canJoin ? '' : (phase === 'lobby' ? 'is-full' : 'is-busy');
        return { text: `${phaseLabel} · ${countLabel} · ${availLabel}`, stateClass, joinBtnText };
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
          const joinBtnEl = $('joinBtn');
          if (joinBtnEl && formatted.joinBtnText && !(joinBtnEl.getAttribute('aria-busy') === 'true' || (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.isButtonBusy === 'function' && sessionApi.isButtonBusy(joinBtnEl)))) {
            joinBtnEl.textContent = formatted.joinBtnText;
          }
          announceStatus(formatted.text, 'polite', { key: 'lobbyStatusPill' });
        } catch {} finally {
          lobbyStatusInFlight = false;
        }
      }

      function buildTracksOAuthReturnDraft() {
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.buildTracksOAuthReturnDraft === 'function') return sessionApi.buildTracksOAuthReturnDraft();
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
      }

      async function startGoogleOAuthLogin(options = {}) {
        const errEl = (options && options.fromTracksTab && typeof lobbyError !== 'undefined')
          ? lobbyError
          : (typeof joinError !== 'undefined' ? joinError : $('joinError'));
        if (!appConfig.supabaseUrl) {
          if (typeof showBannerError === 'function' && errEl) {
            showBannerError(errEl, 'Přihlášení přes Google není na tomto serveru dostupné. Můžeš hrát jako host.');
          }
          return;
        }
        if (!window.crypto || !window.crypto.subtle) {
          if (typeof showBannerError === 'function' && errEl) {
            showBannerError(errEl, 'Přihlášení přes Google vyžaduje zabezpečené připojení (HTTPS). Jako host ale můžeš hrát i tak.');
          }
          return;
        }
        if (typeof showBannerError === 'function' && errEl) {
          showBannerError(errEl, '');
        }
        try {
          if (options && options.fromTracksTab) {
            saveOAuthReturnDraft(buildTracksOAuthReturnDraft());
          } else {
            clearOAuthReturnDraft();
          }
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
        } catch {
          if (typeof showBannerError === 'function' && errEl) {
            showBannerError(errEl, 'Přihlášení přes Google se nepodařilo spustit. Zkontroluj povolení úložiště prohlížeče a zkus to znovu.', {
              actionLabel: 'Zkusit znovu',
              onAction: () => { startGoogleOAuthLogin(options); }
            });
          }
        }
      }
      function startGoogleLogin(options = {}) {
        return startGoogleOAuthLogin(options);
      }

      $('googleLoginBtn').addEventListener('click', () => startGoogleOAuthLogin({ fromTracksTab: false }));
      const tracksGoogleLoginBtn = $('tracksGoogleLoginBtn');
      if (tracksGoogleLoginBtn) {
        tracksGoogleLoginBtn.addEventListener('click', () => startGoogleOAuthLogin({ fromTracksTab: true }));
      }
      $('logoutBtn').addEventListener('click', () => {
        clearStoredAuthCredentials();
        authUser = null;
        if (typeof sessionApi !== 'undefined' && sessionApi && typeof sessionApi.onLogout === 'function') sessionApi.onLogout();
        clearOAuthSessionState();
        clearOAuthReturnDraft();
        updateAuthUI();
      });


      // Session-managed tracks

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
        getInitialPrefs: () => ({ myCarModel, hasExplicitCarModel, soundPreset, soundOn }),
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
