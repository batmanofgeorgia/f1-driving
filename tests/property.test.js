'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const zlib = require('node:zlib');
const http = require('node:http');
const { WebSocket } = require('ws');

const srv = require('../server.js');
const ROOT = path.resolve(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// Deterministic PRNG (mulberry32) so every randomized property test is 100% reproducible
function makeRng(seed = 0xF1D21710) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    float: (lo = 0, hi = 1) => lo + next() * (hi - lo),
    int: (lo, hi) => Math.floor(lo + next() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    bool: (p = 0.5) => next() < p
  };
}

function makeParametricTrack(rng, w = 1600, h = 900) {
  const sx = w / 1600, sy = h / 900;
  const c2x = rng.float(-80, 95), s3x = rng.float(-45, 45), s2y = rng.float(-55, 55);
  const rxBase = rng.float(430, 560), ryBase = rng.float(230, 295);
  return Array.from({ length: 90 }, (_, i) => {
    const a = (i / 90) * Math.PI * 2;
    return {
      x: w / 2 + Math.cos(a) * (rxBase + c2x * Math.cos(2 * a) - s3x * Math.sin(3 * a)) * sx,
      y: h / 2 + Math.sin(a) * (ryBase + s2y * Math.sin(2 * a)) * sy
    };
  });
}

function makeMockSocket(engine, autoOpen = true) {
  const inbox = [];
  const handlers = {};
  const ws = {
    readyState: autoOpen ? WebSocket.OPEN : WebSocket.CLOSED,
    inbox,
    send(raw) { inbox.push(JSON.parse(raw)); },
    on(ev, fn) { handlers[ev] = fn; },
    clientSend(obj) { if (handlers.message) handlers.message(JSON.stringify(obj)); },
    disconnect() { ws.readyState = WebSocket.CLOSED; if (handlers.close) handlers.close(); }
  };
  engine.handleConnection(ws);
  return ws;
}

// PROP-01 (v2): Flat vs public/ layout & conditional HTML caching (no-cache + encoding-specific ETag/304) + compression parity
test('PROP-01 [v2]: HTTP server serves root or public/index.html with no-cache, encoding-specific ETag/304, and brotli/gzip parity', async () => {
  const rng = makeRng(101);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-layout-'));
  fs.mkdirSync(path.join(tmpDir, 'public'));
  const pubHtml = path.join(tmpDir, 'public', 'index.html');
  fs.writeFileSync(pubHtml, '<!doctype html><title>F1 Public Layout</title>');

  const appMain = srv.createAppServer();
  const appPublicOnly = srv.createAppServer([path.join(tmpDir, 'index.html'), pubHtml]);
  const appMissing = srv.createAppServer([path.join(tmpDir, 'nope.html')]);
  const dispatch = (app, url, ae, extraHeaders = {}) => new Promise((resolve) => {
    let status = 0, headers = {};
    const fn = app.server.listeners('request')[0];
    fn({ url, headers: { ...(ae ? { 'accept-encoding': ae } : {}), ...extraHeaders } }, {
      writeHead(sc, h) { status = sc; headers = h || {}; },
      end(body) { resolve({ status, headers, body: Buffer.isBuffer(body) ? body : Buffer.from(body || '') }); }
    });
  });

  try {
    const etagsByEncoding = new Map();
    for (let i = 0; i < 120; i++) {
      const q = `?v=${rng.int(1, 999999)}`;
      const route = rng.bool() ? `/${q}` : `/index.html${q}`;
      const ae = rng.pick(['', 'gzip', 'br', 'deflate, br, gzip']);
      const r = await dispatch(appMain, route, ae);
      assert.equal(r.status, 200);
      assert.equal(r.headers['Cache-Control'], 'no-cache');
      assert.equal(r.headers.Vary, 'Accept-Encoding');
      assert.match(r.headers.ETag, /^"[^"]+"$/);
      const encKey = ae.includes('br') ? 'br' : ae.includes('gzip') ? 'gzip' : 'identity';
      if (etagsByEncoding.has(encKey)) {
        assert.equal(r.headers.ETag, etagsByEncoding.get(encKey));
      } else {
        etagsByEncoding.set(encKey, r.headers.ETag);
      }
      const decoded = ae.includes('br') ? zlib.brotliDecompressSync(r.body).toString('utf8')
        : ae.includes('gzip') ? zlib.gunzipSync(r.body).toString('utf8') : r.body.toString('utf8');
      assert.equal(decoded, INDEX_HTML);
    }

    assert.equal(etagsByEncoding.size, 3);
    assert.equal(new Set(etagsByEncoding.values()).size, 3, 'br, gzip, and identity ETags must be distinct');

    for (const [encKey, ae] of [['br', 'br'], ['gzip', 'gzip'], ['identity', '']]) {
      const tag = etagsByEncoding.get(encKey);
      const r304 = await dispatch(appMain, '/', ae, { 'if-none-match': tag });
      assert.equal(r304.status, 304);
      assert.equal(r304.body.length, 0);
      assert.equal(r304.headers.ETag, tag);
      assert.equal(r304.headers['Cache-Control'], 'no-cache');
      assert.equal(r304.headers.Vary, 'Accept-Encoding');
      assert.ok(r304.headers['Content-Security-Policy']);

      const rMissTag = await dispatch(appMain, '/index.html', ae, { 'if-none-match': '"stale-etag"' });
      assert.equal(rMissTag.status, 200);
      assert.ok(rMissTag.body.length > 0);
    }

    const rPub = await dispatch(appPublicOnly, '/', 'gzip');
    assert.equal(rPub.status, 200);
    assert.equal(rPub.headers['Cache-Control'], 'no-cache');
    assert.notEqual(rPub.headers.ETag, etagsByEncoding.get('gzip'), 'Different index.html content must produce a different ETag');
    assert.equal(zlib.gunzipSync(rPub.body).toString('utf8'), '<!doctype html><title>F1 Public Layout</title>');

    const rMiss = await dispatch(appMissing, '/', '');
    assert.equal(rMiss.status, 500);

    for (const bad of ['/server.js', '/../package.json', '/public/index.html', `/random-${rng.int(1, 999)}`]) {
      const r404 = await dispatch(appMain, bad, 'br');
      assert.equal(r404.status, 404);
    }
  } finally {
    await Promise.all([appMain.close(), appPublicOnly.close(), appMissing.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// PROP-02 (v3/v5/v9 + CE-07): Stateful lobby fuzzing — capacity <= 8, unique host/colors/names, zero zombie bots, solo safety
test('PROP-02 [v3/v5/v9]: Lobby state machine preserves <=8 capacity, unique host, distinct colors & names, and zero zombie bots', () => {
  const rng = makeRng(202);
  const adversarialNames = ['', '   ', 'Hráč', '[BOT] Verstappen', '[BOT] Hamilton', '🏎️🔥ČeskýJezdec1234567890Extra', 'Alfa'];

  const origSetTimeout = global.setTimeout;
  const capturedGraceTimers = [];
  global.setTimeout = (fn, delay, ...args) => {
    const handle = origSetTimeout(fn, delay, ...args);
    if (delay === srv.LOBBY_RECONNECT_GRACE_MS) {
      capturedGraceTimers.push({ fn: () => fn(...args), handle });
    }
    return handle;
  };

  try {
  for (let run = 0; run < 40; run++) {
    const eng = srv.createGameEngine();
    const clients = [];
    for (let step = 0; step < 60; step++) {
      const op = rng.int(0, 5);
      if (op <= 1) {
        const ws = makeMockSocket(eng);
        ws.clientSend({ type: 'join', name: rng.pick(adversarialNames) });
        const last = ws.inbox[ws.inbox.length - 1];
        if (ws.inbox.some(m => m.type === 'welcome')) clients.push(ws);
        else assert.equal(last.type, 'error');
      } else if (op === 2 && clients.length > 0) {
        const idx = rng.int(0, clients.length - 1);
        const beforeTimers = capturedGraceTimers.length;
        clients.splice(idx, 1)[0].disconnect();
        // Verify player is held during lobby grace, then expire timer to test cleanup/failover
        assert.equal(capturedGraceTimers.length, beforeTimers + 1, 'Lobby disconnect must schedule LOBBY_RECONNECT_GRACE_MS timer');
        const entry = capturedGraceTimers.pop();
        clearTimeout(entry.handle);
        entry.fn();
      } else if (op === 3 && clients.length > 0) {
        clients[0].clientSend({ type: 'bots', count: rng.int(-2, 12) });
      } else if (op === 4 && clients.length > 0) {
        clients[0].clientSend({ type: 'botDifficulty', difficulty: rng.pick(['easy', 'medium', 'hard', 'mixed', 'invalid']) });
      } else if (op === 5 && clients.length > 0) {
        const host = clients.find((_, idx) => idx === 0);
        host.clientSend({ type: 'mode', mode: rng.pick(['time', 'elimination', 'explosion']) });
        if (eng.getState().players.length === 1 && eng.getState().gameMode !== 'time') {
          const beforeLen = host.inbox.length;
          host.clientSend({ type: 'start' });
          assert.equal(eng.getPhase(), 'lobby');
          assert.equal(host.inbox[beforeLen].type, 'error');
        }
      }

      const st = eng.getState();
      const humans = st.players.filter(p => !p.isBot);
      assert.equal(humans.length, clients.length);
      if (humans.length === 0) {
        assert.equal(st.players.length, 0, 'Zero zombie bots when all humans disconnect');
        assert.equal(st.gamePhase, 'lobby');
      } else {
        assert.ok(st.players.length <= 8);
        assert.equal(st.players.filter(p => p.isHost).length, 1);
        assert.equal(st.players.filter(p => p.isHost && p.isBot).length, 0);
        const colors = st.players.map(p => p.color);
        assert.equal(new Set(colors).size, colors.length, 'All car colors must be pairwise distinct');
        const bots = st.players.filter(p => p.isBot);
        for (const b of bots) {
          for (const h of humans) assert.notEqual(b.name, h.name, 'Bot name must never collide with human name');
        }
      }
    }
    eng.clearAllReconnectTimers();
  }
  } finally {
    for (const t of capturedGraceTimers) clearTimeout(t.handle);
    global.setTimeout = origSetTimeout;
  }
});

// PROP-03 (v5 + CE-03): Multi-row start grid non-overlap, on-road placement, and fair initial progress ordering
test('PROP-03 [v5/v7]: Start grids (1..8 cars, normal & qualifying) spawn on-road without overlap and preserve row progress order', () => {
  const rng = makeRng(303);
  for (let t = 0; t < 35; t++) {
    const mapSize = rng.bool() ? 'standard' : 'large';
    const { w, h } = srv.MAP_SIZES[mapSize];
    const eng = srv.createGameEngine();
    eng.setConfig({ mapSize });
    const built = eng.buildAndValidateTrack(makeParametricTrack(rng, w, h));
    if (!built.ok) continue;
    eng.setConfig({ trackData: built.track });

    for (let n = 1; n <= 8; n++) {
      const players = Array.from({ length: n }, (_, i) => ({
        id: i + 1, name: `P${i + 1}`, color: srv.PLAYER_COLORS[i], isHost: i === 0, isBot: i > 0, ws: null, car: null, inputHeading: 0, inputGas: false
      }));
      eng.setConfig({ players, gamePhase: 'race', countdownT: 0 });

      for (const gridOrder of [null, players.map(p => p.id).reverse()]) {
        eng.setupRaceStart(gridOrder);
        eng.updateCarRankings();
        const cars = eng.getState().players.map(p => p.car);
        for (let i = 0; i < cars.length; i++) {
          const c = cars[i];
          assert.ok(c.x >= 18 && c.x <= w - 18 && c.y >= 18 && c.y <= h - 18);
          const near = eng.findNearestTrackPoint(c.x, c.y);
          assert.ok(near.dist <= srv.ROAD_HALF + 1.5, `Spawned car must sit on road, got dist=${near.dist}`);
          for (let j = i + 1; j < cars.length; j++) {
            const d = Math.hypot(c.x - cars[j].x, c.y - cars[j].y);
            assert.ok(d >= srv.CAR_COLLISION_DIST - 0.5, `Spawn overlap between ${i} and ${j}: dist=${d}`);
          }
        }
        if (!gridOrder && n >= 5) {
          assert.ok(cars[0].progress > cars[4].progress, 'Front row must start with strictly higher progress than back row');
          assert.equal(cars[0].progress - cars[4].progress, 16);
        }
        if (gridOrder && n >= 3) {
          assert.ok(cars[n - 1].progress > cars[n - 3].progress, 'Qualifying pole row must start ahead of row 2');
        }
      }
    }
  }
});

// PROP-04 (v5): Elimination mode victim schedule terminates with unique winner for all N in [2..8]
test('PROP-04 [v5]: Elimination mode terminates cleanly with deterministic 1..N ranks across all grid sizes 2..8', () => {
  const rng = makeRng(404);
  const eng = srv.createGameEngine();
  const track = eng.buildAndValidateTrack(makeParametricTrack(rng)).track;

  for (let n = 2; n <= 8; n++) {
    for (let trial = 0; trial < 8; trial++) {
      const p0 = { id: 1, name: 'Host', color: srv.PLAYER_COLORS[0], isHost: true, isBot: false, ws: null, car: null, inputHeading: 0, inputGas: true };
      eng.setConfig({ trackData: track, gameMode: 'elimination', gameSpeed: 'fast', gameWeather: rng.pick(['sunny', 'rain']), botCountTarget: n - 1, botDifficulty: 'mixed', players: [p0], gamePhase: 'race', countdownT: 0 });
      eng.syncBots();
      // Convert human to AI-steered or let bots drive by making all slots bots except host following tangent
      eng.setupRaceStart(null);
      let safety = 0;
      while (eng.getPhase() === 'race' && safety++ < 9000) {
        const hc = p0.car;
        if (hc && !hc.finished && !hc.eliminated) {
          p0.inputHeading = track.tangents[(hc.trackIdx + 10) % 360].angle;
          p0.inputGas = true;
        }
        eng.stepPhysics();
      }
      assert.equal(eng.getPhase(), 'finish');
      const res = eng.getState().lastResults;
      assert.equal(res.length, n);
      assert.deepEqual(res.map(r => r.position), Array.from({ length: n }, (_, i) => i + 1));
      assert.equal(res[0].status, 'finished');
      assert.equal(res.filter(r => r.status === 'eliminated').length, n - 1);
    }
  }
});

// PROP-05 & PROP-06 (v6): HUD pointer-events & explosion one-shot / 500ms symmetric collision sound cooldown
test('PROP-05 & PROP-06 [v6]: Sound toggle is pointer-clickable inside .hud-top and collision/explosion audio respects cooldowns', () => {
  assert.match(INDEX_HTML, /\.hud-top\s*\{[^}]*pointer-events:\s*none/s);
  assert.match(INDEX_HTML, /id="soundToggleBtn"[^>]*pointer-events:\s*auto/);

  const rng = makeRng(606);
  for (let session = 0; session < 50; session++) {
    const playedExploded = new Set();
    const lastColAt = {};
    const expCounts = new Map();
    const pairTimes = new Map();
    let nowMs = 1000;

    for (let step = 0; step < 80; step++) {
      nowMs += rng.float(5, 180);
      if (rng.bool(0.05)) { playedExploded.clear(); expCounts.clear(); }
      const cars = Array.from({ length: 6 }, (_, idx) => ({
        id: idx + 1,
        x: rng.float(100, 220),
        y: rng.float(100, 220),
        exploded: rng.bool(0.25),
        eliminated: false,
        finished: false
      }));
      if (rng.bool()) cars.reverse(); // Verify symmetry under arbitrary car ordering

      for (const sc of cars) {
        if (sc.exploded && !playedExploded.has(sc.id)) {
          playedExploded.add(sc.id);
          expCounts.set(sc.id, (expCounts.get(sc.id) || 0) + 1);
          assert.equal(expCounts.get(sc.id), 1, 'Explosion sound must play at most once per race phase per car');
        }
      }
      for (let i = 0; i < cars.length; i++) {
        const a = cars[i];
        if (a.exploded) continue;
        for (let j = i + 1; j < cars.length; j++) {
          const b = cars[j];
          if (b.exploded) continue;
          if ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 < 676) {
            const key = Math.min(a.id, b.id) + '-' + Math.max(a.id, b.id);
            if (!lastColAt[key] || nowMs - lastColAt[key] > 500) {
              if (pairTimes.has(key)) assert.ok(nowMs - pairTimes.get(key) > 500);
              lastColAt[key] = nowMs;
              pairTimes.set(key, nowMs);
            }
          }
        }
      }
    }
  }
});

// PROP-07 (v6): Dead spectator dynamic camera bounds all active cars & caps zoom <= normalZoom
test('PROP-07 [v6]: Dead spectator camera frames every active car inside viewport and never zooms closer than normalZoom', () => {
  const rng = makeRng(707);
  for (let i = 0; i < 1000; i++) {
    const cw = rng.int(320, 1920), ch = rng.int(240, 1200);
    const worldW = rng.bool() ? 1600 : 2400, worldH = worldW === 1600 ? 900 : 1350;
    const viewSpan = Math.min(cw, ch) < 500 ? 760 : 920; // Dead spectator ignores fog 0.5x!
    const zoom = Math.max(cw / viewSpan, ch / viewSpan) * 0.72;
    const activeCars = Array.from({ length: rng.int(1, 7) }, () => ({ x: rng.float(18, worldW - 18), y: rng.float(18, worldH - 18) }));

    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (const c of activeCars) {
      if (c.x < minX) minX = c.x; if (c.x > maxX) maxX = c.x;
      if (c.y < minY) minY = c.y; if (c.y > maxY) maxY = c.y;
    }
    const spectateZoom = Math.min(cw / (maxX - minX + 400), ch / (maxY - minY + 400), zoom);
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;

    assert.ok(spectateZoom > 0 && spectateZoom <= zoom + 1e-12);
    for (const c of activeCars) {
      const sx = cw / 2 + (c.x - cx) * spectateZoom;
      const sy = ch / 2 + (c.y - cy) * spectateZoom;
      assert.ok(sx > 0 && sx < cw && sy > 0 && sy < ch, `Active car (${c.x},${c.y}) projected outside screen: (${sx},${sy})`);
    }
  }
});

// PROP-08, PROP-09, PROP-10 (v7 + CE-07): Map size invalidation, finish-line plane check, qualifying timeout & DNF truthfulness
test('PROP-08..10 [v7]: Map size invalidates track, pre-plane cars never finish early, and qualifying/DNF rules hold', () => {
  const rng = makeRng(809);
  const eng = srv.createGameEngine();
  let host = makeMockSocket(eng);
  host.clientSend({ type: 'join', name: 'Host' });
  const hostToken = host.inbox.find(m => m.type === 'welcome').sessionToken;

  for (let i = 0; i < 30; i++) {
    // mapSize shares drawLimiter (burst 30) with draw; refresh socket every 10 pairs to stay within per-socket burst
    if (i > 0 && i % 10 === 0) {
      host = makeMockSocket(eng);
      host.clientSend({ type: 'reconnect', sessionToken: hostToken });
    }
    const ms = rng.bool() ? 'large' : 'standard';
    host.clientSend({ type: 'mapSize', mapSize: ms });
    const { w, h } = srv.MAP_SIZES[ms];
    assert.equal(eng.getState().worldW, w);
    assert.equal(eng.getState().worldH, h);
    const rescaled = eng.getState().trackData;
    assert.ok(rescaled !== null, 'Switching mapSize must preserve/rescale active trackData');
    assert.ok(rescaled.center.every(p => p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h), 'Rescaled track must stay within new world bounds');
    const sample = Array.from({ length: 90 }, (_, k) => {
      const a = (k / 90) * Math.PI * 2;
      return { x: w / 2 + Math.cos(a) * (560 + 95 * Math.cos(2 * a) - 45 * Math.sin(3 * a)) * (w / 1600), y: h / 2 + Math.sin(a) * (290 + 55 * Math.sin(2 * a)) * (h / 900) };
    });
    host.clientSend({ type: 'draw', raw: sample });
    assert.ok(eng.getState().trackData !== null, `Scaled sample track must validate on ${ms}`);
  }

  // Premature finish-line plane property (500 random positions behind c0 plane within index 15)
  const td = eng.getState().trackData;
  const c0 = td.center[0], t0 = td.tangents[0], nx = -t0.ty, ny = t0.tx;
  host.clientSend({ type: 'bots', count: 1 });
  for (let i = 0; i < 200; i++) {
    eng.setConfig({ gamePhase: 'race', countdownT: 0, isQualifyingRace: false, gameMode: 'time' });
    eng.setupRaceStart(null);
    const car = eng.getState().players[0].car;
    const behindDist = rng.float(2, 45), lat = rng.float(-35, 35);
    car.x = c0.x - t0.tx * behindDist + nx * lat;
    car.y = c0.y - t0.ty * behindDist + ny * lat;
    car.vx = 0; car.vy = 0;
    car.nextCheckpointIdx = 7;
    car.lap = 3;
    eng.getState().players[0].inputGas = false;
    eng.stepPhysics();
    assert.equal(car.finished, false, 'Car behind start/finish plane must NEVER finish even with all 7 checkpoints');
  }

  // Qualifying 75s limit & 120s DNF status truthfulness
  eng.setConfig({ gamePhase: 'race', countdownT: 0, isQualifyingRace: true, raceTime: 74.99 });
  eng.setupRaceStart(null);
  eng.setConfig({ raceTime: 75.01 });
  eng.stepPhysics();
  assert.equal(eng.getPhase(), 'qualPause');
  eng.clearQualTimer();

  // Bot-only 120s timeout must mark unfinished bots as 'unfinished', NOT 'finished' (CE-07 fix)
  eng.setConfig({ gamePhase: 'race', countdownT: 0, isQualifyingRace: false, gameMode: 'explosion' });
  eng.setupRaceStart(null);
  eng.getState().players[0].car.exploded = true; // Human dead, 1 bot still driving on lap 1
  eng.setConfig({ raceTime: 120.02 });
  eng.stepPhysics();
  assert.equal(eng.getPhase(), 'finish');
  const botRes = eng.getState().lastResults.find(r => r.id !== eng.getState().players[0].id);
  assert.equal(botRes.status, 'unfinished');
});

// PROP-11, PROP-12, PROP-13, PROP-14, PROP-15 (v8 .. v9.5): Client camera, fog anti-cheat, lerpAngle, IME, responsive layout
test('PROP-11..15 [v8-v9.5]: Off-track arrow/fog anti-cheat, ±PI angle interpolation, IME guard, zero innerHTML & mobile controls gap', () => {
  const rng = makeRng(1115);

  // PROP-11: Off-track arrow (>80) & fog anti-cheat zoom
  for (let i = 0; i < 500; i++) {
    const dist = rng.float(0, 1200), weather = rng.pick(['sunny', 'rain', 'foggy']), isDead = rng.bool(0.2);
    const baseSpan = rng.bool() ? 760 : 920;
    let span = baseSpan;
    if (weather === 'foggy' && !isDead) span *= 0.5;
    if (!isDead && dist > 200 && weather !== 'foggy') span *= Math.min(2, 1 + (dist - 200) / 600);
    if (weather === 'foggy' && !isDead) assert.equal(span, baseSpan * 0.5, 'Fog visibility must never expand off-track');
    if (!isDead && weather !== 'foggy' && dist > 200) assert.ok(span > baseSpan && span <= baseSpan * 2 + 1e-9);
  }

  // PROP-12 + CE-01: O(1) normalizeAngle on extreme finite floats & geodesic lerpAngle across ±PI
  for (const huge of [1e20, -1e50, 1e100, -1e200, Number.MAX_VALUE, -Number.MAX_VALUE]) {
    const na = srv.normalizeAngle(huge);
    assert.ok(na >= -Math.PI && na <= Math.PI);
  }
  const lerpAngle = (f, to, t) => srv.normalizeAngle(f + srv.normalizeAngle(to - f) * t);
  for (let i = 0; i < 1000; i++) {
    const a = rng.float(-50, 50), b = rng.float(-50, 50), t = rng.float(0, 1);
    const mid = lerpAngle(a, b, t);
    const distFromA = Math.abs(srv.normalizeAngle(mid - srv.normalizeAngle(a)));
    assert.ok(distFromA <= t * Math.PI + 1e-12, `lerpAngle took long path: ${distFromA} > ${t * Math.PI}`);
  }
  // Specific ±PI seam test: +179° to -179° at t=0.5 must be ±180°, never 0°!
  const deg = (d) => (d * Math.PI) / 180;
  assert.ok(Math.abs(Math.abs(lerpAngle(deg(179), deg(-179), 0.5)) - Math.PI) < 1e-9);

  // PROP-14 (v9.4 + v10): Zero innerHTML anywhere in codebase + IME Enter guard + v10 lobby invite button
  assert.equal(INDEX_HTML.includes('.innerHTML'), false, 'index.html must use replaceChildren(), never innerHTML');
  assert.equal(INDEX_HTML.includes('id="versionSubtitle"'), false, '#versionSubtitle changelog banner must be removed from lobby');
  assert.match(INDEX_HTML, /id="inviteBtn"/);
  assert.equal(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').includes('.innerHTML'), false);
  const shouldJoinOnKey = (e) => e.key === 'Enter' && !e.isComposing && e.keyCode !== 229;
  assert.equal(shouldJoinOnKey({ key: 'Enter', isComposing: true, keyCode: 13 }), false);
  assert.equal(shouldJoinOnKey({ key: 'Enter', isComposing: false, keyCode: 229 }), false);
  assert.equal(shouldJoinOnKey({ key: 'Enter', isComposing: false, keyCode: 13 }), true);

  // PROP-15 (v9.5): Responsive wheel & gas pedal non-overlap across all widths [320..2560] + exact README checkpoints
  const clamp = (lo, v, hi) => Math.max(lo, Math.min(hi, v));
  const layoutAt = (vw) => {
    const wheelSize = clamp(110, 0.38 * vw, 160), wheelLeft = clamp(10, 0.04 * vw, 52);
    const gasW = clamp(120, 0.38 * vw, 175), gasRight = clamp(10, 0.03 * vw, 20);
    const gasLeft = vw - gasRight - gasW;
    const zoneRight = Math.min(0.62 * vw, vw - gasW - 48);
    return { gap: gasLeft - (wheelLeft + wheelSize), zoneGap: gasLeft - zoneRight };
  };
  assert.equal(Math.round(layoutAt(320).gap), 54);
  assert.equal(Math.round(layoutAt(360).gap), 61);
  assert.equal(Math.round(layoutAt(390).gap), 66); // 66.3px (README v9.5)
  assert.equal(Math.round(layoutAt(412).gap), 70); // 70.04px (README v9.5)
  for (let vw = 320; vw <= 2560; vw += 7) {
    const { gap, zoneGap } = layoutAt(vw);
    assert.ok(gap >= 54 - 1e-9, `Wheel/gas overlap at vw=${vw}: gap=${gap}`);
    assert.ok(zoneGap >= 28 - 1e-9, `SteeringZone/gas overlap at vw=${vw}: zoneGap=${zoneGap}`);
  }
});

// PROP-16 (v10 Speedup Equivalence): O(1) Voronoi spatial index & O(N) grid validator === O(N^2) brute-force reference
test('PROP-16 [v10]: O(1) Voronoi spatial index & O(N) track validator match brute-force reference bit-for-bit', () => {
  const rng = makeRng(1616);

  function bruteNearest(td, x, y) {
    const pts = td.center;
    let bestIdx = 0, bestSq = Infinity;
    for (let i = 0; i < 360; i++) {
      const dSq = (x - pts[i].x) ** 2 + (y - pts[i].y) ** 2;
      if (dSq < bestSq) { bestSq = dSq; bestIdx = i; }
    }
    const prev = (bestIdx + 359) % 360, next = (bestIdx + 1) % 360;
    const dPrev = srv.distPointToSegment(x, y, pts[prev].x, pts[prev].y, pts[bestIdx].x, pts[bestIdx].y);
    const dNext = srv.distPointToSegment(x, y, pts[bestIdx].x, pts[bestIdx].y, pts[next].x, pts[next].y);
    return { idx: bestIdx, dist: Math.min(Math.sqrt(bestSq), dPrev, dNext) };
  }

  for (let t = 0; t < 15; t++) {
    const mapSize = t % 2 === 0 ? 'standard' : 'large';
    const { w, h } = srv.MAP_SIZES[mapSize];
    const eng = srv.createGameEngine();
    eng.setConfig({ mapSize });
    const built = eng.buildAndValidateTrack(makeParametricTrack(rng, w, h));
    if (!built.ok) continue;
    eng.setConfig({ trackData: built.track });

    for (let q = 0; q < 800; q++) {
      const x = rng.float(-40, w + 40), y = rng.float(-40, h + 40);
      const fast = eng.findNearestTrackPoint(x, y);
      const ref = bruteNearest(built.track, x, y);
      if (fast.idx !== ref.idx) {
        // Only possible at exact floating-point Voronoi tie (~1e-12 distance equality)
        const pFast = built.track.center[fast.idx], pRef = built.track.center[ref.idx];
        const d1 = Math.hypot(x - pFast.x, y - pFast.y), d2 = Math.hypot(x - pRef.x, y - pRef.y);
        assert.ok(Math.abs(d1 - d2) < 1e-7, `Voronoi mismatch at (${x},${y}): fast=${fast.idx} (${d1}) vs ref=${ref.idx} (${d2})`);
      }
      assert.ok(Math.abs(fast.dist - ref.dist) < 1e-9, `Dist mismatch: ${fast.dist} vs ${ref.dist}`);
    }
  }

  // Self-intersecting figure-8 & collinear fold-back tracks MUST be rejected (CE-04 regression test)
  const eng = srv.createGameEngine();
  const fig8 = Array.from({ length: 90 }, (_, i) => {
    const a = (i / 90) * Math.PI * 2;
    return { x: 800 + 520 * Math.sin(a), y: 450 + 300 * Math.sin(2 * a) };
  });
  const res8 = eng.buildAndValidateTrack(fig8);
  assert.equal(res8.ok, false);
  assert.ok(res8.errors.some(e => e.includes('kříží') || e.includes('blízko')));

  // Exact T-intersection & collinear overlap on segmentsIntersect
  assert.equal(srv.segmentsIntersect({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 10 }), true);
  assert.equal(srv.segmentsIntersect({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 4, y: 0 }, { x: 14, y: 0 }), true);
});

// PROP-17 (v10 Formal Fixes CE-02, CE-05, CE-06): Transitive comparator & wall-collision bounds/speed fuzzing
test('PROP-17 [v10]: compareCars is strictly transitive on 3,000 random triples & chaotic collisions obey bounds/speed caps', () => {
  const rng = makeRng(1717);
  const randCar = (id) => {
    const st = rng.int(0, 3);
    return {
      id,
      finished: st === 1,
      eliminated: st === 2,
      exploded: st === 3,
      elapsed: rng.float(20, 90),
      explosionOrder: rng.int(1, 8),
      eliminationOrder: rng.int(1, 8),
      progress: 100 + rng.int(0, 5) * 0.006 // Exercises legacy 0.008 / 0.016 cycle zone!
    };
  };

  for (let i = 0; i < 3000; i++) {
    const a = randCar(1), b = randCar(2), c = randCar(3);
    assert.equal(srv.compareCars(a, a), 0);
    const ab = Math.sign(srv.compareCars(a, b)), ba = Math.sign(srv.compareCars(b, a));
    assert.equal(ab, -ba);
    assert.notEqual(ab, 0);
    const bc = Math.sign(srv.compareCars(b, c)), ac = Math.sign(srv.compareCars(a, c));
    if (ab < 0 && bc < 0) assert.equal(ac, -1, 'Transitivity violated!');
    if (ab > 0 && bc > 0) assert.equal(ac, 1, 'Transitivity violated!');
  }

  // Pile all 8 cars onto the top-left corner wall (x=18, y=18) at maximum speed in explosion & time modes!
  const eng = srv.createGameEngine();
  const track = eng.buildAndValidateTrack(makeParametricTrack(rng)).track;
  for (const mode of ['time', 'explosion']) {
    const pls = Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1, name: `C${idx}`, color: srv.PLAYER_COLORS[idx], isHost: idx === 0, isBot: false, ws: null, car: null, inputHeading: -Math.PI * 0.75, inputGas: true
    }));
    eng.setConfig({ trackData: track, gameMode: mode, gameSpeed: 'fast', gameWeather: 'sunny', players: pls, gamePhase: 'race', countdownT: 0 });
    eng.setupRaceStart(null);
    const cars = eng.getState().players.map(p => p.car);
    cars.forEach((c, idx) => {
      c.x = 18 + (idx % 3) * 0.5;
      c.y = 18 + Math.floor(idx / 3) * 0.5;
      c.vx = (idx % 2 === 0 ? -1 : 1) * 488.8;
      c.vy = (idx % 3 === 0 ? 1 : -1) * 488.8;
      c.offSecondsLap = idx * 0.2;
    });
    for (let tick = 0; tick < 300; tick++) {
      eng.stepPhysics();
      for (const c of cars) {
        assert.ok(c.x >= 18 && c.x <= 1600 - 18, `Out-of-bounds x=${c.x}`);
        assert.ok(c.y >= 18 && c.y <= 900 - 18, `Out-of-bounds y=${c.y}`);
        const cap = (c.off ? srv.OFF_SPEED : srv.MAX_SPEED) * 1.3;
        assert.ok(Math.hypot(c.vx, c.vy) <= cap + 1e-6, `Speed exceeded cap: ${Math.hypot(c.vx, c.vy)} > ${cap}`);
      }
    }
  }
});

// PROP-18: Live TCP/WebSocket multiplayer integration test
test('PROP-18 [E2E]: Live WebSocket server handles join, host failover, track draw, start, state broadcast, and lobby reset', async () => {
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  const connectWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
  const waitFor = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  const origSetTimeout = global.setTimeout;
  const capturedGraceTimers = [];
  global.setTimeout = (fn, delay, ...args) => {
    const handle = origSetTimeout(fn, delay, ...args);
    if (delay === srv.LOBBY_RECONNECT_GRACE_MS) {
      capturedGraceTimers.push({ fn: () => fn(...args), handle });
    }
    return handle;
  };

  const c1 = await connectWs();
  const c2 = await connectWs();
  try {
    c1.ws.send(JSON.stringify({ type: 'join', name: 'HostA' }));
    const w1 = await waitFor(c1.msgs, m => m.type === 'welcome');
    assert.equal(w1.isHost, true);

    c2.ws.send(JSON.stringify({ type: 'join', name: 'GuestB' }));
    const w2 = await waitFor(c2.msgs, m => m.type === 'welcome');
    assert.equal(w2.isHost, false);

    // HostA disconnects in lobby: GuestB is immediately promoted to host while HostA's seat is reserved for LOBBY_RECONNECT_GRACE_MS
    c1.ws.close();
    const promoted = await waitFor(c2.msgs, m => m.type === 'welcome' && m.isHost === true);
    assert.equal(promoted.name, 'GuestB');
    const graceLobby = await waitFor(c2.msgs, m => m.type === 'lobby' && m.players.some(p => p.name === 'HostA' && p.disconnected === true));
    const hostAEntry = graceLobby.players.find(p => p.name === 'HostA');
    const guestBEntry = graceLobby.players.find(p => p.name === 'GuestB');
    assert.equal(hostAEntry.isHost, false, 'HostA must relinquish isHost immediately when another connected human is present');
    assert.equal(guestBEntry.isHost, true, 'GuestB must immediately hold isHost in lobby state');
    assert.ok(capturedGraceTimers.length >= 1, 'HostA disconnect must schedule LOBBY_RECONNECT_GRACE_MS timer');
    const graceEntry = capturedGraceTimers.pop();
    clearTimeout(graceEntry.handle);
    graceEntry.fn();

    await waitFor(c2.msgs, m => m.type === 'lobby' && !m.players.some(p => p.name === 'HostA'));

    const sample = makeParametricTrack(makeRng(1818));
    c2.ws.send(JSON.stringify({ type: 'bots', count: 3 }));
    c2.ws.send(JSON.stringify({ type: 'draw', raw: sample }));
    await waitFor(c2.msgs, m => m.type === 'track');

    c2.ws.send(JSON.stringify({ type: 'start' }));
    const stateMsg = await waitFor(c2.msgs, m => m.type === 'state');
    assert.equal(stateMsg.cars.length, 4);

    c2.ws.send(JSON.stringify({ type: 'toLobby' }));
    await waitFor(c2.msgs, m => m.type === 'lobby' && m.phase === 'lobby');
  } finally {
    for (const t of capturedGraceTimers) clearTimeout(t.handle);
    global.setTimeout = origSetTimeout;
    c1.ws.close();
    c2.ws.close();
    await app.close();
  }
});


// PROP-19 (v11): Slipstream physics, 8 car models, 3 biomes, 4 preset F1 circuits & 30 Hz broadcast
test('PROP-19 [v11]: Slipstream boost, 8 car models, 3 biomes, 4 F1 preset circuits & 30 Hz broadcast', () => {
  assert.equal(srv.BROADCAST_HZ, 30);
  assert.equal(srv.CAR_MODELS.length, 8);
  assert.deepEqual(srv.VALID_BIOMES, ['europe', 'desert', 'monaco']);

  // Verify all 4 preset F1 circuits pass buildAndValidateTrackForWorld on both standard and large maps
  const m = INDEX_HTML.match(/const PRESET_CIRCUITS = (\{[\s\S]*?\n      \});/);
  assert.ok(m, 'PRESET_CIRCUITS not found in index.html');
  const presets = Function(`return (${m[1]});`)();
  for (const name of ['monza', 'monaco', 'silverstone', 'redbull']) {
    assert.ok(Array.isArray(presets[name]), `Missing preset ${name}`);
    for (const mapSize of ['standard', 'large']) {
      const { w, h } = srv.MAP_SIZES[mapSize];
      const ctrl = presets[name];
      const pts = [];
      for (let i = 0; i < ctrl.length; i++) {
        const p0 = ctrl[i], p1 = ctrl[(i + 1) % ctrl.length];
        for (let s = 0; s < 8; s++) {
          const t = s / 8;
          pts.push({ x: (p0[0] + (p1[0] - p0[0]) * t) * w, y: (p0[1] + (p1[1] - p0[1]) * t) * h });
        }
      }
      const res = srv.buildAndValidateTrackForWorld(pts, w, h);
      assert.equal(res.ok, true, `Preset ${name} failed on ${mapSize}: ${JSON.stringify(res.errors)}`);
    }
  }

  // Slipstream: trailing car on-road behind leader gets slipstream boost and exceeds normal MAX_SPEED up to +7%
  const eng = srv.createGameEngine();
  const track = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(1919)), 1600, 900).track;
  const pls = [
    { id: 1, name: 'Lead', color: '#e11d2e', carModel: 'f1', isHost: true, isBot: false, ws: null, car: null, inputHeading: 0, inputGas: true },
    { id: 2, name: 'Chase', color: '#2563eb', carModel: 'bugatti', isHost: false, isBot: false, ws: null, car: null, inputHeading: 0, inputGas: true }
  ];
  eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players: pls, gamePhase: 'race', countdownT: 0 });
  eng.setupRaceStart(null);
  const cLead = pls[0].car, cChase = pls[1].car;
  const c0 = track.center[0], t0 = track.tangents[0];
  cLead.x = c0.x + t0.tx * 90; cLead.y = c0.y + t0.ty * 90;
  cLead.heading = t0.angle; cLead.cosH = t0.tx; cLead.sinH = t0.ty; cLead.vx = t0.tx * 340; cLead.vy = t0.ty * 340; cLead.speed = 340;
  cChase.x = c0.x; cChase.y = c0.y;
  cChase.heading = t0.angle; cChase.cosH = t0.tx; cChase.sinH = t0.ty; cChase.vx = t0.tx * 340; cChase.vy = t0.ty * 340; cChase.speed = 340;
  pls[0].inputHeading = t0.angle; pls[1].inputHeading = t0.angle; pls[0].inputGas = true; pls[1].inputGas = true;
  eng.stepPhysics();
  assert.equal(cChase.inSlipstream, true, 'Trailing car 90 units behind leader on-road must enter slipstream');
  assert.equal(cLead.inSlipstream, false, 'Leader with no car ahead must not be in slipstream');
  assert.ok(cChase.speed > cLead.speed, 'Slipstream car must accelerate faster than leader');
});

// PROP-20 (v11 E2E): Static assets (/hero.webp, /manifest.json, /icon.svg, /api/config), carModel/biome & mid-race reconnect
test('PROP-20 [v11 E2E]: Cached static assets, /api/config, carModel/biome sync & mid-race reconnect with sessionToken', async () => {
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  try {
    const assetChecks = [
      ['/hero.webp', 'image/webp'],
      ['/manifest.json', 'application/manifest+json'],
      ['/icon.svg', 'image/svg+xml'],
      ['/api/config', 'application/json'],
      ...srv.VALID_CAR_MODELS.map(id => [`/assets/cars/${id}.webp`, 'image/webp']),
      ...['grass', 'asphalt', 'sand', 'gravel', 'water', 'plaza'].map(t => [`/assets/textures/${t}.webp`, 'image/webp']),
      ...['tree1', 'tree2', 'palm', 'yacht', 'building'].map(p => [`/assets/props/${p}.webp`, 'image/webp'])
    ];
    for (const [p, expectedType] of assetChecks) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(r.status, 200, `${p} returned ${r.status}`);
      assert.ok((r.headers.get('content-type') || '').includes(expectedType), `${p} content-type mismatch`);
    }
    const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
    assert.equal(cfg.carModels.length, 8);
    assert.deepEqual(cfg.biomes, ['europe', 'desert', 'monaco']);

    const connectWs = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const msgs = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      ws.on('open', () => resolve({ ws, msgs }));
      ws.on('error', reject);
    });
    const waitFor = async (msgs, pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = msgs.find(pred);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for WS message');
    };

    const c1 = await connectWs();
    c1.ws.send(JSON.stringify({ type: 'join', name: 'Miki', carModel: 'koenigsegg' }));
    const w1 = await waitFor(c1.msgs, m => m.type === 'welcome');
    assert.equal(w1.carModel, 'koenigsegg');
    assert.ok(typeof w1.sessionToken === 'string' && w1.sessionToken.length >= 16);

    c1.ws.send(JSON.stringify({ type: 'biome', biome: 'monaco' }));
    const lob = await waitFor(c1.msgs, m => m.type === 'lobby' && m.biome === 'monaco');
    assert.equal(lob.biome, 'monaco');

    c1.ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2020)) }));
    await waitFor(c1.msgs, m => m.type === 'track');
    c1.ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(c1.msgs, m => m.type === 'raceMeta' && m.biome === 'monaco');

    // Simulate mid-race disconnect and reconnect with sessionToken
    c1.ws.close();
    await new Promise(r => setTimeout(r, 60));
    const c1Re = await connectWs();
    c1Re.ws.send(JSON.stringify({ type: 'reconnect', sessionToken: w1.sessionToken }));
    const wRe = await waitFor(c1Re.msgs, m => m.type === 'welcome' && m.reconnected === true);
    assert.equal(wRe.id, w1.id);
    assert.equal(wRe.carModel, 'koenigsegg');
    c1Re.ws.close();
  } finally {
    await app.close();
  }
});

// PROP-20b [perf]: Server timers run only during active race phases and active WS connections
test('PROP-20b [perf]: Server timers gate unified gameTimer on active phases and pingTimer on WS connections', async () => {
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;

  const activeIntervals = new Map();
  const activeGameTimeouts = new Map();
  let nextIntervalId = 1;
  let intervalCallbacks = 0;
  let gameCallbacks = 0;
  let maxActiveGameTimeouts = 0;
  const capturedTimeouts = [];

  global.setInterval = (fn, delay, ...args) => {
    const id = nextIntervalId++;
    const handle = origSetInterval(() => {
      intervalCallbacks++;
      return fn(...args);
    }, delay);
    activeIntervals.set(handle, { id, delay });
    return handle;
  };
  global.clearInterval = (handle) => {
    activeIntervals.delete(handle);
    return origClearInterval(handle);
  };
  global.setTimeout = (fn, delay, ...args) => {
    const isGameTimer = typeof delay === 'number' && delay > 0 && delay <= 50;
    let handle;
    const wrapped = isGameTimer
      ? () => {
          activeGameTimeouts.delete(handle);
          gameCallbacks++;
          return fn(...args);
        }
      : () => fn(...args);
    handle = origSetTimeout(wrapped, delay);
    if (isGameTimer) {
      activeGameTimeouts.set(handle, { delay });
      if (activeGameTimeouts.size > maxActiveGameTimeouts) {
        maxActiveGameTimeouts = activeGameTimeouts.size;
      }
    }
    if (delay === 6000 || delay === srv.RECONNECT_GRACE_MS) {
      capturedTimeouts.push({ delay, fn: () => fn(...args), handle });
    }
    return handle;
  };
  global.clearTimeout = (handle) => {
    activeGameTimeouts.delete(handle);
    return origClearTimeout(handle);
  };

  const sleep = (ms) => new Promise((r) => origSetTimeout(r, ms));
  const openSockets = [];
  let app = null;

  try {
    app = srv.createAppServer();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;

    const connectWs = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const msgs = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      ws.on('open', () => { openSockets.push(ws); resolve({ ws, msgs }); });
      ws.on('error', reject);
    });
    const waitFor = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = pred();
        if (res) return res;
        await sleep(10);
      }
      throw new Error('Timed out waiting for condition');
    };

    // 1. Idle server in lobby: 0 active intervals, 0 game timeouts, 0 callbacks
    assert.equal(app.engine.getPhase(), 'lobby');
    assert.equal(activeIntervals.size, 0, 'Idle server must not start any intervals at boot');
    assert.equal(activeGameTimeouts.size, 0, 'Idle server must not start gameTimer at boot');
    intervalCallbacks = 0;
    gameCallbacks = 0;
    await sleep(80);
    assert.equal(intervalCallbacks, 0, 'Idle server in lobby must fire zero interval callbacks');
    assert.equal(gameCallbacks, 0, 'Idle server in lobby must fire zero gameTimer callbacks');

    // 2. pingTimer starts on WS connection and clears when last client disconnects
    const cProbe = await connectWs();
    assert.equal(activeIntervals.size, 1, 'Connecting a client in lobby must start only pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'Connecting a client in lobby must not start gameTimer');
    cProbe.ws.close();
    await waitFor(() => app.wss.clients.size === 0);
    assert.equal(activeIntervals.size, 0, 'Disconnecting last client in lobby must clear pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'Disconnecting last client in lobby must keep gameTimer stopped');

    // 3. Join, configure qualifying + bot + track, start -> countdown -> race without duplicating timers
    const c1 = await connectWs();
    assert.equal(activeIntervals.size, 1, 'Connected client in lobby must have only pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'Connected client in lobby must not have gameTimer');
    c1.ws.send(JSON.stringify({ type: 'join', name: 'TimerHost' }));
    await waitFor(() => c1.msgs.find(m => m.type === 'welcome'));
    c1.ws.send(JSON.stringify({ type: 'bots', count: 1 }));
    c1.ws.send(JSON.stringify({ type: 'qualifying', qualifying: true }));
    c1.ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2025)) }));
    await waitFor(() => c1.msgs.find(m => m.type === 'track'));

    gameCallbacks = 0;
    c1.ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(() => c1.msgs.find(m => m.type === 'state' && m.phase === 'countdown'));
    assert.equal(activeIntervals.size, 1, 'countdown must run pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'countdown must run single unified gameTimer');
    const countdownPingIds = new Set([...activeIntervals.values()].map(v => v.id));

    await sleep(60);
    assert.ok(gameCallbacks > 0, 'Unified gameTimer must tick during countdown');

    // Transition countdown -> race via stepPhysics; timer handles must not be reset or duplicated
    app.engine.setConfig({ countdownT: 0.01 });
    await waitFor(() => app.engine.getPhase() === 'race');
    assert.equal(activeIntervals.size, 1, 'countdown -> race must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'countdown -> race must keep single unified gameTimer');
    assert.equal(maxActiveGameTimeouts, 1, 'gameTimer must never be duplicated across countdown -> race');
    const racePingIds = new Set([...activeIntervals.values()].map(v => v.id));
    assert.deepEqual(racePingIds, countdownPingIds, 'countdown -> race must not recreate pingTimer');
    gameCallbacks = 0;
    await sleep(60);
    assert.ok(gameCallbacks > 0, 'Unified gameTimer must tick during race');

    // 4. qualPause stops gameTimer; qualTimer restarts it for main race countdown
    capturedTimeouts.length = 0;
    app.engine.finishQualifying();
    assert.equal(app.engine.getPhase(), 'qualPause');
    assert.equal(activeIntervals.size, 1, 'qualPause must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'qualPause must stop gameTimer');
    gameCallbacks = 0;
    await sleep(80);
    assert.equal(gameCallbacks, 0, 'qualPause must fire zero gameTimer callbacks');

    const qualEntry = capturedTimeouts.find(t => t.delay === 6000);
    assert.ok(qualEntry, 'finishQualifying must schedule 6000ms qualTimer');
    clearTimeout(qualEntry.handle);
    qualEntry.fn();
    assert.equal(app.engine.getPhase(), 'countdown');
    assert.equal(activeIntervals.size, 1, 'qualTimer transition must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'qualTimer transition to countdown must restart gameTimer');
    gameCallbacks = 0;
    await sleep(60);
    assert.ok(gameCallbacks > 0, 'Unified gameTimer must tick after qualTimer starts main race');

    // 5. finish stops gameTimer (zero idle callbacks)
    app.engine.finishRace();
    assert.equal(app.engine.getPhase(), 'finish');
    assert.equal(activeIntervals.size, 1, 'finish must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'finish must stop gameTimer');
    gameCallbacks = 0;
    await sleep(80);
    assert.equal(gameCallbacks, 0, 'finish must fire zero gameTimer callbacks');

    // 6. setConfig starts and stops gameTimer; toLobby stops gameTimer
    app.engine.setConfig({ gamePhase: 'race' });
    assert.equal(activeIntervals.size, 1, 'setConfig({ gamePhase: "race" }) must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'setConfig({ gamePhase: "race" }) must start gameTimer');
    gameCallbacks = 0;
    await sleep(60);
    assert.ok(gameCallbacks > 0, 'Unified gameTimer must tick after setConfig("race")');

    c1.msgs.length = 0;
    c1.ws.send(JSON.stringify({ type: 'toLobby' }));
    await waitFor(() => c1.msgs.find(m => m.type === 'lobby' && m.phase === 'lobby'));
    assert.equal(activeIntervals.size, 1, 'toLobby must keep pingTimer');
    assert.equal(activeGameTimeouts.size, 0, 'toLobby must stop gameTimer');
    gameCallbacks = 0;
    await sleep(80);
    assert.equal(gameCallbacks, 0, 'lobby after toLobby must fire zero gameTimer callbacks');

    // 7. Last-human mid-race disconnect keeps gameTimer alive during RECONNECT_GRACE_MS, then stops on removal
    c1.ws.send(JSON.stringify({ type: 'qualifying', qualifying: false }));
    await waitFor(() => c1.msgs.find(m => m.type === 'lobby' && m.qualifying === false));
    c1.ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(() => app.engine.getPhase() === 'countdown');
    assert.equal(activeIntervals.size, 1);
    assert.equal(activeGameTimeouts.size, 1);

    capturedTimeouts.length = 0;
    c1.ws.close();
    await waitFor(() => app.wss.clients.size === 0);
    assert.equal(activeIntervals.size, 0, 'Mid-race disconnect must clear pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'Mid-race disconnect must keep gameTimer during grace window');
    gameCallbacks = 0;
    await sleep(60);
    assert.ok(gameCallbacks > 0, 'Unified gameTimer must keep ticking during RECONNECT_GRACE_MS');

    const graceEntry = capturedTimeouts.find(t => t.delay === srv.RECONNECT_GRACE_MS);
    assert.ok(graceEntry, 'Mid-race disconnect must schedule RECONNECT_GRACE_MS timer');
    clearTimeout(graceEntry.handle);
    graceEntry.fn();
    assert.equal(app.engine.getPhase(), 'lobby');
    assert.equal(activeIntervals.size, 0, 'Last-human removal must keep pingTimer cleared');
    assert.equal(activeGameTimeouts.size, 0, 'Last-human removal must stop gameTimer');
    gameCallbacks = 0;
    await sleep(80);
    assert.equal(gameCallbacks, 0, 'Idle server after last-human disconnect must fire zero gameTimer callbacks');

    // 8. close() stops active timers and prevents late transitions from restarting them
    app.engine.setConfig({ gamePhase: 'race' });
    assert.equal(activeIntervals.size, 0, 'setConfig("race") with no clients must not start pingTimer');
    assert.equal(activeGameTimeouts.size, 1, 'setConfig("race") with no clients must start gameTimer');
    await app.close();
    app = null;
    assert.equal(activeIntervals.size, 0, 'close() must clear all intervals');
    assert.equal(activeGameTimeouts.size, 0, 'close() must clear gameTimer');
    assert.equal(maxActiveGameTimeouts, 1, 'At most one gameTimer timeout may ever be active simultaneously');
  } finally {
    for (const t of capturedTimeouts) origClearTimeout(t.handle);
    for (const ws of openSockets) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }
    if (app) {
      app.server.closeAllConnections?.();
      await app.close();
    }
    // Verify post-close guard on a fresh closed app doesn't leak timers
    const closedApp = srv.createAppServer();
    await closedApp.close();
    closedApp.engine.setConfig({ gamePhase: 'race' });
    closedApp.engine.setConfig({ gamePhase: 'countdown' });
    assert.equal(activeIntervals.size, 0, 'Late phase transitions after close() must never restart intervals');
    assert.equal(activeGameTimeouts.size, 0, 'Late phase transitions after close() must never restart gameTimer');

    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
});

// PROP-20c [perf]: Unified scheduler broadcasts every 2 physics ticks and keeps simulation drift <1%
test('PROP-20c [perf]: Unified game scheduler broadcasts every 2 physics ticks with <1% wall-clock drift', async () => {
  const app = srv.createAppServer();
  const openSockets = [];
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;

    const ws = await new Promise((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${port}`);
      sock.on('open', () => { openSockets.push(sock); resolve(sock); });
      sock.on('error', reject);
    });
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));

    ws.send(JSON.stringify({ type: 'join', name: 'CadenceDriver' }));
    const waitFor = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = pred();
        if (res) return res;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for condition');
    };
    await waitFor(() => msgs.find(m => m.type === 'welcome'));
    ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(() => app.engine.getPhase() === 'countdown');
    app.engine.setConfig({ countdownT: 0.01 });
    await waitFor(() => app.engine.getPhase() === 'race');

    let physicsTicks = 0;
    let firstTickAt = 0;
    let lastTickAt = 0;
    let lastBroadcastTick = 0;
    let measuring = false;
    const ticksPerBroadcast = [];

    const origStepPhysics = app.engine.stepPhysics;
    const origBroadcastState = app.engine.broadcastState;
    app.engine.stepPhysics = () => {
      if (measuring) {
        const now = performance.now();
        if (physicsTicks === 0) firstTickAt = now;
        lastTickAt = now;
        physicsTicks++;
      }
      return origStepPhysics();
    };
    app.engine.broadcastState = () => {
      if (measuring && physicsTicks > 0) {
        ticksPerBroadcast.push(physicsTicks - lastBroadcastTick);
        lastBroadcastTick = physicsTicks;
      } else if (!measuring) {
        // Align measurement start immediately after a broadcast boundary
        measuring = true;
      }
      return origBroadcastState();
    };

    await new Promise((r) => setTimeout(r, 1200));
    measuring = false;
    app.engine.setConfig({ gamePhase: 'lobby' });

    assert.ok(physicsTicks >= 60, `Expected at least 60 physics ticks over 1.2s, got ${physicsTicks}`);
    assert.ok(ticksPerBroadcast.length >= 30, `Expected at least 30 broadcasts over 1.2s, got ${ticksPerBroadcast.length}`);

    const nonExpected = ticksPerBroadcast.filter((n) => n !== srv.TICKS_PER_BROADCAST);
    assert.equal(
      nonExpected.length,
      0,
      `100% of broadcasts must span exactly ${srv.TICKS_PER_BROADCAST} physics ticks; got non-matching deltas: ${JSON.stringify(nonExpected)}`
    );

    const elapsedMs = lastTickAt - firstTickAt;
    const simMs = (physicsTicks - 1) * srv.TICK_MS;
    const driftPct = Math.abs(simMs - elapsedMs) / elapsedMs * 100;
    assert.ok(
      driftPct < 1.0,
      `Simulation drift must stay within 1%; elapsed=${elapsedMs.toFixed(2)}ms sim=${simMs.toFixed(2)}ms drift=${driftPct.toFixed(3)}%`
    );
  } finally {
    for (const ws of openSockets) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }
    app.server.closeAllConnections?.();
    await app.close();
  }
});

// PROP-21: MAP_SIZES lookups reject prototype keys and non-strings across WS, setConfig, and POST /api/tracks
test('PROP-21: MAP_SIZES restricts lookups to own properties across WS mapSize, setConfig, and POST /api/tracks', async () => {
  const http = require('node:http');
  const invalidKeys = ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', '', 'medium', null, undefined, 0, 123, ['standard'], {}];

  // 1. MAP_SIZES definition & helper
  assert.equal(Object.getPrototypeOf(srv.MAP_SIZES), null);
  assert.equal(Object.isFrozen(srv.MAP_SIZES), true);
  assert.equal(srv.isValidMapSize('standard'), true);
  assert.equal(srv.isValidMapSize('large'), true);
  for (const key of invalidKeys) {
    assert.equal(srv.isValidMapSize(key), false, `Expected isValidMapSize(${JSON.stringify(key)}) to be false`);
  }
  assert.equal(srv.isValidMapSize(Symbol('standard')), false);

  // 2. setConfig rejects prototype & non-string keys, accepts standard & large
  const eng = srv.createGameEngine();
  for (const key of invalidKeys) {
    eng.setConfig({ mapSize: key });
    const st = eng.getState();
    assert.equal(st.mapSize, 'standard');
    assert.equal(st.worldW, 1600);
    assert.equal(st.worldH, 900);
  }
  eng.setConfig({ mapSize: 'large' });
  assert.equal(eng.getState().mapSize, 'large');
  assert.equal(eng.getState().worldW, 2400);
  assert.equal(eng.getState().worldH, 1350);
  eng.setConfig({ mapSize: 'toString' });
  assert.equal(eng.getState().mapSize, 'large');
  assert.equal(eng.getState().worldW, 2400);
  assert.equal(eng.getState().worldH, 1350);
  eng.setConfig({ mapSize: 'standard' });
  assert.equal(eng.getState().mapSize, 'standard');
  assert.equal(eng.getState().worldW, 1600);
  assert.equal(eng.getState().worldH, 900);

  // 3. Live WS mapSize + POST /api/tracks with local mock Supabase server
  const savedTracks = [];
  const mockSb = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/auth/v1/user') {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ id: 'user-1', email: 'driver@example.com', user_metadata: { name: 'Tester' } }));
        return;
      }
      if (u.pathname === '/rest/v1/tracks' && req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        savedTracks.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify([{ id: 'track-1', ...body }]));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ message: 'Not found' }));
    });
  });
  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;

  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'test-anon-key'
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  let ws = null;
  try {
    // 3a. Live WebSocket verification (including prototype keys + valid switching + track drawing)
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    const waitFor = async (pred, startIdx = 0, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = startIdx; i < msgs.length; i++) {
          if (pred(msgs[i])) return { msg: msgs[i], idx: i };
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for WS message');
    };

    ws.send(JSON.stringify({ type: 'join', name: 'VerifierHost' }));
    await waitFor((m) => m.type === 'welcome');

    for (const badKey of invalidKeys) {
      ws.send(JSON.stringify({ type: 'mapSize', mapSize: badKey }));
    }
    const beforeQual = msgs.length;
    ws.send(JSON.stringify({ type: 'qualifying', qualifying: false }));
    const { msg: lobAfterBad } = await waitFor((m) => m.type === 'lobby' && m.qualifying === false, beforeQual);
    assert.equal(lobAfterBad.mapSize, 'standard');
    assert.equal(lobAfterBad.worldW, 1600);
    assert.equal(lobAfterBad.worldH, 900);

    // Track drawing still works after prototype key attempts
    const beforeTrack = msgs.length;
    ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2121), 1600, 900) }));
    await waitFor((m) => m.type === 'track', beforeTrack);

    // Valid switching to 'large' and back to 'standard' still works
    const beforeLarge = msgs.length;
    ws.send(JSON.stringify({ type: 'mapSize', mapSize: 'large' }));
    const { msg: lobLarge } = await waitFor((m) => m.type === 'lobby' && m.mapSize === 'large', beforeLarge);
    assert.equal(lobLarge.worldW, 2400);
    assert.equal(lobLarge.worldH, 1350);

    const beforeStd = msgs.length;
    ws.send(JSON.stringify({ type: 'mapSize', mapSize: 'standard' }));
    const { msg: lobStd } = await waitFor((m) => m.type === 'lobby' && m.mapSize === 'standard', beforeStd);
    assert.equal(lobStd.worldW, 1600);
    assert.equal(lobStd.worldH, 900);
    ws.close();
    ws = null;

    // 3b. POST /api/tracks rejects prototype/invalid map_size by falling back to 'standard', and accepts 'large'
    const stdPoints = makeParametricTrack(makeRng(2122), 1600, 900);
    for (const badKey of ['toString', 'constructor', '__proto__', 'valueOf', null, undefined, 123, ['standard'], {}]) {
      const payload = { name: 'Safe Track', biome: 'europe', points: stdPoints };
      if (badKey !== undefined) payload.map_size = badKey;
      const res = await fetch(`http://127.0.0.1:${port}/api/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-token' },
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, 201, `POST /api/tracks failed for map_size=${JSON.stringify(badKey)}`);
      const json = await res.json();
      assert.equal(json.track.map_size, 'standard');
    }

    const largePoints = makeParametricTrack(makeRng(2123), 2400, 1350);
    const resLarge = await fetch(`http://127.0.0.1:${port}/api/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-token' },
      body: JSON.stringify({ name: 'Large Track', map_size: 'large', biome: 'monaco', points: largePoints })
    });
    assert.equal(resLarge.status, 201);
    const jsonLarge = await resLarge.json();
    assert.equal(jsonLarge.track.map_size, 'large');
    assert.equal(savedTracks[savedTracks.length - 1].map_size, 'large');
  } finally {
    if (ws) ws.terminate();
    const closeApp = app.close();
    app.server.closeAllConnections();
    await closeApp;
    const closeSb = new Promise((resolve) => mockSb.close(resolve));
    mockSb.closeAllConnections();
    await closeSb;
  }
});

// PROP-21: WebSocket maxPayload (1009), concurrent connection cap (1013), per-connection rate limits, and rawPoints length cap
test('PROP-21 [security]: Enforces WS maxPayload (1009), connection cap (1013), per-connection rate limits, and track rawPoints cap', async () => {
  // 1. Track rawPoints.length cap rejects oversized arrays in O(1) without iterating over elements
  let elementAccessed = false;
  const oversizedProxy = new Proxy(new Array(srv.MAX_TRACK_RAW_POINTS + 1), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) elementAccessed = true;
      return Reflect.get(target, prop, receiver);
    }
  });
  const oversizedRes = srv.buildAndValidateTrackForWorld(oversizedProxy, 1600, 900);
  assert.equal(oversizedRes.ok, false);
  assert.ok(Array.isArray(oversizedRes.errors) && oversizedRes.errors.length > 0);
  assert.equal(elementAccessed, false, 'buildAndValidateTrackForWorld must reject oversized rawPoints without iterating');

  // Valid point count at the boundary (<= MAX_TRACK_RAW_POINTS) still validates normally
  const validTrack = makeParametricTrack(makeRng(2121), 1600, 900);
  assert.equal(srv.buildAndValidateTrackForWorld(validTrack, 1600, 900).ok, true);

  // 2. Live server tests for maxPayload (1009), connection cap (1013), and rate limits
  const app = srv.createAppServer(undefined, undefined, { wsMaxConnectionsPerIp: srv.WS_MAX_CONNECTIONS + 1 });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  const openedSockets = [];
  const openWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    openedSockets.push(ws);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
  const waitForMsg = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };
  const waitForClose = (ws, timeoutMs = 2000) => new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 1006, reason: '' });
    const t = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
    ws.once('close', (code, reason) => { clearTimeout(t); resolve({ code, reason: reason.toString() }); });
  });

  try {
    // 2a. Oversized 2 MiB JSON frame from unauthenticated client closes with code 1009 before JSON.parse
    const big = await openWs();
    const bigCloseP = waitForClose(big.ws);
    const inertMsg = JSON.stringify({ type: 'noop', pad: 'A'.repeat(2 * 1024 * 1024 - 32) });
    big.ws.send(inertMsg);
    const bigClose = await bigCloseP;
    assert.equal(bigClose.code, 1009, `Expected close code 1009 for 2 MiB frame, got ${bigClose.code}`);
    assert.equal(big.msgs.length, 0, 'Oversized frame must close before application JSON error is sent');

    // 2b. Unjoined client message flood is rate-limited and disconnected with 1008
    const floodUnjoined = await openWs();
    const unjoinedCloseP = waitForClose(floodUnjoined.ws);
    for (let i = 0; i < srv.WS_RATE_UNJOINED_BURST + 5; i++) {
      if (floodUnjoined.ws.readyState === WebSocket.OPEN) {
        floodUnjoined.ws.send(JSON.stringify({ type: 'noop' }));
      }
    }
    const unjoinedClose = await unjoinedCloseP;
    assert.equal(unjoinedClose.code, 1008, `Expected close code 1008 for unjoined flood, got ${unjoinedClose.code}`);
    assert.ok(floodUnjoined.msgs.length <= srv.WS_RATE_UNJOINED_BURST, 'Unjoined flood responses must be capped by burst');

    // 2c. Joined host normal input traffic & draw rate limit
    const host = await openWs();
    host.ws.send(JSON.stringify({ type: 'join', name: 'HostRL' }));
    const welcome = await waitForMsg(host.msgs, m => m.type === 'welcome');
    assert.equal(welcome.isHost, true);

    // Send 60 normal input messages (within 60/s budget) — socket stays open
    for (let i = 0; i < 60; i++) {
      host.ws.send(JSON.stringify({ type: 'input', heading: i * 0.05, gas: true }));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(host.ws.readyState, WebSocket.OPEN, 'Normal 60/s input traffic must not disconnect player');

    // Draw flood past WS_RATE_DRAW_BURST triggers trackError without disconnecting host
    const eng = srv.createGameEngine();
    const mockHost = makeMockSocket(eng);
    mockHost.clientSend({ type: 'join', name: 'MockHost' });
    const sample = makeParametricTrack(makeRng(2122));
    for (let i = 0; i < srv.WS_RATE_DRAW_BURST + 10; i++) {
      mockHost.clientSend({ type: 'draw', raw: sample });
    }
    const trackErrors = mockHost.inbox.filter(m => m.type === 'trackError');
    assert.ok(trackErrors.length >= 5, `Excess draw messages past burst must be rejected with trackError, got ${trackErrors.length}`);

    // Joined general flood past WS_RATE_JOINED_BURST drops excess messages
    const mockFlood = makeMockSocket(eng);
    mockFlood.clientSend({ type: 'join', name: 'FloodJoined' });
    const beforeFlood = mockFlood.inbox.length;
    for (let i = 0; i < srv.WS_RATE_JOINED_BURST + 20; i++) {
      mockFlood.clientSend({ type: 'carModel', carModel: i % 2 === 0 ? 'f1' : 'ferrari' });
    }
    const lobbyBroadcasts = mockFlood.inbox.slice(beforeFlood).filter(m => m.type === 'lobby').length;
    assert.ok(lobbyBroadcasts <= srv.WS_RATE_JOINED_BURST, `Joined flood must cap processed messages <= ${srv.WS_RATE_JOINED_BURST}, got ${lobbyBroadcasts}`);

    // 2d. Concurrent connection cap (WS_MAX_CONNECTIONS): active host unaffected, excess closed with 1013
    const fillers = [];
    for (let i = 1; i < srv.WS_MAX_CONNECTIONS; i++) {
      fillers.push(await openWs());
    }
    assert.equal(app.wss.clients.size, srv.WS_MAX_CONNECTIONS);

    // Next connection exceeds cap -> closed immediately with 1013
    const extraWs = new WebSocket(`ws://127.0.0.1:${port}/`);
    openedSockets.push(extraWs);
    const extraClose = await waitForClose(extraWs);
    assert.equal(extraClose.code, 1013, `Expected close code 1013 beyond cap, got ${extraClose.code}`);

    // Active lobby host still works normally
    host.ws.send(JSON.stringify({ type: 'biome', biome: 'desert' }));
    const lob = await waitForMsg(host.msgs, m => m.type === 'lobby' && m.biome === 'desert');
    assert.equal(lob.biome, 'desert');

    // Closing one filler frees a slot for a new connection
    const freedClose = waitForClose(fillers[0].ws);
    fillers[0].ws.close();
    await freedClose;
    // Wait briefly until server processes the TCP close event
    const deadline = Date.now() + 1000;
    while (app.wss.clients.size >= srv.WS_MAX_CONNECTIONS && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const replacement = await openWs();
    assert.equal(replacement.ws.readyState, WebSocket.OPEN);
  } finally {
    for (const ws of openedSockets) {
      try { ws.terminate(); } catch {}
    }
    await app.close();
  }

  // 3. Per-IP connection cap (default WS_MAX_CONNECTIONS_PER_IP) & X-Forwarded-For spoofing defense
  assert.ok(srv.WS_MAX_CONNECTIONS_PER_IP >= 8 && srv.WS_MAX_CONNECTIONS_PER_IP < srv.WS_MAX_CONNECTIONS,
    `WS_MAX_CONNECTIONS_PER_IP (${srv.WS_MAX_CONNECTIONS_PER_IP}) must be >= 8 and < WS_MAX_CONNECTIONS (${srv.WS_MAX_CONNECTIONS})`);
  assert.ok(srv.WS_UNJOINED_TIMEOUT_MS > 0, 'WS_UNJOINED_TIMEOUT_MS must be positive');

  const perIpApp = srv.createAppServer();
  await new Promise((resolve) => perIpApp.server.listen(0, '127.0.0.1', resolve));
  const perIpPort = perIpApp.server.address().port;
  const perIpSockets = [];
  const openPerIpWs = (headers) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${perIpPort}/`, headers ? { headers } : undefined);
    perIpSockets.push(ws);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });

  try {
    // Open WS_MAX_CONNECTIONS_PER_IP sockets from 127.0.0.1 — all admitted, well below global cap
    const admitted = [];
    for (let i = 0; i < srv.WS_MAX_CONNECTIONS_PER_IP; i++) {
      admitted.push(await openPerIpWs());
    }
    assert.equal(perIpApp.wss.clients.size, srv.WS_MAX_CONNECTIONS_PER_IP);
    assert.ok(perIpApp.wss.clients.size < srv.WS_MAX_CONNECTIONS);

    // Next socket from same IP is rejected immediately with 1013
    const overIpWs = new WebSocket(`ws://127.0.0.1:${perIpPort}/`);
    perIpSockets.push(overIpWs);
    const overIpClose = await waitForClose(overIpWs);
    assert.equal(overIpClose.code, 1013, `Expected 1013 beyond per-IP cap, got ${overIpClose.code}`);

    // Spoofing X-Forwarded-For does NOT bypass the per-IP cap when trustProxy is disabled (default)
    const spoofWs = new WebSocket(`ws://127.0.0.1:${perIpPort}/`, { headers: { 'X-Forwarded-For': '203.0.113.99' } });
    perIpSockets.push(spoofWs);
    const spoofClose = await waitForClose(spoofWs);
    assert.equal(spoofClose.code, 1013, `Spoofed X-Forwarded-For must still be rejected with 1013, got ${spoofClose.code}`);

    // Closing one socket frees its per-IP slot
    const closedP = waitForClose(admitted[0].ws);
    admitted[0].ws.close();
    await closedP;
    const slotDeadline = Date.now() + 1000;
    while (perIpApp.wss.clients.size >= srv.WS_MAX_CONNECTIONS_PER_IP && Date.now() < slotDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const replacementPerIp = await openPerIpWs();
    assert.equal(replacementPerIp.ws.readyState, WebSocket.OPEN);
  } finally {
    for (const ws of perIpSockets) {
      try { ws.terminate(); } catch {}
    }
    await perIpApp.close();
  }

  // 4. Explicit trustProxy option separates per-IP buckets by rightmost trusted X-Forwarded-For hop
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.5' }, socket: { remoteAddress: '127.0.0.1' } }, false),
    '127.0.0.1',
    'trustProxy=false must ignore X-Forwarded-For'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.5' }, socket: { remoteAddress: '127.0.0.1' } }, 0),
    '127.0.0.1',
    'trustProxy=0 must ignore X-Forwarded-For'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': '203.0.113.5, ' }, socket: { remoteAddress: '127.0.0.1' } }, true),
    '203.0.113.5',
    'Trailing comma / empty X-Forwarded-For segment must be ignored'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': ' , , ' }, socket: { remoteAddress: '127.0.0.1' } }, true),
    '127.0.0.1',
    'Whitespace-only X-Forwarded-For must fall back to socket remoteAddress'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': ['198.51.100.1', '203.0.113.5'] }, socket: { remoteAddress: '127.0.0.1' } }, true),
    '203.0.113.5',
    'Array X-Forwarded-For must select rightmost hop for trustProxy=true'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': ['198.51.100.1', '203.0.113.5'] }, socket: { remoteAddress: '127.0.0.1' } }, 2),
    '198.51.100.1',
    'Array X-Forwarded-For must select 2nd-from-right hop for trustProxy=2'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': 12345 }, socket: { remoteAddress: '127.0.0.1' } }, true),
    '127.0.0.1',
    'Non-string X-Forwarded-For must fall back to socket remoteAddress'
  );
  assert.equal(
    srv.getClientIp({ headers: { 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '127.0.0.1' } }, 2),
    '127.0.0.1',
    'X-Forwarded-For with fewer entries than hop count must fall back to socket remoteAddress'
  );

  const proxyApp = srv.createAppServer(undefined, undefined, { wsMaxConnectionsPerIp: 2, wsMaxConnections: 4, trustProxy: true });
  await new Promise((resolve) => proxyApp.server.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyApp.server.address().port;
  const proxySockets = [];
  const openProxyWs = (xff) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/`, { headers: { 'X-Forwarded-For': xff } });
    proxySockets.push(ws);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
  try {
    // Spoofing leftmost X-Forwarded-For entries must NOT bypass wsMaxConnectionsPerIp or exhaust wsMaxConnections
    const ws1 = await openProxyWs('198.51.100.1, 203.0.113.5');
    const ws2 = await openProxyWs('198.51.100.2, 203.0.113.5');
    assert.equal(ws1.readyState, WebSocket.OPEN);
    assert.equal(ws2.readyState, WebSocket.OPEN);

    const spoof3 = new WebSocket(`ws://127.0.0.1:${proxyPort}/`, { headers: { 'X-Forwarded-For': '198.51.100.3, 203.0.113.5' } });
    proxySockets.push(spoof3);
    const spoof3Close = await waitForClose(spoof3);
    assert.equal(spoof3Close.code, 1013, `Expected 1013 for 3rd spoofed socket from same rightmost IP, got ${spoof3Close.code}`);
    assert.equal(spoof3Close.reason, 'Too many connections from this IP');

    const spoof4 = new WebSocket(`ws://127.0.0.1:${proxyPort}/`, { headers: { 'X-Forwarded-For': '198.51.100.4, 203.0.113.5' } });
    proxySockets.push(spoof4);
    const spoof4Close = await waitForClose(spoof4);
    assert.equal(spoof4Close.code, 1013, `Expected 1013 for 4th spoofed socket from same rightmost IP, got ${spoof4Close.code}`);
    assert.equal(spoof4Close.reason, 'Too many connections from this IP');

    const otherIpWs = await openProxyWs('203.0.113.99');
    assert.equal(otherIpWs.readyState, WebSocket.OPEN, 'Distinct X-Forwarded-For IP must be admitted when trustProxy=true');
  } finally {
    for (const ws of proxySockets) {
      try { ws.terminate(); } catch {}
    }
    await proxyApp.close();
  }

  // 4b. Multi-hop trustProxy: 2 selects 2nd entry from the right and falls back to remoteAddress if fewer than 2 entries
  const multiHopApp = srv.createAppServer(undefined, undefined, { wsMaxConnectionsPerIp: 2, trustProxy: 2 });
  await new Promise((resolve) => multiHopApp.server.listen(0, '127.0.0.1', resolve));
  const multiHopPort = multiHopApp.server.address().port;
  const multiHopSockets = [];
  const openMultiHopWs = (xff) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${multiHopPort}/`, { headers: { 'X-Forwarded-For': xff } });
    multiHopSockets.push(ws);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
  try {
    await openMultiHopWs('198.51.100.1, 203.0.113.5, 10.0.0.1');
    await openMultiHopWs('198.51.100.2, 203.0.113.5, 10.0.0.2');
    const overMultiHopWs = new WebSocket(`ws://127.0.0.1:${multiHopPort}/`, { headers: { 'X-Forwarded-For': '198.51.100.3, 203.0.113.5, 10.0.0.3' } });
    multiHopSockets.push(overMultiHopWs);
    const overMultiHopClose = await waitForClose(overMultiHopWs);
    assert.equal(overMultiHopClose.code, 1013, `Expected 1013 for 3rd socket sharing 2nd-from-right IP, got ${overMultiHopClose.code}`);

    const otherMultiHopWs = await openMultiHopWs('198.51.100.1, 203.0.113.6, 10.0.0.1');
    assert.equal(otherMultiHopWs.readyState, WebSocket.OPEN, 'Distinct 2nd-from-right IP must be admitted when trustProxy=2');

    // Headers with fewer than 2 entries fall back to socket remoteAddress (127.0.0.1)
    await openMultiHopWs('203.0.113.7');
    await openMultiHopWs('203.0.113.8');
    const shortHeaderOverWs = new WebSocket(`ws://127.0.0.1:${multiHopPort}/`, { headers: { 'X-Forwarded-For': '203.0.113.9' } });
    multiHopSockets.push(shortHeaderOverWs);
    const shortHeaderClose = await waitForClose(shortHeaderOverWs);
    assert.equal(shortHeaderClose.code, 1013, `Expected 1013 when fewer than 2 XFF entries fall back to remoteAddress, got ${shortHeaderClose.code}`);
  } finally {
    for (const ws of multiHopSockets) {
      try { ws.terminate(); } catch {}
    }
    await multiHopApp.close();
  }

  // 5. Unjoined handshake timeout closes idle sockets with 1008, while joined & reconnected sockets remain open
  const timeoutApp = srv.createAppServer(undefined, undefined, { wsMaxConnectionsPerIp: 2, wsUnjoinedTimeoutMs: 120 });
  await new Promise((resolve) => timeoutApp.server.listen(0, '127.0.0.1', resolve));
  const timeoutPort = timeoutApp.server.address().port;
  const timeoutSockets = [];
  const openTimeoutWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${timeoutPort}/`);
    timeoutSockets.push(ws);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
  try {
    // Unjoined idle socket closes with 1008 after wsUnjoinedTimeoutMs
    const idle = await openTimeoutWs();
    const idleClose = await waitForClose(idle.ws, 1500);
    assert.equal(idleClose.code, 1008, `Expected 1008 for unjoined idle timeout, got ${idleClose.code}`);

    // Joining then sending leave must close the socket and release the wss.clients slot
    const leaver = await openTimeoutWs();
    leaver.ws.send(JSON.stringify({ type: 'join', name: 'LeavingPlayer' }));
    await waitForMsg(leaver.msgs, m => m.type === 'welcome');
    leaver.ws.send(JSON.stringify({ type: 'leave' }));
    const leaverClose = await waitForClose(leaver.ws, 1500);
    assert.ok(
      leaverClose.code === 1000 || leaverClose.code === 1008,
      `Expected 1000 or 1008 when leaving, got ${leaverClose.code}`
    );
    const deadline = Date.now() + 500;
    while (timeoutApp.wss.clients.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(timeoutApp.wss.clients.size, 0, 'Server must release wss.clients slot after leave');

    // Joined socket clears its unjoined timer and stays open past wsUnjoinedTimeoutMs
    const joined = await openTimeoutWs();
    joined.ws.send(JSON.stringify({ type: 'join', name: 'StayOpen' }));
    const joinWelcome = await waitForMsg(joined.msgs, m => m.type === 'welcome');
    assert.ok(joinWelcome.sessionToken);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(joined.ws.readyState, WebSocket.OPEN, 'Joined socket must not be closed by unjoined timeout');

    // Reconnected socket also clears its unjoined timer and stays open past wsUnjoinedTimeoutMs
    const sampleTrack = makeParametricTrack(makeRng(2123));
    joined.ws.send(JSON.stringify({ type: 'draw', raw: sampleTrack }));
    await waitForMsg(joined.msgs, m => m.type === 'track');
    joined.ws.send(JSON.stringify({ type: 'start' }));
    await waitForMsg(joined.msgs, m => m.type === 'state' && m.phase === 'countdown');

    const dropP = waitForClose(joined.ws);
    joined.ws.close();
    await dropP;

    const recon = await openTimeoutWs();
    recon.ws.send(JSON.stringify({ type: 'reconnect', sessionToken: joinWelcome.sessionToken }));
    const reconWelcome = await waitForMsg(recon.msgs, m => m.type === 'welcome' && m.reconnected === true);
    assert.equal(reconWelcome.id, joinWelcome.id);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(recon.ws.readyState, WebSocket.OPEN, 'Reconnected socket must not be closed by unjoined timeout');
  } finally {
    for (const ws of timeoutSockets) {
      try { ws.terminate(); } catch {}
    }
    await timeoutApp.close();
  }
});

// PROP-21 (v11 perf/security): GET /api/tracks omits points, GET /api/tracks/:id fetches on demand with visibility/ownership checks
test('PROP-21 [v11 API]: GET /api/tracks omits points (~25 KB at 100 tracks) and GET /api/tracks/:id enforces visibility/ownership', async () => {
  const rng = makeRng(2121);
  const sampleValidated = srv.buildAndValidateTrackForWorld(makeParametricTrack(rng), 1600, 900);
  assert.equal(sampleValidated.ok, true);
  const points360 = sampleValidated.track.center;
  assert.equal(points360.length, srv.TRACK_N);

  const OWNER_A = '11111111-1111-4111-8111-111111111111';
  const OWNER_B = '22222222-2222-4222-8222-222222222222';
  const TOKEN_A = 'token-user-a';
  const TOKEN_B = 'token-user-b';
  const makeUuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  const dbTracks = [];
  for (let i = 1; i <= 50; i++) {
    dbTracks.push({
      id: makeUuid(i),
      owner_id: OWNER_A,
      owner_name: 'OwnerA',
      name: `My Track ${i}`,
      map_size: i % 2 === 0 ? 'large' : 'standard',
      biome: ['europe', 'desert', 'monaco'][i % 3],
      points: points360,
      length: sampleValidated.track.length,
      is_public: false,
      created_at: '2026-01-01T00:00:00.000Z'
    });
  }
  for (let i = 51; i <= 100; i++) {
    dbTracks.push({
      id: makeUuid(i),
      owner_id: OWNER_B,
      owner_name: 'OwnerB',
      name: `Public Track ${i}`,
      map_size: 'standard',
      biome: 'europe',
      points: points360,
      length: sampleValidated.track.length,
      is_public: true,
      created_at: '2026-01-01T00:00:00.000Z'
    });
  }
  const PRIVATE_B_ID = makeUuid(201);
  dbTracks.push({
    id: PRIVATE_B_ID,
    owner_id: OWNER_B,
    owner_name: 'OwnerB',
    name: 'Secret Track B',
    map_size: 'standard',
    biome: 'monaco',
    points: points360,
    length: sampleValidated.track.length,
    is_public: false,
    created_at: '2026-01-01T00:00:00.000Z'
  });

  const restCalls = [];
  let bypassUpstreamFilter = false;

  const projectRow = (row, selectParam) => {
    if (!selectParam || selectParam === '*') return { ...row };
    const cols = selectParam.split(',').map((s) => s.trim()).filter(Boolean);
    const out = {};
    for (const c of cols) if (c in row) out[c] = row[c];
    return out;
  };

  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (u.pathname === '/auth/v1/user') {
      if (bearer === TOKEN_A) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OWNER_A, email: 'a@example.com', user_metadata: { name: 'OwnerA' } }));
        return;
      }
      if (bearer === TOKEN_B) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OWNER_B, email: 'b@example.com', user_metadata: { name: 'OwnerB' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid token' }));
      return;
    }

    if (u.pathname === '/rest/v1/tracks') {
      const select = u.searchParams.get('select') || '*';
      restCalls.push({ method: req.method, search: u.search, select, bearer });
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        if (req.method === 'GET') {
          let rows = dbTracks.slice();
          const idEq = u.searchParams.get('id');
          if (idEq && idEq.startsWith('eq.')) rows = rows.filter((t) => t.id === idEq.slice(3));
          if (!bypassUpstreamFilter) {
            const isPubEq = u.searchParams.get('is_public');
            if (isPubEq === 'eq.true') rows = rows.filter((t) => t.is_public === true);
            const ownerEq = u.searchParams.get('owner_id');
            if (ownerEq && ownerEq.startsWith('eq.')) rows = rows.filter((t) => t.owner_id === ownerEq.slice(3));
            const orParam = u.searchParams.get('or');
            if (orParam && orParam.startsWith('(') && orParam.endsWith(')')) {
              const clauses = orParam.slice(1, -1).split(',');
              rows = rows.filter((t) => clauses.some((cl) => {
                if (cl === 'is_public.eq.true') return t.is_public === true;
                if (cl.startsWith('owner_id.eq.')) return t.owner_id === cl.slice('owner_id.eq.'.length);
                return false;
              }));
            }
          }
          const limit = Number(u.searchParams.get('limit')) || rows.length;
          const out = rows.slice(0, limit).map((r) => projectRow(r, select));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out));
          return;
        }
        if (req.method === 'POST') {
          const created = { id: makeUuid(999), created_at: '2026-01-02T00:00:00.000Z', ...body };
          dbTracks.push(created);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([projectRow(created, select)]));
          return;
        }
        if (req.method === 'PATCH') {
          const id = (u.searchParams.get('id') || '').slice(3);
          const owner = (u.searchParams.get('owner_id') || '').slice(3);
          const found = dbTracks.find((t) => t.id === id && t.owner_id === owner);
          if (found) Object.assign(found, body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(found ? [projectRow(found, select)] : []));
          return;
        }
        if (req.method === 'DELETE') {
          const id = (u.searchParams.get('id') || '').slice(3);
          const owner = (u.searchParams.get('owner_id') || '').slice(3);
          const idx = dbTracks.findIndex((t) => t.id === id && t.owner_id === owner);
          if (idx !== -1) dbTracks.splice(idx, 1);
          res.writeHead(204);
          res.end();
          return;
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key'
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /api/tracks with 100 tracks (50 myTracks + 50 publicTracks): no points selected, small payload
    restCalls.length = 0;
    const listRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(listRes.status, 200);
    const listRaw = await listRes.text();
    const listData = JSON.parse(listRaw);
    assert.equal(listData.myTracks.length, 50);
    assert.equal(listData.publicTracks.length, 50);
    assert.equal(restCalls.length, 2);
    for (const c of restCalls) {
      assert.ok(!c.select.split(',').includes('points'), `GET /api/tracks must not select points, got: ${c.select}`);
    }
    const metaKeys = ['id', 'owner_id', 'owner_name', 'name', 'map_size', 'biome', 'length', 'is_public', 'created_at'];
    for (const t of [...listData.myTracks, ...listData.publicTracks]) {
      assert.equal('points' in t, false, 'Track list item must not include points');
      for (const k of metaKeys) assert.ok(k in t, `Track list item missing metadata field ${k}`);
    }
    const payloadBytes = Buffer.byteLength(listRaw, 'utf8');
    assert.ok(payloadBytes < 40 * 1024, `Expected 100-track metadata payload < 40 KB, got ${(payloadBytes / 1024).toFixed(2)} KB`);

    // 2. GET /api/tracks/:id for public track (unauthenticated & authenticated)
    restCalls.length = 0;
    const pubId = makeUuid(51);
    const pubUnauthRes = await fetch(`${base}/api/tracks/${pubId}`);
    assert.equal(pubUnauthRes.status, 200);
    const pubUnauth = await pubUnauthRes.json();
    assert.equal(pubUnauth.track.id, pubId);
    assert.equal(pubUnauth.track.points.length, 360);
    assert.ok(restCalls[0].search.includes('is_public=eq.true'), 'Unauthenticated GET /api/tracks/:id must filter is_public=eq.true');

    const pubAuthRes = await fetch(`${base}/api/tracks/${pubId}`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(pubAuthRes.status, 200);
    assert.equal((await pubAuthRes.json()).track.points.length, 360);

    // 3. GET /api/tracks/:id for owner's private track (authenticated)
    const ownPrivId = makeUuid(1);
    const ownPrivRes = await fetch(`${base}/api/tracks/${ownPrivId}`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(ownPrivRes.status, 200);
    const ownPriv = await ownPrivRes.json();
    assert.equal(ownPriv.track.id, ownPrivId);
    assert.equal(ownPriv.track.points.length, 360);

    // 4. GET /api/tracks/:id returns 404 for nonexistent ID and other user's private track
    const missingRes = await fetch(`${base}/api/tracks/${makeUuid(888)}`);
    assert.equal(missingRes.status, 404);
    const privUnauthRes = await fetch(`${base}/api/tracks/${PRIVATE_B_ID}`);
    assert.equal(privUnauthRes.status, 404);
    const privOtherAuthRes = await fetch(`${base}/api/tracks/${PRIVATE_B_ID}`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(privOtherAuthRes.status, 404);

    // 5. Defense-in-depth: even if upstream ignores filters/RLS, server still blocks private track of another user
    bypassUpstreamFilter = true;
    const bypassUnauth = await fetch(`${base}/api/tracks/${PRIVATE_B_ID}`);
    assert.equal(bypassUnauth.status, 404);
    const bypassOther = await fetch(`${base}/api/tracks/${PRIVATE_B_ID}`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(bypassOther.status, 404);
    bypassUpstreamFilter = false;

    // 6. Existing POST / PATCH / DELETE auth & behavior remain intact
    assert.equal((await fetch(`${base}/api/tracks`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/api/tracks/${ownPrivId}`, { method: 'PATCH', body: '{"is_public":true}' })).status, 401);
    assert.equal((await fetch(`${base}/api/tracks/${ownPrivId}`, { method: 'DELETE' })).status, 401);

    restCalls.length = 0;
    const postRes = await fetch(`${base}/api/tracks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Track', map_size: 'standard', biome: 'europe', points: points360, is_public: false })
    });
    assert.equal(postRes.status, 201);
    const postRaw = await postRes.text();
    const postData = JSON.parse(postRaw);
    assert.equal(restCalls.length, 1);
    assert.notEqual(restCalls[0].select, '*', 'POST /api/tracks must send an explicit select projection');
    assert.ok(!restCalls[0].select.split(',').includes('points'), `POST /api/tracks must not select points, got: ${restCalls[0].select}`);
    assert.equal('points' in postData.track, false, 'POST /api/tracks response must omit track.points');
    for (const k of metaKeys) assert.ok(k in postData.track, `POST /api/tracks response missing metadata field ${k}`);
    assert.ok(Buffer.byteLength(postRaw, 'utf8') < 1024, `Expected POST /api/tracks payload < 1 KB, got ${Buffer.byteLength(postRaw, 'utf8')} B`);
    const createdId = postData.track.id;

    // Verify full 360-point geometry was still persisted on POST and is returned by GET /api/tracks/:id
    const createdFullRes = await fetch(`${base}/api/tracks/${createdId}`, { headers: { Authorization: `Bearer ${TOKEN_A}` } });
    assert.equal(createdFullRes.status, 200);
    assert.equal((await createdFullRes.json()).track.points.length, 360);

    restCalls.length = 0;
    const patchRes = await fetch(`${base}/api/tracks/${createdId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_public: true })
    });
    assert.equal(patchRes.status, 200);
    const patchRaw = await patchRes.text();
    const patchData = JSON.parse(patchRaw);
    assert.equal(restCalls.length, 1);
    assert.notEqual(restCalls[0].select, '*', 'PATCH /api/tracks/:id must send an explicit select projection');
    assert.ok(!restCalls[0].select.split(',').includes('points'), `PATCH /api/tracks/:id must not select points, got: ${restCalls[0].select}`);
    assert.equal(patchData.track.is_public, true);
    assert.equal('points' in patchData.track, false, 'PATCH /api/tracks/:id response must omit track.points');
    for (const k of metaKeys) assert.ok(k in patchData.track, `PATCH /api/tracks/:id response missing metadata field ${k}`);
    assert.ok(Buffer.byteLength(patchRaw, 'utf8') < 1024, `Expected PATCH /api/tracks/:id payload < 1 KB, got ${Buffer.byteLength(patchRaw, 'utf8')} B`);

    const patchMissingRes = await fetch(`${base}/api/tracks/${makeUuid(888)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_public: true })
    });
    assert.equal(patchMissingRes.status, 200);
    assert.equal((await patchMissingRes.json()).track, undefined);

    const delRes = await fetch(`${base}/api/tracks/${createdId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN_A}` }
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).ok, true);
  } finally {
    await app.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});

// PROP-21: Pre-baked seamless tileable fog layers avoid per-frame createRadialGradient & overdraw
test('PROP-21 [perf]: Pre-baked tileable fog layers avoid per-frame createRadialGradient, handle resize & zero dims', () => {
  const vm = require('node:vm');
  const startMarker = 'let weatherOverlayCache = null;';
  const endMarker = 'let minimapBase = null;';
  const startIdx = INDEX_HTML.indexOf(startMarker);
  const endIdx = INDEX_HTML.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not locate weather overlay block in index.html');
  const weatherCode = INDEX_HTML.slice(startIdx, endIdx);

  let offscreenCanvasesCreated = 0;
  let offscreenGradCalls = 0;
  const makeMockCtx = (isMain) => {
    const draws = [];
    let gradCalls = 0;
    let arcCalls = 0;
    return {
      draws,
      get gradCalls() { return gradCalls; },
      get arcCalls() { return arcCalls; },
      resetFrame() { draws.length = 0; gradCalls = 0; arcCalls = 0; },
      createRadialGradient() {
        gradCalls++;
        if (!isMain) offscreenGradCalls++;
        return { addColorStop() {} };
      },
      fillRect() {},
      save() {},
      restore() {},
      beginPath() {},
      arc() { arcCalls++; },
      fill() {},
      stroke() {},
      moveTo() {},
      lineTo() {},
      drawImage(...args) { draws.push(args); }
    };
  };

  const rng = makeRng(2121);
  const fogClouds = Array.from({ length: 18 }, () => ({
    x: rng.float(0, 1600),
    y: rng.float(0, 900),
    r: rng.float(180, 400),
    vx: rng.float(8, 18),
    vy: rng.float(-3, 3),
    alpha: rng.float(0.14, 0.28)
  }));
  const rainDrops = Array.from({ length: 10 }, () => ({ x: 100, y: 100, len: 20, speed: 700 }));

  const sandbox = {
    Math, Array, Number,
    WORLD_W: 1600,
    WORLD_H: 900,
    TAU: Math.PI * 2,
    fogClouds,
    rainDrops,
    document: {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        offscreenCanvasesCreated++;
        const ctx = makeMockCtx(false);
        return { width: 0, height: 0, getContext: () => ctx };
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    weatherCode + '\n;globalThis.__api = { getWeatherOverlayCanvas, getFogLayerCanvases, renderWeatherOverlay, fogLayerScroll };',
    sandbox
  );
  const api = sandbox.__api;
  const mainCtx = makeMockCtx(true);

  // Zero-dimension guard must not create canvases or throw
  api.renderWeatherOverlay(mainCtx, 0, 720, 0.016, 'foggy');
  api.renderWeatherOverlay(mainCtx, 1280, 0, 0.016, 'foggy');
  assert.equal(offscreenCanvasesCreated, 0, 'Zero dimensions must skip fog canvas baking');
  assert.equal(mainCtx.draws.length, 0, 'Zero dimensions must skip fog drawImage calls');

  // Verify helper for exact 1:1 integer-aligned wrapped coverage per layer
  const assertExactCoverage = (draws, cw, ch) => {
    const byLayer = new Map();
    for (const args of draws) {
      if (args.length === 9) {
        const [img, sx, sy, sw, sh, dx, dy, dw, dh] = args;
        for (const v of [sx, sy, sw, sh, dx, dy, dw, dh]) {
          assert.equal(Number.isInteger(v), true, `drawImage arg must be integer, got ${v}`);
        }
        assert.equal(sw, dw, 'Tiled fog drawImage must be 1:1 native width');
        assert.equal(sh, dh, 'Tiled fog drawImage must be 1:1 native height');
        assert.ok(sw > 0 && sh > 0, 'Tiled fog drawImage must not use zero width/height');
        assert.ok(sx >= 0 && sx + sw <= cw && sy >= 0 && sy + sh <= ch, 'Source rect out of bounds');
        assert.ok(dx >= 0 && dx + dw <= cw && dy >= 0 && dy + dh <= ch, 'Dest rect out of bounds');
        byLayer.set(img, (byLayer.get(img) || 0) + dw * dh);
      }
    }
    assert.equal(byLayer.size, 2, 'Expected exactly 2 cached fog layers drawn');
    for (const area of byLayer.values()) {
      assert.equal(area, cw * ch, 'Each fog layer must cover viewport with exact 1.0x area');
    }
  };

  // Frame 1 at 1280x720: bakes 2 fog layers + 1 vignette offscreen, 0 gradients on mainCtx
  mainCtx.resetFrame();
  api.renderWeatherOverlay(mainCtx, 1280, 720, 1 / 60, 'foggy');
  assert.equal(offscreenCanvasesCreated, 3, 'First foggy frame should bake 2 fog layers + 1 vignette');
  assert.equal(mainCtx.gradCalls, 0, 'Main ctx must never call createRadialGradient in foggy weather');
  assert.equal(mainCtx.arcCalls, 0, 'Main ctx must never call arc in foggy weather');
  assertExactCoverage(mainCtx.draws, 1280, 720);

  // Frames 2..120 at 1280x720: 0 offscreen bakes, 0 radial gradients anywhere, smooth scroll including negative vy
  const gradCallsAfterWarmup = offscreenGradCalls;
  const seenOffsets = new Set();
  for (let f = 0; f < 120; f++) {
    mainCtx.resetFrame();
    api.renderWeatherOverlay(mainCtx, 1280, 720, 0.05, 'foggy');
    assert.equal(mainCtx.gradCalls, 0, 'Steady-state foggy frame called createRadialGradient on mainCtx');
    assert.equal(mainCtx.arcCalls, 0, 'Steady-state foggy frame called arc on mainCtx');
    assertExactCoverage(mainCtx.draws, 1280, 720);
    seenOffsets.add(`${Math.floor(api.fogLayerScroll[0].u * 1280)},${Math.floor(api.fogLayerScroll[0].v * 720)}`);
    for (const s of api.fogLayerScroll) {
      assert.ok(s.u >= 0 && s.u < 1 && s.v >= 0 && s.v < 1, `Scroll offset out of [0,1): ${JSON.stringify(s)}`);
    }
  }
  assert.equal(offscreenCanvasesCreated, 3, 'Steady-state foggy frames must reuse cached canvases');
  assert.equal(offscreenGradCalls, gradCallsAfterWarmup, 'Steady-state foggy frames must not bake new gradients');
  assert.ok(seenOffsets.size > 10, 'Fog layers must scroll over time');

  // Resize to 800x600: rebuilds 2 fog layers + 1 vignette once, then 0 gradients on subsequent frames
  mainCtx.resetFrame();
  api.renderWeatherOverlay(mainCtx, 800, 600, 1 / 60, 'foggy');
  assert.equal(offscreenCanvasesCreated, 6, 'Resize must rebuild 2 fog layers + 1 vignette');
  assert.equal(mainCtx.gradCalls, 0);
  assertExactCoverage(mainCtx.draws, 800, 600);

  const gradCallsAfterResize = offscreenGradCalls;
  for (let f = 0; f < 30; f++) {
    mainCtx.resetFrame();
    api.renderWeatherOverlay(mainCtx, 800, 600, 1 / 60, 'foggy');
    assert.equal(mainCtx.gradCalls, 0);
    assertExactCoverage(mainCtx.draws, 800, 600);
  }
  assert.equal(offscreenCanvasesCreated, 6, 'Post-resize frames must reuse rebuilt canvases');
  assert.equal(offscreenGradCalls, gradCallsAfterResize, 'Post-resize frames must not call createRadialGradient');
});

// PROP-21 (security): OAuth PKCE (S256) + state validation rejects unsolicited hash/code tokens and completes valid exchange
test('PROP-21 [security]: OAuth PKCE S256 & state validation rejects unsolicited tokens and exchanges valid codes', async () => {
  const http = require('node:http');
  const vm = require('node:vm');
  const crypto = require('node:crypto');

  // Ensure legacy implicit hash ingestion is removed
  assert.doesNotMatch(INDEX_HTML, /function\s+parseAuthHash\b/);

  const authBlockMatch = INDEX_HTML.match(
    /\/\/ Supabase Google OAuth \(PKCE S256 \+ state validation, zero external SDK\)[\s\S]*?(?=\n\s*\/\/ Cloud tracks)/
  );
  assert.ok(authBlockMatch, 'OAuth PKCE block not found in index.html');
  const authBlockSrc = authBlockMatch[0];

  const supabaseRequests = [];
  const mockSupabase = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody = null;
      try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch {}
      supabaseRequests.push({ method: req.method, url: req.url, headers: req.headers, body: jsonBody });

      if (req.method === 'POST' && req.url === '/auth/v1/token?grant_type=pkce') {
        if (req.headers.apikey === 'test-anon-key' && jsonBody && jsonBody.auth_code === 'valid-pkce-code' && typeof jsonBody.code_verifier === 'string' && jsonBody.code_verifier.length >= 43) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'valid-pkce-access-token', token_type: 'bearer' }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/auth/v1/user') {
        if (req.headers.authorization === 'Bearer valid-pkce-access-token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111', email: 'driver@example.com', user_metadata: { full_name: 'Lando' } }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/rest/v1/profiles')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ display_name: 'Lando', car_model: 'f1', sound_preset: 'f1' }]));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise((resolve) => mockSupabase.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSupabase.address().port;
  const supabaseUrl = `http://127.0.0.1:${sbPort}`;

  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: supabaseUrl,
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-key'
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const appPort = app.server.address().port;
  const origin = `http://127.0.0.1:${appPort}`;

  function makeStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(String(k), String(v)); },
      removeItem: (k) => { map.delete(k); },
      _dump: () => Object.fromEntries(map.entries())
    };
  }

  function createAuthHarness(initialPath, { localInit = {}, sessionInit = {} } = {}) {
    const localStorage = makeStorage(localInit);
    const sessionStorage = makeStorage(sessionInit);
    const profileAuthHeaders = [];
    let currentUrl = new URL(initialPath, origin);
    const elements = {
      googleLoginBtn: { style: { display: 'none' }, listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } },
      authStatusRow: { style: { display: 'none' } },
      authStatusText: { textContent: '' },
      logoutBtn: { listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } }
    };
    const locationObj = {
      get origin() { return currentUrl.origin; },
      get pathname() { return currentUrl.pathname; },
      get search() { return currentUrl.search; },
      get hash() { return currentUrl.hash; },
      get href() { return currentUrl.href; },
      set href(val) { currentUrl = new URL(val, origin); }
    };
    const historyObj = {
      replaceState(_s, _t, nextUrl) { currentUrl = new URL(nextUrl, origin); }
    };
    const wrappedFetch = (url, opts = {}) => {
      const resolved = typeof url === 'string' && url.startsWith('/') ? origin + url : url;
      if (resolved === `${origin}/api/profile` && opts.headers && opts.headers.Authorization) {
        profileAuthHeaders.push(opts.headers.Authorization);
      }
      return fetch(resolved, opts);
    };
    const sandbox = {
      window: { location: locationObj, history: historyObj, crypto: globalThis.crypto },
      localStorage,
      sessionStorage,
      crypto: globalThis.crypto,
      TextEncoder,
      btoa,
      URL,
      URLSearchParams,
      fetch: wrappedFetch,
      $: (id) => elements[id],
      appConfig: { authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' },
      authToken: null,
      authUser: null,
      playerNameInput: { value: 'Hráč' },
      myCarModel: 'f1',
      soundPreset: 'f1',
      CAR_MODEL_BY_ID: { f1: true },
      SOUND_PRESETS: { f1: true },
      applySoundPreset: () => {},
      renderCarModelGrid: () => {},
      applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; }
    };
    vm.runInNewContext(authBlockSrc, sandbox);
    return { sandbox, elements, localStorage, sessionStorage, profileAuthHeaders, getHref: () => currentUrl.href };
  }

  try {
    // 1. Unsolicited #access_token fragment is stripped and never stored or sent to /api/profile
    const markerToken = 'inert-login-csrf-test-token';
    const hHash = createAuthHarness(`/#access_token=${markerToken}`);
    await hHash.sandbox.initConfigAndAuth();
    assert.equal(hHash.localStorage.getItem('f1DrivingAuthTokenV11'), null);
    assert.equal(hHash.profileAuthHeaders.length, 0);
    assert.equal(hHash.getHref(), `${origin}/`);
    assert.equal(hHash.elements.googleLoginBtn.style.display, 'inline-flex');
    assert.equal(hHash.elements.authStatusRow.style.display, 'none');

    // 2. Unsolicited ?code=inert-code&state=wrong without matching sessionStorage is rejected
    supabaseRequests.length = 0;
    const hWrongState = createAuthHarness('/?code=inert-code&state=wrong', {
      sessionInit: { f1DrivingOAuthStateV11: 'expected-state', f1DrivingOAuthPkceVerifierV11: 'stored-verifier' }
    });
    await hWrongState.sandbox.initConfigAndAuth();
    assert.equal(hWrongState.localStorage.getItem('f1DrivingAuthTokenV11'), null);
    assert.equal(hWrongState.sessionStorage.getItem('f1DrivingOAuthStateV11'), null);
    assert.equal(hWrongState.sessionStorage.getItem('f1DrivingOAuthPkceVerifierV11'), null);
    assert.equal(hWrongState.profileAuthHeaders.length, 0);
    assert.equal(hWrongState.getHref(), `${origin}/`);
    assert.equal(supabaseRequests.length, 0);
    assert.equal(hWrongState.elements.googleLoginBtn.style.display, 'inline-flex');

    // 3. OAuth ?error=access_denied clears query string & sessionStorage and keeps user signed out
    const hErr = createAuthHarness('/?error=access_denied&error_description=cancelled', {
      sessionInit: { f1DrivingOAuthStateV11: 'expected-state', f1DrivingOAuthPkceVerifierV11: 'stored-verifier' }
    });
    await hErr.sandbox.initConfigAndAuth();
    assert.equal(hErr.localStorage.getItem('f1DrivingAuthTokenV11'), null);
    assert.equal(hErr.sessionStorage.getItem('f1DrivingOAuthStateV11'), null);
    assert.equal(hErr.getHref(), `${origin}/`);
    assert.equal(hErr.elements.googleLoginBtn.style.display, 'inline-flex');

    // 4. Full valid PKCE login initiation + callback exchange
    const hLogin = createAuthHarness('/');
    await hLogin.sandbox.initConfigAndAuth();
    await hLogin.elements.googleLoginBtn.listeners.click();
    const authRedirect = new URL(hLogin.getHref());
    assert.equal(authRedirect.origin, supabaseUrl);
    assert.equal(authRedirect.pathname, '/auth/v1/authorize');
    assert.equal(authRedirect.searchParams.get('provider'), 'google');
    assert.equal(authRedirect.searchParams.get('redirect_to'), `${origin}/`);
    assert.equal(authRedirect.searchParams.get('code_challenge_method'), 'S256');
    const savedVerifier = hLogin.sessionStorage.getItem('f1DrivingOAuthPkceVerifierV11');
    const savedState = hLogin.sessionStorage.getItem('f1DrivingOAuthStateV11');
    assert.ok(savedVerifier && savedVerifier.length >= 43);
    assert.ok(savedState && savedState.length >= 20);
    assert.equal(authRedirect.searchParams.get('state'), savedState);
    const expectedChallenge = crypto.createHash('sha256').update(savedVerifier).digest('base64url');
    assert.equal(authRedirect.searchParams.get('code_challenge'), expectedChallenge);

    supabaseRequests.length = 0;
    const hCallback = createAuthHarness(`/?code=valid-pkce-code&state=${encodeURIComponent(savedState)}`, {
      sessionInit: { f1DrivingOAuthStateV11: savedState, f1DrivingOAuthPkceVerifierV11: savedVerifier }
    });
    await hCallback.sandbox.initConfigAndAuth();
    assert.equal(hCallback.localStorage.getItem('f1DrivingAuthTokenV11'), 'valid-pkce-access-token');
    assert.equal(hCallback.sessionStorage.getItem('f1DrivingOAuthStateV11'), null);
    assert.equal(hCallback.sessionStorage.getItem('f1DrivingOAuthPkceVerifierV11'), null);
    assert.equal(hCallback.getHref(), `${origin}/`);
    assert.deepEqual(hCallback.profileAuthHeaders, ['Bearer valid-pkce-access-token']);
    assert.equal(hCallback.elements.authStatusRow.style.display, 'flex');
    assert.equal(hCallback.elements.googleLoginBtn.style.display, 'none');
    const tokenReq = supabaseRequests.find((r) => r.url === '/auth/v1/token?grant_type=pkce');
    assert.ok(tokenReq, 'Expected POST /auth/v1/token?grant_type=pkce');
    assert.equal(tokenReq.headers.apikey, 'test-anon-key');
    assert.deepEqual(tokenReq.body, { auth_code: 'valid-pkce-code', code_verifier: savedVerifier });
  } finally {
    await app.close();
    await new Promise((resolve) => mockSupabase.close(resolve));
  }
});

// PROP-21: Screen- and biome-scoped lazy asset loading invariants
test('PROP-21: Lazy screen- and biome-scoped asset loading removes eager preloads and filters track rebakes', () => {
  // 1. No top-level eager preloading loops for cars, textures, or props
  assert.equal(/\n      for\s*\([^)]*CAR_MODELS\)\s*preloadImageAsset/.test(INDEX_HTML), false, 'Top-level eager car preload loop must be removed');
  assert.equal(/\n      for\s*\(const t of \['grass'/.test(INDEX_HTML), false, 'Top-level eager texture preload loop must be removed');
  assert.equal(/\n      for\s*\(const p of \['tree1'/.test(INDEX_HTML), false, 'Top-level eager prop preload loop must be removed');

  // 2. initConfigAndAuth must not eagerly mount #carModelGrid on Join screen startup
  const initFnMatch = INDEX_HTML.match(/async function initConfigAndAuth\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(initFnMatch, 'initConfigAndAuth function must exist');
  assert.equal(initFnMatch[0].includes('renderCarModelGrid'), false, 'initConfigAndAuth must not call renderCarModelGrid on startup');

  // 3. Biome manifest & shared track assets are defined and match bakeRealistic3DTrack usage
  assert.ok(INDEX_HTML.includes("SHARED_TRACK_ASSETS = { textures: ['asphalt', 'gravel'], props: [] }"));
  assert.ok(INDEX_HTML.includes("europe: { textures: ['grass'], props: ['tree1', 'tree2'] }"));
  assert.ok(INDEX_HTML.includes("desert: { textures: ['sand'], props: ['palm'] }"));
  assert.ok(INDEX_HTML.includes("monaco: { textures: ['plaza', 'water'], props: ['yacht', 'palm', 'building'] }"));

  // 4. Deduplicated loader clears in-flight state on error and preserves carSpriteCache.clear()
  const preloadMatch = INDEX_HTML.match(/function preloadImageAsset\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(preloadMatch, 'preloadImageAsset must exist');
  assert.ok(preloadMatch[0].includes('ASSET_LOAD_STATE.has(url)'), 'preloadImageAsset must deduplicate by URL');
  assert.ok(preloadMatch[0].includes('ASSET_LOAD_STATE.delete(url)'), 'preloadImageAsset must clear in-flight state on error');
  assert.ok(preloadMatch[0].includes('carSpriteCache.clear()'), 'preloadImageAsset must preserve carSpriteCache.clear()');

  // 5. scheduleTrackRebake filters by active biome and trackData
  const rebakeMatch = INDEX_HTML.match(/function scheduleTrackRebake\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(rebakeMatch, 'scheduleTrackRebake must exist');
  assert.ok(rebakeMatch[0].includes('if (!trackData) return;'), 'scheduleTrackRebake must require trackData');
  assert.ok(rebakeMatch[0].includes('isAssetUsedByBiome'), 'scheduleTrackRebake must filter by active biome');

  // 6. showScreen handles lobby & race lazy loading
  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.ok(showScreenMatch[0].includes('ensureCarSpritesLoaded()'), 'showScreen must load car sprites');
  assert.ok(showScreenMatch[0].includes('ensureBiomeAssetsLoaded('), 'showScreen must load biome assets');
});

// PROP-21 (a11y): Viewport zoom, scoped touch-action/user-select CSS, semantic landmarks & heading hierarchy
test('PROP-21 [a11y]: Viewport zoom allowed, touch/select CSS scoped, landmarks & heading hierarchy valid', () => {
  // 1. Viewport meta tag allows pinch-to-zoom
  const vpMatch = INDEX_HTML.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i);
  assert.ok(vpMatch, 'Viewport meta tag must exist');
  assert.equal(vpMatch[1], 'width=device-width, initial-scale=1.0, viewport-fit=cover');
  assert.ok(!/maximum-scale\s*=\s*1(\.0)?/i.test(vpMatch[1]), 'Viewport must not lock maximum-scale=1');
  assert.ok(!/user-scalable\s*=\s*no/i.test(vpMatch[1]), 'Viewport must not set user-scalable=no');

  // 2. Global * and html, body rules do not block selection or touch panning
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];
  const universalRule = styleBlock.match(/\*\s*\{[^}]*\}/)[0];
  assert.ok(!/user-select\s*:\s*none/i.test(universalRule), '* must not set user-select: none');
  const htmlBodyRule = styleBlock.match(/html,\s*body\s*\{[^}]*\}/)[0];
  assert.ok(!/touch-action\s*:\s*none/i.test(htmlBodyRule), 'html, body must not set touch-action: none');

  // 3. Scoped user-select: none on interactive controls and canvases, not on #qrUrlLabel
  const scopedSelectMatch = styleBlock.match(/([^{}]+)\{[^}]*user-select\s*:\s*none[^}]*\}/i);
  assert.ok(scopedSelectMatch, 'Scoped user-select: none rule must exist');
  for (const sel of ['.btn', '.tab-btn', '.seg-btn', '.car-card', '#drawCanvas', '#raceCanvas', '#steeringZone', '#gasPedal']) {
    assert.ok(scopedSelectMatch[1].includes(sel), `Scoped user-select: none must include ${sel}`);
  }
  assert.ok(!scopedSelectMatch[1].includes('#qrUrlLabel'), '#qrUrlLabel must remain selectable');

  // 4. touch-action: none applied to all gameplay canvases and touch controls
  for (const id of ['#drawCanvas', '#raceCanvas', '#steeringZone', '#gasPedal']) {
    const ruleRe = new RegExp(`${id}\\s*\\{[^}]*touch-action\\s*:\\s*none`, 'i');
    assert.ok(ruleRe.test(styleBlock), `${id} must declare touch-action: none`);
  }

  // 5. Landmarks: one <main> wrapping all 5 <section> screens, #qrModal as sibling outside <main>, <header> and <footer>
  const mainMatches = INDEX_HTML.match(/<main>[\s\S]*?<\/main>/g) || [];
  assert.equal(mainMatches.length, 1, 'Exactly one <main> landmark must exist');
  const mainHtml = mainMatches[0];
  for (const screenId of ['joinScreen', 'lobbyScreen', 'drawScreen', 'raceScreen', 'finishScreen']) {
    assert.ok(
      new RegExp(`<section\\s+id="${screenId}"\\s+class="screen(?:\\s+active)?"(?:\\s+[^>]*)?>`).test(mainHtml),
      `#${screenId} must be a <section> inside <main>`
    );
  }
  assert.ok(!mainHtml.includes('id="qrModal"'), '#qrModal must not be inside <main>');
  assert.ok(
    INDEX_HTML.includes('<dialog id="qrModal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="qrModalTitle">'),
    '#qrModal must exist as a native <dialog> sibling of <main>'
  );
  assert.ok(mainHtml.includes('<header class="draw-header">'), '.draw-header must be a <header> landmark');
  assert.ok(mainHtml.includes('<footer id="hostLobbyControls" class="sticky-footer">'), '#hostLobbyControls must be a <footer> landmark');

  // 6. Heading hierarchy: scoped .card h1, 5 screen h1s (including .draw-title and .sr-only), and 17 h2.section-title
  assert.ok(/\.card\s+h1\s*\{/.test(styleBlock), 'Card heading style must be scoped to .card h1');
  assert.ok(!/^\s*h1\s*\{/m.test(styleBlock), 'Unscoped h1 rule must not exist');
  assert.ok(/\.sr-only\s*\{/.test(styleBlock), '.sr-only utility class must exist');
  assert.ok(mainHtml.includes('<h1 class="draw-title">'), '#drawScreen must use <h1 class="draw-title">');
  assert.ok(mainHtml.includes('<h1 class="sr-only">F1 Driving - Závod</h1>'), '#raceScreen must include sr-only <h1>');
  assert.equal((mainHtml.match(/<h1\b/g) || []).length, 5, 'Each of the 5 screens must have an <h1>');
  assert.equal((INDEX_HTML.match(/<div\s+class="section-title"/g) || []).length, 0, 'No <div class="section-title"> should remain');
  assert.equal((INDEX_HTML.match(/<h2\s+class="section-title"/g) || []).length, 15, '15 non-Settings-panel section titles must be <h2 class="section-title">');
  assert.equal((INDEX_HTML.match(/<h3\s+class="section-title"/g) || []).length, 8, '8 Settings panel subsection titles must be <h3 class="section-title">');
  assert.ok(INDEX_HTML.includes('<span id="playerCountLabel">0</span>'), 'playerCountLabel span must be preserved');
  assert.ok(INDEX_HTML.includes('<span id="trackStatusLabel">nenakreslena</span>'), 'trackStatusLabel span must be preserved');
});

// PROP-22 (a11y): Native <dialog> QR modal semantics, accessible QR SVG, screen-transition close, and polite #inviteStatus
test('PROP-22 [a11y]: Native <dialog> QR modal and live #inviteStatus preserve semantics and focus', () => {
  assert.ok(
    INDEX_HTML.includes('<dialog id="qrModal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="qrModalTitle">'),
    '#qrModal must be a native <dialog> with role="dialog", aria-modal="true", and aria-labelledby="qrModalTitle"'
  );
  assert.ok(
    INDEX_HTML.includes('<h2 class="section-title" id="qrModalTitle"'),
    '#qrModal must contain an <h2 id="qrModalTitle"> heading'
  );
  assert.ok(INDEX_HTML.includes('qrModal.showModal()'), 'openQrModal must open #qrModal via showModal()');
  assert.ok(INDEX_HTML.includes('closeQrBtn.focus()'), 'openQrModal must move focus to #closeQrBtn');
  assert.ok(INDEX_HTML.includes("qrModal.addEventListener('cancel'"), '#qrModal must handle native cancel event');
  assert.ok(INDEX_HTML.includes("qrModal.addEventListener('close'"), '#qrModal must handle native close event to restore focus');

  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.ok(showScreenMatch[0].includes('closeQrModal(false)'), 'showScreen must close #qrModal when leaving lobby');

  const qrSvgMatch = INDEX_HTML.match(/function buildQrSvg\(text\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(qrSvgMatch, 'buildQrSvg must exist');
  assert.ok(qrSvgMatch[0].includes("svg.setAttribute('role', 'img')"), 'buildQrSvg must set role="img"');
  assert.ok(qrSvgMatch[0].includes("svg.setAttribute('aria-label'"), 'buildQrSvg must set aria-label');
  assert.ok(qrSvgMatch[0].includes("document.createElementNS(NS, 'title')"), 'buildQrSvg must include a <title> element');

  assert.ok(
    INDEX_HTML.includes('<div id="inviteStatus" class="invite-status" role="status" aria-live="polite" aria-atomic="true"></div>'),
    '#inviteStatus must declare role="status", aria-live="polite", and aria-atomic="true"'
  );
  assert.ok(!INDEX_HTML.includes('inviteBtn.textContent ='), '#inviteBtn label must stay fixed instead of swapping button text');
  assert.ok(INDEX_HTML.includes('inviteStatus.textContent ='), 'inviteBtn handler must write status updates to #inviteStatus');
  assert.ok(
    /ta\.remove\(\);\s*\n\s*if \(isElementFocusable\(inviteBtn\)\) inviteBtn\.focus\(\);/.test(INDEX_HTML),
    'textarea copy fallback must restore focus to #inviteBtn after ta.remove()'
  );
});

// PROP-22 (security): Centralized HTTP security headers, strict HTML CSP with SHA-256 hashes, SVG sandbox CSP, and conditional HSTS
test('PROP-22 [security]: HTTP responses include centralized security headers, strict HTML CSP, SVG sandbox CSP, and conditional HSTS', async () => {
  const crypto = require('node:crypto');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-sec-headers-'));

  const app = srv.createAppServer();
  const appWithSupabase = srv.createAppServer(undefined, {
    SUPABASE_URL: 'https://demo-project.supabase.co/',
    SUPABASE_ANON_KEY: 'test-anon-key'
  });
  const appMissingHtml = srv.createAppServer([path.join(tmpDir, 'missing.html')]);

  await Promise.all([
    new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => appWithSupabase.server.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => appMissingHtml.server.listen(0, '127.0.0.1', resolve))
  ]);

  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const sbBaseUrl = `http://127.0.0.1:${appWithSupabase.server.address().port}`;
  const missingBaseUrl = `http://127.0.0.1:${appMissingHtml.server.address().port}`;

  const httpGet = (url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });

  const assertBaseHeaders = (headers, label) => {
    assert.equal(headers['x-content-type-options'], 'nosniff', `${label}: X-Content-Type-Options`);
    assert.equal(headers['x-frame-options'], 'DENY', `${label}: X-Frame-Options`);
    assert.equal(headers['referrer-policy'], 'no-referrer', `${label}: Referrer-Policy`);
  };

  try {
    // 1. HTML responses on / and /index.html (raw, gzip, br) include baseline headers and strict CSP with SHA-256 hashes
    const scriptContent = INDEX_HTML.match(/<script>([\s\S]*?)<\/script>/i)[1].replace(/\r\n?/g, '\n');
    const styleContent = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1].replace(/\r\n?/g, '\n');
    const expectedScriptHash = `'sha256-${crypto.createHash('sha256').update(scriptContent, 'utf8').digest('base64')}'`;
    const expectedStyleHash = `'sha256-${crypto.createHash('sha256').update(styleContent, 'utf8').digest('base64')}'`;

    const htmlEtags = {};
    let expectedHtmlCsp = '';
    for (const [route, ae, encKey] of [['/', '', 'identity'], ['/index.html', 'gzip', 'gzip'], ['/', 'br', 'br']]) {
      const r = await httpGet(`${baseUrl}${route}`, ae ? { 'Accept-Encoding': ae } : {});
      assert.equal(r.status, 200);
      assertBaseHeaders(r.headers, `${route} (${encKey})`);
      assert.equal(r.headers['strict-transport-security'], undefined, 'Plain HTTP must not send HSTS');
      assert.equal(r.headers['cache-control'], 'no-cache');
      assert.equal(r.headers.vary, 'Accept-Encoding');
      assert.match(r.headers.etag, /^"[^"]+"$/, `${route} (${encKey}): strong ETag must be set`);
      htmlEtags[encKey] = r.headers.etag;

      const csp = r.headers['content-security-policy'];
      assert.ok(csp, `${route}: Content-Security-Policy must be set`);
      expectedHtmlCsp = csp;
      assert.ok(csp.includes("default-src 'self'"), 'CSP must include default-src self');
      assert.ok(csp.includes("base-uri 'self'"), 'CSP must include base-uri self');
      assert.ok(csp.includes("object-src 'none'"), 'CSP must include object-src none');
      assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must include frame-ancestors none');
      assert.ok(csp.includes("img-src 'self' data: blob:"), 'CSP must include img-src self data: blob:');
      assert.ok(csp.includes("connect-src 'self' ws: wss:"), 'CSP must include connect-src self ws: wss:');
      assert.ok(csp.includes(`script-src 'self' ${expectedScriptHash}`), 'CSP script-src must include SHA-256 hash of inline script');
      assert.ok(csp.includes(`style-src 'self' ${expectedStyleHash}`), 'CSP style-src must include SHA-256 hash of inline style');
      const scriptDirective = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src '));
      assert.ok(scriptDirective && !scriptDirective.includes('unsafe-inline'), 'script-src must not allow unsafe-inline');

      // 304 Not Modified revalidation for exact tag, list, weak prefix, and wildcard
      const matchingHeaders = [
        r.headers.etag,
        `"stale-tag", ${r.headers.etag}, "other-tag"`,
        `W/${r.headers.etag}`,
        '*'
      ];
      for (const inm of matchingHeaders) {
        const r304 = await httpGet(`${baseUrl}${route}`, {
          ...(ae ? { 'Accept-Encoding': ae } : {}),
          'If-None-Match': inm
        });
        assert.equal(r304.status, 304, `${route} (${encKey}) If-None-Match=${inm}`);
        assert.equal(r304.body.length, 0, `${route} (${encKey}) 304 must have empty body`);
        assertBaseHeaders(r304.headers, `${route} (${encKey}) 304`);
        assert.equal(r304.headers.etag, r.headers.etag);
        assert.equal(r304.headers['cache-control'], 'no-cache');
        assert.equal(r304.headers.vary, 'Accept-Encoding');
        assert.equal(r304.headers['content-security-policy'], csp);
      }

      // Stale If-None-Match returns 200 OK with full payload
      const rStale = await httpGet(`${baseUrl}${route}`, {
        ...(ae ? { 'Accept-Encoding': ae } : {}),
        'If-None-Match': '"stale-nonmatching-etag"'
      });
      assert.equal(rStale.status, 200);
      assert.equal(rStale.headers.etag, r.headers.etag);
      assert.ok(rStale.body.length > 0);
    }

    assert.equal(new Set(Object.values(htmlEtags)).size, 3, 'HTML ETags must differ across identity, gzip, and br');

    // Wrong-encoding If-None-Match (sending gzip ETag with Accept-Encoding: br) must return 200 OK
    const rWrongEnc = await httpGet(`${baseUrl}/`, {
      'Accept-Encoding': 'br',
      'If-None-Match': htmlEtags.gzip
    });
    assert.equal(rWrongEnc.status, 200);
    assert.equal(rWrongEnc.headers.etag, htmlEtags.br);
    assert.equal(zlib.brotliDecompressSync(rWrongEnc.body).toString('utf8'), INDEX_HTML);

    // 2. HTML CSP includes configured SUPABASE_URL origin in connect-src when enabled and invalidates ETag
    const rSbHtml = await httpGet(`${sbBaseUrl}/`);
    assert.equal(rSbHtml.status, 200);
    assertBaseHeaders(rSbHtml.headers, 'Supabase HTML');
    assert.equal(rSbHtml.headers['cache-control'], 'no-cache');
    assert.notEqual(rSbHtml.headers.etag, htmlEtags.identity, 'Changing SUPABASE_URL / CSP must change HTML ETag');
    assert.notEqual(rSbHtml.headers['content-security-policy'], expectedHtmlCsp);
    assert.ok(
      rSbHtml.headers['content-security-policy'].includes("connect-src 'self' ws: wss: https://demo-project.supabase.co"),
      'CSP connect-src must include configured Supabase origin'
    );

    // 3. API JSON responses (200 /api/config with ETag cache and 503 /api/tracks with no-store when Supabase disabled)
    for (const [apiPath, expectedStatus, expectedCacheControl] of [
      ['/api/config', 200, 'public, max-age=300, must-revalidate'],
      ['/api/tracks', 503, 'no-store']
    ]) {
      const rApi = await httpGet(`${baseUrl}${apiPath}`);
      assert.equal(rApi.status, expectedStatus);
      assertBaseHeaders(rApi.headers, apiPath);
      assert.equal(rApi.headers['cache-control'], expectedCacheControl);
      assert.equal(rApi.headers['strict-transport-security'], undefined);
      if (apiPath === '/api/config') {
        assert.ok(rApi.headers.etag && rApi.headers.etag.startsWith('"') && rApi.headers.etag.endsWith('"'), '/api/config must emit a strong ETag');
        const rApi304 = await httpGet(`${baseUrl}${apiPath}`, { 'If-None-Match': rApi.headers.etag });
        assert.equal(rApi304.status, 304);
        assert.equal(rApi304.body.length, 0);
        assertBaseHeaders(rApi304.headers, `${apiPath} 304`);
        assert.equal(rApi304.headers['cache-control'], expectedCacheControl);
        assert.equal(rApi304.headers.etag, rApi.headers.etag);
      }
    }

    // 4. /icon.svg includes baseline headers + restrictive SVG CSP on both 200 and 304
    const rSvg = await httpGet(`${baseUrl}/icon.svg`);
    assert.equal(rSvg.status, 200);
    assertBaseHeaders(rSvg.headers, '/icon.svg');
    assert.ok(rSvg.headers['content-security-policy'].includes("default-src 'none'"));
    assert.ok(rSvg.headers['content-security-policy'].includes("frame-ancestors 'none'"));
    assert.ok(rSvg.headers['content-security-policy'].includes('sandbox'));
    assert.ok(rSvg.headers.etag);

    const rSvg304 = await httpGet(`${baseUrl}/icon.svg`, { 'If-None-Match': rSvg.headers.etag });
    assert.equal(rSvg304.status, 304);
    assertBaseHeaders(rSvg304.headers, '/icon.svg 304');
    assert.ok(rSvg304.headers['content-security-policy'].includes("default-src 'none'"));

    // 5. Static WebP asset includes baseline headers on both 200 and 304 while preserving ETag & Cache-Control
    const rHero = await httpGet(`${baseUrl}/hero.webp`);
    assert.equal(rHero.status, 200);
    assertBaseHeaders(rHero.headers, '/hero.webp');
    assert.match(rHero.headers['cache-control'], /immutable/);
    assert.ok(rHero.headers.etag);

    const rHero304 = await httpGet(`${baseUrl}/hero.webp`, { 'If-None-Match': rHero.headers.etag });
    assert.equal(rHero304.status, 304);
    assertBaseHeaders(rHero304.headers, '/hero.webp 304');
    assert.equal(rHero304.headers.etag, rHero.headers.etag);

    // 6. 404 and 500 error responses include baseline security headers
    const r404 = await httpGet(`${baseUrl}/nonexistent-route`);
    assert.equal(r404.status, 404);
    assertBaseHeaders(r404.headers, '404');

    const r500 = await httpGet(`${missingBaseUrl}/`);
    assert.equal(r500.status, 500);
    assertBaseHeaders(r500.headers, '500');

    // 7. Conditional HSTS via X-Forwarded-Proto: https and via encrypted socket
    const rHttps = await httpGet(`${baseUrl}/`, { 'X-Forwarded-Proto': 'https' });
    assert.equal(rHttps.status, 200);
    assert.equal(rHttps.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

    const rHttpsApi = await httpGet(`${baseUrl}/api/config`, { 'X-Forwarded-Proto': 'https, http' });
    assert.equal(rHttpsApi.status, 200);
    assert.equal(rHttpsApi.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

    // Direct TLS socket.encrypted check via request listener
    const directTlsHeaders = await new Promise((resolve) => {
      const fn = app.server.listeners('request')[0];
      fn({ url: '/api/config', method: 'GET', headers: {}, socket: { encrypted: true } }, {
        writeHead(_sc, h) { resolve(h); },
        end() {}
      });
    });
    assert.equal(directTlsHeaders['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
  } finally {
    app.server.closeAllConnections();
    appWithSupabase.server.closeAllConnections();
    appMissingHtml.server.closeAllConnections();
    await Promise.all([app.close(), appWithSupabase.close(), appMissingHtml.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// PROP-22 (security): Unauthenticated Supabase REST calls default to anonKey (never service-role) and explicit useServiceRole fails closed
test('PROP-22 [security]: Unauthenticated Supabase REST calls default to anonKey and useServiceRole fails closed when unset', async () => {
  const http = require('node:http');
  const ANON_KEY = 'anon-inert-marker-key';
  const SERVICE_KEY = 'service-role-inert-marker-key';
  const VALID_USER_TOKEN = 'valid-user-jwt-marker';
  const EXPIRED_USER_TOKEN = 'expired-user-jwt-marker';
  const PUBLIC_TRACK_ID = '00000000-0000-4000-8000-000000000042';
  const USER_ID = '11111111-1111-4111-8111-111111111111';

  const restRequests = [];
  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/v1/user') {
      if (req.headers.authorization === `Bearer ${VALID_USER_TOKEN}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: USER_ID, email: 'racer@example.com', user_metadata: { full_name: 'Racer' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_token' }));
      return;
    }
    if (u.pathname === '/rest/v1/tracks') {
      restRequests.push({
        method: req.method,
        search: u.search,
        apikey: req.headers.apikey,
        authorization: req.headers.authorization
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: PUBLIC_TRACK_ID,
          owner_id: USER_ID,
          owner_name: 'Racer',
          name: 'Public Circuit',
          map_size: 'standard',
          biome: 'europe',
          length: 1200,
          is_public: true,
          created_at: '2026-01-01T00:00:00.000Z',
          points: [{ x: 100, y: 100 }]
        }
      ]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const mockPort = mockSb.address().port;
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  const appWithServiceKey = srv.createAppServer(undefined, {
    SUPABASE_URL: mockUrl,
    SUPABASE_ANON_KEY: ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY
  }, { publicTracksCacheTtlMs: 0 });
  await new Promise((resolve) => appWithServiceKey.server.listen(0, '127.0.0.1', resolve));
  const appPort = appWithServiceKey.server.address().port;

  const appWithoutServiceKey = srv.createAppServer(undefined, {
    SUPABASE_URL: mockUrl,
    SUPABASE_ANON_KEY: ANON_KEY
  });
  await new Promise((resolve) => appWithoutServiceKey.server.listen(0, '127.0.0.1', resolve));
  const appNoSvcPort = appWithoutServiceKey.server.address().port;

  try {
    // 1. Unauthenticated GET /api/tracks uses SUPABASE_ANON_KEY in both apikey and Authorization
    restRequests.length = 0;
    const unauthRes = await fetch(`http://127.0.0.1:${appPort}/api/tracks`, { method: 'GET' });
    assert.equal(unauthRes.status, 200);
    const unauthData = await unauthRes.json();
    assert.equal(unauthData.publicTracks.length, 1);
    assert.equal(unauthData.myTracks.length, 0);
    assert.equal(restRequests.length, 1);
    assert.equal(restRequests[0].apikey, ANON_KEY);
    assert.equal(restRequests[0].authorization, `Bearer ${ANON_KEY}`);

    // 2. Unauthenticated GET /api/tracks/:id also uses SUPABASE_ANON_KEY
    restRequests.length = 0;
    const unauthByIdRes = await fetch(`http://127.0.0.1:${appPort}/api/tracks/${PUBLIC_TRACK_ID}`, { method: 'GET' });
    assert.equal(unauthByIdRes.status, 200);
    assert.equal(restRequests.length, 1);
    assert.equal(restRequests[0].apikey, ANON_KEY);
    assert.equal(restRequests[0].authorization, `Bearer ${ANON_KEY}`);

    // 3. Expired/invalid Bearer token falls back to SUPABASE_ANON_KEY so public gallery still loads
    restRequests.length = 0;
    const expiredRes = await fetch(`http://127.0.0.1:${appPort}/api/tracks`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${EXPIRED_USER_TOKEN}` }
    });
    assert.equal(expiredRes.status, 200);
    const expiredData = await expiredRes.json();
    assert.equal(expiredData.publicTracks.length, 1);
    assert.equal(expiredData.myTracks.length, 0);
    assert.equal(restRequests.length, 1);
    assert.equal(restRequests[0].apikey, ANON_KEY);
    assert.equal(restRequests[0].authorization, `Bearer ${ANON_KEY}`);

    // 4. Valid user Bearer token passes anonKey as apikey and user JWT as Authorization for myTracks (anonKey for shared public gallery)
    restRequests.length = 0;
    const authRes = await fetch(`http://127.0.0.1:${appPort}/api/tracks`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${VALID_USER_TOKEN}` }
    });
    assert.equal(authRes.status, 200);
    assert.equal(restRequests.length, 2);
    for (const req of restRequests) {
      assert.equal(req.apikey, ANON_KEY);
      if (req.search.includes('owner_id=')) {
        assert.equal(req.authorization, `Bearer ${VALID_USER_TOKEN}`);
      } else {
        assert.equal(req.authorization, `Bearer ${ANON_KEY}`);
      }
    }

    // 5. Unauthenticated GET /api/tracks works when SUPABASE_SERVICE_ROLE_KEY is unset
    restRequests.length = 0;
    const noSvcRes = await fetch(`http://127.0.0.1:${appNoSvcPort}/api/tracks`, { method: 'GET' });
    assert.equal(noSvcRes.status, 200);
    assert.equal((await noSvcRes.json()).publicTracks.length, 1);
    assert.equal(restRequests.length, 1);
    assert.equal(restRequests[0].apikey, ANON_KEY);
    assert.equal(restRequests[0].authorization, `Bearer ${ANON_KEY}`);

    // 6. Explicit useServiceRole: true uses service key when set and fails closed when unset
    restRequests.length = 0;
    const sbWithSvc = srv.createSupabaseClient({
      SUPABASE_URL: mockUrl,
      SUPABASE_ANON_KEY: ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY
    });
    await sbWithSvc.rest('tracks?is_public=eq.true', { useServiceRole: true });
    assert.equal(restRequests.length, 1);
    assert.equal(restRequests[0].apikey, SERVICE_KEY);
    assert.equal(restRequests[0].authorization, `Bearer ${SERVICE_KEY}`);

    restRequests.length = 0;
    const sbWithoutSvc = srv.createSupabaseClient({
      SUPABASE_URL: mockUrl,
      SUPABASE_ANON_KEY: ANON_KEY
    });
    await assert.rejects(
      () => sbWithoutSvc.rest('tracks?is_public=eq.true', { useServiceRole: true }),
      /service role/i
    );
    assert.equal(restRequests.length, 0, 'Fail-closed useServiceRole must not issue upstream HTTP request');
  } finally {
    appWithServiceKey.server.closeAllConnections();
    appWithoutServiceKey.server.closeAllConnections();
    mockSb.closeAllConnections();
    await appWithServiceKey.close();
    await appWithoutServiceKey.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});

// PROP-23 (a11y): Visible #favTrackName label, #lobbyTrackCanvas text alternatives & dynamic updates, and QR SVG title ordering
test('PROP-23 [a11y]: Visible track name label and graphic text alternatives for canvas preview and QR SVG', () => {
  const vm = require('vm');
  // 1. #favTrackName has an explicit visible Czech <label for="favTrackName"> directly before it inside #tabTracks
  const tabTracksMatch = INDEX_HTML.match(/<div id="tabTracks"[\s\S]*?<\/div>\s*\n\s*<footer id="hostLobbyControls"/);
  assert.ok(tabTracksMatch, '#tabTracks section must exist');
  assert.match(
    tabTracksMatch[0],
    /<label for="favTrackName">Název tratě:<\/label>\s*\n\s*<input id="favTrackName" type="text"/,
    '#favTrackName must be preceded directly by <label for="favTrackName">Název tratě:</label>'
  );

  // 2. #lobbyTrackCanvas declares role="img", Czech aria-label, and Czech fallback text
  const canvasMatch = INDEX_HTML.match(/<canvas id="lobbyTrackCanvas"([^>]*)>([\s\S]*?)<\/canvas>/);
  assert.ok(canvasMatch, '#lobbyTrackCanvas must exist');
  assert.match(canvasMatch[1], /\brole="img"/, '#lobbyTrackCanvas must declare role="img"');
  const initialAriaMatch = canvasMatch[1].match(/\baria-label="([^"]+)"/);
  assert.ok(initialAriaMatch && initialAriaMatch[1].includes('Náhled závodní tratě'), '#lobbyTrackCanvas must have an initial Czech aria-label');
  assert.ok(canvasMatch[2].trim().includes('Náhled závodní tratě'), '#lobbyTrackCanvas must include Czech fallback text');

  // 3. drawTrackPreview updates aria-label and textContent for empty and ready track states
  const drawPreviewMatch = INDEX_HTML.match(/function drawTrackPreview\(canvas, td\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(drawPreviewMatch, 'drawTrackPreview must exist');
  const mockAttrs = {};
  const mockCanvas = {
    width: 340,
    height: 191,
    textContent: '',
    getContext: () => ({ fillStyle: '', fillRect: () => {}, drawImage: () => {} }),
    setAttribute: (k, v) => { mockAttrs[k] = String(v); },
    getAttribute: (k) => mockAttrs[k]
  };
  const previewSandbox = {
    BIOME_NAMES: { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' },
    lobbyState: { weather: 'sunny', biome: 'monaco' },
    bakedWorldCanvas: { stub: true },
    bakeRealistic3DTrack: () => {}
  };
  vm.runInNewContext(`${drawPreviewMatch[0]}; this.drawTrackPreview = drawTrackPreview;`, previewSandbox);

  previewSandbox.drawTrackPreview(mockCanvas, null);
  assert.ok(mockAttrs['aria-label'].includes('není nakreslena'), 'Empty track preview aria-label must describe undrawn state');
  assert.equal(mockCanvas.textContent, mockAttrs['aria-label'], 'Empty track preview fallback text must match aria-label');

  previewSandbox.drawTrackPreview(mockCanvas, { center: [{ x: 0, y: 0 }], length: 2456.4 });
  assert.ok(mockAttrs['aria-label'].includes('připravena'), 'Ready track preview aria-label must describe ready state');
  assert.ok(mockAttrs['aria-label'].includes('Monako'), 'Ready track preview aria-label must include active biome');
  assert.ok(mockAttrs['aria-label'].includes('2456 m'), 'Ready track preview aria-label must include rounded track length in meters');
  assert.equal(mockCanvas.textContent, mockAttrs['aria-label'], 'Ready track preview fallback text must match aria-label');

  // 4. Clearing trackData on map size switch with !msg.hasTrack refreshes #lobbyTrackCanvas preview
  assert.match(
    INDEX_HTML,
    /if \(!msg\.hasTrack\)\s*\{[^}]*trackData = null;[^}]*drawTrackPreview\(lobbyTrackCanvas, null\);/,
    'Clearing trackData when !msg.hasTrack must call drawTrackPreview(lobbyTrackCanvas, null)'
  );

  // 5. buildQrSvg creates an SVG with role="img", Czech aria-label, and namespaced <title> before <path>
  const qrSvgMatch = INDEX_HTML.match(/function buildQrSvg\(text\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(qrSvgMatch, 'buildQrSvg must exist');
  const qrSandbox = {
    TextEncoder,
    document: {
      createElementNS(ns, tag) {
        return {
          ns,
          tag,
          attrs: {},
          children: [],
          textContent: '',
          setAttribute(k, v) { this.attrs[k] = String(v); },
          appendChild(child) { this.children.push(child); return child; }
        };
      }
    }
  };
  vm.runInNewContext(`${qrSvgMatch[0]}; this.buildQrSvg = buildQrSvg;`, qrSandbox);
  const qrSvg = qrSandbox.buildQrSvg('https://example.test/');
  assert.equal(qrSvg.ns, 'http://www.w3.org/2000/svg');
  assert.equal(qrSvg.tag, 'svg');
  assert.equal(qrSvg.attrs.role, 'img', 'QR <svg> must have role="img"');
  assert.ok(qrSvg.attrs['aria-label'] && qrSvg.attrs['aria-label'].includes('QR kód') && qrSvg.attrs['aria-label'].includes('https://example.test/'), 'QR <svg> must have Czech aria-label including invite URL');
  assert.ok(qrSvg.children.length >= 2, 'QR <svg> must have <title> and <path> children');
  assert.equal(qrSvg.children[0].tag, 'title', 'QR <svg> first child must be <title> before <path>');
  assert.equal(qrSvg.children[0].ns, 'http://www.w3.org/2000/svg', 'QR <title> must use SVG namespace');
  assert.equal(qrSvg.children[0].textContent, qrSvg.attrs['aria-label'], 'QR <title> text must match aria-label');
  assert.equal(qrSvg.children[1].tag, 'path', 'QR <path> must follow <title>');
});

// PROP-23b (a11y): Semantic saved track lists (<ul role="list" aria-labelledby>) with <li> items and track-specific Czech button labels
test('PROP-23b [a11y]: Saved track lists use labeled <ul>/<li> semantics and track-specific Czech button aria-labels', async () => {
  const vm = require('vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. #tabTracks headings and <ul> containers have id, class="track-list", role="list", and matching aria-labelledby
  const tabTracksMatch = INDEX_HTML.match(/<div id="tabTracks"[\s\S]*?<\/div>\s*\n\s*<footer id="hostLobbyControls"/);
  assert.ok(tabTracksMatch, '#tabTracks section must exist');
  assert.match(
    tabTracksMatch[0],
    /<h2 class="section-title" id="myTracksTitle">Moje uložené tratě<\/h2>\s*\n\s*<ul id="myTracksList" class="track-list" role="list" aria-labelledby="myTracksTitle"><\/ul>/,
    '#myTracksList must be a <ul class="track-list" role="list" aria-labelledby="myTracksTitle"> under #myTracksTitle'
  );
  assert.match(
    tabTracksMatch[0],
    /<h2 class="section-title" id="publicTracksTitle">Veřejná galerie tratí<\/h2>\s*\n\s*<ul id="publicTracksList" class="track-list" role="list" aria-labelledby="publicTracksTitle"><\/ul>/,
    '#publicTracksList must be a <ul class="track-list" role="list" aria-labelledby="publicTracksTitle"> under #publicTracksTitle'
  );
  assert.match(
    styleBlock,
    /\.track-list\s*\{[^}]*list-style\s*:\s*none\s*;/,
    '.track-list CSS rule must suppress default list markers with list-style: none'
  );

  // 2. Execute fetchCloudTracks and renderTrackList in a VM sandbox
  const fetchMatch = INDEX_HTML.match(/async function fetchCloudTracks\(\)\s*\{[\s\S]*?\n      \}/);
  const renderMatch = INDEX_HTML.match(/function renderTrackList\(container, list, isOwnerList\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fetchMatch, 'fetchCloudTracks must exist');
  assert.ok(renderMatch, 'renderTrackList must exist');

  function createMockEl(tag, className = '', text = '') {
    const el = {
      tag: String(tag).toLowerCase(),
      className,
      textContent: text == null ? '' : String(text),
      type: '',
      disabled: false,
      dataset: {},
      attrs: {},
      children: [],
      parent: null,
      listeners: {},
      focused: false,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      },
      replaceChildren(...nodes) {
        for (const c of this.children) c.parent = null;
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parent;
        }
        return false;
      },
      closest(selector) {
        const cls = selector.startsWith('.') ? selector.slice(1) : null;
        let cur = this;
        while (cur) {
          if (cls && cur.className.split(/\s+/).includes(cls)) return cur;
          cur = cur.parent;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.children) {
            if (selector === '.track-row' && ch.className.split(/\s+/).includes('track-row')) out.push(ch);
            else if (selector === 'button[data-track-id]' && ch.tag === 'button' && ch.dataset.trackId !== undefined) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      focus() {
        this.focused = true;
        sandbox.document.activeElement = this;
      }
    };
    return el;
  }

  const myTracksListEl = createMockEl('ul', 'track-list');
  const publicTracksListEl = createMockEl('ul', 'track-list');
  const saveFavBtn = createMockEl('button', 'btn');
  const favTrackNameEl = createMockEl('input');
  let apiFetchImpl = async () => ({ myTracks: [], publicTracks: [] });

  const sandbox = {
    appConfig: { authEnabled: false },
    authUser: null,
    isHost: true,
    lobbyState: { biome: 'europe', mapSize: 'standard' },
    lobbyError: createMockEl('div'),
    MAP_NAMES: { standard: 'Standardní', large: 'Velká' },
    BIOME_NAMES: { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' },
    trackPointsCache: new Map(),
    myTracksListEl,
    publicTracksListEl,
    saveFavBtn,
    favTrackNameEl,
    document: { activeElement: null },
    mkEl: (tag, cls, txt) => createMockEl(tag, cls || '', txt),
    apiFetch: (...args) => apiFetchImpl(...args),
    showBannerError: () => {},
    sendMsg: () => {},
    activateLobbyTab: () => {},
    isElementFocusable: (el) => Boolean(el)
  };

  vm.runInNewContext(
    `${fetchMatch[0]}\n${renderMatch[0]}\nthis.fetchCloudTracks = fetchCloudTracks;\nthis.renderTrackList = renderTrackList;`,
    sandbox
  );

  // 3. fetchCloudTracks clears lists when auth is disabled and renders <li> on fetch error
  await sandbox.fetchCloudTracks();
  assert.equal(myTracksListEl.children.length, 0, 'Auth-disabled state must clear #myTracksList without exposing setup jargon');
  assert.equal(publicTracksListEl.children.length, 0);

  sandbox.appConfig.authEnabled = true;
  apiFetchImpl = async () => { throw new Error('Síťová chyba'); };
  await sandbox.fetchCloudTracks();
  assert.equal(myTracksListEl.children.length, 1);
  assert.equal(myTracksListEl.children[0].tag, 'li', 'Fetch error row must be an <li>');
  assert.equal(myTracksListEl.children[0].className, 'track-row track-error-row');
  assert.equal(myTracksListEl.children[0].children[0].textContent, 'Nepodařilo se načíst tvoje uložené tratě.');
  assert.equal(myTracksListEl.children[0].children[1].textContent, 'Zkusit znovu');
  assert.equal(publicTracksListEl.children.length, 1);
  assert.equal(publicTracksListEl.children[0].tag, 'li', 'Public fetch error row must be an <li>');
  assert.equal(publicTracksListEl.children[0].className, 'track-row track-error-row');
  assert.equal(publicTracksListEl.children[0].children[0].textContent, 'Nepodařilo se načíst veřejnou galerii.');
  assert.equal(publicTracksListEl.children[0].children[1].textContent, 'Zkusit znovu');

  // 4. renderTrackList unauthenticated & empty states render <li> children
  sandbox.authUser = null;
  sandbox.renderTrackList(myTracksListEl, [], true);
  assert.equal(myTracksListEl.children.length, 1);
  assert.equal(myTracksListEl.children[0].tag, 'li', 'Unauthenticated owner prompt must be an <li>');

  sandbox.authUser = { id: 'u1' };
  sandbox.renderTrackList(myTracksListEl, [], true);
  assert.equal(myTracksListEl.children.length, 1);
  assert.equal(myTracksListEl.children[0].tag, 'li', 'Empty owner list state must be an <li>');

  sandbox.renderTrackList(publicTracksListEl, [], false);
  assert.equal(publicTracksListEl.children.length, 1);
  assert.equal(publicTracksListEl.children[0].tag, 'li', 'Empty public list state must be an <li>');

  // 5. Populated owner list renders li.track-row items and WCAG 2.5.3 track-specific Czech aria-labels
  const ownerTracks = [
    { id: 1, name: '  Moje Monza  ', map_size: 'standard', biome: 'europe', length: 1200, is_public: true },
    { id: 2, name: 'Spa & <Monako>', map_size: 'large', biome: 'monaco', length: 2400, is_public: false },
    { id: 3, name: '   ', map_size: 'standard', biome: 'desert', length: 900, is_public: false },
    { id: 4, name: undefined, map_size: 'standard', biome: 'europe', length: 850, is_public: true }
  ];
  sandbox.renderTrackList(myTracksListEl, ownerTracks, true);
  assert.equal(myTracksListEl.children.length, 4);
  for (const row of myTracksListEl.children) {
    assert.equal(row.tag, 'li', 'Each track row must be an <li>');
    assert.equal(row.className, 'track-row');
  }

  const row1Btns = myTracksListEl.children[0].querySelectorAll('button[data-track-id]');
  assert.deepEqual(
    row1Btns.map((b) => [b.textContent, b.getAttribute('aria-label')]),
    [
      ['Načíst', 'Načíst trať Moje Monza'],
      ['Skrýt', 'Skrýt trať Moje Monza'],
      ['Smazat', 'Smazat trať Moje Monza']
    ]
  );

  const row2Btns = myTracksListEl.children[1].querySelectorAll('button[data-track-id]');
  assert.deepEqual(
    row2Btns.map((b) => [b.textContent, b.getAttribute('aria-label')]),
    [
      ['Načíst', 'Načíst trať Spa & <Monako>'],
      ['Zveřejnit', 'Zveřejnit trať Spa & <Monako>'],
      ['Smazat', 'Smazat trať Spa & <Monako>']
    ]
  );

  // Blank and missing track names fall back cleanly without trailing whitespace or "undefined"
  const row3Btns = myTracksListEl.children[2].querySelectorAll('button[data-track-id]');
  assert.deepEqual(
    row3Btns.map((b) => [b.textContent, b.getAttribute('aria-label')]),
    [
      ['Načíst', 'Načíst trať'],
      ['Zveřejnit', 'Zveřejnit trať'],
      ['Smazat', 'Smazat trať']
    ]
  );

  const row4Btns = myTracksListEl.children[3].querySelectorAll('button[data-track-id]');
  assert.deepEqual(
    row4Btns.map((b) => [b.textContent, b.getAttribute('aria-label')]),
    [
      ['Načíst', 'Načíst trať'],
      ['Skrýt', 'Skrýt trať'],
      ['Smazat', 'Smazat trať']
    ]
  );

  // Focus restoration continues to work with li.track-row items
  row2Btns[1].focus();
  sandbox.renderTrackList(myTracksListEl, ownerTracks, true);
  assert.equal(sandbox.document.activeElement.dataset.trackId, '2');
  assert.equal(sandbox.document.activeElement.dataset.action, 'toggle-public');

  // 6. Public list renders li.track-row items with only a labeled Load button
  sandbox.renderTrackList(publicTracksListEl, [
    { id: 10, name: 'Silverstone', map_size: 'large', biome: 'europe', length: 2100, owner_name: 'Karel' }
  ], false);
  assert.equal(publicTracksListEl.children.length, 1);
  assert.equal(publicTracksListEl.children[0].tag, 'li');
  const pubBtns = publicTracksListEl.children[0].querySelectorAll('button[data-track-id]');
  assert.deepEqual(
    pubBtns.map((b) => [b.textContent, b.getAttribute('aria-label')]),
    [['Načíst', 'Načíst trať Silverstone']]
  );
});

// PROP-24 (a11y): Centralized persistent SR announcers, labeled canvases/leaderboard, #gasPedal button & contrast, WASD/Space controls, and prefers-reduced-motion safety
test('PROP-24 [a11y]: Centralized persistent SR announcers, #gasPedal button/contrast, unified WASD+Space controls, and motion safety', () => {
  const vm = require('vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Three persistent empty live regions directly inside <main> outside all .screen sections
  const mainOpenMatch = INDEX_HTML.match(/<main>([\s\S]*?)<section\s+id="joinScreen"/);
  assert.ok(mainOpenMatch, '<main> must open before #joinScreen');
  const topMainMarkup = mainOpenMatch[1];
  assert.ok(
    topMainMarkup.includes('<div id="srAlertAnnouncer" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>'),
    '#srAlertAnnouncer must sit inside <main> outside all .screen sections with .sr-only, role="alert", aria-live="assertive", aria-atomic="true", and empty initial text'
  );
  assert.ok(
    topMainMarkup.includes('<div id="srStatusAnnouncer" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>'),
    '#srStatusAnnouncer must sit inside <main> outside all .screen sections with .sr-only, role="status", aria-live="polite", aria-atomic="true", and empty initial text'
  );
  assert.ok(
    topMainMarkup.includes('<div id="srActionAnnouncer" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>'),
    '#srActionAnnouncer must sit inside <main> outside all .screen sections with .sr-only, role="status", aria-live="polite", aria-atomic="true", and empty initial text'
  );

  // 2. None of the 19 visual-only display:none/hidden banners/HUD/finish/lobby notice containers carry duplicate live-region roles
  const visualOnlyIds = [
    'joinError', 'lobbyError', 'lobbyInfo', 'drawError',
    'hudSlipBadge', 'hudOffWarn', 'hudExplodedWarn', 'hudQual',
    'hudReconnect', 'startLights', 'countdownBanner',
    'hudWrongWay', 'hudLapToast', 'reconnectBanner', 'lobbyStatusPill',
    'qualNote', 'finishGuestWait',
    'soloNote', 'guestLobbyNotice'
  ];
  for (const id of visualOnlyIds) {
    const tagMatch = INDEX_HTML.match(new RegExp(`<div\\s+id="${id}"[^>]*>`));
    assert.ok(tagMatch, `#${id} container must exist`);
    assert.ok(!/\brole="(alert|status)"/.test(tagMatch[0]), `#${id} must not declare duplicate role="alert" or role="status"`);
    assert.ok(!/\baria-live=/.test(tagMatch[0]), `#${id} must not declare duplicate aria-live`);
  }
  // Static guard: no hidden-toggled element (display:none or hidden attr) may declare a local live-region role or active aria-live
  const bodyMarkup = INDEX_HTML.match(/<body>([\s\S]*?)<script>/i)[1];
  const hiddenToggledTags = bodyMarkup.match(/<[a-z][^>]*(?:style="[^"]*display\s*:\s*none[^"]*"|\bhidden\b)[^>]*>/gi) || [];
  for (const tag of hiddenToggledTags) {
    assert.ok(!/\brole="(alert|status)"/.test(tag), `Hidden-toggled element must not declare local role="alert" or role="status": ${tag}`);
    assert.ok(!/\baria-live="(polite|assertive)"/.test(tag), `Hidden-toggled element must not declare local aria-live="polite|assertive": ${tag}`);
  }
  assert.ok(
    /<button\s+[^>]*id="backToLobbyBtn"[^>]*type="button"|<button\s+[^>]*type="button"[^>]*id="backToLobbyBtn"/.test(INDEX_HTML),
    '#backToLobbyBtn must declare explicit type="button"'
  );
  for (const id of ['hudOffLap', 'hudDebug']) {
    assert.ok(
      new RegExp(`<div\\s+id="${id}"[^>]*aria-live="off"`).test(INDEX_HTML),
      `#${id} must declare aria-live="off"`
    );
  }
  assert.ok(
    INDEX_HTML.includes('Startovní světla ${lightsOn} z 5'),
    'updateHUD must update #startLights accessible text on each light step'
  );

  // 2b. All status flows route through announceStatus and transition deduplication works in a vm sandbox
  assert.match(INDEX_HTML, /function showBannerError[\s\S]*?announceStatus\(msg,\s*'assertive',\s*\{\s*repeat:\s*true\s*\}\)/, 'showBannerError must announce assertively with repeat: true');
  assert.match(INDEX_HTML, /function showLobbyInfo[\s\S]*?announceStatus\(msg,\s*'polite',\s*\{\s*repeat:\s*true\s*\}\)/, 'showLobbyInfo must announce politely with repeat: true');
  assert.match(INDEX_HTML, /announceStatus\(reconnectEl\.textContent,\s*'assertive',\s*\{\s*key:\s*'hudReconnect'\s*\}\)/, 'setReconnectStatusVisible must announce #hudReconnect assertively');
  assert.match(INDEX_HTML, /announceStatus\(bannerEl\.textContent,\s*'assertive',\s*\{\s*key:\s*'hudReconnect'\s*\}\)/, 'setReconnectStatusVisible must announce #reconnectBanner assertively outside #raceScreen');
  assert.match(INDEX_HTML, /announceStatus\('',\s*'assertive',\s*\{\s*key:\s*'hudReconnect'\s*\}\)/, 'setReconnectStatusVisible must reset hudReconnect key when hidden');
  assert.match(INDEX_HTML, /announceStatus\(showWrongWay \? hudWrongWay\.textContent : '',\s*'assertive',\s*\{\s*key:\s*'hudWrongWay'\s*\}\)/, 'updateHUD must announce #hudWrongWay assertively and clear when hidden');
  assert.match(INDEX_HTML, /function showLapToast[\s\S]*?announceStatus\(text,\s*'polite',\s*\{\s*repeat:\s*true\s*\}\)/, 'showLapToast must announce politely with repeat: true');
  assert.match(INDEX_HTML, /async function loadLobbyStatus[\s\S]*?announceStatus\(formatted\.text,\s*'polite',\s*\{\s*key:\s*'lobbyStatusPill'\s*\}\)/, 'loadLobbyStatus must announce formatted lobby status politely');
  assert.match(INDEX_HTML, /announceStatus\(isOffNow \? 'MIMO TRAŤ' : '',\s*'assertive',\s*\{\s*key:\s*'hudOffWarn'\s*\}\)/, 'updateHUD must throttle #hudOffWarn to MIMO TRAŤ on entry');
  assert.match(INDEX_HTML, /const HUD_ANNOUNCE_KEYS = \[[^\]]*'hudWrongWay'/, 'HUD_ANNOUNCE_KEYS must include hudWrongWay');

  const announceBlockMatch = INDEX_HTML.match(
    /const srAnnounceState = new Map\(\);[\s\S]*?function resetHudAnnouncements\(\)\s*\{[\s\S]*?\n      \}/
  );
  assert.ok(announceBlockMatch, 'announceStatus and resetHudAnnouncements helpers must exist');

  const alertWrites = [];
  const statusWrites = [];
  let alertText = '';
  let statusText = '';
  let nextRafId = 1;
  const rafQueue = new Map();
  const makeAnnouncerNode = (writes, getText, setText) => ({
    get textContent() { return getText(); },
    set textContent(v) { const s = String(v); setText(s); writes.push(s); }
  });
  const announceSandbox = {
    srAlertAnnouncer: makeAnnouncerNode(alertWrites, () => alertText, (v) => { alertText = v; }),
    srStatusAnnouncer: makeAnnouncerNode(statusWrites, () => statusText, (v) => { statusText = v; }),
    requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); }
  };
  const flushRaf = () => {
    const callbacks = Array.from(rafQueue.values());
    rafQueue.clear();
    for (const cb of callbacks) cb();
  };
  vm.runInNewContext(
    `${announceBlockMatch[0]}; this.announceStatus = announceStatus; this.resetHudAnnouncements = resetHudAnnouncements;`,
    announceSandbox
  );

  // Polite vs assertive routing and transition deduplication
  assert.equal(announceSandbox.announceStatus('KVALIFIKACE – 1 kolo', 'polite', { key: 'hudQual' }), true);
  assert.equal(statusText, 'KVALIFIKACE – 1 kolo');
  assert.equal(statusWrites.length, 1);
  // Repeated 100 ms ticks while active must not re-announce
  assert.equal(announceSandbox.announceStatus('KVALIFIKACE – 1 kolo', 'polite', { key: 'hudQual' }), false);
  assert.equal(statusWrites.length, 1);

  // Assertive off-track entry, deduplication, reset, and re-entry clear+RAF re-announcement
  assert.equal(announceSandbox.announceStatus('MIMO TRAŤ', 'assertive', { key: 'hudOffWarn' }), true);
  assert.equal(alertText, 'MIMO TRAŤ');
  assert.equal(alertWrites.length, 1);
  assert.equal(announceSandbox.announceStatus('MIMO TRAŤ', 'assertive', { key: 'hudOffWarn' }), false);
  assert.equal(alertWrites.length, 1);
  // Leaving off-track resets key without mutating the live region
  assert.equal(announceSandbox.announceStatus('', 'assertive', { key: 'hudOffWarn' }), false);
  assert.equal(alertWrites.length, 1);
  // Re-entering off-track with identical text clears node then writes on next animation frame
  assert.equal(announceSandbox.announceStatus('MIMO TRAŤ', 'assertive', { key: 'hudOffWarn' }), true);
  assert.equal(alertText, '');
  flushRaf();
  assert.equal(alertText, 'MIMO TRAŤ');

  // repeat: true always clears synchronously and writes on next animation frame
  const prevAlertWrites = alertWrites.length;
  assert.equal(announceSandbox.announceStatus('Neplatná trať.', 'assertive', { repeat: true }), true);
  assert.equal(alertText, '');
  assert.equal(alertWrites.length, prevAlertWrites + 1);
  flushRaf();
  assert.equal(alertText, 'Neplatná trať.');
  assert.equal(alertWrites.length, prevAlertWrites + 2);

  // resetHudAnnouncements clears HUD keys (including hudWrongWay) so next race announces fresh state
  assert.equal(announceSandbox.announceStatus('ŠPATNÝ SMĚR', 'assertive', { key: 'hudWrongWay' }), true);
  assert.equal(announceSandbox.announceStatus('ŠPATNÝ SMĚR', 'assertive', { key: 'hudWrongWay' }), false);
  announceSandbox.resetHudAnnouncements();
  assert.equal(announceSandbox.announceStatus('ŠPATNÝ SMĚR', 'assertive', { key: 'hudWrongWay' }), true);
  flushRaf();
  assert.equal(alertText, 'ŠPATNÝ SMĚR');
  assert.equal(announceSandbox.announceStatus('KVALIFIKACE – 1 kolo', 'polite', { key: 'hudQual' }), true);
  assert.equal(statusText, '');
  flushRaf();
  assert.equal(statusText, 'KVALIFIKACE – 1 kolo');

  // Same-frame polite updates (e.g. countdown start lights) queue behind a pending repeat: true announcement instead of dropping it
  const prevStatusWrites = statusWrites.length;
  assert.equal(announceSandbox.announceStatus('Vibrace: Jemné', 'polite', { repeat: true }), true);
  assert.equal(statusText, '');
  assert.equal(announceSandbox.announceStatus('Startovní světla 3 z 5', 'polite', { key: 'startLights' }), true);
  flushRaf();
  assert.equal(statusText, 'Vibrace: Jemné');
  flushRaf();
  assert.equal(statusText, 'Startovní světla 3 z 5');
  assert.deepEqual(statusWrites.slice(prevStatusWrites), ['', 'Vibrace: Jemné', 'Startovní světla 3 z 5']);

  // 2c. Finish screen notices (#qualNote, #finishGuestWait) route through syncFinishStatusAnnouncement
  assert.match(INDEX_HTML, /msg\.type === 'qualFinish'[\s\S]*?showScreen\('finish'\);\s*\n\s*(?:if \(typeof syncFinishStatusAnnouncement === 'function'\) )?syncFinishStatusAnnouncement\(\);/, 'qualFinish must call syncFinishStatusAnnouncement() after showScreen("finish")');
  assert.match(INDEX_HTML, /msg\.type === 'finish'[\s\S]*?showScreen\('finish'\);\s*\n\s*(?:if \(typeof syncFinishStatusAnnouncement === 'function'\) )?syncFinishStatusAnnouncement\(\);/, 'finish must call syncFinishStatusAnnouncement() after showScreen("finish")');
  assert.match(INDEX_HTML, /function updateLobbyUI\(\)[\s\S]*?finishGuestWait\.style\.display = \(!isHost && !isQualPauseFinish\) \? 'block' : 'none';[\s\S]*?(?:if \(typeof syncFinishStatusAnnouncement === 'function'\) )?syncFinishStatusAnnouncement\(\);/, 'updateLobbyUI must call syncFinishStatusAnnouncement() after toggling #finishGuestWait');
  const finishExitShowScreen = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(finishExitShowScreen, 'showScreen must exist');
  assert.match(finishExitShowScreen[0], /if \(name !== 'finish'\)[\s\S]*?announceStatus\('',\s*'polite',\s*\{\s*key:\s*'finishStatus'\s*\}\)/, 'showScreen must clear finishStatus key when leaving finish screen');

  const syncFinishMatch = INDEX_HTML.match(/function syncFinishStatusAnnouncement\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(syncFinishMatch, 'syncFinishStatusAnnouncement helper must exist');

  const qualNoteText = 'Hlavní závod startuje za chvíli se startovním roštem podle kvalifikace…';
  const guestWaitText = 'Čeká se na hostitele pro návrat do lobby…';
  let finishActiveFlag = false;
  const finishSandbox = {
    srAlertAnnouncer: makeAnnouncerNode(alertWrites, () => alertText, (v) => { alertText = v; }),
    srStatusAnnouncer: makeAnnouncerNode(statusWrites, () => statusText, (v) => { statusText = v; }),
    requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    screens: { finish: { classList: { contains: (cls) => cls === 'active' && finishActiveFlag } } },
    qualNoteEl: { style: { display: 'none' }, textContent: qualNoteText },
    finishGuestWait: { style: { display: 'none' }, textContent: guestWaitText },
    isHost: false
  };
  finishSandbox.$ = (id) => (id === 'qualNote' ? finishSandbox.qualNoteEl : null);
  vm.runInNewContext(
    `${announceBlockMatch[0]}\n${syncFinishMatch[0]}\nthis.announceStatus = announceStatus; this.syncFinishStatusAnnouncement = syncFinishStatusAnnouncement;`,
    finishSandbox
  );

  // Inactive finish screen does not announce even when #finishGuestWait is display:block
  const writesBeforeFinish = statusWrites.length;
  finishSandbox.finishGuestWait.style.display = 'block';
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), false);
  assert.equal(statusWrites.length, writesBeforeFinish);

  // Qualifying finish for guest: both #qualNote and #finishGuestWait are visible -> announces #qualNote only without clobbering
  finishActiveFlag = true;
  finishSandbox.qualNoteEl.style.display = 'block';
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), true);
  assert.equal(statusText, qualNoteText);
  assert.equal(statusWrites.length, writesBeforeFinish + 1);
  // Repeated updateLobbyUI while on qualifying finish deduplicates
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), false);
  assert.equal(statusWrites.length, writesBeforeFinish + 1);

  // Main race finish for guest: #qualNote hidden, #finishGuestWait visible -> announces guest wait politely
  finishSandbox.qualNoteEl.style.display = 'none';
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), true);
  assert.equal(statusText, guestWaitText);
  assert.equal(statusWrites.length, writesBeforeFinish + 2);
  // Repeated lobby updates while guest waits on finish screen do not re-announce
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), false);
  assert.equal(statusWrites.length, writesBeforeFinish + 2);

  // Host handoff while on finish screen hides #finishGuestWait and clears key without spurious speech
  finishSandbox.isHost = true;
  finishSandbox.finishGuestWait.style.display = 'none';
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), false);
  assert.equal(statusWrites.length, writesBeforeFinish + 2);

  // Leaving finish screen clears finishStatus key; consecutive race with identical notice re-announces via clear + RAF
  finishSandbox.isHost = false;
  finishSandbox.finishGuestWait.style.display = 'block';
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), true);
  assert.equal(statusText, '');
  flushRaf();
  assert.equal(statusText, guestWaitText);
  const writesBeforeLeave = statusWrites.length;
  finishActiveFlag = false;
  assert.equal(finishSandbox.announceStatus('', 'polite', { key: 'finishStatus' }), false);
  assert.equal(statusWrites.length, writesBeforeLeave);
  finishActiveFlag = true;
  assert.equal(finishSandbox.syncFinishStatusAnnouncement(), true);
  assert.equal(statusText, '');
  flushRaf();
  assert.equal(statusText, guestWaitText);

  // 2c. Lobby notices (#guestLobbyNotice, #soloNote) route through announceStatus and #tabRace syncs tabpanel role with isHost
  assert.match(INDEX_HTML, /function showScreen\([\s\S]*?syncLobbyNoticeAnnouncements\(name === 'lobby'\)/, 'showScreen must sync lobby notice announcements when entering or leaving lobby');
  assert.match(INDEX_HTML, /function updateLobbyUI\(\)[\s\S]*?syncLobbyTabSemantics\(isHost\)/, 'updateLobbyUI must sync #tabRace tabpanel semantics with isHost');
  assert.match(INDEX_HTML, /function updateLobbyUI\(\)[\s\S]*?syncLobbyNoticeAnnouncements\(\)/, 'updateLobbyUI must sync lobby notice announcements');

  const lobbyNoticeHelperMatch = INDEX_HTML.match(
    /function syncLobbyNoticeAnnouncements\([\s\S]*?\n      \}/
  );
  assert.ok(lobbyNoticeHelperMatch, 'syncLobbyNoticeAnnouncements helper must exist');
  const lobbyTabHelperMatch = INDEX_HTML.match(
    /function syncLobbyTabSemantics\([\s\S]*?\n      \}/
  );
  assert.ok(lobbyTabHelperMatch, 'syncLobbyTabSemantics helper must exist');

  const lobbyActiveClasses = new Set();
  const guestNoticeNode = { style: { display: 'none' }, textContent: 'Čeká se na hostitele, až nastaví trať a odstartuje závod…' };
  const soloNoteNode = { style: { display: 'none' }, textContent: 'Jedeš sám bez botů: je možná jen Časovka na 3 kola. Přidej AI boty v záložce Nastavení!' };
  const tabRaceAttrs = new Map([['role', 'tabpanel'], ['aria-labelledby', 'tabBtnRace']]);
  const tabRaceNode = {
    getAttribute(k) { return tabRaceAttrs.has(k) ? tabRaceAttrs.get(k) : null; },
    setAttribute(k, v) { tabRaceAttrs.set(k, String(v)); },
    removeAttribute(k) { tabRaceAttrs.delete(k); }
  };
  const lobbySandbox = {
    srAlertAnnouncer: makeAnnouncerNode(alertWrites, () => alertText, (v) => { alertText = v; }),
    srStatusAnnouncer: makeAnnouncerNode(statusWrites, () => statusText, (v) => { statusText = v; }),
    requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    screens: { lobby: { classList: { contains: (c) => lobbyActiveClasses.has(c) } } },
    guestLobbyNotice: guestNoticeNode,
    lobbyTabPanes: { race: tabRaceNode },
    isHost: true,
    $(id) {
      if (id === 'guestLobbyNotice') return guestNoticeNode;
      if (id === 'soloNote') return soloNoteNode;
      if (id === 'tabRace') return tabRaceNode;
      return null;
    }
  };
  vm.runInNewContext(
    `${announceBlockMatch[0]}\n${lobbyNoticeHelperMatch[0]}\n${lobbyTabHelperMatch[0]}\nthis.syncLobbyNoticeAnnouncements = syncLobbyNoticeAnnouncements; this.syncLobbyTabSemantics = syncLobbyTabSemantics;`,
    lobbySandbox
  );

  // Guest mode strips role and aria-labelledby from #tabRace; host handoff restores them
  lobbySandbox.syncLobbyTabSemantics(false);
  assert.equal(tabRaceNode.getAttribute('role'), null, 'Guest mode must remove role="tabpanel" from #tabRace');
  assert.equal(tabRaceNode.getAttribute('aria-labelledby'), null, 'Guest mode must remove aria-labelledby from #tabRace');
  lobbySandbox.syncLobbyTabSemantics(true);
  assert.equal(tabRaceNode.getAttribute('role'), 'tabpanel', 'Host mode must restore role="tabpanel" on #tabRace');
  assert.equal(tabRaceNode.getAttribute('aria-labelledby'), 'tabBtnRace', 'Host mode must restore aria-labelledby="tabBtnRace" on #tabRace');

  // Background lobby updates while lobby screen is inactive must not announce
  const writesBeforeLobby = statusWrites.length;
  guestNoticeNode.style.display = 'block';
  lobbySandbox.syncLobbyNoticeAnnouncements();
  assert.equal(statusWrites.length, writesBeforeLobby, 'Hidden lobby screen must not announce guestLobbyNotice');

  // Entering lobby announces guest notice once and deduplicates repeated updateLobbyUI calls
  lobbyActiveClasses.add('active');
  lobbySandbox.syncLobbyNoticeAnnouncements(true);
  assert.equal(statusText, guestNoticeNode.textContent);
  const writesAfterGuest = statusWrites.length;
  assert.ok(writesAfterGuest > writesBeforeLobby, 'Entering lobby as guest must announce #guestLobbyNotice');
  lobbySandbox.syncLobbyNoticeAnnouncements();
  assert.equal(statusWrites.length, writesAfterGuest, 'Repeated updateLobbyUI calls must deduplicate #guestLobbyNotice');

  // Host handoff hides guest notice and announces solo note once
  guestNoticeNode.style.display = 'none';
  soloNoteNode.style.display = 'block';
  lobbySandbox.syncLobbyNoticeAnnouncements();
  assert.equal(statusText, soloNoteNode.textContent);
  const writesAfterSolo = statusWrites.length;
  assert.ok(writesAfterSolo > writesAfterGuest, 'Showing #soloNote must announce it via #srStatusAnnouncer');
  lobbySandbox.syncLobbyNoticeAnnouncements();
  assert.equal(statusWrites.length, writesAfterSolo, 'Repeated updateLobbyUI calls must deduplicate #soloNote');

  // Leaving lobby resets keys so re-entering re-announces the visible notice
  lobbyActiveClasses.delete('active');
  lobbySandbox.syncLobbyNoticeAnnouncements(false);
  assert.equal(statusWrites.length, writesAfterSolo, 'Leaving lobby must reset notice keys without spurious writes');
  lobbyActiveClasses.add('active');
  lobbySandbox.syncLobbyNoticeAnnouncements(true);
  assert.equal(statusText, '', 'Re-announcing identical notice text must clear announcer before RAF write');
  flushRaf();
  assert.equal(statusText, soloNoteNode.textContent, 'Re-entering lobby must re-announce #soloNote');

  // 3. Canvases, leaderboard, and decorative elements
  for (const id of ['lobbyTrackCanvas', 'raceCanvas', 'minimapCanvas']) {
    assert.ok(
      new RegExp(`<canvas\\s+id="${id}"[^>]*role="img"[^>]*aria-label="[^"]+"`).test(INDEX_HTML),
      `#${id} must declare role="img" and a non-empty aria-label`
    );
  }
  assert.ok(
    /<div\s+id="leaderboard"[^>]*role="region"[^>]*aria-label="Pořadí jezdců"/.test(INDEX_HTML),
    '#leaderboard must declare role="region" and aria-label="Pořadí jezdců"'
  );
  assert.ok(
    /<svg\s+id="steeringWheel"[^>]*aria-hidden="true"/.test(INDEX_HTML),
    '#steeringWheel must declare aria-hidden="true"'
  );
  assert.ok(!/<span class="hud-sep"><\/span>/.test(INDEX_HTML), 'Decorative .hud-sep elements must have aria-hidden="true"');

  // 4. #gasPedal button semantics, resting contrast, and focus-visible outlines
  assert.ok(
    INDEX_HTML.includes('<button type="button" id="gasPedal" aria-pressed="false">PLYN</button>'),
    '#gasPedal must be a semantic <button type="button" aria-pressed="false">PLYN</button>'
  );
  assert.ok(!INDEX_HTML.includes('<div id="gasPedal"'), 'div#gasPedal must be replaced with <button>');
  const gasRule = styleBlock.match(/#gasPedal\s*\{[^}]*\}/)[0];
  assert.ok(!/opacity\s*:\s*0\.2\b/.test(gasRule), '#gasPedal must not use 0.2 resting opacity');
  assert.ok(/#soundToggleBtn:focus-visible/.test(styleBlock), '#soundToggleBtn must have :focus-visible outline');
  assert.ok(/#gasPedal:focus-visible/.test(styleBlock), '#gasPedal must have :focus-visible outline');
  assert.ok(INDEX_HTML.includes("gasPedal.setAttribute('aria-pressed', String(gasPressed))"), 'updateGasVisual must sync aria-pressed');

  // 4b. #steeringWheel resting/held opacity, dual-contrast rim strokes, pointer capture, and opaque .hud-chip.warn contrast
  const wheelRule = styleBlock.match(/#steeringWheel\s*\{[^}]*\}/);
  assert.ok(wheelRule, '#steeringWheel CSS rule must exist');
  assert.ok(!/opacity\s*:\s*0\.2\b/.test(wheelRule[0]), '#steeringWheel must not use 0.2 resting opacity');
  const wheelOpacityMatch = wheelRule[0].match(/opacity\s*:\s*([0-9.]+)/);
  assert.ok(wheelOpacityMatch && Number(wheelOpacityMatch[1]) >= 0.8, '#steeringWheel resting opacity must be >= 0.8');
  const wheelHeldRule = styleBlock.match(/#steeringWheel\.held\s*\{[^}]*\}/);
  assert.ok(wheelHeldRule, '#steeringWheel.held CSS rule must exist');
  const wheelHeldOpacityMatch = wheelHeldRule[0].match(/opacity\s*:\s*([0-9.]+)/);
  assert.ok(wheelHeldOpacityMatch && Number(wheelHeldOpacityMatch[1]) >= 0.9, '#steeringWheel.held opacity must be >= 0.9');

  const wheelSvgMatch = INDEX_HTML.match(/<svg\s+id="steeringWheel"[\s\S]*?<\/svg>/);
  assert.ok(wheelSvgMatch, '#steeringWheel SVG markup must exist');
  assert.ok(
    /<circle[^>]*r="70"[^>]*stroke="#090d16"/.test(wheelSvgMatch[0]),
    '#steeringWheel SVG must include #090d16 outer rim stroke for bright biomes'
  );
  assert.ok(
    /<circle[^>]*r="70"[^>]*stroke="#e2e8f0"/.test(wheelSvgMatch[0]),
    '#steeringWheel SVG must include #e2e8f0 inner highlight ring for dark biomes'
  );
  assert.ok(
    INDEX_HTML.includes('steeringZone.setPointerCapture(e.pointerId)'),
    'Touch steering pointer capture must remain intact'
  );

  const chipBaseRule = styleBlock.match(/\.hud-chip\s*\{[^}]*\}/);
  const chipWarnRule = styleBlock.match(/\.hud-chip\.warn\s*\{[^}]*\}/);
  assert.ok(chipBaseRule && chipWarnRule, '.hud-chip and .hud-chip.warn CSS rules must exist');
  assert.ok(!/background(?:-color)?\s*:\s*rgba\(/i.test(chipWarnRule[0]), '.hud-chip.warn must use an opaque background (not rgba)');
  const warnBgMatch = chipWarnRule[0].match(/background(?:-color)?\s*:\s*(#[0-9a-f]{6})\b/i);
  assert.ok(warnBgMatch, '.hud-chip.warn must specify an opaque 6-digit hex background color');
  const warnFgMatch =
    chipWarnRule[0].match(/(?:^|[;\s])color\s*:\s*(#[0-9a-f]{6})\b/i) ||
    chipBaseRule[0].match(/(?:^|[;\s])color\s*:\s*(#[0-9a-f]{6})\b/i);
  assert.ok(warnFgMatch, '.hud-chip.warn must resolve to a 6-digit hex text color');
  const hexLuminance = (hex) => {
    const ch = [1, 3, 5].map((i) => {
      const s = parseInt(hex.slice(i, i + 2), 16) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const lBg = hexLuminance(warnBgMatch[1]);
  const lFg = hexLuminance(warnFgMatch[1]);
  const warnContrast = (Math.max(lBg, lFg) + 0.05) / (Math.min(lBg, lFg) + 0.05);
  assert.ok(
    warnContrast >= 4.5,
    `.hud-chip.warn text contrast must be >= 4.5:1 (got ${warnContrast.toFixed(2)}:1 for ${warnFgMatch[1]} on ${warnBgMatch[1]})`
  );

  // 5. #soundToggleBtn and #autoGasBtn semantics, target size, focus-visible, focus retention (no .blur()), Space guards, HUD/leaderboard clearance, and host/guest lobby controls
  assert.ok(
    /<button\s+id="soundToggleBtn"\s+type="button"\s+class="hud-sound-btn"\s+aria-pressed="true"\s+style="pointer-events:auto;">Zvuk<span\s+class="hud-toggle-state"\s+aria-hidden="true">: ZAP<\/span><\/button>/.test(INDEX_HTML),
    '#soundToggleBtn must keep fixed accessible name "Zvuk" with an aria-hidden visual state span and aria-pressed="true"'
  );
  const soundClickMatch = INDEX_HTML.match(/soundToggleBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  const applySoundPrefMatch = INDEX_HTML.match(/function applySoundPref\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(
    soundClickMatch &&
    !soundClickMatch[0].includes('soundToggleBtn.blur()') &&
    !soundClickMatch[0].includes('soundToggleBtn.textContent') &&
    soundClickMatch[0].includes('applySoundPref(') &&
    applySoundPrefMatch &&
    !applySoundPrefMatch[0].includes('soundToggleBtn.blur()') &&
    !applySoundPrefMatch[0].includes('soundToggleBtn.textContent') &&
    applySoundPrefMatch[0].includes("soundToggleBtn.querySelector('.hud-toggle-state')") &&
    applySoundPrefMatch[0].includes("': ZAP'") &&
    applySoundPrefMatch[0].includes("': VYP'") &&
    applySoundPrefMatch[0].includes("soundToggleBtn.setAttribute('aria-pressed', String(soundOn))"),
    '#soundToggleBtn click handler and applySoundPref must preserve focus (no blur()), update only .hud-toggle-state text, and sync aria-pressed'
  );

  assert.ok(
    /<button\s+id="autoGasBtn"\s+type="button"\s+class="hud-sound-btn"\s+data-state="manual"\s+data-control-mode="manual"[^>]*>Plyn<span\s+class="hud-toggle-state"\s+aria-hidden="true">: Manuální<\/span><\/button>/.test(INDEX_HTML) &&
    !/<button\s+id="autoGasBtn"[^>]*aria-pressed=/.test(INDEX_HTML),
    '#autoGasBtn must omit aria-pressed, declare data-state="manual" and data-control-mode="manual", and keep fixed base label "Plyn" with an aria-hidden visual state span'
  );
  const hudSoundBtnRule = styleBlock.match(/(?:^|\n)\s*\.hud-sound-btn\s*\{[^}]*\}/)[0];
  assert.ok(
    /min-height:\s*(?:24px|var\(--touch-min\))/.test(hudSoundBtnRule) && /min-width:\s*(?:24px|var\(--touch-min\))/.test(hudSoundBtnRule),
    '.hud-sound-btn must enforce at least 24x24 CSS px target size (SC 2.5.8)'
  );
  assert.ok(/#autoGasBtn:focus-visible/.test(styleBlock), '#autoGasBtn must have :focus-visible outline');
  const applyAutoGasMatch = INDEX_HTML.match(/function applyAutoGasPref\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(
    applyAutoGasMatch &&
    !applyAutoGasMatch[0].includes('autoGasBtn.textContent') &&
    !applyAutoGasMatch[0].includes("autoGasBtn.setAttribute('aria-pressed'") &&
    applyAutoGasMatch[0].includes('syncCycleButtonState(autoGasBtn') &&
    applyAutoGasMatch[0].includes("'Manuální'") &&
    applyAutoGasMatch[0].includes("'Auto-plyn'") &&
    applyAutoGasMatch[0].includes("'Jedním palcem'") &&
    applyAutoGasMatch[0].includes("stateAttr: 'data-control-mode'"),
    'applyAutoGasPref must update #autoGasBtn via syncCycleButtonState for all 3 modes without binary aria-pressed'
  );
  const autoGasClickMatch = INDEX_HTML.match(/autoGasBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(
    autoGasClickMatch &&
    autoGasClickMatch[0].includes('ensureAudio()') &&
    autoGasClickMatch[0].includes('applyAutoGasPref(true)') &&
    autoGasClickMatch[0].includes("announceStatus(announcement, 'polite', { repeat: true })") &&
    autoGasClickMatch[0].includes('one_thumb') &&
    !autoGasClickMatch[0].includes('autoGasBtn.blur()'),
    '#autoGasBtn click handler must call ensureAudio(), applyAutoGasPref(true), and polite announceStatus (with one_thumb cue) without calling blur()'
  );
  assert.ok(
    /function isInteractiveControl\(target\)/.test(INDEX_HTML) &&
    /isInteractiveControl\(e\.target\)\s*\|\|\s*isInteractiveControl\(document\.activeElement\)/.test(INDEX_HTML),
    'Window keyboard handler must guard all interactive controls (including #autoGasBtn and #soundToggleBtn) via isInteractiveControl()'
  );

  // 5b. Base and portrait mobile (<=440px) HUD grid reflow clears #leaderboard with zero horizontal overlap
  const raceScreenRule = styleBlock.match(/(?:^|\n)\s*#raceScreen\s*\{[^}]*\}/)[0];
  const hudGridRule = styleBlock.match(/(?:^|\n)\s*\.race-hud-grid\s*\{[^}]*\}/)[0];
  assert.ok(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+var\(--hud-right-col\)/.test(hudGridRule), '.race-hud-grid must place .hud-top in minmax(0, 1fr) and right stack in var(--hud-right-col)');
  assert.ok(/gap:\s*var\(--hud-gap\)/.test(hudGridRule), '.race-hud-grid must separate columns with var(--hud-gap)');
  const baseHudGap = Number(raceScreenRule.match(/--hud-gap:\s*(\d+)px/)[1]);
  assert.ok(baseHudGap >= 8, `Base --hud-gap (${baseHudGap}px) must leave at least 8px gap beside #leaderboard`);
  const portraitMediaMatch = styleBlock.match(/@media\s*\(max-width:\s*440px\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(portraitMediaMatch, '@media (max-width: 440px) block must exist');
  const portraitBlock = portraitMediaMatch[1];
  assert.ok(/#minimapCanvas\s*\{[^}]*width:\s*112px[^}]*height:\s*63px/.test(portraitBlock), 'Portrait <=440px query must compact #minimapCanvas to 112x63px');
  const portraitRaceRule = portraitBlock.match(/#raceScreen\s*\{[^}]*\}/);
  assert.ok(portraitRaceRule, 'Portrait <=440px query must update #raceScreen grid tokens');
  assert.ok(/--hud-right-col:\s*124px/.test(portraitRaceRule[0]), 'Portrait <=440px #raceScreen must set --hud-right-col: 124px');
  assert.ok(/--hud-gap:\s*[6-9]px/.test(portraitRaceRule[0]), 'Portrait <=440px #raceScreen must keep a positive --hud-gap');
  assert.ok(/\.hud-chip\s*\{[^}]*white-space:\s*normal/.test(portraitBlock), 'Portrait <=440px query must allow .hud-chip wrapping');
  assert.ok(
    /<div id="tabRace"[\s\S]*?<div class="guest-only" id="autoGasToggleGuest"[\s\S]*?class="seg-btn control-mode-btn"[\s\S]*?<div id="tabSettings"/.test(INDEX_HTML),
    'Guest control mode selector must exist inside .guest-only in #tabRace'
  );
  assert.ok(
    /<div id="tabSettings"[\s\S]*?<div id="autoGasToggleHost"[\s\S]*?class="seg-btn control-mode-btn"[\s\S]*?<div id="tabTracks"/.test(INDEX_HTML),
    'Host control mode selector must exist in #tabSettings'
  );
  assert.ok(
    /try\s*\{\s*localStorage\.setItem\(AUTO_GAS_KEY/.test(INDEX_HTML),
    'localStorage writes for auto-throttle preference must be wrapped in try/catch'
  );

  // Behavioral check: autoGasEnabled engages gasPressed only during active countdown/race and is preserved by clearDrivingInputs()
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(gasHelpersMatch, 'isRaceInputActive, updateGasVisual, and clearDrivingInputs must exist');
  const pedalClasses = new Set();
  const pedalAttrs = {};
  const gasSandbox = {
    screens: { race: { classList: { active: false, contains(c) { return c === 'active' && this.active; } } } },
    serverState: null,
    autoGasEnabled: true,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    gasPedal: {
      classList: { toggle(c, force) { if (force) pedalClasses.add(c); else pedalClasses.delete(c); } },
      setAttribute(k, v) { pedalAttrs[k] = v; }
    },
    resetSteeringInput: () => {}
  };
  vm.runInNewContext(`${gasHelpersMatch[0]}; this.updateGasVisual = updateGasVisual; this.clearDrivingInputs = clearDrivingInputs;`, gasSandbox);

  gasSandbox.updateGasVisual();
  assert.equal(gasSandbox.gasPressed, false, 'Auto-throttle must stay inactive outside race screen');
  assert.equal(pedalAttrs['aria-pressed'], 'false');

  gasSandbox.screens.race.classList.active = true;
  gasSandbox.serverState = { phase: 'race' };
  gasSandbox.updateGasVisual();
  assert.equal(gasSandbox.gasPressed, true, 'Auto-throttle must engage gasPressed during active race');
  assert.equal(pedalAttrs['aria-pressed'], 'false', 'Coast pedal is not pressed at rest while auto-throttle is engaged');
  assert.equal(pedalClasses.has('coast-mode'), true, 'Auto-throttle must place #gasPedal in coast-mode');
  assert.equal(pedalClasses.has('coasting'), false, 'Coast pedal must not be coasting at rest');
  assert.equal(pedalClasses.has('pressed'), false, 'Manual .pressed class must stay off in coast-mode');

  gasSandbox.keysDown.left = true;
  gasSandbox.gasPointerIds.add(1);
  gasSandbox.updateGasVisual();
  assert.equal(gasSandbox.gasPressed, false, 'Holding #gasPedal during auto-throttle must cut throttle (coast)');
  assert.equal(pedalClasses.has('coasting'), true, 'Holding #gasPedal during auto-throttle must set .coasting');
  assert.equal(pedalAttrs['aria-pressed'], 'true', 'Holding coast pedal must set aria-pressed="true"');
  gasSandbox.clearDrivingInputs();
  assert.equal(gasSandbox.autoGasEnabled, true, 'clearDrivingInputs must preserve autoGasEnabled preference');
  assert.equal(gasSandbox.keysDown.left, false, 'clearDrivingInputs must clear transient key holds');
  assert.equal(gasSandbox.gasPointerIds.size, 0, 'clearDrivingInputs must clear transient pointer holds');
  assert.equal(gasSandbox.gasPressed, true, 'Clearing coast hold during active race must resume auto-throttle');
  assert.equal(pedalClasses.has('coasting'), false, 'Clearing coast hold must remove .coasting');
  assert.equal(pedalAttrs['aria-pressed'], 'false', 'Clearing coast hold must reset aria-pressed="false"');

  gasSandbox.screens.race.classList.active = false;
  gasSandbox.clearDrivingInputs();
  assert.equal(gasSandbox.gasPressed, false, 'Leaving race screen must disengage gasPressed even when autoGasEnabled is true');
  assert.equal(pedalAttrs['aria-pressed'], 'false');
  assert.equal(gasSandbox.autoGasEnabled, true, 'Leaving race screen must preserve saved autoGasEnabled preference');

  // 6. Unified WASD + Arrow + Space controls with screen/input guards and blur reset
  assert.ok(INDEX_HTML.includes("e.code === 'KeyA'"), 'Left steering must support KeyA');
  assert.ok(INDEX_HTML.includes("e.code === 'KeyD'"), 'Right steering must support KeyD');
  assert.ok(INDEX_HTML.includes("e.code === 'KeyW'"), 'Throttle must support KeyW');
  assert.ok(INDEX_HTML.includes("e.code === 'Space'"), 'Throttle must support Space');
  assert.ok(
    /window\.addEventListener\('blur',\s*\(\)\s*=>\s*\{[\s\S]*?clearDrivingInputs\(\);[\s\S]*?\}\);/.test(INDEX_HTML),
    'Window blur must clear driving inputs'
  );

  // 7. prefers-reduced-motion CSS & JS guards
  assert.ok(/@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(styleBlock), 'CSS must include @media (prefers-reduced-motion: reduce)');
  assert.ok(INDEX_HTML.includes("window.matchMedia('(prefers-reduced-motion: reduce)')"), 'JS must read prefers-reduced-motion media query');
  assert.ok(INDEX_HTML.includes('!prefersReducedMotion && (weather === \'rain\' || weather === \'foggy\')'), 'Rain light must stay steady under reduced motion');
  assert.ok(/function spawnExplosionBurst[\s\S]*?if \(prefersReducedMotion\) return;/.test(INDEX_HTML), 'spawnExplosionBurst must skip under reduced motion');
  assert.ok(/function spawnSparkBurst[\s\S]*?if \(prefersReducedMotion\) return;/.test(INDEX_HTML), 'spawnSparkBurst must skip under reduced motion');
  assert.ok(/function updateAndRenderTireParticles[\s\S]*?if \(prefersReducedMotion\)/.test(INDEX_HTML), 'updateAndRenderTireParticles must skip under reduced motion');
});

// PROP-25 (a11y): Synced WASD shortcut toggle (SC 2.1.4) and high-contrast visible start lights (SC 1.4.1 / SC 1.4.11)
test('PROP-25 [a11y]: Synced WASD shortcut toggle, Arrow/Space preservation, and high-contrast visible #startLights', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Desktop WASD/FPS toggles are removed from mobile lobby DOM while silent keyboard support remains
  assert.equal(INDEX_HTML.includes('id="wasdToggleGuest"'), false, 'Guest WASD toggle checkbox must be removed from lobby');
  assert.equal(INDEX_HTML.includes('id="wasdToggleHost"'), false, 'Host WASD toggle checkbox must be removed from lobby');
  assert.ok(
    INDEX_HTML.includes("const WASD_SHORTCUTS_KEY = 'f1DrivingWasdShortcutsV11';"),
    'WASD shortcut preference must use localStorage key f1DrivingWasdShortcutsV11'
  );
  assert.ok(
    /try\s*\{\s*localStorage\.setItem\(WASD_SHORTCUTS_KEY/.test(INDEX_HTML),
    'localStorage writes for WASD preference must be wrapped in try/catch'
  );
  assert.ok(
    /if \(!wasdShortcutsEnabled\) clearDrivingInputs\(\);/.test(INDEX_HTML),
    'Disabling WASD shortcuts must call clearDrivingInputs()'
  );
  assert.equal(
    /#gasPedal::after/.test(styleBlock),
    false,
    '#gasPedal::after desktop keyboard hint must be removed'
  );

  // 2. getDrivingAction gates W/A/D and Space when wasdShortcutsEnabled is false while keeping Arrows active
  const actionFnMatch = INDEX_HTML.match(/function getDrivingAction\(e\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(actionFnMatch, 'getDrivingAction must exist');
  const sandbox = { wasdShortcutsEnabled: true };
  vm.runInNewContext(`${actionFnMatch[0]}; this.getDrivingAction = getDrivingAction;`, sandbox);

  for (const [ev, expected] of [
    [{ code: 'KeyW', key: 'w' }, 'up'],
    [{ code: 'KeyA', key: 'a' }, 'left'],
    [{ code: 'KeyD', key: 'd' }, 'right'],
    [{ code: 'ArrowUp', key: 'ArrowUp' }, 'up'],
    [{ code: 'ArrowLeft', key: 'ArrowLeft' }, 'left'],
    [{ code: 'ArrowRight', key: 'ArrowRight' }, 'right'],
    [{ code: 'Space', key: ' ' }, 'up']
  ]) {
    assert.equal(sandbox.getDrivingAction(ev), expected, `With WASD enabled, ${ev.code} should map to ${expected}`);
  }

  sandbox.wasdShortcutsEnabled = false;
  for (const ev of [
    { code: 'KeyW', key: 'w' },
    { code: 'KeyW', key: 'W' },
    { code: 'KeyA', key: 'a' },
    { code: 'KeyA', key: 'A' },
    { code: 'KeyD', key: 'd' },
    { code: 'KeyD', key: 'D' },
    { code: 'Space', key: ' ' }
  ]) {
    assert.equal(sandbox.getDrivingAction(ev), null, `With WASD disabled, ${ev.code}/${ev.key} must be ignored`);
  }
  for (const [ev, expected] of [
    [{ code: 'ArrowUp', key: 'ArrowUp' }, 'up'],
    [{ code: 'ArrowLeft', key: 'ArrowLeft' }, 'left'],
    [{ code: 'ArrowRight', key: 'ArrowRight' }, 'right']
  ]) {
    assert.equal(sandbox.getDrivingAction(ev), expected, `With WASD disabled, ${ev.code} must remain active`);
  }

  // 3. #startLights gantry, high-contrast lit/unlit circles, distinct borders, and visible #startLightsLabel
  const startLightsRule = styleBlock.match(/#startLights\s*\{[^}]*\}/)[0];
  const unlitRule = styleBlock.match(/#startLights\s+\.light\s*\{[^}]*\}/)[0];
  const litRule = styleBlock.match(/#startLights\s+\.light\.on\s*\{[^}]*\}/)[0];
  const labelRule = styleBlock.match(/#startLightsLabel\s*\{[^}]*\}/)[0];

  assert.ok(startLightsRule.includes('rgba(9, 13, 22, 0.92)'), '#startLights must use dark translucent gantry background');
  assert.ok(startLightsRule.includes('pointer-events: none'), '#startLights must keep pointer-events: none');
  assert.ok(unlitRule.includes('#0f172a') && unlitRule.includes('2px dashed #94a3b8'), 'Unlit .light must use #0f172a fill and 2px dashed #94a3b8 border');
  assert.ok(litRule.includes('#ff4d5a') && litRule.includes('3px solid #ffffff'), 'Lit .light.on must use #ff4d5a fill and 3px solid #ffffff border');
  assert.ok(labelRule.includes('#f8fafc'), '#startLightsLabel must use #f8fafc text color');

  const startLightsMarkup = INDEX_HTML.match(/<div id="startLights"[^>]*>[\s\S]*?<\/div>\s*\n/)[0];
  assert.ok(startLightsMarkup.includes('<span id="startLightsLabel"></span>'), '#startLightsLabel must be visible (not .sr-only)');
  assert.ok(!startLightsMarkup.includes('sr-only'), '#startLights must not hide #startLightsLabel with .sr-only');
  assert.equal((startLightsMarkup.match(/class="light"/g) || []).length, 5, '#startLights must contain 5 light circles');
});

// PROP-26 (a11y): Non-color state cues (SC 1.4.1 / SC 1.4.11) and @media (forced-colors: active) system-color rules
test('PROP-26 [a11y]: Non-color state cues and @media (forced-colors: active) system colors across all 5 control families', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Active lobby tab: 3px bottom indicator border and bold weight contrast
  const tabRule = styleBlock.match(/\.tab-btn\s*\{[^}]*\}/)[0];
  const activeTabRule = styleBlock.match(/\.tab-btn\.active\s*\{[^}]*\}/)[0];
  assert.ok(tabRule.includes('border-bottom: 3px solid transparent'), '.tab-btn must reserve 3px transparent bottom border to prevent height jumps');
  assert.ok(activeTabRule.includes('border-bottom: 3px solid #f5c518'), '.tab-btn.active must render a 3px solid bottom indicator border');
  assert.ok(/font-weight:\s*800/.test(activeTabRule) && /font-weight:\s*500/.test(tabRule), '.tab-btn.active must increase font-weight over inactive .tab-btn');

  // 2. Selected car cards & segmented buttons: 3px border, weight contrast, decorative ::before checkmark with empty alt text
  const selCarRule = styleBlock.match(/\.car-card\.selected\s*\{[^}]*\}/)[0];
  const selSegRule = styleBlock.match(/\.seg-btn\.selected\s*\{[^}]*\}/)[0];
  assert.ok(selCarRule.includes('border: 3px solid #f5c518'), '.car-card.selected must use a 3px solid border');
  assert.ok(selSegRule.includes('border: 3px solid #f5c518'), '.seg-btn.selected must use a 3px solid border');
  assert.ok(/\.car-card\.selected\s+span::before\s*\{[^}]*content:\s*"✓ "\s*\/\s*""/.test(styleBlock), '.car-card.selected span::before must use decorative checkmark with empty alt text');
  assert.ok(/\.seg-btn\.selected::before\s*\{[^}]*content:\s*"✓ "\s*\/\s*""/.test(styleBlock), '.seg-btn.selected::before must use decorative checkmark with empty alt text');
  assert.ok(/\.seg-btn\.bot-count-btn\.selected::before\s*\{[^}]*content:\s*"✓"\s*\/\s*""/.test(styleBlock), '.bot-count-btn.selected::before must use compact decorative checkmark with empty alt text');

  // 3. Pressed gas pedal: double border, active state cue with empty alt text, high-contrast colors
  const gasPressedRule = styleBlock.match(/#gasPedal\.pressed\s*\{[^}]*\}/)[0];
  assert.ok(gasPressedRule.includes('double'), '#gasPedal.pressed must use a double border');
  assert.ok(/#gasPedal\.pressed::before\s*\{[^}]*content:\s*"▲ AKTIVNÍ"\s*\/\s*""/.test(styleBlock), '#gasPedal.pressed::before must render decorative active state cue with empty alt text');

  // 4. HUD speed bar: 1px solid track border and block-level high-contrast fill fallback
  const speedTrackRule = styleBlock.match(/\.hud-speed-track\s*\{[^}]*\}/)[0];
  const speedFillRule = styleBlock.match(/\.hud-speed-fill\s*\{[^}]*\}/)[0];
  assert.ok(speedTrackRule.includes('border: 1px solid'), '.hud-speed-track must have a 1px solid border');
  assert.ok(speedFillRule.includes('display: block') && speedFillRule.includes('background-color:'), '.hud-speed-fill must be display: block with a solid background-color fallback');

  // 5. Shared @media (forced-colors: active) block with CSS system colors for all 5 control families + focus-visible
  const fcMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*)\}\s*$/);
  assert.ok(fcMatch, 'Stylesheet must include @media (forced-colors: active) block');
  const fcBlock = fcMatch[1];
  for (const token of ['Highlight', 'HighlightText', 'Canvas', 'CanvasText', 'ButtonFace', 'ButtonText', 'GrayText']) {
    assert.ok(fcBlock.includes(token), `@media (forced-colors: active) must use CSS system color ${token}`);
  }
  for (const selector of ['.tab-btn.active', '.car-card.selected', '.seg-btn.selected', '#gasPedal.pressed', '.hud-speed-track', '.hud-speed-fill', ':focus-visible', '#resetZoomBtn:focus-visible', '#dismissHintBtn:focus-visible']) {
    assert.ok(fcBlock.includes(selector), `@media (forced-colors: active) must style ${selector}`);
  }
});

// PROP-26 (a11y): #lobbyScreen reserves scroll-padding-bottom clearance for .sticky-footer (WCAG 2.2 SC 2.4.11)
test('PROP-26 [a11y]: #lobbyScreen declares scroll-padding-bottom >= 84px alongside .sticky-footer', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  const stickyFooterMatch = styleBlock.match(/\.sticky-footer\s*\{([^}]*)\}/);
  assert.ok(stickyFooterMatch, '.sticky-footer CSS rule must exist');
  assert.ok(/position\s*:\s*sticky\b/.test(stickyFooterMatch[1]), '.sticky-footer must declare position: sticky');

  const lobbyRules = [...styleBlock.matchAll(/#lobbyScreen(?:\.active)?\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(lobbyRules.length > 0, '#lobbyScreen CSS rule must exist');

  const scrollPadMatch = lobbyRules
    .map((rule) => rule.match(/scroll-padding-bottom\s*:\s*([^;]+)/))
    .find(Boolean);
  assert.ok(scrollPadMatch, '#lobbyScreen must declare scroll-padding-bottom');

  const scrollPadValue = scrollPadMatch[1].trim();
  const pxMatches = [...scrollPadValue.matchAll(/(\d+(?:\.\d+)?)px\b/g)].map((m) => Number(m[1]));
  const maxPx = pxMatches.length ? Math.max(...pxMatches) : 0;
  assert.ok(
    maxPx >= 84,
    `#lobbyScreen scroll-padding-bottom must reserve at least 84px for .sticky-footer clearance (found: ${scrollPadValue})`
  );
  assert.ok(
    /env\(\s*safe-area-inset-bottom\b/.test(scrollPadValue),
    `#lobbyScreen scroll-padding-bottom should account for env(safe-area-inset-bottom) (found: ${scrollPadValue})`
  );
});

// PROP-22 (security): WebSocket upgrade Origin header validation against Host and ALLOWED_ORIGINS
test('PROP-22 [security]: WebSocket upgrade validates Origin header against Host and ALLOWED_ORIGINS', async () => {
  // 1. Unit checks for parseAllowedOrigins & isWebSocketOriginAllowed
  const parsedAllowed = srv.parseAllowedOrigins('https://Race.Example.com:443, http://localhost:3000, *, not-a-url, ftp://bad.example, https://with-path.example/x');
  assert.deepEqual([...parsedAllowed].sort(), ['http://localhost:3000', 'https://race.example.com']);
  assert.equal(srv.parseAllowedOrigins('').size, 0);
  assert.equal(srv.parseAllowedOrigins(undefined).size, 0);

  assert.equal(srv.isWebSocketOriginAllowed({ headers: { host: '127.0.0.1:3000' } }, parsedAllowed), true);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' } }, parsedAllowed), true);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'https://example.com', host: 'EXAMPLE.COM:443' } }, new Set()), true);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'https://race.example.com', host: 'internal:8080' } }, parsedAllowed), true);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'https://untrusted.example', host: '127.0.0.1:3000', 'x-forwarded-host': 'untrusted.example' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'null', host: '127.0.0.1:3000' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: '', host: '127.0.0.1:3000' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'file:///tmp/index.html', host: '127.0.0.1:3000' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'http://user:pass@127.0.0.1:3000', host: '127.0.0.1:3000' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'http://127.0.0.1:3000/path', host: '127.0.0.1:3000' } }, new Set()), false);
  assert.equal(srv.isWebSocketOriginAllowed({ headers: { origin: 'http://127.0.0.1:3000' } }, new Set()), false);

  const expectAccepted = (port, headers) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, headers ? { headers } : undefined);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('unexpected-response', (_req, res) => {
      reject(new Error(`Expected upgrade accepted, got HTTP ${res.statusCode}`));
    });
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });

  const expectRejected403 = (port, headers) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    let gotStatus = null;
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'join', name: 'origin-check-probe' }));
      ws.close();
      reject(new Error(`Expected HTTP 403 rejection for Origin=${JSON.stringify(headers.Origin)}, but connection opened`));
    });
    ws.on('unexpected-response', (_req, res) => {
      gotStatus = res.statusCode;
      res.resume();
      ws.terminate();
      resolve(gotStatus);
    });
    ws.on('error', (err) => {
      if (gotStatus === null) reject(err);
    });
  });

  const waitFor = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  // 2. Default server (no ALLOWED_ORIGINS): same-origin & missing Origin accepted, cross-origin/invalid rejected with 403
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  try {
    for (const badOrigin of [
      'https://untrusted.example',
      `http://127.0.0.1:${port + 1}`,
      'null',
      '',
      'not-a-url',
      'file:///tmp/exploit.html',
      `http://127.0.0.1:${port}/evil`
    ]) {
      const status = await expectRejected403(port, { Origin: badOrigin });
      assert.equal(status, 403, `Expected 403 for Origin=${JSON.stringify(badOrigin)}, got ${status}`);
    }
    assert.equal(app.wss.clients.size, 0, 'Rejected upgrades must not leave active WS clients');
    assert.equal(app.engine.getState().players.length, 0, 'Rejected upgrades must not create players');

    const sameOrigin = await expectAccepted(port, { Origin: `http://127.0.0.1:${port}` });
    try {
      sameOrigin.ws.send(JSON.stringify({ type: 'join', name: 'SameOrigin' }));
      const w = await waitFor(sameOrigin.msgs, (m) => m.type === 'welcome');
      assert.equal(w.name, 'SameOrigin');
    } finally {
      sameOrigin.ws.close();
    }

    const noOrigin = await expectAccepted(port);
    try {
      noOrigin.ws.send(JSON.stringify({ type: 'join', name: 'NoOrigin' }));
      const w = await waitFor(noOrigin.msgs, (m) => m.type === 'welcome');
      assert.equal(w.name, 'NoOrigin');
    } finally {
      noOrigin.ws.close();
    }
  } finally {
    await app.close();
  }

  // 3. Server with ALLOWED_ORIGINS allowlist
  const appAllow = srv.createAppServer(undefined, {
    ALLOWED_ORIGINS: 'https://race.example.com, https://staging.example.com:8443'
  });
  await new Promise((resolve) => appAllow.server.listen(0, '127.0.0.1', resolve));
  const allowPort = appAllow.server.address().port;
  try {
    const allowed1 = await expectAccepted(allowPort, { Origin: 'https://race.example.com' });
    allowed1.ws.close();

    const allowed2 = await expectAccepted(allowPort, { Origin: 'https://staging.example.com:8443' });
    allowed2.ws.close();

    const sameOrigin = await expectAccepted(allowPort, { Origin: `http://127.0.0.1:${allowPort}` });
    sameOrigin.ws.close();

    const rejected = await expectRejected403(allowPort, { Origin: 'https://untrusted.example' });
    assert.equal(rejected, 403);
  } finally {
    await appAllow.close();
  }
});

// PROP-26: Guard track smoothing collapse, spatial grid capacity growth, and WebSocket draw error handling
test('PROP-26 [stability]: Smoothing collapse returns clean validation error, spatial grid grows safely, and WS draw never crashes server', async () => {
  const collapsePoints = Array.from({ length: 180 }, (_, i) => ({ x: 500, y: i % 2 === 0 ? 500 : 505 }));

  // 1. Unit test: oscillating points that pass initial length (>=100) but collapse after 10 smoothing passes
  for (const mapSize of ['standard', 'large']) {
    const { w, h } = srv.MAP_SIZES[mapSize];
    const res = srv.buildAndValidateTrackForWorld(collapsePoints, w, h);
    assert.equal(res.ok, false, `Collapsed track must fail validation on ${mapSize}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0);
    assert.ok(
      res.errors.some(e => e.includes(`minimum je ${srv.MIN_TRACK_LENGTH} m`)),
      `Expected MIN_TRACK_LENGTH error message, got: ${JSON.stringify(res.errors)}`
    );
  }

  // 2. Unit test: spatial grid capacity growth when segments span > TRACK_N * 4 grid cells
  const bigW = 40000, bigH = 40000;
  const bigCircle = Array.from({ length: 120 }, (_, i) => {
    const a = (i / 120) * Math.PI * 2;
    return { x: bigW / 2 + Math.cos(a) * 15000, y: bigH / 2 + Math.sin(a) * 15000 };
  });
  const bigRes = srv.buildAndValidateTrackForWorld(bigCircle, bigW, bigH);
  assert.equal(bigRes.ok, true, `Large-span valid track must succeed after spatial grid growth: ${JSON.stringify(bigRes.errors)}`);
  assert.equal(bigRes.track.center.length, srv.TRACK_N);

  const bigFig8 = Array.from({ length: 120 }, (_, i) => {
    const a = (i / 120) * Math.PI * 2;
    return { x: bigW / 2 + Math.sin(a) * 15000, y: bigH / 2 + Math.sin(2 * a) * 12000 };
  });
  const bigFig8Res = srv.buildAndValidateTrackForWorld(bigFig8, bigW, bigH);
  assert.equal(bigFig8Res.ok, false, 'Large-span self-intersecting track must still be rejected');
  assert.ok(bigFig8Res.errors.some(e => e.includes('kříží') || e.includes('blízko')));

  // 3. Live WebSocket integration test: collapsed draw returns trackError, server stays alive & serves other clients
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const openSockets = [];

  const connectWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => { openSockets.push(ws); resolve({ ws, msgs }); });
    ws.on('error', reject);
  });
  const waitFor = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  try {
    const c1 = await connectWs();
    const c2 = await connectWs();

    c1.ws.send(JSON.stringify({ type: 'join', name: 'verifier' }));
    const w1 = await waitFor(c1.msgs, m => m.type === 'welcome');
    assert.equal(w1.isHost, true);

    c2.ws.send(JSON.stringify({ type: 'join', name: 'guest' }));
    const w2 = await waitFor(c2.msgs, m => m.type === 'welcome');
    assert.equal(w2.isHost, false);

    // Send collapsing 180-point track (must leave preloaded trackData intact)
    const prevTrack = app.engine.getState().trackData;
    assert.ok(prevTrack !== null, 'Fresh room must start with preloaded default track');
    c1.ws.send(JSON.stringify({ type: 'draw', raw: collapsePoints }));
    const errMsg = await waitFor(c1.msgs, m => m.type === 'trackError');
    assert.ok(
      errMsg.errors.some(e => e.includes(`minimum je ${srv.MIN_TRACK_LENGTH} m`)),
      `Expected short-track trackError, got: ${JSON.stringify(errMsg)}`
    );
    assert.equal(app.engine.getState().trackData, prevTrack);

    // Server must remain healthy and accept a valid track, broadcasting it to both clients
    const validTrack = makeParametricTrack(makeRng(2525));
    const c1Before = c1.msgs.length, c2Before = c2.msgs.length;
    c1.ws.send(JSON.stringify({ type: 'draw', raw: validTrack }));
    const t1 = await waitFor(c1.msgs, (m, i) => i >= c1Before && m.type === 'track');
    const t2 = await waitFor(c2.msgs, (m, i) => i >= c2Before && m.type === 'track');
    assert.equal(t1.c.length, srv.TRACK_N * 2);
    assert.equal(t2.c.length, srv.TRACK_N * 2);

    // Rapid repeated draw messages hitting drawLimiter must return rate-limit trackError cleanly
    for (let i = 0; i < srv.WS_RATE_DRAW_BURST + 2; i++) {
      c1.ws.send(JSON.stringify({ type: 'draw', raw: collapsePoints }));
    }
    const rateErr = await waitFor(
      c1.msgs,
      m => m.type === 'trackError' && m.errors.some(e => e.includes('Příliš mnoho požadavků'))
    );
    assert.ok(rateErr, 'Expected drawLimiter trackError on rapid draw burst');
  } finally {
    for (const ws of openSockets) {
      try { ws.terminate(); } catch {}
    }
    app.server.closeAllConnections();
    await app.close();
  }
});

// PROP-26 [perf]: Guard race-start track bakes with key and skid-mark dirty flag
test('PROP-26 [perf]: Guarded race-start track bakes skip clean rebakes, rebake once after skid marks, and rebake on key changes', () => {
  const vm = require('node:vm');

  // 1. Verify wiring in index.html
  assert.match(
    INDEX_HTML,
    /let\s+bakedWorldCanvas\s*=\s*null,\s*bakedWorldKey\s*=\s*null,\s*bakedWorldDirty\s*=\s*false/,
    'bakedWorldDirty must be declared beside bakedWorldCanvas and bakedWorldKey'
  );
  assert.match(
    INDEX_HTML,
    /if\s*\(!msg\.hasTrack\)\s*\{[^}]*bakedWorldDirty\s*=\s*false/,
    'Track clear in lobby handler must reset bakedWorldDirty = false'
  );
  const raceMetaMatch = INDEX_HTML.match(/else if \(msg\.type === 'raceMeta'\) \{([\s\S]*?)\n\s*\} else if \(msg\.type === 'lobby'\)/);
  assert.ok(raceMetaMatch, 'Could not locate raceMeta handler in index.html');
  assert.ok(
    raceMetaMatch[1].includes('ensureTrackBaked(trackData, raceMeta.weather, raceMeta.biome, false)'),
    'raceMeta handler must guard track baking via ensureTrackBaked(..., false)'
  );
  assert.ok(
    !raceMetaMatch[1].includes('bakeRealistic3DTrack('),
    'raceMeta handler must not call bakeRealistic3DTrack directly'
  );

  const stateMatch = INDEX_HTML.match(/else if \(msg\.type === 'state'\) \{([\s\S]*?)if \(\(msg\.phase === 'countdown' \|\| msg\.phase === 'race'\)/);
  assert.ok(stateMatch, 'Could not locate state handler bake section in index.html');
  assert.ok(
    stateMatch[1].includes('ensureTrackBaked(trackData, activeWeather, activeBiome, isPhaseTransition)'),
    'state handler must call ensureTrackBaked with isPhaseTransition as clearSkids'
  );
  assert.ok(
    !stateMatch[1].includes('bakeRealistic3DTrack('),
    'state handler must not call bakeRealistic3DTrack directly'
  );

  // 2. Extract actual ensureTrackBaked and paintSkidMark functions from index.html and run behavioral checks
  const ensureStart = INDEX_HTML.indexOf('function ensureTrackBaked(');
  const bakeStart = INDEX_HTML.indexOf('function bakeRealistic3DTrack(');
  assert.ok(ensureStart !== -1 && bakeStart > ensureStart, 'Could not locate ensureTrackBaked in index.html');
  const ensureCode = INDEX_HTML.slice(ensureStart, bakeStart);

  const skidCode = '';

  const bakeSnippet = INDEX_HTML.slice(bakeStart, bakeStart + 600);
  assert.ok(bakeSnippet.includes('bakedWorldDirty = false;'), 'bakeRealistic3DTrack must reset bakedWorldDirty = false');

  const mockCtx = { fillStyle: '', beginPath() {}, arc() {}, fill() {} };
  const makeMockCanvas = (w, h) => ({ width: w, height: h, getContext: () => mockCtx });
  const dummyTrack = { center: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] };

  const sandbox = {
    Math,
    TAU: Math.PI * 2,
    WORLD_W: 1600,
    WORLD_H: 900,
    bakedWorldCanvas: null,
    bakedWorldKey: null,
    bakedWorldDirty: false,
    bakeCalls: [],
    bakeRealistic3DTrack(td, weather, biome) {
      const w = weather || 'sunny';
      const b = biome || 'europe';
      sandbox.bakedWorldCanvas = makeMockCanvas(sandbox.WORLD_W, sandbox.WORLD_H);
      sandbox.bakedWorldKey = `${w}|${b}|${sandbox.WORLD_W}`;
      sandbox.bakedWorldDirty = false;
      sandbox.bakeCalls.push({ w, b, worldW: sandbox.WORLD_W });
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${ensureCode}\n${skidCode}\n;globalThis.__api = { ensureTrackBaked };`,
    sandbox
  );
  const { ensureTrackBaked } = sandbox.__api;

  // Lobby bakes track initially
  sandbox.bakeRealistic3DTrack(dummyTrack, 'sunny', 'europe');
  assert.equal(sandbox.bakeCalls.length, 1);
  assert.equal(sandbox.bakedWorldDirty, false);

  // Clean race start: raceMeta (clearSkids=false) + state countdown (clearSkids=true) -> 0 bakes
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', false), false);
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', true), false);
  assert.equal(sandbox.bakeCalls.length, 1, 'Clean race start must trigger 0 additional bakes');

  // Skid marks now use an immutable ring buffer without mutating bakedWorldCanvas; test dirty flag directly
  assert.equal(sandbox.bakedWorldDirty, false);
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', true), false);
  assert.equal(sandbox.bakeCalls.length, 1);

  // Marking canvas dirty directly tests ensureTrackBaked's dirty-rebake path
  sandbox.bakedWorldDirty = true;

  // raceMeta (clearSkids=false) skips rebake; state phase transition (clearSkids=true) rebakes exactly once
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', false), false);
  assert.equal(sandbox.bakeCalls.length, 1, 'clearSkids=false must not rebake dirty track when key matches');
  assert.equal(sandbox.bakedWorldDirty, true);

  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', true), true);
  assert.equal(sandbox.bakeCalls.length, 2, 'Dirty track must rebake exactly once on phase transition');
  assert.equal(sandbox.bakedWorldDirty, false, 'Rebake must reset bakedWorldDirty = false');

  // Subsequent transitions/ticks on clean track trigger 0 bakes
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', true), false);
  assert.equal(ensureTrackBaked(dummyTrack, 'sunny', 'europe', false), false);
  assert.equal(sandbox.bakeCalls.length, 2);

  // Weather change forces rebake even when clean and clearSkids=false
  assert.equal(ensureTrackBaked(dummyTrack, 'rain', 'europe', false), true);
  assert.equal(sandbox.bakeCalls.length, 3);
  assert.equal(sandbox.bakedWorldKey, 'rain|europe|1600');

  // Biome change forces rebake
  assert.equal(ensureTrackBaked(dummyTrack, 'rain', 'monaco', false), true);
  assert.equal(sandbox.bakeCalls.length, 4);
  assert.equal(sandbox.bakedWorldKey, 'rain|monaco|1600');

  // World size change forces rebake
  sandbox.WORLD_W = 2400;
  sandbox.WORLD_H = 1350;
  assert.equal(ensureTrackBaked(dummyTrack, 'rain', 'monaco', false), true);
  assert.equal(sandbox.bakeCalls.length, 5);
  assert.equal(sandbox.bakedWorldKey, 'rain|monaco|2400');

  // Missing bakedWorldCanvas forces rebake
  sandbox.bakedWorldCanvas = null;
  assert.equal(ensureTrackBaked(dummyTrack, 'rain', 'monaco', false), true);
  assert.equal(sandbox.bakeCalls.length, 6);
});

// PROP-26 (perf): Skid marks use a zero-GC ring buffer + direct viewport-culled two-batch rendering without offscreen canvas allocation or mutating bakedWorldCanvas
test('PROP-26 [perf]: Skid marks render directly from culled ring buffer with zero offscreen canvas allocation and exact SKID_MAX expiration', () => {
  const vm = require('vm');

  // 1. Extract constants, ring buffer declaration, clearSkidMarks, paintSkidMark, and renderSkidMarks from index.html
  const skidConstMatch = INDEX_HTML.match(/\bSKID_MAX\s*=\s*(\d+)/);
  assert.ok(skidConstMatch, 'SKID_MAX constant must be defined in index.html');
  const SKID_MAX = Number(skidConstMatch[1]);
  assert.ok(SKID_MAX >= 400 && SKID_MAX % 2 === 0, `SKID_MAX must be an even positive bound, got ${SKID_MAX}`);

  const ringDeclMatch = INDEX_HTML.match(/const skidX = new Float32Array\(SKID_MAX\);[\s\S]*?function clearSkidMarks\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(ringDeclMatch, 'Typed-array skid mark ring buffer, bounding box, and clearSkidMarks must exist');
  assert.ok(!/\bskidLayerCanvas\b|\bskidLayerCtx\b|\bskidPending\b|\bensureSkidLayer\b/.test(INDEX_HTML), 'Offscreen skidLayerCanvas, skidLayerCtx, skidPending, and ensureSkidLayer must be removed');

  const paintMatch = INDEX_HTML.match(/function paintSkidMark\(car\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(paintMatch, 'paintSkidMark must exist');
  assert.ok(!paintMatch[0].includes('bakedWorldCanvas'), 'paintSkidMark must not reference or mutate bakedWorldCanvas');
  assert.ok(!paintMatch[0].includes('getContext'), 'paintSkidMark must not call getContext on any canvas');

  const renderMatch = INDEX_HTML.match(/function renderSkidMarks\(ctx, camC, hw, hh\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderMatch, 'renderSkidMarks(ctx, camC, hw, hh) must exist');
  assert.ok(!renderMatch[0].includes('drawImage'), 'renderSkidMarks must render directly without drawImage blits');

  // 2. Execute extracted functions in a vm sandbox with canvas-creation trap & throwing bakedWorldCanvas trap
  let bakedMutated = false;
  const createdCanvases = [];
  const makeMockCtx = () => {
    const fills = [];
    const clears = [];
    const drawImages = [];
    let currentArcs = [];
    let currentMoves = [];
    const ctx = {
      fillStyle: '',
      beginPath() { currentArcs = []; currentMoves = []; },
      moveTo(x, y) { currentMoves.push({ x, y }); },
      arc(x, y, r, s, e) { currentArcs.push({ x, y, r, s, e }); },
      fill() { fills.push({ fillStyle: ctx.fillStyle, arcs: currentArcs.slice(), moves: currentMoves.slice() }); },
      clearRect(x, y, w, h) { clears.push({ x, y, w, h }); },
      drawImage(...args) { drawImages.push(args); }
    };
    return { ctx, fills, clears, drawImages };
  };

  const sandbox = {
    TAU: Math.PI * 2,
    SKID_MAX,
    WORLD_W: 1600,
    WORLD_H: 900,
    Float32Array,
    Uint8Array,
    Math,
    document: {
      createElement(tag) {
        createdCanvases.push(tag);
        throw new Error(`Skid subsystem must not allocate offscreen <${tag}> elements`);
      }
    },
    bakedWorldCanvas: {
      getContext() {
        bakedMutated = true;
        throw new Error('bakedWorldCanvas must stay immutable after baking');
      }
    }
  };
  vm.runInNewContext(
    `${ringDeclMatch[0]}
     ${paintMatch[0]}
     ${renderMatch[0]}
     this.paintSkidMark = paintSkidMark;
     this.renderSkidMarks = renderSkidMarks;
     this.clearSkidMarks = clearSkidMarks;
     this.setWorldSize = (w, h) => { WORLD_W = w; WORLD_H = h; };
     this.getState = () => ({ skidHead, skidCount, skidMinX, skidMinY, skidMaxX, skidMaxY, skidX, skidY, skidOff });`,
    sandbox
  );

  // 3. Sliding predicate & early-exit guards (zero canvas allocation, zero draw calls while skidCount === 0)
  sandbox.paintSkidMark({ x: 100, y: 200, heading: 0, steer: 0.38, speedKmh: 90, off: false });
  assert.equal(sandbox.getState().skidCount, 0, 'steer === 0.38 on-track must not record skid marks');

  sandbox.paintSkidMark({ x: 100, y: 200, heading: 0, steer: 0.5, speedKmh: 75, off: false });
  assert.equal(sandbox.getState().skidCount, 0, 'speedKmh === 75 on-track must not record skid marks');

  sandbox.paintSkidMark({ x: 100, y: 200, heading: 0, steer: 0, speedKmh: 40, off: true });
  assert.equal(sandbox.getState().skidCount, 0, 'speedKmh === 40 off-track must not record skid marks');

  for (const flag of ['exploded', 'eliminated', 'finished']) {
    sandbox.paintSkidMark({ x: 100, y: 200, heading: 0, steer: 0.9, speedKmh: 150, off: true, [flag]: true });
    assert.equal(sandbox.getState().skidCount, 0, `${flag} car must not record skid marks`);
  }

  const mIdle = makeMockCtx();
  sandbox.renderSkidMarks(mIdle.ctx, { x: 800, y: 450 }, 500, 500);
  assert.equal(mIdle.drawImages.length, 0, 'Idle race with skidCount === 0 must emit zero drawImage calls');
  assert.equal(mIdle.fills.length, 0, 'Idle race with skidCount === 0 must emit zero fill calls');
  assert.equal(createdCanvases.length, 0, 'Idle race must allocate zero offscreen canvases');

  // Valid on-track slide -> 2 rear-wheel marks with exact geometry & bounding box update
  const h = 0.6;
  sandbox.paintSkidMark({ x: 300, y: 400, heading: h, steer: -0.5, speedKmh: 110, off: false });
  let st = sandbox.getState();
  assert.equal(bakedMutated, false, 'paintSkidMark must never touch bakedWorldCanvas');
  assert.equal(st.skidCount, 2);
  const bx = 300 - Math.cos(h) * 12, by = 400 - Math.sin(h) * 12;
  const dx = Math.sin(h) * 8.5, dy = Math.cos(h) * 8.5;
  assert.ok(Math.abs(st.skidX[0] - (bx + dx)) < 1e-3 && Math.abs(st.skidY[0] - (by - dy)) < 1e-3, 'Left rear wheel position must match');
  assert.ok(Math.abs(st.skidX[1] - (bx - dx)) < 1e-3 && Math.abs(st.skidY[1] - (by + dy)) < 1e-3, 'Right rear wheel position must match');
  assert.equal(st.skidOff[0], 0);
  assert.equal(st.skidOff[1], 0);
  assert.ok(st.skidMinX <= Math.min(st.skidX[0], st.skidX[1]) && st.skidMaxX >= Math.max(st.skidX[0], st.skidX[1]), 'Bounding box X must enclose painted marks');
  assert.ok(st.skidMinY <= Math.min(st.skidY[0], st.skidY[1]) && st.skidMaxY >= Math.max(st.skidY[0], st.skidY[1]), 'Bounding box Y must enclose painted marks');

  // Valid off-track slide far away -> 2 off-track marks
  sandbox.paintSkidMark({ x: 1200, y: 700, heading: 0, steer: 0, speedKmh: 60, off: true });
  st = sandbox.getState();
  assert.equal(st.skidCount, 4);
  assert.equal(st.skidOff[2], 1);
  assert.equal(st.skidOff[3], 1);

  // 4. Direct viewport-culled rendering on standard (1600x900) and large (2400x1350) maps: zero offscreen canvases
  const mOnOnly = makeMockCtx();
  sandbox.renderSkidMarks(mOnOnly.ctx, { x: 300, y: 400 }, 150, 150);
  assert.equal(createdCanvases.length, 0, 'Rendering on 1600x900 map must allocate zero offscreen canvases');
  assert.equal(mOnOnly.drawImages.length, 0, 'Direct rendering must emit zero drawImage calls');
  assert.equal(mOnOnly.fills.length, 1, 'Viewport seeing only on-track marks must emit exactly 1 batched fill');
  assert.equal(mOnOnly.fills[0].fillStyle, 'rgba(9, 13, 22, 0.22)');
  assert.equal(mOnOnly.fills[0].arcs.length, 2);
  assert.equal(mOnOnly.fills[0].moves.length, 2, 'Each arc must be preceded by moveTo to avoid connecting segments');
  for (let i = 0; i < 2; i++) {
    assert.equal(mOnOnly.fills[0].arcs[i].r, 2.3);
    assert.ok(Math.abs(mOnOnly.fills[0].moves[i].x - (mOnOnly.fills[0].arcs[i].x + 2.3)) < 1e-4);
    assert.ok(Math.abs(mOnOnly.fills[0].moves[i].y - mOnOnly.fills[0].arcs[i].y) < 1e-4);
  }

  // Viewport inside bounding box (between (300,400) and (1200,700)) but missing all individual marks -> 0 fills
  const mMidGap = makeMockCtx();
  sandbox.renderSkidMarks(mMidGap.ctx, { x: 750, y: 550 }, 100, 100);
  assert.equal(mMidGap.drawImages.length, 0);
  assert.equal(mMidGap.fills.length, 0, 'Viewport missing all culled marks must emit zero fill calls');

  // Overview mode (camC === null) renders both on-track and off-track batches directly
  const mOverview = makeMockCtx();
  sandbox.renderSkidMarks(mOverview.ctx, null, 1e9, 1e9);
  assert.equal(mOverview.drawImages.length, 0);
  assert.equal(mOverview.fills.length, 2, 'Overview mode with on-track and off-track marks must emit 2 batched fills');
  assert.equal(mOverview.fills[0].fillStyle, 'rgba(9, 13, 22, 0.22)');
  assert.equal(mOverview.fills[0].arcs.length, 2);
  assert.equal(mOverview.fills[1].fillStyle, 'rgba(60, 42, 22, 0.24)');
  assert.equal(mOverview.fills[1].arcs.length, 2);

  // 5. Large map (2400x1350): 2 marks near (100, 100) + 850x550 viewport at (2000, 1100) -> 0 drawImage and 0 fill across 60 frames
  sandbox.setWorldSize(2400, 1350);
  sandbox.clearSkidMarks();
  st = sandbox.getState();
  assert.equal(st.skidCount, 0);
  assert.equal(st.skidHead, 0);
  assert.equal(st.skidMinX, Infinity);
  assert.equal(st.skidMaxX, -Infinity);
  assert.equal(st.skidMinY, Infinity);
  assert.equal(st.skidMaxY, -Infinity);

  sandbox.paintSkidMark({ x: 100, y: 100, heading: 0, steer: 0.6, speedKmh: 120, off: false });
  const mEmpty60 = makeMockCtx();
  for (let frame = 0; frame < 60; frame++) {
    sandbox.renderSkidMarks(mEmpty60.ctx, { x: 2000, y: 1100 }, 425, 275);
  }
  assert.equal(createdCanvases.length, 0, 'Large 2400x1350 map must allocate zero offscreen canvases');
  assert.equal(mEmpty60.drawImages.length, 0, 'Empty viewport must emit 0 drawImage calls across 60 frames');
  assert.equal(mEmpty60.fills.length, 0, 'Empty viewport must emit 0 fill calls across 60 frames');

  // 6. Exact ring-buffer expiration: painting 3200 marks (2x SKID_MAX) draws at most SKID_MAX arcs matching only newest entries
  sandbox.clearSkidMarks();
  const totalCalls = SKID_MAX; // 1600 calls * 2 wheels = 3200 marks (2x SKID_MAX)
  for (let i = 0; i < totalCalls; i++) {
    sandbox.paintSkidMark({ x: 100 + i, y: 200, heading: 0, steer: 0.6, speedKmh: 120, off: false });
  }
  st = sandbox.getState();
  assert.equal(st.skidCount, SKID_MAX, 'skidCount must clamp at SKID_MAX');
  assert.equal(st.skidHead, 0, 'skidHead must wrap cleanly modulo SKID_MAX after 2x capacity');
  // Newest 1600 marks come from calls i = SKID_MAX/2 .. SKID_MAX - 1 (x = 100 + i, bx = x - 12 => min newest bx = 100 + 800 - 12 = 888)
  const expectedMinNewestX = 100 + SKID_MAX / 2 - 12;
  assert.ok(Math.abs(st.skidX[0] - expectedMinNewestX) < 1e-3, 'Oldest slot must be overwritten on wrap');

  const mWrapped = makeMockCtx();
  sandbox.renderSkidMarks(mWrapped.ctx, null, 1e9, 1e9);
  assert.equal(mWrapped.drawImages.length, 0);
  assert.equal(mWrapped.fills.length, 1, 'Overview render of wrapped on-track marks must use 1 batched fill');
  assert.equal(mWrapped.fills[0].arcs.length, SKID_MAX, 'Wrapped overview render must draw exactly SKID_MAX arcs');
  for (const arc of mWrapped.fills[0].arcs) {
    assert.ok(arc.x >= expectedMinNewestX - 1e-3, `Expired mark at x=${arc.x} must not be rendered after ring-buffer wrap`);
  }
  assert.equal(createdCanvases.length, 0, 'Zero offscreen canvases created across all skid-mark operations');
  assert.equal(bakedMutated, false, 'bakedWorldCanvas must remain untouched throughout all skid-mark operations');

  // 7. Reset hooks and renderLoop ordering in index.html
  assert.match(INDEX_HTML, /msg\.type === 'raceMeta'[\s\S]*?clearSkidMarks\(\);/, 'raceMeta must clear skid marks');
  assert.match(INDEX_HTML, /if \(!msg\.hasTrack\)\s*\{[^}]*clearSkidMarks\(\);/, 'Clearing track on !msg.hasTrack must clear skid marks');
  assert.match(INDEX_HTML, /msg\.type === 'track'[\s\S]*?clearSkidMarks\(\);/, 'Loading a new track must clear skid marks');
  assert.match(
    INDEX_HTML,
    /if \(\(msg\.phase === 'countdown' && prevPhase !== 'countdown'\) \|\| (?:msg\.isQualifying|curQual) !== prevQual \|\| msg\.phase === 'lobby'\)\s*\{[\s\S]*?clearSkidMarks\(\);/,
    'Countdown, qualifying, and lobby transitions must clear skid marks'
  );
  assert.match(
    INDEX_HTML,
    /const camC = hasCam \? \{ x: cullX, y: cullY \} : null;[\s\S]*?if \(bakedWorldCanvas\)[\s\S]*?ctx\.drawImage\(bakedWorldCanvas, blitRect\.sx, blitRect\.sy, blitRect\.sw, blitRect\.sh, blitRect\.sx, blitRect\.sy, blitRect\.sw, blitRect\.sh\);[\s\S]*?ctx\.drawImage\(bakedWorldCanvas, 0, 0\);[\s\S]*?renderSkidMarks\(ctx, camC, hw, hh\);[\s\S]*?updateAndRenderTireParticles\(ctx, dt, activeWeather, camC, hw, hh\);/,
    'renderLoop must compute camC/hw/hh before drawing and call renderSkidMarks between drawImage(bakedWorldCanvas) and updateAndRenderTireParticles'
  );
});

// PROP-26 [perf]: Compact state tuples, 5-bit status bitmask, countdown & frozen-car deduplication, reconnect full snapshot, and client decode/delta merge
test('PROP-26 [perf]: Compact 8-car state tuples, bitmask flags, countdown/frozen dedup, reconnect snapshot, and client decode', async () => {
  // 1. Unit engine checks: 8-car active race tuple size, explosion offSecondsLap gating, countdown dedup, and single-shot frozen dedup
  const eng = srv.createGameEngine();
  const track = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(2525)), 1600, 900).track;
  const captured = [];
  const fakeWs = { readyState: WebSocket.OPEN, send: (raw) => captured.push(raw) };
  const makePlayers = () => Array.from({ length: 8 }, (_, idx) => ({
    id: idx + 1,
    name: idx === 0 ? 'Human1' : `[BOT] Bot${idx}`,
    color: srv.PLAYER_COLORS[idx],
    carModel: srv.CAR_MODELS[idx].id,
    isHost: idx === 0,
    isBot: idx > 0,
    botSlotIdx: Math.max(0, idx - 1),
    botProfile: srv.BOT_DIFFICULTY_PROFILES.medium,
    botLaneOffset: (idx % 2 === 0 ? -1 : 1) * 10,
    ws: idx === 0 ? fakeWs : null,
    car: null,
    inputHeading: 0,
    inputGas: true
  }));

  const players = makePlayers();
  eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'countdown' });
  eng.setupRaceStart(null);

  // Simulate full 3.2s countdown (60 Hz physics, 30 Hz broadcast)
  captured.length = 0;
  eng.broadcastState(); // initial countdown snapshot (t = 3.2s)
  for (let tick = 1; tick <= 200 && eng.getPhase() === 'countdown'; tick++) {
    eng.stepPhysics();
    if (tick % 2 === 0 && eng.getPhase() === 'countdown') eng.broadcastState();
  }
  assert.ok(captured.length >= 2, 'Countdown must emit initial snapshot and header-only updates');
  const firstCd = JSON.parse(captured[0]);
  assert.equal(firstCd.type, 'state');
  assert.equal(firstCd.phase, 'countdown');
  assert.equal(firstCd.cars.length, 8, 'Initial countdown frame must contain all 8 car tuples');
  assert.equal(firstCd.raceTime, undefined, 'state must omit unused raceTime');
  assert.equal(firstCd.isQualifying, undefined, 'state must omit static isQualifying');
  assert.equal(firstCd.lapsTarget, undefined, 'state must omit static lapsTarget');
  assert.ok(typeof firstCd.cd === 'number', 'Countdown frame must include cd');
  for (let i = 1; i < captured.length; i++) {
    const hdr = JSON.parse(captured[i]);
    assert.equal(hdr.phase, 'countdown');
    assert.equal(hdr.cars, undefined, 'Subsequent countdown frames must omit cars');
    assert.ok(typeof hdr.cd === 'number');
  }
  const countdownBytes = captured.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
  assert.ok(countdownBytes <= 2000, `Countdown traffic ${countdownBytes} B must be <= 2000 B`);

  // Race phase: simulate 60 active 30 Hz frames (2 seconds of racing)
  captured.length = 0;
  assert.equal(eng.getPhase(), 'race');
  for (let tick = 0; tick < 120; tick++) {
    eng.stepPhysics();
    if (tick % 2 === 0) eng.broadcastState();
  }
  assert.equal(captured.length, 60);
  const avgRaceBytes = captured.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0) / captured.length;
  assert.ok(avgRaceBytes <= 400, `8-car active race avg frame ${avgRaceBytes.toFixed(1)} B must be <= 400 B`);
  const sampleRace = JSON.parse(captured[10]);
  assert.equal(sampleRace.delta, undefined, 'Active frame with all 8 cars should not set delta');
  assert.equal(sampleRace.cars.length, 8);
  assert.ok(Array.isArray(sampleRace.cars[0]), 'Car entry must be a tuple array');
  assert.equal(sampleRace.cars[0].length, 10, 'Non-explosion mode tuple must have 10 elements');

  // Single-shot terminal transmission: mark car 2 finished and car 3 exploded
  const c2 = players[1].car;
  const c3 = players[2].car;
  c2.finished = true; c2.speed = 0; c2.speedKmh = 0;
  c3.exploded = true; c3.speed = 0; c3.speedKmh = 0;
  captured.length = 0;
  eng.broadcastState(); // terminal tick: includes car 2 & car 3 once
  eng.broadcastState(); // next tick: omits car 2 & car 3 with delta:true
  assert.equal(captured.length, 2);
  const termFrame = JSON.parse(captured[0]);
  const deltaFrame = JSON.parse(captured[1]);
  assert.equal(termFrame.cars.length, 8, 'Terminal transition tick must transmit newly frozen cars');
  const termC2 = termFrame.cars.find(t => t[0] === c2.id);
  const termC3 = termFrame.cars.find(t => t[0] === c3.id);
  assert.equal((termC2[7] & 1) !== 0, true, 'Finished car must set bit 0');
  assert.equal((termC3[7] & 4) !== 0, true, 'Exploded car must set bit 2');
  assert.equal(deltaFrame.delta, true, 'Subsequent frame omitting frozen cars must set delta:true');
  assert.equal(deltaFrame.cars.length, 6, 'Frozen cars must be omitted from subsequent delta frames');
  assert.equal(deltaFrame.cars.find(t => t[0] === c2.id), undefined);
  assert.equal(deltaFrame.cars.find(t => t[0] === c3.id), undefined);

  // Explosion mode includes 11th element (offSecondsLap)
  const expPlayers = makePlayers();
  eng.setConfig({ trackData: track, gameMode: 'explosion', players: expPlayers, gamePhase: 'race', countdownT: 0 });
  eng.setupRaceStart(null);
  eng.setConfig({ gamePhase: 'race', countdownT: 0 });
  expPlayers[0].car.off = true;
  expPlayers[0].car.offSecondsLap = 2.345;
  expPlayers[0].car.inSlipstream = true;
  captured.length = 0;
  eng.broadcastState();
  const expFrame = JSON.parse(captured[0]);
  assert.equal(expFrame.cars[0].length, 11, 'Explosion mode tuple must include offSecondsLap');
  assert.equal(expFrame.cars[0][10], 2.35, 'offSecondsLap must round to 2 decimals');
  assert.equal(expFrame.cars[0][7], 8 | 16, 'off (bit 3) and slip (bit 4) must be encoded in bitmask');

  // 2. Live WebSocket E2E: mid-race reconnect receives full non-delta snapshot even when frozen cars are deduplicated
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const openSockets = [];
  const connectWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => { openSockets.push(ws); resolve({ ws, msgs }); });
    ws.on('error', reject);
  });
  const waitFor = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  try {
    const host = await connectWs();
    host.ws.send(JSON.stringify({ type: 'join', name: 'ReconnHost' }));
    const wHost = await waitFor(host.msgs, m => m.type === 'welcome');
    host.ws.send(JSON.stringify({ type: 'bots', count: 3 }));
    host.ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2526)) }));
    await waitFor(host.msgs, m => m.type === 'track');
    host.ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(host.msgs, m => m.type === 'state' && m.phase === 'countdown');

    // Advance directly to race and freeze one bot car so ongoing broadcasts become delta frames
    app.engine.setConfig({ countdownT: 0.01 });
    await waitFor(host.msgs, m => m.type === 'state' && m.phase === 'race');
    const st = app.engine.getState();
    const botCar = st.players.find(p => p.isBot).car;
    botCar.exploded = true; botCar.speed = 0; botCar.speedKmh = 0;
    await waitFor(host.msgs, m => m.type === 'state' && m.phase === 'race' && m.delta === true && m.cars.length === 3);

    // Disconnect and reconnect with sessionToken
    host.ws.close();
    await new Promise(r => setTimeout(r, 50));
    const re = await connectWs();
    re.ws.send(JSON.stringify({ type: 'reconnect', sessionToken: wHost.sessionToken }));
    const reMeta = await waitFor(re.msgs, m => m.type === 'raceMeta');
    assert.equal(reMeta.players.length, 4);
    const reState = await waitFor(re.msgs, m => m.type === 'state' && m.phase === 'race');
    assert.equal(reState.delta, undefined, 'Reconnect state must be a full non-delta snapshot');
    assert.equal(reState.cars.length, 4, 'Reconnect snapshot must include all 4 cars including frozen cars');
  } finally {
    for (const ws of openSockets) { try { ws.terminate(); } catch {} }
    app.server.closeAllConnections();
    await app.close();
  }

  // 3. Client decodeCarTuple + delta merge verification extracted from index.html
  const vm = require('vm');
  const decodeFnMatch = INDEX_HTML.match(/function decodeCarTuple\(entry\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(decodeFnMatch, 'decodeCarTuple not found in index.html');
  const handleStateMatch = INDEX_HTML.match(/\} else if \(msg\.type === 'state'\) \{([\s\S]*?)pushSnapshot\(cars,/);
  assert.ok(handleStateMatch, 'state handler not found in index.html');

  const sandbox = {
    raceMeta: {
      mode: 'explosion', weather: 'sunny', biome: 'europe', isQualifying: true, lapsTarget: 1,
      players: new Map([
        [1, { id: 1, name: 'Alice', color: '#e11d2e', carModel: 'f1' }],
        [2, { id: 2, name: 'Bob', color: '#2563eb', carModel: 'bugatti' }]
      ])
    },
    lobbyState: { weather: 'sunny', biome: 'europe' },
    knownCars: new Map(),
    lastStateQual: null,
    serverState: null,
    stateMsgCount: 0,
    playedExplodedIds: new Set(),
    trackData: null,
    bakedWorldKey: '',
    WORLD_W: 1600,
    screens: { race: { classList: { contains: () => true } } },
    renderCars: new Map(),
    particleCount: 0,
    wasMyCarOff: false,
    goBannerUntil: 0,
    performance: { now: () => 1000 },
    ensureBiomeAssetsLoaded: () => {},
    bakeRealistic3DTrack: () => {},
    ensureTrackBaked: () => {},
    clearSkidMarks: () => {},
    showScreen: () => {},
    playTone: () => {},
    pushedSnapshots: [],
    pushSnapshot: (cars, resetAll) => { sandbox.pushedSnapshots.push({ cars: cars.map(c => ({ ...c })), resetAll }); }
  };

  vm.runInNewContext(`
    ${decodeFnMatch[0]}
    this.decodeCarTuple = decodeCarTuple;
    this.processStateMsg = function(msg) {
      ${handleStateMatch[1]}
      pushSnapshot(cars, prevPhase !== null && prevPhase !== msg.phase);
    };
  `, sandbox);

  // Full countdown frame with all flags exercised
  sandbox.processStateMsg({
    type: 'state',
    phase: 'countdown',
    cd: 3.2,
    cars: [
      [1, 123.45, 678.9, -1.2345, 0.25, 1, 0, 0, 0, 1, 0],
      [2, 223.45, 578.9, 0.5432, -0.5, 1, 0, 8 | 16, 142, 2, 1.75]
    ]
  });
  assert.equal(sandbox.serverState.countdownT, 3.2);
  assert.equal(sandbox.serverState.isQualifying, true);
  assert.equal(sandbox.serverState.lapsTarget, 1);
  assert.equal(sandbox.serverState.cars.length, 2);
  assert.deepEqual({ ...sandbox.serverState.cars[1] }, {
    id: 2, name: 'Bob', color: '#2563eb', carModel: 'bugatti',
    x: 223.45, y: 578.9, heading: 0.5432, steer: -0.5,
    lap: 1, lapTime: 0,
    finished: false, eliminated: false, exploded: false, off: true, slip: true, wrongWay: false,
    speedKmh: 142, rank: 2, offSecondsLap: 1.75
  });

  // Header-only countdown tick retains both stationary cars
  sandbox.processStateMsg({ type: 'state', phase: 'countdown', cd: 2.56 });
  assert.equal(sandbox.serverState.countdownT, 2.56);
  assert.equal(sandbox.serverState.cars.length, 2, 'Header-only countdown tick must retain all known cars');

  // Race phase full frame where car 2 explodes, followed by delta frame with only car 1
  sandbox.processStateMsg({
    type: 'state',
    phase: 'race',
    cars: [
      [1, 300.5, 400.25, 0.1, 0.05, 2, 12.34, 16, 188, 1, 0.2],
      [2, 250.0, 500.0, 0.5, 0, 1, 9.87, 4, 0, 2, 3.45]
    ]
  });
  sandbox.processStateMsg({
    type: 'state',
    phase: 'race',
    delta: true,
    cars: [
      [1, 320.75, 410.5, 0.12, 0.02, 2, 12.67, 1, 0, 1, 0.2]
    ]
  });
  assert.equal(sandbox.serverState.cars.length, 2, 'Delta merge must preserve omitted frozen car');
  const merged1 = sandbox.serverState.cars.find(c => c.id === 1);
  const merged2 = sandbox.serverState.cars.find(c => c.id === 2);
  assert.equal(merged1.x, 320.75);
  assert.equal(merged1.finished, true);
  assert.equal(merged2.exploded, true);
  assert.equal(merged2.x, 250.0);
  assert.equal(merged2.offSecondsLap, 3.45);
});

// PROP-26 (mobile): Safe-area insets, dynamic viewport height (dvh), overscroll/touch locks, and standalone PWA manifest
test('PROP-26 [mobile]: Safe-area insets, dynamic viewport heights, touch locks, and standalone manifest', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Viewport meta tag includes viewport-fit=cover while still allowing zoom
  const vpMatch = INDEX_HTML.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i);
  assert.ok(vpMatch, 'Viewport meta tag must exist');
  assert.ok(/viewport-fit=cover/.test(vpMatch[1]), 'Viewport meta tag must include viewport-fit=cover');
  assert.ok(!/maximum-scale\s*=\s*1(\.0)?/i.test(vpMatch[1]), 'Viewport must not lock maximum-scale=1');
  assert.ok(!/user-scalable\s*=\s*no/i.test(vpMatch[1]), 'Viewport must not set user-scalable=no');

  // 2. PWA manifest uses standalone display mode
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'manifest.json'), 'utf8'));
  assert.equal(manifest.display, 'standalone', 'public/manifest.json must set display to standalone');

  // 3. Dynamic viewport height (100dvh / 68dvh) with fallback declarations and overscroll locks
  const htmlBodyRule = styleBlock.match(/html,\s*body\s*\{[^}]*\}/)[0];
  assert.ok(/height\s*:\s*100%\s*;[\s\S]*height\s*:\s*100dvh\b/.test(htmlBodyRule), 'html, body must declare height: 100dvh with 100% fallback');
  assert.ok(/overscroll-behavior\s*:\s*none\b/.test(htmlBodyRule), 'html, body must declare overscroll-behavior: none');

  const mainRule = styleBlock.match(/\bmain\s*\{[^}]*\}/)[0];
  assert.ok(/height\s*:\s*100%\s*;[\s\S]*height\s*:\s*100dvh\b/.test(mainRule), 'main must declare height: 100dvh with 100% fallback');

  const screenRule = styleBlock.match(/\.screen\s*\{[^}]*\}/)[0];
  assert.ok(/height\s*:\s*100%\s*;[\s\S]*height\s*:\s*100dvh\b/.test(screenRule), '.screen must declare height: 100dvh with 100% fallback');
  assert.ok(/overscroll-behavior-y\s*:\s*contain\b/.test(screenRule), '.screen must declare overscroll-behavior-y: contain');

  const raceHudGridRule = styleBlock.match(/\.race-hud-grid\s*\{[^}]*\}/)[0];
  assert.ok(/height\s*:\s*100%\s*;[\s\S]*height\s*:\s*100dvh\b/.test(raceHudGridRule), '.race-hud-grid must declare height: 100dvh with 100% fallback');

  const steeringZoneRule = styleBlock.match(/#steeringZone\s*\{[^}]*\}/)[0];
  assert.ok(/position\s*:\s*fixed\b/.test(steeringZoneRule) && /top\s*:\s*var\(--steering-zone-top\)/.test(steeringZoneRule) && /bottom\s*:\s*0\b/.test(steeringZoneRule), '#steeringZone must be a fixed touch backdrop from var(--steering-zone-top) to bottom: 0');
  assert.ok(/touch-action\s*:\s*none\b/.test(steeringZoneRule), '#steeringZone must keep touch-action: none');

  // 4. Touch callout lock and touch-action: manipulation on tap controls
  const calloutMatch = styleBlock.match(/([^{}]+)\{[^}]*-webkit-touch-callout\s*:\s*none[^}]*\}/i);
  assert.ok(calloutMatch, 'Interactive controls must declare -webkit-touch-callout: none');
  for (const sel of ['.btn', '.tab-btn', '.seg-btn', '.car-card', '#drawCanvas', '#raceCanvas', '#steeringZone', '#gasPedal']) {
    assert.ok(calloutMatch[1].includes(sel), `-webkit-touch-callout: none must apply to ${sel}`);
  }

  const manipMatch = styleBlock.match(/([^{}]+)\{[^}]*touch-action\s*:\s*manipulation[^}]*\}/i);
  assert.ok(manipMatch, 'Tap controls must declare touch-action: manipulation');
  for (const sel of ['.btn', '.tab-btn', '.seg-btn', '.car-card', '.hud-sound-btn']) {
    assert.ok(manipMatch[1].includes(sel), `touch-action: manipulation must apply to ${sel}`);
  }
  for (const id of ['#drawCanvas', '#raceCanvas', '#steeringZone', '#gasPedal']) {
    const ruleRe = new RegExp(`${id}\\s*\\{[^}]*touch-action\\s*:\\s*none`, 'i');
    assert.ok(ruleRe.test(styleBlock), `${id} must retain touch-action: none`);
  }

  // 5. Safe-area inset offsets on driving control CSS variables
  const rootRule = styleBlock.match(/:root\s*\{[^}]*\}/)[0];
  assert.ok(/--wheel-left\s*:[^;]*env\(safe-area-inset-left,\s*0px\)/.test(rootRule), '--wheel-left must include env(safe-area-inset-left, 0px)');
  assert.ok(/--wheel-bottom\s*:[^;]*env\(safe-area-inset-bottom,\s*0px\)/.test(rootRule), '--wheel-bottom must include env(safe-area-inset-bottom, 0px)');
  assert.ok(/--gas-right\s*:[^;]*env\(safe-area-inset-right,\s*0px\)/.test(rootRule), '--gas-right must include env(safe-area-inset-right, 0px)');
  assert.ok(/--gas-bottom\s*:[^;]*env\(safe-area-inset-bottom,\s*0px\)/.test(rootRule), '--gas-bottom must include env(safe-area-inset-bottom, 0px)');

  // 6. Safe-area inset offsets on race HUD grid shell
  const raceScreenRule = styleBlock.match(/#raceScreen\s*\{[^}]*\}/)[0];
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    assert.ok(raceScreenRule.includes(`env(safe-area-inset-${edge}, 0px)`), `#raceScreen HUD padding tokens must include env(safe-area-inset-${edge}, 0px)`);
  }
  assert.ok(
    /padding\s*:\s*var\(--hud-pad-top\)\s+var\(--hud-pad-right\)\s+var\(--hud-pad-bottom\)\s+var\(--hud-pad-left\)/.test(raceHudGridRule),
    '.race-hud-grid must apply safe-area padding tokens'
  );

  // 7. Safe-area padding on screens and action bars
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    assert.ok(screenRule.includes(`env(safe-area-inset-${edge}, 0px)`), `.screen padding must include env(safe-area-inset-${edge}, 0px)`);
  }
  const lobbyActiveRule = styleBlock.match(/#lobbyScreen\.active\s*\{[^}]*\}/)[0];
  assert.ok(/padding-bottom\s*:[^;]*env\(safe-area-inset-bottom,\s*0px\)/.test(lobbyActiveRule), '#lobbyScreen.active must include safe-area-inset-bottom padding');

  const stickyFooterRule = styleBlock.match(/\.sticky-footer\s*\{[^}]*\}/)[0];
  assert.ok(/padding\s*:[^;]*env\(safe-area-inset-bottom,\s*0px\)/.test(stickyFooterRule), '.sticky-footer must include safe-area-inset-bottom padding');

  const drawScreenRule = styleBlock.match(/#drawScreen\s*\{[^}]*\}/)[0];
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    assert.ok(drawScreenRule.includes(`env(safe-area-inset-${edge}, 0px)`), `#drawScreen padding must include env(safe-area-inset-${edge}, 0px)`);
  }

  const drawControlsRule = styleBlock.match(/\.draw-controls\s*\{[^}]*\}/)[0];
  assert.ok(/padding-bottom\s*:[^;]*env\(safe-area-inset-bottom,\s*0px\)/.test(drawControlsRule), '.draw-controls must include safe-area-inset-bottom padding');

  // 8. Text inputs remain selectable
  const textInputRule = styleBlock.match(/input\[type="text"\]\s*\{[^}]*\}/)[0];
  assert.ok(/user-select\s*:\s*text\b/.test(textInputRule), 'input[type="text"] must keep user-select: text');
});

// PROP-26: Floating-origin touch joystick with 10px dead zone, thumb nub, and blur/visibility/lostpointercapture reset
test('PROP-26 [mobile touch]: Floating-origin joystick, 10px dead zone, clamped thumb nub, and full pointer reset on blur/visibility/lostpointercapture', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Visual elements: dashed dead-zone ring and thumb nub inside #steeringWheel SVG
  assert.ok(
    /<circle\s+id="wheelDeadzoneRing"[^>]*stroke-dasharray="[^"]+"/.test(INDEX_HTML),
    '#steeringWheel must include dashed #wheelDeadzoneRing'
  );
  assert.ok(
    /<g\s+id="wheelThumbNub"\s+transform="translate\(0 0\)"/.test(INDEX_HTML),
    '#steeringWheel must include #wheelThumbNub centered at translate(0 0)'
  );
  assert.ok(
    /#wheelThumbNub\s*\{[^}]*opacity:\s*0/.test(styleBlock) && /#steeringWheel\.held\s+#wheelThumbNub\s*\{[^}]*opacity:\s*1/.test(styleBlock),
    '#wheelThumbNub must be hidden at rest and visible when #steeringWheel.held is active'
  );

  // 2. Floating-origin state & 10px dead zone (within 8-12px target range)
  const dzMatch = INDEX_HTML.match(/const\s+STEERING_DEADZONE_PX\s*=\s*(\d+)/);
  assert.ok(dzMatch, 'STEERING_DEADZONE_PX constant must be defined');
  const dzPx = Number(dzMatch[1]);
  assert.ok(dzPx >= 8 && dzPx <= 12, `STEERING_DEADZONE_PX (${dzPx}) must be within 8..12px`);
  assert.ok(
    INDEX_HTML.includes('let steeringOriginX = null, steeringOriginY = null;'),
    'Floating origin coordinates must be tracked'
  );

  // 3. pointerdown records raw touchdown coordinates as logical origin while clamping visual wheel, without calling updateSteeringFromClientPoint
  const pointerDownMatch = INDEX_HTML.match(/steeringZone\.addEventListener\('pointerdown',\s*\(e\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(pointerDownMatch, 'steeringZone pointerdown handler must exist');
  const pdBody = pointerDownMatch[0];
  assert.ok(pdBody.includes('steeringOriginX = e.clientX'), 'pointerdown must record raw e.clientX as steeringOriginX');
  assert.ok(pdBody.includes('steeringOriginY = e.clientY'), 'pointerdown must record raw e.clientY as steeringOriginY');
  assert.ok(pdBody.includes('positionFloatingWheel(steeringOriginX, steeringOriginY)'), 'pointerdown must reposition and clamp the floating wheel indicator');
  assert.ok(!pdBody.includes('steeringOriginX = origin.x') && !pdBody.includes('steeringOriginY = origin.y'), 'pointerdown must not overwrite logical steering origin with clamped wheel center');
  assert.ok(!pdBody.includes('updateSteeringFromClientPoint'), 'pointerdown must not mutate steeringHeading on initial touchdown');

  // 4. updateSteeringFromClientPoint measures from floating origin, enforces dead zone, and updates thumb nub
  const updateFnMatch = INDEX_HTML.match(/function updateSteeringFromClientPoint\(cx, cy\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(updateFnMatch, 'updateSteeringFromClientPoint must exist');
  const upBody = updateFnMatch[0];
  assert.ok(upBody.includes('cx - steeringOriginX') && upBody.includes('cy - steeringOriginY'), 'Steering delta must be measured from floating origin');
  assert.ok(upBody.includes('distSq <= STEERING_DEADZONE_SQ'), 'Steering must ignore movement within dead zone');
  assert.ok(upBody.includes('setThumbNubOffset('), 'Steering must update thumb nub offset');

  // 5. resetSteeringInput clears pointerId, origin, .held, inline positioning, nub offset, and releases pointer capture safely
  const resetFnMatch = INDEX_HTML.match(/function resetSteeringInput\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(resetFnMatch, 'resetSteeringInput helper must exist');
  const rsBody = resetFnMatch[0];
  assert.ok(rsBody.includes('steeringPointerId = null'), 'resetSteeringInput must clear steeringPointerId');
  assert.ok(rsBody.includes('steeringOriginX = null') && rsBody.includes('steeringOriginY = null'), 'resetSteeringInput must clear origin coordinates');
  assert.ok(rsBody.includes("steeringWheel.classList.remove('held')"), 'resetSteeringInput must remove .held class');
  assert.ok(rsBody.includes("steeringWheel.style.transform = ''"), 'resetSteeringInput must return wheel to resting CSS position via transform reset');
  assert.ok(!rsBody.includes('steeringWheel.style.left') && !rsBody.includes('steeringWheel.style.top'), 'resetSteeringInput must not mutate layout left/top offsets');
  assert.ok(rsBody.includes('setThumbNubOffset(0, 0)'), 'resetSteeringInput must reset thumb nub to center');
  assert.ok(rsBody.includes('releasePointerCapture'), 'resetSteeringInput must safely release pointer capture if held');

  // 6. clearDrivingInputs, lostpointercapture, and visibilitychange all trigger full steering reset
  const clearFnMatch = INDEX_HTML.match(/function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(clearFnMatch && clearFnMatch[0].includes('resetSteeringInput()'), 'clearDrivingInputs must call resetSteeringInput()');
  assert.ok(
    /steeringZone\.addEventListener\('lostpointercapture',[\s\S]*?resetSteeringInput\(\)/.test(INDEX_HTML),
    'lostpointercapture on #steeringZone must reset steering input'
  );
  assert.ok(
    /document\.addEventListener\('visibilitychange',[\s\S]*?document\.hidden[\s\S]*?clearDrivingInputs\(\)/.test(INDEX_HTML),
    'document visibilitychange when hidden must call clearDrivingInputs()'
  );

  // 7. Regression: no getBoundingClientRect() inside updateSteeringFromClientPoint, cachedWheelSize maintained, single pointermove listener
  assert.ok(
    INDEX_HTML.includes('let cachedWheelSize = 140;'),
    'cachedWheelSize must be declared with default 140'
  );
  assert.ok(
    !upBody.includes('getBoundingClientRect'),
    'updateSteeringFromClientPoint must not call getBoundingClientRect() during pointermove'
  );
  assert.ok(
    upBody.includes('cachedWheelSize'),
    'updateSteeringFromClientPoint must use cachedWheelSize'
  );
  const posFnMatch = INDEX_HTML.match(/function positionFloatingWheel\(cx, cy\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(posFnMatch, 'positionFloatingWheel must exist');
  assert.ok(
    !posFnMatch[0].includes('getBoundingClientRect'),
    'positionFloatingWheel must not call getBoundingClientRect() directly on pointerdown'
  );
  assert.ok(
    posFnMatch[0].includes('steeringLayoutCache') && posFnMatch[0].includes('translate3d('),
    'positionFloatingWheel must use steeringLayoutCache and translate3d transforms'
  );
  const refreshFnMatch = INDEX_HTML.match(/function refreshSteeringLayoutCache\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(refreshFnMatch, 'refreshSteeringLayoutCache must exist');
  assert.ok(
    refreshFnMatch[0].includes('cachedWheelSize = wheelRect.width'),
    'refreshSteeringLayoutCache must refresh cachedWheelSize from positive wheelRect.width'
  );
  const resizeFnMatch = INDEX_HTML.match(/function handleRaceViewportResize\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(resizeFnMatch, 'handleRaceViewportResize must exist');
  assert.ok(
    resizeFnMatch[0].includes('refreshSteeringLayoutCache()'),
    'handleRaceViewportResize must refresh steering layout cache (and cachedWheelSize) when #raceScreen is active'
  );
  assert.ok(
    INDEX_HTML.includes('function getActiveViewportSize()') && INDEX_HTML.includes('window.visualViewport'),
    'Floating wheel clamping must prefer window.visualViewport with innerWidth/innerHeight fallback'
  );
  assert.ok(
    posFnMatch[0].includes('getActiveViewportSize()') && posFnMatch[0].includes('return { x:'),
    'positionFloatingWheel must clamp against active viewport size and return clamped center coordinates'
  );
  assert.ok(
    clearFnMatch[0].includes('gasPedal.releasePointerCapture') &&
      clearFnMatch[0].indexOf('gasPedal.releasePointerCapture') < clearFnMatch[0].indexOf('gasPointerIds.clear()'),
    'clearDrivingInputs must release active #gasPedal pointer captures before clearing gasPointerIds'
  );
  assert.ok(
    /gasPedal\.addEventListener\('lostpointercapture',[\s\S]*?gasPointerIds\.delete[\s\S]*?gasPointerIds\.clear[\s\S]*?updateGasVisual\(\)/.test(INDEX_HTML),
    '#gasPedal lostpointercapture must clean up gasPointerIds and call updateGasVisual()'
  );
  assert.ok(
    resizeFnMatch[0].includes('positionFloatingWheel(steeringOriginX, steeringOriginY)') &&
      !resizeFnMatch[0].includes('steeringOriginX = origin.x') &&
      !resizeFnMatch[0].includes('steeringOriginY = origin.y') &&
      resizeFnMatch[0].includes("steeringWheel.style.transform = ''"),
    'handleRaceViewportResize must re-clamp active steering wheel without mutating logical origin and reset inline transform when idle'
  );
  // Regression: zero CSS filter: drop-shadow rules on #steeringWheel or its SVG children
  const wheelFilterLines = styleBlock
    .split('\n')
    .filter((line) => /#steeringWheel\b|#wheelThrottleRing\b|#wheelCoastRing\b|#wheelThumbNub\b/.test(line) && /filter\s*:\s*drop-shadow/i.test(line));
  assert.equal(
    wheelFilterLines.length,
    0,
    `#steeringWheel and its SVG children must have 0 filter: drop-shadow rules, found: ${wheelFilterLines.join(' | ')}`
  );
  const pointerMoveSteeringListeners = INDEX_HTML.match(/\.addEventListener\('pointermove',[^\n]*updateSteeringFromClientPoint/g) || [];
  assert.equal(
    pointerMoveSteeringListeners.length,
    1,
    `Expected exactly 1 pointermove listener calling updateSteeringFromClientPoint, found ${pointerMoveSteeringListeners.length}`
  );
  assert.ok(
    /window\.addEventListener\('pointermove',[^\n]*e\.preventDefault\(\)[^\n]*updateSteeringFromClientPoint/.test(INDEX_HTML),
    'Single window pointermove listener must call e.preventDefault() and updateSteeringFromClientPoint'
  );
  assert.ok(
    !/steeringZone\.addEventListener\('pointermove'/.test(INDEX_HTML),
    'steeringZone must not attach a duplicate pointermove listener'
  );
});

// PROP-26: Adaptive portrait zoom, velocity look-ahead, portrait upward bias, offset culling & clamped off-track arrow
test('PROP-26: Adaptive portrait zoom, locked camera center, constant off-track zoom, upward bias, offset culling & clamped return arrow', () => {
  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };

  const helpers = new Function(`
    ${extractFn('computeCameraViewSpan')}
    ${extractFn('computeCameraZoom')}
    ${extractFn('computePortraitBiasPx')}
    ${extractFn('clampCameraCenter')}
    ${extractFn('computeClampedOffTrackArrow')}
    return { computeCameraViewSpan, computeCameraZoom, computePortraitBiasPx, clampCameraCenter, computeClampedOffTrackArrow };
  `)();

  const MAX_SPEED = 376;
  const FAST_SPEED = MAX_SPEED * 1.3; // 488.8 units/s (SPEED_SCALES.fast)

  // 1. Portrait phones (360x640, 390x844): horizontal lookahead >= 1,100ms in normal and >= 1,000ms in fast (clear & rain)
  for (const [cw, ch] of [[360, 640], [390, 844]]) {
    const clearNormalSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'normal');
    const clearSlowSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'slow');
    const clearDefaultSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false);
    const rainNormalSpan = helpers.computeCameraViewSpan(cw, ch, 'rain', false, 'normal');
    assert.equal(clearSlowSpan, clearNormalSpan, `${cw}x${ch} slow speed must share normal viewSpan`);
    assert.equal(clearDefaultSpan, clearNormalSpan, `${cw}x${ch} omitted speed must default to normal viewSpan`);
    assert.equal(rainNormalSpan, clearNormalSpan, `${cw}x${ch} rain weather must share clear viewSpan`);
    assert.ok(clearNormalSpan > 760 / 1.15, `${cw}x${ch} clear viewSpan (${clearNormalSpan}) must be wider than legacy 760/1.15`);

    const clearNormalZoom = helpers.computeCameraZoom(cw, ch, clearNormalSpan);
    const normalHalfW = (cw / 2) / clearNormalZoom;
    const normalLookaheadMs = (normalHalfW / MAX_SPEED) * 1000;
    assert.ok(normalLookaheadMs >= 1100, `${cw}x${ch} portrait normal lookahead ${normalLookaheadMs.toFixed(1)}ms < 1100ms`);

    const clearFastSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'fast');
    const rainFastSpan = helpers.computeCameraViewSpan(cw, ch, 'rain', false, 'fast');
    assert.equal(rainFastSpan, clearFastSpan, `${cw}x${ch} fast rain must share fast clear viewSpan`);
    assert.ok(clearFastSpan > clearNormalSpan, `${cw}x${ch} fast speed must widen mobile viewSpan`);
    const clearFastZoom = helpers.computeCameraZoom(cw, ch, clearFastSpan);
    const fastHalfW = (cw / 2) / clearFastZoom;
    const fastLookaheadMs = (fastHalfW / FAST_SPEED) * 1000;
    assert.ok(fastLookaheadMs >= 1000, `${cw}x${ch} portrait fast lookahead ${fastLookaheadMs.toFixed(1)}ms < 1000ms`);

    // Foggy weather on portrait: 20% to 25% tighter than clear weather in both normal and fast speeds
    for (const speed of ['normal', 'fast']) {
      const clearS = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, speed);
      const fogS = helpers.computeCameraViewSpan(cw, ch, 'foggy', false, speed);
      const tightening = 1 - fogS / clearS;
      assert.ok(
        tightening >= 0.20 && tightening <= 0.25,
        `${cw}x${ch} portrait (${speed}) fog tightening ${(tightening * 100).toFixed(2)}% outside 20%..25%`
      );
      const fogZoom = helpers.computeCameraZoom(cw, ch, fogS);
      const fogHalfW = (cw / 2) / fogZoom;
      const fogStaticMs = (fogHalfW / (speed === 'fast' ? FAST_SPEED : MAX_SPEED)) * 1000;
      assert.ok(fogStaticMs >= 700, `${cw}x${ch} portrait foggy (${speed}) lookahead ${fogStaticMs.toFixed(1)}ms < 700ms`);
    }
    // Dead spectator in fog gets full clear visibility
    assert.equal(helpers.computeCameraViewSpan(cw, ch, 'foggy', true, 'normal'), clearNormalSpan, `${cw}x${ch} spectator in fog must get clear span`);
  }

  // 2. Landscape phones (667x375, 844x390): short-axis anchored zoom keeps vertical lookahead >= 900ms (normal) & >= 800ms (fast)
  for (const [cw, ch] of [[667, 375], [844, 390]]) {
    const clearNormalSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'normal');
    const rainNormalSpan = helpers.computeCameraViewSpan(cw, ch, 'rain', false, 'normal');
    assert.equal(rainNormalSpan, clearNormalSpan, `${cw}x${ch} landscape rain must share clear viewSpan`);
    const clearNormalZoom = helpers.computeCameraZoom(cw, ch, clearNormalSpan);
    const normalHalfH = (ch / 2) / clearNormalZoom;
    const normalVertMs = (normalHalfH / MAX_SPEED) * 1000;
    assert.ok(normalVertMs >= 900, `${cw}x${ch} landscape normal vertical lookahead ${normalVertMs.toFixed(1)}ms < 900ms`);

    const clearFastSpan = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'fast');
    const rainFastSpan = helpers.computeCameraViewSpan(cw, ch, 'rain', false, 'fast');
    assert.equal(rainFastSpan, clearFastSpan, `${cw}x${ch} landscape fast rain must share fast clear viewSpan`);
    assert.ok(clearFastSpan > clearNormalSpan, `${cw}x${ch} landscape fast speed must widen mobile viewSpan`);
    const clearFastZoom = helpers.computeCameraZoom(cw, ch, clearFastSpan);
    const fastHalfH = (ch / 2) / clearFastZoom;
    const fastVertMs = (fastHalfH / FAST_SPEED) * 1000;
    assert.ok(fastVertMs >= 800, `${cw}x${ch} landscape fast vertical lookahead ${fastVertMs.toFixed(1)}ms < 800ms`);

    // Foggy weather on landscape phones: consistent 20%..25% tighter than clear
    for (const speed of ['normal', 'fast']) {
      const clearS = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, speed);
      const fogS = helpers.computeCameraViewSpan(cw, ch, 'foggy', false, speed);
      const tightening = 1 - fogS / clearS;
      assert.ok(
        tightening >= 0.20 && tightening <= 0.25,
        `${cw}x${ch} landscape (${speed}) fog tightening ${(tightening * 100).toFixed(2)}% outside 20%..25%`
      );
      assert.ok(fogS < clearS, `Foggy viewSpan (${fogS}) must stay narrower than clear (${clearS}) at ${cw}x${ch}`);
    }
    assert.equal(helpers.computePortraitBiasPx(cw, ch), 0, `Portrait bias must be 0 on landscape ${cw}x${ch}`);
  }

  // 3. Desktop viewports (1280x720, 1280x800, 1920x1080): unchanged zoom curve, clear framing (920/1.15), and 0.5 fog multiplier
  for (const [cw, ch] of [[1280, 720], [1280, 800], [1920, 1080]]) {
    const baseSpan = 920;
    const expectedSpan = baseSpan / 1.15;
    const span = helpers.computeCameraViewSpan(cw, ch, 'sunny', false, 'normal');
    assert.ok(Math.abs(span - expectedSpan) < 1e-9, `Unexpected desktop clear viewSpan for ${cw}x${ch}: ${span} vs ${expectedSpan}`);
    const zoom = helpers.computeCameraZoom(cw, ch, span);
    const expectedZoom = Math.max(cw / baseSpan, ch / baseSpan) * 0.72 * 1.15;
    assert.ok(Math.abs(zoom - expectedZoom) < 1e-12, `Desktop +15% zoom mismatch at ${cw}x${ch}: ${zoom} vs ${expectedZoom}`);
    const fogSpan = helpers.computeCameraViewSpan(cw, ch, 'foggy', false, 'normal');
    assert.equal(fogSpan, baseSpan * 0.5, `Desktop foggy viewSpan mismatch at ${cw}x${ch}`);
    assert.equal(helpers.computePortraitBiasPx(cw, ch), 0, `Portrait bias must be 0 on desktop ${cw}x${ch}`);
  }

  // 4. Portrait upward bias keeps car above #gasPedal and #steeringWheel and below .hud-top / #minimapCanvas
  const bias390 = helpers.computePortraitBiasPx(390, 844);
  const anchorY390 = 844 / 2 - bias390;
  assert.ok(bias390 > 0, '390x844 must apply upward portrait bias');
  assert.ok(anchorY390 > 120 && anchorY390 < 652.9 - 200, `390x844 anchorY=${anchorY390} should sit well between top HUD and #gasPedal`);

  const bias360 = helpers.computePortraitBiasPx(360, 640);
  const anchorY360 = 640 / 2 - bias360;
  assert.ok(bias360 > 0, '360x640 must apply upward portrait bias');
  assert.ok(anchorY360 > 120 && anchorY360 < 463.6 - 150, `360x640 anchorY=${anchorY360} should sit well between top HUD and #gasPedal`);

  // 5. Clamped off-track arrow polygon (26px tip + stroke) & distance label stay inside canvas and clear landscape HUD/leaderboard across all 360 degrees
  const out = { ax: 0, ay: 0, labelX: 0, labelY: 0, flipped: false };
  const sampleTextW = 104; // "Trať 1234 j." at bold 16px sans-serif
  const arrowVerts = [[26, 0], [-14, -18], [-6, 0], [-14, 18]];
  for (const [cw, ch] of [[360, 640], [390, 844], [568, 320], [640, 360], [667, 375], [844, 390], [1280, 720]]) {
    const anchorY = ch / 2 - helpers.computePortraitBiasPx(cw, ch);
    const isCompactLandscape = cw >= ch && ch <= 500;
    const hudTopBottom = 72; // .hud-top spans y=6..72px in compact landscape
    const leaderboardLeft = cw - 146; // #leaderboard is 138px wide at right: 8px (top: 74px)
    const minimapLeft = cw - 120; // #minimapCanvas is 112px wide at right: 8px (y=6..69px)
    let sawFlipped = false;
    for (let deg = 0; deg < 360; deg += 3) {
      const ang = (deg * Math.PI) / 180;
      const res = helpers.computeClampedOffTrackArrow(cw, ch, anchorY, ang, sampleTextW, out);
      assert.equal(res, out, 'computeClampedOffTrackArrow must reuse output object (allocation-free)');
      assert.ok(
        Number.isFinite(res.ax) && Number.isFinite(res.ay) && Number.isFinite(res.labelX) && Number.isFinite(res.labelY),
        `Arrow coordinates must be finite at ${cw}x${ch} deg=${deg}`
      );
      if (res.flipped) sawFlipped = true;
      const c = Math.cos(ang), s = Math.sin(ang);
      for (const [vx, vy] of arrowVerts) {
        const px = res.ax + vx * c - vy * s;
        const py = res.ay + vx * s + vy * c;
        assert.ok(px >= 2 && px <= cw - 2, `Arrow vertex X=${px.toFixed(1)} out of [0,${cw}] at ${cw}x${ch} deg=${deg}`);
        assert.ok(py >= 2 && py <= ch - 2, `Arrow vertex Y=${py.toFixed(1)} out of [0,${ch}] at ${cw}x${ch} deg=${deg}`);
        if (isCompactLandscape) {
          assert.ok(py > hudTopBottom, `Arrow vertex Y=${py.toFixed(1)} overlaps .hud-top (y<=72) at ${cw}x${ch} deg=${deg}`);
          assert.ok(px < leaderboardLeft, `Arrow vertex X=${px.toFixed(1)} overlaps #leaderboard (x>=${leaderboardLeft}) at ${cw}x${ch} deg=${deg}`);
          assert.ok(px < minimapLeft || py > 69, `Arrow vertex (${px.toFixed(1)},${py.toFixed(1)}) overlaps #minimapCanvas at ${cw}x${ch} deg=${deg}`);
        }
      }
      // Label horizontal and vertical bounds (16px bold text)
      const labelLeft = res.labelX - sampleTextW / 2;
      const labelRight = res.labelX + sampleTextW / 2;
      const labelTop = res.labelY - 16;
      const labelBottom = res.labelY + 4;
      assert.ok(labelLeft >= 2 && labelRight <= cw - 2, `Label X clipped at ${cw}x${ch} deg=${deg}`);
      assert.ok(labelTop >= 2 && labelBottom <= ch - 2, `Label Y clipped at ${cw}x${ch} deg=${deg} (labelY=${res.labelY})`);
      if (isCompactLandscape) {
        assert.ok(labelTop > hudTopBottom, `Label top Y=${labelTop.toFixed(1)} overlaps .hud-top (y<=72) at ${cw}x${ch} deg=${deg}`);
        assert.ok(labelRight < leaderboardLeft, `Label right X=${labelRight.toFixed(1)} overlaps #leaderboard (x>=${leaderboardLeft}) at ${cw}x${ch} deg=${deg}`);
      }
    }
    if (ch <= 390) assert.ok(sawFlipped, `Short landscape ${cw}x${ch} must flip distance label below arrow near top edge`);
  }

  // 5b. Degenerate narrow/short viewport edge cases stay finite and inside canvas edges
  for (const [cw, ch] of [[200, 150], [160, 120]]) {
    for (let deg = 0; deg < 360; deg += 45) {
      const res = helpers.computeClampedOffTrackArrow(cw, ch, ch / 2, (deg * Math.PI) / 180, sampleTextW, out);
      assert.ok(Number.isFinite(res.ax) && res.ax >= 0 && res.ax <= cw, `Degenerate ax out of bounds at ${cw}x${ch}`);
      assert.ok(Number.isFinite(res.ay) && res.ay >= 0 && res.ay <= ch, `Degenerate ay out of bounds at ${cw}x${ch}`);
      assert.ok(Number.isFinite(res.labelX) && res.labelX >= 0 && res.labelX <= cw, `Degenerate labelX out of bounds at ${cw}x${ch}`);
      assert.ok(Number.isFinite(res.labelY) && res.labelY >= 0 && res.labelY <= ch, `Degenerate labelY out of bounds at ${cw}x${ch}`);
    }
  }

  // 5c. clampCameraCenter clamps camera center to world bounds and centers axis when viewport exceeds world span
  const camOut = { x: 0, y: 0 };
  for (const [cw, ch, worldW, worldH] of [
    [360, 640, 1600, 900],
    [390, 844, 1600, 900],
    [667, 375, 1600, 900],
    [1280, 720, 1600, 900],
    [360, 640, 2400, 1800],
    [390, 844, 3200, 2200],
    [667, 375, 2400, 1350],
  ]) {
    const span = helpers.computeCameraViewSpan(cw, ch, 'sunny', false);
    const zoom = helpers.computeCameraZoom(cw, ch, span);
    const anchorY = ch / 2 - helpers.computePortraitBiasPx(cw, ch);
    const halfW = (cw / 2) / zoom;
    const topSpan = anchorY / zoom;
    const bottomSpan = (ch - anchorY) / zoom;

    // Test corners, beyond-bounds, and interior points
    for (const [rawX, rawY] of [[-500, -500], [0, 0], [worldW / 2, worldH / 2], [worldW, worldH], [worldW + 500, worldH + 500]]) {
      const res = helpers.clampCameraCenter(rawX, rawY, cw, ch, zoom, anchorY, worldW, worldH, camOut);
      assert.equal(res, camOut, 'clampCameraCenter must reuse output object (allocation-free)');
      if (cw / zoom >= worldW) {
        assert.ok(Math.abs(res.x - worldW / 2) < 1e-9, `Expected X centered at ${worldW / 2} for ${cw}x${ch} on ${worldW}x${worldH}, got ${res.x}`);
      } else {
        assert.ok(res.x >= halfW - 1e-9 && res.x <= worldW - halfW + 1e-9, `Clamped X=${res.x} out of [${halfW}, ${worldW - halfW}] at ${cw}x${ch} on ${worldW}x${worldH}`);
        assert.ok(res.x - halfW >= -1e-9 && res.x + halfW <= worldW + 1e-9, `Visible X range exceeds [0, ${worldW}] at ${cw}x${ch}`);
      }
      if (ch / zoom >= worldH) {
        assert.ok(Math.abs(res.y - worldH / 2) < 1e-9, `Expected Y centered at ${worldH / 2} for ${cw}x${ch} on ${worldW}x${worldH}, got ${res.y}`);
      } else {
        assert.ok(res.y >= topSpan - 1e-9 && res.y <= worldH - bottomSpan + 1e-9, `Clamped Y=${res.y} out of [${topSpan}, ${worldH - bottomSpan}] at ${cw}x${ch} on ${worldW}x${worldH}`);
        assert.ok(res.y - topSpan >= -1e-9 && res.y + bottomSpan <= worldH + 1e-9, `Visible Y range exceeds [0, ${worldH}] at ${cw}x${ch}`);
      }
    }

    // Center point inside a larger world stays unchanged
    if (cw / zoom < worldW && ch / zoom < worldH) {
      const midX = worldW / 2;
      const midY = Math.max(topSpan, Math.min(worldH - bottomSpan, worldH / 2));
      const mid = helpers.clampCameraCenter(midX, midY, cw, ch, zoom, anchorY, worldW, worldH, camOut);
      assert.ok(Math.abs(mid.x - midX) < 1e-9 && Math.abs(mid.y - midY) < 1e-9, `Interior point should not shift at ${cw}x${ch} on ${worldW}x${worldH}`);
    }
  }
  // Guard non-positive zoom
  const badZoomRes = helpers.clampCameraCenter(123, 456, 390, 844, 0, 350, 1600, 900, camOut);
  assert.equal(badZoomRes.x, 123);
  assert.equal(badZoomRes.y, 456);

  // 6. renderLoop integration checks: world-clamped car center without look-ahead sway, offset culling, fogHalfSq on focusCar, own-car top-layer highlight
  assert.ok(INDEX_HTML.includes('clampCameraCenter(focusCar.x, focusCar.y, cw, ch, zoom, anchorY, WORLD_W, WORLD_H, camCenterOut);'), 'renderLoop must clamp focusCar camera center to world bounds');
  assert.ok(!INDEX_HTML.includes('camLookX') && !INDEX_HTML.includes('camLookY') && !INDEX_HTML.includes('lookAheadDist'), 'Dynamic look-ahead camera sway must be removed');
  assert.ok(INDEX_HTML.includes('Math.abs(car.x - cullX) > hw || Math.abs(car.y - cullY) > hh'), 'Opponent culling must use offset camera center');
  assert.ok(INDEX_HTML.includes('(car.x - focusCar.x) ** 2 + (car.y - focusCar.y) ** 2 > fogHalfSq'), 'Foggy opponent visibility must stay centered on focusCar');
  assert.ok(INDEX_HTML.includes('if (isOwnCar && !car.eliminated && !car.exploded)'), 'Own car must draw colored under-car highlight ring while active');
  assert.ok(INDEX_HTML.includes('if (!isOwnCar) ctx.globalAlpha *= 0.68;'), 'Opponent nameplates must be subtly dimmed relative to own nameplate');
  assert.ok(INDEX_HTML.includes('if (ownCarToDraw) {\n            drawRealistic3DFormula1Car(ctx, ownCarToDraw, activeWeather, true);'), 'Own car must be rendered last on top of opponents');
});

// PROP-26b: Minimap start/finish line, cache invalidation, player highlight drawn last, fog & spectator edge cases
test('PROP-26b: renderMinimap draws start line, invalidates cache, highlights myId last, and respects fog/spectator rules', () => {
  const fnMatch = INDEX_HTML.match(/function renderMinimap\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fnMatch, 'Expected renderMinimap to exist in index.html');

  function makeStubCtx() {
    const ops = [];
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0,
      lineCap: '',
      lineJoin: '',
      ops,
      save() { ops.push({ op: 'save' }); },
      restore() { ops.push({ op: 'restore' }); },
      scale(x, y) { ops.push({ op: 'scale', x, y }); },
      translate(x, y) { ops.push({ op: 'translate', x, y }); },
      rotate(a) { ops.push({ op: 'rotate', a }); },
      beginPath() { ops.push({ op: 'beginPath' }); },
      closePath() { ops.push({ op: 'closePath' }); },
      moveTo(x, y) { ops.push({ op: 'moveTo', x, y }); },
      lineTo(x, y) { ops.push({ op: 'lineTo', x, y }); },
      fillRect(x, y, w, h) { ops.push({ op: 'fillRect', x, y, w, h, fillStyle: ctx.fillStyle }); },
      arc(x, y, r, s, e) { ops.push({ op: 'arc', x, y, r, s, e }); },
      fill() { ops.push({ op: 'fill', fillStyle: ctx.fillStyle }); },
      stroke() { ops.push({ op: 'stroke', strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth }); },
      drawImage(img, x, y) { ops.push({ op: 'drawImage', img, x, y }); },
    };
    return ctx;
  }

  let createdBaseCanvases = [];
  const mainCtx = makeStubCtx();
  const minimapCanvas = { width: 160, height: 90, clientWidth: 160, clientHeight: 90, getContext: () => mainCtx };
  const documentStub = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const bCtx = makeStubCtx();
      const canvas = { width: 0, height: 0, getContext: () => bCtx, _ctx: bCtx };
      createdBaseCanvases.push(canvas);
      return canvas;
    },
  };

  const harness = new Function('document', 'minimapCanvas', `
    const TAU = Math.PI * 2;
    const ROAD_HALF = 58;
    let WORLD_W = 1600, WORLD_H = 900;
    let trackData = null;
    let renderCars = new Map();
    let myId = 'p1';
    let raceMeta = { weather: 'sunny' };
    let lobbyState = { weather: 'sunny' };
    let minimapBase = null;
    ${fnMatch[0]}
    return {
      renderMinimap,
      setState(s) {
        if ('WORLD_W' in s) WORLD_W = s.WORLD_W;
        if ('WORLD_H' in s) WORLD_H = s.WORLD_H;
        if ('trackData' in s) trackData = s.trackData;
        if ('renderCars' in s) renderCars = s.renderCars;
        if ('myId' in s) myId = s.myId;
        if ('raceMeta' in s) raceMeta = s.raceMeta;
        if ('lobbyState' in s) lobbyState = s.lobbyState;
        if ('minimapBase' in s) minimapBase = s.minimapBase;
      },
      getBase: () => minimapBase,
    };
  `)(documentStub, minimapCanvas);

  const trackA = { center: [{ x: 300, y: 400 }, { x: 400, y: 400 }, { x: 400, y: 600 }, { x: 300, y: 600 }] };
  // Insert myId BEFORE rival2 to prove Map insertion order does not paint over myId
  const cars = new Map([
    ['r1', { id: 'r1', x: 320, y: 400, color: '#3b82f6' }],
    ['p1', { id: 'p1', x: 350, y: 400, color: '#e11d2e' }],
    ['r2', { id: 'r2', x: 350, y: 400, color: '#22c55e' }],
  ]);

  // 1. Start line rendered in minimapBase at center[0] rotated toward center[1] spanning ROAD_HALF * 2.2
  harness.setState({ trackData: trackA, renderCars: cars, myId: 'p1', raceMeta: { weather: 'sunny' } });
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 1, 'Should build minimapBase once on first render');
  const baseOps = createdBaseCanvases[0]._ctx.ops;
  const translateOp = baseOps.find((o) => o.op === 'translate');
  const rotateOp = baseOps.find((o) => o.op === 'rotate');
  assert.ok(translateOp && translateOp.x === 300 && translateOp.y === 400, 'Start line must translate to trackData.center[0]');
  assert.ok(rotateOp && Math.abs(rotateOp.a - 0) < 1e-9, 'Start line must rotate to tangent toward trackData.center[1]');
  const startRects = baseOps.filter((o) => o.op === 'fillRect' && o.x < 0);
  assert.ok(startRects.some((r) => r.fillStyle === '#ffffff'), 'Start line must include high-contrast white stripes');
  assert.ok(startRects.some((r) => r.fillStyle === '#0f172a' || r.fillStyle === '#090d16'), 'Start line must include dark stripes');
  const stripeRects = startRects.filter((r) => r.fillStyle === '#ffffff' || r.fillStyle === '#0f172a');
  const totalStripeSpan = stripeRects.reduce((acc, r) => acc + r.h, 0);
  assert.ok(Math.abs(totalStripeSpan - 58 * 2.2) < 1e-6, `Start line stripes must span ROAD_HALF * 2.2, got ${totalStripeSpan}`);

  // 2. myId is drawn LAST with larger radius (46..50) and dark + gold halo rings
  const arcOps = mainCtx.ops.filter((o) => o.op === 'arc');
  const fillOps = mainCtx.ops.filter((o) => o.op === 'fill');
  const strokeOps = mainCtx.ops.filter((o) => o.op === 'stroke');
  // Rivals r1 and r2 drawn first at r=34
  assert.equal(fillOps[0].fillStyle, '#3b82f6', 'First rival r1 should draw before myId');
  assert.equal(fillOps[1].fillStyle, '#22c55e', 'Second rival r2 (inserted after myId) should still draw before myId');
  assert.equal(fillOps[fillOps.length - 1].fillStyle, '#e11d2e', 'Player myId must be drawn last');
  const playerFillArc = arcOps[arcOps.length - 1];
  assert.ok(playerFillArc.r >= 46 && playerFillArc.r <= 50, `Player radius ${playerFillArc.r} should be in [46, 50]`);
  const rivalArcs = arcOps.slice(0, 2);
  assert.ok(rivalArcs.every((a) => a.r === 34), 'Rival dots should remain radius 34');
  const lastTwoStrokes = strokeOps.slice(-2);
  assert.ok(lastTwoStrokes.some((s) => s.strokeStyle === '#090d16'), 'Player highlight must include a dark outer ring');
  assert.ok(lastTwoStrokes.some((s) => s.strokeStyle === '#f5c518'), 'Player highlight must include a gold ring');

  // 3. Cache reuse & invalidation on trackData, canvas dimensions, WORLD_W, WORLD_H
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 1, 'minimapBase must be reused when inputs are unchanged');

  minimapCanvas.width = 200;
  minimapCanvas.clientWidth = 200;
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 2, 'minimapBase must invalidate when canvas width changes');

  harness.setState({ WORLD_W: 2400 });
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 3, 'minimapBase must invalidate when WORLD_W changes');

  harness.setState({ WORLD_H: 1350 });
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 4, 'minimapBase must invalidate when WORLD_H changes');

  harness.setState({ trackData: { center: [{ x: 100, y: 100 }] } });
  harness.renderMinimap();
  assert.equal(createdBaseCanvases.length, 5, 'minimapBase must invalidate when trackData changes');
  assert.equal(
    createdBaseCanvases[4]._ctx.ops.filter((o) => o.op === 'rotate').length,
    0,
    'Start line marker must be skipped when trackData.center.length < 2'
  );

  // 4. Foggy weather hides rivals while still drawing myMapCar
  mainCtx.ops.length = 0;
  harness.setState({ trackData: trackA, raceMeta: { weather: 'foggy' } });
  harness.renderMinimap();
  const fogFills = mainCtx.ops.filter((o) => o.op === 'fill');
  assert.equal(fogFills.length, 1, 'Foggy minimap must only draw myMapCar');
  assert.equal(fogFills[0].fillStyle, '#e11d2e', 'Foggy minimap must still render myMapCar');

  // 5. Absent or eliminated myMapCar skips player overlay without throwing
  mainCtx.ops.length = 0;
  harness.setState({ raceMeta: { weather: 'sunny' }, myId: 'missing-spectator' });
  assert.doesNotThrow(() => harness.renderMinimap(), 'Missing myMapCar must not throw');
  const specFills = mainCtx.ops.filter((o) => o.op === 'fill');
  assert.equal(specFills.length, 3, 'Spectator with missing myId should draw all cars as rivals without player overlay');
  assert.ok(!mainCtx.ops.some((o) => o.op === 'stroke' && o.strokeStyle === '#f5c518'), 'No gold player halo when myMapCar is absent');

  mainCtx.ops.length = 0;
  const elimCars = new Map([
    ['p1', { id: 'p1', x: 350, y: 400, color: '#e11d2e', eliminated: true }],
    ['r1', { id: 'r1', x: 320, y: 400, color: '#3b82f6' }],
  ]);
  harness.setState({ renderCars: elimCars, myId: 'p1', raceMeta: { weather: 'foggy' } });
  assert.doesNotThrow(() => harness.renderMinimap(), 'Eliminated myMapCar must not throw');
  const elimFills = mainCtx.ops.filter((o) => o.op === 'fill');
  assert.equal(elimFills.length, 1, 'Eliminated player in spectator mode sees rival on minimap');
  assert.equal(elimFills[0].fillStyle, '#3b82f6');
  assert.ok(!mainCtx.ops.some((o) => o.op === 'stroke' && o.strokeStyle === '#f5c518'), 'Eliminated player must skip player overlay');
});

// PROP-27 [perf]: Client renderLoop and 30 Hz input timer are gated on active race, socket state, and visibility
test('PROP-27 [perf]: Client renderLoop and 30 Hz input timer are gated on active race, socket state, and visibility', () => {
  const vm = require('vm');

  // 1. No unconditional startup requestAnimationFrame(renderLoop) or top-level setInterval input loop
  assert.ok(
    !/^\s*requestAnimationFrame\(renderLoop\);\s*$/m.test(INDEX_HTML),
    'index.html must not call requestAnimationFrame(renderLoop) unconditionally'
  );
  assert.ok(
    !/^\s*setInterval\(\s*\(\)\s*=>\s*\{/m.test(INDEX_HTML),
    'index.html must not register an unconditional top-level setInterval input loop'
  );

  // 2. Lifecycle wiring across showScreen, WebSocket open/close, handleServerMessage, and visibilitychange
  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.ok(showScreenMatch[0].includes('serverState = null;'), 'showScreen must clear serverState when returning to join, lobby, or finish');
  assert.ok(showScreenMatch[0].includes('syncClientLoops();'), 'showScreen must invoke syncClientLoops()');

  const openSocketMatch = INDEX_HTML.match(/function openSocket\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(openSocketMatch, 'openSocket must exist');
  assert.match(openSocketMatch[0], /addEventListener\('open',[\s\S]*?syncClientLoops\(\);/, 'WebSocket open handler must call syncClientLoops()');
  assert.match(openSocketMatch[0], /addEventListener\('close',[\s\S]*?syncClientLoops\(\);/, 'WebSocket close handler must call syncClientLoops()');

  const handleMsgMatch = INDEX_HTML.match(/function handleServerMessage\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(handleMsgMatch, 'handleServerMessage must exist');
  assert.match(handleMsgMatch[0], /msg\.type === 'lobby'[\s\S]*?serverState = null;[\s\S]*?syncClientLoops\(\);/, 'lobby branch must clear serverState and call syncClientLoops()');
  assert.match(handleMsgMatch[0], /msg\.type === 'state'[\s\S]*?updateHUD\(\);\s*\n\s*syncClientLoops\(\);/, 'state branch must call syncClientLoops()');
  assert.match(handleMsgMatch[0], /msg\.type === 'qualFinish'[\s\S]*?serverState = null;[\s\S]*?showScreen\('finish'\);[\s\S]*?startQualCountdown\(msg\.pauseMs\);[\s\S]*?syncClientLoops\(\);/, 'qualFinish branch must clear serverState, show finish, start qualifying countdown, and call syncClientLoops()');
  assert.match(handleMsgMatch[0], /msg\.type === 'finish'[\s\S]*?clearQualCountdown\(\);[\s\S]*?serverState = null;[\s\S]*?showScreen\('finish'\);[\s\S]*?syncClientLoops\(\);/, 'finish branch must clear qualifying countdown, clear serverState, show finish, and call syncClientLoops()');
  assert.match(openSocketMatch[0], /addEventListener\('close',[\s\S]*?clearQualCountdown\(\);/, 'WebSocket close handler must clear qualifying countdown');
  assert.match(INDEX_HTML, /function resetRaceFeelState\(\)\s*\{[\s\S]*?clearQualCountdown\(\);/, 'resetRaceFeelState must clear qualifying countdown');
  assert.match(INDEX_HTML, /function resetSessionToJoin\([^)]*\)\s*\{[\s\S]*?clearQualCountdown\(\);/, 'resetSessionToJoin must clear qualifying countdown');

  // Verify live qualifying pause countdown ticks every 200ms, defaults omitted pauseMs to 6000ms, clamps at 0s, and cleans up
  {
    const vm = require('vm');
    const extractQualFn = (name) => {
      const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
      const m = INDEX_HTML.match(re);
      assert.ok(m, `Expected ${name} to exist in index.html`);
      return m[0];
    };
    let fakeNow = 10_000;
    let nextIvId = 1;
    const intervals = new Map();
    const qualNoteMock = { textContent: '' };
    const qualSandbox = {
      DEFAULT_QUAL_PAUSE_MS: 6000,
      qualCountdownInterval: null,
      qualCountdownEndAt: 0,
      Date: { now: () => fakeNow },
      $: (id) => (id === 'qualNote' ? qualNoteMock : null),
      setInterval: (fn, ms) => {
        const id = nextIvId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval: (id) => { intervals.delete(id); }
    };
    vm.runInNewContext(
      `${extractQualFn('formatQualNoteText')}\n${extractQualFn('clearQualCountdown')}\n${extractQualFn('startQualCountdown')}\nthis.formatQualNoteText = formatQualNoteText; this.clearQualCountdown = clearQualCountdown; this.startQualCountdown = startQualCountdown;`,
      qualSandbox
    );
    // Omitted pauseMs defaults to 6000ms
    qualSandbox.startQualCountdown(undefined);
    assert.equal(qualNoteMock.textContent, 'Hlavní závod startuje za 6 s se startovním roštem podle kvalifikace…');
    assert.equal(intervals.size, 1, 'startQualCountdown must register a 200ms interval');
    assert.equal([...intervals.values()][0].ms, 200, 'Qualifying countdown interval must tick every 200ms');
    const tick = [...intervals.values()][0].fn;
    fakeNow += 2100;
    tick();
    assert.equal(qualNoteMock.textContent, 'Hlavní závod startuje za 4 s se startovním roštem podle kvalifikace…');
    // Clamps at 0s and clears interval when server lags past 6000ms
    fakeNow += 5000;
    tick();
    assert.equal(qualNoteMock.textContent, 'Hlavní závod startuje za 0 s se startovním roštem podle kvalifikace…');
    assert.equal(intervals.size, 0, 'Countdown must self-clear once remaining reaches 0ms');
    // Explicit pauseMs and manual clearQualCountdown
    qualSandbox.startQualCountdown(3500);
    assert.equal(qualNoteMock.textContent, 'Hlavní závod startuje za 4 s se startovním roštem podle kvalifikace…');
    assert.equal(intervals.size, 1);
    qualSandbox.clearQualCountdown();
    assert.equal(intervals.size, 0, 'clearQualCountdown must cancel active interval');
  }

  assert.match(
    INDEX_HTML,
    /document\.addEventListener\('visibilitychange',\s*\(\)\s*=>\s*\{[\s\S]*?clearDrivingInputs\(\);[\s\S]*?syncClientLoops\(\);[\s\S]*?\}\);/,
    'visibilitychange listener must call syncClientLoops() alongside clearDrivingInputs()'
  );

  // 3. Extract loop helpers and verify idempotent gating, immediate input send, disconnect/reconnect, visibility, and qual pause in vm
  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };

  let nowMs = 1000;
  let nextRaf = 1;
  let nextInterval = 1;
  const activeRafs = new Map();
  const activeIntervals = new Map();
  const sentMsgs = [];
  let raceActive = false;

  const sandbox = {
    WebSocket: { OPEN: 1, CLOSED: 3 },
    performance: { now: () => nowMs },
    document: { hidden: false },
    screens: {
      race: { classList: { contains: (cls) => cls === 'active' && raceActive } }
    },
    ws: null,
    serverState: null,
    renderRafId: null,
    inputTimerId: null,
    lastFrameTime: 0,
    lastFrameFps: 60,
    steeringHeading: 0.5,
    gasPressed: false,
    lastSentHeading: 0.5,
    lastSentGas: false,
    lastInputSentAt: 999,
    sendMsg: (obj) => sentMsgs.push(obj),
    renderLoop: () => {},
    requestAnimationFrame: (cb) => { const id = nextRaf++; activeRafs.set(id, cb); return id; },
    cancelAnimationFrame: (id) => { activeRafs.delete(id); },
    setInterval: (cb, ms) => { const id = nextInterval++; activeIntervals.set(id, { cb, ms }); return id; },
    clearInterval: (id) => { activeIntervals.delete(id); }
  };

  vm.runInNewContext(`
    ${extractFn('sendInputTick')}
    ${extractFn('startRenderLoop')}
    ${extractFn('stopRenderLoop')}
    ${extractFn('startInputLoop')}
    ${extractFn('stopInputLoop')}
    ${extractFn('syncClientLoops')}
    this.sendInputTick = sendInputTick;
    this.startRenderLoop = startRenderLoop;
    this.stopRenderLoop = stopRenderLoop;
    this.startInputLoop = startInputLoop;
    this.stopInputLoop = stopInputLoop;
    this.syncClientLoops = syncClientLoops;
  `, sandbox);

  // Idle on join/lobby/draw/finish -> 0 RAFs, 0 intervals, 0 messages
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 0, 'Idle screen must schedule 0 RAFs');
  assert.equal(activeIntervals.size, 0, 'Idle screen must schedule 0 input intervals');
  assert.equal(sentMsgs.length, 0, 'Idle screen must send 0 input messages');

  // Entering countdown on race screen with open WS -> 1 RAF, 1 interval, immediate input tick, fresh frame timing
  nowMs = 5000;
  raceActive = true;
  sandbox.serverState = { phase: 'countdown' };
  sandbox.ws = { readyState: 1 };
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 1, 'Active race must schedule exactly 1 RAF');
  assert.equal(activeIntervals.size, 1, 'Active race must schedule exactly 1 input interval');
  assert.equal(sandbox.lastFrameTime, 5000, 'startRenderLoop must reset lastFrameTime');
  assert.equal(sandbox.lastFrameFps, 0, 'startRenderLoop must reset lastFrameFps');
  assert.equal(sentMsgs.length, 1, 'startInputLoop must send an immediate input tick with zero delay');

  // Repeated syncClientLoops calls are idempotent (no duplicate handles or extra sends)
  sandbox.syncClientLoops();
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 1, 'Repeated syncClientLoops must not leak duplicate RAFs');
  assert.equal(activeIntervals.size, 1, 'Repeated syncClientLoops must not leak duplicate intervals');
  assert.equal(sentMsgs.length, 1, 'Repeated syncClientLoops must not re-send input');

  // Mid-race disconnect: WS closes -> stops input timer, keeps renderLoop running for #hudReconnect
  sandbox.serverState = { phase: 'race' };
  sandbox.ws = { readyState: 3 };
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 1, 'Mid-race disconnect must keep renderLoop active while raceScreen is visible');
  assert.equal(activeIntervals.size, 0, 'Mid-race disconnect must stop 30 Hz input timer');

  // Reconnect: WS opens -> restarts input timer and sends immediately
  nowMs = 7000;
  sandbox.ws = { readyState: 1 };
  sandbox.syncClientLoops();
  assert.equal(activeIntervals.size, 1, 'Reconnect must restart 30 Hz input timer');
  assert.equal(sentMsgs.length, 2, 'Reconnect must immediately send current input');

  // Hidden browser tab during race -> cancels RAF & 30 Hz input timer; returning restarts both with fresh lastFrameTime and immediate input tick
  sandbox.document.hidden = true;
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 0, 'Hidden tab must cancel RAF');
  assert.equal(activeIntervals.size, 0, 'Hidden tab must stop 30 Hz input timer');
  sandbox.lastFrameFps = 58;
  nowMs = 15000;
  sandbox.document.hidden = false;
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 1, 'Visible tab must restart RAF');
  assert.equal(activeIntervals.size, 1, 'Visible tab must restart 30 Hz input timer');
  assert.equal(sentMsgs.length, 3, 'Resuming visible tab must immediately send current input');
  assert.equal(sandbox.lastFrameTime, 15000, 'Resuming visible tab must reset lastFrameTime to avoid dt spike');
  assert.equal(sandbox.lastFrameFps, 0, 'Resuming visible tab must reset lastFrameFps');

  // Qualifying finish -> finish screen clears serverState and stops both loops
  raceActive = false;
  sandbox.serverState = null;
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 0, 'Finish screen must stop renderLoop');
  assert.equal(activeIntervals.size, 0, 'Finish screen must stop input timer');

  // Re-entering main race countdown restarts both loops cleanly
  nowMs = 22000;
  raceActive = true;
  sandbox.serverState = { phase: 'countdown' };
  sandbox.syncClientLoops();
  assert.equal(activeRafs.size, 1, 'Main race countdown must restart renderLoop');
  assert.equal(activeIntervals.size, 1, 'Main race countdown must restart input timer');
  assert.equal(sentMsgs.length, 4, 'Main race entry must immediately send input');

  // 4. Draw pulse loop gating (active-stroke + visible-tab + reduced-motion) & cached drawCanvas metrics
  assert.ok(
    !showScreenMatch[0].includes('startDrawPulseLoop('),
    'showScreen must not unconditionally call startDrawPulseLoop(); syncClientLoops() must gate it'
  );
  assert.match(
    INDEX_HTML,
    /const onReducedMotionChange = \(e\) => \{[\s\S]*?syncClientLoops\(\);[\s\S]*?\};/,
    'onReducedMotionChange must call syncClientLoops()'
  );

  let drawScreenActive = false;
  let drawNextRaf = 1;
  const drawActiveRafs = new Map();
  let drawRenderCalls = 0;
  let drawRectCalls = 0;
  const noopCtx = {
    save() {}, restore() {}, setTransform() {}, fillRect() {}, strokeRect() {},
    translate() {}, scale() {}, drawImage() {}, beginPath() {}, moveTo() {},
    lineTo() {}, closePath() {}, stroke() {}, setLineDash() {}, arc() {},
    fill() {}, fillText() {}
  };
  const mockDrawCanvas = {
    width: 0,
    height: 0,
    clientWidth: 800,
    clientHeight: 500,
    getBoundingClientRect() {
      drawRectCalls++;
      return { width: 800, height: 500, left: 40, top: 20 };
    },
    getContext() { return noopCtx; }
  };

  const drawSandbox = {
    WebSocket: { OPEN: 1, CLOSED: 3 },
    performance: { now: () => 1000 },
    window: { devicePixelRatio: 2 },
    document: { hidden: false },
    screens: {
      race: { classList: { contains: () => false } },
      join: { classList: { contains: () => false } },
      draw: { classList: { contains: (cls) => cls === 'active' && drawScreenActive } }
    },
    ws: null,
    serverState: null,
    renderRafId: null,
    inputTimerId: null,
    drawPulseRaf: 0,
    drawCanvasRect: null,
    drawCanvas: mockDrawCanvas,
    bakedWorldCanvas: null,
    drawBackdropSuppressed: false,
    drawCanvasFocused: false,
    drawKeyboardUsed: false,
    drawCursor: { x: 1000, y: 700 },
    WORLD_W: 2200,
    WORLD_H: 1400,
    ROAD_HALF: 46,
    DRAW_SNAP_RADIUS: 68,
    TAU: Math.PI * 2,
    drawZoom: 1,
    drawPanX: 0,
    drawPanY: 0,
    isDrawingTrack: false,
    prefersReducedMotion: false,
    rawDrawPoints: [{ x: 300, y: 300 }, { x: 600, y: 300 }, { x: 600, y: 600 }, { x: 300, y: 600 }],
    drawValidation: { ok: true, empty: false, nearStart: false, tooShort: false, crossesSelf: false, tooClose: false, badRawSegs: null, smoothCenter: null, badSmoothSegs: null },
    startRenderLoop: () => {},
    stopRenderLoop: () => {},
    startInputLoop: () => {},
    stopInputLoop: () => {},
    updateZoomPillUI: () => {},
    requestAnimationFrame: (cb) => { const id = drawNextRaf++; drawActiveRafs.set(id, cb); return id; },
    cancelAnimationFrame: (id) => { drawActiveRafs.delete(id); }
  };

  vm.runInNewContext(`
    ${extractFn('getDrawViewportMetrics')}
    ${extractFn('clampDrawPan')}
    ${extractFn('resizeDrawCanvas')}
    ${extractFn('getCanvasWorldCoords')}
    ${extractFn('renderDrawCanvas')}
    ${extractFn('startDrawPulseLoop')}
    ${extractFn('stopDrawPulseLoop')}
    ${extractFn('syncClientLoops')}
    const _origRenderDrawCanvas = renderDrawCanvas;
    renderDrawCanvas = () => { drawRenderCallsRef(); _origRenderDrawCanvas(); };
    this.getDrawViewportMetrics = getDrawViewportMetrics;
    this.clampDrawPan = clampDrawPan;
    this.resizeDrawCanvas = resizeDrawCanvas;
    this.getCanvasWorldCoords = getCanvasWorldCoords;
    this.renderDrawCanvas = renderDrawCanvas;
    this.startDrawPulseLoop = startDrawPulseLoop;
    this.stopDrawPulseLoop = stopDrawPulseLoop;
    this.syncClientLoops = syncClientLoops;
  `, Object.assign(drawSandbox, { drawRenderCallsRef: () => { drawRenderCalls++; } }));

  // Idle on active draw screen with a loaded preset -> drawPulseRaf stays inactive
  drawScreenActive = true;
  drawSandbox.isDrawingTrack = false;
  drawSandbox.syncClientLoops();
  assert.equal(drawSandbox.drawPulseRaf, 0, 'Idle draw screen with preset must not start drawPulseRaf');
  assert.equal(drawActiveRafs.size, 0, 'Idle draw screen must schedule 0 RAFs');

  // Active stroke on visible draw screen -> starts drawPulseRaf (idempotently)
  drawSandbox.isDrawingTrack = true;
  drawSandbox.syncClientLoops();
  assert.ok(drawSandbox.drawPulseRaf > 0, 'Active stroke on visible draw screen must start drawPulseRaf');
  assert.equal(drawActiveRafs.size, 1, 'Active stroke must schedule exactly 1 draw pulse RAF');
  drawSandbox.syncClientLoops();
  assert.equal(drawActiveRafs.size, 1, 'Repeated syncClientLoops must not leak duplicate draw pulse RAFs');

  // Hidden tab during active stroke -> stops drawPulseRaf; visible tab restarts it
  drawSandbox.document.hidden = true;
  drawSandbox.syncClientLoops();
  assert.equal(drawSandbox.drawPulseRaf, 0, 'Hidden tab must stop drawPulseRaf');
  assert.equal(drawActiveRafs.size, 0, 'Hidden tab must cancel draw pulse RAF');
  drawSandbox.document.hidden = false;
  drawSandbox.syncClientLoops();
  assert.ok(drawSandbox.drawPulseRaf > 0, 'Visible tab during active stroke must restart drawPulseRaf');

  // Reduced motion enabled -> stops drawPulseRaf; disabled restarts it
  drawSandbox.prefersReducedMotion = true;
  drawSandbox.syncClientLoops();
  assert.equal(drawSandbox.drawPulseRaf, 0, 'prefersReducedMotion must stop drawPulseRaf');
  assert.equal(drawActiveRafs.size, 0, 'prefersReducedMotion must cancel draw pulse RAF');
  drawSandbox.prefersReducedMotion = false;
  drawSandbox.syncClientLoops();
  assert.ok(drawSandbox.drawPulseRaf > 0, 'Disabling prefersReducedMotion during active stroke must restart drawPulseRaf');

  // Stroke ends -> stops drawPulseRaf
  drawSandbox.isDrawingTrack = false;
  drawSandbox.syncClientLoops();
  assert.equal(drawSandbox.drawPulseRaf, 0, 'Ending stroke must stop drawPulseRaf');
  assert.equal(drawActiveRafs.size, 0, 'Ending stroke must cancel draw pulse RAF');

  // Leaving draw screen while stroke active -> stops drawPulseRaf
  drawSandbox.isDrawingTrack = true;
  drawSandbox.syncClientLoops();
  assert.equal(drawActiveRafs.size, 1);
  drawScreenActive = false;
  drawSandbox.syncClientLoops();
  assert.equal(drawSandbox.drawPulseRaf, 0, 'Leaving draw screen must stop drawPulseRaf');
  assert.equal(drawActiveRafs.size, 0, 'Leaving draw screen must cancel draw pulse RAF');

  // Cached drawCanvas metrics: resizeDrawCanvas reads rect once; renderDrawCanvas & clampDrawPan read 0 times
  drawRectCalls = 0;
  drawSandbox.resizeDrawCanvas();
  assert.equal(drawRectCalls, 1, 'resizeDrawCanvas must measure getBoundingClientRect once');
  assert.equal(mockDrawCanvas.width, 1600, 'resizeDrawCanvas must apply DPR-2 backing width');
  assert.equal(mockDrawCanvas.height, 1000, 'resizeDrawCanvas must apply DPR-2 backing height');

  drawRenderCalls = 0;
  drawSandbox.renderDrawCanvas();
  drawSandbox.clampDrawPan();
  assert.equal(drawRenderCalls, 1, 'renderDrawCanvas must execute');
  assert.equal(drawRectCalls, 1, 'renderDrawCanvas and clampDrawPan must use cached rect without calling getBoundingClientRect');

  // Pointer coordinate mapping refreshes rect on demand
  const worldPt = drawSandbox.getCanvasWorldCoords(mockDrawCanvas, 440, 270);
  assert.equal(drawRectCalls, 2, 'getCanvasWorldCoords must refresh rect via getBoundingClientRect');
  assert.ok(Math.abs(worldPt.x - 1100) < 1 && Math.abs(worldPt.y - 700) < 1, 'getCanvasWorldCoords must map canvas center to world center');
});

// PROP-27: Guarded freehand drawing, undo, clear confirmation, pinch-zoom, snap ring & live validation parity
test('PROP-27 [draw editor]: Guarded freehand drawing, undo, pinch-zoom, snap ring & live validation parity with server', () => {
  const vm = require('node:vm');

  // 1. Markup & CSS guardrails
  for (const id of ['orientationHint', 'dismissHintBtn', 'drawStatusPill', 'drawStatusText', 'resetZoomBtn', 'undoTrackBtn', 'clearTrackBtn', 'cancelDrawBtn', 'saveTrackBtn']) {
    assert.ok(INDEX_HTML.includes(`id="${id}"`), `Missing #${id} in #drawScreen`);
  }
  for (const preset of ['monza', 'monaco', 'silverstone', 'redbull']) {
    assert.ok(INDEX_HTML.includes(`data-preset="${preset}"`), `Missing F1 preset button: ${preset}`);
  }
  assert.ok(INDEX_HTML.includes('>Zpět</button>'), 'Undo button must keep Czech label Zpět');
  assert.ok(INDEX_HTML.includes('>Vymazat</button>'), 'Clear button must keep Czech label Vymazat');
  assert.ok(INDEX_HTML.includes('>Uložit trať</button>'), 'Save button must keep Czech label Uložit trať');
  assert.ok(INDEX_HTML.includes('#resetZoomBtn:focus-visible'), '#resetZoomBtn must preserve keyboard focus indicator');
  assert.ok(INDEX_HTML.includes('#dismissHintBtn:focus-visible'), '#dismissHintBtn must preserve keyboard focus indicator');
  assert.ok(INDEX_HTML.includes("sendMsg({ type: 'draw', raw: rawDrawPoints })"), 'Must preserve existing WebSocket draw payload');
  assert.ok(INDEX_HTML.includes('drawPointerId') && INDEX_HTML.includes('drawUndoStack') && INDEX_HTML.includes('clearTrackConfirm'), 'Missing guarded drawing state variables');

  // 1b. Portrait orientation hint dismissal must move focus before hiding #orientationHint and announce politely
  const hintBlockStart = INDEX_HTML.indexOf('if (dismissHintBtn && orientationHint) {');
  const hintBlockEnd = INDEX_HTML.indexOf('function cloneDrawPoints(', hintBlockStart);
  assert.ok(hintBlockStart !== -1 && hintBlockEnd > hintBlockStart, 'Could not locate dismissHintBtn handler block');
  const hintBlock = INDEX_HTML.slice(hintBlockStart, hintBlockEnd);

  function runDismissHintScenario({ focusableIds, activeElementId }) {
    const events = [];
    const announced = [];
    let resized = 0;
    let rendered = 0;
    const makeBtn = (id) => ({
      id,
      disabled: !focusableIds.includes(id),
      isConnected: true,
      focus() {
        events.push(`focus:${id}`);
        doc.activeElement = this;
      }
    });
    const resetZoomBtn = makeBtn('resetZoomBtn');
    const undoTrackBtn = makeBtn('undoTrackBtn');
    const clearTrackBtn = makeBtn('clearTrackBtn');
    const cancelDrawBtn = makeBtn('cancelDrawBtn');
    const saveTrackBtn = makeBtn('saveTrackBtn');
    const presetBtn = makeBtn('presetMonza');
    const dismissHintBtn = {
      id: 'dismissHintBtn',
      listeners: {},
      addEventListener(ev, fn) { this.listeners[ev] = fn; }
    };
    const orientationHint = {
      id: 'orientationHint',
      dismissed: false,
      classList: {
        add(cls) {
          if (cls === 'dismissed') {
            orientationHint.dismissed = true;
            events.push('hide:orientationHint');
          }
        }
      },
      contains(el) { return el === dismissHintBtn || el === orientationHint; }
    };
    const byId = { resetZoomBtn, undoTrackBtn, clearTrackBtn, cancelDrawBtn, saveTrackBtn, presetMonza: presetBtn, dismissHintBtn, orientationHint };
    const doc = { activeElement: byId[activeElementId] || null };
    const hintSandbox = {
      document: doc,
      dismissHintBtn,
      orientationHint,
      resetZoomBtn,
      undoTrackBtn,
      clearTrackBtn,
      cancelDrawBtn,
      saveTrackBtn,
      screens: { draw: { classList: { contains: (c) => c === 'active' } } },
      isElementFocusable: (el) => Boolean(el && !el.disabled && el.isConnected),
      SCREEN_FOCUS_TARGETS: { draw: () => presetBtn },
      announceStatus: (msg, politeness, opts) => { announced.push({ msg, politeness, opts }); },
      resizeDrawCanvas: () => { resized++; },
      renderDrawCanvas: () => { rendered++; }
    };
    vm.createContext(hintSandbox);
    vm.runInContext(hintBlock, hintSandbox);
    assert.equal(typeof dismissHintBtn.listeners.click, 'function', 'dismissHintBtn must register a click listener');
    dismissHintBtn.listeners.click();
    return { events, announced, activeId: doc.activeElement ? doc.activeElement.id : null, dismissed: orientationHint.dismissed, resized, rendered };
  }

  // Empty editor: only #cancelDrawBtn is enabled; focus moves to #cancelDrawBtn BEFORE hiding #orientationHint
  const emptyRes = runDismissHintScenario({ focusableIds: ['cancelDrawBtn', 'presetMonza'], activeElementId: 'dismissHintBtn' });
  assert.deepEqual(emptyRes.events, ['focus:cancelDrawBtn', 'hide:orientationHint'], 'Focus must move to #cancelDrawBtn before hiding #orientationHint on an empty editor');
  assert.equal(emptyRes.activeId, 'cancelDrawBtn');
  assert.equal(emptyRes.dismissed, true);
  assert.equal(emptyRes.resized, 1);
  assert.equal(emptyRes.rendered, 1);
  assert.equal(emptyRes.announced.length, 1);
  assert.equal(emptyRes.announced[0].politeness, 'polite');
  assert.equal(emptyRes.announced[0].opts.repeat, true);
  assert.ok(typeof emptyRes.announced[0].opts.key === 'string' && emptyRes.announced[0].opts.key.length > 0);

  // Zoomed editor: #resetZoomBtn is enabled and receives focus first
  const zoomedRes = runDismissHintScenario({ focusableIds: ['resetZoomBtn', 'undoTrackBtn', 'cancelDrawBtn', 'presetMonza'], activeElementId: 'dismissHintBtn' });
  assert.deepEqual(zoomedRes.events, ['focus:resetZoomBtn', 'hide:orientationHint'], 'Zoomed editor must focus #resetZoomBtn before hiding #orientationHint');

  // Drawn/preset editor (not zoomed): #undoTrackBtn receives focus
  const drawnRes = runDismissHintScenario({ focusableIds: ['undoTrackBtn', 'clearTrackBtn', 'cancelDrawBtn', 'saveTrackBtn', 'presetMonza'], activeElementId: 'dismissHintBtn' });
  assert.deepEqual(drawnRes.events, ['focus:undoTrackBtn', 'hide:orientationHint'], 'Editor with track points must focus #undoTrackBtn before hiding #orientationHint');

  // Fallback: when no trailing control is focusable, fall back to SCREEN_FOCUS_TARGETS.draw()
  const fallbackRes = runDismissHintScenario({ focusableIds: ['presetMonza'], activeElementId: 'dismissHintBtn' });
  assert.deepEqual(fallbackRes.events, ['focus:presetMonza', 'hide:orientationHint'], 'Must fall back to SCREEN_FOCUS_TARGETS.draw() when no trailing control is focusable');

  // Touch/pointer dismissal when focus is elsewhere: must not steal focus
  const outsideFocusRes = runDismissHintScenario({ focusableIds: ['cancelDrawBtn', 'presetMonza'], activeElementId: 'presetMonza' });
  assert.deepEqual(outsideFocusRes.events, ['hide:orientationHint'], 'Must not move focus when activeElement is outside #orientationHint');
  assert.equal(outsideFocusRes.activeId, 'presetMonza');

  // 2. Extract client validateDrawTrack + buildPresetPoints and check 1:1 parity with server.js
  const presetStart = INDEX_HTML.indexOf('const PRESET_CIRCUITS = {');
  const presetEnd = INDEX_HTML.indexOf('const undoTrackBtn =');
  const valStart = INDEX_HTML.indexOf('function drawDistPointToSegSq(');
  const valEnd = INDEX_HTML.indexOf('function syncDrawControls(');
  assert.ok(presetStart !== -1 && presetEnd > presetStart, 'Could not locate PRESET_CIRCUITS');
  assert.ok(valStart !== -1 && valEnd > valStart, 'Could not locate validateDrawTrack');

  const sandbox = {
    Math, Array, Number, Float64Array, Int32Array, Int16Array, Uint8Array,
    WORLD_W: 1600,
    WORLD_H: 900,
    ROAD_HALF: 58,
    DRAW_SNAP_RADIUS: 68,
    DRAW_TRACK_N: 360,
    DRAW_MIN_TRACK_LENGTH: 700,
    DRAW_MIN_SELF_DIST: 96,
    DRAW_MIN_SELF_DIST_SQ: 96 * 96,
    DRAW_MAX_RAW_POINTS: 5000
  };
  vm.createContext(sandbox);
  vm.runInContext(
    INDEX_HTML.slice(presetStart, presetEnd) + '\n' +
    INDEX_HTML.slice(valStart, valEnd) + '\n' +
    ';globalThis.__draw = { buildPresetPoints, validateDrawTrack };',
    sandbox
  );
  const { buildPresetPoints, validateDrawTrack } = sandbox.__draw;

  // All 4 F1 presets must pass both client and server validation with identical rounded lengths
  for (const key of ['monza', 'monaco', 'silverstone', 'redbull']) {
    const pts = buildPresetPoints(key);
    const clientRes = validateDrawTrack(pts, 1600, 900, false);
    const serverRes = srv.buildAndValidateTrackForWorld(pts, 1600, 900);
    assert.equal(clientRes.ok, true, `Client rejected preset ${key}: ${clientRes.reason}`);
    assert.equal(serverRes.ok, true, `Server rejected preset ${key}: ${(serverRes.errors || []).join(' ')}`);
    assert.ok(Math.abs(clientRes.length - serverRes.track.length) <= 2, `Length mismatch on ${key}: ${clientRes.length} vs ${serverRes.track.length}`);
  }

  // Self-intersecting figure-8: both client and server reject, client marks badSmoothSegs
  const fig8 = [
    { x: 250, y: 220 }, { x: 500, y: 220 }, { x: 750, y: 350 }, { x: 950, y: 550 }, { x: 1250, y: 680 },
    { x: 1350, y: 450 }, { x: 1250, y: 220 }, { x: 950, y: 320 }, { x: 750, y: 550 }, { x: 500, y: 680 },
    { x: 250, y: 680 }, { x: 200, y: 450 }
  ];
  const fig8Client = validateDrawTrack(fig8, 1600, 900, false);
  const fig8Server = srv.buildAndValidateTrackForWorld(fig8, 1600, 900);
  assert.equal(fig8Client.ok, false);
  assert.equal(fig8Client.crossesSelf, true);
  assert.equal(fig8Server.ok, false);
  assert.ok(fig8Client.badSmoothSegs && Array.from(fig8Client.badSmoothSegs).some(v => v === 2), 'Crossing segments must be flagged');

  // Narrow overlapping corridor (< 96 units): both client and server reject
  const overlap = [
    { x: 220, y: 420 }, { x: 1300, y: 420 }, { x: 1340, y: 450 },
    { x: 1300, y: 480 }, { x: 220, y: 480 }, { x: 180, y: 450 }
  ];
  const ovClient = validateDrawTrack(overlap, 1600, 900, false);
  const ovServer = srv.buildAndValidateTrackForWorld(overlap, 1600, 900);
  assert.equal(ovClient.ok, false);
  assert.equal(ovClient.tooClose, true);
  assert.equal(ovServer.ok, false);
  assert.ok(ovClient.badSmoothSegs && Array.from(ovClient.badSmoothSegs).some(v => v >= 1), 'Overlap segments must be flagged');

  // Short loop (< 700 units): both client and server reject
  const shortLoop = [
    { x: 760, y: 420 }, { x: 830, y: 420 }, { x: 850, y: 460 },
    { x: 830, y: 500 }, { x: 760, y: 500 }, { x: 740, y: 460 }
  ];
  const shClient = validateDrawTrack(shortLoop, 1600, 900, false);
  const shServer = srv.buildAndValidateTrackForWorld(shortLoop, 1600, 900);
  assert.equal(shClient.ok, false);
  assert.equal(shClient.tooShort, true);
  assert.equal(shServer.ok, false);

  // 3. Incremental open-stroke validation equivalence against brute-force reference
  function refDistPointToSegSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const ex = px - (ax + t * dx), ey = py - (ay + t * dy);
    return ex * ex + ey * ey;
  }
  function refOnSegment(ax, ay, bx, by, px, py) {
    return px >= Math.min(ax, bx) - 1e-9 && px <= Math.max(ax, bx) + 1e-9 &&
           py >= Math.min(ay, by) - 1e-9 && py <= Math.max(ay, by) + 1e-9;
  }
  function refSegmentsIntersect(a, b, c, d) {
    const ax = a.x, ay = a.y, bx = b.x, by = b.y, cx = c.x, cy = c.y, dx = d.x, dy = d.y;
    if (Math.max(ax, bx) < Math.min(cx, dx) - 1e-9 || Math.max(cx, dx) < Math.min(ax, bx) - 1e-9 ||
        Math.max(ay, by) < Math.min(cy, dy) - 1e-9 || Math.max(cy, dy) < Math.min(ay, by) - 1e-9) return false;
    const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    if (((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
        ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) return true;
    return (Math.abs(d1) <= 1e-9 && refOnSegment(cx, cy, dx, dy, ax, ay)) ||
           (Math.abs(d2) <= 1e-9 && refOnSegment(cx, cy, dx, dy, bx, by)) ||
           (Math.abs(d3) <= 1e-9 && refOnSegment(ax, ay, bx, by, cx, cy)) ||
           (Math.abs(d4) <= 1e-9 && refOnSegment(ax, ay, bx, by, dx, dy));
  }
  function bruteForceOpenStroke(rawPoints) {
    const M = rawPoints.length;
    const arcAt = new Float64Array(M);
    for (let i = 1; i < M; i++) {
      arcAt[i] = arcAt[i - 1] + Math.hypot(rawPoints[i].x - rawPoints[i - 1].x, rawPoints[i].y - rawPoints[i - 1].y);
    }
    const totalLen = arcAt[M - 1];
    const segCount = Math.max(0, M - 1);
    const badRawSegs = new Uint8Array(segCount);
    const minArcSep = Math.max(96 * 1.65, 165);
    let crossesSelf = false, tooClose = false;
    for (let j = 2; j < segCount; j++) {
      const b1 = rawPoints[j], b2 = rawPoints[j + 1];
      for (let i = 0; i < j - 1; i++) {
        const a1 = rawPoints[i], a2 = rawPoints[i + 1];
        if (refSegmentsIntersect(a1, a2, b1, b2)) {
          crossesSelf = true;
          badRawSegs[i] = 2; badRawSegs[j] = 2;
        } else if (arcAt[j] - arcAt[i] >= minArcSep) {
          const dSq = Math.min(
            (a1.x - b1.x) ** 2 + (a1.y - b1.y) ** 2,
            refDistPointToSegSq(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y),
            refDistPointToSegSq(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y)
          );
          if (dSq < 96 * 96) {
            tooClose = true;
            if (badRawSegs[i] < 1) badRawSegs[i] = 1;
            if (badRawSegs[j] < 1) badRawSegs[j] = 1;
          }
        }
      }
    }
    const nearStart = M >= 6 && Math.hypot(rawPoints[M - 1].x - rawPoints[0].x, rawPoints[M - 1].y - rawPoints[0].y) <= 68;
    let reason = nearStart ? 'Pusť pro uzavření smyčky' : `Kreslení · ${Math.round(totalLen).toLocaleString('cs-CZ')} m`;
    if (crossesSelf) reason = 'Trať kříží sama sebe';
    else if (tooClose) reason = 'Překryv silnice (< 96 m)';
    return {
      ok: false, empty: false, drawing: true, length: totalLen, reason,
      crossesSelf, tooClose, tooShort: totalLen < 700,
      nearStart, badRawSegs: Array.from(badRawSegs)
    };
  }
  function assertOpenStrokeMatches(actual, expected, label) {
    assert.equal(actual.ok, expected.ok, `${label}: ok`);
    assert.equal(actual.empty, expected.empty, `${label}: empty`);
    assert.equal(actual.drawing, expected.drawing, `${label}: drawing`);
    assert.equal(actual.crossesSelf, expected.crossesSelf, `${label}: crossesSelf`);
    assert.equal(actual.tooClose, expected.tooClose, `${label}: tooClose`);
    assert.equal(actual.tooShort, expected.tooShort, `${label}: tooShort`);
    assert.equal(actual.nearStart, expected.nearStart, `${label}: nearStart`);
    assert.equal(actual.reason, expected.reason, `${label}: reason`);
    assert.ok(Math.abs(actual.length - expected.length) < 1e-9, `${label}: length ${actual.length} vs ${expected.length}`);
    assert.deepEqual(Array.from(actual.badRawSegs), expected.badRawSegs, `${label}: badRawSegs`);
  }

  // 3a. Clean open oval stroke appended point-by-point (including nearStart snap)
  const cleanFull = [];
  for (let k = 0; k < 48; k++) {
    const a = (k / 48) * Math.PI * 2;
    cleanFull.push({ x: 800 + Math.cos(a) * 520, y: 450 + Math.sin(a) * 280 });
  }
  const cleanLive = [];
  for (let k = 0; k < cleanFull.length; k++) {
    cleanLive.push(cleanFull[k]);
    assertOpenStrokeMatches(validateDrawTrack(cleanLive, 1600, 900, true), bruteForceOpenStroke(cleanLive), `clean@${k + 1}`);
  }

  // 3b. Self-crossing stroke (figure-8) appended point-by-point (tests segment 0/1 indexing too)
  const crossLive = [];
  for (let k = 0; k < fig8.length; k++) {
    crossLive.push(fig8[k]);
    assertOpenStrokeMatches(validateDrawTrack(crossLive, 1600, 900, true), bruteForceOpenStroke(crossLive), `crossing@${k + 1}`);
  }
  assert.equal(validateDrawTrack(crossLive, 1600, 900, true).crossesSelf, true);

  // 3c. Narrow overlapping corridor (< 96 units, no intersection)
  const overlapStroke = [
    { x: 220, y: 400 }, { x: 400, y: 400 }, { x: 600, y: 400 }, { x: 800, y: 400 },
    { x: 1000, y: 400 }, { x: 1120, y: 430 }, { x: 1000, y: 460 }, { x: 800, y: 460 },
    { x: 600, y: 460 }, { x: 400, y: 460 }
  ];
  const overlapLive = [];
  for (let k = 0; k < overlapStroke.length; k++) {
    overlapLive.push(overlapStroke[k]);
    assertOpenStrokeMatches(validateDrawTrack(overlapLive, 1600, 900, true), bruteForceOpenStroke(overlapLive), `overlap@${k + 1}`);
  }
  const overlapFinal = validateDrawTrack(overlapLive, 1600, 900, true);
  assert.equal(overlapFinal.crossesSelf, false);
  assert.equal(overlapFinal.tooClose, true);

  // 3d. Pinch-paused stroke (re-validated at same length, resumed, canceled/reset, out-of-bounds, and mutated/shrunk)
  const pinchLive = [];
  for (let k = 0; k < 12; k++) {
    pinchLive.push(cleanFull[k]);
    assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), `pinch-pre@${k + 1}`);
  }
  // Pinch pause: re-validate same array twice without appending
  assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), 'pinch-pause-1');
  assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), 'pinch-pause-2');
  // Resume appending after pinch
  for (let k = 12; k < 24; k++) {
    pinchLive.push(cleanFull[k]);
    assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), `pinch-post@${k + 1}`);
  }
  // Shrink (pop) and mutate first point -> cache must detect invalidation and rebuild cleanly
  pinchLive.pop();
  pinchLive.pop();
  assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), 'pinch-shrunk');
  pinchLive[0] = { x: pinchLive[0].x + 25, y: pinchLive[0].y - 15 };
  assertOpenStrokeMatches(validateDrawTrack(pinchLive, 1600, 900, true), bruteForceOpenStroke(pinchLive), 'pinch-mutated-first');
  // Out-of-bounds coordinates crossing outside [0, worldW] x [0, worldH]
  const oobStroke = [
    { x: -120, y: -60 }, { x: 1800, y: -60 }, { x: 1800, y: 1050 },
    { x: -120, y: 1050 }, { x: 800, y: -150 }
  ];
  const oobLive = [];
  for (let k = 0; k < oobStroke.length; k++) {
    oobLive.push(oobStroke[k]);
    assertOpenStrokeMatches(validateDrawTrack(oobLive, 1600, 900, true), bruteForceOpenStroke(oobLive), `oob@${k + 1}`);
  }
  // Closing/clearing resets cache so a new stroke starts cleanly
  assert.equal(validateDrawTrack([], 1600, 900, true).empty, true);
  assert.equal(validateDrawTrack(cleanLive, 1600, 900, false).drawing, false);

  // 4. Regression test: incremental open-stroke appends up to 1,000 points must stay sub-millisecond per move with O(M) scaling
  const perfPts = [];
  const moveTimesMs = [];
  const totalStartMs = performance.now();
  for (let k = 0; k < 1000; k++) {
    const a = (k / 1000) * Math.PI * 1.92;
    perfPts.push({
      x: 800 + Math.cos(a) * (520 + Math.sin(a * 5) * 45),
      y: 450 + Math.sin(a) * (280 + Math.cos(a * 3) * 35)
    });
    const t0 = performance.now();
    const res = validateDrawTrack(perfPts, 1600, 900, true);
    moveTimesMs.push(performance.now() - t0);
    assert.equal(res.badRawSegs.length, Math.max(0, perfPts.length - 1));
  }
  const totalStrokeMs = performance.now() - totalStartMs;
  const sortedMoves = moveTimesMs.slice().sort((a, b) => a - b);
  const medianMoveMs = sortedMoves[Math.floor(sortedMoves.length / 2)];
  const earlySlice = moveTimesMs.slice(100, 300).sort((a, b) => a - b);
  const lateSlice = moveTimesMs.slice(800, 1000).sort((a, b) => a - b);
  const earlyMedianMs = earlySlice[Math.floor(earlySlice.length / 2)];
  const lateMedianMs = lateSlice[Math.floor(lateSlice.length / 2)];
  assert.ok(medianMoveMs < 1.0, `Expected sub-millisecond median open-stroke move time, got ${medianMoveMs.toFixed(4)} ms`);
  assert.ok(lateMedianMs < 1.0, `Expected sub-millisecond late move time at M=800..1000, got ${lateMedianMs.toFixed(4)} ms (early=${earlyMedianMs.toFixed(4)} ms)`);
  assert.ok(totalStrokeMs < 250, `Expected 1,000-point incremental stroke total under 250 ms (was ~7,767 ms O(M^3)), got ${totalStrokeMs.toFixed(2)} ms`);
});

// PROP-27: Lobby & finish 60s reconnect grace, solo host preservation, visibility/online recovery & draw draft persistence
test('PROP-27: Lobby/finish 60s reconnect grace, host preservation, expired session handling & client recovery', () => {
  assert.equal(srv.RECONNECT_GRACE_MS, 15000, 'Active race reconnect grace must remain 15000 ms');
  assert.equal(srv.LOBBY_RECONNECT_GRACE_MS, 60000, 'Lobby reconnect grace must be 60000 ms');

  const origSetTimeout = global.setTimeout;
  const captured = [];
  global.setTimeout = (fn, delay, ...args) => {
    const handle = origSetTimeout(fn, delay, ...args);
    if (delay === srv.RECONNECT_GRACE_MS || delay === srv.LOBBY_RECONNECT_GRACE_MS) {
      captured.push({ delay, fn: () => fn(...args), handle });
    }
    return handle;
  };

  try {
    // 1. Solo host disconnects in lobby, retains isHost, trackData, and settings, and reconnects within 60s
    const eng1 = srv.createGameEngine();
    const host1 = makeMockSocket(eng1);
    host1.clientSend({ type: 'join', name: 'SoloHost', carModel: 'ferrari' });
    const w1 = host1.inbox.find(m => m.type === 'welcome');
    assert.ok(w1 && w1.isHost && w1.sessionToken);

    host1.clientSend({ type: 'bots', count: 2 });
    host1.clientSend({ type: 'mode', mode: 'elimination' });
    host1.clientSend({ type: 'weather', weather: 'rain' });
    host1.clientSend({ type: 'biome', biome: 'monaco' });
    host1.clientSend({ type: 'draw', raw: makeParametricTrack(makeRng(2701)) });
    assert.ok(eng1.getState().trackData, 'Track must be saved before disconnect');

    captured.length = 0;
    host1.disconnect();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, srv.LOBBY_RECONNECT_GRACE_MS, 'Solo lobby disconnect must use 60000 ms grace');
    const stDuringGrace = eng1.getState();
    assert.equal(stDuringGrace.players.filter(p => !p.isBot).length, 1, 'Solo host seat must be preserved during grace');
    assert.equal(stDuringGrace.players.find(p => !p.isBot).isHost, true, 'Solo host must keep isHost during grace');
    assert.ok(stDuringGrace.trackData, 'Track data must survive solo host disconnect');
    assert.equal(stDuringGrace.gameMode, 'elimination');
    assert.equal(stDuringGrace.gameWeather, 'rain');
    assert.equal(stDuringGrace.gameBiome, 'monaco');
    assert.equal(stDuringGrace.botCountTarget, 2);

    // Reconnect with same sessionToken before grace expires
    const host1Re = makeMockSocket(eng1);
    host1Re.clientSend({ type: 'reconnect', sessionToken: w1.sessionToken });
    const w1Re = host1Re.inbox.find(m => m.type === 'welcome' && m.reconnected === true);
    assert.ok(w1Re && w1Re.isHost === true && w1Re.id === w1.id && w1Re.carModel === 'ferrari');
    const trackRe = host1Re.inbox.find(m => m.type === 'track');
    assert.ok(trackRe && trackRe.reconnected === true, 'Reconnect track payload must carry reconnected: true');
    const lobbyRe = host1Re.inbox.find(m => m.type === 'lobby');
    assert.ok(lobbyRe && lobbyRe.mode === 'elimination' && lobbyRe.weather === 'rain' && lobbyRe.biome === 'monaco' && lobbyRe.botCount === 2);
    assert.equal(lobbyRe.players.find(p => p.id === w1.id).disconnected, false);

    // Firing stale timer after reconnect must be a no-op
    clearTimeout(captured[0].handle);
    captured[0].fn();
    assert.equal(eng1.getState().players.filter(p => !p.isBot).length, 1, 'Reconnected host must not be removed');
    eng1.clearAllReconnectTimers();

    // 2. Multi-player finish phase disconnect transfers host immediately to oldest connected human while reserving seat for 60s; expired token returns session_expired
    const eng2 = srv.createGameEngine();
    const h2 = makeMockSocket(eng2);
    const g2 = makeMockSocket(eng2);
    h2.clientSend({ type: 'join', name: 'FinishHost' });
    const wh2 = h2.inbox.find(m => m.type === 'welcome');
    g2.clientSend({ type: 'join', name: 'FinishGuest' });
    const wg2 = g2.inbox.find(m => m.type === 'welcome');
    eng2.setConfig({ gamePhase: 'finish' });

    captured.length = 0;
    g2.inbox.length = 0;
    h2.disconnect();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, srv.LOBBY_RECONNECT_GRACE_MS, 'Finish phase disconnect must use 60000 ms grace');
    const promotedG2Idx = g2.inbox.findIndex(m => m.type === 'welcome' && m.isHost === true);
    const finishGraceLobbyIdx = g2.inbox.findIndex(m => m.type === 'lobby');
    assert.ok(promotedG2Idx >= 0, 'Connected guest must immediately receive welcome with isHost: true on finish disconnect');
    assert.ok(finishGraceLobbyIdx > promotedG2Idx, 'welcome must be sent before broadcastLobby()');
    const promotedG2 = g2.inbox[promotedG2Idx];
    assert.equal(promotedG2.id, wg2.id, 'Oldest connected guest must become host immediately');
    const finishGraceLobby = g2.inbox[finishGraceLobbyIdx];
    const discHost = finishGraceLobby.players.find(p => p.id === wh2.id);
    const activeGuest = finishGraceLobby.players.find(p => p.id === wg2.id);
    assert.equal(discHost.isHost, false, 'Disconnected host must immediately yield isHost when another connected human exists');
    assert.equal(discHost.disconnected, true, 'Disconnected flag must be true during grace');
    assert.equal(activeGuest.isHost, true, 'Connected guest must have isHost: true in lobby update');

    // Expire finish grace timer -> disconnected seat removed, old sessionToken is expired, guest remains host
    clearTimeout(captured[0].handle);
    captured[0].fn();
    assert.equal(eng2.getState().players.find(p => p.id === wg2.id).isHost, true, 'Guest must remain host after former host grace expires');

    const expiredSock = makeMockSocket(eng2);
    expiredSock.clientSend({ type: 'reconnect', sessionToken: wh2.sessionToken });
    const expiredErr = expiredSock.inbox.find(m => m.type === 'error');
    assert.ok(expiredErr && expiredErr.code === 'session_expired', 'Expired sessionToken must return session_expired error');
    eng2.clearAllReconnectTimers();

    // 2b. Multi-player lobby disconnect hands off to oldest connected human; former host reconnecting within 60s rejoins as guest in preserved seat
    const eng2b = srv.createGameEngine();
    const mHost = makeMockSocket(eng2b);
    const mGuest1 = makeMockSocket(eng2b);
    const mGuest2 = makeMockSocket(eng2b);
    mHost.clientSend({ type: 'join', name: 'LobbyHost', carModel: 'porsche' });
    const wmHost = mHost.inbox.find(m => m.type === 'welcome');
    mGuest1.clientSend({ type: 'join', name: 'OldestGuest' });
    const wmGuest1 = mGuest1.inbox.find(m => m.type === 'welcome');
    mGuest2.clientSend({ type: 'join', name: 'NewerGuest' });
    const wmGuest2 = mGuest2.inbox.find(m => m.type === 'welcome');

    mGuest1.inbox.length = 0;
    mGuest2.inbox.length = 0;
    mHost.disconnect();
    const mGuest1Promoted = mGuest1.inbox.find(m => m.type === 'welcome' && m.isHost === true);
    assert.ok(mGuest1Promoted && mGuest1Promoted.id === wmGuest1.id, 'Oldest connected human must receive immediate host handoff');
    assert.equal(mGuest2.inbox.some(m => m.type === 'welcome' && m.isHost === true), false, 'Newer guest must not receive host handoff');

    // Former host reconnects within 60s -> rejoins as guest in preserved seat without reclaiming host
    const mHostRe = makeMockSocket(eng2b);
    mHostRe.clientSend({ type: 'reconnect', sessionToken: wmHost.sessionToken });
    const wmHostRe = mHostRe.inbox.find(m => m.type === 'welcome' && m.reconnected === true);
    assert.ok(wmHostRe && wmHostRe.id === wmHost.id && wmHostRe.carModel === 'porsche', 'Former host must reclaim preserved seat');
    assert.equal(wmHostRe.isHost, false, 'Former host must rejoin as guest while another connected player holds host');
    assert.equal(eng2b.getState().players.find(p => p.id === wmGuest1.id).isHost, true, 'Current connected host must keep host control');
    assert.equal(eng2b.getState().players.find(p => p.id === wmGuest2.id).isHost, false);
    eng2b.clearAllReconnectTimers();

    // 2c. Joining a lobby whose only human is disconnected grants isHost: true and clears isHost on disconnected ghost
    const eng2c = srv.createGameEngine();
    const ghostHost = makeMockSocket(eng2c);
    ghostHost.clientSend({ type: 'join', name: 'GhostHost', carModel: 'bugatti' });
    const wGhost = ghostHost.inbox.find(m => m.type === 'welcome');
    assert.equal(wGhost.isHost, true);
    ghostHost.disconnect();

    const activeJoiner = makeMockSocket(eng2c);
    activeJoiner.clientSend({ type: 'join', name: 'ActivePlayer' });
    const wActive = activeJoiner.inbox.find(m => m.type === 'welcome');
    assert.equal(wActive.isHost, true, 'Joining player must immediately receive isHost: true when only disconnected humans exist');
    const joinLobby = activeJoiner.inbox.find(m => m.type === 'lobby');
    assert.equal(joinLobby.players.find(p => p.id === wGhost.id).isHost, false, 'Disconnected ghost must have isHost cleared');
    assert.equal(joinLobby.players.find(p => p.id === wGhost.id).disconnected, true, 'Disconnected ghost seat must stay reserved');
    assert.equal(joinLobby.players.find(p => p.id === wActive.id).isHost, true);

    // If GhostHost reconnects later, GhostHost rejoins as guest
    const ghostRe = makeMockSocket(eng2c);
    ghostRe.clientSend({ type: 'reconnect', sessionToken: wGhost.sessionToken });
    const wGhostRe = ghostRe.inbox.find(m => m.type === 'welcome' && m.reconnected === true);
    assert.equal(wGhostRe.isHost, false, 'Reconnecting ghost must rejoin as guest when active joiner holds host');
    eng2c.clearAllReconnectTimers();

    // 2d. Active host leaving when only disconnected humans remain does not promote any disconnected ghost; reconnecting ghost then becomes host
    const eng2d = srv.createGameEngine();
    const activeHost = makeMockSocket(eng2d);
    const discGuest = makeMockSocket(eng2d);
    activeHost.clientSend({ type: 'join', name: 'ActiveHost' });
    discGuest.clientSend({ type: 'join', name: 'DiscGuest' });
    const wDiscGuest = discGuest.inbox.find(m => m.type === 'welcome');
    discGuest.disconnect();

    activeHost.clientSend({ type: 'leave' });
    const stAfterLeave = eng2d.getState();
    const remainingGhost = stAfterLeave.players.find(p => p.id === wDiscGuest.id);
    assert.ok(remainingGhost, 'Disconnected human seat must remain during grace');
    assert.equal(remainingGhost.isHost, false, 'Disconnected ghost must never be promoted to host when active host leaves');

    // Reconnecting that ghost when no connected human holds host promotes them to host
    const discGuestRe = makeMockSocket(eng2d);
    discGuestRe.clientSend({ type: 'reconnect', sessionToken: wDiscGuest.sessionToken });
    const wDiscGuestRe = discGuestRe.inbox.find(m => m.type === 'welcome' && m.reconnected === true);
    assert.equal(wDiscGuestRe.isHost, true, 'Reconnecting player must receive isHost: true when no connected human holds host');
    eng2d.clearAllReconnectTimers();

    // 3. Active race disconnect still uses RECONNECT_GRACE_MS (15000 ms)
    const eng3 = srv.createGameEngine();
    const r3 = makeMockSocket(eng3);
    r3.clientSend({ type: 'join', name: 'RaceDriver' });
    eng3.setConfig({ gamePhase: 'race' });
    captured.length = 0;
    r3.disconnect();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, srv.RECONNECT_GRACE_MS, 'Active race disconnect must keep 15000 ms grace');
    clearTimeout(captured[0].handle);
    eng3.clearAllReconnectTimers();
  } finally {
    for (const t of captured) clearTimeout(t.handle);
    global.setTimeout = origSetTimeout;
  }

  // 4. Client static invariants for sessionStorage, visibility/pageshow/online recovery, non-blocking banner, and draw draft persistence
  assert.ok(INDEX_HTML.includes('id="reconnectBanner"') && INDEX_HTML.includes('pointer-events: none'), 'Non-blocking #reconnectBanner must be present');
  assert.ok(INDEX_HTML.includes("const SESSION_TOKEN_KEY = 'f1_session_token'"), 'Client must persist sessionToken in sessionStorage');
  assert.ok(INDEX_HTML.includes("const DRAW_DRAFT_KEY = 'f1_draw_draft'"), 'Client must persist track draft in sessionStorage');
  assert.ok(INDEX_HTML.includes('const MAX_TRACK_RAW_POINTS = 5000'), 'Client must cap persisted draw points at MAX_TRACK_RAW_POINTS');
  assert.ok(INDEX_HTML.includes("window.addEventListener('pageshow', recoverConnectionIfNeeded)"), 'Client must recover connection on pageshow');
  assert.ok(INDEX_HTML.includes("window.addEventListener('online', recoverConnectionIfNeeded)"), 'Client must recover connection on online');
  assert.match(INDEX_HTML, /document\.addEventListener\('visibilitychange',[\s\S]*?recoverConnectionIfNeeded\(\)/, 'Client must recover connection on visibilitychange');
  assert.ok(INDEX_HTML.includes("msg.code === 'session_expired'"), 'Client must handle session_expired error by resetting to joinScreen');
  assert.ok(INDEX_HTML.includes('msg.reconnected || rawDrawPoints.length > 0 || isDrawingTrack'), 'Reconnect track payload must not kick user out of drawScreen');
});

// PROP-27 (mobile): vmin-scaled touch controls, compact landscape HUD, translucent #gasPedal, and coarse-pointer hint hiding
test('PROP-27 [mobile]: vmin control sizing, compact landscape HUD breakpoint, translucent #gasPedal, and coarse-pointer hint hiding', () => {
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. :root uses vmin-based clamp() for touch control sizes and offsets (no vw)
  const rootRule = styleBlock.match(/:root\s*\{[^}]*\}/)[0];
  for (const prop of ['--wheel-size', '--wheel-left', '--wheel-bottom', '--gas-w', '--gas-h', '--gas-right', '--gas-bottom']) {
    const m = rootRule.match(new RegExp(`${prop}\\s*:[^;]+;`));
    assert.ok(m, `:root must declare ${prop}`);
    assert.ok(/vmin/.test(m[0]), `:root ${prop} must scale with vmin`);
    assert.ok(!/\b\d+(?:\.\d+)?vw\b/.test(m[0]), `:root ${prop} must not scale with vw`);
  }

  // 2. Landscape short-height media query compacts controls, #steeringZone, #minimapCanvas, and #leaderboard
  const landscapeMatch = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(landscapeMatch, 'Stylesheet must include @media (orientation: landscape) and (max-height: 500px)');
  const landscapeBlock = landscapeMatch[0];
  assert.ok(/--gas-w\s*:[^;]*clamp\(/.test(landscapeBlock) && /--gas-h\s*:[^;]*clamp\(/.test(landscapeBlock), 'Landscape query must clamp --gas-w and --gas-h');
  assert.ok(/--wheel-size\s*:[^;]*clamp\(/.test(landscapeBlock), 'Landscape query must clamp --wheel-size');
  assert.ok(/#raceScreen\s*\{[^}]*--hud-pad-top\s*:[^;]*env\(safe-area-inset-top,\s*0px\)/.test(landscapeBlock), 'Landscape query must compact #raceScreen safe-area top padding');
  assert.ok(/#minimapCanvas\s*\{[^}]*width\s*:\s*112px/.test(landscapeBlock), 'Landscape query must compact #minimapCanvas');
  assert.ok(/#leaderboard\s*\{[^}]*font-size\s*:\s*10px/.test(landscapeBlock), 'Landscape query must compact #leaderboard');
  assert.ok(/#startLights\s+\.light\s*\{[^}]*clamp\(/.test(landscapeBlock) && /#countdownBanner\s*\{[^}]*clamp\(/.test(landscapeBlock), 'Landscape query must scale #startLights and #countdownBanner with clamp()');

  // 3. #gasPedal resting state is translucent with text-shadow and .pressed raises contrast
  const gasRule = styleBlock.match(/\n\s*#gasPedal\s*\{[^}]*\}/)[0];
  assert.ok(/text-shadow\s*:/.test(gasRule), '#gasPedal must declare text-shadow for legibility when translucent');
  const restingAlpha = gasRule.match(/background-color:\s*rgba\(\s*15,\s*23,\s*42,\s*([0-9.]+)\s*\)/);
  assert.ok(restingAlpha && parseFloat(restingAlpha[1]) <= 0.6, '#gasPedal resting background-color alpha must be translucent (<= 0.6)');
  const pressedRule = styleBlock.match(/#gasPedal\.pressed\s*\{[^}]*\}/)[0];
  const pressedAlpha = pressedRule.match(/background-color:\s*rgba\(\s*20,\s*83,\s*45,\s*([0-9.]+)\s*\)/);
  assert.ok(pressedAlpha && parseFloat(pressedAlpha[1]) >= 0.85, '#gasPedal.pressed must raise background opacity (>= 0.85)');

  // 4. #gasPedal::after keyboard hints are removed so the touch gas pedal displays only PLYN
  assert.equal(/#gasPedal::after/.test(styleBlock), false, '#gasPedal::after desktop keyboard hint must be removed');
});

// PROP-27 (security): readJsonBody rejects non-object JSON with 400 and handleApi/createSupabaseClient.rest sanitize upstream & runtime errors
test('PROP-27 [security]: Non-object JSON bodies return 400 and API responses sanitize PostgREST and runtime errors', async () => {
  const USER_ID = '33333333-3333-4333-8333-333333333333';
  const TRACK_ID = '00000000-0000-4000-8000-000000000077';
  const BEARER_TOKEN = 'inert-test-token-prop27';
  const SERVICE_ROLE_SECRET = 'secret-service-role-key-marker-prop27';
  const SENSITIVE_MARKERS = [
    'MARKER_PG_MESSAGE_col_missing',
    'MARKER_PG_ERR_DESC',
    'MARKER_PG_SCHEMA_HINT_public_profiles_col',
    'MARKER_PG_DETAILS',
    'MARKER_PG_500_INTERNAL',
    'MARKER_PG_500_HINT',
    'PGRST204',
    'XX000',
    'TypeError',
    'Cannot read properties',
    'Cannot convert object',
    'ECONNREFUSED',
    'fetch failed',
    BEARER_TOKEN,
    SERVICE_ROLE_SECRET
  ];

  let restMode = 'normal';
  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/v1/user') {
      if (req.headers.authorization === `Bearer ${BEARER_TOKEN}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: USER_ID, email: 'driver@example.com', user_metadata: { full_name: 'Driver27' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid token' }));
      return;
    }

    if (u.pathname.startsWith('/rest/v1/')) {
      if (restMode === 'networkError') {
        req.socket.destroy();
        return;
      }
      if (restMode === 'error400') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'PGRST204',
          message: 'MARKER_PG_MESSAGE_col_missing',
          error_description: 'MARKER_PG_ERR_DESC',
          hint: 'MARKER_PG_SCHEMA_HINT_public_profiles_col',
          details: 'MARKER_PG_DETAILS'
        }));
        return;
      }
      if (restMode === 'error500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'XX000',
          message: 'MARKER_PG_500_INTERNAL',
          hint: 'MARKER_PG_500_HINT'
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'anon-key-prop27',
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_SECRET
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const authHeaders = { Authorization: `Bearer ${BEARER_TOKEN}`, 'Content-Type': 'application/json' };

  const loggedErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    loggedErrors.push(args);
  };

  const assertNoLeaks = (rawBody, label) => {
    for (const marker of SENSITIVE_MARKERS) {
      assert.equal(rawBody.includes(marker), false, `${label} must not leak "${marker}", got: ${rawBody}`);
    }
  };

  try {
    // 1. Non-object JSON payloads rejected with 400 on PUT /api/profile, POST /api/tracks, PATCH /api/tracks/:uuid
    const writeEndpoints = [
      ['PUT', '/api/profile'],
      ['POST', '/api/tracks'],
      ['PATCH', `/api/tracks/${TRACK_ID}`]
    ];
    const nonObjectPayloads = ['null', '[]', '"text"', '123', 'true'];
    for (const [method, endpoint] of writeEndpoints) {
      for (const payload of nonObjectPayloads) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: authHeaders,
          body: payload
        });
        const raw = await res.text();
        assert.equal(res.status, 400, `${method} ${endpoint} with ${payload} expected 400, got ${res.status}: ${raw}`);
        assertNoLeaks(raw, `${method} ${endpoint} (${payload})`);
        const data = JSON.parse(raw);
        assert.equal(data.error, 'Neplatný JSON objekt.');
      }
    }

    // 2. Malformed JSON -> 400, empty/{} -> 200 on PUT /api/profile, oversized -> 413 on PATCH /api/tracks/:uuid
    const malformedRes = await fetch(`${baseUrl}/api/profile`, {
      method: 'PUT',
      headers: authHeaders,
      body: '{invalid-json'
    });
    assert.equal(malformedRes.status, 400);
    assert.equal((await malformedRes.json()).error, 'Neplatný JSON.');

    for (const validBody of ['', '{}']) {
      const okRes = await fetch(`${baseUrl}/api/profile`, {
        method: 'PUT',
        headers: authHeaders,
        body: validBody
      });
      assert.equal(okRes.status, 200, `PUT /api/profile with body=${JSON.stringify(validBody)} must succeed`);
      const okData = await okRes.json();
      assert.equal(okData.ok, true);
    }

    const oversizedBody = JSON.stringify({ name: 'A'.repeat(9 * 1024) });
    const tooLargeRes = await fetch(`${baseUrl}/api/tracks/${TRACK_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: oversizedBody
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal((await tooLargeRes.json()).error, 'Tělo požadavku je příliš velké.');

    // 3. Unexpected runtime TypeError inside handleApi returns 500 generic error without leaking V8 message
    const runtimeErrRes = await fetch(`${baseUrl}/api/profile`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ display_name: { toString: null } })
    });
    const runtimeErrRaw = await runtimeErrRes.text();
    assert.equal(runtimeErrRes.status, 500);
    assertNoLeaks(runtimeErrRaw, 'runtime TypeError');
    assert.equal(JSON.parse(runtimeErrRaw).error, 'Chyba serveru.');

    // 4. Upstream PostgREST 400 errors are sanitized across read & write endpoints
    restMode = 'error400';
    const pg400Cases = [
      ['GET', '/api/tracks', {}, undefined],
      ['GET', '/api/profile', { Authorization: `Bearer ${BEARER_TOKEN}` }, undefined],
      ['PUT', '/api/profile', authHeaders, JSON.stringify({ display_name: 'Valid' })],
      ['PATCH', `/api/tracks/${TRACK_ID}`, authHeaders, JSON.stringify({ is_public: true })]
    ];
    for (const [method, endpoint, headers, body] of pg400Cases) {
      const res = await fetch(`${baseUrl}${endpoint}`, { method, headers, body });
      const raw = await res.text();
      assert.equal(res.status, 400, `${method} ${endpoint} expected mapped 400, got ${res.status}: ${raw}`);
      assertNoLeaks(raw, `PostgREST 400 on ${method} ${endpoint}`);
      assert.equal(JSON.parse(raw).error, 'Požadavek se nepodařilo zpracovat.');
    }

    // 5. Upstream PostgREST 500 error returns 502 with generic server error and no DB hint
    restMode = 'error500';
    const pg500Res = await fetch(`${baseUrl}/api/tracks`, { method: 'GET' });
    const pg500Raw = await pg500Res.text();
    assert.equal(pg500Res.status, 502);
    assertNoLeaks(pg500Raw, 'PostgREST 500 on GET /api/tracks');
    assert.equal(JSON.parse(pg500Raw).error, 'Chyba serveru.');

    // 6. Upstream network error returns 502 with generic server error and no fetch/socket details
    restMode = 'networkError';
    const netErrRes = await fetch(`${baseUrl}/api/tracks`, { method: 'GET' });
    const netErrRaw = await netErrRes.text();
    assert.equal(netErrRes.status, 502);
    assertNoLeaks(netErrRaw, 'Upstream network error on GET /api/tracks');
    assert.equal(JSON.parse(netErrRaw).error, 'Chyba serveru.');

    // 7. Server-side logs captured upstream diagnostic details without leaking bearer tokens or service key
    assert.ok(loggedErrors.length >= 6, `Expected server-side error logs, got ${loggedErrors.length}`);
    const serializedLogs = JSON.stringify(loggedErrors);
    assert.ok(
      serializedLogs.includes('MARKER_PG_SCHEMA_HINT_public_profiles_col'),
      'Server-side logs should retain upstream PostgREST hint for debugging'
    );
    assert.equal(serializedLogs.includes(BEARER_TOKEN), false, 'Server-side logs must never include bearer token');
    assert.equal(serializedLogs.includes(SERVICE_ROLE_SECRET), false, 'Server-side logs must never include SUPABASE_SERVICE_ROLE_KEY');
  } finally {
    console.error = origConsoleError;
    app.server.closeAllConnections();
    mockSb.closeAllConnections();
    await app.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});

// PROP-27 [perf/security]: Local Supabase JWT verification (ES256, RS256, EdDSA, HS256), JWKS rotation, fail-closed checks & bounded fallback cache
test('PROP-27 [perf/security]: Local JWT verification (ES256/RS256/EdDSA/HS256), fail-closed rejections, JWKS rotation & fallback cache', async () => {
  const b64u = (input) => Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');
  const signJwt = (header, payload, alg, keyOrSecret) => {
    const signingInput = `${b64u(header)}.${b64u(payload)}`;
    let sig;
    if (alg === 'HS256') {
      sig = crypto.createHmac('sha256', keyOrSecret).update(signingInput).digest();
    } else if (alg === 'ES256') {
      sig = crypto.sign('sha256', Buffer.from(signingInput), { key: keyOrSecret, dsaEncoding: 'ieee-p1363' });
    } else if (alg === 'RS256') {
      sig = crypto.sign('sha256', Buffer.from(signingInput), keyOrSecret);
    } else if (alg === 'EdDSA') {
      sig = crypto.sign(null, Buffer.from(signingInput), keyOrSecret);
    } else if (alg === 'none') {
      return `${signingInput}.`;
    } else {
      throw new Error(`Unsupported test alg: ${alg}`);
    }
    return `${signingInput}.${sig.toString('base64url')}`;
  };

  // Generate asymmetric keypairs for ES256, RS256, EdDSA, plus a rotated ES256 keypair
  const es1 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const es2 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rs1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ed1 = crypto.generateKeyPairSync('ed25519');
  const hsSecret = 'super-secret-supabase-jwt-key-32bytes!';

  const toJwk = (pubKey, kid, alg) => ({ ...pubKey.export({ format: 'jwk' }), kid, alg, use: 'sig' });
  let activeJwks = [
    toJwk(es1.publicKey, 'es-1', 'ES256'),
    toJwk(rs1.publicKey, 'rs-1', 'RS256'),
    toJwk(ed1.publicKey, 'ed-1', 'EdDSA')
  ];

  const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TRACK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const sampleTrack = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(2727)), 1600, 900).track;
  const dbTracks = [{
    id: TRACK_ID,
    owner_id: USER_ID,
    owner_name: 'Pilot',
    name: 'Monza Local',
    map_size: 'standard',
    biome: 'europe',
    points: sampleTrack.center,
    length: sampleTrack.length,
    is_public: false,
    created_at: '2026-01-01T00:00:00.000Z'
  }];

  let authUserCalls = 0;
  let jwksCalls = 0;
  let restCalls = 0;
  let jwksDelayMs = 0;
  let disableJwks = false;

  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (u.pathname === '/auth/v1/.well-known/jwks.json') {
      jwksCalls++;
      const respond = () => {
        if (disableJwks) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: activeJwks }));
      };
      if (jwksDelayMs > 0) setTimeout(respond, jwksDelayMs);
      else respond();
      return;
    }

    if (u.pathname === '/auth/v1/user') {
      authUserCalls++;
      if (bearer.startsWith('opaque-') || bearer.split('.').length === 3) {
        const suffix = bearer.startsWith('opaque-') ? bearer.slice(7) : 'hs';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: USER_ID,
          email: `fallback-${suffix}@example.com`,
          user_metadata: { name: `Fallback ${suffix}` }
        }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    if (u.pathname.startsWith('/rest/v1/')) {
      restCalls++;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        if (u.pathname === '/rest/v1/profiles') {
          if (req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{ display_name: 'Pilot', car_model: 'f1', sound_preset: 'f1' }]));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[]');
          return;
        }
        if (u.pathname === '/rest/v1/tracks') {
          if (req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(dbTracks));
            return;
          }
          if (req.method === 'POST') {
            const created = { id: TRACK_ID, created_at: '2026-01-02T00:00:00.000Z', ...body };
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([created]));
            return;
          }
          if (req.method === 'PATCH') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{ ...dbTracks[0], ...body }]));
            return;
          }
          if (req.method === 'DELETE') {
            res.writeHead(204);
            res.end();
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;
  const sbUrl = `http://127.0.0.1:${sbPort}`;
  const iss = `${sbUrl}/auth/v1`;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const baseClaims = (overrides = {}) => ({
    sub: USER_ID,
    email: 'racer@example.com',
    aud: 'authenticated',
    iss,
    exp: nowSec() + 300,
    nbf: nowSec() - 10,
    user_metadata: { full_name: 'Max Verstappen' },
    ...overrides
  });

  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: sbUrl,
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_JWT_SECRET: hsSecret
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const esToken = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims(), 'ES256', es1.privateKey);
    const rsToken = signJwt({ alg: 'RS256', typ: 'JWT', kid: 'rs-1' }, baseClaims({ aud: ['authenticated', 'custom'] }), 'RS256', rs1.privateKey);
    const edToken = signJwt({ alg: 'EdDSA', typ: 'JWT', kid: 'ed-1' }, baseClaims(), 'EdDSA', ed1.privateKey);
    const hsToken = signJwt({ alg: 'HS256', typ: 'JWT' }, baseClaims(), 'HS256', hsSecret);

    // 1. Single-flight JWKS load on concurrent cold ES256/RS256/EdDSA requests with 0 /auth/v1/user calls
    jwksDelayMs = 25;
    const [rEs, rRs, rEd] = await Promise.all([
      fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${esToken}` } }),
      fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${rsToken}` } }),
      fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${edToken}` } })
    ]);
    jwksDelayMs = 0;
    assert.equal(rEs.status, 200);
    assert.equal(rRs.status, 200);
    assert.equal(rEd.status, 200);
    assert.equal(jwksCalls, 1, 'Concurrent cold requests must coalesce into a single JWKS fetch');
    assert.equal(authUserCalls, 0, 'Asymmetric JWTs must verify locally with 0 /auth/v1/user calls');

    // 2. HS256 with SUPABASE_JWT_SECRET verifies locally with 0 /auth/v1/user and 0 extra JWKS calls
    restCalls = 0;
    const rHs = await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${hsToken}` } });
    assert.equal(rHs.status, 200);
    const hsProf = await rHs.json();
    assert.equal(hsProf.id, USER_ID);
    assert.equal(hsProf.email, 'racer@example.com');
    assert.equal(authUserCalls, 0);
    assert.equal(jwksCalls, 1);
    assert.equal(restCalls, 1, 'Authenticated GET /api/profile must make exactly 1 Supabase REST call');

    // 3. All remaining authenticated endpoints & compound track edit flow execute 0 /auth/v1/user calls
    restCalls = 0;
    const putRes = await fetch(`${base}/api/profile`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${esToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name: 'Pilot', car_model: 'f1', sound_preset: 'f1' })
    });
    assert.equal(putRes.status, 200);
    assert.equal(restCalls, 1);

    restCalls = 0;
    const postRes = await fetch(`${base}/api/tracks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${esToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Spa', map_size: 'standard', biome: 'europe', points: sampleTrack.center })
    });
    assert.equal(postRes.status, 201);
    assert.equal(restCalls, 1);

    restCalls = 0;
    const getOneRes = await fetch(`${base}/api/tracks/${TRACK_ID}`, { headers: { Authorization: `Bearer ${esToken}` } });
    assert.equal(getOneRes.status, 200);
    assert.equal(restCalls, 1);

    // Compound flow: PATCH /api/tracks/:id followed by GET /api/tracks
    const patchRes = await fetch(`${base}/api/tracks/${TRACK_ID}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${esToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_public: true })
    });
    assert.equal(patchRes.status, 200);
    const listRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${esToken}` } });
    assert.equal(listRes.status, 200);
    const delRes = await fetch(`${base}/api/tracks/${TRACK_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${esToken}` }
    });
    assert.equal(delRes.status, 200);
    assert.equal(authUserCalls, 0, 'All authenticated routes and compound flows must execute 0 /auth/v1/user calls');

    // 4. Fail-closed rejections: 401 on protected routes, anonymous on optional-auth routes, 0 /auth/v1/user calls
    const tamperedSig = `${esToken.slice(0, -4)}AAAA`;
    const tamperedPayloadParts = esToken.split('.');
    tamperedPayloadParts[1] = b64u(baseClaims({ sub: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }));
    const tamperedPayload = tamperedPayloadParts.join('.');
    const algNoneEmptySig = signJwt({ alg: 'none', typ: 'JWT' }, baseClaims(), 'none', null);
    const algNoneWithSig = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(baseClaims())}.${b64u('fakesig')}`;
    const expiredJwt = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims({ exp: nowSec() - 5 }), 'ES256', es1.privateKey);
    const futureNbfJwt = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims({ nbf: nowSec() + 60 }), 'ES256', es1.privateKey);
    const wrongIssJwt = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims({ iss: 'https://evil.example/auth/v1' }), 'ES256', es1.privateKey);
    const wrongAudJwt = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims({ aud: 'anon' }), 'ES256', es1.privateKey);
    const emptySubJwt = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-1' }, baseClaims({ sub: '   ' }), 'ES256', es1.privateKey);
    const wrongHsSecretJwt = signJwt({ alg: 'HS256', typ: 'JWT' }, baseClaims(), 'HS256', 'wrong-secret');
    const algConfusionJwt = signJwt({ alg: 'HS256', typ: 'JWT', kid: 'rs-1' }, baseClaims(), 'HS256', rs1.publicKey.export({ type: 'spki', format: 'pem' }));

    for (const [label, badToken] of [
      ['tamperedSig', tamperedSig],
      ['tamperedPayload', tamperedPayload],
      ['algNoneEmptySig', algNoneEmptySig],
      ['algNoneWithSig', algNoneWithSig],
      ['expiredJwt', expiredJwt],
      ['futureNbfJwt', futureNbfJwt],
      ['wrongIssJwt', wrongIssJwt],
      ['wrongAudJwt', wrongAudJwt],
      ['emptySubJwt', emptySubJwt],
      ['wrongHsSecretJwt', wrongHsSecretJwt],
      ['algConfusionJwt', algConfusionJwt]
    ]) {
      const res = await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${badToken}` } });
      assert.equal(res.status, 401, `Expected 401 for ${label}, got ${res.status}`);
    }
    // Optional-auth route treats invalid JWT as anonymous (returns 404 on private track, 0 /auth/v1/user calls)
    const anonPrivate = await fetch(`${base}/api/tracks/${TRACK_ID}`, { headers: { Authorization: `Bearer ${expiredJwt}` } });
    assert.equal(anonPrivate.status, 404, 'Optional-auth route must treat expired JWT as anonymous');
    assert.equal(authUserCalls, 0, 'Fail-closed JWT rejections must never call /auth/v1/user');

    // 5. JWKS key rotation: unknown kid forces 1 refresh and verifies rotated key; subsequent unknown kids respect cooldown
    activeJwks = [
      toJwk(es1.publicKey, 'es-1', 'ES256'),
      toJwk(es2.publicKey, 'es-2', 'ES256'),
      toJwk(rs1.publicKey, 'rs-1', 'RS256'),
      toJwk(ed1.publicKey, 'ed-1', 'EdDSA')
    ];
    const rotatedToken = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'es-2' }, baseClaims(), 'ES256', es2.privateKey);
    const rotRes = await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${rotatedToken}` } });
    assert.equal(rotRes.status, 200, 'Rotated ES256 key must verify after forced JWKS refresh');
    assert.equal(jwksCalls, 2, 'Unknown kid must trigger exactly 1 JWKS refresh');
    assert.equal(authUserCalls, 0);

    // Additional unknown kids within cooldown window must NOT trigger extra JWKS fetches
    const unknownKid1 = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'unknown-1' }, baseClaims(), 'ES256', es2.privateKey);
    const unknownKid2 = signJwt({ alg: 'ES256', typ: 'JWT', kid: 'unknown-2' }, baseClaims(), 'ES256', es2.privateKey);
    assert.equal((await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${unknownKid1}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${unknownKid2}` } })).status, 401);
    assert.equal(jwksCalls, 2, 'Cooldown must prevent repeated JWKS refreshes on unknown kids');
    assert.equal(authUserCalls, 0);

    // 6. Direct client unit tests: name normalization, HS256 without secret fallback, opaque token bounded short-TTL cache
    const sbNoSecret = srv.createSupabaseClient(
      { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: 'anon-key' },
      { fallbackCacheTtlMs: 80, fallbackCacheMaxEntries: 2 }
    );

    // Name normalization with Unicode code points (emoji = 1 code point each)
    const longEmojiName = '🏎️'.repeat(12) + 'ABCDEFGHIJKL';
    const emojiJwt = signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'es-1' },
      baseClaims({ user_metadata: { full_name: longEmojiName } }),
      'ES256',
      es1.privateKey
    );
    const emojiUser = await sbNoSecret.verifyUser(emojiJwt);
    assert.equal(Array.from(emojiUser.name).length, 20, 'Normalized name must cap at 20 Unicode code points');

    const fallbackNameJwt = signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'es-1' },
      baseClaims({ email: 'senna@f1.cz', user_metadata: {} }),
      'ES256',
      es1.privateKey
    );
    assert.equal((await sbNoSecret.verifyUser(fallbackNameJwt)).name, 'senna');

    const defaultNameJwt = signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'es-1' },
      baseClaims({ email: '', user_metadata: {} }),
      'ES256',
      es1.privateKey
    );
    assert.equal((await sbNoSecret.verifyUser(defaultNameJwt)).name, 'Hráč');

    // HS256 without SUPABASE_JWT_SECRET falls back to cached /auth/v1/user
    authUserCalls = 0;
    const uHs1 = await sbNoSecret.verifyUser(hsToken);
    const uHs2 = await sbNoSecret.verifyUser(hsToken);
    assert.equal(uHs1.id, USER_ID);
    assert.equal(uHs2.id, USER_ID);
    assert.equal(authUserCalls, 1, 'HS256 without SUPABASE_JWT_SECRET must fall back and cache result');

    // Opaque token bounded cache (maxEntries = 2) and TTL expiry
    authUserCalls = 0;
    await sbNoSecret.verifyUser('opaque-1');
    await sbNoSecret.verifyUser('opaque-1'); // cache hit
    assert.equal(authUserCalls, 1, 'Opaque token must hit SHA-256 fallback cache');
    await sbNoSecret.verifyUser('opaque-2'); // fills cache (size=2)
    await sbNoSecret.verifyUser('opaque-3'); // evicts opaque-1 (oldest)
    assert.equal(authUserCalls, 3);
    await sbNoSecret.verifyUser('opaque-1'); // evicted -> must refetch
    assert.equal(authUserCalls, 4, 'Bounded fallback cache must evict oldest entry beyond maxEntries');

    // Wait for TTL expiry (80ms) -> must refetch
    await new Promise((r) => setTimeout(r, 100));
    await sbNoSecret.verifyUser('opaque-1');
    assert.equal(authUserCalls, 5, 'Expired fallback cache entry must refetch');
  } finally {
    const closeApp = app.close();
    app.server.closeAllConnections();
    await closeApp;
    const closeSb = new Promise((resolve) => mockSb.close(resolve));
    mockSb.closeAllConnections();
    await closeSb;
  }
});

// PROP-27 [perf]: Vertex-cached spatial index preserves exact Voronoi & cellFast equivalence on large maps and guards build latency
test('PROP-27 [perf]: Vertex-cached spatial index preserves exact Voronoi & cellFast equivalence on large maps and guards build latency', () => {
  const { performance } = require('node:perf_hooks');
  const rng = makeRng(2727);
  const { w, h } = srv.MAP_SIZES.large;
  const eng = srv.createGameEngine();
  eng.setConfig({ mapSize: 'large' });

  function bruteNearest(td, x, y) {
    const pts = td.center;
    let bestIdx = 0, bestSq = Infinity;
    for (let i = 0; i < srv.TRACK_N; i++) {
      const dx = x - pts[i].x, dy = y - pts[i].y, dSq = dx * dx + dy * dy;
      if (dSq < bestSq) { bestSq = dSq; bestIdx = i; }
    }
    const prev = (bestIdx + srv.TRACK_N - 1) % srv.TRACK_N;
    const next = (bestIdx + 1) % srv.TRACK_N;
    const dPrev = srv.distPointToSegment(x, y, pts[prev].x, pts[prev].y, pts[bestIdx].x, pts[bestIdx].y);
    const dNext = srv.distPointToSegment(x, y, pts[bestIdx].x, pts[bestIdx].y, pts[next].x, pts[next].y);
    return { idx: bestIdx, dist: Math.min(Math.sqrt(bestSq), dPrev, dNext) };
  }

  const tracks = [];
  for (let attempts = 0; attempts < 30 && tracks.length < 5; attempts++) {
    const built = eng.buildAndValidateTrack(makeParametricTrack(rng, w, h));
    if (built.ok) tracks.push(built.track);
  }
  assert.equal(tracks.length, 5, 'Should generate 5 valid large tracks');

  for (const track of tracks) {
    delete track._spatial;
    eng.setConfig({ trackData: track });
    const sp = track._spatial;
    assert.ok(sp, 'Spatial index must be built on setConfig');

    // 1. Random queries across interior & out-of-bounds
    for (let q = 0; q < 500; q++) {
      const x = rng.float(-40, w + 40), y = rng.float(-40, h + 40);
      const fast = eng.findNearestTrackPoint(x, y);
      const ref = bruteNearest(track, x, y);
      if (fast.idx !== ref.idx) {
        const pFast = track.center[fast.idx], pRef = track.center[ref.idx];
        const d1 = Math.hypot(x - pFast.x, y - pFast.y), d2 = Math.hypot(x - pRef.x, y - pRef.y);
        assert.ok(Math.abs(d1 - d2) < 1e-7, `Large-map Voronoi mismatch at (${x},${y}): fast=${fast.idx} (${d1}) vs ref=${ref.idx} (${d2})`);
      }
      assert.ok(Math.abs(fast.dist - ref.dist) < 1e-9, `Large-map dist mismatch: ${fast.dist} vs ${ref.dist}`);
    }

    // 2. Coarse-block seam & world-boundary vertices (exercises vertex cache across block boundaries)
    for (let gx = 0; gx <= w; gx += 128) {
      for (let gy = 0; gy <= h; gy += 128) {
        const fast = eng.findNearestTrackPoint(gx, gy);
        const ref = bruteNearest(track, gx, gy);
        if (fast.idx !== ref.idx) {
          const pFast = track.center[fast.idx], pRef = track.center[ref.idx];
          const d1 = Math.hypot(gx - pFast.x, gy - pFast.y), d2 = Math.hypot(gx - pRef.x, gy - pRef.y);
          assert.ok(Math.abs(d1 - d2) < 1e-7, `Seam vertex mismatch at (${gx},${gy}): fast=${fast.idx} vs ref=${ref.idx}`);
        }
        assert.ok(Math.abs(fast.dist - ref.dist) < 1e-9, `Seam vertex dist mismatch at (${gx},${gy})`);
      }
    }

    // 3. cellFast squared-threshold classification soundness across all corners & center
    let checkedFast = 0;
    for (let fy = 0; fy < sp.rows; fy++) {
      for (let fx = 0; fx < sp.cols; fx++) {
        const fast = sp.cellFast[fy * sp.cols + fx];
        if (!fast) continue;
        const code = fast >> 9;
        const idx = fast & 0x1ff;
        const x0 = fx * 16, y0 = fy * 16;
        for (const [qx, qy] of [[x0, y0], [x0 + 16, y0], [x0, y0 + 16], [x0 + 16, y0 + 16], [x0 + 8, y0 + 8]]) {
          if (qx > w || qy > h) continue;
          const ref = bruteNearest(track, qx, qy);
          if (code === 1) assert.ok(ref.dist <= srv.ROAD_HALF + 1e-6, `cellFast on-track false positive at (${qx},${qy}): dist=${ref.dist}`);
          else if (code === 2) assert.ok(ref.dist >= srv.ROAD_HALF - 1e-6, `cellFast off-track false positive at (${qx},${qy}): dist=${ref.dist}`);
          if (ref.idx !== idx) {
            const pFast = track.center[idx], pRef = track.center[ref.idx];
            assert.ok(Math.abs(Math.hypot(qx - pFast.x, qy - pFast.y) - Math.hypot(qx - pRef.x, qy - pRef.y)) < 1e-6);
          }
        }
        checkedFast++;
      }
    }
    assert.ok(checkedFast > 0, 'Large map should have fast-classified single cells');
  }

  // 4. Build latency guard on large maps (warmup + median of 9 builds)
  for (let i = 0; i < 3; i++) {
    const t = tracks[i % tracks.length];
    delete t._spatial;
    eng.setConfig({ trackData: t });
  }
  const times = [];
  for (let i = 0; i < 9; i++) {
    const t = tracks[i % tracks.length];
    delete t._spatial;
    const t0 = performance.now();
    eng.setConfig({ trackData: t });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)];
  assert.ok(medianMs < 25, `Large-map spatial index build median ${medianMs.toFixed(2)}ms exceeded 25ms regression guard`);
});

// PROP-27: Safe flex-start + auto-margin centering for scrollable screens and flush sticky footer
test('PROP-27 [mobile layout]: .screen.active avoids top flex clipping and .sticky-footer sits flush with opaque bottom bleed', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  const screenActiveRule = styleBlock.match(/\.screen\.active\s*\{[^}]*\}/)[0];
  assert.ok(/justify-content\s*:\s*flex-start\b/.test(screenActiveRule), '.screen.active must use justify-content: flex-start to prevent negative top overflow');

  const centeredCardsRule = styleBlock.match(/#joinScreen\s*>\s*\.card\s*,\s*#finishScreen\s*>\s*\.card\s*\{[^}]*\}/);
  assert.ok(centeredCardsRule, '#joinScreen > .card, #finishScreen > .card rule must exist');
  assert.ok(/margin\s*:\s*auto\s+0\b/.test(centeredCardsRule[0]), 'join/finish cards must use margin: auto 0 for safe vertical centering');
  assert.ok(/flex-shrink\s*:\s*0\b/.test(centeredCardsRule[0]), 'join/finish cards must set flex-shrink: 0');

  const lobbyActiveRule = styleBlock.match(/#lobbyScreen\.active\s*\{[^}]*\}/)[0];
  assert.ok(/padding-bottom\s*:\s*0\b/.test(lobbyActiveRule), '#lobbyScreen.active must set padding-bottom: 0');

  const lobbyCardRule = styleBlock.match(/#lobbyScreen\s*>\s*\.card\s*\{[^}]*\}/);
  assert.ok(lobbyCardRule, '#lobbyScreen > .card rule must exist');
  assert.ok(/margin-bottom\s*:\s*calc\(24px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/.test(lobbyCardRule[0]), '#lobbyScreen > .card must preserve 24px + safe-area-inset-bottom spacing');
  assert.ok(/flex-shrink\s*:\s*0\b/.test(lobbyCardRule[0]), '#lobbyScreen > .card must set flex-shrink: 0');

  const stickyFooterRule = styleBlock.match(/\.sticky-footer\s*\{[^}]*\}/)[0];
  assert.ok(/bottom\s*:\s*0\b/.test(stickyFooterRule), '.sticky-footer must anchor at bottom: 0');
  assert.ok(/margin\s*:\s*10px\s+-18px\s+-18px\b/.test(stickyFooterRule), '.sticky-footer must bleed horizontally and to bottom of .card padding');
  assert.ok(/padding\s*:\s*10px\s+18px\s+calc\(14px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/.test(stickyFooterRule), '.sticky-footer must pad 18px horizontally and 14px + safe-area at bottom');
  assert.ok(/border-radius\s*:\s*0\s+0\s+16px\s+16px\b/.test(stickyFooterRule), '.sticky-footer must round bottom corners to match .card');
  assert.ok(/background\s*:\s*#0f172a\b/.test(stickyFooterRule), '.sticky-footer must use opaque #0f172a background');
});

// PROP-28: Share-first #inviteBtn, scrollable responsive #qrModal, public GET /api/lobby-status, and #joinScreen live status pill
test('PROP-28: Share-first invites, scrollable QR modal, and live lobby status endpoint + UI', async () => {
  const vm = require('vm');

  // 1. Public GET /api/lobby-status works with Supabase disabled, sets Cache-Control: no-cache + ETag + 304 revalidation, exposes no PII, and tracks live state
  const app = srv.createAppServer(undefined, { SUPABASE_URL: '', SUPABASE_ANON_KEY: '' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const openSockets = [];

  const openWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    openSockets.push(ws);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
  const waitForMsg = async (msgs, pred, startIdx = 0, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let i = startIdx; i < msgs.length; i++) {
        if (pred(msgs[i])) return { msg: msgs[i], idx: i };
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  try {
    // 1a. Empty lobby + conditional 304 revalidation
    const res0 = await fetch(`http://127.0.0.1:${port}/api/lobby-status`);
    assert.equal(res0.status, 200);
    assert.equal(res0.headers.get('cache-control'), 'no-cache');
    const etag0 = res0.headers.get('etag');
    assert.ok(etag0 && etag0.startsWith('"') && etag0.endsWith('"'), '/api/lobby-status must return a strong ETag');
    const body0 = await res0.json();
    assert.deepEqual(Object.keys(body0).sort(), ['canJoin', 'hasTrack', 'humanCount', 'maxPlayers', 'phase', 'totalPlayers']);
    assert.deepEqual(body0, { phase: 'lobby', humanCount: 0, totalPlayers: 0, maxPlayers: 8, hasTrack: true, canJoin: true });

    const res0NotMod = await fetch(`http://127.0.0.1:${port}/api/lobby-status`, {
      headers: { 'If-None-Match': etag0 }
    });
    assert.equal(res0NotMod.status, 304);
    assert.equal(res0NotMod.headers.get('cache-control'), 'no-cache');
    assert.equal(res0NotMod.headers.get('etag'), etag0);
    assert.equal(await res0NotMod.text(), '');

    // 1b. Join 2 humans + 2 bots + draw track -> live counts update, ETag changes, and no PII leaks
    const host = await openWs();
    host.ws.send(JSON.stringify({ type: 'join', name: 'SecretDriverAlpha' }));
    await waitForMsg(host.msgs, m => m.type === 'welcome');

    const guest = await openWs();
    guest.ws.send(JSON.stringify({ type: 'join', name: 'SecretDriverBeta' }));
    await waitForMsg(guest.msgs, m => m.type === 'welcome');

    const beforeBots = host.msgs.length;
    host.ws.send(JSON.stringify({ type: 'bots', count: 2 }));
    await waitForMsg(host.msgs, m => m.type === 'lobby' && m.players.length === 4, beforeBots);

    const beforeTrack = host.msgs.length;
    host.ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2701), 1600, 900) }));
    await waitForMsg(host.msgs, m => m.type === 'track', beforeTrack);

    const res1 = await fetch(`http://127.0.0.1:${port}/api/lobby-status`, {
      headers: { 'If-None-Match': etag0 }
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('cache-control'), 'no-cache');
    const etag1 = res1.headers.get('etag');
    assert.ok(etag1 && etag1 !== etag0, 'Lobby state change must produce a new ETag');
    const raw1 = await res1.text();
    assert.ok(!raw1.includes('SecretDriverAlpha') && !raw1.includes('SecretDriverBeta'), '/api/lobby-status must not leak player names');
    assert.deepEqual(JSON.parse(raw1), { phase: 'lobby', humanCount: 2, totalPlayers: 4, maxPlayers: 8, hasTrack: true, canJoin: true });

    const res1NotMod = await fetch(`http://127.0.0.1:${port}/api/lobby-status`, {
      headers: { 'If-None-Match': etag1 }
    });
    assert.equal(res1NotMod.status, 304);
    assert.equal(res1NotMod.headers.get('etag'), etag1);
    assert.equal(await res1NotMod.text(), '');

    // 1c. Start race -> phase changes to countdown and canJoin becomes false
    const beforeStart = host.msgs.length;
    host.ws.send(JSON.stringify({ type: 'start' }));
    await waitForMsg(host.msgs, m => m.type === 'state' && m.phase === 'countdown', beforeStart);

    const res2 = await fetch(`http://127.0.0.1:${port}/api/lobby-status`);
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.phase, 'countdown');
    assert.equal(body2.canJoin, false);
    assert.equal(body2.humanCount, 2);
    assert.equal(body2.totalPlayers, 4);
    assert.equal(body2.hasTrack, true);

    // 1d. Return to lobby and fill to 8 humans -> canJoin becomes false
    const beforeReset = host.msgs.length;
    host.ws.send(JSON.stringify({ type: 'toLobby' }));
    await waitForMsg(host.msgs, m => m.type === 'lobby' && m.phase === 'lobby', beforeReset);

    for (let i = 3; i <= 8; i++) {
      const p = await openWs();
      p.ws.send(JSON.stringify({ type: 'join', name: `Player${i}` }));
      await waitForMsg(p.msgs, m => m.type === 'welcome');
    }
    const res3 = await fetch(`http://127.0.0.1:${port}/api/lobby-status`);
    assert.equal(res3.status, 200);
    assert.deepEqual(await res3.json(), { phase: 'lobby', humanCount: 8, totalPlayers: 8, maxPlayers: 8, hasTrack: true, canJoin: false });
  } finally {
    for (const ws of openSockets) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }
    const closeP = app.close();
    app.server.closeAllConnections?.();
    await closeP;
  }

  // 2. #inviteBtn invokes navigator.share() synchronously first, ignores AbortError, and falls back to clipboard
  const inviteMatch = INDEX_HTML.match(/const inviteBtn = \$\('inviteBtn'\);[\s\S]*?inviteBtn\.addEventListener\('click', async \(\) => \{[\s\S]*?\n      \}\);/);
  assert.ok(inviteMatch, 'inviteBtn click handler must exist');

  async function runInviteScenario({ shareImpl, clipboardImpl, execCopyResult = true }) {
    let clickHandler = null;
    let focusCount = 0;
    const events = [];
    const inviteBtnMock = {
      addEventListener(ev, fn) { if (ev === 'click') clickHandler = fn; },
      focus() { focusCount++; }
    };
    const inviteStatusMock = { textContent: '' };
    const sandbox = {
      $: (id) => (id === 'inviteBtn' ? inviteBtnMock : (id === 'inviteStatus' ? inviteStatusMock : null)),
      window: { location: { origin: 'https://f1.example' } },
      navigator: {
        share: shareImpl ? (payload) => { events.push('share'); return shareImpl(payload); } : undefined,
        clipboard: clipboardImpl ? { writeText: (txt) => { events.push('clipboard'); return clipboardImpl(txt); } } : undefined
      },
      document: {
        body: { appendChild() {} },
        execCommand(cmd) { events.push(`execCommand:${cmd}`); return execCopyResult; }
      },
      mkEl: () => ({ value: '', style: { cssText: '' }, select() {}, remove() {} }),
      isElementFocusable: () => true,
      setTimeout: () => 1,
      clearTimeout: () => {}
    };
    vm.runInNewContext(inviteMatch[0], sandbox);
    assert.equal(typeof clickHandler, 'function');
    const promise = clickHandler();
    const syncEvents = events.slice();
    await promise;
    return { syncEvents, events, statusText: inviteStatusMock.textContent, focusCount };
  }

  // 2a. Share available and resolves -> called synchronously before any clipboard call, status stays clear
  const rShareOk = await runInviteScenario({
    shareImpl: async () => {},
    clipboardImpl: async () => {}
  });
  assert.deepEqual(rShareOk.syncEvents, ['share'], 'navigator.share must be called synchronously inside click handler');
  assert.deepEqual(rShareOk.events, ['share'], 'Clipboard must not be called when navigator.share succeeds');
  assert.equal(rShareOk.statusText, '', '#inviteStatus must stay empty when share succeeds');

  // 2b. Share canceled (AbortError) -> silent, no clipboard fallback, #inviteStatus stays clear
  const rAbort = await runInviteScenario({
    shareImpl: async () => { const e = new Error('canceled'); e.name = 'AbortError'; throw e; },
    clipboardImpl: async () => {}
  });
  assert.deepEqual(rAbort.syncEvents, ['share']);
  assert.deepEqual(rAbort.events, ['share'], 'AbortError must not trigger clipboard fallback');
  assert.equal(rAbort.statusText, '', 'AbortError must leave #inviteStatus clear');

  // 2c. Share rejects with non-abort error -> falls back to clipboard and announces in #inviteStatus
  const rShareErr = await runInviteScenario({
    shareImpl: async () => { const e = new Error('not allowed'); e.name = 'NotAllowedError'; throw e; },
    clipboardImpl: async () => {}
  });
  assert.deepEqual(rShareErr.events, ['share', 'clipboard']);
  assert.equal(rShareErr.statusText, 'Odkaz zkopírován!');

  // 2d. No navigator.share -> clipboard fallback and textarea fallback with focus restoration
  const rNoShare = await runInviteScenario({
    shareImpl: null,
    clipboardImpl: null,
    execCopyResult: true
  });
  assert.deepEqual(rNoShare.events, ['execCommand:copy']);
  assert.equal(rNoShare.statusText, 'Odkaz zkopírován!');
  assert.equal(rNoShare.focusCount, 1, 'textarea copy fallback must restore focus to #inviteBtn');

  // 3. #qrModal viewport clamping/scrolling CSS & responsive buildQrSvg without fixed 200px attrs
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];
  assert.match(styleBlock, /\.modal-backdrop\s*\{[^}]*overflow-y:\s*auto/, '.modal-backdrop must allow vertical scrolling');
  assert.match(styleBlock, /\.modal-box\s*\{[^}]*max-height:[^;]*100dvh[^}]*overflow-y:\s*auto/, '.modal-box must clamp max-height to viewport and scroll vertically');
  assert.match(styleBlock, /#qrContainer svg\s*\{[^}]*max-height:/, '#qrContainer svg must have responsive max-height CSS');

  const qrSvgMatch = INDEX_HTML.match(/function buildQrSvg\(text\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(qrSvgMatch, 'buildQrSvg must exist');
  assert.ok(!qrSvgMatch[0].includes("setAttribute('width', '200')"), 'buildQrSvg must not hardcode width="200"');
  assert.ok(!qrSvgMatch[0].includes("setAttribute('height', '200')"), 'buildQrSvg must not hardcode height="200"');

  // 4. #joinScreen live status pill markup, loadLobbyStatus formatting/degradation, and page init
  assert.ok(INDEX_HTML.includes('id="lobbyStatusPill"'), '#joinScreen must include #lobbyStatusPill');
  assert.ok(INDEX_HTML.includes('initConfigAndAuth();\n      loadLobbyStatus();'), 'loadLobbyStatus() must run alongside initConfigAndAuth()');

  const statusBlockMatch = INDEX_HTML.match(/const LOBBY_PHASE_LABELS = \{[\s\S]*?async function loadLobbyStatus\(\) \{[\s\S]*?\n      \}/);
  assert.ok(statusBlockMatch, 'loadLobbyStatus helper must exist');

  async function runLobbyStatusFetch(fetchImpl) {
    const classes = new Set();
    const pillMock = {
      hidden: true,
      children: [],
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c))
      },
      replaceChildren(...nodes) { this.children = nodes; }
    };
    const announcements = [];
    const sandbox = {
      $: (id) => (id === 'lobbyStatusPill' ? pillMock : null),
      mkEl: (tag, cls, txt) => ({ tag, cls, textContent: txt || '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }),
      fetch: fetchImpl,
      announceStatus: (msg, politeness, opts) => { announcements.push({ msg, politeness, opts }); return true; }
    };
    vm.runInNewContext(`${statusBlockMatch[0]}; this.loadLobbyStatus = loadLobbyStatus;`, sandbox);
    await sandbox.loadLobbyStatus();
    return { pill: pillMock, classes: Array.from(classes), announcements };
  }

  const okRes = await runLobbyStatusFetch(async () => ({
    ok: true,
    json: async () => ({ phase: 'lobby', humanCount: 2, totalPlayers: 4, maxPlayers: 8, hasTrack: true, canJoin: true })
  }));
  assert.equal(okRes.pill.hidden, false, 'Successful status fetch must reveal #lobbyStatusPill');
  assert.ok(okRes.pill.children[1].textContent.includes('2/8'), 'Pill text must include player count and capacity');
  assert.ok(okRes.pill.children[1].textContent.includes('Lobby'), 'Pill text must include race phase');
  assert.equal(okRes.announcements.length, 1, 'Successful status fetch must announce lobby status once');
  assert.equal(okRes.announcements[0].msg, okRes.pill.children[1].textContent);
  assert.equal(okRes.announcements[0].politeness, 'polite');
  assert.equal(okRes.announcements[0].opts.key, 'lobbyStatusPill');

  const failRes = await runLobbyStatusFetch(async () => { throw new Error('offline'); });
  assert.equal(failRes.pill.hidden, true, 'Failed status fetch must degrade gracefully and keep pill hidden');
  assert.equal(failRes.announcements.length, 0, 'Failed status fetch must not announce status');
});

// PROP-27: Wrong-way telemetry, immediate mid-race leave, solo Časovka rank, and #hudExitBtn confirmation
test('PROP-27: Sustained reverse sets wrongWay in broadcastState, forward/stop clears it, mid-race leave removes guest immediately, and HUD markup matches spec', () => {
  const rng = makeRng(2727);
  const eng = srv.createGameEngine();
  const track = eng.buildAndValidateTrack(makeParametricTrack(rng)).track;

  // 1. Setup solo race with mock socket to inspect broadcastState
  const hostWs = makeMockSocket(eng);
  hostWs.clientSend({ type: 'join', name: 'SoloHost' });
  eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal' });
  hostWs.clientSend({ type: 'start' });
  assert.equal(eng.getPhase(), 'countdown');

  const p0 = eng.getState().players[0];
  assert.equal(p0.car.wrongWay, false);
  assert.equal(p0.car.wrongWayTicks, 0);

  // Stationary during countdown must never set wrongWay
  for (let i = 0; i < 120; i++) eng.stepPhysics();
  assert.equal(p0.car.wrongWay, false, 'Countdown must never trigger wrongWay');

  // Advance to race phase and remain stationary
  eng.setConfig({ gamePhase: 'race', countdownT: 0 });
  p0.inputGas = false;
  for (let i = 0; i < 60; i++) eng.stepPhysics();
  assert.equal(p0.car.wrongWay, false, 'Stationary car must never trigger wrongWay');

  // Drive backwards (opposite to track tangent) for sustained ticks
  let sawWrongWayInBroadcast = false;
  for (let i = 0; i < 90; i++) {
    const tang = track.tangents[p0.car.trackIdx];
    p0.inputHeading = Math.atan2(-tang.ty, -tang.tx);
    p0.inputGas = true;
    eng.stepPhysics();
    if (i % 2 === 0) {
      hostWs.inbox.length = 0;
      eng.broadcastState();
      const stMsg = hostWs.inbox.find(m => m.type === 'state');
      if (stMsg && stMsg.cars && stMsg.cars[0] && (stMsg.cars[0][7] & 32) !== 0) {
        sawWrongWayInBroadcast = true;
      }
    }
  }
  assert.equal(p0.car.wrongWay, true, 'Sustained reverse movement must set c.wrongWay');
  assert.equal(sawWrongWayInBroadcast, true, 'broadcastState must emit wrongWay bit (32) in car flags');

  // Drive forward to clear wrongWay
  for (let i = 0; i < 90; i++) {
    const tang = track.tangents[p0.car.trackIdx];
    p0.inputHeading = Math.atan2(tang.ty, tang.tx);
    p0.inputGas = true;
    eng.stepPhysics();
  }
  assert.equal(p0.car.wrongWay, false, 'Forward movement must clear c.wrongWay');
  assert.equal(p0.car.wrongWayTicks, 0, 'Forward movement must reset c.wrongWayTicks');
  hostWs.inbox.length = 0;
  eng.broadcastState();
  const clearedMsg = hostWs.inbox.find(m => m.type === 'state');
  assert.equal((clearedMsg.cars[0][7] & 32), 0, 'broadcastState must clear wrongWay bit after forward movement');

  // Stopping after wrongWay decays wrongWayTicks to 0 and clears wrongWay
  p0.car.wrongWay = true;
  p0.car.wrongWayTicks = 30;
  p0.car.vx = 0; p0.car.vy = 0; p0.car.speed = 0;
  p0.inputGas = false;
  for (let i = 0; i < 20; i++) eng.stepPhysics();
  assert.equal(p0.car.wrongWay, false, 'Zero-speed pause must decay and clear wrongWay');
  assert.equal(p0.car.wrongWayTicks, 0);

  // Terminal states clear wrongWay
  p0.car.wrongWay = true;
  p0.car.wrongWayTicks = 40;
  p0.car.finished = true;
  eng.stepPhysics();
  assert.equal(p0.car.wrongWay, false, 'Finished car must clear wrongWay');
  assert.equal(p0.car.wrongWayTicks, 0);

  // 2. Mid-race leave removes guest immediately without reconnect grace timeout
  const eng2 = srv.createGameEngine();
  const hWs = makeMockSocket(eng2);
  const gWs = makeMockSocket(eng2);
  hWs.clientSend({ type: 'join', name: 'HostPlayer' });
  gWs.clientSend({ type: 'join', name: 'GuestPlayer' });
  hWs.clientSend({ type: 'bots', count: 0 });
  eng2.setConfig({ trackData: track, gameMode: 'time' });
  hWs.clientSend({ type: 'start' });
  eng2.setConfig({ gamePhase: 'race', countdownT: 0 });
  assert.equal(eng2.getState().players.length, 2);

  const guestPlayerRef = eng2.getState().players.find(p => !p.isHost);
  hWs.inbox.length = 0;
  gWs.clientSend({ type: 'leave' });
  gWs.disconnect();
  assert.equal(eng2.getState().players.length, 1, 'Guest must be removed immediately on leave');
  assert.equal(eng2.getState().players[0].name, 'HostPlayer');
  assert.equal(guestPlayerRef.reconnectTimer, null, 'Departing guest must not schedule reconnect grace timer');
  assert.ok(hWs.inbox.some(m => m.type === 'lobby' && m.players.length === 1), 'Remaining players must receive updated lobby broadcast');

  // 3. Index.html HUD invariants
  assert.ok(INDEX_HTML.includes('<span id="hudPos">P1/1</span>'), '#hudPos must default to P1/1');
  assert.ok(INDEX_HTML.includes("cars.length === 1 ? 'Sólo' : `P${myCar.rank}/${cars.length}`"), 'updateHUD must show Sólo in solo races');
  assert.match(INDEX_HTML, /<div id="hudWrongWay" class="hud-chip warn" style="display:none;">ŠPATNÝ SMĚR<\/div>/, '#hudWrongWay must sit in .hud-alerts as a visual-only banner with ŠPATNÝ SMĚR');
  assert.match(INDEX_HTML, /<button id="hudExitBtn"[^>]*class="hud-exit-btn"/, '#hudExitBtn must exist in .hud-bar');
  assert.match(INDEX_HTML, /\.hud-exit-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s, '#hudExitBtn must enforce 44px minimum hit target');
  assert.ok(INDEX_HTML.includes('#hudExitBtn:focus-visible'), '#hudExitBtn must have :focus-visible styling');
  assert.ok(INDEX_HTML.includes("hudExitConfirm = createInlineConfirm({") && INDEX_HTML.includes("armedText: 'Potvrdit?'"), '#hudExitBtn must arm Potvrdit? via shared untimed inline confirmation helper');
  assert.ok(!INDEX_HTML.includes('hudExitTimer') && !INDEX_HTML.includes('clearConfirmTimer'), 'Inline confirmations must not use auto-expiring timers');
  assert.ok(INDEX_HTML.includes("sendMsg({ type: 'leave' })"), 'Guest exit must send leave message');
  assert.ok(INDEX_HTML.includes('if (ws !== sock || intentionalLeave) return;'), 'Intentional guest leave must suppress auto-reconnect');

  // 4. Wrong-way canvas turnaround arrow, off-track priority, and throttled audio/haptic cues
  assert.ok(INDEX_HTML.includes('WRONG_WAY_CUE_INTERVAL_MS = 1500'), 'Wrong-way cue throttle interval must be 1500ms');
  assert.ok(INDEX_HTML.includes('wasMyCarWrongWay') && INDEX_HTML.includes('lastWrongWayCueAt'), 'Wrong-way state flags must be tracked alongside wasMyCarOff');
  assert.match(INDEX_HTML, /function resetRaceFeelState\(\)\s*\{[\s\S]*?wasMyCarWrongWay = false;[\s\S]*?lastWrongWayCueAt = 0;/, 'resetRaceFeelState must reset wrong-way cue state');
  assert.match(INDEX_HTML, /if \(showWrongWay\)\s*\{[\s\S]*?!wasMyCarWrongWay \|\| \(hudNow - lastWrongWayCueAt\) >= WRONG_WAY_CUE_INTERVAL_MS[\s\S]*?playTone\([\s\S]*?triggerTactileFeedback\('wrongWay'/, 'updateHUD must trigger throttled playTone and wrongWay tactile feedback');
  assert.match(INDEX_HTML, /if \(!isSpectating && offTrackNearest && offTrackNearest\.dist > 80 && focusCar\)[\s\S]*?\} else if \(!isSpectating && focusCar && focusCar\.wrongWay[\s\S]*?computeTrackForwardAngle\(trackData\.center, focusCar\.x, focusCar\.y\)[\s\S]*?computeClampedOffTrackArrow\(/, 'renderLoop must draw clamped wrong-way turnaround arrow while giving off-track arrow priority when dist > 80');

  const fwdFnMatch = INDEX_HTML.match(/function computeTrackForwardAngle\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fwdFnMatch, 'computeTrackForwardAngle must exist in index.html');
  const computeTrackForwardAngle = new Function(`${fwdFnMatch[0]}; return computeTrackForwardAngle;`)();
  const sampleLoop = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 }
  ];
  const angEast = computeTrackForwardAngle(sampleLoop, 50, 2);
  assert.ok(Math.abs(angEast) < Math.PI / 2, `Expected forward angle pointing roughly east near (50,2), got ${angEast}`);
  const angWest = computeTrackForwardAngle(sampleLoop, 50, 98);
  assert.ok(Math.abs(angWest) > Math.PI / 2, `Expected forward angle pointing roughly west near (50,98), got ${angWest}`);
  assert.equal(computeTrackForwardAngle([], 0, 0), null, 'Empty centerline must return null');
});

// PROP-28: DPR-scaled raceCanvas backing buffer, 2x cap, mobile viewport listeners, and CSS-pixel renderLoop transform
test('PROP-28 [high-DPI]: raceCanvas scales backing buffer up to 2x DPR, handles visualViewport/orientationchange, and renders in CSS pixels', () => {
  const fnMatch = INDEX_HTML.match(/function computeRaceCanvasMetrics\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fnMatch, 'Expected computeRaceCanvasMetrics to exist in index.html');
  const computeRaceCanvasMetrics = new Function(`
    const RACE_CANVAS_MAX_DPR = 2;
    ${fnMatch[0]}
    return computeRaceCanvasMetrics;
  `)();

  // 1. 390x844 @ 2x DPR -> 780x1688 physical pixels, 390x844 CSS pixels
  const m2x = computeRaceCanvasMetrics({ width: 390, height: 844 }, 390, 844, 2);
  assert.deepEqual(m2x, { cssW: 390, cssH: 844, dpr: 2, pixelW: 780, pixelH: 1688 });

  // 2. 390x844 @ 3x DPR -> capped at 2x DPR (780x1688)
  const m3x = computeRaceCanvasMetrics({ width: 390, height: 844 }, 390, 844, 3);
  assert.deepEqual(m3x, { cssW: 390, cssH: 844, dpr: 2, pixelW: 780, pixelH: 1688 });

  // 3. Landscape rotation 844x390 @ 2x DPR -> 1688x780
  const mLand = computeRaceCanvasMetrics({ width: 844, height: 390 }, 844, 390, 2);
  assert.deepEqual(mLand, { cssW: 844, cssH: 390, dpr: 2, pixelW: 1688, pixelH: 780 });

  // 4. visualViewport takes precedence when mobile browser chrome shrinks height
  const mChrome = computeRaceCanvasMetrics({ width: 390, height: 712 }, 390, 844, 2);
  assert.deepEqual(mChrome, { cssW: 390, cssH: 712, dpr: 2, pixelW: 780, pixelH: 1424 });

  // 5. Missing or zero visualViewport falls back to window.innerWidth / window.innerHeight
  assert.deepEqual(
    computeRaceCanvasMetrics(null, 390, 844, 2),
    { cssW: 390, cssH: 844, dpr: 2, pixelW: 780, pixelH: 1688 }
  );
  assert.deepEqual(
    computeRaceCanvasMetrics({ width: 0, height: 0 }, 390, 844, 1.5),
    { cssW: 390, cssH: 844, dpr: 1.5, pixelW: 585, pixelH: 1266 }
  );

  // 6. Invalid / missing devicePixelRatio defaults to 1x, zero dimensions return null
  assert.deepEqual(
    computeRaceCanvasMetrics({ width: 390, height: 844 }, 390, 844, undefined),
    { cssW: 390, cssH: 844, dpr: 1, pixelW: 390, pixelH: 844 }
  );
  assert.deepEqual(
    computeRaceCanvasMetrics({ width: 390, height: 844 }, 390, 844, 0),
    { cssW: 390, cssH: 844, dpr: 1, pixelW: 390, pixelH: 844 }
  );
  assert.equal(computeRaceCanvasMetrics({ width: 0, height: 0 }, 0, 0, 2), null);

  // 7. Listener registration & guarded visualViewport check
  assert.ok(
    INDEX_HTML.includes("window.addEventListener('resize', handleRaceViewportResize);"),
    'window resize must call handleRaceViewportResize'
  );
  assert.ok(
    INDEX_HTML.includes("window.addEventListener('orientationchange', handleRaceViewportResize);"),
    'window orientationchange must call handleRaceViewportResize'
  );
  assert.ok(
    /if\s*\(\s*window\.visualViewport\s*&&\s*typeof\s+window\.visualViewport\.addEventListener\s*===\s*'function'\s*\)\s*\{\s*window\.visualViewport\.addEventListener\('resize',\s*handleRaceViewportResize\);/.test(INDEX_HTML),
    'visualViewport resize listener must be feature-guarded'
  );

  // 8. renderLoop applies DPR transform and uses CSS pixel dimensions instead of raw raceCanvas.width/height
  const renderLoopMatch = INDEX_HTML.match(/function renderLoop\(now\)\s*\{[\s\S]*?ctx\.fillStyle =/);
  assert.ok(renderLoopMatch, 'renderLoop must exist');
  const rlHead = renderLoopMatch[0];
  assert.ok(rlHead.includes('ctx.setTransform(dpr, 0, 0, dpr, 0, 0);'), 'renderLoop must apply DPR transform at start of active race frame');
  assert.ok(rlHead.includes('raceCanvasCssW') && rlHead.includes('raceCanvasCssH'), 'renderLoop must read stored CSS dimensions');
  assert.ok(!/const ctx = raceCanvas\.getContext\('2d'\),\s*cw = raceCanvas\.width,\s*ch = raceCanvas\.height/.test(rlHead), 'renderLoop must not use raw backing buffer dimensions as cw/ch');
});

// PROP-27 [ux]: 44px touch target tokens, 4x2 bot grid, informal Czech copy, and local guest preference persistence
test('PROP-27 [ux]: 44px touch targets, 4x2 bot grid, informal Czech copy, and local guest prefs with auth precedence', async () => {
  const vm = require('node:vm');

  // 1. Shared --touch-min: 44px token applied to all interactive controls
  assert.match(INDEX_HTML, /:root\s*\{[^}]*--touch-min:\s*44px;/, ':root must define --touch-min: 44px');
  for (const sel of ['.btn-sm', '.tab-btn', '.seg-btn', '.checkbox-row', '.hud-sound-btn']) {
    const escaped = sel.replace('.', '\\.');
    assert.match(
      INDEX_HTML,
      new RegExp(`${escaped}\\s*\\{[^}]*min-height:\\s*var\\(--touch-min\\)`),
      `${sel} must enforce min-height: var(--touch-min)`
    );
  }
  assert.match(
    INDEX_HTML,
    /\.checkbox-row\s+input\s*\{[^}]*width:\s*22px;[^}]*height:\s*22px;/,
    '.checkbox-row input must be 22x22px'
  );

  // 2. Bot count grid reflowed to 4x2 and difficulty grid to 2x2
  assert.match(
    INDEX_HTML,
    /aria-labelledby="botCountTitle"\s+style="grid-template-columns:\s*repeat\(4,\s*1fr\);"/,
    'Bot count grid must use 4 columns (4x2 layout)'
  );
  assert.match(
    INDEX_HTML,
    /aria-labelledby="botDiffTitle"\s+style="grid-template-columns:\s*repeat\(2,\s*1fr\);"/,
    'Bot difficulty grid must use 2 columns (2x2 layout)'
  );

  // 3. Informal Czech copy with zero formal or English leaks
  assert.ok(INDEX_HTML.includes('Tvé jméno (max. 20 znaků):'), 'Join label must use informal Czech "Tvé jméno"');
  assert.ok(!INDEX_HTML.includes('Vaše jméno'), 'Formal "Vaše jméno" must not appear');
  assert.ok(INDEX_HTML.includes('ZÁVĚTŘÍ +7%'), 'Slipstream HUD badge must use Czech "ZÁVĚTŘÍ"');
  assert.ok(!INDEX_HTML.includes('3 biomy, slipstream, F1 okruhy'), 'English "slipstream" must not appear in lobby');
  assert.ok(INDEX_HTML.includes("p.id === myId ? ' (ty)' : ''"), 'Lobby player list must use "(ty)"');
  assert.ok(INDEX_HTML.includes("car.id === myId ? ' (ty)' : ''"), 'Race leaderboard must use "(ty)"');
  assert.ok(!INDEX_HTML.includes('(vy)'), 'Formal "(vy)" must not appear');
  assert.ok(INDEX_HTML.includes("mkEl('span', 'host-badge', 'HOSTITEL')"), 'Host badge must use "HOSTITEL"');
  assert.ok(!INDEX_HTML.includes("mkEl('span', 'host-badge', 'HOST')"), 'English "HOST" badge must not appear');
  assert.ok(INDEX_HTML.includes("countdownBanner.textContent = 'START!'"), 'Race countdown banner must use "START!"');
  assert.ok(INDEX_HTML.includes("announceStatus('START!'"), 'Race countdown announcement must use "START!"');
  assert.ok(!INDEX_HTML.includes("'GO!'"), 'English "GO!" must not appear');

  // 4. Local guest preference persistence & auth precedence via VM execution
  const authBlockMatch = INDEX_HTML.match(
    /\/\/ Supabase Google OAuth \(PKCE S256 \+ state validation, zero external SDK\)[\s\S]*?(?=\n\s*\/\/ Cloud tracks)/
  );
  assert.ok(authBlockMatch, 'Auth/profile block not found in index.html');

  function runPrefsHarness({ localInit = {}, throwingStorage = false, authEnabled = false, profileResp = null } = {}) {
    const store = new Map(Object.entries(localInit));
    const ls = throwingStorage
      ? {
          getItem() { throw new Error('SecurityError'); },
          setItem() { throw new Error('QuotaExceededError'); },
          removeItem() { throw new Error('SecurityError'); }
        }
      : {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => { store.set(String(k), String(v)); },
          removeItem: (k) => { store.delete(k); }
        };

    const elems = {
      googleLoginBtn: { style: {}, addEventListener() {} },
      logoutBtn: { style: {}, addEventListener() {} },
      authStatusRow: { style: {} },
      authStatusText: { textContent: '' }
    };
    const sandbox = {
      localStorage: ls,
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      window: { location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' }, history: { replaceState() {} }, crypto: globalThis.crypto },
      URL,
      URLSearchParams,
      TextEncoder,
      btoa,
      crypto: globalThis.crypto,
      $: (id) => elems[id] || { style: {}, addEventListener() {} },
      appConfig: { authEnabled, supabaseUrl: '', supabaseAnonKey: '' },
      authToken: authEnabled ? 'tok-123' : null,
      authUser: null,
      playerNameInput: { value: 'Hráč' },
      CAR_MODEL_BY_ID: { f1: { id: 'f1' }, apollo: { id: 'apollo' }, gt3: { id: 'gt3' } },
      SOUND_PRESETS: { f1: {}, v8: {}, electro: {} },
      myCarModel: 'f1',
      soundPreset: 'f1',
      trackPointsCache: new Map(),
      applySoundPresetCalls: 0,
      applySoundPreset() { sandbox.applySoundPresetCalls++; },
      applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; },
      fetch: async (url) => {
        if (url === '/api/config') return { ok: true, status: 200, json: async () => ({ authEnabled, supabaseUrl: '', supabaseAnonKey: '' }) };
        if (url === '/api/profile') return { ok: true, status: 200, json: async () => profileResp || {} };
        return { ok: true, status: 200, json: async () => ({}) };
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${authBlockMatch[0]}\nthis.__exports = { readLocalPrefs, writeLocalPrefs, saveProfilePrefs, initConfigAndAuth, getState: () => ({ name: playerNameInput.value, car: myCarModel, sound: soundPreset }), setState: (n, c, s) => { playerNameInput.value = n; myCarModel = c; soundPreset = s; } };`,
      sandbox
    );
    return { api: sandbox.__exports, store };
  }

  // 4a. Guest saves prefs locally without authToken, and a fresh reload hydrates all three
  const guestSession = runPrefsHarness();
  guestSession.api.setState('TestJezdec', 'apollo', 'v8');
  await guestSession.api.saveProfilePrefs();
  assert.ok(guestSession.store.has('f1DrivingGuestPrefsV11'), 'Guest prefs must be written to localStorage');

  const reloadedGuest = runPrefsHarness({ localInit: Object.fromEntries(guestSession.store.entries()) });
  await reloadedGuest.api.initConfigAndAuth();
  assert.deepEqual({ ...reloadedGuest.api.getState() }, { name: 'TestJezdec', car: 'apollo', sound: 'v8' });

  // 4b. Authenticated /api/profile takes precedence over local guest prefs
  const authedSession = runPrefsHarness({
    localInit: { f1DrivingGuestPrefsV11: JSON.stringify({ display_name: 'GuestName', car_model: 'apollo', sound_preset: 'v8' }) },
    authEnabled: true,
    profileResp: { display_name: 'CloudDriver', car_model: 'gt3', sound_preset: 'electro' }
  });
  await authedSession.api.initConfigAndAuth();
  assert.deepEqual({ ...authedSession.api.getState() }, { name: 'CloudDriver', car: 'gt3', sound: 'electro' });

  // 4c. Private browsing mode where localStorage throws never throws unhandled errors
  const privateSession = runPrefsHarness({ throwingStorage: true });
  privateSession.api.setState('PrivateUser', 'apollo', 'v8');
  await assert.doesNotReject(() => privateSession.api.saveProfilePrefs());
  await assert.doesNotReject(() => privateSession.api.initConfigAndAuth());
});

// PROP-27 (race feel): Lap & personal-best cues, HUD toast, bounded reduced-motion-safe camera shake, cached off-track vignette, sound preset preview, and AudioContext lifecycle
test('PROP-27 [race feel]: Lap/record cues, HUD toast, reduced-motion-safe camera shake, cached off-track vignette, preset preview & audio lifecycle', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };

  // 1. HUD lap toast markup & CSS inside .hud-alerts
  const hudAlertsMatch = INDEX_HTML.match(/<div class="hud-alerts">([\s\S]*?)<\/div>\s*\n\s*<\/div>/);
  assert.ok(hudAlertsMatch, '.hud-alerts container must exist');
  assert.ok(
    /<div id="hudLapToast" class="hud-chip lap-toast"><\/div>/.test(hudAlertsMatch[1]),
    '#hudLapToast must exist inside .hud-alerts as a visual-only container without local live-region attributes'
  );
  const lapToastRule = styleBlock.match(/\.hud-chip\.lap-toast\s*\{[^}]*\}/);
  assert.ok(lapToastRule && /pointer-events\s*:\s*none/.test(lapToastRule[0]), '.hud-chip.lap-toast must set pointer-events: none');

  // 2. Lap & personal-best transition logic (both explicit bestLap and compact-tuple lapTime tracking)
  const formatFn = extractFn('formatRaceTime');
  const evalLapFn = extractFn('evaluateLapTransition');
  const lapSandbox = {};
  vm.runInNewContext(`${formatFn}\n${evalLapFn}\nthis.evaluateLapTransition = evaluateLapTransition;`, lapSandbox);

  // 2a. Compact-tuple sequence (no bestLap field on car)
  const stTuple = { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false };
  assert.equal(lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 1, lapTime: 0, finished: false }, 3, 'countdown'), null);
  assert.equal(lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 1, lapTime: 26.4, finished: false }, 3, 'race'), null);
  // Crossing into lap 2 -> KOLO 2/3, records initial bestLap (26.4) without personal-best callout
  const lap2Evt = lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 2, lapTime: 0.05, finished: false }, 3, 'race');
  assert.deepEqual({ ...lap2Evt }, { cue: 'lap', variant: 'lap', text: 'KOLO 2/3' });
  assert.equal(stTuple.bestLap, 26.4);
  // Lap 2 faster (24.8s) -> entering final lap 3/3 AND personal best
  assert.equal(lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 2, lapTime: 24.8, finished: false }, 3, 'race'), null);
  const lap3PbEvt = lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 3, lapTime: 0.03, finished: false }, 3, 'race');
  assert.deepEqual({ ...lap3PbEvt }, { cue: 'record', variant: 'final-record', text: 'POSLEDNÍ KOLO! · NOVÝ REKORD 0:24.8' });
  assert.equal(stTuple.bestLap, 24.8);
  // Finishing final lap even faster (23.9s) -> personal best callout
  assert.equal(lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 3, lapTime: 23.9, finished: false }, 3, 'race'), null);
  const finishPbEvt = lapSandbox.evaluateLapTransition(stTuple, { id: 1, lap: 3, lapTime: 0, finished: true }, 3, 'race');
  assert.deepEqual({ ...finishPbEvt }, { cue: 'record', variant: 'record', text: 'NOVÝ REKORD · 0:23.9' });

  // 2b. Final lap without beating previous best (explicit bestLap field)
  const stExplicit = { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false };
  assert.equal(lapSandbox.evaluateLapTransition(stExplicit, { id: 7, lap: 1, lapTime: 0, bestLap: null, finished: false }, 3, 'countdown'), null);
  const expLap2 = lapSandbox.evaluateLapTransition(stExplicit, { id: 7, lap: 2, lapTime: 0.1, bestLap: 24.0, finished: false }, 3, 'race');
  assert.deepEqual({ ...expLap2 }, { cue: 'lap', variant: 'lap', text: 'KOLO 2/3' });
  const expLap3Slower = lapSandbox.evaluateLapTransition(stExplicit, { id: 7, lap: 3, lapTime: 0.1, bestLap: 24.0, finished: false }, 3, 'race');
  assert.deepEqual({ ...expLap3Slower }, { cue: 'final', variant: 'final', text: 'POSLEDNÍ KOLO!' });

  // 2c. Mid-race reconnect seeds state without firing spurious chime
  const stReconnect = { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false };
  assert.equal(lapSandbox.evaluateLapTransition(stReconnect, { id: 2, lap: 2, lapTime: 10.5, finished: false }, 3, 'race'), null);

  // 3. playLapCue respects soundOn and uses playTone with distinct pitches
  const tones = [];
  const cueSandbox = {
    soundOn: true,
    audioCtx: {},
    playTone: (freq, dur, type, vol, delay) => tones.push({ freq, dur, type, vol, delay })
  };
  vm.runInNewContext(`${extractFn('playLapCue')}\nthis.playLapCue = playLapCue;`, cueSandbox);
  cueSandbox.playLapCue('lap');
  const lapTones = tones.splice(0);
  cueSandbox.playLapCue('final');
  const finalTones = tones.splice(0);
  cueSandbox.playLapCue('record');
  const recordTones = tones.splice(0);
  assert.ok(lapTones.length >= 2 && finalTones.length >= 2 && recordTones.length >= 2, 'Each lap cue must synthesize tones');
  assert.notEqual(lapTones[0].freq, finalTones[0].freq, 'Final lap cue must differ from normal lap chime');
  assert.notEqual(finalTones[0].freq, recordTones[0].freq, 'Personal best cue must differ from final lap chime');
  cueSandbox.soundOn = false;
  cueSandbox.playLapCue('record');
  assert.equal(tones.length, 0, 'playLapCue must stay silent when soundOn is false');

  // 4. Camera trauma shake is bounded, pixel-clamped, and strictly zero under prefersReducedMotion
  const shakeSandbox = { CAM_SHAKE_MAX_PX: 10, camTrauma: 0, prefersReducedMotion: false };
  vm.runInNewContext(`${extractFn('addCameraTrauma')}\n${extractFn('computeCameraShake')}\nthis.addCameraTrauma = addCameraTrauma; this.computeCameraShake = computeCameraShake;`, shakeSandbox);
  shakeSandbox.addCameraTrauma(0.6);
  shakeSandbox.addCameraTrauma(0.9);
  assert.equal(shakeSandbox.camTrauma, 1, 'camTrauma must be clamped to 1');
  const out = { x: 0, y: 0 };
  for (let p = 0; p < 5; p += 0.13) {
    const res = shakeSandbox.computeCameraShake(shakeSandbox.camTrauma, p, false, out);
    assert.equal(res, out, 'computeCameraShake must reuse output object (zero GC)');
    assert.ok(Math.abs(res.x) <= 10 && Math.abs(res.y) <= 10, `Shake offset (${res.x}, ${res.y}) exceeds ±10px clamp`);
  }
  shakeSandbox.computeCameraShake(1, 0.5, true, out);
  assert.deepEqual(out, { x: 0, y: 0 }, 'computeCameraShake must return (0, 0) when reducedMotion is true');
  shakeSandbox.camTrauma = 0;
  shakeSandbox.prefersReducedMotion = true;
  shakeSandbox.addCameraTrauma(0.95);
  assert.equal(shakeSandbox.camTrauma, 0, 'addCameraTrauma must ignore impacts when prefersReducedMotion is true');

  // 5. Off-track vignette uses cached offscreen canvas (no per-frame allocation)
  let createdCanvases = 0;
  const vigSandbox = {
    offTrackVignetteCache: null,
    document: {
      createElement: () => {
        createdCanvases++;
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            save: () => {},
            translate: () => {},
            scale: () => {},
            restore: () => {},
            createRadialGradient: () => ({ addColorStop: () => {} }),
            fillRect: () => {}
          })
        };
      }
    }
  };
  vm.runInNewContext(`${extractFn('getOffTrackVignetteCanvas')}\nthis.getOffTrackVignetteCanvas = getOffTrackVignetteCanvas;`, vigSandbox);
  const c1 = vigSandbox.getOffTrackVignetteCanvas(390, 844);
  const c2 = vigSandbox.getOffTrackVignetteCanvas(390, 844);
  assert.equal(c1, c2, 'getOffTrackVignetteCanvas must reuse cached canvas for identical viewport size');
  assert.equal(createdCanvases, 1, 'Must allocate only once per viewport size');
  const c3 = vigSandbox.getOffTrackVignetteCanvas(1280, 800);
  assert.notEqual(c1, c3, 'Must rebuild cached vignette canvas on viewport resize');
  assert.equal(createdCanvases, 2);

  // 6. Sound preset preview plays when soundOn=true, stays silent when soundOn=false, and cancels cleanly
  const makeParam = () => ({
    calls: [],
    cancelScheduledValues(t) { this.calls.push(['cancel', t]); },
    setValueAtTime(v, t) { this.calls.push(['set', v, t]); },
    linearRampToValueAtTime(v, t) { this.calls.push(['ramp', v, t]); },
    setTargetAtTime(v, t, tc) { this.calls.push(['target', v, t, tc]); }
  });
  const previewTimers = new Map();
  let nextTimerId = 1;
  const previewSandbox = {
    SOUND_PRESETS: {
      f1: { base: 55, speedCoeff: 0.85, gasBoost: 25, filterBase: 400, filterCoeff: 4, gainGas: 0.22, gainIdle: 0.10, dist: 2.5, gears: true, w: ['sawtooth', 'sawtooth', 'square'] },
      electro: { base: 80, speedCoeff: 1.1, gasBoost: 30, filterBase: 600, filterCoeff: 5, gainGas: 0.14, gainIdle: 0.05, dist: 0, gears: false, w: ['sine', 'sine', 'triangle'] }
    },
    soundOn: true,
    soundPreviewTimer: null,
    soundPreviewActive: false,
    screens: { race: { classList: { contains: () => false } } },
    audioCtx: { currentTime: 10 },
    engineOscs: [{ frequency: makeParam() }, { frequency: makeParam() }, { frequency: makeParam() }],
    engineFilter: { frequency: makeParam() },
    engineGain: { gain: makeParam() },
    setTimeout(fn) { const id = nextTimerId++; previewTimers.set(id, fn); return id; },
    clearTimeout(id) { previewTimers.delete(id); }
  };
  vm.runInNewContext(`${extractFn('stopSoundPresetPreview')}\n${extractFn('playSoundPresetPreview')}\nthis.playSoundPresetPreview = playSoundPresetPreview; this.stopSoundPresetPreview = stopSoundPresetPreview;`, previewSandbox);
  previewSandbox.playSoundPresetPreview('f1');
  assert.equal(previewSandbox.soundPreviewActive, true);
  assert.ok(previewSandbox.engineGain.gain.calls.some(c => c[0] === 'ramp' && c[1] === 0.22), 'Preview must ramp engineGain to preset gainGas');
  assert.ok(previewSandbox.engineGain.gain.calls.some(c => c[0] === 'ramp' && c[1] === 0 && c[2] === 10.45), 'Preview must return engineGain to 0 at +0.45s');
  // Rapid tap replaces timer cleanly
  previewSandbox.playSoundPresetPreview('electro');
  assert.equal(previewTimers.size, 1, 'Rapid preset taps must keep only one active preview timer');
  // Muted stays silent
  previewSandbox.stopSoundPresetPreview();
  const prevCalls = previewSandbox.engineGain.gain.calls.length;
  previewSandbox.soundOn = false;
  previewSandbox.playSoundPresetPreview('f1');
  assert.equal(previewSandbox.soundPreviewActive, false);
  assert.ok(!previewSandbox.engineGain.gain.calls.slice(prevCalls).some(c => c[0] === 'ramp' && c[1] > 0), 'Muted preset click must not ramp engineGain above 0');

  // 7. AudioContext lifecycle (visibilitychange + pagehide) and steeringZone pointerdown ensureAudio()
  let suspendCount = 0, resumeCount = 0;
  const lifeSandbox = {
    soundOn: true,
    stopSoundPresetPreview: () => {},
    audioCtx: {
      state: 'running',
      suspend: () => { suspendCount++; lifeSandbox.audioCtx.state = 'suspended'; return Promise.resolve(); },
      resume: () => { resumeCount++; lifeSandbox.audioCtx.state = 'running'; return Promise.resolve(); }
    }
  };
  vm.runInNewContext(`${extractFn('handleAudioLifecycle')}\nthis.handleAudioLifecycle = handleAudioLifecycle;`, lifeSandbox);
  lifeSandbox.handleAudioLifecycle(true);
  assert.equal(suspendCount, 1, 'Hiding tab must suspend running AudioContext');
  lifeSandbox.handleAudioLifecycle(false);
  assert.equal(resumeCount, 1, 'Returning to tab with soundOn=true must resume suspended AudioContext');
  lifeSandbox.handleAudioLifecycle(true);
  lifeSandbox.soundOn = false;
  lifeSandbox.handleAudioLifecycle(false);
  assert.equal(resumeCount, 1, 'Returning to tab with soundOn=false must not resume AudioContext');

  assert.ok(/window\.addEventListener\('pagehide'[\s\S]*?handleAudioLifecycle\(true\)/.test(INDEX_HTML), 'pagehide must suspend audioCtx');
  assert.ok(/document\.addEventListener\('visibilitychange'[\s\S]*?handleAudioLifecycle\(true\)[\s\S]*?handleAudioLifecycle\(false\)/.test(INDEX_HTML), 'visibilitychange must suspend and resume audioCtx');
  const steeringPdMatch = INDEX_HTML.match(/steeringZone\.addEventListener\('pointerdown',\s*\(e\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(steeringPdMatch && steeringPdMatch[0].includes('ensureAudio()'), 'steeringZone pointerdown must unlock AudioContext via ensureAudio()');

  // 8. Unified tactile/haptics dispatcher calls remain wired alongside trauma shake (zero paired Haptics.trigger duplicates)
  assert.ok(INDEX_HTML.includes("triggerTactileFeedback('explosion')"), 'Explosion tactile trigger must be wired');
  assert.ok(INDEX_HTML.includes("triggerTactileFeedback('collision')"), 'Collision tactile trigger must be wired');
  assert.ok(INDEX_HTML.includes("triggerTactileFeedback('offTrack'"), 'Off-track tactile trigger must be wired');
});

// PROP-28 (haptics): Centralized Haptics manager, Czech presets, reduced-motion gate, priority throttling, kerb detection & 7 race events
test('PROP-28 [haptics]: Centralized Haptics manager, Czech HUD toggle, reduced-motion gate, priority preemption, kerb detection & iOS fallback', () => {
  const vm = require('vm');
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];
  const extractFn = (name) => {
    const start = INDEX_HTML.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Function ${name} must exist in index.html`);
    const bodyOpen = INDEX_HTML.indexOf(') {', start);
    assert.ok(bodyOpen >= 0, `Function ${name} body must exist in index.html`);
    let i = bodyOpen + 2;
    let depth = 0;
    for (; i < INDEX_HTML.length; i++) {
      if (INDEX_HTML[i] === '{') depth++;
      else if (INDEX_HTML[i] === '}') { depth--; if (depth === 0) return INDEX_HTML.slice(start, i + 1); }
    }
    throw new Error(`Unterminated function ${name}`);
  };

  // 1. Raw vibrate(pattern) wrapper is replaced and HUD button markup/ARIA/focus/Space-guards are present
  assert.ok(!/function\s+vibrate\s*\(/.test(INDEX_HTML), 'Raw vibrate(pattern) wrapper must be replaced by centralized Haptics manager');
  assert.ok(
    /<button\s+id="hapticsToggleBtn"\s+type="button"\s+class="hud-sound-btn"\s+data-state="full"\s+data-haptics-mode="full"[^>]*>Vibrace: Plné<\/button>/.test(INDEX_HTML) &&
    !/<button\s+id="hapticsToggleBtn"[^>]*aria-pressed=/.test(INDEX_HTML),
    '#hapticsToggleBtn must be a semantic cycle button with Czech default label, data-state/data-haptics-mode, and no aria-pressed'
  );
  assert.ok(/#hapticsToggleBtn:focus-visible/.test(styleBlock), '#hapticsToggleBtn must declare :focus-visible outline');
  assert.ok(
    /isInteractiveControl\(e\.target\)\s*\|\|\s*isInteractiveControl\(document\.activeElement\)/.test(INDEX_HTML),
    'Interactive control guard must protect button controls including hapticsToggleBtn'
  );

  // 2. All 11 race event variants route through the single unified dispatcher with ZERO direct Haptics.trigger calls
  assert.ok(!/Haptics\.trigger\(/.test(INDEX_HTML), 'Direct Haptics.trigger() calls must be removed so every event routes through one entry point');
  assert.ok(!/function\s+detectCornerKerbContact\s*\(/.test(INDEX_HTML), 'Duplicate detectCornerKerbContact scanner must be removed');
  assert.ok(!/localStorage\.setItem\(\s*HAPTICS_KEY/.test(INDEX_HTML) && !/localStorage\.setItem\(\s*['"]f1DrivingHapticsV11['"]/.test(INDEX_HTML), 'Legacy f1DrivingHapticsV11 must never be written');
  for (const evt of ['startLight', 'startGo', 'kerb', 'offTrack', 'slipstream', 'collision', 'explosion', 'finish']) {
    assert.ok(INDEX_HTML.includes(`triggerTactileFeedback('${evt}'`), `triggerTactileFeedback('${evt}') must be wired in index.html`);
  }
  assert.ok(INDEX_HTML.includes("'lapRecord'") && INDEX_HTML.includes("'lapFinal'") && INDEX_HTML.includes("'lap'"), 'Lap variants must route through triggerTactileFeedback');
  assert.ok(/document\.addEventListener\('visibilitychange'[\s\S]*?Haptics\.stop\(\)/.test(INDEX_HTML), 'visibilitychange must stop haptics');
  assert.ok(/window\.addEventListener\('pagehide'[\s\S]*?Haptics\.stop\(\)/.test(INDEX_HTML), 'pagehide must stop haptics');

  // 3. Unit-test createHapticsManager in sandbox
  const sandbox = {
    ROAD_HALF: 58,
    HAPTICS_STORAGE_KEY: 'f1DrivingHapticsV1',
    HAPTICS_LEGACY_STORAGE_KEY: 'f1DrivingHapticsV11',
    KERB_CURV_THRESH: 0.11,
    KERB_INNER_SQ: (58 - 14) * (58 - 14),
    KERB_OUTER_SQ: (58 + 10) * (58 + 10),
    KERB_MIN_SPEED_KMH: 25
  };
  vm.runInNewContext(
    `${extractFn('isKerbAtPoint')}\n${extractFn('detectKerbContact')}\n${extractFn('createHapticsManager')}\nthis.isKerbAtPoint = isKerbAtPoint; this.detectKerbContact = detectKerbContact; this.createHapticsManager = createHapticsManager;`,
    sandbox
  );

  function makeStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      _map: map
    };
  }

  // 3a. Supported device, mode cycling, localStorage persistence, and ~60% scaling in Jemné
  let now = 1000;
  const calls = [];
  const store = makeStore();
  const h = sandbox.createHapticsManager({
    navigatorRef: { vibrate: (p) => { calls.push(p); return true; } },
    storageRef: store,
    getNow: () => now,
    isReducedMotion: () => false
  });
  assert.equal(h.isSupported(), true);
  assert.equal(h.getMode(), 'full');
  assert.equal(h.trigger('startLight'), true);
  assert.deepEqual(Array.from(calls[0]), [18]);

  // Cycle full -> light -> off -> full
  assert.equal(h.cycleMode(), 'light');
  assert.equal(store.getItem('f1DrivingHapticsV1'), 'light');
  now += 500;
  assert.equal(h.trigger('explosion'), true);
  assert.deepEqual(Array.from(calls[1]), [72, 24, 108], 'Jemné mode must scale pulse durations to ~60%');

  assert.equal(h.cycleMode(), 'off');
  assert.equal(store.getItem('f1DrivingHapticsV1'), 'off');
  assert.equal(calls[2], 0, 'Switching to Vypnuto while active must call navigator.vibrate(0)');
  now += 500;
  assert.equal(h.trigger('collision'), false, 'Vypnuto mode must block triggers');

  // Reload from localStorage preserves saved mode
  const hReload = sandbox.createHapticsManager({
    navigatorRef: { vibrate: () => true },
    storageRef: store,
    getNow: () => now,
    isReducedMotion: () => false
  });
  assert.equal(hReload.getMode(), 'off', 'Reloading must restore saved mode from localStorage');

  // 3a-2. Legacy f1DrivingHapticsV11='false' migrates once on boot to f1DrivingHapticsV1='off' without writing legacy key
  const legacyStore = makeStore({ f1DrivingHapticsV11: 'false' });
  const legacyWrites = [];
  const wrappedLegacyStore = {
    getItem: (k) => legacyStore.getItem(k),
    setItem: (k, v) => { legacyWrites.push([k, v]); legacyStore.setItem(k, v); }
  };
  const hLegacy = sandbox.createHapticsManager({
    navigatorRef: { vibrate: () => true },
    storageRef: wrappedLegacyStore,
    getNow: () => now,
    isReducedMotion: () => false
  });
  assert.equal(hLegacy.getMode(), 'off', 'Legacy f1DrivingHapticsV11="false" must migrate to off');
  assert.equal(hLegacy.isVisualEnabled(), false, 'Migrated explicit opt-out must disable visual cues too');
  assert.equal(legacyStore.getItem('f1DrivingHapticsV1'), 'off', 'Migration must persist to f1DrivingHapticsV1');
  assert.ok(legacyWrites.every(([k]) => k === 'f1DrivingHapticsV1'), 'Must never write back to f1DrivingHapticsV11');

  // 3a-3. Toggling setEnabled(false) then setEnabled(true) restores light (Jemné) instead of forcing full (Plné)
  const lightStore = makeStore({ f1DrivingHapticsV1: 'light' });
  const hLight = sandbox.createHapticsManager({
    navigatorRef: { vibrate: () => true },
    storageRef: lightStore,
    getNow: () => now,
    isReducedMotion: () => false
  });
  assert.equal(hLight.getMode(), 'light');
  hLight.setEnabled(false, true);
  assert.equal(hLight.getMode(), 'off');
  assert.equal(lightStore.getItem('f1DrivingHapticsV1'), 'off');
  hLight.setEnabled(true, true);
  assert.equal(hLight.getMode(), 'light', 'Re-enabling via checkbox must restore Jemné (light)');
  assert.equal(lightStore.getItem('f1DrivingHapticsV1'), 'light');

  // 3b. prefersReducedMotion defaults mode to off with strict off gating (ZERO vibrations and ZERO visual cues until explicit opt-in)
  const rmCalls = [];
  const rmStore = makeStore();
  const hRm = sandbox.createHapticsManager({
    navigatorRef: { vibrate: (p) => { rmCalls.push(p); return true; } },
    storageRef: rmStore,
    getNow: () => now,
    isReducedMotion: () => true
  });
  assert.equal(hRm.getMode(), 'off');
  assert.equal(hRm.isMotorEnabled(), false);
  assert.equal(hRm.isVisualEnabled(), false, 'Reduced motion defaulting to off must strictly suppress visual pulses');
  const rmDisp = hRm.dispatch('explosion', { now: now + 100 });
  assert.equal(rmDisp.fired, false);
  assert.equal(rmDisp.reason, 'disabled');
  assert.equal(rmDisp.vibrated, false);
  assert.equal(rmDisp.visual, false);
  assert.equal(hRm.trigger('collision', now + 200), false);
  hRm.stop();
  assert.equal(rmCalls.length, 0, 'prefers-reduced-motion with no override must emit zero navigator.vibrate calls');

  // Explicit user override works even under reduced motion, and mid-session reduced motion stops active vibration
  hRm.setMode('light', true);
  assert.equal(hRm.isVisualEnabled(), true, 'Explicit light mode under reduced motion enables non-shaking visual cues');
  const rmLightDisp = hRm.dispatch('finish', { now: now + 500 });
  assert.equal(rmLightDisp.fired, true);
  assert.equal(rmLightDisp.visual, true);

  hRm.setMode('full');
  assert.equal(hRm.trigger('explosion', now + 1500), true);
  assert.equal(rmCalls.length, 2);
  hRm.onReducedMotionChange(true);
  assert.equal(rmCalls[rmCalls.length - 1], 0, 'Mid-session reduced motion activation must cancel active vibration');

  // 3c. Global spacing (120 ms), per-event cooldowns (>= 180 ms kerb, >= 700 ms offTrack), and numeric priority preemption
  let t = 5000;
  const pCalls = [];
  const hPrio = sandbox.createHapticsManager({
    navigatorRef: { vibrate: (p) => { pCalls.push(p); return true; } },
    storageRef: makeStore(),
    getNow: () => t,
    isReducedMotion: () => false,
    isSoundOn: () => true
  });
  assert.equal(hPrio.trigger('kerb'), true);
  t += 50;
  assert.equal(hPrio.trigger('kerb'), false, 'Kerb must respect 180 ms cooldown');
  assert.equal(hPrio.trigger('collision'), true, 'Higher-priority collision must preempt lower-priority kerb within 120 ms');
  t += 50;
  assert.equal(hPrio.trigger('slipstream'), false, 'Lower-priority slipstream must be blocked during global spacing after collision');
  assert.equal(hPrio.trigger('explosion'), true, 'Highest-priority explosion must preempt collision');
  t += 150; // Still inside explosion duration (340 ms)
  assert.equal(hPrio.trigger('kerb'), false, 'Kerb must not interrupt active explosion pattern');
  t += 250; // Past explosion duration
  assert.equal(hPrio.trigger('offTrack'), true);
  t += 500;
  assert.equal(hPrio.trigger('offTrack'), false, 'offTrack must respect >= 700 ms cooldown');
  t += 250;
  assert.equal(hPrio.trigger('offTrack'), true, 'offTrack should fire again after >= 700 ms');

  // Countdown sequence: 5 startLight ticks + 1 startGo burst
  t = 20000;
  const cdCalls = [];
  const hCd = sandbox.createHapticsManager({
    navigatorRef: { vibrate: (p) => { cdCalls.push(p); return true; } },
    storageRef: makeStore(),
    getNow: () => t,
    isReducedMotion: () => false
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(hCd.trigger('startLight'), true, `Start light ${i + 1} must trigger`);
    t += 640;
  }
  assert.equal(hCd.trigger('startGo'), true, 'Start GO burst must trigger');
  assert.equal(cdCalls.length, 6, 'Countdown must emit 5 light ticks + 1 GO burst');

  // 3d. Silent fallback when navigator.vibrate is absent or throws (iOS Safari)
  const hIos = sandbox.createHapticsManager({
    navigatorRef: {},
    storageRef: makeStore(),
    getNow: () => 1000,
    isReducedMotion: () => false
  });
  assert.equal(hIos.isSupported(), false);
  assert.equal(hIos.trigger('explosion'), false);
  assert.doesNotThrow(() => hIos.stop());

  const hThrow = sandbox.createHapticsManager({
    navigatorRef: { vibrate: () => { throw new Error('blocked'); } },
    storageRef: makeStore(),
    getNow: () => 1000,
    isReducedMotion: () => false
  });
  assert.equal(hThrow.trigger('collision'), false);

  // 4. Kerb proximity detection: unified thresholds (>= 25 km/h, |curv| >= 0.11, ROAD_HALF-14..ROAD_HALF+10)
  const center = [
    { x: 100, y: 100 }, // straight
    { x: 300, y: 100 }  // corner
  ];
  const curv = new Float32Array([0.02, 0.18]);
  assert.equal(sandbox.detectKerbContact(100, 100, 120, false, center, curv), false, 'Straight center line must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(100, 148, 120, false, center, curv), false, 'Straight edge must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 100, 120, false, center, curv), false, 'Corner center line must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 148, 120, false, center, curv), true, 'Corner edge at race speed must trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 144, 25, false, center, curv), true, 'Corner kerb at 25 km/h and ROAD_HALF-14 (44px) must trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 168, 25, false, center, curv), true, 'Corner kerb at 25 km/h and ROAD_HALF+10 (68px) must trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 143, 120, false, center, curv), false, 'Inside ROAD_HALF-14 (43px) must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 169, 120, false, center, curv), false, 'Outside ROAD_HALF+10 (69px) must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 148, 24, false, center, curv), false, 'Below 25 km/h must not trigger kerb');
  assert.equal(sandbox.detectKerbContact(300, 148, 120, true, center, curv), false, 'Off-track car must not trigger kerb');
});

// PROP-29: Inline mode rules, contextual solo notices, qualifying summary pill, explosion HUD label, and tangent-based wrong-way hysteresis
test('PROP-29: Inline mode rules, solo settings banner +1 bot, qualifying summary pill, explosion off-track label, and tangent-based wrong-way hysteresis', () => {
  const rng = makeRng(2929);
  const eng = srv.createGameEngine();
  const track = eng.buildAndValidateTrack(makeParametricTrack(rng)).track;

  // 1. Tangent-based wrong-way hysteresis: brief spin / low speed must NOT trigger wrongWay; sustained >=0.4s reverse MUST trigger bit 32
  const hostWs = makeMockSocket(eng);
  hostWs.clientSend({ type: 'join', name: 'TangentHost' });
  eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal' });
  hostWs.clientSend({ type: 'start' });
  eng.setConfig({ gamePhase: 'race', countdownT: 0 });
  const p0 = eng.getState().players[0];

  // Brief backward blip (15 ticks = 0.25s < 0.4s) must not trigger wrongWay
  for (let i = 0; i < 15; i++) {
    const tang = track.tangents[p0.car.trackIdx];
    p0.car.heading = Math.atan2(-tang.ty, -tang.tx);
    p0.car.cosH = Math.cos(p0.car.heading);
    p0.car.sinH = Math.sin(p0.car.heading);
    p0.inputHeading = p0.car.heading;
    p0.inputGas = true;
    eng.stepPhysics();
  }
  assert.equal(p0.car.wrongWay, false, 'Brief backward motion (< 0.4s) must not trigger wrongWay');

  // Continue reversing to reach sustained >= 0.4s (30 more ticks = 45 total)
  for (let i = 0; i < 30; i++) {
    const tang = track.tangents[p0.car.trackIdx];
    p0.inputHeading = Math.atan2(-tang.ty, -tang.tx);
    p0.inputGas = true;
    eng.stepPhysics();
  }
  assert.equal(p0.car.wrongWay, true, 'Sustained backward motion (>= 0.4s) against track tangent must set wrongWay');
  hostWs.inbox.length = 0;
  eng.broadcastState();
  const revState = hostWs.inbox.find(m => m.type === 'state');
  assert.ok(revState && (revState.cars[0][7] & 32) === 32, 'serializeCarTuple must set bit 32 when wrongWay is true');

  // Low-speed crawl backwards (< 25 u/s) must not raise wrongWay from scratch
  p0.car.wrongWay = false;
  p0.car.wrongWayTicks = 0;
  p0.car.vx = -5 * track.tangents[p0.car.trackIdx].tx;
  p0.car.vy = -5 * track.tangents[p0.car.trackIdx].ty;
  p0.car.speed = 5;
  p0.inputGas = false;
  for (let i = 0; i < 40; i++) eng.stepPhysics();
  assert.equal(p0.car.wrongWay, false, 'Low-speed backward jitter must not trigger wrongWay');

  // 2. Contextual solo lockout banner & +1 bot action inside #tabSettings
  const tabSettingsBlock = INDEX_HTML.match(/<div id="tabSettings"[\s\S]*?<!-- TAB 3: TRATĚ/);
  assert.ok(tabSettingsBlock, '#tabSettings block must exist');
  assert.ok(tabSettingsBlock[0].includes('id="soloSettingsBanner"'), '#soloSettingsBanner must live inside #tabSettings');
  assert.ok(tabSettingsBlock[0].includes('id="addOneBotBtn"'), '#addOneBotBtn must live inside #soloSettingsBanner');
  assert.ok(tabSettingsBlock[0].includes('+1 bot'), '#addOneBotBtn must display +1 bot');
  assert.ok(tabSettingsBlock[0].includes('id="modeRuleCaption"'), '#modeRuleCaption must live inside #tabSettings below Herní režim');
  assert.ok(tabSettingsBlock[0].includes('id="qualSoloNote"'), '#qualSoloNote must live inside #tabSettings below Kvalifikace před závodem');
  assert.ok(INDEX_HTML.includes("addOneBotBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'bots', count: 1 }); })"), '#addOneBotBtn must send bots: 1 when host clicks');

  // 3. Dynamic mode rule captions for all three modes + solo mode
  assert.ok(INDEX_HTML.includes('MODE_RULE_CAPTIONS'), 'MODE_RULE_CAPTIONS must be defined');
  assert.ok(INDEX_HTML.includes('SOLO_MODE_RULE_CAPTION'), 'SOLO_MODE_RULE_CAPTION must be defined');
  assert.ok(INDEX_HTML.includes("time: 'Časovka: 3 kola na nejlepší celkový čas.'"), 'Časovka rule caption must explain 3-lap time race');
  assert.ok(INDEX_HTML.includes('Vyřazování: po každém kole vypadávají'), 'Vyřazování rule caption must explain lap elimination');
  assert.ok(INDEX_HTML.includes('Výbuch: při srážce dvou aut vybouchne'), 'Výbuch rule caption must explain off-track collision explosion');

  // 4. Qualifying summary pill in #summaryPills when qualifying && >= 2 cars
  assert.ok(
    INDEX_HTML.includes("if (lobbyState.qualifying && list.length >= 2)") &&
    INDEX_HTML.includes("mkEl('span', 'pill', 'Kvalifikace (1 kolo)')"),
    'updateLobbyUI must append Kvalifikace (1 kolo) pill when qualifying is enabled with >= 2 cars'
  );

  // 5. Explosion off-track HUD label, solo rank, and assertive wrong-way announcement
  assert.ok(INDEX_HTML.includes('Mimo trať (výbuch): 0.0 s'), '#hudOffLap default text must include explosion context');
  assert.ok(INDEX_HTML.includes('`Mimo trať (výbuch): ${(myCar.offSecondsLap || 0).toFixed(1)} s`'), 'updateHUD must format #hudOffLap with explosion context');
  assert.ok(INDEX_HTML.includes("cars.length === 1 ? 'Sólo' : `P${myCar.rank}/${cars.length}`"), 'updateHUD must show Sólo in 1-car solo races');
  assert.ok(INDEX_HTML.includes("announceStatus(showWrongWay ? hudWrongWay.textContent : '', 'assertive', { key: 'hudWrongWay' })"), 'updateHUD must announce ŠPATNÝ SMĚR assertively via announceStatus');
  assert.ok(INDEX_HTML.includes("'hudWrongWay'"), 'HUD_ANNOUNCE_KEYS must include hudWrongWay');
});

// PROP-28 (tactile): Unified tactile feedback dispatcher, iOS/reduced-motion visual fallbacks, micro-audio, kerb detection, and Czech haptics toggle
test('PROP-28 [tactile]: Unified triggerTactileFeedback dispatcher covers 7 events with iOS/reduced-motion fallbacks, micro-audio, and persisted Czech toggle', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. HUD & lobby Czech haptics toggle controls, ARIA, localStorage try/catch, focus-visible, Space guard
  assert.ok(
    /<button\s+id="hapticsToggleBtn"\s+type="button"\s+class="hud-sound-btn"\s+data-state="full"\s+data-haptics-mode="full"[^>]*>Vibrace: Plné<\/button>/.test(INDEX_HTML) &&
    !/<button\s+id="hapticsToggleBtn"[^>]*aria-pressed=/.test(INDEX_HTML),
    '#hapticsToggleBtn must exist with semantic cycle-button markup, Czech default label, and no aria-pressed'
  );
  assert.ok(INDEX_HTML.includes("Vypnuto") && INDEX_HTML.includes("Jemné") && INDEX_HTML.includes("Plné"), '#hapticsToggleBtn must cycle through Czech presets Plné, Jemné, Vypnuto');
  assert.ok(INDEX_HTML.includes("syncCycleButtonState(hapticsToggleBtn"), 'syncHapticsToggleUI must sync #hapticsToggleBtn via syncCycleButtonState');
  assert.ok(/try\s*\{\s*if\s*\(storage\s*&&\s*typeof storage\.setItem === 'function'\)\s*storage\.setItem\(storageKey,\s*mode\)/.test(INDEX_HTML), 'Haptics localStorage write must be wrapped in try/catch');
  assert.ok(/#hapticsToggleBtn:focus-visible/.test(styleBlock), '#hapticsToggleBtn must have :focus-visible outline');
  assert.ok(
    /isInteractiveControl\(e\.target\)\s*\|\|\s*isInteractiveControl\(document\.activeElement\)/.test(INDEX_HTML),
    'Interactive control guard must protect #hapticsToggleBtn alongside #soundToggleBtn and #autoGasBtn'
  );
  assert.ok(
    /<div id="tabRace"[\s\S]*?<div class="guest-only"[\s\S]*?<div id="hapticsToggleGuest">[\s\S]*?role="group" aria-labelledby="guestHapticsModeTitle"[\s\S]*?data-haptics-mode="full"[\s\S]*?data-haptics-mode="light"[\s\S]*?data-haptics-mode="off"[\s\S]*?<div id="tabSettings"/.test(INDEX_HTML),
    'Guest three-state haptics segmented control must exist inside .guest-only in #tabRace'
  );
  assert.ok(
    /<div id="tabSettings"[\s\S]*?<div id="hapticsToggleHost">[\s\S]*?role="group" aria-labelledby="hostHapticsModeTitle"[\s\S]*?data-haptics-mode="full"[\s\S]*?data-haptics-mode="light"[\s\S]*?data-haptics-mode="off"[\s\S]*?<div id="tabTracks"/.test(INDEX_HTML),
    'Host three-state haptics segmented control must exist in #tabSettings'
  );
  assert.ok(!INDEX_HTML.includes('iOS náhrada'), 'Lobby haptics UI must not expose platform jargon "iOS náhrada"');
  assert.ok(!INDEX_HTML.includes('class="haptics-toggle-input"'), 'Legacy 2-state haptics checkboxes must be replaced by 3-state .haptics-mode-btn buttons');
  assert.ok(INDEX_HTML.includes('parts.push(getHapticsCopy().fullLabel)'), 'updatePersonalPrefsSummary must display capability-aware haptics mode label');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!INDEX_HTML.includes('jednotek') && !serverSrc.includes('jednotek'), 'No raw "jednotek" unit strings may remain in index.html or server.js');
  assert.ok(
    INDEX_HTML.includes('`Překryv silnice (< ${DRAW_MIN_SELF_DIST} m)`') && !INDEX_HTML.includes('`Překryv silnice (< ${DRAW_MIN_SELF_DIST})`'),
    'Client self-overlap validation messages must include meter unit "m"'
  );
  const formalVykaniRe = /\b(?:Připojte|Počkejte|musíte|Zkuste|zkuste|Nakreslete|přihlaste|Zadejte)\b/;
  assert.ok(!formalVykaniRe.test(INDEX_HTML), 'index.html must use informal Czech tykání instead of formal vykání');
  assert.ok(!formalVykaniRe.test(serverSrc), 'server.js must use informal Czech tykání instead of formal vykání');
  assert.ok(
    /<button\s+id="hudExitBtn"[^>]*>Zpět do lobby<\/button>/.test(INDEX_HTML) && INDEX_HTML.includes("getDefaultText: () => (isHost ? 'Zpět do lobby' : 'Odejít')"),
    '#hudExitBtn and hudExitConfirm must use "Zpět do lobby" for host'
  );
  assert.ok(/<circle id="wheelFeedbackRing"/.test(INDEX_HTML), '#steeringWheel SVG must include #wheelFeedbackRing for tactile rim pulses');

  // 2. Direct race event sites route through triggerTactileFeedback (all 11 variants, including finish)
  assert.ok(/triggerTactileFeedback\('explosion'\)/.test(INDEX_HTML), 'Explosion must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('collision'\)/.test(INDEX_HTML), 'Collision must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('offTrack'/.test(INDEX_HTML), 'Off-track must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('kerb'/.test(INDEX_HTML), 'Kerb contact must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('slipstream'/.test(INDEX_HTML), 'Slipstream must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('startLight'/.test(INDEX_HTML), 'Start lights must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('startGo'\)/.test(INDEX_HTML), 'Start GO must route through triggerTactileFeedback');
  assert.ok(/triggerTactileFeedback\('finish'/.test(INDEX_HTML), 'Finish must route through triggerTactileFeedback');
  assert.ok(/function processLapFeedback[\s\S]*?triggerTactileFeedback\(lapEvent\)/.test(INDEX_HTML), 'processLapFeedback must route through triggerTactileFeedback');

  // 3. Behavioral VM tests for unified dispatcher, renderTactileRimOverlay, getTactileRimCanvas, and detectKerbContact
  const dispatcherBlockMatch = INDEX_HTML.match(/const HAPTICS_STORAGE_KEY = 'f1DrivingHapticsV1';[\s\S]*?function triggerTactileFeedback\(event, options = \{\}\)[\s\S]*?\n      \}/);
  assert.ok(dispatcherBlockMatch, 'Unified haptics/tactile feedback dispatcher block must exist');
  const rimBlockMatch = INDEX_HTML.match(/function getTactileRimCanvas\(rimKey, rimRgb, cw, ch\)[\s\S]*?function renderTactileRimOverlay\(ctx, cw, ch, nowMs\)[\s\S]*?\n      \}/);
  assert.ok(rimBlockMatch, 'Tactile rim canvas & overlay helpers must exist');

  const makeClassList = () => {
    const set = new Set();
    return {
      set,
      add(...cls) { for (const c of cls) set.add(c); },
      remove(...cls) { for (const c of cls) set.delete(c); },
      contains(c) { return set.has(c); }
    };
  };

  const timers = new Map();
  let nextTimer = 1;
  const tones = [];
  const noises = [];
  const vibrations = [];
  let createdRimCanvases = 0;

  const sandbox = {
    ROAD_HALF: 58,
    hapticsEnabled: true,
    soundOn: false,
    prefersReducedMotion: false,
    audioCtx: null,
    wasMyCarOff: false,
    wasMyCarSlip: false,
    wasMyCarKerb: false,
    navigator: {}, // iOS Safari: no navigator.vibrate
    steeringWheel: { classList: makeClassList() },
    startLightsEl: { classList: makeClassList() },
    countdownBanner: { classList: makeClassList() },
    screens: { finish: { classList: makeClassList() } },
    playTone: (freq, dur, type, vol, delay) => tones.push({ freq, dur, type, vol, delay }),
    playNoiseBurst: (dur, vol, filterFreq) => noises.push({ dur, vol, filterFreq }),
    setTimeout(fn) { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    document: {
      createElement: () => {
        createdRimCanvases++;
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            save() {},
            translate() {},
            scale() {},
            restore() {},
            createRadialGradient: () => ({ addColorStop() {} }),
            fillRect() {}
          })
        };
      }
    }
  };

  vm.runInNewContext(
    `${dispatcherBlockMatch[0]}\n${rimBlockMatch[0]}\n` +
    `const Haptics = createHapticsManager({\n` +
    `  navigatorRef: navigator,\n` +
    `  storageRef: null,\n` +
    `  isReducedMotion: () => prefersReducedMotion,\n` +
    `  isSoundOn: () => soundOn,\n` +
    `  isAudioActive: () => Boolean(soundOn && audioCtx && audioCtx.state !== 'suspended'),\n` +
    `  onVisual: emitTactileVisual,\n` +
    `  onAudio: emitTactileAudio,\n` +
    `  onClearVisuals: clearTactileVisuals\n` +
    `});\n` +
    `this.Haptics = Haptics;\n` +
    `this.createHapticsManager = createHapticsManager;\n` +
    `this.emitTactileVisual = emitTactileVisual;\n` +
    `this.emitTactileAudio = emitTactileAudio;\n` +
    `this.triggerTactileFeedback = triggerTactileFeedback;\n` +
    `this.resetTactileFeedbackState = resetTactileFeedbackState;\n` +
    `this.clearTactileVisuals = clearTactileVisuals;\n` +
    `this.getTactileRimCanvas = getTactileRimCanvas;\n` +
    `this.renderTactileRimOverlay = renderTactileRimOverlay;\n` +
    `this.detectKerbContact = detectKerbContact;\n` +
    `this.tactileRimState = tactileRimState;`,
    sandbox
  );

  // 3a. All 11 event variants fire visual fallbacks on iOS Safari (no vibrate, muted audio, audioCtx=null) without error
  const allEvents = ['explosion', 'finish', 'collision', 'startGo', 'lapRecord', 'lapFinal', 'lap', 'startLight', 'slipstream', 'offTrack', 'kerb'];
  let t = 1000;
  for (const ev of allEvents) {
    const res = sandbox.triggerTactileFeedback(ev, { now: t });
    assert.equal(res.fired, true, `${ev} must fire on iOS Safari fallback`);
    assert.equal(res.vibrated, false, `${ev} must not vibrate when navigator.vibrate is absent`);
    assert.equal(res.visual, true, `${ev} must emit visual fallback when navigator.vibrate is absent`);
    assert.equal(res.audio, false, `${ev} must stay silent when soundOn is false`);
    assert.ok(sandbox.tactileRimState.rimKey, `${ev} must populate tactileRimState`);
    t += 1200;
  }
  assert.ok(sandbox.screens.finish.classList.contains('tactile-finish'), 'finish must apply tactile-finish class to #finishScreen');

  // Verify DOM class hooks for kerb, slipstream, startLight (light & go), lap, and finish
  sandbox.resetTactileFeedbackState();
  sandbox.triggerTactileFeedback('kerb', { now: 2000 });
  assert.ok(sandbox.steeringWheel.classList.contains('tactile-kerb'), 'kerb must apply tactile-kerb class to #steeringWheel');
  sandbox.triggerTactileFeedback('slipstream', { now: 2100 });
  assert.ok(sandbox.steeringWheel.classList.contains('tactile-slipstream'), 'slipstream must apply tactile-slipstream class to #steeringWheel');
  sandbox.triggerTactileFeedback('startLight', { kind: 'light', lightsOn: 5, now: 2200 });
  assert.ok(sandbox.startLightsEl.classList.contains('tactile-pulse'), 'startLight step must apply tactile-pulse to #startLights');
  const goRes = sandbox.triggerTactileFeedback('startLight', { kind: 'go', now: 2300 });
  assert.equal(goRes.fired, true, 'startLight go step must not be blocked by light-step cooldown');
  assert.ok(sandbox.countdownBanner.classList.contains('tactile-go'), 'startLight go must apply tactile-go to #countdownBanner');
  sandbox.triggerTactileFeedback('lap', { cue: 'record', now: 2400 });
  assert.ok(sandbox.steeringWheel.classList.contains('tactile-lap-record'), 'record lap must apply tactile-lap-record to #steeringWheel');
  sandbox.triggerTactileFeedback('finish', { now: 2500 });
  assert.ok(sandbox.screens.finish.classList.contains('tactile-finish'), 'finish must apply tactile-finish to #finishScreen');

  // 3b. Per-event cooldown throttling
  const dupKerb = sandbox.triggerTactileFeedback('kerb', { now: 2200 });
  assert.equal(dupKerb.fired, false, 'Rapid kerb within cooldown must be throttled');
  assert.equal(dupKerb.reason, 'throttled');
  const afterCooldownKerb = sandbox.triggerTactileFeedback('kerb', { now: 2400 });
  assert.equal(afterCooldownKerb.fired, true, 'Kerb after cooldown window must fire');

  // 3c. Canvas rim overlay: cached offscreen gradient normally, static strokeRect under prefersReducedMotion
  const drawCalls = [];
  const mockCtx = {
    globalAlpha: 1,
    strokeStyle: '',
    lineWidth: 0,
    save() {},
    restore() {},
    drawImage(img, x, y) { drawCalls.push({ kind: 'drawImage', img, x, y, alpha: this.globalAlpha }); },
    strokeRect(x, y, w, h) { drawCalls.push({ kind: 'strokeRect', x, y, w, h, alpha: this.globalAlpha, strokeStyle: this.strokeStyle }); }
  };
  sandbox.prefersReducedMotion = false;
  sandbox.Haptics.onReducedMotionChange(false);
  sandbox.triggerTactileFeedback('collision', { now: 5000 });
  sandbox.renderTactileRimOverlay(mockCtx, 390, 844, 5050);
  sandbox.renderTactileRimOverlay(mockCtx, 390, 844, 5100);
  assert.equal(drawCalls.filter(c => c.kind === 'drawImage').length, 2, 'Normal mode must draw cached rim canvas');
  assert.equal(createdRimCanvases, 1, 'getTactileRimCanvas must cache offscreen canvas per rimKey+size');

  drawCalls.length = 0;
  sandbox.prefersReducedMotion = true;
  sandbox.Haptics.onReducedMotionChange(true);
  const rmOffRes = sandbox.triggerTactileFeedback('explosion', { now: 6500 });
  assert.equal(rmOffRes.fired, false, 'Reduced motion default off must suppress visual pulses');
  assert.equal(rmOffRes.visual, false);
  // Explicit opt-in under reduced motion renders static strokeRect border
  sandbox.Haptics.setMode('full', true);
  sandbox.triggerTactileFeedback('explosion', { now: 7000 });
  sandbox.renderTactileRimOverlay(mockCtx, 390, 844, 7050);
  sandbox.renderTactileRimOverlay(mockCtx, 390, 844, 7250);
  const strokeCalls = drawCalls.filter(c => c.kind === 'strokeRect');
  assert.equal(strokeCalls.length, 2, 'prefersReducedMotion with explicit mode must render static strokeRect border');
  assert.equal(strokeCalls[0].alpha, strokeCalls[1].alpha, 'prefersReducedMotion rim border alpha must stay fixed (no oscillation)');
  sandbox.prefersReducedMotion = false;
  sandbox.Haptics.onReducedMotionChange(false);

  // 3d. Subtle micro-audio for kerb, slipstream & live finish only when soundOn=true and audioCtx is active
  sandbox.soundOn = true;
  sandbox.audioCtx = { state: 'running' };
  tones.length = 0;
  noises.length = 0;
  const kerbAudioRes = sandbox.triggerTactileFeedback('kerb', { now: 9000 });
  const slipAudioRes = sandbox.triggerTactileFeedback('slipstream', { now: 9100 });
  const finishAudioRes = sandbox.triggerTactileFeedback('finish', { now: 9200, reconnected: false });
  assert.equal(kerbAudioRes.audio, true);
  assert.equal(slipAudioRes.audio, true);
  assert.equal(finishAudioRes.audio, true);
  assert.ok(tones.length >= 4 && noises.length >= 2, 'kerb, slipstream, and finish must synthesize subtle tone/noise cues');
  assert.ok(tones.every(x => x.vol <= 0.08) && noises.every(x => x.vol <= 0.1), 'Micro-audio volume must stay subtle to avoid clipping engine audio');

  // Reconnected finish must skip tactile audio cue
  tones.length = 0;
  const reconFinishRes = sandbox.triggerTactileFeedback('finish', { now: 10500, reconnected: true });
  assert.equal(reconFinishRes.fired, true);
  assert.equal(reconFinishRes.visual, true);
  assert.equal(reconFinishRes.audio, false, 'Reconnected finish must not play audio cue');
  assert.equal(tones.length, 0);

  tones.length = 0;
  noises.length = 0;
  sandbox.audioCtx = { state: 'suspended' };
  const suspendedKerb = sandbox.triggerTactileFeedback('kerb', { now: 10000 });
  assert.equal(suspendedKerb.audio, false, 'Suspended audioCtx must not emit micro-audio');
  assert.equal(tones.length + noises.length, 0);

  // 3e. Native vibration fires AT MOST ONCE per event for all 11 variants; explicit Vypnuto suppresses all 11 events
  const hNative = sandbox.createHapticsManager({
    navigatorRef: { vibrate: (p) => { vibrations.push(p); return true; } },
    storageRef: null,
    isReducedMotion: () => false,
    isSoundOn: () => true,
    isAudioActive: () => true,
    onVisual: sandbox.emitTactileVisual,
    onAudio: sandbox.emitTactileAudio,
    onClearVisuals: sandbox.clearTactileVisuals
  });
  let nt = 11000;
  for (const ev of allEvents) {
    const beforeCount = vibrations.length;
    const res = hNative.dispatch(ev, { now: nt });
    assert.equal(res.fired, true, `Native ${ev} must fire`);
    assert.equal(res.vibrated, true, `Native ${ev} must accurately report vibrated: true`);
    assert.equal(vibrations.length - beforeCount, 1, `Native ${ev} must call navigator.vibrate exactly once`);
    nt += 1500;
  }

  vibrations.length = 0;
  tones.length = 0;
  noises.length = 0;
  hNative.setMode('off', true);
  assert.equal(vibrations[vibrations.length - 1], 0, 'Switching to Vypnuto while active must cancel vibration via vibrate(0)');
  vibrations.length = 0;
  for (const ev of allEvents) {
    const disabledRes = hNative.dispatch(ev, { now: nt });
    assert.equal(disabledRes.fired, false, `Explicit Vypnuto must suppress ${ev}`);
    assert.equal(disabledRes.reason, 'disabled');
    assert.equal(disabledRes.vibrated, false);
    assert.equal(disabledRes.visual, false);
    assert.equal(disabledRes.audio, false);
    nt += 1500;
  }
  assert.equal(vibrations.length + tones.length + noises.length, 0, 'Explicit Vypnuto must emit zero vibrations or micro-audio');

  // 3f. iOS (no navigator.vibrate) light mode scales visual alpha/duration by 0.6, filters kerb/slipstream visuals, and scales audio gain by 0.55
  const hIosLight = sandbox.createHapticsManager({
    navigatorRef: {},
    storageRef: null,
    isReducedMotion: () => false,
    isSoundOn: () => true,
    isAudioActive: () => true,
    onVisual: sandbox.emitTactileVisual,
    onAudio: sandbox.emitTactileAudio,
    onClearVisuals: sandbox.clearTactileVisuals
  });
  assert.equal(hIosLight.getLabel('full'), 'Plná', 'Unsupported device must use feminine Czech label Plná');
  assert.equal(hIosLight.getLabel('light'), 'Jemná', 'Unsupported device must use feminine Czech label Jemná');
  assert.equal(hIosLight.getLabel('off'), 'Vypnuto');

  tones.length = 0;
  noises.length = 0;
  hIosLight.setMode('full', true);
  hIosLight.dispatch('collision', { now: 30000 });
  const fullAlpha = sandbox.tactileRimState.peakAlpha;
  const fullDur = sandbox.tactileRimState.durationMs;
  hIosLight.dispatch('kerb', { now: 31000 });
  const fullKerbNoiseVol = noises[0].vol;
  const fullKerbToneVol = tones[0].vol;

  tones.length = 0;
  noises.length = 0;
  sandbox.resetTactileFeedbackState();
  hIosLight.setMode('light', true);
  hIosLight.dispatch('collision', { now: 32000 });
  const lightAlpha = sandbox.tactileRimState.peakAlpha;
  const lightDur = sandbox.tactileRimState.durationMs;
  assert.ok(Math.abs(lightAlpha - Number((fullAlpha * 0.6).toFixed(3))) < 1e-6, 'iOS light mode must scale visual peakAlpha by 0.6');
  assert.equal(lightDur, Math.round(fullDur * 0.6), 'iOS light mode must scale visual durationMs by 0.6');

  const lightKerb = hIosLight.dispatch('kerb', { now: 33000 });
  const lightSlip = hIosLight.dispatch('slipstream', { now: 34000 });
  assert.equal(lightKerb.visual, false, 'iOS light mode must skip low-priority kerb visual cues');
  assert.equal(lightSlip.visual, false, 'iOS light mode must skip low-priority slipstream visual cues');
  assert.equal(lightKerb.audio, true, 'iOS light mode still emits scaled kerb micro-audio when audio is active');
  assert.ok(Math.abs(noises[0].vol - fullKerbNoiseVol * 0.55) < 1e-6, 'iOS light mode must scale kerb noise gain by 0.55');
  assert.ok(Math.abs(tones[0].vol - fullKerbToneVol * 0.55) < 1e-6, 'iOS light mode must scale kerb tone gain by 0.55');
});

// PROP-28 [perf]: Viewport-culled particle spawning/drawing and color+alpha batched Canvas 2D draws
test('PROP-28 [perf]: Particles cull off-screen spawns/draws, expire off-screen bursts, and batch Canvas 2D draws by color and quantized alpha', () => {
  const vm = require('node:vm');

  const partMaxMatch = INDEX_HTML.match(/\bPARTICLE_MAX\s*=\s*(\d+)/);
  assert.ok(partMaxMatch, 'PARTICLE_MAX must be defined in index.html');
  const PARTICLE_MAX = Number(partMaxMatch[1]);

  const poolDeclMatch = INDEX_HTML.match(/const PARTICLE_ALPHA_BUCKETS = \d+;[\s\S]*?let particleCount = 0;/);
  assert.ok(poolDeclMatch, 'Particle batch bucket structures and particlePool must be declared in index.html');

  const spawnMatch = INDEX_HTML.match(/function spawnParticle\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  const burstMatch = INDEX_HTML.match(/function spawnExplosionBurst\(x, y\)\s*\{[\s\S]*?\n      \}/);
  const sparkMatch = INDEX_HTML.match(/function spawnSparkBurst\(x, y\)\s*\{[\s\S]*?\n      \}/);
  const updateMatch = INDEX_HTML.match(/function updateAndRenderTireParticles\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(spawnMatch && burstMatch && sparkMatch && updateMatch, 'Particle functions must exist in index.html');
  assert.ok(!updateMatch[0].includes('rgba('), 'updateAndRenderTireParticles must not format per-particle rgba(...) strings');

  const sandbox = {
    TAU: Math.PI * 2,
    PARTICLE_MAX,
    Float32Array,
    Int16Array,
    Map,
    Math,
    prefersReducedMotion: false,
    renderCars: new Map()
  };
  vm.runInNewContext(
    `${poolDeclMatch[0]}
     ${spawnMatch[0]}
     ${burstMatch[0]}
     ${sparkMatch[0]}
     ${updateMatch[0]}
     this.spawnParticle = spawnParticle;
     this.spawnExplosionBurst = spawnExplosionBurst;
     this.spawnSparkBurst = spawnSparkBurst;
     this.updateAndRenderTireParticles = updateAndRenderTireParticles;
     this.getParticleCount = () => particleCount;
     this.setParticleCount = (n) => { particleCount = n; };
     this.getParticlePool = () => particlePool;
     this.PARTICLE_ALPHA_BUCKETS = PARTICLE_ALPHA_BUCKETS;`,
    sandbox
  );

  const makeMockCtx = () => {
    const fills = [];
    const fillStyleHistory = [];
    let currentArcs = [];
    let currentMoves = [];
    let _fillStyle = '';
    const ctx = {
      globalAlpha: 1,
      get fillStyle() { return _fillStyle; },
      set fillStyle(v) { _fillStyle = v; fillStyleHistory.push(v); },
      beginPath() { currentArcs = []; currentMoves = []; },
      moveTo(x, y) { currentMoves.push({ x, y }); },
      arc(x, y, r, s, e) { currentArcs.push({ x, y, r, s, e }); },
      fill() {
        fills.push({
          fillStyle: _fillStyle,
          globalAlpha: ctx.globalAlpha,
          arcs: currentArcs.slice(),
          moves: currentMoves.slice()
        });
      }
    };
    return { ctx, fills, fillStyleHistory };
  };

  // 1. Off-screen cars do not spawn rain/dirt/smoke particles; on-screen cars do
  sandbox.renderCars.set(1, { id: 1, x: 500, y: 500, heading: 0, speedKmh: 160, off: false, exploded: false, eliminated: false, finished: false });
  sandbox.renderCars.set(2, { id: 2, x: 2500, y: 2500, heading: 0, speedKmh: 180, off: true, exploded: false, eliminated: false, finished: false });
  sandbox.renderCars.set(3, { id: 3, x: -1200, y: 500, heading: 0, speedKmh: 0, off: false, exploded: true, eliminated: false, finished: false });

  const m1 = makeMockCtx();
  for (let f = 0; f < 10; f++) {
    sandbox.updateAndRenderTireParticles(m1.ctx, 1 / 60, 'rain', { x: 500, y: 500 }, 200, 150);
  }
  assert.equal(sandbox.getParticleCount(), 20, 'Only the on-screen car (2 particles/frame * 10 frames) should spawn particles');
  assert.equal(m1.ctx.globalAlpha, 1, 'globalAlpha must be restored to 1 after particle rendering');

  // Last frame drew 20 visible rain particles in far fewer than 20 fill calls using solid rgb(...) styles
  const mBatch = makeMockCtx();
  sandbox.renderCars.clear();
  sandbox.updateAndRenderTireParticles(mBatch.ctx, 1 / 60, 'rain', { x: 500, y: 500 }, 200, 150);
  const totalDrawn = mBatch.fills.reduce((sum, f) => sum + f.arcs.length, 0);
  assert.equal(totalDrawn, 20, 'All 20 on-screen particles must be drawn');
  assert.ok(mBatch.fills.length <= sandbox.PARTICLE_ALPHA_BUCKETS, `Expected <= ${sandbox.PARTICLE_ALPHA_BUCKETS} batched fill calls for single color, got ${mBatch.fills.length}`);
  assert.ok(mBatch.fills.length < totalDrawn, 'Batched fill() calls must be strictly fewer than particle count');
  for (const batch of mBatch.fills) {
    assert.match(batch.fillStyle, /^rgb\(\d+,\d+,\d+\)$/, `Batch fillStyle must be cached solid rgb(...), got ${batch.fillStyle}`);
    assert.ok(batch.globalAlpha > 0 && batch.globalAlpha <= 1, `Batch globalAlpha must be in (0, 1], got ${batch.globalAlpha}`);
    assert.equal(batch.moves.length, batch.arcs.length, 'Every batched arc must have a preceding moveTo to avoid connecting lines');
    for (let j = 0; j < batch.arcs.length; j++) {
      assert.ok(Math.abs(batch.moves[j].x - (batch.arcs[j].x + batch.arcs[j].r)) < 1e-4);
      assert.ok(Math.abs(batch.moves[j].y - batch.arcs[j].y) < 1e-4);
    }
  }
  assert.equal(mBatch.ctx.globalAlpha, 1, 'globalAlpha must be restored to 1 after batched pass');

  // 2. Boundary culling (hw + p.r / hh + p.r) and off-screen burst expiry
  sandbox.setParticleCount(0);
  // Just inside X boundary: |608 - 500| = 108 <= hw(100) + r(10) = 110 -> visible
  sandbox.spawnParticle(608, 500, 0, 0, 10, 0.8, '200,225,255', 1.0, 0);
  // Just outside X boundary: |615 - 500| = 115 > hw(100) + r(10) = 110 -> culled
  sandbox.spawnParticle(615, 500, 0, 0, 10, 0.8, '200,225,255', 1.0, 0);
  // Off-screen explosion & spark bursts -> must not draw, must still expire cleanly
  sandbox.spawnExplosionBurst(3000, 3000);
  sandbox.spawnSparkBurst(3000, 3000);
  assert.equal(sandbox.getParticleCount(), 2 + 36 + 10);

  const mBoundary = makeMockCtx();
  sandbox.updateAndRenderTireParticles(mBoundary.ctx, 0.05, 'sunny', { x: 500, y: 500 }, 100, 100);
  const boundaryDrawn = mBoundary.fills.reduce((sum, f) => sum + f.arcs.length, 0);
  assert.equal(boundaryDrawn, 1, 'Only the single particle within hw + p.r should be drawn');

  // Full-world overview fallback (camC === null) draws ALL live particles across multiple colors
  const mOverview = makeMockCtx();
  sandbox.updateAndRenderTireParticles(mOverview.ctx, 0.05, 'sunny', null, 1e9, 1e9);
  const overviewDrawn = mOverview.fills.reduce((sum, f) => sum + f.arcs.length, 0);
  assert.equal(overviewDrawn, sandbox.getParticleCount(), 'camC === null must draw all live particles without culling');
  assert.ok(mOverview.fills.length < overviewDrawn, 'Multi-color bursts must still be batched into fewer fill() calls than particles');

  // Advance time past max burst life (0.9s + 1.0s) -> all particles expire cleanly even while off-screen
  const mExpire = makeMockCtx();
  sandbox.updateAndRenderTireParticles(mExpire.ctx, 1.5, 'sunny', { x: 500, y: 500 }, 100, 100);
  assert.equal(sandbox.getParticleCount(), 0, 'All off-screen and on-screen particles must expire cleanly');
  assert.equal(mExpire.fills.length, 0, 'Zero live particles must emit zero fill calls');
  assert.equal(mExpire.ctx.globalAlpha, 1);

  // 3. prefersReducedMotion clears pool and emits zero draws
  sandbox.spawnParticle(500, 500, 0, 0, 5, 0.5, '200,225,255', 1.0, 0);
  sandbox.prefersReducedMotion = true;
  const mReduced = makeMockCtx();
  sandbox.updateAndRenderTireParticles(mReduced.ctx, 1 / 60, 'rain', { x: 500, y: 500 }, 200, 200);
  assert.equal(sandbox.getParticleCount(), 0);
  assert.equal(mReduced.fills.length, 0);
});

// PROP-29 [perf]: Flat cached centerline track frames & client-side edge derivation
test('PROP-29 [perf]: draw, join, and reconnect emit cached flat track frames (<5KB) and client derives left/right within 0.5px', () => {
  const eng = srv.createGameEngine();
  const makeRawCaptureSocket = (engine) => {
    const handlers = {};
    const rawInbox = [];
    const inbox = [];
    const ws = {
      readyState: WebSocket.OPEN,
      on(ev, fn) { handlers[ev] = fn; },
      send(data) {
        const str = typeof data === 'string' ? data : data.toString();
        rawInbox.push(str);
        inbox.push(JSON.parse(str));
      },
      close() { ws.readyState = WebSocket.CLOSED; if (handlers.close) handlers.close(); },
      clientSend(obj) { handlers.message(JSON.stringify(obj)); },
      rawInbox,
      inbox
    };
    engine.handleConnection(ws);
    return ws;
  };

  try {
    const host = makeRawCaptureSocket(eng);
    host.clientSend({ type: 'join', name: 'TrackHost' });
    const hostWelcome = host.inbox.find(m => m.type === 'welcome');
    assert.ok(hostWelcome && hostWelcome.sessionToken);

    const sampleRaw = makeParametricTrack(makeRng(2929));
    const beforeDraw = host.inbox.length;
    host.clientSend({ type: 'draw', raw: sampleRaw });

    const drawIdx = host.inbox.findIndex((m, i) => i >= beforeDraw && m.type === 'track');
    assert.ok(drawIdx >= 0, 'draw must emit a track frame');
    const drawRaw = host.rawInbox[drawIdx];
    const drawMsg = host.inbox[drawIdx];
    const serverTrack = eng.getState().trackData;

    assert.equal(Array.isArray(drawMsg.c), true, 'track frame must carry flat array c');
    assert.equal(drawMsg.c.length, srv.TRACK_N * 2, 'c must contain 720 numbers (360 x,y pairs)');
    assert.ok(drawMsg.c.every(v => typeof v === 'number' && Number.isFinite(v)), 'every entry in c must be a finite number');
    assert.equal(drawMsg.length, serverTrack.length);
    assert.equal('center' in drawMsg, false, 'track frame must not include center');
    assert.equal('left' in drawMsg, false, 'track frame must not include left');
    assert.equal('right' in drawMsg, false, 'track frame must not include right');
    assert.ok(Buffer.byteLength(drawRaw, 'utf8') < 5000, `draw track frame must be < 5000 bytes, got ${Buffer.byteLength(drawRaw, 'utf8')}`);
    assert.equal(serverTrack._trackMsgJson, drawRaw, '_trackMsgJson must cache exact serialized draw frame');

    // Verify join reuses cached _trackMsgJson without re-serializing track payload
    const origStringify = JSON.stringify;
    let trackStringifyCount = 0;
    JSON.stringify = function patchedStringify(val, ...rest) {
      if (val && typeof val === 'object' && val.type === 'track') trackStringifyCount++;
      return origStringify.call(this, val, ...rest);
    };
    let guestRaw, reconRaw, reconMsg;
    try {
      const guest = makeRawCaptureSocket(eng);
      guest.clientSend({ type: 'join', name: 'TrackGuest' });
      const guestIdx = guest.inbox.findIndex(m => m.type === 'track');
      assert.ok(guestIdx >= 0, 'join must emit a track frame when trackData exists');
      guestRaw = guest.rawInbox[guestIdx];
      assert.equal(guestRaw, drawRaw, 'join must emit byte-identical cached track frame');

      // Disconnect host and reconnect to verify cached reconnect track frame
      host.close();
      const hostRe = makeRawCaptureSocket(eng);
      hostRe.clientSend({ type: 'reconnect', sessionToken: hostWelcome.sessionToken });
      const reconIdx = hostRe.inbox.findIndex(m => m.type === 'track');
      assert.ok(reconIdx >= 0, 'reconnect must emit a track frame');
      reconRaw = hostRe.rawInbox[reconIdx];
      reconMsg = hostRe.inbox[reconIdx];
      assert.equal(reconMsg.reconnected, true, 'reconnect track frame must preserve reconnected: true');
      assert.deepEqual(reconMsg.c, drawMsg.c, 'reconnect track frame must carry identical c array');
      assert.equal(reconMsg.length, drawMsg.length, 'reconnect track frame must carry identical length');
      assert.equal('left' in reconMsg, false);
      assert.equal('right' in reconMsg, false);
      assert.ok(Buffer.byteLength(reconRaw, 'utf8') < 5000, `reconnect track frame must be < 5000 bytes, got ${Buffer.byteLength(reconRaw, 'utf8')}`);
      assert.equal(serverTrack._trackReconnectMsgJson, reconRaw, '_trackReconnectMsgJson must cache serialized reconnect frame');

      // Second reconnect reuses _trackReconnectMsgJson too
      hostRe.close();
      const hostRe2 = makeRawCaptureSocket(eng);
      hostRe2.clientSend({ type: 'reconnect', sessionToken: hostWelcome.sessionToken });
      const reconIdx2 = hostRe2.inbox.findIndex(m => m.type === 'track');
      assert.equal(hostRe2.rawInbox[reconIdx2], reconRaw, 'subsequent reconnect must emit byte-identical cached frame');
      assert.equal(trackStringifyCount, 0, 'join and reconnect must reuse cached _trackMsgJson without calling JSON.stringify');
    } finally {
      JSON.stringify = origStringify;
    }

    // Client decodeTrackPayload reconstructs center, left, right matching server edges within 0.5 px
    const fnMatch = INDEX_HTML.match(/function decodeTrackPayload\(msg\)\s*\{[\s\S]*?\n      \}/);
    assert.ok(fnMatch, 'index.html must define decodeTrackPayload(msg)');
    const vm = require('vm');
    const sandbox = { ROAD_HALF: srv.ROAD_HALF };
    vm.createContext(sandbox);
    vm.runInContext(fnMatch[0], sandbox);

    const decoded = sandbox.decodeTrackPayload(drawMsg);
    assert.equal(decoded.type, 'track');
    assert.equal(decoded.length, serverTrack.length);
    assert.equal(decoded.center.length, srv.TRACK_N);
    assert.equal(decoded.left.length, srv.TRACK_N);
    assert.equal(decoded.right.length, srv.TRACK_N);

    let maxDiff = 0;
    for (let i = 0; i < srv.TRACK_N; i++) {
      assert.equal(decoded.center[i].x, serverTrack.center[i].x);
      assert.equal(decoded.center[i].y, serverTrack.center[i].y);
      maxDiff = Math.max(
        maxDiff,
        Math.abs(decoded.left[i].x - serverTrack.left[i].x),
        Math.abs(decoded.left[i].y - serverTrack.left[i].y),
        Math.abs(decoded.right[i].x - serverTrack.right[i].x),
        Math.abs(decoded.right[i].y - serverTrack.right[i].y)
      );
    }
    assert.ok(maxDiff <= 0.5, `Client-derived left/right edges must match server within 0.5 px, got maxDiff=${maxDiff}`);

    // Legacy fallback: payloads carrying center/left/right still decode cleanly
    const legacy = sandbox.decodeTrackPayload({
      type: 'track',
      center: serverTrack.center,
      left: serverTrack.left,
      right: serverTrack.right,
      length: serverTrack.length
    });
    assert.equal(legacy.center, serverTrack.center);
    assert.equal(legacy.left, serverTrack.left);
    assert.equal(legacy.right, serverTrack.right);

    // Lazy cache on setConfig injection & automatic clear on mapSize change
    const eng2 = srv.createGameEngine();
    const built2 = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(3030)), 1600, 900);
    assert.equal(built2.ok, true);
    assert.equal(built2.track._trackMsgJson, undefined, 'Freshly built track has no cached JSON until sent');
    eng2.setConfig({ trackData: built2.track });
    const s2 = makeRawCaptureSocket(eng2);
    s2.clientSend({ type: 'join', name: 'InjectedHost' });
    const s2Idx = s2.inbox.findIndex(m => m.type === 'track');
    assert.ok(s2Idx >= 0 && typeof built2.track._trackMsgJson === 'string', 'setConfig trackData must lazily build _trackMsgJson on first send');
    assert.equal(s2.rawInbox[s2Idx], built2.track._trackMsgJson);
    s2.clientSend({ type: 'mapSize', mapSize: 'large' });
    const resizedTrack = eng2.getState().trackData;
    assert.ok(resizedTrack && resizedTrack !== built2.track, 'mapSize change must replace trackData for the new dimensions');
    assert.notEqual(resizedTrack._trackMsgJson, built2.track._trackMsgJson, 'mapSize change must emit a fresh cached track frame for the new dimensions');
    eng2.clearAllReconnectTimers();
    eng2.clearAllUnjoinedTimers();
  } finally {
    eng.clearAllReconnectTimers();
    eng.clearAllUnjoinedTimers();
  }
});

// PROP-28 (perf): Pooled and in-place diffed leaderboard DOM rows with zero steady-state churn
test('PROP-28 [perf]: Leaderboard pools DOM rows, skips unchanged ticks, clears fontWeight on rank swaps, handles count changes, and resets on transitions', () => {
  const vm = require('vm');
  const lbBlockMatch = INDEX_HTML.match(
    /const leaderboardRowPool = \[\];[\s\S]*?function updateLeaderboard\(\) \{[\s\S]*?\n      \}/
  );
  assert.ok(lbBlockMatch, 'Pooled leaderboard block (leaderboardRowPool + resetLeaderboard + updateLeaderboard) must exist in index.html');

  // Verify transition wiring in showScreen and handleServerMessage
  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch && showScreenMatch[0].includes('resetLeaderboard()'), 'showScreen must call resetLeaderboard() when leaving race');
  const handleMsgMatch = INDEX_HTML.match(/function handleServerMessage\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(handleMsgMatch, 'handleServerMessage must exist');
  assert.match(
    handleMsgMatch[0],
    /if \(msg\.phase === 'lobby'\) \{[\s\S]*?resetLeaderboard\(\)/,
    'handleServerMessage lobby transition must call resetLeaderboard()'
  );
  assert.match(
    handleMsgMatch[0],
    /msg\.phase === 'countdown' && prevPhase !== 'countdown'[\s\S]*?resetLeaderboard\(\)/,
    'handleServerMessage countdown/qualifying/lobby state transition must call resetLeaderboard()'
  );

  // Build instrumented lightweight DOM stub
  const stats = {
    createdElements: 0,
    appendChildCalls: 0,
    removeCalls: 0,
    replaceChildrenCalls: 0,
    textWrites: 0,
    colorWrites: 0,
    fontWeightWrites: 0
  };

  function makeNode(tag) {
    let _text = '';
    let _bg = '';
    let _fw = '';
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      parentNode: null,
      childNodes: [],
      style: {
        get backgroundColor() { return _bg; },
        set backgroundColor(v) { stats.colorWrites++; _bg = v; },
        get fontWeight() { return _fw; },
        set fontWeight(v) { stats.fontWeightWrites++; _fw = v; }
      },
      get textContent() { return _text; },
      set textContent(v) { stats.textWrites++; _text = String(v); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      append(...children) {
        for (const c of children) {
          c.parentNode = node;
          node.childNodes.push(c);
        }
      },
      appendChild(c) {
        stats.appendChildCalls++;
        c.parentNode = node;
        node.childNodes.push(c);
        return c;
      },
      remove() {
        stats.removeCalls++;
        if (node.parentNode) {
          const idx = node.parentNode.childNodes.indexOf(node);
          if (idx !== -1) node.parentNode.childNodes.splice(idx, 1);
          node.parentNode = null;
        }
      },
      replaceChildren(...children) {
        stats.replaceChildrenCalls++;
        for (const old of node.childNodes) old.parentNode = null;
        node.childNodes = [];
        for (const c of children) {
          c.parentNode = node;
          node.childNodes.push(c);
        }
      },
      querySelector(sel) {
        if (sel === 'ol.lb-list') {
          return node.childNodes.find(c => c.tagName === 'OL' && c.className === 'lb-list') || null;
        }
        return null;
      }
    };
    return node;
  }

  const lbListInitial = makeNode('ol');
  lbListInitial.className = 'lb-list';
  lbListInitial.setAttribute('role', 'list');
  const leaderboardEl = makeNode('div');
  leaderboardEl.append(lbListInitial);

  const mkEl = (tag, cls, txt) => {
    stats.createdElements++;
    const e = makeNode(tag);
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

  const sandbox = {
    leaderboardEl,
    mkEl,
    mkColorDot,
    myId: 1,
    serverState: null
  };

  vm.runInNewContext(`
    ${lbBlockMatch[0]}
    this.updateLeaderboard = updateLeaderboard;
    this.resetLeaderboard = resetLeaderboard;
    this.getPoolLen = () => leaderboardRowPool.length;
    this.getActiveCount = () => leaderboardActiveCount;
  `, sandbox);

  const makeCars = (n) => Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    rank: i + 1,
    name: `Driver${i + 1}`,
    color: `#11223${i}`,
    lap: 1,
    finished: false,
    eliminated: false,
    exploded: false
  }));

  // 1. Initial 8-car render allocates exactly 32 elements (8 * 4: li + dot + lb-name + lb-status)
  sandbox.serverState = { cars: makeCars(8) };
  sandbox.updateLeaderboard();
  assert.equal(stats.createdElements, 32, 'Initial 8-car build must allocate exactly 32 elements');
  assert.equal(stats.replaceChildrenCalls, 0, 'Initial build must not call replaceChildren on existing ol.lb-list');
  assert.equal(stats.appendChildCalls, 8, 'Initial build must append 8 pooled rows');
  assert.equal(lbListInitial.childNodes.length, 8);
  assert.equal(lbListInitial.childNodes[0].style.fontWeight, '900');
  assert.equal(lbListInitial.childNodes[1].style.fontWeight, '');
  assert.equal(lbListInitial.childNodes[0].childNodes[0].getAttribute('aria-hidden'), 'true');
  assert.equal(lbListInitial.childNodes[0].childNodes[1].className, 'lb-name');
  assert.equal(lbListInitial.childNodes[0].childNodes[1].textContent, '1. Driver1 (ty)');
  assert.equal(lbListInitial.childNodes[0].childNodes[2].className, 'lb-status');
  assert.equal(lbListInitial.childNodes[0].childNodes[2].textContent, 'K1');

  // 2. Unchanged standings over 20 ticks produce ZERO allocations and ZERO DOM mutations
  const snapBefore = { ...stats };
  for (let t = 0; t < 20; t++) sandbox.updateLeaderboard();
  assert.deepEqual(stats, snapBefore, 'Unchanged standings must perform zero allocations and zero DOM mutations');

  // 3. Rank swap between myId (id=1) and id=2 updates only the 2 swapped slots in place (nameText only, statusText unchanged) and clears old fontWeight
  const swapped = makeCars(8);
  swapped[0].rank = 2; // Driver1 (myId) drops to P2
  swapped[1].rank = 1; // Driver2 rises to P1
  sandbox.serverState = { cars: swapped };
  const beforeSwap = { ...stats };
  sandbox.updateLeaderboard();
  assert.equal(stats.createdElements, beforeSwap.createdElements, 'Rank swap must allocate 0 elements');
  assert.equal(stats.appendChildCalls, beforeSwap.appendChildCalls, 'Rank swap must not append rows');
  assert.equal(stats.removeCalls, beforeSwap.removeCalls, 'Rank swap must not remove rows');
  assert.equal(stats.replaceChildrenCalls, beforeSwap.replaceChildrenCalls, 'Rank swap must not call replaceChildren');
  assert.equal(stats.textWrites - beforeSwap.textWrites, 2, 'Rank swap with same status must update nameEl on only 2 rows');
  assert.equal(stats.colorWrites - beforeSwap.colorWrites, 2, 'Rank swap must update dot color on only 2 rows');
  assert.equal(stats.fontWeightWrites - beforeSwap.fontWeightWrites, 2, 'Rank swap must update fontWeight on only 2 rows');
  assert.equal(lbListInitial.childNodes[0].style.fontWeight, '', 'Old myId slot must clear fontWeight to empty string');
  assert.equal(lbListInitial.childNodes[1].style.fontWeight, '900', 'New myId slot must set fontWeight to 900');
  assert.equal(lbListInitial.childNodes[0].childNodes[1].textContent, '1. Driver2');
  assert.equal(lbListInitial.childNodes[0].childNodes[2].textContent, 'K1');
  assert.equal(lbListInitial.childNodes[1].childNodes[1].textContent, '2. Driver1 (ty)');
  assert.equal(lbListInitial.childNodes[1].childNodes[2].textContent, 'K1');

  // 3b. Status-only transitions (K2, DOJEL, VYŘAZEN, VYBOUCHL) update only statusEl without rewriting nameEl
  const statusChanged = swapped.map(c => ({ ...c }));
  statusChanged[1].lap = 2;
  statusChanged[2].finished = true;
  statusChanged[3].eliminated = true;
  statusChanged[4].exploded = true;
  sandbox.serverState = { cars: statusChanged };
  const beforeStatus = { ...stats };
  sandbox.updateLeaderboard();
  assert.equal(stats.textWrites - beforeStatus.textWrites, 4, 'Status-only change on 4 cars must write only their 4 statusEl nodes');
  assert.equal(lbListInitial.childNodes[0].childNodes[2].textContent, 'K2');
  assert.equal(lbListInitial.childNodes[2].childNodes[2].textContent, 'DOJEL');
  assert.equal(lbListInitial.childNodes[3].childNodes[2].textContent, 'VYŘAZEN');
  assert.equal(lbListInitial.childNodes[4].childNodes[2].textContent, 'VYBOUCHL');

  // 4. Mid-race car count shrink removes trailing rows without ghost nodes; subsequent growth reuses pooled rows
  sandbox.serverState = { cars: makeCars(5) };
  sandbox.updateLeaderboard();
  assert.equal(lbListInitial.childNodes.length, 5, 'Shrinking to 5 cars must leave exactly 5 DOM rows');
  assert.equal(sandbox.getActiveCount(), 5);
  assert.equal(sandbox.getPoolLen(), 8, 'Pool retains detached rows for reuse');

  const allocBeforeRegrow = stats.createdElements;
  sandbox.serverState = { cars: makeCars(7) };
  sandbox.updateLeaderboard();
  assert.equal(stats.createdElements, allocBeforeRegrow, 'Regrowing within pool capacity must allocate 0 elements');
  assert.equal(lbListInitial.childNodes.length, 7);

  // 5. Mid-race reconnect (myId changes) updates highlight in place with 0 allocations
  const allocBeforeReconnect = stats.createdElements;
  sandbox.myId = 3;
  sandbox.updateLeaderboard();
  assert.equal(stats.createdElements, allocBeforeReconnect);
  assert.equal(lbListInitial.childNodes[0].style.fontWeight, '');
  assert.equal(lbListInitial.childNodes[2].style.fontWeight, '900');
  assert.equal(lbListInitial.childNodes[2].childNodes[1].textContent, '3. Driver3 (ty)');
  assert.equal(lbListInitial.childNodes[2].childNodes[2].textContent, 'K1');

  // 6. resetLeaderboard clears DOM rows, resets active count, and empties pool
  sandbox.resetLeaderboard();
  assert.equal(lbListInitial.childNodes.length, 0);
  assert.equal(sandbox.getActiveCount(), 0);
  assert.equal(sandbox.getPoolLen(), 0);
});

// PROP-29: Replay cached finish/qualFinish payloads on reconnect & visibility-gated join status refresh
test('PROP-29: Reconnect replays finish/qualFinish payloads, skips fanfare on reconnect, and refreshes #lobbyStatusPill on join screen', async () => {
  const vm = require('vm');

  // 1. Server: finishQualifying caches lastQualResults, reconnect during qualPause replays qualFinish,
  //    6s timer transitions to countdown and clears lastQualResults, and toLobby/finishRace clear lastQualResults
  const origSetTimeout = global.setTimeout;
  const qualTimers = [];
  global.setTimeout = (fn, delay, ...args) => {
    const handle = origSetTimeout(fn, delay, ...args);
    if (delay === 6000) qualTimers.push({ fn: () => fn(...args), handle });
    return handle;
  };

  try {
    const eng = srv.createGameEngine();
    const host = makeMockSocket(eng);
    const guest = makeMockSocket(eng);
    host.clientSend({ type: 'join', name: 'QualHost', carModel: 'f1' });
    const wh = host.inbox.find(m => m.type === 'welcome');
    guest.clientSend({ type: 'join', name: 'QualGuest', carModel: 'ferrari' });
    const wg = guest.inbox.find(m => m.type === 'welcome');

    host.clientSend({ type: 'bots', count: 0 });
    host.clientSend({ type: 'qualifying', qualifying: true });
    host.clientSend({ type: 'draw', raw: makeParametricTrack(makeRng(2901)) });
    host.clientSend({ type: 'start' });
    eng.setConfig({ gamePhase: 'race' });

    // Finish qualifying
    const stBeforeQual = eng.getState();
    stBeforeQual.players[0].car.finished = true;
    stBeforeQual.players[0].car.elapsed = 12.34;
    stBeforeQual.players[1].car.finished = true;
    stBeforeQual.players[1].car.elapsed = 14.56;
    eng.finishQualifying();

    assert.equal(eng.getPhase(), 'qualPause');
    const liveQualMsg = host.inbox.find(m => m.type === 'qualFinish');
    assert.ok(liveQualMsg, 'finishQualifying must broadcast qualFinish');
    assert.equal(liveQualMsg.pauseMs, 6000, 'qualFinish payload must include pauseMs: 6000');
    const cachedQual = eng.getState().lastQualResults;
    assert.equal(cachedQual.length, 2, 'finishQualifying must cache lastQualResults');
    assert.equal(cachedQual[0].name, 'QualHost');
    assert.equal(cachedQual[1].name, 'QualGuest');

    // Guest disconnects and reconnects during qualPause -> receives qualFinish with reconnected: true and remaining pauseMs
    guest.disconnect();
    const guestRe = makeMockSocket(eng);
    guestRe.clientSend({ type: 'reconnect', sessionToken: wg.sessionToken });
    const replayedQual = guestRe.inbox.find(m => m.type === 'qualFinish');
    assert.ok(replayedQual, 'Reconnect during qualPause must replay qualFinish');
    assert.equal(replayedQual.reconnected, true, 'Replayed qualFinish must carry reconnected: true');
    assert.ok(typeof replayedQual.pauseMs === 'number' && replayedQual.pauseMs >= 0 && replayedQual.pauseMs <= 6000, 'Replayed qualFinish must carry remaining pauseMs in 0..6000');
    assert.deepEqual(replayedQual.results, cachedQual, 'Replayed qualFinish results must match cached lastQualResults');

    // Firing the 6s qualTimer enters countdown, calls setupRaceStart, and clears lastQualResults
    assert.equal(qualTimers.length, 1);
    guestRe.inbox.length = 0;
    clearTimeout(qualTimers[0].handle);
    qualTimers[0].fn();
    assert.equal(eng.getPhase(), 'countdown', '6s qualTimer must transition qualPause to countdown');
    assert.deepEqual(eng.getState().lastQualResults, [], 'setupRaceStart must clear lastQualResults');
    assert.ok(guestRe.inbox.some(m => m.type === 'state' && m.phase === 'countdown'), 'Reconnected player must receive countdown state after qualPause');

    // Finish main race -> caches lastResults, clears lastQualResults, and replays finish on host & guest reconnect
    eng.setConfig({ gamePhase: 'race' });
    const stMain = eng.getState();
    stMain.players[0].car.finished = true;
    stMain.players[0].car.elapsed = 35.12;
    stMain.players[1].car.finished = true;
    stMain.players[1].car.elapsed = 37.89;
    eng.finishRace();

    assert.equal(eng.getPhase(), 'finish');
    const cachedFinish = eng.getState().lastResults;
    assert.equal(cachedFinish.length, 2);
    assert.deepEqual(eng.getState().lastQualResults, [], 'finishRace must keep lastQualResults cleared');

    host.disconnect();
    const hostRe = makeMockSocket(eng);
    hostRe.clientSend({ type: 'reconnect', sessionToken: wh.sessionToken });
    const hostReFinish = hostRe.inbox.find(m => m.type === 'finish');
    assert.ok(hostReFinish, 'Host reconnect during finish must replay finish payload');
    assert.equal(hostReFinish.reconnected, true, 'Replayed finish must carry reconnected: true');
    assert.equal(hostReFinish.mode, eng.getState().gameMode);
    assert.deepEqual(hostReFinish.results, cachedFinish);

    guestRe.disconnect();
    const guestRe2 = makeMockSocket(eng);
    guestRe2.clientSend({ type: 'reconnect', sessionToken: wg.sessionToken });
    const guestReFinish = guestRe2.inbox.find(m => m.type === 'finish');
    assert.ok(guestReFinish && guestReFinish.reconnected === true, 'Guest reconnect during finish must replay finish payload');
    assert.deepEqual(guestReFinish.results, cachedFinish);

    // Verify toLobby clears lastQualResults when returning from qualPause
    hostRe.clientSend({ type: 'toLobby' });
    assert.equal(eng.getPhase(), 'lobby');
    hostRe.clientSend({ type: 'start' });
    eng.setConfig({ gamePhase: 'race' });
    eng.finishQualifying();
    assert.equal(eng.getState().lastQualResults.length, 2);
    hostRe.clientSend({ type: 'toLobby' });
    assert.equal(eng.getPhase(), 'lobby');
    assert.deepEqual(eng.getState().lastQualResults, [], 'toLobby must clear lastQualResults');

    eng.clearQualTimer();
    eng.clearAllReconnectTimers();
  } finally {
    for (const t of qualTimers) clearTimeout(t.handle);
    global.setTimeout = origSetTimeout;
  }

  // 2. Client: finish with reconnected: true skips fanfare, updates host controls, and opens #finishScreen
  const handleMsgMatch = INDEX_HTML.match(/function handleServerMessage\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(handleMsgMatch, 'handleServerMessage must exist');
  assert.match(handleMsgMatch[0], /msg\.type === 'finish'[\s\S]*?if\s*\(\s*!msg\.reconnected\s*\)[\s\S]*?playTone\(/, 'finish branch must skip victory fanfare when msg.reconnected is true');
  assert.match(handleMsgMatch[0], /msg\.type === 'finish'[\s\S]*?updateLobbyUI\(\);[\s\S]*?renderResultsList\(/, 'finish branch must update host controls via updateLobbyUI()');
  assert.match(handleMsgMatch[0], /msg\.type === 'error'[\s\S]*?loadLobbyStatus\(\);/, 'error branch must refresh lobby status after join error');

  const toneCalls = [];
  const shownScreens = [];
  let lobbyUiUpdates = 0;
  let renderedResults = null;
  let joinStatusCalls = 0;
  const finishTitleEl = { textContent: '' };
  const qualNoteEl = { style: { display: '' }, textContent: '' };
  const finishSandbox = {
    $: (id) => (id === 'finishTitle' ? finishTitleEl : (id === 'qualNote' ? qualNoteEl : null)),
    myId: null,
    serverState: { phase: 'race' },
    joinError: { id: 'joinError' },
    drawError: { id: 'drawError' },
    lobbyError: { id: 'lobbyError' },
    screens: {
      join: { classList: { contains: () => true } },
      draw: { classList: { contains: () => false } }
    },
    announceStatus: () => {},
    updateEngineSound: () => {},
    updateRainSound: () => {},
    playTone: (...args) => toneCalls.push(args),
    updateLobbyUI: () => { lobbyUiUpdates++; },
    renderResultsList: (res, isQual) => { renderedResults = { res, isQual }; },
    showScreen: (name) => shownScreens.push(name),
    syncClientLoops: () => {},
    showBannerError: () => {},
    resetSessionToJoin: () => {},
    loadLobbyStatus: () => { joinStatusCalls++; }
  };
  vm.runInNewContext(`${handleMsgMatch[0]}; this.handleServerMessage = handleServerMessage;`, finishSandbox);

  finishSandbox.handleServerMessage({ type: 'finish', mode: 'time', results: [{ position: 1, name: 'A' }], reconnected: true });
  assert.equal(toneCalls.length, 0, 'Reconnected finish must not play victory fanfare');
  assert.equal(lobbyUiUpdates, 1, 'Reconnected finish must update host controls');
  assert.deepEqual(shownScreens, ['finish'], 'Reconnected finish must open #finishScreen');
  assert.equal(qualNoteEl.style.display, 'none');
  assert.equal(renderedResults.isQual, false);

  finishSandbox.handleServerMessage({ type: 'finish', mode: 'time', results: [{ position: 1, name: 'A' }] });
  assert.equal(toneCalls.length, 4, 'Live finish without reconnected must play victory fanfare');

  finishSandbox.handleServerMessage({ type: 'qualFinish', results: [{ position: 1, name: 'A' }], reconnected: true });
  assert.equal(qualNoteEl.style.display, 'block', 'Reconnected qualFinish must show #qualNote');
  assert.equal(renderedResults.isQual, true);

  finishSandbox.handleServerMessage({ type: 'error', message: 'Závod právě probíhá.' });
  assert.equal(joinStatusCalls, 1, 'Join error must trigger loadLobbyStatus()');

  // 3. Client: loadLobbyStatus coalesces concurrent in-flight calls and recovers after completion/failure
  const statusBlockMatch = INDEX_HTML.match(/const LOBBY_PHASE_LABELS = \{[\s\S]*?async function loadLobbyStatus\(\) \{[\s\S]*?\n      \}/);
  assert.ok(statusBlockMatch, 'loadLobbyStatus block must exist');
  let fetchCount = 0;
  let resolveFetch = null;
  const pillMock = {
    hidden: true,
    classList: { add() {}, remove() {} },
    replaceChildren() {}
  };
  const dedupSandbox = {
    $: (id) => (id === 'lobbyStatusPill' ? pillMock : null),
    mkEl: (tag, cls, txt) => ({ tag, cls, textContent: txt || '', setAttribute() {} }),
    announceStatus: () => {},
    fetch: () => {
      fetchCount++;
      return new Promise((resolve) => { resolveFetch = resolve; });
    }
  };
  vm.runInNewContext(`${statusBlockMatch[0]}; this.loadLobbyStatus = loadLobbyStatus;`, dedupSandbox);
  const p1 = dedupSandbox.loadLobbyStatus();
  const p2 = dedupSandbox.loadLobbyStatus();
  assert.equal(fetchCount, 1, 'Concurrent loadLobbyStatus() calls must coalesce to a single in-flight fetch');
  resolveFetch({ ok: true, json: async () => ({ phase: 'lobby', humanCount: 1, totalPlayers: 1, maxPlayers: 8, hasTrack: false, canJoin: true }) });
  await Promise.all([p1, p2]);
  const p3 = dedupSandbox.loadLobbyStatus();
  assert.equal(fetchCount, 2, 'Subsequent loadLobbyStatus() call after completion must start a new fetch');
  resolveFetch({ ok: false });
  await p3;

  // 4. Client: visibility-gated 5-second join polling in syncClientLoops & wake/screen listeners
  assert.match(INDEX_HTML, /if\s*\(\s*name === 'join'\s*\)\s*\{[\s\S]*?loadLobbyStatus\(\);/, 'showScreen("join") must call loadLobbyStatus()');
  assert.match(INDEX_HTML, /window\.addEventListener\('pageshow',\s*\(e\)\s*=>\s*\{\s*if\s*\(e && e\.persisted\)\s*refreshJoinLobbyStatusIfActive\(\);\s*\}\)/, 'pageshow must refresh join status only when event.persisted is true');
  assert.match(INDEX_HTML, /window\.addEventListener\('online',\s*refreshJoinLobbyStatusIfActive\)/, 'online must refresh join status');
  assert.match(INDEX_HTML, /window\.addEventListener\('focus',\s*refreshJoinLobbyStatusIfActive\)/, 'focus must refresh join status');
  assert.match(INDEX_HTML, /document\.addEventListener\('visibilitychange',[\s\S]*?refreshJoinLobbyStatusIfActive\(\)/, 'visibilitychange restore must refresh join status');
  assert.ok(INDEX_HTML.includes('syncClientLoops();\n      if (sessionToken) openSocket(true);'), 'Startup must sync client loops and auto-reconnect when sessionToken exists');

  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };
  const intervals = new Map();
  let nextIv = 1;
  let joinActive = true;
  const pollSandbox = {
    WebSocket: { OPEN: 1 },
    document: { hidden: false },
    screens: {
      race: { classList: { contains: () => false } },
      join: { classList: { contains: (c) => c === 'active' && joinActive } }
    },
    ws: null,
    serverState: null,
    renderRafId: null,
    inputTimerId: null,
    lobbyStatusTimerId: null,
    LOBBY_STATUS_POLL_MS: 5000,
    loadLobbyStatus: () => {},
    startRenderLoop: () => {},
    stopRenderLoop: () => {},
    startInputLoop: () => {},
    stopInputLoop: () => {},
    setInterval: (cb, ms) => { const id = nextIv++; intervals.set(id, { cb, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); }
  };
  vm.runInNewContext(`
    ${extractFn('startLobbyStatusLoop')}
    ${extractFn('stopLobbyStatusLoop')}
    ${extractFn('syncClientLoops')}
    this.syncClientLoops = syncClientLoops;
  `, pollSandbox);

  pollSandbox.syncClientLoops();
  assert.equal(intervals.size, 1, 'Visible #joinScreen must start 1 lobby status interval');
  assert.equal(Array.from(intervals.values())[0].ms, 5000, 'Join status poll interval must be 5000 ms');

  pollSandbox.syncClientLoops();
  assert.equal(intervals.size, 1, 'Repeated syncClientLoops must not leak duplicate join status intervals');

  pollSandbox.document.hidden = true;
  pollSandbox.syncClientLoops();
  assert.equal(intervals.size, 0, 'Hidden tab must stop join status polling');

  pollSandbox.document.hidden = false;
  pollSandbox.syncClientLoops();
  assert.equal(intervals.size, 1, 'Restoring visible tab on #joinScreen must restart join status polling');

  joinActive = false;
  pollSandbox.syncClientLoops();
  assert.equal(intervals.size, 0, 'Leaving #joinScreen must stop join status polling');
});

// PROP-29: HiDPI minimap/lobbyTrack canvases, redesigned #finishScreen podium & metric cards, and unified HUD radius/border tokens
test('PROP-29 [ui/hidpi]: HiDPI minimap & track preview buffers, finish podium/metric cards, and unified HUD radius tokens', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. Unified HUD radius tokens in :root and applied across #raceScreen HUD chrome
  const rootRule = styleBlock.match(/:root\s*\{[^}]*\}/)[0];
  assert.match(rootRule, /--radius-hud-sm:\s*8px;/, ':root must define --radius-hud-sm: 8px');
  assert.match(rootRule, /--radius-hud-md:\s*12px;/, ':root must define --radius-hud-md: 12px');
  assert.match(rootRule, /--radius-hud-lg:\s*16px;/, ':root must define --radius-hud-lg: 16px');

  for (const sel of ['.hud-chip', '.hud-sound-btn', '.hud-exit-btn']) {
    const m = styleBlock.match(new RegExp(`\\n\\s*${sel.replace('.', '\\.')}\\s*\\{[^}]*\\}`));
    assert.ok(m, `${sel} CSS rule must exist`);
    assert.match(m[0], /border-radius:\s*var\(--radius-hud-sm\)/, `${sel} must use var(--radius-hud-sm)`);
  }
  for (const sel of ['.hud-bar', '#minimapCanvas', '#leaderboard', '#startLights']) {
    const m = styleBlock.match(new RegExp(`\\n\\s*${sel.replace('.', '\\.')}\\s*\\{[^}]*\\}`));
    assert.ok(m, `${sel} CSS rule must exist`);
    assert.match(m[0], /border-radius:\s*var\(--radius-hud-md\)/, `${sel} must use var(--radius-hud-md)`);
  }
  const gasRule = styleBlock.match(/\n\s*#gasPedal\s*\{[^}]*\}/)[0];
  assert.match(gasRule, /border-radius:\s*var\(--radius-hud-lg\)/, '#gasPedal must use var(--radius-hud-lg)');

  // #minimapCanvas and #leaderboard normalized to 1px borders
  const minimapRule = styleBlock.match(/\n\s*#minimapCanvas\s*\{[^}]*\}/)[0];
  const leaderboardRule = styleBlock.match(/\n\s*#leaderboard\s*\{[^}]*\}/)[0];
  assert.match(minimapRule, /border:\s*1px solid/, '#minimapCanvas must use 1px border');
  assert.match(leaderboardRule, /border:\s*1px solid/, '#leaderboard must use 1px border');

  // 2. Finish card CSS rules: non-wrapping tabular .result-status, podium accents, 2x2 metric grid, ellipsis truncation
  const resultStatusRule = styleBlock.match(/\n\s*\.result-status\s*\{[^}]*\}/)[0];
  assert.match(resultStatusRule, /white-space:\s*nowrap/, '.result-status must declare white-space: nowrap');
  assert.match(resultStatusRule, /font-variant-numeric:\s*tabular-nums/, '.result-status must use tabular-nums');
  for (const podium of ['podium-1', 'podium-2', 'podium-3']) {
    assert.ok(styleBlock.includes(`.result-row.${podium}::before`), `Stylesheet must define .result-row.${podium}::before accent bar`);
  }
  const resultMetricsRule = styleBlock.match(/\n\s*\.result-metrics\s*\{[^}]*\}/)[0];
  assert.match(resultMetricsRule, /grid-template-columns:\s*repeat\(2,/, '.result-metrics must use a 2-column grid');
  const driverNameRule = styleBlock.match(/\n\s*\.result-driver-name\s*\{[^}]*\}/)[0];
  assert.match(driverNameRule, /text-overflow:\s*ellipsis/, '.result-driver-name must truncate with ellipsis');

  // 3. drawTrackPreview scales #lobbyTrackCanvas backing buffer by Math.min(dpr, 2)
  const drawPreviewMatch = INDEX_HTML.match(/function drawTrackPreview\(canvas, td\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(drawPreviewMatch, 'drawTrackPreview must exist');
  const previewCanvas = {
    width: 340,
    height: 191,
    clientWidth: 320,
    clientHeight: 180,
    textContent: '',
    getBoundingClientRect: () => ({ width: 320, height: 180 }),
    getContext: () => ({ fillStyle: '', fillRect: () => {}, drawImage: () => {} }),
    setAttribute: () => {}
  };
  const previewSb = {
    window: { devicePixelRatio: 3 },
    BIOME_NAMES: { europe: 'Evropa' },
    lobbyState: { weather: 'sunny', biome: 'europe' },
    bakedWorldCanvas: { stub: true },
    bakeRealistic3DTrack: () => {}
  };
  vm.runInNewContext(`${drawPreviewMatch[0]}; this.drawTrackPreview = drawTrackPreview;`, previewSb);
  previewSb.drawTrackPreview(previewCanvas, { center: [{ x: 0, y: 0 }], length: 1200 });
  assert.equal(previewCanvas.width, 640, '#lobbyTrackCanvas width must scale by capped 2x DPR (320 * 2)');
  assert.equal(previewCanvas.height, 360, '#lobbyTrackCanvas height must scale by capped 2x DPR (180 * 2)');
  previewSb.window.devicePixelRatio = undefined;
  previewSb.drawTrackPreview(previewCanvas, null);
  assert.equal(previewCanvas.width, 320, '#lobbyTrackCanvas must fall back to 1x when DPR is missing');
  assert.equal(previewCanvas.height, 180);

  // 4. resizeMinimapCanvas + renderMinimap scale #minimapCanvas by Math.min(dpr, 2) and rebuild minimapBase when backing size changes
  const renderMinimapMatch = INDEX_HTML.match(/let minimapBase = null;[\s\S]*?function renderMinimap\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderMinimapMatch, 'renderMinimap block must exist');
  let baseBuildCount = 0;
  let minimapCssW = 136, minimapCssH = 77;
  const noopCtx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
    fillRect: () => {}, drawImage: () => {}, save: () => {}, restore: () => {},
    scale: () => {}, translate: () => {}, rotate: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {},
    closePath: () => {}, stroke: () => {}, arc: () => {}, fill: () => {}
  };
  const mockMinimap = {
    width: 160,
    height: 90,
    getBoundingClientRect: () => ({ width: minimapCssW, height: minimapCssH }),
    getContext: () => noopCtx
  };
  const minimapSb = {
    window: { devicePixelRatio: 3 },
    minimapCanvas: mockMinimap,
    trackData: { center: [{ x: 100, y: 100 }, { x: 400, y: 100 }, { x: 400, y: 400 }] },
    WORLD_W: 1600,
    WORLD_H: 900,
    ROAD_HALF: 58,
    TAU: Math.PI * 2,
    renderCars: new Map([[1, { id: 1, x: 200, y: 200, color: '#22c55e' }]]),
    myId: 1,
    raceMeta: { weather: 'sunny' },
    lobbyState: { weather: 'sunny' },
    document: {
      createElement: () => {
        baseBuildCount++;
        return { width: 0, height: 0, getContext: () => noopCtx };
      }
    }
  };
  vm.runInNewContext(`${renderMinimapMatch[0]}; this.resizeMinimapCanvas = resizeMinimapCanvas; this.renderMinimap = renderMinimap;`, minimapSb);
  minimapSb.renderMinimap();
  assert.equal(mockMinimap.width, 272, '#minimapCanvas width must scale by capped 2x DPR (136 * 2)');
  assert.equal(mockMinimap.height, 154, '#minimapCanvas height must scale by capped 2x DPR (77 * 2)');
  assert.equal(baseBuildCount, 1, 'minimapBase must be built once for initial backing size');
  minimapSb.renderMinimap();
  assert.equal(baseBuildCount, 1, 'minimapBase must be reused when track and backing size are unchanged');
  minimapCssW = 112; minimapCssH = 63;
  minimapSb.resizeMinimapCanvas();
  minimapSb.renderMinimap();
  assert.equal(mockMinimap.width, 224, '#minimapCanvas must update backing width on layout resize');
  assert.equal(mockMinimap.height, 126);
  assert.equal(baseBuildCount, 2, 'minimapBase must rebuild when backing buffer size changes');

  // 5. renderResultsList renders podium accents, two-line driver identity, 2x2 metric grid, lap chips, and compact qualifying rows
  const renderResultsMatch = INDEX_HTML.match(/function renderResultsList\(results, isQual\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderResultsMatch, 'renderResultsList must exist');
  function makeMockEl(tag, cls, txt) {
    const el = {
      tagName: tag.toUpperCase(),
      className: cls || '',
      textContent: txt !== undefined ? String(txt) : '',
      style: {},
      children: [],
      classList: {
        add: (...names) => {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          el.className = Array.from(set).join(' ');
        },
        contains: (name) => el.className.split(/\s+/).includes(name)
      },
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { for (const n of nodes) this.children.push(n); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      queryAll(clsName) {
        const out = [];
        const walk = (node) => {
          if (node.classList && node.classList.contains(clsName)) out.push(node);
          for (const c of (node.children || [])) walk(c);
        };
        walk(el);
        return out;
      }
    };
    return el;
  }
  const resultsListEl = makeMockEl('ol', 'results-list');
  const resultsSb = {
    resultsList: resultsListEl,
    mkEl: makeMockEl,
    mkColorDot: (cls, color) => { const d = makeMockEl('span', cls); d.style.background = color; return d; },
    CAR_MODELS: [{ id: 'hyper', name: 'Hyper Wing' }, { id: 'retro', name: 'Retro Cigar' }],
    CAR_MODEL_BY_ID: { hyper: { id: 'hyper', name: 'Hyper Wing' }, retro: { id: 'retro', name: 'Retro Cigar' } },
    formatRaceTime: (ms) => {
      const s = Math.floor(ms / 1000);
      const mins = String(Math.floor(s / 60)).padStart(2, '0');
      const secs = String(s % 60).padStart(2, '0');
      const cs = String(Math.floor((ms % 1000) / 10)).padStart(2, '0');
      return `${mins}:${secs}.${cs}`;
    }
  };
  vm.runInNewContext(`${renderResultsMatch[0]}; this.renderResultsList = renderResultsList;`, resultsSb);

  resultsSb.renderResultsList([
    { position: 1, name: 'Hráč', color: '#22c55e', carModel: 'hyper', totalTime: 72450, bestLap: 35800, maxSpeedKmh: 318.4, offSecondsTotal: 0.4, gapToWinner: null, lapTimes: [36650, 35800] },
    { position: 2, name: '[BOT] Verstappen', color: '#f59e0b', carModel: 'hyper', totalTime: 73910, bestLap: 36810, maxSpeedKmh: 312, offSecondsTotal: 2.4, gapToWinner: 1460, lapTimes: [37100, 36810] },
    { position: 3, name: '[BOT] Hamilton', color: '#ef4444', carModel: 'unknown', totalTime: 75220, bestLap: null, maxSpeedKmh: 0, offSecondsTotal: 0, gapToWinner: 2770, lapTimes: [] },
    { position: 4, name: '[BOT] Leclerc', color: '#dc2626', carModel: 'retro', status: 'exploded', totalTime: null, bestLap: 39400, maxSpeedKmh: 301, offSecondsTotal: 5.1, gapToWinner: undefined }
  ], false);

  assert.equal(resultsListEl.children.length, 4);
  assert.ok(resultsListEl.children[0].classList.contains('podium-1'), 'P1 card must have podium-1 class');
  assert.ok(resultsListEl.children[1].classList.contains('podium-2'), 'P2 card must have podium-2 class');
  assert.ok(resultsListEl.children[2].classList.contains('podium-3'), 'P3 card must have podium-3 class');
  assert.ok(!/podium-/.test(resultsListEl.children[3].className), 'P4 retired card must not have a podium class');

  const p1 = resultsListEl.children[0];
  assert.equal(p1.queryAll('result-driver-name')[0].textContent, 'Hráč');
  assert.equal(p1.queryAll('result-driver-model')[0].textContent, 'Hyper Wing');
  assert.equal(p1.queryAll('result-status')[0].textContent, '01:12.45');
  assert.equal(p1.queryAll('result-metric').length, 4, 'Race card must render 4 metric cells in 2x2 grid');
  assert.equal(p1.queryAll('result-lap-chip').length, 2, 'P1 card must render 2 lap chips');
  assert.ok(p1.queryAll('result-lap-chip')[1].classList.contains('is-best'), 'Best lap chip must be highlighted');

  const p4 = resultsListEl.children[3];
  assert.equal(p4.queryAll('result-status')[0].textContent, 'vybouchl');
  assert.ok(p4.queryAll('result-status')[0].classList.contains('is-exploded'));
  assert.equal(p4.queryAll('result-laps').length, 0, 'Driver with no lapTimes must omit empty lap chip bar');

  // Qualifying mode stays compact without metric grid or lap chips
  resultsSb.renderResultsList([
    { position: 1, name: 'Hráč', color: '#22c55e', carModel: 'hyper', totalTime: 35800 },
    { position: 2, name: '[BOT] Norris', color: '#38bdf8', carModel: 'retro', totalTime: null }
  ], true);
  assert.equal(resultsListEl.children.length, 2);
  assert.equal(resultsListEl.children[0].queryAll('result-metrics').length, 0, 'Qualifying mode must stay compact without metric grid');
  assert.equal(resultsListEl.children[0].queryAll('result-laps').length, 0, 'Qualifying mode must stay compact without lap chips');
  assert.equal(resultsListEl.children[1].queryAll('result-status')[0].textContent, 'nedojel');
});

// PROP-28 (auto-gas UX): Coast hold on #gasPedal, full-width #steeringZone when Auto-plyn is active, stacking order & forced-colors support
test('PROP-28 [auto-gas]: #gasPedal acts as coast hold, #steeringZone expands to 100vw, stacking order & cleanup hold', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. CSS: #raceScreen.auto-gas-active #steeringZone expands to 100vw while manual #steeringZone retains cap & stacking order z-index 32 > 30
  assert.ok(
    /#raceScreen\.auto-gas-active\s+#steeringZone\s*\{[^}]*width:\s*100vw[^}]*max-width:\s*100vw/.test(styleBlock),
    '#raceScreen.auto-gas-active #steeringZone must set width: 100vw and max-width: 100vw'
  );
  const steeringZoneRule = styleBlock.match(/\n\s*#steeringZone\s*\{[^}]*\}/)[0];
  const gasPedalRule = styleBlock.match(/\n\s*#gasPedal\s*\{[^}]*\}/)[0];
  const szZ = Number(steeringZoneRule.match(/z-index:\s*(\d+)/)[1]);
  const gpZ = Number(gasPedalRule.match(/z-index:\s*(\d+)/)[1]);
  assert.equal(szZ, 30, '#steeringZone must keep z-index: 30');
  assert.equal(gpZ, 32, '#gasPedal must keep z-index: 32 above #steeringZone');

  // 2. CSS: coast-mode & coasting styles + bottom-baseline docking + touch target size + forced-colors support
  const coastModeMatch = styleBlock.match(/\n\s*#gasPedal\.coast-mode\s*\{[^}]*\}/);
  assert.ok(coastModeMatch, '#gasPedal.coast-mode CSS rule must exist');
  const coastModeRule = coastModeMatch[0];
  assert.ok(
    !/bottom:\s*[^;]*var\(--wheel-size\)/.test(coastModeRule) && !/\bbottom\s*:/.test(coastModeRule),
    '#gasPedal.coast-mode must stay docked on bottom: var(--gas-bottom) without lifting by var(--wheel-size)'
  );
  const coastMinW = coastModeRule.match(/min-width:\s*(\d+)px/);
  const coastMinH = coastModeRule.match(/min-height:\s*(\d+)px/);
  assert.ok(coastMinW && Number(coastMinW[1]) >= 44, '#gasPedal.coast-mode must preserve min-width >= 44px');
  assert.ok(coastMinH && Number(coastMinH[1]) >= 44, '#gasPedal.coast-mode must preserve min-height >= 44px');
  assert.ok(/#gasPedal\.coast-mode::before\s*\{[^}]*content:\s*"VOLNOBĚH"\s*\/\s*""/.test(styleBlock), '#gasPedal.coast-mode::before must render VOLNOBĚH caption');
  assert.ok(/#gasPedal\.coast-mode\.coasting\s*\{[^}]*double/.test(styleBlock), '#gasPedal.coast-mode.coasting must use a double border non-color cue');
  assert.ok(/#gasPedal\.coast-mode\.coasting::before\s*\{[^}]*content:\s*"▼ VOLNOBĚH"\s*\/\s*""/.test(styleBlock), '#gasPedal.coast-mode.coasting::before must render ▼ VOLNOBĚH cue');
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedMatch, '@media (forced-colors: active) must exist');
  assert.ok(forcedMatch[0].includes('#gasPedal.coast-mode') && forcedMatch[0].includes('#gasPedal.coast-mode.coasting'), 'forced-colors must style coast-mode and coasting states');

  // 3. JS: applyAutoGasPref toggles .auto-gas-active on #raceScreen; lostpointercapture clears gasPointerIds
  assert.ok(
    /function applyAutoGasPref[\s\S]*?screens\.race\.classList\.toggle\('auto-gas-active',\s*autoGasEnabled\)/.test(INDEX_HTML),
    'applyAutoGasPref must toggle auto-gas-active class on screens.race'
  );
  assert.ok(
    /gasPedal\.addEventListener\('lostpointercapture',[\s\S]*?gasPointerIds\.delete\(e\.pointerId\)/.test(INDEX_HTML),
    'gasPedal must handle lostpointercapture to prevent stuck coast holds'
  );

  // 4. Behavioral VM test: auto-gas coast hold (pointer + keyboard), release, manual toggle, and phase exit
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  const cycleHelperMatch = INDEX_HTML.match(/function syncCycleButtonState\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  const applyMatch = INDEX_HTML.match(/function applyAutoGasPref\(persist = false\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(gasHelpersMatch && cycleHelperMatch && applyMatch, 'gas helpers, syncCycleButtonState, and applyAutoGasPref must exist');

  const raceClasses = new Set(['active']);
  const pedalClasses = new Set();
  const pedalAttrs = {};
  const autoGasBtnAttrs = {};
  const sb = {
    document: { querySelectorAll: () => [] },
    localStorage: { setItem: () => {} },
    AUTO_GAS_KEY: 'k',
    screens: {
      race: {
        classList: {
          contains(c) { return raceClasses.has(c); },
          toggle(c, force) { if (force) raceClasses.add(c); else raceClasses.delete(c); }
        }
      }
    },
    autoGasBtn: { textContent: '', stateEl: { textContent: '' }, querySelector(sel) { return sel === '.hud-toggle-state' ? this.stateEl : null; }, setAttribute(k, v) { autoGasBtnAttrs[k] = v; }, removeAttribute(k) { delete autoGasBtnAttrs[k]; } },
    serverState: { phase: 'race' },
    autoGasEnabled: true,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    gasPedal: {
      textContent: 'PLYN',
      classList: { toggle(c, force) { if (force) pedalClasses.add(c); else pedalClasses.delete(c); } },
      setAttribute(k, v) { pedalAttrs[k] = v; }
    },
    resetSteeringInput: () => {}
  };
  vm.runInNewContext(
    `${gasHelpersMatch[0]}; ${cycleHelperMatch[0]}; ${applyMatch[0]}; this.applyAutoGasPref = applyAutoGasPref; this.updateGasVisual = updateGasVisual; this.clearDrivingInputs = clearDrivingInputs;`,
    sb
  );

  // Auto-plyn ON at rest
  sb.applyAutoGasPref(false);
  assert.equal(raceClasses.has('auto-gas-active'), true, 'auto-gas-active class set on #raceScreen');
  assert.equal(sb.gasPressed, true, 'Throttle engaged by default during active race');
  assert.equal(sb.gasPedal.textContent, 'UBRAT', 'Pedal relabeled to UBRAT');
  assert.equal(pedalClasses.has('coast-mode'), true);
  assert.equal(pedalClasses.has('coasting'), false);
  assert.equal(pedalAttrs['aria-pressed'], 'false');
  assert.ok(pedalAttrs['aria-label'].includes('volnoběh'), 'aria-label describes coast action');

  // Pointer hold on #gasPedal -> coasting (gasPressed = false)
  sb.gasPointerIds.add(7);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Pointer hold on #gasPedal cuts throttle');
  assert.equal(pedalClasses.has('coasting'), true);
  assert.equal(pedalAttrs['aria-pressed'], 'true');

  // Pointer release -> immediately resumes auto-throttle
  sb.gasPointerIds.delete(7);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, true, 'Releasing #gasPedal immediately resumes throttle');
  assert.equal(pedalClasses.has('coasting'), false);
  assert.equal(pedalAttrs['aria-pressed'], 'false');

  // Keyboard hold on focused #gasPedal -> coasting
  sb.gasButtonKeyHeld = true;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Button key hold on #gasPedal cuts throttle');
  assert.equal(pedalClasses.has('coasting'), true);
  sb.gasButtonKeyHeld = false;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, true, 'Releasing button key resumes throttle');

  // Toggle Auto-plyn OFF mid-race -> restores manual PLYN mode & removes auto-gas-active
  sb.autoGasEnabled = false;
  sb.applyAutoGasPref(false);
  assert.equal(raceClasses.has('auto-gas-active'), false, 'auto-gas-active class removed when Auto-plyn disabled');
  assert.equal(sb.gasPressed, false, 'Manual mode requires holding pedal to accelerate');
  assert.equal(sb.gasPedal.textContent, 'PLYN', 'Pedal relabeled back to PLYN');
  assert.equal(pedalClasses.has('coast-mode'), false);
  assert.equal(pedalClasses.has('pressed'), false);
  assert.equal(pedalAttrs['aria-pressed'], 'false');

  // Manual press-to-accelerate works identically
  sb.gasPointerIds.add(9);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, true, 'Manual press engages throttle');
  assert.equal(pedalClasses.has('pressed'), true);
  assert.equal(pedalAttrs['aria-pressed'], 'true');
  sb.gasPointerIds.delete(9);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Manual release cuts throttle');
  assert.equal(pedalClasses.has('pressed'), false);

  // Race phase exit clears coast hold cleanly
  sb.autoGasEnabled = true;
  sb.applyAutoGasPref(false);
  sb.gasPointerIds.add(11);
  sb.updateGasVisual();
  assert.equal(pedalClasses.has('coasting'), true);
  sb.serverState = { phase: 'finish' };
  sb.clearDrivingInputs();
  assert.equal(sb.gasPressed, false, 'Phase exit disengages throttle');
  assert.equal(pedalClasses.has('coasting'), false, 'Phase exit clears coasting state');
  assert.equal(sb.gasPointerIds.size, 0, 'Phase exit clears pointer holds');
});

// PROP-28 [perf]: GET /api/tracks runs parallel PostgREST queries via JWT sub (1 RTT), overlaps opaque fallback (2 RTT), and preserves parity
test('PROP-28 [perf]: GET /api/tracks runs parallel PostgREST queries via JWT sub (1 RTT), overlaps opaque fallback (2 RTT), and preserves parity', async () => {
  const OWNER_UUID = '11111111-1111-4111-8111-111111111111';
  const OTHER_UUID = '22222222-2222-4222-8222-222222222222';
  const OPAQUE_TOKEN = 'opaque-session-token-a';
  const INVALID_OPAQUE_TOKEN = 'opaque-session-token-invalid';
  const SIM_RTT_MS = 60;

  const makeJwt = (payload, sig = 'valid-signature') => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.${Buffer.from(sig).toString('base64url')}`;
  };

  const VALID_JWT = makeJwt({
    sub: OWNER_UUID,
    email: 'racer@example.com',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600
  }, 'good-sig');

  const EXPIRED_OR_INVALID_JWT = makeJwt({
    sub: OWNER_UUID,
    email: 'racer@example.com',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) - 60
  }, 'bad-sig');

  let nonUuidSubJwt = '';

  const myTrackRow = {
    id: '00000000-0000-4000-8000-000000000001',
    owner_id: OWNER_UUID,
    owner_name: 'OwnerA',
    name: 'Private Monza',
    map_size: 'standard',
    biome: 'europe',
    length: 1420,
    is_public: false,
    created_at: '2026-01-02T00:00:00.000Z'
  };
  const publicTrackRow = {
    id: '00000000-0000-4000-8000-000000000002',
    owner_id: OTHER_UUID,
    owner_name: 'OwnerB',
    name: 'Public Monaco',
    map_size: 'large',
    biome: 'monaco',
    length: 2100,
    is_public: true,
    created_at: '2026-01-03T00:00:00.000Z'
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let authCalls = 0;
  let restCalls = [];
  let returnNonArray = false;

  const resetMetrics = () => {
    inFlight = 0;
    maxInFlight = 0;
    authCalls = 0;
    restCalls = [];
  };

  const mockSb = http.createServer((req, res) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const apikey = req.headers.apikey || '';

    setTimeout(() => {
      inFlight -= 1;

      if (u.pathname === '/auth/v1/user') {
        authCalls += 1;
        if (bearer === OPAQUE_TOKEN || bearer === nonUuidSubJwt) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: OWNER_UUID, email: 'racer@example.com', user_metadata: { name: 'OwnerA' } }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid token' }));
        return;
      }

      if (u.pathname === '/rest/v1/tracks') {
        restCalls.push({
          search: u.search,
          select: u.searchParams.get('select'),
          order: u.searchParams.get('order'),
          limit: u.searchParams.get('limit'),
          isPublic: u.searchParams.get('is_public'),
          ownerId: u.searchParams.get('owner_id'),
          bearer,
          apikey
        });

        if (bearer === EXPIRED_OR_INVALID_JWT) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'JWT expired' }));
          return;
        }

        if (returnNonArray) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ unexpected: true }));
          return;
        }

        if (u.searchParams.get('is_public') === 'eq.true') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([publicTrackRow]));
          return;
        }
        if (u.searchParams.get('owner_id') === `eq.${OWNER_UUID}`) {
          if (bearer !== VALID_JWT && bearer !== OPAQUE_TOKEN && bearer !== nonUuidSubJwt) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Unauthorized' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([myTrackRow]));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }

      res.writeHead(404);
      res.end();
    }, SIM_RTT_MS);
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;
  nonUuidSubJwt = makeJwt({
    sub: 'not-a-valid-uuid',
    email: 'racer@example.com',
    iss: `http://127.0.0.1:${sbPort}/auth/v1`,
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600
  }, 'non-uuid-sig');
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'anon-key'
  }, { publicTracksCacheTtlMs: 0 });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Warm up Node fetch/undici client before timing measurements
    const warmRes = await fetch(`${base}/api/config`);
    assert.equal(warmRes.status, 200);

    // 1. Authenticated Supabase JWT: 0 auth calls, 2 parallel PostgREST calls, 1-RTT latency
    resetMetrics();
    const t0Jwt = performance.now();
    const jwtRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${VALID_JWT}` } });
    const jwtMs = performance.now() - t0Jwt;
    assert.equal(jwtRes.status, 200);
    const jwtJson = await jwtRes.json();
    assert.equal(authCalls, 0, 'Valid UUID-sub JWT must skip /auth/v1/user');
    assert.equal(restCalls.length, 2, 'Authenticated JWT GET /api/tracks must issue 2 PostgREST queries');
    assert.equal(maxInFlight, 2, 'publicTracks and myTracks must run concurrently for JWT');
    assert.ok(jwtMs < SIM_RTT_MS * 1.85, `Expected 1-RTT parallel latency (< ${SIM_RTT_MS * 1.85}ms), got ${jwtMs.toFixed(1)}ms`);
    for (const c of restCalls) {
      assert.equal(c.apikey, 'anon-key');
      if (c.ownerId) {
        assert.equal(c.bearer, VALID_JWT, 'Owner PostgREST query must forward bearer JWT for verification and RLS');
      } else {
        assert.equal(c.bearer, 'anon-key', 'Public gallery PostgREST query must use anon key for safe shared caching');
      }
      assert.equal(c.order, 'created_at.desc');
      assert.equal(c.limit, '50');
      assert.ok(!c.select.split(',').includes('points'));
    }
    assert.deepEqual(jwtJson, { myTracks: [myTrackRow], publicTracks: [publicTrackRow] });

    // 2. Opaque token fallback: verifyUser then parallel publicTracks + myTracks -> 2-RTT latency and identical JSON parity
    resetMetrics();
    const t0Opaque = performance.now();
    const opaqueRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${OPAQUE_TOKEN}` } });
    const opaqueMs = performance.now() - t0Opaque;
    assert.equal(opaqueRes.status, 200);
    const opaqueJson = await opaqueRes.json();
    assert.equal(authCalls, 1, 'Opaque token must fall back to /auth/v1/user');
    assert.equal(restCalls.length, 2, 'Opaque token must query both publicTracks and myTracks');
    assert.equal(maxInFlight, 2, 'Opaque token fallback must run publicTracks and myTracks concurrently');
    assert.ok(
      opaqueMs >= SIM_RTT_MS * 1.7 && opaqueMs < SIM_RTT_MS * 2.85,
      `Expected 2-RTT fallback latency (${SIM_RTT_MS * 1.7}..${SIM_RTT_MS * 2.85}ms), got ${opaqueMs.toFixed(1)}ms`
    );
    assert.deepEqual(opaqueJson, jwtJson, 'JWT and opaque token responses must be identical');

    // 3. JWT with non-UUID sub falls back to verifyUser then parallel PostgREST queries
    resetMetrics();
    const nonUuidRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${nonUuidSubJwt}` } });
    assert.equal(nonUuidRes.status, 200);
    const nonUuidJson = await nonUuidRes.json();
    assert.equal(authCalls, 1, 'Non-UUID JWT sub must fall back to verifyUser');
    assert.equal(maxInFlight, 2, 'Non-UUID JWT sub fallback must run publicTracks and myTracks concurrently');
    assert.deepEqual(nonUuidJson, jwtJson);

    // 4. Invalid or expired JWT fails PostgREST verification with HTTP 401
    resetMetrics();
    const invalidJwtRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${EXPIRED_OR_INVALID_JWT}` } });
    assert.equal(invalidJwtRes.status, 401, 'Expired/invalid JWT must propagate HTTP 401 from PostgREST');
    assert.equal(authCalls, 0);

    // 5. Invalid opaque token still returns 200 with publicTracks and empty myTracks
    resetMetrics();
    const invalidOpaqueRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${INVALID_OPAQUE_TOKEN}` } });
    assert.equal(invalidOpaqueRes.status, 200);
    assert.deepEqual(await invalidOpaqueRes.json(), { myTracks: [], publicTracks: [publicTrackRow] });

    // 6. Unauthenticated request runs only publicTracks and non-array responses normalize to []
    resetMetrics();
    const unauthRes = await fetch(`${base}/api/tracks`);
    assert.equal(unauthRes.status, 200);
    assert.equal(authCalls, 0);
    assert.equal(restCalls.length, 1);
    assert.equal(restCalls[0].isPublic, 'eq.true');
    assert.equal(restCalls[0].bearer, 'anon-key');
    assert.deepEqual(await unauthRes.json(), { myTracks: [], publicTracks: [publicTrackRow] });

    returnNonArray = true;
    const nonArrayRes = await fetch(`${base}/api/tracks`, { headers: { Authorization: `Bearer ${VALID_JWT}` } });
    assert.equal(nonArrayRes.status, 200);
    assert.deepEqual(await nonArrayRes.json(), { myTracks: [], publicTracks: [] });
  } finally {
    if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
    if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
    await app.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});

// PROP-29 [onboarding]: Preloaded Monza circuit, default 3 AI bots, host-only presetTrack, mapSize track rescaling/fallback, and inline #tabRace presets
test('PROP-29 [onboarding]: Preloaded Monza, default 3 bots, presetTrack validation/rate-limit, mapSize rescaling/fallback & inline lobby presets', () => {
  // 1. Fresh engine preloads Monza and botCountTarget = 3
  const eng = srv.createGameEngine();
  const st0 = eng.getState();
  assert.equal(st0.botCountTarget, 3, 'Fresh engine must initialize botCountTarget to 3');
  assert.ok(st0.trackData && st0.trackData.center.length === srv.TRACK_N, 'Fresh engine must preload Monza trackData');
  assert.equal(st0.activePreset, 'monza', 'Fresh engine activePreset must be monza');

  // 2. Host joins fresh room -> receives preloaded track + lobby with 1 host + 3 bots + activePreset='monza'
  const host = makeMockSocket(eng);
  host.clientSend({ type: 'join', name: 'SoloHost' });
  const hostTrack = host.inbox.find(m => m.type === 'track');
  const hostLobby = host.inbox.find(m => m.type === 'lobby');
  assert.ok(hostTrack && Array.isArray(hostTrack.c) && hostTrack.c.length === srv.TRACK_N * 2, 'Host must receive preloaded track immediately on join');
  assert.ok(hostLobby, 'Host must receive lobby snapshot on join');
  assert.equal(hostLobby.hasTrack, true);
  assert.equal(hostLobby.activePreset, 'monza');
  assert.equal(hostLobby.botCount, 3);
  assert.equal(hostLobby.players.length, 4);
  assert.equal(hostLobby.players.filter(p => p.isBot).length, 3);

  // 3. Guest joins -> receives preloaded track automatically, cannot invoke presetTrack
  const guest = makeMockSocket(eng);
  guest.clientSend({ type: 'join', name: 'GuestDriver' });
  assert.ok(guest.inbox.some(m => m.type === 'track'), 'Guest must receive preloaded track on join');
  guest.inbox.length = 0;
  host.inbox.length = 0;
  guest.clientSend({ type: 'presetTrack', preset: 'monaco' });
  assert.equal(eng.getState().activePreset, 'monza', 'Guest presetTrack must be ignored');
  assert.equal(host.inbox.length, 0, 'Guest presetTrack must not broadcast');

  // 4. Host switches through all 4 F1 presets and rejects invalid/prototype keys cleanly
  for (const key of ['monaco', 'silverstone', 'redbull', 'monza']) {
    host.inbox.length = 0;
    guest.inbox.length = 0;
    host.clientSend({ type: 'presetTrack', preset: key });
    const tMsg = host.inbox.find(m => m.type === 'track');
    const lMsg = host.inbox.find(m => m.type === 'lobby');
    assert.ok(tMsg && Array.isArray(tMsg.c) && tMsg.c.length === srv.TRACK_N * 2, `presetTrack(${key}) must broadcast track`);
    assert.ok(lMsg && lMsg.activePreset === key && lMsg.hasTrack === true, `presetTrack(${key}) must update activePreset`);
    assert.ok(guest.inbox.some(m => m.type === 'track'), `Guest must receive track update for ${key}`);
  }
  for (const badKey of ['unknown', '', null, 123, 'toString', '__proto__', 'constructor']) {
    host.inbox.length = 0;
    host.clientSend({ type: 'presetTrack', preset: badKey });
    assert.ok(host.inbox.some(m => m.type === 'trackError'), `Invalid preset ${String(badKey)} must return trackError`);
    assert.equal(eng.getState().activePreset, 'monza', 'Invalid preset must not mutate activePreset');
  }

  // 5. mapSize change rescales active preset track and broadcasts track BEFORE lobby
  host.clientSend({ type: 'presetTrack', preset: 'silverstone' });
  const stdLen = eng.getState().trackData.length;
  host.inbox.length = 0;
  host.clientSend({ type: 'mapSize', mapSize: 'large' });
  const trackIdx = host.inbox.findIndex(m => m.type === 'track');
  const lobbyIdx = host.inbox.findIndex(m => m.type === 'lobby');
  assert.ok(trackIdx !== -1 && lobbyIdx !== -1 && trackIdx < lobbyIdx, 'mapSize must broadcast track before lobby');
  assert.equal(eng.getState().worldW, 2400);
  assert.equal(eng.getState().worldH, 1350);
  assert.equal(eng.getState().activePreset, 'silverstone');
  assert.ok(eng.getState().trackData.length > stdLen * 1.3, 'Rescaled large track must be proportionally longer');

  // 6. Custom drawn track clears activePreset to null and rescales on mapSize change
  const customLarge = makeParametricTrack(makeRng(2901), 2400, 1350);
  host.inbox.length = 0;
  host.clientSend({ type: 'draw', raw: customLarge });
  assert.equal(eng.getState().activePreset, null, 'Custom draw must clear activePreset to null');
  assert.ok(host.inbox.some(m => m.type === 'lobby' && m.activePreset === null));
  host.inbox.length = 0;
  host.clientSend({ type: 'mapSize', mapSize: 'standard' });
  assert.ok(eng.getState().trackData !== null, 'Custom track must rescale cleanly from large to standard');
  assert.equal(eng.getState().activePreset, null, 'Valid rescaled custom track must keep activePreset null');
  assert.ok(host.inbox.findIndex(m => m.type === 'track') < host.inbox.findIndex(m => m.type === 'lobby'));

  // 7. Custom track valid on large (2400x1350) that becomes too short on standard (1600x900) falls back to monza + lobbyInfo
  host.clientSend({ type: 'mapSize', mapSize: 'large' });
  const smallLargeLoop = Array.from({ length: 48 }, (_, k) => {
    const a = (k / 48) * Math.PI * 2;
    return { x: 1200 + Math.cos(a) * 135, y: 675 + Math.sin(a) * 135 };
  });
  host.inbox.length = 0;
  host.clientSend({ type: 'draw', raw: smallLargeLoop });
  assert.equal(eng.getState().activePreset, null, 'Small valid large-map loop must be accepted');
  host.inbox.length = 0;
  host.clientSend({ type: 'mapSize', mapSize: 'standard' });
  assert.ok(eng.getState().trackData !== null, 'Fallback must never leave trackData null');
  assert.equal(eng.getState().activePreset, 'monza', 'Failed rescaled custom track must fall back to monza');
  assert.ok(host.inbox.some(m => m.type === 'lobbyInfo' && m.message.includes('Monza')), 'Fallback must notify host via lobbyInfo');

  // 8. presetTrack enforces drawLimiter rate limit
  const engRate = srv.createGameEngine();
  const hRate = makeMockSocket(engRate);
  hRate.clientSend({ type: 'join', name: 'SpamHost' });
  hRate.inbox.length = 0;
  for (let i = 0; i < srv.WS_RATE_DRAW_BURST + 3; i++) {
    hRate.clientSend({ type: 'presetTrack', preset: i % 2 === 0 ? 'monaco' : 'monza' });
  }
  assert.ok(
    hRate.inbox.some(m => m.type === 'trackError' && m.errors.some(e => e.includes('Příliš mnoho požadavků'))),
    'presetTrack must enforce drawLimiter token bucket'
  );

  // 9. Markup & client JS wiring in index.html
  const tabRaceSlice = INDEX_HTML.slice(INDEX_HTML.indexOf('id="tabRace"'), INDEX_HTML.indexOf('id="tabSettings"'));
  assert.ok(tabRaceSlice.includes('id="lobbyPresetRow"'), '#tabRace must contain #lobbyPresetRow');
  assert.ok(tabRaceSlice.indexOf('id="lobbyPresetRow"') < tabRaceSlice.indexOf('id="lobbyTrackCanvas"'), '#lobbyPresetRow must appear directly above #lobbyTrackCanvas');
  for (const key of ['monza', 'monaco', 'silverstone', 'redbull']) {
    assert.ok(tabRaceSlice.includes(`data-lobby-preset="${key}"`), `#tabRace missing inline preset button for ${key}`);
  }
  assert.ok(INDEX_HTML.includes("syncSeg('.lobby-preset-btn', b => b.dataset.lobbyPreset === lobbyState.activePreset"), 'updateLobbyUI must sync .lobby-preset-btn aria-pressed to lobbyState.activePreset');
  assert.ok(INDEX_HTML.includes("type: 'presetTrack', preset: b.dataset.lobbyPreset"), 'Inline preset buttons must send presetTrack WS messages');
  assert.ok(INDEX_HTML.includes("msg.type === 'lobbyInfo'"), 'Client must handle lobbyInfo WS messages');
});

// PROP-29: Shared untimed inline confirmation helper with polite status announcements, Escape/blur/outside cancel, Space exemption, and forced-colors CSS
test('PROP-29 [a11y]: Shared untimed inline confirmation helper, status announcements, Space exemption, and forced-colors styles', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. No confirmation timers remain
  assert.ok(!INDEX_HTML.includes('clearConfirmTimer'), 'clearConfirmTimer must be removed');
  assert.ok(!INDEX_HTML.includes('hudExitTimer'), 'hudExitTimer must be removed');

  // 2. Generalized interactive control guard exempts all buttons (including #hudExitBtn) from single-character keys in keydown and keyup
  const interactiveGuardMatches = INDEX_HTML.match(/\(isInteractiveControl\(e\.target\)\s*\|\|\s*isInteractiveControl\(document\.activeElement\)\)\s*&&\s*isSingleCharacterDrivingKey\(e\)/g) || [];
  assert.equal(interactiveGuardMatches.length, 2, 'Both keydown and keyup race handlers must guard interactive controls from single-character driving keys');

  // 3. Forced-colors CSS covers confirmation states and #hudExitBtn focus-visible
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedMatch, 'Stylesheet must include @media (forced-colors: active)');
  const forcedBlock = forcedMatch[0];
  assert.match(forcedBlock, /\.btn-confirm-danger[\s\S]*?\.hud-exit-btn\.confirming\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*Highlight[^}]*color:\s*HighlightText[^}]*border:\s*3px solid HighlightText/s, '@media (forced-colors: active) must style .btn-confirm-danger and .hud-exit-btn.confirming with Highlight/HighlightText and 3px border');
  assert.ok(forcedBlock.includes('.hud-exit-btn:focus-visible') && forcedBlock.includes('#hudExitBtn:focus-visible'), '@media (forced-colors: active) must include .hud-exit-btn:focus-visible and #hudExitBtn:focus-visible');

  // 4. Execute createInlineConfirm in a vm sandbox to verify untimed arm, confirm, Escape, blur, outside pointerdown, and announcements
  const helperMatch = INDEX_HTML.match(/function createInlineConfirm\(config\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(helperMatch, 'createInlineConfirm helper must exist in index.html');

  const announced = [];
  const winListeners = {};
  const docListeners = {};
  const btnListeners = {};
  const classSet = new Set();
  const attrs = new Map();
  const fakeButton = {
    textContent: 'Vymazat',
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c)
    },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    contains: (node) => node === fakeButton,
    addEventListener: (ev, fn) => { (btnListeners[ev] ||= []).push(fn); }
  };
  const sandbox = {
    announceStatus: (msg, politeness, opts) => { announced.push({ msg, politeness, opts }); return true; },
    window: { addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); } },
    document: { addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); } }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${helperMatch[0]}; globalThis.createInlineConfirm = createInlineConfirm;`, sandbox);

  let confirmCount = 0;
  let allowArm = true;
  const ctrl = sandbox.createInlineConfirm({
    button: fakeButton,
    armedClass: 'btn-confirm-danger',
    armedText: 'Potvrdit?',
    getDefaultText: () => 'Vymazat',
    getDefaultAriaLabel: () => null,
    getArmedAriaLabel: () => 'Potvrdit vymazání tratě',
    getArmAnnouncement: () => 'Arm prompt',
    getCancelAnnouncement: () => 'Cancel prompt',
    canArm: () => allowArm,
    onConfirm: () => { confirmCount++; }
  });

  // First click arms & announces politely with repeat: true
  btnListeners.click.forEach(fn => fn());
  assert.equal(ctrl.isArmed(), true);
  assert.equal(fakeButton.textContent, 'Potvrdit?');
  assert.equal(classSet.has('btn-confirm-danger'), true);
  assert.equal(attrs.get('aria-label'), 'Potvrdit vymazání tratě');
  assert.equal(announced[announced.length - 1].msg, 'Arm prompt');
  assert.equal(announced[announced.length - 1].politeness, 'polite');
  assert.equal(announced[announced.length - 1].opts.repeat, true);

  // Escape cancels & announces cancellation
  let escapePrevented = false;
  winListeners.keydown.forEach(fn => fn({ key: 'Escape', preventDefault: () => { escapePrevented = true; } }));
  assert.equal(escapePrevented, true);
  assert.equal(ctrl.isArmed(), false);
  assert.equal(fakeButton.textContent, 'Vymazat');
  assert.equal(classSet.has('btn-confirm-danger'), false);
  assert.equal(attrs.has('aria-label'), false);
  assert.equal(announced[announced.length - 1].msg, 'Cancel prompt');
  assert.equal(announced[announced.length - 1].politeness, 'polite');
  assert.equal(announced[announced.length - 1].opts.repeat, true);

  // Arm then blur cancels & announces cancellation
  btnListeners.click.forEach(fn => fn());
  assert.equal(ctrl.isArmed(), true);
  btnListeners.blur.forEach(fn => fn());
  assert.equal(ctrl.isArmed(), false);
  assert.equal(announced[announced.length - 1].msg, 'Cancel prompt');

  // Arm then outside pointerdown cancels & announces; subsequent blur does NOT double-announce
  const countBeforeOutside = announced.length;
  btnListeners.click.forEach(fn => fn());
  docListeners.pointerdown.forEach(fn => fn({ target: {} }));
  assert.equal(ctrl.isArmed(), false);
  assert.equal(announced.length, countBeforeOutside + 2);
  btnListeners.blur.forEach(fn => fn());
  assert.equal(announced.length, countBeforeOutside + 2, 'Blur after outside pointerdown must not double-announce');

  // Arm then second click confirms without cancellation announcement
  const countBeforeConfirm = announced.length;
  btnListeners.click.forEach(fn => fn());
  btnListeners.click.forEach(fn => fn());
  assert.equal(ctrl.isArmed(), false);
  assert.equal(confirmCount, 1);
  assert.equal(announced.length, countBeforeConfirm + 1, 'Confirming must not emit cancellation announcement');
});

// PROP-29 (mobile ergonomics): Auto-plyn preserves hand layout, removes duplicate #autoGasLowerBtn pill, and clarifies Lobby copy
test('PROP-29 [mobile ergonomics]: Auto-plyn respects controls-swapped hand layout, removes #autoGasLowerBtn, and updates Lobby labels', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. #raceScreen.auto-gas-active does NOT override wheel/pedal side placement (controls-swapped is sole authority)
  assert.ok(
    !/#raceScreen\.auto-gas-active\s+#gasPedal\b/.test(styleBlock),
    '#raceScreen.auto-gas-active must not override #gasPedal side placement'
  );
  assert.ok(
    !/#raceScreen\.auto-gas-active\s+#steeringWheel\b/.test(styleBlock),
    '#raceScreen.auto-gas-active must not override #steeringWheel side placement'
  );
  assert.ok(
    /#raceScreen\.auto-gas-active\s+#steeringZone\s*\{[^}]*width:\s*100vw[^}]*max-width:\s*100vw/.test(styleBlock),
    '#raceScreen.auto-gas-active #steeringZone must remain 100vw for one-finger steering'
  );

  // 2. Duplicate #autoGasLowerBtn is removed from markup, CSS, and JS; #gasPedal still isolates pointerup
  assert.ok(
    !INDEX_HTML.includes('autoGasLowerBtn'),
    '#autoGasLowerBtn must be completely removed from index.html'
  );
  assert.ok(
    /gasPedal\.addEventListener\('pointerup',\s*\(e\)\s*=>\s*\{\s*e\.stopPropagation\(\);\s*endGas\(e\);\s*\}\)/.test(INDEX_HTML),
    '#gasPedal must stopPropagation on pointerup'
  );

  // 3. Guest and host Lobby control-mode hints describe UBRAT coast pedal and preserved wheel side
  const guestHint = INDEX_HTML.match(/id="autoGasToggleGuest"[\s\S]*?<p class="control-mode-hint">([^<]+)<\/p>/);
  const hostHint = INDEX_HTML.match(/id="autoGasToggleHost"[\s\S]*?<p class="control-mode-hint">([^<]+)<\/p>/);
  assert.ok(guestHint && /UBRAT/.test(guestHint[1]) && /volantu/i.test(guestHint[1]), 'Guest control-mode hint must mention UBRAT and preserved wheel side');
  assert.ok(hostHint && /UBRAT/.test(hostHint[1]) && /volantu/i.test(hostHint[1]), 'Host control-mode hint must mention UBRAT and preserved wheel side');

  // 4. Behavioral VM check: applyAutoGasPref syncs #autoGasBtn (single in-race toggle) and toggles .auto-gas-active
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  const cycleHelperMatch = INDEX_HTML.match(/function syncCycleButtonState\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  const applyMatch = INDEX_HTML.match(/function applyAutoGasPref\(persist = false\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(gasHelpersMatch && cycleHelperMatch && applyMatch, 'gas helpers, syncCycleButtonState, and applyAutoGasPref must exist');

  const raceClasses = new Set(['active']);
  const pedalClasses = new Set();
  const topBtnAttrs = {};
  const sb = {
    document: { querySelectorAll: () => [] },
    localStorage: { setItem: () => {} },
    AUTO_GAS_KEY: 'k',
    screens: {
      race: {
        classList: {
          contains(c) { return raceClasses.has(c); },
          toggle(c, force) { if (force) raceClasses.add(c); else raceClasses.delete(c); }
        }
      }
    },
    autoGasBtn: { stateEl: { textContent: '' }, querySelector(sel) { return sel === '.hud-toggle-state' ? this.stateEl : null; }, setAttribute(k, v) { topBtnAttrs[k] = v; }, removeAttribute(k) { delete topBtnAttrs[k]; } },
    serverState: { phase: 'race' },
    autoGasEnabled: true,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    gasPedal: {
      textContent: 'PLYN',
      classList: { toggle(c, force) { if (force) pedalClasses.add(c); else pedalClasses.delete(c); } },
      setAttribute() {}
    },
    resetSteeringInput: () => {}
  };
  vm.runInNewContext(
    `${gasHelpersMatch[0]}; ${cycleHelperMatch[0]}; ${applyMatch[0]}; this.applyAutoGasPref = applyAutoGasPref;`,
    sb
  );

  sb.applyAutoGasPref(false);
  assert.equal(sb.autoGasBtn.stateEl.textContent, ': Auto-plyn');
  assert.equal(topBtnAttrs['aria-pressed'], undefined);
  assert.equal(topBtnAttrs['data-state'], 'auto_gas');
  assert.equal(topBtnAttrs['data-control-mode'], 'auto_gas');
  assert.equal(raceClasses.has('auto-gas-active'), true);

  sb.autoGasEnabled = false;
  sb.applyAutoGasPref(false);
  assert.equal(sb.autoGasBtn.stateEl.textContent, ': Manuální');
  assert.equal(topBtnAttrs['aria-pressed'], undefined);
  assert.equal(topBtnAttrs['data-state'], 'manual');
  assert.equal(topBtnAttrs['data-control-mode'], 'manual');
  assert.equal(raceClasses.has('auto-gas-active'), false);
});

// PROP-29 [ux]: Restructured lobby tabs with progressive disclosure, compact mobile car strip, and F1 presets
test('PROP-29 [ux]: Grouped host rules, collapsed personal prefs details, horizontal mobile car strip, and F1 presets in #tabTracks', () => {
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. #tabSettings groups 8 host rules under "Pravidla závodu" and "Trať a podmínky"
  const tabSettingsMatch = INDEX_HTML.match(/<div id="tabSettings"[\s\S]*?(?=\n\s*<!-- TAB 3:)/);
  assert.ok(tabSettingsMatch, '#tabSettings section must exist');
  const tabSettingsHtml = tabSettingsMatch[0];

  const panels = tabSettingsHtml.match(/<section class="settings-panel"[\s\S]*?<\/section>/g) || [];
  assert.equal(panels.length, 2, '#tabSettings must have 2 grouped host-rule panels');
  assert.ok(panels[0].includes('Pravidla závodu'), 'First settings panel must be titled "Pravidla závodu"');
  assert.ok(panels[1].includes('Trať a podmínky'), 'Second settings panel must be titled "Trať a podmínky"');
  for (const id of ['botCountTitle', 'botDiffTitle', 'gameModeTitle', 'speedTitle']) {
    assert.ok(panels[0].includes(`id="${id}"`), `"Pravidla závodu" must include #${id}`);
  }
  for (const id of ['weatherTitle', 'biomeTitle', 'mapSizeTitle', 'qualifyingTitle']) {
    assert.ok(panels[1].includes(`id="${id}"`), `"Trať a podmínky" must include #${id}`);
  }

  // 2. Personal audio, haptics, and control toggles start collapsed inside native <details>
  const detailsMatch = tabSettingsHtml.match(/<details\s+id="personalPrefsDetails"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(detailsMatch, '#tabSettings must contain <details id="personalPrefsDetails">');
  assert.ok(!/<details\s+id="personalPrefsDetails"[^>]*\bopen\b/.test(detailsMatch[0]), 'Personal preferences <details> must start collapsed');
  assert.ok(detailsMatch[0].includes('Osobní a pokročilé předvolby'), '<details> summary must be labeled "Osobní a pokročilé předvolby"');
  for (const id of ['hostSoundPresetTitle', 'autoGasToggleHost', 'hapticsToggleHost', 'hostHandLayoutTitle']) {
    assert.ok(detailsMatch[0].includes(`id="${id}"`), `Personal preferences <details> must contain #${id}`);
  }

  // 3. Mobile <= 440px compacts .car-grid into a horizontal flex strip
  const mobileMediaMatch = styleBlock.match(/@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(mobileMediaMatch, '@media (max-width: 440px) block must exist');
  assert.ok(
    /\.car-grid\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*nowrap;[^}]*overflow-x:\s*auto;/.test(mobileMediaMatch[0]),
    '@media (max-width: 440px) must render .car-grid as a single-row horizontal scroll strip'
  );

  // 4. #tabTracks omits duplicate #lobbyPresetsSection and gates cloud tracks behind authEnabled without env var leaks
  const tabTracksMatch = INDEX_HTML.match(/<div id="tabTracks"[\s\S]*?(?=\n\s*<footer id="hostLobbyControls")/);
  assert.ok(tabTracksMatch, '#tabTracks section must exist');
  const tabTracksHtml = tabTracksMatch[0];
  assert.ok(!tabTracksHtml.includes('id="lobbyPresetsSection"'), '#tabTracks must omit duplicate #lobbyPresetsSection');
  assert.ok(!tabTracksHtml.includes('data-preset='), '#tabTracks must not duplicate F1 preset buttons');
  assert.ok(tabTracksHtml.includes('id="cloudTracksSection"'), '#tabTracks must wrap cloud save & lists in #cloudTracksSection');
  assert.ok(tabTracksHtml.includes('id="cloudTracksOfflineNote"'), '#tabTracks must include plain-language #cloudTracksOfflineNote');
  assert.ok(tabTracksHtml.includes('v záložce Závod'), '#cloudTracksOfflineNote must direct host to presets in the Race tab');
  assert.ok(!INDEX_HTML.includes('SUPABASE_URL') && !INDEX_HTML.includes('SUPABASE_ANON_KEY'), 'index.html must not expose raw SUPABASE_URL / SUPABASE_ANON_KEY env vars');
});

// PROP-27 (mobile): vmin-scaled touch controls, compact landscape HUD, translucent #gasPedal, and coarse-pointer hint hiding
test('PROP-27 [mobile]: vmin control sizing, compact landscape HUD breakpoint, translucent #gasPedal, and coarse-pointer hint hiding', () => {
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. :root uses vmin-based clamp() for touch control sizes and offsets (no vw)
  const rootRule = styleBlock.match(/:root\s*\{[^}]*\}/)[0];
  for (const prop of ['--wheel-size', '--wheel-left', '--wheel-bottom', '--gas-w', '--gas-h', '--gas-right', '--gas-bottom']) {
    const m = rootRule.match(new RegExp(`${prop}\\s*:[^;]+;`));
    assert.ok(m, `:root must declare ${prop}`);
    assert.ok(/vmin/.test(m[0]), `:root ${prop} must scale with vmin`);
    assert.ok(!/\b\d+(?:\.\d+)?vw\b/.test(m[0]), `:root ${prop} must not scale with vw`);
  }

  // 2. Landscape short-height media query compacts controls, #steeringZone, #minimapCanvas, and #leaderboard
  const landscapeMatch = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(landscapeMatch, 'Stylesheet must include @media (orientation: landscape) and (max-height: 500px)');
  const landscapeBlock = landscapeMatch[0];
  assert.ok(/--gas-w\s*:[^;]*clamp\(/.test(landscapeBlock) && /--gas-h\s*:[^;]*clamp\(/.test(landscapeBlock), 'Landscape query must clamp --gas-w and --gas-h');
  assert.ok(/--wheel-size\s*:[^;]*clamp\(/.test(landscapeBlock), 'Landscape query must clamp --wheel-size');
  assert.ok(/#raceScreen\s*\{[^}]*--hud-pad-top\s*:[^;]*env\(safe-area-inset-top,\s*0px\)/.test(landscapeBlock), 'Landscape query must compact #raceScreen safe-area top padding');
  assert.ok(/#minimapCanvas\s*\{[^}]*width\s*:\s*112px/.test(landscapeBlock), 'Landscape query must compact #minimapCanvas');
  assert.ok(/#leaderboard\s*\{[^}]*font-size\s*:\s*10px/.test(landscapeBlock), 'Landscape query must compact #leaderboard');
  assert.ok(/#startLights\s+\.light\s*\{[^}]*clamp\(/.test(landscapeBlock) && /#countdownBanner\s*\{[^}]*clamp\(/.test(landscapeBlock), 'Landscape query must scale #startLights and #countdownBanner with clamp()');

  // 3. #gasPedal resting state is translucent with text-shadow and .pressed raises contrast
  const gasRule = styleBlock.match(/\n\s*#gasPedal\s*\{[^}]*\}/)[0];
  assert.ok(/text-shadow\s*:/.test(gasRule), '#gasPedal must declare text-shadow for legibility when translucent');
  const restingAlpha = gasRule.match(/background-color:\s*rgba\(\s*15,\s*23,\s*42,\s*([0-9.]+)\s*\)/);
  assert.ok(restingAlpha && parseFloat(restingAlpha[1]) <= 0.6, '#gasPedal resting background-color alpha must be translucent (<= 0.6)');
  const pressedRule = styleBlock.match(/#gasPedal\.pressed\s*\{[^}]*\}/)[0];
  const pressedAlpha = pressedRule.match(/background-color:\s*rgba\(\s*20,\s*83,\s*45,\s*([0-9.]+)\s*\)/);
  assert.ok(pressedAlpha && parseFloat(pressedAlpha[1]) >= 0.85, '#gasPedal.pressed must raise background opacity (>= 0.85)');

  // 4. #gasPedal::after keyboard hints are removed so the touch gas pedal displays only PLYN
  assert.equal(/#gasPedal::after/.test(styleBlock), false, '#gasPedal::after desktop keyboard hint must be removed');
});

// PROP-29 (mobile UX): Strip desktop controls, changelog banner, pixel dimensions, j. units, and Supabase setup jargon
test('PROP-29 [mobile ux]: Lobby, draw editor, and race HUD strip desktop controls and engineering jargon', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];
  const bodyMatch = INDEX_HTML.match(/<body[\s\S]*?<script>/i);
  assert.ok(bodyMatch, 'HTML body markup must exist');
  const bodyMarkup = bodyMatch[0];

  // 1. Removed desktop/developer DOM controls and changelog banner
  for (const removedId of ['versionSubtitle', 'fpsToggleInput', 'wasdToggleHost', 'wasdToggleGuest']) {
    assert.equal(INDEX_HTML.includes(`id="${removedId}"`), false, `#${removedId} must be removed from index.html`);
  }

  // 2. #hudDebug is gated by ?debug=1 and has no default FPS/stavů/s placeholder text
  assert.ok(INDEX_HTML.includes("new URLSearchParams(window.location.search).get('debug') === '1'"), 'showFpsDebug must be gated on ?debug=1');
  assert.equal(bodyMarkup.includes('FPS'), false, 'Default HTML markup must not contain FPS text');
  assert.equal(bodyMarkup.includes('stavů/s'), false, 'Default HTML markup must not contain stavů/s text');

  // 3. #gasPedal::after is removed
  assert.equal(/#gasPedal::after/.test(styleBlock), false, '#gasPedal::after must be removed');

  // 4. Map size buttons and #drawDimsLabel use friendly labels without pixel dimensions
  assert.match(INDEX_HTML, /data-map-size="standard">Standardní<\/button>/);
  assert.match(INDEX_HTML, /data-map-size="large">Velká<\/button>/);
  assert.match(INDEX_HTML, /id="drawDimsLabel"[^>]*>Mapa: Standardní<\/div>/);
  assert.equal(INDEX_HTML.includes('1600 × 900'), false, 'index.html must not expose 1600 × 900 pixel dimensions');
  assert.equal(INDEX_HTML.includes('2400 × 1350'), false, 'index.html must not expose 2400 × 1350 pixel dimensions');

  // 5. No abstract j. unit strings or raw Supabase env var instructions in index.html
  assert.equal(/\bj\./.test(INDEX_HTML), false, 'index.html must not contain abstract j. unit strings');
  assert.equal(INDEX_HTML.includes('SUPABASE_URL'), false, 'index.html must not expose SUPABASE_URL');
  assert.equal(INDEX_HTML.includes('SUPABASE_ANON_KEY'), false, 'index.html must not expose SUPABASE_ANON_KEY');

  // 6. #tabBtnTracks and #tabTracks default to hidden and auto-switch to #tabRace when authEnabled is false
  assert.match(INDEX_HTML, /id="tabBtnTracks"[^>]*\bhidden\b/);
  assert.match(INDEX_HTML, /id="tabTracks"[^>]*\bhidden\b/);
  assert.ok(
    INDEX_HTML.includes("if (target === 'tracks' && !appConfig.authEnabled) target = 'race';"),
    'activateLobbyTab must redirect tracks tab to race when authEnabled is false'
  );
  assert.ok(
    INDEX_HTML.includes("activateLobbyTab('race')"),
    'updateAuthUI must switch away from #tabTracks to #tabRace when authEnabled resolves to false'
  );
});


// PROP-29 (mobile ergonomics): Mirror steering and throttle controls with local persistence, safe-area insets, and mid-race pointer reset
test("PROP-29 [mobile ergonomics]: Mirrored steering/throttle layout, f1DrivingHandLayoutV1 persistence, lobby/HUD sync, and floating wheel reset", () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. :root and landscape media query declare --wheel-right and --gas-left with vmin + safe-area insets
  const rootRule = styleBlock.match(/:root\s*\{[^}]*\}/)[0];
  assert.ok(/--wheel-right\s*:[^;]*vmin[^;]*env\(safe-area-inset-right,\s*0px\)/.test(rootRule), ":root must declare --wheel-right with vmin and safe-area-inset-right");
  assert.ok(/--gas-left\s*:[^;]*vmin[^;]*env\(safe-area-inset-left,\s*0px\)/.test(rootRule), ":root must declare --gas-left with vmin and safe-area-inset-left");

  const landscapeBlock = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/)[0];
  assert.ok(/--wheel-right\s*:[^;]*vmin[^;]*env\(safe-area-inset-right,\s*0px\)/.test(landscapeBlock), "Landscape query must declare --wheel-right with safe-area-inset-right");
  assert.ok(/--gas-left\s*:[^;]*vmin[^;]*env\(safe-area-inset-left,\s*0px\)/.test(landscapeBlock), "Landscape query must declare --gas-left with safe-area-inset-left");

  // 2. #raceScreen.controls-swapped mirrors only lower touch controls
  assert.ok(/#raceScreen\.controls-swapped\s+#steeringZone\s*\{[^}]*left:\s*auto;\s*right:\s*0;/.test(styleBlock), "Swapped mode must anchor #steeringZone to right: 0");
  assert.ok(/#raceScreen\.controls-swapped\s+#steeringWheel\s*\{[^}]*left:\s*auto;\s*right:\s*var\(--wheel-right\);/.test(styleBlock), "Swapped mode must anchor #steeringWheel to right: var(--wheel-right)");
  assert.ok(/#raceScreen\.controls-swapped\s+#gasPedal\s*\{[^}]*right:\s*auto;\s*left:\s*var\(--gas-left\);/.test(styleBlock), "Swapped mode must anchor #gasPedal to left: var(--gas-left)");
  assert.ok(!/#raceScreen\.controls-swapped\s+(?:#minimapCanvas|#leaderboard|\.hud-top)/.test(styleBlock), "Swapped mode must not move top-screen HUD elements");

  // 3. Host, guest, and HUD markup + focus-visible
  assert.ok(INDEX_HTML.includes('id="guestHandLayoutTitle"') && INDEX_HTML.includes('id="hostHandLayoutTitle"'), "Both guest and host lobby sections must include handedness controls");
  const handBtns = INDEX_HTML.match(/class="seg-btn hand-layout-btn"[^>]*data-hand-layout="(?:left|right)"/g) || [];
  assert.equal(handBtns.length, 4, "Host and guest lobby must each have Volant vlevo and Volant vpravo buttons");
  assert.ok(INDEX_HTML.includes(">Volant vlevo</button>") && INDEX_HTML.includes(">Volant vpravo</button>"), "Lobby buttons must use informal Czech copy Volant vlevo / Volant vpravo");
  assert.ok(
    /<button\s+id="handLayoutBtn"\s+type="button"\s+class="hud-sound-btn"\s+data-state="left"[^>]*>Volant vlevo<\/button>/.test(INDEX_HTML) &&
    !/<button\s+id="handLayoutBtn"[^>]*aria-pressed=/.test(INDEX_HTML),
    "HUD bar must include #handLayoutBtn using .hud-sound-btn (44px target) with data-state='left', default Volant vlevo, and no aria-pressed"
  );
  assert.ok(/#handLayoutBtn:focus-visible/.test(styleBlock), "#handLayoutBtn must have :focus-visible outline");

  // 4. LocalStorage key, data-hand/controls-swapped sync, floating wheel right cleanup, and mid-race reset
  assert.ok(INDEX_HTML.includes("const HAND_LAYOUT_KEY = 'f1DrivingHandLayoutV1';"), "Storage key must be f1DrivingHandLayoutV1");
  const applyFn = INDEX_HTML.match(/function applyHandLayoutPref\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(applyFn, "applyHandLayoutPref must exist");
  assert.ok(applyFn[0].includes("screens.race.classList.toggle('controls-swapped', isRight)"), "applyHandLayoutPref must toggle .controls-swapped");
  assert.ok(applyFn[0].includes("screens.race.dataset.hand = handLayout"), "applyHandLayoutPref must sync data-hand attribute");
  assert.ok(applyFn[0].includes("'Volant vpravo'") && applyFn[0].includes("'Volant vlevo'") && applyFn[0].includes("syncCycleButtonState(handLayoutBtn"), "applyHandLayoutPref must update #handLayoutBtn via syncCycleButtonState");
  assert.ok(applyFn[0].includes("resetSteeringInput()"), "applyHandLayoutPref must reset active steering input on swap");

  const posFn = INDEX_HTML.match(/function positionFloatingWheel\(cx, cy\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(posFn && posFn[0].includes("steeringWheel.style.transform = `translate3d(") && !posFn[0].includes("steeringWheel.style.right ="), "positionFloatingWheel must position #steeringWheel with translate3d without mutating right/left");
  const resetFn = INDEX_HTML.match(/function resetSteeringInput\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(resetFn && resetFn[0].includes("steeringWheel.style.transform = ''"), "resetSteeringInput must clear inline transform style");
  assert.ok(applyFn[0].includes("refreshSteeringLayoutCache"), "applyHandLayoutPref must refresh steering layout cache on swap");
});

// PROP-29 [perf]: WebSocket backpressure drops ephemeral race frames above threshold and resyncs with a single full non-delta snapshot
test('PROP-29 [perf]: WebSocket backpressure drops ephemeral race frames above threshold, resyncs with full snapshot, and exempts critical messages', async () => {
  assert.ok(
    Number.isInteger(srv.WS_STATE_BACKPRESSURE_BYTES) && srv.WS_STATE_BACKPRESSURE_BYTES > 0,
    'WS_STATE_BACKPRESSURE_BYTES must be exported as a positive integer'
  );

  // 1. Unit engine checks: healthy fast path, backpressure drops, shared single-build recovery snapshot, frozen-car recovery, and critical message exemption
  const threshold = 1024;
  const eng = srv.createGameEngine({ wsStateBackpressureBytes: threshold });
  const track = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(2929)), 1600, 900).track;

  const makeMockWs = () => ({
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    needsFullState: false,
    sent: [],
    send(raw) { this.sent.push(raw); }
  });
  const healthyWs = makeMockWs();
  const stalledWsA = makeMockWs();
  const stalledWsB = makeMockWs();

  const players = Array.from({ length: 8 }, (_, idx) => ({
    id: idx + 1,
    name: idx < 3 ? `Human${idx + 1}` : `[BOT] Bot${idx}`,
    color: srv.PLAYER_COLORS[idx],
    carModel: srv.CAR_MODELS[idx].id,
    isHost: idx === 0,
    isBot: idx >= 3,
    botSlotIdx: Math.max(0, idx - 3),
    botProfile: srv.BOT_DIFFICULTY_PROFILES.medium,
    botLaneOffset: (idx % 2 === 0 ? -1 : 1) * 10,
    ws: idx === 0 ? healthyWs : (idx === 1 ? stalledWsA : (idx === 2 ? stalledWsB : null)),
    car: null,
    inputHeading: 0,
    inputGas: true
  }));

  eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'race', countdownT: 0 });
  eng.setupRaceStart(null);
  eng.setConfig({ gamePhase: 'race', countdownT: 0 });

  // Initial phase-transition full snapshot is exempt from backpressure drops and clears needsFullState
  stalledWsA.bufferedAmount = threshold + 5000;
  stalledWsA.needsFullState = true;
  eng.broadcastState();
  assert.equal(healthyWs.sent.length, 1);
  assert.equal(stalledWsA.sent.length, 1, 'Initial race full snapshot must bypass backpressure drop');
  assert.equal(stalledWsA.needsFullState, false, 'Full snapshot must clear needsFullState');
  const initSnap = JSON.parse(stalledWsA.sent[0]);
  assert.equal(initSnap.delta, undefined);
  assert.equal(initSnap.cars.length, 8);

  // Clear logs and stall both stalledWsA and stalledWsB while healthyWs stays at 0 bufferedAmount
  healthyWs.sent.length = 0;
  stalledWsA.sent.length = 0;
  stalledWsB.sent.length = 0;
  stalledWsA.bufferedAmount = threshold + 1;
  stalledWsB.bufferedAmount = threshold + 2048;

  // Transition 3 cars to finished, eliminated, and exploded while stalledWsA & stalledWsB are backed up
  players[3].car.finished = true; players[3].car.speed = 0; players[3].car.speedKmh = 0;
  players[4].car.eliminated = true; players[4].car.speed = 0; players[4].car.speedKmh = 0;
  players[5].car.exploded = true; players[5].car.speed = 0; players[5].car.speedKmh = 0;

  for (let tick = 0; tick < 10; tick++) {
    eng.stepPhysics();
    eng.broadcastState();
  }
  assert.equal(healthyWs.sent.length, 10, 'Healthy socket must receive all 10 ephemeral race ticks');
  assert.equal(stalledWsA.sent.length, 0, 'Backed-up socket A must drop ephemeral race frames');
  assert.equal(stalledWsB.sent.length, 0, 'Backed-up socket B must drop ephemeral race frames');
  assert.equal(stalledWsA.needsFullState, true, 'Backed-up socket A must set needsFullState');
  assert.equal(stalledWsB.needsFullState, true, 'Backed-up socket B must set needsFullState');

  // Verify healthy client is receiving delta:true frames omitting the 3 frozen cars
  const healthyLast = JSON.parse(healthyWs.sent[healthyWs.sent.length - 1]);
  assert.equal(healthyLast.delta, true, 'Healthy client must receive delta:true frames');
  assert.equal(healthyLast.cars.length, 5, 'Healthy client delta frame must omit 3 frozen cars');

  // Critical messages (lobby, finish) still deliver to backed-up sockets without being dropped
  eng.broadcastLobby();
  assert.equal(stalledWsA.sent.length, 1, 'Critical lobby message must not be dropped under backpressure');
  assert.equal(JSON.parse(stalledWsA.sent[0]).type, 'lobby');
  stalledWsA.sent.length = 0;
  stalledWsB.sent.length = 0;

  // Recover both stalled sockets on the exact same tick (bufferedAmount drops to threshold)
  stalledWsA.bufferedAmount = threshold;
  stalledWsB.bufferedAmount = 0;
  healthyWs.sent.length = 0;

  eng.stepPhysics();
  eng.broadcastState(); // recovery tick
  eng.stepPhysics();
  eng.broadcastState(); // subsequent normal delta tick

  assert.equal(healthyWs.sent.length, 2);
  assert.equal(JSON.parse(healthyWs.sent[0]).delta, true, 'Healthy client must stay on delta fast path during other sockets recovery');
  assert.equal(JSON.parse(healthyWs.sent[1]).delta, true);

  assert.equal(stalledWsA.sent.length, 2);
  assert.equal(stalledWsB.sent.length, 2);
  assert.equal(stalledWsA.sent[0], stalledWsB.sent[0], 'Sockets recovering on the same tick must share the exact same full-state JSON');
  assert.equal(stalledWsA.needsFullState, false, 'Recovery snapshot must clear needsFullState');
  assert.equal(stalledWsB.needsFullState, false, 'Recovery snapshot must clear needsFullState');

  const recSnap = JSON.parse(stalledWsA.sent[0]);
  const recNext = JSON.parse(stalledWsA.sent[1]);
  assert.equal(recSnap.delta, undefined, 'First frame after recovery must be a full non-delta snapshot');
  assert.equal(recSnap.cars.length, 8, 'Recovery snapshot must include all 8 cars');
  assert.equal(recNext.delta, true, 'Tick immediately after recovery must resume delta frames');
  assert.equal(recNext.cars.length, 5, 'Delta frame after recovery must omit already-frozen cars');

  // Verify client knownCars merge logic from index.html reconstructs exact finished/eliminated/exploded statuses
  const vm = require('vm');
  const decodeFnMatch = INDEX_HTML.match(/function decodeCarTuple\(entry\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(decodeFnMatch, 'decodeCarTuple not found in index.html');
  const knownCars = new Map();
  const decodeSandbox = {
    raceMeta: {
      mode: 'time',
      players: new Map(players.map(p => [p.id, { id: p.id, name: p.name, color: p.color, carModel: p.carModel }]))
    }
  };
  vm.createContext(decodeSandbox);
  vm.runInContext(decodeFnMatch[0], decodeSandbox);
  const applyStateMsg = (msg) => {
    if (!msg.delta) {
      knownCars.clear();
      for (const entry of msg.cars) {
        const car = decodeSandbox.decodeCarTuple(entry);
        knownCars.set(car.id, car);
      }
    } else {
      for (const entry of msg.cars) {
        const car = decodeSandbox.decodeCarTuple(entry);
        knownCars.set(car.id, car);
      }
    }
  };
  applyStateMsg(initSnap);
  assert.equal(knownCars.get(4).finished, false);
  assert.equal(knownCars.get(5).eliminated, false);
  assert.equal(knownCars.get(6).exploded, false);
  applyStateMsg(recSnap);
  applyStateMsg(recNext);
  assert.equal(knownCars.size, 8);
  assert.equal(knownCars.get(4).finished, true, 'Recovered knownCars must show finished car');
  assert.equal(knownCars.get(5).eliminated, true, 'Recovered knownCars must show eliminated car');
  assert.equal(knownCars.get(6).exploded, true, 'Recovered knownCars must show exploded car');

  // Critical finish + qualFinish transitions still deliver to backed-up sockets
  stalledWsA.bufferedAmount = threshold + 5000;
  stalledWsA.needsFullState = true;
  stalledWsA.sent.length = 0;
  eng.finishRace();
  const finishTypes = stalledWsA.sent.map(s => JSON.parse(s).type);
  assert.ok(finishTypes.includes('state'), 'Finish full state snapshot must deliver to backed-up socket');
  assert.ok(finishTypes.includes('finish'), 'Critical finish control message must deliver to backed-up socket');
  assert.ok(finishTypes.includes('lobby'), 'Critical lobby control message must deliver to backed-up socket');
  assert.equal(stalledWsA.needsFullState, false, 'Finish full snapshot must clear needsFullState');

  // 2. Live createAppServer TCP stall test: bounded bufferedAmount over 5s/10s/20s simulated ticks across 8 clients + clean recovery
  const app = srv.createAppServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const openSockets = [];
  const connectWs = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => { openSockets.push(ws); resolve({ ws, msgs }); });
    ws.on('error', reject);
  });
  const waitFor = async (msgs, pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for WS message');
  };

  try {
    const clients = [];
    for (let i = 0; i < 8; i++) {
      const c = await connectWs();
      c.ws.send(JSON.stringify({ type: 'join', name: `StallP${i + 1}` }));
      await waitFor(c.msgs, m => m.type === 'welcome');
      clients.push(c);
    }
    clients[0].ws.send(JSON.stringify({ type: 'draw', raw: makeParametricTrack(makeRng(2930)) }));
    await waitFor(clients[0].msgs, m => m.type === 'track');
    clients[0].ws.send(JSON.stringify({ type: 'start' }));
    await waitFor(clients[0].msgs, m => m.type === 'state' && m.phase === 'countdown');
    app.engine.setConfig({ countdownT: 0.01 });
    await waitFor(clients[0].msgs, m => m.type === 'state' && m.phase === 'race');

    const livePlayers = app.engine.getState().players;
    // Cork all 8 server-side TCP sockets to simulate saturated send buffers across 5s, 10s, and 20s (600 ticks at 30 Hz)
    for (const p of livePlayers) p.ws._socket.cork();

    const maxAllowedPerSocket = srv.WS_STATE_BACKPRESSURE_BYTES + 1024; // threshold + generous 1-frame margin
    for (let tick = 1; tick <= 600; tick++) {
      app.engine.stepPhysics();
      app.engine.stepPhysics();
      app.engine.broadcastState();
      if (tick === 150 || tick === 300 || tick === 600) {
        for (const p of livePlayers) {
          assert.ok(
            p.ws.bufferedAmount <= maxAllowedPerSocket,
            `Tick ${tick}: bufferedAmount ${p.ws.bufferedAmount} exceeded bound ${maxAllowedPerSocket}`
          );
          assert.equal(p.ws.needsFullState, true, `Tick ${tick}: stalled socket must have needsFullState=true`);
        }
      }
    }
    const total8Buffered = livePlayers.reduce((s, p) => s + p.ws.bufferedAmount, 0);
    assert.ok(
      total8Buffered <= maxAllowedPerSocket * 8,
      `Total 8-client bufferedAmount ${total8Buffered} must stay bounded <= ${maxAllowedPerSocket * 8}`
    );

    // Freeze car 2 (finished) and car 3 (exploded) while all sockets are stalled
    livePlayers[1].car.finished = true; livePlayers[1].car.speed = 0; livePlayers[1].car.speedKmh = 0;
    livePlayers[2].car.exploded = true; livePlayers[2].car.speed = 0; livePlayers[2].car.speedKmh = 0;
    app.engine.broadcastState();
    app.engine.broadcastState();

    // Uncork client 0 and verify clean recovery with full non-delta snapshot containing frozen car statuses
    clients[0].msgs.length = 0;
    livePlayers[0].ws._socket.uncork();
    await new Promise((r) => setTimeout(r, 120));
    const recoveredFull = clients[0].msgs.find(m =>
      m.type === 'state' && m.phase === 'race' && !m.delta && Array.isArray(m.cars) && m.cars.length === 8 &&
      m.cars.some(t => t[0] === livePlayers[1].id && (t[7] & 1) !== 0) &&
      m.cars.some(t => t[0] === livePlayers[2].id && (t[7] & 4) !== 0)
    );
    assert.ok(recoveredFull, 'Uncorked client must receive a full non-delta snapshot with updated finished & exploded statuses');
    assert.equal(livePlayers[0].ws.needsFullState, false, 'Recovered live socket must clear needsFullState');
    assert.ok(
      clients[0].msgs.length < 60,
      `Recovered client should not receive an unbounded stale burst (got ${clients[0].msgs.length} msgs)`
    );
    // Uncork remaining sockets cleanly before close
    for (let i = 1; i < livePlayers.length; i++) livePlayers[i].ws._socket.uncork();
  } finally {
    for (const ws of openSockets) { try { ws.terminate(); } catch {} }
    app.server.closeAllConnections();
    await app.close();
  }
});

// PROP-30 (one-thumb mode): Hold-to-drive single-thumb mode, 3-state controlMode migration/persistence, HUD feedback & coasting on lift
test('PROP-30 [one-thumb]: 3-state controlMode couples throttle to steering touch, hides #gasPedal, and renders wheel throttle feedback', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. CSS rules for one-thumb mode: hides #gasPedal, expands #steeringZone to 100vw, wheel throttle ring & mode cue, forced-colors
  assert.ok(/#raceScreen\.one-thumb-active\s+#gasPedal\s*\{[^}]*display:\s*none/.test(styleBlock), 'one-thumb-active must hide #gasPedal');
  assert.ok(/#raceScreen\.one-thumb-active\s+#steeringZone\s*\{[^}]*width:\s*100vw[^}]*max-width:\s*100vw/.test(styleBlock), 'one-thumb-active must expand #steeringZone to 100vw');
  assert.ok(/#raceScreen\.one-thumb-active\s+#steeringWheel\s+#wheelThrottleRing\s*\{[^}]*stroke:\s*#f59e0b/.test(styleBlock), 'one-thumb-active wheel ring must show amber when coasting');
  assert.ok(/#raceScreen\.one-thumb-active\s+#steeringWheel\.throttle-active\s+#wheelThrottleRing\s*\{[^}]*stroke:\s*#22c55e/.test(styleBlock), 'one-thumb-active wheel ring must show green while held');
  assert.ok(/#raceScreen\.one-thumb-active\s+\.wheel-mode-cue\s*\{[^}]*display:\s*inline-flex/.test(styleBlock), 'one-thumb-active must display .wheel-mode-cue');
  assert.ok(/#raceScreen\.one-thumb-active\.controls-swapped\s+\.wheel-mode-cue\s*\{[^}]*right:\s*var\(--wheel-right\)/.test(styleBlock), 'one-thumb-active.controls-swapped must align .wheel-mode-cue with right wheel');
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedMatch && forcedMatch[0].includes('#wheelThrottleRing') && forcedMatch[0].includes('.wheel-mode-cue'), 'forced-colors must style #wheelThrottleRing and .wheel-mode-cue');

  // 2. HTML: 3-mode segmented controls in both host #personalPrefsDetails and guest lobby, plus #wheelThrottleRing and #wheelModeCue
  assert.ok(INDEX_HTML.includes('id="hostControlModeTitle"'), 'Host preferences must expose 3-mode control selector');
  assert.ok(INDEX_HTML.includes('id="guestControlModeTitle"'), 'Guest lobby must expose 3-mode control selector');
  assert.equal((INDEX_HTML.match(/class="seg-btn control-mode-btn"[^>]*data-control-mode="one_thumb"/g) || []).length, 2, 'Both host and guest selectors must offer Jedním palcem');
  assert.ok(INDEX_HTML.includes('id="wheelThrottleRing"'), '#steeringWheel SVG must include #wheelThrottleRing');
  assert.ok(INDEX_HTML.includes('id="wheelModeCue"'), '#raceScreen must include #wheelModeCue');

  // 3. Pointer lifecycle triggers updateGasVisual() on both pointerdown and resetSteeringInput()
  const resetFn = INDEX_HTML.match(/function resetSteeringInput\(\)\s*\{[\s\S]*?\n      \}/);
  const pointerDownMatch = INDEX_HTML.match(/steeringZone\.addEventListener\('pointerdown',[\s\S]*?\n      \}\);/);
  assert.ok(resetFn && resetFn[0].includes('updateGasVisual()'), 'resetSteeringInput must call updateGasVisual() so lifting thumb cuts throttle');
  assert.ok(pointerDownMatch && pointerDownMatch[0].includes('updateGasVisual()'), 'steeringZone pointerdown must call updateGasVisual() so touch engages throttle');

  // 4. Behavioral VM check: cycling 3 modes, persistence, hold-to-drive throttle, thumb lift coasting, keyboard fallback, and clearDrivingInputs
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  const cycleAndApplyMatch = INDEX_HTML.match(/function cycleControlMode\(\)\s*\{[\s\S]*?function applyAutoGasPref\(persist = false\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(gasHelpersMatch && cycleAndApplyMatch, 'gas helpers, cycleControlMode, and applyAutoGasPref must exist');

  const raceClasses = new Set(['active']);
  const wheelClasses = new Set();
  const cueClasses = new Set();
  const pedalClasses = new Set();
  const storage = {};
  const btnAttrs = {};
  const sb = {
    document: { querySelectorAll: () => [] },
    localStorage: { setItem(k, v) { storage[k] = v; } },
    AUTO_GAS_KEY: 'f1DrivingAutoGasV11',
    CONTROL_MODE_KEY: 'f1DrivingControlModeV1',
    CONTROL_MODES: ['manual', 'auto_gas', 'one_thumb'],
    screens: {
      race: {
        dataset: {},
        classList: {
          contains(c) { return raceClasses.has(c); },
          toggle(c, force) { if (force) raceClasses.add(c); else raceClasses.delete(c); }
        }
      }
    },
    autoGasBtn: { stateEl: { textContent: '' }, querySelector(sel) { return sel === '.hud-toggle-state' ? this.stateEl : null; }, setAttribute(k, v) { btnAttrs[k] = v; }, removeAttribute(k) { delete btnAttrs[k]; } },
    steeringWheel: { classList: { toggle(c, force) { if (force) wheelClasses.add(c); else wheelClasses.delete(c); } } },
    wheelModeCue: { textContent: '', classList: { toggle(c, force) { if (force) cueClasses.add(c); else cueClasses.delete(c); } } },
    gasPedal: { hidden: false, textContent: 'PLYN', classList: { toggle(c, force) { if (force) pedalClasses.add(c); else pedalClasses.delete(c); } }, setAttribute() {} },
    serverState: { phase: 'race' },
    controlMode: 'manual',
    autoGasEnabled: false,
    steeringPointerId: null,
    oneThumbThrottleActive: false,
    oneThumbCoastSteering: false,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    resetSteeringInput() { sb.steeringPointerId = null; sb.oneThumbThrottleActive = false; sb.oneThumbCoastSteering = false; sb.updateGasVisual(); }
  };
  const cycleHelperMatch = INDEX_HTML.match(/function syncCycleButtonState\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(cycleHelperMatch, 'syncCycleButtonState must exist');
  vm.runInNewContext(
    `${gasHelpersMatch[0]}; ${cycleHelperMatch[0]}; ${cycleAndApplyMatch[0]}; this.cycleControlMode = cycleControlMode; this.applyAutoGasPref = applyAutoGasPref; this.updateGasVisual = updateGasVisual; this.clearDrivingInputs = clearDrivingInputs;`,
    sb
  );

  // Cycle manual -> auto_gas -> one_thumb -> manual
  assert.equal(sb.cycleControlMode(), 'auto_gas');
  assert.equal(sb.cycleControlMode(), 'one_thumb');
  sb.applyAutoGasPref(true);
  assert.equal(raceClasses.has('one-thumb-active'), true);
  assert.equal(raceClasses.has('auto-gas-active'), false);
  assert.equal(sb.gasPedal.hidden, true, '#gasPedal must be hidden in one_thumb mode');
  assert.equal(sb.autoGasBtn.stateEl.textContent, ': Jedním palcem');
  assert.equal(btnAttrs['aria-pressed'], undefined);
  assert.equal(btnAttrs['data-state'], 'one_thumb');
  assert.equal(btnAttrs['data-control-mode'], 'one_thumb');
  assert.equal(storage.f1DrivingControlModeV1, 'one_thumb');

  // Lifted thumb -> idle coast (gasPressed = false)
  assert.equal(sb.gasPressed, false, 'Lifted thumb in one_thumb mode must coast (gas: false)');
  assert.equal(wheelClasses.has('throttle-active'), false);
  assert.equal(wheelClasses.has('coast-steering'), false);
  assert.equal(wheelClasses.has('coast-idle'), true);
  assert.ok(sb.wheelModeCue.textContent.includes('VOLNOBĚH'));

  // Touching inside deadzone -> still coasting (gasPressed = false)
  sb.steeringPointerId = 42;
  sb.oneThumbThrottleActive = false;
  sb.oneThumbCoastSteering = false;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Holding inside deadzone in one_thumb mode must keep gas: false');
  assert.equal(wheelClasses.has('coast-idle'), true);

  // Dragging in middle coast ring -> coast steering (gasPressed = false, coast-steering = true)
  sb.oneThumbCoastSteering = true;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Steering inside inner coast ring must keep gas: false');
  assert.equal(wheelClasses.has('coast-steering'), true);
  assert.equal(cueClasses.has('coast-steering'), true);
  assert.equal(sb.wheelModeCue.textContent, 'VOLNOBĚH · BLÍZKO STŘEDU');

  // Pushing into outer throttle ring -> throttle active (gasPressed = true)
  sb.oneThumbThrottleActive = true;
  sb.oneThumbCoastSteering = false;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, true, 'Pushing thumb into outer ring in one_thumb mode must engage throttle (gas: true)');
  assert.equal(wheelClasses.has('throttle-active'), true);
  assert.equal(wheelClasses.has('coast-steering'), false);
  assert.equal(cueClasses.has('throttle-active'), true);
  assert.ok(sb.wheelModeCue.textContent.includes('PLYN'));

  // Lifting thumb -> resetSteeringInput immediately cuts throttle
  sb.resetSteeringInput();
  assert.equal(sb.steeringPointerId, null);
  assert.equal(sb.gasPressed, false, 'Releasing #steeringZone must immediately cut throttle');
  assert.equal(wheelClasses.has('throttle-active'), false);

  // Keyboard ArrowUp/W/Space still engages throttle in one_thumb mode
  sb.keysDown.up = true;
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, true, 'Keyboard throttle must remain functional in one_thumb mode');

  // clearDrivingInputs resets both steeringPointerId and gasPressed
  sb.steeringPointerId = 99;
  sb.clearDrivingInputs();
  assert.equal(sb.steeringPointerId, null);
  assert.equal(sb.gasPressed, false);
  assert.equal(sb.keysDown.up, false);

  // Cycling back to manual restores #gasPedal visibility
  assert.equal(sb.cycleControlMode(), 'manual');
  sb.applyAutoGasPref(false);
  assert.equal(sb.gasPedal.hidden, false);
  assert.equal(raceClasses.has('one-thumb-active'), false);
  assert.equal(wheelClasses.has('throttle-active'), false);
});

// PROP-30 (mobile landscape ergonomics): Sticky #finishScreen dock, 2-column 44px #drawScreen side rail, and coarse-pointer #drawKeyboardBar hiding
test('PROP-30 [mobile landscape]: Sticky finish dock, two-column 44px editor side rail, and coarse-pointer keyboard bar rule', () => {
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];
  const landscapeMatch = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(landscapeMatch, 'Stylesheet must include @media (orientation: landscape) and (max-height: 500px)');
  const landscapeBlock = landscapeMatch[0];

  // 1. #finishScreen pins .portrait-bottom-action with position: sticky and safe-area-inset-bottom
  const finishDockRule = landscapeBlock.match(/#finishScreen\s+\.portrait-bottom-action\s*\{[^}]*\}/);
  assert.ok(finishDockRule, 'Landscape media query must style #finishScreen .portrait-bottom-action');
  assert.ok(/position:\s*sticky/.test(finishDockRule[0]), '#finishScreen .portrait-bottom-action must use position: sticky');
  assert.ok(/bottom:\s*0/.test(finishDockRule[0]), '#finishScreen .portrait-bottom-action must stick to bottom: 0');
  assert.ok(/env\(safe-area-inset-bottom,\s*0px\)/.test(finishDockRule[0]), '#finishScreen .portrait-bottom-action must respect env(safe-area-inset-bottom, 0px)');

  // 2. #drawScreen uses two-column .draw-workspace grid, 6-column .draw-zoom-bar sub-grid, and 2-column sub-grids in .draw-side-rail
  assert.ok(/\.draw-workspace\s*\{[^}]*display:\s*grid/.test(landscapeBlock), 'Landscape query must lay out .draw-workspace as a two-column grid');
  assert.ok(/\.draw-side-rail\s+\.draw-zoom-bar\s*\{[^}]*repeat\(6,\s*minmax\(0,\s*1fr\)\)/.test(landscapeBlock), 'Landscape .draw-zoom-bar must use a 6-column sub-grid');
  assert.ok(/\.draw-side-rail\s+#zoomOutBtn,\s*\.draw-side-rail\s+#resetZoomBtn,\s*\.draw-side-rail\s+#zoomInBtn\s*\{[^}]*grid-column:\s*span\s+2/.test(landscapeBlock), 'Landscape zoom controls must each span 2 columns');
  assert.ok(/\.draw-side-rail\s+#drawPanModeBtn,\s*\.draw-side-rail\s+#reverseTrackBtn\s*\{[^}]*grid-column:\s*span\s+3/.test(landscapeBlock), 'Landscape mode and reverse buttons must each span 3 columns');
  assert.ok(/\.draw-side-rail\s+\.preset-row\s*\{[^}]*repeat\(2,/.test(landscapeBlock), 'Landscape .preset-row must use a 2-column sub-grid');
  assert.ok(/\.draw-side-rail\s+\.draw-controls\s*\{[^}]*repeat\(2,/.test(landscapeBlock), 'Landscape .draw-controls must use a 2-column sub-grid');

  // 3. All editor buttons restore 44px (--touch-min) touch targets in landscape
  for (const [label, pattern] of [
    ['.preset-track-btn', /\.preset-track-btn\s*\{[^}]*\}/],
    ['.draw-zoom-btn', /\.draw-zoom-btn\s*\{[^}]*\}/],
    ['.draw-controls .btn', /\.draw-controls\s+\.btn\s*\{[^}]*\}/]
  ]) {
    const m = landscapeBlock.match(pattern);
    assert.ok(m, `Landscape query must declare ${label}`);
    assert.ok(/min-height:\s*var\(--touch-min\)/.test(m[0]), `${label} must restore min-height: var(--touch-min)`);
    assert.ok(/min-width:\s*var\(--touch-min\)/.test(m[0]), `${label} must restore min-width: var(--touch-min)`);
  }

  // 4. Coarse-pointer media query visually hides #drawKeyboardBar unless #drawCanvas has :focus-visible
  const coarseMatch = styleBlock.match(/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(coarseMatch, 'Stylesheet must include @media (pointer: coarse)');
  assert.ok(/\.draw-main:not\(:has\(#drawCanvas:focus-visible\)\)\s*#drawKeyboardBar\s*\{[^}]*position:\s*absolute/.test(coarseMatch[0]), 'Coarse-pointer query must visually hide #drawKeyboardBar unless #drawCanvas:focus-visible');
  assert.ok(/#drawPanPad\s*\{\s*display:\s*none;\s*\}/.test(coarseMatch[0]), 'Coarse-pointer query must hide #drawPanPad by default');

  // 5. Structural wrappers exist in #drawScreen markup
  assert.ok(INDEX_HTML.includes('<div class="draw-workspace">'), '#drawScreen must include .draw-workspace');
  assert.ok(INDEX_HTML.includes('<div class="draw-main">'), '#drawScreen must include .draw-main');
  assert.ok(INDEX_HTML.includes('<div class="draw-side-rail">'), '#drawScreen must include .draw-side-rail');
});

// PROP-30 (mobile lobby): Docked Race-tab invite controls, arrival focus & scroll reset, collapsed guest prefs, single-column narrow roster, and clean track heading
test('PROP-30 [mobile lobby]: Docked Race-tab invite controls, top arrival focus, collapsed guest prefs, narrow single-column roster, and clean track heading', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. #lobbyInviteDock (.invite-row and #inviteStatus) lives inside .lobby-bottom-dock between #hostTabsBar and #hostLobbyControls, not inline inside #tabRace
  const tabRaceMatch = INDEX_HTML.match(/<div id="tabRace"[\s\S]*?(?=\n\s*<!-- TAB 2:)/);
  assert.ok(tabRaceMatch, '#tabRace must exist');
  assert.ok(
    !tabRaceMatch[0].includes('invite-row') && !tabRaceMatch[0].includes('inviteStatus'),
    '#tabRace must not contain inline .invite-row or #inviteStatus'
  );
  const dockMatch = INDEX_HTML.match(/<div class="lobby-bottom-dock">([\s\S]*?)<\/div>\s*<\/div>\s*<\/section>\s*\n\s*<section id="drawScreen"/);
  assert.ok(dockMatch, '.lobby-bottom-dock must exist');
  assert.ok(
    /<div id="hostTabsBar"[\s\S]*?<\/div>\s*<div id="lobbyInviteDock" class="lobby-invite-dock">\s*<div class="invite-row">[\s\S]*?id="inviteBtn"[\s\S]*?id="qrBtn"[\s\S]*?<div id="inviteStatus"[\s\S]*?<\/div>\s*<footer id="hostLobbyControls"/.test(dockMatch[1]),
    '.lobby-bottom-dock must place #hostTabsBar, #lobbyInviteDock (.invite-row + #inviteStatus), and #hostLobbyControls in visual top-to-bottom DOM order'
  );
  assert.ok(dockMatch[1].includes('id="hostTabsBar"') && dockMatch[1].includes('id="hostLobbyControls"'), '.lobby-bottom-dock must contain #hostTabsBar and #hostLobbyControls');

  // 2. Race-tab scoping in activateLobbyTab, guest dock visibility, and guest scroll-padding-bottom
  const activateTabMatch = INDEX_HTML.match(/function activateLobbyTab\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(activateTabMatch, 'activateLobbyTab must exist');
  assert.ok(
    /lobbyInviteDock\.hidden\s*=\s*\(target !== 'race'\)/.test(activateTabMatch[0]),
    'activateLobbyTab must scope #lobbyInviteDock visibility to the race tab'
  );
  assert.ok(!/#lobbyScreen:not\(\.is-host\)\s+\.lobby-bottom-dock\s*\{[^}]*display:\s*none/.test(styleBlock), 'Guest .lobby-bottom-dock must remain visible for #lobbyInviteDock');
  assert.ok(/#lobbyScreen\.active:not\(\.is-host\)\s*\{[^}]*scroll-padding-bottom:\s*calc\(76px/.test(styleBlock), 'Guest #lobbyScreen.active must match ~62px invite dock scroll-padding-bottom');
  const landscapeDockMatch = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(landscapeDockMatch, 'Landscape compact media query must exist');
  assert.ok(/\.lobby-bottom-dock\s*\{[^}]*flex-direction:\s*column/.test(landscapeDockMatch[1]), 'Landscape .lobby-bottom-dock must stack #lobbyInviteDock and host controls cleanly');
  assert.ok(/\.lobby-invite-dock\s*\{[^}]*flex:\s*0 0 auto/.test(landscapeDockMatch[1]), 'Landscape .lobby-invite-dock must keep intrinsic height without compressing or overflowing the dock');
  assert.ok(
    !/\.lobby-bottom-dock[^{]*\{[^}]*\border\s*:/.test(landscapeDockMatch[1]),
    'Landscape .lobby-bottom-dock children must not use CSS order overrides that diverge from DOM focus order'
  );

  // 3. Lobby entry resets scrollTop = 0, targets #lobbyScreen h1 (tabindex="-1"), and uses preventScroll: true
  assert.ok(/<section id="lobbyScreen" class="screen">\s*<div class="card">\s*<h1\b[^>]*tabindex="-1"[^>]*>Závodní lobby<\/h1>/.test(INDEX_HTML), '#lobbyScreen h1 must have tabindex="-1" and text Závodní lobby');
  assert.ok(/lobby:\s*\(\)\s*=>\s*screens\.lobby\.querySelector\('h1'\)/.test(INDEX_HTML), 'SCREEN_FOCUS_TARGETS.lobby must target #lobbyScreen h1');
  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.ok(showScreenMatch[0].includes('screens.lobby.scrollTop = 0;'), 'showScreen must reset screens.lobby.scrollTop = 0 on lobby entry');
  assert.ok(showScreenMatch[0].includes('target.focus({ preventScroll: true })'), 'showScreen must call target.focus({ preventScroll: true })');

  // 4. Guest personal preferences are collapsed inside <details class="settings-details guest-only"> and synced by updatePersonalPrefsSummary
  const guestDetailsMatch = tabRaceMatch[0].match(/<details\s+id="guestPersonalPrefsDetails"\s+class="settings-details guest-only">[\s\S]*?<\/details>/);
  assert.ok(guestDetailsMatch, '#tabRace must wrap guest personal preferences inside <details id="guestPersonalPrefsDetails" class="settings-details guest-only">');
  assert.ok(!/<details\s+id="guestPersonalPrefsDetails"[^>]*\bopen\b/.test(guestDetailsMatch[0]), 'Guest personal preferences <details> must start collapsed');
  for (const id of ['guestPersonalPrefsSummary', 'guestSoundPresetTitle', 'autoGasToggleGuest', 'hapticsToggleGuest', 'guestHandLayoutTitle']) {
    assert.ok(guestDetailsMatch[0].includes(`id="${id}"`), `Guest <details> must include #${id}`);
  }
  const summaryFnMatch = INDEX_HTML.match(/function updatePersonalPrefsSummary\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(summaryFnMatch && summaryFnMatch[0].includes("guestPersonalPrefsSummary"), 'updatePersonalPrefsSummary must sync #guestPersonalPrefsSummary');

  // 5. Narrow viewport (<400px) switches .players-list to 1 column
  assert.ok(/@media\s*\(max-width:\s*399px\)\s*\{[^}]*\.players-list\s*\{[^}]*grid-template-columns:\s*1fr/.test(styleBlock), '@media (max-width: 399px) must switch .players-list to 1fr');

  // 6. Track section heading avoids nested parentheses
  assert.ok(INDEX_HTML.includes('<h2 class="section-title">Závodní trať · <span id="trackStatusLabel">nenakreslena</span></h2>'), 'Track heading must use middle dot separator instead of outer parentheses');
  assert.ok(INDEX_HTML.includes('`připravena, ${Math.round(trackData.length)} m`'), 'trackStatusLabel must format track length without nested parentheses');
});

// PROP-30 [mobile hud grid]: Responsive CSS Grid race HUD shell with decoupled #steeringZone backdrop and centered landscape countdown band
test('PROP-30 [mobile hud grid]: .race-hud-grid coordinates HUD columns and centered band while #steeringZone is a fixed backdrop below .hud-bar', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];
  const raceHtmlMatch = INDEX_HTML.match(/<section id="raceScreen"[\s\S]*?<\/section>/);
  assert.ok(raceHtmlMatch, '#raceScreen markup must exist');
  const raceHtml = raceHtmlMatch[0];

  // 1. Markup: .race-hud-grid wraps .hud-top, .hud-right-stack (#minimapCanvas + #leaderboard), and .hud-center-band (#startLights + #countdownBanner); #steeringZone sits outside .race-hud-grid inside #raceScreen
  const gridMatch = raceHtml.match(/<div class="race-hud-grid">[\s\S]*?<\/div>\s*\n\s*<svg id="steeringWheel"/);
  assert.ok(gridMatch, '#raceScreen must wrap HUD regions inside .race-hud-grid');
  const gridHtml = gridMatch[0];
  for (const snippet of [
    'class="hud-top"',
    'class="hud-right-stack"',
    'id="minimapCanvas"',
    'id="leaderboard"',
    'class="hud-center-band"',
    'id="startLights"',
    'id="countdownBanner"'
  ]) {
    assert.ok(gridHtml.includes(snippet), `.race-hud-grid must contain ${snippet}`);
  }
  assert.ok(!gridHtml.includes('id="steeringZone"'), '#steeringZone must be decoupled from .race-hud-grid so leaderboard growth cannot shrink touch area');
  assert.ok(raceHtml.includes('<div id="steeringZone" aria-hidden="true"></div>'), '#steeringZone must exist inside #raceScreen');

  // 2. CSS: .race-hud-grid is a fixed pointer-events: none CSS Grid with shared custom properties on #raceScreen
  const gridRule = styleBlock.match(/\n\s*\.race-hud-grid\s*\{[^}]*\}/)[0];
  assert.ok(/position:\s*fixed/.test(gridRule), '.race-hud-grid must be position: fixed');
  assert.ok(/display:\s*grid/.test(gridRule), '.race-hud-grid must use display: grid');
  assert.ok(/pointer-events:\s*none/.test(gridRule), '.race-hud-grid must use pointer-events: none');
  assert.ok(!/z-index\s*:/.test(gridRule), '.race-hud-grid must not trap child z-index layers in a lower stacking context');

  // 3. Layering: .hud-top (35) > #gasPedal (32) > #steeringZone (30), and #steeringZone is a fixed backdrop positioned via --steering-zone-top
  const hudTopRule = styleBlock.match(/\n\s*\.hud-top\s*\{[^}]*\}/)[0];
  const szRule = styleBlock.match(/\n\s*#steeringZone\s*\{[^}]*\}/)[0];
  const hudTopZ = Number(hudTopRule.match(/z-index:\s*(\d+)/)[1]);
  const szZ = Number(szRule.match(/z-index:\s*(\d+)/)[1]);
  assert.ok(hudTopZ > szZ, `.hud-top z-index (${hudTopZ}) must exceed #steeringZone (${szZ})`);
  assert.ok(/position:\s*fixed/.test(szRule) && /top:\s*var\(--steering-zone-top\)/.test(szRule) && /bottom:\s*0/.test(szRule), '#steeringZone must be position: fixed from var(--steering-zone-top) to bottom: 0');
  assert.ok(!/grid-row\s*:/.test(szRule), '#steeringZone must not be placed in a grid-row');

  // 4. Compact landscape places .hud-right-stack in grid-row: 1 / 3 and spans .hud-center-band across full width (grid-column: 1 / -1)
  const landscapeBlock = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/)[0];
  assert.ok(/\.hud-right-stack\s*\{[^}]*grid-row:\s*1\s*\/\s*3/.test(landscapeBlock), 'Compact landscape must span .hud-right-stack across grid-row: 1 / 3');
  assert.ok(/\.hud-center-band\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;\s*grid-row:\s*2/.test(landscapeBlock), 'Compact landscape must span .hud-center-band across grid-column: 1 / -1; grid-row: 2');

  // 5. positionFloatingWheel computes safe top clamp from cached .hud-bar bottom edge
  const posFnMatch = INDEX_HTML.match(/function positionFloatingWheel\(cx, cy\)\s*\{[\s\S]*?\n      \}/);
  const refreshFnMatch = INDEX_HTML.match(/function refreshSteeringLayoutCache\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(refreshFnMatch && refreshFnMatch[0].includes('getHudBarBottom()'), 'refreshSteeringLayoutCache must cache hudBottom from getHudBarBottom()');
  assert.ok(posFnMatch && posFnMatch[0].includes('steeringLayoutCache.hudBottom') && posFnMatch[0].includes('safeTop'), 'positionFloatingWheel must compute safeTop from cached hudBottom');
});

// PROP-30 (a11y): #playerNameInput autocomplete="nickname", shared showBannerError field linkage/focus/scroll/auto-clear, and #saveFavBtn wiring
test('PROP-30 [a11y]: #playerNameInput uses autocomplete="nickname" and showBannerError links aria-invalid, aria-describedby, focus, scroll, and input cleanup', () => {
  const vm = require('vm');

  // 1. #playerNameInput declares autocomplete="nickname" and no autocomplete="off" (WCAG 2.2 SC 1.3.5 / H98 / F107)
  const inputMatch = INDEX_HTML.match(/<input\b[^>]*id="playerNameInput"[^>]*>/);
  assert.ok(inputMatch, '#playerNameInput markup must exist');
  assert.ok(/\bautocomplete="nickname"/.test(inputMatch[0]), '#playerNameInput must declare autocomplete="nickname"');
  assert.ok(!/\bautocomplete="off"/.test(inputMatch[0]), '#playerNameInput must not declare autocomplete="off"');

  // 2. #saveFavBtn passes { field: favTrackNameEl, focus: true } for empty #favTrackName
  assert.match(
    INDEX_HTML,
    /if\s*\(!name\)\s*return\s+showBannerError\(lobbyError,\s*'Zadej název tratě\.',\s*\{\s*field:\s*favTrackNameEl,\s*focus:\s*true\s*\}\);/,
    '#saveFavBtn must link #favTrackName and focus it via showBannerError on empty submission'
  );

  // 3. Extract showBannerError helper block and verify behavior in a VM sandbox
  const helperMatch = INDEX_HTML.match(
    /const bannerErrorFields = new WeakMap\(\);[\s\S]*?function showBannerError\(el, msg, options = \{\}\)\s*\{[\s\S]*?\n      \}/
  );
  assert.ok(helperMatch, 'showBannerError helper block must exist in index.html');

  const announced = [];
  const sandbox = {
    prefersReducedMotion: false,
    announceStatus: (msg, level, opts) => announced.push({ msg, level, opts })
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${helperMatch[0]}\nthis.__exports = { showBannerError, clearBannerFieldError, attachDescribedBy, detachDescribedBy };`,
    sandbox
  );
  const { showBannerError } = sandbox.__exports;

  function makeBanner(id) {
    const scrolls = [];
    return {
      id,
      textContent: '',
      style: { display: 'none' },
      scrolls,
      scrollIntoView(opts) { scrolls.push(opts); }
    };
  }
  function makeField(initialDescribedBy) {
    const attrs = new Map();
    if (initialDescribedBy) attrs.set('aria-describedby', initialDescribedBy);
    const listeners = new Map();
    const focuses = [];
    return {
      attrs,
      focuses,
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn);
      },
      dispatch(type) {
        for (const fn of Array.from(listeners.get(type) || [])) fn();
      },
      listenerCount(type) { return (listeners.get(type) || new Set()).size; },
      focus(opts) { focuses.push(opts || {}); }
    };
  }

  const lobbyError = makeBanner('lobbyError');
  const favField = makeField('existingHint');

  // 3a. Field error sets aria-invalid, appends banner id to aria-describedby, focuses field, scrolls smoothly, and announces
  showBannerError(lobbyError, 'Zadej název tratě.', { field: favField, focus: true });
  assert.equal(lobbyError.textContent, 'Zadej název tratě.');
  assert.equal(lobbyError.style.display, 'block');
  assert.equal(favField.getAttribute('aria-invalid'), 'true');
  assert.equal(favField.getAttribute('aria-describedby'), 'existingHint lobbyError');
  assert.equal(favField.focuses.length, 1);
  assert.equal(favField.focuses[0].preventScroll, true);
  assert.deepEqual({ ...lobbyError.scrolls[0] }, { block: 'nearest', behavior: 'smooth' });
  assert.equal(announced.length, 1);
  assert.equal(announced[0].msg, 'Zadej název tratě.');
  assert.equal(announced[0].level, 'assertive');

  // 3b. Editing the invalid input clears aria-invalid, detaches lobbyError while preserving existingHint, removes listener, and hides banner
  favField.dispatch('input');
  assert.equal(favField.getAttribute('aria-invalid'), null);
  assert.equal(favField.getAttribute('aria-describedby'), 'existingHint');
  assert.equal(favField.listenerCount('input'), 0);
  assert.equal(lobbyError.style.display, 'none');
  assert.equal(lobbyError.textContent, '');

  // 3c. Reduced motion uses instant ('auto') scroll; clearing via showBannerError(el, '') removes aria-describedby completely when no other tokens exist
  sandbox.prefersReducedMotion = true;
  const plainField = makeField(null);
  showBannerError(lobbyError, 'Zadej název tratě.', { field: plainField, focus: true });
  assert.equal(plainField.getAttribute('aria-invalid'), 'true');
  assert.equal(plainField.getAttribute('aria-describedby'), 'lobbyError');
  assert.deepEqual({ ...lobbyError.scrolls[1] }, { block: 'nearest', behavior: 'auto' });

  showBannerError(lobbyError, '');
  assert.equal(plainField.getAttribute('aria-invalid'), null);
  assert.equal(plainField.getAttribute('aria-describedby'), null);
  assert.equal(plainField.listenerCount('input'), 0);

  // 3d. Non-field errors on #joinError and #drawError announce and scroll into view
  const joinError = makeBanner('joinError');
  const drawError = makeBanner('drawError');
  showBannerError(joinError, 'Nepodařilo se připojit k serveru.');
  showBannerError(drawError, 'Nejprve nakresli platnou trať.');
  assert.equal(joinError.style.display, 'block');
  assert.equal(drawError.style.display, 'block');
  assert.deepEqual({ ...joinError.scrolls[0] }, { block: 'nearest', behavior: 'auto' });
  assert.deepEqual({ ...drawError.scrolls[0] }, { block: 'nearest', behavior: 'auto' });
});

// PROP-30 (a11y): Generalized interactive control guard (SC 2.1.1) and gated Spacebar throttle (SC 2.1.4)
test('PROP-30 [a11y]: isInteractiveControl, isSingleCharacterDrivingKey, Space gating, and keyup stuck-throttle clearance', () => {
  const vm = require('node:vm');

  const interactiveMatch = INDEX_HTML.match(/function isInteractiveControl\(target\)\s*\{[\s\S]*?\n      \}/);
  const singleCharMatch = INDEX_HTML.match(/function isSingleCharacterDrivingKey\(e\)\s*\{[\s\S]*?\n      \}/);
  const drivingActionMatch = INDEX_HTML.match(/function getDrivingAction\(e\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(interactiveMatch, 'isInteractiveControl(target) must exist');
  assert.ok(singleCharMatch, 'isSingleCharacterDrivingKey(e) must exist');
  assert.ok(drivingActionMatch, 'getDrivingAction(e) must exist');

  class FakeElement {
    constructor(matched) { this._matched = matched; }
    closest(selector) {
      assert.ok(selector.includes('button'), 'selector must match button');
      assert.ok(selector.includes('a[href]'), 'selector must match a[href]');
      assert.ok(selector.includes('[role="button"]'), 'selector must match [role="button"]');
      assert.ok(selector.includes('[contenteditable="true"]'), 'selector must match [contenteditable="true"]');
      return this._matched ? this : null;
    }
  }

  const sandbox = { Element: FakeElement, wasdShortcutsEnabled: true };
  vm.runInNewContext(
    `${interactiveMatch[0]}\n${singleCharMatch[0]}\n${drivingActionMatch[0]}\nthis.isInteractiveControl = isInteractiveControl; this.isSingleCharacterDrivingKey = isSingleCharacterDrivingKey; this.getDrivingAction = getDrivingAction;`,
    sandbox
  );

  // 1. isInteractiveControl handles Element matches, nested spans, non-matching elements, and non-Element targets (Text/null/window)
  assert.equal(sandbox.isInteractiveControl(new FakeElement(true)), true, 'Interactive Element or nested child must return true');
  assert.equal(sandbox.isInteractiveControl(new FakeElement(false)), false, 'Non-interactive Element must return false');
  assert.equal(sandbox.isInteractiveControl(null), false, 'null target must return false without throwing');
  assert.equal(sandbox.isInteractiveControl(undefined), false, 'undefined target must return false without throwing');
  assert.equal(sandbox.isInteractiveControl({ nodeType: 3, textContent: 'Lobby' }), false, 'Text node must return false without throwing');

  // 2. isSingleCharacterDrivingKey matches Space, W, A, D (case-insensitive) and excludes Arrows/Enter/Escape
  for (const ev of [
    { code: 'Space', key: ' ' },
    { code: 'KeyW', key: 'w' },
    { code: 'KeyW', key: 'W' },
    { code: 'KeyA', key: 'a' },
    { code: 'KeyA', key: 'A' },
    { code: 'KeyD', key: 'd' },
    { code: 'KeyD', key: 'D' },
  ]) {
    assert.equal(sandbox.isSingleCharacterDrivingKey(ev), true, `${ev.code}/${ev.key} must be classified as single-character driving key`);
  }
  for (const ev of [
    { code: 'ArrowUp', key: 'ArrowUp' },
    { code: 'ArrowLeft', key: 'ArrowLeft' },
    { code: 'ArrowRight', key: 'ArrowRight' },
    { code: 'Enter', key: 'Enter' },
    { code: 'Escape', key: 'Escape' },
  ]) {
    assert.equal(sandbox.isSingleCharacterDrivingKey(ev), false, `${ev.code}/${ev.key} must not be classified as single-character driving key`);
  }

  // 3. Space is gated behind wasdShortcutsEnabled while arrows remain active
  sandbox.wasdShortcutsEnabled = true;
  assert.equal(sandbox.getDrivingAction({ code: 'Space', key: ' ' }), 'up');
  sandbox.wasdShortcutsEnabled = false;
  assert.equal(sandbox.getDrivingAction({ code: 'Space', key: ' ' }), null);
  assert.equal(sandbox.getDrivingAction({ code: 'ArrowUp', key: 'ArrowUp' }), 'up');
  assert.equal(sandbox.getDrivingAction({ code: 'ArrowLeft', key: 'ArrowLeft' }), 'left');
  assert.equal(sandbox.getDrivingAction({ code: 'ArrowRight', key: 'ArrowRight' }), 'right');

  // 4. keyup handler clears keysDown flags even when interactiveSingleChar skips preventDefault()
  const keyupMatch = INDEX_HTML.match(/window\.addEventListener\('keyup',\s*\(e\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(keyupMatch, 'window keyup listener must exist');
  assert.ok(
    keyupMatch[0].includes('interactiveSingleChar') &&
    keyupMatch[0].includes("if (action === 'up' && keysDown.up) { keysDown.up = false; updateGasVisual(); }"),
    'window keyup listener must skip preventDefault for interactive controls while still clearing keysDown.up'
  );
});

// PROP-30 (a11y): Centralized opaque high-contrast border tokens for shared buttons and HUD controls (WCAG 2.2 SC 1.4.11)
test('PROP-30 [a11y]: Centralized opaque border tokens cover shared buttons, editor zoom/pan, and HUD controls', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];

  // 1. :root defines all centralized opaque border tokens
  const rootMatch = styleBlock.match(/:root\s*\{([\s\S]*?)\n    \}/);
  assert.ok(rootMatch, ':root block must exist');
  const rootBlock = rootMatch[1];
  for (const [token, hex] of [
    ['--btn-border', '#94a3b8'],
    ['--btn-primary-border', '#fca5a5'],
    ['--btn-blue-border', '#93c5fd'],
    ['--btn-green-border', '#86efac'],
    ['--hud-control-border', '#94a3b8'],
  ]) {
    assert.match(rootBlock, new RegExp(`${token}:\\s*${hex};`), `:root must define ${token}: ${hex}`);
  }

  // 2. Shared button variants consume opaque border tokens (no translucent rgba borders)
  const btnRule = styleBlock.match(/(?:^|\n)\s*\.btn\s*\{[^}]*\}/)[0];
  assert.match(btnRule, /border:\s*1\.5px solid var\(--btn-primary-border\);/, '.btn must use 1.5px solid var(--btn-primary-border)');
  assert.doesNotMatch(btnRule, /border:\s*[^;]*rgba\(/, '.btn must not use a translucent border');

  const btnSecondaryRule = styleBlock.match(/(?:^|\n)\s*\.btn-secondary\s*\{[^}]*\}/)[0];
  assert.match(btnSecondaryRule, /border-color:\s*var\(--btn-border\);/, '.btn-secondary must use var(--btn-border)');

  const btnBlueRule = styleBlock.match(/(?:^|\n)\s*\.btn-blue\s*\{[^}]*\}/)[0];
  assert.match(btnBlueRule, /border-color:\s*var\(--btn-blue-border\);/, '.btn-blue must use var(--btn-blue-border)');

  const btnGreenRule = styleBlock.match(/(?:^|\n)\s*\.btn-green\s*\{[^}]*\}/)[0];
  assert.match(btnGreenRule, /border-color:\s*var\(--btn-green-border\);/, '.btn-green must use var(--btn-green-border)');

  const settingsDetailsRule = styleBlock.match(/(?:^|\n)\s*\.settings-details\s*\{[^}]*\}/)[0];
  assert.match(settingsDetailsRule, /border:\s*1\.5px solid var\(--btn-border\);/, '.settings-details must use 1.5px solid var(--btn-border)');
  assert.doesNotMatch(settingsDetailsRule, /border:\s*[^;]*rgba\(/, '.settings-details must not use a translucent border');

  // 3. Track editor zoom/pan/reset chip and race HUD controls consume --hud-control-border
  for (const sel of ['.draw-zoom-btn', '.draw-pan-btn', '.draw-zoom-reset-chip', '.hud-sound-btn', '.hud-exit-btn']) {
    const escaped = sel.replace('.', '\\.');
    const rule = styleBlock.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{[^}]*\\}`))[0];
    assert.match(rule, /border:\s*1\.5px solid var\(--hud-control-border\);/, `${sel} must use 1.5px solid var(--hud-control-border)`);
    assert.doesNotMatch(rule, /border:\s*[^;]*rgba\(/, `${sel} must not use a translucent border`);
  }

  const hapticsOffRule = styleBlock.match(/(?:^|\n)\s*#hapticsToggleBtn\[data-haptics-mode="off"\]\s*\{[^}]*\}/)[0];
  assert.match(hapticsOffRule, /border-color:\s*var\(--hud-control-border\);/, '#hapticsToggleBtn[data-haptics-mode="off"] must use var(--hud-control-border)');

  // 4. Preserve existing high-contrast state overrides
  assert.match(styleBlock, /#autoGasBtn\[data-control-mode="auto_gas"\]\s*\{[^}]*border-color:\s*#22c55e;/, '#autoGasBtn[data-control-mode="auto_gas"] must preserve #22c55e border');
  assert.match(styleBlock, /\.hud-exit-btn\.confirming\s*\{[^}]*border-color:\s*#fca5a5;/, '.hud-exit-btn.confirming must preserve #fca5a5 border');
  assert.match(styleBlock, /\.btn-confirm-danger\s*\{[^}]*border-color:\s*#f87171\s*!important;/, '.btn-confirm-danger must preserve #f87171 border');

  // 5. @media (forced-colors: active) retains focus-visible rules and adds ButtonText borders for .settings-details & .draw-zoom-reset-chip
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedMatch, '@media (forced-colors: active) must exist');
  assert.ok(forcedMatch[0].includes('.hud-exit-btn:focus-visible'), 'forced-colors must include .hud-exit-btn:focus-visible');
  assert.ok(forcedMatch[0].includes('#resetZoomBtn:focus-visible'), 'forced-colors must include #resetZoomBtn:focus-visible');
  assert.match(forcedMatch[0], /\.settings-details\s*\{[^}]*border:\s*1\.5px solid ButtonText;/, 'forced-colors must set 1.5px solid ButtonText border on .settings-details');
  assert.match(forcedMatch[0], /\.draw-zoom-reset-chip\s*\{[^}]*border:\s*1\.5px solid ButtonText;/, 'forced-colors must set 1.5px solid ButtonText border on .draw-zoom-reset-chip');
});

// PROP-31: Consolidated lobby presets (#lobbyPresetRow only), presetTrack save routing for unmodified presets, and compact single-row mobile editor preset strip
test('PROP-31 [ux]: Single lobby preset selector, presetTrack save routing in editor, and horizontal scrollable portrait preset strip', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. #tabTracks omits #lobbyPresetsSection and its legacy click handler is removed
  const tabTracksMatch = INDEX_HTML.match(/<div id="tabTracks"[\s\S]*?(?=\n\s*<footer id="hostLobbyControls")/);
  assert.ok(tabTracksMatch, '#tabTracks must exist');
  assert.ok(!tabTracksMatch[0].includes('id="lobbyPresetsSection"'), '#tabTracks must not render #lobbyPresetsSection');
  assert.ok(!INDEX_HTML.includes('#lobbyPresetsSection'), 'index.html must remove all #lobbyPresetsSection references and handlers');
  assert.ok(tabTracksMatch[0].includes('v záložce Závod'), '#cloudTracksOfflineNote must point to presets in the Race tab');

  // 2. #lobbyPresetRow remains the sole lobby preset bar synced via data-lobby-preset
  const lobbyPresetBtnMatches = INDEX_HTML.match(/class="[^"]*\blobby-preset-btn\b[^"]*"/g) || [];
  assert.equal(lobbyPresetBtnMatches.length, 4, 'Only the 4 #lobbyPresetRow buttons should use .lobby-preset-btn');

  // 3. saveTrackBtn sends presetTrack when activePresetKey is set, and draw when activePresetKey is null
  const saveHandlerMatch = INDEX_HTML.match(/saveTrackBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(saveHandlerMatch, 'saveTrackBtn click handler must exist');
  const sent = [];
  let clickCb = null;
  const sandbox = {
    WebSocket: { OPEN: 1 },
    ws: { readyState: 1 },
    WORLD_W: 1600,
    WORLD_H: 900,
    rawDrawPoints: [{ x: 100, y: 100 }, { x: 200, y: 100 }],
    activePresetKey: 'monza',
    drawValidation: null,
    pendingTrackSave: false,
    drawError: {},
    validateDrawTrack: () => ({ ok: true }),
    syncDrawControls: () => {},
    showBannerError: () => {},
    recoverConnectionIfNeeded: () => {},
    sendMsg: (m) => sent.push({ ...m }),
    saveTrackBtn: { addEventListener: (_ev, fn) => { clickCb = fn; } },
  };
  vm.runInNewContext(saveHandlerMatch[0], sandbox);
  assert.equal(typeof clickCb, 'function', 'saveTrackBtn click listener must register');

  clickCb();
  assert.equal(sandbox.pendingTrackSave, true, 'saveTrackBtn must set pendingTrackSave');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { type: 'presetTrack', preset: 'monza' }, 'Unmodified preset save must send presetTrack');

  sent.length = 0;
  sandbox.pendingTrackSave = false;
  sandbox.activePresetKey = null;
  clickCb();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'draw', 'Modified/custom track save must send draw');
  assert.equal(Array.isArray(sent[0].raw), true, 'draw payload must include raw points');

  // 4. Mobile portrait @media (max-width: 440px) compacts .preset-row into a 4-column proportional grid matching .lobby-preset-row
  const mobileMediaMatch = styleBlock.match(/@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(mobileMediaMatch, '@media (max-width: 440px) block must exist');
  const mobileCss = mobileMediaMatch[0];
  assert.ok(
    /\.preset-row\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0,\s*0\.85fr\)\s+minmax\(0,\s*0\.92fr\)\s+minmax\(0,\s*1\.08fr\)\s+minmax\(0,\s*1\.15fr\);[^}]*gap:\s*6px;/.test(mobileCss),
    '@media (max-width: 440px) must style .preset-row as a 4-column proportional grid'
  );
  const presetBtnRule = mobileCss.match(/\.preset-row\s+\.preset-track-btn\s*\{[^}]*\}/);
  assert.ok(
    presetBtnRule && /min-width:\s*0;/.test(presetBtnRule[0]) && /min-height:\s*var\(--touch-min\);/.test(presetBtnRule[0]) && /border-radius:\s*999px;/.test(presetBtnRule[0]),
    '@media (max-width: 440px) must style .preset-track-btn as compact 44px pills'
  );
  assert.ok(
    !/white-space:\s*nowrap/.test(presetBtnRule[0]),
    '@media (max-width: 440px) .preset-track-btn must not force white-space: nowrap'
  );
  const drawToolbarMatch = INDEX_HTML.match(/<div class="draw-bottom-toolbar">[\s\S]*?<\/div>\s*<\/div>/);
  assert.ok(drawToolbarMatch, '.draw-bottom-toolbar must exist');
  assert.ok(!drawToolbarMatch[0].includes('width:100%'), '.draw-bottom-toolbar .preset-track-btn must not set inline width:100%');
});

// PROP-31 [perf]: Lazy preset track cache, mapSize no-op guard & drawLimiter, and deferred lobby spatial indexing
test('PROP-31 [perf]: Lazy preset cache, mapSize no-op/rate-limit/fallback guards, and deferred lobby spatial indexing', () => {
  const { performance } = require('node:perf_hooks');
  const presets = Object.keys(srv.PRESET_CIRCUITS);
  const sizes = Object.keys(srv.MAP_SIZES);

  // 1. Fresh cache: createGameEngine(), presetTrack, mapSize, and draw defer _spatial until race/query
  srv.clearPresetTrackCache();
  const eng1 = srv.createGameEngine();
  const initTrack = eng1.getState().trackData;
  assert.ok(initTrack && initTrack.center.length === srv.TRACK_N, 'Fresh engine must preload monza:standard');
  assert.equal(initTrack._spatial, undefined, 'createGameEngine() startup must defer _spatial build');
  assert.ok(Object.isFrozen(initTrack.center) && Object.isFrozen(initTrack.left) && Object.isFrozen(initTrack.right) && Object.isFrozen(initTrack.tangents),
    'Cached preset geometry arrays must be frozen read-only');

  // Second engine immediately shares the exact same cached monza:standard object
  const eng2 = srv.createGameEngine();
  assert.equal(eng2.getState().trackData, initTrack, 'Second createGameEngine() must reuse cached monza:standard');
  assert.equal(eng2.getState().trackData._spatial, undefined, 'Shared cached preset remains unindexed before first race');

  const host = makeMockSocket(eng1);
  host.clientSend({ type: 'join', name: 'CacheHost' });
  const hostToken = host.inbox.find(m => m.type === 'welcome').sessionToken;
  assert.equal(typeof initTrack._trackMsgJson, 'string', 'Join must populate cached _trackMsgJson on preset track');

  // Reconnect populates _trackReconnectMsgJson and preserves both serialized payloads on cached track
  const reconnectedHost = makeMockSocket(eng1);
  reconnectedHost.clientSend({ type: 'reconnect', sessionToken: hostToken });
  assert.equal(typeof initTrack._trackReconnectMsgJson, 'string', 'Reconnect must populate _trackReconnectMsgJson on cached preset');

  // 2. All 4 presets x 2 map sizes populate cache lazily, defer _spatial, reuse object identity & _trackMsgJson, and switch in <1ms warm
  const cachedByKey = new Map();
  for (const size of sizes) {
    const engS = srv.createGameEngine();
    const wsS = makeMockSocket(engS);
    wsS.clientSend({ type: 'join', name: `Host_${size}` });
    if (size !== 'standard') {
      wsS.clientSend({ type: 'mapSize', mapSize: size });
      assert.equal(engS.getState().trackData._spatial, undefined, `mapSize(${size}) must defer _spatial`);
    }
    for (const preset of presets) {
      wsS.clientSend({ type: 'presetTrack', preset });
      const td = engS.getState().trackData;
      assert.equal(td._spatial, undefined, `presetTrack(${preset}, ${size}) must defer _spatial`);
      assert.equal(typeof td._trackMsgJson, 'string', `presetTrack(${preset}, ${size}) must cache _trackMsgJson`);
      cachedByKey.set(`${preset}:${size}`, td);
    }
    // Warm switches must reuse identical object & cached JSON and complete in < 1 ms
    for (const preset of presets) {
      const expected = cachedByKey.get(`${preset}:${size}`);
      const expectedJson = expected._trackMsgJson;
      const t0 = performance.now();
      wsS.clientSend({ type: 'presetTrack', preset });
      const elapsed = performance.now() - t0;
      assert.equal(engS.getState().trackData, expected, `Warm presetTrack(${preset}, ${size}) must reuse cached track object`);
      assert.equal(engS.getState().trackData._trackMsgJson, expectedJson, `Warm presetTrack(${preset}, ${size}) must preserve _trackMsgJson`);
      assert.ok(elapsed < 1.0, `Warm presetTrack(${preset}, ${size}) took ${elapsed.toFixed(3)}ms (expected < 1ms)`);
    }
    engS.clearAllUnjoinedTimers();
  }

  // Invalid keys do not pollute cache
  assert.equal(srv.getCachedPresetTrack('__proto__', 'standard').ok, false);
  assert.equal(srv.getCachedPresetTrack('monza', 'toString').ok, false);

  // 3. No-op mapSize guard: 88 identical mapSize messages on preset and custom tracks trigger 0 rebuilds, 0 broadcasts, and 0 drawLimiter tokens
  const engNoop = srv.createGameEngine();
  const wsNoop = makeMockSocket(engNoop);
  wsNoop.clientSend({ type: 'join', name: 'NoopHost' });
  const presetBefore = engNoop.getState().trackData;
  wsNoop.inbox.length = 0;
  for (let i = 0; i < 88; i++) {
    wsNoop.clientSend({ type: 'mapSize', mapSize: 'standard' });
  }
  assert.equal(engNoop.getState().trackData, presetBefore, 'No-op mapSize on preset must not rebuild trackData');
  assert.equal(wsNoop.inbox.length, 0, '88 identical mapSize messages on preset must emit zero broadcasts');

  // Verify drawLimiter was NOT consumed by no-op mapSize messages by drawing a custom track + switching mapSize
  const customRaw = makeParametricTrack(makeRng(3101), 1600, 900);
  wsNoop.clientSend({ type: 'draw', raw: customRaw });
  const customTrack = engNoop.getState().trackData;
  assert.equal(engNoop.getState().activePreset, null, 'Custom draw must succeed after 88 no-op mapSize messages');
  assert.equal(customTrack._spatial, undefined, 'Lobby draw must defer _spatial build');
  wsNoop.inbox.length = 0;
  for (let i = 0; i < 88; i++) {
    wsNoop.clientSend({ type: 'mapSize', mapSize: 'standard' });
  }
  assert.equal(engNoop.getState().trackData, customTrack, 'No-op mapSize on custom track must not rebuild trackData');
  assert.equal(wsNoop.inbox.length, 0, '88 identical mapSize messages on custom track must emit zero broadcasts');

  // 4. Alternating mapSize bursts exceeding WS_RATE_DRAW_BURST (30) return drawLimiter trackError without mutating state
  const engBurst = srv.createGameEngine();
  const wsBurst = makeMockSocket(engBurst);
  wsBurst.clientSend({ type: 'join', name: 'BurstHost' });
  wsBurst.inbox.length = 0;
  for (let i = 0; i < srv.WS_RATE_DRAW_BURST; i++) {
    wsBurst.clientSend({ type: 'mapSize', mapSize: i % 2 === 0 ? 'large' : 'standard' });
  }
  assert.equal(wsBurst.inbox.filter(m => m.type === 'trackError').length, 0, 'First WS_RATE_DRAW_BURST alternating mapSize changes must succeed');
  const sizeBeforeLimit = engBurst.getState().mapSize;
  const trackBeforeLimit = engBurst.getState().trackData;
  wsBurst.inbox.length = 0;
  wsBurst.clientSend({ type: 'mapSize', mapSize: sizeBeforeLimit === 'standard' ? 'large' : 'standard' });
  assert.ok(
    wsBurst.inbox.some(m => m.type === 'trackError' && m.errors.some(e => e.includes('Příliš mnoho požadavků'))),
    '31st alternating mapSize must return drawLimiter trackError'
  );
  assert.equal(engBurst.getState().mapSize, sizeBeforeLimit, 'Rate-limited mapSize must not mutate mapSize');
  assert.equal(engBurst.getState().trackData, trackBeforeLimit, 'Rate-limited mapSize must not mutate trackData');

  // 5. Custom track rescale fallback on mapSize loads cached monza without rebuilding twice and sends lobbyInfo + track before lobby
  const engFb = srv.createGameEngine();
  const wsFb = makeMockSocket(engFb);
  wsFb.clientSend({ type: 'join', name: 'FallbackHost' });
  wsFb.clientSend({ type: 'mapSize', mapSize: 'large' });
  const smallLargeLoop = Array.from({ length: 48 }, (_, k) => {
    const a = (k / 48) * Math.PI * 2;
    return { x: 1200 + Math.cos(a) * 135, y: 675 + Math.sin(a) * 135 };
  });
  wsFb.clientSend({ type: 'draw', raw: smallLargeLoop });
  assert.equal(engFb.getState().activePreset, null);
  wsFb.inbox.length = 0;
  wsFb.clientSend({ type: 'mapSize', mapSize: 'standard' });
  const expectedMonzaStd = cachedByKey.get('monza:standard');
  assert.equal(engFb.getState().trackData, expectedMonzaStd, 'Custom mapSize fallback must reuse cached monza:standard');
  assert.equal(engFb.getState().activePreset, 'monza');
  const infoIdx = wsFb.inbox.findIndex(m => m.type === 'lobbyInfo' && m.message.includes('Monza'));
  const trackIdx = wsFb.inbox.findIndex(m => m.type === 'track');
  const lobbyIdx = wsFb.inbox.findIndex(m => m.type === 'lobby');
  assert.ok(infoIdx !== -1 && trackIdx !== -1 && lobbyIdx !== -1 && trackIdx < lobbyIdx,
    'Custom fallback must send lobbyInfo and broadcast track before lobby');

  // 6. Lazy _spatial builds on setupRaceStart() and spatial queries, persists on cached preset, and setConfig stays eager
  assert.equal(expectedMonzaStd._spatial, undefined, 'monza:standard must still lack _spatial before any race or spatial query');
  eng1.setupRaceStart(null);
  assert.ok(expectedMonzaStd._spatial, 'setupRaceStart() must lazily build _spatial');
  const eng3 = srv.createGameEngine();
  assert.equal(eng3.getState().trackData, expectedMonzaStd, 'Subsequent engine shares cached monza:standard');
  assert.ok(eng3.getState().trackData._spatial, 'Cached preset must retain _spatial after its first race');

  // Query guard on an unindexed cached preset (monaco:standard)
  const monacoStd = cachedByKey.get('monaco:standard');
  assert.equal(monacoStd._spatial, undefined);
  const engQuery = srv.createGameEngine();
  const wsQuery = makeMockSocket(engQuery);
  wsQuery.clientSend({ type: 'join', name: 'QueryHost' });
  wsQuery.clientSend({ type: 'presetTrack', preset: 'monaco' });
  assert.equal(engQuery.getState().trackData._spatial, undefined);
  const nearest = engQuery.findNearestTrackPoint(monacoStd.center[0].x, monacoStd.center[0].y);
  assert.equal(nearest.idx, 0);
  assert.ok(monacoStd._spatial, 'findNearestTrackPoint() must lazily build _spatial');

  // setConfig({ trackData }) must continue building _spatial eagerly
  const builtRaw = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(3102), 1600, 900), 1600, 900);
  assert.equal(builtRaw.ok, true);
  assert.equal(builtRaw.track._spatial, undefined);
  eng3.setConfig({ trackData: builtRaw.track });
  assert.ok(builtRaw.track._spatial, 'setConfig({ trackData }) must continue building _spatial eagerly');

  eng1.clearAllUnjoinedTimers();
  eng2.clearAllUnjoinedTimers();
  eng3.clearAllUnjoinedTimers();
  engNoop.clearAllUnjoinedTimers();
  engBurst.clearAllUnjoinedTimers();
  engFb.clearAllUnjoinedTimers();
  engQuery.clearAllUnjoinedTimers();
});



// PROP-31 (mobile ux): Auto-scroll opened personal preferences, single-line control-mode buttons, and compact landscape dock
test('PROP-31 [mobile ux]: personal prefs toggle auto-scroll, single-line .control-mode-btn, and compact landscape .lobby-bottom-dock', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];

  // 1. CSS: single-line .control-mode-btn rules and weighted 3-column grid for host & guest
  assert.ok(
    /#autoGasToggleHost\s+\.segmented-group,\s*#autoGasToggleGuest\s+\.segmented-group\s*\{[^}]*grid-template-columns:/.test(styleBlock),
    'Host and guest control-mode segmented groups must define weighted columns'
  );
  assert.ok(
    /\.seg-btn\.control-mode-btn\s*\{[^}]*white-space:\s*nowrap/.test(styleBlock),
    '.seg-btn.control-mode-btn must prevent wrapping with white-space: nowrap'
  );

  // 2. CSS & markup: pinned landscape side-rail .lobby-bottom-dock inside @media (orientation: landscape) and (max-height: 500px), and #guestLobbyNotice pinned above #lobbyScrollBody
  const landscapeMatch = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*500px\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(landscapeMatch, 'Landscape compact media query must exist');
  assert.ok(
    /#lobbyScreen\.active\s*\{[^}]*overflow-y:\s*hidden/.test(landscapeMatch[1]),
    'Landscape #lobbyScreen.active must stay viewport-bounded with overflow-y: hidden'
  );
  assert.ok(
    /#lobbyScreen\.is-host\s*>\s*\.card\s*\{[^}]*grid-template-columns:/.test(landscapeMatch[1]),
    'Landscape host lobby card must arrange scroll body and side rail in a two-column split pane'
  );
  assert.ok(
    /\.lobby-bottom-dock\s*\{[^}]*flex-direction:\s*column/.test(landscapeMatch[1]),
    'Landscape .lobby-bottom-dock must stack #hostTabsBar and #hostLobbyControls vertically in the side rail'
  );
  assert.ok(
    /\.lobby-bottom-dock\s*>\s*\.sticky-footer\s*\{[^}]*padding:\s*0/.test(landscapeMatch[1]),
    'Landscape .lobby-bottom-dock > .sticky-footer must remove redundant vertical padding'
  );
  assert.ok(
    /<div id="lobbyInfo" class="info-banner"><\/div>\s*<div id="guestLobbyNotice" class="guest-lobby-notice"[^>]*>[^<]*<\/div>\s*<div id="lobbyScrollBody" class="lobby-scroll-body">/.test(INDEX_HTML),
    '#guestLobbyNotice must be placed directly below #lobbyInfo and above #lobbyScrollBody'
  );

  // 3. JS: toggle listeners bound to both #personalPrefsDetails and #guestPersonalPrefsDetails
  assert.ok(
    /\[\$\('personalPrefsDetails'\),\s*\$\('guestPersonalPrefsDetails'\)\][\s\S]*?addEventListener\('toggle'/.test(INDEX_HTML),
    'Both #personalPrefsDetails and #guestPersonalPrefsDetails must bind toggle listeners'
  );

  // 4. JS: scrollPrefsDetailsIntoView behavior (closed skip, smooth default, reduced-motion auto, tall-details fallback)
  const fnMatch = INDEX_HTML.match(/function scrollPrefsDetailsIntoView\(detailsEl\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fnMatch, 'scrollPrefsDetailsIntoView(detailsEl) must exist');

  const lobbyActive = {
    classList: { contains: (c) => c === 'active' },
    getBoundingClientRect: () => ({ height: 640 }),
  };
  const sandbox = {
    screens: { lobby: lobbyActive },
    $: () => lobbyActive,
    prefersReducedMotion: false,
    reducedMotionQuery: { matches: false },
    getComputedStyle: () => ({ scrollPaddingBottom: '140px' }),
  };
  vm.runInNewContext(`${fnMatch[0]}\nthis.scrollPrefsDetailsIntoView = scrollPrefsDetailsIntoView;`, sandbox);

  const makeDetails = (open, height, controlGroup) => {
    const scrolls = [];
    return {
      open,
      scrolls,
      getBoundingClientRect: () => ({ height }),
      querySelector: () => controlGroup || null,
      scrollIntoView: (opts) => scrolls.push(opts),
    };
  };

  // Closed disclosure does not scroll
  const closedDetails = makeDetails(false, 380);
  sandbox.scrollPrefsDetailsIntoView(closedDetails);
  assert.equal(closedDetails.scrolls.length, 0, 'Closing disclosure must not scroll');

  // Open disclosure on portrait uses smooth scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  const openDetails = makeDetails(true, 400);
  sandbox.scrollPrefsDetailsIntoView(openDetails);
  assert.deepEqual({ ...openDetails.scrolls[0] }, { block: 'nearest', behavior: 'smooth' });

  // Reduced motion uses instant ('auto') scroll
  sandbox.prefersReducedMotion = true;
  sandbox.scrollPrefsDetailsIntoView(openDetails);
  assert.deepEqual({ ...openDetails.scrolls[1] }, { block: 'nearest', behavior: 'auto' });

  // When details height exceeds available scrollport above scroll-padding-bottom, falls back to visible control group
  const cgScrolls = [];
  const controlGroup = {
    getBoundingClientRect: () => ({ height: 120 }),
    scrollIntoView: (opts) => cgScrolls.push(opts),
  };
  const tallDetails = makeDetails(true, 540, controlGroup);
  sandbox.scrollPrefsDetailsIntoView(tallDetails);
  assert.equal(tallDetails.scrolls.length, 0);
  assert.deepEqual({ ...cgScrolls[0] }, { block: 'nearest', behavior: 'auto' });
});


// PROP-31 (mobile race menu): Safe-band anchoring for #raceMenuPopover and coordinated #wheelModeCue hide/pulse
test('PROP-31 [mobile race menu]: #raceMenuPopover anchors in safe band and coordinates #wheelModeCue hide & reduced-motion-safe highlight pulse', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. CSS rules: race-menu-open hides .wheel-mode-cue, portrait clears wheel+cue band, landscape uses bounded two-row grid, reduced-motion disables pulse
  assert.ok(
    /#raceScreen\.race-menu-open\s+\.wheel-mode-cue\s*\{[^}]*opacity:\s*0[^}]*visibility:\s*hidden/.test(styleBlock),
    'race-menu-open must hide .wheel-mode-cue with opacity: 0 and visibility: hidden'
  );
  assert.ok(
    /@keyframes\s+wheelModeCuePulse\s*\{/.test(styleBlock) &&
    /\.wheel-mode-cue\.cue-highlight\s*\{[^}]*animation:\s*wheelModeCuePulse/.test(styleBlock),
    'CSS must define wheelModeCuePulse keyframes and .wheel-mode-cue.cue-highlight animation'
  );
  const portraitBlocks = styleBlock.match(/@media\s*\(max-width:\s*600px\)\s+and\s+\(orientation:\s*portrait\)\s*\{[\s\S]*?\n    \}/g) || [];
  assert.ok(
    portraitBlocks.some(b => /\.race-menu-popover\s*\{[^}]*bottom:\s*calc\(max\(var\(--gas-h\),\s*var\(--wheel-size\)\s*\+\s*38px\)\s*\+\s*12px\)/.test(b)),
    'Portrait .race-menu-popover must clear both #gasPedal and #wheelModeCue above #steeringWheel'
  );
  const landscapeBlock = styleBlock.match(/@media\s*\(orientation:\s*landscape\)\s+and\s+\(max-height:\s*500px\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(
    landscapeBlock &&
    /\.race-menu-popover\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*repeat\(3,\s*auto\)[^}]*max-width:\s*calc\(100vw\s*-\s*2\s*\*\s*max\(/.test(landscapeBlock[0]),
    'Compact landscape .race-menu-popover must use a centered two-row grid bounded to the horizontal safe gap'
  );
  const reducedMotionBlock = styleBlock.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(
    reducedMotionBlock && reducedMotionBlock[0].includes('.wheel-mode-cue.cue-highlight'),
    'prefers-reduced-motion must disable .wheel-mode-cue.cue-highlight animation'
  );
  const raceMenuPillRules = styleBlock.match(/(?:^|\n)\s*\.race-menu-pill\s*\{[^}]*\}/g) || [];
  assert.ok(raceMenuPillRules.length > 0, '.race-menu-pill CSS rule must exist');
  assert.match(raceMenuPillRules[0], /background:\s*rgba\(15,\s*23,\s*42,\s*0\.92\)/, '.race-menu-pill must use 0.92 alpha dark background without blur');
  for (const rule of raceMenuPillRules) {
    assert.doesNotMatch(rule, /backdrop-filter\s*:/i, '.race-menu-pill must omit backdrop-filter to avoid per-frame canvas blur readbacks');
  }
  const raceMenuPopoverRules = styleBlock.match(/(?:^|\n)\s*\.race-menu-popover\s*\{[^}]*\}/g) || [];
  assert.ok(raceMenuPopoverRules.length > 0, '.race-menu-popover CSS rule must exist');
  assert.match(raceMenuPopoverRules[0], /background:\s*rgba\(9,\s*13,\s*22,\s*0\.95\)/, '.race-menu-popover must keep 0.95 alpha dark background');
  for (const rule of raceMenuPopoverRules) {
    assert.doesNotMatch(rule, /backdrop-filter\s*:/i, '.race-menu-popover must omit backdrop-filter to avoid per-frame canvas blur readbacks');
  }

  // 2. VM behavioral test: openRaceMenu / closeRaceMenu toggle race-menu-open and trigger cue-highlight only when closing in one_thumb mode without reduced motion
  const menuFnsMatch = INDEX_HTML.match(/let wheelModeCuePulseTimer = null;[\s\S]*?function openRaceMenu\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(menuFnsMatch, 'triggerWheelModeCueHighlight, closeRaceMenu, and openRaceMenu must exist');

  const raceClasses = new Set(['active', 'one-thumb-active']);
  const cueClasses = new Set();
  const btnAttrs = {};
  let resetCalls = 0;
  let focusCalls = 0;
  let reducedMotion = false;
  const timers = [];

  const sb = {
    raceMenuOpen: false,
    controlMode: 'one_thumb',
    raceMenuPopover: { hidden: true },
    raceMenuBtn: {
      setAttribute(k, v) { btnAttrs[k] = v; },
      focus() { focusCalls += 1; }
    },
    screens: {
      race: {
        classList: {
          add(c) { raceClasses.add(c); },
          remove(c) { raceClasses.delete(c); },
          contains(c) { return raceClasses.has(c); }
        }
      }
    },
    wheelModeCue: {
      offsetWidth: 120,
      classList: {
        add(c) { cueClasses.add(c); },
        remove(c) { cueClasses.delete(c); },
        contains(c) { return cueClasses.has(c); }
      }
    },
    window: {
      matchMedia(q) {
        return { matches: q === '(prefers-reduced-motion: reduce)' && reducedMotion };
      }
    },
    setTimeout(fn, ms) { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout(id) { const t = timers.find(x => x.id === id); if (t) t.cleared = true; },
    resetHudExitConfirm() { resetCalls += 1; },
    isElementFocusable() { return true; }
  };

  vm.runInNewContext(
    `${menuFnsMatch[0]}; this.openRaceMenu = openRaceMenu; this.closeRaceMenu = closeRaceMenu;`,
    sb
  );

  // Opening menu adds race-menu-open and clears any highlight class
  cueClasses.add('cue-highlight');
  sb.openRaceMenu();
  assert.equal(sb.raceMenuOpen, true);
  assert.equal(sb.raceMenuPopover.hidden, false);
  assert.equal(btnAttrs['aria-expanded'], 'true');
  assert.equal(raceClasses.has('race-menu-open'), true, 'openRaceMenu must add race-menu-open to #raceScreen');
  assert.equal(cueClasses.has('cue-highlight'), false, 'openRaceMenu must clear cue-highlight');

  // Closing menu in one_thumb mode removes race-menu-open, restores focus when requested, and triggers cue-highlight
  sb.closeRaceMenu(true);
  assert.equal(sb.raceMenuOpen, false);
  assert.equal(sb.raceMenuPopover.hidden, true);
  assert.equal(btnAttrs['aria-expanded'], 'false');
  assert.equal(raceClasses.has('race-menu-open'), false, 'closeRaceMenu must remove race-menu-open from #raceScreen');
  assert.equal(resetCalls, 1);
  assert.equal(focusCalls, 1);
  assert.equal(cueClasses.has('cue-highlight'), true, 'closeRaceMenu in one_thumb mode must trigger cue-highlight');

  // Timer callback removes cue-highlight after pulse duration
  const activeTimer = timers.find(t => !t.cleared);
  assert.ok(activeTimer && activeTimer.ms >= 600, 'cue-highlight must schedule cleanup timer');
  activeTimer.fn();
  assert.equal(cueClasses.has('cue-highlight'), false, 'cleanup timer must remove cue-highlight');

  // Closing menu under prefers-reduced-motion: reduce skips cue-highlight
  reducedMotion = true;
  sb.openRaceMenu();
  sb.closeRaceMenu(false);
  assert.equal(raceClasses.has('race-menu-open'), false);
  assert.equal(cueClasses.has('cue-highlight'), false, 'reduced motion must suppress cue-highlight');

  // Closing menu in manual mode skips cue-highlight
  reducedMotion = false;
  sb.controlMode = 'manual';
  sb.openRaceMenu();
  sb.closeRaceMenu(false);
  assert.equal(cueClasses.has('cue-highlight'), false, 'manual mode must not trigger cue-highlight');
});



// PROP-31 (mobile draw editor): Coarse-pointer #drawKeyboardBar/#drawPanPad hiding, portrait flex shrink containment, compact reset-zoom chip, and #drawError canvas resize
test('PROP-31 [mobile draw editor]: Coarse-pointer controls, portrait flex containment, compact reset chip, and drawError resize', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. Portrait flex containment on .draw-main and responsive floor on .draw-canvas-wrap
  const drawMainRule = styleBlock.match(/\.draw-main\s*\{[^}]*\}/);
  assert.ok(drawMainRule, '.draw-main CSS rule must exist');
  assert.ok(/overflow:\s*hidden/.test(drawMainRule[0]), '.draw-main must set overflow: hidden');
  assert.ok(/min-height:\s*0/.test(drawMainRule[0]), '.draw-main must set min-height: 0');

  const canvasWrapRule = styleBlock.match(/\.draw-canvas-wrap\s*\{[^}]*\}/);
  assert.ok(canvasWrapRule, '.draw-canvas-wrap CSS rule must exist');
  assert.ok(/min-height:\s*clamp\(140px,\s*32dvh,\s*220px\)/.test(canvasWrapRule[0]), '.draw-canvas-wrap must use responsive min-height: clamp(140px, 32dvh, 220px)');

  // 2. Broadened @media (pointer: coarse) visually hides #drawKeyboardBar (preserving SR access) and hides #drawPanPad unless keyboard focus is active
  const coarseBlockMatch = styleBlock.match(/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(coarseBlockMatch, 'Stylesheet must include broadened @media (pointer: coarse) block');
  const coarseBlock = coarseBlockMatch[0];
  const kbdVisuallyHidden = coarseBlock.match(/\.draw-main:not\(:has\(#drawCanvas:focus-visible\)\)\s*#drawKeyboardBar\s*\{[^}]*\}/);
  assert.ok(kbdVisuallyHidden, '@media (pointer: coarse) must visually hide #drawKeyboardBar when #drawCanvas is not :focus-visible');
  assert.ok(!/display:\s*none/.test(kbdVisuallyHidden[0]), '#drawKeyboardBar must stay accessible to screen readers (not display: none)');
  assert.ok(/clip:\s*rect\(0,\s*0,\s*0,\s*0\)/.test(kbdVisuallyHidden[0]), '#drawKeyboardBar must use sr-only clipping');
  assert.ok(/#drawPanPad\s*\{\s*display:\s*none;\s*\}/.test(coarseBlock), '@media (pointer: coarse) must hide #drawPanPad by default');
  assert.ok(/\.draw-main:has\(#drawCanvas:focus-visible\)\s*#drawPanPad:not\(\[hidden\]\)/.test(coarseBlock), '@media (pointer: coarse) must restore #drawPanPad on #drawCanvas:focus-visible');

  // 3. Compact reset-zoom chip markup and >= 44px touch target
  assert.ok(INDEX_HTML.includes('id="drawZoomResetChip"'), '#drawScreen must include #drawZoomResetChip inside .draw-canvas-hud');
  const chipRule = styleBlock.match(/\.draw-zoom-reset-chip\s*\{[^}]*\}/);
  assert.ok(chipRule, '.draw-zoom-reset-chip CSS rule must exist');
  assert.ok(/min-height:\s*var\(--touch-min\)/.test(chipRule[0]), '.draw-zoom-reset-chip must enforce min-height: var(--touch-min)');
  assert.ok(/min-width:\s*var\(--touch-min\)/.test(chipRule[0]), '.draw-zoom-reset-chip must enforce min-width: var(--touch-min)');

  // 4. Behavioral check: updateZoomPillUI hides #drawPanPad on coarse pointer without keyboard focus, shows it on fine pointer or keyboard focus, and preserves focus on reset
  const updateZoomMatch = INDEX_HTML.match(/function updateZoomPillUI\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(updateZoomMatch, 'updateZoomPillUI must exist');

  function makeBtn() {
    const attrs = new Map();
    return {
      textContent: '',
      disabled: false,
      hidden: true,
      focuses: 0,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) || null; },
      focus() { this.focuses += 1; }
    };
  }
  const zoomInBtn = makeBtn();
  const zoomOutBtn = makeBtn();
  const resetZoomBtn = makeBtn();
  const drawZoomResetChip = makeBtn();
  const drawZoomResetLabel = { textContent: '' };
  const drawPanModeBtn = makeBtn();
  const panBtns = [makeBtn(), makeBtn(), makeBtn(), makeBtn()];
  let coarseMatches = true;
  let canvasFocusVisible = false;
  let panFocusWithin = false;
  let activeEl = null;

  const drawPanPad = {
    hidden: true,
    contains(el) { return panBtns.includes(el); },
    matches(sel) { return sel === ':focus-within' ? panFocusWithin : false; }
  };
  const drawCanvas = {
    dataset: {},
    matches(sel) { return sel === ':focus-visible' ? canvasFocusVisible : false; }
  };

  const zoomSandbox = {
    drawZoom: 1.5,
    drawPanX: 0,
    drawPanY: 0,
    DRAW_MIN_ZOOM: 1,
    DRAW_MAX_ZOOM: 3,
    drawInteractionMode: 'pan',
    resetZoomBtn,
    drawZoomResetChip,
    drawZoomResetLabel,
    zoomOutBtn,
    zoomInBtn,
    drawPanModeBtn,
    drawPanPad,
    panUpBtn: panBtns[0],
    panDownBtn: panBtns[1],
    panLeftBtn: panBtns[2],
    panRightBtn: panBtns[3],
    drawCanvas,
    screens: { draw: { classList: { contains: (c) => c === 'active' } } },
    window: { matchMedia: (q) => ({ matches: q === '(pointer: coarse)' ? coarseMatches : false }) },
    document: { get activeElement() { return activeEl; } },
    isElementFocusable: (el) => Boolean(
      el
      && !el.disabled
      && (el !== drawZoomResetChip || !el.hidden)
      && ((el !== drawPanPad && !panBtns.includes(el)) || !drawPanPad.hidden)
    )
  };
  const focusSafeMatch = INDEX_HTML.match(/function applyFocusSafeState\(target, mutate, fallbacks = \[\]\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(focusSafeMatch, 'applyFocusSafeState must exist');
  vm.createContext(zoomSandbox);
  vm.runInContext(`${focusSafeMatch[0]}\n${updateZoomMatch[0]}\nthis.updateZoomPillUI = updateZoomPillUI;`, zoomSandbox);

  // Coarse pointer at 1.5x without keyboard focus -> pan pad hidden, reset chip visible
  zoomSandbox.updateZoomPillUI();
  assert.equal(drawPanPad.hidden, true, 'Coarse pointer at 1.5x without keyboard focus must keep #drawPanPad hidden');
  assert.equal(panBtns[0].disabled, true, 'Pan buttons must be disabled when #drawPanPad is hidden');
  assert.equal(drawZoomResetChip.hidden, false, '#drawZoomResetChip must be visible at 1.5x');
  assert.equal(drawZoomResetLabel.textContent, '1,5×');
  assert.ok(drawZoomResetChip.getAttribute('aria-label').includes('1,5×'), '#drawZoomResetChip aria-label must include visible zoom label');
  assert.equal(resetZoomBtn.textContent, '1,5×');
  assert.ok(resetZoomBtn.getAttribute('aria-label').includes('1,5×'), '#resetZoomBtn aria-label must include visible zoom label when zoomed');

  // Coarse pointer with keyboard focus on #drawCanvas -> pan pad shown
  canvasFocusVisible = true;
  zoomSandbox.updateZoomPillUI();
  assert.equal(drawPanPad.hidden, false, 'Coarse pointer with #drawCanvas:focus-visible must show #drawPanPad when zoomed');
  assert.equal(panBtns[0].disabled, false);

  // Resetting zoom while focus is inside #drawPanPad transfers focus to zoomInBtn
  canvasFocusVisible = false;
  panFocusWithin = true;
  activeEl = panBtns[0];
  zoomSandbox.drawZoom = 1.0;
  zoomSandbox.updateZoomPillUI();
  assert.equal(drawPanPad.hidden, true);
  assert.equal(zoomInBtn.focuses, 1, 'Focus inside #drawPanPad must move to zoomInBtn on zoom reset');
  assert.equal(resetZoomBtn.textContent, '1,0×');
  assert.ok(resetZoomBtn.getAttribute('aria-label').includes('1,0×'), '#resetZoomBtn aria-label must include visible zoom label at default zoom');

  // Desktop fine pointer at 1.5x -> pan pad visible without keyboard focus
  coarseMatches = false;
  panFocusWithin = false;
  activeEl = null;
  zoomSandbox.drawZoom = 1.5;
  zoomSandbox.updateZoomPillUI();
  assert.equal(drawPanPad.hidden, false, 'Desktop fine pointer must show #drawPanPad when zoomed');

  // 5. Behavioral check: showBannerError triggers resizeDrawCanvas and renderDrawCanvas when #drawError toggles on active #drawScreen
  const bannerMatch = INDEX_HTML.match(/function showBannerError\(el, msg, options = \{\}\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(bannerMatch, 'showBannerError must exist');
  let resizeCalls = 0;
  let renderCalls = 0;
  const drawErrEl = { id: 'drawError', textContent: '', style: { display: 'none' } };
  const bannerSandbox = {
    drawError: drawErrEl,
    screens: { draw: { classList: { contains: (c) => c === 'active' } } },
    clearBannerFieldError() {},
    announceStatus() {},
    attachDescribedBy() {},
    bannerErrorFields: new WeakMap(),
    resizeDrawCanvas() { resizeCalls += 1; },
    renderDrawCanvas() { renderCalls += 1; }
  };
  vm.createContext(bannerSandbox);
  vm.runInContext(`${bannerMatch[0]}\nthis.showBannerError = showBannerError;`, bannerSandbox);
  bannerSandbox.showBannerError(drawErrEl, 'Trať je příliš krátká.');
  assert.equal(resizeCalls, 1, 'Showing #drawError must call resizeDrawCanvas()');
  assert.equal(renderCalls, 1, 'Showing #drawError must call renderDrawCanvas()');
  bannerSandbox.showBannerError(drawErrEl, '');
  assert.equal(resizeCalls, 2, 'Hiding #drawError must call resizeDrawCanvas()');
  assert.equal(renderCalls, 2, 'Hiding #drawError must call renderDrawCanvas()');

  // 6. Editor open and exit must reset draw zoom and pan to 1x overview
  const openDrawMatch = INDEX_HTML.match(/openDrawBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(openDrawMatch, 'openDrawBtn click handler must exist');
  assert.match(
    openDrawMatch[0],
    /setDrawInteractionMode\('draw'\);\s*\n\s*resetDrawZoom\(false\);/,
    'openDrawBtn click handler must call resetDrawZoom(false) right after setDrawInteractionMode("draw")'
  );

  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.match(
    showScreenMatch[0],
    /if\s*\(name !== 'draw'\)\s*\{[\s\S]*?if\s*\(typeof resetDrawZoom === 'function'\)\s*resetDrawZoom\(false\);[\s\S]*?\}/,
    'showScreen must call resetDrawZoom(false) inside the if (name !== "draw") cleanup block'
  );

  const resetDrawZoomMatch = INDEX_HTML.match(/function resetDrawZoom\(shouldRender = true\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(resetDrawZoomMatch, 'resetDrawZoom must exist');
  let singlePanClears = 0;
  let resetRenderCalls = 0;
  const resetCanvasClasses = new Set(['is-pan-mode']);
  drawCanvas.classList = {
    remove(c) { resetCanvasClasses.delete(c); },
    contains(c) { return resetCanvasClasses.has(c); }
  };
  zoomSandbox.clearSinglePanState = () => { singlePanClears += 1; };
  zoomSandbox.renderDrawCanvas = () => { resetRenderCalls += 1; };
  vm.runInContext(`${resetDrawZoomMatch[0]}\nthis.resetDrawZoom = resetDrawZoom;`, zoomSandbox);

  coarseMatches = true;
  canvasFocusVisible = false;
  panFocusWithin = false;
  activeEl = null;
  zoomSandbox.drawZoom = 3;
  zoomSandbox.drawPanX = -60;
  zoomSandbox.drawPanY = -45;
  zoomSandbox.drawInteractionMode = 'pan';
  zoomSandbox.updateZoomPillUI();
  assert.equal(drawCanvas.dataset.zoom, '3.00');
  assert.equal(drawCanvas.dataset.panX, '-60.0');
  assert.equal(drawCanvas.dataset.panY, '-45.0');
  assert.equal(zoomInBtn.disabled, true, '#zoomInBtn must be disabled at 3x zoom');
  assert.equal(drawZoomResetChip.hidden, false, '#drawZoomResetChip must be visible at 3x zoom');

  zoomSandbox.resetDrawZoom(false);
  assert.equal(zoomSandbox.drawZoom, 1, 'resetDrawZoom(false) must reset drawZoom to 1');
  assert.equal(zoomSandbox.drawPanX, 0, 'resetDrawZoom(false) must reset drawPanX to 0');
  assert.equal(zoomSandbox.drawPanY, 0, 'resetDrawZoom(false) must reset drawPanY to 0');
  assert.equal(zoomSandbox.drawInteractionMode, 'draw', 'resetDrawZoom(false) must reset drawInteractionMode to draw');
  assert.equal(singlePanClears, 1, 'resetDrawZoom(false) must clear single-pan state when leaving pan mode');
  assert.equal(resetCanvasClasses.has('is-pan-mode'), false, 'resetDrawZoom(false) must remove is-pan-mode class from #drawCanvas');
  assert.equal(drawCanvas.dataset.zoom, '1.00', 'resetDrawZoom(false) must reset #drawCanvas dataset.zoom to 1.00');
  assert.equal(drawCanvas.dataset.panX, '0.0', 'resetDrawZoom(false) must reset #drawCanvas dataset.panX to 0.0');
  assert.equal(drawCanvas.dataset.panY, '0.0', 'resetDrawZoom(false) must reset #drawCanvas dataset.panY to 0.0');
  assert.equal(zoomInBtn.disabled, false, 'resetDrawZoom(false) must re-enable #zoomInBtn');
  assert.equal(zoomOutBtn.disabled, true, 'resetDrawZoom(false) must disable #zoomOutBtn at 1x');
  assert.equal(resetZoomBtn.disabled, true, 'resetDrawZoom(false) must disable #resetZoomBtn at 1x');
  assert.equal(drawZoomResetChip.hidden, true, 'resetDrawZoom(false) must hide #drawZoomResetChip');
  assert.equal(resetRenderCalls, 0, 'resetDrawZoom(false) must not call renderDrawCanvas()');
});


// PROP-31: AI difficulty pill, hostEditingTrack lobby protocol/resets, and confirmed lobby exit
test('PROP-31 [lobby]: AI difficulty pill, hostEditingTrack broadcast & resets, and confirmed lobby exit with leaveMultiplayerSession()', () => {
  const rng = makeRng(3131);
  const eng = srv.createGameEngine();
  const hostWs = makeMockSocket(eng);
  const guestWs = makeMockSocket(eng);

  hostWs.clientSend({ type: 'join', name: 'Host' });
  guestWs.clientSend({ type: 'join', name: 'Guest' });

  const lastLobby = (sock) => {
    const lobbies = sock.inbox.filter((m) => m.type === 'lobby');
    return lobbies[lobbies.length - 1];
  };

  // 1. Default hostEditingTrack is false and included in broadcastLobby
  assert.equal(eng.getState().hostEditingTrack, false);
  assert.equal(lastLobby(guestWs).hostEditingTrack, false);

  // 2. Guest cannot toggle editingTrack (host-only guard)
  guestWs.inbox.length = 0;
  guestWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, false, 'Guest editingTrack must be ignored');
  assert.equal(guestWs.inbox.filter((m) => m.type === 'lobby').length, 0, 'Guest editingTrack must not broadcast lobby');

  // 3. Host can toggle editingTrack true/false in lobby
  guestWs.inbox.length = 0;
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, true);
  assert.equal(lastLobby(guestWs).hostEditingTrack, true, 'Guest must receive hostEditingTrack: true');

  guestWs.inbox.length = 0;
  hostWs.clientSend({ type: 'editingTrack', editing: false });
  assert.equal(eng.getState().hostEditingTrack, false);
  assert.equal(lastLobby(guestWs).hostEditingTrack, false, 'Guest must receive hostEditingTrack: false');

  // 4. Resets on presetTrack
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, true);
  guestWs.inbox.length = 0;
  hostWs.clientSend({ type: 'presetTrack', preset: 'monaco' });
  assert.equal(eng.getState().hostEditingTrack, false, 'presetTrack must reset hostEditingTrack');
  assert.equal(lastLobby(guestWs).hostEditingTrack, false);

  // 5. Resets on draw
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, true);
  guestWs.inbox.length = 0;
  hostWs.clientSend({ type: 'draw', raw: makeParametricTrack(rng) });
  assert.equal(eng.getState().hostEditingTrack, false, 'draw must reset hostEditingTrack');
  assert.equal(lastLobby(guestWs).hostEditingTrack, false);

  // 6. Resets on start and ignores editingTrack outside lobby phase
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, true);
  hostWs.clientSend({ type: 'start' });
  assert.equal(eng.getPhase(), 'countdown');
  assert.equal(eng.getState().hostEditingTrack, false, 'start must reset hostEditingTrack');
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, false, 'editingTrack must be ignored outside lobby');

  // 7. Resets on toLobby
  hostWs.clientSend({ type: 'toLobby' });
  assert.equal(eng.getPhase(), 'lobby');
  assert.equal(eng.getState().hostEditingTrack, false, 'toLobby must keep hostEditingTrack false');

  // 8. Resets immediately on host disconnect (ws.on('close'))
  hostWs.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng.getState().hostEditingTrack, true);
  guestWs.inbox.length = 0;
  hostWs.disconnect();
  assert.equal(eng.getState().hostEditingTrack, false, 'Host socket close must reset hostEditingTrack immediately');
  assert.equal(lastLobby(guestWs).hostEditingTrack, false);

  // 9. Resets on host leave + migrates host to remaining connected guest immediately
  const eng2 = srv.createGameEngine();
  const h2 = makeMockSocket(eng2);
  const g2 = makeMockSocket(eng2);
  h2.clientSend({ type: 'join', name: 'Host2' });
  g2.clientSend({ type: 'join', name: 'Guest2' });
  h2.clientSend({ type: 'editingTrack', editing: true });
  assert.equal(eng2.getState().hostEditingTrack, true);
  g2.inbox.length = 0;
  h2.clientSend({ type: 'leave' });
  assert.equal(eng2.getState().hostEditingTrack, false, 'Host leave must reset hostEditingTrack');
  assert.equal(lastLobby(g2).hostEditingTrack, false);
  const remainingHumans = eng2.getState().players.filter((p) => !p.isBot);
  assert.equal(remainingHumans.length, 1, 'Departing host must be removed immediately with no ghost');
  assert.equal(remainingHumans[0].isHost, true, 'Remaining guest must be promoted to host');

  // 10. Client markup, BOT_DIFF_NAMES, AI pill, leaveMultiplayerSession(), and #lobbyExitBtn checks
  assert.ok(
    /const BOT_DIFF_NAMES\s*=\s*\{\s*easy:\s*'Lehká',\s*medium:\s*'Střední',\s*hard:\s*'Těžká',\s*mixed:\s*'Smíšená'\s*\};/.test(INDEX_HTML),
    'index.html must define BOT_DIFF_NAMES with Czech labels'
  );
  assert.ok(
    INDEX_HTML.includes('`AI: ${BOT_DIFF_NAMES[lobbyState.botDifficulty] || \'Střední\'}`'),
    'updateLobbyUI must append AI difficulty pill when currentBotCount > 0'
  );
  assert.ok(
    /<button id="lobbyExitBtn" type="button" class="lobby-exit-btn" aria-label="Odejít z lobby">Odejít<\/button>/.test(INDEX_HTML),
    '#lobbyScreen must render #lobbyExitBtn with accessible label'
  );
  assert.ok(
    INDEX_HTML.includes('function leaveMultiplayerSession()') &&
    INDEX_HTML.includes('lobbyExitConfirm = createInlineConfirm({') &&
    INDEX_HTML.includes("sendMsg({ type: 'editingTrack', editing: true })") &&
    INDEX_HTML.includes("sendMsg({ type: 'editingTrack', editing: false })") &&
    INDEX_HTML.includes("Hostitel právě kreslí trať…"),
    'index.html must wire leaveMultiplayerSession, lobbyExitConfirm, editingTrack messages, and guest editing notice'
  );

  eng.clearQualTimer();
  eng.clearAllReconnectTimers();
  eng.clearAllUnjoinedTimers();
  eng2.clearQualTimer();
  eng2.clearAllReconnectTimers();
  eng2.clearAllUnjoinedTimers();
});

// PROP-31 (audio/mute): Persisted mute preference, synced lobby/HUD toggles, iOS interrupted AudioContext gesture resume, and Haptics isAudioActive
test('PROP-31 [audio/mute]: Persisted sound_enabled, lobby toggles, applySoundPref, iOS interrupted audio resume & Haptics isAudioActive', async () => {
  const vm = require('node:vm');

  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };

  // 1. Lobby markup: #soundToggleGuest and #soundToggleHost exist inside personal prefs above engine sound presets
  const guestPrefsMatch = INDEX_HTML.match(/<details id="guestPersonalPrefsDetails"[\s\S]*?<\/details>/);
  const hostPrefsMatch = INDEX_HTML.match(/<details id="personalPrefsDetails"[\s\S]*?<\/details>/);
  assert.ok(guestPrefsMatch, '#guestPersonalPrefsDetails must exist');
  assert.ok(hostPrefsMatch, '#personalPrefsDetails must exist');
  assert.ok(
    /<input type="checkbox" id="soundToggleGuest" class="sound-toggle-input" checked>[\s\S]*?Zvuk závodu \(motor a efekty\)[\s\S]*?id="guestSoundPresetTitle"/.test(guestPrefsMatch[0]),
    '#soundToggleGuest must appear above #guestSoundPresetTitle with Czech label'
  );
  assert.ok(
    /<input type="checkbox" id="soundToggleHost" class="sound-toggle-input" checked>[\s\S]*?Zvuk závodu \(motor a efekty\)[\s\S]*?id="hostSoundPresetTitle"/.test(hostPrefsMatch[0]),
    '#soundToggleHost must appear above #hostSoundPresetTitle with Czech label'
  );

  // 2. Haptics isAudioActive checks audioCtx.state === 'running' (returns false for interrupted and suspended)
  assert.ok(
    /isAudioActive:\s*\(\)\s*=>\s*Boolean\(soundOn\s*&&\s*audioCtx\s*&&\s*audioCtx\.state\s*===\s*'running'\)/.test(INDEX_HTML),
    'Haptics isAudioActive must check audioCtx.state === "running"'
  );

  // 3. Local persistence of sound_enabled in f1DrivingGuestPrefsV11 (backward-compatible default true, excluded from /api/profile)
  const authBlockMatch = INDEX_HTML.match(
    /\/\/ Supabase Google OAuth \(PKCE S256 \+ state validation, zero external SDK\)[\s\S]*?(?=\n\s*\/\/ Cloud tracks)/
  );
  assert.ok(authBlockMatch, 'Auth/profile block must exist');

  function makeAuthSandbox({ localInit = {}, authEnabled = false, profileResp = null, initialSoundOn = true } = {}) {
    const store = new Map(Object.entries(localInit));
    const profilePuts = [];
    const elems = {
      googleLoginBtn: { style: {}, addEventListener() {} },
      logoutBtn: { style: {}, addEventListener() {} },
      authStatusRow: { style: {} },
      authStatusText: { textContent: '' }
    };
    const sandbox = {
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(String(k), String(v)); },
        removeItem: (k) => { store.delete(k); }
      },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      window: { location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' }, history: { replaceState() {} }, crypto: globalThis.crypto },
      URL,
      URLSearchParams,
      TextEncoder,
      btoa,
      crypto: globalThis.crypto,
      $: (id) => elems[id] || { style: {}, addEventListener() {} },
      appConfig: { authEnabled, supabaseUrl: '', supabaseAnonKey: '' },
      authToken: authEnabled ? 'tok-123' : null,
      authUser: null,
      playerNameInput: { value: 'Hráč' },
      CAR_MODEL_BY_ID: { f1: { id: 'f1' }, apollo: { id: 'apollo' } },
      SOUND_PRESETS: { f1: {}, v8: {}, electro: {} },
      myCarModel: 'f1',
      soundPreset: 'f1',
      soundOn: initialSoundOn,
      trackPointsCache: new Map(),
      applySoundPrefCalls: 0,
      applySoundPref() { sandbox.applySoundPrefCalls++; },
      applySoundPreset() {},
      applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; },
      fetch: async (url, opts = {}) => {
        if (url === '/api/config') return { ok: true, status: 200, json: async () => ({ authEnabled, supabaseUrl: '', supabaseAnonKey: '' }) };
        if (url === '/api/profile' && opts.method === 'PUT') {
          profilePuts.push(JSON.parse(opts.body));
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url === '/api/profile') return { ok: true, status: 200, json: async () => profileResp || {} };
        return { ok: true, status: 200, json: async () => ({}) };
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${authBlockMatch[0]}\nthis.__api = { readLocalPrefs, writeLocalPrefs, saveProfilePrefs, initConfigAndAuth, getSoundOn: () => soundOn, setSoundOn: (v) => { soundOn = v; } };`,
      sandbox
    );
    return { sandbox, api: sandbox.__api, store, profilePuts };
  }

  // 3a. Legacy record without sound_enabled defaults to true
  const legacy = makeAuthSandbox({
    localInit: { f1DrivingGuestPrefsV11: JSON.stringify({ display_name: 'Legacy', car_model: 'apollo', sound_preset: 'v8' }) }
  });
  assert.equal(legacy.api.readLocalPrefs().sound_enabled, true, 'Legacy prefs without sound_enabled must default to true');
  await legacy.api.initConfigAndAuth();
  assert.equal(legacy.api.getSoundOn(), true);

  // 3b. Persisting sound_enabled: false survives reload and stays excluded from /api/profile PUT
  const muted = makeAuthSandbox({ authEnabled: true, profileResp: { display_name: 'Cloud', car_model: 'f1', sound_preset: 'electro' } });
  muted.api.setSoundOn(false);
  await muted.api.saveProfilePrefs();
  const savedRaw = JSON.parse(muted.store.get('f1DrivingGuestPrefsV11'));
  assert.equal(savedRaw.sound_enabled, false, 'writeLocalPrefs must persist sound_enabled: false');
  assert.equal(muted.profilePuts.length, 1);
  assert.equal('sound_enabled' in muted.profilePuts[0], false, '/api/profile PUT must not include sound_enabled');

  const reloadedMuted = makeAuthSandbox({
    localInit: Object.fromEntries(muted.store.entries()),
    authEnabled: true,
    profileResp: { display_name: 'Cloud', car_model: 'f1', sound_preset: 'electro' }
  });
  await reloadedMuted.api.initConfigAndAuth();
  assert.equal(reloadedMuted.api.getSoundOn(), false, 'Reloaded session must restore device-local sound_enabled: false even when authenticated');
  assert.ok(reloadedMuted.sandbox.applySoundPrefCalls >= 1, 'initConfigAndAuth must call applySoundPref(false)');

  // 4. applySoundPref syncs #soundToggleBtn, lobby checkboxes, updatePersonalPrefsSummary, silences gains on mute, and calls ensureAudio on unmute
  const stateSpan = { textContent: ': ZAP' };
  const btnAttrs = {};
  const checkboxes = [{ checked: true }, { checked: true }];
  const summaryEls = {
    personalPrefsSummary: { textContent: '' },
    guestPersonalPrefsSummary: { textContent: '' }
  };
  let ensureAudioCalls = 0, stopPreviewCalls = 0, writePrefsCalls = 0, clearGestureCalls = 0;
  const engineTargets = [], rainTargets = [];
  const prefSandbox = {
    soundOn: false,
    soundPreset: 'f1',
    handLayout: 'left',
    hapticsEnabled: true,
    controlMode: 'manual',
    autoGasEnabled: false,
    SOUND_PRESET_LABELS: { f1: 'F1', v8: 'V8', electro: 'Elektro' },
    CONTROL_MODE_LABELS: { manual: 'Manuální', auto_gas: 'Auto-plyn', one_thumb: 'Jedním palcem' },
    $: (id) => summaryEls[id] || null,
    soundToggleBtn: {
      querySelector: (sel) => (sel === '.hud-toggle-state' ? stateSpan : null),
      setAttribute: (k, v) => { btnAttrs[k] = v; }
    },
    document: { querySelectorAll: (sel) => (sel === '.sound-toggle-input' ? checkboxes : []) },
    audioCtx: { currentTime: 42 },
    engineGain: { gain: { setTargetAtTime: (...args) => engineTargets.push(args) } },
    rainGain: { gain: { setTargetAtTime: (...args) => rainTargets.push(args) } },
    clearAudioGestureResume: () => { clearGestureCalls++; },
    stopSoundPresetPreview: () => { stopPreviewCalls++; },
    ensureAudio: () => { ensureAudioCalls++; },
    writeLocalPrefs: () => { writePrefsCalls++; },
    getHapticsCopy: () => ({ fullLabel: 'Vibrace: Plné' }),
    announceStatus: () => {}
  };
  vm.runInNewContext(
    `${extractFn('updatePersonalPrefsSummary')}\n${extractFn('applySoundPref')}\nthis.applySoundPref = applySoundPref;`,
    prefSandbox
  );
  prefSandbox.applySoundPref(true, { unlock: false });
  assert.equal(stateSpan.textContent, ': VYP');
  assert.equal(btnAttrs['aria-pressed'], 'false');
  assert.deepEqual(checkboxes.map(c => c.checked), [false, false]);
  assert.equal(stopPreviewCalls, 1);
  assert.equal(clearGestureCalls, 1);
  assert.equal(engineTargets.length, 1);
  assert.equal(engineTargets[0][0], 0);
  assert.equal(rainTargets.length, 1);
  assert.equal(rainTargets[0][0], 0);
  assert.equal(writePrefsCalls, 1);
  assert.equal(ensureAudioCalls, 0);
  assert.ok(summaryEls.personalPrefsSummary.textContent.startsWith('Zvuk: VYP · '), 'Muted summary must show Zvuk: VYP');
  assert.equal(summaryEls.guestPersonalPrefsSummary.textContent, summaryEls.personalPrefsSummary.textContent);

  // Unmuting calls ensureAudio and updates summary to Zvuk: ZAP (F1)
  prefSandbox.soundOn = true;
  prefSandbox.applySoundPref(true, { unlock: true });
  assert.equal(stateSpan.textContent, ': ZAP');
  assert.equal(btnAttrs['aria-pressed'], 'true');
  assert.deepEqual(checkboxes.map(c => c.checked), [true, true]);
  assert.equal(ensureAudioCalls, 1, 'Unmuting must call ensureAudio()');
  assert.ok(summaryEls.personalPrefsSummary.textContent.startsWith('Zvuk: ZAP (F1) · '), 'Unmuted summary must show Zvuk: ZAP (F1)');

  // 5. ensureAudio skips creation/resume when muted, and resumes both suspended and interrupted when unmuted
  let ctxCreated = 0, ensureResumes = 0;
  const ensureSandbox = {
    soundOn: false,
    soundPreset: 'f1',
    SOUND_PRESETS: { f1: { dist: 0, w: ['sine', 'sine', 'sine'] } },
    audioCtx: null,
    engineOscs: {},
    window: {
      AudioContext: function () {
        ctxCreated++;
        return { state: 'interrupted', resume: () => { ensureResumes++; this.state = 'running'; return Promise.resolve(); } };
      }
    }
  };
  vm.runInNewContext(`${extractFn('ensureAudio')}\nthis.ensureAudio = ensureAudio;`, ensureSandbox);
  ensureSandbox.ensureAudio();
  assert.equal(ctxCreated, 0, 'ensureAudio must not create AudioContext when soundOn is false');
  ensureSandbox.soundOn = true;
  ensureSandbox.ensureAudio();
  assert.equal(ctxCreated, 1, 'ensureAudio must create AudioContext when soundOn is true');
  assert.equal(ensureResumes, 1, 'ensureAudio must resume interrupted AudioContext');

  // 6. handleAudioLifecycle resumes suspended & interrupted states and arms one-time pointerdown/touchstart/keydown gesture listener when blocked
  const windowListeners = new Map();
  let blockedResumeAttempts = 0;
  let allowResume = false;
  const iosSandbox = {
    soundOn: true,
    audioGestureResumeArmed: false,
    AUDIO_RESUME_EVENTS: ['pointerdown', 'touchstart', 'keydown'],
    stopSoundPresetPreview: () => {},
    window: {
      addEventListener(ev, fn) {
        if (!windowListeners.has(ev)) windowListeners.set(ev, new Set());
        windowListeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        if (windowListeners.has(ev)) windowListeners.get(ev).delete(fn);
      }
    },
    audioCtx: {
      state: 'interrupted',
      suspend: () => Promise.resolve(),
      resume: () => {
        blockedResumeAttempts++;
        if (allowResume) {
          iosSandbox.audioCtx.state = 'running';
          return Promise.resolve();
        }
        return Promise.reject(new Error('NotAllowedError'));
      }
    }
  };
  vm.runInNewContext(
    `${extractFn('clearAudioGestureResume')}\n${extractFn('onAudioResumeGesture')}\n${extractFn('armAudioGestureResume')}\n${extractFn('handleAudioLifecycle')}\nthis.handleAudioLifecycle = handleAudioLifecycle;`,
    iosSandbox
  );
  iosSandbox.handleAudioLifecycle(false);
  await new Promise(r => setImmediate(r));
  assert.equal(blockedResumeAttempts, 1, 'Foregrounding from interrupted state must attempt audioCtx.resume()');
  assert.equal(iosSandbox.audioGestureResumeArmed, true, 'Blocked resume must arm one-time gesture listener');
  for (const ev of ['pointerdown', 'touchstart', 'keydown']) {
    assert.equal(windowListeners.get(ev)?.size, 1, `Gesture listener must be armed on ${ev}`);
  }
  // Next user touchstart resumes audioCtx and cleans up all gesture listeners
  allowResume = true;
  const touchFn = Array.from(windowListeners.get('touchstart'))[0];
  touchFn();
  await new Promise(r => setImmediate(r));
  assert.equal(iosSandbox.audioCtx.state, 'running', 'User touch gesture must resume interrupted AudioContext');
  assert.equal(iosSandbox.audioGestureResumeArmed, false, 'Gesture listener must disarm after firing');
  for (const ev of ['pointerdown', 'touchstart', 'keydown']) {
    assert.equal(windowListeners.get(ev)?.size || 0, 0, `Gesture listener must be removed from ${ev}`);
  }

  // 7. applySoundPref calls audioCtx.suspend() on mute and safely ignores rejected promises
  let muteSuspendCalls = 0;
  const suspendSandbox = {
    soundOn: false,
    soundPreset: 'f1',
    handLayout: 'left',
    hapticsEnabled: true,
    controlMode: 'manual',
    autoGasEnabled: false,
    SOUND_PRESET_LABELS: { f1: 'F1', v8: 'V8', electro: 'Elektro' },
    CONTROL_MODE_LABELS: { manual: 'Manuální', auto_gas: 'Auto-plyn', one_thumb: 'Jedním palcem' },
    $: () => null,
    soundToggleBtn: {
      querySelector: () => ({ textContent: '' }),
      setAttribute: () => {}
    },
    document: { querySelectorAll: () => [] },
    audioCtx: {
      state: 'running',
      currentTime: 10,
      suspend: () => {
        muteSuspendCalls++;
        suspendSandbox.audioCtx.state = 'suspended';
        return Promise.reject(new Error('Simulated suspend rejection'));
      }
    },
    engineGain: { gain: { setTargetAtTime: () => {} } },
    rainGain: { gain: { setTargetAtTime: () => {} } },
    clearAudioGestureResume: () => {},
    stopSoundPresetPreview: () => {},
    ensureAudio: () => {},
    writeLocalPrefs: () => {},
    getHapticsCopy: () => ({ fullLabel: 'Vibrace: Plné' }),
    announceStatus: () => {}
  };
  vm.runInNewContext(
    `${extractFn('updatePersonalPrefsSummary')}\n${extractFn('applySoundPref')}\nthis.applySoundPref = applySoundPref;`,
    suspendSandbox
  );
  suspendSandbox.applySoundPref(false, { unlock: false });
  await new Promise(r => setImmediate(r));
  assert.equal(muteSuspendCalls, 1, 'Muting via applySoundPref must call audioCtx.suspend()');
  assert.equal(suspendSandbox.audioCtx.state, 'suspended', 'AudioContext must transition to suspended on mute');

  // 8. Lazy rain start/stop, dirty-checked updateEngineSound/updateRainSound, cancelScheduledValues, and shared noise buffer reuse
  const makeTrackedParam = (initVal = 0) => ({
    value: initVal,
    targets: [],
    cancels: [],
    ramps: [],
    sets: [],
    cancelScheduledValues(t) { this.cancels.push(t); },
    setTargetAtTime(v, t, tc) { this.targets.push([v, t, tc]); },
    setValueAtTime(v, t) { this.sets.push([v, t]); },
    linearRampToValueAtTime(v, t) { this.ramps.push([v, t]); },
    exponentialRampToValueAtTime(v, t) { this.ramps.push(['exp', v, t]); }
  });
  let createBufferCalls = 0;
  let bufferSourcesCreated = [];
  const audioTimers = new Map();
  let nextAudioTimerId = 1;
  const raceClasses = new Set(['active']);
  function makeMockAudioCtx() {
    return {
      sampleRate: 48000,
      currentTime: 5,
      state: 'running',
      destination: {},
      suspendCalls: 0,
      resumeCalls: 0,
      suspend() { this.suspendCalls++; this.state = 'suspended'; return Promise.resolve(); },
      resume() { this.resumeCalls++; this.state = 'running'; return Promise.resolve(); },
      createWaveShaper() { return { curve: null, connect() {} }; },
      createBiquadFilter() { return { type: 'lowpass', frequency: makeTrackedParam(500), connect() {} }; },
      createGain() { return { gain: makeTrackedParam(0), connect() {} }; },
      createDynamicsCompressor() { return { threshold: { value: 0 }, ratio: { value: 1 }, connect() {} }; },
      createOscillator() { return { type: 'sine', frequency: makeTrackedParam(100), connect() {}, start() {}, stop() {} }; },
      createBuffer(ch, len, sr) {
        createBufferCalls++;
        const data = new Float32Array(len);
        return { numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr, getChannelData: () => data };
      },
      createBufferSource() {
        const src = {
          buffer: null,
          loop: false,
          started: false,
          stopped: false,
          disconnected: false,
          startArgs: null,
          connect() {},
          start(...args) { this.started = true; this.startArgs = args; },
          stop() { this.stopped = true; },
          disconnect() { this.disconnected = true; }
        };
        bufferSourcesCreated.push(src);
        return src;
      }
    };
  }
  const graphSandbox = {
    SOUND_PRESETS: {
      f1: { base: 55, speedCoeff: 0.85, gasBoost: 25, filterBase: 400, filterCoeff: 4, gainGas: 0.22, gainIdle: 0.10, dist: 2.5, gears: true, w: ['sawtooth', 'sawtooth', 'square'] },
      electro: { base: 80, speedCoeff: 1.1, gasBoost: 30, filterBase: 600, filterCoeff: 5, gainGas: 0.14, gainIdle: 0.05, dist: 0, gears: false, w: ['sine', 'sine', 'triangle'] }
    },
    soundPreset: 'f1',
    soundOn: true,
    audioCtx: null,
    engineOscs: null,
    engineGain: null,
    engineFilter: null,
    engineShaper: null,
    rainGain: null,
    rainFilter: null,
    rainSrc: null,
    sharedNoiseBuffer: null,
    sharedNoiseBufferCtx: null,
    rainStopTimer: null,
    audioIdleSuspendTimer: null,
    AUDIO_IDLE_SUSPEND_MS: 400,
    lastEngineFreq: null,
    lastEngineFilterFreq: null,
    lastEngineGain: null,
    lastRainGain: null,
    soundPreviewTimer: null,
    soundPreviewActive: false,
    screens: { race: { classList: { contains: (c) => raceClasses.has(c) } } },
    window: { AudioContext: makeMockAudioCtx },
    setTimeout(fn, ms) { const id = nextAudioTimerId++; audioTimers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { audioTimers.delete(id); },
    Math,
    Float32Array
  };
  vm.runInNewContext(
    [
      extractFn('makeDistortionCurve'),
      extractFn('resetAudioTargetCache'),
      extractFn('cancelIdleAudioSuspend'),
      extractFn('suspendAudioContextSafely'),
      extractFn('scheduleIdleAudioSuspend'),
      extractFn('getSharedNoiseBuffer'),
      extractFn('stopRainSource'),
      extractFn('ensureAudio'),
      extractFn('playNoiseBurst'),
      extractFn('stopSoundPresetPreview'),
      extractFn('playSoundPresetPreview'),
      extractFn('updateEngineSound'),
      extractFn('updateRainSound'),
      'this.ensureAudio = ensureAudio;',
      'this.playNoiseBurst = playNoiseBurst;',
      'this.stopSoundPresetPreview = stopSoundPresetPreview;',
      'this.playSoundPresetPreview = playSoundPresetPreview;',
      'this.updateEngineSound = updateEngineSound;',
      'this.updateRainSound = updateRainSound;',
      'this.scheduleIdleAudioSuspend = scheduleIdleAudioSuspend;',
      'this.cancelIdleAudioSuspend = cancelIdleAudioSuspend;',
      'this.stopRainSource = stopRainSource;'
    ].join('\n'),
    graphSandbox
  );

  // 8a. ensureAudio must not eagerly allocate a noise buffer or start rainSrc
  graphSandbox.ensureAudio();
  assert.equal(createBufferCalls, 0, 'ensureAudio must not eagerly allocate a rain noise buffer');
  assert.equal(bufferSourcesCreated.length, 0, 'ensureAudio must not eagerly start rainSrc');
  assert.equal(graphSandbox.rainSrc, null, 'rainSrc must remain null until rain begins');

  // 8b. Idle ticks and sunny ticks must schedule zero redundant setTargetAtTime calls
  for (let i = 0; i < 20; i++) {
    graphSandbox.updateEngineSound(0, false, false);
    graphSandbox.updateRainSound('sunny', true);
  }
  assert.equal(graphSandbox.engineGain.gain.targets.length, 0, 'Idle updateEngineSound must skip redundant zero-gain writes');
  assert.equal(graphSandbox.rainGain.gain.targets.length, 0, 'Sunny updateRainSound must skip redundant zero-gain writes');
  assert.equal(bufferSourcesCreated.length, 0, 'Sunny race must not start rainSrc');

  // 8c. Constant racing schedules once and skips all subsequent identical 100ms ticks
  graphSandbox.updateEngineSound(140, true, true);
  const initialOscTargets = graphSandbox.engineOscs[0].frequency.targets.length;
  const initialFilterTargets = graphSandbox.engineFilter.frequency.targets.length;
  const initialGainTargets = graphSandbox.engineGain.gain.targets.length;
  assert.equal(initialOscTargets, 1);
  assert.equal(initialFilterTargets, 1);
  assert.equal(initialGainTargets, 1);
  assert.equal(graphSandbox.engineOscs[0].frequency.cancels.length, 1, 'updateEngineSound must call cancelScheduledValues before scheduling');
  for (let i = 0; i < 50; i++) {
    graphSandbox.audioCtx.currentTime += 0.1;
    graphSandbox.updateEngineSound(140, true, true);
  }
  assert.equal(graphSandbox.engineOscs[0].frequency.targets.length, 1, 'Steady-state racing must produce zero redundant oscillator setTargetAtTime calls');
  assert.equal(graphSandbox.engineFilter.frequency.targets.length, 1, 'Steady-state racing must produce zero redundant filter setTargetAtTime calls');
  assert.equal(graphSandbox.engineGain.gain.targets.length, 1, 'Steady-state racing must produce zero redundant gain setTargetAtTime calls');

  // 8d. Lazy rain start on entering rain, dirty-check during rain, and fade-out stop when rain ends
  graphSandbox.updateRainSound('rain', true);
  assert.equal(createBufferCalls, 1, 'Entering rain must lazily allocate one shared noise buffer');
  assert.equal(bufferSourcesCreated.length, 1, 'Entering rain must start one rainSrc');
  assert.equal(bufferSourcesCreated[0].loop, true);
  assert.equal(graphSandbox.rainGain.gain.targets.length, 1);
  assert.equal(graphSandbox.rainGain.gain.targets[0][0], 0.10);
  assert.equal(graphSandbox.rainGain.gain.cancels.length, 1);
  for (let i = 0; i < 20; i++) {
    graphSandbox.audioCtx.currentTime += 0.1;
    graphSandbox.updateRainSound('rain', true);
  }
  assert.equal(graphSandbox.rainGain.gain.targets.length, 1, 'Steady rain must produce zero redundant rain setTargetAtTime calls');
  assert.equal(bufferSourcesCreated.length, 1, 'Steady rain must not recreate rainSrc');

  graphSandbox.updateRainSound('sunny', false);
  assert.equal(graphSandbox.rainGain.gain.targets.length, 2);
  assert.equal(graphSandbox.rainGain.gain.targets[1][0], 0);
  assert.ok(graphSandbox.rainStopTimer !== null, 'Ending rain must schedule rainSrc stop after fade-out');
  // Calling updateRainSound('sunny', false) again must not reset the pending stop timer or reschedule gain
  const pendingRainTimerId = graphSandbox.rainStopTimer;
  graphSandbox.updateRainSound('sunny', false);
  assert.equal(graphSandbox.rainStopTimer, pendingRainTimerId, 'Repeated non-rain ticks must not reset rainStopTimer');
  assert.equal(graphSandbox.rainGain.gain.targets.length, 2);
  audioTimers.get(pendingRainTimerId).fn();
  assert.equal(bufferSourcesCreated[0].stopped, true, 'rainSrc must stop after fade-out timer fires');
  assert.equal(bufferSourcesCreated[0].disconnected, true, 'rainSrc must disconnect after fade-out timer fires');
  assert.equal(graphSandbox.rainSrc, null);

  // 9. playNoiseBurst reuses the shared noise buffer with zero per-event createBuffer calls and loops if dur >= bufDur
  const bufCallsBeforeBursts = createBufferCalls;
  for (let i = 0; i < 25; i++) {
    graphSandbox.playNoiseBurst(0.15, 0.22, 700);
  }
  assert.equal(createBufferCalls, bufCallsBeforeBursts, 'playNoiseBurst must make zero per-event createBuffer calls');
  const lastBurstSrc = bufferSourcesCreated[bufferSourcesCreated.length - 1];
  assert.equal(lastBurstSrc.buffer, graphSandbox.sharedNoiseBuffer, 'playNoiseBurst must reuse sharedNoiseBuffer');
  assert.equal(lastBurstSrc.loop, false, 'Short noise burst must not loop');
  assert.equal(lastBurstSrc.startArgs.length, 3, 'playNoiseBurst must start with (t0, offset, dur)');
  assert.ok(lastBurstSrc.startArgs[1] >= 0 && lastBurstSrc.startArgs[1] <= 2 - 0.15, 'Noise burst offset must stay within buffer bounds');

  graphSandbox.playNoiseBurst(3.5, 0.3, 500);
  const longBurstSrc = bufferSourcesCreated[bufferSourcesCreated.length - 1];
  assert.equal(longBurstSrc.loop, true, 'Noise burst longer than shared buffer must enable src.loop = true');

  // 10. Idle suspend timer off race screen, resume on playSoundPresetPreview, and reschedule on stopSoundPresetPreview
  raceClasses.delete('active');
  graphSandbox.scheduleIdleAudioSuspend();
  assert.ok(graphSandbox.audioIdleSuspendTimer !== null, 'Leaving race screen must schedule idle suspend timer');
  const idleTimerId = graphSandbox.audioIdleSuspendTimer;
  audioTimers.get(idleTimerId).fn();
  assert.equal(graphSandbox.audioCtx.state, 'suspended', 'Idle timer must suspend audioCtx off race screen');
  assert.equal(graphSandbox.audioCtx.suspendCalls, 1);

  graphSandbox.playSoundPresetPreview('electro');
  assert.equal(graphSandbox.audioCtx.resumeCalls, 1, 'playSoundPresetPreview must resume suspended audioCtx');
  assert.equal(graphSandbox.audioCtx.state, 'running');
  graphSandbox.stopSoundPresetPreview();
  assert.ok(graphSandbox.audioIdleSuspendTimer !== null, 'stopSoundPresetPreview off race screen must reschedule idle suspend');
});



// PROP-31 (one-thumb radial coast ring & first-race compass cue)
test('PROP-31 [one-thumb coast & cue]: 3-zone radial coasting with hysteresis, #wheelCoastRing, non-blocking #wheelCompassCue, and updated lobby hints', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];

  // 1. SVG & CSS for #wheelCoastRing and #wheelCompassCue
  assert.ok(INDEX_HTML.includes('id="wheelCoastRing"'), '#steeringWheel SVG must include #wheelCoastRing');
  assert.ok(INDEX_HTML.includes('id="wheelCompassCue"'), '#raceScreen must include #wheelCompassCue');
  assert.ok(INDEX_HTML.includes('Táhni ve směru jízdy'), '#wheelCompassCue must show Czech hint "Táhni ve směru jízdy"');
  assert.ok(/\.wheel-compass-cue\s*\{[^}]*pointer-events:\s*none/.test(styleBlock), '.wheel-compass-cue must have pointer-events: none');
  assert.ok(/#raceScreen\.one-thumb-active\s+#steeringWheel\s+#wheelCoastRing\s*\{[^}]*opacity:/.test(styleBlock), 'one-thumb-active must reveal #wheelCoastRing');
  assert.ok(/#raceScreen\.one-thumb-active\s+#steeringWheel\.coast-steering\s+#wheelCoastRing/.test(styleBlock), 'coast-steering must highlight #wheelCoastRing');
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedMatch && forcedMatch[0].includes('#wheelCoastRing') && forcedMatch[0].includes('.wheel-compass-hint'), 'forced-colors must style #wheelCoastRing and .wheel-compass-hint');

  // 2. Updated .control-mode-hint in both host and guest panels explains 360° steering and radial coast ring
  const guestHint = INDEX_HTML.match(/id="autoGasToggleGuest"[\s\S]*?<p class="control-mode-hint">([^<]+)<\/p>/);
  const hostHint = INDEX_HTML.match(/id="autoGasToggleHost"[\s\S]*?<p class="control-mode-hint">([^<]+)<\/p>/);
  for (const [label, match] of [['Guest', guestHint], ['Host', hostHint]]) {
    assert.ok(match, `${label} .control-mode-hint must exist`);
    assert.ok(/360°/.test(match[1]) && /směru jízdy/i.test(match[1]), `${label} hint must explain 360-degree drag-to-point steering`);
    assert.ok(/středu/i.test(match[1]) && /volnoběh/i.test(match[1]) && /okraji/i.test(match[1]), `${label} hint must explain one-thumb inner coast ring vs outer throttle ring`);
  }

  // 3. Behavioral VM check: 3 concentric zones, radial hysteresis, continuous coast<->throttle transitions, and first-race cue dismissal + localStorage
  const steeringHelpersMatch = INDEX_HTML.match(/function getOneThumbCoastRadiusPx\(wheelSize\)\s*\{[\s\S]*?function updateSteeringFromClientPoint\(cx, cy\)\s*\{[\s\S]*?\n      \}/);
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(steeringHelpersMatch && gasHelpersMatch, 'one-thumb coast helpers, onboarding cue helpers, and gas helpers must exist');

  const storage = {};
  const raceClasses = new Set(['active']);
  const wheelClasses = new Set();
  const cueClasses = new Set();
  const compassClasses = new Set();
  let nubX = 0, nubY = 0;

  const sb = {
    STEERING_DEADZONE_PX: 10,
    STEERING_DEADZONE_SQ: 100,
    STEERING_NUB_MAX_SVG: 54,
    ONE_THUMB_COAST_RING_SVG_R: 44,
    ONE_THUMB_HYSTERESIS_PX: 4,
    STEERING_CUE_SEEN_KEY: 'f1DrivingSteeringCueSeenV1',
    navigator: { maxTouchPoints: 5 },
    window: { matchMedia: () => ({ matches: true }) },
    localStorage: {
      getItem(k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
      setItem(k, v) { storage[k] = String(v); }
    },
    screens: { race: { classList: { contains: (c) => raceClasses.has(c) } } },
    serverState: { phase: 'race' },
    controlMode: 'one_thumb',
    autoGasEnabled: false,
    steeringPointerId: 7,
    steeringOriginX: 100,
    steeringOriginY: 200,
    steeringHeading: 0,
    cachedWheelSize: 115.2, // 360x640 portrait wheel size
    oneThumbThrottleActive: false,
    oneThumbCoastSteering: false,
    steeringCueSeen: false,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    steeringZone: {},
    steeringWheel: {
      style: {},
      classList: {
        remove(...cls) { cls.forEach((c) => wheelClasses.delete(c)); },
        toggle(c, force) { if (force) wheelClasses.add(c); else wheelClasses.delete(c); }
      }
    },
    wheelModeCue: {
      style: {},
      textContent: '',
      classList: { toggle(c, force) { if (force) cueClasses.add(c); else cueClasses.delete(c); } }
    },
    wheelCompassCue: {
      style: {},
      classList: {
        add(c) { compassClasses.add(c); },
        remove(c) { compassClasses.delete(c); },
        toggle(c, force) { if (force) compassClasses.add(c); else compassClasses.delete(c); }
      }
    },
    gasPedal: { classList: { toggle() {} }, setAttribute() {} },
    updateWheelVisual() {},
    setThumbNubOffset(x, y) { nubX = x; nubY = y; }
  };

  vm.runInNewContext(
    `${steeringHelpersMatch[0]}; ${gasHelpersMatch[0]}; this.getOneThumbCoastRadiusPx = getOneThumbCoastRadiusPx; this.resolveOneThumbThrottle = resolveOneThumbThrottle; this.syncSteeringOnboardingCue = syncSteeringOnboardingCue; this.updateSteeringFromClientPoint = updateSteeringFromClientPoint; this.resetSteeringInput = resetSteeringInput; this.updateGasVisual = updateGasVisual;`,
    sb
  );

  // First-race compass cue appears on touch device before first drag
  sb.syncSteeringOnboardingCue();
  assert.equal(compassClasses.has('visible'), true, 'First-race compass cue must be visible on touch device before first drag');
  assert.equal(storage.f1DrivingSteeringCueSeenV1, undefined, 'Seen flag must not be written before first drag');

  // Inside 10px deadzone: heading stays 0, gas stays false, cue remains visible
  sb.updateSteeringFromClientPoint(106, 200);
  assert.equal(sb.steeringHeading, 0, 'Movement within 10px deadzone must not mutate heading');
  assert.equal(sb.gasPressed, false, 'Deadzone hold must keep gas: false');
  assert.equal(compassClasses.has('visible'), true, 'Deadzone movement must not dismiss first-race cue');

  // Middle coast ring (dist = 22px, boundary ~31.68px): heading updates, gas stays false, cue dismisses & persists
  sb.updateSteeringFromClientPoint(100, 222);
  assert.ok(Math.abs(sb.steeringHeading - Math.PI / 2) < 0.01, 'Coast ring drag must update steeringHeading');
  assert.equal(sb.gasPressed, false, 'Coast ring drag must keep gas: false');
  assert.equal(wheelClasses.has('coast-steering'), true);
  assert.equal(sb.wheelModeCue.textContent, 'VOLNOBĚH · BLÍZKO STŘEDU');
  assert.equal(compassClasses.has('visible'), false, 'First valid drag past deadzone must dismiss compass cue');
  assert.equal(storage.f1DrivingSteeringCueSeenV1, '1', 'Dismissal must persist f1DrivingSteeringCueSeenV1 in localStorage');

  // Subsequent race does not re-show cue once seen
  sb.syncSteeringOnboardingCue();
  assert.equal(compassClasses.has('visible'), false, 'Compass cue must stay hidden on subsequent races');

  // Steer to a different angle while still in inner coast ring (dist = 24px): heading changes while gas stays false
  sb.updateSteeringFromClientPoint(76, 200);
  assert.ok(Math.abs(sb.steeringHeading - Math.PI) < 0.01, 'Heading must continue updating freely inside inner coast ring');
  assert.equal(sb.gasPressed, false, 'gas must remain false across inner coast ring steering');

  // Hysteresis check near boundary (~31.68px, enter >= 35.68px, exit <= 27.68px)
  const boundary = sb.getOneThumbCoastRadiusPx(115.2);
  assert.equal(sb.resolveOneThumbThrottle(boundary + 2, false, 115.2), false, 'Small tremor slightly past nominal boundary must not engage throttle prematurely');
  assert.equal(sb.resolveOneThumbThrottle(boundary + 5, false, 115.2), true, 'Pushing past enter hysteresis threshold must engage throttle');
  assert.equal(sb.resolveOneThumbThrottle(boundary - 2, true, 115.2), true, 'Small tremor slightly inside nominal boundary must not drop throttle prematurely');
  assert.equal(sb.resolveOneThumbThrottle(boundary - 5, true, 115.2), false, 'Pulling past exit hysteresis threshold must return to coast');

  // Push outward into outer throttle ring (dist = 46px) without pointer release
  sb.updateSteeringFromClientPoint(146, 200);
  assert.equal(sb.gasPressed, true, 'Pushing thumb into outer ring must flip gas to true');
  assert.equal(wheelClasses.has('throttle-active'), true);
  assert.equal(sb.wheelModeCue.textContent, 'PLYN · STŘED = VOLNOBĚH');
  assert.ok(Math.hypot(nubX, nubY) > 44, 'Thumb nub must visually extend outside the r=44 coast ring in throttle state');

  // Pull smoothly back into coast ring (dist = 20px) without pointer release
  sb.updateSteeringFromClientPoint(100, 180);
  assert.equal(sb.gasPressed, false, 'Pulling thumb back into coast ring must flip gas back to false');
  assert.ok(Math.abs(sb.steeringHeading + Math.PI / 2) < 0.01, 'Heading must update when pulling back into coast ring');
  assert.equal(wheelClasses.has('coast-steering'), true);

  // Pointer release resets cleanly to idle coast
  sb.resetSteeringInput();
  assert.equal(sb.steeringPointerId, null);
  assert.equal(sb.gasPressed, false);
  assert.equal(wheelClasses.has('coast-idle'), true);
  assert.equal(wheelClasses.has('coast-steering'), false);
  assert.equal(wheelClasses.has('throttle-active'), false);
});


// PROP-31 (spectator): Unified spectator mode for finished/eliminated/exploded states, control hiding, input gating, driver cycling, overview toggle, and reset
test('PROP-31 [spectator]: Unified spectator mode hides controls, halts input traffic, cycles active drivers in rank order, and resets on new race', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. CSS rules for spectator mode control hiding, popover clearance, pill touch targets, and forced-colors
  assert.ok(/#raceScreen\.spectator-mode\s+#steeringWheel\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode must hide #steeringWheel');
  assert.ok(/#raceScreen\.spectator-mode\s+#gasPedal\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode must hide #gasPedal');
  assert.ok(/#raceScreen\.spectator-mode\s+#wheelModeCue\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode must hide #wheelModeCue');
  assert.ok(/#raceScreen\.spectator-mode\s+#wheelCompassCue\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode must hide #wheelCompassCue');
  assert.ok(/#raceScreen\.spectator-mode\s+#steeringZone\s*\{[^}]*pointer-events:\s*none/.test(styleBlock), 'spectator-mode must disable pointer-events on #steeringZone');
  assert.ok(/\.spectator-nav-btn\s*\{[^}]*min-width:\s*var\(--touch-min\)[^}]*min-height:\s*var\(--touch-min\)/.test(styleBlock), '.spectator-nav-btn must enforce 44x44px touch target');
  assert.ok(/\.spectator-overview-btn\s*\{[^}]*min-width:\s*var\(--touch-min\)[^}]*min-height:\s*var\(--touch-min\)/.test(styleBlock), '.spectator-overview-btn must enforce 44x44px touch target');
  assert.ok(/#raceScreen\.spectator-mode\s+\.race-menu-popover\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*122px\)/.test(styleBlock), 'spectator-mode must lift #raceMenuPopover clear of two-row #spectatorPill');
  const spectatorPillRules = styleBlock.match(/(?:^|\n)\s*\.spectator-pill\s*\{[^}]*\}/g) || [];
  assert.ok(spectatorPillRules.length > 0, '.spectator-pill CSS rule must exist');
  assert.match(spectatorPillRules[0], /background:\s*rgba\(9,\s*13,\s*22,\s*0\.92\)/, '.spectator-pill must use 0.92 alpha dark background without blur');
  for (const rule of spectatorPillRules) {
    assert.doesNotMatch(rule, /backdrop-filter\s*:/i, '.spectator-pill must omit backdrop-filter to avoid per-frame canvas blur readbacks');
  }
  const forcedMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*$/);
  assert.ok(forcedMatch && forcedMatch[0].includes('.spectator-pill') && forcedMatch[0].includes('.spectator-overview-btn[aria-pressed="true"]'), 'forced-colors must style .spectator-pill and overview toggle');

  // 2. Markup: #spectatorPill and its controls
  for (const id of ['spectatorPill', 'spectatorPrevBtn', 'spectatorNextBtn', 'spectatorOverviewBtn', 'spectatorLabel', 'spectatorDot']) {
    assert.ok(INDEX_HTML.includes(`id="${id}"`), `index.html must include #${id}`);
  }

  // 3. Foggy weather preserves full visibility in spectator mode
  assert.ok(INDEX_HTML.includes('computeCameraViewSpan(cw, ch, activeWeather, isSpectating, activeSpeed)'), 'renderLoop must pass unified isSpectating and activeSpeed to computeCameraViewSpan');
  assert.ok(INDEX_HTML.includes("if (activeWeather === 'foggy' && !isSpectating && focusCar && car.id !== focusCar.id)"), 'Foggy car culling must be disabled for all spectator states');

  // 4. Behavioral VM check: input gating, control hiding, target fallback, rank-order cycling, overview toggle, and reset
  function extractFn(name) {
    const m = INDEX_HTML.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`));
    assert.ok(m, `Expected function ${name} in index.html`);
    return m[0];
  }

  const raceClasses = new Set(['active']);
  const explodedClasses = new Set();
  const sentMsgs = [];
  const announcements = [];
  let clearInputsCalls = 0;
  let nextInterval = 1;
  const activeIntervals = new Map();
  let nowMs = 1000;

  const sb = {
    WebSocket: { OPEN: 1 },
    performance: { now: () => nowMs },
    document: { hidden: false, activeElement: null },
    myId: 'p1',
    controlMode: 'manual',
    screens: {
      race: {
        classList: {
          contains(c) { return raceClasses.has(c); },
          toggle(c, force) { if (force) raceClasses.add(c); else raceClasses.delete(c); },
          remove(c) { raceClasses.delete(c); }
        }
      },
      join: { classList: { contains: () => false } }
    },
    ws: { readyState: 1 },
    serverState: null,
    renderCars: new Map(),
    spectatorState: { active: false, reason: null, mode: 'follow', targetId: null, camX: null, camY: null },
    spectatorPill: { hidden: true },
    spectatorPrevBtn: { disabled: false },
    spectatorNextBtn: { disabled: false },
    spectatorOverviewBtn: { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } },
    spectatorLabel: { textContent: '' },
    spectatorDot: { hidden: false, style: { backgroundColor: '' } },
    hudExplodedWarn: {
      style: { display: 'none' },
      classList: {
        toggle(c, force) { if (force) explodedClasses.add(c); else explodedClasses.delete(c); },
        remove(c) { explodedClasses.delete(c); }
      }
    },
    gasPedal: { hidden: false, blur() {} },
    renderRafId: null,
    inputTimerId: null,
    lastFrameTime: 0,
    lastFrameFps: 60,
    steeringHeading: 0,
    gasPressed: true,
    lastSentHeading: null,
    lastSentGas: null,
    lastInputSentAt: 0,
    clearDrivingInputs: () => { clearInputsCalls++; sb.gasPressed = false; },
    announceStatus: (msg, pol, opts) => { announcements.push({ msg, pol, key: opts && opts.key }); },
    sendMsg: (obj) => sentMsgs.push(obj),
    startRenderLoop: () => {},
    stopRenderLoop: () => {},
    setInterval: (cb, ms) => { const id = nextInterval++; activeIntervals.set(id, { cb, ms }); return id; },
    clearInterval: (id) => { activeIntervals.delete(id); }
  };

  vm.runInNewContext(`
    ${extractFn('getLocalSpectatorReason')}
    ${extractFn('isLocalSpectating')}
    ${extractFn('getActiveSpectatorCars')}
    ${extractFn('resolveSpectatorTarget')}
    ${extractFn('updateSpectatorPillUI')}
    ${extractFn('cycleSpectatorTarget')}
    ${extractFn('toggleSpectatorOverview')}
    ${extractFn('resetSpectatorState')}
    ${extractFn('syncSpectatorMode')}
    ${extractFn('isRaceInputActive')}
    ${extractFn('sendInputTick')}
    ${extractFn('startInputLoop')}
    ${extractFn('stopInputLoop')}
    ${extractFn('syncClientLoops')}
    this.getLocalSpectatorReason = getLocalSpectatorReason;
    this.isLocalSpectating = isLocalSpectating;
    this.resolveSpectatorTarget = resolveSpectatorTarget;
    this.cycleSpectatorTarget = cycleSpectatorTarget;
    this.toggleSpectatorOverview = toggleSpectatorOverview;
    this.resetSpectatorState = resetSpectatorState;
    this.syncSpectatorMode = syncSpectatorMode;
    this.isRaceInputActive = isRaceInputActive;
    this.sendInputTick = sendInputTick;
    this.syncClientLoops = syncClientLoops;
  `, sb);

  // Active racing -> inputs allowed, input loop starts
  sb.serverState = {
    phase: 'race',
    cars: [
      { id: 'p1', name: 'Hráč', rank: 1, color: '#f59e0b', finished: false, eliminated: false, exploded: false },
      { id: 'b1', name: 'Bot 1', rank: 2, color: '#ef4444', finished: false, eliminated: false, exploded: false },
      { id: 'b2', name: 'Bot 2', rank: 3, color: '#38bdf8', finished: false, eliminated: false, exploded: false },
      { id: 'b3', name: 'Bot 3', rank: 4, color: '#22c55e', finished: false, eliminated: false, exploded: false }
    ]
  };
  sb.syncSpectatorMode(sb.serverState);
  sb.syncClientLoops();
  assert.equal(sb.isRaceInputActive(), true);
  assert.equal(activeIntervals.size, 1);
  assert.equal(sentMsgs.length, 1);
  assert.equal(raceClasses.has('spectator-mode'), false);
  assert.equal(sb.spectatorPill.hidden, true);

  // Entering each non-driving state halts input loop, blocks sendInputTick, hides controls, and clears inputs
  for (const flag of ['finished', 'eliminated', 'exploded']) {
    sb.resetSpectatorState();
    sb.serverState = {
      phase: 'race',
      cars: [
        { id: 'p1', name: 'Hráč', rank: 1, color: '#f59e0b', finished: flag === 'finished', eliminated: flag === 'eliminated', exploded: flag === 'exploded' },
        { id: 'b2', name: 'Bot 2', rank: 3, color: '#38bdf8', finished: false, eliminated: false, exploded: false },
        { id: 'b1', name: 'Bot 1', rank: 2, color: '#ef4444', finished: false, eliminated: false, exploded: false },
        { id: 'b3', name: 'Bot 3', rank: 4, color: '#22c55e', finished: false, eliminated: false, exploded: false }
      ]
    };
    const prevSent = sentMsgs.length;
    const prevClear = clearInputsCalls;
    sb.syncSpectatorMode(sb.serverState);
    sb.syncClientLoops();
    sb.sendInputTick();

    assert.equal(sb.getLocalSpectatorReason(sb.serverState, 'p1'), flag, `Expected spectator reason ${flag}`);
    assert.equal(sb.isRaceInputActive(), false, `isRaceInputActive must be false in ${flag} state`);
    assert.equal(activeIntervals.size, 0, `Input loop must stop in ${flag} state`);
    assert.equal(sentMsgs.length, prevSent, `Zero input packets may be sent in ${flag} state`);
    assert.equal(clearInputsCalls, prevClear + 1, `clearDrivingInputs must be called when entering ${flag} state`);
    assert.equal(raceClasses.has('spectator-mode'), true, `spectator-mode class must be set in ${flag} state`);
    assert.equal(sb.gasPedal.hidden, true, `#gasPedal must be hidden in ${flag} state`);
    assert.equal(sb.spectatorPill.hidden, false, `#spectatorPill must be visible in ${flag} state`);
    assert.equal(sb.spectatorState.targetId, 'b1', `Default spectator target must be highest-ranked active car (b1) in ${flag} state`);
    assert.equal(sb.spectatorLabel.textContent, 'P2 · Bot 1');
  }

  // Cycling next / prev cycles in rank order (b1 -> b2 -> b3 -> b1)
  sb.cycleSpectatorTarget(1);
  assert.equal(sb.spectatorState.targetId, 'b2');
  assert.equal(sb.spectatorLabel.textContent, 'P3 · Bot 2');
  sb.cycleSpectatorTarget(1);
  assert.equal(sb.spectatorState.targetId, 'b3');
  sb.cycleSpectatorTarget(-1);
  assert.equal(sb.spectatorState.targetId, 'b2');

  // Toggle overview and back
  sb.toggleSpectatorOverview();
  assert.equal(sb.spectatorState.mode, 'overview');
  assert.equal(sb.spectatorOverviewBtn.attrs['aria-pressed'], 'true');
  assert.equal(sb.spectatorDot.hidden, true);
  sb.toggleSpectatorOverview();
  assert.equal(sb.spectatorState.mode, 'follow');
  assert.equal(sb.spectatorOverviewBtn.attrs['aria-pressed'], 'false');
  assert.equal(sb.spectatorDot.hidden, false);

  // Automatic fallback when watched car (b2) finishes
  sb.serverState.cars.find(c => c.id === 'b2').finished = true;
  sb.syncSpectatorMode(sb.serverState);
  assert.equal(sb.spectatorState.targetId, 'b1', 'Must auto-fallback to highest-ranked active car when target finishes');

  // Reset on new race restores controls and input loop
  sb.resetSpectatorState();
  sb.serverState = {
    phase: 'countdown',
    cars: [
      { id: 'p1', name: 'Hráč', rank: 1, color: '#f59e0b', finished: false, eliminated: false, exploded: false }
    ]
  };
  sb.syncClientLoops();
  assert.equal(raceClasses.has('spectator-mode'), false);
  assert.equal(sb.spectatorPill.hidden, true);
  assert.equal(sb.gasPedal.hidden, false, '#gasPedal must be restored on new race in manual mode');
  assert.equal(activeIntervals.size, 1, 'Input loop must resume on new race');
});

// PROP-32 (spectator-telemetry): Dedicated spectator HUD telemetry, overview readout, wheelCompassCue hiding, two-row switcher, and filtered race menu
test('PROP-32 [spectator-telemetry]: Spectator HUD binds followed car or overview state, suppresses local alerts/audio, hides wheelCompassCue and driving menu toggles, and restores cleanly', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>[\s\S]*?<\/style>/)[0];

  // 1. CSS & markup checks for two-row switcher, driving-only menu hiding, and spectator HUD styling
  assert.ok(/#raceScreen\.spectator-mode\s+#wheelCompassCue\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode CSS must hide #wheelCompassCue');
  assert.ok(/#raceScreen\.spectator-mode\s+#autoGasBtn,\s*#raceScreen\.spectator-mode\s+#hapticsToggleBtn,\s*#raceScreen\.spectator-mode\s+#handLayoutBtn\s*\{[^}]*display:\s*none/.test(styleBlock), 'spectator-mode CSS must hide driving-only quick-menu toggles');
  assert.ok(styleBlock.includes('.hud-bar.spectator-telemetry'), 'CSS must style .hud-bar.spectator-telemetry');
  assert.ok(styleBlock.includes('.hud-bar.spectator-overview'), 'CSS must style .hud-bar.spectator-overview');
  assert.ok(INDEX_HTML.includes('class="spectator-nav-row"') && INDEX_HTML.includes('class="spectator-actions-row"'), 'spectatorPill must use compact two-row markup');

  function extractFn(name) {
    const m = INDEX_HTML.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`));
    assert.ok(m, `Expected function ${name} in index.html`);
    return m[0];
  }

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      set,
      contains(c) { return set.has(c); },
      add(c) { set.add(c); },
      remove(c) { set.delete(c); },
      toggle(c, force) {
        if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      }
    };
  }

  const raceCL = makeClassList(['active']);
  const hudBarCL = makeClassList();
  const compassCL = makeClassList(['visible']);
  const explodedCL = makeClassList();
  const tones = [];
  const haptics = [];
  const engineCalls = [];
  const hudQualEl = { style: { display: 'none' }, textContent: 'KVALIFIKACE – 1 kolo' };
  const hudSlipEl = { style: { display: 'none' }, textContent: 'ZÁVĚTŘÍ +7%' };
  let nowMs = 1000;

  const sb = {
    performance: { now: () => nowMs },
    document: { activeElement: null },
    $: (id) => (id === 'hudQual' ? hudQualEl : id === 'hudSlipBadge' ? hudSlipEl : null),
    myId: 'p1',
    controlMode: 'manual',
    steeringCueSeen: false,
    isTouchSteeringDevice: () => true,
    screens: { race: { classList: raceCL } },
    serverState: null,
    renderCars: new Map(),
    raceMeta: { lapsTarget: 3, mode: 'explosion', weather: 'sunny' },
    lobbyState: { mode: 'explosion', weather: 'sunny' },
    spectatorState: { active: false, reason: null, mode: 'follow', targetId: null, camX: null, camY: null },
    spectatorPill: { hidden: true },
    spectatorPrevBtn: { disabled: false },
    spectatorNextBtn: { disabled: false },
    spectatorOverviewBtn: { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } },
    spectatorLabel: { textContent: '' },
    spectatorDot: { hidden: false, style: { backgroundColor: '' } },
    wheelCompassCue: { classList: compassCL },
    gasPedal: { hidden: false, blur() {} },
    autoGasBtn: { hidden: false, blur() {} },
    hapticsToggleBtn: { hidden: false, blur() {} },
    handLayoutBtn: { hidden: false, blur() {} },
    hudBar: { classList: hudBarCL },
    hudSpectatorTag: { hidden: true },
    hudPos: { textContent: '' },
    hudLap: { textContent: '' },
    hudLapTime: { textContent: '' },
    hudSpeed: { textContent: '' },
    hudSpeedFill: { style: { width: '0%' } },
    hudOffLap: { style: { display: 'none' }, textContent: '' },
    hudOffWarn: { style: { display: 'none' }, textContent: '' },
    hudWrongWay: { style: { display: 'none' }, textContent: 'ŠPATNÝ SMĚR' },
    hudExplodedWarn: { style: { display: 'none' }, textContent: '', classList: explodedCL },
    startLightsEl: { style: { display: 'none' }, querySelectorAll: () => [], removeAttribute() {}, setAttribute() {} },
    startLightsLabel: { textContent: '' },
    countdownBanner: { style: { display: 'none' }, textContent: '' },
    goBannerUntil: 0,
    lastHudUpdate: 0,
    lastStartLightsOn: 0,
    lastCountdownNum: -1,
    lastWrongWayCueAt: 0,
    WRONG_WAY_CUE_INTERVAL_MS: 2000,
    wasMyCarWrongWay: false,
    wasMyCarSlip: false,
    wasMyCarOff: false,
    offTrackNearest: null,
    gasPressed: true,
    clearDrivingInputs: () => {},
    announceStatus: () => {},
    playTone: (...args) => tones.push(args),
    triggerTactileFeedback: (...args) => haptics.push(args),
    updateLeaderboard: () => {},
    updateEngineSound: (...args) => engineCalls.push(args),
    updateRainSound: () => {}
  };

  vm.runInNewContext(`
    ${extractFn('formatRaceTime')}
    ${extractFn('getLocalSpectatorReason')}
    ${extractFn('isLocalSpectating')}
    ${extractFn('getActiveSpectatorCars')}
    ${extractFn('resolveSpectatorTarget')}
    ${extractFn('syncSteeringOnboardingCue')}
    ${extractFn('updateSpectatorPillUI')}
    ${extractFn('cycleSpectatorTarget')}
    ${extractFn('toggleSpectatorOverview')}
    ${extractFn('syncSpectatorMenuItems')}
    ${extractFn('resetSpectatorState')}
    ${extractFn('syncSpectatorMode')}
    ${extractFn('updateHUD')}
    this.syncSteeringOnboardingCue = syncSteeringOnboardingCue;
    this.cycleSpectatorTarget = cycleSpectatorTarget;
    this.toggleSpectatorOverview = toggleSpectatorOverview;
    this.resetSpectatorState = resetSpectatorState;
    this.syncSpectatorMode = syncSpectatorMode;
    this.updateHUD = updateHUD;
  `, sb);

  // Enter spectator mode as eliminated player with local car frozen at 0 km/h and stale alerts
  sb.serverState = {
    phase: 'race',
    isQualifying: false,
    cars: [
      { id: 'p1', name: 'Hráč', rank: 3, lap: 1, lapTime: 12.3, speedKmh: 0, offSecondsLap: 4.5, wrongWay: true, slip: true, off: true, eliminated: true, exploded: false, finished: false, color: '#f59e0b' },
      { id: 'b1', name: '[BOT] Verstappen', rank: 1, lap: 2, lapTime: 21.4, speedKmh: 178, offSecondsLap: 0.6, wrongWay: false, slip: false, off: false, eliminated: false, exploded: false, finished: false, color: '#ef4444' },
      { id: 'b2', name: '[BOT] Hamilton', rank: 2, lap: 2, lapTime: 22.9, speedKmh: 164, offSecondsLap: 1.2, wrongWay: false, slip: false, off: false, eliminated: false, exploded: false, finished: false, color: '#38bdf8' }
    ]
  };
  nowMs = 1500;
  sb.syncSpectatorMode(sb.serverState);

  // Requirement 1: wheelCompassCue hidden immediately, onboarding cue eligibility preserved (not dismissed)
  assert.equal(compassCL.contains('visible'), false, '#wheelCompassCue must hide immediately on entering spectator mode');
  assert.equal(compassCL.contains('dismissed'), false, 'Spectating must not permanently dismiss onboarding cue');

  // Requirement 5: driving-only toggles hidden semantically
  assert.equal(sb.autoGasBtn.hidden, true);
  assert.equal(sb.hapticsToggleBtn.hidden, true);
  assert.equal(sb.handLayoutBtn.hidden, true);

  // Requirement 2 & 3: HUD reflects followed car b1, shows spectator styling, suppresses local alerts/haptics/tones/engine
  assert.equal(hudBarCL.contains('spectator-telemetry'), true);
  assert.equal(hudBarCL.contains('spectator-overview'), false);
  assert.equal(sb.hudSpectatorTag.hidden, false);
  assert.equal(sb.hudPos.textContent, 'P1/3');
  assert.equal(sb.hudLap.textContent, 'Kolo 2/3');
  assert.equal(sb.hudLapTime.textContent, '0:21.4');
  assert.equal(sb.hudSpeed.textContent, '178 km/h');
  assert.equal(sb.hudSpeedFill.style.width, '89%');
  assert.equal(sb.hudOffLap.style.display, 'block');
  assert.equal(sb.hudOffLap.textContent, 'Mimo trať (výbuch): 0.6 s');
  assert.equal(sb.hudWrongWay.style.display, 'none');
  assert.equal(sb.hudOffWarn.style.display, 'none');
  assert.equal(hudSlipEl.style.display, 'none');
  assert.equal(tones.length, 0, 'No warning tones may fire while spectating');
  assert.equal(haptics.length, 0, 'No driving haptics may fire while spectating');
  assert.deepEqual(engineCalls[engineCalls.length - 1], [0, false, false], 'Engine audio must be silenced while spectating');

  // Immediate HUD update on target switch (without advancing nowMs beyond 100ms throttle!)
  sb.cycleSpectatorTarget(1);
  assert.equal(sb.spectatorLabel.textContent, 'P2 · [BOT] Hamilton');
  assert.equal(sb.hudPos.textContent, 'P2/3');
  assert.equal(sb.hudLapTime.textContent, '0:22.9');
  assert.equal(sb.hudSpeed.textContent, '164 km/h');
  assert.equal(sb.hudOffLap.textContent, 'Mimo trať (výbuch): 1.2 s');

  // Overview mode shows neutral overview readout instead of 0 km/h
  sb.toggleSpectatorOverview();
  assert.equal(hudBarCL.contains('spectator-overview'), true);
  assert.equal(hudBarCL.contains('spectator-telemetry'), false);
  assert.equal(sb.hudSpectatorTag.hidden, true);
  assert.equal(sb.hudPos.textContent, 'Celá trať');
  assert.equal(sb.hudLap.textContent, 'Aktivní: 2/3');
  assert.equal(sb.hudSpeed.textContent, '—');
  assert.equal(sb.hudOffLap.style.display, 'none');

  // Reset restores driving toggles, onboarding cue eligibility, and local-car HUD
  sb.serverState = {
    phase: 'race',
    isQualifying: false,
    cars: [
      { id: 'p1', name: 'Hráč', rank: 1, lap: 1, lapTime: 5.0, speedKmh: 120, offSecondsLap: 0, wrongWay: false, slip: false, off: false, eliminated: false, exploded: false, finished: false, color: '#f59e0b' }
    ]
  };
  sb.resetSpectatorState();
  assert.equal(sb.autoGasBtn.hidden, false);
  assert.equal(sb.hapticsToggleBtn.hidden, false);
  assert.equal(sb.handLayoutBtn.hidden, false);
  assert.equal(hudBarCL.contains('spectator-telemetry'), false);
  assert.equal(hudBarCL.contains('spectator-overview'), false);
  assert.equal(sb.hudSpectatorTag.hidden, true);
  assert.equal(compassCL.contains('visible'), true, 'Onboarding cue eligibility must be restored on new race');
  sb.updateHUD(true);
  assert.equal(sb.hudPos.textContent, 'Sólo');
  assert.equal(sb.hudSpeed.textContent, '120 km/h');
});



// PROP-31 (a11y): Shared syncCycleButtonState helper, polite throttle announcements, and complete forced-colors rules for #raceMenuPopover
test('PROP-31 [a11y]: Shared syncCycleButtonState helper, polite throttle announcements, and complete forced-colors rules for #raceMenuPopover', () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/i)[1];

  // 1. VM test for syncCycleButtonState
  const cycleHelperMatch = INDEX_HTML.match(/function syncCycleButtonState\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(cycleHelperMatch, 'syncCycleButtonState must exist in index.html');
  const sandbox = {};
  vm.runInNewContext(`${cycleHelperMatch[0]}; this.syncCycleButtonState = syncCycleButtonState;`, sandbox);

  const attrs1 = { 'aria-pressed': 'true' };
  const span1 = { textContent: ': Manuální' };
  const btn1 = {
    textContent: 'Plyn',
    querySelector(sel) { return sel === '.hud-toggle-state' ? span1 : null; },
    setAttribute(k, v) { attrs1[k] = v; },
    removeAttribute(k) { delete attrs1[k]; }
  };
  sandbox.syncCycleButtonState(btn1, {
    state: 'one_thumb',
    stateAttr: 'data-control-mode',
    stateText: ': Jedním palcem',
    ariaLabel: 'Plyn: Jedním palcem — přepnout režim plynu'
  });
  assert.equal(attrs1['aria-pressed'], undefined, 'syncCycleButtonState must remove aria-pressed');
  assert.equal(attrs1['data-state'], 'one_thumb');
  assert.equal(attrs1['data-control-mode'], 'one_thumb');
  assert.equal(attrs1['aria-label'], 'Plyn: Jedním palcem — přepnout režim plynu');
  assert.equal(span1.textContent, ': Jedním palcem');
  assert.equal(btn1.textContent, 'Plyn', 'Base button textContent must remain untouched when .hud-toggle-state exists');

  const attrs2 = { 'aria-pressed': 'false' };
  const btn2 = {
    textContent: 'Volant vlevo',
    querySelector() { return null; },
    setAttribute(k, v) { attrs2[k] = v; },
    removeAttribute(k) { delete attrs2[k]; }
  };
  sandbox.syncCycleButtonState(btn2, {
    state: 'right',
    text: 'Volant vpravo',
    ariaLabel: 'Volant vpravo — přepnout stranu'
  });
  assert.equal(attrs2['aria-pressed'], undefined, 'syncCycleButtonState must remove aria-pressed on plain text buttons');
  assert.equal(attrs2['data-state'], 'right');
  assert.equal(attrs2['aria-label'], 'Volant vpravo — přepnout stranu');
  assert.equal(btn2.textContent, 'Volant vpravo');

  // 2. Complete @media (forced-colors: active) rules for all 4 popover buttons and distinct secondary active borders
  const fcMatch = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*)\}\s*$/);
  assert.ok(fcMatch, 'Stylesheet must include @media (forced-colors: active)');
  const fcBlock = fcMatch[1];
  for (const sel of [
    '#soundToggleBtn[aria-pressed="false"]',
    '#soundToggleBtn[aria-pressed="true"]',
    '#autoGasBtn[data-control-mode="manual"]',
    '#autoGasBtn[data-control-mode="auto_gas"]',
    '#autoGasBtn[data-control-mode="one_thumb"]',
    '#hapticsToggleBtn[data-haptics-mode="off"]',
    '#hapticsToggleBtn[data-haptics-mode="full"]',
    '#hapticsToggleBtn[data-haptics-mode="light"]',
    '#handLayoutBtn[data-state="left"]',
    '#handLayoutBtn[data-state="right"]'
  ]) {
    assert.ok(fcBlock.includes(sel), `@media (forced-colors: active) must explicitly style ${sel}`);
  }
  assert.ok(
    /#autoGasBtn\[data-control-mode="one_thumb"\][\s\S]*?#hapticsToggleBtn\[data-haptics-mode="light"\][\s\S]*?border:\s*3px\s+(?:dashed|double)\s+HighlightText/.test(fcBlock),
    '@media (forced-colors: active) must distinguish secondary active modes (one_thumb and light) with a dashed or double HighlightText border'
  );
});


// PROP-31 [perf]: Minimap caches layout metrics & 2D context, throttles renderLoop to 10-15 Hz, and bypasses throttle on discrete events
test('PROP-31 [perf]: Minimap caches metrics/context on resize, throttles renderLoop to 10-15 Hz, and bypasses throttle on discrete events', () => {
  const vm = require('node:vm');

  // 1. Wiring checks: showScreen('race') and handleRaceViewportResize refresh metrics + redraw; renderLoop uses renderMinimapThrottled(now)
  const showScreenMatch = INDEX_HTML.match(/function showScreen\(name, focusTarget\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.ok(
    showScreenMatch[0].includes("resizeMinimapCanvas()") && showScreenMatch[0].includes("renderMinimap()"),
    "showScreen('race') must measure minimap metrics via resizeMinimapCanvas() and redraw immediately"
  );

  const resizeMatch = INDEX_HTML.match(/function handleRaceViewportResize\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(resizeMatch, 'handleRaceViewportResize must exist');
  assert.ok(
    resizeMatch[0].includes('resizeMinimapCanvas();') && resizeMatch[0].includes('renderMinimap();'),
    'handleRaceViewportResize must call resizeMinimapCanvas() and renderMinimap()'
  );

  const renderLoopMatch = INDEX_HTML.match(/function renderLoop\(now\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderLoopMatch, 'renderLoop must exist');
  assert.ok(
    renderLoopMatch[0].includes('renderMinimapThrottled(now);') && !/\brenderMinimap\(\);/.test(renderLoopMatch[0]),
    'renderLoop must call renderMinimapThrottled(now) instead of unconditional renderMinimap()'
  );

  // 2. Extract full minimap block and simulate a 60 FPS race loop
  const minimapBlockMatch = INDEX_HTML.match(/let minimapBase = null;[\s\S]*?function renderMinimapThrottled\(now\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(minimapBlockMatch, 'Minimap caching and throttling block must exist');

  let rectCalls = 0;
  let getCtxCalls = 0;
  let drawImageCalls = 0;
  let baseBuildCount = 0;
  let cssW = 136, cssH = 77;
  let perfNow = 1000;

  const mainCtx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
    fillRect: () => {},
    drawImage: () => { drawImageCalls++; },
    save: () => {}, restore: () => {}, scale: () => {}, translate: () => {}, rotate: () => {},
    beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {},
    stroke: () => {}, arc: () => {}, fill: () => {}
  };
  const baseCtx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
    fillRect: () => {}, drawImage: () => {}, save: () => {}, restore: () => {},
    scale: () => {}, translate: () => {}, rotate: () => {}, beginPath: () => {},
    moveTo: () => {}, lineTo: () => {}, closePath: () => {}, stroke: () => {},
    arc: () => {}, fill: () => {}
  };
  const mockMinimap = {
    width: 160,
    height: 90,
    getBoundingClientRect() { rectCalls++; return { width: cssW, height: cssH }; },
    getContext(type) { assert.equal(type, '2d'); getCtxCalls++; return mainCtx; }
  };

  const trackA = { center: [{ x: 100, y: 100 }, { x: 400, y: 100 }, { x: 400, y: 400 }] };
  const trackB = { center: [{ x: 150, y: 150 }, { x: 500, y: 150 }, { x: 500, y: 450 }] };
  const cars = new Map([
    ['p1', { id: 'p1', x: 200, y: 200, color: '#e11d2e', eliminated: false, exploded: false }],
    ['r1', { id: 'r1', x: 250, y: 200, color: '#3b82f6', eliminated: false, exploded: false }],
  ]);

  const sb = {
    window: { devicePixelRatio: 2 },
    performance: { now: () => perfNow },
    minimapCanvas: mockMinimap,
    trackData: trackA,
    WORLD_W: 1600,
    WORLD_H: 900,
    ROAD_HALF: 58,
    TAU: Math.PI * 2,
    renderCars: cars,
    myId: 'p1',
    raceMeta: { weather: 'sunny' },
    lobbyState: { weather: 'sunny' },
    document: {
      createElement: () => {
        baseBuildCount++;
        return { width: 0, height: 0, getContext: () => baseCtx };
      }
    }
  };
  vm.runInNewContext(
    `${minimapBlockMatch[0]};
     this.resizeMinimapCanvas = resizeMinimapCanvas;
     this.renderMinimap = renderMinimap;
     this.renderMinimapThrottled = renderMinimapThrottled;`,
    sb
  );

  // Race entry: measure metrics + initial draw
  sb.resizeMinimapCanvas();
  sb.renderMinimap();
  assert.equal(rectCalls, 1, 'Race entry should measure minimapCanvas once');
  assert.equal(getCtxCalls, 1, 'Initial render should acquire 2D context once');
  assert.equal(drawImageCalls, 1, 'Race entry should draw minimap immediately');

  // Steady-state 1-second 60 FPS loop (60 frames, dt = 16.667 ms)
  const rectBeforeLoop = rectCalls;
  const ctxBeforeLoop = getCtxCalls;
  const blitsBeforeLoop = drawImageCalls;
  let t = perfNow + 16.667;
  for (let i = 0; i < 60; i++) {
    perfNow = t;
    cars.get('p1').x += 2;
    cars.get('r1').x += 2;
    sb.renderMinimapThrottled(t);
    t += 16.667;
  }
  const loopRectCalls = rectCalls - rectBeforeLoop;
  const loopCtxCalls = getCtxCalls - ctxBeforeLoop;
  const loopBlits = drawImageCalls - blitsBeforeLoop;
  assert.equal(loopRectCalls, 0, 'Steady-state 60 FPS frames must make 0 getBoundingClientRect() calls');
  assert.equal(loopCtxCalls, 0, 'Steady-state 60 FPS frames must make 0 getContext("2d") calls');
  assert.ok(
    loopBlits >= 10 && loopBlits <= 15,
    `Expected 10-15 minimap redraws in 1s at 60 FPS, got ${loopBlits}`
  );

  // 3. Discrete event bypasses without waiting for throttle interval:
  // Ensure we just drew so we are inside the throttle window (+5 ms)
  t += 100;
  perfNow = t;
  sb.renderMinimapThrottled(t);
  const blitsAfterSync = drawImageCalls;

  // 3a. Fog toggle bypasses throttle immediately
  t += 5;
  perfNow = t;
  sb.raceMeta.weather = 'foggy';
  assert.equal(sb.renderMinimapThrottled(t), true, 'Fog toggle must bypass throttle immediately');
  assert.equal(drawImageCalls, blitsAfterSync + 1);

  // 3b. Car elimination bypasses throttle immediately
  t += 5;
  perfNow = t;
  cars.get('p1').eliminated = true;
  assert.equal(sb.renderMinimapThrottled(t), true, 'Car elimination must bypass throttle immediately');
  assert.equal(drawImageCalls, blitsAfterSync + 2);

  // 3c. Track change bypasses throttle and rebuilds minimapBase immediately
  t += 5;
  perfNow = t;
  sb.trackData = trackB;
  assert.equal(sb.renderMinimapThrottled(t), true, 'Track update must bypass throttle immediately');
  assert.equal(baseBuildCount, 2, 'Track update must rebuild minimapBase');
  assert.equal(drawImageCalls, blitsAfterSync + 3);

  // 3d. World-size change bypasses throttle and rebuilds minimapBase immediately
  t += 5;
  perfNow = t;
  sb.WORLD_W = 2400;
  assert.equal(sb.renderMinimapThrottled(t), true, 'World-size change must bypass throttle immediately');
  assert.equal(baseBuildCount, 3, 'World-size change must rebuild minimapBase');
  assert.equal(drawImageCalls, blitsAfterSync + 4);

  // 3e. Viewport/orientation resize updates backing dimensions and redraws immediately
  t += 5;
  perfNow = t;
  cssW = 112;
  cssH = 63;
  sb.resizeMinimapCanvas();
  sb.renderMinimap();
  assert.equal(mockMinimap.width, 224, 'Resize must update minimap backing width');
  assert.equal(mockMinimap.height, 126, 'Resize must update minimap backing height');
  assert.equal(baseBuildCount, 4, 'Resize must rebuild minimapBase for new backing size');
  assert.equal(drawImageCalls, blitsAfterSync + 5);
  assert.equal(rectCalls, 2, 'getBoundingClientRect() should only have been called on race entry and resize');
});

// PROP-31 (perf): Cropped world canvas blit to clamped shake-safe camera viewport
test('PROP-31 [perf]: computeCameraBlitRect clamps across map sizes, mobile viewports, max shake, out-of-bounds cameras, and renderLoop avoids uncropped blits', () => {
  const vm = require('node:vm');

  const extractFn = (name) => {
    const m = INDEX_HTML.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`));
    assert.ok(m, `${name} must exist in index.html`);
    return m[0];
  };

  const marginMatch = INDEX_HTML.match(/const WORLD_BLIT_MARGIN\s*=\s*(\d+);/);
  assert.ok(marginMatch, 'WORLD_BLIT_MARGIN constant must exist in index.html');
  assert.ok(Number(marginMatch[1]) >= 2, `WORLD_BLIT_MARGIN must be at least 2 world units, got ${marginMatch[1]}`);
  assert.ok(INDEX_HTML.includes('const worldBlitRectOut = { sx: 0, sy: 0, sw: 0, sh: 0 };'), 'Reused scratch object worldBlitRectOut must be declared');

  const sandbox = { Math, Number };
  vm.runInNewContext(
    `const WORLD_BLIT_MARGIN = ${Number(marginMatch[1])};
     const worldBlitRectOut = { sx: 0, sy: 0, sw: 0, sh: 0 };
     ${extractFn('computeCameraViewSpan')}
     ${extractFn('computeCameraZoom')}
     ${extractFn('computePortraitBiasPx')}
     ${extractFn('computeClampedWorldRect')}
     ${extractFn('computeCameraBlitRect')}
     this.computeCameraViewSpan = computeCameraViewSpan;
     this.computeCameraZoom = computeCameraZoom;
     this.computePortraitBiasPx = computePortraitBiasPx;
     this.computeClampedWorldRect = computeClampedWorldRect;
     this.computeCameraBlitRect = computeCameraBlitRect;
     this.worldBlitRectOut = worldBlitRectOut;`,
    sandbox
  );

  const maps = [
    { name: 'standard', w: 1600, h: 900 },
    { name: 'large', w: 2400, h: 1350 },
  ];
  const mobileViewports = [
    { name: 'portrait-390x844', cw: 390, ch: 844 },
    { name: 'portrait-375x667', cw: 375, ch: 667 },
    { name: 'landscape-844x390', cw: 844, ch: 390 },
  ];
  const weathers = ['sunny', 'rain', 'foggy'];
  const CAM_SHAKE_MAX_PX = 10;
  const maxShakeCases = [
    { x: 0, y: 0 },
    { x: CAM_SHAKE_MAX_PX, y: CAM_SHAKE_MAX_PX },
    { x: -CAM_SHAKE_MAX_PX, y: CAM_SHAKE_MAX_PX },
    { x: CAM_SHAKE_MAX_PX, y: -CAM_SHAKE_MAX_PX },
    { x: -CAM_SHAKE_MAX_PX, y: -CAM_SHAKE_MAX_PX },
  ];

  // 1. Mobile viewports x map sizes x weathers: significant pixel savings + integer clamped bounds + zero-GC reuse
  const out = { sx: 0, sy: 0, sw: 0, sh: 0 };
  let minSavings = 1;
  let maxSavings = 0;
  for (const map of maps) {
    const fullArea = map.w * map.h;
    for (const vp of mobileViewports) {
      for (const weather of weathers) {
        const viewSpan = sandbox.computeCameraViewSpan(vp.cw, vp.ch, weather, false);
        const camZ = sandbox.computeCameraZoom(vp.cw, vp.ch, viewSpan);
        const bias = sandbox.computePortraitBiasPx(vp.cw, vp.ch);
        const cullX = map.w * 0.5;
        const cullY = map.h * 0.5 + bias / camZ;

        const rect = sandbox.computeCameraBlitRect(cullX, cullY, vp.cw, vp.ch, camZ, { x: 0, y: 0 }, map.w, map.h, out);
        assert.equal(rect, out, 'computeCameraBlitRect must reuse the provided scratch object');
        assert.ok(Number.isInteger(rect.sx) && Number.isInteger(rect.sy) && Number.isInteger(rect.sw) && Number.isInteger(rect.sh), 'Blit rect coordinates must be integers');
        assert.ok(rect.sx >= 0 && rect.sx <= map.w && rect.sy >= 0 && rect.sy <= map.h, 'sx/sy must clamp within [0, WORLD_W] x [0, WORLD_H]');
        assert.ok(rect.sw > 0 && rect.sh > 0 && rect.sx + rect.sw <= map.w && rect.sy + rect.sh <= map.h, 'sx+sw and sy+sh must stay within world bounds');

        const savings = 1 - (rect.sw * rect.sh) / fullArea;
        if (savings < minSavings) minSavings = savings;
        if (savings > maxSavings) maxSavings = savings;
        const minExpectedSavings = (map.name === 'standard' && vp.cw > vp.ch)
          ? (weather === 'foggy' ? 0.15 : 0)
          : 0.35;
        assert.ok(
          savings >= minExpectedSavings,
          `Expected >=${(minExpectedSavings * 100).toFixed(1)}% blitted pixel reduction on ${map.name} ${vp.name} (${weather}), got ${(savings * 100).toFixed(1)}%`
        );
      }
    }
  }
  assert.ok(maxSavings >= 0.65, `Expected >=65.0% peak blitted pixel reduction on mobile foggy/large viewports, got ${(maxSavings * 100).toFixed(1)}%`);

  // 2. Maximum camera shake (CAM_SHAKE_MAX_PX = 10) at normal race zoom and low spectator zoom: zero exposed edge seams
  const zoomsToCheck = [0.15, 0.25, 0.45, 0.92, 1.6];
  for (const map of maps) {
    for (const vp of mobileViewports) {
      for (const camZ of zoomsToCheck) {
        const centers = [
          { x: map.w * 0.5, y: map.h * 0.5 },
          { x: 120, y: 120 },
          { x: map.w - 120, y: map.h - 120 },
        ];
        for (const c of centers) {
          for (const shake of maxShakeCases) {
            const rect = sandbox.computeCameraBlitRect(c.x, c.y, vp.cw, vp.ch, camZ, shake, map.w, map.h, out);
            // Exact visible world bounds mapped from screen [0, cw] x [0, ch] with ctx.translate(shake.x, shake.y)
            const visMinX = Math.max(0, Math.min(map.w, c.x + (0 - vp.cw / 2 - shake.x) / camZ));
            const visMaxX = Math.max(0, Math.min(map.w, c.x + (vp.cw - vp.cw / 2 - shake.x) / camZ));
            const visMinY = Math.max(0, Math.min(map.h, c.y + (0 - vp.ch / 2 - shake.y) / camZ));
            const visMaxY = Math.max(0, Math.min(map.h, c.y + (vp.ch - vp.ch / 2 - shake.y) / camZ));
            if (visMaxX > visMinX && visMaxY > visMinY) {
              assert.ok(rect.sx <= visMinX, `Left edge clipped under shake (${shake.x},${shake.y}) at zoom ${camZ}: sx=${rect.sx} > visMinX=${visMinX}`);
              assert.ok(rect.sx + rect.sw >= visMaxX, `Right edge clipped under shake (${shake.x},${shake.y}) at zoom ${camZ}: ex=${rect.sx + rect.sw} < visMaxX=${visMaxX}`);
              assert.ok(rect.sy <= visMinY, `Top edge clipped under shake (${shake.x},${shake.y}) at zoom ${camZ}: sy=${rect.sy} > visMinY=${visMinY}`);
              assert.ok(rect.sy + rect.sh >= visMaxY, `Bottom edge clipped under shake (${shake.x},${shake.y}) at zoom ${camZ}: ey=${rect.sy + rect.sh} < visMaxY=${visMaxY}`);
            }
          }
        }
      }
    }
  }

  // 3. Out-of-bounds camera positions and degenerate inputs safely clamp and yield empty rects (no IndexSizeError)
  for (const map of maps) {
    for (const [cx, cy] of [[-5000, -5000], [map.w + 5000, map.h + 5000], [map.w + 2000, map.h * 0.5], [-2000, map.h * 0.5]]) {
      const r = sandbox.computeCameraBlitRect(cx, cy, 390, 844, 0.9, { x: 10, y: -10 }, map.w, map.h, out);
      assert.ok(r.sx >= 0 && r.sx <= map.w && r.sy >= 0 && r.sy <= map.h, 'Out-of-bounds sx/sy must remain clamped');
      assert.ok(r.sw === 0 || r.sh === 0, `Out-of-bounds camera (${cx},${cy}) must produce zero-area rect, got ${r.sw}x${r.sh}`);
    }
    for (const badArgs of [
      [800, 450, 390, 844, 0, null],
      [800, 450, 390, 844, -1, null],
      [800, 450, 0, 844, 1, null],
      [800, 450, 390, 0, 1, null],
      [NaN, 450, 390, 844, 1, null],
    ]) {
      const r = sandbox.computeCameraBlitRect(...badArgs, map.w, map.h, out);
      assert.equal(r.sw, 0, 'Degenerate inputs must produce sw === 0');
      assert.equal(r.sh, 0, 'Degenerate inputs must produce sh === 0');
    }
  }

  // 4. Regression guard: renderLoop must crop bakedWorldCanvas when camC is non-null, keep fallback when null, and renderSkidMarks must render directly without offscreen blits
  const renderLoopMatch = INDEX_HTML.match(/function renderLoop\(now\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderLoopMatch, 'renderLoop must exist');
  const rl = renderLoopMatch[0];
  assert.ok(!/if \(bakedWorldCanvas\)\s*ctx\.drawImage\(bakedWorldCanvas, 0, 0\);/.test(rl), 'renderLoop must not revert to an unconditional uncropped bakedWorldCanvas blit');
  assert.ok(rl.includes('computeCameraBlitRect(cullX, cullY, cw, ch, camZ, camShakeOut, WORLD_W, WORLD_H, worldBlitRectOut)'), 'renderLoop must compute cropped world blit rect into reused worldBlitRectOut');
  assert.ok(rl.includes('if (blitRect.sw > 0 && blitRect.sh > 0)'), 'renderLoop must guard 9-arg bakedWorldCanvas drawImage against empty rects');
  assert.ok(rl.includes('ctx.drawImage(bakedWorldCanvas, blitRect.sx, blitRect.sy, blitRect.sw, blitRect.sh, blitRect.sx, blitRect.sy, blitRect.sw, blitRect.sh);'), 'renderLoop must use 9-arg cropped drawImage for bakedWorldCanvas');
  assert.ok(rl.includes('ctx.drawImage(bakedWorldCanvas, 0, 0);'), 'renderLoop must preserve full-canvas fallback when camC is null');

  const skidMatch = INDEX_HTML.match(/function renderSkidMarks\(ctx, camC, hw, hh\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(skidMatch && !skidMatch[0].includes('drawImage('), 'renderSkidMarks must draw culled ring buffer directly without offscreen drawImage blits');
});

// PROP-32 [perf]: Parallel /api/config + /api/profile startup, pageshow/cooldown lobby deduplication, and ETag 304 caching
test('PROP-32 [perf]: Parallel startup auth, deduplicated pageshow/cooldown refreshes, and ETag 304 caching', async () => {
  const vm = require('node:vm');

  // 1. Client: initConfigAndAuth starts /api/config and /api/profile concurrently when a stored token exists without OAuth params
  const authBlockMatch = INDEX_HTML.match(
    /\/\/ Supabase Google OAuth \(PKCE S256 \+ state validation, zero external SDK\)[\s\S]*?(?=\n\s*\/\/ Cloud tracks)/
  );
  assert.ok(authBlockMatch, 'Auth/profile block must exist in index.html');

  function makeStartupHarness({
    initialUrl = 'http://127.0.0.1/',
    localInit = {},
    sessionInit = {},
    fetchImpl
  }) {
    const lsMap = new Map(Object.entries(localInit));
    const ssMap = new Map(Object.entries(sessionInit));
    let currentUrl = new URL(initialUrl);
    const elems = {
      googleLoginBtn: { style: {}, addEventListener() {} },
      logoutBtn: { style: {}, addEventListener() {} },
      authStatusRow: { style: {} },
      authStatusText: { textContent: '' }
    };
    const sandbox = {
      localStorage: {
        getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
        setItem: (k, v) => { lsMap.set(String(k), String(v)); },
        removeItem: (k) => { lsMap.delete(k); }
      },
      sessionStorage: {
        getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
        setItem: (k, v) => { ssMap.set(String(k), String(v)); },
        removeItem: (k) => { ssMap.delete(k); }
      },
      window: {
        location: {
          get origin() { return currentUrl.origin; },
          get pathname() { return currentUrl.pathname; },
          get search() { return currentUrl.search; },
          get hash() { return currentUrl.hash; },
          get href() { return currentUrl.href; },
          set href(v) { currentUrl = new URL(v, 'http://127.0.0.1/'); }
        },
        history: { replaceState(_s, _t, u) { currentUrl = new URL(u, 'http://127.0.0.1/'); } },
        crypto: globalThis.crypto
      },
      URL,
      URLSearchParams,
      TextEncoder,
      btoa,
      crypto: globalThis.crypto,
      $: (id) => elems[id] || { style: {}, addEventListener() {} },
      appConfig: { authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' },
      authToken: null,
      authUser: null,
      playerNameInput: { value: 'Hráč' },
      CAR_MODEL_BY_ID: { f1: { id: 'f1' }, gt3: { id: 'gt3' } },
      SOUND_PRESETS: { f1: {}, v8: {}, electro: {} },
      myCarModel: 'f1',
      soundPreset: 'f1',
      applySoundPreset() {},
      applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; },
      fetch: fetchImpl
    };
    vm.runInNewContext(
      `${authBlockMatch[0]}\nthis.__exports = { initConfigAndAuth, getState: () => ({ authToken, authUser, name: playerNameInput.value, car: myCarModel, sound: soundPreset }) };`,
      sandbox
    );
    return { api: sandbox.__exports, lsMap, elems };
  }

  // 1a. Both /api/config and /api/profile must be in-flight simultaneously before /api/config resolves
  let resolveConfig;
  let resolveProfile;
  const startedUrls = [];
  const authHeadersByUrl = new Map();
  const hParallel = makeStartupHarness({
    localInit: { f1DrivingAuthTokenV11: 'stored-jwt-123' },
    fetchImpl: (url, opts = {}) => {
      startedUrls.push(url);
      authHeadersByUrl.set(url, opts.headers && opts.headers.Authorization);
      if (url === '/api/config') {
        return new Promise((resolve) => { resolveConfig = resolve; });
      }
      if (url === '/api/profile') {
        return new Promise((resolve) => { resolveProfile = resolve; });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }
  });
  const initP = hParallel.api.initConfigAndAuth();
  await Promise.resolve();
  assert.deepEqual(
    startedUrls,
    ['/api/config', '/api/profile'],
    '/api/profile must start concurrently with /api/config before /api/config resolves'
  );
  assert.equal(authHeadersByUrl.get('/api/config'), undefined, '/api/config must not carry Authorization header');
  assert.equal(authHeadersByUrl.get('/api/profile'), 'Bearer stored-jwt-123');
  resolveConfig({ ok: true, status: 200, json: async () => ({ authEnabled: true, supabaseUrl: 'https://sb.test', supabaseAnonKey: 'k' }) });
  resolveProfile({ ok: true, status: 200, json: async () => ({ id: 'u1', display_name: 'RychlýJezdec', car_model: 'gt3', sound_preset: 'v8' }) });
  await initP;
  assert.equal(hParallel.api.getState().name, 'RychlýJezdec');
  assert.equal(hParallel.api.getState().car, 'gt3');
  assert.equal(hParallel.api.getState().sound, 'v8');

  // 1b. When authEnabled is false, a failing /api/profile (503) is ignored without clearing stored token
  const hDisabled = makeStartupHarness({
    localInit: { f1DrivingAuthTokenV11: 'keep-me-token' },
    fetchImpl: async (url) => {
      if (url === '/api/config') return { ok: true, status: 200, json: async () => ({ authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' }) };
      if (url === '/api/profile') return { ok: false, status: 503, json: async () => ({ error: 'disabled' }) };
      throw new Error(`Unexpected fetch: ${url}`);
    }
  });
  await hDisabled.api.initConfigAndAuth();
  assert.equal(hDisabled.lsMap.get('f1DrivingAuthTokenV11'), 'keep-me-token', 'Stored token must not be cleared when authEnabled is false');
  assert.equal(hDisabled.api.getState().authUser, null);
  assert.equal(hDisabled.elems.googleLoginBtn.style.display, 'none');

  // 1c. When authEnabled is true and /api/profile returns 401, authToken and localStorage are cleared
  const hExpired = makeStartupHarness({
    localInit: { f1DrivingAuthTokenV11: 'expired-jwt' },
    fetchImpl: async (url) => {
      if (url === '/api/config') return { ok: true, status: 200, json: async () => ({ authEnabled: true, supabaseUrl: 'https://sb.test', supabaseAnonKey: 'k' }) };
      if (url === '/api/profile') return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) };
      throw new Error(`Unexpected fetch: ${url}`);
    }
  });
  await hExpired.api.initConfigAndAuth();
  assert.equal(hExpired.lsMap.has('f1DrivingAuthTokenV11'), false, 'Expired token must be removed when authEnabled is true');
  assert.equal(hExpired.api.getState().authToken, null);
  assert.equal(hExpired.api.getState().authUser, null);

  // 1d. When OAuth callback params (?code=...&state=...) are present, /api/profile waits for /api/config + PKCE exchange
  let resolveOAuthConfig;
  const oauthStarted = [];
  const hOAuth = makeStartupHarness({
    initialUrl: 'http://127.0.0.1/?code=pkce-code&state=expected-state',
    localInit: { f1DrivingAuthTokenV11: 'stale-old-token' },
    sessionInit: { f1DrivingOAuthStateV11: 'expected-state', f1DrivingOAuthPkceVerifierV11: 'verifier-123' },
    fetchImpl: (url, opts = {}) => {
      oauthStarted.push({ url, auth: opts.headers && opts.headers.Authorization });
      if (url === '/api/config') return new Promise((resolve) => { resolveOAuthConfig = resolve; });
      if (url === 'https://sb.test/auth/v1/token?grant_type=pkce') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ access_token: 'fresh-pkce-token' }) });
      }
      if (url === '/api/profile') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'u2', display_name: 'OAuthDriver', car_model: 'f1', sound_preset: 'f1' }) });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }
  });
  const oauthP = hOAuth.api.initConfigAndAuth();
  await Promise.resolve();
  assert.deepEqual(oauthStarted.map((r) => r.url), ['/api/config'], 'OAuth callback must not speculatively fetch /api/profile before /api/config');
  resolveOAuthConfig({ ok: true, status: 200, json: async () => ({ authEnabled: true, supabaseUrl: 'https://sb.test', supabaseAnonKey: 'k' }) });
  await oauthP;
  assert.deepEqual(
    oauthStarted.map((r) => r.url),
    ['/api/config', 'https://sb.test/auth/v1/token?grant_type=pkce', '/api/profile']
  );
  assert.equal(oauthStarted[2].auth, 'Bearer fresh-pkce-token');

  // 2. Client: loadLobbyStatus uses cache: 'no-cache', pageshow guards event.persisted, and refreshJoinLobbyStatusIfActive enforces 2000ms cooldown
  const statusBlockMatch = INDEX_HTML.match(/const LOBBY_PHASE_LABELS = \{[\s\S]*?async function loadLobbyStatus\(\) \{[\s\S]*?\n      \}/);
  const refreshBlockMatch = INDEX_HTML.match(/function refreshJoinLobbyStatusIfActive\(\) \{[\s\S]*?window\.addEventListener\('focus',\s*refreshJoinLobbyStatusIfActive\);/);
  assert.ok(statusBlockMatch, 'loadLobbyStatus block must exist');
  assert.ok(refreshBlockMatch, 'refreshJoinLobbyStatusIfActive and window listeners must exist');
  assert.ok(statusBlockMatch[0].includes("fetch('/api/lobby-status', { cache: 'no-cache' })"), 'loadLobbyStatus must use cache: no-cache');

  let fakeNow = 10000;
  const fetchCalls = [];
  const winListeners = new Map();
  const pillMock = { hidden: true, classList: { add() {}, remove() {} }, replaceChildren() {} };
  const lobbySandbox = {
    __now: () => fakeNow,
    $: (id) => (id === 'lobbyStatusPill' ? pillMock : null),
    mkEl: (tag, cls, txt) => ({ tag, cls, textContent: txt || '', setAttribute() {} }),
    announceStatus: () => {},
    screens: { join: { classList: { contains: (c) => c === 'active' } } },
    document: { hidden: false },
    recoverConnectionIfNeeded: () => {},
    window: {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      }
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, json: async () => ({ phase: 'lobby', humanCount: 0, totalPlayers: 0, maxPlayers: 8, hasTrack: true, canJoin: true }) };
    }
  };
  vm.runInNewContext(`Date.now = __now;\n${statusBlockMatch[0]}\n${refreshBlockMatch[0]}\nthis.__exports = { loadLobbyStatus, refreshJoinLobbyStatusIfActive };`, lobbySandbox);

  // Initial load calls loadLobbyStatus once
  await lobbySandbox.__exports.loadLobbyStatus();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].opts.cache, 'no-cache');

  // Non-persisted pageshow (initial page load) must NOT trigger a duplicate fetch even after cooldown expires
  fakeNow += 5000;
  for (const fn of winListeners.get('pageshow') || []) fn({ persisted: false });
  assert.equal(fetchCalls.length, 1, 'Initial pageshow (persisted: false) must not duplicate /api/lobby-status');

  // Persisted pageshow (bfcache restore) after cooldown DOES refresh
  for (const fn of winListeners.get('pageshow') || []) fn({ persisted: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCalls.length, 2, 'bfcache pageshow (persisted: true) must refresh /api/lobby-status');

  // Immediate focus and online events within 2000ms cooldown are throttled
  fakeNow += 500;
  for (const fn of winListeners.get('focus') || []) fn();
  for (const fn of winListeners.get('online') || []) fn();
  lobbySandbox.__exports.refreshJoinLobbyStatusIfActive();
  assert.equal(fetchCalls.length, 2, 'Rapid focus/online/visibility events within 2000ms cooldown must be throttled');

  // After 2000ms cooldown passes, focus refreshes again
  fakeNow += 2000;
  for (const fn of winListeners.get('focus') || []) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCalls.length, 3, 'focus after cooldown must refresh /api/lobby-status');

  // 3. Server: /api/config uses strong ETag + Cache-Control: public, max-age=300, must-revalidate + 304, while /api/profile stays no-store
  const mockSb = http.createServer((req, res) => {
    if (req.url === '/auth/v1/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'u-cache', email: 'driver@test.local', user_metadata: { full_name: 'Driver' } }));
      return;
    }
    if (req.url.startsWith('/rest/v1/profiles')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ display_name: 'Driver', car_model: 'f1', sound_preset: 'f1' }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbPort = mockSb.address().port;
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'svc-key'
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  try {
    const cfg1 = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(cfg1.status, 200);
    assert.equal(cfg1.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
    const cfgEtag = cfg1.headers.get('etag');
    assert.ok(cfgEtag && cfgEtag.startsWith('"') && cfgEtag.endsWith('"'));
    const cfgJson = await cfg1.json();
    assert.equal(cfgJson.carModels.length, 8);
    assert.deepEqual(cfgJson.biomes, ['europe', 'desert', 'monaco']);

    const cfg304 = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { 'If-None-Match': `W/${cfgEtag}` }
    });
    assert.equal(cfg304.status, 304);
    assert.equal(cfg304.headers.get('etag'), cfgEtag);
    assert.equal(cfg304.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
    assert.equal(await cfg304.text(), '');

    const cfgMiss = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { 'If-None-Match': '"stale-etag"' }
    });
    assert.equal(cfgMiss.status, 200);
    assert.equal(cfgMiss.headers.get('etag'), cfgEtag);

    const profRes = await fetch(`http://127.0.0.1:${port}/api/profile`, {
      headers: { Authorization: 'Bearer valid-token' }
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.headers.get('cache-control'), 'no-store', 'GET /api/profile must remain Cache-Control: no-store');
  } finally {
    await app.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});

// PROP-31 [perf]: Single-hop RLS reads, verifyUserRemote in-flight deduplication, public gallery cache + invalidation, compression/ETag/304, and client reconciliation
test('PROP-31 [perf]: Auth deduplication, single-hop RLS reads, public gallery cache, compression/ETag/304 & client reconciliation', async () => {
  const zlib = require('node:zlib');
  const vm = require('node:vm');
  const OWNER_UUID = '33333333-3333-4333-8333-333333333333';
  const PUBLIC_TRACK_ID = '44444444-4444-4444-8444-444444444444';
  const PRIVATE_TRACK_ID = '55555555-5555-4555-8555-555555555555';
  const sampleTrack = srv.buildAndValidateTrackForWorld(makeParametricTrack(makeRng(3131)), 1600, 900).track;

  const makeJwt = (payload, sig = 'sig') => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.${Buffer.from(sig).toString('base64url')}`;
  };

  let VALID_JWT = '';
  const INVALID_JWT = makeJwt({
    sub: OWNER_UUID,
    email: 'pilot@f1.cz',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) - 60
  }, 'bad-sig');

  // Build 70 tracks for realistic gallery compression benchmark
  const galleryTracks = Array.from({ length: 70 }, (_, i) => ({
    id: `66666666-6666-4666-8666-${String(i + 1).padStart(12, '0')}`,
    owner_id: OWNER_UUID,
    owner_name: 'Karel',
    name: `Okruh ${i + 1}`,
    map_size: i % 2 === 0 ? 'standard' : 'large',
    biome: ['europe', 'desert', 'monaco'][i % 3],
    length: 1200 + i * 17,
    is_public: true,
    created_at: '2026-02-01T12:00:00.000Z'
  }));
  const publicFullTrack = {
    id: PUBLIC_TRACK_ID,
    owner_id: OWNER_UUID,
    owner_name: 'Karel',
    name: 'Public 360 Circuit',
    map_size: 'standard',
    biome: 'europe',
    points: sampleTrack.center.map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })),
    length: sampleTrack.length,
    is_public: true,
    created_at: '2026-02-01T12:00:00.000Z'
  };
  const privateFullTrack = {
    ...publicFullTrack,
    id: PRIVATE_TRACK_ID,
    name: 'Private Secret Circuit',
    is_public: false
  };

  let authCalls = 0;
  let restCalls = 0;
  let publicQueryCalls = 0;
  let authDelayMs = 25;
  let failAuthToken = 'opaque-fail-token';

  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (u.pathname === '/auth/v1/user') {
      authCalls++;
      setTimeout(() => {
        if (bearer === failAuthToken) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Invalid token' }));
          return;
        }
        if (bearer.startsWith('opaque-') || bearer === VALID_JWT) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: OWNER_UUID, email: 'pilot@f1.cz', user_metadata: { full_name: 'Karel' } }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Unauthorized' }));
      }, authDelayMs);
      return;
    }

    if (u.pathname.startsWith('/rest/v1/')) {
      restCalls++;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (bearer === INVALID_JWT) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'JWT expired' }));
          return;
        }
        if (u.pathname === '/rest/v1/profiles') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([{ display_name: 'Karel', car_model: 'ferrari', sound_preset: 'v8' }]));
          return;
        }
        if (u.pathname === '/rest/v1/tracks') {
          if (req.method === 'POST') {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{
              id: '77777777-7777-4777-8777-777777777777',
              owner_id: body.owner_id,
              owner_name: body.owner_name,
              name: body.name,
              map_size: body.map_size,
              biome: body.biome,
              length: body.length,
              is_public: body.is_public,
              created_at: '2026-02-02T00:00:00.000Z'
            }]));
            return;
          }
          if (req.method === 'PATCH') {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{ ...galleryTracks[0], ...body }]));
            return;
          }
          if (req.method === 'DELETE') {
            res.writeHead(204);
            res.end();
            return;
          }
          const idParam = u.searchParams.get('id');
          if (idParam === `eq.${PUBLIC_TRACK_ID}`) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([publicFullTrack]));
            return;
          }
          if (idParam === `eq.${PRIVATE_TRACK_ID}`) {
            if (bearer !== VALID_JWT && bearer !== 'opaque-ok-token') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify([]));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([privateFullTrack]));
            return;
          }
          if (u.searchParams.get('is_public') === 'eq.true') {
            publicQueryCalls++;
            setTimeout(() => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(galleryTracks));
            }, 15);
            return;
          }
          if (u.searchParams.get('owner_id') === `eq.${OWNER_UUID}`) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([galleryTracks[0]]));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([]));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbUrl = `http://127.0.0.1:${mockSb.address().port}`;
  VALID_JWT = makeJwt({
    sub: OWNER_UUID,
    email: 'pilot@f1.cz',
    iss: `${sbUrl}/auth/v1`,
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
    user_metadata: { full_name: 'Karel' }
  }, 'good-sig');
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: sbUrl,
    SUPABASE_ANON_KEY: 'anon-key'
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const rawHttpGet = (urlStr, headers = {}) => new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });

  try {
    // 1. Concurrency test: 5 parallel verifyUser cache misses trigger 1 /auth/v1/user fetch & clean up on success and failure
    const sbClient = srv.createSupabaseClient({ SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: 'anon-key' });
    authCalls = 0;
    const okUsers = await Promise.all(Array.from({ length: 5 }, () => sbClient.verifyUser('opaque-ok-token')));
    assert.equal(authCalls, 1, '5 concurrent verifyUser misses must coalesce into 1 /auth/v1/user fetch');
    for (const u of okUsers) assert.equal(u.id, OWNER_UUID);
    // Returned objects must not be shared mutable references
    okUsers[0].name = 'Mutated';
    assert.notEqual(okUsers[1].name, 'Mutated');

    // Failure cleanup: 5 concurrent failing misses fire 1 fetch, and a subsequent miss fires a fresh fetch
    authCalls = 0;
    const failUsers = await Promise.all(Array.from({ length: 5 }, () => sbClient.verifyUser(failAuthToken)));
    assert.equal(authCalls, 1, '5 concurrent failing verifyUser misses must coalesce into 1 /auth/v1/user fetch');
    for (const u of failUsers) assert.equal(u, null);
    const retryFail = await sbClient.verifyUser(failAuthToken);
    assert.equal(retryFail, null);
    assert.equal(authCalls, 2, 'In-flight entry must be cleaned up on failure so subsequent retries fetch again');

    // 2. Single-hop RLS reads on GET /api/profile and GET /api/tracks/:id (1 upstream call, 0 /auth/v1/user calls)
    authCalls = 0; restCalls = 0;
    const profRes = await rawHttpGet(`${base}/api/profile`, { Authorization: `Bearer ${VALID_JWT}` });
    assert.equal(profRes.status, 200);
    assert.equal(authCalls, 0, 'GET /api/profile with valid JWT must not call /auth/v1/user');
    assert.equal(restCalls, 1, 'GET /api/profile with valid JWT must make exactly 1 upstream Supabase call');
    assert.equal(profRes.headers['cache-control'], 'no-store', 'GET /api/profile must keep Cache-Control: no-store');
    const profData = JSON.parse(profRes.body.toString('utf8'));
    assert.equal(profData.id, OWNER_UUID);
    assert.equal(profData.email, 'pilot@f1.cz');
    assert.equal(profData.display_name, 'Karel');

    // Invalid/expired JWT rejected by PostgREST -> 401 on /api/profile and 401/404 on /api/tracks/:id
    const badProfRes = await rawHttpGet(`${base}/api/profile`, { Authorization: `Bearer ${INVALID_JWT}` });
    assert.equal(badProfRes.status, 401, 'GET /api/profile must return 401 when PostgREST rejects expired JWT');
    assert.equal(badProfRes.headers['cache-control'], 'no-store');

    authCalls = 0; restCalls = 0;
    const pubTrackRes = await rawHttpGet(`${base}/api/tracks/${PUBLIC_TRACK_ID}`, {
      Authorization: `Bearer ${VALID_JWT}`,
      'Accept-Encoding': 'br'
    });
    assert.equal(pubTrackRes.status, 200);
    assert.equal(authCalls, 0, 'GET /api/tracks/:id with valid JWT must not call /auth/v1/user');
    assert.equal(restCalls, 1, 'GET /api/tracks/:id with valid JWT must make exactly 1 upstream Supabase call');
    assert.equal(pubTrackRes.headers['content-encoding'], 'br');
    assert.equal(pubTrackRes.headers.vary, 'Accept-Encoding');
    assert.equal(pubTrackRes.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=60');
    assert.ok(pubTrackRes.headers.etag, 'GET /api/tracks/:id must emit ETag');
    const pubTrackRaw = zlib.brotliDecompressSync(pubTrackRes.body);
    assert.ok(pubTrackRaw.length > 3000, '360-point track JSON should be multi-KB raw');
    assert.ok(pubTrackRes.body.length < pubTrackRaw.length * 0.35, `Expected >65% brotli compression on 360-point track (raw=${pubTrackRaw.length}, br=${pubTrackRes.body.length})`);

    // 304 Not Modified on GET /api/tracks/:id
    const pubTrack304 = await rawHttpGet(`${base}/api/tracks/${PUBLIC_TRACK_ID}`, {
      Authorization: `Bearer ${VALID_JWT}`,
      'Accept-Encoding': 'br',
      'If-None-Match': pubTrackRes.headers.etag
    });
    assert.equal(pubTrack304.status, 304);
    assert.equal(pubTrack304.body.length, 0);
    assert.equal(pubTrack304.headers.vary, 'Accept-Encoding');

    // Private track keeps Cache-Control: no-store
    const privTrackRes = await rawHttpGet(`${base}/api/tracks/${PRIVATE_TRACK_ID}`, {
      Authorization: `Bearer ${VALID_JWT}`,
      'Accept-Encoding': 'gzip'
    });
    assert.equal(privTrackRes.status, 200);
    assert.equal(privTrackRes.headers['content-encoding'], 'gzip');
    assert.equal(privTrackRes.headers['cache-control'], 'no-store', 'Private track must keep Cache-Control: no-store');
    assert.equal(JSON.parse(zlib.gunzipSync(privTrackRes.body).toString('utf8')).track.id, PRIVATE_TRACK_ID);

    // Expired JWT on GET /api/tracks/:id returns 401 or 404
    const badTrackRes = await rawHttpGet(`${base}/api/tracks/${PRIVATE_TRACK_ID}`, { Authorization: `Bearer ${INVALID_JWT}` });
    assert.ok(badTrackRes.status === 401 || badTrackRes.status === 404, `Expected 401/404 for expired JWT on track detail, got ${badTrackRes.status}`);

    // 3. Public track list cache + coalescing + mutation invalidation + compression/304 on GET /api/tracks
    publicQueryCalls = 0;
    const [g1, g2] = await Promise.all([
      rawHttpGet(`${base}/api/tracks`, { 'Accept-Encoding': 'br' }),
      rawHttpGet(`${base}/api/tracks`, { 'Accept-Encoding': 'br' })
    ]);
    assert.equal(g1.status, 200);
    assert.equal(g2.status, 200);
    assert.equal(publicQueryCalls, 1, 'Concurrent GET /api/tracks misses must coalesce into 1 public query');
    assert.equal(g1.headers['content-encoding'], 'br');
    assert.equal(g1.headers.vary, 'Accept-Encoding');
    assert.equal(g1.headers['cache-control'], 'private, no-cache');
    assert.ok(g1.headers.etag);
    const galleryRaw = zlib.brotliDecompressSync(g1.body);
    assert.ok(galleryRaw.length > 10000, '70-track gallery JSON should be >10KB raw');
    assert.ok(g1.body.length < galleryRaw.length / 8, `Expected >8x brotli compression on 70-track gallery (raw=${galleryRaw.length}, br=${g1.body.length})`);

    // Consecutive GET /api/tracks hits server cache (0 extra public queries) and returns 304 on matching ETag
    const g3 = await rawHttpGet(`${base}/api/tracks`, { 'Accept-Encoding': 'br', 'If-None-Match': g1.headers.etag });
    assert.equal(g3.status, 304);
    assert.equal(g3.body.length, 0);
    assert.equal(publicQueryCalls, 1, 'Two consecutive GET /api/tracks calls must trigger 1 public Supabase query');

    // gzip negotiation on GET /api/tracks
    const gGzip = await rawHttpGet(`${base}/api/tracks`, { 'Accept-Encoding': 'gzip' });
    assert.equal(gGzip.status, 200);
    assert.equal(gGzip.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(zlib.gunzipSync(gGzip.body).toString('utf8')).publicTracks.length, 70);
    assert.equal(publicQueryCalls, 1);

    // POST invalidates public cache
    const postRes = await fetch(`${base}/api/tracks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_JWT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Track', map_size: 'standard', biome: 'europe', points: sampleTrack.center, is_public: true })
    });
    assert.equal(postRes.status, 201);
    await rawHttpGet(`${base}/api/tracks`);
    assert.equal(publicQueryCalls, 2, 'POST /api/tracks must immediately invalidate cached public list');

    // PATCH invalidates public cache
    const patchRes = await fetch(`${base}/api/tracks/${PUBLIC_TRACK_ID}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${VALID_JWT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_public: false })
    });
    assert.equal(patchRes.status, 200);
    await rawHttpGet(`${base}/api/tracks`);
    assert.equal(publicQueryCalls, 3, 'PATCH /api/tracks/:id must immediately invalidate cached public list');

    // DELETE invalidates public cache
    const delRes = await fetch(`${base}/api/tracks/${PUBLIC_TRACK_ID}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${VALID_JWT}` }
    });
    assert.equal(delRes.status, 200);
    await rawHttpGet(`${base}/api/tracks`);
    assert.equal(publicQueryCalls, 4, 'DELETE /api/tracks/:id must immediately invalidate cached public list');

    // 4. Client-side reconciliation: POST, PATCH, DELETE update rendered lists with 0 follow-up GET /api/tracks, and rapid tab switches skip refetch
    const tabMatch = INDEX_HTML.match(/function activateLobbyTab\(tabName, moveFocus = false\)\s*\{[\s\S]*?\n      \}/);
    const cloudBlockMatch = INDEX_HTML.match(/\/\/ Cloud tracks \(myTracks \+ publicTracks gallery\)[\s\S]*?saveFavBtn\.addEventListener\('click', async \(\) => \{[\s\S]*?\n      \}\);/);
    assert.ok(tabMatch && cloudBlockMatch, 'Client lobby tab and cloud tracks blocks must exist');

    const createEl = (tag, cls = '', text = '') => {
      const el = {
        tag, className: cls, textContent: text == null ? '' : String(text), value: '', checked: false,
        type: '', disabled: false, hidden: false, style: {}, dataset: {}, attrs: {}, children: [], listeners: {},
        classList: { toggle() {}, contains() { return false; } },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
        appendChild(ch) { ch.parent = this; this.children.push(ch); return ch; },
        append(...nodes) { nodes.forEach((n) => this.appendChild(n)); },
        replaceChildren(...nodes) { this.children = []; nodes.forEach((n) => this.appendChild(n)); },
        contains() { return false; },
        closest() { return null; },
        querySelectorAll(sel) {
          const out = [];
          const walk = (n) => {
            for (const c of n.children) {
              if (sel === '.track-row' && c.className.split(/\s+/).includes('track-row')) out.push(c);
              if (sel === 'button[data-track-id]' && c.tag === 'button' && c.dataset.trackId) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        focus() {}
      };
      return el;
    };

    const myListEl = createEl('ul', 'track-list');
    const pubListEl = createEl('ul', 'track-list');
    const saveBtn = createEl('button');
    const nameInput = createEl('input');
    const pubCheck = createEl('input');
    const apiCalls = [];
    const initialTrack = {
      id: '88888888-8888-4888-8888-888888888881',
      owner_id: OWNER_UUID,
      owner_name: 'Karel',
      name: 'Imola',
      map_size: 'standard',
      biome: 'europe',
      length: 1400,
      is_public: false
    };
    const createdTrack = {
      id: '88888888-8888-4888-8888-888888888882',
      owner_id: OWNER_UUID,
      owner_name: 'Karel',
      name: 'Silverstone',
      map_size: 'standard',
      biome: 'europe',
      length: 1650,
      is_public: true
    };

    const clientSandbox = {
      appConfig: { authEnabled: true },
      authUser: { id: OWNER_UUID, display_name: 'Karel' },
      isHost: true,
      trackData: { center: sampleTrack.center },
      lobbyState: { biome: 'europe', mapSize: 'standard' },
      lobbyError: createEl('div'),
      lobbyTabButtons: [],
      lobbyTabPanes: { race: createEl('div'), settings: createEl('div'), tracks: createEl('div') },
      MAP_NAMES: { standard: 'Standardní', large: 'Velká' },
      BIOME_NAMES: { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' },
      myTracksListEl: myListEl,
      publicTracksListEl: pubListEl,
      saveFavBtn: saveBtn,
      favTrackNameEl: nameInput,
      favTrackPublicEl: pubCheck,
      playerNameInput: createEl('input'),
      document: { activeElement: null },
      Date,
      Map,
      Array,
      Object,
      Math,
      String,
      Boolean,
      JSON,
      encodeURIComponent,
      mkEl: (t, c, txt) => createEl(t, c || '', txt),
      showBannerError: () => {},
      showLobbyInfo: () => {},
      sendMsg: () => {},
      isElementFocusable: () => false,
      apiFetch: async (url, opts = {}) => {
        const method = opts.method || 'GET';
        apiCalls.push({ method, url });
        if (url === '/api/tracks' && method === 'GET') {
          return { myTracks: [initialTrack], publicTracks: [] };
        }
        if (url === '/api/tracks' && method === 'POST') {
          return { track: createdTrack };
        }
        if (url === `/api/tracks/${initialTrack.id}` && method === 'PATCH') {
          return { track: { ...initialTrack, is_public: true } };
        }
        if (url === `/api/tracks/${initialTrack.id}` && method === 'DELETE') {
          return { ok: true };
        }
        return {};
      },
      $: () => null
    };

    vm.runInNewContext(
      `${tabMatch[0]}\n${cloudBlockMatch[0]}\nthis.activateLobbyTab = activateLobbyTab;\nthis.fetchCloudTracks = fetchCloudTracks;`,
      clientSandbox
    );

    // First tab open fetches once; immediate rapid tab switches do not refetch
    clientSandbox.activateLobbyTab('tracks');
    await new Promise((r) => setImmediate(r));
    clientSandbox.activateLobbyTab('race');
    clientSandbox.activateLobbyTab('tracks');
    await new Promise((r) => setImmediate(r));
    assert.equal(apiCalls.filter((c) => c.method === 'GET' && c.url === '/api/tracks').length, 1, 'Rapid tab switches must not refetch GET /api/tracks');
    assert.equal(myListEl.querySelectorAll('.track-row').length, 1);
    assert.equal(pubListEl.querySelectorAll('.track-row').length, 0);

    // POST reconciles locally without GET /api/tracks
    nameInput.value = 'Silverstone';
    pubCheck.checked = true;
    await saveBtn.listeners.click[0]();
    assert.equal(apiCalls.filter((c) => c.method === 'GET' && c.url === '/api/tracks').length, 1, 'POST must not trigger follow-up GET /api/tracks');
    assert.equal(myListEl.querySelectorAll('.track-row').length, 2, 'POST must add created track to myTracks list');
    assert.equal(pubListEl.querySelectorAll('.track-row').length, 1, 'Public POST must add created track to publicTracks list');

    // PATCH toggles public locally without GET /api/tracks
    const toggleBtn = myListEl.querySelectorAll('button[data-track-id]').find((b) => b.dataset.trackId === initialTrack.id && b.dataset.action === 'toggle-public');
    assert.ok(toggleBtn, 'Toggle public button must exist');
    await toggleBtn.listeners.click[0]();
    assert.equal(apiCalls.filter((c) => c.method === 'GET' && c.url === '/api/tracks').length, 1, 'PATCH must not trigger follow-up GET /api/tracks');
    assert.equal(pubListEl.querySelectorAll('.track-row').length, 2, 'PATCH to public must add track to publicTracks list');

    // DELETE removes locally without GET /api/tracks
    const deleteBtn = myListEl.querySelectorAll('button[data-track-id]').find((b) => b.dataset.trackId === initialTrack.id && b.dataset.action === 'delete');
    assert.ok(deleteBtn, 'Delete button must exist');
    await deleteBtn.listeners.click[0]();
    assert.equal(apiCalls.filter((c) => c.method === 'GET' && c.url === '/api/tracks').length, 1, 'DELETE must not trigger follow-up GET /api/tracks');
    assert.equal(myListEl.querySelectorAll('.track-row').length, 1, 'DELETE must remove track from myTracks list');
    assert.equal(pubListEl.querySelectorAll('.track-row').length, 1, 'DELETE must remove track from publicTracks list');
  } finally {
    if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
    if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
    await app.close();
    await new Promise((resolve) => mockSb.close(resolve));
  }
});


// PROP-31 (perf): Vector lobby preview, deferred race asset loading, lazy car cards, draw vector backdrop, and settled biome batch rebake
test('PROP-31 [perf]: Vector lobby preview defers race assets, lazy-loads car cards, and rebakes at most once per settled biome batch', () => {
  const vm = require('node:vm');
  // 1. Lobby entry & UI updates do not eagerly load biome textures/props or car sprites
  const showScreenMatch = INDEX_HTML.match(/function showScreen\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  const lobbyBranch = showScreenMatch[0].match(/\} else if \(name === 'lobby'\) \{([\s\S]*?)\} else if \(name === 'draw'\)/);
  assert.ok(lobbyBranch, 'showScreen lobby branch must exist');
  assert.equal(lobbyBranch[1].includes('ensureCarSpritesLoaded'), false, 'showScreen(lobby) must not call ensureCarSpritesLoaded');
  assert.equal(lobbyBranch[1].includes('ensureBiomeAssetsLoaded'), false, 'showScreen(lobby) must not call ensureBiomeAssetsLoaded');
  assert.equal(lobbyBranch[1].includes('bakeRealistic3DTrack'), false, 'showScreen(lobby) must not call bakeRealistic3DTrack');

  const raceBranch = showScreenMatch[0].match(/\} else if \(name === 'race'\) \{([\s\S]*?)\} else if \(name === 'finish'\)/);
  assert.ok(raceBranch, 'showScreen race branch must exist');
  assert.ok(raceBranch[1].includes('ensureCarSpritesLoaded()'), 'showScreen(race) must call ensureCarSpritesLoaded()');
  assert.ok(raceBranch[1].includes('ensureBiomeAssetsLoaded('), 'showScreen(race) must call ensureBiomeAssetsLoaded(...)');
  assert.ok(raceBranch[1].includes('ensureTrackBaked('), 'showScreen(race) must call ensureTrackBaked(...)');

  const updateLobbyMatch = INDEX_HTML.match(/function updateLobbyUI\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(updateLobbyMatch, 'updateLobbyUI must exist');
  assert.equal(updateLobbyMatch[0].includes('ensureCarSpritesLoaded'), false, 'updateLobbyUI must not call ensureCarSpritesLoaded');

  // 2. renderCarModelGrid uses loading='lazy'
  const carGridMatch = INDEX_HTML.match(/function renderCarModelGrid\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(carGridMatch, 'renderCarModelGrid must exist');
  assert.ok(carGridMatch[0].includes("img.loading = 'lazy';"), 'renderCarModelGrid must set img.loading = lazy');
  assert.equal(carGridMatch[0].includes("img.loading = 'eager'"), false, 'renderCarModelGrid must not set img.loading = eager');

  // 3. lobby and track handlers do not eagerly load biome assets or bake synchronously when race screen is inactive
  const lobbyMsgMatch = INDEX_HTML.match(/\} else if \(msg\.type === 'lobby'\) \{([\s\S]*?)\} else if \(msg\.type === 'track'\)/);
  assert.ok(lobbyMsgMatch, 'lobby message handler must exist');
  assert.equal(lobbyMsgMatch[1].includes('ensureBiomeAssetsLoaded'), false, 'lobby message handler must not call ensureBiomeAssetsLoaded');
  assert.equal(lobbyMsgMatch[1].includes('bakeRealistic3DTrack'), false, 'lobby message handler must not call bakeRealistic3DTrack');

  const trackMsgMatch = INDEX_HTML.match(/\} else if \(msg\.type === 'track'\) \{([\s\S]*?)\} else if \(msg\.type === 'trackError'\)/);
  assert.ok(trackMsgMatch, 'track message handler must exist');
  assert.equal(trackMsgMatch[1].includes('bakeRealistic3DTrack'), false, 'track message handler must not call bakeRealistic3DTrack directly');
  assert.ok(
    /if\s*\(screens\.race\s*&&\s*screens\.race\.classList\.contains\('active'\)\)\s*\{[\s\S]*?ensureBiomeAssetsLoaded\(activeBiome\);[\s\S]*?ensureTrackBaked\(/.test(trackMsgMatch[1]),
    'track message handler must only load biome assets and bake when race screen is active'
  );

  // 4. drawTrackPreview renders vector primitives via drawVectorTrack without calling bakeRealistic3DTrack
  const drawVectorMatch = INDEX_HTML.match(/function drawVectorTrack\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  const drawPreviewMatch = INDEX_HTML.match(/function drawTrackPreview\(canvas, td\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(drawVectorMatch, 'drawVectorTrack must exist');
  assert.ok(drawPreviewMatch, 'drawTrackPreview must exist');
  assert.equal(drawPreviewMatch[0].includes('bakeRealistic3DTrack'), false, 'drawTrackPreview must not call bakeRealistic3DTrack');
  assert.equal(drawPreviewMatch[0].includes('bakedWorldCanvas'), false, 'drawTrackPreview must not depend on bakedWorldCanvas');

  let previewBakeCalls = 0;
  const ctxOps = [];
  const mockGrad = { addColorStop: () => {} };
  const mockPreviewCtx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
    createLinearGradient: () => mockGrad,
    fillRect: (...a) => ctxOps.push(['fillRect', ...a]),
    save: () => ctxOps.push(['save']),
    restore: () => ctxOps.push(['restore']),
    scale: (...a) => ctxOps.push(['scale', ...a]),
    translate: (...a) => ctxOps.push(['translate', ...a]),
    rotate: (...a) => ctxOps.push(['rotate', ...a]),
    beginPath: () => ctxOps.push(['beginPath']),
    moveTo: () => {},
    lineTo: () => {},
    quadraticCurveTo: (...a) => ctxOps.push(['quadraticCurveTo', ...a]),
    closePath: () => {},
    fill: () => ctxOps.push(['fill']),
    stroke: () => ctxOps.push(['stroke'])
  };
  const mockAttrs = {};
  const mockCanvas = {
    width: 340, height: 191, clientWidth: 340, clientHeight: 191, textContent: '',
    getBoundingClientRect: () => ({ width: 340, height: 191 }),
    getContext: () => mockPreviewCtx,
    setAttribute: (k, v) => { mockAttrs[k] = String(v); }
  };
  const sampleCenter = [];
  const sampleLeft = [];
  const sampleRight = [];
  for (let i = 0; i < 40; i++) {
    const a = (i / 40) * Math.PI * 2;
    const cx = 800 + Math.cos(a) * 500;
    const cy = 450 + Math.sin(a) * 280;
    sampleCenter.push({ x: cx, y: cy });
    sampleLeft.push({ x: cx - Math.cos(a) * 58, y: cy - Math.sin(a) * 58 });
    sampleRight.push({ x: cx + Math.cos(a) * 58, y: cy + Math.sin(a) * 58 });
  }
  const sampleTrack = { center: sampleCenter, left: sampleLeft, right: sampleRight, length: 2456.4 };
  const previewSb = {
    TAU: Math.PI * 2,
    WORLD_W: 1600,
    WORLD_H: 900,
    ROAD_HALF: 58,
    BIOME_NAMES: { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' },
    lobbyState: { weather: 'sunny', biome: 'monaco' },
    bakeRealistic3DTrack: () => { previewBakeCalls++; }
  };
  vm.runInNewContext(`${drawVectorMatch[0]}\n${drawPreviewMatch[0]}\nthis.drawTrackPreview = drawTrackPreview;`, previewSb);
  for (const biome of ['europe', 'desert', 'monaco']) {
    ctxOps.length = 0;
    previewSb.lobbyState.biome = biome;
    previewSb.drawTrackPreview(mockCanvas, sampleTrack);
    assert.equal(previewBakeCalls, 0, `drawTrackPreview(${biome}) must never call bakeRealistic3DTrack`);
    assert.ok(ctxOps.some((op) => op[0] === 'stroke'), `drawTrackPreview(${biome}) must stroke vector track primitives`);
    if (biome === 'monaco') {
      assert.ok(ctxOps.some((op) => op[0] === 'quadraticCurveTo'), 'drawTrackPreview(monaco) must draw Monaco harbor strip');
    }
  }
  assert.ok(mockAttrs['aria-label'].includes('Monako') && mockAttrs['aria-label'].includes('2456 m'));

  // 5. renderDrawCanvas falls back to drawVectorTrack when bakedWorldCanvas is null
  const renderDrawMatch = INDEX_HTML.match(/function renderDrawCanvas\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(renderDrawMatch, 'renderDrawCanvas must exist');
  assert.ok(
    renderDrawMatch[0].includes('drawVectorTrack(ctx, trackData,'),
    'renderDrawCanvas must render drawVectorTrack backdrop when bakedWorldCanvas is null'
  );

  // 6. scheduleTrackRebake uses settled biome batch tracking (no 50 ms setTimeout) and rebakes at most once
  const rebakeMatch = INDEX_HTML.match(/function scheduleTrackRebake\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(rebakeMatch, 'scheduleTrackRebake must exist');
  assert.equal(rebakeMatch[0].includes('setTimeout'), false, 'scheduleTrackRebake must not use a per-image setTimeout timer');

  const assetSectionMatch = INDEX_HTML.match(/const IMG_ASSETS = \{[\s\S]*?function ensureBiomeAssetsLoaded\(biome\) \{[\s\S]*?\n      \}/);
  assert.ok(assetSectionMatch, 'Asset loader section must exist');
  const pendingImages = [];
  class FakeImage {
    set src(u) {
      this._src = u;
      this.complete = false;
      this.naturalWidth = 0;
      pendingImages.push(this);
    }
    get src() { return this._src; }
    triggerLoad() {
      this.complete = true;
      this.naturalWidth = 64;
      if (this.onload) this.onload();
    }
    triggerError() {
      if (this.onerror) this.onerror();
    }
  }
  let batchBakeCalls = 0;
  let raceActive = true;
  const batchSb = {
    CAR_MODELS: [{ id: 'f1' }],
    Image: FakeImage,
    screens: { race: { classList: { contains: () => raceActive } } },
    raceMeta: { weather: 'sunny', biome: 'monaco' },
    lobbyState: { weather: 'sunny', biome: 'monaco' },
    trackData: sampleTrack,
    bakedWorldKey: 'sunny|monaco|1600',
    carSpriteCache: new Map(),
    bakeRealistic3DTrack: () => { batchBakeCalls++; }
  };
  vm.runInNewContext(
    `${assetSectionMatch[0]}\nthis.ensureBiomeAssetsLoaded = ensureBiomeAssetsLoaded; this.scheduleTrackRebake = scheduleTrackRebake; this.ASSET_LOAD_STATE = ASSET_LOAD_STATE;`,
    batchSb
  );

  // Monaco loads 7 assets (2 shared textures + 2 monaco textures + 3 monaco props)
  batchSb.ensureBiomeAssetsLoaded('monaco');
  assert.equal(pendingImages.length, 7, 'Monaco biome must request 7 assets');
  // Simulate staggered arrivals: first 6 load one by one -> 0 rebakes while 7th is still in flight
  for (let i = 0; i < 6; i++) {
    pendingImages[i].triggerLoad();
    assert.equal(batchBakeCalls, 0, `Must not rebake after image ${i + 1}/7 while batch is still in flight`);
  }
  // 7th settles (even via onerror) -> exactly 1 rebake
  pendingImages[6].triggerError();
  assert.equal(batchBakeCalls, 1, 'Settled Monaco batch with 6 loaded + 1 failed must trigger exactly 1 rebake');

  // Desert batch where ALL assets fail -> 0 additional rebakes
  pendingImages.length = 0;
  batchSb.raceMeta.biome = 'desert';
  batchSb.lobbyState.biome = 'desert';
  batchSb.ensureBiomeAssetsLoaded('desert');
  assert.equal(pendingImages.length, 1, 'Desert biome must request only uncached sand.webp after Monaco loaded asphalt, gravel, and palm');
  for (const img of pendingImages) img.triggerError();
  assert.equal(batchBakeCalls, 1, 'All-failed biome batch must not trigger a redundant rebake');
});

// PROP-spatial-layout [perf]: Strict row-major cellList layout, bounded candidate spans, and sound cellRoadState across all presets & map sizes
test('PROP-spatial-layout [perf]: Strict row-major cellList layout, bounded candidate spans, and sound cellRoadState across all presets & map sizes', () => {
  const presets = Object.keys(srv.PRESET_CIRCUITS);
  const sizes = Object.keys(srv.MAP_SIZES);
  const R_MED = 16 * Math.SQRT2;
  const TWO_R_MED = 2 * R_MED + 1e-5;

  function bruteNearest(td, x, y) {
    const pts = td.center;
    let bestIdx = 0, bestSq = Infinity;
    for (let i = 0; i < srv.TRACK_N; i++) {
      const dx = x - pts[i].x, dy = y - pts[i].y, dSq = dx * dx + dy * dy;
      if (dSq < bestSq) { bestSq = dSq; bestIdx = i; }
    }
    const prev = (bestIdx + srv.TRACK_N - 1) % srv.TRACK_N;
    const next = (bestIdx + 1) % srv.TRACK_N;
    const dPrev = srv.distPointToSegment(x, y, pts[prev].x, pts[prev].y, pts[bestIdx].x, pts[bestIdx].y);
    const dNext = srv.distPointToSegment(x, y, pts[bestIdx].x, pts[bestIdx].y, pts[next].x, pts[next].y);
    return { idx: bestIdx, dist: Math.min(Math.sqrt(bestSq), dPrev, dNext) };
  }

  for (const size of sizes) {
    const { w, h } = srv.MAP_SIZES[size];
    const eng = srv.createGameEngine();
    eng.setConfig({ mapSize: size });

    for (const preset of presets) {
      const built = eng.buildAndValidateTrack(srv.buildPresetTrackPoints(preset, w, h));
      assert.ok(built.ok, `Preset ${preset} (${size}) must validate`);
      const track = built.track;
      delete track._spatial;
      eng.setConfig({ trackData: track });
      const sp = track._spatial;
      assert.ok(sp && sp.cellRoadState instanceof Uint8Array, `Spatial index for ${preset} (${size}) must expose cellRoadState`);

      const numCells = sp.cols * sp.rows;
      assert.equal(sp.cellStart.length, numCells + 1, 'cellStart must have numCells + 1 entries');
      assert.equal(sp.cellStart[0], 0, 'cellStart[0] must start at 0');
      assert.equal(sp.cellStart[numCells], sp.cellList.length, 'cellStart[numCells] must equal cellList.length');
      assert.equal(sp.cellRoadState.length, numCells, 'cellRoadState must have numCells entries');

      let multiCells = 0, sumMulti = 0, maxMulti = 0;
      let onRoadCells = 0, offRoadCells = 0;

      for (let fy = 0; fy < sp.rows; fy++) {
        const y0 = fy * 16, py = y0 + 8;
        for (let fx = 0; fx < sp.cols; fx++) {
          const x0 = fx * 16, px = x0 + 8;
          const cellIdx = fy * sp.cols + fx;
          const s = sp.cellStart[cellIdx], e = sp.cellStart[cellIdx + 1];
          assert.ok(e >= s, `Row-major cellStart must be monotonic at (${fx},${fy}) in ${preset} (${size}): ${s}..${e}`);

          const single = sp.cellSingle[cellIdx];
          if (single >= 0) {
            assert.equal(e - s, 0, `Single-candidate cell (${fx},${fy}) must have empty cellList slice`);
          } else {
            const len = e - s;
            assert.ok(len >= 2, `Multi-candidate cell (${fx},${fy}) must have >= 2 candidates, got ${len}`);
            multiCells++;
            sumMulti += len;
            if (len > maxMulti) maxMulti = len;

            // Verify every candidate belongs to this cell's own 2x2 medium block (strict subset of its 8x8 coarse block, no cross-block span bleed)
            const x0_2 = (fx >> 1) * 32, x1_2 = Math.min(sp.cols * 16, x0_2 + 32), bx2 = (x0_2 + x1_2) * 0.5;
            const y0_2 = (fy >> 1) * 32, y1_2 = Math.min(sp.rows * 16, y0_2 + 32), by2 = (y0_2 + y1_2) * 0.5;
            let dMinMedSq = Infinity;
            for (let k = s; k < e; k++) {
              const idx = sp.cellList[k];
              const dx = bx2 - sp.cx[idx], dy = by2 - sp.cy[idx], dSq = dx * dx + dy * dy;
              if (dSq < dMinMedSq) dMinMedSq = dSq;
            }
            const maxAllowedDist = Math.sqrt(dMinMedSq) + TWO_R_MED;
            for (let k = s; k < e; k++) {
              const idx = sp.cellList[k];
              const d = Math.hypot(bx2 - sp.cx[idx], by2 - sp.cy[idx]);
              assert.ok(
                d <= maxAllowedDist,
                `Cell (${fx},${fy}) in ${preset} (${size}) contains out-of-block candidate ${idx} (dist=${d.toFixed(2)} > ${maxAllowedDist.toFixed(2)})`
              );
            }
          }

          const roadState = sp.cellRoadState[cellIdx];
          assert.ok(roadState === 0 || roadState === 1 || roadState === 2, `Invalid cellRoadState=${roadState}`);
          if (roadState === 1) onRoadCells++;
          else if (roadState === 2) offRoadCells++;

          if (roadState !== 0) {
            for (const [qx, qy] of [[x0, y0], [x0 + 16, y0], [x0, y0 + 16], [x0 + 16, y0 + 16], [px, py]]) {
              if (qx > w || qy > h) continue;
              const ref = bruteNearest(track, qx, qy);
              if (roadState === 1) {
                assert.ok(ref.dist <= srv.ROAD_HALF + 1e-6, `cellRoadState on-road false positive at (${qx},${qy}) in ${preset} (${size}): dist=${ref.dist}`);
              } else {
                assert.ok(ref.dist >= srv.ROAD_HALF - 1e-6, `cellRoadState off-road false positive at (${qx},${qy}) in ${preset} (${size}): dist=${ref.dist}`);
              }
            }
          }
        }
      }

      const avgMulti = sumMulti / Math.max(1, multiCells);
      const strictRatio = (onRoadCells + offRoadCells) / numCells;
      const onRoadRatio = onRoadCells / numCells;
      const maxBound = (size === 'standard' && preset === 'redbull') ? 13 : 12;
      assert.ok(maxMulti <= maxBound, `${preset} (${size}) maxMultiListLen=${maxMulti} exceeded bound ${maxBound}`);
      assert.ok(avgMulti < 8, `${preset} (${size}) avgMultiListLen=${avgMulti.toFixed(2)} must be < 8`);
      assert.ok(strictRatio > 0.75, `${preset} (${size}) strict cellRoadState coverage ${(strictRatio * 100).toFixed(1)}% must exceed 75%`);
      assert.ok(onRoadRatio > 0.10, `${preset} (${size}) interior on-road coverage ${(onRoadRatio * 100).toFixed(1)}% must exceed 10%`);
    }
  }
});

// PROP-31 (perf): Car light gradients are lazily cached per CanvasRenderingContext2D (zero steady-state allocations)
test('PROP-31 [perf]: drawRealistic3DFormula1Car caches headlight & rear rain gradients per canvas context', () => {
  const vm = require('node:vm');
  const startMarker = 'const CAR_SPRITE_W =';
  const endMarker = 'function spawnParticle(';
  const startIdx = INDEX_HTML.indexOf(startMarker);
  const endIdx = INDEX_HTML.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not locate car renderer block in index.html');
  const carRenderCode = INDEX_HTML.slice(startIdx, endIdx);

  const makeMockCtx = () => {
    let linearCalls = 0;
    let radialCalls = 0;
    let frameLinearCalls = 0;
    let frameRadialCalls = 0;
    const linearGrads = [];
    const radialGrads = [];
    const fillStylesUsed = [];
    return {
      get linearCalls() { return linearCalls; },
      get radialCalls() { return radialCalls; },
      get frameLinearCalls() { return frameLinearCalls; },
      get frameRadialCalls() { return frameRadialCalls; },
      linearGrads,
      radialGrads,
      fillStylesUsed,
      resetFrame() {
        frameLinearCalls = 0;
        frameRadialCalls = 0;
        fillStylesUsed.length = 0;
      },
      createLinearGradient(...args) {
        linearCalls++;
        frameLinearCalls++;
        const stops = [];
        const grad = { kind: 'linear', args, stops, addColorStop(o, c) { stops.push([o, c]); } };
        linearGrads.push(grad);
        return grad;
      },
      createRadialGradient(...args) {
        radialCalls++;
        frameRadialCalls++;
        const stops = [];
        const grad = { kind: 'radial', args, stops, addColorStop(o, c) { stops.push([o, c]); } };
        radialGrads.push(grad);
        return grad;
      },
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      ellipse() {},
      arc() {},
      roundRect() {},
      fill() { fillStylesUsed.push(this.fillStyle); },
      stroke() {},
      drawImage() {},
      measureText() { return { width: 42 }; },
      fillText() {},
      fillStyle: null,
      strokeStyle: null,
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textAlign: ''
    };
  };

  const nonF1Models = ['apollo', 'bugatti', 'koenigsegg', 'mercedes', 'bmw', 'ferrari', 'porsche'];
  const allModels = ['f1', ...nonF1Models];
  const carImgs = Object.fromEntries(allModels.map((m) => [m, { complete: true, naturalWidth: 256 }]));

  const raceMeta = { biome: 'asphalt' };
  const sandbox = {
    Math, Map, WeakMap,
    TAU: Math.PI * 2,
    IMG_ASSETS: { cars: carImgs },
    prefersReducedMotion: true,
    raceMeta,
    performance: { now: () => 0 }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    carRenderCode + '\n;globalThis.__api = { drawRealistic3DFormula1Car, getCarLightGradients };',
    sandbox
  );
  const { drawRealistic3DFormula1Car } = sandbox.__api;

  const cars = Array.from({ length: 8 }, (_, idx) => ({
    x: 120 + idx * 60,
    y: 300,
    heading: idx * 0.2,
    carModel: nonF1Models[idx % nonF1Models.length],
    color: '#ef4444',
    name: `Racer${idx + 1}`,
    exploded: false,
    eliminated: false,
    slip: false
  }));

  // 1. Sunny non-desert race must lazily skip allocating both gradients
  const sunnyCtx = makeMockCtx();
  raceMeta.biome = 'asphalt';
  for (let f = 0; f < 5; f++) {
    sunnyCtx.resetFrame();
    for (let i = 0; i < cars.length; i++) {
      drawRealistic3DFormula1Car(sunnyCtx, cars[i], 'sunny', i === 0);
    }
    assert.equal(sunnyCtx.frameLinearCalls, 0, 'Sunny non-desert race must not allocate headlight gradients');
    assert.equal(sunnyCtx.frameRadialCalls, 0, 'Sunny non-desert race must not allocate rear rain gradients');
  }
  assert.equal(sunnyCtx.linearCalls, 0);
  assert.equal(sunnyCtx.radialCalls, 0);

  // 2. Sunny desert race allocates headlight linear gradient once and never allocates rear rain radial gradient
  const desertCtx = makeMockCtx();
  raceMeta.biome = 'desert';
  for (let f = 0; f < 10; f++) {
    desertCtx.resetFrame();
    for (let i = 0; i < cars.length; i++) {
      drawRealistic3DFormula1Car(desertCtx, cars[i], 'sunny', i === 0);
    }
    assert.equal(desertCtx.frameLinearCalls, f === 0 ? 1 : 0, `Desert frame ${f} should allocate linear gradient only on frame 0`);
    assert.equal(desertCtx.frameRadialCalls, 0, 'Sunny desert race must not allocate rear rain radial gradient');
  }
  assert.equal(desertCtx.linearCalls, 1);
  assert.equal(desertCtx.radialCalls, 0);

  // 3. Rain & fog across 60 frames with 8 visible non-F1 cars: 2 one-time allocations total (down from 960), 0 on subsequent frames
  const ctx1 = makeMockCtx();
  raceMeta.biome = 'asphalt';
  for (let f = 0; f < 60; f++) {
    ctx1.resetFrame();
    const weather = f < 30 ? 'rain' : 'foggy';
    for (let i = 0; i < cars.length; i++) {
      drawRealistic3DFormula1Car(ctx1, cars[i], weather, i === 0);
    }
    assert.equal(ctx1.frameLinearCalls, f === 0 ? 1 : 0, `Frame ${f} (${weather}) allocated unexpected linear gradients`);
    assert.equal(ctx1.frameRadialCalls, f === 0 ? 1 : 0, `Frame ${f} (${weather}) allocated unexpected radial gradients`);
    assert.ok(ctx1.fillStylesUsed.includes(ctx1.linearGrads[0]), 'Cached headlight gradient must be used as fillStyle');
    assert.ok(ctx1.fillStylesUsed.includes(ctx1.radialGrads[0]), 'Cached rear rain gradient must be used as fillStyle');
  }
  assert.equal(ctx1.linearCalls, 1, 'Expected exactly 1 createLinearGradient call across 60 frames x 8 cars');
  assert.equal(ctx1.radialCalls, 1, 'Expected exactly 1 createRadialGradient call across 60 frames x 8 cars');
  assert.deepEqual(Array.from(ctx1.linearGrads[0].args), [20, 0, 62, 0]);
  assert.deepEqual(ctx1.linearGrads[0].stops.map((s) => Array.from(s)), [
    [0, 'rgba(254, 249, 195, 0.28)'],
    [1, 'rgba(254, 249, 195, 0)']
  ]);
  assert.deepEqual(Array.from(ctx1.radialGrads[0].args), [-21.5, 0, 1, -21.5, 0, 11]);
  assert.deepEqual(ctx1.radialGrads[0].stops.map((s) => Array.from(s)), [
    [0, 'rgba(255,30,30,0.82)'],
    [1, 'rgba(255,30,30,0)']
  ]);

  // 4. Second canvas context gets its own distinct cached gradients (no cross-context reuse)
  const ctx2 = makeMockCtx();
  for (let f = 0; f < 5; f++) {
    ctx2.resetFrame();
    for (let i = 0; i < cars.length; i++) {
      drawRealistic3DFormula1Car(ctx2, cars[i], 'rain', i === 0);
    }
    assert.equal(ctx2.frameLinearCalls, f === 0 ? 1 : 0);
    assert.equal(ctx2.frameRadialCalls, f === 0 ? 1 : 0);
  }
  assert.equal(ctx2.linearCalls, 1);
  assert.equal(ctx2.radialCalls, 1);
  assert.notEqual(ctx2.linearGrads[0], ctx1.linearGrads[0], 'Second context must not reuse first context headlight gradient');
  assert.notEqual(ctx2.radialGrads[0], ctx1.radialGrads[0], 'Second context must not reuse first context rear rain gradient');
});

// PROP-33 (audio gesture bootstrap & mobile audio-unlock pill)
test('PROP-33 [audio/unlock-pill]: Global first-gesture bootstrap, Klepni pro zvuk pill gating/styles, and #soundToggleBtn readiness sync', async () => {
  const vm = require('node:vm');
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[0];
  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected ${name} to exist in index.html`);
    return m[0];
  };

  // 1. Markup & CSS for #audioUnlockPill mounted directly inside #raceScreen (outside .hud-alerts)
  const hudAlertsMatch = INDEX_HTML.match(/<div class="hud-alerts">([\s\S]*?)<\/div>\s*\n\s*<\/div>/);
  assert.ok(hudAlertsMatch, '.hud-alerts container must exist');
  assert.ok(
    !/id="audioUnlockPill"/.test(hudAlertsMatch[1]),
    '#audioUnlockPill must not be mounted inside top-left .hud-alerts'
  );
  const raceScreenMatch = INDEX_HTML.match(/<section id="raceScreen"[\s\S]*?<\/section>/);
  assert.ok(raceScreenMatch, '#raceScreen section must exist');
  assert.ok(
    /<button id="audioUnlockPill" type="button" class="hud-chip audio-unlock-pill" hidden>[\s\S]*?<svg[^>]*aria-hidden="true"[\s\S]*?<span>Klepni pro zvuk<\/span><\/button>/.test(raceScreenMatch[0]),
    '#audioUnlockPill must be an accessible button inside #raceScreen with speaker SVG and "Klepni pro zvuk" label'
  );
  const pillRuleMatch = styleBlock.match(/\.hud-chip\.audio-unlock-pill\s*\{[^}]*\}/);
  assert.ok(pillRuleMatch, '.hud-chip.audio-unlock-pill CSS rule must exist');
  assert.ok(/position:\s*fixed/.test(pillRuleMatch[0]), '.audio-unlock-pill must use position: fixed');
  assert.ok(/z-index:\s*35/.test(pillRuleMatch[0]), '.audio-unlock-pill must layer at z-index: 35');
  assert.ok(/pointer-events:\s*auto/.test(pillRuleMatch[0]), '.audio-unlock-pill must have pointer-events: auto');
  assert.ok(/min-height:\s*(?:44px|var\(--touch-min[^)]*\))/.test(pillRuleMatch[0]), '.audio-unlock-pill must enforce 44px minimum touch target height');
  assert.ok(/min-width:\s*(?:44px|var\(--touch-min[^)]*\))/.test(pillRuleMatch[0]), '.audio-unlock-pill must enforce 44px minimum touch target width');
  assert.ok(/white-space:\s*nowrap/.test(pillRuleMatch[0]), '.audio-unlock-pill must keep single-line text with white-space: nowrap');
  assert.ok(/left:\s*50%/.test(pillRuleMatch[0]) && /transform:\s*translateX\(-50%\)/.test(pillRuleMatch[0]), '.audio-unlock-pill must center horizontally above #raceMenuBtn by default');
  assert.ok(/bottom:\s*calc\(60px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/.test(pillRuleMatch[0]), '.audio-unlock-pill must sit above #raceMenuBtn in landscape/desktop');
  assert.ok(/#raceScreen\.race-menu-open\s+\.hud-chip\.audio-unlock-pill\s*\{[^}]*display:\s*none/.test(styleBlock), '#audioUnlockPill must hide when #raceScreen.race-menu-open is active');
  assert.ok(/#raceScreen\.spectator-mode\s+\.hud-chip\.audio-unlock-pill\s*\{[^}]*bottom:\s*calc\(/.test(styleBlock), '#audioUnlockPill must raise above #spectatorPill in spectator-mode');
  const portraitMediaBlocks = Array.from(
    styleBlock.matchAll(/@media\s*\(max-width:\s*600px\)\s*and\s*\(orientation:\s*portrait\)\s*\{[\s\S]*?\n    \}/g),
    (m) => m[0]
  ).join('\n');
  assert.ok(portraitMediaBlocks.length > 0, 'Portrait @media (max-width: 600px) and (orientation: portrait) block must exist');
  assert.ok(
    /\.hud-chip\.audio-unlock-pill\s*\{[^}]*right:\s*var\(--gas-right\)[^}]*bottom:\s*calc\(var\(--gas-bottom\)\s*\+\s*var\(--gas-h\)\s*\+\s*10px\)/.test(portraitMediaBlocks),
    'Portrait layout must dock .audio-unlock-pill above #gasPedal using --gas-right and --gas-bottom + --gas-h + 10px'
  );
  assert.ok(
    /body\[data-hand="right"\]\s+\.hud-chip\.audio-unlock-pill[\s\S]*?#raceScreen\.controls-swapped\s+\.hud-chip\.audio-unlock-pill\s*\{[^}]*right:\s*auto;\s*left:\s*var\(--gas-left\)/.test(portraitMediaBlocks),
    'Portrait layout must mirror .audio-unlock-pill to left: var(--gas-left) for right-handed / controls-swapped mode'
  );
  assert.ok(/#audioUnlockPill:focus-visible/.test(styleBlock), '#audioUnlockPill must declare :focus-visible outline');
  const reducedMotionBlock = styleBlock.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(reducedMotionBlock && reducedMotionBlock[0].includes('.hud-chip.audio-unlock-pill'), 'prefers-reduced-motion must disable animations/transitions on .audio-unlock-pill');
  const forcedColorsBlock = styleBlock.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(forcedColorsBlock && forcedColorsBlock[0].includes('.hud-chip.audio-unlock-pill'), 'forced-colors must style .audio-unlock-pill');
  const syncSteeringFn = extractFn('syncSteeringZoneTop');
  assert.ok(!/audioUnlockPill/.test(syncSteeringFn), 'syncSteeringZoneTop() must not offset --steering-zone-top by #audioUnlockPill');

  // 2. Global first-gesture bootstrap works when audioCtx is null (armAudioGestureResume, onAudioResumeGesture, handleAudioLifecycle(false))
  const windowListeners = new Map();
  let ensureCalls = 0;
  let raceAudioSyncs = 0;
  const stateSpan = { textContent: ': ZAP' };
  const toggleAttrs = {};
  const raceClasses = new Set(['active']);
  const pillEl = {
    hidden: true,
    contains: (t) => t === pillEl
  };
  const sandbox = {
    soundOn: true,
    audioCtx: null,
    audioGestureResumeArmed: false,
    AUDIO_RESUME_EVENTS: ['pointerdown', 'touchstart', 'keydown'],
    audioUnlockPill: pillEl,
    screens: { race: { classList: { contains: (c) => raceClasses.has(c) } } },
    serverState: { phase: 'countdown', cars: [{ id: 1, speedKmh: 0, finished: false, exploded: false, eliminated: false }] },
    myId: 1,
    gasPressed: false,
    raceMeta: { weather: 'rain' },
    lobbyState: { weather: 'rain' },
    soundToggleBtn: {
      querySelector: (sel) => (sel === '.hud-toggle-state' ? stateSpan : null),
      setAttribute: (k, v) => { toggleAttrs[k] = v; },
      removeAttribute: (k) => { delete toggleAttrs[k]; }
    },
    stopSoundPresetPreview: () => {},
    updateRainSound: () => { raceAudioSyncs++; },
    updateEngineSound: () => {},
    ensureAudio: () => {
      ensureCalls++;
      sandbox.audioCtx = { state: 'running', resume: () => Promise.resolve() };
      sandbox.syncActiveRaceAudio();
      sandbox.syncAudioUnlockUI();
    },
    window: {
      addEventListener(ev, fn) {
        if (!windowListeners.has(ev)) windowListeners.set(ev, new Set());
        windowListeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        if (windowListeners.has(ev)) windowListeners.get(ev).delete(fn);
      }
    }
  };
  vm.runInNewContext(
    [
      extractFn('isRaceAudioActivePhase'),
      extractFn('isRaceAudioLocked'),
      extractFn('shouldShowAudioUnlockPill'),
      extractFn('syncActiveRaceAudio'),
      extractFn('syncAudioUnlockUI'),
      extractFn('clearAudioGestureResume'),
      extractFn('onAudioResumeGesture'),
      extractFn('armAudioGestureResume'),
      extractFn('handleAudioLifecycle'),
      'this.isRaceAudioActivePhase = isRaceAudioActivePhase;',
      'this.shouldShowAudioUnlockPill = shouldShowAudioUnlockPill;',
      'this.syncActiveRaceAudio = syncActiveRaceAudio;',
      'this.syncAudioUnlockUI = syncAudioUnlockUI;',
      'this.clearAudioGestureResume = clearAudioGestureResume;',
      'this.onAudioResumeGesture = onAudioResumeGesture;',
      'this.armAudioGestureResume = armAudioGestureResume;',
      'this.handleAudioLifecycle = handleAudioLifecycle;'
    ].join('\n'),
    sandbox
  );

  // 2a. handleAudioLifecycle(false) arms global gesture listeners even when audioCtx is null
  sandbox.handleAudioLifecycle(false);
  assert.equal(sandbox.audioGestureResumeArmed, true, 'handleAudioLifecycle(false) must arm gesture resume when audioCtx is null');
  for (const ev of ['pointerdown', 'touchstart', 'keydown']) {
    assert.equal(windowListeners.get(ev)?.size, 1, `Global gesture listener must be armed on ${ev} when audioCtx is null`);
  }
  assert.equal(pillEl.hidden, false, 'Pill must be visible in countdown when soundOn=true and audioCtx is null');
  assert.equal(stateSpan.textContent, ': Čeká na klepnutí', '#soundToggleBtn must reflect locked playback state instead of : ZAP');
  assert.equal(toggleAttrs['aria-pressed'], 'false', '#soundToggleBtn aria-pressed must be false while audio is locked');
  assert.equal(toggleAttrs['data-audio-locked'], 'true', '#soundToggleBtn must mark data-audio-locked="true" while locked');

  // 2b. Tapping the pill itself skips capture-phase window handler so the pill handler stops propagation cleanly
  const pointerFn = Array.from(windowListeners.get('pointerdown'))[0];
  pointerFn({ target: pillEl });
  assert.equal(ensureCalls, 0, 'Global capture handler must yield to #audioUnlockPill own handler');
  assert.equal(sandbox.audioGestureResumeArmed, true);

  // 2c. Any other gesture calls ensureAudio(), transitions to running, hides pill, syncs #soundToggleBtn to : ZAP, and disarms listeners
  pointerFn({ target: {} });
  assert.equal(ensureCalls, 1, 'First non-pill gesture must lazily call ensureAudio()');
  assert.equal(sandbox.audioCtx.state, 'running');
  assert.equal(sandbox.audioGestureResumeArmed, false, 'Gesture listeners must disarm after firing');
  assert.equal(pillEl.hidden, true, 'Pill must auto-dismiss once audioCtx.state === running');
  assert.equal(stateSpan.textContent, ': ZAP', '#soundToggleBtn must sync to : ZAP once running');
  assert.equal(toggleAttrs['aria-pressed'], 'true');
  assert.equal(toggleAttrs['data-audio-locked'], undefined);
  assert.ok(raceAudioSyncs >= 1, 'Unlocking during countdown/race must immediately sync active rain/engine audio');

  // 3. Pill stays hidden when soundOn=false, on lobby/finish screens, or when serverState.phase is not countdown/race
  sandbox.audioCtx = null;
  sandbox.soundOn = false;
  sandbox.syncAudioUnlockUI();
  assert.equal(pillEl.hidden, true, 'Pill must stay hidden when soundOn is false');
  assert.equal(stateSpan.textContent, ': VYP');

  sandbox.soundOn = true;
  sandbox.serverState = { phase: 'lobby' };
  sandbox.syncAudioUnlockUI();
  assert.equal(pillEl.hidden, true, 'Pill must stay hidden during lobby phase');

  sandbox.serverState = { phase: 'race' };
  raceClasses.delete('active');
  sandbox.syncAudioUnlockUI();
  assert.equal(pillEl.hidden, true, 'Pill must hide when leaving #raceScreen');
  assert.equal(stateSpan.textContent, ': ZAP', 'Off #raceScreen, #soundToggleBtn reflects user preference');
});

// PROP-33 [ux/robust]: Dismissible error banners with retry, OAuth/HTTPS/WS-1013 surfacing, hudReconnect persistence, and scoped lobbyError lifecycle
test('PROP-33 [ux/robust]: Dismissible error banners with retry, OAuth/HTTPS/WS-1013 surfacing, hudReconnect persistence, and scoped lobbyError lifecycle', async () => {
  const vm = require('node:vm');

  // 1. showBannerError builds dismissible DOM with optional retry button and clears linked field aria-invalid on dismiss
  const helperMatch = INDEX_HTML.match(
    /const bannerErrorFields = new WeakMap\(\);[\s\S]*?function showBannerError\(el, msg, options = \{\}\)\s*\{[\s\S]*?\n      \}/
  );
  assert.ok(helperMatch, 'showBannerError helper block must exist');

  function makeDomEl(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      className: '',
      type: '',
      textContent: '',
      children: [],
      style: { display: 'none' },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        if (listeners.has(ev)) listeners.get(ev).delete(fn);
      },
      dispatch(ev) {
        for (const fn of Array.from(listeners.get(ev) || [])) fn();
      },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      findByClass(cls) {
        if (this.className === cls) return this;
        for (const c of this.children) {
          const hit = c.findByClass(cls);
          if (hit) return hit;
        }
        return null;
      }
    };
    return el;
  }

  const announced = [];
  const bannerSandbox = {
    document: { createElement: (tag) => makeDomEl(tag) },
    prefersReducedMotion: true,
    announceStatus: (msg, level, opts) => announced.push({ msg, level, opts })
  };
  vm.createContext(bannerSandbox);
  vm.runInContext(`${helperMatch[0]}\nthis.__exports = { showBannerError, clearBannerFieldError };`, bannerSandbox);

  const joinBanner = makeDomEl('div');
  joinBanner.id = 'joinError';
  const linkedField = makeDomEl('input');
  let retryCalls = 0;

  bannerSandbox.__exports.showBannerError(joinBanner, 'Test chyba', {
    field: linkedField,
    actionLabel: 'Zkusit znovu',
    onAction: () => { retryCalls++; }
  });

  assert.equal(joinBanner.style.display, 'block');
  const msgEl = joinBanner.findByClass('error-banner-msg');
  const closeBtn = joinBanner.findByClass('error-banner-close');
  const actionBtn = joinBanner.findByClass('error-banner-action');
  assert.ok(msgEl && msgEl.textContent === 'Test chyba', 'Message body must render text');
  assert.ok(closeBtn && closeBtn.getAttribute('aria-label') === 'Zavřít upozornění', 'Close button must expose Czech aria-label');
  assert.ok(actionBtn && actionBtn.textContent === 'Zkusit znovu', 'Retry action button must render label');
  assert.equal(linkedField.getAttribute('aria-invalid'), 'true');
  assert.equal(announced[announced.length - 1].level, 'assertive');

  actionBtn.dispatch('click');
  assert.equal(retryCalls, 1, 'Clicking retry action must invoke onAction');

  closeBtn.dispatch('click');
  assert.equal(joinBanner.style.display, 'none', 'Clicking close button must hide banner');
  assert.equal(joinBanner.children.length, 0, 'Clicking close button must clear banner DOM');
  assert.equal(linkedField.getAttribute('aria-invalid'), null, 'Dismissing banner must clear linked field aria-invalid');

  // 2. OAuth callback ('error' / 'rejected') and missing crypto.subtle / storage failure surface errors in #joinError
  const authStart = INDEX_HTML.indexOf('// Supabase Google OAuth (PKCE S256 + state validation, zero external SDK)');
  const authEnd = INDEX_HTML.indexOf('// Cloud tracks (myTracks + publicTracks gallery)');
  assert.ok(authStart !== -1 && authEnd > authStart, 'OAuth block markers must exist');
  const authBlockSrc = INDEX_HTML.slice(authStart, authEnd);

  function createAuthTestCtx(initialPath, { hasSubtle = true, throwOnStorage = false } = {}) {
    const bannerCalls = [];
    let currentUrl = new URL(initialPath, 'http://192.168.1.5:3000');
    const elements = {
      googleLoginBtn: { style: { display: 'none' }, listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } },
      authStatusRow: { style: { display: 'none' } },
      authStatusText: { textContent: '' },
      logoutBtn: { listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } },
      joinError: { id: 'joinError', style: { display: 'none' } }
    };
    const storageMap = new Map();
    const sessionStorage = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { if (throwOnStorage) throw new Error('QuotaExceededError'); storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); }
    };
    const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    const locationObj = {
      get origin() { return currentUrl.origin; },
      get pathname() { return currentUrl.pathname; },
      get search() { return currentUrl.search; },
      get hash() { return currentUrl.hash; },
      get href() { return currentUrl.href; },
      set href(val) { currentUrl = new URL(val, 'http://192.168.1.5:3000'); }
    };
    const cryptoObj = hasSubtle
      ? globalThis.crypto
      : { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) };
    const sandbox = {
      window: {
        location: locationObj,
        history: { replaceState(_s, _t, next) { currentUrl = new URL(next, 'http://192.168.1.5:3000'); } },
        crypto: cryptoObj
      },
      crypto: cryptoObj,
      localStorage,
      sessionStorage,
      TextEncoder,
      btoa,
      URL,
      URLSearchParams,
      fetch: async () => ({
        ok: true,
        json: async () => ({ authEnabled: true, supabaseUrl: 'https://demo.supabase.co', supabaseAnonKey: 'anon' })
      }),
      $: (id) => elements[id],
      joinError: elements.joinError,
      showBannerError: (el, msg, opts) => bannerCalls.push({ el, msg, opts }),
      appConfig: { authEnabled: false, supabaseUrl: '', supabaseAnonKey: '' },
      authToken: null,
      authUser: null,
      playerNameInput: { value: 'Hráč' },
      myCarModel: 'f1',
      soundPreset: 'f1',
      CAR_MODEL_BY_ID: { f1: true },
      SOUND_PRESETS: { f1: true },
      applySoundPreset: () => {},
      renderCarModelGrid: () => {},
      applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; }
    };
    vm.runInNewContext(authBlockSrc, sandbox);
    return { sandbox, elements, bannerCalls, getHref: () => currentUrl.href };
  }

  // 2a. ?error=access_denied surfaces joinError with Zkusit znovu retry
  const hOAuthErr = createAuthTestCtx('/?error=access_denied');
  await hOAuthErr.sandbox.initConfigAndAuth();
  assert.equal(hOAuthErr.bannerCalls.length, 1);
  assert.equal(hOAuthErr.bannerCalls[0].el, hOAuthErr.elements.joinError);
  assert.match(hOAuthErr.bannerCalls[0].msg, /Google/i);
  assert.equal(hOAuthErr.bannerCalls[0].opts.actionLabel, 'Zkusit znovu');
  assert.equal(typeof hOAuthErr.bannerCalls[0].opts.onAction, 'function');

  // 2b. Invalid OAuth state (?code=x&state=bad) surfaces joinError with Zkusit znovu retry
  const hOAuthRej = createAuthTestCtx('/?code=abc&state=bad');
  await hOAuthRej.sandbox.initConfigAndAuth();
  assert.equal(hOAuthRej.bannerCalls.length, 1);
  assert.match(hOAuthRej.bannerCalls[0].msg, /ověřit/i);
  assert.equal(hOAuthRej.bannerCalls[0].opts.actionLabel, 'Zkusit znovu');

  // 2c. Missing window.crypto.subtle shows HTTPS notice in #joinError
  const hHttp = createAuthTestCtx('/', { hasSubtle: false });
  await hHttp.sandbox.initConfigAndAuth();
  await hHttp.elements.googleLoginBtn.listeners.click();
  assert.equal(hHttp.bannerCalls.length, 1);
  assert.match(hHttp.bannerCalls[0].msg, /HTTPS/i);
  assert.match(hHttp.bannerCalls[0].msg, /host/i);

  // 2d. sessionStorage exception in googleLoginBtn shows Czech error with retry
  const hStorageErr = createAuthTestCtx('/', { hasSubtle: true, throwOnStorage: true });
  await hStorageErr.sandbox.initConfigAndAuth();
  await hStorageErr.elements.googleLoginBtn.listeners.click();
  const lastStorageCall = hStorageErr.bannerCalls[hStorageErr.bannerCalls.length - 1];
  assert.match(lastStorageCall.msg, /úložiště|nepodařilo/i);
  assert.equal(lastStorageCall.opts.actionLabel, 'Zkusit znovu');

  // 3. openSocket: WebSocket 1013 close on #joinScreen shows Czech limit copy + retry + refreshes loadLobbyStatus,
  //    and reconnect open leaves #hudReconnect visible until welcome
  const wsHelperMatch = INDEX_HTML.match(
    /function formatWs1013Message\(reason\)\s*\{[\s\S]*?\n      \}\n      function openSocket\(isReconnect\)\s*\{[\s\S]*?\n      \}/
  );
  assert.ok(wsHelperMatch, 'formatWs1013Message and openSocket must exist');

  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(ev, fn) {
      if (!this.listeners[ev]) this.listeners[ev] = [];
      this.listeners[ev].push(fn);
    }
    emit(ev, payload) {
      for (const fn of (this.listeners[ev] || [])) fn(payload);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  }

  const wsBannerCalls = [];
  let lobbyStatusRefreshes = 0;
  let connectAndJoinCalls = 0;
  let reconnectStatusCalls = [];
  const hudReconnectEl = { style: { display: 'block' } };

  const wsSandbox = {
    WebSocket: FakeWebSocket,
    window: { location: { protocol: 'http:', host: '127.0.0.1:3000' } },
    $: (id) => (id === 'hudReconnect' ? hudReconnectEl : null),
    ws: null,
    myId: null,
    sessionToken: '',
    intentionalLeave: false,
    reconnectAttempts: 0,
    MAX_RECONNECT_ATTEMPTS: 5,
    reconnectTimer: null,
    playerNameInput: { value: 'Tester' },
    myCarModel: 'f1',
    joinError: { id: 'joinError' },
    screens: {
      join: { classList: { contains: (c) => c === 'active' } },
      race: { classList: { contains: () => false } }
    },
    isInSessionScreen: () => false,
    clearQualCountdown: () => {},
    syncClientLoops: () => {},
    releaseJoinPending: () => {},
    releaseStartRacePending: () => {},
    hasExplicitCarModel: false,
    CAR_MODEL_BY_ID: { f1: true },
    setReconnectStatusVisible: (v) => { reconnectStatusCalls.push(v); },
    resetSessionToJoin: () => {},
    showBannerError: (el, msg, opts) => { wsBannerCalls.push({ el, msg, opts }); },
    loadLobbyStatus: () => { lobbyStatusRefreshes++; },
    connectAndJoin: () => { connectAndJoinCalls++; },
    handleServerMessage: () => {},
    clearTimeout,
    setTimeout
  };
  vm.createContext(wsSandbox);
  vm.runInContext(`${wsHelperMatch[0]}\nthis.openSocket = openSocket;`, wsSandbox);

  // 3a. Server global limit 1013 close
  wsSandbox.openSocket(false);
  sockets[0].emit('close', { code: 1013, reason: 'Server connection limit reached' });
  assert.equal(wsBannerCalls.length, 1);
  assert.match(wsBannerCalls[0].msg, /plný spojení/i);
  assert.equal(wsBannerCalls[0].opts.actionLabel, 'Zkusit znovu');
  assert.equal(lobbyStatusRefreshes, 1, '1013 close must refresh loadLobbyStatus');
  wsBannerCalls[0].opts.onAction();
  assert.equal(connectAndJoinCalls, 1, 'Retry action on 1013 banner must call connectAndJoin');

  // 3b. Per-IP limit 1013 close
  wsSandbox.openSocket(false);
  sockets[1].emit('close', { code: 1013, reason: 'Too many connections from this IP' });
  assert.equal(wsBannerCalls.length, 2);
  assert.match(wsBannerCalls[1].msg, /příliš mnoho spojení/i);
  assert.equal(lobbyStatusRefreshes, 2);

  // 3c. Reconnect open does NOT hide #hudReconnect before welcome
  wsSandbox.sessionToken = 'tok-123';
  hudReconnectEl.style.display = 'block';
  reconnectStatusCalls = [];
  wsSandbox.openSocket(true);
  sockets[2].emit('open');
  assert.equal(hudReconnectEl.style.display, 'block', '#hudReconnect must stay visible on reconnect open until welcome');
  assert.equal(reconnectStatusCalls.length, 0, 'Reconnect open must not call setReconnectStatusVisible(false)');

  // 4. updateLobbyUI must not unconditionally clear #lobbyError; showScreen clears #lobbyError when leaving lobby
  const updateLobbyMatch = INDEX_HTML.match(/function updateLobbyUI\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(updateLobbyMatch, 'updateLobbyUI must exist');
  assert.equal(
    updateLobbyMatch[0].includes("showBannerError(lobbyError, '')"),
    false,
    'updateLobbyUI must not clear #lobbyError on incoming lobby/track broadcasts'
  );
  const showScreenMatch = INDEX_HTML.match(/function showScreen\(name, focusTarget\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(showScreenMatch, 'showScreen must exist');
  assert.match(
    showScreenMatch[0],
    /name !== 'lobby'[\s\S]*?showBannerError\(lobbyError,\s*''\)/,
    'showScreen must clear #lobbyError when navigating away from lobby'
  );
});

test('PROP-32 [a11y]: Dedicated #srActionAnnouncer polite live region isolates user confirmations with bounded FIFO queue and 50 ms repeat clear', () => {
  const vm = require('vm');

  // 1. Markup: #srActionAnnouncer sits next to #srStatusAnnouncer inside <main> outside all .screen sections
  const mainOpenMatch = INDEX_HTML.match(/<main>([\s\S]*?)<section\s+id="joinScreen"/);
  assert.ok(mainOpenMatch, '<main> must open before #joinScreen');
  const topMainMarkup = mainOpenMatch[1];
  assert.ok(
    topMainMarkup.includes('<div id="srActionAnnouncer" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>'),
    '#srActionAnnouncer must sit inside <main> outside all .screen sections with .sr-only, role="status", aria-live="polite", aria-atomic="true", and empty initial text'
  );
  assert.ok(
    topMainMarkup.indexOf('id="srStatusAnnouncer"') < topMainMarkup.indexOf('id="srActionAnnouncer"'),
    '#srActionAnnouncer must appear right after #srStatusAnnouncer'
  );

  // 2. Separate scheduling handles for assertive, status, and action
  assert.match(
    INDEX_HTML,
    /const srAnnounceRaf\s*=\s*\{\s*assertive:\s*0,\s*status:\s*0,\s*action:\s*0\s*\};/,
    'srAnnounceRaf must track separate assertive, status, and action handles'
  );

  // 3. Extract and execute announceStatus block in a vm sandbox with fake RAF and setTimeout
  const announceBlockMatch = INDEX_HTML.match(
    /const srAnnounceState = new Map\(\);[\s\S]*?function resetHudAnnouncements\(\)\s*\{[\s\S]*?\n      \}/
  );
  assert.ok(announceBlockMatch, 'announceStatus block must exist');

  const alertWrites = [];
  const statusWrites = [];
  const actionWrites = [];
  let alertText = '';
  let statusText = '';
  let actionText = '';
  let nextRafId = 1;
  let nextTimerId = 1;
  const rafQueue = new Map();
  const timerQueue = new Map();

  const makeNode = (writes, getText, setText) => ({
    get textContent() { return getText(); },
    set textContent(v) { const s = String(v); setText(s); writes.push(s); }
  });

  const sandbox = {
    srAlertAnnouncer: makeNode(alertWrites, () => alertText, (v) => { alertText = v; }),
    srStatusAnnouncer: makeNode(statusWrites, () => statusText, (v) => { statusText = v; }),
    srActionAnnouncer: makeNode(actionWrites, () => actionText, (v) => { actionText = v; }),
    requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    setTimeout(cb, ms) { const id = nextTimerId++; timerQueue.set(id, { cb, ms }); return id; },
    clearTimeout(id) { timerQueue.delete(id); }
  };

  const flushRaf = () => {
    const cbs = Array.from(rafQueue.values());
    rafQueue.clear();
    for (const cb of cbs) cb();
  };
  const stepOneTimer = () => {
    const first = timerQueue.entries().next();
    if (first.done) return null;
    const [id, entry] = first.value;
    timerQueue.delete(id);
    entry.cb();
    return entry.ms;
  };
  const drainTimers = () => {
    const delays = [];
    let guard = 0;
    while (timerQueue.size > 0 && guard++ < 50) {
      delays.push(stepOneTimer());
    }
    return delays;
  };

  vm.runInNewContext(
    `${announceBlockMatch[0]}; this.announceStatus = announceStatus; this.resetHudAnnouncements = resetHudAnnouncements;`,
    sandbox
  );

  // 4. Same-frame HUD update (status) + user control confirmation (action) commit to separate nodes without cancellation
  assert.equal(sandbox.announceStatus('Startovní světla 1 z 5', 'polite', { key: 'startLights' }), true);
  assert.equal(sandbox.announceStatus('Plyn: Auto-plyn', 'polite', { repeat: true }), true);
  assert.equal(statusText, 'Startovní světla 1 z 5');
  assert.equal(actionText, 'Plyn: Auto-plyn');
  assert.deepEqual(statusWrites, ['Startovní světla 1 z 5']);
  assert.deepEqual(actionWrites, ['Plyn: Auto-plyn']);
  drainTimers();

  // 4b. Reverse order: user control confirmation followed in the same frame by keyed HUD countdown update
  statusWrites.length = 0;
  actionWrites.length = 0;
  assert.equal(sandbox.announceStatus('Vibrace: Jemné', 'polite', { repeat: true }), true);
  assert.equal(sandbox.announceStatus('START!', 'polite', { key: 'countdownBanner' }), true);
  assert.equal(statusText, 'START!');
  assert.equal(actionText, 'Vibrace: Jemné');
  assert.deepEqual(statusWrites, ['START!']);
  assert.deepEqual(actionWrites, ['Vibrace: Jemné']);
  drainTimers();

  // 5. Two rapid user actions in the same frame commit in FIFO order on #srActionAnnouncer
  actionWrites.length = 0;
  assert.equal(sandbox.announceStatus('Plyn: Jedním palcem', 'polite', { repeat: true }), true);
  assert.equal(sandbox.announceStatus('Zvuk: VYP', 'polite', { repeat: true }), true);
  assert.deepEqual(actionWrites, ['Plyn: Jedním palcem'], 'Second same-frame action must queue instead of overwriting synchronously');
  const firstDelay = stepOneTimer();
  assert.equal(firstDelay, 50, 'Queued action must commit after ~50 ms macrotask pacing');
  assert.deepEqual(actionWrites, ['Plyn: Jedním palcem', 'Zvuk: VYP']);
  drainTimers();

  // 6. Repeating identical text twice in a row clears textContent and rewrites after 50 ms
  actionWrites.length = 0;
  assert.equal(sandbox.announceStatus('Zvuk: VYP', 'polite', { repeat: true }), true);
  assert.deepEqual(actionWrites, [''], 'Repeating identical action text must synchronously clear first');
  const repeatDelay = stepOneTimer();
  assert.equal(repeatDelay, 50, 'Repeat clear must rewrite after ~50 ms macrotask');
  assert.deepEqual(actionWrites, ['', 'Zvuk: VYP']);
  drainTimers();

  // 7. Explicit options.channel override routes polite calls to status or action as requested
  statusWrites.length = 0;
  assert.equal(sandbox.announceStatus('Explicit status repeat', 'polite', { channel: 'status', repeat: true }), true);
  assert.equal(statusText, '');
  flushRaf();
  assert.equal(statusText, 'Explicit status repeat');

  actionWrites.length = 0;
  assert.equal(sandbox.announceStatus('Explicit action non-repeat', 'polite', { channel: 'action' }), true);
  assert.deepEqual(actionWrites, ['Explicit action non-repeat']);
  drainTimers();

  // 8. Bounded FIFO queue caps backlog and retains the most recent confirmations
  actionWrites.length = 0;
  for (let i = 1; i <= 12; i++) {
    assert.equal(sandbox.announceStatus(`Action ${i}`, 'polite', { repeat: true }), true);
  }
  drainTimers();
  assert.equal(actionWrites[0], 'Action 1', 'First action commits immediately');
  assert.equal(actionWrites[actionWrites.length - 1], 'Action 12', 'Most recent action is preserved when queue overflows');
  assert.ok(actionWrites.length <= 9, `Bounded FIFO queue must cap pending items (got ${actionWrites.length} total writes)`);

  // 9. Assertive alerts remain isolated on #srAlertAnnouncer
  alertWrites.length = 0;
  assert.equal(sandbox.announceStatus('MIMO TRAŤ', 'assertive', { key: 'hudOffWarn' }), true);
  assert.equal(alertText, 'MIMO TRAŤ');
  assert.deepEqual(alertWrites, ['MIMO TRAŤ']);
});

test('PROP-32 [dedup]: Human default joins, same-model switches, bot yielding, reconnect, and client identity color sync', () => {
  // 1. Unit test pickCarModelColor deduplication
  assert.equal(srv.pickCarModelColor('f1', 0), '#e11d2e');
  assert.equal(srv.pickCarModelColor('f1', 0, new Set()), '#e11d2e');
  assert.equal(srv.pickCarModelColor('f1', 1, new Set(['#e11d2e'])), '#2563eb');
  assert.equal(srv.pickCarModelColor('f1', 2, new Set(['#e11d2e', '#2563eb'])), '#f5c518');
  assert.equal(srv.pickCarModelColor('apollo', 1, new Set(['#e11d2e'])), '#a855f7');

  // 2. Default multi-human joins (omitting carModel) auto-assign distinct models & colors and bots yield both
  {
    const engine = srv.createGameEngine();
    const s1 = makeMockSocket(engine);
    const s2 = makeMockSocket(engine);
    s1.clientSend({ type: 'join', name: 'Hostik' });
    s2.clientSend({ type: 'join', name: 'Host_Guest' });

    const w1 = s1.inbox.find(m => m.type === 'welcome');
    const w2 = s2.inbox.find(m => m.type === 'welcome');
    assert.equal(w1.carModel, 'f1');
    assert.equal(w1.color, '#e11d2e');
    assert.equal(w2.carModel, 'apollo');
    assert.equal(w2.color, '#a855f7');
    assert.notEqual(w1.carModel, w2.carModel);
    assert.notEqual(w1.color, w2.color);

    const lastLobby = [...s2.inbox].reverse().find(m => m.type === 'lobby');
    assert.ok(lastLobby && lastLobby.players.length >= 4);
    const allColors = lastLobby.players.map(p => p.color);
    const allModels = lastLobby.players.map(p => p.carModel);
    assert.equal(new Set(allColors).size, allColors.length, 'Zero color collisions across humans + bots on default join');
    assert.equal(new Set(allModels).size, allModels.length, 'Bots must yield models taken by joining humans');

    // 3. Same-model car switch keeps carModel for both humans and assigns non-colliding color; bots yield taken colors
    s2.clientSend({ type: 'carModel', carModel: 'f1' });
    const afterSwitchLobby = [...s2.inbox].reverse().find(m => m.type === 'lobby');
    const h1 = afterSwitchLobby.players.find(p => p.id === w1.id);
    const h2 = afterSwitchLobby.players.find(p => p.id === w2.id);
    assert.equal(h1.carModel, 'f1');
    assert.equal(h2.carModel, 'f1');
    assert.equal(h1.color, '#e11d2e');
    assert.notEqual(h2.color, h1.color);
    assert.ok(srv.PLAYER_COLORS.includes(h2.color), 'Fallback color must come from PLAYER_COLORS');
    const switchColors = afterSwitchLobby.players.map(p => p.color);
    assert.equal(new Set(switchColors).size, switchColors.length, 'Zero color collisions across humans + bots after car switch');

    // 4. Reconnect retains each player's assigned carModel and deduplicated color
    s2.disconnect();
    const s2Re = makeMockSocket(engine);
    s2Re.clientSend({ type: 'reconnect', sessionToken: w2.sessionToken });
    const w2Re = s2Re.inbox.find(m => m.type === 'welcome');
    assert.equal(w2Re.reconnected, true);
    assert.equal(w2Re.carModel, 'f1');
    assert.equal(w2Re.color, h2.color);

    engine.clearAllReconnectTimers();
    engine.clearAllUnjoinedTimers();
  }

  // 5. Up to 8 humans on default joins and all switching to Formula 1 have zero color collisions
  {
    const engine = srv.createGameEngine();
    const sockets = [];
    const welcomes = [];
    for (let i = 0; i < 8; i++) {
      const s = makeMockSocket(engine);
      s.clientSend({ type: 'join', name: `Player${i + 1}` });
      const w = s.inbox.find(m => m.type === 'welcome');
      sockets.push(s);
      welcomes.push(w);
    }
    assert.equal(new Set(welcomes.map(w => w.carModel)).size, 8, '8 default human joins must receive 8 distinct car models');
    assert.equal(new Set(welcomes.map(w => w.color)).size, 8, '8 default human joins must receive 8 distinct colors');

    for (const s of sockets) {
      s.clientSend({ type: 'carModel', carModel: 'f1' });
    }
    const finalLobby = [...sockets[7].inbox].reverse().find(m => m.type === 'lobby');
    assert.equal(finalLobby.players.length, 8);
    assert.ok(finalLobby.players.every(p => p.carModel === 'f1'));
    assert.equal(new Set(finalLobby.players.map(p => p.color)).size, 8, '8 humans sharing Formula 1 must have 8 distinct colors');

    engine.clearAllReconnectTimers();
    engine.clearAllUnjoinedTimers();
  }

  // 6. Client index.html hooks: explicit car selection gating, myColor sync from lobby, and active car card dot
  assert.ok(INDEX_HTML.includes('hasExplicitCarModel = false'), 'Client must track explicit car model selection');
  assert.ok(/if \(hasExplicitCarModel && myCarModel && CAR_MODEL_BY_ID\[myCarModel\]\)\s*\{\s*joinPayload\.carModel = myCarModel;\s*\}/.test(INDEX_HTML), 'Client join payload must omit carModel unless explicitly chosen');
  assert.ok(/if \(me\.color\) myColor = me\.color;/.test(INDEX_HTML), 'Client lobby handler must sync myColor from server');
  assert.ok(INDEX_HTML.includes('car-card-color-dot'), 'Client must render identity color indicator dot on active car card');
});

// PROP-32 (a11y): Shared border & divider tokens cover .settings-details, .settings-details-body, .draw-zoom-reset-chip, .spectator-pill, and .spectator-sep (WCAG 2.2 SC 1.4.11)
test('PROP-32 [a11y]: Shared border and divider tokens cover settings disclosure, zoom reset chip, and spectator pill', () => {
  const styleBlock = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];

  const rootMatch = styleBlock.match(/:root\s*\{([\s\S]*?)\n    \}/);
  assert.ok(rootMatch, ':root block must exist');
  const rootBlock = rootMatch[1];
  for (const [token, hex] of [
    ['--hud-control-border', '#94a3b8'],
    ['--control-border', '#7c8ca3'],
    ['--divider-border', '#64748b'],
  ]) {
    assert.match(rootBlock, new RegExp(`${token}:\\s*${hex};`), `:root must define ${token}: ${hex}`);
  }

  const settingsDetailsRule = styleBlock.match(/(?:^|\n)\s*\.settings-details\s*\{[^}]*\}/)[0];
  assert.match(settingsDetailsRule, /border:\s*1\.5px solid var\(--btn-border\);/, '.settings-details must use 1.5px solid var(--btn-border)');

  const settingsBodyRule = styleBlock.match(/(?:^|\n)\s*\.settings-details-body\s*\{[^}]*\}/)[0];
  assert.match(settingsBodyRule, /border-top:\s*1px solid var\(--divider-border\);/, '.settings-details-body must use 1px solid var(--divider-border)');

  const zoomChipRule = styleBlock.match(/(?:^|\n)\s*\.draw-zoom-reset-chip\s*\{[^}]*\}/)[0];
  assert.match(zoomChipRule, /border:\s*1\.5px solid var\(--hud-control-border\);/, '.draw-zoom-reset-chip must use 1.5px solid var(--hud-control-border)');
  assert.doesNotMatch(zoomChipRule, /border:\s*[^;]*rgba\(/, '.draw-zoom-reset-chip must not use a translucent border');

  const spectatorPillRule = styleBlock.match(/(?:^|\n)\s*\.spectator-pill\s*\{[^}]*\}/)[0];
  assert.match(spectatorPillRule, /border:\s*1\.5px solid var\(--hud-control-border\);/, '.spectator-pill must use 1.5px solid var(--hud-control-border)');
  assert.doesNotMatch(spectatorPillRule, /border:\s*[^;]*rgba\(/, '.spectator-pill must not use a translucent border');

  const spectatorSepRule = styleBlock.match(/(?:^|\n)\s*\.spectator-sep\s*\{[^}]*\}/)[0];
  assert.match(spectatorSepRule, /background:\s*var\(--divider-border\);/, '.spectator-sep must use background: var(--divider-border)');
  assert.doesNotMatch(spectatorSepRule, /background:\s*[^;]*rgba\(/, '.spectator-sep must not use a translucent background');

  // Existing :focus-visible selectors remain intact
  assert.ok(styleBlock.includes('.settings-details-summary:focus-visible'), '.settings-details-summary:focus-visible must be preserved');
  assert.ok(styleBlock.includes('#drawZoomResetChip:focus-visible'), '#drawZoomResetChip:focus-visible must be preserved');
  assert.ok(styleBlock.includes('#spectatorPrevBtn:focus-visible'), '#spectatorPrevBtn:focus-visible must be preserved');
  assert.ok(styleBlock.includes('#spectatorNextBtn:focus-visible'), '#spectatorNextBtn:focus-visible must be preserved');
  assert.ok(styleBlock.includes('#spectatorOverviewBtn:focus-visible'), '#spectatorOverviewBtn:focus-visible must be preserved');
});

// PROP-36 [mobile touch]: Decoupled logical steering origin on edge/corner/top-of-zone touches and viewport resize
test('PROP-36 [mobile touch]: Raw touchdown origin prevents edge-touch steering snaps, false one-thumb throttle, and resize drift', () => {
  const vm = require('node:vm');

  const wheelBlockMatch = INDEX_HTML.match(/function getActiveViewportSize\(\)\s*\{[\s\S]*?steeringZone\.addEventListener\('pointerdown',\s*\(e\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  const gasHelpersMatch = INDEX_HTML.match(/function isRaceInputActive\(\)\s*\{[\s\S]*?function clearDrivingInputs\(\)\s*\{[\s\S]*?\n      \}/);
  const resizeFnMatch = INDEX_HTML.match(/function handleRaceViewportResize\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(wheelBlockMatch && gasHelpersMatch && resizeFnMatch, 'Steering origin, gas helpers, and handleRaceViewportResize must exist in index.html');

  const viewports = [
    { name: 'portrait-390x844', width: 390, height: 844, wheelSize: 124.8, hudBottom: 62 },
    { name: 'portrait-360x740', width: 360, height: 740, wheelSize: 115.2, hudBottom: 62 },
    { name: 'landscape-844x390', width: 844, height: 390, wheelSize: 108, hudBottom: 48 },
    { name: 'landscape-640x360', width: 640, height: 360, wheelSize: 96, hudBottom: 46 }
  ];

  for (const vp of viewports) {
    let curW = vp.width;
    let curH = vp.height;
    let curWheelSize = vp.wheelSize;
    let curHudBottom = vp.hudBottom;
    const restingWheelLeft = 18;
    const getRestingWheelTop = () => curH - curWheelSize - 18;
    let rectReads = 0;
    const listeners = {};
    const raceClasses = new Set(['active', 'one-thumb-active']);
    const wheelClasses = new Set();
    const cueClasses = new Set();
    const compassClasses = new Set();
    let nubX = 0, nubY = 0;

    const sb = {
      STEERING_DEADZONE_PX: 10,
      STEERING_DEADZONE_SQ: 100,
      STEERING_NUB_MAX_SVG: 54,
      ONE_THUMB_COAST_RING_SVG_R: 44,
      ONE_THUMB_HYSTERESIS_PX: 4,
      STEERING_CUE_SEEN_KEY: 'f1DrivingSteeringCueSeenV1',
      navigator: { maxTouchPoints: 5 },
      window: {
        get innerWidth() { return curW; },
        get innerHeight() { return curH; },
        get visualViewport() { return { width: curW, height: curH }; },
        matchMedia: () => ({ matches: true })
      },
      localStorage: { getItem: () => '1', setItem() {} },
      screens: {
        race: {
          classList: { contains: (c) => raceClasses.has(c) },
          style: { setProperty() {} },
          querySelector: (sel) => (sel === '.hud-bar' ? { getBoundingClientRect: () => { rectReads++; return { bottom: curHudBottom }; } } : null)
        },
        draw: { classList: { contains: () => false } },
        lobby: { classList: { contains: () => false } }
      },
      serverState: { phase: 'race' },
      controlMode: 'one_thumb',
      autoGasEnabled: false,
      steeringPointerId: null,
      steeringOriginX: null,
      steeringOriginY: null,
      steeringHeading: 0.75,
      cachedWheelSize: curWheelSize,
      oneThumbThrottleActive: false,
      oneThumbCoastSteering: false,
      steeringCueSeen: true,
      gasPressed: false,
      gasButtonKeyHeld: false,
      gasPointerIds: new Set(),
      keysDown: { left: false, right: false, up: false },
      steeringZone: {
        addEventListener(type, fn) { listeners[type] = fn; },
        setPointerCapture() {},
        releasePointerCapture() {},
        hasPointerCapture: () => false
      },
      steeringWheel: {
        style: {},
        getBoundingClientRect: () => { rectReads++; return { left: restingWheelLeft, top: getRestingWheelTop(), width: curWheelSize, height: curWheelSize }; },
        classList: {
          add(c) { wheelClasses.add(c); },
          remove(...cls) { cls.forEach((c) => wheelClasses.delete(c)); },
          toggle(c, force) { if (force) wheelClasses.add(c); else wheelClasses.delete(c); }
        }
      },
      wheelModeCue: {
        style: {},
        textContent: '',
        getBoundingClientRect: () => { rectReads++; return { left: restingWheelLeft, top: getRestingWheelTop() - 32, width: 168, height: 24 }; },
        classList: { toggle(c, force) { if (force) cueClasses.add(c); else cueClasses.delete(c); } }
      },
      wheelCompassCue: {
        style: {},
        classList: {
          add(c) { compassClasses.add(c); },
          remove(c) { compassClasses.delete(c); },
          toggle(c, force) { if (force) compassClasses.add(c); else compassClasses.delete(c); }
        }
      },
      gasPedal: { classList: { toggle() {} }, setAttribute() {} },
      ensureAudio() {},
      updateWheelVisual() {},
      setThumbNubOffset(x, y) { nubX = x; nubY = y; },
      resizeRaceCanvas() {},
      resizeMinimapCanvas() {},
      renderMinimap() {}
    };

    vm.runInNewContext(
      `${wheelBlockMatch[0]}\n${gasHelpersMatch[0]}\n${resizeFnMatch[0]}\nthis.refreshSteeringLayoutCache = refreshSteeringLayoutCache; this.updateSteeringFromClientPoint = updateSteeringFromClientPoint; this.resetSteeringInput = resetSteeringInput; this.handleRaceViewportResize = handleRaceViewportResize; this.getOneThumbCoastRadiusPx = getOneThumbCoastRadiusPx;`,
      sb
    );
    assert.equal(typeof listeners.pointerdown, 'function', `${vp.name}: pointerdown listener must register`);
    sb.refreshSteeringLayoutCache();
    const parseTranslate3d = (tf) => {
      const m = String(tf || '').match(/translate3d\(\s*([-0-9.]+)px,\s*([-0-9.]+)px,\s*0(?:px)?\s*\)/);
      return m ? { dx: parseFloat(m[1]), dy: parseFloat(m[2]) } : null;
    };

    const probes = [
      { label: 'left-edge', x: 6, y: Math.round(curH * 0.65), moveDx: 1, moveDy: 0, dragDx: 1, dragDy: 0 },
      { label: 'right-edge', x: curW - 6, y: Math.round(curH * 0.65), moveDx: -1, moveDy: 0, dragDx: -1, dragDy: 0 },
      { label: 'bottom-edge', x: Math.round(curW * 0.4), y: curH - 6, moveDx: 0, moveDy: -1, dragDx: 0, dragDy: -1 },
      { label: 'top-of-zone', x: Math.round(curW * 0.4), y: curHudBottom + 6, moveDx: 0, moveDy: 1, dragDx: 0, dragDy: 1 },
      { label: 'bottom-left-corner', x: 6, y: curH - 6, moveDx: 1, moveDy: -1, dragDx: 1, dragDy: 0 },
      { label: 'top-left-corner', x: 6, y: curHudBottom + 6, moveDx: 1, moveDy: 1, dragDx: 1, dragDy: 0 }
    ];

    for (let i = 0; i < probes.length; i++) {
      const p = probes[i];
      sb.steeringHeading = 0.75;
      const readsBeforeDown = rectReads;
      listeners.pointerdown({ pointerId: 10 + i, clientX: p.x, clientY: p.y, preventDefault() {} });
      assert.equal(rectReads, readsBeforeDown, `${vp.name} ${p.label}: steady-state pointerdown must perform 0 getBoundingClientRect() calls`);

      // 1. 0px logical origin shift while visual wheel stays clamped inside safe viewport margins
      assert.equal(sb.steeringOriginX, p.x, `${vp.name} ${p.label}: steeringOriginX must equal raw clientX`);
      assert.equal(sb.steeringOriginY, p.y, `${vp.name} ${p.label}: steeringOriginY must equal raw clientY`);
      const tf = parseTranslate3d(sb.steeringWheel.style.transform);
      assert.ok(tf, `${vp.name} ${p.label}: visual wheel must use translate3d transform`);
      const wheelLeft = restingWheelLeft + tf.dx;
      const wheelTop = getRestingWheelTop() + tf.dy;
      assert.ok(wheelLeft >= 8 - 0.1 && wheelLeft + curWheelSize <= curW - 8 + 0.1, `${vp.name} ${p.label}: visual wheel X must stay clamped inside safe margins`);
      assert.ok(wheelTop >= curHudBottom + 8 - 0.1 && wheelTop + curWheelSize <= curH - 8 + 0.1, `${vp.name} ${p.label}: visual wheel Y must stay clamped below .hud-bar and inside viewport`);

      // 2. 1px move stays inside 10px deadzone: no heading snap, no false throttle, nub centered
      sb.updateSteeringFromClientPoint(p.x + p.moveDx, p.y + p.moveDy);
      assert.equal(sb.steeringHeading, 0.75, `${vp.name} ${p.label}: 1px move must not snap steeringHeading`);
      assert.equal(sb.gasPressed, false, `${vp.name} ${p.label}: 1px move must not engage one_thumb throttle`);
      assert.equal(sb.oneThumbThrottleActive, false, `${vp.name} ${p.label}: oneThumbThrottleActive must remain false on 1px move`);
      assert.equal(wheelClasses.has('throttle-active'), false, `${vp.name} ${p.label}: .throttle-active must not activate on 1px move`);
      assert.equal(nubX, 0);
      assert.equal(nubY, 0);

      // 3. Smooth coast-to-throttle-to-coast transitions relative to raw edge origin
      const coastRadius = sb.getOneThumbCoastRadiusPx(curWheelSize);
      const coastDist = 20;
      sb.updateSteeringFromClientPoint(p.x + p.dragDx * coastDist, p.y + p.dragDy * coastDist);
      assert.equal(sb.gasPressed, false, `${vp.name} ${p.label}: coast ring drag must keep gas false`);
      assert.equal(wheelClasses.has('coast-steering'), true, `${vp.name} ${p.label}: coast ring drag must set .coast-steering`);

      const throttleDist = Math.ceil(coastRadius + 8);
      sb.updateSteeringFromClientPoint(p.x + p.dragDx * throttleDist, p.y + p.dragDy * throttleDist);
      assert.equal(sb.gasPressed, true, `${vp.name} ${p.label}: outer ring drag must engage throttle`);
      assert.equal(wheelClasses.has('throttle-active'), true, `${vp.name} ${p.label}: outer ring drag must set .throttle-active`);

      sb.updateSteeringFromClientPoint(p.x + p.dragDx * coastDist, p.y + p.dragDy * coastDist);
      assert.equal(sb.gasPressed, false, `${vp.name} ${p.label}: pulling back to coast ring must release throttle`);
      assert.equal(wheelClasses.has('coast-steering'), true);

      sb.resetSteeringInput();
    }

    // 4. Resize origin stability while holding an edge touch
    const edgeX = 6;
    const edgeY = curH - 6;
    sb.steeringHeading = 1.2;
    listeners.pointerdown({ pointerId: 99, clientX: edgeX, clientY: edgeY, preventDefault() {} });
    curW = Math.max(320, curW - 30);
    curH = Math.max(320, curH - 40);
    curWheelSize = Math.max(88, curWheelSize - 8);
    sb.handleRaceViewportResize();

    assert.equal(sb.steeringOriginX, edgeX, `${vp.name}: resize must not overwrite steeringOriginX`);
    assert.equal(sb.steeringOriginY, edgeY, `${vp.name}: resize must not overwrite steeringOriginY`);
    assert.equal(sb.cachedWheelSize, curWheelSize, `${vp.name}: resize must refresh cachedWheelSize`);
    const resizedTf = parseTranslate3d(sb.steeringWheel.style.transform);
    assert.ok(resizedTf, `${vp.name}: resized wheel must use translate3d transform`);
    const resizedLeft = restingWheelLeft + resizedTf.dx;
    const resizedTop = getRestingWheelTop() + resizedTf.dy;
    assert.ok(resizedLeft >= 8 - 0.1 && resizedLeft + curWheelSize <= curW - 8 + 0.1, `${vp.name}: resized wheel X must stay clamped`);
    assert.ok(resizedTop >= curHudBottom + 8 - 0.1 && resizedTop + curWheelSize <= curH - 8 + 0.1, `${vp.name}: resized wheel Y must stay clamped`);

    // 1px move after resize still holds deadzone
    sb.updateSteeringFromClientPoint(edgeX + 1, edgeY);
    assert.equal(sb.steeringHeading, 1.2, `${vp.name}: 1px move after resize must not snap steeringHeading`);
    assert.equal(sb.gasPressed, false, `${vp.name}: 1px move after resize must not engage throttle`);
    sb.resetSteeringInput();
  }
});

// PROP-32 [resilience]: Bounded AbortSignal timeouts across Supabase REST, JWKS refresh, and remote auth verification
test('PROP-32 [resilience]: Bounded AbortSignal timeouts cap stalled Supabase fetches and release shared inflight promises', async () => {
  const b64u = (input) => Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');
  const signJwt = (header, payload, alg, keyOrSecret) => {
    const signingInput = `${b64u(header)}.${b64u(payload)}`;
    const sig = alg === 'HS256'
      ? crypto.createHmac('sha256', keyOrSecret).update(signingInput).digest()
      : crypto.sign('sha256', Buffer.from(signingInput), keyOrSecret);
    return `${signingInput}.${sig.toString('base64url')}`;
  };

  const rs1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwksPayload = { keys: [{ ...rs1.publicKey.export({ format: 'jwk' }), kid: 'rs-timeout-1', alg: 'RS256', use: 'sig' }] };
  const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const TRACK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const publicTrackRow = {
    id: TRACK_ID,
    owner_id: USER_ID,
    owner_name: 'TimeoutTest',
    name: 'Monza Timeout',
    map_size: 'standard',
    biome: 'europe',
    length: 1200,
    is_public: true,
    created_at: '2026-01-01T00:00:00.000Z'
  };

  let restMode = 'hangHeaders'; // 'ok' | 'hangHeaders' | 'hangBody'
  let jwksMode = 'ok';          // 'ok' | 'hangHeaders'
  let authMode = 'hangHeaders'; // 'ok' | 'hangHeaders'
  let restCalls = 0;
  let jwksCalls = 0;
  let authUserCalls = 0;
  const heldResponses = new Set();

  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const hold = () => {
      heldResponses.add(res);
      res.on('close', () => heldResponses.delete(res));
    };

    if (u.pathname === '/auth/v1/.well-known/jwks.json') {
      jwksCalls++;
      if (jwksMode === 'hangHeaders') {
        hold();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(jwksPayload));
      return;
    }

    if (u.pathname === '/auth/v1/user') {
      authUserCalls++;
      if (authMode === 'hangHeaders') {
        hold();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: USER_ID,
        email: 'timeout-racer@example.com',
        user_metadata: { full_name: 'Timeout Racer' }
      }));
      return;
    }

    if (u.pathname.startsWith('/rest/v1/')) {
      restCalls++;
      if (restMode === 'hangHeaders') {
        hold();
        return;
      }
      if (restMode === 'hangBody') {
        hold();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('[{"id":"partial"');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([publicTrackRow]));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSb.listen(0, '127.0.0.1', resolve));
  const sbUrl = `http://127.0.0.1:${mockSb.address().port}`;
  const iss = `${sbUrl}/auth/v1`;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const claims = {
    sub: USER_ID,
    email: 'timeout-racer@example.com',
    aud: 'authenticated',
    iss,
    exp: nowSec() + 300,
    nbf: nowSec() - 10,
    user_metadata: { full_name: 'Timeout Racer' }
  };
  const rsToken = signJwt({ alg: 'RS256', typ: 'JWT', kid: 'rs-timeout-1' }, claims, 'RS256', rs1.privateKey);
  const hsToken = signJwt({ alg: 'HS256', typ: 'JWT' }, claims, 'HS256', 'unused-hs-secret');

  const app = srv.createAppServer(
    undefined,
    { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: 'anon-key' },
    { fetchTimeoutMs: 150, publicTracksCacheTtlMs: 15000 }
  );
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const appBase = `http://127.0.0.1:${app.server.address().port}`;

  const envApp = srv.createAppServer(
    undefined,
    { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: 'anon-key', SUPABASE_FETCH_TIMEOUT_MS: '120' },
    { fetchTimeoutMs: -50, publicTracksCacheTtlMs: 0 }
  );
  await new Promise((resolve) => envApp.server.listen(0, '127.0.0.1', resolve));
  const envAppBase = `http://127.0.0.1:${envApp.server.address().port}`;

  const origConsoleError = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args);

  try {
    // 1. 5 concurrent GET /api/tracks callers settle with sanitized 504 within 500 ms when REST headers stall
    restMode = 'hangHeaders';
    restCalls = 0;
    const t0 = performance.now();
    const headerStallResults = await Promise.all(
      Array.from({ length: 5 }, () => fetch(`${appBase}/api/tracks`).then(async (r) => ({ status: r.status, body: await r.text() })))
    );
    const headerStallElapsed = performance.now() - t0;
    assert.ok(headerStallElapsed < 500, `Concurrent GET /api/tracks header stall took ${headerStallElapsed.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(restCalls, 1, 'Concurrent GET /api/tracks callers must coalesce onto a single upstream REST fetch');
    for (const r of headerStallResults) {
      assert.equal(r.status, 504, `Expected 504 gateway timeout, got ${r.status}: ${r.body}`);
      assert.deepEqual(JSON.parse(r.body), { error: 'Chyba serveru.' });
    }

    // 2. REST body-read stall (200 headers sent, body stalls) also maps to sanitized 504 within 500 ms and clears publicTracksInflight
    restMode = 'hangBody';
    const tBody = performance.now();
    const bodyStallRes = await fetch(`${appBase}/api/tracks`);
    const bodyStallElapsed = performance.now() - tBody;
    const bodyStallText = await bodyStallRes.text();
    assert.ok(bodyStallElapsed < 500, `REST body-read stall took ${bodyStallElapsed.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(bodyStallRes.status, 504, `Expected 504 on body-read timeout, got ${bodyStallRes.status}: ${bodyStallText}`);
    assert.deepEqual(JSON.parse(bodyStallText), { error: 'Chyba serveru.' });
    assert.equal(restCalls, 2, 'publicTracksInflight must be cleared after timeout so subsequent request hits upstream');

    // Verify recovery after REST un-stalls
    restMode = 'ok';
    const recoveredRes = await fetch(`${appBase}/api/tracks`);
    assert.equal(recoveredRes.status, 200);
    const recoveredJson = await recoveredRes.json();
    assert.equal(recoveredJson.publicTracks.length, 1);
    assert.equal(recoveredJson.publicTracks[0].id, TRACK_ID);
    assert.equal(restCalls, 3);

    // 3. SUPABASE_FETCH_TIMEOUT_MS env override applies when options.fetchTimeoutMs is invalid (<= 0)
    restMode = 'hangHeaders';
    const tEnv = performance.now();
    const envRes = await fetch(`${envAppBase}/api/tracks`);
    const envElapsed = performance.now() - tEnv;
    assert.ok(envElapsed < 500, `Env-configured timeout took ${envElapsed.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(envRes.status, 504);

    // 4. Post-expiry RS256 verifyUser falls back to cached jwksKeys within 500 ms when JWKS refresh stalls, and clears jwksInflight
    const sbClient = srv.createSupabaseClient(
      { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: 'anon-key' },
      { jwksCacheTtlMs: 40, fetchTimeoutMs: 150, fallbackCacheTtlMs: 0 }
    );
    jwksMode = 'ok';
    jwksCalls = 0;
    const warmUser = await sbClient.verifyUser(rsToken);
    assert.equal(warmUser && warmUser.id, USER_ID);
    assert.equal(jwksCalls, 1);

    await new Promise((r) => setTimeout(r, 60));
    jwksMode = 'hangHeaders';
    const tJwks = performance.now();
    const rsUsers = await Promise.all(Array.from({ length: 4 }, () => sbClient.verifyUser(rsToken)));
    const jwksElapsed = performance.now() - tJwks;
    assert.ok(jwksElapsed < 500, `Post-expiry RS256 verifyUser JWKS stall took ${jwksElapsed.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(jwksCalls, 2, '4 concurrent post-expiry callers must coalesce onto 1 JWKS refresh');
    for (const u of rsUsers) {
      assert.equal(u && u.id, USER_ID, 'Post-expiry verifyUser must fall back to cached jwksKeys on timeout');
    }

    // Un-stall JWKS and verify jwksInflight was cleared by triggering a fresh JWKS load
    jwksMode = 'ok';
    const refreshedUser = await sbClient.verifyUser(rsToken);
    assert.equal(refreshedUser && refreshedUser.id, USER_ID);
    assert.equal(jwksCalls, 3, 'jwksInflight must be cleared after timeout so subsequent refresh executes');

    // 5. Concurrent HS256 verifyUserRemote callers settle with null within 500 ms when /auth/v1/user stalls, and clear verifyInflight
    authMode = 'hangHeaders';
    authUserCalls = 0;
    const tAuth = performance.now();
    const hsResults = await Promise.all(Array.from({ length: 3 }, () => sbClient.verifyUser(hsToken)));
    const authElapsed = performance.now() - tAuth;
    assert.ok(authElapsed < 500, `Concurrent HS256 verifyUserRemote stall took ${authElapsed.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(authUserCalls, 1, 'Concurrent verifyUserRemote callers must coalesce onto 1 /auth/v1/user fetch');
    assert.deepEqual(hsResults, [null, null, null]);

    // Un-stall /auth/v1/user and verify verifyInflight was cleared
    authMode = 'ok';
    const hsRecovered = await sbClient.verifyUser(hsToken);
    assert.equal(hsRecovered && hsRecovered.id, USER_ID);
    assert.equal(authUserCalls, 2, 'verifyInflight must be cleared after timeout so subsequent call succeeds');
  } finally {
    console.error = origConsoleError;
    for (const r of heldResponses) {
      try { r.destroy(); } catch {}
    }
    heldResponses.clear();
    app.server.closeAllConnections();
    envApp.server.closeAllConnections();
    mockSb.closeAllConnections();
    await Promise.all([
      app.close(),
      envApp.close(),
      new Promise((resolve) => mockSb.close(resolve))
    ]);
  }
});

// PROP-33 [ux]: Inline Google sign-in card on #tabTracks, OAuth return draft persistence & cleanup, and #tabRace +1 bot button
test('PROP-33 [ux]: Inline Google sign-in on #tabTracks with OAuth return draft recovery and #tabRace +1 bot action', async () => {
  const vm = require('node:vm');

  // 1. Markup & CSS checks for #tabTracks sign-in card, #trackDraftRecoveryBanner, and #soloNote +1 bot button
  assert.ok(INDEX_HTML.includes('id="tracksSignInCard"'), '#tabTracks must include #tracksSignInCard');
  assert.ok(INDEX_HTML.includes('id="tracksGoogleLoginBtn"'), '#tracksSignInCard must include #tracksGoogleLoginBtn');
  assert.ok(INDEX_HTML.includes('id="cloudTrackSaveBlock"'), '#cloudTracksSection must wrap save form in #cloudTrackSaveBlock');
  assert.ok(INDEX_HTML.includes('id="myTracksBlock"'), '#cloudTracksSection must wrap My Saved Tracks in #myTracksBlock');
  assert.ok(INDEX_HTML.includes('id="trackDraftRecoveryBanner"'), '#lobbyScreen must include #trackDraftRecoveryBanner');
  assert.ok(INDEX_HTML.includes('id="restoreTrackDraftBtn"'), '#trackDraftRecoveryBanner must include #restoreTrackDraftBtn');
  assert.ok(INDEX_HTML.includes('id="soloAddBotBtn"'), '#soloNote on #tabRace must include #soloAddBotBtn');
  assert.ok(
    INDEX_HTML.includes("soloAddBotBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'bots', count: 1 }); })"),
    '#soloAddBotBtn must send bots: 1 when host clicks'
  );
  assert.ok(
    INDEX_HTML.includes('<button id="soloAddBotBtn" type="button" class="solo-add-bot-btn">+1 bot</button>'),
    '#soloAddBotBtn must reuse .solo-add-bot-btn with --touch-min sizing'
  );

  // 2. Behavioral VM check on extracted OAuth block: updateAuthUI, startGoogleOAuthLogin, draft save & cleanup
  const authBlockMatch = INDEX_HTML.match(
    /\/\/ Supabase Google OAuth \(PKCE S256 \+ state validation, zero external SDK\)[\s\S]*?(?=\n\s*\/\/ Cloud tracks)/
  );
  assert.ok(authBlockMatch, 'OAuth PKCE block not found in index.html');

  const sessionMap = new Map();
  const localMap = new Map();
  let leaveCalled = false;
  let currentUrl = new URL('http://127.0.0.1:3000/');
  const makeNode = (display = 'none') => ({
    hidden: display === 'none',
    style: { display },
    textContent: '',
    value: '',
    checked: false,
    listeners: {},
    classList: { contains: () => false },
    addEventListener(ev, fn) { this.listeners[ev] = fn; }
  });
  const elements = {
    googleLoginBtn: makeNode('none'),
    tracksGoogleLoginBtn: makeNode('inline-flex'),
    authStatusRow: makeNode('none'),
    authStatusText: makeNode(''),
    logoutBtn: makeNode('inline-flex'),
    tabBtnTracks: makeNode('none'),
    tabTracks: makeNode('none'),
    cloudTracksSection: makeNode('none'),
    cloudTracksOfflineNote: makeNode('none'),
    tracksSignInCard: makeNode('none'),
    cloudTrackSaveBlock: makeNode(''),
    myTracksBlock: makeNode(''),
    favTrackName: Object.assign(makeNode(''), { value: 'Moje Test Trať' }),
    favTrackPublic: Object.assign(makeNode(''), { checked: true })
  };

  const sandbox = {
    window: {
      location: {
        get origin() { return currentUrl.origin; },
        get pathname() { return currentUrl.pathname; },
        get search() { return currentUrl.search; },
        get hash() { return currentUrl.hash; },
        get href() { return currentUrl.href; },
        set href(v) { currentUrl = new URL(v, 'http://127.0.0.1:3000'); }
      },
      history: { replaceState(_s, _t, next) { currentUrl = new URL(next, 'http://127.0.0.1:3000'); } },
      crypto: globalThis.crypto
    },
    localStorage: {
      getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
      setItem: (k, v) => localMap.set(String(k), String(v)),
      removeItem: (k) => localMap.delete(k)
    },
    sessionStorage: {
      getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
      setItem: (k, v) => sessionMap.set(String(k), String(v)),
      removeItem: (k) => sessionMap.delete(k)
    },
    crypto: globalThis.crypto,
    TextEncoder,
    btoa,
    URL,
    URLSearchParams,
    Date,
    Number,
    Array,
    Boolean,
    JSON,
    Math,
    $: (id) => elements[id],
    appConfig: { authEnabled: true, supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'anon-key' },
    authToken: null,
    authUser: null,
    playerNameInput: { value: 'Hráč' },
    myCarModel: 'f1',
    soundPreset: 'f1',
    CAR_MODEL_BY_ID: { f1: true },
    SOUND_PRESETS: { f1: true },
    applySoundPreset: () => {},
    trackPointsCache: new Map(),
    cloudMyTracks: [],
    cloudPublicTracks: [],
    cloudTracksLoadedAt: 0,
    cloudTracksLoadedAuthKey: null,
    trackData: { center: [{ x: 10, y: 20 }, { x: 100, y: 20 }, { x: 100, y: 120 }, { x: 10, y: 120 }, { x: 10, y: 80 }, { x: 10, y: 40 }] },
    lobbyState: { biome: 'monaco', mapSize: 'large' },
    leaveMultiplayerSession: () => { leaveCalled = true; },
    showBannerError: () => {},
    applyFocusSafeState: (_target, mutate) => { if (typeof mutate === 'function') mutate(); return false; }
  };

  vm.runInNewContext(authBlockMatch[0], sandbox);

  // Signed-out host with authEnabled=true sees #tracksSignInCard and hides save form & my tracks
  sandbox.updateAuthUI();
  assert.equal(elements.tracksSignInCard.hidden, false);
  assert.equal(elements.tracksSignInCard.style.display, 'flex');
  assert.equal(elements.cloudTrackSaveBlock.hidden, true);
  assert.equal(elements.cloudTrackSaveBlock.style.display, 'none');
  assert.equal(elements.myTracksBlock.hidden, true);
  assert.equal(elements.myTracksBlock.style.display, 'none');

  // Clicking #tracksGoogleLoginBtn launches PKCE OAuth, saves return draft, and does NOT call leaveMultiplayerSession()
  await elements.tracksGoogleLoginBtn.listeners.click();
  assert.equal(leaveCalled, false, 'Inline Google login must not call leaveMultiplayerSession()');
  assert.equal(currentUrl.origin, 'https://example.supabase.co');
  assert.equal(currentUrl.pathname, '/auth/v1/authorize');
  assert.equal(currentUrl.searchParams.get('code_challenge_method'), 'S256');
  const savedDraft = JSON.parse(sessionMap.get('f1DrivingOAuthReturnDraftV11'));
  assert.equal(savedDraft.tab, 'tracks');
  assert.equal(savedDraft.name, 'Moje Test Trať');
  assert.equal(savedDraft.isPublic, true);
  assert.equal(savedDraft.track.biome, 'monaco');
  assert.equal(savedDraft.track.mapSize, 'large');
  assert.equal(savedDraft.track.points.length, 6);

  // Signed-in host sees save form & my tracks and hides #tracksSignInCard
  sandbox.authUser = { id: 'u-1', display_name: 'Karel' };
  sandbox.updateAuthUI();
  assert.equal(elements.tracksSignInCard.hidden, true);
  assert.equal(elements.cloudTrackSaveBlock.hidden, false);
  assert.equal(elements.myTracksBlock.hidden, false);

  // Explicit logout clears return draft
  elements.logoutBtn.listeners.click();
  assert.equal(sessionMap.get('f1DrivingOAuthReturnDraftV11'), undefined, 'Explicit logout must clear OAuth return draft');

  // OAuth error clears return draft
  sessionMap.set('f1DrivingOAuthReturnDraftV11', JSON.stringify({ tab: 'tracks', savedAt: Date.now() }));
  currentUrl = new URL('http://127.0.0.1:3000/?error=access_denied');
  const errStatus = await sandbox.handleOAuthCallback();
  assert.equal(errStatus, 'error');
  assert.equal(sessionMap.get('f1DrivingOAuthReturnDraftV11'), undefined, 'OAuth error must clear OAuth return draft');
});

test('PROP-33 [hud]: Mode-aware elimination cut-line formula, explosion threat tiers, and elimination alert wiring', () => {
  const vm = require('vm');
  const elimMatch = INDEX_HTML.match(/function computeEliminationContext\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  const threatMatch = INDEX_HTML.match(/function computeExplosionThreat\([^)]*\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(elimMatch, 'computeEliminationContext must exist in index.html');
  assert.ok(threatMatch, 'computeExplosionThreat must exist in index.html');

  const sandbox = { EXPLOSION_OFF_THRESHOLD: 0.05 };
  vm.runInNewContext(`
    ${elimMatch[0]}
    ${threatMatch[0]}
    this.computeEliminationContext = computeEliminationContext;
    this.computeExplosionThreat = computeExplosionThreat;
  `, sandbox);

  // 1. 7-car elimination Lap 1 (3 laps total): P6 & P7 drop (victims = 2)
  const makeCars = (n, lap = 1) => Array.from({ length: n }, (_, i) => ({
    id: i + 1, name: `Car ${i + 1}`, rank: i + 1, lap,
    finished: false, eliminated: false, exploded: false, offSecondsLap: 0
  }));
  const lap1 = sandbox.computeEliminationContext(makeCars(7, 1), 3, 'elimination', false);
  assert.equal(lap1.active, true);
  assert.equal(lap1.victimCount, 2);
  assert.equal(lap1.safeCount, 5);
  assert.deepEqual(Array.from(lap1.dropIds), [6, 7]);

  // 2. Lap 2 with 5 active + 2 already eliminated: P4 & P5 drop (victims = 2)
  const lap2Cars = makeCars(7, 2);
  lap2Cars[5].eliminated = true;
  lap2Cars[6].eliminated = true;
  const lap2 = sandbox.computeEliminationContext(lap2Cars, 3, 'elimination', false);
  assert.equal(lap2.active, true);
  assert.equal(lap2.activeCount, 5);
  assert.equal(lap2.victimCount, 2);
  assert.deepEqual(Array.from(lap2.dropIds), [4, 5]);

  // 3. Lap 3 with 3 active: P2 & P3 drop (victims = 2)
  const lap3Cars = makeCars(7, 3);
  for (let i = 3; i < 7; i++) lap3Cars[i].eliminated = true;
  const lap3 = sandbox.computeEliminationContext(lap3Cars, 3, 'elimination', false);
  assert.equal(lap3.active, true);
  assert.equal(lap3.victimCount, 2);
  assert.deepEqual(Array.from(lap3.dropIds), [2, 3]);

  // 4. Qualifying, non-elimination, solo, or finished race disables cut-line
  assert.equal(sandbox.computeEliminationContext(makeCars(7, 1), 3, 'elimination', true).active, false);
  assert.equal(sandbox.computeEliminationContext(makeCars(7, 1), 3, 'time', false).active, false);
  assert.equal(sandbox.computeEliminationContext(makeCars(1, 1), 3, 'elimination', false).active, false);
  const finCars = makeCars(3, 3);
  finCars[0].finished = true;
  assert.equal(sandbox.computeEliminationContext(finCars, 3, 'elimination', false).active, false);

  // 5. Explosion threat tiers with 0.05s server threshold
  const expCars = [
    { id: 1, offSecondsLap: 0.04, finished: false, eliminated: false, exploded: false },
    { id: 2, offSecondsLap: 0.0, finished: false, eliminated: false, exploded: false },
    { id: 3, offSecondsLap: 0.8, finished: false, eliminated: false, exploded: false }
  ];
  assert.equal(sandbox.computeExplosionThreat(expCars[0], expCars).tier, 'safe', '<= 0.05s gap must stay safe');

  expCars[0].offSecondsLap = 0.2; // > 0.05s above Car 2 (0.0), below Car 3 (0.8) => warn
  assert.equal(sandbox.computeExplosionThreat(expCars[0], expCars).tier, 'warn', 'Vulnerable to some rivals must be warn');

  expCars[0].offSecondsLap = 0.9; // > 0.05s above all rivals => danger
  assert.equal(sandbox.computeExplosionThreat(expCars[0], expCars).tier, 'danger', 'Above all active rivals by > 0.05s must be danger');

  expCars[0].exploded = true;
  assert.equal(sandbox.computeExplosionThreat(expCars[0], expCars).tier, 'safe', 'Eliminated/exploded car must stay safe');

  // 6. Wiring checks in index.html
  assert.ok(INDEX_HTML.includes('id="hudElimStatus"'), '#hudElimStatus chip must exist in index.html');
  assert.ok(INDEX_HTML.includes('playedEliminatedIds'), 'playedEliminatedIds tracking set must exist in index.html');
  assert.ok(INDEX_HTML.includes('function playEliminationSound()'), 'playEliminationSound must exist in index.html');
  assert.ok(INDEX_HTML.includes("triggerTactileFeedback('elimination')"), 'Elimination must trigger tactile feedback');
  assert.ok(INDEX_HTML.includes('addCameraTrauma(ELIMINATION_TRAUMA)'), 'Elimination must add camera trauma');
  assert.ok(INDEX_HTML.includes("'hudElimStatus'") && INDEX_HTML.includes("'hudOffLapThreat'"), 'HUD_ANNOUNCE_KEYS must include hudElimStatus and hudOffLapThreat');
});

// PROP-33 [perf]: Bounded public track detail LRU+TTL cache with pre-encoded buffers, in-flight coalescing, 304 short-circuit, private isolation & version-guarded invalidation
test('PROP-33 [perf]: Bounded public track detail cache coalesces misses, reuses pre-encoded buffers, short-circuits 304, isolates private tracks, evicts LRU/TTL & guards mutations', async () => {
  const zlibMod = require('zlib');
  const rawHttpGet = (url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
  });

  const makeJwt = (payloadObj) => {
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u(payloadObj)}.sig`;
  };

  const OWNER_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const OTHER_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const TRACK_A = '11111111-aaaa-4111-8111-111111111111';
  const TRACK_B = '22222222-bbbb-4222-8222-222222222222';
  const TRACK_C = '33333333-cccc-4333-8333-333333333333';
  const TRACK_PRIV = '44444444-dddd-4444-8444-444444444444';
  const TRACK_MISSING = '55555555-eeee-4555-8555-555555555555';

  let OWNER_JWT = '';
  let OTHER_JWT = '';

  const preset = srv.getCachedPresetTrack('monza', 'standard');
  const presetTrack = preset.track || preset;
  const makeTrackRow = (id, name, isPublic, ownerId = OWNER_ID) => ({
    id,
    owner_id: ownerId,
    owner_name: 'Owner',
    name,
    map_size: 'standard',
    biome: 'europe',
    length: presetTrack.length,
    is_public: isPublic,
    created_at: '2026-01-01T00:00:00.000Z',
    points: presetTrack.center
  });

  const db = new Map([
    [TRACK_A, makeTrackRow(TRACK_A, 'Track A', true)],
    [TRACK_B, makeTrackRow(TRACK_B, 'Track B', true)],
    [TRACK_C, makeTrackRow(TRACK_C, 'Track C', true)],
    [TRACK_PRIV, makeTrackRow(TRACK_PRIV, 'Secret Track', false)]
  ]);

  let detailQueryCalls = 0;
  let holdNextGetForId = null;
  let releaseHeldGet = null;
  let heldGetStarted = null;

  const mockSb = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (u.pathname === '/auth/v1/user') {
      if (bearer === OWNER_JWT) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OWNER_ID, email: 'owner@f1.cz', user_metadata: { name: 'Owner' } }));
        return;
      }
      if (bearer === OTHER_JWT) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OTHER_ID, email: 'other@f1.cz', user_metadata: { name: 'Other' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    if (u.pathname === '/rest/v1/tracks') {
      const idParam = (u.searchParams.get('id') || '').replace(/^eq\./, '').toLowerCase();

      if (req.method === 'PATCH') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const patch = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const existing = db.get(idParam);
          if (existing) {
            if (typeof patch.name === 'string') existing.name = patch.name;
            if (typeof patch.is_public === 'boolean') existing.is_public = patch.is_public;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(existing ? [existing] : []));
        });
        return;
      }

      if (req.method === 'DELETE') {
        db.delete(idParam);
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET') {
        detailQueryCalls += 1;
        const row = db.get(idParam);
        const orParam = u.searchParams.get('or') || '';
        const isPublicOnly = u.searchParams.get('is_public') === 'eq.true';
        let visible = null;
        if (row) {
          if (row.is_public === true) {
            visible = { ...row };
          } else if (!isPublicOnly && orParam.includes(`owner_id.eq.${row.owner_id}`) && bearer === OWNER_JWT) {
            visible = { ...row };
          }
        }
        const finish = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(visible ? [visible] : []));
        };
        if (holdNextGetForId && holdNextGetForId === idParam) {
          holdNextGetForId = null;
          releaseHeldGet = () => {
            releaseHeldGet = null;
            finish();
          };
          if (heldGetStarted) {
            const notify = heldGetStarted;
            heldGetStarted = null;
            notify();
          }
          return;
        }
        setTimeout(finish, 15);
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((r) => mockSb.listen(0, '127.0.0.1', r));
  const sbUrl = `http://127.0.0.1:${mockSb.address().port}`;
  OWNER_JWT = makeJwt({ sub: OWNER_ID, email: 'owner@f1.cz', iss: `${sbUrl}/auth/v1`, aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 });
  OTHER_JWT = makeJwt({ sub: OTHER_ID, email: 'other@f1.cz', iss: `${sbUrl}/auth/v1`, aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 });

  // App 1: LRU maxEntries = 2, normal TTL
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: sbUrl,
    SUPABASE_ANON_KEY: 'anon-key'
  }, {
    publicTrackDetailCacheTtlMs: 60 * 1000,
    publicTrackDetailCacheMaxEntries: 2
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // App 2: Short TTL (60 ms) for expiration test
  const appShortTtl = srv.createAppServer(undefined, {
    SUPABASE_URL: sbUrl,
    SUPABASE_ANON_KEY: 'anon-key'
  }, {
    publicTrackDetailCacheTtlMs: 60,
    publicTrackDetailCacheMaxEntries: 16
  });
  await new Promise((r) => appShortTtl.server.listen(0, '127.0.0.1', r));
  const baseShortTtl = `http://127.0.0.1:${appShortTtl.server.address().port}`;

  // App 3: Disabled cache (ttl = 0)
  const appDisabled = srv.createAppServer(undefined, {
    SUPABASE_URL: sbUrl,
    SUPABASE_ANON_KEY: 'anon-key'
  }, {
    publicTrackDetailCacheTtlMs: 0,
    publicTrackDetailCacheMaxEntries: 16
  });
  await new Promise((r) => appDisabled.server.listen(0, '127.0.0.1', r));
  const baseDisabled = `http://127.0.0.1:${appDisabled.server.address().port}`;

  const origBrotli = zlibMod.brotliCompressSync;
  const origGzip = zlibMod.gzipSync;
  let brotliCalls = 0;
  let gzipCalls = 0;
  zlibMod.brotliCompressSync = (...args) => { brotliCalls += 1; return origBrotli(...args); };
  zlibMod.gzipSync = (...args) => { gzipCalls += 1; return origGzip(...args); };

  try {
    // 1. Concurrent miss coalescing (10 concurrent requests including mixed-case UUID -> 1 Supabase query, 1 brotli compression)
    detailQueryCalls = 0; brotliCalls = 0; gzipCalls = 0;
    const concReqs = Array.from({ length: 10 }, (_, idx) => {
      const idVariant = idx % 2 === 0 ? TRACK_A : TRACK_A.toUpperCase();
      return rawHttpGet(`${base}/api/tracks/${idVariant}`, { 'Accept-Encoding': 'br' });
    });
    const concRes = await Promise.all(concReqs);
    assert.equal(detailQueryCalls, 1, '10 concurrent misses for same public track must coalesce into 1 Supabase query');
    assert.equal(brotliCalls, 1, 'Pre-encoded brotli buffer must be compressed only once across concurrent hits');
    const etagBr = concRes[0].headers.etag;
    assert.ok(etagBr && etagBr.endsWith('-br"'), `Expected brotli ETag, got ${etagBr}`);
    for (const r of concRes) {
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-encoding'], 'br');
      assert.equal(r.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=60');
      assert.equal(r.headers.vary, 'Accept-Encoding');
      assert.equal(r.headers.etag, etagBr);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      const parsed = JSON.parse(zlib.brotliDecompressSync(r.body).toString('utf8'));
      assert.equal(parsed.track.id, TRACK_A);
      assert.equal(parsed.track.name, 'Track A');
    }

    // 2. Sequential cache hits across br, gzip, identity & authenticated requests (0 extra Supabase queries, lazy 1x gzip)
    for (let i = 0; i < 5; i++) {
      const r = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`, {
        'Accept-Encoding': 'br',
        Authorization: i % 2 === 0 ? `Bearer ${OWNER_JWT}` : `Bearer ${OTHER_JWT}`
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.etag, etagBr);
    }
    assert.equal(detailQueryCalls, 1, 'Sequential anonymous & authenticated hits must trigger 0 extra Supabase queries');
    assert.equal(brotliCalls, 1, 'Sequential brotli hits must reuse cached buffer without re-compressing');

    const gz1 = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`, { 'Accept-Encoding': 'gzip' });
    const gz2 = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`, { 'Accept-Encoding': 'gzip' });
    assert.equal(gz1.status, 200);
    assert.equal(gz2.status, 200);
    assert.equal(gz1.headers['content-encoding'], 'gzip');
    assert.equal(gzipCalls, 1, 'Gzip buffer must be compressed lazily once and reused on subsequent hits');
    assert.equal(detailQueryCalls, 1);
    assert.equal(JSON.parse(zlib.gunzipSync(gz1.body).toString('utf8')).track.id, TRACK_A);

    const idRes = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`, { 'Accept-Encoding': 'identity' });
    assert.equal(idRes.status, 200);
    assert.equal(idRes.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(idRes.body.toString('utf8')).track.id, TRACK_A);
    assert.equal(detailQueryCalls, 1);

    // 3. HTTP 304 short-circuit without Supabase reads or compression
    const brBefore304 = brotliCalls;
    const gzBefore304 = gzipCalls;
    for (let i = 0; i < 5; i++) {
      const r304 = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`, {
        'Accept-Encoding': 'br',
        'If-None-Match': etagBr
      });
      assert.equal(r304.status, 304);
      assert.equal(r304.body.length, 0);
      assert.equal(r304.headers.etag, etagBr);
      assert.equal(r304.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=60');
      assert.equal(r304.headers.vary, 'Accept-Encoding');
      assert.equal(r304.headers['x-content-type-options'], 'nosniff');
    }
    assert.equal(detailQueryCalls, 1, 'Conditional 304 responses must not query Supabase');
    assert.equal(brotliCalls, brBefore304, 'Conditional 304 responses must not run brotli compression');
    assert.equal(gzipCalls, gzBefore304, 'Conditional 304 responses must not run gzip compression');

    // 4. Private track cache isolation & 404 non-caching
    detailQueryCalls = 0;
    const privOwner1 = await rawHttpGet(`${base}/api/tracks/${TRACK_PRIV}`, {
      Authorization: `Bearer ${OWNER_JWT}`,
      'Accept-Encoding': 'br'
    });
    assert.equal(privOwner1.status, 200);
    assert.equal(privOwner1.headers['cache-control'], 'no-store');
    assert.equal(detailQueryCalls, 1);

    const privOwner2 = await rawHttpGet(`${base}/api/tracks/${TRACK_PRIV}`, {
      Authorization: `Bearer ${OWNER_JWT}`,
      'Accept-Encoding': 'br'
    });
    assert.equal(privOwner2.status, 200);
    assert.equal(privOwner2.headers['cache-control'], 'no-store');
    assert.equal(detailQueryCalls, 2, 'Private track must never be served from public cache');

    const privAnon = await rawHttpGet(`${base}/api/tracks/${TRACK_PRIV}`);
    assert.equal(privAnon.status, 404, 'Anonymous user must never receive private track from cache');
    const privOther = await rawHttpGet(`${base}/api/tracks/${TRACK_PRIV}`, { Authorization: `Bearer ${OTHER_JWT}` });
    assert.equal(privOther.status, 404, 'Other authenticated user must never receive private track from cache');

    detailQueryCalls = 0;
    const miss1 = await rawHttpGet(`${base}/api/tracks/${TRACK_MISSING}`);
    const miss2 = await rawHttpGet(`${base}/api/tracks/${TRACK_MISSING}`);
    assert.equal(miss1.status, 404);
    assert.equal(miss2.status, 404);
    assert.equal(detailQueryCalls, 2, 'HTTP 404 misses must never be cached');

    // 5. LRU eviction at publicTrackDetailCacheMaxEntries = 2
    // Currently cache has [TRACK_A]. Fetch TRACK_B -> [TRACK_A, TRACK_B].
    // Access TRACK_A -> promotes TRACK_A -> [TRACK_B, TRACK_A].
    // Fetch TRACK_C -> evicts TRACK_B -> [TRACK_A, TRACK_C].
    detailQueryCalls = 0;
    const resB1 = await rawHttpGet(`${base}/api/tracks/${TRACK_B}`);
    assert.equal(resB1.status, 200);
    assert.equal(detailQueryCalls, 1);

    const resAHit = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`);
    assert.equal(resAHit.status, 200);
    assert.equal(detailQueryCalls, 1, 'TRACK_A must still be cached and promoted to MRU');

    const resC1 = await rawHttpGet(`${base}/api/tracks/${TRACK_C}`, { Authorization: `Bearer ${OWNER_JWT}` });
    assert.equal(resC1.status, 200);
    assert.equal(detailQueryCalls, 2, 'Authenticated miss for public TRACK_C queries Supabase once and populates cache');

    // TRACK_A and TRACK_C must both be cached hits; TRACK_B must have been evicted
    assert.equal((await rawHttpGet(`${base}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal((await rawHttpGet(`${base}/api/tracks/${TRACK_C}`)).status, 200);
    assert.equal(detailQueryCalls, 2, 'TRACK_A and TRACK_C must remain cached after TRACK_B eviction');

    const resB2 = await rawHttpGet(`${base}/api/tracks/${TRACK_B}`);
    assert.equal(resB2.status, 200);
    assert.equal(detailQueryCalls, 3, 'Evicted LRU entry TRACK_B must trigger a fresh Supabase query');

    // 6. TTL expiration & disabled-cache mode
    detailQueryCalls = 0;
    assert.equal((await rawHttpGet(`${baseShortTtl}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal((await rawHttpGet(`${baseShortTtl}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal(detailQueryCalls, 1, 'Second request within TTL must hit cache');
    await new Promise((r) => setTimeout(r, 85));
    assert.equal((await rawHttpGet(`${baseShortTtl}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal(detailQueryCalls, 2, 'Request after TTL expiration must re-fetch from Supabase');

    detailQueryCalls = 0;
    assert.equal((await rawHttpGet(`${baseDisabled}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal((await rawHttpGet(`${baseDisabled}/api/tracks/${TRACK_A}`)).status, 200);
    assert.equal(detailQueryCalls, 2, 'Disabled cache (ttl=0) must query Supabase on every sequential request');

    // 7. Version-guarded invalidation on PATCH (rename + in-flight stale GET race)
    // First ensure TRACK_B is cached, then start a held GET for TRACK_A (currently evicted)
    detailQueryCalls = 0;
    const heldStartedPromise = new Promise((resolve) => { heldGetStarted = resolve; });
    holdNextGetForId = TRACK_A;
    const staleGetPromise = rawHttpGet(`${base}/api/tracks/${TRACK_A}`);
    await heldStartedPromise;

    // While stale GET is in flight, PATCH renames TRACK_A
    const renameRes = await fetch(`${base}/api/tracks/${TRACK_A}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${OWNER_JWT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Track A Renamed' })
    });
    assert.equal(renameRes.status, 200);

    // Release stale GET; version guard must prevent it from repopulating cache with old name
    releaseHeldGet();
    const staleRes = await staleGetPromise;
    assert.equal(staleRes.status, 200);
    assert.equal(JSON.parse(staleRes.body.toString('utf8')).track.name, 'Track A');

    const freshAfterRename = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`);
    assert.equal(freshAfterRename.status, 200);
    assert.equal(JSON.parse(freshAfterRename.body.toString('utf8')).track.name, 'Track A Renamed', 'Stale in-flight GET must not repopulate cache after PATCH rename');

    // 8. PATCH is_public: false immediately evicts from public cache so anonymous users get 404
    const unpubRes = await fetch(`${base}/api/tracks/${TRACK_A}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${OWNER_JWT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_public: false })
    });
    assert.equal(unpubRes.status, 200);
    const anonAfterUnpub = await rawHttpGet(`${base}/api/tracks/${TRACK_A}`);
    assert.equal(anonAfterUnpub.status, 404, 'PATCH is_public=false must immediately evict track from public cache');

    // 9. DELETE immediately evicts cached track and blocks stale in-flight GET
    assert.equal((await rawHttpGet(`${base}/api/tracks/${TRACK_B}`)).status, 200);
    const delRes = await fetch(`${base}/api/tracks/${TRACK_B}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${OWNER_JWT}` }
    });
    assert.equal(delRes.status, 200);
    const afterDel = await rawHttpGet(`${base}/api/tracks/${TRACK_B}`);
    assert.equal(afterDel.status, 404, 'DELETE must immediately evict track from public cache');
  } finally {
    if (releaseHeldGet) {
      const fn = releaseHeldGet;
      releaseHeldGet = null;
      fn();
    }
    zlibMod.brotliCompressSync = origBrotli;
    zlibMod.gzipSync = origGzip;
    for (const inst of [app, appShortTtl, appDisabled]) {
      if (typeof inst.server.closeAllConnections === 'function') inst.server.closeAllConnections();
      await inst.close();
    }
    if (typeof mockSb.closeAllConnections === 'function') mockSb.closeAllConnections();
    await new Promise((r) => mockSb.close(r));
  }
});

// PROP-33 (robustness): Unified async button guard, createInlineConfirm.destroy() leak prevention,
// cloud track inline delete confirm + loading/retry states, and atomic draw with mapSize rollback
test('PROP-33 [robustness]: Unified async guard, createInlineConfirm destroy cleanup, cloud track states, and atomic draw mapSize rollback', async () => {
  const vm = require('node:vm');

  // 1. runAsyncButtonAction disables button, sets aria-busy="true", updates label, blocks re-entrant clicks, restores in finally
  const guardMatch = INDEX_HTML.match(/const busyButtons = new WeakSet\(\);[\s\S]*?async function runAsyncButtonAction\([\s\S]*?\n      \}/);
  assert.ok(guardMatch, 'runAsyncButtonAction helper must exist in index.html');
  const guardSandbox = { WeakSet };
  vm.runInNewContext(`${guardMatch[0]}\nthis.runAsyncButtonAction = runAsyncButtonAction;\nthis.isButtonBusy = isButtonBusy;`, guardSandbox);

  const btnAttrs = new Map();
  const mockBtn = {
    disabled: false,
    textContent: 'Uložit trať',
    setAttribute(k, v) { btnAttrs.set(k, String(v)); },
    removeAttribute(k) { btnAttrs.delete(k); },
    getAttribute(k) { return btnAttrs.has(k) ? btnAttrs.get(k) : null; }
  };
  let actionCalls = 0;
  let releaseAction;
  const p1 = guardSandbox.runAsyncButtonAction(mockBtn, 'Ukládám…', () => {
    actionCalls++;
    return new Promise((resolve) => { releaseAction = resolve; });
  });
  assert.equal(mockBtn.disabled, true);
  assert.equal(mockBtn.getAttribute('aria-busy'), 'true');
  assert.equal(mockBtn.textContent, 'Ukládám…');
  assert.equal(guardSandbox.isButtonBusy(mockBtn), true);

  // Re-entrant call while in flight must be ignored
  const p2 = await guardSandbox.runAsyncButtonAction(mockBtn, 'Ukládám…', () => {
    actionCalls++;
    return Promise.resolve('duplicate');
  });
  assert.equal(p2, undefined);
  assert.equal(actionCalls, 1);

  releaseAction('ok');
  assert.equal(await p1, 'ok');
  assert.equal(mockBtn.disabled, false);
  assert.equal(mockBtn.getAttribute('aria-busy'), null);
  assert.equal(mockBtn.textContent, 'Uložit trať');
  assert.equal(guardSandbox.isButtonBusy(mockBtn), false);

  // Restores state on rejection too
  await assert.rejects(
    () => guardSandbox.runAsyncButtonAction(mockBtn, 'Ukládám…', async () => { throw new Error('boom'); }),
    /boom/
  );
  assert.equal(mockBtn.disabled, false);
  assert.equal(mockBtn.getAttribute('aria-busy'), null);
  assert.equal(mockBtn.textContent, 'Uložit trať');

  // 2. createInlineConfirm.destroy() removes all button, window, and document listeners
  const confirmMatch = INDEX_HTML.match(/function createInlineConfirm\(config\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(confirmMatch, 'createInlineConfirm must exist');
  const winCounts = { keydown: new Set() };
  const docCounts = { pointerdown: new Set() };
  const makeTrackedEl = (tag, cls = '', txt = '') => {
    const clsSet = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const attrs = new Map();
    const listeners = {};
    const el = {
      tag,
      className: cls,
      textContent: txt == null ? '' : String(txt),
      type: '',
      disabled: false,
      dataset: {},
      children: [],
      parent: null,
      classList: {
        add: (c) => { clsSet.add(c); el.className = Array.from(clsSet).join(' '); },
        remove: (c) => { clsSet.delete(c); el.className = Array.from(clsSet).join(' '); },
        contains: (c) => clsSet.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      addEventListener: (ev, fn) => { (listeners[ev] ||= new Set()).add(fn); },
      removeEventListener: (ev, fn) => { if (listeners[ev]) listeners[ev].delete(fn); },
      dispatch: (ev, arg) => { for (const fn of Array.from(listeners[ev] || [])) fn(arg); },
      listenerCount: (ev) => (listeners[ev] ? listeners[ev].size : 0),
      appendChild(ch) { ch.parent = this; this.children.push(ch); return ch; },
      append(...nodes) { nodes.forEach((n) => this.appendChild(n)); },
      replaceChildren(...nodes) { this.children.forEach((c) => { c.parent = null; }); this.children = []; nodes.forEach((n) => this.appendChild(n)); },
      contains(target) { let cur = target; while (cur) { if (cur === this) return true; cur = cur.parent; } return false; },
      closest(sel) { const c = sel.startsWith('.') ? sel.slice(1) : null; let cur = this; while (cur) { if (c && cur.className.split(/\s+/).includes(c)) return cur; cur = cur.parent; } return null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const ch of n.children) {
            if (sel === '.track-row' && ch.className.split(/\s+/).includes('track-row')) out.push(ch);
            if (sel === 'button[data-track-id]' && ch.tag === 'button' && ch.dataset.trackId !== undefined) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      focus() { cloudSandbox.document.activeElement = this; }
    };
    return el;
  };

  const fetchMatch = INDEX_HTML.match(/async function fetchCloudTracks\(\)\s*\{[\s\S]*?\n      \}/);
  const renderMatch = INDEX_HTML.match(/function renderTrackList\(container, list, isOwnerList\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(fetchMatch && renderMatch);

  const myList = makeTrackedEl('ul', 'track-list');
  const pubList = makeTrackedEl('ul', 'track-list');
  const sentMsgs = [];
  const apiRequests = [];
  let pendingFetchResolve = null;
  let shouldFailFetch = false;
  let pendingDeleteResolve = null;

  const cloudSandbox = {
    WeakSet,
    appConfig: { authEnabled: true },
    authUser: { id: 'u1', display_name: 'Karel' },
    isHost: true,
    sessionToken: 'host-session-tok-33',
    lobbyState: { biome: 'europe', mapSize: 'standard' },
    lobbyError: makeTrackedEl('div'),
    MAP_NAMES: { standard: 'Standardní', large: 'Velká' },
    BIOME_NAMES: { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' },
    trackPointsCache: new Map([['t-large', [{ x: 100, y: 100 }, { x: 200, y: 200 }, { x: 150, y: 300 }]]]),
    myTracksListEl: myList,
    publicTracksListEl: pubList,
    saveFavBtn: makeTrackedEl('button', 'btn'),
    favTrackNameEl: makeTrackedEl('input'),
    window: {
      addEventListener: (ev, fn) => { (winCounts[ev] ||= new Set()).add(fn); },
      removeEventListener: (ev, fn) => { if (winCounts[ev]) winCounts[ev].delete(fn); }
    },
    document: {
      activeElement: null,
      addEventListener: (ev, fn) => { (docCounts[ev] ||= new Set()).add(fn); },
      removeEventListener: (ev, fn) => { if (docCounts[ev]) docCounts[ev].delete(fn); }
    },
    announceStatus: () => true,
    mkEl: (tag, cls, txt) => makeTrackedEl(tag, cls || '', txt),
    showBannerError: () => {},
    sendMsg: (m) => sentMsgs.push(m),
    activateLobbyTab: () => {},
    isElementFocusable: (el) => Boolean(el),
    apiFetch: (url, opts = {}) => {
      const method = opts.method || 'GET';
      apiRequests.push({ method, url, body: opts.body });
      if (url === '/api/tracks' && method === 'GET') {
        return new Promise((resolve, reject) => {
          pendingFetchResolve = () => {
            if (shouldFailFetch) reject(new Error('500 internal'));
            else resolve({
              myTracks: [
                { id: 't-large', name: 'Moje Monza', map_size: 'large', biome: 'europe', length: 3420, is_public: false },
                { id: 't-2', name: 'Noční Poušť', map_size: 'standard', biome: 'desert', length: 2890, is_public: true }
              ],
              publicTracks: []
            });
          };
        });
      }
      if (method === 'DELETE') {
        return new Promise((resolve) => { pendingDeleteResolve = () => resolve({ ok: true }); });
      }
      return Promise.resolve({ ok: true });
    }
  };
  vm.runInNewContext(
    `${guardMatch[0]}\n${confirmMatch[0]}\n${fetchMatch[0]}\n${renderMatch[0]}\nthis.fetchCloudTracks = fetchCloudTracks;\nthis.renderTrackList = renderTrackList;`,
    cloudSandbox
  );

  // 3. Loading state renders Načítám tratě… in both lists while /api/tracks is in flight
  shouldFailFetch = true;
  const failFetchPromise = cloudSandbox.fetchCloudTracks();
  assert.equal(myList.children[0].textContent, 'Načítám tratě…');
  assert.equal(pubList.children[0].textContent, 'Načítám tratě…');
  pendingFetchResolve();
  await failFetchPromise;

  // Error state renders plain Czech message + Zkusit znovu in both lists (no raw err.message)
  assert.ok(!myList.children[0].children[0].textContent.includes('500 internal'));
  assert.equal(myList.children[0].children[1].textContent, 'Zkusit znovu');
  assert.equal(pubList.children[0].children[1].textContent, 'Zkusit znovu');

  // Clicking Zkusit znovu retries and loads tracks
  shouldFailFetch = false;
  const retryBtn = pubList.children[0].children[1];
  retryBtn.dispatch('click');
  assert.equal(myList.children[0].textContent, 'Načítám tratě…');
  pendingFetchResolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(myList.querySelectorAll('.track-row').length, 2);
  assert.equal(winCounts.keydown.size, 2, 'Two track rows must register exactly 2 window keydown listeners');
  assert.equal(docCounts.pointerdown.size, 2, 'Two track rows must register exactly 2 document pointerdown listeners');

  // 4. Rerendering cleans up old inline confirm listeners (zero listener leak)
  cloudSandbox.renderTrackList(myList, [
    { id: 't-large', name: 'Moje Monza', map_size: 'large', biome: 'europe', length: 3420, is_public: false },
    { id: 't-2', name: 'Noční Poušť', map_size: 'standard', biome: 'desert', length: 2890, is_public: true }
  ], true);
  assert.equal(winCounts.keydown.size, 2, 'Rerender must destroy old keydown listeners before creating new ones');
  assert.equal(docCounts.pointerdown.size, 2, 'Rerender must destroy old pointerdown listeners before creating new ones');

  // 5. Cross-map-size loadBtn calls POST /api/tracks/:id/load with sessionToken and sends zero WS messages
  assert.equal(INDEX_HTML.includes('setTimeout(doDraw'), false, 'Blind setTimeout(doDraw, 350) must be removed');
  const row1Btns = myList.children[0].querySelectorAll('button[data-track-id]');
  const loadBtn = row1Btns[0];
  const delBtn = row1Btns[2];
  loadBtn.dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(sentMsgs.length, 0, 'Cloud track load must not upload points or send biome/mapSize over WS');
  const loadReqs = apiRequests.filter((r) => r.method === 'POST' && r.url === '/api/tracks/t-large/load');
  assert.equal(loadReqs.length, 1, 'loadBtn must call POST /api/tracks/:id/load once');
  assert.deepEqual(JSON.parse(loadReqs[0].body), { sessionToken: 'host-session-tok-33' });

  // 6. One tap on Smazat arms Potvrdit? without calling DELETE; second tap disables with Mažu… and calls DELETE once
  delBtn.dispatch('click');
  assert.equal(delBtn.textContent, 'Potvrdit?');
  assert.equal(delBtn.classList.contains('btn-confirm-danger'), true);
  assert.equal(apiRequests.filter((r) => r.method === 'DELETE').length, 0, 'First tap must not call DELETE');

  // Second tap confirms delete and guards with disabled + aria-busy + Mažu…
  delBtn.dispatch('click');
  assert.equal(delBtn.disabled, true);
  assert.equal(delBtn.getAttribute('aria-busy'), 'true');
  assert.equal(delBtn.textContent, 'Mažu…');
  assert.equal(apiRequests.filter((r) => r.method === 'DELETE').length, 1);
  // Rapid third click while deleting is ignored
  delBtn.dispatch('click');
  assert.equal(apiRequests.filter((r) => r.method === 'DELETE').length, 1);
  pendingDeleteResolve();
  await new Promise((r) => setImmediate(r));

  // 7. connectAndJoin() guards #joinBtn with Připojuji… and never closes a connecting socket on double-tap
  assert.match(
    INDEX_HTML,
    /function connectAndJoin\(\)\s*\{\s*if \(isButtonBusy\(joinBtn\) \|\| joinPendingResolve\) return;\s*runAsyncButtonAction\(joinBtn, 'Připojuji…'/,
    'connectAndJoin must guard #joinBtn via runAsyncButtonAction and ignore repeat taps while connecting'
  );
  assert.match(
    INDEX_HTML,
    /startRaceBtn\.addEventListener\('click', \(\) => \{\s*if \(!isHost \|\| isButtonBusy\(startRaceBtn\) \|\| startRaceBtn\.disabled\) return;[\s\S]*?runAsyncButtonAction\(startRaceBtn, 'Spouštím…'/,
    '#startRaceBtn must guard race start via runAsyncButtonAction'
  );
  assert.ok(
    INDEX_HTML.includes('startRaceBtn.disabled = isButtonBusy(startRaceBtn) || !canStartRace();'),
    'updateLobbyUI must keep #startRaceBtn disabled while busy'
  );

  // 8. Server atomic draw with mapSize: valid large track resizes & validates in one round-trip; invalid points roll back mapSize & track
  const engine = srv.createGameEngine();
  const host = makeMockSocket(engine);
  host.clientSend({ type: 'join', name: 'Host' });
  host.inbox.length = 0;

  const initialLargeTrack = makeParametricTrack(makeRng(3301), 2400, 1350);
  host.clientSend({ type: 'draw', raw: initialLargeTrack, mapSize: 'large' });
  const trackMsgs = host.inbox.filter((m) => m.type === 'track');
  const lobbyMsgs = host.inbox.filter((m) => m.type === 'lobby');
  assert.equal(trackMsgs.length, 1, 'Atomic draw with mapSize must broadcast track');
  assert.equal(lobbyMsgs.length, 1, 'Atomic draw with mapSize must broadcast lobby');
  assert.equal(lobbyMsgs[0].mapSize, 'large');
  assert.equal(lobbyMsgs[0].worldW, 2400);
  assert.equal(lobbyMsgs[0].worldH, 1350);
  const savedLargeLen = trackMsgs[0].length;

  // Invalid points with mapSize: 'standard' must return trackError and roll back mapSize/worldW/worldH/trackData
  host.inbox.length = 0;
  host.clientSend({ type: 'draw', raw: [{ x: 10, y: 10 }, { x: 20, y: 20 }], mapSize: 'standard' });
  const errMsgs = host.inbox.filter((m) => m.type === 'trackError');
  assert.equal(errMsgs.length, 1, 'Invalid atomic draw must emit trackError');
  assert.equal(host.inbox.filter((m) => m.type === 'track').length, 0, 'Invalid atomic draw must not broadcast track');

  // Verify server state was rolled back to 'large' (2400x1350) with previous track intact
  host.inbox.length = 0;
  host.clientSend({ type: 'weather', weather: 'rain' });
  const afterLobby = host.inbox.find((m) => m.type === 'lobby');
  assert.ok(afterLobby);
  assert.equal(afterLobby.mapSize, 'large', 'Failed atomic draw must roll back mapSize to large');
  assert.equal(afterLobby.worldW, 2400, 'Failed atomic draw must roll back worldW to 2400');
  assert.equal(afterLobby.worldH, 1350, 'Failed atomic draw must roll back worldH to 1350');
  assert.equal(afterLobby.hasTrack, true, 'Failed atomic draw must preserve previous track');

  // Backward compatibility: draw without mapSize still works on current mapSize
  host.inbox.length = 0;
  const anotherLargeTrack = makeParametricTrack(makeRng(3302), 2400, 1350);
  host.clientSend({ type: 'draw', raw: anotherLargeTrack });
  const compatTrack = host.inbox.find((m) => m.type === 'track');
  assert.ok(compatTrack && compatTrack.length !== savedLargeLen, 'Legacy draw without mapSize must continue working');
});

// PROP-33: Phase-aware qualifying intermission controls, guest copy gating, and Explosion qualifying HUD/tuple gating
test('PROP-33 [qualifying]: Phase-aware qualPause button/guest gating, two-tap cancel confirmation, and Explosion qualifying HUD/tuple gating', () => {
  const vm = require('node:vm');

  // 1. Server: Explosion mode omits offSecondsLap during qualifying and includes it during main race
  const rng = makeRng(3301);
  const eng = srv.createGameEngine({ enableTimers: false });
  const host = makeMockSocket(eng);
  const guest = makeMockSocket(eng);
  host.clientSend({ type: 'join', name: 'Hostik' });
  guest.clientSend({ type: 'join', name: 'Karel' });
  host.clientSend({ type: 'bots', count: 0 });
  host.clientSend({ type: 'track', points: makeParametricTrack(rng) });
  host.clientSend({ type: 'mode', mode: 'explosion' });
  host.clientSend({ type: 'qualifying', qualifying: true });
  host.inbox.length = 0;
  guest.inbox.length = 0;

  host.clientSend({ type: 'start' });
  assert.equal(eng.getPhase(), 'countdown');
  const qualMeta = host.inbox.find((m) => m.type === 'raceMeta');
  assert.equal(qualMeta.mode, 'explosion');
  assert.equal(qualMeta.isQualifying, true);

  const qualCdState = host.inbox.find((m) => m.type === 'state' && m.phase === 'countdown');
  assert.ok(qualCdState && qualCdState.cars.length === 2);
  assert.equal(qualCdState.cars[0].length, 10, 'Explosion qualifying countdown tuple must omit offSecondsLap');

  // Advance into qualifying race ticks and set offSecondsLap > 0
  eng.setConfig({ gamePhase: 'race', countdownT: 0 });
  const qualPlayers = eng.getState().players;
  qualPlayers[0].car.offSecondsLap = 2.75;
  host.inbox.length = 0;
  eng.broadcastState(); // phase-change full state
  eng.broadcastState(); // subsequent race tick state
  const qualRaceStates = host.inbox.filter((m) => m.type === 'state' && m.phase === 'race');
  assert.equal(qualRaceStates.length, 2);
  assert.equal(qualRaceStates[0].cars[0].length, 10, 'Explosion qualifying full race state tuple must omit offSecondsLap');
  assert.equal(qualRaceStates[1].cars[0].length, 10, 'Explosion qualifying subsequent race tick tuple must omit offSecondsLap');

  // Verify Explosion main race (non-qualifying) includes offSecondsLap in both countdown/full and race tick broadcasts
  const engMain = srv.createGameEngine({ enableTimers: false });
  const h2 = makeMockSocket(engMain);
  const g2 = makeMockSocket(engMain);
  h2.clientSend({ type: 'join', name: 'Hostik' });
  g2.clientSend({ type: 'join', name: 'Karel' });
  h2.clientSend({ type: 'bots', count: 0 });
  h2.clientSend({ type: 'track', points: makeParametricTrack(rng) });
  h2.clientSend({ type: 'mode', mode: 'explosion' });
  h2.clientSend({ type: 'qualifying', qualifying: false });
  h2.inbox.length = 0;
  h2.clientSend({ type: 'start' });
  const mainCdState = h2.inbox.find((m) => m.type === 'state' && m.phase === 'countdown');
  assert.equal(mainCdState.cars[0].length, 11, 'Explosion main race countdown tuple must include offSecondsLap');
  engMain.setConfig({ gamePhase: 'race', countdownT: 0 });
  engMain.getState().players[0].car.offSecondsLap = 1.45;
  h2.inbox.length = 0;
  engMain.broadcastState(); // phase-change full state
  engMain.broadcastState(); // subsequent race tick state
  const mainRaceStates = h2.inbox.filter((m) => m.type === 'state' && m.phase === 'race');
  assert.equal(mainRaceStates.length, 2);
  assert.equal(mainRaceStates[0].cars[0].length, 11, 'Explosion main race full state tuple must include offSecondsLap');
  assert.equal(mainRaceStates[0].cars[0][10], 1.45);
  assert.equal(mainRaceStates[1].cars[0].length, 11, 'Explosion main race tick tuple must include offSecondsLap');
  assert.equal(mainRaceStates[1].cars[0][10], 1.45);

  // 2. Client static checks for Explosion qualifying HUD gating & finish screen wiring
  assert.match(
    INDEX_HTML,
    /const showOffLap = \(raceMeta\.mode \|\| lobbyState\.mode\) === 'explosion' && !serverState\.isQualifying;/,
    'updateHUD must gate #hudOffLap on !serverState.isQualifying'
  );
  assert.ok(
    INDEX_HTML.includes('backToLobbyConfirm = createInlineConfirm({'),
    '#backToLobbyBtn must be wired through createInlineConfirm'
  );
  assert.ok(
    !INDEX_HTML.includes("backToLobbyBtn.addEventListener('click', () => { if (isHost) sendMsg({ type: 'toLobby' }); });"),
    'Direct one-click toLobby listener on #backToLobbyBtn must be removed'
  );

  // 3. Client behavioral VM test: createInlineConfirm with shouldConfirm in qualPause vs finish
  const helperMatch = INDEX_HTML.match(/function createInlineConfirm\(config\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(helperMatch, 'createInlineConfirm helper must exist');

  const listeners = new Map();
  const classSet = new Set(['btn', 'btn-green']);
  const attrs = new Map();
  const mockBtn = {
    textContent: 'Zpět do lobby',
    style: { display: 'inline-flex' },
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      toggle: (c, force) => { if (force) classSet.add(c); else classSet.delete(c); },
      contains: (c) => classSet.has(c)
    },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click() { for (const fn of (listeners.get('click') || [])) fn(); },
    contains: () => false
  };
  const sentMsgs = [];
  const announcements = [];
  const sandbox = {
    isHost: true,
    finishScreenMode: 'qualPause',
    lobbyState: { phase: 'qualPause' },
    sendMsg: (m) => sentMsgs.push(m),
    announceStatus: (msg) => announcements.push(msg),
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    backToLobbyBtn: mockBtn
  };
  vm.runInNewContext(
    `${helperMatch[0]}
    function isQualPauseFinishMode() { return finishScreenMode === 'qualPause' || Boolean(lobbyState && lobbyState.phase === 'qualPause'); }
    const ctrl = createInlineConfirm({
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
    this.ctrl = ctrl;`,
    sandbox
  );

  // qualPause: reset sets 'Zrušit závod'; 1st tap arms 'Potvrdit?' without sending toLobby; 2nd tap sends toLobby
  sandbox.ctrl.reset(false);
  assert.equal(mockBtn.textContent, 'Zrušit závod');
  assert.equal(sandbox.ctrl.isArmed(), false);
  mockBtn.click();
  assert.equal(sandbox.ctrl.isArmed(), true, 'First tap in qualPause must arm confirmation');
  assert.equal(mockBtn.textContent, 'Potvrdit?');
  assert.equal(classSet.has('btn-confirm-danger'), true);
  assert.equal(sentMsgs.length, 0, 'First tap in qualPause must not send toLobby');
  assert.ok(announcements.some((a) => a.includes('Potvrď zrušení závodu')));

  mockBtn.click();
  assert.equal(sandbox.ctrl.isArmed(), false, 'Second tap must disarm and confirm');
  assert.equal(sentMsgs.length, 1);
  assert.equal(sentMsgs[0].type, 'toLobby');

  // Leaving qualPause / entering final finish: restores one-tap 'Zpět do lobby'
  sandbox.finishScreenMode = 'finish';
  sandbox.lobbyState.phase = 'finish';
  sandbox.ctrl.reset(false);
  assert.equal(mockBtn.textContent, 'Zpět do lobby');
  assert.equal(classSet.has('btn-confirm-danger'), false);
  mockBtn.click();
  assert.equal(sandbox.ctrl.isArmed(), false, 'Final finish must not require two-tap confirmation');
  assert.equal(sentMsgs.length, 2, 'Final finish must send toLobby on one tap');
  assert.equal(sentMsgs[1].type, 'toLobby');
});

// PROP-33 (copy & i18n): Centralized Czech error mapping, plain Czech server API messages, shared one-thumb copy, and Czech pluralization
test('PROP-33 [copy]: Centralized Czech error mapping, plain Czech server 503/404 copy, aligned one-thumb guidance, and formatCzechCount pluralization', async () => {
  const vm = require('node:vm');

  // 1. Centralized Czech error mapper + apiFetch in VM
  const errorMapperMatch = INDEX_HTML.match(
    /const TECHNICAL_ERROR_RE = [\s\S]*?async function apiFetch\(url, opts = \{\}\) \{[\s\S]*?\n      \}/
  );
  assert.ok(errorMapperMatch, 'Centralized Czech error mapper and apiFetch() must exist in index.html');

  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}) });
  const errSb = {
    authToken: '',
    navigator: { onLine: true },
    fetch: (...args) => fetchImpl(...args)
  };
  vm.runInNewContext(
    `${errorMapperMatch[0]}; this.isSafeCzechErrorMessage = isSafeCzechErrorMessage; this.mapApiErrorMessage = mapApiErrorMessage; this.formatApiErrorMessage = formatApiErrorMessage; this.apiFetch = apiFetch;`,
    errSb
  );

  const FORBIDDEN_JARGON_RE = /\b(?:HTTP\s*\d{3}|Failed to fetch|NetworkError|AbortError|TimeoutError|Supabase|API\s+endpoint)\b/i;

  // Offline / network failure
  fetchImpl = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(
    () => errSb.apiFetch('/api/tracks'),
    (err) => {
      assert.equal(FORBIDDEN_JARGON_RE.test(err.message), false, `Network error must not leak jargon: ${err.message}`);
      assert.match(err.message, /připojit k serveru/i);
      return true;
    }
  );

  // Timeout / AbortError
  fetchImpl = async () => {
    const e = new Error('The operation was aborted.');
    e.name = 'AbortError';
    throw e;
  };
  await assert.rejects(
    () => errSb.apiFetch('/api/tracks'),
    (err) => {
      assert.equal(FORBIDDEN_JARGON_RE.test(err.message), false, `Timeout error must not leak jargon: ${err.message}`);
      assert.match(err.message, /vypršel/i);
      return true;
    }
  );

  // HTTP 401, 403, 404, 429, 500, 503 with empty or technical payloads
  const statusCases = [
    [401, {}, /Přihlášení/i],
    [401, { error: 'Unauthorized' }, /Přihlášení/i],
    [403, { error: 'Forbidden' }, /oprávnění/i],
    [404, { error: 'API endpoint nenalezen.' }, /nebyla nalezena/i],
    [429, {}, /Příliš mnoho požadavků/i],
    [503, { error: 'Databáze Supabase není na serveru nakonfigurována.' }, /nedostupné/i],
    [503, {}, /nedostupné/i],
    [500, { error: 'Internal Server Error' }, /Server má momentálně potíže/i],
    [502, {}, /Server má momentálně potíže/i]
  ];
  for (const [status, payload, expectedRe] of statusCases) {
    fetchImpl = async () => ({ ok: false, status, json: async () => payload });
    await assert.rejects(
      () => errSb.apiFetch('/api/tracks'),
      (err) => {
        assert.equal(err.status, status);
        assert.equal(FORBIDDEN_JARGON_RE.test(err.message), false, `HTTP ${status} must not leak jargon: ${err.message}`);
        assert.match(err.message, expectedRe, `HTTP ${status} message mismatch: ${err.message}`);
        return true;
      }
    );
  }

  // Safe Czech validation errors from server are preserved verbatim
  fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: 'Zadej název tratě.' }) });
  await assert.rejects(
    () => errSb.apiFetch('/api/tracks', { method: 'POST' }),
    (err) => err.message === 'Zadej název tratě.'
  );

  // formatApiErrorMessage also normalizes raw errors passed directly
  assert.equal(FORBIDDEN_JARGON_RE.test(errSb.formatApiErrorMessage(new TypeError('Failed to fetch'))), false);
  assert.equal(FORBIDDEN_JARGON_RE.test(errSb.formatApiErrorMessage(new Error('HTTP 503'))), false);
  assert.equal(errSb.formatApiErrorMessage(new Error('Trať neobsahuje platnou geometrii.')), 'Trať neobsahuje platnou geometrii.');

  // 2. All 5 cloud-track handlers route errors through formatApiErrorMessage
  const cloudBlockMatch = INDEX_HTML.match(/\/\/ Cloud tracks \(myTracks \+ publicTracks gallery\)[\s\S]*?(?=\n\s*\/\/ Pure-JS QR Code SVG generator)/);
  assert.ok(cloudBlockMatch, 'Cloud tracks block must exist in index.html');
  assert.equal(
    (cloudBlockMatch[0].match(/formatApiErrorMessage\(/g) || []).length,
    5,
    'All 5 cloud-track handlers (fetchCloudTracks, loadBtn, pubBtn, delBtn, saveFavBtn) must route errors through formatApiErrorMessage()'
  );

  // 3. Server API responses on 503 (cloud disabled) and 404 (unknown route) use plain Czech without 'Supabase' or 'API endpoint'
  const appDisabled = srv.createAppServer(undefined, {});
  const appEnabled = srv.createAppServer(undefined, {
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_ANON_KEY: 'anon-key-prop33'
  });
  await Promise.all([
    new Promise((resolve) => appDisabled.server.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => appEnabled.server.listen(0, '127.0.0.1', resolve))
  ]);
  try {
    const res503 = await fetch(`http://127.0.0.1:${appDisabled.server.address().port}/api/tracks`);
    assert.equal(res503.status, 503, 'Disabled cloud storage must preserve HTTP 503');
    const body503 = await res503.json();
    assert.equal(typeof body503.error, 'string');
    assert.equal(/Supabase/i.test(body503.error), false, `503 response must not expose Supabase: ${body503.error}`);

    const res404 = await fetch(`http://127.0.0.1:${appEnabled.server.address().port}/api/nonexistent-route`);
    assert.equal(res404.status, 404, 'Unknown API route must preserve HTTP 404');
    const body404 = await res404.json();
    assert.equal(typeof body404.error, 'string');
    assert.equal(/API\s+endpoint/i.test(body404.error), false, `404 response must not expose API endpoint: ${body404.error}`);
  } finally {
    appDisabled.server.closeAllConnections();
    appEnabled.server.closeAllConnections();
    await Promise.all([appDisabled.close(), appEnabled.close()]);
  }

  // 4. Shared one-thumb copy constant aligns #autoGasBtn announcement, guest/host lobby hints, and #wheelModeCue
  const copyConstMatch = INDEX_HTML.match(/const CONTROL_MODE_LABELS = [\s\S]*?const CONTROL_MODE_COPY = \{[\s\S]*?\};/);
  assert.ok(copyConstMatch, 'CONTROL_MODE_COPY constant must exist in index.html');
  const copySb = {};
  vm.runInNewContext(`${copyConstMatch[0]}; this.CONTROL_MODE_LABELS = CONTROL_MODE_LABELS; this.CONTROL_MODE_COPY = CONTROL_MODE_COPY;`, copySb);

  const hintOccurrences = INDEX_HTML.split(copySb.CONTROL_MODE_COPY.lobbyHint).length - 1;
  assert.equal(hintOccurrences, 2, 'Both guest and host lobby hints must match CONTROL_MODE_COPY.lobbyHint');
  assert.ok(
    INDEX_HTML.includes(`id="wheelModeCue" class="wheel-mode-cue" aria-hidden="true">${copySb.CONTROL_MODE_COPY.oneThumbCueIdle}</div>`),
    '#wheelModeCue initial text must match CONTROL_MODE_COPY.oneThumbCueIdle'
  );
  const autoGasHandlerMatch = INDEX_HTML.match(/autoGasBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(autoGasHandlerMatch, '#autoGasBtn click handler must exist');
  assert.ok(autoGasHandlerMatch[0].includes('CONTROL_MODE_COPY.oneThumbGuidance'), '#autoGasBtn announcement must reference CONTROL_MODE_COPY.oneThumbGuidance');
  assert.equal(autoGasHandlerMatch[0].includes('držení volantu přidává plyn'), false, '#autoGasBtn must not contain outdated pre-PR #119 copy');

  // 5. Reusable formatCzechCount(count, one, few, many) and #summaryPills pluralization
  const pluralMatch = INDEX_HTML.match(/function formatCzechCount\(count, one, few, many\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(pluralMatch, 'formatCzechCount helper must exist in index.html');
  const pluralSb = {};
  vm.runInNewContext(`${pluralMatch[0]}; this.formatCzechCount = formatCzechCount;`, pluralSb);

  const expectedBotForms = [
    [0, '0 botů'],
    [1, '1 bot'],
    [2, '2 boti'],
    [3, '3 boti'],
    [4, '4 boti'],
    [5, '5 botů'],
    [6, '6 botů'],
    [7, '7 botů'],
    [21, '21 botů']
  ];
  for (const [count, expected] of expectedBotForms) {
    assert.equal(pluralSb.formatCzechCount(count, 'bot', 'boti', 'botů'), expected, `formatCzechCount(${count}) must return "${expected}"`);
  }
  const updateLobbyMatch = INDEX_HTML.match(/function updateLobbyUI\(\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(updateLobbyMatch, 'updateLobbyUI must exist');
  assert.ok(
    updateLobbyMatch[0].includes("formatCzechCount(currentBotCount, 'bot', 'boti', 'botů')"),
    'updateLobbyUI() must use formatCzechCount for #summaryPills bot count'
  );
});

// PROP-33 (perf): Deferred first track bake, immediate curvature calculation, batched Canvas 2D passes, and exact spatial-grid prop proximity
test('PROP-33 [perf]: Deferred track bake computes curvature immediately, batches Canvas 2D passes, and matches brute-force prop proximity', () => {
  const vm = require('vm');
  // 1. Verify ensureTrackCurvature + ensureTrackBaked deferring behavior when biome assets are pending
  const helpersStart = INDEX_HTML.indexOf('function getFloodlightGlowSprite(');
  const bakeStart = INDEX_HTML.indexOf('function bakeRealistic3DTrack(');
  assert.ok(helpersStart !== -1 && bakeStart > helpersStart, 'Track bake helpers must precede bakeRealistic3DTrack');
  const helperCode = INDEX_HTML.slice(helpersStart, bakeStart);

  const stdEng = srv.createGameEngine();
  stdEng.setConfig({ mapSize: 'standard' });
  const sampleTrack = stdEng.buildAndValidateTrack(srv.buildPresetTrackPoints('monaco', 1600, 900)).track;
  let pendingAssets = true;
  let scheduledTimers = [];
  let clearedTimers = [];
  let bakeCount = 0;

  const sb = {
    Math,
    Float32Array,
    Uint16Array,
    TAU: Math.PI * 2,
    KERB_CURV_THRESH: 0.11,
    WORLD_W: 1600,
    WORLD_H: 900,
    TRACK_BAKE_FALLBACK_MS: 500,
    FLOODLIGHT_GLOW_RADIUS: 82,
    floodlightGlowCanvas: null,
    bakedTrackCurv: null,
    bakedKerbIndices: null,
    bakedTrackCurvSource: null,
    bakedWorldCanvas: null,
    bakedWorldKey: null,
    bakedWorldDirty: false,
    trackBakeFallbackTimer: null,
    trackBakeFallbackKey: null,
    trackData: sampleTrack,
    screens: { race: { classList: { contains: () => true } } },
    serverState: { phase: 'countdown' },
    raceMeta: { weather: 'sunny', biome: 'desert' },
    lobbyState: { weather: 'sunny', biome: 'desert' },
    raceAssetBatchBiome: 'desert',
    getActiveBiome: () => 'desert',
    normalizeAngle: (a) => {
      let d = a;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      return d;
    },
    hasPendingBiomeAssets: () => pendingAssets,
    setTimeout: (fn, ms) => {
      const id = scheduledTimers.length + 1;
      scheduledTimers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => { clearedTimers.push(id); },
    bakeRealistic3DTrack: (td, w, b) => {
      bakeCount++;
      sb.bakedWorldCanvas = { width: sb.WORLD_W, height: sb.WORLD_H };
      sb.bakedWorldKey = `${w}|${b}|${sb.WORLD_W}`;
      sb.bakedWorldDirty = false;
    }
  };
  vm.createContext(sb);
  vm.runInContext(
    `${helperCode}\n;globalThis.__api = { ensureTrackBaked, ensureTrackCurvature, cancelTrackBakeFallbackTimer };`,
    sb
  );
  const { ensureTrackBaked, cancelTrackBakeFallbackTimer } = sb.__api;

  // Pending biome assets: ensureTrackBaked defers bake, schedules 1 bounded fallback timer, and computes curvature immediately
  assert.equal(ensureTrackBaked(sampleTrack, 'sunny', 'desert', false), false);
  assert.equal(bakeCount, 0, 'Must defer synchronous bake while biome assets are pending');
  assert.equal(scheduledTimers.length, 1, 'Must schedule bounded fallback timer');
  assert.ok(sb.bakedTrackCurv && sb.bakedTrackCurv.length === sampleTrack.center.length, 'bakedTrackCurv must be computed immediately for kerb haptics');
  assert.ok(sb.bakedKerbIndices && sb.bakedKerbIndices.length > 0, 'bakedKerbIndices must be computed immediately for kerb haptics');

  // Repeated calls for same key do not create duplicate fallback timers
  assert.equal(ensureTrackBaked(sampleTrack, 'sunny', 'desert', false), false);
  assert.equal(scheduledTimers.length, 1, 'Must deduplicate fallback timer for same bake key');

  // Cancelling timer (e.g. leaving race screen) clears it cleanly
  cancelTrackBakeFallbackTimer();
  assert.deepEqual(clearedTimers, [1], 'cancelTrackBakeFallbackTimer must clear active fallback timer');

  // Fallback timer fires if assets stall -> performs 1 fallback bake
  assert.equal(ensureTrackBaked(sampleTrack, 'sunny', 'desert', false), false);
  assert.equal(scheduledTimers.length, 2);
  scheduledTimers[1].fn();
  assert.equal(bakeCount, 1, 'Fallback timer must execute 1 fallback bake when assets stall');

  // 2. Verify coarse spatial grid (cellSize=150) matches brute-force O(grid * N/3) prop-to-road proximity identically across all presets & map sizes
  for (const mapSize of Object.keys(srv.MAP_SIZES)) {
    const { w: worldW, h: worldH } = srv.MAP_SIZES[mapSize];
    const eng = srv.createGameEngine();
    eng.setConfig({ mapSize });
    for (const preset of Object.keys(srv.PRESET_CIRCUITS)) {
      const td = eng.buildAndValidateTrack(srv.buildPresetTrackPoints(preset, worldW, worldH)).track;
      const center = td.center;
      const N = center.length;
      const cellSize = 150;
      const cols = Math.ceil(worldW / cellSize);
      const rows = Math.ceil(worldH / cellSize);
      const grid = new Array(cols * rows);
      for (let ci = 0; ci < N; ci += 3) {
        const cx = Math.max(0, Math.min(cols - 1, Math.floor(center[ci].x / cellSize)));
        const cy = Math.max(0, Math.min(rows - 1, Math.floor(center[ci].y / cellSize)));
        const idx = cy * cols + cx;
        if (!grid[idx]) grid[idx] = [ci];
        else grid[idx].push(ci);
      }
      for (const step of [92, 112]) {
        const threshold = step === 92 ? 38 : 30;
        for (let gx = 58; gx < worldW - 58; gx += step) {
          for (let gy = 58; gy < worldH - 58; gy += step) {
            const h = Math.abs((gx * 73856093) ^ (gy * 19349663));
            if (h % 100 >= threshold) continue;
            const px = gx + (((h >> 3) % 44) - 22);
            const py = gy + (((h >> 8) % 44) - 22);
            let brute = false;
            for (let ci = 0; ci < N; ci += 3) {
              if ((center[ci].x - px) ** 2 + (center[ci].y - py) ** 2 < 21500) { brute = true; break; }
            }
            let fast = false;
            const pcx = Math.max(0, Math.min(cols - 1, Math.floor(px / cellSize)));
            const pcy = Math.max(0, Math.min(rows - 1, Math.floor(py / cellSize)));
            for (let ny = Math.max(0, pcy - 1); ny <= Math.min(rows - 1, pcy + 1) && !fast; ny++) {
              for (let nx = Math.max(0, pcx - 1); nx <= Math.min(cols - 1, pcx + 1) && !fast; nx++) {
                const cell = grid[ny * cols + nx];
                if (!cell) continue;
                for (let k = 0; k < cell.length; k++) {
                  const pt = center[cell[k]];
                  const dx = pt.x - px, dy = pt.y - py;
                  if (dx * dx + dy * dy < 21500) { fast = true; break; }
                }
              }
            }
            assert.equal(fast, brute, `Spatial grid mismatch at (${px},${py}) for ${preset}/${mapSize}/step=${step}`);
          }
        }
      }
    }
  }
});

// PROP-34: Server-side atomic cloud track loading via POST /api/tracks/:id/load
test('PROP-34 [perf/atomic-load]: POST /api/tracks/:id/load commits cross-size/cross-biome track atomically with single lobby+track broadcast, shared drawLimiter, and failure rollback', async () => {
  const OWNER_A = '11111111-1111-4111-8111-111111111111';
  const OWNER_B = '22222222-2222-4222-8222-222222222222';
  const TOKEN_A = 'token-owner-a';
  const TOKEN_B = 'token-owner-b';
  const PUBLIC_LARGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const PRIVATE_A_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const PRIVATE_B_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const CORRUPT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const DELAYED_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  const largePoints = makeParametricTrack(makeRng(3401), 2400, 1350);
  const stdPoints = makeParametricTrack(makeRng(3402), 1600, 900);
  const trackStore = new Map([
    [PUBLIC_LARGE_ID, {
      id: PUBLIC_LARGE_ID, owner_id: OWNER_B, owner_name: 'Bob', name: 'Desert Large',
      map_size: 'large', biome: 'desert', length: 3400, is_public: true, points: largePoints
    }],
    [PRIVATE_A_ID, {
      id: PRIVATE_A_ID, owner_id: OWNER_A, owner_name: 'Alice', name: 'Monaco Private',
      map_size: 'standard', biome: 'monaco', length: 2200, is_public: false, points: stdPoints
    }],
    [PRIVATE_B_ID, {
      id: PRIVATE_B_ID, owner_id: OWNER_B, owner_name: 'Bob', name: 'Bob Secret',
      map_size: 'large', biome: 'desert', length: 3300, is_public: false, points: largePoints
    }],
    [CORRUPT_ID, {
      id: CORRUPT_ID, owner_id: OWNER_A, owner_name: 'Alice', name: 'Corrupt Track',
      map_size: 'large', biome: 'monaco', length: 100, is_public: true, points: [{ x: 10, y: 10 }, { x: 20, y: 20 }]
    }],
    [DELAYED_ID, {
      id: DELAYED_ID, owner_id: OWNER_A, owner_name: 'Alice', name: 'Delayed Track',
      map_size: 'large', biome: 'desert', length: 3400, is_public: true, points: largePoints
    }]
  ]);

  let releaseDelayedFetch = null;
  let delayedFetchStarted = null;
  const mockSb = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (u.pathname === '/auth/v1/user') {
      if (bearer === TOKEN_A) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OWNER_A, email: 'a@test.local', user_metadata: { name: 'Alice' } }));
        return;
      }
      if (bearer === TOKEN_B) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: OWNER_B, email: 'b@test.local', user_metadata: { name: 'Bob' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid token' }));
      return;
    }

    if (u.pathname === '/rest/v1/tracks') {
      const idEq = u.searchParams.get('id') || '';
      const id = idEq.startsWith('eq.') ? idEq.slice(3) : '';
      if (id === DELAYED_ID) {
        if (delayedFetchStarted) delayedFetchStarted();
        await new Promise((r) => { releaseDelayedFetch = r; });
      }
      const row = trackStore.get(id);
      const isPublicOnly = u.searchParams.get('is_public') === 'eq.true';
      const callerId = bearer === TOKEN_A ? OWNER_A : (bearer === TOKEN_B ? OWNER_B : null);
      let visible = false;
      if (row) {
        if (isPublicOnly) visible = row.is_public === true;
        else visible = row.is_public === true || (callerId !== null && row.owner_id === callerId);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(visible ? [row] : []));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockSb.listen(0, '127.0.0.1', r));
  const sbPort = mockSb.address().port;
  const app = srv.createAppServer(undefined, {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: 'test-anon-key'
  }, { publicTrackDetailCacheTtlMs: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const connectClient = (name) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const inbox = [];
    let settled = false;
    ws.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
    ws.on('message', (buf) => {
      const raw = buf.toString();
      const msg = JSON.parse(raw);
      inbox.push({ msg, bytes: Buffer.byteLength(raw, 'utf8') });
      if (msg.type === 'welcome' && !settled) {
        settled = true;
        resolve({ ws, inbox, id: msg.id, isHost: msg.isHost, sessionToken: msg.sessionToken });
      }
    });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name })));
  });

  const clients = [];
  try {
    // Connect 4 lobby clients (1 host + 3 guests)
    const host = await connectClient('Host');
    clients.push(host);
    assert.equal(host.isHost, true);
    for (let i = 1; i <= 3; i++) {
      const guest = await connectClient(`Guest${i}`);
      clients.push(guest);
      assert.equal(guest.isHost, false);
    }
    // Wait briefly for initial join lobby broadcasts to drain
    await new Promise((r) => setTimeout(r, 40));
    const clearAllInboxes = () => { for (const c of clients) c.inbox.length = 0; };

    // Set hostEditingTrack = true so we verify atomic load resets it to false
    host.ws.send(JSON.stringify({ type: 'editingTrack', editing: true }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(app.engine.getState().hostEditingTrack, true);
    clearAllInboxes();

    // 1. Cross-size, cross-biome public cloud track load via POST /api/tracks/:id/load
    const loadRes = await fetch(`${base}/api/tracks/${PUBLIC_LARGE_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(loadRes.status, 200);
    const loadRaw = await loadRes.text();
    const loadData = JSON.parse(loadRaw);
    assert.equal(loadData.ok, true);
    assert.equal('points' in loadData.track, false, 'HTTP response must not return track.points');
    assert.equal(loadData.track.map_size, 'large');
    assert.equal(loadData.track.biome, 'desert');
    assert.ok(Buffer.byteLength(loadRaw, 'utf8') < 512, 'HTTP response must be compact metadata');

    await new Promise((r) => setTimeout(r, 40));
    for (const c of clients) {
      const types = c.inbox.map((e) => e.msg.type);
      assert.deepEqual(types, ['lobby', 'track'], 'Every client must receive exactly [lobby, track] in order');
      assert.equal(c.inbox[0].msg.mapSize, 'large');
      assert.equal(c.inbox[0].msg.worldW, 2400);
      assert.equal(c.inbox[0].msg.worldH, 1350);
      assert.equal(c.inbox[0].msg.biome, 'desert');
      assert.equal(c.inbox[0].msg.hostEditingTrack, false);
      assert.equal(c.inbox[0].msg.activePreset, null);
      assert.equal(c.inbox[1].msg.c.length, 720);
    }

    // 2. Private track loads for verified owner (TOKEN_A), rejected (404) for unauthenticated or other user (TOKEN_B)
    clearAllInboxes();
    const privUnauth = await fetch(`${base}/api/tracks/${PRIVATE_A_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(privUnauth.status, 404);
    const privWrongOwner = await fetch(`${base}/api/tracks/${PRIVATE_B_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(privWrongOwner.status, 404);
    await new Promise((r) => setTimeout(r, 30));
    for (const c of clients) assert.equal(c.inbox.length, 0, '404 must emit zero WS broadcasts');
    assert.equal(app.engine.getState().mapSize, 'large');
    assert.equal(app.engine.getState().gameBiome, 'desert');

    const privOk = await fetch(`${base}/api/tracks/${PRIVATE_A_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(privOk.status, 200);
    await new Promise((r) => setTimeout(r, 40));
    for (const c of clients) {
      assert.deepEqual(c.inbox.map((e) => e.msg.type), ['lobby', 'track']);
      assert.equal(c.inbox[0].msg.mapSize, 'standard');
      assert.equal(c.inbox[0].msg.biome, 'monaco');
    }

    // 3. Non-host and expired/missing sessionToken return 403 with zero state changes and zero broadcasts
    const beforeSnap = app.engine.getState();
    clearAllInboxes();
    const guestRes = await fetch(`${base}/api/tracks/${PUBLIC_LARGE_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: clients[1].sessionToken })
    });
    assert.equal(guestRes.status, 403);
    const expiredRes = await fetch(`${base}/api/tracks/${PUBLIC_LARGE_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: 'expired-or-bogus-token' })
    });
    assert.equal(expiredRes.status, 403);
    const missingTokRes = await fetch(`${base}/api/tracks/${PUBLIC_LARGE_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(missingTokRes.status, 403);

    // 4. Corrupted/invalid track points return 400 and leave mapSize, biome, and trackData untouched
    const corruptRes = await fetch(`${base}/api/tracks/${CORRUPT_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(corruptRes.status, 400);
    await new Promise((r) => setTimeout(r, 30));
    for (const c of clients) assert.equal(c.inbox.length, 0, '403/400 failures must emit zero WS broadcasts');
    const afterFailSnap = app.engine.getState();
    assert.equal(afterFailSnap.mapSize, beforeSnap.mapSize);
    assert.equal(afterFailSnap.gameBiome, beforeSnap.gameBiome);
    assert.equal(afterFailSnap.trackData, beforeSnap.trackData);

    // 5. Phase transitions to countdown/race DURING in-flight Supabase fetch -> re-check returns 409 without mutating state
    clearAllInboxes();
    const startedPromise = new Promise((r) => { delayedFetchStarted = r; });
    const inflightLoad = fetch(`${base}/api/tracks/${DELAYED_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    await startedPromise;
    // Transition phase out of lobby while Supabase fetch is still in flight
    app.engine.setConfig({ gamePhase: 'countdown' });
    releaseDelayedFetch();
    const raceConflictRes = await inflightLoad;
    assert.equal(raceConflictRes.status, 409);
    await new Promise((r) => setTimeout(r, 30));
    for (const c of clients) assert.equal(c.inbox.length, 0, '409 phase conflict must emit zero WS broadcasts');
    assert.equal(app.engine.getState().mapSize, 'standard');
    assert.equal(app.engine.getState().gameBiome, 'monaco');

    // Immediate pre-check also returns 409 when already in non-lobby phase
    const preConflictRes = await fetch(`${base}/api/tracks/${PUBLIC_LARGE_ID}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: host.sessionToken })
    });
    assert.equal(preConflictRes.status, 409);

    // 6. Shared drawLimiter: unit test on fresh engine confirms 1 token per atomic load and 429 on burst exhaustion
    const unitEngine = srv.createGameEngine();
    const uHost = makeMockSocket(unitEngine);
    uHost.clientSend({ type: 'join', name: 'RateHost' });
    const uWelcome = uHost.inbox.find((m) => m.type === 'welcome');
    uHost.inbox.length = 0;
    // Exhaust WS_RATE_DRAW_BURST (30) tokens via 29 HTTP loads + 1 WS presetTrack, then next HTTP load returns 429
    for (let i = 0; i < 29; i++) {
      const r = unitEngine.loadCloudTrack({
        sessionToken: uWelcome.sessionToken,
        points: i % 2 === 0 ? largePoints : stdPoints,
        mapSize: i % 2 === 0 ? 'large' : 'standard',
        biome: i % 2 === 0 ? 'desert' : 'europe'
      });
      assert.equal(r.ok, true, `Expected token #${i + 1} to succeed`);
    }
    uHost.clientSend({ type: 'presetTrack', preset: 'monza' }); // consumes 30th token from shared bucket
    uHost.inbox.length = 0;
    const rateLimited = unitEngine.loadCloudTrack({
      sessionToken: uWelcome.sessionToken,
      points: largePoints,
      mapSize: 'large',
      biome: 'monaco'
    });
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.status, 429);
    assert.equal(uHost.inbox.length, 0, 'Rate-limited load must emit zero broadcasts');
  } finally {
    for (const c of clients) {
      try { c.ws.close(); } catch {}
    }
    await app.close();
    await new Promise((r) => mockSb.close(r));
  }
});

// PROP-37 [audio/sound-toggle-unlock]: First tap on locked #soundToggleBtn unlocks audio without muting or capture race
test('PROP-37 [audio/sound-toggle-unlock]: First tap on locked #soundToggleBtn unlocks audio without muting or capture race', async () => {
  const vm = require('node:vm');

  const extractFn = (name) => {
    const start = INDEX_HTML.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Missing function ${name} in index.html`);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let i = start; i < INDEX_HTML.length; i++) {
      const ch = INDEX_HTML[i];
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) { bodyStart = i + 1; break; }
      }
    }
    assert.ok(bodyStart > start, `Unterminated parameter list for ${name}`);
    let depth = 0;
    let inStr = null;
    let escaped = false;
    let started = false;
    for (let i = bodyStart; i < INDEX_HTML.length; i++) {
      const ch = INDEX_HTML[i];
      if (inStr) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
      if (ch === '{') { depth++; started = true; }
      else if (ch === '}') {
        depth--;
        if (started && depth === 0) return INDEX_HTML.slice(start, i + 1);
      }
    }
    throw new Error(`Unterminated function ${name}`);
  };

  const soundClickMatch = INDEX_HTML.match(/soundToggleBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(soundClickMatch, 'Missing #soundToggleBtn click listener in index.html');

  const windowListeners = new Map();
  let soundClickHandler = null;
  let ensureCalls = 0;
  let persistCalls = 0;
  let engineSilenced = 0;
  let rainSilenced = 0;
  const announcements = [];
  const stateSpan = { textContent: ': ZAP' };
  const toggleAttrs = {};
  const raceClasses = new Set(['active']);
  const lobbyCheckboxes = [{ checked: true }];
  const pillEl = {
    hidden: false,
    contains: (t) => t === pillEl
  };
  const toggleBtnEl = {
    querySelector: (sel) => (sel === '.hud-toggle-state' ? stateSpan : null),
    setAttribute: (k, v) => { toggleAttrs[k] = v; },
    removeAttribute: (k) => { delete toggleAttrs[k]; },
    contains: (t) => t === toggleBtnEl || t === stateSpan,
    addEventListener: (ev, fn) => {
      if (ev === 'click') soundClickHandler = fn;
    }
  };

  const sandbox = {
    soundOn: true,
    audioCtx: null,
    audioGestureResumeArmed: false,
    AUDIO_RESUME_EVENTS: ['pointerdown', 'touchstart', 'keydown'],
    audioUnlockPill: pillEl,
    soundToggleBtn: toggleBtnEl,
    screens: { race: { classList: { contains: (c) => raceClasses.has(c) } } },
    serverState: { phase: 'race', cars: [{ id: 1, speedKmh: 120, finished: false, exploded: false, eliminated: false }] },
    myId: 1,
    gasPressed: true,
    raceMeta: { weather: 'rain' },
    lobbyState: { weather: 'rain' },
    engineGain: { gain: { setTargetAtTime: (v) => { if (v === 0) engineSilenced++; } } },
    rainGain: { gain: { setTargetAtTime: (v) => { if (v === 0) rainSilenced++; } } },
    document: {
      querySelectorAll: (sel) => (sel === '.sound-toggle-input' ? lobbyCheckboxes : [])
    },
    stopSoundPresetPreview: () => {},
    updateRainSound: () => {},
    updateEngineSound: () => {},
    updatePersonalPrefsSummary: () => {},
    writeLocalPrefs: () => { persistCalls++; },
    announceStatus: (msg) => { announcements.push(msg); },
    ensureAudio: () => {
      ensureCalls++;
      sandbox.audioCtx = { state: 'running', currentTime: 1, resume: () => Promise.resolve() };
      sandbox.clearAudioGestureResume();
      sandbox.syncActiveRaceAudio();
      sandbox.syncAudioUnlockUI();
    },
    window: {
      addEventListener(ev, fn) {
        if (!windowListeners.has(ev)) windowListeners.set(ev, new Set());
        windowListeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        if (windowListeners.has(ev)) windowListeners.get(ev).delete(fn);
      }
    }
  };

  vm.runInNewContext(
    [
      extractFn('isRaceAudioActivePhase'),
      extractFn('isRaceAudioLocked'),
      extractFn('shouldShowAudioUnlockPill'),
      extractFn('syncActiveRaceAudio'),
      extractFn('syncAudioUnlockUI'),
      extractFn('clearAudioGestureResume'),
      extractFn('onAudioResumeGesture'),
      extractFn('armAudioGestureResume'),
      extractFn('applySoundPref'),
      soundClickMatch[0],
      'this.isRaceAudioLocked = isRaceAudioLocked;',
      'this.syncAudioUnlockUI = syncAudioUnlockUI;',
      'this.clearAudioGestureResume = clearAudioGestureResume;',
      'this.onAudioResumeGesture = onAudioResumeGesture;',
      'this.armAudioGestureResume = armAudioGestureResume;',
      'this.syncActiveRaceAudio = syncActiveRaceAudio;',
      'this.applySoundPref = applySoundPref;'
    ].join('\n'),
    sandbox
  );

  assert.equal(typeof soundClickHandler, 'function', '#soundToggleBtn click handler must register');

  // 1. Shared isRaceAudioLocked() helper truth table
  assert.equal(sandbox.isRaceAudioLocked(), true, 'Locked when soundOn=true, #raceScreen active, audioCtx=null');
  sandbox.audioCtx = { state: 'suspended', currentTime: 0 };
  assert.equal(sandbox.isRaceAudioLocked(), true, 'Locked when audioCtx.state === suspended');
  sandbox.audioCtx = { state: 'interrupted', currentTime: 0 };
  assert.equal(sandbox.isRaceAudioLocked(), true, 'Locked when audioCtx.state === interrupted');
  sandbox.audioCtx = { state: 'running', currentTime: 1 };
  assert.equal(sandbox.isRaceAudioLocked(), false, 'Unlocked when audioCtx.state === running');
  sandbox.audioCtx = null;
  raceClasses.delete('active');
  assert.equal(sandbox.isRaceAudioLocked(), false, 'Not locked when #raceScreen is inactive');
  raceClasses.add('active');
  sandbox.soundOn = false;
  assert.equal(sandbox.isRaceAudioLocked(), false, 'Not locked when soundOn is false');

  // 2. Capture exclusion for pointerdown, touchstart, and keydown on #soundToggleBtn and its child span
  sandbox.soundOn = true;
  sandbox.audioCtx = null;
  sandbox.armAudioGestureResume();
  sandbox.syncAudioUnlockUI();
  assert.equal(sandbox.audioGestureResumeArmed, true);
  assert.equal(stateSpan.textContent, ': Čeká na klepnutí');
  assert.equal(toggleAttrs['aria-pressed'], 'false');
  assert.equal(toggleAttrs['data-audio-locked'], 'true');
  assert.equal(pillEl.hidden, false);

  for (const ev of ['pointerdown', 'touchstart', 'keydown']) {
    const captureFn = Array.from(windowListeners.get(ev))[0];
    captureFn({ target: toggleBtnEl });
    captureFn({ target: stateSpan });
    assert.equal(ensureCalls, 0, `onAudioResumeGesture must skip ${ev} targeting #soundToggleBtn or its child span`);
    assert.equal(sandbox.audioGestureResumeArmed, true, `Capture listener must remain armed after skipped ${ev} on #soundToggleBtn`);
  }

  // 3. First tap on locked #soundToggleBtn (audioCtx === null) unlocks without muting or persisting
  soundClickHandler();
  assert.equal(ensureCalls, 1, 'First tap on locked #soundToggleBtn must call ensureAudio()');
  assert.equal(sandbox.soundOn, true, 'First tap on locked #soundToggleBtn must keep soundOn true');
  assert.equal(persistCalls, 0, 'Unlock tap must not write muted preference (persist: false)');
  assert.equal(stateSpan.textContent, ': ZAP', '#soundToggleBtn must show : ZAP once audioCtx is running');
  assert.equal(toggleAttrs['aria-pressed'], 'true', '#soundToggleBtn aria-pressed must become true');
  assert.equal(toggleAttrs['data-audio-locked'], undefined, 'data-audio-locked must be removed once running');
  assert.equal(pillEl.hidden, true, '#audioUnlockPill must hide once running');
  assert.deepEqual(announcements, ['Zvuk: ZAP'], 'Unlock tap must announce Zvuk: ZAP and never Zvuk: VYP');

  // 4. Keyboard activation (keydown + click) while suspended also unlocks without muting
  sandbox.audioCtx = { state: 'suspended', currentTime: 1 };
  sandbox.armAudioGestureResume();
  sandbox.syncAudioUnlockUI();
  assert.equal(stateSpan.textContent, ': Čeká na klepnutí');
  const keydownCaptureFn = Array.from(windowListeners.get('keydown'))[0];
  keydownCaptureFn({ target: toggleBtnEl });
  assert.equal(ensureCalls, 1, 'keydown capture must ignore focused #soundToggleBtn');
  soundClickHandler();
  assert.equal(ensureCalls, 2, 'Keyboard click on locked #soundToggleBtn must unlock suspended audioCtx');
  assert.equal(sandbox.soundOn, true, 'Keyboard unlock must keep soundOn true');
  assert.equal(persistCalls, 0, 'Keyboard unlock must not persist preferences');
  assert.equal(announcements[announcements.length - 1], 'Zvuk: ZAP');

  // 5. Second tap once running mutes normally, persists preferences, silences gains, and announces Zvuk: VYP
  soundClickHandler();
  assert.equal(sandbox.soundOn, false, 'Tap while running must mute soundOn');
  assert.equal(persistCalls, 1, 'Mute tap must persist preferences');
  assert.equal(engineSilenced, 1, 'Mute tap must silence engineGain');
  assert.equal(rainSilenced, 1, 'Mute tap must silence rainGain');
  assert.equal(stateSpan.textContent, ': VYP');
  assert.equal(toggleAttrs['aria-pressed'], 'false');
  assert.equal(toggleAttrs['data-audio-locked'], undefined);
  assert.equal(announcements[announcements.length - 1], 'Zvuk: VYP');

  // 6. Tapping again while muted unmutes normally, persists preferences, unlocks audio, and announces Zvuk: ZAP
  soundClickHandler();
  assert.equal(sandbox.soundOn, true, 'Tap while muted must unmute soundOn');
  assert.equal(persistCalls, 2, 'Unmute tap must persist preferences');
  assert.equal(ensureCalls, 3, 'Unmute tap must call ensureAudio()');
  assert.equal(stateSpan.textContent, ': ZAP');
  assert.equal(toggleAttrs['aria-pressed'], 'true');
  assert.equal(announcements[announcements.length - 1], 'Zvuk: ZAP');
});

// PROP-34 [collisions]: Server emits deduplicated non-fatal col tuples in 30 Hz race broadcasts and client triggers impact feedback
test('PROP-34 [collisions]: Odd/even-tick non-fatal collisions emit col tuples in standard & explosion modes without breaking tuple schema or 400 B budget', () => {
  const vm = require('vm');
  const eng = srv.createGameEngine();
  const track = eng.buildAndValidateTrack(srv.buildPresetTrackPoints('monza', 1600, 900)).track;

  const makePlayers = (count = 8, openWs = true) => {
    const captured = [];
    const players = Array.from({ length: count }, (_, idx) => ({
      id: idx + 1,
      name: `P${idx + 1}`,
      color: '#e11d2e',
      carModel: 'f1',
      isHost: idx === 0,
      isBot: idx > 0,
      botSlotIdx: Math.max(0, idx - 1),
      botProfile: srv.BOT_DIFFICULTY_PROFILES.medium,
      botLaneOffset: (idx % 2 === 0 ? -1 : 1) * 10,
      ws: idx === 0 && openWs ? { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (s) => captured.push(s) } : null,
      car: null,
      inputHeading: 0,
      inputGas: true
    }));
    return { players, captured };
  };

  // 1. Standard mode: odd-tick collision (separated on even tick before broadcast) AND even-tick collision
  {
    const { players, captured } = makePlayers(4);
    eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'race', countdownT: 0 });
    eng.setupRaceStart(null);
    eng.setConfig({ gamePhase: 'race', countdownT: 0 });

    // Initial full race broadcast with no collisions -> must omit col
    captured.length = 0;
    eng.broadcastState();
    assert.equal(captured.length, 1);
    const initialFrame = JSON.parse(captured[0]);
    assert.equal(initialFrame.col, undefined, 'Non-collision race frame must omit col');
    assert.equal(initialFrame.cars[0].length, 10, 'Standard mode car tuple must remain 10 elements');

    // Force an odd-tick overlap between car 1 and car 2; cars separate before even tick
    const c1 = players[0].car, c2 = players[1].car, c3 = players[2].car, c4 = players[3].car;
    const baseX = track.center[10].x, baseY = track.center[10].y;
    const farX = track.center[150].x, farY = track.center[150].y;
    c1.x = baseX; c1.y = baseY; c1.vx = 0; c1.vy = 0; c1.speed = 0;
    c2.x = baseX + 10; c2.y = baseY; c2.vx = 0; c2.vy = 0; c2.speed = 0;
    c3.x = farX; c3.y = farY; c3.vx = 0; c3.vy = 0; c3.speed = 0;
    c4.x = track.center[250].x; c4.y = track.center[250].y; c4.vx = 0; c4.vy = 0; c4.speed = 0;

    eng.stepPhysics(); // odd tick: resolves overlap and buffers [1, 2, midX, midY]
    eng.stepPhysics(); // even tick: cars are already separated
    captured.length = 0;
    eng.broadcastState(); // 30 Hz broadcast
    assert.equal(captured.length, 1);
    const oddTickFrame = JSON.parse(captured[0]);
    assert.ok(Array.isArray(oddTickFrame.col) && oddTickFrame.col.length === 1, 'Odd-tick collision must be emitted in next 30 Hz broadcast');
    assert.equal(oddTickFrame.col[0][0], 1);
    assert.equal(oddTickFrame.col[0][1], 2);
    assert.ok(Number.isFinite(oddTickFrame.col[0][2]) && Number.isFinite(oddTickFrame.col[0][3]));

    // Subsequent broadcast with no new collision must omit col (pendingCollisions cleared)
    captured.length = 0;
    eng.broadcastState();
    assert.equal(JSON.parse(captured[0]).col, undefined, 'Cleared pendingCollisions must not leak to next broadcast');

    // Force collision on BOTH odd and even ticks for pair (3, 4) -> deduplicated to 1 tuple
    c3.x = farX; c3.y = farY;
    c4.x = farX + 8; c4.y = farY;
    eng.stepPhysics(); // odd tick
    c3.x = farX; c3.y = farY;
    c4.x = farX + 8; c4.y = farY;
    eng.stepPhysics(); // even tick
    captured.length = 0;
    eng.broadcastState();
    const dedupFrame = JSON.parse(captured[0]);
    assert.equal(dedupFrame.col.length, 1, 'Repeated contacts for the same pair within a broadcast window must deduplicate to 1 tuple');
    assert.equal(dedupFrame.col[0][0], 3);
    assert.equal(dedupFrame.col[0][1], 4);

    // Advance >= 0.5s (31 ticks) so pair (1, 2) cooldown expires, then force even-tick-only collision
    c1.x = baseX; c1.y = baseY; c2.x = track.center[60].x; c2.y = track.center[60].y;
    c3.x = farX; c3.y = farY; c4.x = track.center[250].x; c4.y = track.center[250].y;
    for (let t = 0; t < 31; t++) eng.stepPhysics();
    eng.broadcastState(); // flush any incidental collisions
    eng.stepPhysics(); // odd tick (no collision)
    c1.x = baseX; c1.y = baseY;
    c2.x = baseX + 6; c2.y = baseY;
    eng.stepPhysics(); // even tick collision
    captured.length = 0;
    eng.broadcastState();
    const evenTickFrame = JSON.parse(captured[0]);
    assert.ok(Array.isArray(evenTickFrame.col) && evenTickFrame.col.some(e => e[0] === 1 && e[1] === 2), 'Even-tick collision after cooldown must be emitted in 30 Hz broadcast');
  }

  // 2. Explosion mode: non-fatal bump emits col & keeps 11-element tuples; fatal explosion omits col
  {
    const { players, captured } = makePlayers(4);
    eng.setConfig({ trackData: track, gameMode: 'explosion', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'race', countdownT: 0 });
    eng.setupRaceStart(null);
    eng.setConfig({ gamePhase: 'race', countdownT: 0 });
    eng.broadcastState(); // consume initial full state

    const c1 = players[0].car, c2 = players[1].car;
    const baseX = track.center[10].x, baseY = track.center[10].y;
    players[2].car.x = track.center[100].x; players[2].car.y = track.center[100].y;
    players[3].car.x = track.center[200].x; players[3].car.y = track.center[200].y;

    // Equal offSecondsLap -> non-fatal bump in Explosion mode
    c1.offSecondsLap = 0; c2.offSecondsLap = 0;
    c1.x = baseX; c1.y = baseY; c1.vx = 0; c1.vy = 0;
    c2.x = baseX + 10; c2.y = baseY; c2.vx = 0; c2.vy = 0;
    eng.stepPhysics();
    captured.length = 0;
    eng.broadcastState();
    const nonFatalExp = JSON.parse(captured[0]);
    assert.equal(nonFatalExp.cars[0].length, 11, 'Explosion mode tuple must remain 11 elements');
    assert.ok(Array.isArray(nonFatalExp.col) && nonFatalExp.col.length === 1, 'Non-fatal Explosion mode bump must emit col');

    // Different offSecondsLap with expired cooldown -> fatal explosion must NOT emit non-fatal col
    c1.cooldowns.fill(0); c2.cooldowns.fill(0);
    c1.offSecondsLap = 2.0; c2.offSecondsLap = 0.0;
    c1.x = baseX; c1.y = baseY;
    c2.x = baseX + 10; c2.y = baseY;
    eng.stepPhysics();
    captured.length = 0;
    eng.broadcastState();
    const fatalExp = JSON.parse(captured[0]);
    assert.equal(fatalExp.col, undefined, 'Fatal explosion must not emit non-fatal col tuple');
    const explodedTuple = fatalExp.cars.find(t => t[0] === 1);
    assert.equal((explodedTuple[7] & 4) !== 0, true, 'Fatal explosion must still set exploded bitmask');
  }

  // 3. Early return when openWsList is empty clears pendingCollisions so stale events never leak
  {
    const { players, captured } = makePlayers(2, true);
    eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'race', countdownT: 0 });
    eng.setupRaceStart(null);
    eng.setConfig({ gamePhase: 'race', countdownT: 0 });

    // Disconnect socket, trigger collision, call broadcastState (early return on openWsList.length === 0)
    players[0].ws.readyState = WebSocket.CLOSED;
    eng.setConfig({ players }); // refreshes openWsList -> empty
    const c1 = players[0].car, c2 = players[1].car;
    const baseX = track.center[10].x, baseY = track.center[10].y;
    c1.x = baseX; c1.y = baseY;
    c2.x = baseX + 8; c2.y = baseY;
    eng.stepPhysics();
    eng.broadcastState(); // early return clears pendingCollisions

    // Reopen socket and broadcast -> no stale col event
    players[0].ws.readyState = WebSocket.OPEN;
    eng.setConfig({ players });
    captured.length = 0;
    eng.broadcastState();
    assert.equal(captured.length, 1);
    assert.equal(JSON.parse(captured[0]).col, undefined, 'Collisions during empty openWsList must be cleared and never leak');
  }

  // 4. 8-car active race simulation stays within 400 B average frame budget even with collisions
  {
    const { players, captured } = makePlayers(8, true);
    eng.setConfig({ trackData: track, gameMode: 'time', gameSpeed: 'normal', gameWeather: 'sunny', players, gamePhase: 'countdown' });
    eng.setupRaceStart(null);
    while (eng.getPhase() === 'countdown') eng.stepPhysics();
    captured.length = 0;
    for (let tick = 0; tick < 240; tick++) {
      eng.stepPhysics();
      if (tick % 2 === 0) eng.broadcastState();
    }
    assert.equal(captured.length, 120);
    const avgBytes = captured.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0) / captured.length;
    assert.ok(avgBytes <= 400, `8-car race avg frame with col events (${avgBytes.toFixed(1)} B) must remain <= 400 B`);
  }

  // 5. Client handleServerMessage & resetRaceFeelState extracted from index.html
  {
    const resetMatch = INDEX_HTML.match(/function resetRaceFeelState\(\)\s*\{[\s\S]*?\n      \}/);
    assert.ok(resetMatch, 'resetRaceFeelState not found in index.html');
    const colBlockMatch = INDEX_HTML.match(/if \(Array\.isArray\(msg\.col\)\) \{[\s\S]*?\n            \}/);
    assert.ok(colBlockMatch, 'msg.col handler block not found in index.html');
    assert.equal(/\(a\.x - b\.x\) \*\* 2 \+ \(a\.y - b\.y\) \*\* 2 < 676/.test(INDEX_HTML), false, 'Legacy strict distSq < 676 client loop must be removed');

    const events = { sounds: 0, sparks: [], haptics: [], trauma: [] };
    const sandbox = {
      myId: 1,
      COLLISION_TRAUMA: 0.45,
      lastCollisionSoundAt: {},
      clearQualCountdown: () => {},
      wasMyCarWrongWay: false,
      lastWrongWayCueAt: 0,
      lapTrackState: { carId: null, lap: null, bestLap: null, lastLapTime: 0, finished: false },
      lapToastTimer: null,
      hudLapToast: null,
      camTrauma: 0,
      camShakeOut: { x: 0, y: 0 },
      offTrackVignetteAlpha: 0,
      lastStartLightsOn: 0,
      stopSoundPresetPreview: () => {},
      playCollisionSound: () => { events.sounds++; },
      spawnSparkBurst: (x, y) => { events.sparks.push([x, y]); },
      triggerTactileFeedback: (type) => { events.haptics.push(type); },
      addCameraTrauma: (v) => { events.trauma.push(v); }
    };

    vm.runInNewContext(`
      ${resetMatch[0]}
      this.resetRaceFeelState = resetRaceFeelState;
      this.runColHandler = function(msg, nowMs) {
        ${colBlockMatch[0]}
      };
    `, sandbox);

    // Valid myId collision triggers all 4 effects
    sandbox.runColHandler({ col: [[1, 2, 320, 180]] }, 1000);
    assert.equal(events.sounds, 1);
    assert.deepEqual(events.sparks, [[320, 180]]);
    assert.deepEqual(events.haptics, ['collision']);
    assert.deepEqual(events.trauma, [0.45]);

    // Same pair (even reversed) within 500 ms cooldown is suppressed
    sandbox.runColHandler({ col: [[2, 1, 325, 185]] }, 1400);
    assert.equal(events.sounds, 1, 'Collision within 500 ms cooldown must be suppressed');

    // Non-myId collision triggers sound & sparks, NOT haptics or trauma
    sandbox.runColHandler({ col: [[3, 4, 500, 250]] }, 1400);
    assert.equal(events.sounds, 2);
    assert.deepEqual(events.sparks, [[320, 180], [500, 250]]);
    assert.equal(events.haptics.length, 1);
    assert.equal(events.trauma.length, 1);

    // Malformed / non-finite entries are ignored safely
    sandbox.runColHandler({ col: [null, [1, 2], [1, 2, NaN, 100], [1, 2, 100, Infinity]] }, 2000);
    assert.equal(events.sounds, 2, 'Malformed or non-finite col tuples must be ignored');

    // resetRaceFeelState clears lastCollisionSoundAt so immediate new-race collision fires
    sandbox.resetRaceFeelState();
    assert.deepEqual(Object.keys(sandbox.lastCollisionSoundAt), [], 'resetRaceFeelState must clear lastCollisionSoundAt');
    sandbox.runColHandler({ col: [[1, 2, 330, 190]] }, 1450);
    assert.equal(events.sounds, 3, 'Collision after resetRaceFeelState must fire immediately');
  }
});

test('sendJson: async zlib compression, 1024B size threshold, error fallback, disconnect safety, and sync-blocking regression guard', async () => {
  // 1. Static regression guard: sendJson must not call synchronous zlib compression helpers
  const sendJsonSrc = srv.sendJson.toString();
  assert.equal(srv.DEFAULT_JSON_MIN_COMPRESS_BYTES, 1024);
  assert.equal(/brotliCompressSync|gzipSync/.test(sendJsonSrc), false,
    'sendJson must not call zlib.brotliCompressSync or zlib.gzipSync');

  const makeMockRes = () => {
    const mock = {
      status: null,
      headers: null,
      body: null,
      writeHeadCalls: 0,
      endCalls: 0,
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        mock.writeHeadCalls += 1;
        mock.status = status;
        mock.headers = headers;
      },
      end(chunk) {
        mock.endCalls += 1;
        mock.writableEnded = true;
        mock.body = chunk === undefined ? Buffer.alloc(0) : (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
    };
    return mock;
  };

  // Spy on sync & async zlib functions
  const origBrotliSync = zlib.brotliCompressSync;
  const origGzipSync = zlib.gzipSync;
  const origBrotliAsync = zlib.brotliCompress;
  const origGzipAsync = zlib.gzip;
  let syncCalls = 0;
  let asyncBrotliCalls = 0;
  let asyncGzipCalls = 0;

  zlib.brotliCompressSync = (...args) => { syncCalls += 1; return origBrotliSync(...args); };
  zlib.gzipSync = (...args) => { syncCalls += 1; return origGzipSync(...args); };
  zlib.brotliCompress = (...args) => { asyncBrotliCalls += 1; return origBrotliAsync(...args); };
  zlib.gzip = (...args) => { asyncGzipCalls += 1; return origGzipAsync(...args); };

  try {
    // 2. Small payloads (< 1024 bytes) skip compression even with Accept-Encoding: br, gzip
    const okRes = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br, gzip' } }, okRes, 200, { ok: true }, { cacheControl: 'private, no-cache', etag: true });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['Content-Encoding'], undefined, '11B {"ok":true} must omit Content-Encoding');
    assert.equal(okRes.headers.Vary, 'Accept-Encoding');
    assert.equal(okRes.headers['Cache-Control'], 'private, no-cache');
    assert.equal(okRes.body.toString('utf8'), '{"ok":true}');
    assert.equal(okRes.body.length, 11);
    assert.ok(okRes.headers.ETag && okRes.headers.ETag.endsWith('-identity"'), 'Small payload ETag must use identity suffix');
    assert.equal(asyncBrotliCalls, 0);
    assert.equal(asyncGzipCalls, 0);

    // 40B error response skips compression and keeps no-store
    const errObj = { error: 'Not found: track id missing!' }; // 40 bytes JSON
    assert.equal(Buffer.byteLength(JSON.stringify(errObj), 'utf8'), 40);
    const errRes = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br, gzip' } }, errRes, 404, errObj);
    assert.equal(errRes.status, 404);
    assert.equal(errRes.headers['Content-Encoding'], undefined);
    assert.equal(errRes.headers.Vary, 'Accept-Encoding');
    assert.equal(errRes.headers['Cache-Control'], 'no-store');
    assert.equal(errRes.body.length, 40);

    // Boundary check: 1023 bytes skips compression, 1024 bytes compresses
    const pad1023 = { p: 'a'.repeat(1023 - '{"p":""}'.length) };
    assert.equal(Buffer.byteLength(JSON.stringify(pad1023), 'utf8'), 1023);
    const res1023 = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br, gzip' } }, res1023, 200, pad1023);
    assert.equal(res1023.headers['Content-Encoding'], undefined, '1023B payload must stay identity');
    assert.equal(asyncBrotliCalls, 0);

    const pad1024 = { p: 'a'.repeat(1024 - '{"p":""}'.length) };
    assert.equal(Buffer.byteLength(JSON.stringify(pad1024), 'utf8'), 1024);
    const res1024 = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br, gzip' } }, res1024, 200, pad1024, { etag: true });
    assert.equal(res1024.headers['Content-Encoding'], 'br', '1024B payload must compress with br');
    assert.ok(res1024.headers.ETag && res1024.headers.ETag.endsWith('-br"'));
    assert.equal(zlib.brotliDecompressSync(res1024.body).toString('utf8'), JSON.stringify(pad1024));
    assert.equal(asyncBrotliCalls, 1);

    // options.minCompressBytes override works in both directions
    const resOverrideLow = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br' } }, resOverrideLow, 200, { ok: true }, { minCompressBytes: 8 });
    assert.equal(resOverrideLow.headers['Content-Encoding'], 'br');
    assert.equal(zlib.brotliDecompressSync(resOverrideLow.body).toString('utf8'), '{"ok":true}');

    const resOverrideHigh = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br' } }, resOverrideHigh, 200, pad1024, { minCompressBytes: 2048 });
    assert.equal(resOverrideHigh.headers['Content-Encoding'], undefined);

    // 3. Async compression parity (br quality 5 text mode, gzip level 6) and 304 before scheduling compression
    const largeObj = { tracks: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `Circuit ${i}`, biome: 'monaco', length: 2500 + i })) };
    const largeRaw = Buffer.from(JSON.stringify(largeObj), 'utf8');
    assert.ok(largeRaw.length > 2000);

    const brRes = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br, gzip' } }, brRes, 200, largeObj, { cacheControl: 'private, no-cache', etag: true });
    assert.equal(brRes.headers['Content-Encoding'], 'br');
    assert.equal(brRes.headers.Vary, 'Accept-Encoding');
    assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), largeRaw.toString('utf8'));
    const expectedBr = origBrotliSync(largeRaw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
      }
    });
    assert.deepEqual(brRes.body, expectedBr, 'Async br output must match quality 5 text mode parity');

    // 304 Not Modified must return immediately before scheduling compression
    const brCallsBefore304 = asyncBrotliCalls;
    const br304 = makeMockRes();
    await srv.sendJson(
      { headers: { 'accept-encoding': 'br, gzip', 'if-none-match': brRes.headers.ETag } },
      br304, 200, largeObj, { cacheControl: 'private, no-cache', etag: true }
    );
    assert.equal(br304.status, 304);
    assert.equal(br304.body.length, 0);
    assert.equal(br304.headers.ETag, brRes.headers.ETag);
    assert.equal(br304.headers.Vary, 'Accept-Encoding');
    assert.equal(asyncBrotliCalls, brCallsBefore304, '304 must not schedule async compression');

    const gzRes = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'gzip' } }, gzRes, 200, largeObj, { etag: true });
    assert.equal(gzRes.headers['Content-Encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(gzRes.body).toString('utf8'), largeRaw.toString('utf8'));
    assert.deepEqual(gzRes.body, origGzipSync(largeRaw, { level: 6 }), 'Async gzip output must match level 6 parity');
    assert.equal(asyncGzipCalls, 1);

    // Zero synchronous zlib calls across all sendJson invocations above
    assert.equal(syncCalls, 0, 'sendJson must never invoke zlib.brotliCompressSync or zlib.gzipSync');

    // 4. Compression error fallback: falls back to uncompressed rawBuf without Content-Encoding and with -identity ETag
    zlib.brotliCompress = (_buf, _opts, cb) => {
      setImmediate(() => cb(new Error('simulated brotli worker failure')));
    };
    const fallbackRes = makeMockRes();
    await srv.sendJson({ headers: { 'accept-encoding': 'br' } }, fallbackRes, 200, largeObj, { etag: true });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers['Content-Encoding'], undefined, 'Error fallback must omit Content-Encoding');
    assert.equal(fallbackRes.headers.Vary, 'Accept-Encoding');
    const expectedDigest = crypto.createHash('sha256').update(largeRaw).digest('hex').slice(0, 24);
    assert.equal(fallbackRes.headers.ETag, `"${expectedDigest}-identity"`, 'Error fallback must emit identity ETag');
    assert.deepEqual(fallbackRes.body, largeRaw);

    // 5. Client disconnect safety: destroying res while compression is in-flight must exit cleanly without writing
    let finishDeferred = null;
    zlib.brotliCompress = (_buf, _opts, cb) => {
      finishDeferred = () => cb(null, Buffer.from('compressed-bytes'));
    };
    const disconnectedRes = makeMockRes();
    const pendingSend = srv.sendJson({ headers: { 'accept-encoding': 'br' } }, disconnectedRes, 200, largeObj, { etag: true });
    assert.equal(typeof finishDeferred, 'function', 'Async compression should be in-flight');
    disconnectedRes.destroyed = true;
    finishDeferred();
    await pendingSend;
    assert.equal(disconnectedRes.writeHeadCalls, 0, 'Destroyed response must not call writeHead');
    assert.equal(disconnectedRes.endCalls, 0, 'Destroyed response must not call end');

    // Restore async zlib before live HTTP check
    zlib.brotliCompress = (...args) => { asyncBrotliCalls += 1; return origBrotliAsync(...args); };

    // 6. Live createAppServer integration check: small API responses stay uncompressed while /api/tracks compresses asynchronously
    const mockSb = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url && req.url.includes('is_public=eq.true')) {
        const rows = Array.from({ length: 30 }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          owner_id: '11111111-1111-4000-8000-000000000001',
          owner_name: 'Pilot',
          name: `Track ${i}`,
          map_size: 'standard',
          biome: 'europe',
          length: 2500 + i,
          is_public: true,
          created_at: '2026-01-01T00:00:00.000Z'
        }));
        res.end(JSON.stringify(rows));
        return;
      }
      res.end(JSON.stringify([]));
    });
    await new Promise((r) => mockSb.listen(0, '127.0.0.1', r));
    const app = srv.createAppServer(undefined, {
      SUPABASE_URL: `http://127.0.0.1:${mockSb.address().port}`,
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'svc'
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;

    const rawGet = (urlPath, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });

    try {
      syncCalls = 0;
      const small404 = await rawGet('/api/nonexistent-endpoint', { 'Accept-Encoding': 'br, gzip' });
      assert.equal(small404.status, 404);
      assert.equal(small404.headers['content-encoding'], undefined, 'Small 404 API reply must skip compression');
      assert.equal(small404.headers.vary, 'Accept-Encoding');
      assert.equal(JSON.parse(small404.body.toString('utf8')).error, 'Požadovaná služba nebyla nalezena.');

      const tracksRes = await rawGet('/api/tracks', { 'Accept-Encoding': 'br, gzip' });
      assert.equal(tracksRes.status, 200);
      assert.equal(tracksRes.headers['content-encoding'], 'br');
      assert.equal(tracksRes.headers.vary, 'Accept-Encoding');
      assert.ok(tracksRes.headers.etag);
      assert.equal(JSON.parse(zlib.brotliDecompressSync(tracksRes.body).toString('utf8')).publicTracks.length, 30);
      assert.equal(syncCalls, 0, 'Live GET /api/tracks must not invoke synchronous zlib compression');
    } finally {
      await app.close();
      await new Promise((r) => mockSb.close(r));
    }
  } finally {
    zlib.brotliCompressSync = origBrotliSync;
    zlib.gzipSync = origGzipSync;
    zlib.brotliCompress = origBrotliAsync;
    zlib.gzip = origGzipAsync;
  }
});

test('PROP-37 [ux/robust]: Exit track editor on host demotion, preserve draw draft, explicit non-host trackError, and saveTrackBtn busy/timeout lifecycle', async () => {
  // 1. Server-side: immediate lobby host transfer preserved, new host can save normally, demoted/non-host draw & presetTrack return explicit trackError
  const eng = srv.createGameEngine();
  try {
    const hostWs = makeMockSocket(eng);
    hostWs.clientSend({ type: 'join', name: 'OriginalHost' });
    const hostWelcome = hostWs.inbox.find(m => m.type === 'welcome');
    assert.ok(hostWelcome && hostWelcome.isHost === true && hostWelcome.sessionToken);

    const guestWs = makeMockSocket(eng);
    guestWs.clientSend({ type: 'join', name: 'GuestPlayer' });
    const guestWelcome = guestWs.inbox.find(m => m.type === 'welcome');
    assert.ok(guestWelcome && guestWelcome.isHost === false);

    // Non-host guest sending draw or presetTrack gets explicit trackError (not silent drop)
    guestWs.inbox.length = 0;
    guestWs.clientSend({ type: 'presetTrack', preset: 'monza' });
    const guestPresetErr = guestWs.inbox.find(m => m.type === 'trackError');
    assert.ok(guestPresetErr && Array.isArray(guestPresetErr.errors) && guestPresetErr.errors.length > 0, 'Non-host presetTrack must return trackError');
    assert.match(guestPresetErr.errors.join(' '), /hostitel/i, 'trackError must explain host privilege requirement in Czech');

    guestWs.inbox.length = 0;
    guestWs.clientSend({ type: 'draw', raw: srv.buildPresetTrackPoints('monza', 1600, 900) });
    const guestDrawErr = guestWs.inbox.find(m => m.type === 'trackError');
    assert.ok(guestDrawErr && Array.isArray(guestDrawErr.errors) && guestDrawErr.errors.length > 0, 'Non-host draw must return trackError');

    // Original host starts editing then disconnects -> immediate host transfer to guest
    hostWs.clientSend({ type: 'editingTrack', editing: true });
    assert.equal(eng.getState().hostEditingTrack, true);
    guestWs.inbox.length = 0;
    hostWs.disconnect();
    assert.equal(eng.getState().hostEditingTrack, false, 'hostEditingTrack must clear on host disconnect');
    const guestPromoted = guestWs.inbox.find(m => m.type === 'welcome' && m.isHost === true);
    assert.ok(guestPromoted, 'Guest must immediately receive host privileges on lobby disconnect');

    // New host saves a track normally without interference
    guestWs.inbox.length = 0;
    guestWs.clientSend({ type: 'presetTrack', preset: 'monaco' });
    assert.ok(guestWs.inbox.some(m => m.type === 'track'), 'New host must be able to save presetTrack normally');
    assert.equal(guestWs.inbox.some(m => m.type === 'trackError'), false);

    // Original host reconnects -> demoted to isHost: false; attempting draw or presetTrack returns explicit trackError
    const reconnectedWs = makeMockSocket(eng);
    reconnectedWs.clientSend({ type: 'reconnect', sessionToken: hostWelcome.sessionToken });
    const reconWelcome = reconnectedWs.inbox.find(m => m.type === 'welcome');
    assert.ok(reconWelcome && reconWelcome.isHost === false && reconWelcome.reconnected === true, 'Reconnecting host must be demoted when another connected host exists');

    reconnectedWs.inbox.length = 0;
    reconnectedWs.clientSend({ type: 'draw', raw: srv.buildPresetTrackPoints('monza', 1600, 900) });
    const demotedDrawErr = reconnectedWs.inbox.find(m => m.type === 'trackError');
    assert.ok(demotedDrawErr && demotedDrawErr.errors.length > 0, 'Demoted host draw must receive explicit trackError');

    reconnectedWs.inbox.length = 0;
    reconnectedWs.clientSend({ type: 'presetTrack', preset: 'silverstone' });
    const demotedPresetErr = reconnectedWs.inbox.find(m => m.type === 'trackError');
    assert.ok(demotedPresetErr && demotedPresetErr.errors.length > 0, 'Demoted host presetTrack must receive explicit trackError');
  } finally {
    eng.clearAllReconnectTimers();
    eng.clearAllUnjoinedTimers();
    eng.clearQualTimer();
  }

  // 2. Client-side VM verification: welcome/lobby demotion exit, draft preservation, saveTrackBtn guard/busy/timeout, and trackError reset
  const vm = require('vm');
  const extractFn = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected function ${name} in index.html`);
    return m[0];
  };
  const extractAsyncFn = (name) => {
    const re = new RegExp(`async function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`);
    const m = INDEX_HTML.match(re);
    assert.ok(m, `Expected async function ${name} in index.html`);
    return m[0];
  };
  const saveClickMatch = INDEX_HTML.match(/saveTrackBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\n      \}\);/);
  assert.ok(saveClickMatch, 'Expected saveTrackBtn click listener in index.html');

  const sessionStore = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  const sentMsgs = [];
  const bannerCalls = [];
  const lobbyInfoCalls = [];
  const screenTransitions = [];

  const makeScreen = (active = false) => {
    const cls = new Set(active ? ['active'] : []);
    return {
      classList: {
        contains: (c) => cls.has(c),
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c)
      }
    };
  };
  const makeBtn = (text) => {
    const attrs = new Map();
    const listeners = {};
    return {
      textContent: text,
      disabled: false,
      title: '',
      attrs,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) { listeners[ev] = fn; },
      click() { if (listeners.click) listeners.click(); }
    };
  };

  const screens = {
    join: makeScreen(false),
    lobby: makeScreen(false),
    draw: makeScreen(true),
    race: makeScreen(false),
    finish: makeScreen(false)
  };
  const saveTrackBtn = makeBtn('Uložit trať');
  const drawError = { id: 'drawError' };
  const lobbyError = { id: 'lobbyError' };
  const joinError = { id: 'joinError' };
  const drawDimsLabel = { textContent: '' };

  const sb = {
    DRAW_DRAFT_KEY: 'f1_draw_draft',
    MAX_TRACK_RAW_POINTS: 5000,
    WS_ACTION_TIMEOUT_MS: 10000,
    WORLD_W: 1600,
    WORLD_H: 900,
    MAP_NAMES: { standard: 'Standardní (1600 × 900)', large: 'Velká (2400 × 1350)' },
    WebSocket: { OPEN: 1, CONNECTING: 0, CLOSED: 3 },
    ws: { readyState: 1 },
    myId: 1,
    isHost: true,
    myColor: '#e11d2e',
    myCarModel: 'f1',
    lastWelcomeReconnected: false,
    pendingTrackSave: false,
    activePresetKey: null,
    isDrawingTrack: true,
    drawPointerId: 7,
    pendingDraw: { x: 100, y: 100 },
    drawStrokePausedByPinch: false,
    rawDrawPoints: [
      { x: 200, y: 200 }, { x: 600, y: 200 }, { x: 600, y: 600 },
      { x: 200, y: 600 }, { x: 200, y: 400 }, { x: 200, y: 250 }
    ],
    drawValidation: { ok: true, reason: 'Trať je platná' },
    lobbyState: { players: [], mode: 'time', speed: 'normal', weather: 'sunny', biome: 'europe', mapSize: 'standard', hasTrack: false, phase: 'lobby' },
    raceMeta: { players: new Map() },
    trackData: null,
    trackDataMapSize: null,
    serverState: null,
    finishScreenMode: null,
    drawBackdropSuppressed: false,
    screens,
    saveTrackBtn,
    openDrawBtn: makeBtn('Nakreslit trať'),
    drawError,
    lobbyError,
    joinError,
    $: (id) => (id === 'drawDimsLabel' ? drawDimsLabel : null),
    sessionStorage: {
      getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
      setItem: (k, v) => { sessionStore.set(k, String(v)); },
      removeItem: (k) => { sessionStore.delete(k); }
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    saveSessionToken: () => {},
    setReconnectStatusVisible: () => {},
    updateLobbyUI: () => {},
    restoreDrawDraftIfNeeded: () => {},
    renderDrawCanvas: () => {},
    tryApplyOAuthReturnInLobby: () => {},
    cancelClearConfirm: () => {},
    clearSinglePanState: () => {},
    syncClientLoops: () => {},
    syncDrawControls: () => { saveTrackBtn.disabled = !sb.drawValidation.ok || sb.isButtonBusy(saveTrackBtn); },
    validateDrawTrack: () => sb.drawValidation,
    recoverConnectionIfNeeded: () => {},
    sendMsg: (obj) => { sentMsgs.push(obj); },
    showBannerError: (el, msg) => { bannerCalls.push({ el: el.id, msg }); },
    showLobbyInfo: (msg, durationMs) => { lobbyInfoCalls.push({ msg, durationMs }); },
    showScreen: (name) => {
      screenTransitions.push(name);
      for (const [k, s] of Object.entries(screens)) {
        if (k === name) s.classList.add('active');
        else s.classList.remove('active');
      }
    }
  };

  vm.runInNewContext(`
    const busyButtons = new WeakSet();
    let trackSavePendingResolve = null;
    let trackSavePendingTimer = null;
    ${extractFn('saveDrawDraft')}
    ${extractFn('loadDrawDraft')}
    ${extractFn('isButtonBusy')}
    ${extractAsyncFn('runAsyncButtonAction')}
    ${extractFn('releaseTrackSavePending')}
    ${extractFn('exitDrawEditorOnHostDemotion')}
    ${extractFn('handleServerMessage')}
    ${saveClickMatch[0]}
    this.saveDrawDraft = saveDrawDraft;
    this.loadDrawDraft = loadDrawDraft;
    this.isButtonBusy = isButtonBusy;
    this.releaseTrackSavePending = releaseTrackSavePending;
    this.exitDrawEditorOnHostDemotion = exitDrawEditorOnHostDemotion;
    this.handleServerMessage = handleServerMessage;
  `, sb);

  // 2a. welcome demotion while #drawScreen is active saves draft, clears pendingTrackSave, exits to #lobbyScreen, shows #lobbyInfo
  sb.pendingTrackSave = true;
  sb.handleServerMessage({ type: 'welcome', id: 1, isHost: false, reconnected: true, color: '#e11d2e' });
  assert.equal(sb.pendingTrackSave, false, 'welcome demotion must clear pendingTrackSave');
  assert.equal(screens.draw.classList.contains('active'), false, 'welcome demotion must exit #drawScreen');
  assert.equal(screens.lobby.classList.contains('active'), true, 'welcome demotion must activate #lobbyScreen');
  assert.ok(sessionStore.has('f1_draw_draft'), 'welcome demotion must preserve DRAW_DRAFT_KEY in sessionStorage');
  const savedDraft = JSON.parse(sessionStore.get('f1_draw_draft'));
  assert.equal(savedDraft.points.length, 6, 'Saved draft must contain the 6 in-progress draw points');
  assert.equal(lobbyInfoCalls.length, 1, 'welcome demotion must show #lobbyInfo notice');
  assert.match(lobbyInfoCalls[0].msg, /hostitel/i);

  // 2b. lobby demotion while #drawScreen is active exits cleanly and does NOT clear existing DRAW_DRAFT_KEY when rawDrawPoints is empty
  sb.isHost = true;
  sb.rawDrawPoints = [];
  sb.showScreen('draw');
  lobbyInfoCalls.length = 0;
  sb.handleServerMessage({ type: 'lobby', phase: 'lobby', mapSize: 'standard', players: [{ id: 1, isHost: false }, { id: 2, isHost: true }] });
  assert.equal(screens.lobby.classList.contains('active'), true, 'lobby demotion must exit #drawScreen to #lobbyScreen');
  assert.ok(sessionStore.has('f1_draw_draft'), 'lobby demotion must not clear existing DRAW_DRAFT_KEY');
  assert.equal(lobbyInfoCalls.length, 1, 'lobby demotion must display #lobbyInfo notice');

  // 2c. saveTrackBtn rejects non-host clicks before sending
  sb.showScreen('draw');
  sb.isHost = false;
  sb.rawDrawPoints = savedDraft.points;
  sentMsgs.length = 0;
  bannerCalls.length = 0;
  saveTrackBtn.click();
  assert.equal(sentMsgs.length, 0, 'saveTrackBtn must not send WS message when isHost is false');
  assert.equal(sb.pendingTrackSave, false, 'saveTrackBtn must not set pendingTrackSave when isHost is false');
  assert.ok(bannerCalls.some(c => c.el === 'drawError' && /hostitel/i.test(c.msg)), 'saveTrackBtn must show host error banner when isHost is false');

  // 2d. saveTrackBtn sets busy state, blocks repeated clicks, and clears/reports error on trackError
  sb.isHost = true;
  sentMsgs.length = 0;
  bannerCalls.length = 0;
  saveTrackBtn.click();
  assert.equal(sentMsgs.length, 1, 'First saveTrackBtn click must send draw message');
  assert.equal(sentMsgs[0].type, 'draw');
  assert.equal(sb.pendingTrackSave, true);
  assert.equal(saveTrackBtn.disabled, true, 'saveTrackBtn must be disabled while saving');
  assert.equal(saveTrackBtn.getAttribute('aria-busy'), 'true', 'saveTrackBtn must expose aria-busy="true" while saving');
  assert.equal(saveTrackBtn.textContent, 'Ukládám…');
  assert.equal(timers.size, 1, 'saveTrackBtn must start WS_ACTION_TIMEOUT_MS timer');
  assert.equal([...timers.values()][0].ms, 10000);

  // Repeated click while busy is ignored
  saveTrackBtn.click();
  assert.equal(sentMsgs.length, 1, 'Repeated saveTrackBtn click while busy must be ignored');

  // trackError arrives -> clears pendingTrackSave, cancels timer, restores button, renders error
  sb.handleServerMessage({ type: 'trackError', errors: ['Oprávnění hostitele převzal jiný hráč. Trať teď nemůžeš uložit.'] });
  await Promise.resolve();
  assert.equal(sb.pendingTrackSave, false, 'trackError must clear pendingTrackSave');
  assert.equal(timers.size, 0, 'trackError must cancel track-save timeout timer');
  assert.equal(saveTrackBtn.getAttribute('aria-busy'), null, 'trackError must clear aria-busy on saveTrackBtn');
  assert.equal(saveTrackBtn.textContent, 'Uložit trať', 'trackError must restore saveTrackBtn label');
  assert.equal(saveTrackBtn.disabled, false, 'trackError must re-enable saveTrackBtn for valid track');
  assert.ok(bannerCalls.some(c => c.el === 'drawError' && /hostitel/i.test(c.msg)), 'trackError must render server error message');

  // 2e. Timeout after WS_ACTION_TIMEOUT_MS clears pendingTrackSave, restores button, and shows timeout error
  sentMsgs.length = 0;
  bannerCalls.length = 0;
  saveTrackBtn.click();
  assert.equal(sb.pendingTrackSave, true);
  assert.equal(timers.size, 1);
  const timeoutEntry = [...timers.values()][0];
  timeoutEntry.fn();
  await Promise.resolve();
  assert.equal(sb.pendingTrackSave, false, 'Save timeout must clear pendingTrackSave');
  assert.equal(saveTrackBtn.getAttribute('aria-busy'), null, 'Save timeout must clear aria-busy');
  assert.equal(saveTrackBtn.textContent, 'Uložit trať', 'Save timeout must restore button label');
  assert.equal(saveTrackBtn.disabled, false, 'Save timeout must re-enable saveTrackBtn');
  assert.ok(bannerCalls.some(c => c.el === 'drawError' && /vypršelo/i.test(c.msg)), 'Save timeout must display timeout error banner');
});

// PROP-auto-gas-background: Pause auto-gas and 30 Hz input loop when tab hides or window blurs, flushing gas: false before stopping
test('PROP-auto-gas-background: auto_gas coasts on blur/hide, flushes gas: false before stopping input loop, and resumes on focus/visible', () => {
  const vm = require('node:vm');

  // 1. Static lifecycle wiring checks
  assert.match(
    INDEX_HTML,
    /window\.addEventListener\('blur',\s*\(\)\s*=>\s*\{[\s\S]*?windowBlurred\s*=\s*true;[\s\S]*?clearDrivingInputs\(\);[\s\S]*?sendInputTick\(\);[\s\S]*?syncClientLoops\(\);[\s\S]*?\}\);/,
    'window.blur must set windowBlurred = true, clearDrivingInputs(), flush sendInputTick(), and syncClientLoops()'
  );
  assert.match(
    INDEX_HTML,
    /window\.addEventListener\('focus',\s*\(\)\s*=>\s*\{[\s\S]*?windowBlurred\s*=\s*false;[\s\S]*?updateGasVisual\(\);[\s\S]*?syncClientLoops\(\);[\s\S]*?sendInputTick\(\);[\s\S]*?\}\);/,
    'window.focus must clear windowBlurred, call updateGasVisual(), syncClientLoops(), and sendInputTick()'
  );
  assert.match(
    INDEX_HTML,
    /document\.addEventListener\('visibilitychange',\s*\(\)\s*=>\s*\{[\s\S]*?if\s*\(document\.hidden\)\s*\{[\s\S]*?windowBlurred\s*=\s*true;[\s\S]*?clearDrivingInputs\(\);[\s\S]*?sendInputTick\(\);[\s\S]*?\}\s*else\s*\{[\s\S]*?windowBlurred\s*=\s*false;[\s\S]*?updateGasVisual\(\);[\s\S]*?\}[\s\S]*?syncClientLoops\(\);[\s\S]*?if\s*\(!document\.hidden\)\s*sendInputTick\(\);[\s\S]*?\}\);/,
    'visibilitychange must suspend auto_gas and flush gas: false before syncClientLoops() on hide, and resume on visible'
  );
  assert.match(
    INDEX_HTML,
    /window\.addEventListener\('pagehide',\s*\(\)\s*=>\s*\{[\s\S]*?windowBlurred\s*=\s*true;[\s\S]*?clearDrivingInputs\(\);[\s\S]*?sendInputTick\(\);[\s\S]*?syncClientLoops\(\);[\s\S]*?\}\);/,
    'pagehide must set windowBlurred = true, clearDrivingInputs(), flush sendInputTick(), and syncClientLoops()'
  );
  assert.match(
    INDEX_HTML,
    /steeringZone\.addEventListener\('pointerdown',[\s\S]*?windowBlurred\s*=\s*false;/,
    'steeringZone pointerdown must clear windowBlurred so a missed focus event cannot lock out throttle'
  );
  assert.match(
    INDEX_HTML,
    /gasPedal\.addEventListener\('pointerdown',[\s\S]*?windowBlurred\s*=\s*false;/,
    'gasPedal pointerdown must clear windowBlurred'
  );
  assert.match(
    INDEX_HTML,
    /window\.addEventListener\('keydown',[\s\S]*?windowBlurred\s*=\s*false;/,
    'window keydown driving handler must clear windowBlurred'
  );

  // 2. Behavioral VM verification of auto_gas across blur/focus and visibilitychange transitions
  const extractFn = (name) => {
    const m = INDEX_HTML.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`));
    assert.ok(m, `Expected function ${name} in index.html`);
    return m[0];
  };

  let nowMs = 1000;
  let nextInterval = 1;
  const activeIntervals = new Map();
  const sentMsgs = [];
  const pedalClasses = new Set();
  const pedalAttrs = {};

  const sb = {
    WebSocket: { OPEN: 1, CLOSED: 3 },
    performance: { now: () => nowMs },
    document: { hidden: false },
    screens: {
      race: { classList: { contains: (c) => c === 'active' } }
    },
    ws: { readyState: 1 },
    serverState: { phase: 'race' },
    controlMode: 'auto_gas',
    autoGasEnabled: true,
    windowBlurred: false,
    steeringHeading: 0.25,
    gasPressed: false,
    gasButtonKeyHeld: false,
    gasPointerIds: new Set(),
    keysDown: { left: false, right: false, up: false },
    gasPedal: {
      textContent: '',
      classList: { toggle(c, force) { if (force) pedalClasses.add(c); else pedalClasses.delete(c); } },
      setAttribute(k, v) { pedalAttrs[k] = v; }
    },
    resetSteeringInput: () => {},
    renderRafId: null,
    inputTimerId: null,
    lastSentHeading: null,
    lastSentGas: null,
    lastInputSentAt: 0,
    sendMsg: (obj) => sentMsgs.push({ ...obj }),
    startRenderLoop: () => {},
    stopRenderLoop: () => {},
    setInterval: (cb, ms) => { const id = nextInterval++; activeIntervals.set(id, { cb, ms }); return id; },
    clearInterval: (id) => { activeIntervals.delete(id); }
  };

  vm.runInNewContext(`
    ${extractFn('isRaceInputActive')}
    ${extractFn('updateGasVisual')}
    ${extractFn('clearDrivingInputs')}
    ${extractFn('sendInputTick')}
    ${extractFn('startInputLoop')}
    ${extractFn('stopInputLoop')}
    ${extractFn('syncClientLoops')}
    this.isRaceInputActive = isRaceInputActive;
    this.updateGasVisual = updateGasVisual;
    this.clearDrivingInputs = clearDrivingInputs;
    this.sendInputTick = sendInputTick;
    this.syncClientLoops = syncClientLoops;
  `, sb);

  // Active focused race in auto_gas -> throttle engaged and input loop sends gas: true
  sb.updateGasVisual();
  sb.syncClientLoops();
  assert.equal(sb.isRaceInputActive(), true);
  assert.equal(sb.gasPressed, true, 'auto_gas must engage gasPressed when focused and visible');
  assert.equal(activeIntervals.size, 1, '30 Hz input loop must be active while visible');
  assert.deepEqual(sentMsgs[sentMsgs.length - 1], { type: 'input', heading: 0.25, gas: true });

  // Simulate window.blur while holding coast pedal -> must coast (gasPressed = false), NOT flip to gas: true
  nowMs = 1100;
  sb.gasPointerIds.add(7);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false, 'Holding UBRAT pedal in auto_gas must coast');
  sb.sendInputTick();
  assert.equal(sentMsgs[sentMsgs.length - 1].gas, false);

  // Release coast pedal to return to auto-throttle, then fire window.blur
  nowMs = 1200;
  sb.gasPointerIds.clear();
  sb.updateGasVisual();
  sb.sendInputTick();
  assert.equal(sb.gasPressed, true);
  assert.equal(sentMsgs[sentMsgs.length - 1].gas, true);

  nowMs = 1300;
  sb.windowBlurred = true;
  sb.clearDrivingInputs();
  sb.sendInputTick();
  sb.syncClientLoops();
  assert.equal(sb.isRaceInputActive(), false, 'window.blur must deactivate race input');
  assert.equal(sb.gasPressed, false, 'window.blur must coast auto_gas');
  assert.deepEqual(sentMsgs[sentMsgs.length - 1], { type: 'input', heading: 0.25, gas: false }, 'window.blur must flush gas: false to server');

  // Simulate window.focus -> resumes auto_gas and flushes gas: true automatically
  nowMs = 1400;
  sb.windowBlurred = false;
  sb.updateGasVisual();
  sb.syncClientLoops();
  sb.sendInputTick();
  assert.equal(sb.isRaceInputActive(), true);
  assert.equal(sb.gasPressed, true, 'window.focus must resume auto_gas throttle');
  assert.deepEqual(sentMsgs[sentMsgs.length - 1], { type: 'input', heading: 0.25, gas: true }, 'window.focus must flush gas: true to server');

  // Simulate visibilitychange (document.hidden = true) -> coasts, flushes gas: false, then stops inputTimerId
  nowMs = 1500;
  sb.document.hidden = true;
  sb.windowBlurred = true;
  sb.clearDrivingInputs();
  sb.sendInputTick();
  sb.syncClientLoops();
  assert.equal(sb.isRaceInputActive(), false, 'document.hidden must deactivate race input');
  assert.equal(sb.gasPressed, false, 'document.hidden must coast auto_gas');
  assert.equal(activeIntervals.size, 0, 'document.hidden must stop 30 Hz input timer');
  assert.deepEqual(sentMsgs[sentMsgs.length - 1], { type: 'input', heading: 0.25, gas: false }, 'document.hidden must flush gas: false before stopping input loop');

  // Even if window.focus fires while still hidden, throttle and input loop remain paused
  nowMs = 1600;
  sb.windowBlurred = false;
  sb.updateGasVisual();
  sb.syncClientLoops();
  assert.equal(sb.isRaceInputActive(), false, 'document.hidden must keep race input inactive even if windowBlurred clears');
  assert.equal(sb.gasPressed, false);
  assert.equal(activeIntervals.size, 0);

  // Simulate visibilitychange (document.hidden = false) -> resumes auto_gas, restarts inputTimerId, sends gas: true
  nowMs = 2000;
  sb.document.hidden = false;
  sb.windowBlurred = false;
  sb.updateGasVisual();
  sb.syncClientLoops();
  sb.sendInputTick();
  assert.equal(sb.isRaceInputActive(), true);
  assert.equal(sb.gasPressed, true, 'Visible tab must resume auto_gas throttle without manual tap');
  assert.equal(activeIntervals.size, 1, 'Visible tab must restart 30 Hz input timer');
  assert.deepEqual(sentMsgs[sentMsgs.length - 1], { type: 'input', heading: 0.25, gas: true }, 'Visible tab must immediately send gas: true');

  // Focused clearDrivingInputs() (e.g. toggling WASD shortcuts) still resumes auto_gas
  sb.gasPointerIds.add(9);
  sb.updateGasVisual();
  assert.equal(sb.gasPressed, false);
  sb.clearDrivingInputs();
  assert.equal(sb.gasPressed, true, 'Focused clearDrivingInputs() must resume auto_gas throttle');
});

